// The ornament generators (src/web/patterns.ts): valid, self-contained SVG, the same for the same
// seed, and a labyrinth whose openings form a spanning tree. No pixels.
import assert from "node:assert/strict";
import { test } from "node:test";
import { labyrinth, type Maze, mandalaPath, mazePath, PATTERNS, rng } from "../src/web/patterns.ts";

function openings(m: Maze): number {
  return m.rows.flat().reduce((n, s) => n + (s.inner ? 1 : 0) + (s.cw ? 1 : 0), 0);
}

// Every cell reachable from the first through the open walls only.
function connected(m: Maze): boolean {
  const key = (k: number, i: number) => `${k}/${i}`;
  const seen = new Set([key(0, 0)]);
  const todo = [m.rows[0]![0]!];
  while (todo.length > 0) {
    const s = todo.pop()!;
    const row = m.rows[s.k]!;
    const n = row.length;
    const ways = [];
    if (s.cw) ways.push(row[(s.i + 1) % n]!);
    const left = row[(s.i - 1 + n) % n]!;
    if (left.cw) ways.push(left);
    if (s.inner) {
      const pr = m.rows[s.k - 1]!;
      ways.push(pr[Math.floor((s.i * pr.length) / n)]!);
    }
    const nr = m.rows[s.k + 1];
    if (nr) {
      const q = nr.length / n;
      for (let j = 0; j < q; j++) if (nr[s.i * q + j]!.inner) ways.push(nr[s.i * q + j]!);
    }
    for (const w of ways) {
      if (seen.has(key(w.k, w.i))) continue;
      seen.add(key(w.k, w.i));
      todo.push(w);
    }
  }
  return seen.size === m.rows.flat().length;
}

test("the labyrinth opens exactly cells - 1 walls and reaches every cell: a spanning tree", () => {
  for (const [seed, rIn, rings, rw] of [[1, 40, 13, 35], [29920, 284, 7, 30], [7, 10, 20, 8], [123456, 100, 3, 50]] as const) {
    const m = labyrinth(seed, rIn, rings, rw);
    const cells = m.rows.flat().length;
    assert.ok(cells > rings, `seed ${seed}: only ${cells} cells`);
    assert.equal(openings(m), cells - 1, `seed ${seed}`);
    assert.ok(connected(m), `seed ${seed}: not every cell is reached`);
    // An outer ring has as many cells as the one inside it, or twice as many.
    for (let k = 1; k < m.rows.length; k++) assert.ok([1, 2].includes(m.rows[k]!.length / m.rows[k - 1]!.length));
  }
});

test("the same seed gives the same figures, another seed another", () => {
  assert.deepEqual(labyrinth(5, 40, 9, 30), labyrinth(5, 40, 9, 30));
  assert.notDeepEqual(labyrinth(5, 40, 9, 30), labyrinth(6, 40, 9, 30));
  assert.equal(mazePath(labyrinth(5, 40, 9, 30), 500, 500), mazePath(labyrinth(5, 40, 9, 30), 500, 500));
  assert.equal(mandalaPath(9, 12, 100, 100, 90), mandalaPath(9, 12, 100, 100, 90));
  assert.notEqual(mandalaPath(9, 12, 100, 100, 90), mandalaPath(10, 12, 100, 100, 90));
  const a = rng(42);
  const b = rng(42);
  for (let i = 0; i < 5; i++) assert.equal(a(), b());
});

test("every served pattern is one self-contained SVG with only finite numbers", () => {
  assert.deepEqual(Object.keys(PATTERNS).sort(), ["band", "corner", "knot", "seal", "vignette"]);
  for (const [name, body] of Object.entries(PATTERNS)) {
    assert.match(body, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 [\d.]+ [\d.]+" width="[\d.]+" height="[\d.]+">/, name);
    assert.ok(body.endsWith("</svg>"), name);
    assert.equal(body.match(/<svg\b/g)!.length, 1, name);
    for (const tag of ["mask", "defs"]) assert.equal((body.match(new RegExp(`<${tag}\\b`, "g")) ?? []).length, (body.match(new RegExp(`</${tag}>`, "g")) ?? []).length, `${name}: <${tag}> not closed`);
    assert.doesNotMatch(body, /NaN|Infinity|undefined/, name);
    assert.doesNotMatch(body, /<script|<image|<foreignObject|href=|on[a-z]+=/i, `${name} holds active or external content`);
    // Only the SVG namespace names a URL; masks point inside the file.
    assert.deepEqual([...body.matchAll(/https?:\/\/[^"]+/g)].map((m) => m[0]), ["http://www.w3.org/2000/svg"], name);
    for (const [, id] of body.matchAll(/mask="url\(#(\w+)\)"/g)) assert.match(body, new RegExp(`<mask id="${id}"`), name);
    assert.ok(body.length < 40_000, `${name} is ${body.length} bytes`);
  }
});

test("the patterns are the same every time the module is loaded", async () => {
  // A query string loads a second instance of the module; the path is a variable for tsc.
  const fresh = "../src/web/patterns.ts?again";
  const again = (await import(fresh)) as { PATTERNS: Record<string, string> };
  assert.notEqual(again.PATTERNS, PATTERNS, "the same module instance was loaded");
  assert.deepEqual(again.PATTERNS, PATTERNS);
});
