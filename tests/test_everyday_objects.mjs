/**
 * Everyday objects added with DATA ONLY (profiles/everyday/*.json: water bottle, book, TV remote; no grasp anchors authored,
 * Level-2 synthesis) and driven through the public API. Checks, per object / action / hand / avatar placement:
 * no failure, hold reached, anchor error, no phalange penetration, fingers really in contact, arm in front of the body,
 * and identical avatar-local result when the whole scene is yawed/moved.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { chromium } from "../frontend/node_modules/playwright/index.mjs";

const URL = process.env.STUDIO_URL || "http://127.0.0.1:5192";
const OBJECTS = { water_bottle: ["drink_vessel", "carry_body"], book: ["read_held"], tv_remote: ["point_remote"] };
const profs = Object.fromEntries(Object.keys(OBJECTS).map((n) => [n, fs.readFileSync(`profiles/everyday/${n}.json`, "utf8")]));
const browser = await chromium.launch({ headless: true, args: ["--use-gl=angle","--use-angle=swiftshader","--enable-webgl","--ignore-gpu-blocklist"] });
const page = await (await browser.newContext({ viewport: { width: 900, height: 600 } })).newPage();
const errs = []; page.on("pageerror", (e) => errs.push(String(e)));
await page.goto(URL, { waitUntil: "networkidle" });
await page.waitForFunction(() => window.__KIMODO_STUDIO__?.ready, { timeout: 45000 });
await page.evaluate(() => window.__KIMODO_STUDIO__.loadScenario("test4_phone_call"));

const rows = await page.evaluate(([profs, OBJECTS]) => {
  const { THREE, slotA, scene, retargeter, interactionApi: api } = window.__KIMODO_STUDIO__._debug; const Y = new THREE.Vector3(0, 1, 0);
  const session = new api.InteractionSession(slotA.vrm);
  const geo = { water_bottle: () => new THREE.CylinderGeometry(0.033, 0.033, 0.22, 24), book: () => new THREE.BoxGeometry(0.15, 0.025, 0.21), tv_remote: () => new THREE.BoxGeometry(0.045, 0.02, 0.17) };
  const rows = [];
  for (const id of Object.keys(profs)) {
    const profile = api.importObjectProfileFromJson(profs[id], false);
    const mesh = new THREE.Mesh(geo[id](), new THREE.MeshBasicMaterial()); scene.add(mesh);
    for (const action of OBJECTS[id]) for (const hand of ["right", "left"]) {
      const ref = {};
      for (const [yaw, tx, tz] of [[0, 0.28, -0.58], [1.2, 2, 1], [-2.4, -1.5, 0.5]]) {
        const hp = new THREE.Vector3(tx, slotA.restHipsY * 0.96, tz); const fwd = new THREE.Vector3(0, 0, -1).applyAxisAngle(Y, yaw), right = new THREE.Vector3(1, 0, 0).applyAxisAngle(Y, yaw);
        const rest = hp.clone().addScaledVector(fwd, 0.40); rest.y = hp.y - 0.08 + (id === "water_bottle" ? 0.11 : 0);
        const restQ = new THREE.Quaternion().setFromAxisAngle(Y, yaw);
        const row = { id, action, hand, yaw, fail: [], holdFrames: 0, errMm: 0, penMm: 0, minContacts: 99, behind: -9, localWrist: null };
        for (const f of [0, 45, 60, 90, 120, 160, 195]) {
          retargeter.resetToTPose(slotA, 0, 0); const h = slotA.vrm.humanoid.getNormalizedBoneNode("hips"); h.position.copy(hp); h.quaternion.setFromEuler(new THREE.Euler(0, Math.PI + yaw, 0)); slotA.vrm.update(0); slotA.vrm.scene.updateMatrixWorld(true);
          const r = session.solve({ object: { profile, mesh, restPosition: rest, restQuaternion: restQ }, action, frame: f, hand });
          if (r.failureCode) row.fail.push(r.failureCode);
          row.penMm = Math.max(row.penMm, (r.primaryHand?.maxPhalangePenetrationM ?? 0) * 1000);
          if (r.state === "hold_or_use") { row.holdFrames++; row.errMm = Math.max(row.errMm, (r.primaryHand?.anchorPosErrorM ?? 0) * 1000); row.minContacts = Math.min(row.minContacts, r.primaryHand?.activePhalangeContactCount ?? 0); }
          const v = new THREE.Vector3(); slotA.vrm.humanoid.getNormalizedBoneNode(hand + "Hand").getWorldPosition(v); const d = v.sub(hp);
          if (f >= 60 && f <= 160) row.behind = Math.max(row.behind, -d.dot(fwd));
          if (f === 90) row.localWrist = [d.dot(right), d.y, d.dot(fwd)];
        }
        rows.push(row);
      }
    }
    scene.remove(mesh);
  }
  return rows;
}, [profs, OBJECTS]);
await browser.close();

let worstInv = 0;
const byKey = {};
for (const r of rows) (byKey[`${r.id}/${r.action}/${r.hand}`] ??= []).push(r);
for (const [k, list] of Object.entries(byKey)) {
  const base = list[0].localWrist;
  for (const r of list) worstInv = Math.max(worstInv, ...r.localWrist.map((v, i) => Math.abs(v - base[i]) * 1000));
  const w = list[0];
  console.log(`${k.padEnd(36)} hold=${w.holdFrames} err=${w.errMm.toFixed(1)}mm pen=${w.penMm.toFixed(1)}mm contacts=${w.minContacts} behind=${w.behind.toFixed(3)}`);
}
console.log(`worst avatar-local difference across placements: ${worstInv.toFixed(2)} mm`);
for (const r of rows) {
  const tag = `${r.id}/${r.action}/${r.hand}@yaw${r.yaw}`;
  assert.deepEqual(r.fail, [], `${tag}: failure ${r.fail}`);
  assert.ok(r.holdFrames >= 3, `${tag}: no hold`);
  assert.ok(r.errMm <= 25, `${tag}: anchor error ${r.errMm}`);
  assert.ok(r.penMm <= 1.0, `${tag}: penetration ${r.penMm}`);
  assert.ok(r.minContacts >= 4, `${tag}: only ${r.minContacts} phalanges in contact`);
  assert.ok(r.behind < 0.05, `${tag}: hand behind the body (${r.behind})`);
}
assert.ok(worstInv <= 2, `result depends on placement (${worstInv} mm)`);
assert.equal(errs.length, 0, errs.join("\n"));
console.log("[everyday-objects] PASS");
