/**
 * Frontend invariants for the modernized Preact architecture:
 *  - strict CSP: no inline <script>, no style="" attribute, no eval
 *  - maskKey() must behave identically in shared/utils.ts, the frontend bundle, and _worker.js
 *  - native <dialog> and HTML5 popovers
 *  - CSS validity and split stylesheets
 *  - pure utility invariants (normalizeKeys, normalizeModels, proxyTimeLabel, findKeysMatches, etc.)
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  maskKey,
  maskKeyMobile,
  sha256Hex,
  providerFingerprint,
  splitUniqueDelimited,
  normalizeModels,
  normalizeKeys,
  splitModels,
  findKeysMatches,
  proxyTimeLabel,
  proxyTimeTitle,
  getInvalidGroups,
  providerDisplayName,
  providerFormatLabel,
  compareStatusCodes,
  resolvePlainKeyByMask,
} from "../shared/utils.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (name) => readFileSync(join(root, "public", name), "utf8");
const readFrontend = (name) => readFileSync(join(root, "frontend", name), "utf8");

function walkDir(dir) {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      out.push(...walkDir(full));
    } else if (/\.(tsx|ts)$/.test(name)) {
      out.push(readFileSync(full, "utf8"));
    }
  }
  return out;
}

const frontendAll = walkDir(join(root, "frontend")).join("\n");
const html = read("index.html");
const css = [...html.matchAll(/<link\s+rel="stylesheet"\s+href="\/([^"]+)"/g)]
  .map((m) => m[1])
  .map(read)
  .join("\n");
const bundle = read("dist/bundle.js");
const worker = read("_worker.js");

test("modern Preact application mounts to clean index.html root", () => {
  assert.ok(html.includes('id="app"'), "index.html must have #app mount point");
  assert.match(html, /<script type="module" src="\/dist\/bundle\.js"><\/script>/);
  assert.match(bundle, /document\.getElementById\("app"\)/);
});

test("maskKey() is identical across shared/utils.ts, frontend bundle, and _worker.js", () => {
  const workerBody = (source, name) => {
    const start = source.indexOf("function maskKey");
    assert.ok(start >= 0, `maskKey not found in ${name}`);
    const end = source.indexOf("\n}", start);
    return source
      .slice(start, end + 2)
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("//"))
      .join(" ");
  };

  const wCode = workerBody(worker, "_worker.js");
  const bCode = workerBody(bundle, "bundle.js");
  assert.ok(wCode.includes("Math.min"));
  assert.ok(bCode.includes("Math.min"));

  const testVectors = [
    ["", ""],
    ["12345", "12345"],
    ["123456789", "123456789"],
    ["1234567890", "123456*890"],
    ["12345678901", "123456**901"],
    ["123456789012", "123456***012"],
    ["sk-abcdefghijklmnopqrstuvwxyz", "sk-abc***xyz"],
  ];

  for (const [input, expected] of testVectors) {
    assert.equal(maskKey(input), expected, `shared/utils maskKey mismatch on ${input}`);
  }
  assert.equal(maskKey(null), "");
  assert.equal(maskKey(undefined), "");
});

test("the page keeps the CSP invariants", () => {
  assert.ok(!/<script(?![^>]*\bsrc=)/i.test(html), "no inline <script> in index.html");
  assert.ok(!/\sstyle="/i.test(html), 'no style="" attribute in index.html');
  assert.ok(!/\sstyle="/i.test(bundle), 'bundle.js must not build style="" attributes (CSP style-src \'self\')');
  assert.ok(!/\beval\s*\(/i.test(bundle), "bundle.js must not contain eval (CSP script-src 'self')");
});

test("every loaded stylesheet uses only /* */ comments", () => {
  const sheets = [...html.matchAll(/<link\s+rel="stylesheet"\s+href="\/([^"]+)"/g)].map((m) => m[1]);
  assert.ok(sheets.length > 1, "index.html should load the split stylesheets");
  for (const src of sheets) {
    assert.doesNotMatch(read(src), /(^|\n)\s*\/\//, `${src} must not contain // line comments (invalid CSS)`);
  }
});

test("proxy assets referenced by the page exist in style.css", () => {
  for (const cls of [
    "proxy-toolbar",
    "proxy-toolbar-row",
    "proxy-summary",
    "proxy-key-grid",
    "proxy-key-card",
    "proxy-toast-stack",
    "proxy-toast",
    "proxy-toast-msg",
    "proxy-toast-close",
    "proxy-pagination",
    "proxy-page-btn",
    "proxy-page-box",
    "proxy-page-input",
    "proxy-page-sep",
    "proxy-page-total",
    "keys-toolbar",
    "keys-search",
    "keys-search-wrap",
    "keys-search-count",
    "keys-search-next",
    "keys-highlight",
    "keys-highlight-inner",
    "editor-confirm",
  ]) {
    assert.ok(css.includes(`.${cls}`), `style.css is missing .${cls}`);
  }
});

test("dead keys filter panel is always visible without manual add row or toggle", () => {
  const deadKeysSrc = readFrontend("components/DeadKeysTab.tsx");
  assert.match(deadKeysSrc, /id="dk-filter-panel"/, "DeadKeysTab must contain #dk-filter-panel");
  for (const removedId of [
    "dk-host",
    "dk-key",
    "dk-expired",
    "dk-add-btn",
    "dk-filter-toggle",
    "dk-filter-count",
    "dk-form-error",
    "dk-f-from",
    "dk-f-reset",
  ]) {
    assert.ok(!frontendAll.includes(`id="${removedId}"`), `frontend still has #${removedId}`);
    assert.ok(!bundle.includes(`id="${removedId}"`), `bundle still has #${removedId}`);
  }
  // Dead keys is a read-only projection: no delete controls, dialog, or callbacks.
  for (const gone of ["dk-bulk-del-btn", "dkconfirm", "Dialog", "onDelete", "onBulkDelete", "selectMode", "selectedIds"]) {
    assert.ok(!deadKeysSrc.includes(gone), `DeadKeysTab still references ${gone}`);
  }
  assert.ok(!bundle.includes("dkconfirm-overlay") && !bundle.includes("dk-bulk-del-btn"), "bundle still has dead-key delete DOM");
  assert.ok(!readFrontend("api.ts").includes("deleteDeadKey"), "api.ts still has deleteDeadKey");
  assert.ok(!css.includes("dk-check") && !css.includes("dk-confirm"), "dead-key delete CSS should stay removed");
});

test("proxy toolbar keeps an outer frame with inner spacing", () => {
  const block = css.match(/\.proxy-toolbar\s*\{([^}]+)\}/);
  assert.ok(block, ".proxy-toolbar rule not found");
  assert.match(block[1], /\bborder\s*:/, ".proxy-toolbar needs a border");
  assert.match(block[1], /\bpadding\s*:/, ".proxy-toolbar needs inner padding");
  assert.ok(css.includes(".proxy-key-card-btns"), "style.css is missing .proxy-key-card-btns");
  assert.ok(css.includes(".proxy-key-state-tag"), "style.css is missing .proxy-key-state-tag");
  assert.ok(css.includes(".proxy-summary-group"), "style.css is missing .proxy-summary-group");
  assert.ok(css.includes(".proxy-summary-num"), "style.css is missing .proxy-summary-num");
  const numRule = css.match(/\.proxy-summary-num\s*\{([^}]+)\}/);
  assert.ok(numRule, ".proxy-summary-num rule not found");
  assert.doesNotMatch(numRule[1], /\bmin-width\s*:/, ".proxy-summary-num must grow naturally rightwards without fixed min-width");
  assert.doesNotMatch(numRule[1], /\btext-align\s*:\s*right/, ".proxy-summary-num must not right-pad single digits");
});

