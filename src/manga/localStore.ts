// Browser-local manga storage (phase 0, keim 2026-12-21;
// single temporary page, keim 2026-12-22).
//
// The local copy is the working truth, but only ONE temporary
// page is kept locally: saving replaces whatever page held the
// slot before. The store shape stays document-shaped so a
// future local manga-document store can reuse it. Nothing is
// sent to the server while editing; the archive page folder is
// a snapshot written only on explicit archive save, and
// `dirty` means "local is newer than that snapshot".
import { expandStoredDocument, stripDerivableDocument, type MangaDocument } from "./model";

const DB_NAME = "mobile-plus-manga";
const DB_VERSION = 1;
const DOC_STORE = "documents";
const ASSET_STORE = "assets";

export type StoredDocument = {
  doc: MangaDocument;
  // Local newer than the last explicit server save.
  dirty: boolean;
  savedAt: number;
  // Local asset ids already uploaded by an explicit server
  // save (asset ids change on every pixel edit, so an id in
  // this set never needs re-uploading).
  uploadedAssetIds?: string[];
};

export type StoredAsset = {
  assetId: string;
  blob: Blob;
  updatedAt: number;
};

// Pure dirty tracker (unit-testable without IndexedDB): the
// set of document ids whose local state is newer than the
// server snapshot.
export class DirtyTracker {
  private dirty = new Set<string>();
  mark(id: string): void {
    this.dirty.add(id);
  }
  clear(id: string): void {
    this.dirty.delete(id);
  }
  has(id: string): boolean {
    return this.dirty.has(id);
  }
  ids(): string[] {
    return [...this.dirty];
  }
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(DOC_STORE)) {
        db.createObjectStore(DOC_STORE, { keyPath: "doc.id" });
      }
      if (!db.objectStoreNames.contains(ASSET_STORE)) {
        db.createObjectStore(ASSET_STORE, { keyPath: "assetId" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function tx<T>(
  storeName: string,
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const transaction = db.transaction(storeName, mode);
        const req = run(transaction.objectStore(storeName));
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
        transaction.onerror = () => reject(transaction.error);
      }),
  );
}

// Ask the browser not to evict the local working copy under
// storage pressure. Best-effort: resolves to whether storage
// is persistent (false when unsupported / denied).
export async function requestPersistentStorage(): Promise<boolean> {
  try {
    if (!navigator.storage?.persist) return false;
    if (await navigator.storage.persisted()) return true;
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}

export async function saveDocumentLocal(
  doc: MangaDocument,
  dirty: boolean,
): Promise<void> {
  const existing = await loadDocumentLocal(doc.id).catch(() => null);
  const record: StoredDocument = {
    // Stored JSON carries no derivable values (keim
    // 2026-12-26); load expands defaults back in.
    doc: stripDerivableDocument(doc),
    dirty,
    savedAt: Date.now(),
    uploadedAssetIds: existing?.uploadedAssetIds,
  };
  // Single temporary slot: drop every other locally stored
  // page/document before writing this one.
  const all = await listDocumentsLocal().catch(() => []);
  for (const other of all) {
    if (other.doc.id !== doc.id) {
      await tx(DOC_STORE, "readwrite", (s) => s.delete(other.doc.id));
    }
  }
  await tx(DOC_STORE, "readwrite", (s) => s.put(record));
}

// After a successful explicit archive save: clear the unsent
// flag and remember which local assets the server now holds.
export async function markDocumentServerSaved(
  id: string,
  uploadedAssetIds: string[],
): Promise<void> {
  const existing = await loadDocumentLocal(id).catch(() => null);
  if (!existing) return;
  const record: StoredDocument = {
    ...existing,
    dirty: false,
    savedAt: Date.now(),
    uploadedAssetIds,
  };
  await tx(DOC_STORE, "readwrite", (s) => s.put(record));
}

export async function loadDocumentLocal(
  id: string,
): Promise<StoredDocument | null> {
  const record = await tx<StoredDocument | undefined>(DOC_STORE, "readonly", (s) =>
    s.get(id),
  );
  return record ? { ...record, doc: expandStoredDocument(record.doc) } : null;
}

export async function listDocumentsLocal(): Promise<StoredDocument[]> {
  const all = await tx<StoredDocument[]>(DOC_STORE, "readonly", (s) =>
    s.getAll(),
  );
  return all
    .map((r) => ({ ...r, doc: expandStoredDocument(r.doc) }))
    .sort((a, b) => b.doc.updatedAt - a.doc.updatedAt);
}

// The one temporary local page (most recent wins; older
// records from the multi-document era are pruned on load).
export async function loadTemporaryDocumentLocal(): Promise<StoredDocument | null> {
  const all = await listDocumentsLocal().catch(() => []);
  const [first, ...rest] = all;
  for (const other of rest) {
    await tx(DOC_STORE, "readwrite", (s) => s.delete(other.doc.id)).catch(
      () => {},
    );
  }
  return first ?? null;
}

export async function deleteDocumentLocal(id: string): Promise<void> {
  await tx(DOC_STORE, "readwrite", (s) => s.delete(id));
}

export async function putAssetLocal(assetId: string, blob: Blob): Promise<void> {
  const record: StoredAsset = { assetId, blob, updatedAt: Date.now() };
  await tx(ASSET_STORE, "readwrite", (s) => s.put(record));
}

export async function getAssetLocal(assetId: string): Promise<Blob | null> {
  const record = await tx<StoredAsset | undefined>(ASSET_STORE, "readonly", (s) =>
    s.get(assetId),
  );
  return record?.blob ?? null;
}

export async function deleteAssetLocal(assetId: string): Promise<void> {
  await tx(ASSET_STORE, "readwrite", (s) => s.delete(assetId));
}
