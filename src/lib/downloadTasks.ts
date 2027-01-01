import { useSyncExternalStore } from "react";
import {
  downloadApi,
  formatBytes,
  isDesktop,
  watchProgress,
  type TaskPhase,
  type TaskProgress,
} from "./download";

export type DownloadTaskStatus =
  | "queued"
  | "downloading"
  | "paused"
  | "completed"
  | "failed"
  | "cancelled";

export type DownloadGroupKey =
  | "game"
  | "modpack"
  | "mod"
  | "resourcepack"
  | "shader"
  | "datapack"
  | "save"
  | "java"
  | "other";

export type TaskKind =
  | "game"
  | "loader"
  | "modpack"
  | "mod"
  | "resourcepack"
  | "shader"
  | "datapack"
  | "save"
  | "file"
  | "java"
  | "other";

export interface TaskStep {
  id: string;
  label: string;
  status: "pending" | "active" | "done" | "failed" | "skipped";
  percent?: number;
}

export type RetrySpec =
  | {
      kind: "game";
      versionId: string;
      instanceId: string;
      isolated: boolean;
    }
  | {
      kind: "loader";
      loader: string;
      gameVersion: string;
      loaderVersion: string;
      instanceName: string;
      isolated: boolean;
    }
  | {
      kind: "file";
      payload: Parameters<typeof downloadApi.startFile>[0];
    };

export interface DownloadTask extends TaskProgress {
  id: string;
  name: string;
  kind: TaskKind;
  group: DownloadGroupKey;
  status: DownloadTaskStatus;
  progress: number;
  gameVersion?: string;
  loader?: string;
  loaderVersion?: string;
  addons?: string[];
  createdAt: number;
  completedAt?: number;
  icon?: string;
  lastActivePhase?: TaskPhase;
  retry?: RetrySpec;
  /// 元数据由发起页登记（local）还是按后端进度推断（backend）；后者可随进度中的类型线索修正分组。
  metaSource?: "local" | "backend";
}

export interface TaskRegistration {
  taskId: string;
  name: string;
  kind: TaskKind;
  group?: DownloadGroupKey;
  gameVersion?: string;
  loader?: string;
  loaderVersion?: string;
  addons?: string[];
  icon?: string;
  instanceId?: string;
  versionId?: string;
  createdAt?: number;
  retry?: RetrySpec;
}

export const DOWNLOAD_GROUP_ORDER: readonly DownloadGroupKey[] = [
  "game",
  "modpack",
  "mod",
  "resourcepack",
  "shader",
  "datapack",
  "save",
  "java",
  "other",
] as const;

export const GROUP_LABELS: Record<DownloadGroupKey, string> = {
  game: "游戏",
  modpack: "整合包",
  mod: "Mod",
  resourcepack: "资源包",
  shader: "光影",
  datapack: "数据包",
  save: "存档",
  java: "Java",
  other: "其他",
};

const STORAGE_KEY = "turf:download-tasks:v1";
const COLLAPSED_GROUPS_KEY = "turf:download-groups-collapsed";
const SAVE_DEBOUNCE_MS = 500;

const ACTIVE_PHASES: readonly TaskPhase[] = [
  "prepare",
  "resolve",
  "download",
  "extract",
  "natives",
  "install",
];

const PHASE_STEP_INDEX: Record<TaskPhase, number> = {
  prepare: 0,
  resolve: 0,
  download: 1,
  extract: 2,
  natives: 2,
  install: 2,
  paused: 0,
  error: 0,
  done: 99,
  cancelled: 99,
};

const STATUS_LABEL: Record<DownloadTaskStatus, string> = {
  queued: "排队中",
  downloading: "下载中",
  paused: "已暂停",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
};

let tasks: DownloadTask[] = [];
let started = false;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();
/// 用户已经取消/移除、但后端保留窗口里仍可能补发事件的任务；重新发起同名任务时清除。
const dismissedIds = new Set<string>();

function emit() {
  tasks = [...tasks];
  for (const listener of listeners) listener();
}

