import { useState, useRef, useEffect, useLayoutEffect } from "preact/hooks";
import type { ComponentChildren, VNode } from "preact";
import { SELECT_ARROW_SVG } from "./Icons";

export interface CustomSelectOption {
  value: string | number;
  label: string;
  disabled?: boolean;
  title?: string;
}

export interface CustomSelectProps {
  id?: string;
  value: string | number;
  onChange: (val: string) => void;
  options?: CustomSelectOption[];
  children?: ComponentChildren;
  disabled?: boolean;
  className?: string;
  selectClassName?: string;
  ariaLabel?: string;
}

export function CustomSelect({
  id,
  value,
  onChange,
  options: propOptions,
  children,
  disabled = false,
  className = "",
  selectClassName = "input-select",
  ariaLabel,
}: CustomSelectProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [menuStyle, setMenuStyle] = useState<Record<string, string>>({});
  const [activeIndex, setActiveIndex] = useState(-1);

  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLUListElement>(null);

  // Extract options from children if propOptions is not provided
  let options: CustomSelectOption[] = propOptions || [];
  if (!propOptions && children) {
    const childArray = Array.isArray(children) ? children : [children];
    options = childArray
      .filter((c): c is VNode<any> => c != null && typeof c === "object" && "props" in c)
      .map((c) => ({
        value: c.props.value != null ? c.props.value : "",
        label: typeof c.props.children === "string" ? c.props.children : String(c.props.value || ""),
        disabled: !!c.props.disabled,
        title: c.props.title,
      }));
  }

  const selectedOpt =
    options.find((o) => String(o.value) === String(value)) || options[0] || null;
  const selectedLabel = selectedOpt ? selectedOpt.label : "";

  const updateMenuPosition = () => {
    if (!triggerRef.current) return;
    const rect = triggerRef.current.getBoundingClientRect();
    const gap = 4;
    const margin = 12;

    const vv = window.visualViewport;
    const vpTop = vv ? vv.offsetTop : 0;
    const vpBottom = vv ? vv.offsetTop + vv.height : window.innerHeight;
    const vpLeft = vv ? vv.offsetLeft : 0;
    const vpRight = vv ? vv.offsetLeft + vv.width : window.innerWidth;

    const inModal = !!triggerRef.current.closest(".modal-panel, dialog");
    const topbar = !inModal ? document.querySelector(".topbar") : null;
    const topbarBottom = topbar ? Math.max(0, topbar.getBoundingClientRect().bottom) : 0;
    const minTop = Math.max(vpTop + margin, topbarBottom + gap);
    const maxBottom = vpBottom - margin;

    const spaceBelow = Math.max(0, maxBottom - rect.bottom);
    const spaceAbove = Math.max(0, rect.top - minTop);
    const openUp = spaceBelow < 180 && spaceAbove > spaceBelow;
    const avail = (openUp ? spaceAbove : spaceBelow) - gap;
    const maxH = Math.max(48, Math.min(256, avail));

    const width = Math.min(rect.width, Math.max(120, vpRight - vpLeft - margin * 2));
    const left = Math.max(vpLeft + margin, Math.min(rect.left, vpRight - margin - width));

    const style: Record<string, string> = {
      width: `${width}px`,
      left: `${left}px`,
      maxHeight: `${maxH}px`,
    };

    if (openUp) {
      const measured = menuRef.current?.scrollHeight || maxH;
      const actualH = Math.min(measured, maxH);
      style.top = `${Math.max(minTop, rect.top - gap - actualH)}px`;
    } else {
      style.top = `${Math.min(Math.max(minTop, maxBottom - maxH), rect.bottom + gap)}px`;
    }

    setMenuStyle(style);
  };

  useLayoutEffect(() => {
    if (isOpen) {
      updateMenuPosition();
    }
  }, [isOpen, options.length]);

  const openMenu = () => {
    if (disabled) return;
    setIsOpen(true);
    const selIdx = options.findIndex((o) => String(o.value) === String(value));
    setActiveIndex(selIdx >= 0 ? selIdx : 0);
  };

  const closeMenu = () => {
    setIsOpen(false);
  };

  const handleSelectOption = (optVal: string | number) => {
    onChange(String(optVal));
    closeMenu();
    triggerRef.current?.focus();
  };

  useEffect(() => {
    if (!isOpen) return;
    const handleOutsideClick = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        wrapRef.current?.contains(target) ||
        menuRef.current?.contains(target)
      ) {
        return;
      }
      closeMenu();
    };

    const handleScroll = (e: Event) => {
      const menu = menuRef.current;
      if (menu && (e.target === menu || menu.contains(e.target as Node))) {
        return;
      }
      closeMenu();
    };

    const handleResize = () => {
      closeMenu();
    };

    const menu = menuRef.current;
    const handleMenuWheel = (e: WheelEvent) => {
      if (!menu) return;
      const canScroll = menu.scrollHeight > menu.clientHeight;
      if (!canScroll) {
        e.preventDefault();
        return;
      }
      const atTop = menu.scrollTop <= 0;
      const atBottom = menu.scrollTop + menu.clientHeight >= menu.scrollHeight - 1;
      if ((e.deltaY < 0 && atTop) || (e.deltaY > 0 && atBottom)) {
        e.preventDefault();
      }
    };

    const vv = window.visualViewport;
    const handleViewportChange = () => {
      updateMenuPosition();
    };

    document.addEventListener("click", handleOutsideClick);
    window.addEventListener("scroll", handleScroll, true);
    window.addEventListener("resize", handleResize);
    vv?.addEventListener("resize", handleViewportChange);
    vv?.addEventListener("scroll", handleViewportChange);
    menu?.addEventListener("wheel", handleMenuWheel, { passive: false });

    return () => {
      document.removeEventListener("click", handleOutsideClick);
      window.removeEventListener("scroll", handleScroll, true);
      window.removeEventListener("resize", handleResize);
      vv?.removeEventListener("resize", handleViewportChange);
      vv?.removeEventListener("scroll", handleViewportChange);
      menu?.removeEventListener("wheel", handleMenuWheel);
    };
  }, [isOpen]);

  const handleKeyDown = (e: KeyboardEvent) => {
    if (disabled) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!isOpen) {
        openMenu();
        return;
      }
      const step = e.key === "ArrowDown" ? 1 : -1;
      let next = activeIndex;
      for (let i = 0; i < options.length; i++) {
        next = (next + step + options.length) % options.length;
        if (!options[next].disabled) {
          setActiveIndex(next);
          break;
        }
      }
    } else if (e.key === "Enter" || e.key === " ") {
      if (isOpen && activeIndex >= 0 && options[activeIndex]) {
        e.preventDefault();
        handleSelectOption(options[activeIndex].value);
      }
    } else if (e.key === "Escape" || e.key === "Tab") {
      closeMenu();
    }
  };

  return (
    <div
      ref={wrapRef}
      class={`custom-select ${className}`}
      data-enhanced="1"
    >
      <select
        id={id}
        class={`custom-select-native ${selectClassName}`}
        value={value}
        disabled={disabled}
        aria-label={ariaLabel}
        onChange={(e) => onChange((e.target as HTMLSelectElement).value)}
        tabIndex={-1}
      >
        {children ||
          options.map((opt) => (
            <option key={opt.value} value={opt.value} disabled={opt.disabled}>
              {opt.label}
            </option>
          ))}
      </select>

      <button
        ref={triggerRef}
        type="button"
        class="custom-select-trigger"
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        disabled={disabled}
        onClick={() => (isOpen ? closeMenu() : openMenu())}
        onKeyDown={handleKeyDown}
        title={selectedLabel}
      >
        <span class="custom-select-value">{selectedLabel}</span>
        {SELECT_ARROW_SVG}
      </button>

      {isOpen && (
        <ul
          ref={menuRef}
          class="custom-select-menu"
          role="listbox"
          style={menuStyle}
        >
          {options.map((opt, idx) => {
            const isSelected = String(opt.value) === String(value);
            const isActive = idx === activeIndex;
            return (
              <li
                key={opt.value}
                class={`custom-select-option ${isSelected ? "is-selected" : ""} ${isActive ? "is-active" : ""} ${opt.disabled ? "is-disabled" : ""}`}
                role="option"
                aria-selected={isSelected}
                title={opt.title || opt.label}
                onClick={() => {
                  if (!opt.disabled) handleSelectOption(opt.value);
                }}
              >
                {opt.label}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
