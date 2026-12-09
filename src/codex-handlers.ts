// Codex 帳號管理 API（嚴格限定 STORAGE_BACKEND=d1）。
// 端點契約見 docs/codex-integration-plan.md 第 3.3 / 6.2 節：
// 面板瀏覽器與 GHA 巡檢沿用 src/auth.ts 的 requireAuth()（Cookie／ADMIN_PASSWORD Bearer，
// KV 模式據此收 503 CODEX_DISABLED 優雅跳過）；codex-proxy 本機代理以「代理轉發金鑰」認證（與 /proxy/* 同一把）。

import { json, parseJsonObject, extractClientIp } from "./utils";
import { requireAuth, timingSafeEqual } from "./auth";
import { store, storageBackendName, ensureSchemaFor, hasD1 } from "./storage";
import { D1_IN_CHUNK_SIZE, DEFAULT_CODEX_TEST_MODEL, SETTINGS_KEY } from "./settings";
import { proxyCredential, proxyFailThreshold } from "./proxy";
import {
  getDbState,
  bumpStateSeq,
  stageCodexLastUsed,
  nowMs,
} from "./proxy-state";
import { flushProxyWrites, sanitizeLogBody, summarizeErrorText } from "./proxy-logs";
import {
  REFRESH_MARGIN_MS,
  REFRESH_LEASE_MS,
  CodexUpstreamError,
  applyTokenResponse,
  parseCpaItem,
  requestRefresh,
  toCpa,
  type CodexCredential,
} from "./codex";
import {
  codexEnabledSchema,
  codexIdsSchema,
  codexLogsSchema,
  codexProxyDisableSchema,
  codexProxyRecoverSchema,
  codexRefreshSchema,
  codexStatusSchema,
} from "./schemas";

/** 每次搶不到租約的輪詢等待上限（約 15 秒後放棄，回傳最新值） */
const REFRESH_POLL_ATTEMPTS = 15;
let refreshPollDelayMs = 1_000;
const inflightCodexRefreshes = new WeakMap<
  object,
  Map<string, Promise<{ status: number; body: any }>>
>();

function getInflightRefreshMap(
  db: object,
): Map<string, Promise<{ status: number; body: any }>> {
  let map = inflightCodexRefreshes.get(db);
  if (!map) {
    map = new Map();
    inflightCodexRefreshes.set(db, map);
  }
  return map;
}

