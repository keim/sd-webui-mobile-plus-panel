// Image-placement candidate grid shared by the manga pane
// (keim 2026-12-22) and the process pane's image layer
// (keim 2026-12-25): generation + upload images, same
// source/order as the Editor side thumbnail column, newest
// first, capped at 200 by App. 5 rows x 4 columns visible,
// scroll beyond 20. The file route stays as a slim row
// above the grid.
import type { ServerImageRef } from "./manga/model";

export type ImageCandidate = {
  ref: ServerImageRef;
  imageUrl: string | null;
  thumbUrl: string | null;
  name: string;
  width: number | null;
  height: number | null;
};

export function ImageCandidateGrid(props: {
  candidates: ImageCandidate[];
  ariaLabel: string;
  pickLabelPrefix: string;
  disabled?: boolean;
  onPick: (candidate: ImageCandidate) => void;
  onFile: (file: File) => void;
  // Process-pane editing structure (keim 2026-12-27): the
  // manga pane's image insertion offers the parked process
  // layer stack first, as its composite image with an EDIT
  // label and a thick frame. Absent = no editing structure.
  editThumbUrl?: string | null;
  onPickEdit?: () => void;
}) {
  return (
    <div
      className="absolute inset-x-0 z-50 border-t bg-[var(--surface)]"
      role="group"
      aria-label={props.ariaLabel}
      style={{ bottom: "4.25rem" }}
    >
      <label
        className="flex items-center justify-center px-1 py-0 text-xs font-semibold"
        style={{ minHeight: "2.5rem" }}
      >
        ファイルから配置
        <input
          type="file"
          accept="image/*"
          aria-label="画像ファイル選択"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) props.onFile(f);
          }}
        />
      </label>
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
        {props.editThumbUrl && props.onPickEdit && (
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
              src={props.editThumbUrl}
              alt=""
              className="block h-full w-full object-cover"
            />
            <span
              aria-hidden="true"
              className="absolute bottom-1 right-1 flex items-center justify-center border border-[var(--border)] bg-[var(--surface)] px-1 text-[10px] font-semibold leading-tight text-[var(--text)]"
              style={{ minHeight: "1rem" }}
            >
              EDIT
            </span>
          </button>
        )}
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
            {candidate.ref.kind === "upload" && (
              <span
                aria-hidden="true"
                className="absolute bottom-1 left-1 flex items-center justify-center border border-[var(--border)] bg-[var(--surface)] px-1 text-[10px] font-semibold leading-tight text-[var(--text)]"
                style={{ minHeight: "1rem" }}
              >
                UP
              </span>
            )}
          </button>
        ))}
        {props.candidates.length === 0 && !props.editThumbUrl && (
          <div
            className="col-span-4 flex items-center justify-center px-2 text-xs text-[var(--dim)]"
            style={{ minHeight: "3.25rem" }}
          >
            配置できる画像がありません
          </div>
        )}
      </div>
    </div>
  );
}
