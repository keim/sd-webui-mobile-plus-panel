// Process-pane ref registry (phase 3, keim 2026-12-21):
// canvas bitmaps, drag transient state and other imperative
// refs for the 画像加工 pane, moved verbatim out of App.tsx.
// Plain { current } objects (not React refs) so both App.tsx
// logic and ProcessPane.tsx share the same instances; they
// are never subscribed or rendered from.
import { PANEL_CAPACITY_UNIT } from "../geometry";
import type {
  AffineMatrix,
  CropDragState,
  DrawBBox,
  DrawLayerData,
  DrawStoredImage,
  StampPlacement,
} from "../geometry";
import type { DrawPenType } from "../stamp";

export const panelCompositeRef: { current: HTMLCanvasElement | null } = {
  current: null,
};
export const panelOriginRef = { current: { x: 0, y: 0 } };
export const panelCapacityRef = { current: {
    w: PANEL_CAPACITY_UNIT,
    h: PANEL_CAPACITY_UNIT,
  } };
export const drawModeSettingsRef: { current: {
    pen: { brush: number };
    eraser: { brush: number };
  } } = {
  current: {
    pen: { brush: 20 },
    eraser: { brush: 20 },
  },
};
export const drawLongPressRef: { current: {
    timer: ReturnType<typeof setTimeout> | null;
    x: number;
    y: number;
    fired: boolean;
  } } = {
  current: { timer: null, x: 0, y: 0, fired: false },
};
export const pickImageRef: { current: { url: string; img: HTMLImageElement } | null } = {
  current: null,
};
export const drawLowerRef: { current: HTMLCanvasElement | null } = {
  current: null,
};
export const drawCurrentRef: { current: HTMLCanvasElement | null } = {
  current: null,
};
export const drawOutlineBelowRef: { current: HTMLCanvasElement | null } = {
  current: null,
};
export const drawOutlineAboveRef: { current: HTMLCanvasElement | null } = {
  current: null,
};
export const drawOutlineCacheRef = { current: new Map<
      number,
      {
        canvas: HTMLCanvasElement;
        x: number;
        y: number;
        sdf: Float32Array | null;
        sdfX: number;
        sdfY: number;
        sdfW: number;
        sdfH: number;
        threshold: number;
        version: number;
      }
    >(), };
