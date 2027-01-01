import type { PageId } from "../types";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import gsap from "gsap";
import {
  Check,
  Coffee,
  FileText,
  FolderOpen,
  Globe,
  ImagePlus,
  Info,
  LoaderCircle,
  Monitor,
  Palette,
  Pencil,
  RefreshCw,
  RotateCcw,
  TriangleAlert,
} from "lucide-react";
import { ACCENT_PRESETS, DEFAULT_ACCENT, loadAppearance, readBackgroundFile, saveAppearance, type Appearance } from "../lib/appearance";
import { BackLink } from "../components/BackLink";
import { AboutPanel } from "../components/AboutPanel";
import { JavaRuntimePanel } from "../components/JavaRuntimePanel";
import { SearchField } from "../components/SearchField";
import { Segmented } from "../components/Segmented";
import { Select } from "../components/Select";
import { Toggle } from "../components/Toggle";
import type { ToastKind } from "../lib/toast";
import { useConfirm } from "../lib/confirm";
import {
  downloadApi,
  isDesktop,
  type LauncherLayout,
  type LauncherSettings,
  type LogLevel,
  type MirrorId,
  type MirrorProbe,
  type TranslateApi,
} from "../lib/download";

type Language = "zh" | "en";
type ListMode = "paged" | "infinite";
type SectionId = "launcher" | "appearance" | "java" | "logs" | "about";

interface SettingsSection {
  id: SectionId;
  label: string;
  Icon: typeof Monitor;
}

const SECTIONS: SettingsSection[] = [
  { id: "launcher", label: "启动器设置", Icon: Monitor },
  { id: "appearance", label: "启动器外观", Icon: Palette },
  { id: "java", label: "Java 运行时", Icon: Coffee },
  { id: "logs", label: "日志与诊断", Icon: FileText },
  { id: "about", label: "关于", Icon: Info },
];

const SOURCE_ITEMS: { id: MirrorId; label: string; sub: string }[] = [
  { id: "official", label: "官方源", sub: "Mojang 直连" },
  { id: "bmclapi", label: "BMCLAPI 镜像", sub: "国内镜像" },
  { id: "custom", label: "自定义源", sub: "兼容 BMCLAPI 路径" },
];

const LIST_MODES: { value: ListMode; label: string }[] = [
  { value: "paged", label: "分页" },
  { value: "infinite", label: "滚动加载" },
];

const INTERFACE_LANGUAGES: { value: Language; label: string }[] = [
  { value: "zh", label: "简体中文" },
];

const TRANSLATE_APIS: { value: TranslateApi; label: string; hint?: string }[] = [
  { value: "mymemory", label: "MyMemory", hint: "(默认，有额度限制)" },
  { value: "google", label: "Google 翻译", hint: "(更快)" },
  { value: "bing", label: "Edge 翻译", hint: "(国内可达性好)" },
  { value: "youdao", label: "有道翻译", hint: "(中文支持好)" },
];

const LOG_LEVELS: { value: LogLevel; label: string }[] = [
  { value: "error", label: "错误" },
  { value: "warn", label: "警告" },
  { value: "info", label: "信息" },
  { value: "debug", label: "调试" },
];

const CONCURRENCY_MIN = 1;
const CONCURRENCY_MAX = 32;
const MICROSOFT_CLIENT_ID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;

interface SettingsPageProps {
  onToast: (message: string, kind?: ToastKind) => void;
  onBack: () => void;
  onNavigate: (page: PageId) => void;
}

