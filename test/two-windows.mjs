// Two browser windows on one board: the real boardSave, reconnectSync, boardMerge and api
// modules against the real server. Only the canvas, the storage and the timers are fakes.
// Connections are in memory, so that this also runs in sandboxes that forbid listening.
import http from 'node:http';
import { after } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { connect } from './inject.mjs';
import { fakeStorage } from './board-save.mjs';
import { fetchBoard, updateBoard } from '../src/api.ts';
import { createBoardSaves } from '../src/boardSave.ts';
import { createReconnectSync } from '../src/reconnectSync.ts';
import { applyElements } from '../src/liveApply.ts';


const dataDir = await mkdtemp(path.join(os.tmpdir(), 'wb-windows-'));
process.env.DATA_DIR = dataDir;
// The server logs every request.
console.log = () => {};
const { server } = await import('../server/index.mjs');
const sockets = [];
after(async () => {
  for (const socket of sockets) socket.terminate();
  // A save may still be writing.
  await quiet();
  await rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
});

// Requests that have no answer yet.
let underWay = 0;

// api.ts asks for relative addresses, as in the browser.
globalThis.fetch = (url, options) => {
  underWay += 1;
  return answer(url, options).finally(() => {
    underWay -= 1;
  });
};
const answer = (url, { method = 'GET', headers = {}, body } = {}) =>
  new Promise((resolve, reject) => {
    const request = http.request(
      { method, path: url, headers: { ...headers, connection: 'close' }, createConnection: () => connect(server) },
      (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('error', reject);
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const status = response.statusCode;
          resolve({ status, ok: status >= 200 && status < 300, json: async () => JSON.parse(text) });
        });
      },
    );
    request.on('error', reject);
    request.end(body);
  });

const json = { 'Content-Type': 'application/json' };

export const el = (id, version = 1) => ({ id, version, versionNonce: version * 7, isDeleted: false });
export const drawing = (...elements) => ({ elements, files: {}, appState: { viewBackgroundColor: '#FFFFFF' } });
export const ids = (data) =>
  data.elements
    .filter((element) => !element.isDeleted)
    .map((element) => element.id)
    .sort();

