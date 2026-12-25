// Process pane (画像加工) UI (phase 4, keim 2026-12-21):
// the JSX moved verbatim out of App.tsx. Process-only state
// comes from the zustand store, canvas/drag refs from the
// ref registry; everything else (shared core + App-side
// handlers/derived values) arrives through the ctx prop,
// typed loosely for now and narrowed as logic moves in
// phase 5.
import { useState, type CSSProperties } from "react";
import { HexColorPicker } from "react-colorful";
import { DEFAULT_OUTLINE_EFFECT, type LayerOutlineEffect } from "../outline";
import { temperatureGains } from "../constants";
import {
  DRAG_HIT_HALF_PX,
  DRAW_BLEND_MODES,
  DRAW_LAYER_MAX,
  SNAP_PX,
  panelLogicalSize,
  panelMaskBBox,
} from "../geometry";
import {
  BLUR_PX_LIST,
  DRAW_BRUSH_SIZES,
  DRAW_ERASER_TYPES,
  DRAW_PEN_TYPES,
  MOSAIC_BLOCK_LIST,
} from "../stamp";
import { SIZE_LANDSCAPE_ROW, SIZE_PORTRAIT_COL } from "../constants";
import { useProcessStore } from "./store";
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
  panelMaskDragRef,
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
  mangaEdit: {
    // Split-tree leaf: frame derived from the tree, frame
    // editing disabled (keim 2026-12-22).
    frameLocked?: boolean;
  } | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  editorSource: any;
  ensurePanelCapacity: (
    mask: { x: number; y: number }[] | null,
    shrink: boolean,
  ) => void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  estimateDepth: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  imageNamePlate: any;
  inpaintPrompt: string | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  lamaInpaint: any;
  onProcessBackButton: () => void;
  openMangaPane: () => void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  processZoom: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  removeBg: any;
  saveEditedFromProcessPane: () => void;
  archiveProcessPage: () => void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sdInpaint: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  switchTab: any;
  prompt: string;
  setTextTarget: (target: "main" | "inpaint") => void;
};

