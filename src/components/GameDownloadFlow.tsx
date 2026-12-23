import { useMemo, useRef, useState } from "react";
import {
  CalendarDays,
  ChevronRight,
  Download,
  LayoutGrid,
  ListChecks,
  List,
  LoaderCircle,
  Package,
  RotateCw,
} from "lucide-react";
import { BackLink } from "./BackLink";
import { EmptyState } from "./EmptyState";
import { ErrorState } from "./ErrorState";
import { McVersionIcon } from "./McVersionIcon";
import { SearchField } from "./SearchField";
import { Select } from "./Select";
import {
  downloadApi,
  type InstalledVersion,
  type LauncherSettings,
  type LoaderVersion,
  type ManifestView,
  type VersionEntry,
} from "../lib/download";
import {
  failDownloadTask,
  registerDownloadTask,
  type RetrySpec,
} from "../lib/downloadTasks";
import { isAprilFoolsVersionId, type VersionGroup } from "../lib/version-block";

const LOADERS: { id: string; label: string; note: string }[] = [
  { id: "fabric", label: "Fabric", note: "轻量模组加载器" },
  { id: "quilt", label: "Quilt", note: "Fabric 兼容分支" },
  { id: "forge", label: "Forge", note: "经典模组加载器" },
  { id: "neoforge", label: "NeoForge", note: "Forge 分支" },
  { id: "legacyfabric", label: "LegacyFabric", note: "旧版本 Fabric 分支" },
  { id: "babric", label: "Babric", note: "Beta 版 Fabric 分支" },
  { id: "optifine", label: "OptiFine", note: "独立光影 / 优化补丁" },
  { id: "liteloader", label: "LiteLoader", note: "旧版轻量模组加载器" },
];

type VersionCategory =
  | "all"
  | "release"
  | "snapshot"
  | "april_fools"
  | "old_beta"
  | "old_alpha";

type GameSort = "recommended" | "newest" | "oldest" | "name-asc" | "name-desc";

const CATEGORIES: { value: VersionCategory; label: string }[] = [
  { value: "all", label: "全部" },
  { value: "release", label: "正式版" },
  { value: "snapshot", label: "快照" },
  { value: "april_fools", label: "愚人节版" },
  { value: "old_beta", label: "旧版 Beta" },
  { value: "old_alpha", label: "旧版 Alpha" },
];

const SORTS: { value: GameSort; label: string }[] = [
  { value: "recommended", label: "推荐" },
  { value: "newest", label: "最新发布" },
  { value: "oldest", label: "最早发布" },
  { value: "name-asc", label: "名称 A-Z" },
  { value: "name-desc", label: "名称 Z-A" },
];

const CATEGORY_LABEL: Record<Exclude<VersionCategory, "all">, string> = {
  release: "正式版",
  snapshot: "快照",
  april_fools: "愚人节",
  old_beta: "旧版 Beta",
  old_alpha: "旧版 Alpha",
};

function errorText(error: unknown) {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  return "操作失败";
}

function versionGroupOf(version: VersionEntry): VersionGroup {
  if (isAprilFoolsVersionId(version.id)) return "april";
  if (version.kind === "快照") {
    return version.releaseTime.slice(5, 10) === "04-01" ? "april" : "snapshot";
  }
  if (version.kind.startsWith("旧版")) return "ancient";
  return Number(version.releaseTime.slice(0, 4)) < 2011 ? "ancient" : "release";
}

function categoryOf(version: VersionEntry): Exclude<VersionCategory, "all"> {
  if (version.kind === "旧版 Beta") return "old_beta";
  if (version.kind === "旧版 Alpha") return "old_alpha";
  const group = versionGroupOf(version);
  if (group === "april") return "april_fools";
  if (group === "snapshot") return "snapshot";
  if (group === "ancient") {
    return /^b\d/i.test(version.id) || /beta/i.test(version.id) ? "old_beta" : "old_alpha";
  }
  return "release";
}

export interface GameDownloadFlowProps {
  manifest: ManifestView | null;
  loadingManifest: boolean;
  manifestError: string;
  onReloadManifest: () => void;
  installed: InstalledVersion[];
  settings: LauncherSettings | null;
  desktop: boolean;
  onBack: () => void;
  onOpenTasks: () => void;
  onBrowseResources: () => void;
  taskCount: number;
  onToast: (message: string) => void;
}

