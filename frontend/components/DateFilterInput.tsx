import { useRef } from "preact/hooks";
import { CALENDAR_SVG } from "./Icons";
import { formatDateFilterInput } from "../../shared/utils";

export interface DateFilterInputProps {
  id: string;
  value: string;
  onChange: (value: string) => void;
  label?: string;
  placeholder?: string;
}

export function DateFilterInput({
  id,
  value,
  onChange,
  label = "時間早於",
  placeholder = "YYYY/MM/DD",
}: DateFilterInputProps) {
  const datePickerRef = useRef<HTMLInputElement>(null);

  const handleKeyDown = (e: KeyboardEvent) => {
    // Allow functional/nav keys
    if (
      e.key === "Backspace" ||
      e.key === "Delete" ||
      e.key === "Tab" ||
      e.key === "Enter" ||
      e.key === "Escape" ||
      e.key.startsWith("Arrow") ||
      e.key === "Home" ||
      e.key === "End"
    ) {
      return;
    }
    // Allow Ctrl/Cmd/Alt combinations
    if (e.ctrlKey || e.metaKey || e.altKey) {
      return;
    }
    // Allow digits and date separators
    if (/^[0-9\/-]$/.test(e.key)) {
      return;
    }
    // Block any other keys (letters, symbols, punctuation)
    e.preventDefault();
  };

  const handleInput = (e: any) => {
    if (e && e.isComposing) return;
    const input = e.target as HTMLInputElement;
    const raw = input.value.normalize("NFKC").replace(/[^\d\/-]/g, "");
    const caret = input.selectionStart ?? raw.length;
    const next = formatDateFilterInput(raw, caret, e?.inputType);
    if (input.value !== next.value) {
      input.value = next.value;
    }
    onChange(next.value);
    try {
      input.setSelectionRange(next.caret, next.caret);
    } catch {}
  };

  const handleCompositionEnd = (e: any) => {
    const input = e.currentTarget as HTMLInputElement;
    const raw = input.value.normalize("NFKC").replace(/[^\d\/-]/g, "");
    const caret = input.selectionStart ?? raw.length;
    const next = formatDateFilterInput(raw, caret);
    input.value = next.value;
    onChange(next.value);
    try {
      input.setSelectionRange(next.caret, next.caret);
    } catch {}
  };

  const handlePaste = (e: any) => {
    const paste = (e.clipboardData?.getData("text") || "").normalize("NFKC");
    const cleaned = paste.replace(/[^\d\/-]/g, "");
    if (!cleaned) {
      e.preventDefault();
    }
  };

  const handleBlur = (e: any) => {
    const input = e.target as HTMLInputElement;
    const raw = input.value.normalize("NFKC").replace(/[^\d\/-]/g, "");
    const m = /^(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})$/.exec(raw.trim());
    if (m) {
      const formatted = `${m[1]}/${m[2].padStart(2, "0")}/${m[3].padStart(2, "0")}`;
      input.value = formatted;
      onChange(formatted);
    } else if (raw) {
      const next = formatDateFilterInput(raw, raw.length);
      input.value = next.value;
      onChange(next.value);
    }
  };

  return (
    <div class="field dk-filter-field--date">
      <label class="field-label" for={id}>
        {label}
      </label>
      <div class="dk-date-wrap">
        <input
          type="text"
          id={id}
          class="input-text dk-date-input"
          inputMode="numeric"
          maxLength={10}
          placeholder={placeholder}
          value={value}
          onKeyDown={handleKeyDown}
          onInput={handleInput}
          onCompositionEnd={handleCompositionEnd}
          onPaste={handlePaste}
          onBlur={handleBlur}
        />
        <input
          type="date"
          class="dk-date-picker"
          ref={datePickerRef}
          tabIndex={-1}
          aria-hidden="true"
          onChange={(e) => {
            const val = (e.target as HTMLInputElement).value;
            if (val) onChange(val.replace(/-/g, "/"));
          }}
        />
        <button
          type="button"
          class="dk-date-btn"
          aria-label="選擇日期"
          title="選擇日期"
          onClick={() => {
            const el = datePickerRef.current;
            if (
              el &&
              "showPicker" in el &&
              typeof (el as any).showPicker === "function"
            ) {
              (el as any).showPicker();
            } else {
              el?.click();
            }
          }}
        >
          {CALENDAR_SVG}
        </button>
      </div>
    </div>
  );
}
