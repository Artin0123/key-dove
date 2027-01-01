import { providerFingerprint } from "./utils";
import { DEFAULT_KEEPALIVE_MODEL } from "./codex";

export const SETTINGS_KEY = "app_settings";
export const PROXY_TEST_MODELS_KEY = "proxy_test_models";

export const DEFAULT_CODEX_TEST_MODEL = DEFAULT_KEEPALIVE_MODEL;

export const DEFAULT_SETTINGS = {
  providers: [],
  github_url: "",
  discord_webhook_url: "",
  proxy_password: "",
  proxy_fail_threshold: 3,
  proxy_max_retries: 3,
  codex_local_port: 18787,
  codex_test_model: DEFAULT_CODEX_TEST_MODEL,
  version: 0,
};

// Safely below Cloudflare D1's 100 bound-parameter limit per statement
export const D1_IN_CHUNK_SIZE = 90;

export const PROXY_INT_LIMITS: Record<string, { min: number; max: number | null; fallback: number }> = {
  proxy_fail_threshold: { min: 1, max: null, fallback: 3 },
  proxy_max_retries: { min: 0, max: 3, fallback: 3 },
  codex_local_port: { min: 1, max: 65535, fallback: 18787 },
};

export function isHttpUrl(rawUrl: string): boolean {
  return /^https?:\/\/\S+/i.test(rawUrl);
}

export function isLoopbackHttpHost(hostname: string): boolean {
  const h = String(hostname || "").toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "[::1]" || h === "::1";
}

export function isPrivateOrReservedIpLiteral(hostname: string): boolean {
  let raw = String(hostname || "")
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (!raw || isLoopbackHttpHost(raw)) return false;

  // Normalize alternative representations (hex e.g. 0x7f.1, octal, dword)
  try {
    const parsed = new URL(`http://${raw}`).hostname.replace(/^\[|\]$/g, "");
    if (parsed) raw = parsed.toLowerCase();
  } catch {}

  if (isLoopbackHttpHost(raw)) return false;

  // IPv4 literal check
  const ipv4Match = raw.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const [a, b, c, d] = ipv4Match.slice(1).map(Number);
    if (a > 255 || b > 255 || c > 255 || d > 255) return true;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a >= 224) return true;
    return false;
  }

  // IPv6 literal check
  if (raw.includes(":")) {
    if (raw === "::" || raw.startsWith("::ffff:") || raw.startsWith("64:ff9b:")) return true;
    if (/^(?:fc|fd)[0-9a-f]{0,2}:/.test(raw)) return true;
    if (/^fe[89ab][0-9a-f]:/.test(raw)) return true;
    if (raw.startsWith("ff")) return true;
  }
  return false;
}

export function hasPathTraversalSegment(rawPath: string): boolean {
  const s = String(rawPath || "");
  return /(?:^|[\\/]|%(?:25)*2f)\.\.(?:[\\/]|%(?:25)*2f|$)|%(?:25)*2e|%(?:25)*5c/i.test(s);
}

export function validateApiBaseUrl(rawBase: string, selfHost = ""): string | null {
  const trimmed = typeof rawBase === "string" ? rawBase.trim() : "";
  if (!trimmed) return "api_base 不能為空";
  if (hasPathTraversalSegment(trimmed)) {
    return "api_base 不能包含路徑穿越片段 (..)";
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return `api_base "${trimmed}" 不是有效的 URL`;
  }
  if (parsed.username || parsed.password) {
    return "api_base 不能包含帳號或密碼 (userinfo)";
  }
  if (parsed.search) {
    return "api_base 不能包含查詢參數 (?query)";
  }
  if (parsed.hash) {
    return "api_base 不能包含片段 (#fragment)";
  }
  if (
    selfHost &&
    parsed.host &&
    parsed.host.toLowerCase() === String(selfHost).toLowerCase()
  ) {
    return "api_base 不能指向目前代理站台自身";
  }
  if (isPrivateOrReservedIpLiteral(parsed.hostname)) {
    return "api_base 不能指向內網或保留 IP 位址";
  }
  if (parsed.protocol === "https:") {
    return parsed.hostname ? null : "api_base 缺少有效網域";
  }
  if (parsed.protocol === "http:" && isLoopbackHttpHost(parsed.hostname)) {
    return null;
  }
  return "api_base 必須使用 https://（本機測試僅允許 http://127.0.0.1 或 http://localhost）";
}

