import { test } from 'node:test';
import assert from 'node:assert/strict';
import { item, setup } from './library-sync.mjs';

const a = item('a');
const mine = item('mine');
const down = new Error('injected: read failed');

async function failingWithUnsaved(t) {
  const context = setup(t, { server: [a] });
  context.world.readError = down;
  await context.sync.refresh();
  context.edit([mine]);
  await context.pass(400); // the change itself reads once
  return context;
}

test('reading is retried after 2, 5, 15, 30 and then every 30 seconds', async (t) => {
  // covers: A1
  const { world, pass } = await failingWithUnsaved(t);
  for (const seconds of [2, 5, 15, 30, 30, 30]) {
    const before = world.reads;
    await pass(seconds * 1000 - 1);
    assert.equal(world.reads, before, `no read before ${seconds}s`);
    await pass(1);
    assert.equal(world.reads, before + 1, `a read at ${seconds}s`);
  }
  assert.equal(world.notices.length, 1);
  assert.deepEqual(world.saves, []);
});

test('when reading recovers the merged list is saved without a user action, then retrying stops', async (t) => {
  // covers: A1
  const { world, pass } = await failingWithUnsaved(t);
  world.readError = null;
  await pass(2000);
  assert.deepEqual(world.saves, [[mine, a]]);
  assert.deepEqual(world.editor, [mine, a]);

  const reads = world.reads;
  await pass(600_000);
  assert.equal(world.reads, reads);
  assert.equal(world.saves.length, 1);
});

test('unmounting stops the retries', async (t) => {
  // covers: A1
  const { world, sync, pass } = await failingWithUnsaved(t);
  sync.dispose();
  const reads = world.reads;
  world.readError = null;
  await pass(600_000);
  assert.equal(world.reads, reads);
  assert.deepEqual(world.saves, []);
});

test('a failed load without unsaved changes is not retried', async (t) => {
  const { world, sync, pass } = setup(t, { server: [a] });
  world.readError = down;
  await sync.refresh();
  await pass(600_000);
  assert.equal(world.reads, 1);
});
