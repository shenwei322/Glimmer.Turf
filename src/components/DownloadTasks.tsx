import { memo, useId, useMemo, useState } from "react";
import {
  Box,
  ChevronDown,
  Coffee,
  Database,
  Download,
  Gamepad2,
  Image,
  ListChecks,
  Package,
  Pause,
  Play,
  Puzzle,
  RotateCw,
  Save,
  Sparkles,
  Square,
  Trash2,
  TriangleAlert,
  type LucideIcon,
} from "lucide-react";
import { formatEta, formatSpeed } from "../lib/download";
import { useConfirm } from "../lib/confirm";
import {
  DOWNLOAD_GROUP_ORDER,
  GROUP_LABELS,
  cancelDownloadTask,
  clearFinishedTasks,
  dominantStep,
  formatTaskBytes,
  isTerminal,
  normalizeSpeed,
  pauseDownloadTask,
  readCollapsedGroups,
  removeDownloadTask,
  resumeDownloadTask,
  retryDownloadTask,
  statusLabel,
  stepsForTask,
  useDownloadTasks,
  writeCollapsedGroups,
  type DownloadGroupKey,
  type DownloadTask,
  type TaskKind,
} from "../lib/downloadTasks";
import { DownloadSpeedGraph } from "./DownloadSpeedGraph";
import { InstallStepsList } from "./InstallStepsList";

const GROUP_ICONS: Record<DownloadGroupKey, LucideIcon> = {
  game: Gamepad2,
  modpack: Package,
  mod: Puzzle,
  resourcepack: Image,
  shader: Sparkles,
  datapack: Database,
  save: Save,
  java: Coffee,
  other: Box,
};

const KIND_LABELS: Record<TaskKind, string> = {
  game: "游戏",
  loader: "加载器",
  modpack: "整合包",
  mod: "Mod",
  resourcepack: "资源包",
  shader: "光影",
  datapack: "数据包",
  save: "存档",
  file: "文件",
  java: "Java",
  other: "其他",
};

const ERROR_SUMMARY_LIMIT = 96;

type FilterId = "all" | "downloading" | "paused" | "completed" | "failed";

const FILTERS: { id: FilterId; label: string }[] = [
  { id: "all", label: "全部" },
  { id: "downloading", label: "下载中" },
  { id: "paused", label: "已暂停" },
  { id: "completed", label: "已完成" },
  { id: "failed", label: "失败" },
];

function matchesFilter(task: DownloadTask, filter: FilterId) {
  return filter === "all" || task.status === filter;
}

