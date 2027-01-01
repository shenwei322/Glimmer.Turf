import { useEffect, useMemo, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { listen } from "@tauri-apps/api/event";
import {
  Coffee,
  Download,
  FolderOpen,
  LoaderCircle,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  TriangleAlert,
  Zap,
} from "lucide-react";
import { Modal } from "./Modal";
import { Segmented } from "./Segmented";
import { Select } from "./Select";
import { Toggle } from "./Toggle";
import {
  downloadApi,
  formatBytes,
  formatSpeed,
  isDesktop,
  type JavaEntry,
  type JavaInstallProgress,
  type LauncherSettings,
  type MemoryInfo,
} from "../lib/download";
import type { ToastKind } from "../lib/toast";

interface RuntimeSaveStatus {
  phase: "idle" | "saving" | "saved" | "error";
  error?: string;
  canRetry?: boolean;
  dirty?: boolean;
}

interface JavaRuntimePanelProps {
  onToast: (message: string, kind?: ToastKind) => void;
  onSaveStatusChange?: (status: RuntimeSaveStatus) => void;
  retrySignal?: number;
}

type MemoryMode = "auto" | "custom";
type SavePhase =
  | { kind: "idle" }
  | { kind: "saving" }
  | { kind: "saved" }
  | { kind: "error"; error: string; retryable: boolean };

interface FailedSave {
  target: LauncherSettings;
  error: string;
}

const MIN_MEMORY = 512;
const MAX_MEMORY = 32768;
const GC_MODES = [
  { value: "auto", label: "自动（官方默认优先）" },
  { value: "g1gc", label: "G1GC（兼容）" },
  { value: "zgc", label: "ZGC" },
  { value: "zgc-generational", label: "分代 ZGC（Java 21+）" },
  { value: "none", label: "不注入 GC 参数" },
];
const JAVA_CHOICES = [
  { feature: 8, label: "Java 8", note: "Minecraft 1.16.5 及更早版本" },
  { feature: 17, label: "Java 17", note: "Minecraft 1.17 – 1.20.4" },
  { feature: 21, label: "Java 21", note: "Minecraft 1.20.5 及以后" },
  { feature: 25, label: "Java 25", note: "最新版本，适合新整合包" },
];

function gib(mb: number) {
  return `${(mb / 1024).toFixed(1)} GiB`;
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

export function JavaRuntimePanel({
  onToast,
  onSaveStatusChange,
  retrySignal,
}: JavaRuntimePanelProps) {
  const [settings, setSettings] = useState<LauncherSettings | null>(null);
  const [settingsError, setSettingsError] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const [entries, setEntries] = useState<JavaEntry[]>([]);
  const [entriesLoaded, setEntriesLoaded] = useState(() => !isDesktop());
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState("");
  const [showInvalid, setShowInvalid] = useState(false);
  const [memory, setMemory] = useState<MemoryInfo | null>(null);
  const [resolvedMemory, setResolvedMemory] = useState<number | null>(null);
  const [memoryDraft, setMemoryDraft] = useState<number | null>(null);
  const [argsDraft, setArgsDraft] = useState("");
  const [javaOpen, setJavaOpen] = useState(false);
  const [javaFeature, setJavaFeature] = useState(21);
  const [javaBusy, setJavaBusy] = useState(false);
  const [javaProgress, setJavaProgress] = useState<JavaInstallProgress | null>(null);
  const [installError, setInstallError] = useState("");
  const [savePhase, setSavePhase] = useState<SavePhase>({ kind: "idle" });
  const desktop = isDesktop();
  const mountedRef = useRef(true);
  const settingsRef = useRef<LauncherSettings | null>(null);
  const confirmedSettingsRef = useRef<LauncherSettings | null>(null);
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const pendingSavesRef = useRef(0);
  const failedSaveRef = useRef<FailedSave | null>(null);
  const retryRef = useRef<() => void>(() => undefined);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!desktop) return;
    let alive = true;

    downloadApi
      .getSettings()
      .then((value) => {
        if (!alive) return;
        settingsRef.current = value;
        confirmedSettingsRef.current = value;
        setSettings(value);
        setArgsDraft(value.javaArgs);
        setSettingsError("");
        setSavePhase({ kind: "saved" });
      })
      .catch((error) => {
        if (alive) setSettingsError(textOf(error));
      });
    downloadApi
      .systemMemory()
      .then((value) => {
        if (alive) setMemory(value);
      })
      .catch(() => undefined);
    downloadApi
      .runtimeMemoryMb()
      .then((value) => {
        if (alive) setResolvedMemory(value);
      })
      .catch(() => undefined);
    downloadApi
      .detectJava(false)
      .then((list) => {
        if (!alive) return;
        setEntries(list);
        setEntriesLoaded(true);
        setScanError("");
      })
      .catch((error) => {
        if (!alive) return;
        setEntriesLoaded(true);
        setScanError(textOf(error));
      });

    return () => {
      alive = false;
    };
  }, [desktop, reloadKey]);

  useEffect(() => {
    if (!desktop) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listen<JavaInstallProgress>("java://install", (event) => {
      if (!disposed) setJavaProgress(event.payload);
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [desktop]);

  // 与设置页相同：连续修改排队保存，失败回滚到后端最后确认的配置。
  const persist = (patch: Partial<LauncherSettings>): Promise<boolean> => {
    const base = settingsRef.current;
    if (!base) {
      onToast("Java 与内存设置尚未加载完成，请稍后重试", "error");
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
        if ("memoryAuto" in patch || "memoryMb" in patch) {
          const resolved = await downloadApi.runtimeMemoryMb().catch(() => null);
          if (resolved !== null && mountedRef.current) setResolvedMemory(resolved);
        }
        pendingSavesRef.current = Math.max(0, pendingSavesRef.current - 1);
        if (settingsRef.current === next) {
          settingsRef.current = saved;
          if (mountedRef.current) {
            setSettings(saved);
            if ("javaArgs" in patch) setArgsDraft(saved.javaArgs);
          }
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

  useEffect(() => {
    retryRef.current = retrySave;
  });

  useEffect(() => {
    if (!retrySignal) return;
    retryRef.current();
  }, [retrySignal]);

  const scan = async (deep: boolean) => {
    if (!desktop) {
      onToast("扫描 Java 需在桌面窗口中运行");
      return;
    }
    setScanning(true);
    setScanError("");
    try {
      const list = await downloadApi.detectJava(deep);
      if (!mountedRef.current) return;
      setEntries(list);
      setEntriesLoaded(true);
      onToast(
        deep
          ? `深度扫描完成，找到 ${list.filter((item) => item.valid).length} 个可用 Java`
          : "扫描完成"
      );
    } catch (error) {
      if (!mountedRef.current) return;
      const message = textOf(error);
      setEntriesLoaded(true);
      setScanError(message);
      onToast(message, "error");
    } finally {
      if (mountedRef.current) setScanning(false);
    }
  };

  const addJava = async () => {
    if (!desktop) {
      onToast("添加 Java 需在桌面窗口中运行", "error");
      return;
    }
    try {
      const picked = await open({
        multiple: false,
        directory: false,
        filters: [{ name: "Java 可执行文件", extensions: ["exe"] }],
      });
      if (typeof picked !== "string") return;
      const entry = await downloadApi.probeJava(picked);
      if (!mountedRef.current) return;
      setEntries((prev) => [entry, ...prev.filter((item) => item.path !== entry.path)]);
      setEntriesLoaded(true);
      if (await persist({ javaPath: entry.path })) {
        if (!mountedRef.current) return;
        onToast(`已添加 Java ${entry.version}`);
      }
    } catch (error) {
      if (mountedRef.current) onToast(textOf(error), "error");
    }
  };

  const downloadJava = () => {
    if (!desktop) {
      onToast("安装 Java 需在桌面窗口中运行", "error");
      return;
    }
    setJavaOpen(true);
    setJavaProgress(null);
    setInstallError("");
  };

  const installJava = async () => {
    if (!desktop || javaBusy) return;
    setJavaBusy(true);
    setJavaProgress(null);
    setInstallError("");
    try {
      const entry = await downloadApi.installJava(javaFeature);
      if (!mountedRef.current) return;
      setEntries((prev) => [entry, ...prev.filter((item) => item.path !== entry.path)]);
      setEntriesLoaded(true);
      const saved = await persist({ javaPath: entry.path });
      if (!mountedRef.current) return;
      if (saved) onToast(`Java ${entry.version} 安装完成`);
      setJavaOpen(false);
    } catch (error) {
      if (!mountedRef.current) return;
      const message = textOf(error);
      setInstallError(message);
      onToast(message, "error");
    } finally {
      if (mountedRef.current) setJavaBusy(false);
    }
  };

  const visible = useMemo(
    () => (showInvalid ? entries : entries.filter((entry) => entry.valid)),
    [entries, showInvalid]
  );
  const validCount = entries.filter((entry) => entry.valid).length;

  const memoryMode: MemoryMode = settings?.memoryAuto === false ? "custom" : "auto";
  const memoryValue = memoryDraft ?? settings?.memoryMb ?? 4096;

  const commitMemoryDraft = () => {
    const draft = memoryDraft;
    setMemoryDraft(null);
    if (draft === null || draft === confirmedSettingsRef.current?.memoryMb) return;
    void persist({ memoryMb: draft });
  };

  const argsDirty = settings !== null && argsDraft !== settings.javaArgs;
  const memoryDirty =
    memoryDraft !== null && settings !== null && memoryDraft !== settings.memoryMb;
  const draftDirty = argsDirty || memoryDirty;
  const canRetry = savePhase.kind === "error" && savePhase.retryable;

  useEffect(() => {
    onSaveStatusChange?.({
      phase: savePhase.kind,
      error: savePhase.kind === "error" ? savePhase.error : undefined,
      canRetry,
      dirty: draftDirty,
    });
  }, [onSaveStatusChange, savePhase, canRetry, draftDirty]);

  const total = memory?.totalMb ?? 0;
  const systemUsed = memory ? Math.max(memory.totalMb - memory.availableMb, 0) : 0;
  const allocated = resolvedMemory ?? settings?.memoryMb ?? 4096;
  const free = Math.max(total - systemUsed - allocated, 0);
  const percent = (value: number) => (total > 0 ? (value / total) * 100 : 0);

  const javaOptions = useMemo(() => {
    const list = entries
      .filter((entry) => entry.valid)
      .map((entry) => ({
        value: entry.path,
        label: `Java ${entry.version}`,
        sub: entry.path,
      }));
    return [{ value: "", label: "自动选择", hint: "推荐" }, ...list];
  }, [entries]);

  return (
    <>
      <section className="card java-card java-scan-card">
        <div className="java-toolbar">
          <button
            type="button"
            className="btn primary"
            data-setting-id="java-scan-quick"
            onClick={() => void scan(false)}
            disabled={scanning}
            title="快速扫描本机可用的 Java 运行时"
          >
            {scanning ? <LoaderCircle size={15} className="spin" /> : <Search size={15} />}
            {scanning ? "扫描中…" : "快速扫描"}
          </button>
          <button
            type="button"
            className="btn outline"
            data-setting-id="java-scan-deep"
            onClick={() => void scan(true)}
            disabled={scanning}
            title="扩大磁盘范围查找 Java 安装"
          >
            <Zap size={15} />
            深度扫描
          </button>
          <button
            type="button"
            className="btn outline"
            data-setting-id="java-add-manual"
            onClick={() => void addJava()}
            title="选择本地 java.exe 并检测版本"
          >
            <Plus size={15} />
            手动添加
          </button>
          <button
            type="button"
            className="btn outline"
            data-setting-id="java-install"
            onClick={downloadJava}
            title="下载并安装 Java 运行时"
          >
            <Download size={15} />
            安装 Java
          </button>
          <button
            type="button"
            className="icon-btn java-refresh"
            aria-label="重新扫描"
            title="重新扫描 Java 运行时"
            onClick={() => void scan(false)}
            disabled={scanning}
          >
            <RefreshCw size={15} className={scanning ? "spin" : undefined} />
          </button>
          <div className="java-count">
            已检测 <strong className="num">{entries.length}</strong>
            <span className="java-count-sep">可用</span>
            <strong className="ok num">{validCount}</strong>
          </div>
        </div>

        <div className="java-filter" data-setting-id="java-show-invalid">
          <Toggle checked={showInvalid} onChange={setShowInvalid} label="显示无效项" />
          <span className="java-filter-label">显示无效项</span>
        </div>

        {scanError && !scanning && (
          <div className="java-alert" role="alert">
            <TriangleAlert size={15} />
            <span>扫描失败：{scanError}</span>
            <button
              type="button"
              className="btn outline"
              onClick={() => void scan(false)}
            >
              <RefreshCw size={13} />
              重试
            </button>
          </div>
        )}

        <div className="java-list" aria-busy={scanning || !entriesLoaded}>
          {visible.map((entry) => (
            <div className={`java-item${entry.valid ? "" : " invalid"}`} key={entry.path}>
              <span className="java-item-icon">
                <Coffee size={18} />
              </span>
              <div className="java-item-body">
                <div className="java-item-head">
                  <strong>
                    {entry.valid ? `Java ${entry.version}` : "无法读取版本的 Java 条目"}
                  </strong>
                  {entry.valid && entry.vendor && (
                    <span className="java-tag">{entry.vendor}</span>
                  )}
                  <span className={`badge ${entry.valid ? "success" : "danger"}`}>
                    {entry.valid ? "可用" : "无效"}
                  </span>
                </div>
                <div className="java-item-meta">
                  {entry.valid
                    ? entry.major > 0
                      ? `主版本 Java ${entry.major}`
                      : "版本信息可用"
                    : "未通过运行时探测，无法用于启动"}
                </div>
                <div className="java-item-path" title={entry.path}>
                  {entry.path}
                </div>
              </div>
              <button
                type="button"
                className="icon-btn"
                aria-label="打开所在目录"
                title="打开所在目录"
                onClick={() => void downloadApi.openPath(entry.path).catch(() => undefined)}
              >
                <FolderOpen size={16} />
              </button>
            </div>
          ))}
          {!visible.length && (
            <div className="empty java-empty">
              {scanning || !entriesLoaded
                ? "正在扫描 Java 运行时…"
                : showInvalid
                  ? "没有找到 Java 运行时，可手动添加或安装"
                  : "没有找到可用的 Java 运行时；可开启「显示无效项」查看未通过的条目，或手动添加、安装 Java"}
            </div>
          )}
        </div>

        <div className="java-status" role="status" aria-live="polite">
          {scanning || !entriesLoaded ? (
            <LoaderCircle size={14} className="spin" />
          ) : (
            <span className={`java-status-dot${validCount ? " ok" : ""}`} />
          )}
          {scanning
            ? "正在扫描 Java 运行时…"
            : !entriesLoaded
              ? "正在检测 Java 运行时…"
              : validCount
                ? "已就绪"
                : "未找到可用 Java"}
          {!scanning && entriesLoaded && (
            <span className="java-status-count num">
              {validCount} / {entries.length} 可用
            </span>
          )}
        </div>
      </section>

      <section className="card setting-card java-card java-config-card">
        <div className="setting-card-head">
          <div className="setting-group-title java-section-title">
            <SlidersHorizontal size={15} />
            默认配置
          </div>
          <span className="java-section-note">保存后对所有实例生效</span>
        </div>

        {settingsError && (
          <div className="setting-sub-alert" role="alert">
            <TriangleAlert size={15} />
            <span>读取 Java 与内存设置失败：{settingsError}</span>
            <button
              type="button"
              className="btn outline"
              onClick={() => {
                setSettingsError("");
                setReloadKey((value) => value + 1);
              }}
            >
              <RefreshCw size={13} />
              重试
            </button>
          </div>
        )}

        {savePhase.kind === "error" && (
          <div className="setting-inline-error" role="alert">
            <TriangleAlert size={16} />
            <div className="setting-inline-error-text">
              <strong>保存失败：</strong>
              <span>{savePhase.error}</span>
            </div>
            {canRetry ? (
              <button type="button" className="btn outline" onClick={retrySave}>
                <RefreshCw size={13} />
                重试
              </button>
            ) : (
              <span className="setting-inline-error-hint">
                当前有未提交的草稿，提交后会自动重新保存
              </span>
            )}
          </div>
        )}

        <fieldset className="settings-fieldset java-config-fieldset" disabled={!settings}>
          <div className="setting-row" data-setting-id="java-default">
            <div className="setting-label">
              <strong>默认 Java 运行时</strong>
              <span>推荐使用自动选择，启动器会为每个游戏版本自动匹配最佳 Java 运行时</span>
            </div>
            <div className="setting-control">
              <Select
                value={settings?.javaPath ?? ""}
                options={javaOptions}
                onChange={(next) => void persist({ javaPath: next })}
                ariaLabel="默认 Java 运行时"
                triggerClassName="setting-select"
              />
            </div>
          </div>

          <div className="java-memory-block" data-setting-id="java-memory">
            <div className="setting-row java-memory-row">
              <div className="setting-label">
                <strong>
                  内存分配
                  {memoryDirty && (
                    <em className="setting-draft-flag">有未保存的更改</em>
                  )}
                </strong>
                <span>自动模式按可用内存推荐，自定义可手动指定游戏分配上限</span>
              </div>
              <div className="setting-control">
                <Segmented<MemoryMode>
                  value={memoryMode}
                  options={[
                    { value: "auto", label: "自动" },
                    { value: "custom", label: "自定义" },
                  ]}
                  onChange={(next) => void persist({ memoryAuto: next === "auto" })}
                  ariaLabel="内存分配模式"
                />
              </div>
            </div>

            <div className="java-slider">
              <input
                type="range"
                min={MIN_MEMORY}
                max={MAX_MEMORY}
                step={512}
                value={memoryValue}
                disabled={memoryMode === "auto"}
                onChange={(event) => setMemoryDraft(Number(event.target.value))}
                onPointerUp={commitMemoryDraft}
                onPointerCancel={commitMemoryDraft}
                onKeyUp={(event) => {
                  if (
                    event.key.startsWith("Arrow") ||
                    ["Home", "End", "PageUp", "PageDown"].includes(event.key)
                  ) {
                    commitMemoryDraft();
                  }
                }}
                onBlur={commitMemoryDraft}
                aria-label="自定义游戏内存分配上限"
                aria-valuetext={
                  memoryMode === "auto"
                    ? "自动模式，由启动器按可用内存推荐"
                    : `${gib(memoryValue)}，松开或失焦后保存`
                }
              />
              <span className="java-slider-value num">{gib(allocated)}</span>
            </div>

            <div className="java-memory-bar" aria-hidden="true">
              <span className="mem-seg used" style={{ width: `${percent(systemUsed)}%` }} />
              <span className="mem-seg game" style={{ width: `${percent(allocated)}%` }} />
              <span className="mem-seg free" style={{ flex: 1 }} />
            </div>
            <div className="java-memory-legend">
              <span>
                总内存 <strong className="num">{gib(total)}</strong>
              </span>
              <span>
                已使用 <strong className="num">{gib(systemUsed)}</strong>
              </span>
              <span>
                游戏分配 <strong className="ok num">{gib(allocated)}</strong>
              </span>
              <span>
                剩余 <strong className="num">{gib(free)}</strong>
              </span>
            </div>
          </div>

          <div className="setting-row" data-setting-id="java-gc">
            <div className="setting-label">
              <strong>垃圾回收器</strong>
              <span>
                自动模式优先采用版本 JSON 的 default-user-jvm，没有官方建议时回退 G1GC；手动选择会覆盖官方模板
              </span>
            </div>
            <div className="setting-control">
              <Select
                value={settings?.jvmGc ?? "auto"}
                options={GC_MODES}
                onChange={(next) =>
                  void persist({ jvmGc: next as LauncherSettings["jvmGc"] })
                }
                ariaLabel="垃圾回收器"
                triggerClassName="setting-select"
              />
            </div>
          </div>

          <div className="setting-row setting-row-stack java-args-row" data-setting-id="java-args">
            <div className="setting-label">
              <strong>
                JVM 参数
                {argsDirty && <em className="setting-draft-flag">有未保存的更改</em>}
              </strong>
              <span>追加到启动命令的额外 JVM 参数，按空白分隔；离开输入框后保存</span>
            </div>
            <div className="setting-control java-args-control">
              <textarea
                className="input java-args"
                rows={3}
                value={argsDraft}
                placeholder="-Xmx2G -XX:+UseG1GC"
                aria-label="JVM 参数"
                spellCheck={false}
                onChange={(event) => setArgsDraft(event.target.value)}
                onBlur={() => {
                  if (argsDraft !== settings?.javaArgs) {
                    void persist({ javaArgs: argsDraft });
                  }
                }}
              />
              <div className="java-warn">
                <TriangleAlert size={15} />
                错误的 JVM 参数可能导致游戏无法启动，非专业用户建议保持默认。
              </div>
            </div>
          </div>
        </fieldset>
      </section>

      <Modal
        open={javaOpen}
        title="安装 Java"
        onClose={() => {
          if (!javaBusy) setJavaOpen(false);
        }}
        width={520}
        closable={!javaBusy}
      >
        <div className="java-install-dialog">
          <p className="java-install-hint">
            所选版本将安装到应用数据目录，并设为默认运行时。
          </p>
          <div className="java-choice-grid" role="radiogroup" aria-label="Java 版本">
            {JAVA_CHOICES.map((choice) => (
              <button
                key={choice.feature}
                type="button"
                role="radio"
                aria-checked={javaFeature === choice.feature}
                className={`java-choice${javaFeature === choice.feature ? " on" : ""}`}
                onClick={() => {
                  if (!javaBusy) setJavaFeature(choice.feature);
                }}
                disabled={javaBusy}
              >
                <strong>{choice.label}</strong>
                <span>{choice.note}</span>
              </button>
            ))}
          </div>

          {javaBusy && (
            <div className="java-install-progress" role="status" aria-live="polite">
              <div className="java-install-progress-head">
                <span>{javaProgress?.message || "正在准备安装"}</span>
                <span className="num">{Math.round(javaProgress?.percent ?? 0)}%</span>
              </div>
              <div
                className="java-install-track"
                role="progressbar"
                aria-label="Java 安装进度"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(javaProgress?.percent ?? 0)}
              >
                <div
                  className="java-install-fill"
                  style={{ width: `${Math.max(javaProgress?.percent ?? 0, 2)}%` }}
                />
              </div>
              <div className="java-install-meta">
                <span>
                  {formatBytes(javaProgress?.downloaded ?? 0)} /{" "}
                  {formatBytes(javaProgress?.total ?? 0)}
                </span>
                <span>{javaProgress?.speed ? formatSpeed(javaProgress.speed) : ""}</span>
              </div>
            </div>
          )}

          {installError && !javaBusy && (
            <div className="account-form-error java-install-error" role="alert">
              <TriangleAlert size={15} />
              <span>{installError}</span>
            </div>
          )}

          <div className="java-install-actions">
            <button
              type="button"
              className="btn outline"
              onClick={() => setJavaOpen(false)}
              disabled={javaBusy}
            >
              取消
            </button>
            <button
              type="button"
              className="btn primary"
              onClick={() => void installJava()}
              disabled={javaBusy || !desktop}
            >
              {javaBusy && <LoaderCircle size={15} className="spin" />}
              {javaBusy ? "安装中…" : installError ? `重试安装 Java ${javaFeature}` : `安装 Java ${javaFeature}`}
            </button>
          </div>
        </div>
      </Modal>
    </>
  );
}
