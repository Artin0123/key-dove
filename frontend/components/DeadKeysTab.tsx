import { useState, useEffect, useLayoutEffect, useMemo, useRef } from "preact/hooks";
import {
  maskKey,
  maskKeyMobile,
  formatDate,
  parseDateStr,
  truncate,
  extractHost,
  providerFormatLabel,
  compareStatusCodes,
} from "../../shared/utils";
import { CustomSelect } from "./CustomSelect";
import { CopyButton } from "./CopyButton";
import { DateFilterInput } from "./DateFilterInput";
import { StepperPagination } from "./StepperPagination";
import type { DeadKeyRecord, ProviderConfig } from "../../shared/types";

export interface DeadKeysTabProps {
  deadKeys: DeadKeyRecord[];
  providers?: ProviderConfig[];
}

const DEAD_KEYS_PAGE_SIZE = 10;

type SortKey = "host" | "date" | "code";
type SortDir = "asc" | "desc";

export function DeadKeysTab({
  deadKeys,
  providers = [],
}: DeadKeysTabProps) {
  const [filterHost, setFilterHost] = useState("");
  const [filterCode, setFilterCode] = useState("");
  const [filterKey, setFilterKey] = useState("");
  const [filterTo, setFilterTo] = useState("");
  const [sortKey, setSortKey] = useState<SortKey | null>(null);
  const [sortDir, setSortDir] = useState<SortDir>("asc");
  const [page, setPage] = useState(1);

  // 篩選或排序條件一變就回到第一頁，避免停留在超出總頁數的頁碼。
  useEffect(() => {
    setPage(1);
  }, [filterHost, filterCode, filterKey, filterTo, sortKey, sortDir]);

  const toggleSort = (key: SortKey) => {
    if (sortKey !== key) {
      setSortKey(key);
      setSortDir("asc");
    } else if (sortDir === "asc") {
      setSortDir("desc");
    } else {
      setSortKey(null);
      setSortDir("asc");
    }
  };

  const sortArrow = (key: SortKey) => {
    if (sortKey !== key) return "";
    return sortDir === "asc" ? "▲" : "▼";
  };

  const hosts = useMemo(
    () =>
      Array.from(
        new Set(deadKeys.map((dk) => dk.provider_host).filter(Boolean)),
      ),
    [deadKeys],
  );
  const codes = useMemo(
    () =>
      Array.from(
        new Set(
          deadKeys
            .map((dk) => (dk.error_code != null ? String(dk.error_code) : ""))
            .filter(Boolean),
        ),
      ).sort(compareStatusCodes),
    [deadKeys],
  );

  const hostLabelMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const dk of deadKeys) {
      if (!dk.provider_host) continue;
      if (!map.has(dk.provider_host)) {
        const p = providers.find(
          (item: any) =>
            (dk.fp && item.fp === dk.fp) ||
            (item.api_base && extractHost(item.api_base) === dk.provider_host) ||
            (item.alias && item.alias.trim() === dk.provider_host),
        );
        map.set(
          dk.provider_host,
          p ? providerFormatLabel(p, dk.provider_host) : dk.provider_host,
        );
      }
    }
    return map;
  }, [deadKeys, providers]);

  const indexedAll = useMemo(() => {
    const fpRankMap = new Map<string, number>();
    const providerRankMap = new Map<string, number>();
    providers.forEach((p: any, i: number) => {
      if (p?.fp && !fpRankMap.has(p.fp)) fpRankMap.set(p.fp, i);
      const h = p?.api_base ? extractHost(p.api_base) : "";
      if (h && !providerRankMap.has(h)) providerRankMap.set(h, i);
      const a = typeof p?.alias === "string" ? p.alias.trim() : "";
      if (a && !providerRankMap.has(a)) providerRankMap.set(a, i);
    });

    const rankOf = (dk: DeadKeyRecord) => {
      if (dk.fp && fpRankMap.has(dk.fp)) return fpRankMap.get(dk.fp)!;
      if (providerRankMap.has(dk.provider_host)) {
        return providerRankMap.get(dk.provider_host)!;
      }
      return providers.length;
    };

    const defaultSorted = [...deadKeys].sort((a, b) => {
      const ra = rankOf(a);
      const rb = rankOf(b);
      if (ra !== rb) return ra - rb;
      const da = parseDateStr(a.expired_at || a.fail_time || a.created_at);
      const db = parseDateStr(b.expired_at || b.fail_time || b.created_at);
      if (da !== db) return da.localeCompare(db);
      return String(a.api_key || "").localeCompare(String(b.api_key || ""));
    });

    return defaultSorted.map((dk, i) => ({ dk, rowNum: i + 1 }));
  }, [deadKeys, providers]);

  const sortedItems = useMemo(() => {
    const indexed = indexedAll.filter(({ dk }) => {
      if (filterHost && dk.provider_host !== filterHost) return false;
      if (filterCode && String(dk.error_code) !== filterCode) return false;
      if (filterKey && !dk.api_key.includes(filterKey)) return false;
      if (filterTo) {
        const recDate = parseDateStr(dk.expired_at || dk.fail_time || dk.created_at);
        const toDate = parseDateStr(filterTo);
        if (recDate && toDate && recDate > toDate) return false;
      }
      return true;
    });

    if (!sortKey) return indexed;

    const dir = sortDir === "asc" ? 1 : -1;
    return [...indexed].sort((a, b) => {
      if (sortKey === "host") {
        const ha = hostLabelMap.get(a.dk.provider_host) || a.dk.provider_host || "";
        const hb = hostLabelMap.get(b.dk.provider_host) || b.dk.provider_host || "";
        return ha.localeCompare(hb) * dir || a.rowNum - b.rowNum;
      }
      if (sortKey === "date") {
        const da = parseDateStr(a.dk.expired_at || a.dk.fail_time || a.dk.created_at);
        const db = parseDateStr(b.dk.expired_at || b.dk.fail_time || b.dk.created_at);
        return da.localeCompare(db) * dir || a.rowNum - b.rowNum;
      }
      if (sortKey === "code") {
        const hasA = a.dk.error_code != null && Number.isFinite(Number(a.dk.error_code));
        const hasB = b.dk.error_code != null && Number.isFinite(Number(b.dk.error_code));
        if (hasA !== hasB) return hasA ? -1 : 1;
        const cmp = compareStatusCodes(a.dk.error_code, b.dk.error_code);
        return cmp * dir || a.rowNum - b.rowNum;
      }
      return 0;
    });
  }, [indexedAll, hostLabelMap, filterHost, filterCode, filterKey, filterTo, sortKey, sortDir]);

  const totalPages = Math.max(1, Math.ceil(sortedItems.length / DEAD_KEYS_PAGE_SIZE));
  const currentPage = Math.min(Math.max(1, page), totalPages);
  const pagedItems = sortedItems.slice(
    (currentPage - 1) * DEAD_KEYS_PAGE_SIZE,
    currentPage * DEAD_KEYS_PAGE_SIZE,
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
    totalPages > 1 ? DEAD_KEYS_PAGE_SIZE - pagedItems.length : 0;
  const pagerSpacerH =
    missingRows > 0 && stdRowHRef.current > 0
      ? missingRows * stdRowHRef.current
      : 0;

  useLayoutEffect(() => {
    const wrap = tableWrapRef.current;
    const measure = () => {
      if (!wrap || totalPages <= 1) return;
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
  }, [currentPage, totalPages, pagedItems.length, rowHTick]);

  const errorMessageOf = (dk: DeadKeyRecord) => {
    if (dk.error_message) return dk.error_message;
    if (typeof dk.error_detail === "string") return dk.error_detail;
    if (dk.error_detail && typeof dk.error_detail === "object") {
      return (
        dk.error_detail.message ||
        dk.error_detail.msg ||
        JSON.stringify(dk.error_detail)
      );
    }
    return "";
  };

  const hostOptions = [
    { value: "", label: "全部" },
    ...hosts.map((h) => ({ value: h, label: hostLabelMap.get(h) || h })),
  ];

  const codeOptions = [
    { value: "", label: "全部" },
    ...codes.map((c) => ({ value: c, label: c })),
  ];

  return (
    <section class="tab-panel active" id="tab-deadkeys">
      <div class="panel-head">
        <div>
          <h2>失效金鑰</h2>
          <p class="muted">
            自動紀錄已失效的 Key、失效時間與供應商回傳的錯誤訊息。
          </p>
        </div>
      </div>

      <div id="dk-filter-panel" class="dk-filter-panel">
        <label class="field dk-filter-field--host">
          <span class="field-label">供應商</span>
          <CustomSelect
            id="dk-f-host"
            value={filterHost}
            options={hostOptions}
            onChange={(h) => setFilterHost(h)}
          />
        </label>

        <label class="field dk-filter-field--code">
          <span class="field-label">狀態碼</span>
          <CustomSelect
            id="dk-f-code"
            value={filterCode}
            options={codeOptions}
            onChange={(c) => setFilterCode(c)}
          />
        </label>

        <label class="field dk-filter-field--key">
          <span class="field-label">KEY 搜尋</span>
          <input
            type="search"
            id="dk-f-key"
            class="input-text input-mono"
            placeholder="sk-..."
            value={filterKey}
            onInput={(e) => setFilterKey((e.target as HTMLInputElement).value)}
          />
        </label>

        <DateFilterInput
          id="dk-f-to"
          value={filterTo}
          onChange={setFilterTo}
        />
      </div>

      {sortedItems.length === 0 ? (
        <div id="dk-empty" class="state-card">
          尚無失效的金鑰紀錄。
        </div>
      ) : (
        <div id="dk-table-wrap" class="table-scroll" ref={tableWrapRef}>
          <table class="data-table dk-table">
            <thead>
              <tr>
                <th class="dk-num-col" scope="col">
                  編號
                </th>
                <th
                  class="dk-host-col"
                  scope="col"
                  data-sort="host"
                  onClick={() => toggleSort("host")}
                >
                  供應商<span class="sort-indicator">{sortArrow("host")}</span>
                </th>
                <th
                  class="dk-code-col"
                  scope="col"
                  data-sort="code"
                  onClick={() => toggleSort("code")}
                >
                  狀態碼<span class="sort-indicator">{sortArrow("code")}</span>
                </th>
                <th class="dk-key-col" scope="col">
                  KEY
                </th>
                <th
                  class="dk-date-col"
                  scope="col"
                  data-sort="date"
                  onClick={() => toggleSort("date")}
                >
                  失效時間<span class="sort-indicator">{sortArrow("date")}</span>
                </th>
                <th class="dk-msg-col" scope="col">
                  錯誤訊息
                </th>
              </tr>
            </thead>
            <tbody>
              {pagedItems.map(({ dk, rowNum }) => {
                const errMsg = errorMessageOf(dk);
                return (
                  <tr key={dk.id}>
                    <td class="dk-num-col">
                      <span class="dk-num-cell">{rowNum}</span>
                    </td>
                    <td class="dk-host-col">
                      <span class="dk-host-cell" title={dk.provider_host}>
                        {hostLabelMap.get(dk.provider_host) || dk.provider_host}
                      </span>
                    </td>
                    <td class="dk-code-col">{dk.error_code}</td>
                    <td class="dk-key-col">
                      <div class="dk-key-line">
                        <code class="dk-key-cell" title={dk.api_key}>
                          <span class="dk-key-desktop">{maskKey(dk.api_key)}</span>
                          <span class="dk-key-mobile">{maskKeyMobile(dk.api_key)}</span>
                        </code>
                        <CopyButton value={dk.api_key} title="複製 KEY" className="dk-copy-btn" />
                      </div>
                    </td>
                    <td class="dk-date-col">
                      <span class="dk-date-cell">
                        {formatDate(dk.expired_at || dk.fail_time || dk.created_at)}
                      </span>
                    </td>
                    <td class="dk-msg-col">
                      <div class="dk-msg-line">
                        {errMsg ? (
                          <>
                            <span class="dk-msg" title={errMsg}>
                              {truncate(errMsg)}
                            </span>
                            <CopyButton value={errMsg} title="複製錯誤訊息" />
                          </>
                        ) : (
                          <span class="na">(none)</span>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {pagerSpacerH > 0 && (
        <div
          class="table-pager-spacer"
          style={{ height: `${pagerSpacerH}px` }}
          aria-hidden="true"
        />
      )}

      {totalPages > 1 && (
        <div class="table-pager" id="dk-pagination-wrap">
          <StepperPagination
            id="dk-pagination"
            currentPage={currentPage}
            totalPages={totalPages}
            onGoPage={setPage}
          />
        </div>
      )}
    </section>
  );
}
