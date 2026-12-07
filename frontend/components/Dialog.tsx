import { useRef, useEffect } from "preact/hooks";
import type { ComponentChildren } from "preact";

export interface DialogProps {
  id?: string;
  isOpen: boolean;
  onClose: () => void;
  title: string;
  children: ComponentChildren;
  footer?: ComponentChildren;
  footerClassName?: string;
  className?: string;
}

export function Dialog({
  id,
  isOpen,
  onClose,
  title,
  children,
  footer,
  footerClassName = "",
  className = "",
}: DialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (isOpen) {
      if (!dialog.open) {
        try {
          dialog.showModal();
        } catch {
          // Fallback if already open
        }
      }
      const body = bodyRef.current;
      if (body && typeof body.querySelector === "function") {
        const hasEditable = body.querySelector("input, textarea, select");
        if (!hasEditable && typeof body.focus === "function") {
          body.focus({ preventScroll: true });
        }
      }
    } else {
      if (dialog.open) {
        dialog.close();
      }
    }
  }, [isOpen]);

  const handleKeyDown = (e: KeyboardEvent) => {
    if (
      e.key !== "PageDown" &&
      e.key !== "PageUp" &&
      e.key !== "Home" &&
      e.key !== "End"
    ) {
      return;
    }
    const target = e.target as HTMLElement | null;
    const tag = target?.tagName;
    if (
      tag === "INPUT" ||
      tag === "TEXTAREA" ||
      tag === "SELECT" ||
      target?.isContentEditable
    ) {
      return;
    }
    const body = bodyRef.current;
    if (!body || body.scrollHeight <= body.clientHeight) return;
    e.preventDefault();
    const step = Math.max(80, Math.round(body.clientHeight * 0.85));
    if (e.key === "PageDown") {
      body.scrollTop += step;
    } else if (e.key === "PageUp") {
      body.scrollTop -= step;
    } else if (e.key === "Home") {
      body.scrollTop = 0;
    } else if (e.key === "End") {
      body.scrollTop = body.scrollHeight;
    }
  };

  const handleCancel = (e: Event) => {
    e.preventDefault();
    onClose();
  };

  const handleBackdropClick = (e: MouseEvent) => {
    const dialog = dialogRef.current;
    if (dialog && e.target === dialog) {
      const rect = dialog.getBoundingClientRect();
      const isInDialog =
        rect.top <= e.clientY &&
        e.clientY <= rect.top + rect.height &&
        rect.left <= e.clientX &&
        e.clientX <= rect.left + rect.width;
      if (!isInDialog) {
        onClose();
      }
    }
  };

  return (
    <dialog
      ref={dialogRef}
      id={id}
      class={`native-dialog ${className}`}
      onCancel={handleCancel}
      onClick={handleBackdropClick}
      onKeyDown={handleKeyDown}
      aria-labelledby={id ? `${id}-title` : undefined}
    >
      <div class="modal-header">
        <h3 id={id ? `${id}-title` : undefined}>{title}</h3>
      </div>
      <div class="modal-body" ref={bodyRef} tabIndex={-1}>
        {children}
      </div>
      <div class={`modal-footer ${footerClassName}`.trim()}>
        {footer || (
          <button
            type="button"
            class="btn btn-ghost"
            onClick={onClose}
          >
            關閉
          </button>
        )}
      </div>
    </dialog>
  );

}
