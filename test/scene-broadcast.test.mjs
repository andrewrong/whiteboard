// When a scene is sent to other windows, with a fake clock and timers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSceneBroadcast } from '../src/sceneBroadcast.ts';

const element = (id, version = 1) => ({ id, version, versionNonce: version, isDeleted: false });
const scene = (...elements) => ({ elements, files: {}, background: '#FFFFFF' });

function setup(initial = scene()) {
  const world = { time: 1000, scene: initial, sent: [], timers: new Map() };
  let timerId = 0;
  const broadcast = createSceneBroadcast({
    initial,
    read: () => world.scene,
    send: (sent) => world.sent.push(sent),
    now: () => world.time,
    setTimer: (run, ms) => {
      timerId += 1;
      world.timers.set(timerId, { run, at: world.time + ms });
      return timerId;
    },
    clearTimer: (id) => void world.timers.delete(id),
  });
  const advance = (ms) => {
    world.time += ms;
    for (const [id, timer] of world.timers) {
      if (timer.at > world.time) continue;
      world.timers.delete(id);
      timer.run();
    }
  };
  const draw = (...elements) => {
    world.scene = scene(...elements);
    broadcast.changed(world.scene);
  };
  const versions = () => world.sent.map((sent) => sent.elements.map((el) => el.version));
  return { world, broadcast, advance, draw, versions };
}

test('the last change of a quick series is sent once the user stops, at most every 55 ms', () => {
  // covers: A1
  const { advance, draw, versions } = setup();
  draw(element('a', 1));
  advance(10);
  draw(element('a', 2));
  advance(10);
  draw(element('a', 3));
  assert.deepEqual(versions(), [[1]]);
  advance(34);
  assert.deepEqual(versions(), [[1]]);
  advance(1);
  assert.deepEqual(versions(), [[1], [3]]);
});

test('the scene is read when it is sent', () => {
  // covers: A1
  const { world, advance, draw, versions } = setup();
  draw(element('a', 1));
  advance(10);
  draw(element('a', 2));
  world.scene = scene(element('a', 5));
  advance(45);
  assert.deepEqual(versions(), [[1], [5]]);
});

test('a moved cursor or a scroll sends nothing; files and the background do', () => {
  // covers: A1
  const { world, broadcast, advance, versions } = setup(scene(element('a')));
  broadcast.changed(world.scene);
  advance(100);
  assert.deepEqual(versions(), []);
  world.scene = { ...world.scene, files: { f1: { id: 'f1' } }, elements: [{ ...element('a'), fileId: 'f1' }] };
  broadcast.changed(world.scene);
  advance(100);
  world.scene = { ...world.scene, background: '#000000' };
  broadcast.changed(world.scene);
  assert.equal(world.sent.length, 2);
});

test('after a remote scene is applied, nothing older is sent', () => {
  // covers: A1
  const { world, broadcast, advance, draw, versions } = setup();
  draw(element('a', 1));
  advance(10);
  draw(element('a', 2));
  world.scene = scene(element('a', 9));
  broadcast.applied(world.scene);
  advance(100);
  broadcast.changed(world.scene);
  assert.deepEqual(versions(), [[1]]);
});

test('a hidden page sends what is waiting at once', () => {
  // covers: A1
  const { world, broadcast, advance, draw, versions } = setup();
  draw(element('a', 1));
  advance(10);
  draw(element('a', 2));
  broadcast.flush();
  assert.deepEqual(versions(), [[1], [2]]);
  assert.equal(world.timers.size, 0);
});

test('closing sends the scene last reported, not what the closed editor reads', () => {
  // covers: A1
  const { world, broadcast, advance, draw, versions } = setup();
  draw(element('a', 1));
  advance(10);
  draw(element('a', 2));
  // Excalidraw has dropped its scene by the time the editor closes.
  world.scene = scene();
  broadcast.close();
  advance(100);
  assert.deepEqual(versions(), [[1], [2]]);
  assert.equal(world.timers.size, 0);
});
