import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { injector } from './inject.mjs';

const dataDir = await mkdtemp(path.join(os.tmpdir(), 'wb-empty-'));
process.env.DATA_DIR = dataDir;
const { app } = await import('../server/index.mjs');
const send = injector(app);
after(() => rm(dataDir, { recursive: true, force: true }));

const url = '/api/boards/welcome-demo';
const boardFile = path.join(dataDir, 'boards', 'welcome-demo.json');
const request = (method, target, body, contentType) =>
  send(method, target, { headers: contentType ? { 'content-type': contentType } : {}, body });
const put = (body, contentType = 'application/json') => request('PUT', url, JSON.stringify(body), contentType);

assert.equal((await put({ data: { text: 'kept' } })).status, 200);

async function assertRefused(status, send) {
  const before = await readFile(boardFile);
  assert.equal((await send()).status, status);
  assert.deepEqual(await readFile(boardFile), before);
}

const empty = { title: 'overwritten', data: {} };
const emptySaves = {
  PUT: () => put(empty),
  'beacon as JSON': () => request('POST', `${url}/beacon`, JSON.stringify(empty), 'application/json'),
  'beacon as text': () => request('POST', `${url}/beacon`, JSON.stringify(empty), 'text/plain'),
};

for (const [how, save] of Object.entries(emptySaves)) {
  test(`${how} with data that is an empty object returns 400 and leaves the board alone`, async () => {
    // covers: A3
    await assertRefused(400, save);
  });
}

for (const contentType of ['text/plain', 'application/x-www-form-urlencoded', 'application/octet-stream', undefined]) {
  test(`PUT with content type ${contentType} returns 415 and leaves the board alone`, async () => {
    // covers: A3
    await assertRefused(415, () => request('PUT', url, JSON.stringify({ title: 'overwritten' }), contentType));
  });
}

test('PUT accepts a JSON content type with parameters, and the beacon accepts plain text', async () => {
  assert.equal((await put({ data: { text: 'with charset' } }, 'Application/JSON; charset=utf-8')).status, 200);
  const beacon = await request('POST', `${url}/beacon`, JSON.stringify({ data: { elements: [] } }), 'text/plain');
  assert.equal(beacon.status, 204);
  assert.deepEqual(JSON.parse(await readFile(boardFile, 'utf8')).data, { elements: [] });
});
