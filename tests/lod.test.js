// Contribution 4: LOD selection (screen-space size + FPS hysteresis). Pure logic — no WebGL.
// Run with:  node tests/lod.test.js

import { test, assert, assertClose, report } from './harness.js';
import {
  LOD_ORDER, LOD_MODES, LOD_QUALITIES, LOD_DEFAULT,
  LOD_PIXEL_LOW, LOD_PIXEL_MEDIUM, LOD_PIXEL_HIGH,
  LOD_FPS_DOWN, LOD_FPS_UP, LOD_DOWN_HOLD_MS, LOD_UP_HOLD_MS, LOD_COOLDOWN_MS,
  normalizeQuality, normalizeMode, qualityIndex, qualityAt,
  cycleQualityMode, qualityStats, projectedLeafLength, screenSpaceQuality,
  geometryWorkload, createLodController,
} from '../src/lod.js';
import { WORLD_WIDTH, WORLD_HEIGHT, LEAF_WIDTH, LEAF_SCALE_MAX } from '../src/config.js';
import { fitScale } from '../src/math.js';

test('LOD config: four qualities with expected segment / vertex / triangle counts', () => {
  assert(LOD_ORDER.length === 4, `order ${LOD_ORDER}`);
  assert(LOD_QUALITIES.low.segments === 4 && LOD_QUALITIES.low.vertices === 10 && LOD_QUALITIES.low.triangles === 8, 'low');
  assert(LOD_QUALITIES.medium.segments === 8 && LOD_QUALITIES.medium.vertices === 18 && LOD_QUALITIES.medium.triangles === 16, 'medium');
  assert(LOD_QUALITIES.high.segments === 12 && LOD_QUALITIES.high.vertices === 26 && LOD_QUALITIES.high.triangles === 24, 'high');
  assert(LOD_QUALITIES.ultra.segments === 24 && LOD_QUALITIES.ultra.vertices === 50 && LOD_QUALITIES.ultra.triangles === 48, 'ultra');
  assert(LOD_DEFAULT === 'high', `default ${LOD_DEFAULT}`);
});

test('normalizeQuality falls back to High; normalizeMode keeps Auto', () => {
  assert(normalizeQuality('ultra') === 'ultra', 'ultra');
  assert(normalizeQuality('nope') === 'high', 'bad quality');
  assert(normalizeQuality(null) === 'high', 'null quality');
  assert(normalizeMode('auto') === 'auto', 'auto');
  assert(normalizeMode('low') === 'low', 'low');
  assert(normalizeMode('bad') === 'high', 'bad mode');
});

test('qualityIndex / qualityAt stay inside the supported range', () => {
  assert(qualityIndex('low') === 0 && qualityAt(0) === 'low', 'low');
  assert(qualityIndex('ultra') === 3 && qualityAt(3) === 'ultra', 'ultra');
  assert(qualityAt(-2) === 'low' && qualityAt(99) === 'ultra', 'clamped');
  assert(qualityStats('medium').vertices === 18, 'stats');
});

test('Q-key cycle: Auto → Low → Medium → High → Ultra → Auto', () => {
  assert(cycleQualityMode('auto') === 'low', 'auto→low');
  assert(cycleQualityMode('low') === 'medium', 'low→medium');
  assert(cycleQualityMode('medium') === 'high', 'medium→high');
  assert(cycleQualityMode('high') === 'ultra', 'high→ultra');
  assert(cycleQualityMode('ultra') === 'auto', 'ultra→auto');
  assert(LOD_MODES[0] === 'auto', `modes ${LOD_MODES}`);
});

test('projected leaf length uses fitScale and the canvas backing-store size', () => {
  const w = 1600, h = 900;
  const s = fitScale(WORLD_WIDTH, WORLD_HEIGHT, w, h);
  assertClose(projectedLeafLength(w, h, LEAF_WIDTH, 1), LEAF_WIDTH * s, 1e-9, 'scale 1');
  assertClose(
    projectedLeafLength(w, h, LEAF_WIDTH, LEAF_SCALE_MAX),
    LEAF_WIDTH * s * LEAF_SCALE_MAX,
    1e-9,
    'largest leaf',
  );
  assert(projectedLeafLength(0, h) === 0, 'zero width');
  assert(projectedLeafLength(NaN, h) === 0, 'bad width');
});

test('screen-space thresholds pick Low / Medium / High / Ultra', () => {
  assert(screenSpaceQuality(LOD_PIXEL_LOW - 0.1) === 'low', 'below low');
  assert(screenSpaceQuality(LOD_PIXEL_LOW) === 'medium', 'at low');
  assert(screenSpaceQuality(LOD_PIXEL_MEDIUM - 0.1) === 'medium', 'below medium');
  assert(screenSpaceQuality(LOD_PIXEL_MEDIUM) === 'high', 'at medium');
  assert(screenSpaceQuality(LOD_PIXEL_HIGH - 0.1) === 'high', 'below high');
  assert(screenSpaceQuality(LOD_PIXEL_HIGH) === 'ultra', 'at high');
  assert(screenSpaceQuality(200) === 'ultra', 'large');
});

test('geometry workload counts vertices and triangles (with optional shadow pass)', () => {
  const one = geometryWorkload('high', 1000, { includeShadows: false });
  assert(one.vertices === 26 * 1000 && one.triangles === 24 * 1000, `no shadow ${one.vertices}`);
  const both = geometryWorkload('low', 5000, { includeShadows: true });
  assert(both.vertices === 10 * 5000 * 2, `with shadows ${both.vertices}`);
  assert(both.baselineVertices === 26 * 5000 * 2, `baseline ${both.baselineVertices}`);
});

