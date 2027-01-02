// Process-pane logic (phase 5, keim 2026-12-21): the
// handlers and their exclusive helpers moved verbatim out
// of App.tsx (122 declarations). Process-only
// state comes from the zustand store, refs from the ref
// registry; App-scope values that remain shared (mutations,
// prompt/template values, zoom, panel capacity, ...) are
// injected through deps. Called every render like a hook,
// so closures always see current values.

import { type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { uploadFileToLibrary } from "../api";
import {
  DEFAULT_BALLOON_OUTLINE_EFFECT,
  DEFAULT_OUTLINE_EFFECT,
  DEFAULT_TEXT_OUTLINE_EFFECT,
  type LayerOutlineEffect,
} from "../outline";
import {
  appendStyleTemplate,
  resolveRandomChoices,
  substituteTemplateParams,
} from "../prompt";
import {
  type DrawBBox,
  type DrawStoredImage,
  type DrawCutout,
  type DrawLayerData,
  DRAW_LAYER_MAX,
  type CropDragState,
  type LayerQuad,
  quadBBox,
  translateQuad,
  type AffineMatrix,
  DRAG_HIT_HALF_PX,
  VERTEX_INWARD_HIT_PX,
  VERTEX_OUTWARD_HIT_PX,
  outwardCornerHit,
  BALLOON_MOVE_HIT_PX,
  newBalloonSeed,
  TEXT_DRAG_POINT_BELOW_PX,
  detentLetteringOffset,
  detentGuidelinePoint,
  LETTERING_DETENT_BAND_PX,
  balloonMoveHit,
  DRAG_ARM_PX,
  SNAP_PX,
  ROT_HANDLE_DIST_PX,
  affineIdentity,
  affineCompose,
  affineInvert,
  affineApply,
  drawBitmapAffine,
  drawImageLayerBitmap,
  DEFAULT_IMAGE_SPEC,
  type DrawImageSpec,
  affineFromQuads,
  quadAxes,
  layerFrameHandles,
  layerHandleDragQuad,
  pointInQuad,
  panelMaskBBox,
  panelBBoxRect,
  PANEL_CAPACITY_UNIT,
  LAYER_HIT_TEST,
  drawLayerKindOf,
  stampPlacementsBBox,
  stampPatternOf,
  usableStampPatterns,
  STAMP_RANDOM,
  quantizeStampDragSize,
  stampPlacementCanvasWidth,
  type DrawStampSpec,
} from "../geometry";
import {
  DENOISE_STEPS,
  DENOISE_TICKS,
  denoiseStepIndex,
  MASK_BLUR_SIZES,
  temperatureGains,
  parseAspectPart,
} from "../constants";
import {
  MONO,
} from "../format";
import {
  BLUR_PX_LIST,
  MOSAIC_BLOCK_LIST,
  type DrawPenType,
  DRAW_PEN_TYPES,
  DRAW_ERASER_TYPES,
  stampGeometry,
  getStampMask,
  getTintedStamp,
  computeStampPlacements,
} from "../stamp";
import { useProcessStore, type InpaintFunc } from "./store";
import {
  applyGradientAlpha,
  snapGradientPoint,
  type GradientPoints,
} from "../gradient";
import { balloonItemFromPress, balloonLobeMoved, balloonLobeRemoved, balloonLobeResized, balloonLobes, balloonTailDropSettled, balloonTailRemoved, lobeIndexAt, lobeParams, renderTextBitmap, tailFromDrag, textAnchorOf, textBitmapBBox, textBlockBBox, textItemIndexAt, textItemRemoved, normalizeTextSpec, textScaleDrag } from "../manga/textRender";
import { paintEffectLines } from "../manga/effectRender";
import { paintGradient } from "../manga/gradientRender";
import {
  ensureStampPatternImage,
  paintStampLayer,
  stampLayerBBox,
} from "../manga/stampRender";
import { coverAffine, DEFAULT_EFFECT_SPEC } from "../manga/model";
import type { ImageCandidate } from "../ImageCandidateGrid";
import {
  balloonAdjustSettings,
  initialBalloonLettering,
  initialTextLettering,
  lastStampSettings,
  recordLastBalloonSettings,
  recordLastStampSettings,
  recordLastTextSettings,
} from "../manga/model";
import type { DrawEffectSpec, DrawGradientSpec, DrawTextSpec, TextLayerVariant } from "../geometry";
import type { StampPatternView } from "../types";
import {
  cropClosedRef,
  cropDragRef,
  cropMaskRef,
  cropMoveDragRef,
  cropPointDragRef,
  cropPointersRef,
  cropPointsRef,
  cropRectDragRef,
  cropTapRef,
  balloonAddDragRef,
  textPressWasSelectedRef,
  textEyedropperRef,
  balloonLobeDragRef,
  balloonTailDragRef,
  balloonTextDragRef,
  textItemDragRef,
  guidelineDragRef,
  dofDepthRef,
  dofDragRef,
  dofFocalRef,
  dofPreviewResultRef,
  dofSourceRef,
  drawActiveLayerRef,
  drawBBoxRef,
  drawClipboardRef,
  drawCurrentRef,
  drawDrawingRef,
  drawEraserAppliedRef,
  drawLastPointRef,
  drawLayerDataRef,
  drawLayerOrderRef,
  drawLayerSeqRef,
  drawLongPressRef,
  drawModeSettingsRef,
  drawOutlineCacheRef,
  drawPointsRef,
  drawPreviewRef,
  drawReloadPendingRef,
  drawSnapshotRef,
  drawSourceRef,
  drawStrokeStyleRef,
  drawThumbsRef,
  eraserPreviewRef,
  autoSelectRectRef,
  faceDetectRectRef,
  eraserRectRef,
  dofRectRef,
  eyedropperRef,
  filterPreviewResultRef,
  filterSourceRef,
  gradientDragRef,
  gradientOverlayRef,
  processBoxRef,
  inpaintResultRef,
  inpaintRunRef,
  layerDragRef,
  layerDragSwallowRef,
  panelOriginRef,
  panelCapacityRef,
  processModifiedRef,
  processTapDoneRef,
  processTapRef,
  processTapTimerRef,
  stampSelectedPlacementRef,
  stampPasteRef,
} from "./refs";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ProcessTool =
  | "draw" | "tone" | "filter" | "inpaint" | "layer" | "crop" | "download";

export function useProcessLogic(deps: Record<string, any>) {
  const {
    activeLayerFrameQuad,
    activeTemplate,
    anyDrawLayerPainted,
    applySelectionMask,
    buildDofResultCanvas,
    cancelCropDrag,
    cancelDrawStrokeForPinch,
    cfg,
    clearCropSelection,
    clearDrawLongPress,
    composedNegative,
    compositeDrawLayers,
    cropLayerImage,
    cropPolygonBBox,
    cutoutFrameQuad,
    detectFaces,
    detentTranslation,
    discardDrawPreview,
    drawHasPaint,
    drawInactiveLayerData,
    endEyedropper,
    ensurePanelCapacity,
    estimateDepth,
    extractCropStored,
    extractSelectionMaskStored,
    inpaintPrompt,
    inpaintingFill,
    insertResultLayerAboveActive,
    insertStoredLayerAboveActive,
    invalidateOutline,
    lamaInpaint,
    loadDrawLayerToCanvas,
    makeDrawThumb,
    markProcessModified,
    markSettingsImmediate,
    maskBlur,
    maskMode,
    noteActiveDrawLayerPainted,
    onExitCropTool,
    outlineCanvasFromBand,
    paintActiveOutline,
    paintLayerWithOutline,
    paintUpperDrawLayers,
    processZoom,
    prompt,
    rebuildDrawComposites,
    removeBg,
    renderCropOverlay,
    renderDofOverlay,
    renderDrawBBoxOverlay,
    sampleDofDepth,
    sampler,
    scheduler,
    sdInpaint,
    setDofFocalBoth,
    setMaskBlur,
    setMaskMode,
    showCropNotice,
    stashActiveDrawLayer,
    steps,
    storedFromAlphaCanvas,
    stylePromptTemplate,
    syncDrawLayerUI,
    templateValues,
    traceCropPath,
  } = deps;
  const queryClient = useQueryClient();
  const blurAngle = useProcessStore((s) => s.blurAngle);
  const blurHIdx = useProcessStore((s) => s.blurHIdx);
  const blurLinked = useProcessStore((s) => s.blurLinked);
  const blurVIdx = useProcessStore((s) => s.blurVIdx);
  const cropAnchor = useProcessStore((s) => s.cropAnchor);
  const cropAspectKey = useProcessStore((s) => s.cropAspectKey);
  const cropOpen = useProcessStore((s) => s.cropOpen);
  const cropUsable = useProcessStore((s) => s.cropUsable);
  const dofOpen = useProcessStore((s) => s.dofOpen);
  const downloadOpen = useProcessStore((s) => s.downloadOpen);
  const drawBrush = useProcessStore((s) => s.drawBrush);
  const drawColor = useProcessStore((s) => s.drawColor);
  const drawEraserTypeId = useProcessStore((s) => s.drawEraserTypeId);
  const drawNatural = useProcessStore((s) => s.drawNatural);
  const drawOpen = useProcessStore((s) => s.drawOpen);
  const drawPenTypeId = useProcessStore((s) => s.drawPenTypeId);
  const drawTool = useProcessStore((s) => s.drawTool);
  const faceBoxes = useProcessStore((s) => s.faceBoxes);
  const filterFunc = useProcessStore((s) => s.filterFunc);
  const filterOpen = useProcessStore((s) => s.filterOpen);
  const filterTone = useProcessStore((s) => s.filterTone);
  const inpaintDenoise = useProcessStore((s) => s.inpaintDenoise);
  const inpaintDenoisePopupOpen = useProcessStore((s) => s.inpaintDenoisePopupOpen);
  const inpaintFunc = useProcessStore((s) => s.inpaintFunc);
  const inpaintHasResult = useProcessStore((s) => s.inpaintHasResult);
  const inpaintOpen = useProcessStore((s) => s.inpaintOpen);
  const layerOpen = useProcessStore((s) => s.layerOpen);
  const maskBlurPopupOpen = useProcessStore((s) => s.maskBlurPopupOpen);
  const mosaicBlockIdx = useProcessStore((s) => s.mosaicBlockIdx);
  const outpaintBand = useProcessStore((s) => s.outpaintBand);
  const outpaintDir = useProcessStore((s) => s.outpaintDir);
  const outpaintDirPopupOpen = useProcessStore((s) => s.outpaintDirPopupOpen);
  const panelMask = useProcessStore((s) => s.panelMask);
  const setPanelMask = useProcessStore((s) => s.setPanelMask);
  const setPanelCapacity = useProcessStore((s) => s.setPanelCapacity);
  const setAlphaPopupOpen = useProcessStore((s) => s.setAlphaPopupOpen);
  const setAutoSelectOpen = useProcessStore((s) => s.setAutoSelectOpen);
  const setBlendPopupOpen = useProcessStore((s) => s.setBlendPopupOpen);
  const setBlurLinked = useProcessStore((s) => s.setBlurLinked);
  const setBlurVIdx = useProcessStore((s) => s.setBlurVIdx);
  const setColorPickerOpen = useProcessStore((s) => s.setColorPickerOpen);
  const setCropAnchor = useProcessStore((s) => s.setCropAnchor);
  const setCropAspectKey = useProcessStore((s) => s.setCropAspectKey);
  const setCropClosed = useProcessStore((s) => s.setCropClosed);
  const setCropOpen = useProcessStore((s) => s.setCropOpen);
  const setCropUsable = useProcessStore((s) => s.setCropUsable);
  const setDofBypass = useProcessStore((s) => s.setDofBypass);
  const setDofOpen = useProcessStore((s) => s.setDofOpen);
  const setDofPreviewDims = useProcessStore((s) => s.setDofPreviewDims);
  const setDofPreviewVersion = useProcessStore((s) => s.setDofPreviewVersion);
  const setDownloadOpen = useProcessStore((s) => s.setDownloadOpen);
  const setDrawBrush = useProcessStore((s) => s.setDrawBrush);
  const setDrawColor = useProcessStore((s) => s.setDrawColor);
  const setDrawNatural = useProcessStore((s) => s.setDrawNatural);
  const setDrawOpen = useProcessStore((s) => s.setDrawOpen);
  const setDrawPainted = useProcessStore((s) => s.setDrawPainted);
  const setDrawTool = useProcessStore((s) => s.setDrawTool);
  const setDrawTextEditOpen = useProcessStore((s) => s.setDrawTextEditOpen);
  const drawBalloonTool = useProcessStore((s) => s.drawBalloonTool);
  const setDrawBalloonTool = useProcessStore((s) => s.setDrawBalloonTool);
  const drawGuidelineTool = useProcessStore((s) => s.drawGuidelineTool);
  const setDrawGuidelinePoint = useProcessStore((s) => s.setDrawGuidelinePoint);
  const setDrawTextSelection = useProcessStore((s) => s.setDrawTextSelection);
  const setDrawBalloonLobeIndex = useProcessStore((s) => s.setDrawBalloonLobeIndex);
  const setDrawPenTool = useProcessStore((s) => s.setDrawPenTool);
  const setExitConfirmOpen = useProcessStore((s) => s.setExitConfirmOpen);
  const setEyedropperUi = useProcessStore((s) => s.setEyedropperUi);
  const setFaceBoxes = useProcessStore((s) => s.setFaceBoxes);
  const setFilterBypass = useProcessStore((s) => s.setFilterBypass);
  const setFilterFunc = useProcessStore((s) => s.setFilterFunc);
  const setFilterOpen = useProcessStore((s) => s.setFilterOpen);
  const setFilterPreviewDims = useProcessStore((s) => s.setFilterPreviewDims);
  const setFilterPreviewVersion = useProcessStore((s) => s.setFilterPreviewVersion);
  const setFilterTone = useProcessStore((s) => s.setFilterTone);
  const setGradientPoints = useProcessStore((s) => s.setGradientPoints);
  const setHasDrawClipboard = useProcessStore((s) => s.setHasDrawClipboard);
  const setInpaintDenoise = useProcessStore((s) => s.setInpaintDenoise);
  const setInpaintDenoisePopupOpen = useProcessStore((s) => s.setInpaintDenoisePopupOpen);
  const setInpaintFunc = useProcessStore((s) => s.setInpaintFunc);
  const setInpaintHasResult = useProcessStore((s) => s.setInpaintHasResult);
  const setInpaintOpen = useProcessStore((s) => s.setInpaintOpen);
  const setLayerDragId = useProcessStore((s) => s.setLayerDragId);
  const setLayerOpen = useProcessStore((s) => s.setLayerOpen);
  const setNewLayerPopupOpen = useProcessStore((s) => s.setNewLayerPopupOpen);
  const setMaskBlurChanging = useProcessStore((s) => s.setMaskBlurChanging);
  const setMaskBlurPopupOpen = useProcessStore((s) => s.setMaskBlurPopupOpen);
  const setOutpaintBand = useProcessStore((s) => s.setOutpaintBand);
  const setOutpaintDir = useProcessStore((s) => s.setOutpaintDir);
  const setOutpaintDirPopupOpen = useProcessStore((s) => s.setOutpaintDirPopupOpen);
  const setOutpaintPreview = useProcessStore((s) => s.setOutpaintPreview);
  const setPanelDisplayAnchor = useProcessStore((s) => s.setPanelDisplayAnchor);
  const setToneOpen = useProcessStore((s) => s.setToneOpen);
  const toneOpen = useProcessStore((s) => s.toneOpen);
  const drawLayersState = useProcessStore((s) => s.drawLayers);
  const activeDrawLayerIdState = useProcessStore(
    (s) => s.activeDrawLayerId,
  );
  const activeLayerEntryState = drawLayersState.find(
    (l) => l.id === activeDrawLayerIdState,
  );
  const activePainted = activeLayerEntryState?.painted ?? false;
  const activeVisible = activeLayerEntryState?.visible ?? true;

  // The panel-frame bbox is the single user-visible frame
  // (keim 2026-12-26): selection, filters, AI payloads and
  // saves are all based on it; the capacity canvas is only
  // allocation headroom. Without a panel mask the source
  // image rect is the bbox.
  function panelBBox() {
    const cur = drawCurrentRef.current;
    return panelMaskBBox(
      panelMask,
      drawNatural ?? { w: cur?.width ?? 0, h: cur?.height ?? 0 },
      panelOriginRef.current,
    );
  }
  function panelRect() {
    const cur = drawCurrentRef.current;
    return panelBBoxRect(
      panelMask,
      drawNatural ?? { w: cur?.width ?? 0, h: cur?.height ?? 0 },
      panelOriginRef.current,
    );
  }
  function clampToPanelBBox(pt: { x: number; y: number }) {
    const bb = panelBBox();
    return {
      x: Math.min(bb.maxX, Math.max(bb.minX, pt.x)),
      y: Math.min(bb.maxY, Math.max(bb.minY, pt.y)),
    };
  }

function onEnterDrawTool() {
    // The draw tool always starts with the pen (initial
    // state: tool = pen, mode = pen; keim 2026-12-28).
    setDrawPenTool("pen");
    switchDrawTool("pen");
  }

function onExitProcessTool(tool: ProcessTool | null) {
    if (tool === "crop") onExitCropTool();
    if (tool === "layer") {
      setBlendPopupOpen(false);
      setAlphaPopupOpen(false);
      setNewLayerPopupOpen(false);
      ensurePanelCapacity(panelMask, true);
      // Leaving the layer tool drops a bbox drag in flight
      // (an armed one rolls back to its snapshot).
      if (cropDragRef.current?.active) cancelCropDrag();
      cropDragRef.current = null;
    }
    if (tool === "filter" || tool === "inpaint") {
      // Leaving the filter / inpaint tool discards any
      // in-progress session (focus depth's depth map /
      // source / focal point, the tone/blur snapshot +
      // preview, and an unconfirmed inpaint result).
      closeFilterSession();
    }
  }

function onEnterProcessTool(tool: ProcessTool | null) {
    if (tool === "draw") onEnterDrawTool();
    else if (tool === "inpaint") startInpaint();
    else if (tool === "layer") ensurePanelCapacity(panelMask, true);
  }

function selectProcessTool(tool: ProcessTool) {
    const open = {
      draw: drawOpen,
      tone: toneOpen,
      filter: filterOpen,
      inpaint: inpaintOpen,
      layer: layerOpen,
      crop: cropOpen,
      download: downloadOpen,
    }[tool];
    const next: ProcessTool | null = !open
      ? tool
      : tool === "draw"
        ? null
        : "draw";
    const current: ProcessTool | null = drawOpen
      ? "draw"
      : toneOpen
        ? "tone"
        : filterOpen
          ? "filter"
          : inpaintOpen
            ? "inpaint"
            : layerOpen
            ? "layer"
            : cropOpen
              ? "crop"
              : downloadOpen
                ? "download"
                : null;
    if (current !== next) {
      onExitProcessTool(current);
      onEnterProcessTool(next);
    }
    setDrawOpen(next === "draw");
    setToneOpen(next === "tone");
    setFilterOpen(next === "filter");
    setInpaintOpen(next === "inpaint");
    setLayerOpen(next === "layer");
    setCropOpen(next === "crop");
    setDownloadOpen(next === "download");
    setColorPickerOpen(false);
    setBlendPopupOpen(false);
    setAlphaPopupOpen(false);
    setNewLayerPopupOpen(false);
  }

// New stamp / fill / effect layers always move to the
// layer-edit function (keim 2027-01-02); normal, text,
// balloon and image layers stay in the current function.
// selectProcessTool toggles, so only call it when the
// layer tool is closed.
function enterLayerToolForNewLayer() {
    if (!layerOpen) selectProcessTool("layer");
  }

const drawPenType =
    DRAW_PEN_TYPES.find((t) => t.id === drawPenTypeId) ??
    (DRAW_PEN_TYPES[0] as DrawPenType);

const drawEraserType =
    DRAW_ERASER_TYPES.find((t) => t.id === drawEraserTypeId) ??
    (DRAW_ERASER_TYPES[0] as DrawPenType);

function switchDrawTool(next: "pen" | "line" | "eraser") {
    if (next === drawTool) return;
    // The line mode shares the pen's settings (keim
    // 2026-12-07): type, color and brush size are the pen's,
    // so both map onto the "pen" settings slot; only the
    // eraser keeps its own.
    const slotOf = (t: "pen" | "line" | "eraser") =>
      t === "eraser" ? "eraser" : "pen";
    drawModeSettingsRef.current[slotOf(drawTool)] = { brush: drawBrush };
    setDrawBrush(drawModeSettingsRef.current[slotOf(next)].brush);
    if (next !== "eraser") setDrawPenTool(next);
    setDrawTool(next);
  }

// Balloon-layer draw tool toggle (keim 2026-12-28;
// テキスト tool deleted 2026-12-30): フキダシ = green-zone
// drag moves the balloon, inside drag moves the
// lettering, bbox-vertex drag resizes, tap edits text;
// しっぽ = drag from inside the balloon adds a tail.
// The layer move / scale / rotate operation is gone from
// balloon draw (keim 2026-12-28); the layer tool keeps it.
function toggleDrawBalloonTool() {
    setDrawBalloonTool(
      drawBalloonTool === "balloon" ? "tail" : "balloon",
    );
    renderDrawBBoxOverlay();
  }

// Selected balloon / text deletion (keim 2026-12-30):
// the draw panel's former mode cell is a delete button
// for the selected item (消しゴム mode deleted).
// Balloon primary deletion promotes the first extra;
// the last balloon leaves a balloon-none layer keeping
// its lettering. The single text (keim 2026-12-30)
// deletes to an empty text layer.
function deleteSelectedTextItem() {
    if (activeLayerLocked()) return;
    const sel = effectiveTextSelection();
    const spec = drawLayerDataRef.current.get(sel.layerId)?.text;
    if (!spec) return;
    if (sel.layerId !== drawActiveLayerRef.current)
      selectDrawLayer(sel.layerId);
    if (spec.variant === "text") {
      const next = textItemRemoved(spec, sel.index);
      updateActiveTextLayer({
        rect: next.rect, x: next.x, y: next.y,
        params: next.params,
      });
    } else if (spec.balloon) {
      const next = balloonLobeRemoved(spec, sel.index);
      updateActiveTextLayer({
        rect: next.rect, params: next.params,
        balloon: next.balloon,
        extraBalloons: next.extraBalloons ?? [],
      });
    } else {
      return;
    }
    setDrawBalloonLobeIndex(-1);
    setDrawTextSelection({ layerId: sel.layerId, index: -1 });
    setDrawTextEditOpen(false);
    renderDrawBBoxOverlay();
  }

// Effective selection: the stored one when its layer
// still holds a text spec, else the active layer's
// primary item (so entering draw shows one selected).
function effectiveTextSelection(): { layerId: number; index: number } {
    const sel = useProcessStore.getState().drawTextSelection;
    if (sel && drawLayerDataRef.current.get(sel.layerId)?.text)
      return sel;
    return { layerId: drawActiveLayerRef.current, index: -1 };
  }

// Topmost balloon / text item under a canvas point,
// across every visible balloon / text layer in the
// panel (keim 2026-12-30). Locked layers can be
// selected (their layer becomes current) but not
// edited, like layer selection itself.
function textItemHitAt(point: { x: number; y: number }) {
    const order = drawLayerOrderRef.current;
    for (let i = order.length - 1; i >= 0; i--) {
      const layerId = order[i]!;
      const data = drawLayerDataRef.current.get(layerId);
      const spec = data?.text;
      if (!spec || !data?.cutout || data.visible === false) continue;
      const bb = textBitmapBBox(spec);
      const m = data.cutout.affine;
      const det = m.a * m.d - m.b * m.c || 1;
      const dx = point.x - m.e;
      const dy = point.y - m.f;
      const specPt = {
        x: bb.minX + (m.d * dx - m.c * dy) / det,
        y: bb.minY + (-m.b * dx + m.a * dy) / det,
      };
      let index: number | null = null;
      if (spec.variant === "text") {
        index = textItemIndexAt(spec, specPt);
      } else if (spec.balloon) {
        index = lobeIndexAt(spec, specPt);
      } else {
        const tbb = textBlockBBox(spec, -1);
        if (specPt.x >= tbb.minX && specPt.x <= tbb.maxX &&
            specPt.y >= tbb.minY && specPt.y <= tbb.maxY)
          index = -1;
      }
      if (index != null) return { layerId, index };
    }
    return null;
  }

// Text long-press eyedropper (keim 2026-12-31): a
// 500ms press on a lettering (plain text or balloon
// text) copies its 文字色 (params.color) and 境界色
// (outline.color) to the layer that was current
// before the press — the press itself selects the
// source and makes it current, so the target is
// captured on pointer-down and re-selected when the
// eyedropper fires. The donut shows both colors
// (境界色 outer ring, 文字色 inner ring), like the
// normal eyedropper donut. Dragging while active
// re-samples the lettering under the finger; over
// no lettering the last colors stay. The copied
// colors also become the last-used settings for the
// target variant (judgment: a long press on the
// current text itself then still copies its colors
// to the next new text). A locked target shows the
// donut but takes no colors (judgment).
function textEyedropperColors(spec: DrawTextSpec) {
    return {
      color: spec.params.color,
      outlineColor:
        spec.outline?.color ??
        (spec.variant === "text"
          ? DEFAULT_TEXT_OUTLINE_EFFECT.color
          : DEFAULT_BALLOON_OUTLINE_EFFECT.color),
    };
  }
function clearTextEyedropper() {
    const st = textEyedropperRef.current;
    if (st?.timer != null) clearTimeout(st.timer);
    textEyedropperRef.current = null;
  }
function endTextEyedropper() {
    clearTextEyedropper();
    setEyedropperUi(null);
  }
function applyTextEyedropper(
    sourceLayerId: number,
    clientX: number,
    clientY: number,
  ) {
    const st = textEyedropperRef.current;
    if (!st) return;
    const source = drawLayerDataRef.current.get(sourceLayerId)?.text;
    if (!source) return;
    const colors = textEyedropperColors(source);
    st.sourceLayerId = sourceLayerId;
    st.color = colors.color;
    st.outlineColor = colors.outlineColor;
    if (drawActiveLayerRef.current !== st.targetLayerId)
      selectDrawLayer(st.targetLayerId);
    setDrawTextSelection({ layerId: st.targetLayerId, index: -1 });
    setDrawBalloonLobeIndex(-1);
    const targetData = drawLayerDataRef.current.get(st.targetLayerId);
    const target = targetData?.text;
    if (target && !targetData?.locked) {
      updateActiveTextLayer({
        params: { ...target.params, color: colors.color },
        outline: {
          ...(target.outline ??
            (target.variant === "text"
              ? DEFAULT_TEXT_OUTLINE_EFFECT
              : DEFAULT_BALLOON_OUTLINE_EFFECT)),
          color: colors.outlineColor,
        },
      });
      const after = drawLayerDataRef.current.get(
        st.targetLayerId,
      )?.text;
      if (after) {
        if (after.variant === "text") {
          recordLastTextSettings({
            fontFamily: after.params.fontFamily,
            fontSize: after.params.fontSize,
            color: after.params.color,
            outline: after.outline ?? { ...DEFAULT_TEXT_OUTLINE_EFFECT },
            letterSpacing: after.params.letterSpacing ?? 0,
            lineHeight: after.params.lineHeight,
          });
        } else {
          recordLastBalloonSettings({
            fontFamily: after.params.fontFamily,
            fontSize: after.params.fontSize,
            color: after.params.color,
            fill: after.balloon?.fill ?? "#ffffff",
            outline:
              after.outline ?? { ...DEFAULT_BALLOON_OUTLINE_EFFECT },
            letterSpacing: after.params.letterSpacing ?? 0,
            lineHeight: after.params.lineHeight,
          });
        }
      }
    }
    setEyedropperUi({
      x: clientX,
      y: clientY,
      color: colors.color,
      outlineColor: colors.outlineColor,
    });
    renderDrawBBoxOverlay();
  }
function activateTextEyedropper(clientX: number, clientY: number) {
    const st = textEyedropperRef.current;
    if (!st || st.active) return;
    st.active = true;
    st.timer = null;
    // The press becomes the eyedropper, never a drag
    // or a tap edit (like the normal eyedropper
    // abandoning its stroke).
    cropTapRef.current = null;
    textItemDragRef.current = null;
    balloonTextDragRef.current = null;
    applyTextEyedropper(st.sourceLayerId, clientX, clientY);
  }

function expandDrawBBox(
    points: { x: number; y: number }[],
    brush: number,
  ) {
    const r = (Number(brush) || 0) / 2;
    const cur = drawBBoxRef.current;
    let minX = cur?.minX ?? Infinity;
    let minY = cur?.minY ?? Infinity;
    let maxX = cur?.maxX ?? -Infinity;
    let maxY = cur?.maxY ?? -Infinity;
    for (const p of points) {
      if (p.x - r < minX) minX = p.x - r;
      if (p.y - r < minY) minY = p.y - r;
      if (p.x + r > maxX) maxX = p.x + r;
      if (p.y + r > maxY) maxY = p.y + r;
    }
    if (!Number.isFinite(minX)) return;
    drawBBoxRef.current = { minX, minY, maxX, maxY };
  }

function redrawOutlineBand(id: number, data: DrawLayerData) {
    const effect = data.outline;
    const entry = drawOutlineCacheRef.current.get(id);
    if (!effect || !entry?.sdf) {
      invalidateOutline(id);
      return;
    }
    const { canvas, x, y } = outlineCanvasFromBand(
      entry.sdf,
      entry.sdfW,
      entry.sdfH,
      entry.sdfX,
      entry.sdfY,
      effect,
    );
    entry.canvas = canvas;
    entry.x = x;
    entry.y = y;
  }

function updateOutlineEffect(patch: Partial<LayerOutlineEffect>) {
    const id = drawActiveLayerRef.current;
    const data = drawLayerDataRef.current.get(id);
    // Outline is normal-layer only (keim 2026-12-27).
    if (
      !data ||
      data.locked ||
      data.gradient ||
      data.effect ||
      data.stamp ||
      data.text ||
      data.image
    )
      return;
    const prev = data.outline;
    data.outline = {
      ...(prev ?? DEFAULT_OUTLINE_EFFECT),
      ...patch,
      enabled: patch.enabled ?? prev?.enabled ?? false,
      // Threshold / alpha fixed (keim 2026-12-25).
      opacity: 100,
      threshold: 128,
    };
    markProcessModified();
    if (
      patch.threshold !== undefined &&
      patch.threshold !== prev?.threshold
    ) {
      invalidateOutline(id);
    } else if (
      patch.width !== undefined ||
      patch.color !== undefined ||
      patch.position !== undefined
    ) {
      redrawOutlineBand(id, data);
    }
    drawThumbsRef.current.set(
      id,
      data.painted ? makeDrawThumb() : null,
    );
    syncDrawLayerUI();
    rebuildDrawComposites();
  }

function rasterizeActiveCutout() {
    const data = drawLayerDataRef.current.get(drawActiveLayerRef.current);
    if (!data?.cutout && !data?.gradient && !data?.effect && !data?.stamp) return;
    // Balloon / text outline is baked into the bitmap and
    // image / effect / fill have none: the rasterized normal
    // layer starts with no outline parameter. A normal
    // cutout keeps its outline (still parametric).
    if (data.text || data.image || data.gradient || data.effect || data.stamp)
      data.outline = null;
    data.cutout = null;
    data.affine = null;
    // A pixel edit on a text layer rasterizes it into an
    // ordinary image layer (the spec no longer describes
    // the pixels).
    data.text = null;
    data.effect = null;
    data.gradient = null;
    data.stamp = null;
    // Image layer pixel edit: flip / tiling are already
    // baked into the live canvas; it becomes a normal layer.
    data.image = null;
    data.bbox = drawBBoxRef.current;
    data.painted = drawHasPaint();
  }

function selectDrawLayer(id: number) {
    if (id === drawActiveLayerRef.current) return;
    if (drawDrawingRef.current) cancelDrawStrokeForPinch();
    stashActiveDrawLayer();
    drawActiveLayerRef.current = id;
    loadDrawLayerToCanvas(id);
    setDrawPainted(anyDrawLayerPainted());
    syncDrawLayerUI();
    rebuildDrawComposites();
  }

function addDrawLayer() {
    const order = drawLayerOrderRef.current;
    if (order.length >= DRAW_LAYER_MAX) return;
    if (drawDrawingRef.current) cancelDrawStrokeForPinch();
    stashActiveDrawLayer();
    const id = drawLayerSeqRef.current++;
    const ai = order.indexOf(drawActiveLayerRef.current);
    order.splice(ai + 1, 0, id);
    drawLayerDataRef.current.set(id, {
      name: "ノーマル",
      stored: null,
      cutout: null,
      bbox: null,
      painted: false,
      visible: true,
      blend: "source-over",
      alpha: 100,
      outline: null,
      contentVersion: 0,
    });
    drawThumbsRef.current.set(id, null);
    drawActiveLayerRef.current = id;
    markProcessModified();
    loadDrawLayerToCanvas(id);
    setDrawPainted(anyDrawLayerPainted());
    syncDrawLayerUI();
    rebuildDrawComposites();
  }

// Text layer (manga phase 3): balloon+text rendered to a
// transparent bitmap held as a cutout layer; the spec rides
// on the layer record and regenerates the bitmap on change.
// Placement (move/scale/rotate) is the cutout affine, same
// as image layers.
function installTextBitmap(id: number, spec0: DrawTextSpec, keepDelta = true) {
  const data = drawLayerDataRef.current.get(id);
  if (!data) return;
  // Plain text rect is the derived single text block
  // (keim 2026-12-29/30); normalize on every install so
  // the layer range always follows the text.
  const spec = normalizeTextSpec(spec0);
  const { canvas, bbox } = renderTextBitmap(spec);
  const old = data.cutout;
  const oldBBox = data.text ? textBitmapBBox(data.text) : null;
  // Text affine is rotation + translation only: no scale
  // rides on the affine — balloon size lives in
  // spec.rect, plain-text enlargement lives in the font
  // size itself (keim 2026-12-30).
  const theta = old ? Math.atan2(old.affine.b, old.affine.a) : 0;
  const cos = Math.cos(theta);
  const sin = Math.sin(theta);
  // Placement after a spec change (keim 2026-12-31): the
  // bitmap origin shift must pass through the rotation.
  // Keeping e - bbox.min as an unrotated delta made a
  // rotated layer drag in the pre-rotation direction:
  // the drag handlers inverse-rotate the pointer delta
  // into spec space, and the reinstall then translated
  // the bitmap by that spec delta in canvas space.
  // e1 = e0 + R * (bbox.min - oldBBox.min) keeps every
  // unchanged spec point at its canvas position, and a
  // spec-space move of od lands as R * od on canvas —
  // exactly the pointer delta.
  const shiftX = keepDelta && old && oldBBox ? bbox.minX - oldBBox.minX : 0;
  const shiftY = keepDelta && old && oldBBox ? bbox.minY - oldBBox.minY : 0;
  const originX =
    keepDelta && old
      ? old.affine.e + cos * shiftX - sin * shiftY
      : bbox.minX;
  const originY =
    keepDelta && old
      ? old.affine.f + sin * shiftX + cos * shiftY
      : bbox.minY;
  data.text = spec;
  data.gradient = null;
  data.effect = null;
  data.stamp = null;
  data.image = null;
  // Outline lives in the spec, baked into the bitmap
  // (keim 2026-12-27); the record outline is normal-only.
  data.outline = null;
  data.affine = null;
  data.stored = null;
  data.cutout = {
    image: canvas,
    x: 0,
    y: 0,
    affine: {
      a: cos,
      b: sin,
      c: -sin,
      d: cos,
      e: originX,
      f: originY,
    },
  };
  // Axis-aligned extent of the rotated bitmap quad.
  data.bbox = quadBBox(
    [
      { x: 0, y: 0 },
      { x: canvas.width, y: 0 },
      { x: canvas.width, y: canvas.height },
      { x: 0, y: canvas.height },
    ].map((p) => affineApply(data.cutout!.affine, p.x, p.y)) as LayerQuad,
  );
  data.painted = true;
  data.contentVersion++;
  invalidateOutline(id);
}

function addTextDrawLayer(variant: TextLayerVariant = "balloon") {
  const order = drawLayerOrderRef.current;
  if (order.length >= DRAW_LAYER_MAX) return;
  if (drawDrawingRef.current) cancelDrawStrokeForPinch();
  stashActiveDrawLayer();
  const id = drawLayerSeqRef.current++;
  const ai = order.indexOf(drawActiveLayerRef.current);
  order.splice(ai + 1, 0, id);
  const bb = drawNatural
    ? panelMaskBBox(panelMask, drawNatural, panelOriginRef.current)
    : null;
  const cx = bb ? (bb.minX + bb.maxX) / 2 : 400;
  const cy = bb ? (bb.minY + bb.maxY) / 2 : 400;
  // New lettering layers start from the last-used
  // settings shared app-wide (keim 2026-12-29); a new
  // balloon's text also starts lowered 10% of its height.
  const balloonRect = {
    minX: cx - 118,
    minY: cy - 178,
    maxX: cx + 118,
    maxY: cy + 178,
  };
  const initialBalloon = initialBalloonLettering(balloonRect, "セリフ");
  const initialText = initialTextLettering("テキスト");
  const spec: DrawTextSpec =
    variant === "text"
      ? {
          variant,
          // Plain text layer (keim 2026-12-25): horizontal,
          // no background, glyph border.
          params: initialText.params,
          // No rect (keim 2026-12-29): primary xy anchor;
          // rect is derived on install.
          x: cx - 180,
          y: cy,
          rect: { minX: cx - 180, minY: cy - 60, maxX: cx + 180, maxY: cy + 60 },
          balloon: null,
          outline: initialText.outline,
        }
      : {
          variant,
          // Balloon layer (keim 2026-12-25): vertical.
          params: initialBalloon.params,
          rect: balloonRect,
          balloon: {
            shape: "ellipse",
            // Per-shape remembered adjustment (keim
            // 2026-12-30), shared app-wide.
            ...balloonAdjustSettings("ellipse"),
            seed: newBalloonSeed(),
            tail: null,
            fill: initialBalloon.fill,
          },
          outline: initialBalloon.outline,
        };
  drawLayerDataRef.current.set(id, {
    name: variant === "text" ? "テキスト" : "吹き出し",
    stored: null,
    cutout: null,
    bbox: null,
    painted: false,
    visible: true,
    blend: "source-over",
    alpha: 100,
    contentVersion: 0,
    text: null,
  });
  installTextBitmap(id, spec, false);
  drawThumbsRef.current.set(id, null);
  drawActiveLayerRef.current = id;
  markProcessModified();
  loadDrawLayerToCanvas(id);
  drawThumbsRef.current.set(id, makeDrawThumb());
  setDrawPainted(anyDrawLayerPainted());
  syncDrawLayerUI();
  rebuildDrawComposites();
}

function updateActiveTextLayer(patch: Partial<DrawTextSpec>) {
  const id = drawActiveLayerRef.current;
  const data = drawLayerDataRef.current.get(id);
  if (!data?.text || data.locked) return;
  const prev = data.text;
  const spec: DrawTextSpec = { ...prev, ...patch };
  if (spec.variant === "text") spec.balloon = null;
  // Last-used lettering settings (keim 2026-12-29): when
  // a font / size / color / outline setting actually
  // changes, that whole setting set becomes the previous
  // value the next new balloon / text layer inherits,
  // shared app-wide. Text edits, offset drags, tails and
  // shape changes do not touch the stored settings, so
  // merely editing an old layer never overwrites them.
  const outlineChanged =
    JSON.stringify(prev.outline ?? null) !==
    JSON.stringify(spec.outline ?? null);
  if (spec.variant === "text") {
    if (
      prev.params.fontFamily !== spec.params.fontFamily ||
      prev.params.fontSize !== spec.params.fontSize ||
      prev.params.color !== spec.params.color ||
      (prev.params.letterSpacing ?? 0) !== (spec.params.letterSpacing ?? 0) ||
      prev.params.lineHeight !== spec.params.lineHeight ||
      outlineChanged
    ) {
      recordLastTextSettings({
        fontFamily: spec.params.fontFamily,
        fontSize: spec.params.fontSize,
        color: spec.params.color,
        outline: spec.outline ?? { ...DEFAULT_TEXT_OUTLINE_EFFECT },
        letterSpacing: spec.params.letterSpacing ?? 0,
        lineHeight: spec.params.lineHeight,
      });
    }
  } else {
    // Shared balloon properties (keim 2026-12-29): the
    // layer params / balloon fill are the only values.
    if (
      prev.params.fontFamily !== spec.params.fontFamily ||
      prev.params.fontSize !== spec.params.fontSize ||
      prev.params.color !== spec.params.color ||
      (prev.params.letterSpacing ?? 0) !== (spec.params.letterSpacing ?? 0) ||
      prev.params.lineHeight !== spec.params.lineHeight ||
      (prev.balloon?.fill ?? null) !== (spec.balloon?.fill ?? null) ||
      outlineChanged
    ) {
      recordLastBalloonSettings({
        fontFamily: spec.params.fontFamily,
        fontSize: spec.params.fontSize,
        color: spec.params.color,
        fill: spec.balloon?.fill ?? "#ffffff",
        outline: spec.outline ?? { ...DEFAULT_BALLOON_OUTLINE_EFFECT },
        letterSpacing: spec.params.letterSpacing ?? 0,
        lineHeight: spec.params.lineHeight,
      });
    }
  }
  installTextBitmap(id, spec);
  markProcessModified();
  loadDrawLayerToCanvas(id);
  drawThumbsRef.current.set(id, makeDrawThumb());
  syncDrawLayerUI();
  rebuildDrawComposites();
}

// Effect-lines layer (manga phase 5): canvas-managed
// (keim 2026-12-24) — parameters + placement affine on the
// record, lines stroked directly wherever composited, no
// retained bitmap and no outline parameter. A pixel edit
// rasterizes it (rasterizeActiveCutout clears effect).
function installEffectLayer(id: number, spec: DrawEffectSpec, keepDelta = true) {
  const data = drawLayerDataRef.current.get(id);
  if (!data) return;
  const bbox = spec.rect;
  const old = data.affine;
  // Parameter updates keep the placement affine whole
  // (scale / rotation included, keim 2026-12-26): only a
  // fresh layer starts at the identity placement.
  const affine =
    keepDelta && old
      ? old
      : { a: 1, b: 0, c: 0, d: 1, e: bbox.minX, f: bbox.minY };
  data.effect = spec;
  data.text = null;
  data.gradient = null;
  data.stamp = null;
  data.image = null;
  data.stored = null;
  data.cutout = null;
  data.affine = affine;
  data.bbox = quadBBox([
    affineApply(affine, 0, 0),
    affineApply(affine, bbox.maxX - bbox.minX, 0),
    affineApply(affine, bbox.maxX - bbox.minX, bbox.maxY - bbox.minY),
    affineApply(affine, 0, bbox.maxY - bbox.minY),
  ]);
  data.painted = true;
  data.contentVersion++;
  invalidateOutline(id);
}

function addEffectDrawLayer() {
  const order = drawLayerOrderRef.current;
  if (order.length >= DRAW_LAYER_MAX) return;
  if (drawDrawingRef.current) cancelDrawStrokeForPinch();
  stashActiveDrawLayer();
  const id = drawLayerSeqRef.current++;
  const ai = order.indexOf(drawActiveLayerRef.current);
  order.splice(ai + 1, 0, id);
  const bb = drawNatural
    ? panelMaskBBox(panelMask, drawNatural, panelOriginRef.current)
    : null;
  const rect = bb ?? { minX: 0, minY: 0, maxX: 800, maxY: 800 };
  const spec: DrawEffectSpec = { ...DEFAULT_EFFECT_SPEC, rect };
  drawLayerDataRef.current.set(id, {
    name: "効果線",
    stored: null,
    cutout: null,
    bbox: null,
    painted: false,
    visible: true,
    blend: "source-over",
    alpha: 100,
    contentVersion: 0,
    text: null,
    effect: null,
  });
  installEffectLayer(id, spec, false);
  drawThumbsRef.current.set(id, null);
  drawActiveLayerRef.current = id;
  markProcessModified();
  loadDrawLayerToCanvas(id);
  drawThumbsRef.current.set(id, makeDrawThumb());
  setDrawPainted(anyDrawLayerPainted());
  syncDrawLayerUI();
  rebuildDrawComposites();
  enterLayerToolForNewLayer();
}

function updateActiveEffectLayer(patch: Partial<DrawEffectSpec>) {
  const id = drawActiveLayerRef.current;
  const data = drawLayerDataRef.current.get(id);
  if (!data?.effect || data.locked) return;
  installEffectLayer(id, { ...data.effect, ...patch });
  markProcessModified();
  loadDrawLayerToCanvas(id);
  drawThumbsRef.current.set(id, makeDrawThumb());
  syncDrawLayerUI();
  rebuildDrawComposites();
}

// Fill layer (keim 2026-12-24, renamed 2026-12-25):
// canvas-managed like the effect layer — parameters +
// placement affine, direct fill, no retained bitmap and no
// outline parameter. A pixel edit rasterizes it
// (rasterizeActiveCutout clears gradient). Generated at
// the image bounding box size, start color -> end color.
function installGradientLayer(id: number, spec: DrawGradientSpec, keepDelta = true) {
  const data = drawLayerDataRef.current.get(id);
  if (!data) return;
  const bbox = spec.rect;
  const old = data.affine;
  // Same placement preservation as the effect layer
  // (keim 2026-12-26).
  const affine =
    keepDelta && old
      ? old
      : { a: 1, b: 0, c: 0, d: 1, e: bbox.minX, f: bbox.minY };
  data.gradient = spec;
  data.text = null;
  data.effect = null;
  data.stamp = null;
  data.image = null;
  data.stored = null;
  data.cutout = null;
  data.affine = affine;
  data.bbox = quadBBox([
    affineApply(affine, 0, 0),
    affineApply(affine, bbox.maxX - bbox.minX, 0),
    affineApply(affine, bbox.maxX - bbox.minX, bbox.maxY - bbox.minY),
    affineApply(affine, 0, bbox.maxY - bbox.minY),
  ]);
  data.painted = true;
  data.contentVersion++;
  invalidateOutline(id);
}

function addGradientDrawLayer() {
  const order = drawLayerOrderRef.current;
  if (order.length >= DRAW_LAYER_MAX) return;
  if (drawDrawingRef.current) cancelDrawStrokeForPinch();
  stashActiveDrawLayer();
  const id = drawLayerSeqRef.current++;
  const ai = order.indexOf(drawActiveLayerRef.current);
  order.splice(ai + 1, 0, id);
  const bb = drawNatural
    ? panelMaskBBox(panelMask, drawNatural, panelOriginRef.current)
    : null;
  const rect = bb ?? { minX: 0, minY: 0, maxX: 800, maxY: 800 };
  // Default: current draw color as start fading to white
  // as end, horizontal type (judgment).
  const spec: DrawGradientSpec = {
    rect,
    leftColor: drawColor,
    rightColor: "#ffffff",
    fillType: "horizontal",
  };
  drawLayerDataRef.current.set(id, {
    name: "塗り",
    stored: null,
    cutout: null,
    bbox: null,
    painted: false,
    visible: true,
    blend: "source-over",
    alpha: 100,
    contentVersion: 0,
    text: null,
    effect: null,
    gradient: null,
  });
  installGradientLayer(id, spec, false);
  drawThumbsRef.current.set(id, null);
  drawActiveLayerRef.current = id;
  markProcessModified();
  loadDrawLayerToCanvas(id);
  drawThumbsRef.current.set(id, makeDrawThumb());
  setDrawPainted(anyDrawLayerPainted());
  syncDrawLayerUI();
  rebuildDrawComposites();
  enterLayerToolForNewLayer();
}

// Image layer (keim 2026-12-25, own kind 2026-12-26): a
// candidate image (or a local file) loaded as a new image
// layer (IMG), cover-fitted
// to the panel frame bbox like manga image placement. A
// candidate keeps its server reference as archive
// provenance, so manga write-back / archive keep the
// server copy while the bitmap is untouched.
async function addImageDrawLayer(
  source:
    | { candidate: ImageCandidate }
    | { file: File },
) {
  const order = drawLayerOrderRef.current;
  if (order.length >= DRAW_LAYER_MAX) return;
  // File placement goes through the upload list first
  // (keim 2027-01-02): register the file as an upload
  // record, then place it as that candidate. A failed
  // upload places nothing and reports why.
  let candidate = "candidate" in source ? source.candidate : null;
  if (!candidate) {
    try {
      const upload = await uploadFileToLibrary(
        (source as { file: File }).file,
      );
      void queryClient.invalidateQueries({ queryKey: ["uploadImages"] });
      candidate = {
        ref: { kind: "upload", id: upload.id },
        imageUrl: upload.imageUrl ?? upload.displayUrl,
        thumbUrl: upload.thumbUrl ?? upload.displayUrl,
        name: upload.fileName ?? "画像",
        width: upload.width,
        height: upload.height,
      };
    } catch (e) {
      showCropNotice(
        e instanceof Error ? e.message : "アップロードできませんでした。",
      );
      return;
    }
  }
  const url = candidate.imageUrl;
  if (!url) return;
  const img = new Image();
  img.src = url;
  try {
    await img.decode();
  } catch {
    return;
  }
  if (order.length >= DRAW_LAYER_MAX) return;
  const w = img.naturalWidth || candidate?.width || 768;
  const h = img.naturalHeight || candidate?.height || 768;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  canvas.getContext("2d")?.drawImage(img, 0, 0);
  if (drawDrawingRef.current) cancelDrawStrokeForPinch();
  stashActiveDrawLayer();
  const id = drawLayerSeqRef.current++;
  const ai = order.indexOf(drawActiveLayerRef.current);
  order.splice(ai + 1, 0, id);
  const bb = drawNatural
    ? panelMaskBBox(panelMask, drawNatural, panelOriginRef.current)
    : null;
  const rect = bb ?? { minX: 0, minY: 0, maxX: w, maxY: h };
  const affine = coverAffine(w, h, rect);
  drawLayerDataRef.current.set(id, {
    name: "画像",
    stored: null,
    cutout: { image: canvas, x: 0, y: 0, affine },
    bbox: {
      minX: affine.e,
      minY: affine.f,
      maxX: affine.e + w * affine.a,
      maxY: affine.f + h * affine.d,
    },
    painted: true,
    visible: true,
    blend: "source-over",
    alpha: 100,
    contentVersion: 1,
    image: JSON.parse(JSON.stringify(DEFAULT_IMAGE_SPEC)) as DrawImageSpec,
    archiveSourceRef: candidate ? candidate.ref : null,
    archiveSourceCanvas: candidate ? canvas : null,
    archiveSourceUrl: candidate ? candidate.imageUrl : null,
  });
  drawThumbsRef.current.set(id, null);
  drawActiveLayerRef.current = id;
  markProcessModified();
  loadDrawLayerToCanvas(id);
  drawThumbsRef.current.set(id, makeDrawThumb());
  setDrawPainted(anyDrawLayerPainted());
  syncDrawLayerUI();
  rebuildDrawComposites();
}

function updateActiveGradientLayer(patch: Partial<DrawGradientSpec>) {
  const id = drawActiveLayerRef.current;
  const data = drawLayerDataRef.current.get(id);
  if (!data?.gradient || data.locked) return;
  installGradientLayer(id, { ...data.gradient, ...patch });
  markProcessModified();
  loadDrawLayerToCanvas(id);
  drawThumbsRef.current.set(id, makeDrawThumb());
  syncDrawLayerUI();
  rebuildDrawComposites();
}


// Stamp layer (keim 2026-12-28): canvas-managed like
// effect / fill. The spec holds the pattern reference,
// colors, paste size, outline width and one affine matrix
// per paste (pattern pixels -> spec coordinates); the
// record affine maps rect-local to canvas coordinates.
// Pasting happens with the draw tool while the stamp layer
// is active (tap = one, drag = spaced repeats; the eraser
// deletes pastes it touches). In the layer tool a tap on a
// paste selects it and the frame handles transform that
// one matrix; elsewhere the whole layer transforms.
function installStampLayer(id: number, spec: DrawStampSpec, keepDelta = true) {
  const data = drawLayerDataRef.current.get(id);
  if (!data) return;
  const old = data.affine;
  const affine =
    keepDelta && old
      ? old
      : { a: 1, b: 0, c: 0, d: 1, e: spec.rect.minX, f: spec.rect.minY };
  data.stamp = spec;
  data.text = null;
  data.effect = null;
  data.gradient = null;
  data.image = null;
  data.stored = null;
  data.cutout = null;
  data.affine = affine;
  data.bbox = stampLayerBBox(spec, affine) ?? {
    minX: spec.rect.minX, minY: spec.rect.minY,
    maxX: spec.rect.maxX, maxY: spec.rect.maxY,
  };
  data.painted = spec.placements.length > 0;
  data.contentVersion++;
  invalidateOutline(id);
}

// Recompute spec.rect from the placements, adjusting the
// layer affine so existing pastes do not move on canvas
// (paint invariant: affine * (p - rect.min) is fixed).
function syncStampRect(id: number) {
  const data = drawLayerDataRef.current.get(id);
  if (!data?.stamp) return;
  const spec = data.stamp;
  const bb = stampPlacementsBBox(spec);
  if (!bb) return;
  const oldRect = spec.rect;
  if (
    bb.minX === oldRect.minX && bb.minY === oldRect.minY &&
    bb.maxX === oldRect.maxX && bb.maxY === oldRect.maxY
  ) return;
  const a = data.affine;
  if (a) {
    const dx = bb.minX - oldRect.minX;
    const dy = bb.minY - oldRect.minY;
    data.affine = {
      ...a,
      e: a.e + a.a * dx + a.c * dy,
      f: a.f + a.b * dx + a.d * dy,
    };
  }
  spec.rect = bb;
  data.bbox = stampLayerBBox(spec, data.affine) ?? bb;
}

// New stamp layer (keim 2027-01-01): zero stamps are
// selected at creation — the usable set starts empty and
// the draw type is ランダム; the user checks stamps in
// the pattern list before pasting. Every other stamp
// setting starts from the last-used values shared
// app-wide (keim 2027-01-02).
async function addStampDrawLayer() {
  const order = drawLayerOrderRef.current;
  if (order.length >= DRAW_LAYER_MAX) return;
  if (drawDrawingRef.current) cancelDrawStrokeForPinch();
  stashActiveDrawLayer();
  const id = drawLayerSeqRef.current++;
  const ai = order.indexOf(drawActiveLayerRef.current);
  order.splice(ai + 1, 0, id);
  const bb = drawNatural
    ? panelMaskBBox(panelMask, drawNatural, panelOriginRef.current)
    : null;
  const rect = bb ?? { minX: 0, minY: 0, maxX: 800, maxY: 800 };
  const last = lastStampSettings(drawColor);
  const spec: DrawStampSpec = {
    patterns: [],
    activePatternId: STAMP_RANDOM,
    color: last.color,
    outlineColor: last.outlineColor,
    size: last.size,
    outlineWidth: last.outlineWidth,
    rect,
    placements: [],
  };
  drawLayerDataRef.current.set(id, {
    name: "スタンプ",
    stored: null,
    cutout: null,
    bbox: null,
    painted: false,
    visible: true,
    blend: "source-over",
    alpha: 100,
    contentVersion: 0,
    text: null,
    effect: null,
    gradient: null,
    stamp: null,
  });
  installStampLayer(id, spec, false);
  drawThumbsRef.current.set(id, null);
  drawActiveLayerRef.current = id;
  stampSelectedPlacementRef.current = null;
  markProcessModified();
  loadDrawLayerToCanvas(id);
  setDrawPainted(anyDrawLayerPainted());
  syncDrawLayerUI();
  rebuildDrawComposites();
  enterLayerToolForNewLayer();
}

function updateActiveStampLayer(patch: Partial<DrawStampSpec>) {
  const id = drawActiveLayerRef.current;
  const data = drawLayerDataRef.current.get(id);
  if (!data?.stamp || data.locked) return;
  const prev = data.stamp;
  const spec: DrawStampSpec = { ...prev, ...patch };
  // Shared stamp settings (keim 2027-01-02): a color /
  // outline color / size / outline width change records
  // the whole set as the previous values for the next
  // new stamp layer. Pattern checks and type selection
  // (the stamp kind) never record.
  if (
    prev.color !== spec.color ||
    prev.outlineColor !== spec.outlineColor ||
    prev.size !== spec.size ||
    prev.outlineWidth !== spec.outlineWidth
  ) {
    recordLastStampSettings({
      color: spec.color,
      outlineColor: spec.outlineColor,
      size: spec.size,
      outlineWidth: spec.outlineWidth,
    });
  }
  // A size change also rescales the individually selected
  // paste about its center (keim 2026-12-28 judgment);
  // other pastes keep their matrices.
  const sel = stampSelectedPlacementRef.current;
  if (
    patch.size !== undefined &&
    sel?.layerId === id &&
    spec.placements[sel.index]
  ) {
    const pl = spec.placements[sel.index]!;
    const pat = stampPatternOf(spec, pl.patternId) ?? spec.patterns[0];
    const pw = pat?.width ?? 256;
    const ph = pat?.height ?? 256;
    const m = pl.matrix;
    // Compare in canvas px: the panel size is the selected
    // stamp's canvas width (keim 2027-01-02), which differs
    // from the spec-space width on a scaled layer.
    const curW =
      stampPlacementCanvasWidth(spec, sel.index, data.affine ?? null) ??
      Math.hypot(m.a, m.b) * pw;
    if (curW > 0) {
      const f = patch.size / curW;
      const center = affineApply(m, pw / 2, ph / 2);
      const scaled: AffineMatrix = {
        a: m.a * f, b: m.b * f, c: m.c * f, d: m.d * f,
        e: center.x - (m.a * f * pw / 2 + m.c * f * ph / 2),
        f: center.y - (m.b * f * pw / 2 + m.d * f * ph / 2),
      };
      spec.placements = spec.placements.map((p, i) =>
        i === sel.index ? { ...p, matrix: scaled } : p,
      );
    }
  }
  installStampLayer(id, spec);
  syncStampRect(id);
  markProcessModified();
  loadDrawLayerToCanvas(id);
  drawThumbsRef.current.set(id, makeDrawThumb());
  syncDrawLayerUI();
  rebuildDrawComposites();
}

// Layer-edit stamp list (keim 2026-12-28): the top-left
// checkbox toggles whether a stamp is usable by this
// layer. Checking adds the pattern to the layer's set
// (archived copies keep their file); unchecking only
// disables it — existing pastes keep their shape, and the
// entry stays so archive save still copies it.
async function toggleStampPattern(pattern: StampPatternView) {
  await ensureStampPatternImage(pattern.id, pattern.imageUrl);
  const id = drawActiveLayerRef.current;
  const data = drawLayerDataRef.current.get(id);
  if (!data?.stamp || data.locked) return;
  const spec = data.stamp;
  const match = (pat: DrawStampSpec["patterns"][number]) =>
    pattern.patternFile
      ? pat.file === pattern.patternFile
      : !pat.file && pat.id === pattern.id;
  const existing = spec.patterns.find(match);
  let patterns: DrawStampSpec["patterns"];
  if (existing) {
    patterns = spec.patterns.map((pat) =>
      match(pat) ? { ...pat, enabled: pat.enabled === false } : pat,
    );
  } else {
    patterns = [...spec.patterns, {
      id: pattern.id,
      file: pattern.patternFile ?? null,
      url: pattern.imageUrl,
      width: pattern.width,
      height: pattern.height,
    }];
  }
  const usable = usableStampPatterns({ patterns });
  let activePatternId = spec.activePatternId;
  if (
    activePatternId !== STAMP_RANDOM &&
    !usable.some((pat) => pat.id === activePatternId)
  ) {
    activePatternId = usable[0]?.id ?? STAMP_RANDOM;
  }
  updateActiveStampLayer({ patterns, activePatternId });
}

// Draw-type selection (keim 2026-12-28): one of the
// layer's usable stamps, or "random" at the head of the
// type list. New pastes adopt the selected stamp (a
// random usable one when random is selected).
function selectStampType(patternId: string) {
  updateActiveStampLayer({ activePatternId: patternId });
}

// Paste one stamp centered at a canvas point. The matrix
// is built in canvas space (paste width = spec.size, no
// rotation) and converted into spec coordinates through
// the inverse layer placement, so pasting onto a moved /
// scaled / rotated stamp layer still lands upright at the
// tapped size.
function pasteStampAt(point: { x: number; y: number }) {
  const id = drawActiveLayerRef.current;
  const data = drawLayerDataRef.current.get(id);
  if (!data?.stamp || data.locked) return;
  const spec = data.stamp;
  const usable = usableStampPatterns(spec);
  if (usable.length === 0) return;
  const pat = spec.activePatternId === STAMP_RANDOM
    ? usable[Math.floor(Math.random() * usable.length)]!
    : usable.find((p) => p.id === spec.activePatternId) ?? usable[0]!;
  const s = spec.size / Math.max(1, pat.width);
  const canvasM: AffineMatrix = {
    a: s, b: 0, c: 0, d: s,
    e: point.x - (spec.size / 2),
    f: point.y - (pat.height * s) / 2,
  };
  const affine = data.affine ?? {
    a: 1, b: 0, c: 0, d: 1, e: spec.rect.minX, f: spec.rect.minY,
  };
  const inv = affineInvert(affine);
  if (!inv) return;
  const specM = affineCompose(
    { a: 1, b: 0, c: 0, d: 1, e: spec.rect.minX, f: spec.rect.minY },
    affineCompose(inv, canvasM),
  );
  spec.placements = [...spec.placements, { patternId: pat.id, matrix: specM }];
  stampSelectedPlacementRef.current = {
    layerId: id, index: spec.placements.length - 1,
  };
  data.painted = true;
  data.contentVersion++;
  syncStampRect(id);
  markProcessModified();
  loadDrawLayerToCanvas(id);
  drawBBoxRef.current = data.bbox;
  renderDrawBBoxOverlay();
  // The pasted stamp is the selection: panel size follows.
  syncDrawLayerUI();
}

// Eraser on a stamp layer deletes the pastes it touches
// (point inside the paste's pattern rect).
function eraseStampsAt(point: { x: number; y: number }) {
  const id = drawActiveLayerRef.current;
  const data = drawLayerDataRef.current.get(id);
  if (!data?.stamp || data.locked) return;
  const spec = data.stamp;
  const affine = data.affine ?? {
    a: 1, b: 0, c: 0, d: 1, e: spec.rect.minX, f: spec.rect.minY,
  };
  const inv = affineInvert(affine);
  if (!inv) return;
  const local = affineApply(inv, point.x, point.y);
  const specPoint = {
    x: local.x + spec.rect.minX,
    y: local.y + spec.rect.minY,
  };
  const kept = spec.placements.filter((pl) => {
    const pat = stampPatternOf(spec, pl.patternId) ?? spec.patterns[0];
    const minv = affineInvert(pl.matrix);
    if (!minv) return true;
    const p = affineApply(minv, specPoint.x, specPoint.y);
    return !(
      p.x >= 0 && p.y >= 0 &&
      p.x <= (pat?.width ?? 256) && p.y <= (pat?.height ?? 256)
    );
  });
  if (kept.length === spec.placements.length) return;
  spec.placements = kept;
  stampSelectedPlacementRef.current = null;
  data.painted = kept.length > 0;
  data.contentVersion++;
  syncStampRect(id);
  markProcessModified();
  loadDrawLayerToCanvas(id);
  drawBBoxRef.current = data.bbox;
  renderDrawBBoxOverlay();
  syncDrawLayerUI();
}

// Topmost paste index at a canvas point, or -1.
function stampPlacementAt(
  data: DrawLayerData,
  point: { x: number; y: number },
): number {
  const spec = data.stamp;
  if (!spec) return -1;
  const affine = data.affine ?? {
    a: 1, b: 0, c: 0, d: 1, e: spec.rect.minX, f: spec.rect.minY,
  };
  const inv = affineInvert(affine);
  if (!inv) return -1;
  const local = affineApply(inv, point.x, point.y);
  const specPoint = {
    x: local.x + spec.rect.minX,
    y: local.y + spec.rect.minY,
  };
  for (let i = spec.placements.length - 1; i >= 0; i--) {
    const pl = spec.placements[i]!;
    const pat = stampPatternOf(spec, pl.patternId) ?? spec.patterns[0];
    const minv = affineInvert(pl.matrix);
    if (!minv) continue;
    const p = affineApply(minv, specPoint.x, specPoint.y);
    if (
      p.x >= 0 && p.y >= 0 &&
      p.x <= (pat?.width ?? 256) && p.y <= (pat?.height ?? 256)
    )
      return i;
  }
  return -1;
}

// A placement's frame quad in canvas coordinates.
function stampPlacementQuad(
  data: DrawLayerData,
  index: number,
): LayerQuad | null {
  const spec = data.stamp;
  const pl = spec?.placements[index];
  if (!spec || !pl) return null;
  const m = pl.matrix;
  const pat = stampPatternOf(spec, pl.patternId) ?? spec.patterns[0];
  const pw = pat?.width ?? 256;
  const ph = pat?.height ?? 256;
  const affine = data.affine ?? {
    a: 1, b: 0, c: 0, d: 1, e: spec.rect.minX, f: spec.rect.minY,
  };
  const toCanvas = (x: number, y: number) => {
    const p = affineApply(m, x, y);
    return affineApply(affine, p.x - spec.rect.minX, p.y - spec.rect.minY);
  };
  return [
    toCanvas(0, 0),
    toCanvas(pw, 0),
    toCanvas(pw, ph),
    toCanvas(0, ph),
  ];
}

// Image-layer flip / tiling update (keim 2026-12-26,
// tiling 2026-12-27): parameters only; the bitmap and its
// server reference are untouched. The live canvas,
// thumbnail and composites repaint through
// drawInactiveLayerData. While tiling is on, the tracked
// bbox is the whole panel-frame bbox (the tiled surface is
// clipped to it), so hit testing, thumbnails and pixel-edit
// materialization cover the full tiled area.
function updateActiveImageLayer(patch: Partial<DrawImageSpec>) {
  const id = drawActiveLayerRef.current;
  const data = drawLayerDataRef.current.get(id);
  if (!data?.image || data.locked) return;
  data.image = { ...data.image, ...patch };
  if (patch.tile !== undefined && drawNatural) {
    data.bbox = patch.tile
      ? panelMaskBBox(panelMask, drawNatural, panelOriginRef.current)
      : data.cutout
        ? quadBBox(cutoutFrameQuad(data.cutout))
        : data.bbox;
  }
  data.contentVersion++;
  invalidateOutline(id);
  markProcessModified();
  loadDrawLayerToCanvas(id);
  drawThumbsRef.current.set(id, makeDrawThumb());
  syncDrawLayerUI();
  rebuildDrawComposites();
}

function reorderDrawLayerTo(id: number, toIdx: number) {
    if (drawLayerDataRef.current.get(id)?.locked) return;
    const order = drawLayerOrderRef.current;
    const from = order.indexOf(id);
    if (from < 0) return;
    const clamped = Math.max(0, Math.min(order.length - 1, toIdx));
    if (from === clamped) return;
    order.splice(from, 1);
    order.splice(clamped, 0, id);
    syncDrawLayerUI();
    rebuildDrawComposites();
  }

function layerDragOrderIndex(
    surface: "panel" | "rail",
    clientY: number,
  ): number {
    const attr = surface === "panel" ? "data-layer-row" : "data-layer-rail-thumb";
    const els = document.querySelectorAll(`[${attr}]`);
    let disp = 0;
    els.forEach((el) => {
      if (Number(el.getAttribute(attr)) === layerDragRef.current?.id) return;
      const r = el.getBoundingClientRect();
      if (clientY > r.top + r.height / 2) disp++;
    });
    // disp is the drop slot in display order (0 = top) among
    // the other layers; display slot p maps to order index
    // count-1-p.
    return drawLayerOrderRef.current.length - 1 - disp;
  }

function onLayerDragPointerDown(
    e: ReactPointerEvent<HTMLElement>,
    id: number,
    surface: "panel" | "rail",
  ) {
    // Presses on a row's alpha slider keep their own drags;
    // presses anywhere else on the row (the visibility
    // buttons included) may arm a reorder drag — a drag
    // that armed swallows the click that follows it (the
    // buttons check layerDragSwallowRef themselves).
    if (surface === "panel" && (e.target as HTMLElement).closest("input")) return;
    const cand = {
      id,
      pointerId: e.pointerId,
      surface,
      startY: e.clientY,
      armed: false,
      el: e.currentTarget,
      timer: undefined as number | undefined,
    };
    layerDragRef.current = cand;
    cand.timer = window.setTimeout(() => {
      if (layerDragRef.current !== cand) return;
      if (surface === "rail") {
        // Long-press on a rail thumbnail selects that
        // layer and moves to the layer tool (keim
        // 2026-12-30; replaces the lock toggle). The
        // following click is swallowed so it does not
        // re-select / toggle anything. selectProcessTool
        // toggles, so only call it when layer is closed.
        layerDragRef.current = null;
        layerDragSwallowRef.current = true;
        selectDrawLayer(id);
        if (!layerOpen) selectProcessTool("layer");
      } else {
        cand.armed = true;
        setLayerDragId(id);
        try {
          cand.el.setPointerCapture(cand.pointerId);
        } catch {
          // Capture is best-effort; moves still target the row.
        }
      }
    }, surface === "rail" ? 500 : 450);
  }

function onLayerDragPointerMove(e: ReactPointerEvent<HTMLElement>) {
    const cand = layerDragRef.current;
    if (!cand || cand.pointerId !== e.pointerId) return;
    if (!cand.armed) {
      if (
        cand.surface === "rail" &&
        Math.abs(e.clientY - cand.startY) > 10
      ) {
        window.clearTimeout(cand.timer);
        cand.armed = true;
        setLayerDragId(cand.id);
        try {
          (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
        } catch {
          // Best-effort, as above.
        }
      } else {
        return;
      }
    }
    e.preventDefault();
    reorderDrawLayerTo(
      cand.id,
      layerDragOrderIndex(cand.surface, e.clientY),
    );
  }

function onLayerDragPointerEnd(e: ReactPointerEvent<HTMLElement>) {
    const cand = layerDragRef.current;
    if (!cand || cand.pointerId !== e.pointerId) return;
    window.clearTimeout(cand.timer);
    if (cand.armed) layerDragSwallowRef.current = true;
    layerDragRef.current = null;
    setLayerDragId(null);
  }

function deleteDrawLayer(id: number) {
    if (drawLayerDataRef.current.get(id)?.locked) return;
    const order = drawLayerOrderRef.current;
    if (order.length <= 1) return;
    const i = order.indexOf(id);
    if (i < 0) return;
    const wasActive = id === drawActiveLayerRef.current;
    if (wasActive && drawDrawingRef.current) cancelDrawStrokeForPinch();
    markProcessModified();
    order.splice(i, 1);
    drawLayerDataRef.current.delete(id);
    drawThumbsRef.current.delete(id);
    invalidateOutline(id);
    if (wasActive) {
      // Prefer the layer below; fall back to the one above.
      const next =
        order[i - 1] ?? order[i] ?? (order[order.length - 1] as number);
      drawActiveLayerRef.current = next;
      loadDrawLayerToCanvas(next);
    }
    setDrawPainted(anyDrawLayerPainted());
    syncDrawLayerUI();
    rebuildDrawComposites();
  }

function toggleDrawLayerVisible(id: number) {
    const data = drawLayerDataRef.current.get(id);
    if (!data) return;
    markProcessModified();
    data.visible = !data.visible;
    syncDrawLayerUI();
    rebuildDrawComposites();
  }

// Layer lock (keim 2026-12-25): a locked layer forbids
// editing (draw / transform / params / blend / alpha /
// outline / delete / merge). Selection, visibility toggle,
// duplication (the copy starts unlocked) and unlocking
// itself stay allowed.
function activeLayerLocked(): boolean {
  return drawLayerDataRef.current.get(drawActiveLayerRef.current)?.locked ?? false;
}
function toggleDrawLayerLocked(id: number) {
  const data = drawLayerDataRef.current.get(id);
  if (!data) return;
  markProcessModified();
  data.locked = !data.locked;
  syncDrawLayerUI();
}

function setDrawLayerBlend(id: number, blend: string) {
    const data = drawLayerDataRef.current.get(id);
    if (!data || data.locked) return;
    data.blend = blend;
    markProcessModified();
    syncDrawLayerUI();
    rebuildDrawComposites();
  }

function setDrawLayerAlpha(id: number, alpha: number) {
    const data = drawLayerDataRef.current.get(id);
    if (!data || data.locked) return;
    data.alpha = Math.max(0, Math.min(100, Math.round(alpha) || 0));
    markProcessModified();
    syncDrawLayerUI();
    rebuildDrawComposites();
  }

function duplicateDrawLayer() {
    const order = drawLayerOrderRef.current;
    if (order.length >= DRAW_LAYER_MAX) return;
    if (drawDrawingRef.current) cancelDrawStrokeForPinch();
    markProcessModified();
    stashActiveDrawLayer();
    const srcId = drawActiveLayerRef.current;
    const src = drawLayerDataRef.current.get(srcId);
    if (!src) return;
    let storedCopy: DrawStoredImage | null = null;
    if (src.stored) {
      const c = document.createElement("canvas");
      c.width = src.stored.w;
      c.height = src.stored.h;
      const cctx = c.getContext("2d");
      if (!cctx) return;
      cctx.drawImage(src.stored.image, 0, 0);
      storedCopy = { ...src.stored, image: c };
    }
    // A cutout copy stays a cutout: the bitmap is never mutated
    // while parametric, so sharing it is safe; the affine is
    // copied so the two layers transform independently.
    const cutoutCopy: DrawCutout | null = src.cutout
      ? {
          image: src.cutout.image,
          x: src.cutout.x,
          y: src.cutout.y,
          affine: { ...src.cutout.affine },
        }
      : null;
    const id = drawLayerSeqRef.current++;
    drawLayerDataRef.current.set(id, {
      // The copy is a new manga layer: no inherited id.
      mangaId: null,
      name: src.name,
      stored: storedCopy,
      cutout: cutoutCopy,
      bbox: src.bbox ? { ...src.bbox } : null,
      painted: src.painted,
      visible: src.visible,
      locked: false,
      blend: src.blend,
      alpha: src.alpha,
      outline: src.outline ? { ...src.outline } : null,
      contentVersion: src.contentVersion,
      text: src.text ? (JSON.parse(JSON.stringify(src.text)) as DrawTextSpec) : null,
      effect: src.effect ? (JSON.parse(JSON.stringify(src.effect)) as DrawEffectSpec) : null,
      gradient: src.gradient ? (JSON.parse(JSON.stringify(src.gradient)) as DrawGradientSpec) : null,
      stamp: src.stamp ? (JSON.parse(JSON.stringify(src.stamp)) as DrawStampSpec) : null,
      image: src.image ? (JSON.parse(JSON.stringify(src.image)) as DrawImageSpec) : null,
      affine: src.affine ? { ...src.affine } : null,
      mangaPlaced: src.mangaPlaced ?? false,
    });
    const srcOutlineEntry = drawOutlineCacheRef.current.get(srcId);
    if (srcOutlineEntry) {
      drawOutlineCacheRef.current.set(id, { ...srcOutlineEntry });
    }
    drawThumbsRef.current.set(id, drawThumbsRef.current.get(srcId) ?? null);
    const ai = order.indexOf(srcId);
    order.splice(ai + 1, 0, id);
    drawActiveLayerRef.current = id;
    loadDrawLayerToCanvas(id);
    setDrawPainted(anyDrawLayerPainted());
    syncDrawLayerUI();
    rebuildDrawComposites();
  }

function mergeDrawLayerDown() {
    const order = drawLayerOrderRef.current;
    const ai = order.indexOf(drawActiveLayerRef.current);
    if (ai <= 0) return;
    const canvas = drawCurrentRef.current;
    if (!canvas) return;
    if (drawDrawingRef.current) cancelDrawStrokeForPinch();
    const activeId = order[ai] as number;
    const belowId = order[ai - 1] as number;
    const below = drawLayerDataRef.current.get(belowId);
    const activeData = drawLayerDataRef.current.get(activeId);
    if (!below || !activeData || below.locked || activeData.locked) return;
    const activePainted = drawHasPaint();
    const tmp = document.createElement("canvas");
    tmp.width = canvas.width;
    tmp.height = canvas.height;
    const tctx = tmp.getContext("2d");
    if (!tctx) return;
    paintLayerWithOutline(
      tctx,
      belowId,
      below,
      () => drawInactiveLayerData(tctx, below),
      1,
    );
    // Merge reflects the layer's blend mode and alpha
    // (keim 2026-12-15).
    paintLayerWithOutline(tctx, activeId, activeData, () => {
      tctx.save();
      tctx.globalAlpha = Math.max(0, Math.min(100, activeData.alpha)) / 100;
      tctx.globalCompositeOperation =
        activeData.blend as GlobalCompositeOperation;
      tctx.drawImage(canvas, 0, 0);
      tctx.restore();
    });
    // The baked outline extends the merged bbox by its
    // width (outside / center positions).
    const outlinePad = (d: DrawLayerData) =>
      d.outline?.enabled
        ? d.outline.position === "outside"
          ? d.outline.width
          : d.outline.position === "center"
            ? d.outline.width / 2
            : 0
        : 0;
    const padBox = (b: DrawBBox | null, pad: number): DrawBBox | null =>
      b
        ? {
            minX: b.minX - pad,
            minY: b.minY - pad,
            maxX: b.maxX + pad,
            maxY: b.maxY + pad,
          }
        : null;
    let bbox: DrawBBox | null = null;
    for (const b of [
      padBox(below.bbox, outlinePad(below)),
      padBox(drawBBoxRef.current, outlinePad(activeData)),
    ]) {
      if (!b) continue;
      bbox = bbox
        ? {
            minX: Math.min(bbox.minX, b.minX),
            minY: Math.min(bbox.minY, b.minY),
            maxX: Math.max(bbox.maxX, b.maxX),
            maxY: Math.max(bbox.maxY, b.maxY),
          }
        : { ...b };
    }
    below.stored = cropLayerImage(tmp, bbox);
    below.cutout = null;
    below.affine = null;
    below.text = null;
    below.effect = null;
    below.gradient = null;
    below.stamp = null;
    below.image = null;
    below.bbox = bbox;
    below.painted = below.painted || activePainted;
    below.outline = null;
    below.contentVersion++;
    invalidateOutline(belowId);
    invalidateOutline(activeId);
    order.splice(ai, 1);
    drawLayerDataRef.current.delete(activeId);
    drawThumbsRef.current.delete(activeId);
    drawActiveLayerRef.current = belowId;
    loadDrawLayerToCanvas(belowId);
    drawThumbsRef.current.set(
      belowId,
      below.painted ? makeDrawThumb() : null,
    );
    setDrawPainted(anyDrawLayerPainted());
    syncDrawLayerUI();
    rebuildDrawComposites();
  }

function drawPointFromEvent(
    e: { clientX: number; clientY: number },
  ): { x: number; y: number; scale: number } | null {
    const disp = drawCurrentRef.current;
    if (!disp) return null;
    const rect = disp.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return {
      x: ((e.clientX - rect.left) / rect.width) * disp.width,
      y: ((e.clientY - rect.top) / rect.height) * disp.height,
      scale: disp.width / rect.width,
    };
  }

function dabPlacements(
    ctx: CanvasRenderingContext2D,
    placements: { x: number; y: number; angle: number }[],
    style: { spec: DrawPenType; color: string; brush: number },
    composite: "source-over" | "destination-out",
  ) {
    const spec = style.spec;
    const geo = stampGeometry(spec, style.brush);
    if (geo.total <= 0 || placements.length === 0) return;
    const image =
      composite === "destination-out"
        ? getStampMask(spec)
        : getTintedStamp(spec, style.color);
    const d = geo.total * 2;
    ctx.save();
    ctx.globalAlpha = Math.max(0, Math.min(1, spec.alpha));
    ctx.globalCompositeOperation = composite;
    for (const p of placements) {
      ctx.save();
      ctx.translate(p.x, p.y);
      if (p.angle) ctx.rotate(p.angle);
      ctx.drawImage(image, -d / 2, -d / 2, d, d);
      ctx.restore();
    }
    ctx.restore();
  }

function drawStampPlacements(
    ctx: CanvasRenderingContext2D,
    points: { x: number; y: number }[],
    style: {
      spec: DrawPenType;
      color: string;
      brush: number;
      seed: number;
    },
  ) {
    const placements = computeStampPlacements(
      points,
      Math.max(1, style.brush * style.spec.distanceRate),
      style.seed,
      style.spec.multiplePerlin,
    );
    dabPlacements(ctx, placements, style, "source-over");
  }

function applyEraserDabs() {
    const canvas = drawCurrentRef.current;
    const style = drawStrokeStyleRef.current;
    if (!canvas || !style) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const placements = computeStampPlacements(
      drawPointsRef.current,
      Math.max(1, style.brush * style.spec.distanceRate),
      style.seed,
      false,
    );
    const from = drawEraserAppliedRef.current;
    if (placements.length <= from) return;
    dabPlacements(ctx, placements.slice(from), style, "destination-out");
    drawEraserAppliedRef.current = placements.length;
  }

function settleEraserStroke() {
    applyEraserDabs();
    drawPointsRef.current = [];
    drawStrokeStyleRef.current = null;
    drawEraserAppliedRef.current = 0;
    noteActiveDrawLayerPainted();
    markProcessModified();
  }

function renderDrawPreview() {
    const disp = drawPreviewRef.current;
    if (!disp) return;
    const ctx = disp.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, disp.width, disp.height);
    const style = drawStrokeStyleRef.current;
    const points = drawPointsRef.current;
    if (!style || points.length === 0) return;
    drawStampPlacements(ctx, points, style);
  }

function updateCropUsable() {
    if (cropMaskRef.current && cropPointsRef.current.length === 0) {
      setCropUsable(true);
      return;
    }
    // An unclosed polygon counts as NO selection (keim
    // 2026-12-13).
    if (!cropClosedRef.current || cropPointsRef.current.length < 3) {
      setCropUsable(false);
      return;
    }
    const bb = cropPolygonBBox(cropPointsRef.current);
    setCropUsable(bb.maxX - bb.minX > 0 && bb.maxY - bb.minY > 0);
  }

function rectSelectionPoints(
    a: { x: number; y: number },
    b: { x: number; y: number },
  ): { x: number; y: number }[] {
    return [
      { x: a.x, y: a.y },
      { x: b.x, y: a.y },
      { x: b.x, y: b.y },
      { x: a.x, y: b.y },
    ];
  }

function pointInCropPolygon(
    point: { x: number; y: number },
    pts: { x: number; y: number }[],
  ): boolean {
    // Boundary counts as inside (a press exactly on an
    // edge still arms the selection move).
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const a = pts[i] as { x: number; y: number };
      const b = pts[j] as { x: number; y: number };
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len2 = dx * dx + dy * dy;
      const t =
        len2 === 0
          ? 0
          : Math.max(
              0,
              Math.min(
                1,
                ((point.x - a.x) * dx + (point.y - a.y) * dy) / len2,
              ),
            );
      if (Math.hypot(point.x - (a.x + t * dx), point.y - (a.y + t * dy)) < 1e-6) {
        return true;
      }
    }
    let inside = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const a = pts[i] as { x: number; y: number };
      const b = pts[j] as { x: number; y: number };
      if (
        (a.y > point.y) !== (b.y > point.y) &&
        point.x < ((b.x - a.x) * (point.y - a.y)) / (b.y - a.y) + a.x
      ) {
        inside = !inside;
      }
    }
    return inside;
  }

