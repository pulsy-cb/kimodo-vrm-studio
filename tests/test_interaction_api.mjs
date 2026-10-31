/**
 * Contract test of the public interaction API (frontend/src/interactionApi.ts) used as a foreign consumer would:
 * only InteractionSession / solveHandover + plain Three.js objects. The avatar is placed anywhere, the object is a
 * brand-new mesh with a custom profile (not a studio prop), no studio scene logic is involved.
 */
import assert from "node:assert/strict";
import { chromium } from "../frontend/node_modules/playwright/index.mjs";

const URL = process.env.STUDIO_URL || "http://127.0.0.1:5192";
const browser = await chromium.launch({ headless: true, args: ["--use-gl=angle","--use-angle=swiftshader","--enable-webgl","--ignore-gpu-blocklist"] });
const page = await (await browser.newContext({ viewport: { width: 900, height: 600 } })).newPage();
const errs = []; page.on("pageerror", (e) => errs.push(String(e)));
await page.goto(URL, { waitUntil: "networkidle" });
await page.waitForFunction(() => window.__KIMODO_STUDIO__?.ready, { timeout: 45000 });
await page.evaluate(() => window.__KIMODO_STUDIO__.loadScenario("test6_multi_conversation"));

const r = await page.evaluate(() => {
  const { THREE, slotA, slotB, scene, retargeter, interactionApi: api } = window.__KIMODO_STUDIO__._debug;
  const Y = new THREE.Vector3(0, 1, 0);
  const out = { checks: {} };
  const pose = (slot, hp, yaw) => { retargeter.resetToTPose(slot, 0, 0); const h = slot.vrm.humanoid.getNormalizedBoneNode("hips");
    h.position.copy(hp); h.quaternion.setFromEuler(new THREE.Euler(0, Math.PI + yaw, 0)); slot.vrm.update(0); slot.vrm.scene.updateMatrixWorld(true); };

  const session = new api.InteractionSession(slotA.vrm, "consumer_a");
  // Foreign scene: avatar at an arbitrary place/orientation, new object with a custom (scaled) profile
  const yaw = 1.1, hp = new THREE.Vector3(3.0, slotA.restHipsY * 0.96, -2.0);
  const fwd = new THREE.Vector3(0, 0, -1).applyAxisAngle(Y, yaw);
  const tablet = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.01, 0.17), new THREE.MeshBasicMaterial());
  scene.add(tablet);
  const prof = api.adaptObjectProfileToDimensions(api.BUILTIN_OBJECT_PROFILES.smartphone, [0.09, 0.01, 0.17], "consumer_tablet", "Consumer tablet");
  const restPos = hp.clone().addScaledVector(fwd, 0.40); restPos.y = hp.y - 0.08;
  const restQuat = new THREE.Quaternion().setFromAxisAngle(Y, yaw + 0.1);
  const object = { profile: prof, mesh: tablet, restPosition: restPos, restQuaternion: restQuat };

  const states = [], seq = {};
  for (const f of [0, 30, 45, 60, 90, 120, 150, 170, 195]) {
    pose(slotA, hp, yaw);
    const res = session.solve({ object, action: "call_ear", frame: f });
    states.push(res.state); seq[f] = { feasible: res.feasible, failure: res.failureCode, owner: res.owner, meshMatches: tablet.position.distanceTo(res.objectPosition) < 1e-6, anchorErr: res.primaryHand?.anchorPosErrorM ?? null, pen: res.primaryHand?.maxPhalangePenetrationM ?? null, objMoved: tablet.position.distanceTo(restPos) };
  }
  out.checks.states = states; out.checks.seq = seq;

  // seek determinism A -> B -> A
  const handAt = (f) => { pose(slotA, hp, yaw); session.solve({ object, action: "call_ear", frame: f }); const v = new THREE.Vector3(); slotA.vrm.humanoid.getNormalizedBoneNode("rightHand").getWorldPosition(v); return v; };
  const a1 = handAt(120); handAt(60); const a2 = handAt(120);
  out.checks.seekDriftMm = a1.distanceTo(a2) * 1000;

  // left hand + refused handed grasp
  pose(slotA, hp, yaw);
  const left = session.solve({ object, action: "call_ear", frame: 120, hand: "left" });
  out.checks.left = { feasible: left.feasible, hand: left.primaryHand?.handSide };
  const mug = { profile: "mug", mesh: tablet, restPosition: restPos, restQuaternion: restQuat };
  pose(slotA, hp, yaw);
  out.checks.mugLeft = session.solve({ object: mug, action: "drink_handle", frame: 120, hand: "left" }).failureCode;

  // errors
  const thrown = {};
  try { session.solve({ object: { ...object, profile: "nope" }, action: "call_ear", frame: 0 }); } catch (e) { thrown.unknownProfile = String(e.message).slice(0, 40); }
  try { session.solve({ object, action: "handover_transfer", frame: 0 }); } catch (e) { thrown.handoverViaSolve = String(e.message).slice(0, 40); }
  out.checks.thrown = thrown;

  // other action families run through the same entry point
  const smoke = {};
  for (const [name, action, profile] of [["gamepad", "play_two_hands", "gamepad"], ["button", "press_button", "desk_button"], ["typing", "type_discrete_keys", "laptop_keyboard"]]) {
    pose(slotA, hp, yaw);
    const res = session.solve({ object: { profile, mesh: tablet, restPosition: restPos, restQuaternion: restQuat }, action, frame: 100 });
    smoke[name] = { state: res.state, feasible: res.feasible };
  }
  out.checks.smoke = smoke;

  // handover with two sessions placed anywhere
  const sessionB = new api.InteractionSession(slotB.vrm, "consumer_b");
  const sheet = new THREE.Mesh(new THREE.BoxGeometry(0.21, 0.002, 0.297), new THREE.MeshBasicMaterial()); scene.add(sheet);
  const dir = new THREE.Vector3(0, 0, 1).applyAxisAngle(Y, -0.8);
  const hpA = new THREE.Vector3(-2, slotA.restHipsY * 0.96, 4), hpB = hpA.clone().addScaledVector(dir, 0.9); hpB.y = slotB.restHipsY * 0.96;
  const owners = [];
  for (const f of [30, 70, 90, 100, 120, 160]) {
    pose(slotA, hpA, -0.8); pose(slotB, hpB, -0.8 + Math.PI);
    const res = api.solveHandover(session, sessionB, { object: { profile: "sheet", mesh: sheet, restPosition: hpA.clone(), restQuaternion: new THREE.Quaternion() }, frame: f });
    owners.push(res.owner);
  }
  out.checks.handoverOwners = owners;
  scene.remove(tablet); scene.remove(sheet);
  return out;
});

