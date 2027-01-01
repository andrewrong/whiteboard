import http from 'node:http';
import express from 'express';
import compression from 'compression';
import { WebSocketServer } from 'ws';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');
const dataDir = process.env.DATA_DIR || path.join(rootDir, 'data');
const boardsDir = path.join(dataDir, 'boards');
const assetsDir = path.join(dataDir, 'assets');
const assetsMetaDir = path.join(dataDir, 'assets-meta');
const libraryFilePath = path.join(dataDir, 'excalidraw-library.json');
const port = Number(process.env.PORT || 8080);

await fsp.mkdir(boardsDir, { recursive: true });
await fsp.mkdir(assetsDir, { recursive: true });
await fsp.mkdir(assetsMetaDir, { recursive: true });

const boardsIndex = new Map();
let activeStageBoardId = null;
const lastViewportByBoard = new Map();
let cachedCatalog = { fetchedAt: 0, items: null };

// The version of `data`: one more with every write of it. Records without one are at 0.
function contentRevOf(record) {
  return record.contentRev ?? 0;
}

// A board as clients read it.
function toRecord(parsed) {
  return { ...parsed, contentRev: contentRevOf(parsed) };
}

function toMeta(parsed) {
  const updatedAt = parsed.updatedAt || Date.now();
  return {
    id: parsed.id,
    title: parsed.title || 'Untitled Board',
    type: parsed.type === 'excalidraw' ? 'excalidraw' : 'tldraw',
    createdAt: parsed.createdAt || parsed.updatedAt || Date.now(),
    updatedAt,
    // Records written before the content had a time of its own only have updatedAt.
    contentUpdatedAt: parsed.contentUpdatedAt || updatedAt,
    contentRev: contentRevOf(parsed),
    pageCount: parsed.pageCount ?? 1,
    itemCount: parsed.itemCount ?? 0,
    gridEnabled: Boolean(parsed.gridEnabled),
  };
}

