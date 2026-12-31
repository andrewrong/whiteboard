import { test } from 'node:test';
import assert from 'node:assert/strict';
import { item, setup } from './library-sync.mjs';

const kept = item('kept');
const theirs = item('theirs');
const mine = item('mine');
const gone = item('gone');

async function loaded(t, server, echo) {
  const context = setup(t, { server, echo });
  await context.sync.refresh();
  await context.settle();
  return context;
}

// Another window has saved `list`; this window hears of it before its own save is due.
async function otherWindowSaves({ world, sync, settle }, list) {
  world.server = list;
  await sync.refresh();
  await settle();
  await settle();
}

for (const echo of ['during', 'later']) {
  test(`both windows' new items are kept and saved once (change reported ${echo})`, async (t) => {
    // covers: A3
    const context = await loaded(t, [kept], echo);
    context.edit([mine, kept]);
    await otherWindowSaves(context, [kept, theirs]);

    assert.deepEqual(context.world.editor, [mine, kept, theirs]);
    assert.deepEqual(context.world.saves, [[mine, kept, theirs]]);
  });

  test(`an item deleted here is not brought back (change reported ${echo})`, async (t) => {
    // covers: A3
    const context = await loaded(t, [kept, gone], echo);
    context.edit([kept]);
    await otherWindowSaves(context, [kept, gone, theirs]);

    assert.deepEqual(context.world.editor, [kept, theirs]);
    assert.deepEqual(context.world.saves, [[kept, theirs]]);
  });

  test(`an item deleted elsewhere and untouched here is deleted (change reported ${echo})`, async (t) => {
    // covers: A3
    const context = await loaded(t, [kept, gone], echo);
    context.edit([mine, kept, gone]);
    await otherWindowSaves(context, [kept]);

    assert.deepEqual(context.world.editor, [mine, kept]);
    assert.deepEqual(context.world.saves, [[mine, kept]]);
  });

  test(`applying another window's list is not a change of the user's (change reported ${echo})`, async (t) => {
    const context = await loaded(t, [kept, gone], echo);
    await otherWindowSaves(context, [theirs, kept]);

    assert.deepEqual(context.world.editor, [theirs, kept]);
    assert.deepEqual(context.world.saves, []);
  });

  test(`a change made while a list is being applied is not lost (change reported ${echo})`, async (t) => {
    const context = await loaded(t, [kept], echo);
    const { world, sync, settle, edit } = context;
    world.server = [kept, theirs];
    await sync.refresh();
    edit([mine, ...world.editor]);
    await settle();
    await settle();

    assert.deepEqual(world.server, [mine, kept, theirs]);
  });
}

test('an item changed here stays although it was deleted elsewhere', async (t) => {
  // covers: A3
  const context = await loaded(t, [kept, gone]);
  context.edit([kept, item('gone', 'edited here')]);
  await otherWindowSaves(context, [kept]);

  assert.deepEqual(context.world.editor, [kept, item('gone', 'edited here')]);
  assert.deepEqual(context.world.server, [kept, item('gone', 'edited here')]);
});

test('after a failed read an item deleted elsewhere is not brought back', async (t) => {
  // covers: A3
  const context = await loaded(t, [kept, gone]);
  const { world, sync, edit } = context;
  world.readError = new Error('injected: read failed');
  await sync.refresh();
  edit([mine, kept, gone]);
  world.readError = null;
  await otherWindowSaves(context, [kept, theirs]);

  assert.deepEqual(world.server, [mine, kept, theirs]);
});

test('a list read while a save was under way does not undo that save', async (t) => {
  const context = await loaded(t, [kept]);
  const { world, sync, settle, edit, holdReads } = context;
  const release = holdReads();
  const reading = sync.refresh();
  edit([mine, kept]);
  await settle();
  release();
  await reading;
  await settle();

  assert.deepEqual(world.editor, [mine, kept]);
  assert.deepEqual(world.server, [mine, kept]);
});

test('copies that differ only in what the editor fills in count as unchanged', async (t) => {
  const element = { id: 'el', version: 3, versionNonce: 7 };
  const stored = { id: 'shape', status: 'published', elements: [element] };
  const context = await loaded(t, [stored]);
  const { world, edit, settle } = context;
  world.editor = [{ elements: [{ ...element, opacity: 100 }], status: 'published', id: 'shape' }];
  await otherWindowSaves(context, []);
  edit(world.editor);
  await settle();

  assert.deepEqual(world.editor, []);
  assert.deepEqual(world.saves, []);
});

for (const echo of ['during', 'later']) {
  test(`a change reported only after a list was applied keeps both sides (echo ${echo})`, async (t) => {
    // covers: A3
    const context = await loaded(t, [kept], echo);
    const { world, sync, settle } = context;
    const added = [mine, kept];
    world.editor = added;
    world.server = [kept, theirs];
    await sync.refresh();
    sync.onChange(added);
    await settle();
    await settle();

    assert.deepEqual(world.editor, [mine, kept, theirs]);
    assert.deepEqual(world.server, [mine, kept, theirs]);
  });
}

// This window adds an item while the read of another window's list is still under way.
async function addDuringRead(t, echo) {
  const context = await loaded(t, [kept], echo);
  context.world.server = [kept, theirs];
  const release = context.holdReads();
  const reading = context.sync.refresh();
  context.edit([mine, kept]);
  return { ...context, release, reading };
}