function applyCropAspectSelection(
    key: string,
    anchor: "topRight" | "center" | "bottomLeft",
  ) {
    const canvas = drawCurrentRef.current;
    if (!canvas || canvas.width <= 0 || canvas.height <= 0) return;
    const [ws, hs] = key.split(":");
    const aw = parseAspectPart(ws ?? "");
    const ah = parseAspectPart(hs ?? "");
    if (!Number.isFinite(aw) || !Number.isFinite(ah) || aw <= 0 || ah <= 0) return;
    // Size specification is based on the panel bbox, not
    // the capacity canvas (keim 2026-12-26).
    const bb = panelRect();
    const W = bb.w;
    const H = bb.h;
    let w = W;
    let h = Math.floor((W * ah) / aw);
    if (h > H) {
      h = H;
      w = Math.floor((H * aw) / ah);
    }
    if (w <= 0 || h <= 0) return;
    let x0 = bb.x + Math.floor((W - w) / 2);
    let y0 = bb.y + Math.floor((H - h) / 2);
    if (anchor === "topRight") {
      x0 = bb.x + W - w;
      y0 = bb.y;
    } else if (anchor === "bottomLeft") {
      x0 = bb.x;
      y0 = bb.y + H - h;
    }
    cropMaskRef.current = null;
    cropRectDragRef.current = null;
    cropPointsRef.current = rectSelectionPoints(
      { x: x0, y: y0 },
      { x: x0 + w, y: y0 + h },
    );
    cropClosedRef.current = true;
    setCropClosed(true);
    updateCropUsable();
    renderCropOverlay();
  }

