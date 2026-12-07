import { useState, useEffect, useRef } from "preact/hooks";
import { Dialog } from "./Dialog";
import { CustomSelect } from "./CustomSelect";
import { LinedTextarea } from "./LinedTextarea";
import { Tooltip } from "./Tooltip";
import { TRASH_SVG, SEARCH_NEXT_SVG } from "./Icons";
import { normalizeKeys, normalizeModels, findKeysMatches, maskKey } from "../../shared/utils";
import type { ProviderConfig, ProviderType, CustomHeader } from "../../shared/types";

export interface EditorDialogProps {
  isOpen: boolean;
  onClose: () => void;
  provider: ProviderConfig | null;
  onSave: (p: ProviderConfig) => Promise<any>;
}

const SORT_LABELS = {
  none: "預設排序",
  asc: "遞增排序",
  desc: "遞減排序",
} as const;

function splitLines(text: string): string[] {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
}

function diffKeyLines(oldText: string, newText: string): string[] {
  const count = (text: string) => {
    const map = new Map<string, number>();
    for (const key of splitLines(text)) {
      map.set(key, (map.get(key) || 0) + 1);
    }
    return map;
  };
  const before = count(oldText);
  const after = count(newText);
  const removed: string[] = [];
  for (const [key, n] of before) {
    const left = n - (after.get(key) || 0);
    for (let i = 0; i < left; i++) removed.push(key);
  }
  return removed;
}

