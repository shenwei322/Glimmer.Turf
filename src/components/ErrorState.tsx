import { useLayoutEffect, useRef } from "react";
import gsap from "gsap";
import { RefreshCw, TriangleAlert } from "lucide-react";
import { prefersReducedMotion } from "../lib/motion";

interface ErrorStateProps {
  message: string;
  onRetry?: () => void;
  retryLabel?: string;
}

export function ErrorState({ message, onRetry, retryLabel = "重试" }: ErrorStateProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const entered = useRef(false);

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const targets = ".error-state-icon, .error-state-message, .error-state-action";

    if (entered.current || prefersReducedMotion()) {
      entered.current = true;
      gsap.set(root.querySelectorAll(targets), { clearProps: "opacity,transform" });
      return;
    }
    entered.current = true;

    const ctx = gsap.context(() => {
      gsap.fromTo(targets, { opacity: 0, y: 6 }, {
        opacity: 1,
        y: 0,
        duration: 0.28,
        stagger: 0.05,
        ease: "power3.out",
        clearProps: "opacity,transform",
      });
    }, root);

    return () => {
      ctx.revert();
    };
  }, [message]);

  return (
    <div className="error-state" ref={rootRef} role="alert">
      <span className="error-state-icon">
        <span className="error-state-ring" aria-hidden="true" />
        <TriangleAlert size={24} strokeWidth={1.9} />
      </span>
      <span className="error-state-message">{message}</span>
      {onRetry && (
        <button type="button" className="btn outline error-state-action" onClick={onRetry}>
          <RefreshCw size={14} />
          {retryLabel}
        </button>
      )}
    </div>
  );
}
