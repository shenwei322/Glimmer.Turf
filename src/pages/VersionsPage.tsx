import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { createPortal } from "react-dom";
import gsap from "gsap";
import {
  Archive,
  ArrowLeft,
  Box,
  Check,
  ChevronRight,
  ClipboardCopy,
  Copy,
  Database,
  Download,
  Ellipsis,
  FileText,
  FolderOpen,
  Globe2,
  House,
  Image,
  Info,
  Layers,
  LayoutGrid,
  List,
  LoaderCircle,
  PackagePlus,
  Pencil,
  Play,
  RefreshCw,
  Search,
  Settings2,
  Trash2,
  TriangleAlert,
  Zap,
} from "lucide-react";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { Modal } from "../components/Modal";
import { LaunchProgressDialog } from "../components/LaunchProgressDialog";
import { LaunchJavaDialog, type LaunchJavaIssue } from "../components/LaunchJavaDialog";
import { ActionIcon, CopyActionIcon } from "../components/ActionIcon";
import type { LogAnalysis, ModpackPreview, TaskProgress } from "../lib/download";
import type { PageId } from "../types";
import { watchProgress } from "../lib/download";
import { BackLink } from "../components/BackLink";
import { useConfirm } from "../lib/confirm";
import { EmptyState } from "../components/EmptyState";
import { ErrorState } from "../components/ErrorState";
import { InstanceIcon } from "../components/InstanceIcon";
import { LoadingState } from "../components/LoadingState";
import { SearchField } from "../components/SearchField";
import { Select } from "../components/Select";
import { Toggle } from "../components/Toggle";
import {
  HOME_VERSION_EVENT,
  homeKey,
  readHomeVersion,
  writeHomeVersion,
} from "../lib/homeSelection";
import {
  diagnoseLaunchFailure,
  redactSensitiveText,
  type FailureAction,
  type LaunchDiagnosis,
} from "../lib/launchDiagnosis";
import {
  downloadApi,
  formatBytes,
  formatEta,
  formatSpeed,
  isDesktop,
  toLoader,
  watchGameLog,
  watchGameStage,
  type GameStage,
  type GameStatus,
  type InstanceOverview,
  type InstanceResources,
  type InstalledVersion,
  type JavaEntry,
  type ResourceFile,
} from "../lib/download";
import { type Loader, type RunningGame } from "../data";
import type { GameOptionEntry, GameServerEntry, LanWorld } from "../lib/download";

type Tab =
  | "overview"
  | "mods"
  | "resourcepacks"
  | "shaders"
  | "datapacks"
  | "worlds"
  | "logs"
  | "settings"
  | "gameconfig";

const TABS: { id: Tab; label: string; Icon: typeof Layers }[] = [
  { id: "overview", label: "概览", Icon: Layers },
  { id: "settings", label: "设置", Icon: Settings2 },
  { id: "mods", label: "Mod", Icon: Box },
  { id: "resourcepacks", label: "资源包", Icon: Image },
  { id: "shaders", label: "光影", Icon: Image },
  { id: "datapacks", label: "数据包", Icon: Database },
  { id: "worlds", label: "存档", Icon: Globe2 },
  { id: "gameconfig", label: "游戏配置", Icon: RefreshCw },
  { id: "logs", label: "日志", Icon: FileText },
];

const EMPTY: InstanceResources = {
  mods: [],
  resourcepacks: [],
  shaders: [],
  datapacks: [],
  worlds: [],
  logs: [],
  options: {},
};

type SortBy = "recent" | "name" | "name-desc";

interface LaunchFailure {
  versionId: string;
  loader: Loader;
  name: string;
  message: string;
  log: string[];
  diagnosis: LaunchDiagnosis;
}

const FAILURE_ACTION_LABEL: Record<Exclude<FailureAction, "retry" | "logs">, string> = {
  java: "打开 Java 设置",
  account: "管理账户",
  download: "前往下载中心",
  "instance-settings": "调整实例设置",
};

