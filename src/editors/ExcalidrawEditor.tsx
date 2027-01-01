import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Excalidraw } from '@excalidraw/excalidraw';
import {
  backupStorage,
  fetchExcalidrawLibrary,
  importExcalidrawLibraryUrl,
  saveExcalidrawLibrary,
  type RenderedPdfPage,
} from '../api';
import { createLibrarySync } from '../librarySync';
import { claimTabId } from '../tabId';
import { applyElements, BACKGROUND_ID, createEditTracker, elementsInHand } from '../liveApply';
import { createPointerIdle } from '../pointerIdle';
import { applyRemoteScene } from '../remoteScene';
import type { BoardEdit } from '../boardSave';
import type { RegisterContent } from '../reconnectSync';
import { compactScene, createSceneBroadcast, sceneFingerprint, type Scene } from '../sceneBroadcast';
import { realtime } from '../realtime';
import { LaserOverlay } from '../components/LaserOverlay';
import { LibraryModal } from '../components/LibraryModal';

interface ExcalidrawEditorProps {
  boardId: string;
  initialData: any;
  isTvViewer: boolean;
  /** The board was deleted elsewhere: it is only shown. */
  readOnly?: boolean;
  palmRejection: boolean;
  gridEnabled: boolean;
  libraryModalOpen?: boolean;
  onCloseLibraryModal?: () => void;
  onToast?: (msg: string) => void;
  onAutoActivatePen: () => void;
  onChangeSnapshot: (snapshot: any, pageCount: number, itemCount: number, edit?: BoardEdit) => void;
  registerPdfInserter?: (fn: ((pages: RenderedPdfPage[], fileName: string) => Promise<void>) | null) => void;
  registerContent: RegisterContent;
  /** See `unsaved` of the reconnect sync. */
  unsavedIds: (boardId: string, arriving?: readonly string[]) => ReadonlySet<string> | null;
}

const DEFAULT_BACKGROUND = '#FFFFFF';

/** The scene of saved content. */
function sceneOfData(data: any): Scene<any, any> {
  return compactScene<any, any>(
    Array.isArray(data?.elements) ? data.elements : [],
    data?.files,
    data?.appState?.viewBackgroundColor || DEFAULT_BACKGROUND
  );
}

function readScene(api: any): Scene<any, any> {
  return compactScene<any, any>(
    api.getSceneElements(),
    api.getFiles(),
    api.getAppState().viewBackgroundColor || DEFAULT_BACKGROUND
  );
}

/** The scene with its deleted elements, as the other windows are sent it. */
function withDeleted(scene: Scene<any, any>, elements: readonly any[]): Scene<any, any> {
  return { ...scene, elements };
}

/** A scene as it is saved. */
function snapshotOf({ elements, files, background }: Scene<any, any>) {
  // Copies: Excalidraw changes its elements in place, and what was saved must stay as it was.
  const data = { elements: elements.map((element) => ({ ...element })), appState: { viewBackgroundColor: background }, files };
  return { data, pageCount: 1, itemCount: elements.length };
}

