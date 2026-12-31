// Backups of saves that reached the server, although the page never heard of it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backupOf, setupReplay } from './backup-replay.mjs';

const KEY = 'wb_offline_backup_b1:tab-a';
const save = { session: 's1', seq: 2 };
const numbered = (payload) => ({ ...backupOf(payload, 40), baseContentUpdatedAt: 40, save });

// The board as the server has it: the save arrived, and the board was changed again elsewhere.
function setupDelivered(highestSeq) {
  const replay = setupReplay();
  Object.assign(replay.world.boards.get('b1'), {
    contentUpdatedAt: 100,
    recentSaves: [{ session: 's1', seq: highestSeq }],
  });
  return replay;
}

test('a backup whose save arrived is cleared without a copy, though the board changed since', async () => {
  // covers: A3
  for (const highestSeq of [2, 3]) {
    const { world, put, open } = setupDelivered(highestSeq);
    put(KEY, numbered({ data: { n: 1 }, pageCount: 2, itemCount: 3 }));
    assert.deepEqual((await open()).data, { n: 0 });
    assert.equal(world.storage.getItem(KEY), null);
    assert.deepEqual(world.puts, []);
    assert.deepEqual(world.duplicates, []);
  }
});

test('a title left beside delivered content follows the title rule', async () => {
  // covers: A3
  const stale = setupDelivered(2);
  stale.put(KEY, numbered({ data: { n: 1 }, title: 'Mine' }));
  await stale.open();
  assert.equal(stale.world.storage.getItem(KEY), null);
  assert.deepEqual(stale.world.puts, []);
  assert.deepEqual(stale.world.duplicates, []);

  // The board has not changed since the backup's base: the title is still wanted.
  const fresh = setupDelivered(2);
  fresh.put(KEY, { ...numbered({ data: { n: 1 }, title: 'Mine' }), baseUpdatedAt: 100 });
  await fresh.open();
  assert.deepEqual(fresh.world.puts, [{ id: 'b1', payload: { title: 'Mine' } }]);
  assert.deepEqual(fresh.world.boards.get('b1').data, { n: 0 });
  assert.equal(fresh.world.storage.getItem(KEY), null);
});

test('a backup of a save that did not arrive is not taken for delivered', async () => {
  const { world, put, open } = setupDelivered(1);
  put(KEY, numbered({ data: { n: 1 } }));
  await open();
  assert.deepEqual(world.boards.get('copy1').data, { n: 1 });
});

test('content saved from a backup keeps its number', async () => {
  // covers: A3
  const { world, put, open } = setupDelivered(1);
  put(KEY, { ...numbered({ data: { n: 1 } }), baseUpdatedAt: 100, baseContentUpdatedAt: 100 });
  await open();
  assert.deepEqual(world.puts, [{ id: 'b1', payload: { data: { n: 1 }, save } }]);
});
