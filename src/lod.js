// Adaptive leaf mesh LOD (Contribution 4). Pure logic, no WebGL.
// Screen-space size sets a quality ceiling; FPS can only lower quality below that ceiling.
// Manual modes (low / medium / high / ultra) freeze the selection; Auto enables the controller.

import { fitScale } from './math.js';
import {
  WORLD_WIDTH, WORLD_HEIGHT, LEAF_WIDTH, LEAF_SCALE_MAX,
} from './config.js';

// Quality table and Auto thresholds live here (re-exported from config.js for the rest of the app).
export const LOD_QUALITIES = Object.freeze({
  low: Object.freeze({ segments: 4, vertices: 10, triangles: 8 }),
  medium: Object.freeze({ segments: 8, vertices: 18, triangles: 16 }),
  high: Object.freeze({ segments: 12, vertices: 26, triangles: 24 }),
  ultra: Object.freeze({ segments: 24, vertices: 50, triangles: 48 }),
});
export const LOD_DEFAULT = 'high';
export const LOD_PIXEL_LOW = 12;
export const LOD_PIXEL_MEDIUM = 24;
export const LOD_PIXEL_HIGH = 48;
export const LOD_TARGET_FPS = 60;
export const LOD_FPS_DOWN = 50;
export const LOD_FPS_UP = 58;
export const LOD_DOWN_HOLD_MS = 2000;
export const LOD_UP_HOLD_MS = 4000;
export const LOD_COOLDOWN_MS = 3000;

export const LOD_ORDER = Object.freeze(['low', 'medium', 'high', 'ultra']);
export const LOD_MODES = Object.freeze(['auto', ...LOD_ORDER]);

function isNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

// Map a quality name to a supported level; invalid values fall back to High.
export function normalizeQuality(quality) {
  return LOD_QUALITIES[quality] ? quality : LOD_DEFAULT;
}

export function normalizeMode(mode) {
  if (mode === 'auto') return 'auto';
  return LOD_QUALITIES[mode] ? mode : LOD_DEFAULT;
}

export function qualityIndex(quality) {
  const i = LOD_ORDER.indexOf(normalizeQuality(quality));
  return i < 0 ? LOD_ORDER.indexOf(LOD_DEFAULT) : i;
}

export function qualityAt(index) {
  const i = Math.min(LOD_ORDER.length - 1, Math.max(0, Math.floor(index)));
  return LOD_ORDER[i];
}

// Cycle the developer-panel / Q-key modes: Auto → Low → Medium → High → Ultra → Auto.
export function cycleQualityMode(mode) {
  const i = LOD_MODES.indexOf(normalizeMode(mode));
  return LOD_MODES[(i < 0 ? 0 : i + 1) % LOD_MODES.length];
}

export function qualityStats(quality) {
  const q = LOD_QUALITIES[normalizeQuality(quality)];
  return { quality: normalizeQuality(quality), segments: q.segments, vertices: q.vertices, triangles: q.triangles };
}

// How many pixels a leaf of the given world length and scale covers (uses the canvas backing store).
export function projectedLeafLength(
  canvasWidth,
  canvasHeight,
  leafLength = LEAF_WIDTH,
  leafScale = LEAF_SCALE_MAX,
) {
  if (!isNumber(canvasWidth) || !isNumber(canvasHeight) || canvasWidth <= 0 || canvasHeight <= 0) {
    return 0;
  }
  const L = isNumber(leafLength) && leafLength > 0 ? leafLength : LEAF_WIDTH;
  const sLeaf = isNumber(leafScale) && leafScale > 0 ? leafScale : 1;
  const s = fitScale(WORLD_WIDTH, WORLD_HEIGHT, canvasWidth, canvasHeight);
  return L * s * sLeaf;
}

// Screen-space quality from projected leaf length in pixels.
export function screenSpaceQuality(projectedPx, thresholds = null) {
  const low = thresholds && isNumber(thresholds.low) ? thresholds.low : LOD_PIXEL_LOW;
  const medium = thresholds && isNumber(thresholds.medium) ? thresholds.medium : LOD_PIXEL_MEDIUM;
  const high = thresholds && isNumber(thresholds.high) ? thresholds.high : LOD_PIXEL_HIGH;
  const px = isNumber(projectedPx) && projectedPx > 0 ? projectedPx : 0;
  if (px < low) return 'low';
  if (px < medium) return 'medium';
  if (px < high) return 'high';
  return 'ultra';
}

