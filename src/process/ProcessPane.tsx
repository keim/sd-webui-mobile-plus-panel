// Process pane (画像加工) UI (phase 4, keim 2026-12-21):
// the JSX moved verbatim out of App.tsx. Process-only state
// comes from the zustand store, canvas/drag refs from the
// ref registry; everything else (shared core + App-side
// handlers/derived values) arrives through the ctx prop,
// typed loosely for now and narrowed as logic moves in
// phase 5.
import { useEffect, useState, type CSSProperties } from "react";
import { HexColorPicker } from "react-colorful";
import { ColorPaletteSelector } from "../colorPalette";
import { DEFAULT_BALLOON_OUTLINE_EFFECT, DEFAULT_OUTLINE_EFFECT, DEFAULT_TEXT_OUTLINE_EFFECT, type LayerOutlineEffect } from "../outline";
import { temperatureGains } from "../constants";
import {
  BALLOON_SHAPE_OPTIONS,
  BALLOON_ELLIPSE_N,
  BALLOON_HEIGHT_SCALE,
  BALLOON_RECT_CORNER_PX,
  balloonShapeLabel,
  clampBalloonShapeValue,
  clampBalloonWidthWobble,
  newBalloonSeed,
  DRAW_BLEND_MODES,
  DRAW_LAYER_MAX,
  fontSizeStopIndex,
  fontSizeStopsOf,
  SPACING_STEPS,
  letterSpacingStopIndex,
  lineHeightStopIndex,
  panelLogicalSize,
  panelMaskBBox,
  STAMP_SIZE_STOPS,
  STAMP_RANDOM,
  usableStampPatterns,
  fontSizeStopIndex as stampSizeStopIndex,
} from "../geometry";
import { listStampLibrary } from "../manga/stampRender";
import type { FontView, StampPatternView } from "../types";
import { loadInstalledFonts } from "../fonts";
import { lobeParams } from "../manga/textRender";
import {
  balloonAdjustSettings,
  recordBalloonAdjustSettings,
} from "../manga/model";
import {
  BLUR_PX_LIST,
  DRAW_BRUSH_SIZES,
  DRAW_ERASER_TYPES,
  DRAW_PEN_TYPES,
  MOSAIC_BLOCK_LIST,
} from "../stamp";
import { SIZE_LANDSCAPE_ROW, SIZE_PORTRAIT_COL } from "../constants";
import { useProcessStore } from "./store";
import {
  ImageCandidateGrid,
  type ImageCandidate,
} from "../ImageCandidateGrid";
import type { useProcessLogic } from "./logic";
import {
  cropOverlayRef,
  dofOverlayRef,
  dofPreviewCanvasRef,
  drawBBoxOverlayRef,
  drawCurrentRef,
  drawLowerRef,
  drawOutlineAboveRef,
  drawOutlineBelowRef,
  drawPreviewRef,
  drawUpperOutlineRefs,
  drawUpperRefs,
  filterPreviewCanvasRef,
  gradientOverlayRef,
  layerDragSwallowRef,
  processBoxRef,
} from "./refs";

