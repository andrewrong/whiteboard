// Three-way merge of a board's content: the common base, this window's and the server's.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeBoard } from '../src/boardMerge.ts';

const el = (id, version = 1) => ({ id, version, versionNonce: version * 7 });
const drawing = (elements, { files = {}, background = '#FFFFFF' } = {}) => ({
  elements,
  files,
  appState: { viewBackgroundColor: background },
});
const summary = (data) => data.elements.map((e) => `${e.id}@${e.version}`).sort();

test('both sides’ new and changed elements are kept, and deletions of untouched ones', () => {
  // covers: A2
  const base = drawing([el('kept'), el('mine'), el('theirs'), el('goneMine'), el('goneTheirs')]);
  const local = drawing([el('kept'), el('mine', 2), el('theirs'), el('goneTheirs'), el('newMine')]);
  const server = drawing([el('kept'), el('mine'), el('theirs', 2), el('goneMine'), el('newTheirs')]);
  assert.deepEqual(summary(mergeBoard('excalidraw', base, local, server)), [
    'kept@1',
    'mine@2',
    'newMine@1',
    'newTheirs@1',
    'theirs@2',
  ]);
});

test('this window wins when both changed; a changed element survives the other side’s delete', () => {
  // covers: A2
  const base = drawing([el('both'), el('a'), el('b')]);
  const local = drawing([el('both', 3), el('a', 2), { ...el('b'), isDeleted: true }]);
  const server = drawing([el('both', 2), el('b', 2)]);
  assert.deepEqual(summary(mergeBoard('excalidraw', base, local, server)), ['a@2', 'b@2', 'both@3']);
});

test('files of both sides and the changed background are kept', () => {
  // covers: A2
  const image = (id) => ({ ...el(`img-${id}`), fileId: id });
  const file = (id) => ({ id, dataURL: `data:image/png;base64,${id}` });
  const base = drawing([]);
  const local = drawing([image('f1')], { files: { f1: file('f1') } });
  const server = drawing([image('f2')], { files: { f2: file('f2') }, background: '#000000' });
  const merged = mergeBoard('excalidraw', base, local, server);
  assert.deepEqual(Object.keys(merged.files).sort(), ['f1', 'f2']);
  assert.equal(merged.appState.viewBackgroundColor, '#000000');
});

test('without a base, everything of both sides is kept', () => {
  // covers: A2
  const merged = mergeBoard('excalidraw', null, drawing([el('a')]), drawing([el('b')]));
  assert.deepEqual(summary(merged), ['a@1', 'b@1']);
});

const schema = { schemaVersion: 2, sequences: { shape: 1 } };
const page = { id: 'page:1', typeName: 'page', name: 'One' };
const shape = (id, parentId = 'page:1', props = {}) => ({ id, typeName: 'shape', parentId, props });
const binding = (id, fromId, toId) => ({ id, typeName: 'binding', fromId, toId });
const store = (records, theSchema = schema) => ({
  store: Object.fromEntries(records.map((record) => [record.id, record])),
  schema: theSchema,
});
const ids = (data) => Object.keys(data.store).sort();

test('tldraw records are merged, and a missing parent is brought back', () => {
  // covers: A2
  const group = shape('shape:group');
  const base = store([page, group]);
  const local = store([page, group, shape('shape:child', 'shape:group')]);
  const server = store([page, shape('shape:other')]);
  const merged = mergeBoard('tldraw', base, local, server);
  assert.deepEqual(ids(merged), ['page:1', 'shape:child', 'shape:group', 'shape:other']);
  assert.deepEqual(merged.schema, schema);
});

test('tldraw: a deleted page comes back for a shape added to it; dangling bindings are dropped', () => {
  // covers: A2
  const second = { id: 'page:2', typeName: 'page', name: 'Two' };
  const arrow = shape('shape:arrow');
  const box = shape('shape:box');
  const base = store([page, second, arrow, box]);
  const local = store([page, second, arrow, box, binding('binding:1', 'shape:arrow', 'shape:box'), shape('shape:new', 'page:2')]);
  const server = store([page, arrow]);
  const merged = mergeBoard('tldraw', base, local, server);
  assert.deepEqual(ids(merged), ['page:1', 'page:2', 'shape:arrow', 'shape:new']);
});

test('tldraw: a shape whose parent is nowhere is dropped with its children', () => {
  // covers: A2
  const local = store([page, shape('shape:orphan', 'shape:lost'), shape('shape:grandchild', 'shape:orphan')]);
  const merged = mergeBoard('tldraw', store([page]), local, store([page]));
  assert.deepEqual(ids(merged), ['page:1']);
});

test('another schema or unreadable content is not merged: this window’s is kept', () => {
  // covers: A2
  const local = store([page, shape('shape:a')]);
  const newer = store([page, shape('shape:b')], { schemaVersion: 2, sequences: { shape: 2 } });
  assert.equal(mergeBoard('tldraw', null, local, newer), local);
  assert.equal(mergeBoard('tldraw', null, local, { store: 'x' }), local);
  const mine = drawing([el('a')]);
  assert.equal(mergeBoard('excalidraw', null, mine, { elements: [null] }), mine);
});

test('tldraw: parents that end up inside each other are not merged', () => {
  // covers: A2
  const base = store([page, shape('shape:a'), shape('shape:b')]);
  const local = store([page, shape('shape:a', 'shape:b'), shape('shape:b')]);
  const server = store([page, shape('shape:a'), shape('shape:b', 'shape:a')]);
  assert.equal(mergeBoard('tldraw', base, local, server), local);
});