export function codexTestHooks() {
  return {
    setRefreshPollDelay(ms: any) {
      refreshPollDelayMs = Math.max(0, Number(ms) || 0);
    },
    resetRefreshPollDelay() {
      refreshPollDelayMs = 1_000;
    },
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Codex 功能僅在 D1 模式開放；KV 模式不做降級相容層。 */
export function rejectIfCodexNotD1(env: any): Response | null {
  if (storageBackendName(env) !== "d1") {
    return json(
      {
        error:
          "Codex 功能需要 STORAGE_BACKEND=d1（KV 模式不支援帳號管理與額度面板）",
        code: "CODEX_DISABLED",
      },
      503,
    );
  }
  return null;
}

async function requireCodexD1(
  request: Request,
  env: any,
): Promise<Response | null> {
  if (!(await requireAuth(request, env))) {
    // codex-proxy 本機代理以「代理轉發金鑰」認證（與 /proxy/* 同一把）；
    // 面板瀏覽器與 GHA 巡檢走 requireAuth（KV 模式據此回 503 優雅跳過，不會被擋在認證）。
    // 沒帶憑證的請求直接 401，不浪費一次設定讀取
    const credential = proxyCredential(request);
    if (!credential) {
      return json({ error: "Unauthorized" }, 401);
    }
    const settings = parseJsonObject(await store(env).get(SETTINGS_KEY));
    const proxyPassword = String(settings?.proxy_password || "").trim();
    if (!proxyPassword || !timingSafeEqual(credential, proxyPassword)) {
      return json({ error: "Unauthorized" }, 401);
    }
  }
  const blocked = rejectIfCodexNotD1(env);
  if (blocked) return blocked;
  if (!hasD1(env)) {
    return json({ error: "STORAGE_BACKEND=d1 但沒有繫結 D1 資料庫 DB" }, 500);
  }
  return null;
}

// ── 序列化 ─────────────────────────────────────────────────────────────────

function serializeAccountRow(row: any, withTokens = false): any {
  const out: any = {
    id: row.id,
    email: row.email || "",
    account_id: row.account_id || "",
    plan_type: row.plan_type || "",
    last_refresh_at: Number(row.last_refresh_at) || 0,
    enabled: !!row.enabled,
    proxy_disabled: !!row.proxy_disabled,
    fail_count: Number(row.fail_count) || 0,
    last_used_at: Number(row.last_used_at) || 0,
    usage: parseJsonObject(row.usage_json),
    usage_error: row.usage_error || null,
    last_run: parseJsonObject(row.last_run_json),
    updated_at: Number(row.updated_at) || 0,
  };
  if (withTokens) {
    out.expires_at = Number(row.expires_at) || 0;
    out.id_token = row.id_token || "";
    out.access_token = row.access_token || "";
    out.refresh_token = row.refresh_token || "";
  }
  return out;
}

// ── 面板管理端點 ───────────────────────────────────────────────────────────

export async function handleGetCodexAccounts(
  request: Request,
  env: any,
): Promise<Response> {
  const blocked = await requireCodexD1(request, env);
  if (blocked) return blocked;
  const db = env.DB;
  await ensureSchemaFor(db);
  const res = await db
    .prepare("SELECT * FROM codex_accounts ORDER BY email ASC, id ASC")
    .all();
  const dbState = getDbState(db);
  return json({
    ok: true,
    accounts: (res.results || []).map((r: any) => {
      const out = serializeAccountRow(r);
      const memUsed = dbState.codexLastUsed.get(r.id);
      if (typeof memUsed === "number" && memUsed > out.last_used_at) {
        out.last_used_at = memUsed;
      }
      return out;
    }),
  });
}

function chunkIds(ids: string[]): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < ids.length; i += D1_IN_CHUNK_SIZE) {
    out.push(ids.slice(i, i + D1_IN_CHUNK_SIZE));
  }
  return out;
}

export async function handleCodexSetEnabled(
  request: Request,
  env: any,
): Promise<Response> {
  const blocked = await requireCodexD1(request, env);
  if (blocked) return blocked;
  let body: any;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Invalid JSON" }, 400);
  }
  const parsed = codexEnabledSchema.safeParse(body);
  if (!parsed.success) {
    return json({ error: parsed.error.issues[0]?.message || "Invalid body" }, 400);
  }
  const db = env.DB;
  await ensureSchemaFor(db);
  const now = Date.now();
  const stmts: any[] = [];
  const nextEnabled = parsed.data.enabled ? 1 : 0;
  for (const chunk of chunkIds(parsed.data.ids)) {
    const sql =
      "UPDATE codex_accounts SET enabled = ?, updated_at = ? " +
      `WHERE id IN (${chunk.map(() => "?").join(",")}) AND enabled <> ?`;
    stmts.push(
      db.prepare(sql).bind(nextEnabled, now, ...chunk, nextEnabled),
    );
  }
  await db.batch(stmts);
  bumpStateSeq(getDbState(db));
  return json({ ok: true });
}

export async function handleCodexDeleteAccounts(
  request: Request,
  env: any,
): Promise<Response> {
  const blocked = await requireCodexD1(request, env);
  if (blocked) return blocked;
  let body: any;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Invalid JSON" }, 400);
  }
  const parsed = codexIdsSchema.safeParse(body);
  if (!parsed.success) {
    return json({ error: parsed.error.issues[0]?.message || "Invalid body" }, 400);
  }
  const db = env.DB;
  await ensureSchemaFor(db);
  const stmts = chunkIds(parsed.data.ids).map((chunk) =>
    db.prepare(
      `DELETE FROM codex_accounts WHERE id IN (${chunk.map(() => "?").join(",")})`,
    ).bind(...chunk),
  );
  await db.batch(stmts);
  const dbState = getDbState(db);
  for (const id of parsed.data.ids) {
    dbState.codexLastUsed.delete(id);
    dbState.codexLastUsedWritten.delete(id);
  }
  bumpStateSeq(dbState);
  return json({ ok: true });
}

