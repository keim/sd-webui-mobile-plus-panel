// Explicit archive save / load for the temporary manga page
// (keim 2026-12-22: server save is unified into the archive;
// the manga-document server store is gone). Nothing here runs
// automatically: only explicit user actions call these, so
// editing makes no server requests.
//
// Upload shape judgment: dirty local assets ride as base64 in
// the existing action JSON (+33% bytes) instead of a separate
// multipart endpoint, keeping one transport for the real
// backend and both mocks. Only dirty assets upload — asset
// ids change on every pixel edit, so ids already uploaded by
// an earlier save are skipped — and server-reference layers
// upload nothing at all (the server copies the original into
// the document folder).
import { api } from "../api";
import { getAssetLocal } from "./localStore";
import { listStampPatterns, stampPatternUrlOf } from "./stampRender";
import {
  expandStoredDocument,
  stripDerivableDocument,
  type Layer,
  type MangaDocument,
} from "./model";

type AssetPayload = { panelId: string; layerId: string; dataBase64: string; stampPatternId?: string };

async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function* stampLayers(
  doc: MangaDocument,
): Generator<{ group: string; layer: Extract<Layer, { kind: "stamp" }> }> {
  for (const page of doc.pages) {
    for (const panel of page.panels) {
      for (const layer of panel.layers) {
        if (layer.kind === "stamp") yield { group: panel.id, layer };
      }
    }
    for (const layer of page.pageLayers) {
      if (layer.kind === "stamp") yield { group: "_page", layer };
    }
  }
}

function* imageLayers(
  doc: MangaDocument,
): Generator<{ group: string; layer: Extract<Layer, { kind: "image" }> }> {
  for (const page of doc.pages) {
    for (const panel of page.panels) {
      for (const layer of panel.layers) {
        if (layer.kind === "image") yield { group: panel.id, layer };
      }
    }
    for (const layer of page.pageLayers) {
      if (layer.kind === "image") yield { group: "_page", layer };
    }
  }
}

export type ServerSaveResult = {
  uploadedAssetIds: string[];
  copied: string[];
  uploaded: string[];
};

export type ServerSaveOptions = {
  overwrite?: boolean;
  displayBase64?: string;
  thumbBase64?: string;
  composites?: { panelId: string; dataBase64: string }[];
};

