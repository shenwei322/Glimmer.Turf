import { CheckCircle2, Circle, CircleDashed, LoaderCircle, XCircle } from "lucide-react";
import type { TaskStep } from "../lib/downloadTasks";

interface InstallStepsListProps {
  steps: TaskStep[];
  className?: string;
}

export function InstallStepsList({ steps, className = "" }: InstallStepsListProps) {
  return (
    <ul className={`dl-steps${className ? ` ${className}` : ""}`}>
      {steps.map((step) => (
        <li key={step.id} className={`dl-step is-${step.status}`}>
          <span className="dl-step-icon" aria-hidden="true">
            {step.status === "done" ? (
              <CheckCircle2 size={13} />
            ) : step.status === "active" ? (
              <LoaderCircle size={13} className="spin" />
            ) : step.status === "failed" ? (
              <XCircle size={13} />
            ) : step.status === "skipped" ? (
              <CircleDashed size={13} />
            ) : (
              <Circle size={13} />
            )}
          </span>
          <span className="dl-step-label">{step.label}</span>
          {step.status === "active" && (step.percent ?? 0) > 0 && (
            <span className="dl-step-percent">{Math.round(step.percent ?? 0)}%</span>
          )}
        </li>
      ))}
    </ul>
  );
}
