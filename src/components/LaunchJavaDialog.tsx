import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { Coffee, TriangleAlert } from "lucide-react";
import { Modal } from "./Modal";
import {
  downloadApi,
  formatBytes,
  formatSpeed,
  isDesktop,
  type JavaEntry,
  type JavaInstallProgress,
} from "../lib/download";

export interface LaunchJavaIssue {
  versionId: string;
  requiredJava: number;
  recommendedFeature: number | null;
  message: string;
}

interface LaunchJavaDialogProps {
  issue: LaunchJavaIssue | null;
  onClose: () => void;
  /// 安装并保存默认运行时之后调用；父页面在这里清掉弹窗并重新尝试启动。
  onRepaired: (entry: JavaEntry) => void | Promise<void>;
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

/// 安装完成后让当前实例真正用上新 Java：
/// 全局 javaPath 指到新装的 Temurin；若实例自己覆盖了旧的 Java 路径，则清掉该覆盖回落到全局。
async function applyInstalledJava(versionId: string, entry: JavaEntry) {
  const current = await downloadApi.getSettings();
  await downloadApi.saveSettings({ ...current, javaPath: entry.path });

  const override = await downloadApi.instanceSettings(versionId).catch(() => null);
  if (override?.javaPath && override.javaPath.trim()) {
    await downloadApi.setInstanceSettings(versionId, {
      memoryMb: override.memoryMb ?? null,
      javaPath: "",
      javaArgs: override.javaArgs ?? null,
    });
  }
}

export function LaunchJavaDialog({ issue, onClose, onRepaired }: LaunchJavaDialogProps) {
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<JavaInstallProgress | null>(null);
  const [error, setError] = useState("");
  const feature = issue?.recommendedFeature ?? null;

  useEffect(() => {
    if (!isDesktop()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listen<JavaInstallProgress>("java://install", (event) => {
      if (!disposed) setProgress(event.payload);
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const close = () => {
    if (busy) return;
    setProgress(null);
    setError("");
    onClose();
  };

  const install = async () => {
    if (!issue || feature === null || busy || !isDesktop()) return;
    setBusy(true);
    setProgress(null);
    setError("");
    try {
      const entry = await downloadApi.installJava(feature);
      await applyInstalledJava(issue.versionId, entry);
      setProgress(null);
      setError("");
      await onRepaired(entry);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={issue !== null}
      title="Java 运行环境未就绪"
      onClose={close}
      width={540}
      closable={!busy}
    >
      {issue && (
        <div className="launch-env-dialog">
          <p className="launch-env-lead" data-modal-item>
            {feature !== null
              ? `启动 ${issue.versionId} 需要 Java ${issue.requiredJava} 或更高版本，当前环境尚未就绪。可以一键安装推荐的 Java ${feature}，安装完成后会自动设为默认运行时并重新尝试启动。`
              : `启动 ${issue.versionId} 需要 Java ${issue.requiredJava}，高于启动器目前可安装的最高版本（Java 25）。请手动安装对应版本的 Java，再到「设置 → Java 运行时」中指定 java.exe 路径。`}
          </p>

          <div className="launch-env-reason" data-modal-item>
            <TriangleAlert size={16} />
            <span>{issue.message || "未找到可用的 Java 运行时"}</span>
          </div>

          {feature !== null && (
            <div className="launch-env-offer" data-modal-item>
              <span className="launch-env-offer-icon" aria-hidden="true">
                <Coffee size={18} />
              </span>
              <div>
                <strong>Adoptium Temurin JRE {feature}</strong>
                <span>自动下载并解压到启动器的应用数据目录，完成后设为默认 Java。</span>
              </div>
            </div>
          )}

          {busy && (
            <div className="java-install-progress" data-modal-item>
              <div className="java-install-progress-head">
                <span>{progress?.message || "正在准备安装"}</span>
                <span>{Math.round(progress?.percent ?? 0)}%</span>
              </div>
              <div className="java-install-track">
                <div
                  className="java-install-fill"
                  style={{ width: `${Math.max(progress?.percent ?? 0, 2)}%` }}
                />
              </div>
              <div className="java-install-meta">
                <span>
                  {formatBytes(progress?.downloaded ?? 0)} / {formatBytes(progress?.total ?? 0)}
                </span>
                <span>{progress?.speed ? formatSpeed(progress.speed) : ""}</span>
              </div>
            </div>
          )}

          {error && (
            <p className="launch-env-error" role="alert" data-modal-item>
              安装失败：{error}
            </p>
          )}

          <div className="java-install-actions" data-modal-item>
            <button type="button" className="btn outline" onClick={close} disabled={busy}>
              取消
            </button>
            {feature !== null && (
              <button
                type="button"
                className="btn primary"
                data-autofocus
                onClick={() => void install()}
                disabled={busy || !isDesktop()}
              >
                {busy ? "正在安装…" : `一键安装 Java ${feature}`}
              </button>
            )}
          </div>

          {busy && (
            <p className="launch-env-note" data-modal-item>
              下载与解压期间请保持启动器打开；完成后会自动重新尝试启动 {issue.versionId}。
            </p>
          )}
        </div>
      )}
    </Modal>
  );
}
