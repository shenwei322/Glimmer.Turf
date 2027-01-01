import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Box, CircleCheck, CircleX, Download, Info, Layers, TriangleAlert } from "lucide-react";
import { Modal } from "./Modal";
import { Select } from "./Select";
import { LoadingState } from "./LoadingState";
import { ErrorState } from "./ErrorState";
import {
  downloadApi,
  formatBytes,
  primaryFileOf,
  projectVersions,
  resolveDependencies,
  type InstalledVersion,
  type ProjectHit,
  type ProjectVersion,
  type ResolvedDependency,
} from "../lib/download";

export interface InstallEntry {
  url: string;
  fileName: string;
  sha1: string;
  size: number;
  name: string;
}

export interface InstallRequest {
  instance: InstalledVersion;
  kind: string;
  title: string;
  iconUrl: string;
  entries: InstallEntry[];
}

/// 整合包不走「装进某个实例」：由后端按清单要求建一个独立的新实例。
export interface PackInstallRequest {
  title: string;
  iconUrl: string;
  entries: InstallEntry[];
}

interface ResourceInstallDialogProps {
  open: boolean;
  project: ProjectHit | null;
  kind: string;
  /// 详情弹层已加载的版本列表；为空时由本组件按需拉取。
  versions: ProjectVersion[] | null;
  initialVersion: ProjectVersion | null;
  instances: InstalledVersion[];
  onClose: () => void;
  onInstall: (request: InstallRequest) => Promise<void>;
  onInstallPack: (request: PackInstallRequest) => Promise<void>;
}

const KIND_LABEL: Record<string, string> = {
  mod: "模组",
  resourcepack: "资源包",
  shader: "光影包",
  datapack: "数据包",
  modpack: "整合包",
};

/// 原版实例没有加载器，装不进 mod；其余资源类型不受影响。
function accepts(instance: InstalledVersion, kind: string) {
  return kind !== "mod" || instance.loader !== "原版";
}

function resourcesOf(
  resources: Awaited<ReturnType<typeof downloadApi.instanceResources>>,
  kind: string
) {
  if (kind === "resourcepack") return resources.resourcepacks;
  if (kind === "shader") return resources.shaders;
  if (kind === "datapack") return resources.datapacks;
  return resources.mods;
}

const EMPTY_NAMES: ReadonlySet<string> = new Set();

function SafeImage({ src, fallback }: { src?: string | null; fallback: ReactNode }) {
  const [failed, setFailed] = useState<string | null>(null);
  const url = src?.trim();
  if (!url || failed === url) return <>{fallback}</>;
  return <img src={url} alt="" loading="lazy" onError={() => setFailed(url)} />;
}

const CHECK_ICONS = { ok: CircleCheck, info: Info, warn: TriangleAlert, fail: CircleX };

interface CheckResult {
  status: keyof typeof CHECK_ICONS;
  message: string;
}

interface InstallCheckProps {
  label: string;
  result: CheckResult;
}

function InstallCheck({ label, result }: InstallCheckProps) {
  const Icon = CHECK_ICONS[result.status];
  return (
    <li className={`res-check is-${result.status}`}>
      <Icon size={16} strokeWidth={1.9} aria-hidden="true" />
      <strong>{label}</strong>
      <span>{result.message}</span>
    </li>
  );
}

function versionDetails(entry: ProjectVersion) {
  return [entry.gameVersions.slice(0, 4).join(" / "), entry.loaders.join(" / ")]
    .filter(Boolean)
    .join(" · ");
}

function joinLimited(values: Iterable<string>, limit = 4) {
  const list = [...values];
  if (list.length === 0) return "";
  if (list.length <= limit) return list.join(" / ");
  return `${list.slice(0, limit).join(" / ")} 等 ${list.length} 项`;
}

/// 说明资源实际支持的加载器与游戏版本，避免只给一句“没有兼容版本”。
function incompatibilityReason(instance: InstalledVersion, kind: string, versions: ProjectVersion[]) {
  const target = `该实例（MC ${instance.gameVersion || "未知"} · ${instance.loader}）`;
  if (versions.length === 0) return `${target}没有可安装的版本`;
  const loaders = new Set<string>();
  const games = new Set<string>();
  for (const entry of versions) {
    for (const loader of entry.loaders) loaders.add(loader);
    for (const game of entry.gameVersions) games.add(game);
  }
  const gameText = joinLimited(games);
  if (kind === "mod") {
    const loaderText = joinLimited(loaders);
    return `${target}不兼容：该资源仅支持 ${loaderText || "未声明加载器"} 加载器${gameText ? `、游戏版本 ${gameText}` : ""}，没有同时匹配的版本。`;
  }
  return `${target}不兼容：该资源仅支持游戏版本 ${gameText || "未知"}，没有匹配的版本。`;
}

