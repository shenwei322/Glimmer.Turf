import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Check, LoaderCircle } from "lucide-react";
import { Modal } from "./Modal";

interface LaunchProgressDialogProps {
  open: boolean;
  steps: string[];
  activeStep: number;
  status: string;
  percent: number;
  onCancel: () => void;
  cancellable?: boolean;
  /// 后端尚未给出可量化进度（检查、补全前的准备）时为 true，只展示不确定指示。
  indeterminate?: boolean;
}

const STEP_INTERVAL_MS = 180;
const LOCKED_CANCEL_REASON = "游戏进程已创建，无法安全取消，请稍候";

function prefersReducedMotion() {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/// 启动进度弹窗：按 activeStep 逐个显示完成，避免多个步骤同一帧全部打勾。
export function LaunchProgressDialog({
  open,
  steps,
  activeStep,
  status,
  percent,
  onCancel,
  cancellable = true,
  indeterminate = false,
}: LaunchProgressDialogProps) {
  const goal = Math.max(0, Math.min(steps.length, Math.floor(activeStep) || 0));
  const [displayStep, setDisplayStep] = useState(goal);
  const openedRef = useRef(false);
  const hintId = useId();
  const safePercent = Number.isFinite(percent) ? Math.min(100, Math.max(0, percent)) : 0;
  const rounded = Math.round(safePercent);

  // 只在打开的首帧重置；关闭动画期间保留最后的勾选状态，避免回跳闪烁。
  useLayoutEffect(() => {
    if (!open) {
      openedRef.current = false;
      return;
    }
    const first = !openedRef.current;
    openedRef.current = true;
    const reduced = prefersReducedMotion();
    setDisplayStep((current) => {
      if (reduced) return goal;
      return first ? 0 : Math.min(current, goal);
    });
  }, [open, goal]);

  useEffect(() => {
    if (!open || displayStep >= goal || prefersReducedMotion()) return;
    const timer = window.setTimeout(() => {
      setDisplayStep((current) => Math.min(current + 1, goal));
    }, STEP_INTERVAL_MS);
    return () => window.clearTimeout(timer);
  }, [open, goal, displayStep]);

  const active = displayStep < steps.length ? displayStep : -1;
  const hint = cancellable
    ? "取消只会停止本次启动，不会删除实例或已下载的文件。"
    : LOCKED_CANCEL_REASON;

  return (
    <Modal
      open={open}
      title="启动游戏"
      onClose={onCancel}
      width={520}
      className="launch-progress-modal"
      closable={cancellable}
    >
      <div className="launch-progress-dialog">
        <div className="launch-progress-steps" role="list" aria-label="启动步骤">
          {steps.map((label, index) => (
            <div
              className={`launch-progress-step${index < displayStep ? " done" : index === active ? " active" : ""}`}
              key={label}
              role="listitem"
              aria-current={index === active ? "step" : undefined}
            >
              <span className="launch-progress-dot" aria-hidden="true">
                {index < displayStep ? (
                  <Check size={11} strokeWidth={3} />
                ) : index === active ? (
                  <LoaderCircle size={12} className="spin" />
                ) : null}
              </span>
              <span>{label}</span>
              {index < displayStep ? (
                <span className="sr-only">已完成</span>
              ) : index === active ? (
                <span className="sr-only">进行中</span>
              ) : null}
            </div>
          ))}
        </div>

        <div className="launch-progress-summary">
          <span className="launch-progress-status" role="status" aria-live="polite" aria-atomic="true">
            {status || "正在启动…"}
          </span>
          <strong className={`launch-progress-percent num${indeterminate ? " is-indeterminate" : ""}`}>
            {indeterminate ? "正在处理" : `${rounded}%`}
          </strong>
        </div>
        <div
          className={`launch-progress-track${indeterminate ? " is-indeterminate" : ""}`}
          role="progressbar"
          aria-label={indeterminate ? "启动进度（处理中）" : "启动进度"}
          aria-valuemin={indeterminate ? undefined : 0}
          aria-valuemax={indeterminate ? undefined : 100}
          aria-valuenow={indeterminate ? undefined : rounded}
          aria-valuetext={indeterminate ? "正在处理" : undefined}
        >
          <div
            className={`launch-progress-fill${indeterminate ? " is-indeterminate" : ""}`}
            style={indeterminate ? undefined : { width: `${safePercent}%` }}
          />
        </div>

        <div className="launch-progress-actions">
          <span
            className={`launch-progress-hint${cancellable ? "" : " is-locked"}`}
            id={hintId}
            title={hint}
          >
            {hint}
          </span>
          <button
            type="button"
            className="btn launch-progress-cancel"
            onClick={onCancel}
            disabled={!cancellable}
            title={cancellable ? "取消本次启动（不会删除实例或已下载的文件）" : LOCKED_CANCEL_REASON}
            aria-describedby={hintId}
          >
            取消
          </button>
        </div>
      </div>
    </Modal>
  );
}