export function ProcessPane({ ctx }: { ctx: ProcessPaneCtx }) {
  // Which gradient end the color picker edits (keim
  // 2026-12-24); null = picker closed.
  const [gradientColorTarget, setGradientColorTarget] = useState<
    "left" | "right" | null
  >(null);
  const [textColorTarget, setTextColorTarget] = useState<
    "text" | "stroke" | null
  >(null);
  const {
    createEditedJob,
    editorCanSaveEdited,
    mangaEdit,
    editorSource,
    ensurePanelCapacity,
    estimateDepth,
    imageNamePlate,
    inpaintPrompt,
    lamaInpaint,
    onProcessBackButton,
    openMangaPane,
    processZoom,
    removeBg,
    saveEditedFromProcessPane,
    archiveProcessPage,
    sdInpaint,
    switchTab,
    prompt,
    setTextTarget,
  } = ctx;
  const {
    AUTO_SELECT_MODELS,
    addDrawLayer,
    addTextDrawLayer,
    updateActiveTextLayer,
    addEffectDrawLayer,
    updateActiveEffectLayer,
    addGradientDrawLayer,
    updateActiveGradientLayer,
    confirmDof,
    confirmFilter,
    cropAnchorButton,
    cropCanvasToActiveLayer,
    cropRatioButton,
    deleteDrawLayer,
    doAutoSelect,
    doCropCopy,
    doCropCut,
    doCropPaste,
    doMaskMerge,
    doMaskSeparate,
    downloadProcessImage,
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
    toggleBlurLink,
    toggleDrawLayerVisible,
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
  const downloadName = useProcessStore((s) => s.downloadName);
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
  const drawTypeOpen = useProcessStore((s) => s.drawTypeOpen);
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
  const layerParamOpen = useProcessStore((s) => s.layerParamOpen);
  const setLayerParamOpen = useProcessStore((s) => s.setLayerParamOpen);
  const maskBlurPopupOpen = useProcessStore((s) => s.maskBlurPopupOpen);
  const mosaicBlockIdx = useProcessStore((s) => s.mosaicBlockIdx);
  const outlineColorPickerOpen = useProcessStore((s) => s.outlineColorPickerOpen);
  const outlinePopupOpen = useProcessStore((s) => s.outlinePopupOpen);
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
  const setDownloadName = useProcessStore((s) => s.setDownloadName);
  const setDrawBrush = useProcessStore((s) => s.setDrawBrush);
  const setDrawBrushChanging = useProcessStore((s) => s.setDrawBrushChanging);
  const setDrawColor = useProcessStore((s) => s.setDrawColor);
  const setDrawEraserTypeId = useProcessStore((s) => s.setDrawEraserTypeId);
  const setDrawPenTypeId = useProcessStore((s) => s.setDrawPenTypeId);
  const setDrawTypeOpen = useProcessStore((s) => s.setDrawTypeOpen);
  const setExitConfirmOpen = useProcessStore((s) => s.setExitConfirmOpen);
  const setFaceBoxes = useProcessStore((s) => s.setFaceBoxes);
  const setFilterBypass = useProcessStore((s) => s.setFilterBypass);
  const setFilterTone = useProcessStore((s) => s.setFilterTone);
  const setInpaintDenoisePopupOpen = useProcessStore((s) => s.setInpaintDenoisePopupOpen);
  const setNewLayerPopupOpen = useProcessStore((s) => s.setNewLayerPopupOpen);
  const setMaskBlurChanging = useProcessStore((s) => s.setMaskBlurChanging);
  const setMaskBlurPopupOpen = useProcessStore((s) => s.setMaskBlurPopupOpen);
  const setMosaicBlockIdx = useProcessStore((s) => s.setMosaicBlockIdx);
  const setOutlineColorPickerOpen = useProcessStore((s) => s.setOutlineColorPickerOpen);
  const setOutlinePopupOpen = useProcessStore((s) => s.setOutlinePopupOpen);
  const setPanelMask = useProcessStore((s) => s.setPanelMask);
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
  // Logical image size = panel mask bbox (min 512, process
  // pane only); the layer canvases keep source coordinates,
  // mapped into the logical frame by contentRect below.
  const panelBBox = drawNatural
    ? panelMaskBBox(panelMask, drawNatural, panelOrigin)
    : null;
  const panelLogical = drawNatural
    ? panelLogicalSize(panelMask, drawNatural, panelOrigin)
    : null;
  const displayBase = outpaintPreview ?? panelLogical;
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
  // drawRect (offset by the outpaint band while its result
  // preview is showing; identical otherwise).
  const contentRect =
    drawRect && drawNatural && displayNatural && (outpaintPreview || outpaintMargin)
      ? {
          left:
            drawRect.left +
            (((outpaintPreview?.dx ?? 0) + outpaintMargin) / displayNatural.w) *
              drawRect.w,
          top:
            drawRect.top +
            (((outpaintPreview?.dy ?? 0) + outpaintMargin) / displayNatural.h) *
              drawRect.h,
          w: (drawNatural.w / displayNatural.w) * drawRect.w,
          h: (drawNatural.h / displayNatural.h) * drawRect.h,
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
  // The draw brush diameter is specified in image pixels; the
  // sample circle's on-screen size follows the displayed image
  // size and the pinch zoom.
  const drawSampleDiameter =
    drawRect && drawNatural
      ? drawBrush * (drawRect.w / drawNatural.w) * processZoom.scale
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
  const activeText = activeLayerEntry?.text ?? null;
  const activeEffect = activeLayerEntry?.effect ?? null;
  const activeGradient = activeLayerEntry?.gradient ?? null;
  const activePainted = activeLayerEntry?.painted ?? false;
  const activeOutline: LayerOutlineEffect = activeLayerEntry?.outline ?? {
    ...DEFAULT_OUTLINE_EFFECT,
    enabled: false,
  };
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
                    composite / current layer / input surface /
                    one canvas per upper layer. The upper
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
                {drawRect && drawNatural && (
                  <canvas
                    ref={drawPreviewRef}
                    data-draw-preview-canvas="true"
                    aria-label="描画エリア"
                    width={outpaintPreview?.w ?? panelCapacity.w}
                    height={outpaintPreview?.h ?? panelCapacity.h}
                    data-outpaint-margin={outpaintMargin || undefined}
                    onPointerDown={dofOpen ? onDofPointerDown : gradientActive ? onGradientPointerDown : cropOpen || layerOpen || inpaintOpen || (filterOpen && !filterFunc) ? onCropPointerDown : onDrawPointerDown}
                    onPointerMove={dofOpen ? onDofPointerMove : gradientActive ? onGradientPointerMove : cropOpen || layerOpen || inpaintOpen || (filterOpen && !filterFunc) ? onCropPointerMove : onDrawPointerMove}
                    onPointerUp={dofOpen ? onDofPointerUp : gradientActive ? onGradientPointerUp : cropOpen || layerOpen || inpaintOpen || (filterOpen && !filterFunc) ? onCropPointerUp : onDrawPointerUp}
                    onPointerCancel={dofOpen ? onDofPointerCancel : gradientActive ? onGradientPointerCancel : cropOpen || layerOpen || inpaintOpen || (filterOpen && !filterFunc) ? onCropPointerCancel : onDrawPointerCancel}
                    className="absolute"
                    style={{
                      left: outpaintMargin
                        ? (previewRect?.left ?? drawRect.left)
                        : contentRect.left,
                      top: outpaintMargin
                        ? (previewRect?.top ?? drawRect.top)
                        : contentRect.top,
                      width: outpaintMargin ? drawRect.w : contentRect.w,
                      height: outpaintMargin ? drawRect.h : contentRect.h,
                      touchAction: "none",
                      cursor: "crosshair",
                      transform: processZoom.transform,
                      transformOrigin: zoomOrigin(
                        outpaintMargin
                          ? (previewRect?.left ?? drawRect.left)
                          : contentRect.left,
                        outpaintMargin
                          ? (previewRect?.top ?? drawRect.top)
                          : contentRect.top,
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
                {(cropOpen || filterOpen || inpaintOpen) && (
                  <canvas
                    ref={cropOverlayRef}
                    data-crop-overlay="true"
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-0"
                    style={{ width: "100%", height: "100%" }}
                  />
                )}
                {inpaintOpen && inpaintFunc === "outpaint" && drawNatural && displayNatural && drawRect && (
                  <div
                    aria-hidden="true"
                    data-outpaint-outline="true"
                    className="pointer-events-none absolute border-2 border-dashed border-[var(--accent)]"
                    style={{
                      left: drawRect.left + ((128 - (outpaintDir === "left" ? outpaintBand : 0)) / displayNatural.w) * drawRect.w,
                      top: drawRect.top + ((128 - (outpaintDir === "up" ? outpaintBand : 0)) / displayNatural.h) * drawRect.h,
                      width: ((drawNatural.w + (outpaintDir === "left" || outpaintDir === "right" ? outpaintBand : 0)) / displayNatural.w) * drawRect.w,
                      height: ((drawNatural.h + (outpaintDir === "up" || outpaintDir === "down" ? outpaintBand : 0)) / displayNatural.h) * drawRect.h,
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
                      // The panel frame may extend beyond
                      // the image (keim 2026-12-19):
                      // render and hit-test outside the
                      // image box. Only the 8 drag points
                      // take pointer events; everywhere
                      // else the press falls through to
                      // the layer tool's hit test (topmost
                      // layer becomes the edit target).
                      overflow: "visible",
                      pointerEvents: "none",
                    }}
                    onPointerDown={(e) => {
                      if (mangaEdit?.frameLocked) return;
                      const target = e.target as Element;
                      const vertexAttr =
                        target.getAttribute("data-panel-vertex");
                      const edgeAttr =
                        target.getAttribute("data-panel-edge");
                      if (vertexAttr == null && edgeAttr == null) {
                        return;
                      }
                      e.stopPropagation();
                      const points = panelMask ?? [
                        { x: panelOrigin.x, y: panelOrigin.y },
                        { x: panelOrigin.x + drawNatural.w, y: panelOrigin.y },
                        {
                          x: panelOrigin.x + drawNatural.w,
                          y: panelOrigin.y + drawNatural.h,
                        },
                        { x: panelOrigin.x, y: panelOrigin.y + drawNatural.h },
                      ];
                      panelMaskDragRef.current = {
                        pointerId: e.pointerId,
                        startX: e.clientX,
                        startY: e.clientY,
                        origMask: points.map((pt) => ({ ...pt })),
                        kind:
                          vertexAttr != null
                            ? "mask-vertex"
                            : "mask-edge",
                        index: Number(vertexAttr ?? edgeAttr ?? 0),
                      };
                      if (!panelMask) setPanelMask(points);
                      try {
                        (e.currentTarget as Element).setPointerCapture?.(
                          e.pointerId,
                        );
                      } catch {
                        // Synthetic / already-released pointer.
                      }
                    }}
                    onPointerMove={(e) => {
                      const drag = panelMaskDragRef.current;
                      if (!drag || drag.pointerId !== e.pointerId) {
                        return;
                      }
                      e.stopPropagation();
                      const rect = (
                        e.currentTarget as SVGSVGElement
                      ).getBoundingClientRect();
                      const scaleX = panelCapacity.w / rect.width;
                      const scaleY = panelCapacity.h / rect.height;
                      const dx = (e.clientX - drag.startX) * scaleX;
                      const dy = (e.clientY - drag.startY) * scaleY;
                      // A vertex never crosses the other
                      // vertices' range (keim 2026-12-19):
                      // left vertices stay left of both
                      // right vertices, top vertices above
                      // both bottom ones, and symmetrically.
                      const orig = drag.origMask;
                      const clampVertex = (
                        i: number,
                        nx: number,
                        ny: number,
                        pts: { x: number; y: number }[],
                      ) => {
                        const left = i === 0 || i === 3;
                        const top = i === 0 || i === 1;
                        const xs = pts
                          .filter((_, k) =>
                            left ? k === 1 || k === 2 : k === 0 || k === 3,
                          )
                          .map((pt) => pt.x);
                        const ys = pts
                          .filter((_, k) =>
                            top ? k === 2 || k === 3 : k === 0 || k === 1,
                          )
                          .map((pt) => pt.y);
                        return {
                          x: left
                            ? Math.min(nx, Math.min(...xs))
                            : Math.max(nx, Math.max(...xs)),
                          y: top
                            ? Math.min(ny, Math.min(...ys))
                            : Math.max(ny, Math.max(...ys)),
                        };
                      };
                      if (drag.kind === "mask-edge") {
                        // Edge midpoint: both vertices move
                        // together on ONE axis (left/right
                        // edges x only, top/bottom y only),
                        // with no detent (keim 2026-12-19).
                        const i = drag.index;
                        const j = (i + 1) % 4;
                        const vertical = i === 1 || i === 3;
                        let d = vertical ? dx : dy;
                        for (const k of [i, j]) {
                          const moved = clampVertex(
                            k,
                            orig[k]!.x + (vertical ? d : 0),
                            orig[k]!.y + (vertical ? 0 : d),
                            orig,
                          );
                          const allowed = vertical
                            ? moved.x - orig[k]!.x
                            : moved.y - orig[k]!.y;
                          if (Math.abs(allowed) < Math.abs(d)) {
                            d = allowed;
                          }
                        }
                        setPanelMask(
                          orig.map((pt, k) =>
                            k === i || k === j
                              ? {
                                  x: Math.round(
                                    pt.x + (vertical ? d : 0),
                                  ),
                                  y: Math.round(
                                    pt.y + (vertical ? 0 : d),
                                  ),
                                }
                              : pt,
                          ),
                        );
                        return;
                      }
                      const i = drag.index;
                      let nx = orig[i]!.x + dx;
                      let ny = orig[i]!.y + dy;
                      // Detent (keim 2026-12-19): snap to
                      // horizontal / vertical edge positions
                      // within ~12 display px.
                      const snapX = SNAP_PX * scaleX;
                      const snapY = SNAP_PX * scaleY;
                      for (const j of [(i + 1) % 4, (i + 3) % 4]) {
                        if (Math.abs(nx - orig[j]!.x) <= snapX) {
                          nx = orig[j]!.x;
                        }
                        if (Math.abs(ny - orig[j]!.y) <= snapY) {
                          ny = orig[j]!.y;
                        }
                      }
                      const clamped = clampVertex(i, nx, ny, orig);
                      setPanelMask(
                        orig.map((pt, k) =>
                          k === i
                            ? {
                                x: Math.round(clamped.x),
                                y: Math.round(clamped.y),
                              }
                            : pt,
                        ),
                      );
                    }}
                    onPointerUp={(e) => {
                      if (
                        panelMaskDragRef.current?.pointerId ===
                        e.pointerId
                      ) {
                        panelMaskDragRef.current = null;
                        // Allocation on drop only (grow).
                        ensurePanelCapacity(panelMask, false);
                      }
                    }}
                    onPointerCancel={() => {
                      panelMaskDragRef.current = null;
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
                      // Handles sized in display px: 24px
                      // visible, 40px hit area (the common
                      // drag rule).
                      const displayScale =
                        contentRect.w / panelCapacity.w;
                      const handle = 24 / displayScale;
                      const hit = (DRAG_HIT_HALF_PX * 2) / displayScale;
                      const pts = points
                        .map((pt) => `${pt.x},${pt.y}`)
                        .join(" ");
                      const extent =
                        Math.max(drawNatural.w, drawNatural.h) * 4;
                      const mid = (a: number, b: number) =>
                        (a + b) / 2;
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
                          {!mangaEdit?.frameLocked && points.map((pt, i) => {
                            const next = points[(i + 1) % 4]!;
                            const mx = mid(pt.x, next.x);
                            const my = mid(pt.y, next.y);
                            return (
                              <g key={i}>
                                <rect
                                  data-panel-edge={i}
                                  aria-label={`コマ枠辺 ${i + 1} 中点`}
                                  x={mx - hit / 2}
                                  y={my - hit / 2}
                                  width={hit}
                                  height={hit}
                                  fill="transparent"
                                  pointerEvents="all"
                                  style={{
                                    cursor:
                                      i === 1 || i === 3
                                        ? "ew-resize"
                                        : "ns-resize",
                                  }}
                                />
                                <rect
                                  x={mx - handle / 2}
                                  y={my - handle / 2}
                                  width={handle}
                                  height={handle}
                                  fill="#fff"
                                  stroke="#000"
                                  strokeWidth={frame}
                                  pointerEvents="none"
                                />
                                <rect
                                  data-panel-vertex={i}
                                  aria-label={`コマ枠頂点 ${i + 1}`}
                                  x={pt.x - hit / 2}
                                  y={pt.y - hit / 2}
                                  width={hit}
                                  height={hit}
                                  fill="transparent"
                                  pointerEvents="all"
                                  style={{ cursor: "grab" }}
                                />
                                <rect
                                  x={pt.x - handle / 2}
                                  y={pt.y - handle / 2}
                                  width={handle}
                                  height={handle}
                                  fill="#fff"
                                  stroke="#000"
                                  strokeWidth={frame}
                                  pointerEvents="none"
                                />
                              </g>
                            );
                          })}
                        </>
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
                    className="pointer-events-none"
                    style={{
                      position: "fixed",
                      left: eyedropperUi.x,
                      top: eyedropperUi.y,
                      width: 300,
                      height: 300,
                      transform: "translate(-50%, -50%)",
                      borderRadius: "50%",
                      border: `50px solid ${eyedropperUi.color}`,
                      boxSizing: "border-box",
                      boxShadow:
                        "0 0 0 1px rgba(0, 0, 0, 0.35), inset 0 0 0 1px rgba(0, 0, 0, 0.35)",
                      zIndex: 40,
                    }}
                  />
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
                    round "+" button (its own outline is the
                    circle, the same size as a thumbnail)
                    that adds a new layer; below it, one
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
                    zIndex: 20,
                    bottom: "calc(4px + 53px)",
                  }}
                >
                  <button
                    type="button"
                    aria-label="新規レイヤー"
                    disabled={drawLayers.length >= DRAW_LAYER_MAX}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={() => addDrawLayer()}
                    className="flex shrink-0 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface)]"
                    style={{
                      width: "2.25rem",
                      height: "2.25rem",
                      minHeight: "2.25rem",
                      padding: 0,
                      boxShadow: "0 1px 4px rgba(0, 0, 0, 0.3)",
                      opacity:
                        drawLayers.length >= DRAW_LAYER_MAX
                          ? 0.4
                          : undefined,
                    }}
                  >
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true">
                      <path d="M12 5v14M5 12h14" />
                    </svg>
                  </button>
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
                          {(layer.text || layer.effect || layer.gradient) && (
                            <span
                              data-layer-kind-badge={layer.text ? (layer.text.variant === "text" ? "TXT" : "BAL") : layer.effect ? "EFF" : "GRD"}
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
                              {layer.text ? (layer.text.variant === "text" ? "TXT" : "BAL") : layer.effect ? "EFF" : "GRD"}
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
                            switchTab("editor");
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
                    <HexColorPicker
                      color={drawColor}
                      onChange={setDrawColor}
                      style={{ width: "100%", height: 180 }}
                    />
                  </div>
                </>
              )}
              {drawOpen && drawTypeOpen && (
                <div
                  className="absolute inset-x-2 z-40 grid grid-cols-4 border border-[var(--border)] bg-[var(--surface)] py-1"
                  role="group"
                  aria-label="種類の選択"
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
              {drawOpen && (
                <div
                  className="absolute inset-x-0 z-10 grid border-t border-[var(--border)] bg-[var(--surface)]"
                  role="group"
                  aria-label="描画パネル"
                  style={{
                    bottom: "4.25rem",
                    gridTemplateColumns: "2fr 2fr 4fr 2fr",
                  }}
                >
                  <button
                    type="button"
                    aria-label="描画色"
                    aria-pressed={colorPickerOpen}
                    onClick={() => {
                      setDrawTypeOpen(false);
                      setColorPickerOpen((v) => !v);
                    }}
                    className="flex flex-col items-center justify-center gap-0.5 px-1 py-0"
                    style={{ minHeight: "3.25rem" }}
                  >
                    <span className="text-xs font-semibold leading-none">色</span>
                    <span
                      aria-hidden="true"
                      data-draw-swatch="true"
                      className="block h-6 w-10 border border-[var(--border)]"
                      style={{ backgroundColor: drawColor }}
                    />
                  </button>
                  <button
                    type="button"
                    aria-label="種類"
                    aria-pressed={drawTypeOpen}
                    onClick={() => {
                      setColorPickerOpen(false);
                      setDrawTypeOpen((v) => !v);
                    }}
                    className="flex flex-col items-center justify-center gap-0.5 px-1 py-0"
                    style={{ minHeight: "3.25rem" }}
                  >
                    <span className="text-xs font-semibold leading-none">種類</span>
                    <span className="text-xs font-semibold leading-tight">
                      {drawTool !== "eraser"
                        ? drawPenType.name
                        : drawEraserType.name}
                    </span>
                  </button>
                  <label
                    className="flex flex-col items-center justify-center gap-0.5 px-2 py-0"
                    style={{ minHeight: "3.25rem" }}
                  >
                    <span className="text-xs font-semibold leading-none">
                      太さ {drawBrush}
                    </span>
                    <input
                      type="range"
                      min={0}
                      max={DRAW_BRUSH_SIZES.length - 1}
                      step={1}
                      aria-label="ブラシの太さ"
                      value={Math.max(0, DRAW_BRUSH_SIZES.indexOf(drawBrush))}
                      onChange={(e) => {
                        const s = DRAW_BRUSH_SIZES[Number(e.target.value)];
                        if (s != null) setDrawBrush(s);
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
                  <button
                    type="button"
                    aria-label="描画モード"
                    aria-pressed={drawTool === "eraser"}
                    onClick={() =>
                      switchDrawTool(
                        drawTool === "pen"
                          ? "line"
                          : drawTool === "line"
                            ? "eraser"
                            : "pen",
                      )
                    }
                    className="flex flex-col items-center justify-center gap-0.5 px-1 py-0"
                    style={{ minHeight: "3.25rem" }}
                  >
                    <span className="text-xs font-semibold leading-none">モード</span>
                    <span className="text-sm font-semibold leading-tight">
                      {drawTool === "eraser"
                        ? "消しゴム"
                        : drawTool === "line"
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
                    className="absolute inset-x-0 z-10"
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
                  className="absolute inset-x-0 z-10 grid border-t border-[var(--border)] bg-[var(--surface)]"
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
                  className="absolute inset-x-0 z-10 border-t border-[var(--border)] bg-[var(--surface)]"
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
              {layerOpen && (
                <>
                {/* The layer tool (keim 2026-12-06 rework):
                    no layer list and no modal backdrop.
                    The pane shows the thumbnail rail (right
                    edge, as with the other tools), the former
                    property panel as a popup above the action
                    row, and the 4-button action row in the
                    usual panel slot. The property panel is
                    5/6 wide and left-aligned so the rail
                    thumbnails stay visible beside it; its
                    popups stack above it at the same width.
                    Five equal buttons (keim 2026-12-19):
                    visibility / blend / outline / alpha /
                    type. Alpha is a numeric button opening
                    a slider popup; type is normal / text
                    (manga phase 3). All act on the active
                    layer. */}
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
                {outlinePopupOpen && !activeEffect && !activeGradient && (
                  <div
                    className="absolute z-30 border border-[var(--border)] bg-[var(--surface)] px-2 py-1"
                    role="group"
                    aria-label="輪郭線効果"
                    style={{ bottom: "11.25rem", left: 0, width: "calc(100% * 5 / 6)" }}
                  >
                    <div
                      className="grid items-center gap-1"
                      style={{ gridTemplateColumns: "3.5rem 1fr 1fr 1fr" }}
                    >
                      <button
                        type="button"
                        aria-label="輪郭線の有効切替"
                        aria-pressed={activeOutline.enabled}
                        onClick={() =>
                          updateOutlineEffect({
                            enabled: !activeOutline.enabled,
                          })
                        }
                        className="flex items-center justify-center px-1 py-0 text-xs font-semibold"
                        style={{
                          minHeight: "2.25rem",
                          backgroundColor: activeOutline.enabled
                            ? "var(--surface-alt)"
                            : undefined,
                        }}
                      >
                        {activeOutline.enabled ? "ON" : "OFF"}
                      </button>
                      {(
                        [
                          ["outside", "外側"],
                          ["inside", "内側"],
                          ["center", "中心"],
                        ] as const
                      ).map(([value, label]) => (
                        <button
                          key={value}
                          type="button"
                          aria-label={`輪郭線の位置：${label}`}
                          aria-pressed={activeOutline.position === value}
                          onClick={() =>
                            updateOutlineEffect({ position: value })
                          }
                          className="flex items-center justify-center px-1 py-0 text-xs font-semibold"
                          style={{
                            minHeight: "2.25rem",
                            backgroundColor:
                              activeOutline.position === value
                                ? "var(--surface-alt)"
                                : undefined,
                          }}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                    <div
                      className="grid items-center gap-1"
                      style={{ gridTemplateColumns: "5.5rem 1fr" }}
                    >
                      <span className="text-xs font-semibold">
                        太さ {activeOutline.width}px
                      </span>
                      <input
                        type="range"
                        min={0.5}
                        max={64}
                        step={0.5}
                        aria-label="輪郭線の太さ"
                        value={activeOutline.width}
                        onChange={(e) =>
                          updateOutlineEffect({
                            width: Number(e.target.value),
                          })
                        }
                        className="w-full"
                        style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }}
                      />
                    </div>
                    <div
                      className="grid items-center gap-1"
                      style={{ gridTemplateColumns: "5.5rem 1fr 1fr 1fr" }}
                    >
                      <span className="text-xs font-semibold">色</span>
                      <button
                        type="button"
                        aria-label="輪郭線の色：黒"
                        aria-pressed={activeOutline.color === "#000000"}
                        onClick={() =>
                          updateOutlineEffect({ color: "#000000" })
                        }
                        className="flex items-center justify-center px-1 py-0"
                        style={{ minHeight: "2.25rem" }}
                      >
                        <span
                          aria-hidden="true"
                          className="block h-5 w-8 border border-[var(--border)]"
                          style={{ backgroundColor: "#000000" }}
                        />
                      </button>
                      <button
                        type="button"
                        aria-label="輪郭線の色：白"
                        aria-pressed={activeOutline.color === "#ffffff"}
                        onClick={() =>
                          updateOutlineEffect({ color: "#ffffff" })
                        }
                        className="flex items-center justify-center px-1 py-0"
                        style={{ minHeight: "2.25rem" }}
                      >
                        <span
                          aria-hidden="true"
                          className="block h-5 w-8 border border-[var(--border)]"
                          style={{ backgroundColor: "#ffffff" }}
                        />
                      </button>
                      <button
                        type="button"
                        aria-label="輪郭線の色：カスタム"
                        aria-expanded={outlineColorPickerOpen}
                        onClick={() =>
                          setOutlineColorPickerOpen((v) => !v)
                        }
                        className="flex items-center justify-center px-1 py-0"
                        style={{ minHeight: "2.25rem" }}
                      >
                        <span
                          aria-hidden="true"
                          className="block h-5 w-8 border border-[var(--border)]"
                          style={{ backgroundColor: activeOutline.color }}
                        />
                      </button>
                    </div>
                    {outlineColorPickerOpen && (
                      <HexColorPicker
                        color={activeOutline.color}
                        onChange={(color) =>
                          updateOutlineEffect({ color })
                        }
                        style={{ width: "100%", height: 140 }}
                      />
                    )}
                    <div
                      className="grid items-center gap-1"
                      style={{ gridTemplateColumns: "5.5rem 1fr" }}
                    >
                      <span className="text-xs font-semibold">
                        不透明度 {activeOutline.opacity}%
                      </span>
                      <input
                        type="range"
                        min={0}
                        max={100}
                        step={1}
                        aria-label="輪郭線の不透明度"
                        value={activeOutline.opacity}
                        onChange={(e) =>
                          updateOutlineEffect({
                            opacity: Number(e.target.value),
                          })
                        }
                        className="w-full"
                        style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }}
                      />
                    </div>
                    <div
                      className="grid items-center gap-1"
                      style={{ gridTemplateColumns: "5.5rem 1fr" }}
                    >
                      <span className="text-xs font-semibold">
                        閾値 {activeOutline.threshold}
                      </span>
                      <input
                        type="range"
                        min={1}
                        max={255}
                        step={1}
                        aria-label="輪郭線の閾値"
                        value={activeOutline.threshold}
                        onChange={(e) =>
                          updateOutlineEffect({
                            threshold: Number(e.target.value),
                          })
                        }
                        className="w-full"
                        style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }}
                      />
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
                    <div
                      className="grid items-center gap-1"
                      style={{ gridTemplateColumns: "5.5rem 1fr" }}
                    >
                      <span className="text-xs font-semibold">
                        アルファ {activeAlpha}%
                      </span>
                      <input
                        type="range"
                        min={0}
                        max={100}
                        step={1}
                        aria-label="レイヤーのアルファ値"
                        value={activeAlpha}
                        onChange={(e) =>
                          setDrawLayerAlpha(activeDrawLayerId, Number(e.target.value))
                        }
                        className="w-full"
                        style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }}
                      />
                    </div>
                  </div>
                )}
                {/* Parameter editing is separate from new-layer
                    creation, switching by the current layer
                    type; visibility toggles from the
                    設定 cell (keim 2026-12-25). Normal
                    layers have no parameters, so nothing
                    shows. Blend / outline / alpha popups
                    overlay this panel. */}
                {layerParamOpen && (activeText || activeEffect || activeGradient) && (
                  <div
                    className="absolute z-20 border border-[var(--border)] bg-[var(--surface)]"
                    role="group"
                    aria-label="レイヤーパラメータ"
                    style={{ bottom: "11.25rem", left: 0, width: "calc(100% * 5 / 6)" }}
                  >
                    {activeEffect && (
                      <div className="grid gap-1 px-2 py-2">
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            aria-label="集中線"
                            aria-pressed={activeEffect.effect === "concentration"}
                            onClick={() => updateActiveEffectLayer({ effect: "concentration" })}
                            className="flex-1 border border-[var(--border)] px-1 text-xs font-semibold"
                            style={{ minHeight: "2.25rem", backgroundColor: activeEffect.effect === "concentration" ? "var(--surface-alt)" : undefined }}
                          >
                            集中線
                          </button>
                          <button
                            type="button"
                            aria-label="スピード線"
                            aria-pressed={activeEffect.effect === "speed"}
                            onClick={() => updateActiveEffectLayer({ effect: "speed" })}
                            className="flex-1 border border-[var(--border)] px-1 text-xs font-semibold"
                            style={{ minHeight: "2.25rem", backgroundColor: activeEffect.effect === "speed" ? "var(--surface-alt)" : undefined }}
                          >
                            スピード線
                          </button>
                        </div>
                        <div className="grid items-center gap-1" style={{ gridTemplateColumns: "5.5rem 1fr" }}>
                          <span className="text-xs font-semibold">密度 {activeEffect.density}</span>
                          <input
                            type="range" min={10} max={200} step={2}
                            aria-label="効果線の密度"
                            value={activeEffect.density}
                            onChange={(e) => updateActiveEffectLayer({ density: Number(e.target.value) })}
                            className="w-full"
                            style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }}
                          />
                        </div>
                        {activeEffect.effect === "concentration" && (
                          <div className="grid items-center gap-1" style={{ gridTemplateColumns: "5.5rem 1fr" }}>
                            <span className="text-xs font-semibold">内径 {activeEffect.innerRadius}px</span>
                            <input
                              type="range" min={0} max={500} step={10}
                              aria-label="集中線の内径"
                              value={activeEffect.innerRadius}
                              onChange={(e) => updateActiveEffectLayer({ innerRadius: Number(e.target.value) })}
                              className="w-full"
                              style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }}
                            />
                          </div>
                        )}
                        <div className="grid items-center gap-1" style={{ gridTemplateColumns: "5.5rem 1fr" }}>
                          <span className="text-xs font-semibold">太さ {activeEffect.lineWidth}px</span>
                          <input
                            type="range" min={1} max={10} step={0.5}
                            aria-label="効果線の太さ"
                            value={activeEffect.lineWidth}
                            onChange={(e) => updateActiveEffectLayer({ lineWidth: Number(e.target.value) })}
                            className="w-full"
                            style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }}
                          />
                        </div>
                      </div>
                    )}
                    {activeGradient && (
                      <div className="grid gap-1 px-2 py-2">
                        <div
                          aria-hidden="true"
                          className="h-6 w-full border border-[var(--border)]"
                          style={{
                            background: `linear-gradient(to right, ${activeGradient.leftColor}, ${activeGradient.rightColor})`,
                          }}
                        />
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            aria-label="グラデーション左端色"
                            aria-expanded={gradientColorTarget === "left"}
                            onClick={() =>
                              setGradientColorTarget((v) =>
                                v === "left" ? null : "left",
                              )
                            }
                            className="flex flex-1 items-center justify-center gap-1 border border-[var(--border)] px-1 text-xs font-semibold"
                            style={{ minHeight: "2.25rem" }}
                          >
                            左端
                            <span
                              aria-hidden="true"
                              className="block h-5 w-8 border border-[var(--border)]"
                              style={{ backgroundColor: activeGradient.leftColor }}
                            />
                          </button>
                          <button
                            type="button"
                            aria-label="グラデーション右端色"
                            aria-expanded={gradientColorTarget === "right"}
                            onClick={() =>
                              setGradientColorTarget((v) =>
                                v === "right" ? null : "right",
                              )
                            }
                            className="flex flex-1 items-center justify-center gap-1 border border-[var(--border)] px-1 text-xs font-semibold"
                            style={{ minHeight: "2.25rem" }}
                          >
                            右端
                            <span
                              aria-hidden="true"
                              className="block h-5 w-8 border border-[var(--border)]"
                              style={{ backgroundColor: activeGradient.rightColor }}
                            />
                          </button>
                        </div>
                        {gradientColorTarget && (
                          <HexColorPicker
                            color={
                              gradientColorTarget === "left"
                                ? activeGradient.leftColor
                                : activeGradient.rightColor
                            }
                            onChange={(color) =>
                              updateActiveGradientLayer(
                                gradientColorTarget === "left"
                                  ? { leftColor: color }
                                  : { rightColor: color },
                              )
                            }
                            style={{ width: "100%", height: 140 }}
                          />
                        )}
                      </div>
                    )}
                    {activeText && (
                      <div
                        className="grid gap-1 px-2 py-2"
                        onPointerDownCapture={(e) => {
                          // Touching a slider/button must blur the
                          // text input for good (keim 2026-12-21):
                          // Android range drags do not blur it, so
                          // the software keyboard kept returning
                          // after the slider drop. Refocus is by
                          // explicit tap on the textarea only.
                          if ((e.target as HTMLElement).closest("textarea")) return;
                          const a = document.activeElement;
                          if (a instanceof HTMLTextAreaElement) a.blur();
                        }}
                      >
                        <textarea
                          aria-label="テキストレイヤーの文字列"
                          value={activeText.params.text}
                          rows={2}
                          onChange={(e) =>
                            updateActiveTextLayer({
                              params: { ...activeText.params, text: e.target.value },
                            })
                          }
                          className="w-full border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-sm text-[var(--text)]"
                        />
                        <div className="grid items-center gap-1" style={{ gridTemplateColumns: "5.5rem 1fr" }}>
                          <span className="text-xs font-semibold">文字 {activeText.params.fontSize}px</span>
                          <input
                            type="range" min={12} max={96} step={1}
                            aria-label="テキストの文字サイズ"
                            value={activeText.params.fontSize}
                            onChange={(e) =>
                              updateActiveTextLayer({
                                params: { ...activeText.params, fontSize: Number(e.target.value) },
                              })
                            }
                            className="w-full"
                            style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }}
                          />
                        </div>
                        <div className="flex items-center gap-1">
                          {/* Writing-mode toggle (keim 2026-12-25):
                              one button flips vertical/horizontal
                              for both balloon and text layers. */}
                          <button
                            type="button"
                            aria-label="縦書き横書き切替"
                            aria-pressed={activeText.params.writingMode === "vertical-rl"}
                            onClick={() =>
                              updateActiveTextLayer({
                                params: {
                                  ...activeText.params,
                                  writingMode:
                                    activeText.params.writingMode === "vertical-rl"
                                      ? "horizontal-tb"
                                      : "vertical-rl",
                                },
                              })
                            }
                            className="flex-1 border border-[var(--border)] px-1 text-xs font-semibold"
                            style={{ minHeight: "2.25rem" }}
                          >
                            {activeText.params.writingMode === "vertical-rl" ? "縦書き" : "横書き"}
                          </button>
                          {activeText.variant !== "text" && (
                            <select
                              aria-label="バルーン形状"
                              value={activeText.balloon?.shape ?? "none"}
                              onChange={(e) => {
                                const v = e.target.value;
                                updateActiveTextLayer({
                                  balloon:
                                    v === "none"
                                      ? null
                                      : {
                                          shape: v as "normal" | "cloud" | "jagged" | "rect",
                                          tail: activeText.balloon?.tail ?? null,
                                          fill: activeText.balloon?.fill ?? "#ffffff",
                                        },
                                });
                              }}
                              className="flex-1 border border-[var(--border)] bg-[var(--surface)] px-1 text-xs text-[var(--text)]"
                              style={{ height: "2.25rem" }}
                            >
                              <option value="normal">バルーン通常</option>
                              <option value="cloud">バルーン雲</option>
                              <option value="jagged">バルーンギザ</option>
                              <option value="rect">バルーン四角</option>
                              <option value="none">バルーンなし</option>
                            </select>
                          )}
                        </div>
                        {activeText.variant === "text" && (
                          <>
                            {/* Plain text layer: no background;
                                glyph border + text color
                                (keim 2026-12-25). */}
                            <div className="grid items-center gap-1" style={{ gridTemplateColumns: "5.5rem 1fr" }}>
                              <span className="text-xs font-semibold">境界線 {activeText.stroke?.width ?? 0}px</span>
                              <input
                                type="range" min={0} max={24} step={1}
                                aria-label="テキストの境界線の太さ"
                                value={activeText.stroke?.width ?? 0}
                                onChange={(e) =>
                                  updateActiveTextLayer({
                                    stroke: {
                                      color: activeText.stroke?.color ?? "#ffffff",
                                      width: Number(e.target.value),
                                    },
                                  })
                                }
                                className="w-full"
                                style={{ height: "1.25rem", minHeight: "1.25rem", padding: 0, margin: 0 }}
                              />
                            </div>
                            <div className="flex items-center gap-1">
                              <button
                                type="button"
                                aria-label="テキスト色"
                                aria-expanded={textColorTarget === "text"}
                                onClick={() => setTextColorTarget((v) => (v === "text" ? null : "text"))}
                                className="flex flex-1 items-center justify-center gap-1 border border-[var(--border)] px-1 text-xs font-semibold"
                                style={{ minHeight: "2.25rem" }}
                              >
                                テキスト色
                                <span aria-hidden="true" className="block h-5 w-8 border border-[var(--border)]" style={{ backgroundColor: activeText.params.color }} />
                              </button>
                              <button
                                type="button"
                                aria-label="境界線色"
                                aria-expanded={textColorTarget === "stroke"}
                                onClick={() => setTextColorTarget((v) => (v === "stroke" ? null : "stroke"))}
                                className="flex flex-1 items-center justify-center gap-1 border border-[var(--border)] px-1 text-xs font-semibold"
                                style={{ minHeight: "2.25rem" }}
                              >
                                境界線色
                                <span aria-hidden="true" className="block h-5 w-8 border border-[var(--border)]" style={{ backgroundColor: activeText.stroke?.color ?? "#ffffff" }} />
                              </button>
                            </div>
                            {textColorTarget && (
                              <HexColorPicker
                                color={textColorTarget === "text" ? activeText.params.color : (activeText.stroke?.color ?? "#ffffff")}
                                onChange={(color) =>
                                  textColorTarget === "text"
                                    ? updateActiveTextLayer({ params: { ...activeText.params, color } })
                                    : updateActiveTextLayer({ stroke: { color, width: activeText.stroke?.width ?? 6 } })
                                }
                                style={{ width: "100%", height: 140 }}
                              />
                            )}
                          </>
                        )}
                      </div>
                    )}
                  </div>
                )}
                {/* New-layer buttons: 5 rows x 1 column, full
                    client width (keim 2026-12-25). */}
                {newLayerPopupOpen && (
                  <div
                    className="absolute z-30 border border-[var(--border)] bg-[var(--surface)]"
                    role="group"
                    aria-label="新規レイヤーの種類"
                    style={{ bottom: "7.75rem", left: 0, width: "100vw", maxWidth: "100%" }}
                  >
                    <div className="grid grid-cols-1">
                      <button
                        type="button"
                        aria-label="ノーマルレイヤーを追加"
                        disabled={drawLayers.length >= DRAW_LAYER_MAX}
                        onClick={() => {
                          addDrawLayer();
                          setNewLayerPopupOpen(false);
                        }}
                        className="flex items-center justify-center px-1 py-0 text-xs font-semibold disabled:opacity-50"
                        style={{
                          minHeight: "3.25rem"
                        }}
                      >
                        ノーマル
                      </button>
                      <button
                        type="button"
                        aria-label="吹き出しレイヤーを追加"
                        disabled={drawLayers.length >= DRAW_LAYER_MAX}
                        onClick={() => {
                          addTextDrawLayer("balloon");
                          setNewLayerPopupOpen(false);
                        }}
                        className="flex items-center justify-center px-1 py-0 text-xs font-semibold disabled:opacity-50"
                        style={{
                          minHeight: "3.25rem"
                        }}
                      >
                        吹き出し
                      </button>
                      <button
                        type="button"
                        aria-label="テキストレイヤーを追加"
                        disabled={drawLayers.length >= DRAW_LAYER_MAX}
                        onClick={() => {
                          addTextDrawLayer("text");
                          setNewLayerPopupOpen(false);
                        }}
                        className="flex items-center justify-center px-1 py-0 text-xs font-semibold disabled:opacity-50"
                        style={{
                          minHeight: "3.25rem"
                        }}
                      >
                        テキスト
                      </button>
                      <button
                        type="button"
                        aria-label="効果線レイヤーを追加"
                        disabled={drawLayers.length >= DRAW_LAYER_MAX}
                        onClick={() => {
                          addEffectDrawLayer();
                          setNewLayerPopupOpen(false);
                        }}
                        className="flex items-center justify-center px-1 py-0 text-xs font-semibold disabled:opacity-50"
                        style={{
                          minHeight: "3.25rem"
                        }}
                      >
                        効果線
                      </button>
                      <button
                        type="button"
                        aria-label="グラデーションレイヤーを追加"
                        disabled={drawLayers.length >= DRAW_LAYER_MAX}
                        onClick={() => {
                          addGradientDrawLayer();
                          setNewLayerPopupOpen(false);
                        }}
                        className="flex items-center justify-center px-1 py-0 text-xs font-semibold disabled:opacity-50"
                        style={{
                          minHeight: "3.25rem"
                        }}
                      >
                        グラデーション
                      </button>
                    </div>
                  </div>
                )}
                <div
                  className="absolute z-20 grid border-y border-r border-[var(--border)] bg-[var(--surface)]"
                  role="group"
                  aria-label="設定パネル"
                  style={{
                    bottom: "7.75rem",
                    left: 0,
                    width: "calc(100% * 5 / 6)",
                    gridTemplateColumns: "repeat(5, minmax(0, 1fr))",
                  }}
                >
                  <button
                    type="button"
                    aria-label="レイヤーの可視切替"
                    aria-pressed={activeVisible}
                    onClick={() => toggleDrawLayerVisible(activeDrawLayerId)}
                    className="flex flex-col items-center justify-center gap-0.5 px-1 py-0"
                    style={{ minHeight: "3.25rem" }}
                  >
                    <span className="text-xs font-semibold leading-none">
                      {activeVisible ? "表示" : "非表示"}
                    </span>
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
                  </button>
                  <button
                    type="button"
                    aria-label="レイヤーの合成"
                    aria-expanded={blendPopupOpen}
                    onClick={() => {
                      setOutlinePopupOpen(false);
                      setAlphaPopupOpen(false);
                      setNewLayerPopupOpen(false);
                      setBlendPopupOpen((v) => !v);
                    }}
                    className="flex flex-col items-center justify-center gap-0.5 px-1 py-0"
                    style={{ minHeight: "3.25rem" }}
                  >
                    <span className="text-xs font-semibold leading-none">
                      合成
                    </span>
                    <span
                      className="whitespace-nowrap font-semibold leading-tight"
                      style={{ fontSize: "0.65rem" }}
                    >
                      {DRAW_BLEND_MODES.find((m: any) => m.value === activeBlend)?.label ?? "通常"}
                    </span>
                  </button>
                  <button
                    type="button"
                    aria-label="レイヤーの輪郭線"
                    aria-expanded={outlinePopupOpen}
                    disabled={!!activeEffect || !!activeGradient}
                    onClick={() => {
                      setBlendPopupOpen(false);
                      setAlphaPopupOpen(false);
                      setNewLayerPopupOpen(false);
                      setOutlinePopupOpen((v) => !v);
                    }}
                    className="flex flex-col items-center justify-center gap-0.5 px-1 py-0"
                    style={{ minHeight: "3.25rem" }}
                  >
                    <span className="text-xs font-semibold leading-none">
                      輪郭
                    </span>
                    <span
                      className="whitespace-nowrap font-semibold leading-tight"
                      style={{ fontSize: "0.65rem" }}
                    >
                      {activeOutline.enabled
                        ? `${activeOutline.width}px`
                        : "OFF"}
                    </span>
                  </button>
                  <button
                    type="button"
                    aria-label="レイヤーのアルファ"
                    aria-expanded={alphaPopupOpen}
                    onClick={() => {
                      setBlendPopupOpen(false);
                      setOutlinePopupOpen(false);
                      setNewLayerPopupOpen(false);
                      setAlphaPopupOpen((v) => !v);
                    }}
                    className="flex flex-col items-center justify-center gap-0.5 px-1 py-0"
                    style={{ minHeight: "3.25rem" }}
                  >
                    <span className="text-xs font-semibold leading-none">
                      アルファ
                    </span>
                    <span
                      className="whitespace-nowrap font-semibold leading-tight"
                      style={{ fontSize: "0.65rem" }}
                    >
                      {activeAlpha}%
                    </span>
                  </button>
                  {/* 設定 cell toggles the parameter
                      panel (keim 2026-12-25). */}
                  <button
                    type="button"
                    aria-label="レイヤーの設定"
                    aria-pressed={layerParamOpen}
                    onClick={() => setLayerParamOpen((v) => !v)}
                    className="flex flex-col items-center justify-center gap-0.5 px-1 py-0"
                    style={{ minHeight: "3.25rem", backgroundColor: layerParamOpen ? "var(--surface-alt)" : undefined }}
                  >
                    <span className="text-xs font-semibold leading-none">
                      設定
                    </span>
                    <span
                      className="whitespace-nowrap font-semibold leading-tight"
                      style={{ fontSize: "0.65rem" }}
                    >
                      {activeText ? (activeText.variant === "text" ? "テキスト" : "吹き出し") : activeEffect ? "効果線" : activeGradient ? "グラデーション" : "ノーマル"}
                    </span>
                  </button>
                </div>
                {layerOpen && !mangaEdit?.frameLocked && (
                  <button
                    type="button"
                    aria-label="コマ枠マスクを全体に戻す"
                    onClick={() => {
                      setPanelMask(null);
                      ensurePanelCapacity(null, false);
                    }}
                    className="absolute left-2 z-[19] flex items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface)] px-3 text-xs font-semibold text-[var(--text)]"
                    style={{
                      bottom: "11.5rem",
                      minHeight: "2.25rem",
                    }}
                  >
                    枠を全体に
                  </button>
                )}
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
                        ? ` ${panelLogicalSize(panelMask, drawNatural, panelOrigin).w}x${panelLogicalSize(panelMask, drawNatural, panelOrigin).h}（確保${panelCapacity.w}x${panelCapacity.h}）`
                        : ""}
                    </span>
                  </div>
                  <div
                    className="grid"
                    style={{ gridTemplateColumns: "repeat(6, minmax(0, 1fr))" }}
                  >
                    <button
                      type="button"
                      aria-label="レイヤーを追加"
                      aria-expanded={newLayerPopupOpen}
                      disabled={drawLayers.length >= DRAW_LAYER_MAX}
                      onClick={() => {
                        setBlendPopupOpen(false);
                        setOutlinePopupOpen(false);
                        setAlphaPopupOpen(false);
                        setNewLayerPopupOpen((v) => !v);
                      }}
                      className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 text-[10px] font-semibold whitespace-nowrap disabled:opacity-50"
                      style={{ minHeight: "3.25rem" }}
                    >
                      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true">
                        <path d="M12 5v14" />
                        <path d="M5 12h14" />
                      </svg>
                      新規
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
                      aria-label="レイヤ切抜"
                      disabled={!activePainted || mangaEdit != null}
                      onClick={() => cropCanvasToActiveLayer()}
                      className="flex flex-col items-center justify-center gap-0.5 px-1 py-0 text-[10px] font-semibold whitespace-nowrap disabled:opacity-50"
                      style={{ minHeight: "3.25rem" }}
                    >
                      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M8 3H5a2 2 0 0 0-2 2v3" />
                        <path d="M16 3h3a2 2 0 0 1 2 2v3" />
                        <path d="M16 21h3a2 2 0 0 0 2-2v-3" />
                        <path d="M8 21H5a2 2 0 0 1-2-2v-3" />
                      </svg>
                      <span className="whitespace-nowrap">レイヤ切抜</span>
                    </button>
                    <button
                      type="button"
                      aria-label="レイヤーを下と統合"
                      disabled={(drawLayers.findIndex((l) => l.id === activeDrawLayerId) ?? 0) <= 0}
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
                        !activePainted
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
                      disabled={drawLayers.length <= 1}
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
              {downloadOpen && (
                <div
                  className="absolute inset-x-0 z-10 grid border-t bg-[var(--surface)]"
                  role="group"
                  aria-label="ダウンロードパネル"
                  style={{
                    bottom: "4.25rem",
                    gridTemplateColumns: "3fr 1fr 1fr 1.4fr",
                  }}
                >
                  <input
                    type="text"
                    aria-label="ダウンロード名"
                    value={downloadName}
                    onChange={(e) => setDownloadName(e.target.value)}
                    className="min-w-0 border border-[var(--border)] bg-[var(--surface)] px-2 text-sm rounded-[var(--radius)]"
                    style={{ minHeight: "2.25rem", margin: "0.5rem 0.25rem 0.5rem 0.5rem" }}
                  />
                  <button
                    type="button"
                    aria-label="PNGでダウンロード"
                    onClick={() => downloadProcessImage("png")}
                    className="flex items-center justify-center px-1 py-0 text-xs font-semibold"
                    style={{ minHeight: "3.25rem" }}
                  >
                    PNG
                  </button>
                  <button
                    type="button"
                    aria-label="JPGでダウンロード"
                    onClick={() => downloadProcessImage("jpg")}
                    className="flex items-center justify-center px-1 py-0 text-xs font-semibold"
                    style={{ minHeight: "3.25rem" }}
                  >
                    JPG
                  </button>
                  <button
                    type="button"
                    aria-label="レイヤー構造をアーカイブ"
                    onClick={() => archiveProcessPage()}
                    className="flex items-center justify-center px-1 py-0 text-xs font-semibold"
                    style={{ minHeight: "3.25rem" }}
                  >
                    アーカイブ
                  </button>
                </div>
              )}
              <div
                role="group"
                aria-label="加工メニュー"
                className="absolute left-1/2 z-10 flex -translate-x-1/2 items-center gap-1 rounded-full border border-[var(--border)] bg-[var(--surface)] px-1 shadow-lg"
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
                <button
                  type="button"
                  aria-label="ダウンロード"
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
                    <path d="M12 4v11" />
                    <path d="M7 11l5 5 5-5" />
                    <path d="M4 20h16" />
                  </svg>
                </button>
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
