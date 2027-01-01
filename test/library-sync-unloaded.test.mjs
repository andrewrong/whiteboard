import { test } from 'node:test';
import assert from 'node:assert/strict';
import { item, setup } from './library-sync.mjs';

const a = item('a');
const b = item('b');
const mine = item('mine');
const down = new Error('injected: read failed');

test('a change after a failed load reads again, merges by id and saves once', async (t) => {
  // covers: A3
  const { world, sync, settle, edit } = setup(t, { server: [a, b] });
  world.readError = down;
  await sync.refresh();
  world.readError = null;

  const editedB = item('b', 'edited here');
  edit([mine, editedB]);
  assert.deepEqual(world.saves, []);
  await settle();
  await settle();

  assert.deepEqual(world.editor, [mine, editedB, a]);
  assert.deepEqual(world.saves, [[mine, editedB, a]]);
});

test('while reading keeps failing nothing is saved, one notice is shown and each change retries', async (t) => {
  // covers: A3
  const { world, sync, settle, edit } = setup(t, { server: [a] });
  world.readError = down;
  await sync.refresh();
  edit([mine]);
  await settle();
  edit([mine, b]);
  await settle();

  assert.equal(world.reads, 3);
  assert.equal(world.notices.length, 1);
  assert.deepEqual(world.saves, []);

  world.readError = null;
  edit([mine, b]);
  await settle();
  assert.deepEqual(world.saves, [[mine, b, a]]);
});

test('changes made while a read is in flight are merged by that one read', async (t) => {
  // covers: A3
  const { world, sync, settle, edit, holdReads } = setup(t, { server: [a] });
  const release = holdReads();
  const loading = sync.refresh();
  edit([mine]);
  await settle();
  edit([mine, b]);
  release();
  await loading;
  await settle();

  assert.equal(world.reads, 1);
  assert.deepEqual(world.saves, [[mine, b, a]]);
});

test('the first load without changes applies the server list and saves nothing', async (t) => {
  // covers: A3
  const { world, sync, settle } = setup(t, { server: [a, b] });
  await sync.refresh();
  await settle();
  assert.deepEqual(world.editor, [a, b]);
  assert.deepEqual(world.saves, []);
});

test('a complete list from an import is merged, not put in place of the editor list', async (t) => {
  // covers: A3
  const { world, sync, settle, edit } = setup(t);
  world.readError = down;
  await sync.refresh();
  edit([mine]);
  // The server has the list it answered with, and can be read again.
  world.readError = null;
  world.server = [a, b];
  await sync.replace([a, b]);
  await settle();

  assert.deepEqual(world.editor, [mine, a, b]);
  assert.deepEqual(world.saves, [[mine, a, b]]);
});

test('after unmount an unloaded sync neither applies nor saves', async (t) => {
  // covers: A3
  const { world, sync, settle, edit, holdReads } = setup(t, { server: [a] });
  const release = holdReads();
  const loading = sync.refresh();
  edit([mine]);
  sync.dispose();
  release();
  await loading;
  await sync.replace([b]);
  await settle();

  assert.deepEqual(world.editor, [mine]);
  assert.deepEqual(world.saves, []);
});
