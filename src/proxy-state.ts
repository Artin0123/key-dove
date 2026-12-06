import {
  parseJsonObject,
  deepEqual,
  parseExtraBody,
  runInBackground,
} from "./utils";
import {
  SETTINGS_KEY,
  PROXY_TEST_MODELS_KEY,
  withSettingsDefaults,
  normalizeProxyTestModels,
  settingsVersion,
  providerFpEntries,
  providerKeys,
  providerModels,
  D1_IN_CHUNK_SIZE,
} from "./settings";
import {
  D1_SCHEMA,
  isSchemaReady,
  markSchemaReady,
} from "./storage";

export const SNAPSHOT_SOFT_TTL_MS = 10_000;
export const SNAPSHOT_HARD_TTL_MS = 60_000;
export const INCREMENTAL_OVERLAP_MS = 2_000;
export const LAST_USED_WRITE_INTERVAL_MS = 60_000;
export const PROXY_UPSTREAM_TIMEOUT_MS = 60_000;

let _clock = () => Date.now();
let _random = () => Math.random();
let _logCleanupEvery = 50;
let _upstreamTimeoutMs = PROXY_UPSTREAM_TIMEOUT_MS;

export function nowMs(): number {
  return _clock();
}

export function randFloat(): number {
  return _random();
}

export function getLogCleanupEvery(): number {
  return _logCleanupEvery;
}

export function getUpstreamTimeoutMs(): number {
  return _upstreamTimeoutMs;
}

export function proxyTestHooks() {
  return {
    setClock(fn: any) {
      _clock = typeof fn === "function" ? fn : () => Date.now();
    },
    resetClock() {
      _clock = () => Date.now();
    },
    setRandom(fn: any) {
      _random = typeof fn === "function" ? fn : () => Math.random();
    },
    resetRandom() {
      _random = () => Math.random();
    },
    setLogCleanupEvery(n: any) {
      _logCleanupEvery = Math.max(1, Number(n) || 50);
    },
    resetLogCleanupEvery() {
      _logCleanupEvery = 50;
    },
    setUpstreamTimeoutMs(ms: any) {
      _upstreamTimeoutMs = Math.max(50, Number(ms) || PROXY_UPSTREAM_TIMEOUT_MS);
    },
    resetUpstreamTimeoutMs() {
      _upstreamTimeoutMs = PROXY_UPSTREAM_TIMEOUT_MS;
    },
    getDbState(db: any) {
      return getDbState(db);
    },
    invalidateSnapshot(db: any) {
      invalidateSnapshot(db);
    },
  };
}

export const snapshotsByDb = new WeakMap<object, any>();

export function getDbState(db: any): any {
  let st = snapshotsByDb.get(db);
  if (!st) {
    st = {
      epoch: 0,
      snapshot: null,
      inflight: null,
      stateSeq: nowMs(),
      logWriteCounter: 0,
      logFacets: null,
      codexLastUsed: new Map<string, number>(),
      codexLastUsedWritten: new Map<string, number>(),
    };
    snapshotsByDb.set(db, st);
  }
  return st;
}

export function bumpStateSeq(dbState: any): number {
  const now = nowMs();
  dbState.stateSeq = Math.max(dbState.stateSeq + 1, now);
  return dbState.stateSeq;
}

export function invalidateSnapshot(db: any): void {
  if (!db) return;
  const st = getDbState(db);
  st.epoch += 1;
  st.snapshot = null;
  st.inflight = null;
  bumpStateSeq(st);
}

export function parseStoreBatchRows(rows: any[]): { rawSettings: any; settings: any; testModels: any } {
  let rawSettings = null;
  let rawTestModels = null;
  for (const r of rows || []) {
    if (r.k === SETTINGS_KEY) rawSettings = parseJsonObject(r.v);
    else if (r.k === PROXY_TEST_MODELS_KEY) rawTestModels = parseJsonObject(r.v);
  }
  const settings = withSettingsDefaults(rawSettings);
  const testModels = normalizeProxyTestModels(rawTestModels);
  return { rawSettings, settings, testModels };
}

