// Connects the page's events to the saves of its boards, and says which page replays
// backups. No React here: the window and the document are passed in.
import { replayBackups } from './backupReplay.ts';
import type { ReplayDeps, ReplayRecord } from './backupReplay.ts';
import type { createBoardSaves } from './boardSave.ts';
import { keepTabId, releaseTabId } from './tabId.ts';

export type BoardPage = {
  window: Pick<Window, 'addEventListener' | 'removeEventListener'>;
  document: Pick<Document, 'addEventListener' | 'removeEventListener' | 'visibilityState'>;
  saves: Pick<ReturnType<typeof createBoardSaves>, 'hide' | 'pagehide' | 'flushAll'>;
};

/** Returns the function that disconnects. */
export function connectBoardPage({ window, document, saves }: BoardPage): () => void {
  const onVisibilityChange = () => {
    if (document.visibilityState === 'hidden') saves.hide();
    else saves.flushAll();
  };
  const onPageHide = () => {
    keepTabId();
    saves.pagehide();
  };
  const onPageShow = (event: PageTransitionEvent) => {
    releaseTabId();
    // Restored from the back-forward cache.
    if (event.persisted) saves.flushAll();
  };
  const onOnline = () => saves.flushAll();

  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('pagehide', onPageHide);
  window.addEventListener('pageshow', onPageShow);
  window.addEventListener('online', onOnline);
  return () => {
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('pagehide', onPageHide);
    window.removeEventListener('pageshow', onPageShow);
    window.removeEventListener('online', onOnline);
  };
}

/** How an opened board's backups are dealt with. A TV only shows boards: it leaves them to the device that draws. */
export function boardReplay<T extends ReplayRecord>(isTv: boolean, deps: ReplayDeps): ((record: T) => Promise<T>) | undefined {
  return isTv ? undefined : (record) => replayBackups(record, deps);
}
