// Codex 帳號整合：上游常數、JWT claims、CPA JSON 與 token 刷新的純邏輯。
// 常數與流程對齊 gpt-checker/src/lib/{openai,jwt,tokens,export,usage}.ts
// 與 docs/codex-integration-plan-1205.md 第 6.1 節契約。
// 注意：Cloudflare Edge 僅 auth.openai.com 可直連；chatgpt.com 會被 403 擋下，
// 因此 Worker 端只做 token 刷新，usage / responses 一律由 GHA 與本地代理直連。

export const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
export const AUTH_URL = "https://auth.openai.com/oauth/authorize";
export const TOKEN_URL = "https://auth.openai.com/oauth/token";
export const REDIRECT_URI = "http://localhost:1455/auth/callback";
export const OAUTH_SCOPE = "openid email profile offline_access";
export const REFRESH_SCOPE = "openid profile email";
export const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
export const RESPONSES_URL = "https://chatgpt.com/backend-api/codex/responses";
export const CODEX_VERSION = "0.155.1";
export const CODEX_USER_AGENT = "codex_cli_rs/0.155.1";
export const CODEX_ORIGINATOR = "codex_cli_rs";
export const DEFAULT_HI_MODEL = "gpt-6-luna";

/** access token 到期前 5 分鐘內才需要刷新 */
export const REFRESH_MARGIN_MS = 5 * 60 * 1000;
/** refreshing_until 原子租約長度 */
export const REFRESH_LEASE_MS = 20_000;
/** codex 設定存於 store 表的單一 key */
export const CODEX_CONFIG_KEY = "codex_config";

/** refresh token 已無法使用的錯誤訊息（refresh_token_reused 需特別處理） */
const INVALID_GRANT_PATTERN =
  /refresh_token_reused|invalid_grant|refresh_token_expired|refresh_token_invalidated/i;

const AUTH_CLAIM = "https://api.openai.com/auth";
const PROFILE_CLAIM = "https://api.openai.com/profile";

export type CodexUpstreamKind = "refresh_invalid" | "refresh_failed";

export class CodexUpstreamError extends Error {
  kind: CodexUpstreamKind;
  status?: number;

  constructor(kind: CodexUpstreamKind, message: string, status?: number) {
    super(message);
    this.kind = kind;
    this.status = status;
  }
}

/** 被 Cloudflare 擋下的頁面：請求沒有進到 OpenAI，是執行環境（IP）的問題 */
export function isCloudflareBlock(body: string): boolean {
  return /cf-chl|challenge-platform|Just a moment|cf_clearance|Unable to load site/i.test(
    body,
  );
}

/** 將上游錯誤回應整理成短訊息；偵測 Cloudflare 擋下的頁面 */
export function describeUpstreamFailure(status: number, body: string): string {
  if (isCloudflareBlock(body)) {
    return `blocked by Cloudflare (HTTP ${status})`;
  }
  const compact = body.replace(/\s+/g, " ").trim().slice(0, 240);
  return `HTTP ${status}${compact ? `: ${compact}` : ""}`;
}

/** 只解碼、不驗簽（token 來源是 OpenAI 或使用者本人，只用來取 metadata） */
export function decodeJwtPayload(
  token: string | null | undefined,
): Record<string, any> | null {
  if (typeof token !== "string" || !token) return null;
  const parts = token.split(".");
  if (parts.length < 2) return null;
  try {
    const segment = parts[1];
    const b64 =
      segment.replace(/-/g, "+").replace(/_/g, "/") +
      "===".slice((segment.length + 3) % 4);
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const payload = JSON.parse(new TextDecoder().decode(bytes));
    return payload && typeof payload === "object" && !Array.isArray(payload)
      ? payload
      : null;
  } catch {
    return null;
  }
}

export interface CodexTokenClaims {
  accountId: string | null;
  email: string | null;
  planType: string | null;
  /** unix 秒 */
  exp: number | null;
}