// Shared core + App-side services only (phase 5): process
// handlers arrive as `logic`, process state from the store,
// derived geometry is computed in this component. Field
// types stay loose where the App-side value is a mutation
// result or zoom controller.
export type ProcessPaneCtx = {
  logic: ReturnType<typeof useProcessLogic>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  createEditedJob: any;
  editorCanSaveEdited: boolean;
  // Manga group edit (phase 2): non-null while a PanelGroup
  // is expanded here. Leaving writes back locally with no
  // save-confirm dialog (keim 2026-12-23).
  // Frame editing lives in the manga pane (keim
  // 2026-12-26); the process preview only displays the
  // frame. The quadrilateral frame model itself (vertices,
  // bbox, clip, logical size, capacity, write-back) stays.
  mangaEdit: object | null;
  // Archived stamp patterns of the manga page being
  // edited (keim 2026-12-28), shown above the global
  // patterns in the stamp selection popup.
  archivedStampPatterns: StampPatternView[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  editorSource: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  estimateDepth: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  imageNamePlate: any;
  inpaintPrompt: string | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  lamaInpaint: any;
  onProcessBackButton: () => void;
  discardProcessAndExit: () => void;
  openMangaPane: () => void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  processZoom: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  removeBg: any;
  saveEditedFromProcessPane: () => void;
  archiveProcessPage: (download?: "png" | "jpg") => Promise<void>;
  // Image-layer candidates (keim 2026-12-25): same list as
  // the manga pane image placement.
  imageCandidates: ImageCandidate[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sdInpaint: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  switchTab: any;
  prompt: string;
  setTextTarget: (target: "main" | "inpaint") => void;
  // Deployment capabilities (keim 2027-01-02): grey out the
  // AI capsule when neither the aux AI nor the SD API is
  // available, and inpaint generation when the SD API is down.
  capabilities?: {
    sdapiReachable: boolean;
    ai: boolean;
  } | null;
};

export function ProcessPane({ ctx }: { ctx: ProcessPaneCtx }) {
  // Which gradient end the color picker edits (keim
  // 2026-12-24); null = picker closed.
  // Type-specific layer cell popup (keim 2026-12-25):
  // outline color/width, text settings, balloon text/kind,
  // font size, effect sliders, fill start/end color.
  const [layerCellPopup, setLayerCellPopup] = useState<string | null>(null);
  // Image-layer candidate grid (keim 2026-12-25).
  const [imageGridOpen, setImageGridOpen] = useState(false);
  const [serverSaving, setServerSaving] = useState(false);
  const [textColorTarget, setTextColorTarget] = useState<
    "text" | "stroke" | "balloon" | "balloonLine" | null
  >(null);
  // Stamp layer (keim 2026-12-28): color popup target and
  // the pattern list for the 2x5 pattern popup.
  const [stampColorTarget, setStampColorTarget] = useState<
    "stamp" | "outline"
  >("stamp");
  const [stampPatterns, setStampPatterns] = useState<StampPatternView[]>([]);
  const [stampFolders, setStampFolders] = useState<string[]>([]);
  // Layer-property stamp popup (keim 2026-12-29): starts
  // on the 2-column folder list; picking a folder shows
  // the 5-column pattern preview. null = folder list.
  const [stampPopupFolder, setStampPopupFolder] = useState<
    { archived: true } | { folder: string } | null
  >(null);
  // Installed fonts (keim 2026-12-28) for the text /
  // balloon font list popup; loaded when it opens so a
  // just-installed font appears.
  const [installedFonts, setInstalledFonts] = useState<FontView[]>([]);
  useEffect(() => {
    if (layerCellPopup === "font") {
      void loadInstalledFonts(true).then(setInstalledFonts);
    }
  }, [layerCellPopup]);
  // Draw panel on a stamp layer (keim 2026-12-28): the type
  // cell opens the stamp pattern popup instead of pen types.
  const [drawStampPatternOpen, setDrawStampPatternOpen] = useState(false);
  // Draw color popup target (keim 2026-12-28): 色 / 境界色.
  const [drawColorTarget, setDrawColorTarget] = useState<
    "color" | "outline"
  >("color");
  const {
    createEditedJob,
    editorCanSaveEdited,
    mangaEdit,
    archivedStampPatterns,
    editorSource,
    estimateDepth,
    imageNamePlate,
    inpaintPrompt,
    lamaInpaint,
    onProcessBackButton,
    discardProcessAndExit,
    openMangaPane,
    processZoom,
    removeBg,
    saveEditedFromProcessPane,
    archiveProcessPage,
    imageCandidates,
    sdInpaint,
    switchTab,
    prompt,
    setTextTarget,
    capabilities,
  } = ctx;
  const {
    AUTO_SELECT_MODELS,
    addDrawLayer,
    addTextDrawLayer,
    updateActiveTextLayer,
    addEffectDrawLayer,
    updateActiveEffectLayer,
    addGradientDrawLayer,
    addStampDrawLayer,
    updateActiveStampLayer,
    toggleStampPattern,
    selectStampType,
    addImageDrawLayer,
    updateActiveImageLayer,
    updateActiveGradientLayer,
    confirmDof,
    confirmFilter,
    cropAnchorButton,
    cropRatioButton,
    deleteDrawLayer,
    doAutoSelect,
    doCropCopy,
    doCropCut,
    doCropPaste,
    doMaskMerge,
    doMaskSeparate,
    drawEraserType,
    drawPenType,
    duplicateDrawLayer,
    mergeDrawLayerDown,
    onCropPointerCancel,
    onCropPointerDown,
    onCropPointerMove,
    onCropPointerUp,
    onDofPointerCancel,
    onDofPointerDown,
    onDofPointerMove,
    onDofPointerUp,
    onGradientPointerCancel,
    onGradientPointerDown,
    onGradientPointerMove,
    onGradientPointerUp,
    alignGradientPoint,
    confirmGradient,
    onDrawPointerCancel,
    onDrawPointerDown,
    onDrawPointerMove,
    onDrawPointerUp,
    onLayerDragPointerDown,
    onLayerDragPointerEnd,
    onLayerDragPointerMove,
    onProcessAreaClick,
    onProcessAreaPointerCancel,
    onProcessAreaPointerDown,
    onProcessAreaPointerMove,
    onProcessAreaPointerUp,
    renderInpaintBlurDenoiseCells,
    renderInpaintPopupLower,
    renderInpaintToolPanel,
    resetFilterTone,
    runFaceInpaint,
    runInpaint,
    runOutpaint,
    selectDrawLayer,
    selectFilterFunc,
    selectProcessTool,
    setDrawLayerAlpha,
    setDrawLayerBlend,
    switchDrawTool,
    toggleDrawBalloonTool,
    deleteSelectedTextItem,
    toggleBlurLink,
    toggleDrawLayerVisible,
    toggleDrawLayerLocked,
    updateDofPreview,
    updateFilterPreview,
    updateOutlineEffect,
  } = ctx.logic;
  const activeDrawLayerId = useProcessStore((s) => s.activeDrawLayerId);
  const aiAreaInsetPx = useProcessStore((s) => s.aiAreaInsetPx);
  const alphaPopupOpen = useProcessStore((s) => s.alphaPopupOpen);
  const autoSelectOpen = useProcessStore((s) => s.autoSelectOpen);
  const blendPopupOpen = useProcessStore((s) => s.blendPopupOpen);
  const blurAngle = useProcessStore((s) => s.blurAngle);
  const blurHIdx = useProcessStore((s) => s.blurHIdx);
  const blurLinked = useProcessStore((s) => s.blurLinked);
  const blurVIdx = useProcessStore((s) => s.blurVIdx);
  const colorPickerOpen = useProcessStore((s) => s.colorPickerOpen);
  const cropClosed = useProcessStore((s) => s.cropClosed);
  const cropNotice = useProcessStore((s) => s.cropNotice);
  const cropOpen = useProcessStore((s) => s.cropOpen);
  const cropSizeOpen = useProcessStore((s) => s.cropSizeOpen);
  const cropUsable = useProcessStore((s) => s.cropUsable);
  const dofBypass = useProcessStore((s) => s.dofBypass);
  const dofOpen = useProcessStore((s) => s.dofOpen);
  const dofPreviewDims = useProcessStore((s) => s.dofPreviewDims);
  const dofStrength = useProcessStore((s) => s.dofStrength);
  const dofVignette = useProcessStore((s) => s.dofVignette);
  const downloadOpen = useProcessStore((s) => s.downloadOpen);
  const drawBrush = useProcessStore((s) => s.drawBrush);
  const drawBrushChanging = useProcessStore((s) => s.drawBrushChanging);
  const drawColor = useProcessStore((s) => s.drawColor);
  const drawEraserTypeId = useProcessStore((s) => s.drawEraserTypeId);
  const drawLayers = useProcessStore((s) => s.drawLayers);
  const drawNatural = useProcessStore((s) => s.drawNatural);
  const drawOpen = useProcessStore((s) => s.drawOpen);
  const drawPenTypeId = useProcessStore((s) => s.drawPenTypeId);
  const drawTool = useProcessStore((s) => s.drawTool);
  const drawPenTool = useProcessStore((s) => s.drawPenTool);
  const drawBalloonTool = useProcessStore((s) => s.drawBalloonTool);
  const drawGuidelineTool = useProcessStore((s) => s.drawGuidelineTool);
  const setDrawGuidelineTool = useProcessStore((s) => s.setDrawGuidelineTool);
  const drawBalloonLobeIndex = useProcessStore((s) => s.drawBalloonLobeIndex);
  const drawTypeOpen = useProcessStore((s) => s.drawTypeOpen);
  const drawTextEditOpen = useProcessStore((s) => s.drawTextEditOpen);
  const editError = useProcessStore((s) => s.editError);
  const exitConfirmOpen = useProcessStore((s) => s.exitConfirmOpen);
  const eyedropperUi = useProcessStore((s) => s.eyedropperUi);
  const faceBoxes = useProcessStore((s) => s.faceBoxes);
  const filterAreaInsetPx = useProcessStore((s) => s.filterAreaInsetPx);
  const filterBypass = useProcessStore((s) => s.filterBypass);
  const filterFunc = useProcessStore((s) => s.filterFunc);
  const filterOpen = useProcessStore((s) => s.filterOpen);
  const filterPreviewDims = useProcessStore((s) => s.filterPreviewDims);
  const filterTone = useProcessStore((s) => s.filterTone);
  const gradientPoints = useProcessStore((s) => s.gradientPoints);
  const hasDrawClipboard = useProcessStore((s) => s.hasDrawClipboard);
  const inpaintDenoisePopupOpen = useProcessStore((s) => s.inpaintDenoisePopupOpen);
  const inpaintFunc = useProcessStore((s) => s.inpaintFunc);
  const inpaintOpen = useProcessStore((s) => s.inpaintOpen);
  const layerDragId = useProcessStore((s) => s.layerDragId);
  const layerOpen = useProcessStore((s) => s.layerOpen);
  const newLayerPopupOpen = useProcessStore((s) => s.newLayerPopupOpen);
  const maskBlurPopupOpen = useProcessStore((s) => s.maskBlurPopupOpen);
  const mosaicBlockIdx = useProcessStore((s) => s.mosaicBlockIdx);
  const outpaintBand = useProcessStore((s) => s.outpaintBand);
  const outpaintDir = useProcessStore((s) => s.outpaintDir);
  const outpaintPreview = useProcessStore((s) => s.outpaintPreview);
  const panelCapacity = useProcessStore((s) => s.panelCapacity);
  const panelMask = useProcessStore((s) => s.panelMask);
  const panelOrigin = useProcessStore((s) => s.panelOrigin);
  const setAlphaPopupOpen = useProcessStore((s) => s.setAlphaPopupOpen);
  const setAutoSelectOpen = useProcessStore((s) => s.setAutoSelectOpen);
  const setBlendPopupOpen = useProcessStore((s) => s.setBlendPopupOpen);
  const setBlurAngle = useProcessStore((s) => s.setBlurAngle);
  const setBlurHIdx = useProcessStore((s) => s.setBlurHIdx);
  const setBlurVIdx = useProcessStore((s) => s.setBlurVIdx);
  const setColorPickerOpen = useProcessStore((s) => s.setColorPickerOpen);
  const setCropSizeOpen = useProcessStore((s) => s.setCropSizeOpen);
  const setDofBypass = useProcessStore((s) => s.setDofBypass);
  const setDofStrength = useProcessStore((s) => s.setDofStrength);
  const setDofVignette = useProcessStore((s) => s.setDofVignette);
  const setDrawBrush = useProcessStore((s) => s.setDrawBrush);
  const setDrawBrushChanging = useProcessStore((s) => s.setDrawBrushChanging);
  const setDrawColor = useProcessStore((s) => s.setDrawColor);
  const setDrawEraserTypeId = useProcessStore((s) => s.setDrawEraserTypeId);
  const setDrawPenTypeId = useProcessStore((s) => s.setDrawPenTypeId);
  const setDrawTypeOpen = useProcessStore((s) => s.setDrawTypeOpen);
  const setDrawTextEditOpen = useProcessStore((s) => s.setDrawTextEditOpen);
  const setExitConfirmOpen = useProcessStore((s) => s.setExitConfirmOpen);
  const setFaceBoxes = useProcessStore((s) => s.setFaceBoxes);
  const setFilterBypass = useProcessStore((s) => s.setFilterBypass);
  const setFilterTone = useProcessStore((s) => s.setFilterTone);
  const setInpaintDenoisePopupOpen = useProcessStore((s) => s.setInpaintDenoisePopupOpen);
  const setNewLayerPopupOpen = useProcessStore((s) => s.setNewLayerPopupOpen);
  const setMaskBlurChanging = useProcessStore((s) => s.setMaskBlurChanging);
  const setMaskBlurPopupOpen = useProcessStore((s) => s.setMaskBlurPopupOpen);
  const setMosaicBlockIdx = useProcessStore((s) => s.setMosaicBlockIdx);
  const sizeAreaInsetPx = useProcessStore((s) => s.sizeAreaInsetPx);
  const tone = useProcessStore((s) => s.tone);
  const processBox = useProcessStore((s) => s.processBox);
  const panelDisplayAnchor = useProcessStore((s) => s.panelDisplayAnchor);
  // The 画像加工 drawing canvas's rectangle: the Editor image's
  // drawn (object-contain) area inside the process image area,
  // computed with the same letterbox math as maskRect.
  let drawRect: { left: number; top: number; w: number; h: number } | null = null;
  // Outpaint centering (keim 2026-12-14): reserve 128px of
  // space on every side for the expansion.
  const outpaintMargin =
    inpaintOpen && inpaintFunc === "outpaint" ? 128 : 0;
  // Logical image size = panel mask bbox exactly (keim
  // 2026-12-26, no 512 floor); capacity is allocation only
  // and never shown. The layer canvases keep source coordinates,
  // mapped into the logical frame by contentRect below.
  const panelBBox = drawNatural
    ? panelMaskBBox(panelMask, drawNatural, panelOrigin)
    : null;
  const panelLogical = drawNatural
    ? panelLogicalSize(panelMask, drawNatural, panelOrigin)
    : null;
  // The display frame stays the pre-generation logical size
  // even while an outpaint result preview is showing (keim
  // 2026-12-30): the result's original part must sit at the
  // same position and size as before generation, with the
  // band extending into the reserved margin. Basing the
  // frame on the expanded size shrank and shifted everything.
  const displayBase = panelLogical;
  const displayNatural = displayBase
    ? {
        w: displayBase.w + outpaintMargin * 2,
        h: displayBase.h + outpaintMargin * 2,
      }
    : null;
  if (
    panelDisplayAnchor &&
    panelBBox &&
    panelLogical &&
    !outpaintPreview &&
    !outpaintMargin
  ) {
    drawRect = {
      left: panelDisplayAnchor.ox + panelBBox.minX * panelDisplayAnchor.scale,
      top: panelDisplayAnchor.oy + panelBBox.minY * panelDisplayAnchor.scale,
      w: panelLogical.w * panelDisplayAnchor.scale,
      h: panelLogical.h * panelDisplayAnchor.scale,
    };
  } else if (processBox && displayNatural && processBox.w > 0 && processBox.h > 0) {
    const aspect = displayNatural.w / displayNatural.h;
    let w = processBox.w;
    let h = w / aspect;
    if (h > processBox.h) {
      h = processBox.h;
      w = h * aspect;
    }
    drawRect = {
      left: (processBox.w - w) / 2,
      top: (processBox.h - h) / 2,
      w,
      h,
    };
  }
  // Where the current working-size content sits inside
  // drawRect. It does not move while an outpaint result
  // preview is showing (keim 2026-12-30).
  const contentRect =
    drawRect && drawNatural && displayNatural && panelBBox && panelLogical && (outpaintPreview || outpaintMargin)
      ? {
          // Capacity canvas origin sits at -bbox.min inside
          // the (expanded) bbox frame.
          left:
            drawRect.left +
            ((outpaintMargin - panelBBox.minX) / displayNatural.w) *
              drawRect.w,
          top:
            drawRect.top +
            ((outpaintMargin - panelBBox.minY) / displayNatural.h) *
              drawRect.h,
          w: (panelCapacity.w / displayNatural.w) * drawRect.w,
          h: (panelCapacity.h / displayNatural.h) * drawRect.h,
        }
      : panelDisplayAnchor && drawNatural && !outpaintPreview && !outpaintMargin
        ? {
            left: panelDisplayAnchor.ox,
            top: panelDisplayAnchor.oy,
            w: panelCapacity.w * panelDisplayAnchor.scale,
            h: panelCapacity.h * panelDisplayAnchor.scale,
          }
        : drawRect && drawNatural && panelBBox && panelLogical
          ? {
              left:
                drawRect.left -
                (panelBBox.minX / panelLogical.w) * drawRect.w,
              top:
                drawRect.top -
                (panelBBox.minY / panelLogical.h) * drawRect.h,
              w: (panelCapacity.w / panelLogical.w) * drawRect.w,
              h: (panelCapacity.h / panelLogical.h) * drawRect.h,
            }
        : (drawRect ?? { left: 0, top: 0, w: 0, h: 0 });
  // Zoom transform origin: the AREA center for every
  // stacked element (keim bug 2026-12-19). The zoom math
  // is focal-around-area-center; with the CSS default
  // (each element's own center), elements whose geometry
  // differs (backdrop vs capacity canvases) scale around
  // different points and drift apart, and a capacity
  // change on mask drop shifted the image on screen.
  const zoomOrigin = (left: number, top: number) =>
    processBox
      ? `${processBox.w / 2 - left}px ${processBox.h / 2 - top}px`
      : undefined;
  const previewRect =
    drawRect && displayNatural && outpaintMargin
      ? {
          left: drawRect.left + (outpaintMargin / displayNatural.w) * drawRect.w,
          top: drawRect.top + (outpaintMargin / displayNatural.h) * drawRect.h,
          w: ((displayNatural.w - outpaintMargin * 2) / displayNatural.w) * drawRect.w,
          h: ((displayNatural.h - outpaintMargin * 2) / displayNatural.h) * drawRect.h,
        }
      : drawRect;
  // Outpaint result preview rect (keim 2026-12-30): the
  // expanded image placed so its original part overlays the
  // pre-generation image (previewRect) exactly — the band
  // extends into the margin on the expansion side. This is
  // also the dashed outline's rect. (The canvas used to get
  // previewRect's corner with drawRect's size, overflowing
  // the outline on the right/bottom.)
  const outpaintResultRect =
    outpaintPreview && previewRect && displayNatural && drawRect
      ? {
          left:
            previewRect.left -
            (outpaintPreview.dx / displayNatural.w) * drawRect.w,
          top:
            previewRect.top -
            (outpaintPreview.dy / displayNatural.h) * drawRect.h,
          w: (outpaintPreview.w / displayNatural.w) * drawRect.w,
          h: (outpaintPreview.h / displayNatural.h) * drawRect.h,
        }
      : null;
  // The draw brush diameter is specified in image pixels; the
  // sample circle's on-screen size follows the displayed image
  // size and the pinch zoom.
  const drawSampleDiameter =
    drawRect && panelLogical
      ? drawBrush * (drawRect.w / panelLogical.w) * processZoom.scale
      : drawBrush;
  // Whether the active drawing layer is currently shown; its
  // canvases (current + input surface) follow this, while the
  // composites bake hidden inactive layers out at rebuild time.
  const activeLayerVisible =
    drawLayers.find((l) => l.id === activeDrawLayerId)?.visible ?? true;
  // Alpha gradient preview replaces the subject (keim
  // 2026-12-23): the faded result must not show the source
  // through its transparent side, so the subject canvases
  // hide while the session runs (the input surface stays —
  // it carries the drag points' pointer handling).
  const gradientActive = filterOpen && filterFunc === "gradient";
  const subjectVisible = activeLayerVisible && !gradientActive;
  // The active layer's blend mode / opacity: the current and
  // input canvases carry them as style (opacity + mix-blend-mode,
  // whose "normal" is canvas's "source-over").
  const activeLayerEntry = drawLayers.find(
    (l) => l.id === activeDrawLayerId,
  );
  const activeBlend = activeLayerEntry?.blend ?? "source-over";
  const activeAlpha = activeLayerEntry?.alpha ?? 100;
  const activeVisible = activeLayerEntry?.visible ?? true;
  const activeLocked = activeLayerEntry?.locked ?? false;
  const belowLocked = (() => { const i = drawLayers.findIndex((l) => l.id === activeDrawLayerId); return i > 0 ? (drawLayers[i - 1]?.locked ?? false) : false; })();
  const activeText = activeLayerEntry?.text ?? null;
  const activeEffect = activeLayerEntry?.effect ?? null;
  const activeGradient = activeLayerEntry?.gradient ?? null;
  const activeImage = activeLayerEntry?.image ?? null;
  const activeStamp = activeLayerEntry?.stamp ?? null;
  // While one stamp paste is selected, the size cells show
  // that stamp's size (keim 2027-01-02); otherwise the
  // layer's next-paste size.
  const activeStampSize =
    activeLayerEntry?.stampSelectedSize ?? activeStamp?.size ?? 0;
  const activePainted = activeLayerEntry?.painted ?? false;
  const activeOutline: LayerOutlineEffect = activeLayerEntry?.outline ?? {
    ...DEFAULT_OUTLINE_EFFECT,
    enabled: false,
  };
  // Layer panel rework (keim 2026-12-25): row 2 from bottom
  // is 表示/ロック/複製/統合/マスク統合/削除; row 3 switches
  // five cells by layer type. Popups stack above row 3.
  const layerKind = activeStamp
    ? "stamp"
    : activeImage
    ? "image"
    : activeText
      ? activeText.variant === "text"
        ? "text"
        : "balloon"
      : activeEffect
        ? "effect"
        : activeGradient
          ? "fill"
          : "normal";
  // Balloon draw tool toggle (keim 2026-12-28; テキスト
  // deleted 2026-12-30): フキダシ / しっぽ.
  const isBalloonLayer = layerKind === "balloon";
  // Lobe lettering target (keim 2026-12-28): the text
  // edit popup and the draw 文字サイズ slider act on the
  // balloon last touched in the draw tools (-1 primary).
  // Layer-panel cells keep acting on the primary.
  const activeLobeIndex =
    (isBalloonLayer && activeText?.balloon) ||
    activeText?.variant === "text"
      ? drawBalloonLobeIndex
      : -1;
  const activeLobeParams = activeText
    ? lobeParams(activeText, activeLobeIndex)
    : null;
  // Shared properties (keim 2026-12-29): shared fields go
  // to the layer params so every balloon / text follows;
  // only text + offset stay on that lobe / item.
  const updateActiveLobeParams = (
    params: NonNullable<typeof activeLobeParams>,
  ) => {
    if (!activeText) return;
    if (activeLobeIndex < 0) {
      updateActiveTextLayer({ params });
      return;
    }
    const shared = {
      ...params,
      text: activeText.params.text,
      offsetX: activeText.params.offsetX,
      offsetY: activeText.params.offsetY,
    };
    if (activeText.variant === "text") {
      updateActiveTextLayer({ params });
    } else {
      updateActiveTextLayer({
        params: shared,
        extraBalloons: (activeText.extraBalloons ?? []).map((b, i) =>
          i === activeLobeIndex
            ? {
                ...b,
                text: params.text,
                offsetX: params.offsetX,
                offsetY: params.offsetY,
              }
            : b,
        ),
      });
    }
  };
  // Draw color popup linkage (keim 2026-12-28): the popup
  // edits 色 and 境界色. Normal / text / balloon / stamp
  // link both to their layer colors (balloon 色 = balloon
  // background fill). Fill instead edits 始点色 and 終点色
  // (keim 2026-12-28). Effect / image have no outline
  // color, so 境界色 is disabled and 色 links to the layer
  // setting color (effect = line color; image has no color
  // setting, so the draw color itself — drawing on it
  // rasterizes to a normal layer). Locked layers keep
  // their parameters (the update functions guard), so the
  // targets disable except the plain draw color on
  // normal / image. The "outline" target slot doubles as
  // the fill end color.
  const drawLinkedColor =
    layerKind === "stamp"
      ? (activeStamp?.color ?? drawColor)
      : layerKind === "text"
        ? (activeText?.params.color ?? drawColor)
        : layerKind === "balloon"
          ? (activeText?.balloon?.fill ?? "#ffffff")
          : layerKind === "fill"
            ? (activeGradient?.leftColor ?? drawColor)
            : layerKind === "effect"
              ? (activeEffect?.color ?? drawColor)
              : drawColor;
  const drawOutlineSelectable =
    layerKind === "normal" ||
    layerKind === "text" ||
    layerKind === "balloon" ||
    layerKind === "stamp" ||
    layerKind === "fill";
  const drawOutlineColor =
    layerKind === "fill"
      ? (activeGradient?.rightColor ?? "#ffffff")
      : layerKind === "stamp"
        ? (activeStamp?.outlineColor ?? "#ffffff")
        : layerKind === "text"
        ? (activeText?.outline?.color ?? DEFAULT_TEXT_OUTLINE_EFFECT.color)
        : layerKind === "balloon"
          ? (activeText?.outline?.color ??
            DEFAULT_BALLOON_OUTLINE_EFFECT.color)
          : activeOutline.color;
  // Balloon with no balloon shape has no background color to
  // edit (same as the balloon color button in layer edit).
  const drawColorSelectable =
    layerKind !== "balloon" || !!activeText?.balloon;
  const drawColorTargetEffective: "color" | "outline" =
    !drawColorSelectable
      ? "outline"
      : !drawOutlineSelectable
        ? "color"
        : drawColorTarget;
  const drawColorLocked =
    activeLocked && layerKind !== "normal" && layerKind !== "image";
  const applyDrawLinkedColor = (color: string) => {
    if (drawColorTargetEffective === "outline") {
      if (layerKind === "stamp") {
        updateActiveStampLayer({ outlineColor: color });
      } else if (layerKind === "text" && activeText) {
        updateActiveTextLayer({
          outline: {
            ...(activeText.outline ?? DEFAULT_TEXT_OUTLINE_EFFECT),
            color,
          },
        });
      } else if (layerKind === "balloon" && activeText) {
        updateActiveTextLayer({
          outline: {
            ...(activeText.outline ?? DEFAULT_BALLOON_OUTLINE_EFFECT),
            color,
          },
        });
      } else if (layerKind === "fill") {
        updateActiveGradientLayer({ rightColor: color });
      } else if (layerKind === "normal") {
        updateOutlineEffect({ color });
      }
      return;
    }
    if (layerKind === "stamp") {
      // Stamp color also updates the draw color (keim
      // 2026-12-28 judgment, kept from the stamp linkage).
      setDrawColor(color);
      updateActiveStampLayer({ color });
    } else if (layerKind === "text" && activeText) {
      updateActiveTextLayer({
        params: { ...activeText.params, color },
      });
    } else if (layerKind === "balloon" && activeText?.balloon) {
      const b = activeText.balloon;
      updateActiveTextLayer({
        balloon: { ...b, fill: color },
      });
    } else if (layerKind === "fill") {
      updateActiveGradientLayer({ leftColor: color });
    } else if (layerKind === "effect") {
      updateActiveEffectLayer({ color });
    } else {
      setDrawColor(color);
    }
  };
  useEffect(() => {
    if (layerCellPopup === "stampPattern" || drawStampPatternOpen) {
      void listStampLibrary().then((lib) => {
        setStampPatterns(lib.patterns);
        setStampFolders(lib.folders);
      });
    }
    if (layerCellPopup === "stampPattern") {
      setStampPopupFolder(null);
    }
  }, [layerCellPopup, drawStampPatternOpen]);

  // Stamp lists (keim 2026-12-28, multi-stamp): the
  // layer-edit list checkbox-selects (top-left) which
  // stamps this layer can use. Since 2026-12-29 it opens
  // on a 2-column folder list (アーカイブ / ルート / each
  // files/stamps/ folder); picking one shows the 5-column
  // preview, with a back button at the top-left. Upload
  // from the layer property is gone (keim 2026-12-29) —
  // the list pane's stamp tab is the upload route. The
  // draw-type list selects among the layer's usable
  // stamps, with ランダム at the head; new pastes adopt
  // the selected (or a random usable) stamp.
  const renderStampPatternPopup = (
    mode: "layer" | "draw",
    onPicked?: () => void,
  ) => {
    if (!activeStamp) return null;
    const entryOf = (pattern: StampPatternView) =>
      activeStamp.patterns.find((pat) =>
        pattern.patternFile
          ? pat.file === pattern.patternFile
          : !pat.file && pat.id === pattern.id,
      );
    const cell = (pattern: StampPatternView, archived: boolean) => {
      const entry = entryOf(pattern);
      const checked = !!entry && entry.enabled !== false;
      return (
        <button
          key={`${archived ? "archived" : "global"}-${pattern.patternFile ?? pattern.id}`}
          type="button"
          aria-label={`${archived ? "アーカイブスタンプ" : "スタンプパターン"} ${pattern.name}`}
          aria-pressed={checked}
          onClick={() => void toggleStampPattern(pattern)}
          className="relative flex items-center justify-center p-1"
          style={{
            minHeight: "3.25rem",
            backgroundColor: "#000000",
            outline: checked ? "3px solid var(--accent)" : undefined,
            outlineOffset: "-3px",
          }}
        >
          <span
            aria-hidden="true"
            data-stamp-check={checked ? "on" : "off"}
            className="absolute left-0.5 top-0.5 flex items-center justify-center text-[10px] font-bold text-white"
            style={{
              width: "1rem", height: "1rem",
              border: "2px solid #ffffff",
              backgroundColor: checked ? "var(--accent)" : "transparent",
            }}
          >
            {checked ? "✓" : ""}
          </span>
          <img src={pattern.imageUrl} alt="" draggable={false} style={{ width: "2.5rem", height: "2.5rem", objectFit: "contain" }} />
        </button>
      );
    };
    if (mode === "draw") {
      const usable = usableStampPatterns(activeStamp);
      const typeCell = (
        id: string,
        label: string,
        imageUrl: string | null,
      ) => {
        const selected = activeStamp.activePatternId === id;
        return (
          <button
            key={`type-${id}`}
            type="button"
            aria-label={`スタンプタイプ ${label}`}
            aria-pressed={selected}
            onClick={() => {
              selectStampType(id);
              onPicked?.();
            }}
            className="flex flex-col items-center justify-center gap-0.5 p-1 text-[10px] font-semibold text-white"
            style={{
              minHeight: "3.25rem",
              backgroundColor: "#000000",
              outline: selected ? "3px solid var(--accent)" : undefined,
              outlineOffset: "-3px",
            }}
          >
            {imageUrl ? (
              <img src={imageUrl} alt="" draggable={false} style={{ width: "2.5rem", height: "2.5rem", objectFit: "contain" }} />
            ) : (
              <span className="text-sm">ランダム</span>
            )}
          </button>
        );
      };
      return (
        <div style={{ maxHeight: "40vh", overflowY: "auto" }}>
          <div className="grid grid-cols-5 gap-1">
            {typeCell(STAMP_RANDOM, "ランダム", null)}
            {usable.map((pat) =>
              typeCell(pat.id, pat.id, pat.url ?? `files/stamps/${pat.id}.png`),
            )}
          </div>
        </div>
      );
    }
    if (stampPopupFolder === null) {
      const folderCell = (
        label: string,
        count: number,
        target: { archived: true } | { folder: string },
      ) => (
        <button
          key={label}
          type="button"
          aria-label={`スタンプフォルダ ${label}`}
          onClick={() => setStampPopupFolder(target)}
          className="flex items-center gap-2 border border-[var(--border)] bg-[var(--surface-alt)] px-2 py-1 text-left"
          style={{ minHeight: "3.25rem" }}
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" /></svg>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-semibold leading-tight">{label}</span>
            <span className="block text-[10px] leading-tight text-[var(--dim)]">{`${count}種`}</span>
          </span>
        </button>
      );
      return (
        <div style={{ maxHeight: "40vh", overflowY: "auto" }}>
          <div className="grid grid-cols-2 gap-1">
            {archivedStampPatterns.length > 0 &&
              folderCell("アーカイブ", archivedStampPatterns.length, { archived: true })}
            {folderCell(
              "ルート",
              stampPatterns.filter((sp) => sp.folder === "").length,
              { folder: "" },
            )}
            {stampFolders.map((folder) =>
              folderCell(
                folder,
                stampPatterns.filter((sp) => sp.folder === folder).length,
                { folder },
              ),
            )}
          </div>
        </div>
      );
    }
    const inArchived = "archived" in stampPopupFolder;
    const shownPatterns = inArchived
      ? archivedStampPatterns
      : stampPatterns.filter(
          (sp) => sp.folder === (stampPopupFolder as { folder: string }).folder,
        );
    return (
      <div style={{ maxHeight: "40vh", overflowY: "auto" }}>
        <div className="flex items-center gap-1 pb-1">
          <button
            type="button"
            aria-label="フォルダ一覧に戻る"
            onClick={() => setStampPopupFolder(null)}
            className="flex items-center gap-1 border border-[var(--border)] bg-[var(--surface-alt)] px-2 py-1 text-xs font-semibold rounded-[var(--radius)]"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m15 18-6-6 6-6" /></svg>
            フォルダ
          </button>
          <span className="min-w-0 truncate text-xs font-semibold text-[var(--dim)]">
            {inArchived
              ? "アーカイブ"
              : (stampPopupFolder as { folder: string }).folder || "ルート"}
          </span>
        </div>
        {shownPatterns.length === 0 ? (
          <p className="px-1 py-2 text-sm text-[var(--dim)]">このフォルダにはスタンプがありません。</p>
        ) : (
          <div className="grid grid-cols-5 gap-1">
            {shownPatterns.map((pattern) => cell(pattern, inArchived))}
          </div>
        )}
      </div>
    );
  };
  const closeLayerPopups = () => {
    setBlendPopupOpen(false);
    setAlphaPopupOpen(false);
    setLayerCellPopup(null);
  };
  // Layer operation-panel popups (sliders etc.) close
  // when the current layer changes (keim 2026-12-30):
  // they edit the previous layer's parameters, so keeping
  // them open across a selection change is misleading.
  useEffect(() => {
    closeLayerPopups();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeDrawLayerId]);
  const toggleLayerCellPopup = (name: string) => {
    setBlendPopupOpen(false);
    setAlphaPopupOpen(false);
    setNewLayerPopupOpen(false);
    setLayerCellPopup((v) => (v === name ? null : name));
  };
  const layerCell = (
    label: string,
    value: string,
    aria: string,
    onClick: () => void,
    opts?: {
      pressed?: boolean;
      disabled?: boolean;
      swatch?: string;
      valueFontFamily?: string;
    },
  ) => (
    <button
      type="button"
      aria-label={aria}
      aria-pressed={opts?.pressed}
      disabled={opts?.disabled ?? activeLocked}
      onClick={onClick}
      className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 disabled:opacity-50"
      style={{ minHeight: "3.25rem" }}
    >
      <span className="whitespace-nowrap font-semibold leading-none" style={{ fontSize: label.length > 5 ? "0.65rem" : "0.75rem" }}>{label}</span>
      {opts?.swatch ? (
        <span
          aria-hidden="true"
          className="block h-4 w-8 border border-[var(--border)]"
          style={{ backgroundColor: opts.swatch }}
        />
      ) : (
        <span
          className="whitespace-nowrap font-semibold leading-tight"
          style={{
            fontSize: opts?.valueFontFamily ? "1rem" : "0.65rem",
            fontFamily: opts?.valueFontFamily
              ? `"${opts.valueFontFamily.replace(/["\\]/g, "\\$&")}"`
              : undefined,
          }}
        >
          {value}
        </span>
      )}
    </button>
  );
  const blendCell = () =>
    layerCell(
      "合成",
      DRAW_BLEND_MODES.find((m: any) => m.value === activeBlend)?.label ?? "通常",
      "レイヤーの合成",
      () => {
        setAlphaPopupOpen(false);
        setLayerCellPopup(null);
        setNewLayerPopupOpen(false);
        setBlendPopupOpen((v) => !v);
      },
      { pressed: blendPopupOpen },
    );
  const alphaCell = () =>
    layerCell("アルファ", `${activeAlpha}%`, "レイヤーのアルファ", () => {
      setBlendPopupOpen(false);
      setLayerCellPopup(null);
      setNewLayerPopupOpen(false);
      setAlphaPopupOpen((v) => !v);
    }, { pressed: alphaPopupOpen });
  // フォント cell (keim 2026-12-28): replaces the old 寄せ
  // cell (文字寄せは左寄せ固定). Tap opens the font list
  // popup; the label is フォント and the value is the glyph
  // sample あA１ rendered in the selected font (not the
  // family name).
  const fontCell = () =>
    layerCell(
      "フォント",
      "あA１",
      "テキストのフォント",
      () => toggleLayerCellPopup("font"),
      {
        pressed: layerCellPopup === "font",
        valueFontFamily: activeText?.params.fontFamily ?? "sans-serif",
      },
    );
  // 設定 cell (keim 2026-12-28): label 設定, value stays
  // the font size; popup holds direction toggle, 文字サイズ
  // and フキダシ太さ / 輪郭線太さ.
  const settingCell = () =>
    layerCell(
      "設定",
      `${activeText?.params.fontSize ?? 0}px`,
      "テキストの設定",
      () => toggleLayerCellPopup("size"),
      { pressed: layerCellPopup === "size" },
    );

  const activeBlendStyle = {
    opacity: activeAlpha / 100,
    mixBlendMode: (activeBlend === "source-over"
      ? "normal"
      : activeBlend) as React.CSSProperties["mixBlendMode"],
  };

  // Color-temperature preview: an SVG feColorMatrix with the
  // shared channel gains, referenced from the image's CSS filter
  // while the temperature is non-zero.
  const toneTempGains = temperatureGains(tone.temperature);
  const toneTempMatrix =
    `${toneTempGains.r} 0 0 0 0 0 ${toneTempGains.g} 0 0 0 ` +
    `0 0 ${toneTempGains.b} 0 0 0 0 0 1 0`;
  return (
      <section
        aria-label="画像加工"
        className="relative grid h-full min-h-0 min-w-0"
        style={{
          gridTemplateRows: "1fr",
          gridTemplateColumns: "minmax(0, 1fr)",
        }}
      >
        <div className="relative min-h-0 min-w-0">
          {/* A manga panel edit carries its own layers and
              page size, so it must open even when the Editor
              has no image loaded (keim 2026-12-24); the
              Editor-image gate is only for a normal
              generated-image visit. */}
          {mangaEdit != null ||
          (editorSource.kind !== "none" && editorSource.displayUrl) ? (
            <>
              <div
                data-process-area
                ref={(el) => {
                  processBoxRef.current = el;
                  processZoom.areaRef.current = el;
                }}
                {...processZoom.handlers}
                onPointerDown={onProcessAreaPointerDown}
                onPointerMove={onProcessAreaPointerMove}
                onPointerUp={onProcessAreaPointerUp}
                onPointerCancel={onProcessAreaPointerCancel}
                onClick={onProcessAreaClick}
                className="absolute inset-0 flex items-center justify-center overflow-hidden bg-[var(--surface-alt)]"
                style={{
                  touchAction: "none",
                  // Center the view in the area the floating
                  // capsule menu does not cover (menu height
                  // 3.375rem + its 0.5rem bottom offset).
                  bottom:
                    filterAreaInsetPx != null
                      ? `${filterAreaInsetPx}px`
                      : aiAreaInsetPx != null
                        ? `${aiAreaInsetPx}px`
                        : sizeAreaInsetPx != null
                        ? `${sizeAreaInsetPx}px`
                        : "calc(3.875rem + env(safe-area-inset-bottom))",
                }}
              >
                {drawRect && (
                  <div
                    aria-hidden="true"
                    data-draw-backdrop="true"
                    className="absolute"
                    style={{
                      left: drawRect.left,
                      top: drawRect.top,
                      width: drawRect.w,
                      height: drawRect.h,
                      backgroundColor: "#f0f0f0",
                      backgroundImage:
                        "repeating-conic-gradient(#c6c6c6 0% 25%, #f0f0f0 0% 50%)",
                      backgroundSize: "16px 16px",
                      transform: processZoom.transform,
                      transformOrigin: zoomOrigin(drawRect.left, drawRect.top),
                    }}
                  />
                )}
                {/* The bottom of the stack is the
                    checkerboard backdrop above (a repeating
                    CSS pattern at the source image's size —
                    never edited, so it costs no image
                    memory). There is no base <img>: the
                    source image itself is the initial layer
                    in the canvas stack. */}
                {/* Canvas stack (bottom to top): lower
                    composite / current layer / filter preview /
                    input surface / one canvas per upper layer. The upper
                    canvases sit above the input surface (so
                    an in-progress stroke is correctly occluded
                    by upper layers) but have pointerEvents:
                    none, so pointer input still reaches the
                    input surface below them. Each upper canvas
                    carries its layer's blend / alpha as CSS
                    (like the current layer's canvas), so upper
                    layers blend against the whole stack below
                    them — a single shared upper composite
                    could not do that (its bottom layer baked
                    against transparency and displayed as a
                    normal blend). */}
                {drawRect && drawNatural && (
                  <canvas
                    ref={drawLowerRef}
                    data-draw-lower-canvas="true"
                    aria-hidden="true"
                    width={panelCapacity.w}
                    height={panelCapacity.h}
                    className="absolute"
                    style={{
                      left: contentRect.left,
                      top: contentRect.top,
                      width: contentRect.w,
                      height: contentRect.h,
                      pointerEvents: "none",
                      transform: processZoom.transform,
                      transformOrigin: zoomOrigin(contentRect.left, contentRect.top),
                    }}
                  />
                )}
                {drawRect && drawNatural && (
                  <canvas
                    ref={drawOutlineBelowRef}
                    data-draw-outline-below="true"
                    aria-hidden="true"
                    width={panelCapacity.w}
                    height={panelCapacity.h}
                    className="absolute"
                    style={{
                      left: contentRect.left,
                      top: contentRect.top,
                      width: contentRect.w,
                      height: contentRect.h,
                      pointerEvents: "none",
                      transform: processZoom.transform,
                      transformOrigin: zoomOrigin(contentRect.left, contentRect.top),
                      visibility: subjectVisible
                        ? undefined
                        : "hidden",
                    }}
                  />
                )}
                {drawRect && drawNatural && (
                  <canvas
                    ref={drawCurrentRef}
                    data-draw-canvas="true"
                    aria-hidden="true"
                    width={panelCapacity.w}
                    height={panelCapacity.h}
                    className="absolute"
                    style={{
                      left: contentRect.left,
                      top: contentRect.top,
                      width: contentRect.w,
                      height: contentRect.h,
                      pointerEvents: "none",
                      transform: processZoom.transform,
                      transformOrigin: zoomOrigin(contentRect.left, contentRect.top),
                      // The preview is a selection-masked
                      // patch over the visible source layer
                      // (keim 2026-12-10), exactly like the
                      // confirmed result layer will sit.
                      visibility: subjectVisible
                        ? undefined
                        : "hidden",
                      ...activeBlendStyle,
                    }}
                  />
                )}
                {drawRect && drawNatural && (
                  <canvas
                    ref={drawOutlineAboveRef}
                    data-draw-outline-above="true"
                    aria-hidden="true"
                    width={panelCapacity.w}
                    height={panelCapacity.h}
                    className="absolute"
                    style={{
                      left: contentRect.left,
                      top: contentRect.top,
                      width: contentRect.w,
                      height: contentRect.h,
                      pointerEvents: "none",
                      transform: processZoom.transform,
                      transformOrigin: zoomOrigin(contentRect.left, contentRect.top),
                      visibility: subjectVisible
                        ? undefined
                        : "hidden",
                    }}
                  />
                )}
                {/* Filter / focus-depth parameter previews
                    (keim 2026-12-27): the preview patch sits
                    directly above the active layer (where the
                    confirmed result layer will be inserted),
                    below the input surface and the upper
                    layers, so upper layers composite over it
                    during parameter changes. The active
                    outline stays below the patch, matching
                    the confirmed stack; upper outlines ride
                    with their subjects above. */}
                {dofOpen && dofPreviewDims && drawRect && drawNatural && (
                  <canvas
                    ref={dofPreviewCanvasRef}
                    data-dof-preview="true"
                    aria-hidden="true"
                    width={dofPreviewDims.w}
                    height={dofPreviewDims.h}
                    className="absolute"
                    style={{
                      left: contentRect.left,
                      top: contentRect.top,
                      width: contentRect.w,
                      height: contentRect.h,
                      pointerEvents: "none",
                      transform: processZoom.transform,
                      transformOrigin: zoomOrigin(contentRect.left, contentRect.top),
                      visibility: dofBypass ? "hidden" : undefined,
                    }}
                  />
                )}
                {(filterFunc === "tone" ||
                  filterFunc === "gradient" ||
                  filterFunc === "blur" ||
                  filterFunc === "mosaic") &&
                  filterPreviewDims && drawRect && drawNatural && (
                  <canvas
                    ref={filterPreviewCanvasRef}
                    data-filter-preview="true"
                    aria-hidden="true"
                    width={filterPreviewDims.w}
                    height={filterPreviewDims.h}
                    className="absolute"
                    style={{
                      left: contentRect.left,
                      top: contentRect.top,
                      width: contentRect.w,
                      height: contentRect.h,
                      visibility: filterBypass ? "hidden" : undefined,
                      pointerEvents: "none",
                      transform: processZoom.transform,
                      transformOrigin: zoomOrigin(contentRect.left, contentRect.top),
                      // The gradient preview stands in for
                      // the subject, so it carries the
                      // layer's blend / alpha like it.
                      ...(filterFunc === "gradient"
                        ? activeBlendStyle
                        : {}),
                    }}
                  />
                )}
                {drawRect && drawNatural && (
                  <canvas
                    ref={drawPreviewRef}
                    data-draw-preview-canvas="true"
                    aria-label="描画エリア"
                    width={outpaintPreview?.w ?? panelCapacity.w}
                    height={outpaintPreview?.h ?? panelCapacity.h}
                    data-outpaint-margin={outpaintMargin || undefined}
                    onPointerDown={dofOpen ? onDofPointerDown : gradientActive ? onGradientPointerDown : cropOpen || layerOpen || inpaintOpen || (filterOpen && !filterFunc) || (drawOpen && activeText) ? onCropPointerDown : onDrawPointerDown}
                    onPointerMove={dofOpen ? onDofPointerMove : gradientActive ? onGradientPointerMove : cropOpen || layerOpen || inpaintOpen || (filterOpen && !filterFunc) || (drawOpen && activeText) ? onCropPointerMove : onDrawPointerMove}
                    onPointerUp={dofOpen ? onDofPointerUp : gradientActive ? onGradientPointerUp : cropOpen || layerOpen || inpaintOpen || (filterOpen && !filterFunc) || (drawOpen && activeText) ? onCropPointerUp : onDrawPointerUp}
                    onPointerCancel={dofOpen ? onDofPointerCancel : gradientActive ? onGradientPointerCancel : cropOpen || layerOpen || inpaintOpen || (filterOpen && !filterFunc) || (drawOpen && activeText) ? onCropPointerCancel : onDrawPointerCancel}
                    className="absolute"
                    style={{
                      left:
                        outpaintResultRect?.left ??
                        (outpaintMargin
                          ? (previewRect?.left ?? drawRect.left)
                          : contentRect.left),
                      top:
                        outpaintResultRect?.top ??
                        (outpaintMargin
                          ? (previewRect?.top ?? drawRect.top)
                          : contentRect.top),
                      width:
                        outpaintResultRect?.w ??
                        (outpaintMargin ? drawRect.w : contentRect.w),
                      height:
                        outpaintResultRect?.h ??
                        (outpaintMargin ? drawRect.h : contentRect.h),
                      touchAction: "none",
                      cursor: "crosshair",
                      transform: processZoom.transform,
                      transformOrigin: zoomOrigin(
                        outpaintResultRect?.left ??
                          (outpaintMargin
                            ? (previewRect?.left ?? drawRect.left)
                            : contentRect.left),
                        outpaintResultRect?.top ??
                          (outpaintMargin
                            ? (previewRect?.top ?? drawRect.top)
                            : contentRect.top),
                      ),
                      visibility: activeLayerVisible
                        ? undefined
                        : "hidden",
                      ...activeBlendStyle,
                    }}
                  />
                )}
                {drawRect &&
                  drawNatural &&
                  drawLayers
                    .slice(
                      drawLayers.findIndex(
                        (l) => l.id === activeDrawLayerId,
                      ) + 1,
                    )
                    .flatMap((l) => {
                      const outlineCanvas =
                        l.outline?.enabled && l.outlineGeom ? (
                          <canvas
                            key={`${l.id}-outline`}
                            ref={(el) => {
                              if (el) {
                                drawUpperOutlineRefs.current.set(l.id, el);
                              } else {
                                drawUpperOutlineRefs.current.delete(l.id);
                              }
                            }}
                            data-draw-upper-outline={l.id}
                            aria-hidden="true"
                            width={l.outlineGeom.w}
                            height={l.outlineGeom.h}
                            className="absolute"
                            style={{
                              left:
                                contentRect.left +
                                l.outlineGeom.x *
                                  (contentRect.w / panelCapacity.w),
                              top:
                                contentRect.top +
                                l.outlineGeom.y *
                                  (contentRect.h / panelCapacity.h),
                              width:
                                l.outlineGeom.w *
                                (contentRect.w / panelCapacity.w),
                              height:
                                l.outlineGeom.h *
                                (contentRect.h / panelCapacity.h),
                              pointerEvents: "none",
                              transform: processZoom.transform,
                              transformOrigin: zoomOrigin(
                                contentRect.left +
                                  l.outlineGeom.x *
                                    (contentRect.w / panelCapacity.w),
                                contentRect.top +
                                  l.outlineGeom.y *
                                    (contentRect.h / panelCapacity.h),
                              ),
                              opacity:
                                (l.alpha / 100) *
                                (l.outline.opacity / 100),
                              visibility: l.visible
                                ? undefined
                                : "hidden",
                            }}
                          />
                        ) : null;
                      const subjectCanvas = (
                      <canvas
                        key={l.id}
                        ref={(el) => {
                          if (el) {
                            drawUpperRefs.current.set(l.id, el);
                          } else {
                            drawUpperRefs.current.delete(l.id);
                          }
                        }}
                        data-draw-upper-canvas={l.id}
                        aria-hidden="true"
                        width={panelCapacity.w}
                        height={panelCapacity.h}
                        className="absolute"
                        style={{
                          left: contentRect.left,
                          top: contentRect.top,
                          width: contentRect.w,
                          height: contentRect.h,
                          pointerEvents: "none",
                          transform: processZoom.transform,
                      transformOrigin: zoomOrigin(contentRect.left, contentRect.top),
                          opacity: l.alpha / 100,
                          mixBlendMode: (l.blend === "source-over"
                            ? "normal"
                            : l.blend) as CSSProperties["mixBlendMode"],
                          visibility: l.visible
                            ? undefined
                            : "hidden",
                        }}
                      />
                      );
                      return l.outline?.position === "outside"
                        ? [outlineCanvas, subjectCanvas]
                        : [subjectCanvas, outlineCanvas];
                    })}
                {(cropOpen || filterOpen || inpaintOpen) && (
                  <canvas
                    ref={cropOverlayRef}
                    data-crop-overlay="true"
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-0"
                    style={{ width: "100%", height: "100%" }}
                  />
                )}
                {inpaintOpen && inpaintFunc === "outpaint" && panelLogical && displayNatural && drawRect && (
                  <div
                    aria-hidden="true"
                    data-outpaint-outline="true"
                    className="pointer-events-none absolute border-2 border-dashed border-[var(--accent)]"
                    style={{
                      left: drawRect.left + ((128 - (outpaintDir === "left" ? outpaintBand : 0)) / displayNatural.w) * drawRect.w,
                      top: drawRect.top + ((128 - (outpaintDir === "up" ? outpaintBand : 0)) / displayNatural.h) * drawRect.h,
                      width: ((panelLogical.w + (outpaintDir === "left" || outpaintDir === "right" ? outpaintBand : 0)) / displayNatural.w) * drawRect.w,
                      height: ((panelLogical.h + (outpaintDir === "up" || outpaintDir === "down" ? outpaintBand : 0)) / displayNatural.h) * drawRect.h,
                      transform: processZoom.transform,
                      transformOrigin: zoomOrigin(
                        drawRect.left + ((128 - (outpaintDir === "left" ? outpaintBand : 0)) / displayNatural.w) * drawRect.w,
                        drawRect.top + ((128 - (outpaintDir === "up" ? outpaintBand : 0)) / displayNatural.h) * drawRect.h,
                      ),
                    }}
                  />
                )}
                {inpaintOpen && inpaintFunc === "face" && drawNatural &&
                  faceBoxes.map((b, i) => (
                    <button
                      key={i}
                      type="button"
                      aria-label={`顔認識範囲 ${i + 1}`}
                      aria-pressed={b.selected}
                      onClick={() =>
                        setFaceBoxes((prev) =>
                          prev.map((x, j) => (j === i ? { ...x, selected: !x.selected } : x)),
                        )
                      }
                      className="absolute border-2 border-dashed"
                      style={{
                        left: contentRect.left + (b.x / panelCapacity.w) * contentRect.w,
                        top: contentRect.top + (b.y / panelCapacity.h) * contentRect.h,
                        width: (b.w / panelCapacity.w) * contentRect.w,
                        height: (b.h / panelCapacity.h) * contentRect.h,
                        borderColor: b.selected ? "var(--accent)" : "rgba(128,128,128,0.8)",
                        background: b.selected ? "rgba(255,255,255,0.08)" : "transparent",
                        transform: processZoom.transform,
                        transformOrigin: zoomOrigin(
                          contentRect.left + (b.x / panelCapacity.w) * contentRect.w,
                          contentRect.top + (b.y / panelCapacity.h) * contentRect.h,
                        ),
                        padding: 0,
                        minHeight: 0,
                      }}
                    >
                      <span
                        aria-hidden="true"
                        className="absolute flex items-center justify-center border"
                        style={{
                          right: 2, top: 2, width: 18, height: 18,
                          fontSize: 13, lineHeight: 1,
                          background: b.selected ? "var(--accent)" : "rgba(255,255,255,0.85)",
                          color: b.selected ? "#fff" : "transparent",
                          borderColor: "var(--accent)",
                        }}
                      >
                        ✓
                      </span>
                    </button>
                  ))}
                {layerOpen && drawRect && drawNatural && (
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-0 overflow-hidden"
                    style={{ zIndex: 15 }}
                  >
                  <svg
                    data-panel-mask="true"
                    aria-label="コマ枠マスク"
                    viewBox={`0 0 ${panelCapacity.w} ${panelCapacity.h}`}
                    preserveAspectRatio="none"
                    className="absolute"
                    style={{
                      left: contentRect.left,
                      top: contentRect.top,
                      width: contentRect.w,
                      height: contentRect.h,
                      transform: processZoom.transform,
                      transformOrigin: zoomOrigin(contentRect.left, contentRect.top),
                      touchAction: "none",
                      zIndex: 15,
                      // Display only (keim 2026-12-26):
                      // frame editing is in the manga
                      // pane. The frame may extend beyond
                      // the image; presses fall through
                      // to the layer tool's hit test.
                      overflow: "visible",
                      pointerEvents: "none",
                    }}
                  >
                    {(() => {
                      const points = panelMask ?? [
                        { x: 0, y: 0 },
                        { x: drawNatural.w, y: 0 },
                        { x: drawNatural.w, y: drawNatural.h },
                        { x: 0, y: drawNatural.h },
                      ];
                      const frame = Math.max(
                        2,
                        Math.round(drawNatural.w / 300),
                      );
                      const pts = points
                        .map((pt) => `${pt.x},${pt.y}`)
                        .join(" ");
                      const extent =
                        Math.max(drawNatural.w, drawNatural.h) * 4;
                      return (
                        <>
                          {/* Compositing range (keim
                              2026-12-19): the WHOLE mask
                              bounding box — layers composite
                              over the full bbox rectangle,
                              and only outside the bbox does
                              the background show. The panel
                              polygon itself is just the
                              black frame. */}
                          <path
                            data-panel-outside="true"
                            d={(() => {
                              const bb = panelMaskBBox(points, drawNatural, panelOrigin);
                              return `M${-extent} ${-extent}H${extent}V${extent}H${-extent}Z M${bb.minX} ${bb.minY}H${bb.maxX}V${bb.maxY}H${bb.minX}Z`;
                            })()}
                            fillRule="evenodd"
                            style={{ fill: "var(--surface-alt)" }}
                            pointerEvents="none"
                          />
                          <polygon
                            data-panel-frame="true"
                            points={pts}
                            fill="none"
                            stroke="#000"
                            strokeWidth={frame}
                            pointerEvents="none"
                          />
                        </>
                      );
                    })()}
                  </svg>
                  </div>
                )}
                {(drawOpen || cropOpen || filterOpen || inpaintOpen || downloadOpen) &&
                  drawRect && drawNatural && (
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-0 overflow-hidden"
                    style={{ zIndex: 15 }}
                  >
                    <svg
                      data-panel-frame-overlay="true"
                      aria-label="コマ枠"
                      viewBox={`0 0 ${panelCapacity.w} ${panelCapacity.h}`}
                      preserveAspectRatio="none"
                      className="absolute"
                      style={{
                        left: contentRect.left,
                        top: contentRect.top,
                        width: contentRect.w,
                        height: contentRect.h,
                        transform: processZoom.transform,
                        transformOrigin: zoomOrigin(contentRect.left, contentRect.top),
                        overflow: "visible",
                        pointerEvents: "none",
                      }}
                    >
                      {(() => {
                        // Panel frame in every tool preview
                        // except layer (keim 2026-12-29,
                        // 5px / 50% since 2026-12-30):
                        // no drag points, 5 display-px
                        // black line at 50% alpha. Without
                        // a panel mask the source-image
                        // rect is the frame (same basis as
                        // the layer preview).
                        const points = panelMask ?? [
                          { x: 0, y: 0 },
                          { x: drawNatural.w, y: 0 },
                          { x: drawNatural.w, y: drawNatural.h },
                          { x: 0, y: drawNatural.h },
                        ];
                        const displayScale =
                          (contentRect.w / panelCapacity.w) *
                          (processZoom.scale || 1);
                        return (
                          <polygon
                            data-panel-frame-line="true"
                            points={points
                              .map((pt) => `${pt.x},${pt.y}`)
                              .join(" ")}
                            fill="none"
                            stroke="#000"
                            strokeOpacity={0.5}
                            strokeWidth={displayScale > 0 ? 5 / displayScale : 5}
                            pointerEvents="none"
                          />
                        );
                      })()}
                    </svg>
                  </div>
                )}
                <canvas
                  ref={drawBBoxOverlayRef}
                  data-draw-bbox-overlay="true"
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0"
                  style={{ width: "100%", height: "100%", zIndex: 16 }}
                />
                {dofOpen && (
                  <canvas
                    ref={dofOverlayRef}
                    data-dof-overlay="true"
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-0"
                    style={{
                      width: "100%",
                      height: "100%",
                      visibility: dofBypass ? "hidden" : undefined,
                    }}
                  />
                )}
                {gradientActive && gradientPoints && (
                  <canvas
                    ref={gradientOverlayRef}
                    data-gradient-overlay="true"
                    data-gradient-black={`${gradientPoints.black.x},${gradientPoints.black.y}`}
                    data-gradient-white={`${gradientPoints.white.x},${gradientPoints.white.y}`}
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-0"
                    style={{ width: "100%", height: "100%" }}
                  />
                )}
                {eyedropperUi && (
                  <div
                    aria-hidden="true"
                    data-eyedropper-donut="true"
                    data-eyedropper-color={eyedropperUi.color}
                    data-eyedropper-outline-color={eyedropperUi.outlineColor ?? ""}
                    className="pointer-events-none"
                    style={{
                      position: "fixed",
                      left: eyedropperUi.x,
                      top: eyedropperUi.y,
                      width: 300,
                      height: 300,
                      transform: "translate(-50%, -50%)",
                      borderRadius: "50%",
                      // Text eyedropper (keim 2026-12-31):
                      // two rings — 境界色 outside, 文字色
                      // inside — like outlined lettering.
                      border: `50px solid ${eyedropperUi.outlineColor ?? eyedropperUi.color}`,
                      boxSizing: "border-box",
                      boxShadow:
                        "0 0 0 1px rgba(0, 0, 0, 0.35), inset 0 0 0 1px rgba(0, 0, 0, 0.35)",
                      zIndex: 40,
                    }}
                  >
                    {eyedropperUi.outlineColor && (
                      <div
                        style={{
                          width: "100%",
                          height: "100%",
                          borderRadius: "50%",
                          border: `50px solid ${eyedropperUi.color}`,
                          boxSizing: "border-box",
                          boxShadow:
                            "inset 0 0 0 1px rgba(0, 0, 0, 0.35)",
                        }}
                      />
                    )}
                  </div>
                )}
                {drawBrushChanging && (
                  <div
                    aria-hidden="true"
                    data-brush-sample="true"
                    className="pointer-events-none absolute z-10 rounded-full"
                    style={{
                      left: "50%",
                      top: "50%",
                      width: drawSampleDiameter,
                      height: drawSampleDiameter,
                      transform: "translate(-50%, -50%)",
                      backgroundColor: "rgba(255, 255, 255, 0.5)",
                      border: "2px solid var(--accent2)",
                    }}
                  />
                )}
                {/* Layer thumbnail rail: shown at the
                    area's bottom-right while one of the
                    draw / crop / layer / filter tool
                    panels is open (hidden with no tool
                    open and while a filter function is
                    selected — the filter target layer must
                    not change mid-operation), lifted one
                    popup row height (53px) above the area's
                    bottom edge so an open tool popup never
                    covers it. Each entry is its own floating
                    button with a small vertical gap: on top a
                    round "+" button that opens the new-layer
                    kind popup to its left and toggles to "-"
                    while open (keim 2026-12-25); below it, one
                    button per layer (top layer first,
                    mirroring the layer panel) whose face is
                    the layer's thumbnail as a rounded
                    square 1/6 of the overall width minus 8px (keim
                    2026-12-19 revision), each floating
                    independently with a small margin and
                    shadow; inside, the panel-frame bbox
                    crop with its short side matched.
                    Tapping
                    a thumbnail activates that layer; the
                    active layer is told apart by its frame
                    thickness alone (3px black vs 1px). */}
                {(drawOpen || cropOpen || layerOpen ||
                  (inpaintOpen && !inpaintFunc) ||
                  (filterOpen && !filterFunc)) && (
                <div
                  role="group"
                  aria-label="レイヤーサムネイル"
                  className="absolute z-10 flex flex-col items-end gap-1"
                  style={{
                    right: "4px",
                    // Kind popup frontmost (keim 2026-12-25):
                    // raise the whole rail while it is open so
                    // it is not hidden behind row 2/3 panels.
                    zIndex: newLayerPopupOpen ? 40 : 20,
                    bottom: "calc(4px + 53px)",
                  }}
                >
                  <div className="relative shrink-0">
                    {newLayerPopupOpen && (
                      <div
                        role="group"
                        aria-label="新規レイヤーの種類"
                        className="absolute top-0 z-30 grid grid-cols-4 border border-[var(--border)] bg-[var(--surface)] shadow-lg"
                        style={{ right: "calc(100% + 0.5rem)", gridTemplateColumns: "repeat(4, 3.5rem)" }}
                      >
                        {(
                          [
                            ["ノーマル", "ノーマルレイヤーを追加", () => addDrawLayer(), "M4 7h16M4 12h16M4 17h16"],
                            ["画像", "画像レイヤーを追加", () => setImageGridOpen(true), "M4 5h16v14H4zM4 16l5-5 3 3 3-3 5 5M9 9h.01"],
                            ["塗り", "塗りレイヤーを追加", () => addGradientDrawLayer(), "M4 20h16M6 16l8-11 4 5-3 6H6Z"],
                            ["スタンプ", "スタンプレイヤーを追加", () => void addStampDrawLayer(), "M12 3l2.5 5.5L20 9l-4 4 1 6-5-3-5 3 1-6-4-4 5.5-.5Z"],
                            ["テキスト", "テキストレイヤーを追加", () => addTextDrawLayer("text"), "M5 5h14M12 5v14"],
                            ["吹き出し", "吹き出しレイヤーを追加", () => addTextDrawLayer("balloon"), "M21 12a8 8 0 1 1-3-6.2L21 5l-1 3.2c.6 1.1 1 2.4 1 3.8Z"],
                            ["効果線", "効果線レイヤーを追加", () => addEffectDrawLayer(), "M12 3v4M12 17v4M3 12h4M17 12h4M5.6 5.6l2.8 2.8M15.6 15.6l2.8 2.8M18.4 5.6l-2.8 2.8M8.4 15.6l-2.8 2.8"],
                            null,
                          ] as const
                        ).map((entry, entryIdx) =>
                          entry === null ? (
                            <div key={`blank-${entryIdx}`} aria-hidden="true" style={{ minHeight: "3.25rem", minWidth: "3.5rem" }} />
                          ) : (
                            (([label, aria, add, path]) => (
                          <button
                            key={label}
                            type="button"
                            aria-label={aria}
                            disabled={drawLayers.length >= DRAW_LAYER_MAX}
                            onPointerDown={(e) => e.stopPropagation()}
                            onClick={() => {
                              add();
                              setNewLayerPopupOpen(false);
                            }}
                            className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 text-[10px] font-semibold whitespace-nowrap disabled:opacity-50"
                            style={{ minHeight: "3.25rem", minWidth: "3.5rem" }}
                          >
                            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                              <path d={path} />
                            </svg>
                            {label}
                          </button>
                            ))(entry)
                          ),
                        )}
                      </div>
                    )}
                    <button
                      type="button"
                      aria-label="新規レイヤー"
                      aria-expanded={newLayerPopupOpen}
                      disabled={drawLayers.length >= DRAW_LAYER_MAX && !newLayerPopupOpen}
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={() => {
                        setBlendPopupOpen(false);
                        setAlphaPopupOpen(false);
                        setLayerCellPopup(null);
                        setNewLayerPopupOpen((v) => !v);
                      }}
                      className="flex shrink-0 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface)]"
                      style={{
                        width: "2.25rem",
                        height: "2.25rem",
                        minHeight: "2.25rem",
                        padding: 0,
                        boxShadow: "0 1px 4px rgba(0, 0, 0, 0.3)",
                        opacity:
                          drawLayers.length >= DRAW_LAYER_MAX && !newLayerPopupOpen
                            ? 0.4
                            : undefined,
                      }}
                    >
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true">
                        {newLayerPopupOpen ? (
                          <path d="M5 12h14" />
                        ) : (
                          <path d="M12 5v14M5 12h14" />
                        )}
                      </svg>
                    </button>
                  </div>
                  {drawLayers
                    .map((layer, orderIdx) => ({ layer, orderIdx }))
                    .reverse()
                    .map(({ layer, orderIdx }) => {
                      const isActive = layer.id === activeDrawLayerId;
                      return (
                        <button
                          key={layer.id}
                          type="button"
                          aria-label={`レイヤー ${orderIdx + 1} を選択`}
                          aria-pressed={isActive}
                          data-layer-rail-thumb={layer.id}
                          data-layer-active={isActive || undefined}
                          onPointerDown={(e) => {
                            e.stopPropagation();
                            onLayerDragPointerDown(e, layer.id, "rail");
                          }}
                          onPointerMove={(e) => {
                            e.stopPropagation();
                            onLayerDragPointerMove(e);
                          }}
                          onPointerUp={(e) => {
                            e.stopPropagation();
                            onLayerDragPointerEnd(e);
                          }}
                          onPointerCancel={(e) => {
                            e.stopPropagation();
                            onLayerDragPointerEnd(e);
                          }}
                          onContextMenu={(e) => e.preventDefault()}
                          onClick={() => {
                            if (layerDragSwallowRef.current) {
                              layerDragSwallowRef.current = false;
                              return;
                            }
                            selectDrawLayer(layer.id);
                          }}
                          className="flex shrink-0 items-center justify-center overflow-hidden"
                          style={{
                            width: "calc(100vw / 6 - 8px)",
                            height: "calc(100vw / 6 - 8px)",
                            minHeight: "calc(100vw / 6 - 8px)",
                            padding: 0,
                            touchAction: "none",
                            userSelect: "none",
                            WebkitUserSelect: "none",
                            WebkitTouchCallout: "none",
                            opacity: layerDragId === layer.id ? 0.55 : undefined,
                            position: "relative",
                            borderRadius: "0.75rem",
                            backgroundColor: "#fff",
                            backgroundImage:
                              "repeating-conic-gradient(#d4d4d4 0% 25%, #f4f4f4 0% 50%)",
                            backgroundSize: "9px 9px",
                            boxShadow: "0 2px 8px rgba(0, 0, 0, 0.35)",
                            border: isActive
                              ? "3px solid #000"
                              : "1px solid var(--border)",
                          }}
                        >
                          {layer.thumb ? (
                            <img
                              src={layer.thumb}
                              alt=""
                              draggable={false}
                              className="h-full w-full object-cover"
                              style={{
                                opacity: layer.visible
                                  ? undefined
                                  : 0.4,
                              }}
                            />
                          ) : null}
                          {(!layer.visible || layer.locked) && (
                            <span
                              aria-hidden="true"
                              style={{
                                position: "absolute",
                                left: 2,
                                top: 2,
                                display: "flex",
                                flexDirection: "column",
                                gap: 2,
                              }}
                            >
                              {!layer.visible && (
                                <span
                                  data-layer-hidden-icon={layer.id}
                                  style={{
                                    display: "flex",
                                    padding: 2,
                                    borderRadius: 4,
                                    backgroundColor: "rgba(0,0,0,0.55)",
                                    color: "#fff",
                                  }}
                                >
                                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24" /><path d="M10.73 5.08A10.4 10.4 0 0 1 12 5c6.5 0 10 7 10 7a17.2 17.2 0 0 1-2.16 3.19" /><path d="M6.61 6.61A13.5 13.5 0 0 0 2 12s3.5 7 10 7a9.7 9.7 0 0 0 5.39-1.61" /><path d="m2 2 20 20" /></svg>
                                </span>
                              )}
                              {layer.locked && (
                                <span
                                  data-layer-lock-icon={layer.id}
                                  style={{
                                    display: "flex",
                                    padding: 2,
                                    borderRadius: 4,
                                    backgroundColor: "rgba(0,0,0,0.55)",
                                    color: "#fff",
                                  }}
                                >
                                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="4" y="11" width="16" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></svg>
                                </span>
                              )}
                            </span>
                          )}
                          {(layer.mangaPlaced || layer.image || layer.text || layer.effect || layer.gradient || layer.stamp) && (
                            <span
                              data-layer-kind-badge={layer.mangaPlaced ? "BG" : layer.stamp ? "STP" : layer.image ? "IMG" : layer.text ? (layer.text.variant === "text" ? "TXT" : "BAL") : layer.effect ? "EFF" : "FIL"}
                              aria-hidden="true"
                              style={{
                                position: "absolute",
                                right: 1,
                                bottom: 1,
                                fontSize: "8px",
                                lineHeight: 1,
                                padding: "1px 3px",
                                borderRadius: "4px",
                                backgroundColor: "var(--accent)",
                                color: "var(--accent-text)",
                              }}
                            >
                              {layer.mangaPlaced ? "BG" : layer.stamp ? "STP" : layer.image ? "IMG" : layer.text ? (layer.text.variant === "text" ? "TXT" : "BAL") : layer.effect ? "EFF" : "FIL"}
                            </span>
                          )}
                        </button>
                      );
                    })}
                </div>
                )}
              </div>
              {imageNamePlate("left-0", true)}
              <svg aria-hidden="true" style={{ position: "absolute", width: 0, height: 0 }}>
                <defs>
                  <filter id="tone-temp-filter" colorInterpolationFilters="sRGB">
                    <feColorMatrix type="matrix" values={toneTempMatrix} />
                  </filter>
                </defs>
              </svg>
              <button
                type="button"
                aria-label={mangaEdit ? "マンガペインに戻る" : "Editorに戻る"}
                onClick={() => onProcessBackButton()}
                className="absolute right-2 top-2 z-[19] flex items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] shadow-lg"
                style={{ width: "3.375rem", height: "3.375rem", minHeight: "3.375rem" }}
              >
                <svg
                  width="24"
                  height="24"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="m14 6-6 6 6 6" />
                </svg>
              </button>
              {exitConfirmOpen && (
                <div
                  className="fixed inset-0 z-50 flex items-center justify-center px-4"
                  style={{ background: "rgba(0, 0, 0, 0.45)" }}
                  role="dialog"
                  aria-modal="true"
                  aria-label="保存確認"
                  onClick={() => setExitConfirmOpen(false)}
                >
                  <div
                    className="w-full max-w-sm border border-[var(--border)] bg-[var(--surface)] p-5 rounded-[var(--radius)]"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <h3 className="text-base font-semibold">
                      加工を保存しますか？
                    </h3>
                    <p className="mt-2 text-sm text-[var(--text)]">
保存しない場合、この加工内容は破棄されます。
                    </p>
                    <div className="mt-4 flex flex-col gap-2">
                      <button
                        type="button"
                        aria-label="保存して戻る"
                        disabled={
                          createEditedJob.isPending || !editorCanSaveEdited
                        }
                        onClick={() => {
                          setExitConfirmOpen(false);
                          saveEditedFromProcessPane();
                        }}
                        className="w-full px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-50 rounded-[var(--radius)]"
                        style={{ background: "var(--accent)" }}
                      >
                        保存する
                      </button>
                      <div className="flex gap-2">
                        <button
                          type="button"
                          aria-label="キャンセル"
                          onClick={() => setExitConfirmOpen(false)}
                          className="flex-1 border border-[var(--border)] bg-[var(--surface-alt)] px-4 py-2.5 text-sm font-medium rounded-[var(--radius)]"
                        >
                          キャンセル
                        </button>
                        <button
                          type="button"
                          aria-label="保存しないで戻る"
                          onClick={() => {
                            setExitConfirmOpen(false);
                            discardProcessAndExit();
                          }}
                          className="flex-1 border border-[var(--border)] bg-[var(--surface-alt)] px-4 py-2.5 text-sm font-medium rounded-[var(--radius)]"
                        >
                          保存しない
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              )}
              {drawOpen && colorPickerOpen && (
                <>
                  {/* The picker is modal: a transparent
                      backdrop covers the pane, and a tap
                      anywhere outside the popup closes it
                      (choosing a color no longer closes
                      it). The backdrop sits below the
                      popup (z-20) and swallows the tap, so
                      it does not also start a stroke. */}
                  <div
                    data-color-picker-backdrop
                    className="absolute inset-0 z-10"
                    onPointerDown={() => setColorPickerOpen(false)}
                  />
                  <div
                    className="absolute inset-x-2 z-40 border border-[var(--border)] bg-[var(--surface)] p-3"
                    role="group"
                    aria-label="色ピッカー"
                    style={{ bottom: "8rem" }}
                  >
                    <div className="mb-1 grid grid-cols-2 gap-1">
                      <button type="button" aria-label={layerKind === "fill" ? "始点色の対象" : "色の対象"} aria-pressed={drawColorTargetEffective === "color"} disabled={!drawColorSelectable || drawColorLocked} onClick={() => setDrawColorTarget("color")} className="flex items-center justify-center gap-1 border border-[var(--border)] px-1 text-xs font-semibold disabled:opacity-50" style={{ minHeight: "2.25rem", backgroundColor: drawColorTargetEffective === "color" ? "var(--surface-alt)" : undefined }}>
                        {layerKind === "fill" ? "始点色" : "色"}
                        <span aria-hidden="true" data-draw-linked-swatch="true" className="block h-5 w-8 border border-[var(--border)]" style={{ backgroundColor: drawLinkedColor }} />
                      </button>
                      <button type="button" aria-label={layerKind === "fill" ? "終点色の対象" : "境界色の対象"} aria-pressed={drawColorTargetEffective === "outline"} disabled={!drawOutlineSelectable || drawColorLocked} onClick={() => setDrawColorTarget("outline")} className="flex items-center justify-center gap-1 border border-[var(--border)] px-1 text-xs font-semibold disabled:opacity-50" style={{ minHeight: "2.25rem", backgroundColor: drawColorTargetEffective === "outline" ? "var(--surface-alt)" : undefined }}>
                        {layerKind === "fill" ? "終点色" : "境界色"}
                        <span aria-hidden="true" data-draw-outline-swatch="true" className="block h-5 w-8 border border-[var(--border)]" style={{ backgroundColor: drawOutlineColor }} />
                      </button>
                    </div>
                    <ColorPaletteSelector
                      current={drawColorTargetEffective === "outline" ? drawOutlineColor : drawLinkedColor}
                      disabled={drawColorLocked}
                      onPick={(color) => {
                        if (!drawColorLocked) applyDrawLinkedColor(color);
                      }}
                    >
                      <HexColorPicker
                      color={drawColorTargetEffective === "outline" ? drawOutlineColor : drawLinkedColor}
                      onChange={(color) => {
                        if (!drawColorLocked) applyDrawLinkedColor(color);
                      }}
                      style={{ width: "100%", height: 180 }}
                    />
                    </ColorPaletteSelector>
                  </div>
                </>
              )}
              {drawOpen && drawStampPatternOpen && activeStamp && (
                <div
                  className="absolute inset-x-2 z-40 border border-[var(--border)] bg-[var(--surface)] px-2 py-1"
                  role="group"
                  aria-label="スタンプパターンの選択"
                  style={{ bottom: "8rem" }}
                >
                  {renderStampPatternPopup("draw", () =>
                    setDrawStampPatternOpen(false),
                  )}
                </div>
              )}
              {drawOpen && drawTypeOpen && !activeStamp && !activeText && (
                <div
                  className="absolute inset-x-2 z-40 grid grid-cols-4 border border-[var(--border)] bg-[var(--surface)] py-1"
                  role="group"
                  aria-label="タイプの選択"
                  style={{ bottom: "8rem" }}
                >
                  {(drawTool !== "eraser"
                    ? DRAW_PEN_TYPES.map((t) => ({
                        id: t.id,
                        name: t.name,
                      }))
                    : DRAW_ERASER_TYPES.map((t) => ({
                        id: t.id,
                        name: t.name,
                      }))
                  ).map((t) => {
                    const selected =
                      drawTool !== "eraser"
                        ? drawPenTypeId === t.id
                        : drawEraserTypeId === t.id;
                    return (
                      <button
                        key={t.id}
                        type="button"
                        aria-label={t.name}
                        aria-pressed={selected}
                        onClick={() => {
                          if (drawTool !== "eraser") {
                            setDrawPenTypeId(t.id);
                          } else {
                            setDrawEraserTypeId(t.id);
                          }
                          setDrawTypeOpen(false);
                        }}
                        className="flex w-full items-center justify-center px-1 py-0 text-center"
                        style={{
                          minHeight: "2.5rem",
                          fontWeight: selected ? 700 : 400,
                          backgroundColor: selected
                            ? "var(--surface-alt)"
                            : undefined,
                        }}
                      >
                        <span className="text-xs">{t.name}</span>
                      </button>
                    );
                  })}
                </div>
              )}
              {drawOpen && drawTextEditOpen && activeText && (
                /* Text edit popup (keim 2026-12-28): overlays
                   the bottom process capsule and the draw
                   panel; round ✕ close at top-right; input
                   area 2.5x the former height (rows 2 -> 5). */
                <div
                  className="absolute inset-x-2 z-40 border border-[var(--border)] bg-[var(--surface)] px-2 py-2"
                  role="group"
                  aria-label="テキスト編集"
                  style={{ bottom: 0 }}
                >
                  <button
                    type="button"
                    aria-label="テキスト編集を閉じる"
                    onClick={() => setDrawTextEditOpen(false)}
                    className="absolute right-1 top-1 z-10 flex items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface)] text-sm font-semibold"
                    style={{ width: "2rem", height: "2rem", minHeight: "2rem" }}
                  >
                    ✕
                  </button>
                  <textarea
                    aria-label="テキストレイヤーの文字列"
                    value={activeLobeParams?.text ?? ""}
                    rows={5}
                    autoFocus
                    onChange={(e) => { if (activeLobeParams) updateActiveLobeParams({ ...activeLobeParams, text: e.target.value }); }}
                    className="w-full border border-[var(--border)] bg-[var(--surface)] px-2 py-1 pr-10 text-sm text-[var(--text)]"
                  />
                </div>
              )}
              {drawOpen && (
                <div
                  className="absolute inset-x-0 z-20 grid border-t border-[var(--border)] bg-[var(--surface)]"
                  role="group"
                  aria-label="描画パネル"
                  style={{
                    bottom: "4.25rem",
                    gridTemplateColumns: "1fr 1fr 1fr 3fr 1fr",
                  }}
                >
                  <button
                    type="button"
                    aria-label="描画色"
                    aria-pressed={colorPickerOpen}
                    onClick={() => {
                      setDrawTypeOpen(false);
                      setDrawStampPatternOpen(false);
                      setColorPickerOpen((v) => !v);
                    }}
                    className="flex flex-col items-center justify-center gap-0.5 px-1 py-0"
                    style={{ minHeight: "3.25rem" }}
                  >
                    <span className="text-[0.625rem] font-semibold leading-none">色</span>
                    <span
                      aria-hidden="true"
                      data-draw-swatch="true"
                      className="block h-6 w-10 border border-[var(--border)]"
                      style={{ backgroundColor: drawLinkedColor }}
                    />
                  </button>
                  <button
                    type="button"
                    aria-label="ツール"
                    aria-pressed={isBalloonLayer ? drawBalloonTool !== "balloon" : activeText && !isBalloonLayer ? drawGuidelineTool : activeStamp ? true : drawPenTool === "line"}
                    disabled={!!activeStamp}
                    onClick={() =>
                      isBalloonLayer
                        ? toggleDrawBalloonTool()
                        : activeText
                          ? setDrawGuidelineTool(!drawGuidelineTool)
                          : switchDrawTool(drawPenTool === "pen" ? "line" : "pen")
                    }
                    className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 disabled:opacity-50"
                    style={{ minHeight: "3.25rem" }}
                  >
                    <span className="text-[0.625rem] font-semibold leading-none">ツール</span>
                    <span className="text-[0.55rem] font-semibold leading-tight whitespace-nowrap">
                      {isBalloonLayer
                        ? drawBalloonTool === "tail"
                          ? "しっぽ"
                          : "フキダシ"
                        : activeText
                          ? drawGuidelineTool
                            ? "ガイドライン"
                            : "テキスト"
                          : activeStamp
                            ? "スタンプ"
                            : drawPenTool === "line"
                              ? "直線"
                              : "ペン"}
                    </span>
                  </button>
                  <button
                    type="button"
                    aria-label="タイプ"
                    aria-pressed={activeStamp ? drawStampPatternOpen : drawTypeOpen}
                    disabled={!!activeText}
                    onClick={() => {
                      setColorPickerOpen(false);
                      if (activeStamp) {
                        setDrawStampPatternOpen((v) => !v);
                      } else {
                        setDrawTypeOpen((v) => !v);
                      }
                    }}
                    className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 disabled:opacity-50"
                    style={{ minHeight: "3.25rem" }}
                  >
                    <span className="text-[0.625rem] font-semibold leading-none">タイプ</span>
                    <span className="text-[0.6rem] font-semibold leading-tight">
                      {activeText
                        ? "テキスト"
                        : activeStamp
                        ? activeStamp.activePatternId === STAMP_RANDOM
                          ? "ランダム"
                          : activeStamp.activePatternId
                        : drawTool !== "eraser"
                          ? drawPenType.name
                          : drawEraserType.name}
                    </span>
                  </button>
                  <label
                    className="flex flex-col items-center justify-center gap-0.5 px-2 py-0"
                    style={{ minHeight: "3.25rem" }}
                  >
                    <span className="text-[0.625rem] font-semibold leading-none">
                      {activeText
                        ? `文字サイズ ${activeLobeParams?.fontSize ?? activeText.params.fontSize}`
                        : `太さ ${activeStamp ? activeStampSize : drawBrush}`}
                    </span>
                    <input
                      type="range"
                      min={0}
                      max={(activeText ? fontSizeStopsOf(activeText.variant) : activeStamp ? STAMP_SIZE_STOPS : DRAW_BRUSH_SIZES).length - 1}
                      step={1}
                      aria-label={activeText ? "文字サイズ" : activeStamp ? "スタンプサイズ" : "ブラシの太さ"}
                      disabled={!!activeText && activeLocked}
                      value={
                        activeText
                          ? fontSizeStopIndex(fontSizeStopsOf(activeText.variant), activeLobeParams?.fontSize ?? activeText.params.fontSize)
                          : activeStamp
                            ? stampSizeStopIndex(STAMP_SIZE_STOPS, activeStampSize)
                            : Math.max(0, DRAW_BRUSH_SIZES.indexOf(drawBrush))
                      }
                      onChange={(e) => {
                        if (activeText) {
                          const stops = fontSizeStopsOf(activeText.variant);
                          const s = stops[Number(e.target.value)];
                          if (s != null && activeLobeParams) updateActiveLobeParams({ ...activeLobeParams, fontSize: s });
                        } else if (activeStamp) {
                          const s = STAMP_SIZE_STOPS[Number(e.target.value)];
                          if (s != null) updateActiveStampLayer({ size: s });
                        } else {
                          const s = DRAW_BRUSH_SIZES[Number(e.target.value)];
                          if (s != null) setDrawBrush(s);
                        }
                      }}
                      onPointerDown={() => setDrawBrushChanging(true)}
                      onPointerUp={() => setDrawBrushChanging(false)}
                      onLostPointerCapture={() => setDrawBrushChanging(false)}
                      onFocus={() => setDrawBrushChanging(true)}
                      onBlur={() => setDrawBrushChanging(false)}
                      className="w-full min-w-0"
                      style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }}
                    />
                  </label>
                  {/* Balloon / text draw: the former mode
                      cell is a delete button for the
                      selected item (keim 2026-12-30,
                      消しゴム mode deleted). Other layers
                      keep the pen / eraser mode cell. */}
                  <button
                    type="button"
                    aria-label={activeText ? "選択フキダシ・テキストを削除" : "モード"}
                    aria-pressed={activeText ? undefined : drawTool === "eraser"}
                    disabled={!!activeText && (activeLocked || (activeText.variant !== "text" && !activeText.balloon))}
                    onClick={() =>
                      activeText
                        ? deleteSelectedTextItem()
                        : switchDrawTool(
                            drawTool === "eraser" ? drawPenTool : "eraser",
                          )
                    }
                    className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 disabled:opacity-50"
                    style={{ minHeight: "3.25rem" }}
                  >
                    <span className="text-[0.625rem] font-semibold leading-none">{activeText ? "削除" : "モード"}</span>
                    <span className="text-[0.6rem] font-semibold leading-tight">
                      {activeText
                        ? isBalloonLayer ? "フキダシ" : "テキスト"
                        : drawTool === "eraser"
                          ? "消しゴム"
                          : activeStamp
                            ? "スタンプ"
                            : drawPenTool === "line"
                              ? "直線"
                              : "ペン"}
                    </span>
                  </button>
                </div>
              )}
              {editError && (
                <p
                  role="alert"
                  className="absolute left-2 max-w-[calc(100%-1rem)] border border-[var(--err)] bg-[var(--surface)] px-3 py-2 text-sm text-[var(--err)]"
                  style={{ top: "4.25rem" }}
                >
                  {editError}
                </p>
              )}
              {filterOpen && filterFunc === "tone" && (
                <div
                  className="absolute inset-x-0 z-20 border-t border-[var(--border)] bg-[var(--surface)]"
                  role="group"
                  data-filter-popup="true"
                  aria-label="色補正の調整"
                  style={{ bottom: "7.75rem" }}
                >
                  {/* 4 rows x 3 columns (keim 2026-12-03):
                      every row is label 20% / slider 60% /
                      button 20%. Buttons: reset on the
                      first row, フィルタオフ (hold to show
                      the source) on the third — right
                      above the 確定 on the last row — and
                      the second row stays empty. */}
                  <div className="flex flex-col">
                    {(
                      [
                        ["brightness", "明度", -50, 50, 5],
                        ["saturation", "彩度", -100, 100, 10],
                        ["contrast", "明暗", -50, 50, 5],
                        ["temperature", "温度", -50, 50, 5],
                      ] as const
                    ).map(([key, label, rangeMin, rangeMax, rangeStep], rowIdx) => (
                      <div
                        key={key}
                        className="grid"
                        style={{ gridTemplateColumns: "1fr 3fr 1fr", minHeight: "2.25rem" }}
                      >
                        <span className="self-center whitespace-nowrap px-2 font-semibold" style={{ fontSize: "0.7rem" }}>
                          {label} {filterTone[key] > 0 ? `+${filterTone[key]}%` : `${filterTone[key]}%`}
                        </span>
                        <input
                          type="range"
                          min={rangeMin}
                          max={rangeMax}
                          step={rangeStep}
                          value={filterTone[key]}
                          aria-label={`${label}の調整`}
                          onChange={(e) => {
                            const next = {
                              ...filterTone,
                              [key]: Number(e.target.value),
                            };
                            setFilterTone(next);
                            updateFilterPreview("tone", next);
                          }}
                          className="min-w-0 w-full self-center"
                          style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }}
                        />
                        {rowIdx === 0 ? (
                          <button
                            type="button"
                            aria-label="色補正をリセット"
                            onClick={() => resetFilterTone()}
                            className="flex items-center justify-center px-1 py-0 text-xs font-semibold"
                            style={{ minHeight: "2.25rem" }}
                          >
                            リセット
                          </button>
                        ) : rowIdx === 3 ? (
                          <button
                            type="button"
                            aria-label="色補正を確定"
                            onClick={() => confirmFilter("tone")}
                            className="flex items-center justify-center px-1 py-0 text-xs font-semibold"
                            style={{ minHeight: "2rem", margin: "0.25rem", borderRadius: "var(--radius)", background: "var(--accent2)", color: "var(--on-accent2)" }}
                          >
                            確定
                          </button>
                        ) : rowIdx === 2 ? (
                          <button
                            type="button"
                            aria-label="フィルタオフ"
                            aria-pressed={filterBypass}
                            onPointerDown={(e) => {
                              e.preventDefault();
                              setFilterBypass(true);
                            }}
                            onPointerUp={() => setFilterBypass(false)}
                            onPointerLeave={() => setFilterBypass(false)}
                            onPointerCancel={() => setFilterBypass(false)}
                            onContextMenu={(e) => e.preventDefault()}
                            className="flex items-center justify-center px-1 py-0"
                            style={{
                              minHeight: "2.25rem",
                              backgroundColor: filterBypass
                                ? "var(--surface-alt)"
                                : undefined,
                              touchAction: "none",
                              userSelect: "none",
                              WebkitUserSelect: "none",
                              WebkitTouchCallout: "none",
                            }}
                          >
                            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z" />
                            <circle cx="12" cy="12" r="3" />
                          </svg>
                          </button>
                        ) : (
                          <div />
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}
              {filterOpen && filterFunc === "gradient" && (
                <div
                  className="absolute inset-x-0 z-20 border-t border-[var(--border)] bg-[var(--surface)]"
                  role="group"
                  data-filter-popup="true"
                  aria-label="グラデーションの調整"
                  style={{ bottom: "7.75rem" }}
                >
                  {/* 縦 / 横 align the white point to the
                      black point's vertical / horizontal
                      position; 確定 keeps the other filters'
                      right 20% slot and the remaining width
                      splits evenly (keim 2026-12-23). */}
                  <div
                    className="grid"
                    style={{ gridTemplateColumns: "2fr 2fr 1fr", minHeight: "2.25rem" }}
                  >
                    <button
                      type="button"
                      aria-label="縦に合わせる"
                      onClick={() => alignGradientPoint("vertical")}
                      className="flex items-center justify-center px-1 py-0 text-xs font-semibold"
                      style={{ minHeight: "2.25rem" }}
                    >
                      縦
                    </button>
                    <button
                      type="button"
                      aria-label="横に合わせる"
                      onClick={() => alignGradientPoint("horizontal")}
                      className="flex items-center justify-center px-1 py-0 text-xs font-semibold"
                      style={{ minHeight: "2.25rem" }}
                    >
                      横
                    </button>
                    <button
                      type="button"
                      aria-label="グラデーションを確定"
                      onClick={() => confirmGradient()}
                      className="flex items-center justify-center px-1 py-0 text-xs font-semibold"
                      style={{ minHeight: "2rem", margin: "0.25rem", borderRadius: "var(--radius)", background: "var(--accent2)", color: "var(--on-accent2)" }}
                    >
                      確定
                    </button>
                  </div>
                </div>
              )}
              {filterOpen && filterFunc === "blur" && (
                <div
                  className="absolute inset-x-0 z-20 border-t border-[var(--border)] bg-[var(--surface)]"
                  role="group"
                  data-filter-popup="true"
                  aria-label="ブラーの調整"
                  style={{ bottom: "7.75rem" }}
                >
                  {/* 3 rows x 3 columns (keim 2026-12-03):
                      every row is label 20% / slider 60% /
                      button 20% — link toggle on the 水平
                      row, フィルタオフ (hold to show the
                      source) on the 垂直 row, 確定 on the
                      角度 row. While linked, the vertical
                      length follows the horizontal one
                      and its slider is disabled. */}
                  <div className="flex flex-col">
                    <div
                      className="grid"
                      style={{ gridTemplateColumns: "1fr 3fr 1fr", minHeight: "2.25rem" }}
                    >
                      <span className="self-center whitespace-nowrap px-2 font-semibold" style={{ fontSize: "0.7rem" }}>
                        水平 {BLUR_PX_LIST[blurHIdx]}px
                      </span>
                      <input
                        type="range"
                        min={0}
                        max={BLUR_PX_LIST.length - 1}
                        step={1}
                        value={blurHIdx}
                        aria-label="水平ブラー"
                        onChange={(e) => {
                          const v = Number(e.target.value);
                          setBlurHIdx(v);
                          if (blurLinked) setBlurVIdx(v);
                        }}
                        onPointerUp={() => updateFilterPreview("blur")}
                        className="min-w-0 w-full self-center"
                        style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }}
                      />
                      <button
                        type="button"
                        aria-label="水平と垂直をリンク"
                        aria-pressed={blurLinked}
                        onClick={() => toggleBlurLink()}
                        className="flex items-center justify-center px-1 py-0"
                        style={{
                          minHeight: "2.25rem",
                          backgroundColor: blurLinked
                            ? "var(--surface-alt)"
                            : undefined,
                        }}
                      >
                        {blurLinked ? (
                          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
                            <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
                          </svg>
                        ) : (
                          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
                            <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
                            <path d="m2 2 20 20" />
                          </svg>
                        )}
                      </button>
                    </div>
                    <div
                      className="grid"
                      style={{ gridTemplateColumns: "1fr 3fr 1fr", minHeight: "2.25rem" }}
                    >
                      <span className="self-center whitespace-nowrap px-2 font-semibold" style={{ fontSize: "0.7rem" }}>
                        垂直 {BLUR_PX_LIST[blurVIdx]}px
                      </span>
                      <input
                        type="range"
                        min={0}
                        max={BLUR_PX_LIST.length - 1}
                        step={1}
                        value={blurVIdx}
                        aria-label="垂直ブラー"
                        disabled={blurLinked}
                        onChange={(e) => setBlurVIdx(Number(e.target.value))}
                        onPointerUp={() => updateFilterPreview("blur")}
                        className="min-w-0 w-full self-center disabled:opacity-50"
                        style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }}
                      />
                      <button
                        type="button"
                        aria-label="フィルタオフ"
                        aria-pressed={filterBypass}
                        onPointerDown={(e) => {
                          e.preventDefault();
                          setFilterBypass(true);
                        }}
                        onPointerUp={() => setFilterBypass(false)}
                        onPointerLeave={() => setFilterBypass(false)}
                        onPointerCancel={() => setFilterBypass(false)}
                        onContextMenu={(e) => e.preventDefault()}
                        className="flex items-center justify-center px-1 py-0"
                        style={{
                          minHeight: "2.25rem",
                          backgroundColor: filterBypass
                            ? "var(--surface-alt)"
                            : undefined,
                          touchAction: "none",
                          userSelect: "none",
                          WebkitUserSelect: "none",
                          WebkitTouchCallout: "none",
                        }}
                      >
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z" />
                            <circle cx="12" cy="12" r="3" />
                          </svg>
                      </button>
                    </div>
                    <div
                      className="grid"
                      style={{ gridTemplateColumns: "1fr 3fr 1fr", minHeight: "2.25rem" }}
                    >
                      <span className="self-center whitespace-nowrap px-2 font-semibold" style={{ fontSize: "0.7rem" }}>
                        角度 {blurAngle}°
                      </span>
                      <input
                        type="range"
                        min={0}
                        max={180}
                        step={5}
                        value={blurAngle}
                        aria-label="ブラー角度"
                        onChange={(e) => setBlurAngle(Number(e.target.value))}
                        onPointerUp={() => updateFilterPreview("blur")}
                        className="min-w-0 w-full self-center"
                        style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }}
                      />
                      <button
                        type="button"
                        aria-label="ブラーを確定"
                        onClick={() => confirmFilter("blur")}
                        className="flex items-center justify-center px-1 py-0 text-xs font-semibold"
                        style={{ minHeight: "2rem", margin: "0.25rem", borderRadius: "var(--radius)", background: "var(--accent2)", color: "var(--on-accent2)" }}
                      >
                        確定
                      </button>
                    </div>
                  </div>
                </div>
              )}
              {filterOpen && filterFunc === "mosaic" && (
                <div
                  className="absolute inset-x-0 z-20 grid border-t border-[var(--border)] bg-[var(--surface)]"
                  role="group"
                  data-filter-popup="true"
                  aria-label="モザイクの調整"
                  style={{ bottom: "7.75rem" }}
                >
                  {/* 2 rows x 3 columns — the blur / tone
                      popup format: label 20% / slider 60% /
                      button 20% — フィルタオフ (hold to
                      show the source) on the block row,
                      確定 on the row below it. */}
                  <div className="flex flex-col">
                    <div
                      className="grid"
                      style={{ gridTemplateColumns: "1fr 3fr 1fr", minHeight: "2.25rem" }}
                    >
                      <span className="self-center whitespace-nowrap px-2 font-semibold" style={{ fontSize: "0.7rem" }}>
                        サイズ {MOSAIC_BLOCK_LIST[mosaicBlockIdx]}px
                      </span>
                      <input
                        type="range"
                        min={0}
                        max={MOSAIC_BLOCK_LIST.length - 1}
                        step={1}
                        value={mosaicBlockIdx}
                        aria-label="モザイクのサイズ"
                        onChange={(e) => setMosaicBlockIdx(Number(e.target.value))}
                        onPointerUp={() => updateFilterPreview("mosaic")}
                        className="min-w-0 w-full self-center"
                        style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }}
                      />
                      <button
                        type="button"
                        aria-label="フィルタオフ"
                        aria-pressed={filterBypass}
                        onPointerDown={(e) => {
                          e.preventDefault();
                          setFilterBypass(true);
                        }}
                        onPointerUp={() => setFilterBypass(false)}
                        onPointerLeave={() => setFilterBypass(false)}
                        onPointerCancel={() => setFilterBypass(false)}
                        onContextMenu={(e) => e.preventDefault()}
                        className="flex items-center justify-center px-1 py-0"
                        style={{
                          minHeight: "2.25rem",
                          backgroundColor: filterBypass
                            ? "var(--surface-alt)"
                            : undefined,
                          touchAction: "none",
                          userSelect: "none",
                          WebkitUserSelect: "none",
                          WebkitTouchCallout: "none",
                        }}
                      >
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z" />
                            <circle cx="12" cy="12" r="3" />
                          </svg>
                      </button>
                    </div>
                    <div
                      className="grid"
                      style={{ gridTemplateColumns: "1fr 3fr 1fr", minHeight: "2.25rem" }}
                    >
                      <span />
                      <span />
                      <button
                        type="button"
                        aria-label="モザイクを確定"
                        onClick={() => confirmFilter("mosaic")}
                        className="flex items-center justify-center px-1 py-0 text-xs font-semibold"
                        style={{ minHeight: "2rem", margin: "0.25rem", borderRadius: "var(--radius)", background: "var(--accent2)", color: "var(--on-accent2)" }}
                      >
                        確定
                      </button>
                    </div>
                  </div>
                </div>
              )}
              {inpaintOpen && filterFunc === "inpaint" && (
                <>
                  {/* Panel + popup (keim 2026-12-14): the
                      panel shows on tool entry with the
                      popup hidden; selecting a function
                      shows the popup — upper row fixed
                      プロンプト/ブラー/デノイズ/生成 at
                      2:1:1:1 （生成 black-inverted), lower
                      row per function with 確定 (red). */}
                  {inpaintFunc !== null && inpaintFunc !== "dof" && (
                    <div
                      className="absolute inset-x-0 border-t border-[var(--border)] bg-[var(--surface)]"
                      role="group"
                      data-ai-popup="true"
                      aria-label="AIポップアップ"
                      style={{
                        bottom: "7.75rem",
                        zIndex:
                          maskBlurPopupOpen || inpaintDenoisePopupOpen
                            ? 40
                            : 20,
                      }}
                    >
                      {inpaintFunc !== "eraser" && (
                      <div
                        className="relative grid"
                        style={{ gridTemplateColumns: "2fr 1fr 1fr 1fr" }}
                      >
                    <button
                      type="button"
                      aria-label="インペイント用プロンプトを編集"
                      onClick={() => {
                        setTextTarget("inpaint");
                        switchTab("text");
                      }}
                      className="min-w-0 overflow-hidden whitespace-nowrap px-2 py-0 text-left text-[11px] text-[var(--text)]"
                      style={{ minHeight: "2.5rem" }}
                    >
                      {(inpaintPrompt ?? prompt).trim() !== "" ? (
                        inpaintPrompt ?? prompt
                      ) : (
                        <span className="text-[var(--dim)]">
                          インペイント用プロンプト
                        </span>
                      )}
                    </button>
                        {renderInpaintBlurDenoiseCells()}
                        <button
                          type="button"
                          aria-label="インペイント生成"
                          disabled={
                            (capabilities != null &&
                              !capabilities.sdapiReachable) ||
                            sdInpaint.isPending ||
                            !activePainted ||
                            !activeVisible ||
                            (inpaintFunc === "face"
                              ? !faceBoxes.some((b) => b.selected)
                              : inpaintFunc !== "outpaint" && !cropUsable)
                          }
                          onClick={() => {
                            // Generate closes the blur/denoise
                            // popups (keim 2026-12-15).
                            setMaskBlurPopupOpen(false);
                            setMaskBlurChanging(false);
                            setInpaintDenoisePopupOpen(false);
                            if (inpaintFunc === "outpaint") runOutpaint();
                            else if (inpaintFunc === "face") runFaceInpaint();
                            else runInpaint();
                          }}
                          className="flex items-center justify-center px-1 py-0 text-xs font-semibold disabled:opacity-50"
                          style={{
                            minHeight: "2rem",
                            margin: "0.25rem",
                            borderRadius: "var(--radius)",
                            backgroundColor: "#000000",
                            color: "#ffffff",
                          }}
                        >
                          <span className="text-xs font-semibold leading-none">
                            {sdInpaint.isPending ? "生成中" : "生成"}
                          </span>
                        </button>
                      </div>
                      )}
                      {renderInpaintPopupLower()}
                    </div>
                  )}
                  <div
                    className="absolute inset-x-0 z-20"
                    style={{ bottom: "4.25rem" }}
                  >
                    {renderInpaintToolPanel()}
                  </div>
                </>
              )}
              {dofOpen && (
                <div
                  className="absolute inset-x-0 z-20 border-t border-[var(--border)] bg-[var(--surface)]"
                  role="group"
                  data-ai-popup="true"
                  aria-label="焦点深度の調整"
                  style={{ bottom: "7.75rem" }}
                >
                  {/* 2 rows x 3 columns — the blur / tone
                      popup format (keim 2026-12-04): label
                      20% / slider 60% / button 20%. The
                      vignetting slider sits ABOVE the blur
                      strength; its row carries the
                      filter-off button (hold to compare
                      against the unfiltered source), the
                      strength row the 確定. */}
                  <div className="flex flex-col">
                    <div
                      className="grid"
                      style={{ gridTemplateColumns: "1fr 3fr 1fr", minHeight: "2.25rem" }}
                    >
                      <span className="self-center whitespace-nowrap px-2 font-semibold" style={{ fontSize: "0.7rem" }}>
                        減光 {dofVignette}
                      </span>
                      <input
                        type="range"
                        min={0}
                        max={10}
                        step={1}
                        value={dofVignette}
                        aria-label="減光"
                        onChange={(e) => setDofVignette(Number(e.target.value))}
                        onPointerUp={() => updateDofPreview()}
                        className="min-w-0 w-full self-center"
                        style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }}
                      />
                      <button
                        type="button"
                        aria-label="フィルタオフ"
                        aria-pressed={dofBypass}
                        onPointerDown={(e) => {
                          e.preventDefault();
                          setDofBypass(true);
                        }}
                        onPointerUp={() => setDofBypass(false)}
                        onPointerLeave={() => setDofBypass(false)}
                        onPointerCancel={() => setDofBypass(false)}
                        onContextMenu={(e) => e.preventDefault()}
                        className="flex items-center justify-center px-1 py-0"
                        style={{
                          minHeight: "2.25rem",
                          backgroundColor: dofBypass
                            ? "var(--surface-alt)"
                            : undefined,
                          touchAction: "none",
                          userSelect: "none",
                          WebkitUserSelect: "none",
                          WebkitTouchCallout: "none",
                        }}
                      >
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z" />
                          <circle cx="12" cy="12" r="3" />
                        </svg>
                      </button>
                    </div>
                    <div
                      className="grid"
                      style={{ gridTemplateColumns: "1fr 3fr 1fr", minHeight: "2.25rem" }}
                    >
                      <span className="self-center whitespace-nowrap px-2 font-semibold" style={{ fontSize: "0.7rem" }}>
                        強度 {dofStrength}
                      </span>
                      <input
                        type="range"
                        min={0}
                        max={10}
                        step={0.5}
                        value={dofStrength}
                        aria-label="強度"
                        onChange={(e) => setDofStrength(Number(e.target.value))}
                        onPointerUp={() => updateDofPreview()}
                        className="min-w-0 w-full self-center"
                        style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }}
                      />
                      <button
                        type="button"
                        aria-label="焦点深度を確定"
                        onClick={() => confirmDof()}
                        className="flex items-center justify-center px-1 py-0 text-xs font-semibold"
                        style={{ minHeight: "2rem", margin: "0.25rem", borderRadius: "var(--radius)", background: "var(--accent2)", color: "var(--on-accent2)" }}
                      >
                        確定
                      </button>
                    </div>
                  </div>
                </div>
              )}
              {filterOpen && (
                <div
                  className="absolute inset-x-0 z-20 grid border-t border-[var(--border)] bg-[var(--surface)]"
                  role="group"
                  aria-label="フィルターパネル"
                  style={{ bottom: "4.25rem", gridTemplateColumns: "repeat(4, minmax(0, 1fr))" }}
                >
                  <button
                    type="button"
                    aria-label="色補正"
                    aria-pressed={filterFunc === "tone"}
                    disabled={!activePainted || !activeVisible}
                    onClick={() => selectFilterFunc("tone")}
                    className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 disabled:opacity-50"
                    style={{
                      minHeight: "3.25rem",
                      backgroundColor:
                        filterFunc === "tone"
                          ? "var(--surface-alt)"
                          : undefined,
                    }}
                  >
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M12 22C6.49 22 2 17.51 2 12S6.49 2 12 2s10 4.04 10 9c0 3.31-2.69 6-6 6h-1.77c-.28 0-.5.22-.5.5 0 .12.05.23.13.33.41.47.64 1.06.64 1.67A2.5 2.5 0 0 1 12 22z" />
                      <circle cx="13.5" cy="6.5" r="1" fill="currentColor" stroke="none" />
                      <circle cx="17.5" cy="10.5" r="1" fill="currentColor" stroke="none" />
                      <circle cx="8.5" cy="7.5" r="1" fill="currentColor" stroke="none" />
                      <circle cx="6.5" cy="12.5" r="1" fill="currentColor" stroke="none" />
                    </svg>
                    <span className="text-[10px] font-semibold leading-none">色補正</span>
                  </button>
                  <button
                    type="button"
                    aria-label="グラデーション"
                    aria-pressed={filterFunc === "gradient"}
                    disabled={!activePainted || !activeVisible}
                    onClick={() => selectFilterFunc("gradient")}
                    className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 disabled:opacity-50"
                    style={{
                      minHeight: "3.25rem",
                      backgroundColor:
                        filterFunc === "gradient"
                          ? "var(--surface-alt)"
                          : undefined,
                    }}
                  >
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <rect x="3" y="3" width="18" height="18" rx="2" />
                      <path d="M3 15h18" opacity="0.35" />
                      <path d="M3 18h18" opacity="0.6" />
                      <path d="M3 21h18" />
                    </svg>
                    <span className="text-[10px] font-semibold leading-none">グラデーション</span>
                  </button>
                  <button
                    type="button"
                    aria-label="ブラー"
                    aria-pressed={filterFunc === "blur"}
                    disabled={!activePainted || !activeVisible}
                    onClick={() => selectFilterFunc("blur")}
                    className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 disabled:opacity-50"
                    style={{
                      minHeight: "3.25rem",
                      backgroundColor:
                        filterFunc === "blur"
                          ? "var(--surface-alt)"
                          : undefined,
                    }}
                  >
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M12 22a7 7 0 0 0 7-7c0-2-1-3.9-3-5.5s-3.5-4-4-6.5c-.5 2.5-2 4.9-4 6.5C6 11.1 5 13 5 15a7 7 0 0 0 7 7z" />
                    </svg>
                    <span className="text-[10px] font-semibold leading-none">ブラー</span>
                  </button>
                  <button
                    type="button"
                    aria-label="モザイク"
                    aria-pressed={filterFunc === "mosaic"}
                    disabled={!activePainted || !activeVisible}
                    onClick={() => selectFilterFunc("mosaic")}
                    className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 disabled:opacity-50"
                    style={{
                      minHeight: "3.25rem",
                      backgroundColor:
                        filterFunc === "mosaic"
                          ? "var(--surface-alt)"
                          : undefined,
                    }}
                  >
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <rect x="3" y="3" width="8" height="8" />
                      <rect x="13" y="3" width="8" height="8" />
                      <rect x="3" y="13" width="8" height="8" />
                      <rect x="13" y="13" width="8" height="8" fill="currentColor" stroke="none" />
                    </svg>
                    <span className="text-[10px] font-semibold leading-none">モザイク</span>
                  </button>
                </div>
              )}
              {cropNotice && (
                <p
                  role="status"
                  className="absolute left-2 top-2 z-20 max-w-[calc(100%-1rem)] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm"
                >
                  {cropNotice}
                </p>
              )}
              {removeBg.isPending && (
                <div
                  className="absolute inset-0 z-30 flex items-center justify-center"
                  style={{ background: "rgba(0, 0, 0, 0.25)" }}
                  role="status"
                  aria-label="自動選択の処理中"
                >
                  <p className="border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm font-semibold">
                    処理中...
                  </p>
                </div>
              )}
              {estimateDepth.isPending && (
                <div
                  className="absolute inset-0 z-30 flex items-center justify-center"
                  style={{ background: "rgba(0, 0, 0, 0.25)" }}
                  role="status"
                  aria-label="焦点深度の処理中"
                >
                  <p className="border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm font-semibold">
                    処理中...
                  </p>
                </div>
              )}
              {lamaInpaint.isPending && (
                <div
                  className="absolute inset-0 z-30 flex items-center justify-center"
                  style={{ background: "rgba(0, 0, 0, 0.25)" }}
                  role="status"
                  aria-label="消しゴムの処理中"
                >
                  <p className="border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm font-semibold">
                    処理中...
                  </p>
                </div>
              )}
              {cropOpen && cropSizeOpen && (
                <div
                  data-size-spec-popup="true"
                  className="absolute inset-x-0 z-20 border-t border-[var(--border)] bg-[var(--surface)] py-1"
                  role="group"
                  aria-label="サイズ指定"
                  style={{ bottom: "7.75rem" }}
                >
                  <div className="grid grid-cols-6">
                    {SIZE_LANDSCAPE_ROW.slice(1).map((item) => cropRatioButton(item))}
                    {SIZE_PORTRAIT_COL.map((item) => cropRatioButton(item))}
                    {cropRatioButton({ key: "1:1" })}
                    <div />
                    <div />
                    {cropAnchorButton("bottomLeft", "左下")}
                    {cropAnchorButton("center", "中央")}
                    {cropAnchorButton("topRight", "右上")}
                  </div>
                </div>
              )}
              {cropOpen && autoSelectOpen && (
                <div
                  className="absolute inset-x-0 z-20 border-t border-[var(--border)] bg-[var(--surface)]"
                  role="group"
                  aria-label="自動選択のモデル"
                  style={{ bottom: "7.75rem" }}
                >
                  <div className="grid grid-cols-1">
                    {AUTO_SELECT_MODELS.map((m: any) => (
                      <button
                        key={m.id}
                        type="button"
                        aria-label={m.id}
                        disabled={removeBg.isPending}
                        onClick={() => doAutoSelect(m.id)}
                        className="flex items-center justify-center gap-1.5 px-1 py-0 disabled:opacity-50"
                        style={{ minHeight: "2.75rem" }}
                      >
                        <span className="font-semibold">{m.id}</span>
                        <span className="text-sm text-[var(--dim)]">（{m.label}）</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
              {cropOpen && (
                <div
                  className="absolute inset-x-0 z-20 border-t border-[var(--border)] bg-[var(--surface)]"
                  role="group"
                  aria-label="切抜パネル"
                  style={{ bottom: "4.25rem" }}
                >
                  <div className="grid grid-cols-6">
                    <button
                      type="button"
                      aria-label="サイズ指定"
                      aria-expanded={cropSizeOpen}
                      onClick={() => {
                        setCropSizeOpen((v) => !v);
                        setAutoSelectOpen(false);
                      }}
                      className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 text-[10px] font-semibold whitespace-nowrap disabled:opacity-50"
                      style={{ minHeight: "3.25rem" }}
                    >
                      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M15 3h6v6" />
                        <path d="M9 21H3v-6" />
                        <path d="M21 3l-7 7" />
                        <path d="M3 21l7-7" />
                      </svg>
                      <span className="whitespace-nowrap">サイズ指定</span>
                    </button>
                    <button
                      type="button"
                      aria-label="自動選択"
                      aria-expanded={autoSelectOpen}
                      disabled={
                        removeBg.isPending ||
                        !(drawLayers.find((l) => l.id === activeDrawLayerId)?.painted ?? false)
                      }
                      onClick={() => {
                        setAutoSelectOpen((v) => !v);
                        setCropSizeOpen(false);
                      }}
                      className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 text-[10px] font-semibold whitespace-nowrap disabled:opacity-50"
                      style={{ minHeight: "3.25rem" }}
                    >
                      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2" />
                        <circle cx="12" cy="7" r="4" />
                      </svg>
                      自動選択
                    </button>
                
                    <button
                      type="button"
                      aria-label="選択範囲を切り取り"
                      disabled={!cropClosed || !cropUsable}
                      onClick={() => {
                        setCropSizeOpen(false);
                        doCropCut();
                      }}
                      className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 text-[10px] font-semibold whitespace-nowrap disabled:opacity-50"
                      style={{ minHeight: "3.25rem" }}
                    >
                      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <circle cx="6" cy="6" r="3" />
                        <path d="M8.12 8.12 12 12" />
                        <path d="M20 4 8.12 15.88" />
                        <circle cx="6" cy="18" r="3" />
                        <path d="M14.8 14.8 20 20" />
                      </svg>
                      切り取り
                    </button>
                    <button
                      type="button"
                      aria-label="選択範囲をコピー"
                      disabled={!cropClosed || !cropUsable}
                      onClick={() => {
                        setCropSizeOpen(false);
                        doCropCopy();
                      }}
                      className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 text-[10px] font-semibold whitespace-nowrap disabled:opacity-50"
                      style={{ minHeight: "3.25rem" }}
                    >
                      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <rect x="9" y="9" width="12" height="12" rx="2" />
                        <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                      </svg>
                      コピー
                    </button><button
                      type="button"
                      aria-label="マスク分離"
                      disabled={!cropClosed || !cropUsable || drawLayers.length >= DRAW_LAYER_MAX}
                      onClick={() => {
                        setCropSizeOpen(false);
                        doMaskSeparate();
                      }}
                      className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 text-[10px] font-semibold whitespace-nowrap disabled:opacity-50"
                      style={{ minHeight: "3.25rem" }}
                    >
                      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <rect x="3" y="3" width="18" height="18" rx="2" strokeDasharray="4 3" />
                        <path d="M12 8v5" />
                        <path d="m9.5 10.5 2.5-2.5 2.5 2.5" />
                      </svg>
                      マスク分離
                    </button>
                
                    <button
                      type="button"
                      aria-label="貼り付け"
                      disabled={!hasDrawClipboard || drawLayers.length >= DRAW_LAYER_MAX}
                      onClick={() => {
                        setCropSizeOpen(false);
                        if (doCropPaste()) selectProcessTool("layer");
                      }}
                      className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 text-[10px] font-semibold whitespace-nowrap disabled:opacity-50"
                      style={{ minHeight: "3.25rem" }}
                    >
                      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <rect x="8" y="2" width="8" height="4" rx="1" />
                        <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" />
                      </svg>
                      貼り付け
                    </button>
                  </div>
                </div>
              )}
              {imageGridOpen && (
                <ImageCandidateGrid
                  candidates={imageCandidates}
                  ariaLabel="画像レイヤー選択パネル"
                  pickLabelPrefix="画像レイヤーに読み込む"
                  onPick={(candidate) => {
                    setImageGridOpen(false);
                    void addImageDrawLayer({ candidate });
                  }}
                  onFile={(file) => {
                    setImageGridOpen(false);
                    void addImageDrawLayer({ file });
                  }}
                />
              )}
              {layerOpen && (
                <>
                {/* Layer panel rework (keim 2026-12-25):
                    row 3 (bottom 7.75rem) switches five cells
                    by layer type; row 2 (bottom 4.25rem) is
                    表示/新規/複製/統合/マスク統合/削除.
                    Cell popups stack above row 3. */}
                {blendPopupOpen && (
                  <div
                    className="absolute z-30 border border-[var(--border)] bg-[var(--surface)]"
                    role="group"
                    aria-label="合成の選択"
                    style={{ bottom: "11.25rem", left: 0, width: "calc(100% * 5 / 6)" }}
                  >
                    <div className="grid grid-cols-4">
                      {DRAW_BLEND_MODES.map((m: any) => (
                        <button
                          key={m.value}
                          type="button"
                          aria-label={m.label}
                          aria-pressed={activeBlend === m.value}
                          onClick={() => {
                            setDrawLayerBlend(activeDrawLayerId, m.value);
                            setBlendPopupOpen(false);
                          }}
                          className="flex items-center justify-center px-1 py-0 text-[11px] font-semibold"
                          style={{
                            minHeight: "2.5rem",
                            backgroundColor:
                              activeBlend === m.value
                                ? "var(--surface-alt)"
                                : undefined,
                          }}
                        >
                          {m.label}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
                {alphaPopupOpen && (
                  <div
                    className="absolute z-30 border border-[var(--border)] bg-[var(--surface)] px-2 py-1"
                    role="group"
                    aria-label="アルファの調整"
                    style={{ bottom: "11.25rem", left: 0, width: "calc(100% * 5 / 6)" }}
                  >
                    <div className="grid items-center gap-1" style={{ gridTemplateColumns: "5.5rem 1fr" }}>
                      <span className="text-xs font-semibold">アルファ {activeAlpha}%</span>
                      <input
                        type="range" min={0} max={100} step={1}
                        aria-label="レイヤーのアルファ値"
                        value={activeAlpha}
                        onChange={(e) => setDrawLayerAlpha(activeDrawLayerId, Number(e.target.value))}
                        className="w-full"
                        style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }}
                      />
                    </div>
                  </div>
                )}
                {layerCellPopup === "outlineWidth" && (
                  <div className="absolute z-30 border border-[var(--border)] bg-[var(--surface)] px-2 py-1" role="group" aria-label="輪郭太さの調整" style={{ bottom: "11.25rem", left: 0, width: "calc(100% * 5 / 6)" }}>
                    <div className="grid items-center gap-1" style={{ gridTemplateColumns: "5.5rem 1fr" }}>
                      <span className="text-xs font-semibold">輪郭太さ {activeOutline.width}px</span>
                      <input
                        type="range" min={0.5} max={64} step={0.5}
                        aria-label="輪郭線の太さ"
                        value={activeOutline.width}
                        onChange={(e) => updateOutlineEffect({ width: Number(e.target.value) })}
                        className="w-full"
                        style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }}
                      />
                    </div>
                  </div>
                )}
                {layerCellPopup === "outlineColor" && (
                  <div className="absolute z-30 border border-[var(--border)] bg-[var(--surface)] px-2 py-1" role="group" aria-label="輪郭色の選択" style={{ bottom: "11.25rem", left: 0, width: "calc(100% * 5 / 6)" }}>
                    <div className="grid items-center gap-1" style={{ gridTemplateColumns: "5.5rem 1fr 1fr" }}>
                      <span className="text-xs font-semibold">輪郭色</span>
                      <button type="button" aria-label="輪郭線の色：黒" aria-pressed={activeOutline.color === "#000000"} onClick={() => updateOutlineEffect({ color: "#000000" })} className="flex items-center justify-center px-1 py-0" style={{ minHeight: "2.25rem" }}>
                        <span aria-hidden="true" className="block h-5 w-8 border border-[var(--border)]" style={{ backgroundColor: "#000000" }} />
                      </button>
                      <button type="button" aria-label="輪郭線の色：白" aria-pressed={activeOutline.color === "#ffffff"} onClick={() => updateOutlineEffect({ color: "#ffffff" })} className="flex items-center justify-center px-1 py-0" style={{ minHeight: "2.25rem" }}>
                        <span aria-hidden="true" className="block h-5 w-8 border border-[var(--border)]" style={{ backgroundColor: "#ffffff" }} />
                      </button>
                    </div>
                    <ColorPaletteSelector current={activeOutline.color} onPick={(color) => updateOutlineEffect({ color })} >
                      <HexColorPicker color={activeOutline.color} onChange={(color) => updateOutlineEffect({ color })} style={{ width: "100%", height: 140 }} />
                    </ColorPaletteSelector>
                  </div>
                )}
                {layerCellPopup === "font" && activeText && (
                  <div className="absolute z-30 max-h-[50vh] overflow-y-auto border border-[var(--border)] bg-[var(--surface)]" role="group" aria-label="フォントの選択" style={{ bottom: "11.25rem", left: 0, width: "calc(100% * 5 / 6)" }}>
                    {[
                      { name: "sans-serif", label: "sans-serif（標準）" },
                      ...installedFonts.map((f) => ({ name: f.name, label: f.name })),
                      ...(activeText.params.fontFamily !== "sans-serif" &&
                      !installedFonts.some((f) => f.name === activeText.params.fontFamily)
                        ? [{ name: activeText.params.fontFamily, label: activeText.params.fontFamily }]
                        : []),
                    ].map((f) => (
                      <button
                        key={f.name}
                        type="button"
                        aria-label={`フォント ${f.name}`}
                        aria-pressed={activeText.params.fontFamily === f.name}
                        onClick={() => {
                          updateActiveTextLayer({
                            params: { ...activeText.params, fontFamily: f.name },
                          });
                          setLayerCellPopup(null);
                        }}
                        className="flex w-full items-center px-2 py-0 text-left text-sm"
                        style={{
                          minHeight: "2.5rem",
                          fontFamily: `"${f.name}"`,
                          backgroundColor:
                            activeText.params.fontFamily === f.name
                              ? "var(--surface-alt)"
                              : undefined,
                        }}
                      >
                        {f.label}
                      </button>
                    ))}
                  </div>
                )}
                {layerCellPopup === "size" && activeText && (
                  <div className="absolute z-30 border border-[var(--border)] bg-[var(--surface)] px-2 py-1" role="group" aria-label="設定の調整" style={{ bottom: "11.25rem", left: 0, width: "calc(100% * 5 / 6)" }}>
                    <div className="grid gap-1">
                      <button
                        type="button"
                        aria-label="縦書き横書き切替"
                        aria-pressed={activeText.params.writingMode === "vertical-rl"}
                        onClick={() => updateActiveTextLayer({ params: { ...activeText.params, writingMode: activeText.params.writingMode === "vertical-rl" ? "horizontal-tb" : "vertical-rl" } })}
                        className="border border-[var(--border)] px-1 text-xs font-semibold"
                        style={{ minHeight: "2.25rem" }}
                      >
                        方向：{activeText.params.writingMode === "vertical-rl" ? "縦書き" : "横書き"}
                      </button>
                      <div className="grid items-center gap-1" style={{ gridTemplateColumns: "7rem 1fr" }}>
                        <span className="text-xs font-semibold">文字サイズ {activeText.params.fontSize}px</span>
                        <input
                          type="range" min={0} max={fontSizeStopsOf(activeText.variant).length - 1} step={1}
                          aria-label="テキストの文字サイズ"
                          value={fontSizeStopIndex(fontSizeStopsOf(activeText.variant), activeText.params.fontSize)}
                          onChange={(e) => updateActiveTextLayer({ params: { ...activeText.params, fontSize: fontSizeStopsOf(activeText.variant)[Number(e.target.value)] as number } })}
                          className="w-full"
                          style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }}
                        />
                      </div>
                      {/* 文字間 / 行間 (keim 2026-12-30):
                          layer-shared, last-used carry-over,
                          balloon lettering included. */}
                      <div className="grid items-center gap-1" style={{ gridTemplateColumns: "7rem 1fr" }}>
                        <span className="text-xs font-semibold">文字間 {(activeText.params.letterSpacing ?? 0).toFixed(1)}em</span>
                        <input
                          type="range" min={0} max={SPACING_STEPS.length - 1} step={1}
                          aria-label="文字間"
                          value={letterSpacingStopIndex(activeText.params.letterSpacing)}
                          onChange={(e) => updateActiveTextLayer({ params: { ...activeText.params, letterSpacing: SPACING_STEPS[Number(e.target.value)] as number } })}
                          className="w-full"
                          style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }}
                        />
                      </div>
                      <div className="grid items-center gap-1" style={{ gridTemplateColumns: "7rem 1fr" }}>
                        <span className="text-xs font-semibold">行間 {activeText.params.lineHeight.toFixed(1)}</span>
                        <input
                          type="range" min={0} max={SPACING_STEPS.length - 1} step={1}
                          aria-label="行間"
                          value={lineHeightStopIndex(activeText.params.lineHeight)}
                          onChange={(e) => updateActiveTextLayer({ params: { ...activeText.params, lineHeight: 1 + (SPACING_STEPS[Number(e.target.value)] as number) } })}
                          className="w-full"
                          style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }}
                        />
                      </div>
                      {/* フキダシ太さ (keim 2026-12-28): balloon
                          outline width 0-20px; 0 disables the
                          outline but keeps its color (keim
                          2026-12-28), same for text outline. */}
                      {activeText.variant === "text" && (
                        <div className="grid items-center gap-1" style={{ gridTemplateColumns: "7rem 1fr" }}>
                          <span className="text-xs font-semibold">輪郭線太さ {activeText.outline?.width ?? 0}px</span>
                          <input
                            type="range" min={0} max={24} step={1}
                            aria-label="輪郭線太さ"
                            value={activeText.outline?.width ?? 0}
                            onChange={(e) => { const w = Number(e.target.value); updateActiveTextLayer({ outline: { ...(activeText.outline ?? DEFAULT_TEXT_OUTLINE_EFFECT), enabled: w > 0, width: w } }); }}
                            className="w-full"
                            style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }}
                          />
                        </div>
                      )}
                      {activeText.variant !== "text" && (
                        <div className="grid items-center gap-1" style={{ gridTemplateColumns: "7rem 1fr" }}>
                          <span className="text-xs font-semibold">フキダシ太さ {activeText.outline?.width ?? 0}px</span>
                          <input
                            type="range" min={0} max={20} step={1}
                            aria-label="フキダシ太さ"
                            disabled={!activeText.balloon}
                            value={activeText.outline?.width ?? 0}
                            onChange={(e) => { const w = Number(e.target.value); updateActiveTextLayer({ outline: { ...(activeText.outline ?? DEFAULT_BALLOON_OUTLINE_EFFECT), enabled: w > 0, width: w } }); }}
                            className="w-full"
                            style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }}
                          />
                        </div>
                      )}
                    </div>
                  </div>
                )}
                {layerCellPopup === "textColor" && activeText && (
                  <div
                    className="absolute z-30 border border-[var(--border)] bg-[var(--surface)] px-2 py-2"
                    role="group"
                    aria-label="色の設定"
                    style={{ bottom: "11.25rem", left: 0, width: "calc(100% * 5 / 6)" }}
                  >
                    <div className="grid gap-1">
                      <div className="flex items-center gap-1">
                        <button type="button" aria-label="テキスト色" aria-expanded={textColorTarget === "text"} onClick={() => setTextColorTarget((v) => (v === "text" ? null : "text"))} className="flex flex-1 items-center justify-center gap-1 border border-[var(--border)] px-1 text-xs font-semibold" style={{ minHeight: "2.25rem" }}>
                          テキスト色
                          <span aria-hidden="true" className="block h-5 w-8 border border-[var(--border)]" style={{ backgroundColor: activeText.params.color }} />
                        </button>
                        <button type="button" aria-label="輪郭線色" aria-expanded={textColorTarget === "stroke"} onClick={() => setTextColorTarget((v) => (v === "stroke" ? null : "stroke"))} className="flex flex-1 items-center justify-center gap-1 border border-[var(--border)] px-1 text-xs font-semibold" style={{ minHeight: "2.25rem" }}>
                          輪郭線色
                          <span aria-hidden="true" className="block h-5 w-8 border border-[var(--border)]" style={{ backgroundColor: activeText.outline?.color ?? "#ffffff" }} />
                        </button>
                      </div>
                      {textColorTarget && (
                        <>
                        <ColorPaletteSelector
                          current={textColorTarget === "text" ? activeText.params.color : (activeText.outline?.color ?? "#ffffff")}
                          onPick={(color) =>
                            textColorTarget === "text"
                              ? updateActiveTextLayer({ params: { ...activeText.params, color } })
                              : updateActiveTextLayer({ outline: { ...(activeText.outline ?? DEFAULT_TEXT_OUTLINE_EFFECT), color } })
                          }
                        >
                          <HexColorPicker
                          color={textColorTarget === "text" ? activeText.params.color : (activeText.outline?.color ?? "#ffffff")}
                          onChange={(color) =>
                            textColorTarget === "text"
                              ? updateActiveTextLayer({ params: { ...activeText.params, color } })
                              : updateActiveTextLayer({ outline: { ...(activeText.outline ?? DEFAULT_TEXT_OUTLINE_EFFECT), color } })
                          }
                          style={{ width: "100%", height: 140 }}
                        />
                        </ColorPaletteSelector>
                        </>
                      )}
                    </div>
                  </div>
                )}
                {layerCellPopup === "balloonColor" && activeText && (
                  <div className="absolute z-30 border border-[var(--border)] bg-[var(--surface)] px-2 py-2" role="group" aria-label="色の設定" style={{ bottom: "11.25rem", left: 0, width: "calc(100% * 5 / 6)" }}>
                    <div className="grid gap-1">
                      {/* 文字色 / フキダシ色 / フキダシ線色
                          (keim 2026-12-28): three columns under
                          the text input. */}
                      <div className="grid grid-cols-3 gap-1">
                        <button type="button" aria-label="文字色" aria-expanded={textColorTarget === "text"} onClick={() => setTextColorTarget((v) => (v === "text" ? null : "text"))} className="flex items-center justify-center gap-1 whitespace-nowrap border border-[var(--border)] px-1 text-[11px] font-semibold" style={{ minHeight: "2.25rem" }}>
                          文字色
                          <span aria-hidden="true" className="block h-5 w-6 border border-[var(--border)]" style={{ backgroundColor: activeText.params.color }} />
                        </button>
                        <button type="button" aria-label="フキダシ色" aria-expanded={textColorTarget === "balloon"} disabled={!activeText.balloon} onClick={() => setTextColorTarget((v) => (v === "balloon" ? null : "balloon"))} className="flex items-center justify-center gap-1 whitespace-nowrap border border-[var(--border)] px-1 text-[11px] font-semibold disabled:opacity-50" style={{ minHeight: "2.25rem" }}>
                          フキダシ色
                          <span aria-hidden="true" className="block h-5 w-6 border border-[var(--border)]" style={{ backgroundColor: activeText.balloon?.fill ?? "#ffffff" }} />
                        </button>
                        <button type="button" aria-label="フキダシ線色" aria-expanded={textColorTarget === "balloonLine"} disabled={!activeText.balloon} onClick={() => setTextColorTarget((v) => (v === "balloonLine" ? null : "balloonLine"))} className="flex items-center justify-center gap-1 whitespace-nowrap border border-[var(--border)] px-1 text-[11px] font-semibold disabled:opacity-50" style={{ minHeight: "2.25rem" }}>
                          フキダシ線色
                          <span aria-hidden="true" className="block h-5 w-6 border border-[var(--border)]" style={{ backgroundColor: activeText.outline?.color ?? DEFAULT_BALLOON_OUTLINE_EFFECT.color }} />
                        </button>
                      </div>
                      {(textColorTarget === "text" || textColorTarget === "balloon" || textColorTarget === "balloonLine") && (
                        <>
                        <ColorPaletteSelector
                          current={textColorTarget === "text" ? activeText.params.color : textColorTarget === "balloon" ? (activeText.balloon?.fill ?? "#ffffff") : (activeText.outline?.color ?? DEFAULT_BALLOON_OUTLINE_EFFECT.color)}
                          onPick={(color) => {
                            if (textColorTarget === "text") {
                              updateActiveTextLayer({ params: { ...activeText.params, color } });
                            } else if (textColorTarget === "balloon") {
                              const b = activeText.balloon;
                              if (b) updateActiveTextLayer({ balloon: { ...b, fill: color } });
                            } else {
                              updateActiveTextLayer({ outline: { ...(activeText.outline ?? DEFAULT_BALLOON_OUTLINE_EFFECT), color } });
                            }
                          }}
                        >
                          <HexColorPicker
                          color={textColorTarget === "text" ? activeText.params.color : textColorTarget === "balloon" ? (activeText.balloon?.fill ?? "#ffffff") : (activeText.outline?.color ?? DEFAULT_BALLOON_OUTLINE_EFFECT.color)}
                          onChange={(color) => {
                            if (textColorTarget === "text") {
                              updateActiveTextLayer({ params: { ...activeText.params, color } });
                            } else if (textColorTarget === "balloon") {
                              const b = activeText.balloon;
                              if (b) updateActiveTextLayer({ balloon: { ...b, fill: color } });
                            } else {
                              updateActiveTextLayer({ outline: { ...(activeText.outline ?? DEFAULT_BALLOON_OUTLINE_EFFECT), color } });
                            }
                          }}
                          style={{ width: "100%", height: 140 }}
                        />
                        </ColorPaletteSelector>
                        </>
                      )}
                                          </div>
                  </div>
                )}
                {layerCellPopup === "balloonKind" && activeText && (
                  <div className="absolute z-30 border border-[var(--border)] bg-[var(--surface)]" role="group" aria-label="種類の選択" style={{ bottom: "11.25rem", left: 0, width: "calc(100% * 5 / 6)" }}>
                    {/* Five kinds in one row of five
                        (keim 2026-12-30): the former
                        none kind is deleted; lettering
                        only is the plain text layer. */}
                    <div className="grid grid-cols-5">
                      {BALLOON_SHAPE_OPTIONS.map(({ value, label }) => (
                        <button
                          key={value}
                          type="button"
                          aria-label={`バルーン${label}`}
                          aria-pressed={activeText.balloon?.shape === value}
                          onClick={() => {
                            updateActiveTextLayer({
                              balloon: {
                                shape: value,
                                // Per-shape remembered
                                // adjustment (keim
                                // 2026-12-30), shared
                                // app-wide.
                                ...balloonAdjustSettings(value),
                                seed:
                                  activeText.balloon?.seed ??
                                  newBalloonSeed(),
                                tail: activeText.balloon?.tail ?? null,
                                fill: activeText.balloon?.fill ?? "#ffffff",
                              },
                            });
                            setLayerCellPopup(null);
                          }}
                          className="flex items-center justify-center px-1 py-0 text-xs font-semibold"
                          style={{
                            minHeight: "2.5rem",
                            backgroundColor:
                              activeText.balloon?.shape === value
                                ? "var(--surface-alt)"
                                : undefined,
                          }}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
                {layerCellPopup === "balloonAdjust" && activeText?.balloon && (
                  <div className="absolute z-30 border border-[var(--border)] bg-[var(--surface)] px-2 py-1" role="group" aria-label="フキダシの調整値" style={{ bottom: "11.25rem", left: 0, width: "calc(100% * 5 / 6)" }}>
                    <div className="grid gap-1">
                      <div className="grid items-center gap-1" style={{ gridTemplateColumns: "6.5rem 1fr" }}>
                        <span className="text-xs font-semibold">形状値 {activeText.balloon.shape === "ellipse" || activeText.balloon.shape === "uneasy" ? `n${BALLOON_ELLIPSE_N[clampBalloonShapeValue(activeText.balloon.shapeValue, activeText.balloon.shape)]}` : activeText.balloon.shape === "rect" ? `角丸${BALLOON_RECT_CORNER_PX[clampBalloonShapeValue(activeText.balloon.shapeValue, "rect")]}px` : `高低差${BALLOON_HEIGHT_SCALE[clampBalloonShapeValue(activeText.balloon.shapeValue, activeText.balloon.shape)]}`}</span>
                        <input type="range" min={0} max={6} step={1} aria-label="フキダシ形状値" value={clampBalloonShapeValue(activeText.balloon.shapeValue, activeText.balloon.shape)} onChange={(e) => { const b = activeText.balloon; if (b) { const shapeValue = Number(e.target.value); recordBalloonAdjustSettings(b.shape, { shapeValue, widthWobble: clampBalloonWidthWobble(b.widthWobble, b.shape) }); updateActiveTextLayer({ balloon: { ...b, shapeValue } }); } }} className="w-full" style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }} />
                      </div>
                      <div className="grid items-center gap-1" style={{ gridTemplateColumns: "6.5rem 1fr" }}>
                        <span className="text-xs font-semibold">太さゆれ {clampBalloonWidthWobble(activeText.balloon.widthWobble, activeText.balloon.shape)}</span>
                        <input type="range" min={0} max={4} step={1} aria-label="フキダシ太さゆれ" value={clampBalloonWidthWobble(activeText.balloon.widthWobble, activeText.balloon.shape)} onChange={(e) => { const b = activeText.balloon; if (b) { const widthWobble = Number(e.target.value); recordBalloonAdjustSettings(b.shape, { shapeValue: clampBalloonShapeValue(b.shapeValue, b.shape), widthWobble }); updateActiveTextLayer({ balloon: { ...b, widthWobble } }); } }} className="w-full" style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }} />
                      </div>
                      {/* Seed row (keim 2026-12-30): the primary
                          lobe's pattern seed + random reroll. */}
                      <div className="grid items-center gap-1" style={{ gridTemplateColumns: "auto 1fr" }}>
                        <span className="text-xs font-semibold whitespace-nowrap">シード値 {activeText.balloon.seed ?? "-"}</span>
                        <button type="button" aria-label="フキダシシードをランダム変更" onClick={() => { const b = activeText.balloon; if (b) updateActiveTextLayer({ balloon: { ...b, seed: newBalloonSeed() } }); }} className="flex items-center justify-center border border-[var(--border)] px-1 text-xs font-semibold" style={{ minHeight: "1.5rem" }}>ランダム変更</button>
                      </div>
                    </div>
                  </div>
                )}
                {layerCellPopup === "effectSliders" && activeEffect && (
                  <div className="absolute z-30 border border-[var(--border)] bg-[var(--surface)] px-2 py-1" role="group" aria-label="効果線の調整" style={{ bottom: "11.25rem", left: 0, width: "calc(100% * 5 / 6)" }}>
                    <div className="grid gap-1">
                      <div className="grid items-center gap-1" style={{ gridTemplateColumns: "5.5rem 1fr" }}>
                        <span className="text-xs font-semibold">密度 {activeEffect.density}</span>
                        <input type="range" min={10} max={200} step={2} aria-label="効果線の密度" value={activeEffect.density} onChange={(e) => updateActiveEffectLayer({ density: Number(e.target.value) })} className="w-full" style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }} />
                      </div>
                      <div className="grid items-center gap-1" style={{ gridTemplateColumns: "5.5rem 1fr" }}>
                        <span className="text-xs font-semibold">ばらつき {activeEffect.variance ? "あり" : "なし"}</span>
                        <button type="button" aria-label="効果線のばらつき" aria-pressed={activeEffect.variance} onClick={() => updateActiveEffectLayer({ variance: !activeEffect.variance })} className="flex items-center justify-center border border-[var(--border)] px-1 text-xs font-semibold" style={{ minHeight: "1.5rem", backgroundColor: activeEffect.variance ? "var(--surface-alt)" : undefined }}>{activeEffect.variance ? "あり" : "なし"}</button>
                      </div>
                      <div className="grid items-center gap-1" style={{ gridTemplateColumns: "5.5rem 1fr" }}>
                        <span className="text-xs font-semibold">まとまり {activeEffect.cluster}</span>
                        <input type="range" min={0} max={10} step={1} aria-label="効果線のまとまり" value={activeEffect.cluster} onChange={(e) => updateActiveEffectLayer({ cluster: Number(e.target.value) })} className="w-full" style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }} />
                      </div>
                      <div className="grid items-center gap-1" style={{ gridTemplateColumns: "5.5rem 1fr" }}>
                        <span className="text-xs font-semibold">太さ {activeEffect.lineWidth}px</span>
                        <input type="range" min={1} max={10} step={0.5} aria-label="効果線の太さ" value={activeEffect.lineWidth} onChange={(e) => updateActiveEffectLayer({ lineWidth: Number(e.target.value) })} className="w-full" style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }} />
                      </div>
                      <div className="grid items-center gap-1" style={{ gridTemplateColumns: "5.5rem 1fr" }}>
                        <span className="text-xs font-semibold">内径 {activeEffect.innerRadius}px</span>
                        <input type="range" min={0} max={500} step={10} aria-label="集中線の内径" disabled={activeEffect.effect !== "concentration"} value={activeEffect.innerRadius} onChange={(e) => updateActiveEffectLayer({ innerRadius: Number(e.target.value) })} className="w-full" style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }} />
                      </div>
                      <div className="grid items-center gap-1" style={{ gridTemplateColumns: "5.5rem 1fr" }}>
                        <span className="text-xs font-semibold">アルファ {activeAlpha}%</span>
                        <input type="range" min={0} max={100} step={1} aria-label="レイヤーのアルファ値" value={activeAlpha} onChange={(e) => setDrawLayerAlpha(activeDrawLayerId, Number(e.target.value))} className="w-full" style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }} />
                      </div>
                    </div>
                  </div>
                )}
                {(layerCellPopup === "fillStart" || layerCellPopup === "fillEnd") && activeGradient && (
                  <div className="absolute z-30 border border-[var(--border)] bg-[var(--surface)] px-2 py-1" role="group" aria-label={layerCellPopup === "fillStart" ? "始点色の選択" : "終点色の選択"} style={{ bottom: "11.25rem", left: 0, width: "calc(100% * 5 / 6)" }}>
                    <div aria-hidden="true" className="mb-1 h-6 w-full border border-[var(--border)]" style={{ background: `linear-gradient(to right, ${activeGradient.leftColor}, ${activeGradient.rightColor})` }} />
                    <ColorPaletteSelector
                      current={layerCellPopup === "fillStart" ? activeGradient.leftColor : activeGradient.rightColor}
                      onPick={(color) =>
                        updateActiveGradientLayer(
                          layerCellPopup === "fillStart" ? { leftColor: color } : { rightColor: color },
                        )
                      }
                    >
                      <HexColorPicker
                      color={layerCellPopup === "fillStart" ? activeGradient.leftColor : activeGradient.rightColor}
                      onChange={(color) =>
                        updateActiveGradientLayer(
                          layerCellPopup === "fillStart" ? { leftColor: color } : { rightColor: color },
                        )
                      }
                      style={{ width: "100%", height: 140 }}
                    />
                    </ColorPaletteSelector>
                  </div>
                )}

                {layerCellPopup === "stampColor" && activeStamp && (
                  <div className="absolute z-30 border border-[var(--border)] bg-[var(--surface)] px-2 py-1" role="group" aria-label="スタンプ色の選択" style={{ bottom: "11.25rem", left: 0, width: "calc(100% * 5 / 6)" }}>
                    <div className="mb-1 grid grid-cols-2 gap-1">
                      <button type="button" aria-label="スタンプ色" aria-pressed={stampColorTarget === "stamp"} onClick={() => setStampColorTarget("stamp")} className="flex items-center justify-center gap-1 border border-[var(--border)] px-1 text-xs font-semibold" style={{ minHeight: "2.25rem", backgroundColor: stampColorTarget === "stamp" ? "var(--surface-alt)" : undefined }}>
                        スタンプ色
                        <span aria-hidden="true" className="block h-5 w-8 border border-[var(--border)]" style={{ backgroundColor: activeStamp.color }} />
                      </button>
                      <button type="button" aria-label="輪郭線色" aria-pressed={stampColorTarget === "outline"} onClick={() => setStampColorTarget("outline")} className="flex items-center justify-center gap-1 border border-[var(--border)] px-1 text-xs font-semibold" style={{ minHeight: "2.25rem", backgroundColor: stampColorTarget === "outline" ? "var(--surface-alt)" : undefined }}>
                        輪郭線色
                        <span aria-hidden="true" className="block h-5 w-8 border border-[var(--border)]" style={{ backgroundColor: activeStamp.outlineColor }} />
                      </button>
                    </div>
                    <ColorPaletteSelector
                      current={stampColorTarget === "stamp" ? activeStamp.color : activeStamp.outlineColor}
                      onPick={(color) =>
                        updateActiveStampLayer(
                          stampColorTarget === "stamp" ? { color } : { outlineColor: color },
                        )
                      }
                    >
                      <HexColorPicker
                      color={stampColorTarget === "stamp" ? activeStamp.color : activeStamp.outlineColor}
                      onChange={(color) =>
                        updateActiveStampLayer(
                          stampColorTarget === "stamp" ? { color } : { outlineColor: color },
                        )
                      }
                      style={{ width: "100%", height: 140 }}
                    />
                    </ColorPaletteSelector>
                  </div>
                )}
                {layerCellPopup === "stampSize" && activeStamp && (
                  <div className="absolute z-30 border border-[var(--border)] bg-[var(--surface)] px-2 py-1" role="group" aria-label="スタンプサイズの調整" style={{ bottom: "11.25rem", left: 0, width: "calc(100% * 5 / 6)" }}>
                    <div className="grid gap-1">
                      <div className="grid items-center gap-1" style={{ gridTemplateColumns: "5.5rem 1fr" }}>
                        <span className="text-xs font-semibold">サイズ {activeStampSize}px</span>
                        <input
                          type="range" min={0} max={STAMP_SIZE_STOPS.length - 1} step={1}
                          aria-label="スタンプサイズ"
                          value={stampSizeStopIndex(STAMP_SIZE_STOPS, activeStampSize)}
                          onChange={(e) => updateActiveStampLayer({ size: STAMP_SIZE_STOPS[Number(e.target.value)] as number })}
                          className="w-full"
                          style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }}
                        />
                      </div>
                      <div className="grid items-center gap-1" style={{ gridTemplateColumns: "5.5rem 1fr" }}>
                        <span className="text-xs font-semibold">輪郭太さ {activeStamp.outlineWidth}px</span>
                        <input
                          type="range" min={0} max={40} step={2}
                          aria-label="スタンプ輪郭太さ"
                          value={activeStamp.outlineWidth}
                          onChange={(e) => updateActiveStampLayer({ outlineWidth: Number(e.target.value) })}
                          className="w-full"
                          style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }}
                        />
                      </div>
                    </div>
                  </div>
                )}
                {layerCellPopup === "stampPattern" && activeStamp && (
                  <div className="absolute z-30 border border-[var(--border)] bg-[var(--surface)] px-2 py-1" role="group" aria-label="スタンプパターンの選択" style={{ bottom: "11.25rem", left: 0, width: "calc(100% * 5 / 6)" }}>
                    {renderStampPatternPopup("layer")}
                  </div>
                )}
                {/* Row 3: five cells by layer type. */}
                <div
                  className="absolute z-20 grid border-y border-r border-[var(--border)] bg-[var(--surface)]"
                  role="group"
                  aria-label="レイヤータイプパネル"
                  data-layer-kind={layerKind}
                  style={{
                    bottom: "7.75rem",
                    left: 0,
                    width: "calc(100% * 5 / 6)",
                    gridTemplateColumns: "repeat(5, minmax(0, 1fr))",
                  }}
                >
                  {layerKind === "normal" && (
                    <>
                      {blendCell()}
                      {alphaCell()}
                      {layerCell(
                        "輪郭",
                        !activeOutline.enabled
                          ? "OFF"
                          : activeOutline.position === "outside"
                            ? "外側"
                            : activeOutline.position === "center"
                              ? "中心"
                              : "内側",
                        "レイヤーの輪郭線",
                        () => {
                          closeLayerPopups();
                          if (!activeOutline.enabled) {
                            updateOutlineEffect({ enabled: true, position: "outside" });
                          } else if (activeOutline.position === "outside") {
                            updateOutlineEffect({ position: "center" });
                          } else if (activeOutline.position === "center") {
                            updateOutlineEffect({ position: "inside" });
                          } else {
                            updateOutlineEffect({ enabled: false });
                          }
                        },
                      )}
                      {layerCell("輪郭色", "", "輪郭線の色", () => toggleLayerCellPopup("outlineColor"), {
                        pressed: layerCellPopup === "outlineColor",
                        swatch: activeOutline.color,
                      })}
                      {layerCell("輪郭太さ", `${activeOutline.width}px`, "輪郭線の太さ設定", () => toggleLayerCellPopup("outlineWidth"), {
                        pressed: layerCellPopup === "outlineWidth",
                      })}
                    </>
                  )}
                  {layerKind === "image" && activeImage && (
                    <>
                      {blendCell()}
                      {alphaCell()}
                      {layerCell(
                        "左右反転",
                        activeImage.flipX ? "ON" : "OFF",
                        "画像レイヤーの左右反転",
                        () => {
                          closeLayerPopups();
                          updateActiveImageLayer({ flipX: !activeImage.flipX });
                        },
                        { pressed: activeImage.flipX },
                      )}
                      {layerCell(
                        "上下反転",
                        activeImage.flipY ? "ON" : "OFF",
                        "画像レイヤーの上下反転",
                        () => {
                          closeLayerPopups();
                          updateActiveImageLayer({ flipY: !activeImage.flipY });
                        },
                        { pressed: activeImage.flipY },
                      )}
                      {layerCell(
                        "敷き詰め",
                        activeImage.tile ? "ON" : "OFF",
                        "画像レイヤーの敷き詰め",
                        () => {
                          closeLayerPopups();
                          updateActiveImageLayer({ tile: !activeImage.tile });
                        },
                        { pressed: activeImage.tile },
                      )}
                    </>
                  )}
                  {layerKind === "text" && activeText && (
                    <>
                      {blendCell()}
                      {alphaCell()}
                      {layerCell("色", "", "テキストの色", () => toggleLayerCellPopup("textColor"), {
                        pressed: layerCellPopup === "textColor",
                        swatch: activeText.params.color,
                      })}
                      {fontCell()}
                      {settingCell()}
                    </>
                  )}
                  {layerKind === "balloon" && activeText && (
                    <>
                      {layerCell(
                        "種類",
                        activeText.balloon
                          ? balloonShapeLabel(activeText.balloon.shape)
                          : "なし",
                        "吹き出しの種類",
                        () => toggleLayerCellPopup("balloonKind"),
                        { pressed: layerCellPopup === "balloonKind" },
                      )}
                      {/* 調整値 cell (keim 2026-12-30):
                          the formerly blank second cell;
                          opens the shape-value / width-
                          wobble sliders. */}
                      {layerCell(
                        "調整値",
                        activeText.balloon
                          ? `${clampBalloonShapeValue(activeText.balloon.shapeValue, activeText.balloon.shape)}/${clampBalloonWidthWobble(activeText.balloon.widthWobble, activeText.balloon.shape)}`
                          : "-",
                        "吹き出しの調整値",
                        () => toggleLayerCellPopup("balloonAdjust"),
                        { pressed: layerCellPopup === "balloonAdjust" },
                      )}
                      {layerCell("色", "", "吹き出しの色", () => toggleLayerCellPopup("balloonColor"), {
                        pressed: layerCellPopup === "balloonColor",
                        swatch: activeText.balloon?.fill ?? "#ffffff",
                      })}
                      {fontCell()}
                      {settingCell()}
                    </>
                  )}
                  {layerKind === "effect" && activeEffect && (
                    <>
                      {layerCell(
                        "タイプ",
                        activeEffect.effect === "concentration" ? "集中線" : "スピード線",
                        "効果線のタイプ",
                        () =>
                          updateActiveEffectLayer({
                            effect:
                              activeEffect.effect === "concentration" ? "speed" : "concentration",
                          }),
                      )}
                      {layerCell("密度", `${activeEffect.density}`, "効果線の密度設定", () => toggleLayerCellPopup("effectSliders"), { pressed: layerCellPopup === "effectSliders" })}
                      {layerCell("太さ", `${activeEffect.lineWidth}px`, "効果線の太さ設定", () => toggleLayerCellPopup("effectSliders"), { pressed: layerCellPopup === "effectSliders" })}
                      {layerCell("内径", `${activeEffect.innerRadius}px`, "効果線の内径設定", () => toggleLayerCellPopup("effectSliders"), { pressed: layerCellPopup === "effectSliders" })}
                      {layerCell("アルファ", `${activeAlpha}%`, "レイヤーのアルファ", () => toggleLayerCellPopup("effectSliders"), { pressed: layerCellPopup === "effectSliders" })}
                    </>
                  )}
                  {layerKind === "fill" && activeGradient && (
                    <>
                      {blendCell()}
                      {alphaCell()}
                      {layerCell("始点色", "", "塗りの始点色", () => toggleLayerCellPopup("fillStart"), {
                        pressed: layerCellPopup === "fillStart",
                        swatch: activeGradient.leftColor,
                      })}
                      {layerCell("終点色", "", "塗りの終点色", () => toggleLayerCellPopup("fillEnd"), {
                        pressed: layerCellPopup === "fillEnd",
                        swatch: activeGradient.rightColor,
                      })}
                      {layerCell(
                        "タイプ",
                        { solid: "単色", horizontal: "左右", vertical: "上下", radial: "円状" }[
                          activeGradient.fillType ?? "horizontal"
                        ],
                        "塗りのタイプ",
                        () => {
                          const order = ["solid", "horizontal", "vertical", "radial"] as const;
                          const cur = activeGradient.fillType ?? "horizontal";
                          updateActiveGradientLayer({
                            fillType: order[(order.indexOf(cur) + 1) % order.length],
                          });
                        },
                      )}
                    </>
                  )}

                  {layerKind === "stamp" && activeStamp && (
                    <>
                      {blendCell()}
                      {alphaCell()}
                      {layerCell("色", "", "スタンプの色", () => toggleLayerCellPopup("stampColor"), {
                        pressed: layerCellPopup === "stampColor",
                        swatch: activeStamp.color,
                      })}
                      {layerCell("サイズ", `${activeStampSize}px`, "スタンプのサイズ", () => toggleLayerCellPopup("stampSize"), {
                        pressed: layerCellPopup === "stampSize",
                      })}
                      {layerCell("パターン", `${usableStampPatterns(activeStamp).length}種`, "スタンプのパターン", () => toggleLayerCellPopup("stampPattern"), {
                        pressed: layerCellPopup === "stampPattern",
                      })}
                    </>
                  )}
                </div>
                {/* Row 2: 表示/ロック/複製/統合/マスク統合/削除 */}
                <div
                  className="absolute inset-x-0 z-[18] border-t border-[var(--border)] bg-[var(--surface)]"
                  role="group"
                  aria-label="レイヤーパネル"
                  style={{ bottom: "4.25rem" }}
                >
                  <div className="border-b border-[var(--border)]">
                    <span className="flex items-center px-3 text-xs">
                      コマ枠マスク
                      {panelMask
                        ? ` ${panelMask.map((pt) => `(${pt.x},${pt.y})`).join(" ")}`
                        : "（全体）"}
                      {drawNatural
                        ? ` ${panelLogicalSize(panelMask, drawNatural, panelOrigin).w}x${panelLogicalSize(panelMask, drawNatural, panelOrigin).h}`
                        : ""}
                    </span>
                  </div>
                  <div
                    className="grid"
                    style={{ gridTemplateColumns: "repeat(6, minmax(0, 1fr))" }}
                  >
                    <button
                      type="button"
                      aria-label="レイヤーの可視切替"
                      aria-pressed={activeVisible}
                      onClick={() => toggleDrawLayerVisible(activeDrawLayerId)}
                      className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 text-[10px] font-semibold whitespace-nowrap"
                      style={{ minHeight: "3.25rem" }}
                    >
                      {activeVisible ? (
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" />
                          <circle cx="12" cy="12" r="3" />
                        </svg>
                      ) : (
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M9.88 9.88a3 3 0 1 0 4.24 4.24" />
                          <path d="M10.73 5.08A10.4 10.4 0 0 1 12 5c6.5 0 10 7 10 7a17.2 17.2 0 0 1-2.16 3.19" />
                          <path d="M6.61 6.61A13.5 13.5 0 0 0 2 12s3.5 7 10 7a9.7 9.7 0 0 0 5.39-1.61" />
                          <path d="m2 2 20 20" />
                        </svg>
                      )}
                      {activeVisible ? "表示" : "非表示"}
                    </button>
                    <button
                      type="button"
                      aria-label="レイヤーのロック切替"
                      aria-pressed={activeLocked}
                      onClick={() => toggleDrawLayerLocked(activeDrawLayerId)}
                      className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 text-[10px] font-semibold whitespace-nowrap"
                      style={{ minHeight: "3.25rem" }}
                    >
                      {activeLocked ? (
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <rect x="4" y="11" width="16" height="10" rx="2" />
                          <path d="M8 11V7a4 4 0 0 1 8 0v4" />
                        </svg>
                      ) : (
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <rect x="4" y="11" width="16" height="10" rx="2" />
                          <path d="M8 11V7a4 4 0 0 1 7.7-1.5" />
                        </svg>
                      )}
                      ロック
                    </button>
                    <button
                      type="button"
                      aria-label="レイヤーを複製"
                      disabled={drawLayers.length >= DRAW_LAYER_MAX}
                      onClick={() => duplicateDrawLayer()}
                      className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 text-[10px] font-semibold whitespace-nowrap disabled:opacity-50"
                      style={{ minHeight: "3.25rem" }}
                    >
                      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <rect x="9" y="9" width="12" height="12" rx="2" />
                        <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                      </svg>
                      複製
                    </button>
                    <button
                      type="button"
                      aria-label="レイヤーを下と統合"
                      disabled={(drawLayers.findIndex((l) => l.id === activeDrawLayerId) ?? 0) <= 0 || activeLocked || belowLocked}
                      onClick={() => mergeDrawLayerDown()}
                      className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 text-[10px] font-semibold whitespace-nowrap disabled:opacity-50"
                      style={{ minHeight: "3.25rem" }}
                    >
                      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="m7 4 5 5 5-5" />
                        <path d="m7 11 5 5 5-5" />
                        <path d="M5 21h14" />
                      </svg>
                      統合
                    </button>
                    <button
                      type="button"
                      aria-label="マスク統合"
                      disabled={
                        (drawLayers.findIndex((l) => l.id === activeDrawLayerId) ?? 0) <= 0 ||
                        !activePainted ||
                        activeLocked ||
                        belowLocked
                      }
                      onClick={() => doMaskMerge()}
                      className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 text-[10px] font-semibold whitespace-nowrap disabled:opacity-50"
                      style={{ minHeight: "3.25rem" }}
                    >
                      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <rect x="3" y="3" width="18" height="18" rx="2" strokeDasharray="4 3" />
                        <path d="M12 9v6" />
                        <path d="m9.5 12.5 2.5 2.5 2.5-2.5" />
                      </svg>
                      マスク統合
                    </button>
                    <button
                      type="button"
                      aria-label="レイヤーを削除"
                      disabled={drawLayers.length <= 1 || activeLocked}
                      onClick={() => deleteDrawLayer(activeDrawLayerId)}
                      className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 text-[10px] font-semibold whitespace-nowrap disabled:opacity-50"
                      style={{ minHeight: "3.25rem" }}
                    >
                      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M4 7h16" />
                        <path d="M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
                        <path d="M6 7l1 13a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-13" />
                      </svg>
                      削除
                    </button>
                  </div>
                </div>
                </>
              )}
              {downloadOpen && mangaEdit == null && (
                <div
                  className="absolute inset-x-0 z-20 grid border-t bg-[var(--surface)]"
                  role="group"
                  aria-label="保存パネル"
                  style={{ bottom: "4.25rem", gridTemplateColumns: "repeat(4, minmax(0, 1fr))" }}
                >
                  {/* Save panel (keim 2027-01-01): one row
                      of four — 統合登録 / 保存 / png /
                      jpg. png and jpg server-save first
                      (new serial name), then download:
                      png like the archive-list download
                      (metadata attached), jpg as s-<name>.
                      Main-pane entry only; manga panel
                      edit shows the manga button instead. */}
                  <button
                    type="button"
                    aria-label="統合登録"
                    disabled={createEditedJob.isPending || !editorCanSaveEdited}
                    onClick={() => saveEditedFromProcessPane()}
                    className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 text-[10px] font-semibold whitespace-nowrap disabled:opacity-50"
                    style={{ minHeight: "3.25rem" }}
                  >
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <polygon points="12 2 2 7 12 12 22 7 12 2" />
                      <polyline points="2 17 12 22 22 17" />
                      <polyline points="2 12 12 17 22 12" />
                    </svg>
                    統合登録
                  </button>
                  <button
                    type="button"
                    aria-label="保存する"
                    disabled={serverSaving}
                    onClick={() => {
                      setServerSaving(true);
                      void archiveProcessPage().finally(() =>
                        setServerSaving(false),
                      );
                    }}
                    className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 text-[10px] font-semibold whitespace-nowrap disabled:opacity-50"
                    style={{ minHeight: "3.25rem" }}
                  >
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2Z" />
                      <path d="M17 21v-8H7v8" />
                      <path d="M7 3v5h8" />
                    </svg>
                    保存
                  </button>
                  <button
                    type="button"
                    aria-label="PNGでダウンロード"
                    disabled={serverSaving}
                    onClick={() => {
                      setServerSaving(true);
                      void archiveProcessPage("png").finally(() =>
                        setServerSaving(false),
                      );
                    }}
                    className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 text-[10px] font-semibold whitespace-nowrap disabled:opacity-50"
                    style={{ minHeight: "3.25rem" }}
                  >
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M12 4v11" />
                      <path d="M7 11l5 5 5-5" />
                      <path d="M4 20h16" />
                    </svg>
                    png
                  </button>
                  <button
                    type="button"
                    aria-label="JPGでダウンロード"
                    disabled={serverSaving}
                    onClick={() => {
                      setServerSaving(true);
                      void archiveProcessPage("jpg").finally(() =>
                        setServerSaving(false),
                      );
                    }}
                    className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 text-[10px] font-semibold whitespace-nowrap disabled:opacity-50"
                    style={{ minHeight: "3.25rem" }}
                  >
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M12 4v11" />
                      <path d="M7 11l5 5 5-5" />
                      <path d="M4 20h16" />
                    </svg>
                    jpg
                  </button>
                </div>
              )}
              <div
                role="group"
                aria-label="加工メニュー"
                className="absolute left-1/2 z-20 flex -translate-x-1/2 items-center gap-1 rounded-full border border-[var(--border)] bg-[var(--surface)] px-1 shadow-lg"
                style={{
                  bottom: "calc(0.5rem + env(safe-area-inset-bottom))",
                  height: "3.375rem",
                }}
              >
                <button
                  type="button"
                  aria-label="描画"
                  aria-pressed={drawOpen}
                  onClick={() => selectProcessTool("draw")}
                  className="flex items-center justify-center rounded-full disabled:opacity-50"
                  style={{
                    width: "3rem",
                    height: "3rem",
                    ...(drawOpen
                      ? { backgroundColor: "var(--accent)", color: "var(--accent-text)" }
                      : {}),
                  }}
                >
                  <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
                    <path d="m15 5 4 4" />
                  </svg>
                </button>
                <button
                  type="button"
                  aria-label="切抜"
                  aria-pressed={cropOpen}
                  onClick={() => selectProcessTool("crop")}
                  className="flex items-center justify-center rounded-full disabled:opacity-50"
                  style={{
                    width: "3rem",
                    height: "3rem",
                    ...(cropOpen
                      ? { backgroundColor: "var(--accent)", color: "var(--accent-text)" }
                      : {}),
                  }}
                >
                  <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M6 2v14a2 2 0 0 0 2 2h14" />
                    <path d="M18 22V8a2 2 0 0 0-2-2H2" />
                  </svg>
                </button>
                <button
                  type="button"
                  aria-label="フィルター"
                  aria-pressed={filterOpen}
                  onClick={() => selectProcessTool("filter")}
                  data-filter-icon="sliders"
                  className="flex items-center justify-center rounded-full disabled:opacity-50"
                  style={{
                    width: "3rem",
                    height: "3rem",
                    ...(filterOpen
                      ? { backgroundColor: "var(--accent)", color: "var(--accent-text)" }
                      : {}),
                  }}
                >
                  {/* Sliders icon (keim 2026-12-11, F1):
                      the wand moved to inpaint so the two
                      no longer look alike. */}
                  <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <line x1="21" x2="14" y1="4" y2="4" />
                    <line x1="10" x2="3" y1="4" y2="4" />
                    <line x1="21" x2="12" y1="12" y2="12" />
                    <line x1="8" x2="3" y1="12" y2="12" />
                    <line x1="21" x2="16" y1="20" y2="20" />
                    <line x1="12" x2="3" y1="20" y2="20" />
                    <line x1="14" x2="14" y1="2" y2="6" />
                    <line x1="8" x2="8" y1="10" y2="14" />
                    <line x1="16" x2="16" y1="18" y2="22" />
                  </svg>
                </button>
                <button
                  type="button"
                  aria-label="AI"
                  aria-pressed={inpaintOpen}
                  disabled={
                    capabilities != null &&
                    !capabilities.ai &&
                    !capabilities.sdapiReachable
                  }
                  title={
                    capabilities != null &&
                    !capabilities.ai &&
                    !capabilities.sdapiReachable
                      ? "この環境ではAI機能は無効です"
                      : undefined
                  }
                  onClick={() => selectProcessTool("inpaint")}
                  className="flex items-center justify-center rounded-full disabled:opacity-50"
                  style={{
                    width: "3rem",
                    height: "3rem",
                    ...(inpaintOpen
                      ? { backgroundColor: "var(--accent)", color: "var(--accent-text)" }
                      : {}),
                  }}
                >
                  {/* Wand icon (keim 2026-12-11, F4):
                      inpaint's own mark now that filter
                      uses sliders. */}
                  <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="m21.64 3.64-1.28-1.28a1.21 1.21 0 0 0-1.72 0L2.36 18.64a1.21 1.21 0 0 0 0 1.72l1.28 1.28c.47.47 1.24.47 1.72 0L21.64 5.36a1.21 1.21 0 0 0 0-1.72Z" />
                    <path d="m14 7 3 3" />
                    <path d="M5 6v4" />
                    <path d="M19 14v4" />
                    <path d="M10 2v2" />
                    <path d="M7 8H3" />
                    <path d="M21 16h-4" />
                    <path d="M11 3H9" />
                  </svg>
                </button>
                {/* Bottom row is six cells (keim
                    2027-01-01): main-pane entry shows
                    保存, manga panel edit shows 漫画,
                    never both. */}
                {mangaEdit == null ? (
                <button
                  type="button"
                  aria-label="保存"
                  aria-pressed={downloadOpen}
                  onClick={() => selectProcessTool("download")}
                  className="flex items-center justify-center rounded-full"
                  style={{
                    width: "3rem",
                    height: "3rem",
                    ...(downloadOpen
                      ? { backgroundColor: "var(--accent)", color: "var(--accent-text)" }
                      : {}),
                  }}
                >
                  <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2Z" />
                    <path d="M17 21v-8H7v8" />
                    <path d="M7 3v5h8" />
                  </svg>
                </button>
                ) : (
                <button
                  type="button"
                  aria-label="漫画"
                  aria-pressed={false}
                  onClick={() => openMangaPane()}
                  className="flex items-center justify-center rounded-full"
                  style={{
                    width: "3rem",
                    height: "3rem",
                  }}
                >
                  <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <rect x="3" y="3" width="18" height="18" rx="1" />
                    <path d="M3 12h18" />
                    <path d="M12 12v9" />
                  </svg>
                </button>
                )}
                <button
                  type="button"
                  aria-label="レイヤー"
                  aria-pressed={layerOpen}
                  onClick={() => selectProcessTool("layer")}
                  className="flex items-center justify-center rounded-full"
                  style={{
                    width: "3rem",
                    height: "3rem",
                    ...(layerOpen
                      ? { backgroundColor: "var(--accent)", color: "var(--accent-text)" }
                      : {}),
                  }}
                >
                  <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <polygon points="12 2 2 7 12 12 22 7 12 2" />
                    <polyline points="2 17 12 22 22 17" />
                    <polyline points="2 12 12 17 22 12" />
                  </svg>
                </button>
              </div>
            </>
          ) : (
            <div className="absolute inset-0 flex items-center justify-center bg-[var(--surface-alt)]">
              <span className="px-4 text-center text-sm text-[var(--dim)]">
                画像はまだありません。Editor で画像を設定してください。
              </span>
            </div>
          )}
        </div>
      </section>
  );
}
