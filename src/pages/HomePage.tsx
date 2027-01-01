import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import gsap from "gsap";
import {
  Activity,
  Box,
  Check,
  ChevronDown,
  ChevronRight,
  Coffee,
  Copy,
  Download,
  FileText,
  FolderOpen,
  Info,
  LoaderCircle,
  Megaphone,
  Play,
  RefreshCw,
  Settings2,
  TriangleAlert,
  UserPlus,
  UserRound,
  type LucideIcon,
} from "lucide-react";
import { AnnouncementDialog } from "../components/AnnouncementDialog";
import { LaunchProgressDialog } from "../components/LaunchProgressDialog";
import { LaunchJavaDialog, type LaunchJavaIssue } from "../components/LaunchJavaDialog";
import { InstanceIcon } from "../components/InstanceIcon";
import { Modal } from "../components/Modal";
import { PixelAvatar } from "../components/PixelAvatar";
import { Select } from "../components/Select";
import { loaderLabel, type Account, type Loader, type RunningGame } from "../data";
import type { PageId } from "../types";
import {
  downloadApi,
  isDesktop,
  toLoader,
  watchGameStage,
  watchPreflight,
  type Announcement,
  type GameStage,
  type GameStatus,
  type InstalledVersion,
  type JavaEntry,
  type LaunchEnvironment,
  type LauncherSettings,
} from "../lib/download";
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

interface HomePageProps {
  onToast: (message: string) => void;
  onLaunched: (versionId: string, loader: Loader, status: GameStatus) => void;
  onNavigate: (page: PageId, hash?: string) => void;
  accounts: Account[];
  activeAccountId: string;
  onSelectAccount: (id: string) => void;
  accountsLoaded: boolean;
  running: RunningGame[];
}

interface Entry {
  id: string;
  loader: Loader;
  /// 后端原始加载器名（Forge / Fabric / 原版 等），展示时不丢失 NeoForge / Quilt 等细节。
  rawLoader: string;
  loaderVersion: string | null;
  gameVersion: string;
  date: string;
  iconUrl: string | null;
  hasJar: boolean;
}

interface FailureState {
  title: string;
  message: string;
  log: string[];
  versionId: string;
  diagnosis: LaunchDiagnosis;
}

const LAUNCH_STEPS = [
  "检查启动条件",
  "准备游戏文件",
  "解析版本",
  "检查 Java 环境",
  "拼装启动参数",
  "启动游戏进程",
  "确认进程就绪",
];

const STAGE_STEP: Record<string, number> = {
  resolve: 2,
  java: 3,
  arguments: 4,
  spawn: 5,
  ready: 6,
};

const FAILURE_ACTION_LABEL: Record<Exclude<FailureAction, "retry" | "logs">, string> = {
  java: "打开 Java 设置",
  account: "管理账户",
  download: "前往下载中心",
  "instance-settings": "调整实例设置",
};

const FAILURE_ACTION_ICON: Record<Exclude<FailureAction, "retry" | "logs">, LucideIcon> = {
  java: Coffee,
  account: UserRound,
  download: Download,
  "instance-settings": Settings2,
};

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function nowMs() {
  return Date.now();
}

