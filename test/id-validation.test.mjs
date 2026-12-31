import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { injector } from './inject.mjs';

const dataDir = await mkdtemp(path.join(os.tmpdir(), 'wb-ids-'));
process.env.DATA_DIR = dataDir;
const { app } = await import('../server/index.mjs');
const send = injector(app);
after(() => rm(dataDir, { recursive: true, force: true }));

// The names that the bad ids below would be rewritten to.
const longest = 'a'.repeat(64);
for (const id of [longest, 'outside']) {
  await writeFile(path.join(dataDir, 'boards', `${id}.json`), JSON.stringify({ id, title: id, data: null }));
  await writeFile(path.join(dataDir, 'assets', id), 'asset-bytes');
}

async function snapshot() {
  const files = {};
  for (const entry of await readdir(dataDir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    files[path.relative(dataDir, file)] = await readFile(file);
  }
  return files;
}

const badIds = {
  'a dot': 'welcome.-demo',
  'an encoded space': 'welcome-demo%20',
  'an encoded newline': 'welcome-demo%0A',
  'punctuation': 'welcome-demo!',
  'non-ASCII letters': encodeURIComponent('welcome-demo画'),
  'an encoded traversal': '..%2Foutside',
  '65 characters': `${longest}a`,
};

const body = JSON.stringify({ title: 'overwritten', data: { text: 'overwritten' } });
const routes = [
  ['GET', (id) => `/api/boards/${id}`],
  ['PUT', (id) => `/api/boards/${id}`, body],
  ['POST', (id) => `/api/boards/${id}/beacon`, body],
  ['POST', (id) => `/api/boards/${id}/duplicate`],
  ['DELETE', (id) => `/api/boards/${id}`],
  ['GET', (id) => `/api/assets/${id}`],
];

const request = (method, url, payload) =>
  send(method, url, { headers: { 'content-type': 'application/json' }, body: payload });

for (const [name, id] of Object.entries(badIds)) {
  test(`an id with ${name} is refused and nothing changes`, async () => {
    // covers: A4
    const before = await snapshot();
    for (const [method, url, payload] of routes) {
      const response = await request(method, url(id), payload);
      assert.equal(response.status, 400, `${method} ${url(id)}`);
      assert.doesNotMatch(response.body.toString(), /asset-bytes|"title"/, `${method} ${url(id)}`);
    }
    assert.deepEqual(await snapshot(), before);
  });
}

test('a 64-character id is accepted', async () => {
  assert.equal((await request('GET', `/api/boards/${longest}`)).status, 200);
  assert.equal((await request('GET', `/api/assets/${longest}`)).status, 200);
});
