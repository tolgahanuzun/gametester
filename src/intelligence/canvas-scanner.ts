import { PNG } from "pngjs";
import type { Observation } from "../contracts/observation.js";
import type { GameMap } from "./map/schema.js";
import { pieceShape } from "./map/index.js";

type LevelDescriptor = GameMap["levels"][number];

const DEFAULT_PALETTE_HUES: Record<string, number> = {
  red: 350,
  orange: 29,
  yellow: 48,
  green: 147,
  blue: 216,
  purple: 267,
  cyan: 187,
};

function classifyHue(r: number, g: number, b: number, palette = DEFAULT_PALETTE_HUES): string | null {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  if (max < 100 || d < 37 || d / max < 0.39) return null;
  let angle =
    d === 0 ? 0 : max === r ? 60 * (((g - b) / d) % 6) : max === g ? 60 * ((b - r) / d + 2) : 60 * ((r - g) / d + 4);
  if (angle < 0) angle += 360;
  let best: string | null = null;
  let bestDelta = Infinity;
  for (const [name, hue] of Object.entries(palette)) {
    const rawDiff = Math.abs(angle - hue);
    const diff = Math.min(rawDiff, 360 - rawDiff);
    if (diff < bestDelta) {
      best = name;
      bestDelta = diff;
    }
  }
  return bestDelta < 30 ? best : null;
}

export interface CanvasBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ScannedBoardPayload {
  levelId: string;
  boardRect: CanvasBox;
  pieces: Array<{
    id: string;
    color: string;
    cells: Array<[number, number]>;
    lock: { status: "none" };
    shape?: string;
  }>;
}

function computeBoardRect(box: CanvasBox, level: LevelDescriptor): CanvasBox {
  const { rows, cols } = level.topology;
  const { width, height } = box;
  const large = cols >= 9 || rows >= 10;
  const compact = cols <= 6 && rows <= 6;
  const wide = width >= 620 && height >= 520;
  const maxCs = wide ? (compact ? 132 : 104) : compact ? 86 : 78;
  const rimRatio = large ? 0.19 : 0.28;
  const minRim = large ? 9 : 14;
  const padX = large ? 4 : 18;
  const padY = large ? 12 : 24;
  const edgeMargin = large ? 4 : 0;

  let cs: number;
  let rim: number;
  if (large) {
    let side = minRim + 3 + edgeMargin;
    cs = Math.floor(Math.min((width - side * 2) / cols, (height - padY - minRim * 2) / rows, maxCs));
    rim = Math.max(minRim, Math.round(cs * rimRatio));
    side = rim + 3 + edgeMargin;
    cs = Math.floor(Math.min((width - side * 2) / cols, (height - padY - rim * 2) / rows, maxCs));
    rim = Math.max(minRim, Math.round(cs * rimRatio));
  } else {
    cs = Math.floor(Math.min((width - padX - minRim * 2) / cols, (height - padY - minRim * 2) / rows, maxCs));
    rim = Math.max(minRim, Math.round(cs * rimRatio));
    cs = Math.floor(Math.min((width - rim * 2 - padX) / cols, (height - rim * 2 - padY) / rows, maxCs));
    rim = Math.max(minRim, Math.round(cs * rimRatio));
  }
  cs = Math.max(18, cs);
  let x = Math.floor((width - cols * cs) / 2);
  if (large) {
    const side = rim + 3 + edgeMargin;
    x = Math.max(side, Math.min(width - cols * cs - side, x));
  }
  return {
    x: box.x + x,
    y: box.y + Math.floor((height - rows * cs) * 0.44),
    width: cols * cs,
    height: rows * cs,
  };
}