/** 依 account_id（無則 email）去重 upsert；保留既有 id、enabled 與額度狀態（oauth 重登時可選擇重新啟用） */
async function upsertCodexCredentials(
  db: any,
  creds: CodexCredential[],
  reactivate = false,
): Promise<number> {
  const existing = await db
    .prepare("SELECT id, account_id, email FROM codex_accounts")
    .all();
  const byAccountId = new Map<string, string>();
  const byEmailOnly = new Map<string, string>();
  for (const row of existing.results || []) {
    if (row.account_id) {
      if (!byAccountId.has(row.account_id)) byAccountId.set(row.account_id, row.id);
    } else if (row.email && !byEmailOnly.has(row.email)) {
      byEmailOnly.set(row.email, row.id);
    }
  }

  const now = Date.now();
  const stmts: any[] = [];
  for (const cred of creds) {
    const id =
      (cred.account_id && byAccountId.get(cred.account_id)) ||
      (!cred.account_id && cred.email ? byEmailOnly.get(cred.email) : undefined) ||
      crypto.randomUUID();
    if (cred.account_id) byAccountId.set(cred.account_id, id);
    else if (cred.email) byEmailOnly.set(cred.email, id);

    const parsedRefresh = cred.last_refresh ? Date.parse(cred.last_refresh) : NaN;
    const lastRefreshAt =
      !Number.isNaN(parsedRefresh) && parsedRefresh > 0
        ? parsedRefresh
        : reactivate
          ? now
          : 0;

    stmts.push(
      db
        .prepare(
          "INSERT INTO codex_accounts (" +
            "id, email, account_id, plan_type, id_token, access_token, " +
            "refresh_token, expires_at, last_refresh_at, enabled, proxy_disabled, fail_count, last_used_at, " +
            "refreshing_until, usage_json, usage_error, last_run_json, updated_at" +
            ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 0, 0, 0, NULL, NULL, NULL, ?) " +
            "ON CONFLICT(id) DO UPDATE SET " +
            "email = excluded.email, " +
            "account_id = excluded.account_id, " +
            "plan_type = excluded.plan_type, " +
            "id_token = excluded.id_token, " +
            "access_token = excluded.access_token, " +
            "refresh_token = excluded.refresh_token, " +
            "expires_at = excluded.expires_at, " +
            "last_refresh_at = CASE WHEN excluded.last_refresh_at > 0 THEN excluded.last_refresh_at ELSE codex_accounts.last_refresh_at END, " +
            (reactivate
              ? "enabled = 1, proxy_disabled = 0, fail_count = 0, usage_error = NULL, "
              : "") +
            "updated_at = excluded.updated_at",
        )
        .bind(
          id,
          cred.email,
          cred.account_id,
          cred.plan_type,
          cred.id_token,
          cred.access_token,
          cred.refresh_token,
          cred.expires_at,
          lastRefreshAt,
          now,
        ),
    );
  }
  if (stmts.length) await db.batch(stmts);
  return stmts.length;
}

/** 解析匯入 body：裸陣列 CpaItem[]、{ accounts: CpaItem[] } 或單筆 CpaItem */
function extractCpaItems(body: any): { items: any[] | null; error?: string } {
  if (Array.isArray(body)) return { items: body };
  if (!body || typeof body !== "object") {
    return { items: null, error: "Invalid JSON body" };
  }
  if (Array.isArray(body.accounts)) return { items: body.accounts };
  if (
    "access_token" in body ||
    "refresh_token" in body ||
    "id_token" in body
  ) {
    return { items: [body] };
  }
  return { items: null, error: "需為 CpaItem[]、{ accounts: [...] } 或單筆 CPA 欄位物件" };
}

export async function handleCodexImport(
  request: Request,
  env: any,
): Promise<Response> {
  const blocked = await requireCodexD1(request, env);
  if (blocked) return blocked;
  let body: any;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Invalid JSON" }, 400);
  }
  const { items, error } = extractCpaItems(body);
  if (!items) return json({ error: error || "Invalid JSON body" }, 400);

  const creds: CodexCredential[] = [];
  const errors: Array<{ index: number; error: string }> = [];
  for (let i = 0; i < items.length; i++) {
    const parsed = parseCpaItem(items[i]);
    if (parsed.credential) creds.push(parsed.credential);
    else errors.push({ index: i, error: parsed.error || "無法解析" });
  }

  const db = env.DB;
  await ensureSchemaFor(db);
  const imported = creds.length ? await upsertCodexCredentials(db, creds) : 0;
  if (imported > 0) bumpStateSeq(getDbState(db));
  return json({ ok: true, imported, errors });
}

