import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backupOf, setupReplay } from './backup-replay.mjs';

const KEY = 'wb_offline_backup_b1:tab-a';
const COPY_TITLE = 'Plan（未保存的修改）';

test('a backup of a board changed since is saved as a copy, leaving the board alone', async () => {
  // covers: A2
  const { world, put, open } = setupReplay();
  put(KEY, backupOf({ data: { n: 1 }, title: 'Mine' }, 40));
  const shown = await open();
  assert.deepEqual(shown.data, { n: 0 });
  assert.deepEqual(world.boards.get('b1').data, { n: 0 });
  assert.equal(world.boards.get('b1').title, 'Plan');
  assert.deepEqual(world.boards.get('copy1').data, { n: 1 });
  assert.equal(world.boards.get('copy1').title, COPY_TITLE);
  assert.equal(world.storage.getItem(KEY), null);
  assert.deepEqual(world.saved.map((meta) => meta.id), ['copy1']);
  assert.equal(world.notices.length, 1);
});

test('a backup in the old format, without a version, is saved as a copy', async () => {
  // covers: A2
  const { world, put, open } = setupReplay();
  put('wb_offline_backup_b1', { savedAt: 9e12, payload: { data: { n: 1 } } });
  await open();
  assert.deepEqual(world.boards.get('b1').data, { n: 0 });
  assert.deepEqual(world.boards.get('copy1').data, { n: 1 });
  assert.equal(world.storage.getItem('wb_offline_backup_b1'), null);
});

test('a retry after a failed save writes the same copy', async () => {
  // covers: A2
  const { world, put, open } = setupReplay();
  put(KEY, backupOf({ data: { n: 1 } }, 40));
  world.failPut = () => true;
  await open();
  assert.deepEqual(JSON.parse(world.storage.getItem(KEY)).payload, { data: { n: 1 } });
  assert.deepEqual(world.notices, []);

  world.failPut = () => false;
  await open();
  assert.deepEqual(world.duplicates, ['copy1']);
  assert.deepEqual(world.boards.get('copy1').data, { n: 1 });
  assert.equal(world.storage.getItem(KEY), null);
});

test('a copy that has been deleted is made again', async () => {
  // covers: A2
  const { world, put, open } = setupReplay();
  put(KEY, backupOf({ data: { n: 1 } }, 40));
  world.failPut = () => true;
  await open();
  world.failPut = () => false;
  world.boards.delete('copy1');
  await open();
  assert.deepEqual(world.duplicates, ['copy1', 'copy2']);
  assert.deepEqual(world.boards.get('copy2').data, { n: 1 });
  assert.equal(world.storage.getItem(KEY), null);
});

test('a title or grid of a board changed since is dropped without a copy', async () => {
  // covers: A2
  const { world, put, open } = setupReplay();
  put(KEY, backupOf({ title: 'Mine', gridEnabled: false }, 40));
  await open();
  assert.equal(world.storage.getItem(KEY), null);
  assert.deepEqual(world.puts, []);
  assert.deepEqual(world.duplicates, []);
});

test('of two tabs’ backups the newer goes to the board and the other to a copy', async () => {
  // covers: A2
  const { world, put, open } = setupReplay();
  put('wb_offline_backup_b1:old', backupOf({ data: { n: 1 } }, 100, 200));
  put('wb_offline_backup_b1:new', backupOf({ data: { n: 2 } }, 100, 300));
  await open();
  assert.deepEqual(world.boards.get('b1').data, { n: 2 });
  assert.deepEqual(world.boards.get('copy1').data, { n: 1 });
});

test('the copy’s title keeps its ending within the server’s 80 characters', async () => {
  // covers: A2
  const { world, put, open } = setupReplay();
  world.boards.get('b1').title = 'x'.repeat(80);
  put(KEY, backupOf({ data: { n: 1 } }, 40));
  await open();
  assert.equal(world.boards.get('copy1').title, `${'x'.repeat(72)}（未保存的修改）`);
});