export function validateProviderApiBases(providers: any[], selfHost = ""): string | null {
  for (let i = 0; i < providers.length; i++) {
    const p = providers[i];
    if (!p || typeof p !== "object") continue;
    const err = validateApiBaseUrl(p.api_base, selfHost);
    if (err) return `providers[${i}].${err}`;
  }
  return null;
}

export function clampOrDefaultInt(value: any, spec: { min: number; max: number | null; fallback: number }): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < spec.min) return spec.fallback;
  if (spec.max !== null && n > spec.max) return spec.max;
  return n;
}

export function parseIntSetting(rawVal: any, existingVal: any, field: string): { value: number | null; error: string | null } {
  const spec = PROXY_INT_LIMITS[field];
  if (rawVal === undefined) {
    return { value: clampOrDefaultInt(existingVal, spec), error: null };
  }
  if (rawVal === "" || rawVal === null) {
    return { value: spec.fallback, error: null };
  }
  const n = typeof rawVal === "string" ? Number(rawVal.trim()) : Number(rawVal);
  if (!Number.isInteger(n) || n < spec.min || (spec.max !== null && n > spec.max)) {
    const range =
      spec.max === null ? `>= ${spec.min}` : `${spec.min} ~ ${spec.max}`;
    return { value: null, error: `${field} 必須是 ${range} 的整數` };
  }
  return { value: n, error: null };
}

export function withSettingsDefaults(raw: any): any {
  const s = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  return {
    ...DEFAULT_SETTINGS,
    ...s,
    proxy_password: typeof s.proxy_password === "string" ? s.proxy_password : "",
    proxy_fail_threshold: clampOrDefaultInt(
      s.proxy_fail_threshold,
      PROXY_INT_LIMITS.proxy_fail_threshold,
    ),
    proxy_max_retries: clampOrDefaultInt(
      s.proxy_max_retries,
      PROXY_INT_LIMITS.proxy_max_retries,
    ),
    codex_local_port: clampOrDefaultInt(
      s.codex_local_port,
      PROXY_INT_LIMITS.codex_local_port,
    ),
    codex_test_model:
      typeof s.codex_test_model === "string" && s.codex_test_model.trim()
        ? s.codex_test_model.trim()
        : DEFAULT_CODEX_TEST_MODEL,
  };
}

export function settingsVersion(settings: any): number {
  return typeof settings?.version === "number" ? settings.version : 0;
}

export const PROXY_ALIAS_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

import {
  splitUniqueDelimited,
  normalizeModels,
  normalizeKeys,
} from "../shared/utils";

export { splitUniqueDelimited };
export const normalizeModelsString = normalizeModels;
export const normalizeKeysString = normalizeKeys;

export function providerKeys(provider: any): string[] {
  if (!provider || typeof provider.keys !== "string") return [];
  return splitUniqueDelimited(provider.keys, "\n");
}

export function providerModels(provider: any): string[] {
  if (!provider || typeof provider.models !== "string") return [];
  return splitUniqueDelimited(provider.models, /[,\r\n]+/);
}

