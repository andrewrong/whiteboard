// Waiting for the stroke under way to end.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as liveApply from '../src/liveApply.ts';
import { createPointerIdle } from '../src/pointerIdle.ts';
import { settle } from './board-save.mjs';

const pointer = (type, pointerId) => Object.assign(new Event(type), { pointerId });

test('waits until every pointer is up, and what the editor does with that is done', async () => {
  // covers: A3
  const target = new EventTarget();
  const deferred = [];
  const pointers = createPointerIdle(target, (run) => deferred.push(run));
  let idle = 0;
  await pointers.whenIdle();
  target.dispatchEvent(pointer('pointerdown', 1));
  target.dispatchEvent(pointer('pointerdown', 2));
  void pointers.whenIdle().then(() => idle++);
  target.dispatchEvent(pointer('pointerup', 1));
  assert.equal(deferred.length, 0);
  target.dispatchEvent(pointer('pointercancel', 2));
  await settle();
  assert.equal(idle, 0);
  deferred.splice(0).forEach((run) => run());
  await settle();
  assert.equal(idle, 1);
});

// A line drawn by clicks, or a text being typed, goes on while no pointer is down.
test('waits while an element is unfinished, with no pointer down', async () => {
  // covers: A3
  const target = new EventTarget();
  const deferred = [];
  const run = () => deferred.splice(0).forEach((next) => next());
  let appState = { multiElement: { id: 'line' } };
  const pointers = createPointerIdle(target, (next) => deferred.push(next), () => liveApply.elementsInHand(appState).length > 0);
  let idle = 0;
  void pointers.whenIdle().then(() => idle++);
  target.dispatchEvent(pointer('pointerdown', 1));
  target.dispatchEvent(pointer('pointerup', 1));
  run();
  run();
  await settle();
  assert.equal(idle, 0);
  // Finished by a key, so no pointer event tells.
  appState = { multiElement: null };
  run();
  await settle();
  assert.equal(idle, 1);
  assert.equal(deferred.length, 0);
});

test('what is drawn, resized, typed or clicked together is in the user’s hand', () => {
  // covers: A3
  for (const field of ['draggingElement', 'resizingElement', 'editingElement', 'multiElement']) {
    assert.deepEqual(liveApply.elementsInHand({ [field]: { id: field } }), [{ id: field }]);
  }
  assert.deepEqual(liveApply.elementsInHand({ draggingElement: null, multiElement: null }), []);
});
