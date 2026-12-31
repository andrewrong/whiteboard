import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { duplexPair } from 'node:stream';
import { text } from 'node:stream/consumers';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

// The server serves the dist/ next to it, so run a copy of it beside a fake build.
const scratch = await mkdtemp(path.join(os.tmpdir(), 'wb-static-'));
after(() => rm(scratch, { recursive: true, force: true }));
await mkdir(path.join(scratch, 'server'));
await copyFile(path.join(root, 'server/index.mjs'), path.join(scratch, 'server/index.mjs'));
await symlink(path.join(root, 'node_modules'), path.join(scratch, 'node_modules'));

const indexHtml = '<!doctype html><title>fake index</title>';
const staticFiles = ['assets/app.js', 'excalidraw-assets/locales/xx.js', 'tldraw-assets/icons/pen.svg'];
for (const name of [...staticFiles, 'index.html']) {
  const target = path.join(scratch, 'dist', name);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, name === 'index.html' ? indexHtml : `content of ${name}`);
}

process.env.DATA_DIR = path.join(scratch, 'data');
const { app } = await import(pathToFileURL(path.join(scratch, 'server/index.mjs')).href);
const server = http.createServer(app);

// Speaks HTTP to the app over an in-memory stream pair, so no port is opened.
async function request(url, method = 'GET') {
  const [clientSide, serverSide] = duplexPair();
  server.emit('connection', serverSide);
  const outgoing = http.request({ createConnection: () => clientSide, path: url, method }).end();
  const [response] = await once(outgoing, 'response');
  const body = await text(response);
  clientSide.destroy();
  serverSide.destroy();
  return { status: response.statusCode, headers: response.headers, body };
}

test('a missing static file is a 404, not the home page', { timeout: 10_000 }, async () => {
  // covers: A2
  const missing = [
    '/assets/gone.js',
    '/assets/',
    '/excalidraw-assets/excalidraw-assets/locales/xx.js',
    '/excalidraw-assets/gone.woff2',
    '/tldraw-assets/icons/gone.svg',
  ];
  for (const url of missing) {
    for (const method of ['GET', 'HEAD']) {
      const response = await request(url, method);
      assert.equal(response.status, 404, `${method} ${url}`);
      assert.doesNotMatch(response.body, /fake index/, `${method} ${url}`);
      assert.doesNotMatch(response.headers['cache-control'] ?? '', /max-age|immutable/, `${method} ${url}`);
    }
  }
});

test('existing static files are served', { timeout: 10_000 }, async () => {
  for (const name of staticFiles) {
    const response = await request(`/${name}`);
    assert.equal(response.status, 200, name);
    assert.equal(response.body, `content of ${name}`);
    assert.equal((await request(`/${name}`, 'HEAD')).status, 200, name);
  }
});

test('page addresses return the home page', { timeout: 10_000 }, async () => {
  for (const url of ['/', '/board/example-board', '/tv']) {
    const response = await request(url);
    assert.equal(response.status, 200, url);
    assert.equal(response.body, indexHtml, url);
  }
});
