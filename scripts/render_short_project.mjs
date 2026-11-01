#!/usr/bin/env node
/**
 * Generic Declarative Fast-Cut YouTube Short Renderer, QA & Autofix Engine (`render_short_project.mjs`).
 *
 * Usage:
 *   node scripts/render_short_project.mjs <projectId> [--qa] [--autofix] [--no-decor]
 *
 * Driven 100% by JSON data files (no project-specific JS code):
 * - `frontend/public/casts/<projectId>.json` (resolved Polyfork `.glb` characters per story role)
 * - `frontend/public/shotlists/<projectId>.json` (camera cuts, subject-relative `frame` specs, real city `.glb` decor)
 * - `frontend/public/stagings/<projectId>.json` (sets, story props, VFX animations, actor trajectories, gaze, hand IK & Kimodo interactions)
 */
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { chromium } from "../frontend/node_modules/playwright/index.mjs";

const positionalArgs = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const PROJECT_ID = positionalArgs[0] || "cEIXddIdtFI";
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

// 1. Load declarative staging & shotlist JSON files
const STAGING_FILE = path.resolve(process.env.STAGING || `frontend/public/stagings/${PROJECT_ID}.json`);
if (!fs.existsSync(STAGING_FILE)) throw new Error(`staging file not found: ${STAGING_FILE}`);
const STAGING_DOC = JSON.parse(fs.readFileSync(STAGING_FILE, "utf8"));

const SHOTLIST_FILE = path.resolve(process.env.SHOTLIST || `frontend/public/shotlists/${PROJECT_ID}.json`);
if (!fs.existsSync(SHOTLIST_FILE)) throw new Error(`shot list not found: ${SHOTLIST_FILE}`);
const SHOT_DOC = JSON.parse(fs.readFileSync(SHOTLIST_FILE, "utf8"));
const FAST_CUTS = SHOT_DOC.cuts;

const CAST_FILE = path.resolve(`frontend/public/casts/${PROJECT_ID}.json`);
const CAST = fs.existsSync(CAST_FILE) ? JSON.parse(fs.readFileSync(CAST_FILE, "utf8")).characters : null;

// 2. Fetch project metadata & TTS audio / word segments from API 8005 (fallback to staging metadata if offline/QA)
let title = PROJECT_ID;
let candidateId = "local_staging";
let audioPath = null;
let wordSegments = STAGING_DOC.narrationSegments || [];
let FPS = STAGING_DOC.fps || SHOT_DOC.fps || 24;
let TOTAL_FRAMES = STAGING_DOC.durationFrames || 849;

try {
  console.log(`[short-director] Fetching project ${PROJECT_ID} from ${API_BASE}...`);
  const sources = await fetchJson(`${API_BASE}/api/studio/v2/projects/${PROJECT_ID}/sources`);
  const analyses = await fetchJson(`${API_BASE}/api/studio/v2/projects/${PROJECT_ID}/analyses`);
  const latestJob = analyses.analyses?.find((a) => a.status === "succeeded") || analyses.analyses?.[0];
  if (latestJob) {
    const candidate = await fetchJson(
      `${API_BASE}/api/studio/v1/projects/${PROJECT_ID}/preparations/${latestJob.id}/result`,
    );
    title = sources.title || PROJECT_ID;
    candidateId = candidate.candidateId;
    FPS = candidate.draft.project.fps || FPS;
    TOTAL_FRAMES = Math.round(candidate.draft.project.durationSeconds * FPS);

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
    audioPath = path.resolve(NOUVEAU_ROOT, relAudio);
    wordSegments = JSON.parse(readDb.tts.transcript || "[]");
  }
} catch (err) {
  console.warn(`[short-director] API/DB lookup skipped or unavailable (${err.message}); using staging JSON metadata.`);
}

console.log(
  `[short-director] Cast: ${CAST ? Object.values(CAST).map((c) => c.assetId).join(", ") : "fallback models"}`,
);
const DECOR = SHOT_DOC.decor && !process.argv.includes("--no-decor") ? SHOT_DOC.decor : null;
console.log(`[short-director] Decor: ${DECOR ? DECOR.glb : "procedural boxes"}`);
console.log(
  `[short-director] Staging: ${ path.relative(process.cwd(), STAGING_FILE) } (${STAGING_DOC.scenes.length} scenes, ${STAGING_DOC.props.length} props, ${FAST_CUTS.length} cuts, ${TOTAL_FRAMES} frames @ ${FPS}fps)`,
);

