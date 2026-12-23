import {
  json,
  parseJsonObject,
  maskKey,
  runInBackground,
  extractClientIp,
} from "./utils";
import {
  storageBackendName,
  hasD1,
  ensureSchemaFor,
} from "./storage";
import { timingSafeEqual } from "./auth";
import {
  PROXY_INT_LIMITS,
  clampOrDefaultInt,
  hasPathTraversalSegment,
  D1_IN_CHUNK_SIZE,
} from "./settings";
import {
  nowMs,
  getUpstreamTimeoutMs,
  getSnapshot,
  getDbState,
  bumpStateSeq,
  pickKeyFromSnapshot,
  stageProxyKeyFailure,
  stageProxyKeySuccess,
} from "./proxy-state";
import {
  sanitizeLogBody,
  scrubSecrets,
  summarizeErrorText,
  isBinaryContentType,
  extractModelName,
  parseMultipartFormFields,
  extractRequestMeta,
  isEventStreamResponse,
  readBoundedStreamText,
  reassembleSseStream,
  flushProxyWrites,
  ERROR_SUMMARY_MAX_CHARS,
} from "./proxy-logs";
import {
  proxyConfigError,
} from "./proxy-handlers";

export { maskKey };

export const DROP_UPSTREAM_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
  "content-encoding",
  "location",
  "cf-connecting-ip",
  "cf-ipcountry",
  "cf-ray",
  "cf-visitor",
  "cf-worker",
  "x-forwarded-for",
  "x-forwarded-proto",
  "x-real-ip",
  "true-client-ip",
]);

export const CALLER_CREDENTIAL_HEADERS = new Set([
  "authorization",
  "x-api-key",
  "x-goog-api-key",
  "anthropic-version",
]);

export function buildDirectUpstreamUrl(apiBase: string, subPath?: string | null, search?: string | null): string {
  const base = String(apiBase || "")
    .trim()
    .replace(/\/+$/, "");
  const suffix = subPath
    ? subPath.startsWith("/")
      ? subPath
      : `/${subPath}`
    : "";
  return `${base}${suffix}${search || ""}`;
}

export function extractHopByHopHeaders(headers: Headers): Set<string> {
  const hopByHop = new Set<string>();
  const conn = headers.get("connection");
  if (conn) {
    for (const token of conn.split(",")) {
      const t = token.trim().toLowerCase();
      if (t) hopByHop.add(t);
    }
  }
  return hopByHop;
}

export function copyUpstreamHeaders(response: Response): Headers {
  const hopByHop = extractHopByHopHeaders(response.headers);
  const headers = new Headers();
  for (const [name, value] of response.headers) {
    const lower = name.toLowerCase();
    if (DROP_UPSTREAM_HEADERS.has(lower)) continue;
    if (lower === "set-cookie") continue;
    if (lower.startsWith("cf-")) continue;
    if (hopByHop.has(lower)) continue;
    headers.append(name, value);
  }
  return headers;
}

export function applyProviderAuth(headers: Headers, providerType: string, apiKey: string): void {
  switch (providerType) {
    case "google":
      headers.set("x-goog-api-key", apiKey);
      break;
    case "anthropic":
      headers.set("x-api-key", apiKey);
      if (!headers.has("anthropic-version")) {
        headers.set("anthropic-version", "2023-06-01");
      }
      break;
    case "openai":
    default:
      headers.set("Authorization", `Bearer ${apiKey}`);
      break;
  }
}

export function buildForwardHeaders(providerType: string, customHeaders: any[], apiKey: string, incoming: Headers): Headers {
  const hopByHop = extractHopByHopHeaders(incoming);
  const headers = new Headers();
  for (const [name, value] of incoming) {
    const lower = name.toLowerCase();
    if (DROP_UPSTREAM_HEADERS.has(lower)) continue;
    if (CALLER_CREDENTIAL_HEADERS.has(lower)) continue;
    if (lower === "cookie") continue;
    if (lower.startsWith("cf-")) continue;
    if (hopByHop.has(lower)) continue;
    headers.append(name, value);
  }

  applyProviderAuth(headers, providerType, apiKey);

  if (Array.isArray(customHeaders)) {
    for (const h of customHeaders) {
      const key = typeof h?.key === "string" ? h.key.trim() : "";
      if (!key) continue;
      const value = String(h?.value ?? "").replace(/[\r\n]/g, "");
      try {
        headers.set(key, value);
      } catch {
        // Skip invalid names
      }
    }
  }

  return headers;
}

