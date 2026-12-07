import { useState, useEffect, useRef } from "preact/hooks";
import {
  PAGE_PREV_SVG,
  PAGE_NEXT_SVG,
  PAGE_CANCEL_SVG,
  PAGE_GO_SVG,
} from "./Icons";

export interface StepperPaginationProps {
  id?: string;
  currentPage: number;
  totalPages: number;
  onGoPage: (page: number) => void;
}

export function StepperPagination({
  id,
  currentPage,
  totalPages,
  onGoPage,
}: StepperPaginationProps) {
  const [prevCurrentPage, setPrevCurrentPage] = useState(currentPage);
  const [inputValue, setInputValue] = useState(String(currentPage));
  const pageBoxRef = useRef<HTMLDivElement>(null);

  let currentInput = inputValue;
  if (currentPage !== prevCurrentPage) {
    setPrevCurrentPage(currentPage);
    currentInput = String(currentPage);
    setInputValue(currentInput);
  }

  if (totalPages <= 1) return null;

  const raw = currentInput.trim();
  const parsed = Number(raw);
  const isDirty = raw !== String(currentPage);

  const handlePrevOrCancel = () => {
    if (isDirty) {
      setInputValue(String(currentPage));
    } else if (currentPage > 1) {
      onGoPage(currentPage - 1);
    }
  };

  const submitPage = () => {
    if (!raw || !Number.isInteger(parsed)) return;
    const clamped = Math.min(totalPages, Math.max(1, parsed));
    if (clamped === currentPage) {
      setInputValue(String(currentPage));
    } else {
      onGoPage(clamped);
    }
  };

  const handleNextOrGo = () => {
    if (isDirty) {
      submitPage();
    } else if (currentPage < totalPages) {
      onGoPage(currentPage + 1);
    }
  };

  // Attach non-passive wheel event to pageBox to prevent default window scrolling while adjusting page
  useEffect(() => {
    const box = pageBoxRef.current;
    if (!box) return;
    const handleWheel = (e: WheelEvent) => {
      e.preventDefault();
      const cur = Number.parseInt(inputValue, 10) || currentPage;
      const delta = e.deltaY < 0 ? 1 : -1;
      const next = Math.min(totalPages, Math.max(1, cur + delta));
      setInputValue(String(next));
    };
    box.addEventListener("wheel", handleWheel, { passive: false });
    return () => {
      box.removeEventListener("wheel", handleWheel);
    };
  }, [inputValue, currentPage, totalPages]);

  return (
    <div id={id} class="proxy-pagination">
      <button
        type="button"
        class="btn btn-secondary btn-sm proxy-page-btn"
        aria-label={isDirty ? "取消" : "上一頁"}
        title={isDirty ? "取消" : "上一頁"}
        disabled={!isDirty && currentPage <= 1}
        onClick={handlePrevOrCancel}
      >
        {isDirty ? PAGE_CANCEL_SVG : PAGE_PREV_SVG}
      </button>

      <div class="proxy-page-box" ref={pageBoxRef}>
        <input
          type="text"
          inputMode="numeric"
          maxLength={3}
          class="proxy-page-input"
          value={currentInput}
          aria-label="頁碼"
          onInput={(e) => {
            const cleaned = (e.target as HTMLInputElement).value
              .replace(/\D+/g, "")
              .slice(0, 3);
            setInputValue(cleaned);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              submitPage();
            } else if (e.key === "Escape") {
              setInputValue(String(currentPage));
            } else if (
              e.key.length === 1 &&
              !/^\d$/.test(e.key) &&
              !e.ctrlKey &&
              !e.metaKey &&
              !e.altKey
            ) {
              e.preventDefault();
            }
          }}
        />
        <span class="proxy-page-sep">/</span>
        <span class="proxy-page-total">{totalPages}</span>
      </div>

      <button
        type="button"
        class="btn btn-secondary btn-sm proxy-page-btn"
        aria-label={isDirty ? "前往" : "下一頁"}
        title={isDirty ? "前往" : "下一頁"}
        disabled={
          isDirty
            ? !raw || !Number.isInteger(parsed)
            : currentPage >= totalPages
        }
        onClick={handleNextOrGo}
      >
        {isDirty ? PAGE_GO_SVG : PAGE_NEXT_SVG}
      </button>
    </div>
  );
}
