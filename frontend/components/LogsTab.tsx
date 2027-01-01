import { useState, useEffect, useLayoutEffect, useMemo, useRef } from "preact/hooks";
import {
  maskKey,
  formatLogClock,
  formatFullTime,
  formatLogLatency,
  formatPayloadForDisplay,
  parseCutoffMs,
  proxyTimeTitle,
  resolvePlainKeyByMask,
  compareStatusCodes,
} from "../../shared/utils";
import { Dialog } from "./Dialog";
import { CustomSelect } from "./CustomSelect";
import { CopyButton } from "./CopyButton";
import { DateFilterInput } from "./DateFilterInput";
import { StepperPagination } from "./StepperPagination";
import { api } from "../api";
import type { ProxyLogRecord, ProviderConfig } from "../../shared/types";

export interface LogsTabProps {
  logs: ProxyLogRecord[];
  total: number;
  providers?: ProviderConfig[];
  hasEnabledCodex?: boolean;
  onRefresh: (params?: any) => void;
  onViewDetail?: (log: ProxyLogRecord) => void;
}

const LOGS_PAGE_SIZE = 10;
const CODEX_UPSTREAM_URL = "https://chatgpt.com/backend-api/codex/responses";

function isCodexLog(log: ProxyLogRecord | null | undefined): boolean {
  if (!log) return false;
  const alias = String(log.alias || log.provider_alias || "").trim();
  return alias === "codex" || log.provider_type === "codex";
}

function formatLogRoute(log: ProxyLogRecord): string {
  const method = log.method || "POST";
  const path = log.path || "";
  if (isCodexLog(log)) {
    return `${method} ${path || "/v1/responses"}`;
  }
  const alias = log.alias || log.provider_alias || "";
  return `${method} /proxy/${alias}${path}`;
}

function formatLogProviderLabel(
  alias?: string | null,
  providerType?: string | null,
): string {
  const a = String(alias || "").trim();
  const t = String(providerType || "").trim();
  if (!a && !t) return "-";
  if (a === "codex" || t === "codex") return "codex";
  return `${a || "-"} (${t || "-"})`;
}

function resolveLogUpstreamUrl(
  log: ProxyLogRecord,
  providers: ProviderConfig[],
): string {
  if (!log) return "";
  if (log.upstream_url) return log.upstream_url;
  if (isCodexLog(log)) return CODEX_UPSTREAM_URL;
  const alias = String(log.alias || log.provider_alias || "").trim();
  const path = String(log.path || "");
  const prov = providers.find(
    (p) => p && String(p.alias || "").trim() === alias,
  );
  const base = String(prov?.api_base || "")
    .trim()
    .replace(/\/+$/, "");
  if (!base) return "";
  const suffix =
    !path || path === "/" ? "" : path.startsWith("/") ? path : `/${path}`;
  return `${base}${suffix}`;
}

function resolveLogPlainKey(
  log: ProxyLogRecord,
  providers: ProviderConfig[],
): string {
  if (log.api_key) return log.api_key;
  if (log.key) return log.key;
  return resolvePlainKeyByMask(
    String(log.alias || log.provider_alias || ""),
    log.key_masked || "",
    providers,
  );
}