function readSection(): SectionId {
  const value = window.location.hash.replace(/^#\/?/, "").split("/")[1];
  // 旧的 #settings/network 已并入启动器设置，直接落到合并后的分区。
  if (value === "network") return "launcher";
  return SECTIONS.some((section) => section.id === value) ? (value as SectionId) : "launcher";
}

function latencyTone(probe: MirrorProbe | undefined): string {
  if (!probe) return "idle";
  if (!probe.ok) return "fail";
  if (probe.latencyMs < 500) return "fast";
  if (probe.latencyMs < 1500) return "mid";
  return "slow";
}

function latencyText(probe: MirrorProbe | undefined): string {
  if (!probe) return "未检测";
  if (!probe.ok) return "不可用";
  return `${probe.latencyMs} ms`;
}

const ACCENT_NAMES: Record<string, string> = {
  "#3f9d57": "默认绿",
  "#2f80ed": "海蓝",
  "#7b61ff": "紫罗兰",
  "#e0568a": "玫红",
  "#e0873f": "琥珀橙",
  "#2fb3a3": "青绿",
  "#d9534f": "珊瑚红",
  "#4b5563": "石墨灰",
};

const SEARCH_SUGGESTIONS = ["Java", "内存", "下载源", "主题色", "日志", "更新", "恢复默认"];

type SearchSection = SectionId | "global";

interface SettingsIndexEntry {
  id: string;
  section: SearchSection;
  title: string;
  description: string;
  keywords: string;
  onlyWhenCustomMirror?: boolean;
}

const SECTION_LABEL: Record<SectionId, string> = {
  launcher: "启动器设置",
  appearance: "启动器外观",
  java: "Java 运行时",
  logs: "日志与诊断",
  about: "关于",
};

const SETTINGS_INDEX: SettingsIndexEntry[] = [
  {
    id: "settings-resource-dir",
    section: "launcher",
    title: "实例资源目录",
    description: "实例的 mod、资源包、光影、存档与配置独立存放，原版库与资源文件共享。",
    keywords: "目录 资源目录 实例目录 mod 资源包 光影 存档 配置 独立 始终独立",
  },
  {
    id: "settings-language",
    section: "launcher",
    title: "界面语言",
    description: "选择启动器界面的显示语言，当前提供简体中文。",
    keywords: "语言 界面语言 中文 英文 language i18n 区域",
  },
  {
    id: "settings-translate-api",
    section: "launcher",
    title: "翻译接口",
    description: "选择资源简介使用的中文翻译服务，并可测试连通性。",
    keywords: "翻译 翻译接口 中文 简介 MyMemory Google Edge Bing 有道 测试 translate",
  },
  {
    id: "settings-microsoft-client-id",
    section: "launcher",
    title: "微软登录应用 ID",
    description: "设置微软账户设备码登录使用的应用程序（客户端）ID。",
    keywords: "微软账号 正版 登录 Microsoft Entra Azure OAuth clientId Xbox",
  },
  {
    id: "settings-error-report",
    section: "launcher",
    title: "保留完整错误输出",
    description: "启动失败时把完整 stderr 写入日志。",
    keywords: "错误 输出 stderr 日志 启动失败 errorReport 详细",
  },
  {
    id: "settings-game-dir",
    section: "launcher",
    title: "实例目录",
    description: "版本、库文件与游戏资源的保存位置，可打开所在目录。",
    keywords: "目录 实例目录 游戏目录 gameDir .minecraft 便携 打开 路径",
  },
  {
    id: "settings-config-dir",
    section: "launcher",
    title: "配置目录",
    description: "设置、账户与配置文件的保存位置，可打开所在目录。",
    keywords: "配置目录 配置 目录 configDir 账户文件 便携 路径 打开",
  },
  {
    id: "settings-mirror",
    section: "launcher",
    title: "下载源",
    description: "选择官方源、BMCLAPI 镜像或自定义源，并检测延迟。",
    keywords: "下载源 镜像 源 下载 官方源 BMCLAPI 镜像 自定义源 测速 延迟 重新检测 mirror 网络",
  },
  {
    id: "settings-auto-mirror",
    section: "launcher",
    title: "自动选择最快下载源",
    description: "按延迟自动选用最快的可用下载源，忽略上方的固定选择。",
    keywords: "自动 下载源 镜像 最快 延迟 测速 autoMirror 网络",
  },
  {
    id: "settings-custom-mirror",
    section: "launcher",
    title: "自定义源地址",
    description: "自定义源的根地址，按 BMCLAPI 路径规则拼接。",
    keywords: "自定义源 地址 下载源 镜像 自定义 mirror URL 网络",
    onlyWhenCustomMirror: true,
  },
  {
    id: "settings-community-mirror",
    section: "launcher",
    title: "社区资源镜像",
    description: "Modrinth 与 CurseForge 自动在官方和 MCIM 国内镜像之间切换。",
    keywords: "社区 资源 镜像 MCIM Modrinth CurseForge 国内 网络",
  },
  {
    id: "settings-curseforge-key",
    section: "launcher",
    title: "CurseForge API Key",
    description: "可选的直连密钥；留空时走 MCIM 公共镜像。",
    keywords: "CurseForge API Key 密钥 key 直连 MCIM 公共镜像 社区 资源 网络 curseforge",
  },
  {
    id: "settings-concurrency",
    section: "launcher",
    title: "并发下载数",
    description: "同时进行的下载任务数量，范围 1–32。",
    keywords: "并发 下载 并发下载数 线程 连接 connections 同时 数量 网络",
  },
  {
    id: "settings-verify",
    section: "launcher",
    title: "校验策略",
    description: "下载完成后按 SHA1 复核文件的完整性。",
    keywords: "校验 校验策略 SHA1 复核 完整性 文件 verifyFiles verify",
  },
  {
    id: "settings-list-mode",
    section: "launcher",
    title: "列表加载方式",
    description: "下载中心与社区资源共用：分页或滚动加载。",
    keywords: "列表 加载方式 分页 滚动加载 无限滚动 listMode paged infinite",
  },
  {
    id: "settings-accent",
    section: "appearance",
    title: "主题色",
    description: "选择预设色或自定义颜色，界面会自动保证文字与控件对比度。",
    keywords: "主题色 主题 颜色 强调色 配色 预设 自定义 accent theme color 外观",
  },
  {
    id: "settings-background",
    section: "appearance",
    title: "背景图片",
    description: "选择本机图片作为启动器背景，可预览或重置背景。",
    keywords: "背景 背景图片 壁纸 图片 上传 替换 重置背景 清除 background 外观",
  },
  {
    id: "settings-appearance-reset",
    section: "appearance",
    title: "恢复默认外观",
    description: "仅重置主题色与背景图片，不影响其他设置。",
    keywords: "恢复默认 恢复 重置 外观 主题色 背景 默认外观 reset appearance",
  },
  {
    id: "java-scan-quick",
    section: "java",
    title: "扫描 Java 运行时",
    description: "快速扫描本机可用的 Java 运行时。",
    keywords: "Java 扫描 自动扫描 快速扫描 重新扫描 检测 运行时 JRE JDK scan",
  },
  {
    id: "java-scan-deep",
    section: "java",
    title: "深度扫描",
    description: "扩大磁盘范围查找 Java 安装。",
    keywords: "深度扫描 Java 扫描 全盘 查找 deep scan",
  },
  {
    id: "java-add-manual",
    section: "java",
    title: "手动添加 Java",
    description: "选择本地 java.exe 并探测版本。",
    keywords: "手动添加 Java 浏览 选择 添加 java.exe 路径 探测 probe",
  },
  {
    id: "java-install",
    section: "java",
    title: "安装 Java",
    description: "下载并安装 Java 8、17、21 或 25 到应用数据目录。",
    keywords: "安装 Java 下载 JDK JRE 安装 Temurin install",
  },
  {
    id: "java-show-invalid",
    section: "java",
    title: "显示无效项",
    description: "在 Java 列表中同时显示未通过探测的条目。",
    keywords: "显示 无效项 无效 Java 列表 筛选 invalid",
  },
  {
    id: "java-default",
    section: "java",
    title: "默认 Java 运行时",
    description: "为所有实例选择默认运行时，推荐自动匹配游戏版本。",
    keywords: "Java 运行时 默认 Java 默认 运行时 JVM 自动选择 路径 javaPath",
  },
  {
    id: "java-memory",
    section: "java",
    title: "内存分配",
    description: "自动按可用内存推荐，或自定义游戏内存上限并查看占用。",
    keywords: "内存 内存分配 内存上限 自动 自定义 RAM GiB MiB memory 分配",
  },
  {
    id: "java-gc",
    section: "java",
    title: "垃圾回收器",
    description: "选择自动、G1GC、ZGC、分代 ZGC 或不注入 GC 参数。",
    keywords: "GC 垃圾回收器 JVM 垃圾回收 G1GC ZGC 分代 jvmGc 自动",
  },
  {
    id: "java-args",
    section: "java",
    title: "JVM 参数",
    description: "追加到启动命令的额外 JVM 参数，按空白分隔。",
    keywords: "JVM 参数 启动参数 启动 JVM 高级 javaArgs -Xmx G1GC 参数",
  },
  {
    id: "settings-log-level",
    section: "logs",
    title: "日志等级",
    description: "控制启动日志的详细程度，默认为「信息」。",
    keywords: "日志 日志等级 诊断 调试 信息 警告 错误 logLevel log level debug",
  },
  {
    id: "settings-telemetry",
    section: "logs",
    title: "匿名启动统计",
    description: "每次成功启动发送一次无载荷计数，不含账户、实例、文件或日志内容。",
    keywords: "遥测 匿名 匿名统计 匿名启动统计 统计 telemetry 隐私 计数 启动 上报",
  },
  {
    id: "settings-game-logs",
    section: "logs",
    title: "游戏日志",
    description: "启动输出写入实例目录的 logs 文件夹，可打开所在目录。",
    keywords: "日志 游戏日志 logs 文件夹 打开目录 诊断 启动输出",
  },
  {
    id: "about-overview",
    section: "about",
    title: "关于 Glimmer",
    description: "查看应用版本、桌面环境与项目信息。",
    keywords: "关于 Glimmer 版本 应用 信息 about",
  },
  {
    id: "about-version",
    section: "about",
    title: "运行环境",
    description: "查看操作系统、系统架构、物理内存和构建哈希，或打开配置目录。",
    keywords: "版本 版本信息 运行环境 构建哈希 操作系统 系统架构 内存 配置目录 build hash version",
  },
  {
    id: "about-update-check",
    section: "about",
    title: "检查更新",
    description: "手动检查一次更新服务，发现新版本时可打开发布页。",
    keywords: "更新 检查更新 升级 新版本 发布页 update 检查",
  },
  {
    id: "about-auto-update",
    section: "about",
    title: "启动时检查更新",
    description: "启动时自动请求更新服务；关闭后仍可手动检查。",
    keywords: "自动 自动更新 自动检查更新 启动 更新 检查 auto update",
  },
  {
    id: "about-contributors",
    section: "about",
    title: "贡献者",
    description: "查看贡献内容，打开个人主页或 GitHub 贡献者名单。",
    keywords: "贡献者 开发者 作者 团队 致谢 contributors",
  },
  {
    id: "about-sponsors",
    section: "about",
    title: "赞助商",
    description: "查看支持 Glimmer 的赞助商。",
    keywords: "赞助 支持者 致谢 QQ sponsor",
  },
  {
    id: "about-rust-deps",
    section: "about",
    title: "后端依赖 · Rust",
    description: "查看后端使用的 Rust 依赖与分组。",
    keywords: "依赖 后端 Rust 开源 组件 第三方库 dependencies",
  },
  {
    id: "about-npm-deps",
    section: "about",
    title: "前端依赖 · npm",
    description: "查看前端使用的 npm 依赖与分组。",
    keywords: "依赖 前端 npm 开源 组件 第三方库 dependencies",
  },
  {
    id: "about-references",
    section: "about",
    title: "参考项目",
    description: "查看架构与算法参考过的启动器项目。",
    keywords: "参考 参考项目 PCL2 HMCL Qomicex 启动器 借鉴 references",
  },
  {
    id: "about-links",
    section: "about",
    title: "项目仓库与问题反馈",
    description: "打开 GitHub 仓库或提交问题反馈。",
    keywords: "反馈 仓库 GitHub issue 问题 链接 源码 关于 feedback",
  },
  {
    id: "settings-reset",
    section: "global",
    title: "恢复默认设置",
    description: "重置启动器设置、主题色与背景图片、网络、Java、内存和日志选项；不删除账户与实例。",
    keywords: "恢复默认 恢复 重置 默认设置 初始化 还原 reset restore 所有设置",
  },
];

function searchSettingsIndex(query: string, mirror: MirrorId | undefined): SettingsIndexEntry[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [];
  const tokens = normalized.split(/\s+/).filter(Boolean);
  const matched: { entry: SettingsIndexEntry; score: number; order: number }[] = [];
  SETTINGS_INDEX.forEach((entry, order) => {
    if (entry.onlyWhenCustomMirror && mirror !== "custom") return;
    const label = entry.section === "global" ? "全局操作" : SECTION_LABEL[entry.section];
    const title = entry.title.toLowerCase();
    const haystack = `${title} ${label.toLowerCase()} ${entry.description.toLowerCase()} ${entry.keywords.toLowerCase()}`;
    if (!tokens.every((token) => haystack.includes(token))) return;
    let score = 0;
    if (title === normalized) score += 100;
    else if (title.includes(normalized)) score += 40;
    if (entry.keywords.toLowerCase().includes(normalized)) score += 15;
    for (const token of tokens) {
      if (title.includes(token)) score += 6;
      if (label.toLowerCase().includes(token)) score += 2;
    }
    matched.push({ entry, score, order });
  });
  matched.sort((left, right) => right.score - left.score || left.order - right.order);
  return matched.map((item) => item.entry);
}

type SavePhase =
  | { kind: "idle" }
  | { kind: "saving" }
  | { kind: "saved" }
  | { kind: "error"; error: string; retryable: boolean };

interface FailedSave {
  target: LauncherSettings;
  error: string;
}

interface RuntimeSaveStatus {
  phase: "idle" | "saving" | "saved" | "error";
  error?: string;
  canRetry?: boolean;
  dirty?: boolean;
}

interface StatusView {
  tone: "muted" | "saving" | "ok" | "warn" | "danger";
  text: string;
  title: string;
  rank: number;
  canRetry: boolean;
  retryTarget: "own" | "java" | "load" | "none";
}

function textOf(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function diffSettings(from: LauncherSettings, to: LauncherSettings): Partial<LauncherSettings> {
  const patch: Partial<LauncherSettings> = {};
  const target = patch as Record<string, unknown>;
  for (const key of Object.keys(to) as (keyof LauncherSettings)[]) {
    if (to[key] !== from[key]) target[key] = to[key];
  }
  return patch;
}

function prefersReducedMotion() {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

export function SettingsPage({ onToast, onBack, onNavigate }: SettingsPageProps) {
  const [concurrency, setConcurrency] = useState(8);
  const [concurrencyDraft, setConcurrencyDraft] = useState<number | null>(null);
  const [microsoftIdDraft, setMicrosoftIdDraft] = useState<string | null>(null);
  const [microsoftIdInvalid, setMicrosoftIdInvalid] = useState(false);
  const [probes, setProbes] = useState<MirrorProbe[]>([]);
  const [probing, setProbing] = useState(() => isDesktop());
  const [probeError, setProbeError] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [active, setActive] = useState<SectionId>(readSection);
  const [settings, setSettings] = useState<LauncherSettings | null>(null);
  const [confirmedSettings, setConfirmedSettings] = useState<LauncherSettings | null>(null);
  const [loadState, setLoadState] = useState<"loading" | "ready" | "error">(() =>
    isDesktop() ? "loading" : "ready"
  );
  const [loadError, setLoadError] = useState("");
  const [layout, setLayout] = useState<LauncherLayout | null>(null);
  const [layoutState, setLayoutState] = useState<"loading" | "ready" | "error">(() =>
    isDesktop() ? "loading" : "ready"
  );
  const [layoutError, setLayoutError] = useState("");
  const [savePhase, setSavePhase] = useState<SavePhase>({ kind: "idle" });
  const [javaStatus, setJavaStatus] = useState<RuntimeSaveStatus | null>(null);
  const [javaRetrySignal, setJavaRetrySignal] = useState(0);
  const [focusTarget, setFocusTarget] = useState<{
    id: string;
    section: SearchSection;
    nonce: number;
  } | null>(null);
  const [appearance, setAppearance] = useState<Appearance>(() => loadAppearance());
  const [resetNonce, setResetNonce] = useState(0);
  const { confirm, dialog: confirmDialog } = useConfirm();
  const settingsRef = useRef<LauncherSettings | null>(null);
  const confirmedSettingsRef = useRef<LauncherSettings | null>(null);
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const pendingSavesRef = useRef(0);
  const failedSaveRef = useRef<FailedSave | null>(null);
  const mountedRef = useRef(true);
  const loadRequestRef = useRef(0);
  const layoutRequestRef = useRef(0);
  const focusNonceRef = useRef(0);
  const handledFocusRef = useRef(0);
  const bgInputRef = useRef<HTMLInputElement>(null);
  const [probingTranslate, setProbingTranslate] = useState(false);
  const [translateProbe, setTranslateProbe] = useState<{ ok: boolean; text: string } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const probeIconRef = useRef<SVGSVGElement>(null);

  const updateAppearance = (patch: Partial<Appearance>) => {
    const next = { ...appearance, ...patch };
    setAppearance(next);
    saveAppearance(next);
  };

  const pickBackground = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      const background = await readBackgroundFile(file);
      if (!mountedRef.current) return;
      updateAppearance({ background });
      onToast("背景图片已更新");
    } catch (error) {
      if (mountedRef.current) onToast(error instanceof Error ? error.message : String(error));
    }
  };

  const fetchSettings = useCallback(async () => {
    if (!isDesktop()) return;
    const requestId = ++loadRequestRef.current;
    try {
      const loaded = await downloadApi.getSettings();
      if (requestId !== loadRequestRef.current || !mountedRef.current) return;
      settingsRef.current = loaded;
      confirmedSettingsRef.current = loaded;
      setSettings(loaded);
      setConfirmedSettings(loaded);
      setLoadState("ready");
      setSavePhase({ kind: "saved" });
    } catch (error) {
      if (requestId !== loadRequestRef.current || !mountedRef.current) return;
      setLoadState("error");
      setLoadError(textOf(error));
      setSavePhase({ kind: "idle" });
    }
  }, []);

  const fetchLayout = useCallback(async () => {
    if (!isDesktop()) return;
    const requestId = ++layoutRequestRef.current;
    try {
      const loaded = await downloadApi.launcherLayout();
      if (requestId !== layoutRequestRef.current || !mountedRef.current) return;
      setLayout(loaded);
      setLayoutState("ready");
    } catch (error) {
      if (requestId !== layoutRequestRef.current || !mountedRef.current) return;
      setLayoutState("error");
      setLayoutError(textOf(error));
    }
  }, []);

  const retryLoadSettings = () => {
    setLoadState("loading");
    setLoadError("");
    void fetchSettings();
  };

  const retryLoadLayout = () => {
    setLayoutState("loading");
    setLayoutError("");
    void fetchLayout();
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadRequestRef.current += 1;
      layoutRequestRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (!isDesktop()) return;
    const timer = window.setTimeout(() => {
      void fetchSettings();
      void fetchLayout();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [fetchSettings, fetchLayout]);

  const updateSettingsDraft = (patch: Partial<LauncherSettings>) => {
    const base = settingsRef.current;
    if (!base) return;
    const next = { ...base, ...patch };
    settingsRef.current = next;
    setSettings(next);
    setSavePhase((phase) =>
      phase.kind === "error" && phase.retryable ? { ...phase, retryable: false } : phase
    );
  };

  // 连续修改逐次落盘，每次都在上一次结果上合并；失败时回退到最近一次后端确认的值。
  const persist = (patch: Partial<LauncherSettings>): Promise<boolean> => {
    const base = settingsRef.current;
    if (!base) {
      onToast("设置尚未加载完成，请稍后重试", "error");
      return Promise.resolve(false);
    }
    const next = { ...base, ...patch };
    settingsRef.current = next;
    setSettings(next);
    failedSaveRef.current = null;
    pendingSavesRef.current += 1;
    setSavePhase({ kind: "saving" });

    const run = saveQueueRef.current.then(async () => {
      try {
        const saved = await downloadApi.saveSettings(next);
        confirmedSettingsRef.current = saved;
        if (mountedRef.current) setConfirmedSettings(saved);
        pendingSavesRef.current = Math.max(0, pendingSavesRef.current - 1);
        if (settingsRef.current === next) {
          settingsRef.current = saved;
          if (mountedRef.current) setSettings(saved);
        }
        if (pendingSavesRef.current === 0) {
          failedSaveRef.current = null;
          if (mountedRef.current) setSavePhase({ kind: "saved" });
        }
        return true;
      } catch (error) {
        const message = textOf(error);
        const rolledBack = settingsRef.current === next;
        if (rolledBack) {
          const rollback = confirmedSettingsRef.current ?? base;
          settingsRef.current = rollback;
          if (mountedRef.current) setSettings(rollback);
        }
        pendingSavesRef.current = Math.max(0, pendingSavesRef.current - 1);
        if (pendingSavesRef.current === 0) {
          if (rolledBack) failedSaveRef.current = { target: next, error: message };
          if (mountedRef.current) {
            setSavePhase({ kind: "error", error: message, retryable: rolledBack });
          }
        }
        onToast(message, "error");
        return false;
      }
    });
    saveQueueRef.current = run.then(() => undefined);
    return run;
  };

  const retrySave = () => {
    const failed = failedSaveRef.current;
    const current = settingsRef.current;
    const confirmed = confirmedSettingsRef.current;
    if (!failed || pendingSavesRef.current > 0 || !current || current !== confirmed) return;
    const patch = diffSettings(current, failed.target);
    failedSaveRef.current = null;
    if (Object.keys(patch).length === 0) {
      setSavePhase({ kind: "saved" });
      return;
    }
    void persist(patch);
  };

  const requestProbe = useCallback(
    () =>
      downloadApi
        .probeMirrors()
        .then((result) => {
          if (mountedRef.current) setProbes(Array.isArray(result) ? result : []);
        })
        .catch((error) => {
          if (mountedRef.current) setProbeError(textOf(error));
        })
        .finally(() => {
          if (mountedRef.current) setProbing(false);
        }),
    []
  );

  useEffect(() => {
    if (!isDesktop()) return;
    void requestProbe();
  }, [requestProbe]);

  const runProbe = () => {
    setProbing(true);
    setProbeError("");
    void requestProbe();
  };

  useLayoutEffect(() => {
    const icon = probeIconRef.current;
    if (!icon) return;
    gsap.killTweensOf(icon);
    if (!probing || prefersReducedMotion()) {
      gsap.set(icon, { rotate: 0 });
      return;
    }

    const spin = gsap.to(icon, {
      rotate: 360,
      duration: 1,
      ease: "none",
      repeat: -1,
      transformOrigin: "50% 50%",
    });

    return () => {
      spin.kill();
      gsap.set(icon, { rotate: 0 });
    };
  }, [probing]);

  const resetSettings = async () => {
    const ok = await confirm({
      title: "恢复默认设置",
      message: "会重置启动器设置、外观、下载与网络、Java、内存和日志选项，并清空自定义微软登录应用 ID。已安装实例和账户会保留，微软账户可能需要重新登录。",
      confirmLabel: "恢复默认",
      danger: true,
    });
    if (!ok || !mountedRef.current) return;
    const saved = await persist({
      mirror: "bmclapi",
      customMirror: "",
      autoMirror: true,
      connections: 32,
      verifyFiles: false,
      javaPath: "",
      username: "Player",
      memoryMb: 4096,
      memoryAuto: true,
      jvmGc: "auto",
      javaArgs: "",
      listMode: "paged",
      language: "zh",
      translateApi: "mymemory",
      errorReport: true,
      telemetry: false,
      logLevel: "info",
      proxyMode: "auto",
      proxyUrl: "",
      curseforgeApiKey: "",
      microsoftClientId: "",
      isolated: true,
    });
    if (!saved || !mountedRef.current) return;
    setConcurrencyDraft(null);
    setMicrosoftIdDraft(null);
    setMicrosoftIdInvalid(false);
    const defaults: Appearance = { accent: DEFAULT_ACCENT, background: "" };
    setAppearance(defaults);
    saveAppearance(defaults);
    setTranslateProbe(null);
    setResetNonce((value) => value + 1);
    onToast("已恢复默认设置");
  };

  const resetAppearance = async () => {
    const ok = await confirm({
      title: "恢复默认外观",
      message: "将主题色恢复为默认绿色，并清除自定义背景图片。仅重置外观（主题色与背景图片），不会修改启动器、Java、网络等其他设置。",
      confirmLabel: "恢复默认外观",
    });
    if (!ok || !mountedRef.current) return;
    const defaults: Appearance = { accent: DEFAULT_ACCENT, background: "" };
    setAppearance(defaults);
    saveAppearance(defaults);
    onToast("已恢复默认外观");
  };

  const testTranslate = async () => {
    if (!isDesktop()) {
      onToast("测试翻译需在桌面窗口中运行");
      return;
    }
    setProbingTranslate(true);
    setTranslateProbe(null);
    try {
      const started = performance.now();
      const out = await downloadApi.translateText(
        "A lightweight rendering optimization mod that improves frame times on low-end GPUs."
      );
      const cost = Math.round(performance.now() - started);
      if (!mountedRef.current) return;
      setTranslateProbe({ ok: true, text: `${out}（${cost} ms）` });
    } catch (error) {
      if (!mountedRef.current) return;
      setTranslateProbe({
        ok: false,
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      if (mountedRef.current) setProbingTranslate(false);
    }
  };

  const openLogs = async () => {
    if (!isDesktop()) {
      onToast("打开日志目录需在桌面窗口中运行");
      return;
    }
    const dir = settings?.gameDir?.trim();
    if (!dir) return;
    try {
      await downloadApi.openPath(`${dir.replace(/[\\/]+$/, "")}\\logs`);
    } catch (error) {
      if (mountedRef.current) onToast(textOf(error));
    }
  };

  const openConfig = async () => {
    if (!isDesktop()) {
      onToast("打开配置目录需在桌面窗口中运行");
      return;
    }
    const dir = layout?.configDir?.trim();
    if (!dir) return;
    try {
      await downloadApi.openPath(dir);
    } catch (error) {
      if (mountedRef.current) onToast(textOf(error), "error");
    }
  };

  const openGameDir = async () => {
    if (!isDesktop()) return;
    try {
      await downloadApi.openGameDir();
    } catch (error) {
      if (mountedRef.current) onToast(textOf(error), "error");
    }
  };

  const commitMicrosoftId = (value: string) => {
    const id = value.trim();
    if (id && (!MICROSOFT_CLIENT_ID.test(id) || !/[1-9a-f]/i.test(id))) {
      setMicrosoftIdInvalid(true);
      return;
    }
    setMicrosoftIdInvalid(false);
    setMicrosoftIdDraft(null);
    if (settingsRef.current && id !== settingsRef.current.microsoftClientId) {
      void persist({ microsoftClientId: id });
    }
  };

  const commitConcurrency = () => {
    const draft = concurrencyDraft;
    setConcurrencyDraft(null);
    if (draft === null) return;
    setConcurrency(draft);
    if (draft === confirmedSettingsRef.current?.connections) return;
    void persist({ connections: draft });
  };

  useEffect(() => {
    const sync = () => {
      const next = readSection();
      if (next !== "java") setJavaStatus(null);
      setActive(next);
    };
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);

  useEffect(() => {
    if (readSection() !== active) window.location.hash = `settings/${active}`;
  }, [active]);

  useEffect(() => {
    rootRef.current?.closest(".main")?.scrollTo({ top: 0 });
  }, [active]);

  const lastSection = useRef(active);
  useLayoutEffect(() => {
    if (lastSection.current === active) return;
    lastSection.current = active;
    const panel = rootRef.current?.querySelector(".settings");
    if (!panel || prefersReducedMotion()) return;
    const tween = gsap.fromTo(panel, { opacity: 0.65 }, {
      opacity: 1, duration: 0.18, ease: "power2.out", clearProps: "opacity",
    });
    return () => {
      tween.revert();
    };
  }, [active]);

  const goTo = (id: SectionId) => {
    if (id !== "java") setJavaStatus(null);
    setActive(id);
  };

  const searching = searchQuery.trim().length > 0;
  const searchResults = useMemo(
    () => searchSettingsIndex(searchQuery, settings?.mirror),
    [searchQuery, settings?.mirror]
  );

  const openSetting = (entry: SettingsIndexEntry) => {
    setSearchQuery("");
    if (entry.section !== "global") goTo(entry.section);
    focusNonceRef.current += 1;
    setFocusTarget({ id: entry.id, section: entry.section, nonce: focusNonceRef.current });
  };

  useEffect(() => {
    const target = focusTarget;
    if (!target || handledFocusRef.current === target.nonce) return;
    handledFocusRef.current = target.nonce;
    let firstFrame = 0;
    let secondFrame = 0;
    let removeTimer = 0;
    let highlighted: HTMLElement | null = null;
    const reveal = () => {
      const root = rootRef.current;
      if (!root) return;
      const element = root.querySelector<HTMLElement>(
        `[data-setting-id="${target.id}"]`
      );
      if (!element) {
        onToast("此设置暂不可用，请检查设置是否加载成功", "error");
        return;
      }
      if (!element.matches("button, input, [tabindex]")) element.tabIndex = -1;
      element.focus({ preventScroll: true });
      const behavior: ScrollBehavior = prefersReducedMotion() ? "auto" : "smooth";
      if (target.section === "global") {
        const main = root.closest<HTMLElement>(".main");
        (main ?? root).scrollTo({ top: 0, behavior });
      } else {
        element.scrollIntoView({ behavior, block: "center", inline: "nearest" });
      }
      highlighted = element;
      element.classList.add("setting-flash");
      removeTimer = window.setTimeout(() => {
        element.classList.remove("setting-flash");
        if (highlighted === element) highlighted = null;
      }, 2200);
    };
    firstFrame = window.requestAnimationFrame(() => {
      secondFrame = window.requestAnimationFrame(reveal);
    });
    return () => {
      window.cancelAnimationFrame(firstFrame);
      window.cancelAnimationFrame(secondFrame);
      window.clearTimeout(removeTimer);
      highlighted?.classList.remove("setting-flash");
    };
  }, [active, focusTarget, onToast]);

  const handlePageKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!searching || event.nativeEvent.isComposing) return;
    const input = event.currentTarget.querySelector<HTMLInputElement>(".settings-search input");
    if (event.key === "Escape") {
      event.preventDefault();
      setSearchQuery("");
      input?.focus();
    } else if (event.key === "Enter" && event.target === input && searchResults.length) {
      event.preventDefault();
      if (!event.repeat) openSetting(searchResults[0]);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const results = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(".settings-search-result"));
      const index = results.findIndex((button) => button === event.target);
      if (!results.length || (index < 0 && event.target !== input)) return;
      event.preventDefault();
      const next = index + (event.key === "ArrowDown" ? 1 : -1);
      (results[next] ?? input)?.focus();
    }
  };

  const concurrencyValue = concurrencyDraft ?? settings?.connections ?? concurrency;

  const fastest = probes
    .filter((probe) => probe.ok)
    .reduce<MirrorProbe | undefined>(
      (best, probe) => (!best || probe.latencyMs < best.latencyMs ? probe : best),
      undefined
    );
  const autoMirror = settings?.autoMirror ?? false;
  const activeMirrorId: MirrorId =
    autoMirror && fastest ? fastest.id : (settings?.mirror ?? "bmclapi");
  const confirmed = confirmedSettings;
  const mirrorDraftDirty = Boolean(
    settings && confirmed && settings.customMirror !== confirmed.customMirror
  );
  const apiKeyDraftDirty = Boolean(
    settings && confirmed && settings.curseforgeApiKey !== confirmed.curseforgeApiKey
  );
  const concurrencyDirty =
    concurrencyDraft !== null &&
    concurrencyDraft !== (confirmed?.connections ?? settings?.connections ?? concurrency);
  const microsoftId = microsoftIdDraft ?? settings?.microsoftClientId ?? "";
  const microsoftIdDirty = microsoftId.trim() !== (settings?.microsoftClientId ?? "");
  const ownDraftDirty = mirrorDraftDirty || apiKeyDraftDirty || concurrencyDirty || microsoftIdDirty;
  const canRetryOwn =
    savePhase.kind === "error" && savePhase.retryable && settings !== null && settings === confirmed;
  const appearanceIsDefault =
    appearance.accent.toLowerCase() === DEFAULT_ACCENT && !appearance.background;
  const activePreset = ACCENT_PRESETS.some(
    (color) => appearance.accent.toLowerCase() === color
  );

  let ownStatus: StatusView | null = null;
  if (loadState === "loading") {
    ownStatus = {
      tone: "muted",
      text: "正在读取设置…",
      title: "正在读取启动器设置",
      rank: 1,
      canRetry: false,
      retryTarget: "none",
    };
  } else if (loadState === "error") {
    ownStatus = {
      tone: "danger",
      text: "读取设置失败",
      title: loadError || "读取设置失败",
      rank: 4,
      canRetry: true,
      retryTarget: "load",
    };
  } else if (savePhase.kind === "saving") {
    ownStatus = {
      tone: "saving",
      text: "正在保存…",
      title: "正在保存设置更改",
      rank: 3,
      canRetry: false,
      retryTarget: "none",
    };
  } else if (savePhase.kind === "error") {
    ownStatus = {
      tone: "danger",
      text: `保存失败：${savePhase.error}`,
      title: savePhase.error,
      rank: 4,
      canRetry: canRetryOwn,
      retryTarget: "own",
    };
  } else if (ownDraftDirty) {
    ownStatus = {
      tone: "warn",
      text: "有未保存的更改",
      title: "草稿尚未提交到后端",
      rank: 2,
      canRetry: false,
      retryTarget: "none",
    };
  } else if (savePhase.kind === "saved") {
    ownStatus = {
      tone: "ok",
      text: "已保存",
      title: "设置已保存到后端",
      rank: 1,
      canRetry: false,
      retryTarget: "none",
    };
  }

  let javaView: StatusView | null = null;
  if (active === "java" && javaStatus) {
    if (javaStatus.phase === "error") {
      javaView = {
        tone: "danger",
        text: `保存失败：${javaStatus.error ?? "未知错误"}`,
        title: javaStatus.error ?? "保存失败",
        rank: 4,
        canRetry: Boolean(javaStatus.canRetry),
        retryTarget: "java",
      };
    } else if (javaStatus.phase === "saving") {
      javaView = {
        tone: "saving",
        text: "正在保存…",
        title: "正在保存 Java 与内存设置",
        rank: 3,
        canRetry: false,
        retryTarget: "none",
      };
    } else if (javaStatus.dirty) {
      javaView = {
        tone: "warn",
        text: "有未保存的更改",
        title: "Java 或内存草稿尚未提交到后端",
        rank: 2,
        canRetry: false,
        retryTarget: "none",
      };
    } else if (javaStatus.phase === "saved") {
      javaView = {
        tone: "ok",
        text: "已保存",
        title: "Java 与内存设置已保存到后端",
        rank: 1,
        canRetry: false,
        retryTarget: "none",
      };
    }
  }
  let status: StatusView | null = ownStatus;
  if (
    javaView &&
    (!status || javaView.rank > status.rank || (javaView.rank === status.rank && javaView.rank >= 3))
  ) {
    status = javaView;
  }
  const handleStatusRetry = () => {
    if (!status?.canRetry) return;
    if (status.retryTarget === "own") retrySave();
    else if (status.retryTarget === "java") setJavaRetrySignal((value) => value + 1);
    else if (status.retryTarget === "load") retryLoadSettings();
  };

  return (
    <div className="page settings-page" ref={rootRef} onKeyDown={handlePageKeyDown}>
      <header className="page-head settings-head">
        <div>
          <BackLink onBack={onBack} />
          <h1 className="page-title">设置</h1>
        </div>
        <div className="head-actions settings-head-actions">
          {status && (
            <div className="settings-save">
              <span
                className={`settings-save-state is-${status.tone}`}
                role={status.tone === "danger" ? "alert" : "status"}
                aria-live={status.tone === "danger" ? "assertive" : "polite"}
                title={status.title}
              >
                {status.tone === "saving" || status.tone === "muted" ? (
                  <LoaderCircle size={13} className="spin" />
                ) : status.tone === "ok" ? (
                  <Check size={13} />
                ) : status.tone === "warn" ? (
                  <Pencil size={13} />
                ) : (
                  <TriangleAlert size={13} />
                )}
                <span className="settings-save-text">{status.text}</span>
              </span>
              {status.canRetry && (
                <button
                  type="button"
                  className="btn outline settings-retry"
                  onClick={handleStatusRetry}
                  title="重试"
                >
                  <RefreshCw size={13} />
                  重试
                </button>
              )}
            </div>
          )}
          <SearchField
            className="settings-search"
            placeholder="搜索设置"
            ariaLabel="搜索设置"
            ariaControls={searching ? "settings-search-results" : undefined}
            ariaExpanded={searching}
            value={searchQuery}
            onChange={setSearchQuery}
          />
          <button
            type="button"
            className="btn plain settings-reset"
            data-setting-id="settings-reset"
            onClick={resetSettings}
            disabled={loadState !== "ready"}
          >
            <RotateCcw size={15} />
            恢复默认
          </button>
        </div>
      </header>

      {searching && (
        <section
          className="card settings-search-panel"
          id="settings-search-results"
          aria-label="设置搜索结果"
        >
          <div className="settings-search-head">
            <h2 className="settings-search-title" aria-live="polite">
              搜索结果 · {searchResults.length} 项
            </h2>
            <button type="button" className="btn plain" onClick={() => setSearchQuery("")}>
              退出搜索
            </button>
          </div>
          {searchResults.length > 0 ? (
            <>
              <ul className="settings-search-list">
                {searchResults.map((entry) => (
                  <li key={entry.id}>
                    <button
                      type="button"
                      className="settings-search-result"
                      onClick={() => openSetting(entry)}
                    >
                      <span className="settings-search-result-head">
                        <span className="settings-search-result-title">{entry.title}</span>
                        <span className="settings-search-section">
                          {entry.section === "global" ? "页头操作" : SECTION_LABEL[entry.section]}
                        </span>
                      </span>
                      <span className="settings-search-result-desc">{entry.description}</span>
                    </button>
                  </li>
                ))}
              </ul>
              <p className="settings-search-tip">
                ↑ ↓ 选择 · Enter 定位 · Esc 退出
              </p>
            </>
          ) : (
            <div className="settings-search-empty" role="status">
              <p className="settings-search-empty-title">
                没有匹配的设置
              </p>
              <p className="settings-search-empty-hint">
                试试以下关键词
              </p>
              <div className="settings-search-suggestions">
                {SEARCH_SUGGESTIONS.map((keyword) => (
                  <button
                    key={keyword}
                    type="button"
                    className="settings-suggestion"
                    onClick={() => setSearchQuery(keyword)}
                  >
                    {keyword}
                  </button>
                ))}
              </div>
            </div>
          )}
        </section>
      )}

      <div className="settings-layout" hidden={searching}>
        <nav className="settings-nav" aria-label="设置分类">
          {SECTIONS.map(({ id, label, Icon }) => (
            <button
              key={id}
              type="button"
              className={`settings-nav-item${active === id ? " on" : ""}`}
              aria-current={active === id ? "page" : undefined}
              onClick={() => goTo(id)}
            >
              <Icon size={16} strokeWidth={1.8} aria-hidden="true" />
              {label}
            </button>
          ))}
        </nav>

        <div className="settings">
          {loadState === "error" && settings === null && (
            <div className="card settings-load-error" role="alert">
              <span className="settings-load-icon">
                <TriangleAlert size={18} />
              </span>
              <div className="settings-load-text">
                <strong>无法读取启动器设置</strong>
                <span>{loadError || "读取启动器设置失败"}</span>
              </div>
              <button
                type="button"
                className="btn outline"
                onClick={retryLoadSettings}
              >
                <RefreshCw size={14} />
                重试
              </button>
            </div>
          )}
          {savePhase.kind === "error" && settings !== null && (
            <div className="card setting-inline-error" role="alert">
              <TriangleAlert size={16} />
              <div className="setting-inline-error-text">
                <strong>保存失败：</strong>
                <span>{savePhase.error}</span>
              </div>
              {canRetryOwn ? (
                <button type="button" className="btn outline" onClick={retrySave}>
                  <RefreshCw size={13} />
                  重试
                </button>
              ) : (
                <span className="setting-inline-error-hint">
                  当前还有未提交的草稿，提交后会自动重新保存
                </span>
              )}
            </div>
          )}
          {active === "appearance" && (
            <section className="card setting-card appearance-card">
              <div className="setting-row" data-setting-id="settings-accent">
                <div className="setting-label">
                  <strong>主题色</strong>
                  <span>自动调整颜色对比度</span>
                </div>
                <div className="setting-control appearance-accent-control">
                  <div className="appearance-colors" role="group" aria-label="主题色预设">
                    {ACCENT_PRESETS.map((color) => {
                      const selected = appearance.accent.toLowerCase() === color;
                      const name = ACCENT_NAMES[color] ?? "自定义";
                      return (
                        <button
                          key={color}
                          type="button"
                          className={`appearance-color${selected ? " on" : ""}`}
                          style={{ background: color }}
                          aria-label={`${name}主题色 ${color}`}
                          aria-pressed={selected}
                          title={`${name} ${color}`}
                          onClick={() => updateAppearance({ accent: color })}
                        >
                          {selected && <Check size={14} strokeWidth={3} aria-hidden="true" />}
                        </button>
                      );
                    })}
                    <input
                      type="color"
                      className={`appearance-color-input${activePreset ? "" : " on"}`}
                      value={appearance.accent}
                      onChange={(event) => updateAppearance({ accent: event.target.value })}
                      aria-label="自定义主题色"
                      title="自定义主题色"
                    />
                    <span className="appearance-current-color num" title="当前主题色">
                      {appearance.accent.toUpperCase()}
                    </span>
                  </div>
                </div>
              </div>
              <div className={appearance.background ? "setting-row setting-row-stack" : "setting-row"} data-setting-id="settings-background">
                <div className="setting-label">
                  <strong>背景图片</strong>
                  {appearance.background && <span>图片已压缩并保存在本机</span>}
                </div>
                <div className="setting-control appearance-bg-control">
                  <div className="appearance-bg-actions">
                    <button
                      type="button"
                      className="btn outline"
                      onClick={() => bgInputRef.current?.click()}
                    >
                      <ImagePlus size={14} />
                      选择图片
                    </button>
                    <input
                      ref={bgInputRef}
                      type="file"
                      accept="image/*"
                      hidden
                      onChange={(event) => void pickBackground(event)}
                    />
                    {appearance.background && (
                      <button
                        type="button"
                        className="btn outline"
                        onClick={() => updateAppearance({ background: "" })}
                        title="移除当前背景图片"
                      >
                        <RotateCcw size={14} />
                        重置背景
                      </button>
                    )}
                  </div>
                  {appearance.background && (
                    <div
                      className="appearance-bg-preview"
                      style={{ backgroundImage: `url("${appearance.background}")` }}
                      role="img"
                      aria-label="当前背景图片预览"
                    />
                  )}
                </div>
              </div>
              <div className="appearance-footer">
                <span>外观即时生效，仅保存在本机。</span>
                <button
                  type="button"
                  className="btn outline"
                  data-setting-id="settings-appearance-reset"
                  onClick={() => void resetAppearance()}
                  disabled={appearanceIsDefault}
                  title={
                    appearanceIsDefault
                      ? "当前已是默认外观"
                      : "恢复默认主题色并清除背景图片"
                  }
                >
                  <RotateCcw size={14} />
                  恢复默认外观
                </button>
              </div>
            </section>
          )}

          {active === "launcher" && loadState !== "error" && (
            <fieldset className="card settings-fieldset settings-launcher" disabled={loadState !== "ready"}>
              <section className="setting-card">
                <div className="setting-card-head">
                  <h2 className="setting-group-title">基础设置</h2>
                  <button
                    type="button"
                    className="btn plain setting-link"
                    onClick={() => onNavigate("versions")}
                  >
                    管理实例
                  </button>
                </div>

                <div className="setting-row" data-setting-id="settings-resource-dir">
                  <div className="setting-label">
                    <strong>实例资源目录</strong>
                    <span>模组、资源包、光影、存档和配置独立存放，原版库与资源共享。</span>
                  </div>
                  <div className="setting-control">
                    <span className="badge">始终独立</span>
                  </div>
                </div>

                <div className="setting-row" data-setting-id="settings-language">
                  <div className="setting-label">
                    <strong>界面语言</strong>
                  </div>
                  <div className="setting-control">
                    <Select
                      value={settings?.language ?? "zh"}
                      options={INTERFACE_LANGUAGES}
                      onChange={(next) => void persist({ language: next as Language })}
                      ariaLabel="界面语言"
                      triggerClassName="setting-select"
                    />
                  </div>
                </div>

                <div className="setting-row" data-setting-id="settings-translate-api">
                  <div className="setting-label">
                    <strong>翻译接口</strong>
                    <span>用于翻译资源简介</span>
                  </div>
                  <div className="setting-control">
                    <Select
                      value={settings?.translateApi ?? "mymemory"}
                      options={TRANSLATE_APIS}
                      onChange={(next) => {
                        setTranslateProbe(null);
                        void persist({ translateApi: next as TranslateApi });
                      }}
                      ariaLabel="翻译接口"
                      triggerClassName="setting-select"
                    />
                    <button
                      type="button"
                      className="btn outline"
                      onClick={() => void testTranslate()}
                      disabled={!isDesktop() || probingTranslate}
                    >
                      {probingTranslate && <LoaderCircle size={14} className="spin" />}
                      {probingTranslate ? "测试中" : "测试"}
                    </button>
                  </div>
                </div>

                {translateProbe && (
                  <p
                    className={`translate-probe${translateProbe.ok ? "" : " error"}`}
                    role={translateProbe.ok ? "status" : "alert"}
                  >
                    {translateProbe.text}
                  </p>
                )}

                <div className="setting-row setting-row-stack" data-setting-id="settings-microsoft-client-id">
                  <div className="setting-label">
                    <strong>
                      微软登录应用 ID
                      {microsoftIdDirty && <em className="setting-draft-flag">有未保存的更改</em>}
                    </strong>
                    <span id="microsoft-id-hint">
                      仅填应用的客户端 ID，请勿填写密钥。留空使用预设值（如有），更换后需重新登录。
                    </span>
                  </div>
                  <div
                    className="setting-control"
                    onBlur={(event) => {
                      if (event.currentTarget.contains(event.relatedTarget)) return;
                      if (microsoftIdDraft !== null) commitMicrosoftId(microsoftIdDraft);
                    }}
                  >
                    <input
                      className="input setting-input"
                      value={microsoftId}
                      disabled={!settings}
                      placeholder="应用程序（客户端）ID"
                      aria-label="微软登录应用 ID"
                      aria-describedby={microsoftIdInvalid ? "microsoft-id-error" : "microsoft-id-hint"}
                      aria-invalid={microsoftIdInvalid}
                      autoComplete="off"
                      spellCheck={false}
                      onChange={(event) => {
                        setMicrosoftIdDraft(event.target.value);
                        setMicrosoftIdInvalid(false);
                      }}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" && !event.nativeEvent.isComposing) event.currentTarget.blur();
                      }}
                    />
                    <button
                      type="button"
                      className="btn outline"
                      disabled={!microsoftId && !settings?.microsoftClientId}
                      onClick={() => commitMicrosoftId("")}
                    >
                      清空
                    </button>
                  </div>
                  {microsoftIdInvalid && (
                    <div className="setting-note danger" id="microsoft-id-error" role="alert">
                      应用 ID 未保存。请输入 8-4-4-4-12 格式的非全零十六进制 ID，或清空此项。
                    </div>
                  )}
                </div>

                <div className="setting-row" data-setting-id="settings-error-report">
                  <div className="setting-label">
                    <strong>保留完整错误输出</strong>
                    <span>启动失败时记录完整 stderr</span>
                  </div>
                  <div className="setting-control">
                    <Toggle
                      checked={settings?.errorReport ?? true}
                      onChange={(next) => void persist({ errorReport: next })}
                      label="保留完整错误输出"
                    />
                  </div>
                </div>
              </section>

              <section className="setting-card">
                <h2 className="setting-group-title">目录</h2>
                {layoutState === "error" && (
                  <div className="setting-sub-alert" role="alert">
                    <TriangleAlert size={15} />
                    <span>目录信息读取失败：{layoutError || "未知错误"}</span>
                    <button
                      type="button"
                      className="btn outline"
                      onClick={retryLoadLayout}
                    >
                      <RefreshCw size={13} />
                      重试
                    </button>
                  </div>
                )}

                <div className="setting-row setting-row-stack" data-setting-id="settings-game-dir">
                  <div className="setting-label">
                    <strong>实例目录</strong>
                    <span>存放版本、库和游戏资源</span>
                  </div>
                  <div className="setting-control">
                    <div className="path" title={settings?.gameDir}>
                      {settings?.gameDir || (loadState === "loading" ? "读取中" : "读取失败")}
                    </div>
                    <span
                      className={`badge${layoutState === "ready" && layout?.portableGame ? " accent" : ""}`}
                    >
                      {layoutState === "error"
                        ? "未知"
                        : layout
                          ? layout.portableGame
                            ? "便携"
                            : "系统"
                          : "读取中"}
                    </span>
                    <button
                      type="button"
                      className="btn outline"
                      onClick={() => void openGameDir()}
                      disabled={!isDesktop() || loadState !== "ready"}
                    >
                      <FolderOpen size={14} />
                      打开
                    </button>
                  </div>
                </div>

                <div className="setting-row setting-row-stack" data-setting-id="settings-config-dir">
                  <div className="setting-label">
                    <strong>配置目录</strong>
                    <span>存放设置和账户。程序旁有 Glimmer 目录时使用便携布局。</span>
                  </div>
                  <div className="setting-control">
                    <div className="path" title={layout?.configDir}>
                      {layout?.configDir ||
                        (layoutState === "error"
                          ? "读取失败"
                          : layoutState === "loading"
                            ? "读取中"
                            : "不可用")}
                    </div>
                    <span
                      className={`badge${layoutState === "ready" && layout?.portableConfig ? " accent" : ""}`}
                    >
                      {layoutState === "error"
                        ? "未知"
                        : layout
                          ? layout.portableConfig
                            ? "便携"
                            : "系统"
                          : "读取中"}
                    </span>
                    <button
                      type="button"
                      className="btn outline"
                      onClick={() => void openConfig()}
                      disabled={
                        !isDesktop() || layoutState !== "ready" || !layout?.configDir
                      }
                    >
                      <FolderOpen size={14} />
                      打开
                    </button>
                  </div>
                </div>
              </section>

              <section className="setting-card">
                <h2 className="setting-group-title">下载与网络</h2>

                <div className="setting-head" data-setting-id="settings-mirror">
                  <div className="setting-label">
                    <strong>下载源</strong>
                    <span>用于下载版本清单、客户端和资源</span>
                  </div>
                  <button
                    type="button"
                    className="btn outline src-probe"
                    onClick={() => void runProbe()}
                    disabled={!isDesktop() || probing}
                    title="重新检测下载源延迟"
                  >
                    <RefreshCw size={14} ref={probeIconRef} />
                    {probing ? "检测中" : "重新检测"}
                  </button>
                </div>

                <div className="src-list">
                  {SOURCE_ITEMS.map(({ id, label, sub }) => {
                    const probe = probes.find((item) => item.id === id);
                    const current = activeMirrorId === id;

                    return (
                      <button
                        key={id}
                        type="button"
                        className={`src-option${current ? " on" : ""}`}
                        aria-pressed={current}
                        onClick={() => void persist({ mirror: id, autoMirror: false })}
                      >
                        <span className="src-name">{label}</span>
                        <span className={`src-ms ${latencyTone(probe)}`}>
                          {probing && !probe ? "检测中" : latencyText(probe)}
                        </span>
                        <span className="src-sub">{sub}</span>
                      </button>
                    );
                  })}
                </div>

                {probeError && (
                  <div className="setting-note danger" role="alert">
                    检测失败：{probeError}
                  </div>
                )}

                <div className="setting-row" data-setting-id="settings-auto-mirror">
                  <div className="setting-label">
                    <strong>自动选择最快下载源</strong>
                    <span>启动时与切换设置后重新检测延迟，忽略上方的固定选择</span>
                  </div>
                  <div className="setting-control">
                    <Toggle
                      checked={settings?.autoMirror ?? false}
                      onChange={(next) => {
                        void persist({ autoMirror: next }).then((saved) => {
                          if (saved && next) runProbe();
                        });
                      }}
                      label="自动选择最快下载源"
                    />
                  </div>
                </div>

                {settings?.mirror === "custom" && (
                  <div className="setting-row" data-setting-id="settings-custom-mirror">
                    <div className="setting-label">
                      <strong>
                        自定义源地址
                        {mirrorDraftDirty && (
                          <em className="setting-draft-flag">有未保存的更改</em>
                        )}
                      </strong>
                      <span>按 BMCLAPI 路径规则拼接，留空则回退到 BMCLAPI</span>
                    </div>
                    <div className="setting-control">
                      <input
                        className="input"
                        value={settings.customMirror}
                        placeholder="https://bmclapi2.bangbang93.com"
                        aria-label="自定义源地址"
                        autoComplete="off"
                        spellCheck={false}
                        onChange={(event) => {
                          const value = event.target.value;
                          updateSettingsDraft({ customMirror: value });
                        }}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") event.currentTarget.blur();
                        }}
                        onBlur={() => {
                          if (confirmedSettingsRef.current?.customMirror === settingsRef.current?.customMirror) return;
                          void persist({}).then((saved) => {
                            if (saved) runProbe();
                          });
                        }}
                      />
                    </div>
                  </div>
                )}

                <div className="setting-row" data-setting-id="settings-community-mirror">
                  <div className="setting-label">
                    <strong>社区资源镜像</strong>
                    <span>
                      Modrinth / CurseForge 自动在官方与 MCIM 国内镜像之间切换，无需开启代理
                    </span>
                  </div>
                  <div className="setting-control">
                    <span className="mirror-badge">
                      <Globe size={13} />
                      已启用
                    </span>
                  </div>
                </div>

                <div className="setting-row" data-setting-id="settings-curseforge-key">
                  <div className="setting-label">
                    <strong>
                      CurseForge API Key
                      {apiKeyDraftDirty && (
                        <em className="setting-draft-flag">有未保存的更改</em>
                      )}
                    </strong>
                    <span>可选：填写后直连 CurseForge；留空使用 MCIM 公共镜像，搜索与整合包下载仍可用</span>
                  </div>
                  <div className="setting-control">
                    <input
                      className="input"
                      type="password"
                      value={settings?.curseforgeApiKey ?? ""}
                      placeholder="留空使用 MCIM 公共镜像"
                      aria-label="CurseForge API Key"
                      autoComplete="off"
                      spellCheck={false}
                      onChange={(event) => {
                        const value = event.target.value;
                        updateSettingsDraft({ curseforgeApiKey: value });
                      }}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") event.currentTarget.blur();
                      }}
                      onBlur={() => {
                        if (confirmedSettingsRef.current?.curseforgeApiKey === settingsRef.current?.curseforgeApiKey) return;
                        void persist({});
                      }}
                    />
                  </div>
                </div>

                <div className="setting-row" data-setting-id="settings-concurrency">
                  <div className="setting-label">
                    <strong>
                      并发下载数
                      {concurrencyDirty && (
                        <em className="setting-draft-flag">有未保存的更改</em>
                      )}
                    </strong>
                    <span>1–32 个任务，松开滑块或移开焦点后保存</span>
                  </div>
                  <div className="setting-control">
                    <input
                      type="range"
                      min={CONCURRENCY_MIN}
                      max={CONCURRENCY_MAX}
                      value={concurrencyValue}
                      aria-label="并发下载数"
                      aria-valuetext={`${concurrencyValue} 个并发下载`}
                      onChange={(event) => setConcurrencyDraft(Number(event.target.value))}
                      onPointerUp={commitConcurrency}
                      onPointerCancel={commitConcurrency}
                      onKeyUp={(event) => {
                        if (
                          event.key.startsWith("Arrow") ||
                          ["Home", "End", "PageUp", "PageDown"].includes(event.key)
                        ) {
                          commitConcurrency();
                        }
                      }}
                      onBlur={commitConcurrency}
                    />
                    <span className="range-value num">{concurrencyValue}</span>
                  </div>
                </div>

                <div className="setting-row" data-setting-id="settings-verify">
                  <div className="setting-label">
                    <strong>校验策略</strong>
                    <span>下载完成后按 SHA1 复核文件的完整性</span>
                  </div>
                  <div className="setting-control">
                    <Toggle
                      checked={settings?.verifyFiles ?? false}
                      onChange={(next) => void persist({ verifyFiles: next })}
                      label="校验策略：下载完成后按 SHA1 复核文件"
                    />
                  </div>
                </div>

                <div className="setting-row" data-setting-id="settings-list-mode">
                  <div className="setting-label">
                    <strong>列表加载方式</strong>
                    <span>应用于下载中心和社区资源</span>
                  </div>
                  <div className="setting-control">
                    <Segmented
                      value={settings?.listMode === "infinite" ? "infinite" : "paged"}
                      options={LIST_MODES}
                      onChange={(next) => void persist({ listMode: next })}
                      ariaLabel="列表加载方式"
                    />
                  </div>
                </div>
              </section>
            </fieldset>
          )}

          {active === "java" && loadState !== "error" && (
            <JavaRuntimePanel
              key={resetNonce}
              onToast={onToast}
              onSaveStatusChange={setJavaStatus}
              retrySignal={javaRetrySignal}
            />
          )}

          {active === "logs" && loadState !== "error" && (
            <fieldset className="settings-fieldset" disabled={loadState !== "ready"}>
              <section className="card setting-card">
                <div className="setting-row" data-setting-id="settings-log-level">
                  <div className="setting-label">
                    <strong>日志等级</strong>
                    <span>默认记录到「信息」级别</span>
                  </div>
                  <div className="setting-control">
                    <Select
                      value={settings?.logLevel ?? "info"}
                      options={LOG_LEVELS}
                      onChange={(next) => void persist({ logLevel: next as LogLevel })}
                      ariaLabel="日志等级"
                      triggerClassName="setting-select"
                    />
                  </div>
                </div>

                <div className="setting-row" data-setting-id="settings-telemetry">
                  <div className="setting-label">
                    <strong>匿名启动统计</strong>
                    <span>
                      开启后每次成功启动向自建更新服务发送一次无载荷计数请求，不包含账户、实例、文件或日志内容；默认关闭
                    </span>
                  </div>
                  <div className="setting-control">
                    <Toggle
                      checked={settings?.telemetry ?? false}
                      onChange={(next) => void persist({ telemetry: next })}
                      label="匿名启动统计"
                    />
                  </div>
                </div>

                <div className="setting-row" data-setting-id="settings-game-logs">
                  <div className="setting-label">
                    <strong>游戏日志</strong>
                    <span>启动输出写入实例目录下的 logs 文件夹</span>
                  </div>
                  <div className="setting-control">
                    <button
                      type="button"
                      className="btn outline"
                      onClick={() => void openLogs()}
                      disabled={!isDesktop() || loadState !== "ready"}
                    >
                      <FolderOpen size={14} />
                      打开目录
                    </button>
                  </div>
                </div>
              </section>
            </fieldset>
          )}

          {active === "about" && <AboutPanel onToast={onToast} />}
        </div>
      </div>
      {confirmDialog}
    </div>
  );
}
