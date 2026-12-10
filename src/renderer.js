// All WebGL drawing (steps 1 to 11): it sets up the shader programs and buffers once, and each frame draws,
// in order: the ground (baked once into a texture), the void, the soft shadows, the leaves (one instanced
// call), the obstacles, the wind streaks and arrows, and the debug rings. Pure helpers (packLeaves,
// createProgram, createNoiseTexture) are exported for the tests.
import { generateNormalMap, generateGlossMap } from './material.js';
import {
  leafVertex, leafFragment, voidVertex, voidFragment, circleVertex, circleFragment,
  groundBakeVertex, groundBakeFragment, groundVertex, groundFragment,
  leafShadowVertex, leafShadowFragment, obstacleShadowVertex, obstacleShadowFragment, blurFragment,
  shadowCompositeFragment, arrowVertex, arrowFragment, streakVertex, streakFragment,
  heatmapVertex, heatmapFragment,
} from './shaders.js';
import { projection, worldRect } from './math.js';
import {
  WORLD_WIDTH, WORLD_HEIGHT, LEAF_WIDTH, LEAF_HEIGHT, LEAF_RADIUS, MAX_LEAVES, GROUND_SEED,
  SUN_BEARING, SUN_ELEVATION, SHADOW_STRENGTH, SHADOW_BLUR, SHADOW_TAPS, ROCK_HEIGHT, TRUNK_HEIGHT,
  CROWD_CELL, LOD_QUALITIES, LOD_DEFAULT,
} from './config.js';
import { HEATMAP_COLS, HEATMAP_ROWS } from './heatmap.js';
import { normalizeQuality, qualityStats, LOD_ORDER } from './lod.js';
import { lightVector, shadowOffset, leafHeight, gaussianWeights } from './lighting.js';
import { noiseTable } from './noise.js';
import { buildLeafMesh, buildRectMesh, FLOATS_PER_VERTEX } from './leafmesh.js';

// Floats per leaf in the GPU buffer: x, y, angle, scale (step 4), fade (step 7), tint (step 10a),
// height (step 10c: how high the leaf flies, from its speed, for its shadow).
export const FLOATS_PER_LEAF = 7;

function isNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

// Copy the leaves into one flat array, 7 numbers per leaf: [x0, y0, angle0, scale0, fade0, tint0, height0, x1, ...].
// This is the layout the GPU reads (see the aLeaf attribute below). Pure function: no WebGL.
// Returns how many leaves were written. Leaves that do not fit in `out` are left out.
// A leaf with a missing or non-finite value is written as all zeros: scale 0 means it is not drawn,
// so one bad leaf can never break the frame. A missing fade means 1 (fully visible), a missing tint 0.5.
export function packLeaves(leaves, out) {
  if (!Array.isArray(leaves)) {
    return 0;
  }
  const capacity = Math.floor(out.length / FLOATS_PER_LEAF);
  const count = Math.min(leaves.length, capacity);
  for (let i = 0; i < count; i++) {
    const leaf = leaves[i];
    const o = i * FLOATS_PER_LEAF;   // where this leaf's numbers start
    const ok = leaf !== null && typeof leaf === 'object'
      && isNumber(leaf.x) && isNumber(leaf.y) && isNumber(leaf.angle) && isNumber(leaf.scale);
    out[o] = ok ? leaf.x : 0;
    out[o + 1] = ok ? leaf.y : 0;
    out[o + 2] = ok ? leaf.angle : 0;
    out[o + 3] = ok ? leaf.scale : 0;
    // Fade: 1 = solid, 0 = invisible. Kept in [0, 1]; missing or NaN counts as 1.
    const fade = ok && isNumber(leaf.fade) ? Math.min(1, Math.max(0, leaf.fade)) : 1;
    out[o + 4] = ok ? fade : 0;
    // Tint: the leaf's color, 0 to 1. Kept in [0, 1]; missing or NaN counts as 0.5 (the middle color).
    const tint = ok && isNumber(leaf.tint) ? Math.min(1, Math.max(0, leaf.tint)) : 0.5;
    out[o + 5] = ok ? tint : 0;
    // Height: from the leaf's speed (step 10c). A missing or broken velocity counts as still.
    const speed = ok && isNumber(leaf.vx) && isNumber(leaf.vy) ? Math.sqrt(leaf.vx * leaf.vx + leaf.vy * leaf.vy) : 0;
    out[o + 6] = leafHeight(speed);
  }
  return count;
}

// 1. Generate the normal map.
// 2. Upload the texture to the GPU.
// 3. Set filtering and generate mipmaps.

function uploadRgbaTexture(gl, map) {
  const texture = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    gl.RGBA8,
    map.width,
    map.height,
    0,
    gl.RGBA,
    gl.UNSIGNED_BYTE,
    map.data
  );
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.generateMipmap(gl.TEXTURE_2D);
  gl.bindTexture(gl.TEXTURE_2D, null);
  return texture;
}

export function createNormalTexture(gl) {
  return uploadRgbaTexture(gl, generateNormalMap(128));
}

// Contribution 2: gloss map on texture unit 3 (normal map stays on unit 2).
export function createGlossTexture(gl) {
  return uploadRgbaTexture(gl, generateGlossMap(128));
}

// Compile one shader. If the GLSL has an error, throw it so we can see the message.
function compileShader(gl, type, source) {
  const shader = gl.createShader(type);   // type is gl.VERTEX_SHADER or gl.FRAGMENT_SHADER
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error('Shader compile error: ' + log);
  }
  return shader;
}

// Link a vertex shader and a fragment shader into one program the GPU can run.
// Exported for the tests (step 10b checks the GPU noise with a small program of its own).
export function createProgram(gl, vertexSource, fragmentSource) {
  const vertexShader = compileShader(gl, gl.VERTEX_SHADER, vertexSource);
  let fragmentShader;
  try {
    fragmentShader = compileShader(gl, gl.FRAGMENT_SHADER, fragmentSource);
  } catch (err) {
    gl.deleteShader(vertexShader);   // do not leave the first shader behind
    throw err;
  }

  const program = gl.createProgram();
  gl.attachShader(program, vertexShader);
  gl.attachShader(program, fragmentShader);
  gl.linkProgram(program);

  // Once linked, the program holds its own copy of the compiled code,
  // so the two shader objects are no longer needed and can be freed.
  gl.detachShader(program, vertexShader);
  gl.detachShader(program, fragmentShader);
  gl.deleteShader(vertexShader);
  gl.deleteShader(fragmentShader);

  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program);
    gl.deleteProgram(program);
    throw new Error('Program link error: ' + log);
  }
  return program;
}

// Step 10b: send the noise's shuffled 0 to 255 table (noiseTable in noise.js) to the GPU as a 256 x 1
// texture with one byte per texel (format R8: red only). NEAREST: never blend neighbouring entries, they
// are table entries, not colors. The shader reads entry i with texelFetch, as value / 255.
export function createNoiseTexture(gl, table) {
  const texture = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);   // rows of 1-byte texels are not padded to 4 bytes
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 256, 1, 0, gl.RED, gl.UNSIGNED_BYTE, table);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.bindTexture(gl.TEXTURE_2D, null);
  return texture;
}

