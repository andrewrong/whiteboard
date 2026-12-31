import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { serveApp } from './listen.mjs';

const dataDir = await mkdtemp(path.join(os.tmpdir(), 'wb-missing-'));
process.env.DATA_DIR = dataDir;
const { app } = await import('../server/index.mjs');
const http = await serveApp(app);
after(async () => {
  http.close();
  await rm(dataDir, { recursive: true, force: true });
});

await writeFile(path.join(dataDir, 'assets-meta', 'metaonly.json'), '{"contentType":"image/png"}');
await mkdir(path.join(dataDir, 'assets', 'adirectory'));

test('a missing, meta-only or directory asset is an uncacheable 404 and the server keeps serving', { skip: http.skip, timeout: 10_000 }, async () => {
  // covers: A1
  for (const id of ['neveruploaded', 'metaonly', 'adirectory']) {
    for (const method of ['GET', 'HEAD']) {
      const response = await fetch(`${http.base}/api/assets/${id}`, { method });
      await response.arrayBuffer();
      assert.equal(response.status, 404, `${method} ${id}`);
      assert.doesNotMatch(response.headers.get('cache-control') ?? '', /immutable/, `${method} ${id}`);
    }
  }
  assert.equal((await fetch(`${http.base}/api/health`)).status, 200);
});

// Root can open any file, so the read cannot be made to fail there.
const cannotFailRead = process.getuid?.() === 0 && 'running as root';

test('an asset that cannot be opened is an uncacheable error and the server keeps serving', { skip: http.skip || cannotFailRead, timeout: 10_000 }, async () => {
  // covers: A1
  const locked = path.join(dataDir, 'assets', 'locked');
  await writeFile(locked, 'bytes');
  await chmod(locked, 0o000);

  const response = await fetch(`${http.base}/api/assets/locked`);
  await response.arrayBuffer();
  assert.equal(response.status, 500);
  assert.doesNotMatch(response.headers.get('cache-control') ?? '', /immutable/);
  assert.equal((await fetch(`${http.base}/api/health`)).status, 200);
});
