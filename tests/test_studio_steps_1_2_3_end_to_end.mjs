/**
 * End-to-End Verification of Steps 1, 2, and 3:
 * - Étape 1: Continuous Street/Sidewalk -> Front Door -> Room -> Furniture Surface -> Object Interaction
 *            (`buildStudioRouteToSurface`, `applyStudioWalkingGait`, `solveStudioNavigationAndInteractionFrame`)
 *            on BOTH VRM avatars (`Seed-san.vrm` AND `VRM1_Constraint_Twist_Sample.vrm`).
 * - Étape 2: Supine `"sleep"` posture on bed anchors (`placeOnStudioPostureAnchor`) +
 *            Two-Avatar Counter/Island Handover (`placeAndSolveCounterHandover` across `kitchen-island-47f4c8`
 *            and `reception-desk-3d6913`).
 * - Étape 3: Drop-in `slop-newyork` `FilmRuntime` bridge (`applyKimodoInteractionToSlopRuntime`)
 *            across Case 32 Scene 1 (Sarah), Scene 2 (Léo), and Scene 3 (Emma), verifying `< 25 mm` contact error
 *            and `anatomicalNaturalness.allNatural === true`.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { chromium } from "../frontend/node_modules/playwright/index.mjs";

const STUDIO_URL = process.env.STUDIO_URL || "http://127.0.0.1:5192";
const OUT_PNG = path.resolve(".local/generalization/steps_1_2_3_verification.png");
fs.mkdirSync(path.dirname(OUT_PNG), { recursive: true });

const browser = await chromium.launch({
  ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } : {}),
  headless: true,
  args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-webgl", "--ignore-gpu-blocklist"],
});
const page = await (await browser.newContext({ viewport: { width: 1440, height: 860 } })).newPage();
const errs = [];
page.on("pageerror", (e) => errs.push(String(e)));

await page.goto(STUDIO_URL, { waitUntil: "networkidle" });
await page.waitForFunction(() => window.__KIMODO_STUDIO__?.ready, { timeout: 45000 });

const report = await page.evaluate(async () => {
  window.__KIMODO_STUDIO__.setPlaying(false);
  const { THREE, scene, camera, renderer, slotA, slotB, loadVrmAvatar, interactionApi: api } =
    window.__KIMODO_STUDIO__._debug;

  if (slotB?.vrm?.scene) slotB.vrm.scene.visible = false;
  const vrmA = slotA.vrm;
  vrmA.scene.visible = true;

  const loadVrmActor = async (url, tint) => {
    const { vrm } = await loadVrmAvatar(url, tint);
    scene.add(vrm.scene);
    return vrm;
  };

  const sarahVrm = await loadVrmActor("/models/Seed-san.vrm");
  const leoVrm = await loadVrmActor("/models/Seed-san.vrm", 0x38bdf8);
  const emmaVrm = await loadVrmActor("/models/Seed-san.vrm", 0xa855f7);
  const ownerVrm = await loadVrmActor("/models/VRM1_Constraint_Twist_Sample.vrm", 0xf59e0b);

  // Build synthetic studio set catalog matching `herytstory-house-1` + `shared-reception`
  const mockSetGroup = new THREE.Group();
  const mockInterior = new THREE.Group();
  mockSetGroup.add(mockInterior);
  scene.add(mockSetGroup);

  const addFurniture = (assetId, size, pos, rotY = 0) => {
    const m = new THREE.Mesh(
      new THREE.BoxGeometry(...size),
      new THREE.MeshStandardMaterial({ color: 0x6b7280, roughness: 0.8 }),
    );
    m.position.set(pos[0], size[1] * 0.5, pos[2]);
    m.rotation.y = rotY;
    m.userData.assetId = assetId;
    mockInterior.add(m);
    return m;
  };

  addFurniture("coffee-table-acc698", [1.1, 0.42, 0.62], [-2.1, 0, 1.4], 0);
  addFurniture("kitchen-island-47f4c8", [1.8, 0.90, 0.82], [1.8, 0, 0.8], 0);
  addFurniture("reception-desk-3d6913", [2.0, 1.02, 0.76], [0.0, 0, -2.2], 0);

  const catalog = api.extractStudioSetAnchors({
    id: "herytstory-house-1",
    x: 0,
    z: 0,
    w: 11,
    d: 11,
    rotation: 0,
    group: mockSetGroup,
    interior: mockInterior,
    rooms: [
      { name: "Séjour ouvert et cuisine intégrée", x0: -5.5, x1: 5.5, z0: -1.0, z1: 5.5 },
      { name: "Suite aux boiseries claires", x0: -5.5, x1: -1.0, z0: -5.5, z1: -1.0 },
    ],
    anchors: [
      { id: "herytstory-double-bed", action: "sleep", position: [-3.2, 0.56, -3.4], heading: 0 },
      { id: "herytstory-sofa-sit", action: "sit", position: [-2.1, 0.45, 2.15], heading: Math.PI },
    ],
  });

  // =========================================================================
  // STEP 1: CONTINUOUS STREET -> FRONT DOOR -> ROOM -> SURFACE -> INTERACTION
  // =========================================================================
  const coffeeAnchor = catalog.surfaceAnchors.find((s) => s.assetId === "coffee-table-acc698");
  const phonePoly = api.createSlopSmartphoneProp();
  const phoneVrm = api.createSlopSmartphoneProp();
  scene.add(phonePoly, phoneVrm);

  const sessionSarahVrm = new api.InteractionSession(sarahVrm, "sarah_vrm", "Sarah_VRM");
  const sessionVrmA = new api.InteractionSession(vrmA, "vrm_a", "VRM_A");

  const step1CompanionTimeline = [];
  const step1VrmTimeline = [];

  for (const f of [0, 30, 60, 89, 98, 165, 200]) {
    const rSarah = api.solveStudioNavigationAndInteractionFrame({
      sessionOrAvatar: sessionSarahVrm,
      catalog,
      surfaceAnchor: coffeeAnchor,
      objectMesh: phonePoly,
      profile: api.SLOP_SMARTPHONE_PROFILE,
      action: "call_ear",
      frame: f,
      walkFrames: 90,
      transitionFrames: 18,
    });
    const natSarah = api.enforceAnatomicalPostureNaturalness(sessionSarahVrm.vrm);
    step1CompanionTimeline.push({
      frame: f,
      phase: rSarah.phase,
      posture: rSarah.appliedPosture,
      distTraveledM: Number(rSarah.distanceTraveledM.toFixed(2)),
      totalRouteM: Number(rSarah.route.totalLengthM.toFixed(2)),
      pos: rSarah.actorWorldPosition.toArray().map((x) => Number(x.toFixed(2))),
      state: rSarah.interaction?.state ?? null,
      feasible: rSarah.interaction?.feasible ?? true,
      errMm: Number(((rSarah.interaction?.primaryHand?.anchorPosErrorM ?? 0) * 1000).toFixed(2)),
      allNatural: natSarah.isNatural,
    });

    const rVrm = api.solveStudioNavigationAndInteractionFrame({
      sessionOrAvatar: sessionVrmA,
      catalog,
      surfaceAnchor: coffeeAnchor,
      objectMesh: phoneVrm,
      profile: api.SLOP_SMARTPHONE_PROFILE,
      action: "call_ear",
      frame: f,
      walkFrames: 90,
      transitionFrames: 18,
    });
    const natVrm = api.enforceAnatomicalPostureNaturalness(sessionVrmA.vrm);
    step1VrmTimeline.push({
      frame: f,
      phase: rVrm.phase,
      posture: rVrm.appliedPosture,
      distTraveledM: Number(rVrm.distanceTraveledM.toFixed(2)),
      totalRouteM: Number(rVrm.route.totalLengthM.toFixed(2)),
      pos: rVrm.actorWorldPosition.toArray().map((x) => Number(x.toFixed(2))),
      state: rVrm.interaction?.state ?? null,
      feasible: rVrm.interaction?.feasible ?? true,
      errMm: Number(((rVrm.interaction?.primaryHand?.anchorPosErrorM ?? 0) * 1000).toFixed(2)),
      allNatural: natVrm.isNatural,
    });
  }

  // =========================================================================
  // STEP 2A: SUPINE "SLEEP" POSTURE ON BED ANCHORS (SEED-SAN + TWIST VRM)
  // =========================================================================
  const sleepAnchor = catalog.postureAnchors.find((a) => a.action === "sleep");
  const sleepSarah = api.placeOnStudioPostureAnchor(sessionSarahVrm, sleepAnchor);
  const hipsSarah = sessionSarahVrm.vrm.humanoid.getNormalizedBoneNode("hips").getWorldPosition(new THREE.Vector3());
  const headSarah = sessionSarahVrm.vrm.humanoid.getNormalizedBoneNode("head").getWorldPosition(new THREE.Vector3());
  const natSleepSarah = api.enforceAnatomicalPostureNaturalness(sessionSarahVrm.vrm);

  const sleepVrm = api.placeOnStudioPostureAnchor(sessionVrmA, sleepAnchor);
  const hipsVrm = sessionVrmA.vrm.humanoid.getNormalizedBoneNode("hips").getWorldPosition(new THREE.Vector3());
  const headVrm = sessionVrmA.vrm.humanoid.getNormalizedBoneNode("head").getWorldPosition(new THREE.Vector3());
  const natSleepVrm = api.enforceAnatomicalPostureNaturalness(sessionVrmA.vrm);

  const step2Sleep = {
    seedSan: {
      appliedPosture: sleepSarah.appliedPosture,
      hipsY: Number(hipsSarah.y.toFixed(3)),
      headY: Number(headSarah.y.toFixed(3)),
      horizontalSpanM: Number(Math.hypot(headSarah.x - hipsSarah.x, headSarah.z - hipsSarah.z).toFixed(3)),
      allNatural: natSleepSarah.isNatural,
    },
    vrm: {
      appliedPosture: sleepVrm.appliedPosture,
      hipsY: Number(hipsVrm.y.toFixed(3)),
      headY: Number(headVrm.y.toFixed(3)),
      horizontalSpanM: Number(Math.hypot(headVrm.x - hipsVrm.x, headVrm.z - hipsVrm.z).toFixed(3)),
      allNatural: natSleepVrm.isNatural,
    },
  };

  // =========================================================================
  // STEP 2B: COUNTER HANDOVER (DONOR VRM -> RECEIVER VRM ACROSS ISLAND)
  // =========================================================================
  const islandAnchor = catalog.surfaceAnchors.find((s) => s.assetId === "kitchen-island-47f4c8");
  const sheetMesh = new THREE.Mesh(
    new THREE.BoxGeometry(0.21, 0.004, 0.297),
    new THREE.MeshStandardMaterial({ color: 0xf8fafc }),
  );
  scene.add(sheetMesh);

  const sessionOwnerVrm = new api.InteractionSession(ownerVrm, "owner_vrm", "Owner_VRM");
  const step2HandoverFrames = [];
  for (const f of [40, 75, 90, 100, 130]) {
    const ho = api.placeAndSolveCounterHandover({
      donorSessionOrAvatar: sessionOwnerVrm,
      receiverSessionOrAvatar: sessionVrmA,
      surfaceAnchor: islandAnchor,
      objectMesh: sheetMesh,
      profile: "sheet",
      frame: f,
    });
    step2HandoverFrames.push({
      frame: f,
      owner: ho.handover.owner,
      state: ho.handover.state,
      feasible: ho.handover.feasible,
      donorErrMm: Number(((ho.handover.primaryHand?.anchorPosErrorM ?? 0) * 1000).toFixed(2)),
      receiverErrMm: Number(((ho.handover.secondaryHand?.anchorPosErrorM ?? 0) * 1000).toFixed(2)),
      allNatural: ho.handover.anatomicalNaturalness.isNatural,
    });
  }

  // =========================================================================
  // STEP 3: DROP-IN SLOP-NEWYORK RUNTIME BRIDGE (`applyKimodoInteractionToSlopRuntime`)
  // =========================================================================
  const kbProp = api.createSlopKeyboardProp();
  const mouseProp = api.createSlopMouseProp();
  const leoHeadsetProp = api.createSlopHeadsetProp();
  const emmaCtrlProp = api.createSlopControllerProp();
  const emmaHeadsetProp = api.createSlopHeadsetProp();
  scene.add(kbProp, mouseProp, leoHeadsetProp, emmaCtrlProp, emmaHeadsetProp);

  // Scene 1 via bridge
  const s1Bridge = api.applyKimodoInteractionToSlopRuntime(
    {
      cast: [{ id: "char_sarah", root: sarahVrm.scene, vrm: sarahVrm }],
      props: [{ def: { id: "prop_smartphone", kind: "smartphone", actor: "char_sarah", position: [0, 0, 0] }, root: phonePoly }],
    },
    {
      localFrame: 60,
      scene: { id: "SCENE_01", startFrame: 0, endFrame: 186 },
      actors: [{ id: "char_sarah", action: { from: [-1.95, 0, 1.6], to: [-1.95, 0, 1.6], heading: 0 } }],
    },
  );

  // Scene 2 via bridge
  const s2Bridge = api.applyKimodoInteractionToSlopRuntime(
    {
      cast: [{ id: "char_leo", root: leoVrm.scene, vrm: leoVrm }],
      props: [
        { def: { id: "prop_clavier", kind: "keyboard", position: [4.15, 0.759, 2.58], rotation: [0, Math.PI, 0], socket: "world" }, root: kbProp },
        { def: { id: "prop_souris", kind: "mouse", position: [3.85, 0.785, 2.72], socket: "world" }, root: mouseProp },
        { def: { id: "prop_casque_leo", kind: "headset", actor: "char_leo", position: [0, 0.005, 0], socket: "Head" }, root: leoHeadsetProp },
      ],
    },
    {
      localFrame: 130,
      scene: { id: "SCENE_02", startFrame: 186, endFrame: 467 },
      actors: [{ id: "char_leo", action: { from: [4.05, 0, 3.2], to: [4.05, 0, 3.2], heading: Math.PI } }],
    },
  );

  // Scene 3 via bridge
  const s3Bridge = api.applyKimodoInteractionToSlopRuntime(
    {
      cast: [{ id: "char_emma", root: emmaVrm.scene, vrm: emmaVrm }],
      props: [
        { def: { id: "prop_manette", kind: "controller", actor: "char_emma", position: [0, 0, 0], socket: "RightHand" }, root: emmaCtrlProp },
        { def: { id: "prop_casque_emma", kind: "headset", actor: "char_emma", position: [0, 0.005, 0], socket: "Head" }, root: emmaHeadsetProp },
      ],
    },
    {
      localFrame: 120,
      scene: { id: "SCENE_03", startFrame: 467, endFrame: 651 },
      actors: [{ id: "char_emma", action: { from: [-3.25, 0, -1.65], to: [-3.25, 0, -1.65], heading: 0 } }],
    },
  );

  // Position all actors in a clean showcase tableau for the verification screenshot:
  // - Center: Owner (VRM) handing sheet across the kitchen island to VRM_A at frame 90
  // - Left: Sarah (VRM) sleeping on the bed anchor
  // - Right: Emma (VRM) cross-legged playing gamepad
  api.placeOnStudioPostureAnchor(sessionSarahVrm, {
    id: "showcase-bed",
    action: "sleep",
    position: [-1.6, 0.52, 0.0],
    heading: 0,
  });
  api.placeAndSolveCounterHandover({
    donorSessionOrAvatar: sessionOwnerVrm,
    receiverSessionOrAvatar: sessionVrmA,
    surfaceAnchor: {
      id: "showcase-island",
      assetId: "kitchen-island-47f4c8",
      kind: "counter",
      roomName: "Séjour",
      surfacePosition: [0.0, 0.88, 0.0],
      surfaceSpanM: [0.9, 0.7],
      actorPosition: [0.0, 0.0, 0.48],
      actorHeading: Math.PI,
    },
    objectMesh: sheetMesh,
    profile: "sheet",
    frame: 90,
  });
  emmaVrm.scene.position.set(1.5, 0, 0.2);
  emmaVrm.scene.rotation.set(0, 0, 0);
  const sessionEmma = new api.InteractionSession(emmaVrm, "emma_vrm", "Emma_VRM");
  api.solveCase32EmmaGamingFrame(sessionEmma, { controller: emmaCtrlProp, headset: emmaHeadsetProp }, 90);

  leoVrm.scene.visible = false;
  mockSetGroup.visible = false;
  phonePoly.visible = false;
  phoneVrm.visible = false;
  kbProp.visible = false;
  mouseProp.visible = false;
  leoHeadsetProp.visible = false;

  camera.position.set(0.0, 1.65, 3.2);
  camera.lookAt(0.0, 0.78, 0.0);
  camera.updateProjectionMatrix();
  renderer.render(scene, camera);

  return {
    step1CompanionTimeline,
    step1VrmTimeline,
    step2Sleep,
    step2HandoverFrames,
    step3Bridge: {
      scene1: {
        mode: s1Bridge.actors[0].mode,
        maxErrMm: Number((s1Bridge.actors[0].maxContactErrorM * 1000).toFixed(2)),
        allNatural: s1Bridge.actors[0].anatomicalNaturalness.isNatural,
      },
      scene2: {
        mode: s2Bridge.actors[0].mode,
        maxErrMm: Number((s2Bridge.actors[0].maxContactErrorM * 1000).toFixed(2)),
        allNatural: s2Bridge.actors[0].anatomicalNaturalness.isNatural,
      },
      scene3: {
        mode: s3Bridge.actors[0].mode,
        maxErrMm: Number((s3Bridge.actors[0].maxContactErrorM * 1000).toFixed(2)),
        allNatural: s3Bridge.actors[0].anatomicalNaturalness.isNatural,
      },
    },
  };
});

await page.screenshot({ path: OUT_PNG });
await browser.close();

console.log(JSON.stringify(report, null, 2));
assert.equal(errs.length, 0, `Unexpected page errors: ${errs.join("; ")}`);

// Assertions for Step 1 (Navigation + Interaction)
for (const [label, timeline] of [
  ["Seed-san", report.step1CompanionTimeline],
  ["Twist", report.step1VrmTimeline],
]) {
  assert.equal(timeline[0].phase, "walking_from_street", `${label} frame 0 should be walking_from_street`);
  assert.ok(timeline[0].totalRouteM > 10, `${label} route length > 10m`);
  assert.equal(timeline[4].phase, "settling_at_surface", `${label} frame 98 should be settling_at_surface`);
  assert.equal(timeline[6].phase, "interacting", `${label} frame 200 should be interacting`);
  assert.equal(timeline[6].state, "hold_or_use", `${label} frame 200 should be hold_or_use`);
  assert.ok(timeline[6].errMm <= 20, `${label} frame 200 anchor error ${timeline[6].errMm}mm <= 20mm`);
  for (const row of timeline) {
    assert.equal(row.allNatural, true, `${label} frame ${row.frame} must have allNatural=true`);
  }
}

// Assertions for Step 2A (Sleep posture on bed)
for (const [label, s] of Object.entries(report.step2Sleep)) {
  assert.equal(s.appliedPosture, "sleep", `${label} posture should be sleep`);
  assert.ok(Math.abs(s.headY - s.hipsY) < 0.25, `${label} supine headY (${s.headY}) and hipsY (${s.hipsY}) should both lie near mattress height`);
  assert.ok(s.horizontalSpanM > 0.35, `${label} supine torso should extend horizontally along mattress (${s.horizontalSpanM}m)`);
  assert.equal(s.allNatural, true, `${label} sleep posture must be anatomically natural`);
}

// Assertions for Step 2B (Counter handover)
assert.equal(report.step2HandoverFrames[0].owner, "avatar_a", "Handover frame 40 owned by donor (avatar_a)");
assert.equal(report.step2HandoverFrames[2].owner, "avatar_a", "Handover frame 90 owned by donor before switch");
assert.equal(report.step2HandoverFrames[3].owner, "avatar_b", "Handover frame 100 owned by receiver (avatar_b) after switch");
for (const row of report.step2HandoverFrames) {
  assert.equal(row.feasible, true, `Handover frame ${row.frame} feasible`);
  assert.equal(row.allNatural, true, `Handover frame ${row.frame} allNatural`);
}

// Assertions for Step 3 (slop-newyork runtime bridge)
assert.equal(report.step3Bridge.scene1.mode, "case32_scene1_sarah");
assert.ok(report.step3Bridge.scene1.maxErrMm <= 25, `Scene 1 maxErrMm ${report.step3Bridge.scene1.maxErrMm} <= 25mm`);
assert.equal(report.step3Bridge.scene1.allNatural, true);

assert.equal(report.step3Bridge.scene2.mode, "case32_scene2_leo");
assert.ok(report.step3Bridge.scene2.maxErrMm <= 25, `Scene 2 maxErrMm ${report.step3Bridge.scene2.maxErrMm} <= 25mm`);
assert.equal(report.step3Bridge.scene2.allNatural, true);

assert.equal(report.step3Bridge.scene3.mode, "case32_scene3_emma");
assert.ok(report.step3Bridge.scene3.maxErrMm <= 25, `Scene 3 maxErrMm ${report.step3Bridge.scene3.maxErrMm} <= 25mm`);
assert.equal(report.step3Bridge.scene3.allNatural, true);

console.log(`[steps-1-2-3-test] PASS — screenshot saved to ${OUT_PNG}`);