export function buildKeyStateSyncStmts(db: any, entries: any[], existingRows: any[], now: number): any[] {
  const wanted: any[] = [];
  for (const { provider: p, fp } of entries || []) {
    for (const apiKey of providerKeys(p)) wanted.push({ fp, apiKey });
  }

  const identity = (row: any) => `${row.fp}\u0000${row.api_key}`;
  const wantedSet = new Set(wanted.map((w) => `${w.fp}\u0000${w.apiKey}`));
  const existingSet = new Set((existingRows || []).map(identity));
  const stmts: any[] = [];

  const staleIds = (existingRows || [])
    .filter((r) => !wantedSet.has(identity(r)))
    .map((r) => r.id);
  for (let i = 0; i < staleIds.length; i += D1_IN_CHUNK_SIZE) {
    const chunk = staleIds.slice(i, i + D1_IN_CHUNK_SIZE);
    const sql = `DELETE FROM key_state WHERE id IN (${chunk.map(() => "?").join(",")})`;
    stmts.push(db.prepare(sql).bind(...chunk));
  }

  const missing = wanted.filter(
    (w) => !existingSet.has(`${w.fp}\u0000${w.apiKey}`),
  );
  for (let i = 0; i < missing.length; i += 30) {
    const chunk = missing.slice(i, i + 30);
    const sql =
      "INSERT INTO key_state (fp, api_key, last_used_at, fail_count, disabled, updated_at) " +
      `VALUES ${chunk.map(() => "(?, ?, NULL, 0, 0, ?)").join(",")} ` +
      "ON CONFLICT(fp, api_key) DO NOTHING";
    const params: any[] = [];
    for (const w of chunk) params.push(w.fp, w.apiKey, now);
    stmts.push(db.prepare(sql).bind(...params));
  }

  return stmts;
}

export async function buildSnapshotFromFullRows(
  db: any,
  prevSnapshot: any,
  settings: any,
  testModels: any,
  keyRows: any[],
): Promise<any> {
  const providers = Array.isArray(settings.providers) ? settings.providers : [];
  const entries = await providerFpEntries(providers);

  const syncStmts = buildKeyStateSyncStmts(db, entries, keyRows, nowMs());
  let finalRows = keyRows;
  if (syncStmts.length) {
    await db.batch(syncStmts);
    const reloaded = await db
      .prepare(
        "SELECT id, fp, api_key, last_used_at, fail_count, disabled, updated_at " +
          "FROM key_state ORDER BY id ASC",
      )
      .all();
    finalRows = reloaded.results || [];
  }

  let maxUpdatedAt = 0;
  const rowsByFpKey = new Map<string, Map<string, any>>();
  for (const row of finalRows) {
    const updatedAt = Number(row.updated_at) || 0;
    if (updatedAt > maxUpdatedAt) maxUpdatedAt = updatedAt;
    if (!rowsByFpKey.has(row.fp)) rowsByFpKey.set(row.fp, new Map());
    rowsByFpKey.get(row.fp)!.set(row.api_key, row);
  }

  const providersByAlias = new Map<string, any>();
  const providersByFp = new Map<string, any>();
  const providerList: any[] = [];

  for (const { provider: p, providerType, apiBase, fp } of entries) {
    const alias = typeof p.alias === "string" ? p.alias.trim() : "";
    let host = apiBase;
    try {
      host = new URL(apiBase).hostname;
    } catch {}
    const configuredKeys = providerKeys(p);
    const fpRows = rowsByFpKey.get(fp) || new Map();
    const prevFp = prevSnapshot ? prevSnapshot.providersByFp.get(fp) : null;

    const list: any[] = [];
    const byId = new Map<number, any>();
    const byApiKey = new Map<string, any>();

    for (const apiKey of configuredKeys) {
      const row = fpRows.get(apiKey);
      if (!row) continue;
      const id = Number(row.id);
      const prevEntry = prevFp ? prevFp.byId.get(id) : null;
      const rowUpdatedAt = Number(row.updated_at) || 0;
      const rowLastUsed =
        row.last_used_at == null ? null : Number(row.last_used_at);

      let lastUsedAt = rowLastUsed;
      if (prevEntry && prevEntry.lastUsedAt !== null) {
        lastUsedAt =
          lastUsedAt === null
            ? prevEntry.lastUsedAt
            : Math.max(lastUsedAt, prevEntry.lastUsedAt);
      }

      let failCount = Number(row.fail_count) || 0;
      let disabled = !!row.disabled;
      let localMutatedAt = 0;
      let lastWritten = rowLastUsed;

      if (prevEntry) {
        lastWritten = prevEntry.lastWritten;
        localMutatedAt = prevEntry.localMutatedAt;
        if (rowUpdatedAt < prevEntry.localMutatedAt) {
          failCount = prevEntry.failCount;
          disabled = prevEntry.disabled;
        }
      }

      const entry = {
        id,
        fp,
        apiKey,
        disabled,
        failCount,
        lastUsedAt,
        lastWritten,
        localMutatedAt,
      };
      list.push(entry);
      byId.set(id, entry);
      byApiKey.set(apiKey, entry);
    }

    let cursor = 0;
    if (list.length > 0) {
      if (prevFp && Number.isInteger(prevFp.cursor)) {
        cursor = prevFp.cursor % list.length;
      } else {
        cursor = Math.floor(randFloat() * list.length) % list.length;
      }
    }

    const fpState = { cursor, list, byId, byApiKey };
    providersByFp.set(fp, fpState);

    const meta = {
      fp,
      alias,
      host,
      apiBase: apiBase.replace(/\/+$/, ""),
      providerType,
      enabled: p.enabled !== false,
      models: providerModels(p),
      configuredKeys,
      extraBody: parseExtraBody(p),
      customHeaders: Array.isArray(p.custom_headers) ? p.custom_headers : [],
      testPath: typeof p.test_path === "string" ? p.test_path.trim() : "",
      provider: p,
    };
    providerList.push(meta);
    if (alias) {
      providersByAlias.set(alias, meta);
    }
  }

  const now = nowMs();
  return {
    loadedAt: now,
    settingsVersion: settingsVersion(settings),
    settings,
    testModels,
    keyStateSeen: maxUpdatedAt || now,
    providersByAlias,
    providersByFp,
    providerList,
  };
}

