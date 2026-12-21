// Browser-local manga storage (phase 0, keim 2026-12-21).
//
// The local copy is the working truth: the document (struct
// equivalent) and local-asset layer bitmaps live in IndexedDB,
// and nothing is sent to the server while editing. The server
// folder is a snapshot written only on explicit save at pane
// exit (phase 4); `dirty` here means "local is newer than the
// last explicit server save" and drives the unsaved indicator.
import { migrateDocument, type MangaDocument } from "./model";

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
    doc,
    dirty,
    savedAt: Date.now(),
    uploadedAssetIds: existing?.uploadedAssetIds,
  };
  await tx(DOC_STORE, "readwrite", (s) => s.put(record));
}

// After a successful explicit server save: clear the unsent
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
  return record ? { ...record, doc: migrateDocument(record.doc) } : null;
}

export async function listDocumentsLocal(): Promise<StoredDocument[]> {
  const all = await tx<StoredDocument[]>(DOC_STORE, "readonly", (s) =>
    s.getAll(),
  );
  return all
    .map((r) => ({ ...r, doc: migrateDocument(r.doc) }))
    .sort((a, b) => b.doc.updatedAt - a.doc.updatedAt);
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
