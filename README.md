# Leaf Sweeper

A 2D wind simulation and game built with raw WebGL2 for a computer graphics course.

## Run locally

Browsers block ES modules when a page is opened as a plain file, so use a tiny local server:

```
cd leaf-sweeper
python -m http.server 8000
```

Then open http://localhost:8000 in your browser. On macOS or Linux the command may be `python3` instead of `python`.

## Tests

```
node tests/math.test.js
node tests/physics.test.js
node tests/loop.test.js
node tests/random.test.js
node tests/fps.test.js
node tests/pack.test.js
node tests/noise.test.js
node tests/void.test.js
node tests/game.test.js
node tests/control.test.js
node tests/obstacles.test.js
node tests/leafmesh.test.js
node tests/tint.test.js
node tests/crowd.test.js
node tests/lighting.test.js
node tests/vortex.test.js
node tests/voidsteps.test.js
node tests/windfield.test.js
node tests/bench.test.js
node tests/material.test.js
node tests/heatmap.test.js
node tests/lod.test.js
node tests/play.test.js
```

run the tests that need no browser. `play.test.js` has two scripted players (instant aim, and the real mouse-aim controls) that must each win a full game; it runs only in Node. With the local server running, http://localhost:8000/tests/ runs all of them plus the rendering tests in the browser.

## How to play

Hold the mouse button (or a finger) on the field: the wind blows from that spot toward the void, stronger the farther away you hold. Let go and the wind dies down. Blow the leaves into the dark void in the middle. Leaves inside the faint ring are pulled in; leaves that reach the center spiral in and are cleared. Rocks and tree trunks block the way; leaves bounce off them. Piles never squeeze into one point: crowded leaves spread out, and the ones underneath are sheltered from the wind, so a big pile peels apart as you push it. Clear every leaf to win; your time is the score. Tip: gather leaves in a corner, then blow them diagonally through the void.

## Controls

