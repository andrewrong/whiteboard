import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backupOf, setupReplay } from './backup-replay.mjs';

const KEY = 'wb_offline_backup_b1:tab-a';

test('a backup with the server’s content is cleared without a request', async () => {
  // covers: A1
  const { world, put, open } = setupReplay();
  put(KEY, backupOf({ data: { n: 0 }, gridEnabled: true }, 40));
  assert.deepEqual((await open()).data, { n: 0 });
  assert.equal(world.storage.getItem(KEY), null);
  assert.deepEqual(world.puts, []);
  assert.deepEqual(world.duplicates, []);
});

test('a backup based on the server’s version is saved to the board and then cleared', async () => {
  // covers: A1
  const { world, put, open } = setupReplay();
  put(KEY, backupOf({ data: { n: 1 }, title: 'New plan' }));
  const shown = await open();
  assert.deepEqual(world.boards.get('b1').data, { n: 1 });
  assert.deepEqual(shown.data, { n: 1 });
  assert.equal(shown.title, 'New plan');
  assert.equal(shown.updatedAt, 1001);
  assert.equal(world.storage.getItem(KEY), null);
  assert.equal(world.saved.length, 1);
});

test('a backup stays until the server has confirmed it', async () => {
  // covers: A1
  const { world, put, open } = setupReplay();
  put(KEY, backupOf({ data: { n: 1 } }));
  world.failPut = () => true;
  assert.deepEqual((await open()).data, { n: 0 });
  assert.deepEqual(JSON.parse(world.storage.getItem(KEY)).payload, { data: { n: 1 } });
});

test('a backup that cannot be read is kept and does not stop the others', async () => {
  // covers: A1
  const { world, put, open } = setupReplay();
  const damaged = ['{', '[1]', '{"savedAt":1,"payload":"x"}', '{"savedAt":1,"payload":{"data":[1]}}'];
  damaged.forEach((raw, index) => put(`wb_offline_backup_b1:bad${index}`, raw));
  put(KEY, backupOf({ data: { n: 1 } }));
  assert.deepEqual((await open()).data, { n: 1 });
  assert.deepEqual(
    damaged.map((_, index) => world.storage.getItem(`wb_offline_backup_b1:bad${index}`)),
    damaged
  );
});
