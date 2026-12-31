import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fsp, { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const dataDir = await mkdtemp(path.join(os.tmpdir(), 'wb-tmp-'));
process.env.DATA_DIR = dataDir;
after(() => rm(dataDir, { recursive: true, force: true }));

const asset = '0123456789abcdef01234567';
const jsonTmp = (target) => `${target}.4321.1700000000000.a1b2.tmp`;
const bytesTmp = (target) => `${target}.4321.0123456789ab.tmp`;

// Leftovers of interrupted writes, two hours old.
const stale = [
  jsonTmp('excalidraw-library.json'),
  jsonTmp('boards/welcome-demo.json'),
  jsonTmp(`assets-meta/${asset}.json`),
  bytesTmp(`assets/${asset}`),
];
// Also two hours old, but not temporary files of this server.
const others = [
  'excalidraw-library.json',
  'excalidraw-library.json.corrupt-1700000000000-0123abcd',
  'notes.tmp',
  'boards/kept.json',
  'boards/kept.json.bak',
  'boards/kept.json.tmp',
  `boards/${jsonTmp('kept.json')}.bak`,
  'boards/kept.json.4321.yesterday.a1b2.tmp',
  'assets/upload.tmp',
  `assets/${asset}`,
  `assets/${asset}.4321.not-hex-chars.tmp`,
  `assets-meta/${asset}.json`,
];
// Temporary files that may belong to a write still in progress, half an hour old.
const fresh = [jsonTmp('boards/fresh.json'), bytesTmp(`assets/${'f'.repeat(24)}`)];
const directory = `boards/${jsonTmp('directory.json')}`;

async function put(name, ageInMinutes) {
  const file = path.join(dataDir, name);
  await writeFile(file, '{}');
  const time = new Date(Date.now() - ageInMinutes * 60_000);
  await utimes(file, time, time);
}

for (const dir of ['boards', 'assets', 'assets-meta']) await mkdir(path.join(dataDir, dir));
for (const name of [...stale, ...others]) await put(name, 120);
for (const name of fresh) await put(name, 30);
await mkdir(path.join(dataDir, directory));
await utimes(path.join(dataDir, directory), new Date(0), new Date(0));

const { writeJsonAtomic } = await import('../server/index.mjs');

const listing = async () => (await readdir(dataDir, { recursive: true })).map((name) => name.split(path.sep).join('/'));

test('starting the server removes old temporary files and nothing else', async () => {
  // covers: A5
  const left = await listing();
  assert.deepEqual(stale.filter((name) => left.includes(name)), []);
  assert.deepEqual([...others, ...fresh, directory].filter((name) => !left.includes(name)), []);
});

const diskFull = () => Object.assign(new Error('injected: no space left on device'), { code: 'ENOSPC' });
const originalWriteFile = fsp.writeFile;
const faults = {
  'the temp file is only partly written': [
    'writeFile',
    async (target, content, options) => {
      await originalWriteFile(target, content.slice(0, 2), options);
      throw diskFull();
    },
  ],
  'renaming the temp file fails': ['rename', async () => { throw diskFull(); }],
};

for (const [name, [method, fault]] of Object.entries(faults)) {
  test(`when ${name}, the error is passed on and no temp file is left`, async (t) => {
    // covers: A5
    const before = await listing();
    t.mock.method(fsp, method, fault);
    await assert.rejects(writeJsonAtomic(path.join(dataDir, 'boards', 'kept.json'), { a: 1 }), { code: 'ENOSPC' });
    assert.deepEqual(await listing(), before);
  });
}

test('the server starts when the cleanup fails', async (t) => {
  // covers: A5
  const stuck = jsonTmp('boards/stuck.json');
  const next = jsonTmp('boards/next.json');
  for (const name of [stuck, next]) await put(name, 120);
  const originalUnlink = fsp.unlink;
  t.mock.method(fsp, 'unlink', async (target) => {
    if (target === path.join(dataDir, stuck)) throw Object.assign(new Error('injected: permission denied'), { code: 'EACCES' });
    return originalUnlink(target);
  });
  t.mock.method(console, 'error', () => {});

  // A second copy of the module runs the startup again.
  await assert.doesNotReject(import('../server/index.mjs?restart'));
  const left = await listing();
  assert.ok(left.includes(stuck));
  assert.ok(!left.includes(next));
});
