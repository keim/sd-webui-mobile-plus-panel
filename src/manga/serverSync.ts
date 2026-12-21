// Explicit server save / load for manga documents (phase 4,
// keim 2026-12-21). Nothing here runs automatically: the manga
// pane calls these only from explicit user actions (save
// button / server list / open / delete), so editing makes no
// server requests and bandwidth stays off the mobile link
// until the user asks.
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
import { migrateDocument, type Layer, type MangaDocument } from "./model";

type AssetPayload = { panelId: string; layerId: string; dataBase64: string };

async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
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
  // "page" writes the standalone archive page folder
  // (files/pages/<id>/page.json); default is the document
  // folder (files/manga/<id>/struct.json).
  target?: "document" | "page";
  displayBase64?: string;
  thumbBase64?: string;
  composites?: { panelId: string; dataBase64: string }[];
};

export async function saveDocumentToServer(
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
  const saveAction =
    options.target === "page" ? api.saveArchivePage : api.saveMangaDocument;
  let res = await saveAction({
    document: doc,
    assets,
    composites,
    thumbBase64,
    displayBase64: options.displayBase64,
  });
  if (!res.ok && res.error === "missingOriginals" && res.missing?.length) {
    // The original vanished from the server (deleted job etc.):
    // fall back to uploading the locally cached display blob
    // for those layers, once.
    const byKey = new Map<string, Extract<Layer, { kind: "image" }>>();
    for (const { group, layer } of imageLayers(doc)) {
      byKey.set(`${group}:${layer.id}`, layer);
    }
    for (const miss of res.missing) {
      const layer = byKey.get(`${miss.panelId}:${miss.layerId}`);
      const url =
        layer?.source.type === "server"
          ? layer.source.imageUrl
          : layer?.source.type === "file"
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
      });
    }
    res = await saveAction({
      document: doc,
      assets,
      composites,
      thumbBase64,
      displayBase64: options.displayBase64,
    });
  }
  if (!res.ok) {
    throw new Error(
      res.error === "missingOriginals"
        ? "原画がサーバに見つからず、ローカルキャッシュもありませんでした。"
        : (res.error ?? "サーバ保存に失敗しました。"),
    );
  }
  return {
    uploadedAssetIds: localAssetIds,
    copied: res.copied ?? [],
    uploaded: res.uploaded ?? [],
  };
}

export async function loadDocumentFromServer(id: string): Promise<{
  doc: MangaDocument;
  composites: { panelId: string; url: string; version: number }[];
}> {
  const res = await api.loadMangaDocument({ id });
  if (!res.ok || !res.document) {
    throw new Error(res.error ?? "ドキュメントを開けませんでした。");
  }
  return {
    doc: migrateDocument(res.document as MangaDocument),
    composites: res.composites ?? [],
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
    doc: migrateDocument(res.document as MangaDocument),
    composites: res.composites ?? [],
  };
}
