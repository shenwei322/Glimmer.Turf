import { useLayoutEffect, useRef, type ComponentType } from "react";
import gsap from "gsap";
import { ChevronRight, Download, Layers, Play, Settings, UserRound } from "lucide-react";
import type { RunningGame } from "../data";
import { InstanceIcon } from "./InstanceIcon";
import { PixelAvatar } from "./PixelAvatar";
import type { PageId } from "../types";
import { useDownloadTasks } from "../lib/downloadTasks";

interface NavEntry {
  id: PageId;
  label: string;
  Icon: ComponentType<{ size?: number }>;
}

const NAV: NavEntry[] = [
  { id: "home", label: "启动游戏", Icon: Play },
  { id: "download", label: "下载中心", Icon: Download },
  { id: "versions", label: "实例管理", Icon: Layers },
  { id: "account", label: "账户管理", Icon: UserRound },
  { id: "settings", label: "设置", Icon: Settings },
];

function PlayerHead({ tone }: { tone: number }) {
  return <PixelAvatar tone={tone} size={28} />;
}

interface SidebarProps {
  page: PageId;
  collapsed: boolean;
  accountName: string;
  accountType: string;
  accountTone: number;
  runningCount: number;
  runningLabel: string;
  runningGame: RunningGame | null;
  onNavigate: (page: PageId) => void;
  onToggle: () => void;
}

