import { useLayoutEffect, useRef } from "react";
import gsap from "gsap";
import { Inbox } from "lucide-react";
import { prefersReducedMotion } from "../lib/motion";

interface EmptyStateProps {
  label: string;
  hint?: string;
}

export function EmptyState({ label, hint }: EmptyStateProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const entered = useRef(false);

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const targets = ".empty-state-icon, .empty-state-text > *";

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

    return () => ctx.revert();
  }, [label]);

  return (
    <div className="empty-state" ref={rootRef}>
      <span className="empty-state-icon">
        <Inbox size={22} strokeWidth={1.8} />
      </span>
      <div className="empty-state-text">
        <span className="empty-state-label">{label}</span>
        {hint && <span className="empty-state-hint">{hint}</span>}
      </div>
    </div>
  );
}
