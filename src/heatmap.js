// Leaf density heatmap data (Contribution 3). No WebGL here — pack crowd cell counts into a
// reusable R8 texture buffer. The renderer uploads it; the shader turns it into colors.
//
// Does not change pile spreading: uses a separate crowd grid for visualization only.

import { CROWD_CELL, PILE_CAP, WORLD_WIDTH, WORLD_HEIGHT } from './config.js';

export const HEATMAP_COLS = Math.ceil(WORLD_WIDTH / CROWD_CELL);   // 100
export const HEATMAP_ROWS = Math.ceil(WORLD_HEIGHT / CROWD_CELL);  // 57
export const HEATMAP_CELLS = HEATMAP_COLS * HEATMAP_ROWS;          // 5700

function isNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function readCap(capacity) {
  return isNumber(capacity) && capacity >= 1 ? Math.floor(capacity) : PILE_CAP;
}

// Reusable pack state: one byte per crowd cell. Call packDensity every frame when the heatmap is on.
export function createHeatmapBuffer() {
  return {
    width: HEATMAP_COLS,
    height: HEATMAP_ROWS,
    data: new Uint8Array(HEATMAP_CELLS),
  };
}

// Normalize a leaf count for one cell: d = clamp(count / (2 * capacity), 0, 1).
export function densityFromCount(count, capacity = PILE_CAP) {
  const cap = readCap(capacity);
  const n = isNumber(count) && count > 0 ? count : 0;
  return Math.min(1, Math.max(0, n / (2 * cap)));
}

export function encodeDensity(d) {
  const t = isNumber(d) ? Math.min(1, Math.max(0, d)) : 0;
  return Math.round(t * 255);
}

// Fill `out.data` from crowd.counts. Reuses `out` (or creates one). Returns { width, height, data }.
export function packDensity(crowd, capacity = PILE_CAP, out = null) {
  const buf = out && out.data instanceof Uint8Array ? out : createHeatmapBuffer();
  const cols = crowd && isNumber(crowd.cols) ? crowd.cols : HEATMAP_COLS;
  const rows = crowd && isNumber(crowd.rows) ? crowd.rows : HEATMAP_ROWS;
  const counts = crowd && crowd.counts ? crowd.counts : null;
  const cap = readCap(capacity);
  const w = Math.min(buf.width, cols);
  const h = Math.min(buf.height, rows);

  buf.data.fill(0);
  if (!counts) {
    return buf;
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const count = counts[y * cols + x] | 0;
      buf.data[y * buf.width + x] = encodeDensity(densityFromCount(count, cap));
    }
  }
  return buf;
}