/** Waits for what travels over the connections; a request under way is not given up on. */
export async function until(condition, what = 'the condition') {
  for (let turn = 0; turn < 2000; turn = underWay > 0 ? 0 : turn + 1) {
    if (await condition()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/**
 * Lets everything under way finish: until no request has waited for its answer for a while,
 * however long the server's disk takes.
 */
export async function quiet() {
  for (let calm = 0; calm < 200; calm = underWay > 0 ? 0 : calm + 1) await new Promise((resolve) => setImmediate(resolve));
}

export async function createBoard(...elements) {
  const response = await fetch('/api/boards', { method: 'POST', headers: json, body: '{"type":"excalidraw"}' });
  const { id } = (await response.json()).board;
  await updateBoard(id, { data: drawing(...elements) });
  return id;
}

export const stored = (boardId) => fetchBoard(boardId);

export const page1 = { id: 'page:1', typeName: 'page' };
export const shape = (id, x = 0) => ({ id, typeName: 'shape', parentId: 'page:1', x, props: {} });
const snapshot = (records) => ({ store: Object.fromEntries(records.map((r) => [r.id, r])), schema: { v: 1 } });

export async function createTldrawBoard(...records) {
  const response = await fetch('/api/boards', { method: 'POST', headers: json, body: '{"type":"tldraw"}' });
  const { id } = (await response.json()).board;
  await updateBoard(id, { data: snapshot([page1, ...records]) });
  return id;
}

/** The canvas of an Excalidraw board: it keeps deleted elements, marked as such. */
function drawingCanvas(data) {
  const canvas = { elements: structuredClone(data.elements) };
  const visible = () => canvas.elements.filter((element) => !element.isDeleted);
  const read = () => ({ data: drawing(...visible()), pageCount: 1, itemCount: visible().length });
  const apply = (next) => {
    const given = new Set(next.elements.map((element) => element.id));
    const tombstones = canvas.elements.filter((element) => element.isDeleted && !given.has(element.id));
    canvas.elements = [...next.elements, ...tombstones];
    return read();
  };
  const deleted = () => canvas.elements.filter((element) => element.isDeleted);
  return { canvas, content: { read, apply, deleted } };
}

/** The canvas of a tldraw board: a removed record is just gone. */
function storeCanvas(data) {
  const canvas = { records: new Map(Object.entries(structuredClone(data.store))) };
  const read = () => ({ data: snapshot([...canvas.records.values()]), pageCount: 1, itemCount: canvas.records.size - 1 });
  const apply = (next) => {
    canvas.records = new Map(Object.entries(structuredClone(next.store)));
    return read();
  };
  return { canvas, content: { read, apply } };
}

/** One window with the board open. `send` may stand between the window and the server. */
export async function openWindow(boardId, tabId, { send = updateBoard, storage = fakeStorage(), isTv = false, notified = true, mounted = true, registered = true } = {}) {
  const page = { puts: 0, reads: 0, statuses: [], timers: new Map(), visible: true, beacons: [], connected: true };
  let timerId = 0;
  const first = await fetchBoard(boardId);
  const { type } = first;
  const { canvas, content: editor } = type === 'tldraw' ? storeCanvas(first.data) : drawingCanvas(first.data);
  canvas.idle = Promise.resolve();
  // Changes the editor has made and not reported yet.
  const unreported = [];
  const report = () => unreported.splice(0).forEach((run) => run());
  const content = { ...editor, report, normalize: (data) => data, whenIdle: () => canvas.idle };
  const { read } = content;
  let shown = null;
  const reconnect = createReconnectSync({
    current: () => shown,
    read: (id) => {
      page.reads += 1;
      return fetchBoard(id);
    },
  });
  const saves = createBoardSaves({
    tabId,
    send: (id, payload, options) => {
      page.puts += 1;
      return send(id, payload, options);
    },
    beacon: (id, body) => {
      // As a browser sends a string.
      page.beacons.push(fetch(`/api/boards/${id}/beacon`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body }));
      return true;
    },
    storage,
    now: () => Date.now(),
    setTimer: (run, ms) => {
      timerId += 1;
      page.timers.set(timerId, { run, ms });
      return timerId;
    },
    clearTimer: (id) => void page.timers.delete(id),
    isVisible: () => page.visible,
    notify: () => {},
    onStatus: (id, status) => page.statuses.push(status),
    onSaved: () => {},
    holds: (id) => reconnect.holds(id),
    content: () => (isTv || !mounted ? null : content),
    behind: (id, rev) => reconnect.saved(id, rev),
  });
  const save = saves.board(boardId);
  save.basedOn(first);
  /** The editor offers its content. */
  const register = () => {
    shown = { boardId, type, isTv, content, save };
    reconnect.shown(boardId);
  };
  if (registered) register();
  reconnect.status(true);

  const socket = new WebSocket(`ws://localhost/ws?boardId=${boardId}`, { createConnection: () => connect(server) });
  sockets.push(socket);
  await new Promise((resolve, reject) => socket.once('open', resolve).once('error', reject));
  socket.on('message', (raw) => {
    const message = JSON.parse(raw);
    // Nothing arrives over a connection that is down.
    if (message.type === 'board-saved' && notified && page.connected) reconnect.saved(message.boardId, message.contentRev);
  });

  const change = (edited) =>
    save.change(read(), {
      ids: edited.map((element) => element.id),
      deleted: edited.filter((element) => element.isDeleted),
    });
  /** The user draws or changes elements. */
  const draw = (...elements) => {
    const byId = new Map(elements.map((element) => [element.id, element]));
    canvas.elements = canvas.elements.map((element) => byId.get(element.id) ?? element);
    const known = new Set(canvas.elements.map((element) => element.id));
    canvas.elements.push(...elements.filter((element) => !known.has(element.id)));
    change(elements);
  };
  const erase = (id) => {
    const element = canvas.elements.find((candidate) => candidate.id === id);
    draw({ ...element, version: element.version + 1, isDeleted: true });
  };
  /** The user changes, and removes, records of a tldraw board. */
  const put = (...records) => {
    for (const record of records) canvas.records.set(record.id, record);
    save.change(read(), { ids: records.map((record) => record.id), deleted: [] });
  };
  const remove = (id) => {
    canvas.records.delete(id);
    save.change(read(), { ids: [id], deleted: [{ id }] });
  };
  /** A record the editor has made, and reports only a frame later. */
  const putUnreported = (record) => {
    canvas.records.set(record.id, record);
    unreported.push(() => save.change(read(), { ids: [record.id], deleted: [] }));
  };
  /** Runs the timers that are waiting. */
  const tick = () => {
    const due = [...page.timers.values()];
    page.timers.clear();
    for (const { run } of due) run();
  };
  /** A live scene of another window arrives, as the Excalidraw editor takes it. */
  const hear = (elements) => {
    const unsaved = reconnect.unsaved(boardId);
    if (!unsaved) return;
    canvas.elements = applyElements(canvas.elements, elements, unsaved);
  };

  return {
    put,
    remove,
    putUnreported,
    report,
    register,
    record: (id) => canvas.records.get(id),
    hear,
    page,
    canvas,
    save,
    saves,
    reconnect,
    storage,
    draw,
    erase,
    tick,
    shown: () => ids(drawing(...canvas.elements)),
    // Saves what is waiting, and waits for the answer.
    flush: () => save.flush(),
    disconnect: () => {
      page.connected = false;
      reconnect.status(false);
    },
    connect: () => {
      page.connected = true;
      reconnect.status(true);
    },
  };
}