async function fetchUrlAsDataUrl(url: string): Promise<string> {
  const res = await fetch(url);
  const blob = await res.blob();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(String(reader.result || ''));
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

export default function ExcalidrawEditor({
  boardId,
  initialData,
  isTvViewer,
  readOnly = false,
  palmRejection,
  gridEnabled,
  libraryModalOpen = false,
  onCloseLibraryModal,
  onToast,
  onAutoActivatePen,
  onChangeSnapshot,
  registerPdfInserter,
  registerContent,
  unsavedIds,
}: ExcalidrawEditorProps) {
  const apiRef = useRef<any>(null);
  const [apiReady, setApiReady] = useState(false);
  // The content last saved or taken from elsewhere.
  const savedFingerprintRef = useRef<string>('');
  const trackerRef = useRef(createEditTracker([], DEFAULT_BACKGROUND));
  const broadcastRef = useRef<ReturnType<typeof createSceneBroadcast<any, any>> | null>(null);
  const mountedReadyRef = useRef(false);
  const applyingRef = useRef(false);
  const lastLaserSentAtRef = useRef(0);
  const librarySyncRef = useRef<ReturnType<typeof createLibrarySync<any>> | null>(null);
  // Read through a ref so that a new callback does not restart the library sync.
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;

  useEffect(() => {
    mountedReadyRef.current = false;
    const t = setTimeout(() => {
      mountedReadyRef.current = true;
    }, 250);
    return () => clearTimeout(t);
  }, [boardId]);

  // Register PDF page importer for Excalidraw: stacks locked pages cleanly & fits viewport
  useEffect(() => {
    if (!registerPdfInserter || isTvViewer) return;

    const insertPdfPages = async (pages: RenderedPdfPage[]) => {
      const api = apiRef.current;
      if (!api || pages.length === 0) return;

      const existing = (api.getSceneElements?.() || []).filter((el: any) => !el.isDeleted);
      // Place imported PDF cleanly below existing content (or at origin if empty)
      let startX = 0;
      let cursorY = 0;
      if (existing.length > 0) {
        let minX = Infinity;
        let maxY = -Infinity;
        for (const el of existing) {
          if (typeof el.x === 'number' && el.x < minX) minX = el.x;
          const bottom = (el.y || 0) + (el.height || 0);
          if (bottom > maxY) maxY = bottom;
        }
        startX = Number.isFinite(minX) ? minX : 0;
        cursorY = Number.isFinite(maxY) ? maxY + 60 : 0;
      }

      const filesToAdd: any[] = [];
      const newElements: any[] = [];
      const now = Date.now();

      for (const pg of pages) {
        const dataURL = await fetchUrlAsDataUrl(pg.url);
        const fileId = `pdf_${pg.id}_${pg.pageNumber}`;
        filesToAdd.push({
          id: fileId,
          dataURL,
          mimeType: pg.mimeType || 'image/png',
          created: now,
          lastRetrieved: now,
        });

        const targetW = Math.min(840, pg.width);
        const targetH = Math.round((pg.height / Math.max(1, pg.width)) * targetW);
        newElements.push({
          type: 'image',
          id: `pdfel_${now.toString(36)}_${pg.pageNumber}_${Math.random().toString(36).slice(2, 6)}`,
          x: startX,
          y: cursorY,
          width: targetW,
          height: targetH,
          angle: 0,
          strokeColor: 'transparent',
          backgroundColor: 'transparent',
          fillStyle: 'solid',
          strokeWidth: 1,
          strokeStyle: 'solid',
          roughness: 0,
          opacity: 100,
          groupIds: [],
          frameId: null,
          roundness: null,
          seed: Math.floor(Math.random() * 1e9),
          version: 1,
          versionNonce: Math.floor(Math.random() * 1e9),
          isDeleted: false,
          boundElements: null,
          updated: now,
          link: null,
          locked: true,
          fileId,
          status: 'saved',
          scale: [1, 1],
        });

        cursorY += targetH + 40;
      }

      api.addFiles(filesToAdd);
      const merged = [...existing, ...newElements];
      api.updateScene({ elements: merged });
      setTimeout(() => {
        api.scrollToContent?.(newElements.slice(0, 1), {
          fitToViewport: true,
          viewportZoomFactor: 0.9,
        });
      }, 60);
    };

    registerPdfInserter(insertPdfPages);
    return () => registerPdfInserter(null);
  }, [registerPdfInserter, isTvViewer]);

  // Auto-fit entire Excalidraw scene cleanly on TV Bro Stage Mode!
  useEffect(() => {
    if (!apiReady || !apiRef.current || !isTvViewer) return;
    const fitTimer = setTimeout(() => {
      const api = apiRef.current;
      if (!api) return;
      const elems = (api.getSceneElements?.() || []).filter((el: any) => !el.isDeleted);
      if (elems.length > 0) {
        api.scrollToContent?.(elems, { fitToViewport: true, viewportZoomFactor: 0.92 });
      }
    }, 150);
    return () => clearTimeout(fitTimer);
  }, [apiReady, boardId, isTvViewer]);

  // Load saved library items + handle #addLibrary=... redirects
  useEffect(() => {
    const api = apiRef.current;
    if (!apiReady || !api || isTvViewer) return;
    let cancelled = false;
    const sync = createLibrarySync<any>({
      fetchItems: fetchExcalidrawLibrary,
      saveItems: saveExcalidrawLibrary,
      applyItems: async (update, { openMenu }) => {
        await api.updateLibrary({ libraryItems: update, merge: false, openLibraryMenu: openMenu });
      },
      notify: (message) => onToastRef.current?.(message),
      backup: { storage: backupStorage, tabId: claimTabId() },
    });
    librarySyncRef.current = sync;

    const importFromHash = async () => {
      const hash = window.location.hash || '';
      if (!hash.includes('addLibrary=')) return;
      const params = new URLSearchParams(hash.replace(/^#/, ''));
      const libUrl = params.get('addLibrary');
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
      if (!libUrl) return;
      try {
        await sync.flush();
        const res = await importExcalidrawLibraryUrl(libUrl);
        if (cancelled) return;
        await sync.replace(res.libraryItems, { openMenu: true });
        onToastRef.current?.(`Installed ${res.importedCount} library items`);
      } catch (err: unknown) {
        onToastRef.current?.((err instanceof Error && err.message) || 'Failed to import library');
      }
    };

    // refresh() never rejects, so a failed load does not skip the import.
    void sync.refresh().then(importFromHash);

    const onHashChange = () => {
      if ((window.location.hash || '').includes('addLibrary=')) {
        void sync.refresh().then(importFromHash);
      }
    };
    window.addEventListener('hashchange', onHashChange);
    return () => {
      cancelled = true;
      sync.dispose();
      window.removeEventListener('hashchange', onHashChange);
    };
  }, [apiReady, boardId, isTvViewer]);

  useEffect(() => {
    if (apiRef.current) {
      apiRef.current.updateScene({
        appState: {
          penMode: isTvViewer ? false : palmRejection,
          gridSize: gridEnabled ? 20 : null,
        },
      });
    }
  }, [palmRejection, gridEnabled, isTvViewer]);

  // Shows a scene from elsewhere: it is neither saved nor sent back.
  const showScene = useCallback(
    (api: any, elements: readonly any[], files: Record<string, any>, background: string | undefined) => {
      applyingRef.current = true;
      try {
        if (Object.keys(files).length > 0) api.addFiles(Object.values(files));
        // Deleted elements stay marked: they are what keeps them deleted in a merge.
        const given = new Set(elements.map((element) => element.id));
        const all = [
          ...elements,
          ...api.getSceneElementsIncludingDeleted().filter((el: any) => el.isDeleted && !given.has(el.id)),
        ];
        // The view and the selection are not part of the update, so they stay as they are.
        applyRemoteScene(api, { elements: all, appState: background ? { viewBackgroundColor: background } : {} });
        const visible = all.filter((el: any) => !el.isDeleted);
        if (isTvViewer && visible.length > 0) {
          // Always keep 100% of drawn elements cleanly framed inside 16:9 TV Bro without edge clipping!
          api.scrollToContent?.(visible, { fitToViewport: true, viewportZoomFactor: 0.92 });
        }
        const shown = compactScene<any, any>(
          api.getSceneElements(),
          { ...api.getFiles(), ...files },
          background ?? (api.getAppState().viewBackgroundColor || DEFAULT_BACKGROUND)
        );
        savedFingerprintRef.current = sceneFingerprint(shown);
        const marked = api.getSceneElementsIncludingDeleted();
        trackerRef.current.applied(marked, shown.background);
        broadcastRef.current?.applied(withDeleted(shown, marked));
        return shown;
      } finally {
        applyingRef.current = false;
      }
    },
    [isTvViewer]
  );

  // Send this window's scene to the others. A layout effect, so that its cleanup runs before
  // Excalidraw unmounts and no timer can read the scene it then empties.
  useLayoutEffect(() => {
    const api = apiRef.current;
    if (!apiReady || !api || isTvViewer) return;
    const broadcast = createSceneBroadcast<any, any>({
      initial: sceneOfData(initialData),
      read: () => withDeleted(readScene(api), api.getSceneElementsIncludingDeleted()),
      send: ({ elements, files, background }) =>
        realtime.send({
          type: 'excalidraw-sync',
          boardId,
          elements,
          files,
          appState: { viewBackgroundColor: background },
        }),
      now: () => performance.now(),
      setTimer: (run, ms) => window.setTimeout(run, ms),
      clearTimer: (id) => window.clearTimeout(id),
    });
    broadcastRef.current = broadcast;
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') broadcast.flush();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pagehide', broadcast.flush);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pagehide', broadcast.flush);
      broadcast.close();
      broadcastRef.current = null;
    };
    // `initialData` is what the editor opened with; a new board is a new editor.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [apiReady, boardId, isTvViewer]);

  // Offer the content to be replaced by the server's after a reconnect
  useEffect(() => {
    const api = apiRef.current;
    if (!apiReady || !api) return;
    const pointers = createPointerIdle(
      window,
      (run) => window.setTimeout(run, 50),
      () => elementsInHand(api.getAppState()).length > 0
    );
    const unregister = registerContent(boardId, 'excalidraw', {
      read: () => snapshotOf(readScene(api)),
      report: () => handleChangeRef.current(api.getSceneElementsIncludingDeleted(), api.getAppState(), api.getFiles()),
      apply: (data) => {
        const { elements, files, background } = sceneOfData(data);
        // Copies: the saved content they come from is kept as the base of the next merge.
        const copies = elements.map((element) => ({ ...element }));
        return snapshotOf(showScene(api, copies, files, background));
      },
      normalize: (data) => data,
      whenIdle: pointers.whenIdle,
      deleted: () => api.getSceneElementsIncludingDeleted().filter((el: any) => el.isDeleted),
    });
    return () => {
      unregister();
      pointers.dispose();
    };
  }, [apiReady, boardId, registerContent, showScene]);

  const handleChange = useCallback(
    (elements: readonly any[], appState: any, files: any) => {
      if (!mountedReadyRef.current || isTvViewer || applyingRef.current) return;
      const scene = compactScene<any, any>(elements, files, appState?.viewBackgroundColor || DEFAULT_BACKGROUND);
      broadcastRef.current?.changed(withDeleted(scene, elements));

      const fingerprint = sceneFingerprint(scene);
      if (fingerprint === savedFingerprintRef.current) return;
      savedFingerprintRef.current = fingerprint;

      const { data, pageCount, itemCount } = snapshotOf(scene);
      onChangeSnapshot(data, pageCount, itemCount, trackerRef.current.edited(elements, scene.background));
    },
    [isTvViewer, onChangeSnapshot]
  );
  // Read through a ref so that a new callback does not resubscribe to live messages.
  const handleChangeRef = useRef(handleChange);
  handleChangeRef.current = handleChange;

  // Takes another window's scene, element by element, leaving what is unsaved here alone.
  const receiveLive = useCallback(
    (api: any, msg: any) => {
      // A change Excalidraw has not reported yet counts as unsaved too.
      handleChangeRef.current(api.getSceneElementsIncludingDeleted(), api.getAppState(), api.getFiles());
      const unsaved = unsavedIds(boardId);
      if (!unsaved) return;
      // Nor is what the user is drawing or editing this moment replaced.
      const held = new Set(unsaved);
      for (const element of elementsInHand(api.getAppState())) held.add(element.id);
      const elements = applyElements<any>(api.getSceneElementsIncludingDeleted(), msg.elements || [], held);
      const background = held.has(BACKGROUND_ID) ? undefined : msg.appState?.viewBackgroundColor;
      showScene(api, elements, msg.files || {}, background);
    },
    [boardId, unsavedIds, showScene]
  );

  // Receive remote Excalidraw scene, auto-fit on TV, & library updates
  useEffect(() => {
    const unsub = realtime.subscribe((msg) => {
      const api = apiRef.current;
      if (!api) return;

      if (msg.type === 'library-updated' && !isTvViewer) {
        void librarySyncRef.current?.refresh();
        return;
      }

      if (msg.boardId !== boardId) return;

      if (msg.type === 'excalidraw-sync') {
        receiveLive(api, msg);
      } else if (msg.type === 'board-meta' && typeof msg.gridEnabled === 'boolean') {
        api.updateScene({ appState: { gridSize: msg.gridEnabled ? 20 : null } });
      }
    });
    return unsub;
  }, [boardId, isTvViewer, receiveLive]);

  useEffect(() => {
    if (isTvViewer) return;

    const onPointerDown = (e: PointerEvent) => {
      if (e.pointerType === 'pen') {
        if (apiRef.current) {
          const st = apiRef.current.getAppState?.();
          if (st && !st.penMode) {
            apiRef.current.updateScene({ appState: { penMode: true } });
          }
        }
        onAutoActivatePen();
      }
    };

    const onPointerMove = (e: PointerEvent) => {
      const api = apiRef.current;
      if (!api) return;
      const st = api.getAppState?.();
      const isLaser = st?.activeTool?.type === 'laser' && (e.buttons > 0 || e.pressure > 0);
      if (!isLaser) return;
      const now = performance.now();
      if (now - lastLaserSentAtRef.current < 28) return;
      lastLaserSentAtRef.current = now;
      realtime.send({
        type: 'laser',
        boardId,
        active: true,
        mode: 'laser',
        rx: e.clientX / Math.max(1, window.innerWidth),
        ry: e.clientY / Math.max(1, window.innerHeight),
      });
    };

    const onPointerUp = () => {
      realtime.send({ type: 'laser', boardId, active: false });
    };

    window.addEventListener('pointerdown', onPointerDown, { capture: true, passive: true });
    window.addEventListener('pointermove', onPointerMove, { capture: true, passive: true });
    window.addEventListener('pointerup', onPointerUp, { capture: true, passive: true });
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, { capture: true });
      window.removeEventListener('pointermove', onPointerMove, { capture: true });
      window.removeEventListener('pointerup', onPointerUp, { capture: true });
    };
  }, [boardId, isTvViewer, onAutoActivatePen]);

  const preparedInitialData = useMemo(() => {
    const savedElements = Array.isArray(initialData?.elements) ? initialData.elements : [];
    const savedFiles = initialData?.files || {};
    const savedBg = initialData?.appState?.viewBackgroundColor || DEFAULT_BACKGROUND;

    savedFingerprintRef.current = sceneFingerprint(sceneOfData(initialData));
    trackerRef.current = createEditTracker(savedElements, savedBg);

    return {
      elements: savedElements,
      files: savedFiles,
      appState: {
        viewBackgroundColor: savedBg,
        viewModeEnabled: isTvViewer,
        zenModeEnabled: isTvViewer,
        penMode: isTvViewer ? false : palmRejection,
        gridSize: gridEnabled ? 20 : null,
        currentItemStrokeWidth: 2,
        activeTool: isTvViewer
          ? { type: 'hand', customType: null, locked: false, lastActiveTool: null }
          : { type: 'freedraw', customType: null, locked: true, lastActiveTool: null },
      },
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [boardId, isTvViewer]);

  const handleLibraryChange = useCallback(
    (items: readonly any[]) => {
      if (!isTvViewer) librarySyncRef.current?.onChange(items);
    },
    [isTvViewer]
  );

  return (
    <div className={`canvas-mount excalidraw-host ${isTvViewer ? 'tv-readonly-excalidraw' : ''}`}>
      <Excalidraw
        key={`${boardId}-${isTvViewer ? 'tv' : 'edit'}`}
        excalidrawAPI={(api: any) => {
          apiRef.current = api;
          setApiReady(Boolean(api));
        }}
        langCode="en"
        viewModeEnabled={isTvViewer || readOnly}
        zenModeEnabled={isTvViewer}
        initialData={preparedInitialData as any}
        onChange={handleChange}
        onLibraryChange={handleLibraryChange}
        UIOptions={{
          canvasActions: {
            loadScene: false,
            saveToActiveFile: false,
          },
        }}
      />
      {isTvViewer && <LaserOverlay boardId={boardId} />}
      {!isTvViewer && (
        <LibraryModal
          open={libraryModalOpen}
          onClose={() => onCloseLibraryModal?.()}
          onImported={(libraryItems, message) => {
            void librarySyncRef.current?.replace(libraryItems, { openMenu: true });
            onToast?.(message);
          }}
        />
      )}
    </div>
  );
}