export function codexClaimsOf(token: string | null | undefined): CodexTokenClaims {
  const p = decodeJwtPayload(token);
  if (!p) {
    return { accountId: null, email: null, planType: null, exp: null };
  }
  const auth = p[AUTH_CLAIM];
  const profile = p[PROFILE_CLAIM];
  return {
    accountId:
      auth && typeof auth === "object" && typeof auth.chatgpt_account_id === "string"
        ? auth.chatgpt_account_id
        : null,
    email:
      typeof p.email === "string"
        ? p.email
        : profile && typeof profile === "object" && typeof profile.email === "string"
          ? profile.email
          : null,
    planType:
      auth && typeof auth === "object" && typeof auth.chatgpt_plan_type === "string"
        ? auth.chatgpt_plan_type
        : null,
    exp: typeof p.exp === "number" ? p.exp : null,
  };
}

// ── CPA JSON（CLIProxyAPI 憑證檔格式）──────────────────────────────────────

/** 匯入 / OAuth 上傳後的標準化憑證（時間戳一律為 Unix 毫秒） */
export interface CodexCredential {
  id_token: string;
  access_token: string;
  refresh_token: string;
  account_id: string;
  email: string;
  plan_type: string;
  expires_at: number;
  last_refresh: string;
}

const nonEmptyString = (v: any): string | null =>
  typeof v === "string" && v.trim() ? v.trim() : null;

/**
 * 解析單筆 CPA JSON（僅支援此格式，欄位對齊 gpt-checker/src/lib/export.ts）。
 * account_id 缺失時嘗試從 id_token / access_token claims 取得；
 * 都沒有則以 email 做為去重鍵（此類帳號無法用於轉發，需重新登入補齊）。
 */
export function parseCpaItem(value: any): {
  credential?: CodexCredential;
  error?: string;
} {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { error: "不是 JSON 物件" };
  }
  const type = typeof value.type === "string" ? value.type.trim() : "";
  if (type && type !== "codex") {
    return { error: `不支援的憑證類型: ${type}` };
  }
  const refreshToken = nonEmptyString(value.refresh_token);
  if (!refreshToken) return { error: "缺少 refresh_token" };
  const idToken = nonEmptyString(value.id_token) ?? "";
  const accessToken = nonEmptyString(value.access_token) ?? "";
  const idClaims = codexClaimsOf(idToken);
  const atClaims = codexClaimsOf(accessToken);
  const accountId =
    nonEmptyString(value.account_id) ??
    idClaims.accountId ??
    atClaims.accountId ??
    "";
  const email =
    nonEmptyString(value.email) ?? idClaims.email ?? atClaims.email ?? "";
  if (!accountId && !email) {
    return { error: "缺少 account_id（或 email），且無法從 token 取得" };
  }
  const planType =
    nonEmptyString(value.plan_type) ??
    idClaims.planType ??
    atClaims.planType ??
    "";

  let expiresAt = 0;
  const expired = nonEmptyString(value.expired);
  if (expired) {
    const t = Date.parse(expired);
    if (!Number.isNaN(t)) expiresAt = t;
  }
  if (
    !expiresAt &&
    typeof value.expires_at === "number" &&
    Number.isFinite(value.expires_at)
  ) {
    expiresAt = value.expires_at;
  }
  if (!expiresAt && atClaims.exp) expiresAt = atClaims.exp * 1000;

  return {
    credential: {
      id_token: idToken,
      access_token: accessToken,
      refresh_token: refreshToken,
      account_id: accountId,
      email,
      plan_type: planType,
      expires_at: expiresAt,
      last_refresh: nonEmptyString(value.last_refresh) ?? "",
    },
  };
}

