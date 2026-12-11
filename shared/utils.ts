/**
 * Shared pure utilities across Worker backend and Preact frontend.
 */

/** Head/tail mask for keys: left 6 + 1..3 asterisks + right 3 (<=9 shown as-is).
 *  Keep this function identical in behavior to _worker.js. */
export function maskKey(key: string | null | undefined): string {
  const s = String(key || "");
  if (!s) return "";
  if (s.length <= 9) return s;
  const stars = "*".repeat(Math.min(s.length - 9, 3));
  return `${s.slice(0, 6)}${stars}${s.slice(-3)}`;
}

/** Mobile head/tail mask for dead keys: left 6 + 1..3 asterisks + right 1 (<=7 shown as-is). */
export function maskKeyMobile(key: string | null | undefined): string {
  const s = String(key || "");
  if (!s) return "";
  if (s.length <= 7) return s;
  const stars = "*".repeat(Math.min(s.length - 7, 3));
  return `${s.slice(0, 6)}${stars}${s.slice(-1)}`;
}

export async function sha256Hex(str: string): Promise<string> {
  const enc = new TextEncoder();
  const hash = await crypto.subtle.digest("SHA-256", enc.encode(str));
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function providerFingerprint(
  provider_type: string,
  api_base: string,
): Promise<string> {
  const normalized = api_base.replace(/\/+$/, "");
  const payload = JSON.stringify({ api_base: normalized, provider_type });
  return sha256Hex(payload);
}

/** Collapse whitespace and cut overly long provider messages so they fit one line. */
export function truncate(v: any, n = 120): string {
  const s = String(v ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return s.length > n ? s.slice(0, n) + "..." : s;
}

export function splitUniqueDelimited(raw: string, splitRe: RegExp | string): string[] {

  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of String(raw || "").split(splitRe)) {
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function normalizeModels(raw: string): string {
  return splitUniqueDelimited(raw, /[,\r\n]+/).join("\n");
}

export function normalizeKeys(raw: string): string {
  return splitUniqueDelimited(raw, "\n").join("\n");
}

export function splitKeyLines(raw: string): string[] {
  return String(raw || "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

export function splitModels(raw: string): string[] {
  return String(raw || "")
    .split(/[,\r\n]+/)
    .map((m) => m.trim())
    .filter(Boolean);
}

export function findKeysMatches(value: string, query: string): Array<{ start: number; end: number }> {
  const trimmed = String(query || "").trim();
  if (!trimmed) return [];
  const hay = String(value || "").toLowerCase();
  const needle = trimmed.toLowerCase();
  const matches: Array<{ start: number; end: number }> = [];
  let from = 0;
  for (;;) {
    const at = hay.indexOf(needle, from);
    if (at < 0) break;
    matches.push({ start: at, end: at + needle.length });
    from = at + needle.length;
  }
  return matches;
}

export function proxyTimeLabel(ms: number | string | null | undefined, now = Date.now()): string {
  if (!ms) return "從未";
  const ts = Number(ms);
  if (!Number.isFinite(ts)) return "—";
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
  if (diffSec < 60) return `${Math.max(1, diffSec)} 秒前`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分鐘前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小時前`;
  const diffDay = Math.floor(diffHour / 24);
  return `${diffDay} 天前`;
}

export function proxyTimeTitle(ms: number | string | null | undefined): string {
  if (!ms) return "";
  const d = new Date(Number(ms));
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString();
}

export function getInvalidGroups(r: any): any[] {
  if (!Array.isArray(r?.invalid_groups)) return [];
  return r.invalid_groups
    .filter((g: any) => g && Array.isArray(g.api_keys))
    .map((g: any) => ({
      error_code: g.error_code ?? null,
      error_reason: g.error_reason || "未知原因",
      error_detail: g.error_detail || null,
      api_keys: g.api_keys.filter((k: any) => typeof k === "string" && k),
    }))
    .filter((g: any) => g.api_keys.length > 0);
}

export function diffKeyLines(oldText: string, newText: string): string[] {
  const count = (text: string) => {
    const map = new Map<string, number>();
    for (const key of splitKeyLines(text)) map.set(key, (map.get(key) || 0) + 1);
    return map;
  };
  const before = count(oldText);
  const after = count(newText);
  const removed: string[] = [];
  for (const [key, n] of before) {
    const left = n - (after.get(key) || 0);
    for (let i = 0; i < left; i++) removed.push(key);
  }
  return removed;
}

export function extractHost(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url || "";
  }
}

export function providerDisplayName(p: any, hostFallback = ""): string {
  if (!p) return hostFallback || "";
  const alias = String(p.alias || "").trim();
  if (alias) return alias;
  return hostFallback || extractHost(p.api_base);
}

export function providerFormatLabel(p: any, hostFallback = ""): string {
  const name = providerDisplayName(p, hostFallback);
  const type = p?.provider_type ? String(p.provider_type) : "";
  if (name === "codex" || type === "codex") return "codex";
  return type ? `${name} (${type})` : name;
}

export function formatDate(val?: string | number | null): string {
  if (!val) return "-";
  const s = String(val).trim();
  if (/^\d{4}[-/]\d{1,2}[-/]\d{1,2}/.test(s)) {
    if (/^\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[ T]00:00:00(?:\.000)?Z?)?$/.test(s)) {
      return s.slice(0, 10).replace(/-/g, "/");
    }
    return s
      .replace(/-/g, "/")
      .replace("T", " ")
      .replace(/\.\d+Z?$/, "")
      .replace(/Z$/, "");
  }
  try {
    const d = new Date(val);
    if (Number.isNaN(d.getTime())) return s;
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
  } catch {
    return s;
  }
}

export function formatLogClock(ts?: number | string | null): string {
  const n = Number(ts);
  if (!Number.isFinite(n)) return "-";
  const d = new Date(n);
  if (Number.isNaN(d.getTime())) return "-";
  const pad = (v: number) => String(v).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function formatFullTime(ts?: number | string | null): string {
  const n = Number(ts);
  if (!Number.isFinite(n)) return "";
  const d = new Date(n);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (v: number) => String(v).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function formatLogLatency(ms?: number | null): string {
  if (ms == null) return "-";
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return "-";
  if (n < 1000) return `${Math.round(n)}ms`;
  return `${(n / 1000).toFixed(2).replace(/\.?0+$/, "")}s`;
}

export function formatPayloadForDisplay(raw?: string | null | object): string {
  if (raw == null || raw === "") return "";
  if (typeof raw === "object") {
    try {
      return JSON.stringify(raw, null, 2);
    } catch {
      return String(raw);
    }
  }
  const str = String(raw).trim();
  if (str.startsWith("{") || str.startsWith("[")) {
    try {
      return JSON.stringify(JSON.parse(str), null, 2);
    } catch {
      return str;
    }
  }
  return str;
}

export function parseCutoffMs(dateStr: string): number | null {
  if (!dateStr) return null;
  const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(dateStr.trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  return new Date(y, mo - 1, d, 23, 59, 59, 999).getTime();
}

export function parseDateStr(raw?: string | number | null): string {
  if (!raw) return "";
  const s = String(raw).trim();
  const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(s);
  if (!m) return "";
  return `${m[1]}/${m[2].padStart(2, "0")}/${m[3].padStart(2, "0")}`;
}

export function formatDateFilterInput(
  raw: string,
  caret: number,
  inputType?: string,
): { value: string; caret: number } {
  const normalized = (raw || "").normalize("NFKC");
  const deleting = inputType === "deleteContentBackward";
  if (!deleting) {
    if (/^(\d{4})[\/-]$/.test(normalized)) {
      const value = `${normalized.slice(0, 4)}/`;
      return { value, caret: value.length };
    }
    const shortMonth = /^(\d{4})[\/-](\d)[\/-]$/.exec(normalized);
    if (shortMonth) {
      const value = `${shortMonth[1]}/0${shortMonth[2]}/`;
      return { value, caret: value.length };
    }
    const fullMonth = /^(\d{4})[\/-](\d{2})[\/-]$/.exec(normalized);
    if (fullMonth) {
      const value = `${fullMonth[1]}/${fullMonth[2]}/`;
      return { value, caret: value.length };
    }
  }

  const digitsBefore = normalized.slice(0, caret).replace(/\D/g, "").length;
  const digits = normalized.replace(/\D/g, "").slice(0, 8);
  let value = digits;
  if (digits.length > 6) {
    value = `${digits.slice(0, 4)}/${digits.slice(4, 6)}/${digits.slice(6)}`;
  } else if (digits.length > 4) {
    value = `${digits.slice(0, 4)}/${digits.slice(4)}`;
  }

  let nextCaret = 0;
  let seen = 0;
  while (nextCaret < value.length && seen < digitsBefore) {
    if (/\d/.test(value[nextCaret])) seen++;
    nextCaret++;
  }
  if (!deleting && value[nextCaret] === "/") nextCaret++;
  return { value, caret: nextCaret };
}

export function formatProxyTestDuration(
  ms?: number | null,
  options?: { compact?: boolean },
): string {
  const n = Math.max(0, Number(ms) || 0);
  const sep = options?.compact === false ? " " : "";
  if (n < 1000) return `${Math.round(n)}${sep}ms`;
  return `${(n / 1000).toFixed(2).replace(/\.?0+$/, "")}${sep}s`;
}

export function formatProxyTestError(result?: any): string {
  const err = result && result.error ? String(result.error).trim() : "";
  const status = result && result.status ? Number(result.status) : 0;
  if (status && err) {
    if (err.startsWith(String(status))) return err;
    return `${status} ${err}`;
  }
  if (err) return err;
  if (status) return String(status);
  return "請求失敗";
}

/**
 * Look up a plaintext API key matching `masked` across configured providers,
 * preferring providers whose `alias` matches first.
 */
export function resolvePlainKeyByMask(
  alias: string,
  masked: string,
  providers: Array<{ alias?: string; keys?: string | string[] }>,
): string {
  if (!masked || !providers.length) return "";
  const trimmedAlias = alias.trim();
  const preferred = trimmedAlias
    ? providers.filter(
        (p) => p && String(p.alias || "").trim() === trimmedAlias,
      )
    : [];
  const groups = preferred.length ? [preferred, providers] : [providers];
  for (const group of groups) {
    for (const p of group) {
      if (!p) continue;
      const keyList =
        typeof p.keys === "string"
          ? p.keys.split("\n")
          : Array.isArray(p.keys)
            ? p.keys
            : [];
      for (const raw of keyList) {
        const k = String(raw || "").trim();
        if (k && maskKey(k) === masked) return k;
      }
    }
  }
  return "";
}

/**
 * Compare HTTP status codes numerically ascending; non-numeric / missing codes
 * always sort after valid numeric codes.
 */
export function compareStatusCodes(a: unknown, b: unknown): number {
  const numA = a !== null && a !== undefined && a !== "" ? Number(a) : NaN;
  const numB = b !== null && b !== undefined && b !== "" ? Number(b) : NaN;
  const rankA = Number.isFinite(numA) ? numA : Infinity;
  const rankB = Number.isFinite(numB) ? numB : Infinity;
  return rankA - rankB;
}

export function copyText(val: string): void {
  if (!val) return;
  if (typeof navigator !== "undefined" && navigator.clipboard) {
    navigator.clipboard.writeText(val);
  }
}

