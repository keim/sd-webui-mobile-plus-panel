// Image-placement candidate grid shared by the manga pane
// (keim 2026-12-22) and the process pane's image layer
// (keim 2026-12-25): generation + upload images, same
// source/order as the Editor side thumbnail column, newest
// first, capped at 200 by App. 5 rows x 4 columns visible,
// scroll beyond 20.
//
// Cell badges (keim 2027-01-02): upload images carry an
// upload icon at the bottom-left, the editing-layer (EDIT)
// candidate a layer icon at the bottom-left. The file route
// is an upload tile of the same size as the image cells,
// placed right after the editing-layer cell (first when
// there is none), icon + 「アップロード」 label. Its file
// input deliberately has NO accept attribute so the phone's
// normal file browser opens.
import type { ServerImageRef } from "./manga/model";

export type ImageCandidate = {
  ref: ServerImageRef;
  imageUrl: string | null;
  thumbUrl: string | null;
  name: string;
  width: number | null;
  height: number | null;
};

function CellBadge(props: { kind: "upload" | "layer" }) {
  return (
    <span
      aria-hidden="true"
      data-cell-badge={props.kind}
      className="absolute bottom-1 left-1 flex items-center justify-center border border-[var(--border)] bg-[var(--surface)] px-1 text-[var(--text)]"
      style={{ minHeight: "1.25rem", minWidth: "1.25rem" }}
    >
      <svg
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        {props.kind === "upload" ? (
          <>
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
            <polyline points="17 8 12 3 7 8" />
            <line x1="12" x2="12" y1="3" y2="15" />
          </>
        ) : (
          <>
            <polygon points="12 2 2 7 12 12 22 7 12 2" />
            <polyline points="2 17 12 22 22 17" />
            <polyline points="2 12 12 17 22 12" />
          </>
        )}
      </svg>
    </span>
  );
}

export function ImageCandidateGrid(props: {
  candidates: ImageCandidate[];
  ariaLabel: string;
  pickLabelPrefix: string;
  disabled?: boolean;
  onPick: (candidate: ImageCandidate) => void;
  onFile: (file: File) => void;
  // Process-pane editing structure (keim 2026-12-27): the
  // manga pane's image insertion offers the parked process
  // layer stack first, as its composite image with a layer
  // icon at the bottom-left and a thick frame. Absent = no
  // editing structure.
  editThumbUrl?: string | null;
  onPickEdit?: () => void;
}) {
  const hasEdit = !!(props.editThumbUrl && props.onPickEdit);
  return (
    <div
      className="absolute inset-x-0 z-50 border-t bg-[var(--surface)]"
      role="group"
      aria-label={props.ariaLabel}
      style={{ bottom: "4.25rem" }}
    >
      <div
        data-image-candidate-grid="true"
        data-manga-image-grid="true"
        className="grid overflow-y-auto"
        style={{
          gridTemplateColumns: "repeat(4, 1fr)",
          // 5 rows of square cells (cell = 100vw/4).
          maxHeight: "calc(100vw / 4 * 5)",
        }}
      >
        {hasEdit && (
          <button
            type="button"
            aria-label="編集中レイヤーを配置 EDIT"
            data-edit-candidate="true"
            disabled={props.disabled}
            onClick={props.onPickEdit}
            className="relative block aspect-square w-full overflow-hidden p-0 disabled:opacity-40"
            style={{
              minHeight: 0,
              boxShadow: "inset 0 0 0 4px var(--accent)",
            }}
          >
            <img
              src={props.editThumbUrl ?? undefined}
              alt=""
              className="block h-full w-full object-cover"
            />
            <CellBadge kind="layer" />
          </button>
        )}
        <label
          data-upload-tile="true"
          aria-label="アップロード"
          className={`relative flex aspect-square w-full flex-col items-center justify-center gap-1 overflow-hidden bg-[var(--surface-alt)] text-xs font-semibold text-[var(--text)] ${
            props.disabled ? "opacity-40" : ""
          }`}
          style={{ minHeight: 0 }}
        >
          <svg
            width="28"
            height="28"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
            <polyline points="17 8 12 3 7 8" />
            <line x1="12" x2="12" y1="3" y2="15" />
          </svg>
          アップロード
          <input
            type="file"
            aria-label="画像ファイル選択"
            className="hidden"
            disabled={props.disabled}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) props.onFile(f);
              e.target.value = "";
            }}
          />
        </label>
        {props.candidates.map((candidate) => (
          <button
            key={`${candidate.ref.kind}-${candidate.ref.id}`}
            type="button"
            aria-label={`${props.pickLabelPrefix} ${candidate.name}`}
            disabled={props.disabled}
            onClick={() => props.onPick(candidate)}
            className="relative block aspect-square w-full overflow-hidden p-0 disabled:opacity-40"
            style={{ minHeight: 0 }}
          >
            <img
              src={(candidate.thumbUrl ?? candidate.imageUrl) ?? undefined}
              loading="lazy"
              alt=""
              className="block h-full w-full object-cover"
            />
            {candidate.ref.kind === "upload" && <CellBadge kind="upload" />}
          </button>
        ))}
        {props.candidates.length === 0 && !hasEdit && (
          <div
            className="col-span-3 flex items-center justify-center px-2 text-xs text-[var(--dim)]"
            style={{ minHeight: "3.25rem" }}
          >
            配置できる画像がありません
          </div>
        )}
      </div>
    </div>
  );
}
