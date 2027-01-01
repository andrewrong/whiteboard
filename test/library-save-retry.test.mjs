import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeStorage } from './board-save.mjs';
import { item, setup } from './library-sync.mjs';

const a = item('a');
const mine = item('mine');
const more = item('more');
const theirs = item('theirs');
const down = new Error('injected: save failed');

async function failedSave(t) {
  const context = setup(t, { server: [a] });
  await context.sync.refresh();
  await context.settle();
  context.world.saveError = down;
  context.edit([mine, a]);
  await context.pass(400);
  return context;
}

test('a failed save is retried after reading the list again, keeping what was added elsewhere', async (t) => {
  // covers: A1
  const { world, pass } = await failedSave(t);
  world.server = [a, theirs];
  world.saveError = null;
  await pass(2000);

  assert.deepEqual(world.saves, [[mine, a, theirs]]);
  assert.deepEqual(world.editor, [mine, a, theirs]);
});

test('saving is retried after 2, 5, 15, 30 and then every 30 seconds until it succeeds', async (t) => {
  // covers: A1
  const { world, pass } = await failedSave(t);
  for (const seconds of [2, 5, 15, 30, 30, 30]) {
    const before = world.reads;
    await pass(seconds * 1000 - 1);
    assert.equal(world.reads, before, `no try before ${seconds}s`);
    await pass(1);
    assert.equal(world.reads, before + 1, `a try at ${seconds}s`);
  }
  assert.deepEqual(world.notices, ['Could not save the library']);

  world.saveError = null;
  await pass(30_000);
  assert.deepEqual(world.saves, [[mine, a]]);
  const reads = world.reads;
  await pass(600_000);
  assert.equal(world.reads, reads);
});

test('a change after a failed save reads the list before sending', async (t) => {
  // covers: A1
  const { world, edit, pass } = await failedSave(t);
  world.server = [a, theirs];
  world.saveError = null;
  edit([more, mine, a]);
  await pass(400);

  assert.deepEqual(world.saves, [[more, mine, a, theirs]]);
});

test('retrying goes on after the editor is closed', async (t) => {
  // covers: A1
  const { world, sync, pass } = await failedSave(t);
  sync.dispose();
  world.server = [a, theirs];
  world.saveError = null;
  await pass(2000);

  assert.deepEqual(world.saves, [[mine, a, theirs]]);
});

test('a closed editor whose changes could not be backed up goes on retrying', async (t) => {
  const storage = fakeStorage();
  storage.full = true;
  const first = setup(t, { server: [a], storage });
  await first.sync.refresh();
  await first.settle();
  first.world.saveError = down;
  first.edit([mine, a]);
  await first.pass(400);
  first.sync.dispose();
  setup(t, { server: [a], storage, sharedClock: true }).sync.dispose();

  first.world.saveError = null;
  await first.pass(2000);

  assert.deepEqual(first.world.server, [mine, a]);
});
