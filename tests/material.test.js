import { test, assert, report } from './harness.js';
import {
  generateNormalMap, generateGlossMap, leafGlossAt,
} from '../src/material.js';

test('normal map contains the correct number of pixels', () => {
  const map = generateNormalMap(128);

  assert(map.width === 128);
  assert(map.height === 128);
  assert(map.data.length === 128 * 128 * 4);
});

test('decoded normals have approximately unit length', () => {
  const { data } = generateNormalMap(128);

  for (let i = 0; i < data.length; i += 4) {
    const x = data[i] / 255 * 2 - 1;
    const y = data[i + 1] / 255 * 2 - 1;
    const z = data[i + 2] / 255 * 2 - 1;

    const length = Math.hypot(x, y, z);

    assert(Math.abs(length - 1) < 0.015);
    assert(z > 0);
    assert(data[i + 3] === 255);
  }
});

test('normal map contains different surface normals', () => {
  const { data } = generateNormalMap(128);
  const normals = new Set();

  for (let i = 0; i < data.length; i += 4) {
    normals.add(`${data[i]},${data[i + 1]},${data[i + 2]}`);
  }

  assert(normals.size > 10);
});

test('normal map generation is deterministic', () => {
  const a = generateNormalMap(64).data;
  const b = generateNormalMap(64).data;

  assert(a.every((value, i) => value === b[i]));
});

// ---------- Contribution 2: gloss map ----------

test('gloss map contains the correct number of pixels', () => {
  const map = generateGlossMap(128);
  assert(map.width === 128);
  assert(map.height === 128);
  assert(map.data.length === 128 * 128 * 4);
});

test('gloss map channels are valid bytes', () => {
  const { data } = generateGlossMap(128);
  for (let i = 0; i < data.length; i += 4) {
    assert(data[i] >= 0 && data[i] <= 255, `red ${data[i]}`);
    assert(data[i + 3] === 255, 'alpha must be opaque');
  }
});

test('gloss map has different values across the surface', () => {
  const { data } = generateGlossMap(128);
  const values = new Set();
  for (let i = 0; i < data.length; i += 4) values.add(data[i]);
  assert(values.size >= 4, `only ${values.size} distinct gloss values`);
});

test('blade gloss is higher than stem and midrib veins', () => {
  // Stem UV (u < 0.16), midrib vein (u mid, v = 0.5), open blade (u mid, v offset from midrib).
  const stem = leafGlossAt(0.08, 0.5);
  const midrib = leafGlossAt(0.5, 0.5);
  const blade = leafGlossAt(0.5, 0.58);
  assert(blade > stem + 0.2, `blade ${blade} vs stem ${stem}`);
  assert(blade > midrib + 0.2, `blade ${blade} vs midrib ${midrib}`);
});

test('gloss map red channel matches leafGlossAt', () => {
  const size = 64;
  const { data } = generateGlossMap(size);
  for (const [x, y] of [[8, 32], [32, 32], [48, 40], [20, 16]]) {
    const u = (x + 0.5) / size;
    const v = (y + 0.5) / size;
    const expected = Math.round(Math.min(1, Math.max(0, leafGlossAt(u, v))) * 255);
    assert(data[(y * size + x) * 4] === expected, `pixel (${x},${y})`);
  }
});

test('gloss map generation is deterministic', () => {
  const a = generateGlossMap(64).data;
  const b = generateGlossMap(64).data;
  assert(a.every((value, i) => value === b[i]));
});

if (typeof process !== 'undefined' &&
    process.versions && process.versions.node) {
  process.exitCode = report() > 0 ? 1 : 0;
}