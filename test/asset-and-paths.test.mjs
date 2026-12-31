import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { serveApp } from './listen.mjs';

// DATA_DIR is nested so that "outside" files can sit beside it without leaving the temp dir.
const root = await mkdtemp(path.join(os.tmpdir(), 'wb-paths-'));
const dataDir = path.join(root, 'data');
await mkdir(dataDir);
process.env.DATA_DIR = dataDir;
const { app, sanitizeId } = await import('../server/index.mjs');
const http = await serveApp(app);
after(async () => {
  http.close();
  await rm(root, { recursive: true, force: true });
});

const hostileIds = ['../outside', '..\\outside', '../../outside', '/etc/outside', '..%2Foutside', 'a/../../outside', '.'];

test('a sanitized id cannot name anything outside its directory', () => {
  for (const raw of hostileIds) {
    assert.doesNotMatch(sanitizeId(raw), /[./\\]/, raw);
  }
});

test('an uploaded asset reads back with the same bytes and content type', { skip: http.skip }, async () => {
  const bytes = Buffer.from(Array.from({ length: 4096 }, (_, i) => i % 256));
  const uploads = [
    { headers: { 'content-type': 'image/png' }, body: bytes, type: 'image/png' },
    {
      headers: { 'content-type': 'application/octet-stream', 'x-asset-type': 'image/webp' },
      body: bytes.subarray(1),
      type: 'image/webp',
    },
  ];
  for (const { headers, body, type } of uploads) {
    const upload = await fetch(`${http.base}/api/assets`, { method: 'POST', headers, body });
    assert.equal(upload.status, 201);
    const { url } = await upload.json();

    const read = await fetch(http.base + url);
    assert.equal(read.status, 200);
    assert.equal(read.headers.get('content-type'), type);
    assert.deepEqual(Buffer.from(await read.arrayBuffer()), body);
  }
});

test('a traversing asset id does not read files outside the asset directories', { skip: http.skip }, async () => {
  await writeFile(path.join(dataDir, 'secret'), 'outside-secret-content');
  await writeFile(path.join(dataDir, 'secret.json'), '{"contentType":"text/x-outside-secret"}');
  // Requesting a missing asset crashes the process (known defect), so the name that
  // "../secret" is reduced to must exist.
  await writeFile(path.join(dataDir, 'assets', 'secret'), 'inside');

  const response = await fetch(`${http.base}/api/assets/..%2Fsecret`);
  assert.doesNotMatch(await response.text(), /outside-secret-content/);
  assert.doesNotMatch(response.headers.get('content-type') ?? '', /outside-secret/);
});

test('a traversing board id leaves outside files and other boards alone', { skip: http.skip }, async () => {
  const marker = 'outside-board-content';
  const outside = path.join(dataDir, 'outside.json');
  const content = JSON.stringify({ id: 'outside', title: marker, data: null });
  await writeFile(outside, content);
  const bystander = path.join(dataDir, 'boards', 'welcome-demo.json');
  const bystanderBefore = await readFile(bystander);

  const json = { 'content-type': 'application/json' };
  const body = JSON.stringify({ title: 'overwritten', data: { text: 'overwritten' } });
  const requests = [
    ['GET', ''],
    ['PUT', '', body],
    ['POST', '/beacon', body],
    ['POST', '/duplicate'],
    ['DELETE', ''],
  ];
  for (const encodedId of ['..%2Foutside', '..%5Coutside', '..%2F..%2Fdata%2Foutside']) {
    for (const [method, suffix, payload] of requests) {
      const response = await fetch(`${http.base}/api/boards/${encodedId}${suffix}`, {
        method,
        headers: json,
        body: payload,
      });
      assert.doesNotMatch(await response.text(), new RegExp(marker), `${method} ${encodedId}${suffix}`);
    }
  }

  assert.equal(await readFile(outside, 'utf8'), content);
  assert.deepEqual(await readFile(bystander), bystanderBefore);
  for (const name of await readdir(path.join(dataDir, 'boards'))) {
    assert.doesNotMatch(await readFile(path.join(dataDir, 'boards', name), 'utf8'), new RegExp(marker), name);
  }
});
