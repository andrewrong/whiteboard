// Takes what the open board missed, while the socket was down or because another window
// saved it: reads it again, and merges it with unsaved changes. After a lost connection no
// content of the board is saved over the server's until then.
// No React or DOM here: everything outside is passed in.
import { isRecord } from './backupReplay.ts';
import type { Tombstone } from './boardMerge.ts';
import type { BoardSave, ServerRecord } from './boardSave.ts';
import type { BoardType } from './types.ts';

export type ContentSnapshot = { data: unknown; pageCount: number; itemCount: number };

/** An editor offers its content with this; the returned function takes it back. */
export type RegisterContent = (boardId: string, type: BoardType, content: BoardContent) => () => void;

/** The content an editor shows. */
export type BoardContent = {
  read: () => ContentSnapshot;
  /** Shows content from the server; reports no change and sends nothing. Returns what is shown. */
  apply: (data: unknown) => ContentSnapshot;
  /** Reports now the changes the editor has made and not reported yet. */
  report?: () => void;
  /** Saved content in the form `read` returns. */
  normalize: (data: unknown) => unknown;
  /** Resolves once no stroke is under way. */
  whenIdle: () => Promise<void>;
  /** The deleted elements the editor still holds, if it keeps them. */
  deleted?: () => readonly Tombstone[];
};

export type ReconnectTarget = {
  boardId: string;
  type: BoardType;
  /** A TV only shows the board. */
  isTv: boolean;
  content: BoardContent;
  save: Pick<BoardSave, 'seen' | 'rev' | 'settled' | 'receive' | 'resume' | 'deleted' | 'unsaved' | 'restored'>;
};

export type ServerContent = ServerRecord;

export type ReconnectDeps = {
  /** The board an editor shows now. */
  current: () => ReconnectTarget | null;
  /** Rejects with `status: 404` when the board is gone. */
  read: (boardId: string) => Promise<ServerContent>;
};

export function createReconnectSync(deps: ReconnectDeps) {
  let connected = false;
  let losses = 0;
  // A connection was lost, and the board has not been read with the socket up since.
  let missed = false;
  // Boards shown when a connection was lost and not read since: their content is not sent,
  // also once they are left.
  const unread = new Set<string>();
  let running = false;
  // The network or the socket came back during a read, which may have been cut off by it.
  let again = false;
  // The newest version of each board that the server has announced.
  const announced = new Map<string, number>();

  /** True when a save has been announced that this window does not have. */
  function behind({ boardId, save }: ReconnectTarget): boolean {
    return (announced.get(boardId) ?? -1) > (save.rev() ?? -1);
  }

  async function run(target: ReconnectTarget) {
    for (;;) {
      // The announced save may be this window's own, still unanswered.
      if (!missed && !unread.has(target.boardId)) {
        await target.save.settled();
        if (!behind(target)) return;
      }
      const lossesBefore = losses;
      const base = target.save.seen();
      let record: ServerContent;
      try {
        record = await deps.read(target.boardId);
        await target.content.whenIdle();
      } catch (error) {
        // A TV saves nothing, so it has nothing to stop or to be told.
        if (isRecord(error) && error.status === 404) {
          if (!target.isTv) target.save.deleted();
        } else console.warn('The board was not read again', error);
        return;
      }
      // Another editor has read its board itself.
      if (deps.current()?.content !== target.content) return;
      // What was read may be older than a save confirmed or a connection lost meanwhile.
      if (target.save.seen() !== base || losses !== lossesBefore) continue;
      const changed =
        record.contentRev !== undefined && base?.contentRev !== undefined
          ? record.contentRev !== base.contentRev
          : (record.contentUpdatedAt ?? record.updatedAt) !== base?.contentUpdatedAt;
      if (changed) target.save.receive({ ...record, type: target.type }, target.content, target.isTv);
      unread.delete(target.boardId);
      missed = !connected;
      target.save.resume();
      return;
    }
  }

  function sync() {
    if (running) return;
    const target = deps.current();
    if (!target) {
      // A board opened from now on is read afresh.
      missed = false;
      return;
    }
    running = true;
    void run(target)
      .catch((error: unknown) => console.warn('The board was not synced', error))
      .finally(() => {
        running = false;
        const shown = deps.current();
        const rerun = again && (missed || (shown !== null && behind(shown)));
        again = false;
        if (rerun) sync();
      });
  }

  /** The network or the socket is back. */
  function retry() {
    if (running) again = true;
    else if (missed) sync();
  }

  return {
    /** The socket's state, also before its first connection. */
    status(next: boolean): void {
      if (connected && !next) {
        losses += 1;
        missed = true;
        const target = deps.current();
        if (target && !target.isTv) unread.add(target.boardId);
      }
      connected = next;
      if (next) retry();
    },
    online: retry,
    /**
     * An editor shows a board: it is read now if it was left before it was read again, or a
     * save of it was announced while no editor showed it.
     */
    shown(boardId: string): void {
      const target = deps.current();
      if (target?.boardId !== boardId || !(unread.has(boardId) || behind(target))) return;
      if (running) again = true;
      else sync();
    },
    /**
     * Asked before a live message of a board is applied. Null: not yet, what was missed has
     * to be merged first. Otherwise the ids it must leave alone. `arriving` are records the
     * message puts.
     */
    unsaved(boardId: string, arriving: readonly string[] = []): ReadonlySet<string> | null {
      const target = deps.current();
      const showsIt = target?.boardId === boardId;
      // A TV has nothing unsaved to merge first.
      if (unread.has(boardId) && !(showsIt && target.isTv)) return null;
      if (!showsIt) return new Set<string>();
      const unsaved = target.save.unsaved();
      target.save.restored(arriving.filter((id) => !unsaved.has(id)));
      return unsaved;
    },
    /** The server's word that a board's content was saved, by this window or another. */
    saved(boardId: string, contentRev: number): void {
      announced.set(boardId, contentRev);
      if (deps.current()?.boardId !== boardId) return;
      if (running) again = true;
      else sync();
    },
    /** Asked before content of a board is sent; a true answer reads the board. */
    holds(boardId: string): boolean {
      if (!unread.has(boardId)) return false;
      const target = deps.current();
      if (target?.boardId === boardId) {
        if (target.isTv) return false;
        sync();
      }
      return true;
    },
  };
}