test('manual mode freezes quality and ignores FPS', () => {
  const lod = createLodController({ mode: 'medium' });
  const a = lod.update({ fps: 10, now: 0, canvasWidth: 3200, canvasHeight: 1800 });
  assert(a.quality === 'medium' && a.changed === false, `still medium: ${a.quality}`);
  const b = lod.update({ fps: 120, now: 10_000, canvasWidth: 3200, canvasHeight: 1800 });
  assert(b.quality === 'medium' && b.mode === 'medium', `manual ignores FPS: ${b.quality}`);
});

test('auto mode never exceeds the screen-space ceiling', () => {
  const lod = createLodController({ mode: 'auto', quality: 'ultra' });
  // Tiny canvas → projected length well under 12 px → Low ceiling.
  const r = lod.update({ fps: 120, now: 0, canvasWidth: 160, canvasHeight: 90 });
  assert(r.ceiling === 'low', `ceiling ${r.ceiling}`);
  assert(r.quality === 'low', `snapped to ${r.quality}`);
});

test('sustained low FPS drops one quality level after the hold + cooldown', () => {
  const lod = createLodController({ mode: 'auto', quality: 'high' });
  // Large canvas so the ceiling is Ultra.
  const big = { canvasWidth: 3200, canvasHeight: 1800 };
  lod.update({ fps: 60, now: 0, ...big });          // establish Ultra ceiling; stay at high
  assert(lod.getQuality() === 'high', `start ${lod.getQuality()}`);

  // Stay low for the hold time, but first sample starts the timer.
  lod.update({ fps: LOD_FPS_DOWN - 1, now: 100, ...big });
  assert(lod.getQuality() === 'high', 'too early to drop');
  const drop = lod.update({ fps: LOD_FPS_DOWN - 1, now: 100 + LOD_DOWN_HOLD_MS + 1, ...big });
  assert(drop.changed && drop.quality === 'medium', `dropped to ${drop.quality}`);
});

test('sustained high FPS raises one level, never past the ceiling', () => {
  const lod = createLodController({ mode: 'auto', quality: 'low' });
  const mid = { canvasWidth: 800, canvasHeight: 450 }; // ~16 px leaf → Medium ceiling
  lod.setMode('auto', 0);
  lod.setQuality('low', 0);
  // Burn cooldown from the setQuality reset.
  lod.update({ fps: LOD_FPS_UP + 1, now: LOD_COOLDOWN_MS + 1, ...mid });
  const up = lod.update({
    fps: LOD_FPS_UP + 1,
    now: LOD_COOLDOWN_MS + LOD_UP_HOLD_MS + 2,
    ...mid,
  });
  assert(up.quality === 'medium', `raised to ${up.quality}`);
  // Further increases blocked by ceiling even with great FPS.
  lod.update({ fps: 200, now: LOD_COOLDOWN_MS + LOD_UP_HOLD_MS + LOD_COOLDOWN_MS + 3, ...mid });
  const blocked = lod.update({
    fps: 200,
    now: LOD_COOLDOWN_MS + LOD_UP_HOLD_MS + LOD_COOLDOWN_MS + LOD_UP_HOLD_MS + 4,
    ...mid,
  });
  assert(blocked.quality === 'medium', `ceiling holds at ${blocked.quality}`);
});

test('cooldown prevents rapid switching; only one level changes at a time', () => {
  const lod = createLodController({ mode: 'auto', quality: 'ultra' });
  const big = { canvasWidth: 3200, canvasHeight: 1800 };
  lod.setQuality('ultra', 0);
  lod.update({ fps: 20, now: 100, ...big });   // start the low-FPS hold timer
  const dropAt = Math.max(LOD_COOLDOWN_MS, LOD_DOWN_HOLD_MS) + 200;
  lod.update({ fps: 20, now: dropAt, ...big });
  assert(lod.getQuality() === 'high', `one step to ${lod.getQuality()}`);
  // Immediate further low FPS still inside the post-change cooldown → no second drop.
  const held = lod.update({ fps: 20, now: dropAt + 1, ...big });
  assert(held.quality === 'high' && held.changed === false, `cooldown held at ${held.quality}`);
});

test('hidden tab and pause do not trigger FPS adjustments', () => {
  const lod = createLodController({ mode: 'auto', quality: 'high' });
  const big = { canvasWidth: 3200, canvasHeight: 1800 };
  lod.setQuality('high', 0);
  const hidden = lod.update({
    fps: 5, now: LOD_DOWN_HOLD_MS + LOD_COOLDOWN_MS, ...big, hidden: true,
  });
  assert(hidden.quality === 'high', `hidden kept ${hidden.quality}`);
  const paused = lod.update({
    fps: 5, now: LOD_DOWN_HOLD_MS + LOD_COOLDOWN_MS + 1, ...big, paused: true,
  });
  assert(paused.quality === 'high', `paused kept ${paused.quality}`);
});

test('switching to manual mode overrides Auto', () => {
  const lod = createLodController({ mode: 'auto', quality: 'high' });
  lod.setMode('low', 1000);
  assert(lod.getMode() === 'low' && lod.getQuality() === 'low', 'manual low');
  const r = lod.update({ fps: 120, now: 20_000, canvasWidth: 3200, canvasHeight: 1800 });
  assert(r.quality === 'low' && r.mode === 'low', 'stays low');
});

if (typeof process !== 'undefined' && process.versions && process.versions.node) {
  process.exitCode = report() > 0 ? 1 : 0;
}
