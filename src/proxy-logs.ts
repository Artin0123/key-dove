import { createParser, type EventSourceMessage } from "eventsource-parser";
import { parseJsonOrNull, json, maskKey } from "./utils";
import { requireAuth } from "./auth";
import { ensureSchemaFor } from "./storage";
import { getSnapshot, getDbState, getLogCleanupEvery } from "./proxy-state";
import { rejectIfProxyDisabled } from "./proxy-handlers";
import { RESPONSES_URL } from "./codex";

export const PROXY_LOGS_CAP = 9990;
export const PROXY_LOGS_PAGE_SIZE = 9990;
export const PROXY_LOGS_MAX_PAGES = 1;
export const PAYLOAD_MAX_CHARS = 65536;
export const PAYLOAD_HALF_CHARS = 32768;
export const ERROR_SUMMARY_MAX_CHARS = 300;
export const NON_SSE_LOG_MAX_BYTES = 2 * 1024 * 1024;
export const MULTIPART_PARSE_MAX_BYTES = 32 * 1024 * 1024;
export const SSE_ACCUM_SOFT_CAP = PAYLOAD_MAX_CHARS * 3;
export const SSE_ACCUM_KEEP_EDGE = PAYLOAD_HALF_CHARS + 4096;

const DATA_URI_BASE64_RE = /data:[^;,"'\s]+;base64,[A-Za-z0-9+/=\r\n]{256,}/g;
const JSON_INLINE_BASE64_RE = /("data"\s*:\s*")[A-Za-z0-9+/=\r\n]{512,}(")/g;

export function sanitizeLogBody(rawText: string | null | undefined): string | null {
  if (typeof rawText !== "string" || !rawText) return null;
  let cleaned = rawText
    .replace(DATA_URI_BASE64_RE, (m) => `<base64 omitted (${m.length} chars)>`)
    .replace(
      JSON_INLINE_BASE64_RE,
      (m, p1, p2) =>
        `${p1}<base64 omitted (${m.length - p1.length - p2.length} chars)>${p2}`,
    );
  if (cleaned.length > PAYLOAD_MAX_CHARS) {
    const omitted = cleaned.length - PAYLOAD_MAX_CHARS;
    cleaned =
      cleaned.slice(0, PAYLOAD_HALF_CHARS) +
      `\n... [${omitted} chars omitted] ...\n` +
      cleaned.slice(cleaned.length - PAYLOAD_HALF_CHARS);
  }
  return cleaned;
}

export function scrubSecrets(rawText: string | null | undefined, secrets?: (string | null | undefined)[]): string {
  if (typeof rawText !== "string" || !rawText) return "";
  let out = rawText;
  for (const secret of secrets || []) {
    if (typeof secret !== "string" || !secret) continue;
    if (out.includes(secret)) {
      out = out.split(secret).join(maskKey(secret));
    }
  }
  return out;
}

export function summarizeErrorText(rawText: string | null | undefined, secrets?: string[]): string | null {
  if (typeof rawText !== "string" || !rawText.trim()) return null;
  let message = rawText.trim();
  const parsed = parseJsonOrNull(message);
  if (parsed && typeof parsed === "object") {
    const candidate =
      (typeof parsed.error === "string" && parsed.error) ||
      (typeof parsed.error?.message === "string" && parsed.error.message) ||
      (typeof parsed.message === "string" && parsed.message) ||
      (typeof parsed.detail === "string" && parsed.detail);
    if (candidate && candidate.trim()) message = candidate.trim();
  }
  const scrubbed = scrubSecrets(message, secrets).replace(/\s+/g, " ").trim();
  if (!scrubbed) return null;
  return scrubbed.length > ERROR_SUMMARY_MAX_CHARS
    ? scrubbed.slice(0, ERROR_SUMMARY_MAX_CHARS)
    : scrubbed;
}

export function isBinaryContentType(contentType: string | null | undefined): boolean {
  const ct = String(contentType || "").toLowerCase();
  if (!ct) return false;
  return (
    ct.startsWith("multipart/form-data") ||
    ct.startsWith("application/octet-stream") ||
    ct.startsWith("audio/") ||
    ct.startsWith("image/") ||
    ct.startsWith("video/") ||
    ct.startsWith("application/pdf")
  );
}

export function extractModelName(obj: any): string | null {
  if (!obj || typeof obj !== "object") return null;
  const candidate = obj.model || obj.modelVersion || obj.message?.model;
  return typeof candidate === "string" && candidate.trim()
    ? candidate.trim()
    : null;
}

export async function parseMultipartFormFields(
  rawBody: ArrayBuffer,
  contentType: string,
): Promise<Record<string, string> | null> {
  if (!rawBody.byteLength || rawBody.byteLength > MULTIPART_PARSE_MAX_BYTES) {
    return null;
  }
  try {
    const form = await new Response(rawBody, {
      headers: { "content-type": contentType },
    }).formData();
    const out: Record<string, string> = {};
    for (const [key, value] of form.entries()) {
      if (key in out) continue;
      if (typeof value === "string") {
        out[key] = value;
      } else {
        const f = value as any;
        const size = Number.isFinite(f?.size) ? `${f.size} bytes` : "0 bytes";
        const meta = f?.type ? `${size}, ${f.type}` : size;
        out[key] = f?.name ? `[file: ${f.name} (${meta})]` : `[file (${meta})]`;
      }
    }
    return out;
  } catch {
    return null;
  }
}

export function extractRequestMeta(providerType: string, subPath: string | null, urlSearch: string | null, parsedJson: any): { model: string | null; stream: number } {
  let model = extractModelName(parsedJson);
  if (!model && typeof subPath === "string") {
    const match = subPath.match(/\/models\/([^/:?]+)/);
    if (match && match[1]) {
      try {
        model = decodeURIComponent(match[1]);
      } catch {
        model = match[1];
      }
    }
  }

  const streamByBody =
    parsedJson?.stream === true || parsedJson?.stream === "true";
  const streamByGooglePath =
    providerType === "google" &&
    (/:streamGenerateContent\b/i.test(subPath || "") ||
      /(?:^|[?&])alt=sse(?:&|$)/i.test(urlSearch || ""));

  return {
    model,
    stream: streamByBody || streamByGooglePath ? 1 : 0,
  };
}

export function isEventStreamResponse(response: Response): boolean {
  const ct = response.headers.get("content-type") || "";
  return /^text\/event-stream\b/i.test(ct);
}

export function appendBoundedText(cur: string, chunk?: string | null): string {
  if (!chunk) return cur;
  const next = cur + chunk;
  if (next.length <= SSE_ACCUM_SOFT_CAP) return next;
  return (
    next.slice(0, SSE_ACCUM_KEEP_EDGE) +
    "\n... [stream middle omitted] ...\n" +
    next.slice(next.length - SSE_ACCUM_KEEP_EDGE)
  );
}

export async function readBoundedStreamText(streamBody: ReadableStream<Uint8Array> | null, maxBytes = NON_SSE_LOG_MAX_BYTES): Promise<string> {
  if (!streamBody) return "";
  const reader = streamBody.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let keptBytes = 0;
  let totalBytes = 0;
  let truncated = false;

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (!(value instanceof Uint8Array) || value.byteLength === 0) continue;
    totalBytes += value.byteLength;
    if (!truncated) {
      const remaining = maxBytes - keptBytes;
      if (value.byteLength <= remaining) {
        keptBytes += value.byteLength;
        text += decoder.decode(value, { stream: true });
      } else {
        if (remaining > 0) {
          keptBytes += remaining;
          text += decoder.decode(value.subarray(0, remaining), {
            stream: false,
          });
        } else {
          text += decoder.decode();
        }
        truncated = true;
      }
    }
  }
  if (!truncated) {
    text += decoder.decode();
  } else {
    text += `\n... [${totalBytes - keptBytes} bytes omitted] ...`;
  }
  return text;
}