export async function savePageToArchive(
  doc: MangaDocument,
  alreadyUploaded: string[],
  options: ServerSaveOptions = {},
): Promise<ServerSaveResult> {
  const uploadedSet = new Set(alreadyUploaded);
  const assets: AssetPayload[] = [];
  const localAssetIds: string[] = [];
  for (const { group, layer } of imageLayers(doc)) {
    if (layer.source.type !== "local") continue;
    localAssetIds.push(layer.source.assetId);
    if (uploadedSet.has(layer.source.assetId)) continue;
    const blob = await getAssetLocal(layer.source.assetId).catch(() => null);
    if (!blob) {
      throw new Error(
        `レイヤー「${layer.name}」のローカル資産が見つかりません。`,
      );
    }
    assets.push({
      panelId: group,
      layerId: layer.id,
      dataBase64: await blobToBase64(blob),
    });
  }
  // Panel composites (regenerable cache) ride along so opening
  // the document elsewhere paints before any layer asset is
  // fetched (lazy asset loading).
  const composites: { panelId: string; dataBase64: string }[] =
    options.composites ? [...options.composites] : [];
  let thumbBase64: string | undefined = options.thumbBase64;
  for (const page of doc.pages) {
    for (const panel of page.panels) {
      const blob = await getAssetLocal(
        `composite:${doc.id}:${panel.id}`,
      ).catch(() => null);
      if (!blob) continue;
      const dataBase64 = await blobToBase64(blob);
      if (!composites.some((c) => c.panelId === panel.id)) {
        composites.push({ panelId: panel.id, dataBase64 });
      }
      thumbBase64 ??= dataBase64;
    }
  }
  let res = await api.saveArchivePage({
    document: stripDerivableDocument(doc),
    assets,
    composites,
    thumbBase64,
    displayBase64: options.displayBase64,
    overwrite: options.overwrite,
  });
  if (!res.ok && res.error === "missingOriginals" && res.missing?.length) {
    // The original vanished from the server (deleted job etc.):
    // fall back to uploading the locally cached display blob
    // for those layers, once.
    const byKey = new Map<string, Layer>();
    for (const { group, layer } of imageLayers(doc)) {
      byKey.set(`${group}:${layer.id}`, layer);
    }
    for (const { group, layer } of stampLayers(doc)) {
      byKey.set(`${group}:${layer.id}`, layer);
    }
    for (const miss of res.missing) {
      const layer = byKey.get(`${miss.panelId}:${miss.layerId}`);
      // Stamp layers (keim 2026-12-28): the archive copy
      // URL, or the global pattern URL when the copy is
      // being materialized into a fresh archive folder
      // (別名で保存) and only the old folder holds it.
      const stampPat =
        layer?.kind === "stamp" && typeof miss.ref === "string"
          ? layer.patterns.find((pat) => pat.id === miss.ref)
          : undefined;
      // A global pattern may live in a folder (keim
      // 2026-12-29); resolve its URL through the registry.
      if (layer?.kind === "stamp" && !stampPat?.url &&
          typeof miss.ref === "string") {
        await listStampPatterns(true);
      }
      const url =
        layer?.kind === "stamp"
          ? (stampPat?.url ??
            (typeof miss.ref === "string"
              ? stampPatternUrlOf(miss.ref)
              : null))
          : layer?.kind === "image" && layer.source.type === "server"
            ? layer.source.imageUrl
            : layer?.kind === "image" && layer.source.type === "file"
              ? layer.source.imageUrl
              : null;
      if (!url) continue;
      const blob = await fetch(url)
        .then((r) => (r.ok ? r.blob() : null))
        .catch(() => null);
      if (!blob) continue;
      assets.push({
        panelId: miss.panelId,
        layerId: miss.layerId,
        dataBase64: await blobToBase64(blob),
        ...(layer?.kind === "stamp" && typeof miss.ref === "string"
          ? { stampPatternId: miss.ref }
          : {}),
      });
    }
    res = await api.saveArchivePage({
      document: stripDerivableDocument(doc),
      assets,
      composites,
      thumbBase64,
      displayBase64: options.displayBase64,
      overwrite: options.overwrite,
    });
  }
  if (!res.ok) {
    throw new Error(
      res.error === "missingOriginals"
        ? "原画がサーバに見つからず、ローカルキャッシュもありませんでした。"
        : (res.error ?? "サーバ保存に失敗しました。"),
    );
  }
  // Point the in-memory document at the archive stamp
  // copies under their separate ids (keim 2026-12-28
  // multi-stamp), rewriting placement ids, so a later
  // overwrite in this session no longer depends on the
  // global patterns.
  if (res.stampFiles?.length) {
    const byKey = new Map<string, Extract<Layer, { kind: "stamp" }>>();
    for (const { group, layer } of stampLayers(doc)) {
      byKey.set(`${group}:${layer.id}`, layer);
    }
    for (const sf of res.stampFiles) {
      const layer = byKey.get(`${sf.panelId}:${sf.layerId}`);
      if (!layer) continue;
      const pat = layer.patterns.find((q) => q.id === sf.patternId);
      if (pat) {
        pat.id = sf.newPatternId;
        pat.file = sf.file;
        pat.url = sf.url;
      }
      for (const pl of layer.placements) {
        if (pl.patternId === sf.patternId) pl.patternId = sf.newPatternId;
      }
      if (layer.activePatternId === sf.patternId) {
        layer.activePatternId = sf.newPatternId;
      }
    }
  }
  return {
    uploadedAssetIds: localAssetIds,
    copied: res.copied ?? [],
    uploaded: res.uploaded ?? [],
  };
}

export async function loadArchivePageFromServer(id: string): Promise<{
  doc: MangaDocument;
  composites: { panelId: string; url: string; version: number }[];
}> {
  const res = await api.loadArchivePage({ id });
  if (!res.ok || !res.document) {
    throw new Error(res.error ?? "アーカイブページを開けませんでした。");
  }
  return {
    doc: expandStoredDocument(res.document as MangaDocument),
    composites: res.composites ?? [],
  };
}