function prefersReducedMotion() {
  return (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/// 旧后端没有 loaderVersion 字段；缺失、null 或空白都只显示加载器名称。
function loaderText(entry: InstalledVersion) {
  const version = (entry.loaderVersion ?? "").trim();
  return version ? `${entry.loader} ${version}` : entry.loader;
}

function loaderFilterLabel(entry: InstalledVersion) {
  return entry.loader.toLowerCase() === "vanilla" ? "原版" : entry.loader;
}

const SORT_LABEL: Record<SortBy, string> = {
  recent: "最近修改",
  name: "名称 A-Z",
  "name-desc": "名称 Z-A",
};

/// 运行页的「日志」按钮跳过来时带实例 id，消费一次后回到用户手动选择。
function decodeHashPart(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function readHash(): { tab: Tab; instance: string } {
  const parts = window.location.hash.replace(/^#\/?/, "").split("/");
  const tab = TABS.some((item) => item.id === parts[1]) ? (parts[1] as Tab) : "overview";
  return { tab, instance: decodeHashPart(parts[2] ?? "") };
}

function writeTabHash(next: Tab) {
  window.location.hash = next === "overview" ? "versions" : `versions/${next}`;
}

function dateOf(seconds: number) {
  if (!seconds) return "未知";
  return new Date(seconds * 1000).toLocaleString("zh-CN", { hour12: false });
}

function shortDate(seconds: number) {
  if (!seconds) return "";
  return new Date(seconds * 1000).toLocaleDateString("zh-CN");
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

/// 导入步骤与后端 phase 一一对应。CurseForge 包多一段「解析清单」，mrpack 用不到。
type ImportStepId = "resolve" | "download" | "extract" | "done";

interface ImportStep {
  id: ImportStepId;
  label: string;
  hint: string;
}

const IMPORT_STEPS: ImportStep[] = [
  { id: "resolve", label: "解析清单", hint: "把文件 ID 换成下载地址" },
  { id: "download", label: "下载文件", hint: "按清单落位到实例目录" },
  { id: "extract", label: "释放覆盖", hint: "解压 overrides 覆盖文件" },
  { id: "done", label: "写入实例", hint: "标记隔离实例并刷新列表" },
];

const STEP_OF_PHASE: Record<string, ImportStepId> = {
  resolve: "resolve",
  download: "download",
  extract: "extract",
  done: "done",
};

const FORMAT_LABEL: Record<string, string> = {
  mrpack: "Modrinth",
  curseforge: "CurseForge",
};

/// 与后端 `pack_instance_name` 保持同一套清洗规则：整合包名里的路径符号换成 `-`，
/// 去尾部点与空格，保留名退回带后缀的名字，避免进度任务 id 对不上。
function packInstanceName(raw: string) {
  let name = raw
    .replace(/[\\/:*?"<>|]/g, "-")
    .trim()
    .replace(/[. ]+$/, "")
    .trim();
  if (!name) name = "整合包";
  // 与后端一致：给保留名后缀 `-pack` 留 5 个字符。
  if (name.length > 58) name = name.slice(0, 58);
  const stem = name.split(".")[0].toUpperCase();
  const reserved =
    ["CON", "PRN", "AUX", "NUL"].includes(stem) || /^(COM|LPT)[0-9]$/.test(stem);
  return reserved ? `${name}-pack` : name;
}

/// 与后端导入时的命名规则一致：撞名时依次尝试 -2、-3。
function uniqueInstanceName(name: string, list: InstalledVersion[]) {
  const base = packInstanceName(name);
  const taken = new Set(list.map((entry) => entry.id));
  if (!taken.has(base)) return base;
  for (let index = 2; index < 1000; index += 1) {
    const candidate = `${base}-${index}`;
    if (!taken.has(candidate)) return candidate;
  }
  return base;
}

/// 解压阶段没有字节总量，退回按条目数估进度，避免进度条在第二阶段直接归零。
function importPercent(progress: TaskProgress | null) {
  if (!progress) return 0;
  if (progress.phase === "done") return 100;
  const ratio =
    progress.totalBytes > 0
      ? progress.doneBytes / progress.totalBytes
      : progress.totalFiles > 0
        ? progress.doneFiles / progress.totalFiles
        : 0;
  return Math.max(0, Math.min(100, ratio * 100));
}


interface VersionsPageProps {
  onToast: (message: string) => void;
  onLaunched: (versionId: string, loader: Loader, status: GameStatus) => void;
  onBack: () => void;
  onNavigate: (page: PageId, hash?: string) => void;
  running?: RunningGame[];
  droppedPack?: string | null;
  onDropConsumed?: () => void;
}

export function VersionsPage({
  onToast,
  onLaunched,
  onBack,
  onNavigate,
  running = [],
  droppedPack,
  onDropConsumed,
}: VersionsPageProps) {
  const [tab, setTab] = useState<Tab>(() => readHash().tab);
  const [installed, setInstalled] = useState<InstalledVersion[]>([]);
  const [selected, setSelected] = useState("");
  const [query, setQuery] = useState("");
  const [resourceQuery, setResourceQuery] = useState("");
  const [overview, setOverview] = useState<InstanceOverview | null>(null);
  const [importProgress, setImportProgress] = useState<TaskProgress | null>(null);
  const [packForm, setPackForm] = useState<{
    path: string;
    preview: ModpackPreview;
    name: string;
    busy: boolean;
    /// 导入期间等于后端任务 id（就是实例 id），用来把进度事件过滤到本次导入。
    taskId: string;
    error: string;
    finished: boolean;
  } | null>(null);
  const importCancelled = useRef(false);
  const [effective, setEffective] = useState<{
    memoryMb: number;
    javaPath: string;
  } | null>(null);
  const [overrideForm, setOverrideForm] = useState({
    memoryMb: "",
    javaPath: "",
    javaArgs: "",
  });
  const [optionForm, setOptionForm] = useState<{ key: string; value: string }>({ key: "", value: "" });
  const [optionFilter, setOptionFilter] = useState("");
  const [serverForm, setServerForm] = useState({ name: "", address: "" });
  const [gameOptions, setGameOptions] = useState<GameOptionEntry[]>([]);
  const [gameServers, setGameServers] = useState<GameServerEntry[]>([]);
  const [lanWorlds, setLanWorlds] = useState<LanWorld[]>([]);
  const [configBusy, setConfigBusy] = useState(false);
  const configSeq = useRef(0);
  const [resources, setResources] = useState<InstanceResources>(EMPTY);
  const [resourceNonce, setResourceNonce] = useState(0);
  const [analysis, setAnalysis] = useState<LogAnalysis | null>(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [checking, setChecking] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [launchCommitted, setLaunchCommitted] = useState(false);
  const [launchTarget, setLaunchTarget] = useState<{
    versionId: string;
    loader: Loader;
    name: string;
  } | null>(null);
  const [failure, setFailure] = useState<LaunchFailure | null>(null);
  const [stage, setStage] = useState<GameStage | null>(null);
  const [launchStep, setLaunchStep] = useState(0);
  const [javaIssue, setJavaIssue] = useState<
    (LaunchJavaIssue & { loader: Loader; name?: string }) | null
  >(null);
  const [logName, setLogName] = useState(() => {
    const target = readHash().instance;
    // 运行中的 latest.log 会被游戏进程占用，从运行页跳来时默认看启动器捕获的完整输出。
    return target && running.some((game) => game.versionId === target)
      ? "turf-launcher.log"
      : "latest.log";
  });
  const [logsCopied, setLogsCopied] = useState(false);
  const [gameDir, setGameDir] = useState("");
  /// 实例列表排序：最近修改 / 名称升序 / 名称降序。
  const [sortBy, setSortBy] = useState<SortBy>("recent");
  const [menu, setMenu] = useState<{ x: number; y: number; entry: InstalledVersion } | null>(null);
  /// 列表页 / 实例详情页，参考 Qomicex 的「列表 → 详情」两级结构。
  const [view, setView] = useState<"list" | "detail">("list");
  const [viewMode, setViewMode] = useState<"grid" | "list">("grid");
  const [loaderFilter, setLoaderFilter] = useState("all");
  /// 重命名 / 复制实例的命名对话框；两种操作只差提交时调用的命令。
  const [nameDialog, setNameDialog] = useState<{
    mode: "rename" | "duplicate";
    entry: InstalledVersion;
  } | null>(null);
  const [nameValue, setNameValue] = useState("");
  const [nameBusy, setNameBusy] = useState(false);
  const [nameError, setNameError] = useState("");
  /// 首页当前实例存储的是 `id:Loader`；由已安装列表推导，键缺失或失效时回落到列表首个，与首页一致。
  const [homeValue, setHomeValue] = useState(() => readHomeVersion());
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const rootRef = useRef<HTMLDivElement>(null);
  const logViewRef = useRef<HTMLDivElement>(null);
  const vtabsRef = useRef<HTMLElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuTriggerRef = useRef<HTMLElement | null>(null);
  const resourceSeq = useRef(0);
  const listSeq = useRef(0);
  const activeInstanceRef = useRef("");
  const pendingInstance = useRef(readHash().instance);
  const listIntroDone = useRef(false);
  const detailIntroDone = useRef(false);
  const rowsSeen = useRef<Set<string>>(new Set());
  const contentAnimKey = useRef("");
  const indicatorState = useRef<{ element: HTMLElement | null; top: number }>({
    element: null,
    top: 0,
  });
  const logsCopiedTimer = useRef<number | null>(null);
  const copiedTimer = useRef<number | null>(null);
  const launchAbort = useRef(false);
  const launchCommittedRef = useRef(false);
  const launchSeq = useRef(0);
  const launchRunning = useRef(false);
  const { confirm, dialog: confirmDialog } = useConfirm();

  const current = installed.find((entry) => entry.id === selected) ?? installed[0];
  const currentId = current?.id ?? "";
  const loader = current ? toLoader(current.loader) : "Vanilla";
  const runningIds = new Set(running.map((game) => game.versionId));
  const homeEntry =
    installed.find((entry) => homeKey(entry.id, toLoader(entry.loader)) === homeValue) ??
    installed[0];
  const homeId = homeEntry?.id ?? "";
  const isHomeEntry = (entry: InstalledVersion) =>
    Boolean(homeEntry && entry.id === homeEntry.id);
  const loaderCounts = new Map<string, number>();
  for (const entry of installed) {
    const label = loaderFilterLabel(entry);
    loaderCounts.set(label, (loaderCounts.get(label) ?? 0) + 1);
  }
  const activeLoader = loaderCounts.has(loaderFilter) ? loaderFilter : "all";
  const keyword = query.trim().toLowerCase();
  const filtered = installed
    .filter((entry) => {
      const byKeyword =
        !keyword ||
        entry.id.toLowerCase().includes(keyword) ||
        entry.loader.toLowerCase().includes(keyword) ||
        loaderFilterLabel(entry).includes(keyword) ||
        entry.gameVersion.toLowerCase().includes(keyword) ||
        (entry.loaderVersion ?? "").toLowerCase().includes(keyword);
      return byKeyword && (activeLoader === "all" || loaderFilterLabel(entry) === activeLoader);
    })
    .sort((left, right) => {
      if (sortBy === "name") return left.id.localeCompare(right.id, "zh-CN");
      if (sortBy === "name-desc") return right.id.localeCompare(left.id, "zh-CN");
      return right.modified - left.modified;
    });

  const refresh = useCallback(async () => {
    if (!isDesktop()) return;
    const request = ++listSeq.current;
    setLoading(true);
    setLoadError("");
    try {
      const list = await downloadApi.listInstalled();
      if (request !== listSeq.current) return;
      setInstalled(list);
      const wanted = pendingInstance.current;
      pendingInstance.current = "";
      setSelected((value) => {
        const target = wanted || value;
        return list.some((entry) => entry.id === target) ? target : list[0]?.id ?? "";
      });
      // 从运行页「日志」跳来时 hash 带实例 id：首次加载到该实例后直接进入详情页对应标签。
      if (wanted && list.some((entry) => entry.id === wanted)) setView("detail");
    } catch (error) {
      if (request !== listSeq.current) return;
      setLoadError(errorText(error));
      onToast(errorText(error));
    } finally {
      if (request === listSeq.current) setLoading(false);
    }
  }, [onToast]);

  useEffect(() => {
    const timer = window.setTimeout(() => void refresh(), 0);
    return () => window.clearTimeout(timer);
  }, [refresh]);

  useEffect(() => {
    const syncHome = () => setHomeValue(readHomeVersion());
    window.addEventListener(HOME_VERSION_EVENT, syncHome);
    return () => window.removeEventListener(HOME_VERSION_EVENT, syncHome);
  }, []);

  useEffect(() => {
    if (!isDesktop()) return;
    let alive = true;
    downloadApi
      .getSettings()
      .then((loaded) => {
        if (alive) setGameDir(loaded.gameDir);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  const refreshResources = useCallback(async () => {
    if (currentId && activeInstanceRef.current !== currentId) return;
    const request = ++resourceSeq.current;
    if (!currentId || !isDesktop()) {
      setResources(EMPTY);
      setOverview(null);
      return;
    }
    try {
      const [nextOverview, nextResources] = await Promise.all([
        downloadApi.instanceOverview(currentId),
        downloadApi.instanceResources(currentId),
      ]);
      if (request !== resourceSeq.current || activeInstanceRef.current !== currentId) return;
      setOverview(nextOverview);
      if (tab === "logs" && logName !== "latest.log") {
        const lines = await downloadApi.readInstanceLog(logName, currentId).catch(() => null);
        if (request !== resourceSeq.current || activeInstanceRef.current !== currentId) return;
        setResources(lines ? { ...nextResources, logs: lines } : nextResources);
      } else {
        setResources(nextResources);
      }
    } catch (error) {
      if (request === resourceSeq.current && activeInstanceRef.current === currentId) {
        onToast(errorText(error));
      }
    }
  }, [currentId, onToast, tab, logName]);

  useLayoutEffect(() => {
    activeInstanceRef.current = currentId;
  }, [currentId]);

  useEffect(() => {
    if (!currentId || tab !== "settings") return;
    let disposed = false;
    Promise.all([
      downloadApi.instanceSettings(currentId),
      downloadApi.effectiveSettings(currentId),
    ])
      .then(([value, resolved]) => {
        if (disposed) return;
        setEffective(resolved);
        setOverrideForm({
          memoryMb: value.memoryMb ? String(value.memoryMb) : "",
          javaPath: value.javaPath ?? "",
          javaArgs: value.javaArgs ?? "",
        });
      })
      .catch((error) => {
        if (!disposed) onToast(errorText(error));
      });
    return () => {
      disposed = true;
    };
  }, [currentId, tab, onToast]);

  useEffect(() => {
    if (!currentId || tab !== "gameconfig") return;
    const request = ++configSeq.current;
    Promise.all([downloadApi.readGameOptions(currentId), downloadApi.listGameServers(currentId)])
      .then(([options, servers]) => {
        if (request !== configSeq.current) return;
        setGameOptions(options);
        setGameServers(servers);
      })
      .catch((error) => {
        if (request === configSeq.current) onToast(errorText(error));
      });
    return () => {
      configSeq.current += 1;
    };
  }, [currentId, tab, onToast]);

  useEffect(() => {
    if (view !== "detail") return;
    const timer = window.setTimeout(() => void refreshResources(), 0);
    return () => {
      window.clearTimeout(timer);
      resourceSeq.current += 1;
    };
  }, [refreshResources, resourceNonce, view]);

  useEffect(() => {
    const sync = () => {
      const next = readHash();
      setTab(next.tab);
    };
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);

  const goTab = (next: Tab) => {
    setTab(next);
    writeTabHash(next);
    if (next === "logs" && tab !== "logs") {
      const active = runningIds.has(currentId);
      setLogName(active ? "turf-launcher.log" : "latest.log");
      if (!active) setResources((previous) => ({ ...previous, logs: [] }));
    }
  };

  const toggle = async (file: ResourceFile, enabled: boolean) => {
    try {
      await downloadApi.setResourceEnabled(file.path, enabled);
      await refreshResources();
      onToast(`${enabled ? "已启用" : "已禁用"} ${file.name}`);
    } catch (error) {
      onToast(errorText(error));
    }
  };

  const removeFile = async (file: ResourceFile) => {
    const ok = await confirm({
      title: "删除文件",
      message: `删除 ${file.name}？此操作不可撤销。`,
      confirmLabel: "删除",
      danger: true,
    });
    if (!ok) return;
    try {
      await downloadApi.deleteResource(file.path);
      await refreshResources();
      onToast("文件已删除");
    } catch (error) {
      onToast(errorText(error));
    }
  };

  const open = (path: string) => {
    downloadApi.openPath(path).catch((error) => onToast(errorText(error)));
  };

  /// 启动流程：startGame 发起后进程可能已经创建，不再允许取消；失败保留原始错误、尾日志与可执行入口。
  const runLaunch = async (versionId: string, model: Loader, displayName?: string) => {
    if (!versionId || launchRunning.current) return;
    if (!isDesktop()) {
      onToast("启动游戏需在桌面窗口中运行");
      return;
    }
    const seq = ++launchSeq.current;
    const name = displayName || versionId;
    launchRunning.current = true;
    launchAbort.current = false;
    launchCommittedRef.current = false;
    setLaunching(true);
    setLaunchCommitted(false);
    setLaunchTarget({ versionId, loader: model, name });
    setFailure(null);
    setStage(null);
    setLaunchStep(0);

    try {
      // 调用即代表启动请求已交给后端，此后取消不能保证进程不被创建，所以先提交再等待。
      launchCommittedRef.current = true;
      setLaunchCommitted(true);
      const status = await downloadApi.startGame(versionId);
      if (launchAbort.current || seq !== launchSeq.current) return;
      launchRunning.current = false;
      launchCommittedRef.current = false;
      setLaunchCommitted(false);
      setLaunching(false);
      setLaunchTarget(null);
      onLaunched(versionId, model, status);
    } catch (error) {
      if (launchAbort.current || seq !== launchSeq.current) return;
      launchRunning.current = false;
      launchCommittedRef.current = false;
      setLaunchCommitted(false);
      setLaunching(false);
      setStage(null);
      setLaunchStep(0);
      const rawMessage = errorText(error);
      const environment = await downloadApi.launchEnvironment(versionId).catch(() => null);
      if (launchAbort.current || seq !== launchSeq.current) return;
      if (environment && (!environment.javaOk || /检查\s*Java失败/.test(rawMessage))) {
        setJavaIssue({
          versionId,
          loader: model,
          name,
          requiredJava: environment.requiredJava,
          recommendedFeature: environment.recommendedFeature,
          message:
            environment.javaMessage || rawMessage.replace(/^检查\s*Java失败：/, "") || rawMessage,
        });
        setLaunchTarget(null);
        return;
      }
      const rawLog = await downloadApi.launchLogTail(120, versionId).catch(() => [] as string[]);
      if (launchAbort.current || seq !== launchSeq.current) return;
      const safeMessage = redactSensitiveText(rawMessage);
      const safeLog = rawLog.map(redactSensitiveText);
      setFailure({
        versionId,
        loader: model,
        name,
        message: safeMessage,
        log: safeLog,
        diagnosis: diagnoseLaunchFailure(safeMessage, safeLog),
      });
      setLaunchTarget(null);
      onToast(safeMessage);
    }
  };

  const handleJavaRepaired = async (entry: JavaEntry) => {
    const pending = javaIssue;
    setJavaIssue(null);
    if (!pending) return;
    onToast(`Java ${entry.version} 安装完成，正在重新启动游戏`);
    await runLaunch(pending.versionId, pending.loader, pending.name);
  };

  useEffect(() => {
    if (!launching) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const launchingId = launchTarget?.versionId ?? "";
    void watchGameStage((event) => {
      if (!disposed && (!launchingId || event.versionId === launchingId)) {
        setStage(event);
        const next =
          { resolve: 2, java: 3, arguments: 5, spawn: 6, ready: 8 }[event.stage] ?? 0;
        if (next > 0) setLaunchStep(next);
      }
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [launching, launchTarget?.versionId]);

  const cancelLaunch = () => {
    if (launchCommittedRef.current) return;
    launchAbort.current = true;
    launchSeq.current += 1;
    launchRunning.current = false;
    setLaunching(false);
    setLaunchCommitted(false);
    setLaunchTarget(null);
    setStage(null);
    setLaunchStep(0);
    onToast("已取消启动");
  };

  useEffect(() => {
    if (!packForm?.busy) return;
    const taskId = packForm.taskId;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    watchProgress((event) => {
      // 同一时刻可能还有别的下载任务在跑，进度只认本次导入的任务 id。
      if (disposed || event.taskId !== taskId) return;
      setImportProgress(event);
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [packForm?.busy, packForm?.taskId]);

  const previewPack = useCallback(
    async (path: string) => {
      try {
        const preview = await downloadApi.previewModpack(path);
        setImportProgress(null);
        setPackForm({
          path,
          preview,
          name: uniqueInstanceName(preview.name, installed),
          busy: false,
          taskId: "",
          error: "",
          finished: false,
        });
      } catch (error) {
        onToast(errorText(error));
      }
    },
    [installed, onToast]
  );

  const pickModpack = async () => {
    let picked: string | string[] | null;
    try {
      picked = await openDialog({
        multiple: false,
        filters: [{ name: "整合包", extensions: ["mrpack", "zip"] }],
      });
    } catch (error) {
      onToast(`打开文件选择器失败：${errorText(error)}`);
      return;
    }
    if (typeof picked === "string") await previewPack(picked);
  };

  // 拖入的整合包由 App 转交，这里直接进预览。
  useEffect(() => {
    if (!droppedPack) return;
    // 导入进行中再拖入会把表单换掉、丢掉正在跑的任务的进度，先拦住。
    if (packForm?.busy) {
      onToast("已有整合包正在导入，完成后再拖入新的");
      onDropConsumed?.();
      return;
    }
    // previewPack 内部先 await 再 setState，不是同步级联渲染。
    // eslint-disable-next-line react/set-state-in-effect
    void previewPack(droppedPack);
    onDropConsumed?.();
  }, [droppedPack, previewPack, onDropConsumed, packForm?.busy, onToast]);

  const cancelImport = () => {
    if (!packForm?.busy) return;
    importCancelled.current = true;
    const taskId = packForm.taskId;
    downloadApi.cancelImport(taskId).catch((error) => onToast(errorText(error)));
  };

  const runImport = () => {
    if (!packForm || packForm.busy) return;
    // 基础版本由后端按清单自动准备；这里只把实例名算好，用于过滤进度事件。
    const name = packForm.name.trim() || uniqueInstanceName(packForm.preview.name, installed);

    importCancelled.current = false;
    setImportProgress(null);
    setPackForm({ ...packForm, busy: true, taskId: name, error: "", finished: false });
    downloadApi
      .importModpack(packForm.path, name)
      .then((report) => {
        setPackForm((form) =>
          form ? { ...form, busy: false, finished: true, error: "" } : form
        );
        const skippedNote =
          report.skipped > 0
            ? `，跳过 ${report.skipped} 个${
                report.skippedFiles.length
                  ? `（${report.skippedFiles.slice(0, 3).join("、")}${
                      report.skippedFiles.length > 3 ? " 等" : ""
                    }）`
                  : ""
              }`
            : "";
        onToast(
          `已导入 ${report.instanceId}（${report.files} 个文件，${report.overrides} 个覆盖文件${skippedNote}）`
        );
        void refresh().then(() => {
          setSelected(report.instanceId);
          setView("detail");
        });
      })
      .catch((error) => {
        const cancelled = importCancelled.current;
        setPackForm((form) =>
          form
            ? { ...form, busy: false, error: cancelled ? "已取消导入" : errorText(error) }
            : form
        );
        if (!cancelled) onToast(errorText(error));
      });
  };
  const launch = () => {
    if (!current) return;
    if (runningIds.has(current.id)) {
      onNavigate("running");
      return;
    }
    void runLaunch(currentId, loader, current.id);
  };

  const versionPath = (id: string) =>
    `${gameDir.replace(/[\\/]+$/, "")}\\versions\\${id}`;

  const launchEntry = (entry: InstalledVersion) => {
    if (runningIds.has(entry.id)) {
      onNavigate("running");
      return;
    }
    if (launchRunning.current) return;
    void runLaunch(entry.id, toLoader(entry.loader), entry.id);
  };

  const openInstanceDir = (entry: InstalledVersion, knownPath?: string | null) => {
    if (!isDesktop()) {
      onToast("打开实例目录需在桌面窗口中运行");
      return;
    }
    const path = (knownPath ?? "").trim() || (gameDir.trim() ? versionPath(entry.id) : "");
    if (path) {
      downloadApi.openPath(path).catch((error) => onToast(errorText(error)));
      return;
    }
    downloadApi
      .instanceOverview(entry.id)
      .then((info) => downloadApi.openPath(info.path))
      .catch((error) => onToast(errorText(error)));
  };

  const openEntry = (entry: InstalledVersion) => {
    if (entry.id !== currentId) {
      setResources(EMPTY);
      setOverview(null);
      setAnalysis(null);
      setResourceQuery("");
    }
    setSelected(entry.id);
    setTab("overview");
    setView("detail");
    writeTabHash("overview");
  };

  const backToList = () => {
    setView("list");
    setTab("overview");
    writeTabHash("overview");
  };

  const openInstanceTab = (entry: InstalledVersion, next: Tab) => {
    const active = runningIds.has(entry.id);
    if (entry.id !== currentId) {
      setResources(EMPTY);
      setOverview(null);
      setAnalysis(null);
      setResourceQuery("");
    }
    setSelected(entry.id);
    setView("detail");
    setTab(next);
    writeTabHash(next);
    if (next === "logs") {
      setLogName(active ? "turf-launcher.log" : "latest.log");
      setResources((previous) => ({ ...previous, logs: [] }));
      setResourceNonce((value) => value + 1);
    }
  };

  const makeHome = (entry: InstalledVersion) => {
    const key = homeKey(entry.id, toLoader(entry.loader));
    if (homeValue === key) {
      onToast(`${entry.id} 已是首页当前实例`);
      return;
    }
    writeHomeVersion(key);
    setHomeValue(key);
    onToast(`已将 ${entry.id} 设为首页当前实例`);
  };

  const copyEntryName = async (entry: InstalledVersion) => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("当前环境不支持剪贴板");
      await navigator.clipboard.writeText(entry.id);
      if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
      setCopiedId(entry.id);
      onToast("已复制实例名称");
      copiedTimer.current = window.setTimeout(() => {
        copiedTimer.current = null;
        setCopiedId((value) => (value === entry.id ? null : value));
      }, 1400);
    } catch (error) {
      onToast(`复制失败：${errorText(error)}`);
    }
  };

  const deleteMessage = (entry: InstalledVersion) =>
    `将删除实例「${entry.id}」及其 versions 目录下的实例文件夹，其中的存档、配置、Mod、资源包与光影等文件会一并移除，且不可恢复。若该实例被其他实例继承，删除会被拒绝。`;

  const removeEntry = async (entry: InstalledVersion) => {
    if (runningIds.has(entry.id)) {
      onToast("实例正在运行，请先结束游戏再删除");
      return;
    }
    const ok = await confirm({
      title: "删除实例",
      message: deleteMessage(entry),
      confirmLabel: "删除",
      danger: true,
    });
    if (!ok) return;
    try {
      await downloadApi.deleteInstance(entry.id);
      await refresh();
      onToast("实例已删除");
    } catch (error) {
      onToast(errorText(error));
    }
  };

  const openNameDialog = (mode: "rename" | "duplicate", entry: InstalledVersion) => {
    if (runningIds.has(entry.id)) {
      onToast(`实例正在运行，请先结束游戏再${mode === "rename" ? "重命名" : "复制"}`);
      return;
    }
    setNameDialog({ mode, entry });
    setNameValue(
      mode === "rename" ? entry.id : uniqueInstanceName(`${entry.id}-副本`, installed)
    );
    setNameError("");
  };

  const closeNameDialog = () => {
    if (nameBusy) return;
    setNameDialog(null);
    setNameError("");
  };

  const submitNameDialog = async () => {
    if (!nameDialog || nameBusy) return;
    const name = nameValue.trim();
    if (!name) {
      setNameError("实例名不能为空");
      return;
    }
    if (nameDialog.mode === "rename" && name === nameDialog.entry.id) {
      setNameDialog(null);
      return;
    }
    setNameBusy(true);
    setNameError("");
    const { mode, entry } = nameDialog;
    try {
      const id =
        mode === "rename"
          ? await downloadApi.renameInstance(entry.id, name)
          : await downloadApi.duplicateInstance(entry.id, name);
      setNameDialog(null);
      onToast(mode === "rename" ? `已重命名为 ${id}` : `已复制为 ${id}`);
      // 改名后让刷新逻辑选中新名字，详情页停留在同一个实例上。
      if (mode === "rename") pendingInstance.current = id;
      await refresh();
    } catch (error) {
      setNameError(errorText(error));
    } finally {
      setNameBusy(false);
    }
  };

  const exportEntry = async (entry: InstalledVersion) => {
    if (runningIds.has(entry.id)) {
      onToast("实例正在运行，请先结束游戏再导出");
      return;
    }
    if (!isDesktop()) {
      onToast("导出备份需在桌面窗口中运行");
      return;
    }
    let dest: string | null;
    try {
      dest = await saveDialog({
        title: "导出实例备份",
        defaultPath: `${entry.id}.zip`,
        filters: [{ name: "ZIP 压缩包", extensions: ["zip"] }],
      });
    } catch (error) {
      onToast(`打开保存对话框失败：${errorText(error)}`);
      return;
    }
    if (!dest) return;
    onToast(`正在导出 ${entry.id}…`);
    try {
      const report = await downloadApi.exportInstance(entry.id, dest);
      onToast(`已导出 ${entry.id}：${report.files} 个文件，${formatBytes(report.sizeBytes)}`);
    } catch (error) {
      onToast(`导出失败：${errorText(error)}`);
    }
  };

  /// 概览的「检查资源完整性」：先跑 preflight，可修复的缺失项交给后端补全。
  const checkIntegrity = async () => {
    if (!currentId || checking) return;
    setChecking(true);
    try {
      const report = await downloadApi.preflight(currentId);
      const missing = report.items.filter((item) => item.status === "missing");
      if (missing.length === 0) {
        onToast("资源完整，未发现缺失文件");
        return;
      }
      if (!missing.some((item) => item.fixable)) {
        onToast(`发现 ${missing.length} 个缺失项，需要手动处理`);
        return;
      }
      await downloadApi.repairVersion(currentId);
      await refreshResources();
      onToast(`正在补全 ${missing.length} 个缺失项`);
    } catch (error) {
      onToast(errorText(error));
    } finally {
      setChecking(false);
    }
  };

  // 菜单打开时接管定位与焦点：按实际尺寸收回视口，首项可聚焦；外点、失焦或缩放即关闭。
  useLayoutEffect(() => {
    if (!menu) return;
    const element = menuRef.current;
    if (!element) return;
    const margin = 8;
    const left = Math.min(menu.x, window.innerWidth - margin - element.offsetWidth);
    const top = Math.min(menu.y, window.innerHeight - margin - element.offsetHeight);
    element.style.left = `${Math.max(margin, left)}px`;
    element.style.top = `${Math.max(margin, top)}px`;
    element.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
  }, [menu]);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    window.addEventListener("pointerdown", close);
    window.addEventListener("blur", close);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("blur", close);
      window.removeEventListener("resize", close);
    };
  }, [menu]);

  const removeInstance = async () => {
    if (!currentId) return;
    if (runningIds.has(currentId)) {
      onToast("实例正在运行，请先结束游戏再删除");
      return;
    }
    if (!current) return;
    const ok = await confirm({
      title: "删除实例",
      message: deleteMessage(current),
      confirmLabel: "删除",
      danger: true,
    });
    if (!ok) return;
    try {
      await downloadApi.deleteInstance(currentId);
      setSelected("");
      await refresh();
      onToast("实例已删除");
    } catch (error) {
      onToast(errorText(error));
    }
  };

  const copyFailureLog = async () => {
    if (!failure) return;
    const text = failure.log.length ? failure.log.join("\n") : failure.message;
    try {
      await navigator.clipboard.writeText(redactSensitiveText(text));
      onToast("启动日志已复制");
    } catch {
      onToast("复制失败，请手动选择日志文本");
    }
  };

  const handleFailureAction = (action: FailureAction) => {
    if (!failure) return;
    const target = failure;
    setFailure(null);
    if (action === "retry") {
      window.setTimeout(() => {
        void runLaunch(target.versionId, target.loader, target.name);
      }, 0);
      return;
    }
    if (action === "logs" || action === "instance-settings") {
      const entry = installed.find((item) => item.id === target.versionId);
      if (entry) {
        openInstanceTab(entry, action === "logs" ? "logs" : "settings");
        return;
      }
    }
    if (action === "java") onNavigate("settings", "settings/java");
    else if (action === "account") onNavigate("account");
    else if (action === "download") onNavigate("download");
  };

  /// 游戏进程的 stdout/stderr 由 Rust 侧逐行推送，日志页跟随当前实例实时追加。
  useEffect(() => {
    if (!isDesktop() || tab !== "logs" || !selected) return;
    let alive = true;
    let dispose: (() => void) | null = null;

    watchGameLog((payload) => {
      if (!alive || payload.versionId !== selected) return;
      setLogName("turf-launcher.log");
      setResources((previous) => {
        const next = [...previous.logs, payload.line];
        return { ...previous, logs: next.length > 2000 ? next.slice(next.length - 2000) : next };
      });
    })
      .then((unlisten) => {
        if (alive) dispose = unlisten;
        else unlisten();
      })
      .catch(() => undefined);

    return () => {
      alive = false;
      dispose?.();
    };
  }, [tab, selected]);

  useEffect(() => {
    if (tab !== "logs") return;
    const view = logViewRef.current;
    if (view) view.scrollTop = view.scrollHeight;
  }, [tab, resources.logs]);

  useEffect(
    () => () => {
      if (logsCopiedTimer.current !== null) window.clearTimeout(logsCopiedTimer.current);
      if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
    },
    []
  );

  const copyLogs = async () => {
    try {
      await navigator.clipboard.writeText(resources.logs.join("\n"));
      onToast("已复制当前日志");
      setLogsCopied(true);
      // 比 CopyActionIcon 的内部复位略晚：父级必须把 copied 落回 false，
      // 下一次点击才有 false→true 的跳变可触发形变。
      if (logsCopiedTimer.current !== null) window.clearTimeout(logsCopiedTimer.current);
      logsCopiedTimer.current = window.setTimeout(() => setLogsCopied(false), 950);
    } catch (error) {
      onToast(`复制失败：${errorText(error)}`);
    }
  };

  const refreshAll = () => {
    if (!isDesktop()) {
      onToast("刷新实例需在桌面窗口中运行");
      return;
    }
    void refresh();
    if (view === "detail") void refreshResources();
  };

  const changeLog = (name: string) => {
    setLogName(name);
    setResources((previous) => ({ ...previous, logs: [] }));
  };

  const runAnalysis = async () => {
    if (!currentId || analyzing) return;
    setAnalyzing(true);
    try {
      setAnalysis(await downloadApi.analyzeLog(currentId));
    } catch (error) {
      onToast(errorText(error));
    } finally {
      setAnalyzing(false);
    }
  };

  /* ================= 动画 ================= */

  useLayoutEffect(() => {
    if (view === "detail") rootRef.current?.closest(".main")?.scrollTo({ top: 0 });
  }, [view, tab]);

  // 入场只播一次：ref 拦截 StrictMode 的二次执行与列表→详情的往返，避免内容停在透明或反复重播。
  useLayoutEffect(() => {
    if (view !== "list") return;
    const root = rootRef.current;
    if (!root || listIntroDone.current) return;
    listIntroDone.current = true;
    if (prefersReducedMotion()) return;
    const ctx = gsap.context(() => {
      gsap.fromTo(
        ".page-head > *, .inst-toolbar",
        { y: 8, opacity: 0 },
        {
          y: 0,
          opacity: 1,
          duration: 0.36,
          stagger: 0.05,
          ease: "power3.out",
          clearProps: "opacity,transform",
        }
      );
    }, root);
    return () => ctx.revert();
  }, [view]);

  // 卡片首次出现时最多错开 16 项；搜索、筛选、数据刷新与往返详情都不重播。
  useLayoutEffect(() => {
    if (view !== "list") return;
    const root = rootRef.current;
    if (!root) return;
    if (rowsSeen.current.has(viewMode)) return;
    const rows = Array.from(
      root.querySelectorAll<HTMLElement>(".inst-tile, .inst-row")
    ).slice(0, 16);
    if (!rows.length) return;
    rowsSeen.current.add(viewMode);
    if (prefersReducedMotion()) return;
    const ctx = gsap.context(() => {
      gsap.fromTo(
        rows,
        { y: 8, opacity: 0 },
        {
          y: 0,
          opacity: 1,
          duration: 0.26,
          stagger: 0.022,
          ease: "power2.out",
          clearProps: "opacity,transform",
        }
      );
    }, root);
    return () => ctx.revert();
  }, [filtered.length, view, viewMode]);

  useLayoutEffect(() => {
    if (view !== "detail") return;
    const root = rootRef.current;
    if (!root || detailIntroDone.current) return;
    detailIntroDone.current = true;
    if (prefersReducedMotion()) return;
    const ctx = gsap.context(() => {
      gsap.fromTo(
        ".inst-detail-head",
        { opacity: 0, y: -6 },
        {
          opacity: 1,
          y: 0,
          duration: 0.28,
          ease: "power3.out",
          clearProps: "opacity,transform",
        }
      );
      gsap.fromTo(
        ".inst-vtabs",
        { opacity: 0, x: -8 },
        {
          opacity: 1,
          x: 0,
          duration: 0.3,
          delay: 0.04,
          ease: "power3.out",
          clearProps: "opacity,transform",
        }
      );
    }, root);
    return () => ctx.revert();
  }, [view]);

  // 切换分区或实例时内容轻量淡入；同一键只播一次，数据刷新不参与依赖。
  useLayoutEffect(() => {
    if (view !== "detail") return;
    const root = rootRef.current;
    if (!root) return;
    const key = `${currentId}|${tab}`;
    if (contentAnimKey.current === key) return;
    const first = contentAnimKey.current === "";
    contentAnimKey.current = key;
    if (prefersReducedMotion()) return;
    const content = root.querySelector<HTMLElement>(".inst-vcontent");
    if (!content) return;
    const tween = gsap.fromTo(
      content,
      { opacity: 0, y: first ? 8 : 5 },
      {
        opacity: 1,
        y: 0,
        duration: first ? 0.28 : 0.2,
        ease: "power2.out",
        clearProps: "opacity,transform",
      }
    );
    return () => {
      tween.kill();
      gsap.set(content, { clearProps: "opacity,transform" });
    };
  }, [tab, currentId, view]);

  // 分区指示器高度固定，只补间 translateY；宽度不足转为横向分区后由静态高亮接管。
  useLayoutEffect(() => {
    if (view !== "detail" || !vtabsRef.current) return;
    const nav = vtabsRef.current;
    const active = nav.querySelector<HTMLElement>(".inst-vtab.on");
    const indicator = nav.querySelector<HTMLElement>(".inst-vtab-indicator");
    if (!active || !indicator) return;
    const top = active.offsetTop;
    const state = indicatorState.current;
    if (state.element !== indicator) {
      indicatorState.current = { element: indicator, top };
      gsap.set(indicator, { y: top, opacity: 1 });
      return;
    }
    if (state.top === top) return;
    state.top = top;
    if (prefersReducedMotion()) {
      gsap.set(indicator, { y: top, opacity: 1 });
      return;
    }
    const tween = gsap.to(indicator, { y: top, duration: 0.24, ease: "power2.out" });
    return () => {
      tween.kill();
    };
  }, [tab, view]);

  useEffect(() => {
    if (view !== "detail") return;
    const reposition = () => {
      const nav = vtabsRef.current;
      if (!nav) return;
      const active = nav.querySelector<HTMLElement>(".inst-vtab.on");
      const indicator = nav.querySelector<HTMLElement>(".inst-vtab-indicator");
      if (!active || !indicator) return;
      const top = active.offsetTop;
      indicatorState.current = { element: indicator, top };
      gsap.set(indicator, { y: top, opacity: 1 });
    };
    window.addEventListener("resize", reposition);
    return () => window.removeEventListener("resize", reposition);
  }, [view]);

  /* ================= 渲染 ================= */

  const visibleFiles = (files: ResourceFile[]) => {
    const keyword = resourceQuery.trim().toLowerCase();
    return files.filter(
      (file) => file.compatible && (!keyword || file.name.toLowerCase().includes(keyword))
    );
  };

  const fileRows = (files: ResourceFile[], label: string) => {
    const supported = files.filter((file) => file.compatible);
    const hiddenCount = files.length - supported.length;
    const enabledCount = supported.filter((file) => file.enabled).length;
    const visible = visibleFiles(files);
    return (
      <>
        <div className="inst-bar">
          <SearchField
            placeholder={`搜索${label}`}
            value={resourceQuery}
            onChange={setResourceQuery}
          />
          <div className="inst-bar-meta">
            {label === "Mod" && (
              <span
                className="inst-bar-note"
                title={gameDir ? `${gameDir}\\mods` : undefined}
              >
                实例独立目录 · 仅当前实例使用
              </span>
            )}
            {hiddenCount > 0 && (
              <span
                className="inst-bar-note"
                title="已自动检测版本与加载器，不兼容当前实例的资源不会显示在列表中"
              >
                已自动隐藏 {hiddenCount} 个不兼容项
              </span>
            )}
            <span className="inst-bar-count">
              {enabledCount} / {supported.length} 启用
            </span>
          </div>
        </div>
        <div className="row-list">
          {visible.map((file) => (
            <div className="row pack-row" key={file.id}>
              {file.iconUrl ? (
                <img
                  className="res-file-icon"
                  src={file.iconUrl}
                  alt=""
                  loading="lazy"
                />
              ) : (
                <span className="mod-mark">{file.name.slice(0, 1).toUpperCase()}</span>
              )}
              <div className="row-main">
                <div className="row-title">
                  {file.name}
                  {file.version && <span className="badge">{file.version}</span>}
                </div>
                <div className="row-sub">{file.description || dateOf(file.modified)}</div>
              </div>
              <span className="row-meta">{formatBytes(file.size)}</span>
              <Toggle
                checked={file.enabled}
                onChange={(value) => toggle(file, value)}
                label={`启用 ${file.name}`}
              />
              <button
                type="button"
                className="icon-btn"
                title="删除"
                aria-label={`删除 ${file.name}`}
                onClick={() => removeFile(file)}
              >
                <Trash2 size={15} />
              </button>
            </div>
          ))}
          {visible.length === 0 && (
            <EmptyState
              label={
                supported.length
                  ? `没有匹配的${label}`
                  : files.length
                    ? `当前实例没有版本兼容的${label}`
                    : `游戏目录中还没有${label}`
              }
              hint={
                supported.length
                  ? "换个关键词试试"
                  : files.length
                    ? `已自动隐藏 ${hiddenCount} 个不兼容当前版本或加载器的${label}`
                    : "把文件放进实例目录后刷新"
              }
            />
          )}
        </div>
      </>
    );
  };

  const tabBody = () => {
    switch (tab) {
      case "mods":
        return fileRows(resources.mods, "Mod");
      case "resourcepacks":
        return fileRows(resources.resourcepacks, "资源包");
      case "shaders":
        return fileRows(resources.shaders, "光影");
      case "datapacks":
        return fileRows(resources.datapacks, "数据包");
      case "worlds":
        return (
          <div className="row-list">
            {resources.worlds.map((world) => (
              <div className="row world-row" key={world.id}>
                <span className="mod-mark">{world.name.slice(0, 1).toUpperCase()}</span>
                <div className="row-main">
                  <div className="row-title">
                    {world.name}
                    <span className="badge">{world.mode}</span>
                  </div>
                  <div className="row-sub">最近修改 {dateOf(world.modified)}</div>
                </div>
                <span className="row-meta">{formatBytes(world.size)}</span>
                <button type="button" className="btn outline" onClick={() => open(world.path)}>
                  <FolderOpen size={14} />
                  打开
                </button>
              </div>
            ))}
            {resources.worlds.length === 0 && (
              <EmptyState
                label="游戏目录中还没有本地世界"
                hint="进入游戏创建世界后会出现在这里"
              />
            )}
          </div>
        );
      case "logs":
        return (
          <>
            <div className="inst-bar">
              <span className="inst-bar-count">游戏日志 · 最多显示 1000 行</span>
              <div className="head-actions">
                {(["latest.log", "turf-launcher.log"] as const).map((name) => (
                  <button
                    key={name}
                    type="button"
                    className={`btn ${logName === name ? "primary" : "outline"}`}
                    aria-pressed={logName === name}
                    onClick={() => changeLog(name)}
                  >
                    {name}
                  </button>
                ))}
                <button type="button" className="btn outline" onClick={copyLogs}>
                  <CopyActionIcon copied={logsCopied} />
                  复制
                </button>
                <button
                  type="button"
                  className="btn outline"
                  onClick={() => void runAnalysis()}
                  disabled={analyzing}
                >
                  <Search size={14} />
                  {analyzing ? "分析中…" : "分析日志"}
                </button>
              </div>
            </div>
            <div className="log-view" role="log" ref={logViewRef}>
              {resources.logs.map((line, index) => (
                <span
                  key={index}
                  className={`log-line${
                    line.includes("ERROR") ? " log-error" : line.includes("WARN") ? " log-warn" : ""
                  }`}
                >
                  {line}
                </span>
              ))}
              {resources.logs.length === 0 && <div className="log-empty">还没有可读取的日志</div>}
            </div>
            <Modal
              open={analysis !== null}
              title="日志分析"
              onClose={() => setAnalysis(null)}
              width={640}
            >
              {analysis && (
                <div className="log-analysis">
                  <div className="log-analysis-meta">
                    来源 {analysis.source} · 扫描 {analysis.scanned} 行
                  </div>
                  {analysis.issues.length === 0 ? (
                    <p className="import-hint">未发现明显问题。</p>
                  ) : (
                    <div className="log-analysis-list">
                      {analysis.issues.map((issue) => (
                        <div
                          className={`log-issue ${issue.severity}`}
                          key={`${issue.title}-${issue.line}`}
                        >
                          <div className="log-issue-head">
                            <strong>{issue.title}</strong>
                            <span className={`badge ${issue.severity}`}>
                              {issue.severity === "error"
                                ? "错误"
                                : issue.severity === "warn"
                                  ? "警告"
                                  : "信息"}
                            </span>
                          </div>
                          <p>{issue.suggestion}</p>
                          <code title={issue.detail}>{issue.detail}</code>
                          <span className="log-issue-line">第 {issue.line} 行</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </Modal>
          </>
        );
      case "gameconfig":
        return (
          <section className="inst-settings">
            <div className="inst-settings-group">
              <div className="inst-settings-title">options.txt 游戏选项</div>
              <p className="setting-note">
                读取并原子写回当前实例的 options.txt；保留注释、未知键与原始顺序。修改通常在下一次启动游戏时生效。
              </p>
              <div className="inst-config-row">
                <input
                  className="input"
                  placeholder="搜索选项键…"
                  value={optionFilter}
                  onChange={(event) => setOptionFilter(event.target.value)}
                  aria-label="搜索游戏选项"
                />
              </div>
              <div className="inst-config-list">
                {gameOptions
                  .filter((entry) => entry.key.toLowerCase().includes(optionFilter.trim().toLowerCase()))
                  .map((entry) => (
                    <label key={entry.key} className="inst-config-row">
                      <span className="inst-config-key">{entry.key}</span>
                      <input
                        className="input"
                        defaultValue={entry.value}
                        onBlur={(event) => {
                          const next = event.target.value;
                          if (next === entry.value || configBusy) return;
                          setConfigBusy(true);
                          downloadApi
                            .setGameOption(currentId, entry.key, next)
                            .then(() => {
                              setGameOptions((previous) =>
                                previous.map((item) =>
                                  item.key === entry.key ? { ...item, value: next } : item
                                )
                              );
                              onToast(`已保存 ${entry.key}`);
                            })
                            .catch((error) => {
                              event.target.value = entry.value;
                              onToast(errorText(error));
                            })
                            .finally(() => setConfigBusy(false));
                        }}
                        aria-label={`选项 ${entry.key}`}
                      />
                    </label>
                  ))}
                {gameOptions.length === 0 && (
                  <div className="empty">当前实例尚未生成 options.txt；启动一次游戏后会出现在这里。</div>
                )}
              </div>
              <div className="inst-config-row">
                <input
                  className="input"
                  placeholder="新选项键（如 fov）"
                  value={optionForm.key}
                  onChange={(event) => setOptionForm((form) => ({ ...form, key: event.target.value }))}
                  aria-label="新选项键"
                />
                <input
                  className="input"
                  placeholder="值（如 0.75）"
                  value={optionForm.value}
                  onChange={(event) => setOptionForm((form) => ({ ...form, value: event.target.value }))}
                  aria-label="新选项值"
                />
                <button
                  type="button"
                  className="btn outline"
                  disabled={configBusy || !optionForm.key.trim()}
                  onClick={() => {
                    const key = optionForm.key.trim();
                    const value = optionForm.value;
                    setConfigBusy(true);
                    downloadApi
                      .setGameOption(currentId, key, value)
                      .then(() => {
                        setGameOptions((previous) => {
                          const exists = previous.some((entry) => entry.key === key);
                          return exists
                            ? previous.map((entry) => (entry.key === key ? { ...entry, value } : entry))
                            : [...previous, { key, value }];
                        });
                        setOptionForm({ key: "", value: "" });
                        onToast(`已保存 ${key}`);
                      })
                      .catch((error) => onToast(errorText(error)))
                      .finally(() => setConfigBusy(false));
                  }}
                >
                  写入选项
                </button>
              </div>
            </div>

            <div className="inst-settings-group">
              <div className="inst-settings-title">servers.dat 服务器列表</div>
              <p className="setting-note">
                直接编辑原版服务器的 GZIP NBT 列表；保留未知根字段与条目字段。添加或更新按地址匹配，重复地址只更新第一条。
              </p>
              <div className="inst-config-list">
                {gameServers.map((server) => (
                  <div key={server.address} className="inst-config-row">
                    <span className="inst-config-key">{server.name || server.address}</span>
                    <span className="inst-config-address">{server.address}</span>
                    <button
                      type="button"
                      className="btn outline"
                      disabled={configBusy}
                      onClick={() => {
                        setConfigBusy(true);
                        downloadApi
                          .removeGameServer(currentId, server.address)
                          .then((next) => {
                            setGameServers(next);
                            onToast(`已移除 ${server.address}`);
                          })
                          .catch((error) => onToast(errorText(error)))
                          .finally(() => setConfigBusy(false));
                      }}
                    >
                      移除
                    </button>
                  </div>
                ))}
                {gameServers.length === 0 && <div className="empty">还没有保存的服务器</div>}
              </div>
              <div className="inst-config-row">
                <input
                  className="input"
                  placeholder="服务器名称"
                  value={serverForm.name}
                  onChange={(event) => setServerForm((form) => ({ ...form, name: event.target.value }))}
                  aria-label="服务器名称"
                />
                <input
                  className="input"
                  placeholder="地址，例如 mc.example.com:25565"
                  value={serverForm.address}
                  onChange={(event) => setServerForm((form) => ({ ...form, address: event.target.value }))}
                  aria-label="服务器地址"
                />
                <button
                  type="button"
                  className="btn outline"
                  disabled={configBusy || !serverForm.address.trim()}
                  onClick={() => {
                    const address = serverForm.address.trim();
                    const name = serverForm.name.trim() || address;
                    setConfigBusy(true);
                    downloadApi
                      .addGameServer(currentId, {
                        name,
                        address,
                        icon: null,
                        acceptTextures: false,
                        hidden: null,
                      })
                      .then((next) => {
                        setGameServers(next);
                        setServerForm({ name: "", address: "" });
                        onToast(`已保存 ${name}`);
                      })
                      .catch((error) => onToast(errorText(error)))
                      .finally(() => setConfigBusy(false));
                  }}
                >
                  添加服务器
                </button>
              </div>
            </div>

            <div className="inst-settings-group">
              <div className="inst-settings-title">局域网世界发现</div>
              <p className="setting-note">
                监听 Minecraft 局域网组播公告（224.0.0.0:4445），仅本机同网段发现，不修改任何配置。
              </p>
              <div className="inst-config-row">
                <button
                  type="button"
                  className="btn outline"
                  disabled={configBusy}
                  onClick={() => {
                    setConfigBusy(true);
                    downloadApi
                      .discoverLanWorlds(2500)
                      .then((worlds) => {
                        setLanWorlds(worlds);
                        onToast(worlds.length ? `发现 ${worlds.length} 个局域网世界` : "未发现局域网世界");
                      })
                      .catch((error) => onToast(errorText(error)))
                      .finally(() => setConfigBusy(false));
                  }}
                >
                  扫描局域网世界
                </button>
              </div>
              <div className="inst-config-list">
                {lanWorlds.map((world) => (
                  <div key={`${world.address}:${world.port}`} className="inst-config-row">
                    <span className="inst-config-key">{world.motd || "未命名世界"}</span>
                    <span className="inst-config-address">{world.displayAddress}</span>
                  </div>
                ))}
                {lanWorlds.length === 0 && <div className="empty">尚未扫描到局域网世界</div>}
              </div>
            </div>
          </section>
        );
      case "settings":
        return (
          <section className="inst-settings">
            <div className="inst-settings-group">
              <div className="inst-settings-title">实例信息</div>
              <div className="detail-rows">
                <div className="detail-row">
                  <span>版本</span>
                  <span>{currentId || "—"}</span>
                </div>
                <div className="detail-row">
                  <span>加载器</span>
                  <span>{current?.loader ?? "—"}</span>
                </div>
                <div className="detail-row">
                  <span>实例目录</span>
                  <span className="inst-path" title={overview?.path}>
                    {overview?.path ?? "—"}
                  </span>
                </div>
              </div>
            </div>

            <div className="inst-settings-group">
              <div className="inst-settings-title">实例设置（覆盖全局）</div>
              <div className="detail-rows">
                <div className="detail-row">
                  <span>当前生效</span>
                  <span>
                    {effective
                      ? `内存 ${effective.memoryMb} MB · Java ${effective.javaPath || "自动选择"}`
                      : "读取中…"}
                  </span>
                </div>
              </div>
              <div className="inst-isolate-row">
                <div className="inst-isolate-text">
                  <strong>{overview?.isolated === false ? "旧版共享目录" : "资源目录"}</strong>
                  <span>
                    {overview?.isolated === false
                      ? "检测到旧版 turf.json 的 isolated:false：存档、mod 与配置继续使用全局游戏目录，原版库与资源文件仍共享。"
                      : `所有实例的 mod、资源包、光影、存档与配置固定存放在 versions/${currentId}；原版库与资源文件共享。`}
                  </span>
                </div>
                <span className="badge">{overview?.isolated === false ? "旧版兼容" : "独立"}</span>
              </div>
              <button
                type="button"
                className="btn outline"
                onClick={() => onNavigate("settings")}
              >
                全局默认在「设置」
              </button>
              <div className="inst-override">
                <label>
                  <span>内存上限（MB，留空沿用全局）</span>
                  <input
                    className="input"
                    inputMode="numeric"
                    value={overrideForm.memoryMb}
                    onChange={(event) =>
                      setOverrideForm((form) => ({ ...form, memoryMb: event.target.value }))
                    }
                    placeholder="例如 8192"
                  />
                </label>
                <label>
                  <span>Java 路径（留空沿用全局）</span>
                  <input
                    className="input"
                    value={overrideForm.javaPath}
                    onChange={(event) =>
                      setOverrideForm((form) => ({ ...form, javaPath: event.target.value }))
                    }
                    placeholder="C:\\Program Files\\Java\\...\\java.exe"
                  />
                </label>
                <label>
                  <span>额外 JVM 参数（留空沿用全局）</span>
                  <input
                    className="input"
                    value={overrideForm.javaArgs}
                    onChange={(event) =>
                      setOverrideForm((form) => ({ ...form, javaArgs: event.target.value }))
                    }
                    placeholder="-Dfoo=bar"
                  />
                </label>
                <button
                  type="button"
                  className="btn outline"
                  onClick={() => {
                    const memory = overrideForm.memoryMb.trim();
                    const parsed = memory ? Number(memory) : null;
                    if (parsed !== null && (!Number.isFinite(parsed) || parsed < 512)) {
                      onToast("内存上限至少 512 MB");
                      return;
                    }
                    downloadApi
                      .setInstanceSettings(currentId, {
                        memoryMb: parsed,
                        javaPath: overrideForm.javaPath.trim(),
                        javaArgs: overrideForm.javaArgs.trim(),
                      })
                      .then(() => {
                        onToast("实例设置已保存，下次启动生效");
                        void downloadApi
                          .effectiveSettings(currentId)
                          .then((resolved) => setEffective(resolved))
                          .catch(() => undefined);
                      })
                      .catch((error) => onToast(errorText(error)));
                  }}
                >
                  保存实例设置
                </button>
              </div>
            </div>

            <p className="setting-note">
              全局内存与 Java 在「设置」中统一配置；账户在「账户管理」里切换；资源启用状态直接写入文件扩展名。
            </p>
            <div className="detail-actions">
              <button
                type="button"
                className="btn outline"
                disabled={!overview}
                onClick={() => overview && open(overview.path)}
              >
                <FolderOpen size={14} />
                打开目录
              </button>
              <button
                type="button"
                className="btn danger"
                disabled={!currentId}
                onClick={removeInstance}
              >
                <Trash2 size={14} />
                删除实例
              </button>
            </div>
          </section>
        );
      default:
        // 概览
        return (
          <div className="inst-overview">
            <section className="inst-block">
              <h2 className="inst-block-title">
                <Info size={15} />
                基本信息
              </h2>
              <div className="inst-facts">
                <div className="inst-fact">
                  <span>游戏版本</span>
                  <strong>{current?.gameVersion || currentId || "—"}</strong>
                </div>
                <div className="inst-fact">
                  <span>加载器</span>
                  <strong>{current?.loader ?? "原版"}</strong>
                </div>
                <div className="inst-fact">
                  <span>实例大小</span>
                  <strong>{overview ? formatBytes(overview.size) : "—"}</strong>
                </div>
                <div className="inst-fact">
                  <span>最近修改</span>
                  <strong>{overview ? dateOf(overview.modified) : "—"}</strong>
                </div>
                <div className="inst-fact">
                  <span>客户端文件</span>
                  <strong>{overview?.hasJar ? "已存在" : "缺失"}</strong>
                </div>
                {runningIds.has(currentId) && (
                  <div className="inst-fact">
                    <span>运行状态</span>
                    <strong className="inst-running-text">运行中</strong>
                  </div>
                )}
              </div>
            </section>

            <section className="inst-block">
              <h2 className="inst-block-title">
                <Zap size={15} />
                快速操作
              </h2>
              <div className="inst-quick">
                <button
                  type="button"
                  className="btn primary"
                  disabled={launching}
                  onClick={launch}
                >
                  <ActionIcon active={launching} busy={LoaderCircle} idle={Play} />
                  {runningIds.has(currentId) ? "运行中" : "启动游戏"}
                </button>
                <button
                  type="button"
                  className="btn outline"
                  disabled={runningIds.has(currentId)}
                  title={runningIds.has(currentId) ? "请先结束游戏再重命名" : undefined}
                  onClick={() => current && openNameDialog("rename", current)}
                >
                  <Pencil size={14} />
                  重命名
                </button>
                <button
                  type="button"
                  className="btn outline"
                  disabled={runningIds.has(currentId)}
                  title={runningIds.has(currentId) ? "请先结束游戏再复制实例" : undefined}
                  onClick={() => current && openNameDialog("duplicate", current)}
                >
                  <Copy size={14} />
                  复制实例
                </button>
                <button
                  type="button"
                  className="btn outline"
                  disabled={runningIds.has(currentId)}
                  title={runningIds.has(currentId) ? "请先结束游戏再导出备份" : undefined}
                  onClick={() => current && void exportEntry(current)}
                >
                  <Archive size={14} />
                  导出备份
                </button>
                <button type="button" className="btn outline" onClick={() => goTab("settings")}>
                  <Settings2 size={14} />
                  实例设置
                </button>
                <button
                  type="button"
                  className="btn outline"
                  disabled={!currentId || checking}
                  onClick={() => void checkIntegrity()}
                >
                  <ActionIcon active={checking} busy={LoaderCircle} idle={RefreshCw} />
                  检查资源完整性
                </button>
                <button
                  type="button"
                  className="btn outline"
                  disabled={!overview}
                  onClick={() => overview && open(overview.path)}
                >
                  <FolderOpen size={14} />
                  打开游戏目录
                </button>
                <button
                  type="button"
                  className="btn danger"
                  disabled={!currentId || runningIds.has(currentId)}
                  title={runningIds.has(currentId) ? "请先结束游戏再删除实例" : undefined}
                  onClick={() => void removeInstance()}
                >
                  <Trash2 size={14} />
                  删除实例
                </button>
              </div>
            </section>

            <section className="inst-block">
              <h2 className="inst-block-title">
                <Layers size={15} />
                资源概况
              </h2>
              <div className="inst-facts">
                <button type="button" className="inst-fact clickable" onClick={() => goTab("mods")}>
                  <span>
                    本地 Mod{hiddenMods > 0 ? `（已隐藏 ${hiddenMods} 个不兼容）` : ""}
                  </span>
                  <strong>
                    {enabledMods} / {supportedMods.length} 启用
                  </strong>
                </button>
                <button
                  type="button"
                  className="inst-fact clickable"
                  onClick={() => goTab("resourcepacks")}
                >
                  <span>资源包</span>
                  <strong>{supportedResourcepacks.length}</strong>
                </button>
                <button
                  type="button"
                  className="inst-fact clickable"
                  onClick={() => goTab("shaders")}
                >
                  <span>光影</span>
                  <strong>{supportedShaders.length}</strong>
                </button>
                <button
                  type="button"
                  className="inst-fact clickable"
                  onClick={() => goTab("datapacks")}
                >
                  <span>数据包</span>
                  <strong>{supportedDatapacks.length}</strong>
                </button>
                <button
                  type="button"
                  className="inst-fact clickable"
                  onClick={() => goTab("worlds")}
                >
                  <span>存档</span>
                  <strong>{resources.worlds.length}</strong>
                </button>
              </div>
            </section>

            <section className="inst-block">
              <h2 className="inst-block-title">
                <FolderOpen size={15} />
                目录
              </h2>
              <div className="inst-facts">
                <div className="inst-fact wide">
                  <span>游戏目录</span>
                  <strong title={gameDir}>{gameDir || "—"}</strong>
                </div>
                <div className="inst-fact wide">
                  <span>实例目录</span>
                  <strong title={overview?.path}>{overview?.path ?? "—"}</strong>
                </div>
              </div>
            </section>
          </div>
        );
    }
  };

  const supportedMods = resources.mods.filter((file) => file.compatible);
  const hiddenMods = resources.mods.length - supportedMods.length;
  const enabledMods = supportedMods.filter((file) => file.enabled).length;
  const supportedResourcepacks = resources.resourcepacks.filter((file) => file.compatible);
  const supportedShaders = resources.shaders.filter((file) => file.compatible);
  const supportedDatapacks = resources.datapacks.filter((file) => file.compatible);

  const TAB_GROUPS: { title: string; ids: Tab[] }[] = [
    { title: "实例", ids: ["overview", "settings"] },
    { title: "资源", ids: ["mods", "resourcepacks", "shaders", "datapacks", "worlds"] },
    { title: "其他", ids: ["gameconfig", "logs"] },
  ];

  const tabMeta = (id: Tab) => TABS.find((entry) => entry.id === id) ?? TABS[0];

  const openMenuAt = (
    x: number,
    y: number,
    entry: InstalledVersion,
    trigger: HTMLElement | null
  ) => {
    menuTriggerRef.current = trigger;
    setMenu({ x, y, entry });
  };

  const openMenu = (event: ReactMouseEvent<HTMLElement>, entry: InstalledVersion) => {
    event.preventDefault();
    const trigger = event.currentTarget.querySelector<HTMLElement>(
      ".inst-tile-more, .inst-row-more, .inst-tile-open, .inst-row-open"
    );
    openMenuAt(event.clientX, event.clientY, entry, trigger);
  };

  const openMenuFromButton = (
    event: ReactMouseEvent<HTMLElement>,
    entry: InstalledVersion
  ) => {
    event.stopPropagation();
    const rect = event.currentTarget.getBoundingClientRect();
    openMenuAt(rect.right - 188, rect.bottom + 6, entry, event.currentTarget);
  };

  const closeMenu = (restoreFocus = true) => {
    const trigger = menuTriggerRef.current;
    setMenu(null);
    if (restoreFocus && trigger?.isConnected) trigger.focus();
  };

  // 菜单项动作前先把焦点交还触发按钮：随后打开的弹窗会记录它作为关闭后的回焦目标。
  const runMenuAction = (action: () => void) => {
    const trigger = menuTriggerRef.current;
    if (trigger?.isConnected) trigger.focus();
    setMenu(null);
    action();
  };

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
      return;
    }
    if (event.key === "Tab") {
      const trigger = menuTriggerRef.current;
      if (trigger?.isConnected) trigger.focus();
      setMenu(null);
      return;
    }
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")
    );
    if (!items.length) return;
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    let next = index;
    if (event.key === "ArrowDown") next = index < 0 ? 0 : (index + 1) % items.length;
    else if (event.key === "ArrowUp") next = index <= 0 ? items.length - 1 : index - 1;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = items.length - 1;
    else return;
    event.preventDefault();
    items[next]?.focus();
  };

  const importDialog = packForm
    ? (() => {
        const preview = packForm.preview;
        const steps =
          preview.format === "curseforge"
            ? IMPORT_STEPS
            : IMPORT_STEPS.filter((step) => step.id !== "resolve");
        const activeStep = importProgress ? STEP_OF_PHASE[importProgress.phase] ?? "" : "";
        const activeIndex = steps.findIndex((step) => step.id === activeStep);
        const percent = importPercent(importProgress);
        const name = packForm.name.trim();
        const canStart = !packForm.busy && preview.importable;
        const eta =
          importProgress && importProgress.speed > 0 && importProgress.totalBytes > 0
            ? formatEta(
                Math.max(0, importProgress.totalBytes - importProgress.doneBytes),
                importProgress.speed
              )
            : "";

        return (
          <Modal
            open
            title="导入整合包"
            onClose={() => setPackForm(null)}
            width={600}
            closable={!packForm.busy}
          >
            <div className="import-panel">
              <div className="import-summary">
                <div className="import-summary-head">
                  <span className={`import-format ${preview.format}`}>
                    {FORMAT_LABEL[preview.format] ?? preview.format}
                  </span>
                  <strong className="import-title">{preview.name}</strong>
                </div>
                <div className="import-sub">
                  版本 {preview.version || "未声明"} · 游戏 {preview.gameVersion || "未声明"} ·
                  加载器 {preview.loader || "原版"}
                </div>
                <div className="import-facts">
                  <span>
                    <strong>{preview.files}</strong> 个清单文件
                  </span>
                  <span>
                    <strong>{preview.overrides}</strong> 个覆盖文件
                  </span>
                </div>
              </div>

              {!packForm.busy && !packForm.finished && (
                <div className="import-form">
                  <p className="import-hint">
                    将按整合包要求自动安装
                    {preview.gameVersion ? ` 游戏 ${preview.gameVersion}` : "对应游戏版本"}
                    {preview.loader ? ` 与 ${preview.loader}` : ""}
                    （已安装时直接复用），实例名 {name || "整合包"}。
                  </p>
                </div>
              )}

              {(packForm.busy || packForm.finished || !!packForm.error) && (
                <div className="import-steps">
                  {steps.map((step, index) => {
                    const state = packForm.finished
                      ? "done"
                      : packForm.error
                        ? index < activeIndex
                          ? "done"
                          : index === activeIndex
                            ? "failed"
                            : "idle"
                        : activeIndex < 0
                          ? "idle"
                          : index < activeIndex
                            ? "done"
                            : index === activeIndex
                              ? "active"
                              : "idle";
                    return (
                      <div className={`import-step ${state}`} key={step.id}>
                        <span className="import-step-mark">
                          {state === "done" ? <Check size={11} strokeWidth={2.6} /> : null}
                          {state === "active" ? (
                            <LoaderCircle size={11} className="import-spin" />
                          ) : null}
                          {state === "failed" ? "!" : null}
                          {state === "idle" ? index + 1 : null}
                        </span>
                        <div className="import-step-text">
                          <strong>{step.label}</strong>
                          <span>{step.hint}</span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {packForm.busy && (
                <div className="import-progress">
                  <div className="import-track">
                    <span style={{ width: `${percent}%` }} />
                  </div>
                  <div className="import-meta">
                    <strong>{Math.round(percent)}%</strong>
                    <span>
                      {importProgress
                        ? `${importProgress.doneFiles}/${importProgress.totalFiles} 个文件`
                        : "等待后端…"}
                    </span>
                    {importProgress && importProgress.totalBytes > 0 && (
                      <span>
                        {formatBytes(importProgress.doneBytes)} /{" "}
                        {formatBytes(importProgress.totalBytes)}
                      </span>
                    )}
                    {importProgress && importProgress.speed > 0 && (
                      <span>{formatSpeed(importProgress.speed)}</span>
                    )}
                    {eta && <span>剩余 {eta}</span>}
                  </div>
                  {importProgress?.message && (
                    <div className="import-current">{importProgress.message}</div>
                  )}
                </div>
              )}

              {packForm.finished && (
                <div className="import-done">
                  <span className="import-done-mark">
                    <Check size={13} strokeWidth={2.6} />
                  </span>
                  <span>导入完成，正在打开实例详情</span>
                </div>
              )}

              {packForm.error && (
                <div className="import-error">
                  <Info size={14} />
                  <span>{packForm.error}</span>
                </div>
              )}

              {!packForm.busy && !packForm.finished && (
                <>
                  {!preview.importable && (
                    <div className="import-hint">
                      {preview.requiresApiKey
                        ? "CurseForge 整合包将通过 MCIM 公共镜像导入。"
                        : "该格式只能识别，暂不支持导入。"}
                    </div>
                  )}
                </>
              )}

              <div className="import-actions">
                {packForm.finished ? (
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() => setPackForm(null)}
                  >
                    完成
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className="btn plain"
                      onClick={packForm.busy ? cancelImport : () => setPackForm(null)}
                    >
                      {packForm.busy ? "取消导入" : "关闭"}
                    </button>
                    <button
                      type="button"
                      className="btn primary"
                      disabled={!canStart}
                      onClick={runImport}
                    >
                      <ActionIcon
                        active={packForm.busy}
                        busy={LoaderCircle}
                        idle={PackagePlus}
                        done={Check}
                      />
                      {packForm.busy ? "正在导入" : "开始导入"}
                    </button>
                  </>
                )}
              </div>
            </div>
          </Modal>
        );
      })()
    : null;

  const nameDialogElement = nameDialog ? (
    <Modal
      open
      title={nameDialog.mode === "rename" ? "重命名实例" : "复制实例"}
      onClose={closeNameDialog}
      width={460}
      closable={!nameBusy}
    >
      <div className="inst-name-dialog">
        <p className="inst-name-hint">
          {nameDialog.mode === "rename"
            ? `把 ${nameDialog.entry.id} 改成新的名字；版本档案、客户端 jar 与继承它的实例会一起更新。`
            : `复制 ${nameDialog.entry.id} 的全部文件（含 mod、存档与配置）为新实例。`}
        </p>
        <input
          className="input"
          value={nameValue}
          autoFocus
          aria-label="实例名"
          placeholder="输入实例名"
          disabled={nameBusy}
          onChange={(event) => {
            setNameValue(event.target.value);
            if (nameError) setNameError("");
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              void submitNameDialog();
            }
          }}
        />
        {nameError && <p className="inst-name-error">{nameError}</p>}
        <div className="inst-name-actions">
          <button
            type="button"
            className="btn outline"
            disabled={nameBusy}
            onClick={closeNameDialog}
          >
            取消
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={nameBusy || !nameValue.trim()}
            onClick={() => void submitNameDialog()}
          >
            {nameBusy
              ? nameDialog.mode === "rename"
                ? "正在重命名…"
                : "正在复制…"
              : nameDialog.mode === "rename"
                ? "保存"
                : "开始复制"}
          </button>
        </div>
      </div>
    </Modal>
  ) : null;

  const menuElement = menu
    ? createPortal(
        (() => {
          const entry = menu.entry;
          const menuRunning = runningIds.has(entry.id);
          const menuHome = isHomeEntry(entry);
          return (
            <div
              ref={menuRef}
              className="inst-menu"
              role="menu"
              aria-label={`${entry.id} 操作`}
              onPointerDown={(event) => event.stopPropagation()}
              onKeyDown={handleMenuKeyDown}
            >
              <button
                type="button"
                role="menuitem"
                disabled={launching && !menuRunning}
                title={launching && !menuRunning ? "正在启动其他实例，请稍候" : undefined}
                onClick={() => runMenuAction(() => launchEntry(entry))}
              >
                <Play size={15} />
                {menuRunning ? "查看运行状态" : "启动游戏"}
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => runMenuAction(() => makeHome(entry))}
              >
                <House size={15} />
                设为首页实例
                {menuHome && <Check size={14} className="inst-menu-check" aria-hidden="true" />}
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => runMenuAction(() => openInstanceDir(entry))}
              >
                <FolderOpen size={15} />
                打开实例目录
              </button>
              <span className="inst-menu-sep" role="separator" />
              <button
                type="button"
                role="menuitem"
                onClick={() => runMenuAction(() => openInstanceTab(entry, "settings"))}
              >
                <Settings2 size={15} />
                实例设置
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => runMenuAction(() => openInstanceTab(entry, "logs"))}
              >
                <FileText size={15} />
                查看运行日志
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => runMenuAction(() => void copyEntryName(entry))}
              >
                {copiedId === entry.id ? <Check size={15} /> : <ClipboardCopy size={15} />}
                {copiedId === entry.id ? "已复制实例名称" : "复制实例名称"}
              </button>
              <span className="inst-menu-sep" role="separator" />
              <button
                type="button"
                role="menuitem"
                disabled={menuRunning}
                title={menuRunning ? "请先结束游戏再重命名" : undefined}
                onClick={() => runMenuAction(() => openNameDialog("rename", entry))}
              >
                <Pencil size={15} />
                重命名
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={menuRunning}
                title={menuRunning ? "请先结束游戏再复制实例" : undefined}
                onClick={() => runMenuAction(() => openNameDialog("duplicate", entry))}
              >
                <Copy size={15} />
                复制实例
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={menuRunning}
                title={menuRunning ? "请先结束游戏再导出备份" : undefined}
                onClick={() => runMenuAction(() => void exportEntry(entry))}
              >
                <Archive size={15} />
                导出备份
              </button>
              <span className="inst-menu-sep" role="separator" />
              <button
                type="button"
                role="menuitem"
                className="danger"
                disabled={menuRunning}
                title={menuRunning ? "请先结束游戏再删除实例" : undefined}
                onClick={() =>
                  runMenuAction(() => {
                    if (view === "detail") void removeInstance();
                    else void removeEntry(entry);
                  })
                }
              >
                <Trash2 size={15} />
                删除实例
              </button>
            </div>
          );
        })(),
        document.body
      )
    : null;

  const javaDialogElement = (
    <LaunchJavaDialog
      issue={javaIssue}
      onClose={() => setJavaIssue(null)}
      onRepaired={handleJavaRepaired}
    />
  );

  const secondaryFailureActions = failure
    ? failure.diagnosis.actions.filter(
        (item): item is Exclude<FailureAction, "retry" | "logs"> =>
          item !== "retry" && item !== "logs"
      )
    : [];

  const failureDialog = (
    <Modal
      open={failure !== null}
      title="启动失败"
      onClose={() => setFailure(null)}
      width={620}
      className="launch-failure-modal"
    >
      {failure && (
        <>
          <div className="launch-failure-head" data-modal-item>
            <span className="launch-failure-icon" aria-hidden="true">
              <TriangleAlert size={18} />
            </span>
            <div>
              <span className="launch-failure-instance">{failure.name}</span>
              <strong>{failure.diagnosis.category}</strong>
            </div>
            <span className="launch-failure-copy">已保留原始错误信息</span>
          </div>
          <div className="launch-failure-diag" data-modal-item>
            <p>{failure.diagnosis.summary}</p>
            <p className="launch-failure-suggestion">{failure.diagnosis.suggestion}</p>
          </div>
          <div className="launch-failure-raw" data-modal-item>
            <span className="launch-failure-label">原始错误</span>
            <pre>{failure.message}</pre>
          </div>
          <details className="launch-failure-details" data-modal-item>
            <summary>
              <span>启动日志</span>
              <span className="launch-failure-log-count num">
                {failure.log.length ? `最后 ${failure.log.length} 行` : "暂无日志"}
              </span>
            </summary>
            <div className="launch-failure-log" role="log" aria-label="启动日志">
              {failure.log.length ? (
                failure.log.map((line, index) => (
                  <div className="launch-failure-line" key={`${index}-${line}`}>
                    {line}
                  </div>
                ))
              ) : (
                <div className="launch-failure-line is-dim">没有可用的启动日志</div>
              )}
            </div>
          </details>
          <div className="launch-failure-actions" data-modal-item>
            <button
              type="button"
              className="btn plain launch-failure-copy-btn"
              onClick={() => void copyFailureLog()}
            >
              <Copy size={14} />
              复制日志
            </button>
            <div className="launch-failure-action-group">
              {secondaryFailureActions.map((action) => (
                <button
                  key={action}
                  type="button"
                  className="btn outline"
                  onClick={() => handleFailureAction(action)}
                >
                  {FAILURE_ACTION_LABEL[action]}
                </button>
              ))}
              <button
                type="button"
                className="btn outline"
                onClick={() => handleFailureAction("logs")}
              >
                查看日志
              </button>
              {failure.diagnosis.actions.includes("retry") ? (
                <button
                  type="button"
                  className="btn primary"
                  data-autofocus
                  onClick={() => handleFailureAction("retry")}
                >
                  <RefreshCw size={14} />
                  重试启动
                </button>
              ) : (
                <button
                  type="button"
                  className="btn primary"
                  data-autofocus
                  onClick={() => setFailure(null)}
                >
                  关闭
                </button>
              )}
            </div>
          </div>
        </>
      )}
    </Modal>
  );

  const launchDialog = (
    <LaunchProgressDialog
      open={launching}
      steps={[
        "Java 环境",
        "验证账户",
        "检查文件完整性",
        "补全文件",
        "准备环境",
        "解压原生库",
        "构建启动参数",
        "启动游戏",
      ]}
      activeStep={launchStep}
      status={stage?.label || "正在启动…"}
      percent={stage?.progress ?? 0}
      onCancel={cancelLaunch}
      cancellable={!launchCommitted}
    />
  );

  if (view === "detail" && currentId) {
    const detailRunning = runningIds.has(currentId);
    const detailLaunching = launching && launchTarget?.versionId === currentId;
    const detailLoader = current ? loaderText(current) : "原版";
    const detailGameVersion = current?.gameVersion?.trim() || "—";
    const detailDate = dateOf(overview?.modified || current?.modified || 0);
    return (
      <div className="page inst-detail-page" ref={rootRef}>
        <header className="inst-detail-head">
          <div className="inst-detail-leading">
            <button
              type="button"
              className="icon-btn inst-round inst-back"
              title="返回实例列表"
              aria-label="返回实例列表"
              onClick={backToList}
            >
              <ArrowLeft size={17} />
            </button>
            <span className="inst-detail-icon">
              <InstanceIcon
                size={48}
                version={currentId}
                iconUrl={overview?.iconUrl ?? current?.iconUrl}
                loader={overview?.loader ?? current?.loader}
              />
            </span>
            <div className="inst-detail-title">
              <div className="inst-detail-name-row">
                <h1 title={currentId}>{currentId}</h1>
                {homeId === currentId && (
                  <span className="badge inst-home">
                    <House size={11} strokeWidth={2} />
                    首页
                  </span>
                )}
                {detailRunning && (
                  <span className="badge inst-running">
                    <span className="inst-running-dot" aria-hidden="true" />
                    运行中
                  </span>
                )}
                {current && !current.hasJar && <span className="badge warn">缺客户端</span>}
              </div>
              <p
                className="inst-detail-sub"
                title={`Minecraft ${detailGameVersion} · ${detailLoader} · ${detailDate}`}
              >
                <span>Minecraft {detailGameVersion}</span>
                <span className="inst-detail-dot" aria-hidden="true">·</span>
                <span className="inst-detail-loader">{detailLoader}</span>
                <span className="inst-detail-dot" aria-hidden="true">·</span>
                <span className="num">{detailDate}</span>
              </p>
            </div>
          </div>
          <div className="inst-detail-actions">
            <button
              type="button"
              className="icon-btn inst-round"
              title="刷新实例信息"
              aria-label="刷新实例信息"
              disabled={loading}
              aria-busy={loading || undefined}
              onClick={refreshAll}
            >
              <ActionIcon active={loading} busy={LoaderCircle} idle={RefreshCw} />
            </button>
            <button
              type="button"
              className="btn primary inst-launch"
              disabled={!detailRunning && launching}
              title={detailRunning ? "游戏正在运行，点击查看运行状态" : undefined}
              aria-label={detailRunning ? `查看 ${currentId} 的运行状态` : `启动 ${currentId}`}
              aria-busy={detailLaunching || undefined}
              onClick={launch}
            >
              {detailRunning ? (
                <Play size={15} fill="currentColor" />
              ) : (
                <ActionIcon active={detailLaunching} busy={LoaderCircle} idle={Play} />
              )}
              {detailRunning ? "运行中" : detailLaunching ? "正在启动" : "启动游戏"}
            </button>
            <button
              type="button"
              className="icon-btn inst-round"
              title="打开实例目录"
              aria-label="打开实例目录"
              disabled={!overview}
              onClick={() => current && openInstanceDir(current, overview?.path)}
            >
              <FolderOpen size={16} />
            </button>
            <button
              type="button"
              className={`icon-btn inst-round${menu?.entry.id === currentId ? " is-open" : ""}`}
              title="更多操作"
              aria-label="更多操作"
              aria-haspopup="menu"
              aria-expanded={menu?.entry.id === currentId}
              onClick={(event) => current && openMenuFromButton(event, current)}
            >
              <Ellipsis size={16} />
            </button>
          </div>
        </header>

        <div className="inst-detail-body">
          <nav className="inst-vtabs" aria-label="实例分区" ref={vtabsRef}>
            <span className="inst-vtab-indicator" aria-hidden="true" />
            {TAB_GROUPS.map((group) => (
              <div className="inst-vgroup" key={group.title}>
                <span className="inst-vgroup-title">{group.title}</span>
                {group.ids.map((id) => {
                  const meta = tabMeta(id);
                  return (
                    <button
                      key={id}
                      type="button"
                      className={`inst-vtab${tab === id ? " on" : ""}`}
                      aria-current={tab === id ? "page" : undefined}
                      onClick={() => goTab(id)}
                    >
                      <meta.Icon size={14} />
                      <span>{meta.label}</span>
                    </button>
                  );
                })}
              </div>
            ))}
          </nav>

          <div className="inst-vcontent">{tabBody()}</div>
        </div>

        {menuElement}
        {nameDialogElement}
        {javaDialogElement}
        {failureDialog}
        {importDialog}
        {confirmDialog}
        {launchDialog}
      </div>
    );
  }

  return (
    <div className="page" ref={rootRef}>
      <header className="page-head">
        <div>
          <BackLink onBack={onBack} />
          <h1 className="page-title">实例管理</h1>
          {installed.length > 0 && <p className="page-sub">{installed.length} 个本地实例</p>}
        </div>
        <div className="head-actions">
          {installed.length > 0 && (
            <button type="button" className="btn outline" onClick={() => void pickModpack()}>
              <PackagePlus size={15} />
              导入整合包
            </button>
          )}
          <button
            type="button"
            className="btn outline inst-refresh"
            title="重新扫描本地实例"
            onClick={refreshAll}
            disabled={loading}
            aria-busy={loading || undefined}
          >
            <ActionIcon active={loading} busy={LoaderCircle} idle={RefreshCw} />
            刷新
          </button>
        </div>
      </header>

      {installed.length > 0 && (
        <div className="inst-toolbar">
          <SearchField placeholder="搜索实例、版本或加载器" value={query} onChange={setQuery} />
          <Select
            value={activeLoader}
            options={[
              { value: "all", label: "全部加载器", hint: String(installed.length) },
              ...Array.from(loaderCounts, ([label, count]) => ({ value: label, label, hint: String(count) })),
            ]}
            onChange={setLoaderFilter}
            ariaLabel="按加载器筛选实例"
            triggerClassName="inst-loader-select"
          />
          <div className="inst-toolbar-end">
            <Select
              value={sortBy}
              options={Object.entries(SORT_LABEL).map(([value, label]) => ({ value, label }))}
              onChange={(value) => setSortBy(value as SortBy)}
              ariaLabel="实例排序"
              triggerClassName="inst-sort-select"
            />
            <div className="inst-view-switch" role="group" aria-label="实例视图">
              <button
                type="button"
                className={viewMode === "grid" ? "on" : ""}
                title="网格视图"
                aria-label="网格视图"
                aria-pressed={viewMode === "grid"}
                onClick={() => setViewMode("grid")}
              >
                <LayoutGrid size={15} />
              </button>
              <button
                type="button"
                className={viewMode === "list" ? "on" : ""}
                title="列表视图"
                aria-label="列表视图"
                aria-pressed={viewMode === "list"}
                onClick={() => setViewMode("list")}
              >
                <List size={15} />
              </button>
            </div>
          </div>
        </div>
      )}

      {loadError && installed.length > 0 && (
        <div className="inst-alert" role="alert">
          <TriangleAlert size={15} aria-hidden="true" />
          <span className="inst-alert-text">
            刷新实例列表失败：{loadError}。当前显示上次扫描结果。
          </span>
          <button
            type="button"
            className="btn plain inst-alert-retry"
            onClick={() => void refresh()}
            disabled={loading}
          >
            重试
          </button>
        </div>
      )}
      {loading && installed.length === 0 && (
        <LoadingState label="正在扫描本地版本" hint="读取本地 versions 目录" />
      )}
      {!loading && loadError && installed.length === 0 && (
        <div className="inst-empty inst-error">
          <ErrorState
            message={`读取本地实例失败：${loadError}`}
            onRetry={() => void refresh()}
            retryLabel="重新扫描"
          />
        </div>
      )}

      {viewMode === "grid" ? (
        <div className="inst-grid">
          {filtered.map((entry) => {
            const isRunning = runningIds.has(entry.id);
            const isVanilla =
              entry.loader === "原版" || entry.loader.toLowerCase() === "vanilla";
            const isHome = isHomeEntry(entry);
            const isLaunchThis = launching && launchTarget?.versionId === entry.id;
            const menuOpen = menu?.entry.id === entry.id;
            return (
              <article
                className={`inst-tile${isRunning ? " is-running" : ""}${isHome ? " is-home" : ""}${menuOpen ? " is-menu-open" : ""}`}
                key={entry.id}
                onContextMenu={(event) => openMenu(event, entry)}
              >
                <button
                  type="button"
                  className="inst-tile-open"
                  title={`打开 ${entry.id} 的详情`}
                  onClick={() => openEntry(entry)}
                >
                  <span className="inst-tile-icon">
                    <InstanceIcon
                      size={48}
                      version={entry.id}
                      iconUrl={entry.iconUrl}
                      loader={entry.loader}
                    />
                  </span>
                  <span className="inst-tile-heading">
                    <span className="inst-tile-name" title={entry.id}>
                      {entry.id}
                    </span>
                    <span className="inst-tile-version">Minecraft {entry.gameVersion || "—"}</span>
                  </span>
                  <ChevronRight size={16} className="inst-tile-go" aria-hidden="true" />
                </button>
                <div className="inst-tile-tags">
                  <span
                    className={`inst-loader${isVanilla ? "" : " modded"}`}
                    title={loaderText(entry)}
                  >
                    {loaderText(entry)}
                  </span>
                  {isHome && (
                    <span className="badge inst-home">
                      <House size={11} strokeWidth={2} aria-hidden="true" />
                      首页
                    </span>
                  )}
                  {isRunning && (
                    <span className="badge inst-running">
                      <span className="inst-running-dot" aria-hidden="true" />
                      运行中
                    </span>
                  )}
                  {!entry.hasJar && <span className="badge warn">缺客户端</span>}
                </div>
                <div className="inst-tile-util">
                  <span className="inst-tile-date num">
                    {isRunning ? "游戏运行中" : shortDate(entry.modified) || "本地已安装"}
                  </span>
                </div>
                <div className="inst-tile-foot">
                  <button
                    type="button"
                    className="inst-tile-launch"
                    disabled={!isRunning && launching}
                    title={
                      isRunning
                        ? "查看运行状态"
                        : launching && !isLaunchThis
                          ? "正在启动其他实例，请稍候"
                          : `启动 ${entry.id}`
                    }
                    aria-label={isRunning ? `查看 ${entry.id} 的运行状态` : `启动 ${entry.id}`}
                    aria-busy={isLaunchThis || undefined}
                    onClick={() => launchEntry(entry)}
                  >
                    {isRunning ? (
                      <Play size={13} fill="currentColor" />
                    ) : isLaunchThis ? (
                      <LoaderCircle size={14} className="spin" />
                    ) : (
                      <Play size={14} />
                    )}
                    <span>{isRunning ? "运行中" : isLaunchThis ? "正在启动" : "启动游戏"}</span>
                  </button>
                  <button
                    type="button"
                    className="inst-tile-more"
                    title="更多操作"
                    aria-label={`${entry.id} 更多操作`}
                    aria-haspopup="menu"
                    aria-expanded={menuOpen}
                    onClick={(event) => openMenuFromButton(event, entry)}
                  >
                    <Ellipsis size={17} />
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      ) : (
        <div className="inst-rows">
          {filtered.map((entry) => {
            const isRunning = runningIds.has(entry.id);
            const isHome = isHomeEntry(entry);
            const isLaunchThis = launching && launchTarget?.versionId === entry.id;
            const menuOpen = menu?.entry.id === entry.id;
            const subline = `Minecraft ${entry.gameVersion || "—"} · ${loaderText(entry)} · ${
              shortDate(entry.modified) || "本地已安装"
            }`;
            return (
              <article
                className={`inst-row${isRunning ? " is-running" : ""}${isHome ? " is-home" : ""}${menuOpen ? " is-menu-open" : ""}`}
                key={entry.id}
                onContextMenu={(event) => openMenu(event, entry)}
              >
                <button
                  type="button"
                  className="inst-row-open"
                  title={`打开 ${entry.id} 的详情`}
                  onClick={() => openEntry(entry)}
                >
                  <span className="inst-row-icon">
                    <InstanceIcon
                      size={40}
                      version={entry.id}
                      iconUrl={entry.iconUrl}
                      loader={entry.loader}
                    />
                  </span>
                  <span className="inst-row-main">
                    <span className="inst-row-title">
                      <strong title={entry.id}>{entry.id}</strong>
                      {isHome && (
                        <span className="badge inst-home">
                          <House size={11} strokeWidth={2} aria-hidden="true" />
                          首页
                        </span>
                      )}
                      {isRunning && (
                        <span className="badge inst-running">
                          <span className="inst-running-dot" aria-hidden="true" />
                          运行中
                        </span>
                      )}
                      {!entry.hasJar && <span className="badge warn">缺客户端</span>}
                    </span>
                    <span className="inst-row-sub" title={subline}>
                      <span>Minecraft {entry.gameVersion || "—"}</span>
                      <span className="inst-detail-dot" aria-hidden="true">
                        ·
                      </span>
                      <span>{loaderText(entry)}</span>
                      <span className="inst-detail-dot" aria-hidden="true">
                        ·
                      </span>
                      <span className="num">{shortDate(entry.modified) || "本地已安装"}</span>
                    </span>
                  </span>
                </button>
                <button
                  type="button"
                  className="inst-row-launch"
                  disabled={!isRunning && launching}
                  title={
                    isRunning
                      ? "查看运行状态"
                      : launching && !isLaunchThis
                        ? "正在启动其他实例，请稍候"
                        : `启动 ${entry.id}`
                  }
                  aria-label={isRunning ? `查看 ${entry.id} 的运行状态` : `启动 ${entry.id}`}
                  aria-busy={isLaunchThis || undefined}
                  onClick={() => launchEntry(entry)}
                >
                  {isRunning ? (
                    <Play size={13} fill="currentColor" />
                  ) : isLaunchThis ? (
                    <LoaderCircle size={14} className="spin" />
                  ) : (
                    <Play size={14} />
                  )}
                  <span>{isRunning ? "运行中" : isLaunchThis ? "正在启动" : "启动游戏"}</span>
                </button>
                <button
                  type="button"
                  className="inst-row-more"
                  title="更多操作"
                  aria-label={`${entry.id} 更多操作`}
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  onClick={(event) => openMenuFromButton(event, entry)}
                >
                  <Ellipsis size={17} />
                </button>
              </article>
            );
          })}
        </div>
      )}

      {!loading && !(loadError && installed.length === 0) && filtered.length === 0 && (
        <div className="inst-empty">
          <EmptyState
            label={installed.length ? "没有匹配的实例" : "还没有本地版本"}
            hint={
              installed.length
                ? "换个关键词或筛选条件"
                : "到下载中心安装一个版本，或把 .mrpack / .zip 整合包拖进窗口"
            }
          />
          <div className="inst-empty-actions">
            {installed.length ? (
              <button
                type="button"
                className="btn outline"
                onClick={() => {
                  setQuery("");
                  setLoaderFilter("all");
                }}
              >
                清除筛选条件
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="btn primary"
                  onClick={() => onNavigate("download", "download/game")}
                >
                  <Download size={14} />
                  下载新版本
                </button>
                <button
                  type="button"
                  className="btn outline"
                  onClick={() => void pickModpack()}
                >
                  <PackagePlus size={14} />
                  导入整合包
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {menuElement}
      {nameDialogElement}
      {javaDialogElement}
      {failureDialog}

      {importDialog}
      {confirmDialog}

      {launchDialog}
    </div>
  );
}