function chooseCropAspect(key: string) {
    setCropAspectKey(key);
    applyCropAspectSelection(key, cropAnchor);
  }

function chooseCropAnchor(anchor: "topRight" | "center" | "bottomLeft") {
    setCropAnchor(anchor);
    if (cropAspectKey) {
      applyCropAspectSelection(cropAspectKey, anchor);
    }
  }

function registerCropTap(rawPoint: { x: number; y: number; scale: number }) {
    // Selection points clamp into the panel bbox (keim
    // 2026-12-26), including the close-tap judgement.
    const point = { ...clampToPanelBBox(rawPoint), scale: rawPoint.scale };
    if (cropMaskRef.current) {
      // A tap replaces a mask selection with a polygon one
      // (the two are mutually exclusive); this tap becomes
      // the first point below.
      cropMaskRef.current = null;
      setCropUsable(false);
    }
    if (cropClosedRef.current) {
      // A tap with a closed selection starts over: the
      // selection is cleared and this tap becomes the first
      // point of a new selection.
      cropPointsRef.current = [];
      cropClosedRef.current = false;
      setCropClosed(false);
      setCropUsable(false);
    }
    const points = cropPointsRef.current;
    const first = points[0];
    // Tapping near the first point (within 24 display px) with
    // 3+ points closes the polygon into the selection.
    if (first && points.length >= 3) {
      const displayDist =
        Math.hypot(point.x - first.x, point.y - first.y) /
        (point.scale || 1);
      if (displayDist <= 24) {
        cropClosedRef.current = true;
        setCropClosed(true);
        updateCropUsable();
        renderCropOverlay();
        return;
      }
    }
    points.push({ x: point.x, y: point.y });
    renderCropOverlay();
  }

function armCropDrag(drag: CropDragState): boolean {
    const canvas = drawCurrentRef.current;
    if (!canvas) return false;
    if (!drag.affine0) {
      const data = drawLayerDataRef.current.get(drawActiveLayerRef.current);
      if (data && (data.gradient || data.effect || data.stamp) && data.affine) {
        // Canvas-managed layer: placement is the affine
        // alone; the drag repaints directly through it.
        drag.affine0 = { ...data.affine };
        drag.affine = drag.affine0;
      } else if (data && !data.cutout) {
        const region = cropLayerImage(canvas, drag.bbox0);
        if (region) {
          data.cutout = {
            image: region.image,
            x: region.x,
            y: region.y,
            affine: affineIdentity(),
          };
          drag.affine0 = affineIdentity();
          drag.affine = drag.affine0;
          drag.quad0 = cutoutFrameQuad(data.cutout);
          drag.quad = drag.quad0;
        }
      }
    }
    if (drag.affine0) {
      drag.active = true;
      return true;
    }
    const snap = document.createElement("canvas");
    snap.width = canvas.width;
    snap.height = canvas.height;
    const sctx = snap.getContext("2d");
    if (!sctx) return false;
    sctx.drawImage(canvas, 0, 0);
    drag.snapshot = snap;
    drag.region = cropLayerImage(canvas, drag.bbox0);
    if (!drag.region) return false;
    drag.active = true;
    return true;
  }

function drawRegionAffine(
    ctx: CanvasRenderingContext2D,
    region: DrawStoredImage,
    m: AffineMatrix,
  ) {
    drawBitmapAffine(ctx, region.image, region.x, region.y, m);
  }

function detentMaxCoord(v: number, line: number, band: number): number {
    return v > line + band ? v - band : v >= line ? line : v;
  }

function detentMinCoord(v: number, line: number, band: number): number {
    return v < line - band ? v + band : v <= line ? line : v;
  }

function detentPointAxis(
    v: number,
    v0: number,
    hiLine: number,
    band: number,
    loLine = 0,
  ): number {
    let r = v;
    if (v0 <= hiLine) r = detentMaxCoord(r, hiLine, band);
    if (v0 >= loLine) r = detentMinCoord(r, loLine, band);
    return r;
  }

function cropDragQuad(
    drag: CropDragState,
    point: { x: number; y: number; scale?: number },
  ): LayerQuad {
    const q0 = drag.quad0;
    const b = drag.bbox0;
    // Detent lines are the PANEL FRAME bbox (keim
    // 2026-12-19), not the source image bbox.
    const detentBBox = drawNatural
      ? panelMaskBBox(panelMask, drawNatural, panelOriginRef.current)
      : {
          minX: panelOriginRef.current.x,
          minY: panelOriginRef.current.y,
          maxX: panelOriginRef.current.x + (drawCurrentRef.current?.width ?? 0),
          maxY: panelOriginRef.current.y + (drawCurrentRef.current?.height ?? 0),
        };
    if (drag.kind === "move") {
      const rawX = point.x - drag.start.x;
      const rawY = point.y - drag.start.y;
      const canvas = drawCurrentRef.current;
      if (!canvas) return translateQuad(q0, rawX, rawY);
      const band = 20 * (point.scale ?? 1);
      const fitTol = 4 * (point.scale ?? 1);
      const tx = detentTranslation(rawX, b.minX, b.maxX, detentBBox.maxX, band, fitTol, detentBBox.minX);
      const ty = detentTranslation(rawY, b.minY, b.maxY, detentBBox.maxY, band, fitTol, detentBBox.minY);
      return translateQuad(q0, tx, ty);
    }
    // Scale-then-rotate frame math (keim 2026-12-19): the
    // shared helper inverse-rotates the pointer delta into
    // the layer's local axes. The image-edge detent for
    // corner / edge drags (keim 2026-12-09) applies only
    // while unrotated — a rotated edge has no single image
    // edge to catch on — by mapping the dragged point /
    // edge coordinate through the detent plateau first.
    let px = point.x;
    let py = point.y;
    const axes = quadAxes(q0);
    const unrotated =
      axes != null &&
      Math.abs(axes.u.x - 1) < 1e-6 &&
      Math.abs(axes.u.y) < 1e-6 &&
      Math.abs(axes.v.x) < 1e-6 &&
      Math.abs(axes.v.y - 1) < 1e-6;
    const canvas = drawCurrentRef.current;
    if (unrotated && canvas && drag.kind !== "rotate") {
      const band = 20 * (point.scale ?? 1);
      const kind = drag.kind;
      if (kind === "nw" || kind === "ne" || kind === "sw" || kind === "se") {
        const corner =
          kind === "nw"
            ? q0[0]
            : kind === "ne"
              ? q0[1]
              : kind === "se"
                ? q0[2]
                : q0[3];
        const maxX = kind === "ne" || kind === "se";
        const maxY = kind === "sw" || kind === "se";
        // Judge by the corner's dragged position (grab
        // offset preserved), map it, and shift the point
        // by the same correction.
        const cx = corner.x + (px - drag.start.x);
        const cy = corner.y + (py - drag.start.y);
        if (maxX ? corner.x <= detentBBox.maxX : corner.x >= detentBBox.minX) {
          const mapped = maxX
            ? detentMaxCoord(cx, detentBBox.maxX, band)
            : detentMinCoord(cx, detentBBox.minX, band);
          px += mapped - cx;
        }
        if (maxY ? corner.y <= detentBBox.maxY : corner.y >= detentBBox.minY) {
          const mapped = maxY
            ? detentMaxCoord(cy, detentBBox.maxY, band)
            : detentMinCoord(cy, detentBBox.minY, band);
          py += mapped - cy;
        }
      } else if (kind === "e" || kind === "w") {
        const edgeX = kind === "e" ? q0[1].x : q0[0].x;
        const dragged = edgeX + (px - drag.start.x);
        if (kind === "e" && edgeX <= detentBBox.maxX) {
          px += detentMaxCoord(dragged, detentBBox.maxX, band) - dragged;
        } else if (kind === "w" && edgeX >= detentBBox.minX) {
          px += detentMinCoord(dragged, detentBBox.minX, band) - dragged;
        }
      } else {
        const edgeY = kind === "s" ? q0[2].y : q0[0].y;
        const dragged = edgeY + (py - drag.start.y);
        if (kind === "s" && edgeY <= detentBBox.maxY) {
          py += detentMaxCoord(dragged, detentBBox.maxY, band) - dragged;
        } else if (kind === "n" && edgeY >= detentBBox.minY) {
          py += detentMinCoord(dragged, detentBBox.minY, band) - dragged;
        }
      }
    }
    const quad = layerHandleDragQuad(
      q0,
      drag.kind,
      drag.start,
      { x: px, y: py },
      point.scale ?? 1,
      // Image layers keep aspect on edge drags too
      // (keim 2026-12-26); plain text layers too, since
      // enlargement scales the font size uniformly
      // (keim 2026-12-30); an individual stamp paste too,
      // since its size is one width (keim 2027-01-02).
      !!drawLayerDataRef.current.get(drawActiveLayerRef.current)?.image ||
        drawLayerDataRef.current.get(drawActiveLayerRef.current)
          ?.text?.variant === "text" ||
        drag.stampPlacementIndex !== undefined,
      // Plain-text rotation detent (keim 2026-12-31):
      // 45-degree steps plus the other text layers'
      // angles in this panel.
      drawLayerDataRef.current.get(drawActiveLayerRef.current)
        ?.text?.variant === "text"
        ? drawLayerOrderRef.current
            .filter((id) => id !== drawActiveLayerRef.current)
            .map((id) => drawLayerDataRef.current.get(id))
            .filter((d) => d?.text?.variant === "text" && d.cutout)
            .map((d) => Math.atan2(d!.cutout!.affine.b, d!.cutout!.affine.a))
        : undefined,
    );
    // Individual stamp scale drag (keim 2027-01-02): the
    // size (top-edge length, canvas px) moves in 5px steps.
    // Scale the quad about the drag's fixed anchor so the
    // width lands exactly on a step.
    if (drag.stampPlacementIndex !== undefined && drag.kind !== "rotate") {
      const width = Math.hypot(quad[1].x - quad[0].x, quad[1].y - quad[0].y);
      if (width > 0) {
        const target = quantizeStampDragSize(width);
        const f = target / width;
        if (Math.abs(f - 1) > 1e-9) {
          const mid = (a: {x:number;y:number}, b:{x:number;y:number}) => ({
            x: (a.x + b.x) / 2, y: (a.y + b.y) / 2,
          });
          const anchor =
            drag.kind === "nw" ? quad[2]
            : drag.kind === "ne" ? quad[3]
            : drag.kind === "se" ? quad[0]
            : drag.kind === "sw" ? quad[1]
            : drag.kind === "e" ? mid(quad[0], quad[3])
            : drag.kind === "w" ? mid(quad[1], quad[2])
            : drag.kind === "n" ? mid(quad[2], quad[3])
            : mid(quad[0], quad[1]);
          return quad.map((pt) => ({
            x: anchor.x + (pt.x - anchor.x) * f,
            y: anchor.y + (pt.y - anchor.y) * f,
          })) as LayerQuad;
        }
      }
    }
    return quad;
  }