export async function loadSnapshotCold(db: any, dbState: any, expectedEpoch = dbState.epoch): Promise<any> {
  const needDdl = !isSchemaReady(db);
  const stmts: any[] = [];
  if (needDdl) {
    for (const sql of D1_SCHEMA) stmts.push(db.prepare(sql));
  }
  const offset = stmts.length;
  stmts.push(
    db
      .prepare("SELECT k, v FROM store WHERE k IN (?, ?)")
      .bind(SETTINGS_KEY, PROXY_TEST_MODELS_KEY),
    db.prepare(
      "SELECT id, fp, api_key, last_used_at, fail_count, disabled, updated_at " +
        "FROM key_state ORDER BY id ASC",
    ),
    db.prepare(
      "SELECT MAX(updated_at) AS max_u, COUNT(*) AS cnt FROM codex_accounts",
    ),
  );
  const batchRes = await db.batch(stmts);
  if (needDdl) markSchemaReady(db);
  if (dbState.epoch !== expectedEpoch) {
    return triggerSnapshotRefresh(db, dbState, true);
  }

  const storeRows = batchRes[offset]?.results || [];
  const keyRows = batchRes[offset + 1]?.results || [];
  const codexMetaRow = (batchRes[offset + 2]?.results || [])[0];
  const codexMarker = `${Number(codexMetaRow?.max_u) || 0}:${Number(codexMetaRow?.cnt) || 0}`;
  const { settings, testModels } = parseStoreBatchRows(storeRows);
  const next = await buildSnapshotFromFullRows(
    db,
    dbState.snapshot,
    settings,
    testModels,
    keyRows,
  );
  next.codexMarker = codexMarker;
  if (dbState.epoch !== expectedEpoch) {
    return triggerSnapshotRefresh(db, dbState, true);
  }
  dbState.snapshot = next;
  bumpStateSeq(dbState);
  return next;
}

