// GLSL shader source code, kept in one place.
// Note: "#version 300 es" must be the very first characters of each shader string.

import {
  SHADOW_TAPS,
  VORTEX_ARMS,
  VORTEX_ARM_TWIST,
  VORTEX_SPIN,
  VORTEX_RADIUS,
  LEAF_HEIGHT,
} from './config.js';

// Step 10c: how strong the two kinds of light are. Ambient light reaches every surface the same;
// diffuse light (from the sun) depends on how much a surface faces the sun ("Lambert" lighting):
//   brightness = AMBIENT + DIFFUSE * max(0, normal . sunDirection)
// Dividing by the brightness of a flat surface (normal straight up) keeps flat things as bright as before,
// so lighting only changes surfaces that tilt toward or away from the sun.
const LIGHT_GLSL = `
const float AMBIENT = 0.45;
const float DIFFUSE = 0.55;
float lightFactor(vec3 n, vec3 sun) {
  float lambert = max(dot(n, sun), 0.0);
  return (AMBIENT + DIFFUSE * lambert) / (AMBIENT + DIFFUSE * max(sun.z, 0.0001));
}`;

// Vertex shader: runs once per corner of each leaf.
// With instancing, the GPU runs every vertex of the leaf mesh once for every leaf.
//   aPosition    one vertex of the leaf shape, relative to its own center, in world units.
//                Read once per vertex (the same mesh for every leaf).
//   aAlong       0 at the stem end, 1 at the tip (step 10a)
//   aLeaf        this leaf's data: x, y (position), z (angle in radians), w (scale).
//                Read once per leaf, because its "divisor" is 1 (see renderer.js).
//   aFade        this leaf's fade, 1 = solid, 0 = invisible (step 7). Also read once per leaf.
//   aTint        this leaf's color, 0 to 1 (step 10a). Also read once per leaf.
//   uProjection  3x3 matrix that turns world units into clip space (-1 to 1)
//   uGrayBox     1 = the gray-box look of steps 2 to 9 (G key), 0 = the step 10a look
//   vColor       this leaf's base color (palette color times a brightness), passed on to the fragment shader.
//                It is the same for the whole leaf, so it is worked out here, once per vertex (26 times
//                per leaf), instead of once per pixel in the fragment shader (hundreds of times per leaf).
export const leafVertex = `#version 300 es
in vec2 aPosition;
in float aAlong;
in vec4 aLeaf;
in float aFade;
in float aTint;
uniform mat3 uProjection;
uniform float uGrayBox;
flat out vec3 vColor;   // "flat": the same value for the whole leaf, not blended between corners
flat out float vFade;
flat out vec2 vRot;     // step 10c: cos and sin of the leaf's angle, to turn its pretend normal with it
out float vY;           // not flat: blended across each triangle. The leaf's own y (scale 1, before turning)
out float vHalfWidth;   // half the leaf's width at this point: |y| at each vertex, since every vertex is on the edge
out float vAlong;

// Turn a whole number into a well-mixed number in [0, 1]. This is the "PCG hash":
// multiply, add, and shift the bits so that neighbouring inputs give unrelated outputs.
float hash01(uint n) {
  uint h = n * 747796405u + 2891336453u;
  h = ((h >> ((h >> 28u) + 4u)) ^ h) * 277803737u;
  h = (h >> 22u) ^ h;
  return float(h) / 4294967295.0;   // divide by 2^32 - 1
}

// Autumn palette (step 10a): 5 colors at tint 0, 0.25, 0.5, 0.75, 1, blended in a straight line between
// neighbours, so every tint gives its own color.
vec3 palette(float t) {
  vec3 crimson   = vec3(0.62, 0.11, 0.09);
  vec3 redOrange = vec3(0.80, 0.26, 0.08);
  vec3 orange    = vec3(0.88, 0.46, 0.10);
  vec3 gold      = vec3(0.90, 0.68, 0.20);
  vec3 brown     = vec3(0.52, 0.31, 0.15);
  float s = clamp(t, 0.0, 1.0) * 4.0;   // 0 to 4: which pair of colors, and how far between them
  if (s < 1.0) return mix(crimson, redOrange, s);
  if (s < 2.0) return mix(redOrange, orange, s - 1.0);
  if (s < 3.0) return mix(orange, gold, s - 2.0);
  return mix(gold, brown, s - 3.0);
}

void main() {
  // 1. Scale the corner around the leaf's center.
  vec2 p = aPosition * aLeaf.w;

  // 2. Rotate it. Positive angles turn counterclockwise.
  float c = cos(aLeaf.z);
  float s = sin(aLeaf.z);
  vec2 rotated = vec2(p.x * c - p.y * s, p.x * s + p.y * c);

  // 3. Move it to the leaf's position in the world.
  vec2 world = rotated + aLeaf.xy;

  // 4. World units to clip space. The 1.0 makes the matrix's translation column apply.
  vec3 clip = uProjection * vec3(world, 1.0);
  gl_Position = vec4(clip.xy, 0.0, 1.0);

  // 5. Color. Gray-box: base orange, brightness 0.85 to 1.15 from this leaf's instance number
  //    (0, 1, 2, ...), as in step 4. Step 10a: the palette color for the leaf's own tint, brightness
  //    0.92 to 1.08 from the tint too, so both move with the leaf when swap-and-pop reorders the list
  //    (the instance number does not).
  if (uGrayBox > 0.5) {
    vColor = vec3(0.85, 0.40, 0.10) * (0.85 + 0.30 * hash01(uint(gl_InstanceID)));
  } else {
    float shade = 0.92 + 0.16 * hash01(uint(clamp(aTint, 0.0, 1.0) * 1000000.0));
    vColor = palette(aTint) * shade;
  }
  vFade = aFade;
  vRot = vec2(c, s);
  vY = aPosition.y;
  vHalfWidth = abs(aPosition.y);
  vAlong = aAlong;
}`;