// Vertex / triangle workload for `leafCount` leaves (optionally including the shadow pass).
export function geometryWorkload(quality, leafCount, { includeShadows = true } = {}) {
  const q = qualityStats(quality);
  const n = isNumber(leafCount) && leafCount > 0 ? Math.floor(leafCount) : 0;
  const passes = includeShadows ? 2 : 1;
  return {
    quality: q.quality,
    vertices: q.vertices * n * passes,
    triangles: q.triangles * n * passes,
    baselineVertices: LOD_QUALITIES.high.vertices * n * passes,
  };
}

// Controllers keep hysteresis state. Call update() when a new FPS average arrives (~0.5 s).
export function createLodController({
  mode = LOD_DEFAULT,
  quality = LOD_DEFAULT,
  downFps = LOD_FPS_DOWN,
  upFps = LOD_FPS_UP,
  downHoldMs = LOD_DOWN_HOLD_MS,
  upHoldMs = LOD_UP_HOLD_MS,
  cooldownMs = LOD_COOLDOWN_MS,
} = {}) {
  let currentMode = normalizeMode(mode);
  let currentQuality = currentMode === 'auto' ? normalizeQuality(quality) : normalizeQuality(currentMode);
  let lastChangeAt = -Infinity;
  let lowSince = null;
  let highSince = null;
  let lastCeiling = currentQuality;

  function resetTimers(now = null) {
    lowSince = null;
    highSince = null;
    if (isNumber(now)) {
      lastChangeAt = now;
    }
  }

  function setMode(mode, now = null) {
    const next = normalizeMode(mode);
    const changed = next !== currentMode;
    currentMode = next;
    if (next !== 'auto') {
      currentQuality = next;
    }
    resetTimers(now);
    return { mode: currentMode, quality: currentQuality, changed };
  }

  function setQuality(quality, now = null) {
    currentQuality = normalizeQuality(quality);
    if (currentMode !== 'auto') {
      currentMode = currentQuality;
    }
    resetTimers(now);
    return { mode: currentMode, quality: currentQuality };
  }

  // Decide the active quality. Returns { quality, mode, ceiling, projectedPx, changed }.
  function update({
    fps,
    now = 0,
    canvasWidth,
    canvasHeight,
    paused = false,
    hidden = false,
    leafLength = LEAF_WIDTH,
    leafScale = LEAF_SCALE_MAX,
  } = {}) {
    const projectedPx = projectedLeafLength(canvasWidth, canvasHeight, leafLength, leafScale);
    const ceiling = screenSpaceQuality(projectedPx);
    lastCeiling = ceiling;
    const t = isNumber(now) ? now : 0;

    if (currentMode !== 'auto') {
      // Manual: always the selected mesh; still report the screen-space ceiling for the UI.
      return {
        quality: currentQuality,
        mode: currentMode,
        ceiling,
        projectedPx,
        changed: false,
      };
    }

    // Never above the screen-space ceiling. Resize can snap down immediately; rising needs FPS proof.
    let next = qualityAt(Math.min(qualityIndex(currentQuality), qualityIndex(ceiling)));

    const canChange = (t - lastChangeAt) >= cooldownMs;
    const fpsOk = isNumber(fps) && fps > 0 && !paused && !hidden;

    if (!fpsOk) {
      lowSince = null;
      highSince = null;
    } else if (fps < downFps) {
      highSince = null;
      if (lowSince === null) lowSince = t;
      if (canChange && (t - lowSince) >= downHoldMs && qualityIndex(next) > 0) {
        next = qualityAt(qualityIndex(next) - 1);
      }
    } else if (fps > upFps) {
      lowSince = null;
      if (highSince === null) highSince = t;
      const room = qualityIndex(ceiling) > qualityIndex(next);
      if (canChange && room && (t - highSince) >= upHoldMs) {
        next = qualityAt(qualityIndex(next) + 1);
      }
    } else {
      // Hysteresis band: hold timers reset so brief dips/spikes do not accumulate.
      lowSince = null;
      highSince = null;
    }

    // Never exceed the screen-space ceiling.
    if (qualityIndex(next) > qualityIndex(ceiling)) {
      next = ceiling;
    }

    const changed = next !== currentQuality;
    if (changed) {
      currentQuality = next;
      lastChangeAt = t;
      lowSince = null;
      highSince = null;
    }

    return {
      quality: currentQuality,
      mode: currentMode,
      ceiling,
      projectedPx,
      changed,
    };
  }

  return {
    update,
    setMode,
    setQuality,
    resetTimers,
    getMode: () => currentMode,
    getQuality: () => currentQuality,
    getCeiling: () => lastCeiling,
  };
}
