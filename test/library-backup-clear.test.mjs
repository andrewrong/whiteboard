import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeStorage } from './board-save.mjs';
import { item, setup } from './library-sync.mjs';

const a = item('a');
const mine = item('mine');
const more = item('more');
const down = new Error('injected: save failed');
const OWN = 'wb_library_backup:tab-a';
const CLOSED = 'wb_library_backup:closed-tab';
const OTHER = 'wb_library_backup:open-tab';
const added = (entry) => JSON.stringify({ changed: [entry], deleted: [] });

async function loaded(t, storage = fakeStorage()) {
  const context = setup(t, { server: [a], storage });
  await context.sync.refresh();
  await context.settle();
  return { ...context, storage };
}

test('a confirmed save clears the backup', async (t) => {
  // covers: A4
  const { edit, settle, storage } = await loaded(t);
  edit([mine, a]);
  await settle();

  assert.equal(storage.getItem(OWN), null);
});

test('a failed save keeps the backup until a retry is confirmed', async (t) => {
  // covers: A4
  const { world, edit, pass, storage } = await loaded(t);
  world.saveError = down;
  edit([mine, a]);
  await pass(400);
  assert.equal(storage.getItem(OWN), added(mine));

  world.saveError = null;
  await pass(2000);
  assert.equal(storage.getItem(OWN), null);
});

test('a change made while a save is under way stays backed up', async (t) => {
  // covers: A4
  const { world, edit, pass, storage } = await loaded(t);
  let confirm;
  world.holdResponse = new Promise((resolve) => (confirm = resolve));
  edit([mine, a]);
  await pass(400);
  edit([more, mine, a]);
  world.holdResponse = null;
  confirm();
  await pass(0);

  assert.equal(storage.getItem(OWN), added(more));
  await pass(400);
  assert.equal(storage.getItem(OWN), null);
});

test('replayed backups of other tabs are cleared only once the save is confirmed', async (t) => {
  // covers: A4
  const storage = fakeStorage();
  storage.setItem(CLOSED, added(mine));
  const { world, sync, settle, pass } = setup(t, { server: [a], storage });
  world.saveError = down;
  await sync.refresh();
  await settle();
  assert.equal(storage.getItem(CLOSED), added(mine));

  world.saveError = null;
  await pass(5000);
  assert.deepEqual(world.server, [mine, a]);
  assert.equal(storage.length, 0);
});

test('a backup another tab rewrites during the save is not removed', async (t) => {
  // covers: A4
  const storage = fakeStorage();
  storage.setItem(OTHER, added(mine));
  storage.setItem(CLOSED, added(item('theirs')));
  const { world, sync, pass } = setup(t, { server: [a], storage });
  let confirm;
  world.holdResponse = new Promise((resolve) => (confirm = resolve));
  const loading = sync.refresh();
  await pass(0);
  storage.setItem(OTHER, added(more));
  confirm();
  await loading;

  assert.equal(storage.getItem(OTHER), added(more));
  assert.equal(storage.getItem(CLOSED), null);
});

test('a backup the server already has is cleared without a save', async (t) => {
  // covers: A4
  const storage = fakeStorage();
  storage.setItem(CLOSED, added(a));
  const { world } = await loaded(t, storage);

  assert.deepEqual(world.saves, []);
  assert.equal(storage.length, 0);
});