export const drawSnapshotRef: { current: HTMLCanvasElement | null } = {
  current: null,
};
export const drawEraserAppliedRef = { current: 0 };
export const drawBBoxRef: { current: DrawBBox | null } = {
  current: null,
};
export const drawLayerOrderRef: { current: number[] } = {
  current: [1],
};
export const drawActiveLayerRef = { current: 1 };
export const drawLayerDataRef: { current: Map<number, DrawLayerData> } = {
  current: new Map([
      [1, { stored: null, cutout: null, bbox: null, painted: false, visible: true, blend: "source-over", alpha: 100, outline: null, contentVersion: 0 }],
    ]),
};
export const drawThumbsRef: { current: Map<number, string | null> } = {
  current: new Map([[1, null]]),
};
export const drawLayerSeqRef = { current: 2 };
export const drawPreviewRef: { current: HTMLCanvasElement | null } = {
  current: null,
};
export const cropOverlayRef: { current: HTMLCanvasElement | null } = {
  current: null,
};
export const drawBBoxOverlayRef: { current: HTMLCanvasElement | null } = {
  current: null,
};
export const drawClipboardRef: { current: {
    stored: DrawStoredImage;
    sourceIdentity: string;
  } | null } = {
  current: null,
};
export const processModifiedRef = { current: false };
export const drawPointsRef: { current: { x: number; y: number }[] } = {
  current: [],
};
export const cropPointsRef: { current: { x: number; y: number }[] } = {
  current: [],
};
export const cropClosedRef = { current: false };
export const cropMaskRef: { current: DrawStoredImage | null } = {
  current: null,
};
export const cropPointersRef: { current: Set<number> } = {
  current: new Set(),
};
export const cropTapRef: { current: {
    pointerId: number;
    point: { x: number; y: number; scale: number };
  } | null } = {
  current: null,
};
export const cropDragRef: { current: CropDragState | null } = {
  current: null,
};
// Balloon lettering drag (keim 2026-12-28; inside-frame
// drag since the テキスト tool deletion 2026-12-30):
// moves the lettering center-difference offset.
export const balloonTextDragRef: { current: {
    pointerId: number;
    start: { x: number; y: number };
    // Lobe whose lettering moves (keim 2026-12-28): -1 =
    // primary, otherwise extraBalloons index. The drag
    // only arms from inside that lobe.
    lobeIndex: number;
    offsetX0: number;
    offsetY0: number;
    // Extra canvas-y delta shifting the drag point to
    // 20 display px below the text bbox (keim 2026-12-30).
    shiftY: number;
    active: boolean;
  } | null } = {
  current: null,
};
// Balloon draw フキダシ tool press outside every lobe
// (keim 2026-12-28): generation is drag-only (a tap adds
// nothing); the drag defines the new rect live. extra0
// restores on cancel / pinch.
export const balloonAddDragRef: { current: {
    pointerId: number;
    startCanvas: { x: number; y: number };
    startSpec: { x: number; y: number };
    extra0: import("../geometry").BalloonItem[] | undefined;
    active: boolean;
  } | null } = {
  current: null,
};
// Balloon draw しっぽ tool drag (keim 2026-12-28): start
// in spec coordinates (inside a lobe), lobe index -1 =
// primary balloon, otherwise extraBalloons index. The
// pre-drag balloon / extras snapshot restores on cancel.
export const balloonTailDragRef: { current: {
    pointerId: number;
    startCanvas: { x: number; y: number };
    startSpec: { x: number; y: number };
    lobeIndex: number;
    balloon0: import("../geometry").BalloonSpec | null;
    extra0: import("../geometry").BalloonItem[] | undefined;
    active: boolean;
    // Tail-tip drag point grab (keim 2026-12-28): pressing
    // the square at the tail tip moves only the apex
    // (base midpoint / base length stay); apex0 is the
    // apex at press time.
    apexOnly?: boolean;
    apex0?: { x: number; y: number };
  } | null } = {
  current: null,
};
// Balloon / text selection press (keim 2026-12-30):
// whether the item under this press was already the
// selected one before the press. A tap selects; a tap
// on the already-selected item opens its text edit.
export const textPressWasSelectedRef: { current: {
    pointerId: number;
    wasSelected: boolean;
  } | null } = {
  current: null,
};
// Text long-press eyedropper (keim 2026-12-31): a
// 500ms press on a balloon / text lettering copies
// its 文字色 + 境界色 to the layer that was current
// before the press (the press itself selects the
// source, so the target is captured first). While
// active, dragging over another lettering re-samples
// it, like the normal eyedropper drag.
export const textEyedropperRef: { current: {
    pointerId: number;
    timer: ReturnType<typeof setTimeout> | null;
    active: boolean;
    startClientX: number;
    startClientY: number;
    targetLayerId: number;
    sourceLayerId: number;
    color: string;
    outlineColor: string;
  } | null } = {
  current: null,
};
// Balloon draw フキダシ tool lobe drag (keim 2026-12-28):
// the green zone below the bottom edge moves that lobe
// alone (keim 2026-12-30); a bbox-vertex grab resizes it
// (opposite vertex fixed, no rotation). spec0 restores
// on cancel / pinch.
export const balloonLobeDragRef: { current: {
    pointerId: number;
    startCanvas: { x: number; y: number };
    startSpec: { x: number; y: number };
    lobeIndex: number;
    mode: "move" | "resize";
    // Bbox vertex for resize: 0 NW, 1 NE, 2 SE, 3 SW.
    corner: number;
    spec0: import("../geometry").DrawTextSpec;
    active: boolean;
  } | null } = {
  current: null,
};
// Plain-text drag (keim 2026-12-30, one placement):
// inside the text block moves it by its xy anchor; a
// tap opens its edit. Handles scale / rotate through
// the layer drag instead.
export const textItemDragRef: { current: {
    pointerId: number;
    startCanvas: { x: number; y: number };
    startSpec: { x: number; y: number };
    itemIndex: number;
    mode: "move";
    x0: number;
    y0: number;
    active: boolean;
  } | null } = {
  current: null,
};
export const cropPointDragRef: { current: {
    pointerId: number;
    index: number;
    start: { x: number; y: number };
    // The grabbed point's position at press time: the drag
    // keeps the press-to-point offset, so the point does not
    // snap to the finger when the drag arms.
    grab: { x: number; y: number };
    active: boolean;
  } | null } = {
  current: null,
};
export const cropRectDragRef: { current: {
    pointerId: number;
    start: { x: number; y: number };
    snapshotPoints: { x: number; y: number }[];
    snapshotClosed: boolean;
    snapshotMask: DrawStoredImage | null;
    active: boolean;
  } | null } = {
  current: null,
};
export const cropMoveDragRef: { current: {
    pointerId: number;
    start: { x: number; y: number };
    snapshotPoints: { x: number; y: number }[];
    active: boolean;
  } | null } = {
  current: null,
};
export const drawSourceInitPendingRef = { current: false };
export const drawStrokeStyleRef: { current: {
    color: string;
    spec: DrawPenType;
    brush: number;
    scale: number;
    seed: number;
  } | null } = {
  current: null,
};
export const drawDrawingRef = { current: false };
export const drawLastPointRef: { current: { x: number; y: number } | null } = {
  current: null,
};
export const dofFocalRef: { current: { x: number; y: number; depth: number } | null } = {
  current: null,
};
export const dofDepthRef: { current: HTMLCanvasElement | null } = {
  current: null,
};
export const dofSourceRef: { current: HTMLCanvasElement | null } = {
  current: null,
};
export const dofOverlayRef: { current: HTMLCanvasElement | null } = {
  current: null,
};
export const dofPreviewResultRef: { current: HTMLCanvasElement | null } = {
  current: null,
};
export const dofPreviewCanvasRef: { current: HTMLCanvasElement | null } = {
  current: null,
};
export const dofDragRef: { current: { pointerId: number } | null } = {
  current: null,
};
export const filterSourceRef: { current: HTMLCanvasElement | null } = {
  current: null,
};
export const filterPreviewResultRef: { current: HTMLCanvasElement | null } = {
  current: null,
};
export const filterPreviewCanvasRef: { current: HTMLCanvasElement | null } = {
  current: null,
};
export const processBoxRef: { current: HTMLDivElement | null } = {
  current: null,
};
export const filterFitPrevKeyRef = { current: "" };
export const aiFitPrevRef = { current: false };
export const drawSourceRef: { current: string | null } = {
  current: null,
};
// The current-layer canvas element the active layer was last
// loaded onto (keim 2026-12-24): identity, not the tab, gates
// the reload — on a first process visit the canvas stack
// mounts only after the area is measured, one render after
// the mount effect first ran with no canvas at all.
export const processLoadedCanvasRef: {
  current: HTMLCanvasElement | null;
} = { current: null };
export const drawReloadPendingRef = { current: false };
export const layerDragRef: { current: {
    id: number;
    pointerId: number;
    surface: "panel" | "rail";
    startY: number;
    armed: boolean;
    el: HTMLElement;
    timer: number | undefined;
  } | null } = {
  current: null,
};
export const layerDragSwallowRef = { current: false };
export const processTapRef: { current: {
    pointerId: number;
    x: number;
    y: number;
  } | null } = {
  current: null,
};
export const processTapDoneRef: { current: {
    x: number;
    y: number;
    at: number;
  } | null } = {
  current: null,
};
export const processTapTimerRef: { current: ReturnType<typeof setTimeout> | null } = {
  current: null,
};
export const sizeFitPrevRef = { current: false };
export const cropNoticeTimerRef: { current: number | undefined } = {
  current: undefined,
};
export const inpaintResultRef: { current: HTMLCanvasElement | null } = {
  current: null,
};
export const inpaintRunRef: { current: {
    rect: { x: number; y: number; w: number; h: number };
    invert: boolean;
    blur: number;
    // Outpaint: the result is the expanded canvas; confirm
    // grows the working size by (dx, dy) shift.
    outpaint?: { dx: number; dy: number; w: number; h: number; expanded?: boolean };
  } | null } = {
  current: null,
};
export const eraserPreviewRef = { current: false };
// Bbox rect each AI payload was cropped from (keim
// 2026-12-26): results are placed back at this rect in
// capacity-canvas coordinates.
export type AiSendRect = { x: number; y: number; w: number; h: number };
export const autoSelectRectRef: { current: AiSendRect | null } = { current: null };
export const faceDetectRectRef: { current: AiSendRect | null } = { current: null };
export const eraserRectRef: { current: AiSendRect | null } = { current: null };
export const dofRectRef: { current: AiSendRect | null } = { current: null };
export const eyedropperRef: { current: {
    active: boolean;
    flat: HTMLCanvasElement | null;
    color: string;
  } } = {
  current: { active: false, flat: null, color: "#000000" },
};
export const drawUpperRefs = { current: new Map<number, HTMLCanvasElement>(), };
export const drawUpperOutlineRefs = { current: new Map<number, HTMLCanvasElement>(), };

