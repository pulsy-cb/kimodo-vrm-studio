#!/usr/bin/env node
/**
 * End-to-End Fast-Cut YouTube Short Renderer for Project `cEIXddIdtFI`
 * ("He Hacked His School One Last Time", 849 frames @ 24 fps = 35.375s)
 * fetched directly from `http://127.0.0.1:8005` (`studio3d` API).
 *
 * Implements:
 * - Live API fetch from `http://127.0.0.1:8005/api/studio/v2/projects/cEIXddIdtFI/sources`,
 *   `/analyses`, and `/api/studio/v1/projects/cEIXddIdtFI/preparations/<jobId>/result`.
 * - 26 Fast-Paced Camera Cuts (~1.35s average cut length) with punch-in cubic easing,
 *   prop close-up inserts, over-the-shoulder reaction shots, CCTV high-angle, and explosion camera shake.
 * - Fluid continuous character motion (`evaluateFluidShortCharacterPose` + `sampleFluidTrajectory`)
 *   across all 6 Polyfork characters (`CHAR_JASON`, `CHAR_PROVISEUR`, `CHAR_SOEUR`, `CHAR_PROFESSEUR`,
 *   `CHAR_AGENT_SECURITE_1`, `CHAR_AGENT_SECURITE_2`) with speed-adaptive gait, continuous head/neck
 *   gaze tracking, thoracic breathing, speech-synced gestures, and `enforceAnatomicalPostureNaturalness`.
 * - Dynamic 3D VFX (battery overheating & spark explosion, pulsing red corridor fire alarm,
 *   ripped wall control box cover, red->green electronic lock LED, CCTV HUD, and word-by-word dynamic subtitles).
 */
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { chromium } from "../frontend/node_modules/playwright/index.mjs";

const PROJECT_ID = process.argv[2] || "cEIXddIdtFI";
const API_BASE = process.env.NOUVEAU_API_URL || "http://127.0.0.1:8005";
const STUDIO_URL = process.env.STUDIO_URL || "http://127.0.0.1:5192";
const NOUVEAU_ROOT = path.resolve(process.env.HOME || "/home/azy", "Musique/nouveau");

const OUT_LOCAL = path.resolve(`.local/generalization/short_${PROJECT_ID}_fastcut.mp4`);
const OUT_DIST = path.resolve(`frontend/dist/short_${PROJECT_ID}_fastcut.mp4`);
fs.mkdirSync(path.dirname(OUT_LOCAL), { recursive: true });

async function fetchJson(url) {
  const res = await fetch(url, { headers: { "X-UI-Client": "reproduction" } });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  return res.json();
}

console.log(`[short-director] Fetching project ${PROJECT_ID} from ${API_BASE}...`);
const sources = await fetchJson(`${API_BASE}/api/studio/v2/projects/${PROJECT_ID}/sources`);
const analyses = await fetchJson(`${API_BASE}/api/studio/v2/projects/${PROJECT_ID}/analyses`);
const latestJob = analyses.analyses?.find((a) => a.status === "succeeded") || analyses.analyses?.[0];
if (!latestJob) throw new Error(`No succeeded analysis found for project ${PROJECT_ID}`);

const candidate = await fetchJson(
  `${API_BASE}/api/studio/v1/projects/${PROJECT_ID}/preparations/${latestJob.id}/result`,
);