async function writeJsonAtomic(targetPath, obj) {
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  try {
    await fsp.writeFile(tmpPath, JSON.stringify(obj), 'utf8');
    await fsp.rename(tmpPath, targetPath);
  } catch (err) {
    await fsp.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

// Tasks with the same key run one at a time in the order they were queued; different keys
// do not wait for each other. A failed task does not stop the ones behind it.
const queues = new Map();

function enqueue(key, task) {
  const result = (queues.get(key) ?? Promise.resolve()).then(task);
  const tail = result
    .catch(() => {}) // the caller gets the failure through `result`
    .then(() => {
      if (queues.get(key) === tail) queues.delete(key);
    });
  queues.set(key, tail);
  return result;
}

// Every write to an existing board goes through its queue.
function withBoardQueue(id, task) {
  return enqueue(`board:${id}`, task);
}

// Every write to the library goes through this queue. Nothing in it may wait for the network.
function withLibraryQueue(task) {
  return enqueue('library', task);
}

// A bad id is refused or ignored, never rewritten: the result could name another board.
function isValidId(raw) {
  return /^[a-zA-Z0-9_-]{1,64}$/.test(raw);
}

// Error messages name paths on this machine, so they go to the log and never to the client.
function logFailure(what, err) {
  console.error(`[server] ${what}:`, err.message);
}

function sendServerError(res, err, what) {
  logFailure(what, err);
  res.status(500).json({ error: what });
}

// A case-insensitive disk opens another board's file for an id that differs only in case, so
// the name is compared with the directory listing. Call both helpers inside the board's queue.
async function hasBoardFile(id) {
  return (await fsp.readdir(boardsDir)).includes(`${id}.json`);
}

// A board that does not exist is reported as ENOENT.
async function readBoardFile(id) {
  if (!(await hasBoardFile(id))) throw Object.assign(new Error('Board not found'), { code: 'ENOENT' });
  return fsp.readFile(path.join(boardsDir, `${id}.json`), 'utf8');
}

// A save may leave `data` out; if it sends it, anything but an object with fields would wipe
// the content.
function hasInvalidData(payload) {
  const { data } = payload;
  if (data === undefined) return false;
  return data === null || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length === 0;
}

// `save` numbers a request within its source; a request may leave it out.
function hasInvalidSave(payload) {
  const { save } = payload;
  if (save === undefined) return false;
  return !(typeof save?.session === 'string' && isValidId(save.session) && Number.isSafeInteger(save.seq) && save.seq > 0);
}

// `baseRev` is the version the content of a save was made from; a request may leave it out.
function hasInvalidBaseRev(payload) {
  const { baseRev } = payload;
  return baseRev !== undefined && !(Number.isSafeInteger(baseRev) && baseRev >= 0);
}

// A repeated or late request: its source has already saved this number or a later one.
function isStaleSave(recentSaves, save) {
  return !!save && recentSaves.some((entry) => entry.session === save.session && entry.seq >= save.seq);
}

const maxSaveSources = 20;

// `recentSaves` in a board file holds the highest save number of each source and the version
// that save produced, as a list so that any session name works and the order of use is kept
// (least recently used first). A repeated or late save keeps the entry it found. Where the
// versions just before `rev` are from the same source too, `since` is the first of them.
function recordSave(recentSaves, { session, seq }, rev) {
  const previous = recentSaves.find((entry) => entry.session === session);
  const others = recentSaves.filter((entry) => entry !== previous);
  let latest = previous;
  if (!previous || previous.seq < seq) {
    const continues = previous?.rev === rev - 1;
    latest = { session, seq, rev, ...(continues && { since: previous.since ?? previous.rev }) };
  }
  return [...others, latest].slice(-maxSaveSources);
}

// True when every version after `baseRev`, up to the current one, was saved by `session`.
function onlyOwnSavesSince(recentSaves, session, baseRev, currentRev) {
  const own = recentSaves.find((entry) => entry.session === session);
  return baseRev < currentRev && own?.rev === currentRev && (own.since ?? own.rev) <= baseRev + 1;
}

// A save conflicts when it was made from another version than the current one, unless all
// that happened since is the sender's own.
function hasConflict(recentSaves, { data, baseRev, save }, currentRev) {
  if (data === undefined || baseRev === undefined || baseRev === currentRev) return false;
  return !(save && onlyOwnSavesSince(recentSaves, save.session, baseRev, currentRev));
}

// The version that an already received save produced. Only the latest save of a source can
// be looked up.
function receivedSaveRev(recentSaves, { session, seq }) {
  return recentSaves.find((entry) => entry.session === session && entry.seq === seq)?.rev;
}

function assetIdOf(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 24);
}

async function readIfExists(filePath) {
  try {
    return await fsp.readFile(filePath);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

function isValidAssetMeta(raw) {
  try {
    const meta = JSON.parse(raw.toString('utf8'));
    return typeof meta?.contentType === 'string' && meta.contentType !== '';
  } catch {
    return false;
  }
}

async function writeFileAtomic(targetPath, buf) {
  const tmpPath = `${targetPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    await fsp.writeFile(tmpPath, buf);
    await fsp.rename(tmpPath, targetPath);
  } catch (err) {
    await fsp.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

// Stores an asset under the hash of its bytes. Saving again repairs a file whose content
// no longer matches that hash, and metadata that is missing or unusable.
async function saveAsset(buf, contentType) {
  const id = assetIdOf(buf);
  const assetPath = path.join(assetsDir, id);
  const metaPath = path.join(assetsMetaDir, `${id}.json`);
  const stored = await readIfExists(assetPath);
  if (!stored || assetIdOf(stored) !== id) await writeFileAtomic(assetPath, buf);
  const meta = await readIfExists(metaPath);
  if (!meta || !isValidAssetMeta(meta)) {
    await writeJsonAtomic(metaPath, { contentType, size: buf.length, createdAt: Date.now() });
  }
  return id;
}

// An item is saved only if every element that is not deleted passes; a partial item
// could replace a good one with the same id. Any non-empty type is accepted.
function isValidElement(el) {
  return !!el && typeof el === 'object' && !Array.isArray(el) && typeof el.type === 'string' && el.type !== '';
}

function hasOnlyValidElements(elements) {
  return elements.every((el) => el?.isDeleted || isValidElement(el));
}

// A bare element list (v1, and early v2) becomes a published item without its deleted elements.
function itemFromGroup(group, created) {
  if (!hasOnlyValidElements(group)) return null;
  const elements = group.filter((el) => !el.isDeleted);
  if (elements.length === 0) return null;
  const id = 'lib_' + crypto.createHash('sha1').update(JSON.stringify(elements.map((e) => e.id))).digest('hex').slice(0, 16);
  return { id, status: 'published', created, elements };
}

// Normalize both v1 (`library: Element[][]`) and v2 (`libraryItems: LibraryItem[]`) .excalidrawlib formats
function normalizeLibraryItems(rawJson) {
  if (!rawJson || typeof rawJson !== 'object') return [];
  const out = [];
  const now = Date.now();

  if (Array.isArray(rawJson.libraryItems)) {
    for (const item of rawJson.libraryItems) {
      if (Array.isArray(item)) {
        const fromGroup = itemFromGroup(item, now);
        if (fromGroup) out.push(fromGroup);
      } else if (item && Array.isArray(item.elements) && hasOnlyValidElements(item.elements) && item.elements.some((el) => !el.isDeleted)) {
        const id =
          item.id ||
          'lib_' + crypto.createHash('sha1').update(JSON.stringify(item.elements.map((e) => e.id))).digest('hex').slice(0, 16);
        out.push({
          id,
          status: item.status === 'unpublished' ? 'unpublished' : 'published',
          created: item.created || now,
          name: item.name,
          elements: item.elements,
        });
      }
    }
  } else if (Array.isArray(rawJson.library)) {
    for (const group of rawJson.library) {
      const fromGroup = Array.isArray(group) ? itemFromGroup(group, now) : null;
      if (fromGroup) out.push(fromGroup);
    }
  }
  return out;
}

// A missing file is an empty library. A file that cannot be understood is returned as
// `corrupt` bytes so that a writer can keep a copy. Any other read failure throws.
async function readLibraryFile() {
  const raw = await readIfExists(libraryFilePath);
  if (!raw) return { items: [], corrupt: null };
  try {
    const { libraryItems } = JSON.parse(raw.toString('utf8'));
    if (Array.isArray(libraryItems)) return { items: libraryItems, corrupt: null };
  } catch {
    // Unparsable: corrupt, as below.
  }
  return { items: [], corrupt: raw };
}

// The library as clients see it: invalid elements, and items left without any, are not
// served. The file keeps them. Throws when the file cannot be read.
async function readSavedLibrary() {
  const { items, corrupt } = await readLibraryFile();
  if (corrupt) console.error('[library] saved library is corrupt; showing an empty one');
  return servedItems(items);
}

function servedItems(items) {
  return items.flatMap((item) => {
    const elements = Array.isArray(item?.elements) ? item.elements.filter(isValidElement) : [];
    return elements.length > 0 ? [{ ...item, elements }] : [];
  });
}

// Names the content of the library as clients see it, so that a writer can tell whether the
// list it started from is still the current one.
function libraryVersion(served) {
  return crypto.createHash('sha256').update(JSON.stringify(served)).digest('hex').slice(0, 24);
}

function setLibraryVersion(res, items) {
  res.setHeader('X-Library-Version', libraryVersion(servedItems(items)));
}

async function backupCorruptLibrary(bytes) {
  const backupPath = `${libraryFilePath}.corrupt-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    // 'wx' never replaces an earlier backup.
    await fsp.writeFile(backupPath, bytes, { flag: 'wx' });
  } catch (err) {
    if (err.code !== 'EEXIST') await fsp.rm(backupPath, { force: true }).catch(() => {});
    throw err;
  }
}

// `previous` is what readLibraryFile returned for the file about to be replaced.
async function writeLibrary(previous, libraryItems) {
  if (previous.corrupt) await backupCorruptLibrary(previous.corrupt);
  await writeJsonAtomic(libraryFilePath, { type: 'excalidrawlib', version: 2, libraryItems });
}

// Replaces the whole library, unless `baseVersion` is given and is not the current one. Then
// nothing is written and the current version is returned; otherwise null.
function replaceLibrary(libraryItems, baseVersion) {
  return withLibraryQueue(async () => {
    const previous = await readLibraryFile();
    if (baseVersion !== undefined) {
      const current = libraryVersion(servedItems(previous.items));
      if (current !== baseVersion) return current;
    }
    await writeLibrary(previous, libraryItems);
    return null;
  });
}

function mergeAndSaveLibrary(newItems) {
  return withLibraryQueue(() => applyLibraryMerge(newItems));
}

async function applyLibraryMerge(newItems) {
  const previous = await readLibraryFile();
  const byId = new Map();
  for (const item of previous.items) {
    if (item && item.id) byId.set(item.id, item);
  }
  let addedCount = 0;
  for (const item of newItems) {
    if (item && item.id) {
      if (!byId.has(item.id)) addedCount++;
      byId.set(item.id, item);
    }
  }
  const merged = Array.from(byId.values());
  await writeLibrary(previous, merged);
  return { libraryItems: merged, addedCount };
}

// The names that writeJsonAtomic and writeFileAtomic give their temporary files.
const jsonTmpSuffix = String.raw`\.\d+\.\d+\.[0-9a-z]{1,4}\.tmp`;
const bytesTmpSuffix = String.raw`\.\d+\.[0-9a-f]{12}\.tmp`;
const tmpFiles = [
  [dataDir, new RegExp(String.raw`^excalidraw-library\.json${jsonTmpSuffix}$`)],
  [boardsDir, new RegExp(String.raw`^[a-zA-Z0-9_-]{1,64}\.json${jsonTmpSuffix}$`)],
  [assetsDir, new RegExp(String.raw`^[0-9a-f]{24}${bytesTmpSuffix}$`)],
  [assetsMetaDir, new RegExp(String.raw`^[0-9a-f]{24}\.json${jsonTmpSuffix}$`)],
];

// A younger file may belong to a write that another process still has in progress.
const staleTmpAgeMs = 60 * 60 * 1000;

// Removes what writes interrupted by a crash left behind. A failure is only logged: it
// must not keep the server from starting.
async function removeStaleTmpFiles() {
  for (const [dir, pattern] of tmpFiles) {
    try {
      for (const name of await fsp.readdir(dir)) {
        if (!pattern.test(name)) continue;
        const filePath = path.join(dir, name);
        try {
          const stats = await fsp.lstat(filePath);
          if (stats.isFile() && Date.now() - stats.mtimeMs > staleTmpAgeMs) await fsp.unlink(filePath);
        } catch (err) {
          logFailure('Failed to remove a temporary file', err);
        }
      }
    } catch (err) {
      logFailure('Failed to look for temporary files', err);
    }
  }
}

async function loadInitialIndex() {
  const entries = await fsp.readdir(boardsDir);
  for (const name of entries) {
    if (!name.endsWith('.json')) continue;
    try {
      const raw = await fsp.readFile(path.join(boardsDir, name), 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && parsed.id) {
        boardsIndex.set(parsed.id, toMeta(parsed));
      }
    } catch (err) {
      console.error(`[server] Skipping unreadable board ${name}:`, err.message);
    }
  }

  const markerPath = path.join(dataDir, '.initialized');
  if (!fs.existsSync(markerPath) && boardsIndex.size === 0) {
    const now = Date.now();
    const id = 'welcome-demo';
    const starterBoard = {
      id,
      title: 'Welcome Sketchpad',
      type: 'tldraw',
      createdAt: now,
      updatedAt: now,
      pageCount: 1,
      itemCount: 0,
      gridEnabled: true,
      data: null,
    };
    await writeJsonAtomic(path.join(boardsDir, `${id}.json`), starterBoard);
    boardsIndex.set(id, toMeta(starterBoard));
    await fsp.writeFile(markerPath, new Date().toISOString(), 'utf8');
  } else if (!fs.existsSync(markerPath)) {
    await fsp.writeFile(markerPath, new Date().toISOString(), 'utf8');
  }

  const sorted = Array.from(boardsIndex.values()).sort((a, b) => b.updatedAt - a.updatedAt);
  if (sorted.length > 0) {
    activeStageBoardId = sorted[0].id;
  }
}

await removeStaleTmpFiles();
await loadInitialIndex();

const app = express();
app.disable('x-powered-by');
app.use(compression());
app.use(express.json({ limit: '50mb' }));
app.use((req, _res, next) => { console.log('[req]', new Date().toISOString(), req.method, req.url, 'host=' + (req.headers.host || ''), 'xff=' + (req.headers['x-forwarded-for'] || ''), 'ua=' + String(req.headers['user-agent'] || '').slice(0, 48)); next(); });

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    boards: boardsIndex.size,
    activeStageBoardId,
    tvClients: countTvClients(),
    time: Date.now(),
  });
});

