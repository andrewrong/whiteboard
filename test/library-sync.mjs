// A librarySync wired to a fake server and a fake editor. Like Excalidraw, the editor
// reports every change to its library, including the ones the sync applies.
import { createLibrarySync } from '../src/librarySync.ts';

export const item = (id, label = id) => ({ id, label });

export function setup(t, { server = [] } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const world = { server, editor: [], saves: [], notices: [], reads: 0, readError: null, hold: null };
  const sync = createLibrarySync({
    fetchItems: async () => {
      world.reads += 1;
      await world.hold;
      if (world.readError) throw world.readError;
      return world.server;
    },
    saveItems: async (items) => {
      world.saves.push(items);
      world.server = items;
    },
    applyItems: async (update) => {
      world.editor = update(world.editor);
      sync.onChange(world.editor);
    },
    notify: (message) => world.notices.push(message),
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
  return { world, sync, settle, edit, holdReads };
}