- Hold on the field: blow from there toward the void (Calm on the void itself, a Gale 600 units or more away).
- Compass (bottom right): shows where the wind blows and how strong it is.
- Bottom bar: cleared leaves, progress, the timer (it starts with the first wind), Reset (new layout) and +100 leaves.
- `R`: reset the scene.
- `D`: show or hide the collision circles of the obstacles (cyan) and the leaves (white).
- `G`: switch to the gray-box look (plain orange rectangles on a flat ground, as before step 10) and back, to compare.
- `L`: switch lighting and soft shadows off and back on, to compare.
- `B`: switch tangent-space normal mapping on the leaves off and on.
- `M`: switch gloss mapping / Blinn-Phong leaf specular off and on (uses the folded-leaf normal when `B` is off).
- `H`: switch the leaf density heatmap off and on (blue → green → yellow → orange → red by how full each pile cell is).
- `Q`: cycle leaf mesh quality: Auto → Low (4 seg) → Medium (8) → High (12) → Ultra (24) → Auto. Auto picks from on-screen leaf size and FPS.
- `V`: show or hide the wind arrows (the wind plus the void's pull, every 100 units).
- `T`: show or hide the developer panel: the live wind and the Tuning folder (friction, top speed, gusts, gust size, spin, suction, void radius, Gale distance, turn rate, build time, pile cap, spread speed, shelter, sun direction, sun height, shadow, shadow blur, streaks, streak count, normal map, bump strength, gloss map, shininess, specular, density heatmap, heatmap opacity, heatmap smooth, quality, active LOD, vertices/leaf).
- `P`: pause and unpause the simulation.
- `F`: hide and show the FPS counter (also shows active LOD and vertex / triangle workload).

In the browser console, `leafDebug.spawn(5000)` replaces the leaves with 5000 new ones (up to 10,000), `leafDebug.reset()` goes back to the normal 1000, `leafDebug.count()` gives the number of leaves, and `leafDebug.getLeaf(0)` shows one leaf's values. `leafDebug.wind` holds the live wind settings, `leafDebug.aim(-800, 450)` and `leafDebug.release()` hold and let go of the "mouse" at a world point, and `leafDebug.gusts` the gust time and drift. `leafDebug.game` shows the score, `leafDebug.leaveOnly(3)` keeps 3 leaves next to the void to test the win, and `leafDebug.advance(4)` runs 4 s of the game at once.

**Benchmark:** with the tab visible, type `leafDebug.bench()` in the console. It plays a scripted scene for 10 s at each of 1000 / 2000 / 5000 / 10000 leaves × Low / Medium / High / Ultra mesh quality (Auto LOD off; about 3 minutes), then prints a table: FPS (usual and the slowest 5% of frames), CPU milliseconds per frame for the update and for sending the draw commands, and, if the browser supports GPU timers, GPU milliseconds per drawing pass (including `leaves` and `shadows`). `leafDebug.bench({ seconds: 3 })` is quicker. Pass custom `cases` with `{ leaves, lighting, heatmap, quality }` to compare other settings.

Sample LOD results (2 s runs, lighting on, heatmap off): at 10,000 leaves the GPU `leaves` pass was about 0.64 ms on Low vs 1.03 ms on High vs 1.09 ms on Ultra; at 1,000–5,000 leaves the scene stayed CPU/display-limited (~300 FPS) across all qualities, so geometry savings show up most clearly in the GPU leaf/shadow columns rather than wall-clock FPS.

If the browser takes the GPU away (a lost WebGL context, for example after a driver update), the game pauses with a "Graphics were reset" card and reloads itself when the graphics are back.

## Structure

```
index.html        page and canvas
style.css         layout and look
src/main.js       start-up, keys, FPS display, debug handle
src/ui.js         developer panel (Tweakpane, press T)
src/loop.js       game loop with a clamped time step (no WebGL)
src/physics.js    leaf movement, wind and drag, gusts, tumbling, world edges, the void, obstacles, spawning (no WebGL)
src/noise.js      our own 3D Perlin noise for the gusts and (on the GPU) the ground (no WebGL)
src/game.js       counter, timer, win, how many leaves +100 may add (no WebGL)
src/control.js    mouse-aim wind: aim, turn limit, build-up (no WebGL)
src/crowd.js      pile rules: leaves per square, spreading, shelter (no WebGL)
src/lighting.js   the sun, shadow offsets, leaf height, blur weights (no WebGL)
src/material.js   procedural leaf normal map and gloss map (no WebGL)
src/heatmap.js    pack crowd cell counts into a density texture buffer (no WebGL)
src/lod.js        leaf mesh LOD: screen-space size, FPS hysteresis, Auto / manual (no WebGL)
src/vortex.js     the void's spiral arms and capture glow (no WebGL)
src/windfield.js  the wind visualizer: arrow grid and wind streaks (no WebGL)
src/bench.js      benchmark math: percentiles, FPS, the results table (no WebGL)
src/contextloss.js  what to do when the browser takes the GPU away
src/random.js     seeded random numbers (no WebGL)
src/fps.js        FPS counter (no WebGL)
src/renderer.js   WebGL setup, the ground baked into a texture, soft shadows (offscreen buffer and blur), instanced leaves, the void, instanced obstacles and debug rings
src/leafmesh.js   the leaf shape: Bézier edges turned into a triangle strip (no WebGL)
src/shaders.js    GLSL shader code (including Blinn-Phong leaf specular from the gloss map)
src/math.js       our own 3x3 matrix math (no WebGL)
src/config.js     shared constants (world size, leaf size, time step, leaf counts)
tests/            test helper, test files, and the browser test page
libs/             third-party libraries: Tweakpane 4.0.5 (MIT license)
```

## Build status

- [x] Step 0: project skeleton, canvas clears to a color
- [x] Step 1: shader helpers and one hard-coded triangle
- [x] Step 2: world-to-screen mapping, one leaf quad with position, rotation, scale
- [x] Step 3: game loop with a time step, one leaf at constant velocity
- [x] Step 4: 1000 leaves in one instanced draw call, FPS counter
- [x] Step 5: wind and ground drag on all leaves, wind panel
- [x] Step 6: noise gusts and tumbling
- [x] Step 7: the void, cleared counter, timer, win screen (first playable version)
- [x] Step 8: mouse-aim wind (hold to blow), wind compass, Reset Scene, +100 leaves
- [x] Step 9: obstacles (rocks and trunks) with bouncing, debug circles
- [x] Step 9b: pile rules, so the corner-pile trick no longer clears the field in seconds (built after 10b)
  - Bug found (Dec 7), fixed in step 9c: leaves can get stuck circling just outside the void's capture radius once the wind stops. Cause: each frame moves a leaf with the void's pull held fixed for the whole frame (the step 5 exact step); near the center the pull turns quickly as the leaf circles, and that frame-sized step creates a false stable orbit at about 32 units (38 at 30 FPS), just outside the 30-unit capture radius. Step 9b's spreading pushes crowded leaves sideways there, so a big batch knocks many of them into that orbit. Not caused by 10c or 10d.
- [x] Step 10a: Bézier leaf shape and autumn colors, gray-box look on G
- [x] Step 9c: bug fix: leaves inside the void's pull move in smaller steps (1/240 s), so none get stuck circling it
- [x] Step 10b: ground texture (an autumn lawn from our own noise on the GPU, baked once)
- [x] Step 10c: lighting (folded leaves, domed rocks, lit bark) and soft shadows that show how high things are
- [x] Step 10d: the void as a turning violet vortex that twists the lawn into it and glows when it swallows leaves
- [x] Step 10e: wind visualizer: faint wind streaks while the wind blows, and wind arrows on V
- [x] Step 11: performance check and cleanup (benchmark with GPU timing, lost-context handling, phone height fix)
- [x] Contribution 1: tangent-space normal mapping on leaves (`B`, bump strength in Tuning)
- [x] Contribution 2: gloss map + Blinn-Phong leaf specular (`M`, shininess and specular in Tuning)
- [x] Contribution 3: real-time leaf density heatmap (`H`, opacity / smooth in Tuning)
- [x] Contribution 4: adaptive leaf mesh LOD (`Q`, Auto / Low / Medium / High / Ultra in Tuning)
- [ ] Step 12: final report and demo