export function Sidebar({
  page,
  collapsed,
  accountName,
  accountType,
  accountTone,
  runningCount,
  runningLabel,
  runningGame,
  onNavigate,
  onToggle,
}: SidebarProps) {
  const rootRef = useRef<HTMLElement>(null);
  const brandRef = useRef<HTMLDivElement>(null);
  const chevRef = useRef<HTMLSpanElement>(null);
  const runningRef = useRef<HTMLButtonElement>(null);
  const firstRun = useRef(true);
  const lastCollapsed = useRef(collapsed);
  const previousRunning = useRef(runningCount);
  const tasks = useDownloadTasks();
  const activeDownloads = tasks.filter(
    (task) => task.status === "downloading" || task.status === "paused" || task.status === "queued"
  ).length;

  useLayoutEffect(() => {
    const root = rootRef.current;
    const brand = brandRef.current;
    const chev = chevRef.current;
    if (!root || !brand || !chev) return;

    const labels = root.querySelectorAll<HTMLElement>("[data-label]");
    const navItems = root.querySelectorAll<HTMLElement>(".nav-item");

    const width = collapsed ? 76 : 188;
    const navPad = collapsed ? 17 : 12;
    // 折叠态靠 justify-content 居中品牌图标，左边距必须归零，否则会偏右。
    const brandPad = collapsed ? 0 : 7;

    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (firstRun.current || lastCollapsed.current === collapsed || reduced) {
      firstRun.current = false;
      lastCollapsed.current = collapsed;
      gsap.set(root, { width });
      gsap.set(navItems, { paddingLeft: navPad });
      gsap.set(brand, { paddingLeft: brandPad });
      gsap.set(labels, { opacity: collapsed ? 0 : 1, x: collapsed ? -6 : 0 });
      gsap.set(chev, { rotate: collapsed ? 0 : 180 });
      return;
    }
    lastCollapsed.current = collapsed;

    const timeline = gsap.timeline({ defaults: { ease: "power3.inOut" } });
    timeline
      .to(root, { width, duration: 0.42 }, 0)
      .to(navItems, { paddingLeft: navPad, duration: 0.42 }, 0)
      .to(brand, { paddingLeft: brandPad, duration: 0.42 }, 0)
      .to(
        labels,
        {
          opacity: collapsed ? 0 : 1,
          x: collapsed ? -6 : 0,
          duration: collapsed ? 0.14 : 0.24,
          stagger: collapsed ? 0 : 0.01,
        },
        collapsed ? 0 : 0.14
      )
      .to(chev, { rotate: collapsed ? 0 : 180, duration: 0.36, ease: "power2.out" }, 0);

    return () => {
      timeline.kill();
    };
  }, [collapsed]);

  useLayoutEffect(() => {
    const element = runningRef.current;
    if (!element) return;

    gsap.killTweensOf(element);
    if (runningCount === 0) return;
    const wasRunning = previousRunning.current > 0;
    previousRunning.current = runningCount;
    if (
      wasRunning ||
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      gsap.set(element, { clearProps: "transform,opacity" });
      return;
    }

    const enter = gsap.fromTo(
      element,
      { y: 10, opacity: 0, scale: 0.96 },
      { y: 0, opacity: 1, scale: 1, duration: 0.3, ease: "power3.out" }
    );

    return () => {
      enter.kill();
    };
  }, [runningCount]);

  return (
    <aside
      className={`sidebar${collapsed ? " is-collapsed" : ""}`}
      ref={rootRef}
      aria-label="主导航"
    >
      <div className="brand" ref={brandRef}>
        <span className="brand-mark">
          <img src="/glimmer-icon.png" alt="" width={40} height={40} />
        </span>
        <span className="brand-text" data-label>
          <strong>Glimmer</strong>
          <span>Launcher</span>
        </span>
      </div>

      <nav className="nav">
        {NAV.map(({ id, label, Icon }, index) => {
          const downloadCount = id === "download" ? activeDownloads : 0;
          const shortcut = `Alt+${index + 1}`;
          const accessibleLabel = `${label}${
            downloadCount > 0 ? `，${downloadCount} 个下载任务` : ""
          }（${shortcut}）`;
          return (
            <button
              key={id}
              type="button"
              className={`nav-item${page === id ? " active" : ""}`}
              onClick={() => onNavigate(id)}
              title={accessibleLabel}
              aria-label={accessibleLabel}
              aria-keyshortcuts={shortcut}
              aria-current={page === id ? "page" : undefined}
            >
              <Icon size={18} />
              <span className="nav-label" data-label>
                {label}
              </span>
              {downloadCount > 0 && (
                <span className="nav-badge" aria-hidden="true">
                  {downloadCount > 99 ? "99+" : downloadCount}
                </span>
              )}
            </button>
          );
        })}
      </nav>

      <div className="sidebar-bottom">
        <button
          type="button"
          ref={runningRef}
          className={`running-entry${runningCount > 0 ? "" : " is-hidden"}`}
          title={`运行中 ${runningCount} 个 · ${runningLabel}`}
          aria-label={`运行中 ${runningCount} 个 · ${runningLabel}`}
          onClick={() => onNavigate("running")}
        >
          {runningGame && (
            <span className="running-icon" aria-hidden="true">
              <InstanceIcon
                size={26}
                version={runningGame.versionId}
                iconUrl={runningGame.iconUrl}
                loader={runningGame.loaderName ?? runningGame.loader}
              />
              {runningCount > 1 ? (
                <span className="running-count">{runningCount}</span>
              ) : (
                <span className="running-dot" />
              )}
            </span>
          )}
          <span className="running-text">
            <strong>运行中</strong>
            <span data-label>{runningLabel}</span>
          </span>
        </button>

        <button
          type="button"
          className="account"
          title={`${accountName} · ${accountType}`}
          onClick={() => onNavigate("account")}
        >
          <span className="avatar">
            <PlayerHead tone={accountTone} />
          </span>
          <span className="account-meta" data-label>
            <strong>{accountName}</strong>
            <span>{accountType}</span>
          </span>
        </button>

        <button
          type="button"
          className="collapse-btn"
          onClick={onToggle}
          aria-label={collapsed ? "展开侧边栏" : "收起侧边栏"}
          title={collapsed ? "展开侧边栏" : "收起侧边栏"}
          aria-expanded={!collapsed}
        >
          <span ref={chevRef} style={{ display: "grid", placeItems: "center" }}>
            <ChevronRight size={17} />
          </span>
        </button>
      </div>
    </aside>
  );
}
