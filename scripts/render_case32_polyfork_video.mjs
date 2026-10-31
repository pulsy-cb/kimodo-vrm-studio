#!/usr/bin/env node
/**
 * Render a full end-to-end MP4 video of Project 32 (Case 32 — all 3 scenes, 651 frames @ 24 fps = 27.125s)
 * with the Polyfork characters (`sarah.glb`, `leo.glb`, `emma.glb`) driven by `applyKimodoInteractionToSlopRuntime`
 * and `enforceAnatomicalPostureNaturalness`, muxed with `narration.mp3` (if available).
 *
 * Usage:
 *   node scripts/render_case32_polyfork_video.mjs [--stride=1]
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { chromium } from "../frontend/node_modules/playwright/index.mjs";

const STUDIO_URL = process.env.STUDIO_URL || "http://127.0.0.1:5192";
const SLOP_NARRATION = path.resolve(
  process.env.HOME || "/home/azy",
  "Musique/slop-newyork/.local/productions/candidate32-phase1/narration.mp3",
);
const OUT_LOCAL = path.resolve(".local/generalization/case32_polyfork_full.mp4");
const OUT_DIST = path.resolve("frontend/dist/case32_polyfork_full.mp4");

fs.mkdirSync(path.dirname(OUT_LOCAL), { recursive: true });

const WIDTH = 540;
const HEIGHT = 960;
const FPS = 24;
const TOTAL_FRAMES = 651; // Exact duration of Case 32 (`resolve32.mjs`: 0..186, 186..467, 467..651)

console.log(`[render-case32] Launching headless WebGL studio (${WIDTH}x${HEIGHT} @ ${FPS}fps, ${TOTAL_FRAMES} frames)...`);

const browser = await chromium.launch({
  headless: true,
  args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-webgl", "--ignore-gpu-blocklist"],
});
const context = await browser.newContext({ viewport: { width: WIDTH, height: HEIGHT } });
const page = await context.newPage();

await page.goto(STUDIO_URL, { waitUntil: "networkidle" });
await page.waitForFunction(() => window.__KIMODO_STUDIO__?.ready, { timeout: 45000 });

// Hide HTML UI overlays so the canvas fills the 540x960 portrait frame cleanly
await page.evaluate(
  ({ width, height }) => {
    window.__KIMODO_STUDIO__.setPlaying(false);
    const { THREE, scene, camera, renderer, slotA, slotB } = window.__KIMODO_STUDIO__._debug;
    if (slotA?.vrm?.scene) slotA.vrm.scene.visible = false;
    if (slotB?.vrm?.scene) slotB.vrm.scene.visible = false;

    for (const el of document.querySelectorAll("header, aside, footer, .hud-overlay, .floating-panel")) {
      el.style.display = "none";
    }
    const main = document.querySelector("main") || document.body;
    main.style.position = "fixed";
    main.style.inset = "0";
    main.style.width = `${width}px`;
    main.style.height = `${height}px`;

    renderer.setSize(width, height, true);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();

    // Hide default studio room props so we build the dedicated Case 32 rooms cleanly
    scene.traverse((o) => {
      if (o.name === "StudioEnvironment" || o.name === "TransformControlsGizmo") {
        o.visible = false;
      }
    });
  },
  { width: WIDTH, height: HEIGHT },
);

// Set up the 3 Case 32 rooms, furniture, Polyfork actors, props, and camera shots from `resolve32.mjs`
await page.evaluate(async () => {
  const { THREE, scene, GLTFLoader, interactionApi: api } = window.__KIMODO_STUDIO__._debug;
  const loader = new GLTFLoader();

  const loadPoly = async (url) => {
    const gltf = await loader.loadAsync(url);
    gltf.scene.traverse((o) => {
      if (/attach-(left|right)hand/.test(o.name)) o.visible = false;
      if (o.isMesh) {
        o.castShadow = false;
        o.receiveShadow = false;
      }
    });
    return gltf.scene;
  };

  const sarahRoot = await loadPoly("/models/polyfork/sarah.glb");
  const leoRoot = await loadPoly("/models/polyfork/leo.glb");
  const emmaRoot = await loadPoly("/models/polyfork/emma.glb");
  scene.add(sarahRoot, leoRoot, emmaRoot);

  const stageGroup = new THREE.Group();
  stageGroup.name = "Case32Stage";
  scene.add(stageGroup);

  const box = (size, pos, color, parent = stageGroup) => {
    const m = new THREE.Mesh(
      new THREE.BoxGeometry(...size),
      new THREE.MeshStandardMaterial({ color, roughness: 0.78 }),
    );
    m.position.fromArray(pos);
    parent.add(m);
    return m;
  };

  // --- Room 1: Salon familial lavande (Sarah, origin [-1.95, 0, 1.6]) ---
  const room1 = new THREE.Group();
  box([6.5, 0.06, 6.5], [-2.2, -0.03, 2.0], 0x8b7355, room1); // Warm wood floor
  box([6.5, 3.1, 0.12], [-2.2, 1.55, -0.8], 0xd8d0e5, room1); // Lavender back wall
  box([0.12, 3.1, 6.5], [-5.4, 1.55, 2.0], 0xcfc6de, room1); // Left wall
  box([1.9, 0.78, 0.85], [-3.25, 0.39, 0.8], 0x5b6b82, room1); // Sofa (`prop_canape`)
  box([1.1, 0.42, 0.62], [-3.25, 0.21, 2.95], 0x6e4f35, room1); // Coffee table (`prop_table_basse`)
  stageGroup.add(room1);

  // --- Room 2: Chambre et bureau de jeu (Léo, origin [4.05, 0, 3.2], facing Math.PI) ---
  const room2 = new THREE.Group();
  box([6.0, 0.06, 6.0], [4.0, -0.03, 2.8], 0x4b5563, room2); // Bedroom floor
  box([6.0, 3.1, 0.12], [4.0, 1.55, 1.4], 0x1e293b, room2); // Dark gaming wall behind monitors
  box([0.12, 3.1, 6.0], [6.2, 1.55, 2.8], 0x334155, room2); // Side wall
  // Gaming desk (`office-desk-021eb3` at [4.05, 0, 2.35], top at y=0.75)
  box([1.45, 0.04, 0.70], [4.05, 0.73, 2.42], 0x1f2937, room2);
  box([0.06, 0.72, 0.65], [3.38, 0.36, 2.42], 0x111827, room2);
  box([0.06, 0.72, 0.65], [4.72, 0.36, 2.42], 0x111827, room2);
  // Gaming chair (`office-chair-7c9874` at [4.05, 0, 3.2], seat at y=0.45)
  box([0.52, 0.06, 0.52], [4.05, 0.43, 3.20], 0x2563eb, room2);
  box([0.50, 0.68, 0.07], [4.05, 0.80, 3.44], 0x1d4ed8, room2);
  stageGroup.add(room2);

  // --- Room 3: Suite aux boiseries claires (Emma, origin [-3.25, 0, -1.65], facing 0) ---
  const room3 = new THREE.Group();
  box([6.0, 0.06, 6.0], [-3.0, -0.03, -1.5], 0x9c7a54, room3); // Light wood floor
  box([6.0, 3.1, 0.12], [-3.0, 1.55, -3.4], 0xe2d5c1, room3); // Warm wood-panel back wall
  box([2.2, 0.03, 1.7], [-3.25, 0.015, -1.75], 0x6d597a, room3); // Wool rug (`wool-rug-ab2bd1`)
  box([0.52, 0.55, 0.48], [-1.7, 0.275, -1.7], 0x7c5836, room3); // Side table (`prop_table_appoint`)
  stageGroup.add(room3);

  // Create Case 32 procedural props
  const phoneProp = api.createSlopSmartphoneProp();
  const kbProp = api.createSlopKeyboardProp();
  const mouseProp = api.createSlopMouseProp();
  const leoHeadsetProp = api.createSlopHeadsetProp();
  const monLProp = api.createSlopMonitorProp();
  const monRProp = api.createSlopMonitorProp();
  const emmaCtrlProp = api.createSlopControllerProp();
  const emmaHeadsetProp = api.createSlopHeadsetProp();

  scene.add(
    phoneProp,
    kbProp,
    mouseProp,
    leoHeadsetProp,
    monLProp,
    monRProp,
    emmaCtrlProp,
    emmaHeadsetProp,
  );

  // HUD caption banner for scene / shot / frame / contact error
  const hud = document.createElement("div");
  hud.id = "case32-video-hud";
  hud.style.cssText =
    "position:fixed;left:12px;right:12px;bottom:14px;padding:10px 14px;background:rgba(15,23,42,0.82);color:#f8fafc;font:600 13px/1.35 system-ui,sans-serif;border-radius:10px;border:1px solid rgba(148,163,184,0.3);z-index:9999;";
  document.body.appendChild(hud);

  window.__CASE32_VIDEO_STAGE__ = {
    sarahRoot,
    leoRoot,
    emmaRoot,
    room1,
    room2,
    room3,
    phoneProp,
    kbProp,
    mouseProp,
    leoHeadsetProp,
    monLProp,
    monRProp,
    emmaCtrlProp,
    emmaHeadsetProp,
    hud,
    runtimeSarah: {
      cast: [{ id: "char_sarah", root: sarahRoot }],
      props: [
        {
          def: { id: "prop_smartphone", kind: "smartphone", actor: "char_sarah", position: [0, 0, 0], socket: "RightHand" },
          root: phoneProp,
        },
      ],
    },
    runtimeLeo: {
      cast: [{ id: "char_leo", root: leoRoot }],
      props: [
        {
          def: { id: "prop_clavier", kind: "keyboard", position: [4.15, 0.759, 2.58], rotation: [0, Math.PI, 0], socket: "world" },
          root: kbProp,
        },
        {
          def: { id: "prop_souris", kind: "mouse", position: [3.85, 0.785, 2.72], rotation: [0, 0, 0], socket: "world" },
          root: mouseProp,
        },
        {
          def: { id: "prop_casque_leo", kind: "headset", actor: "char_leo", position: [0, 0.005, 0], socket: "Head" },
          root: leoHeadsetProp,
        },
        {
          def: { id: "prop_ecran_gauche", kind: "monitor", position: [3.65, 0.805, 2.19], rotation: [0, 0, 0], socket: "world" },
          root: monLProp,
        },
        {
          def: { id: "prop_ecran_droit", kind: "monitor", position: [4.36, 0.805, 2.19], rotation: [0, 0, 0], socket: "world" },
          root: monRProp,
        },
      ],
    },
    runtimeEmma: {
      cast: [{ id: "char_emma", root: emmaRoot }],
      props: [
        {
          def: { id: "prop_manette", kind: "controller", actor: "char_emma", position: [0, 0, 0], socket: "RightHand" },
          root: emmaCtrlProp,
        },
        {
          def: { id: "prop_casque_emma", kind: "headset", actor: "char_emma", position: [0, 0.005, 0], socket: "Head" },
          root: emmaHeadsetProp,
        },
      ],
    },
  };
});

// Spawn ffmpeg to encode raw PNG frames into H.264 (+ AAC narration.mp3 if available)
const hasAudio = fs.existsSync(SLOP_NARRATION);
const ffmpegArgs = [
  "-y",
  "-f",
  "image2pipe",
  "-framerate",
  String(FPS),
  "-i",
  "-",
  ...(hasAudio ? ["-i", SLOP_NARRATION] : []),
  "-c:v",
  "libx264",
  "-preset",
  "fast",
  "-crf",
  "20",
  "-pix_fmt",
  "yuv420p",
  ...(hasAudio ? ["-c:a", "aac", "-b:a", "128k", "-shortest"] : []),
  "-movflags",
  "+faststart",
  OUT_LOCAL,
];

const ffmpeg = spawn("ffmpeg", ffmpegArgs, { stdio: ["pipe", "ignore", "pipe"] });
let ffmpegStderr = "";
ffmpeg.stderr.on("data", (chunk) => {
  ffmpegStderr += chunk.toString();
});

let maxErrAcrossFilmMm = 0;
let naturalCount = 0;

for (let frame = 0; frame < TOTAL_FRAMES; frame++) {
  const frameStats = await page.evaluate((f) => {
    const { THREE, scene, camera, renderer, interactionApi: api } = window.__KIMODO_STUDIO__._debug;
    const st = window.__CASE32_VIDEO_STAGE__;

    st.sarahRoot.visible = false;
    st.leoRoot.visible = false;
    st.emmaRoot.visible = false;
    st.room1.visible = false;
    st.room2.visible = false;
    st.room3.visible = false;
    st.phoneProp.visible = false;
    st.kbProp.visible = false;
    st.mouseProp.visible = false;
    st.leoHeadsetProp.visible = false;
    st.monLProp.visible = false;
    st.monRProp.visible = false;
    st.emmaCtrlProp.visible = false;
    st.emmaHeadsetProp.visible = false;

    const lerpArr = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);

    let bridgeReport;
    let sceneLabel = "";
    let shotLabel = "";
    let camPos;
    let camTarget;
    let camFov;

    if (f < 186) {
      // SCENE 1: Sarah (0..185)
      const localF = f;
      st.sarahRoot.visible = true;
      st.room1.visible = true;
      bridgeReport = api.applyKimodoInteractionToSlopRuntime(st.runtimeSarah, {
        localFrame: localF,
        scene: { id: "SCENE_01", startFrame: 0, endFrame: 186 },
        actors: [{ id: "char_sarah", action: { from: [-1.95, 0, 1.6], to: [-1.95, 0, 1.6], heading: 0 } }],
      });
      if (localF < 96) {
        const u = localF / 96;
        camPos = lerpArr([-2.05, 1.45, 4.45], [-2.0, 1.45, 4.1], u);
        camTarget = [-1.95, 1.17, 1.6];
        camFov = 43;
        shotLabel = "SHOT_01 · Appel au salon";
      } else {
        const u = (localF - 96) / Math.max(1, 186 - 96);
        camPos = lerpArr([-2.35, 1.49, 3.12], [-2.35, 1.49, 3.08], u);
        camTarget = [-1.95, 1.39, 1.63];
        camFov = 40;
        shotLabel = "SHOT_02 · Réaction choc (SMS)";
      }
      sceneLabel = "SCÈNE 1 · Sarah (Polyfork)";
    } else if (f < 467) {
      // SCENE 2: Léo (186..466)
      const localF = f - 186;
      st.leoRoot.visible = true;
      st.room2.visible = true;
      bridgeReport = api.applyKimodoInteractionToSlopRuntime(st.runtimeLeo, {
        localFrame: localF,
        scene: { id: "SCENE_02", startFrame: 186, endFrame: 467 },
        actors: [{ id: "char_leo", action: { from: [4.05, 0, 3.2], to: [4.05, 0, 3.2], heading: Math.PI } }],
      });
      if (localF < 130) {
        const u = localF / 130;
        camPos = lerpArr([2.5, 1.5, 4.5], [2.65, 1.43, 4.35], u);
        camTarget = [4.05, 1.03, 2.65];
        camFov = 53;
        shotLabel = "SHOT_03 · Bureau PC & abaissement micro";
      } else {
        const u = (localF - 130) / Math.max(1, 281 - 130);
        camPos = lerpArr([4.94, 1.3, 2.36], [4.92, 1.3, 2.38], u);
        camTarget = [4.04, 1.12, 3.12];
        camFov = 49;
        shotLabel = "SHOT_04 · Ordre au micro & clavier";
      }
      sceneLabel = "SCÈNE 2 · Léo (Polyfork)";
    } else {
      // SCENE 3: Emma (467..650)
      const localF = f - 467;
      st.emmaRoot.visible = true;
      st.room3.visible = true;
      bridgeReport = api.applyKimodoInteractionToSlopRuntime(st.runtimeEmma, {
        localFrame: localF,
        scene: { id: "SCENE_03", startFrame: 467, endFrame: 651 },
        actors: [{ id: "char_emma", action: { from: [-3.25, 0, -1.65], to: [-3.25, 0, -1.65], heading: 0 } }],
      });
      if (localF < 95) {
        const u = localF / 95;
        camPos = lerpArr([-3.25, 1.0, -0.15], [-3.25, 0.94, -0.3], u);
        camTarget = [-3.25, 0.53, -1.65];
        camFov = 52;
        shotLabel = "SHOT_05 · Emma en tailleur (Manette 2 mains)";
      } else {
        const u = (localF - 95) / Math.max(1, 184 - 95);
        camPos = lerpArr([-2.98, 0.95, -0.43], [-3.0, 0.95, -0.45], u);
        camTarget = [-3.25, 0.74, -1.65];
        camFov = 51;
        shotLabel = "SHOT_06 · Réplique & rire";
      }
      sceneLabel = "SCÈNE 3 · Emma (Polyfork)";
    }

    camera.position.fromArray(camPos);
    camera.lookAt(...camTarget);
    camera.fov = camFov;
    camera.updateProjectionMatrix();

    const actorRep = bridgeReport.actors[0];
    const errMm = Number((actorRep.maxContactErrorM * 1000).toFixed(1));
    const isNat = actorRep.anatomicalNaturalness.isNatural;

    st.hud.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;">
        <span><b>PROJET 32 (Polyfork + Kimodo Interaction)</b> · ${sceneLabel}</span>
        <span style="color:#38bdf8;">Frame ${f}/${650} (${(f / 24).toFixed(1)}s)</span>
      </div>
      <div style="margin-top:3px;font-size:12px;color:#cbd5e1;display:flex;justify-content:space-between;">
        <span>${shotLabel}</span>
        <span style="color:#4ade80;">Contact=${errMm}mm · Anatomie=${isNat ? "Naturelle (OK)" : "Corrigée"}</span>
      </div>
    `;

    renderer.render(scene, camera);
    return { errMm, isNat };
  }, frame);

  maxErrAcrossFilmMm = Math.max(maxErrAcrossFilmMm, frameStats.errMm);
  if (frameStats.isNat) naturalCount++;

  const pngBuf = await page.screenshot({ type: "png" });
  const ok = ffmpeg.stdin.write(pngBuf);
  if (!ok) {
    await new Promise((resolve) => ffmpeg.stdin.once("drain", resolve));
  }

  if (frame % 100 === 0 || frame === TOTAL_FRAMES - 1) {
    console.log(
      `[render-case32] Frame ${frame + 1}/${TOTAL_FRAMES} rendered (maxContactErr=${maxErrAcrossFilmMm.toFixed(1)}mm, natural=${naturalCount}/${frame + 1})`,
    );
  }
}

ffmpeg.stdin.end();
const exitCode = await new Promise((resolve) => ffmpeg.on("close", resolve));
await browser.close();

if (exitCode !== 0) {
  throw new Error(`ffmpeg failed with code ${exitCode}:\n${ffmpegStderr}`);
}

if (fs.existsSync(path.dirname(OUT_DIST))) {
  fs.copyFileSync(OUT_LOCAL, OUT_DIST);
}

const stat = fs.statSync(OUT_LOCAL);
console.log(
  JSON.stringify(
    {
      ok: true,
      framesRendered: TOTAL_FRAMES,
      fps: FPS,
      durationSec: Number((TOTAL_FRAMES / FPS).toFixed(3)),
      withNarrationAudio: hasAudio,
      maxContactErrorMm: maxErrAcrossFilmMm,
      anatomicallyNaturalFrames: `${naturalCount}/${TOTAL_FRAMES}`,
      fileSizeKb: Math.round(stat.size / 1024),
      localFile: OUT_LOCAL,
      publicUrl: `${STUDIO_URL}/case32_polyfork_full.mp4`,
    },
    null,
    2,
  ),
);