export function normalizeProviderForStorage(p: any): any {
  if (!p || typeof p !== "object") return p;
  const out = { ...p };
  delete out.gateway_provider;
  if (typeof p.api_base === "string") {
    out.api_base = p.api_base.trim().replace(/\/+$/, "");
  }
  if (typeof p.alias === "string") {
    const alias = p.alias.trim();
    if (alias) out.alias = alias;
    else delete out.alias;
  }
  if (out.provider_type === "google") {
    delete out.test_path;
  } else if (typeof p.test_path === "string") {
    const tp = p.test_path.trim();
    if (tp) out.test_path = tp.startsWith("/") ? tp : "/" + tp;
    else delete out.test_path;
  }
  if (typeof p.keys === "string") {
    out.keys = normalizeKeysString(p.keys);
  }
  if (typeof p.models === "string") {
    out.models = normalizeModelsString(p.models);
  }
  if (p.max_concurrency !== undefined && p.max_concurrency !== null && p.max_concurrency !== "") {
    out.max_concurrency = p.max_concurrency;
  } else {
    delete out.max_concurrency;
  }
  if (typeof p.extra_body === "string") {
    const eb = p.extra_body.trim();
    if (eb) out.extra_body = eb;
    else delete out.extra_body;
  }
  if (p.custom_headers !== undefined && p.custom_headers !== null) {
    out.custom_headers = p.custom_headers;
  }
  return out;
}

export async function providerFpEntries(providers: any[]): Promise<Array<{
  provider: any;
  providerType: string;
  apiBase: string;
  fp: string;
}>> {
  const entries: any[] = [];
  for (const p of providers || []) {
    if (!p || typeof p !== "object") continue;
    const providerType =
      typeof p.provider_type === "string" ? p.provider_type.trim() : "";
    const apiBase = typeof p.api_base === "string" ? p.api_base.trim() : "";
    if (!providerType || !apiBase) continue;
    entries.push({
      provider: p,
      providerType,
      apiBase,
      fp: await providerFingerprint(providerType, apiBase),
    });
  }
  return entries;
}

export function validateProviderDuplicates(providers: any[]): string | null {
  const seen = new Map<string, number>();
  for (let i = 0; i < providers.length; i++) {
    const p = providers[i];
    if (!p || typeof p !== "object") continue;
    const type =
      typeof p.provider_type === "string" ? p.provider_type.trim() : "";
    const base =
      typeof p.api_base === "string"
        ? p.api_base.trim().replace(/\/+$/, "")
        : "";
    if (!type || !base) continue;
    const key = `${type}\u0000${base}`;
    if (seen.has(key)) {
      return `providers[${i}] 與 providers[${seen.get(key)}] 的 provider_type (${type}) 與 api_base 重複`;
    }
    seen.set(key, i);
  }
  return null;
}

export const PROVIDER_TYPES = new Set(["openai", "google", "anthropic"]);

export function validateProviderTypes(providers: any[]): string | null {
  for (let i = 0; i < providers.length; i++) {
    const p = providers[i];
    if (!p || typeof p !== "object") continue;
    const type = typeof p.provider_type === "string" ? p.provider_type.trim() : "";
    if (!type) return `providers[${i}].provider_type 不能為空`;
    if (!PROVIDER_TYPES.has(type)) {
      return `providers[${i}].provider_type "${type}" 不支援；只能是 ${[...PROVIDER_TYPES].join(" / ")}`;
    }
  }
  return null;
}

export function normalizeProxyTestModels(raw: any): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [fp, model] of Object.entries(raw)) {
    if (typeof fp !== "string" || !fp || typeof model !== "string") continue;
    const trimmed = model.trim();
    if (trimmed) out[fp] = trimmed;
  }
  return out;
}

export const MAX_PROVIDER_KEYS = 999;
export const MAX_PROVIDER_MODELS = 999;

export function validateProviderKeys(providers: any[]): string | null {
  for (let i = 0; i < providers.length; i++) {
    const p = providers[i];
    if (!p || typeof p !== "object") continue;
    const keys = providerKeys(p);
    if (keys.length > MAX_PROVIDER_KEYS) {
      return `providers[${i}] 最多隻能儲存 ${MAX_PROVIDER_KEYS} 個 API Key（目前 ${keys.length} 個）`;
    }
    if (!keys.length) {
      return `providers[${i}] 沒有任何 API Key；至少要保留一把，要停用請把 enabled 設為 false`;
    }
  }
  return null;
}