export async function refreshSnapshotIncremental(
  db: any,
  dbState: any,
  expectedEpoch = dbState.epoch,
): Promise<any> {
  const prev = dbState.snapshot;
  if (!prev) return loadSnapshotCold(db, dbState, expectedEpoch);

  const since = Math.max(0, prev.keyStateSeen - INCREMENTAL_OVERLAP_MS);
  const batchRes = await db.batch([
    db
      .prepare("SELECT k, v FROM store WHERE k IN (?, ?)")
      .bind(SETTINGS_KEY, PROXY_TEST_MODELS_KEY),
    db
      .prepare(
        "SELECT id, fp, api_key, last_used_at, fail_count, disabled, updated_at " +
          "FROM key_state WHERE updated_at >= ? ORDER BY id ASC",
      )
      .bind(since),
    db.prepare(
      "SELECT MAX(updated_at) AS max_u, COUNT(*) AS cnt FROM codex_accounts",
    ),
  ]);
  if (dbState.epoch !== expectedEpoch) {
    return triggerSnapshotRefresh(db, dbState, true);
  }

  const storeRows = batchRes[0]?.results || [];
  const deltaRows = batchRes[1]?.results || [];
  const codexMetaRow = (batchRes[2]?.results || [])[0];
  const nextCodexMarker = `${Number(codexMetaRow?.max_u) || 0}:${Number(codexMetaRow?.cnt) || 0}`;
  const { settings, testModels } = parseStoreBatchRows(storeRows);
  const nextVer = settingsVersion(settings);

  if (nextVer !== prev.settingsVersion) {
    const fullRowsRes = await db
      .prepare(
        "SELECT id, fp, api_key, last_used_at, fail_count, disabled, updated_at " +
          "FROM key_state ORDER BY id ASC",
      )
      .all();
    if (dbState.epoch !== expectedEpoch) {
      return triggerSnapshotRefresh(db, dbState, true);
    }
    const rebuilt = await buildSnapshotFromFullRows(
      db,
      prev,
      settings,
      testModels,
      fullRowsRes.results || [],
    );
    rebuilt.codexMarker = nextCodexMarker;
    if (dbState.epoch !== expectedEpoch) {
      return triggerSnapshotRefresh(db, dbState, true);
    }
    dbState.snapshot = rebuilt;
    bumpStateSeq(dbState);
    return rebuilt;
  }

  let changed = false;
  if (prev.codexMarker !== nextCodexMarker) {
    prev.codexMarker = nextCodexMarker;
    changed = true;
  }
  if (!deepEqual(prev.testModels, testModels)) {
    prev.testModels = testModels;
    changed = true;
  }

  let maxUpdatedAt = prev.keyStateSeen;
  for (const row of deltaRows) {
    const rowUpdatedAt = Number(row.updated_at) || 0;
    if (rowUpdatedAt > maxUpdatedAt) maxUpdatedAt = rowUpdatedAt;
    const fpState = prev.providersByFp.get(row.fp);
    if (!fpState) continue;
    const id = Number(row.id);
    const entry = fpState.byId.get(id);
    if (!entry) continue;

    const rowLastUsed =
      row.last_used_at == null ? null : Number(row.last_used_at);
    if (
      rowLastUsed !== null &&
      (entry.lastUsedAt === null || rowLastUsed > entry.lastUsedAt)
    ) {
      entry.lastUsedAt = rowLastUsed;
      changed = true;
    }

    if (rowUpdatedAt >= entry.localMutatedAt) {
      const nextFail = Number(row.fail_count) || 0;
      const nextDisabled = !!row.disabled;
      if (entry.failCount !== nextFail || entry.disabled !== nextDisabled) {
        entry.failCount = nextFail;
        entry.disabled = nextDisabled;
        changed = true;
      }
    }
  }

  prev.keyStateSeen = maxUpdatedAt;
  prev.loadedAt = nowMs();
  if (changed) bumpStateSeq(dbState);
  return prev;
}

export function triggerSnapshotRefresh(db: any, dbState: any, forceFull: boolean): Promise<any> {
  if (dbState.inflight) return dbState.inflight;
  const startEpoch = dbState.epoch;
  const task = (
    forceFull || !dbState.snapshot
      ? loadSnapshotCold(db, dbState, startEpoch)
      : refreshSnapshotIncremental(db, dbState, startEpoch)
  ).finally(() => {
    if (dbState.inflight === task) {
      dbState.inflight = null;
    }
  });
  dbState.inflight = task;
  return task;
}

export async function getSnapshot(env: any, ctx: any): Promise<any> {
  const db = env.DB;
  const dbState = getDbState(db);
  if (!dbState.snapshot) {
    return await triggerSnapshotRefresh(db, dbState, true);
  }
  const age = nowMs() - dbState.snapshot.loadedAt;
  if (age < SNAPSHOT_SOFT_TTL_MS) {
    return dbState.snapshot;
  }
  if (age < SNAPSHOT_HARD_TTL_MS) {
    if (!dbState.inflight) {
      runInBackground(ctx, triggerSnapshotRefresh(db, dbState, false));
    }
    return dbState.snapshot;
  }
  return await triggerSnapshotRefresh(db, dbState, false);
}

