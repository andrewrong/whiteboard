// Takes what the open board missed while the socket was down: reads it again, and merges it
// with unsaved changes. Until then no content of the board is saved over the server's.
// No React or DOM here: everything outside is passed in.
import { isRecord } from './backupReplay.ts';
import { mergeBoard } from './boardMerge.ts';
import type { BoardSave } from './boardSave.ts';
import type { BoardType } from './types.ts';

export type ContentSnapshot = { data: unknown; pageCount: number; itemCount: number };

/** An editor offers its content with this; the returned function takes it back. */
export type RegisterContent = (boardId: string, type: BoardType, content: BoardContent) => () => void;

/** The content an editor shows. */
export type BoardContent = {
  read: () => ContentSnapshot;
  /** Shows content from the server; reports no change and sends nothing. Returns what is shown. */
  apply: (data: unknown) => ContentSnapshot;
  /** Saved content in the form `read` returns. */
  normalize: (data: unknown) => unknown;
  /** Resolves once no stroke is under way. */
  whenIdle: () => Promise<void>;
};

export type ReconnectTarget = {
  boardId: string;
  type: BoardType;
  /** A TV only shows the board. */
  isTv: boolean;
  content: BoardContent;
  save: Pick<BoardSave, 'seen' | 'adopt' | 'change' | 'unconfirmed' | 'resume' | 'deleted'>;
};

export type ServerContent = { data: unknown; updatedAt: number; contentUpdatedAt?: number };

export type ReconnectDeps = {
  /** The board an editor shows now. */
  current: () => ReconnectTarget | null;
  /** Rejects with `status: 404` when the board is gone. */
  read: (boardId: string) => Promise<ServerContent>;
};

function take({ type, isTv, content, save }: ReconnectTarget, base: unknown, record: ServerContent) {
  const unsaved = !isTv && save.unconfirmed()?.data !== undefined;
  if (record.data === null || record.data === undefined) {
    save.adopt(record);
  } else if (!unsaved) {
    content.apply(content.normalize(record.data));
    save.adopt(record);
  } else {
    const local = content.read().data;
    const merged = mergeBoard(type, content.normalize(base), local, content.normalize(record.data));
    const shown = content.apply(merged);
    save.adopt(record);
    save.change(shown);
  }
}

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

  async function run(target: ReconnectTarget) {
    for (;;) {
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
      if ((record.contentUpdatedAt ?? record.updatedAt) !== base?.contentUpdatedAt) take(target, base?.data, record);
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
        if (again && missed) sync();
        again = false;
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