export function proxyTimeoutMs(): number {
  return getUpstreamTimeoutMs();
}

export function proxyFailThreshold(settings: any): number {
  return clampOrDefaultInt(
    settings?.proxy_fail_threshold,
    PROXY_INT_LIMITS.proxy_fail_threshold,
  );
}

export function proxyMaxRetries(settings: any): number {
  return clampOrDefaultInt(
    settings?.proxy_max_retries,
    PROXY_INT_LIMITS.proxy_max_retries,
  );
}

export function proxyCredential(request: Request): string {
  const auth = request.headers.get("Authorization") || "";
  if (auth.startsWith("Bearer ")) return auth.slice(7).trim();
  return (
    request.headers.get("x-api-key") ||
    request.headers.get("x-goog-api-key") ||
    ""
  ).trim();
}

export function rejectIfProxyDisabled(env: any): Response | null {
  if (storageBackendName(env) !== "d1") {
    return json(
      { error: proxyConfigError(env, null), code: "PROXY_DISABLED" },
      503,
    );
  }
  return null;
}

export async function recoverKeysFromResults(env: any, fp: string, validKeys: any[]): Promise<number> {
  if (storageBackendName(env) !== "d1" || !hasD1(env)) return 0;
  const keys = (Array.isArray(validKeys) ? validKeys : [])
    .filter((k) => typeof k === "string")
    .map((k) => k.trim())
    .filter(Boolean);
  if (!keys.length) return 0;

  const db = env.DB;
  await ensureSchemaFor(db);
  const now = nowMs();
  const stmts: any[] = [];
  for (let i = 0; i < keys.length; i += D1_IN_CHUNK_SIZE) {
    const chunk = keys.slice(i, i + D1_IN_CHUNK_SIZE);
    const sql =
      "UPDATE key_state " +
      "SET disabled = 0, fail_count = 0, updated_at = ? " +
      "WHERE fp = ? " +
      `AND api_key IN (${chunk.map(() => "?").join(",")}) ` +
      "AND (disabled <> 0 OR fail_count <> 0)";
    stmts.push(db.prepare(sql).bind(now, fp, ...chunk));
  }
  const batchRes = await db.batch(stmts);
  let recovered = 0;
  for (const r of batchRes) recovered += Number(r.meta?.changes || 0);

  const dbState = getDbState(db);
  const fpState = dbState.snapshot?.providersByFp.get(fp);
  if (fpState) {
    let memChanged = false;
    for (const k of keys) {
      const entry = fpState.byApiKey.get(k);
      if (entry && (entry.disabled || entry.failCount > 0)) {
        entry.disabled = false;
        entry.failCount = 0;
        entry.localMutatedAt = now;
        memChanged = true;
      }
    }
    if (memChanged) bumpStateSeq(dbState);
  }
  return recovered;
}

