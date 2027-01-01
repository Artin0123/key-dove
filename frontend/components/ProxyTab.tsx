import { useState, useEffect, useLayoutEffect, useRef } from "preact/hooks";
import {
  maskKey,
  splitModels,
  proxyTimeLabel,
  proxyTimeTitle,
  formatProxyTestDuration,
  formatProxyTestError,
  providerFormatLabel,
  resolvePlainKeyByMask,
} from "../../shared/utils";
import {
  showProxyToast,
  dismissProxyToast,
  PROXY_TOAST_OK_MS,
  PROXY_TOAST_FAIL_MS,
  PROXY_TOAST_FADE_MS,
} from "../toast";
import { CustomSelect } from "./CustomSelect";
import { Tooltip } from "./Tooltip";
import { CopyButton } from "./CopyButton";
import { StepperPagination } from "./StepperPagination";
import type {
  CodexAccount,
  ProxyProviderState,
  ProviderConfig,
} from "../../shared/types";

export const CODEX_PROXY_FP = "__codex__";
const DEFAULT_CODEX_LOCAL_PORT = 18787;

export interface ProxyTabProps {
  providers: ProxyProviderState[];
  configuredProviders?: ProviderConfig[];
  codexAccounts?: CodexAccount[];
  codexLocalPort?: number;
  isCodexMode?: boolean;
  proxyEnabled?: boolean;
  proxyMessage?: string;
  onRefresh?: () => void;
  onPollState?: () => Promise<any> | void;
  onSaveTestModel?: (fp: string, model: string) => Promise<any>;
  onTestKey: (
    fp: string,
    id: number,
    model: string,
    fromBatch?: boolean,
    signal?: AbortSignal,
  ) => Promise<any>;
  onDisableKey?: (fp: string, id: number) => Promise<any>;
  onRecoverKey?: (fp: string, id?: number, all?: boolean) => Promise<any>;
  onDisableCodexAccount?: (id: string) => Promise<any>;
  onRecoverCodexAccount?: (id?: string, all?: boolean) => Promise<any>;
  onSaveCodexLocalPort?: (port: number) => Promise<any>;
  onCommitTests?: (fp: string, results: any) => Promise<any>;
  onBatchTest?: (
    fp: string,
    mode: "active" | "disabled",
    model: string,
  ) => Promise<any>;
  onRecoverAll?: (fp: string) => Promise<any>;
  onToggleKey?: (fp: string, id: number, disable: boolean) => Promise<any>;
  onToast?: (
    msg: string,
    options?:
      | {
          type?: "ok" | "fail" | "info";
          duration?: number;
          pending?: boolean;
          onClose?: () => void;
        }
      | "ok"
      | "fail"
      | "info",
  ) => any;
  onDismissToast?: (toast: any) => void;
}

const PROXY_PAGE_SIZE = 9;
const DEFAULT_BATCH_CONCURRENCY = 2;

function resolveBatchConcurrency(
  alias: string,
  configuredProviders: ProviderConfig[],
): number {
  const trimmedAlias = alias.trim();
  const matched = trimmedAlias
    ? configuredProviders.find(
        (p) => p && String(p.alias || "").trim() === trimmedAlias,
      )
    : undefined;
  const raw = Number(matched?.max_concurrency);
  if (Number.isInteger(raw) && raw >= 1) {
    return Math.min(raw, 20);
  }
  return DEFAULT_BATCH_CONCURRENCY;
}

async function runWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results: R[] = [];
  let nextIdx = 0;
  const runners = Array.from({ length: limit }, async () => {
    while (nextIdx < items.length) {
      if (signal?.aborted) break;
      const idx = nextIdx++;
      const res = await worker(items[idx]);
      if (signal?.aborted) break;
      results[idx] = res;
    }
  });
  await Promise.all(runners);
  return results;
}