/** D1 資料列 → CPA 匯出格式（單筆；last_refresh 以 updated_at 近似） */
export function toCpa(row: any): any {
  const out: any = {
    id_token: row.id_token || "",
    access_token: row.access_token || "",
    refresh_token: row.refresh_token || "",
    account_id: row.account_id || "",
    last_refresh: row.updated_at
      ? new Date(Number(row.updated_at)).toISOString()
      : "",
    email: row.email || "",
    type: "codex",
    expired: row.expires_at
      ? new Date(Number(row.expires_at)).toISOString()
      : "",
  };
  if (row.plan_type) out.plan_type = row.plan_type;
  return out;
}

// ── Codex 設定（store 表單一 key）──────────────────────────────────────────

export interface CodexConfig {
  repo_url: string;
  manual_mode: "hi" | "usage";
  discord_webhook_url: string;
}

export const DEFAULT_CODEX_CONFIG: CodexConfig = {
  repo_url: "",
  manual_mode: "usage",
  discord_webhook_url: "",
};

export function normalizeCodexConfig(raw: any): CodexConfig {
  const c = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  return {
    repo_url: typeof c.repo_url === "string" ? c.repo_url.trim() : "",
    manual_mode: c.manual_mode === "hi" ? "hi" : "usage",
    discord_webhook_url:
      typeof c.discord_webhook_url === "string"
        ? c.discord_webhook_url.trim()
        : "",
  };
}

// ── Token 刷新（雲端集中執行；auth.openai.com 可由 Edge 直連）──────────────

export interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  expires_in?: number;
}

/** 以 form 編碼 POST 到 token endpoint */
export async function postTokenEndpoint(
  form: Record<string, string>,
): Promise<{ status: number; body: string }> {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(25_000),
  });
  return { status: res.status, body: await res.text() };
}

export function parseTokenResponse(body: string): TokenResponse {
  let data: TokenResponse;
  try {
    data = JSON.parse(body);
  } catch {
    throw new CodexUpstreamError(
      "refresh_failed",
      "token endpoint returned invalid JSON",
    );
  }
  if (
    !data ||
    typeof data.access_token !== "string" ||
    !data.access_token
  ) {
    throw new CodexUpstreamError(
      "refresh_failed",
      "token response missing access_token",
    );
  }
  return data;
}

export async function requestRefresh(refreshToken: string): Promise<TokenResponse> {
  let res: { status: number; body: string };
  try {
    res = await postTokenEndpoint({
      client_id: CLIENT_ID,
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      scope: REFRESH_SCOPE,
    });
  } catch (err: any) {
    throw new CodexUpstreamError(
      "refresh_failed",
      `token refresh request failed: ${err?.message || err}`,
    );
  }
  if (res.status !== 200) {
    const kind =
      (res.status === 400 || res.status === 401) &&
      INVALID_GRANT_PATTERN.test(res.body)
        ? "refresh_invalid"
        : "refresh_failed";
    throw new CodexUpstreamError(
      kind,
      `token refresh failed: ${describeUpstreamFailure(res.status, res.body)}`,
      res.status,
    );
  }
  return parseTokenResponse(res.body);
}

export interface RefreshedFields {
  id_token: string;
  access_token: string;
  refresh_token: string;
  /** Unix 毫秒 */
  expires_at: number;
  email: string | null;
  plan_type: string | null;
  last_refresh: string;
}

/** 把 token 回應合併到既有 token；回應沒帶的 refresh/id token 就沿用舊的 */
export function applyTokenResponse(
  prev: Pick<CodexCredential, "id_token" | "access_token" | "refresh_token">,
  data: TokenResponse,
  now = Date.now(),
): RefreshedFields {
  const idToken = data.id_token || prev.id_token;
  const claims = codexClaimsOf(idToken);
  const expiresAt = data.expires_in
    ? now + data.expires_in * 1000
    : (codexClaimsOf(data.access_token).exp ?? 0) * 1000;
  return {
    id_token: idToken,
    access_token: data.access_token,
    refresh_token: data.refresh_token || prev.refresh_token,
    expires_at: expiresAt,
    email: claims.email,
    plan_type: claims.planType,
    last_refresh: new Date(now).toISOString(),
  };
}
