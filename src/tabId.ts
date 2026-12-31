// A name for this browser tab that survives a reload. It is in sessionStorage only between
// pagehide and the next load, so that a duplicated tab does not copy it from a live one.

const KEY = 'wb_tab_id';
let claimed: string | null = null;

function session(use: (storage: Storage) => void) {
  try {
    use(window.sessionStorage);
  } catch {
    // Without session storage a reload gets a new name; its backups are still found.
  }
}

export function claimTabId(): string {
  if (claimed) return claimed;
  let kept: string | null = null;
  session((storage) => {
    kept = storage.getItem(KEY);
    storage.removeItem(KEY);
  });
  claimed = kept ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  return claimed;
}

/** On pagehide. */
export function keepTabId(): void {
  session((storage) => storage.setItem(KEY, claimTabId()));
}

/** On pageshow: the page is alive again. */
export function releaseTabId(): void {
  session((storage) => storage.removeItem(KEY));
}
