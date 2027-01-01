import { useLayoutEffect, useRef } from "react";
import gsap from "gsap";
import { prefersReducedMotion } from "../lib/motion";

interface ToggleProps {
  checked: boolean;
  onChange: (value: boolean) => void;
  label?: string;
}

export function Toggle({ checked, onChange, label }: ToggleProps) {
  const knobRef = useRef<HTMLSpanElement>(null);
  const firstRun = useRef(true);
  const lastChecked = useRef(checked);
  const tweenRef = useRef<gsap.core.Tween | null>(null);

  useLayoutEffect(() => {
    const knob = knobRef.current;
    if (!knob) return;
    const target = checked ? 16 : 0;

    if (
      firstRun.current ||
      lastChecked.current === checked ||
      prefersReducedMotion()
    ) {
      firstRun.current = false;
      lastChecked.current = checked;
      tweenRef.current?.kill();
      tweenRef.current = null;
      gsap.set(knob, { x: target });
      return;
    }

    lastChecked.current = checked;
    tweenRef.current?.kill();
    tweenRef.current = gsap.to(knob, { x: target, duration: 0.26, ease: "power3.out" });
    return () => {
      tweenRef.current?.kill();
      tweenRef.current = null;
    };
  }, [checked]);

  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label ?? "切换开关"}
      className={`switch${checked ? " is-on" : ""}`}
      onClick={() => onChange(!checked)}
    >
      <span className="switch-knob" ref={knobRef} />
    </button>
  );
}
