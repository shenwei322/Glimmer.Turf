import { useEffect, useState } from "react";
import {
  ArrowUpRight,
  Boxes,
  ChevronDown,
  Cpu,
  FolderOpen,
  GitBranch,
  HeartHandshake,
  Layers,
  Library,
  MessageSquare,
  RefreshCw,
  UsersRound,
} from "lucide-react";
import { version as appVersion } from "../../src-tauri/tauri.conf.json";
import { Toggle } from "./Toggle";
import type { ToastKind } from "../lib/toast";
import {
  downloadApi,
  isDesktop,
  openExternal,
  type LauncherLayout,
  type LauncherSystemInfo,
  type UpdateInfo,
} from "../lib/download";
import {
  isAutoUpdateEnabled,
  setAutoUpdateEnabled as persistAutoUpdate,
} from "../lib/launcherUpdate";

const PROJECT_OWNER = "shenwei322";
const REPO_URL = `https://github.com/${PROJECT_OWNER}/turf-launcher-web`;
const ISSUE_URL = `${REPO_URL}/issues`;
const CONTRIBUTORS = [
  { login: PROJECT_OWNER, contribution: "前端界面与 Rust 核心开发" },
];

/**
 * 依赖清单与 package.json / src-tauri/Cargo.toml 保持一致；
 * 这里只做分组展示，增删依赖时同步这张表。
 */
const RUST_DEPENDENCIES: { group: string; items: string[] }[] = [
  { group: "运行时与插件", items: ["tauri", "tauri-plugin-dialog", "tauri-plugin-opener"] },
  { group: "网络与异步", items: ["reqwest", "tokio", "futures-util"] },
  { group: "序列化与校验", items: ["serde", "serde_json", "sha1", "sha2", "md-5"] },
  { group: "归档", items: ["zip"] },
  { group: "系统集成（Windows）", items: ["winreg"] },
  { group: "构建工具", items: ["tauri-build", "embed-resource"] },
];

const NPM_DEPENDENCIES: { group: string; items: string[] }[] = [
  { group: "核心框架", items: ["react", "react-dom"] },
  { group: "动效与图标", items: ["gsap", "lucide-react"] },
  { group: "皮肤预览", items: ["skinview3d"] },
  { group: "桌面桥接", items: ["@tauri-apps/api", "@tauri-apps/plugin-dialog", "@tauri-apps/plugin-opener"] },
  {
    group: "构建与检查（开发）",
    items: ["vite", "@vitejs/plugin-react", "typescript", "oxlint", "@tauri-apps/cli"],
  },
  { group: "类型定义（开发）", items: ["@types/node", "@types/react", "@types/react-dom"] },
];

const REFERENCES: { name: string; note: string }[] = [
  { name: "PCL2 / PCL-CE", note: "便携模式的目录布局" },
  { name: "HMCL", note: "版本解析、任务链与日志诊断" },
  { name: "Qomicex Launcher", note: "进程边界与后端分层" },
];

interface AboutPanelProps {
  onToast: (message: string, kind?: ToastKind) => void;
}

interface AboutAvatarProps {
  src: string;
  fallback: string;
}

function AboutAvatar({ src, fallback }: AboutAvatarProps) {
  const [failed, setFailed] = useState(false);

  return (
    <span className="about-contributor-avatar" aria-hidden="true">
      {failed ? fallback : <img src={src} alt="" onError={() => setFailed(true)} />}
    </span>
  );
}

function formatMemory(megabytes: number) {
  if (!Number.isFinite(megabytes) || megabytes <= 0) return "未知";
  return `${(megabytes / 1024).toFixed(1)} GB`;
}