export async function handleProxy(request: Request, env: any, url: URL, ctx: any): Promise<Response> {
  const blocked = rejectIfProxyDisabled(env);
  if (blocked) return blocked;

  const snapshot = await getSnapshot(env, ctx);
  const settings = snapshot.settings;
  const configError = proxyConfigError(env, settings);
  if (configError) {
    return json({ error: configError, code: "PROXY_DISABLED" }, 503);
  }

  const proxyPassword = String(settings?.proxy_password || "").trim();
  const credential = proxyCredential(request);
  if (!credential || !timingSafeEqual(credential, proxyPassword)) {
    return json({ error: "Unauthorized" }, 401);
  }

  const prefix = "/proxy/";
  const rest = url.pathname.slice(prefix.length);
  const slash = rest.indexOf("/");
  let alias = slash === -1 ? rest : rest.slice(0, slash);
  try {
    alias = decodeURIComponent(alias);
  } catch {
    return json({ error: "Bad alias" }, 400);
  }
  if (!alias) return json({ error: "Unknown proxy alias" }, 404);

  const subPath = slash === -1 ? "" : rest.slice(slash);
  if (hasPathTraversalSegment(subPath)) {
    return json({ error: "Invalid proxy path" }, 400);
  }
  const pathAndQuery = `${subPath}${url.search}`;
  const logPath = pathAndQuery || "/";

  const provMeta = snapshot.providersByAlias.get(alias);
  if (!provMeta) return json({ error: "Unknown proxy alias" }, 404);

  const db = env.DB;
  const dbState = getDbState(db);
  const target = buildDirectUpstreamUrl(provMeta.apiBase, subPath, url.search);
  try {
    const targetHost = new URL(target).host;
    if (targetHost && url.host && targetHost.toLowerCase() === url.host.toLowerCase()) {
      return json({ error: "Upstream URL cannot point to proxy origin" }, 502);
    }
  } catch {
    return json({ error: "Invalid upstream URL" }, 502);
  }
  const timeoutMs = proxyTimeoutMs();
  const threshold = proxyFailThreshold(settings);
  const maxRetries = proxyMaxRetries(settings);
  const colo =
    typeof (request as any).cf?.colo === "string" && (request as any).cf.colo
      ? (request as any).cf.colo
      : null;
  const clientIp = extractClientIp(request);
  const rawUa = (request.headers.get("user-agent") || "").trim();
  const userAgent = rawUa ? rawUa.slice(0, 512) : null;

  const rawBody =
    request.method === "GET" || request.method === "HEAD"
      ? null
      : await request.arrayBuffer();
  const contentType = request.headers.get("content-type") || "";
  const isJson = /^application\/json\b/i.test(contentType);
  const isMultipart = /^multipart\/form-data\b/i.test(contentType);
  const isBinaryReq = isBinaryContentType(contentType);

  let decodedReqText: string | null = null;
  let parsedReqJson: any = null;
  let parsedMultipart: Record<string, string> | null = null;
  if (rawBody !== null && rawBody.byteLength > 0) {
    if (isMultipart) {
      parsedMultipart = await parseMultipartFormFields(rawBody, contentType);
    } else if (!isBinaryReq) {
      decodedReqText = new TextDecoder().decode(rawBody);
      if (isJson || decodedReqText.trimStart().startsWith("{")) {
        parsedReqJson = parseJsonObject(decodedReqText);
      }
    }
  }

  let forwardBody: any;
  let reqBodyForLog: string | null = null;
  if (rawBody !== null) {
    forwardBody = rawBody;
    if (isJson && provMeta.extraBody && parsedReqJson) {
      const merged = JSON.stringify({ ...parsedReqJson, ...provMeta.extraBody });
      forwardBody = merged;
      reqBodyForLog = sanitizeLogBody(merged);
    } else if (parsedMultipart) {
      reqBodyForLog = sanitizeLogBody(JSON.stringify(parsedMultipart));
    } else if (isBinaryReq) {
      reqBodyForLog = `[binary payload (${rawBody.byteLength} bytes)]`;
    } else if (decodedReqText) {
      reqBodyForLog = sanitizeLogBody(decodedReqText);
    }
  }

  const reqMeta = extractRequestMeta(
    provMeta.providerType,
    subPath,
    url.search,
    parsedReqJson || parsedMultipart,
  );

  const requestStartMs = nowMs();
  const tried = new Set<number>();
  const secretList: string[] = [];
  const logRows: any[] = [];
  const keyWriteMap = new Map<number, () => any>();
  let lastFailure: { status: number; headers: Headers | Record<string, string>; body: string } | null = null;

  const makeLogRow = (overrides?: any) => ({
    ts: requestStartMs,
    alias,
    provider_type: provMeta.providerType,
    method: request.method,
    path: logPath,
    model: reqMeta.model,
    stream: reqMeta.stream,
    status: 500,
    ttfb_ms: reqMeta.stream ? 0 : null,
    duration_ms: nowMs() - requestStartMs,
    key_id: null,
    api_key: null,
    colo,
    client_ip: clientIp,
    user_agent: userAgent,
    error: null,
    req_body: reqBodyForLog,
    res_body: null,
    ...overrides,
  });

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const entry = pickKeyFromSnapshot(dbState, provMeta.fp, tried);
    if (!entry) {
      if (!lastFailure) {
        const errPayload = {
          error: "暫無可用的 Key（全部已禁用或無金鑰）",
          code: "NO_KEYS",
        };
        runInBackground(
          ctx,
          flushProxyWrites(
            db,
            dbState,
            [],
            makeLogRow({
              status: 503,
              ttfb_ms: null,
              error: errPayload.error,
              res_body: JSON.stringify(errPayload),
            }),
          ),
        );
        return json(errPayload, 503);
      }
      break;
    }

    tried.add(entry.id);
    secretList.push(entry.apiKey);

    const headers = buildForwardHeaders(
      provMeta.providerType,
      provMeta.customHeaders,
      entry.apiKey,
      request.headers,
    );

    const attemptStartMs = nowMs();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
      response = await fetch(target, {
        method: request.method,
        headers,
        body: forwardBody,
        redirect: "manual",
        signal: controller.signal,
      });
      clearTimeout(timer);
    } catch (err: any) {
      clearTimeout(timer);
      const attemptMs = nowMs() - attemptStartMs;
      const timedOut = err && err.name === "AbortError";
      const logStatus = timedOut ? 499 : 502;
      const rawErrMsg = timedOut
        ? `Upstream timeout (${timeoutMs}ms)`
        : String((err && err.message) || err);
      const scrubbedErr =
        scrubSecrets(rawErrMsg, secretList).slice(0, ERROR_SUMMARY_MAX_CHARS) ||
        "Upstream request failed";

      const writeBuilder = stageProxyKeyFailure(
        db,
        dbState,
        entry,
        threshold,
        true,
      );
      if (writeBuilder) keyWriteMap.set(entry.id, writeBuilder);

      const errBodyStr = JSON.stringify({
        error: "Upstream request failed",
        detail: scrubbedErr,
      });
      logRows.push(
        makeLogRow({
          ts: attemptStartMs,
          status: logStatus,
          ttfb_ms: reqMeta.stream ? attemptMs : null,
          duration_ms: attemptMs,
          key_id: entry.id,
          api_key: entry.apiKey,
          error: scrubbedErr,
          res_body: sanitizeLogBody(errBodyStr),
        }),
      );
      lastFailure = {
        status: logStatus,
        headers: { "Content-Type": "application/json" },
        body: errBodyStr,
      };
      continue;
    }

    const ttfbMs = nowMs() - attemptStartMs;

    if (response.ok) {
      const successBuilder = stageProxyKeySuccess(db, dbState, entry);
      if (successBuilder) keyWriteMap.set(entry.id, successBuilder);

      const outHeaders = copyUpstreamHeaders(response);
      const resContentType = response.headers.get("content-type") || "";
      const isSse = isEventStreamResponse(response);

      if (isSse && response.body) {
        const [clientBody, logBody] = response.body.tee();
        runInBackground(
          ctx,
          (async () => {
            const assembled = await reassembleSseStream(
              logBody,
              provMeta.providerType,
            );
            await flushProxyWrites(
              db,
              dbState,
              [...keyWriteMap.values()],
              [
                ...logRows,
                makeLogRow({
                  ts: attemptStartMs,
                  model: reqMeta.model || assembled.model,
                  stream: 1,
                  status: response.status,
                  ttfb_ms: ttfbMs,
                  duration_ms: nowMs() - attemptStartMs,
                  key_id: entry.id,
                  api_key: entry.apiKey,
                  error: assembled.streamError
                    ? scrubSecrets(assembled.streamError, secretList).slice(
                        0,
                        ERROR_SUMMARY_MAX_CHARS,
                      )
                    : null,
                  res_body: assembled.body,
                }),
              ],
            );
          })(),
        );
        return new Response(clientBody, {
          status: response.status,
          statusText: response.statusText,
          headers: outHeaders,
        });
      }

      if (response.body && isBinaryContentType(resContentType)) {
        const declaredLen = response.headers.get("content-length");
        const mediaLabel = resContentType.split(";")[0].trim() || "binary";
        const binaryNote = declaredLen
          ? `[binary payload (${declaredLen} bytes, ${mediaLabel})]`
          : `[binary payload (${mediaLabel})]`;
        runInBackground(
          ctx,
          flushProxyWrites(
            db,
            dbState,
            [...keyWriteMap.values()],
            [
              ...logRows,
              makeLogRow({
                ts: attemptStartMs,
                status: response.status,
                ttfb_ms: reqMeta.stream ? ttfbMs : null,
                duration_ms: nowMs() - attemptStartMs,
                key_id: entry.id,
                api_key: entry.apiKey,
                res_body: binaryNote,
              }),
            ],
          ),
        );
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers: outHeaders,
        });
      }

      if (response.body) {
        const [clientBody, logBody] = response.body.tee();
        runInBackground(
          ctx,
          (async () => {
            let resBodyForLog: string | null = null;
            let detectedModel = reqMeta.model;
            try {
              const textBody = await readBoundedStreamText(logBody);
              if (textBody) {
                if (!detectedModel) {
                  detectedModel = extractModelName(parseJsonObject(textBody));
                }
                resBodyForLog = sanitizeLogBody(textBody);
              }
            } catch (readErr: any) {
              resBodyForLog = `[response read error: ${String((readErr && readErr.message) || readErr)}]`;
            }

            await flushProxyWrites(
              db,
              dbState,
              [...keyWriteMap.values()],
              [
                ...logRows,
                makeLogRow({
                  ts: attemptStartMs,
                  model: detectedModel,
                  status: response.status,
                  ttfb_ms: reqMeta.stream ? ttfbMs : null,
                  duration_ms: nowMs() - attemptStartMs,
                  key_id: entry.id,
                  api_key: entry.apiKey,
                  res_body: resBodyForLog,
                }),
              ],
            );
          })(),
        );
        return new Response(clientBody, {
          status: response.status,
          statusText: response.statusText,
          headers: outHeaders,
        });
      }

      runInBackground(
        ctx,
        flushProxyWrites(
          db,
          dbState,
          [...keyWriteMap.values()],
          [
            ...logRows,
            makeLogRow({
              ts: attemptStartMs,
              status: response.status,
              ttfb_ms: reqMeta.stream ? ttfbMs : null,
              duration_ms: nowMs() - attemptStartMs,
              key_id: entry.id,
              api_key: entry.apiKey,
            }),
          ],
        ),
      );
      return new Response(null, {
        status: response.status,
        statusText: response.statusText,
        headers: outHeaders,
      });
    }

    const errBodyText = response.body
      ? await readBoundedStreamText(response.body, 128 * 1024)
      : (await response.text()).slice(0, 128 * 1024);
    const scrubbedErrBody = scrubSecrets(errBodyText, secretList);
    const attemptDurationMs = nowMs() - attemptStartMs;
    const errSummary =
      summarizeErrorText(errBodyText, secretList) || `HTTP ${response.status}`;
    const failBuilder = stageProxyKeyFailure(
      db,
      dbState,
      entry,
      threshold,
      true,
    );
    if (failBuilder) keyWriteMap.set(entry.id, failBuilder);

    logRows.push(
      makeLogRow({
        ts: attemptStartMs,
        status: response.status,
        ttfb_ms: reqMeta.stream ? ttfbMs : null,
        duration_ms: attemptDurationMs,
        key_id: entry.id,
        api_key: entry.apiKey,
        error: errSummary,
        res_body: sanitizeLogBody(scrubbedErrBody),
      }),
    );
    lastFailure = {
      status: response.status,
      headers: copyUpstreamHeaders(response),
      body: scrubbedErrBody,
    };
  }

  if (!lastFailure) {
    return json({ error: "暫無可用的 Key", code: "NO_KEYS" }, 503);
  }

  runInBackground(
    ctx,
    flushProxyWrites(
      db,
      dbState,
      [...keyWriteMap.values()],
      logRows,
    ),
  );

  return new Response(lastFailure.body, {
    status: lastFailure.status,
    headers: lastFailure.headers,
  });
}