function applyCropDrag(
    drag: CropDragState,
    point: { x: number; y: number },
  ) {
    const canvas = drawCurrentRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const quad = cropDragQuad(drag, point);
    drag.quad = quad;
    // The whole drag is one affine transform (quad0 -> quad).
    const m = affineFromQuads(drag.quad0, quad);
    if (!m) return;
    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = 1;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (drag.affine0) {
      // Cutout drag: compose the drag transform over the
      // layer's start affine and re-render the bitmap through
      // it — the source pixels are sampled fresh every move,
      // so nothing degrades.
      const data = drawLayerDataRef.current.get(drawActiveLayerRef.current);
      if (!data) return;
      const live = affineCompose(m, drag.affine0);
      if (data.gradient || data.effect || data.stamp) {
        // Direct repaint through the live affine each move.
        drag.affine = live;
        if (drag.stampPlacementIndex !== undefined && data.stamp) {
          // Individual paste transform: live is the
          // placement matrix in canvas space; convert back
          // into spec coordinates and repaint the layer.
          const spec = data.stamp;
          const layerAffine = data.affine ?? {
            a: 1, b: 0, c: 0, d: 1, e: spec.rect.minX, f: spec.rect.minY,
          };
          const inv = affineInvert(layerAffine);
          if (inv) {
            spec.placements = spec.placements.map((pl, i) =>
              i === drag.stampPlacementIndex
                ? {
                    ...pl,
                    matrix: affineCompose(
                      { a: 1, b: 0, c: 0, d: 1, e: spec.rect.minX, f: spec.rect.minY },
                      affineCompose(inv, live),
                    ),
                  }
                : pl,
            );
          }
          paintStampLayer(ctx, spec, layerAffine);
          // Scale drag: the operation panel value follows
          // the 5px-step size live (keim 2027-01-02), and
          // the layer size adopts it so deselecting does
          // not jump back.
          if (drag.kind !== "move" && drag.kind !== "rotate") {
            const size = quantizeStampDragSize(
              Math.hypot(quad[1].x - quad[0].x, quad[1].y - quad[0].y),
            );
            if (drag.stampDragSize !== size) {
              drag.stampDragSize = size;
              spec.size = size;
              // The drag size is a shared setting too
              // (keim 2027-01-02).
              recordLastStampSettings({
                color: spec.color,
                outlineColor: spec.outlineColor,
                size: spec.size,
                outlineWidth: spec.outlineWidth,
              });
              syncDrawLayerUI();
            }
          }
        } else if (data.gradient) paintGradient(ctx, data.gradient, live);
        else if (data.effect) paintEffectLines(ctx, data.effect, live);
        else if (data.stamp) paintStampLayer(ctx, data.stamp, live);
        drawBBoxRef.current = quadBBox(quad);
        renderDrawBBoxOverlay();
        return;
      }
      if (!data.cutout) return;
      if (data.text && drag.textSpec0 && drag.kind !== "move" && drag.kind !== "rotate") {
        const { spec, affine } = textScaleDrag(
          drag.textSpec0,
          drag.affine0,
          drag.quad0,
          quad,
          m,
          live,
        );
        const { canvas: bmp } = renderTextBitmap(spec);
        drag.affine = affine;
        const fontChanged =
          data.text?.params.fontSize !== spec.params.fontSize;
        data.text = spec;
        // Panel font-size value follows the drag live
        // (keim 2026-12-31), not only at settle.
        if (fontChanged) syncDrawLayerUI();
        data.cutout = { image: bmp, x: 0, y: 0, affine };
        data.bbox = quadBBox(quad);
        drawBitmapAffine(ctx, bmp, 0, 0, affine);
      } else {
        drag.affine = live;
        if (data.image) {
          drawImageLayerBitmap(
            ctx,
            data.cutout.image,
            data.cutout.x,
            data.cutout.y,
            live,
            data.image,
            data.image.tile && drawNatural
              ? panelMaskBBox(panelMask, drawNatural, panelOriginRef.current)
              : null,
          );
        } else {
          drawBitmapAffine(ctx, data.cutout.image, data.cutout.x, data.cutout.y, live);
        }
      }
    } else {
      const region = drag.region;
      if (!region) return;
      drawRegionAffine(ctx, region, m);
    }
    // Tiling layers track the frame bbox, not the single
    // image quad (keim 2026-12-27).
    const dragData = drawLayerDataRef.current.get(drawActiveLayerRef.current);
    drawBBoxRef.current =
      dragData?.image?.tile && drawNatural
        ? panelMaskBBox(panelMask, drawNatural, panelOriginRef.current)
        : quadBBox(quad);
    renderDrawBBoxOverlay();
    paintActiveOutline(m);
  }

function pickTopDrawLayerAt(point: { x: number; y: number }): number | null {
    const canvas = drawCurrentRef.current;
    if (!canvas) return null;
    const px = Math.floor(point.x);
    const py = Math.floor(point.y);
    if (px < 0 || py < 0 || px >= canvas.width || py >= canvas.height) {
      return null;
    }
    const alphaAt = (c: HTMLCanvasElement, x: number, y: number): number => {
      if (x < 0 || y < 0 || x >= c.width || y >= c.height) return 0;
      const cctx = c.getContext("2d");
      if (!cctx) return 0;
      return cctx.getImageData(x, y, 1, 1).data[3] ?? 0;
    };
    const order = drawLayerOrderRef.current;
    for (let i = order.length - 1; i >= 0; i--) {
      const id = order[i] as number;
      const data = drawLayerDataRef.current.get(id);
      if (!data || !data.visible) continue;
      let a = 0;
      // Full-rect hit test by layer kind (keim 2026-12-25):
      // kinds flagged "full" in LAYER_HIT_TEST hit anywhere
      // inside the placed rect, active layer included.
      const fullHit = LAYER_HIT_TEST[drawLayerKindOf(data)] === "full";
      const fullRect = fullHit
        ? (data.effect?.rect ?? data.gradient?.rect ?? data.stamp?.rect ?? null)
        : null;
      if (fullHit && !fullRect && data.cutout) {
        // Bitmap-backed full-hit kind (plain text, keim
        // 2026-12-25): anywhere inside the placed frame
        // (cutout bitmap rect through its affine) hits.
        const inv = affineInvert(data.cutout.affine);
        if (inv) {
          const bp = affineApply(inv, px, py);
          if (
            bp.x >= data.cutout.x &&
            bp.y >= data.cutout.y &&
            bp.x <= data.cutout.x + data.cutout.image.width &&
            bp.y <= data.cutout.y + data.cutout.image.height
          )
            a = 255;
        }
      } else if (fullRect && data.affine) {
        const inv = affineInvert(data.affine);
        if (inv) {
          const bp = affineApply(inv, px, py);
          if (
            bp.x >= 0 &&
            bp.y >= 0 &&
            bp.x <= fullRect.maxX - fullRect.minX &&
            bp.y <= fullRect.maxY - fullRect.minY
          )
            a = 255;
        }
      } else if (id === drawActiveLayerRef.current) {
        a = alphaAt(canvas, px, py);
      } else if (data.cutout) {
        // Sample the cutout's bitmap through the inverse
        // affine: layer point -> base placement -> bitmap
        // local coordinates.
        const inv = affineInvert(data.cutout.affine);
        if (inv) {
          const bp = affineApply(inv, px, py);
          a = alphaAt(
            data.cutout.image,
            Math.floor(bp.x - data.cutout.x),
            Math.floor(bp.y - data.cutout.y),
          );
        }
      } else if (data.stored) {
        a = alphaAt(data.stored.image, px - data.stored.x, py - data.stored.y);
      }
      if (a > 0) return id;
    }
    return null;
  }

function cancelCropMoveDrag() {
    const md = cropMoveDragRef.current;
    cropMoveDragRef.current = null;
    if (!md) return;
    cropPointsRef.current = md.snapshotPoints;
    renderCropOverlay();
  }

function cancelCropRectDrag() {
    const rd = cropRectDragRef.current;
    cropRectDragRef.current = null;
    if (!rd) return;
    cropPointsRef.current = rd.snapshotPoints;
    cropClosedRef.current = rd.snapshotClosed;
    setCropClosed(rd.snapshotClosed);
    cropMaskRef.current = rd.snapshotMask;
    if (rd.snapshotMask) setCropUsable(true);
    else if (rd.snapshotClosed) updateCropUsable();
    else setCropUsable(false);
    renderCropOverlay();
  }

// Draw-mode text / balloon handling (keim 2026-12-28):
// a plain text layer's screen drag is the layer tool's
// move / scale / rotate operation (tool / mode read
// 伸縮回転); a balloon layer instead runs the フキダシ /
// しっぽ tools per lobe (テキスト tool deleted
// 2026-12-30). Either way the
// current layer stays FIXED — a press never picks
// another layer.
const drawTextTransformActive = () =>
  drawOpen &&
  !!drawLayerDataRef.current.get(drawActiveLayerRef.current)?.text;

// Balloon しっぽ tool (keim 2026-12-28): drag from inside
// a balloon lobe adds / replaces that lobe's tail; a
// start outside every lobe does nothing.
const balloonTailToolActive = () => {
  if (!drawOpen || drawBalloonTool !== "tail") return false;
  const spec = drawLayerDataRef.current.get(
    drawActiveLayerRef.current,
  )?.text;
  return !!spec && spec.variant !== "text" && !!spec.balloon;
};

// Canvas point -> text spec coordinates: invert the
// cutout affine over bitmap-local coordinates (spec
// point = bbox min + local).
function canvasToTextSpec(point: { x: number; y: number }) {
  const data = drawLayerDataRef.current.get(drawActiveLayerRef.current);
  const spec = data?.text;
  const m = data?.cutout?.affine;
  if (!spec || !m) return null;
  const bb = textBitmapBBox(spec);
  const det = m.a * m.d - m.b * m.c || 1;
  const dx = point.x - m.e;
  const dy = point.y - m.f;
  return {
    x: bb.minX + (m.d * dx - m.c * dy) / det,
    y: bb.minY + (-m.b * dx + m.a * dy) / det,
  };
}

// Text spec point -> canvas coordinates (inverse of
// canvasToTextSpec): cutout affine over bitmap-local
// coordinates.
function textSpecToCanvas(point: { x: number; y: number }) {
  const data = drawLayerDataRef.current.get(drawActiveLayerRef.current);
  const spec = data?.text;
  const m = data?.cutout?.affine;
  if (!spec || !m) return null;
  const bb = textBitmapBBox(spec);
  return affineApply(m, point.x - bb.minX, point.y - bb.minY);
}

// Balloon vertex resize grab (keim trial 2026-12-29,
// inward reach 0 since 2026-12-30): フキダシ tool. The
// hit zone reaches
// VERTEX_OUTWARD_HIT_PX display px outward of the lobe
// bbox corner and VERTEX_INWARD_HIT_PX (0) inward, so a
// press inside the bbox never resizes. Topmost lobe
// first on ties, nearest vertex wins.
function balloonVertexAt(
  spec: DrawTextSpec,
  point: { x: number; y: number; scale: number },
): { lobeIndex: number; corner: number } | null {
  const scale = point.scale || 1;
  const lobes = balloonLobes(spec);
  let best: { lobeIndex: number; corner: number } | null = null;
  let bestDist = Infinity;
  for (let i = lobes.length - 1; i >= 0; i--) {
    const r = lobes[i]!.rect;
    const corners = [
      { x: r.minX, y: r.minY },
      { x: r.maxX, y: r.minY },
      { x: r.maxX, y: r.maxY },
      { x: r.minX, y: r.maxY },
    ].map((c) => textSpecToCanvas(c));
    if (corners.some((c) => !c)) continue;
    const hit = outwardCornerHit(
      corners as LayerQuad,
      point,
      VERTEX_OUTWARD_HIT_PX * scale,
      VERTEX_INWARD_HIT_PX * scale,
    );
    if (hit && hit.dist < bestDist) {
      bestDist = hit.dist;
      best = { lobeIndex: i - 1, corner: hit.corner };
    }
  }
  return best;
}

// Balloon move grab (keim 2026-12-30): the green zone
// below the bottom edge, between the bottom vertex
// zones. Topmost lobe first.
function balloonMoveAt(
  spec: DrawTextSpec,
  point: { x: number; y: number; scale: number },
): number | null {
  const lobes = balloonLobes(spec);
  for (let i = lobes.length - 1; i >= 0; i--) {
    const r = lobes[i]!.rect;
    const corners = [
      { x: r.minX, y: r.minY },
      { x: r.maxX, y: r.minY },
      { x: r.maxX, y: r.maxY },
      { x: r.minX, y: r.maxY },
    ].map((c) => textSpecToCanvas(c));
    if (corners.some((c) => !c)) continue;
    if (
      balloonMoveHit(
        corners as LayerQuad,
        point,
        BALLOON_MOVE_HIT_PX * (point.scale || 1),
      )
    )
      return i - 1;
  }
  return null;
}

function applyBalloonSpec(spec: DrawTextSpec) {
  updateActiveTextLayer({
    rect: spec.rect,
    balloon: spec.balloon,
    extraBalloons: spec.extraBalloons ?? [],
  });
}

function cancelBalloonLobeDrag() {
  const bld = balloonLobeDragRef.current;
  balloonLobeDragRef.current = null;
  if (bld?.active) {
    applyBalloonSpec(bld.spec0);
    renderDrawBBoxOverlay();
  }
}

function cancelBalloonTailDrag() {
  const btd = balloonTailDragRef.current;
  balloonTailDragRef.current = null;
  if (btd?.active) {
    updateActiveTextLayer({
      balloon: btd.balloon0,
      extraBalloons: btd.extra0,
    });
    renderDrawBBoxOverlay();
  }
}

function cancelBalloonAddDrag() {
  const bad = balloonAddDragRef.current;
  balloonAddDragRef.current = null;
  if (bad?.active) {
    updateActiveTextLayer({ extraBalloons: bad.extra0 ?? [] });
    renderDrawBBoxOverlay();
  }
}

function cancelTextItemDrag() {
  const tid = textItemDragRef.current;
  textItemDragRef.current = null;
  if (tid?.active) {
    updateActiveTextLayer({ x: tid.x0, y: tid.y0 });
    renderDrawBBoxOverlay();
  }
}