export async function handleCodexExport(
  request: Request,
  env: any,
): Promise<Response> {
  const blocked = await requireCodexD1(request, env);
  if (blocked) return blocked;
  const db = env.DB;
  await ensureSchemaFor(db);

  const res = await db
    .prepare("SELECT * FROM codex_accounts ORDER BY email ASC, id ASC")
    .all();
  const rows = res.results || [];
  const items = rows.map(toCpa);
  // 匯出 CPA 格式 JSON：單筆回傳物件，多筆回傳陣列（與匯入格式對稱）
  return json(items.length === 1 ? items[0] : items);
}

export async function handleCodexProxyDisable(
  request: Request,
  env: any,
): Promise<Response> {
  const blocked = await requireCodexD1(request, env);
  if (blocked) return blocked;
  let body: any;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Invalid JSON" }, 400);
  }
  const parsed = codexProxyDisableSchema.safeParse(body);
  if (!parsed.success) {
    return json({ error: parsed.error.issues[0]?.message || "Invalid body" }, 400);
  }
  const db = env.DB;
  await ensureSchemaFor(db);
  const now = Date.now();
  const res = await db
    .prepare(
      "UPDATE codex_accounts SET proxy_disabled = 1, updated_at = ? " +
        "WHERE id = ? RETURNING *",
    )
    .bind(now, parsed.data.id)
    .all();
  const row = (res.results || [])[0];
  if (!row) return json({ error: "Not Found" }, 404);
  bumpStateSeq(getDbState(db));
  return json({ ok: true, account: serializeAccountRow(row) });
}

export async function handleCodexProxyRecover(
  request: Request,
  env: any,
): Promise<Response> {
  const blocked = await requireCodexD1(request, env);
  if (blocked) return blocked;
  let body: any;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Invalid JSON" }, 400);
  }
  const parsed = codexProxyRecoverSchema.safeParse(body);
  if (!parsed.success) {
    return json({ error: parsed.error.issues[0]?.message || "Invalid body" }, 400);
  }
  const db = env.DB;
  await ensureSchemaFor(db);
  const now = Date.now();
  if ("all" in parsed.data && parsed.data.all === true) {
    const res = await db
      .prepare(
        "UPDATE codex_accounts SET proxy_disabled = 0, fail_count = 0, updated_at = ? " +
          "WHERE enabled = 1 AND proxy_disabled = 1 RETURNING id",
      )
      .bind(now)
      .all();
    const ids = (res.results || []).map((r: any) => r.id);
    if (ids.length > 0) bumpStateSeq(getDbState(db));
    return json({ ok: true, recovered: ids.length, ids });
  }
  const id = (parsed.data as { id: string }).id;
  const res = await db
    .prepare(
      "UPDATE codex_accounts SET proxy_disabled = 0, fail_count = 0, updated_at = ? " +
        "WHERE id = ? RETURNING *",
    )
    .bind(now, id)
    .all();
  const row = (res.results || [])[0];
  if (!row) return json({ error: "Not Found" }, 404);
  bumpStateSeq(getDbState(db));
  return json({ ok: true, account: serializeAccountRow(row) });
}

// ── GHA 與本機代理共用端點 ─────────────────────────────────────────────────

export async function handleGetCodexSync(
  request: Request,
  env: any,
): Promise<Response> {
  const blocked = await requireCodexD1(request, env);
  if (blocked) return blocked;
  const db = env.DB;
  await ensureSchemaFor(db);
  const res = await db
    .prepare(
      "SELECT * FROM codex_accounts WHERE enabled = 1 ORDER BY email ASC, id ASC",
    )
    .all();
  const mainRaw = await store(env).get(SETTINGS_KEY);
  const main = parseJsonObject(mainRaw);
  const testModel =
    typeof main?.codex_test_model === "string" && main.codex_test_model.trim()
      ? main.codex_test_model.trim()
      : DEFAULT_CODEX_TEST_MODEL;
  // 「失敗禁用門檻」與 API Key 代理共用同一設定，同步時一併帶給本機代理即時套用
  const failThreshold = proxyFailThreshold(main);
  return json({
    ok: true,
    accounts: (res.results || []).map((r: any) => serializeAccountRow(r, true)),
    test_model: testModel,
    fail_threshold: failThreshold,
  });
}

