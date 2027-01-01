// A live message from another window never takes away what this window has not saved.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBoard, el, openWindow, quiet, until } from './two-windows.mjs';
import { applyDiff } from '../src/liveApply.ts';

const versions = (window) =>
  window.canvas.elements.map((e) => `${e.id}@${e.version}${e.isDeleted ? ' deleted' : ''}`).sort();
const gone = (id, version) => ({ ...el(id, version), isDeleted: true });

async function open(...elements) {
  const id = await createBoard(...elements);
  return openWindow(id, 'tab-1');
}

test('between a reconnect and its merge, live messages are not applied', async () => {
  // covers: A3
  const window = await open(el('a'));
  const stroke = Promise.withResolvers();
  window.canvas.idle = stroke.promise;
  window.disconnect();
  window.draw(el('mine'));
  window.connect();
  window.hear([el('a', 5)]);
  assert.deepEqual(versions(window), ['a@1', 'mine@1']);

  stroke.resolve();
  await until(() => window.page.reads === 1 && window.page.puts === 1, 'the merge and its save');
  await quiet();
  window.hear([el('a', 5)]);
  assert.deepEqual(versions(window), ['a@5', 'mine@1']);
});

test('what is unsaved, the stroke being drawn included, stays as this window has it', async () => {
  // covers: A3
  const window = await open(el('a'), el('b'), el('c'));
  window.draw(el('a', 2), el('stroke'));
  window.erase('c');

  window.hear([el('a', 9), gone('b', 2), el('c', 9), el('theirs')]);
  assert.deepEqual(versions(window), ['a@2', 'b@2 deleted', 'c@2 deleted', 'stroke@1', 'theirs@1']);
});

test('once saved, an element takes newer versions again, and nothing goes for being left out', async () => {
  // covers: A3
  const window = await open(el('a'), el('b'));
  window.draw(el('a', 2));
  await window.flush();

  window.hear([el('a', 3)]);
  assert.deepEqual(versions(window), ['a@3', 'b@1']);
  // An older version is ignored; of two equal ones the lower nonce counts.
  window.hear([el('a', 2), { ...el('b'), versionNonce: 3 }]);
  assert.deepEqual(versions(window), ['a@3', 'b@1']);
  assert.equal(window.canvas.elements.find((e) => e.id === 'b').versionNonce, 3);
  window.hear([{ ...el('b'), versionNonce: 9 }]);
  assert.equal(window.canvas.elements.find((e) => e.id === 'b').versionNonce, 3);
});

test('a change made while a save is under way stays protected', async () => {
  // covers: A3
  const window = await open(el('a'));
  window.draw(el('a', 2));
  const saved = window.flush();
  window.draw(el('a', 3));
  await saved;

  window.hear([el('a', 9)]);
  assert.deepEqual(versions(window), ['a@3']);
});

test('tldraw: a live diff leaves unsaved records alone', async () => {
  // covers: A3
  const record = (id) => ({ id, typeName: 'shape' });
  const diff = applyDiff([record('shape:mine'), record('shape:theirs')], ['shape:drawn', 'shape:old'], new Set(['shape:mine', 'shape:drawn']));
  assert.deepEqual(diff, { toPut: [record('shape:theirs')], toRemove: ['shape:old'] });
});