// Write one lobe's lettering params (keim 2026-12-28;
// shared properties 2026-12-29): shared fields go to the
// layer params (every balloon / text follows), only the
// text and its offset stay on that lobe. -1 =
// primary, otherwise the extraBalloons index. A text
// layer has one placement, so its params are direct.
function updateLobeParams(
  lobeIndex: number,
  params: DrawTextSpec["params"],
) {
  const spec = drawLayerDataRef.current.get(
    drawActiveLayerRef.current,
  )?.text;
  if (!spec) return;
  if (lobeIndex < 0 || spec.variant === "text") {
    updateActiveTextLayer({ params });
    return;
  }
  const shared: DrawTextSpec["params"] = {
    ...params,
    text: spec.params.text,
    offsetX: spec.params.offsetX,
    offsetY: spec.params.offsetY,
  };
  {
    updateActiveTextLayer({
      params: shared,
      extraBalloons: (spec.extraBalloons ?? []).map((b, i) =>
        i === lobeIndex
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
}

function onCropPointerDown(e: ReactPointerEvent<HTMLElement>) {
    // The selection gestures are shared: crop tool, layer
    // tool (transform branch), the filter tool while no
    // filter function is selected (keim 2026-12-10), and
    // the inpaint tool (keim 2026-12-13 — all selection
    // operations, same as crop/filter). During a filter
    // session the pointer belongs to the function (e.g.
    // focus depth's focal drag), never to the selection.
    if (!cropOpen && !layerOpen && !inpaintOpen && !(filterOpen && !filterFunc) && !drawTextTransformActive()) return;
    cropPointersRef.current.add(e.pointerId);
    // A second finger is a pinch, never a tap — and it
    // cancels any drag in progress (restoring what it held).
    if (cropPointersRef.current.size > 1) {
      cropTapRef.current = null;
      if (textEyedropperRef.current?.active) endTextEyedropper();
      else clearTextEyedropper();
      textPressWasSelectedRef.current = null;
      balloonTextDragRef.current = null;
      cancelBalloonLobeDrag();
      cancelBalloonTailDrag();
      cancelBalloonAddDrag();
      cancelTextItemDrag();
      cropPointDragRef.current = null;
      if (cropMoveDragRef.current?.active) cancelCropMoveDrag();
      else cropMoveDragRef.current = null;
      if (cropRectDragRef.current?.active) cancelCropRectDrag();
      else cropRectDragRef.current = null;
      if (cropDragRef.current?.active) cancelCropDrag();
      else cropDragRef.current = null;
      return;
    }
    const point = drawPointFromEvent(e);
    if (!point) return;
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Synthetic or already-released pointer: taps still work.
    }
    if (layerOpen || drawTextTransformActive()) {
      // Guideline tool (keim 2026-12-31): a press /
      // drag in the preview moves the one guideline
      // point; text operations never run here.
      if (
        drawGuidelineTool &&
        drawLayerDataRef.current.get(drawActiveLayerRef.current)
          ?.text?.variant === "text"
      ) {
        cropTapRef.current = null;
        guidelineDragRef.current = { pointerId: e.pointerId };
        setDrawGuidelinePoint({ x: point.x, y: point.y });
        renderDrawBBoxOverlay();
        return;
      }
      // Layer-function handles (keim 2026-12-30): shared
      // by the layer tool and plain-text draw, where the
      // same corner / edge / rotation handles scale and
      // rotate the single text placement.
      const handleAt = (
        quad: LayerQuad,
      ): CropDragState["kind"] | null => {
        const tol = DRAG_HIT_HALF_PX * (point.scale || 1);
        const handles = layerFrameHandles(
          quad,
          ROT_HANDLE_DIST_PX * (point.scale || 1),
        );
        let best: (typeof handles)[number] | null = null;
        let bestDist = Infinity;
        for (const h of handles) {
          if (
            Math.abs(h.x - point.x) <= tol &&
            Math.abs(h.y - point.y) <= tol
          ) {
            const d = Math.hypot(h.x - point.x, h.y - point.y);
            if (d < bestDist) {
              bestDist = d;
              best = h;
            }
          }
        }
        return best ? best.kind : null;
      };
      const armScale = (
        kind: CropDragState["kind"],
        bbox: DrawBBox,
        quad0: LayerQuad,
      ) => {
        const activeData = drawLayerDataRef.current.get(
          drawActiveLayerRef.current,
        );
        const affine0 = activeData?.cutout
          ? { ...activeData.cutout.affine }
          : activeData?.affine
            ? { ...activeData.affine }
            : null;
        const drag: CropDragState = {
          pointerId: e.pointerId,
          kind,
          start: { x: point.x, y: point.y },
          bbox0: { ...bbox },
          snapshot: null,
          region: null,
          active: false,
          quad0,
          quad: quad0,
          affine0,
          affine: affine0,
          textSpec0: activeData?.text
            ? (JSON.parse(JSON.stringify(activeData.text)) as DrawTextSpec)
            : null,
          textImage0: activeData?.cutout?.image ?? null,
        };
        if (armCropDrag(drag)) {
          cropDragRef.current = drag;
          return true;
        }
        return false;
      };
      // Plain-text draw zones (keim 2026-12-30): resize
      // is the 4 vertices only (40 display px outward,
      // 0 inward, red), the green strip below the
      // bottom edge moves, and the rotation area above
      // the top edge (blue) rotates. Edge handles are
      // gone from text draw.
      const textZoneAt = (
        frame: LayerQuad,
      ): CropDragState["kind"] | "move" | null => {
        const scale = point.scale || 1;
        const vertex = outwardCornerHit(
          frame,
          point,
          VERTEX_OUTWARD_HIT_PX * scale,
          VERTEX_INWARD_HIT_PX * scale,
        );
        if (vertex)
          return (["nw", "ne", "se", "sw"] as const)[vertex.corner]!;
        const tip = layerFrameHandles(
          frame,
          ROT_HANDLE_DIST_PX * scale,
        ).find((h) => h.kind === "rotate");
        const tol = DRAG_HIT_HALF_PX * scale;
        if (
          tip &&
          Math.abs(tip.x - point.x) <= tol &&
          Math.abs(tip.y - point.y) <= tol
        )
          return "rotate";
        if (balloonMoveHit(frame, point, BALLOON_MOVE_HIT_PX * scale))
          return "move";
        return null;
      };
      // Draw-mode text edit (keim 2026-12-28): a tap (no
      // drag) opens the text input; a drag stays the
      // move / scale / rotate operation.
      if (drawTextTransformActive()) {
        cropTapRef.current = { pointerId: e.pointerId, point };
      }
      // Balloon tools (keim 2026-12-28; テキスト tool
      // deleted 2026-12-30): the lobe under the press
      // decides, and the layer move / scale / rotate
      // operation never runs here. フキダシ tool: a
      // bbox-vertex grab resizes that balloon, the green
      // zone below the bottom edge moves that balloon, a
      // drag inside moves its lettering, a tap inside
      // opens its text edit, and a drag outside every
      // balloon adds a new one. しっぽ tool: a drag
      // starting inside a lobe adds its tail. A press
      // selects one balloon / text across the panel and
      // its layer becomes current (keim 2026-12-30).
      // A balloon-none
      // layer has no lobes: only the tap text edit
      // remains, no drag operation.
      // Cross-layer selection (keim 2026-12-30): in
      // balloon / text draw, a press on any balloon /
      // text in the panel selects that one item and
      // makes its layer current. The selected item's
      // drag-point zones (vertex / green) win over a
      // body hit on another layer. Whether it was
      // already selected decides tap vs re-tap edit.
      if (drawTextTransformActive()) {
        // Text eyedropper target (keim 2026-12-31):
        // the layer current BEFORE this press selects
        // the source lettering.
        const eyedropperTargetId = drawActiveLayerRef.current;
        const activeSpec0 = drawLayerDataRef.current.get(
          drawActiveLayerRef.current,
        )?.text;
        const textFrame0 =
          activeSpec0?.variant === "text"
            ? activeLayerFrameQuad()
            : null;
        const zoneHit =
          (!!activeSpec0?.balloon &&
            drawBalloonTool === "balloon" &&
            (balloonVertexAt(activeSpec0, point) != null ||
              balloonMoveAt(activeSpec0, point) != null)) ||
          (textFrame0 != null && textZoneAt(textFrame0) != null);
        const hit = zoneHit ? null : textItemHitAt(point);
        const eff = effectiveTextSelection();
        textPressWasSelectedRef.current = {
          pointerId: e.pointerId,
          wasSelected:
            !!hit && hit.layerId === eff.layerId && hit.index === eff.index,
        };
        if (hit) {
          if (hit.layerId !== drawActiveLayerRef.current)
            selectDrawLayer(hit.layerId);
          setDrawTextSelection(hit);
          setDrawBalloonLobeIndex(hit.index);
          renderDrawBBoxOverlay();
          // Arm the text long-press eyedropper (keim
          // 2026-12-31), same timing as the normal
          // one: 500ms held, >10 client px of movement
          // disarms. The しっぽ tool keeps its own
          // press meaning (judgment), and a zone grab
          // (vertex / green / rotation) never arms —
          // hit is null there.
          const tailTool =
            !!activeSpec0 && activeSpec0.variant !== "text" &&
            drawBalloonTool === "tail";
          if (!tailTool) {
            clearTextEyedropper();
            const sourceSpec = drawLayerDataRef.current.get(
              hit.layerId,
            )?.text;
            const colors = sourceSpec
              ? textEyedropperColors(sourceSpec)
              : { color: "#000000", outlineColor: "#ffffff" };
            const st = {
              pointerId: e.pointerId,
              timer: null as ReturnType<typeof setTimeout> | null,
              active: false,
              startClientX: e.clientX,
              startClientY: e.clientY,
              targetLayerId: eyedropperTargetId,
              sourceLayerId: hit.layerId,
              color: colors.color,
              outlineColor: colors.outlineColor,
            };
            st.timer = setTimeout(() => {
              activateTextEyedropper(st.startClientX, st.startClientY);
            }, 500);
            textEyedropperRef.current = st;
          }
        }
      }
      const balloonSpec = drawLayerDataRef.current.get(
        drawActiveLayerRef.current,
      )?.text;
      const isBalloonDraw =
        drawTextTransformActive() &&
        !!balloonSpec &&
        balloonSpec.variant !== "text";
      if (isBalloonDraw && balloonSpec && !balloonSpec.balloon) {
        if (drawBalloonTool === "tail") cropTapRef.current = null;
        return;
      }
      if (isBalloonDraw && balloonSpec?.balloon) {
        const startSpec = canvasToTextSpec(point);
        const lobeIndex =
          startSpec != null ? lobeIndexAt(balloonSpec, startSpec) : null;
        if (balloonTailToolActive()) {
          cropTapRef.current = null;
          // Tail-tip drag point (keim 2026-12-28): pressing
          // the square at an existing tail tip moves only
          // that apex later; it wins over the inside-lobe
          // tail-add drag.
          if (startSpec && !activeLayerLocked()) {
            const tol = DRAG_HIT_HALF_PX * (point.scale || 1);
            const lobes = balloonLobes(balloonSpec);
            let tipLobe: number | null = null;
            let tipDist = Infinity;
            for (let i = lobes.length - 1; i >= 0; i--) {
              const tail = lobes[i]!.tail;
              if (!tail) continue;
              const canvas = textSpecToCanvas(tail);
              if (!canvas) continue;
              if (
                Math.abs(canvas.x - point.x) <= tol &&
                Math.abs(canvas.y - point.y) <= tol
              ) {
                const d = Math.hypot(canvas.x - point.x, canvas.y - point.y);
                if (d < tipDist) {
                  tipDist = d;
                  tipLobe = i - 1;
                }
              }
            }
            if (tipLobe != null) {
              const tail = lobes[tipLobe + 1]!.tail!;
              setDrawBalloonLobeIndex(tipLobe);
              balloonTailDragRef.current = {
                pointerId: e.pointerId,
                startCanvas: { x: point.x, y: point.y },
                startSpec,
                lobeIndex: tipLobe,
                balloon0: JSON.parse(JSON.stringify(balloonSpec.balloon)),
                extra0: balloonSpec.extraBalloons
                  ? JSON.parse(JSON.stringify(balloonSpec.extraBalloons))
                  : undefined,
                active: false,
                apexOnly: true,
                apex0: { x: tail.x, y: tail.y },
              };
              return;
            }
          }
          if (lobeIndex != null && startSpec && !activeLayerLocked()) {
            setDrawBalloonLobeIndex(lobeIndex);
            balloonTailDragRef.current = {
              pointerId: e.pointerId,
              startCanvas: { x: point.x, y: point.y },
              startSpec,
              lobeIndex,
              balloon0: JSON.parse(JSON.stringify(balloonSpec.balloon)),
              extra0: balloonSpec.extraBalloons
                ? JSON.parse(JSON.stringify(balloonSpec.extraBalloons))
                : undefined,
              active: false,
            };
          }
          return;
        }
        // フキダシ tool. A bbox-vertex grab wins over
        // inside / outside: vertices sit on the rect
        // corners, where the balloon body itself is often
        // transparent. The zone reaches 40 display px
        // outward of the corner and 0px inward (keim
        // 2026-12-29 trial, inward removed 2026-12-30).
        cropTapRef.current = null;
        if (!activeLayerLocked() && startSpec) {
          const vertex = balloonVertexAt(balloonSpec, point);
          if (vertex) {
            setDrawBalloonLobeIndex(vertex.lobeIndex);
            setDrawTextSelection({ layerId: drawActiveLayerRef.current, index: vertex.lobeIndex });
            balloonLobeDragRef.current = {
              pointerId: e.pointerId,
              startCanvas: { x: point.x, y: point.y },
              startSpec,
              lobeIndex: vertex.lobeIndex,
              mode: "resize",
              corner: vertex.corner,
              spec0: JSON.parse(JSON.stringify(balloonSpec)) as DrawTextSpec,
              active: false,
            };
            renderDrawBBoxOverlay();
            return;
          }
          // Green move zone (keim 2026-12-30): below the
          // bottom edge between the bottom red zones.
          const moveLobe = balloonMoveAt(balloonSpec, point);
          if (moveLobe != null) {
            setDrawBalloonLobeIndex(moveLobe);
            setDrawTextSelection({ layerId: drawActiveLayerRef.current, index: moveLobe });
            balloonLobeDragRef.current = {
              pointerId: e.pointerId,
              startCanvas: { x: point.x, y: point.y },
              startSpec,
              lobeIndex: moveLobe,
              mode: "move",
              corner: 0,
              spec0: JSON.parse(JSON.stringify(balloonSpec)) as DrawTextSpec,
              active: false,
            };
            renderDrawBBoxOverlay();
            return;
          }
          // Inside drag moves the lettering (keim
          // 2026-12-30, formerly the テキスト tool). The
          // drag point shifts to 20 display px below the
          // text bbox while moving (finger countermeasure):
          // shiftY is the extra canvas-y delta that puts
          // the pointer there, applied in full in move.
          if (lobeIndex != null) {
            setDrawBalloonLobeIndex(lobeIndex);
            const params = lobeParams(balloonSpec, lobeIndex);
            const tbb = textBlockBBox(balloonSpec, lobeIndex);
            const bottomCanvas = Math.max(
              ...[
                { x: tbb.minX, y: tbb.maxY },
                { x: tbb.maxX, y: tbb.maxY },
              ].map((c) => textSpecToCanvas(c)?.y ?? point.y),
            );
            balloonTextDragRef.current = {
              pointerId: e.pointerId,
              start: { x: point.x, y: point.y },
              lobeIndex,
              offsetX0: params.offsetX ?? 0,
              offsetY0: params.offsetY ?? 0,
              shiftY:
                point.y -
                (bottomCanvas +
                  TEXT_DRAG_POINT_BELOW_PX * (point.scale || 1)),
              active: false,
            };
            renderDrawBBoxOverlay();
            return;
          }
          // Outside every balloon: add a new one.
          balloonAddDragRef.current = {
            pointerId: e.pointerId,
            startCanvas: { x: point.x, y: point.y },
            startSpec,
            extra0: balloonSpec.extraBalloons
              ? JSON.parse(JSON.stringify(balloonSpec.extraBalloons))
              : undefined,
            active: false,
          };
          return;
        }
        return;
      }
      // Plain text layer draw (keim 2026-12-30, one
      // placement): resize is the 4 vertices only (40
      // display px outward, 0 inward, red zones; font
      // size follows), the green strip below the bottom
      // edge and a drag inside the text both move it,
      // and the blue rotation area above the top edge
      // rotates. Tap re-tap edits. Outside drag adds
      // nothing — a new placement is a new layer.
      const textSpec = drawLayerDataRef.current.get(
        drawActiveLayerRef.current,
      )?.text;
      if (
        drawTextTransformActive() &&
        textSpec &&
        textSpec.variant === "text"
      ) {
        cropTapRef.current = null;
        if (!activeLayerLocked()) {
          const frame = activeLayerFrameQuad();
          const kind = frame ? textZoneAt(frame) : null;
          if (frame && kind && kind !== "move") {
            setDrawBalloonLobeIndex(-1);
            setDrawTextSelection({
              layerId: drawActiveLayerRef.current, index: -1,
            });
            if (armScale(kind, quadBBox(frame), frame)) {
              renderDrawBBoxOverlay();
              return;
            }
          }
          const startSpec = canvasToTextSpec(point);
          if (startSpec) {
            // Green zone below the bottom edge moves,
            // and so does a drag inside the text.
            const itemIndex =
              kind === "move"
                ? -1
                : textItemIndexAt(textSpec, startSpec);
            if (itemIndex != null) {
              setDrawBalloonLobeIndex(-1);
              const anchor = textAnchorOf(textSpec, -1);
              textItemDragRef.current = {
                pointerId: e.pointerId,
                startCanvas: { x: point.x, y: point.y },
                startSpec,
                itemIndex: -1,
                mode: "move",
                x0: anchor.x,
                y0: anchor.y,
                active: false,
              };
            }
          }
        }
        renderDrawBBoxOverlay();
        return;
      }
      // Layer tool: move / transform. A grab on the ACTIVE
      // layer's frame handle comes first: handles sit on the
      // frame outline, where the layer's own pixels are
      // often transparent, and the pixel pick below must
      // not steal a handle drag. Handles are the 9 points
      // of the rotated frame (keim 2026-12-19).
      // Stamp layer (keim 2026-12-28): a press on a paste
      // selects that paste and drags it individually; its
      // frame handles scale / rotate the one matrix. A
      // press elsewhere clears the paste selection and
      // falls through to the whole-layer handling.
      const stampArm = (
        kind: CropDragState["kind"],
        index: number,
      ): boolean => {
        const data = drawLayerDataRef.current.get(
          drawActiveLayerRef.current,
        );
        if (!data?.stamp) return false;
        const quad = stampPlacementQuad(data, index);
        const m = data.stamp.placements[index]?.matrix;
        if (!quad || !m) return false;
        const layerAffine = data.affine ?? {
          a: 1, b: 0, c: 0, d: 1,
          e: data.stamp.rect.minX, f: data.stamp.rect.minY,
        };
        const canvasM = affineCompose(
          layerAffine,
          affineCompose(
            { a: 1, b: 0, c: 0, d: 1, e: -data.stamp.rect.minX, f: -data.stamp.rect.minY },
            m,
          ),
        );
        const drag: CropDragState = {
          pointerId: e.pointerId,
          kind,
          start: { x: point.x, y: point.y },
          bbox0: quadBBox(quad),
          snapshot: null,
          region: null,
          active: false,
          quad0: quad,
          quad,
          affine0: canvasM,
          affine: canvasM,
          stampPlacementIndex: index,
        };
        if (kind === "move") {
          cropDragRef.current = drag;
          return true;
        }
        if (armCropDrag(drag)) {
          cropDragRef.current = drag;
          return true;
        }
        return false;
      };
      const activeStampData = drawLayerDataRef.current.get(
        drawActiveLayerRef.current,
      );
      if (activeStampData?.stamp && !activeLayerLocked()) {
        const sel = stampSelectedPlacementRef.current;
        if (sel?.layerId === drawActiveLayerRef.current) {
          const quad = stampPlacementQuad(activeStampData, sel.index);
          const kind = quad ? handleAt(quad) : null;
          if (kind && kind !== "move" && stampArm(kind, sel.index)) return;
        }
        const hit = stampPlacementAt(activeStampData, point);
        if (hit >= 0) {
          stampSelectedPlacementRef.current = {
            layerId: drawActiveLayerRef.current, index: hit,
          };
          renderDrawBBoxOverlay();
          // Panel size becomes this stamp's size.
          syncDrawLayerUI();
          if (stampArm("move", hit)) return;
        } else {
          stampSelectedPlacementRef.current = null;
          syncDrawLayerUI();
        }
      }
      const bboxBefore = drawBBoxRef.current;
      const frameBefore = activeLayerFrameQuad();
      if (bboxBefore && frameBefore && !activeLayerLocked()) {
        const kind = handleAt(frameBefore);
        if (kind && armScale(kind, bboxBefore, frameBefore)) return;
      }
      // Otherwise the press activates the topmost layer at
      // that pixel (the first layer, scanned from the top,
      // whose pixel there is not transparent).
      // Draw-mode text transform keeps the current layer
      // fixed (keim 2026-12-28): no pixel pick.
      if (!drawTextTransformActive()) {
        const picked = pickTopDrawLayerAt(point);
        if (picked != null && picked !== drawActiveLayerRef.current) {
          selectDrawLayer(picked);
        }
      }
      // The (possibly newly) active layer's handles and
      // interior drive the drag: a handle grab starts a scale
      // drag at once; a press inside the frame becomes a move
      // drag once it moves. No polygon points here.
      const bbox = drawBBoxRef.current;
      const frame = activeLayerFrameQuad();
      if (bbox && frame && !activeLayerLocked()) {
        const kind = handleAt(frame);
        if (kind && armScale(kind, bbox, frame)) return;
        if (pointInQuad(frame, point)) {
          const activeData = drawLayerDataRef.current.get(
            drawActiveLayerRef.current,
          );
          const quad0 = frame;
          const affine0 = activeData?.cutout
            ? { ...activeData.cutout.affine }
            : activeData?.affine
              ? { ...activeData.affine }
              : null;
          cropDragRef.current = {
            pointerId: e.pointerId,
            kind: "move",
            start: { x: point.x, y: point.y },
            bbox0: { ...bbox },
            snapshot: null,
            region: null,
            active: false,
            quad0,
            quad: quad0,
            affine0,
            affine: affine0,
            textSpec0: activeData?.text
              ? (JSON.parse(JSON.stringify(activeData.text)) as DrawTextSpec)
              : null,
            textImage0: activeData?.cutout?.image ?? null,
          };
        }
      }
      return;
    }
    // Selection mode: a press near an existing point arms a
    // point drag (a clean release is still a tap there); a
    // press inside a closed selection arms a selection move;
    // any other press arms a tap that turns into a rectangle
    // selection once it moves.
    // A mask selection is NOT discarded by the press itself
    // (bug fix, keim report 2026-12-04): every pinch starts
    // as a single-finger press, and discarding here ate the
    // mask before the second finger landed. The mask is
    // snapshotted into the rectangle candidate instead and
    // is only replaced when the press settles — a tap
    // (registerCropTap) or an activated rectangle drag —
    // while a pinch / cancel restores it untouched.
    const tol = DRAG_HIT_HALF_PX * (point.scale || 1);
    let nearIdx = -1;
    let nearDist = Infinity;
    cropPointsRef.current.forEach((p, i) => {
      const d = Math.hypot(p.x - point.x, p.y - point.y);
      if (d <= tol && d < nearDist) {
        nearDist = d;
        nearIdx = i;
      }
    });
    if (nearIdx >= 0) {
      cropPointDragRef.current = {
        pointerId: e.pointerId,
        index: nearIdx,
        start: { x: point.x, y: point.y },
        grab: { ...(cropPointsRef.current[nearIdx] as { x: number; y: number }) },
        active: false,
      };
    } else if (
      cropClosedRef.current &&
      cropPointsRef.current.length >= 3 &&
      pointInCropPolygon(point, cropPointsRef.current)
    ) {
      // A press inside a closed selection (away from every
      // point) arms a selection move: past the tap threshold
      // the whole selection follows, shape unchanged.
      cropMoveDragRef.current = {
        pointerId: e.pointerId,
        start: { x: point.x, y: point.y },
        snapshotPoints: cropPointsRef.current.map((p) => ({ ...p })),
        active: false,
      };
    } else {
      cropRectDragRef.current = {
        pointerId: e.pointerId,
        start: { x: point.x, y: point.y },
        snapshotPoints: [...cropPointsRef.current],
        snapshotClosed: cropClosedRef.current,
        snapshotMask: cropMaskRef.current,
        active: false,
      };
    }
    cropTapRef.current = { pointerId: e.pointerId, point };
  }

function onCropPointerMove(e: ReactPointerEvent<HTMLElement>) {
    const point = drawPointFromEvent(e);
    if (!point) return;
    const guideDrag = guidelineDragRef.current;
    if (guideDrag && guideDrag.pointerId === e.pointerId) {
      setDrawGuidelinePoint({ x: point.x, y: point.y });
      renderDrawBBoxOverlay();
      return;
    }
    // Text eyedropper (keim 2026-12-31): while active
    // the drag re-samples the lettering under the
    // finger and the donut follows; before it fires,
    // >10 client px of movement disarms the
    // long-press (the drag then proceeds as usual).
    const textEye = textEyedropperRef.current;
    if (textEye && textEye.pointerId === e.pointerId) {
      if (textEye.active) {
        const hit = textItemHitAt(point);
        if (hit && hit.layerId !== textEye.sourceLayerId) {
          applyTextEyedropper(hit.layerId, e.clientX, e.clientY);
        } else {
          setEyedropperUi({
            x: e.clientX,
            y: e.clientY,
            color: textEye.color,
            outlineColor: textEye.outlineColor,
          });
        }
        return;
      }
      if (
        Math.hypot(
          e.clientX - textEye.startClientX,
          e.clientY - textEye.startClientY,
        ) > 10
      ) {
        clearTextEyedropper();
      }
    }
    // Balloon フキダシ tool lobe drag (keim 2026-12-28):
    // inside drag moves that balloon alone, bbox-vertex
    // drag resizes it. Canvas delta -> spec delta through
    // the inverse cutout rotation, so the balloon follows
    // the finger even when the layer is rotated; the
    // operation itself never rotates.
    const lobeDrag = balloonLobeDragRef.current;
    if (lobeDrag && lobeDrag.pointerId === e.pointerId) {
      if (!lobeDrag.active) {
        const moved =
          Math.hypot(point.x - lobeDrag.startCanvas.x, point.y - lobeDrag.startCanvas.y) /
          (point.scale || 1);
        if (moved <= DRAG_ARM_PX) return;
        lobeDrag.active = true;
        cropTapRef.current = null;
      }
      const data = drawLayerDataRef.current.get(drawActiveLayerRef.current);
      const m = data?.cutout?.affine;
      const dx = point.x - lobeDrag.startCanvas.x;
      const dy = point.y - lobeDrag.startCanvas.y;
      let odx = dx;
      let ody = dy;
      if (m) {
        const det = m.a * m.d - m.b * m.c || 1;
        odx = (m.d * dx - m.c * dy) / det;
        ody = (-m.b * dx + m.a * dy) / det;
      }
      if (lobeDrag.mode === "move") {
        applyBalloonSpec(
          balloonLobeMoved(lobeDrag.spec0, lobeDrag.lobeIndex, odx, ody),
        );
      } else {
        const lobe = balloonLobes(lobeDrag.spec0)[lobeDrag.lobeIndex + 1];
        if (!lobe) return;
        const r = lobe.rect;
        const corner0 = [
          { x: r.minX, y: r.minY },
          { x: r.maxX, y: r.minY },
          { x: r.maxX, y: r.maxY },
          { x: r.minX, y: r.maxY },
        ][lobeDrag.corner]!;
        applyBalloonSpec(
          balloonLobeResized(lobeDrag.spec0, lobeDrag.lobeIndex, lobeDrag.corner, {
            x: corner0.x + odx,
            y: corner0.y + ody,
          }),
        );
      }
      renderDrawBBoxOverlay();
      return;
    }
    // Balloon フキダシ tool add drag (keim 2026-12-28):
    // past the arm threshold the new balloon appears and
    // its rect follows start -> drag point live (spec
    // point via inverse-rotated canvas delta, as tails).
    const addDrag = balloonAddDragRef.current;
    if (addDrag && addDrag.pointerId === e.pointerId) {
      if (!addDrag.active) {
        const moved =
          Math.hypot(point.x - addDrag.startCanvas.x, point.y - addDrag.startCanvas.y) /
          (point.scale || 1);
        if (moved <= DRAG_ARM_PX) return;
        addDrag.active = true;
        cropTapRef.current = null;
      }
      const data = drawLayerDataRef.current.get(drawActiveLayerRef.current);
      const spec = data?.text;
      if (!spec?.balloon) return;
      const m = data?.cutout?.affine;
      const dx = point.x - addDrag.startCanvas.x;
      const dy = point.y - addDrag.startCanvas.y;
      let odx = dx;
      let ody = dy;
      if (m) {
        const det = m.a * m.d - m.b * m.c || 1;
        odx = (m.d * dx - m.c * dy) / det;
        ody = (-m.b * dx + m.a * dy) / det;
      }
      const item = balloonItemFromPress(spec, addDrag.startSpec, {
        x: addDrag.startSpec.x + odx,
        y: addDrag.startSpec.y + ody,
      });
      const extras = [...(addDrag.extra0 ?? []), item];
      setDrawBalloonLobeIndex(extras.length - 1);
      setDrawTextSelection({ layerId: drawActiveLayerRef.current, index: extras.length - 1 });
      updateActiveTextLayer({ extraBalloons: extras });
      renderDrawBBoxOverlay();
      return;
    }
    // Balloon しっぽ tool drag: spec drag point = start
    // spec + inverse-rotated canvas delta, so the tail
    // follows the finger even when rotated and while the
    // bitmap bbox grows with the tail.
    const tailDrag = balloonTailDragRef.current;
    if (tailDrag && tailDrag.pointerId === e.pointerId) {
      if (!tailDrag.active) {
        const moved =
          Math.hypot(point.x - tailDrag.startCanvas.x, point.y - tailDrag.startCanvas.y) /
          (point.scale || 1);
        if (moved <= DRAG_ARM_PX) return;
        tailDrag.active = true;
        cropTapRef.current = null;
      }
      const data = drawLayerDataRef.current.get(drawActiveLayerRef.current);
      const spec = data?.text;
      if (!spec?.balloon) return;
      const m = data?.cutout?.affine;
      const dx = point.x - tailDrag.startCanvas.x;
      const dy = point.y - tailDrag.startCanvas.y;
      let odx = dx;
      let ody = dy;
      if (m) {
        const det = m.a * m.d - m.b * m.c || 1;
        odx = (m.d * dx - m.c * dy) / det;
        ody = (-m.b * dx + m.a * dy) / det;
      }
      const lobes = balloonLobes(spec);
      const lobe = lobes[tailDrag.lobeIndex + 1];
      if (!lobe) return;
      // Apex-only drag (keim 2026-12-28): the tail tip
      // follows the finger delta; base midpoint and base
      // length stay as recorded.
      const tail =
        tailDrag.apexOnly && tailDrag.apex0 && lobe.tail
          ? {
              ...lobe.tail,
              x: tailDrag.apex0.x + odx,
              y: tailDrag.apex0.y + ody,
            }
          : tailFromDrag(lobe, tailDrag.startSpec, {
              x: tailDrag.startSpec.x + odx,
              y: tailDrag.startSpec.y + ody,
            });
      if (!tail) return;
      if (tailDrag.lobeIndex < 0) {
        updateActiveTextLayer({ balloon: { ...spec.balloon, tail } });
      } else {
        const extras = (spec.extraBalloons ?? []).map((b, i) =>
          i === tailDrag.lobeIndex ? { ...b, tail } : b,
        );
        updateActiveTextLayer({ extraBalloons: extras });
      }
      renderDrawBBoxOverlay();
      return;
    }
    // Plain-text item drag (keim 2026-12-29): canvas
    // delta -> spec delta through the inverse cutout
    // rotation, as balloon lettering.
    const tid = textItemDragRef.current;
    if (tid && tid.pointerId === e.pointerId) {
      if (!tid.active) {
        const moved =
          Math.hypot(point.x - tid.startCanvas.x, point.y - tid.startCanvas.y) /
          (point.scale || 1);
        if (moved <= DRAG_ARM_PX) return;
        tid.active = true;
        cropTapRef.current = null;
      }
      const data = drawLayerDataRef.current.get(drawActiveLayerRef.current);
      const spec = data?.text;
      if (!spec) return;
      const m = data?.cutout?.affine;
      const dx = point.x - tid.startCanvas.x;
      const dy = point.y - tid.startCanvas.y;
      let odx = dx;
      let ody = dy;
      if (m) {
        const det = m.a * m.d - m.b * m.c || 1;
        odx = (m.d * dx - m.c * dy) / det;
        ody = (-m.b * dx + m.a * dy) / det;
      }
      // Guideline detent (keim 2026-12-31): the text
      // anchor catches on the guideline point's x / y
      // lines (canvas space, 20 display px band).
      const rawAnchor = { x: tid.x0 + odx, y: tid.y0 + ody };
      const startAnchorCanvas = textSpecToCanvas({
        x: tid.x0, y: tid.y0,
      });
      const rawAnchorCanvas = textSpecToCanvas(rawAnchor);
      let anchor = rawAnchor;
      if (startAnchorCanvas && rawAnchorCanvas) {
        const guide = useProcessStore.getState().drawGuidelinePoint;
        const caught = detentGuidelinePoint(
          rawAnchorCanvas,
          startAnchorCanvas,
          guide,
          LETTERING_DETENT_BAND_PX * (point.scale || 1),
        );
        const back = canvasToTextSpec(caught);
        if (back) anchor = back;
      }
      updateActiveTextLayer({
        x: Math.round(anchor.x),
        y: Math.round(anchor.y),
      });
      renderDrawBBoxOverlay();
      return;
    }
    // Balloon lettering drag (inside the frame): canvas
    // delta -> spec
    // offset delta through the inverse cutout rotation, so
    // the lettering follows the finger even when rotated.
    const btd = balloonTextDragRef.current;
    if (btd && btd.pointerId === e.pointerId) {
      if (!btd.active) {
        const moved =
          Math.hypot(point.x - btd.start.x, point.y - btd.start.y) /
          (point.scale || 1);
        if (moved <= DRAG_ARM_PX) return;
        btd.active = true;
        cropTapRef.current = null;
      }
      const data = drawLayerDataRef.current.get(
        drawActiveLayerRef.current,
      );
      const spec = data?.text;
      if (!spec) return;
      const m = data?.cutout?.affine;
      const dx = point.x - btd.start.x;
      // Drag point is always 20 display px below the text
      // bbox bottom edge, wherever the drag started
      // (keim 2026-12-30): the full shift applies as soon
      // as the drag arms, with no easing toward it.
      const dy = point.y - btd.start.y + btd.shiftY;
      let odx = dx;
      let ody = dy;
      if (m) {
        const det = m.a * m.d - m.b * m.c || 1;
        odx = (m.d * dx - m.c * dy) / det;
        ody = (-m.b * dx + m.a * dy) / det;
      }
      // Detent at relative position 0,0 (keim
      // 2026-12-30): not a snap — the layer image-edge
      // catch. The raw offset at drag start includes
      // the drag-point shift, so the catch arms from
      // that side; crossing 0 parks on 0 for the
      // 20-display-px band (the drag point slides and
      // may drift), past it the lettering trails.
      let sdx = 0;
      let sdy = btd.shiftY;
      if (m) {
        const det = m.a * m.d - m.b * m.c || 1;
        sdx = (-m.c * btd.shiftY) / det;
        sdy = (m.a * btd.shiftY) / det;
      }
      const detented = detentLetteringOffset(
        Math.round(btd.offsetX0 + odx),
        Math.round(btd.offsetY0 + ody),
        btd.offsetX0 + sdx,
        btd.offsetY0 + sdy,
        LETTERING_DETENT_BAND_PX * (point.scale || 1),
      );
      updateLobeParams(btd.lobeIndex, {
        ...lobeParams(spec, btd.lobeIndex),
        ...detented,
      });
      renderDrawBBoxOverlay();
      return;
    }
    // Move mode: a bbox drag in progress.
    const drag = cropDragRef.current;
    if (drag && drag.pointerId === e.pointerId) {
      if (!drag.active) {
        // A move drag arms only past the tap threshold.
        const moved =
          Math.hypot(point.x - drag.start.x, point.y - drag.start.y) /
          (point.scale || 1);
        if (moved <= DRAG_ARM_PX) return;
        if (!armCropDrag(drag)) {
          cropDragRef.current = null;
          return;
        }
        cropTapRef.current = null;
      }
      applyCropDrag(drag, point);
      return;
    }
    // Selection mode: a point drag in progress.
    const pd = cropPointDragRef.current;
    if (pd && pd.pointerId === e.pointerId) {
      if (!pd.active) {
        const moved =
          Math.hypot(point.x - pd.start.x, point.y - pd.start.y) /
          (point.scale || 1);
        if (moved <= DRAG_ARM_PX) return;
        pd.active = true;
        cropTapRef.current = null;
        // Dragging a point reopens a closed selection's shape
        // editing in place: it stays closed, its usable flag
        // follows the new shape.
        cropRectDragRef.current = null;
      }
      const pts = cropPointsRef.current;
      if (pd.index < pts.length) {
        const rawPt = {
          x: point.x + (pd.grab.x - pd.start.x),
          y: point.y + (pd.grab.y - pd.start.y),
        };
        // The dragged vertex itself catches on the image
        // edges (keim, 2026-12-09), judged by the vertex.
        const cvsP = drawCurrentRef.current;
        if (cvsP) {
          // Detent lines are the panel bbox (keim
          // 2026-12-26), same as layer drags.
          const bb = panelBBox();
          const band = 20 * (point.scale || 1);
          rawPt.x = detentPointAxis(rawPt.x, pd.grab.x, bb.maxX, band, bb.minX);
          rawPt.y = detentPointAxis(rawPt.y, pd.grab.y, bb.maxY, band, bb.minY);
        }
        pts[pd.index] = clampToPanelBBox(rawPt);
        if (cropClosedRef.current) updateCropUsable();
        renderCropOverlay();
      }
      return;
    }
    // Selection mode: a selection-move drag in progress (the
    // whole closed selection translates with the pointer).
    const md = cropMoveDragRef.current;
    if (md && md.pointerId === e.pointerId) {
      if (!md.active) {
        const moved =
          Math.hypot(point.x - md.start.x, point.y - md.start.y) /
          (point.scale || 1);
        if (moved <= DRAG_ARM_PX) return;
        md.active = true;
        cropTapRef.current = null;
        cropRectDragRef.current = null;
      }
      let dx = point.x - md.start.x;
      let dy = point.y - md.start.y;
      // The whole selection catches on the image edges,
      // judged by its bounding box — the same mapping as
      // a layer move drag (keim, 2026-12-09).
      const cvsM = drawCurrentRef.current;
      if (cvsM && md.snapshotPoints.length > 0) {
        const band = 20 * (point.scale || 1);
        const fitTol = 4 * (point.scale || 1);
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (const p of md.snapshotPoints) {
          if (p.x < minX) minX = p.x;
          if (p.y < minY) minY = p.y;
          if (p.x > maxX) maxX = p.x;
          if (p.y > maxY) maxY = p.y;
        }
        const bb = panelBBox();
        dx = detentTranslation(dx, minX, maxX, bb.maxX, band, fitTol, bb.minX);
        dy = detentTranslation(dy, minY, maxY, bb.maxY, band, fitTol, bb.minY);
        // The selection stays inside the panel bbox (keim
        // 2026-12-26); widen the frame in the manga pane to
        // select further out.
        dx = Math.min(bb.maxX - maxX, Math.max(bb.minX - minX, dx));
        dy = Math.min(bb.maxY - maxY, Math.max(bb.minY - minY, dy));
      }
      cropPointsRef.current = md.snapshotPoints.map((p) => ({
        x: p.x + dx,
        y: p.y + dy,
      }));
      renderCropOverlay();
      return;
    }
    // Selection mode: a rectangle drag in progress.
    const rd = cropRectDragRef.current;
    if (rd && rd.pointerId === e.pointerId) {
      if (!rd.active) {
        const moved =
          Math.hypot(point.x - rd.start.x, point.y - rd.start.y) /
          (point.scale || 1);
        if (moved <= DRAG_ARM_PX) return;
        rd.active = true;
        cropTapRef.current = null;
        // Starting the rectangle resets the points in place
        // — and replaces a mask selection (the two are
        // mutually exclusive; the mask survives in the
        // snapshot until the drag settles).
        cropMaskRef.current = null;
        cropClosedRef.current = false;
        setCropClosed(false);
        setCropUsable(false);
      }
      cropPointsRef.current = rectSelectionPoints(
        clampToPanelBBox(rd.start),
        clampToPanelBBox(point),
      );
      renderCropOverlay();
      return;
    }
    // A tap candidate dies on real movement (the cases above
    // have already claimed every drag this press can become).
    const tap = cropTapRef.current;
    if (!tap || tap.pointerId !== e.pointerId) return;
    if (
      Math.hypot(point.x - tap.point.x, point.y - tap.point.y) /
        (tap.point.scale || 1) >
        12
    ) {
      cropTapRef.current = null;
    }
  }

function onCropPointerUp(e: ReactPointerEvent<HTMLElement>) {
    cropPointersRef.current.delete(e.pointerId);
    if (guidelineDragRef.current?.pointerId === e.pointerId) {
      guidelineDragRef.current = null;
      cropTapRef.current = null;
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      return;
    }
    // Text eyedropper settle (keim 2026-12-31):
    // releasing ends it with the last sampled colors
    // already applied; no tap edit opens. An armed
    // but unfired press just disarms.
    const textEyeUp = textEyedropperRef.current;
    if (textEyeUp && textEyeUp.pointerId === e.pointerId) {
      const wasActive = textEyeUp.active;
      endTextEyedropper();
      if (wasActive) {
        cropTapRef.current = null;
        textItemDragRef.current = null;
        balloonTextDragRef.current = null;
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
        return;
      }
    }
    const release = () => {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    };
    // Balloon フキダシ tool lobe drag settle: the move /
    // resize is already live in the spec; a tap does
    // nothing here (inside tap edit is the lettering
    // drag settle below).
    const lobeUp = balloonLobeDragRef.current;
    if (lobeUp && lobeUp.pointerId === e.pointerId) {
      balloonLobeDragRef.current = null;
      cropTapRef.current = null;
      release();
      void lobeUp;
      return;
    }
    // Balloon フキダシ tool add settle (keim 2026-12-28):
    // generation is drag-only — a drag already placed the
    // new balloon live; a tap outside adds nothing.
    const addUp = balloonAddDragRef.current;
    if (addUp && addUp.pointerId === e.pointerId) {
      balloonAddDragRef.current = null;
      cropTapRef.current = null;
      release();
      return;
    }
    // Balloon しっぽ tool drag settle: the tail is already
    // live in the spec. A tap on the balloon removes its
    // tail, and dropping the tip inside the balloon does
    // too (keim 2026-12-30). A tap on an outside tip
    // point keeps the tail.
    const tailUp = balloonTailDragRef.current;
    if (tailUp && tailUp.pointerId === e.pointerId) {
      balloonTailDragRef.current = null;
      cropTapRef.current = null;
      release();
      const spec = drawLayerDataRef.current.get(
        drawActiveLayerRef.current,
      )?.text;
      if (spec?.balloon && !activeLayerLocked()) {
        const settled = tailUp.active || tailUp.apexOnly
          ? balloonTailDropSettled(spec, tailUp.lobeIndex)
          : balloonTailRemoved(spec, tailUp.lobeIndex);
        if (settled !== spec) {
          applyBalloonSpec(settled);
          renderDrawBBoxOverlay();
        }
      }
      return;
    }
    // Plain-text item drag settle (keim 2026-12-29): a
    // tap inside opens that text's edit; an add drag
    // opens the new text's edit; a move drag just lands.
    const tidUp = textItemDragRef.current;
    if (tidUp && tidUp.pointerId === e.pointerId) {
      textItemDragRef.current = null;
      cropTapRef.current = null;
      release();
      if (!activeLayerLocked()) {
        if (!tidUp.active && textPressWasSelectedRef.current?.wasSelected) {
          setDrawBalloonLobeIndex(tidUp.itemIndex);
          setDrawTextEditOpen(true);
        }
      }
      return;
    }
    // Balloon lettering drag settle: a tap (never
    // armed) opens the text input, as in フキダシ mode.
    const btd = balloonTextDragRef.current;
    if (btd && btd.pointerId === e.pointerId) {
      balloonTextDragRef.current = null;
      cropTapRef.current = null;
      release();
      if (!btd.active && !activeLayerLocked() &&
          textPressWasSelectedRef.current?.wasSelected) {
        setDrawTextEditOpen(true);
      }
      return;
    }
    // Move mode: settle a bbox drag.
    const drag = cropDragRef.current;
    if (drag && drag.pointerId === e.pointerId) {
      cropDragRef.current = null;
      release();
      if (!drag.active && drawTextTransformActive() && !activeLayerLocked()) {
        cropTapRef.current = null;
        // Balloon layer (keim 2026-12-28): only a tap
        // inside a balloon opens that balloon's text
        // edit; a handle tap or a tap on empty frame area
        // does not. Plain text / balloon-none keeps the
        // tap edit.
        const spec = drawLayerDataRef.current.get(
          drawActiveLayerRef.current,
        )?.text;
        if (spec && spec.variant !== "text" && spec.balloon) {
          const startSpec = canvasToTextSpec(drag.start);
          const lobeIndex =
            startSpec != null ? lobeIndexAt(spec, startSpec) : null;
          if (lobeIndex != null && drag.kind === "move" &&
              textPressWasSelectedRef.current?.wasSelected) {
            setDrawBalloonLobeIndex(lobeIndex);
            setDrawTextEditOpen(true);
          }
        } else if (textPressWasSelectedRef.current?.wasSelected) {
          // A vertex / rotation zone tap does not edit
          // (judgment, like the balloon vertex tap).
          setDrawTextEditOpen(true);
        }
        return;
      }
      cropTapRef.current = null;
      if (drag.active) {
        markProcessModified();
        // Font size changed by layer enlargement (keim
        // 2026-12-30) is a size setting change, so it
        // becomes the last-used text size like the
        // slider does (judgment).
        const settledText = drawLayerDataRef.current.get(
          drawActiveLayerRef.current,
        )?.text;
        if (
          settledText?.variant === "text" &&
          drag.textSpec0?.variant === "text" &&
          settledText.params.fontSize !==
            drag.textSpec0.params.fontSize
        ) {
          recordLastTextSettings({
            fontFamily: settledText.params.fontFamily,
            fontSize: settledText.params.fontSize,
            color: settledText.params.color,
            outline:
              settledText.outline ??
              { ...DEFAULT_TEXT_OUTLINE_EFFECT },
            letterSpacing: settledText.params.letterSpacing ?? 0,
            lineHeight: settledText.params.lineHeight,
          });
        }
        // The transformed pixels and the live bbox are
        // already in place; settle the layer bookkeeping.
        // A cutout drag also writes its final affine back to
        // the layer record (the layer stays parametric).
        if (drag.affine0 && drag.affine) {
          const data = drawLayerDataRef.current.get(
            drawActiveLayerRef.current,
          );
          if (data?.cutout) data.cutout.affine = drag.affine;
          else if (
            data && (data.gradient || data.effect || data.stamp) &&
            drag.stampPlacementIndex === undefined
          )
            data.affine = drag.affine;
          if (data?.stamp && drag.stampPlacementIndex !== undefined) {
            syncStampRect(drawActiveLayerRef.current);
            drawBBoxRef.current = data.bbox;
          }
        }
        noteActiveDrawLayerPainted();
        renderDrawBBoxOverlay();
      }
      return;
    }
    // Selection mode: settle a point drag (the point already
    // sits at its new position; a closed selection stays
    // closed and usable follows its shape).
    const pd = cropPointDragRef.current;
    if (pd && pd.pointerId === e.pointerId) {
      cropPointDragRef.current = null;
      release();
      if (pd.active) {
        cropTapRef.current = null;
        return;
      }
      // An unarmed point candidate was just a tap near that
      // point: fall through to the tap registration.
    }
    // Selection mode: settle a selection-move drag (the
    // points already sit at their moved positions; the
    // selection stays closed and usable follows its shape).
    const md = cropMoveDragRef.current;
    if (md && md.pointerId === e.pointerId) {
      cropMoveDragRef.current = null;
      release();
      if (md.active) {
        cropTapRef.current = null;
        updateCropUsable();
        renderCropOverlay();
        return;
      }
      // An unarmed move candidate was just a tap inside the
      // selection: fall through to the tap registration.
    }
    // Selection mode: dropping a rectangle drag confirms the
    // rectangle as the selection.
    const rd = cropRectDragRef.current;
    if (rd && rd.pointerId === e.pointerId) {
      cropRectDragRef.current = null;
      release();
      if (rd.active) {
        cropTapRef.current = null;
        cropClosedRef.current = true;
        setCropClosed(true);
        updateCropUsable();
        renderCropOverlay();
        return;
      }
      // An unarmed rectangle candidate was just a tap: fall
      // through to the tap registration.
    }
    const tap = cropTapRef.current;
    cropTapRef.current = null;
    release();
    if (tap && tap.pointerId === e.pointerId) {
      if (drawTextTransformActive()) {
        // Balloon layer (keim 2026-12-28): a tap outside
        // every balloon never reaches here as an edit
        // (フキダシ tool adds a balloon, しっぽ does
        // nothing); only an inside tap edits.
        const spec = drawLayerDataRef.current.get(
          drawActiveLayerRef.current,
        )?.text;
        if (spec && spec.variant !== "text" && spec.balloon) {
          const startSpec = canvasToTextSpec(tap.point);
          const lobeIndex =
            startSpec != null ? lobeIndexAt(spec, startSpec) : null;
          if (lobeIndex != null && !activeLayerLocked() &&
              textPressWasSelectedRef.current?.wasSelected) {
            setDrawBalloonLobeIndex(lobeIndex);
            setDrawTextEditOpen(true);
          }
        } else if (!activeLayerLocked() &&
            textPressWasSelectedRef.current?.wasSelected) {
          setDrawTextEditOpen(true);
        }
      } else registerCropTap(tap.point);
    }
  }

function onCropPointerCancel(e: ReactPointerEvent<HTMLElement>) {
    cropPointersRef.current.delete(e.pointerId);
    if (textEyedropperRef.current?.pointerId === e.pointerId) {
      endTextEyedropper();
    }
    if (textPressWasSelectedRef.current?.pointerId === e.pointerId) {
      textPressWasSelectedRef.current = null;
    }
    if (balloonTextDragRef.current?.pointerId === e.pointerId) {
      balloonTextDragRef.current = null;
    }
    if (balloonLobeDragRef.current?.pointerId === e.pointerId) {
      cancelBalloonLobeDrag();
    }
    if (balloonTailDragRef.current?.pointerId === e.pointerId) {
      cancelBalloonTailDrag();
    }
    if (balloonAddDragRef.current?.pointerId === e.pointerId) {
      cancelBalloonAddDrag();
    }
    if (textItemDragRef.current?.pointerId === e.pointerId) {
      cancelTextItemDrag();
    }
    const drag = cropDragRef.current;
    if (drag && drag.pointerId === e.pointerId) {
      if (drag.active) cancelCropDrag();
      else cropDragRef.current = null;
    }
    if (cropPointDragRef.current?.pointerId === e.pointerId) {
      // A cancelled point drag leaves the point where the
      // drag had taken it (only layer pixels roll back).
      cropPointDragRef.current = null;
    }
    const md = cropMoveDragRef.current;
    if (md && md.pointerId === e.pointerId) {
      if (md.active) cancelCropMoveDrag();
      else cropMoveDragRef.current = null;
    }
    const rd = cropRectDragRef.current;
    if (rd && rd.pointerId === e.pointerId) {
      if (rd.active) cancelCropRectDrag();
      else cropRectDragRef.current = null;
    }
    if (cropTapRef.current?.pointerId === e.pointerId) {
      cropTapRef.current = null;
    }
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  }

const anyProcessToolOpen = () =>
    drawOpen ||
    toneOpen ||
    filterOpen ||
    layerOpen ||
    cropOpen ||
    inpaintOpen ||
    downloadOpen;

const clearProcessTapWait = () => {
    if (processTapTimerRef.current != null) {
      clearTimeout(processTapTimerRef.current);
      processTapTimerRef.current = null;
    }
    processTapDoneRef.current = null;
  };

const finishProcessTap = () => {
    clearProcessTapWait();
    if (anyProcessToolOpen()) return;
    // A manga panel edit returns to the manga pane with
    // no dialog, same as its back button (keim
    // 2026-12-23).
    if (deps.isMangaPanelEdit?.()) {
      deps.openMangaPane();
    } else if (processModifiedRef.current) {
      // Same save guard as the back button (keim
      // 2026-12-10): a modifying visit asks first instead
      // of leaving.
      setExitConfirmOpen(true);
    } else {
      window.history.back();
    }
  };

function onProcessAreaClick(e: React.MouseEvent<HTMLDivElement>) {
    const done = processTapDoneRef.current;
    if (!done) return;
    if (Date.now() - done.at > 1000) {
      clearProcessTapWait();
      return;
    }
    if (Math.hypot(e.clientX - done.x, e.clientY - done.y) > 24) return;
    finishProcessTap();
  }

function onProcessAreaPointerDown(e: ReactPointerEvent<HTMLDivElement>) {
    processZoom.handlers.onPointerDown(e);
    // A new press supersedes any tap still waiting for its
    // click.
    clearProcessTapWait();
    if (!anyProcessToolOpen() && e.isPrimary && e.button === 0 && processTapRef.current == null) {
      processTapRef.current = {
        pointerId: e.pointerId,
        x: e.clientX,
        y: e.clientY,
      };
    } else {
      // A second pointer (pinch) or a press while a tool is
      // open is never a tap.
      processTapRef.current = null;
    }
    if (e.target !== e.currentTarget) return;
    if (dofOpen) {
      onDofPointerDown(e);
      return;
    }
    if (cropOpen || layerOpen || inpaintOpen || (filterOpen && !filterFunc) || drawTextTransformActive()) onCropPointerDown(e);
    else onDrawPointerDown(e);
  }

function onProcessAreaPointerMove(e: ReactPointerEvent<HTMLDivElement>) {
    processZoom.handlers.onPointerMove(e);
    const tap = processTapRef.current;
    if (
      tap &&
      e.pointerId === tap.pointerId &&
      Math.hypot(e.clientX - tap.x, e.clientY - tap.y) > 12
    ) {
      processTapRef.current = null;
    }
    if (e.target !== e.currentTarget) return;
    if (dofOpen) {
      onDofPointerMove(e);
      return;
    }
    if (cropOpen || layerOpen || inpaintOpen || (filterOpen && !filterFunc) || drawTextTransformActive()) onCropPointerMove(e);
    else onDrawPointerMove(e);
  }

function onProcessAreaPointerUp(e: ReactPointerEvent<HTMLDivElement>) {
    processZoom.handlers.onPointerUp(e);
    const tap = processTapRef.current;
    if (tap && e.pointerId === tap.pointerId) {
      processTapRef.current = null;
      if (!anyProcessToolOpen()) {
        // The tap completed; its click (handled by
        // onProcessAreaClick) carries out the navigation.
        // The timer is a fallback for environments where
        // the click never arrives (a canceled pointer-down
        // can suppress the compatibility mouse events).
        processTapDoneRef.current = {
          x: e.clientX,
          y: e.clientY,
          at: Date.now(),
        };
        if (processTapTimerRef.current != null) {
          clearTimeout(processTapTimerRef.current);
        }
        processTapTimerRef.current = setTimeout(finishProcessTap, 350);
      }
    }
    if (e.target !== e.currentTarget) return;
    if (dofOpen) {
      onDofPointerUp(e);
      return;
    }
    if (cropOpen || layerOpen || inpaintOpen || (filterOpen && !filterFunc) || drawTextTransformActive()) onCropPointerUp(e);
    else onDrawPointerUp(e);
  }

function onProcessAreaPointerCancel(e: ReactPointerEvent<HTMLDivElement>) {
    processZoom.handlers.onPointerCancel(e);
    if (processTapRef.current?.pointerId === e.pointerId) {
      processTapRef.current = null;
    }
    if (e.target !== e.currentTarget) return;
    if (dofOpen) {
      onDofPointerCancel();
      return;
    }
    if (cropOpen || layerOpen || inpaintOpen || (filterOpen && !filterFunc) || drawTextTransformActive()) onCropPointerCancel(e);
    else onDrawPointerCancel(e);
  }

function eraseCropRegion() {
    const canvas = drawCurrentRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const maskSel = cropMaskRef.current;
    if (maskSel && cropPointsRef.current.length === 0) {
      // destination-out erases in proportion to the mask's
      // alpha, so a soft mask erases softly.
      ctx.globalCompositeOperation = "destination-out";
      ctx.drawImage(maskSel.image, maskSel.x, maskSel.y);
      ctx.globalCompositeOperation = "source-over";
      noteActiveDrawLayerPainted();
      return;
    }
    if (cropPointsRef.current.length < 3) return;
    traceCropPath(ctx, cropPointsRef.current, 0, 0);
    ctx.globalCompositeOperation = "destination-out";
    ctx.fillStyle = "#000000";
    ctx.fill();
    ctx.globalCompositeOperation = "source-over";
    noteActiveDrawLayerPainted();
  }

function doCropCut() {
    if (!cropClosedRef.current || activeLayerLocked()) return;
    const stored = extractCropStored();
    if (!stored) return;
    drawClipboardRef.current = {
      stored,
      sourceIdentity: drawSourceRef.current ?? "none",
    };
    setHasDrawClipboard(true);
    // Erasing pixels from the active layer rasterizes it
    // first if it is a cutout layer.
    rasterizeActiveCutout();
    eraseCropRegion();
    markProcessModified();
    clearCropSelection();
  }

function doCropCopy() {
    if (!cropClosedRef.current) return;
    const stored = extractCropStored();
    if (!stored) return;
    drawClipboardRef.current = {
      stored,
      sourceIdentity: drawSourceRef.current ?? "none",
    };
    setHasDrawClipboard(true);
    clearCropSelection();
  }

function doMaskSeparate() {
    if (!cropClosedRef.current) return;
    if (drawLayerOrderRef.current.length >= DRAW_LAYER_MAX) return;
    const stored = extractSelectionMaskStored();
    if (!stored) return;
    // The separated mask layer starts at 55% alpha (keim
    // 2026-12-13) so the image stays visible through it.
    if (!insertStoredLayerAboveActive(stored, 55)) return;
    markProcessModified();
    clearCropSelection();
    selectProcessTool("layer");
  }

function doMaskMerge() {
    if (activeLayerLocked()) return;
    const order = drawLayerOrderRef.current;
    const idx = order.indexOf(drawActiveLayerRef.current);
    if (idx <= 0) return;
    // Mask merge deletes the active layer into a selection
    // over the layer below, so a locked layer below blocks
    // it from the layer above (keim 2026-12-26), matching
    // mergeDrawLayerDown.
    const belowId = order[idx - 1] as number;
    if (drawLayerDataRef.current.get(belowId)?.locked) return;
    const rendered = renderActiveLayerCanvas();
    if (!rendered) return;
    const white = document.createElement("canvas");
    white.width = rendered.width;
    white.height = rendered.height;
    const wctx = white.getContext("2d");
    if (!wctx) return;
    wctx.drawImage(rendered, 0, 0);
    wctx.globalCompositeOperation = "source-in";
    wctx.fillStyle = "#ffffff";
    wctx.fillRect(0, 0, white.width, white.height);
    wctx.globalCompositeOperation = "source-over";
    const stored = storedFromAlphaCanvas(white);
    if (!stored) return;
    deleteDrawLayer(drawActiveLayerRef.current);
    cropPointsRef.current = [];
    cropMaskRef.current = stored;
    cropClosedRef.current = true;
    setCropClosed(true);
    setCropUsable(true);
    selectProcessTool("crop");
    renderCropOverlay();
  }

function doCropPaste(): boolean {
    const clip = drawClipboardRef.current;
    if (!clip) return false;
    const order = drawLayerOrderRef.current;
    if (order.length >= DRAW_LAYER_MAX) return false;
    if (drawDrawingRef.current) cancelDrawStrokeForPinch();
    stashActiveDrawLayer();
    const image = document.createElement("canvas");
    image.width = clip.stored.w;
    image.height = clip.stored.h;
    const ictx = image.getContext("2d");
    if (!ictx) return false;
    ictx.drawImage(clip.stored.image, 0, 0);
    // Paste creates a CUTOUT layer holding the clipboard
    // bitmap whole (keim 2026-12-12): pasting from another
    // image can overflow the frame, and a raster layer
    // would clip the overflow away on stash. Position: the
    // original spot when the clipboard came from THIS
    // image; centered on the panel bbox when it came
    // from a different image (keim, 2026-12-04).
    const canvas = drawCurrentRef.current;
    const sameImage =
      clip.sourceIdentity === (drawSourceRef.current ?? "none");
    const cutout: DrawCutout = {
      image,
      x:
        sameImage || !canvas
          ? clip.stored.x
          : panelRect().x +
            Math.round((panelRect().w - clip.stored.w) / 2),
      y:
        sameImage || !canvas
          ? clip.stored.y
          : panelRect().y +
            Math.round((panelRect().h - clip.stored.h) / 2),
      affine: affineIdentity(),
    };
    if (!insertCutoutLayerAboveActive(cutout)) return false;
    markProcessModified();
    return true;
  }

const AUTO_SELECT_MODELS: { id: string; label: string }[] = [
    { id: "birefnet-general", label: "最高品質" },
    { id: "birefnet-general-lite", label: "高品質高速" },
    { id: "u2net", label: "標準" },
    { id: "isnet-general-use", label: "標準" },
    { id: "silueta", label: "軽量高速" },
    { id: "u2net_human_seg", label: "人物特化" },
    { id: "isnet-anime", label: "アニメ特化" },
  ];

function doAutoSelect(model: string) {
    const src = drawCurrentRef.current;
    if (!src || removeBg.isPending) return;
    setAutoSelectOpen(false);
    // Send a downscaled JPEG copy, not the full-size PNG
    // (same fix as estimateDepth, 2026-12-02): the PNG of a
    // photo is several MB of base64 and the phone-to-host
    // tunnel leg dominated the wait. Every rembg model
    // internally works at 1024 px or less (u2net family
    // 320, birefnet/isnet 1024), so capping the send at
    // 1024 px on the long edge loses nothing; JPEG goes
    // over a white background because the layer canvas can
    // carry alpha. The returned mask is stretched back to
    // the full source size on arrival.
    // Payload is the panel bbox crop (keim 2026-12-26),
    // never the capacity canvas.
    const rect = panelRect();
    autoSelectRectRef.current = rect;
    const sendScale = Math.min(1, 1024 / Math.max(rect.w, rect.h));
    const send = document.createElement("canvas");
    send.width = Math.max(1, Math.round(rect.w * sendScale));
    send.height = Math.max(1, Math.round(rect.h * sendScale));
    const sendCtx = send.getContext("2d");
    if (!sendCtx) return;
    sendCtx.fillStyle = "#ffffff";
    sendCtx.fillRect(0, 0, send.width, send.height);
    sendCtx.drawImage(src, rect.x, rect.y, rect.w, rect.h, 0, 0, send.width, send.height);
    const url = send.toDataURL("image/jpeg", 0.85);
    removeBg.mutate({
      imageBase64: url.slice(url.indexOf(",") + 1),
      model,
    });
  }

function moveDofFocalTo(e: { clientX: number; clientY: number }) {
    const point = drawPointFromEvent(e);
    const disp = drawCurrentRef.current;
    if (!point || !disp) return;
    const bb = panelBBox();
    if (point.x < bb.minX || point.y < bb.minY || point.x >= bb.maxX || point.y >= bb.maxY) return;
    setDofFocalBoth({
      x: point.x,
      y: point.y,
      depth: sampleDofDepth(point.x, point.y),
    });
    renderDofOverlay();
  }

function onDofPointerDown(e: ReactPointerEvent<HTMLElement>) {
    if (!dofOpen || !e.isPrimary) return;
    if (dofDragRef.current) {
      // A second finger arrived: this is a pinch, not a drag.
      dofDragRef.current = null;
      return;
    }
    dofDragRef.current = { pointerId: e.pointerId };
    moveDofFocalTo(e);
  }

function onDofPointerMove(e: ReactPointerEvent<HTMLElement>) {
    const drag = dofDragRef.current;
    if (!dofOpen || !drag || drag.pointerId !== e.pointerId || !e.isPrimary) return;
    moveDofFocalTo(e);
  }

function onDofPointerUp(e: ReactPointerEvent<HTMLElement>) {
    const drag = dofDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    dofDragRef.current = null;
    moveDofFocalTo(e);
    updateDofPreview();
  }

function onDofPointerCancel() {
    dofDragRef.current = null;
  }

function updateDofPreview() {
    const src = dofSourceRef.current;
    if (!src || !dofDepthRef.current || !dofFocalRef.current) return;

    // Preview resolution (keim, 2026-12-02): full size up
    // to a 2048 px long edge, capped there for larger
    // images. (It started as a 512 px display-resolution
    // copy; the full-size experiment felt fine on the real
    // device, so the cap was widened to 2048.) The
    // recompute TIMING is the pointer-up one (focal target,
    // strength slider, session start).
    const scale = Math.min(1, 2048 / Math.max(src.width, src.height));
    const result = buildDofResultCanvas(scale);
    if (!result) return;
    // Depth is computed on the whole layer; the preview is
    // masked by the selection (keim 2026-12-10).
    applySelectionMask(result, src.width, src.height);
    dofPreviewResultRef.current = result;
    setDofPreviewDims({ w: result.width, h: result.height });
    setDofPreviewVersion((v) => v + 1);
  }

function renderActiveLayerCanvas(): HTMLCanvasElement | null {
    const cur = drawCurrentRef.current;
    if (!cur) return null;
    if (drawDrawingRef.current) cancelDrawStrokeForPinch();
    stashActiveDrawLayer();
    const data = drawLayerDataRef.current.get(drawActiveLayerRef.current);
    if (!data) return null;
    const out = document.createElement("canvas");
    out.width = cur.width;
    out.height = cur.height;
    const ctx = out.getContext("2d");
    if (!ctx) return null;
    drawInactiveLayerData(ctx, data);
    return out;
  }

function insertCutoutLayerAboveActive(cutout: DrawCutout): boolean {
    if (drawDrawingRef.current) cancelDrawStrokeForPinch();
    stashActiveDrawLayer();
    const order = drawLayerOrderRef.current;
    const activeIdx = order.indexOf(drawActiveLayerRef.current);
    const id = drawLayerSeqRef.current++;
    drawLayerDataRef.current.set(id, {
      stored: null,
      cutout,
      bbox: {
        minX: cutout.x,
        minY: cutout.y,
        maxX: cutout.x + cutout.image.width,
        maxY: cutout.y + cutout.image.height,
      },
      painted: true,
      visible: true,
      blend: "source-over",
      alpha: 100,
      outline: null,
      contentVersion: 0,
    });
    order.splice(activeIdx + 1, 0, id);
    drawActiveLayerRef.current = id;
    loadDrawLayerToCanvas(id);
    drawThumbsRef.current.set(id, makeDrawThumb());
    setDrawPainted(anyDrawLayerPainted());
    syncDrawLayerUI();
    rebuildDrawComposites();
    return true;
  }

function closeFilterSession() {
    closeDof();
    gradientDragRef.current = null;
    setGradientPoints(null);
    setInpaintFunc(null);
    if (inpaintResultRef.current) discardDrawPreview();
    inpaintResultRef.current = null;
    setInpaintHasResult(false);
    setOutpaintPreview(null);
    filterSourceRef.current = null;
    filterPreviewResultRef.current = null;
    setFilterPreviewDims(null);
    setFilterFunc(null);
    setFilterBypass(false);
    setInpaintDenoisePopupOpen(false);
  }

function buildToneResultCanvas(
    src: HTMLCanvasElement,
    scale: number,
    tv: {
      brightness: number;
      saturation: number;
      contrast: number;
      temperature: number;
    },
  ): HTMLCanvasElement | null {
    const w = Math.max(1, Math.round(src.width * scale));
    const h = Math.max(1, Math.round(src.height * scale));
    const out = document.createElement("canvas");
    out.width = w;
    out.height = h;
    const ctx = out.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(src, 0, 0, w, h);
    if (
      tv.brightness === 0 &&
      tv.saturation === 0 &&
      tv.contrast === 0 &&
      tv.temperature === 0
    ) {
      return out;
    }
    const img = ctx.getImageData(0, 0, w, h);
    const d = img.data;
    const fb = 1 + tv.brightness / 100;
    const fc = 1 + tv.contrast / 100;
    const s = 1 + tv.saturation / 100;
    const gains = temperatureGains(tv.temperature);
    const m00 = 0.213 + 0.787 * s;
    const m01 = 0.715 - 0.715 * s;
    const m02 = 0.072 - 0.072 * s;
    const m10 = 0.213 - 0.213 * s;
    const m11 = 0.715 + 0.285 * s;
    const m12 = 0.072 - 0.072 * s;
    const m20 = 0.213 - 0.213 * s;
    const m21 = 0.715 - 0.715 * s;
    const m22 = 0.072 + 0.928 * s;
    for (let i = 0; i < d.length; i += 4) {
      let r = (d[i] ?? 0) * fb;
      let g = (d[i + 1] ?? 0) * fb;
      let b = (d[i + 2] ?? 0) * fb;
      r = (r - 127.5) * fc + 127.5;
      g = (g - 127.5) * fc + 127.5;
      b = (b - 127.5) * fc + 127.5;
      const nr = r * m00 + g * m01 + b * m02;
      const ng = r * m10 + g * m11 + b * m12;
      const nb = r * m20 + g * m21 + b * m22;
      d[i] = nr * gains.r;
      d[i + 1] = ng * gains.g;
      d[i + 2] = nb * gains.b;
    }
    ctx.putImageData(img, 0, 0);
    return out;
  }

function boxBlurAxis(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    kernel: number,
    horizontal: boolean,
  ) {
    const k = Math.round(kernel);
    if (k <= 1) return;
    const img = ctx.getImageData(0, 0, w, h);
    const srcData = img.data;
    const out = new Uint8ClampedArray(srcData.length);
    const half = Math.floor(k / 2);
    const lines = horizontal ? h : w;
    const len = horizontal ? w : h;
    const idx = (line: number, pos: number) =>
      (horizontal ? line * w + pos : pos * w + line) * 4;
    for (let line = 0; line < lines; line++) {
      let sr = 0;
      let sg = 0;
      let sb = 0;
      let sa = 0;
      for (let j = -half; j < k - half; j++) {
        const p = Math.min(len - 1, Math.max(0, j));
        const i = idx(line, p);
        const a = srcData[i + 3] ?? 0;
        sr += (srcData[i] ?? 0) * a;
        sg += (srcData[i + 1] ?? 0) * a;
        sb += (srcData[i + 2] ?? 0) * a;
        sa += a;
      }
      for (let pos = 0; pos < len; pos++) {
        const i = idx(line, pos);
        if (sa > 0) {
          out[i] = sr / sa;
          out[i + 1] = sg / sa;
          out[i + 2] = sb / sa;
        }
        out[i + 3] = sa / k;
        const dropI = idx(line, Math.min(len - 1, Math.max(0, pos - half)));
        const addI = idx(
          line,
          Math.min(len - 1, Math.max(0, pos - half + k)),
        );
        const da = srcData[dropI + 3] ?? 0;
        sr -= (srcData[dropI] ?? 0) * da;
        sg -= (srcData[dropI + 1] ?? 0) * da;
        sb -= (srcData[dropI + 2] ?? 0) * da;
        sa -= da;
        const aa = srcData[addI + 3] ?? 0;
        sr += (srcData[addI] ?? 0) * aa;
        sg += (srcData[addI + 1] ?? 0) * aa;
        sb += (srcData[addI + 2] ?? 0) * aa;
        sa += aa;
      }
    }
    img.data.set(out);
    ctx.putImageData(img, 0, 0);
  }

function buildBlurResultCanvas(
    src: HTMLCanvasElement,
    scale: number,
    angleDeg: number,
    lenH: number,
    lenV: number,
  ): HTMLCanvasElement | null {
    const sw = Math.max(1, Math.round(src.width * scale));
    const sh = Math.max(1, Math.round(src.height * scale));
    const kh = lenH * scale;
    const kv = lenV * scale;
    const base = document.createElement("canvas");
    base.width = sw;
    base.height = sh;
    const bctx = base.getContext("2d");
    if (!bctx) return null;
    bctx.drawImage(src, 0, 0, sw, sh);
    if (Math.round(kh) <= 1 && Math.round(kv) <= 1) return base;
    const pad = Math.ceil(Math.max(kh, kv) / 2) + 2;
    const pw = sw + pad * 2;
    const ph = sh + pad * 2;
    const padded = document.createElement("canvas");
    padded.width = pw;
    padded.height = ph;
    const pctx = padded.getContext("2d");
    if (!pctx) return null;
    pctx.drawImage(base, pad, pad);
    // Edge strips and corners, stretched into the pad.
    pctx.drawImage(base, 0, 0, sw, 1, pad, 0, sw, pad);
    pctx.drawImage(base, 0, sh - 1, sw, 1, pad, pad + sh, sw, pad);
    pctx.drawImage(base, 0, 0, 1, sh, 0, pad, pad, sh);
    pctx.drawImage(base, sw - 1, 0, 1, sh, pad + sw, pad, pad, sh);
    pctx.drawImage(base, 0, 0, 1, 1, 0, 0, pad, pad);
    pctx.drawImage(base, sw - 1, 0, 1, 1, pad + sw, 0, pad, pad);
    pctx.drawImage(base, 0, sh - 1, 1, 1, 0, pad + sh, pad, pad);
    pctx.drawImage(base, sw - 1, sh - 1, 1, 1, pad + sw, pad + sh, pad, pad);
    const theta = (angleDeg * Math.PI) / 180;
    const cos = Math.abs(Math.cos(theta));
    const sin = Math.abs(Math.sin(theta));
    const rw = Math.max(1, Math.ceil(pw * cos + ph * sin));
    const rh = Math.max(1, Math.ceil(pw * sin + ph * cos));
    const rot = document.createElement("canvas");
    rot.width = rw;
    rot.height = rh;
    const rctx = rot.getContext("2d");
    if (!rctx) return null;
    rctx.translate(rw / 2, rh / 2);
    rctx.rotate(theta);
    rctx.drawImage(padded, -pw / 2, -ph / 2);
    boxBlurAxis(rctx, rw, rh, kh, true);
    boxBlurAxis(rctx, rw, rh, kv, false);
    const unrot = document.createElement("canvas");
    unrot.width = pw;
    unrot.height = ph;
    const uctx = unrot.getContext("2d");
    if (!uctx) return null;
    uctx.translate(pw / 2, ph / 2);
    uctx.rotate(-theta);
    uctx.drawImage(rot, -rw / 2, -rh / 2);
    const out = document.createElement("canvas");
    out.width = sw;
    out.height = sh;
    const octx = out.getContext("2d");
    if (!octx) return null;
    octx.drawImage(unrot, pad, pad, sw, sh, 0, 0, sw, sh);
    return out;
  }

function buildMosaicResultCanvas(
    src: HTMLCanvasElement,
    scale: number,
    blockPx: number,
  ): HTMLCanvasElement | null {
    const w = Math.max(1, Math.round(src.width * scale));
    const h = Math.max(1, Math.round(src.height * scale));
    const block = Math.max(1, Math.round(blockPx * scale));
    const work = document.createElement("canvas");
    work.width = w;
    work.height = h;
    const wctx = work.getContext("2d");
    if (!wctx) return null;
    wctx.drawImage(src, 0, 0, w, h);
    let img: ImageData;
    try {
      img = wctx.getImageData(0, 0, w, h);
    } catch {
      return null;
    }
    const px = img.data;
    const colSum = new Float64Array(w * 4);
    for (let by = 0; by < h; by += block) {
      colSum.fill(0);
      const yEnd = Math.min(h, by + block);
      for (let y = by; y < yEnd; y++) {
        let i = y * w * 4;
        for (let x = 0; x < w; x++, i += 4) {
          const a = px[i + 3]!;
          const o = x * 4;
          colSum[o] = colSum[o]! + px[i]! * a;
          colSum[o + 1] = colSum[o + 1]! + px[i + 1]! * a;
          colSum[o + 2] = colSum[o + 2]! + px[i + 2]! * a;
          colSum[o + 3] = colSum[o + 3]! + a;
        }
      }
      for (let bx = 0; bx < w; bx += block) {
        const xEnd = Math.min(w, bx + block);
        let sr = 0;
        let sg = 0;
        let sb = 0;
        let sa = 0;
        for (let x = bx; x < xEnd; x++) {
          const o = x * 4;
          sr += colSum[o]!;
          sg += colSum[o + 1]!;
          sb += colSum[o + 2]!;
          sa += colSum[o + 3]!;
        }
        const count = (xEnd - bx) * (yEnd - by);
        const A = Math.round(sa / count);
        let R = 0;
        let G = 0;
        let B = 0;
        if (sa > 0) {
          R = Math.round(sr / sa);
          G = Math.round(sg / sa);
          B = Math.round(sb / sa);
        }
        for (let y = by; y < yEnd; y++) {
          let i = (y * w + bx) * 4;
          for (let x = bx; x < xEnd; x++, i += 4) {
            px[i] = R;
            px[i + 1] = G;
            px[i + 2] = B;
            px[i + 3] = A;
          }
        }
      }
    }
    wctx.putImageData(img, 0, 0);
    return work;
  }

function hasUsableSelection(): boolean {
    if (cropMaskRef.current && cropPointsRef.current.length === 0) {
      return true;
    }
    if (!cropClosedRef.current || cropPointsRef.current.length < 3) {
      return false;
    }
    const bb = cropPolygonBBox(cropPointsRef.current);
    return bb.maxX - bb.minX > 0 && bb.maxY - bb.minY > 0;
  }

function ensureFilterSelection() {
    if (hasUsableSelection()) return;
    const cur = drawCurrentRef.current;
    if (!cur) return;
    cropMaskRef.current = null;
    // Default filter region = the whole panel bbox (keim
    // 2026-12-26). Out-of-bbox data is kept and may feed
    // convolution / averaging, but is never in scope.
    const bb = panelBBox();
    cropPointsRef.current = rectSelectionPoints(
      { x: bb.minX, y: bb.minY },
      { x: bb.maxX, y: bb.maxY },
    );
    cropClosedRef.current = true;
    setCropClosed(true);
    updateCropUsable();
    renderCropOverlay();
  }

function buildSelectionFilterCanvas(
    fn: "tone" | "blur" | "mosaic",
    scale: number,
    toneValues?: {
      brightness: number;
      saturation: number;
      contrast: number;
      temperature: number;
    },
    blurParams?: { hIdx: number; vIdx: number; angle: number },
    mosaicIdx?: number,
  ): HTMLCanvasElement | null {
    const src = filterSourceRef.current;
    if (!src) return null;
    const stored = extractSelectionMaskStored();
    if (!stored) return null;
    const expand =
      fn === "tone"
        ? 0
        : fn === "blur"
          ? Math.max(
              BLUR_PX_LIST[blurParams?.hIdx ?? blurHIdx] ?? 0,
              BLUR_PX_LIST[blurParams?.vIdx ?? blurVIdx] ?? 0,
            )
          : (MOSAIC_BLOCK_LIST[mosaicIdx ?? mosaicBlockIdx] ?? 16);
    const rx = Math.max(0, Math.floor(stored.x - expand));
    const ry = Math.max(0, Math.floor(stored.y - expand));
    const rx2 = Math.min(
      src.width,
      Math.ceil(stored.x + stored.w + expand),
    );
    const ry2 = Math.min(
      src.height,
      Math.ceil(stored.y + stored.h + expand),
    );
    if (rx2 <= rx || ry2 <= ry) return null;
    const crop = document.createElement("canvas");
    crop.width = rx2 - rx;
    crop.height = ry2 - ry;
    const cctx = crop.getContext("2d");
    if (!cctx) return null;
    cctx.drawImage(
      src,
      rx,
      ry,
      crop.width,
      crop.height,
      0,
      0,
      crop.width,
      crop.height,
    );
    const filtered =
      fn === "tone"
        ? buildToneResultCanvas(crop, scale, toneValues ?? filterTone)
        : fn === "blur"
          ? buildBlurResultCanvas(
              crop,
              scale,
              blurParams?.angle ?? blurAngle,
              BLUR_PX_LIST[blurParams?.hIdx ?? blurHIdx] ?? 0,
              BLUR_PX_LIST[blurParams?.vIdx ?? blurVIdx] ?? 0,
            )
          : buildMosaicResultCanvas(
              crop,
              scale,
              MOSAIC_BLOCK_LIST[mosaicIdx ?? mosaicBlockIdx] ?? 16,
            );
    if (!filtered) return null;
    const out = document.createElement("canvas");
    out.width = Math.max(1, Math.round(src.width * scale));
    out.height = Math.max(1, Math.round(src.height * scale));
    const octx = out.getContext("2d");
    if (!octx) return null;
    octx.drawImage(
      filtered,
      Math.round(rx * scale),
      Math.round(ry * scale),
    );
    if (!applySelectionMask(out, src.width, src.height)) return null;
    return out;
  }

function updateFilterPreview(
    fn: "tone" | "blur" | "mosaic",
    tv?: {
      brightness: number;
      saturation: number;
      contrast: number;
      temperature: number;
    },
  ) {
    const src = filterSourceRef.current;
    if (!src) return;
    let result: HTMLCanvasElement | null;
    if (fn === "tone") {
      const scale = Math.min(1, 1024 / Math.max(src.width, src.height));
      result = buildSelectionFilterCanvas("tone", scale, tv);
    } else if (fn === "blur") {
      publishBlurPreview(blurHIdx, blurVIdx, blurAngle);
      return;
    } else {
      publishMosaicPreview(mosaicBlockIdx);
      return;
    }
    if (!result) return;
    filterPreviewResultRef.current = result;
    setFilterPreviewDims({ w: result.width, h: result.height });
    setFilterPreviewVersion((v) => v + 1);
  }

function publishBlurPreview(hIdx: number, vIdx: number, angle: number) {
    const src = filterSourceRef.current;
    if (!src) return;
    const scale = Math.min(1, 2048 / Math.max(src.width, src.height));
    const result = buildSelectionFilterCanvas("blur", scale, undefined, {
      hIdx,
      vIdx,
      angle,
    });
    if (!result) return;
    filterPreviewResultRef.current = result;
    setFilterPreviewDims({ w: result.width, h: result.height });
    setFilterPreviewVersion((v) => v + 1);
  }

function publishMosaicPreview(idx: number) {
    const src = filterSourceRef.current;
    if (!src) return;
    const scale = Math.min(1, 2048 / Math.max(src.width, src.height));
    const result = buildSelectionFilterCanvas(
      "mosaic",
      scale,
      undefined,
      undefined,
      idx,
    );
    if (!result) return;
    filterPreviewResultRef.current = result;
    setFilterPreviewDims({ w: result.width, h: result.height });
    setFilterPreviewVersion((v) => v + 1);
  }

function resetFilterTone() {
    const zero = { brightness: 0, saturation: 0, contrast: 0, temperature: 0 };
    setFilterTone(zero);
    updateFilterPreview("tone", zero);
  }

function toggleBlurLink() {
    const next = !blurLinked;
    setBlurLinked(next);
    if (next) {
      setBlurVIdx(blurHIdx);
      publishBlurPreview(blurHIdx, blurHIdx, blurAngle);
    }
  }


// Alpha gradient filter (keim 2026-12-23): multiply the
// selected layer's alpha by a linear gradient between the
// black (0) and white (1) drag points, scoped by the
// selection like the other filters. Unlike tone/blur/
// mosaic the result is written back INTO the active layer
// on confirm — a patch layer above would leave the source
// visible through the faded area, defeating the fade.
function buildGradientResultCanvas(
    scale: number,
    points: GradientPoints,
  ): HTMLCanvasElement | null {
    const src = filterSourceRef.current;
    if (!src) return null;
    const w = Math.max(1, Math.round(src.width * scale));
    const h = Math.max(1, Math.round(src.height * scale));
    const out = document.createElement("canvas");
    out.width = w;
    out.height = h;
    const ctx = out.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(src, 0, 0, w, h);
    // Selection alpha at result resolution (white stored
    // image, alpha = selection).
    const stored = extractSelectionMaskStored();
    if (!stored) return null;
    const mask = document.createElement("canvas");
    mask.width = w;
    mask.height = h;
    const mctx = mask.getContext("2d");
    if (!mctx) return null;
    const kx = w / src.width;
    const ky = h / src.height;
    mctx.drawImage(
      stored.image,
      stored.x * kx,
      stored.y * ky,
      stored.w * kx,
      stored.h * ky,
    );
    let img: ImageData;
    let maskData: ImageData;
    try {
      img = ctx.getImageData(0, 0, w, h);
      maskData = mctx.getImageData(0, 0, w, h);
    } catch {
      return null;
    }
    const maskAlpha = new Uint8ClampedArray(w * h);
    for (let i = 0; i < w * h; i++) {
      maskAlpha[i] = maskData.data[i * 4 + 3] ?? 0;
    }
    applyGradientAlpha(
      img.data,
      w,
      h,
      { x: points.black.x * scale, y: points.black.y * scale },
      { x: points.white.x * scale, y: points.white.y * scale },
      maskAlpha,
    );
    ctx.putImageData(img, 0, 0);
    return out;
  }

function updateGradientPreview(points?: GradientPoints) {
    const src = filterSourceRef.current;
    const pts = points ?? useProcessStore.getState().gradientPoints;
    if (!src || !pts) return;
    const scale = Math.min(1, 1024 / Math.max(src.width, src.height));
    const result = buildGradientResultCanvas(scale, pts);
    if (!result) return;
    filterPreviewResultRef.current = result;
    setFilterPreviewDims({ w: result.width, h: result.height });
    setFilterPreviewVersion((v) => v + 1);
  }

// The two drag points on a screen-sized overlay: black
// disc with a white rim, white disc with a black rim
// (keim 2026-12-23), joined by a thin line. Display-px
// sized like the focus-depth focal circle.
function renderGradientOverlay() {
    const overlay = gradientOverlayRef.current;
    const area = processBoxRef.current;
    const disp = drawCurrentRef.current;
    if (!overlay || !area || !disp) return;
    const ctx = overlay.getContext("2d");
    if (!ctx) return;
    const aw = area.clientWidth;
    const ah = area.clientHeight;
    if (aw <= 0 || ah <= 0) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const pw = Math.round(aw * dpr);
    const ph = Math.round(ah * dpr);
    if (overlay.width !== pw || overlay.height !== ph) {
      overlay.width = pw;
      overlay.height = ph;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, aw, ah);
    const pts = useProcessStore.getState().gradientPoints;
    if (!pts || disp.width <= 0) return;
    const aRect = area.getBoundingClientRect();
    const cRect = disp.getBoundingClientRect();
    if (cRect.width <= 0) return;
    const toDisplay = (pt: { x: number; y: number }) => ({
      x: cRect.left - aRect.left + (pt.x / disp.width) * cRect.width,
      y: cRect.top - aRect.top + (pt.y / disp.height) * cRect.height,
    });
    const b = toDisplay(pts.black);
    const wpt = toDisplay(pts.white);
    ctx.beginPath();
    ctx.moveTo(b.x, b.y);
    ctx.lineTo(wpt.x, wpt.y);
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = "rgba(0, 0, 0, 0.55)";
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(b.x, b.y);
    ctx.lineTo(wpt.x, wpt.y);
    ctx.lineWidth = 0.75;
    ctx.strokeStyle = "rgba(255, 255, 255, 0.85)";
    ctx.stroke();
    const disc = (
      c: { x: number; y: number },
      fill: string,
      rim: string,
    ) => {
      ctx.beginPath();
      ctx.arc(c.x, c.y, 11, 0, Math.PI * 2);
      ctx.fillStyle = fill;
      ctx.fill();
      ctx.lineWidth = 2.5;
      ctx.strokeStyle = rim;
      ctx.stroke();
    };
    disc(b, "#000000", "#ffffff");
    disc(wpt, "#ffffff", "#000000");
  }

function moveGradientPointTo(e: { clientX: number; clientY: number }) {
    const drag = gradientDragRef.current;
    const pts = useProcessStore.getState().gradientPoints;
    const disp = drawCurrentRef.current;
    const point = drawPointFromEvent(e);
    if (!drag || !pts || !disp || !point) return;
    const other = drag.which === "black" ? pts.white : pts.black;
    const raw = clampToPanelBBox({
      x: point.x - drag.grabDx,
      y: point.y - drag.grabDy,
    });
    // Snap detent (keim 2026-12-23): x / y alignment with
    // the other point, range SNAP_PX in display px.
    const snapped = snapGradientPoint(
      raw,
      other,
      SNAP_PX * (point.scale || 1),
    );
    const next: GradientPoints =
      drag.which === "black"
        ? { black: snapped, white: pts.white }
        : { black: pts.black, white: snapped };
    setGradientPoints(next);
    updateGradientPreview(next);
    renderGradientOverlay();
  }

function onGradientPointerDown(e: ReactPointerEvent<HTMLElement>) {
    if (!e.isPrimary) return;
    if (gradientDragRef.current) {
      // A second finger arrived: this is a pinch.
      gradientDragRef.current = null;
      return;
    }
    const pts = useProcessStore.getState().gradientPoints;
    const point = drawPointFromEvent(e);
    if (!pts || !point) return;
    const tol = DRAG_HIT_HALF_PX * (point.scale || 1);
    const dist = (pt: { x: number; y: number }) =>
      Math.hypot(pt.x - point.x, pt.y - point.y);
    const which =
      dist(pts.black) <= tol && dist(pts.black) <= dist(pts.white)
        ? "black"
        : dist(pts.white) <= tol
          ? "white"
          : null;
    if (!which) return;
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Synthetic or already-released pointer.
    }
    gradientDragRef.current = {
      pointerId: e.pointerId,
      which,
      grabDx: point.x - pts[which].x,
      grabDy: point.y - pts[which].y,
    };
  }

function onGradientPointerMove(e: ReactPointerEvent<HTMLElement>) {
    const drag = gradientDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId || !e.isPrimary) return;
    moveGradientPointTo(e);
  }

function onGradientPointerUp(e: ReactPointerEvent<HTMLElement>) {
    const drag = gradientDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    moveGradientPointTo(e);
    gradientDragRef.current = null;
  }

function onGradientPointerCancel() {
    gradientDragRef.current = null;
  }

// 縦 / 横 buttons (keim 2026-12-23): align the white point
// to the black point's vertical position (same y) /
// horizontal position (same x).
function alignGradientPoint(axis: "vertical" | "horizontal") {
    const pts = useProcessStore.getState().gradientPoints;
    if (!pts) return;
    const next: GradientPoints =
      axis === "vertical"
        ? { black: pts.black, white: { x: pts.white.x, y: pts.black.y } }
        : { black: pts.black, white: { x: pts.black.x, y: pts.white.y } };
    setGradientPoints(next);
    updateGradientPreview(next);
    renderGradientOverlay();
  }

function confirmGradient() {
    if (activeLayerLocked()) return;
    const pts = useProcessStore.getState().gradientPoints;
    const cur = drawCurrentRef.current;
    if (!pts || !cur) return;
    const out = buildGradientResultCanvas(1, pts);
    if (!out) {
      showCropNotice("グラデーションの結果が空でした");
      return;
    }
    // Write back into the active layer (pixel edit:
    // cutout / text / effect rasterize).
    const ctx = cur.getContext("2d");
    if (!ctx) return;
    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = 1;
    ctx.clearRect(0, 0, cur.width, cur.height);
    ctx.drawImage(out, 0, 0);
    rasterizeActiveCutout();
    const data = drawLayerDataRef.current.get(drawActiveLayerRef.current);
    if (data) {
      data.text = null;
      data.effect = null;
      data.gradient = null;
      data.stamp = null;
      data.image = null;
      data.affine = null;
    }
    noteActiveDrawLayerPainted();
    markProcessModified();
    closeFilterSession();
    selectProcessTool("layer");
  }

function selectFilterFunc(fn: "tone" | "gradient" | "blur" | "mosaic") {
    if (filterFunc === fn) {
      closeFilterSession();
      return;
    }
    closeFilterSession();
    ensureFilterSelection();
    const src = renderActiveLayerCanvas();
    if (!src) return;
    filterSourceRef.current = src;
    setFilterFunc(fn);
    if (fn === "gradient") {
      // Initial points: black left, white right, centered
      // vertically in the panel bbox (keim 2026-12-26), so
      // the first preview is a plain left-to-right fade.
      const bb = panelBBox();
      const ox = bb.minX;
      const oy = bb.minY;
      const fw = bb.maxX - bb.minX;
      const fh = bb.maxY - bb.minY;
      const pts: GradientPoints = {
        black: { x: ox + fw * 0.25, y: oy + fh / 2 },
        white: { x: ox + fw * 0.75, y: oy + fh / 2 },
      };
      setGradientPoints(pts);
      updateGradientPreview(pts);
      requestAnimationFrame(() => renderGradientOverlay());
      return;
    }
    updateFilterPreview(fn);
  }

function confirmFilter(fn: "tone" | "blur" | "mosaic") {
    const src = filterSourceRef.current;
    if (!src) return;
    if (drawLayerOrderRef.current.length >= DRAW_LAYER_MAX) {
      showCropNotice("レイヤーが上限に達しています");
      return;
    }
    const out = buildSelectionFilterCanvas(fn, 1);
    if (!out || !insertResultLayerAboveActive(out)) {
      showCropNotice("フィルターの結果が空でした");
      return;
    }
    // The result is a selection-masked patch layer; the
    // source layer stays visible underneath (keim
    // 2026-12-10 — the old hide-on-confirm rule is gone).
    markProcessModified();
    closeFilterSession();
    selectProcessTool("layer");
  }

function startDof() {
    const cur = drawCurrentRef.current;
    if (!cur || estimateDepth.isPending) return;
    if (drawLayerOrderRef.current.length >= DRAW_LAYER_MAX) return;
    ensureFilterSelection();
    // Focus depth lives in the AI panel (keim 2026-12-23);
    // the AI panel keys off filterFunc "inpaint", so keep
    // it while the depth session runs.
    filterSourceRef.current = null;
    filterPreviewResultRef.current = null;
    setFilterPreviewDims(null);
    setFilterFunc("inpaint");
    // The depth is estimated on — and the blur applied to —
    // the composite of the active layer and everything
    // below it (keim 2026-12-27, same target as inpaint /
    // eraser / outpaint; outlines included, as in that
    // composite).
    const flat = renderCompositeThroughActive();
    if (!flat) return;
    dofSourceRef.current = flat;
    // What is SENT is a downscaled JPEG copy, not the PNG:
    // a full-size photo PNG is several MB of base64 and the
    // phone-to-host tunnel leg made the initial call take
    // over a minute (measured 2026-12-02: the backend itself
    // needs ~8 s cold including the model load and ~0.1 s
    // warm at 1500x700). The estimator internally works at
    // ~1106 px on the long edge, so capping the send at
    // 1024 px loses nothing; JPEG over a white background
    // (the flattened stack can carry alpha) keeps the
    // payload in the hundreds of KB. The returned depth map
    // is stretched back to the full source size on arrival.
    const rect = panelRect();
    dofRectRef.current = rect;
    const sendScale = Math.min(1, 1024 / Math.max(rect.w, rect.h));
    const send = document.createElement("canvas");
    send.width = Math.max(1, Math.round(rect.w * sendScale));
    send.height = Math.max(1, Math.round(rect.h * sendScale));
    const sendCtx = send.getContext("2d");
    if (!sendCtx) return;
    sendCtx.fillStyle = "#ffffff";
    sendCtx.fillRect(0, 0, send.width, send.height);
    sendCtx.drawImage(flat, rect.x, rect.y, rect.w, rect.h, 0, 0, send.width, send.height);
    const url = send.toDataURL("image/jpeg", 0.85);
    estimateDepth.mutate({
      imageBase64: url.slice(url.indexOf(",") + 1),
    });
  }

function closeDof() {
    dofDepthRef.current = null;
    dofSourceRef.current = null;
    dofPreviewResultRef.current = null;
    dofDragRef.current = null;
    setDofPreviewDims(null);
    setDofFocalBoth(null);
    setDofBypass(false);
    setDofOpen(false);
  }

function confirmDof() {
    const src = dofSourceRef.current;
    const depthCanvas = dofDepthRef.current;
    const focal = dofFocalRef.current;
    if (!src || !depthCanvas || !focal || dofOpen === false) return;
    const order = drawLayerOrderRef.current;
    if (order.length >= DRAW_LAYER_MAX) {
      showCropNotice("レイヤーが上限に達しています");
      return;
    }
    // Full-resolution composite (the preview uses the same
    // builder at a reduced scale), masked by the selection.
    // The result becomes a new layer directly above the
    // active one.
    const out = buildDofResultCanvas(1);
    if (!out) return;
    applySelectionMask(out, src.width, src.height);
    if (!insertResultLayerAboveActive(out)) {
      showCropNotice("焦点深度の結果が空でした");
      return;
    }
    markProcessModified();
    closeFilterSession();
    selectProcessTool("layer");
  }

function renderCompositeThroughActive(): HTMLCanvasElement | null {
    const cur = drawCurrentRef.current;
    if (!cur) return null;
    const order = drawLayerOrderRef.current;
    const ai = order.indexOf(drawActiveLayerRef.current);
    if (ai < 0) return null;
    const out = document.createElement("canvas");
    out.width = cur.width;
    out.height = cur.height;
    const ctx = out.getContext("2d");
    if (!ctx) return null;
    for (let i = 0; i <= ai; i++) {
      const id = order[i] as number;
      const d = drawLayerDataRef.current.get(id);
      if (!d || !d.visible) continue;
      paintLayerWithOutline(ctx, id, d, () => {
        ctx.globalAlpha = Math.max(0, Math.min(100, d.alpha)) / 100;
        ctx.globalCompositeOperation =
          d.blend as GlobalCompositeOperation;
        if (i === ai) ctx.drawImage(cur, 0, 0);
        else drawInactiveLayerData(ctx, d);
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = "source-over";
      });
    }
    return out;
  }

function buildSelectionMaskCanvas(
    rect: { x: number; y: number; w: number; h: number },
    sw: number,
    sh: number,
  ): HTMLCanvasElement | null {
    const stored = extractSelectionMaskStored();
    if (!stored) return null;
    const out = document.createElement("canvas");
    out.width = sw;
    out.height = sh;
    const ctx = out.getContext("2d");
    if (!ctx) return null;
    ctx.fillStyle = "#000000";
    ctx.fillRect(0, 0, sw, sh);
    const kx = sw / rect.w;
    const ky = sh / rect.h;
    ctx.drawImage(
      stored.image,
      (stored.x - rect.x) * kx,
      (stored.y - rect.y) * ky,
      stored.w * kx,
      stored.h * ky,
    );
    return out;
  }

function confirmEraser() {
    if (lamaInpaint.isPending) return;
    if (drawLayerOrderRef.current.length >= DRAW_LAYER_MAX) {
      showCropNotice("レイヤーが上限に達しています");
      return;
    }
    const cur = drawCurrentRef.current;
    const target = renderCompositeThroughActive();
    if (!cur || !target) return;
    const rect = panelRect();
    eraserRectRef.current = rect;
    const scale = Math.min(1, 2048 / Math.max(rect.w, rect.h));
    const sw = Math.max(1, Math.round(rect.w * scale));
    const sh = Math.max(1, Math.round(rect.h * scale));
    const sendImage = document.createElement("canvas");
    sendImage.width = sw;
    sendImage.height = sh;
    const ictx = sendImage.getContext("2d");
    if (!ictx) return;
    ictx.fillStyle = "#ffffff";
    ictx.fillRect(0, 0, sw, sh);
    ictx.drawImage(target, rect.x, rect.y, rect.w, rect.h, 0, 0, sw, sh);
    const imageUrl = sendImage.toDataURL("image/jpeg", 0.85);
    const sendMask = buildSelectionMaskCanvas(rect, sw, sh);
    if (!sendMask) return;
    const maskUrl = sendMask.toDataURL("image/png");
    lamaInpaint.mutate({
      imageBase64: imageUrl.slice(imageUrl.indexOf(",") + 1),
      maskBase64: maskUrl.slice(maskUrl.indexOf(",") + 1),
    });
  }

function startInpaint() {
    closeFilterSession();
    // No auto-selection in inpaint (keim 2026-12-13): with
    // no selection it stays unselected; an unclosed polygon
    // is reset, a closed polygon / mask selection carries
    // over as-is.
    if (!hasUsableSelection() && cropPointsRef.current.length > 0) {
      cropPointsRef.current = [];
      cropClosedRef.current = false;
      setCropClosed(false);
      updateCropUsable();
      renderCropOverlay();
    }
    // The inpaint prompt is remembered independently of the
    // main prompt (keim 2026-12-11); it is not reset here.
    // Panel shows, popup stays hidden until a function is
    // selected (keim 2026-12-14).
    setInpaintFunc(null);
    setFilterFunc("inpaint");
    normalizeProcessPreview();
  }

function inpaintGenSize(cropW: number, cropH: number) {
    const round64 = (v: number) => Math.max(64, Math.round(v / 64) * 64);
    const long = Math.max(cropW, cropH);
    let scale = 1;
    if (long < 768) scale = Math.min(768 / long, 3);
    else if (long > 1472) scale = 1472 / long;
    let w = cropW * scale;
    let h = cropH * scale;
    const short = Math.min(w, h);
    if (short < 384) {
      const up = 384 / short;
      w *= up;
      h *= up;
    }
    return { genWidth: round64(w), genHeight: round64(h) };
  }

function normalizeProcessPreview() {
    requestAnimationFrame(() => {
      rebuildDrawComposites();
      paintUpperDrawLayers();
      renderCropOverlay();
      renderDrawBBoxOverlay();
    });
  }

function selectInpaintFunc(f: InpaintFunc) {
    if (f === "dof") {
      if (inpaintFunc === "dof") {
        closeDof();
        setInpaintFunc(null);
        normalizeProcessPreview();
        return;
      }
      if (inpaintResultRef.current) discardDrawPreview();
      inpaintResultRef.current = null;
      inpaintRunRef.current = null;
      setInpaintHasResult(false);
      setOutpaintPreview(null);
      setInpaintDenoisePopupOpen(false);
      setOutpaintDirPopupOpen(false);
      setFaceBoxes([]);
      setMaskBlurPopupOpen(false);
      setMaskBlurChanging(false);
      setInpaintFunc("dof");
      startDof();
      normalizeProcessPreview();
      return;
    }
    closeDof();
    if (inpaintResultRef.current) discardDrawPreview();
    inpaintResultRef.current = null;
    inpaintRunRef.current = null;
    setInpaintHasResult(false);
    setOutpaintPreview(null);
    setInpaintDenoisePopupOpen(false);
    setOutpaintDirPopupOpen(false);
    setFaceBoxes([]);
    setMaskBlurPopupOpen(false);
    setMaskBlurChanging(false);
    setInpaintFunc((prev: any) => (prev === f ? null : f));
    normalizeProcessPreview();
  }

function runOutpaint() {
    if (sdInpaint.isPending) return;
    if (drawLayerOrderRef.current.length >= DRAW_LAYER_MAX) {
      showCropNotice("レイヤーが上限に達しています");
      return;
    }
    const cur = drawCurrentRef.current;
    if (!cur) return;
    const composite = renderCompositeThroughActive();
    if (!composite) return;
    const band = outpaintBand;
    const blur = Number(maskBlur) || 0;
    const dx = outpaintDir === "left" ? band : 0;
    const dy = outpaintDir === "up" ? band : 0;
    // Outpaint = inpaint + bbox expansion (keim
    // 2026-12-26): the payload is the panel bbox crop
    // plus the band, not the capacity canvas.
    const bb = panelRect();
    const W = bb.w + (outpaintDir === "left" || outpaintDir === "right" ? band : 0);
    const H = bb.h + (outpaintDir === "up" || outpaintDir === "down" ? band : 0);
    const canvas = document.createElement("canvas");
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, W, H);
    ctx.drawImage(composite, bb.x, bb.y, bb.w, bb.h, dx, dy, bb.w, bb.h);
    // Edge stretch into the band.
    if (outpaintDir === "up") {
      ctx.drawImage(composite, bb.x, bb.y, bb.w, 1, 0, 0, bb.w, band);
    } else if (outpaintDir === "down") {
      ctx.drawImage(composite, bb.x, bb.y + bb.h - 1, bb.w, 1, 0, bb.h, bb.w, band);
    } else if (outpaintDir === "left") {
      ctx.drawImage(composite, bb.x, bb.y, 1, bb.h, 0, 0, band, bb.h);
    } else {
      ctx.drawImage(composite, bb.x + bb.w - 1, bb.y, 1, bb.h, bb.w, 0, band, bb.h);
    }
    const mask = document.createElement("canvas");
    mask.width = W;
    mask.height = H;
    const mctx = mask.getContext("2d");
    if (!mctx) return;
    mctx.fillStyle = "#000000";
    mctx.fillRect(0, 0, W, H);
    mctx.fillStyle = "#ffffff";
    const bite = blur * 2;
    if (outpaintDir === "up") mctx.fillRect(0, 0, W, band + bite);
    else if (outpaintDir === "down") mctx.fillRect(0, bb.h - bite, W, band + bite);
    else if (outpaintDir === "left") mctx.fillRect(0, 0, band + bite, H);
    else mctx.fillRect(bb.w - bite, 0, band + bite, H);
    const round64 = (v: number) => Math.max(64, Math.round(v / 64) * 64);
    const vertical = outpaintDir === "up" || outpaintDir === "down";
    inpaintRunRef.current = {
      rect: { x: bb.x - dx, y: bb.y - dy, w: W, h: H },
      invert: false,
      blur,
      outpaint: { dx, dy, w: W, h: H },
    };
    const imageUrl = canvas.toDataURL("image/jpeg", 0.9);
    const maskUrl = mask.toDataURL("image/png");
    sdInpaint.mutate({
      imageBase64: imageUrl.slice(imageUrl.indexOf(",") + 1),
      maskBase64: maskUrl.slice(maskUrl.indexOf(",") + 1),
      prompt: resolveRandomChoices(
        appendStyleTemplate(
          substituteTemplateParams(inpaintPrompt ?? prompt, templateValues),
          substituteTemplateParams(stylePromptTemplate, templateValues),
        ),
      ),
      negativePrompt: composedNegative,
      maskBlur: blur,
      invert: 0,
      inpaintingFill,
      inpaintFullRes: true,
      inpaintFullResPadding: 32,
      genWidth: vertical ? round64(bb.w) : 512,
      genHeight: vertical ? 512 : round64(bb.h),
      steps: Number(steps) || 20,
      cfg: Number(cfg) || 7,
      sampler,
      scheduler,
      checkpoint: activeTemplate.model,
      denoisingStrength: Number.isNaN(Number(inpaintDenoise))
        ? 0.5
        : Number(inpaintDenoise),
    });
  }

