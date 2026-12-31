import { test } from 'node:test';
import assert from 'node:assert/strict';
import { replayBackups } from '../src/backupReplay.ts';
import { fakeStorage, key, settle, setup } from './board-save.mjs';
import { backupOf, setupReplay } from './backup-replay.mjs';

const record = async () => ({ id: 'b1', updatedAt: 100, data: { n: 0 }, title: 'Plan' });

test('opening a board shows the replayed record, and overlapping opens make one copy', async () => {
  // covers: A2
  const { world, deps, put } = setupReplay();
  put(key('b1', 'closed'), backupOf({ data: { n: 1 } }, 40));
  const { saves } = setup({ storage: world.storage });
  const read = async () => ({ ...world.boards.get('b1') });
  const replay = (rec) => replayBackups(rec, deps);
  const shown = await Promise.all([saves.open('b1', read, replay), saves.open('b1', read, replay)]);
  assert.deepEqual(shown.map((rec) => rec.data), [{ n: 0 }, { n: 0 }]);
  assert.deepEqual(world.duplicates, ['copy1']);
});

test('opening without replay, as on a TV, leaves the backups alone', async () => {
  const storage = fakeStorage();
  const stored = JSON.stringify(backupOf({ data: { n: 1 } }));
  storage.setItem(key('b1', 'closed'), stored);
  const { world, saves } = setup({ storage });
  const opened = saves.open('b1', record);
  await settle();
  assert.deepEqual(world.sends, []);
  assert.deepEqual((await opened).data, { n: 0 });
  assert.equal(storage.getItem(key('b1', 'closed')), stored);
});

test('a replay that fails still shows the server’s board', async () => {
  const { saves } = setup();
  const shown = await saves.open('b1', record, async () => {
    throw new Error('injected: replay failed');
  });
  assert.deepEqual(shown.data, { n: 0 });
});

test('changes this page has not saved are shown, and no backup is replayed over them', async () => {
  const { world, saves } = setup();
  saves.board('b1').change({ data: { n: 5 } });
  let replays = 0;
  const opened = saves.open('b1', record, async (rec) => {
    replays += 1;
    return rec;
  });
  await settle();
  await world.sends[0].fail();
  // Sent once more after the read.
  await world.sends[1].fail();
  assert.deepEqual((await opened).data, { n: 5 });
  assert.equal(replays, 0);
});
