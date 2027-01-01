import { useLayoutEffect, useRef, type KeyboardEvent as ReactKeyboardEvent } from "react";
import gsap from "gsap";
import { prefersReducedMotion } from "../lib/motion";

interface SegmentedProps<T extends string> {
  value: T;
  options: { value: T; label: string; disabled?: boolean }[];
  onChange: (value: T) => void;
  ariaLabel?: string;
}

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
}: SegmentedProps<T>) {
  const rootRef = useRef<HTMLDivElement>(null);
  const firstRun = useRef(true);
  const lastValue = useRef(value);

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;

    const active = root.querySelector<HTMLElement>("button.on");
    if (!active) return;

    if (firstRun.current || lastValue.current === value || prefersReducedMotion()) {
      firstRun.current = false;
      lastValue.current = value;
      gsap.set(active, { clearProps: "transform" });
      return;
    }
    lastValue.current = value;

    const tween = gsap.fromTo(
      active,
      { scale: 0.97 },
      { scale: 1, duration: 0.16, ease: "power2.out", clearProps: "transform" }
    );

    return () => {
      tween.kill();
    };
  }, [value]);

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const { key } = event;
    if (!["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp", "Home", "End"].includes(key)) {
      return;
    }
    const buttons = Array.from(
      rootRef.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []
    );
    if (buttons.length === 0) return;

    const currentIndex = buttons.indexOf(document.activeElement as HTMLButtonElement);
    let nextIndex = currentIndex < 0 ? 0 : currentIndex;
    if (key === "Home") nextIndex = 0;
    else if (key === "End") nextIndex = buttons.length - 1;
    else {
      const delta = key === "ArrowRight" || key === "ArrowDown" ? 1 : -1;
      nextIndex = (Math.max(0, currentIndex) + delta + buttons.length) % buttons.length;
    }

    event.preventDefault();
    const next = buttons[nextIndex];
    next.focus();
    const nextValue = next.dataset.value as T | undefined;
    if (nextValue !== undefined && nextValue !== value) onChange(nextValue);
  };

  return (
    <div
      className="segmented"
      ref={rootRef}
      role="group"
      aria-label={ariaLabel}
      onKeyDown={handleKeyDown}
    >
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          data-value={option.value}
          className={option.value === value ? "on" : ""}
          aria-pressed={option.value === value}
          disabled={option.disabled}
          style={option.disabled ? { opacity: 0.4, cursor: "default" } : undefined}
          onClick={() => !option.disabled && onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}
