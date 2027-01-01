import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { injector } from './inject.mjs';

const dataDir = await mkdtemp(path.join(os.tmpdir(), 'wb-library-version-'));
process.env.DATA_DIR = dataDir;
const { app } = await import('../server/index.mjs');
const send = injector(app);
after(() => rm(dataDir, { recursive: true, force: true }));

const libraryFile = path.join(dataDir, 'excalidraw-library.json');
const item = (id) => ({ id, status: 'published', created: 1, elements: [{ id: `${id}-el`, type: 'rectangle' }] });
const stored = (...ids) => JSON.stringify({ type: 'excalidrawlib', version: 2, libraryItems: ids.map(item) }, null, 2);

beforeEach(() => writeFile(libraryFile, stored('kept')));

const read = () => send('GET', '/api/library');
const versionNow = async () => (await read()).headers['x-library-version'];
const put = (ids, base) =>
  send('PUT', '/api/library', {
    headers: { 'content-type': 'application/json', ...(base !== undefined && { 'x-library-base-version': base }) },
    body: JSON.stringify({ libraryItems: ids.map(item) }),
  });
const storedIds = async () => JSON.parse(await readFile(libraryFile, 'utf8')).libraryItems.map((i) => i.id);

test('reading and saving the library answer with the version of its content', async () => {
  // covers: A1
  const first = await versionNow();
  assert.ok(first);
  assert.equal(await versionNow(), first);
  assert.deepEqual(JSON.parse((await read()).body), { libraryItems: [item('kept')] });

  const saved = await put(['other']);
  assert.notEqual(saved.headers['x-library-version'], first);
  assert.equal(saved.headers['x-library-version'], await versionNow());
});

test('a save based on another version is refused and leaves the file alone', async () => {
  // covers: A1
  const old = await versionNow();
  await writeFile(libraryFile, stored('kept', 'theirs'));
  const current = await versionNow();

  const response = await put(['mine'], old);
  assert.equal(response.status, 409);
  assert.equal(response.headers['x-library-version'], current);
  assert.equal(await readFile(libraryFile, 'utf8'), stored('kept', 'theirs'));
});

test('a save based on the current version, or on none, is written', async () => {
  assert.equal((await put(['mine'], await versionNow())).status, 200);
  assert.deepEqual(await storedIds(), ['mine']);
  assert.equal((await put(['old-page'])).status, 200);
  assert.deepEqual(await storedIds(), ['old-page']);
});

test('of two saves on the same version arriving together only one is written', async () => {
  // covers: A1
  const base = await versionNow();
  const responses = await Promise.all([put(['kept', 'a'], base), put(['kept', 'b'], base)]);
  assert.deepEqual(responses.map((response) => response.status).sort(), [200, 409]);
});