function refreshData(row: any): { status: number; body: any } {
  return {
    status: 200,
    body: {
      ok: true,
      account: {
        id: row.id,
        access_token: row.access_token || "",
        refresh_token: row.refresh_token || "",
        id_token: row.id_token || "",
        expires_at: Number(row.expires_at) || 0,
        email: row.email || "",
        plan_type: row.plan_type || "",
      },
    },
  };
}

async function getAccountRow(db: any, id: string): Promise<any | null> {
  return await db
    .prepare("SELECT * FROM codex_accounts WHERE id = ?")
    .bind(id)
    .first();
}

async function releaseLease(db: any, id: string): Promise<void> {
  await db
    .prepare("UPDATE codex_accounts SET refreshing_until = 0 WHERE id = ?")
    .bind(id)
    .run();
}

async function runCodexRefresh(
  db: any,
  id: string,
  force: boolean,
): Promise<{ status: number; body: any }> {
  const freshEnough = (row: any) =>
    !!row.access_token &&
    Number(row.expires_at) - Date.now() >= REFRESH_MARGIN_MS;

  let row = await getAccountRow(db, id);
  if (!row) return { status: 404, body: { error: "Not Found" } };
  if (!force && freshEnough(row)) return refreshData(row);
  const initialAccessToken = row.access_token || "";

  for (let attempt = 0; attempt < REFRESH_POLL_ATTEMPTS; attempt++) {
    const now = Date.now();
    const grab = await db
      .prepare(
        "UPDATE codex_accounts SET refreshing_until = ? " +
          "WHERE id = ? AND refreshing_until < ?",
      )
      .bind(now + REFRESH_LEASE_MS, id, now)
      .run();
    if (Number(grab?.meta?.changes) > 0) {
      // 搶到租約：重讀一次，避免覆蓋剛被其他端換好的 token
      // （force 明確要求更新，故不因「仍有效」跳過）
      const current = await getAccountRow(db, id);
      if (!current) {
        await releaseLease(db, id);
        return { status: 404, body: { error: "Not Found" } };
      }
      if (!force && freshEnough(current)) {
        await releaseLease(db, id);
        return refreshData(current);
      }
      try {
        const data = await requestRefresh(current.refresh_token);
        const fields = applyTokenResponse(
          {
            id_token: current.id_token || "",
            access_token: current.access_token || "",
            refresh_token: current.refresh_token || "",
          },
          data,
          Date.now(),
        );
        const email = fields.email || current.email || "";
        const planType = fields.plan_type || current.plan_type || "";
        const refreshedAt = Date.now();
        await db
          .prepare(
            "UPDATE codex_accounts SET " +
              "id_token = ?, access_token = ?, refresh_token = ?, expires_at = ?, " +
              "last_refresh_at = ?, email = ?, plan_type = ?, updated_at = ?, refreshing_until = 0 " +
              "WHERE id = ?",
          )
          .bind(
            fields.id_token,
            fields.access_token,
            fields.refresh_token,
            fields.expires_at,
            refreshedAt,
            email,
            planType,
            refreshedAt,
            id,
          )
          .run();
        return refreshData({
          ...current,
          id_token: fields.id_token,
          access_token: fields.access_token,
          refresh_token: fields.refresh_token,
          expires_at: fields.expires_at,
          email,
          plan_type: planType,
        });
      } catch (err: any) {
        await releaseLease(db, id);
        if (err instanceof CodexUpstreamError && err.kind === "refresh_invalid") {
          return {
            status: 401,
            body: { error: `refresh_invalid: ${err.message}`, code: "REFRESH_INVALID" },
          };
        }
        return {
          status: 502,
          body: { error: err?.message || "token refresh failed" },
        };
      }
    }

    // 搶不到租約：短暫輪詢重讀，期間若已被換新就直接回傳最新憑證
    await sleep(refreshPollDelayMs);
    row = await getAccountRow(db, id);
    if (!row) return { status: 404, body: { error: "Not Found" } };
    if (
      (row.access_token || "") !== initialAccessToken ||
      (!force && freshEnough(row))
    ) {
      return refreshData(row);
    }
  }
  // 放棄等待：回傳目前最新值（憑證可能仍舊，由呼叫端自行重試）
  return refreshData(row);
}

