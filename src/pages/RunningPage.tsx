import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  FileText,
  FolderOpen,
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

type ProcessRow = readonly [number, GameProcessStats | null];
type SparkKind = "memory" | "cpu";

interface ValuePart {
  value: string;
  unit: string;
}

interface ProcessCardProps {
  game: RunningGame;
  stats?: GameProcessStats;
  history?: ProcessHistory;
  stopPending: boolean;
  onOpenLogs: (game: RunningGame) => void;
  onOpenDir: (game: RunningGame) => void;
  onRequestStop: (game: RunningGame) => void;
}

const HISTORY_LIMIT = 24;
const SAMPLE_MS = 2000;
const STOP_LOCK_MS = 4000;
const SPARK_WIDTH = 96;
const SPARK_HEIGHT = 30;
const SPARK_PAD_X = 4;
const SPARK_PAD_Y = 5;

function elapsedParts(ms: number): ValuePart[] {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;

  if (hours > 0) {
    return [
      { value: String(hours), unit: "时" },
      { value: String(minutes), unit: "分" },
    ];
  }
  if (minutes > 0) {
    return [
      { value: String(minutes), unit: "分" },
      { value: String(seconds), unit: "秒" },
    ];
  }
  return [{ value: String(seconds), unit: "秒" }];
}

function bytesParts(bytes: number): ValuePart {
  const [value, unit = "B"] = formatBytes(bytes).split(" ");
  return { value, unit };
}

function ValueParts({ parts }: { parts: ValuePart[] }) {
  return (
    <>
      {parts.map((part, index) => (
        <span className="measure-part" key={`${part.unit}-${index}`}>
          {index > 0 ? " " : null}
          <span className="measure-number">{part.value}</span>
          <span className="measure-unit">{part.unit}</span>
        </span>
      ))}
    </>
  );
}

