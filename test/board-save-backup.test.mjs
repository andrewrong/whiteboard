import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeStorage, key, settle, setup } from './board-save.mjs';

const NOTICE = '改动太大，无法在本机备份，请等保存完成再关闭';

// Lets a save of `change` fail, which leaves a backup.
async function failSave(world, saves, change, boardId = 'b1') {
  saves.board(boardId).change(change);
  void saves.board(boardId).flush();
  await world.sends.at(-1).fail();
}

test('a confirmed save clears the backup it covers, and no other tab’s', async () => {
  // covers: A3
  const storage = fakeStorage();
  const a = setup({ tabId: 'tab-a', storage });
  const b = setup({ tabId: 'tab-b', storage });
  await failSave(a.world, a.saves, { data: { n: 1 } });
  await failSave(b.world, b.saves, { data: { n: 2 } });

  void a.saves.board('b1').flush();
  await a.world.sends[1].ok();
  assert.equal(storage.getItem(key('b1', 'tab-a')), null);
  assert.deepEqual(b.backup('b1').payload, { data: { n: 2 } });
});

test('saving only the title or the grid leaves the backed up content alone', async () => {
  const storage = fakeStorage();
  // Left by this tab before a reload.
  const left = JSON.stringify({ savedAt: 500, baseUpdatedAt: 400, payload: { data: { n: 1 } } });
  storage.setItem(key('b1'), left);
  const { world, saves, backup } = setup({ storage });

  saves.board('b1').change({ gridEnabled: false });
  void saves.board('b1').flush();
  await world.sends[0].ok();
  assert.equal(storage.getItem(key('b1')), left);

  await failSave(world, saves, { title: 'Plan' });
  // It is set aside as it was, and the title has a backup of its own.
  assert.equal(storage.getItem(`${key('b1')}:1000`), left);
  assert.deepEqual(backup('b1').payload, { title: 'Plan' });

  void saves.board('b1').flush();
  await world.sends[2].ok();
  assert.equal(backup('b1'), null);
  assert.equal(storage.getItem(`${key('b1')}:1000`), left);
});

test('an older request does not clear newer content from the backup', async () => {
  // covers: A3
  const { world, saves, backup } = setup();
  const board = saves.board('b1');
  board.change({ data: { n: 1 } });
  void board.flush();
  board.change({ data: { n: 2 } });
  world.beaconAccepts = false;
  saves.pagehide();
  await world.sends[0].ok();
  assert.deepEqual(backup('b1').payload, { data: { n: 2 } });
  await world.sends[1].ok();
  assert.equal(backup('b1'), null);
});

test('a failed backup write keeps the old backup and notifies once while visible', async () => {
  // covers: A3
  const { world, saves, backup } = setup();
  await failSave(world, saves, { data: { n: 1 } });
  world.storage.full = true;
  world.visible = false;
  await failSave(world, saves, { data: { n: 2 } });
  assert.deepEqual(world.notices, []);
  world.visible = true;
  await failSave(world, saves, { data: { n: 3 } });
  await failSave(world, saves, { data: { n: 4 } });
  assert.deepEqual(world.notices, [NOTICE]);
  assert.deepEqual(backup('b1').payload, { data: { n: 1 } });
});

// A server record with older content than the backups.
const record = async () => ({ id: 'b1', updatedAt: 100, data: { n: 0 }, title: 'Board' });

test('reopening a board shows changes the server has not confirmed', async () => {
  // covers: A1
  const { world, saves } = setup();
  saves.board('b1').change({ data: { n: 5 } });
  const opened = saves.open('b1', record);
  await settle();
  await world.sends[0].fail();
  // Sent once more after the read.
  await world.sends[1].fail();
  assert.deepEqual((await opened).data, { n: 5 });
});

test('a deleted board is neither saved nor backed up again', async () => {
  const { world, saves, tick } = setup();
  saves.board('b1').change({ data: { n: 1 } });
  void saves.board('b1').flush();
  saves.board('b1').change({ data: { n: 2 } });
  saves.discard('b1');
  await world.sends[0].fail();
  await tick();
  assert.equal(world.sends.length, 1);
  assert.equal(world.storage.map.size, 0);
});
