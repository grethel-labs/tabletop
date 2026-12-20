// The portal's quiet ornament: the owner's Tir Nan Og patterns (a circular labyrinth with exactly
// one path between any two cells, a plaited Celtic knot with real over/under, and a ring mandala),
// ported from their seeded canvas code to static SVG. Built once when the module loads, from fixed
// seeds, and served same-origin at /pattern-<name>.svg. Every shape is a plain black silhouette:
// the stylesheet uses the files as CSS masks and colours them with the page's own teal, so light
// and dark mode follow the palette. No script, no external reference.

// mulberry32, as in the original.
export function rng(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Coordinates keep one decimal on small drawings and none on the 1000-unit ones (see build()).
let scale = 10;
const f = (n: number): string => {
  const r = Math.round(n * scale) / scale;
  return Object.is(r, -0) ? "0" : String(r);
};
const pt = (x: number, y: number): string => `${f(x)} ${f(y)}`;
const TAU = 2 * Math.PI;

function svg(w: number, h: number, body: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${f(w)} ${f(h)}" width="${f(w)}" height="${f(h)}">${body}</svg>`;
}

// --- labyrinth

export interface MazeCell {
  k: number; // ring, 0 innermost
  i: number; // index in the ring
  inner: boolean; // the wall towards ring k-1 is open
  cw: boolean; // the wall towards cell i+1 of the same ring is open
}

export interface Maze {
  rows: MazeCell[][];
  rIn: number;
  rw: number;
}

// A circular labyrinth on rings from rIn outwards, ring width rw: a depth-first walk with random
// choices opens one wall per step into a new cell, so every cell is reached exactly once and the
// openings form a spanning tree (cells - 1 of them). Rings double their cell count when cells get
// wider than about two ring widths, as in the original.
export function labyrinth(seed: number, rIn: number, rings: number, rw: number): Maze {
  const R = rng(seed);
  const rows: MazeCell[][] = [];
  let count = Math.max(6, Math.round((TAU * Math.max(rIn, rw * 0.6)) / (rw * 1.5)));
  for (let k = 0; k < rings; k++) {
    const r0 = rIn + k * rw;
    if (k > 0 && (TAU * r0) / count > rw * 2.1) count *= 2;
    rows.push(Array.from({ length: count }, (_, i) => ({ k, i, inner: false, cw: false })));
  }
  const seen = new Set<MazeCell>();
  // The neighbours of a cell, each with the cell and flag that opening it sets.
  const next = (s: MazeCell): [MazeCell, MazeCell, "inner" | "cw"][] => {
    const row = rows[s.k]!;
    const n = row.length;
    const out: [MazeCell, MazeCell, "inner" | "cw"][] = [
      [row[(s.i + 1) % n]!, s, "cw"],
      [row[(s.i - 1 + n) % n]!, row[(s.i - 1 + n) % n]!, "cw"],
    ];
    if (s.k > 0) {
      const pr = rows[s.k - 1]!;
      out.push([pr[Math.floor((s.i * pr.length) / n)]!, s, "inner"]);
    }
    if (s.k < rings - 1) {
      const nr = rows[s.k + 1]!;
      const q = nr.length / n;
      for (let j = 0; j < q; j++) out.push([nr[s.i * q + j]!, nr[s.i * q + j]!, "inner"]);
    }
    return out;
  };
  const start = rows[0]![0]!;
  const stack = [start];
  seen.add(start);
  while (stack.length > 0) {
    const cur = stack[stack.length - 1]!;
    const options = next(cur).filter(([to]) => !seen.has(to));
    if (options.length === 0) {
      stack.pop();
      continue;
    }
    const [to, owner, flag] = options[Math.floor(R() * options.length)]!;
    owner[flag] = true;
    seen.add(to);
    stack.push(to);
  }
  return { rows, rIn, rw };
}

// The walls as one path around (cx, cy): an arc for each closed inner wall, a radial line for each
// closed side wall, and the outer rim.
export function mazePath(m: Maze, cx: number, cy: number): string {
  const d: string[] = [];
  const at = (r: number, a: number) => pt(cx + r * Math.cos(a), cy + r * Math.sin(a));
  for (const row of m.rows) {
    const n = row.length;
    for (const s of row) {
      const a0 = (s.i / n) * TAU;
      const a1 = ((s.i + 1) / n) * TAU;
      const r0 = m.rIn + s.k * m.rw;
      if (!s.inner) d.push(`M${at(r0, a0)}A${f(r0)} ${f(r0)} 0 0 1 ${at(r0, a1)}`);
      if (!s.cw) d.push(`M${at(r0, a1)}L${at(r0 + m.rw, a1)}`);
    }
  }
  const rOut = m.rIn + m.rows.length * m.rw;
  d.push(`M${pt(cx + rOut, cy)}A${f(rOut)} ${f(rOut)} 0 1 1 ${pt(cx - rOut, cy)}A${f(rOut)} ${f(rOut)} 0 1 1 ${pt(cx + rOut, cy)}`);
  return d.join("");
}

// --- plait

type Map2 = (x: number, y: number) => [number, number];

// A plait of mr strands' width over a grid, drawn through map (a ring or a straight band), as an
// outlined ribbon with the upper strand laid over the lower one at every crossing. The ribbon is a
// mask: a wide stroke, minus a narrower one; at each crossing a gap is cut and the upper strand
// drawn again.
// solid: one filled band, for small sizes where an outline would blur.
function plaitMask(id: string, xs: [number, number], mr: number, cell: number, map: Map2, box: [number, number], solid = false): string {
  const lw = cell * (solid ? 0.46 : 0.34);
  const line = (x0: number, y0: number, x1: number, y1: number): string => {
    const p: string[] = [];
    for (let s = 0; s <= 4; s++) {
      const [x, y] = map(x0 + ((x1 - x0) * s) / 4, y0 + ((y1 - y0) * s) / 4);
      p.push(pt(x, y));
    }
    return `M${p[0]}L${p.slice(1).join(" ")}`;
  };
  const turn = (x: number, y: number, dir: number): string => {
    const p: string[] = [];
    for (let s = 0; s <= 8; s++) {
      const u = s / 8;
      const a = 1 - u;
      const [px, py] = map(
        a * a * (x - 0.5) + 2 * a * u * x + u * u * (x + 0.5),
        a * a * (y + dir * 0.5) + 2 * a * u * (y - dir * 0.14) + u * u * (y + dir * 0.5),
      );
      p.push(pt(px, py));
    }
    return `M${p[0]}L${p.slice(1).join(" ")}`;
  };
  const all: string[] = [];
  const gaps: string[] = [];
  const over: string[] = [];
  for (let x = xs[0]; x < xs[1]; x++) {
    for (let y = 0; y <= mr; y++) {
      if ((((x + y) % 2) + 2) % 2) continue;
      if (y === 0) all.push(turn(x, 0, 1));
      else if (y === mr) all.push(turn(x, mr, -1));
      else {
        all.push(line(x - 0.5, y - 0.5, x + 0.5, y + 0.5), line(x - 0.5, y + 0.5, x + 0.5, y - 0.5));
        const up = (e: number) => ((x % 2) + 2) % 2 === 0 ? line(x - e, y - e, x + e, y + e) : line(x - e, y + e, x + e, y - e);
        gaps.push(up(0.26));
        over.push(up(0.5));
      }
    }
  }
  const stroke = (d: string[], colour: string, width: number, cap: string) =>
    `<path d="${d.join("")}" fill="none" stroke="${colour}" stroke-width="${f(width)}" stroke-linecap="${cap}" stroke-linejoin="round"/>`;
  return (
    `<mask id="${id}" maskUnits="userSpaceOnUse" x="0" y="0" width="${f(box[0])}" height="${f(box[1])}">` +
    stroke(all, "#fff", lw, "round") +
    (solid ? "" : stroke(all, "#000", lw * 0.46, "round")) +
    stroke(gaps, "#000", lw * (solid ? 1.6 : 1.9), "butt") +
    stroke(over, "#fff", lw, "round") +
    (solid ? "" : stroke(over, "#000", lw * 0.46, "round")) +
    `</mask>`
  );
}

// The plait as a ring between radii r1 and r2 around (cx, cy).
function plaitRing(id: string, cx: number, cy: number, r1: number, r2: number, mr: number, box: [number, number], solid = false): string {
  const cell = (r2 - r1) / mr;
  let n = Math.round((TAU * (r1 + r2)) / 2 / cell);
  if (n % 2) n++;
  const map: Map2 = (x, y) => {
    const th = (x / n) * TAU;
    const rr = r1 + (y / mr) * (r2 - r1);
    return [cx + rr * Math.cos(th), cy + rr * Math.sin(th)];
  };
  return plaitMask(id, [0, n], mr, cell, map, box, solid);
}

// --- mandala

// A mandala of six rings of petals, arches, stars and circles, `folds`-fold symmetric, as strokes.
export function mandalaPath(seed: number, folds: number, cx: number, cy: number, rm: number): string {
  const R = rng(seed);
  const edges = [0.05, 0.2, 0.35, 0.5, 0.66, 0.83, 1];
  const kinds = ["petal", "arch", "star", "circle", "petal", "arch", "star"] as const;
  const off = Math.floor(R() * kinds.length);
  const d: string[] = [];
  const circle = (x: number, y: number, r: number) => `M${pt(x + r, y)}A${f(r)} ${f(r)} 0 1 1 ${pt(x - r, y)}A${f(r)} ${f(r)} 0 1 1 ${pt(x + r, y)}`;
  for (let l = 0; l < 6; l++) {
    const r0 = edges[l]! * rm;
    const r1 = edges[l + 1]! * rm;
    const k = folds * (l > 2 && R() < 0.6 ? 2 : 1);
    const kind = kinds[(l + off) % kinds.length]!;
    d.push(circle(cx, cy, r1));
    const step = TAU / k;
    const rmid = (r0 + r1) / 2;
    for (let i = 0; i < k; i++) {
      const th = i * step + (l % 2 ? step / 2 : 0);
      const c = Math.cos(th);
      const s = Math.sin(th);
      // A point given in the ring's own frame (x along the radius), turned to angle th.
      const p = (x: number, y: number) => pt(cx + x * c - y * s, cy + x * s + y * c);
      if (kind === "petal") {
        const w = ((Math.PI * rmid) / k) * 1.25;
        d.push(
          `M${p(r0, 0)}C${p(r0 + (r1 - r0) * 0.35, w)} ${p(r1 - (r1 - r0) * 0.25, w * 0.7)} ${p(r1, 0)}` +
            `C${p(r1 - (r1 - r0) * 0.25, -w * 0.7)} ${p(r0 + (r1 - r0) * 0.35, -w)} ${p(r0, 0)}`,
        );
      } else if (kind === "arch") {
        d.push(`M${p(r0, 0)}Q${p(r1 * Math.cos(step) * 1.12, r1 * Math.sin(step) * 1.12)} ${p(r0 * Math.cos(2 * step), r0 * Math.sin(2 * step))}`);
      } else if (kind === "star") {
        d.push(`M${p(r1, 0)}L${p(r0 * Math.cos(step / 2), r0 * Math.sin(step / 2))} ${p(r1 * Math.cos(step), r1 * Math.sin(step))}`);
      } else {
        const x = cx + rmid * c;
        const y = cy + rmid * s;
        d.push(circle(x, y, (r1 - r0) / 2));
      }
    }
  }
  return d.join("");
}

// --- the served files

const strokes = (d: string, width: number) =>
  `<path d="${d}" fill="none" stroke="#000" stroke-width="${f(width)}" stroke-linecap="round" stroke-linejoin="round"/>`;

// The seeds and sizes of every file. Fixed, so pages and screenshots are the same every time.
export const SEED = 3 * 9973 + 1;

function build(): Record<string, string> {
  const S = 1000;
  const C = S / 2;
  scale = 1;
  // Sign-in: a mandala, ringed by a plait and three rings of labyrinth.
  const seal =
    svg(S, S,
      `<defs>${plaitRing("p", C, C, 342, 386, 2, [S, S], true)}</defs>` +
      strokes(mandalaPath(SEED, 12, C, C, 330), 2.4) +
      `<rect width="${S}" height="${S}" mask="url(#p)"/>` +
      strokes(mazePath(labyrinth(SEED, 404, 3, 30), C, C), 2.4),
    );
  // The page corner: a whole labyrinth disc.
  const corner = svg(S, S, strokes(mazePath(labyrinth(SEED + 1, 40, 13, 35), C, C), 3));
  scale = 10;
  // Header edge: a straight plait band, a tile that repeats across.
  const cell = 8;
  const n = 12;
  const h = 2 * cell + 6;
  const band = svg(n * cell, h, `<defs>${plaitMask("b", [-1, n + 1], 2, cell, (x, y) => [x * cell, 3 + y * cell], [n * cell, h], true)}</defs><rect width="${n * cell}" height="${h}" mask="url(#b)"/>`);
  // Heading glyph: a small knot rosette.
  const knot = svg(100, 100, `<defs>${plaitRing("k", 50, 50, 18, 46, 2, [100, 100], true)}</defs><rect width="100" height="100" mask="url(#k)"/><circle cx="50" cy="50" r="8"/>`);
  // Empty states: a small mandala.
  const vignette = svg(200, 200, strokes(mandalaPath(SEED + 2, 8, 100, 100, 96), 4));
  return { seal, corner, band, knot, vignette };
}

export const PATTERNS: Readonly<Record<string, string>> = build();