// Fragment shader: runs once per pixel a leaf covers.
//   Gray-box (uGrayBox 1): base orange, darker or brighter per leaf (steps 4 to 9).
//   Step 10a: an autumn color picked by the tint, plus a midrib, side veins, a darker rim,
//   a slightly lighter stem end of the blade, and a darker stem.
//   Step 10c: lit by the sun as if folded along the midrib (uLighting 1; the L key turns it off).
export const leafFragment = `#version 300 es
precision mediump float;
flat in vec3 vColor;
flat in float vFade;
flat in vec2 vRot;
in float vY;
in float vHalfWidth;
in float vAlong;
// highp to match the vertex shader, which also reads uGrayBox: a uniform used by both shaders must
// have the same precision in both, or the program fails to link.
uniform highp float uGrayBox;
uniform float uLighting;   // 1 = lit (step 10c), 0 = flat colors (L key)
uniform vec3 uLight;       // unit vector toward the sun
uniform sampler2D uNormalMap;
uniform float uBumpStrength;
uniform sampler2D uGlossMap;     // Contribution 2: per-texel gloss in the red channel
uniform float uGlossMapping;    // 1 = Blinn-Phong specular from the gloss map (M key)
uniform float uShininess;       // specular exponent n
uniform float uSpecularStrength; // k_s
out vec4 outColor;

const float BLADE_START = 0.16;   // along value where the stem meets the blade (see leafmesh.js)
${LIGHT_GLSL}

void main() {
  if (uGrayBox > 0.5) {
    outColor = vec4(vColor, vFade);   // alpha = fade: 1 solid, 0 invisible (blending is on)
    return;
  }

  vec3 base = vColor;
  // 0 on the midrib, 1 at the edge. vY and vHalfWidth are both blended straight across each triangle,
  // so |y| / halfWidth is exact on the midrib (y = 0) and on the edge (|y| = halfWidth).
  float across = clamp(abs(vY) / max(vHalfWidth, 0.0001), 0.0, 1.0);

  // Leaf UV shared by the normal map and the gloss map (Contribution 1 / 2).
  vec2 leafUv = vec2(vAlong, vY / ${LEAF_HEIGHT.toFixed(1)} + 0.5);

  // Step 10c: light. A real leaf is not flat: it folds along the midrib and its edges curl up, like a
  // shallow V. So each half's surface faces a little away from the midrib, more toward the edge:
  //   tilt = tan(angle from flat) = 0.35 at the midrib (about 19 degrees) up to 0.80 at the edge (39)
  // The upper half (y > 0) faces toward -y and the lower half toward +y, in the leaf's own space.
  // The normal is then turned by the leaf's angle, like its corners, so a tumbling leaf's halves take
  // turns facing the sun.
  if (uLighting > 0.5) {
    float side = vY >= 0.0 ? 1.0 : -1.0;
    float tilt = 0.35 + 0.45 * across * across;

    // 1. Get the original folded leaf normal.
    vec3 N0 = normalize(vec3(0.0, -side * tilt, 1.0));
    vec3 nLocal = N0;

    // 2. Get the normal from the texture if enabled.
    if (uBumpStrength > 0.0) {
        vec3 nTan = texture(uNormalMap, leafUv).rgb;
        nTan = nTan * 2.0 - 1.0;

        // 3. Adjust the strength of the bumps.
        nTan.xy *= uBumpStrength;
        nTan = normalize(nTan);

        // 4. Create the tangent frame.
        vec3 T = vec3(1.0, 0.0, 0.0);
        vec3 B = cross(N0, T);

        mat3 TBN = mat3(T, B, N0);

        nLocal = normalize(TBN * nTan);
    }

    // 5. Rotate the normal based on the leaf angle.
    vec3 n = normalize(vec3(
        nLocal.x * vRot.x - nLocal.y * vRot.y,
        nLocal.x * vRot.y + nLocal.y * vRot.x,
        nLocal.z
    ));

    // 6. Ambient + diffuse (Lambert), then Contribution 2: Blinn-Phong specular * gloss.
    //    I = I_a + I_d + g * I_s, with V = (0,0,1) for the top-down camera.
    base *= lightFactor(n, uLight);
    if (uGlossMapping > 0.5) {
      float g = texture(uGlossMap, leafUv).r;
      vec3 H = normalize(uLight + vec3(0.0, 0.0, 1.0));
      float ndotl = max(dot(n, uLight), 0.0);   // no specular on the dark side
      float ndoth = max(dot(n, H), 0.0);
      float spec = pow(ndoth, max(uShininess, 1.0)) * ndotl;
      base += vec3(uSpecularStrength * g * spec);
    }
  }

  // A little lighter toward the stem end of the leaf, a little darker toward the tip.
  base *= mix(1.10, 0.95, vAlong);
  // Darker rim: the last 30% toward the edge gets up to 28% darker.
  base *= 1.0 - 0.28 * smoothstep(0.7, 1.0, across);

  // The stem: darker and browner than the blade.
  if (vAlong < BLADE_START) {
    outColor = vec4(mix(base, vec3(0.30, 0.18, 0.08), 0.5) * 0.85, vFade);
    return;
  }

  // Veins. fwidth(x) = how much x changes from this pixel to the next. Using it as the width of the
  // smoothstep makes a line about one pixel soft at any zoom, and makes lines too thin to show fade out
  // instead of flickering.
  float veinColorMix = 0.0;
  float inBlade = smoothstep(BLADE_START, BLADE_START + 0.04, vAlong) * (1.0 - smoothstep(0.93, 0.99, vAlong));

  // Midrib: the center line, 5% of the half-width each side.
  float aa = max(fwidth(across), 0.0001);
  float midrib = 1.0 - smoothstep(0.05, 0.05 + aa, across);
  veinColorMix = max(veinColorMix, 0.40 * midrib * inBlade);

  // Side veins: lines from the midrib toward the edge, slanting toward the tip. A vein sits wherever
  // u * 6 is a whole number, with u = along - 0.12 * across, so a vein moves tipward as it goes outward.
  float u = vAlong - 0.12 * across;
  float d = abs(fract(u * 6.0 + 0.5) - 0.5) / 6.0;   // distance to the nearest vein, in "along" units
  float aaU = max(fwidth(u), 0.0001);
  float vein = 1.0 - smoothstep(0.006, 0.006 + aaU, d);
  float veinReach = smoothstep(0.05, 0.12, across) * (1.0 - smoothstep(0.75, 0.9, across));
  veinColorMix = max(veinColorMix, 0.25 * vein * veinReach * smoothstep(0.22, 0.28, vAlong) * inBlade);

  // Veins are lighter than the blade around them.
  vec3 veinColor = min(base * 1.3 + vec3(0.05, 0.04, 0.01), vec3(1.0));
  outColor = vec4(min(mix(base, veinColor, veinColorMix), vec3(1.0)), vFade);
}`;


