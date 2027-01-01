import { useEffect, useRef, useState } from "react";
import { normalizeSpeed } from "../lib/downloadTasks";

const SAMPLE_MS = 500;
const MAX_POINTS = 40;

interface DownloadSpeedGraphProps {
  speed: number;
  paused?: boolean;
  className?: string;
}

/// 每 500ms 采样一次当前速度（约 20 秒窗口），只画一条轻量面积折线；暂停时冻结采样。
export function DownloadSpeedGraph({ speed, paused = false, className = "" }: DownloadSpeedGraphProps) {
  const safeSpeed = normalizeSpeed(speed);
  const speedRef = useRef(safeSpeed);
  const pausedRef = useRef(paused);
  const [history, setHistory] = useState<number[]>(() => (safeSpeed > 0 ? [safeSpeed] : []));

  useEffect(() => {
    speedRef.current = safeSpeed;
  }, [safeSpeed]);

  useEffect(() => {
    pausedRef.current = paused;
  }, [paused]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (pausedRef.current) return;
      setHistory((current) => [...current.slice(-(MAX_POINTS - 1)), speedRef.current]);
    }, SAMPLE_MS);
    return () => window.clearInterval(timer);
  }, []);

  // 单个样本按当前速度拉一小段水平线，避免首个采样周期内曲线区空白。
  const points = history.length === 1 ? [history[0], history[0]] : history;
  const max = Math.max(...points, 1);
  const count = points.length;
  const px = (index: number) => (count <= 1 ? 0 : (index / (count - 1)) * 100);
  const py = (value: number) => 100 - (value / max) * 92 - 4;
  const linePath = points
    .map((value, index) => `${index === 0 ? "M" : "L"}${px(index).toFixed(2)},${py(value).toFixed(2)}`)
    .join(" ");
  const areaPath = count > 1 ? `${linePath} L100,100 L0,100 Z` : "";

  return (
    <div
      className={`dl-speed-graph${paused ? " is-paused" : ""}${className ? ` ${className}` : ""}`}
      aria-hidden="true"
    >
      <svg viewBox="0 0 100 100" preserveAspectRatio="none">
        {areaPath && <path d={areaPath} className="dl-speed-graph-area" />}
        {count > 1 && <path d={linePath} className="dl-speed-graph-line" />}
      </svg>
    </div>
  );
}
