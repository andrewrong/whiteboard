// A backup that could not be replayed when the board was opened, and what the page does next.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeStorage, key, setup } from './board-save.mjs';

const leftover = JSON.stringify({ savedAt: 500, baseUpdatedAt: 40, copyId: 'copy1', payload: { data: { n: 1 } } });

// The values of every backup of board b1.
const backups = (storage) => [...storage.map].filter(([name]) => name.startsWith('wb_offline_backup_b1')).map(([, value]) => value);

async function failSave(world, saves, change) {
  saves.board('b1').change(change);
  void saves.board('b1').flush();
  await world.sends.at(-1).fail();
}

test('a failed save does not write over a backup left by an earlier load of the tab', async () => {
  // covers: A2
  const storage = fakeStorage();
  storage.setItem(key('b1'), leftover);
  const { world, saves, backup } = setup({ storage });
  saves.board('b1').basedOn({ updatedAt: 100 });
  await failSave(world, saves, { data: { n: 2 } });

  assert.ok(backups(storage).includes(leftover));
  assert.deepEqual(backup('b1'), { savedAt: 1000, baseUpdatedAt: 100, baseContentUpdatedAt: 100, payload: { data: { n: 2 } }, save: world.sends[0].save });
});

test('content backed up after this page’s own save of older content is based on that save', async () => {
  // covers: A1
  const { world, saves, backup } = setup();
  const board = saves.board('b1');
  board.basedOn({ updatedAt: 100 });
  board.change({ data: { n: 1 } });
  void board.flush();
  board.change({ data: { n: 2 } });
  world.beaconAccepts = false;
  saves.pagehide();
  // The page closes before the newer content is confirmed.
  await world.sends[0].ok(200);
  assert.deepEqual(backup('b1').payload, { data: { n: 2 } });
  assert.equal(backup('b1').baseUpdatedAt, 200);
});

test('a backup takes in what a beacon sends, so it is not mistaken for other content later', async () => {
  // covers: A1
  const { world, saves, backup } = setup();
  saves.board('b1').basedOn({ updatedAt: 100 });
  await failSave(world, saves, { data: { n: 1 } });
  saves.board('b1').change({ data: { n: 2 } });
  saves.pagehide();
  assert.equal(world.beacons.length, 1);
  assert.deepEqual(backup('b1').payload, { data: { n: 2 } });
});

test('a title that fails to save does not move the version older content is based on', async () => {
  // covers: A2
  const { world, saves, backup } = setup();
  const board = saves.board('b1');
  board.basedOn({ updatedAt: 100 });
  await failSave(world, saves, { data: { n: 1 } });
  // The content leaves by beacon, and stays in the backup.
  saves.pagehide();
  board.basedOn({ updatedAt: 300 });
  await failSave(world, saves, { title: 'Plan' });
  assert.equal(backup('b1').baseUpdatedAt, 100);
});