// ---------- Our Perlin noise on the GPU (step 10b; also used by the void swirl, step 10d) ----------
// Our 3D Perlin noise (src/noise.js), the same steps in GLSL. The shuffled 0 to 255 table comes in as a
// 256 x 1 texture, uPerm (one byte per texel, read back as value / 255). Because the table and the steps
// are the same, perlin(p) here gives the same value as noise(x, y, z) in JavaScript (a test checks it).
// Included in other shaders as text, so it has no "#version" line of its own.
export const perlinGlsl = `
uniform highp sampler2D uPerm;

// perm[i] in noise.js: the table entry at i, wrapped to 0..255 (the JS table is stored twice instead).
// texelFetch reads one texel by its whole-number position, with no filtering.
int perm(int i) {
  return int(texelFetch(uPerm, ivec2(i & 255, 0), 0).r * 255.0 + 0.5);
}

// fade(t) = 6t^5 - 15t^4 + 10t^3: flat at both ends, so there are no creases at the cube edges.
float fadeCurve(float t) {
  return t * t * t * (t * (t * 6.0 - 15.0) + 10.0);
}

// Dot product with one of 12 gradient directions, picked by the low 4 bits of the hash (as in noise.js).
float grad(int hash, float x, float y, float z) {
  int h = hash & 15;
  float u = h < 8 ? x : y;
  float v = h < 4 ? y : ((h == 12 || h == 14) ? x : z);
  return ((h & 1) == 0 ? u : -u) + ((h & 2) == 0 ? v : -v);
}

float perlin(vec3 p) {
  vec3 f = floor(p);
  // Which unit cube (wrapped to 0..255; & works on negative ints too, as in JavaScript) and where inside it.
  int X = int(f.x) & 255;
  int Y = int(f.y) & 255;
  int Z = int(f.z) & 255;
  vec3 q = p - f;
  float u = fadeCurve(q.x);
  float v = fadeCurve(q.y);
  float w = fadeCurve(q.z);
  // Hash the 8 corners of the cube.
  int A = perm(X) + Y;
  int AA = perm(A) + Z;
  int AB = perm(A + 1) + Z;
  int B = perm(X + 1) + Y;
  int BA = perm(B) + Z;
  int BB = perm(B + 1) + Z;
  // Blend the 8 corner values: along x, then y, then z. mix(a, b, t) is lerp(t, a, b) in noise.js.
  float value = mix(
    mix(mix(grad(perm(AA), q.x, q.y, q.z), grad(perm(BA), q.x - 1.0, q.y, q.z), u),
        mix(grad(perm(AB), q.x, q.y - 1.0, q.z), grad(perm(BB), q.x - 1.0, q.y - 1.0, q.z), u), v),
    mix(mix(grad(perm(AA + 1), q.x, q.y, q.z - 1.0), grad(perm(BA + 1), q.x - 1.0, q.y, q.z - 1.0), u),
        mix(grad(perm(AB + 1), q.x, q.y - 1.0, q.z - 1.0), grad(perm(BB + 1), q.x - 1.0, q.y - 1.0, q.z - 1.0), u), v),
    w);
  return clamp(value, -1.0, 1.0);
}
`;

// ---------- The void (step 7 disc and ring; step 10d swirl) ----------

// Vertex shader: places one square around the void.
//   aCorner     a corner of the square, from -1 to 1
//   uCenter     the void's center, world units
//   uHalfSize   half the square's width, world units
//   vLocal      this point's offset from the center in world units, blended across the square
export const voidVertex = `#version 300 es
in vec2 aCorner;
uniform mat3 uProjection;
uniform vec2 uCenter;
uniform float uHalfSize;
out vec2 vLocal;

void main() {
  vLocal = aCorner * uHalfSize;
  vec3 clip = uProjection * vec3(uCenter + vLocal, 1.0);
  gl_Position = vec4(clip.xy, 0.0, 1.0);
}`;