export function ResourceInstallDialog({
  open,
  project,
  kind,
  versions,
  initialVersion,
  instances,
  onClose,
  onInstall,
  onInstallPack,
}: ResourceInstallDialogProps) {
  const title = project?.title ?? "";
  const isPack = kind === "modpack";
  const openKey = `${project?.id ?? ""}|${kind}`;

  const [instanceId, setInstanceId] = useState("");
  const [versionId, setVersionId] = useState("");
  const [error, setError] = useState("");
  const [starting, setStarting] = useState(false);
  const [versionsNonce, setVersionsNonce] = useState(0);
  const [session, setSession] = useState(() => ({ open, key: openKey, token: 0 }));
  const [versionsState, setVersionsState] = useState<{
    key: string;
    loading: boolean;
    error: string;
    list: ProjectVersion[];
  }>({ key: "", loading: false, error: "", list: [] });
  const [installedState, setInstalledState] = useState<{
    key: string;
    names: ReadonlySet<string> | null;
  }>({ key: "", names: EMPTY_NAMES });
  const [depsState, setDepsState] = useState<{
    key: string;
    loading: boolean;
    failed?: boolean;
    list: ResolvedDependency[];
  }>({ key: "", loading: false, list: [] });
  const [freeState, setFreeState] = useState<{ key: string; value: number | null }>({
    key: "",
    value: null,
  });

  const usable = useMemo(
    () => instances.filter((entry) => accepts(entry, kind)),
    [instances, kind]
  );
  const instance = usable.find((entry) => entry.id === instanceId) ?? null;

  const versionsKey =
    open && project && !versions
      ? `${session.token}|${project.source}|${project.id}|${versionsNonce}`
      : "";
  const loadedVersions =
    versionsKey !== "" && versionsState.key === versionsKey ? versionsState.list : [];
  const versionsLoading =
    versionsKey !== "" && (versionsState.key !== versionsKey || versionsState.loading);
  const versionsError =
    versionsKey !== "" && versionsState.key === versionsKey ? versionsState.error : "";
  const allVersions = versions ?? loadedVersions;

  const compatible = useMemo(() => {
    if (isPack) return allVersions;
    if (!instance) return [];
    return allVersions.filter((version) => {
      if (instance.gameVersion && !version.gameVersions.includes(instance.gameVersion)) return false;
      if (kind !== "mod") return true;
      if (version.loaders.length === 0) return true;
      return version.loaders.includes(instance.loader.toLowerCase());
    });
  }, [allVersions, instance, kind, isPack]);

  /// 与 Select 的兜底一致：选中值不在列表里时按第一项处理，避免「界面显示了版本、按钮却静默不响应」。
  const version = compatible.find((entry) => entry.id === versionId) ?? compatible[0] ?? null;

  const enterSession = open && (!session.open || openKey !== session.key);
  if (open !== session.open || enterSession) {
    setSession({ open, key: openKey, token: session.token + (enterSession ? 1 : 0) });
    if (enterSession) {
      setInstanceId("");
      setVersionId("");
      setError("");
      setStarting(false);
    }
  }

  // 实例列表可能晚于对话框打开才到位，空选或失效时回落到第一个可用实例。
  if (open && !(instanceId && usable.some((entry) => entry.id === instanceId))) {
    const fallback = usable[0]?.id ?? "";
    if (fallback !== instanceId) setInstanceId(fallback);
  }

  // 版本列表就绪后：优先沿用详情弹层选中的版本，否则落到第一个兼容版本。
  if (open && !(versionId && compatible.some((entry) => entry.id === versionId))) {
    const preferred = initialVersion
      ? compatible.find((entry) => entry.id === initialVersion.id)
      : undefined;
    const fallback = preferred?.id ?? compatible[0]?.id ?? "";
    if (fallback !== versionId) setVersionId(fallback);
  }

  const installedKey = open && instance && !isPack ? `${instance.id}|${kind}` : "";
  const checkingFiles = Boolean(installedKey) && installedState.key !== installedKey;
  const installed =
    installedKey && !checkingFiles ? installedState.names ?? EMPTY_NAMES : EMPTY_NAMES;

  const depsKey =
    open && project && project.source === "modrinth" && kind === "mod" && version && instance
      ? `${session.token}|${project.id}|${instance.id}|${version.id}`
      : "";
  const deps = depsKey !== "" && depsState.key === depsKey ? depsState.list : [];
  const depsLoading = depsKey !== "" && (depsState.key !== depsKey || depsState.loading);

  const freeKey = open && !isPack && instance ? `${session.token}|${instance.id}|${kind}` : "";
  const freeBytes = freeKey !== "" && freeState.key === freeKey ? freeState.value : null;

  useEffect(() => {
    if (!versionsKey || !project) return;
    let cancelled = false;
    projectVersions(project)
      .then((list) => {
        if (!cancelled) {
          setVersionsState({ key: versionsKey, loading: false, error: "", list });
        }
      })
      .catch((cause) => {
        if (!cancelled) {
          setVersionsState({
            key: versionsKey,
            loading: false,
            error: cause instanceof Error ? cause.message : String(cause),
            list: [],
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [versionsKey, project]);

  useEffect(() => {
    if (!installedKey || !instance) return;
    let cancelled = false;
    downloadApi
      .instanceResources(instance.id)
      .then((resources) => {
        if (!cancelled) {
          setInstalledState({
            key: installedKey,
            names: new Set(resourcesOf(resources, kind).map((file) => file.name.toLowerCase())),
          });
        }
      })
      .catch(() => {
        if (!cancelled) setInstalledState({ key: installedKey, names: null });
      });
    return () => {
      cancelled = true;
    };
  }, [installedKey, instance, kind]);

  useEffect(() => {
    if (!depsKey || !version || !instance) return;
    let cancelled = false;
    resolveDependencies(version, instance.gameVersion, instance.loader.toLowerCase())
      .then((list) => {
        if (!cancelled) setDepsState({ key: depsKey, loading: false, list });
      })
      .catch(() => {
        if (!cancelled) setDepsState({ key: depsKey, loading: false, failed: true, list: [] });
      });
    return () => {
      cancelled = true;
    };
  }, [depsKey, version, instance]);

  const pending = deps.filter(
    (dependency) =>
      dependency.file &&
      dependency.file.url &&
      !installed.has(dependency.file.fileName.toLowerCase())
  );
  const manualCount = deps.filter((dependency) => !dependency.file?.url).length;

  // 前置检查：目标盘剩余空间，装之前先看会不会写到满盘。
  useEffect(() => {
    if (!freeKey || !instance) return;
    let cancelled = false;
    downloadApi
      .resourceInstallDir(instance.id, kind)
      .then((dir) => downloadApi.diskSpace(dir))
      .then((space) => {
        if (!cancelled) setFreeState({ key: freeKey, value: space?.freeBytes ?? null });
      })
      .catch(() => {
        if (!cancelled) setFreeState({ key: freeKey, value: null });
      });
    return () => {
      cancelled = true;
    };
  }, [freeKey, instance, kind]);

  const mainFile = version ? primaryFileOf(version) : null;
  const totalBytes =
    (mainFile?.size ?? 0) +
    pending.reduce((sum, dependency) => sum + (dependency.file?.size ?? 0), 0);
  const infoUnavailable = versionsLoading || Boolean(versionsError);
  const incompatible =
    !isPack && Boolean(instance) && !infoUnavailable && compatible.length === 0;
  const conflict = Boolean(mainFile) && installed.has(mainFile?.fileName.toLowerCase() ?? "");
  const spaceShort = freeBytes !== null && totalBytes > 0 && freeBytes < totalBytes;
  const checksBlocked = incompatible || spaceShort;

  const handleInstall = async () => {
    if (!project) {
      setError("请先选择要安装的资源");
      return;
    }
    if (!version) {
      setError("请先选择要安装的版本");
      return;
    }
    const main = primaryFileOf(version);
    if (!main) {
      setError("该版本没有可下载的文件");
      return;
    }
    if (!main.url) {
      // CurseForge 里作者禁止第三方分发时 downloadUrl 为空，交给用户去项目页手动取。
      setError("该文件不提供直链下载，请打开项目页手动下载");
      return;
    }
    if (checksBlocked) {
      setError(
        incompatible && instance
          ? incompatibilityReason(instance, kind, allVersions)
          : "磁盘剩余空间不足，请先清理磁盘后再安装"
      );
      return;
    }

    const entries: InstallEntry[] = [
      { url: main.url, fileName: main.fileName, sha1: main.sha1, size: main.size, name: title },
    ];

    if (isPack) {
      setStarting(true);
      setError("");
      try {
        await onInstallPack({ title, iconUrl: project.iconUrl, entries });
        onClose();
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setStarting(false);
      }
      return;
    }

    if (!instance) {
      setError("请先选择要安装到的实例");
      return;
    }
    for (const dependency of pending) {
      if (!dependency.file) continue;
      entries.push({
        url: dependency.file.url,
        fileName: dependency.file.fileName,
        sha1: dependency.file.sha1,
        size: dependency.file.size,
        name: dependency.title,
      });
    }

    setStarting(true);
    setError("");
    try {
      await onInstall({
        instance,
        kind,
        title,
        iconUrl: project.iconUrl,
        entries,
      });
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setStarting(false);
    }
  };

  const blocked = starting || depsLoading || !version || (!isPack && !instance) || checksBlocked;

  const source = project?.source === "curseforge" ? "CurseForge" : "Modrinth";
  const target = instance ? `MC ${instance.gameVersion || "未知"} · ${instance.loader}` : "";
  const checkingSpace = Boolean(freeKey) && freeState.key !== freeKey;
  const resolving = depsLoading || (Boolean(depsKey) && checkingFiles);
  const versionLabel = version?.versionNumber || version?.name;
  const packDetails = isPack && version ? versionDetails(version) : "";
  const installLabel = isPack ? "安装整合包" : conflict ? "覆盖安装" : "安装";
  const startingLabel = isPack ? "正在开始安装" : "正在加入下载队列";

  function dependencyCheck(): CheckResult {
    if (!depsKey) {
      return { status: "info", message: "仅安装本体，请按项目页说明手动补齐前置模组" };
    }
    if (resolving) return { status: "info", message: "正在检查前置模组…" };
    if (depsState.failed) {
      return { status: "warn", message: "无法解析前置模组，请在项目页确认依赖" };
    }
    if (manualCount > 0) {
      return {
        status: "warn",
        message: `${manualCount} 个需手动补齐，缺少前置可能导致启动失败`,
      };
    }
    if (!deps.length) return { status: "ok", message: "无需安装前置模组" };
    if (!pending.length) return { status: "ok", message: "所需前置模组均已安装" };
    const skipped = deps.length - pending.length;
    return {
      status: "ok",
      message: `随资源安装 ${pending.length} 个${skipped ? `，跳过已安装的 ${skipped} 个` : ""}`,
    };
  }

  function spaceCheck(): CheckResult {
    if (checkingSpace) return { status: "info", message: "正在检查可用空间…" };
    if (freeBytes === null) return { status: "info", message: "未能读取可用空间" };
    if (spaceShort) {
      return {
        status: "fail",
        message: `仅剩 ${formatBytes(freeBytes)}，需要 ${formatBytes(totalBytes)}，请先清理磁盘`,
      };
    }
    return {
      status: totalBytes && !resolving ? "ok" : "info",
      message: `可用 ${formatBytes(freeBytes)}`,
    };
  }

  function fileCheck(): CheckResult {
    if (!mainFile) return { status: "info", message: "当前版本没有可下载文件" };
    if (checkingFiles) return { status: "info", message: "正在检查目标目录…" };
    if (!installedState.names) return { status: "info", message: "未能读取目标目录" };
    if (conflict) return { status: "warn", message: `将覆盖已有文件 ${mainFile.fileName}` };
    return { status: "ok", message: "未发现同名文件" };
  }

  return (
    <Modal open={open} title="安装资源" onClose={onClose} width={616} className="res-install-modal">
      <div className="res-install">
        <div className="res-install-content">
          <div className="res-install-head" data-modal-item>
            <span className={`dl-mark ${kind}`}>
              <SafeImage src={project?.iconUrl} fallback={<Layers size={24} />} />
            </span>
            <div className="res-install-head-main">
              <div className="res-install-title">
                <strong title={title}>{title}</strong>
                <span className="badge accent">{KIND_LABEL[kind] ?? "资源"}</span>
              </div>
              <div className="res-install-meta">
                {source}
                {project?.author && <span title={project.author}>{project.author}</span>}
              </div>
            </div>
          </div>

          {!isPack && !instance ? (
            <p className="res-install-note" data-modal-item>
              <Info size={16} aria-hidden="true" />
              {instances.length === 0
                ? "还没有游戏实例，请先在下载中心安装一个游戏版本。"
                : "模组需要加载器，请先安装带有加载器的游戏实例。"}
            </p>
          ) : (
            <>
              <div className="res-install-fields" data-modal-item>
                {!isPack && instance && (
                  <div className="res-install-field" title={instance.id}>
                    <div className="res-install-label">
                      目标实例
                      <span>{target}</span>
                    </div>
                    <Select
                      value={instance.id}
                      options={usable.map((entry) => ({
                        value: entry.id,
                        label: entry.id,
                        sub: `MC ${entry.gameVersion || "未知"} · ${entry.loader}`,
                      }))}
                      onChange={setInstanceId}
                      ariaLabel={`目标实例，${instance.id}`}
                      triggerClassName="res-install-select"
                    />
                  </div>
                )}
                <div className="res-install-field" title={versionLabel}>
                  <div className="res-install-label">
                    资源版本
                    {version && <span>{packDetails || `${compatible.length} 个可选版本`}</span>}
                  </div>
                  {versionsLoading ? (
                    <LoadingState label="正在读取版本列表" />
                  ) : versionsError ? (
                    <span className="res-install-placeholder">版本列表读取失败</span>
                  ) : !version ? (
                    <span className="res-install-placeholder">
                      {isPack ? "没有可安装的整合包版本" : "没有兼容版本"}
                    </span>
                  ) : (
                    <Select
                      value={version.id}
                      options={compatible.map((entry) => ({
                        value: entry.id,
                        label: entry.versionNumber || entry.name,
                        sub: versionDetails(entry),
                      }))}
                      onChange={setVersionId}
                      ariaLabel={`资源版本，${versionLabel}`}
                      triggerClassName="res-install-select"
                    />
                  )}
                </div>
              </div>

              {versionsError ? (
                <ErrorState
                  message={versionsError}
                  onRetry={() => setVersionsNonce((value) => value + 1)}
                />
              ) : isPack ? (
                <div className="res-install-note" data-modal-item>
                  <Box size={18} aria-hidden="true" />
                  <div>
                    <strong>自动创建独立实例</strong>
                    按整合包清单安装游戏和加载器。安装前不检查磁盘空间。
                  </div>
                </div>
              ) : instance && !versionsLoading && (
                <div className="res-install-field" data-modal-item>
                  <div className="res-install-label">安装检查</div>
                  <ul className="res-check-list">
                    <InstallCheck
                      label="兼容性"
                      result={
                        incompatible
                          ? { status: "fail", message: incompatibilityReason(instance, kind, allVersions) }
                          : { status: "ok", message: `与 ${target} 匹配` }
                      }
                    />
                    {version && kind === "mod" && (
                      <InstallCheck label="前置模组" result={dependencyCheck()} />
                    )}
                    {version && <InstallCheck label="磁盘空间" result={spaceCheck()} />}
                    {version && <InstallCheck label="同名文件" result={fileCheck()} />}
                  </ul>
                </div>
              )}

              {deps.length > 0 && (
                <div className="res-install-field">
                  <div className="res-install-label">前置模组明细</div>
                  <ul className="res-install-deps">
                    {deps.map((dependency) => {
                      const { file } = dependency;
                      const done = file && installed.has(file.fileName.toLowerCase());
                      const detail = dependency.missing
                        ? "没有兼容文件"
                        : !file?.url
                          ? "不提供直链"
                          : dependency.versionNumber || file.fileName;
                      return (
                        <li key={dependency.projectId} className="res-install-dep">
                          <span className="res-install-dep-mark">
                            <SafeImage src={dependency.iconUrl} fallback={<Layers size={14} />} />
                          </span>
                          <strong title={dependency.title}>{dependency.title}</strong>
                          <span className="res-install-dep-version" title={detail}>{detail}</span>
                          {!file?.url ? (
                            <span className="badge warn">需手动安装</span>
                          ) : done ? (
                            <span className="badge">已安装</span>
                          ) : (
                            <span className="badge accent">随资源安装</span>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}
            </>
          )}
        </div>

        {error && (
          <div className="res-install-error" role="alert">
            {error}
          </div>
        )}
        <div className="res-install-actions" data-modal-item>
          <div className="res-install-total" role="status">
            {checksBlocked ? (
              <span className="res-install-blocked">{incompatible ? "实例不兼容" : "磁盘空间不足"}</span>
            ) : resolving ? (
              "正在计算下载量…"
            ) : mainFile?.url ? (
              <>
                {isPack ? "整合包大小" : `${1 + pending.length} 个文件`}
                <strong>{totalBytes > 0 ? formatBytes(totalBytes) : "大小未知"}</strong>
              </>
            ) : null}
          </div>
          <button type="button" className="btn outline" disabled={starting} onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={blocked}
            onClick={() => void handleInstall()}
          >
            <Download size={15} aria-hidden="true" />
            {starting ? startingLabel : installLabel}
          </button>
        </div>
      </div>
    </Modal>
  );
}
