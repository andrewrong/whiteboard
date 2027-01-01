// Two browser windows with the editor's library: the real librarySync and api modules against
// the real server. Only the editor is a fake. Connections are in memory, so that this also
// runs in sandboxes that forbid listening.
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { connect, injector } from './inject.mjs';
import { fakeStorage } from './board-save.mjs';
import { fetchExcalidrawLibrary, saveExcalidrawLibrary } from '../src/api.ts';
import { createLibrarySync } from '../src/librarySync.ts';

const dataDir = await mkdtemp(path.join(os.tmpdir(), 'wb-library-windows-'));
process.env.DATA_DIR = dataDir;
// The server logs every request.
console.log = () => {};
const { app, server } = await import('../server/index.mjs');
const send = injector(app);
const sockets = [];
after(async () => {
  for (const socket of sockets) socket.terminate();
  await rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
});

const libraryFile = path.join(dataDir, 'excalidraw-library.json');
const item = (id) => ({ id, status: 'published', created: 1, elements: [{ id: `${id}-el`, type: 'rectangle' }] });
const writeStored = (...ids) =>
  writeFile(libraryFile, JSON.stringify({ type: 'excalidrawlib', version: 2, libraryItems: ids.map(item) }));
const idsOf = (items) => items.map((entry) => entry.id).sort();
const storedIds = async () => idsOf(JSON.parse(await readFile(libraryFile, 'utf8')).libraryItems);

// api.ts asks for relative addresses, as in the browser. `beforeSave` runs ahead of every save.
const world = { saves: 0, beforeSave: null };
globalThis.fetch = async (url, { method = 'GET', headers = {}, body } = {}) => {
  if (method === 'PUT') {
    world.saves += 1;
    await world.beforeSave?.();
  }
  const answer = await send(method, url, { headers, body });
  return new Response(answer.body, { status: answer.status, headers: answer.headers });
};

beforeEach(async () => {
  world.saves = 0;
  world.beforeSave = null;
  await writeStored('kept');
});

const turn = () => new Promise((resolve) => setImmediate(resolve));

async function until(condition, what) {
  for (let i = 0; i < 5000; i++) {
    if (await condition()) return;
    await turn();
  }
  throw new Error(`Timed out waiting for ${what}`);
}

async function openWindow(tabId) {
  const window = { editor: [], notices: [], storage: fakeStorage() };
  window.sync = createLibrarySync({
    fetchItems: fetchExcalidrawLibrary,
    saveItems: saveExcalidrawLibrary,
    applyItems: async (update) => {
      window.editor = update(window.editor);
      window.sync.onChange(window.editor);
    },
    notify: (message) => window.notices.push(message),
    backup: { storage: window.storage, tabId },
  });
  window.edit = (items) => {
    window.editor = items;
    window.sync.onChange(items);
  };
  const socket = new WebSocket('ws://localhost/ws', { createConnection: () => connect(server) });
  sockets.push(socket);
  await once(socket, 'open');
  socket.on('message', (raw) => {
    if (JSON.parse(raw).type === 'library-updated') void window.sync.refresh();
  });
  await window.sync.refresh();
  return window;
}

test('items added in two windows at the same time are kept by the server and both windows', async () => {
  // covers: A2
  const first = await openWindow('tab-first');
  const second = await openWindow('tab-second');
  first.edit([item('mine'), ...first.editor]);
  second.edit([item('theirs'), ...second.editor]);

  await Promise.all([first.sync.flush(), second.sync.flush()]);

  const all = ['kept', 'mine', 'theirs'];
  assert.deepEqual(await storedIds(), all);
  await until(() => [first, second].every((window) => idsOf(window.editor).join() === all.join()), 'both windows');
  assert.equal(first.storage.length + second.storage.length, 0);
  assert.deepEqual([...first.notices, ...second.notices], []);
});

test('an item deleted elsewhere stays deleted when a stale save is repeated', async () => {
  // covers: A2
  await writeStored('kept', 'gone');
  const window = await openWindow('tab-delete');
  await writeStored('kept', 'theirs');
  window.edit([item('mine'), ...window.editor]);

  await window.sync.flush();

  assert.deepEqual(await storedIds(), ['kept', 'mine', 'theirs']);
});

test('a save that keeps conflicting is repeated at once three times, then after 2 and 5 seconds', async (t) => {
  // covers: A2
  const window = await openWindow('tab-busy');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let others = 0;
  // Another window gets its save in ahead of every one of this window's.
  world.beforeSave = () => writeStored('kept', `other-${(others += 1)}`);
  window.edit([item('mine'), ...window.editor]);

  await assert.rejects(window.sync.flush());
  assert.equal(world.saves, 4);
  assert.equal(window.storage.length, 1);

  for (const [seconds, saves] of [
    [2, 5],
    [5, 6],
  ]) {
    t.mock.timers.tick(seconds * 1000 - 1);
    await turn();
    assert.equal(world.saves, saves - 1);
    t.mock.timers.tick(1);
    await until(() => world.saves === saves, `save ${saves}`);
    // Lets the refusal arrive, which sets the next timer.
    for (let i = 0; i < 100; i++) await turn();
    assert.equal(world.saves, saves);
  }

  world.beforeSave = null;
  t.mock.timers.tick(15_000);
  await until(() => window.storage.length === 0, 'the save');
  assert.deepEqual(await storedIds(), ['kept', 'mine', `other-${others}`]);
});

test('after an import answered without a version the list is read again before saving', async () => {
  const window = await openWindow('tab-import');
  await writeStored('kept', 'imported');
  await window.sync.replace([item('kept'), item('imported')]);
  window.edit([item('mine'), ...window.editor]);

  await window.sync.flush();

  assert.deepEqual(await storedIds(), ['imported', 'kept', 'mine']);
  assert.equal(world.saves, 1);
});
