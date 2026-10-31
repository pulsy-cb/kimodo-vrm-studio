/**
 * Regression for two UX defects of Interaction V2:
 *  1. Right arm ended up BEHIND the body (forward vector of the usage frame was inverted).
 *  2. V2 modes needed "test 6" to be opened first and kept an unrelated animated avatar B visible.
 * Drives the REAL UI select (fresh page, default scenario) and measures wrist/elbow vs chest-forward.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { chromium } from "../frontend/node_modules/playwright/index.mjs";

const URL = process.env.STUDIO_URL || "http://127.0.0.1:5192";
const OUT = path.resolve(".local/arm-fix");
fs.mkdirSync(OUT, { recursive: true });
const SINGLE = ["v2_phone_call_ear","v2_phone_text_view","v2_phone_film_camera","v2_phone_xl_dimensions","v2_mug_drink_handle","v2_mug_carry_body","v2_gamepad_two_hands","v2_sheet_pick_thin","v2_button_press"];

const browser = await chromium.launch({ headless: true, args: ["--use-gl=angle","--use-angle=swiftshader","--enable-webgl","--ignore-gpu-blocklist"] });
const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
await page.goto(URL, { waitUntil: "networkidle" });
await page.waitForFunction(() => window.__KIMODO_STUDIO__?.ready, { timeout: 45000 });

const probe = () => page.evaluate(() => {
  const S = window.__KIMODO_STUDIO__; const { THREE, slotA, slotB } = S._debug; const h = slotA.vrm.humanoid;
  const P = (n) => { const v = new THREE.Vector3(); h.getNormalizedBoneNode(n).getWorldPosition(v); return v; };
  const n = S.getTelemetry()?.totalFrames ?? 210; let minWr = 9, minEl = 9;
  for (let f = 0; f < n; f += 3) {
    S.seekToFrame(f, true);
    const q = new THREE.Quaternion(); h.getNormalizedBoneNode("chest").getWorldQuaternion(q);
    const fwd = new THREE.Vector3(0, 0, 1).applyQuaternion(q); fwd.y = 0; fwd.normalize();
    const c = P("chest");
    minWr = Math.min(minWr, P("rightHand").sub(c).dot(fwd)); minEl = Math.min(minEl, P("rightLowerArm").sub(c).dot(fwd));
  }
  return { scenario: S.currentScenarioId, bVisible: slotB.vrm.scene.visible, minWr: +minWr.toFixed(3), minEl: +minEl.toFixed(3) };
});

const report = {};
for (const mode of SINGLE) {
  await page.selectOption('[data-testid="v2-mode-select"]', mode);
  await page.waitForTimeout(1500);
  const r = await probe();
  report[mode] = r;
  console.log(mode, JSON.stringify(r));
  assert.ok(!r.bVisible, `${mode}: avatar B must be hidden`);
  assert.ok(r.minWr > -0.05, `${mode}: right wrist behind body (${r.minWr} m)`);
  assert.ok(r.minEl > -0.15, `${mode}: right elbow behind body (${r.minEl} m)`);
}
// test 6 first, then a single-avatar mode: B must disappear
await page.evaluate(() => window.__KIMODO_STUDIO__.loadScenario("test6_multi_conversation"));
await page.selectOption('[data-testid="v2-mode-select"]', "v2_phone_text_view");
await page.waitForTimeout(800);
assert.ok(!(await probe()).bVisible, "B hidden after test6 + single mode");
// handover: B visible and scenario auto-switched
await page.evaluate(() => window.__KIMODO_STUDIO__.loadScenario("test1_walk_stretch"));
await page.selectOption('[data-testid="v2-mode-select"]', "v2_sheet_transfer");
await page.waitForTimeout(1500);
const ho = await probe(); console.log("handover", JSON.stringify(ho));
assert.equal(ho.scenario, "test6_multi_conversation"); assert.ok(ho.bVisible, "handover needs avatar B");
assert.equal(errors.length, 0, errors.join("\n"));
fs.writeFileSync(path.join(OUT, "ui_flow_report.json"), JSON.stringify(report, null, 2));
await browser.close();
console.log("[ui-flow] PASS");
