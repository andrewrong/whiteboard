import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeStorage } from './board-save.mjs';
import { item, setup } from './library-sync.mjs';

const a = item('a');
const b = item('b');
const mine = item('mine');
const KEY = 'wb_library_backup:tab-a';
const stored = (storage) => JSON.parse(storage.getItem(KEY));

async function loaded(t, server) {
  const storage = fakeStorage();
  const context = setup(t, { server, storage });
  await context.sync.refresh();
  await context.settle();
  return { ...context, storage };
}

test('only what changed is backed up, before the save delay', async (t) => {
  // covers: A2
  const { world, edit, storage } = await loaded(t, [a, b]);
  const edited = item('a', 'edited here');
  edit([mine, edited]);

  assert.deepEqual(stored(storage), { changed: [mine, edited], deleted: ['b'] });
  assert.deepEqual(world.saves, []);
});

test('a change is backed up while the library has never been loaded', async (t) => {
  // covers: A2
  const storage = fakeStorage();
  const { world, sync, edit } = setup(t, { server: [a], storage });
  world.readError = new Error('injected: read failed');
  await sync.refresh();
  edit([mine]);

  assert.deepEqual(stored(storage), { changed: [mine], deleted: [] });
});

test('deleting an item while it is being saved is backed up', async (t) => {
  // covers: A2
  const { world, edit, pass, storage } = await loaded(t, [a]);
  world.holdSave = new Promise(() => {});
  edit([mine, a]);
  await pass(400); // the save is under way
  edit([a]);

  assert.deepEqual(stored(storage), { changed: [], deleted: ['mine'] });
});

test('full storage is reported once and saving goes on', async (t) => {
  // covers: A2
  const { world, edit, settle, storage } = await loaded(t, [a]);
  storage.full = true;
  edit([mine, a]);
  edit([b, mine, a]);
  await settle();

  assert.deepEqual(world.notices, ['素材没有备份，请不要关闭页面']);
  assert.deepEqual(world.saves, [[b, mine, a]]);
});
