import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  fetchLibraryCatalog,
  importExcalidrawLibraryData,
  importExcalidrawLibraryUrl,
  type LibraryCatalogEntry,
} from '../api';
import { flushLibrary } from '../librarySync';
import { SearchIcon } from '../icons';

interface LibraryModalProps {
  open: boolean;
  onClose: () => void;
  onImported: (libraryItems: any[], message: string) => void;
}

export function LibraryModal({ open, onClose, onImported }: LibraryModalProps) {
  const [catalog, setCatalog] = useState<LibraryCatalogEntry[]>([]);
  const [loadingCatalog, setLoadingCatalog] = useState(false);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [customUrl, setCustomUrl] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open || catalog.length > 0) return;
    setLoadingCatalog(true);
    setCatalogError(null);
    fetchLibraryCatalog()
      .then((items) => setCatalog(items))
      .catch((err: any) => setCatalogError(err?.message || 'Could not load online catalog'))
      .finally(() => setLoadingCatalog(false));
  }, [open, catalog.length]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return catalog.slice(0, 60);
    return catalog
      .filter(
        (c) =>
          c.name.toLowerCase().includes(q) ||
          c.description.toLowerCase().includes(q) ||
          c.author.toLowerCase().includes(q)
      )
      .slice(0, 60);
  }, [catalog, search]);

  if (!open) return null;

  async function handleInstallUrl(url: string, label: string, idKey: string) {
    if (busyId) return;
    setBusyId(idKey);
    setStatusMsg(null);
    try {
      await flushLibrary();
      const res = await importExcalidrawLibraryUrl(url);
      const msg = `Installed "${label}" (${res.importedCount} shapes)`;
      setStatusMsg({ kind: 'ok', text: msg });
      onImported(res.libraryItems, msg);
    } catch (err: any) {
      setStatusMsg({ kind: 'err', text: err?.message || 'Import failed' });
    } finally {
      setBusyId(null);
    }
  }

  async function handleFileSelect(e: React.ChangeEvent<HTMLInputElement>) {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    setBusyId('file');
    setStatusMsg(null);
    try {
      let latestItems: any[] = [];
      let totalImported = 0;
      // Once, before the first file: the editor does not have the earlier files' items until the end.
      await flushLibrary();
      for (const file of Array.from(files)) {
        const text = await file.text();
        const parsed = JSON.parse(text);
        const res = await importExcalidrawLibraryData(parsed);
        latestItems = res.libraryItems;
        totalImported += res.importedCount;
      }
      const msg = `Imported ${totalImported} shapes from file`;
      setStatusMsg({ kind: 'ok', text: msg });
      onImported(latestItems, msg);
    } catch (err: any) {
      setStatusMsg({ kind: 'err', text: err?.message || 'Invalid .excalidrawlib file' });
    } finally {
      setBusyId(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  }

  return (
    <div className="lib-backdrop" onClick={onClose}>
      <div
        className="lib-panel"
        role="dialog"
        aria-label="Excalidraw Shape Libraries"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="lib-header">
          <div>
            <h2 className="lib-title">Excalidraw Libraries</h2>
            <p className="lib-subtitle">
              One-tap install saved permanently to Mac mini & shared across all boards
            </p>
          </div>
          <button type="button" className="btn btn-compact" onClick={onClose}>
            Done
          </button>
        </div>

        <div className="lib-import-bar">
          <form
            className="lib-url-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (customUrl.trim()) {
                handleInstallUrl(customUrl.trim(), 'Custom Library', 'custom-url').then(() =>
                  setCustomUrl('')
                );
              }
            }}
          >
            <input
              type="text"
              placeholder="Paste .excalidrawlib URL or #addLibrary link…"
              value={customUrl}
              onChange={(e) => setCustomUrl(e.target.value)}
            />
            <button
              type="submit"
              className="btn btn-secondary btn-compact"
              disabled={!customUrl.trim() || busyId !== null}
            >
              {busyId === 'custom-url' ? 'Importing…' : 'Import URL'}
            </button>
          </form>

          <input
            ref={fileInputRef}
            type="file"
            accept=".excalidrawlib,application/json"
            multiple
            style={{ display: 'none' }}
            onChange={handleFileSelect}
          />
          <button
            type="button"
            className="btn btn-secondary btn-compact"
            disabled={busyId !== null}
            onClick={() => fileInputRef.current?.click()}
          >
            {busyId === 'file' ? 'Uploading…' : 'Upload .excalidrawlib'}
          </button>
        </div>

        {statusMsg && (
          <div className={`lib-alert ${statusMsg.kind === 'ok' ? 'lib-ok' : 'lib-err'}`}>
            {statusMsg.text}
          </div>
        )}

        <div className="lib-search-row">
          <label className="search-box" style={{ flex: 1, maxWidth: 'none' }}>
            <SearchIcon size={16} className="search-icon" />
            <input
              type="search"
              placeholder="Search official libraries (e.g. stick figures, math, icons, cloud, arrows)…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </label>
        </div>

        <div className="lib-catalog-list">
          {loadingCatalog ? (
            <div className="lib-empty">Loading official Excalidraw library directory…</div>
          ) : catalogError ? (
            <div className="lib-empty">{catalogError}</div>
          ) : filtered.length === 0 ? (
            <div className="lib-empty">No libraries match "{search}"</div>
          ) : (
            filtered.map((item) => (
              <div key={item.id} className="lib-card">
                {item.preview && (
                  <div className="lib-thumb-wrap">
                    <img src={item.preview} alt={item.name} loading="lazy" />
                  </div>
                )}
                <div className="lib-card-body">
                  <div className="lib-card-top">
                    <div>
                      <h3 className="lib-card-name">{item.name}</h3>
                      {item.author && <span className="lib-card-author">by {item.author}</span>}
                    </div>
                    <button
                      type="button"
                      className="btn btn-primary btn-compact"
                      disabled={busyId !== null}
                      onClick={() => handleInstallUrl(item.url, item.name, item.id)}
                    >
                      {busyId === item.id ? 'Installing…' : 'Install'}
                    </button>
                  </div>
                  {item.description && <p className="lib-card-desc">{item.description}</p>}
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