function errorText(error: unknown) {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  return "操作失败";
}

export function isTerminal(status: DownloadTaskStatus) {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function isActivePhase(phase: TaskPhase) {
  return ACTIVE_PHASES.includes(phase);
}

export function statusOfPhase(phase: TaskPhase, error = ""): DownloadTaskStatus {
  if (phase === "done") return "completed";
  if (phase === "error" || error.trim()) return "failed";
  if (phase === "paused") return "paused";
  if (phase === "cancelled") return "cancelled";
  return "downloading";
}

export function statusLabel(status: DownloadTaskStatus) {
  return STATUS_LABEL[status];
}

export function taskPercent(task: Pick<DownloadTask, "status" | "totalBytes" | "doneBytes" | "totalFiles" | "doneFiles">) {
  if (task.status === "completed") return 100;
  if (task.totalBytes > 0) {
    return Math.min(100, Math.round((task.doneBytes / task.totalBytes) * 100));
  }
  if (task.totalFiles > 0) {
    return Math.min(100, Math.round((task.doneFiles / task.totalFiles) * 100));
  }
  return 0;
}

export function formatTaskBytes(bytes: number | undefined) {
  if (bytes === undefined || bytes <= 0) return "";
  return formatBytes(bytes);
}

export function normalizeSpeed(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

export function inferGroup(taskId: string, message = ""): DownloadGroupKey {
  if (taskId.startsWith("pack:") || /整合包|覆盖文件/.test(message)) return "modpack";
  if (/加载器|游戏文件|原版|版本文件|本地库/.test(message)) return "game";
  return "other";
}

function defaultTaskFromProgress(payload: TaskProgress): DownloadTask {
  const phase = payload.phase as TaskPhase;
  const status = statusOfPhase(phase, payload.error);
  const rawName = payload.instanceId || payload.versionId || payload.taskId;
  const name = rawName.startsWith("pack:") ? rawName.slice(5) : rawName;
  const task: DownloadTask = {
    ...payload,
    id: payload.taskId,
    name,
    kind: inferGroup(payload.taskId, payload.message),
    group: inferGroup(payload.taskId, payload.message),
    status,
    progress: 0,
    createdAt: Date.now(),
    lastActivePhase: isActivePhase(phase) ? phase : undefined,
  };
  task.progress = phase === "done" ? 100 : taskPercent(task);
  if (status === "completed" || status === "failed") task.completedAt = Date.now();
  return task;
}

function normalizeStoredTask(raw: unknown): DownloadTask | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Partial<DownloadTask>;
  if (typeof value.taskId !== "string" || typeof value.name !== "string") return null;
  const phase = (value.phase as TaskPhase) || "prepare";
  const status = value.status === "queued" ? "queued" : statusOfPhase(phase, value.error ?? "");
  const group =
    typeof value.group === "string" && DOWNLOAD_GROUP_ORDER.includes(value.group as DownloadGroupKey)
      ? (value.group as DownloadGroupKey)
      : inferGroup(value.taskId, value.message ?? "");
  const kind = (value.kind as TaskKind) || (group === "other" ? "other" : group);
  return {
    taskId: value.taskId,
    versionId: value.versionId ?? "",
    instanceId: value.instanceId ?? "",
    phase,
    doneBytes: value.doneBytes ?? 0,
    totalBytes: value.totalBytes ?? 0,
    doneFiles: value.doneFiles ?? 0,
    totalFiles: value.totalFiles ?? 0,
    speed: value.speed ?? 0,
    message: value.message ?? "",
    error: value.error ?? "",
    id: value.id || value.taskId,
    name: value.name,
    kind,
    group,
    status,
    progress: value.progress ?? 0,
    gameVersion: value.gameVersion,
    loader: value.loader,
    loaderVersion: value.loaderVersion,
    addons: Array.isArray(value.addons) ? value.addons.filter((entry): entry is string => typeof entry === "string") : undefined,
    createdAt: typeof value.createdAt === "number" ? value.createdAt : Date.now(),
    completedAt: typeof value.completedAt === "number" ? value.completedAt : undefined,
    icon: typeof value.icon === "string" ? value.icon : undefined,
    lastActivePhase: isActivePhase(value.lastActivePhase as TaskPhase) ? (value.lastActivePhase as TaskPhase) : undefined,
    retry: value.retry,
    metaSource: value.metaSource === "local" ? "local" : "backend",
  };
}

function hydrate() {
  let stored: DownloadTask[] = [];
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (Array.isArray(parsed)) {
      stored = parsed.map(normalizeStoredTask).filter((task): task is DownloadTask => task !== null);
    }
  } catch {
    stored = [];
  }
  // 应用重启后后端任务表已空；先把上次未结束的卡片标为中断，随后用 list_downloads 与仍在运行的任务对账。
  tasks = stored.map((task) => {
    if (isTerminal(task.status) || task.status === "queued") {
      if (task.status === "queued") {
        return { ...task, status: "failed", phase: "error", error: "应用已退出，任务已中断", completedAt: Date.now() };
      }
      return task;
    }
    return {
      ...task,
      status: "failed",
      phase: "error",
      error: "应用已退出，任务已中断",
      completedAt: Date.now(),
      speed: 0,
    };
  });
  emit();
}

