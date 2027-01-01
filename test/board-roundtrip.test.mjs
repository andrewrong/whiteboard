import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { serveApp } from './listen.mjs';

const dataDir = await mkdtemp(path.join(os.tmpdir(), 'wb-roundtrip-'));
process.env.DATA_DIR = dataDir;
const { app, saveBoardUpdate } = await import('../server/index.mjs');
const http = await serveApp(app);
after(async () => {
  http.close();
  await rm(dataDir, { recursive: true, force: true });
});

const boardsDir = path.join(dataDir, 'boards');

async function send(method, url, body) {
  const response = await fetch(http.base + url, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  assert.ok(response.ok, `${method} ${url} -> ${response.status}`);
  return response.json();
}

async function boardFilesExcept(id) {
  const files = {};
  for (const name of await readdir(boardsDir)) {
    if (name !== `${id}.json`) files[name] = await readFile(path.join(boardsDir, name));
  }
  return files;
}

test('a saved board reads back unchanged and leaves other boards alone', { skip: http.skip }, async () => {
  const { board: target } = await send('POST', '/api/boards', { title: 'Target', type: 'excalidraw' });
  await send('POST', '/api/boards', { title: 'Bystander' });
  const others = await boardFilesExcept(target.id);
  assert.equal(Object.keys(others).length, 2);

  // Well above the 100 kB default body limit of express.json().
  const data = {
    note: '中文内容：白板 ✏️ "引号" \\ 换行\n',
    nested: { layers: [{ visible: true, points: [[0, 0.5], [-3, 1e21]], extra: null, empty: {} }] },
    elements: Array.from({ length: 5000 }, (_, i) => ({ id: `el-${i}`, text: `便签 ${i}`, x: i, y: i * 1.5 })),
  };
  await send('PUT', `/api/boards/${target.id}`, { title: '示例画板', itemCount: 5000, data });

  const saved = await send('GET', `/api/boards/${target.id}`);
  assert.deepEqual(saved.data, data);
  assert.equal(saved.title, '示例画板');
  assert.equal(saved.itemCount, 5000);
  assert.deepEqual(await boardFilesExcept(target.id), others);
});

test('saving the title or the grid keeps the time of the content', async () => {
  // covers: A3
  const id = 'timed';
  // A record written before the content had a time of its own.
  await writeFile(path.join(boardsDir, `${id}.json`), JSON.stringify({ id, title: 'Timed', updatedAt: 400, data: null }));
  const stored = async () => JSON.parse(await readFile(path.join(boardsDir, `${id}.json`), 'utf8'));

  assert.equal((await saveBoardUpdate(id, { title: 'Renamed' })).meta.contentUpdatedAt, 400);
  assert.equal((await saveBoardUpdate(id, { gridEnabled: false })).meta.contentUpdatedAt, 400);
  assert.equal((await stored()).contentUpdatedAt, 400);

  const { meta: saved } = await saveBoardUpdate(id, { data: { n: 1 } });
  assert.ok(saved.contentUpdatedAt > 400);
  assert.equal(saved.contentUpdatedAt, saved.updatedAt);
  assert.equal((await stored()).contentUpdatedAt, saved.updatedAt);
});
