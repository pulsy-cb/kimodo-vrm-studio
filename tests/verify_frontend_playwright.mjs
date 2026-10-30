#!/usr/bin/env node
/**
 * End-to-End Playwright Browser Verification, IK/Physics Audit, Screenshot & Video Capture.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "../frontend/node_modules/playwright/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const LOCAL_DIR = path.join(ROOT_DIR, ".local");
const SCREENSHOTS_DIR = path.join(LOCAL_DIR, "screenshots");
const VIDEOS_DIR = path.join(LOCAL_DIR, "videos");
const REPORT_PATH = path.join(LOCAL_DIR, "playwright_verification_report.json");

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

  // Helper to load scenario, seek to frame, wait a beat for render, and capture screenshot + telemetry
  async function inspectScenarioFrame(scenarioId, frameIdx, screenshotName, mode = "vrm_json") {
    await page.evaluate(
      async ({ scId, m }) => {
        await window.__KIMODO_STUDIO__.loadScenario(scId, m);
      },
      { scId: scenarioId, m: mode },
    );
    const tel = await page.evaluate((f) => window.__KIMODO_STUDIO__.seekToFrame(f), frameIdx);
    await page.waitForTimeout(180);
    if (screenshotName) {
      const shotPath = path.join(SCREENSHOTS_DIR, screenshotName);
      await page.screenshot({ path: shotPath });
    }
    return tel;
  }

  // 1. Test 1: Walk & Stretch
  console.log(`[playwright] Auditing Test 1 (test1_walk_stretch) ...`);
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
    frame_0: t1Start,
    frame_140: t1Stretch,
    screenshot: path.join(SCREENSHOTS_DIR, "test1_walk_stretch.png"),
  };

  // 2. Test 2: Sit on Chair
  console.log(`[playwright] Auditing Test 2 (test2_sit_chair) ...`);
  const t2Start = await inspectScenarioFrame("test2_sit_chair", 0, null);
  const t2Sit = await inspectScenarioFrame("test2_sit_chair", 120, "test2_sit_chair.png");
  const t2Stand = await inspectScenarioFrame("test2_sit_chair", 225, null);
  assert(
    t2Sit.hipsWorldPosA[1] >= 0.44 && t2Sit.hipsWorldPosA[1] <= 0.54,
    `Test 2 seated hips Y out of range [0.44, 0.54]: ${t2Sit.hipsWorldPosA[1]}`,
  );
  assert(t2Stand.hipsWorldPosA[1] > 0.72, `Test 2 stand-up hips Y too low: ${t2Stand.hipsWorldPosA[1]}`);
  scenarioChecks.test2_sit_chair = {
    passed: true,
    frame_0: t2Start,
    frame_120_seated: t2Sit,
    frame_225_standing: t2Stand,
    screenshot: path.join(SCREENSHOTS_DIR, "test2_sit_chair.png"),
  };

  // 3. Test 3: Lie on Bed
  console.log(`[playwright] Auditing Test 3 (test3_lie_bed) ...`);
  const t3Edge = await inspectScenarioFrame("test3_lie_bed", 115, null);
  const t3Lie = await inspectScenarioFrame("test3_lie_bed", 195, "test3_lie_bed.png");
  assert(
    t3Lie.hipsWorldPosA[0] > 1.80 && t3Lie.hipsWorldPosA[1] >= 0.50 && t3Lie.hipsWorldPosA[1] <= 0.62,
    `Test 3 lying on bed hips out of mattress bounds: ${JSON.stringify(t3Lie.hipsWorldPosA)}`,
  );
  scenarioChecks.test3_lie_bed = {
    passed: true,
    frame_115_edge_sit: t3Edge,
    frame_195_lying: t3Lie,
    screenshot: path.join(SCREENSHOTS_DIR, "test3_lie_bed.png"),
  };

  // 4. Test 4: Smartphone Grab, Hold at Ear & Release + Seek A->B->A Invariance
  console.log(`[playwright] Auditing Test 4 (test4_phone_call) + Seek A->B->A invariance ...`);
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
      ) < 0.01,
    `Phone should return to desk (0.35, 0.76, -1.0) at frame 195, got ${JSON.stringify(t4After.smartphoneWorldPos)}`,
  );
  // Verify A -> B -> A seek determinism
  const seekDiff = Math.hypot(
    t4Before.rightHandWorldPosA[0] - t4SeekBack.rightHandWorldPosA[0],
    t4Before.rightHandWorldPosA[1] - t4SeekBack.rightHandWorldPosA[1],
    t4Before.rightHandWorldPosA[2] - t4SeekBack.rightHandWorldPosA[2],
  );
  assert(seekDiff < 1e-4 && t4SeekBack.smartphoneAttachedToHand === false, `Seek A->B->A drift: ${seekDiff}`);

  // Play a short live animation burst of Test 4 for the recorded video
  await page.evaluate(() => {
    window.__KIMODO_STUDIO__.seekToFrame(35);
    window.__KIMODO_STUDIO__.setPlaying(true);
  });
  await page.waitForTimeout(1600);
  await page.evaluate(() => window.__KIMODO_STUDIO__.setPlaying(false));

  scenarioChecks.test4_phone_call = {
    passed: true,
    seek_aba_drift_m: seekDiff,
    frame_20_desk: t4Before,
    frame_50_grab: t4Grab,
    frame_115_ear: t4Ear,
    frame_195_release: t4After,
    screenshot: path.join(SCREENSHOTS_DIR, "test4_phone_call.png"),
  };

  // 5. Test 5: Laptop Keyboard Typing
  console.log(`[playwright] Auditing Test 5 (test5_laptop_typing) ...`);
  const t5Type = await inspectScenarioFrame("test5_laptop_typing", 90, "test5_laptop_typing.png");
  assert(
    t5Type.leftHandToKeyboardDistM < 0.02 && t5Type.rightHandToKeyboardDistM < 0.02,
    `Test 5 hands too far from keyboard targets: L=${t5Type.leftHandToKeyboardDistM}, R=${t5Type.rightHandToKeyboardDistM}`,
  );
  // Play a short burst of typing for video
  await page.evaluate(() => {
    window.__KIMODO_STUDIO__.seekToFrame(50);
    window.__KIMODO_STUDIO__.setPlaying(true);
  });
  await page.waitForTimeout(1200);
  await page.evaluate(() => window.__KIMODO_STUDIO__.setPlaying(false));

  scenarioChecks.test5_laptop_typing = {
    passed: true,
    frame_90_typing: t5Type,
    screenshot: path.join(SCREENSHOTS_DIR, "test5_laptop_typing.png"),
  };

  // 6. Test 6: Multi-Character Conversation (2 Avatars)
  console.log(`[playwright] Auditing Test 6 (test6_multi_conversation, 2 avatars) ...`);
  const t6Start = await inspectScenarioFrame("test6_multi_conversation", 0, null);
  const t6Meet = await inspectScenarioFrame("test6_multi_conversation", 100, "test6_multi_conversation.png");
  assert(t6Meet.avatarCount === 2 && t6Meet.hipsWorldPosB !== null, "Test 6 must display 2 active VRM avatars");
  assert(
    t6Meet.interAvatarDistM >= 0.95 && t6Meet.interAvatarDistM <= 1.45,
    `Test 6 inter-avatar distance should be ~1.2m, got ${t6Meet.interAvatarDistM}`,
  );
  scenarioChecks.test6_multi_conversation = {
    passed: true,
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

  const report = {
    verified_at: new Date().toISOString(),
    base_url: BASE_URL,
    webgl_context: webglRendererInfo,
    security_probes: securityProbeResults,
    console_errors_count: consoleErrors.length,
    page_errors_count: pageErrors.length,
    direct_bvh_mode_verified: true,
    transform_controls_payload_coupling_verified: true,
    demo_video: savedVideoPath,
    scenarios: scenarioChecks,
  };

  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2), "utf8");
  console.log(`[playwright] All 6 scenarios, IK contacts, A->B->A seek, BVH mode & security probes PASSED!`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
