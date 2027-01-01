import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeStorage } from './board-save.mjs';
import { item, setup } from './library-sync.mjs';

const a = item('a');
const gone = item('gone');
const mine = item('mine');
const down = new Error('injected: save failed');

test('a retry does not bring back an item deleted elsewhere', async (t) => {
  // covers: A5
  const { world, sync, settle, edit, pass } = setup(t, { server: [a, gone], storage: fakeStorage() });
  await sync.refresh();
  await settle();
  world.saveError = down;
  edit([mine, a, gone]);
  await pass(400);

  world.saveError = null;
  world.server = [a];
  await pass(2000);

  assert.deepEqual(world.server, [mine, a]);
  assert.deepEqual(world.editor, [mine, a]);
});

test('replaying a backup does not bring back an item deleted elsewhere', async (t) => {
  // covers: A5
  const storage = fakeStorage();
  const first = setup(t, { server: [a, gone], storage });
  await first.sync.refresh();
  await first.settle();
  first.world.saveError = down;
  first.edit([mine, a, gone]);
  first.sync.dispose(); // the page is closed before the change is saved
  t.mock.timers.reset();

  const { world, sync, settle } = setup(t, { server: [a], storage });
  await sync.refresh();
  await settle();

  assert.deepEqual(world.server, [mine, a]);
  assert.deepEqual(world.editor, [mine, a]);
});

test('a closed editor stops retrying once a new one has its backup', async (t) => {
  // covers: A5
  const storage = fakeStorage();
  const first = setup(t, { server: [a], storage });
  await first.sync.refresh();
  await first.settle();
  first.world.saveError = down;
  first.edit([mine, a]);
  await first.pass(400);
  first.sync.dispose();

  const second = setup(t, { server: [a], storage, sharedClock: true });
  await second.sync.refresh();
  await second.settle();
  second.edit([a]); // the new item is deleted again
  await second.settle();

  first.world.server = second.world.server;
  first.world.saveError = null;
  const reads = first.world.reads;
  await second.pass(600_000);

  assert.equal(first.world.reads, reads);
  assert.deepEqual(first.world.server, [a]);
});
