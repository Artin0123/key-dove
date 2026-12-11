import { useEffect, useRef, useState } from "preact/hooks";
import { api } from "../api";
import { CopyButton } from "./CopyButton";
import { showProxyToast } from "../toast";
import type {
  CodexAccount,
  CodexUsageSnapshot,
  CodexUsageWindow,
} from "../../shared/types";

export type SourceMode = "apikey" | "codex";

export interface CodexModeSwitchProps {
  mode: SourceMode | null;
  disabled?: boolean;
  onChange: (mode: SourceMode) => void;
}

export function CodexModeSwitch({
  mode,
  disabled = false,
  onChange,
}: CodexModeSwitchProps) {
  return (
    <div
      class={`codex-mode-switch${disabled ? " codex-mode-switch--disabled" : ""}`}
      role="tablist"
      aria-label="模式切換"
    >
      <button
        key="apikey"
        type="button"
        role="tab"
        disabled={disabled}
        aria-selected={mode === "apikey"}
        class={`codex-mode-btn ${mode === "apikey" ? "active" : ""}`}
        onClick={() => !disabled && onChange("apikey")}
      >
        API Key
      </button>
      <button
        key="codex"
        type="button"
        role="tab"
        disabled={disabled}
        aria-selected={mode === "codex"}
        class={`codex-mode-btn ${mode === "codex" ? "active" : ""}`}
        onClick={() => !disabled && onChange("codex")}
      >
        Codex 帳號
      </button>
    </div>
  );
}

function findWindow(
  usage: CodexUsageSnapshot | null,
  name: string,
): CodexUsageWindow | null {
  if (!usage || !Array.isArray(usage.windows)) return null;
  return (
    usage.windows.find((w) => w.name === name) ||
    usage.windows.find((w) => w.name.endsWith(`.${name}`)) ||
    null
  );
}

function windowLabel(name: string): string {
  if (name === "primary" || name.endsWith(".primary")) return "主要";
  if (name === "secondary" || name.endsWith(".secondary")) return "次要";
  return name;
}

function remainingValue(w: CodexUsageWindow | null): number | null {
  if (!w || typeof w.usedPercent !== "number") return null;
  const val = Math.round((100 - w.usedPercent) * 10) / 10;
  return Math.max(0, Math.min(100, val));
}

