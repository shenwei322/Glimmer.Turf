import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import gsap from "gsap";
import {
  ArrowUp,
  BookOpen,
  Box,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  Database,
  Download,
  ExternalLink,
  Globe,
  Heart,
  ListChecks,
  Package,
  Palette,
  Puzzle,
  RefreshCw,
  SlidersHorizontal,
  Sun,
} from "lucide-react";
import { BackLink } from "../components/BackLink";
import { DownloadTasks } from "../components/DownloadTasks";
import { GameDownloadFlow } from "../components/GameDownloadFlow";
import { EmptyState } from "../components/EmptyState";
import { ErrorState } from "../components/ErrorState";
import { SearchField } from "../components/SearchField";
import { Modal } from "../components/Modal";
import {
  ResourceInstallDialog,
  type InstallRequest,
  type PackInstallRequest,
} from "../components/ResourceInstallDialog";
import { Select } from "../components/Select";
import { open } from "@tauri-apps/plugin-dialog";
import type { DownloadKind } from "../data";
import { categoryZh, projectZh } from "../lib/resource-zh";
import { isAprilFoolsVersionId, type VersionGroup } from "../lib/version-block";
import {
  ensureDownloadCenterStarted,
  failDownloadTask,
  registerDownloadTask,
  type DownloadGroupKey,
} from "../lib/downloadTasks";
import {
  downloadApi,
  formatBytes,
  formatCount,
  formatRelative,
  isDesktop,
  loaderLabel,
  openExternal,
  primaryFileOf,
  versionRange,
  projectDetail,
  projectVersions as loadProjectVersions,
  searchProjects,
  searchMcmodProjects,
  mergeMcmodHits,
  watchProgress,
  type InstalledVersion,
  type LauncherSettings,
  type ManifestView,
  type ProjectDetail,
  type ProjectFile,
  type ProjectHit,
  type ProjectVersion,
  type ProjectZh,
  type SearchFilters,
  type SearchSort,
  type VersionEntry,
} from "../lib/download";

const LOADER_DISPLAY: Record<string, string> = {
  minecraft: "Minecraft",
  fabric: "Fabric",
  forge: "Forge",
  neoforge: "NeoForge",
  quilt: "Quilt",
  optifine: "OptiFine",
  liteloader: "LiteLoader",
};

const KIND_LABEL: Record<DownloadKind, string> = {
  game: "原版游戏",
  mod: "Mod",
  modpack: "整合包",
  datapack: "数据包",
  resourcepack: "资源包",
  shader: "光影包",
};

const RESOURCE_KINDS: { value: DownloadKind; label: string; Icon: typeof Box }[] = [
  { value: "mod", label: "Mod", Icon: Puzzle },
  { value: "modpack", label: "整合包", Icon: Package },
  { value: "datapack", label: "数据包", Icon: Database },
  { value: "resourcepack", label: "资源包", Icon: Palette },
  { value: "shader", label: "光影包", Icon: Sun },
];

type DownloadView = "tasks" | DownloadKind;

