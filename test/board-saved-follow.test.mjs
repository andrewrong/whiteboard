// A window follows what another one saves, without the two saving back and forth.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBoard, createTldrawBoard, drawing, el, ids, openWindow, quiet, shape, stored, until } from './two-windows.mjs';

async function pair() {
  const id = await createBoard(el('a'));
  return { id, first: await openWindow(id, 'tab-1'), second: await openWindow(id, 'tab-2') };
}

// Runs whatever both windows have waiting until neither has anything left.
async function settle(...windows) {
  for (let round = 0; round < 5; round++) {
    await quiet();
    for (const window of windows) window.tick();
  }
  await quiet();
}

test('the other window gets the merged result of a reconnect, and keeps it', async () => {
  // covers: A2
  const { id, first, second } = await pair();
  first.disconnect();
  first.draw(el('first'));
  first.connect();
  await until(() => second.shown().includes('first'), 'the other window to show it');
  await settle(first, second);
  assert.equal(second.page.puts, 0);

  second.draw(el('second'));
  second.tick();
  await until(() => first.shown().includes('second'), 'the first window to show the later change');
  await settle(first, second);
  assert.deepEqual(ids((await stored(id)).data), ['a', 'first', 'second']);
  assert.equal(first.page.puts, 1);
  assert.equal(second.page.puts, 1);
});

test('what the other window saved is merged with changes still waiting, once the stroke has ended', async () => {
  // covers: A2
  const { id, first, second } = await pair();
  const stroke = Promise.withResolvers();
  second.canvas.idle = stroke.promise;
  second.draw(el('second'));
  first.draw(el('first'));
  await first.flush();
  await quiet();
  assert.deepEqual(second.shown(), ['a', 'second']);

  stroke.resolve();
  await until(() => second.shown().includes('first'), 'the merge after the stroke');
  await settle(first, second);
  assert.deepEqual(ids((await stored(id)).data), ['a', 'first', 'second']);
  assert.deepEqual(first.shown(), ['a', 'first', 'second']);
});

test('several saves announced together are read once', async () => {
  // covers: A2
  const { first, second } = await pair();
  const stroke = Promise.withResolvers();
  second.canvas.idle = stroke.promise;
  for (const name of ['one', 'two', 'three']) {
    first.draw(el(name));
    await first.flush();
  }
  await quiet();
  stroke.resolve();
  await until(() => second.shown().includes('three'), 'the last save');
  await settle(first, second);
  assert.ok(second.page.reads <= 2, `read ${second.page.reads} times`);
});

test('a TV only shows what was saved', async () => {
  // covers: A2
  const { id, first } = await pair();
  const tv = await openWindow(id, 'tv', { isTv: true });
  first.draw(el('first'));
  await first.flush();
  await until(() => tv.shown().includes('first'), 'the TV to show it');
  await quiet();
  assert.equal(tv.page.puts, 0);
  assert.equal(tv.page.timers.size, 0);
});

test('tldraw: a change kept over a deletion that was saved first stays in every window', async () => {
  // covers: A2
  const id = await createTldrawBoard(shape('shape:x'));
  const first = await openWindow(id, 'tab-1');
  const second = await openWindow(id, 'tab-2');
  second.disconnect();
  second.put(shape('shape:x', 5));
  first.remove('shape:x');
  await first.flush();
  second.connect();
  await until(() => first.record('shape:x'), 'the first window to show the other’s change');
  await settle(first, second);
  assert.equal((await stored(id)).data.store['shape:x']?.x, 5);
  assert.equal(first.record('shape:x')?.x, 5);
  assert.equal(second.record('shape:x')?.x, 5);
});

test('a change the editor has not reported yet survives what the other window saved', async () => {
  // covers: A7
  const id = await createTldrawBoard();
  const first = await openWindow(id, 'tab-1');
  const second = await openWindow(id, 'tab-2');
  second.putUnreported(shape('shape:pasted'));
  first.put(shape('shape:theirs'));
  await first.flush();
  await until(() => second.record('shape:theirs'), 'the other window’s shape');
  assert.ok(second.record('shape:pasted'));
  await settle(first, second);
  assert.deepEqual(Object.keys((await stored(id)).data.store).sort(), ['page:1', 'shape:pasted', 'shape:theirs']);
});

test('a change the editor has not reported yet survives the merge of a refused save', async () => {
  const id = await createTldrawBoard();
  const first = await openWindow(id, 'tab-1');
  const second = await openWindow(id, 'tab-2', { notified: false });
  first.put(shape('shape:theirs'));
  await first.flush();
  second.put(shape('shape:mine'));
  second.putUnreported(shape('shape:pasted'));
  await second.flush();
  await settle(second);
  assert.ok(second.record('shape:pasted'));
  assert.deepEqual(Object.keys((await stored(id)).data.store).sort(), [
    'page:1',
    'shape:mine',
    'shape:pasted',
    'shape:theirs',
  ]);
});

test('a save announced before the editor offers its content is read when it does', async () => {
  // covers: A2
  const id = await createBoard(el('a'));
  const first = await openWindow(id, 'tab-1');
  const late = await openWindow(id, 'tab-2', { registered: false });
  first.draw(el('first'));
  await first.flush();
  await quiet();
  late.register();
  await until(() => late.shown().includes('first'), 'the window to show it');
  await settle(first, late);
  assert.equal(late.page.puts, 0);
});
