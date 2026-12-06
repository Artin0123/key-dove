import { useState, useEffect } from "preact/hooks";
import { api } from "../api";
import { Dialog } from "./Dialog";
import { CustomSelect } from "./CustomSelect";
import { Tooltip } from "./Tooltip";
import { CopyButton } from "./CopyButton";
import { EYE_SVG, EYE_OFF_SVG } from "./Icons";
import type { AppSettings } from "../../shared/types";

export interface SettingsDialogProps {
  isOpen: boolean;
  onClose: () => void;
  settings: AppSettings | null;
  onSave: (patch: Partial<AppSettings>) => Promise<any>;
  isKvMode?: boolean;
}

export function SettingsDialog({
  isOpen,
  onClose,
  settings,
  onSave,
  isKvMode = false,
}: SettingsDialogProps) {
  const [discordUrl, setDiscordUrl] = useState("");
  const [githubUrl, setGithubUrl] = useState("");
  const [proxyPassword, setProxyPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [failThreshold, setFailThreshold] = useState("3");
  const [maxRetries, setMaxRetries] = useState("3");
  const [codexManualMode, setCodexManualMode] = useState<"usage" | "hi">("usage");
  const [isTestingDiscord, setIsTestingDiscord] = useState(false);
  const [discordBtnText, setDiscordBtnText] = useState("测试");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (settings) {
      setDiscordUrl(settings.discord_webhook_url || "");
      setGithubUrl(settings.github_url || "");
      setProxyPassword(settings.proxy_password || "");
      setFailThreshold(String(settings.proxy_fail_threshold ?? 3));
      setMaxRetries(String(settings.proxy_max_retries ?? 3));
    }
    setError(null);
    setDiscordBtnText("测试");
    if (!isOpen || isKvMode) return;
    let cancelled = false;
    api.getCodexConfig().then((res) => {
      if (!cancelled && res?.ok && res.config) {
        setCodexManualMode(res.config.manual_mode === "hi" ? "hi" : "usage");
      }
    }).catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [settings, isOpen, isKvMode]);

  const handleTestDiscord = async () => {
    const url = discordUrl.trim();
    if (!url) {
      setError("请先输入 Discord Webhook URL");
      return;
    }
    setError(null);
    setIsTestingDiscord(true);
    setDiscordBtnText("发送中...");
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          content:
            "🔔 **KEY HUB**：这是一条测试通知。如果您看到此消息，表示 Webhook 已成功连线！",
        }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setDiscordBtnText("发送成功！");
      setTimeout(() => {
        setDiscordBtnText("测试");
        setIsTestingDiscord(false);
      }, 2000);
    } catch (err: any) {
      setError(`发送失败: ${err?.message || "网络错误"}`);
      setDiscordBtnText("测试");
      setIsTestingDiscord(false);
    }
  };

  const handleSave = async () => {
    setError(null);
    const patch: Partial<AppSettings> = {
      discord_webhook_url: discordUrl.trim(),
      github_url: githubUrl.trim(),
    };

    if (!isKvMode) {
      const thresholdNum = parseInt(failThreshold.trim(), 10);
      const retriesNum = parseInt(maxRetries.trim(), 10);

      if (Number.isNaN(thresholdNum) || thresholdNum < 1 || thresholdNum > 20) {
        setError("失败禁用门槛必须介于 1 到 20 之间");
        return;
      }
      if (Number.isNaN(retriesNum) || retriesNum < 0 || retriesNum > 10) {
        setError("最多重试次数必须介于 0 到 10 之间");
        return;
      }

      patch.proxy_password = proxyPassword.trim();
      patch.proxy_fail_threshold = thresholdNum;
      patch.proxy_max_retries = retriesNum;
    }

    try {
      await onSave(patch);
      if (!isKvMode) {
        const codexRes = await api.saveCodexConfig({
          manual_mode: codexManualMode,
        });
        if (codexRes && codexRes.error && codexRes.error !== "Unauthorized") {
          setError(codexRes.error);
          return;
        }
      }
      onClose();
    } catch (err: any) {
      setError(err?.message || "保存失败");
    }
  };

  return (
    <Dialog
      id="settings-dialog"
      isOpen={isOpen}
      onClose={onClose}
      title="应用设定"
      footer={
        <div class="modal-footer-stack">
          <div class="modal-footer-row">
            {error && (
              <span id="settings-error" class="form-error modal-footer-error" role="alert">
                {error}
              </span>
            )}
            <div class="modal-footer-actions">
              <button
                id="settings-save-btn"
                type="button"
                class="btn btn-primary"
                onClick={handleSave}
              >
                储存
              </button>
              <button
                id="settings-cancel-btn"
                type="button"
                class="btn btn-ghost"
                onClick={onClose}
              >
                取消
              </button>
            </div>
          </div>
        </div>
      }
    >
      <label class="field">
        <span class="field-label">Discord Webhook URL</span>
        <div class="field-row">
          <input
            type="url"
            id="set-discord-webhook"
            class="input-text input-mono"
            placeholder="https://discord.com/api/webhooks/..."
            value={discordUrl}
            onInput={(e) =>
              setDiscordUrl((e.target as HTMLInputElement).value)
            }
          />
          <button
            id="test-discord-btn"
            type="button"
            class="btn btn-secondary no-shrink"
            disabled={isTestingDiscord || !discordUrl.trim()}
            onClick={handleTestDiscord}
          >
            {discordBtnText}
          </button>
        </div>
      </label>

      <label class="field">
        <span class="field-label">GitHub Actions URL</span>
        <input
          type="url"
          id="set-github-actions"
          class="input-text input-mono"
          placeholder="https://github.com/owner/repo/actions/workflows/main.yml"
          value={githubUrl}
          onInput={(e) =>
            setGithubUrl((e.target as HTMLInputElement).value)
          }
        />
      </label>

      <div
        id="settings-proxy-fields"
        class={`settings-proxy-fields ${isKvMode ? "hidden" : ""}`}
      >
        <div class="field">
          <label class="field-label" for="set-proxy-password">
            代理转发密钥
            <Tooltip content="必须与 ADMIN_PASSWORD 不同" />
          </label>
          <div class="field-row">
            <div class="input-secret-wrap">
              <input
                id="set-proxy-password"
                type={(showPassword ? "text" : "password") as any}
                class="input-text input-secret"
                autoComplete="new-password"
                spellcheck={false}
                value={proxyPassword}
                onInput={(e) =>
                  setProxyPassword((e.target as HTMLInputElement).value)
                }
              />
              <button
                id="set-proxy-password-toggle"
                class="input-secret-toggle"
                type="button"
                aria-label={showPassword ? "隐藏密码" : "显示密码"}
                title={showPassword ? "隐藏密码" : "显示密码"}
                onClick={() => setShowPassword(!showPassword)}
              >
                {showPassword ? EYE_OFF_SVG : EYE_SVG}
              </button>
            </div>
            <CopyButton
              id="set-proxy-password-copy"
              value={proxyPassword}
              title="复制代理转发密钥"
              variant="input"
            />
          </div>
        </div>

        <div class="settings-grid-2">
          <label class="field">
            <span class="field-label">失败禁用门槛</span>
            <input
              type="number"
              id="set-proxy-fail-threshold"
              class="input-text"
              min="1"
              max="20"
              value={failThreshold}
              onInput={(e) =>
                setFailThreshold((e.target as HTMLInputElement).value)
              }
            />
          </label>

          <label class="field">
            <span class="field-label">最多重试次数</span>
            <input
              type="number"
              id="set-proxy-max-retries"
              class="input-text"
              min="0"
              max="10"
              value={maxRetries}
              onInput={(e) =>
                setMaxRetries((e.target as HTMLInputElement).value)
              }
            />
          </label>
        </div>

        <label class="field">
          <span class="field-label">Codex 手动巡检模式</span>
          <CustomSelect
            id="set-codex-manual-mode"
            value={codexManualMode}
            options={[
              { value: "usage", label: "仅查额度" },
              { value: "hi", label: "查额度＋送 hi" },
            ]}
            onChange={(v) => setCodexManualMode(v === "hi" ? "hi" : "usage")}
          />
        </label>
      </div>
    </Dialog>
  );
}
