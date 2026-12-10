import { test, assert, assertClose, report } from './harness.js';
import { createCrowd, countCells } from '../src/crowd.js';
import {
  createHeatmapBuffer, packDensity, densityFromCount, encodeDensity,
  HEATMAP_COLS, HEATMAP_ROWS, HEATMAP_CELLS,
} from '../src/heatmap.js';
import { CROWD_CELL, PILE_CAP, WORLD_WIDTH, WORLD_HEIGHT } from '../src/config.js';

test('heatmap grid matches the crowd grid (100 x 57)', () => {
  const crowd = createCrowd();
  assert(HEATMAP_COLS === crowd.cols && crowd.cols === Math.ceil(WORLD_WIDTH / CROWD_CELL));
  assert(HEATMAP_ROWS === crowd.rows && crowd.rows === Math.ceil(WORLD_HEIGHT / CROWD_CELL));
  assert(HEATMAP_CELLS === HEATMAP_COLS * HEATMAP_ROWS);
});

test('createHeatmapBuffer has one byte per cell', () => {
  const buf = createHeatmapBuffer();
  assert(buf.width === HEATMAP_COLS && buf.height === HEATMAP_ROWS);
  assert(buf.data.length === HEATMAP_CELLS);
  assert(buf.data.every((v) => v === 0));
});

test('densityFromCount: empty is 0, full capacity is 0.5, double capacity is 1', () => {
  assertClose(densityFromCount(0, 8), 0);
  assertClose(densityFromCount(8, 8), 0.5);
  assertClose(densityFromCount(16, 8), 1);
  assertClose(densityFromCount(32, 8), 1);   // clamped
  assertClose(densityFromCount(12, 8), 0.75);
});

test('densityFromCount follows a changed pile capacity', () => {
  assertClose(densityFromCount(8, 4), 1);      // 8 / (2*4)
  assertClose(densityFromCount(4, 4), 0.5);
  assertClose(densityFromCount(-3, 8), 0);
  assertClose(densityFromCount(8, NaN), 0.5);  // falls back to PILE_CAP
});

test('encodeDensity maps 0..1 to 0..255', () => {
  assert(encodeDensity(0) === 0);
  assert(encodeDensity(1) === 255);
  assert(encodeDensity(0.75) === Math.round(0.75 * 255));
  assert(encodeDensity(2) === 255);
  assert(encodeDensity(-1) === 0);
});

test('packDensity: empty crowd stays all zeros', () => {
  const crowd = createCrowd();
  countCells(crowd, []);
  const buf = packDensity(crowd, PILE_CAP);
  assert(buf.data.every((v) => v === 0));
});

test('packDensity: one leaf encodes low density in its cell', () => {
  const crowd = createCrowd();
  const leaf = { x: 0, y: 0, captured: false };   // world center
  countCells(crowd, [leaf]);
  const buf = packDensity(crowd, 8);
  const cx = Math.floor((0 + WORLD_WIDTH / 2) / CROWD_CELL);
  const cy = Math.floor((0 + WORLD_HEIGHT / 2) / CROWD_CELL);
  const i = cy * buf.width + cx;
  assert(buf.data[i] === encodeDensity(densityFromCount(1, 8)));
  assert(buf.data.filter((v) => v > 0).length === 1);
});

test('packDensity: overcrowding reaches mid and high values', () => {
  const crowd = createCrowd();
  const leaves = [];
  for (let i = 0; i < 12; i++) leaves.push({ x: 0, y: 0, captured: false });
  countCells(crowd, leaves);
  const buf = packDensity(crowd, 8);
  const cx = Math.floor((0 + WORLD_WIDTH / 2) / CROWD_CELL);
  const cy = Math.floor((0 + WORLD_HEIGHT / 2) / CROWD_CELL);
  const v = buf.data[cy * buf.width + cx];
  assert(v === encodeDensity(0.75), `got ${v}, expected ${encodeDensity(0.75)}`);
});

test('packDensity reuses the same buffer', () => {
  const crowd = createCrowd();
  countCells(crowd, [{ x: 100, y: 50, captured: false }]);
  const buf = createHeatmapBuffer();
  const a = packDensity(crowd, 8, buf);
  const b = packDensity(crowd, 8, buf);
  assert(a === buf && b === buf);
  assert(a.data === buf.data);
});

test('packDensity ignores captured leaves and bad input', () => {
  const crowd = createCrowd();
  countCells(crowd, [
    { x: 0, y: 0, captured: true },
    { x: NaN, y: 0, captured: false },
    null,
  ]);
  const buf = packDensity(crowd, 8);
  assert(buf.data.every((v) => v === 0));
  const empty = packDensity(null, 8);
  assert(empty.data.every((v) => v === 0));
});

if (typeof process !== 'undefined' && process.versions && process.versions.node) {
  process.exitCode = report() > 0 ? 1 : 0;
}
