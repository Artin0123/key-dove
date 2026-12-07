import { useState, useEffect, useRef } from "preact/hooks";
import { SCROLL_TOP_SVG } from "./Icons";

const IDLE_HIDE_MS = 2200;

export function ScrollToTop() {
  const [visible, setVisible] = useState(false);
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hoveredRef = useRef(false);

  const clearHideTimer = () => {
    if (hideTimerRef.current != null) {
      clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  };

  const scheduleHide = () => {
    clearHideTimer();
    if (hoveredRef.current) return;
    hideTimerRef.current = setTimeout(() => {
      hideTimerRef.current = null;
      if (!hoveredRef.current) {
        setVisible(false);
      }
    }, IDLE_HIDE_MS);
  };

  useEffect(() => {
    const handleScroll = () => {
      const wrap =
        typeof document !== "undefined" && typeof document.querySelector === "function"
          ? document.querySelector(".workspace-wrap")
          : null;
      const wrapScroll = wrap ? wrap.scrollTop : 0;
      const winScroll =
        typeof window !== "undefined"
          ? window.scrollY || document.documentElement?.scrollTop || 0
          : 0;
      const cur = Math.max(wrapScroll, winScroll);
      if (cur > 80) {
        setVisible(true);
        scheduleHide();
      } else {
        hoveredRef.current = false;
        clearHideTimer();
        setVisible(false);
      }
    };

    const wrap =
      typeof document !== "undefined" && typeof document.querySelector === "function"
        ? document.querySelector(".workspace-wrap")
        : null;
    if (wrap) wrap.addEventListener("scroll", handleScroll, { passive: true });
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("scroll", handleScroll, { passive: true });
    }
    handleScroll();

    return () => {
      clearHideTimer();
      if (wrap) wrap.removeEventListener("scroll", handleScroll);
      if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
        window.removeEventListener("scroll", handleScroll);
      }
    };
  }, []);

  const scrollToTop = (e?: any) => {
    hoveredRef.current = false;
    clearHideTimer();
    e?.currentTarget?.blur?.();
    const wrap =
      typeof document !== "undefined" && typeof document.querySelector === "function"
        ? document.querySelector(".workspace-wrap")
        : null;
    if (wrap) {
      if (typeof wrap.scrollTo === "function") {
        try {
          wrap.scrollTo({ top: 0, behavior: "smooth" });
        } catch {
          wrap.scrollTop = 0;
        }
      } else {
        wrap.scrollTop = 0;
      }
    }
    if (typeof window !== "undefined") {
      if (typeof window.scrollTo === "function") {
        try {
          window.scrollTo({ top: 0, behavior: "smooth" });
        } catch {
          window.scroll?.(0, 0);
        }
      }
    }
  };

  return (
    <button
      id="scroll-to-top"
      type="button"
      class={`btn-scroll-top${visible ? " is-visible" : ""}`}
      aria-label="回到頂部"
      title="回到頂部"
      onClick={scrollToTop}
      onPointerEnter={(e: any) => {
        if (e?.pointerType && e.pointerType !== "mouse") return;
        hoveredRef.current = true;
        clearHideTimer();
      }}
      onPointerLeave={(e: any) => {
        if (e?.pointerType && e.pointerType !== "mouse") return;
        hoveredRef.current = false;
        if (visible) scheduleHide();
      }}
      onFocus={() => {
        hoveredRef.current = true;
        clearHideTimer();
      }}
      onBlur={() => {
        hoveredRef.current = false;
        if (visible) scheduleHide();
      }}
    >
      {SCROLL_TOP_SVG}
    </button>
  );
}
