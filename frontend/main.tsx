import { render } from "preact";
import { useState, useEffect, useRef } from "preact/hooks";
import { api } from "./api";
import { ConfigTab } from "./components/ConfigTab";
import { ResultsTab } from "./components/ResultsTab";
import { DeadKeysTab } from "./components/DeadKeysTab";
import { ProxyTab } from "./components/ProxyTab";
import { LogsTab } from "./components/LogsTab";
import { CodexModeSwitch, type SourceMode } from "./components/CodexTab";
import { SettingsDialog } from "./components/SettingsDialog";
import { EditorDialog } from "./components/EditorDialog";
import { ScrollToTop } from "./components/ScrollToTop";
import { providerFingerprint, extractHost } from "../shared/utils";
import { showProxyToast, dismissProxyToast } from "./toast";
import type { AppSettings, ProviderConfig, DeadKeyRecord, ProxyLogRecord, CodexAccount } from "../shared/types";

export type TabKey = "config" | "results" | "deadkeys" | "proxy" | "logs";

export function App() {
  const [isSignedIn, setIsSignedIn] = useState<boolean>(() => {
    if (typeof window !== "undefined") {
      try {
        const url = new URL(window.location.href);
        if (url.searchParams.has("mock")) return true;
      } catch { }
    }
    if (typeof localStorage !== "undefined") {
      return localStorage.getItem("atk_signed_in") === "1";
    }
    return false;
  });
  const [authPassword, setAuthPassword] = useState("");
  const [authError, setAuthError] = useState<string | null>(null);
  const [isLoggingIn, setIsLoggingIn] = useState(false);

  const [theme, setTheme] = useState<"dark" | "light">(() => {
    if (typeof document !== "undefined") {
      return (document.documentElement.getAttribute("data-theme") as "dark" | "light") || "dark";
    }
    return "dark";
  });
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const [activeTab, setActiveTab] = useState<TabKey>("config");
  const [storageBackend, setStorageBackend] = useState<string>("d1");
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [deadKeys, setDeadKeys] = useState<DeadKeyRecord[]>([]);
  const [proxyProviders, setProxyProviders] = useState<any[]>([]);
  const [proxyEnabled, setProxyEnabled] = useState<boolean>(true);
  const [proxyMessage, setProxyMessage] = useState<string>("");
  const [proxyLogs, setProxyLogs] = useState<ProxyLogRecord[]>([]);
  const [logsTotal, setLogsTotal] = useState<number>(0);
  const [resultsData, setResultsData] = useState<any>(null);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isEditorOpen, setIsEditorOpen] = useState(false);
  const [editingProviderIndex, setEditingProviderIndex] = useState<number | null>(null);
  const [isRunning, setIsRunning] = useState(false);
  const [sourceMode, setSourceMode] = useState<SourceMode>("apikey");
  const [codexAccounts, setCodexAccounts] = useState<CodexAccount[]>([]);
  const [codexLoaded, setCodexLoaded] = useState(false);

  const reqSeqRef = useRef<number>(0);
  const codexSeqRef = useRef<number>(0);
  const proxyStateSeqRef = useRef<number | undefined>(undefined);
  const proxyPollInFlightRef = useRef<boolean>(false);
  const isKvMode = storageBackend === "kv";
  const isCodexMode = !isKvMode && sourceMode === "codex";

  const loadCodexAccounts = async () => {
    const seq = ++codexSeqRef.current;
    try {
      const res = await api.getCodexAccounts();
      if (seq !== codexSeqRef.current) return;
      if (res?.ok && Array.isArray(res.accounts)) {
        setCodexAccounts(res.accounts);
        setCodexLoaded(true);
      } else if (res?.error && res.error !== "Unauthorized") {
        showToast(res.error, { type: "fail" });
      }
    } catch { }
  };

  const isSwitchLockedTab =
    activeTab === "deadkeys" || activeTab === "proxy" || activeTab === "logs";
  const switchDisabled = isSwitchLockedTab;
  const switchDisplayMode: SourceMode | null = isSwitchLockedTab
    ? null
    : sourceMode;

  const handleSourceModeChange = (next: SourceMode) => {
    if (switchDisabled) return;
    setSourceMode(next);
    if (next === "codex" && !isKvMode && !codexLoaded) {
      loadCodexAccounts();
    }
  };

  const showToast = showProxyToast;
  const dismissToast = dismissProxyToast;


  const toggleTheme = () => {
    const next = theme === "dark" ? "light" : "dark";
    setTheme(next);
    if (typeof document !== "undefined") {
      document.documentElement.setAttribute("data-theme", next);
      try {
        localStorage.setItem("atk_theme", next);
      } catch { }
    }
  };

  const handleLogin = async () => {
    const pwd = authPassword.trim();
    if (!pwd) {
      setAuthError("請輸入密碼");
      return;
    }
    setAuthError(null);
    setIsLoggingIn(true);
    try {
      const res = await api.login(pwd);
      if (res?.ok) {
        setIsSignedIn(true);
        setAuthPassword("");
        try {
          localStorage.setItem("atk_signed_in", "1");
        } catch { }
        if (typeof document !== "undefined") {
          document.documentElement.classList.add("has-token");
        }
      } else {
        setAuthError(res?.error === "Unauthorized" ? "密碼錯誤" : res?.error || "認證失敗");
      }
    } catch (err: any) {
      setAuthError(err.message === "Unauthorized" ? "密碼錯誤" : `認證失敗：${err.message}`);
    } finally {
      setIsLoggingIn(false);
    }
  };

  const handleLogout = async () => {
    try {
      await api.logout();
    } catch { }
    setIsSignedIn(false);
    setSourceMode("apikey");
    setCodexAccounts([]);
    setCodexLoaded(false);
    try {
      localStorage.removeItem("atk_signed_in");
    } catch { }
    if (typeof document !== "undefined") {
      document.documentElement.classList.remove("has-token");
    }
  };

  const loadInitialData = async () => {
    try {
      const res = await api.getSettings();
      if (res?.ok && res.settings) {
        setSettings(res.settings);
        if (res.storage_backend) {
          setStorageBackend(res.storage_backend);
        }
        if (res.storage_backend !== "kv") {
          loadCodexAccounts();
        }
      } else if (res?.status === 401 || res?.error === "Unauthorized") {
        setIsSignedIn(false);
        try {
          localStorage.removeItem("atk_signed_in");
        } catch { }
      }
    } catch (e) {
      console.error("load settings error", e);
    }
  };

  useEffect(() => {
    if (isSignedIn) {
      loadInitialData();
    }
  }, [isSignedIn]);

  const loadTabData = async (tab: TabKey) => {
    const seq = ++reqSeqRef.current;
    if (tab === "results") {
      try {
        const [statusRes, curSettingsRes] = await Promise.all([
          api.getRunStatus(),
          settings ? Promise.resolve({ ok: true, settings }) : api.getSettings(),
        ]);
        if (seq !== reqSeqRef.current) return;
        setIsRunning(!!statusRes?.running);

        const curSettings = curSettingsRes?.settings || settings;
        if (curSettings?.providers?.length) {
          const bundles = await Promise.all(
            curSettings.providers.map(async (p: ProviderConfig) => {
              const fp = await providerFingerprint(p.provider_type, p.api_base);
              const rRes = await api.getResults(fp);
              return {
                provider: p,
                fp,
                host: p.alias || extractHost(p.api_base),
                resultData: rRes || { exists: false },
              };
            }),
          );
          if (seq === reqSeqRef.current) {
            setResultsData(bundles);
          }
        } else {
          if (seq === reqSeqRef.current) {
            setResultsData([]);
          }
        }
      } catch (e) {
        console.error("load results error", e);
      }
    } else if (tab === "deadkeys") {
      const res = await api.getDeadKeys();
      if (seq === reqSeqRef.current && res?.ok && Array.isArray(res.dead_keys)) {
        setDeadKeys(res.dead_keys);
      }
    } else if (tab === "proxy" && !isKvMode) {
      loadCodexAccounts();
      const res = await api.getProxyState();
      if (seq === reqSeqRef.current && res?.ok && Array.isArray(res.providers)) {
        setProxyProviders(res.providers);
        setProxyEnabled(res.proxy_enabled !== false);
        setProxyMessage(typeof res.proxy_message === "string" ? res.proxy_message : "");
        if (typeof res.state_seq === "number") {
          proxyStateSeqRef.current = res.state_seq;
        }
      }
    } else if (tab === "logs" && !isKvMode) {
      const res = await api.getProxyLogs();
      if (seq === reqSeqRef.current && res?.ok && Array.isArray(res.logs)) {
        setProxyLogs(res.logs);
        setLogsTotal(res.total || 0);
      }
    }
  };

  const handleTabChange = (tab: TabKey) => {
    setActiveTab(tab);
    setMobileMenuOpen(false);
    loadTabData(tab);
    const wrap =
      typeof document !== "undefined" && typeof document.querySelector === "function"
        ? document.querySelector(".workspace-wrap")
        : null;
    if (wrap) wrap.scrollTop = 0;
    if (typeof window !== "undefined" && typeof window.scrollTo === "function") {
      window.scrollTo(0, 0);
    }
  };

  useEffect(() => {
    const wrap =
      typeof document !== "undefined" && typeof document.querySelector === "function"
        ? document.querySelector(".workspace-wrap")
        : null;
    if (wrap) wrap.scrollTop = 0;
    if (typeof window !== "undefined" && typeof window.scrollTo === "function") {
      window.scrollTo(0, 0);
    }
  }, [activeTab]);

  const pollProxyState = async () => {
    if (isKvMode || proxyPollInFlightRef.current) return;
    proxyPollInFlightRef.current = true;
    try {
      const res = await api.getProxyState(proxyStateSeqRef.current);
      if (!res?.ok) return;
      if (typeof res.state_seq === "number") {
        proxyStateSeqRef.current = res.state_seq;
      }
      if (res.unchanged) return;
      if (Array.isArray(res.providers)) {
        setProxyProviders(res.providers);
        setProxyEnabled(res.proxy_enabled !== false);
        setProxyMessage(
          typeof res.proxy_message === "string" ? res.proxy_message : "",
        );
      }
      await loadCodexAccounts();
    } catch {
      // Transient polling errors are ignored; next tick retries
    } finally {
      proxyPollInFlightRef.current = false;
    }
  };

  const commitSettingsSave = async (next: AppSettings) => {
    const res = await api.saveSettings(next);
    if (res?.ok) {
      const updated = { ...next, version: res.version ?? next.version };
      setSettings(updated);
      return;
    }
    if (res?.status === 409) {
      await loadInitialData();
      throw new Error("設定已在其他分頁更新，已自動重新載入最新內容，請再操作一次");
    }
    throw new Error(res?.error || "儲存失敗");
  };

  const handleSaveSettings = async (patch: Partial<AppSettings>) => {
    if (!settings) return;
    await commitSettingsSave({ ...settings, ...patch });
  };

  const handleSaveProvider = async (p: ProviderConfig) => {
    if (!settings) return;
    const list = [...(settings.providers || [])];
    if (editingProviderIndex != null && editingProviderIndex >= 0) {
      list[editingProviderIndex] = p;
    } else {
      list.push(p);
    }
    await commitSettingsSave({ ...settings, providers: list });
  };

  const handleDeleteProvider = async (idx: number) => {
    if (!settings) return;
    const p = settings.providers[idx];
    if (!p) return;
    const host = extractHost(p.api_base);
    if (!confirm(`確定刪除 ${host} (${p.provider_type}) ？`)) return;
    const list = settings.providers.filter((_, i) => i !== idx);
    try {
      await commitSettingsSave({ ...settings, providers: list });
    } catch (err: any) {
      showToast(err?.message || "刪除失敗", { type: "fail" });
    }
  };

  const handleToggleDisabled = async (idx: number) => {
    if (!settings) return;
    const list = [...settings.providers];
    const item = list[idx];
    const isCurrentlyEnabled = item.enabled !== false;
    list[idx] = { ...item, enabled: !isCurrentlyEnabled };
    try {
      await commitSettingsSave({ ...settings, providers: list });
    } catch (err: any) {
      showToast(err?.message || "儲存失敗", { type: "fail" });
    }
  };

  const handleBulkToggle = async (indices: number[], enable: boolean) => {
    if (!settings || !indices.length) return;
    const indexSet = new Set(indices);
    const list = settings.providers.map((p, idx) => {
      if (indexSet.has(idx)) {
        return { ...p, enabled: enable };
      }
      return p;
    });
    try {
      await commitSettingsSave({ ...settings, providers: list });
    } catch (err: any) {
      showToast(err?.message || "儲存失敗", { type: "fail" });
    }
  };

  const providers = settings?.providers || [];

  if (!isSignedIn) {
    return (
      <div id="auth-overlay" class="auth-overlay active">
        <section class="auth-card">
          <div>
            <h1>
              <a
                href="https://github.com/Artin0123/key-dove"
                target="_blank"
                rel="noopener noreferrer"
              >
                KEY DOVE
              </a>
            </h1>
            <p class="muted">輸入管理密碼以繼續。</p>
          </div>
          <div class="auth-row">
            <input
              type="password"
              id="auth-input"
              class="input-text"
              placeholder="ADMIN_PASSWORD"
              autocomplete="current-password"
              value={authPassword}
              onInput={(e) => setAuthPassword((e.target as HTMLInputElement).value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") handleLogin();
              }}
            />
            <button
              id="auth-btn"
              class="btn btn-primary"
              type="button"
              disabled={isLoggingIn}
              onClick={handleLogin}
            >
              {isLoggingIn ? "登入中..." : "登入"}
            </button>
          </div>
          {authError && (
            <p id="auth-error" class="form-error" role="alert">
              {authError}
            </p>
          )}
        </section>
      </div>
    );
  }

  return (
    <>

      <header class="topbar">
        <div class="topbar-left">
          <h1>
            <a
              href="https://github.com/Artin0123/key-dove"
              target="_blank"
              rel="noopener noreferrer"
            >
              KEY DOVE
            </a>
          </h1>
        </div>
        <button
          id="mobile-menu-btn"
          class="mobile-menu-btn"
          type="button"
          aria-label="Menu"
          aria-expanded={mobileMenuOpen ? "true" : "false"}
          onClick={() => setMobileMenuOpen(!mobileMenuOpen)}
        >
          <svg
            viewBox="0 0 24 24"
            width="24"
            height="24"
            stroke="currentColor"
            stroke-width="2"
            fill="none"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <line x1="3" y1="12" x2="21" y2="12"></line>
            <line x1="3" y1="6" x2="21" y2="6"></line>
            <line x1="3" y1="18" x2="21" y2="18"></line>
          </svg>
        </button>
        <div
          id="topbar-menu-backdrop"
          class={`topbar-menu-backdrop hidden-desktop ${mobileMenuOpen ? "open" : ""}`}
          onClick={() => setMobileMenuOpen(false)}
        />
        <div id="topbar-menu" class={`topbar-menu ${mobileMenuOpen ? "open" : ""}`}>
          <div class="topbar-menu-header hidden-desktop">
            <span class="topbar-menu-title">選單</span>
            <button
              id="mobile-menu-close"
              class="btn-ghost btn-sm topbar-menu-close"
              type="button"
              onClick={() => setMobileMenuOpen(false)}
            >
              關閉
            </button>
          </div>
          <nav class="tabs">
            <button
              type="button"
              class={`tab-btn ${activeTab === "config" ? "active" : ""}`}
              data-tab="config"
              onClick={() => handleTabChange("config")}
            >
              來源管理
            </button>
            <button
              type="button"
              class={`tab-btn ${activeTab === "results" ? "active" : ""}`}
              data-tab="results"
              onClick={() => handleTabChange("results")}
            >
              測試結果
            </button>
            <button
              type="button"
              class={`tab-btn ${activeTab === "deadkeys" ? "active" : ""}`}
              data-tab="deadkeys"
              onClick={() => handleTabChange("deadkeys")}
            >
              失效金鑰
            </button>
            {!isKvMode && (
              <button
                type="button"
                class={`tab-btn ${activeTab === "proxy" ? "active" : ""}`}
                data-tab="proxy"
                onClick={() => handleTabChange("proxy")}
              >
                代理轉發
              </button>
            )}
            {!isKvMode && (
              <button
                type="button"
                class={`tab-btn ${activeTab === "logs" ? "active" : ""}`}
                data-tab="logs"
                onClick={() => handleTabChange("logs")}
              >
                請求紀錄
              </button>
            )}
          </nav>
          <div class="topbar-actions">
            {!isKvMode && (
              <CodexModeSwitch
                mode={switchDisplayMode}
                disabled={switchDisabled}
                onChange={handleSourceModeChange}
              />
            )}
            <button
              id="settings-btn"
              type="button"
              class="btn btn-secondary"
              onClick={() => setIsSettingsOpen(true)}
            >
              設定
            </button>
            <button
              id="logout-btn"
              class="btn btn-secondary"
              type="button"
              onClick={handleLogout}
            >
              登出
            </button>
            <button
              id="theme-toggle"
              class="theme-toggle"
              type="button"
              title="切換深淺色"
              aria-label="切換深淺色模式"
              onClick={toggleTheme}
            >
              {theme === "dark" ? "🌙" : "☀️"}
            </button>
          </div>
        </div>
      </header>

      <div class="workspace-wrap">
        <main class="workspace">
          {activeTab === "config" && (
            <ConfigTab
              providers={providers}
              onAdd={() => {
                setEditingProviderIndex(null);
                setIsEditorOpen(true);
              }}
              onEdit={(idx) => {
                setEditingProviderIndex(idx);
                setIsEditorOpen(true);
              }}
              onDelete={handleDeleteProvider}
              onToggleDisabled={handleToggleDisabled}
              onBulkEnable={(indices) => handleBulkToggle(indices, true)}
              onBulkDisable={(indices) => handleBulkToggle(indices, false)}
              isCodexMode={isCodexMode}
              codexAccounts={codexAccounts}
              codexLoaded={codexLoaded}
              codexTestModel={settings?.codex_test_model || "gpt-6-luna"}
              onSaveCodexTestModel={(model) =>
                handleSaveSettings({ codex_test_model: model })
              }
              onReloadCodex={loadCodexAccounts}
              onToast={showToast}
            />
          )}

          {activeTab === "results" && (
            <ResultsTab
              results={resultsData}
              isRunning={isRunning}
              isCodexMode={isCodexMode}
              codexAccounts={codexAccounts}
              codexLoaded={codexLoaded}
              onRunNow={() => {
                if (settings?.github_url) {
                  window.open(settings.github_url, "_blank");
                } else {
                  showToast("未設定 GitHub Actions URL，請至設定中設定", {
                    type: "fail",
                  });
                }
              }}
            />
          )}

          {activeTab === "deadkeys" && (
            <DeadKeysTab
              deadKeys={deadKeys}
              providers={settings?.providers || []}
            />
          )}

          {!isKvMode && activeTab === "proxy" && (
            <ProxyTab
              providers={proxyProviders}
              configuredProviders={providers}
              codexAccounts={codexAccounts}
              codexLocalPort={settings?.codex_local_port ?? 18787}
              onSaveCodexLocalPort={(port) =>
                handleSaveSettings({ codex_local_port: port })
              }
              isCodexMode={isCodexMode}
              proxyEnabled={proxyEnabled}
              proxyMessage={proxyMessage}
              onPollState={pollProxyState}
              onSaveTestModel={api.saveProxyTestModel}
              onToast={showToast}
              onDismissToast={dismissToast}
              onDisableCodexAccount={async (id) => {
                const res = await api.codexProxyDisable(id);
                if (res?.error && res.error !== "Unauthorized") {
                  showToast(res.error, { type: "fail" });
                } else {
                  await loadCodexAccounts();
                }
              }}
              onRecoverCodexAccount={async (id, all) => {
                const res = await api.codexProxyRecover(
                  all ? { all: true } : { id: id || "" },
                );
                if (res?.error && res.error !== "Unauthorized") {
                  showToast(res.error, { type: "fail" });
                } else {
                  await loadCodexAccounts();
                }
              }}
              onTestKey={async (fp, id, model, deferWrite, signal) => {
                const res = await api.testProxyKey(fp, id, model, deferWrite, signal);
                if (!deferWrite && !signal?.aborted) loadTabData("proxy");
                return res;
              }}
              onDisableKey={async (fp, id) => {
                await api.disableProxyKey(fp, id);
                loadTabData("proxy");
              }}
              onRecoverKey={async (fp, id, all) => {
                await api.recoverProxyKey(fp, id, all);
                loadTabData("proxy");
              }}
              onCommitTests={async (fp, results) => {
                const res = await api.commitProxyTests(fp, results);
                loadTabData("proxy");
                return res;
              }}
            />
          )}

          {!isKvMode && activeTab === "logs" && (
            <LogsTab
              logs={proxyLogs}
              total={logsTotal}
              providers={settings?.providers || []}
              hasEnabledCodex={codexAccounts.some((a) => a.enabled)}
              onRefresh={(params) =>
                api.getProxyLogs(params).then((r) => {
                  setProxyLogs(r.logs || []);
                  setLogsTotal(r.total || 0);
                })
              }
            />
          )}
        </main>
      </div>

      <SettingsDialog
        isOpen={isSettingsOpen}
        onClose={() => setIsSettingsOpen(false)}
        settings={settings}
        onSave={handleSaveSettings}
        isKvMode={isKvMode}
      />

      <EditorDialog
        isOpen={isEditorOpen}
        onClose={() => setIsEditorOpen(false)}
        provider={
          editingProviderIndex != null ? providers[editingProviderIndex] : null
        }
        onSave={handleSaveProvider}
      />

      <div id="proxy-toast-root" class="proxy-toast-stack" aria-live="polite" />
      <ScrollToTop />
    </>
  );
}

// Mount to #app (or #preact-root fallback)
if (typeof document !== "undefined") {
  const mountPoint = document.getElementById("app") || document.getElementById("preact-root");
  if (mountPoint) {
    render(<App />, mountPoint);
  }
}
