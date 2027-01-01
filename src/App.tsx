import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import gsap from "gsap";
import { ArrowUp } from "lucide-react";
import { Sidebar } from "./components/Sidebar";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { LauncherNotices } from "./components/LauncherNotices";
import { Modal } from "./components/Modal";
import { TitleBar } from "./components/TitleBar";
import { ToastHost } from "./components/Toast";
import { pushToast } from "./lib/toast";
import { AccountPage } from "./pages/AccountPage";
import { DownloadPage } from "./pages/DownloadPage";
import { HomePage } from "./pages/HomePage";
import { RunningPage } from "./pages/RunningPage";
import { SettingsPage } from "./pages/SettingsPage";
import { VersionsPage } from "./pages/VersionsPage";
import { loaderLabel, type Account, type Loader, type RunningGame } from "./data";
import { applyAppearance, loadAppearance } from "./lib/appearance";
import { ACCOUNTS_CHANGED_EVENT } from "./lib/accountEvents";
import { ensureDownloadCenterStarted } from "./lib/downloadTasks";
import {
  downloadApi,
  isDesktop,
  toLoader,
  watchGameExit,
  type GameStatus,
  type LogAnalysis,
} from "./lib/download";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import type { PageId } from "./types";
import "./styles/pages.css";

const PAGES: PageId[] = ["home", "running", "download", "versions", "account", "settings"];