/**
 * 雲端集中更新：先檢查 D1 是否已被其他端換新（仍有效直接回傳），
 * 再以 refreshing_until 原子租約互斥搶 20 秒租約後直連 auth.openai.com 換 token。
 * 同 isolate 內的併發請求直接共用同一個 inflight Promise，避免重複輪詢 D1。
 */
export async function handleCodexRefresh(
  request: Request,
  env: any,
  id: string,
): Promise<Response> {
  const blocked = await requireCodexD1(request, env);
  if (blocked) return blocked;
  const db = env.DB;
  await ensureSchemaFor(db);

  let body: any = null;
  try {
    body = await request.json();
  } catch {
    // 空 body 允許（force 預設 false）
  }
  const parsed = codexRefreshSchema.safeParse(body ?? {});
  if (!parsed.success) {
    return json({ error: parsed.error.issues[0]?.message || "Invalid body" }, 400);
  }
  const force = parsed.data.force === true;

  const inflightMap = getInflightRefreshMap(db);
  const inflightKey = `${id}:${force ? 1 : 0}`;
  let pending = inflightMap.get(inflightKey);
  if (!pending) {
    pending = runCodexRefresh(db, id, force).finally(() => {
      if (inflightMap.get(inflightKey) === pending) {
        inflightMap.delete(inflightKey);
      }
    });
    inflightMap.set(inflightKey, pending);
  }
  const result = await pending;
  return json(result.body, result.status);
}

export async function handleCodexOauth(
  request: Request,
  env: any,
): Promise<Response> {
  const blocked = await requireCodexD1(request, env);
  if (blocked) return blocked;
  let body: any;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Invalid JSON" }, 400);
  }
  const parsed = parseCpaItem(body);
  if (!parsed.credential) {
    return json({ error: parsed.error || "Invalid body" }, 400);
  }
  if (!parsed.credential.account_id) {
    return json({ error: "缺少 account_id" }, 400);
  }
  if (!parsed.credential.access_token) {
    return json({ error: "缺少 access_token" }, 400);
  }
  const db = env.DB;
  await ensureSchemaFor(db);
  await upsertCodexCredentials(db, [parsed.credential], true);
  bumpStateSeq(getDbState(db));
  const row = await db
    .prepare("SELECT id FROM codex_accounts WHERE account_id = ?")
    .bind(parsed.credential.account_id)
    .first();
  return json({ ok: true, id: row ? row.id : null });
}

