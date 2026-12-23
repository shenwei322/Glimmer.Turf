import { useEffect, useRef, useState } from "react";
import { formatSpeed } from "../lib/download";
import { normalizeSpeed } from "../lib/downloadTasks";

const SAMPLE_MS = 500;
const MAX_POINTS = 40;

interface DownloadSpeedGraphProps {
  speed: number;
  paused?: boolean;
  className?: string;
}

/// 每 500ms 采样一次当前速度（约 20 秒窗口），手绘 SVG 面积图，颜色跟随父级 currentColor。
export function DownloadSpeedGraph({ speed, paused = false, className = "" }: DownloadSpeedGraphProps) {
  const safeSpeed = normalizeSpeed(speed);
  const speedRef = useRef(safeSpeed);
  const [history, setHistory] = useState<number[]>(() => (safeSpeed > 0 ? [safeSpeed] : []));

  useEffect(() => {
    speedRef.current = safeSpeed;
  }, [safeSpeed]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      setHistory((current) => [...current.slice(-(MAX_POINTS - 1)), speedRef.current]);
    }, SAMPLE_MS);
    return () => window.clearInterval(timer);
  }, []);

  const max = Math.max(...history, 1);
  const count = history.length;
  const px = (index: number) => (count <= 1 ? 0 : (index / (count - 1)) * 100);
  const py = (value: number) => 100 - (value / max) * 92 - 4;
  const linePath = history
    .map((value, index) => `${index === 0 ? "M" : "L"}${px(index).toFixed(2)},${py(value).toFixed(2)}`)
    .join(" ");
  const areaPath = count > 1 ? `${linePath} L100,100 L0,100 Z` : "";

  return (
    <div className={`dl-speed-graph${paused ? " is-paused" : ""}${className ? ` ${className}` : ""}`}>
      <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        {areaPath && <path d={areaPath} className="dl-speed-graph-area" />}
        {count > 1 && <path d={linePath} className="dl-speed-graph-line" />}
      </svg>
      <div className="dl-speed-graph-value">{paused ? "已暂停" : formatSpeed(safeSpeed) || "—"}</div>
    </div>
  );
}
