import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeStorage } from './board-save.mjs';
import { item, setup } from './library-sync.mjs';

const a = item('a');
const b = item('b');
const mine = item('mine');
const down = new Error('injected: read failed');

function leftBehind(changes, tab = 'closed-tab') {
  const storage = fakeStorage();
  storage.setItem(`wb_library_backup:${tab}`, JSON.stringify(changes));
  return storage;
}

test('a load puts the backed up changes on the server list and saves it', async (t) => {
  // covers: A3
  const edited = item('a', 'edited here');
  const storage = leftBehind({ changed: [mine, edited], deleted: ['b'] });
  const { world, sync, settle } = setup(t, { server: [a, b], storage });
  await sync.refresh();
  await settle();

  assert.deepEqual(world.server, [mine, edited]);
  assert.deepEqual(world.editor, [mine, edited]);
});

test('a failed first load is retried for a backup although nothing changed here', async (t) => {
  // covers: A3
  const storage = leftBehind({ changed: [mine], deleted: [] }, 'tab-a');
  const { world, sync, pass } = setup(t, { server: [a], storage });
  world.readError = down;
  await sync.refresh();
  world.readError = null;
  await pass(2000);

  assert.deepEqual(world.server, [mine, a]);
});

test('a change made before the load keeps what the backup already had', async (t) => {
  // covers: A3
  const storage = leftBehind({ changed: [mine], deleted: [] }, 'tab-a');
  const { world, sync, edit } = setup(t, { server: [a], storage });
  world.readError = down;
  await sync.refresh();
  edit([b]);

  assert.deepEqual(JSON.parse(storage.getItem('wb_library_backup:tab-a')), { changed: [b, mine], deleted: [] });
});

test('a backup that cannot be understood is left alone and the library still loads', async (t) => {
  const storage = fakeStorage();
  storage.setItem('wb_library_backup:closed-tab', '{"changed":[null]');
  const { world, sync, settle } = setup(t, { server: [a], storage });
  await sync.refresh();
  await settle();

  assert.deepEqual(world.editor, [a]);
  assert.equal(storage.getItem('wb_library_backup:closed-tab'), '{"changed":[null]');
});
