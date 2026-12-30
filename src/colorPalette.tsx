// Registered color palette (keim 2026-12-31): one shared
// set of 8 round slots shown above every color selector.
// Long-press a slot to register the currently selected
// color into it; tap a filled slot to set the selector to
// that color. The set is stored on the server
// (getColorPalette / saveColorPalette) and cached at module
// level so every popup shows the same palette without
// refetching.
import { useEffect, useRef, useState } from "react";
import { api } from "./api";

export const COLOR_PALETTE_SLOTS = 8;

type PaletteColor = string | null;

let paletteCache: PaletteColor[] | null = null;
let paletteLoading: Promise<void> | null = null;
const paletteListeners = new Set<(colors: PaletteColor[]) => void>();

function normalizePalette(raw: unknown): PaletteColor[] {
  const list = Array.isArray(raw) ? raw : [];
  return Array.from({ length: COLOR_PALETTE_SLOTS }, (_, i) => {
    const entry = list[i];
    return typeof entry === "string" && /^#[0-9a-fA-F]{6}$/.test(entry)
      ? entry.toLowerCase()
      : null;
  });
}

function publishPalette(colors: PaletteColor[]) {
  paletteCache = colors;
  for (const listener of paletteListeners) listener(colors);
}

function loadPalette() {
  if (paletteCache || paletteLoading) return;
  paletteLoading = api
    .getColorPalette({})
    .then((res) => publishPalette(normalizePalette(res.colors)))
    .catch(() => {
      // Server unreachable: show empty slots; registering
      // still tries to save.
      publishPalette(normalizePalette(null));
    })
    .finally(() => {
      paletteLoading = null;
    });
}

export function ColorPaletteRow({
  current,
  onPick,
  disabled = false,
}: {
  // The color currently selected in the selector below.
  current: string;
  onPick: (color: string) => void;
  // Picking disabled (e.g. locked layer); registering the
  // current color stays available.
  disabled?: boolean;
}) {
  const [colors, setColors] = useState<PaletteColor[]>(
    () => paletteCache ?? normalizePalette(null),
  );
  const pressRef = useRef<{
    index: number;
    timer: ReturnType<typeof setTimeout>;
    x: number;
    y: number;
    fired: boolean;
  } | null>(null);

  useEffect(() => {
    const listener = (next: PaletteColor[]) => setColors(next);
    paletteListeners.add(listener);
    if (paletteCache) setColors(paletteCache);
    loadPalette();
    return () => {
      paletteListeners.delete(listener);
    };
  }, []);

  const register = (index: number) => {
    const color = /^#[0-9a-fA-F]{6}$/.test(current)
      ? current.toLowerCase()
      : null;
    if (!color) return;
    const next = [...colors];
    next[index] = color;
    publishPalette(next);
    void api.saveColorPalette({ colors: next }).catch(() => {
      // Keep the local set; the next register retries the
      // save with the full palette.
    });
  };

  const clearPress = () => {
    if (pressRef.current) clearTimeout(pressRef.current.timer);
  };

  return (
    <div
      className="mb-1 grid grid-cols-8 gap-1"
      role="group"
      aria-label="登録色パレット"
      data-color-palette="true"
    >
      {colors.map((color, index) => (
        <button
          key={index}
          type="button"
          aria-label={`登録色${index + 1}${color ? ` ${color}` : " 空"}`}
          data-palette-slot={index}
          data-palette-color={color ?? ""}
          className="flex items-center justify-center px-0 py-0"
          style={{ minHeight: "2.25rem", touchAction: "none" }}
          onPointerDown={(e) => {
            clearPress();
            const press = {
              index,
              x: e.clientX,
              y: e.clientY,
              fired: false,
              timer: setTimeout(() => {
                press.fired = true;
                register(index);
              }, 500),
            };
            pressRef.current = press;
          }}
          onPointerMove={(e) => {
            const press = pressRef.current;
            if (
              press &&
              press.index === index &&
              Math.hypot(e.clientX - press.x, e.clientY - press.y) > 10
            ) {
              clearPress();
            }
          }}
          onPointerUp={() => clearPress()}
          onPointerCancel={() => clearPress()}
          onContextMenu={(e) => e.preventDefault()}
          onClick={() => {
            // A long-press register must not also pick.
            if (pressRef.current?.index === index && pressRef.current.fired) {
              pressRef.current = null;
              return;
            }
            pressRef.current = null;
            if (!disabled && color) onPick(color);
          }}
        >
          <span
            aria-hidden="true"
            className="block rounded-full border"
            style={{
              width: "1.75rem",
              height: "1.75rem",
              borderColor: "var(--border)",
              borderStyle: color ? "solid" : "dashed",
              backgroundColor: color ?? "var(--surface-alt)",
              outline:
                color && color === current.toLowerCase()
                  ? "2px solid var(--accent)"
                  : undefined,
              outlineOffset: 1,
            }}
          />
        </button>
      ))}
    </div>
  );
}
