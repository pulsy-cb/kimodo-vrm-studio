/**
 * Scene-independence of the gamepad, desk-button, keyboard-typing and A->B sheet-handover solvers.
 * The same avatar-relative situation is replayed with the whole scene rigidly yawed/translated; the
 * avatar-local position of hands/elbows must not change (<= 2 mm). Also checks the arms never go
 * behind the body. Single-hand solver is covered by test_solver_scene_invariance.mjs.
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

const res = await page.evaluate(() => {
  const S = window.__KIMODO_STUDIO__; const { THREE, slotA, slotB, props, v2Api, retargeter } = S._debug;
  const W = {prepStartFrame:25,approachStartFrame:34,preContactFrame:44,contactFrame:50,useStartFrame:78,useEndFrame:150,releaseFrame:180,retractEndFrame:198,handoverReceiverPreContactFrame:65,handoverDoubleContactStartFrame:82,handoverAuthoritySwitchFrame:96,handoverDonorReleaseFrame:110};
  const frames = [0, 40, 60, 90, 120, 160, 190];
  const BONES = ["rightHand", "leftHand", "rightLowerArm", "leftLowerArm"];
  const Y = new THREE.Vector3(0, 1, 0);
  const prepare = (slot, hp, faceYaw) => {
    retargeter.resetToTPose(slot, 0, 0);
    const h = slot.vrm.humanoid.getNormalizedBoneNode("hips");
    h.position.copy(hp); h.quaternion.setFromEuler(new THREE.Euler(0, faceYaw, 0));
    slot.vrm.update(0); slot.vrm.scene.updateMatrixWorld(true);
  };
  const local = (slot, hp, faceYaw) => {
    // coordinates in the avatar's own frame (right, up, back-of-body) relative to its hips
    const fwd = new THREE.Vector3(0, 0, 1).applyAxisAngle(Y, faceYaw), right = new THREE.Vector3(-1, 0, 0).applyAxisAngle(Y, faceYaw);
    const out = {};
    for (const b of BONES) { const v = new THREE.Vector3(); slot.vrm.humanoid.getNormalizedBoneNode(b).getWorldPosition(v); v.sub(hp);
      out[b] = [v.dot(right), v.y, -v.dot(fwd)]; }
    return out; // [right, up, behind]
  };
  const pad = (yaw, t, f) => { // avatar faces local -Z rotated by yaw; hips at t
    const hp = new THREE.Vector3(t.x, slotA.restHipsY * 0.96, t.z); const face = Math.PI + yaw; prepare(slotA, hp, face);
    const fwd = new THREE.Vector3(0, 0, -1).applyAxisAngle(Y, yaw), right = new THREE.Vector3(1, 0, 0).applyAxisAngle(Y, yaw);
    return { hp, face, fwd, right, q: new THREE.Quaternion().setFromAxisAngle(Y, yaw) };
  };
  const solvers = {
    gamepad: (c, f) => { const p = c.hp.clone().addScaledVector(c.fwd, 0.40); p.y = 0.76;
      v2Api.solveTwoHandGamepadInteraction(slotA.vrm, v2Api.buildAvatarInteractionProfile(slotA.vrm,"a","a","a"), v2Api.computeAnatomicalPalmBasis(slotA.vrm,"left"), v2Api.computeAnatomicalPalmBasis(slotA.vrm,"right"), props.gamepadMesh, v2Api.BUILTIN_OBJECT_PROFILES.gamepad, p, c.q.clone().multiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(0.22,0,0))), W, f); },
    button: (c, f) => { const p = c.hp.clone().addScaledVector(c.fwd, 0.42).addScaledVector(c.right, -0.12); p.y = 0.76;
      v2Api.solveDeskButtonPressInteraction(slotA.vrm, v2Api.buildAvatarInteractionProfile(slotA.vrm,"a","a","a"), v2Api.computeAnatomicalPalmBasis(slotA.vrm,"left"), props.deskButtonGroup, props.deskButtonPlunger, v2Api.BUILTIN_OBJECT_PROFILES.desk_button, p, c.q.clone(), W, f); },
    keyboard: (c, f) => { const base = c.hp.clone().addScaledVector(c.fwd, 0.5); base.y = 0.78;
      const l = base.clone().addScaledVector(c.right, -0.144), r = base.clone().addScaledVector(c.right, 0.144);
      v2Api.solveDiscreteKeyboardTypingInteraction(slotA.vrm, v2Api.computeAnatomicalPalmBasis(slotA.vrm,"left"), v2Api.computeAnatomicalPalmBasis(slotA.vrm,"right"), l, r, f, 1.0, 1.0); },
  };
  const report = { cases: [] };
  const diffMm = (a, b) => { let m = 0; for (const k of BONES) for (let i = 0; i < 3; i++) m = Math.max(m, Math.abs(a[k][i] - b[k][i])); return m * 1000; };
  for (const [name, fn] of Object.entries(solvers)) {
    const run = (yaw, t) => frames.map((f) => { const c = pad(yaw, t, f); fn(c, f); return local(slotA, c.hp, c.face); });
    const ref = run(0, { x: 0.28, z: -0.58 });
    let worst = 0, behind = -9;
    for (const [yaw, tx, tz] of [[0, 1.2, 0.5], [0.7, -0.8, 1.1], [Math.PI / 2, 0.2, -2.0], [Math.PI, 1.5, 1.5], [-2.3, -1.0, 0.4]]) {
      const o = run(yaw, { x: tx, z: tz });
      o.forEach((s, i) => { worst = Math.max(worst, diffMm(s, ref[i])); });
    }
    ref.forEach((s, i) => { if (frames[i] >= 40) behind = Math.max(behind, s.rightHand[2], s.leftHand[2]); });
    report.cases.push({ solver: name, worstInvarianceMm: +worst.toFixed(1), maxHandBehindHipsM: +behind.toFixed(3) });
  }
  // A -> B handover: A at origin facing +axis, B facing A, then the whole pair rigidly moved
  const profA = v2Api.buildAvatarInteractionProfile(slotA.vrm, "a", "a", "a"), profB = v2Api.buildAvatarInteractionProfile(slotB.vrm, "b", "b", "b");
  const sheetProf = v2Api.BUILTIN_OBJECT_PROFILES.sheet;
  const hand = (yaw, t, f) => {
    const dir = new THREE.Vector3(0, 0, 1).applyAxisAngle(Y, yaw);
    const hpA = new THREE.Vector3(t.x, slotA.restHipsY * 0.96, t.z); const hpB = hpA.clone().addScaledVector(dir, 0.9); hpB.y = slotB.restHipsY * 0.96;
    prepare(slotA, hpA, yaw); prepare(slotB, hpB, yaw + Math.PI);
    v2Api.solveInterAvatarSheetTransfer(slotA.vrm, profA, v2Api.computeAnatomicalPalmBasis(slotA.vrm, "right"), slotB.vrm, profB, v2Api.computeAnatomicalPalmBasis(slotB.vrm, "right"), props.sheetMesh, sheetProf, W, f, false);
    return [local(slotA, hpA, yaw), local(slotB, hpB, yaw + Math.PI)];
  };
  const hRef = frames.map((f) => hand(0, { x: 0, z: 0 }, f));
  let hWorst = 0;
  for (const [yaw, tx, tz] of [[0, 1.0, 2.0], [0.9, -1.0, 0.5], [Math.PI / 2, 0.3, -1.5], [-2.5, 2.0, 1.0]]) {
    frames.forEach((f, i) => { const o = hand(yaw, { x: tx, z: tz }, f); hWorst = Math.max(hWorst, diffMm(o[0], hRef[i][0]), diffMm(o[1], hRef[i][1])); });
  }
  report.cases.push({ solver: "handover", worstInvarianceMm: +hWorst.toFixed(1), maxHandBehindHipsM: null });
  return report;
});

for (const c of res.cases) console.log(`${c.solver.padEnd(9)} invariance worst = ${c.worstInvarianceMm} mm, hand behind hips max = ${c.maxHandBehindHipsM}`);
await browser.close();
for (const c of res.cases) assert.ok(c.worstInvarianceMm <= 2, `${c.solver} depends on world placement (${c.worstInvarianceMm} mm)`);
for (const c of res.cases) if (c.maxHandBehindHipsM !== null) assert.ok(c.maxHandBehindHipsM < 0.05, `${c.solver}: hand behind the body (${c.maxHandBehindHipsM} m)`);
assert.equal(errs.length, 0, errs.join("\n"));
console.log("[all-solvers-invariance] PASS");