const c = r.checks;
console.log("states:", c.states.join(" > "));
console.log("seek drift:", c.seekDriftMm.toFixed(3), "mm | left:", JSON.stringify(c.left), "| mug left:", c.mugLeft);
console.log("smoke:", JSON.stringify(c.smoke), "| handover owners:", c.handoverOwners.join(" > "));
await browser.close();

assert.ok(c.states.includes("hold_or_use"), "reaches hold_or_use");
for (const [f, s] of Object.entries(c.seq)) { assert.ok(s.meshMatches, `frame ${f}: mesh pose == returned pose`); assert.ok(s.feasible, `frame ${f}: feasible (${s.failure})`); }
assert.ok(c.seq[120].objMoved > 0.15, "object is carried to the ear (moved >15 cm)");
assert.ok(c.seq[120].anchorErr < 0.03, `anchor error ${c.seq[120].anchorErr}`);
assert.ok(c.seq[120].pen < 0.005, `phalange penetration ${c.seq[120].pen}`);
assert.ok(c.seq[195].objMoved < 0.001, "object back at rest after release/retract");
assert.ok(c.seekDriftMm < 0.01, "seek A->B->A is deterministic");
assert.ok(c.left.feasible && c.left.hand === "left", "left hand works");
assert.equal(c.mugLeft, "HAND_SIDE_UNSUPPORTED");
assert.ok(c.thrown.unknownProfile && c.thrown.handoverViaSolve, "misuse throws explicit errors");
for (const [k, v] of Object.entries(c.smoke)) assert.ok(v.feasible, `${k} feasible`);
assert.ok(c.handoverOwners.includes("avatar_a") && c.handoverOwners.includes("avatar_b"), "authority passes A -> B");
assert.equal(errs.length, 0, errs.join("\n"));
console.log("[interaction-api] PASS");