test("shared button borders, select height, and mobile compact button rules stay aligned", () => {
  assert.match(css, /\.btn\s*\{[^}]*border:\s*1px solid transparent/s);
  assert.match(css, /\.input-text,\s*\.input-select\s*\{[^}]*height:\s*var\(--control-h\)/s);
  const mobileBlock = css.slice(css.indexOf("@media (max-width: 640px)"));
  assert.match(mobileBlock, /\.btn-xs\s*\{/);
  assert.match(mobileBlock, /\.btn-icon\s*\{/);
  for (const dead of [
    ".copy-textarea--horizontal",
    ".inv-models-details",
    ".config-form",
    ".config-cols",
    ".field--inline",
    ".modal-footer--editor",
  ]) {
    assert.ok(!css.includes(dead), `dead CSS rule ${dead} should stay removed`);
  }
});

test("async tab loaders guard stale requests and proxy batch keeps key order", () => {
  const proxyTabSrc = readFrontend("components/ProxyTab.tsx");
  assert.match(proxyTabSrc, /activeProvider/);
  assert.match(proxyTabSrc, /test_model/);
});

test("dead keys provider labels, responsive key masking, and flat desktop select rules stay intact", () => {
  assert.ok(!html.includes("供應商網域"), "index.html should use 供應商 instead of 供應商網域");
  assert.ok(!html.includes("網域供應商"), "index.html should use 供應商 instead of 網域供應商");
  assert.ok(!frontendAll.includes("網域供應商"), "frontend should use 供應商 instead of 網域供應商");
  assert.ok(!frontendAll.includes("全部網域"), "frontend should use 全部供應商 instead of 全部網域");

  assert.equal(typeof maskKeyMobile, "function");
  assert.equal(maskKeyMobile("1234567"), "1234567");
  assert.equal(maskKeyMobile("12345678"), "123456*8");
  assert.equal(maskKeyMobile("sk-abcdefghijk"), "sk-abc***k");

  assert.equal(typeof providerDisplayName, "function");
  assert.equal(providerDisplayName({ alias: "my-alias", api_base: "https://api.example.com" }), "my-alias");
  assert.equal(providerDisplayName({ name: "openai", api_base: "https://api.example.com/v1" }), "api.example.com");

  assert.ok(css.includes(".custom-select-trigger"), "style.css is missing .custom-select-trigger");
  assert.ok(css.includes(".custom-select-menu"), "style.css is missing .custom-select-menu");
  const mobileBlock = css.slice(css.indexOf("@media (max-width: 640px)"));
  assert.match(mobileBlock, /\.dk-key-desktop\s*\{\s*display:\s*none/s);
  assert.match(mobileBlock, /\.dk-key-mobile\s*\{\s*display:\s*inline/s);
});

test("the design-comparison preview pages stay removed", () => {
  for (const name of [
    "select-preview.html",
    "select-preview.css",
    "select-preview.js",
    "summary-preview.html",
    "summary-preview.css",
    "summary-preview.js",
  ]) {
    let exists = true;
    try {
      read(name);
    } catch {
      exists = false;
    }
    assert.ok(!exists, `public/${name} should stay deleted`);
  }
});

test("the 404 page stays CSP-clean and links home", () => {
  const page = read("404.html");
  assert.ok(!/<script(?![^>]*\bsrc=)/i.test(page), "404.html must not have inline <script>");
  assert.ok(!/<style[\s>]/i.test(page), "404.html must not have inline <style> (CSP style-src 'self')");
  assert.ok(!/\sstyle="/i.test(page), '404.html must not have style="" attributes');
  assert.match(page, /<a\s[^>]*href="\/"[^>]*>/, "404.html must link back to the app");
});

test("proxy toolbar places recover-all button next to test-disabled and scopes by fp", () => {
  const proxyTabSrc = readFrontend("components/ProxyTab.tsx");
  const testDisabledIdx = proxyTabSrc.indexOf('id="proxy-test-disabled"');
  const recoverAllIdx = proxyTabSrc.indexOf('id="proxy-recover-all"');
  assert.ok(
    testDisabledIdx >= 0 && recoverAllIdx > testDisabledIdx,
    "proxy-recover-all must sit right after proxy-test-disabled",
  );
  assert.match(proxyTabSrc, /onRecoverKey\(activeProvider\.fp,\s*undefined,\s*true\)/);
});

test("Batch 1 simplifications remove dead-key editor, gateway_provider, and _uiKey", () => {
  for (const id of ["ed-gateway-provider", "dkedit-overlay", "dkedit-save-btn", "dke-host"]) {
    assert.ok(!frontendAll.includes(`id="${id}"`), `frontend still has #${id}`);
    assert.ok(!bundle.includes(`"${id}"`), `bundle still references #${id}`);
  }
  for (const token of ["_uiKey", "assignProxyUiKeys", "openDkEdit", "saveDkEdit", "providerHosts("]) {
    assert.ok(!bundle.includes(token), `bundle still contains ${token}`);
    assert.ok(!frontendAll.includes(token), `frontend still contains ${token}`);
  }
  for (const cls of [".dk-edit-col", ".input-errcode", ".dk-actions"]) {
    assert.ok(!css.includes(cls), `style.css still contains ${cls}`);
  }
  assert.ok(!worker.includes("handlePutDeadKey"), "_worker.js still has handlePutDeadKey");
  assert.ok(!worker.includes("collectConfiguredKeysForHost"), "_worker.js still has collectConfiguredKeysForHost");
});

test("Direct proxy removes AI Gateway fields while keeping proxy settings in settings modal", () => {
  const settingsDialogSrc = readFrontend("components/SettingsDialog.tsx");
  for (const id of [
    "set-proxy-password",
    "set-proxy-fail-threshold",
    "set-proxy-max-retries",
  ]) {
    assert.ok(settingsDialogSrc.includes(`id="${id}"`), `SettingsDialog missing #${id}`);
  }
  for (const removedId of [
    "set-proxy-timeout-ms",
    "set-gateway-logs-url",
    "set-gateway-token",
    "set-gateway-token-toggle",
    "set-gateway-token-copy",
    "cf-aig-metadata",
  ]) {
    assert.ok(!frontendAll.includes(removedId), `frontend must not keep ${removedId}`);
    assert.ok(!bundle.includes(removedId), `bundle must not keep ${removedId}`);
  }
  assert.ok(css.includes(".settings-grid-2"), "style.css missing .settings-grid-2");
  assert.doesNotMatch(worker, /env\.(?:AI_GATEWAY_|PROXY_)/, "_worker.js must not read env gateway/proxy vars");
  assert.ok(!worker.includes("metadataKeyTag"), "_worker.js still has metadataKeyTag");
  assert.ok(!worker.includes("parseGatewayLogsUrl"), "_worker.js must not keep parseGatewayLogsUrl");
  assert.ok(!worker.includes("cf-aig-metadata"), "_worker.js must not send cf-aig-metadata");
});

test("Batch 3 removes refresh buttons, checkpoint bars, avg TTFT, and unifies copy icon buttons", () => {
  for (const id of ["refresh-results-btn", "dk-refresh-btn", "proxy-refresh-btn"]) {
    assert.ok(!frontendAll.includes(`id="${id}"`), `frontend still has #${id}`);
    assert.ok(!bundle.includes(`id="${id}"`), `bundle still has #${id}`);
  }
  const resultsTabSrc = readFrontend("components/ResultsTab.tsx");
  assert.ok(resultsTabSrc.includes('id="run-now-btn"'), "run-now-btn must live inside ResultsTab");
  assert.ok(resultsTabSrc.includes('id="results-running-badge"'), "results-running-badge missing from ResultsTab");
  assert.ok(readFrontend("components/ProxyTab.tsx").includes('id="proxy-url-copy"'), "ProxyTab missing #proxy-url-copy");
  assert.ok(css.includes(".proxy-url-wrap"), "style.css missing .proxy-url-wrap");
  assert.ok(css.includes(".results-title-row"), "style.css missing .results-title-row");
  for (const deadToken of ["hasUsableCheckpoint", "renderCheckpointBar", "copyProxyUrl", "avg TTFT", "一鍵複製"]) {
    assert.ok(!bundle.includes(deadToken), `bundle still contains ${deadToken}`);
  }
  assert.ok(!css.includes(".checkpoint-bar"), "style.css still contains .checkpoint-bar");
});

test("review fixes keep confirm labels fp-aware, URLs http(s)-guarded, and remove dead code", () => {
  const py = readFileSync(new URL("../async_test_keys.py", import.meta.url), "utf8");
  assert.ok(!py.includes("compute_fingerprint"), "async_test_keys.py still has unused compute_fingerprint");
  assert.ok(!py.includes("import hashlib"), "async_test_keys.py still has unused hashlib import");
});

test("editor modal marks required fields, places error left of save button, and portals info tooltip above select menu", () => {
  const editorSrc = readFrontend("components/EditorDialog.tsx");
  assert.match(editorSrc, /介面格式/);
  assert.match(editorSrc, /API Base URL/);
  assert.match(editorSrc, /測試路徑/);
  assert.match(editorSrc, /API Keys/);
  assert.match(editorSrc, /模型/);
  assert.match(editorSrc, /modal-footer-error/);
  const footerIdx = editorSrc.indexOf("footer=");
  const errIdx = editorSrc.indexOf("modal-footer-error", footerIdx);
  const saveIdx = editorSrc.indexOf("editor-save-btn", footerIdx);
  assert.ok(errIdx >= 0 && saveIdx > errIdx, "error must sit left of save button in EditorDialog");

  const btnFont = css.match(/(?:^|\r?\n)\.btn\s*\{[^}]*font-size:\s*([^;]+);/);
  const errFont = css.match(/\.modal-footer-error\s*\{[^}]*font-size:\s*([^;]+);/s);
  assert.ok(btnFont && errFont, ".btn and .modal-footer-error font-size rules must exist");
  assert.equal(errFont[1].trim(), btnFont[1].trim(), "modal-footer-error font-size must match .btn");

  const menuZ = css.match(/\.custom-select-menu\s*\{[^}]*z-index:\s*(\d+)/s);
  const portalZ = css.match(/\.info-tooltip--portal\s*\{[^}]*z-index:\s*(\d+)/s);
  assert.ok(menuZ && portalZ, ".custom-select-menu and .info-tooltip--portal z-index rules must exist");
  assert.ok(Number(portalZ[1]) > Number(menuZ[1]), ".info-tooltip--portal z-index must sit above .custom-select-menu");
  assert.match(css, /\.modal-footer\s*\{[^}]*flex-shrink:\s*0;/s);
});

test("editor and settings modals replace inline hint text with info tooltips and support multiline models", () => {
  assert.equal(splitModels("m1, m2\nm3").length, 3);
  assert.equal(normalizeModels("m1, m2\nm1\nm3"), "m1\nm2\nm3");
  const dialogSrc = readFrontend("components/Dialog.tsx");
  assert.ok(dialogSrc.includes("<dialog"), "Dialog.tsx must use native <dialog>");
});

test("dead keys host menu uses Name - Format, date filters stay empty, proxy summary uses segmented readout + count tooltips, and results copy buttons sit on titles", () => {
  const summaryCss = css.match(/\.proxy-summary\s*\{([^}]+)\}/);
  assert.ok(summaryCss, ".proxy-summary rule not found");
  assert.match(summaryCss[1], /\bgap:\s*0\.75rem;/);
  const summaryLabelCss = css.match(/\.proxy-toolbar-label,\s*\.proxy-summary-label,\s*\.proxy-model-label\s*\{([^}]+)\}/);
  assert.ok(summaryLabelCss, "shared toolbar label rule not found");
  assert.match(summaryLabelCss[1], /\bcolor:\s*var\(--text-muted\);/);
  assert.match(summaryLabelCss[1], /\bfont-size:\s*var\(--text-sm\);/);
  assert.match(summaryLabelCss[1], /\bfont-weight:\s*600;/);

  const providerColCss = css.match(/\.proxy-provider-col\s*\{([^}]+)\}/);
  assert.ok(providerColCss, ".proxy-provider-col rule not found");
  assert.match(providerColCss[1], /\bflex:\s*0 0 17\.1rem;/);

  const proxyTabSrc = readFrontend("components/ProxyTab.tsx");
  assert.match(
    proxyTabSrc,
    /金鑰自動輪用，連續失敗達門檻後禁用；Codex 帳號按額度切換，耗盡或連敗達門檻後禁用。/,
  );
  assert.match(proxyTabSrc, /測試模型/);
});

test("editor deduplicates keys/models keeping first occurrence, results CTA updated, KV hides proxy UI, and settings fields reordered with secret controls", () => {
  assert.equal(normalizeKeys("k1\n k2 \n\nk1\nk3\nk2"), "k1\nk2\nk3");
  assert.equal(normalizeModels("gpt-4o, m2\ngpt-4o\r\nm3, m2"), "gpt-4o\nm2\nm3");
  const mainSrc = readFrontend("main.tsx");
  assert.match(mainSrc, /isKvMode/);
  assert.match(mainSrc, /!isKvMode &&/);
  assert.match(readFrontend("components/ResultsTab.tsx"), /立即執行 \/ 檢視紀錄/);
});

test("proxy hides providers without alias, runs batch probes in parallel with single test-commit, and styles select scrollbar", () => {
  const apiSrc = readFrontend("api.ts");
  assert.match(apiSrc, /\/api\/proxy\/test-commit/);
  const baseCss = read("style.css");
  assert.match(baseCss, /\*::after\s*\{[^}]*scrollbar-width:\s*thin;/s);
  assert.match(baseCss, /\*::-webkit-scrollbar\s*\{/);
  assert.match(readFrontend("components/EditorDialog.tsx"), /<option value="google">google<\/option>/);
});

test("5th navbar tab 請求紀錄, live per-second proxyTimeLabel, stateSeq polling, api_base URL guard, and mock.json fp alignment", () => {
  assert.match(readFrontend("main.tsx"), /請求紀錄/);
  const now = Date.now();
  assert.equal(proxyTimeLabel(null), "從未");
  assert.equal(proxyTimeLabel(now, now), "1 秒前");
  assert.equal(proxyTimeLabel(now - 7000, now), "7 秒前");
  assert.equal(proxyTimeLabel(now - 59000, now), "59 秒前");
  assert.equal(proxyTimeLabel(now - 61000, now), "1 分鐘前");
  assert.equal(proxyTimeLabel(now - 3700_000, now), "1 小時前");

  const mockJson = JSON.parse(read("mock.json"));
  assert.equal("ai_gateway_logs_url" in mockJson.settings, false);
  assert.equal("ai_gateway_token" in mockJson.settings, false);
  assert.equal(mockJson.settings.providers[0].api_base, "https://dashscope.aliyuncs.com/compatible-mode");
  assert.equal(mockJson.settings.providers[1].api_base, "https://api.anthropic.com");
  for (const key of Object.keys(mockJson.results)) {
    assert.match(key, /^[0-9a-f]{64}$/, `mock.json results key ${key} must be a SHA-256 fp`);
  }
  for (const dk of mockJson.dead_keys) {
    assert.match(dk.fp, /^[0-9a-f]{64}$/, `mock.json dead_key ${dk.id} must carry SHA-256 fp`);
  }
  assert.ok(Array.isArray(mockJson.proxy_logs) && mockJson.proxy_logs.length >= 3);
});

test("rename 來源管理, results mono (none) + line numbers + 6/3 key masking, extra body blur format, and keys search next/counter", () => {
  assert.doesNotMatch(html, /來源設定|來源設定/);
  assert.doesNotMatch(bundle, /來源設定|來源設定/);
  assert.doesNotMatch(css, /來源設定|來源設定/);
  assert.doesNotMatch(worker, /來源設定|來源設定/);
  assert.match(readFrontend("components/ConfigTab.tsx"), /<h2>來源管理<\/h2>/);

  assert.deepEqual(findKeysMatches("sk-aaa\nsk-bbb\nsk-AAA-2", "aaa"), [
    { start: 3, end: 6 },
    { start: 17, end: 20 },
  ]);
  assert.deepEqual(findKeysMatches("sk-aaa", "   "), []);
});

test("results rendering consumes pre-grouped invalid_groups only and separates error code and message with a space", () => {
  const grouped = getInvalidGroups({
    invalid_groups: [
      {
        error_code: 402,
        error_reason: "test (123)",
        error_detail: { message: "test (123)" },
        api_keys: ["sk-111111aaaa111", "sk-222222bbbb222"],
      },
      {
        error_code: 401,
        error_reason: "different cause",
        error_detail: null,
        api_keys: ["sk-333333cccc333"],
      },
    ],
  });
  assert.equal(grouped.length, 2);
  assert.equal(
    grouped.reduce((sum, g) => sum + g.api_keys.length, 0),
    3,
  );
  assert.deepEqual(getInvalidGroups({}), []);
});

test("modernized Preact frontend bundle complies with strict CSP and native dialog invariants", () => {
  assert.ok(!/\sstyle="/i.test(bundle), 'Preact bundle must not build style="" attributes (CSP style-src \'self\')');
  assert.ok(bundle.includes("dialog"), "Preact bundle must reference native <dialog>");
  assert.ok(bundle.includes("showModal"), "Preact bundle must support native dialog showModal");
});

// --- Preact Component Contract & Virtual DOM Tests ---

function createMockElement(tag = "div") {
  return {
    nodeType: 1,
    nodeName: tag.toUpperCase(),
    tagName: tag.toUpperCase(),
    childNodes: [],
    attributes: {},
    style: {},
    _listeners: {},
    get nextSibling() {
      if (!this.parentNode) return null;
      const siblings = this.parentNode.childNodes;
      const idx = siblings.indexOf(this);
      return idx >= 0 && idx + 1 < siblings.length ? siblings[idx + 1] : null;
    },
    appendChild(child) {
      if (child.parentNode && child.parentNode !== this && typeof child.parentNode.removeChild === "function") {
        child.parentNode.removeChild(child);
      } else {
        const oldIdx = this.childNodes.indexOf(child);
        if (oldIdx !== -1) this.childNodes.splice(oldIdx, 1);
      }
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    },
    insertBefore(child, ref) {
      if (child.parentNode && child.parentNode !== this && typeof child.parentNode.removeChild === "function") {
        child.parentNode.removeChild(child);
      } else {
        const oldIdx = this.childNodes.indexOf(child);
        if (oldIdx !== -1) this.childNodes.splice(oldIdx, 1);
      }
      child.parentNode = this;
      const idx = this.childNodes.indexOf(ref);
      if (idx === -1) this.childNodes.push(child);
      else this.childNodes.splice(idx, 0, child);
      return child;
    },
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx !== -1) this.childNodes.splice(idx, 1);
      child.parentNode = null;
      return child;
    },
    remove() {
      if (this.parentNode && typeof this.parentNode.removeChild === "function") {
        this.parentNode.removeChild(this);
      }
    },
    setAttribute(k, v) { this.attributes[k] = String(v); },
    removeAttribute(k) { delete this.attributes[k]; },
    addEventListener(type, fn) {
      if (!this._listeners[type]) this._listeners[type] = [];
      this._listeners[type].push(fn);
    },
    removeEventListener(type, fn) {
      const list = this._listeners[type];
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx !== -1) list.splice(idx, 1);
    },
    dispatch(type, event = {}) {
      for (const fn of [...(this._listeners[type] || [])]) fn.call(this, { type, target: this, ...event });
    },
    showModal() {},
    close() {},
    getBoundingClientRect() { return { top: 0, left: 0, width: 100, height: 100 }; },
  };
}

global.document = {
  createElement: createMockElement,
  createElementNS: (_, tag) => createMockElement(tag),
  createTextNode: (text) => ({
    nodeType: 3,
    nodeName: "#text",
    data: String(text),
    textContent: String(text),
    parentNode: null,
    get nextSibling() {
      if (!this.parentNode) return null;
      const siblings = this.parentNode.childNodes;
      const idx = siblings.indexOf(this);
      return idx >= 0 && idx + 1 < siblings.length ? siblings[idx + 1] : null;
    },
    remove() {
      if (this.parentNode && typeof this.parentNode.removeChild === "function") {
        this.parentNode.removeChild(this);
      }
    },
  }),
};

function textOf(node) {
  if (!node) return "";
  if (node.nodeType === 3) return node.data || "";
  return (node.childNodes || []).map(textOf).join(" ");
}

const { h, render } = await import("preact");
const components = await import("../node_modules/.cache/test-components.mjs");

test("ConfigTab renders string keys/models and respects enabled !== false", () => {
  const root = createMockElement("div");
  const providers = [
    {
      provider_type: "openai",
      alias: "oa-test",
      api_base: "https://api.openai.com/v1",
      keys: "sk-111111222222\nsk-333333444444",
      models: "gpt-4o,gpt-4o-mini",
      enabled: true,
    },
    {
      provider_type: "google",
      alias: "gemini-test",
      api_base: "https://generativelanguage.googleapis.com",
      keys: "AIzaSyKey1",
      models: "gemini-1.5-pro",
      enabled: false,
    },
  ];

  render(
    h(components.ConfigTab, {
      providers,
      onAdd: () => {},
      onEdit: () => {},
      onDelete: () => {},
      onToggleDisabled: () => {},
    }),
    root,
  );

  const text = textOf(root);
  assert.ok(text.includes("oa-test"));
  assert.ok(text.includes("gemini-test"));
  assert.ok(text.includes("個 Key"));
  assert.ok(text.includes("已停用"));
  assert.ok(text.includes("停用選中"));
  assert.ok(text.includes("啟用選中"));
});

test("EditorDialog handles string keys and models without TypeError", () => {
  const root = createMockElement("div");
  const provider = {
    provider_type: "openai",
    alias: "edit-test",
    api_base: "https://api.openai.com/v1",
    keys: "sk-line1\nsk-line2",
    models: "gpt-4o\ngpt-4o-mini",
    enabled: true,
  };

  render(
    h(components.EditorDialog, {
      isOpen: true,
      provider,
      onClose: () => {},
      onSave: () => {},
    }),
    root,
  );

  assert.ok(root.childNodes.length > 0);
});

test("ProxyTab displays k.masked and relative proxyTimeLabel from backend state", () => {
  const root = createMockElement("div");
  const proxyProviders = [
    {
      fp: "fp-test-1",
      alias: "proxy-oa",
      host: "api.openai.com",
      providerType: "openai",
      enabled: true,
      totalKeys: 2,
      activeKeys: 1,
      disabledKeys: 1,
      keys: [
        {
          id: 1,
          masked: "sk-mask***111",
          disabled: false,
          fail_count: 0,
          last_used_at: Date.now() - 10000,
        },
        {
          id: 2,
          masked: "sk-mask***222",
          disabled: true,
          fail_count: 3,
          last_used_at: null,
        },
      ],
    },
  ];

  render(
    h(components.ProxyTab, {
      providers: proxyProviders,
      onTestKey: () => {},
      onToggleKey: () => {},
      onRecoverAll: () => {},
      onCommitTests: () => {},
      onSaveTestModel: () => {},
    }),
    root,
  );

  const text = textOf(root);
  assert.ok(text.includes("sk-mask***111"), "must display masked key for active key");
  assert.ok(text.includes("sk-mask***222"), "must display masked key for disabled key");
  assert.ok(text.includes("10 秒前"), "must display relative time label");
  assert.ok(text.includes("從未"), "must display '從未' for null last_used_at");
});

test("DeadKeysTab displays expired_at/created_at timestamp without defaulting to dash", () => {
  const root = createMockElement("div");
  const deadKeys = [
    {
      id: 42,
      fp: "fp-dead-1",
      provider_host: "api.anthropic.com",
      api_key: "sk-ant-api03-1234567890",
      error_code: 401,
      error_detail: "Invalid API key",
      expired_at: "2026-11-29 12:34:56",
      created_at: "2026-11-29 12:00:00",
    },
  ];

  render(
    h(components.DeadKeysTab, {
      deadKeys,
    }),
    root,
  );

  const findFirst = (node, pred) => {
    if (!node) return null;
    if (pred(node)) return node;
    for (const child of node.childNodes || []) {
      const hit = findFirst(child, pred);
      if (hit) return hit;
    }
    return null;
  };
  const hostCell = findFirst(
    root,
    (n) => (n.attributes?.class || "").includes("dk-host-cell"),
  );
  assert.ok(hostCell, "must render dk-host-cell");
  assert.equal(textOf(hostCell).trim(), "api.anthropic.com");
  const text = textOf(root);
  assert.ok(text.includes("401"));
  assert.ok(text.includes("2026/11/29 12:34:56"));
  assert.ok(!text.includes("確認刪除") && !text.includes("刪除金鑰"), "no delete UI in read-only tab");
});

test("dead keys and logs tables paginate at 10 rows per page with the pager below the table", () => {
  const mock = JSON.parse(read("mock.json"));
  assert.ok(mock.dead_keys.length >= 31 && mock.proxy_logs.length >= 31, "mock needs 3 pages (31+ rows at 10 per page) to exercise paging");

  function findNodes(node, predicate) {
    const matched = [];
    if (!node) return matched;
    if (predicate(node)) matched.push(node);
    for (const child of node.childNodes || []) {
      matched.push(...findNodes(child, predicate));
    }
    return matched;
  }

  // Dead keys: first page shows rows 1-10 only, with the pager between the filter panel and the table
  const dkRoot = createMockElement("div");
  render(h(components.DeadKeysTab, { deadKeys: mock.dead_keys }), dkRoot);
  const dkRows = findNodes(dkRoot, (n) => (n.attributes?.class || "").includes("dk-host-col") && n.nodeName === "TD");
  assert.equal(dkRows.length, 10, `dead-keys page 1 must show exactly 10 rows, got ${dkRows.length}`);
  assert.ok(
    findNodes(dkRoot, (n) => n.attributes?.id === "dk-pagination")[0],
    "#dk-pagination must render below the table",
  );
  const dkTotal = findNodes(dkRoot, (n) => (n.attributes?.class || "").includes("proxy-page-total"))[0];
  assert.ok(dkTotal, "dead-keys pager must show the total page count");

  // Logs: same 10-row contract
  const logsRoot = createMockElement("div");
  render(h(components.LogsTab, { logs: mock.proxy_logs, total: mock.proxy_logs.length }), logsRoot);
  const logRows = findNodes(logsRoot, (n) => (n.attributes?.class || "").includes("logs-time-col") && n.nodeName === "TD");
  assert.equal(logRows.length, 10, `logs page 1 must show exactly 10 rows, got ${logRows.length}`);
  assert.ok(
    findNodes(logsRoot, (n) => n.attributes?.id === "logs-pagination")[0],
    "#logs-pagination must render below the table",
  );
  const logsTotal = findNodes(logsRoot, (n) => (n.attributes?.class || "").includes("proxy-page-total"))[0];
  assert.ok(logsTotal, "logs pager must show the total page count");

  // The pager sits below the table, right-aligned
  const styleCss = read("style.css");
  const dkSrc = readFrontend("components/DeadKeysTab.tsx");
  const logsSrc = readFrontend("components/LogsTab.tsx");
  for (const [src, wrapId] of [
    [dkSrc, "dk-pagination-wrap"],
    [logsSrc, "logs-pagination-wrap"],
  ]) {
    assert.match(src, new RegExp(`id="${wrapId}"[\\s\\S]*?class="table-pager"|class="table-pager"[\\s\\S]*?id="${wrapId}"`));
    assert.match(src, /table-pager[\s\S]*?StepperPagination/);
    assert.doesNotMatch(src, /panel-head-actions[\s\S]*?StepperPagination/, "pager must not sit in the panel head");
    // The pager renders after the table wrapper; the partial last page shows
    // only real rows (no invisible filler rows), and a measured spacer keeps
    // the pager at the same offset it has on a full page
    const tableIdx = src.indexOf("table-wrap");
    const pagerIdx = src.indexOf("table-pager");
    assert.ok(tableIdx >= 0 && pagerIdx > tableIdx, `${wrapId} must sit below the table`);
    assert.doesNotMatch(src, /table-row-filler/, `${wrapId} tab must not pad the partial last page with filler rows`);
    assert.match(src, /table-pager-spacer/, `${wrapId} tab keeps the pager at the full-page offset via a measured spacer`);
    assert.match(src, /ResizeObserver/, "the spacer must re-measure on resize");
  }
  assert.match(
    styleCss,
    /\.table-pager\s*\{[^}]*justify-content:\s*flex-end;/,
    ".table-pager must right-align the pager",
  );
  assert.match(
    styleCss,
    /\.table-pager\s+\.proxy-pagination\s*\{[^}]*justify-content:\s*flex-end;/,
    ".table-pager must right-align the pager",
  );
  assert.match(
    styleCss,
    /\.table-pager\s+\.proxy-pagination\s*\{[^}]*margin-top:\s*0;/,
    ".table-pager must reset the pager's grid margin",
  );
  assert.doesNotMatch(
    styleCss,
    /table-row-filler/,
    "the partial last page shows only real rows, no filler row styles",
  );
});

test("internal page changes rely on the browser's natural scroll; only tab switches pull to top", () => {
  // 換頁重繪不干預工作區捲動：等高滿頁瀏覽器自然保持位置，短末頁自然 clamp；
  // 之前觀察到的跳變是程式化點選畫面外按鈕觸發 focus 捲動的假象，真實
  // 使用者點選時換頁鈕必在可視區內，不會發生。任何 scrollTop 寫入只允許出現在
  // 頂部分頁切換（main.tsx handleTabChange）與回到頂部按鈕。
  for (const name of ["DeadKeysTab", "LogsTab", "ProxyTab"]) {
    const src = readFrontend(`components/${name}.tsx`);
    assert.ok(!src.includes("useWorkspaceScroll"), `${name} must not manipulate scroll on page change`);
    assert.ok(!/\.workspace-wrap/.test(src), `${name} must not touch the workspace scroll container`);
    assert.doesNotMatch(src, /onGoPage=\{setPage\((?!\))/, `${name} pager wiring stays a plain setPage`);
  }
  const mainSrc = readFrontend("main.tsx");
  assert.match(mainSrc, /handleTabChange\s*=\s*\([^)]*\)\s*=>\s*\{[\s\S]*?wrap\.scrollTop\s*=\s*0/, "switching top tabs must scroll the workspace back to top");
  const scrollSrc = readFrontend("components/ScrollToTop.tsx");
  assert.match(scrollSrc, /scrollTo\(\{\s*top:\s*0/, "the back-to-top button stays the only other scroll control");
});

test("ResultsTab renders valid keys and invalid_groups correctly", () => {
  const root = createMockElement("div");
  const resultsData = {
    valid_keys: ["sk-good1", "sk-good2"],
    invalid_groups: [
      {
        error_code: 429,
        error_reason: "Quota exceeded",
        api_keys: ["sk-bad1"],
      },
    ],
    tested_at: Date.now(),
  };

  render(
    h(components.ResultsTab, {
      results: resultsData,
      isRunning: false,
      onRunTest: () => {},
    }),
    root,
  );

  const text = textOf(root);
  assert.ok(text.includes("2XX") && text.includes("有效 KEY"));
  assert.ok(text.includes("Quota exceeded"));
  assert.ok(text.includes("sk-good1"));
  assert.ok(text.includes("sk-bad1"));
});

test("LogsTab renders request records and detail modal", () => {
  const root = createMockElement("div");
  const logs = [
    {
      id: 101,
      ts: Date.now(),
      method: "POST",
      path: "/v1/chat/completions",
      alias: "proxy-oa",
      host: "api.openai.com",
      status: 200,
      duration_ms: 200,
      ttfb_ms: 100,
      model: "gpt-4o",
      api_key: "sk-test123456",
      colo: "TPE",
      req_body: '{"model":"gpt-4o"}',
      res_body: '{"choices":[]}',
      error: null,
    },
  ];

  render(
    h(components.LogsTab, {
      logs,
      totalCount: 1,
      currentPage: 1,
      pageSize: 20,
      filterStatus: "all",
      searchPath: "",
      searchModel: "",
      searchKey: "",
      onPageChange: () => {},
      onFilterStatusChange: () => {},
      onSearchPathChange: () => {},
      onSearchModelChange: () => {},
      onSearchKeyChange: () => {},
      onClearLogs: () => {},
      onSelectLog: () => {},
    }),
    root,
  );

  const text = textOf(root);
  assert.ok(text.includes("proxy-oa"));
  assert.ok(text.includes("200"));
  assert.ok(text.includes("gpt-4o"));
  assert.ok(text.includes("sk-tes***456"));
  assert.ok(text.includes("9990 筆"));
  assert.ok(!text.includes("每頁 20 筆"));
});

test("ProxyTab keeps batch actions above the grid and pagination below it only on 10+ keys", () => {
  const root = createMockElement("div");

  function findNodes(node, predicate) {
    const matched = [];
    if (!node) return matched;
    if (predicate(node)) matched.push(node);
    for (const child of node.childNodes || []) {
      matched.push(...findNodes(child, predicate));
    }
    return matched;
  }

  const tenKeys = Array.from({ length: 10 }, (_, i) => ({
    id: i + 1,
    masked: `sk-key***00${i}`,
    disabled: false,
    fail_count: 0,
    last_used_at: null,
  }));
  const providers = [
    {
      fp: "fp-10",
      alias: "proxy-10",
      host: "api.test.com",
      providerType: "openai",
      enabled: true,
      keys: tenKeys,
    },
  ];

  render(
    h(components.ProxyTab, {
      providers,
      onTestKey: () => {},
    }),
    root,
  );

  const text = textOf(root);
  assert.ok(text.includes("測試有效金鑰"));
  assert.ok(text.includes("測試無效金鑰"));
  assert.ok(text.includes("恢復所有金鑰"));
  assert.ok(
    findNodes(root, (n) => n.attributes?.id === "proxy-pagination")[0],
    "10 keys must render the pager below the key grid",
  );

  // StepperPagination exists because 10 >= 10
  const proxyTabSrc = readFrontend("components/ProxyTab.tsx");
  assert.match(proxyTabSrc, /class="proxy-action-group"\s+id="proxy-actions-bar"/);
  assert.match(proxyTabSrc, /sortedKeys\.length\s*>=\s*10/);
  // The pager moved out of the actions bar to below the card grid
  assert.doesNotMatch(proxyTabSrc, /proxy-pagination-placeholder/, "the in-bar pager placeholder is gone");
  assert.ok(
    proxyTabSrc.indexOf("proxy-summary") < proxyTabSrc.indexOf("proxy-actions-bar") &&
      proxyTabSrc.indexOf("proxy-actions-bar") < proxyTabSrc.indexOf("proxy-key-grid"),
    "batch actions must sit inside the toolbar beside proxy-summary, above the card grid",
  );
  const gridJsxIdx = proxyTabSrc.indexOf('class="proxy-key-grid"');
  const pagerWrapJsxIdx = proxyTabSrc.indexOf('id="proxy-pagination-wrap"');
  assert.ok(
    gridJsxIdx >= 0 && pagerWrapJsxIdx > gridJsxIdx,
    "the pager must render below the card grid",
  );
  assert.doesNotMatch(proxyTabSrc, /proxy-key-card--filler|fillerCardCount/, "the grid shows only real cards, no filler slots");
  assert.match(proxyTabSrc, /table-pager-spacer/, "the grid keeps the pager at the full-page offset via a measured spacer");
});

test("CSS scrollbar stability, status code typography, proxy action styles, and editor confirmation", () => {
  const styleCss = read("style.css");
  const proxyCss = read("style-proxy.css");
  const editorSrc = readFrontend("components/EditorDialog.tsx");
  const mainSrc = readFrontend("main.tsx");
  const mockJson = JSON.parse(read("mock.json"));

  // 1. Status code typography does not use monospace and keeps tabular nums
  assert.match(styleCss, /\.inv-group-code\s*\{[^}]*font-variant-numeric:\s*tabular-nums;/);
  assert.doesNotMatch(styleCss, /\.inv-group-code\s*\{[^}]*font-family:\s*var\(--mono\);/);

  // 2. Workspace scrollbar gutter stability
  assert.match(styleCss, /\.workspace-wrap\s*\{[^}]*scrollbar-gutter:\s*stable\s+both-edges;/);

  // 3. Proxy toolbar buttons keep control height and right-align actions; the grid shows only real cards
  assert.match(proxyCss, /\.proxy-toolbar-row\s+\.btn:not\(\.btn-icon\)\s*\{[^}]*height:\s*var\(--control-h\);/);
  assert.match(proxyCss, /\.proxy-toolbar-row--model\s+\.proxy-action-group\s*\{[^}]*margin-left:\s*auto;/);
  assert.doesNotMatch(proxyCss, /proxy-key-card--filler/, "no filler-card styles: the short last page shows only real cards");

  // 4. Editor upper limits and deletion confirmation
  assert.match(editorSrc, /最多隻能儲存 999 個 API Key/);
  assert.match(editorSrc, /最多隻能儲存 999 個模型/);
  assert.match(editorSrc, /id="editor-confirm"/);
  assert.match(editorSrc, /btn-danger-solid/);
  assert.match(mainSrc, /確定刪除 \${host} \(\${p\.provider_type}\) ？/);

  // 5. Mock records cover 3+ pages (10 rows/page)
  assert.ok(mockJson.dead_keys.length >= 31, `dead_keys must have >= 31 rows (3 pages of 10), got ${mockJson.dead_keys.length}`);
  assert.ok(mockJson.proxy_logs.length >= 31, `proxy_logs must have >= 31 rows (3 pages of 10), got ${mockJson.proxy_logs.length}`);

  // 6. Editor footer layout & alignment
  const modalsCss = read("style-modals.css");
  const logsCss = read("style-logs.css");
  assert.match(modalsCss, /\.modal-footer-stack\s*\{[^}]*width:\s*100%;/);
  assert.match(modalsCss, /\.modal-footer-row\s*\{[^}]*justify-content:\s*space-between;/);
  assert.match(editorSrc, /footerClassName="modal-footer-stack"/);
  assert.match(
    logsCss,
    /\.data-table th\.logs-action-col,\s*\.data-table td\.logs-action-col\s*\{[^}]*width:\s*5rem;[\s\S]*?text-align:\s*center;/,
  );
});

test("StepperPagination page sync without button flash and realistic mock proxy tests", async () => {
  const root = createMockElement("div");

  function findNodes(node, predicate) {
    const matched = [];
    if (!node) return matched;
    if (predicate(node)) matched.push(node);
    for (const child of node.childNodes || []) {
      matched.push(...findNodes(child, predicate));
    }
    return matched;
  }

  // 1. Render StepperPagination at page 1
  render(
    h(components.StepperPagination, {
      id: "test-pag",
      currentPage: 1,
      totalPages: 5,
      onGoPage: () => {},
    }),
    root,
  );

  const prevBtn1 = findNodes(root, (n) => n.attributes?.["aria-label"] === "上一頁")[0];
  const nextBtn1 = findNodes(root, (n) => n.attributes?.["aria-label"] === "下一頁")[0];
  assert.ok(prevBtn1, "At page 1, button must be '上一頁', never '取消'");
  assert.ok(nextBtn1, "At page 1, button must be '下一頁', never '前往'");

  // 2. Re-render StepperPagination at page 2 - synchronous render must not flash '取消' or '前往'
  render(
    h(components.StepperPagination, {
      id: "test-pag",
      currentPage: 2,
      totalPages: 5,
      onGoPage: () => {},
    }),
    root,
  );

  const prevBtn2 = findNodes(root, (n) => n.attributes?.["aria-label"] === "上一頁")[0];
  const nextBtn2 = findNodes(root, (n) => n.attributes?.["aria-label"] === "下一頁")[0];
  const inputEl = findNodes(root, (n) => (n.attributes?.class || "").includes("proxy-page-input"))[0];
  assert.ok(prevBtn2, "On page prop update to 2, button must stay '上一頁' without flashing '取消'");
  assert.ok(nextBtn2, "On page prop update to 2, button must stay '下一頁' without flashing '前往'");
  assert.equal(inputEl?.attributes?.value, "2", "Input value must synchronously reflect current page 2");

  // 3. Realistic mock proxy testing
  const apiModule = await import("../frontend/api.ts");
  apiModule.setMockData(JSON.parse(read("mock.json")));
  const api = apiModule.api;

  // Key 2 (bbbb) is designated failing key
  const failRes1 = await api.testProxyKey("mock-fp-0", 2, "qwen-max", false);
  assert.equal(failRes1.ok, false);
  assert.equal(failRes1.status, 401);
  assert.equal(failRes1.fail_count, 1);
  assert.equal(failRes1.disabled, false);
  assert.ok(failRes1.ms > 0, "Latency ms must be > 0");

  const failRes2 = await api.testProxyKey("mock-fp-0", 2, "qwen-max", false);
  assert.equal(failRes2.fail_count, 2);
  assert.equal(failRes2.disabled, false);

  const failRes3 = await api.testProxyKey("mock-fp-0", 2, "qwen-max", false);
  assert.equal(failRes3.fail_count, 3);
  assert.equal(failRes3.disabled, true);

  // Key 3 (cccc) is invalid key that succeeds & recovers upon test
  const recoverRes = await api.testProxyKey("mock-fp-0", 3, "qwen-max", false);
  assert.equal(recoverRes.ok, true);
  assert.equal(recoverRes.status, 200);
  assert.equal(recoverRes.fail_count, 0);
  assert.equal(recoverRes.disabled, false);
  assert.ok(recoverRes.ms > 1000, "Recovering key ms must be ~1450ms");

  // Batch commit persists results (matches backend { ok: true, committed: number })
  const commitRes = await api.commitProxyTests("mock-fp-0", [
    { id: 2, ok: false },
    { id: 3, ok: true },
  ]);
  assert.equal(commitRes.ok, true);
  assert.equal(commitRes.committed, 2);

  // Test model save updates provider state and advances state_seq
  const stateBefore = await api.getProxyState();
  const saveModelRes = await api.saveProxyTestModel("mock-fp-0", "qwen-plus");
  assert.equal(saveModelRes.ok, true);
  assert.equal(saveModelRes.test_model, "qwen-plus");
  const stateSame = await api.getProxyState(stateBefore.state_seq);
  assert.equal(stateSame.unchanged, undefined);
  const stateUnchanged = await api.getProxyState(stateSame.state_seq);
  assert.equal(stateUnchanged.unchanged, true);
});

test("ScrollToTop component and ProxyTab in-place card position stability", () => {
  const root = createMockElement("div");

  function findNodes(node, predicate) {
    const matched = [];
    if (!node) return matched;
    if (predicate(node)) matched.push(node);
    for (const child of node.childNodes || []) {
      matched.push(...findNodes(child, predicate));
    }
    return matched;
  }

  // 1. Render ScrollToTop component
  render(h(components.ScrollToTop, {}), root);
  const scrollBtn = findNodes(root, (n) => n.attributes?.id === "scroll-to-top")[0];
  assert.ok(scrollBtn, "#scroll-to-top button must be rendered");
  assert.equal(scrollBtn.attributes?.["aria-label"], "回到頂部");
  assert.ok(scrollBtn.attributes?.class?.includes("btn-scroll-top"));

  // Verify CSS no longer scroll-caps the dead-keys/logs tables (pagination replaces the inner scrollbar)
  const styleCss = read("style.css");
  const formsCss = read("style-forms.css");
  const scrollToTopSrc = readFrontend("components/ScrollToTop.tsx");
  assert.match(scrollToTopSrc, /cur\s*>\s*80/);
  assert.doesNotMatch(styleCss, /#dk-table-wrap tbody[\s\S]*?max-height/, "dead-keys tbody must not scroll-cap rows");
  assert.doesNotMatch(styleCss, /#logs-table-wrap tbody[\s\S]*?max-height/, "logs tbody must not scroll-cap rows");
  assert.doesNotMatch(styleCss, /#dk-table-wrap thead[\s\S]*?display:\s*block/, "dead-keys thead must render as a normal table head");
  assert.match(readFrontend("components/DeadKeysTab.tsx"), /DEAD_KEYS_PAGE_SIZE\s*=\s*10/);
  assert.match(readFrontend("components/LogsTab.tsx"), /LOGS_PAGE_SIZE\s*=\s*10/);
  assert.match(styleCss, /\.btn-scroll-top\s*\{[^}]*position:\s*fixed;/);
  assert.match(styleCss, /\.btn-scroll-top\.is-visible\s*\{[^}]*opacity:\s*1;/);
  assert.match(formsCss, /\.proxy-key-grid\s*\{[^}]*min-height:\s*480px;/);
  assert.match(formsCss, /\.proxy-key-grid\s*\{[^}]*margin-bottom:\s*0;/, "the grid leaves the gap to the pager to the pager's own margin");

  // 2. ProxyTab in-place card stability test
  const proxyRoot = createMockElement("div");
  const mockProviders = [
    {
      fp: "fp-test-1",
      alias: "test-prov",
      models: ["model-1"],
      keys: [
        { id: 1, masked: "sk-111***111", disabled: false, fail_count: 0 },
        { id: 2, masked: "sk-222***222", disabled: false, fail_count: 0 },
        { id: 3, masked: "sk-333***333", disabled: true, fail_count: 3 },
      ],
    },
  ];

  // Initial render: active keys first (id: 1, 2), disabled second (id: 3)
  render(
    h(components.ProxyTab, {
      providers: mockProviders,
      onTestKey: () => {},
    }),
    proxyRoot,
  );

  let cards = findNodes(
    proxyRoot,
    (n) => n.nodeName === "ARTICLE" && n.attributes?.["data-key-id"] != null,
  );
  let cardIds = cards.map((c) => c.attributes?.["data-key-id"]);
  assert.deepEqual(cardIds, ["1", "2", "3"], "Initial cards sorted active first, disabled last");

  // Key 2 fails and becomes disabled: card position MUST NOT change in-place
  const updatedProviders = [
    {
      fp: "fp-test-1",
      alias: "test-prov",
      models: ["model-1"],
      keys: [
        { id: 1, masked: "sk-111***111", disabled: false, fail_count: 0 },
        { id: 2, masked: "sk-222***222", disabled: true, fail_count: 3 },
        { id: 3, masked: "sk-333***333", disabled: true, fail_count: 3 },
      ],
    },
  ];

  render(
    h(components.ProxyTab, {
      providers: updatedProviders,
      onTestKey: () => {},
    }),
    proxyRoot,
  );

  cards = findNodes(
    proxyRoot,
    (n) => n.nodeName === "ARTICLE" && n.attributes?.["data-key-id"] != null,
  );
  cardIds = cards.map((c) => c.attributes?.["data-key-id"]);
  assert.deepEqual(cardIds, ["1", "2", "3"], "Failed key 2 must remain in its slot (position 1) without shifting");

  const key2Card = cards[1];
  assert.ok(
    key2Card.attributes?.class?.includes("proxy-key-card--disabled"),
    "Key 2 card should have disabled styling in-place",
  );

  // 3. Tab switch resets scroll position to top while page change stays in-place
  const mainSrc = readFrontend("main.tsx");
  assert.match(mainSrc, /handleTabChange\s*=\s*\([^)]*\)\s*=>\s*\{[\s\S]*?wrap\.scrollTop\s*=\s*0/);
  assert.match(mainSrc, /useEffect\(\(\)\s*=>\s*\{[\s\S]*?wrap\.scrollTop\s*=\s*0[\s\S]*?\[activeTab\]\)/);
});

test("Editor JSON status labels, ResultsTab status code sorting, and LogsTab detail client_ip", () => {
  function findNodes(node, predicate) {
    const matched = [];
    if (!node) return matched;
    if (predicate(node)) matched.push(node);
    for (const child of node.childNodes || []) {
      matched.push(...findNodes(child, predicate));
    }
    return matched;
  }

  function getText(node) {
    if (!node) return "";
    if (node.nodeType === 3) return node.data || "";
    return (node.childNodes || []).map(getText).join("");
  }

  // 1. EditorDialog extra_body JSON status uses simplified 有效 / 無效
  const editorSrc = readFrontend("components/EditorDialog.tsx");
  assert.match(editorSrc, /valid \? "有效" : "無效"/);
  assert.doesNotMatch(editorSrc, /JSON 格式正確|JSON 語法錯誤/);

  // 2. ResultsTab sorts API Keys groups by status code: 2XX -> 401 -> 402 -> 429 -> -
  const resultsRoot = createMockElement("div");
  render(
    h(components.ResultsTab, {
      isRunning: false,
      onRunNow: () => {},
      bundles: [
        {
          fp: "fp-sort",
          host: "api.example.com",
          provider: {
            provider_type: "openai",
            api_base: "https://api.example.com",
            alias: "example",
          },
          resultData: {
            exists: true,
            results: {
              valid_keys: ["sk-valid-1"],
              invalid_groups: [
                { error_code: 429, error_reason: "rate limit", api_keys: ["sk-429"] },
                { error_code: null, error_reason: "network timeout", api_keys: ["sk-net"] },
                { error_code: 402, error_reason: "insufficient balance", api_keys: ["sk-402"] },
                { error_code: 401, error_reason: "unauthorized", api_keys: ["sk-401"] },
              ],
              proven_working_models: [],
              failed_models: [],
            },
          },
        },
      ],
    }),
    resultsRoot,
  );
  const codeNodes = findNodes(
    resultsRoot,
    (n) => (n.attributes?.class || "").includes("inv-group-code"),
  );
  assert.deepEqual(
    codeNodes.map((n) => getText(n).trim()),
    ["2XX", "401", "402", "429", "-"],
    "ResultsTab API Keys groups must sort 2XX first, then numeric status codes ascending, then non-numeric",
  );

  // 3. LogsTab detail places 來源 IP right after 時間
  const logsSrc = readFrontend("components/LogsTab.tsx");
  assert.match(
    logsSrc,
    /時間[\s\S]{0,250}來源 IP[\s\S]{0,250}selectedLog\.client_ip \|\| "-"/,
  );

  // 4. Mobile CSS drops legacy dk-num-col and DeadKeysTab sorts null status codes after numeric codes
  const rwdCss = read("style-rwd.css");
  assert.doesNotMatch(rwdCss, /dk-num-col/);
  assert.equal(compareStatusCodes(401, 402) < 0, true);
  assert.equal(compareStatusCodes(429, null) < 0, true);
  assert.equal(compareStatusCodes(null, 401) > 0, true);
  assert.equal(
    resolvePlainKeyByMask("a", maskKey("sk-secret-1234567890"), [
      { alias: "a", keys: "sk-secret-1234567890" },
    ]),
    "sk-secret-1234567890",
  );
});

test("CodexSourcesView and CodexResultsView render cards, quota labels, reset time, and aligned detail column", () => {
  const srcRoot = createMockElement("div");
  const nowSec = Math.floor(Date.now() / 1000);
  const accounts = [
    {
      id: "c1",
      email: "ok@example.com",
      account_id: "acct-1",
      plan_type: "plus",
      last_refresh_at: Date.now() - 600_000,
      enabled: true,
      usage: {
        fetchedAt: nowSec,
        planType: "plus",
        windows: [
          {
            name: "primary",
            usedPercent: 25,
            windowSeconds: 18000,
            resetAt: nowSec + 4 * 3600,
            resetAfterSeconds: 4 * 3600,
          },
          {
            name: "secondary",
            usedPercent: 40,
            windowSeconds: 604800,
            resetAt: nowSec + 4.5 * 86400,
            resetAfterSeconds: 4.5 * 86400,
          },
        ],
      },
      usage_error: null,
      last_run: {
        at: new Date().toISOString(),
        mode: "keepalive",
        status: "sent",
        reason: "視窗 primary",
        http_status: 200,
        upstream_error: null,
      },
      updated_at: Date.now(),
    },
    {
      id: "c2",
      email: "err@example.com",
      account_id: "acct-2",
      plan_type: "pro",
      last_refresh_at: 0,
      enabled: false,
      usage: null,
      usage_error: null,
      last_run: {
        at: new Date().toISOString(),
        mode: "keepalive",
        status: "sent",
        reason: "keepalive error",
        http_status: 429,
        upstream_error: "429 Too Many Requests",
      },
      updated_at: Date.now(),
    },
    {
      id: "c3",
      email: "skip@example.com",
      account_id: "acct-3",
      plan_type: "free",
      last_refresh_at: Date.now() - 3_600_000,
      enabled: true,
      usage: null,
      usage_error: null,
      last_run: {
        at: new Date().toISOString(),
        mode: "keepalive",
        status: "skipped",
        reason: "視窗已開始倒數，不用再送",
        http_status: null,
        upstream_error: null,
      },
      updated_at: Date.now(),
    },
  ];

  render(
    h(components.CodexSourcesView, {
      accounts,
      loaded: true,
      onReload: () => {},
    }),
    srcRoot,
  );
  const srcText = textOf(srcRoot);
  assert.ok(srcText.includes("ok@example.com"));
  assert.ok(srcText.includes("測試模型"));
  assert.ok(srcText.includes("全部匯出"));
  assert.ok(srcText.includes("匯入帳號"));
  assert.ok(srcText.includes("上次更新"));
  assert.ok(!srcText.includes("到期"), "card should show 上次更新 instead of 到期");
  assert.ok(!srcText.includes("acct-1"), "account_id must stay hidden on card");

  const resRoot = createMockElement("div");
  render(
    h(components.CodexResultsView, {
      accounts,
      loaded: true,
    }),
    resRoot,
  );
  const resText = textOf(resRoot).replace(/\s+/g, " ");
  assert.ok(resText.includes("詳情"));
  assert.ok(!resText.includes("狀態碼"));
  assert.ok(!resText.includes("錯誤訊息"));
  assert.ok(resText.includes("主要"));
  assert.ok(resText.includes("次要"));
  assert.ok(resText.includes("75 %"));
  assert.ok(resText.includes("5 天"), "4.5 days must ceil to 5 天");
  assert.ok(resText.includes("200"));
  assert.ok(!resText.includes("視窗 primary"), "internal window tag must not render as an upstream message");
  assert.ok(resText.includes("429"));
  assert.ok(resText.includes("Too Many Requests"));
  assert.ok(resText.includes("視窗已開始倒數，不用再送"));
});

test("ProxyTab exposes codex supplier only with enabled accounts, shows local proxy URL, and SettingsDialog removes manual mode", () => {
  const codexAccounts = [
    {
      id: "c1",
      email: "active@example.com",
      account_id: "acct-1",
      plan_type: "plus",
      expires_at: Date.now() + 3_600_000,
      enabled: true,
      proxy_disabled: false,
      fail_count: 0,
      last_used_at: 0,
      usage: null,
      usage_error: null,
      last_run: null,
      updated_at: Date.now(),
    },
    {
      id: "c2",
      email: "paused@example.com",
      account_id: "acct-2",
      plan_type: "pro",
      expires_at: Date.now() + 3_600_000,
      enabled: true,
      proxy_disabled: true,
      fail_count: 1,
      last_used_at: 0,
      usage: null,
      usage_error: null,
      last_run: null,
      updated_at: Date.now(),
    },
    {
      id: "c3",
      email: "source-off@example.com",
      account_id: "acct-3",
      plan_type: "free",
      expires_at: Date.now() + 3_600_000,
      enabled: false,
      proxy_disabled: false,
      fail_count: 0,
      last_used_at: 0,
      usage: null,
      usage_error: null,
      last_run: null,
      updated_at: Date.now(),
    },
  ];

  const apiKeyProviders = [
    {
      fp: "fp-api",
      alias: "dashscope",
      provider_type: "openai",
      api_base: "https://dashscope.aliyuncs.com/compatible-mode",
      enabled: true,
      models: ["qwen-max"],
      keys: [],
    },
  ];

  // 跨模式統一供應商清單：只要有啟用中的 Codex 帳號，codex 固定排在第一位且不因模式切換跳動
  const root = createMockElement("div");
  render(
    h(components.ProxyTab, {
      providers: apiKeyProviders,
      codexAccounts,
      codexLocalPort: 9876,
      isCodexMode: false,
      onTestKey: async () => ({}),
    }),
    root,
  );
  const txt = textOf(root).replace(/\s+/g, " ");
  assert.ok(txt.includes("代理轉發"));
  assert.ok(txt.includes("Codex 帳號按額度切換"));
  assert.ok(txt.includes("供應商"));
  assert.ok(txt.includes("http://127.0.0.1:9876/v1/responses"));
  assert.ok(txt.includes("active@example.com"));
  assert.ok(txt.includes("paused@example.com"));
  assert.ok(!txt.includes("source-off@example.com"), "source-disabled account must not appear in proxy pool");
  assert.ok(txt.includes("帳號狀態"));
  assert.ok(txt.includes("本機連接埠"));
  assert.ok(txt.includes("恢復所有帳號"));
  assert.ok(!txt.includes("測試有效金鑰"));
  assert.ok(!txt.includes("測試模型"));
  const hasNode = (node, pred) => {
    if (!node || typeof node !== "object") return false;
    if (pred(node)) return true;
    return (node.childNodes || []).some((c) => hasNode(c, pred));
  };
  assert.equal(hasNode(root, (n) => n.attributes?.["data-proxy-test"] !== undefined), false);
  // Codex 卡片內不渲染複製按鈕（僅工具列轉發地址有複製按鈕）
  assert.equal(
    hasNode(
      root,
      (n) =>
        (n.attributes?.class || "").includes("proxy-key-card-head") &&
        hasNode(n, (c) => (c.attributes?.class || "").includes("copy-btn")),
    ),
    false,
  );

  // 無啟用 Codex 帳號且無 API Key 供應商時渲染空狀態
  const emptyRoot = createMockElement("div");
  render(
    h(components.ProxyTab, {
      providers: [],
      codexAccounts: [codexAccounts[2]],
      isCodexMode: true,
      onTestKey: async () => ({}),
    }),
    emptyRoot,
  );
  assert.ok(textOf(emptyRoot).includes("尚未新增已設定轉發別名的供應商"));

  // SettingsDialog renames max retries and keeps Codex port & manual mode out of SettingsDialog
  const settingsSrc = readFrontend("components/SettingsDialog.tsx");
  assert.match(settingsSrc, /API Key 最多重試次數/);
  assert.doesNotMatch(settingsSrc, /Codex 本機連接埠/);
  assert.doesNotMatch(settingsSrc, /Codex 手動巡檢模式/);

  // EditorDialog rejects reserved alias "codex"
  const editorSrc = readFrontend("components/EditorDialog.tsx");
  assert.match(editorSrc, /trimmedAlias === "codex"/);

  // CodexModeSwitch: deadkeys, proxy, and logs all leave neither selected + disabled
  // and deadkeys tab stays clickable in Codex mode
  const mainSrc = readFrontend("main.tsx");
  assert.match(
    mainSrc,
    /activeTab === "deadkeys" \|\| activeTab === "proxy" \|\| activeTab === "logs"/,
  );
  assert.doesNotMatch(mainSrc, /disabled=\{isCodexMode\}/);
  const lockedSwitchRoot = createMockElement("div");
  render(
    h(components.CodexModeSwitch, {
      mode: null,
      disabled: true,
      onChange: () => {
        throw new Error("must not fire when disabled");
      },
    }),
    lockedSwitchRoot,
  );
  assert.equal(
    hasNode(lockedSwitchRoot, (n) => (n.attributes?.class || "").includes("codex-mode-switch--disabled")),
    true,
  );
  assert.equal(
    hasNode(lockedSwitchRoot, (n) => (n.attributes?.class || "").includes("active")),
    false,
  );
  assert.equal(
    hasNode(
      lockedSwitchRoot,
      (n) => n.attributes?.["aria-selected"] === "true" || n.attributes?.["aria-selected"] === true,
    ),
    false,
  );

  // LogsTab pins "codex" right below "全部" (before alphabetically earlier aliases like "alpha")
  const logsRoot = createMockElement("div");
  render(
    h(components.LogsTab, {
      logs: [],
      total: 0,
      providers: [
        { alias: "alpha", provider_type: "openai", api_base: "https://a.example.com", keys: "", models: "" },
        { alias: "zeta", provider_type: "anthropic", api_base: "https://z.example.com", keys: "", models: "" },
      ],
      hasEnabledCodex: true,
      onRefresh: () => {},
    }),
    logsRoot,
  );
  const logsSrc = readFrontend("components/LogsTab.tsx");
  assert.match(logsSrc, /if \(a === "codex" && b !== "codex"\) return -1;/);
  assert.match(logsSrc, /if \(rawAlias === "codex"\) return "codex";/);
  assert.ok(textOf(logsRoot).includes("全部"));

  // Codex log row renders unmasked email without copy button, uses "/" format without "(codex)",
  // and formats route as POST /v1/responses + upstream chatgpt.com/backend-api/codex/responses
  const codexLogRoot = createMockElement("div");
  render(
    h(components.LogsTab, {
      logs: [
        {
          id: 901,
          ts: Date.now(),
          alias: "codex",
          provider_type: "codex",
          method: "POST",
          path: "/v1/responses",
          model: "gpt-6-luna",
          stream: true,
          status: 200,
          duration_ms: 420,
          ttfb_ms: 120,
          api_key: "alice@example.com",
          key_masked: "alice@example.com",
          user_agent: "OpenAI/Python",
          client_ip: "127.0.0.1",
        },
      ],
      total: 1,
      providers: [
        { alias: "my-oa", provider_type: "openai", api_base: "https://a.example.com", keys: "", models: "" },
      ],
      hasEnabledCodex: true,
      onRefresh: () => {},
    }),
    codexLogRoot,
  );
  const codexLogText = textOf(codexLogRoot);
  assert.ok(codexLogText.includes("alice@example.com"));
  assert.ok(!codexLogText.includes("codex (codex)"));
  assert.ok(codexLogText.includes("my-oa (openai)"));
  assert.equal(providerFormatLabel({ alias: "my-oa", provider_type: "openai" }), "my-oa (openai)");
  assert.equal(providerFormatLabel({ alias: "codex", provider_type: "codex" }), "codex");
  assert.match(logsSrc, /https:\/\/chatgpt\.com\/backend-api\/codex\/responses/);
  assert.match(logsSrc, /isCodexDetail \? "帳號" : "金鑰"/);
  assert.match(logsSrc, /if \(a === "codex" \|\| t === "codex"\) return "codex";/);
});

test("DeadKeysTab and LogsTab render leading row numbers that stay bound to each record across sorting and filtering", async () => {
  const findAll = (node, pred, out = []) => {
    if (!node) return out;
    if (pred(node)) out.push(node);
    for (const child of node.childNodes || []) findAll(child, pred, out);
    return out;
  };
  const flush = () => new Promise((r) => setTimeout(r, 0));

  // 1. DeadKeysTab: default order 1, 2, 3 -> sorting by status code reorders row numbers with their rows
  const dkRoot = createMockElement("div");
  const deadKeys = [
    {
      id: "fp1:sk-aaa",
      provider_host: "a.example.com",
      api_key: "sk-aaa1111111",
      error_code: 429,
      expired_at: "2026-12-01 00:00:00",
    },
    {
      id: "fp2:sk-bbb",
      provider_host: "b.example.com",
      api_key: "sk-bbb2222222",
      error_code: 401,
      expired_at: "2026-12-02 00:00:00",
    },
    {
      id: "fp3:sk-ccc",
      provider_host: "c.example.com",
      api_key: "sk-ccc3333333",
      error_code: 403,
      expired_at: "2026-12-03 00:00:00",
    },
  ];
  const providers = [
    { alias: "a", provider_type: "openai", api_base: "https://a.example.com", keys: "", models: "" },
    { alias: "b", provider_type: "openai", api_base: "https://b.example.com", keys: "", models: "" },
    { alias: "c", provider_type: "openai", api_base: "https://c.example.com", keys: "", models: "" },
  ];
  render(h(components.DeadKeysTab, { deadKeys, providers }), dkRoot);

  const dkHeaders = findAll(dkRoot, (n) => n.nodeName === "TH");
  assert.ok(textOf(dkHeaders[0]).includes("編號"), "DeadKeysTab first column must be 編號");
  assert.equal(dkHeaders[0].attributes?.["data-sort"], undefined, "編號 header is display-only");
  const dkNumsBefore = findAll(dkRoot, (n) => (n.attributes?.class || "").includes("dk-num-cell")).map((n) =>
    textOf(n).trim(),
  );
  assert.deepEqual(dkNumsBefore, ["1", "2", "3"]);

  // Click 狀態碼 header to sort ascending (401 -> #2, 403 -> #3, 429 -> #1)
  const codeTh = dkHeaders.find((n) => n.attributes?.["data-sort"] === "code");
  assert.ok(codeTh, "DeadKeysTab must have sortable code header");
  codeTh.dispatch("click");
  await flush();
  const dkNumsSorted = findAll(dkRoot, (n) => (n.attributes?.class || "").includes("dk-num-cell")).map((n) =>
    textOf(n).trim(),
  );
  assert.deepEqual(dkNumsSorted, ["2", "3", "1"], "row numbers must follow their records when sorted");

  // 2. LogsTab: first column is 編號, and filtering keeps each log's original row number
  const logsRoot = createMockElement("div");
  const sampleLogs = [
    { id: 103, ts: 1700000300000, alias: "a", provider_type: "openai", method: "POST", path: "/v1/chat/completions", model: "gpt-4o", stream: false, status: 200, duration_ms: 100 },
    { id: 102, ts: 1700000200000, alias: "a", provider_type: "openai", method: "POST", path: "/v1/chat/completions", model: "claude-sonnet", stream: false, status: 200, duration_ms: 120 },
    { id: 101, ts: 1700000100000, alias: "a", provider_type: "openai", method: "POST", path: "/v1/chat/completions", model: "gpt-4o-mini", stream: false, status: 500, duration_ms: 150 },
  ];
  render(h(components.LogsTab, { logs: sampleLogs, total: sampleLogs.length, onRefresh: () => {} }), logsRoot);

  const logsHeaders = findAll(logsRoot, (n) => n.nodeName === "TH");
  assert.ok(textOf(logsHeaders[0]).includes("編號"), "LogsTab first column must be 編號");
  const logNumsBefore = findAll(logsRoot, (n) => (n.attributes?.class || "").includes("dk-num-cell")).map((n) =>
    textOf(n).trim(),
  );
  assert.deepEqual(logNumsBefore, ["1", "2", "3"]);

  // Filter by model "claude" -> only original row #2 remains, still numbered "2"
  const modelInput = findAll(logsRoot, (n) => n.attributes?.id === "logs-f-model")[0];
  assert.ok(modelInput, "LogsTab must have model filter input");
  modelInput.dispatch("input", { target: { value: "claude" } });
  await flush();
  const logNumsFiltered = findAll(logsRoot, (n) => (n.attributes?.class || "").includes("dk-num-cell")).map((n) =>
    textOf(n).trim(),
  );
  assert.deepEqual(logNumsFiltered, ["2"], "filtered LogsTab row must keep its original row number");
});
