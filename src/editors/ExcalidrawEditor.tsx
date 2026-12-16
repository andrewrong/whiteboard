import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Excalidraw } from '@excalidraw/excalidraw';
import {
  fetchExcalidrawLibrary,
  importExcalidrawLibraryUrl,
  saveExcalidrawLibrary,
  type RenderedPdfPage,
} from '../api';
import { realtime } from '../realtime';
import { LaserOverlay } from '../components/LaserOverlay';
import { LibraryModal } from '../components/LibraryModal';

interface ExcalidrawEditorProps {
  boardId: string;
  initialData: any;
  isTvViewer: boolean;
  palmRejection: boolean;
  gridEnabled: boolean;
  libraryModalOpen?: boolean;
  onCloseLibraryModal?: () => void;
  onToast?: (msg: string) => void;
  onAutoActivatePen: () => void;
  onChangeSnapshot: (snapshot: any, pageCount: number, itemCount: number) => void;
  registerFlushGetter: (getter: () => { data: any; pageCount: number; itemCount: number } | null) => void;
  registerPdfInserter?: (fn: ((pages: RenderedPdfPage[], fileName: string) => Promise<void>) | null) => void;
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
  palmRejection,
  gridEnabled,
  libraryModalOpen = false,
  onCloseLibraryModal,
  onToast,
  onAutoActivatePen,
  onChangeSnapshot,
  registerFlushGetter,
  registerPdfInserter,
}: ExcalidrawEditorProps) {
  const apiRef = useRef<any>(null);
  const [apiReady, setApiReady] = useState(false);
  const latestPayloadRef = useRef<{ data: any; pageCount: number; itemCount: number } | null>(null);
  const lastFingerprintRef = useRef<string>('');
  const mountedReadyRef = useRef(false);
  const applyingRemoteRef = useRef(false);
  const hydratingLibraryRef = useRef(false);
  const lastSyncSentAtRef = useRef(0);
  const lastLaserSentAtRef = useRef(0);
  const libSaveTimerRef = useRef<number | null>(null);

  useEffect(() => {
    mountedReadyRef.current = false;
    const t = setTimeout(() => {
      mountedReadyRef.current = true;
    }, 250);
    return () => clearTimeout(t);
  }, [boardId]);

  useEffect(() => {
    registerFlushGetter(() => (isTvViewer ? null : latestPayloadRef.current));
    return () => registerFlushGetter(() => null);
  }, [registerFlushGetter, isTvViewer]);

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
    if (!apiReady || !apiRef.current || isTvViewer) return;
    let cancelled = false;

    const loadAndCheckHash = async () => {
      hydratingLibraryRef.current = true;
      try {
        const savedItems = await fetchExcalidrawLibrary();
        if (!cancelled && apiRef.current && savedItems.length > 0) {
          await apiRef.current.updateLibrary({
            libraryItems: savedItems,
            merge: false,
          });
        }

        const hash = window.location.hash || '';
        if (hash.includes('addLibrary=')) {
          const params = new URLSearchParams(hash.replace(/^#/, ''));
          const libUrl = params.get('addLibrary');
          window.history.replaceState(null, '', window.location.pathname + window.location.search);
          if (libUrl) {
            const res = await importExcalidrawLibraryUrl(libUrl);
            if (!cancelled && apiRef.current) {
              await apiRef.current.updateLibrary({
                libraryItems: res.libraryItems,
                merge: false,
                openLibraryMenu: true,
              });
              onToast?.(`Installed ${res.importedCount} library items`);
            }
          }
        }
      } catch (err: any) {
        onToast?.(err?.message || 'Failed to import library');
      } finally {
        setTimeout(() => {
          hydratingLibraryRef.current = false;
        }, 200);
      }
    };

    loadAndCheckHash();

    const onHashChange = () => {
      if ((window.location.hash || '').includes('addLibrary=')) {
        loadAndCheckHash();
      }
    };
    window.addEventListener('hashchange', onHashChange);
    return () => {
      cancelled = true;
      window.removeEventListener('hashchange', onHashChange);
    };
  }, [apiReady, boardId, isTvViewer, onToast]);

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

  // Receive remote Excalidraw scene, auto-fit on TV, & library updates
  useEffect(() => {
    const unsub = realtime.subscribe((msg) => {
      const api = apiRef.current;
      if (!api) return;

      if (msg.type === 'library-updated' && !isTvViewer) {
        fetchExcalidrawLibrary().then((items) => {
          if (apiRef.current) {
            hydratingLibraryRef.current = true;
            apiRef.current.updateLibrary({ libraryItems: items, merge: false }).finally(() => {
              setTimeout(() => {
                hydratingLibraryRef.current = false;
              }, 150);
            });
          }
        });
        return;
      }

      if (msg.boardId !== boardId) return;

      if (msg.type === 'excalidraw-sync') {
        applyingRemoteRef.current = true;
        if (msg.files && Object.keys(msg.files).length > 0 && api.addFiles) {
          api.addFiles(Object.values(msg.files));
        }
        const nextAppState: any = {};
        if (msg.appState?.viewBackgroundColor) {
          nextAppState.viewBackgroundColor = msg.appState.viewBackgroundColor;
        }
        const nextElements = msg.elements || [];
        api.updateScene({
          elements: nextElements,
          appState: nextAppState,
        });
        if (isTvViewer && nextElements.length > 0) {
          // Always keep 100% of drawn elements cleanly framed inside 16:9 TV Bro without edge clipping!
          api.scrollToContent?.(nextElements, {
            fitToViewport: true,
            viewportZoomFactor: 0.92,
          });
        }
        setTimeout(() => {
          applyingRemoteRef.current = false;
        }, 30);
      } else if (msg.type === 'board-meta' && typeof msg.gridEnabled === 'boolean') {
        api.updateScene({ appState: { gridSize: msg.gridEnabled ? 20 : null } });
      }
    });
    return unsub;
  }, [boardId, isTvViewer]);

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
    const savedBg = initialData?.appState?.viewBackgroundColor || '#FFFFFF';

    lastFingerprintRef.current = JSON.stringify(
      savedElements.map((el: any) => [el.id, el.version])
    );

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
      if (isTvViewer || hydratingLibraryRef.current) return;
      if (libSaveTimerRef.current) {
        window.clearTimeout(libSaveTimerRef.current);
      }
      libSaveTimerRef.current = window.setTimeout(() => {
        saveExcalidrawLibrary(items).catch(() => {});
      }, 400);
    },
    [isTvViewer]
  );

  const handleChange = useCallback(
    (elements: readonly any[], appState: any, files: any) => {
      if (!mountedReadyRef.current || isTvViewer || applyingRemoteRef.current) return;
      const visibleElements = elements.filter((el) => !el.isDeleted);

      const now = performance.now();
      if (now - lastSyncSentAtRef.current >= 55) {
        lastSyncSentAtRef.current = now;
        const usedIds = new Set(visibleElements.filter((el) => el.fileId).map((el) => el.fileId));
        const activeFiles: Record<string, any> = {};
        if (files) {
          for (const [fid, fdata] of Object.entries(files)) {
            if (usedIds.has(fid)) activeFiles[fid] = fdata;
          }
        }
        realtime.send({
          type: 'excalidraw-sync',
          boardId,
          elements: visibleElements,
          files: activeFiles,
          appState: {
            viewBackgroundColor: appState?.viewBackgroundColor || '#FFFFFF',
          },
        });
      }

      const fp =
        JSON.stringify(visibleElements.map((el) => [el.id, el.version])) +
        `|bg:${appState?.viewBackgroundColor || ''}`;
      if (fp === lastFingerprintRef.current) return;
      lastFingerprintRef.current = fp;

      const usedFileIds = new Set(
        visibleElements.filter((el) => el.fileId).map((el) => el.fileId)
      );
      const compactFiles: Record<string, any> = {};
      if (files) {
        for (const [fid, fdata] of Object.entries(files)) {
          if (usedFileIds.has(fid)) {
            compactFiles[fid] = fdata;
          }
        }
      }

      const snapshot = {
        elements: visibleElements,
        appState: {
          viewBackgroundColor: appState?.viewBackgroundColor || '#FFFFFF',
        },
        files: compactFiles,
      };

      const payload = {
        data: snapshot,
        pageCount: 1,
        itemCount: visibleElements.length,
      };
      latestPayloadRef.current = payload;
      onChangeSnapshot(snapshot, 1, visibleElements.length);
    },
    [boardId, isTvViewer, onChangeSnapshot]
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
        viewModeEnabled={isTvViewer}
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
            if (apiRef.current) {
              hydratingLibraryRef.current = true;
              apiRef.current
                .updateLibrary({
                  libraryItems,
                  merge: false,
                  openLibraryMenu: true,
                })
                .finally(() => {
                  setTimeout(() => {
                    hydratingLibraryRef.current = false;
                  }, 200);
                });
            }
            onToast?.(message);
          }}
        />
      )}
    </div>
  );
}
