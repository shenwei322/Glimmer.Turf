import { useEffect, useState } from "react";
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
}: LaunchProgressDialogProps) {
  const [displayStep, setDisplayStep] = useState(() => (open ? 0 : activeStep));
  const [tracked, setTracked] = useState({ open, activeStep });

  if (open !== tracked.open || activeStep !== tracked.activeStep) {
    const wasOpen = tracked.open;
    setTracked({ open, activeStep });
    if (open && !wasOpen) setDisplayStep(0);
    else if (activeStep < displayStep) setDisplayStep(activeStep);
  }

  useEffect(() => {
    if (!open || activeStep <= displayStep) return;
    const timer = window.setTimeout(() => {
      setDisplayStep((current) => Math.min(current + 1, activeStep));
    }, 180);
    return () => window.clearTimeout(timer);
  }, [open, activeStep, displayStep]);

  const active = displayStep < steps.length ? displayStep : -1;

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
        <div className="launch-progress-steps">
          {steps.map((label, index) => (
            <div
              className={`launch-progress-step${index < displayStep ? " done" : index === active ? " active" : ""}`}
              key={label}
            >
              <span className="launch-progress-dot">
                {index < displayStep ? (
                  <Check size={11} strokeWidth={3} />
                ) : index === active ? (
                  <LoaderCircle size={12} className="spin" />
                ) : null}
              </span>
              <span>{label}</span>
            </div>
          ))}
        </div>

        <div className="launch-progress-summary">
          <span>{status || "正在启动…"}</span>
          <strong>{Math.round(percent)}%</strong>
        </div>
        <div className="launch-progress-track">
          <div className="launch-progress-fill" style={{ width: `${Math.max(percent, 2)}%` }} />
        </div>

        <div className="launch-progress-actions">
          <span>{cancellable ? "正在启动…" : "游戏已启动，正在进入…"}</span>
          <button type="button" className="btn" onClick={onCancel} disabled={!cancellable}>
            取消
          </button>
        </div>
      </div>
    </Modal>
  );
}
