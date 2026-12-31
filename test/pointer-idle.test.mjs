// Waiting for the stroke under way to end.
import { test } from 'node:test';
import assert from 'node:assert/strict';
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
