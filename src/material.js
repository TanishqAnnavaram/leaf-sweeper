import { LEAF_WIDTH, LEAF_HEIGHT } from './config.js';

// Procedural leaf materials (Contribution 1: normal map; Contribution 2: gloss map).
// UV layout matches the leaf shader: u = along (0 at stem, 1 at tip), v = 0.5 on the midrib.

const BLADE_START = 0.16;   // same cut as the leaf fragment shader / leafmesh stem

// Gloss values written into the red channel (0 = matte, 1 = mirror-like).
const GLOSS_BLADE = 0.65;
const GLOSS_EDGE = 0.35;
const GLOSS_VEIN = 0.20;
const GLOSS_STEM = 0.10;

// 1. Generate small bumps and veins on the leaf.
// 2. Calculate the height difference in x and y directions.
// 3. Use the gradients to calculate the surface normal.
// 4. Convert the normal from [-1, 1] to RGB values.

export function leafHeightAt(u, v) {
  const y = v - 0.5;

  // Raised center vein
  const midrib = 0.4 * Math.exp(-1800 * y * y);

  // Smaller veins on both sides
  const phase = 2 * Math.PI * (6 * u - 3 * Math.abs(y));
  const veins = 0.2 * Math.pow(
    0.5 + 0.5 * Math.cos(phase), 8
  );

  // Small surface wrinkles
  const wrinkles = 0.08 *
    Math.sin(u * 40) *
    Math.cos(v * 35);

  return midrib + veins + wrinkles;
}

// Gloss (shininess mask) at the same UV as the normal map. Stem and veins stay matte; the blade
// is glossier; the rim is in between so the edge does not look plastic.
export function leafGlossAt(u, v) {
  const y = v - 0.5;
  const across = Math.min(1, Math.abs(y) * 2);   // 0 on the midrib line, ~1 near the UV edge

  if (u < BLADE_START) {
    return GLOSS_STEM;
  }

  // Midrib: same Gaussian as the height field.
  const midrib = Math.exp(-1800 * y * y);
  // Side veins: same phase pattern as leafHeightAt.
  const phase = 2 * Math.PI * (6 * u - 3 * Math.abs(y));
  const sideVein = Math.pow(0.5 + 0.5 * Math.cos(phase), 8);
  const veinMask = Math.min(1, midrib + sideVein);

  // Blade, then darker toward the edge, then veins win where they are strong.
  let gloss = GLOSS_BLADE;
  const edge = across > 0.55 ? (across - 0.55) / 0.45 : 0;
  gloss = gloss * (1 - edge) + GLOSS_EDGE * edge;
  gloss = gloss * (1 - veinMask) + GLOSS_VEIN * veinMask;
  return gloss;
}

export function generateNormalMap(size = 128) {
  const data = new Uint8Array(size * size * 4);
  const step = 1 / size;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = (x + 0.5) / size;
      const v = (y + 0.5) / size;

      const dx = (
        leafHeightAt(u + step, v) -
        leafHeightAt(u - step, v)
      ) / (2 * step * LEAF_WIDTH);

      const dy = (
        leafHeightAt(u, v + step) -
        leafHeightAt(u, v - step)
      ) / (2 * step * LEAF_HEIGHT);

      // Calculate and normalize the surface normal
      const length = Math.hypot(dx, dy, 1);

      const nx = -dx / length;
      const ny = -dy / length;
      const nz = 1 / length;

      const i = (y * size + x) * 4;

      // Encode the normal into RGB
      data[i] = Math.round((nx * 0.5 + 0.5) * 255);
      data[i + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      data[i + 2] = Math.round((nz * 0.5 + 0.5) * 255);
      data[i + 3] = 255;
    }
  }

  return { width: size, height: size, data };
}

// Contribution 2: a 128×128 gloss map. Same UV as generateNormalMap; gloss lives in the red channel.
export function generateGlossMap(size = 128) {
  const n = Number.isFinite(size) && size >= 2 ? Math.floor(size) : 128;
  const data = new Uint8Array(n * n * 4);

  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const u = (x + 0.5) / n;
      const v = (y + 0.5) / n;
      const gloss = Math.min(1, Math.max(0, leafGlossAt(u, v)));
      const byte = Math.round(gloss * 255);
      const i = (y * n + x) * 4;
      data[i] = byte;       // red = gloss
      data[i + 1] = byte;
      data[i + 2] = byte;
      data[i + 3] = 255;
    }
  }

  return { width: n, height: n, data };
}