import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import gsap from "gsap";
import { Check, ChevronDown } from "lucide-react";

export interface SelectOption {
  value: string;
  label: string;
  sub?: string;
  hint?: string;
}

interface SelectProps {
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  ariaLabel?: string;
  placement?: "bottom" | "top";
  triggerClassName?: string;
}

export function Select({
  value,
  options,
  onChange,
  ariaLabel,
  placement = "bottom",
  triggerClassName,
}: SelectProps) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [anchor, setAnchor] = useState<CSSProperties | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const optionId = (index: number) => `${listId}-option-${index}`;

  const current = options.find((option) => option.value === value) ?? options[0];

  /// 菜单挂在 body 上，位置按触发器的视口坐标算，避免被滚动容器与卡片裁剪。
  const place = useCallback(() => {
    const trigger = rootRef.current?.querySelector<HTMLElement>(".select-trigger");
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const minWidth = Math.max(rect.width, 240);
    const edge = 8;
    const up = placement === "top";
    const room = up ? rect.top - edge - 6 : window.innerHeight - rect.bottom - edge - 6;
    setAnchor({
      position: "fixed",
      minWidth,
      maxHeight: Math.max(120, room),
      maxWidth: up
        ? `calc(100vw - ${Math.max(edge, rect.left) + edge}px)`
        : `calc(100vw - ${edge * 2}px)`,
      ...(up
        ? { bottom: window.innerHeight - rect.top + 6, left: Math.max(edge, rect.left) }
        : { top: rect.bottom + 6, right: Math.max(edge, window.innerWidth - rect.right) }),
    });
  }, [placement]);

  const openMenu = useCallback(
    (preferred?: number) => {
      if (options.length === 0) return;
      const selected = options.findIndex((option) => option.value === value);
      place();
      setActiveIndex(preferred ?? (selected >= 0 ? selected : 0));
      setOpen(true);
    },
    [options, place, value]
  );

  const closeMenu = useCallback((restoreFocus = true) => {
    setOpen(false);
    if (restoreFocus) triggerRef.current?.focus();
  }, []);

  const choose = useCallback(
    (index: number) => {
      const option = options[index];
      if (!option) return;
      onChange(option.value);
      setOpen(false);
      triggerRef.current?.focus();
    },
    [onChange, options]
  );

  const moveActive = useCallback(
    (delta: number) => {
      if (options.length === 0) return;
      setActiveIndex((active) => {
        const start = active < 0 ? 0 : active;
        return (start + delta + options.length) % options.length;
      });
    },
    [options.length]
  );

  const toggle = () => {
    if (open) {
      setOpen(false);
      return;
    }
    openMenu();
  };

  const handleTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const { key } = event;
    const selected = options.findIndex((option) => option.value === value);

    if (key === "ArrowDown" || key === "ArrowUp") {
      event.preventDefault();
      if (!open) {
        const fallback = key === "ArrowDown" ? 0 : Math.max(0, options.length - 1);
        openMenu(selected >= 0 ? selected : fallback);
      } else {
        moveActive(key === "ArrowDown" ? 1 : -1);
      }
      return;
    }
    if ((key === "Home" || key === "End") && open) {
      event.preventDefault();
      setActiveIndex(key === "Home" ? 0 : options.length - 1);
      return;
    }
    if ((key === "Enter" || key === " ") && open) {
      event.preventDefault();
      choose(activeIndex >= 0 ? activeIndex : Math.max(0, selected));
      return;
    }
    if (key === "Escape" && open) {
      event.preventDefault();
      event.stopPropagation();
      closeMenu();
      return;
    }
    if (key === "Tab" && open) {
      setOpen(false);
      return;
    }
    // 首字母定位：输入字符时跳到下一个以该字符开头的选项（大小写不敏感）。
    if (key.length === 1 && !event.nativeEvent.isComposing) {
      const needle = key.toLowerCase();
      if (!open) {
        const match = options.findIndex((option) => option.label.toLowerCase().startsWith(needle));
        if (match >= 0) {
          event.preventDefault();
          openMenu(match);
        }
        return;
      }
      const start = activeIndex + 1;
      const ordered = [...options.slice(start), ...options.slice(0, start)];
      const offset = ordered.findIndex((option) => option.label.toLowerCase().startsWith(needle));
      if (offset >= 0) {
        event.preventDefault();
        setActiveIndex((start + offset) % options.length);
      }
    }
  };

  useEffect(() => {
    if (!open) return;

    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (rootRef.current?.contains(target)) return;
      if (menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeMenu();
    };
    /// 滚动时跟随触发器重算位置：点击底部触发器可能触发焦点滚动，直接关闭会让菜单一开就消失。
    const follow = () => place();

    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKey);
    window.addEventListener("resize", follow);
    window.addEventListener("scroll", follow, true);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKey);
      window.removeEventListener("resize", follow);
      window.removeEventListener("scroll", follow, true);
    };
  }, [open, place, closeMenu]);

  useLayoutEffect(() => {
    if (!open || !menuRef.current) return;

    const menu = menuRef.current;
    const offset = placement === "top" ? 6 : -6;

    const ctx = gsap.context(() => {
      gsap.fromTo(
        menu,
        { opacity: 0, y: offset, scale: 0.98 },
        { opacity: 1, y: 0, scale: 1, duration: 0.18, ease: "power2.out" }
      );
      gsap.fromTo(
        ".select-option",
        { y: 4, opacity: 0 },
        { y: 0, opacity: 1, duration: 0.16, stagger: 0.018, ease: "power2.out", delay: 0.02 }
      );
    }, menu);

    return () => ctx.revert();
  }, [open, placement]);

  useEffect(() => {
    if (!open || activeIndex < 0) return;
    const option = menuRef.current?.querySelectorAll<HTMLElement>(".select-option")[activeIndex];
    option?.scrollIntoView({ block: "nearest" });
  }, [open, activeIndex]);

  return (
    <div className={`select${open ? " open" : ""}`} ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`select-trigger${triggerClassName ? ` ${triggerClassName}` : ""}`}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open && activeIndex >= 0 ? optionId(activeIndex) : undefined}
        onClick={toggle}
        onKeyDown={handleTriggerKeyDown}
      >
        <span className="select-value">
          {current?.label}
          {current?.hint && <span className="select-hint">{current.hint}</span>}
        </span>
        <ChevronDown size={15} />
      </button>

      {open &&
        anchor &&
        createPortal(
          <div
            className={`select-menu${placement === "top" ? " up" : ""}`}
            style={anchor}
            ref={menuRef}
            role="listbox"
            id={listId}
            aria-label={ariaLabel}
          >
            {options.map((option, index) => (
              <button
                key={option.value}
                id={optionId(index)}
                type="button"
                role="option"
                tabIndex={-1}
                aria-selected={option.value === value}
                className={`select-option${option.value === value ? " on" : ""}${
                  index === activeIndex ? " active" : ""
                }`}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={() => choose(index)}
              >
                <span className="option-main">
                  <span>
                    {option.label}
                    {option.hint && !option.sub && (
                      <span className="option-hint">{option.hint}</span>
                    )}
                  </span>
                  {option.sub && <span className="option-sub">{option.sub}</span>}
                </span>
                {option.value === value && <Check size={14} className="select-check" />}
              </button>
            ))}
          </div>,
          document.body
        )}
    </div>
  );
}