export function validateProviderModels(providers: any[]): string | null {
  for (let i = 0; i < providers.length; i++) {
    const p = providers[i];
    if (!p || typeof p !== "object") continue;
    const models = typeof p.models === "string" ? providerModels(p) : [];
    if (models.length > MAX_PROVIDER_MODELS) {
      return `providers[${i}] 最多隻能儲存 ${MAX_PROVIDER_MODELS} 個模型（目前 ${models.length} 個）`;
    }
    if (!models.length) {
      return `providers[${i}] 沒有任何模型；至少要保留一個模型`;
    }
  }
  return null;
}

export const RESERVED_PROXY_ALIASES = new Set(["codex"]);

export function validateProviderAliases(providers: any[]): string | null {
  const seen = new Set<string>();
  for (let i = 0; i < providers.length; i++) {
    const p = providers[i];
    if (!p || typeof p !== "object") continue;
    const alias = p.alias;
    if (alias === undefined || alias === null || alias === "") continue;
    if (typeof alias !== "string") {
      return `providers[${i}].alias 必須是字串`;
    }
    if (!PROXY_ALIAS_RE.test(alias)) {
      return `providers[${i}].alias "${alias}" 格式不正確：只能用小寫英文、數字與連字號，且不超過 64 個字元`;
    }
    if (RESERVED_PROXY_ALIASES.has(alias)) {
      return `providers[${i}].alias "${alias}" 為系統保留別名，不能使用`;
    }
    if (seen.has(alias)) {
      return `providers[${i}].alias "${alias}" 與其他供應商重複`;
    }
    seen.add(alias);
  }
  return null;
}

export function validateProviderTestPaths(providers: any[]): string | null {
  for (let i = 0; i < providers.length; i++) {
    const p = providers[i];
    if (!p || typeof p !== "object") continue;
    if (p.provider_type === "google") continue;
    const tp = p.test_path;
    if (typeof tp !== "string" || !tp.trim()) {
      return "providers[" + i + "].test_path 不能為空";
    }
    if (
      /\s/.test(tp) ||
      tp.includes("://") ||
      tp.includes("?") ||
      tp.includes("#") ||
      hasPathTraversalSegment(tp)
    ) {
      return "providers[" + i + "].test_path 格式不正確：只能填不含查詢參數或 .. 的相對路徑";
    }
  }
  return null;
}

export const HEADER_NAME_RE = /^[a-zA-Z0-9!#$%&'*+-.^_`|~]+$/;

export function validateProviderExtraBody(providers: any[]): string | null {
  for (let i = 0; i < providers.length; i++) {
    const p = providers[i];
    if (!p || typeof p !== "object") continue;
    const raw = typeof p.extra_body === "string" ? p.extra_body.trim() : "";
    if (!raw) continue;
    try {
      JSON.parse(raw);
    } catch {
      return `providers[${i}].extra_body 不是有效的 JSON`;
    }
  }
  return null;
}

export function validateProviderHeaders(providers: any[]): string | null {
  for (let i = 0; i < providers.length; i++) {
    const p = providers[i];
    if (!p || typeof p !== "object") continue;
    const headers = p.custom_headers;
    if (headers === undefined || headers === null) continue;
    if (!Array.isArray(headers)) {
      return `providers[${i}].custom_headers 必須是陣列`;
    }
    for (let j = 0; j < headers.length; j++) {
      const h = headers[j];
      if (!h || typeof h !== "object") {
        return `providers[${i}].custom_headers[${j}] 必須是物件`;
      }
      const key = typeof h.key === "string" ? h.key.trim() : "";
      if (!key) continue;
      if (!HEADER_NAME_RE.test(key)) {
        return `providers[${i}].custom_headers[${j}].key "${key}" 請求標頭名稱不合法`;
      }
    }
  }
  return null;
}

export function validateProviderMaxConcurrency(providers: any[]): string | null {
  for (let i = 0; i < providers.length; i++) {
    const p = providers[i];
    if (!p || typeof p !== "object") continue;
    const mc = p.max_concurrency;
    if (mc === undefined || mc === null || mc === "") continue;
    const n = Number(mc);
    if (!Number.isInteger(n) || n < 1 || n > 200) {
      return `providers[${i}].max_concurrency 必須是 1 到 200 之間的正整數`;
    }
  }
  return null;
}