// Fragment shader, for each pixel of the square around the void (d = distance from its center).
//   Gray-box look (G, step 7): a dark disc, a little lighter toward its edge, and a faint ring at the pull
//   radius, 2 world units wide; nothing anywhere else (alpha 0, so the ground shows).
//   Step 10d: a vortex inside the pull radius, drawn opaque over the ground:
//     1. the lawn twisted into the pit: the baked ground texture read at a point turned back by phi and
//        pushed outward ("pinched"), more strongly toward the center. The twist stays still: a turning
//        patch of lawn joined to still lawn at the pull radius would wind up tighter and tighter;
//     2. a near-black core fading out by VORTEX_RADIUS;
//     3. 3 dim violet spiral arms (armBrightness in vortex.js) turning as one piece, wobbled by our noise;
//     4. a violet glow around the rim, brighter for a moment after leaves are swallowed (uGlow);
//     5. the same faint ring at the pull radius.
//   At the pull radius every effect has faded to 0, so the vortex meets the ground with no seam.
// fwidth(d) is how much d changes from one pixel to the next. Using it as the width of the smoothstep
// gives edges about one pixel soft at any zoom, instead of jagged "stair steps".
export const voidFragment = `#version 300 es
precision highp float;   // distances up to about 224 units: mediump could blur the 2-unit ring
precision highp int;
in vec2 vLocal;
uniform vec2 uCenter;
uniform float uDiscRadius;
uniform float uRingRadius;
uniform float uGrayBox;     // 1 = step 7 disc and ring (G key)
uniform float uTime;        // game time in seconds (stops while paused)
uniform float uGlow;        // capture glow, 0 to 1
uniform sampler2D uGround;  // the baked lawn (step 10b)
uniform float uHasGround;   // 0 if the lawn could not be baked: use the flat ground color instead
uniform vec2 uWorld;        // the world's size, 1600 x 900
out vec4 outColor;
${perlinGlsl}

const float ARMS = ${VORTEX_ARMS.toFixed(1)};
const float TWIST = ${VORTEX_ARM_TWIST.toFixed(4)};
const float SPIN = ${VORTEX_SPIN.toFixed(6)};   // radians per second, the whole pattern at once
const float VORTEX = ${VORTEX_RADIUS.toFixed(1)};

// Turn a point counterclockwise by angle a.
vec2 rotate(vec2 p, float a) {
  float c = cos(a);
  float s = sin(a);
  return vec2(p.x * c - p.y * s, p.x * s + p.y * c);
}

void main() {
  float d = length(vLocal);
  float aa = max(fwidth(d), 0.001);
  // Ring: 1 within 1 world unit of the ring radius, fading out over one more pixel.
  float ring = 1.0 - smoothstep(1.0, 1.0 + aa, abs(d - uRingRadius));
  vec3 ringColor = vec3(0.32, 0.23, 0.16);

  if (uGrayBox > 0.5) {
    // Step 7: disc 1 inside, 0 outside, with a soft one-pixel edge. The disc wins where both overlap.
    float disc = 1.0 - smoothstep(uDiscRadius - aa, uDiscRadius + aa, d);
    vec3 discColor = mix(vec3(0.02, 0.012, 0.01), vec3(0.07, 0.045, 0.035), d / max(uDiscRadius, 0.001));
    float alpha = max(disc, ring * 0.5);   // the ring is drawn half see-through, so it stays faint
    if (alpha <= 0.0) {
      discard;   // outside both: leave the ground as it is
    }
    outColor = vec4(disc > 0.0 ? discColor : ringColor, alpha);
    return;
  }

  float R = max(uRingRadius, 1.0);
  if (d > R) {
    // Outside the pull radius only the faint ring is drawn, as before.
    if (ring <= 0.0) {
      discard;
    }
    outColor = vec4(ringColor, ring * 0.5);
    return;
  }

  float k = 1.0 - d / R;     // 1 at the center, 0 at the pull radius
  float turn = SPIN * uTime; // how far the arms have turned

  // 1. The lawn twisted into the pit. Reading the texture at a point turned BACK by phi shows the ground
  //    turned FORWARD (counterclockwise) by phi; reading it farther out shows it squeezed toward the center.
  //    phi = 2.2 k^3: strongest at the center, 0 at the pull radius, so the lawn meets the ground with no seam.
  float phi = 2.2 * k * k * k;
  vec2 source = rotate(vLocal, -phi) * (1.0 + 0.35 * k * k);
  vec3 color = uHasGround > 0.5
    ? texture(uGround, (uCenter + source) / uWorld + 0.5).rgb   // world position -> texture coordinate
    : vec3(0.11, 0.08, 0.06);

  // 2. The dark core: near black at the center, fading out by VORTEX.
  float dark = 1.0 - smoothstep(0.0, VORTEX, d);
  color = mix(color, vec3(0.02, 0.01, 0.035), 0.95 * pow(dark, 0.8));

  // 3. Spiral arms (armBrightness in vortex.js), wobbled by noise read at a point that turns with them,
  //    so the wobble travels with the arms instead of sliding across them.
  float theta = atan(vLocal.y, vLocal.x);
  float wobble = perlin(vec3(rotate(vLocal, -turn) / 28.0, 3.7));
  float arm = 0.5 + 0.5 * cos(ARMS * (theta + TWIST * log(max(d, 0.5)) - turn) + 1.4 * wobble);
  float armReach = smoothstep(8.0, 25.0, d) * (1.0 - smoothstep(VORTEX * 0.6, R, d));
  color = mix(color, vec3(0.38, 0.27, 0.62), 0.5 * arm * armReach * (0.35 + 0.65 * dark));

  // 4. The rim glow: a soft violet band around 45 units, brighter after captures.
  float band = exp(-pow((d - 45.0) / 14.0, 2.0));
  color += vec3(0.30, 0.18, 0.55) * band * (0.35 + 0.65 * clamp(uGlow, 0.0, 1.0));

  // 5. The faint ring at the pull radius, half see-through as before.
  color = mix(color, ringColor, ring * 0.5);
  outColor = vec4(min(color, vec3(1.0)), 1.0);
}`;



