import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import gsap from "gsap";
import {
  Activity,
  Clock3,
  Cpu,
  FileText,
  FolderOpen,
  MemoryStick,
  Play,
  RefreshCw,
  Square,
  TriangleAlert,
} from "lucide-react";
import { BackLink } from "../components/BackLink";
import { EmptyState } from "../components/EmptyState";
import { InstanceIcon } from "../components/InstanceIcon";
import { Modal } from "../components/Modal";
import { loaderLabel, type RunningGame } from "../data";
import {
  downloadApi,
  formatBytes,
  isDesktop,
  type GameProcessStats,
} from "../lib/download";

interface RunningPageProps {
  games: RunningGame[];
  onToast: (message: string) => void;
  onStop: (id: string) => void;
  onOpenLogs: (game: RunningGame) => void;
  onRefresh: () => void;
  onBack: () => void;
}

interface ProcessHistory {
  memory: number[];
  cpu: number[];
}

const HISTORY_LIMIT = 24;
const SAMPLE_MS = 2000;
const SPARK_WIDTH = 96;
const SPARK_HEIGHT = 30;

function formatElapsed(ms: number) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;

  if (hours > 0) return `${hours} 时 ${minutes} 分`;
  if (minutes > 0) return `${minutes} 分 ${seconds} 秒`;
  return `${seconds} 秒`;
}

