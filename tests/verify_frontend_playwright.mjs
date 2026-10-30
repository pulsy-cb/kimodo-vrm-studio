#!/usr/bin/env node
/**
 * End-to-End Playwright Browser Verification, Rapier3D Character-Object Collision
 * BEFORE vs AFTER Timeline Audit, IK/Physics Invariants, Screenshot & Video Capture.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "../frontend/node_modules/playwright/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const LOCAL_DIR = path.join(ROOT_DIR, ".local");
const SCREENSHOTS_DIR = path.join(LOCAL_DIR, "screenshots");
const COLLISION_REVIEW_DIR = path.join(LOCAL_DIR, "collision-review");
const VIDEOS_DIR = path.join(LOCAL_DIR, "videos");
const REPORT_PATH = path.join(LOCAL_DIR, "playwright_verification_report.json");
const BEFORE_AFTER_PATH = path.join(COLLISION_REVIEW_DIR, "before_after_metrics.json");

const BASE_URL = process.env.STUDIO_BASE_URL || "http://127.0.0.1:5192";

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`Assertion failed: ${msg}`);
  }
}

async function verifySecurityProbes(baseUrl) {
  const probes = ["/.env", "/.git/config", "/@fs/etc/passwd", "/backend/modal_app.py", "/.local/api_token.txt"];
  const results = {};
  for (const p of probes) {
    const res = await fetch(`${baseUrl}${p}`);
    results[p] = res.status;
    assert(res.status === 403 || res.status === 404, `Security probe ${p} returned ${res.status} (expected 403/404)`);
  }
  return results;
}

async function main() {
  fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });
  fs.mkdirSync(COLLISION_REVIEW_DIR, { recursive: true });
  fs.mkdirSync(VIDEOS_DIR, { recursive: true });

  console.log(`[playwright] Checking security probes on ${BASE_URL} ...`);
  const securityProbeResults = await verifySecurityProbes(BASE_URL);

  console.log(`[playwright] Launching headless Chromium ...`);
  const browser = await chromium.launch({
    headless: true,
    args: [
      "--enable-webgl",
      "--ignore-gpu-blocklist",
      "--use-gl=angle",
    ],
  });

  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    recordVideo: {
      dir: VIDEOS_DIR,
      size: { width: 1280, height: 720 },
    },
  });

  const page = await context.newPage();
  const consoleErrors = [];
  const pageErrors = [];

  page.on("console", (msg) => {
    if (msg.type() === "error") {
      consoleErrors.push(msg.text());
    }
  });
  page.on("pageerror", (err) => {
    pageErrors.push(String(err));
  });

  console.log(`[playwright] Navigating to ${BASE_URL} ...`);
  const resp = await page.goto(BASE_URL, { waitUntil: "networkidle", timeout: 60000 });
  assert(resp && resp.status() === 200, `Expected HTTP 200 on ${BASE_URL}, got ${resp?.status()}`);

  await page.waitForFunction(() => window.__KIMODO_STUDIO__?.ready === true, null, { timeout: 60000 });

  const webglRendererInfo = await page.evaluate(() => {
    const canvas = document.getElementById("three-canvas");
    const gl = canvas.getContext("webgl2") || canvas.getContext("webgl");
    if (!gl) return { supported: false };
    const dbg = gl.getExtension("WEBGL_debug_renderer_info");
    return {
      supported: true,
      version: gl.getParameter(gl.VERSION),
      vendor: dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR),
      renderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
    };
  });
  console.log(`[playwright] WebGL context:`, webglRendererInfo);

  const scenarioChecks = {};
  const beforeAfterAudit = {};

  // Helper to sweep full timeline of a scenario and gather BEFORE vs AFTER collision metrics
  async function auditScenarioCollisionTimeline(scenarioId, keyFrame, reviewShotPrefix) {
    await page.evaluate(async (scId) => {
      await window.__KIMODO_STUDIO__.loadScenario(scId, "vrm_json");
      window.__KIMODO_STUDIO__.setDebugColliders(false);
    }, scenarioId);

    // Capture BEFORE screenshot at keyFrame (collisionEnabled = false)
    if (reviewShotPrefix) {
      await page.evaluate((f) => {
        window.__KIMODO_STUDIO__.setCollisionEnabled(false);
        window.__KIMODO_STUDIO__.seekToFrame(f);
      }, keyFrame);
      await page.waitForTimeout(140);
      await page.screenshot({ path: path.join(COLLISION_REVIEW_DIR, `${reviewShotPrefix}_BEFORE_raw.png`) });

      // Capture AFTER screenshot at keyFrame (collisionEnabled = true)
      await page.evaluate((f) => {
        window.__KIMODO_STUDIO__.setCollisionEnabled(true);
        window.__KIMODO_STUDIO__.seekToFrame(f);
      }, keyFrame);
      await page.waitForTimeout(140);
      await page.screenshot({ path: path.join(COLLISION_REVIEW_DIR, `${reviewShotPrefix}_AFTER_resolved.png`) });

      // Capture AFTER + Debug Collider Wireframes screenshot at keyFrame
      await page.evaluate((f) => {
        window.__KIMODO_STUDIO__.setDebugColliders(true);
        window.__KIMODO_STUDIO__.seekToFrame(f);
      }, keyFrame);
      await page.waitForTimeout(140);
      await page.screenshot({ path: path.join(COLLISION_REVIEW_DIR, `${reviewShotPrefix}_DEBUG_colliders.png`) });

      await page.evaluate(() => {
        window.__KIMODO_STUDIO__.setDebugColliders(false);
        window.__KIMODO_STUDIO__.setCollisionEnabled(true);
      });
    }

    // Sweep timeline (every 4 frames + keyFrame) in browser and aggregate BEFORE vs AFTER penetration
    const timelineStats = await page.evaluate((kf) => {
      window.__KIMODO_STUDIO__.setCollisionEnabled(true);
      const t0 = window.__KIMODO_STUDIO__.seekToFrame(0, true);
      const total = t0?.totalFrames || 180;
      const frameIndices = new Set([0, kf, total - 1]);
      for (let f = 0; f < total; f += 4) frameIndices.add(f);
      const sortedFrames = Array.from(frameIndices).sort((a, b) => a - b);

      let maxRawProxyM = 0;
      let sumRawProxyM = 0;
      let maxResolvedProxyM = 0;
      let sumResolvedProxyM = 0;
      let maxRawMeshM = 0;
      let maxResolvedMeshM = 0;
      let rawPenFrames = 0;
      let resolvedPenFrames = 0;
      let worstRawPair = null;
      let worstRawFrame = 0;
      let worstResolvedPair = null;
      let worstResolvedFrame = 0;

      for (const f of sortedFrames) {
        const tel = window.__KIMODO_STUDIO__.seekToFrame(f, true);
        const col = tel?.collision;
        if (!col) continue;
        sumRawProxyM += col.rawMaxPenetrationM;
        sumResolvedProxyM += col.resolvedMaxPenetrationM;
        if (col.rawMaxPenetrationM > 0.002) rawPenFrames++;
        if (col.resolvedMaxPenetrationM > 0.002) resolvedPenFrames++;

        if (col.rawMaxPenetrationM > maxRawProxyM) {
          maxRawProxyM = col.rawMaxPenetrationM;
          worstRawPair = col.worstRawPair;
          worstRawFrame = f;
        }
        if (col.resolvedMaxPenetrationM > maxResolvedProxyM) {
          maxResolvedProxyM = col.resolvedMaxPenetrationM;
          worstResolvedPair = col.worstResolvedPair;
          worstResolvedFrame = f;
        }
        if (col.rawMeshMaxPenetrationM > maxRawMeshM) {
          maxRawMeshM = col.rawMeshMaxPenetrationM;
        }
        if (col.resolvedMeshMaxPenetrationM > maxResolvedMeshM) {
          maxResolvedMeshM = col.resolvedMeshMaxPenetrationM;
        }
      }

      const n = Math.max(1, sortedFrames.length);
      return {
        sampled_frames: sortedFrames.length,
        total_frames: total,
        before_raw: {
          max_proxy_penetration_mm: Number((maxRawProxyM * 1000).toFixed(2)),
          mean_proxy_penetration_mm: Number(((sumRawProxyM / n) * 1000).toFixed(2)),
          max_deformed_mesh_penetration_mm: Number((maxRawMeshM * 1000).toFixed(2)),
          penetrating_frames_count: rawPenFrames,
          worst_pair: worstRawPair,
          worst_frame: worstRawFrame,
        },
        after_resolved: {
          max_proxy_penetration_mm: Number((maxResolvedProxyM * 1000).toFixed(2)),
          mean_proxy_penetration_mm: Number(((sumResolvedProxyM / n) * 1000).toFixed(2)),
          max_deformed_mesh_penetration_mm: Number((maxResolvedMeshM * 1000).toFixed(2)),
          penetrating_frames_count: resolvedPenFrames,
          worst_pair: worstResolvedPair,
          worst_frame: worstResolvedFrame,
        },
      };
    }, keyFrame);

    beforeAfterAudit[scenarioId] = timelineStats;
    console.log(
      `[collision-audit] ${scenarioId}: BEFORE max=${timelineStats.before_raw.max_proxy_penetration_mm}mm (${timelineStats.before_raw.worst_pair || "none"} @f${timelineStats.before_raw.worst_frame}) -> AFTER max=${timelineStats.after_resolved.max_proxy_penetration_mm}mm (mesh=${timelineStats.after_resolved.max_deformed_mesh_penetration_mm}mm)`,
    );
    return timelineStats;
  }

  // Helper to load scenario, seek to frame, wait a beat for render, and capture screenshot + telemetry
  async function inspectScenarioFrame(scenarioId, frameIdx, screenshotName, mode = "vrm_json") {
    const needRender = Boolean(screenshotName);
    const tel = await page.evaluate(
      async ({ scId, m, f, doRender }) => {
        if (window.__KIMODO_STUDIO__.currentScenarioId !== scId || window.__KIMODO_STUDIO__.currentMode !== m) {
          await window.__KIMODO_STUDIO__.loadScenario(scId, m);
        }
        window.__KIMODO_STUDIO__.setCollisionEnabled(true);
        window.__KIMODO_STUDIO__.setDebugColliders(false);
        return window.__KIMODO_STUDIO__.seekToFrame(f, !doRender);
      },
      { scId: scenarioId, m: mode, f: frameIdx, doRender: needRender },
    );
    if (screenshotName) {
      await page.waitForTimeout(80);
      const shotPath = path.join(SCREENSHOTS_DIR, screenshotName);
      await page.screenshot({ path: shotPath });
    }
    return tel;
  }

  // 1. Test 1: Walk & Stretch
  console.log(`[playwright] Auditing Test 1 (test1_walk_stretch) ...`);
  await auditScenarioCollisionTimeline("test1_walk_stretch", 140, null);
  const t1Start = await inspectScenarioFrame("test1_walk_stretch", 0, null);
  const t1Stretch = await inspectScenarioFrame("test1_walk_stretch", 140, "test1_walk_stretch.png");
  const t1WalkDist = Math.hypot(
    t1Stretch.hipsWorldPosA[0] - t1Start.hipsWorldPosA[0],
    t1Stretch.hipsWorldPosA[2] - t1Start.hipsWorldPosA[2],
  );
  assert(t1WalkDist > 1.0, `Test 1 walk displacement too small: ${t1WalkDist}`);
  assert(t1Stretch.leftFootWorldPosA[1] >= 0.02 && t1Stretch.rightFootWorldPosA[1] >= 0.02, "Test 1 feet penetrated floor");
  scenarioChecks.test1_walk_stretch = {
    passed: true,
    walk_displacement_m: Number(t1WalkDist.toFixed(3)),
    collision_audit: beforeAfterAudit.test1_walk_stretch,
    frame_0: t1Start,
    frame_140: t1Stretch,
    screenshot: path.join(SCREENSHOTS_DIR, "test1_walk_stretch.png"),
  };

  // 2. Test 2: Sit on Chair
  console.log(`[playwright] Auditing Test 2 (test2_sit_chair) ...`);
  await auditScenarioCollisionTimeline("test2_sit_chair", 120, "test2_sit_chair");
  const t2Start = await inspectScenarioFrame("test2_sit_chair", 0, null);
  const t2Sit = await inspectScenarioFrame("test2_sit_chair", 120, "test2_sit_chair.png");
  const t2Stand = await inspectScenarioFrame("test2_sit_chair", 225, null);
  assert(
    t2Sit.hipsWorldPosA[1] >= 0.44 && t2Sit.hipsWorldPosA[1] <= 0.56,
    `Test 2 seated hips Y out of range [0.44, 0.56]: ${t2Sit.hipsWorldPosA[1]}`,
  );
  assert(t2Stand.hipsWorldPosA[1] > 0.72, `Test 2 stand-up hips Y too low: ${t2Stand.hipsWorldPosA[1]}`);
  assert(
    t2Sit.collision.resolvedMaxPenetrationM <= 0.005,
    `Test 2 seated collision penetration too high: ${t2Sit.collision.resolvedMaxPenetrationM}`,
  );
  scenarioChecks.test2_sit_chair = {
    passed: true,
    collision_audit: beforeAfterAudit.test2_sit_chair,
    frame_0: t2Start,
    frame_120_seated: t2Sit,
    frame_225_standing: t2Stand,
    screenshot: path.join(SCREENSHOTS_DIR, "test2_sit_chair.png"),
  };

  // 3. Test 3: Lie on Bed
  console.log(`[playwright] Auditing Test 3 (test3_lie_bed) ...`);
  await auditScenarioCollisionTimeline("test3_lie_bed", 195, "test3_lie_bed");
  const t3Edge = await inspectScenarioFrame("test3_lie_bed", 115, null);
  const t3Lie = await inspectScenarioFrame("test3_lie_bed", 195, "test3_lie_bed.png");
  assert(
    t3Lie.hipsWorldPosA[0] > 1.80 && t3Lie.hipsWorldPosA[1] >= 0.50 && t3Lie.hipsWorldPosA[1] <= 0.65,
    `Test 3 lying on bed hips out of mattress bounds: ${JSON.stringify(t3Lie.hipsWorldPosA)}`,
  );
  assert(
    t3Lie.collision.resolvedMaxPenetrationM <= 0.005,
    `Test 3 lying on bed penetration too high: ${t3Lie.collision.resolvedMaxPenetrationM}`,
  );
  scenarioChecks.test3_lie_bed = {
    passed: true,
    collision_audit: beforeAfterAudit.test3_lie_bed,
    frame_115_edge_sit: t3Edge,
    frame_195_lying: t3Lie,
    screenshot: path.join(SCREENSHOTS_DIR, "test3_lie_bed.png"),
  };

  // 4. Test 4: Smartphone Grab, Hold at Ear & Release + Seek A->B->A Invariance
  console.log(`[playwright] Auditing Test 4 (test4_phone_call) + Seek A->B->A invariance ...`);
  await auditScenarioCollisionTimeline("test4_phone_call", 115, "test4_phone_call");
  const t4Before = await inspectScenarioFrame("test4_phone_call", 20, null);
  const t4Grab = await inspectScenarioFrame("test4_phone_call", 50, "test4_phone_grab.png");
  const t4Ear = await inspectScenarioFrame("test4_phone_call", 115, "test4_phone_call.png");
  const t4After = await inspectScenarioFrame("test4_phone_call", 195, null);
  const t4SeekBack = await inspectScenarioFrame("test4_phone_call", 20, null);

  assert(t4Before.smartphoneAttachedToHand === false, "Phone should be on desk at frame 20");
  assert(t4Grab.smartphoneAttachedToHand === true && t4Grab.rightHandToPhoneDistM < 0.015, "Phone should be grabbed at frame 50");
  assert(
    t4Ear.smartphoneAttachedToHand === true && t4Ear.smartphoneWorldPos[1] > 1.25,
    `Phone should be held at ear height at frame 115, got y=${t4Ear.smartphoneWorldPos[1]}`,
  );
  assert(
    t4After.smartphoneAttachedToHand === false &&
      Math.hypot(
        t4After.smartphoneWorldPos[0] - 0.35,
        t4After.smartphoneWorldPos[1] - 0.76,
        t4After.smartphoneWorldPos[2] - -1.0,
      ) < 0.015,
    `Phone should return to desk (0.35, 0.76, -1.0) at frame 195, got ${JSON.stringify(t4After.smartphoneWorldPos)}`,
  );
  assert(
    t4Ear.collision.resolvedMaxPenetrationM <= 0.005,
    `Test 4 frame 115 penetration too high: ${t4Ear.collision.resolvedMaxPenetrationM}`,
  );
  // Verify A -> B -> A seek determinism (positions + hand/finger/smartphone quaternions)
  const seekDiff = Math.hypot(
    t4Before.rightHandWorldPosA[0] - t4SeekBack.rightHandWorldPosA[0],
    t4Before.rightHandWorldPosA[1] - t4SeekBack.rightHandWorldPosA[1],
    t4Before.rightHandWorldPosA[2] - t4SeekBack.rightHandWorldPosA[2],
  );
  assert(seekDiff < 1e-4 && t4SeekBack.smartphoneAttachedToHand === false, `Seek A->B->A drift: ${seekDiff}`);

  const handQuatSeekAudit = await page.evaluate(() => {
    const dbg = window.__KIMODO_STUDIO__._debug;
    const vrm = dbg.slotA.vrm;
    const phone = dbg.props.smartphoneMesh;
    const sampleQuats = (f) => {
      window.__KIMODO_STUDIO__.seekToFrame(f, true);
      const rHand = vrm.humanoid.getNormalizedBoneNode("rightHand");
      const rIdx = vrm.humanoid.getNormalizedBoneNode("rightIndexProximal");
      const lHand = vrm.humanoid.getNormalizedBoneNode("leftHand");
      return {
        rHandQ: rHand.quaternion.toArray(),
        rIdxQ: rIdx.quaternion.toArray(),
        lHandQ: lHand.quaternion.toArray(),
        phoneP: phone.position.toArray(),
        phoneQ: phone.quaternion.toArray(),
      };
    };
    const snapA1 = sampleQuats(50);
    const snapB = sampleQuats(115);
    const snapC = sampleQuats(195);
    const snapA2 = sampleQuats(50);

    const maxArrDiff = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));
    return {
      rHandQuatDiff: maxArrDiff(snapA1.rHandQ, snapA2.rHandQ),
      rIdxQuatDiff: maxArrDiff(snapA1.rIdxQ, snapA2.rIdxQ),
      lHandQuatDiff: maxArrDiff(snapA1.lHandQ, snapA2.lHandQ),
      phonePosDiff: maxArrDiff(snapA1.phoneP, snapA2.phoneP),
      phoneQuatDiff: maxArrDiff(snapA1.phoneQ, snapA2.phoneQ),
      bPhoneY: snapB.phoneP[1],
      cPhoneY: snapC.phoneP[1],
    };
  });
  assert(
    handQuatSeekAudit.rHandQuatDiff < 1e-6 &&
      handQuatSeekAudit.rIdxQuatDiff < 1e-6 &&
      handQuatSeekAudit.phonePosDiff < 1e-6 &&
      handQuatSeekAudit.phoneQuatDiff < 1e-6,
    `Hand/Finger/Phone quaternion seek A->B->A non-deterministic: ${JSON.stringify(handQuatSeekAudit)}`,
  );

  // Play a short live animation burst of Test 4 for the recorded video
  await page.evaluate(() => {
    window.__KIMODO_STUDIO__.seekToFrame(35);
    window.__KIMODO_STUDIO__.setPlaying(true);
  });
  await page.waitForTimeout(1400);
  await page.evaluate(() => window.__KIMODO_STUDIO__.setPlaying(false));

  scenarioChecks.test4_phone_call = {
    passed: true,
    seek_aba_drift_m: seekDiff,
    hand_quat_seek_aba_audit: handQuatSeekAudit,
    collision_audit: beforeAfterAudit.test4_phone_call,
    frame_20_desk: t4Before,
    frame_50_grab: t4Grab,
    frame_115_ear: t4Ear,
    frame_195_release: t4After,
    screenshot: path.join(SCREENSHOTS_DIR, "test4_phone_call.png"),
  };

  // 5. Test 5: Laptop Keyboard Typing
  console.log(`[playwright] Auditing Test 5 (test5_laptop_typing) ...`);
  await auditScenarioCollisionTimeline("test5_laptop_typing", 90, "test5_laptop_typing");
  const t5Type = await inspectScenarioFrame("test5_laptop_typing", 90, "test5_laptop_typing.png");
  assert(
    t5Type.leftHandToKeyboardDistM < 0.02 && t5Type.rightHandToKeyboardDistM < 0.02,
    `Test 5 hands too far from keyboard targets: L=${t5Type.leftHandToKeyboardDistM}, R=${t5Type.rightHandToKeyboardDistM}`,
  );
  assert(
    t5Type.collision.rawMaxPenetrationM > 0.025 && t5Type.collision.resolvedMaxPenetrationM <= 0.005,
    `Test 5 forearm-desk collision should reduce >25mm raw penetration to <=5mm, got raw=${t5Type.collision.rawMaxPenetrationM}, resolved=${t5Type.collision.resolvedMaxPenetrationM}`,
  );
  // Play a short burst of typing for video
  await page.evaluate(() => {
    window.__KIMODO_STUDIO__.seekToFrame(50);
    window.__KIMODO_STUDIO__.setPlaying(true);
  });
  await page.waitForTimeout(1000);
  await page.evaluate(() => window.__KIMODO_STUDIO__.setPlaying(false));

  scenarioChecks.test5_laptop_typing = {
    passed: true,
    collision_audit: beforeAfterAudit.test5_laptop_typing,
    frame_90_typing: t5Type,
    screenshot: path.join(SCREENSHOTS_DIR, "test5_laptop_typing.png"),
  };

  // 6. Test 6: Multi-Character Conversation (2 Avatars)
  console.log(`[playwright] Auditing Test 6 (test6_multi_conversation, 2 avatars) ...`);
  await auditScenarioCollisionTimeline("test6_multi_conversation", 100, null);
  const t6Start = await inspectScenarioFrame("test6_multi_conversation", 0, null);
  const t6Meet = await inspectScenarioFrame("test6_multi_conversation", 100, "test6_multi_conversation.png");
  assert(t6Meet.avatarCount === 2 && t6Meet.hipsWorldPosB !== null, "Test 6 must display 2 active VRM avatars");
  assert(
    t6Meet.interAvatarDistM >= 0.95 && t6Meet.interAvatarDistM <= 1.45,
    `Test 6 inter-avatar distance should be ~1.2m, got ${t6Meet.interAvatarDistM}`,
  );
  scenarioChecks.test6_multi_conversation = {
    passed: true,
    collision_audit: beforeAfterAudit.test6_multi_conversation,
    frame_0: t6Start,
    frame_100_conversation: t6Meet,
    screenshot: path.join(SCREENSHOTS_DIR, "test6_multi_conversation.png"),
  };

  // 7. Test Direct .BVH Loading Mode & TransformControls Payload Update & Reset T-Pose
  console.log(`[playwright] Auditing Direct .BVH parser mode & TransformControls gizmo payload coupling ...`);
  const bvhModeTel = await inspectScenarioFrame("test2_sit_chair", 120, null, "bvh");
  assert(bvhModeTel && bvhModeTel.totalFrames === 240, `Direct BVH mode failed: ${JSON.stringify(bvhModeTel)}`);

  const gizmoPayloadCheck = await page.evaluate(() => {
    window.__KIMODO_STUDIO__.setGizmoPosition("right_hand_phone", 0.41, 0.82, -0.96);
    const p = window.__KIMODO_STUDIO__.getPayloadPreview();
    window.__KIMODO_STUDIO__.setGizmoPosition("right_hand_phone", 0.35, 0.76, -1.0);
    window.__KIMODO_STUDIO__.resetToTPose();
    return p;
  });
  const ee0Pos = gizmoPayloadCheck?.constraints?.end_effectors?.[0]?.position;
  assert(
    Array.isArray(ee0Pos) && Math.abs(ee0Pos[0] - 0.41) < 1e-3 && Math.abs(ee0Pos[1] - 0.82) < 1e-3,
    `Gizmo position did not update GenerationRequest payload: ${JSON.stringify(ee0Pos)}`,
  );

  // Restore Test 4 at frame 115 before closing
  await inspectScenarioFrame("test4_phone_call", 115, null);

  assert(consoleErrors.length === 0, `Browser console errors detected: ${JSON.stringify(consoleErrors)}`);
  assert(pageErrors.length === 0, `Browser page errors detected: ${JSON.stringify(pageErrors)}`);

  const videoObj = page.video();
  await context.close();
  await browser.close();

  let savedVideoPath = null;
  if (videoObj) {
    const rawVidPath = await videoObj.path();
    savedVideoPath = path.join(VIDEOS_DIR, "studio_interactions_demo.webm");
    fs.renameSync(rawVidPath, savedVideoPath);
  }

  fs.writeFileSync(BEFORE_AFTER_PATH, JSON.stringify(beforeAfterAudit, null, 2), "utf8");

  const report = {
    verified_at: new Date().toISOString(),
    base_url: BASE_URL,
    webgl_context: webglRendererInfo,
    security_probes: securityProbeResults,
    console_errors_count: consoleErrors.length,
    page_errors_count: pageErrors.length,
    direct_bvh_mode_verified: true,
    transform_controls_payload_coupling_verified: true,
    collision_before_after_audit: beforeAfterAudit,
    demo_video: savedVideoPath,
    scenarios: scenarioChecks,
  };

  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2), "utf8");
  console.log(`[playwright] All 6 scenarios, Rapier3D BEFORE/AFTER collision audits, IK contacts, A->B->A seek, BVH mode & security probes PASSED!`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