// ---------- Circles: obstacles and debug rings (step 9) ----------
// One small program draws many circles with one instanced call. Each circle is a square
// (2 triangles) around it; the fragment shader keeps only the pixels inside (or on the outline).

// Vertex shader.
//   aCorner      a corner of the square, from -1 to 1 (the same 4 corners for every circle)
//   aCircle      this circle's data, read once per circle (divisor 1):
//                  obstacles: (x, y, radius, kind)        kind 0 = rock, 1 = trunk
//                  leaves:    (x, y, angle, scale)        the leaf buffer, read as-is for debug rings
//   uLeafRadius  0 for obstacles; for leaf rings, the radius of a scale-1 leaf, so radius = scale * it
//   vLocal       this pixel's offset from the circle's center, in world units
export const circleVertex = `#version 300 es
in vec2 aCorner;
in vec4 aCircle;
uniform mat3 uProjection;
uniform float uLeafRadius;
out vec2 vLocal;
flat out float vRadius;
flat out float vKind;

void main() {
  float radius = uLeafRadius > 0.0 ? abs(aCircle.w) * uLeafRadius : aCircle.z;
  float extent = radius + 3.0;             // half the square: a little bigger than the circle, for the soft edge
  vLocal = aCorner * extent;
  vRadius = radius;
  vKind = uLeafRadius > 0.0 ? 0.0 : aCircle.w;
  vec3 clip = uProjection * vec3(aCircle.xy + vLocal, 1.0);
  gl_Position = vec4(clip.xy, 0.0, 1.0);
}`;

// Fragment shader.
//   uOutline 0: a filled circle. Rocks are grey and a bit darker toward the edge (a hint of a rounded
//               top); trunks are brown with faint growth rings, from a sine of the distance.
//   uOutline 1: only a thin ring at the radius, in uOutlineColor (debug view).
// fwidth(d) = how much the distance changes between neighbouring pixels: about one pixel in world
// units, used as the width of the soft edge so edges look smooth at any zoom.
export const circleFragment = `#version 300 es
precision highp float;
in vec2 vLocal;
flat in float vRadius;
flat in float vKind;
uniform float uOutline;
uniform vec4 uOutlineColor;
uniform float uLighting;   // step 10c: 1 = lit, 0 = flat (L key)
uniform vec3 uLight;       // unit vector toward the sun
out vec4 outColor;
${LIGHT_GLSL}

void main() {
  float d = length(vLocal);
  float aa = max(fwidth(d), 0.001);
  if (uOutline > 0.5) {
    // Ring about 1.5 pixels wide, centred on the radius.
    float ring = 1.0 - smoothstep(0.75 * aa, 1.75 * aa, abs(d - vRadius));
    if (ring <= 0.0) {
      discard;
    }
    outColor = vec4(uOutlineColor.rgb, uOutlineColor.a * ring);
    return;
  }
  float inside = 1.0 - smoothstep(vRadius - aa, vRadius + aa, d);
  if (inside <= 0.0) {
    discard;
  }
  float t = d / max(vRadius, 0.001);       // 0 at the center, 1 at the edge
  vec3 color;
  vec2 radial = vLocal / max(vRadius, 0.001);   // from the center to this pixel; length t (0 to 1)
  if (vKind < 0.5) {
    color = mix(vec3(0.50, 0.49, 0.47), vec3(0.33, 0.32, 0.31), t * t);   // rock
    if (uLighting > 0.5) {
      // Step 10c: a rock is shaded as a dome. On a sphere the normal at a point is the direction from
      // the center to it: across the circle that is (radial, sqrt(1 - t^2)), straight up in the middle
      // and flat out at the rim.
      vec3 n = vec3(radial, sqrt(max(0.0, 1.0 - t * t)));
      color *= lightFactor(n, uLight);
      // A small shiny highlight (Blinn-Phong): bright where the normal is halfway between the sun
      // direction and the eye (straight up, looking down). The power 24 makes the spot small.
      vec3 halfway = normalize(uLight + vec3(0.0, 0.0, 1.0));
      color += vec3(0.18) * pow(max(dot(n, halfway), 0.0), 24.0);
    }
  } else {
    float rings = 0.5 + 0.5 * sin(d * 0.9);                                 // trunk growth rings
    color = mix(vec3(0.42, 0.28, 0.16), vec3(0.34, 0.22, 0.12), rings * 0.6);
    float bark = smoothstep(0.85, 1.0, t);
    color = mix(color, vec3(0.24, 0.15, 0.08), bark);                       // darker bark edge
    if (uLighting > 0.5) {
      // Step 10c: the cut top is flat (lit like the ground), but the bark around it faces outward and a
      // little up, so the rim is lit on the sun side and dark on the far side.
      vec3 rimNormal = normalize(vec3(radial, 0.4));
      color *= mix(1.0, lightFactor(rimNormal, uLight), bark);
    }
  }
  outColor = vec4(min(color, vec3(1.0)), inside);
}`;