export function GameDownloadFlow({
  manifest,
  loadingManifest,
  manifestError,
  onReloadManifest,
  installed,
  settings,
  desktop,
  onBack,
  onOpenTasks,
  onBrowseResources,
  taskCount,
  onToast,
}: GameDownloadFlowProps) {
  const [step, setStep] = useState<"select" | "configure">("select");
  const [category, setCategory] = useState<VersionCategory>("all");
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<GameSort>("recommended");
  const [view, setView] = useState<"grid" | "list">("grid");
  const [selected, setSelected] = useState<VersionEntry | null>(null);
  const [instanceName, setInstanceName] = useState("");
  const [loaderKind, setLoaderKind] = useState("vanilla");
  const [loaderVersions, setLoaderVersions] = useState<LoaderVersion[]>([]);
  const [loaderVersion, setLoaderVersion] = useState("");
  const [loaderLoading, setLoaderLoading] = useState(false);
  const [starting, setStarting] = useState(false);
  const nameEdited = useRef(false);
  const loaderSeq = useRef(0);
  const installedIds = useMemo(() => new Set(installed.map((entry) => entry.id)), [installed]);

  const nextInstanceName = (base: string) => {
    if (!installedIds.has(base)) return base;
    for (let index = 2; index < 1000; index += 1) {
      const candidate = `${base}-${index}`;
      if (!installedIds.has(candidate)) return candidate;
    }
    return `${base}-copy`;
  };

  const versions = useMemo(() => manifest?.versions ?? [], [manifest]);
  const filtered = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    const searched = versions.filter(
      (version) => !keyword || version.id.toLowerCase().includes(keyword)
    );
    const matched = searched.filter(
      (version) => category === "all" || categoryOf(version) === category
    );
    const indexed = matched.map((version, index) => ({ version, index }));
    indexed.sort((left, right) => {
      if (sort === "recommended") return left.index - right.index;
      if (sort === "newest") {
        return new Date(right.version.releaseTime).getTime() - new Date(left.version.releaseTime).getTime();
      }
      if (sort === "oldest") {
        return new Date(left.version.releaseTime).getTime() - new Date(right.version.releaseTime).getTime();
      }
      const order = left.version.id.localeCompare(right.version.id, undefined, { numeric: true });
      return sort === "name-asc" ? order : -order;
    });
    return indexed.map((entry) => entry.version);
  }, [versions, query, category, sort]);

  const selectVersion = (version: VersionEntry) => {
    loaderSeq.current += 1;
    setSelected(version);
    setStep("configure");
    setLoaderKind("vanilla");
    setLoaderVersions([]);
    setLoaderVersion("");
    setLoaderLoading(false);
    setStarting(false);
    nameEdited.current = false;
    setInstanceName(nextInstanceName(version.id));
  };

  const backToSelect = () => {
    loaderSeq.current += 1;
    setStep("select");
    setLoaderLoading(false);
    setStarting(false);
  };

  const autoName = (loader: string, version?: string) => {
    if (!selected) return instanceName;
    if (loader === "vanilla") return nextInstanceName(selected.id);
    return nextInstanceName(version ? `${selected.id}-${loader}-${version}` : `${selected.id}-${loader}`);
  };

  const loadLoaderVersions = async (loaderId: string) => {
    if (!selected) return;
    const seq = ++loaderSeq.current;
    setLoaderVersions([]);
    setLoaderVersion("");
    setLoaderLoading(true);
    const label = LOADERS.find((loader) => loader.id === loaderId)?.label ?? loaderId;
    try {
      const list = await downloadApi.listLoaderVersions(loaderId, selected.id);
      if (seq !== loaderSeq.current) return;
      if (!list.length) {
        onToast(`${selected.id} 没有可用的 ${label} 版本`);
        return;
      }
      const recommended = list.find((entry) => entry.stable);
      const ordered = recommended ? [recommended, ...list.filter((entry) => entry !== recommended)] : list;
      setLoaderVersions(ordered);
      const picked = recommended?.version ?? list[0]?.version ?? "";
      setLoaderVersion(picked);
      if (!nameEdited.current && picked) {
        setInstanceName(nextInstanceName(`${selected.id}-${loaderId}-${picked}`));
      }
    } catch (error) {
      if (seq === loaderSeq.current) onToast(errorText(error));
    } finally {
      if (seq === loaderSeq.current) setLoaderLoading(false);
    }
  };

  const pickLoader = (id: string) => {
    setLoaderKind(id);
    if (id === "vanilla") {
      loaderSeq.current += 1;
      setLoaderVersions([]);
      setLoaderVersion("");
      setLoaderLoading(false);
      if (!nameEdited.current) setInstanceName(autoName("vanilla"));
      return;
    }
    if (!nameEdited.current) setInstanceName(autoName(id));
    void loadLoaderVersions(id);
  };

  const start = async () => {
    if (!selected || starting) return;
    const name = instanceName.trim();
    if (!name) {
      onToast("请填写实例名");
      return;
    }
    const isolated = settings?.isolated ?? true;
    const gameVersion = selected.id;
    setStarting(true);
    if (loaderKind === "vanilla") {
      const taskId = name;
      const retry: RetrySpec = { kind: "game", versionId: gameVersion, instanceId: taskId, isolated };
      registerDownloadTask({
        taskId,
        name,
        kind: "game",
        group: "game",
        gameVersion,
        versionId: gameVersion,
        instanceId: taskId,
        createdAt: Date.now(),
        retry,
      });
      try {
        await downloadApi.start(gameVersion, name, isolated);
        onToast(`已加入下载队列：${name}`);
        onOpenTasks();
      } catch (error) {
        failDownloadTask(taskId, error);
        onToast(errorText(error));
        setStarting(false);
      }
      return;
    }
    const loader = LOADERS.find((entry) => entry.id === loaderKind);
    if (!loader || !loaderVersion) {
      onToast("请选择加载器版本");
      setStarting(false);
      return;
    }
    try {
      const taskId = await downloadApi.startLoaderInstall(
        loader.id,
        gameVersion,
        loaderVersion,
        name,
        isolated
      );
      registerDownloadTask({
        taskId,
        name,
        kind: "loader",
        group: "game",
        gameVersion,
        loader: loader.label,
        loaderVersion,
        versionId: gameVersion,
        instanceId: taskId,
        createdAt: Date.now(),
        retry: {
          kind: "loader",
          loader: loader.id,
          gameVersion,
          loaderVersion,
          instanceName: name,
          isolated,
        },
      });
      onToast(`已加入下载队列：${name}`);
      onOpenTasks();
    } catch (error) {
      onToast(errorText(error));
      setStarting(false);
    }
  };

  const refreshButton = (
    <button
      type="button"
      className="btn outline"
      onClick={onReloadManifest}
      disabled={!desktop || loadingManifest}
    >
      <RotateCw size={15} className={loadingManifest ? "spin" : undefined} />
      刷新
    </button>
  );

  if (step === "configure" && selected) {
    const selectedCategory = categoryOf(selected);
    const loader = loaderKind === "vanilla" ? null : LOADERS.find((entry) => entry.id === loaderKind) ?? null;
    const noLoaderVersion = Boolean(loader) && !loaderLoading && loaderVersions.length === 0;
    const startDisabled =
      starting ||
      !instanceName.trim() ||
      loaderLoading ||
      (Boolean(loader) && (!loaderVersion || noLoaderVersion));
    return (
      <>
        <header className="page-head dlv-head">
          <div>
            <BackLink onBack={backToSelect} label="重新选择版本" />
            <h1 className="page-title">配置安装</h1>
            <p className="page-sub">设置实例名称与加载器，随后在下载中心查看安装进度</p>
          </div>
        </header>

        <div className="dlv-config-card">
          <div className="dlv-config-body">
            <label className="dlv-field">
              <span className="dlv-field-label">实例名称</span>
              <input
                className="input dlv-input"
                value={instanceName}
                onChange={(event) => {
                  nameEdited.current = true;
                  setInstanceName(event.target.value);
                }}
                placeholder="用于区分同版本的多个实例"
                aria-label="实例名称"
              />
            </label>

            <div className="dlv-field">
              <span className="dlv-field-label">游戏版本</span>
              <div className="dlv-version-readonly">
                <McVersionIcon size={22} group={versionGroupOf(selected)} />
                <strong>{selected.id}</strong>
                <span className={`dlv-type-badge category-${selectedCategory}`}>
                  {CATEGORY_LABEL[selectedCategory]}
                </span>
                <span className="dlv-release-date">
                  <CalendarDays size={12} />
                  {selected.releaseTime.slice(0, 10)}
                </span>
              </div>
            </div>

            <div className="dlv-field">
              <span className="dlv-field-label">加载器</span>
              <div className="dlv-loader-row">
                <Select
                  value={loaderKind}
                  options={[
                    { value: "vanilla", label: "原版（不安装加载器）" },
                    ...LOADERS.map((entry) => ({
                      value: entry.id,
                      label: entry.label,
                      hint: entry.note,
                    })),
                  ]}
                  onChange={pickLoader}
                  ariaLabel="加载器"
                />
                {loader ? (
                  loaderLoading ? (
                    <div className="dlv-select-loading">
                      <LoaderCircle size={14} className="spin" />
                      正在读取版本
                    </div>
                  ) : loaderVersions.length > 0 ? (
                    <Select
                      value={loaderVersion}
                      options={loaderVersions.map((entry) => ({
                        value: entry.version,
                        label: entry.version,
                        hint: entry.stable ? "推荐" : undefined,
                      }))}
                      onChange={(value) => {
                        setLoaderVersion(value);
                        if (!nameEdited.current && value) {
                          setInstanceName(nextInstanceName(`${selected.id}-${loaderKind}-${value}`));
                        }
                      }}
                      ariaLabel="加载器版本"
                    />
                  ) : (
                    <div className="dlv-select-empty">没有可用版本</div>
                  )
                ) : (
                  <div className="dlv-select-empty">选择加载器后读取可用版本</div>
                )}
              </div>
              {loader && noLoaderVersion && (
                <p className="dlv-field-error">{selected.id} 没有可用的 {loader.label}，请换个加载器或返回重新选择版本。</p>
              )}
              {loader && loaderVersion && (
                <div className="dlv-loader-summary">
                  <span className={`dlv-loader-tag loader-${loaderKind}`}>{loader.label}</span>
                  <span>{loaderVersion}{loaderVersions.find((entry) => entry.version === loaderVersion)?.stable ? "（推荐）" : ""}</span>
                </div>
              )}
            </div>

            <div className="dlv-note">
              <Download size={14} />
              <span>
                {loader
                  ? `将下载 Minecraft ${selected.id} 原版与 ${loader.label} ${loaderVersion || "所选版本"}，并在后台安装到新实例「${instanceName.trim() || selected.id}」。`
                  : `将下载 Minecraft ${selected.id} 原版客户端，并在后台安装到新实例「${instanceName.trim() || selected.id}」。`}
              </span>
            </div>
          </div>

          <div className="dlv-config-foot">
            <button type="button" className="btn outline" onClick={backToSelect} disabled={starting}>
              取消
            </button>
            <button type="button" className="btn primary" onClick={() => void start()} disabled={startDisabled}>
              {starting ? (
                <>
                  <LoaderCircle size={15} className="spin" />
                  正在加入队列
                </>
              ) : (
                <>
                  <Download size={15} />
                  开始下载
                </>
              )}
            </button>
          </div>
        </div>
      </>
    );
  }

  return (
    <>
      <header className="page-head dlv-head">
        <div>
          <BackLink onBack={onBack} />
          <h1 className="page-title">下载新版本</h1>
          <p className="page-sub">选择 Minecraft 版本，按需搭配加载器并创建实例</p>
        </div>
        <div className="head-actions">
          <button type="button" className="btn outline" onClick={onOpenTasks}>
            <ListChecks size={15} />
            下载任务{taskCount > 0 ? ` ${taskCount}` : ""}
          </button>
          <button type="button" className="btn outline" onClick={onBrowseResources}>
            <Package size={15} />
            社区资源
          </button>
          {refreshButton}
        </div>
      </header>

      <div className="dlv-filter-card">
        <div className="dlv-category-block">
          <span className="dlv-eyebrow">版本类型</span>
          <div className="dlv-categories" role="tablist" aria-label="版本类型">
            {CATEGORIES.map((entry) => (
              <button
                key={entry.value}
                type="button"
                role="tab"
                aria-selected={category === entry.value}
                className={`dlv-category${category === entry.value ? " on" : ""}`}
                onClick={() => setCategory(entry.value)}
              >
                {entry.label}
              </button>
            ))}
          </div>
        </div>

        <div className="dlv-controls">
          <SearchField
            className="dlv-search"
            placeholder="搜索版本号…"
            value={query}
            onChange={setQuery}
          />
          <div className="dlv-sort">
            <Select
              value={sort}
              options={SORTS}
              onChange={(value) => setSort(value as GameSort)}
              ariaLabel="排序方式"
            />
          </div>
          <button
            type="button"
            className="dlv-view-toggle"
            aria-label={view === "grid" ? "切换为列表视图" : "切换为网格视图"}
            title={view === "grid" ? "切换为列表视图" : "切换为网格视图"}
            onClick={() => setView((previous) => (previous === "grid" ? "list" : "grid"))}
          >
            {view === "grid" ? <List size={16} /> : <LayoutGrid size={16} />}
          </button>
        </div>

        <div className="dlv-counts">
          <span>共 {versions.length} 个远程版本</span>
          <span>筛选后 {filtered.length} 个</span>
        </div>
      </div>

      {!desktop && (
        <EmptyState label="下载功能需在桌面窗口中运行" hint="请从桌面应用打开" />
      )}
      {desktop && loadingManifest && !manifest && (
        <div className={`dlv-versions is-${view}`} aria-label="正在加载版本列表">
          {Array.from({ length: 12 }).map((_, index) => (
            <div className="dlv-card dlv-skeleton-card" key={index}>
              <span className="dlv-skeleton-line w-40" />
              <span className="dlv-skeleton-line w-20" />
              <span className="dlv-skeleton-line w-32" />
            </div>
          ))}
        </div>
      )}
      {desktop && manifestError && !manifest && (
        <ErrorState message={manifestError} onRetry={onReloadManifest} />
      )}
      {desktop && manifest && (
        filtered.length === 0 ? (
          <EmptyState label="没有匹配的版本" hint="试试其他关键词或版本类型" />
        ) : view === "grid" ? (
          <div className="dlv-versions is-grid">
            {filtered.map((version) => {
              const versionCategory = categoryOf(version);
              const group = versionGroupOf(version);
              return (
                <button
                  key={version.id}
                  type="button"
                  className="dlv-card dlv-grid-card"
                  onClick={() => selectVersion(version)}
                >
                  <span className="dlv-card-head">
                    <McVersionIcon size={24} group={group} />
                    <span className="dlv-card-id">{version.id}</span>
                    {installedIds.has(version.id) && <span className="dlv-installed-dot" title="已有同名实例" />}
                  </span>
                  <span className={`dlv-type-badge category-${versionCategory}`}>
                    {CATEGORY_LABEL[versionCategory]}
                  </span>
                  <span className="dlv-card-date">
                    <CalendarDays size={12} />
                    {version.releaseTime.slice(0, 10)}
                  </span>
                </button>
              );
            })}
          </div>
        ) : (
          <div className="dlv-versions is-list">
            {filtered.map((version) => {
              const versionCategory = categoryOf(version);
              const group = versionGroupOf(version);
              return (
                <button
                  key={version.id}
                  type="button"
                  className="dlv-card dlv-list-card"
                  onClick={() => selectVersion(version)}
                >
                  <span className="dlv-list-main">
                    <span className="dlv-card-head">
                      <McVersionIcon size={24} group={group} />
                      <span className="dlv-card-id">{version.id}</span>
                      <span className={`dlv-type-badge category-${versionCategory}`}>
                        {CATEGORY_LABEL[versionCategory]}
                      </span>
                      {installedIds.has(version.id) && <span className="dlv-installed-dot" title="已有同名实例" />}
                    </span>
                    <span className="dlv-card-date">
                      <CalendarDays size={12} />
                      {version.releaseTime.slice(0, 10)}
                    </span>
                  </span>
                  <span className="dlv-list-action">
                    选择
                    <ChevronRight size={15} />
                  </span>
                </button>
              );
            })}
          </div>
        )
      )}
    </>
  );
}