function pageFromHash(): PageId {
  const value = window.location.hash.replace(/^#\/?/, "").split("/")[0];
  return (PAGES as string[]).includes(value) ? (value as PageId) : "home";
}

export default function App() {
  const [page, setPage] = useState<PageId>(pageFromHash);
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return window.localStorage.getItem("turf.sidebar.collapsed") !== "0";
    } catch {
      return true;
    }
  });
  /// 再次点击当前侧栏项时自增，强制重挂载页面以回到该页根视图（列表 / 默认分类 / 默认分区）。
  const [navNonce, setNavNonce] = useState(0);
  const [showBackTop, setShowBackTop] = useState(false);

  useEffect(() => {
    applyAppearance(loadAppearance());
    ensureDownloadCenterStarted();
  }, []);
  const [accountList, setAccountList] = useState<Account[]>([]);
  const [activeAccountId, setActiveAccountId] = useState("");
  const [accountsLoaded, setAccountsLoaded] = useState(() => !isDesktop());
  const [running, setRunning] = useState<RunningGame[]>([]);
  const [crash, setCrash] = useState<{
    versionId: string;
    pid: number;
    exitCode: number | null;
    log: string[];
    analysis: LogAnalysis | null;
  } | null>(null);
  const [droppedPack, setDroppedPack] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);

  const activeAccount = accountList.find((account) => account.id === activeAccountId) ?? null;

  const mainRef = useRef<HTMLElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const homeRef = useRef<HTMLDivElement>(null);
  const homeFirstRun = useRef(true);
  const syncRunningRef = useRef<() => void>(() => undefined);

  const showToast = pushToast;

  const toggleSidebar = () => {
    setCollapsed((value) => {
      const next = !value;
      try {
        window.localStorage.setItem("turf.sidebar.collapsed", next ? "1" : "0");
      } catch {
        // 本地存储不可用时仅在本次会话内保留。
      }
      return next;
    });
  };

  const navigate = useCallback((next: PageId, targetHash?: string) => {
    const nextHash = targetHash ?? next;
    // 比较完整路径：页面内子路由（如 #versions/mods）也应在点侧栏时回到默认页。
    const path = window.location.hash.replace(/^#\/?/, "");
    if (next === page && targetHash) {
      if (path !== targetHash) window.location.hash = targetHash;
      return;
    }
    if (next === page) {
      // 当前页已是目标页：子视图（实例详情、下载分类、设置分区等）没有独立的完整路由，
      // 直接重挂载页面回到根视图，同时把 hash 拨回根路径。
      setNavNonce((value) => value + 1);
      if (path !== next) window.location.hash = next;
      return;
    }
    setPage(next);
    if (path !== nextHash) window.location.hash = nextHash;
  }, [page]);

  const goHome = () => navigate("home");

  // Alt+1…5 在五个主页面间切换；正在输入时不抢占按键。
  useEffect(() => {
    const shortcuts: Record<string, PageId> = {
      Digit1: "home",
      Digit2: "download",
      Digit3: "versions",
      Digit4: "account",
      Digit5: "settings",
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.repeat) return;
      const target = shortcuts[event.code];
      if (!target) return;
      if (document.querySelector(".modal-overlay")) return;
      const element = event.target as HTMLElement | null;
      if (
        element &&
        (element.tagName === "INPUT" ||
          element.tagName === "TEXTAREA" ||
          element.tagName === "SELECT" ||
          element.isContentEditable)
      ) {
        return;
      }
      event.preventDefault();
      navigate(target);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [navigate]);

  // 拖入整合包：WebView2 的拖放由 Tauri 转成事件，路径是绝对路径。
  useEffect(() => {
    if (!isDesktop()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    getCurrentWebview()
      .onDragDropEvent((event) => {
        if (disposed) return;
        if (event.payload.type === "over" || event.payload.type === "enter") {
          setDragging(true);
          return;
        }
        setDragging(false);
        if (event.payload.type !== "drop") return;
        const paths = event.payload.paths;
        const pack = paths.find((path) => /\.(mrpack|zip)$/i.test(path));
        if (!pack) {
          if (paths.length > 0) showToast("只支持拖入 .mrpack 或整合包 .zip");
          return;
        }
        setPage("versions");
        window.location.hash = "versions";
        setDroppedPack(pack);
      })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch((error) => {
        if (!disposed) showToast(`拖放功能不可用：${String(error)}`);
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [showToast]);

  const switchAccount = (id: string) => {
    if (!isDesktop()) {
      setActiveAccountId(id);
      return;
    }
    downloadApi
      .selectAccount(id)
      .then(() => {
        setActiveAccountId(id);
        showToast("已切换账户");
      })
      .catch((error) => showToast(error instanceof Error ? error.message : String(error)));
  };

  const startGame = (versionId: string, loader: Loader, status: GameStatus) => {
    setRunning((prev) => [
      ...prev.filter((game) => game.pid !== status.pid),
      {
        id: `run-${status.pid}`,
        versionId,
        loader,
        pid: status.pid,
        startedAt: status.startedAt,
      },
    ]);
    navigate("running");
    showToast(`已启动 Minecraft ${versionId}`);
    // 立即同步一次运行列表，把实例配置里的真实图标与游戏版本补到刚加入的进程上。
    syncRunningRef.current();

    // 是否真正发送由后端 telemetry 设置再次门控；默认关闭，离线或服务不可用时静默失败。
    if (isDesktop()) {
      void downloadApi
        .getSettings()
        .then((settings) => (settings.telemetry ? downloadApi.reportLaunch() : undefined))
        .catch(() => undefined);
    }
  };

  const stopGame = (id: string) => {
    if (!isDesktop()) {
      setRunning((prev) => prev.filter((game) => game.id !== id));
      return;
    }

    const pid = Number(id.replace("run-", ""));
    downloadApi
      .stopGame(pid)
      .then(() => {
        setRunning((prev) => prev.filter((game) => game.id !== id));
        showToast("已结束游戏进程");
      })
      .catch((error) => {
        showToast(error instanceof Error ? error.message : String(error));
      });
  };

  const openLogs = (game: RunningGame) => {
    // 先定位到实例日志，再切页；不能走 navigate，否则会把子路由重置成 #versions。
    window.location.hash = `versions/logs/${encodeURIComponent(game.versionId)}`;
    setPage("versions");
  };

  useEffect(() => {
    if (!isDesktop()) return;
    let latestRequest = 0;
    const sync = () => {
      const request = ++latestRequest;
      downloadApi
        .listAccounts()
        .then((data) => {
          if (request !== latestRequest) return;
          setAccountList(
            data.accounts.map((account) => {
              const type: Account["type"] =
                account.accountType === "微软账户"
                  ? "微软账户"
                  : account.accountType === "第三方账户"
                    ? "第三方账户"
                    : "离线账户";
              return {
                id: account.id,
                name: account.username,
                type,
                uuid: account.uuid,
                tone: account.uuid.length % 8,
                status: type === "离线账户" ? "本地账户" : "已保存登录信息",
              };
            })
          );
          setActiveAccountId(data.activeId);
        })
        .catch(() => undefined)
        .finally(() => {
          if (request === latestRequest) setAccountsLoaded(true);
        });
    };
    sync();
    window.addEventListener("focus", sync);
    window.addEventListener(ACCOUNTS_CHANGED_EVENT, sync);
    const timer = window.setInterval(sync, 10000);
    return () => {
      window.removeEventListener("focus", sync);
      window.removeEventListener(ACCOUNTS_CHANGED_EVENT, sync);
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    if (!isDesktop()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void watchGameExit((payload) => {
      if (disposed) return;
      setRunning((prev) => prev.filter((game) => game.pid !== payload.pid));
      if (payload.stopped) return;
      if (payload.abnormal) {
        setCrash({
          versionId: payload.versionId,
          pid: payload.pid,
          exitCode: payload.exitCode,
          log: payload.logTail,
          analysis: payload.analysis,
        });
      } else {
        showToast(`游戏已退出：${payload.versionId}`);
      }
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [showToast]);

  useEffect(() => {
    const onHashChange = () => setPage(pageFromHash());
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  useEffect(() => {
    if (!isDesktop()) return;
    let alive = true;

    const sync = async () => {
      try {
        const [running, installed] = await Promise.all([
          downloadApi.gameStatus(),
          downloadApi.listInstalled(),
        ]);
        if (!alive) return;

        const next = running.map((status) => {
          const match = installed.find((entry) => entry.id === status.versionId);
          const loader = match ? toLoader(match.loader) : "Vanilla";
          return {
            id: `run-${status.pid}`,
            versionId: status.versionId,
            loader,
            pid: status.pid,
            startedAt: status.startedAt,
            iconUrl: match?.iconUrl ?? null,
            gameVersion: match?.gameVersion ?? "",
            loaderName: match?.loader ?? loaderLabel[loader],
          };
        });

        setRunning((prev) =>
          prev.length === next.length &&
          prev.every(
            (game, index) =>
              game.id === next[index].id &&
              game.iconUrl === next[index].iconUrl &&
              game.gameVersion === next[index].gameVersion &&
              game.loaderName === next[index].loaderName
          )
            ? prev
            : next
        );
      } catch {
        // 后端未就绪时保持当前状态
      }
    };

    void sync();
    syncRunningRef.current = () => void sync();
    const timer = window.setInterval(sync, 5000);

    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, []);

  useLayoutEffect(() => {
    mainRef.current?.scrollTo({ top: 0 });
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    if (page === "home") {
      const home = homeRef.current;
      if (!home) return;
      if (homeFirstRun.current || reduced) {
        homeFirstRun.current = false;
        gsap.set(home, { clearProps: "opacity,transform" });
        return;
      }
      const tween = gsap.fromTo(
        home,
        { opacity: 0, y: 6 },
        { opacity: 1, y: 0, duration: 0.28, ease: "power3.out", clearProps: "transform" }
      );
      return () => {
        tween.kill();
      };
    }

    homeFirstRun.current = false;
    const content = contentRef.current;
    if (!content) return;

    if (reduced) {
      gsap.set(content, { clearProps: "opacity,transform" });
      return;
    }

    /// 结束时清掉 transform，否则残留位移会让页面内的 fixed 元素（回顶按钮）相对容器定位。
    const tween = gsap.fromTo(
      content,
      { opacity: 0, y: 6 },
      { opacity: 1, y: 0, duration: 0.28, ease: "power3.out", clearProps: "transform" }
    );

    return () => {
      tween.kill();
    };
  }, [page, navNonce]);

  const handleMainScroll = () => {
    setShowBackTop((mainRef.current?.scrollTop ?? 0) > 320);
  };

  const scrollToTop = () => {
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    mainRef.current?.scrollTo({ top: 0, behavior: reduced ? "auto" : "smooth" });
  };

  return (
    <div className="app">
      {dragging && (
        <div className="drop-hint" aria-hidden="true">
          <div className="drop-hint-card">
            <strong>松开以导入整合包</strong>
            <span>支持 .mrpack 与 CurseForge .zip</span>
          </div>
        </div>
      )}
      <Sidebar
        page={page}
        collapsed={collapsed}
        accountName={activeAccount?.name ?? "未登录"}
        accountType={activeAccount?.type ?? "未添加账户"}
        accountTone={activeAccount?.tone ?? 0}
        runningCount={running.length}
        runningLabel={
          running[0] ? `${running[0].versionId} · ${loaderLabel[running[0].loader]}` : ""
        }
        runningGame={running[0] ?? null}
        onNavigate={navigate}
        onToggle={toggleSidebar}
      />

      <div className="main-wrap">
        <TitleBar />

        <main className="main" ref={mainRef} onScroll={handleMainScroll}>
          {/* 首页常驻挂载：切页只隐藏不卸载，启动检查/补全/进度弹窗状态在页面切换期间不丢失。 */}
          <div ref={homeRef} className="page-wrap" hidden={page !== "home"}>
            <ErrorBoundary>
              <HomePage
                onToast={showToast}
                onLaunched={startGame}
                onNavigate={navigate}
                accounts={accountList}
                activeAccountId={activeAccountId}
                onSelectAccount={switchAccount}
                accountsLoaded={accountsLoaded}
                running={running}
              />
            </ErrorBoundary>
          </div>
          <div
            ref={contentRef}
            key={`${page}-${navNonce}`}
            className="page-wrap"
            hidden={page === "home"}
          >
            <ErrorBoundary>
              {page === "running" && (
                <RunningPage
                  games={running}
                  onToast={showToast}
                  onStop={stopGame}
                  onOpenLogs={openLogs}
                  onRefresh={() => syncRunningRef.current()}
                  onBack={goHome}
                />
              )}
              {page === "download" && <DownloadPage onToast={showToast} onBack={goHome} />}
              {page === "versions" && (
                <VersionsPage
                  onToast={showToast}
                  onLaunched={startGame}
                  onBack={goHome}
                  onNavigate={navigate}
                  running={running}
                  droppedPack={droppedPack}
                  onDropConsumed={() => setDroppedPack(null)}
                />
              )}
              {page === "account" && (
                <AccountPage
                  onToast={showToast}
                  onBack={goHome}
                  onOpenSettings={() => navigate("settings", "settings/launcher")}
                />
              )}
              {page === "settings" && (
                <SettingsPage
                  onToast={showToast}
                  onBack={goHome}
                  onNavigate={navigate}
                />
              )}
            </ErrorBoundary>
          </div>
        </main>

        {showBackTop && (
          <button
            type="button"
            className="back-top"
            title="回到顶部"
            aria-label="回到顶部"
            onClick={scrollToTop}
          >
            <ArrowUp size={17} />
          </button>
        )}
      </div>

      <Modal
        open={crash !== null}
        title="游戏异常退出"
        onClose={() => setCrash(null)}
        width={640}
      >
        {crash && (
          <>
            <p className="launch-error-message" data-modal-item>
              {crash.versionId} 的游戏进程异常退出
              {crash.exitCode !== null ? `（退出码 ${crash.exitCode}）` : "（退出码未知）"}。
              {crash.analysis?.issues.length ? "已根据日志给出可能原因：" : "请检查下面的日志。"}
            </p>
            {crash.analysis && crash.analysis.issues.length > 0 && (
              <div className="launch-error-issues" data-modal-item>
                {crash.analysis.issues.map((issue) => (
                  <div className="launch-error-issue" key={`${issue.line}-${issue.title}`}>
                    <strong>{issue.title}</strong>
                    <span>{issue.suggestion}</span>
                  </div>
                ))}
              </div>
            )}
            <div className="launch-error-log" data-modal-item>
              {crash.log.length ? (
                crash.log.map((line, index) => (
                  <div className="launch-error-line" key={`${index}-${line}`}>
                    {line}
                  </div>
                ))
              ) : (
                <div className="launch-error-line dim">没有可用的启动日志</div>
              )}
            </div>
            <div className="launch-error-actions" data-modal-item>
              <button
                type="button"
                className="btn outline"
                onClick={() => {
                  void navigator.clipboard.writeText(crash.log.join("\n"));
                  showToast("启动日志已复制");
                }}
              >
                复制日志
              </button>
              <button type="button" className="btn primary" onClick={() => setCrash(null)}>
                关闭
              </button>
            </div>
          </>
        )}
      </Modal>

      <LauncherNotices onToast={showToast} />
      <ToastHost />
    </div>
  );
}
