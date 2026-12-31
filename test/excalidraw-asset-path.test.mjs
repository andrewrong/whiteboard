import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const root = fileURLToPath(new URL('..', import.meta.url));
const packageAssets = path.join(root, 'node_modules/@excalidraw/excalidraw/dist/excalidraw-assets');

// The copy script writes next to itself, so run a copy of it in a scratch directory.
const scratch = await mkdtemp(path.join(os.tmpdir(), 'wb-assets-'));
after(() => rm(scratch, { recursive: true, force: true }));
await mkdir(path.join(scratch, 'scripts'));
await copyFile(path.join(root, 'scripts/copy-assets.mjs'), path.join(scratch, 'scripts/copy-assets.mjs'));
await symlink(path.join(root, 'node_modules'), path.join(scratch, 'node_modules'));
await promisify(execFile)(process.execPath, [path.join(scratch, 'scripts/copy-assets.mjs')]);

test('the URLs Excalidraw builds from index.html point at the copied files', async () => {
  // covers: A1
  const html = await readFile(path.join(root, 'index.html'), 'utf8');
  const assetPath = html.match(/window\.EXCALIDRAW_ASSET_PATH\s*=\s*'([^']*)'/)?.[1];
  assert.ok(assetPath, 'index.html does not set EXCALIDRAW_ASSET_PATH');

  const files = (await readdir(packageAssets, { recursive: true })).filter((name) => /\.(js|woff2)$/.test(name));
  assert.ok(files.some((name) => /^vendor-.*\.js$/.test(name)), 'no program file in the package');
  assert.ok(files.some((name) => /^locales\/.*\.js$/.test(name)), 'no locale in the package');
  assert.ok(files.some((name) => name.endsWith('.woff2')), 'no font in the package');

  // Excalidraw appends "excalidraw-assets/<file>" to the path; vite serves public/ at the site root.
  for (const name of files) {
    const url = `${assetPath}excalidraw-assets/${name}`;
    assert.match(url, /^\/(?!\/)/, `${url} is not a path on this server`);
    assert.ok(existsSync(`${scratch}/public${url}`), `nothing is copied to ${url}`);
  }
});
