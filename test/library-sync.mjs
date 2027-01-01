// A librarySync wired to a fake server and a fake editor. Like Excalidraw, the editor
// reports every change to its library, including the ones the sync applies: at once, or
// with `echo: 'later'` only after the apply has finished.
import { createLibrarySync } from '../src/librarySync.ts';

export const item = (id, label = id) => ({ id, label });

export function setup(t, { server = [], echo = 'during', storage, tabId = 'tab-a', sharedClock = false } = {}) {
  // A second editor of the same test runs on the clock of the first.
  if (!sharedClock) t.mock.timers.enable({ apis: ['setTimeout'] });
  const world = { server, editor: [], saves: [], notices: [], reads: 0, readError: null, saveError: null, hold: null };
  const sync = createLibrarySync({
    fetchItems: async () => {
      world.reads += 1;
      await world.hold;
      if (world.readError) throw world.readError;
      return { items: world.server, version: 'v1' };
    },
    saveItems: async (items) => {
      await world.holdSave;
      if (world.saveError) throw world.saveError;
      world.saves.push(items);
      world.server = items;
      // The server has the list; only its answer is still on the way.
      await world.holdResponse;
      return 'v1';
    },
    applyItems: async (update) => {
      world.editor = update(world.editor);
      const reported = world.editor;
      if (echo === 'during') sync.onChange(reported);
      else setImmediate(() => sync.onChange(reported));
    },
    notify: (message) => world.notices.push(message),
    ...(storage && { backup: { storage, tabId } }),
  });
  // Lets pending promises finish, then fires the debounced save and lets that finish.
  const settle = async () => {
    await new Promise(setImmediate);
    t.mock.timers.tick(1000);
    await new Promise(setImmediate);
  };
  const edit = (items) => {
    world.editor = items;
    sync.onChange(items);
  };
  // Keeps every read waiting until the returned function is called.
  const holdReads = () => {
    let release;
    world.hold = new Promise((resolve) => (release = resolve));
    return () => {
      world.hold = null;
      release();
    };
  };
  // Lets pending promises finish, moves the clock on, then lets what that started finish.
  const pass = async (ms) => {
    await new Promise(setImmediate);
    t.mock.timers.tick(ms);
    await new Promise(setImmediate);
  };
  return { world, sync, settle, edit, holdReads, pass };
}
