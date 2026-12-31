import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { injector } from './inject.mjs';

// On a case-sensitive disk another casing names no file; on a case-insensitive one it opens
// the existing file. The results must be the same on both.
const dataDir = await mkdtemp(path.join(os.tmpdir(), 'wb-case-'));
process.env.DATA_DIR = dataDir;
const { app } = await import('../server/index.mjs');
const send = injector(app);
after(() => rm(dataDir, { recursive: true, force: true }));

const boardsDir = path.join(dataDir, 'boards');
const id = 'welcome-demo';
const otherCase = 'Welcome-DEMO';
const body = JSON.stringify({ title: 'overwritten', data: { text: 'overwritten' } });
const request = (method, url, payload) =>
  send(method, url, { headers: { 'content-type': 'application/json' }, body: payload });

async function snapshot() {
  const names = (await readdir(boardsDir)).sort();
  const files = await Promise.all(names.map(async (name) => [name, await readFile(path.join(boardsDir, name), 'utf8')]));
  const { boards, activeStageBoardId } = JSON.parse((await request('GET', '/api/boards')).body);
  return { files, boards, activeStageBoardId };
}

const routes = {
  GET: ['GET', `/api/boards/${otherCase}`, undefined, 404],
  PUT: ['PUT', `/api/boards/${otherCase}`, body, 404],
  beacon: ['POST', `/api/boards/${otherCase}/beacon`, body, 404],
  duplicate: ['POST', `/api/boards/${otherCase}/duplicate`, undefined, 404],
  // Deleting a board that does not exist succeeds.
  DELETE: ['DELETE', `/api/boards/${otherCase}`, undefined, 200],
};

for (const [name, [method, url, payload, status]] of Object.entries(routes)) {
  test(`${name} with another casing of an id leaves the existing board alone`, async () => {
    // covers: A1
    const before = await snapshot();
    assert.equal((await request(method, url, payload)).status, status);
    assert.deepEqual(await snapshot(), before);
  });
}

test('the exact id still reads, saves, copies and deletes the board', async () => {
  assert.equal((await request('PUT', `/api/boards/${id}`, body)).status, 200);
  assert.equal(JSON.parse((await request('GET', `/api/boards/${id}`)).body).title, 'overwritten');
  assert.equal((await request('POST', `/api/boards/${id}/beacon`, body)).status, 204);
  assert.equal((await request('POST', `/api/boards/${id}/duplicate`)).status, 201);
  assert.equal((await request('DELETE', `/api/boards/${id}`)).status, 200);
  assert.equal((await request('GET', `/api/boards/${id}`)).status, 404);
});
