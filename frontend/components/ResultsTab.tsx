import { useState } from "preact/hooks";
import {
  maskKey,
  extractHost,
  truncate,
  compareStatusCodes,
} from "../../shared/utils";
import { CopyButton } from "./CopyButton";
import { SampleModal } from "./SampleModal";
import { CodexResultsView } from "./CodexTab";
import type { CodexAccount } from "../../shared/types";

export interface ResultsTabProps {
  bundles?: any[];
  results?: any;
  isRunning: boolean;
  onRunNow: () => void;
  onCopy?: (text: string) => void;
  isCodexMode?: boolean;
  codexAccounts?: CodexAccount[];
  codexLoaded?: boolean;
}

export function ResultsTab({
  bundles,
  results,
  isRunning,
  onRunNow,
  onCopy,
  isCodexMode = false,
  codexAccounts = [],
  codexLoaded = false,
}: ResultsTabProps) {
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({});
  const [openInvGroups, setOpenInvGroups] = useState<Record<string, boolean>>({});
  const [sampleData, setSampleData] = useState<{ model: string; sample: any } | null>(null);

  // Normalize input data
  let providerBundles: any[] = [];
  if (Array.isArray(bundles)) {
    providerBundles = bundles;
  } else if (Array.isArray(results)) {
    providerBundles = results;
  } else if (results && typeof results === "object") {
    const r = results.results || results;
    providerBundles = [
      {
        provider: {
          provider_type: r.provider_type || "openai",
          api_base: r.api_base || "",
        },
        fp: "default",
        host: extractHost(r.api_base || "OpenAI"),
        resultData: { exists: true, results: r },
      },
    ];
  }

  const toggleGroup = (key: string) => {
    setOpenGroups((prev) => ({
      ...prev,
      [key]: prev[key] === undefined ? false : !prev[key],
    }));
  };

  const toggleInvGroup = (key: string) => {
    setOpenInvGroups((prev) => ({
      ...prev,
      [key]: !prev[key],
    }));
  };

  const withResults = providerBundles.filter(
    (b) => b.resultData?.exists && b.resultData?.results,
  );

  return (
    <section class="tab-panel active" id="tab-results">
      <div class="panel-head">
        <div>
          <div class="results-title-row">
            <h2>测试结果</h2>
            {!isCodexMode && isRunning && (
              <span id="results-running-badge" class="running-status">
                ⏳ 执行中
              </span>
            )}
          </div>
          <p class="muted">
            {isCodexMode
              ? "查看 Codex 账号最新巡检额度与状态。"
              : "查看最新排程执行或手动执行的完整测试报表。"}
          </p>
        </div>
        <div class="panel-head-actions">
          <button
            id="run-now-btn"
            type="button"
            class="btn btn-primary"
            onClick={onRunNow}
          >
            立即执行 / 查看记录<span class="btn-ext" aria-hidden="true">↗</span>
          </button>
        </div>
      </div>

      {isCodexMode ? (
        <CodexResultsView accounts={codexAccounts} loaded={codexLoaded} />
      ) : withResults.length === 0 ? (
        <div id="results-empty" class="state-card">
          {isRunning
            ? "测试正在进行中，尚无历史结果。"
            : "尚无测试结果，请先执行一次测试。"}
        </div>
      ) : (
        <div id="results-body">
          {withResults.map((bundle, bIdx) => {
            const { provider, host, resultData } = bundle;
            const r = resultData.results;
            const groupKey = bundle.fp || String(bIdx);
            const isGroupOpen = openGroups[groupKey] !== false; // default open

            const validKeys = r.valid_keys || [];
            const invalidGroups = Array.isArray(r.invalid_groups)
              ? [...r.invalid_groups].sort((a: any, b: any) => {
                  const cmp = compareStatusCodes(a?.error_code, b?.error_code);
                  if (cmp !== 0) return cmp;
                  return String(a?.error_reason || "").localeCompare(
                    String(b?.error_reason || ""),
                  );
                })
              : [];
            const provenModels = r.proven_working_models || [];
            const failedModels = r.failed_models || [];
            const modelPerf = r.model_performance || {};
            const perfModels = Object.keys(modelPerf).sort();

            const uploadedAt = r.uploaded_at
              ? new Date(r.uploaded_at).toLocaleString("zh-TW", {
                  hour12: false,
                })
              : "";

            return (
              <div
                key={groupKey}
                class={`result-group ${isGroupOpen ? "open" : ""}`}
              >
                <div
                  class="result-group-header"
                  tabIndex={0}
                  role="button"
                  aria-expanded={isGroupOpen}
                  onClick={() => toggleGroup(groupKey)}
                >
                  <div class="rgh-main">
                    <div class="rgh-top">
                      <div class="rgh-host" title={provider.api_base}>
                        {host || provider.alias || extractHost(provider.api_base)}
                      </div>
                      <span class="rgh-arrow">▼</span>
                    </div>
                    <div class="rgh-meta">
                      <span class="rgh-type">{provider.provider_type}</span>
                      {uploadedAt && (
                        <span class="rgh-time muted">上次更新：{uploadedAt}</span>
                      )}
                    </div>
                  </div>
                </div>

                <div class="result-group-body">
                  {/* API Keys Section */}
                  <div class="result-section">
                    <div class="section-title">API Keys</div>
                    {validKeys.length > 0 && (
                      <div
                        class={`inv-group ${openInvGroups[`${groupKey}-2xx`] ? "open" : ""}`}
                      >
                        <div
                          class="inv-group-header"
                          tabIndex={0}
                          role="button"
                          onClick={() => toggleInvGroup(`${groupKey}-2xx`)}
                        >
                          <span class="group-count count-ok">
                            {validKeys.length}
                          </span>
                          <span class="inv-group-sep" aria-hidden="true" />
                          <span class="inv-group-code">2XX</span>
                          <span class="inv-group-sep" aria-hidden="true" />
                          <span class="inv-group-title">有效 KEY</span>
                          <span class="inv-group-toggle">▼</span>
                        </div>
                        <div class="inv-group-body">
                          {validKeys.map((k: string, kIdx: number) => (
                            <div key={kIdx} class="inv-key-item">
                              <span class="inv-key-mono">{maskKey(k)}</span>
                              <CopyButton
                                value={k}
                                title="复制 KEY"
                              />
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {invalidGroups.map((grp: any, gIdx: number) => {
                      const gKeys = Array.isArray(grp.api_keys)
                        ? grp.api_keys
                        : [];
                      const invKey = `${groupKey}-inv-${gIdx}`;
                      const isInvOpen = !!openInvGroups[invKey];
                      const reason = grp.error_reason || "未知原因";
                      const errorCode = grp.error_code ?? null;
                      const copyVal =
                        (grp.error_detail &&
                          (grp.error_detail.message || grp.error_detail.raw)) ||
                        reason;

                      return (
                        <div
                          key={gIdx}
                          class={`inv-group ${isInvOpen ? "open" : ""}`}
                        >
                          <div
                            class="inv-group-header"
                            tabIndex={0}
                            role="button"
                            onClick={() => toggleInvGroup(invKey)}
                          >
                            <span class="group-count count-fail">
                              {gKeys.length}
                            </span>
                            <span class="inv-group-sep" aria-hidden="true" />
                            <span class="inv-group-code">
                              {errorCode != null ? errorCode : "-"}
                            </span>
                            <span class="inv-group-sep" aria-hidden="true" />
                            <span class="inv-group-title" title={reason}>
                              {truncate(reason)}
                            </span>
                            <CopyButton
                              value={copyVal}
                              title="复制错误讯息"
                            />
                            <span class="inv-group-toggle">▼</span>
                          </div>
                          <div class="inv-group-body">
                            {gKeys.map((k: string, kIdx: number) => (
                              <div key={kIdx} class="inv-key-item">
                                <span class="inv-key-mono">{maskKey(k)}</span>
                                <CopyButton
                                  value={k}
                                  title="复制 KEY"
                                />
                              </div>
                            ))}
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {/* Models Section */}
                  <div class="result-section">
                    <div class="section-title">模型</div>
                    {provenModels.length > 0 && (
                      <div
                        class={`inv-group ${openInvGroups[`${groupKey}-models-ok`] ? "open" : ""}`}
                      >
                        <div
                          class="inv-group-header"
                          tabIndex={0}
                          role="button"
                          onClick={() => toggleInvGroup(`${groupKey}-models-ok`)}
                        >
                          <span class="group-count count-ok">
                            {provenModels.length}
                          </span>
                          <span class="inv-group-sep" aria-hidden="true" />
                          <span class="inv-group-title">有效</span>
                          <span class="inv-group-toggle">▼</span>
                        </div>
                        <div class="inv-group-body">
                          {provenModels.map((m: string, mIdx: number) => (
                            <div key={mIdx} class="inv-key-item">
                              <span class="inv-key-mono">{m}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {failedModels.length > 0 && (
                      <div
                        class={`inv-group ${openInvGroups[`${groupKey}-models-fail`] ? "open" : ""}`}
                      >
                        <div
                          class="inv-group-header"
                          tabIndex={0}
                          role="button"
                          onClick={() => toggleInvGroup(`${groupKey}-models-fail`)}
                        >
                          <span class="group-count count-fail">
                            {failedModels.length}
                          </span>
                          <span class="inv-group-sep" aria-hidden="true" />
                          <span class="inv-group-title">失效</span>
                          <span class="inv-group-toggle">▼</span>
                        </div>
                        <div class="inv-group-body">
                          {failedModels.map((m: string, mIdx: number) => (
                            <div key={mIdx} class="inv-key-item">
                              <span class="inv-key-mono">{m}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Performance Section */}
                  {perfModels.length > 0 && (
                    <div class="result-section">
                      <div class="section-title">模型性能</div>
                      <div class="table-scroll">
                        <table class="data-table">
                          <thead>
                            <tr>
                              <th>模型</th>
                              <th>成功数</th>
                              <th>avg 总耗时</th>
                              <th>超时率</th>
                              <th>有思考</th>
                              <th>答案验证</th>
                              <th>Sample</th>
                            </tr>
                          </thead>
                          <tbody>
                            {perfModels.map((model) => {
                              const p = modelPerf[model];
                              const total =
                                p.avg_total != null ? `${p.avg_total}s` : "-";
                              const toRate =
                                p.timeout_rate != null
                                  ? `${(p.timeout_rate * 100).toFixed(1)}%`
                                  : "-";
                              const thinkRatio =
                                p.has_thinking_ratio != null
                                  ? `${(p.has_thinking_ratio * 100).toFixed(0)}%`
                                  : "-";
                              const hasSample =
                                p.sample &&
                                (p.sample.content ||
                                  p.sample.thinking ||
                                  p.sample.has_thinking);

                              return (
                                <tr key={model}>
                                  <td>
                                    <code>{model}</code>
                                  </td>
                                  <td class="tabular-nums">{p.sample_count ?? 0}</td>
                                  <td class="na tabular-nums">{total}</td>
                                  <td
                                    class={`${p.timeout_rate > 0.3 ? "fail" : "na"} tabular-nums`}
                                  >
                                    {toRate}
                                  </td>
                                  <td class="na tabular-nums">{thinkRatio}</td>
                                  <td>
                                    {p.answer_verified === true ? (
                                      <span
                                        class="ok"
                                        title="至少一次成功回应中包含 323"
                                      >
                                        ✓
                                      </span>
                                    ) : p.answer_verified === false ? (
                                      <span
                                        class="na"
                                        title="未包含预期答案"
                                      >
                                        ✗
                                      </span>
                                    ) : (
                                      <span class="na">-</span>
                                    )}
                                  </td>
                                  <td>
                                    {hasSample ? (
                                      <button
                                        type="button"
                                        class="btn btn-ghost btn-xs"
                                        onClick={() =>
                                          setSampleData({
                                            model,
                                            sample: p.sample,
                                          })
                                        }
                                      >
                                        查看
                                      </button>
                                    ) : (
                                      <span class="na">-</span>
                                    )}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      <SampleModal
        isOpen={sampleData !== null}
        onClose={() => setSampleData(null)}
        model={sampleData?.model || ""}
        sample={sampleData?.sample}
      />
    </section>
  );
}
