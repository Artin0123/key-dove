import { useEffect, useRef, useState } from "preact/hooks";
import { api } from "../api";
import { Dialog } from "./Dialog";
import { CustomSelect } from "./CustomSelect";
import { showProxyToast } from "../toast";
import { truncate } from "../../shared/utils";
import type {
  CodexAccount,
  CodexConfig,
  CodexUsageSnapshot,
  CodexUsageWindow,
} from "../../shared/types";

export interface CodexTabProps {
  onToast?: typeof showProxyToast;
}

const STATUS_TEXT: Record<string, string> = {
  sent: "已送 hi",
  skipped: "略过",
  failed: "失败",
  refreshed: "已查询",
};

function findWindow(usage: CodexUsageSnapshot | null, name: string): CodexUsageWindow | null {
  if (!usage || !Array.isArray(usage.windows)) return null;
  return (
    usage.windows.find((w) => w.name === name) ||
    usage.windows.find((w) => w.name.endsWith(`.${name}`)) ||
    null
  );
}

function remainingPercent(w: CodexUsageWindow | null): string | null {
  if (!w || typeof w.usedPercent !== "number") return null;
  return `${Math.round((100 - w.usedPercent) * 10) / 10}%`;
}

function formatLocalDateTime(iso: string | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (v: number) => String(v).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function resetLabel(w: CodexUsageWindow | null): string {
  if (!w) return "";
  if (w.resetAt) {
    const d = new Date(w.resetAt * 1000);
    if (!Number.isNaN(d.getTime())) {
      const pad = (v: number) => String(v).padStart(2, "0");
      return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }
  }
  return "";
}

function usageCellText(a: CodexAccount): string {
  if (a.usage_error && !a.usage) return "额度查询失败";
  if (!a.usage || !a.usage.windows?.length) return "";
  const lines: string[] = [];
  for (const name of ["primary", "secondary"]) {
    const w = findWindow(a.usage, name);
    const left = remainingPercent(w);
    if (left === null) continue;
    const reset = resetLabel(w);
    lines.push(`${name} 剩 ${left}${reset ? ` · 重置 ${reset}` : ""}`);
  }
  return lines.join("；");
}

export function CodexTab({ onToast = showProxyToast }: CodexTabProps) {
  const [accounts, setAccounts] = useState<CodexAccount[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [isConfigOpen, setIsConfigOpen] = useState(false);
  const [configDraft, setConfigDraft] = useState<CodexConfig>({
    repo_url: "",
    manual_mode: "usage",
    discord_webhook_url: "",
  });
  const fileInputRef = useRef<HTMLInputElement>(null);
  const seqRef = useRef(0);

  const load = async () => {
    const seq = ++seqRef.current;
    const res = await api.getCodexAccounts();
    if (seq !== seqRef.current) return;
    if (res?.ok && Array.isArray(res.accounts)) {
      setAccounts(res.accounts);
    } else if (res?.error && res.error !== "Unauthorized") {
      onToast(res.error, { type: "fail" });
    }
  };

  useEffect(() => {
    load();
  }, []);

  useEffect(() => {
    if (!isConfigOpen) return;
    let cancelled = false;
    api.getCodexConfig().then((res) => {
      if (!cancelled && res?.ok && res.config) setConfigDraft(res.config);
    });
    return () => {
      cancelled = true;
    };
  }, [isConfigOpen]);

  const selectedIds = [...selected];
  const hasSelected = selectedIds.length > 0;
  const allSelected = accounts.length > 0 && accounts.every((a) => selected.has(a.id));

  const toggleAll = () => {
    setSelected(allSelected ? new Set() : new Set(accounts.map((a) => a.id)));
  };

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
          onToast(`已导入 ${res.imported} 个，失败 ${res.errors.length} 个：${res.errors[0].error}`, { type: "fail" });
        } else {
          onToast(`已导入 ${res.imported} 个 Codex 帐号`, { type: "ok" });
        }
        setSelected(new Set());
        load();
      } else {
        onToast(res?.error || "导入失败", { type: "fail" });
      }
    } catch (err: any) {
      onToast(`导入失败：${err?.message || "无效的 JSON"}`, { type: "fail" });
    }
  };

  const handleExport = async () => {
    const res = await api.codexExport(selectedIds);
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
      onToast(`导出失败：${err?.message || err}`, { type: "fail" });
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
        load();
      } else {
        onToast(res?.error || "操作失败", { type: "fail" });
      }
    } catch (err: any) {
      onToast(err?.message || "操作失败", { type: "fail" });
    }
  };

  const handleDelete = () => {
    const count = selectedIds.length;
    if (!count) return;
    if (!confirm(`确定删除选中的 ${count} 个 Codex 帐号？`)) return;
    handleBatch(() => api.codexDeleteAccounts(selectedIds), `已删除 ${count} 个帐号`);
  };

  const handleSaveConfig = async () => {
    const res = await api.saveCodexConfig(configDraft);
    if (res?.ok) {
      onToast("Codex 设定已保存", { type: "ok" });
      setIsConfigOpen(false);
    } else {
      onToast(res?.error || "保存失败", { type: "fail" });
    }
  };

  return (
    <section class="tab-panel active" id="tab-codex">
      <div class="panel-head">
        <div>
          <h2>Codex 帐号</h2>
          <p class="muted">
            管理 ChatGPT / Codex 帐号凭证、每日巡检额度与代理停用状态。
          </p>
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
            id="codex-import-btn"
            type="button"
            class="btn btn-secondary"
            onClick={() => fileInputRef.current?.click()}
          >
            导入 CPA JSON
          </button>
          <button
            id="codex-export-btn"
            type="button"
            class="btn btn-secondary"
            disabled={!hasSelected}
            onClick={handleExport}
          >
            导出已选
          </button>
          <button
            id="codex-config-btn"
            type="button"
            class="btn btn-secondary"
            onClick={() => setIsConfigOpen(true)}
          >
            设定
          </button>
          <button
            id="codex-enable-btn"
            type="button"
            class="btn btn-secondary"
            disabled={!hasSelected}
            onClick={() =>
              handleBatch(
                () => api.codexSetEnabled(selectedIds, { enabled: true }),
                "已启用选中帐号",
              )
            }
          >
            启用选中
          </button>
          <button
            id="codex-disable-btn"
            type="button"
            class="btn btn-ghost"
            disabled={!hasSelected}
            onClick={() =>
              handleBatch(
                () => api.codexSetEnabled(selectedIds, { enabled: false }),
                "已停用选中帐号",
              )
            }
          >
            停用选中
          </button>
          <button
            id="codex-recover-btn"
            type="button"
            class="btn btn-secondary"
            disabled={!hasSelected}
            onClick={() =>
              handleBatch(
                () => api.codexSetEnabled(selectedIds, { disabled: false }),
                "已恢复选中帐号的代理状态",
              )
            }
          >
            恢复选中
          </button>
          <button
            id="codex-delete-btn"
            type="button"
            class="btn btn-danger"
            disabled={!hasSelected}
            onClick={handleDelete}
          >
            删除选中
          </button>
        </div>
      </div>

      {accounts.length === 0 ? (
        <div id="codex-empty" class="state-card">
          尚未导入任何 Codex 帐号，点击「导入 CPA JSON」开始。
        </div>
      ) : (
        <div id="codex-table-wrap" class="table-scroll">
          <table class="data-table codex-table">
            <thead>
              <tr>
                <th scope="col">
                  <input
                    type="checkbox"
                    checked={allSelected}
                    onChange={toggleAll}
                    aria-label="全选"
                  />
                </th>
                <th scope="col">Email</th>
                <th scope="col">启用状态</th>
                <th scope="col">代理状态</th>
                <th scope="col">额度</th>
                <th scope="col">上次巡检结果</th>
              </tr>
            </thead>
            <tbody>
              {accounts.map((a) => {
                const usageText = usageCellText(a);
                const lastRun = a.last_run;
                const lastRunTime = formatLocalDateTime(lastRun?.at);
                return (
                  <tr key={a.id}>
                    <td>
                      <input
                        type="checkbox"
                        checked={selected.has(a.id)}
                        onChange={() => toggleOne(a.id)}
                        aria-label={`选中 ${a.email || a.account_id}`}
                      />
                    </td>
                    <td>
                      <span title={a.email || a.account_id}>
                        {a.email || a.account_id}
                        {a.plan_type && (
                          <span class="provider-type-label">{a.plan_type}</span>
                        )}
                      </span>
                    </td>
                    <td>{a.enabled ? "启用" : "停用"}</td>
                    <td>
                      {a.disabled ? (
                        <>
                          <span class="provider-card-state-tag">已停用</span>
                          <button
                            type="button"
                            class="btn btn-secondary btn-sm"
                            onClick={() =>
                              handleBatch(
                                () => api.codexSetEnabled([a.id], { disabled: false }),
                                `已恢复 ${a.email || a.account_id}`,
                              )
                            }
                          >
                            恢复
                          </button>
                        </>
                      ) : (
                        "正常"
                      )}
                    </td>
                    <td>
                      {usageText ? (
                        <span title={usageText}>{usageText}</span>
                      ) : a.usage_error ? (
                        <span title={a.usage_error}>查询失败</span>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td>
                      <span
                        title={
                          (lastRun?.reason || "") +
                          (lastRun?.upstream_error ? `\n${lastRun.upstream_error}` : "") +
                          (a.usage_error ? `\n${a.usage_error}` : "")
                        }
                      >
                        {lastRun
                          ? `${lastRunTime} ${STATUS_TEXT[lastRun.status] || lastRun.status}${lastRun.reason ? ` · ${truncate(lastRun.reason, 60)}` : ""}`
                          : a.usage_error
                            ? truncate(a.usage_error, 60)
                            : "—"}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <Dialog
        id="codex-config-dialog"
        isOpen={isConfigOpen}
        onClose={() => setIsConfigOpen(false)}
        title="Codex 设定"
        footer={
          <>
            <button
              type="button"
              class="btn btn-ghost"
              onClick={() => setIsConfigOpen(false)}
            >
              关闭
            </button>
            <button
              type="button"
              class="btn btn-primary"
              onClick={handleSaveConfig}
            >
              保存
            </button>
          </>
        }
      >
        <label class="field">
          <span class="field-label">Repo 网址</span>
          <input
            type="url"
            class="input-text"
            placeholder="https://github.com/<user>/<repo>"
            value={configDraft.repo_url}
            onInput={(e) =>
              setConfigDraft({
                ...configDraft,
                repo_url: (e.target as HTMLInputElement).value,
              })
            }
          />
        </label>
        <label class="field">
          <span class="field-label">手动执行模式</span>
          <CustomSelect
            id="codex-manual-mode"
            value={configDraft.manual_mode}
            options={[
              { value: "usage", label: "仅查额度" },
              { value: "hi", label: "查额度＋送 hi" },
            ]}
            onChange={(v) =>
              setConfigDraft({
                ...configDraft,
                manual_mode: v === "hi" ? "hi" : "usage",
              })
            }
          />
        </label>
        <label class="field">
          <span class="field-label">Discord Webhook</span>
          <input
            type="url"
            class="input-text"
            placeholder="https://discord.com/api/webhooks/..."
            value={configDraft.discord_webhook_url}
            onInput={(e) =>
              setConfigDraft({
                ...configDraft,
                discord_webhook_url: (e.target as HTMLInputElement).value,
              })
            }
          />
        </label>
      </Dialog>
    </section>
  );
}