function formatStart(timestamp: number) {
  return new Date(timestamp).toLocaleTimeString("zh-CN", { hour12: false });
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function processKey(game: RunningGame) {
  return `${game.id}:${game.pid}:${game.startedAt}`;
}

function formatSparkValue(kind: SparkKind, value: number) {
  return kind === "memory" ? formatBytes(value) : `${value.toFixed(1)}%`;
}

/// 内存与 CPU 的迷你趋势图：只画最近若干次有限采样，数据不足两个点时等待下一轮。
function Sparkline({ values, kind }: { values: number[]; kind: SparkKind }) {
  const series = values.filter((value) => Number.isFinite(value));
  if (series.length < 2) {
    return null;
  }

  const min = Math.min(...series);
  const max = Math.max(...series);
  const flat = max === min;
  const span = flat ? 0 : max - min;
  const plotWidth = SPARK_WIDTH - SPARK_PAD_X * 2;
  const plotHeight = SPARK_HEIGHT - SPARK_PAD_Y * 2;
  const baseY = SPARK_HEIGHT - SPARK_PAD_Y;
  const points = series.map((value, index) => {
    const x = SPARK_PAD_X + (index / (series.length - 1)) * plotWidth;
    const y = flat
      ? SPARK_HEIGHT / 2
      : baseY - ((value - min) / span) * plotHeight;
    return [x, y] as const;
  });
  const line = points.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
  const last = points[points.length - 1];
  const latest = series[series.length - 1];
  const format = (value: number) => formatSparkValue(kind, value);
  const label = kind === "memory" ? "内存" : "CPU";
  const ariaLabel = `${label}趋势：最近 ${series.length} 次采样，当前 ${format(latest)}，最低 ${format(min)}，最高 ${format(max)}`;

  return (
    <svg
      className="proc-spark"
      width={SPARK_WIDTH}
      height={SPARK_HEIGHT}
      viewBox={`0 0 ${SPARK_WIDTH} ${SPARK_HEIGHT}`}
      role="img"
      aria-label={ariaLabel}
    >
      <polyline className="proc-spark-line" points={line} vectorEffect="non-scaling-stroke" />
      <circle className="proc-spark-dot" cx={last[0]} cy={last[1]} r="2.1" />
    </svg>
  );
}

function ElapsedValue({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [startedAt]);

  return (
    <strong className="proc-metric-value num">
      <ValueParts parts={elapsedParts(now - startedAt)} />
    </strong>
  );
}

const ProcessCard = memo(function ProcessCard({
  game,
  stats: current,
  history: samples,
  stopPending,
  onOpenLogs,
  onOpenDir,
  onRequestStop,
}: ProcessCardProps) {
  const loader = game.loaderName || loaderLabel[game.loader] || "原版";
  const memoryValue =
    current && Number.isFinite(current.workingSet) ? current.workingSet : null;
  const peakValue =
    current && Number.isFinite(current.peakWorkingSet) ? current.peakWorkingSet : null;
  const cpuValue =
    current && typeof current.cpuPercent === "number" && Number.isFinite(current.cpuPercent)
      ? current.cpuPercent
      : null;
  const handlesValue = current && Number.isFinite(current.handles) ? current.handles : null;
  const stopTitle = stopPending
    ? "正在结束进程，请稍候"
    : `结束 ${game.versionId} 的游戏进程（会先确认）`;
  const logTitle = `查看 ${game.versionId} 的游戏日志`;
  const dirTitle = `打开 ${game.versionId} 的实例目录`;

  return (
    <article className="proc-card" aria-label={`${game.versionId} 的运行进程`}>
      <div className="proc-card-head">
        <InstanceIcon size={36} version={game.versionId} iconUrl={game.iconUrl} loader={loader} />
        <div>
          <div className="proc-title">
            <h2 title={game.versionId}>{game.versionId}</h2>
            <span className={`proc-live${stopPending ? " is-stopping" : ""}`}>
              {stopPending ? "正在结束" : "运行中"}
            </span>
          </div>
          <div className="proc-sub">
            {game.gameVersion && game.gameVersion !== game.versionId && `Minecraft ${game.gameVersion} · `}
            {loader} · PID {game.pid}
          </div>
        </div>
        <div className="proc-actions">
          <button
            type="button"
            className="btn plain proc-action"
            title={logTitle}
            aria-label={logTitle}
            onClick={() => onOpenLogs(game)}
          >
            <FileText size={14} aria-hidden="true" />
            日志
          </button>
          <button
            type="button"
            className="btn plain proc-action"
            title={dirTitle}
            aria-label={dirTitle}
            onClick={() => onOpenDir(game)}
          >
            <FolderOpen size={14} aria-hidden="true" />
            目录
          </button>
          <button
            type="button"
            className="btn outline proc-action proc-stop"
            title={stopTitle}
            aria-label={
              stopPending
                ? `正在结束 ${game.versionId} 的进程`
                : `结束 ${game.versionId} 的游戏进程`
            }
            onClick={() => onRequestStop(game)}
            disabled={stopPending}
            aria-busy={stopPending || undefined}
          >
            <Square size={11} fill="currentColor" aria-hidden="true" />
            {stopPending ? "正在结束" : "结束进程"}
          </button>
        </div>
      </div>

      <div className="proc-metrics">
        <div className="proc-metric">
          <span className="proc-metric-label">运行时长</span>
          <div className="proc-metric-value-row">
            <ElapsedValue startedAt={game.startedAt} />
          </div>
          <span className="proc-metric-note">启动于 {formatStart(game.startedAt)}</span>
        </div>

        <div className="proc-metric">
          <span className="proc-metric-label">内存占用</span>
          <div className="proc-metric-value-row">
            {memoryValue !== null ? (
              <strong
                className="proc-metric-value num"
                title={`当前工作集 ${formatBytes(memoryValue)}`}
              >
                <ValueParts parts={[bytesParts(memoryValue)]} />
              </strong>
            ) : (
              <strong className="proc-metric-value is-placeholder" title="正在读取进程内存">
                —<span className="sr-only">正在读取进程内存</span>
              </strong>
            )}
            <Sparkline values={samples?.memory ?? []} kind="memory" />
          </div>
          <span className="proc-metric-note">
            {memoryValue !== null ? (
              <>
                峰值{" "}
                <span className="num">
                  {peakValue !== null ? formatBytes(peakValue) : "—"}
                </span>
              </>
            ) : current ? (
              "内存数据暂不可用"
            ) : (
              "正在读取进程内存"
            )}
          </span>
        </div>

        <div className="proc-metric">
          <span className="proc-metric-label">CPU 占用</span>
          <div className="proc-metric-value-row">
            {cpuValue !== null ? (
              <strong
                className="proc-metric-value num"
                title={`占整机 CPU ${cpuValue.toFixed(1)}%`}
              >
                <ValueParts parts={[{ value: cpuValue.toFixed(1), unit: "%" }]} />
              </strong>
            ) : (
              <strong className="proc-metric-value is-placeholder" title="正在等待 CPU 采样">
                —<span className="sr-only">正在读取 CPU 占用</span>
              </strong>
            )}
            <Sparkline values={samples?.cpu ?? []} kind="cpu" />
          </div>
          <span className="proc-metric-note">
            {current ? (
              <>
                {cpuValue !== null ? "占整机 CPU" : "首次采样 CPU"}
                <span aria-hidden="true"> · </span>
                <span className="num">{handlesValue !== null ? handlesValue : "—"} 个句柄</span>
              </>
            ) : (
              "正在读取进程数据"
            )}
          </span>
        </div>
      </div>
    </article>
  );
});

export function RunningPage({
  games,
  onToast,
  onStop,
  onOpenLogs,
  onRefresh,
  onBack,
}: RunningPageProps) {
  const [now, setNow] = useState(() => Date.now());
  const [stats, setStats] = useState<Record<string, GameProcessStats>>({});
  const [history, setHistory] = useState<Record<string, ProcessHistory>>({});
  const [refreshing, setRefreshing] = useState(false);
  const [stopping, setStopping] = useState<RunningGame | null>(null);
  const [pendingStops, setPendingStops] = useState<Record<string, boolean>>({});
  const mountedRef = useRef(true);
  const sampleTailRef = useRef<Promise<unknown>>(Promise.resolve());
  const autoTokenRef = useRef(0);
  const autoPendingRef = useRef(false);
  const stopTimersRef = useRef<Record<string, number>>({});
  const listKeyRef = useRef("");
  const gamesKey = games.map(processKey).join("|");

  useLayoutEffect(() => {
    listKeyRef.current = gamesKey;
  }, [gamesKey]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      for (const timer of Object.values(stopTimersRef.current)) {
        window.clearTimeout(timer);
      }
      stopTimersRef.current = {};
    };
  }, []);

  const readProcesses = useCallback(
    async (list: RunningGame[], alive: () => boolean): Promise<ProcessRow[]> => {
      if (!isDesktop() || list.length === 0) {
        return [];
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
        const next: Record<string, GameProcessStats> = {};
        let changed = false;
        for (const game of list) {
          const fresh = byPid.get(game.pid);
          const key = processKey(game);
          const value = fresh ?? prev[key];
          if (!value) continue;
          next[key] = value;
          if (prev[key] !== value) changed = true;
        }
        if (!changed && Object.keys(prev).length === Object.keys(next).length) return prev;
        return next;
      });
      setHistory((prev) => {
        const next: Record<string, ProcessHistory> = {};
        let changed = false;
        for (const game of list) {
          const fresh = byPid.get(game.pid) ?? null;
          const key = processKey(game);
          const previous = prev[key];
          if (!fresh) {
            if (previous) next[key] = previous;
            continue;
          }
          const base = previous ?? { memory: [], cpu: [] };
          const memory = Number.isFinite(fresh.workingSet)
            ? [...base.memory, fresh.workingSet].slice(-HISTORY_LIMIT)
            : base.memory;
          const cpuReading =
            fresh.cpuPercent !== null && Number.isFinite(fresh.cpuPercent)
              ? fresh.cpuPercent
              : null;
          next[key] = {
            memory,
            cpu: cpuReading === null ? base.cpu : [...base.cpu, cpuReading].slice(-HISTORY_LIMIT),
          };
          changed = true;
        }
        if (!changed && Object.keys(prev).length === Object.keys(next).length) return prev;
        return next;
      });
      return rows;
    },
    []
  );

  const runSample = useCallback(
    (list: RunningGame[], alive: () => boolean) => {
      const run = sampleTailRef.current
        .catch(() => undefined)
        .then(() => readProcesses(list, alive));
      sampleTailRef.current = run.then(
        () => undefined,
        () => undefined
      );
      return run;
    },
    [readProcesses]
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

    const list = games;
    const key = listKeyRef.current;
    const stillCurrent = () => mountedRef.current && listKeyRef.current === key;
    setRefreshing(true);
    try {
      const rows = await runSample(list, stillCurrent);
      if (!stillCurrent()) return;
      const readable = rows.some(([, value]) => value !== null);
      const total = rows.reduce((sum, [, value]) => sum + (value?.workingSet ?? 0), 0);
      onToast(readable ? `已刷新，当前占用 ${formatBytes(total)}` : "进程仍在运行，但进程数据读取失败");
    } catch (error) {
      if (mountedRef.current) onToast(errorText(error));
    } finally {
      if (mountedRef.current) setRefreshing(false);
    }
  };

  useEffect(() => {
    if (games.length === 0) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [games.length]);

  useEffect(() => {
    if (!isDesktop() || games.length === 0) return;
    let alive = true;
    const token = autoTokenRef.current + 1;
    autoTokenRef.current = token;
    autoPendingRef.current = false;
    const read = () => {
      if (autoPendingRef.current) return;
      autoPendingRef.current = true;
      void runSample(games, () => alive)
        .catch(() => undefined)
        .finally(() => {
          if (autoTokenRef.current === token) autoPendingRef.current = false;
        });
    };
    read();
    const timer = window.setInterval(read, SAMPLE_MS);
    return () => {
      alive = false;
      autoTokenRef.current += 1;
      autoPendingRef.current = false;
      window.clearInterval(timer);
    };
  }, [games, runSample]);

  const openInstanceDir = useCallback(
    async (game: RunningGame) => {
      try {
        const overview = await downloadApi.instanceOverview(game.versionId);
        await downloadApi.openPath(overview.path);
      } catch (error) {
        if (mountedRef.current) onToast(errorText(error));
      }
    },
    [onToast]
  );

  const requestStop = useCallback((game: RunningGame) => {
    setStopping(game);
  }, []);

  const activeStopping =
    stopping && games.some((game) => game.id === stopping.id) ? stopping : null;

  const confirmStop = () => {
    if (!activeStopping) return;
    const target = activeStopping;
    const key = processKey(target);
    if (pendingStops[key]) {
      setStopping(null);
      return;
    }
    setStopping(null);
    setPendingStops((prev) => (prev[key] ? prev : { ...prev, [key]: true }));
    stopTimersRef.current[key] = window.setTimeout(() => {
      delete stopTimersRef.current[key];
      if (!mountedRef.current) return;
      setPendingStops((prev) => {
        if (!prev[key]) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }, STOP_LOCK_MS);
    onStop(target.id);
  };

  const items = games.map((game) => {
    const key = processKey(game);
    return { game, stats: stats[key], history: history[key] };
  });
  const memoryReadings = items
    .map((item) => item.stats?.workingSet)
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  const totalMemory = memoryReadings.reduce((sum, value) => sum + value, 0);
  const cpuReadings = items
    .map((item) => item.stats?.cpuPercent)
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  const totalCpu = cpuReadings.reduce((sum, value) => sum + value, 0);
  const memoryParts = memoryReadings.length ? [bytesParts(totalMemory)] : null;
  const cpuParts = cpuReadings.length ? [{ value: totalCpu.toFixed(1), unit: "%" }] : null;
  const maxElapsed = items.length
    ? Math.max(...items.map((item) => now - item.game.startedAt))
    : 0;

  return (
    <div className="page running-page">
      <header className="page-head">
        <div>
          <BackLink onBack={onBack} />
          <h1 className="page-title">运行游戏</h1>
        </div>
        {games.length > 0 && (
          <div className="head-actions">
            <button
              type="button"
              className="btn outline running-refresh"
              onClick={() => void refresh()}
              disabled={refreshing}
              aria-busy={refreshing || undefined}
              aria-label={refreshing ? "正在刷新进程数据" : "刷新进程数据"}
              title={refreshing ? "正在刷新进程数据" : `每 ${SAMPLE_MS / 1000} 秒自动采样，点击立即刷新`}
            >
              <RefreshCw
                size={15}
                className={refreshing ? "spin" : undefined}
                aria-hidden="true"
              />
              刷新
            </button>
          </div>
        )}
      </header>

      {games.length === 0 ? (
        <div className="card running-empty">
          <EmptyState label="没有正在运行的游戏" />
          <button
            type="button"
            className="btn primary"
            onClick={onBack}
            title="前往首页启动游戏"
            aria-label="前往启动游戏"
          >
            <Play size={14} fill="currentColor" aria-hidden="true" />
            前往启动游戏
          </button>
        </div>
      ) : (
        <>
          {games.length > 1 && (
            <section className="running-overview" aria-label="进程总览">
              <strong>{games.length} 个游戏运行中</strong>
              <dl className="running-overview-stats">
                <div className="running-overview-stat">
                  <dt>合计内存</dt>
                  {memoryParts ? (
                    <dd>
                      <strong className="num">
                        <ValueParts parts={memoryParts} />
                      </strong>
                    </dd>
                  ) : (
                    <dd>
                      <strong className="num is-placeholder" title="正在读取进程数据">
                        —<span className="sr-only">正在读取进程数据</span>
                      </strong>
                    </dd>
                  )}
                </div>
                <div className="running-overview-stat">
                  <dt>合计 CPU</dt>
                  {cpuParts ? (
                    <dd>
                      <strong className="num">
                        <ValueParts parts={cpuParts} />
                      </strong>
                    </dd>
                  ) : (
                    <dd>
                      <strong className="num is-placeholder" title="正在采样 CPU 占用">
                        —<span className="sr-only">正在采样 CPU 占用</span>
                      </strong>
                    </dd>
                  )}
                </div>
                <div className="running-overview-stat">
                  <dt>最长运行</dt>
                  <dd>
                    <strong className="num">
                      <ValueParts parts={elapsedParts(maxElapsed)} />
                    </strong>
                  </dd>
                </div>
              </dl>
            </section>
          )}

          <div className="card proc-list">
            {items.map(({ game, stats: currentStats, history: samples }) => (
              <ProcessCard
                key={game.id}
                game={game}
                stats={currentStats}
                history={samples}
                stopPending={Boolean(pendingStops[processKey(game)])}
                onOpenLogs={onOpenLogs}
                onOpenDir={openInstanceDir}
                onRequestStop={requestStop}
              />
            ))}
          </div>
        </>
      )}

      <Modal
        open={activeStopping !== null}
        title="结束游戏进程"
        onClose={() => setStopping(null)}
        width={460}
      >
        {activeStopping && (
          <div className="proc-confirm">
            <div className="proc-confirm-warning" data-modal-item>
              <span className="proc-confirm-icon" aria-hidden="true">
                <TriangleAlert size={18} />
              </span>
              <div>
                <strong>确定结束 {activeStopping.versionId} 吗？</strong>
                <p>
                  将终止对应的 Java 进程（PID{" "}
                  <span className="num">{activeStopping.pid}</span>
                  ）。未保存的游戏进度可能丢失，且无法恢复。
                </p>
              </div>
            </div>
            <div className="proc-confirm-actions" data-modal-item>
              <button
                type="button"
                className="btn outline"
                onClick={() => setStopping(null)}
                data-autofocus
              >
                取消
              </button>
              <button
                type="button"
                className="btn proc-confirm-stop"
                onClick={confirmStop}
                aria-label={`确认结束 ${activeStopping.versionId} 的游戏进程`}
              >
                <Square size={11} fill="currentColor" aria-hidden="true" />
                结束进程
              </button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