function formatDate(value: number, fallback = "本地已安装") {
  if (!value) return fallback;
  const date = new Date(value > 1e12 ? value : value * 1000);
  if (Number.isNaN(date.getTime())) return fallback;
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function loaderText(entry: Entry) {
  if (entry.rawLoader === "原版" || entry.rawLoader.toLowerCase() === "vanilla") return "原版";
  return entry.rawLoader || loaderLabel[entry.loader];
}

function accountTypeClass(type: Account["type"]) {
  if (type === "微软账户") return "is-microsoft";
  if (type === "第三方账户") return "is-third";
  return "is-offline";
}

function isHomeHash() {
  const path = window.location.hash.replace(/^#\/?/, "").split("/")[0];
  return !path || path === "home";
}

export function HomePage({
  onToast,
  onLaunched,
  onNavigate,
  accounts,
  activeAccountId,
  onSelectAccount,
  accountsLoaded,
  running,
}: HomePageProps) {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [loaded, setLoaded] = useState(() => !isDesktop());
  const [settings, setSettings] = useState<LauncherSettings | null>(null);
  const [effectiveMemory, setEffectiveMemory] = useState<{ id: string; memoryMb: number } | null>(
    null
  );
  const [selected, setSelected] = useState("");
  const [accountActive, setAccountActive] = useState<number | null>(null);
  const accountOpen = accountActive !== null;
  const [launching, setLaunching] = useState(false);
  const [launchCommitted, setLaunchCommitted] = useState(false);
  const [stage, setStage] = useState<GameStage | null>(null);
  const [launchStep, setLaunchStep] = useState(0);
  const [status, setStatus] = useState("");
  const [blocked, setBlocked] = useState<{ label: string; detail: string } | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkStep, setCheckStep] = useState("");
  const [repairing, setRepairing] = useState(false);
  const [repairPct, setRepairPct] = useState<number | null>(null);
  const [repairNote, setRepairNote] = useState("");
  const [notices, setNotices] = useState<Announcement[]>([]);
  const [noticesLoading, setNoticesLoading] = useState(() => isDesktop());
  const [noticesError, setNoticesError] = useState("");
  const [noticesExpanded, setNoticesExpanded] = useState(false);
  const [noticeReload, setNoticeReload] = useState(0);
  const [openNotice, setOpenNotice] = useState<Announcement | null>(null);
  const [failure, setFailure] = useState<FailureState | null>(null);
  const [javaIssue, setJavaIssue] = useState<LaunchJavaIssue | null>(null);
  const [javaEnvState, setJavaEnvState] = useState<{
    versionId: string;
    value: LaunchEnvironment | null;
  } | null>(null);
  const [runtimeNonce, setRuntimeNonce] = useState(0);
  const [instanceRevision, setInstanceRevision] = useState(0);

  const rootRef = useRef<HTMLDivElement>(null);
  const toastRef = useRef(onToast);
  const launchAbort = useRef(false);
  const launchCommittedRef = useRef(false);
  const entranceRan = useRef(false);
  const accountWrapRef = useRef<HTMLDivElement>(null);
  const accountTriggerRef = useRef<HTMLButtonElement>(null);
  const accountMenuRef = useRef<HTMLDivElement>(null);
  const accountOptionRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useLayoutEffect(() => {
    toastRef.current = onToast;
  });

  const current = entries.find((entry) => homeKey(entry.id, entry.loader) === selected) ?? entries[0];
  const currentId = current?.id ?? "";
  const activeAccount =
    accounts.find((account) => account.id === activeAccountId) ?? accounts[0] ?? null;
  const runningGame = current ? running.find((game) => game.versionId === current.id) : undefined;
  const envSlot = javaEnvState?.versionId === currentId ? javaEnvState : null;
  const env = envSlot?.value ?? null;
  const javaChecking = isDesktop() && !!currentId && !envSlot;

  const options = entries.map((entry) => {
    const label = loaderText(entry);
    return {
      value: homeKey(entry.id, entry.loader),
      label: entry.id,
      sub: `${label}${entry.loaderVersion ? ` ${entry.loaderVersion}` : ""} · Minecraft ${
        entry.gameVersion || "—"
      }`,
    };
  });

  // 本地实例列表：键为「实例 id:归一化加载器」，与 turf.home.lastVersion 保持兼容。
  useEffect(() => {
    if (!isDesktop()) return;
    let alive = true;
    Promise.all([downloadApi.listInstalled(), downloadApi.getSettings()])
      .then(([installed, loadedSettings]) => {
        if (!alive) return;
        setSettings(loadedSettings);
        const list: Entry[] = installed.map((version: InstalledVersion) => ({
          id: version.id,
          loader: toLoader(version.loader),
          rawLoader: version.loader || "原版",
          loaderVersion: version.loaderVersion ?? null,
          gameVersion: version.gameVersion || "",
          date: formatDate(version.modified),
          iconUrl: version.iconUrl ?? null,
          hasJar: version.hasJar,
        }));
        setEntries(list);
        const stored = readHomeVersion();
        setSelected((previous) => {
          const key = stored || previous;
          return list.some((entry) => homeKey(entry.id, entry.loader) === key)
            ? key
            : list.length ? homeKey(list[0].id, list[0].loader) : "";
        });
        setLoaded(true);
      })
      .catch((error) => {
        if (!alive) return;
        toastRef.current(errorText(error));
        setLoaded(true);
      });
    return () => {
      alive = false;
    };
  }, [instanceRevision]);

  // 实例管理页「设为首页实例」广播后即时同步；首页常驻挂载后不能只依赖重挂载读取存储。
  useEffect(() => {
    const onHomeVersion = (event: Event) => {
      const value = (event as CustomEvent<string>).detail ?? readHomeVersion();
      if (!value || !entries.some((entry) => homeKey(entry.id, entry.loader) === value)) return;
      setSelected(value);
      setBlocked(null);
    };
    window.addEventListener(HOME_VERSION_EVENT, onHomeVersion);
    return () => window.removeEventListener(HOME_VERSION_EVENT, onHomeVersion);
  }, [entries]);

  // 从设置/实例页回到首页或窗口重新获得焦点时，刷新 Java 与内存等运行时状态。
  useEffect(() => {
    if (!isDesktop()) return;
    const refresh = (event: Event) => {
      if (!isHomeHash()) return;
      if (event.type === "hashchange") setInstanceRevision((value) => value + 1);
      setRuntimeNonce((value) => value + 1);
    };
    window.addEventListener("hashchange", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      window.removeEventListener("hashchange", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, []);

  useEffect(() => {
    if (!isDesktop() || !currentId) return;
    let alive = true;
    Promise.all([downloadApi.launchEnvironment(currentId), downloadApi.getSettings()])
      .then(([nextEnv, nextSettings]) => {
        if (!alive) return;
        setJavaEnvState({ versionId: currentId, value: nextEnv });
        setSettings(nextSettings);
      })
      .catch(() => {
        if (alive) setJavaEnvState({ versionId: currentId, value: null });
      });
    return () => {
      alive = false;
    };
  }, [currentId, runtimeNonce, settings?.javaPath, settings?.memoryAuto, settings?.memoryMb]);

  useEffect(() => {
    if (!isDesktop() || !currentId) return;
    let alive = true;
    downloadApi
      .effectiveSettings(currentId)
      .then((value) => {
        if (alive) setEffectiveMemory({ id: currentId, memoryMb: value.memoryMb });
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [currentId, runtimeNonce, settings?.memoryAuto, settings?.memoryMb]);

  useEffect(() => {
    if (!isDesktop()) return;
    let alive = true;
    let dispose: (() => void) | undefined;
    watchPreflight((payload) => {
      if (alive) setCheckStep(`正在检查：${payload.label}`);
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
  }, []);

  // 公告来自自建更新服务。加载、失败、空态独立呈现，任何失败都不阻断启动。
  useEffect(() => {
    if (!isDesktop()) return;
    let alive = true;
    downloadApi
      .fetchAnnouncements()
      .then((items) => {
        if (!alive) return;
        setNotices(Array.isArray(items) ? items : []);
        setNoticesExpanded(false);
      })
      .catch((error) => {
        if (alive) setNoticesError(errorText(error));
      })
      .finally(() => {
        if (alive) setNoticesLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [noticeReload]);

  useEffect(() => {
    if (!accountOpen) return;
    const close = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && accountWrapRef.current?.contains(target)) return;
      setAccountActive(null);
    };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [accountOpen]);

  useLayoutEffect(() => {
    if (!accountOpen) return;
    const wrap = accountWrapRef.current;
    const menu = accountMenuRef.current;
    const main = wrap?.closest(".main");
    if (!wrap || !menu || !main) return;

    const place = () => {
      const bounds = main.getBoundingClientRect();
      const anchor = wrap.getBoundingClientRect();
      const clearance = 12;
      const above = anchor.top - bounds.top - clearance;
      const below = bounds.bottom - anchor.bottom - clearance;
      const up = below < menu.scrollHeight && above > below;
      menu.dataset.placement = up ? "top" : "bottom";
      menu.style.setProperty("--account-menu-room", `${Math.max(0, up ? above : below)}px`);
      menu.querySelector(":focus")?.scrollIntoView({ block: "nearest" });
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(main);
    observer.observe(wrap);
    main.addEventListener("scroll", place);
    return () => {
      observer.disconnect();
      main.removeEventListener("scroll", place);
    };
  }, [accountOpen]);

  useLayoutEffect(() => {
    if (accountActive !== null) accountOptionRefs.current[accountActive]?.focus();
  }, [accountActive]);

  useLayoutEffect(() => {
    if (!accountOpen) return;
    const menu = accountMenuRef.current;
    if (!menu) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      gsap.set(menu, { clearProps: "opacity,transform" });
      return;
    }
    const ctx = gsap.context(() => {
      gsap.fromTo(
        menu,
        { opacity: 0, y: menu.dataset.placement === "top" ? 6 : -6, scale: 0.98 },
        { opacity: 1, y: 0, scale: 1, duration: 0.18, ease: "power2.out" }
      );
    }, menu);
    return () => ctx.revert();
  }, [accountOpen]);

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const targets =
      ".home-head > *, .home-account, .home-notice, .home-launch";
    if (entranceRan.current || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      entranceRan.current = true;
      gsap.set(root.querySelectorAll(targets), { clearProps: "opacity,transform" });
      return;
    }
    entranceRan.current = true;
    const ctx = gsap.context(() => {
      gsap.fromTo(
        targets,
        { opacity: 0, y: 8 },
        {
          opacity: 1,
          y: 0,
          duration: 0.34,
          stagger: 0.045,
          ease: "power3.out",
          clearProps: "opacity,transform",
        }
      );
    }, root);
    return () => ctx.revert();
  }, []);

  // 后端启动流水线只推送解析/Java/参数/进程/就绪阶段，界面步骤与之逐项对应。
  useEffect(() => {
    if (!launching) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void watchGameStage((event) => {
      if (disposed) return;
      setStage(event);
      const next = STAGE_STEP[event.stage] ?? 0;
      if (next > 0) setLaunchStep((value) => Math.max(value, next));
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
      setStage(null);
    };
  }, [launching]);

  const openAccountMenu = (preferLast = false) => {
    if (!accounts.length) return;
    const selectedIndex = accounts.findIndex((account) => account.id === activeAccountId);
    setAccountActive(
      preferLast ? accounts.length - 1 : selectedIndex >= 0 ? selectedIndex : 0
    );
  };

  const closeAccountMenu = (restoreFocus = true) => {
    setAccountActive(null);
    if (restoreFocus) accountTriggerRef.current?.focus();
  };

  const handleAccountTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (accountOpen) return;
      openAccountMenu(event.key === "ArrowUp");
      return;
    }
    if (event.key === "Escape" && accountOpen) {
      event.preventDefault();
      closeAccountMenu();
    }
  };

  const handleAccountMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeAccountMenu();
      return;
    }
    if (event.key === "Tab") {
      setAccountActive(null);
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const length = accounts.length;
    if (!length || accountActive === null) return;
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? length - 1
          : event.key === "ArrowDown"
            ? (accountActive + 1) % length
            : (accountActive - 1 + length) % length;
    setAccountActive(next);
  };

  const handlePickAccount = (id: string) => {
    if (id !== activeAccountId) onSelectAccount(id);
    closeAccountMenu();
  };

  const handleSelect = (value: string) => {
    setSelected(value);
    writeHomeVersion(value);
    setBlocked(null);
    setFailure(null);
  };

  const handleOpenJavaIssue = () => {
    if (!current) return;
    const environment = env;
    if (environment && !environment.javaOk) {
      setJavaIssue({
        versionId: current.id,
        requiredJava: environment.requiredJava,
        recommendedFeature: environment.recommendedFeature,
        message:
          environment.javaMessage || `该实例需要 Java ${environment.requiredJava} 或更高版本。`,
      });
      return;
    }
    void handleLaunch();
  };

  const cancelLaunch = () => {
    if (launchCommittedRef.current) return;
    launchAbort.current = true;
    if (repairing && current) {
      void downloadApi.cancel(current.id).catch(() => undefined);
    }
    setLaunching(false);
    setChecking(false);
    setRepairing(false);
    setRepairPct(null);
    setRepairNote("");
    setStatus("");
    setStage(null);
    setLaunchStep(0);
  };

  const waitRepair = async (versionId: string) => {
    for (let round = 0; round < 1500; round += 1) {
      if (launchAbort.current) return false;
      const tasks = await downloadApi.listTasks();
      const task = tasks.find(
        (entry) => entry.versionId === versionId && entry.instanceId === versionId
      );
      if (task) {
        const pct = task.totalBytes > 0 ? (task.doneBytes / task.totalBytes) * 100 : null;
        setRepairPct(pct);
        setRepairNote(task.message || "正在补全游戏文件");
        if (task.phase === "done") return true;
        if (task.phase === "error") throw new Error(task.error || "文件补全失败");
      } else {
        setRepairPct(null);
        setRepairNote("正在等待补全任务启动");
      }
      await new Promise((resolve) => window.setTimeout(resolve, 400));
    }
    throw new Error("文件补全超时");
  };

  const handleLaunch = async () => {
    if (launching || !current) return;
    if (!isDesktop()) {
      onToast("启动游戏需在桌面窗口中运行");
      return;
    }

    const target = current;
    const startedAt = nowMs();
    setLaunching(true);
    setLaunchCommitted(false);
    launchCommittedRef.current = false;
    launchAbort.current = false;
    setStage(null);
    setLaunchStep(0);
    setChecking(true);
    setCheckStep("正在检查启动条件");
    setStatus("正在检查启动条件");
    setRepairing(false);
    setRepairPct(null);
    setRepairNote("");
    setBlocked(null);
    setFailure(null);

    try {
      let report = await downloadApi.preflight(target.id);
      setChecking(false);
      if (launchAbort.current) {
        setLaunching(false);
        return;
      }

      let missing = report.items.filter((item) => item.status === "missing");

      if (missing.some((item) => item.fixable)) {
        setRepairing(true);
        setLaunchStep(1);
        setRepairPct(null);
        setRepairNote("正在准备补全游戏文件");
        await downloadApi.repairVersion(target.id);
        const repaired = await waitRepair(target.id);
        setRepairing(false);
        if (!repaired || launchAbort.current) {
          setLaunching(false);
          return;
        }
        setChecking(true);
        setCheckStep("正在复查游戏文件");
        report = await downloadApi.preflight(target.id);
        setChecking(false);
        missing = report.items.filter((item) => item.status === "missing");
        if (launchAbort.current) {
          setLaunching(false);
          return;
        }
      }

      if (!report.canLaunch) {
        const blocker = missing.find((item) => !item.fixable) ?? missing[0];
        setLaunching(false);
        setChecking(false);
        setRepairing(false);
        setRepairPct(null);
        setLaunchStep(0);
        setStatus("");
        if (blocker?.id === "java") {
          const environment = await downloadApi.launchEnvironment(target.id).catch(() => null);
          if (environment) {
            setJavaEnvState({ versionId: target.id, value: environment });
            setJavaIssue({
              versionId: target.id,
              requiredJava: environment.requiredJava,
              recommendedFeature: environment.recommendedFeature,
              message:
                environment.javaMessage || blocker.detail || "未找到可用的 Java 运行时",
            });
            return;
          }
        }
        setBlocked(
          blocker
            ? { label: blocker.label, detail: blocker.detail }
            : { label: "启动前检查未通过", detail: "" }
        );
        return;
      }

      if (launchAbort.current) {
        setLaunching(false);
        return;
      }

      setLaunchStep(2);
      setStatus("正在解析版本");
      launchCommittedRef.current = true;
      setLaunchCommitted(true);
      const launched = await downloadApi.startGame(target.id);
      setStage({
        versionId: target.id,
        stage: "ready",
        label: "游戏已启动",
        progress: 100,
        error: "",
      });
      setLaunchStep(6);
      // 成功反馈只需让用户看清“已启动”，随后立刻切到运行页，不做无意义的最短 2 秒等待。
      const minimumVisible = window.matchMedia("(prefers-reduced-motion: reduce)").matches
        ? 250
        : 900;
      const wait = Math.max(0, minimumVisible - (nowMs() - startedAt));
      if (wait > 0) await new Promise((resolve) => window.setTimeout(resolve, wait));
      setLaunching(false);
      setLaunchCommitted(false);
      launchCommittedRef.current = false;
      onLaunched(target.id, target.loader, launched);
    } catch (error) {
      if (launchAbort.current) {
        setLaunching(false);
        setChecking(false);
        setRepairing(false);
        return;
      }
      setLaunching(false);
      setLaunchCommitted(false);
      launchCommittedRef.current = false;
      setStage(null);
      setChecking(false);
      setRepairing(false);
      setRepairPct(null);
      setRepairNote("");
      setLaunchStep(0);
      setStatus("");
      const rawMessage = errorText(error);
      const environment = await downloadApi.launchEnvironment(target.id).catch(() => null);
      if (environment) setJavaEnvState({ versionId: target.id, value: environment });
      if (environment && (!environment.javaOk || /检查\s*Java失败/.test(rawMessage))) {
        setJavaIssue({
          versionId: target.id,
          requiredJava: environment.requiredJava,
          recommendedFeature: environment.recommendedFeature,
          message:
            environment.javaMessage || rawMessage.replace(/^检查\s*Java失败：/, "") || rawMessage,
        });
        return;
      }
      const rawLog = await downloadApi.launchLogTail(120, target.id).catch(() => [] as string[]);
      const safeMessage = redactSensitiveText(rawMessage);
      const safeLog = rawLog.map(redactSensitiveText);
      setFailure({
        title: "启动失败",
        message: safeMessage,
        log: safeLog,
        versionId: target.id,
        diagnosis: diagnoseLaunchFailure(safeMessage, safeLog),
      });
    }
  };

  const handleJavaRepaired = async (entry: JavaEntry) => {
    setJavaIssue(null);
    onToast(`Java ${entry.version} 安装完成，正在重新启动游戏`);
    downloadApi
      .getSettings()
      .then((loadedSettings) => {
        setSettings(loadedSettings);
        setRuntimeNonce((value) => value + 1);
      })
      .catch(() => setRuntimeNonce((value) => value + 1));
    await handleLaunch();
  };

  const openInstanceDir = async () => {
    if (!current) return;
    if (!isDesktop()) {
      onToast("打开实例目录需在桌面窗口中运行");
      return;
    }
    try {
      const overview = await downloadApi.instanceOverview(current.id);
      await downloadApi.openPath(overview.path);
    } catch (error) {
      onToast(errorText(error));
    }
  };

  const reloadNotices = () => {
    setNoticesLoading(true);
    setNoticesError("");
    setNoticeReload((value) => value + 1);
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
    const targetId = failure.versionId;
    const encoded = encodeURIComponent(targetId);
    setFailure(null);
    if (action === "retry") {
      window.setTimeout(() => {
        if (current && current.id === targetId) void handleLaunch();
      }, 0);
      return;
    }
    if (action === "java") onNavigate("settings", "settings/java");
    else if (action === "account") onNavigate("account");
    else if (action === "download") onNavigate("download");
    else if (action === "instance-settings") onNavigate("versions", `versions/settings/${encoded}`);
    else if (action === "logs") onNavigate("versions", `versions/logs/${encoded}`);
  };

  const memoryMb =
    effectiveMemory?.id === currentId ? effectiveMemory.memoryMb : settings?.memoryMb ?? null;
  const memoryFact = memoryMb !== null ? `${memoryMb.toLocaleString("zh-CN")} MB` : "读取中…";
  const javaFact = env
    ? env.javaOk
      ? env.javaMessage || "Java 环境已就绪"
      : `需要 Java ${env.requiredJava} · 未就绪`
    : javaChecking
      ? "正在检测…"
      : settings?.javaPath?.trim()
        ? "手动指定 Java"
        : "Java 自动选择";
  const loaderDisplay = current ? loaderText(current) : "—";
  const briefSecondary = current
    ? `Minecraft ${current.gameVersion || "—"} · ${loaderDisplay}${
        current.loaderVersion ? ` ${current.loaderVersion}` : ""
      }`
    : "下载 Minecraft 版本，或在实例管理中导入整合包。";

  const launchPercent = repairing ? repairPct ?? 0 : stage ? stage.progress : 0;
  const launchIndeterminate = launching && (repairing ? repairPct === null : !stage);
  const launchStatus = checking
    ? checkStep || "正在检查启动条件"
    : repairing
      ? repairNote || "正在补全游戏文件"
      : stage?.label || status || "正在启动游戏";

  let launchAction: {
    label: string;
    Icon: LucideIcon;
    onClick: () => void;
    disabled?: boolean;
    title?: string;
  };
  if (!loaded) {
    launchAction = {
      label: "正在读取实例…",
      Icon: LoaderCircle,
      onClick: () => undefined,
      disabled: true,
    };
  } else if (entries.length === 0) {
    launchAction = {
      label: "前往下载中心",
      Icon: Download,
      onClick: () => onNavigate("download", "download/game"),
      title: "安装一个 Minecraft 版本",
    };
  } else if (!accountsLoaded) {
    launchAction = {
      label: "正在读取账户…",
      Icon: LoaderCircle,
      onClick: () => undefined,
      disabled: true,
    };
  } else if (accounts.length === 0) {
    launchAction = {
      label: "添加账户",
      Icon: UserPlus,
      onClick: () => onNavigate("account"),
      title: "添加离线、微软或第三方账户后再启动",
    };
  } else if (!current) {
    launchAction = { label: "启动游戏", Icon: Play, onClick: () => undefined, disabled: true };
  } else if (launching) {
    launchAction = {
      label: checking ? "正在检查…" : repairing ? "正在补全文件…" : "正在启动…",
      Icon: LoaderCircle,
      onClick: () => undefined,
      disabled: true,
      title: "启动进行中，请稍候",
    };
  } else if (runningGame) {
    launchAction = {
      label: "查看运行状态",
      Icon: Activity,
      onClick: () => onNavigate("running"),
      title: "当前实例正在运行，前往运行页面查看实时进程数据",
    };
  } else if (env && !env.javaOk) {
    launchAction = {
      label:
        env.recommendedFeature !== null
          ? `安装 Java ${env.recommendedFeature}`
          : "处理 Java 环境",
      Icon: Coffee,
      onClick: handleOpenJavaIssue,
      title: env.javaMessage || `该实例需要 Java ${env.requiredJava}`,
    };
  } else if (blocked) {
    launchAction = {
      label: "重试启动",
      Icon: RefreshCw,
      onClick: () => void handleLaunch(),
      title: blocked.detail || "重新执行启动前检查",
    };
  } else {
    launchAction = {
      label: "启动游戏",
      Icon: Play,
      onClick: () => void handleLaunch(),
      title: current ? `启动 ${current.id}` : undefined,
    };
  }
  const LaunchActionIcon = launchAction.Icon;
  const launchSpinning = launching || !loaded || (!!current && !accountsLoaded);
  const showWarning = current && !launching && !runningGame;
  const ready = current?.hasJar && activeAccount && accountsLoaded && env?.javaOk;

  const visibleNotices = noticesExpanded ? notices : notices.slice(0, 2);
  const secondaryFailureActions = failure
    ? failure.diagnosis.actions.filter((action) => action !== "retry")
    : [];

  return (
    <div className="page home-page" ref={rootRef}>
      <header className="page-head home-head">
        <div>
          <h1 className="page-title">启动游戏</h1>
          {loaded && entries.length > 0 && (
            <p className="page-sub">{entries.length} 个本地实例</p>
          )}
        </div>
      </header>

      <aside className="home-side" aria-label="当前账户与公告">
        <section className="card home-account" aria-labelledby="home-account-title">
          <div className="home-side-head">
            <div className="home-side-heading">
              <UserRound size={15} aria-hidden="true" />
              <h2 id="home-account-title">当前账户</h2>
            </div>
            {activeAccount && (
              <button
                type="button"
                className="home-link"
                onClick={() => onNavigate("account")}
              >
                管理账户
                <ChevronRight size={14} aria-hidden="true" />
              </button>
            )}
          </div>

          {!accountsLoaded ? (
            <div className="home-account-skeleton" role="status" aria-live="polite">
              <span className="home-skel home-skel-avatar" aria-hidden="true" />
              <div className="home-skel-lines" aria-hidden="true">
                <span className="home-skel home-skel-name" />
                <span className="home-skel home-skel-meta" />
              </div>
              <span className="sr-only">正在读取账户…</span>
            </div>
          ) : accounts.length === 0 || !activeAccount ? (
            <div className="home-account-empty">
              <span className="home-account-empty-icon" aria-hidden="true">
                <UserPlus size={20} />
              </span>
              <span className="home-account-empty-copy">尚未添加账户</span>
              <button
                type="button"
                className="btn outline home-account-add"
                onClick={() => onNavigate("account")}
              >
                添加账户
              </button>
            </div>
          ) : (
            <div className="home-account-wrap" ref={accountWrapRef}>
              <button
                type="button"
                ref={accountTriggerRef}
                className={`home-account-trigger${accountOpen ? " is-open" : ""}`}
                aria-haspopup="listbox"
                aria-expanded={accountOpen}
                aria-label={`切换账户，当前 ${activeAccount.name}（${activeAccount.type}）`}
                onClick={() => {
                  if (accountOpen) closeAccountMenu(false);
                  else openAccountMenu();
                }}
                onKeyDown={handleAccountTriggerKeyDown}
              >
                <span className="home-account-avatar">
                  <PixelAvatar tone={activeAccount.tone} size={36} />
                </span>
                <span className="home-account-main">
                  <strong title={activeAccount.name}>{activeAccount.name}</strong>
                  <span className="home-account-meta">
                    <span className={`home-account-type ${accountTypeClass(activeAccount.type)}`}>
                      {activeAccount.type}
                    </span>
                    <span className="home-account-note">
                      {activeAccount.type === "离线账户" ? "本地账户" : "已保存登录信息"}
                    </span>
                  </span>
                </span>
                <ChevronDown
                  size={17}
                  className="home-account-chevron"
                  aria-hidden="true"
                />
              </button>

              {accountOpen && (
                <div
                  className="home-account-menu"
                  ref={accountMenuRef}
                  role="listbox"
                  aria-label="切换账户"
                  onKeyDown={handleAccountMenuKeyDown}
                >
                  {accounts.map((account, index) => {
                    const isActive = account.id === activeAccountId;
                    return (
                      <button
                        key={account.id}
                        type="button"
                        role="option"
                        aria-selected={isActive}
                        tabIndex={-1}
                        ref={(node) => {
                          accountOptionRefs.current[index] = node;
                        }}
                        className={`home-account-option${isActive ? " on" : ""}`}
                        onClick={() => handlePickAccount(account.id)}
                      >
                        <span className="home-account-option-avatar" aria-hidden="true">
                          <PixelAvatar tone={account.tone} size={28} />
                        </span>
                        <span className="home-account-option-main">
                          <strong title={account.name}>{account.name}</strong>
                          <span>{account.type}</span>
                        </span>
                        {isActive && (
                          <span className="home-account-current">
                            <Check size={13} aria-hidden="true" />
                            当前
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </section>

        <section className="card home-notice" aria-labelledby="home-notice-title">
          <div className="home-side-head">
            <div className="home-side-heading">
              <Megaphone size={15} aria-hidden="true" />
              <h2 id="home-notice-title">公告</h2>
              {!noticesLoading && !noticesError && notices.length > 0 && (
                <span className="home-count-pill num">{notices.length}</span>
              )}
            </div>
            <button
              type="button"
              className="home-icon-btn"
              aria-label="刷新公告"
              title="刷新公告"
              onClick={reloadNotices}
              disabled={noticesLoading}
            >
              <RefreshCw size={14} className={noticesLoading ? "spin" : undefined} />
            </button>
          </div>

          {noticesLoading ? (
            <div className="home-notice-skeleton" role="status" aria-live="polite">
              <div className="home-notice-skeleton-item" aria-hidden="true">
                <span className="home-skel home-skel-date" />
                <span className="home-skel home-skel-notice" />
              </div>
              <div className="home-notice-skeleton-item" aria-hidden="true">
                <span className="home-skel home-skel-date" />
                <span className="home-skel home-skel-notice short" />
              </div>
              <span className="sr-only">正在读取公告…</span>
            </div>
          ) : noticesError ? (
            <div className="home-notice-error" role="alert">
              <strong>公告加载失败</strong>
              <span className="home-notice-error-detail" title={noticesError}>
                {noticesError}
              </span>
              <button
                type="button"
                className="btn outline home-notice-retry"
                onClick={reloadNotices}
              >
                <RefreshCw size={13} />
                重试
              </button>
            </div>
          ) : notices.length === 0 ? (
            <p className="home-notice-empty">暂无公告</p>
          ) : (
            <>
              <div className="home-notice-list">
                {visibleNotices.map((notice) => (
                  <button
                    key={notice.id}
                    type="button"
                    className={`home-notice-item${notice.pinned ? " is-pinned" : ""}`}
                    onClick={() => setOpenNotice(notice)}
                    title={`查看公告：${notice.title}`}
                  >
                    {notice.pinned && <span className="home-notice-pin">置顶</span>}
                    <strong className="home-notice-title">{notice.title}</strong>
                    <time
                      className="home-notice-date num"
                      dateTime={
                        notice.createdAt > 0
                          ? new Date(notice.createdAt).toISOString()
                          : undefined
                      }
                    >
                      {formatDate(notice.createdAt, "公告")}
                    </time>
                    <ChevronRight size={14} className="home-notice-arrow" aria-hidden="true" />
                  </button>
                ))}
              </div>
              {notices.length > 2 && (
                <button
                  type="button"
                  className="home-notice-toggle"
                  aria-expanded={noticesExpanded}
                  onClick={() => setNoticesExpanded((value) => !value)}
                >
                  {noticesExpanded ? "收起公告" : `展开全部 ${notices.length} 条公告`}
                  <ChevronDown
                    size={14}
                    className={noticesExpanded ? "is-open" : undefined}
                    aria-hidden="true"
                  />
                </button>
              )}
            </>
          )}
        </section>
      </aside>

      <div className="home-launch card" role="region" aria-label="启动操作">
        {showWarning && blocked ? (
          <div className="home-alert is-danger" role="status">
            <TriangleAlert size={16} aria-hidden="true" />
            <div className="home-alert-copy">
              <strong>启动前检查未通过：{blocked.label}</strong>
              {blocked.detail && <span title={blocked.detail}>{blocked.detail}</span>}
            </div>
          </div>
        ) : showWarning && env && !env.javaOk ? (
          <div className="home-alert is-warn" role="status">
            <TriangleAlert size={16} aria-hidden="true" />
            <div className="home-alert-copy">
              <strong>需要 Java {env.requiredJava}，当前环境未就绪</strong>
              <span title={env.javaMessage}>
                {env.javaMessage || `该实例需要 Java ${env.requiredJava} 或更高版本。`}
              </span>
            </div>
            <button
              type="button"
              className="btn outline home-alert-action"
              onClick={handleOpenJavaIssue}
            >
              查看说明
            </button>
          </div>
        ) : null}
        <div className="home-launch-main">
          <div className="home-launch-brief">
            {current ? (
              <span className="home-launch-icon">
                <InstanceIcon
                  size={42}
                  version={current.id}
                  iconUrl={current.iconUrl}
                  loader={current.rawLoader}
                />
              </span>
            ) : (
              <span className="home-launch-icon is-empty" aria-hidden="true">
                <Box size={20} />
              </span>
            )}
            <div className="home-launch-brief-text">
              {current && !launching ? (
                <div title={current.id}>
                  <Select
                    value={selected}
                    options={options}
                    onChange={handleSelect}
                    ariaLabel={`切换当前实例，当前为 ${current.id}`}
                    placement="top"
                    triggerClassName="home-instance-select"
                  />
                </div>
              ) : (
                <strong role="status">
                  {current ? current.id : loaded ? "尚未安装实例" : "正在读取实例…"}
                </strong>
              )}
              {loaded && <span title={briefSecondary}>{briefSecondary}</span>}
            </div>
          </div>

          <div className="home-launch-center">
            {launching ? (
              <div className="home-launch-progress">
                <div className="home-launch-progress-head">
                  <span className="home-launch-progress-text" title={launchStatus}>
                    {launchStatus}
                  </span>
                  <span className="home-launch-pct num">
                    {launchIndeterminate ? "处理中" : `${Math.round(launchPercent)}%`}
                  </span>
                </div>
                <div
                  className={`home-progress-track${launchIndeterminate ? " is-indeterminate" : ""}`}
                  role="progressbar"
                  aria-label="启动进度"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={launchIndeterminate ? undefined : Math.round(launchPercent)}
                  aria-valuetext={launchIndeterminate ? launchStatus : `${Math.round(launchPercent)}%`}
                >
                  <span
                    className="home-progress-fill"
                    style={
                      launchIndeterminate
                        ? undefined
                        : {
                            transform: `scaleX(${Math.max(0, Math.min(100, launchPercent)) / 100})`,
                          }
                    }
                  />
                </div>
              </div>
            ) : runningGame ? (
              <span className="home-launch-state is-live">
                <span className="home-live-dot" aria-hidden="true" />
                游戏正在运行 <span className="num">· PID {runningGame.pid}</span>
              </span>
            ) : current && !current.hasJar ? (
              <span className="home-launch-state is-warn">客户端不完整</span>
            ) : ready && !blocked ? (
              <span className="home-launch-state">准备就绪</span>
            ) : null}
          </div>

          <div className="home-launch-actions">
            {current && !launching && (
              <button
                type="button"
                className="btn outline home-launch-download"
                onClick={() => onNavigate("download", "download/game")}
                title="前往下载中心安装新版本"
              >
                <Download size={15} />
                下载新版本
              </button>
            )}
            <button
              type="button"
              className={`btn primary home-launch-btn${launching ? " is-busy" : ""}`}
              onClick={launchAction.onClick}
              disabled={launchAction.disabled}
              title={launchAction.title}
              aria-busy={launching || undefined}
            >
              <LaunchActionIcon size={17} className={launchSpinning ? "spin" : undefined} />
              <span>{launchAction.label}</span>
            </button>
          </div>
        </div>
        {current && !launching && (
          <div className="home-launch-meta">
            <div className="home-launch-runtime">
              <span title={javaFact}>{javaFact}</span>
              <span className="num" title={settings?.memoryAuto ? "自动分配内存" : "手动分配内存"}>
                内存 {memoryFact}
              </span>
            </div>
            <div className="home-launch-tools">
              <button
                type="button"
                className="home-quick-btn"
                onClick={() =>
                  onNavigate("versions", `versions/overview/${encodeURIComponent(current.id)}`)
                }
                title={`进入当前实例详情 · 修改于 ${current.date}`}
              >
                <Info size={15} />
                实例详情
              </button>
              <button
                type="button"
                className="home-quick-btn"
                onClick={() =>
                  onNavigate("versions", `versions/settings/${encodeURIComponent(current.id)}`)
                }
                title="打开当前实例的设置"
              >
                <Settings2 size={15} />
                实例设置
              </button>
              <button
                type="button"
                className="home-quick-btn"
                onClick={() => void openInstanceDir()}
                disabled={!isDesktop()}
                title={isDesktop() ? "打开当前实例目录" : "打开目录需在桌面窗口中运行"}
              >
                <FolderOpen size={15} />
                打开目录
              </button>
              <button
                type="button"
                className="home-quick-btn"
                onClick={() => onNavigate("versions", `versions/logs/${encodeURIComponent(current.id)}`)}
                title="查看当前实例的日志"
              >
                <FileText size={15} />
                查看日志
              </button>
            </div>
          </div>
        )}
      </div>

      <LaunchProgressDialog
        open={launching}
        steps={LAUNCH_STEPS}
        activeStep={launchStep}
        status={launchStatus}
        percent={launchPercent}
        onCancel={cancelLaunch}
        cancellable={!launchCommitted}
        indeterminate={launchIndeterminate}
      />

      <Modal
        open={failure !== null}
        title={failure?.title ?? "启动失败"}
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
                <span className="launch-failure-instance">{failure.versionId}</span>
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
                {secondaryFailureActions.map((action) => {
                  if (action === "logs") {
                    return (
                      <button
                        key={action}
                        type="button"
                        className="btn outline"
                        onClick={() => handleFailureAction(action)}
                      >
                        查看日志
                      </button>
                    );
                  }
                  const Icon = FAILURE_ACTION_ICON[action];
                  return (
                    <button
                      key={action}
                      type="button"
                      className="btn outline"
                      onClick={() => handleFailureAction(action)}
                    >
                      <Icon size={14} />
                      {FAILURE_ACTION_LABEL[action]}
                    </button>
                  );
                })}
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

      <LaunchJavaDialog
        issue={javaIssue}
        onClose={() => setJavaIssue(null)}
        onRepaired={handleJavaRepaired}
      />

      {openNotice && (
        <AnnouncementDialog notice={openNotice} onClose={() => setOpenNotice(null)} />
      )}
    </div>
  );
}
