// A fake board server and storage for backup replay.
import { replayBackups } from '../src/backupReplay.ts';
import { fakeStorage } from './board-save.mjs';

const httpError = (status) => Object.assign(new Error(`HTTP ${status}`), { status });

export function setupReplay() {
  const world = {
    storage: fakeStorage(),
    boards: new Map([['b1', { id: 'b1', title: 'Plan', updatedAt: 100, data: { n: 0 }, gridEnabled: true }]]),
    puts: [],
    duplicates: [],
    saved: [],
    notices: [],
    // Return true to make that request fail.
    failPut: () => false,
    failDuplicate: () => false,
  };
  let clock = 1000;
  const deps = {
    storage: world.storage,
    async save(id, payload) {
      world.puts.push({ id, payload });
      if (world.failPut(id)) throw httpError(500);
      const board = world.boards.get(id);
      if (!board) throw httpError(404);
      clock += 1;
      world.boards.set(id, { ...board, ...payload, updatedAt: clock });
      const { data: _data, ...meta } = world.boards.get(id);
      return meta;
    },
    async duplicate(id) {
      if (world.failDuplicate()) throw httpError(500);
      const source = world.boards.get(id);
      if (!source) throw httpError(404);
      clock += 1;
      const copyId = `copy${world.duplicates.length + 1}`;
      world.duplicates.push(copyId);
      world.boards.set(copyId, { ...source, id: copyId, title: `${source.title} (Copy)`, updatedAt: clock });
      const { data: _data, ...meta } = world.boards.get(copyId);
      return meta;
    },
    onSaved: (meta) => world.saved.push(meta),
    notify: (message) => world.notices.push(message),
  };
  const put = (key, value) => world.storage.setItem(key, typeof value === 'string' ? value : JSON.stringify(value));
  const open = () => replayBackups({ ...world.boards.get('b1') }, deps);
  return { world, deps, put, open };
}

export const backupOf = (payload, baseUpdatedAt = 100, savedAt = 500) => ({ savedAt, baseUpdatedAt, payload });
