// The page's events, wired to the saves, and which page replays backups.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boardReplay, connectBoardPage } from '../src/boardPageEvents.ts';
import { backupOf, setupReplay } from './backup-replay.mjs';
import { key, setup } from './board-save.mjs';

function fakePage() {
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  const window = new EventTarget();
  const context = setup();
  const disconnect = connectBoardPage({ window, document, saves: context.saves });
  const show = (state) => {
    context.world.visible = state === 'visible';
    document.visibilityState = state;
    document.dispatchEvent(new Event('visibilitychange'));
  };
  const emit = (type, extra) => window.dispatchEvent(Object.assign(new Event(type), extra));
  const change = () => context.saves.board('b1').change({ data: { n: 1 } });
  return { ...context, show, emit, change, disconnect };
}

test('hiding the page backs up and sends; showing it again sends what failed', async () => {
  // covers: A6
  const { world, show, change, backup } = fakePage();
  change();
  show('hidden');
  assert.equal(world.sends.length, 1);
  assert.deepEqual(world.sends[0].backupAtSend.payload, { data: { n: 1 } });
  await world.sends[0].fail();
  assert.deepEqual(backup('b1').payload, { data: { n: 1 } });
  show('visible');
  assert.equal(world.sends.length, 2);
});

test('closing the page sends a beacon, and only a restored page saves again', () => {
  // covers: A6
  const { world, emit, change } = fakePage();
  change();
  emit('pagehide');
  assert.equal(world.beacons.length, 1);
  emit('pageshow', { persisted: false });
  assert.equal(world.sends.length, 0);
  emit('pageshow', { persisted: true });
  assert.equal(world.sends.length, 1);
});

test('the network coming back sends what is unsaved', () => {
  // covers: A6
  const { world, emit, change } = fakePage();
  change();
  emit('online');
  assert.equal(world.sends.length, 1);
});

test('the tab’s name is kept in session storage only while the page is closed', () => {
  // covers: A6
  const stored = new Map();
  globalThis.window = {
    sessionStorage: {
      getItem: (name) => stored.get(name) ?? null,
      setItem: (name, value) => stored.set(name, value),
      removeItem: (name) => stored.delete(name),
    },
  };
  try {
    const { emit } = fakePage();
    emit('pagehide');
    assert.equal(stored.size, 1);
    emit('pageshow', { persisted: true });
    assert.equal(stored.size, 0);
  } finally {
    delete globalThis.window;
  }
});

test('a disconnected page no longer reacts', () => {
  // covers: A6
  const { world, show, emit, change, disconnect } = fakePage();
  disconnect();
  change();
  show('hidden');
  emit('pagehide');
  emit('online');
  emit('pageshow', { persisted: true });
  assert.equal(world.sends.length, 0);
  assert.equal(world.beacons.length, 0);
});

test('a TV replays no backups; other pages do', async () => {
  // covers: A6
  const { world, deps, put } = setupReplay();
  put(key('b1'), backupOf({ data: { n: 1 } }));
  assert.equal(boardReplay(true, deps), undefined);
  await boardReplay(false, deps)({ ...world.boards.get('b1') });
  assert.deepEqual(world.boards.get('b1').data, { n: 1 });
});
