// Shared toast notifications matching 3165c31 implementation and FLIP animation
export const MAX_PROXY_TOASTS = 3;
export const PROXY_TOAST_OK_MS = 5000;
export const PROXY_TOAST_FAIL_MS = 20000;
export const PROXY_TOAST_FADE_MS = 300;

export function dismissProxyToast(toast: HTMLElement | null) {
  if (!toast || toast.dataset.leaving === "1") return;
  toast.dataset.leaving = "1";
  if ((toast as any)._timer) {
    clearTimeout((toast as any)._timer);
    (toast as any)._timer = null;
  }
  const root = toast.parentElement;
  const siblings = root
    ? Array.from(root.querySelectorAll<HTMLElement>(".proxy-toast")).filter(
        (el) => el !== toast && el.dataset.leaving !== "1",
      )
    : [];
  const oldTops = new Map(
    siblings.map((el) => [el, el.getBoundingClientRect().top]),
  );

  toast.style.top = `${toast.offsetTop}px`;
  toast.classList.remove("is-visible");
  toast.classList.add("is-leaving");

  if (siblings.length) {
    for (const el of siblings) {
      const oldTop = oldTops.get(el);
      if (oldTop != null) {
        const dy = oldTop - el.getBoundingClientRect().top;
        if (dy) {
          el.style.transition = "none";
          el.style.transform = `translateY(${dy}px)`;
        }
      }
    }
    void root?.offsetHeight;
    for (const el of siblings) {
      el.style.transition = "";
      el.style.transform = "";
    }
  }

  setTimeout(() => {
    toast.remove();
  }, PROXY_TOAST_FADE_MS);
}

export function showProxyToast(
  message: string,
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
): HTMLElement | null {
  if (typeof document === "undefined") return null;
  let root = document.getElementById("proxy-toast-root");
  if (!root) {
    root = document.createElement("div");
    root.id = "proxy-toast-root";
    root.className = "proxy-toast-stack";
    root.setAttribute("aria-live", "polite");
    document.body.appendChild(root);
  }

  const opts = typeof options === "string" ? { type: options } : options || {};
  const type = opts.type || "info";
  const pending = !!opts.pending;
  const duration =
    opts.duration != null
      ? opts.duration
      : pending
        ? 0
        : type === "fail"
          ? PROXY_TOAST_FAIL_MS
          : PROXY_TOAST_OK_MS;

  if (!pending) {
    const active = Array.from(
      root.querySelectorAll<HTMLElement>(".proxy-toast"),
    ).filter((el) => el.dataset.leaving !== "1" && el.dataset.pending !== "1");
    while (active.length >= MAX_PROXY_TOASTS) {
      const oldest = active.shift();
      if (oldest) dismissProxyToast(oldest);
    }
  }
  const leaving = Array.from(
    root.querySelectorAll<HTMLElement>(".proxy-toast.is-leaving"),
  );
  while (leaving.length > 1) {
    leaving.shift()?.remove();
  }

  const toast = document.createElement("div");
  toast.className = `proxy-toast proxy-toast--${type}`;
  if (pending) toast.dataset.pending = "1";
  toast.setAttribute("role", "status");

  const msgSpan = document.createElement("span");
  msgSpan.className = "proxy-toast-msg";
  msgSpan.textContent = message;

  const closeBtn = document.createElement("button");
  closeBtn.className = "proxy-toast-close";
  closeBtn.type = "button";
  closeBtn.setAttribute("aria-label", "關閉通知");
  closeBtn.textContent = "×";
  closeBtn.addEventListener("click", () => {
    if (typeof opts.onClose === "function") opts.onClose();
    dismissProxyToast(toast);
  });

  toast.appendChild(msgSpan);
  toast.appendChild(closeBtn);
  root.appendChild(toast);

  void toast.offsetHeight;
  toast.classList.add("is-visible");

  if (duration > 0) {
    (toast as any)._timer = setTimeout(
      () => dismissProxyToast(toast),
      duration,
    );
  }
  return toast;
}