// Resolve TTS audio path and word-level timestamps via read-only sqlite query
const readDb = JSON.parse(
  execFileSync(
    "python3",
    [
      path.resolve(process.env.HOME || "/home/azy", "Musique/slop-newyork/scripts/studio-read-nouveau.py"),
      NOUVEAU_ROOT,
      PROJECT_ID,
      latestJob.id,
      candidate.candidateId,
      String(sources.selectedTtsId),
    ],
    { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
  ),
);

let relAudio = readDb.tts.audio_path;
if (relAudio.startsWith("/downloads/")) relAudio = relAudio.slice(1);
const audioPath = path.resolve(NOUVEAU_ROOT, relAudio);
const wordSegments = JSON.parse(readDb.tts.transcript || "[]");

const FPS = candidate.draft.project.fps || 24;
const TOTAL_FRAMES = Math.round(candidate.draft.project.durationSeconds * FPS); // 849 frames
// Per-character Polyfork assets resolved by `node scripts/polyfork_assets.mjs cast <projectId>` (missing file = fallback models)
const CAST_FILE = path.resolve(`frontend/public/casts/${PROJECT_ID}.json`);
const CAST = fs.existsSync(CAST_FILE) ? JSON.parse(fs.readFileSync(CAST_FILE, "utf8")).characters : null;
console.log(`[short-director] Cast: ${CAST ? Object.values(CAST).map((c) => c.assetId).join(", ") : "none (fallback models)"}`);
const WIDTH = 540;
const HEIGHT = 960;

console.log(
  `[short-director] Loaded "${sources.title}" (${candidate.candidateId}, ${TOTAL_FRAMES} frames @ ${FPS}fps = ${candidate.draft.project.durationSeconds}s, audio=${path.basename(audioPath)})`,
);

// Build the 26 Fast-Paced Camera Cuts (~1.35s per cut) synchronized to the narration and action beats
const FAST_CUTS = [
  // ================= SCENE 1: BUREAU DU PROVISEUR (0..169f / 0.00..7.04s — 6 CUTS) =================
  {
    id: "S1_CUT_01_WIDE_PUSH",
    sceneId: "SCENE_01",
    label: "Plan 1 · Confrontation Bureau",
    startFrame: 0,
    endFrame: 34,
    easing: "punch_in",
    shakeIntensity: 0.003,
    from: { pos: [1.15, 1.56, 2.15], target: [0.0, 1.12, -0.35], fovDeg: 54 },
    to: { pos: [0.85, 1.46, 1.75], target: [0.0, 1.16, -0.45], fovDeg: 48 },
  },
  {
    id: "S1_CUT_02_INSERT_BADGE",
    sceneId: "SCENE_01",
    label: "Plan 2 · Insert Badge Cloné",
    startFrame: 34,
    endFrame: 66,
    easing: "punch_in",
    shakeIntensity: 0.004,
    from: { pos: [0.52, 1.08, 0.32], target: [0.08, 0.78, -0.18], fovDeg: 28 },
    to: { pos: [0.38, 0.98, 0.18], target: [0.08, 0.77, -0.20], fovDeg: 24 },
  },
  {
    id: "S1_CUT_03_PROVISEUR_AUTHORITY",
    sceneId: "SCENE_01",
    label: "Plan 3 · Contre-plongée Proviseur",
    startFrame: 66,
    endFrame: 105,
    easing: "smooth",
    shakeIntensity: 0.003,
    from: { pos: [-0.45, 1.18, 0.85], target: [0.0, 1.38, -0.95], fovDeg: 32 },
    to: { pos: [-0.32, 1.22, 0.62], target: [0.0, 1.40, -0.95], fovDeg: 29 },
  },
  {
    id: "S1_CUT_04_JASON_CLOSEUP",
    sceneId: "SCENE_01",
    label: "Plan 4 · Gros plan Jason",
    startFrame: 105,
    endFrame: 132,
    easing: "punch_in",
    shakeIntensity: 0.003,
    from: { pos: [0.38, 1.24, -0.35], target: [0.0, 1.16, 1.12], fovDeg: 28 },
    to: { pos: [0.28, 1.22, -0.15], target: [0.0, 1.16, 1.12], fovDeg: 25 },
  },
  {
    id: "S1_CUT_05_ULTIMATUM_LEAN",
    sceneId: "SCENE_01",
    label: "Plan 5 · Ultimatum (« Un seul hack de plus »)",
    startFrame: 132,
    endFrame: 153,
    easing: "punch_in",
    shakeIntensity: 0.005,
    from: { pos: [0.28, 1.26, 0.42], target: [0.0, 1.32, -0.88], fovDeg: 30 },
    to: { pos: [0.16, 1.24, 0.22], target: [0.0, 1.30, -0.88], fovDeg: 26 },
  },
  {
    id: "S1_CUT_06_JASON_NOD",
    sceneId: "SCENE_01",
    label: "Plan 6 · Réaction grave de Jason",
    startFrame: 153,
    endFrame: 169,
    easing: "smooth",
    shakeIntensity: 0.003,
    from: { pos: [-0.26, 1.22, 0.10], target: [0.0, 1.15, 1.12], fovDeg: 25 },
    to: { pos: [-0.20, 1.20, 0.25], target: [0.0, 1.15, 1.12], fovDeg: 24 },
  },

  // ================= SCENE 2: LABO DE ROBOTIQUE (169..246f / 7.04..10.25s — 4 CUTS) =================
  {
    id: "S2_CUT_07_LAB_ESTABLISH",
    sceneId: "SCENE_02",
    label: "Plan 7 · Labo de Robotique (Maya)",
    startFrame: 169,
    endFrame: 189,
    easing: "punch_in",
    shakeIntensity: 0.004,
    from: { pos: [1.05, 1.38, -0.45], target: [0.0, 1.05, 0.72], fovDeg: 40 },
    to: { pos: [0.78, 1.30, -0.22], target: [0.0, 1.02, 0.72], fovDeg: 35 },
  },
  {
    id: "S2_CUT_08_INSERT_BATTERY",
    sceneId: "SCENE_02",
    label: "Plan 8 · Insert Batterie en surchauffe",
    startFrame: 189,
    endFrame: 204,
    easing: "punch_in",
    shakeIntensity: 0.008,
    from: { pos: [0.38, 1.02, 0.12], target: [0.0, 0.82, 0.52], fovDeg: 28 },
    to: { pos: [0.24, 0.94, 0.24], target: [0.0, 0.82, 0.52], fovDeg: 23 },
  },
  {
    id: "S2_CUT_09_EXPLOSION_IMPACT",
    sceneId: "SCENE_02",
    label: "Plan 9 · EXPLOSION & Recul de Maya",
    startFrame: 204,
    endFrame: 226,
    easing: "whip_out",
    shakeIntensity: 0.028,
    from: { pos: [-0.55, 1.25, 0.05], target: [0.08, 1.08, 1.15], fovDeg: 38, rollRad: 0.04 },
    to: { pos: [-0.85, 1.32, -0.25], target: [0.18, 1.12, 1.38], fovDeg: 44, rollRad: -0.02 },
  },
  {
    id: "S2_CUT_10_TURN_TO_EXIT",
    sceneId: "SCENE_02",
    label: "Plan 10 · Maya piégée par les flammes",
    startFrame: 226,
    endFrame: 246,
    easing: "punch_in",
    shakeIntensity: 0.014,
    from: { pos: [0.95, 1.28, 0.65], target: [0.22, 1.18, 1.50], fovDeg: 34 },
    to: { pos: [0.72, 1.24, 0.82], target: [0.25, 1.18, 1.55], fovDeg: 30 },
  },

  // ================= SCENE 3: COULOIR DU LYCÉE EN URGENCE (246..627f / 10.25..26.125s — 10 CUTS) =================
  {
    id: "S3_CUT_11_JASON_SPRINT",
    sceneId: "SCENE_03",
    label: "Plan 11 · Course de Jason sous l'alarme",
    startFrame: 246,
    endFrame: 288,
    easing: "punch_in",
    shakeIntensity: 0.012,
    from: { pos: [0.55, 1.36, 2.25], target: [-0.45, 1.18, -0.60], fovDeg: 44 },
    to: { pos: [0.35, 1.34, 1.85], target: [-0.82, 1.18, 0.85], fovDeg: 38 },
  },
  {
    id: "S3_CUT_12_LOCKED_HANDLE",
    sceneId: "SCENE_03",
    label: "Plan 12 · Insert Poignée verrouillée (« sauf une »)",
    startFrame: 288,
    endFrame: 324,
    easing: "punch_in",
    shakeIntensity: 0.015,
    from: { pos: [-0.15, 1.26, 1.75], target: [-0.98, 1.15, 1.05], fovDeg: 32 },
    to: { pos: [-0.28, 1.22, 1.52], target: [-1.02, 1.12, 1.05], fovDeg: 27 },
  },
  {
    id: "S3_CUT_13_MAYA_BEHIND_GLASS",
    sceneId: "SCENE_03",
    label: "Plan 13 · Maya derrière la vitre en feu",
    startFrame: 324,
    endFrame: 368,
    easing: "punch_in",
    shakeIntensity: 0.012,
    from: { pos: [-0.38, 1.38, 0.92], target: [-1.32, 1.28, 1.12], fovDeg: 30 },
    to: { pos: [-0.52, 1.36, 0.98], target: [-1.32, 1.28, 1.12], fovDeg: 26 },
  },
  {
    id: "S3_CUT_14_TEACHER_RUNNING",
    sceneId: "SCENE_03",
    label: "Plan 14 · Professeur accourant avec passe-partout",
    startFrame: 368,
    endFrame: 414,
    easing: "punch_in",
    shakeIntensity: 0.012,
    from: { pos: [-0.42, 1.35, 0.45], target: [0.25, 1.22, -4.5], fovDeg: 40 },
    to: { pos: [-0.35, 1.32, 0.15], target: [0.18, 1.22, -2.5], fovDeg: 34 },
  },
  {
    id: "S3_CUT_15_JASON_DECISION",
    sceneId: "SCENE_03",
    label: "Plan 15 · « Mais Jason n'attend pas »",
    startFrame: 414,
    endFrame: 456,
    easing: "punch_in",
    shakeIntensity: 0.009,
    from: { pos: [0.25, 1.38, 1.55], target: [-0.85, 1.28, 0.85], fovDeg: 32 },
    to: { pos: [0.12, 1.36, 1.32], target: [-0.85, 1.26, 0.82], fovDeg: 28 },
  },
  {
    id: "S3_CUT_16_RIP_WALL_BOX",
    sceneId: "SCENE_03",
    label: "Plan 16 · Insert Arrachage du boîtier mural",
    startFrame: 456,
    endFrame: 502,
    easing: "punch_in",
    shakeIntensity: 0.018,
    from: { pos: [-0.12, 1.34, 0.25], target: [-1.05, 1.22, 0.72], fovDeg: 30 },
    to: { pos: [-0.24, 1.28, 0.38], target: [-1.08, 1.20, 0.72], fovDeg: 25 },
  },
  {
    id: "S3_CUT_17_PLUG_SMARTPHONE",
    sceneId: "SCENE_03",
    label: "Plan 17 · Insert Branchement du smartphone",
    startFrame: 502,
    endFrame: 538,
    easing: "punch_in",
    shakeIntensity: 0.008,
    from: { pos: [-0.28, 1.24, 1.28], target: [-1.02, 1.16, 0.74], fovDeg: 26 },
    to: { pos: [-0.36, 1.22, 1.15], target: [-1.04, 1.16, 0.74], fovDeg: 22 },
  },
  {
    id: "S3_CUT_18_LOCK_GREEN",
    sceneId: "SCENE_03",
    label: "Plan 18 · Forçage du verrou (Voyant VERT)",
    startFrame: 538,
    endFrame: 564,
    easing: "punch_in",
    shakeIntensity: 0.007,
    from: { pos: [0.48, 1.38, -0.35], target: [-0.95, 1.24, 0.85], fovDeg: 40 },
    to: { pos: [0.35, 1.34, -0.15], target: [-0.95, 1.24, 0.85], fovDeg: 35 },
  },
  {
    id: "S3_CUT_19_DOOR_OPENS_RESCUE",
    sceneId: "SCENE_03",
    label: "Plan 19 · Ouverture de la porte & libération de Maya",
    startFrame: 564,
    endFrame: 596,
    easing: "whip_out",
    shakeIntensity: 0.008,
    from: { pos: [0.55, 1.38, 1.85], target: [-0.88, 1.18, 0.95], fovDeg: 38 },
    to: { pos: [0.68, 1.40, 1.65], target: [-0.55, 1.18, 0.45], fovDeg: 40 },
  },
  {
    id: "S3_CUT_20_CCTV_HIGH_ANGLE",
    sceneId: "SCENE_03",
    label: "Plan 20 · Plongée Caméra de Surveillance (CCTV REC)",
    startFrame: 596,
    endFrame: 627,
    easing: "smooth",
    shakeIntensity: 0.002,
    from: { pos: [0.85, 2.55, -1.25], target: [-0.65, 1.15, 0.75], fovDeg: 46 },
    to: { pos: [0.75, 2.48, -1.05], target: [-0.65, 1.18, 0.78], fovDeg: 42 },
  },

  // ================= SCENE 4: BUREAU & AGENTS DE SÉCURITÉ (627..849f / 26.125..35.375s — 6 CUTS) =================
  {
    id: "S4_CUT_21_SECURITY_REVIEW",
    sceneId: "SCENE_04",
    label: "Plan 21 · Visionnage vidéo par la sécurité",
    startFrame: 627,
    endFrame: 672,
    easing: "punch_in",
    shakeIntensity: 0.003,
    from: { pos: [0.95, 1.56, 1.85], target: [-0.45, 1.18, -0.45], fovDeg: 52 },
    to: { pos: [0.72, 1.48, 1.45], target: [-0.45, 1.18, -0.48], fovDeg: 46 },
  },
  {
    id: "S4_CUT_22_PROVISEUR_COLD_STARE",
    sceneId: "SCENE_04",
    label: "Plan 22 · Regard glacial du Proviseur",
    startFrame: 672,
    endFrame: 710,
    easing: "punch_in",
    shakeIntensity: 0.003,
    from: { pos: [-0.52, 1.38, 0.25], target: [-0.12, 1.38, -0.82], fovDeg: 32 },
    to: { pos: [-0.38, 1.40, 0.02], target: [-0.16, 1.40, -0.80], fovDeg: 27 },
  },
  {
    id: "S4_CUT_23_ORDER_DELETE",
    sceneId: "SCENE_04",
    label: "Plan 23 · « Supprimez ça. » (Geste d'autorité)",
    startFrame: 710,
    endFrame: 748,
    easing: "punch_in",
    shakeIntensity: 0.004,
    from: { pos: [-0.65, 1.40, 0.85], target: [-0.22, 1.26, -0.78], fovDeg: 38 },
    to: { pos: [-0.52, 1.36, 0.58], target: [-0.22, 1.28, -0.78], fovDeg: 34 },
  },
  {
    id: "S4_CUT_24_GUARDS_REACTION",
    sceneId: "SCENE_04",
    label: "Plan 24 · Échange de regards des agents Miller & Davis",
    startFrame: 748,
    endFrame: 782,
    easing: "punch_in",
    shakeIntensity: 0.003,
    from: { pos: [0.42, 1.38, -0.15], target: [-0.75, 1.28, -0.45], fovDeg: 32 },
    to: { pos: [0.25, 1.36, -0.18], target: [-0.75, 1.28, -0.45], fovDeg: 28 },
  },
  {
    id: "S4_CUT_25_INSERT_DELETE_KEY",
    sceneId: "SCENE_04",
    label: "Plan 25 · Insert Suppression de la vidéo sur console",
    startFrame: 782,
    endFrame: 816,
    easing: "punch_in",
    shakeIntensity: 0.004,
    from: { pos: [-0.15, 1.12, 0.18], target: [-0.52, 0.85, -0.32], fovDeg: 28 },
    to: { pos: [-0.22, 1.04, 0.05], target: [-0.52, 0.82, -0.32], fovDeg: 24 },
  },
  {
    id: "S4_CUT_26_FINAL_AUTHORITY",
    sceneId: "SCENE_04",
    label: "Plan 26 · « Jason a agi sous mes ordres. »",
    startFrame: 816,
    endFrame: 849,
    easing: "smooth",
    shakeIntensity: 0.002,
    from: { pos: [0.48, 1.36, 0.35], target: [-0.35, 1.25, -0.65], fovDeg: 32 },
    to: { pos: [0.35, 1.34, 0.22], target: [-0.28, 1.28, -0.72], fovDeg: 28 },
  },
];

const browser = await chromium.launch({
  headless: true,
  args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-webgl", "--ignore-gpu-blocklist"],
});
const context = await browser.newContext({ viewport: { width: WIDTH, height: HEIGHT } });
const page = await context.newPage();

await page.goto(STUDIO_URL, { waitUntil: "networkidle" });
await page.waitForFunction(() => window.__KIMODO_STUDIO__?.ready, { timeout: 45000 });

// Configure full-bleed 9:16 portrait canvas and build all 3 sets + 6 Polyfork actors + props
await page.evaluate(
  async ({ width, height, fastCuts, wordSegments, cast }) => {
    window.__KIMODO_STUDIO__.setPlaying(false);
    const { THREE, scene, camera, renderer, slotA, slotB, GLTFLoader, SkeletonUtils, interactionApi: api } =
      window.__KIMODO_STUDIO__._debug;

    if (slotA?.vrm?.scene) slotA.vrm.scene.visible = false;
    if (slotB?.vrm?.scene) slotB.vrm.scene.visible = false;

    for (const el of document.querySelectorAll(
      "header, aside, footer, .hud-overlay, .floating-panel, #telemetry, #scene-labels, .scene-label",
    )) {
      el.style.display = "none";
    }
    const viewport = document.getElementById("viewport");
    if (viewport) {
      for (const child of viewport.children) {
        if (child.tagName !== "CANVAS") {
          child.style.display = "none";
        }
      }
    }
    const main = document.querySelector("main") || document.body;
    main.style.position = "fixed";
    main.style.inset = "0";
    main.style.width = `${width}px`;
    main.style.height = `${height}px`;

    renderer.setSize(width, height, true);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();

    for (const child of [...scene.children]) {
      if (!child.isLight) {
        child.visible = false;
      }
    }

    const loader = new GLTFLoader();
    const loadPoly = async (url, scale = 1) => {
      const gltf = await loader.loadAsync(url);
      gltf.scene.traverse((o) => {
        if (/attach-(left|right)hand/.test(o.name)) o.visible = false;
      });
      gltf.scene.scale.setScalar(scale);
      scene.add(gltf.scene);
      return {
        root: gltf.scene,
        session: new api.InteractionSession(gltf.scene),
      };
    };

    // Cast resolved by `scripts/polyfork_assets.mjs cast <projectId>`: one real Polyfork character per story character.
    const FALLBACK = {
      CHAR_JASON: "/models/polyfork/leo.glb",
      CHAR_PROVISEUR: "/models/polyfork/owner.glb",
      CHAR_SOEUR: "/models/polyfork/emma.glb",
      CHAR_PROFESSEUR: "/models/polyfork/owner.glb",
      CHAR_AGENT_SECURITE_1: "/models/polyfork/sarah.glb",
      CHAR_AGENT_SECURITE_2: "/models/polyfork/leo.glb",
    };
    const loadCast = (charId) => loadPoly(cast?.[charId]?.glb ?? FALLBACK[charId], cast?.[charId]?.scale ?? 1);
    const jason = await loadCast("CHAR_JASON");
    const proviseur = await loadCast("CHAR_PROVISEUR");
    const maya = await loadCast("CHAR_SOEUR");
    const professeur = await loadCast("CHAR_PROFESSEUR");
    const agentMiller = await loadCast("CHAR_AGENT_SECURITE_1");
    const agentDavis = await loadCast("CHAR_AGENT_SECURITE_2");

    const addBox = (parent, size, pos, color, emissive = 0, opacity = 1.0) => {
      const m = new THREE.Mesh(
        new THREE.BoxGeometry(...size),
        new THREE.MeshStandardMaterial({
          color,
          roughness: 0.72,
          emissive,
          emissiveIntensity: emissive ? 0.85 : 0,
          transparent: opacity < 1.0,
          opacity,
        }),
      );
      m.position.fromArray(pos);
      parent.add(m);
      return m;
    };

    // ==================== SET 1 & 4: ACADEMIE_ADMINISTRATION ====================
    const setAdmin = new THREE.Group();
    addBox(setAdmin, [7.0, 0.06, 7.0], [0, -0.03, 0], 0x5c4033); // Warm parquet floor
    addBox(setAdmin, [7.0, 3.4, 0.14], [0, 1.7, -2.2], 0x1e293b); // Wood/slate back wall
    addBox(setAdmin, [0.14, 3.4, 7.0], [-2.6, 1.7, 0], 0x334155); // Left wall
    addBox(setAdmin, [1.8, 2.2, 0.35], [1.3, 1.1, -1.95], 0x451a03); // Bookcase
    // Executive Desk (`office-desk`, top at y = 0.76m, centered at [0, 0, -0.32])
    addBox(setAdmin, [1.65, 0.05, 0.78], [0, 0.74, -0.32], 0x451a03);
    addBox(setAdmin, [1.55, 0.72, 0.06], [0, 0.36, 0.02], 0x290f02);
    addBox(setAdmin, [0.08, 0.72, 0.72], [-0.76, 0.36, -0.32], 0x290f02);
    addBox(setAdmin, [0.08, 0.72, 0.72], [0.76, 0.36, -0.32], 0x290f02);
    // Visitor chair for Jason (`[0, 0, 1.15]`, seat at y = 0.45m)
    addBox(setAdmin, [0.54, 0.06, 0.54], [0, 0.43, 1.15], 0x1e293b);
    addBox(setAdmin, [0.54, 0.55, 0.06], [0, 0.72, 1.40], 0x1e293b);
    // Cloned security badge (`PROP_BADGE_CLONE`) on the desk
    const propBadge = addBox(setAdmin, [0.09, 0.008, 0.06], [0.08, 0.77, -0.20], 0x38bdf8, 0x0284c7);
    // Security Console Monitor & Keyboard on left side of desk (`[-0.50, 0.77, -0.32]`)
    const adminMonitor = api.createSlopMonitorProp();
    adminMonitor.position.set(-0.48, 0.81, -0.34);
    adminMonitor.rotation.y = 0.45;
    const adminScreenGlow = addBox(setAdmin, [0.52, 0.28, 0.01], [-0.47, 1.04, -0.32], 0x38bdf8, 0x0284c7);
    adminScreenGlow.rotation.y = 0.45;
    const adminKeyboard = api.createSlopKeyboardProp();
    adminKeyboard.position.set(-0.52, 0.775, -0.18);
    adminKeyboard.rotation.y = 0.45;
    setAdmin.add(adminMonitor, adminKeyboard);
    scene.add(setAdmin);

    // ==================== SET 2: LYCEE_CLASSE (Labo de Robotique) ====================
    const setLab = new THREE.Group();
    addBox(setLab, [6.5, 0.06, 6.5], [0, -0.03, 0.8], 0x374151); // Lab tile floor
    addBox(setLab, [6.5, 3.2, 0.14], [0, 1.6, -1.6], 0x1f2937); // Blackboard wall
    addBox(setLab, [3.2, 1.2, 0.05], [0, 1.7, -1.5], 0x064e3b); // Teaching board
    // Lab workbench (`pupil-table` at `[0, 0, 0.52]`, top at y = 0.76m)
    addBox(setLab, [1.35, 0.04, 0.68], [0, 0.74, 0.52], 0x9ca3af);
    addBox(setLab, [0.06, 0.72, 0.62], [-0.62, 0.36, 0.52], 0x4b5563);
    addBox(setLab, [0.06, 0.72, 0.62], [0.62, 0.36, 0.52], 0x4b5563);
    // Robotics Battery Module (`PROP_BATTERIE_ROBOTIQUE`)
    const propBattery = addBox(setLab, [0.22, 0.12, 0.16], [0, 0.82, 0.52], 0xf59e0b, 0xd97706);
    // Spark / Explosion particle spheres
    const sparksGroup = new THREE.Group();
    for (let i = 0; i < 18; i++) {
      const sp = new THREE.Mesh(
        new THREE.SphereGeometry(0.028, 8, 8),
        new THREE.MeshStandardMaterial({ color: 0xfef08a, emissive: 0xf97316, emissiveIntensity: 2.2 }),
      );
      sp.userData.dir = new THREE.Vector3(
        (Math.random() - 0.5) * 2.2,
        0.5 + Math.random() * 1.8,
        (Math.random() - 0.2) * 2.0,
      );
      sparksGroup.add(sp);
    }
    sparksGroup.position.set(0, 0.85, 0.52);
    setLab.add(sparksGroup);
    scene.add(setLab);

    // ==================== SET 3: LYCEE_COULOIR (Couloir & Porte Vitrée) ====================
    const setCorridor = new THREE.Group();
    addBox(setCorridor, [3.6, 0.06, 12.0], [0, -0.03, -1.5], 0x475569); // Corridor floor
    addBox(setCorridor, [0.14, 3.2, 12.0], [1.65, 1.6, -1.5], 0x64748b); // Right corridor wall + lockers
    addBox(setCorridor, [0.38, 1.9, 4.5], [1.42, 0.95, -2.5], 0x1d4ed8); // Blue school locker bank
    // Left partition wall with doorway at z = [0.75..1.55], x = -1.10
    addBox(setCorridor, [0.14, 3.2, 6.2], [-1.10, 1.6, -2.4], 0x64748b);
    addBox(setCorridor, [0.14, 3.2, 3.5], [-1.10, 1.6, 3.3], 0x64748b);
    addBox(setCorridor, [0.14, 0.9, 0.85], [-1.10, 2.75, 1.12], 0x64748b);
    // Pivoting Classroom Door (`x = -1.10, z = 1.52`, hinges at z = 1.52)
    const doorPivot = new THREE.Group();
    doorPivot.position.set(-1.10, 0, 1.52);
    addBox(doorPivot, [0.07, 2.2, 0.82], [0, 1.1, -0.41], 0x7c2d12); // Door leaf
    addBox(doorPivot, [0.03, 0.85, 0.52], [0, 1.48, -0.41], 0x93c5fd, 0xf97316, 0.42); // Fire-lit window glass
    addBox(doorPivot, [0.14, 0.04, 0.12], [0.06, 1.05, -0.72], 0xe2e8f0); // Door handle
    setCorridor.add(doorPivot);

    // Wall Electronic Control Box (`PROP_BOITIER_MURAL` at `[-1.03, 1.20, 0.72]`)
    addBox(setCorridor, [0.06, 0.28, 0.20], [-1.03, 1.20, 0.72], 0x1e293b);
    const boxCover = addBox(setCorridor, [0.03, 0.28, 0.20], [-0.99, 1.20, 0.72], 0x475569);
    const boxLed = addBox(setCorridor, [0.02, 0.04, 0.04], [-1.00, 1.29, 0.72], 0xef4444, 0xef4444);

    // Security Camera (`CCTV`) high on the corridor wall (`[0.85, 2.68, -1.35]`)
    addBox(setCorridor, [0.16, 0.12, 0.26], [0.85, 2.68, -1.35], 0xe2e8f0);
    // Red Fire Alarm Strobe Light
    const alarmLight = new THREE.PointLight(0xff2200, 0, 8.0);
    alarmLight.position.set(0.0, 2.85, 0.8);
    setCorridor.add(alarmLight);
    scene.add(setCorridor);

    // Handheld props for Scene 3 (`PROP_TELEPHONE_JASON` & `PROP_PASSE_PARTOUT`)
    const jasonPhone = api.createSlopSmartphoneProp();
    const teacherKeys = addBox(scene, [0.08, 0.08, 0.03], [0, -10, 0], 0xfacc15, 0xeab308);

    // Dynamic Subtitle & Shot HUD overlay
    const topBadge = document.createElement("div");
    topBadge.style.cssText =
      "position:fixed;top:14px;left:14px;right:14px;display:flex;justify-content:space-between;align-items:center;padding:7px 12px;background:rgba(15,23,42,0.78);color:#f8fafc;font:600 11px/1.2 system-ui,sans-serif;border-radius:8px;border:1px solid rgba(148,163,184,0.28);z-index:9999;";
    document.body.appendChild(topBadge);

    const subBox = document.createElement("div");
    subBox.style.cssText =
      "position:fixed;left:18px;right:18px;bottom:26px;text-align:center;pointer-events:none;z-index:9999;";
    document.body.appendChild(subBox);

    window.__SHORT_STAGE__ = {
      fastCuts,
      wordSegments,
      jason,
      proviseur,
      maya,
      professeur,
      agentMiller,
      agentDavis,
      setAdmin,
      setLab,
      setCorridor,
      propBadge,
      adminScreenGlow,
      adminKeyboard,
      propBattery,
      sparksGroup,
      doorPivot,
      boxCover,
      boxLed,
      alarmLight,
      jasonPhone,
      teacherKeys,
      topBadge,
      subBox,
    };
  },
  { width: WIDTH, height: HEIGHT, fastCuts: FAST_CUTS, wordSegments, cast: CAST },
);

const ffmpegArgs = [
  "-y",
  "-f",
  "image2pipe",
  "-vcodec",
  "mjpeg",
  "-framerate",
  String(FPS),
  "-i",
  "-",
  "-i",
  audioPath,
  "-c:v",
  "libx264",
  "-preset",
  "veryfast",
  "-crf",
  "20",
  "-pix_fmt",
  "yuv420p",
  "-c:a",
  "aac",
  "-b:a",
  "128k",
  "-shortest",
  "-movflags",
  "+faststart",
  OUT_LOCAL,
];

const ffmpeg = spawn("ffmpeg", ffmpegArgs, { stdio: ["pipe", "ignore", "pipe"] });
let ffmpegStderr = "";
ffmpeg.stderr.on("data", (chunk) => {
  ffmpegStderr += chunk.toString();
});

let naturalFrames = 0;

for (let frame = 0; frame < TOTAL_FRAMES; frame++) {
  const frameStats = await page.evaluate((f) => {
    const { THREE, scene, camera, renderer, interactionApi: api } = window.__KIMODO_STUDIO__._debug;
    const st = window.__SHORT_STAGE__;
    const tGlobal = f / 24;

    // 1. Evaluate Fast-Cut Camera
    const camEval = api.evaluateShortCameraCut(st.fastCuts, f, 24);
    camera.position.fromArray(camEval.position);
    camera.up.set(Math.sin(camEval.rollRad), Math.cos(camEval.rollRad), 0);
    camera.lookAt(...camEval.target);
    camera.fov = camEval.fovDeg;
    camera.updateProjectionMatrix();

    // Hide all sets & actors first
    st.setAdmin.visible = false;
    st.setLab.visible = false;
    st.setCorridor.visible = false;
    st.jason.root.visible = false;
    st.proviseur.root.visible = false;
    st.maya.root.visible = false;
    st.professeur.root.visible = false;
    st.agentMiller.root.visible = false;
    st.agentDavis.root.visible = false;
    st.jasonPhone.visible = false;
    st.teacherKeys.visible = false;
    st.alarmLight.intensity = 0;

    let allNatural = true;

    if (f < 169) {
      // ==================== SCENE 1: BUREAU DU PROVISEUR (0..7.04s) ====================
      const tLocal = tGlobal;
      st.setAdmin.visible = true;
      st.jason.root.visible = true;
      st.proviseur.root.visible = true;
      st.propBadge.visible = true;

      // Proviseur trajectory & gestures
      const provTraj = api.sampleFluidTrajectory(
        [
          { timeSeconds: 0.0, positionMeters: { x: 0, y: 0, z: -1.05 }, yawDegrees: 0 },
          { timeSeconds: 4.4, positionMeters: { x: 0, y: 0, z: -0.96 }, yawDegrees: 0 },
          { timeSeconds: 5.4, positionMeters: { x: 0, y: 0, z: -0.86 }, yawDegrees: 0 },
          { timeSeconds: 7.05, positionMeters: { x: 0, y: 0, z: -0.86 }, yawDegrees: 0 },
        ],
        tLocal,
      );
      const isUltimatum = tLocal >= 4.4;
      const badgeTap = Math.sin(tLocal * 7.5) * 0.025;
      const provRightTarget = isUltimatum
        ? new THREE.Vector3(-0.24, 0.79, -0.38) // Right hand planted firmly on desk edge
        : new THREE.Vector3(0.08, 0.80 + Math.max(0, badgeTap), -0.22); // Pointing/tapping cloned badge
      const provLeftTarget = isUltimatum
        ? new THREE.Vector3(0.24, 0.79, -0.38) // Left hand planted on desk edge
        : undefined;

      const rProv = api.evaluateFluidShortCharacterPose({
        sessionOrAvatar: st.proviseur.session,
        position: provTraj.position,
        headingRad: provTraj.headingRad,
        speedMps: provTraj.speedMps,
        posture: "standing",
        timeSeconds: tGlobal,
        lookAtWorld:
          tLocal > 1.2 && tLocal < 2.8
            ? new THREE.Vector3(0.08, 0.77, -0.20)
            : new THREE.Vector3(0, 1.18, 1.15),
        torsoEulerOffsetRad: isUltimatum ? [0.22, 0, 0] : [0.06, 0, 0],
        rightHandTargetWorld: provRightTarget,
        rightHandWeight: 0.95,
        leftHandTargetWorld: provLeftTarget,
        leftHandWeight: isUltimatum ? 0.92 : 0.0,
        speechEnergy: tLocal >= 4.4 ? 0.9 : 0.45,
      });

      // Jason seated in visitor chair
      const nodPitch = tLocal >= 5.2 ? Math.sin((tLocal - 5.2) * 5.5) * 0.09 : 0;
      const rJason = api.evaluateFluidShortCharacterPose({
        sessionOrAvatar: st.jason.session,
        position: new THREE.Vector3(0, 0, 1.15),
        headingRad: Math.PI,
        posture: "seated",
        seatSurfaceYM: 0.45,
        timeSeconds: tGlobal,
        lookAtWorld:
          tLocal > 1.3 && tLocal < 2.7
            ? new THREE.Vector3(0.08, 0.77, -0.20)
            : new THREE.Vector3(0, 1.42 + nodPitch, -0.92),
        leftHandTargetWorld: new THREE.Vector3(-0.18, 0.68, 0.95),
        leftHandWeight: 0.85,
        rightHandTargetWorld: new THREE.Vector3(0.18, 0.68, 0.95),
        rightHandWeight: 0.85,
      });
      allNatural = rProv.naturalness.isNatural && rJason.naturalness.isNatural;
    } else if (f < 246) {
      // ==================== SCENE 2: LABO DE ROBOTIQUE (7.04..10.25s) ====================
      const tLocal = (f - 169) / 24;
      st.setLab.visible = true;
      st.maya.root.visible = true;

      const mayaTraj = api.sampleFluidTrajectory(
        [
          { timeSeconds: 0.0, positionMeters: { x: 0.0, y: 0, z: 0.95 }, yawDegrees: 180 },
          { timeSeconds: 1.33, positionMeters: { x: 0.0, y: 0, z: 0.95 }, yawDegrees: 180 },
          { timeSeconds: 2.25, positionMeters: { x: 0.16, y: 0, z: 1.42 }, yawDegrees: 158 },
          { timeSeconds: 3.21, positionMeters: { x: 0.26, y: 0, z: 1.56 }, yawDegrees: 112 },
        ],
        tLocal,
      );

      const isExploding = tLocal >= 1.33;
      st.sparksGroup.visible = isExploding;
      if (isExploding) {
        const dtExp = tLocal - 1.33;
        st.sparksGroup.children.forEach((sp, idx) => {
          const cycle = (dtExp * 2.4 + idx * 0.07) % 1.0;
          sp.position.copy(sp.userData.dir).multiplyScalar(cycle * 0.85);
          sp.position.y -= cycle * cycle * 0.65;
          sp.scale.setScalar(Math.max(0.15, 1.0 - cycle));
        });
      }

      const rMaya = api.evaluateFluidShortCharacterPose({
        sessionOrAvatar: st.maya.session,
        position: mayaTraj.position,
        headingRad: mayaTraj.headingRad,
        speedMps: mayaTraj.speedMps,
        posture: "standing",
        timeSeconds: tGlobal,
        lookAtWorld: isExploding ? new THREE.Vector3(-0.9, 1.25, 1.55) : new THREE.Vector3(0, 0.82, 0.52),
        torsoEulerOffsetRad: isExploding ? [-0.14, 0, 0] : [0.18, 0, 0],
        leftHandTargetWorld: isExploding
          ? mayaTraj.position.clone().add(new THREE.Vector3(-0.12, 1.34, -0.18)) // Shielding face
          : new THREE.Vector3(-0.12, 0.84, 0.56), // Inspecting battery
        rightHandTargetWorld: isExploding
          ? mayaTraj.position.clone().add(new THREE.Vector3(0.12, 1.36, -0.16))
          : new THREE.Vector3(0.12, 0.84, 0.56),
        leftHandWeight: 0.95,
        rightHandWeight: 0.95,
      });
      allNatural = rMaya.naturalness.isNatural;
    } else if (f < 627) {
      // ==================== SCENE 3: COULOIR EN FEU & SAUVETAGE (10.25..26.125s) ====================
      const tLocal = (f - 246) / 24;
      st.setCorridor.visible = true;
      st.jason.root.visible = true;
      st.maya.root.visible = true;

      // Pulsing red fire alarm strobe
      st.alarmLight.intensity = 1.8 + Math.sin(tGlobal * 14.0) * 1.4;

      // Door opening angle (`tLocal >= 13.21s`)
      const doorOpenU = THREE.MathUtils.smoothstep(tLocal, 13.21, 14.35);
      st.doorPivot.rotation.y = -doorOpenU * 1.32;

      // Wall box cover ripped off at `tLocal >= 9.4s`
      if (tLocal < 9.4) {
        st.boxCover.position.set(-0.99, 1.20, 0.72);
        st.boxCover.rotation.set(0, 0, 0);
      } else {
        const fallU = Math.min(1, (tLocal - 9.4) / 0.55);
        st.boxCover.position.set(-0.88 + fallU * 0.15, 1.20 - fallU * fallU * 1.16, 0.72);
        st.boxCover.rotation.set(fallU * 1.4, 0, fallU * 1.57);
      }

      // Electronic lock LED turns GREEN at `tLocal >= 12.2s`
      const isUnlocked = tLocal >= 12.2;
      st.boxLed.material.color.setHex(isUnlocked ? 0x22c55e : 0xef4444);
      st.boxLed.material.emissive.setHex(isUnlocked ? 0x22c55e : 0xef4444);

      // Jason trajectory
      const jasonTraj = api.sampleFluidTrajectory(
        [
          { timeSeconds: 0.0, positionMeters: { x: -0.20, y: 0, z: -1.80 }, yawDegrees: 165 },
          { timeSeconds: 1.9, positionMeters: { x: -0.65, y: 0, z: 0.20 }, yawDegrees: 140 },
          { timeSeconds: 3.1, positionMeters: { x: -0.78, y: 0, z: 0.98 }, yawDegrees: -90 },
          { timeSeconds: 5.04, positionMeters: { x: -0.78, y: 0, z: 0.98 }, yawDegrees: -90 },
          { timeSeconds: 6.4, positionMeters: { x: -0.76, y: 0, z: 0.95 }, yawDegrees: -155 },
          { timeSeconds: 8.5, positionMeters: { x: -0.68, y: 0, z: 0.74 }, yawDegrees: -90 },
          { timeSeconds: 13.21, positionMeters: { x: -0.68, y: 0, z: 0.74 }, yawDegrees: -90 },
          { timeSeconds: 14.5, positionMeters: { x: -0.58, y: 0, z: 0.68 }, yawDegrees: -65 },
          { timeSeconds: 15.88, positionMeters: { x: -0.58, y: 0, z: 0.68 }, yawDegrees: -35 },
        ],
        tLocal,
      );

      let jasonLeftHand;
      let jasonRightHand;
      let jasonLookAt = new THREE.Vector3(-1.28, 1.28, 1.12);

      if (tLocal >= 3.0 && tLocal < 5.04) {
        // Trying the locked door handle vigorously
        const tug = Math.sin(tLocal * 16.0) * 0.03;
        jasonRightHand = new THREE.Vector3(-0.98 + tug, 1.05, 0.82);
        jasonLeftHand = new THREE.Vector3(-0.98, 1.22, 1.08);
      } else if (tLocal >= 5.04 && tLocal < 8.5) {
        // Looking back at the running teacher, then turning to wall control box
        jasonLookAt =
          tLocal < 7.3 ? new THREE.Vector3(0.2, 1.35, -3.2) : new THREE.Vector3(-1.03, 1.20, 0.72);
      } else if (tLocal >= 8.5 && tLocal < 10.6) {
        // Ripping open the wall control box with both hands
        jasonLookAt = new THREE.Vector3(-1.03, 1.20, 0.72);
        const pullOut = tLocal >= 9.3 ? 0.14 : 0.0;
        jasonLeftHand = new THREE.Vector3(-0.96 + pullOut, 1.22, 0.80);
        jasonRightHand = new THREE.Vector3(-0.96 + pullOut, 1.22, 0.64);
      } else if (tLocal >= 10.6 && tLocal < 13.21) {
        // Connecting smartphone (`PROP_TELEPHONE_JASON`) to the wall box circuit
        jasonLookAt = new THREE.Vector3(-0.95, 1.16, 0.72);
        jasonLeftHand = new THREE.Vector3(-0.98, 1.18, 0.74);
        jasonRightHand = new THREE.Vector3(-0.88, 1.14, 0.68);
        st.jasonPhone.visible = true;
        st.jasonPhone.position.set(-0.90, 1.16, 0.70);
        st.jasonPhone.rotation.set(-0.4, Math.PI * 0.5, 0);
      } else if (tLocal >= 13.21) {
        // Pulling door open and glancing up at the security camera (`[0.85, 2.68, -1.35]`)
        jasonRightHand = new THREE.Vector3(-0.78, 1.05, 0.88);
        if (tLocal >= 14.1) {
          jasonLookAt = new THREE.Vector3(0.85, 2.68, -1.35);
        }
      }

      const rJason = api.evaluateFluidShortCharacterPose({
        sessionOrAvatar: st.jason.session,
        position: jasonTraj.position,
        headingRad: jasonTraj.headingRad,
        speedMps: jasonTraj.speedMps,
        posture: "standing",
        timeSeconds: tGlobal,
        lookAtWorld: jasonLookAt,
        leftHandTargetWorld: jasonLeftHand,
        leftHandWeight: jasonLeftHand ? 0.95 : 0.0,
        rightHandTargetWorld: jasonRightHand,
        rightHandWeight: jasonRightHand ? 0.95 : 0.0,
      });

      // Maya trapped behind door window (`0..13.21s`), then stepping out into corridor (`13.21..15.88s`)
      const mayaTraj = api.sampleFluidTrajectory(
        [
          { timeSeconds: 0.0, positionMeters: { x: -1.48, y: 0, z: 1.15 }, yawDegrees: 90 },
          { timeSeconds: 2.0, positionMeters: { x: -1.32, y: 0, z: 1.12 }, yawDegrees: 90 },
          { timeSeconds: 13.21, positionMeters: { x: -1.28, y: 0, z: 1.12 }, yawDegrees: 90 },
          { timeSeconds: 14.8, positionMeters: { x: -0.45, y: 0, z: 1.18 }, yawDegrees: 75 },
          { timeSeconds: 15.88, positionMeters: { x: -0.35, y: 0, z: 1.18 }, yawDegrees: 45 },
        ],
        tLocal,
      );
      const pound = Math.sin(tLocal * 12.0) * 0.03;
      const rMaya = api.evaluateFluidShortCharacterPose({
        sessionOrAvatar: st.maya.session,
        position: mayaTraj.position,
        headingRad: mayaTraj.headingRad,
        speedMps: mayaTraj.speedMps,
        posture: "standing",
        timeSeconds: tGlobal,
        lookAtWorld: jasonTraj.position.clone().add(new THREE.Vector3(0, 1.35, 0)),
        leftHandTargetWorld:
          tLocal < 13.21 ? new THREE.Vector3(-1.14 + pound, 1.32, 1.22) : undefined,
        rightHandTargetWorld:
          tLocal < 13.21 ? new THREE.Vector3(-1.14 - pound, 1.34, 1.02) : undefined,
        leftHandWeight: tLocal < 13.21 ? 0.9 : 0.0,
        rightHandWeight: tLocal < 13.21 ? 0.9 : 0.0,
      });

      // Teacher running down corridor (`tLocal >= 5.04s`) holding master key (`PROP_PASSE_PARTOUT`)
      let profNat = true;
      if (tLocal >= 5.04) {
        st.professeur.root.visible = true;
        st.teacherKeys.visible = true;
        const profTraj = api.sampleFluidTrajectory(
          [
            { timeSeconds: 5.04, positionMeters: { x: 0.35, y: 0, z: -5.5 }, yawDegrees: 0 },
            { timeSeconds: 8.71, positionMeters: { x: 0.18, y: 0, z: -1.9 }, yawDegrees: 10 },
            { timeSeconds: 13.21, positionMeters: { x: 0.12, y: 0, z: -0.95 }, yawDegrees: -25 },
            { timeSeconds: 14.8, positionMeters: { x: 0.08, y: 0, z: -0.35 }, yawDegrees: -45 },
            { timeSeconds: 15.88, positionMeters: { x: 0.08, y: 0, z: -0.35 }, yawDegrees: -50 },
          ],
          tLocal,
        );
        const keyHandPos = profTraj.position.clone().add(new THREE.Vector3(-0.18, 1.26, 0.28));
        st.teacherKeys.position.copy(keyHandPos);
        const rProf = api.evaluateFluidShortCharacterPose({
          sessionOrAvatar: st.professeur.session,
          position: profTraj.position,
          headingRad: profTraj.headingRad,
          speedMps: profTraj.speedMps,
          posture: "standing",
          timeSeconds: tGlobal,
          lookAtWorld: jasonTraj.position.clone().add(new THREE.Vector3(0, 1.35, 0)),
          rightHandTargetWorld: keyHandPos,
          rightHandWeight: 0.9,
        });
        profNat = rProf.naturalness.isNatural;
      }

      allNatural = rJason.naturalness.isNatural && rMaya.naturalness.isNatural && profNat;
    } else {
      // ==================== SCENE 4: VISIONNAGE SÉCURITÉ & ORDRE DU PROVISEUR (26.125..35.375s) ====================
      const tLocal = (f - 627) / 24;
      st.setAdmin.visible = true;
      st.proviseur.root.visible = true;
      st.agentMiller.root.visible = true;
      st.agentDavis.root.visible = true;
      st.propBadge.visible = false;

      // Monitor turns green when Miller deletes the footage (`tLocal >= 7.2s`)
      const isDeleted = tLocal >= 7.2;
      st.adminScreenGlow.material.color.setHex(isDeleted ? 0x22c55e : 0x38bdf8);
      st.adminScreenGlow.material.emissive.setHex(isDeleted ? 0x16a34a : 0x0284c7);

      const provTraj = api.sampleFluidTrajectory(
        [
          { timeSeconds: 0.0, positionMeters: { x: 0.0, y: 0, z: -0.88 }, yawDegrees: -15 },
          { timeSeconds: 2.8, positionMeters: { x: -0.08, y: 0, z: -0.84 }, yawDegrees: -32 },
          { timeSeconds: 5.3, positionMeters: { x: -0.22, y: 0, z: -0.78 }, yawDegrees: -48 },
          { timeSeconds: 9.25, positionMeters: { x: -0.22, y: 0, z: -0.78 }, yawDegrees: -48 },
        ],
        tLocal,
      );

      // Proviseur points at security monitor (`5.3..7.0s`), then rests palm flat on desk (`7.0..9.25s`)
      let provRightHand;
      if (tLocal >= 5.2 && tLocal < 7.1) {
        provRightHand = new THREE.Vector3(-0.42, 1.12, -0.42); // Pointing index at monitor
      } else if (tLocal >= 7.1) {
        provRightHand = new THREE.Vector3(-0.26, 0.78, -0.42); // Palm planted on desk
      }

      const rProv = api.evaluateFluidShortCharacterPose({
        sessionOrAvatar: st.proviseur.session,
        position: provTraj.position,
        headingRad: provTraj.headingRad,
        speedMps: provTraj.speedMps,
        posture: "standing",
        timeSeconds: tGlobal,
        lookAtWorld:
          tLocal < 2.2
            ? new THREE.Vector3(-0.48, 1.04, -0.34)
            : new THREE.Vector3(-0.68, 1.38, -0.35),
        rightHandTargetWorld: provRightHand,
        rightHandWeight: provRightHand ? 0.95 : 0.0,
        speechEnergy: tLocal >= 5.2 ? 0.95 : 0.0,
      });

      // Agent Miller (`CHAR_AGENT_SECURITE_1`)
      const millerTraj = api.sampleFluidTrajectory(
        [
          { timeSeconds: 0.0, positionMeters: { x: -0.68, y: 0, z: 0.22 }, yawDegrees: 165 },
          { timeSeconds: 5.4, positionMeters: { x: -0.68, y: 0, z: 0.22 }, yawDegrees: 155 },
          { timeSeconds: 7.2, positionMeters: { x: -0.58, y: 0, z: 0.14 }, yawDegrees: 160 },
          { timeSeconds: 9.25, positionMeters: { x: -0.58, y: 0, z: 0.14 }, yawDegrees: 160 },
        ],
        tLocal,
      );
      const millerLook =
        tLocal < 3.2
          ? new THREE.Vector3(-0.48, 1.04, -0.34) // Monitor
          : tLocal >= 5.4 && tLocal < 6.4
            ? new THREE.Vector3(-0.92, 1.38, 0.05) // Quick surprised glance at colleague Davis
            : tLocal >= 6.5 && tLocal < 8.0
              ? new THREE.Vector3(-0.52, 0.78, -0.18) // Keyboard to delete
              : provTraj.position.clone().add(new THREE.Vector3(0, 1.42, 0));

      const rMiller = api.evaluateFluidShortCharacterPose({
        sessionOrAvatar: st.agentMiller.session,
        position: millerTraj.position,
        headingRad: millerTraj.headingRad,
        speedMps: millerTraj.speedMps,
        posture: "standing",
        timeSeconds: tGlobal,
        lookAtWorld: millerLook,
        torsoEulerOffsetRad: tLocal < 3.0 || (tLocal >= 6.5 && tLocal < 8.0) ? [0.14, 0, 0] : [0, 0, 0],
        rightHandTargetWorld:
          tLocal >= 6.4 ? new THREE.Vector3(-0.50, 0.80, -0.18) : new THREE.Vector3(-0.48, 0.92, -0.10),
        rightHandWeight: 0.92,
      });

      // Agent Davis (`CHAR_AGENT_SECURITE_2`)
      const davisPos = new THREE.Vector3(-0.98, 0, 0.05);
      const davisLook =
        tLocal < 3.2
          ? new THREE.Vector3(-0.48, 1.04, -0.34)
          : tLocal >= 5.4 && tLocal < 6.4
            ? millerTraj.position.clone().add(new THREE.Vector3(0, 1.38, 0)) // Glance at Miller
            : provTraj.position.clone().add(new THREE.Vector3(0, 1.42, 0));
      const rDavis = api.evaluateFluidShortCharacterPose({
        sessionOrAvatar: st.agentDavis.session,
        position: davisPos,
        headingRad: THREE.MathUtils.degToRad(135),
        posture: "standing",
        timeSeconds: tGlobal,
        lookAtWorld: davisLook,
        torsoEulerOffsetRad: tLocal >= 6.8 ? [0.09, 0, 0] : [0, 0, 0], // Respectful nod
      });

      allNatural =
        rProv.naturalness.isNatural &&
        rMiller.naturalness.isNatural &&
        rDavis.naturalness.isNatural;
    }

    // Update top HUD & dynamic word-synced Short subtitles
    const isCctv = camEval.activeCut.id === "S3_CUT_20_CCTV_HIGH_ANGLE";
    st.topBadge.innerHTML = `
      <span><b>SHORT 9:16 · ${camEval.activeCut.label}</b> (Cut ${camEval.cutIndex + 1}/26)</span>
      <span style="color:${isCctv ? "#ef4444" : "#38bdf8"};">${isCctv ? "● REC CAM-04" : `${tGlobal.toFixed(1)}s`}</span>
    `;

    const activeSeg = st.wordSegments.find((s) => tGlobal >= s.start && tGlobal <= s.end + 0.15);
    if (activeSeg) {
      const wordsHtml = (activeSeg.words || [])
        .map((w) => {
          const active = tGlobal >= w.start && tGlobal <= w.end + 0.08;
          return `<span style="color:${active ? "#facc15" : "#ffffff"};transform:${active ? "scale(1.08)" : "scale(1)"};display:inline-block;margin:0 3px;text-shadow:0 2px 6px rgba(0,0,0,0.95);">${w.word}</span>`;
        })
        .join(" ");
      st.subBox.innerHTML = `<div style="display:inline-block;padding:8px 14px;background:rgba(9,13,22,0.82);border-radius:10px;font:800 17px/1.35 system-ui,sans-serif;border:1px solid rgba(250,204,21,0.35);">${wordsHtml || activeSeg.text}</div>`;
    } else {
      st.subBox.innerHTML = "";
    }

    renderer.render(scene, camera);
    return { allNatural, cutId: camEval.activeCut.id };
  }, frame);

  if (frameStats.allNatural) naturalFrames++;

  const jpgBuf = await page.screenshot({ type: "jpeg", quality: 92 });
  const ok = ffmpeg.stdin.write(jpgBuf);
  if (!ok) {
    await new Promise((resolve) => ffmpeg.stdin.once("drain", resolve));
  }

  if (frame % 120 === 0 || frame === TOTAL_FRAMES - 1) {
    console.log(
      `[short-director] Frame ${frame + 1}/${TOTAL_FRAMES} (${frameStats.cutId}) — natural=${naturalFrames}/${frame + 1}`,
    );
  }
}

ffmpeg.stdin.end();
const exitCode = await new Promise((resolve) => ffmpeg.on("close", resolve));
await browser.close();

if (exitCode !== 0) {
  throw new Error(`ffmpeg failed (${exitCode}):\n${ffmpegStderr}`);
}

if (fs.existsSync(path.dirname(OUT_DIST))) {
  fs.copyFileSync(OUT_LOCAL, OUT_DIST);
}

const stat = fs.statSync(OUT_LOCAL);
console.log(
  JSON.stringify(
    {
      ok: true,
      projectId: PROJECT_ID,
      title: sources.title,
      candidateId: candidate.candidateId,
      framesRendered: TOTAL_FRAMES,
      fps: FPS,
      durationSec: candidate.draft.project.durationSeconds,
      cameraCutsCount: FAST_CUTS.length,
      avgCutDurationSec: Number((candidate.draft.project.durationSeconds / FAST_CUTS.length).toFixed(2)),
      anatomicallyNaturalFrames: `${naturalFrames}/${TOTAL_FRAMES}`,
      fileSizeKb: Math.round(stat.size / 1024),
      localFile: OUT_LOCAL,
      publicUrl: `${STUDIO_URL}/short_${PROJECT_ID}_fastcut.mp4`,
    },
    null,
    2,
  ),
);