// ================= Excalidraw Shared Library Endpoints =================

app.get('/api/library', async (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const libraryItems = await readSavedLibrary();
    setLibraryVersion(res, libraryItems);
    res.json({ libraryItems });
  } catch (err) {
    sendServerError(res, err, 'Failed to read library');
  }
});

app.put('/api/library', async (req, res) => {
  try {
    const requested = req.body?.libraryItems;
    if (!Array.isArray(requested)) {
      return res.status(400).json({ error: 'libraryItems must be an array' });
    }
    // An empty list clears the library; a list with nothing usable in it is a mistake.
    const normalized = normalizeLibraryItems({ libraryItems: requested });
    if (requested.length > 0 && normalized.length === 0) {
      return res.status(400).json({ error: 'No valid Excalidraw library items found' });
    }
    // Pages from before versions send none, and write as they did.
    const conflict = await replaceLibrary(normalized, req.get('X-Library-Base-Version'));
    if (conflict !== null) {
      res.setHeader('X-Library-Version', conflict);
      return res.status(409).json({ error: 'The library has changed since it was read' });
    }
    setLibraryVersion(res, normalized);
    broadcastAll({ type: 'library-updated', count: normalized.length });
    res.json({ ok: true, libraryItems: normalized });
  } catch (err) {
    sendServerError(res, err, 'Failed to save library');
  }
});

