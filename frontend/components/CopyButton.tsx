import { useState, useRef } from "preact/hooks";
import { COPY_SVG, CHECK_ICON_SVG } from "./Icons";
import { copyText } from "../../shared/utils";

export interface CopyButtonProps {
  id?: string;
  value: string;
  onResolveValue?: () => Promise<string> | string;
  title?: string;
  className?: string;
  variant?: "default" | "input";
  disabled?: boolean;
  onCopied?: () => void;
}

export function CopyButton({
  id,
  value,
  onResolveValue,
  title = "複製",
  className = "",
  variant = "default",
  disabled = false,
  onCopied,
}: CopyButtonProps) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<any>(null);

  const handleClick = async (e: MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
    if (disabled) return;
    let text = value;
    if (onResolveValue) {
      try {
        const resolved = await onResolveValue();
        if (resolved) text = resolved;
      } catch {
        // Fall back to static value if async lookup fails
      }
    }
    if (!text) return;
    copyText(text);
    setCopied(true);
    if (onCopied) onCopied();
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      setCopied(false);
    }, 1500);
  };

  const baseClass =
    variant === "input"
      ? "btn btn-ghost btn-icon copy-btn proxy-url-copy no-shrink"
      : "btn btn-ghost btn-xs btn-icon copy-btn";

  const fullClass = className ? `${baseClass} ${className}` : baseClass;

  return (
    <button
      id={id}
      type="button"
      class={`${fullClass} ${copied ? "copied" : ""}`}
      title={copied ? "已複製" : title}
      aria-label={copied ? "已複製" : title}
      disabled={disabled}
      onClick={handleClick}
      data-copy-val={value}
    >
      {copied ? CHECK_ICON_SVG : COPY_SVG}
    </button>
  );
}