// ---------- The ground (step 10b) ----------
// The ground never changes, so it is drawn ("baked") once into a texture, and every frame only draws
// that texture on one square. Baking uses a framebuffer: a target that draws into a texture instead
// of onto the screen.

// Bake, vertex shader: one square that covers the whole texture (corners -1 to 1 are its edges).
export const groundBakeVertex = `#version 300 es
in vec2 aCorner;
void main() {
  gl_Position = vec4(aCorner, 0.0, 1.0);
}`;

// Bake, fragment shader: runs once per texel of the ground texture, only when baking.
//   uSize   the texture's size in texels (the world's size on screen, in pixels)
//   uWorld  the world's size in world units (1600 x 900)
export const groundBakeFragment = `#version 300 es
precision highp float;
precision highp int;
uniform vec2 uSize;
uniform vec2 uWorld;
out vec4 outColor;
${perlinGlsl}

// Fractal noise ("fBm", fractional Brownian motion): 4 layers ("octaves") of noise, each twice as fine
// and half as strong as the one before: big soft shapes with smaller detail on top.
// Total strength 0.5 + 0.25 + 0.125 + 0.0625 = 0.9375. Each octave also moves to another z, so the
// layers are not copies of each other.
float fbm(vec2 p, float z) {
  float sum = 0.0;
  float amplitude = 0.5;
  for (int i = 0; i < 4; i++) {
    sum += amplitude * perlin(vec3(p, z));
    p *= 2.0;
    amplitude *= 0.5;
    z += 17.0;
  }
  return sum;
}

void main() {
  // This texel's position in the world: gl_FragCoord is the texel's center in texels, (0, 0) at the
  // bottom left, which is the world's bottom left corner (-800, -450).
  vec2 world = (gl_FragCoord.xy / uSize - 0.5) * uWorld;

  // 1. Large patches, about 250 units across: dark olive grass mixed with dry yellow-green grass.
  //    The fBm here is mostly between -0.23 and 0.21 (10% and 90% of the ground, measured in JavaScript).
  vec3 olive = vec3(0.13, 0.16, 0.07);
  vec3 dry = vec3(0.24, 0.23, 0.11);
  float patches = smoothstep(-0.22, 0.22, fbm(world / 250.0, 0.5));
  vec3 color = mix(olive, dry, patches);

  // 2. Bare dirt spots: brown where a second fBm (another scale and place) is above about 0.185,
  //    which is true for about 12% of the ground. The smoothstep gives them soft edges.
  vec3 dirt = vec3(0.20, 0.14, 0.08);
  float dirtMask = smoothstep(0.16, 0.21, fbm(world / 180.0 + vec2(31.7, -12.3), 5.5));
  color = mix(color, dirt, dirtMask);

  // 3. Fine grain, about 4 units across: plus or minus 6% brightness, so it reads as grass.
  color *= 1.0 + 0.06 * perlin(vec3(world / 4.0, 7.3));

  // 4. Up to 15% darker toward the world's border, fading out 120 units inside it.
  float toBorder = min(uWorld.x * 0.5 - abs(world.x), uWorld.y * 0.5 - abs(world.y));
  color *= 1.0 - 0.15 * (1.0 - smoothstep(0.0, 120.0, toBorder));

  outColor = vec4(color, 1.0);
}`;

// Draw, vertex shader: places the baked texture on the world rectangle every frame.
//   aCorner      a corner, -1 to 1
//   uHalfWorld   half the world's size (800, 450), so the square covers the whole world
//   vUv          texture coordinate: (0, 0) at the world's bottom left, (1, 1) at its top right
export const groundVertex = `#version 300 es
in vec2 aCorner;
uniform mat3 uProjection;
uniform vec2 uHalfWorld;
out vec2 vUv;
void main() {
  vUv = aCorner * 0.5 + 0.5;
  vec3 clip = uProjection * vec3(aCorner * uHalfWorld, 1.0);
  gl_Position = vec4(clip.xy, 0.0, 1.0);
}`;

// Draw, fragment shader: read the baked ground texture.
export const groundFragment = `#version 300 es
precision mediump float;
uniform sampler2D uGround;
in vec2 vUv;
out vec4 outColor;
void main() {
  outColor = texture(uGround, vUv);
}`;


// ---------- Soft shadows (step 10c) ----------
// Each frame: 1. draw every leaf and obstacle as a white shape on black into a half-size offscreen
// texture (its "shadow coverage", 0 to 1), moved away from the sun by its height; overlapping shapes
// are combined with MAX blending, so a pile's shadow is no darker than one leaf's. 2. Blur it twice
// (across, then down). 3. Lay it over the ground as a dark tint, before the leaves and obstacles.

// Leaf shadows, vertex shader: the leaf, placed as in leafVertex, then moved by its height.
//   aHeight     how high the leaf flies (from its speed, packed by renderer.js)
//   uShadowDir  how far the shadow moves per unit of height (from lightVector and shadowOffset)
export const leafShadowVertex = `#version 300 es
in vec2 aPosition;
in vec4 aLeaf;
in float aFade;
in float aHeight;
uniform mat3 uProjection;
uniform vec2 uShadowDir;
flat out float vCover;

void main() {
  vec2 p = aPosition * aLeaf.w;
  float c = cos(aLeaf.z);
  float s = sin(aLeaf.z);
  vec2 world = vec2(p.x * c - p.y * s, p.x * s + p.y * c) + aLeaf.xy + uShadowDir * aHeight;
  vec3 clip = uProjection * vec3(world, 1.0);
  gl_Position = vec4(clip.xy, 0.0, 1.0);
  vCover = clamp(aFade, 0.0, 1.0);   // a fading leaf casts a fading shadow
}`;

