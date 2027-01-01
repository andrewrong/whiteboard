// A save answers with the version it produced, also when it is sent again.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { injector } from './inject.mjs';

const dataDir = await mkdtemp(path.join(os.tmpdir(), 'wb-resend-rev-'));
process.env.DATA_DIR = dataDir;
const { app } = await import('../server/index.mjs');
const send = injector(app);
after(() => rm(dataDir, { recursive: true, force: true }));

const json = { 'content-type': 'application/json' };
const create = async () => JSON.parse((await send('POST', '/api/boards')).body).board.id;
const boardFile = (id) => path.join(dataDir, 'boards', `${id}.json`);
const stored = async (id) => JSON.parse(await readFile(boardFile(id), 'utf8'));
const put = async (id, body) => {
  const response = await send('PUT', `/api/boards/${id}`, { headers: json, body: JSON.stringify(body) });
  assert.equal(response.status, 200);
  return JSON.parse(response.body);
};
const save = (session, seq) => ({ session, seq });

test('a resent save answers with the version it produced, not the current one', async () => {
  // covers: A2
  const id = await create();
  const first = { data: { n: 'a' }, baseRev: 0, save: save('tab-a', 1) };
  assert.equal((await put(id, first)).savedRev, 1);
  assert.equal((await put(id, { data: { n: 'b' }, baseRev: 1, save: save('tab-b', 1) })).savedRev, 2);

  const resent = await put(id, first);
  assert.equal(resent.savedRev, 1);
  assert.equal(resent.board.contentRev, 2);
  // Resending must not lose the version for the next time.
  assert.equal((await put(id, first)).savedRev, 1);
  assert.deepEqual((await stored(id)).data, { n: 'b' });

  assert.equal((await put(id, { data: { n: 'c' } })).savedRev, 3);
});

test('a version that can no longer be looked up is left out', async () => {
  // covers: A2
  const id = await create();
  await put(id, { data: { n: 1 }, save: save('tab-a', 1) });
  await put(id, { data: { n: 2 }, save: save('tab-a', 2) });
  assert.equal('savedRev' in (await put(id, { data: { n: 1 }, save: save('tab-a', 1) })), false);

  // A save recorded before the content had versions.
  await writeFile(boardFile(id), JSON.stringify({ ...(await stored(id)), recentSaves: [save('tab-a', 2)] }));
  assert.equal('savedRev' in (await put(id, { data: { n: 2 }, save: save('tab-a', 2) })), false);

  // Without content nothing is saved to the versions.
  assert.equal('savedRev' in (await put(id, { title: 'Renamed' })), false);
});