app.post('/api/library/import', async (req, res) => {
  try {
    let rawLib = req.body?.libraryData;

    if (!rawLib && typeof req.body?.url === 'string') {
      let targetUrl = req.body.url.trim();
      // Support pasting full #addLibrary=... URLs too
      if (targetUrl.includes('addLibrary=')) {
        const hashIdx = targetUrl.indexOf('#');
        const queryPart = hashIdx >= 0 ? targetUrl.slice(hashIdx + 1) : targetUrl;
        const extracted = new URLSearchParams(queryPart).get('addLibrary');
        if (extracted) targetUrl = extracted;
      }
      if (!/^https?:\/\//i.test(targetUrl)) {
        return res.status(400).json({ error: 'Invalid library URL (must start with https://)' });
      }
      const upstream = await fetch(targetUrl, {
        headers: { Accept: 'application/json, */*' },
        signal: AbortSignal.timeout(20000),
      });
      if (!upstream.ok) {
        return res.status(502).json({ error: `Failed to download library (HTTP ${upstream.status})` });
      }
      rawLib = await upstream.json();
    }

    const items = normalizeLibraryItems(rawLib);
    if (items.length === 0) {
      return res.status(400).json({ error: 'No valid Excalidraw library items found in file' });
    }

    const { libraryItems, addedCount } = await mergeAndSaveLibrary(items);
    broadcastAll({ type: 'library-updated', count: libraryItems.length });
    setLibraryVersion(res, libraryItems);
    res.json({
      ok: true,
      importedCount: items.length,
      addedCount,
      libraryItems,
    });
  } catch (err) {
    sendServerError(res, err, 'Failed to import library');
  }
});

