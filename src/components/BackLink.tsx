import { ArrowLeft } from "lucide-react";

interface BackLinkProps {
  onBack: () => void;
  label?: string;
}

export function BackLink({ onBack, label = "返回" }: BackLinkProps) {
  return (
    <button type="button" className="back-link" onClick={onBack} aria-label={label} title={label}>
      <ArrowLeft size={14} />
      <span>{label}</span>
    </button>
  );
}
