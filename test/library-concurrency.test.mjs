import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { injector } from './inject.mjs';
import { hold } from './stall.mjs';

const dataDir = await mkdtemp(path.join(os.tmpdir(), 'wb-library-concurrency-'));
process.env.DATA_DIR = dataDir;
const { app } = await import('../server/index.mjs');
const send = injector(app);
after(() => rm(dataDir, { recursive: true, force: true }));

const libraryFile = path.join(dataDir, 'excalidraw-library.json');
const item = (id) => ({ id, status: 'published', created: 1, elements: [{ id: `${id}-el`, type: 'rectangle' }] });
const json = { 'content-type': 'application/json' };
const importBody = (body) => send('POST', '/api/library/import', { headers: json, body: JSON.stringify(body) });
const importItem = (id) => importBody({ libraryData: { libraryItems: [item(id)] } });
const replace = (...ids) =>
  send('PUT', '/api/library', { headers: json, body: JSON.stringify({ libraryItems: ids.map(item) }) });
const storedIds = async () =>
  JSON.parse(await readFile(libraryFile, 'utf8')).libraryItems.map((i) => i.id).sort();

beforeEach(() => writeFile(libraryFile, JSON.stringify({ type: 'excalidrawlib', version: 2, libraryItems: [] })));

const holdWrite = (t) => hold(t, 'rename', (_from, to) => to === libraryFile);

// Requests to the server that do not write the library: they finish while a write is held,
// and take long enough for a request sent before them to get as far as it can.
async function otherWork() {
  for (let i = 0; i < 10; i++) {
    const response = await send('POST', '/api/assets', { headers: { 'content-type': 'image/png' }, body: `asset ${i}` });
    assert.equal(response.status, 201);
  }
}

test('imports arriving together all keep their items', async (t) => {
  // covers: A3
  const write = holdWrite(t);

  const first = importItem('one');
  await write.entered;
  const others = [importItem('two'), importItem('three')];
  await otherWork();
  write.release();

  for (const response of await Promise.all([first, ...others])) assert.equal(response.status, 200);
  assert.deepEqual(await storedIds(), ['one', 'three', 'two']);
});

test('an import arriving while the library is replaced is added to the new library', async (t) => {
  // covers: A3
  const write = holdWrite(t);

  const replacement = replace('replaced');
  await write.entered;
  const imported = importItem('imported');
  await otherWork();
  write.release();

  assert.equal((await replacement).status, 200);
  assert.equal((await imported).status, 200);
  assert.deepEqual(await storedIds(), ['imported', 'replaced']);
});

test('a failed library write does not stop the writes behind it', async (t) => {
  const write = holdWrite(t);

  const first = importItem('lost');
  await write.entered;
  const second = importItem('kept');
  write.fail(Object.assign(new Error('injected: no space left on device'), { code: 'ENOSPC' }));

  assert.equal((await first).status, 500);
  assert.equal((await second).status, 200);
  assert.deepEqual(await storedIds(), ['kept']);
});

test('a slow library download does not delay other library writes', async (t) => {
  const download = Promise.withResolvers();
  const requested = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', () => {
    requested.resolve();
    return download.promise;
  });

  const fromUrl = importBody({ url: 'https://example.com/shapes.excalidrawlib' });
  await requested.promise;
  assert.equal((await importItem('local')).status, 200);
  assert.equal((await replace('local', 'second')).status, 200);
  download.resolve(Response.json({ libraryItems: [item('remote')] }));

  assert.equal((await fromUrl).status, 200);
  assert.deepEqual(await storedIds(), ['local', 'remote', 'second']);
});