export const gradientOverlayRef: { current: HTMLCanvasElement | null } = {
  current: null,
};
export const gradientDragRef: { current: {
    pointerId: number;
    which: "black" | "white";
    // Press-to-point offset kept during the drag, so the
    // point does not snap to the finger on grab.
    grabDx: number;
    grabDy: number;
  } | null } = {
  current: null,
};

// Stamp layer (keim 2026-12-28): the individually selected
// paste (layer tool tap on a stamp) whose frame handles
// scale / rotate / move that one placement matrix, and the
// in-progress paste drag (draw tool) spacing state.
export const stampSelectedPlacementRef: {
  current: { layerId: number; index: number } | null;
} = { current: null };
export const stampPasteRef: {
  current: {
    pointerId: number;
    lastX: number;
    lastY: number;
    erase: boolean;
    // Snapshot from before this drag's first paste / erase,
    // so a pinch starting mid-drag rolls the whole drag
    // back (keim 2027-01-02), like the eraser stroke
    // snapshot.
    layerId: number;
    placements: StampPlacement[];
    rect: DrawBBox;
    affine: AffineMatrix | null;
    bbox: DrawBBox | null;
    painted: boolean;
    selected: { layerId: number; index: number } | null;
  } | null;
} = { current: null };

// Guideline point drag (keim 2026-12-31): dragging in
// the preview with the guideline tool moves the one
// guideline point.
export const guidelineDragRef: { current: {
    pointerId: number;
  } | null } = {
  current: null,
};