function expandWorkingSizeForOutpaint(
    out: { dx: number; dy: number; w: number; h: number },
  ): { dx: number; dy: number } {
    if (drawDrawingRef.current) cancelDrawStrokeForPinch();
    stashActiveDrawLayer();
    if (panelMask) {
      // Bbox expansion (keim 2026-12-26): scale the frame
      // quad's coordinates away from the opposite bbox
      // edge so the bbox grows by the band in the chosen
      // direction, preserving the freeform shape. Layer
      // data does not move. The capacity allocation grows
      // to the expanded bbox right here (keim 2026-12-30):
      // leaving it to the next ensure meant the result
      // layer was loaded onto a too-small canvas, and the
      // ensure's stash then materialized that clipped copy
      // over the stored result, losing the band.
      const bb = panelBBox();
      const bw = bb.maxX - bb.minX;
      const bh = bb.maxY - bb.minY;
      const expanded = panelMask.map((pt) => {
        let { x, y } = pt;
        if (out.w !== Math.round(bw) && bw > 0) {
          const k = out.w / bw;
          x = out.dx > 0 ? bb.maxX + (x - bb.maxX) * k : bb.minX + (x - bb.minX) * k;
        }
        if (out.h !== Math.round(bh) && bh > 0) {
          const k = out.h / bh;
          y = out.dy > 0 ? bb.maxY + (y - bb.maxY) * k : bb.minY + (y - bb.minY) * k;
        }
        return { x, y };
      });
      setPanelMask(expanded);
      // Grow (and shift, if the expanded frame crosses the
      // capacity origin) before the result layer is
      // inserted; the caller offsets the insert position
      // by the returned shift.
      const capShift = ensurePanelCapacity(expanded, false);
      drawReloadPendingRef.current = true;
      setPanelDisplayAnchor(null);
      processZoom.resetView();
      return capShift;
    }
    const shift: AffineMatrix = {
      a: 1, b: 0, c: 0, d: 1, e: out.dx, f: out.dy,
    };
    for (const data of drawLayerDataRef.current.values()) {
      if (data.cutout) {
        data.cutout = {
          ...data.cutout,
          affine: affineCompose(shift, data.cutout.affine),
        };
      } else if (data.affine) {
        data.affine = affineCompose(shift, data.affine);
      } else if (data.stored) {
        data.cutout = {
          image: data.stored.image,
          x: data.stored.x,
          y: data.stored.y,
          affine: shift,
        };
        data.stored = null;
      }
      if (data.bbox) {
        data.bbox = {
          minX: data.bbox.minX + out.dx,
          minY: data.bbox.minY + out.dy,
          maxX: data.bbox.maxX + out.dx,
          maxY: data.bbox.maxY + out.dy,
        };
      }
    }
    drawOutlineCacheRef.current.clear();
    cropPointsRef.current = cropPointsRef.current.map((pt) => ({
      x: pt.x + out.dx,
      y: pt.y + out.dy,
    }));
    if (cropMaskRef.current) {
      cropMaskRef.current = {
        ...cropMaskRef.current,
        x: cropMaskRef.current.x + out.dx,
        y: cropMaskRef.current.y + out.dy,
      };
    }
    drawReloadPendingRef.current = true;
    setDrawNatural({ w: out.w, h: out.h });
    // Grow the capacity allocation to the expanded size
    // before the result layer is inserted (keim
    // 2026-12-30): the drawNatural effect's ensure runs
    // after the insert, and its stash materialized the
    // result layer from the still-too-small canvas,
    // overwriting the stored result with a clipped copy
    // and losing the outpainted band (transparent area
    // only). With the capacity already sufficient, that
    // ensure is a no-op and the reload paints the full
    // stored result.
    const origin = panelOriginRef.current;
    const curCap = panelCapacityRef.current;
    const nextCap = {
      w: Math.max(
        curCap.w,
        Math.ceil((origin.x + out.w) / PANEL_CAPACITY_UNIT) *
          PANEL_CAPACITY_UNIT,
      ),
      h: Math.max(
        curCap.h,
        Math.ceil((origin.y + out.h) / PANEL_CAPACITY_UNIT) *
          PANEL_CAPACITY_UNIT,
      ),
    };
    if (nextCap.w !== curCap.w || nextCap.h !== curCap.h) {
      panelCapacityRef.current = nextCap;
      setPanelCapacity(nextCap);
    }
    setPanelDisplayAnchor(null);
    processZoom.resetView();
    return { dx: 0, dy: 0 };
  }