export function createRenderer(canvas) {
  const gl = canvas.getContext('webgl2');
  if (!gl) {
    throw new Error('WebGL2 is not supported in this browser.');
  }

  const program = createProgram(gl, leafVertex, leafFragment);
  const aPosition = gl.getAttribLocation(program, 'aPosition');
  const aAlong = gl.getAttribLocation(program, 'aAlong');
  const aLeaf = gl.getAttribLocation(program, 'aLeaf');
  const aFade = gl.getAttribLocation(program, 'aFade');
  const aTint = gl.getAttribLocation(program, 'aTint');
  const uProjection = gl.getUniformLocation(program, 'uProjection');
  const uGrayBox = gl.getUniformLocation(program, 'uGrayBox');
  const uLighting = gl.getUniformLocation(program, 'uLighting');
  const uLight = gl.getUniformLocation(program, 'uLight');
  const uNormalMap = gl.getUniformLocation(program, 'uNormalMap');
  const uBumpStrength = gl.getUniformLocation(program, 'uBumpStrength');
  const uGlossMap = gl.getUniformLocation(program, 'uGlossMap');
  const uGlossMapping = gl.getUniformLocation(program, 'uGlossMapping');
  const uShininess = gl.getUniformLocation(program, 'uShininess');
  const uSpecularStrength = gl.getUniformLocation(program, 'uSpecularStrength');

  const normalTexture = createNormalTexture(gl);
  const glossTexture = createGlossTexture(gl);

  let normalMapping = false;
  let bumpStrength = 1.0;
  let glossMapping = false;
  let shininess = 32;
  let specularStrength = 0.35;
  // Per-leaf data, 7 floats per leaf. Made once at full size (MAX_LEAVES leaves = 280 KB),
  // then refilled every frame. DYNAMIC = "we will change this often", a hint for the driver.
  const leafData = new Float32Array(MAX_LEAVES * FLOATS_PER_LEAF);
  const leafBuffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, leafBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, leafData.byteLength, gl.DYNAMIC_DRAW);

  // Turn on one attribute and say where its numbers are. A location of -1 means the shader does not
  // use that input, so there is nothing to set up.
  function attribute(location, size, stride, offset, divisor) {
    if (location < 0) {
      return;
    }
    gl.enableVertexAttribArray(location);
    gl.vertexAttribPointer(location, size, gl.FLOAT, false, stride, offset);
    gl.vertexAttribDivisor(location, divisor);
  }

  // One VAO per leaf shape. A VAO remembers how both buffers are laid out, so drawing later is one bind.
  //   Buffer 1: the shape (mesh), shared by every leaf. 3 floats per vertex: x, y, along,
  //             so the "stride" (bytes from one vertex to the next) is 12. Divisor 0: once per vertex.
  //   Buffer 2: the per-leaf data. Each leaf's 7 floats sit side by side: stride 7 * 4 = 28 bytes.
  //             aLeaf reads floats 0 to 3 as a vec4, aFade float 4 (byte 16), aTint float 5 (byte 20).
  //             Divisor 1, the key line for instancing: move to the next leaf's values once per leaf
  //             (instance), instead of once per vertex.
  function leafVao(mesh) {
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const shapeBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, shapeBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, mesh.vertices, gl.STATIC_DRAW);   // STATIC = never changes
    const vs = FLOATS_PER_VERTEX * 4;
    attribute(aPosition, 2, vs, 0, 0);
    attribute(aAlong, 1, vs, 8, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, leafBuffer);
    const ls = FLOATS_PER_LEAF * 4;
    attribute(aLeaf, 4, ls, 0, 1);
    attribute(aFade, 1, ls, 16, 1);
    attribute(aTint, 1, ls, 20, 1);
    gl.bindVertexArray(null);
    return { vao, count: mesh.count };
  }

  // Contribution 4: one Bézier mesh per quality level (Low / Medium / High / Ultra). All share leafBuffer.
  // High (12 segments, 26 vertices) is the historical default. Switching quality only rebinds VAOs.
  const leafShapes = Object.create(null);
  for (const name of LOD_ORDER) {
    const q = LOD_QUALITIES[name];
    leafShapes[name] = leafVao(buildLeafMesh(LEAF_WIDTH, LEAF_HEIGHT, q.segments));
  }
  let leafQuality = LOD_DEFAULT;
  let leafShape = leafShapes[leafQuality];
  // Step 10a gray-box rectangle (G key): 4 corners, unchanged by LOD.
  const rectShape = leafVao(buildRectMesh());
  let grayBox = false;


  // ---------- The ground (step 10b): baked once into a texture, drawn as one square every frame ----------
  const bakeProgram = createProgram(gl, groundBakeVertex, groundBakeFragment);
  const bCorner = gl.getAttribLocation(bakeProgram, 'aCorner');
  const bSize = gl.getUniformLocation(bakeProgram, 'uSize');
  const bWorld = gl.getUniformLocation(bakeProgram, 'uWorld');
  const bPerm = gl.getUniformLocation(bakeProgram, 'uPerm');
  const groundProgram = createProgram(gl, groundVertex, groundFragment);
  const gCorner = gl.getAttribLocation(groundProgram, 'aCorner');
  const gProjection = gl.getUniformLocation(groundProgram, 'uProjection');
  const gHalfWorld = gl.getUniformLocation(groundProgram, 'uHalfWorld');
  const gGround = gl.getUniformLocation(groundProgram, 'uGround');

  // One square, corners -1 to 1 in triangle strip order, used by both ground programs.
  const groundSquare = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, groundSquare);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  function squareVao(location) {
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, groundSquare);
    gl.enableVertexAttribArray(location);
    gl.vertexAttribPointer(location, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
    return vao;
  }
  const bakeVao = squareVao(bCorner);
  const groundVao = squareVao(gCorner);

  const permTexture = createNoiseTexture(gl, noiseTable(GROUND_SEED));
  let groundTexture = null;       // the baked ground, made on the first frame that needs it
  let groundFramebuffer = null;   // draws into groundTexture instead of onto the screen
  let bakedWidth = 0;             // the size it was baked for, in pixels
  let bakedHeight = 0;
  let bakes = 0;                  // how many times it was baked (the tests check it is not every frame)
  let groundFailed = false;       // the GPU could not draw into the texture: use the flat ground instead

  // Make sure the ground texture is baked for a world that is width x height pixels on screen.
  // Bakes only when that size changed. Returns false if baking is impossible on this GPU.
  function bakeGround(width, height) {
    if (groundFailed) {
      return false;
    }
    const maxSize = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    const w = Math.min(maxSize, Math.max(1, Math.round(width)));
    const h = Math.min(maxSize, Math.max(1, Math.round(height)));
    if (groundTexture && w === bakedWidth && h === bakedHeight) {
      return true;   // already baked at this size
    }
    if (!groundTexture) {
      groundTexture = gl.createTexture();
      groundFramebuffer = gl.createFramebuffer();
    }
    // (Re)size the texture: RGBA, 1 byte per channel, no starting data (null).
    gl.bindTexture(gl.TEXTURE_2D, groundTexture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    // LINEAR: blend the 4 nearest texels if the square is drawn a little off the pixel grid.
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, null);

    // Point the framebuffer at the texture: from now on, drawing while it is bound fills the texture.
    gl.bindFramebuffer(gl.FRAMEBUFFER, groundFramebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, groundTexture, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      groundFailed = true;
      console.warn('Could not bake the ground texture; drawing a flat ground instead.');
      return false;
    }

    // Draw the bake square over the whole texture, one fragment per texel.
    gl.viewport(0, 0, w, h);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.BLEND);
    gl.useProgram(bakeProgram);
    gl.uniform2f(bSize, w, h);
    gl.uniform2f(bWorld, WORLD_WIDTH, WORLD_HEIGHT);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, permTexture);
    gl.uniform1i(bPerm, 0);   // the sampler reads texture unit 0
    gl.bindVertexArray(bakeVao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindVertexArray(null);

    // Back to drawing on the screen.
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, canvas.width, canvas.height);
    bakedWidth = w;
    bakedHeight = h;
    bakes++;
    return true;
  }

  // Draw the baked ground on the world rectangle.
  function drawGround(proj) {
    gl.useProgram(groundProgram);
    gl.uniformMatrix3fv(gProjection, false, proj);
    gl.uniform2f(gHalfWorld, WORLD_WIDTH / 2, WORLD_HEIGHT / 2);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, groundTexture);
    gl.uniform1i(gGround, 0);
    gl.bindVertexArray(groundVao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindVertexArray(null);
  }

  // ---------- The void (step 7): a dark disc and a faint ring, drawn with their own small shader ----------
  // One square that covers the ring, drawn as 2 triangles. The fragment shader decides, pixel by pixel,
  // whether the pixel is in the disc, on the ring, or neither (then it draws nothing there).
  const voidProgram = createProgram(gl, voidVertex, voidFragment);
  const vCorner = gl.getAttribLocation(voidProgram, 'aCorner');
  const vProjection = gl.getUniformLocation(voidProgram, 'uProjection');
  const vCenter = gl.getUniformLocation(voidProgram, 'uCenter');
  const vHalfSize = gl.getUniformLocation(voidProgram, 'uHalfSize');
  const vDiscRadius = gl.getUniformLocation(voidProgram, 'uDiscRadius');
  const vRingRadius = gl.getUniformLocation(voidProgram, 'uRingRadius');
  // Step 10d: the swirl's time, glow, and the textures it reads (the baked lawn and the noise table).
  const vGrayBox = gl.getUniformLocation(voidProgram, 'uGrayBox');
  const vTime = gl.getUniformLocation(voidProgram, 'uTime');
  const vGlow = gl.getUniformLocation(voidProgram, 'uGlow');
  const vGround = gl.getUniformLocation(voidProgram, 'uGround');
  const vHasGround = gl.getUniformLocation(voidProgram, 'uHasGround');
  const vWorld = gl.getUniformLocation(voidProgram, 'uWorld');
  const vPerm = gl.getUniformLocation(voidProgram, 'uPerm');

  const voidVao = gl.createVertexArray();
  gl.bindVertexArray(voidVao);
  const voidBuffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, voidBuffer);
  // A square from -1 to 1, in triangle strip order. The vertex shader scales it to the void's size.
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(vCorner);
  gl.vertexAttribPointer(vCorner, 2, gl.FLOAT, false, 0, 0);
  gl.bindVertexArray(null);

  let voidSettings = null;   // null = do not draw the void (the default, so older tests see only ground)

  // Show the void at (x, y) with a dark disc of discRadius and a ring at ringRadius (world units),
  // or hide it with null. Any missing or bad number hides it instead of drawing something broken.
  // Step 10d: also time (game seconds, for the swirl) and glow (0 to 1, after captures); missing or bad
  // values count as 0, and glow is kept in [0, 1].
  function setVoid(settings) {
    const ok = settings && isNumber(settings.x) && isNumber(settings.y)
      && isNumber(settings.discRadius) && settings.discRadius >= 0
      && isNumber(settings.ringRadius) && settings.ringRadius >= 0;
    voidSettings = ok
      ? {
        x: settings.x,
        y: settings.y,
        discRadius: settings.discRadius,
        ringRadius: settings.ringRadius,
        time: isNumber(settings.time) ? settings.time : 0,
        glow: isNumber(settings.glow) ? Math.min(1, Math.max(0, settings.glow)) : 0,
      }
      : null;
  }

  function drawVoid(proj) {
    if (!voidSettings) {
      return;
    }
    const v = voidSettings;
    // Half the square's size: big enough for the ring plus its soft edge (4 world units).
    const halfSize = Math.max(v.discRadius, v.ringRadius) + 4;
    gl.useProgram(voidProgram);
    gl.uniformMatrix3fv(vProjection, false, proj);
    gl.uniform2f(vCenter, v.x, v.y);
    gl.uniform1f(vHalfSize, halfSize);
    gl.uniform1f(vDiscRadius, v.discRadius);
    gl.uniform1f(vRingRadius, v.ringRadius);
    gl.uniform1f(vGrayBox, grayBox ? 1 : 0);
    gl.uniform1f(vTime, v.time);
    gl.uniform1f(vGlow, v.glow);
    gl.uniform2f(vWorld, WORLD_WIDTH, WORLD_HEIGHT);
    // Texture unit 0: the baked lawn (if there is one); unit 1: the noise table for the wobble.
    const hasGround = Boolean(groundTexture) && !groundFailed && bakedWidth > 0;
    gl.uniform1f(vHasGround, hasGround ? 1 : 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, hasGround ? groundTexture : null);
    gl.uniform1i(vGround, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, permTexture);
    gl.uniform1i(vPerm, 1);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindVertexArray(voidVao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindVertexArray(null);
  }

  let leafCount = 0;          // how many leaves are packed in leafData
  let warnedTooMany = false;  // warn only once if someone asks for more than MAX_LEAVES

  // ---------- Obstacles and debug rings (step 9): one circle program, instanced ----------
  const circleProgram = createProgram(gl, circleVertex, circleFragment);
  const cCorner = gl.getAttribLocation(circleProgram, 'aCorner');
  const cCircle = gl.getAttribLocation(circleProgram, 'aCircle');
  const cProjection = gl.getUniformLocation(circleProgram, 'uProjection');
  const cLeafRadius = gl.getUniformLocation(circleProgram, 'uLeafRadius');
  const cOutline = gl.getUniformLocation(circleProgram, 'uOutline');
  const cOutlineColor = gl.getUniformLocation(circleProgram, 'uOutlineColor');
  const cLighting = gl.getUniformLocation(circleProgram, 'uLighting');
  const cLight = gl.getUniformLocation(circleProgram, 'uLight');

  // The square every circle is drawn in (-1 to 1, triangle strip), shared by both VAOs below.
  const squareBuffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, squareBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);

  // Obstacle data: 4 floats each (x, y, radius, kind). Obstacles rarely change, so they are only
  // uploaded when setObstacles is called, not every frame.
  const MAX_OBSTACLES = 64;
  const obstacleData = new Float32Array(MAX_OBSTACLES * 4);
  const obstacleBuffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, obstacleBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, obstacleData.byteLength, gl.DYNAMIC_DRAW);
  let obstacleCount = 0;

  // VAO 1: circles from the obstacle buffer.
  const obstacleVao = gl.createVertexArray();
  gl.bindVertexArray(obstacleVao);
  gl.bindBuffer(gl.ARRAY_BUFFER, squareBuffer);
  gl.enableVertexAttribArray(cCorner);
  gl.vertexAttribPointer(cCorner, 2, gl.FLOAT, false, 0, 0);
  gl.bindBuffer(gl.ARRAY_BUFFER, obstacleBuffer);
  gl.enableVertexAttribArray(cCircle);
  gl.vertexAttribPointer(cCircle, 4, gl.FLOAT, false, 0, 0);
  gl.vertexAttribDivisor(cCircle, 1);

  // VAO 2: debug rings for the leaves, read straight from the leaf buffer (no copy):
  // the first 4 of each leaf's 7 floats are (x, y, angle, scale); the shader uses x, y and scale.
  const leafRingVao = gl.createVertexArray();
  gl.bindVertexArray(leafRingVao);
  gl.bindBuffer(gl.ARRAY_BUFFER, squareBuffer);
  gl.enableVertexAttribArray(cCorner);
  gl.vertexAttribPointer(cCorner, 2, gl.FLOAT, false, 0, 0);
  gl.bindBuffer(gl.ARRAY_BUFFER, leafBuffer);
  gl.enableVertexAttribArray(cCircle);
  gl.vertexAttribPointer(cCircle, 4, gl.FLOAT, false, FLOATS_PER_LEAF * 4, 0);
  gl.vertexAttribDivisor(cCircle, 1);
  gl.bindVertexArray(null);

  let debug = false;

  // Obstacles to draw: [{ x, y, radius, kind: 'rock' | 'trunk' }]. Broken entries are skipped.
  function setObstacles(obstacles) {
    obstacleCount = 0;
    if (Array.isArray(obstacles)) {
      for (const o of obstacles) {
        if (obstacleCount >= MAX_OBSTACLES) {
          break;
        }
        if (o && isNumber(o.x) && isNumber(o.y) && isNumber(o.radius) && o.radius > 0) {
          const i = obstacleCount * 4;
          obstacleData[i] = o.x;
          obstacleData[i + 1] = o.y;
          obstacleData[i + 2] = o.radius;
          obstacleData[i + 3] = o.kind === 'trunk' ? 1 : 0;
          obstacleCount++;
        }
      }
    }
    if (obstacleCount > 0) {
      gl.bindBuffer(gl.ARRAY_BUFFER, obstacleBuffer);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, obstacleData, 0, obstacleCount * 4);
    }
  }

  // Debug view on or off: outlines of every obstacle's collision circle and every leaf's.
  function setDebug(on) {
    debug = Boolean(on);
  }

  // Gray-box look on or off (G key): orange rectangles as in steps 2 to 9, or the step 10a leaves.
  function setGrayBox(on) {
    grayBox = Boolean(on);
  }

  // ---------- Lighting and soft shadows (step 10c) ----------
  let lighting = true;                  // L key: lighting and shadows on or off
  let light = new Float32Array(lightVector(SUN_BEARING, SUN_ELEVATION));
  let sunBearing = SUN_BEARING;
  let sunElevation = SUN_ELEVATION;
  let shadowStrength = SHADOW_STRENGTH;
  let shadowBlur = SHADOW_BLUR;
  let weights = gaussianWeights(SHADOW_TAPS, SHADOW_BLUR);

  // Lighting is used when it is on and the gray-box look (G) is off.
  function lit() {
    return lighting && !grayBox;
  }

  function setLighting(on) {
    lighting = Boolean(on);
  }

  function setNormalMapping(on) {
    normalMapping = Boolean(on);
  }

  function setBumpStrength(value) {
    if (Number.isFinite(value)) {
      bumpStrength = Math.min(2, Math.max(0, value));
    }
  }

  function setGlossMapping(on) {
    glossMapping = Boolean(on);
  }

  function setShininess(value) {
    if (Number.isFinite(value)) {
      shininess = Math.min(128, Math.max(1, value));
    }
  }

  function setSpecularStrength(value) {
    if (Number.isFinite(value)) {
      specularStrength = Math.min(1, Math.max(0, value));
    }
  }

  // Change the sun and the shadows: { bearing, elevation, strength, blur } (any of them).
  // Missing or broken values keep the current ones; strength is kept in [0, 1] and blur in [0, 8].
  function setLight(settings) {
    if (!settings) {
      return;
    }
    if (isNumber(settings.bearing)) sunBearing = settings.bearing;
    if (isNumber(settings.elevation)) sunElevation = settings.elevation;
    light = new Float32Array(lightVector(sunBearing, sunElevation));
    if (isNumber(settings.strength)) shadowStrength = Math.min(1, Math.max(0, settings.strength));
    if (isNumber(settings.blur)) {
      const blur = Math.min(8, Math.max(0, settings.blur));
      if (blur !== shadowBlur) {
        shadowBlur = blur;
        weights = gaussianWeights(SHADOW_TAPS, shadowBlur);   // only worked out again when it changes
      }
    }
  }

  // Shadow casters: the leaf mesh, moved by each leaf's height. Its own VAO, because this program's
  // attribute locations are not the leaf program's. Contribution 4: one shadow VAO per LOD level,
  // sharing the same instance buffer as the visible leaves.
  const leafShadowProgram = createProgram(gl, leafShadowVertex, leafShadowFragment);
  const lsProjection = gl.getUniformLocation(leafShadowProgram, 'uProjection');
  const lsShadowDir = gl.getUniformLocation(leafShadowProgram, 'uShadowDir');
  const lsPosition = gl.getAttribLocation(leafShadowProgram, 'aPosition');
  const lsLeaf = gl.getAttribLocation(leafShadowProgram, 'aLeaf');
  const lsFade = gl.getAttribLocation(leafShadowProgram, 'aFade');
  const lsHeight = gl.getAttribLocation(leafShadowProgram, 'aHeight');
  function leafShadowShape(mesh) {
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const meshBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, meshBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, mesh.vertices, gl.STATIC_DRAW);
    attribute(lsPosition, 2, FLOATS_PER_VERTEX * 4, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, leafBuffer);
    const ls = FLOATS_PER_LEAF * 4;
    attribute(lsLeaf, 4, ls, 0, 1);
    attribute(lsFade, 1, ls, 16, 1);
    attribute(lsHeight, 1, ls, 24, 1);   // the 7th float
    gl.bindVertexArray(null);
    return { vao, count: mesh.count };
  }
  const leafShadowShapes = Object.create(null);
  for (const name of LOD_ORDER) {
    const q = LOD_QUALITIES[name];
    leafShadowShapes[name] = leafShadowShape(buildLeafMesh(LEAF_WIDTH, LEAF_HEIGHT, q.segments));
  }
  let leafShadowShapeActive = leafShadowShapes[leafQuality];

  // Select the leaf + shadow mesh for a quality level. Invalid names fall back to High.
  // Does not recreate GPU buffers — only swaps which prebuilt VAO is drawn.
  function setLeafQuality(quality) {
    const q = normalizeQuality(quality);
    leafQuality = q;
    leafShape = leafShapes[q];
    leafShadowShapeActive = leafShadowShapes[q];
    return q;
  }

  function getLeafQuality() {
    return leafQuality;
  }

  function leafMeshStats() {
    return qualityStats(leafQuality);
  }

  // Shadow casters: obstacles as capsules, from the obstacle buffer.
  const obstacleShadowProgram = createProgram(gl, obstacleShadowVertex, obstacleShadowFragment);
  const osProjection = gl.getUniformLocation(obstacleShadowProgram, 'uProjection');
  const osShadowDir = gl.getUniformLocation(obstacleShadowProgram, 'uShadowDir');
  const osRockHeight = gl.getUniformLocation(obstacleShadowProgram, 'uRockHeight');
  const osTrunkHeight = gl.getUniformLocation(obstacleShadowProgram, 'uTrunkHeight');
  const obstacleShadowVao = gl.createVertexArray();
  gl.bindVertexArray(obstacleShadowVao);
  gl.bindBuffer(gl.ARRAY_BUFFER, squareBuffer);
  attribute(gl.getAttribLocation(obstacleShadowProgram, 'aCorner'), 2, 0, 0, 0);
  gl.bindBuffer(gl.ARRAY_BUFFER, obstacleBuffer);
  attribute(gl.getAttribLocation(obstacleShadowProgram, 'aCircle'), 4, 0, 0, 1);
  gl.bindVertexArray(null);

  // Blur and composite: full-screen squares (the ground bake's vertex shader just passes corners through).
  const blurProgram = createProgram(gl, groundBakeVertex, blurFragment);
  const blSource = gl.getUniformLocation(blurProgram, 'uSource');
  const blSize = gl.getUniformLocation(blurProgram, 'uSize');
  const blStep = gl.getUniformLocation(blurProgram, 'uStep');
  const blWeights = gl.getUniformLocation(blurProgram, 'uWeights');
  const compositeProgram = createProgram(gl, groundBakeVertex, shadowCompositeFragment);
  const coShadow = gl.getUniformLocation(compositeProgram, 'uShadow');
  const coCanvas = gl.getUniformLocation(compositeProgram, 'uCanvas');
  const coColor = gl.getUniformLocation(compositeProgram, 'uShadowColor');
  const coStrength = gl.getUniformLocation(compositeProgram, 'uStrength');
  const blurVao = squareVao(gl.getAttribLocation(blurProgram, 'aCorner'));
  const compositeVao = squareVao(gl.getAttribLocation(compositeProgram, 'aCorner'));

  // The shadow buffer: two half-size textures, A and B, each with a framebuffer. Casters are drawn into
  // A, blurred across into B, then down back into A, which the composite reads.
  const shadowTex = [null, null];
  const shadowFbo = [null, null];
  let shadowWidth = 0;
  let shadowHeight = 0;
  let shadowBuildCount = 0;     // how many times the buffer was (re)made (the tests check it is rare)
  let shadowFailed = false;     // the GPU could not draw into it: no shadows, everything else still works

  // Make sure the shadow buffer exists at half the canvas size. Remakes it only when that size changed.
  function ensureShadowBuffer() {
    if (shadowFailed) {
      return false;
    }
    const w = Math.max(1, Math.ceil(canvas.width / 2));
    const h = Math.max(1, Math.ceil(canvas.height / 2));
    if (shadowTex[0] && w === shadowWidth && h === shadowHeight) {
      return true;
    }
    for (let i = 0; i < 2; i++) {
      if (!shadowTex[i]) {
        shadowTex[i] = gl.createTexture();
        shadowFbo[i] = gl.createFramebuffer();
      }
      gl.bindTexture(gl.TEXTURE_2D, shadowTex[i]);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      // LINEAR: the composite stretches the half-size texture over the full screen smoothly. The blur reads
      // texel centers exactly, so blending neighbours there changes nothing.
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.bindFramebuffer(gl.FRAMEBUFFER, shadowFbo[i]);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, shadowTex[i], 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        shadowFailed = true;
        console.warn('Could not make the shadow buffer; drawing without shadows.');
        return false;
      }
    }
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    shadowWidth = w;
    shadowHeight = h;
    shadowBuildCount++;
    return true;
  }

  // Steps 1 and 2 of the shadows: draw the casters into A, then blur A -> B -> A.
  // Called before anything is drawn on the screen, because it changes the framebuffer and viewport.
  function buildShadows(proj) {
    if (!ensureShadowBuffer()) {
      return false;
    }
    const dir = shadowOffset(1, Array.from(light));   // shadow movement per unit of height
    gl.disable(gl.SCISSOR_TEST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, shadowFbo[0]);
    gl.viewport(0, 0, shadowWidth, shadowHeight);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    // MAX blending: each texel keeps the strongest coverage of anything drawn on it, so overlapping
    // shadows never add up to something darker than one shadow.
    gl.enable(gl.BLEND);
    gl.blendEquation(gl.MAX);
    gl.blendFunc(gl.ONE, gl.ONE);
    if (leafCount > 0) {
      gl.useProgram(leafShadowProgram);
      gl.uniformMatrix3fv(lsProjection, false, proj);
      gl.uniform2f(lsShadowDir, dir[0], dir[1]);
      gl.bindVertexArray(leafShadowShapeActive.vao);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, leafShadowShapeActive.count, leafCount);
    }
    if (obstacleCount > 0) {
      gl.useProgram(obstacleShadowProgram);
      gl.uniformMatrix3fv(osProjection, false, proj);
      gl.uniform2f(osShadowDir, dir[0], dir[1]);
      gl.uniform1f(osRockHeight, ROCK_HEIGHT);
      gl.uniform1f(osTrunkHeight, TRUNK_HEIGHT);
      gl.bindVertexArray(obstacleShadowVao);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, obstacleCount);
    }
    gl.blendEquation(gl.FUNC_ADD);   // back to normal blending
    gl.disable(gl.BLEND);

    // Blur: A -> B across, then B -> A down.
    gl.useProgram(blurProgram);
    gl.uniform2f(blSize, shadowWidth, shadowHeight);
    gl.uniform1fv(blWeights, weights);
    gl.uniform1i(blSource, 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindVertexArray(blurVao);
    const passes = [[0, 1, 1 / shadowWidth, 0], [1, 0, 0, 1 / shadowHeight]];
    for (const [from, to, sx, sy] of passes) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, shadowFbo[to]);
      gl.bindTexture(gl.TEXTURE_2D, shadowTex[from]);
      gl.uniform2f(blStep, sx, sy);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
    gl.bindVertexArray(null);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, canvas.width, canvas.height);
    return true;
  }

  // ---------- The wind visualizer (step 10e): arrows (V) and streaks, one instanced call each ----------
  // Arrow mesh: 4 floats per vertex (t, offsetX, offsetY, isHead), 9 vertices = 3 triangles:
  // the shaft (2 triangles, 2.4 units wide, ending where the head starts) and the head (8 long, 9 wide).
  const ARROW_MESH = new Float32Array([
    0, 0, -1.2, 0,   1, -8, -1.2, 0,   1, -8, 1.2, 0,    // shaft, first half
    0, 0, -1.2, 0,   1, -8, 1.2, 0,    0, 0, 1.2, 0,     // shaft, second half
    1, -8, -4.5, 1,  1, 0, 0, 1,       1, -8, 4.5, 1,    // head
  ]);
  const MAX_ARROWS = 1024;
  const MAX_STREAKS = 5000;
  const arrowProgram = createProgram(gl, arrowVertex, arrowFragment);
  const arProjection = gl.getUniformLocation(arrowProgram, 'uProjection');
  const arrowData = new Float32Array(MAX_ARROWS * 4);
  const arrowBuffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, arrowBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, arrowData.byteLength, gl.DYNAMIC_DRAW);
  const arrowVao = gl.createVertexArray();
  gl.bindVertexArray(arrowVao);
  const arrowMeshBuffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, arrowMeshBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, ARROW_MESH, gl.STATIC_DRAW);
  attribute(gl.getAttribLocation(arrowProgram, 'aShape'), 4, 16, 0, 0);
  gl.bindBuffer(gl.ARRAY_BUFFER, arrowBuffer);
  attribute(gl.getAttribLocation(arrowProgram, 'aArrow'), 4, 16, 0, 1);
  gl.bindVertexArray(null);
  let arrowCount = 0;

  const streakProgram = createProgram(gl, streakVertex, streakFragment);
  const stProjection = gl.getUniformLocation(streakProgram, 'uProjection');
  const streakData = new Float32Array(MAX_STREAKS * 5);
  const streakBuffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, streakBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, streakData.byteLength, gl.DYNAMIC_DRAW);
  const streakVao = gl.createVertexArray();
  gl.bindVertexArray(streakVao);
  gl.bindBuffer(gl.ARRAY_BUFFER, squareBuffer);
  attribute(gl.getAttribLocation(streakProgram, 'aCorner'), 2, 0, 0, 0);
  gl.bindBuffer(gl.ARRAY_BUFFER, streakBuffer);
  attribute(gl.getAttribLocation(streakProgram, 'aStreak'), 4, 20, 0, 1);
  attribute(gl.getAttribLocation(streakProgram, 'aOpacity'), 1, 20, 16, 1);
  gl.bindVertexArray(null);
  let streakCount = 0;

  // Copy `count` records of `size` floats from source into target, skipping any with a broken number
  // (and, if skipIfZero is given, any whose float at that index is 0 or less: an arrow with no length,
  // an invisible streak). Returns how many were kept. Bad input keeps nothing.
  function copyRecords(input, size, target, max, skipIfZero) {
    if (!input || !(input.data instanceof Float32Array) || !isNumber(input.count)) {
      return 0;
    }
    const n = Math.min(Math.floor(input.count), Math.floor(input.data.length / size), max);
    let kept = 0;
    for (let i = 0; i < n; i++) {
      const o = i * size;
      let ok = input.data[o + skipIfZero] > 0;
      for (let k = 0; k < size && ok; k++) ok = isNumber(input.data[o + k]);
      if (!ok) continue;
      for (let k = 0; k < size; k++) target[kept * size + k] = input.data[o + k];
      kept++;
    }
    return kept;
  }

  // Arrows to draw: { data, count } from sampleWindField (x, y, angle, length each), or null for none.
  function setArrows(field) {
    arrowCount = copyRecords(field, 4, arrowData, MAX_ARROWS, 3);
    if (arrowCount > 0) {
      gl.bindBuffer(gl.ARRAY_BUFFER, arrowBuffer);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, arrowData, 0, arrowCount * 4);
    }
  }

  // Streaks to draw: { data, count } from packStreaks (x, y, angle, length, opacity each), or null.
  function setStreaks(streaks) {
    streakCount = copyRecords(streaks, 5, streakData, MAX_STREAKS, 4);
    if (streakCount > 0) {
      gl.bindBuffer(gl.ARRAY_BUFFER, streakBuffer);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, streakData, 0, streakCount * 5);
    }
  }

  // Streaks, then arrows, over the leaves and obstacles (not in the gray-box look).
  function drawWindView(proj) {
    if (grayBox) {
      return;
    }
    if (streakCount > 0) {
      gl.useProgram(streakProgram);
      gl.uniformMatrix3fv(stProjection, false, proj);
      gl.bindVertexArray(streakVao);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, streakCount);
    }
    if (arrowCount > 0) {
      gl.useProgram(arrowProgram);
      gl.uniformMatrix3fv(arProjection, false, proj);
      gl.bindVertexArray(arrowVao);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 9, arrowCount);
    }
    gl.bindVertexArray(null);
  }

  // Step 3 of the shadows: lay the blurred shadow over the ground (normal blending is on by then).
  function drawShadowComposite() {
    gl.useProgram(compositeProgram);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, shadowTex[0]);
    gl.uniform1i(coShadow, 0);
    gl.uniform2f(coCanvas, canvas.width, canvas.height);
    gl.uniform3f(coColor, 0.05, 0.04, 0.08);   // a dark blue-brown, warmer than plain black
    gl.uniform1f(coStrength, shadowStrength);
    gl.bindVertexArray(compositeVao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindVertexArray(null);
    gl.bindTexture(gl.TEXTURE_2D, null);
  }

  // Filled obstacles. Called after the leaves are drawn.
  function drawCircles(proj) {
    if (obstacleCount === 0) {
      return;
    }
    gl.useProgram(circleProgram);
    gl.uniformMatrix3fv(cProjection, false, proj);
    gl.bindVertexArray(obstacleVao);
    gl.uniform1f(cLeafRadius, 0);
    gl.uniform1f(cOutline, 0);
    gl.uniform1f(cLighting, lit() ? 1 : 0);
    gl.uniform3fv(cLight, light);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, obstacleCount);
    gl.bindVertexArray(null);
  }

  // Debug view (D): the collision circles of the obstacles and the leaves, drawn last of all.
  function drawDebugRings(proj) {
    if (!debug || (obstacleCount === 0 && leafCount === 0)) {
      return;
    }
    gl.useProgram(circleProgram);
    gl.uniformMatrix3fv(cProjection, false, proj);
    if (obstacleCount > 0) {
      gl.bindVertexArray(obstacleVao);
      gl.uniform1f(cLeafRadius, 0);
      gl.uniform1f(cOutline, 1);
      gl.uniform4f(cOutlineColor, 0.35, 0.9, 1.0, 0.9);   // cyan: obstacle collision circles
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, obstacleCount);
    }
    if (leafCount > 0) {
      gl.bindVertexArray(leafRingVao);
      gl.uniform1f(cLeafRadius, LEAF_RADIUS);
      gl.uniform1f(cOutline, 1);
      gl.uniform4f(cOutlineColor, 1.0, 1.0, 1.0, 0.55);   // white: leaf collision circles
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, leafCount);
    }
    gl.bindVertexArray(null);
  }

  // Give the renderer the leaves to draw. The values are copied right away, so changing the
  // leaves afterwards has no effect until setLeaves is called again (the game loop does it every frame).
  function setLeaves(leaves) {
    leafCount = packLeaves(leaves, leafData);
    if (Array.isArray(leaves) && leaves.length > MAX_LEAVES && !warnedTooMany) {
      warnedTooMany = true;
      console.warn(`Only the first ${MAX_LEAVES} of ${leaves.length} leaves are drawn (MAX_LEAVES).`);
    }
  }

  // ---------- Leaf density heatmap (Contribution 3) ----------
  const heatmapProgram = createProgram(gl, heatmapVertex, heatmapFragment);
  const hmCorner = gl.getAttribLocation(heatmapProgram, 'aCorner');
  const hmProjection = gl.getUniformLocation(heatmapProgram, 'uProjection');
  const hmHalfWorld = gl.getUniformLocation(heatmapProgram, 'uHalfWorld');
  const hmDensity = gl.getUniformLocation(heatmapProgram, 'uDensity');
  const hmCellSize = gl.getUniformLocation(heatmapProgram, 'uCellSize');
  const hmGridSize = gl.getUniformLocation(heatmapProgram, 'uGridSize');
  const hmOpacity = gl.getUniformLocation(heatmapProgram, 'uOpacity');
  const heatmapVao = squareVao(hmCorner);

  const densityTexture = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, densityTexture);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.texImage2D(
    gl.TEXTURE_2D, 0, gl.R8, HEATMAP_COLS, HEATMAP_ROWS, 0,
    gl.RED, gl.UNSIGNED_BYTE, null
  );
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.bindTexture(gl.TEXTURE_2D, null);

  let heatmapEnabled = false;
  let heatmapOpacity = 0.5;
  let heatmapSmooth = false;
  let heatmapHasData = false;

  function setHeatmapEnabled(on) {
    heatmapEnabled = Boolean(on);
  }

  function setHeatmapOpacity(value) {
    if (Number.isFinite(value)) {
      heatmapOpacity = Math.min(1, Math.max(0, value));
    }
  }

  function setHeatmapSmooth(on) {
    heatmapSmooth = Boolean(on);
    const filter = heatmapSmooth ? gl.LINEAR : gl.NEAREST;
    gl.bindTexture(gl.TEXTURE_2D, densityTexture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.bindTexture(gl.TEXTURE_2D, null);
  }

  // Upload packed density { width, height, data: Uint8Array }, or null to clear.
  function setHeatmapDensity(packed) {
    if (!packed || !(packed.data instanceof Uint8Array)) {
      heatmapHasData = false;
      return;
    }
    const w = packed.width | 0;
    const h = packed.height | 0;
    if (w !== HEATMAP_COLS || h !== HEATMAP_ROWS || packed.data.length < w * h) {
      heatmapHasData = false;
      return;
    }
    gl.bindTexture(gl.TEXTURE_2D, densityTexture);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texSubImage2D(
      gl.TEXTURE_2D, 0, 0, 0, w, h,
      gl.RED, gl.UNSIGNED_BYTE, packed.data
    );
    gl.bindTexture(gl.TEXTURE_2D, null);
    heatmapHasData = true;
  }

  function drawHeatmap(proj) {
    if (!heatmapEnabled || !heatmapHasData || grayBox) {
      return;
    }
    gl.useProgram(heatmapProgram);
    gl.uniformMatrix3fv(hmProjection, false, proj);
    gl.uniform2f(hmHalfWorld, WORLD_WIDTH / 2, WORLD_HEIGHT / 2);
    gl.uniform1f(hmCellSize, CROWD_CELL);
    gl.uniform2f(hmGridSize, HEATMAP_COLS, HEATMAP_ROWS);
    gl.uniform1f(hmOpacity, heatmapOpacity);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, densityTexture);
    gl.uniform1i(hmDensity, 0);
    gl.bindVertexArray(heatmapVao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindVertexArray(null);
    gl.bindTexture(gl.TEXTURE_2D, null);
  }

  // Match the canvas's real pixel size to the screen, so it stays sharp on high-resolution displays.
  function resize() {
    const dpr = window.devicePixelRatio || 1;
    const width = Math.round(canvas.clientWidth * dpr);
    const height = Math.round(canvas.clientHeight * dpr);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    gl.viewport(0, 0, canvas.width, canvas.height);
  }

  // ---------- GPU timing (step 11, for the benchmark) ----------
  // The CPU only hands the GPU a list of work; how long the GPU takes to draw it is invisible from
  // JavaScript. The EXT_disjoint_timer_query_webgl2 extension asks the GPU itself: a "query" wrapped around
  // a pass records how long the GPU spent on it. The answer arrives a few frames later, so finished
  // queries are collected at the start of each frame. If the GPU was interrupted meanwhile ("disjoint",
  // for example by power saving), those results are thrown away. Browsers without the extension report
  // { supported: false } and nothing else changes.
  const timerExt = gl.getExtension('EXT_disjoint_timer_query_webgl2');
  let gpuTiming = false;
  let frameId = 0;
  const queryPool = [];        // finished queries, reused instead of making new ones every frame
  const pending = [];          // { name, frame, query } waiting for the GPU's answer
  let gpuTotals = {};          // pass name -> { ms: total time, frames: how many frames it ran in, last }
  let gpuTimingRequested = false;   // asked for (true even if this browser cannot time the GPU)

  // GPU timing on or off. It only really runs if the browser has the extension.
  function setGpuTiming(on) {
    gpuTimingRequested = Boolean(on);
    gpuTiming = gpuTimingRequested && Boolean(timerExt);
  }

  // Run fn, timing it on the GPU under `name` if timing is on. Returns what fn returns.
  function timed(name, fn) {
    if (!gpuTiming) {
      return fn();
    }
    const query = queryPool.pop() || gl.createQuery();
    gl.beginQuery(timerExt.TIME_ELAPSED_EXT, query);
    try {
      return fn();
    } finally {
      // Always close the query, even if the pass threw: an open query would block every later one.
      gl.endQuery(timerExt.TIME_ELAPSED_EXT);
      pending.push({ name, frame: frameId, query });
    }
  }

  // Collect the answers that have arrived (oldest first: they finish in order).
  function collectGpuTimes() {
    if (!timerExt || pending.length === 0) {
      return;
    }
    const disjoint = gl.getParameter(timerExt.GPU_DISJOINT_EXT);
    while (pending.length > 0 && gl.getQueryParameter(pending[0].query, gl.QUERY_RESULT_AVAILABLE)) {
      const { name, frame, query } = pending.shift();
      if (!disjoint) {
        const ms = gl.getQueryParameter(query, gl.QUERY_RESULT) / 1e6;   // nanoseconds -> milliseconds
        const t = gpuTotals[name] || (gpuTotals[name] = { ms: 0, frames: 0, last: -1 });
        t.ms += ms;
        if (t.last !== frame) { t.frames++; t.last = frame; }
      }
      queryPool.push(query);
    }
    if (disjoint) {   // everything still waiting overlapped the interruption too
      for (const p of pending.splice(0)) queryPool.push(p.query);
    }
    while (pending.length > 300) queryPool.push(pending.shift().query);   // never let it grow without end
  }

  // The average GPU milliseconds per frame for each pass since the last reset.
  // gpuTimes(true) also starts over (the benchmark calls it after its warm-up).
  function gpuTimes(reset = false) {
    const passes = {};
    if (gpuTimingRequested && timerExt) {
      for (const [name, t] of Object.entries(gpuTotals)) {
        if (t.frames > 0) passes[name] = t.ms / t.frames;
      }
    }
    if (reset) gpuTotals = {};
    return { on: gpuTimingRequested, supported: Boolean(timerExt), passes };
  }

  function render() {
    // Step 11: if the browser has taken the GPU away (see contextloss.js), there is nothing to draw with.
    if (gl.isContextLost()) {
      return;
    }
    frameId++;
    collectGpuTimes();
    resize();
    const rect = worldRect(WORLD_WIDTH, WORLD_HEIGHT, canvas.width, canvas.height);
    const hasWorld = rect.width >= 1 && rect.height >= 1;

    // Step 10b: bake the ground texture first if needed (only on the first frame and after a resize),
    // because baking draws into the texture and changes the viewport, scissor, and blending.
    const texturedGround = hasWorld && !grayBox && bakeGround(rect.width, rect.height);

    // Send this frame's leaf data to the GPU now: both the shadow pass and the leaf pass read it.
    // Only the part in use is copied: bufferSubData(target, byte offset, source array, first element, count).
    if (leafCount > 0) {
      gl.bindBuffer(gl.ARRAY_BUFFER, leafBuffer);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, leafData, 0, leafCount * FLOATS_PER_LEAF);
    }

    // Step 10c: shadows are drawn offscreen first (only if something casts one), like the ground bake.
    const shadowProj = projection(WORLD_WIDTH, WORLD_HEIGHT, canvas.width, canvas.height);
    const shadows = hasWorld && lit() && (leafCount > 0 || obstacleCount > 0)
      && timed('shadows', () => buildShadows(shadowProj));

    // Paint the whole canvas with the bar color first.
    gl.disable(gl.SCISSOR_TEST);
    gl.clearColor(0.05, 0.035, 0.03, 1.0);   // near-black brown bars
    gl.clear(gl.COLOR_BUFFER_BIT);

    // Then paint the ground only inside the world's rectangle.
    // The scissor test limits clearing (and drawing) to a rectangle of pixels.
    if (!hasWorld) {
      return;   // canvas has no size (for example a minimized window): nothing to draw
    }
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(Math.round(rect.x), Math.round(rect.y), Math.round(rect.width), Math.round(rect.height));
    const proj = projection(WORLD_WIDTH, WORLD_HEIGHT, canvas.width, canvas.height);
    timed('ground', () => {
      if (texturedGround) {
        drawGround(proj);                        // step 10b: the baked lawn
      } else {
        gl.clearColor(0.11, 0.08, 0.06, 1.0);    // gray-box look (G): flat dark brown ground
        gl.clear(gl.COLOR_BUFFER_BIT);
      }
    });

    // Blending, so fading leaves (and the void's soft edges) mix with what is already drawn:
    //   color = source * sourceAlpha + destination * (1 - sourceAlpha)
    // The canvas's own alpha is kept at 1 (factors ZERO, ONE for alpha), otherwise the page would
    // show through the canvas wherever a leaf is half faded.
    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ZERO, gl.ONE);

    // The void first, so the leaves are drawn on top of it.
    timed('void', () => drawVoid(proj));

    // Then the shadows over the ground and the void, under the leaves and obstacles (step 10c).
    if (shadows) {
      timed('shadows', () => drawShadowComposite());
    }

    // Contribution 3: density heatmap under the leaves so piles stay readable.
    timed('heatmap', () => drawHeatmap(proj));

    if (leafCount > 0) {
      timed('leaves', () => drawLeaves(proj));
    }
    // Obstacles over the leaves (a leaf brushing a rock looks tucked under it), then the wind streaks and
    // arrows (step 10e), then the debug rings over everything.
    timed('obstacles', () => drawCircles(proj));
    timed('wind', () => drawWindView(proj));
    timed('debug', () => drawDebugRings(proj));
  }

  function drawLeaves(proj) {
    // (The leaf data was sent to the GPU at the start of render.)
    // Draw every leaf with ONE call. The scissor stays on, so a leaf can never be drawn over the bars.
    gl.useProgram(program);
    gl.uniformMatrix3fv(uProjection, false, proj);
    gl.uniform1f(uGrayBox, grayBox ? 1 : 0);
    gl.uniform1f(uLighting, lit() ? 1 : 0);
    gl.uniform3fv(uLight, light);
    // Bind the normal map to texture unit 2 and the gloss map to unit 3.
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, normalTexture);
    gl.uniform1i(uNormalMap, 2);
    gl.uniform1f(uBumpStrength, normalMapping ? bumpStrength : 0);

    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, glossTexture);
    gl.uniform1i(uGlossMap, 3);
    // Specular needs lighting; gray-box and L-off stay matte even if M is on.
    gl.uniform1f(uGlossMapping, lit() && glossMapping ? 1 : 0);
    gl.uniform1f(uShininess, shininess);
    gl.uniform1f(uSpecularStrength, specularStrength);

    // Restore texture unit 0 for the other render passes.
    gl.activeTexture(gl.TEXTURE0);
    const shape = grayBox ? rectShape : leafShape;
    gl.bindVertexArray(shape.vao);
    // The shape's vertices as one strip (24 triangles for the leaf, 2 for the rectangle),
    // repeated for leafCount leaves.
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, shape.count, leafCount);
    gl.bindVertexArray(null);
  }

  return {
    gl, render, setLeaves, setVoid, setObstacles, setDebug, setGrayBox, setLighting, setLight,
    setNormalMapping, setBumpStrength, setGlossMapping, setShininess, setSpecularStrength,
    setArrows, setStreaks, setGpuTiming, gpuTimes,
    setHeatmapEnabled, setHeatmapOpacity, setHeatmapSmooth, setHeatmapDensity,
    setLeafQuality, getLeafQuality, leafMeshStats,
    groundBakes: () => bakes,                // how many times the ground was baked (for tests)
    shadowBuilds: () => shadowBuildCount,    // how many times the shadow buffer was made (for tests)
  };
}