const WIDTH = 540;
const HEIGHT = 960;
const CUT_SUBJECTS = Object.fromEntries(FAST_CUTS.map((c) => [c.id, c.subjects ?? []]));
const QA = process.argv.includes("--qa");
const QA_DIR = path.resolve(`.local/generalization/qa_${PROJECT_ID}`);
if (QA) fs.mkdirSync(QA_DIR, { recursive: true });

const FRAME_LIST = QA
  ? FAST_CUTS.flatMap((c) => [c.startFrame + 2, Math.floor((c.startFrame + c.endFrame) / 2), c.endFrame - 3])
  : Array.from({ length: TOTAL_FRAMES }, (_, i) => i);

const browser = await chromium.launch({
  headless: true,
  args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-webgl", "--ignore-gpu-blocklist"],
});
const context = await browser.newContext({ viewport: { width: WIDTH, height: HEIGHT } });
const page = await context.newPage();

await page.goto(STUDIO_URL, { waitUntil: "networkidle" });
await page.waitForFunction(() => window.__KIMODO_STUDIO__?.ready, { timeout: 45000 });

// Configure full-bleed 9:16 portrait canvas and build stage from declarative `STAGING_DOC`
await page.evaluate(
  async ({ width, height, fastCuts, stagingDoc, wordSegments, cast, decor }) => {
    window.__KIMODO_STUDIO__.setPlaying(false);
    const { scene, camera, renderer, slotA, slotB, GLTFLoader, interactionApi: api } =
      window.__KIMODO_STUDIO__._debug;

    if (slotA?.vrm?.scene) slotA.vrm.scene.visible = false;
    if (slotB?.vrm?.scene) slotB.vrm.scene.visible = false;

    for (const el of document.querySelectorAll(
      "header, aside, footer, .hud-overlay, #hud-overlay, .floating-panel, #telemetry, #scene-labels, .scene-label",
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
    const loadPolyActor = async (url, scale = 1) => {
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

    // Collect all unique actorIds from stagingDoc.scenes
    const actorIds = new Set();
    for (const sc of stagingDoc.scenes) {
      for (const tr of sc.actors) actorIds.add(tr.actorId);
    }
    const fallbackMap = stagingDoc.castFallback || {};
    const loadedActors = {};
    for (const actorId of actorIds) {
      const entry = cast?.[actorId];
      const url = entry?.glb ?? fallbackMap[actorId] ?? "/models/polyfork/leo.glb";
      const scale = entry?.scale ?? 1;
      loadedActors[actorId] = await loadPolyActor(url, scale);
    }

    let decorScene = null;
    let decorStages = null;
    if (decor?.glb && decor?.stages) {
      const gltf = await loader.loadAsync(decor.glb);
      decorScene = gltf.scene;
      decorStages = decor.stages;
    }

    const runtime = api.buildStagingRuntime({
      doc: stagingDoc,
      parentGroup: scene,
      actors: loadedActors,
      decorLoadedScene: decorScene,
      decorStages,
    });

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
      runtime,
      fastCuts,
      wordSegments,
      topBadge,
      subBox,
    };
  },
  {
    width: WIDTH,
    height: HEIGHT,
    fastCuts: FAST_CUTS,
    stagingDoc: STAGING_DOC,
    wordSegments,
    cast: CAST,
    decor: DECOR,
  },
);

await page.evaluate(() => {
  window.__evalShortFrame = ({ f, qaMap, noRender }) => {
    const { scene, camera, renderer, interactionApi: api } = window.__KIMODO_STUDIO__._debug;
    const st = window.__SHORT_STAGE__;
    const fps = st.runtime.doc.fps || 24;
    const tGlobal = f / fps;

    const evalRes = api.evaluateStagingFrame({
      runtime: st.runtime,
      cuts: st.fastCuts,
      frame: f,
      camera,
      applyCamera: true,
      qaCutSubjects: qaMap || null,
    });

    const isCctv = /CCTV/i.test(evalRes.cutId);
    st.topBadge.innerHTML = `
      <span><b>SHORT 9:16 · ${evalRes.activeCut.label}</b> (Cut ${evalRes.cutIndex + 1}/${st.fastCuts.length})</span>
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

    if (!noRender) renderer.render(scene, camera);
    return { allNatural: evalRes.allNatural, cutId: evalRes.cutId, qa: evalRes.qa };
  };
});

// ---- --autofix: closed loop render -> QA -> fix
const AUTOFIX = process.argv.includes("--autofix");
if (AUTOFIX) {
  const norm = (d) => ((((d + 180) % 360) + 360) % 360) - 180;
  const report = [];
  for (const [idx, cut] of FAST_CUTS.entries()) {
    if (!cut.frame || !(CUT_SUBJECTS[cut.id] ?? []).length) continue;
    const frames = [cut.startFrame + 2, Math.floor((cut.startFrame + cut.endFrame) / 2), cut.endFrame - 3];
    const score = async (spec) => {
      await page.evaluate(({ idx, spec }) => { window.__SHORT_STAGE__.fastCuts[idx].frame = spec; }, { idx, spec });
      let errors = 0;
      let warnings = 0;
      for (const fr of frames) {
        const r = await page.evaluate((a) => window.__evalShortFrame(a), { f: fr, qaMap: CUT_SUBJECTS, noRender: true });
        for (const i of r.qa.issues) (i.severity === "error" ? errors++ : warnings++);
      }
      return { errors, warnings };
    };
    const orig = cut.frame;
    const base = await score(orig);
    if (base.errors === 0) continue;
    const az0 = orig.azimuthDeg ?? 0;
    const el0 = orig.elevationDeg ?? (orig.shot === "insert" ? 24 : 4);
    let best = { spec: orig, ...base, cost: base.errors * 100 + base.warnings };
    const shots = [orig.shot, ...(orig.shot === "insert" ? [] : orig.shot === "wide" ? ["medium"] : ["wide"])];
    for (const shot of shots) {
      for (const dAz of [0, 30, -30, 60, -60, 90, -90, 135, -135, 180]) {
        for (const dEl of [0, 12, 25]) {
          for (const dScale of shot === "insert" ? [1, 0.7, 0.5] : [1]) {
            const spec = { ...orig, shot, azimuthDeg: norm(az0 + dAz), elevationDeg: el0 + dEl, ...(dScale !== 1 ? { distanceScale: dScale } : {}) };
            const r = await score(spec);
            const cost = r.errors * 100 + r.warnings + Math.abs(dAz) / 90 + dEl / 25 + (1 - dScale) + (shot !== orig.shot ? 0.5 : 0);
            if (cost < best.cost) best = { spec, ...r, cost };
          }
        }
      }
      if (best.errors === 0) break;
    }
    cut.frame = best.spec;
    await page.evaluate(({ idx, spec }) => { window.__SHORT_STAGE__.fastCuts[idx].frame = spec; }, { idx, spec: best.spec });
    report.push({ cutId: cut.id, before: base, after: { errors: best.errors, warnings: best.warnings }, frame: best.spec });
    console.log(`[autofix] ${cut.id}: errors ${base.errors} -> ${best.errors} (az ${best.spec.azimuthDeg}, el ${best.spec.elevationDeg}, ${best.spec.shot})`);
  }
  const doc = JSON.parse(fs.readFileSync(SHOTLIST_FILE, "utf8"));
  for (const r of report) doc.cuts.find((c) => c.id === r.cutId).frame = r.frame;
  fs.writeFileSync(SHOTLIST_FILE, JSON.stringify(doc, null, 1) + "\n");
  await browser.close();
  console.log(`[autofix] ${report.length} cut(s) updated in ${SHOTLIST_FILE}`);
  process.exit(0);
}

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
  ...(audioPath && fs.existsSync(audioPath) ? ["-i", audioPath, "-c:a", "aac", "-b:a", "128k", "-shortest"] : []),
  "-c:v",
  "libx264",
  "-preset",
  "veryfast",
  "-crf",
  "20",
  "-pix_fmt",
  "yuv420p",
  "-movflags",
  "+faststart",
  OUT_LOCAL,
];

const ffmpeg = QA ? null : spawn("ffmpeg", ffmpegArgs, { stdio: ["pipe", "ignore", "pipe"] });
let ffmpegStderr = "";
ffmpeg?.stderr.on("data", (chunk) => {
  ffmpegStderr += chunk.toString();
});

let naturalFrames = 0;
const qaResults = [];

for (const frame of FRAME_LIST) {
  const frameStats = await page.evaluate(
    (a) => window.__evalShortFrame(a),
    { f: frame, qaMap: QA ? CUT_SUBJECTS : null, noRender: false },
  );

  if (frameStats.allNatural) naturalFrames++;

  if (QA) {
    const file = path.join(QA_DIR, `${String(qaResults.length).padStart(3, "0")}_${frameStats.cutId}_f${frame}.png`);
    await page.screenshot({ path: file, type: "png" });
    qaResults.push({ cutId: frameStats.cutId, frame, file: path.basename(file), report: frameStats.qa });
    continue;
  }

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

if (QA) {
  await browser.close();
  const byCut = new Map();
  for (const r of qaResults) {
    if (!byCut.has(r.cutId)) byCut.set(r.cutId, []);
    byCut.get(r.cutId).push(r);
  }
  const cuts = [...byCut.entries()].map(([cutId, rs]) => {
    const errors = new Set();
    const warnings = new Set();
    for (const r of rs) {
      for (const i of r.report.issues) {
        (i.severity === "error" ? errors : warnings).add(
          `${i.code}${i.subject ? `(${i.subject})` : ""}: ${i.message}`,
        );
      }
    }
    return {
      cutId,
      label: FAST_CUTS.find((c) => c.id === cutId)?.label,
      expectedSubjects: CUT_SUBJECTS[cutId],
      ok: errors.size === 0 && (CUT_SUBJECTS[cutId] ?? []).length > 0,
      errors: [
        ...errors,
        ...((CUT_SUBJECTS[cutId] ?? []).length
          ? []
          : ["NO_SUBJECTS_DECLARED: this cut declares no subject, so nothing could be verified"]),
      ],
      warnings: [...warnings],
      samples: rs.map((r) => ({
        frame: r.frame,
        image: r.file,
        camera: r.report.camera,
        subjects: r.report.subjects,
      })),
    };
  });
  const failing = cuts.filter((c) => !c.ok);
  const packet = {
    projectId: PROJECT_ID,
    generatedAt: new Date().toISOString(),
    stagingFile: path.relative(process.cwd(), STAGING_FILE),
    shotlistFile: path.relative(process.cwd(), SHOTLIST_FILE),
    cast: CAST ? Object.fromEntries(Object.entries(CAST).map(([k, v]) => [k, v.assetId])) : null,
    summary: {
      cuts: cuts.length,
      failing: failing.map((c) => c.cutId),
      warnings: cuts.reduce((n, c) => n + c.warnings.length, 0),
    },
    visionQuestions: [
      "Is the main subject of the shot clearly visible and recognisable as the expected character/prop?",
      "Does the camera look at the action (right direction, subject not cropped, not hidden by a wall or prop)?",
      "Is the character placement plausible (feet on the floor, standing/sitting where the furniture is, not inside an object)?",
      "Does the decor match the scene description (office, lab, corridor)?",
    ],
    cuts,
  };
  fs.writeFileSync(path.join(QA_DIR, "review.json"), JSON.stringify(packet, null, 2) + "\n");
  const first = (c) => c.samples[1]?.image ?? c.samples[0]?.image;
  const files = cuts.map((c) => path.join(QA_DIR, first(c)));
  execFileSync("ffmpeg", [
    "-loglevel",
    "error",
    "-y",
    ...files.flatMap((f) => ["-i", f]),
    "-filter_complex",
    `${files.map((_, i) => `[${i}:v]scale=216:384[v${i}]`).join(";")};${files.map((_, i) => `[v${i}]`).join("")}xstack=inputs=${files.length}:layout=${files.map((_, i) => `${(i % 9) * 216}_${Math.floor(i / 9) * 384}`).join("|")}[o]`,
    "-map",
    "[o]",
    "-frames:v",
    "1",
    path.join(QA_DIR, "montage.png"),
  ]);
  console.log(
    JSON.stringify(
      {
        qaDir: QA_DIR,
        ...packet.summary,
        failingDetails: failing.map((c) => ({ cutId: c.cutId, errors: c.errors })),
      },
      null,
      2,
    ),
  );
  process.exit(0);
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
      title,
      candidateId,
      stagingFile: path.relative(process.cwd(), STAGING_FILE),
      framesRendered: TOTAL_FRAMES,
      fps: FPS,
      durationSec: Number((TOTAL_FRAMES / FPS).toFixed(3)),
      cameraCutsCount: FAST_CUTS.length,
      avgCutDurationSec: Number((TOTAL_FRAMES / FPS / FAST_CUTS.length).toFixed(2)),
      anatomicallyNaturalFrames: `${naturalFrames}/${TOTAL_FRAMES}`,
      fileSizeKb: Math.round(stat.size / 1024),
      localFile: OUT_LOCAL,
      publicUrl: `${STUDIO_URL}/short_${PROJECT_ID}_fastcut.mp4`,
    },
    null,
    2,
  ),
);