export const leafShadowFragment = `#version 300 es
precision mediump float;
flat in float vCover;
out vec4 outColor;
void main() {
  outColor = vec4(vCover, vCover, vCover, 1.0);
}`;

// Obstacle shadows, vertex shader. An upright stump (a short cylinder) casts a "capsule": the base
// circle swept along the line to where the top's shadow lands. Rocks use the same shape (a fair match
// for a dome). The square drawn is just big enough to hold the capsule.
//   aCircle  (x, y, radius, kind) from the obstacle buffer; kind 0 = rock, 1 = trunk
export const obstacleShadowVertex = `#version 300 es
in vec2 aCorner;
in vec4 aCircle;
uniform mat3 uProjection;
uniform vec2 uShadowDir;
uniform float uRockHeight;    // a rock is this many times its radius tall
uniform float uTrunkHeight;   // and a stump this many
out vec2 vLocal;              // this point, relative to the obstacle's base center
flat out vec2 vTip;           // where the top's shadow lands, relative to the base center
flat out float vRadius;

void main() {
  float r = aCircle.z;
  float h = r * (aCircle.w < 0.5 ? uRockHeight : uTrunkHeight);
  vec2 tip = uShadowDir * h;
  vec2 extent = vec2(r + abs(tip.x) * 0.5 + 3.0, r + abs(tip.y) * 0.5 + 3.0);
  vLocal = tip * 0.5 + aCorner * extent;   // a box around the middle of the capsule
  vTip = tip;
  vRadius = r;
  vec3 clip = uProjection * vec3(aCircle.xy + vLocal, 1.0);
  gl_Position = vec4(clip.xy, 0.0, 1.0);
}`;

// Obstacle shadows, fragment shader: inside the capsule = distance to the line segment from the base
// (0, 0) to the tip is less than the radius. The closest point on the segment is tip * h, with
//   h = clamp(dot(p, tip) / dot(tip, tip), 0, 1)       (0 = the base end, 1 = the tip end)
export const obstacleShadowFragment = `#version 300 es
precision highp float;
in vec2 vLocal;
flat in vec2 vTip;
flat in float vRadius;
out vec4 outColor;

void main() {
  float len2 = dot(vTip, vTip);
  float h = len2 > 1e-6 ? clamp(dot(vLocal, vTip) / len2, 0.0, 1.0) : 0.0;   // no divide by zero
  float d = length(vLocal - vTip * h);
  float aa = max(fwidth(d), 0.001);
  float cover = 1.0 - smoothstep(vRadius - aa, vRadius + aa, d);
  if (cover <= 0.0) {
    discard;
  }
  outColor = vec4(cover, cover, cover, 1.0);
}`;

// Blur, fragment shader (with groundBakeVertex as its full-screen square). One pass blurs in one
// direction: each texel becomes a weighted average of itself and SHADOW_TAPS texels on each side.
// Two passes (across, then down) give the same result as a full 2D Gaussian blur, for far fewer reads:
// 2 x 13 = 26 reads per texel instead of 13 x 13 = 169. That works because the Gaussian "separates":
// e^-(x^2 + y^2) = e^-x^2 * e^-y^2.
//   uStep     one texel in the blur direction, in texture coordinates: (1/width, 0) or (0, 1/height)
//   uWeights  from gaussianWeights in lighting.js: the center, then one side (they add up to 1)
export const blurFragment = `#version 300 es
precision highp float;
uniform sampler2D uSource;
uniform vec2 uSize;
uniform vec2 uStep;
uniform float uWeights[${SHADOW_TAPS + 1}];
out vec4 outColor;

void main() {
  vec2 uv = gl_FragCoord.xy / uSize;   // this texel's center
  float sum = texture(uSource, uv).r * uWeights[0];
  for (int i = 1; i <= ${SHADOW_TAPS}; i++) {
    vec2 offset = uStep * float(i);
    sum += (texture(uSource, uv + offset).r + texture(uSource, uv - offset).r) * uWeights[i];
  }
  outColor = vec4(sum, sum, sum, 1.0);
}`;

// Composite, fragment shader (also with groundBakeVertex): lays the blurred shadow over the screen as a
// dark tint. Alpha = strength x coverage, so normal blending darkens the ground by up to `strength`.
// The scissor test keeps it inside the world, so the bars are never darkened.
export const shadowCompositeFragment = `#version 300 es
precision mediump float;
uniform sampler2D uShadow;
uniform vec2 uCanvas;
uniform vec3 uShadowColor;
uniform float uStrength;
out vec4 outColor;

void main() {
  float cover = texture(uShadow, gl_FragCoord.xy / uCanvas).r;
  outColor = vec4(uShadowColor, uStrength * cover);
}`;


// ---------- The wind visualizer (step 10e) ----------