export async function reassembleSseStream(streamBody: ReadableStream<Uint8Array> | null, providerType: string): Promise<{ body: string | null; model: string | null; streamError: string | null }> {
  if (!streamBody) return { body: null, model: null, streamError: null };
  const reader = streamBody.getReader();
  const decoder = new TextDecoder();

  let rawPreview = "";
  let parsedEvents = 0;
  let content = "";
  let thinking = "";
  let finishReason: any = null;
  let usage: any = null;
  let detectedModel: string | null = null;
  let streamError: string | null = null;
  const toolCallsByIdx = new Map<number, any>();

  const processEventPayload = (payload: string) => {
    payload = payload.trim();
    if (!payload || payload === "[DONE]") return;

    const rawObj = parseJsonOrNull(payload);
    if (!rawObj || typeof rawObj !== "object") return;
    const obj =
      rawObj.data &&
      typeof rawObj.data === "object" &&
      !Array.isArray(rawObj.data) &&
      !Array.isArray(rawObj.choices) &&
      !Array.isArray(rawObj.candidates) &&
      typeof rawObj.type !== "string" &&
      (Array.isArray(rawObj.data.choices) ||
        Array.isArray(rawObj.data.candidates) ||
        typeof rawObj.data.type === "string")
        ? rawObj.data
        : rawObj;
    parsedEvents += 1;

    if (!detectedModel) {
      detectedModel = extractModelName(obj);
    }

    // OpenAI Chat Completions delta
    if (Array.isArray(obj.choices)) {
      for (const ch of obj.choices) {
        if (!ch || typeof ch !== "object") continue;
        const delta = ch.delta;
        if (delta && typeof delta === "object") {
          if (typeof delta.content === "string") {
            content = appendBoundedText(content, delta.content);
          } else if (Array.isArray(delta.content)) {
            for (const part of delta.content) {
              if (typeof part?.text === "string") {
                content = appendBoundedText(content, part.text);
              }
            }
          }
          if (typeof delta.reasoning_content === "string") {
            thinking = appendBoundedText(thinking, delta.reasoning_content);
          } else if (typeof delta.reasoning === "string") {
            thinking = appendBoundedText(thinking, delta.reasoning);
          }
          if (Array.isArray(delta.tool_calls)) {
            for (const tc of delta.tool_calls) {
              const idx = Number.isInteger(tc?.index) ? tc.index : 0;
              const cur = toolCallsByIdx.get(idx) || {
                id: "",
                type: "function",
                name: "",
                arguments: "",
              };
              if (typeof tc.id === "string" && tc.id) cur.id = tc.id;
              if (typeof tc.type === "string" && tc.type) cur.type = tc.type;
              if (typeof tc.function?.name === "string") {
                cur.name += tc.function.name;
              }
              if (typeof tc.function?.arguments === "string") {
                cur.arguments = appendBoundedText(
                  cur.arguments,
                  tc.function.arguments,
                );
              }
              toolCallsByIdx.set(idx, cur);
            }
          }
        }
        if (typeof ch.finish_reason === "string" && ch.finish_reason) {
          finishReason = ch.finish_reason;
        }
      }
      if (obj.usage && typeof obj.usage === "object") usage = obj.usage;
      return;
    }

    // OpenAI Responses API events
    if (typeof obj.type === "string" && obj.type.startsWith("response.")) {
      if (
        obj.type === "response.output_text.delta" &&
        typeof obj.delta === "string"
      ) {
        content = appendBoundedText(content, obj.delta);
      } else if (
        (obj.type === "response.reasoning_summary_text.delta" ||
          obj.type === "response.reasoning_text.delta") &&
        typeof obj.delta === "string"
      ) {
        thinking = appendBoundedText(thinking, obj.delta);
      }
      if (obj.response && typeof obj.response === "object") {
        if (obj.response.usage) usage = obj.response.usage;
        if (typeof obj.response.status === "string") {
          finishReason = obj.response.status;
        }
      }
      return;
    }

    // Anthropic Messages SSE events
    if (
      providerType === "anthropic" ||
      obj.type === "message_start" ||
      obj.type === "content_block_start" ||
      obj.type === "content_block_delta" ||
      obj.type === "message_delta"
    ) {
      if (obj.type === "message_start" && obj.message) {
        if (obj.message.usage && typeof obj.message.usage === "object") {
          usage = { ...(usage || {}), ...obj.message.usage };
        }
      } else if (
        obj.type === "content_block_start" &&
        obj.content_block?.type === "tool_use"
      ) {
        const idx = Number.isInteger(obj.index)
          ? obj.index
          : toolCallsByIdx.size;
        const initInput =
          obj.content_block.input &&
          typeof obj.content_block.input === "object"
            ? obj.content_block.input
            : undefined;
        toolCallsByIdx.set(idx, {
          id: obj.content_block.id || "",
          type: "tool_use",
          name: obj.content_block.name || "",
          arguments: "",
          _initialInput: initInput,
        });
      } else if (obj.type === "content_block_delta" && obj.delta) {
        if (
          obj.delta.type === "text_delta" &&
          typeof obj.delta.text === "string"
        ) {
          content = appendBoundedText(content, obj.delta.text);
        } else if (
          obj.delta.type === "thinking_delta" &&
          typeof obj.delta.thinking === "string"
        ) {
          thinking = appendBoundedText(thinking, obj.delta.thinking);
        } else if (
          obj.delta.type === "input_json_delta" &&
          typeof obj.delta.partial_json === "string"
        ) {
          const idx = Number.isInteger(obj.index) ? obj.index : 0;
          const cur = toolCallsByIdx.get(idx) || {
            id: "",
            type: "tool_use",
            name: "",
            arguments: "",
          };
          cur.arguments = appendBoundedText(
            cur.arguments,
            obj.delta.partial_json,
          );
          toolCallsByIdx.set(idx, cur);
        }
      } else if (obj.type === "message_delta") {
        if (typeof obj.delta?.stop_reason === "string") {
          finishReason = obj.delta.stop_reason;
        }
        if (obj.usage && typeof obj.usage === "object") {
          usage = { ...(usage || {}), ...obj.usage };
        }
      } else if (obj.type === "error" && obj.error) {
        streamError =
          typeof obj.error.message === "string"
            ? obj.error.message
            : JSON.stringify(obj.error);
      }
      return;
    }

    // Google Gemini SSE chunks
    if (Array.isArray(obj.candidates)) {
      const cand = obj.candidates[0];
      const parts = cand?.content?.parts;
      if (Array.isArray(parts)) {
        for (const part of parts) {
          if (!part || typeof part !== "object") continue;
          if (part.thought === true && typeof part.text === "string") {
            thinking = appendBoundedText(thinking, part.text);
          } else if (typeof part.text === "string") {
            content = appendBoundedText(content, part.text);
          } else if (part.functionCall) {
            const idx = toolCallsByIdx.size;
            toolCallsByIdx.set(idx, {
              id: "",
              type: "functionCall",
              name: part.functionCall.name || "",
              arguments: JSON.stringify(part.functionCall.args ?? {}),
            });
          }
        }
      }
      if (typeof cand?.finishReason === "string" && cand.finishReason) {
        finishReason = cand.finishReason;
      }
      if (obj.usageMetadata && typeof obj.usageMetadata === "object") {
        usage = obj.usageMetadata;
      }
      return;
    }

    if (obj.usage && typeof obj.usage === "object") {
      usage = obj.usage;
    }
    if (obj.error) {
      streamError =
        typeof obj.error === "string"
          ? obj.error
          : typeof obj.error.message === "string"
            ? obj.error.message
            : JSON.stringify(obj.error);
    }
  };

  const parser = createParser({
    onEvent(event: EventSourceMessage) {
      processEventPayload(event.data);
    },
  });

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const textChunk = decoder.decode(value, { stream: true });
      if (rawPreview.length < PAYLOAD_MAX_CHARS + 4096) {
        rawPreview += textChunk;
      }
      parser.feed(textChunk);
    }
    const tail = decoder.decode();
    if (tail) {
      if (rawPreview.length < PAYLOAD_MAX_CHARS + 4096) rawPreview += tail;
      parser.feed(tail);
    }
  } catch (err: any) {
    streamError = String((err && err.message) || err);
  }

  if (parsedEvents === 0) {
    return {
      body: sanitizeLogBody(rawPreview),
      model: detectedModel,
      streamError,
    };
  }

  const toolCalls = [...toolCallsByIdx.values()].map(
    ({ _initialInput, ...rest }) => ({
      ...rest,
      arguments:
        rest.arguments ||
        (_initialInput !== undefined ? JSON.stringify(_initialInput) : ""),
    }),
  );
  const assembled = {
    content,
    ...(thinking ? { thinking } : {}),
    ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
    finish_reason: finishReason,
    usage,
    ...(streamError ? { stream_error: streamError } : {}),
  };
  return {
    body: sanitizeLogBody(JSON.stringify(assembled, null, 2)),
    model: detectedModel,
    streamError,
  };
}

