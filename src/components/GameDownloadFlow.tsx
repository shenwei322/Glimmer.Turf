import { useEffect, useMemo, useRef, useState } from "react";
import {
  CalendarDays,
  ChevronRight,
  Download,
  LayoutGrid,
  ListChecks,
  List,
  LoaderCircle,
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
  getTasksSnapshot,
  registerDownloadTask,
  subscribeDownloadTasks,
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

const RENDER_BATCH = 60;
const NAME_ERROR_ID = "dlv-instance-name-error";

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

function collectActiveNames(tasks: ReturnType<typeof getTasksSnapshot>) {
  const names = new Set<string>();
  for (const task of tasks) {
    if (task.status === "queued" || task.status === "downloading" || task.status === "paused") {
      const name = (task.instanceId || task.id).trim();
      if (name) names.add(name);
    }
  }
  return names as ReadonlySet<string>;
}

function activeKeyOf(names: ReadonlySet<string>) {
  return [...names].sort().join("\n");
}

/// UTF-8 字节数，对应 Rust 侧 `str::len()`；中文每字 3 字节，不能按 JS 字符数算。
function utf8Length(value: string) {
  let bytes = 0;
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    bytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
  }
  return bytes;
}

/// 与 src-tauri/src/download.rs 的 sanitize_instance 保持同一组规则与提示。
function validateInstanceName(
  value: string,
  installedIds: ReadonlySet<string>,
  activeNames: ReadonlySet<string>
) {
  const name = value.trim();
  if (!name) return "实例名不能为空";
  if (
    name === "." ||
    name === ".." ||
    /[/\\:*?"<>|]/.test(name)
  ) {
    return '实例名不能包含路径符号或 : * ? " < > |';
  }
  if (utf8Length(name) > 64) return "实例名过长：最多 64 字节，约 21 个汉字";
  if (name.endsWith(".")) return "实例名不能以点或空格结尾";
  const stem = name.split(".")[0].toUpperCase();
  if (
    stem === "CON" ||
    stem === "PRN" ||
    stem === "AUX" ||
    stem === "NUL" ||
    /^(?:COM|LPT)[0-9]$/.test(stem)
  ) {
    return `「${name}」是 Windows 保留名，请换一个实例名`;
  }
  if (installedIds.has(name)) return `已有名为「${name}」的实例，请换一个实例名`;
  if (activeNames.has(name)) return `「${name}」正在被进行中的任务使用，请换一个实例名`;
  return "";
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
  onToast: (message: string) => void;
  embedded?: boolean;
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
  onToast,
  embedded = false,
}: GameDownloadFlowProps) {
  const [step, setStep] = useState<"select" | "configure">("select");
  const [category, setCategory] = useState<VersionCategory>("all");
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<GameSort>("recommended");
  const [view, setView] = useState<"grid" | "list">("grid");
  const [renderLimit, setRenderLimit] = useState(RENDER_BATCH);
  const [selected, setSelected] = useState<VersionEntry | null>(null);
  const [instanceName, setInstanceName] = useState("");
  const [loaderKind, setLoaderKind] = useState("vanilla");
  const [loaderVersions, setLoaderVersions] = useState<LoaderVersion[]>([]);
  const [loaderVersion, setLoaderVersion] = useState("");
  const [loaderLoading, setLoaderLoading] = useState(false);
  const [loaderError, setLoaderError] = useState("");
  const [starting, setStarting] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const nameEdited = useRef(false);
  const loaderSeq = useRef(0);
  const startingRef = useRef(false);
  const installedIds = useMemo(() => new Set(installed.map((entry) => entry.id)), [installed]);
  const [activeNames, setActiveNames] = useState<ReadonlySet<string>>(() =>
    collectActiveNames(getTasksSnapshot())
  );
  const activeKeyRef = useRef(activeKeyOf(activeNames));

  // 只在「占用中的实例名」真正变化时更新校验，普通进度事件不触发版本区重渲染。
  useEffect(() => {
    const sync = () => {
      const next = collectActiveNames(getTasksSnapshot());
      const key = activeKeyOf(next);
      if (key === activeKeyRef.current) return;
      activeKeyRef.current = key;
      setActiveNames(next);
    };
    sync();
    return subscribeDownloadTasks(sync);
  }, []);

  // 提交成功后本任务本身会占用该名字，此时保持提交锁即可，不再把实例名标成冲突。
  const nameError = starting ? "" : validateInstanceName(instanceName, installedIds, activeNames);
  const trimmedName = instanceName.trim();

  const nextInstanceName = (base: string) => {
    const taken = (name: string) => installedIds.has(name) || activeNames.has(name);
    if (!taken(base)) return base;
    for (let index = 2; index < 1000; index += 1) {
      const candidate = `${base}-${index}`;
      if (!taken(candidate)) return candidate;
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
  const visibleVersions = filtered.slice(0, renderLimit);

  const setFilterCategory = (value: VersionCategory) => {
    setCategory(value);
    setRenderLimit(RENDER_BATCH);
  };

  const setFilterQuery = (value: string) => {
    setQuery(value);
    setRenderLimit(RENDER_BATCH);
  };

  const setFilterSort = (value: GameSort) => {
    setSort(value);
    setRenderLimit(RENDER_BATCH);
  };

  const clearFilters = () => {
    setQuery("");
    setCategory("all");
    setSort("recommended");
    setRenderLimit(RENDER_BATCH);
  };

  const selectVersion = (version: VersionEntry) => {
    loaderSeq.current += 1;
    startingRef.current = false;
    setSelected(version);
    setStep("configure");
    setLoaderKind("vanilla");
    setLoaderVersions([]);
    setLoaderVersion("");
    setLoaderLoading(false);
    setLoaderError("");
    setSubmitError("");
    setStarting(false);
    nameEdited.current = false;
    setInstanceName(nextInstanceName(version.id));
  };

  const backToSelect = () => {
    if (startingRef.current) return;
    loaderSeq.current += 1;
    setStep("select");
    setLoaderLoading(false);
    setLoaderError("");
    setSubmitError("");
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
    setLoaderError("");
    setSubmitError("");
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
      if (seq === loaderSeq.current) {
        const message = errorText(error);
        setLoaderError(message);
        onToast(message);
      }
    } finally {
      if (seq === loaderSeq.current) setLoaderLoading(false);
    }
  };

  const pickLoader = (id: string) => {
    if (startingRef.current) return;
    setSubmitError("");
    setLoaderKind(id);
    if (id === "vanilla") {
      loaderSeq.current += 1;
      setLoaderVersions([]);
      setLoaderVersion("");
      setLoaderError("");
      setLoaderLoading(false);
      if (!nameEdited.current) setInstanceName(autoName("vanilla"));
      return;
    }
    if (!nameEdited.current) setInstanceName(autoName(id));
    void loadLoaderVersions(id);
  };

  const start = async () => {
    if (!selected || startingRef.current) return;
    const issue = validateInstanceName(instanceName, installedIds, activeNames);
    if (issue) {
      setSubmitError(issue);
      onToast(issue);
      return;
    }
    const name = trimmedName;
    const loader = loaderKind === "vanilla" ? null : LOADERS.find((entry) => entry.id === loaderKind) ?? null;
    if (loaderKind !== "vanilla" && !loader) {
      const message = "所选加载器不可用，请重新选择";
      setSubmitError(message);
      onToast(message);
      return;
    }
    if (loader && (!loaderVersion || !loaderVersions.some((entry) => entry.version === loaderVersion))) {
      const message = loaderError
        ? `读取 ${loader.label} 版本失败，请重试后再开始下载`
        : `请为 ${loader.label} 选择有效的加载器版本`;
      setSubmitError(message);
      onToast(message);
      return;
    }
    const isolated = settings?.isolated ?? true;
    const gameVersion = selected.id;
    startingRef.current = true;
    setStarting(true);
    setSubmitError("");
    if (!loader) {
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
        const message = errorText(error);
        startingRef.current = false;
        setStarting(false);
        setSubmitError(message);
        onToast(message);
      }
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
      const message = errorText(error);
      startingRef.current = false;
      setStarting(false);
      setSubmitError(message);
      onToast(message);
    }
  };

  const refreshButton = (
    <button
      type="button"
      className="btn outline"
      onClick={onReloadManifest}
      disabled={!desktop || loadingManifest}
    >
      <RotateCw size={15} className={loadingManifest ? "spin" : undefined} aria-hidden="true" />
      刷新
    </button>
  );

  if (step === "configure" && selected) {
    const selectedCategory = categoryOf(selected);
    const loader = loaderKind === "vanilla" ? null : LOADERS.find((entry) => entry.id === loaderKind) ?? null;
    const loaderListed = loaderVersions.some((entry) => entry.version === loaderVersion);
    const validLoaderVersion =
      Boolean(loader) && !loaderLoading && !loaderError && loaderVersion !== "" && loaderListed;
    const noLoaderVersion =
      Boolean(loader) && !loaderLoading && !loaderError && loaderVersions.length === 0;
    const startDisabled =
      starting ||
      Boolean(nameError) ||
      !trimmedName ||
      loaderLoading ||
      (Boolean(loader) && (!validLoaderVersion || noLoaderVersion));
    const isolated = settings?.isolated ?? true;
    const namePreview = trimmedName || "未填写实例名";
    return (
      <>
        <header className={embedded ? "dlv-subhead" : "page-head dlv-head"}>
          <div>
            <BackLink onBack={backToSelect} label="重新选择版本" />
            {embedded ? (
              <h2 className="dl-section-title">配置安装</h2>
            ) : (
              <h1 className="page-title">配置安装</h1>
            )}
          </div>
        </header>

        <div className={`dlv-config-card${starting ? " is-busy" : ""}`} aria-busy={starting}>
          <div className="dlv-config-body">
            <label className="dlv-field">
              <span className="dlv-field-label">实例名称</span>
              <input
                className={`input dlv-input${nameError ? " is-invalid" : ""}`}
                value={instanceName}
                disabled={starting}
                onChange={(event) => {
                  nameEdited.current = true;
                  setInstanceName(event.target.value);
                  setSubmitError("");
                }}
                placeholder="用于区分同版本的多个实例"
                aria-label="实例名称"
                aria-invalid={nameError ? true : undefined}
                aria-describedby={nameError ? NAME_ERROR_ID : undefined}
                autoComplete="off"
                spellCheck={false}
              />
              {nameError ? (
                <p className="dlv-field-error" id={NAME_ERROR_ID} role="alert">
                  {nameError}
                </p>
              ) : (
                <p className="dlv-field-hint">用作新实例目录名，不能包含路径符号或 Windows 保留名。</p>
              )}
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
                  <CalendarDays size={12} aria-hidden="true" />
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
                    <div className="dlv-select-loading" role="status">
                      <LoaderCircle size={14} className="spin" aria-hidden="true" />
                      正在读取版本
                    </div>
                  ) : loaderError ? (
                    <div className="dlv-loader-error">
                      <span className="dlv-field-error">读取 {loader.label} 版本失败：{loaderError}</span>
                      <button
                        type="button"
                        className="btn outline dlv-retry"
                        onClick={() => void loadLoaderVersions(loaderKind)}
                        disabled={starting}
                      >
                        <RotateCw size={13} aria-hidden="true" />
                        重试
                      </button>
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
                        if (startingRef.current) return;
                        setLoaderVersion(value);
                        setSubmitError("");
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
                  <div className="dlv-select-empty">原版无需选择加载器</div>
                )}
              </div>
              {loader && noLoaderVersion && (
                <p className="dlv-field-error">{selected.id} 没有可用的 {loader.label}，请换个加载器或返回重新选择版本。</p>
              )}
              {loader && !loaderLoading && !loaderError && loaderVersions.length > 0 && !validLoaderVersion && (
                <p className="dlv-field-error">请选择一个有效的 {loader.label} 版本后再开始下载。</p>
              )}
            </div>

            <div className="dlv-plan" role="group" aria-label="即将安装的内容">
              <div className="dlv-plan-head">
                <ListChecks size={15} aria-hidden="true" />
                <strong>即将安装</strong>
              </div>
              <dl className="dlv-plan-list">
                <div className="dlv-plan-row">
                  <dt>游戏版本</dt>
                  <dd>Minecraft {selected.id}</dd>
                </div>
                <div className="dlv-plan-row">
                  <dt>加载器</dt>
                  <dd>
                    {loader ? (
                      <>
                        <span className={`dlv-loader-tag loader-${loader.id}`}>{loader.label}</span>
                        <span>{loaderVersion || "未选择版本"}</span>
                      </>
                    ) : (
                      <span>原版（不安装加载器）</span>
                    )}
                  </dd>
                </div>
                <div className="dlv-plan-row">
                  <dt>新实例</dt>
                  <dd>
                    <strong>{namePreview}</strong>
                    <span className="dlv-plan-scope">{isolated ? "隔离目录" : "共享目录"}</span>
                  </dd>
                </div>
              </dl>
            </div>

            {submitError && (
              <div className="dlv-submit-error" role="alert">
                {submitError}
              </div>
            )}
          </div>

          <div className="dlv-config-foot">
            <button type="button" className="btn outline" onClick={backToSelect} disabled={starting}>
              取消
            </button>
            <button type="button" className="btn primary" onClick={() => void start()} disabled={startDisabled}>
              {starting ? (
                <>
                  <LoaderCircle size={15} className="spin" aria-hidden="true" />
                  正在加入队列
                </>
              ) : (
                <>
                  <Download size={15} aria-hidden="true" />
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
      <header className={embedded ? "dlv-subhead" : "page-head dlv-head"}>
        <div>
          {!embedded && <BackLink onBack={onBack} />}
          {embedded ? (
            <h2 className="dl-section-title">下载新版本</h2>
          ) : (
            <h1 className="page-title">下载新版本</h1>
          )}
          <p className={embedded ? "dl-section-sub" : "page-sub"}>
            {manifest && versions.length > 0
              ? category === "all" && !query.trim()
                ? `共 ${versions.length} 个版本`
                : `匹配 ${filtered.length} 个，共 ${versions.length} 个版本`
              : "选择游戏版本后可配置加载器"}
          </p>
        </div>
        <div className="head-actions">
          {refreshButton}
        </div>
      </header>

      <div className="dlv-filter-card">
        <div className="dlv-categories" role="group" aria-label="版本类型">
          {CATEGORIES.map((entry) => (
            <button
              key={entry.value}
              type="button"
              aria-pressed={category === entry.value}
              className={`dlv-category${category === entry.value ? " on" : ""}`}
              onClick={() => setFilterCategory(entry.value)}
            >
              {entry.label}
            </button>
          ))}
        </div>

        <div className="dlv-controls">
          <SearchField
            className="dlv-search"
            placeholder="搜索版本号…"
            value={query}
            onChange={setFilterQuery}
          />
          <div className="dlv-sort">
            <Select
              value={sort}
              options={SORTS}
              onChange={(value) => setFilterSort(value as GameSort)}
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
            {view === "grid" ? <List size={16} aria-hidden="true" /> : <LayoutGrid size={16} aria-hidden="true" />}
          </button>
        </div>
      </div>

      {!desktop && (
        <EmptyState label="下载功能需在桌面窗口中运行" hint="请从桌面应用打开" />
      )}
      {desktop && loadingManifest && !manifest && (
        <div
          className={`dlv-versions is-${view}`}
          role="status"
          aria-live="polite"
          aria-busy="true"
          aria-label="正在加载版本列表"
        >
          {Array.from({ length: 12 }).map((_, index) => (
            <div className="dlv-card dlv-skeleton-card" key={index} aria-hidden="true">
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
      {desktop && manifest && versions.length === 0 && (
        <div className="dlv-empty-state">
          <EmptyState label="版本清单为空" hint="暂时没有可下载的版本，刷新清单后再试" />
          <button type="button" className="btn outline" onClick={onReloadManifest} disabled={loadingManifest}>
            <RotateCw size={15} className={loadingManifest ? "spin" : undefined} aria-hidden="true" />
            刷新版本清单
          </button>
        </div>
      )}
      {desktop && manifest && versions.length > 0 && filtered.length === 0 && (
        <div className="dlv-empty-state">
          <EmptyState label="没有匹配的版本" hint="试试其他关键词或版本类型，或清除当前筛选" />
          <button type="button" className="btn outline" onClick={clearFilters}>
            <RotateCw size={15} aria-hidden="true" />
            清除筛选
          </button>
        </div>
      )}
      {desktop && manifest && filtered.length > 0 && (
        <>
          {view === "grid" ? (
            <div className="dlv-versions is-grid">
              {visibleVersions.map((version) => {
                const versionCategory = categoryOf(version);
                const group = versionGroupOf(version);
                const isLatest = versionCategory === "release" && version.id === manifest.latestRelease;
                const installedHere = installedIds.has(version.id);
                return (
                  <button
                    key={version.id}
                    type="button"
                    className={`dlv-card dlv-grid-card${isLatest ? " is-latest" : ""}`}
                    onClick={() => selectVersion(version)}
                  >
                    <span className="dlv-card-head">
                      <McVersionIcon size={24} group={group} />
                      <span className="dlv-card-id">{version.id}</span>
                      {installedHere && (
                        <>
                          <span className="dlv-installed-dot" title="已有同名实例" aria-hidden="true" />
                          <span className="sr-only">已有同名实例</span>
                        </>
                      )}
                    </span>
                    <span className={`dlv-type-badge category-${versionCategory}${isLatest ? " is-latest" : ""}`}>
                      {isLatest ? "最新正式版" : CATEGORY_LABEL[versionCategory]}
                    </span>
                    <span className="dlv-card-date">
                      <CalendarDays size={12} aria-hidden="true" />
                      {version.releaseTime.slice(0, 10)}
                    </span>
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="dlv-versions is-list">
              {visibleVersions.map((version) => {
                const versionCategory = categoryOf(version);
                const group = versionGroupOf(version);
                const isLatest = versionCategory === "release" && version.id === manifest.latestRelease;
                const installedHere = installedIds.has(version.id);
                return (
                  <button
                    key={version.id}
                    type="button"
                    className={`dlv-card dlv-list-card${isLatest ? " is-latest" : ""}`}
                    onClick={() => selectVersion(version)}
                  >
                    <span className="dlv-list-main">
                      <span className="dlv-card-head">
                        <McVersionIcon size={24} group={group} />
                        <span className="dlv-card-id">{version.id}</span>
                        <span className={`dlv-type-badge category-${versionCategory}${isLatest ? " is-latest" : ""}`}>
                          {isLatest ? "最新正式版" : CATEGORY_LABEL[versionCategory]}
                        </span>
                        {installedHere && (
                          <>
                            <span className="dlv-installed-dot" title="已有同名实例" aria-hidden="true" />
                            <span className="sr-only">已有同名实例</span>
                          </>
                        )}
                      </span>
                      <span className="dlv-card-date">
                        <CalendarDays size={12} aria-hidden="true" />
                        {version.releaseTime.slice(0, 10)}
                      </span>
                    </span>
                    <span className="dlv-list-action">
                      选择
                      <ChevronRight size={15} aria-hidden="true" />
                    </span>
                  </button>
                );
              })}
            </div>
          )}
          {visibleVersions.length < filtered.length && (
            <div className="dlv-more">
              <button
                type="button"
                className="btn outline"
                onClick={() => setRenderLimit((value) => value + RENDER_BATCH)}
              >
                加载更多版本（剩余 {filtered.length - visibleVersions.length}）
              </button>
            </div>
          )}
        </>
      )}
    </>
  );
}