app.get('/api/library/catalog', async (_req, res) => {
  try {
    const now = Date.now();
    if (cachedCatalog.items && now - cachedCatalog.fetchedAt < 3600_000) {
      return res.json({ items: cachedCatalog.items });
    }
    const upstream = await fetch('https://libraries.excalidraw.com/libraries.json', {
      signal: AbortSignal.timeout(15000),
    });
    if (!upstream.ok) {
      throw new Error(`Catalog HTTP ${upstream.status}`);
    }
    const rawList = await upstream.json();
    const mapped = Array.isArray(rawList)
      ? rawList.slice(0, 300).map((entry) => ({
          id: entry.id || entry.source,
          name: entry.name || 'Untitled Library',
          description: entry.description || '',
          author: entry.authors?.[0]?.name || '',
          url: `https://libraries.excalidraw.com/libraries/${entry.source}`,
          preview: entry.preview
            ? `https://libraries.excalidraw.com/libraries/${entry.preview}`
            : null,
          itemNames: entry.itemNames || [],
          downloads: entry.total || 0,
        }))
      : [];
    // Sort most popular libraries first so Stick Figures, Icons, Architecture appear at top
    mapped.sort((a, b) => (b.downloads || 0) - (a.downloads || 0));
    cachedCatalog = { fetchedAt: now, items: mapped };
    res.json({ items: mapped });
  } catch (err) {
    res.status(502).json({ error: err.message || 'Unable to load online catalog' });
  }
});

// ================= Boards CRUD =================

app.get('/api/boards', (_req, res) => {
  const boards = Array.from(boardsIndex.values()).sort((a, b) => b.updatedAt - a.updatedAt);
  res.json({ boards, activeStageBoardId, tvClients: countTvClients() });
});

app.post('/api/boards', async (req, res) => {
  try {
    const type = req.body?.type === 'excalidraw' ? 'excalidraw' : 'tldraw';
    const now = Date.now();
    const dateLabel = new Intl.DateTimeFormat('en-US', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: 'Asia/Shanghai',
    }).format(new Date(now));

    const defaultTitle =
      type === 'tldraw' ? `Board ${dateLabel}` : `Diagram ${dateLabel}`;
    const title = String(req.body?.title || defaultTitle).trim().slice(0, 80) || defaultTitle;
    const id = `b_${now.toString(36)}_${crypto.randomBytes(3).toString('hex')}`;

    const board = {
      id,
      title,
      type,
      createdAt: now,
      updatedAt: now,
      pageCount: 1,
      itemCount: 0,
      gridEnabled: type === 'tldraw',
      data: null,
    };

    await writeJsonAtomic(path.join(boardsDir, `${id}.json`), board);
    const meta = toMeta(board);
    boardsIndex.set(id, meta);
    setActiveStage(id);
    res.status(201).json({ board: meta });
  } catch (err) {
    sendServerError(res, err, 'Failed to create board');
  }
});

app.get('/api/boards/:id', async (req, res) => {
  const id = req.params.id;
  if (!isValidId(id)) return res.status(400).json({ error: 'Invalid board ID' });
  try {
    const raw = await withBoardQueue(id, () => readBoardFile(id));
    res.setHeader('Cache-Control', 'no-store');
    res.json(toRecord(JSON.parse(raw)));
  } catch (err) {
    if (err.code === 'ENOENT') return res.status(404).json({ error: 'Board not found' });
    sendServerError(res, err, 'Failed to load board');
  }
});

function saveBoardUpdate(id, payload) {
  return withBoardQueue(id, () => applyBoardUpdate(id, payload));
}

async function applyBoardUpdate(id, payload) {
  const filePath = path.join(boardsDir, `${id}.json`);
  const raw = await readBoardFile(id);
  const existing = JSON.parse(raw);

  // contentUpdatedAt moves only with `data`: a backup of content must not look stale
  // because the title or the grid was saved.
  const updated = { ...existing, contentUpdatedAt: existing.contentUpdatedAt ?? existing.updatedAt };
  let touchedContent = false;
  const recentSaves = existing.recentSaves ?? [];
  const stale = isStaleSave(recentSaves, payload.save);

  // Checked after `stale`: a save that was already received must not be refused because its
  // own write moved the version. A refused save writes nothing at all.
  if (!stale && hasConflict(recentSaves, payload, contentRevOf(existing))) {
    return { conflict: toRecord(existing) };
  }

  if (typeof payload.title === 'string') {
    const trimmed = payload.title.trim().slice(0, 80);
    if (trimmed && trimmed !== existing.title) {
      updated.title = trimmed;
      touchedContent = true;
    }
  }
  if (!stale && typeof payload.pageCount === 'number') {
    updated.pageCount = payload.pageCount;
  }
  if (!stale && typeof payload.itemCount === 'number') {
    updated.itemCount = payload.itemCount;
  }
  if (typeof payload.gridEnabled === 'boolean') {
    updated.gridEnabled = payload.gridEnabled;
    touchedContent = true;
    broadcastToBoard(id, { type: 'board-meta', boardId: id, gridEnabled: payload.gridEnabled, title: updated.title });
  }
  const writesData = !stale && payload.data !== undefined;
  if (writesData) {
    updated.data = payload.data;
    updated.contentRev = contentRevOf(existing) + 1;
    touchedContent = true;
  }
  // A stale save still counts as a use of its source.
  if (payload.data !== undefined && payload.save) {
    updated.recentSaves = recordSave(recentSaves, payload.save, updated.contentRev);
  }
  // The version this save produced, now or when it was first received.
  let savedRev;
  if (writesData) savedRev = updated.contentRev;
  else if (stale && payload.data !== undefined) savedRev = receivedSaveRev(recentSaves, payload.save);
  if (touchedContent && !payload.preserveTimestamp) {
    updated.updatedAt = Date.now();
    if (writesData) updated.contentUpdatedAt = updated.updatedAt;
  }

  await writeJsonAtomic(filePath, updated);
  const meta = toMeta(updated);
  boardsIndex.set(id, meta);
  // Sent inside the board's queue, so versions are announced in order.
  if (writesData) broadcastToBoard(id, { type: 'board-saved', boardId: id, contentRev: updated.contentRev });
  return { meta, savedRev };
}

