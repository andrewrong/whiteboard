// What happens to the open board when the socket is back: a real boardSave, a fake editor
// and a fake server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createReconnectSync } from '../src/reconnectSync.ts';
import { settle, setup } from './board-save.mjs';

const el = (id, version = 1) => ({ id, version, versionNonce: version });
const drawing = (...elements) => ({ elements, files: {}, appState: { viewBackgroundColor: '#FFFFFF' } });
const ids = (data) => data.elements.map((e) => e.id).sort();
const snapshot = (data) => ({ data, pageCount: 1, itemCount: data.elements.length });

async function open({ isTv = false } = {}) {
  const server = { record: { id: 'b1', updatedAt: 10, contentUpdatedAt: 10, data: drawing(el('a')) }, reads: 0, error: null };
  const editor = { data: server.record.data, applied: [], idle: Promise.resolve() };
  const content = {
    read: () => snapshot(editor.data),
    apply: (data) => {
      editor.data = data;
      editor.applied.push(data);
      return snapshot(data);
    },
    normalize: (data) => data,
    whenIdle: () => editor.idle,
  };
  let target = null;
  const sync = createReconnectSync({
    current: () => target,
    read: async () => {
      server.reads += 1;
      if (server.error) throw server.error;
      return structuredClone(server.record);
    },
  });
  const context = setup({ holds: (id) => sync.holds(id) });
  const save = context.saves.board('b1');
  save.basedOn(server.record);
  target = { boardId: 'b1', type: 'excalidraw', isTv, content, save };
  sync.status(false);
  sync.status(true);
  const draw = (...elements) => {
    editor.data = drawing(...elements);
    save.change(snapshot(editor.data));
  };
  const reconnect = async () => {
    sync.status(false);
    sync.status(true);
    await settle();
  };
  const elsewhere = (contentUpdatedAt, ...elements) =>
    Object.assign(server.record, { updatedAt: contentUpdatedAt, contentUpdatedAt, data: drawing(...elements) });
  // The editor closes: no content of the board is shown any more.
  const shown = target;
  const leaveEditor = () => {
    target = null;
  };
  const enterEditor = () => {
    target = shown;
  };
  return { ...context, server, editor, sync, save, draw, reconnect, elsewhere, leaveEditor, enterEditor };
}

test('the first connection reads nothing; a reconnect applies what changed, and saves nothing', async () => {
  // covers: A3
  const { world, server, editor, reconnect, elsewhere, tick } = await open();
  assert.equal(server.reads, 0);
  elsewhere(20, el('a'), el('theirs'));
  await reconnect();
  assert.deepEqual(ids(editor.data), ['a', 'theirs']);
  await tick();
  assert.equal(world.sends.length, 0);
});

test('unchanged content on the server is left alone', async () => {
  // covers: A3
  const { server, editor, reconnect } = await open();
  await reconnect();
  assert.equal(server.reads, 1);
  assert.deepEqual(editor.applied, []);
});

test('unsaved changes are merged with the server’s and saved once', async () => {
  // covers: A3
  const { world, editor, save, draw, reconnect, elsewhere, tick } = await open();
  draw(el('a'), el('mine'));
  elsewhere(20, el('a'), el('theirs'));
  await reconnect();
  assert.deepEqual(ids(editor.data), ['a', 'mine', 'theirs']);
  await tick();
  assert.equal(world.sends.length, 1);
  assert.deepEqual(ids(world.sends[0].payload.data), ['a', 'mine', 'theirs']);
  await world.sends[0].ok(30);
  assert.equal(save.status(), 'saved');
});

test('nothing is sent over the server’s content before it has been read', async () => {
  // covers: A3
  const { world, sync, save, draw, elsewhere, server, tick } = await open();
  sync.status(false);
  server.error = new Error('injected: offline');
  draw(el('a'), el('mine'));
  await tick();
  assert.equal(world.sends.length, 0);
  assert.equal(save.status(), 'error');
  save.pagehide();
  assert.equal(world.beacons.length, 0);

  elsewhere(20, el('a'), el('theirs'));
  server.error = null;
  sync.online();
  await settle();
  assert.equal(world.sends.length, 1);
  assert.deepEqual(ids(world.sends[0].payload.data), ['a', 'mine', 'theirs']);
});

test('a failed read is tried again at the next reconnect', async () => {
  // covers: A3
  const { server, editor, reconnect, elsewhere } = await open();
  elsewhere(20, el('theirs'));
  server.error = new Error('injected: offline');
  await reconnect();
  assert.deepEqual(editor.applied, []);
  server.error = null;
  await reconnect();
  assert.deepEqual(ids(editor.data), ['theirs']);
});

test('the content is applied once the stroke under way has ended, with that stroke', async () => {
  // covers: A3
  const { editor, draw, reconnect, elsewhere } = await open();
  const stroke = Promise.withResolvers();
  editor.idle = stroke.promise;
  elsewhere(20, el('a'), el('theirs'));
  await reconnect();
  assert.deepEqual(editor.applied, []);
  draw(el('a'), el('stroke'));
  stroke.resolve();
  await settle();
  assert.deepEqual(ids(editor.data), ['a', 'stroke', 'theirs']);
});

test('a save confirmed during the read makes it read again', async () => {
  // covers: A3
  const { world, server, editor, save, draw, reconnect, elsewhere } = await open();
  draw(el('a'), el('mine'));
  void save.flush();
  const stroke = Promise.withResolvers();
  editor.idle = stroke.promise;
  await reconnect();
  elsewhere(30, el('a'), el('mine'));
  await world.sends[0].ok(30);
  stroke.resolve();
  await settle();
  assert.equal(server.reads, 2);
  assert.deepEqual(editor.applied, []);
});

test('a TV takes the server’s content and never saves', async () => {
  // covers: A3
  const { world, editor, reconnect, elsewhere, tick } = await open({ isTv: true });
  elsewhere(20, el('theirs'));
  await reconnect();
  assert.deepEqual(ids(editor.data), ['theirs']);
  await tick();
  assert.equal(world.sends.length, 0);
});

test('a board left before it was read again is not sent over the server’s', async () => {
  // covers: A3
  const { world, sync, save, draw, leaveEditor, tick } = await open();
  sync.status(false);
  draw(el('a'), el('mine'));
  leaveEditor();
  void save.flush();
  await tick();
  save.pagehide();
  assert.equal(world.sends.length, 0);
  assert.equal(world.beacons.length, 0);
});

test('shown again, a board left unread is merged with the server’s and then saved', async () => {
  const { world, sync, save, draw, elsewhere, leaveEditor, enterEditor } = await open();
  sync.status(false);
  draw(el('a'), el('mine'));
  leaveEditor();
  await save.flush();
  elsewhere(20, el('a'), el('theirs'));
  enterEditor();
  void save.flush();
  await settle();
  assert.equal(world.sends.length, 1);
  assert.deepEqual(ids(world.sends[0].payload.data), ['a', 'mine', 'theirs']);
});

test('a board shown again is read at once, so that live messages are applied again', async () => {
  // covers: A3
  const { server, editor, sync, leaveEditor, enterEditor, elsewhere } = await open();
  sync.status(false);
  leaveEditor();
  sync.status(true);
  elsewhere(20, el('theirs'));
  enterEditor();
  sync.shown('b1');
  await settle();
  assert.equal(server.reads, 1);
  assert.deepEqual(ids(editor.data), ['theirs']);
  assert.deepEqual(sync.unsaved('b1'), new Set());
});
