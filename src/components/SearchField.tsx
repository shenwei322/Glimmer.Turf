import { useEffect, useRef } from "react";
import { Search, X } from "lucide-react";

interface SearchFieldProps {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  ariaLabel?: string;
  className?: string;
  ariaControls?: string;
  ariaExpanded?: boolean;
}

/// 统一的搜索输入：可清除、Esc 清空、按 `/` 在非输入状态快捷聚焦当前页搜索框。
export function SearchField({
  value,
  onChange,
  placeholder,
  ariaLabel,
  className,
  ariaControls,
  ariaExpanded,
}: SearchFieldProps) {
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      // 弹窗打开时不抢占焦点；同页多个搜索框只处理当前可见的那个。
      if (document.querySelector(".modal-overlay")) return;
      if (document.querySelector(".select-menu")) return;
      const input = inputRef.current;
      if (!input || input.offsetParent === null) return;
      event.preventDefault();
      input.focus();
      input.select();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  return (
    <div className={`search${className ? ` ${className}` : ""}`}>
      <Search size={15} />
      <input
        ref={inputRef}
        className="input"
        type="text"
        placeholder={placeholder}
        aria-label={ariaLabel ?? placeholder}
        aria-controls={ariaControls}
        aria-expanded={ariaExpanded}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape" && value) {
            event.preventDefault();
            event.stopPropagation();
            onChange("");
          }
        }}
      />
      {value && (
        <button
          type="button"
          className="search-clear"
          title="清除搜索（Esc）"
          aria-label="清除搜索"
          onClick={() => {
            onChange("");
            inputRef.current?.focus();
          }}
        >
          <X size={13} />
        </button>
      )}
    </div>
  );
}