app.put('/api/boards/:id', async (req, res) => {
  const id = req.params.id;
  if (!isValidId(id)) return res.status(400).json({ error: 'Invalid board ID' });
  // express.json leaves any other type unparsed, so the save would succeed and store nothing.
  const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (contentType !== 'application/json') return res.status(415).json({ error: 'Content-Type must be application/json' });
  if (hasInvalidData(req.body || {})) return res.status(400).json({ error: 'data must be a non-empty object' });
  if (hasInvalidSave(req.body || {})) return res.status(400).json({ error: 'Invalid save number' });
  if (hasInvalidBaseRev(req.body || {})) return res.status(400).json({ error: 'Invalid base version' });
  try {
    const { meta, savedRev, conflict } = await saveBoardUpdate(id, req.body || {});
    if (conflict) return res.status(409).json({ error: 'The board has newer content', board: conflict });
    res.json({ ok: true, board: meta, savedRev });
  } catch (err) {
    if (err.code === 'ENOENT') return res.status(404).json({ error: 'Board not found' });
    sendServerError(res, err, 'Failed to save board');
  }
});

app.post(
  '/api/boards/:id/beacon',
  express.text({ type: '*/*', limit: '50mb' }),
  async (req, res) => {
    const id = req.params.id;
    if (!isValidId(id)) return res.status(400).end();
    try {
      const payload = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
      if (hasInvalidData(payload || {}) || hasInvalidSave(payload || {}) || hasInvalidBaseRev(payload || {})) {
        return res.status(400).end();
      }
      const { conflict } = await saveBoardUpdate(id, payload || {});
      res.status(conflict ? 409 : 204).end();
    } catch (err) {
      if (err.code === 'ENOENT') return res.status(404).end();
      logFailure('Failed to save board', err);
      res.status(500).end();
    }
  }
);

