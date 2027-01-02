// Process-pane (画像加工) state store (zustand, keim 2026-12-21).
// Phases 0-2 of the process-pane split: the process-only
// useState fields moved here verbatim (same names, same
// initial values); App.tsx binds them back with selector
// hooks so the rest of the code is unchanged. Canvas
// bitmaps and drag refs stay outside the store (phase 3);
// the JSX move is phase 4. The store holds the editing
// group + edit state, so the manga editor can later swap
// the active PanelGroup through it.
import { create } from "zustand";
import type { SetStateAction } from "react";
import { PANEL_CAPACITY_UNIT, type DrawEffectSpec, type DrawGradientSpec, type DrawImageSpec, type DrawTextSpec, type DrawStampSpec } from "../geometry";
import type { LayerOutlineEffect } from "../outline";
import type { GradientPoints } from "../gradient";

export type ToneValues = {
  brightness: number;
  saturation: number;
  contrast: number;
  temperature: number;
};
// Focus depth moved filter -> AI (keim 2026-12-23);
// gradient took its filter slot (right of 色補正).
export type FilterFunc = "tone" | "gradient" | "blur" | "mosaic" | "eraser" | "inpaint";
export type InpaintFunc = "inpaint" | "outpaint" | "face" | "dof" | "eraser";
export type DrawLayerRow = {
  id: number;
  thumb: string | null;
  visible: boolean;
  locked: boolean;
  blend: string;
  alpha: number;
  painted: boolean;
  outline: LayerOutlineEffect | null;
  outlineGeom: { x: number; y: number; w: number; h: number } | null;
  // Text layer spec (manga phase 3); null = image layer.
  text: DrawTextSpec | null;
  // Effect-lines spec (manga phase 5); null = not effect.
  effect: DrawEffectSpec | null;
  // Gradient spec (keim 2026-12-24); null = not gradient.
  gradient: DrawGradientSpec | null;
  // Image-layer spec (keim 2026-12-26); null = not image.
  image: DrawImageSpec | null;
  // Stamp spec (keim 2026-12-28); null = not stamp.
  stamp: DrawStampSpec | null;
  // Canvas width of the individually selected stamp paste
  // on this layer (keim 2027-01-02): while one stamp is
  // selected, the operation panel shows / sets that stamp's
  // size instead of the layer's next-paste size. Null when
  // no paste of this layer is selected.
  stampSelectedSize: number | null;
  // Manga-pane placed image (keim 2026-12-29): thumbnail
  // badge shows BG instead of IMG, kept after the layer
  // rasterizes to normal.
  mangaPlaced: boolean;
};

type Setter<T> = (value: SetStateAction<T>) => void;