export function LogsTab({
  logs,
  total,
  providers = [],
  hasEnabledCodex = false,
  onRefresh,
}: LogsTabProps) {
  const [filterAlias, setFilterAlias] = useState("");
  const [filterStatus, setFilterStatus] = useState("");
  const [filterKey, setFilterKey] = useState("");
  const [filterModel, setFilterModel] = useState("");
  const [filterTo, setFilterTo] = useState("");
  const [page, setPage] = useState(1);

  // 篩選條件一變就回到第一頁，避免停留在超出總頁數的頁碼。
  useEffect(() => {
    setPage(1);
  }, [filterAlias, filterStatus, filterKey, filterModel, filterTo]);

  const [selectedLog, setSelectedLog] = useState<ProxyLogRecord | null>(null);
  const detailReqSeqRef = useRef(0);

  // Distinct aliases from logs + settings providers (+ codex when enabled),
  // with "codex" always pinned first right under "全部"
  const aliases = useMemo(() => {
    const aliasSet = new Set<string>();
    if (hasEnabledCodex) aliasSet.add("codex");
    for (const p of providers) {
      const a = typeof p?.alias === "string" ? p.alias.trim() : "";
      if (a) aliasSet.add(a);
    }
    for (const l of logs) {
      const a = l.alias || l.provider_alias;
      if (a) aliasSet.add(String(a).trim());
    }
    return Array.from(aliasSet).sort((a, b) => {
      if (a === "codex" && b !== "codex") return -1;
      if (b === "codex" && a !== "codex") return 1;
      return a < b ? -1 : a > b ? 1 : 0;
    });
  }, [providers, logs, hasEnabledCodex]);

  // Distinct statuses
  const statusCodes = useMemo(() => {
    const statusSet = new Set<string>();
    for (const l of logs) {
      const s = l.status ?? l.status_code;
      if (s != null) statusSet.add(String(s));
    }
    return Array.from(statusSet).sort(compareStatusCodes);
  }, [logs]);

  const cutoffMs = parseCutoffMs(filterTo);

  const indexedLogs = useMemo(
    () => logs.map((log, i) => ({ log, rowNum: i + 1 })),
    [logs],
  );

  const filteredLogs = useMemo(
    () =>
      indexedLogs.filter(({ log: l }) => {
        const alias = l.alias || l.provider_alias || "";
        const status = l.status ?? l.status_code ?? 0;
        const keyVal = isCodexLog(l)
          ? l.api_key || l.key_masked || l.key || ""
          : l.key_masked ||
          (l.api_key ? maskKey(l.api_key) : l.key ? maskKey(l.key) : "");
        const time = Number(l.ts || l.timestamp || l.created_at || 0);

        if (filterAlias && alias !== filterAlias) return false;
        if (filterStatus) {
          if (filterStatus === "ok") {
            if (status < 200 || status >= 300) return false;
          } else if (filterStatus === "fail") {
            if (status >= 200 && status < 300) return false;
          } else {
            if (String(status) !== filterStatus) return false;
          }
        }
        if (
          filterModel &&
          !String(l.model || "")
            .toLowerCase()
            .includes(filterModel.toLowerCase())
        ) {
          return false;
        }
        if (
          filterKey &&
          !String(keyVal).toLowerCase().includes(filterKey.toLowerCase())
        ) {
          return false;
        }
        if (cutoffMs !== null && time > 0 && time > cutoffMs) {
          return false;
        }
        return true;
      }),
    [indexedLogs, filterAlias, filterStatus, filterModel, filterKey, cutoffMs],
  );

  const closeLogDetail = () => {
    detailReqSeqRef.current += 1;
    setSelectedLog(null);
  };

  const openLogDetail = async (log: ProxyLogRecord) => {
    const reqSeq = ++detailReqSeqRef.current;
    setSelectedLog(log);
    if (log.id && (!log.req_body || !log.res_body)) {
      try {
        const res = await api.getProxyLogDetail(log.id);
        if (reqSeq === detailReqSeqRef.current && res?.log) {
          setSelectedLog(res.log);
        }
      } catch {
        // Fallback to basic view
      }
    }
  };

  const totalLogPages = Math.max(
    1,
    Math.ceil(filteredLogs.length / LOGS_PAGE_SIZE),
  );
  const currentLogPage = Math.min(Math.max(1, page), totalLogPages);
  const displayLogs = filteredLogs.slice(
    (currentLogPage - 1) * LOGS_PAGE_SIZE,
    currentLogPage * LOGS_PAGE_SIZE,
  );

  // 末頁不滿時表格只顯示實際列；表格與換頁鈕之間補一塊「標準列高 × 缺列數」
  // 的留白，讓換頁鈕在滿頁與短末頁的位置完全一致。標準列高以 ref 快取、
  // 留白在 render 期同步算出——若等量測後才補，換頁瞬間會先出現「短表格＋
  // 無留白」的中間佈局，量測的 getBoundingClientRect 強制 reflow 時瀏覽器
  // 會把捲動位置 clamp 上拉（焦點看起來往上跳）；render 期就帶上正確的
  // 留白，換頁前後內容等高，捲動自然不動。不塞任何假的空列。
  const tableWrapRef = useRef<HTMLDivElement>(null);
  const stdRowHRef = useRef(0);
  const [rowHTick, setRowHTick] = useState(0);

  const missingRows =
    totalLogPages > 1 ? LOGS_PAGE_SIZE - displayLogs.length : 0;
  const pagerSpacerH =
    missingRows > 0 && stdRowHRef.current > 0
      ? missingRows * stdRowHRef.current
      : 0;

  useLayoutEffect(() => {
    const wrap = tableWrapRef.current;
    const measure = () => {
      if (!wrap || totalLogPages <= 1) return;
      if (typeof wrap.querySelectorAll !== "function") return;
      const rowEls = wrap.querySelectorAll("tbody tr");
      // 表格末列沒有下邊框會稍矮；以首列（標準列）實測為準。單列的末頁
      // 沿用前一頁量到的標準列高（第 1 頁必為滿頁，必先量到）。
      if (
        rowEls.length < 2 ||
        typeof rowEls[0].getBoundingClientRect !== "function"
      ) {
        return;
      }
      const rowH = rowEls[0].getBoundingClientRect().height;
      if (rowH <= 0 || Math.abs(rowH - stdRowHRef.current) <= 0.01) return;
      stdRowHRef.current = rowH;
      setRowHTick(rowH);
    };
    measure();
    if (!wrap || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [currentLogPage, totalLogPages, displayLogs.length, rowHTick]);

  const getAliasFormatLabel = (rawAlias: string) => {
    if (!rawAlias || rawAlias === "-") return "-";
    if (rawAlias === "codex") return "codex";
    const p = providers.find(
      (item) => item.alias && item.alias.trim() === rawAlias,
    );
    if (p && p.provider_type) {
      return `${p.alias || rawAlias} (${p.provider_type})`;
    }
    const matchingLog = logs.find(
      (l) => (l.alias || l.provider_alias) === rawAlias && (l as any).provider_type,
    );
    if (matchingLog && (matchingLog as any).provider_type) {
      return `${rawAlias} (${(matchingLog as any).provider_type})`;
    }
    return rawAlias;
  };

  const aliasOptions = [
    { value: "", label: "全部" },
    ...aliases.map((a) => ({ value: a, label: getAliasFormatLabel(a) })),
  ];

  const statusOptions = [
    { value: "", label: "全部" },
    { value: "ok", label: "成功" },
    { value: "fail", label: "失敗" },
    ...statusCodes.map((s) => ({ value: s, label: s })),
  ];

  return (
    <section class="tab-panel active" id="tab-logs">
      <div class="panel-head">
        <div>
          <h2>請求紀錄</h2>
          <p class="muted">
            自動紀錄經由代理轉發的請求詳情與串流重組結果（最多保留 9990 筆）。
          </p>
        </div>
      </div>

      <div id="logs-filter-panel" class="dk-filter-panel logs-filter-panel">
        <label class="field logs-filter-field--alias">
          <span class="field-label">供應商</span>
          <CustomSelect
            id="logs-f-alias"
            value={filterAlias}
            options={aliasOptions}
            onChange={(val) => setFilterAlias(val)}
          />
        </label>

        <label class="field logs-filter-field--status">
          <span class="field-label">狀態碼</span>
          <CustomSelect
            id="logs-f-status"
            value={filterStatus}
            options={statusOptions}
            onChange={(val) => setFilterStatus(val)}
          />
        </label>

        <label class="field logs-filter-field--model">
          <span class="field-label">模型搜尋</span>
          <input
            type="search"
            id="logs-f-model"
            class="input-text input-mono"
            placeholder="gpt-4o"
            value={filterModel}
            onInput={(e) => setFilterModel((e.target as HTMLInputElement).value)}
          />
        </label>

        <label class="field logs-filter-field--key">
          <span class="field-label">KEY / 帳號搜尋</span>
          <input
            type="search"
            id="logs-f-key"
            class="input-text input-mono"
            placeholder="sk-... / email"
            value={filterKey}
            onInput={(e) => setFilterKey((e.target as HTMLInputElement).value)}
          />
        </label>

        <DateFilterInput
          id="logs-f-to"
          value={filterTo}
          onChange={(val) => setFilterTo(val)}
        />
      </div>

      {filteredLogs.length === 0 ? (
        <div id="logs-empty" class="state-card">
          尚無請求紀錄。
        </div>
      ) : (
        <>
          <div id="logs-table-wrap" class="table-scroll" ref={tableWrapRef}>
            <table class="data-table logs-table">
              <thead>
                <tr>
                  <th class="logs-num-col" scope="col">
                    編號
                  </th>
                  <th class="logs-time-col" scope="col">
                    時間
                  </th>
                  <th class="logs-alias-col" scope="col">
                    供應商
                  </th>
                  <th class="logs-status-col" scope="col">
                    狀態碼
                  </th>
                  <th class="logs-model-col" scope="col">
                    模型
                  </th>
                  <th class="logs-key-col" scope="col">
                    KEY / 帳號
                  </th>
                  <th class="logs-latency-col" scope="col">
                    耗時
                  </th>
                  <th class="logs-stream-col" scope="col">
                    串流
                  </th>
                  <th class="logs-action-col" scope="col">
                    詳情
                  </th>
                </tr>
              </thead>
              <tbody>
                {displayLogs.map(({ log, rowNum }) => {
                  const time = log.ts || log.timestamp || log.created_at;
                  const timeTitle = proxyTimeTitle(time) || formatFullTime(time);
                  const status = log.status ?? log.status_code ?? 0;
                  const is2xx = status >= 200 && status < 300;
                  const isCodex = isCodexLog(log);
                  const alias = log.alias || log.provider_alias || "-";
                  const routeTitle = formatLogRoute(log);
                  const modelText = log.model || "-";
                  const keyMask = isCodex
                    ? log.api_key || log.key_masked || log.key || ""
                    : log.key_masked ||
                    (log.api_key
                      ? maskKey(log.api_key)
                      : log.key
                        ? maskKey(log.key)
                        : "");
                  const plainKey = isCodex ? "" : resolveLogPlainKey(log, providers);
                  const dur =
                    log.duration_ms ?? log.latency_ms ?? log.ttfb_ms;
                  const durText = formatLogLatency(dur);
                  const isStream = !!log.stream;
                  const latencyTitle = isStream
                    ? `TTFB: ${formatLogLatency(log.ttfb_ms)} | 總耗時: ${durText}`
                    : `總耗時: ${durText}`;

                  return (
                    <tr key={log.id || `${time}-${keyMask}`}>
                      <td class="logs-num-col">
                        <span class="dk-num-cell">{rowNum}</span>
                      </td>
                      <td class="logs-time-col" title={timeTitle}>
                        {formatLogClock(time)}
                      </td>
                      <td class="logs-alias-col">
                        <span class="logs-ellipsis" title={routeTitle}>
                          {getAliasFormatLabel(alias)}
                        </span>
                      </td>
                      <td class="logs-status-col">
                        <span
                          class={`log-status ${is2xx ? "log-status--ok" : "log-status--fail"}`}
                        >
                          {status}
                        </span>
                      </td>
                      <td class="logs-model-col">
                        <div class="logs-model-line">
                          <span
                            class="logs-model-name"
                            title={modelText}
                          >
                            {modelText}
                          </span>
                        </div>
                      </td>
                      <td class="logs-key-col">
                        {keyMask ? (
                          <div class="dk-key-line">
                            <code class="dk-key-cell" title={keyMask}>
                              {keyMask}
                            </code>
                            {!isCodex && (
                              <CopyButton
                                value={plainKey || keyMask}
                                onResolveValue={
                                  !plainKey && log.id
                                    ? async () => {
                                      const res = await api.getProxyLogDetail(
                                        log.id!,
                                      );
                                      return res?.log?.api_key || keyMask;
                                    }
                                    : undefined
                                }
                                title="複製 KEY"
                              />
                            )}
                          </div>
                        ) : (
                          <span class="na">-</span>
                        )}
                      </td>
                      <td class="logs-latency-col" title={latencyTitle}>
                        {durText}
                      </td>
                      <td class="logs-stream-col">
                        {isStream ? (
                          <span class="ok" title="串流">
                            ✓
                          </span>
                        ) : (
                          <span class="na" title="非串流">
                            ✗
                          </span>
                        )}
                      </td>
                      <td class="logs-action-col">
                        <button
                          type="button"
                          class="btn btn-ghost btn-xs"
                          onClick={() => openLogDetail(log)}
                        >
                          檢視
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}

      {pagerSpacerH > 0 && (
        <div
          class="table-pager-spacer"
          style={{ height: `${pagerSpacerH}px` }}
          aria-hidden="true"
        />
      )}

      {totalLogPages > 1 && (
        <div class="table-pager" id="logs-pagination-wrap">
          <StepperPagination
            id="logs-pagination"
            currentPage={currentLogPage}
            totalPages={totalLogPages}
            onGoPage={setPage}
          />
        </div>
      )}

      {selectedLog && (
        <Dialog
          id="logdetail-overlay"
          isOpen={true}
          onClose={closeLogDetail}
          title="請求詳情"
          className="modal-panel--wide"
          footer={
            <button
              id="logdetail-close-btn"
              type="button"
              class="btn btn-ghost"
              onClick={closeLogDetail}
            >
              關閉
            </button>
          }
        >
          {(() => {
            const isCodexDetail = isCodexLog(selectedLog);
            const time =
              selectedLog.ts || selectedLog.timestamp || selectedLog.created_at;
            const fullTime = proxyTimeTitle(time) || formatLogClock(time);
            const route = formatLogRoute(selectedLog);
            const upstreamUrl =
              resolveLogUpstreamUrl(selectedLog, providers) || "-";
            const providerLabel = formatLogProviderLabel(
              selectedLog.alias || selectedLog.provider_alias,
              selectedLog.provider_type,
            );
            const userAgent = selectedLog.user_agent || "-";
            const keyMasked = isCodexDetail
              ? selectedLog.api_key ||
              selectedLog.key_masked ||
              selectedLog.key ||
              "-"
              : selectedLog.key_masked ||
              (selectedLog.api_key
                ? maskKey(selectedLog.api_key)
                : selectedLog.key
                  ? maskKey(selectedLog.key)
                  : "-");
            const plainKey = isCodexDetail
              ? ""
              : resolveLogPlainKey(selectedLog, providers);
            const status =
              selectedLog.status ?? selectedLog.status_code ?? "-";
            const statusNum = Number(status);
            const hasStatusNum = Number.isFinite(statusNum) && statusNum > 0;
            const isDetail2xx = hasStatusNum && statusNum >= 200 && statusNum < 300;
            const dur =
              selectedLog.duration_ms ??
              selectedLog.latency_ms ??
              selectedLog.ttfb_ms;
            const ttfbText = selectedLog.stream
              ? formatLogLatency(selectedLog.ttfb_ms)
              : "-";
            const durText = formatLogLatency(dur);
            const isDetailStream = !!selectedLog.stream;

            const reqFormatted = formatPayloadForDisplay(selectedLog.req_body);
            const resFormatted = formatPayloadForDisplay(selectedLog.res_body);

            return (
              <div id="logdetail-content" class="logdetail-content">
                <div class="logdetail-route-box">
                  <div class="logdetail-meta-item">
                    <span class="logdetail-meta-label">請求格式</span>
                    <span class="logdetail-meta-val">{route}</span>
                  </div>
                  <div class="logdetail-meta-item">
                    <span class="logdetail-meta-label">請求上游</span>
                    <span class="logdetail-meta-val">{upstreamUrl}</span>
                  </div>
                  <div class="logdetail-meta-item">
                    <span class="logdetail-meta-label">User Agent</span>
                    <span class="logdetail-meta-val">{userAgent}</span>
                  </div>
                </div>

                <div class="logdetail-meta-grid">
                  <div class="logdetail-meta-item">
                    <span class="logdetail-meta-label">時間</span>
                    <span class="logdetail-meta-val">{fullTime}</span>
                  </div>
                  <div class="logdetail-meta-item">
                    <span class="logdetail-meta-label">來源 IP</span>
                    <span class="logdetail-meta-val">
                      {selectedLog.client_ip || "-"}
                    </span>
                  </div>
                  <div class="logdetail-meta-item">
                    <span class="logdetail-meta-label">供應商 (格式)</span>
                    <span class="logdetail-meta-val">{providerLabel}</span>
                  </div>
                  <div class="logdetail-meta-item">
                    <span class="logdetail-meta-label">狀態碼</span>
                    <span
                      class={`logdetail-meta-val${hasStatusNum ? ` ${isDetail2xx ? "log-status--ok" : "log-status--fail"}` : ""}`}
                    >
                      {String(status)}
                    </span>
                  </div>
                  <div class="logdetail-meta-item">
                    <span class="logdetail-meta-label">模型</span>
                    <span class="logdetail-meta-val">
                      {selectedLog.model || "-"}
                    </span>
                  </div>
                  <div class="logdetail-meta-item">
                    <span class="logdetail-meta-label">
                      {isCodexDetail ? "帳號" : "金鑰"}
                    </span>
                    <span class="logdetail-meta-val">
                      <span>{keyMasked}</span>
                      {!isCodexDetail && plainKey && (
                        <CopyButton value={plainKey} title="複製 KEY" />
                      )}
                    </span>
                  </div>
                  <div class="logdetail-meta-item">
                    <span class="logdetail-meta-label">TTFB / 總耗時</span>
                    <span class="logdetail-meta-val">
                      {`${ttfbText} / ${durText}`}
                    </span>
                  </div>
                  <div class="logdetail-meta-item">
                    <span class="logdetail-meta-label">串流</span>
                    <span class="logdetail-meta-val">
                      {isDetailStream ? (
                        <span class="ok" title="串流">
                          ✓
                        </span>
                      ) : (
                        <span class="na" title="非串流">
                          ✗
                        </span>
                      )}
                    </span>
                  </div>
                  {selectedLog.colo ? (
                    <div class="logdetail-meta-item">
                      <span class="logdetail-meta-label">邊緣節點</span>
                      <span class="logdetail-meta-val">{selectedLog.colo}</span>
                    </div>
                  ) : null}
                </div>

                <div class="logdetail-section">
                  <div class="logdetail-section-head">
                    <span class="sample-block-label">請求內容</span>
                  </div>
                  {reqFormatted ? (
                    <pre class="sample-pre">{reqFormatted}</pre>
                  ) : (
                    <p class="muted">（無內容）</p>
                  )}
                </div>

                <div class="logdetail-section">
                  <div class="logdetail-section-head">
                    <span class="sample-block-label">回應內容</span>
                  </div>
                  {resFormatted ? (
                    <pre class="sample-pre">{resFormatted}</pre>
                  ) : (
                    <p class="muted">（無內容）</p>
                  )}
                </div>
              </div>
            );
          })()}
        </Dialog>
      )}
    </section>
  );
}