function persistNow() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(tasks));
  } catch {
    // localStorage 不可用或配额不足时仅保留本次会话状态。
  }
}

function schedulePersist() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    persistNow();
  }, SAVE_DEBOUNCE_MS);
}

function applyProgress(payload: TaskProgress): boolean {
  if (dismissedIds.has(payload.taskId)) return false;
  const phase = payload.phase as TaskPhase;
  const status = statusOfPhase(phase, payload.error);
  if (status === "cancelled") {
    tasks = tasks.filter((task) => task.id !== payload.taskId && task.taskId !== payload.taskId);
    persistNow();
    emit();
    return false;
  }
  const index = tasks.findIndex((task) => task.id === payload.taskId || task.taskId === payload.taskId);
  const existing = index >= 0 ? tasks[index] : null;
  const base = existing ?? defaultTaskFromProgress(payload);
  const inferred = base.metaSource === "local" ? base.group : inferGroup(payload.taskId, payload.message);
  const inferredGroup = inferred === "other" && existing ? existing.group : inferred;
  const next: DownloadTask = {
    ...base,
    taskId: payload.taskId,
    versionId: payload.versionId,
    instanceId: payload.instanceId,
    phase,
    doneBytes: payload.doneBytes,
    totalBytes: payload.totalBytes,
    doneFiles: payload.doneFiles,
    totalFiles: payload.totalFiles,
    speed: payload.speed,
    message: payload.message,
    error: payload.error,
    status,
    group: existing ? inferredGroup : base.group,
    kind: base.metaSource === "local" ? base.kind : inferredGroup === "modpack" ? "modpack" : base.kind,
    lastActivePhase: isActivePhase(phase) ? phase : existing?.lastActivePhase,
  };
  next.progress = status === "completed" ? 100 : taskPercent(next);
  if (status === "completed") {
    next.completedAt = existing?.completedAt ?? Date.now();
    next.speed = 0;
    next.error = "";
  } else if (status === "failed") {
    next.completedAt = existing?.completedAt ?? Date.now();
    next.speed = 0;
    next.error = payload.error || payload.message || "下载失败";
  } else if (status === "paused") {
    next.speed = 0;
    next.completedAt = undefined;
  } else {
    next.completedAt = undefined;
    next.error = "";
  }
  if (index >= 0) {
    const list = [...tasks];
    list[index] = next;
    tasks = list;
  } else {
    tasks = [next, ...tasks];
  }
  if (isTerminal(next.status)) persistNow();
  else schedulePersist();
  emit();
  return true;
}

