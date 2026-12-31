import { test } from 'node:test';
import assert from 'node:assert/strict';
import { item, setup } from './library-sync.mjs';

const a = item('a');
const b = item('b');
const mine = item('mine');

async function loadedSetup(t, server) {
  const context = setup(t, { server });
  await context.sync.refresh();
  await context.settle();
  return context;
}

test('a user change is saved as the whole list without reading again', async (t) => {
  const { world, settle, edit } = await loadedSetup(t, [a, b]);
  edit([mine, a]);
  await settle();
  assert.deepEqual(world.saves, [[mine, a]]);
  assert.equal(world.reads, 1);
});

test('clearing the library is saved', async (t) => {
  const { world, settle, edit } = await loadedSetup(t, [a, b]);
  edit([]);
  await settle();
  assert.deepEqual(world.saves, [[]]);
});

test('applying a server list, again or from an import, saves nothing', async (t) => {
  // covers: A4
  const { world, sync, settle } = await loadedSetup(t, [a]);
  world.server = [a, b];
  await sync.refresh();
  await settle();
  assert.deepEqual(world.editor, [a, b]);

  await sync.replace([b]);
  await settle();
  assert.deepEqual(world.editor, [b]);
  assert.deepEqual(world.saves, []);
});

test('a failed read keeps the editor list and stops saving it directly', async (t) => {
  // covers: A4
  const { world, sync, settle, edit } = await loadedSetup(t, [a]);
  world.readError = new Error('injected: read failed');
  await sync.refresh();
  assert.deepEqual(world.editor, [a]);
  assert.equal(world.notices.length, 1);

  edit([mine, a]);
  await settle();
  assert.deepEqual(world.saves, []);
});

test('a save waiting when the read fails is judged when it is due', async (t) => {
  // covers: A4
  const { world, sync, settle, edit } = await loadedSetup(t, [a]);
  edit([mine, a]);
  world.readError = new Error('injected: read failed');
  await sync.refresh();
  await settle();
  assert.deepEqual(world.saves, []);

  world.readError = null;
  world.server = [a, b];
  await sync.refresh();
  await settle();
  assert.deepEqual(world.saves, [[mine, a, b]]);
});

test('a list that changes during a read is read once more', async (t) => {
  const { world, sync, holdReads } = await loadedSetup(t, [a]);
  const release = holdReads();
  const first = sync.refresh();
  const second = sync.refresh();
  release();
  await Promise.all([first, second]);
  assert.equal(world.reads, 3);
});