function runFaceDetect() {
    if (detectFaces.isPending) return;
    const cur = drawCurrentRef.current;
    if (!cur) return;
    const composite = renderCompositeThroughActive();
    if (!composite) return;
    const rect = panelRect();
    faceDetectRectRef.current = rect;
    const scale = Math.min(1, 1024 / Math.max(rect.w, rect.h));
    const sw = Math.max(1, Math.round(rect.w * scale));
    const sh = Math.max(1, Math.round(rect.h * scale));
    const send = document.createElement("canvas");
    send.width = sw;
    send.height = sh;
    const sctx = send.getContext("2d");
    if (!sctx) return;
    sctx.fillStyle = "#ffffff";
    sctx.fillRect(0, 0, sw, sh);
    sctx.drawImage(composite, rect.x, rect.y, rect.w, rect.h, 0, 0, sw, sh);
    const url = send.toDataURL("image/jpeg", 0.85);
    detectFaces.mutate({
      imageBase64: url.slice(url.indexOf(",") + 1),
    });
  }

function runFaceInpaint() {
    const cur = drawCurrentRef.current;
    if (!cur) return;
    const selected = faceBoxes.filter((b) => b.selected);
    if (selected.length === 0) return;
    const rect = panelRect();
    const mask = document.createElement("canvas");
    mask.width = rect.w;
    mask.height = rect.h;
    const mctx = mask.getContext("2d");
    if (!mctx) return;
    mctx.fillStyle = "#ffffff";
    for (const b of selected) {
      mctx.beginPath();
      mctx.ellipse(b.x - rect.x + b.w / 2, b.y - rect.y + b.h / 2, b.w / 2, b.h / 2, 0, 0, Math.PI * 2);
      mctx.fill();
    }
    cropMaskRef.current = { image: mask, x: rect.x, y: rect.y, w: rect.w, h: rect.h };
    cropPointsRef.current = [];
    cropClosedRef.current = true;
    setCropClosed(true);
    updateCropUsable();
    runInpaint();
  }