export type ProcessState = {
  toneOpen: boolean;
  setToneOpen: Setter<boolean>;
  filterOpen: boolean;
  setFilterOpen: Setter<boolean>;
  inpaintOpen: boolean;
  setInpaintOpen: Setter<boolean>;
  blendPopupOpen: boolean;
  setBlendPopupOpen: Setter<boolean>;
  alphaPopupOpen: boolean;
  setAlphaPopupOpen: Setter<boolean>;
  newLayerPopupOpen: boolean;
  setNewLayerPopupOpen: Setter<boolean>;
  layerOpen: boolean;
  setLayerOpen: Setter<boolean>;
  cropOpen: boolean;
  setCropOpen: Setter<boolean>;
  downloadOpen: boolean;
  setDownloadOpen: Setter<boolean>;
  panelMask: { x: number; y: number }[] | null;
  setPanelMask: Setter<{ x: number; y: number }[] | null>;
  panelCapacity: { w: number; h: number };
  setPanelCapacity: Setter<{ w: number; h: number }>;
  panelOrigin: { x: number; y: number };
  setPanelOrigin: Setter<{ x: number; y: number }>;
  panelDisplayAnchor: { scale: number; ox: number; oy: number } | null;
  setPanelDisplayAnchor: Setter<{ scale: number; ox: number; oy: number } | null>;
  cropClosed: boolean;
  setCropClosed: Setter<boolean>;
  cropUsable: boolean;
  setCropUsable: Setter<boolean>;
  tone: ToneValues;
  setTone: Setter<ToneValues>;
  editError: string | null;
  setEditError: Setter<string | null>;
  exitConfirmOpen: boolean;
  setExitConfirmOpen: Setter<boolean>;
  drawOpen: boolean;
  setDrawOpen: Setter<boolean>;
  drawColor: string;
  setDrawColor: Setter<string>;
  colorPickerOpen: boolean;
  setColorPickerOpen: Setter<boolean>;
  drawTypeOpen: boolean;
  setDrawTypeOpen: Setter<boolean>;
  // Draw-mode text edit (keim 2026-12-28): tap on a text /
  // balloon layer in the draw tool opens the text input.
  drawTextEditOpen: boolean;
  setDrawTextEditOpen: Setter<boolean>;
  // Balloon-layer draw tool (keim 2026-12-28; テキスト
  // tool deleted 2026-12-30): フキダシ (green-zone drag
  // moves the balloon, inside drag moves the lettering,
  // bbox-vertex drag resizes) / しっぽ (drag from inside
  // the balloon adds a tail).
  drawBalloonTool: "balloon" | "tail";
  setDrawBalloonTool: Setter<"balloon" | "tail">;
  // Plain-text guideline tool (keim 2026-12-31): one
  // guideline point in the preview (canvas coords,
  // initial top-left 0,0); its x / y lines are drawn
  // and a text move's anchor catches on them. Session
  // state only, never saved.
  drawGuidelineTool: boolean;
  setDrawGuidelineTool: Setter<boolean>;
  drawGuidelinePoint: { x: number; y: number };
  setDrawGuidelinePoint: Setter<{ x: number; y: number }>;
  // Selected balloon / text item (keim 2026-12-30):
  // exactly one across every balloon / text layer in
  // the panel; index -1 = primary. Its layer is the
  // current layer. Null = the active layer's primary
  // is the effective selection.
  drawTextSelection: { layerId: number; index: number } | null;
  setDrawTextSelection: Setter<{ layerId: number; index: number } | null>;
  // Balloon lobe the draw tools last touched (keim
  // 2026-12-28): -1 = primary, otherwise extraBalloons
  // index. The text edit popup and the draw font-size
  // slider act on this lobe's lettering.
  drawBalloonLobeIndex: number;
  setDrawBalloonLobeIndex: Setter<number>;
  drawBrush: number;
  setDrawBrush: Setter<number>;
  drawTool: "pen" | "line" | "eraser";
  setDrawTool: Setter<"pen" | "line" | "eraser">;
  // The selected drawing tool (pen / line), kept while the
  // eraser mode is active so the mode toggle returns to it
  // (keim 2026-12-28).
  drawPenTool: "pen" | "line";
  setDrawPenTool: Setter<"pen" | "line">;
  drawPenTypeId: string;
  setDrawPenTypeId: Setter<string>;
  drawEraserTypeId: string;
  setDrawEraserTypeId: Setter<string>;
  drawBrushChanging: boolean;
  setDrawBrushChanging: Setter<boolean>;
  maskBrushChanging: boolean;
  setMaskBrushChanging: Setter<boolean>;
  maskBlurChanging: boolean;
  setMaskBlurChanging: Setter<boolean>;
  maskBlurPopupOpen: boolean;
  setMaskBlurPopupOpen: Setter<boolean>;
  drawPainted: boolean;
  setDrawPainted: Setter<boolean>;
  drawLayers: DrawLayerRow[];
  setDrawLayers: Setter<DrawLayerRow[]>;
  activeDrawLayerId: number;
  setActiveDrawLayerId: Setter<number>;
  hasDrawClipboard: boolean;
  setHasDrawClipboard: Setter<boolean>;
  dofOpen: boolean;
  setDofOpen: Setter<boolean>;
  dofStrength: number;
  setDofStrength: Setter<number>;
  dofVignette: number;
  setDofVignette: Setter<number>;
  dofBypass: boolean;
  setDofBypass: Setter<boolean>;
  dofFocal: { x: number; y: number; depth: number } | null;
  setDofFocal: Setter<{ x: number; y: number; depth: number } | null>;
  dofPreviewDims: { w: number; h: number } | null;
  setDofPreviewDims: Setter<{ w: number; h: number } | null>;
  dofPreviewVersion: number;
  setDofPreviewVersion: Setter<number>;
  filterFunc: FilterFunc | null;
  setFilterFunc: Setter<FilterFunc | null>;
  inpaintHasResult: boolean;
  setInpaintHasResult: Setter<boolean>;
  outpaintPreview: { dx: number; dy: number; w: number; h: number } | null;
  setOutpaintPreview: Setter<{ dx: number; dy: number; w: number; h: number } | null>;
  inpaintDenoise: string;
  setInpaintDenoise: Setter<string>;
  inpaintDenoisePopupOpen: boolean;
  setInpaintDenoisePopupOpen: Setter<boolean>;
  inpaintFunc: InpaintFunc | null;
  setInpaintFunc: Setter<InpaintFunc | null>;
  faceBoxes: { x: number; y: number; w: number; h: number; selected: boolean }[];
  setFaceBoxes: Setter<{ x: number; y: number; w: number; h: number; selected: boolean }[]>;
  outpaintBand: number;
  setOutpaintBand: Setter<number>;
  outpaintDirPopupOpen: boolean;
  setOutpaintDirPopupOpen: Setter<boolean>;
  outpaintDir: "up" | "down" | "left" | "right";
  setOutpaintDir: Setter<"up" | "down" | "left" | "right">;
  filterAreaInsetPx: number | null;
  setFilterAreaInsetPx: Setter<number | null>;
  aiAreaInsetPx: number | null;
  setAiAreaInsetPx: Setter<number | null>;
  filterPreviewDims: { w: number; h: number } | null;
  setFilterPreviewDims: Setter<{ w: number; h: number } | null>;
  filterPreviewVersion: number;
  setFilterPreviewVersion: Setter<number>;
  // Alpha gradient filter drag points (keim 2026-12-23):
  // black = 0, white = 1, in layer-canvas coordinates;
  // null while no gradient session is live.
  gradientPoints: GradientPoints | null;
  setGradientPoints: Setter<GradientPoints | null>;
  blurAngle: number;
  setBlurAngle: Setter<number>;
  blurHIdx: number;
  setBlurHIdx: Setter<number>;
  blurVIdx: number;
  setBlurVIdx: Setter<number>;
  blurLinked: boolean;
  setBlurLinked: Setter<boolean>;
  mosaicBlockIdx: number;
  setMosaicBlockIdx: Setter<number>;
  filterBypass: boolean;
  setFilterBypass: Setter<boolean>;
  filterTone: ToneValues;
  setFilterTone: Setter<ToneValues>;
  drawNatural: { w: number; h: number } | null;
  setDrawNatural: Setter<{ w: number; h: number } | null>;
  processBox: { w: number; h: number } | null;
  setProcessBox: Setter<{ w: number; h: number } | null>;
  layerDragId: number | null;
  setLayerDragId: Setter<number | null>;
  autoSelectOpen: boolean;
  setAutoSelectOpen: Setter<boolean>;
  cropSizeOpen: boolean;
  setCropSizeOpen: Setter<boolean>;
  cropAnchor: "topRight" | "center" | "bottomLeft";
  setCropAnchor: Setter<"topRight" | "center" | "bottomLeft">;
  cropAspectKey: string | null;
  setCropAspectKey: Setter<string | null>;
  sizeAreaInsetPx: number | null;
  setSizeAreaInsetPx: Setter<number | null>;
  cropNotice: string | null;
  setCropNotice: Setter<string | null>;
  // outlineColor is set only by the text eyedropper
  // (keim 2026-12-31): the donut then shows two rings,
  // 文字色 inside and 境界色 outside.
  eyedropperUi: { x: number; y: number; color: string; outlineColor?: string } | null;
  setEyedropperUi: Setter<{ x: number; y: number; color: string; outlineColor?: string } | null>;
  // Close every process-pane popup (tool switch / pane exit).
  resetUi: () => void;
};

