import { test, after, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import fsp, { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { injector } from './inject.mjs';

const dataDir = await mkdtemp(path.join(os.tmpdir(), 'wb-corrupt-'));
process.env.DATA_DIR = dataDir;
const { app } = await import('../server/index.mjs');
const send = injector(app);
after(() => rm(dataDir, { recursive: true, force: true }));

const libraryName = 'excalidraw-library.json';
const libraryFile = path.join(dataDir, libraryName);
const backupNames = async () => (await readdir(dataDir)).filter((name) => name.startsWith(`${libraryName}.corrupt-`));
const backups = async () =>
  Promise.all((await backupNames()).map((name) => readFile(path.join(dataDir, name))));

beforeEach(async () => {
  for (const name of [libraryName, ...(await backupNames())]) {
    await rm(path.join(dataDir, name), { recursive: true, force: true });
  }
});

const item = { id: 'item-new', status: 'published', created: 1, elements: [{ id: 'el-1', type: 'rectangle' }] };
const json = (method, url, body) =>
  send(method, url, { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

const writers = {
  import: () => json('POST', '/api/library/import', { libraryData: { libraryItems: [item] } }),
  PUT: () => json('PUT', '/api/library', { libraryItems: [item] }),
  'clearing PUT': () => json('PUT', '/api/library', { libraryItems: [] }),
};

const corrupt = {
  'truncated JSON': Buffer.from('{"type":"excalidrawlib","libraryItems":[{"id":"item-old"'),
  'bytes that are not UTF-8': Buffer.from([0xff, 0xfe, 0x00, 0x7b]),
  'an empty file': Buffer.alloc(0),
  'JSON null': Buffer.from('null'),
  'libraryItems that is not a list': Buffer.from('{"libraryItems":{"id":"item-old"}}'),
};

for (const [writer, write] of Object.entries(writers)) {
  for (const [name, bytes] of Object.entries(corrupt)) {
    test(`${writer} backs up a library that is ${name} before replacing it`, async () => {
      // covers: A3
      await writeFile(libraryFile, bytes);
      assert.equal((await write()).status, 200);
      assert.deepEqual(await backups(), [bytes]);
      const saved = JSON.parse(await readFile(libraryFile, 'utf8')).libraryItems;
      assert.deepEqual(saved.map((entry) => entry.id), writer === 'clearing PUT' ? [] : ['item-new']);
    });
  }

  test(`${writer} returns 500 and keeps the corrupt library when the backup fails`, async (t) => {
    // covers: A3
    const bytes = corrupt['truncated JSON'];
    await writeFile(libraryFile, bytes);
    const originalWriteFile = fsp.writeFile;
    const injected = mock.method(fsp, 'writeFile', async (target, content, options) => {
      // Leave half a backup behind, as a full disk would.
      if (String(target).includes('.corrupt-')) await originalWriteFile(target, content.subarray(0, 8), options);
      throw Object.assign(new Error('injected: no space left on device'), { code: 'ENOSPC' });
    });
    t.after(() => injected.mock.restore());

    assert.equal((await write()).status, 500);
    assert.deepEqual(await readFile(libraryFile), bytes);
    assert.deepEqual(await backupNames(), []);
  });

  test(`${writer} returns 500 and changes nothing when the library cannot be read`, async (t) => {
    // covers: A3
    const bytes = Buffer.from(JSON.stringify({ libraryItems: [{ ...item, id: 'item-old' }] }));
    await writeFile(libraryFile, bytes);
    const originalReadFile = fsp.readFile;
    const injected = mock.method(fsp, 'readFile', async (target, ...rest) => {
      if (target === libraryFile) throw Object.assign(new Error('injected: I/O error'), { code: 'EIO' });
      return originalReadFile(target, ...rest);
    });
    t.after(() => injected.mock.restore());

    assert.equal((await write()).status, 500);
    injected.mock.restore();
    assert.deepEqual(await readFile(libraryFile), bytes);
  });
}

test('a second corrupt library does not overwrite the first backup', async (t) => {
  // covers: A3
  t.mock.method(Date, 'now', () => 1_700_000_000_000);
  const first = Buffer.from('first corrupt content');
  const second = Buffer.from('second corrupt content');
  for (const bytes of [first, second]) {
    await writeFile(libraryFile, bytes);
    assert.equal((await writers.PUT()).status, 200);
  }
  assert.deepEqual((await backups()).sort(Buffer.compare), [first, second]);
});

test('reading a corrupt library returns an empty list, logs it and leaves the file alone', async (t) => {
  const bytes = corrupt['truncated JSON'];
  await writeFile(libraryFile, bytes);
  const logged = t.mock.method(console, 'error', () => {});

  const response = await send('GET', '/api/library');
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(response.body), { libraryItems: [] });
  assert.equal(logged.mock.callCount(), 1);
  assert.deepEqual(await readFile(libraryFile), bytes);
});
