export const ACCOUNTS_CHANGED_EVENT = "turf:accounts-changed";

export function notifyAccountsChanged() {
  window.dispatchEvent(new Event(ACCOUNTS_CHANGED_EVENT));
}