async function reconcileBackendTasks() {
  const backend = await downloadApi.listTasks();
  const backendIds = new Set(backend.map((task) => task.taskId));
  for (const payload of backend) applyProgress(payload);
  // 后端已不存在的运行中卡片不能永远停在下载中；标记中断并保留重试入口。
  let changed = false;
  tasks = tasks.map((task) => {
    if ((task.status === "downloading" || task.status === "paused") && !backendIds.has(task.taskId)) {
      changed = true;
      return {
        ...task,
        status: "failed" as const,
        phase: "error" as const,
        error: "任务已不在后端运行（可能已取消或应用重启）",
        completedAt: Date.now(),
        speed: 0,
      };
    }
    return task;
  });
  if (changed) {
    persistNow();
    emit();
  }
}

export function ensureDownloadCenterStarted() {
  if (started) return;
  started = true;
  hydrate();
  if (!isDesktop()) return;
  void watchProgress((payload) => {
    applyProgress(payload);
  }).catch(() => undefined);
  void reconcileBackendTasks().catch(() => undefined);
}

export function getTasksSnapshot() {
  return tasks;
}

export function subscribeDownloadTasks(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useDownloadTasks() {
  return useSyncExternalStore(subscribeDownloadTasks, getTasksSnapshot, getTasksSnapshot);
}

export function registerDownloadTask(registration: TaskRegistration) {
  dismissedIds.delete(registration.taskId);
  const index = tasks.findIndex((task) => task.id === registration.taskId || task.taskId === registration.taskId);
  const existing = index >= 0 ? tasks[index] : null;
  const group = registration.group ?? inferGroup(registration.taskId);
  if (existing) {
    const terminal = isTerminal(existing.status);
    const next: DownloadTask = terminal
      ? {
          ...existing,
          name: registration.name || existing.name,
          kind: registration.kind,
          group,
          status: "queued",
          phase: "prepare",
          message: "正在加入下载队列…",
          progress: 0,
          doneBytes: 0,
          totalBytes: 0,
          doneFiles: 0,
          totalFiles: 0,
          speed: 0,
          error: "",
          completedAt: undefined,
          gameVersion: registration.gameVersion ?? existing.gameVersion,
          loader: registration.loader ?? existing.loader,
          loaderVersion: registration.loaderVersion ?? existing.loaderVersion,
          addons: registration.addons ?? existing.addons,
          icon: registration.icon ?? existing.icon,
          instanceId: registration.instanceId ?? existing.instanceId,
          versionId: registration.versionId ?? existing.versionId,
          retry: registration.retry ?? existing.retry,
          metaSource: "local",
        }
      : {
          ...existing,
          name: registration.name || existing.name,
          kind: registration.kind,
          group,
          gameVersion: registration.gameVersion ?? existing.gameVersion,
          loader: registration.loader ?? existing.loader,
          loaderVersion: registration.loaderVersion ?? existing.loaderVersion,
          addons: registration.addons ?? existing.addons,
          icon: registration.icon ?? existing.icon,
          instanceId: registration.instanceId ?? existing.instanceId,
          versionId: registration.versionId ?? existing.versionId,
          retry: registration.retry ?? existing.retry,
          metaSource: "local",
          createdAt: existing.createdAt || registration.createdAt || Date.now(),
        };
    const list = [...tasks];
    list[index] = next;
    tasks = list;
  } else {
    const task: DownloadTask = {
      taskId: registration.taskId,
      versionId: registration.versionId ?? registration.gameVersion ?? "",
      instanceId: registration.instanceId ?? registration.taskId,
      phase: "prepare",
      doneBytes: 0,
      totalBytes: 0,
      doneFiles: 0,
      totalFiles: 0,
      speed: 0,
      message: "正在加入下载队列…",
      error: "",
      id: registration.taskId,
      name: registration.name,
      kind: registration.kind,
      group,
      status: "queued",
      progress: 0,
      gameVersion: registration.gameVersion,
      loader: registration.loader,
      loaderVersion: registration.loaderVersion,
      addons: registration.addons,
      createdAt: registration.createdAt ?? Date.now(),
      icon: registration.icon,
      retry: registration.retry,
      metaSource: "local",
    };
    tasks = [task, ...tasks];
  }
  persistNow();
  emit();
}

export function failDownloadTask(taskId: string, error: unknown) {
  const index = tasks.findIndex((task) => task.id === taskId || task.taskId === taskId);
  if (index < 0) return;
  const message = errorText(error);
  const list = [...tasks];
  list[index] = {
    ...list[index],
    status: "failed",
    phase: "error",
    error: message,
    speed: 0,
    completedAt: Date.now(),
    lastActivePhase: list[index].lastActivePhase ?? (isActivePhase(list[index].phase) ? list[index].phase : undefined),
  };
  tasks = list;
  persistNow();
  emit();
}

export function removeDownloadTask(taskId: string) {
  dismissedIds.add(taskId);
  tasks = tasks.filter((task) => task.id !== taskId && task.taskId !== taskId);
  persistNow();
  emit();
  if (isDesktop()) {
    // 后端终态记录与前端历史是两套数据：清掉后端终态，避免下次 list_downloads 又补回已删除的卡片。
    void downloadApi.clearFinished().catch(() => undefined);
  }
}

export async function clearFinishedTasks() {
  if (isDesktop()) {
    await downloadApi.clearFinished().catch(() => undefined);
  }
  tasks = tasks.filter((task) => !isTerminal(task.status));
  persistNow();
  emit();
}

export async function pauseDownloadTask(taskId: string) {
  try {
    await downloadApi.pause(taskId);
  } catch (error) {
    failDownloadTask(taskId, error);
  }
}

export async function resumeDownloadTask(taskId: string) {
  try {
    await downloadApi.resume(taskId);
  } catch (error) {
    failDownloadTask(taskId, error);
  }
}

export async function cancelDownloadTask(taskId: string) {
  dismissedIds.add(taskId);
  try {
    await downloadApi.cancel(taskId);
    tasks = tasks.filter((entry) => entry.id !== taskId && entry.taskId !== taskId);
    persistNow();
    emit();
  } catch (error) {
    dismissedIds.delete(taskId);
    failDownloadTask(taskId, error);
  }
}

export async function retryDownloadTask(taskId: string) {
  const task = tasks.find((entry) => entry.id === taskId || entry.taskId === taskId);
  if (!task?.retry) return;
  const retry = task.retry;
  const index = tasks.findIndex((entry) => entry.id === task.id);
  if (index < 0) return;
  const reset: DownloadTask = {
    ...task,
    status: "queued",
    phase: "prepare",
    progress: 0,
    doneBytes: 0,
    totalBytes: 0,
    doneFiles: 0,
    totalFiles: 0,
    speed: 0,
    error: "",
    message: "正在重新加入下载队列…",
    completedAt: undefined,
  };
  const list = [...tasks];
  list[index] = reset;
  tasks = list;
  persistNow();
  emit();
  try {
    let nextId: string | undefined;
    if (retry.kind === "game") {
      await downloadApi.start(retry.versionId, retry.instanceId || undefined, retry.isolated);
    } else if (retry.kind === "loader") {
      nextId = await downloadApi.startLoaderInstall(
        retry.loader,
        retry.gameVersion,
        retry.loaderVersion,
        retry.instanceName || undefined,
        retry.isolated,
      );
    } else {
      await downloadApi.startFile({ ...retry.payload, taskId });
    }
    dismissedIds.delete(task.id);
    if (nextId && nextId !== task.id) {
      // 后端按实例名归一化任务 id：把旧卡片及其后续事件迁移到真实 id 下。
      const current = tasks.find((entry) => entry.id === task.id);
      if (current) {
        tasks = tasks
          .filter((entry) => entry.id !== task.id)
          .map((entry) =>
            entry.id === nextId ? { ...entry, ...current, id: nextId, taskId: nextId } : entry
          );
        if (!tasks.some((entry) => entry.id === nextId)) {
          tasks = [{ ...current, id: nextId, taskId: nextId }, ...tasks];
        }
        persistNow();
        emit();
      }
    }
  } catch (error) {
    failDownloadTask(task.id, error);
    throw error;
  }
}

export function dominantStep(steps?: TaskStep[]) {
  if (!steps || steps.length === 0) return undefined;
  return steps.find((step) => step.status === "active");
}

function buildSteps(task: DownloadTask, labels: { id: string; label: string }[]): TaskStep[] {
  const activePhase = task.status === "failed" || task.status === "paused" ? task.lastActivePhase ?? task.phase : task.phase;
  const failed = task.status === "failed";
  let activeIndex = PHASE_STEP_INDEX[activePhase] ?? 0;
  if (task.group === "modpack") {
    if (task.message.includes("整合包文件")) activeIndex = 0;
    else if (activePhase === "prepare") activeIndex = 1;
    else if (activePhase === "download") activeIndex = task.message.includes("覆盖") ? 3 : 2;
    else if (activePhase === "extract") activeIndex = 3;
    else if (activePhase === "install") activeIndex = 4;
  } else if (task.kind === "loader") {
    // 0 准备、1 下载、2 安装/处理器、3 收尾
    if (activePhase === "extract" || activePhase === "natives") activeIndex = 1;
    else if (activePhase === "install") activeIndex = 2;
    else if (activePhase === "download") activeIndex = 1;
    else activeIndex = 0;
  }
  const total = labels.length;
  const completed = task.status === "completed";
  const currentIndex = completed ? total : Math.max(0, Math.min(total - 1, activeIndex));
  return labels.map((entry, index) => {
    let status: TaskStep["status"] = "pending";
    if (completed || index < currentIndex) status = "done";
    else if (index === currentIndex) status = failed ? "failed" : "active";
    if (task.status === "queued") status = index === 0 ? "active" : "pending";
    const step: TaskStep = { ...entry, status };
    // 字节总量未知时 task.progress 可能来自文件数估算，不把它当作下载百分比展示。
    if (status === "active" && task.totalBytes > 0 && task.progress > 0) step.percent = task.progress;
    return step;
  });
}

export function stepsForTask(task: DownloadTask): TaskStep[] | undefined {
  if (task.group === "game" || task.kind === "loader") {
    if (task.kind === "loader" || task.loader) {
      return buildSteps(task, [
        { id: "prepare", label: "准备版本与加载器元数据" },
        { id: "download", label: "下载游戏与加载器文件" },
        { id: "install", label: "安装加载器并执行处理器" },
        { id: "finish", label: "校验与收尾" },
      ]);
    }
    return buildSteps(task, [
      { id: "prepare", label: "获取版本清单" },
      { id: "download", label: "下载游戏文件" },
      { id: "natives", label: "解压本地库" },
      { id: "finish", label: "校验与收尾" },
    ]);
  }
  if (task.group === "modpack") {
    return buildSteps(task, [
      { id: "download", label: "下载整合包文件" },
      { id: "prepare", label: "准备游戏版本与加载器" },
      { id: "files", label: "下载游戏与模组文件" },
      { id: "extract", label: "解压覆盖文件" },
      { id: "finish", label: "校验与收尾" },
    ]);
  }
  return undefined;
}

export function readCollapsedGroups(): DownloadGroupKey[] {
  try {
    const raw = window.localStorage.getItem(COLLAPSED_GROUPS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    if (!parsed.every((entry) => typeof entry === "string" && DOWNLOAD_GROUP_ORDER.includes(entry as DownloadGroupKey))) return [];
    return parsed as DownloadGroupKey[];
  } catch {
    return [];
  }
}

export function writeCollapsedGroups(keys: readonly DownloadGroupKey[]) {
  try {
    const clean = keys.filter((key) => DOWNLOAD_GROUP_ORDER.includes(key));
    window.localStorage.setItem(COLLAPSED_GROUPS_KEY, JSON.stringify(clean));
  } catch {
    // 仅在本次会话内保留折叠状态。
  }
}
