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
  // covers: A3
  const storage = fakeStorage();
  // Left by this tab before a reload.
  storage.setItem(key('b1'), JSON.stringify({ savedAt: 500, baseUpdatedAt: 400, payload: { data: { n: 1 } } }));
  const { world, saves, backup } = setup({ storage });

  saves.board('b1').change({ gridEnabled: false });
  void saves.board('b1').flush();
  await world.sends[0].ok();
  assert.deepEqual(backup('b1').payload, { data: { n: 1 } });

  await failSave(world, saves, { title: 'Plan' });
  // The old content must not start to look newer than it is.
  assert.deepEqual(backup('b1'), {
    savedAt: 500,
    baseUpdatedAt: 1000,
    baseContentUpdatedAt: 400,
    payload: { data: { n: 1 }, title: 'Plan' },
  });

  void saves.board('b1').flush();
  await world.sends[2].ok();
  assert.deepEqual(backup('b1').payload, { data: { n: 1 } });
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
const stored = (savedAt, payload, baseUpdatedAt = 0) => JSON.stringify({ savedAt, baseUpdatedAt, payload });

test('opening a board sends newer backups, also those of closed tabs', async () => {
  // covers: A3
  const storage = fakeStorage();
  storage.setItem(key('b1', 'closed'), stored(300, { data: { n: 2 } }));
  storage.setItem(key('b1'), stored(200, { data: { n: 1 }, title: 'Plan' }));
  storage.setItem(key('b1', 'stale'), stored(50, { gridEnabled: false }));
  storage.setItem(key('b10'), stored(900, { title: 'Other board' }));
  const { world, saves } = setup({ storage });

  const opened = saves.open('b1', record);
  await settle();
  assert.deepEqual(world.sends.map((s) => s.payload), [{ data: { n: 2 }, title: 'Plan' }]);
  await world.sends[0].ok(400);
  assert.deepEqual(await opened, { id: 'b1', updatedAt: 100, data: { n: 2 }, title: 'Plan' });
  // Only this tab's own backup is cleared.
  assert.equal(storage.getItem(key('b1')), null);
  assert.notEqual(storage.getItem(key('b1', 'closed')), null);
});

test('a backup in the old format is restored and removed once confirmed', async () => {
  const storage = fakeStorage();
  storage.setItem('wb_offline_backup_b1', JSON.stringify({ savedAt: 200, payload: { title: 'Old' } }));
  const { world, saves } = setup({ storage });
  const opened = saves.open('b1', record);
  await settle();
  await world.sends[0].fail();
  assert.equal((await opened).title, 'Old');
  assert.notEqual(storage.getItem('wb_offline_backup_b1'), null);

  void saves.board('b1').flush();
  await world.sends[1].ok();
  const again = saves.open('b1', record);
  await settle();
  await again;
  assert.equal(storage.getItem('wb_offline_backup_b1'), null);
});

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

test('two overlapping opens of a board both show the restored content', async () => {
  // covers: A1
  const storage = fakeStorage();
  storage.setItem(key('b1'), stored(200, { data: { n: 1 } }));
  const { world, saves } = setup({ storage });
  const first = saves.open('b1', record);
  const second = saves.open('b1', record);
  await settle();
  await world.sends[0].ok();
  assert.deepEqual((await first).data, { n: 1 });
  assert.deepEqual((await second).data, { n: 1 });
});

test('newly backed up content is not dated by an older title in the backup', async () => {
  // covers: A3
  const storage = fakeStorage();
  storage.setItem(key('b1'), stored(500, { title: 'Plan' }, 400));
  const { world, saves, backup } = setup({ storage });
  await failSave(world, saves, { data: { n: 1 } });
  assert.equal(backup('b1').savedAt, 1000);
  assert.deepEqual(backup('b1').payload, { title: 'Plan', data: { n: 1 } });
});

test('a backup of content is still restored after only the title was saved', async () => {
  // covers: A3
  for (const tabId of ['tab-a', 'closed']) {
    const storage = fakeStorage();
    storage.setItem(key('b1', tabId), stored(500, { data: { n: 1 } }, 400));
    const { world, saves } = setup({ storage });
    saves.board('b1').change({ title: 'Plan' });
    void saves.board('b1').flush();
    await world.sends[0].ok(1000);

    // The title save moved updatedAt, but not the time of the content.
    const opened = saves.open('b1', async () => ({
      id: 'b1', updatedAt: 1000, contentUpdatedAt: 400, data: { n: 0 }, title: 'Plan',
    }));
    await settle();
    assert.deepEqual(world.sends[1]?.payload, { data: { n: 1 } }, tabId);
    await world.sends[1].ok(1100);
    assert.deepEqual((await opened).data, { n: 1 }, tabId);
  }
});

test('another tab’s backup is not sent again once the server has confirmed it', async () => {
  // covers: A3
  const storage = fakeStorage();
  // Written by a browser whose clock is ahead of the server's.
  storage.setItem(key('b1', 'closed'), stored(5000, { data: { n: 1 } }));
  const first = setup({ storage });
  const opened = first.saves.open('b1', record);
  await settle();
  await first.world.sends[0].ok(400);
  await opened;
  first.saves.board('b1').change({ data: { n: 2 } });
  void first.saves.board('b1').flush();
  await first.world.sends[1].ok(1100);

  // A later page load.
  const { world, saves } = setup({ storage });
  const again = saves.open('b1', async () => ({ id: 'b1', updatedAt: 1100, data: { n: 2 } }));
  await settle();
  assert.deepEqual(world.sends, []);
  assert.deepEqual((await again).data, { n: 2 });
  // It stays the other tab's to clear.
  assert.notEqual(storage.getItem(key('b1', 'closed')), null);
});

test('new content in another tab’s backup is restored after an older one was confirmed', async () => {
  const storage = fakeStorage();
  storage.setItem(key('b1', 'other'), stored(300, { data: { n: 1 } }));
  const first = setup({ storage });
  const opened = first.saves.open('b1', record);
  await settle();
  await first.world.sends[0].ok(400);
  await opened;

  storage.setItem(key('b1', 'other'), stored(600, { data: { n: 3 } }, 400));
  const { world, saves } = setup({ storage });
  const again = saves.open('b1', async () => ({ id: 'b1', updatedAt: 400, data: { n: 1 } }));
  await settle();
  await world.sends[0].ok(700);
  assert.deepEqual((await again).data, { n: 3 });
});