function makeSetter<T>(
  set: (partial: Partial<ProcessState>) => void,
  get: () => ProcessState,
  key: keyof ProcessState,
): Setter<T> {
  return (value) => {
    const prev = get()[key] as T;
    const next =
      typeof value === "function"
        ? (value as (prev: T) => T)(prev)
        : value;
    set({ [key]: next } as Partial<ProcessState>);
  };
}

export const useProcessStore = create<ProcessState>()((set, get) => ({
  toneOpen: false,
  setToneOpen: makeSetter<boolean>(set, get, "toneOpen"),
  filterOpen: false,
  setFilterOpen: makeSetter<boolean>(set, get, "filterOpen"),
  inpaintOpen: false,
  setInpaintOpen: makeSetter<boolean>(set, get, "inpaintOpen"),
  blendPopupOpen: false,
  setBlendPopupOpen: makeSetter<boolean>(set, get, "blendPopupOpen"),
  alphaPopupOpen: false,
  setAlphaPopupOpen: makeSetter<boolean>(set, get, "alphaPopupOpen"),
  newLayerPopupOpen: false,
  setNewLayerPopupOpen: makeSetter<boolean>(set, get, "newLayerPopupOpen"),
  layerOpen: false,
  setLayerOpen: makeSetter<boolean>(set, get, "layerOpen"),
  cropOpen: false,
  setCropOpen: makeSetter<boolean>(set, get, "cropOpen"),
  downloadOpen: false,
  setDownloadOpen: makeSetter<boolean>(set, get, "downloadOpen"),
  panelMask: null,
  setPanelMask: makeSetter<{ x: number; y: number }[] | null>(set, get, "panelMask"),
  panelCapacity: { w: PANEL_CAPACITY_UNIT, h: PANEL_CAPACITY_UNIT },
  setPanelCapacity: makeSetter<{ w: number; h: number }>(set, get, "panelCapacity"),
  panelOrigin: { x: 0, y: 0 },
  setPanelOrigin: makeSetter<{ x: number; y: number }>(set, get, "panelOrigin"),
  panelDisplayAnchor: null,
  setPanelDisplayAnchor: makeSetter<{ scale: number; ox: number; oy: number } | null>(set, get, "panelDisplayAnchor"),
  cropClosed: false,
  setCropClosed: makeSetter<boolean>(set, get, "cropClosed"),
  cropUsable: false,
  setCropUsable: makeSetter<boolean>(set, get, "cropUsable"),
  tone: { brightness: 0, saturation: 0, contrast: 0, temperature: 0 },
  setTone: makeSetter<ToneValues>(set, get, "tone"),
  editError: null,
  setEditError: makeSetter<string | null>(set, get, "editError"),
  exitConfirmOpen: false,
  setExitConfirmOpen: makeSetter<boolean>(set, get, "exitConfirmOpen"),
  drawOpen: false,
  setDrawOpen: makeSetter<boolean>(set, get, "drawOpen"),
  drawColor: "#000000",
  setDrawColor: makeSetter<string>(set, get, "drawColor"),
  colorPickerOpen: false,
  setColorPickerOpen: makeSetter<boolean>(set, get, "colorPickerOpen"),
  drawTypeOpen: false,
  setDrawTypeOpen: makeSetter<boolean>(set, get, "drawTypeOpen"),
  drawTextEditOpen: false,
  setDrawTextEditOpen: makeSetter<boolean>(set, get, "drawTextEditOpen"),
  drawBalloonTool: "balloon",
  setDrawBalloonTool: makeSetter<"balloon" | "tail">(set, get, "drawBalloonTool"),
  drawGuidelineTool: false,
  setDrawGuidelineTool: makeSetter<boolean>(set, get, "drawGuidelineTool"),
  drawGuidelinePoint: { x: 0, y: 0 },
  setDrawGuidelinePoint: makeSetter<{ x: number; y: number }>(set, get, "drawGuidelinePoint"),
  drawTextSelection: null,
  setDrawTextSelection: makeSetter<{ layerId: number; index: number } | null>(set, get, "drawTextSelection"),
  drawBalloonLobeIndex: -1,
  setDrawBalloonLobeIndex: makeSetter<number>(set, get, "drawBalloonLobeIndex"),
  drawBrush: 20,
  setDrawBrush: makeSetter<number>(set, get, "drawBrush"),
  drawTool: "pen",
  setDrawTool: makeSetter<"pen" | "line" | "eraser">(set, get, "drawTool"),
  drawPenTool: "pen",
  setDrawPenTool: makeSetter<"pen" | "line">(set, get, "drawPenTool"),
  drawPenTypeId: "sign",
  setDrawPenTypeId: makeSetter<string>(set, get, "drawPenTypeId"),
  drawEraserTypeId: "eraser",
  setDrawEraserTypeId: makeSetter<string>(set, get, "drawEraserTypeId"),
  drawBrushChanging: false,
  setDrawBrushChanging: makeSetter<boolean>(set, get, "drawBrushChanging"),
  maskBrushChanging: false,
  setMaskBrushChanging: makeSetter<boolean>(set, get, "maskBrushChanging"),
  maskBlurChanging: false,
  setMaskBlurChanging: makeSetter<boolean>(set, get, "maskBlurChanging"),
  maskBlurPopupOpen: false,
  setMaskBlurPopupOpen: makeSetter<boolean>(set, get, "maskBlurPopupOpen"),
  drawPainted: false,
  setDrawPainted: makeSetter<boolean>(set, get, "drawPainted"),
  drawLayers: [{ id: 1, thumb: null, visible: true, locked: false, blend: "source-over", alpha: 100, painted: false, outline: null, outlineGeom: null, text: null, effect: null, gradient: null, image: null, stamp: null, stampSelectedSize: null, mangaPlaced: false }],
  setDrawLayers: makeSetter<DrawLayerRow[]>(set, get, "drawLayers"),
  activeDrawLayerId: 1,
  setActiveDrawLayerId: makeSetter<number>(set, get, "activeDrawLayerId"),
  hasDrawClipboard: false,
  setHasDrawClipboard: makeSetter<boolean>(set, get, "hasDrawClipboard"),
  dofOpen: false,
  setDofOpen: makeSetter<boolean>(set, get, "dofOpen"),
  dofStrength: 9,
  setDofStrength: makeSetter<number>(set, get, "dofStrength"),
  dofVignette: 0,
  setDofVignette: makeSetter<number>(set, get, "dofVignette"),
  dofBypass: false,
  setDofBypass: makeSetter<boolean>(set, get, "dofBypass"),
  dofFocal: null,
  setDofFocal: makeSetter<{ x: number; y: number; depth: number } | null>(set, get, "dofFocal"),
  dofPreviewDims: null,
  setDofPreviewDims: makeSetter<{ w: number; h: number } | null>(set, get, "dofPreviewDims"),
  dofPreviewVersion: 0,
  setDofPreviewVersion: makeSetter<number>(set, get, "dofPreviewVersion"),
  filterFunc: null,
  setFilterFunc: makeSetter<FilterFunc | null>(set, get, "filterFunc"),
  inpaintHasResult: false,
  setInpaintHasResult: makeSetter<boolean>(set, get, "inpaintHasResult"),
  outpaintPreview: null,
  setOutpaintPreview: makeSetter<{ dx: number; dy: number; w: number; h: number } | null>(set, get, "outpaintPreview"),
  inpaintDenoise: "0.5",
  setInpaintDenoise: makeSetter<string>(set, get, "inpaintDenoise"),
  inpaintDenoisePopupOpen: false,
  setInpaintDenoisePopupOpen: makeSetter<boolean>(set, get, "inpaintDenoisePopupOpen"),
  inpaintFunc: null,
  setInpaintFunc: makeSetter<InpaintFunc | null>(set, get, "inpaintFunc"),
  faceBoxes: [],
  setFaceBoxes: makeSetter<{ x: number; y: number; w: number; h: number; selected: boolean }[]>(set, get, "faceBoxes"),
  outpaintBand: 128,
  setOutpaintBand: makeSetter<number>(set, get, "outpaintBand"),
  outpaintDirPopupOpen: false,
  setOutpaintDirPopupOpen: makeSetter<boolean>(set, get, "outpaintDirPopupOpen"),
  outpaintDir: "up",
  setOutpaintDir: makeSetter<"up" | "down" | "left" | "right">(set, get, "outpaintDir"),
  filterAreaInsetPx: null,
  setFilterAreaInsetPx: makeSetter<number | null>(set, get, "filterAreaInsetPx"),
  aiAreaInsetPx: null,
  setAiAreaInsetPx: makeSetter<number | null>(set, get, "aiAreaInsetPx"),
  filterPreviewDims: null,
  setFilterPreviewDims: makeSetter<{ w: number; h: number } | null>(set, get, "filterPreviewDims"),
  filterPreviewVersion: 0,
  setFilterPreviewVersion: makeSetter<number>(set, get, "filterPreviewVersion"),
  gradientPoints: null,
  setGradientPoints: makeSetter<GradientPoints | null>(set, get, "gradientPoints"),
  blurAngle: 0,
  setBlurAngle: makeSetter<number>(set, get, "blurAngle"),
  blurHIdx: 0,
  setBlurHIdx: makeSetter<number>(set, get, "blurHIdx"),
  blurVIdx: 0,
  setBlurVIdx: makeSetter<number>(set, get, "blurVIdx"),
  blurLinked: false,
  setBlurLinked: makeSetter<boolean>(set, get, "blurLinked"),
  mosaicBlockIdx: 5,
  setMosaicBlockIdx: makeSetter<number>(set, get, "mosaicBlockIdx"),
  filterBypass: false,
  setFilterBypass: makeSetter<boolean>(set, get, "filterBypass"),
  filterTone: { brightness: 0, saturation: 0, contrast: 0, temperature: 0 },
  setFilterTone: makeSetter<ToneValues>(set, get, "filterTone"),
  drawNatural: null,
  setDrawNatural: makeSetter<{ w: number; h: number } | null>(set, get, "drawNatural"),
  processBox: null,
  setProcessBox: makeSetter<{ w: number; h: number } | null>(set, get, "processBox"),
  layerDragId: null,
  setLayerDragId: makeSetter<number | null>(set, get, "layerDragId"),
  autoSelectOpen: false,
  setAutoSelectOpen: makeSetter<boolean>(set, get, "autoSelectOpen"),
  cropSizeOpen: false,
  setCropSizeOpen: makeSetter<boolean>(set, get, "cropSizeOpen"),
  cropAnchor: "center",
  setCropAnchor: makeSetter<"topRight" | "center" | "bottomLeft">(set, get, "cropAnchor"),
  cropAspectKey: null,
  setCropAspectKey: makeSetter<string | null>(set, get, "cropAspectKey"),
  sizeAreaInsetPx: null,
  setSizeAreaInsetPx: makeSetter<number | null>(set, get, "sizeAreaInsetPx"),
  cropNotice: null,
  setCropNotice: makeSetter<string | null>(set, get, "cropNotice"),
  eyedropperUi: null,
  setEyedropperUi: makeSetter<{ x: number; y: number; color: string; outlineColor?: string } | null>(set, get, "eyedropperUi"),
  resetUi: () =>
    set({
      blendPopupOpen: false,
      alphaPopupOpen: false,
      newLayerPopupOpen: false,
      colorPickerOpen: false,
      drawTypeOpen: false,
      drawTextEditOpen: false,
      maskBlurPopupOpen: false,
      inpaintDenoisePopupOpen: false,
      outpaintDirPopupOpen: false,
      autoSelectOpen: false,
      cropSizeOpen: false,
      exitConfirmOpen: false,
    }),
}));