function formatDate(ms: number) {
  if (!ms) return "";
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}`;
}

function safeIconSrc(icon?: string): string | null {
  if (!icon) return null;
  const trimmed = icon.trim();
  const dataImage = /^data:image\/(?:png|jpeg|jpg|gif|webp|bmp|x-icon|vnd\.microsoft\.icon);base64,[a-z0-9+/=\s]+$/i;
  if (dataImage.test(trimmed)) return trimmed;
  return /^https?:\/\//i.test(trimmed) ? trimmed : null;
}

function stageText(task: DownloadTask, steps?: ReturnType<typeof stepsForTask>): string {
  if (task.status === "completed") {
    return task.completedAt ? `完成于 ${formatDate(task.completedAt)}` : "任务已完成";
  }
  if (task.status === "failed") return "任务失败";
  if (task.status === "cancelled") return "任务已取消";
  if (task.status === "paused") return task.totalBytes > 0 ? "已暂停，继续后从断点恢复" : "已暂停，等待继续";
  if (task.status === "queued") return task.message || "正在加入下载队列…";
  const activeStep = dominantStep(steps);
  if (activeStep) return activeStep.label;
  return task.message || (task.totalBytes > 0 ? "正在下载" : "正在连接下载源…");
}

function summarizeError(error: string) {
  const full = error.trim();
  const firstLine = full.split(/\r?\n/).find((line) => line.trim().length > 0)?.trim() ?? "";
  const compact = firstLine.replace(/\s+/g, " ");
  return compact.length > ERROR_SUMMARY_LIMIT ? `${compact.slice(0, ERROR_SUMMARY_LIMIT)}…` : compact;
}

function TaskIcon({ task, failedIcon, onFail }: {
  task: DownloadTask;
  failedIcon: string | null;
  onFail: (icon: string) => void;
}) {
  const safe = safeIconSrc(task.icon);
  const showImage = safe !== null && failedIcon !== safe;
  if (showImage) {
    return (
      <span className="dl-task-icon has-image">
        <img key={safe} src={safe} alt="" onError={() => onFail(safe)} />
      </span>
    );
  }
  const Icon = GROUP_ICONS[task.group] ?? Box;
  return (
    <span className={`dl-task-icon status-${task.status}`}>
      <Icon size={20} strokeWidth={1.7} />
    </span>
  );
}

interface TaskCardProps {
  task: DownloadTask;
  collapsed?: boolean;
}

const TaskCard = memo(function TaskCard({ task, collapsed = false }: TaskCardProps) {
  const [failedIcon, setFailedIcon] = useState<string | null>(null);
  const [expandedError, setExpandedError] = useState<string | null>(null);
  const errorId = useId();
  const status = task.status;
  const downloading = status === "downloading";
  const paused = status === "paused";
  const failed = status === "failed";
  const completed = status === "completed";
  const hasBytes = task.totalBytes > 0;
  const percent = completed
    ? 100
    : hasBytes
      ? Math.min(100, Math.max(0, Math.round((task.doneBytes / task.totalBytes) * 100)))
      : 0;
  const indeterminate = status === "queued" || (downloading && !hasBytes);
  const progressKnown = hasBytes || completed;
  const speed = normalizeSpeed(task.speed);
  const showSpeed = downloading && speed > 0;
  const remaining = hasBytes ? Math.max(0, task.totalBytes - task.doneBytes) : 0;
  const eta = showSpeed && hasBytes && remaining > 0 ? formatEta(remaining, speed) : "";
  const steps = status === "queued" ? undefined : stepsForTask(task);
  const stepsLive = downloading || paused;
  const showGraph = downloading || paused;
  const stepsDoneCount = steps?.filter((step) => step.status === "done").length ?? 0;
  const compact = collapsed && completed;
  const kindLabel =
    task.kind === "file"
      ? GROUP_LABELS[task.group]
      : KIND_LABELS[task.kind] ?? GROUP_LABELS[task.group];
  const timeLabel =
    completed && task.completedAt
      ? `完成于 ${formatDate(task.completedAt)}`
      : failed && task.completedAt
        ? `失败于 ${formatDate(task.completedAt)}`
        : task.createdAt > 0
          ? `创建于 ${formatDate(task.createdAt)}`
          : "";
  const fullError = task.error.trim();
  const errorSummary = summarizeError(task.error);
  const errorExpanded = expandedError === task.error;
  const canExpandError = fullError !== "" && fullError !== errorSummary;
  const showBody = !compact && ((Boolean(steps) && (stepsLive || failed)) || showGraph);
  const progressText = indeterminate
    ? status === "queued"
      ? "排队等待开始"
      : "正在准备，进度暂不可用"
    : progressKnown
      ? `${percent}%`
      : "进度未知";

  return (
    <article className={`dl-task-card status-${status}${compact ? " is-compact" : ""}`}>
      <div className="dl-task-head">
        <div className="dl-task-identity">
          <TaskIcon task={task} failedIcon={failedIcon} onFail={setFailedIcon} />
          <div className="dl-task-main">
            <div className="dl-task-title">
              <strong title={task.name}>{task.name}</strong>
              <span className={`dl-task-badge status-${status}`}>{statusLabel(status)}</span>
            </div>
            <div className="dl-task-meta">
              <span className="dl-task-kind">{kindLabel}</span>
              {task.gameVersion && (
                <span>
                  {task.kind === "java" ? "Java" : "Minecraft"} {task.gameVersion}
                </span>
              )}
              {task.loader && (
                <span>
                  {task.loader}
                  {task.loaderVersion ? ` ${task.loaderVersion}` : ""}
                </span>
              )}
              {task.addons && task.addons.length > 0 && <span>{task.addons.length} 个附加项</span>}
              {timeLabel && <span className="dl-task-time">{timeLabel}</span>}
            </div>
          </div>
        </div>

        <div className="dl-task-actions">
          {downloading && (
            <button
              type="button"
              className="dl-task-primary"
              onClick={() => void pauseDownloadTask(task.id)}
            >
              <Pause size={14} aria-hidden="true" />
              暂停
            </button>
          )}
          {paused && (
            <button
              type="button"
              className="dl-task-primary"
              onClick={() => void resumeDownloadTask(task.id)}
            >
              <Play size={14} aria-hidden="true" />
              继续
            </button>
          )}
          {failed && task.retry && (
            <button
              type="button"
              className="dl-task-primary"
              onClick={() => {
                setExpandedError(null);
                void retryDownloadTask(task.id).catch(() => undefined);
              }}
            >
              <RotateCw size={14} aria-hidden="true" />
              重试
            </button>
          )}
          {(downloading || paused || status === "queued") && (
            <button
              type="button"
              className="dl-task-action danger"
              aria-label="取消下载"
              title="取消下载并清理未完成的文件"
              onClick={() => void cancelDownloadTask(task.id)}
            >
              <Square size={13} aria-hidden="true" />
            </button>
          )}
          {(completed || failed || status === "cancelled") && (
            <button
              type="button"
              className="dl-task-action danger"
              aria-label="移除任务"
              title="从任务列表移除"
              onClick={() => removeDownloadTask(task.id)}
            >
              <Trash2 size={14} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {!compact && (
        <>
          <div className="dl-task-progress">
            <div
              className="dl-task-track"
              role="progressbar"
              aria-label={`${task.name} 进度`}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={indeterminate || !progressKnown ? undefined : percent}
              aria-valuetext={progressText}
            >
              <div
                className={`dl-task-fill${indeterminate ? " indeterminate" : ""}`}
                style={indeterminate ? undefined : { transform: `scaleX(${percent / 100})` }}
              />
            </div>
          </div>

          {showBody && (
            <div className={`dl-task-body${!steps && showGraph ? " only-speed" : ""}`}>
              {steps && stepsLive && <InstallStepsList steps={steps} />}
              {steps && failed && (
                <div className="dl-task-result is-failed">
                  <ListChecks size={13} aria-hidden="true" />
                  <span>
                    已完成 {stepsDoneCount} / {steps.length} 步
                  </span>
                </div>
              )}
              {showGraph && (
                <DownloadSpeedGraph speed={speed} paused={paused} className={paused ? "is-paused" : ""} />
              )}
            </div>
          )}

          <div className="dl-task-foot">
            <span className="dl-task-stage">{stageText(task, steps)}</span>
            <span className="dl-task-metrics">
              {progressKnown && status !== "cancelled" && (
                <span className="dl-task-percent">{percent}%</span>
              )}
              {hasBytes && (
                <span>
                  {formatTaskBytes(task.doneBytes) || "0 B"} / {formatTaskBytes(task.totalBytes)}
                </span>
              )}
              {task.totalFiles > 0 && (
                <span>
                  {task.doneFiles} / {task.totalFiles} 个文件
                </span>
              )}
              {showSpeed && <span className="dl-task-speed">{formatSpeed(speed)}</span>}
              {eta && <span>剩余 {eta}</span>}
            </span>
          </div>

          {failed && fullError && (
            <div className="dl-task-error">
              <TriangleAlert size={14} className="dl-task-error-icon" aria-hidden="true" />
              <div className="dl-task-error-body">
                <p
                  id={errorId}
                  className={`dl-task-error-text${errorExpanded ? " is-expanded" : ""}`}
                >
                  {errorExpanded ? task.error : errorSummary}
                </p>
                {canExpandError && (
                  <button
                    type="button"
                    className={`dl-task-error-toggle${errorExpanded ? " is-open" : ""}`}
                    aria-expanded={errorExpanded}
                    aria-controls={errorId}
                    onClick={() => setExpandedError(errorExpanded ? null : task.error)}
                  >
                    {errorExpanded ? "收起错误详情" : "查看完整错误"}
                    <ChevronDown size={13} aria-hidden="true" />
                  </button>
                )}
              </div>
            </div>
          )}
        </>
      )}
    </article>
  );
});

function TaskGroupSection({ groupKey, items, collapsed, collapseCompleted, onToggle }: {
  groupKey: DownloadGroupKey;
  items: DownloadTask[];
  collapsed: boolean;
  collapseCompleted: boolean;
  onToggle: (key: DownloadGroupKey) => void;
}) {
  const Icon = GROUP_ICONS[groupKey] ?? Box;
  const contentId = `download-group-${groupKey}`;
  const inProgress = items.filter(
    (task) => task.status === "downloading" || task.status === "paused" || task.status === "queued"
  ).length;
  return (
    <section className="dl-task-group">
      <button
        type="button"
        className={`dl-task-group-head${collapsed ? " is-collapsed" : ""}`}
        aria-expanded={!collapsed}
        aria-controls={contentId}
        onClick={() => onToggle(groupKey)}
      >
        <ChevronDown size={15} className="dl-task-group-caret" aria-hidden="true" />
        <Icon size={15} aria-hidden="true" />
        <span className="dl-task-group-name">{GROUP_LABELS[groupKey]}</span>
        <span className="dl-task-group-count">{items.length}</span>
        {inProgress > 0 && <span className="dl-task-group-active">{inProgress} 个进行中</span>}
      </button>
      {/* hidden 而非条件渲染：保留卡片上的速度图历史与组件身份。 */}
      <div id={contentId} hidden={collapsed} className="dl-task-group-body">
        {items.map((task) => (
          <TaskCard
            key={task.id}
            task={task}
            collapsed={collapseCompleted && task.status === "completed"}
          />
        ))}
      </div>
    </section>
  );
}

export interface DownloadTaskCountProps {
  className?: string;
  hideZero?: boolean;
}

/// 只订阅任务总数的叶子组件，避免进度事件让整页与版本网格跟着重渲染。
export function DownloadTaskCount({ className, hideZero = false }: DownloadTaskCountProps) {
  const tasks = useDownloadTasks();
  if (hideZero && tasks.length === 0) return null;
  return <span className={className}>{tasks.length}</span>;
}

export interface DownloadTasksProps {
  onBrowse?: () => void;
}

export function DownloadTasks({ onBrowse }: DownloadTasksProps) {
  const tasks = useDownloadTasks();
  const [filter, setFilter] = useState<FilterId>("all");
  const [collapsed, setCollapsed] = useState<DownloadGroupKey[]>(() => readCollapsedGroups());
  const [collapseCompleted, setCollapseCompleted] = useState(true);
  const { confirm, dialog } = useConfirm();

  const clearHistory = async () => {
    const ok = await confirm({
      title: "清除已结束的任务",
      message: "将移除已完成、失败和已取消的记录。下载文件和进行中的任务会保留。",
      confirmLabel: "清除记录",
      danger: true,
    });
    if (!ok) return;
    await clearFinishedTasks();
    setFilter("all");
  };

  const filtered = useMemo(
    () => tasks.filter((task) => matchesFilter(task, filter)),
    [tasks, filter]
  );
  const groups = useMemo(() => {
    const buckets = new Map<DownloadGroupKey, DownloadTask[]>();
    for (const task of filtered) {
      const bucket = buckets.get(task.group);
      if (bucket) bucket.push(task);
      else buckets.set(task.group, [task]);
    }
    return DOWNLOAD_GROUP_ORDER.filter((key) => buckets.has(key)).map((key) => ({
      key,
      items: buckets.get(key)!,
    }));
  }, [filtered]);

  const toggleGroup = (key: DownloadGroupKey) => {
    setCollapsed((previous) => {
      const next = previous.includes(key) ? previous.filter((entry) => entry !== key) : [...previous, key];
      writeCollapsedGroups(next);
      return next;
    });
  };

  const count = filter === "all" ? tasks.length : filtered.length;
  const collapseAllCompleted = filter === "all" && collapseCompleted;

  return (
    <section className="dl-section dl-tasks-view" aria-labelledby="dl-section-tasks-title">
      <div className="dl-section-head">
        <h2 className="dl-section-title" id="dl-section-tasks-title">下载任务</h2>
        {tasks.some((task) => isTerminal(task.status)) && (
          <button type="button" className="btn outline" onClick={() => void clearHistory()}>
            <Trash2 size={15} />
            清除已结束
          </button>
        )}
      </div>
      {dialog}
      {tasks.length > 0 && (
        <div className="dl-tasks-toolbar">
          <div className="dl-tasks-filters" role="group" aria-label="下载任务筛选">
            {FILTERS.map((entry) => (
              <button
                key={entry.id}
                type="button"
                aria-pressed={filter === entry.id}
                className={`dl-tasks-filter${filter === entry.id ? " on" : ""}`}
                onClick={() => setFilter(entry.id)}
              >
                {entry.label}
              </button>
            ))}
          </div>
          <div className="dl-tasks-tools">
            {filter === "all" && tasks.some((task) => task.status === "completed") && (
              <button
                type="button"
                className={`dl-tasks-toggle${collapseCompleted ? " is-collapsed" : ""}`}
                aria-expanded={!collapseCompleted}
                aria-controls="dl-task-groups"
                title={
                  collapseCompleted ? "展开已完成任务的进度与详情" : "折叠已完成任务，仅保留标题与操作"
                }
                onClick={() => setCollapseCompleted((value) => !value)}
              >
                <ChevronDown size={14} aria-hidden="true" />
                {collapseCompleted ? "展开已完成" : "折叠已完成"}
              </button>
            )}
            <span className="dl-tasks-count">{count} 个任务</span>
          </div>
        </div>
      )}

      {filtered.length === 0 ? (
        <div className="dl-tasks-empty">
          <Download size={36} className="dl-tasks-empty-icon" aria-hidden="true" />
          <p className="dl-tasks-empty-title">{tasks.length === 0 ? "还没有下载任务" : "这个筛选下没有任务"}</p>
          <p className="dl-tasks-empty-hint">
            {tasks.length === 0
              ? "下载游戏或社区资源后，可在这里查看进度。"
              : "可以查看其他状态的任务。"}
          </p>
          {tasks.length === 0 && onBrowse && (
            <button type="button" className="btn outline dl-tasks-empty-action" onClick={onBrowse}>
              <Download size={14} aria-hidden="true" />
              前往下载版本
            </button>
          )}
          {tasks.length > 0 && (
            <button type="button" className="btn outline dl-tasks-empty-action" onClick={() => setFilter("all")}>
              查看全部任务
            </button>
          )}
        </div>
      ) : (
        <div className="dl-task-groups" id="dl-task-groups">
          {groups.map((group) => (
            <TaskGroupSection
              key={group.key}
              groupKey={group.key}
              items={group.items}
              collapsed={collapsed.includes(group.key)}
              collapseCompleted={collapseAllCompleted}
              onToggle={toggleGroup}
            />
          ))}
        </div>
      )}
    </section>
  );
}
