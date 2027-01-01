import { useLayoutEffect, useRef } from "react";
import gsap from "gsap";
import { Loader2 } from "lucide-react";
import { prefersReducedMotion } from "../lib/motion";

interface LoadingStateProps {
  label: string;
  hint?: string;
}

export function LoadingState({ label, hint }: LoadingStateProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const entered = useRef(false);

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const targets = ".loading-state-icon, .loading-state-text > *";
    const dotNodes = root.querySelectorAll<HTMLElement>(".loading-state-dot");
    const spinnerNodes = root.querySelectorAll<HTMLElement>(".loading-state-spinner");

    if (entered.current || prefersReducedMotion()) {
      entered.current = true;
      gsap.set(root.querySelectorAll(targets), { clearProps: "opacity,transform" });
      gsap.set(dotNodes, { clearProps: "opacity,transform" });
      gsap.set(spinnerNodes, { clearProps: "transform" });
      return;
    }
    entered.current = true;

    const ctx = gsap.context(() => {
      gsap.fromTo(
        targets,
        { y: 6, opacity: 0 },
        { y: 0, opacity: 1, duration: 0.28, stagger: 0.05, ease: "power3.out" }
      );
    }, root);

    const spin = gsap.to(spinnerNodes, {
      rotate: 360,
      duration: 0.95,
      ease: "none",
      repeat: -1,
      transformOrigin: "50% 50%",
    });

    const dotTween = gsap.to(dotNodes, {
      opacity: 0.25,
      scale: 0.7,
      duration: 0.42,
      ease: "power2.inOut",
      repeat: -1,
      yoyo: true,
      stagger: 0.14,
    });

    return () => {
      spin.kill();
      dotTween.kill();
      ctx.revert();
      gsap.set(dotNodes, { clearProps: "opacity,transform" });
    };
  }, []);

  return (
    <div className="loading-state" ref={rootRef} role="status" aria-live="polite">
      <span className="loading-state-icon">
        <Loader2 className="loading-state-spinner" size={26} strokeWidth={1.8} />
      </span>
      <div className="loading-state-text">
        <span className="loading-state-label">
          {label}
          <span className="loading-state-dots" aria-hidden="true">
            <i className="loading-state-dot" />
            <i className="loading-state-dot" />
            <i className="loading-state-dot" />
          </span>
        </span>
        {hint && <span className="loading-state-hint">{hint}</span>}
      </div>
    </div>
  );
}