function formatStart(timestamp: number) {
  return new Date(timestamp).toLocaleTimeString("zh-CN", { hour12: false });
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

/// 内存与 CPU 的迷你趋势图：只画最近若干次采样，数据不足两个点时等待下一轮。
function Sparkline({ values, label }: { values: number[]; label: string }) {
  if (values.length < 2) {
    return <span className="proc-spark-empty">采样中…</span>;
  }

  const padX = 3;
  const padY = 4;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const flat = max === min;
  const span = max - min || 1;
  const points = values.map((value, index) => {
    const x = padX + (index / (values.length - 1)) * (SPARK_WIDTH - padX * 2);
    const y = flat
      ? SPARK_HEIGHT / 2
      : SPARK_HEIGHT - padY - ((value - min) / span) * (SPARK_HEIGHT - padY * 2);
    return [x, y] as const;
  });
  const line = points.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
  const area = `${padX},${SPARK_HEIGHT - padY} ${line} ${SPARK_WIDTH - padX},${SPARK_HEIGHT - padY}`;
  const last = points[points.length - 1];

  return (
    <svg
      className="proc-spark"
      width={SPARK_WIDTH}
      height={SPARK_HEIGHT}
      viewBox={`0 0 ${SPARK_WIDTH} ${SPARK_HEIGHT}`}
      role="img"
      aria-label={`${label}趋势`}
    >
      <polygon points={area} />
      <polyline points={line} />
      <circle cx={last[0]} cy={last[1]} r="2" />
    </svg>
  );
}

export function RunningPage({
  games,
  onToast,
  onStop,
  onOpenLogs,
  onRefresh,
  onBack,
}: RunningPageProps) {
  const [now, setNow] = useState(() => Date.now());
  const [stats, setStats] = useState<Record<number, GameProcessStats>>({});
  const [history, setHistory] = useState<Record<number, ProcessHistory>>({});
  const [refreshing, setRefreshing] = useState(false);
  const [stopping, setStopping] = useState<RunningGame | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  const readProcesses = useCallback(
    async (list: RunningGame[], alive: () => boolean = () => true) => {
      if (!isDesktop() || list.length === 0) {
        return [] as Array<readonly [number, GameProcessStats | null]>;
      }
      const rows = await Promise.all(
        list.map(async (game) => {
          const value = await downloadApi.gameProcessStats(game.pid).catch(() => null);
          return [game.pid, value] as const;
        })
      );
      if (!alive()) return rows;

      const byPid = new Map(rows);
      // 只保留当前仍在运行的进程；单个进程偶发读取失败时沿用上一次数据，避免指标闪烁。
      setStats((prev) => {
        const next: Record<number, GameProcessStats> = {};
        for (const game of list) {
          const fresh = byPid.get(game.pid);
          if (fresh) next[game.pid] = fresh;
          else if (prev[game.pid]) next[game.pid] = prev[game.pid];
        }
        return next;
      });
      setHistory((prev) => {
        const next: Record<number, ProcessHistory> = {};
        for (const game of list) {
          const fresh = byPid.get(game.pid) ?? null;
          const previous = prev[game.pid];
          if (!fresh) {
            if (previous) next[game.pid] = previous;
            continue;
          }
          const base = previous ?? { memory: [], cpu: [] };
          next[game.pid] = {
            memory: [...base.memory, fresh.workingSet].slice(-HISTORY_LIMIT),
            cpu:
              fresh.cpuPercent === null
                ? base.cpu
                : [...base.cpu, fresh.cpuPercent].slice(-HISTORY_LIMIT),
          };
        }
        return next;
      });
      return rows;
    },
    []
  );

  const refresh = async () => {
    setNow(Date.now());
    onRefresh();
    if (!isDesktop()) {
      onToast("刷新进程状态需在桌面窗口中运行");
      return;
    }
    if (games.length === 0) {
      onToast("没有正在运行的游戏");
      return;
    }

    setRefreshing(true);
    try {
      const rows = await readProcesses(games);
      const readable = rows.some(([, value]) => value !== null);
      const total = rows.reduce((sum, [, value]) => sum + (value?.workingSet ?? 0), 0);
      onToast(readable ? `已刷新，当前占用 ${formatBytes(total)}` : "进程仍在运行，但进程数据读取失败");
    } catch (error) {
      onToast(errorText(error));
    } finally {
      setRefreshing(false);
    }
  };

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!isDesktop() || games.length === 0) return;
    let alive = true;
    const read = () => {
      void readProcesses(games, () => alive);
    };
    read();
    const timer = window.setInterval(read, SAMPLE_MS);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [games, readProcesses]);

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;

    const ctx = gsap.context(() => {
      gsap.from(".page-head > *", {
        y: 10,
        opacity: 0,
        duration: 0.4,
        stagger: 0.06,
        ease: "power3.out",
      });
      gsap.from(".running-overview, .proc-card", {
        y: 12,
        opacity: 0,
        duration: 0.4,
        stagger: 0.06,
        ease: "power3.out",
        delay: 0.06,
      });
    }, root);

    return () => ctx.revert();
  }, []);

  const openInstanceDir = async (game: RunningGame) => {
    try {
      const overview = await downloadApi.instanceOverview(game.versionId);
      await downloadApi.openPath(overview.path);
    } catch (error) {
      onToast(errorText(error));
    }
  };

  const confirmStop = () => {
    if (!stopping) return;
    const target = stopping;
    setStopping(null);
    onStop(target.id);
  };

  const items = games.map((game) => ({
    game,
    stats: stats[game.pid],
    history: history[game.pid],
  }));
  const memoryReadable = items.some((item) => item.stats);
  const totalMemory = items.reduce((sum, item) => sum + (item.stats?.workingSet ?? 0), 0);
  const cpuReadings = items
    .map((item) => item.stats?.cpuPercent)
    .filter((value): value is number => value !== null && value !== undefined);
  const totalCpu = cpuReadings.reduce((sum, value) => sum + value, 0);
  const maxElapsed = items.length
    ? Math.max(...items.map((item) => now - item.game.startedAt))
    : 0;

  return (
    <div className="page" ref={rootRef}>
      <header className="page-head">
        <div>
          <BackLink onBack={onBack} />
          <h1 className="page-title">运行游戏</h1>
          <p className="page-sub">实时查看游戏进程的资源占用与运行状态</p>
        </div>
        <div className="head-actions">
          <button
            type="button"
            className="btn outline"
            onClick={() => void refresh()}
            disabled={refreshing}
          >
            <RefreshCw size={15} className={refreshing ? "spin" : undefined} />
            刷新
          </button>
        </div>
      </header>

      {games.length === 0 ? (
        <div className="running-empty">
          <EmptyState
            label="没有正在运行的游戏"
            hint="在首页或实例管理点击启动后，运行中的进程会出现在这里"
          />
          <div className="running-empty-actions">
            <button type="button" className="btn primary" onClick={onBack}>
              <Play size={14} fill="currentColor" />
              前往启动游戏
            </button>
          </div>
        </div>
      ) : (
        <>
          <section className="card running-overview" aria-label="进程总览">
            <div className="running-overview-status">
              <span className="running-overview-icon" aria-hidden="true">
                <Activity size={18} />
              </span>
              <div>
                <strong>{games.length} 个游戏进程正在运行</strong>
                <span>每 {SAMPLE_MS / 1000} 秒自动刷新进程数据</span>
              </div>
            </div>
            <div className="running-overview-stats">
              <div className="running-overview-stat">
                <span>合计内存</span>
                <strong>{memoryReadable ? formatBytes(totalMemory) : "—"}</strong>
              </div>
              <div className="running-overview-stat">
                <span>合计 CPU</span>
                <strong>{cpuReadings.length ? `${totalCpu.toFixed(1)}%` : "—"}</strong>
              </div>
              <div className="running-overview-stat">
                <span>最长运行</span>
                <strong>{formatElapsed(maxElapsed)}</strong>
              </div>
            </div>
          </section>

          <div className="proc-list">
            {items.map(({ game, stats: current, history: samples }) => {
              const loader = game.loaderName || loaderLabel[game.loader] || "原版";
              const isVanilla = loader === "原版" || loader.toLowerCase() === "vanilla";
              return (
                <article className="card proc-card" key={game.id}>
                  <div className="proc-card-head">
                    <span className="proc-icon">
                      <InstanceIcon
                        size={46}
                        version={game.versionId}
                        iconUrl={game.iconUrl}
                        loader={loader}
                      />
                    </span>

                    <div className="proc-identity">
                      <div className="proc-title">
                        <h2 title={game.versionId}>{game.versionId}</h2>
                        <span className={`proc-tag${isVanilla ? "" : " modded"}`}>{loader}</span>
                        <span className="proc-live">
                          <span className="proc-live-dot" aria-hidden="true" />
                          运行中
                        </span>
                      </div>
                      <div className="proc-sub">
                        <span>PID {game.pid}</span>
                        <span aria-hidden="true">·</span>
                        <span>Java 进程</span>
                        {game.gameVersion && game.gameVersion !== game.versionId && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>Minecraft {game.gameVersion}</span>
                          </>
                        )}
                      </div>
                    </div>

                    <div className="proc-actions">
                      <button
                        type="button"
                        className="btn outline proc-action"
                        title="查看该实例的游戏日志"
                        onClick={() => onOpenLogs(game)}
                      >
                        <FileText size={14} />
                        日志
                      </button>
                      <button
                        type="button"
                        className="btn outline proc-action"
                        title="打开该实例的目录"
                        onClick={() => void openInstanceDir(game)}
                      >
                        <FolderOpen size={14} />
                        目录
                      </button>
                      <button
                        type="button"
                        className="btn outline proc-action proc-stop"
                        title="结束该游戏进程"
                        onClick={() => setStopping(game)}
                      >
                        <Square size={11} fill="currentColor" />
                        结束进程
                      </button>
                    </div>
                  </div>

                  <div className="proc-metrics">
                    <div className="proc-metric">
                      <span className="proc-metric-label">
                        <Clock3 size={13} />
                        运行时长
                      </span>
                      <div className="proc-metric-value-row">
                        <strong>{formatElapsed(now - game.startedAt)}</strong>
                      </div>
                      <span className="proc-metric-note">启动于 {formatStart(game.startedAt)}</span>
                    </div>

                    <div className="proc-metric">
                      <span className="proc-metric-label">
                        <MemoryStick size={13} />
                        内存占用
                      </span>
                      <div className="proc-metric-value-row">
                        <strong>{current ? formatBytes(current.workingSet) : "—"}</strong>
                        <Sparkline values={samples?.memory ?? []} label="内存" />
                      </div>
                      <span className="proc-metric-note">
                        {current ? `峰值 ${formatBytes(current.peakWorkingSet)}` : "正在读取进程内存"}
                      </span>
                    </div>

                    <div className="proc-metric">
                      <span className="proc-metric-label">
                        <Cpu size={13} />
                        CPU 占用
                      </span>
                      <div className="proc-metric-value-row">
                        <strong>
                          {current?.cpuPercent == null ? "—" : `${current.cpuPercent.toFixed(1)}%`}
                        </strong>
                        <Sparkline values={samples?.cpu ?? []} label="CPU" />
                      </div>
                      <span className="proc-metric-note">
                        {current?.cpuPercent == null
                          ? "正在采样 CPU 占用…"
                          : `占整机 CPU · ${current.handles} 个句柄`}
                      </span>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>

          <p className="proc-footnote">
            进程数据每 {SAMPLE_MS / 1000} 秒自动刷新；结束进程会立即终止对应的 Java 进程，未保存的游戏进度可能丢失。
          </p>
        </>
      )}

      <Modal
        open={stopping !== null}
        title="结束游戏进程"
        onClose={() => setStopping(null)}
        width={460}
      >
        {stopping && (
          <div className="proc-confirm">
            <div className="proc-confirm-warning" data-modal-item>
              <span className="proc-confirm-icon" aria-hidden="true">
                <TriangleAlert size={18} />
              </span>
              <div>
                <strong>确定结束 {stopping.versionId} 吗？</strong>
                <p>
                  将终止该 Java 进程（PID {stopping.pid}），未保存的游戏进度可能丢失。
                </p>
              </div>
            </div>
            <div className="proc-confirm-actions" data-modal-item>
              <button type="button" className="btn outline" onClick={() => setStopping(null)}>
                取消
              </button>
              <button type="button" className="btn danger proc-confirm-stop" onClick={confirmStop}>
                <Square size={11} fill="currentColor" />
                结束进程
              </button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