export function EditorDialog({
  isOpen,
  onClose,
  provider,
  onSave,
}: EditorDialogProps) {
  const [providerType, setProviderType] = useState<ProviderType>("openai");
  const [apiBase, setApiBase] = useState("");
  const [testPath, setTestPath] = useState("");
  const [keysText, setKeysText] = useState("");
  const [modelsText, setModelsText] = useState("");
  const [alias, setAlias] = useState("");
  const [extraBody, setExtraBody] = useState("");
  const [customHeaders, setCustomHeaders] = useState<CustomHeader[]>([]);
  const [maxConcurrency, setMaxConcurrency] = useState<string>("");
  const [keysSearch, setKeysSearch] = useState("");
  const [searchMatchIndex, setSearchMatchIndex] = useState(-1);
  const [scrollTick, setScrollTick] = useState(0);
  const [sortMode, setSortMode] = useState<"none" | "asc" | "desc">("none");
  const [originKeysText, setOriginKeysText] = useState("");
  const [pendingRemovedKeys, setPendingRemovedKeys] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);

  const keysTextareaRef = useRef<HTMLTextAreaElement>(null);
  const highlightLayerRef = useRef<HTMLDivElement>(null);
  const highlightInnerRef = useRef<HTMLDivElement>(null);
  const shouldScrollMatchRef = useRef(false);

  const placeKeysHighlight = () => {
    if (typeof window === "undefined") return;
    const layer = highlightLayerRef.current;
    const inner = highlightInnerRef.current;
    const ta = keysTextareaRef.current;
    if (!layer || !inner || !ta || !ta.clientWidth) return;
    const editor = ta.closest(".keys-editor") as HTMLElement | null;
    if (!editor) return;

    const eRect = editor.getBoundingClientRect();
    const eCs = getComputedStyle(editor);
    const tRect = ta.getBoundingClientRect();
    const cs = getComputedStyle(ta);

    layer.style.left = `${tRect.left - eRect.left - (parseFloat(eCs.borderLeftWidth) || 0)}px`;
    layer.style.top = `${tRect.top - eRect.top - (parseFloat(eCs.borderTopWidth) || 0)}px`;
    layer.style.width = `${ta.clientWidth}px`;
    layer.style.height = `${ta.clientHeight}px`;

    inner.style.padding = cs.padding;
    inner.style.font = cs.font;
    inner.style.lineHeight = cs.lineHeight;
    inner.style.letterSpacing = cs.letterSpacing;
    inner.style.whiteSpace = cs.whiteSpace;
    inner.style.overflowWrap = cs.overflowWrap;
    inner.style.wordBreak = cs.wordBreak;
    inner.style.transform = `translate(${-ta.scrollLeft}px, ${-ta.scrollTop}px)`;
  };

  useEffect(() => {
    if (provider) {
      setProviderType(provider.provider_type || "openai");
      setApiBase(provider.api_base || "");
      setTestPath(provider.test_path || "");
      const k =
        typeof provider.keys === "string"
          ? provider.keys
          : Array.isArray(provider.keys)
            ? (provider.keys as string[]).join("\n")
            : "";
      setKeysText(k);
      setOriginKeysText(k);
      setModelsText(
        typeof provider.models === "string"
          ? provider.models
          : Array.isArray(provider.models)
            ? (provider.models as string[]).join("\n")
            : "",
      );
      setAlias(provider.alias || "");
      setExtraBody(provider.extra_body || "");
      setCustomHeaders(
        Array.isArray(provider.custom_headers)
          ? provider.custom_headers
          : typeof provider.custom_headers === "object" && provider.custom_headers
            ? Object.entries(provider.custom_headers).map(([key, value]) => ({
                key,
                value: String(value),
              }))
            : [],
      );
      setMaxConcurrency(
        provider.max_concurrency != null ? String(provider.max_concurrency) : "",
      );
    } else {
      setProviderType("openai");
      setApiBase("https://api.openai.com");
      setTestPath("/v1/chat/completions");
      setKeysText("");
      setOriginKeysText("");
      setModelsText("gpt-4o\ngpt-4.1\ngpt-4.1-mini");
      setAlias("openai");
      setExtraBody("");
      setCustomHeaders([]);
      setMaxConcurrency("2");
    }
    setSortMode("none");
    setKeysSearch("");
    setSearchMatchIndex(-1);
    setPendingRemovedKeys([]);
    setError(null);
  }, [provider, isOpen]);

  const handleTypeChange = (type: ProviderType) => {
    setProviderType(type);
    if (!provider) {
      if (type === "google") {
        setApiBase("https://generativelanguage.googleapis.com");
        setTestPath("");
        setAlias("google");
        setModelsText("gemini-2.5-flash\ngemini-2.5-pro");
      } else if (type === "anthropic") {
        setApiBase("https://api.anthropic.com");
        setTestPath("/v1/messages");
        setAlias("anthropic");
        setModelsText("claude-sonnet-4-20250514");
      } else {
        setApiBase("https://api.openai.com");
        setTestPath("/v1/chat/completions");
        setAlias("openai");
        setModelsText("gpt-4o\ngpt-4.1\ngpt-4.1-mini");
      }
    }
  };

  const handleSortKeys = () => {
    let nextMode: "none" | "asc" | "desc" = "none";
    let baseOrigin = originKeysText;
    if (sortMode === "none") {
      baseOrigin = keysText;
      setOriginKeysText(keysText);
      nextMode = "asc";
    } else if (sortMode === "asc") {
      nextMode = "desc";
    } else {
      nextMode = "none";
    }
    setSortMode(nextMode);

    if (nextMode === "none") {
      setKeysText(baseOrigin);
    } else {
      const lines = keysText
        .split("\n")
        .map((k) => k.trim())
        .filter(Boolean);
      const cmp =
        nextMode === "asc"
          ? (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
          : (a: string, b: string) => (a < b ? 1 : a > b ? -1 : 0);
      setKeysText([...lines].sort(cmp).join("\n"));
    }
  };

  const handleExportKeys = () => {
    const blob = new Blob([keysText], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${alias.trim() || providerType}_keys.txt`;
    a.click();
    URL.revokeObjectURL(url);
  };

  // Search logic & match indices
  const matches = findKeysMatches(keysText, keysSearch);

  const scrollCurrentMatchToTop = () => {
    const ta = keysTextareaRef.current;
    if (!ta) return;
    const maxScrollTop = Math.max(0, ta.scrollHeight - ta.clientHeight);
    const inner = highlightInnerRef.current;
    const cs = typeof getComputedStyle === "function" ? getComputedStyle(ta) : null;
    const padTop = cs ? parseFloat(cs.paddingTop) || 0 : 0;

    let targetTop: number | null = null;
    if (
      inner &&
      typeof inner.querySelector === "function" &&
      typeof inner.getBoundingClientRect === "function"
    ) {
      const mark = inner.querySelector("mark.is-current") as HTMLElement | null;
      if (mark && typeof mark.getBoundingClientRect === "function") {
        const innerTop = inner.getBoundingClientRect().top;
        const markTop = mark.getBoundingClientRect().top;
        targetTop = Math.max(0, markTop - innerTop - padTop);
      }
    }

    if (targetTop === null && searchMatchIndex >= 0 && matches[searchMatchIndex]) {
      const before = ta.value.slice(0, Math.max(0, matches[searchMatchIndex].start));
      const logicalLineIndex = before.split("\n").length - 1;
      const oneLineH = (cs && parseFloat(cs.lineHeight)) || 20;
      targetTop = logicalLineIndex * oneLineH;
    }

    if (targetTop === null) return;
    ta.scrollTop = Math.min(targetTop, maxScrollTop);
    placeKeysHighlight();
    if (typeof Event === "function" && typeof ta.dispatchEvent === "function") {
      ta.dispatchEvent(new Event("scroll"));
    }
  };

  useEffect(() => {
    if (!isOpen) return;
    const sync = () => {
      placeKeysHighlight();
      if (shouldScrollMatchRef.current) {
        shouldScrollMatchRef.current = false;
        scrollCurrentMatchToTop();
      }
    };
    if (typeof requestAnimationFrame === "function") {
      const id = requestAnimationFrame(sync);
      return () => cancelAnimationFrame(id);
    }
    sync();
  }, [isOpen, keysSearch, searchMatchIndex, scrollTick, keysText]);

  const jumpToMatch = (idx: number) => {
    if (!matches.length) {
      setSearchMatchIndex(-1);
      return;
    }
    const targetIdx = (idx + matches.length) % matches.length;
    shouldScrollMatchRef.current = true;
    setSearchMatchIndex(targetIdx);
    setScrollTick((t) => t + 1);
  };

  const handleSearchNext = () => {
    jumpToMatch(searchMatchIndex + 1);
  };

  const handleAddHeader = () => {
    setCustomHeaders([...customHeaders, { key: "", value: "" }]);
  };

  const handleHeaderChange = (
    index: number,
    field: "key" | "value",
    val: string,
  ) => {
    const next = [...customHeaders];
    next[index] = { ...next[index], [field]: val };
    setCustomHeaders(next);
  };

  const handleRemoveHeader = (index: number) => {
    setCustomHeaders(customHeaders.filter((_, i) => i !== index));
  };

  const handleSave = async () => {
    setError(null);
    if (!apiBase.trim()) {
      setError("請填寫 API Base URL");
      return;
    }
    const trimmedAlias = alias.trim();
    if (trimmedAlias && !/^[a-z0-9][a-z0-9-]{0,63}$/.test(trimmedAlias)) {
      setError("轉發別名只能使用小寫英文、數字與連字號，且不超過 64 個字元");
      return;
    }
    if (trimmedAlias === "codex") {
      setError(`轉發別名 "${trimmedAlias}" 為系統保留名稱，不能使用`);
      return;
    }

    if (providerType !== "google") {
      const tp = testPath.trim();
      if (!tp) {
        setError("請填寫測試路徑");
        return;
      }
      if (
        /\s/.test(tp) ||
        tp.includes("://") ||
        tp.includes("?") ||
        tp.includes("#") ||
        /(?:^|[\\/])\.\.(?:[\\/]|$)|%(?:25)*2e|%(?:25)*5c/i.test(tp)
      ) {
        setError("測試路徑只能填寫不含查詢參數或 .. 的相對路徑（如 /v1/chat/completions）");
        return;
      }
    }

    const normKeys = normalizeKeys(keysText);
    if (!normKeys) {
      setError("請至少填寫一個 API Key");
      return;
    }
    const keyLines = splitLines(normKeys);
    if (keyLines.length > 999) {
      setError(`最多隻能儲存 999 個 API Key（目前 ${keyLines.length} 個）`);
      return;
    }

    const normModels = normalizeModels(modelsText);
    if (!normModels) {
      setError("請至少填寫一個模型");
      return;
    }
    const modelLines = splitLines(normModels);
    if (modelLines.length > 999) {
      setError(`最多隻能儲存 999 個模型（目前 ${modelLines.length} 個）`);
      return;
    }

    let formattedExtraBody: string | undefined;
    if (extraBody.trim()) {
      try {
        const parsed = JSON.parse(extraBody.trim());
        formattedExtraBody = JSON.stringify(parsed, null, 2);
      } catch {
        setError("額外請求體不是有效的 JSON");
        return;
      }
    }

    const invalidHeader = customHeaders.find(
      (h) => h.key.trim() && !/^[a-zA-Z0-9!#$%&'*+-.^_`|~]+$/.test(h.key.trim()),
    );
    if (invalidHeader) {
      setError(`請求標頭名稱不合法: ${invalidHeader.key.trim()}`);
      return;
    }

    let parsedConcurrency: number | undefined;
    if (maxConcurrency.trim()) {
      const num = parseInt(maxConcurrency.trim(), 10);
      if (!Number.isInteger(num) || num < 1 || num > 200) {
        setError("最大併發必須是 1 到 200 之間的整數");
        return;
      }
      parsedConcurrency = num;
    }

    const removed = diffKeyLines(originKeysText, normKeys);
    if (removed.length > 0) {
      const isAlreadyConfirmed =
        pendingRemovedKeys.length === removed.length &&
        [...pendingRemovedKeys].sort().every((v, i) => v === [...removed].sort()[i]);

      if (!isAlreadyConfirmed) {
        setPendingRemovedKeys(removed);
        setError(`即將刪除 ${removed.length} 支金鑰；確認後才會儲存。`);
        return;
      }
    }

    const validHeaders = customHeaders
      .map((h) => ({ key: h.key.trim(), value: h.value.trim() }))
      .filter((h) => h.key && h.value);

    try {
      await onSave({
        ...(provider || {}),
        provider_type: providerType,
        api_base: apiBase.trim(),
        test_path: testPath.trim(),
        keys: normKeys,
        models: normModels,
        alias: alias.trim(),
        enabled: provider ? provider.enabled !== false : true,
        extra_body: formattedExtraBody,
        custom_headers: validHeaders.length ? validHeaders : undefined,
        max_concurrency: parsedConcurrency,
      });
      setPendingRemovedKeys([]);
      onClose();
    } catch (err: any) {
      setError(err?.message || "儲存失敗");
    }
  };

  // Render text highlight elements matching public/style-rwd.css
  const renderHighlightLayer = () => {
    if (!keysSearch.trim() || !matches.length) {
      return (
        <div id="ed-keys-highlight" class="keys-highlight" ref={highlightLayerRef} aria-hidden="true">
          <div class="keys-highlight-inner" ref={highlightInnerRef}>
            {keysText}
          </div>
        </div>
      );
    }
    const nodes: any[] = [];
    let from = 0;
    for (let i = 0; i < matches.length; i++) {
      const m = matches[i];
      if (m.start > from) {
        nodes.push(keysText.slice(from, m.start));
      }
      const isCurrent = i === searchMatchIndex;
      nodes.push(
        <mark key={i} class={isCurrent ? "is-current" : undefined}>
          {keysText.slice(m.start, m.end)}
        </mark>,
      );
      from = m.end;
    }
    if (from < keysText.length) {
      nodes.push(keysText.slice(from));
    }
    if (keysText.endsWith("\n")) {
      nodes.push("\u200b");
    }

    return (
      <div id="ed-keys-highlight" class="keys-highlight" ref={highlightLayerRef} aria-hidden="true">
        <div class="keys-highlight-inner" ref={highlightInnerRef}>
          {nodes}
        </div>
      </div>
    );
  };

  return (
    <Dialog
      id="editor-overlay"
      isOpen={isOpen}
      onClose={onClose}
      title={provider ? "編輯來源" : "新增來源"}
      footerClassName="modal-footer-stack"
      footer={
        <>
          {pendingRemovedKeys.length > 0 && (
            <div id="editor-confirm" class="editor-confirm">
              <ul id="editor-confirm-list" class="editor-confirm-list">
                {pendingRemovedKeys.map((k, idx) => (
                  <li key={idx}>{maskKey(k)}</li>
                ))}
              </ul>
            </div>
          )}
          <div class="modal-footer-row">
            {error ? (
              <span id="editor-error" class="form-error modal-footer-error" role="alert">
                {error}
              </span>
            ) : (
              <span class="modal-footer-error" aria-hidden="true" />
            )}
            <div class="modal-footer-actions">
              <button
                id="editor-save-btn"
                type="button"
                class={`btn ${pendingRemovedKeys.length > 0 ? "btn-danger-solid" : "btn-primary"}`}
                onClick={handleSave}
              >
                儲存
              </button>
              <button
                id="editor-cancel-btn"
                type="button"
                class="btn btn-ghost"
                onClick={() => {
                  setPendingRemovedKeys([]);
                  onClose();
                }}
              >
                取消
              </button>
            </div>
          </div>
        </>
      }
    >
      <label class="field">
        <span class="field-label">
          <span class="field-label-title">
            介面格式<span class="field-required" aria-hidden="true">*</span>
          </span>
          <Tooltip
            content={
              <>
                OpenAI / Anthropic 需填寫「測試路徑」；Google 自動補全{" "}
                /v1beta/models/{`{model}`}:generateContent
              </>
            }
          />
        </span>
        <CustomSelect
          id="ed-provider-type"
          value={providerType}
          onChange={(v) => handleTypeChange(v as ProviderType)}
        >
          <option value="openai">openai</option>
          <option value="google">google</option>
          <option value="anthropic">anthropic</option>
        </CustomSelect>
      </label>

      <label class="field">
        <span class="field-label">
          <span class="field-label-title">
            API Base URL<span class="field-required" aria-hidden="true">*</span>
          </span>
        </span>
        <input
          type="url"
          id="ed-api-base"
          class="input-text input-mono"
          placeholder="https://api.openai.com"
          aria-required="true"
          value={apiBase}
          onInput={(e) => setApiBase((e.target as HTMLInputElement).value)}
        />
      </label>

      {providerType !== "google" && (
        <label class="field" id="ed-test-path-field">
          <span class="field-label">
            <span class="field-label-title">
              測試路徑<span class="field-required" aria-hidden="true">*</span>
            </span>
          </span>
          <input
            type="text"
            id="ed-test-path"
            class="input-text input-mono"
            placeholder={
              providerType === "anthropic"
                ? "/v1/messages"
                : "/v1/chat/completions"
            }
            spellcheck={false}
            autocomplete="off"
            value={testPath}
            onInput={(e) => setTestPath((e.target as HTMLInputElement).value)}
          />
        </label>
      )}

      <label class="field">
        <span class="field-label">
          轉發別名
          <Tooltip content="小寫英文、數字與連字號；留空表示不轉發" />
        </span>
        <input
          type="text"
          id="ed-alias"
          class="input-text"
          placeholder="openai"
          spellcheck={false}
          autocomplete="off"
          value={alias}
          onInput={(e) => setAlias((e.target as HTMLInputElement).value)}
        />
      </label>

      <div class="field">
        <label class="field-label" for="ed-keys">
          <span class="field-label-title">
            API Keys<span class="field-required" aria-hidden="true">*</span>
          </span>
          <Tooltip content="一行一個" />
        </label>
        <div class="keys-toolbar">
          <div class="keys-search-wrap">
            <input
              type="search"
              id="ed-keys-search"
              class="input-text input-mono keys-search"
              placeholder="sk-..."
              aria-label="搜尋金鑰"
              spellcheck={false}
              autocomplete="off"
              value={keysSearch}
              onInput={(e) => {
                const next = (e.target as HTMLInputElement).value;
                setKeysSearch(next);
                setSearchMatchIndex(0);
                if (next.trim()) {
                  shouldScrollMatchRef.current = true;
                  setScrollTick((t) => t + 1);
                }
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  handleSearchNext();
                }
              }}
            />
            {keysSearch.trim() && (
              <span id="ed-keys-search-count" class="keys-search-count">
                {matches.length > 0
                  ? `${searchMatchIndex >= 0 ? searchMatchIndex + 1 : 0} / ${matches.length}`
                  : "0 個匹配"}
              </span>
            )}
            <button
              id="ed-keys-search-next"
              class={`keys-search-next ${matches.length > 0 ? "is-active" : ""}`}
              type="button"
              aria-label="下一個匹配"
              title="下一個匹配"
              disabled={matches.length === 0}
              onClick={handleSearchNext}
            >
              {SEARCH_NEXT_SVG}
            </button>
          </div>
          <button
            id="ed-sort-keys-btn"
            class="btn btn-secondary btn-xs"
            type="button"
            onClick={handleSortKeys}
          >
            {SORT_LABELS[sortMode]}
          </button>
          <button
            id="ed-export-keys-btn"
            class="btn btn-secondary btn-xs"
            type="button"
            onClick={handleExportKeys}
          >
            匯出
          </button>
        </div>
        <LinedTextarea
          id="ed-keys"
          textareaRef={keysTextareaRef}
          highlight={renderHighlightLayer()}
          editorClassName="modal-editor-box keys-editor"
          placeholder={"sk-xxxxxxxxxxxxxxxx\nsk-yyyyyyyyyyyyyyyy"}
          ariaRequired={true}
          value={keysText}
          onInput={(e: any) => {
            const nextVal = (e.target as HTMLTextAreaElement).value;
            setKeysText(nextVal);
            if (pendingRemovedKeys.length > 0) {
              const currentRemoved = diffKeyLines(originKeysText, nextVal);
              if (currentRemoved.length === 0) {
                setPendingRemovedKeys([]);
                if (error && error.startsWith("即將刪除")) {
                  setError(null);
                }
              } else if (
                currentRemoved.length !== pendingRemovedKeys.length ||
                !currentRemoved.every((k, i) => k === pendingRemovedKeys[i])
              ) {
                setPendingRemovedKeys(currentRemoved);
                setError(`即將刪除 ${currentRemoved.length} 支金鑰；確認後才會儲存。`);
              }
            }
            if (typeof requestAnimationFrame === "function") {
              requestAnimationFrame(placeKeysHighlight);
            } else {
              placeKeysHighlight();
            }
          }}
          onScroll={placeKeysHighlight}
        />
      </div>

      <label class="field">
        <span class="field-label">
          <span class="field-label-title">
            模型<span class="field-required" aria-hidden="true">*</span>
          </span>
          <Tooltip content="一行一個或逗號分隔，儲存時會自動轉為一行一個" />
        </span>
        <LinedTextarea
          id="ed-models"
          editorClassName="lined-editor--wrap modal-editor-box"
          placeholder={"gpt-4o\ngpt-4.1\ngpt-4.1-mini"}
          ariaRequired={true}
          value={modelsText}
          onInput={(e: any) => setModelsText((e.target as HTMLTextAreaElement).value)}
        />
      </label>

      <label class="field">
        <span class="field-label">
          額外請求體
          <Tooltip content="選填，鍵直接覆蓋請求體同名鍵；儲存時自動格式化" />
          {extraBody.trim() && (() => {
            let valid = true;
            try {
              JSON.parse(extraBody.trim());
            } catch {
              valid = false;
            }
            return (
              <span
                id="ed-extra-body-status"
                class={`json-status ${valid ? "json-status--ok" : "json-status--error"}`}
              >
                {valid ? "有效" : "無效"}
              </span>
            );
          })()}
        </span>
        <LinedTextarea
          id="ed-extra-body"
          editorClassName="lined-editor--wrap modal-editor-box modal-editor-box--sm"
          placeholder='{"temperature": 0.7, "enable_thinking": true}'
          value={extraBody}
          onInput={(e: any) => setExtraBody((e.target as HTMLTextAreaElement).value)}
        />
      </label>

      <div class="field">
        <span class="field-label">
          請求標頭
          <Tooltip content="選填，附加的請求標頭" />
        </span>
        <div id="ed-headers-container" class="custom-headers-container">
          {customHeaders.map((header, idx) => (
            <div key={idx} class="custom-header-row">
              <input
                type="text"
                class="input-text input-mono"
                placeholder="X-Custom-Auth"
                aria-label="請求標頭名稱"
                data-header-key=""
                value={header.key}
                onInput={(e) =>
                  handleHeaderChange(
                    idx,
                    "key",
                    (e.target as HTMLInputElement).value,
                  )
                }
              />
              <input
                type="text"
                class="input-text input-mono"
                placeholder="Header Value"
                aria-label="請求標頭值"
                data-header-value=""
                value={header.value}
                onInput={(e) =>
                  handleHeaderChange(
                    idx,
                    "value",
                    (e.target as HTMLInputElement).value,
                  )
                }
              />
              <button
                type="button"
                class="btn btn-danger-icon"
                title="刪除"
                aria-label="刪除此請求標頭"
                onClick={() => handleRemoveHeader(idx)}
              >
                {TRASH_SVG}
              </button>
            </div>
          ))}
        </div>
        <button
          id="ed-add-header-btn"
          class="btn btn-secondary btn-xs add-header-btn"
          type="button"
          onClick={handleAddHeader}
        >
          + 新增請求標頭
        </button>
      </div>

      <label class="field">
        <span class="field-label">
          最大併發
          <Tooltip content="選填，正整數，覆蓋全域預設值（指令碼預設: 2）" />
        </span>
        <input
          type="number"
          id="ed-max-concurrency"
          class="input-text input-concurrency"
          placeholder="2"
          min="1"
          max="200"
          value={maxConcurrency}
          onInput={(e) =>
            setMaxConcurrency((e.target as HTMLInputElement).value)
          }
        />
      </label>
    </Dialog>
  );
}