function formatLocalDateTime(val: string | number | undefined): string {
  if (!val) return "";
  const d = new Date(val);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (v: number) => String(v).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatRelativeSeconds(
  secs: number,
): { value: string; unit: string } | null {
  if (secs <= 0) return null;
  const adj = Math.floor(secs + 60);
  if (adj >= 86400) {
    return { value: String(Math.floor(adj / 86400)).padStart(2, "\u2007"), unit: "d" };
  }
  if (adj >= 3600) {
    return { value: String(Math.floor(adj / 3600)).padStart(2, "\u2007"), unit: "h" };
  }
  return {
    value: String(Math.floor(adj / 60)).padStart(2, "\u2007"),
    unit: "m",
  };
}

function formatResetInfo(
  w: CodexUsageWindow,
  fetchedAt?: number,
): { exact: string; rel: { value: string; unit: string } | null } {
  const nowSec = Math.floor(Date.now() / 1000);
  let targetSec: number | null = null;
  if (typeof w.resetAt === "number" && Number.isFinite(w.resetAt) && w.resetAt > 0) {
    targetSec = w.resetAt;
  } else if (
    typeof w.resetAfterSeconds === "number" &&
    Number.isFinite(w.resetAfterSeconds)
  ) {
    const baseSec =
      typeof fetchedAt === "number" && Number.isFinite(fetchedAt) && fetchedAt > 0
        ? fetchedAt
        : nowSec;
    targetSec = baseSec + w.resetAfterSeconds;
  }
  if (targetSec === null) return { exact: "", rel: null };
  return {
    exact: formatLocalDateTime(targetSec * 1000),
    rel: formatRelativeSeconds(targetSec - nowSec),
  };
}

/** 拆出數字狀態碼與乾淨訊息（去掉上游冗長字首） */
function parseResultError(
  raw: string,
  fallbackStatus?: number | null,
): { code: string; message: string } {
  let text = raw
    .replace(
      /^(?:keepalive failed|usage fetch failed|token refresh failed|refresh_invalid)\s*[:：]\s*/i,
      "",
    )
    .trim();
  let code = "";
  const lead = text.match(/^(?:HTTP\s+)?(\d{3})\b[\s:：-]*(.*)$/i);
  if (lead) {
    code = lead[1];
    text = (lead[2] || "").trim();
  } else {
    const cf = text.match(/\bHTTP\s+(\d{3})\b/i);
    if (cf) code = cf[1];
  }
  if (!code && typeof fallbackStatus === "number" && fallbackStatus > 0) {
    code = String(fallbackStatus);
  }
  return { code, message: lead ? text : text || raw.trim() };
}

interface CodexDetailView {
  tone: "ok" | "fail" | "muted";
  code: string;
  message: string;
  copyValue: string;
}

function formatCodexDetail(a: CodexAccount): CodexDetailView | null {
  const lastRun = a.last_run;
  const usageError = (a.usage_error || "").trim();

  if (lastRun) {
    if (lastRun.status === "failed") {
      const raw = (
        lastRun.upstream_error ||
        lastRun.reason ||
        usageError ||
        "未知錯誤"
      ).trim();
      const parsed = parseResultError(raw, lastRun.http_status);
      const copyValue = [parsed.code, parsed.message].filter(Boolean).join(" ");
      return {
        tone: "fail",
        code: parsed.code,
        message: parsed.message,
        copyValue,
      };
    }

    if (lastRun.status === "sent") {
      if (lastRun.upstream_error) {
        const parsed = parseResultError(
          lastRun.upstream_error,
          lastRun.http_status,
        );
        const copyValue = [parsed.code, parsed.message]
          .filter(Boolean)
          .join(" ");
        return {
          tone: "fail",
          code: parsed.code,
          message: parsed.message,
          copyValue,
        };
      }
      if (usageError) {
        const parsed = parseResultError(usageError);
        const copyValue = [parsed.code, parsed.message]
          .filter(Boolean)
          .join(" ");
        return {
          tone: "fail",
          code: parsed.code,
          message: parsed.message,
          copyValue,
        };
      }
      const code = String(
        typeof lastRun.http_status === "number" && lastRun.http_status > 0
          ? lastRun.http_status
          : 200,
      );
      const rawReason = (lastRun.reason || "").trim();
      const message = /^視窗\s+\S+$/.test(rawReason) ? "" : rawReason;
      return {
        tone: "ok",
        code,
        message,
        copyValue: message ? `${code} ${message}` : "",
      };
    }

    if (lastRun.status === "skipped") {
      if (usageError) {
        const parsed = parseResultError(usageError);
        const copyValue = [parsed.code, parsed.message]
          .filter(Boolean)
          .join(" ");
        return {
          tone: "fail",
          code: parsed.code,
          message: parsed.message,
          copyValue,
        };
      }
      return {
        tone: "muted",
        code: "",
        message: (lastRun.reason || "").trim() || "已跳過",
        copyValue: "",
      };
    }
  }

  if (usageError) {
    const parsed = parseResultError(usageError);
    const copyValue = [parsed.code, parsed.message].filter(Boolean).join(" ");
    return {
      tone: "fail",
      code: parsed.code,
      message: parsed.message,
      copyValue,
    };
  }

  return null;
}

function usageRows(a: CodexAccount) {
  if (!a.usage || !a.usage.windows?.length) return [];
  const rows: Array<{
    key: string;
    label: string;
    remain: number;
    resetExact: string;
    resetRel: { value: string; unit: string } | null;
  }> = [];
  for (const name of ["primary", "secondary"]) {
    const w = findWindow(a.usage, name);
    const remain = remainingValue(w);
    if (!w || remain === null) continue;
    const reset = formatResetInfo(w, a.usage.fetchedAt);
    rows.push({
      key: name,
      label: windowLabel(name),
      remain,
      resetExact: reset.exact,
      resetRel: reset.rel,
    });
  }
  return rows;
}

// ── 來源管理 → Codex 帳號檢視 ────────────────────────────────────────────────

const DEFAULT_CODEX_TEST_MODEL = "gpt-6-luna";

export interface CodexSourcesViewProps {
  accounts: CodexAccount[];
  loaded: boolean;
  testModel?: string;
  onSaveTestModel?: (model: string) => Promise<any>;
  onReload: () => Promise<void> | void;
  onToast?: typeof showProxyToast;
}

export function CodexSourcesView({
  accounts,
  loaded,
  testModel = DEFAULT_CODEX_TEST_MODEL,
  onSaveTestModel,
  onReload,
  onToast = showProxyToast,
}: CodexSourcesViewProps) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const fileInputRef = useRef<HTMLInputElement>(null);
  const savedModel = (testModel || "").trim() || DEFAULT_CODEX_TEST_MODEL;
  const [modelDraft, setModelDraft] = useState<string>(savedModel);

  useEffect(() => {
    setModelDraft(savedModel);
  }, [savedModel]);

  const commitTestModel = async () => {
    const next = modelDraft.trim() || DEFAULT_CODEX_TEST_MODEL;
    setModelDraft(next);
    if (next === savedModel || !onSaveTestModel) return;
    try {
      await onSaveTestModel(next);
      onToast(`已儲存測試模型 ${next}`, { type: "ok" });
    } catch (err: any) {
      setModelDraft(savedModel);
      onToast(err?.message || "儲存測試模型失敗", { type: "fail" });
    }
  };

  const selectedIds = [...selected];
  const hasSelected = selectedIds.length > 0;

  const toggleOne = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleImportFile = async (file: File) => {
    try {
      const parsed = JSON.parse(await file.text());
      const items = Array.isArray(parsed) ? parsed : [parsed];
      const res = await api.codexImport(items);
      if (res?.ok) {
        if (Array.isArray(res.errors) && res.errors.length) {
          onToast(
            `已匯入 ${res.imported} 個，失敗 ${res.errors.length} 個：${res.errors[0].error}`,
            { type: "fail" },
          );
        } else {
          onToast(`已匯入 ${res.imported} 個 Codex 帳號`, { type: "ok" });
        }
        setSelected(new Set());
        await onReload();
      } else {
        onToast(res?.error || "匯入失敗", { type: "fail" });
      }
    } catch (err: any) {
      onToast(`匯入失敗：${err?.message || "無效的 JSON"}`, { type: "fail" });
    }
  };

  const handleExportAll = async () => {
    const res = await api.codexExport();
    if (res?.error) {
      onToast(res.error, { type: "fail" });
      return;
    }
    try {
      const blob = new Blob([JSON.stringify(res, null, 2)], {
        type: "application/json",
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = "codex-accounts.json";
      link.click();
      URL.revokeObjectURL(url);
    } catch (err: any) {
      onToast(`匯出失敗：${err?.message || err}`, { type: "fail" });
    }
  };

  const handleBatch = async (
    action: () => Promise<any>,
    successMsg: string,
  ) => {
    try {
      const res = await action();
      if (res?.ok) {
        onToast(successMsg, { type: "ok" });
        setSelected(new Set());
        await onReload();
      } else {
        onToast(res?.error || "操作失敗", { type: "fail" });
      }
    } catch (err: any) {
      onToast(err?.message || "操作失敗", { type: "fail" });
    }
  };

  const handleDeleteOne = (a: CodexAccount) => {
    const label = a.email || a.account_id || a.id;
    if (!confirm(`確定刪除 Codex 帳號「${label}」？`)) return;
    handleBatch(() => api.codexDeleteAccounts([a.id]), `已刪除 ${label}`);
  };

  return (
    <>
      <div class="panel-head">
        <div>
          <h2>來源管理</h2>
          <p class="muted">管理 Codex 帳號憑證與啟用狀態。</p>
        </div>
        <div class="panel-head-actions">
          <input
            ref={fileInputRef}
            type="file"
            accept="application/json,.json"
            class="hidden"
            onChange={(e) => {
              const file = (e.target as HTMLInputElement).files?.[0];
              if (file) handleImportFile(file);
              (e.target as HTMLInputElement).value = "";
            }}
          />
          <button
            id="codex-enable-btn"
            type="button"
            class="btn btn-secondary"
            disabled={!hasSelected}
            onClick={() =>
              handleBatch(
                () => api.codexSetEnabled(selectedIds, true),
                "已啟用選中帳號",
              )
            }
          >
            啟用選中
          </button>
          <button
            id="codex-disable-btn"
            type="button"
            class="btn btn-ghost"
            disabled={!hasSelected}
            onClick={() =>
              handleBatch(
                () => api.codexSetEnabled(selectedIds, false),
                "已停用選中帳號",
              )
            }
          >
            停用選中
          </button>
          <button
            id="codex-import-btn"
            type="button"
            class="btn btn-primary"
            title="CPA 格式 (.json)"
            onClick={() => fileInputRef.current?.click()}
          >
            匯入帳號
          </button>
        </div>
      </div>

      <div class="proxy-toolbar" id="codex-toolbar">
        <div class="proxy-toolbar-row proxy-toolbar-row--model">
          <div class="proxy-model-group">
            <label class="proxy-model-label" for="codex-test-model">
              測試模型
            </label>
            <input
              id="codex-test-model"
              type="text"
              class="input-text proxy-model-select"
              placeholder={DEFAULT_CODEX_TEST_MODEL}
              spellcheck={false}
              value={modelDraft}
              onInput={(e) =>
                setModelDraft((e.target as HTMLInputElement).value)
              }
              onBlur={commitTestModel}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  (e.currentTarget as HTMLInputElement).blur();
                }
              }}
            />
          </div>

          <div class="proxy-action-group">
            <button
              id="codex-export-btn"
              type="button"
              class="btn btn-secondary btn-sm"
              disabled={accounts.length === 0}
              onClick={handleExportAll}
            >
              全部匯出
            </button>
          </div>
        </div>
      </div>

      {!loaded ? null : accounts.length === 0 ? (
        <div id="codex-empty" class="state-card">
          尚未匯入任何 Codex 帳號，點選「匯入帳號」開始。
        </div>
      ) : (
        <div id="codex-card-grid" class="provider-grid">
          {accounts.map((a) => {
            const isSelected = selected.has(a.id);
            const label = a.email || a.account_id || a.id;
            return (
              <div
                key={a.id}
                class={`provider-card${a.enabled ? "" : " provider-card--disabled"}${isSelected ? " provider-card--selected" : ""}`}
              >
                <div class="provider-card-header">
                  <label class="provider-card-select" title="選中以批次操作">
                    <input
                      type="checkbox"
                      checked={isSelected}
                      onChange={() => toggleOne(a.id)}
                    />
                  </label>
                  <div class="provider-card-badges">
                    <span class="provider-type-label">
                      {a.plan_type || "codex"}
                    </span>
                  </div>
                  <div class="provider-card-actions">
                    <button
                      type="button"
                      class="btn btn-danger btn-sm"
                      onClick={() => handleDeleteOne(a)}
                    >
                      刪除
                    </button>
                  </div>
                </div>

                <div class="provider-card-host" title={label}>
                  {label}
                </div>

                <div class="provider-card-meta">
                  {!a.enabled && (
                    <span class="provider-card-state-tag">已停用</span>
                  )}
                  <span class="provider-card-counts">
                    <span>
                      上次更新{" "}
                      <strong>
                        {a.last_refresh_at
                          ? formatLocalDateTime(a.last_refresh_at)
                          : "—"}
                      </strong>
                    </span>
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}

// ── 測試結果 → Codex 帳號巡檢檢視 ────────────────────────────────────────────

export interface CodexResultsViewProps {
  accounts: CodexAccount[];
  loaded: boolean;
}

export function CodexResultsView({ accounts, loaded }: CodexResultsViewProps) {
  if (!loaded) return null;

  if (accounts.length === 0) {
    return (
      <div id="codex-results-empty" class="state-card">
        尚無 Codex 帳號巡檢紀錄，請先在「來源管理」匯入帳號。
      </div>
    );
  }

  return (
    <div id="codex-results-wrap" class="table-scroll">
      <table class="data-table codex-results-table">
        <thead>
          <tr>
            <th scope="col" class="codex-email-col">
              Email
            </th>
            <th scope="col" class="codex-usage-col">
              額度
            </th>
            <th scope="col" class="codex-reset-col">
              重設時間
            </th>
            <th scope="col" class="codex-updated-col">
              上次更新
            </th>
            <th scope="col" class="codex-detail-col">
              詳情
            </th>
          </tr>
        </thead>
        <tbody>
          {accounts.map((a) => {
            const bars = usageRows(a);
            const lastRun = a.last_run;
            const updatedTime =
              formatLocalDateTime(lastRun?.at) ||
              (a.usage?.fetchedAt
                ? formatLocalDateTime(a.usage.fetchedAt * 1000)
                : "") ||
              (a.updated_at ? formatLocalDateTime(a.updated_at) : "");
            const detail = formatCodexDetail(a);

            return (
              <tr key={a.id}>
                <td class="codex-email-col">
                  <span
                    class="codex-email-text"
                    title={a.email || a.account_id}
                  >
                    {a.email || a.account_id}
                  </span>
                </td>
                <td class="codex-usage-col">
                  {bars.length > 0 ? (
                    <div class="codex-usage-list">
                      {bars.map((b) => {
                        const barClass =
                          b.remain <= 15
                            ? "codex-usage-bar codex-usage-bar--low"
                            : b.remain <= 40
                              ? "codex-usage-bar codex-usage-bar--warn"
                              : "codex-usage-bar";
                        return (
                          <div key={b.key} class="codex-usage-row">
                            <span class="codex-usage-tag">{b.label}</span>
                            <progress
                              class={barClass}
                              max={100}
                              value={b.remain}
                            />
                            <span class="codex-usage-pct">{b.remain}%</span>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <span class="codex-muted-dash">—</span>
                  )}
                </td>
                <td class="codex-reset-col">
                  {bars.length > 0 ? (
                    <div class="codex-reset-list">
                      {bars.map((b) => (
                        <div key={b.key} class="codex-reset-row">
                          <span>{b.resetExact || "—"}</span>
                          {b.resetRel && (
                            <span class="codex-reset-rel">
                              (
                              <span class="codex-reset-num">
                                {b.resetRel.value}
                              </span>
                              {b.resetRel.unit})
                            </span>
                          )}
                        </div>
                      ))}
                    </div>
                  ) : (
                    <span class="codex-muted-dash">—</span>
                  )}
                </td>
                <td class="codex-updated-col">
                  <span class="codex-run-time">{updatedTime || "—"}</span>
                </td>
                <td class="codex-detail-col">
                  {!detail ? (
                    <span class="codex-muted-dash">—</span>
                  ) : (
                    <div class="codex-detail-line">
                      {detail.code && (
                        <span
                          class={`codex-detail-code ${
                            detail.tone === "fail"
                              ? "codex-status--fail"
                              : "codex-status--ok"
                          }`}
                        >
                          {detail.code}
                        </span>
                      )}
                      {detail.message && (
                        <span
                          class={`codex-result-msg${
                            detail.tone === "fail"
                              ? " codex-status--fail"
                              : detail.tone === "muted"
                                ? " codex-detail-msg--muted"
                                : ""
                          }`}
                          title={detail.copyValue || detail.message}
                        >
                          {detail.message}
                        </span>
                      )}
                      {detail.tone !== "muted" && detail.message && detail.copyValue && (
                        <CopyButton
                          value={detail.copyValue}
                          title="複製詳情"
                        />
                      )}
                    </div>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
