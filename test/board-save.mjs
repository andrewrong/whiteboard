// A boardSave wired to a fake server, beacon, storage, clock and timers.
import { createBoardSaves } from '../src/boardSave.ts';

// Lets pending promises finish.
export const settle = () => new Promise(setImmediate);

export const key = (boardId, tabId = 'tab-a') => `wb_offline_backup_${boardId}:${tabId}`;

export function fakeStorage() {
  const map = new Map();
  return {
    map,
    full: false,
    get length() {
      return map.size;
    },
    key: (index) => [...map.keys()][index] ?? null,
    getItem: (name) => map.get(name) ?? null,
    setItem(name, value) {
      if (this.full) throw new Error('injected: quota exceeded');
      map.set(name, value);
    },
    removeItem: (name) => void map.delete(name),
  };
}

export function setup({ tabId = 'tab-a', storage = fakeStorage(), ...extra } = {}) {
  const world = {
    storage,
    time: 1000,
    sends: [],
    beacons: [],
    beaconAccepts: true,
    visible: true,
    notices: [],
    statuses: [],
    saved: [],
    timers: new Map(),
  };
  let timerId = 0;
  const saves = createBoardSaves({
    tabId,
    // The save number is kept apart, so that `payload` holds just the changed fields.
    send: (boardId, { save, ...payload }, options) =>
      new Promise((resolve, reject) => {
        world.sends.push({
          boardId,
          payload,
          save,
          keepalive: options?.keepalive === true,
          backupAtSend: JSON.parse(storage.getItem(key(boardId, tabId)) ?? 'null'),
          ok: async (updatedAt = world.time) => {
            resolve({ id: boardId, updatedAt });
            await settle();
          },
          fail: async () => {
            reject(new Error('injected: save failed'));
            await settle();
          },
        });
      }),
    beacon: (boardId, body) => {
      world.beacons.push({ boardId, body, backupAtSend: JSON.parse(storage.getItem(key(boardId, tabId)) ?? 'null') });
      return world.beaconAccepts;
    },
    storage,
    now: () => world.time,
    setTimer: (run) => {
      timerId += 1;
      world.timers.set(timerId, run);
      return timerId;
    },
    clearTimer: (id) => void world.timers.delete(id),
    isVisible: () => world.visible,
    notify: (message) => world.notices.push(message),
    onStatus: (boardId, status) => world.statuses.push(status),
    onSaved: (meta) => world.saved.push(meta),
    ...extra,
  });
  // Fires the debounce timers.
  const tick = async () => {
    const due = [...world.timers.values()];
    world.timers.clear();
    for (const run of due) run();
    await settle();
  };
  const backup = (boardId, tab = tabId) => JSON.parse(storage.getItem(key(boardId, tab)) ?? 'null');
  return { world, saves, tick, backup };
}