function downloadViewFromHash(): DownloadView {
  const [, view] = window.location.hash.replace(/^#\/?/, "").split("/");
  if (view === "game") return view;
  return RESOURCE_KINDS.find(({ value }) => value === view)?.value ?? "tasks";
}

function openDownloadView(view: DownloadView) {
  window.location.hash = view === "tasks" ? "download" : `download/${view}`;
}

/// 任务队列只带版本号与实例名，类别与游戏版本在发起下载时登记。
const KIND_GROUP: Record<DownloadKind, DownloadGroupKey> = {
  game: "game",
  mod: "mod",
  modpack: "modpack",
  datapack: "datapack",
  resourcepack: "resourcepack",
  shader: "shader",
};

const KIND_EMPTY: Record<DownloadKind, string> = {
  game: "没有匹配的游戏版本",
  mod: "没有匹配的 Mod",
  resourcepack: "没有匹配的资源包",
  shader: "没有匹配的光影",
  modpack: "没有匹配的整合包",
  datapack: "没有匹配的数据包",
};

const KIND_DIR: Record<DownloadKind, string> = {
  game: "",
  mod: "mods",
  resourcepack: "resourcepacks",
  shader: "shaderpacks",
  modpack: "modpacks",
  datapack: "datapacks",
};

/// 与 Modrinth 的 `categories` facet 取值一致。
const CATEGORIES: Record<string, { value: string; label: string }[]> = {
  mod: [
    { value: "", label: "全部" },
    { value: "optimization", label: "优化" },
    { value: "technology", label: "科技" },
    { value: "magic", label: "魔法" },
    { value: "adventure", label: "冒险" },
    { value: "decoration", label: "装饰" },
    { value: "worldgen", label: "世界生成" },
    { value: "utility", label: "工具" },
    { value: "storage", label: "存储" },
    { value: "equipment", label: "装备" },
    { value: "mobs", label: "生物" },
    { value: "library", label: "前置库" },
  ],
  modpack: [
    { value: "", label: "全部" },
    { value: "adventure", label: "冒险" },
    { value: "technology", label: "科技" },
    { value: "magic", label: "魔法" },
    { value: "optimization", label: "优化" },
    { value: "kitchen-sink", label: "综合" },
    { value: "quests", label: "任务" },
    { value: "multiplayer", label: "多人" },
  ],
  resourcepack: [
    { value: "", label: "全部" },
    { value: "realistic", label: "写实" },
    { value: "simplistic", label: "简约" },
    { value: "themed", label: "主题" },
    { value: "cartoon", label: "卡通" },
    { value: "fantasy", label: "幻想" },
    { value: "medieval", label: "中世纪" },
    { value: "modern", label: "现代" },
    { value: "fonts", label: "字体" },
  ],
  shader: [
    { value: "", label: "全部" },
    { value: "realistic", label: "写实" },
    { value: "fantasy", label: "幻想" },
    { value: "cartoon", label: "卡通" },
    { value: "semi-realistic", label: "半写实" },
    { value: "vanilla-like", label: "原版风" },
  ],
  datapack: [
    { value: "", label: "全部" },
    { value: "adventure", label: "冒险" },
    { value: "technology", label: "科技" },
    { value: "utility", label: "工具" },
    { value: "worldgen", label: "世界生成" },
    { value: "mobs", label: "生物" },
  ],
};

const LOADER_FILTERS: Record<string, { value: string; label: string }[]> = {
  mod: [
    { value: "", label: "全部加载器" },
    { value: "fabric", label: "Fabric" },
    { value: "forge", label: "Forge" },
    { value: "neoforge", label: "NeoForge" },
    { value: "quilt", label: "Quilt" },
  ],
  modpack: [
    { value: "", label: "全部加载器" },
    { value: "fabric", label: "Fabric" },
    { value: "forge", label: "Forge" },
    { value: "neoforge", label: "NeoForge" },
    { value: "quilt", label: "Quilt" },
  ],
};

const SORTS: { value: SearchSort; label: string }[] = [
  { value: "relevance", label: "相关度" },
  { value: "downloads", label: "下载量" },
  { value: "follows", label: "关注数" },
  { value: "newest", label: "最新发布" },
  { value: "updated", label: "最近更新" },
];

const SIDE_FILTERS: { value: string; label: string }[] = [
  { value: "", label: "不限" },
  { value: "required", label: "必需" },
  { value: "optional", label: "可选" },
  { value: "unsupported", label: "不支持" },
];

const PAGE_SIZE = 20;

function groupOf(version: VersionEntry): VersionGroup {
  if (isAprilFoolsVersionId(version.id)) return "april";
  if (version.kind === "快照") {
    return version.releaseTime.slice(5, 10) === "04-01" ? "april" : "snapshot";
  }
  if (version.kind.startsWith("旧版")) return "ancient";
  return Number(version.releaseTime.slice(0, 4)) < 2011 ? "ancient" : "release";
}

function errorText(error: unknown) {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  return "操作失败";
}

function prefersReducedMotion() {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function plainText(markdown: string) {
  // CurseForge 的描述是 HTML。手写实体表会被 &#10;、&amp;gt; 这类双重转义绕过，
  // 交给 DOMParser 解实体并剥标签，再按 markdown 规则收尾。
  const text = markdown.includes("<")
    ? (() => {
        const doc = new DOMParser().parseFromString(markdown, "text/html");
        doc.querySelectorAll("br").forEach((node) => node.replaceWith("\n"));
        doc.querySelectorAll("li").forEach((node) => node.prepend("· "));
        doc
          .querySelectorAll("p, div, li, h1, h2, h3, h4, h5, h6, tr")
          .forEach((node) => node.append("\n"));
        return doc.body.textContent ?? "";
      })()
    : markdown;

  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^[ \t]*>[ \t]?/gm, "")
    .replace(/[#*_`~|]/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function joinPath(base: string, name: string) {
  return `${base.replace(/[\\/]+$/, "")}/${name}`;
}

function fileOf(version: ProjectVersion): ProjectFile | null {
  const file = primaryFileOf(version);
  if (!file) return null;
  return {
    url: file.url,
    fileName: file.fileName,
    sha1: file.sha1,
    size: file.size,
    versionNumber: version.versionNumber,
    gameVersions: version.gameVersions,
  };
}

const SKELETON_ROWS = 6;

interface SkeletonFrameProps {
  label: string;
  className?: string;
  children: ReactNode;
}

/// 骨架块靠 GSAP 呼吸，不再使用转圈图标；加载语义交给读屏器的 label。
function SkeletonFrame({ label, className, children }: SkeletonFrameProps) {
  const frameRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const root = frameRef.current;
    if (!root) return;
    if (prefersReducedMotion()) return;

    const blocks = root.querySelectorAll(".dl-skel");
    const tween = gsap.fromTo(
      blocks,
      { opacity: 0.5 },
      { opacity: 1, duration: 0.5, ease: "power2.inOut", repeat: -1, yoyo: true, stagger: 0.04 }
    );

    return () => {
      tween.kill();
      gsap.set(blocks, { clearProps: "opacity" });
    };
  }, []);

  return (
    <div
      className={`dl-skel-frame${className ? ` ${className}` : ""}`}
      ref={frameRef}
      role="status"
      aria-live="polite"
      aria-busy="true"
    >
      <span className="dl-skel-sr">{label}</span>
      {children}
    </div>
  );
}

function ProjectListSkeleton() {
  return (
    <SkeletonFrame className="dl-skel-list" label="正在搜索资源">
      <div className="row-list" aria-hidden="true">
        {Array.from({ length: SKELETON_ROWS - 1 }, (_, index) => (
          <div className="row dl-card dl-skel-row" key={index}>
            <span className="dl-skel dl-skel-mark" />
            <div className="dl-skel-lines">
              <span className="dl-skel dl-skel-title" />
              <span className="dl-skel dl-skel-sub" />
              <span className="dl-skel dl-skel-meta" />
            </div>
            <span className="dl-skel dl-skel-pill" />
          </div>
        ))}
      </div>
    </SkeletonFrame>
  );
}

function ProjectDetailSkeleton() {
  return (
    <SkeletonFrame className="dl-skel-detail" label="正在读取项目详情">
      <div aria-hidden="true">
        <span className="dl-skel dl-skel-para" />
        <span className="dl-skel dl-skel-para short" />
        <span className="dl-skel dl-skel-para" />
        <div className="dl-skel dl-skel-panel" />
      </div>
    </SkeletonFrame>
  );
}

/// 社区资源图标：加载失败或链接被上游移除时退回分类首字母，避免出现破图。
function ResourceMark({ kind, iconUrl, title }: { kind: string; iconUrl?: string; title: string }) {
  const [failed, setFailed] = useState<string | null>(null);
  const url = iconUrl?.trim();
  const showImage = Boolean(url) && failed !== url;
  return (
    <span className={`dl-mark ${kind}`}>
      {showImage && url ? (
        <img src={url} alt="" loading="lazy" decoding="async" onError={() => setFailed(url)} />
      ) : (
        title.slice(0, 1).toUpperCase()
      )}
    </span>
  );
}

interface DownloadPageProps {
  onToast: (message: string) => void;
  onBack: () => void;
}

const FAVORITES_KEY = "turf:favorites";

function taskCreatedAt() {
  return Date.now();
}

function readFavorites(): Set<string> {
  try {
    const raw = window.localStorage.getItem(FAVORITES_KEY);
    if (!raw) return new Set();
    const list: unknown = JSON.parse(raw);
    if (!Array.isArray(list)) return new Set();
    return new Set(list.filter((id): id is string => typeof id === "string"));
  } catch {
    return new Set();
  }
}

export function DownloadPage({ onToast, onBack }: DownloadPageProps) {
  const [view, setView] = useState(downloadViewFromHash);
  const browsing = view !== "tasks" && view !== "game";
  const kind: DownloadKind = browsing ? view : "mod";
  const [query, setQuery] = useState("");
  const [settings, setSettings] = useState<LauncherSettings | null>(null);
  const [manifest, setManifest] = useState<ManifestView | null>(null);
  const [installed, setInstalled] = useState<InstalledVersion[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");

  const [projects, setProjects] = useState<ProjectHit[]>([]);
  const [projectLoading, setProjectLoading] = useState(false);
  // 首次请求发出前 projectLoading 仍是 false，直接按空列表渲染会先闪一次「没有匹配」。
  const [projectLoaded, setProjectLoaded] = useState(false);
  const [projectError, setProjectError] = useState("");
  const [searchWarnings, setSearchWarnings] = useState<string[]>([]);
  const [projectTotal, setProjectTotal] = useState(0);
  const [projectPage, setProjectPage] = useState(0);
  const [failedProjectRequest, setFailedProjectRequest] = useState<{
    page: number;
    append: boolean;
  } | null>(null);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [category, setCategory] = useState("");
  const [gameVersion, setGameVersion] = useState("");
  const [loaderFilter, setLoaderFilter] = useState("");
  const [sort, setSort] = useState<SearchSort>("relevance");
  const [clientSide, setClientSide] = useState("");
  const [serverSide, setServerSide] = useState("");
  const [openSource, setOpenSource] = useState(false);
  const [listAppending, setListAppending] = useState(false);
  const [zhMap, setZhMap] = useState<Record<string, ProjectZh>>({});
  const [favorites, setFavorites] = useState<Set<string>>(readFavorites);
  const [onlyFavorites, setOnlyFavorites] = useState(false);
  const hasFilters = Boolean(
    category || gameVersion || loaderFilter || clientSide || serverSide || openSource || sort !== "relevance"
  );

  const resetFilters = useCallback(() => {
    setCategory("");
    setGameVersion("");
    setLoaderFilter("");
    setClientSide("");
    setServerSide("");
    setOpenSource(false);
    setSort("relevance");
  }, []);

  const toggleFavorite = useCallback((id: string) => {
    setFavorites((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      window.localStorage.setItem(FAVORITES_KEY, JSON.stringify([...next]));
      return next;
    });
  }, []);

  const shownProjects = useMemo(
    () => (onlyFavorites ? projects.filter((project) => favorites.has(project.id)) : projects),
    [projects, favorites, onlyFavorites]
  );

  const [detailProject, setDetailProject] = useState<ProjectHit | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const [projectInfo, setProjectInfo] = useState<ProjectDetail | null>(null);
  const [projectVersions, setProjectVersions] = useState<ProjectVersion[]>([]);
  const [projectDetailLoading, setProjectDetailLoading] = useState(false);
  const [projectDetailError, setProjectDetailError] = useState("");
  const [selectedVersionId, setSelectedVersionId] = useState("");
  const [detailVersionsOpen, setDetailVersionsOpen] = useState(false);
  const [versionFilter, setVersionFilter] = useState("");
  const [expandedGroup, setExpandedGroup] = useState("");

  const detailGameOptions = useMemo(() => {
    const seen = new Set<string>();
    for (const version of projectVersions) {
      for (const game of version.gameVersions) seen.add(game);
    }
    const rank = (value: string) => value.split(".").map((part) => Number.parseInt(part, 10) || 0);
    return [...seen]
      .sort((left, right) => {
        const a = rank(left);
        const b = rank(right);
        for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
          const diff = (b[index] ?? 0) - (a[index] ?? 0);
          if (diff !== 0) return diff;
        }
        return 0;
      })
      .slice(0, 12);
  }, [projectVersions]);

  /// 详情弹层按「加载器 + 游戏版本 + 是否预览版」分组，和参考稿的手风琴一致。
  const versionGroups = useMemo(() => {
    const groups = new Map<
      string,
      { key: string; loader: string; game: string; preview: boolean; versions: ProjectVersion[] }
    >();
    for (const version of projectVersions) {
      if (versionFilter && !version.gameVersions.includes(versionFilter)) continue;
      const game = versionFilter || version.gameVersions[0] || "";
      const loader = version.loaders[0] ?? "通用";
      const preview = /snapshot|pre|beta|alpha|rc/i.test(version.versionNumber);
      const key = `${loader}|${game}|${preview}`;
      const group = groups.get(key) ?? { key, loader, game, preview, versions: [] };
      group.versions.push(version);
      groups.set(key, group);
    }
    const rank = (value: string) => value.split(".").map((part) => Number.parseInt(part, 10) || 0);
    const compare = (left: string, right: string) => {
      const a = rank(left);
      const b = rank(right);
      for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
        const diff = (b[index] ?? 0) - (a[index] ?? 0);
        if (diff !== 0) return diff;
      }
      return 0;
    };
    return [...groups.values()].sort((left, right) => compare(left.game, right.game));
  }, [projectVersions, versionFilter]);
  const [translation, setTranslation] = useState<{
    id: string;
    desc: string;
    body: string;
  } | null>(null);

  /// 社区资源安装目标：列表卡片传 null 版本，详情弹层带上已选版本与已加载列表。
  const [installTarget, setInstallTarget] = useState<{
    project: ProjectHit;
    kind: string;
    versions: ProjectVersion[] | null;
    version: ProjectVersion | null;
  } | null>(null);

  /// 详情弹层的「仅下载文件」：文件固定为当前选中的版本，文件夹可改。
  const [downloadTarget, setDownloadTarget] = useState<ProjectHit | null>(null);
  const [targetFile, setTargetFile] = useState<ProjectFile | null>(null);
  const [targetDir, setTargetDir] = useState("");
  const [targetError, setTargetError] = useState("");

  const tasksNavRef = useRef<HTMLButtonElement>(null);
  const lastPointer = useRef({ x: 0, y: 0 });
  const rootRef = useRef<HTMLDivElement>(null);
  const detailRef = useRef<HTMLDivElement>(null);
  const filterRef = useRef<HTMLDivElement>(null);
  const filterButtonRef = useRef<HTMLButtonElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const detailSeq = useRef(0);
  const searchSeq = useRef(0);
  const searchPending = useRef(false);
  const resultsKeyRef = useRef("");
  const onlyFavoritesRef = useRef(false);
  const flyRef = useRef<{ node: HTMLSpanElement; tween: ReturnType<typeof gsap.to> } | null>(null);
  const pulseRef = useRef<ReturnType<typeof gsap.to> | null>(null);
  const loadedPages = useRef<Set<number>>(new Set());
  const animatedIds = useRef<Set<string>>(new Set());
  const infiniteBusy = useRef(false);
  const desktop = isDesktop();

  const listMode: "paged" | "infinite" = settings?.listMode === "infinite" ? "infinite" : "paged";

  const zhOf = useCallback(
    (project: ProjectHit) => {
      const local = projectZh(project.title, project.slug);
      if (local) return local;
      const remote = zhMap[project.title];
      return remote ? { zh: remote.name, note: remote.summary } : null;
    },
    [zhMap]
  );

  /// 本地对照表没收录的资源才去 MCMOD 查，命中结果在 Rust 侧按原名缓存。
  useEffect(() => {
    if (!desktop || !projects.length) return;

    const pending = projects
      .filter((project) => !projectZh(project.title, project.slug) && !zhMap[project.title])
      .map((project) => project.title);
    if (!pending.length) return;

    let alive = true;
    downloadApi
      .lookupProjectZh(pending)
      .then((found) => {
        if (alive && Object.keys(found).length) {
          setZhMap((prev) => ({ ...prev, ...found }));
        }
      })
      .catch(() => undefined);

    return () => {
      alive = false;
    };
  }, [desktop, projects, zhMap]);

  const detailZh = detailProject ? zhOf(detailProject) : null;
  const detailNote = detailZh?.note ?? "";
  const detailDesc = projectInfo?.description ?? detailProject?.description ?? "";
  const detailBody = projectInfo?.body ? plainText(projectInfo.body).slice(0, 1400) : "";

  /// 本地对照与 MCMOD 都没有中文简介时，按设置里的翻译接口补一份译文。
  /// 译文按项目 id 归档，换项目时直接失配，不必在 effect 里清空状态。
  /// 有中文简介的项目仍会翻译英文正文，只有简介与正文都已是中文才跳过请求。
  useEffect(() => {
    if (!desktop || !detailProject) return;

    const id = detailProject.id;
    const desc = detailDesc.trim();
    const body = detailBody.slice(0, 900).trim();
    const needDesc = !detailNote && /[a-zA-Z]/.test(desc);
    const needBody = /[a-zA-Z]/.test(body);
    if (!needDesc && !needBody) return;

    let alive = true;
    const apply = (patch: { desc?: string; body?: string }) => {
      if (!alive) return;
      setTranslation((prev) => {
        const base = prev?.id === id ? prev : { id, desc: "", body: "" };
        return { ...base, ...patch };
      });
    };

    if (needDesc) {
      downloadApi
        .translateText(desc)
        .then((text) => apply({ desc: text }))
        .catch(() => undefined);
    }
    if (needBody) {
      downloadApi
        .translateText(body)
        .then((text) => apply({ body: text }))
        .catch(() => undefined);
    }

    return () => {
      alive = false;
    };
  }, [desktop, detailProject, detailNote, detailDesc, detailBody, settings?.translateApi]);

  const translatedDesc =
    translation && translation.id === detailProject?.id ? translation.desc : "";
  const translatedBody =
    translation && translation.id === detailProject?.id ? translation.body : "";

  const refreshInstalled = useCallback(() => {
    if (!isDesktop()) return;
    downloadApi
      .listInstalled()
      .then(setInstalled)
      .catch(() => undefined);
  }, []);

  const loadManifest = useCallback(async (force = false) => {
    if (!isDesktop()) return;
    setLoading(true);
    setLoadError("");
    try {
      const data = await downloadApi.listVersions(force);
      setManifest(data);
    } catch (error) {
      setLoadError(errorText(error));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!isDesktop()) return;
    let alive = true;
    ensureDownloadCenterStarted();

    Promise.all([downloadApi.getSettings(), downloadApi.listInstalled()])
      .then(([loadedSettings, loadedInstalled]) => {
        if (!alive) return;
        setSettings(loadedSettings);
        setInstalled(loadedInstalled);
      })
      .catch((error) => {
        if (alive) setLoadError(errorText(error));
      });

    return () => {
      alive = false;
    };
  }, []);

  const needsManifest = view !== "tasks";
  useEffect(() => {
    if (!needsManifest || manifest || loading || loadError) return;
    let active = true;
    queueMicrotask(() => {
      if (active) void loadManifest();
    });
    return () => { active = false; };
  }, [needsManifest, manifest, loading, loadError, loadManifest]);

  useEffect(() => {
    if (!isDesktop()) return;
    let dispose: (() => void) | undefined;
    let alive = true;

    watchProgress((payload) => {
      if (payload.phase === "done") {
        refreshInstalled();
        onToast(`${payload.instanceId || payload.versionId} 下载完成，可在实例管理中启动`);
      }
      if (payload.phase === "error") {
        // 后台失败必须让用户看到，否则弹窗一关就完全没反馈。
        onToast(`下载失败：${payload.error || payload.message || "未知错误"}`);
      }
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
  }, [refreshInstalled, onToast]);

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;

    const fresh = Array.from(root.querySelectorAll<HTMLElement>(".download-row")).filter((row) => {
      const id = row.dataset.projectId ?? "";
      if (!id || animatedIds.current.has(id)) return false;
      animatedIds.current.add(id);
      return true;
    });
    if (!fresh.length) return;
    if (prefersReducedMotion()) return;

    const ctx = gsap.context(() => {
      gsap.fromTo(
        fresh,
        { y: 10, opacity: 0 },
        { y: 0, opacity: 1, duration: 0.3, stagger: 0.04, ease: "power3.out" }
      );
    }, root);

    return () => ctx.revert();
  }, [kind, projects]);

  useLayoutEffect(() => {
    const root = detailRef.current;
    if (!root || projectVersions.length === 0) return;
    if (prefersReducedMotion()) return;

    const ctx = gsap.context(() => {
      gsap.fromTo(
        ".project-version",
        { y: 6, opacity: 0 },
        { y: 0, opacity: 1, duration: 0.24, stagger: 0.03, ease: "power3.out" }
      );
    }, root);

    return () => ctx.revert();
  }, [projectVersions]);

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    if (prefersReducedMotion()) return;

    const pager = root.querySelector(".dl-pager");
    const note = root.querySelector(".dl-list-note");
    const target = pager ?? note;
    if (!target) return;

    const tween = gsap.fromTo(
      target,
      { y: 8, opacity: 0 },
      { y: 0, opacity: 1, duration: 0.26, ease: "power2.out" }
    );

    return () => {
      tween.kill();
    };
  }, [kind, projectPage, projectTotal, projects.length, listMode, listAppending]);

  useEffect(() => {
    onlyFavoritesRef.current = onlyFavorites;
  }, [onlyFavorites]);

  const loadProjects = useCallback(
    async (page: number, append: boolean): Promise<boolean> => {
      if (!append) loadedPages.current.clear();
      if (loadedPages.current.has(page)) return false;
      loadedPages.current.add(page);

      const request = ++searchSeq.current;
      searchPending.current = false;
      if (append) setListAppending(true);
      else setProjectLoading(true);
      setProjectError("");
      const criteria = [
        kind,
        query.trim(),
        category,
        gameVersion,
        loaderFilter,
        clientSide,
        serverSide,
        openSource ? "1" : "0",
        sort,
      ].join("\u0001");

      const filters: SearchFilters = {
        category: category || undefined,
        gameVersion: gameVersion || undefined,
        loader: loaderFilter || undefined,
        clientSide: clientSide || undefined,
        serverSide: serverSide || undefined,
        openSource: openSource || undefined,
        sort,
        offset: page * PAGE_SIZE,
        limit: PAGE_SIZE,
      };

      try {
        const result = await searchProjects(kind, query, filters);
        if (request !== searchSeq.current) return false;

        setProjectTotal(result.totalHits);
        setSearchWarnings(Array.isArray(result.warnings) ? result.warnings : []);
        setFailedProjectRequest(null);
        if (!append) resultsKeyRef.current = criteria;
        setProjects((prev) => {
          if (!append) return result.hits ?? [];
          const seen = new Set(prev.map((project) => project.id));
          return [...prev, ...(result.hits ?? []).filter((project) => !seen.has(project.id))];
        });
        if (!append && page === 0 && !onlyFavoritesRef.current) {
          void searchMcmodProjects(kind, query).then((extra) => {
            if (request !== searchSeq.current || extra.length === 0) return;
            setProjects((prev) => mergeMcmodHits(prev, extra));
          });
        }
        return true;
      } catch (error) {
        if (request !== searchSeq.current) return false;
        loadedPages.current.delete(page);
        setProjectError(errorText(error));
        setFailedProjectRequest({ page, append });
        // 同一筛选的刷新失败保留已加载内容；筛选条件已变化时旧列表不再代表当前条件。
        if (!append && resultsKeyRef.current !== criteria) {
          setProjects([]);
          resultsKeyRef.current = "";
        }
        return false;
      } finally {
        if (request === searchSeq.current) {
          setProjectLoading(false);
          setListAppending(false);
          if (!append) setProjectLoaded(true);
        }
      }
    },
    [
      kind,
      query,
      category,
      gameVersion,
      loaderFilter,
      clientSide,
      serverSide,
      openSource,
      sort,
    ]
  );

  useEffect(() => {
    if (!browsing) return;
    let alive = true;
    // 输入防抖期间旧请求仍在路上：立即作废旧序号，它的成功或失败都不能再改写列表。
    searchSeq.current += 1;
    searchPending.current = true;
    infiniteBusy.current = false;

    const timer = window.setTimeout(() => {
      if (!alive) return;
      setProjectPage(0);
      void loadProjects(0, false);
    }, 320);

    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [browsing, kind, query, category, gameVersion, loaderFilter, clientSide, serverSide, openSource, sort, loadProjects]);

  useEffect(() => {
    animatedIds.current.clear();
  }, [kind, query, category, gameVersion, loaderFilter, clientSide, serverSide, openSource, sort]);

  useEffect(() => {
    if (!browsing || listMode !== "infinite") return;

    const sentinel = sentinelRef.current;
    if (!sentinel) return;
    if (searchPending.current) return;

    const hasMore = (projectPage + 1) * PAGE_SIZE < projectTotal;
    if (!hasMore || projectError || projectLoading || listAppending) return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries[0]?.isIntersecting) return;
        if (infiniteBusy.current) return;
        infiniteBusy.current = true;
        const next = projectPage + 1;
        void loadProjects(next, true).then((loaded) => {
          if (loaded) setProjectPage(next);
          infiniteBusy.current = false;
        });
      },
      { rootMargin: "120px" }
    );

    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [
    browsing,
    listMode,
    kind,
    projects.length,
    projectTotal,
    projectPage,
    projectError,
    projectLoading,
    listAppending,
    loadProjects,
  ]);

  const retryFailedProject = () => {
    if (!failedProjectRequest) return;
    const { page, append } = failedProjectRequest;
    void loadProjects(page, append).then((loaded) => {
      if (loaded) setProjectPage(page);
    });
  };

  useLayoutEffect(() => {
    const card = filterRef.current;
    if (!card || !filtersOpen) return;
    if (prefersReducedMotion()) return;

    const ctx = gsap.context(() => {
      gsap.fromTo(
        ".dl-filter-pop",
        { opacity: 0, y: -6 },
        { opacity: 1, y: 0, duration: 0.2, ease: "power2.out" }
      );
      gsap.fromTo(
        ".dl-filter-pop .dl-chip",
        { y: 5, opacity: 0 },
        { y: 0, opacity: 1, duration: 0.2, stagger: 0.012, ease: "power2.out" }
      );
    }, card);

    return () => ctx.revert();
  }, [filtersOpen]);

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root || !browsing) return;
    if (prefersReducedMotion()) return;

    const ctx = gsap.context(() => {
      gsap.from(".dl-search-card", {
        y: 10,
        opacity: 0,
        duration: 0.32,
        ease: "power3.out",
      });
    }, root);

    return () => ctx.revert();
  }, [browsing]);

  // 社区资源的「游戏版本」筛选只列正式版，避免把快照/远古版本混进 Mod 兼容性选择。
  const versionOptions = useMemo(() => {
    const options = [{ value: "", label: "全部版本" }];
    const seen = new Set<string>();
    for (const version of manifest?.versions ?? []) {
      if (groupOf(version) !== "release" || seen.has(version.id)) continue;
      seen.add(version.id);
      options.push({ value: version.id, label: version.id });
    }
    return options;
  }, [manifest]);

  const releaseVersions = useMemo(
    () => (manifest?.versions ?? []).filter((version) => groupOf(version) === "release"),
    [manifest]
  );

  const detailGameVersions = useMemo(() => {
    const raw = projectInfo?.gameVersions ?? detailProject?.gameVersions ?? [];
    if (raw.length === 0) return [];

    const set = new Set(raw);
    const ordered = releaseVersions
      .filter((version) => set.has(version.id))
      .map((version) => version.id);
    const orderedSet = new Set(ordered);
    return [...ordered, ...raw.filter((id) => !orderedSet.has(id))];
  }, [projectInfo, detailProject, releaseVersions]);

  const flyToTasks = useCallback(() => {
    const target = tasksNavRef.current;
    if (!target || prefersReducedMotion()) {
      openDownloadView("tasks");
      return;
    }
    flyRef.current?.tween.kill();
    flyRef.current?.node.remove();
    flyRef.current = null;
    pulseRef.current?.kill();
    pulseRef.current = null;
    gsap.set(target, { clearProps: "scale" });
    const rect = target.getBoundingClientRect();
    const origin = lastPointer.current;
    const startX = (origin.x || window.innerWidth / 2) - 13;
    const startY = (origin.y || window.innerHeight / 2) - 13;
    const endX = rect.left + rect.width / 2 - 13;
    const endY = rect.top + rect.height / 2 - 13;
    const node = document.createElement("span");
    node.className = "dl-fly-icon";
    node.setAttribute("aria-hidden", "true");
    node.innerHTML =
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>';
    document.body.appendChild(node);
    gsap.set(node, { x: startX, y: startY, scale: 1, opacity: 1 });
    const tween = gsap.to(node, {
      x: endX,
      y: endY,
      scale: 0.35,
      opacity: 0.15,
      duration: 0.5,
      ease: "power3.inOut",
      onComplete: () => {
        node.remove();
        if (flyRef.current?.tween === tween) flyRef.current = null;
        openDownloadView("tasks");
        if (prefersReducedMotion()) return;
        const pulse = gsap.fromTo(
          target,
          { scale: 1 },
          {
            scale: 1.06,
            duration: 0.14,
            yoyo: true,
            repeat: 1,
            ease: "power2.out",
            clearProps: "scale",
          },
        );
        pulseRef.current = pulse;
      },
    });
    flyRef.current = { node, tween };
  }, []);

  useEffect(
    () => () => {
      flyRef.current?.tween.kill();
      flyRef.current?.node.remove();
      flyRef.current = null;
      pulseRef.current?.kill();
      pulseRef.current = null;
    },
    []
  );

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const button = event.target instanceof Element ? event.target.closest("button") : null;
      if (!button || !/(下载|安装)/.test(button.textContent ?? "")) return;
      lastPointer.current = { x: event.clientX, y: event.clientY };
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => window.removeEventListener("pointerdown", onPointerDown, true);
  }, []);

  const openProjectDetail = async (project: ProjectHit) => {
    const request = ++detailSeq.current;
    setDetailProject(project);
    setDetailOpen(true);
    setProjectInfo(null);
    setProjectVersions([]);
    setSelectedVersionId("");
    setVersionFilter("");
    setExpandedGroup("");
    setProjectDetailError("");

    // MCMOD 是百科条目：没有接口详情与可下载文件，直接用搜索结果里的字段渲染。
    if (project.source === "mcmod") {
      setProjectDetailLoading(false);
      setProjectInfo({
        id: project.id,
        title: project.title,
        description: project.description,
        body: project.description,
        categories: project.categories,
        downloads: 0,
        followers: 0,
        iconUrl: "",
        sourceUrl: project.pageUrl,
        issuesUrl: "",
        gameVersions: [],
        loaders: [],
        updated: "",
      });
      return;
    }

    setProjectDetailLoading(true);

    try {
      const [info, versions] = await Promise.all([
        projectDetail(project),
        loadProjectVersions(project),
      ]);
      if (request !== detailSeq.current) return;
      setProjectInfo(info);
      setProjectVersions(versions);
      setSelectedVersionId(versions[0]?.id ?? "");
    } catch (error) {
      if (request === detailSeq.current) setProjectDetailError(errorText(error));
    } finally {
      if (request === detailSeq.current) setProjectDetailLoading(false);
    }
  };

  const closeProjectDetail = () => {
    detailSeq.current += 1;
    setDetailOpen(false);
    // 「仅下载文件」内联在详情里，关详情时一并收起，避免下次打开残留。
    closeDownloadTarget();
  };

  /// 社区资源安装：本体与前置逐个进队列，落盘目录由后端按实例隔离规则解析。
  const handleResourceInstall = async (request: InstallRequest) => {
    const dir = await downloadApi.resourceInstallDir(request.instance.id, request.kind);
    const group = KIND_GROUP[request.kind as DownloadKind] ?? "other";
    for (const entry of request.entries) {
      const label = `${entry.name} · ${request.instance.id}`;
      const taskId = `res:${request.instance.id}:${entry.fileName}`;
      const payload = {
        taskId,
        label,
        url: entry.url,
        destDir: dir,
        fileName: entry.fileName,
        sha1: entry.sha1,
        size: entry.size,
      };
      // 资源列表按文件名读取项目图标；下载失败时文件不存在，映射不会显示。
      if (request.iconUrl) {
        void downloadApi
          .setResourceIcon(request.instance.id, entry.fileName, request.iconUrl)
          .catch(() => undefined);
      }
      registerDownloadTask({
        taskId,
        name: `安装 ${entry.name}`,
        kind: request.kind as DownloadKind,
        group,
        gameVersion: request.instance.gameVersion,
        versionId: request.instance.gameVersion,
        instanceId: request.instance.id,
        createdAt: taskCreatedAt(),
        icon: request.iconUrl,
        retry: { kind: "file", payload },
      });
      try {
        await downloadApi.startFile(payload);
      } catch (error) {
        failDownloadTask(taskId, error);
        throw error;
      }
    }
    onToast(`已加入下载队列：${request.entries.length} 个文件装入 ${request.instance.id}`);
    closeProjectDetail();
    flyToTasks();
  };

  /// 整合包按清单自动建实例：不选已有实例，后端先准备游戏版本与加载器再导入。
  const handleInstallPack = async (request: PackInstallRequest) => {
    const entry = request.entries[0];
    if (!entry) throw new Error("整合包没有可下载文件");
    onToast("已开始安装整合包，进度见下载任务");
    closeProjectDetail();
    openDownloadView("tasks");
    downloadApi
      .installModpackUrl({
        url: entry.url,
        fileName: entry.fileName,
        sha1: entry.sha1,
        size: entry.size,
        iconUrl: request.iconUrl,
      })
      .then(async (report) => {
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
          `整合包已安装：${report.instanceId}（${report.files} 个文件${skippedNote}）`
        );
        await refreshInstalled();
      })
      .catch((error) => onToast(`整合包安装失败：${errorText(error)}`));
  };

  /// 详情弹层的次要入口：把当前选中的文件下到任意文件夹，不装进实例。
  const openDownloadTarget = (project: ProjectHit, version: ProjectVersion | null) => {
    if (!desktop) {
      onToast("资源下载需在桌面窗口中运行");
      return;
    }
    const file = version ? fileOf(version) : null;
    setDownloadTarget(project);
    setTargetDir(settings ? joinPath(settings.gameDir, KIND_DIR[kind]) : "");
    setTargetFile(file);
    setTargetError(file ? "" : "该版本没有可下载文件");
  };

  const closeDownloadTarget = () => {
    setDownloadTarget(null);
    setTargetFile(null);
    setTargetError("");
  };

  const pickTargetDir = async () => {
    if (!desktop) return;
    const picked = await open({
      directory: true,
      multiple: false,
      title: "选择下载文件夹",
      defaultPath: targetDir || undefined,
    });
    if (typeof picked === "string") setTargetDir(picked);
  };

  const confirmDownload = async () => {
    if (!downloadTarget || !targetFile) return;
    if (!targetDir.trim()) {
      onToast("请选择下载文件夹");
      return;
    }
    const label = `${downloadTarget.title} ${targetFile.versionNumber}`;
    const taskId = `res:${downloadTarget.id}`;
    const payload = {
      taskId,
      label,
      url: targetFile.url,
      destDir: targetDir,
      fileName: targetFile.fileName,
      sha1: targetFile.sha1,
      size: targetFile.size,
    };
    registerDownloadTask({
      taskId,
      name: `下载 ${zhOf(downloadTarget)?.zh ?? downloadTarget.title}`,
      kind,
      group: KIND_GROUP[kind],
      gameVersion: targetFile.gameVersions[0] ?? gameVersion.trim(),
      versionId: targetFile.gameVersions[0] ?? gameVersion.trim(),
      instanceId: "",
      createdAt: Date.now(),
      icon: downloadTarget.iconUrl,
      retry: { kind: "file", payload },
    });
    try {
      await downloadApi.startFile(payload);
      onToast(`已加入下载队列：${zhOf(downloadTarget)?.zh ?? downloadTarget.title}`);
      closeDownloadTarget();
      closeProjectDetail();
      flyToTasks();
    } catch (error) {
      failDownloadTask(taskId, error);
      onToast(errorText(error));
    }
  };

  useEffect(() => {
    const syncView = () => {
      if (!/^#\/?download(?:\/|$)/.test(window.location.hash)) return;
      const next = downloadViewFromHash();
      if (next === view) return;
      searchSeq.current += 1;
      detailSeq.current += 1;
      setDetailOpen(false);
      setDownloadTarget(null);
      setInstallTarget(null);
      setFiltersOpen(false);
      setView(next);
      if (next === "tasks" || next === "game") return;
      searchPending.current = true;
      resultsKeyRef.current = "";
      infiniteBusy.current = false;
      setQuery("");
      setProjects([]);
      setProjectLoaded(false);
      setProjectPage(0);
      setProjectTotal(0);
      setProjectError("");
      setFailedProjectRequest(null);
      setSearchWarnings([]);
      setListAppending(false);
      setOnlyFavorites(false);
      resetFilters();
    };
    window.addEventListener("hashchange", syncView);
    return () => window.removeEventListener("hashchange", syncView);
  }, [view, resetFilters]);

  useLayoutEffect(() => {
    rootRef.current?.closest(".main")?.scrollTo({ top: 0 });
  }, [view]);

  return (
    <div className="page dl-page" ref={rootRef}>
      <header className="page-head">
        <div>
          <BackLink onBack={onBack} />
          <h1 className="page-title">下载中心</h1>
        </div>
      </header>

      <div className="dl-layout">
        <nav className="dl-nav" aria-label="下载导航">
          <div className="dl-nav-group">
            <button
              ref={tasksNavRef}
              type="button"
              className={`dl-nav-item${view === "tasks" ? " on" : ""}`}
              aria-current={view === "tasks" ? "page" : undefined}
              onClick={() => openDownloadView("tasks")}
            >
              <ListChecks size={15} strokeWidth={1.7} />
              下载任务
            </button>
            <button
              type="button"
              className={`dl-nav-item${view === "game" ? " on" : ""}`}
              aria-current={view === "game" ? "page" : undefined}
              onClick={() => openDownloadView("game")}
            >
              <Box size={15} strokeWidth={1.7} />
              原版游戏
            </button>
          </div>
          <div className="dl-nav-group">
            <div className="dl-nav-title">社区资源</div>
            {RESOURCE_KINDS.map(({ value, label, Icon }) => {
              const active = view === value;
              return (
                <button
                  key={value}
                  type="button"
                  className={`dl-nav-item${active ? " on" : ""}`}
                  aria-current={active ? "page" : undefined}
                  onClick={() => openDownloadView(value)}
                >
                  <Icon size={15} strokeWidth={1.7} />
                  {label}
                </button>
              );
            })}
          </div>
        </nav>

        <div className="dl-body">
          {view === "tasks" ? (
            <DownloadTasks onBrowse={() => openDownloadView("game")} />
          ) : view === "game" ? (
            <section className="dl-section dl-section-game" aria-label="原版游戏下载">
              <GameDownloadFlow
                embedded
                manifest={manifest}
                loadingManifest={loading}
                manifestError={loadError}
                onReloadManifest={() => {
                  void loadManifest(true);
                  refreshInstalled();
                }}
                installed={installed}
                settings={settings}
                desktop={desktop}
                onBack={() => openDownloadView("tasks")}
                onOpenTasks={() => openDownloadView("tasks")}
                onToast={onToast}
              />
            </section>
          ) : (
            <section
              className="dl-section dl-section-resources"
              aria-labelledby="dl-section-resources-title"
            >
            <div className="dl-section-head">
              <div>
                <h2 className="dl-section-title" id="dl-section-resources-title">
                  {KIND_LABEL[kind]}
                </h2>
              </div>
              <div className="head-actions">
                <button
                  type="button"
                  className="btn outline"
                  onClick={() => {
                    void loadProjects(0, false).then((loaded) => {
                      if (loaded) setProjectPage(0);
                    });
                  }}
                  disabled={!desktop || projectLoading}
                >
                  <RefreshCw size={15} className={projectLoading ? "spin" : undefined} />
                  刷新资源
                </button>
              </div>
            </div>
            <div
              className="dl-search-card"
              ref={filterRef}
              onKeyDown={(event) => {
                if (event.key !== "Escape" || event.defaultPrevented || !filtersOpen) return;
                event.stopPropagation();
                setFiltersOpen(false);
                filterButtonRef.current?.focus();
              }}
            >
              <div className="dl-search-row">
                <SearchField
                  className="dl-search-input"
                  placeholder={`搜索${KIND_LABEL[kind]}`}
                  value={query}
                  onChange={setQuery}
                />
                <button
                  type="button"
                  ref={filterButtonRef}
                  className={`dl-search-btn${filtersOpen || hasFilters ? " on" : ""}`}
                  aria-expanded={filtersOpen}
                  aria-label={filtersOpen ? "收起筛选" : "展开筛选"}
                  title={hasFilters ? "已应用筛选" : "筛选与排序"}
                  onClick={() => setFiltersOpen((value) => !value)}
                >
                  <SlidersHorizontal size={16} />
                </button>
                <button
                  type="button"
                  className={`dl-search-btn${onlyFavorites ? " on" : ""}`}
                  aria-pressed={onlyFavorites}
                  aria-label="只看收藏"
                  title={`只看收藏（${favorites.size}）`}
                  onClick={() => setOnlyFavorites((value) => !value)}
                >
                  <Heart size={16} fill={onlyFavorites ? "currentColor" : "none"} />
                </button>
              </div>

              {filtersOpen && (
                <div className="dl-filter-pop">
                  <div className="dl-filter-group">
                    <span className="dl-filter-title">资源分类</span>
                    <div className="dl-chip-list">
                      {(CATEGORIES[kind] ?? CATEGORIES.mod).map((item) => (
                        <button
                          key={item.value || "all"}
                          type="button"
                          className={`dl-chip${category === item.value ? " on" : ""}`}
                          aria-pressed={category === item.value}
                          onClick={() => setCategory(item.value)}
                        >
                          {item.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="dl-filter-row">
                    <label className="dl-filter-field">
                      <span className="dl-filter-title">排序方式</span>
                      <Select
                        value={sort}
                        options={SORTS}
                        onChange={(next) => setSort(next as SearchSort)}
                        ariaLabel="排序方式"
                      />
                    </label>

                    <label className="dl-filter-field">
                      <span className="dl-filter-title">游戏版本</span>
                      <Select
                        value={gameVersion}
                        options={versionOptions}
                        onChange={setGameVersion}
                        ariaLabel="游戏版本"
                      />
                    </label>

                    {LOADER_FILTERS[kind] && (
                      <label className="dl-filter-field">
                        <span className="dl-filter-title">加载器</span>
                        <Select
                          value={loaderFilter}
                          options={LOADER_FILTERS[kind]}
                          onChange={setLoaderFilter}
                          ariaLabel="加载器"
                        />
                      </label>
                    )}
                  </div>

                  <div className="dl-filter-row">
                    <label className="dl-filter-field">
                      <span className="dl-filter-title">客户端</span>
                      <Select
                        value={clientSide}
                        options={SIDE_FILTERS}
                        onChange={setClientSide}
                        ariaLabel="客户端支持"
                      />
                    </label>

                    <label className="dl-filter-field">
                      <span className="dl-filter-title">服务端</span>
                      <Select
                        value={serverSide}
                        options={SIDE_FILTERS}
                        onChange={setServerSide}
                        ariaLabel="服务端支持"
                      />
                    </label>

                    <div className="dl-filter-field">
                      <span className="dl-filter-title">其他</span>
                      <button
                        type="button"
                        className={`dl-chip${openSource ? " on" : ""}`}
                        aria-pressed={openSource}
                        onClick={() => setOpenSource((value) => !value)}
                      >
                        仅开源
                      </button>
                    </div>
                  </div>

                  <div className="dl-filter-foot">
                    <button
                      type="button"
                      className="btn plain"
                      disabled={!hasFilters}
                      onClick={resetFilters}
                    >
                      重置筛选
                    </button>
                    <button type="button" className="btn outline" onClick={() => {
                      setFiltersOpen(false);
                      filterButtonRef.current?.focus();
                    }}>
                      收起
                    </button>
                  </div>
                </div>
              )}
            </div>

          <div className="row-list">
              {shownProjects.map((project, index) => {
                const zh = zhOf(project);
                // 百科条目没有下载文件，单独分组显示，避免和可下载资源混在一起。
                const showDivider =
                  project.source === "mcmod" && shownProjects[index - 1]?.source !== "mcmod";

                return (
                  <Fragment key={project.id}>
                    {showDivider && (
                      <div className="dl-source-divider">
                        <Globe size={13} />
                        MCMOD 百科 · 中文资料与页面跳转，不直接下载
                      </div>
                    )}
                    <div
                      className="row dl-card"
                      data-project-id={project.id}
                      tabIndex={0}
                      onClick={() => void openProjectDetail(project)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === " ") {
                          event.preventDefault();
                          void openProjectDetail(project);
                        }
                      }}
                    >
                    <ResourceMark kind={kind} iconUrl={project.iconUrl} title={project.title} />

                    <div className="dl-card-main">
                      <div className="dl-card-title">
                        <strong>{zh ? zh.zh : project.title}</strong>
                        {zh && <span className="dl-card-alt">{project.title}</span>}
                      </div>

                      <div className="dl-card-desc">
                        {project.categories?.[0] && (
                          <span className="dl-card-tag">{categoryZh(project.categories[0])}</span>
                        )}
                        <span className="dl-card-text" title={project.description}>
                          {zh?.note || project.description}
                        </span>
                      </div>

                      <div className="dl-card-meta">
                        <span className="dl-card-item">
                          <Box size={12} />
                          {loaderLabel(project.categories ?? []) || "通用"}
                          {versionRange(project.gameVersions ?? [])
                            ? ` ${versionRange(project.gameVersions ?? [])}`
                            : ""}
                        </span>
                        {project.source !== "mcmod" && (
                          <span className="dl-card-item">
                            <Download size={12} />
                            {formatCount(project.downloads)}
                          </span>
                        )}
                        {project.updatedAt && (
                          <span className="dl-card-item">
                            <ArrowUp size={12} />
                            {formatRelative(project.updatedAt)}
                          </span>
                        )}
                        <span className={`dl-card-item dl-card-src ${project.source}`}>
                          <Globe size={12} />
                          {project.source === "curseforge"
                            ? "CurseForge"
                            : project.source === "mcmod"
                              ? "MCMOD 百科"
                              : "Modrinth"}
                        </span>
                      </div>
                    </div>

                    <div className="dl-card-actions">
                      <button
                        type="button"
                        className={`icon-btn dl-fav${favorites.has(project.id) ? " on" : ""}`}
                        aria-label={favorites.has(project.id) ? "取消收藏" : "收藏"}
                        title={favorites.has(project.id) ? "取消收藏" : "收藏"}
                        onClick={(event) => {
                          event.stopPropagation();
                          toggleFavorite(project.id);
                        }}
                      >
                        <Heart
                          size={15}
                          fill={favorites.has(project.id) ? "currentColor" : "none"}
                        />
                      </button>

                      {project.source !== "mcmod" && (
                        <button
                          type="button"
                          className="btn outline dl-btn"
                          disabled={!desktop}
                          title={
                            kind === "modpack"
                              ? "按整合包要求自动创建实例并安装"
                              : "选择实例，把文件直接装进实例目录"
                          }
                          onClick={(event) => {
                            event.stopPropagation();
                            setInstallTarget({ project, kind, versions: null, version: null });
                          }}
                        >
                          <Package size={14} />
                          安装
                        </button>
                      )}

                      {project.source === "mcmod" && (
                        <button
                          type="button"
                          className="btn outline dl-btn"
                          onClick={(event) => {
                            event.stopPropagation();
                            openExternal(project.pageUrl);
                          }}
                        >
                          <ExternalLink size={14} />
                          百科
                        </button>
                      )}
                    </div>
                  </div>
                  </Fragment>
                );
              })}

              {searchWarnings.length > 0 && (
                <div className="dl-warn">{searchWarnings.join("；")}</div>
              )}

              {(projectLoading || !projectLoaded) && projects.length === 0 && (
                <ProjectListSkeleton />
              )}
              {projectError && (
                <ErrorState
                  message={projectError}
                  onRetry={failedProjectRequest ? retryFailedProject : undefined}
                />
              )}
              {!projectLoading && !projectError && projectLoaded && shownProjects.length === 0 && (
                <div className="dlv-empty-state">
                  <EmptyState
                    label={onlyFavorites ? "当前结果中没有收藏的资源" : KIND_EMPTY[kind]}
                    hint={onlyFavorites ? "点击资源旁的爱心即可收藏" : "试试其他关键词或放宽筛选条件"}
                  />
                  {onlyFavorites ? (
                    <button type="button" className="btn outline" onClick={() => setOnlyFavorites(false)}>
                      显示全部结果
                    </button>
                  ) : (query || hasFilters) && (
                    <button type="button" className="btn outline" onClick={() => {
                      setQuery("");
                      resetFilters();
                    }}>
                      清除筛选
                    </button>
                  )}
                </div>
              )}

              {!onlyFavorites && projects.length > 0 && listMode === "infinite" && (
                <>
                  <div className="dl-sentinel" ref={sentinelRef} />
                  {listAppending && (
                    <div className="dl-list-note">正在加载更多</div>
                  )}
                  {!listAppending &&
                    !projectError &&
                    (projectPage + 1) * PAGE_SIZE >= projectTotal &&
                    projectTotal > 0 && (
                    <div className="dl-list-note">已加载全部 {projectTotal} 个结果</div>
                  )}
                </>
              )}

              {!onlyFavorites && projects.length > 0 && listMode === "paged" && (
                <div className="dl-pager">
                  <button
                    type="button"
                    className="dl-pager-btn"
                    title="第一页"
                    aria-label="第一页"
                    disabled={projectPage === 0 || projectLoading || Boolean(projectError)}
                    onClick={() => {
                      void loadProjects(0, false).then((loaded) => {
                        if (loaded) setProjectPage(0);
                      });
                    }}
                  >
                    <ChevronsLeft size={15} />
                  </button>
                  <button
                    type="button"
                    className="dl-pager-btn"
                    title="上一页"
                    aria-label="上一页"
                    disabled={projectPage === 0 || projectLoading || Boolean(projectError)}
                    onClick={() => {
                      const next = Math.max(0, projectPage - 1);
                      void loadProjects(next, false).then((loaded) => {
                        if (loaded) setProjectPage(next);
                      });
                    }}
                  >
                    <ChevronLeft size={15} />
                  </button>
                  <span className="dl-pager-current">{projectPage + 1}</span>
                  <button
                    type="button"
                    className="dl-pager-btn"
                    title="下一页"
                    aria-label="下一页"
                    disabled={
                      projectLoading ||
                      Boolean(projectError) ||
                      (projectPage + 1) * PAGE_SIZE >= projectTotal
                    }
                    onClick={() => {
                      const next = projectPage + 1;
                      void loadProjects(next, false).then((loaded) => {
                        if (loaded) setProjectPage(next);
                      });
                    }}
                  >
                    <ChevronRight size={15} />
                  </button>
                </div>
              )}
            </div>
            </section>
          )}
        </div>
      </div>

      <Modal
        open={detailOpen}
        title={detailZh?.zh ?? detailProject?.title ?? "项目详情"}
        onClose={closeProjectDetail}
        width={640}
      >
        {detailProject && (
          <div className="project-detail" ref={detailRef}>
            <div className="project-head">
              <ResourceMark kind={kind} iconUrl={detailProject.iconUrl} title={detailProject.title} />
              <div className="project-head-main">
                <div className="project-title">
                  {detailZh ? detailZh.zh : detailProject.title}
                  {detailZh && <span className="project-title-en">{detailProject.title}</span>}
                </div>
                <div className="project-sub">
                  {detailProject.author} ·{" "}
                  {formatCount(projectInfo?.downloads ?? detailProject.downloads)} 次下载
                  {projectInfo && projectInfo.followers > 0
                    ? ` · ${formatCount(projectInfo.followers)} 关注`
                    : ""}
                </div>
              </div>
              <button
                type="button"
                className="icon-btn project-open"
                aria-label="在浏览器中打开项目页"
                title="在浏览器中打开项目页"
                onClick={() => {
                  openExternal(projectInfo?.sourceUrl || detailProject.pageUrl);
                }}
              >
                <ExternalLink size={15} />
              </button>
            </div>

            <div className="project-tags">
              {(projectInfo?.categories ?? detailProject.categories)
                .slice(0, 6)
                .map((category) => (
                  <span className="badge" key={category}>
                    {categoryZh(category)}
                  </span>
                ))}
              {(projectInfo?.loaders ?? []).slice(0, 4).map((loader) => (
                <span className="badge accent" key={loader}>
                  {loader}
                </span>
              ))}
            </div>

            <p className="project-desc">{detailNote || translatedDesc || detailDesc}</p>
            {(detailNote || translatedDesc) && detailDesc && (
              <p className="project-desc-en">{detailDesc}</p>
            )}

            {projectDetailLoading && <ProjectDetailSkeleton />}
            {projectDetailError && (
              <ErrorState
                message={projectDetailError}
                onRetry={() => {
                  if (detailProject) void openProjectDetail(detailProject);
                }}
              />
            )}

            {projectInfo?.body && (
              <div className="project-body">{translatedBody || detailBody}</div>
            )}

            {detailGameVersions.length > 0 && (
              <section className="project-games">
                <button
                  type="button"
                  className="project-games-head"
                  aria-expanded={detailVersionsOpen}
                  onClick={() => setDetailVersionsOpen((open) => !open)}
                >
                  <span className="project-section-title">支持的游戏版本</span>
                  <span className="project-games-count">{detailGameVersions.length} 个</span>
                  <ChevronDown
                    size={15}
                    className={`project-games-chevron${detailVersionsOpen ? " up" : ""}`}
                  />
                </button>
                <div className="project-games-list">
                  <div className="project-games-inner">
                    {(detailVersionsOpen
                      ? detailGameVersions
                      : detailGameVersions.slice(0, 12)
                    ).map((id) => (
                      <span
                        className={`badge dl-ver${gameVersion === id ? " on" : ""}`}
                        key={id}
                        title={`Minecraft ${id}`}
                      >
                        {id}
                      </span>
                    ))}
                    {!detailVersionsOpen && detailGameVersions.length > 12 && (
                      <span className="badge dl-ver more">
                        +{detailGameVersions.length - 12}
                      </span>
                    )}
                  </div>
                </div>
              </section>
            )}

            {projectVersions.length > 0 && (
              <section className="project-versions">
                <div className="project-section-title">可用版本</div>

                <div className="dl-vfilter">
                  <button
                    type="button"
                    className={`dl-vchip${versionFilter === "" ? " on" : ""}`}
                    onClick={() => setVersionFilter("")}
                  >
                    全部
                  </button>
                  {detailGameOptions.map((game) => (
                    <button
                      type="button"
                      className={`dl-vchip${versionFilter === game ? " on" : ""}`}
                      key={game}
                      onClick={() => setVersionFilter(game)}
                    >
                      {game}
                    </button>
                  ))}
                </div>

                <div className="dl-accordion">
                  {versionGroups.map((group) => {
                    const open = expandedGroup === group.key;
                    return (
                      <div className={`dl-acc-item${open ? " open" : ""}`} key={group.key}>
                        <button
                          type="button"
                          className="dl-acc-head"
                          aria-expanded={open}
                          onClick={() => setExpandedGroup(open ? "" : group.key)}
                        >
                          <span>
                            {LOADER_DISPLAY[group.loader] ?? group.loader} {group.game}
                            {group.preview ? " 预览版" : ""}
                          </span>
                          <ChevronDown size={15} className="dl-acc-chevron" />
                        </button>
                        {open && (
                          <div className="dl-acc-body">
                            {group.versions.map((version) => (
                              <button
                                type="button"
                                className={`dl-acc-row${selectedVersionId === version.id ? " on" : ""}`}
                                key={version.id}
                                onClick={() => setSelectedVersionId(version.id)}
                              >
                                <span className="dl-acc-ver">{version.versionNumber}</span>
                                <span className="dl-acc-date">
                                  {version.datePublished.slice(0, 10)}
                                </span>
                                <span className="dl-acc-file">
                                  {primaryFileOf(version)?.fileName ?? ""}
                                </span>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            {downloadTarget && (
              <div className="download-target download-target-inline">
                <div className="download-target-file">
                  <ResourceMark kind={kind} iconUrl={downloadTarget.iconUrl} title={downloadTarget.title} />
                  <div className="download-target-file-main">
                    <strong>{zhOf(downloadTarget)?.zh ?? downloadTarget.title}</strong>
                    <span>
                      {targetFile
                        ? `${targetFile.fileName} · ${formatBytes(targetFile.size)}`
                        : "没有可下载文件"}
                    </span>
                  </div>
                </div>

                <div className="download-target-dir">
                  <span className="download-target-label">下载到</span>
                  <div className="path" title={targetDir}>
                    {targetDir || "未选择文件夹"}
                  </div>
                  <button
                    type="button"
                    className="btn outline"
                    onClick={() => void pickTargetDir()}
                    disabled={!desktop}
                  >
                    浏览
                  </button>
                </div>

                {targetError && <ErrorState message={targetError} />}

                <div className="download-target-actions">
                  <button type="button" className="btn outline" onClick={closeDownloadTarget}>
                    取消
                  </button>
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() => void confirmDownload()}
                    disabled={!targetFile || !targetDir}
                  >
                    <Download size={15} />
                    开始下载
                  </button>
                </div>
              </div>
            )}

            <div className="project-actions">
              {detailProject.source !== "mcmod" && (
                <button
                  type="button"
                  className="btn plain project-wiki"
                  title="在 MC 百科搜索该模组的中文资料"
                  onClick={() =>
                    openExternal(
                      `https://www.mcmod.cn/s?key=${encodeURIComponent(
                        detailZh?.zh || detailProject.title
                      )}`
                    )
                  }
                >
                  <BookOpen size={15} />
                  MC 百科
                </button>
              )}
              <button type="button" className="btn outline" onClick={closeProjectDetail}>
                取消
              </button>
              {detailProject.source === "mcmod" ? (
                <button
                  type="button"
                  className="btn primary"
                  onClick={() => openExternal(detailProject.pageUrl)}
                >
                  <ExternalLink size={15} />
                  打开 MCMOD 页面
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    className={`btn plain${downloadTarget ? " is-on" : ""}`}
                    disabled={!desktop || projectVersions.length === 0}
                    title="只把文件下到指定文件夹，不装进实例、不解析前置"
                    onClick={() => {
                      const version =
                        projectVersions.find((entry) => entry.id === selectedVersionId) ?? null;
                      openDownloadTarget(detailProject, version);
                    }}
                  >
                    <Download size={15} />
                    仅下载文件
                  </button>
                  <button
                    type="button"
                    className="btn primary"
                    disabled={!desktop || projectVersions.length === 0}
                    onClick={() => {
                      setInstallTarget({
                        project: detailProject,
                        kind,
                        versions: projectVersions,
                        version:
                          projectVersions.find((entry) => entry.id === selectedVersionId) ?? null,
                      });
                    }}
                  >
                    <Package size={15} />
                    {kind === "modpack" ? "安装整合包" : "安装到实例"}
                  </button>
                </>
              )}
            </div>
          </div>
        )}
      </Modal>

      <ResourceInstallDialog
        open={installTarget !== null}
        project={installTarget?.project ?? null}
        kind={installTarget?.kind ?? kind}
        versions={installTarget?.versions ?? null}
        initialVersion={installTarget?.version ?? null}
        instances={installed}
        onClose={() => setInstallTarget(null)}
        onInstall={handleResourceInstall}
        onInstallPack={handleInstallPack}
      />

    </div>
  );
}
