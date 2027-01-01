import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { prefersReducedMotion } from "../lib/motion";
import gsap from "gsap";
import {
  ArrowRightLeft,
  Check,
  ChevronRight,
  Copy,
  ExternalLink,
  Globe,
  Info,
  LayoutGrid,
  LoaderCircle,
  Pencil,
  Plus,
  RotateCw,
  ShieldCheck,
  Trash2,
  TriangleAlert,
  UserRound,
} from "lucide-react";
import { BackLink } from "../components/BackLink";
import { useConfirm } from "../lib/confirm";
import { EmptyState } from "../components/EmptyState";
import { Modal } from "../components/Modal";
import { PixelAvatar } from "../components/PixelAvatar";
import { Segmented } from "../components/Segmented";
import { SearchField } from "../components/SearchField";
import { SkinViewer3D } from "../components/SkinViewer3D";
import { notifyAccountsChanged } from "../lib/accountEvents";
import {
  downloadApi,
  isDesktop,
  type AccountInfo,
  type DeviceCode,
} from "../lib/download";

interface AccountPageProps {
  onToast: (message: string) => void;
  onBack: () => void;
  onOpenSettings: () => void;
}

type AddTab = "microsoft" | "offline" | "third";
type TypeKey = "Microsoft" | "offline" | "third";
type TypeFilter = "all" | TypeKey;
type MicrosoftPhase = "idle" | "starting" | "waiting" | "error";

const OFFLINE_NAME_MIN = 3;
const OFFLINE_NAME_MAX = 16;

function toneOf(id: string) {
  return id.split("").reduce((value, char) => value + char.charCodeAt(0), 0) % 8;
}

/// 后端写入的是中文账户类型；同时接受旧存档或外部调用里的英文别名。
function accountTypeKey(raw: string): TypeKey {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "microsoft" || value === "微软账户" || value === "微软") return "Microsoft";
  if (
    value === "第三方账户" ||
    value === "third" ||
    value === "third-party" ||
    value === "third party" ||
    value === "thirdparty" ||
    value === "authlib" ||
    value === "yggdrasil"
  ) {
    return "third";
  }
  return "offline";
}

function typeKeyOf(account: AccountInfo): TypeKey {
  return accountTypeKey(account.accountType);
}

function expiryLabel(account: AccountInfo, now: number) {
  const type = typeKeyOf(account);
  if (type === "offline") return "本地可用";
  if (type === "third") {
    // 后端对第三方账户不保存到期时间，也不自动续期；只有拿到真实 expiresAt 时才判断是否在有效期内。
    if (account.expiresAt <= 0) return "不自动续期 · 失效需重新登录";
    return account.expiresAt * 1000 > now ? "有效期内 · 不自动续期" : "已过期 · 需重新登录";
  }
  return account.expiresAt * 1000 > now ? "登录有效" : "启动时刷新";
}

function expiryTone(account: AccountInfo, now: number): string {
  const type = typeKeyOf(account);
  if (type === "offline") return "";
  if (type === "third") {
    if (account.expiresAt <= 0) return "";
    return account.expiresAt * 1000 > now ? " is-ok" : " is-danger";
  }
  return account.expiresAt * 1000 > now ? " is-ok" : " is-warn";
}

function textOf(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function nameLengthError(trimmed: string) {
  const length = Array.from(trimmed).length;
  if (length < OFFLINE_NAME_MIN) {
    return `用户名至少需要 ${OFFLINE_NAME_MIN} 个字符（当前 ${length} 个）`;
  }
  if (length > OFFLINE_NAME_MAX) {
    return `用户名不能超过 ${OFFLINE_NAME_MAX} 个字符（当前 ${length} 个）`;
  }
  return "";
}

function offlineNameError(raw: string) {
  const trimmed = raw.trim();
  if (!trimmed) return "请输入离线用户名";
  return nameLengthError(trimmed);
}

function uuidFormatError(raw: string) {
  const hex = raw.replace(/-/g, "").toLowerCase();
  if (hex.length !== 32 || !/^[0-9a-f]{32}$/.test(hex)) {
    return "UUID 需为 32 位十六进制或标准 36 位格式";
  }
  return "";
}

function serverUrlError(raw: string) {
  const trimmed = raw.trim();
  if (!trimmed) return "请输入认证服务器地址";
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return "认证服务器地址格式无效，请输入完整的 http:// 或 https:// 地址";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return "认证服务器仅支持 http:// 或 https:// 地址";
  }
  if (!url.hostname) return "认证服务器地址缺少主机名";
  if (url.username || url.password) return "认证服务器地址不能包含用户名或密码";
  return "";
}

function formatRemaining(seconds: number) {
  const safe = Math.max(0, Math.round(seconds));
  const minutes = Math.floor(safe / 60);
  const rest = safe % 60;
  return `${String(minutes).padStart(2, "0")}:${String(rest).padStart(2, "0")}`;
}

function currentTimeMs() {
  return Date.now();
}

