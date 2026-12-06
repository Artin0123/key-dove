import { useState } from "preact/hooks";
import { splitKeyLines, splitModels, extractHost } from "../../shared/utils";
import { CodexSourcesView } from "./CodexTab";
import type { showProxyToast } from "../toast";
import type { CodexAccount, ProviderConfig } from "../../shared/types";

export interface ConfigTabProps {
  providers: ProviderConfig[];
  onAdd: () => void;
  onEdit: (index: number) => void;
  onDelete: (index: number) => void;
  onToggleDisabled: (index: number) => void;
  onBulkEnable?: (indices: number[]) => void;
  onBulkDisable?: (indices: number[]) => void;
  isCodexMode?: boolean;
  codexAccounts?: CodexAccount[];
  codexLoaded?: boolean;
  codexTestModel?: string;
  onSaveCodexTestModel?: (model: string) => Promise<any>;
  onReloadCodex?: () => Promise<void> | void;
  onToast?: typeof showProxyToast;
}

export function ConfigTab({
  providers,
  onAdd,
  onEdit,
  onDelete,
  onBulkEnable,
  onBulkDisable,
  isCodexMode = false,
  codexAccounts = [],
  codexLoaded = false,
  codexTestModel,
  onSaveCodexTestModel,
  onReloadCodex = () => {},
  onToast,
}: ConfigTabProps) {
  const [selectedIndices, setSelectedIndices] = useState<Set<number>>(new Set());

  const toggleSelect = (index: number) => {
    const next = new Set(selectedIndices);
    if (next.has(index)) next.delete(index);
    else next.add(index);
    setSelectedIndices(next);
  };

  const handleBulkEnable = () => {
    if (onBulkEnable && selectedIndices.size > 0) {
      onBulkEnable(Array.from(selectedIndices));
      setSelectedIndices(new Set());
    }
  };

  const handleBulkDisable = () => {
    if (onBulkDisable && selectedIndices.size > 0) {
      onBulkDisable(Array.from(selectedIndices));
      setSelectedIndices(new Set());
    }
  };

  const hasSelected = selectedIndices.size > 0;

  return (
    <section class="tab-panel active" id="tab-config">
      {isCodexMode ? (
        <CodexSourcesView
          accounts={codexAccounts}
          loaded={codexLoaded}
          testModel={codexTestModel}
          onSaveTestModel={onSaveCodexTestModel}
          onReload={onReloadCodex}
          onToast={onToast}
        />
      ) : (
        <>
          <div class="panel-head">
            <div>
              <h2>来源管理</h2>
              <p class="muted">管理各供应商的 API Keys 和 Models。</p>
            </div>
            <div class="panel-head-actions">
              <button
                id="bulk-enable-btn"
                type="button"
                class="btn btn-secondary"
                disabled={!hasSelected}
                onClick={handleBulkEnable}
              >
                启用选中
              </button>
              <button
                id="bulk-disable-btn"
                type="button"
                class="btn btn-ghost"
                disabled={!hasSelected}
                onClick={handleBulkDisable}
              >
                停用选中
              </button>
              <button
                id="add-provider-btn"
                type="button"
                class="btn btn-primary"
                onClick={onAdd}
              >
                新增来源
              </button>
            </div>
          </div>

          {providers.length === 0 ? (
            <div id="provider-empty" class="state-card">
              尚未添加任何来源，点击「新增来源」开始。
            </div>
          ) : (
            <div id="provider-grid" class="provider-grid">
              {providers.map((p, idx) => {
                const keys = splitKeyLines(p.keys);
                const models = splitModels(p.models);
                const isEnabled = p.enabled !== false;
                const isSelected = selectedIndices.has(idx);
                const host = extractHost(p.api_base);
                const alias = (p.alias || "").trim();

                return (
                  <div
                    key={idx}
                    class={`provider-card${isEnabled ? "" : " provider-card--disabled"}${isSelected ? " provider-card--selected" : ""}`}
                    data-card={idx}
                  >
                    <div class="provider-card-header">
                      <label class="provider-card-select" title="选中以批量操作">
                        <input
                          type="checkbox"
                          data-select={idx}
                          checked={isSelected}
                          onChange={() => toggleSelect(idx)}
                        />
                      </label>
                      <div class="provider-card-badges">
                        <span class="provider-type-label">{p.provider_type}</span>
                      </div>
                      <div class="provider-card-actions">
                        <button
                          type="button"
                          class="btn btn-secondary btn-sm"
                          data-edit={idx}
                          onClick={() => onEdit(idx)}
                        >
                          编辑
                        </button>
                        <button
                          type="button"
                          class="btn btn-danger btn-sm"
                          data-delete={idx}
                          onClick={() => onDelete(idx)}
                        >
                          删除
                        </button>
                      </div>
                    </div>

                    <div class="provider-card-host" title={p.api_base}>
                      {alias || host}
                    </div>

                    <div class="provider-card-meta">
                      {!isEnabled && <span class="provider-card-state-tag">已停用</span>}
                      <span class="provider-card-counts">
                        <span>
                          <strong>{keys.length}</strong> 个 Key
                        </span>
                        <span>
                          <strong>{models.length}</strong> 个模型
                        </span>
                        {p.max_concurrency != null && (
                          <span>
                            并发: <strong>{p.max_concurrency}</strong>
                          </span>
                        )}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}
    </section>
  );
}
