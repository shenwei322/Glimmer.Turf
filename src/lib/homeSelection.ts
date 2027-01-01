export const HOME_VERSION_KEY = "turf.home.lastVersion";
export const HOME_VERSION_EVENT = "turf:home-version-changed";

export function homeKey(id: string, loader: string) {
  return `${id}:${loader}`;
}

export function readHomeVersion() {
  try {
    return window.localStorage.getItem(HOME_VERSION_KEY) ?? "";
  } catch {
    return "";
  }
}

/// 首页常驻挂载后不再通过重挂载读取 localStorage；写入后广播事件，让首页即时同步当前实例。
export function writeHomeVersion(value: string) {
  try {
    window.localStorage.setItem(HOME_VERSION_KEY, value);
  } catch {
    // 本地存储不可用时仅保留当前会话内的选择。
  }
  window.dispatchEvent(new CustomEvent<string>(HOME_VERSION_EVENT, { detail: value }));
}