export function ProxyTab({
  providers,
  configuredProviders = [],
  codexAccounts = [],
  codexLocalPort = DEFAULT_CODEX_LOCAL_PORT,
  isCodexMode = false,
  proxyEnabled = true,
  proxyMessage = "",
  onRefresh,
  onPollState,
  onSaveTestModel,
  onTestKey,
  onDisableKey,
  onRecoverKey,
  onDisableCodexAccount,
  onRecoverCodexAccount,
  onSaveCodexLocalPort,
  onCommitTests,
  onBatchTest,
  onRecoverAll,
  onToggleKey,
  onToast,
  onDismissToast,
}: ProxyTabProps) {
  const validProviders = providers.filter((p) => p && p.alias);
  const enabledCodexAccounts = codexAccounts.filter((a) => a && a.enabled);
  const safePort =
    Number.isInteger(codexLocalPort) && codexLocalPort >= 1 && codexLocalPort <= 65535
      ? codexLocalPort
      : DEFAULT_CODEX_LOCAL_PORT;
  const [portDraft, setPortDraft] = useState<string>(String(safePort));
  useEffect(() => {
    setPortDraft(String(safePort));
  }, [safePort]);
  const trimmedPort = portDraft.trim();
  const parsedDraftPort = /^\d+$/.test(trimmedPort)
    ? Number.parseInt(trimmedPort, 10)
    : Number.NaN;
  const effectivePort =
    Number.isInteger(parsedDraftPort) && parsedDraftPort >= 1 && parsedDraftPort <= 65535
      ? parsedDraftPort
      : safePort;
  const codexProxyUrl = `http://127.0.0.1:${effectivePort}/v1/responses`;
  const codexProvider: ProxyProviderState | null =
    enabledCodexAccounts.length > 0
      ? {
          fp: CODEX_PROXY_FP,
          alias: "codex",
          provider_type: "codex" as any,
          api_base: codexProxyUrl,
          enabled: true,
          models: [],
          keys: enabledCodexAccounts.map((a) => ({
            id: a.id as any,
            masked: a.email || a.account_id || a.id,
            key: a.email || a.account_id || a.id,
            disabled: !!a.proxy_disabled,
            fail_count: Number(a.fail_count) || 0,
            last_used_at: Number(a.last_used_at) || 0,
            synced: true,
          })),
        }
      : null;
  // 有啟用中的 Codex 帳號時固定排在供應商清單第一個（不隨頂部模式切換自動跳動）
  const allProviders = codexProvider
    ? [codexProvider, ...validProviders]
    : validProviders;

  const [selectedFp, setSelectedFp] = useState<string>(
    allProviders[0]?.fp || "",
  );
  const [currentModel, setCurrentModel] = useState<string>("");
  const [page, setPage] = useState(1);
  const [isBusy, setIsBusy] = useState(false);
  const [, setTimeTick] = useState(0);

  const isBusyRef = useRef(false);
  isBusyRef.current = isBusy;
  const onPollStateRef = useRef(onPollState);
  onPollStateRef.current = onPollState;
  const pageLastUsedRef = useRef<number[]>([]);

  const sectionRef = useRef<HTMLElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);

  const hasProviders = allProviders.length > 0;

  // 停留在「代理轉發」且頁面可見時：
  // 1) 本機計時器按需更新：目前頁有 60 秒內時間戳時每秒跳動（1 秒前～59 秒前）；
  //    全都滿 1 分鐘後降頻為每 60 秒更新一次；全是「從未」時零重渲染。
  // 2) 每 5 秒以 ?since_seq= 輕量同步一次外部轉發狀態（無變動時後端 0 次 D1 查詢）。
  useEffect(() => {
    if (typeof document === "undefined" || typeof window === "undefined") return;
    if (!hasProviders) return;

    let idleSeconds = 0;
    const tickTimer = window.setInterval(() => {
      if (document.hidden) return;
      const stamps = pageLastUsedRef.current;
      if (!stamps.length) return;
      const now = Date.now();
      const hasSubMinute = stamps.some((ts) => now - ts < 60_000);
      if (hasSubMinute) {
        idleSeconds = 0;
        setTimeTick((t) => (t + 1) % 1000000);
      } else {
        idleSeconds += 1;
        if (idleSeconds >= 60) {
          idleSeconds = 0;
          setTimeTick((t) => (t + 1) % 1000000);
        }
      }
    }, 1000);

    const pollTimer = window.setInterval(() => {
      if (!document.hidden && !isBusyRef.current && onPollStateRef.current) {
        onPollStateRef.current();
      }
    }, 5000);

    const onVisibilityChange = () => {
      if (!document.hidden) {
        if (pageLastUsedRef.current.length) {
          setTimeTick((t) => (t + 1) % 1000000);
        }
        if (!isBusyRef.current && onPollStateRef.current) {
          onPollStateRef.current();
        }
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      window.clearInterval(tickTimer);
      window.clearInterval(pollTimer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [hasProviders]);

  useEffect(() => {
    if (
      (!selectedFp || !allProviders.some((p) => p.fp === selectedFp)) &&
      allProviders.length > 0
    ) {
      setSelectedFp(allProviders[0].fp);
    }
  }, [allProviders, selectedFp]);

  const activeProvider =
    allProviders.find((p) => p.fp === selectedFp) || allProviders[0];
  const isCodexSelected = activeProvider?.fp === CODEX_PROXY_FP;

  const models: string[] = activeProvider
    ? Array.isArray(activeProvider.models)
      ? activeProvider.models
      : typeof activeProvider.models === "string"
        ? splitModels(activeProvider.models)
        : []
    : [];

  useEffect(() => {
    if (activeProvider) {
      const defaultM = activeProvider.test_model || models[0] || "";
      setCurrentModel(defaultM);
      setPage(1);
    }
  }, [activeProvider?.fp]);

  // 末頁不滿時卡片網格只顯示實際卡片；網格與換頁鈕之間補一塊量測出的
  // 高度差留白，讓換頁鈕在滿頁與短末頁的位置完全一致（含 min-height
  // 撐開網格的情況）。量測值（卡片高、間距、欄數、生效的 min-height）
  // 以 ref 快取，留白在 render 期同步算出——若等量測後才補，換頁瞬間
  // 會先出現「短網格＋無留白」的中間佈局，量測的 getBoundingClientRect
  // 強制 reflow 時瀏覽器會把捲動位置 clamp 上拉（焦點看起來往上跳）；
  // render 期就帶上正確的留白，換頁前後內容等高，捲動自然不動。不塞假卡。
  // 量測放在 early return 之前維持 hooks 順序穩定；無論 pager 是否顯示
  // （<10 支 Key）都持續量測——否則 Key 成長到 10+ 後第一次切到短末頁
  // 時量測值還是 0，留白會缺席一次。
  // ResizeObserver 負責換頁、視窗縮放與字型變動後的重測；deps 含
  // activeProvider?.fp——「有 Key ↔ 無 Key」的分支互換會重建 grid 節點，
  // 切換供應商時必須重新觀察新節點（舊節點已分離，RO 不會再發報）。
  const gridMetricsRef = useRef({ cardH: 0, gap: 0, cols: 0, minH: 0 });
  const [gridMetricsTick, setGridMetricsTick] = useState(0);

  useLayoutEffect(() => {
    const measure = () => {
      const grid = gridRef.current;
      if (
        !grid ||
        typeof grid.querySelectorAll !== "function" ||
        typeof grid.getBoundingClientRect !== "function" ||
        typeof getComputedStyle !== "function"
      ) {
        return;
      }
      const cards = grid.querySelectorAll(".proxy-key-card");
      if (
        cards.length === 0 ||
        typeof cards[0].getBoundingClientRect !== "function"
      ) {
        return;
      }
      const cs = getComputedStyle(grid);
      const cols = cs.gridTemplateColumns
        .trim()
        .split(/\s+/)
        .filter(Boolean).length;
      const gap = parseFloat(cs.rowGap) || 0;
      const cardH = cards[0].getBoundingClientRect().height;
      if (!cols || !cardH) return;
      // 當頁被 min-height 撐開時記下其值；否則 0（自然高度已是較大者，
      // 滿頁時 min-height 不生效，留白計算用不到它）。
      const rowsCur = Math.ceil(cards.length / cols);
      const curNatural = rowsCur * cardH + (rowsCur - 1) * gap;
      const curBoxH = grid.getBoundingClientRect().height;
      const minH = curBoxH > curNatural + 0.01 ? curBoxH : 0;
      const m = gridMetricsRef.current;
      if (
        Math.abs(m.cardH - cardH) > 0.01 ||
        Math.abs(m.gap - gap) > 0.01 ||
        m.cols !== cols ||
        Math.abs(m.minH - minH) > 0.01
      ) {
        gridMetricsRef.current = { cardH, gap, cols, minH };
        setGridMetricsTick((t) => t + 1);
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    if (gridRef.current) ro.observe(gridRef.current);
    return () => ro.disconnect();
  }, [validProviders.length, activeProvider?.fp, gridMetricsTick]);

  // Stable card order: declared before early return to keep hook order invariant
  const [cardOrder, setCardOrder] = useState<{
    fp: string;
    ids: (number | string)[];
  }>(() => {
    if (!activeProvider) return { fp: "", ids: [] };
    const sorted = [...(activeProvider.keys || [])].sort((a, b) => {
      const da = a.disabled ? 1 : 0;
      const db = b.disabled ? 1 : 0;
      return da - db;
    });
    return {
      fp: activeProvider.fp,
      ids: sorted.map((k) => k.id ?? k.masked),
    };
  });

  const activeAbortRef = useRef<AbortController | null>(null);
  const pendingToastRef = useRef<any>(null);
  const onDismissToastRef = useRef(onDismissToast);
  onDismissToastRef.current = onDismissToast;

  useEffect(() => {
    return () => {
      activeAbortRef.current?.abort();
      activeAbortRef.current = null;
      if (pendingToastRef.current) {
        const dismiss = onDismissToastRef.current || dismissProxyToast;
        dismiss(pendingToastRef.current);
        pendingToastRef.current = null;
      }
    };
  }, []);

  const proxySubtitle =
    "金鑰自動輪用，連續失敗達門檻後禁用；Codex 帳號按額度切換，耗盡或連敗達門檻後禁用。";

  if (allProviders.length === 0) {
    return (
      <section class="tab-panel active" id="tab-proxy" ref={sectionRef}>
        <div class="panel-head">
          <div>
            <h2>代理轉發</h2>
            <p class="muted">{proxySubtitle}</p>
          </div>
        </div>
        {!proxyEnabled && (
          <div id="proxy-notice" class="alert alert-error">
            {proxyMessage || "轉發功能目前停用"}
          </div>
        )}
        <div id="proxy-empty" class="state-card">
          尚未新增已設定轉發別名的供應商，請先到「來源管理」設定轉發別名。
        </div>
      </section>
    );
  }

  let currentOrder = cardOrder;
  if (activeProvider && cardOrder.fp !== activeProvider.fp) {
    const sorted = [...(activeProvider.keys || [])].sort((a, b) => {
      const da = a.disabled ? 1 : 0;
      const db = b.disabled ? 1 : 0;
      return da - db;
    });
    currentOrder = {
      fp: activeProvider.fp,
      ids: sorted.map((k) => k.id ?? k.masked),
    };
    setCardOrder(currentOrder);
  }

  const rawKeys = activeProvider?.keys || [];
  const keyMap = new Map(rawKeys.map((k) => [k.id ?? k.masked, k]));

  // Display cards according to currentOrder; failed/recovered keys stay in-place
  const sortedKeys: typeof rawKeys = [];
  const visited = new Set<number | string>();
  for (const id of currentOrder.ids) {
    const k = keyMap.get(id);
    if (k) {
      sortedKeys.push(k);
      visited.add(id);
    }
  }
  for (const k of rawKeys) {
    const id = k.id ?? k.masked;
    if (!visited.has(id)) {
      sortedKeys.push(k);
    }
  }

  const availableCount = rawKeys.filter((k) => !k.disabled).length;
  const disabledCount = rawKeys.filter((k) => k.disabled).length;

  const totalPages = Math.max(1, Math.ceil(sortedKeys.length / PROXY_PAGE_SIZE));
  const currentPage = Math.min(Math.max(1, page), totalPages);

  const pageKeys = sortedKeys.slice(
    (currentPage - 1) * PROXY_PAGE_SIZE,
    currentPage * PROXY_PAGE_SIZE,
  );
  pageLastUsedRef.current = pageKeys
    .map((k: any) => Number(k.last_used_at))
    .filter((ts: number) => Number.isFinite(ts) && ts > 0);

  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const fullUrl = isCodexSelected
    ? codexProxyUrl
    : `${origin}/proxy/${activeProvider?.alias || ""}`;

  const goToPage = (p: number) => {
    const target = Math.max(1, Math.min(p, totalPages));
    setPage(target);
  };

  // 留白在 render 期以 ref 快取的量測值同步算出（見前述註解）：
  // 留白 = 滿頁網格高度 − 當頁網格高度，其中網格高度 = max(生效的
  // min-height, 自然高度)；換頁前後內容等高，捲動位置自然不動。
  const gridMetrics = gridMetricsRef.current;
  let pagerSpacerH = 0;
  if (
    sortedKeys.length >= 10 &&
    pageKeys.length > 0 &&
    pageKeys.length < PROXY_PAGE_SIZE &&
    gridMetrics.cardH > 0 &&
    gridMetrics.cols > 0
  ) {
    const rowsFull = Math.ceil(PROXY_PAGE_SIZE / gridMetrics.cols);
    const rowsCur = Math.ceil(pageKeys.length / gridMetrics.cols);
    const fullNatural =
      rowsFull * gridMetrics.cardH + (rowsFull - 1) * gridMetrics.gap;
    const curNatural =
      rowsCur * gridMetrics.cardH + (rowsCur - 1) * gridMetrics.gap;
    const curBoxH = Math.max(gridMetrics.minH, curNatural);
    pagerSpacerH = Math.max(0, Math.max(curBoxH, fullNatural) - curBoxH);
  }

  const triggerToast = (
    msg: string,
    options?:
      | {
          type?: "ok" | "fail" | "info";
          duration?: number;
          pending?: boolean;
          onClose?: () => void;
        }
      | "ok"
      | "fail"
      | "info",
  ) => {
    if (onToast) return onToast(msg, options);
    return showProxyToast(msg, options);
  };

  const triggerDismiss = (toast: any) => {
    if (onDismissToast) {
      onDismissToast(toast);
    } else {
      dismissProxyToast(toast);
    }
  };

  const handleTestKey = async (id: number) => {
    if (isBusy) return;
    const p = activeProvider;
    if (!p) return;
    const selectedModel = currentModel.trim();
    if (!selectedModel) {
      triggerToast("尚未設定測試模型。", {
        type: "fail",
        duration: PROXY_TOAST_FAIL_MS,
      });
      return;
    }
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    activeAbortRef.current = controller;
    setIsBusy(true);
    const pendingToast = triggerToast("正在測試金鑰", {
      type: "info",
      duration: 0,
      pending: true,
      onClose: () => controller?.abort(),
    });
    pendingToastRef.current = pendingToast;
    try {
      const res = await onTestKey(p.fp, id, selectedModel, false, controller?.signal);
      if (controller?.signal.aborted) return;
      const ms = res?.ms ?? res?.latency_ms ?? 0;
      if (res && res.ok) {
        triggerToast(`成功 ${formatProxyTestDuration(ms)}`, {
          type: "ok",
          duration: PROXY_TOAST_OK_MS,
        });
      } else {
        triggerToast(formatProxyTestError(res), {
          type: "fail",
          duration: PROXY_TOAST_FAIL_MS,
        });
      }
      onRefresh?.();
      return res;
    } catch (err: any) {
      if (controller?.signal.aborted || err?.name === "AbortError") return;
      triggerToast(err?.message || "請求失敗", {
        type: "fail",
        duration: PROXY_TOAST_FAIL_MS,
      });
    } finally {
      if (activeAbortRef.current === controller) activeAbortRef.current = null;
      if (pendingToastRef.current === pendingToast) pendingToastRef.current = null;
      if (pendingToast && !controller?.signal.aborted) {
        setTimeout(
          () => triggerDismiss(pendingToast),
          PROXY_TOAST_FADE_MS,
        );
      }
      setIsBusy(false);
    }
  };

  const handleBatch = async (mode: "active" | "disabled") => {
    if (isBusy) return;
    const p = activeProvider;
    if (!p) return;
    const selectedModel = currentModel.trim();
    if (!selectedModel) {
      triggerToast("尚未設定測試模型。", {
        type: "fail",
        duration: PROXY_TOAST_FAIL_MS,
      });
      return;
    }
    const targetKeys = (p.keys || []).filter((k) => {
      if (k.id == null) return false;
      return mode === "disabled" ? k.disabled : !k.disabled;
    });
    if (!targetKeys.length) {
      triggerToast("沒有符合這個條件的金鑰。", {
        type: "info",
        duration: PROXY_TOAST_OK_MS,
      });
      return;
    }

    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    activeAbortRef.current = controller;
    setIsBusy(true);
    const pendingToast = triggerToast(
      mode === "disabled" ? "正在測試無效金鑰" : "正在測試有效金鑰",
      {
        type: "info",
        duration: 0,
        pending: true,
        onClose: () => controller?.abort(),
      },
    );
    pendingToastRef.current = pendingToast;

    let ok = 0;
    let fail = 0;
    const commitResults: { id: number; ok: boolean }[] = [];

    try {
      if (onBatchTest) {
        await onBatchTest(p.fp, mode, selectedModel);
      } else {
        const modelChanged =
          selectedModel && selectedModel !== String(p.test_model || "").trim();
        const saveModelPromise =
          modelChanged && onSaveTestModel
            ? onSaveTestModel(p.fp, selectedModel).catch(() => null)
            : Promise.resolve();

        const concurrency = resolveBatchConcurrency(
          p.alias || "",
          configuredProviders,
        );
        const probeResults = await runWithConcurrency(
          targetKeys,
          concurrency,
          async (k) => {
            try {
              const res = await onTestKey(p.fp, k.id!, selectedModel, true, controller?.signal);
              return { id: Number(k.id), ok: Boolean(res && res.ok) };
            } catch (err: any) {
              if (controller?.signal.aborted || err?.name === "AbortError") {
                return null;
              }
              return { id: Number(k.id), ok: false };
            }
          },
          controller?.signal,
        );
        if (controller?.signal.aborted) return;
        await saveModelPromise;
        if (controller?.signal.aborted) return;
        for (const r of probeResults) {
          if (!r) continue;
          if (r.ok) ok++;
          else fail++;
          commitResults.push(r);
        }
        if (onCommitTests && commitResults.length > 0) {
          await onCommitTests(p.fp, commitResults);
        }
      }
      if (controller?.signal.aborted) return;
      onRefresh?.();
      triggerToast(
        `測試完成，${ok} 個成功，${fail} 個失敗。`,
        {
          type: fail > 0 ? "fail" : "ok",
          duration: fail > 0 ? PROXY_TOAST_FAIL_MS : PROXY_TOAST_OK_MS,
        },
      );
    } catch (err: any) {
      if (controller?.signal.aborted || err?.name === "AbortError") return;
      triggerToast(`批次測試失敗：${err.message || ""}`, {
        type: "fail",
        duration: PROXY_TOAST_FAIL_MS,
      });
    } finally {
      if (activeAbortRef.current === controller) activeAbortRef.current = null;
      if (pendingToastRef.current === pendingToast) pendingToastRef.current = null;
      if (pendingToast && !controller?.signal.aborted) {
        setTimeout(
          () => triggerDismiss(pendingToast),
          PROXY_TOAST_FADE_MS,
        );
      }
      setIsBusy(false);
    }
  };

  const handleRecover = async () => {
    if (isBusy) return;
    const disabledCount = (activeProvider?.keys || []).filter((k) => k.disabled).length;
    if (disabledCount === 0) return;
    if (
      !confirm(
        isCodexSelected
          ? `確定恢復 codex 下的全部 ${disabledCount} 個已禁用帳號？恢復後會重新參與轉發。`
          : `確定恢復目前供應商下的全部 ${disabledCount} 把失效金鑰？恢復後會重新參與輪用。`,
      )
    ) {
      return;
    }
    setIsBusy(true);
    try {
      if (isCodexSelected) {
        await onRecoverCodexAccount?.(undefined, true);
      } else if (onRecoverKey) {
        await onRecoverKey(activeProvider.fp, undefined, true);
      } else if (onRecoverAll) {
        await onRecoverAll(activeProvider.fp);
      }
      onRefresh?.();
    } finally {
      setIsBusy(false);
    }
  };

  const handleToggle = async (id: number | string, disable: boolean) => {
    if (isBusy) return;
    if (
      disable &&
      !confirm(
        isCodexSelected
          ? "確定禁用這個帳號？禁用後將不再參與轉發。"
          : "確定禁用這把金鑰？禁用後將不再參與輪用。",
      )
    ) {
      return;
    }
    setIsBusy(true);
    try {
      if (isCodexSelected) {
        if (disable) {
          await onDisableCodexAccount?.(String(id));
        } else {
          await onRecoverCodexAccount?.(String(id), false);
        }
      } else if (onToggleKey) {
        await onToggleKey(activeProvider.fp, id as number, disable);
      } else if (disable && onDisableKey) {
        await onDisableKey(activeProvider.fp, id as number);
      } else if (!disable && onRecoverKey) {
        await onRecoverKey(activeProvider.fp, id as number, false);
      }
      onRefresh?.();
    } finally {
      setIsBusy(false);
    }
  };

  const providerOptions = allProviders.map((p) => ({
    value: p.fp,
    label: providerFormatLabel(p) || p.alias || p.provider_type,
  }));

  const modelOptions = models.map((m) => ({
    value: String(m),
    label: String(m),
  }));

  return (
    <section class="tab-panel active" id="tab-proxy" ref={sectionRef}>
      <div class="panel-head">
        <div>
          <h2>代理轉發</h2>
          <p class="muted">{proxySubtitle}</p>
        </div>
      </div>

      {!proxyEnabled && !isCodexSelected && (
        <div id="proxy-notice" class="alert alert-error">
          {proxyMessage || "轉發功能目前停用"}
        </div>
      )}

      <div class="proxy-toolbar" id="proxy-toolbar">
        <div class="proxy-toolbar-row proxy-toolbar-row--provider">
          <div class="proxy-provider-group">
            <label class="proxy-toolbar-label" for="proxy-provider">
              供應商
            </label>
            <div class="proxy-provider-col">
              <CustomSelect
                id="proxy-provider"
                value={activeProvider.fp}
                options={providerOptions}
                onChange={(fp) => {
                  setSelectedFp(fp);
                  const p = allProviders.find((it) => it.fp === fp);
                  if (p) {
                    const m = Array.isArray(p.models)
                      ? p.models
                      : splitModels(p.models || "");
                    setCurrentModel(p.test_model || m[0] || "");
                  }
                  setPage(1);
                }}
              />
            </div>
          </div>

          <div class="proxy-url-group">
            <span class="proxy-toolbar-label">轉發地址</span>
            <div class="proxy-url-wrap">
              <code id="proxy-url" class="input-text proxy-url">
                {fullUrl}
              </code>
              <CopyButton
                id="proxy-url-copy"
                value={fullUrl}
                title="複製轉發網址"
                variant="input"
              />
            </div>
          </div>
        </div>

        <div class="proxy-toolbar-row proxy-toolbar-row--model">
          {isCodexSelected ? (
            <div class="proxy-model-group">
              <label class="proxy-model-label" for="proxy-codex-port">
                本機連接埠
              </label>
              <input
                id="proxy-codex-port"
                type="number"
                min="1"
                max="65535"
                class="input-text proxy-model-select proxy-codex-port-input"
                value={portDraft}
                onInput={(e) =>
                  setPortDraft((e.target as HTMLInputElement).value)
                }
                onBlur={async () => {
                  const raw = portDraft.trim();
                  const n = /^\d+$/.test(raw)
                    ? Number.parseInt(raw, 10)
                    : Number.NaN;
                  if (!Number.isInteger(n) || n < 1 || n > 65535) {
                    setPortDraft(String(safePort));
                    triggerToast("本機連接埠必須介於 1 到 65535 之間", {
                      type: "fail",
                      duration: PROXY_TOAST_FAIL_MS,
                    });
                    return;
                  }
                  setPortDraft(String(n));
                  if (n !== safePort && onSaveCodexLocalPort) {
                    try {
                      await onSaveCodexLocalPort(n);
                      triggerToast(`已儲存本機連接埠 ${n}`, {
                        type: "ok",
                        duration: PROXY_TOAST_OK_MS,
                      });
                    } catch (err: any) {
                      setPortDraft(String(safePort));
                      triggerToast(err?.message || "儲存連接埠失敗", {
                        type: "fail",
                        duration: PROXY_TOAST_FAIL_MS,
                      });
                    }
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    (e.currentTarget as HTMLInputElement).blur();
                  }
                }}
              />
            </div>
          ) : (
            <div class="proxy-model-group">
              <span class="proxy-model-heading">
                <label class="proxy-model-label" for="proxy-test-model">
                  測試模型
                </label>
                <Tooltip content="點選測試按鈕後才儲存測試模型" />
              </span>
              <CustomSelect
                id="proxy-test-model"
                className="proxy-model-select"
                value={currentModel}
                options={modelOptions}
                onChange={(m) => setCurrentModel(m)}
              />
            </div>
          )}

          <div id="proxy-summary" class="proxy-summary">
            <span class="proxy-summary-label">
              {isCodexSelected ? "帳號狀態" : "金鑰狀態"}
            </span>
            <span class="proxy-summary-group">
              <span
                class="proxy-summary-cell proxy-summary-ok proxy-summary-num"
                title="有效數量"
              >
                {availableCount}
              </span>
              <span
                class="proxy-summary-cell proxy-summary-fail proxy-summary-num"
                title="無效數量"
              >
                {disabledCount}
              </span>
            </span>
          </div>

          <div class="proxy-action-group" id="proxy-actions-bar">
            {!isCodexSelected && (
              <>
                <button
                  id="proxy-test-active"
                  class="btn btn-secondary btn-sm"
                  type="button"
                  disabled={isBusy || availableCount === 0}
                  onClick={() => handleBatch("active")}
                >
                  測試有效金鑰
                </button>
                <button
                  id="proxy-test-disabled"
                  class="btn btn-secondary btn-sm"
                  type="button"
                  disabled={isBusy || disabledCount === 0}
                  onClick={() => handleBatch("disabled")}
                >
                  測試無效金鑰
                </button>
              </>
            )}
            <button
              id="proxy-recover-all"
              class="btn btn-secondary btn-sm"
              type="button"
              disabled={isBusy || disabledCount === 0}
              onClick={handleRecover}
            >
              {isCodexSelected ? "恢復所有帳號" : "恢復所有金鑰"}
            </button>
          </div>
        </div>
      </div>

      {rawKeys.length === 0 ? (
        <div id="proxy-key-empty" class="state-card">
          這個供應商沒有金鑰，請到「來源管理」補上。
        </div>
      ) : (
        <>
          <div class="proxy-key-grid" id="proxy-key-grid" ref={gridRef}>
            {pageKeys.map((k: any) => {
              const mask = k.masked || (k.key ? maskKey(k.key) : "");
              const plainKey =
                k.key ||
                resolvePlainKeyByMask(
                  activeProvider?.alias || "",
                  mask,
                  configuredProviders,
                );
              const timeTitle = proxyTimeTitle(k.last_used_at);
              const relativeTime = proxyTimeLabel(k.last_used_at);

              return (
                <article
                  key={k.id}
                  class={`proxy-key-card${k.disabled ? " proxy-key-card--disabled" : ""}`}
                  data-key-id={k.id}
                >
                  <div class="proxy-key-card-head">
                    <code class="proxy-key-mask" title={mask}>
                      {mask}
                    </code>
                    {!isCodexSelected && (
                      <CopyButton
                        value={plainKey || mask}
                        title="複製 KEY"
                      />
                    )}
                  </div>

                  <div class="proxy-key-card-meta">
                    <span>
                      失敗{" "}
                      <strong data-proxy-fail-count>
                        {Number(k.fail_count || 0)}
                      </strong>
                    </span>
                    <span
                      data-last-used={k.last_used_at}
                      title={timeTitle || undefined}
                    >
                      最近使用 {relativeTime}
                    </span>
                  </div>

                  <div class="proxy-key-card-actions">
                    {k.disabled && (
                      <span class="proxy-key-state-tag">已失效</span>
                    )}
                    <div class="proxy-key-card-btns">
                      {!isCodexSelected && (
                        <button
                          type="button"
                          class="btn btn-secondary btn-sm"
                          data-proxy-test={k.id}
                          disabled={isBusy}
                          onClick={() => handleTestKey(k.id)}
                        >
                          測試
                        </button>
                      )}
                      <button
                        type="button"
                        class={`btn ${k.disabled ? "btn-secondary" : "btn-danger"} btn-sm`}
                        data-proxy-disable={k.id}
                        disabled={isBusy}
                        onClick={() => handleToggle(k.id, !k.disabled)}
                      >
                        {k.disabled ? "恢復" : "禁用"}
                      </button>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>

          {pagerSpacerH > 0 && (
            <div
              class="table-pager-spacer"
              style={{ height: `${pagerSpacerH}px` }}
              aria-hidden="true"
            />
          )}

          {sortedKeys.length >= 10 && (
            <div class="table-pager" id="proxy-pagination-wrap">
              <StepperPagination
                id="proxy-pagination"
                currentPage={currentPage}
                totalPages={totalPages}
                onGoPage={goToPage}
              />
            </div>
          )}
        </>
      )}
    </section>
  );
}