// Arrows (V key), vertex shader. One small arrow mesh, drawn once per arrow (instancing).
//   aShape  one vertex of the arrow: (t, offsetX, offsetY, isHead). Its place along the arrow is
//           t * length + offsetX: t = 0 is the tail, t = 1 the tip; offsetX = -8 is 8 units back from the
//           tip, where the head starts. The shaft is 2.4 units wide, the head 9 wide and 8 long.
//   aArrow  this arrow: x, y (its tail), angle (radians), length (world units)
// A short arrow shrinks its head too (head scale = length / 12, at most 1), so the head never sticks out
// behind the tail.
export const arrowVertex = `#version 300 es
in vec4 aShape;
in vec4 aArrow;
uniform mat3 uProjection;

void main() {
  float len = max(aArrow.w, 0.0);
  float headScale = min(1.0, len / 12.0);
  vec2 local = vec2(aShape.x * len + aShape.y * headScale,
                    aShape.z * (aShape.w > 0.5 ? headScale : 1.0));
  float c = cos(aArrow.z);
  float s = sin(aArrow.z);
  vec2 world = aArrow.xy + vec2(local.x * c - local.y * s, local.x * s + local.y * c);
  vec3 clip = uProjection * vec3(world, 1.0);
  gl_Position = vec4(clip.xy, 0.0, 1.0);
}`;

export const arrowFragment = `#version 300 es
precision mediump float;
out vec4 outColor;
void main() {
  outColor = vec4(0.95, 0.95, 0.92, 0.65);   // light, a little see-through
}`;

// Streaks, vertex shader: a thin rectangle centered on the streak, stretched along its angle.
//   aCorner   -1 to 1: x along the streak, y across it
//   aStreak   x, y (center), angle, length
//   aOpacity  0 to 1 (from packStreaks: fades in and out, bolder in a stronger wind)
export const streakVertex = `#version 300 es
in vec2 aCorner;
in vec4 aStreak;
in float aOpacity;
uniform mat3 uProjection;
out vec2 vUv;
flat out float vOpacity;

void main() {
  vec2 dir = vec2(cos(aStreak.z), sin(aStreak.z));
  vec2 across = vec2(-dir.y, dir.x);
  float halfLength = max(aStreak.w, 0.0) * 0.5;
  vec2 world = aStreak.xy + dir * (aCorner.x * halfLength) + across * (aCorner.y * 1.6);
  vec3 clip = uProjection * vec3(world, 1.0);
  gl_Position = vec4(clip.xy, 0.0, 1.0);
  vUv = aCorner;
  vOpacity = aOpacity;
}`;

// Streaks, fragment shader: soft across (fading to 0 at the sides) and tapered toward both ends
// (1 - x^2), so each streak looks like a wisp of moving air, not a hard line. At most 45% opaque:
// streaks are polish and must not hide the leaves.
export const streakFragment = `#version 300 es
precision mediump float;
in vec2 vUv;
flat in float vOpacity;
out vec4 outColor;

void main() {
  float side = 1.0 - smoothstep(0.4, 1.0, abs(vUv.y));
  float ends = 1.0 - vUv.x * vUv.x;
  float alpha = 0.45 * clamp(vOpacity, 0.0, 1.0) * side * ends;
  if (alpha <= 0.001) {
    discard;
  }
  outColor = vec4(0.92, 0.94, 0.88, alpha);
}`;


// ---------- Leaf density heatmap (Contribution 3) ----------
// One full-world square; the fragment shader maps world position to the same crowd cell as crowd.js
// (cell size 16, origin at world bottom-left). Do not stretch all rows over 900 units: each row is
// exactly uCellSize tall, matching the physics grid (57 rows cover 912 units; the top strip is partial).

export const heatmapVertex = `#version 300 es
in vec2 aCorner;
uniform mat3 uProjection;
uniform highp vec2 uHalfWorld;
out vec2 vWorld;

void main() {
  vWorld = aCorner * uHalfWorld;
  vec3 clip = uProjection * vec3(vWorld, 1.0);
  gl_Position = vec4(clip.xy, 0.0, 1.0);
}`;

export const heatmapFragment = `#version 300 es
precision mediump float;
in vec2 vWorld;
uniform sampler2D uDensity;
// highp to match the vertex shader (a shared uniform must use the same precision).
uniform highp vec2 uHalfWorld;   // (800, 450)
uniform float uCellSize;   // 16
uniform vec2 uGridSize;    // (cols, rows) as floats
uniform float uOpacity;    // 0 to 1

out vec4 outColor;

// Density stops match count/(2*cap): 4/16, 8/16, 12/16, 14/16, 16/16 at the default cap of 8.
vec3 heatRgb(float d) {
  vec3 blue   = vec3(0.15, 0.40, 0.95);
  vec3 green  = vec3(0.15, 0.85, 0.30);
  vec3 yellow = vec3(0.95, 0.90, 0.15);
  vec3 orange = vec3(0.98, 0.45, 0.08);
  vec3 red    = vec3(0.95, 0.12, 0.10);
  if (d < 0.25) return mix(blue, green, d / 0.25);
  if (d < 0.50) return mix(green, yellow, (d - 0.25) / 0.25);
  if (d < 0.75) return mix(yellow, orange, (d - 0.50) / 0.25);
  if (d < 0.875) return mix(orange, red, (d - 0.75) / 0.125);
  return red;
}

void main() {
  // Same cell index as countCells in crowd.js.
  float cx = floor((vWorld.x + uHalfWorld.x) / uCellSize);
  float cy = floor((vWorld.y + uHalfWorld.y) / uCellSize);
  if (cx < 0.0 || cy < 0.0 || cx >= uGridSize.x || cy >= uGridSize.y) {
    discard;
  }
  // Sample the cell center so NEAREST and LINEAR both read the intended cell.
  vec2 uv = (vec2(cx, cy) + 0.5) / uGridSize;
  float d = texture(uDensity, uv).r;
  if (d <= 0.001) {
    discard;   // empty cell: fully transparent
  }
  float alpha = clamp(uOpacity, 0.0, 1.0) * smoothstep(0.0, 0.08, d);
  outColor = vec4(heatRgb(d), alpha);
}`;
