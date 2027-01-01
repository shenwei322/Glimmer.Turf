import { useEffect, useLayoutEffect, useRef, useState } from "react";
import gsap from "gsap";
import { Minus, Square, X } from "lucide-react";
import { getCurrentWindow } from "@tauri-apps/api/window";

const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export function TitleBar() {
  const [maximized, setMaximized] = useState(false);
  const rootRef = useRef<HTMLElement>(null);

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      gsap.set(root.querySelectorAll(".titlebar-btn"), { opacity: 1, y: 0 });
      return;
    }

    const ctx = gsap.context(() => {
      gsap.fromTo(
        ".titlebar-btn",
        { opacity: 0, y: -4 },
        { opacity: 1, y: 0, duration: 0.24, stagger: 0.03, ease: "power2.out" }
      );
    }, root);

    return () => ctx.revert();
  }, []);

  useEffect(() => {
    if (!isTauri) return;

    let unlisten: (() => void) | undefined;
    let disposed = false;

    (async () => {
      try {
        const win = getCurrentWindow();
        if (disposed) return;
        const current = await win.isMaximized();
        if (!disposed) setMaximized(current);
        const off = await win.onResized(async () => {
          try {
            const next = await win.isMaximized();
            if (!disposed) setMaximized(next);
          } catch {
            // 窗口销毁过程中查询状态可能失败，保留上一次状态。
          }
        });
        if (disposed) off();
        else unlisten = off;
      } catch {
        // 非窗口环境或接口不可用时保持默认的未最大化图标。
      }
    })();

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  if (!isTauri) return null;

  const run = async (kind: "min" | "max" | "close") => {
    const win = getCurrentWindow();
    if (kind === "min") await win.minimize();
    else if (kind === "max") await win.toggleMaximize();
    else await win.close();
  };

  return (
    <header className="titlebar" data-tauri-drag-region ref={rootRef}>
      <div className="titlebar-actions">
        <button
          type="button"
          className="titlebar-btn"
          onClick={() => run("min")}
          aria-label="最小化"
          title="最小化"
        >
          <Minus size={15} strokeWidth={1.6} />
        </button>
        <button
          type="button"
          className="titlebar-btn"
          onClick={() => run("max")}
          aria-label={maximized ? "还原" : "最大化"}
          title={maximized ? "还原" : "最大化"}
        >
          {maximized ? (
            <svg
              width="13"
              height="13"
              viewBox="0 0 13 13"
              fill="none"
              aria-hidden="true"
            >
              <rect
                x="4"
                y="1.5"
                width="7.5"
                height="7.5"
                rx="1"
                stroke="currentColor"
                strokeWidth="1.35"
              />
              <path
                d="M9.2 11.3H2.4a1.1 1.1 0 0 1-1.1-1.1V3.3"
                stroke="currentColor"
                strokeWidth="1.35"
                strokeLinecap="round"
              />
            </svg>
          ) : (
            <Square size={10} strokeWidth={1.6} />
          )}
        </button>
        <button
          type="button"
          className="titlebar-btn close"
          onClick={() => run("close")}
          aria-label="关闭"
          title="关闭"
        >
          <X size={15} strokeWidth={1.6} />
        </button>
      </div>
    </header>
  );
}