app.post('/api/boards/:id/duplicate', async (req, res) => {
  const id = req.params.id;
  if (!isValidId(id)) return res.status(400).json({ error: 'Invalid board ID' });
  try {
    const raw = await withBoardQueue(id, () => readBoardFile(id));
    // The copy has received no saves of its own, and its content has no earlier versions.
    const { recentSaves: _, contentRev: __, ...source } = JSON.parse(raw);
    const now = Date.now();
    const newId = `b_${now.toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const copy = {
      ...source,
      id: newId,
      title: `${source.title} (Copy)`.slice(0, 80),
      createdAt: now,
      updatedAt: now,
      contentUpdatedAt: now,
    };
    await writeJsonAtomic(path.join(boardsDir, `${newId}.json`), copy);
    const meta = toMeta(copy);
    boardsIndex.set(newId, meta);
    res.status(201).json({ board: meta });
  } catch (err) {
    if (err.code === 'ENOENT') return res.status(404).json({ error: 'Board not found' });
    sendServerError(res, err, 'Failed to duplicate board');
  }
});

// The board leaves the list only once its file is gone.
async function deleteBoard(id) {
  if (await hasBoardFile(id)) {
    try {
      await fsp.unlink(path.join(boardsDir, `${id}.json`));
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
  boardsIndex.delete(id);
  lastViewportByBoard.delete(id);
  if (activeStageBoardId === id) {
    const next = Array.from(boardsIndex.values()).sort((a, b) => b.updatedAt - a.updatedAt)[0];
    setActiveStage(next ? next.id : null);
  }
}

app.delete('/api/boards/:id', async (req, res) => {
  const id = req.params.id;
  if (!isValidId(id)) return res.status(400).json({ error: 'Invalid board ID' });
  try {
    await withBoardQueue(id, () => deleteBoard(id));
    broadcastToBoard(id, { type: 'board-deleted', boardId: id });
    res.json({ ok: true });
  } catch (err) {
    sendServerError(res, err, 'Failed to delete board');
  }
});

app.post(
  '/api/assets',
  express.raw({ type: '*/*', limit: '50mb' }),
  async (req, res) => {
    try {
      const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body || '');
      if (!buf.length) return res.status(400).json({ error: 'Empty asset' });
      const contentType =
        String(req.headers['x-asset-type'] || req.headers['content-type'] || 'application/octet-stream')
          .split(';')[0]
          .trim();
      const hash = await saveAsset(buf, contentType);
      res.status(201).json({ id: hash, url: `/api/assets/${hash}`, contentType });
    } catch (err) {
      sendServerError(res, err, 'Failed to save asset');
    }
  }
);


// Render uploaded PDF into crisp PNG page assets on Mac mini (poppler pdftoppm)
app.post(
  '/api/pdf/render',
  express.raw({ type: '*/*', limit: '100mb' }),
  async (req, res) => {
    let tmpDir;
    try {
      tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'wb-pdf-'));
      const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body || '');
      if (!buf.length) return res.status(400).json({ error: 'Empty PDF file' });

      const pdfPath = path.join(tmpDir, 'input.pdf');
      await fsp.writeFile(pdfPath, buf);

      let totalPages = 1;
      try {
        const { stdout } = await execFileAsync('pdfinfo', [pdfPath], { timeout: 15000 });
        const m = /^Pages:\s+(\d+)/m.exec(stdout);
        if (m) totalPages = Math.max(1, parseInt(m[1], 10));
      } catch {
        // Fallback if pdfinfo fails; pdftoppm will still validate PDF
      }

      const maxPages = 25;
      const fromPage = Math.max(1, parseInt(String(req.query.from || '1'), 10) || 1);
      const requestedTo = parseInt(String(req.query.to || ''), 10);
      const toPage = Number.isFinite(requestedTo) && requestedTo >= fromPage
        ? Math.min(totalPages, fromPage + maxPages - 1, requestedTo)
        : Math.min(totalPages, fromPage + maxPages - 1);
      const dpi = Math.min(220, Math.max(96, parseInt(String(req.query.dpi || '150'), 10) || 150));

      const outPrefix = path.join(tmpDir, 'page');
      await execFileAsync(
        'pdftoppm',
        ['-png', '-r', String(dpi), '-f', String(fromPage), '-l', String(toPage), pdfPath, outPrefix],
        { timeout: 90000 }
      );

      const files = (await fsp.readdir(tmpDir))
        .filter((f) => f.startsWith('page-') && f.endsWith('.png'))
        .sort((a, b) => {
          const na = parseInt(a.replace(/^page-/, '').replace(/\.png$/, ''), 10) || 0;
          const nb = parseInt(b.replace(/^page-/, '').replace(/\.png$/, ''), 10) || 0;
          return na - nb;
        });

      if (files.length === 0) {
        return res.status(400).json({ error: 'Could not render any pages from this PDF' });
      }

      const pages = [];
      for (let i = 0; i < files.length; i++) {
        const pngBuf = await fsp.readFile(path.join(tmpDir, files[i]));
        const width = pngBuf.length >= 24 ? pngBuf.readUInt32BE(16) : 1200;
        const height = pngBuf.length >= 24 ? pngBuf.readUInt32BE(20) : 1600;
        const hash = await saveAsset(pngBuf, 'image/png');
        pages.push({
          pageNumber: fromPage + i,
          id: hash,
          url: `/api/assets/${hash}`,
          width,
          height,
          mimeType: 'image/png',
        });
      }

      res.json({
        ok: true,
        totalPages,
        renderedPages: pages.length,
        truncated: totalPages > toPage,
        pages,
      });
    } catch (err) {
      console.error('[pdf] render failed:', err.message);
      res.status(500).json({ error: 'Failed to parse PDF file (ensure it is a valid unlocked PDF)' });
    } finally {
      if (tmpDir) await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }
);

app.get('/api/assets/:id', async (req, res) => {
  const id = req.params.id;
  if (!isValidId(id)) return res.status(400).end();
  const assetPath = path.join(assetsDir, id);
  const metaPath = path.join(assetsMetaDir, `${id}.json`);
  try {
    if (!(await fsp.stat(assetPath)).isFile()) return res.status(404).end();
    let contentType = 'application/octet-stream';
    if (fs.existsSync(metaPath)) {
      const meta = JSON.parse(await fsp.readFile(metaPath, 'utf8'));
      if (meta.contentType) contentType = meta.contentType;
    }
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    const stream = fs.createReadStream(assetPath);
    stream.on('error', (err) => {
      console.error('[assets] read failed:', err.code || err.name);
      // Once headers are out the status cannot change, so cut the response short.
      if (res.headersSent) return res.destroy();
      res.removeHeader('Cache-Control');
      res.removeHeader('Content-Type');
      res.status(500).end();
    });
    stream.pipe(res);
  } catch (err) {
    if (err.code === 'ENOENT') return res.status(404).end();
    logFailure('Failed to read asset', err);
    res.status(500).end();
  }
});

if (fs.existsSync(distDir)) {
  app.use(
    express.static(distDir, {
      maxAge: '7d',
      setHeaders(res, filePath) {
        if (filePath.endsWith('index.html') || filePath.endsWith('manifest.webmanifest')) {
          res.setHeader('Cache-Control', 'no-cache');
        }
      },
    })
  );
  // A missing build file must not get the home page: the browser would run it as a script.
  app.get(['/assets/*', '/excalidraw-assets/*', '/tldraw-assets/*'], (_req, res) => res.sendStatus(404));
  app.get('*', (_req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(distDir, 'index.html'));
  });
}

// ================= Real-Time WebSocket Hub =================
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 50 * 1024 * 1024 });

function countTvClients() {
  let n = 0;
  for (const client of wss.clients) {
    if (client.readyState === 1 && client.role === 'tv') n++;
  }
  return n;
}

function broadcastAll(payloadObj) {
  const raw = JSON.stringify(payloadObj);
  for (const client of wss.clients) {
    if (client.readyState === 1) client.send(raw);
  }
}

function broadcastTvCount() {
  broadcastAll({ type: 'tv-status', tvClients: countTvClients(), activeStageBoardId });
}

function setActiveStage(boardId) {
  if (!boardId || !boardsIndex.has(boardId)) {
    activeStageBoardId = boardId || null;
  } else {
    activeStageBoardId = boardId;
  }
  const meta = activeStageBoardId ? boardsIndex.get(activeStageBoardId) || null : null;
  broadcastAll({
    type: 'stage-change',
    boardId: activeStageBoardId,
    board: meta,
  });
}

function broadcastToBoard(boardId, payloadObj, senderWs = null) {
  const raw = JSON.stringify(payloadObj);
  for (const client of wss.clients) {
    if (client !== senderWs && client.readyState === 1 && client.boardId === boardId) {
      client.send(raw);
    }
  }
}

// An unhandled 'error' event ends the process. ws already closes the failing
// connection, so only the error code is logged, never message content.
wss.on('error', (err) => {
  console.error('[ws] server error:', err.code || err.name);
});

wss.on('connection', (ws, req) => {
  ws.on('error', (err) => {
    console.error('[ws] connection error:', err.code || err.name);
  });

  const url = new URL(req.url || '/ws', 'http://localhost');
  ws.role = url.searchParams.get('role') === 'tv' ? 'tv' : 'presenter';
  const requested = url.searchParams.get('boardId');
  ws.boardId = requested && isValidId(requested) ? requested : null;
  ws.isAlive = true;

  ws.on('pong', () => {
    ws.isAlive = true;
  });

  const stageMeta = activeStageBoardId ? boardsIndex.get(activeStageBoardId) || null : null;
  ws.send(
    JSON.stringify({
      type: 'welcome',
      activeStageBoardId,
      board: stageMeta,
      tvClients: countTvClients(),
    })
  );

  if (ws.boardId && lastViewportByBoard.has(ws.boardId)) {
    ws.send(JSON.stringify(lastViewportByBoard.get(ws.boardId)));
  }

  if (ws.role === 'tv') {
    broadcastTvCount();
  } else if (ws.boardId && boardsIndex.has(ws.boardId)) {
    setActiveStage(ws.boardId);
  }

  function handleMessage(data) {
    let msg;
    try {
      msg = JSON.parse(typeof data === 'string' ? data : data.toString('utf8'));
    } catch {
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;
    // The client sends null for "no board"; any other non-string is malformed.
    if (msg.boardId != null && typeof msg.boardId !== 'string') return;
    if (typeof msg.boardId === 'string' && !isValidId(msg.boardId)) return;

    if (msg.type === 'join-board') {
      const bid = msg.boardId ?? null;
      ws.boardId = bid;
      if (msg.role === 'tv' || msg.role === 'presenter') {
        const prevRole = ws.role;
        ws.role = msg.role;
        if (prevRole !== ws.role) broadcastTvCount();
      }
      if (ws.role === 'presenter' && bid && boardsIndex.has(bid)) {
        setActiveStage(bid);
      }
      if (bid && lastViewportByBoard.has(bid) && ws.role === 'tv') {
        ws.send(JSON.stringify(lastViewportByBoard.get(bid)));
      }
      return;
    }

    if (msg.type === 'present-board') {
      const bid = msg.boardId;
      if (bid && boardsIndex.has(bid)) {
        setActiveStage(bid);
      }
      return;
    }

    const targetBoard = msg.boardId ?? ws.boardId;
    if (!targetBoard) return;

    if (msg.type === 'viewport') {
      if (ws.role === 'presenter' && activeStageBoardId !== targetBoard && boardsIndex.has(targetBoard)) {
        setActiveStage(targetBoard);
      }
      broadcastToBoard(targetBoard, msg, ws);
      // Stored only after the broadcast has serialized it: each later join serializes it again.
      lastViewportByBoard.set(targetBoard, msg);
      return;
    }

    if (
      msg.type === 'tldraw-diff' ||
      msg.type === 'excalidraw-sync' ||
      msg.type === 'laser'
    ) {
      if (ws.role === 'presenter' && activeStageBoardId !== targetBoard && boardsIndex.has(targetBoard)) {
        setActiveStage(targetBoard);
      }
      broadcastToBoard(targetBoard, msg, ws);
    }
  }

  ws.on('message', (data) => {
    try {
      handleMessage(data);
    } catch (err) {
      console.error('[ws] message failed:', err.name);
    }
  });

  ws.on('close', () => {
    if (ws.role === 'tv') {
      broadcastTvCount();
    }
  });
});

const pingTimer = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 25000);
pingTimer.unref();

wss.on('close', () => clearInterval(pingTimer));

if (import.meta.main) {
  // ws re-emits server errors on wss, where they are only logged; a failed listen must still exit.
  server.once('error', (err) => {
    console.error('[whiteboard] cannot listen:', err.message);
    process.exit(1);
  });
  server.listen(port, '0.0.0.0', () => {
    console.log(`[whiteboard] HTTP + WS listening on http://0.0.0.0:${port} (data: ${dataDir})`);
  });
}

export { app, server, saveBoardUpdate, writeJsonAtomic, mergeAndSaveLibrary };
