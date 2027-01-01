// Opening a board that has been deleted, with backups of it left on this device.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeStorage, key, settle, setup } from './board-save.mjs';

const excalidraw = (n) => ({ elements: [{ id: `e${n}` }] });
const tldraw = { store: {}, schema: {} };

function withBackups(backups) {
  const storage = fakeStorage();
  for (const [tab, backup] of Object.entries(backups)) storage.setItem(key('b1', tab), JSON.stringify(backup));
  const context = setup({ storage });
  const created = [];
  const create = async (type, title) => {
    created.push({ type, title });
    return { id: `new${created.length}`, type, title };
  };
  const stored = (tab) => JSON.parse(storage.getItem(key('b1', tab)) ?? 'null');
  return { ...context, created, create, stored };
}

test('the newest backup with content goes to a new board, and the others stay', async () => {
  // covers: A4
  const older = { savedAt: 100, type: 'excalidraw', title: 'Old', payload: { data: excalidraw(1) } };
  const newer = { savedAt: 200, type: 'excalidraw', title: 'Plan', payload: { data: excalidraw(2), itemCount: 1 } };
  const titleOnly = { savedAt: 300, type: 'excalidraw', payload: { title: 'Renamed' } };
  const { world, saves, created, create, stored } = withBackups({ a: older, b: newer, c: titleOnly });

  const leftover = saves.leftover('b1');
  assert.equal(leftover.title, 'Plan');
  void saves.saveLeftover(leftover, create);
  await settle();
  assert.deepEqual(created, [{ type: 'excalidraw', title: 'Plan' }]);
  assert.equal(world.sends[0].boardId, 'new1');
  assert.deepEqual(world.sends[0].payload, { data: excalidraw(2), itemCount: 1, title: 'Plan' });
  assert.ok(stored('b'), 'the backup stays until the server confirms');
  await world.sends[0].ok();

  assert.equal(stored('b'), null);
  assert.deepEqual(stored('a'), older);
  assert.deepEqual(stored('c'), titleOnly);
  assert.equal(saves.leftover('b1').title, 'Old');
});

test('a failed write keeps the backup, and a later page writes the board already made', async () => {
  // covers: A4
  const { world, saves, created, create, stored } = withBackups({
    a: { savedAt: 100, type: 'excalidraw', payload: { data: excalidraw(1) } },
  });
  void saves.saveLeftover(saves.leftover('b1'), create).catch(() => {});
  await settle();
  await world.sends[0].fail();
  assert.deepEqual(stored('a').payload, { data: excalidraw(1) });

  const later = setup({ storage: world.storage });
  void later.saves.saveLeftover(later.saves.leftover('b1'), create);
  await settle();
  assert.equal(created.length, 1);
  assert.equal(later.world.sends[0].boardId, 'new1');
  await later.world.sends[0].ok();
  assert.equal(world.storage.map.size, 0);
});

test('without a type, the content tells it; a backup that tells neither is not offered', () => {
  // covers: A4
  const typeOf = (data) => withBackups({ a: { savedAt: 1, payload: { data } } }).saves.leftover('b1')?.type;
  assert.equal(typeOf(excalidraw(1)), 'excalidraw');
  assert.equal(typeOf(tldraw), 'tldraw');
  assert.equal(typeOf({ n: 1 }), undefined);
});

test('a backup of the title alone is not offered', () => {
  // covers: A4
  const { saves } = withBackups({ a: { savedAt: 1, type: 'tldraw', payload: { title: 'Plan' } } });
  assert.equal(saves.leftover('b1'), null);
});

test('changes this page could not save before it found the board deleted are offered', async () => {
  // covers: A4
  const context = setup();
  const { world, saves } = context;
  saves.board('b1').basedOn({ updatedAt: 100, type: 'tldraw', title: 'Plan', data: tldraw });
  saves.board('b1').change({ data: tldraw });
  const opened = saves.open('b1', async () => {
    throw Object.assign(new Error('Board not found'), { status: 404 });
  });
  const rejected = assert.rejects(opened, { status: 404 });
  await settle();
  await world.sends[0].fail();
  await rejected;
  saves.board('b1').deleted();
  assert.equal(saves.leftover('b1').type, 'tldraw');
  assert.equal(saves.leftover('b1').title, 'Plan');
});

test('a retry from the same screen clears the backup once the server has it', async () => {
  // covers: A4
  const { world, saves, created, create } = withBackups({
    a: { savedAt: 100, type: 'excalidraw', payload: { data: excalidraw(1) } },
  });
  const leftover = saves.leftover('b1');
  void saves.saveLeftover(leftover, create).catch(() => {});
  await settle();
  await world.sends[0].fail();
  void saves.saveLeftover(leftover, create);
  await settle();
  await world.sends[1].ok();
  assert.equal(created.length, 1);
  assert.equal(world.storage.map.size, 0);
});
