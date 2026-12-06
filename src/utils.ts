import { maskKey, sha256Hex, providerFingerprint } from "../shared/utils";

export { maskKey, sha256Hex, providerFingerprint };

export function json(data: any, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

export function text(value: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(value, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8", ...headers },
  });
}

export function parseJsonOrNull<T = any>(raw: any): T | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function parseJsonObject<T = Record<string, any>>(raw: any): T | null {
  const parsed = parseJsonOrNull(raw);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as T)
    : null;
}

export function getNonEmptyString(url: URL, param: string): string | null {
  const v = (url.searchParams.get(param) || "").trim();
  return v || null;
}

export function deepEqual(a: any, b: any): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    return a.length === b.length && a.every((item, i) => deepEqual(item, b[i]));
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  return keysA.every(
    (k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]),
  );
}

export function parseExtraBody(provider: any): Record<string, any> | null {
  if (!provider || typeof provider.extra_body !== "string") return null;
  const raw = provider.extra_body.trim();
  if (!raw) return null;
  const parsed = parseJsonObject(raw);
  return parsed && typeof parsed === "object" ? parsed : null;
}

export function runInBackground(ctx: any, promise: Promise<any>): Promise<any> {
  const guarded = Promise.resolve(promise).catch((err) => {
    console.error("background task failed", err);
  });
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(guarded);
  }
  return guarded;
}

export function extractClientIp(request: Request): string | null {
  const cfIp = (request.headers.get("cf-connecting-ip") || "").trim();
  const xffIp = (request.headers.get("x-forwarded-for") || "")
    .split(",")[0]
    ?.trim();
  const realIp = (request.headers.get("x-real-ip") || "").trim();
  const rawClientIp = cfIp || xffIp || realIp;
  return rawClientIp ? rawClientIp.slice(0, 128) : null;
}
