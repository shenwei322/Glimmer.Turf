import { useMemo, useState } from "react";
import {
  Box,
  CheckCircle2,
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
  XCircle,
  type LucideIcon,
} from "lucide-react";
import {
  DOWNLOAD_GROUP_ORDER,
  GROUP_LABELS,
  cancelDownloadTask,
  dominantStep,
  formatTaskBytes,
  pauseDownloadTask,
  readCollapsedGroups,
  removeDownloadTask,
  resumeDownloadTask,
  retryDownloadTask,
  stepsForTask,
  useDownloadTasks,
  writeCollapsedGroups,
  type DownloadGroupKey,
  type DownloadTask,
  type DownloadTaskStatus,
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

type FilterId = "all" | "downloading" | "paused" | "completed" | "failed";

const FILTERS: { id: FilterId; label: string }[] = [
  { id: "all", label: "全部" },
  { id: "downloading", label: "下载中" },
  { id: "paused", label: "已暂停" },
  { id: "completed", label: "已完成" },
  { id: "failed", label: "失败" },
];

const STATUS_FALLBACK_ICON: Partial<Record<DownloadTaskStatus, LucideIcon>> = {
  completed: CheckCircle2,
  failed: XCircle,
};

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

function stageText(task: DownloadTask, steps: ReturnType<typeof stepsForTask>): string {
  if (task.status === "completed") return "任务已完成";
  if (task.status === "failed") return "任务失败";
  if (task.status === "paused") return `已暂停（${task.progress}%）`;
  if (task.status === "queued") return "正在加入下载队列…";
  const activeStep = dominantStep(steps);
  if (activeStep) {
    const percent = (activeStep.percent ?? 0) > 0 ? `（${Math.round(activeStep.percent ?? 0)}%）` : "";
    return `${activeStep.label}${percent}`;
  }
  if (task.progress > 0 || task.doneBytes > 0 || task.totalBytes > 0) {
    return `${task.message || "正在下载"}（${task.progress}%）`;
  }
  return task.message || "正在连接下载源…";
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

function TaskCard({ task }: { task: DownloadTask }) {
  const [failedIcon, setFailedIcon] = useState<string | null>(null);
  const steps = task.status === "queued" ? undefined : stepsForTask(task);
  const stepsLive = task.status === "downloading" || task.status === "paused";
  const stepsDoneCount = steps?.filter((step) => step.status === "done").length ?? 0;
  const showSpeedGraph = task.status === "downloading" || task.status === "paused";
  const done = task.status === "completed";
  const active = task.status === "downloading" || task.status === "paused" || task.status === "queued";
  const percent = task.status === "completed" ? 100 : task.progress;
  const fallbackStatusIcon = STATUS_FALLBACK_ICON[task.status];
  const StatusIcon = fallbackStatusIcon;

  return (
    <article className={`dl-task-card status-${task.status}`}>
      <div className="dl-task-head">
        <div className="dl-task-identity">
          <TaskIcon task={task} failedIcon={failedIcon} onFail={setFailedIcon} />
          <div className="dl-task-main">
            <div className="dl-task-title">
              <strong title={task.name}>{task.name}</strong>
              <span className={`dl-task-badge status-${task.status}`}>
                {task.status === "queued" && "排队中"}
                {task.status === "downloading" && "下载中"}
                {task.status === "paused" && "已暂停"}
                {task.status === "completed" && "已完成"}
                {task.status === "failed" && "失败"}
                {task.status === "cancelled" && "已取消"}
              </span>
            </div>
            <div className="dl-task-meta">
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
              {task.addons && task.addons.length > 0 && <span>附加项 {task.addons.length}</span>}
              {task.createdAt > 0 && <span>创建 {formatDate(task.createdAt)}</span>}
              {task.completedAt ? <span>完成 {formatDate(task.completedAt)}</span> : null}
            </div>
          </div>
        </div>

        <div className="dl-task-actions">
          {task.status === "downloading" && (
            <button
              type="button"
              className="dl-task-action"
              aria-label="暂停下载"
              title="暂停下载"
              onClick={() => void pauseDownloadTask(task.id)}
            >
              <Pause size={14} />
            </button>
          )}
          {task.status === "paused" && (
            <button
              type="button"
              className="dl-task-action"
              aria-label="继续下载"
              title="继续下载"
              onClick={() => void resumeDownloadTask(task.id)}
            >
              <Play size={14} />
            </button>
          )}
          {(task.status === "downloading" || task.status === "paused" || task.status === "queued") && (
            <button
              type="button"
              className="dl-task-action danger"
              aria-label="取消下载"
              title="取消下载"
              onClick={() => void cancelDownloadTask(task.id)}
            >
              <Square size={13} />
            </button>
          )}
          {task.status === "failed" && task.retry && (
            <button
              type="button"
              className="dl-task-action"
              aria-label="重试下载"
              title="重试下载"
              onClick={() => void retryDownloadTask(task.id).catch(() => undefined)}
            >
              <RotateCw size={14} />
            </button>
          )}
          {(task.status === "completed" || task.status === "failed" || task.status === "cancelled") && (
            <button
              type="button"
              className="dl-task-action danger"
              aria-label="移除任务"
              title="移除任务"
              onClick={() => removeDownloadTask(task.id)}
            >
              <Trash2 size={14} />
            </button>
          )}
        </div>
      </div>

      <div className="dl-task-progress">
        <div className="dl-task-track">
          <div
            className={`dl-task-fill${active && task.status !== "paused" && percent === 0 ? " indeterminate" : ""}`}
            style={active && task.status !== "paused" && percent === 0 ? undefined : { transform: `scaleX(${percent / 100})` }}
          />
        </div>
      </div>

      {(steps || showSpeedGraph) && (
        <div className={`dl-task-body${!steps && showSpeedGraph ? " only-speed" : ""}`}>
          {steps && stepsLive && <InstallStepsList steps={steps} />}
          {steps && done && (
            <div className="dl-task-result is-done">
              <CheckCircle2 size={13} />
              <span>已完成</span>
            </div>
          )}
          {steps && task.status === "failed" && (
            <div className="dl-task-result is-failed">
              <ListChecks size={13} />
              <span>
                已完成 {stepsDoneCount} / {steps.length} 步
              </span>
            </div>
          )}
          {showSpeedGraph && (
            <DownloadSpeedGraph
              speed={task.speed}
              paused={task.status === "paused"}
              className={task.status === "paused" ? "is-paused" : ""}
            />
          )}
        </div>
      )}

      <div className="dl-task-foot">
        <span className="dl-task-stage" title={task.error || stageText(task, steps)}>
          {StatusIcon && (task.status === "failed" || task.status === "completed") && (
            <StatusIcon size={12} aria-hidden="true" />
          )}
          {stageText(task, steps)}
        </span>
        <span className="dl-task-metrics">
          {task.totalFiles > 0 && task.status === "downloading" && (
            <span>
              {task.doneFiles} / {task.totalFiles} 个文件
            </span>
          )}
          {task.totalBytes > 0 && (
            <span>
              {formatTaskBytes(task.doneBytes) || "0 B"} / {formatTaskBytes(task.totalBytes)}
            </span>
          )}
          {task.status === "downloading" && percent > 0 && <span>{percent}%</span>}
          {task.status === "completed" && <span>100%</span>}
        </span>
      </div>

      {task.status === "failed" && task.error && <div className="dl-task-error">{task.error}</div>}
    </article>
  );
}

function TaskGroupSection({ groupKey, items, collapsed, onToggle }: {
  groupKey: DownloadGroupKey;
  items: DownloadTask[];
  collapsed: boolean;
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
        <ChevronDown size={15} className="dl-task-group-caret" />
        <Icon size={15} />
        <span className="dl-task-group-name">{GROUP_LABELS[groupKey]}</span>
        <span className="dl-task-group-count">{items.length}</span>
        {inProgress > 0 && <span className="dl-task-group-active">{inProgress} 个进行中</span>}
      </button>
      {/* hidden 而非条件渲染：保留卡片上的速度图历史与组件身份。 */}
      <div id={contentId} hidden={collapsed} className="dl-task-group-body">
        {items.map((task) => (
          <TaskCard key={task.id} task={task} />
        ))}
      </div>
    </section>
  );
}

export interface DownloadTasksProps {
  onBrowse?: () => void;
}

export function DownloadTasks({ onBrowse }: DownloadTasksProps) {
  const tasks = useDownloadTasks();
  const [filter, setFilter] = useState<FilterId>("all");
  const [collapsed, setCollapsed] = useState<DownloadGroupKey[]>(() => readCollapsedGroups());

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

  return (
    <section className="dl-tasks-view">
      <div className="dl-tasks-toolbar">
        <div className="dl-tasks-filters" role="tablist" aria-label="下载任务筛选">
          {FILTERS.map((entry) => (
            <button
              key={entry.id}
              type="button"
              role="tab"
              aria-selected={filter === entry.id}
              className={`dl-tasks-filter${filter === entry.id ? " on" : ""}`}
              onClick={() => setFilter(entry.id)}
            >
              {entry.label}
            </button>
          ))}
        </div>
        <span className="dl-tasks-count">{count} 个任务</span>
      </div>

      {filtered.length === 0 ? (
        <div className="dl-tasks-empty">
          <Download size={36} className="dl-tasks-empty-icon" />
          <p className="dl-tasks-empty-title">{tasks.length === 0 ? "还没有下载任务" : "这个筛选下没有任务"}</p>
          <p className="dl-tasks-empty-hint">
            {tasks.length === 0
              ? "下载游戏版本或社区资源后，进度、暂停续传与失败重试会出现在这里。"
              : "切换到全部或其他状态查看已有任务。"}
          </p>
          {tasks.length === 0 && onBrowse && (
            <button type="button" className="btn outline dl-tasks-empty-action" onClick={onBrowse}>
              <Download size={14} />
              前往下载版本
            </button>
          )}
        </div>
      ) : (
        <div className="dl-task-groups">
          {groups.map((group) => (
            <TaskGroupSection
              key={group.key}
              groupKey={group.key}
              items={group.items}
              collapsed={collapsed.includes(group.key)}
              onToggle={toggleGroup}
            />
          ))}
        </div>
      )}
    </section>
  );
}