export function pickKeyFromSnapshot(dbState: any, fp: string, triedIds: Set<number>): any {
  const fpState = dbState.snapshot?.providersByFp.get(fp);
  if (!fpState || !fpState.list.length) return null;
  const list = fpState.list;
  const n = list.length;
  for (let offset = 0; offset < n; offset++) {
    const idx = (fpState.cursor + offset) % n;
    const entry = list[idx];
    if (entry.disabled || triedIds.has(entry.id)) continue;
    fpState.cursor = (idx + 1) % n;
    entry.lastUsedAt = nowMs();
    bumpStateSeq(dbState);
    return entry;
  }
  return null;
}

export function stageProxyKeyFailure(db: any, dbState: any, entry: any, threshold: number, includeLastUsed: boolean): (() => any) | null {
  const now = nowMs();
  if (!entry.disabled && entry.failCount < threshold) {
    entry.failCount = Math.min(threshold, entry.failCount + 1);
    if (entry.failCount >= threshold) entry.disabled = true;
    entry.localMutatedAt = now;
    bumpStateSeq(dbState);
    if (includeLastUsed && entry.lastUsedAt !== null) {
      entry.lastWritten = entry.lastUsedAt;
      const usedAt = entry.lastUsedAt;
      return () =>
        db
          .prepare(
            "UPDATE key_state " +
              "SET last_used_at = MAX(COALESCE(last_used_at, 0), ?), " +
              "    fail_count = MIN(?, fail_count + 1), " +
              "    disabled = CASE WHEN fail_count + 1 >= ? THEN 1 ELSE disabled END, " +
              "    updated_at = ? " +
              "WHERE id = ? AND disabled = 0 AND fail_count < ?",
          )
          .bind(usedAt, threshold, threshold, now, entry.id, threshold);
    }
    return () =>
      db
        .prepare(
          "UPDATE key_state " +
            "SET fail_count = MIN(?, fail_count + 1), " +
            "    disabled = CASE WHEN fail_count + 1 >= ? THEN 1 ELSE disabled END, " +
            "    updated_at = ? " +
            "WHERE id = ? AND disabled = 0 AND fail_count < ?",
        )
        .bind(threshold, threshold, now, entry.id, threshold);
  }
  return null;
}

export function stageProxyKeySuccess(db: any, dbState: any, entry: any): (() => any) | null {
  const now = nowMs();
  const hadFail = !entry.disabled && entry.failCount > 0;
  if (hadFail) {
    entry.failCount = 0;
    entry.localMutatedAt = now;
    bumpStateSeq(dbState);
  }
  const usedAt = entry.lastUsedAt ?? now;
  const needLastUsedWrite =
    entry.lastWritten === null ||
    now - entry.lastWritten >= LAST_USED_WRITE_INTERVAL_MS;
  if (!hadFail && !needLastUsedWrite) return null;

  entry.lastWritten = usedAt;
  return () =>
    db
      .prepare(
        "UPDATE key_state " +
          "SET last_used_at = MAX(COALESCE(last_used_at, 0), ?), " +
          "    fail_count = CASE WHEN disabled = 0 THEN 0 ELSE fail_count END, " +
          "    updated_at = ? " +
          "WHERE id = ?",
      )
      .bind(usedAt, now, entry.id);
}

/** 對齊 API Key 的 60s 節流邏輯：立即更新記憶體 last_used_at 並推進 stateSeq，每 60s 最多寫入 D1 一次 */
export function stageCodexLastUsed(
  db: any,
  dbState: any,
  accountId: string,
  usedAt = nowMs(),
): (() => any) | null {
  if (!accountId) return null;
  const prevUsed = dbState.codexLastUsed.get(accountId) ?? 0;
  const effectiveUsed = Math.max(prevUsed, usedAt);
  dbState.codexLastUsed.set(accountId, effectiveUsed);
  bumpStateSeq(dbState);

  const lastWritten = dbState.codexLastUsedWritten.get(accountId);
  if (
    lastWritten !== undefined &&
    effectiveUsed - lastWritten < LAST_USED_WRITE_INTERVAL_MS
  ) {
    return null;
  }

  dbState.codexLastUsedWritten.set(accountId, effectiveUsed);
  const now = nowMs();
  return () =>
    db
      .prepare(
        "UPDATE codex_accounts " +
          "SET last_used_at = MAX(COALESCE(last_used_at, 0), ?), " +
          "    updated_at = ? " +
          "WHERE id = ?",
      )
      .bind(effectiveUsed, now, accountId);
}
