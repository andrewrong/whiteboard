// Another tab rewrites a backup while it is being replayed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { replayBackups } from '../src/backupReplay.ts';
import { backupOf, setupReplay } from './backup-replay.mjs';

const KEY = 'wb_offline_backup_b1:tab-a';
const rewritten = JSON.stringify(backupOf({ data: { n: 9 } }, 100, 900));

// Replays, with `rewrite` run just after the named request has been answered.
async function replayWhile(replay, request) {
  const { world, deps } = replay;
  const send = deps[request];
  deps[request] = async (...args) => {
    const result = await send(...args);
    world.storage.setItem(KEY, rewritten);
    return result;
  };
  await replayBackups({ ...world.boards.get('b1') }, deps);
}

test('a backup rewritten while it is saved to the board is kept', async () => {
  // covers: A5
  const replay = setupReplay();
  replay.put(KEY, backupOf({ data: { n: 1 } }));
  await replayWhile(replay, 'save');
  assert.deepEqual(replay.world.boards.get('b1').data, { n: 1 });
  assert.equal(replay.world.storage.getItem(KEY), rewritten);
});

test('a backup rewritten while its copy is made or written is kept', async () => {
  // covers: A5
  for (const request of ['duplicate', 'save']) {
    const replay = setupReplay();
    replay.put(KEY, backupOf({ data: { n: 1 } }, 40));
    await replayWhile(replay, request);
    assert.deepEqual(replay.world.boards.get('copy1').data, { n: 1 });
    assert.equal(replay.world.storage.getItem(KEY), rewritten);
  }
});

test('a backup rewritten while another is replayed waits for the next time', async () => {
  // covers: A5
  const replay = setupReplay();
  // The older one, with the server's content, would be cleared without a request.
  replay.put(KEY, backupOf({ data: { n: 0 } }, 100, 100));
  replay.put('wb_offline_backup_b1:tab-b', backupOf({ data: { n: 2 } }, 100, 200));
  await replayWhile(replay, 'save');
  assert.equal(replay.world.storage.getItem(KEY), rewritten);
  assert.deepEqual(replay.world.duplicates, []);
});