/// 详情走二级 hash：#account/<账户 id>，与设置页的分区约定一致，切视图不重挂载页面。
function detailFromHash() {
  return window.location.hash.replace(/^#\/?/, "").split("/")[1] ?? "";
}

function openDetail(account: AccountInfo) {
  window.location.hash = `account/${account.id}`;
}

const TYPE_LABEL: Record<TypeKey, string> = {
  Microsoft: "微软账户",
  offline: "离线账户",
  third: "第三方账户",
};

const ADD_OPTIONS = [
  { value: "microsoft", label: TYPE_LABEL.Microsoft, Icon: LayoutGrid },
  { value: "offline", label: TYPE_LABEL.offline, Icon: UserRound },
  { value: "third", label: TYPE_LABEL.third, Icon: Globe },
] as const;

/// mc-heads 直接按 UUID 渲染皮肤，离线账户会回落到默认皮肤；纹理带 CORS 头，可直接喂给 3D 查看器。
function skinUrl(uuid: string, kind: "avatar" | "body" | "skin", size: number) {
  return kind === "skin"
    ? `https://mc-heads.net/skin/${uuid}`
    : `https://mc-heads.net/${kind}/${uuid}/${size}`;
}

/// 3D 查看器的贴图来源：离线账户没有公开纹理（mc-heads 对未知 UUID 返回 403），直接用本地默认皮肤。
function skinTextureOf(account: AccountInfo) {
  return typeKeyOf(account) === "offline" ? "/skins/default.png" : skinUrl(account.uuid, "skin", 0);
}

export function AccountPage({ onToast, onBack, onOpenSettings }: AccountPageProps) {
  const [accounts, setAccounts] = useState<AccountInfo[]>([]);
  const [accountsLoaded, setAccountsLoaded] = useState(false);
  const [accountsError, setAccountsError] = useState("");
  const [activeId, setActiveId] = useState("");
  const [selectingId, setSelectingId] = useState("");
  const [addOpen, setAddOpen] = useState(false);
  const [addTab, setAddTab] = useState<AddTab>("microsoft");
  const [offlineName, setOfflineName] = useState("");
  const [offlineTouched, setOfflineTouched] = useState(false);
  const [offlineError, setOfflineError] = useState("");
  const [device, setDevice] = useState<DeviceCode | null>(null);
  const [msPhase, setMsPhase] = useState<MicrosoftPhase>("idle");
  const [msRemaining, setMsRemaining] = useState(0);
  const [msError, setMsError] = useState("");
  const [busy, setBusy] = useState(false);
  const [serverUrl, setServerUrl] = useState("https://littleskin.cn/api/yggdrasil");
  const [authUser, setAuthUser] = useState("");
  const [authPass, setAuthPass] = useState("");
  const [thirdServerTouched, setThirdServerTouched] = useState(false);
  const [thirdError, setThirdError] = useState("");
  const [search, setSearch] = useState("");
  const [typeFilter, setTypeFilter] = useState<TypeFilter>("all");
  const [detailId, setDetailId] = useState(() => detailFromHash());
  const [offlinePreview, setOfflinePreview] = useState<{
    name: string;
    uuid: string;
    error?: string;
  } | null>(null);
  const [copied, setCopied] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const [editTarget, setEditTarget] = useState<AccountInfo | null>(null);
  const [editName, setEditName] = useState("");
  const [editUuid, setEditUuid] = useState("");
  const [skinBroken, setSkinBroken] = useState(false);
  const [editError, setEditError] = useState("");
  const [skinNonce, setSkinNonce] = useState(0);
  const { confirm, dialog: confirmDialog } = useConfirm();

  const rootRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);
  const copyTimerRef = useRef<number | null>(null);
  const msRunRef = useRef<{ sessionId?: string } | null>(null);
  const msDeadlineRef = useRef(0);
  const addRunRef = useRef(0);
  const editRunRef = useRef(0);

  const refresh = useCallback(async (notify = false) => {
    if (!isDesktop()) return;
    try {
      const data = await downloadApi.listAccounts();
      if (notify) notifyAccountsChanged();
      if (!mountedRef.current) return;
      setAccounts(data.accounts);
      setActiveId(data.activeId);
      setAccountsLoaded(true);
      setAccountsError("");
      const hashed = detailFromHash();
      if (hashed && !data.accounts.some((account) => account.id === hashed)) {
        setDetailId("");
        window.location.hash = "account";
      }
    } catch (error) {
      if (!mountedRef.current) return;
      setAccountsError(textOf(error));
      onToast(textOf(error));
    }
  }, [onToast]);

  const cancelMicrosoftSession = useCallback((sessionId: string) => {
    void downloadApi.cancelMicrosoftLogin(sessionId).catch(() => {
      if (mountedRef.current) onToast("取消登录失败，请检查账户列表");
    });
  }, [onToast]);

  const stopMicrosoft = useCallback(() => {
    const sessionId = msRunRef.current?.sessionId;
    msRunRef.current = null;
    if (sessionId) cancelMicrosoftSession(sessionId);
  }, [cancelMicrosoftSession]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopMicrosoft();
      addRunRef.current += 1;
      editRunRef.current += 1;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, [stopMicrosoft]);

  useEffect(() => {
    const timer = window.setTimeout(() => void refresh(), 0);
    return () => window.clearTimeout(timer);
  }, [refresh]);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    const sync = () => {
      setNow(Date.now());
      setSkinNonce(0);
      setDetailId(detailFromHash());
    };
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);

  // 离线用户名 → UUID 预览，走的是后端 add_offline 用的同一个算法，避免前后端算出两个值。
  useEffect(() => {
    const name = offlineName.trim();
    if (!isDesktop() || !name) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      downloadApi
        .offlineUuid(name)
        .then((uuid) => {
          if (!cancelled) setOfflinePreview({ name, uuid });
        })
        .catch((error) => {
          if (!cancelled) setOfflinePreview({ name, uuid: "", error: textOf(error) });
        });
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [offlineName]);

  useEffect(() => {
    if (msPhase !== "waiting" || !device) return;
    const tick = () => {
      const remaining = Math.max(0, Math.ceil((msDeadlineRef.current - Date.now()) / 1000));
      setMsRemaining(remaining);
    };
    tick();
    const timer = window.setInterval(tick, 500);
    return () => window.clearInterval(timer);
  }, [msPhase, device]);

  const closeDetail = () => {
    window.location.hash = "account";
  };

  const keyword = search.trim().toLowerCase();
  const uuidKeyword = keyword.replaceAll("-", "");
  const visibleAccounts = accounts.filter((account) => {
    const byType = typeFilter === "all" || typeKeyOf(account) === typeFilter;
    const bySearch =
      !keyword ||
      account.username.toLowerCase().includes(keyword) ||
      (uuidKeyword && account.uuid.toLowerCase().replaceAll("-", "").includes(uuidKeyword));
    return byType && bySearch;
  });
  const detailAccount = accounts.find((account) => account.id === detailId) ?? null;
  const sortedAccounts = visibleAccounts.sort(
    (left, right) => Number(right.id === activeId) - Number(left.id === activeId)
  );
  const filtering = Boolean(keyword) || typeFilter !== "all";
  const showQuickAdd = isDesktop() && accountsLoaded && accounts.length <= 1 && !filtering;

  const clearFilters = () => {
    setSearch("");
    setTypeFilter("all");
  };

  const resetMicrosoftState = () => {
    stopMicrosoft();
    setDevice(null);
    setMsPhase("idle");
    setMsRemaining(0);
    setMsError("");
  };

  const closeAddModal = () => {
    addRunRef.current += 1;
    setAddOpen(false);
    setBusy(false);
    resetMicrosoftState();
    setOfflineName("");
    setOfflineTouched(false);
    setOfflineError("");
    setAuthUser("");
    setAuthPass("");
    setThirdServerTouched(false);
    setThirdError("");
  };

  const openAddModal = (tab: AddTab) => {
    addRunRef.current += 1;
    setAddTab(tab);
    resetMicrosoftState();
    setBusy(false);
    setOfflineName("");
    setOfflineTouched(false);
    setOfflineError("");
    setAuthUser("");
    setAuthPass("");
    setThirdServerTouched(false);
    setThirdError("");
    setAddOpen(true);
  };

  const changeAddTab = (next: AddTab) => {
    if (busy || next === addTab) return;
    if (addTab === "microsoft") resetMicrosoftState();
    if (addTab === "third") {
      setAuthPass("");
      setThirdServerTouched(false);
      setThirdError("");
    }
    if (next === "offline") setOfflineError("");
    setAddTab(next);
  };

  const addOffline = async () => {
    if (busy || !isDesktop()) return;
    setOfflineTouched(true);
    setOfflineError("");
    const username = offlineName.trim();
    if (offlineNameError(offlineName) || offlineDuplicate) return;
    const runId = ++addRunRef.current;
    setBusy(true);
    try {
      const info = await downloadApi.addOfflineAccount(username);
      if (runId !== addRunRef.current || !mountedRef.current) {
        if (mountedRef.current) void refresh(true);
        return;
      }
      setActiveId(info.id);
      clearFilters();
      closeAddModal();
      await refresh(true);
      if (mountedRef.current) onToast(`已添加并切换到 ${info.username}`);
    } catch (error) {
      if (runId !== addRunRef.current || !mountedRef.current) return;
      setOfflineError(textOf(error));
    } finally {
      if (runId === addRunRef.current && mountedRef.current) setBusy(false);
    }
  };

  const addAuthlib = async () => {
    if (busy || !isDesktop()) return;
    setThirdServerTouched(true);
    setThirdError("");
    const server = serverUrl.trim();
    const user = authUser.trim();
    if (serverUrlError(server)) return;
    if (!user) {
      setThirdError("请输入邮箱或用户名");
      return;
    }
    if (!authPass) {
      setThirdError("请输入密码");
      return;
    }
    const runId = ++addRunRef.current;
    setBusy(true);
    try {
      const info = await downloadApi.addAuthlibAccount(server, user, authPass);
      if (runId !== addRunRef.current || !mountedRef.current) {
        if (mountedRef.current) void refresh(true);
        return;
      }
      setActiveId(info.id);
      clearFilters();
      closeAddModal();
      await refresh(true);
      if (mountedRef.current) onToast(`已添加并切换到 ${info.username}`);
    } catch (error) {
      if (runId !== addRunRef.current || !mountedRef.current) return;
      setThirdError(textOf(error));
    } finally {
      if (runId === addRunRef.current && mountedRef.current) setBusy(false);
    }
  };

  const startMicrosoft = async () => {
    if (!isDesktop() || !addOpen || msRunRef.current) return;
    const run: { sessionId?: string } = {};
    msRunRef.current = run;
    setMsError("");
    setMsPhase("starting");
    try {
      const code = await downloadApi.startMicrosoftLogin();
      if (msRunRef.current !== run) {
        cancelMicrosoftSession(code.sessionId);
        return;
      }
      run.sessionId = code.sessionId;
      msDeadlineRef.current = currentTimeMs() + code.expiresIn * 1000;
      setDevice(code);
      setMsRemaining(code.expiresIn);
      setMsPhase("waiting");
      void openMicrosoftDevice(code, run, true);
      const info = await downloadApi.finishMicrosoftLogin(code.sessionId);
      notifyAccountsChanged();
      if (!mountedRef.current) return;
      if (msRunRef.current !== run) {
        void refresh();
        return;
      }
      msRunRef.current = null;
      clearFilters();
      closeAddModal();
      setActiveId(info.id);
      await refresh();
      if (mountedRef.current) onToast(`已登录 ${info.username}`);
    } catch (error) {
      if (msRunRef.current !== run) return;
      stopMicrosoft();
      setDevice(null);
      setMsPhase("error");
      setMsError(textOf(error));
    }
  };

  const select = async (account: AccountInfo) => {
    if (selectingId || account.id === activeId) return;
    setSelectingId(account.id);
    try {
      await downloadApi.selectAccount(account.id);
      notifyAccountsChanged();
      if (!mountedRef.current) return;
      setActiveId(account.id);
      rootRef.current?.scrollIntoView({ block: "start" });
      onToast(`已切换到 ${account.username}`);
    } catch (error) {
      if (mountedRef.current) onToast(textOf(error));
    } finally {
      if (mountedRef.current) setSelectingId("");
    }
  };

  const remove = async (account: AccountInfo) => {
    const isActive = account.id === activeId;
    const hasOthers = accounts.some((item) => item.id !== account.id);
    const fallback = !isActive
      ? "该账户不是当前账户，删除后当前账户保持不变。"
      : hasOthers
        ? "这是当前账户，删除后会自动改用列表中的第一个账户。"
        : "这是当前唯一的账户，删除后会自动创建一个本地离线账户 Player 作为当前账户。";
    const ok = await confirm({
      title: "删除账户",
      message: `删除「${account.username}」会移除保存在本机的该账户资料与令牌（如有）。${fallback}`,
      confirmLabel: "删除账户",
      danger: true,
    });
    if (!ok || !mountedRef.current) return;
    try {
      await downloadApi.removeAccount(account.id);
      if (!mountedRef.current) return;
      if (editTarget?.id === account.id) setEditTarget(null);
      if (detailFromHash() === account.id) {
        setDetailId("");
        window.location.hash = "account";
      }
      await refresh(true);
      if (mountedRef.current) onToast("账户已删除");
    } catch (error) {
      if (mountedRef.current) onToast(textOf(error));
    }
  };

  const copy = async (value: string) => {
    if (!value) return false;
    try {
      await navigator.clipboard.writeText(value);
      if (!mountedRef.current) return false;
      setCopied(value);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        if (mountedRef.current) setCopied("");
      }, 1600);
      return true;
    } catch (error) {
      if (mountedRef.current) onToast(`复制失败：${textOf(error)}`);
      return false;
    }
  };

  const openMicrosoftDevice = async (
    code: DeviceCode,
    run: { sessionId?: string } | null,
    copyCode: boolean
  ) => {
    if (!isDesktop() || !code.verificationUri.startsWith("https://")) return;
    if (msRunRef.current !== run || Date.now() >= msDeadlineRef.current) return;
    if (copyCode) {
      await copy(code.userCode);
      if (msRunRef.current !== run || Date.now() >= msDeadlineRef.current) return;
    }
    try {
      await downloadApi.openUrl(code.verificationUri);
    } catch {
      if (msRunRef.current === run) {
        onToast("打开浏览器失败，请在浏览器中手动输入授权网址");
      }
    }
  };

  const openMicrosoft = async (copyCode: boolean) => {
    if (!device) return;
    await openMicrosoftDevice(device, msRunRef.current, copyCode);
  };

  const openMicrosoftSettings = () => {
    closeAddModal();
    onOpenSettings();
  };

  const openEdit = (account: AccountInfo) => {
    editRunRef.current += 1;
    setEditTarget(account);
    setEditName(account.username);
    setEditUuid(account.uuid);
    setSkinBroken(false);
    setEditError("");
  };

  const closeEdit = () => {
    if (busy) return;
    editRunRef.current += 1;
    setEditTarget(null);
    setEditError("");
  };

  const saveEdit = async () => {
    if (!editTarget || busy || !isDesktop()) return;
    const target = editTarget;
    if (editClientError) return;
    const runId = ++editRunRef.current;
    setEditError("");
    setBusy(true);
    try {
      const uuidValue = editUuid.trim();
      const uuidChanged =
        offlineEdit && uuidValue !== "" && uuidValue !== target.uuid;
      const info = await downloadApi.updateAccount(
        target.id,
        editName.trim(),
        uuidChanged ? uuidValue : undefined
      );
      if (runId !== editRunRef.current || !mountedRef.current) {
        if (mountedRef.current) void refresh(true);
        return;
      }
      if (activeId === target.id) setActiveId(info.id);
      if (detailId === target.id && info.id !== target.id) {
        setDetailId(info.id);
        openDetail(info);
      }
      setEditTarget(null);
      await refresh(true);
      if (mountedRef.current && runId === editRunRef.current) onToast("账户信息已更新");
    } catch (error) {
      if (runId !== editRunRef.current || !mountedRef.current) return;
      setEditError(textOf(error));
    } finally {
      if (runId === editRunRef.current && mountedRef.current) setBusy(false);
    }
  };

  const previousActiveId = useRef("");
  useLayoutEffect(() => {
    const previous = previousActiveId.current;
    previousActiveId.current = activeId;
    const current = rootRef.current?.querySelector(".account-current .account-identity");
    if (!current || !previous || previous === activeId || prefersReducedMotion()) return;
    const ctx = gsap.context(() => {
      gsap.fromTo(current, { opacity: 0.55, y: 3 }, {
        opacity: 1, y: 0, duration: 0.18, ease: "power2.out", clearProps: "opacity,transform",
      });
    }, rootRef);
    return () => ctx.revert();
  }, [activeId]);

  const editAccountType = editTarget ? typeKeyOf(editTarget) : "offline";
  const offlineEdit = editAccountType === "offline";
  const offlineQuery = offlineName.trim();
  const offlineValidation = offlineNameError(offlineName);
  const previewMatches = offlinePreview?.name === offlineQuery;
  const offlinePreviewText =
    isDesktop() && offlineQuery && previewMatches ? offlinePreview?.uuid ?? "" : "";
  const offlinePreviewError =
    isDesktop() && offlineQuery && previewMatches ? offlinePreview?.error ?? "" : "";
  const offlinePreviewPending = Boolean(
    isDesktop() && offlineQuery && !offlineValidation && !previewMatches
  );
  const offlineDuplicate = Boolean(
    isDesktop() &&
      !offlineValidation &&
      previewMatches &&
      offlinePreview?.uuid &&
      accounts.some(
        (account) =>
          account.id === `offline:${offlinePreview.uuid}` ||
          (typeKeyOf(account) === "offline" &&
            account.uuid.toLowerCase() === offlinePreview.uuid.toLowerCase())
      )
  );
  const offlineNameIssue =
    (offlineTouched || offlineName.length > 0) && offlineValidation ? offlineValidation : "";
  const offlineShownError =
    offlineNameIssue ||
    (offlineDuplicate && offlineName.length > 0 ? "同名离线账户已存在，请换一个用户名" : "") ||
    offlineError;
  const offlineNameValid = Boolean(
    offlineQuery && !offlineValidation && !offlineDuplicate && !offlineError
  );
  const thirdUrlIssue = serverUrlError(serverUrl);
  const thirdUrlMessage =
    thirdUrlIssue && (thirdServerTouched || serverUrl.trim() !== "" || serverUrl.length === 0)
      ? thirdUrlIssue
      : "";
  const thirdCanSubmit = Boolean(
    isDesktop() &&
      !busy &&
      !thirdUrlIssue &&
      authUser.trim() &&
      authPass
  );
  const editNameValue = editName.trim();
  const editNameIssue = !editNameValue
    ? "请输入用户名"
    : nameLengthError(editNameValue);
  const editUuidValue = editUuid.trim();
  const editUuidIssue =
    offlineEdit && editTarget && editUuidValue && editUuidValue !== editTarget.uuid
      ? uuidFormatError(editUuidValue)
      : "";
  const editClientError = editNameIssue || editUuidIssue;
  const editShownError = editError || editClientError;
  const channels = {
    microsoft: accounts.filter((account) => typeKeyOf(account) === "Microsoft").length,
    offline: accounts.filter((account) => typeKeyOf(account) === "offline").length,
    third: accounts.filter((account) => typeKeyOf(account) === "third").length,
  };

  return (
    <div className="page account-page" ref={rootRef}>
      <header className="page-head">
        <div>
          {detailAccount ? (
            <BackLink onBack={closeDetail} label="返回账户列表" />
          ) : (
            <BackLink onBack={onBack} />
          )}
          <h1 className="page-title">{detailAccount ? "账户详情" : "账户管理"}</h1>
          {detailAccount && detailAccount.id === activeId && (
            <span className="badge accent"><Check size={13} />当前账户</span>
          )}
          {!detailAccount && filtering && (
            <p className="page-sub" role="status">匹配 {visibleAccounts.length} / {accounts.length}</p>
          )}
        </div>
        {detailAccount && detailAccount.id !== activeId && (
          <button
            type="button"
            className="btn primary"
            disabled={Boolean(selectingId)}
            onClick={() => void select(detailAccount)}
          >
            {selectingId ? <LoaderCircle size={15} className="spin" /> : <ArrowRightLeft size={15} />}
            {selectingId ? "切换中…" : "设为当前账户"}
          </button>
        )}
        {!detailAccount && isDesktop() && (
          <button type="button" className="btn primary" disabled={Boolean(selectingId)} onClick={() => openAddModal("microsoft")}>
            <Plus size={15} />
            添加账户
          </button>
        )}
      </header>

      {detailAccount && (
        <div className="account-detail">
          <section className="card account-detail-skin">
            <div className="account-section-head">
              <h2>皮肤预览</h2>
              <button
                type="button"
                className="btn plain icon-only"
                onClick={() => setSkinNonce((value) => value + 1)}
                title="重新加载皮肤"
                aria-label="重新加载皮肤"
              >
                <RotateCw size={15} />
              </button>
            </div>
            <SkinViewer3D
              key={`${detailAccount.id}:${skinNonce}`}
              skinUrl={skinTextureOf(detailAccount)}
              showNameTag={false}
              height={256}
            />
            <p className="account-skin-hint">
              {typeKeyOf(detailAccount) === "offline"
                ? "离线账户使用本地默认皮肤。"
                : "预览来自 mc-heads 的公开皮肤，加载失败时显示默认皮肤。"}
            </p>
          </section>
          <section className="card account-detail-info">
            <div className="account-section-head">
              <h2>账户信息</h2>
              <button type="button" className="btn outline" disabled={Boolean(selectingId)} onClick={() => openEdit(detailAccount)}>
                <Pencil size={14} />
                编辑资料
              </button>
            </div>
            <dl className="account-detail-list">
              <div>
                <dt>游戏名</dt>
                <dd>{detailAccount.username}</dd>
              </div>
              <div>
                <dt>账户类型</dt>
                <dd>{TYPE_LABEL[typeKeyOf(detailAccount)]}</dd>
              </div>
              <div>
                <dt>状态</dt>
                <dd>
                  <span className={`account-status${expiryTone(detailAccount, now)}`}>
                    {expiryLabel(detailAccount, now)}
                  </span>
                </dd>
              </div>
              <div>
                <dt>UUID</dt>
                <dd className="account-detail-uuid">
                  <code>{detailAccount.uuid}</code>
                  <button
                    type="button"
                    className="btn plain icon-only"
                    title={copied === detailAccount.uuid ? "已复制" : "复制 UUID"}
                    aria-label={copied === detailAccount.uuid ? "已复制 UUID" : "复制 UUID"}
                    onClick={() => void copy(detailAccount.uuid)}
                  >
                    {copied === detailAccount.uuid ? <Check size={15} /> : <Copy size={15} />}
                  </button>
                </dd>
              </div>
            </dl>
            <div className="account-detail-actions">
              <button
                type="button"
                className="btn plain account-detail-danger"
                disabled={Boolean(selectingId)}
                onClick={() => void remove(detailAccount)}
              >
                <Trash2 size={14} />
                删除账户
              </button>
            </div>
          </section>
        </div>
      )}

      {!detailAccount && (accounts.length > 1 || filtering) && (
        <div className="account-tools">
          <Segmented<TypeFilter>
            value={typeFilter}
            options={[
              { value: "all", label: `全部 ${accounts.length}` },
              { value: "Microsoft", label: `微软 ${channels.microsoft}` },
              { value: "offline", label: `离线 ${channels.offline}` },
              { value: "third", label: `第三方 ${channels.third}` },
            ]}
            onChange={setTypeFilter}
            ariaLabel="按类型筛选"
          />
          <SearchField
            className="account-search"
            placeholder="搜索游戏名或 UUID"
            ariaLabel="搜索账户游戏名或 UUID"
            value={search}
            onChange={setSearch}
          />
        </div>
      )}

      {!detailAccount && (
        <div className="account-list">
          {(sortedAccounts.length > 0 || showQuickAdd) && (
            <div className="card account-panel">
              {sortedAccounts.map((account) => {
                const current = account.id === activeId;
                const switching = selectingId === account.id;
                const type = typeKeyOf(account);
                const copiedUuid = copied === account.uuid;
                return (
                  <div key={account.id} className={`account-row${current ? " account-current" : ""}`}>
                    <button
                      type="button"
                      className="account-row-main"
                      onClick={() => openDetail(account)}
                      title={`查看账户详情 · ${account.username}`}
                      aria-current={current ? "true" : undefined}
                    >
                      <span className="account-identity">
                        <span className="account-avatar">
                          <PixelAvatar tone={toneOf(account.uuid)} size={40} />
                        </span>
                        <span className="account-summary">
                          <span className="row-title">
                            <span className="account-name">{account.username}</span>
                            {current && <span className="badge accent">当前</span>}
                          </span>
                          <span className="account-row-meta">
                            {TYPE_LABEL[type]}
                            {type !== "offline" && (
                              <span className={`account-status${expiryTone(account, now)}`}>
                                {expiryLabel(account, now)}
                              </span>
                            )}
                          </span>
                        </span>
                      </span>
                      <ChevronRight className="account-row-arrow" size={15} />
                    </button>
                    {current ? (
                      <div className="account-current-actions">
                        <button
                          type="button"
                          className="btn plain icon-only"
                          title="编辑资料"
                          aria-label="编辑资料"
                          disabled={Boolean(selectingId)}
                          onClick={() => openEdit(account)}
                        >
                          <Pencil size={15} />
                        </button>
                        <button
                          type="button"
                          className="btn plain icon-only"
                          title={copiedUuid ? "已复制 UUID" : "复制 UUID"}
                          aria-label={copiedUuid ? "已复制 UUID" : "复制 UUID"}
                          onClick={() => void copy(account.uuid)}
                        >
                          {copiedUuid ? <Check size={16} /> : <Copy size={15} />}
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="btn outline account-switch"
                        aria-label={`切换到 ${account.username}`}
                        aria-busy={switching}
                        disabled={Boolean(selectingId)}
                        onClick={() => void select(account)}
                      >
                        {switching && <LoaderCircle className="spin" size={14} />}
                        {switching ? "切换中" : "切换"}
                      </button>
                    )}
                  </div>
                );
              })}
              {showQuickAdd && (
                <section className="account-quick" aria-label="快速添加">
                  <h2>{accounts.length ? "快速添加" : "选择账户类型"}</h2>
                  {ADD_OPTIONS.map(({ value, label, Icon }) => (
                    <button key={value} type="button" className="btn plain account-option" onClick={() => openAddModal(value)}>
                      <Icon size={15} />
                      {label}
                    </button>
                  ))}
                </section>
              )}
            </div>
          )}
          {!isDesktop() && <EmptyState label="账户管理需在桌面窗口中运行" />}
          {isDesktop() && !accountsLoaded && !accountsError && (
            <EmptyState label="正在读取本地账户" hint="首次启动需要几秒" />
          )}
          {isDesktop() && accountsError && (
            <div className="account-empty" role="alert">
              <EmptyState label="读取账户失败" hint={accountsError} />
              <button
                type="button"
                className="btn outline"
                onClick={() => {
                  setAccountsError("");
                  void refresh();
                }}
              >
                <RotateCw size={14} />
                重试
              </button>
            </div>
          )}
          {filtering && visibleAccounts.length === 0 && (
            <div className="account-empty">
              <EmptyState label="没有匹配的账户" hint="试试其他游戏名、UUID 或账户类型" />
              <button type="button" className="btn outline" onClick={clearFilters}>
                清除筛选条件
              </button>
            </div>
          )}
        </div>
      )}

      <Modal open={addOpen} title="添加账户" onClose={closeAddModal} width={520} className="account-add-modal">
        <div className="account-add-tabs" data-modal-item>
          <Segmented
            value={addTab}
            options={ADD_OPTIONS.map(({ value, label }) => ({ value, label }))}
            onChange={changeAddTab}
            ariaLabel="账户类型"
          />
        </div>
        {!isDesktop() && (
          <p className="account-form-note account-desktop-note">添加账户需在桌面窗口中运行。</p>
        )}

        {addTab === "microsoft" && (
          <div className="account-add-pane" data-modal-item>
            {msPhase === "starting" ? (
              <>
                <div className="account-device-loading" role="status">
                  <LoaderCircle size={26} className="spin" />
                  正在向微软申请验证码…
                </div>
                <div className="account-form-actions">
                  <button type="button" className="btn outline" onClick={resetMicrosoftState}>
                    取消登录
                  </button>
                </div>
              </>
            ) : msPhase === "waiting" && device ? (
              <>
                <div className="account-add-content">
                  <div className="account-device-head">
                    <strong>在浏览器中完成微软授权</strong>
                    <span className="account-device-wait" role="timer" aria-live="off">
                      <LoaderCircle size={15} className="spin" />
                      {msRemaining > 0 ? (
                        <>
                          验证码剩余
                          <strong className="account-countdown num">
                            {formatRemaining(msRemaining)}
                          </strong>
                        </>
                      ) : "正在确认授权结果…"}
                    </span>
                  </div>
                  <ol className="account-device-steps">
                    <li className="account-device-step">
                      <span className="account-step-index num">1</span>
                      <div className="account-step-body">
                        <span>复制验证码，请勿分享给他人</span>
                        <button
                          type="button"
                          className="account-code"
                          disabled={!msRemaining}
                          title={copied === device.userCode ? "已复制" : "复制验证码"}
                          aria-label={copied === device.userCode ? "已复制微软验证码" : "复制微软验证码"}
                          onClick={() => void copy(device.userCode)}
                        >
                          <span className="num">{device.userCode}</span>
                          {copied === device.userCode ? <Check size={18} /> : <Copy size={18} />}
                        </button>
                      </div>
                    </li>
                    <li className="account-device-step">
                      <span className="account-step-index num">2</span>
                      <div className="account-step-body">
                        <span>打开微软授权页面，输入验证码并确认登录</span>
                        <div className="account-device-link-row">
                          <code className="account-device-uri">{device.verificationUri}</code>
                          <button
                            type="button"
                            className="btn outline"
                            disabled={!msRemaining}
                            onClick={() => void openMicrosoft(false)}
                          >
                            <ExternalLink size={14} />
                            打开授权页面
                          </button>
                        </div>
                      </div>
                    </li>
                  </ol>
                  <p className="account-form-note">
                    <Info size={14} />关闭弹窗或切换账户类型会取消本次登录。
                  </p>
                </div>
                <div className="account-form-actions">
                  <button type="button" className="btn outline" onClick={resetMicrosoftState}>
                    取消登录
                  </button>
                  <button
                    type="button"
                    className="btn primary"
                    disabled={!msRemaining}
                    onClick={() => void openMicrosoft(true)}
                  >
                    <ExternalLink size={15} />
                    复制验证码并打开授权页面
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className="account-add-content">
                  <p className="account-method-hint">请使用拥有 Minecraft Java 版的微软账户。</p>
                  <ol className="account-device-steps">
                    <li className="account-device-step">
                      <span className="account-step-index">1</span>
                      点击下方按钮，自动复制一次性验证码并打开微软授权页面。
                    </li>
                    <li className="account-device-step">
                      <span className="account-step-index">2</span>
                      在浏览器粘贴验证码并授权，请勿分享给他人。登录后自动切换账户。
                    </li>
                  </ol>
                  {msError ? (
                    <div className="account-form-error account-form-alert" role="alert">
                      <TriangleAlert size={15} />
                      <span>{msError}</span>
                    </div>
                  ) : (
                    <p className="account-form-note">
                      <Info size={14} />如需配置应用 ID，请前往「设置 → 启动器设置」。
                    </p>
                  )}
                </div>
                <div className="account-form-actions">
                  <button type="button" className="btn outline" onClick={closeAddModal}>取消</button>
                  {msPhase === "error" && /应用 ID|应用配置|公共客户端/.test(msError) && (
                    <button type="button" className="btn outline" onClick={openMicrosoftSettings}>
                      登录设置
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn primary"
                    disabled={!isDesktop() || !addOpen}
                    data-autofocus
                    onClick={() => void startMicrosoft()}
                  >
                    {msPhase === "error" && <RotateCw size={15} />}
                    {msPhase === "error" ? "重新获取验证码" : "获取验证码并登录"}
                  </button>
                </div>
              </>
            )}
          </div>
        )}

        {addTab === "offline" && (
          <div className="account-add-pane" data-modal-item>
            <div className="account-add-content account-form">
              <p className="account-method-hint">离线账户仅适用于本地游戏和离线服务器。</p>
              <label className="account-field">
                <span>
                  用户名
                  <small aria-hidden="true">{Array.from(offlineQuery).length} / {OFFLINE_NAME_MAX}</small>
                </span>
                <input
                  className={`input${offlineShownError ? " is-invalid" : ""}`}
                  placeholder="输入游戏名，例如 Player"
                  value={offlineName}
                  onChange={(event) => {
                    setOfflineName(event.target.value);
                    setOfflineTouched(true);
                    setOfflineError("");
                  }}
                  disabled={busy}
                  autoComplete="off"
                  spellCheck={false}
                  aria-invalid={Boolean(offlineShownError)}
                  aria-describedby={offlineShownError ? "account-offline-hint account-offline-error" : "account-offline-hint"}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      void addOffline();
                    }
                  }}
                />
              </label>
              <p id="account-offline-hint" className="account-field-note">
                3–16 个字符，支持中文和符号，忽略首尾空格。
              </p>
              {offlineShownError ? (
                <p id="account-offline-error" className="account-form-error" role="alert">
                  <TriangleAlert size={14} />
                  <span>{offlineShownError}</span>
                </p>
              ) : offlineNameValid && offlinePreviewText ? (
                <p className="account-form-ok" role="status">
                  <Check size={14} />
                  用户名可用
                </p>
              ) : null}
              {offlinePreviewPending && (
                <p className="account-uuid-preview is-pending">正在计算离线 UUID…</p>
              )}
              {offlinePreviewText && !offlineValidation && !offlinePreviewError && (
                <p className="account-uuid-preview">
                  离线 UUID <span className="is-mono">{offlinePreviewText}</span>
                </p>
              )}
              {offlinePreviewError && !offlineValidation && (
                <p className="account-form-note account-preview-error">
                  无法预览离线 UUID：{offlinePreviewError}。仍可尝试添加。
                </p>
              )}
            </div>
            <div className="account-form-actions">
              <button type="button" className="btn outline" disabled={busy} onClick={closeAddModal}>取消</button>
              <button
                type="button"
                className="btn primary"
                disabled={busy || !isDesktop() || Boolean(offlineValidation) || offlineDuplicate}
                aria-busy={busy}
                onClick={() => void addOffline()}
              >
                {busy && <LoaderCircle size={15} className="spin" />}
                {busy ? "添加中…" : "添加离线账户"}
              </button>
            </div>
          </div>
        )}

        {addTab === "third" && (
          <div className="account-add-pane" data-modal-item>
            <div className="account-add-content account-form account-third-fields">
              <p className="account-method-hint">支持 Yggdrasil 服务，启动游戏需自备 authlib-injector.jar。</p>
              <label className="account-field">
                <span>认证服务器地址</span>
                <input
                  className={`input${thirdUrlMessage ? " is-invalid" : ""}`}
                  placeholder="https://littleskin.cn/api/yggdrasil"
                  value={serverUrl}
                  onChange={(event) => {
                    setServerUrl(event.target.value);
                    setThirdServerTouched(true);
                    setThirdError("");
                  }}
                  onBlur={() => setThirdServerTouched(true)}
                  disabled={busy}
                  autoComplete="off"
                  spellCheck={false}
                  aria-invalid={Boolean(thirdUrlMessage)}
                  aria-describedby={thirdUrlMessage ? "account-third-server-error" : "account-third-server-note"}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      void addAuthlib();
                    }
                  }}
                />
              </label>
              {thirdUrlMessage ? (
                <p id="account-third-server-error" className="account-form-error" role="alert">
                  <TriangleAlert size={14} />
                  <span>{thirdUrlMessage}</span>
                </p>
              ) : (
                <p id="account-third-server-note" className="account-field-note">
                  地址需以 http:// 或 https:// 开头。
                </p>
              )}
              <label className="account-field account-credential">
                <span>邮箱或用户名</span>
                <input
                  className="input"
                  placeholder="输入邮箱或用户名"
                  value={authUser}
                  onChange={(event) => {
                    setAuthUser(event.target.value);
                    setThirdError("");
                  }}
                  disabled={busy}
                  autoComplete="off"
                  spellCheck={false}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      void addAuthlib();
                    }
                  }}
                />
              </label>
              <label className="account-field account-credential">
                <span>密码</span>
                <input
                  className="input"
                  type="password"
                  placeholder="输入账户密码"
                  value={authPass}
                  onChange={(event) => {
                    setAuthPass(event.target.value);
                    setThirdError("");
                  }}
                  disabled={busy}
                  autoComplete="off"
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      void addAuthlib();
                    }
                  }}
                />
              </label>
              {thirdError && (
                <div className="account-form-error account-form-alert" role="alert">
                  <TriangleAlert size={15} />
                  <span>{thirdError}</span>
                </div>
              )}
              <p className="account-form-note">
                <ShieldCheck size={15} />密码仅用于本次认证，登录成功、切换类型或关闭弹窗后会清除。
              </p>
            </div>
            <div className="account-form-actions">
              <button type="button" className="btn outline" disabled={busy} onClick={closeAddModal}>取消</button>
              <button
                type="button"
                className="btn primary"
                disabled={!thirdCanSubmit}
                aria-busy={busy}
                onClick={() => void addAuthlib()}
              >
                {busy && <LoaderCircle size={15} className="spin" />}
                {busy ? "正在登录…" : "登录并添加"}
              </button>
            </div>
          </div>
        )}
      </Modal>

      <Modal
        open={editTarget !== null}
        title="编辑账户资料"
        onClose={closeEdit}
        width={520}
        className="account-edit-modal"
        closable={!busy}
      >
        {editTarget && (
          <>
            <div className="account-skin" data-modal-item>
              <div className="account-skin-stage">
                {offlineEdit || skinBroken ? (
                  <PixelAvatar tone={toneOf(editUuid || editTarget.uuid)} size={36} />
                ) : (
                  <img
                    src={skinUrl(editTarget.uuid, "body", 320)}
                    alt={`${editTarget.username} 的公开皮肤预览`}
                    onError={() => setSkinBroken(true)}
                  />
                )}
              </div>
              <div className="account-skin-meta">
                <span className="account-skin-name" title={editTarget.username}>{editTarget.username}</span>
                <span>{TYPE_LABEL[editAccountType]}</span>
              </div>
            </div>

            <label className="account-field" data-modal-item>
              <span>用户名</span>
              <input
                className="input"
                value={editName}
                onChange={(event) => setEditName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    if (!busy) void saveEdit();
                  }
                }}
                placeholder="3-16 个字符"
                autoComplete="off"
                spellCheck={false}
                aria-invalid={Boolean(editNameIssue)}
                aria-describedby="account-edit-error"
              />
            </label>

            <label className="account-field" data-modal-item>
              <span>UUID</span>
              <input
                className="input"
                value={editUuid}
                onChange={(event) => setEditUuid(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    if (!busy) void saveEdit();
                  }
                }}
                disabled={!offlineEdit}
                placeholder="32 位十六进制或标准 36 位格式"
                autoComplete="off"
                spellCheck={false}
                aria-invalid={Boolean(editUuidIssue)}
                aria-describedby="account-edit-error"
              />
              <em className="account-field-note">
                {offlineEdit
                  ? "仅改名会重新生成 UUID，手动修改则使用填写的值。"
                  : "此账户的 UUID 由认证服务提供，无法修改。"}
              </em>
            </label>

            {editShownError && (
              <p id="account-edit-error" className="account-form-error account-edit-error" role="alert">
                <TriangleAlert size={15} />
                <span>{editShownError}</span>
              </p>
            )}

            <div className="account-edit-actions" data-modal-item>
              <button
                type="button"
                className="btn plain"
                onClick={() => void copy(editUuid || editTarget.uuid)}
              >
                {copied === (editUuid || editTarget.uuid) ? <Check size={15} /> : <Copy size={15} />}
                复制 UUID
              </button>
              <button type="button" className="btn outline" onClick={closeEdit} disabled={busy}>
                取消
              </button>
              <button
                type="button"
                className="btn primary"
                disabled={busy || Boolean(editClientError)}
                onClick={() => void saveEdit()}
              >
                {busy && <LoaderCircle size={15} className="spin" />}
                保存
              </button>
            </div>
          </>
        )}
      </Modal>

      {confirmDialog}
    </div>
  );
}