export function AboutPanel({ onToast }: AboutPanelProps) {
  const [system, setSystem] = useState<LauncherSystemInfo | null>();
  const [layout, setLayout] = useState<LauncherLayout | null>();
  const [update, setUpdate] = useState<UpdateInfo | null>(null);
  const [checking, setChecking] = useState(false);
  const [autoUpdate, setAutoUpdate] = useState(() => isAutoUpdateEnabled());
  const [openGroup, setOpenGroup] = useState<string | null>(null);

  const desktop = isDesktop();

  useEffect(() => {
    if (!desktop) return;
    let disposed = false;
    void downloadApi.systemInfo()
      .catch(() => null)
      .then((info) => {
        if (!disposed) setSystem(info);
      });
    void downloadApi.launcherLayout()
      .catch(() => null)
      .then((where) => {
        if (!disposed) setLayout(where);
      });
    return () => {
      disposed = true;
    };
  }, [desktop]);

  const checkUpdate = async () => {
    if (checking) return;
    if (!desktop) {
      onToast("检查更新需在桌面窗口中运行");
      return;
    }
    setChecking(true);
    setUpdate(null);
    try {
      const info = await downloadApi.checkUpdate();
      setUpdate(info);
      onToast(
        info.hasUpdate
          ? `发现新版本 ${info.latest}（当前 ${info.current}）`
          : `已是最新版本 ${info.current}`,
        info.hasUpdate ? "info" : "success"
      );
    } catch (error) {
      onToast(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setChecking(false);
    }
  };

  const toggleAutoUpdate = (next: boolean) => {
    setAutoUpdate(next);
    persistAutoUpdate(next);
    onToast(next ? "启动时将自动检查更新" : "已关闭启动时的自动检查");
  };

  const openConfigDir = async () => {
    const dir = layout?.configDir?.trim();
    if (!dir) return;
    try {
      await downloadApi.openPath(dir);
    } catch (error) {
      onToast(error instanceof Error ? error.message : String(error), "error");
    }
  };

  const version = system?.appVersion || update?.current || appVersion;
  const updateHint = checking
    ? "正在检查更新…"
    : update
      ? update.hasUpdate
        ? `发现新版本 ${update.latest}`
        : "已是最新版本"
      : "";
  const systemStatus = !desktop ? "—" : system === undefined ? "读取中…" : "读取失败";
  const configStatus = !desktop ? "仅桌面版可用" : layout === undefined ? "读取中…" : "读取失败";
  const osLabel = system ? [system.osName, system.osVersion].filter(Boolean).join(" ") : systemStatus;

  const renderDeps = (
    title: string,
    groups: typeof RUST_DEPENDENCIES,
    Icon: typeof Boxes,
    settingId: string
  ) => (
    <section className="card about-block" data-setting-id={settingId}>
      <h2 className="setting-group-title">
        <Icon className="setting-group-icon" size={16} />
        {title}
        <span className="about-total num">
          {groups.reduce((sum, group) => sum + group.items.length, 0)} 项
        </span>
      </h2>
      {groups.map((group) => {
        const key = `${settingId}/${group.group}`;
        const open = openGroup === key;
        return (
          <div key={group.group} className="about-dep-group">
            <button
              type="button"
              className="about-dep-head"
              aria-expanded={open}
              onClick={() => setOpenGroup(open ? null : key)}
            >
              {group.group}
              <span className="about-dep-count num">{group.items.length}</span>
              <ChevronDown size={15} aria-hidden="true" />
            </button>
            {open && (
              <ul className="about-dep-list">
                {group.items.map((item) => <li key={item}>{item}</li>)}
              </ul>
            )}
          </div>
        );
      })}
    </section>
  );

  return (
    <div className="about-stack">
      <section className="card about-block about-overview" data-setting-id="about-overview">
        <div className="about-hero">
          <img className="about-hero-logo" src="/glimmer-icon.png" alt="" width={44} height={44} />
          <div className="about-identity">
            <h2 className="about-hero-name">
              Glimmer
              <span className="badge accent">v{version}</span>
            </h2>
            <p>Minecraft 桌面启动器{!desktop && " · 浏览器预览"}</p>
          </div>
          <div className="about-links" data-setting-id="about-links">
            <button type="button" className="btn outline" onClick={() => openExternal(REPO_URL)}>
              <GitBranch size={14} />
              项目仓库
            </button>
            <button type="button" className="btn outline" onClick={() => openExternal(ISSUE_URL)}>
              <MessageSquare size={14} />
              问题反馈
            </button>
          </div>
        </div>
        <div className="about-updates">
          <div className="about-auto-update" data-setting-id="about-auto-update">
            启动时检查更新
            <Toggle checked={autoUpdate} onChange={toggleAutoUpdate} label="启动时检查更新" />
          </div>
          <div className="about-actions" data-setting-id="about-update-check">
            <span role="status">{desktop ? updateHint : "仅桌面版可检查更新"}</span>
            {update?.hasUpdate && update.url && (
              <button type="button" className="btn primary" onClick={() => openExternal(update.url)}>
                打开发布页
              </button>
            )}
            <button
              type="button"
              className={update?.hasUpdate && update.url ? "btn outline" : "btn primary"}
              disabled={checking || !desktop}
              onClick={() => void checkUpdate()}
            >
              <RefreshCw size={14} className={checking ? "spin" : undefined} />
              检查更新
            </button>
          </div>
        </div>
      </section>

      <section className="card about-block about-system" data-setting-id="about-version">
        <h2 className="setting-group-title">
          <Cpu className="setting-group-icon" size={16} />
          运行环境
        </h2>
        <dl className="about-specs">
          <div><dt>操作系统</dt><dd>{osLabel}</dd></div>
          <div><dt>系统架构</dt><dd>{system?.arch ?? systemStatus}</dd></div>
          <div><dt>物理内存</dt><dd>{system ? formatMemory(system.totalMb) : systemStatus}</dd></div>
          <div><dt>构建哈希</dt><dd><code>{system?.buildHash ?? systemStatus}</code></dd></div>
        </dl>
        <div className="about-directory">
          <FolderOpen size={16} aria-hidden="true" />
          配置目录
          <span title={layout?.configDir}>{layout?.configDir || configStatus}</span>
          <button
            type="button"
            className="btn outline"
            aria-label="打开配置目录"
            onClick={() => void openConfigDir()}
            disabled={!desktop || !layout?.configDir?.trim()}
          >
            打开
          </button>
        </div>
      </section>

      <section className="card about-block about-contributors" data-setting-id="about-contributors">
        <div className="setting-card-head">
          <h2 className="setting-group-title">
            <UsersRound className="setting-group-icon" size={16} aria-hidden="true" />
            贡献者
          </h2>
          <button
            type="button"
            className="btn plain setting-link"
            onClick={() => openExternal(`${REPO_URL}/graphs/contributors`)}
          >
            查看全部贡献者
            <ArrowUpRight size={14} aria-hidden="true" />
          </button>
        </div>
        <ul className="about-contributor-list">
          {CONTRIBUTORS.map(({ login, contribution }) => (
            <li key={login}>
              <button
                type="button"
                className="about-contributor"
                title={`打开 ${login} 的 GitHub 主页`}
                onClick={() => openExternal(`https://github.com/${login}`)}
              >
                <AboutAvatar src={`/contributors/${login}.jpg`} fallback={login.charAt(0).toUpperCase()} />
                <span>
                  <strong>{login} <ArrowUpRight size={13} aria-hidden="true" /></strong>
                  {contribution}
                </span>
              </button>
            </li>
          ))}
        </ul>
      </section>

      <section className="card about-block about-sponsors" data-setting-id="about-sponsors">
        <h2 className="setting-group-title">
          <HeartHandshake className="setting-group-icon" size={16} aria-hidden="true" />
          赞助商
        </h2>
        <ul className="about-contributor-list">
          <li className="about-sponsor">
            <AboutAvatar src="/sponsors/qq.jpg" fallback="QQ" />
            <span>
              <strong>QQ 用户 161***542</strong>
              感谢对 Glimmer 的赞助
            </span>
          </li>
        </ul>
      </section>

      {renderDeps("后端依赖 · Rust", RUST_DEPENDENCIES, Layers, "about-rust-deps")}
      {renderDeps("前端依赖 · npm", NPM_DEPENDENCIES, Boxes, "about-npm-deps")}

      <section className="card about-block about-references" data-setting-id="about-references">
        <h2 className="setting-group-title">
          <Library className="setting-group-icon" size={16} />
          参考项目
        </h2>
        <dl className="about-credits">
          {REFERENCES.map((item) => (
            <div key={item.name}>
              <dt>{item.name}</dt>
              <dd>{item.note}</dd>
            </div>
          ))}
        </dl>
      </section>
    </div>
  );
}
