// Backups of boards of which only the title or the grid changed on the server since.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backupOf, setupReplay } from './backup-replay.mjs';

const KEY = 'wb_offline_backup_b1:tab-a';

// The content is as the backup knew it (40); the record was written again at 100.
function setupRenamed() {
  const replay = setupReplay();
  Object.assign(replay.world.boards.get('b1'), { title: 'Renamed', gridEnabled: true, contentUpdatedAt: 40 });
  return replay;
}
const based = (payload, baseUpdatedAt = 40, baseContentUpdatedAt = 40) => ({
  ...backupOf(payload, baseUpdatedAt),
  baseContentUpdatedAt,
});

test('content goes to the board it came from, which keeps its newer title and grid', async () => {
  // covers: A4
  const { world, put, open } = setupRenamed();
  put(KEY, based({ data: { n: 1 }, pageCount: 2, itemCount: 3, title: 'Mine', gridEnabled: false }));
  const shown = await open();
  assert.deepEqual(world.puts, [{ id: 'b1', payload: { data: { n: 1 }, pageCount: 2, itemCount: 3 } }]);
  assert.deepEqual(world.duplicates, []);
  assert.deepEqual(shown.data, { n: 1 });
  assert.equal(shown.title, 'Renamed');
  assert.equal(shown.gridEnabled, true);
  assert.equal(world.storage.getItem(KEY), null);
});

test('a backup of a board written since sends its title and grid too only when it was not', async () => {
  // covers: A4
  const { world, put, open } = setupRenamed();
  put(KEY, based({ data: { n: 1 }, title: 'Mine' }, 100));
  assert.equal((await open()).title, 'Mine');
  assert.deepEqual(world.puts, [{ id: 'b1', payload: { data: { n: 1 }, title: 'Mine' } }]);
});

test('content changed on the server since goes to a copy, though the record’s time matches', async () => {
  // covers: A4
  const { world, put, open } = setupRenamed();
  put(KEY, based({ data: { n: 1 } }, 100, 30));
  await open();
  assert.deepEqual(world.boards.get('b1').data, { n: 0 });
  assert.deepEqual(world.boards.get('copy1').data, { n: 1 });
});

test('without a content time on either side, the record’s time decides', async () => {
  const noRecordTime = setupReplay();
  noRecordTime.put(KEY, based({ data: { n: 1 } }, 100, 30));
  await noRecordTime.open();
  assert.deepEqual(noRecordTime.world.boards.get('b1').data, { n: 1 });

  const noBackupTime = setupRenamed();
  noBackupTime.put(KEY, backupOf({ data: { n: 1 } }, 40));
  await noBackupTime.open();
  assert.deepEqual(noBackupTime.world.boards.get('copy1').data, { n: 1 });
});