/** 整批或單筆、部分欄位狀態回寫（GHA 巡檢與本機代理低頻事件共用） */
export async function handleCodexStatus(
  request: Request,
  env: any,
): Promise<Response> {
  const blocked = await requireCodexD1(request, env);
  if (blocked) return blocked;
  let body: any;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Invalid JSON" }, 400);
  }
  const parsed = codexStatusSchema.safeParse(body);
  if (!parsed.success) {
    return json({ error: parsed.error.issues[0]?.message || "Invalid body" }, 400);
  }
  const db = env.DB;
  await ensureSchemaFor(db);
  const now = Date.now();
  const stmts: any[] = [];
  for (const u of parsed.data.updates) {
    const sets: string[] = ["updated_at = ?"];
    const params: any[] = [now];
    if ("usage" in u) {
      if (u.usage === null) {
        sets.push("usage_json = NULL");
      } else if (u.usage && typeof u.usage === "object" && !Array.isArray(u.usage)) {
        sets.push("usage_json = ?");
        params.push(JSON.stringify(u.usage));
      } else {
        return json({ error: "usage 必須是物件或 null" }, 400);
      }
    }
    if ("usage_error" in u) {
      sets.push("usage_error = ?");
      params.push(
        typeof u.usage_error === "string" && u.usage_error.trim()
          ? u.usage_error.trim().slice(0, 500)
          : null,
      );
    }
    if ("last_run" in u) {
      if (u.last_run === null) {
        sets.push("last_run_json = NULL");
      } else if (u.last_run && typeof u.last_run === "object" && !Array.isArray(u.last_run)) {
        sets.push("last_run_json = ?");
        params.push(JSON.stringify(u.last_run));
      } else {
        return json({ error: "last_run 必須是物件或 null" }, 400);
      }
    }
    if (u.recover_if_ok === true && u.proxy_disabled !== true) {
      sets.push("proxy_disabled = 0");
      sets.push("fail_count = 0");
    } else {
      if ("proxy_disabled" in u) {
        sets.push("proxy_disabled = ?");
        params.push(u.proxy_disabled ? 1 : 0);
      }
      if ("fail_count" in u) {
        sets.push("fail_count = ?");
        params.push(u.fail_count);
      }
    }
    if ("last_used_at" in u) {
      sets.push("last_used_at = ?");
      params.push(u.last_used_at);
    }
    if (sets.length === 1) continue;
    stmts.push(
      db
        .prepare(`UPDATE codex_accounts SET ${sets.join(", ")} WHERE id = ?`)
        .bind(...params, u.id),
    );
  }
  if (stmts.length) {
    await db.batch(stmts);
    const dbState = getDbState(db);
    for (const u of parsed.data.updates) {
      if (typeof u.last_used_at === "number" && u.last_used_at > 0) {
        const prev = dbState.codexLastUsed.get(u.id) ?? 0;
        if (u.last_used_at > prev) dbState.codexLastUsed.set(u.id, u.last_used_at);
        const prevW = dbState.codexLastUsedWritten.get(u.id) ?? 0;
        if (u.last_used_at > prevW) dbState.codexLastUsedWritten.set(u.id, u.last_used_at);
      }
    }
    bumpStateSeq(dbState);
  }
  return json({ ok: true, updated: stmts.length });
}

/** 本機代理背景上報原始請求／回應 payload，寫入既有 proxy_logs 表 */
export async function handleCodexLogs(
  request: Request,
  env: any,
): Promise<Response> {
  const blocked = await requireCodexD1(request, env);
  if (blocked) return blocked;
  let body: any;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Invalid JSON" }, 400);
  }
  const parsed = codexLogsSchema.safeParse(body);
  if (!parsed.success) {
    return json({ error: parsed.error.issues[0]?.message || "Invalid body" }, 400);
  }
  const d = parsed.data;
  const db = env.DB;
  await ensureSchemaFor(db);
  const dbState = getDbState(db);

  const ts =
    typeof d.ts === "number" && Number.isFinite(d.ts) && d.ts > 0
      ? d.ts
      : nowMs();
  const colo =
    typeof (request as any).cf?.colo === "string" && (request as any).cf.colo
      ? (request as any).cf.colo
      : null;
  const clientIp = extractClientIp(request);
  const rawUa = typeof d.user_agent === "string" ? d.user_agent.trim() : "";
  const userAgent = rawUa ? rawUa.slice(0, 512) : null;

  const row = {
    ts,
    alias: "codex",
    provider_type: "codex",
    method: d.method,
    path: d.path,
    model: d.model || null,
    stream: d.stream === true ? 1 : 0,
    status: d.status,
    ttfb_ms: typeof d.ttfb_ms === "number" ? d.ttfb_ms : null,
    duration_ms: typeof d.duration_ms === "number" ? d.duration_ms : null,
    key_id: null,
    api_key: d.account_label,
    colo,
    client_ip: clientIp,
    user_agent: userAgent,
    error: summarizeErrorText(d.error || null),
    req_body: sanitizeLogBody(d.req_body ?? null),
    res_body: sanitizeLogBody(d.res_body ?? null),
  };

  const accountId =
    typeof d.account_id === "string" ? d.account_id.trim() : "";
  const keyWrites: Array<() => any> = [];
  if (accountId) {
    const buildLastUsed = stageCodexLastUsed(db, dbState, accountId, ts);
    if (buildLastUsed) keyWrites.push(buildLastUsed);
  }
  await flushProxyWrites(db, dbState, keyWrites, row);
  return json({ ok: true });
}