function runInpaint() {
    if (sdInpaint.isPending) return;
    if (drawLayerOrderRef.current.length >= DRAW_LAYER_MAX) {
      showCropNotice("レイヤーが上限に達しています");
      return;
    }
    const cur = drawCurrentRef.current;
    if (!cur) return;
    let composite = renderCompositeThroughActive();
    if (!composite) return;
    // Eraser inpaint (keim 2026-12-14): the base includes
    // the layer produced by 消去 (its preview result).
    if (inpaintFunc === "eraser" && inpaintResultRef.current) {
      const merged = document.createElement("canvas");
      merged.width = composite.width;
      merged.height = composite.height;
      const mctx = merged.getContext("2d");
      if (!mctx) return;
      mctx.drawImage(composite, 0, 0);
      mctx.drawImage(inpaintResultRef.current, 0, 0);
      composite = merged;
    }
    const stored = extractSelectionMaskStored();
    if (!stored) return;
    const invert = maskMode === "not masked";
    const blur = Number(maskBlur) || 0;
    // Crop margin is 3x the blur, at least 32px (keim
    // 2026-12-11 / 2026-12-14).
    const margin = Math.max(blur * 3, 32);
    // Crop clamp / inverted whole-frame are the panel
    // bbox (keim 2026-12-26), not the capacity canvas.
    const bb = panelRect();
    const rect = invert
      ? bb
      : (() => {
          const x = Math.max(bb.x, Math.floor(stored.x - margin));
          const y = Math.max(bb.y, Math.floor(stored.y - margin));
          const x2 = Math.min(
            bb.x + bb.w,
            Math.ceil(stored.x + stored.w + margin),
          );
          const y2 = Math.min(
            bb.y + bb.h,
            Math.ceil(stored.y + stored.h + margin),
          );
          return { x, y, w: x2 - x, h: y2 - y };
        })();
    if (rect.w <= 0 || rect.h <= 0) return;
    const scale = Math.min(1, 2048 / Math.max(rect.w, rect.h));
    const sw = Math.max(1, Math.round(rect.w * scale));
    const sh = Math.max(1, Math.round(rect.h * scale));
    const sendImage = document.createElement("canvas");
    sendImage.width = sw;
    sendImage.height = sh;
    const ictx = sendImage.getContext("2d");
    if (!ictx) return;
    ictx.fillStyle = "#ffffff";
    ictx.fillRect(0, 0, sw, sh);
    ictx.drawImage(
      composite,
      rect.x,
      rect.y,
      rect.w,
      rect.h,
      0,
      0,
      sw,
      sh,
    );
    const imageUrl = sendImage.toDataURL("image/jpeg", 0.85);
    const sendMask = buildSelectionMaskCanvas(rect, sw, sh);
    if (!sendMask) return;
    const maskUrl = sendMask.toDataURL("image/png");
    inpaintRunRef.current = { rect, invert, blur };
    sdInpaint.mutate({
      imageBase64: imageUrl.slice(imageUrl.indexOf(",") + 1),
      maskBase64: maskUrl.slice(maskUrl.indexOf(",") + 1),
      // Inpaint does not use the positive template; the
      // art-style template is appended after the inpaint
      // prompt (keim 2026-12-12). %...% parameters and {...}
      // random choices are valid in both the inpaint prompt
      // and the art-style template.
      prompt: resolveRandomChoices(
        appendStyleTemplate(
          substituteTemplateParams(inpaintPrompt ?? prompt, templateValues),
          substituteTemplateParams(stylePromptTemplate, templateValues),
        ),
      ),
      negativePrompt: composedNegative,
      maskBlur: blur,
      invert: invert ? 1 : 0,
      inpaintingFill,
      // The payload is already the mask-neighborhood crop;
      // generation size follows the crop (keim 2026-12-14).
      inpaintFullRes: false,
      inpaintFullResPadding: 32,
      ...inpaintGenSize(rect.w, rect.h),
      steps: Number(steps) || 20,
      cfg: Number(cfg) || 7,
      sampler,
      scheduler,
      checkpoint: activeTemplate.model,
      denoisingStrength: Number.isNaN(Number(inpaintDenoise))
        ? 0.5
        : Number(inpaintDenoise),
    });
  }

function confirmInpaint() {
    const out = inpaintResultRef.current;
    if (!out) return;
    const run = inpaintRunRef.current;
    if (run?.outpaint) {
      const bb = panelRect();
      const hadMask = panelMask != null;
      const capShift = expandWorkingSizeForOutpaint(run.outpaint);
      if (
        !insertStoredLayerAboveActive({
          image: out,
          // With a frame, the result sits at the expanded
          // bbox; without one, layers shifted by the band
          // and the bbox min stays at the origin. A capacity
          // shift during expansion moves every record, so
          // the insert position follows it.
          x: (hadMask ? bb.x - run.outpaint.dx : bb.x) + capShift.dx,
          y: (hadMask ? bb.y - run.outpaint.dy : bb.y) + capShift.dy,
          w: run.outpaint.w,
          h: run.outpaint.h,
        })
      ) {
        showCropNotice("レイヤーが上限に達しています");
        return;
      }
    } else if (!insertResultLayerAboveActive(out)) {
      showCropNotice("レイヤーが上限に達しています");
      return;
    }
    markProcessModified();
    // 確定 creates the layer and hides the popup; the panel
    // stays (keim 2026-12-14). Outpaint alone keeps its
    // function selected after 確定 so it can run again
    // immediately (keim 2026-12-30).
    if (inpaintResultRef.current) discardDrawPreview();
    inpaintResultRef.current = null;
    inpaintRunRef.current = null;
    setInpaintHasResult(false);
    setOutpaintPreview(null);
    if (!run?.outpaint) setInpaintFunc(null);
    setFilterFunc("inpaint");
  }

function commitDrawStroke() {
    const canvas = drawCurrentRef.current;
    const style = drawStrokeStyleRef.current;
    const points = drawPointsRef.current;
    let committed = false;
    if (canvas && style && points.length > 0) {
      // A stroke whose brush never touches the image (it ran
      // entirely in the margin) is discarded: it must not mark
      // the layer painted or grow its bounding box. The stamp
      // reaches stampGeometry's total radius from the path.
      const geo = stampGeometry(style.spec, style.brush);
      const r = geo.total;
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const p of points) {
        if (p.x < minX) minX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.x > maxX) maxX = p.x;
        if (p.y > maxY) maxY = p.y;
      }
      const touches =
        maxX + r >= 0 &&
        minX - r <= canvas.width &&
        maxY + r >= 0 &&
        minY - r <= canvas.height;
      if (touches) {
        const ctx = canvas.getContext("2d");
        if (ctx) {
          drawStampPlacements(ctx, points, style);
          expandDrawBBox(points, geo.total * 2);
          committed = true;
        }
      }
    }
    discardDrawPreview();
    if (committed) {
      noteActiveDrawLayerPainted();
      markProcessModified();
    }
  }

function sampledColorHex(
    flat: HTMLCanvasElement,
    clientX: number,
    clientY: number,
  ): string | null {
    const point = drawPointFromEvent({ clientX, clientY });
    if (!point) return null;
    // Never sample outside the image.
    if (
      point.x < 0 ||
      point.y < 0 ||
      point.x >= flat.width ||
      point.y >= flat.height
    ) {
      return null;
    }
    const ctx = flat.getContext("2d");
    if (!ctx) return null;
    const sx = Math.min(flat.width - 1, Math.max(0, Math.round(point.x)));
    const sy = Math.min(flat.height - 1, Math.max(0, Math.round(point.y)));
    const d = ctx.getImageData(sx, sy, 1, 1).data;
    return (
      "#" +
      [d[0] ?? 0, d[1] ?? 0, d[2] ?? 0]
        .map((v) => v.toString(16).padStart(2, "0"))
        .join("")
    );
  }

function activateEyedropper(clientX: number, clientY: number) {
    cancelDrawStrokeForPinch();
    const disp = drawCurrentRef.current;
    if (!disp || disp.width <= 0 || disp.height <= 0) return;
    const flat = document.createElement("canvas");
    flat.width = disp.width;
    flat.height = disp.height;
    const fctx = flat.getContext("2d");
    if (!fctx) return;
    compositeDrawLayers(fctx, flat.width, flat.height);
    const hex = sampledColorHex(flat, clientX, clientY);
    if (!hex) return;
    eyedropperRef.current = { active: true, flat, color: hex };
    setDrawColor(hex);
    switchDrawTool("pen");
    setEyedropperUi({ x: clientX, y: clientY, color: hex });
  }

function onDrawPointerDown(e: ReactPointerEvent<HTMLElement>) {
    if (drawTextTransformActive()) {
      onCropPointerDown(e);
      return;
    }
    if (!drawOpen || activeLayerLocked()) return;
    // Stamp layer (keim 2026-12-28): the draw tool pastes
    // stamps instead of pen strokes — tap = one paste,
    // drag = spaced repeats; the eraser deletes pastes.
    const stampData = drawLayerDataRef.current.get(
      drawActiveLayerRef.current,
    );
    if (stampData?.stamp) {
      if (!e.isPrimary || stampPasteRef.current) return;
      const point = drawPointFromEvent(e);
      if (!point) return;
      e.preventDefault();
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Synthetic pointer: pasting still works.
      }
      const erase = drawTool === "eraser";
      // Snapshot before the first paste / erase so a pinch
      // starting mid-drag rolls this drag back whole
      // (keim 2027-01-02: a pinch must not leave the first
      // finger's stamp behind).
      stampPasteRef.current = {
        pointerId: e.pointerId, lastX: point.x, lastY: point.y, erase,
        layerId: drawActiveLayerRef.current,
        placements: JSON.parse(
          JSON.stringify(stampData.stamp.placements),
        ) as typeof stampData.stamp.placements,
        rect: { ...stampData.stamp.rect },
        affine: stampData.affine ? { ...stampData.affine } : null,
        bbox: stampData.bbox ? { ...stampData.bbox } : null,
        painted: stampData.painted,
        selected: stampSelectedPlacementRef.current
          ? { ...stampSelectedPlacementRef.current }
          : null,
      };
      if (erase) eraseStampsAt(point);
      else pasteStampAt(point);
      return;
    }
    // Only the primary pointer starts a stroke. On the zoom
    // area the zoom handler runs BEFORE this one: the second
    // finger's pointer-down registers the pinch, whose start
    // callback cancels the first finger's stroke — after
    // which the "already drawing" guard below no longer
    // holds, and without the primary check that same event
    // would start a new stroke for the second finger, with
    // both fingers' moves feeding it (a line drawn between
    // the fingers). Over the canvas the draw handler runs
    // first, which is why the bug only showed in the margin.
    if (!e.isPrimary) return;
    // A second finger is the start of a pinch, never a stroke.
    if (drawDrawingRef.current) return;
    const point = drawPointFromEvent(e);
    if (!point) return;
    // A pen / eraser stroke is a pixel edit: a cutout layer
    // rasterizes at this moment (its canvas already shows the
    // rendered appearance, so nothing visibly changes).
    rasterizeActiveCutout();
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // A synthetic or already-released pointer: painting still
      // works without capture.
    }
    drawDrawingRef.current = true;
    drawLastPointRef.current = point;
    if (drawTool === "eraser") {
      // The eraser applies its dabs immediately: snapshot the
      // layer so a pinch can roll this stroke back. The tool
      // settings are fixed at stroke start.
      const src = drawCurrentRef.current;
      if (src) {
        if (!drawSnapshotRef.current) {
          drawSnapshotRef.current = document.createElement("canvas");
        }
        const snap = drawSnapshotRef.current;
        snap.width = src.width;
        snap.height = src.height;
        snap.getContext("2d")?.drawImage(src, 0, 0);
      }
      drawPointsRef.current = [{ x: point.x, y: point.y }];
      drawStrokeStyleRef.current = {
        color: drawColor,
        spec: drawEraserType,
        brush: drawBrush,
        scale: point.scale,
        seed: (Math.random() * 0xffffffff) >>> 0,
      };
      drawEraserAppliedRef.current = 0;
      applyEraserDabs();
    } else {
      // Pen: accumulate the path on the preview canvas; the
      // layer itself is touched only on pointer-up. The tool
      // settings are fixed at stroke start.
      drawPointsRef.current = [{ x: point.x, y: point.y }];
      drawStrokeStyleRef.current = {
        color: drawColor,
        spec: drawPenType,
        brush: drawBrush,
        scale: point.scale,
        seed: (Math.random() * 0xffffffff) >>> 0,
      };
      renderDrawPreview();
    }
    // Arm the long-press eyedropper. If it fires, the stroke in
    // progress is abandoned (pinch-cancel path) and the color
    // under the finger is adopted instead of painting. Outside
    // the image there is nothing to sample, so the timer is
    // only armed for points inside it.
    const bounds = drawCurrentRef.current;
    if (
      !bounds ||
      point.x < 0 ||
      point.y < 0 ||
      point.x >= bounds.width ||
      point.y >= bounds.height
    ) {
      return;
    }
    const lp = drawLongPressRef.current;
    clearDrawLongPress();
    lp.x = e.clientX;
    lp.y = e.clientY;
    lp.fired = false;
    lp.timer = setTimeout(() => {
      lp.timer = null;
      lp.fired = true;
      activateEyedropper(lp.x, lp.y);
    }, 500);
  }

function onDrawPointerMove(e: ReactPointerEvent<HTMLElement>) {
    if (drawTextTransformActive()) {
      onCropPointerMove(e);
      return;
    }
    const paste = stampPasteRef.current;
    if (paste && paste.pointerId === e.pointerId && e.isPrimary) {
      const point = drawPointFromEvent(e);
      if (!point) return;
      const data = drawLayerDataRef.current.get(
        drawActiveLayerRef.current,
      );
      const spacing = Math.max(8, (data?.stamp?.size ?? 60) / 2);
      if (paste.erase) {
        eraseStampsAt(point);
        paste.lastX = point.x;
        paste.lastY = point.y;
      } else if (
        Math.hypot(point.x - paste.lastX, point.y - paste.lastY) >= spacing
      ) {
        pasteStampAt(point);
        paste.lastX = point.x;
        paste.lastY = point.y;
      }
      return;
    }
    // Eyedropper drag (keim 2026-12-07): keep sampling at the
    // drag point; the donut follows with the adopted color.
    if (eyedropperRef.current.active) {
      if (!e.isPrimary) return;
      const flat = eyedropperRef.current.flat;
      const hex = flat
        ? sampledColorHex(flat, e.clientX, e.clientY)
        : null;
      if (hex) {
        eyedropperRef.current.color = hex;
        setDrawColor(hex);
      }
      setEyedropperUi({
        x: e.clientX,
        y: e.clientY,
        color: eyedropperRef.current.color,
      });
      return;
    }
    if (!drawDrawingRef.current) return;
    // A stroke belongs to the primary pointer; moves from any
    // other pointer (the second finger of a pinch) never feed
    // it.
    if (!e.isPrimary) return;
    // Moving more than a few px is a stroke, not a long-press.
    const lp = drawLongPressRef.current;
    if (
      lp.timer != null &&
      Math.hypot(e.clientX - lp.x, e.clientY - lp.y) > 10
    ) {
      clearDrawLongPress();
    }
    // Append this event's coalesced points (an empty list —
    // synthetic events — falls back to the event itself). The
    // pen re-renders the whole path on the preview canvas; the
    // eraser applies the newly placed dabs to the layer.
    const native = e.nativeEvent;
    const coalesced =
      typeof native.getCoalescedEvents === "function"
        ? native.getCoalescedEvents()
        : [];
    const sources = coalesced.length > 0 ? coalesced : [native];
    let appended = false;
    for (const srcEvent of sources) {
      const p = drawPointFromEvent(srcEvent);
      if (!p) continue;
      if (drawTool === "line") {
        // A line is start -> current: keep only the first
        // point and the latest one (keim 2026-12-07).
        const start = drawPointsRef.current[0];
        drawPointsRef.current = start ? [start, { x: p.x, y: p.y }] : [{ x: p.x, y: p.y }];
      } else {
        drawPointsRef.current.push({ x: p.x, y: p.y });
      }
      if (drawStrokeStyleRef.current) {
        drawStrokeStyleRef.current.scale = p.scale;
      }
      drawLastPointRef.current = p;
      appended = true;
    }
    if (appended) {
      if (drawTool === "eraser") {
        applyEraserDabs();
      } else {
        renderDrawPreview();
      }
    }
  }

function onDrawPointerUp(e: ReactPointerEvent<HTMLElement>) {
    if (drawTextTransformActive()) {
      onCropPointerUp(e);
      return;
    }
    if (stampPasteRef.current?.pointerId === e.pointerId) {
      stampPasteRef.current = null;
      const id = drawActiveLayerRef.current;
      const data = drawLayerDataRef.current.get(id);
      drawThumbsRef.current.set(
        id, data?.painted ? makeDrawThumb() : null,
      );
      setDrawPainted(anyDrawLayerPainted());
      syncDrawLayerUI();
      rebuildDrawComposites();
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      return;
    }
    if (eyedropperRef.current.active) endEyedropper();
    clearDrawLongPress();
    drawLongPressRef.current.fired = false;
    const wasDrawing = drawDrawingRef.current;
    drawDrawingRef.current = false;
    drawLastPointRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    if (!wasDrawing) return;
    if (drawTool === "eraser") {
      settleEraserStroke();
    } else {
      commitDrawStroke();
    }
  }

function onDrawPointerCancel(e: ReactPointerEvent<HTMLElement>) {
    if (drawTextTransformActive()) {
      onCropPointerCancel(e);
      return;
    }
    if (stampPasteRef.current?.pointerId === e.pointerId) {
      stampPasteRef.current = null;
      syncDrawLayerUI();
      rebuildDrawComposites();
      return;
    }
    if (eyedropperRef.current.active) endEyedropper();
    clearDrawLongPress();
    drawLongPressRef.current.fired = false;
    const wasDrawing = drawDrawingRef.current;
    drawDrawingRef.current = false;
    drawLastPointRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    if (!wasDrawing) return;
    if (drawTool === "eraser") {
      // Unchanged: a cancel settles an eraser stroke like an up.
      settleEraserStroke();
    } else {
      // A cancelled pen stroke is discarded, never committed.
      discardDrawPreview();
    }
  }

const cropRatioButton = (item: { key: string; sub?: string }) => {
    const selected = cropAspectKey === item.key;
    return (
      <button
        key={item.key}
        type="button"
        aria-pressed={selected}
        onClick={() => chooseCropAspect(item.key)}
        className="flex flex-col items-center justify-center px-0.5 py-1"
        style={
          selected
            ? { backgroundColor: "var(--accent)", color: "var(--accent-text)" }
            : { backgroundColor: "var(--surface)" }
        }
      >
        <span className="font-mono text-xs leading-tight">{item.key}</span>
        {item.sub ? <span className="text-[8px] leading-tight opacity-70">{item.sub}</span> : null}
      </button>
    );
  };

const cropAnchorButton = (
    anchor: "topRight" | "center" | "bottomLeft",
    label: string,
  ) => {
    const selected = cropAnchor === anchor;
    return (
      <button
        key={anchor}
        type="button"
        aria-pressed={selected}
        onClick={() => chooseCropAnchor(anchor)}
        className="px-0.5 py-1 text-xs font-semibold"
        style={
          selected
            ? { backgroundColor: "var(--accent)", color: "var(--accent-text)" }
            : { backgroundColor: "var(--surface)" }
        }
      >
        {label}
      </button>
    );
  };

const renderInpaintPopupLower = () => {
    const cellCls =
      "flex flex-col items-center justify-center gap-0.5 px-1 py-0";
    const labelCls = "text-[10px] font-semibold leading-none";
    const valueCls = "text-xs font-semibold leading-tight whitespace-nowrap";
    const blank = <span aria-hidden="true" />;
    const confirmBtn = (
      <button
        type="button"
        aria-label="インペイントを確定"
        disabled={!inpaintHasResult}
        onClick={() => confirmInpaint()}
        className="flex items-center justify-center px-1 py-0 text-xs font-semibold disabled:opacity-50"
        style={{
          minHeight: "2rem",
          margin: "0.25rem",
          borderRadius: "var(--radius)",
          background: "var(--accent2)",
          color: "var(--on-accent2)",
        }}
      >
        確定
      </button>
    );
    const dirIcons: Record<string, ReactNode> = {
      up: <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 19V5"/><path d="m5 12 7-7 7 7"/></svg>,
      down: <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 5v14"/><path d="m19 12-7 7-7-7"/></svg>,
      left: <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M19 12H5"/><path d="m12 19-7-7 7-7"/></svg>,
      right: <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M5 12h14"/><path d="m12 5 7 7-7 7"/></svg>,
    };
    let cells: ReactNode[] = [];
    if (inpaintFunc === "inpaint") {
      cells = [
        <button
          key="sel"
          type="button"
          aria-label="選択範囲の切り替え"
          aria-pressed={maskMode === "not masked"}
          onClick={() => {
            markSettingsImmediate();
            setMaskMode((prev: any) =>
              prev === "masked" ? "not masked" : "masked",
            );
          }}
          className={cellCls}
          style={{ minHeight: "2.5rem" }}
        >
          <span className={labelCls}>選択範囲</span>
          <span className={`${valueCls} ${MONO}`}>
            {maskMode === "not masked" ? "outside" : "inside"}
          </span>
        </button>,
        blank, blank, blank,
      ];
    } else if (inpaintFunc === "outpaint") {
      const dirLabels = { up: "上", down: "下", left: "左", right: "右" } as const;
      cells = [
        <button
          key="dir"
          type="button"
          aria-label="伸張方向"
          aria-expanded={outpaintDirPopupOpen}
          onClick={() => setOutpaintDirPopupOpen((v) => !v)}
          className={cellCls}
          style={{ minHeight: "2.5rem" }}
        >
          <span className={labelCls}>伸張方向</span>
          <span aria-label={dirLabels[outpaintDir]}>
            {dirIcons[outpaintDir]}
          </span>
        </button>,
        <button
          key="band"
          type="button"
          aria-label="伸張幅"
          onClick={() =>
            setOutpaintBand((v) => (v === 32 ? 64 : v === 64 ? 128 : 32))
          }
          className={cellCls}
          style={{ minHeight: "2.5rem" }}
        >
          <span className={labelCls}>伸張幅</span>
          <span className={`${valueCls} ${MONO}`}>{outpaintBand}px</span>
        </button>,
        blank, blank,
      ];
    } else if (inpaintFunc === "face") {
      cells = [
        <button
          key="face"
          type="button"
          aria-label="範囲生成"
          disabled={detectFaces.isPending || !activePainted || !activeVisible}
          onClick={() => runFaceDetect()}
          className={`${cellCls} disabled:opacity-50`}
          style={{ minHeight: "2.5rem" }}
        >
          <span className={labelCls}>
            {detectFaces.isPending ? "検出中" : "範囲生成"}
          </span>
        </button>,
        blank, blank, blank,
      ];
    } else if (inpaintFunc === "eraser") {
      cells = [
        <button
          key="erase"
          type="button"
          aria-label="消去"
          disabled={lamaInpaint.isPending || !activePainted || !activeVisible || !cropUsable}
          onClick={() => {
            eraserPreviewRef.current = true;
            confirmEraser();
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
            {lamaInpaint.isPending ? "消去中" : "消去"}
          </span>
        </button>,
        blank, blank, blank,
      ];
    }
    return (
      <div className="relative shrink-0">
        {inpaintFunc === "outpaint" && outpaintDirPopupOpen && (
          <div
            className="absolute inset-x-0 z-40 grid border-t border-[var(--border)] bg-[var(--surface)]"
            role="group"
            aria-label="伸張方向の選択"
            style={{
              bottom: "100%",
              gridTemplateColumns: "1fr 1fr 1fr 1fr",
            }}
          >
            {(["up", "down", "left", "right"] as const).map((d) => (
              <button
                key={d}
                type="button"
                aria-label={`アウトペイント方向 ${{ up: "上", down: "下", left: "左", right: "右" }[d]}`}
                aria-pressed={outpaintDir === d}
                onClick={() => {
                  setOutpaintDir(d);
                  setOutpaintDirPopupOpen(false);
                }}
                className={cellCls}
                style={{
                  minHeight: "2.5rem",
                  backgroundColor:
                    outpaintDir === d ? "var(--surface-alt)" : undefined,
                  fontWeight: outpaintDir === d ? 700 : 400,
                }}
              >
                {dirIcons[d]}
                <span className="text-[10px] font-semibold leading-none">
                  {{ up: "上", down: "下", left: "左", right: "右" }[d]}
                </span>
              </button>
            ))}
          </div>
        )}
        <div
          className="relative grid border-t border-[var(--border)] bg-[var(--surface)]"
          role="group"
          aria-label="Inpaintパラメータ"
          style={{ gridTemplateColumns: "1fr 1fr 1fr 1fr 1fr" }}
        >
          {cells}
          {confirmBtn}
        </div>
      </div>
    );
  };

const renderInpaintBlurDenoiseCells = () => {
    const cellCls =
      "flex flex-col items-center justify-center gap-0.5 px-1 py-0";
    const labelCls = "text-[10px] font-semibold leading-none";
    const valueCls = "text-xs font-semibold leading-tight whitespace-nowrap";
    return (
      <>
        {maskBlurPopupOpen && (
          <div
            className="absolute inset-x-2 z-40 grid grid-cols-4 border border-[var(--border)] bg-[var(--surface)] py-1"
            role="group"
            aria-label="ブラーの選択"
            style={{ bottom: "calc(100% + 0.25rem)" }}
          >
            {MASK_BLUR_SIZES.map((v) => {
              const selected = (Number(maskBlur) || 0) === v;
              return (
                <button
                  key={v}
                  type="button"
                  aria-label={`ブラー ${v}`}
                  aria-pressed={selected}
                  onClick={() => {
                    markSettingsImmediate();
                    setMaskBlur(String(v));
                    setMaskBlurPopupOpen(false);
                    setMaskBlurChanging(false);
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
                  <span className="text-xs">{v}</span>
                </button>
              );
            })}
          </div>
        )}
        {inpaintDenoisePopupOpen && (
          <div
            className="absolute inset-x-2 z-40 border border-[var(--border)] bg-[var(--surface)] px-3 py-2"
            role="dialog"
            aria-label="インペイント デノイズ設定"
            style={{ bottom: "calc(100% + 0.25rem)" }}
          >
            <label
              htmlFor="inpaint-denoise-slider"
              className="flex items-center justify-between text-sm"
            >
              <span>denoise（inpaint）</span>
              <span className={MONO}>{inpaintDenoise}</span>
            </label>
            <div className="relative">
              {DENOISE_TICKS.map((tick) => {
                const frac =
                  denoiseStepIndex(String(tick)) /
                  (DENOISE_STEPS.length - 1);
                return (
                  <span
                    key={tick}
                    aria-hidden="true"
                    data-denoise-tick={tick}
                    className="pointer-events-none absolute top-1/2"
                    style={{
                      left: `calc(8px + (100% - 16px) * ${frac})`,
                      width: 2,
                      height: 12,
                      backgroundColor: "#c9c9c9",
                      transform: "translate(-50%, -50%)",
                    }}
                  />
                );
              })}
              <input
                id="inpaint-denoise-slider"
                aria-label="インペイント デノイズ値"
                type="range"
                min={0}
                max={DENOISE_STEPS.length - 1}
                step={1}
                value={denoiseStepIndex(inpaintDenoise)}
                onChange={(e) =>
                  setInpaintDenoise(
                    String(DENOISE_STEPS[Number(e.target.value)] ?? 0.5),
                  )
                }
                className="relative w-full"
              />
            </div>
          </div>
        )}
        <button
          type="button"
          aria-label="ブラー"
          aria-pressed={maskBlurPopupOpen}
          onClick={() => {
            setInpaintDenoisePopupOpen(false);
            setMaskBlurChanging(!maskBlurPopupOpen);
            setMaskBlurPopupOpen((v) => !v);
          }}
          className={cellCls}
          style={{ minHeight: "2.5rem" }}
        >
          <span className={labelCls}>ブラー</span>
          <span className={valueCls}>{maskBlur}</span>
        </button>
        <button
          type="button"
          aria-label="デノイズ"
          aria-pressed={inpaintDenoisePopupOpen}
          onClick={() => {
            setMaskBlurPopupOpen(false);
            setMaskBlurChanging(false);
            setInpaintDenoisePopupOpen((v) => !v);
          }}
          className={cellCls}
          style={{ minHeight: "2.5rem" }}
        >
          <span className={labelCls}>デノイズ</span>
          <span className={`${valueCls} ${MONO}`}>{inpaintDenoise}</span>
        </button>
      </>
    );
  };

const renderInpaintToolPanel = () => {
    // Order (keim 2026-12-23): focus depth sits between
    // face recognition and outpaint.
    const tools: {
      id: InpaintFunc;
      label: string;
      icon: ReactNode;
      disabled?: boolean;
    }[] = [
      {
        id: "inpaint",
        label: "インペイント",
        icon: (
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m15 4 5 5L8 21H3v-5Z"/><path d="m13 6 5 5"/></svg>
        ),
      },
      {
        id: "face",
        label: "顔認識",
        icon: (
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 7V5a2 2 0 0 1 2-2h2"/><path d="M17 3h2a2 2 0 0 1 2 2v2"/><path d="M21 17v2a2 2 0 0 1-2 2h-2"/><path d="M7 21H5a2 2 0 0 1-2-2v-2"/><circle cx="12" cy="10" r="3"/><path d="M7 21c.6-2.4 2.6-4 5-4s4.4 1.6 5 4"/></svg>
        ),
      },
      {
        id: "dof",
        label: "焦点深度",
        disabled:
          estimateDepth.isPending ||
          drawLayerOrderRef.current.length >= DRAW_LAYER_MAX ||
          !activePainted ||
          !activeVisible,
        icon: (
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 7V5a2 2 0 0 1 2-2h2"/><path d="M17 3h2a2 2 0 0 1 2 2v2"/><path d="M21 17v2a2 2 0 0 1-2 2h-2"/><path d="M7 21H5a2 2 0 0 1-2-2v-2"/><circle cx="12" cy="12" r="3"/></svg>
        ),
      },
      {
        id: "outpaint",
        label: "アウトペイント",
        icon: (
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 3h6v6"/><path d="m21 3-7 7"/><path d="M9 21H3v-6"/><path d="m3 21 7-7"/></svg>
        ),
      },
      {
        id: "eraser",
        label: "消しゴム",
        icon: (
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21"/><path d="M22 21H7"/><path d="m5 11 9 9"/></svg>
        ),
      },
    ];
    return (
      <div
        className="grid shrink-0 border-t border-[var(--border)] bg-[var(--surface)]"
        role="group"
        aria-label="AIパネル"
        style={{ gridTemplateColumns: "1fr 1fr 1fr 1fr 1fr" }}
      >
        {tools.map((t) => {
          const on = inpaintFunc === t.id;
          return (
            <button
              key={t.id}
              type="button"
              aria-label={`${t.label}機能`}
              aria-pressed={on}
              disabled={t.disabled}
              onClick={() => selectInpaintFunc(t.id)}
              className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 disabled:opacity-50"
              style={{
                minHeight: "3.25rem",
                backgroundColor: on ? "var(--surface-alt)" : undefined,
                fontWeight: on ? 700 : 400,
              }}
            >
              {t.icon}
              <span className="text-[10px] font-semibold leading-none">
                {t.label}
              </span>
            </button>
          );
        })}
      </div>
    );
  };
  return {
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
    closeFilterSession,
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
    onGradientPointerCancel,
    onGradientPointerDown,
    onGradientPointerMove,
    onGradientPointerUp,
    alignGradientPoint,
    confirmGradient,
    renderGradientOverlay,
    updateGradientPreview,
    onDofPointerDown,
    onDofPointerMove,
    onDofPointerUp,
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
    startDof,
    switchDrawTool,
    toggleDrawBalloonTool,
    deleteSelectedTextItem,
    toggleBlurLink,
    toggleDrawLayerVisible,
    toggleDrawLayerLocked,
    updateDofPreview,
    updateFilterPreview,
    updateOutlineEffect,
    closeDof,
    chooseCropAnchor,
    chooseCropAspect,
    rasterizeActiveCutout,
    eraseCropRegion,
    insertCutoutLayerAboveActive,
    renderActiveLayerCanvas,
    cancelCropMoveDrag,
    cancelCropRectDrag,
    armCropDrag,
    pickTopDrawLayerAt,
    registerCropTap,
    pointInCropPolygon,
    applyCropDrag,
    detentPointAxis,
    moveDofFocalTo,
    settleEraserStroke,
    renderDrawPreview,
    activateEyedropper,
    commitDrawStroke,
    reorderDrawLayerTo,
    layerDragOrderIndex,
    finishProcessTap,
    confirmInpaint,
    runFaceDetect,
    confirmEraser,
    selectInpaintFunc,
    inpaintGenSize,
    ensureFilterSelection,
    onExitProcessTool,
    onEnterProcessTool,
    publishBlurPreview,
    publishMosaicPreview,
    redrawOutlineBand,
    buildSelectionFilterCanvas,
    applyEraserDabs,
    sampledColorHex,
    clearProcessTapWait,
    anyProcessToolOpen,
    renderCompositeThroughActive,
    buildSelectionMaskCanvas,
    applyCropAspectSelection,
    cropDragQuad,
    drawRegionAffine,
    drawStampPlacements,
    expandDrawBBox,
    expandWorkingSizeForOutpaint,
    onEnterDrawTool,
    startInpaint,
    drawPointFromEvent,
    updateCropUsable,
    rectSelectionPoints,
    detentMaxCoord,
    detentMinCoord,
    normalizeProcessPreview,
    hasUsableSelection,
    buildToneResultCanvas,
    buildBlurResultCanvas,
    buildMosaicResultCanvas,
    dabPlacements,
    boxBlurAxis,
  };
}
