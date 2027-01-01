// A save based on an older version is refused, and writes nothing, unless every version
// since is known to be from its own session.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { injector } from './inject.mjs';

const dataDir = await mkdtemp(path.join(os.tmpdir(), 'wb-other-session-'));
process.env.DATA_DIR = dataDir;
const { app } = await import('../server/index.mjs');
const send = injector(app);
after(() => rm(dataDir, { recursive: true, force: true }));

const json = { 'content-type': 'application/json' };
const create = async () => JSON.parse((await send('POST', '/api/boards')).body).board.id;
const boardFile = (id) => path.join(dataDir, 'boards', `${id}.json`);
const put = (id, body) => send('PUT', `/api/boards/${id}`, { headers: json, body: JSON.stringify(body) });
const beacon = (id, body) => send('POST', `/api/boards/${id}/beacon`, { headers: json, body: JSON.stringify(body) });
const write = (n, baseRev, seq, session = 'tab-a') => ({ data: { n }, baseRev, ...(session && { save: { session, seq } }) });

// Writes each of `saves`, then expects `late` to be refused by PUT and by beacon.
async function refusedAfter(saves, late) {
  const id = await create();
  for (const body of saves) assert.equal((await put(id, body)).status, 200);
  const before = await readFile(boardFile(id), 'utf8');
  assert.equal((await put(id, late)).status, 409);
  assert.equal((await beacon(id, late)).status, 409);
  assert.equal(await readFile(boardFile(id), 'utf8'), before);
}

test('another session saved the current version', async () => {
  await refusedAfter([write(1, 0, 1), write(2, 1, 1, 'tab-b')], write('late', 0, 2));
});

test('another session saved between the sender’s own versions', async () => {
  await refusedAfter([write(1, 0, 1), write(2, 1, 1, 'tab-b'), write(3, 2, 2)], write('late', 1, 3));
});

test('a version was saved without a session', async () => {
  await refusedAfter([write(1, 0, 1), write(2, 1, 0, null)], write('late', 0, 2));
  await refusedAfter([write(1, 0, 1), write(2, 1, 0, null), write(3, 2, 2)], write('late', 1, 3));
});

test('a version can no longer be looked up', async () => {
  // Enough other sources, saving titles aside, to push the sender out of the list.
  const others = Array.from({ length: 20 }, (_, i) => write(i + 2, i + 1, 1, `tab-${i}`));
  await refusedAfter([write(1, 0, 1), ...others], write('late', 0, 2));
});

test('a save without a session, or based on a version not yet written, is refused', async () => {
  await refusedAfter([write(1, 0, 1)], write('late', 0, 0, null));
  await refusedAfter([write(1, 0, 1)], write('late', 2, 2));
});