export function buildProxyLogStmts(db: any, dbState: any, row: any): any[] {
  const stmts = [
    db
      .prepare(
        "INSERT INTO proxy_logs (" +
          "ts, alias, provider_type, method, path, model, stream, status, " +
          "ttfb_ms, duration_ms, key_id, api_key, colo, client_ip, user_agent, error, " +
          "req_body, res_body" +
          ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(
        row.ts,
        row.alias,
        row.provider_type,
        row.method,
        row.path,
        row.model ?? null,
        row.stream ? 1 : 0,
        row.status,
        row.ttfb_ms ?? null,
        row.duration_ms ?? null,
        row.key_id ?? null,
        row.api_key ?? null,
        row.colo ?? null,
        row.client_ip ?? null,
        row.user_agent ?? null,
        row.error ?? null,
        row.req_body ?? null,
        row.res_body ?? null,
      ),
  ];

  dbState.logFacets = null;
  dbState.logWriteCounter += 1;
  if (dbState.logWriteCounter >= getLogCleanupEvery()) {
    dbState.logWriteCounter = 0;
    stmts.push(
      db
        .prepare(
          "DELETE FROM proxy_logs WHERE id IN (" +
            "SELECT id FROM proxy_logs ORDER BY id DESC LIMIT -1 OFFSET ?" +
            ")",
        )
        .bind(PROXY_LOGS_CAP),
    );
  }
  return stmts;
}

export async function flushProxyWrites(db: any, dbState: any, keyWriteBuilders: any[], logRows: any): Promise<void> {
  await ensureSchemaFor(db);
  const stmts: any[] = [];
  for (const build of keyWriteBuilders || []) {
    const stmt = build();
    if (stmt) stmts.push(stmt);
  }
  const rows = Array.isArray(logRows)
    ? logRows
    : logRows
      ? [logRows]
      : [];
  for (const row of rows) {
    if (row) {
      stmts.push(...buildProxyLogStmts(db, dbState, row));
    }
  }
  if (stmts.length) {
    await db.batch(stmts);
  }
}

export function serializeProxyLogSummary(r: any) {
  const isCodex = r.alias === "codex" || r.provider_type === "codex";
  return {
    id: r.id,
    ts: r.ts,
    alias: r.alias,
    provider_type: r.provider_type,
    method: r.method,
    path: r.path,
    model: r.model || null,
    stream: !!r.stream,
    status: r.status,
    ttfb_ms: r.ttfb_ms ?? null,
    duration_ms: r.duration_ms ?? null,
    key_id: r.key_id ?? null,
    key_masked: r.api_key ? (isCodex ? r.api_key : maskKey(r.api_key)) : null,
    colo: r.colo || null,
    client_ip: r.client_ip || null,
    user_agent: r.user_agent || null,
    error: r.error || null,
  };
}

export function resolveUpstreamUrlFromSnapshot(snapshot: any, row: any): string | null {
  if (!row) return null;
  if (row.alias === "codex" || row.provider_type === "codex") {
    return RESPONSES_URL;
  }
  const provMeta = snapshot?.providersByAlias?.get(row.alias);
  if (!provMeta || !provMeta.apiBase) return null;
  const path = String(row.path || "");
  const suffix = path === "/" ? "" : path;
  const base = String(provMeta.apiBase || "").trim().replace(/\/+$/, "");
  const normalizedSuffix = suffix ? (suffix.startsWith("/") ? suffix : `/${suffix}`) : "";
  return `${base}${normalizedSuffix}`;
}

export async function ensureLogFacets(db: any, dbState: any) {
  const headRow = await db
    .prepare("SELECT id FROM proxy_logs ORDER BY id DESC LIMIT 1")
    .first();
  const headId = headRow ? Number(headRow.id) : 0;
  if (dbState.logFacets && dbState.logFacets.headId === headId) {
    return dbState.logFacets;
  }
  if (headId === 0) {
    dbState.logFacets = { headId: 0, total: 0, aliases: [], statuses: [] };
    return dbState.logFacets;
  }
  const facetRes = await db
    .prepare(
      "SELECT alias, status, COUNT(*) AS cnt " +
        "FROM (SELECT alias, status FROM proxy_logs ORDER BY id DESC LIMIT ?) " +
        "GROUP BY alias, status",
    )
    .bind(PROXY_LOGS_CAP)
    .all();
  const rows = facetRes.results || [];
  const aliasSet = new Set<string>();
  const statusSet = new Set<number>();
  let total = 0;
  for (const r of rows) {
    total += Number(r.cnt) || 0;
    if (r.alias) aliasSet.add(r.alias);
    if (Number.isInteger(r.status)) statusSet.add(r.status);
  }
  dbState.logFacets = {
    headId,
    total,
    aliases: [...aliasSet].sort(),
    statuses: [...statusSet].sort((a, b) => a - b),
  };
  return dbState.logFacets;
}

export async function handleGetProxyLogs(request: Request, env: any, url: URL, ctx: any): Promise<Response> {
  if (!(await requireAuth(request, env))) {
    return json({ error: "Unauthorized" }, 401);
  }
  const blocked = rejectIfProxyDisabled(env);
  if (blocked) return blocked;

  const db = env.DB;
  await ensureSchemaFor(db);

  const idParam = url.searchParams.get("id");
  if (idParam !== null && idParam.trim() !== "") {
    const id = Number(idParam);
    if (!Number.isInteger(id) || id <= 0) {
      return json({ error: "Invalid log id" }, 400);
    }
    const [row, snapshot] = await Promise.all([
      db.prepare("SELECT * FROM proxy_logs WHERE id = ?").bind(id).first(),
      getSnapshot(env, ctx),
    ]);
    if (!row) return json({ error: "Not Found" }, 404);
    return json({
      ok: true,
      log: {
        ...serializeProxyLogSummary(row),
        upstream_url: resolveUpstreamUrlFromSnapshot(snapshot, row),
        api_key: row.api_key || null,
        req_body: row.req_body ?? null,
        res_body: row.res_body ?? null,
      },
    });
  }

  const rawPage = Number(url.searchParams.get("page") || "1");
  const requestedPage = Number.isInteger(rawPage)
    ? Math.min(Math.max(rawPage, 1), PROXY_LOGS_MAX_PAGES)
    : 1;
  const aliasFilter = (url.searchParams.get("alias") || "").trim();
  const statusFilter = (url.searchParams.get("status") || "").trim().toLowerCase();
  const keyFilter = (url.searchParams.get("key") || "").trim().toLowerCase();
  const modelFilter = (url.searchParams.get("model") || "").trim().toLowerCase();
  const rawToTs = url.searchParams.get("to_ts");
  const toTs =
    rawToTs !== null && rawToTs.trim() !== "" && Number.isFinite(Number(rawToTs))
      ? Number(rawToTs)
      : null;

  const dbState = getDbState(db);
  const hasFilters = !!(
    aliasFilter ||
    statusFilter ||
    keyFilter ||
    modelFilter ||
    toTs !== null
  );

  if (!hasFilters) {
    const facets = await ensureLogFacets(db, dbState);
    const total = facets.total;
    const totalPages =
      total === 0
        ? 1
        : Math.min(PROXY_LOGS_MAX_PAGES, Math.ceil(total / PROXY_LOGS_PAGE_SIZE));
    const currentPage = Math.min(requestedPage, totalPages);
    const offset = (currentPage - 1) * PROXY_LOGS_PAGE_SIZE;
    const limit = Math.min(PROXY_LOGS_PAGE_SIZE, Math.max(0, total - offset));

    let pageRows: any[] = [];
    if (limit > 0) {
      const pageRes = await db
        .prepare(
          "SELECT id, ts, alias, provider_type, method, path, model, stream, " +
            "status, ttfb_ms, duration_ms, key_id, api_key, colo, client_ip, user_agent, error " +
            "FROM proxy_logs ORDER BY id DESC LIMIT ? OFFSET ?",
        )
        .bind(limit, offset)
        .all();
      pageRows = pageRes.results || [];
    }

    return json({
      ok: true,
      logs: pageRows.map(serializeProxyLogSummary),
      total,
      page: currentPage,
      page_size: PROXY_LOGS_PAGE_SIZE,
      total_pages: totalPages,
      facets: {
        aliases: facets.aliases,
        statuses: facets.statuses,
      },
    });
  }

  const whereClauses: string[] = [];
  const whereParams: any[] = [];
  if (aliasFilter) {
    whereClauses.push("alias = ?");
    whereParams.push(aliasFilter);
  }
  if (statusFilter) {
    if (statusFilter === "ok") {
      whereClauses.push("status >= 200 AND status < 300");
    } else if (statusFilter === "fail") {
      whereClauses.push("(status < 200 OR status >= 300)");
    } else {
      const expectedCode = Number(statusFilter);
      if (!Number.isInteger(expectedCode)) {
        const facets = await ensureLogFacets(db, dbState);
        return json({
          ok: true,
          logs: [],
          total: 0,
          page: 1,
          page_size: PROXY_LOGS_PAGE_SIZE,
          total_pages: 1,
          facets: { aliases: facets.aliases, statuses: facets.statuses },
        });
      }
      whereClauses.push("status = ?");
      whereParams.push(expectedCode);
    }
  }
  if (modelFilter) {
    whereClauses.push("LOWER(COALESCE(model, '')) LIKE ?");
    whereParams.push(`%${modelFilter.replace(/[\\%_]/g, "\\$&")}%`);
    // Escape pattern with ESCAPE '\'
    whereClauses[whereClauses.length - 1] = "LOWER(COALESCE(model, '')) LIKE ? ESCAPE '\\'";
  }
  if (toTs !== null) {
    whereClauses.push("ts <= ?");
    whereParams.push(toTs);
  }

  const whereSql = whereClauses.length ? `WHERE ${whereClauses.join(" AND ")} ` : "";
  const [facets, windowRes] = await Promise.all([
    ensureLogFacets(db, dbState),
    db
      .prepare(
        "SELECT id, ts, alias, provider_type, method, path, model, stream, " +
          "status, ttfb_ms, duration_ms, key_id, api_key, colo, client_ip, user_agent, error " +
          `FROM (SELECT * FROM proxy_logs ORDER BY id DESC LIMIT ?) ${whereSql}` +
          "ORDER BY id DESC",
      )
      .bind(PROXY_LOGS_CAP, ...whereParams)
      .all(),
  ]);

  const windowRows = windowRes.results || [];
  const filtered = keyFilter
    ? windowRows.filter((r: any) => {
        const plain = String(r.api_key || "").toLowerCase();
        const masked = maskKey(r.api_key || "").toLowerCase();
        return plain.includes(keyFilter) || masked.includes(keyFilter);
      })
    : windowRows;

  const total = filtered.length;
  const totalPages =
    total === 0
      ? 1
      : Math.min(PROXY_LOGS_MAX_PAGES, Math.ceil(total / PROXY_LOGS_PAGE_SIZE));
  const currentPage = Math.min(requestedPage, totalPages);
  const start = (currentPage - 1) * PROXY_LOGS_PAGE_SIZE;
  const pageItems = filtered
    .slice(start, start + PROXY_LOGS_PAGE_SIZE)
    .map(serializeProxyLogSummary);

  return json({
    ok: true,
    logs: pageItems,
    total,
    page: currentPage,
    page_size: PROXY_LOGS_PAGE_SIZE,
    total_pages: totalPages,
    facets: { aliases: facets.aliases, statuses: facets.statuses },
  });
}