for (const echo of ['during', 'later']) {
  test(`a save that falls due during a read waits for it and keeps both (change reported ${echo})`, async (t) => {
    // covers: A3
    const { world, settle, release, reading } = await addDuringRead(t, echo);
    await settle(); // the change is due
    assert.deepEqual(world.saves, []);
    release();
    await reading;
    await settle();

    assert.deepEqual(world.server, [mine, kept, theirs]);
    assert.deepEqual(world.editor, [mine, kept, theirs]);
  });
}

test('flush during a read waits for it and keeps both', async (t) => {
  // covers: A3
  const { world, sync, release } = await addDuringRead(t);
  const flushing = sync.flush();
  await new Promise(setImmediate);
  assert.deepEqual(world.saves, []);
  release();
  await flushing;

  assert.deepEqual(world.server, [mine, kept, theirs]);
  assert.deepEqual(world.editor, [mine, kept, theirs]);
});

test('when the read a flush waits for fails, flush rejects and the item stays unsaved', async (t) => {
  // covers: A3
  const { world, sync, release, settle } = await addDuringRead(t);
  world.readError = new Error('injected: read failed');
  const rejected = assert.rejects(sync.flush(), /import/);
  await new Promise(setImmediate);
  release();
  await rejected;
  assert.deepEqual(world.server, [kept, theirs]);

  world.readError = null;
  await sync.flush();
  await settle();
  assert.deepEqual(world.server, [mine, kept, theirs]);
});

test('when the read a due save waits for fails, nothing is saved until a retry reads', async (t) => {
  // covers: A3
  const { world, settle, pass, release, reading } = await addDuringRead(t);
  world.readError = new Error('injected: read failed');
  await settle();
  release();
  await reading;
  assert.deepEqual(world.saves, []);

  world.readError = null;
  await pass(2000);
  assert.deepEqual(world.server, [mine, kept, theirs]);
});

test('a change made while a read is saving is saved afterwards', async (t) => {
  // covers: A3
  const context = await loaded(t, [kept]);
  const { world, sync, settle, edit } = context;
  edit([mine, kept]);
  world.server = [kept, theirs];
  let release;
  world.holdSave = new Promise((resolve) => (release = resolve));
  const reading = sync.refresh(); // applies, then waits in its save
  await new Promise(setImmediate);
  edit([item('late'), ...world.editor]);
  await settle();
  release();
  await reading;
  await settle();

  assert.deepEqual(world.server, [item('late'), mine, kept, theirs]);
});

test("an imported list applied during a read does not overwrite another window's newer item", async (t) => {
  // covers: A3
  const context = await loaded(t, [kept]);
  const { world, sync, settle, edit, holdReads } = context;
  const imported = item('imported');
  const answer = [kept, imported];
  world.server = [kept, imported, theirs];
  const release = holdReads();
  const reading = sync.refresh();
  edit([mine, kept]);
  await sync.replace(answer);
  assert.deepEqual(world.saves, []);
  release();
  await reading;
  await settle();

  assert.deepEqual(world.server, [mine, kept, imported, theirs]);
});

test('closing the editor during a read still saves both', async (t) => {
  // covers: A3
  const { world, sync, settle, release, reading } = await addDuringRead(t);
  sync.dispose();
  await settle();
  release();
  await reading;
  await settle();

  assert.deepEqual(world.server, [mine, kept, theirs]);
});

// A second change is due while the first save is unanswered, then another window saves.
async function queueBehindSave(t, echo, fallDue) {
  const context = await loaded(t, [kept], echo);
  const { world, sync, settle, edit } = context;
  let release;
  world.holdResponse = new Promise((resolve) => (release = resolve));
  edit([mine, kept]);
  await settle();
  edit([item('mine2'), ...world.editor]);
  const queued = fallDue(context);
  await new Promise(setImmediate);
  world.server = [...world.server, theirs];
  const reading = sync.refresh();
  return { ...context, release, queued, reading };
}

const both = [item('mine2'), mine, kept, theirs];

for (const echo of ['during', 'later']) {
  for (const [how, fallDue] of [
    ['the timer', ({ settle }) => settle()],
    ['flush', ({ sync }) => sync.flush()],
  ]) {
    test(`a save queued by ${how} behind another lets a due read merge first (echo ${echo})`, async (t) => {
      // covers: A3
      const { world, settle, release, queued, reading } = await queueBehindSave(t, echo, fallDue);
      release();
      await queued;
      await reading;
      await settle();

      assert.deepEqual(world.server, both);
      assert.deepEqual(world.editor, both);
    });
  }
}

test('a queued flush rejects when the read it has to wait for fails', async (t) => {
  // covers: A3
  const { world, release, queued, pass } = await queueBehindSave(t, 'during', ({ sync }) => sync.flush());
  world.readError = new Error('injected: read failed');
  const rejected = assert.rejects(queued, /import/);
  release();
  await rejected;
  assert.deepEqual(world.server, [mine, kept, theirs]);

  world.readError = null;
  await pass(2000);
  assert.deepEqual(world.server, both);
});

for (const echo of ['during', 'later']) {
  test(`a report that never came does not hide a later change to the same list (echo ${echo})`, async (t) => {
    // covers: A3
    const context = await loaded(t, [kept], echo);
    const { world, sync, settle, edit, pass } = context;
    // The editor holds a change it never reports on its own.
    world.editor = [mine, kept];
    world.server = [kept, theirs];
    await sync.refresh();
    await pass(1000);
    assert.deepEqual(world.server, [mine, kept, theirs]);

    edit([mine, kept]); // the user deletes what came from the other window
    await settle();

    assert.deepEqual(world.server, [mine, kept]);
  });
}