export function scanCanvasBoard(
  pngBuffer: Buffer,
  canvasBox: CanvasBox,
  map: GameMap,
  observation: Observation,
  expectedPieces?: number | null,
): ScannedBoardPayload | null {
  const text = observation.textSummary ?? "";
  const levelMatch = /\b(?:LEVEL|LVL|BÖLÜM)\s*0*(\d{1,4})\b/i.exec(text) ?? /\bL0*(\d{1,4})\b/.exec(text);
  if (!levelMatch) return null;
  const num = Number(levelMatch[1]);
  if (!Number.isFinite(num) || num <= 0) return null;

  const level = map.levels.find((item) => {
    const idMatch = /^L0*(\d+)$/i.exec(item.id);
    return idMatch ? Number(idMatch[1]) === num : false;
  });
  if (!level) return null;

  let image: PNG;
  try {
    image = PNG.sync.read(pngBuffer);
  } catch {
    return null;
  }

  const boardRect = computeBoardRect(canvasBox, level);
  const { rows, cols, mask } = level.topology;
  const step = boardRect.width / cols;

  const rgbAt = (xp: number, yp: number): [number, number, number] => {
    const ix = Math.floor(xp);
    const iy = Math.floor(yp);
    if (ix < 0 || iy < 0 || ix >= image.width || iy >= image.height) return [0, 0, 0];
    const n = (iy * image.width + ix) * 4;
    return [image.data[n] ?? 0, image.data[n + 1] ?? 0, image.data[n + 2] ?? 0];
  };

  const colored = new Map<string, string>();
  const sampleOffsets = [-0.28, -0.19, -0.1, 0, 0.1, 0.19, 0.28];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      if (mask[r]?.[c] !== "1") continue;
      const counts = new Map<string, number>();
      for (const dy of sampleOffsets) {
        for (const dx of sampleOffsets) {
          const [rr, gg, bb] = rgbAt(boardRect.x + (c + 0.5 + dx) * step, boardRect.y + (r + 0.5 + dy) * step);
          const col = classifyHue(rr, gg, bb);
          if (col) counts.set(col, (counts.get(col) ?? 0) + 1);
        }
      }
      const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
      if (top && top[1] >= 20) colored.set(`${r}:${c}`, top[0]);
    }
  }

  if (colored.size === 0) return null;

  const seam = (r: number, c: number, nr: number, nc: number, color: string): boolean => {
    let good = 0;
    let total = 0;
    let strongRows = 0;
    const shifts = [-0.4, -0.35, -0.28, -0.2, -0.14, 0.14, 0.2, 0.28, 0.35, 0.4];
    for (const shift of shifts) {
      let strong = 0;
      for (const d of [-0.025, 0, 0.025]) {
        const cx = boardRect.x + (c + 0.5 + (nc - c) * (0.5 + d) + (nr !== r ? shift : 0)) * step;
        const cy = boardRect.y + (r + 0.5 + (nr - r) * (0.5 + d) + (nc !== c ? shift : 0)) * step;
        const [rr, gg, bb] = rgbAt(cx, cy);
        if (classifyHue(rr, gg, bb) === color) {
          good++;
          const max = Math.max(rr, gg, bb);
          const min = Math.min(rr, gg, bb);
          if (max > 145 && max - min > 65) strong++;
        }
        total++;
      }
      if (strong === 3) strongRows++;
    }
    return good >= Math.ceil(total * 0.6) || strongRows >= 2;
  };

  const neighbors: Array<[number, number]> = [
    [-1, 0],
    [1, 0],
    [0, -1],
    [0, 1],
  ];
  const unused = new Set(colored.keys());
  const pieces: ScannedBoardPayload["pieces"] = [];
  while (unused.size > 0) {
    const start = unused.values().next().value as string;
    unused.delete(start);
    const color = colored.get(start)!;
    const [sr, sc] = start.split(":").map(Number);
    const q: Array<[number, number]> = [[sr!, sc!]];
    for (let i = 0; i < q.length; i++) {
      const [r, c] = q[i]!;
      for (const [dr, dc] of neighbors) {
        const nr = r + dr;
        const nc = c + dc;
        const key = `${nr}:${nc}`;
        if (unused.has(key) && colored.get(key) === color && seam(r, c, nr, nc, color)) {
          unused.delete(key);
          q.push([nr, nc]);
        }
      }
    }
    q.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const shape = pieceShape(map, q);
    pieces.push({
      id: `p${q[0]![0]}-${q[0]![1]}`,
      color,
      cells: q,
      lock: { status: "none" },
      ...(shape ? { shape } : {}),
    });
  }

  if (typeof expectedPieces === "number" && expectedPieces >= 0 && pieces.length !== expectedPieces) {
    return null;
  }

  return { levelId: level.id, boardRect, pieces };
}
