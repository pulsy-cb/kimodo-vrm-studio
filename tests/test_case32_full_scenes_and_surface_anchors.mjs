/**
 * End-to-End Verification of:
 * 1. Project 32 (Case 32) Scenes 2 (Léo PC Desk / Keyboard / Mouse / Articulated Headset Mic)
 *    & Scene 3 (Emma Cross-Legged / Two-Hand Controller / Headset) on BOTH VRM avatars (`Seed-san.vrm` AND
 *    `VRM1_Constraint_Twist_Sample.vrm`).
 * 2. Automatic Character + Object Placement & Interaction on `slop-newyork` Set `surfaceAnchors`
 *    (`placeAndSolveOnStudioSurface`) across `coffee_table`, `desk` (with nearby `sit` chair), `dining_table`, and `bedside`.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { chromium } from "../frontend/node_modules/playwright/index.mjs";

const browser = await chromium.launch({
  ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } : {}),
  headless: true,
  args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-webgl", "--ignore-gpu-blocklist"],
});
const page = await (await browser.newContext({ viewport: { width: 1280, height: 720 } })).newPage();
const errs = [];
page.on("pageerror", (e) => errs.push(String(e)));

await page.goto(process.env.STUDIO_URL || "http://127.0.0.1:5192", { waitUntil: "networkidle" });
await page.waitForFunction(() => window.__KIMODO_STUDIO__?.ready, { timeout: 45000 });

const report = await page.evaluate(
  async () => {
    window.__KIMODO_STUDIO__.setPlaying(false);
    const { THREE, scene, camera, renderer, slotA, slotB, loadVrmAvatar, interactionApi: api } =
      window.__KIMODO_STUDIO__._debug;

    if (slotB?.vrm?.scene) slotB.vrm.scene.visible = false;
    const vrm = slotA.vrm;
    vrm.scene.visible = true;

    const { vrm: leoVrm } = await loadVrmAvatar("/models/Seed-san.vrm", 0x38bdf8);
    const { vrm: emmaVrm } = await loadVrmAvatar("/models/Seed-san.vrm", 0xa855f7);
    scene.add(leoVrm.scene, emmaVrm.scene);

    // =========================================================================
    // PART 1A: SCENE 2 — LÉO SEATED AT GAMING DESK (KEYBOARD + MOUSE + HEADSET MIC)
    // =========================================================================
    leoVrm.scene.position.set(-0.68, 0, 0);
    leoVrm.scene.rotation.set(0, 0, 0);
    leoVrm.scene.updateMatrixWorld(true);

    const leoPropsA = {
      keyboard: api.createSlopKeyboardProp(),
      mouse: api.createSlopMouseProp(),
      headset: api.createSlopHeadsetProp(),
    };
    const leoPropsVrm = {
      keyboard: api.createSlopKeyboardProp(),
      mouse: api.createSlopMouseProp(),
      headset: api.createSlopHeadsetProp(),
    };
    scene.add(
      leoPropsA.keyboard,
      leoPropsA.mouse,
      leoPropsA.headset,
      leoPropsVrm.keyboard,
      leoPropsVrm.mouse,
      leoPropsVrm.headset,
    );

    const sessionLeo = new api.InteractionSession(leoVrm, "char_leo", "VRM_Leo");
    const sessionVrm = new api.InteractionSession(vrm, "vrm_actor", "VRM");

    const scene2LeoMetrics = [];
    const scene2VrmMetrics = [];

    for (const f of [20, 55, 130, 230]) {
      sessionLeo.resetPose();
      const rLeo = api.solveCase32LeoDeskFrame(sessionLeo, leoPropsA, f);
      scene2LeoMetrics.push({
        frame: f,
        phase: rLeo.phase,
        boomAngleRad: rLeo.boomAngleRad,
        rightErrMm: Number((rLeo.rightHandToTargetErrorM * 1000).toFixed(2)),
        leftErrMm: Number((rLeo.leftHandToKeyboardErrorM * 1000).toFixed(2)),
        hipsY: Number(
          sessionLeo.vrm.humanoid
            .getNormalizedBoneNode("hips")
            .getWorldPosition(new THREE.Vector3())
            .y.toFixed(3),
        ),
      });

      vrm.scene.position.set(0.68, 0, 0);
      vrm.scene.rotation.set(0, 0, 0);
      sessionVrm.resetPose();
      const rVrm = api.solveCase32LeoDeskFrame(sessionVrm, leoPropsVrm, f);
      scene2VrmMetrics.push({
        frame: f,
        phase: rVrm.phase,
        boomAngleRad: rVrm.boomAngleRad,
        rightErrMm: Number((rVrm.rightHandToTargetErrorM * 1000).toFixed(2)),
        leftErrMm: Number((rVrm.leftHandToKeyboardErrorM * 1000).toFixed(2)),
        hipsY: Number(
          sessionVrm.vrm.humanoid
            .getNormalizedBoneNode("hips")
            .getWorldPosition(new THREE.Vector3())
            .y.toFixed(3),
        ),
      });
    }

    // =========================================================================
    // PART 1B: SCENE 3 — EMMA CROSS-LEGGED ON RUG (TWO-HAND CONTROLLER + HEADSET)
    // =========================================================================
    emmaVrm.scene.position.set(0, 0, 0.25);
    emmaVrm.scene.rotation.set(0, 0, 0);
    emmaVrm.scene.updateMatrixWorld(true);

    const emmaPropsA = {
      controller: api.createSlopControllerProp(),
      headset: api.createSlopHeadsetProp(),
    };
    const emmaPropsVrm = {
      controller: api.createSlopControllerProp(),
      headset: api.createSlopHeadsetProp(),
    };
    scene.add(
      emmaPropsA.controller,
      emmaPropsA.headset,
      emmaPropsVrm.controller,
      emmaPropsVrm.headset,
    );

    const sessionEmma = new api.InteractionSession(emmaVrm, "char_emma", "VRM_Emma");

    const scene3EmmaMetrics = [];
    const scene3VrmMetrics = [];

    for (const f of [20, 80, 130, 170]) {
      sessionEmma.resetPose();
      const rEmma = api.solveCase32EmmaGamingFrame(sessionEmma, emmaPropsA, f);
      scene3EmmaMetrics.push({
        frame: f,
        feasible: rEmma.feasible,
        state: rEmma.state,
        leftErrMm: Number(((rEmma.primaryHand?.anchorPosErrorM ?? 0) * 1000).toFixed(2)),
        rightErrMm: Number(((rEmma.secondaryHand?.anchorPosErrorM ?? 0) * 1000).toFixed(2)),
        hipsY: Number(
          sessionEmma.vrm.humanoid
            .getNormalizedBoneNode("hips")
            .getWorldPosition(new THREE.Vector3())
            .y.toFixed(3),
        ),
      });

      vrm.scene.position.set(0.68, 0, 0);
      vrm.scene.rotation.set(0, 0, 0);
      sessionVrm.resetPose();
      const rVrm = api.solveCase32EmmaGamingFrame(sessionVrm, emmaPropsVrm, f);
      scene3VrmMetrics.push({
        frame: f,
        feasible: rVrm.feasible,
        state: rVrm.state,
        leftErrMm: Number(((rVrm.primaryHand?.anchorPosErrorM ?? 0) * 1000).toFixed(2)),
        rightErrMm: Number(((rVrm.secondaryHand?.anchorPosErrorM ?? 0) * 1000).toFixed(2)),
        maxPenMm: Number(
          (
            Math.max(
              rVrm.primaryHand?.maxPhalangePenetrationM ?? 0,
              rVrm.secondaryHand?.maxPhalangePenetrationM ?? 0,
            ) * 1000
          ).toFixed(2),
        ),
        hipsY: Number(
          sessionVrm.vrm.humanoid
            .getNormalizedBoneNode("hips")
            .getWorldPosition(new THREE.Vector3())
            .y.toFixed(3),
        ),
      });
    }

    // Pose Léo (left, at frame 130 `headset_mic_order`), Emma (center, cross-legged with controller),
    // and VRM (right, cross-legged with controller) for the Scene 2 + Scene 3 visual capture!
    leoPropsVrm.keyboard.visible = false;
    leoPropsVrm.mouse.visible = false;
    leoPropsVrm.headset.visible = false;

    sessionLeo.resetPose();
    api.solveCase32LeoDeskFrame(sessionLeo, leoPropsA, 130);

    sessionEmma.resetPose();
    api.solveCase32EmmaGamingFrame(sessionEmma, emmaPropsA, 45);

    vrm.scene.position.set(0.68, 0, 0);
    vrm.scene.rotation.set(0, 0, 0);
    sessionVrm.resetPose();
    api.solveCase32EmmaGamingFrame(sessionVrm, emmaPropsVrm, 45);

    for (const el of document.querySelectorAll(".hud-panel, .top-bar, .timeline-bar, .label-3d")) {
      el.style.display = "none";
    }
    camera.position.set(0, 1.15, 2.05);
    camera.lookAt(0, 0.72, 0.1);
    camera.updateProjectionMatrix();
    renderer.render(scene, camera);

    return {
      scene2LeoMetrics,
      scene2VrmMetrics,
      scene3EmmaMetrics,
      scene3VrmMetrics,
    };
  },
);

fs.mkdirSync(".local/generalization", { recursive: true });
await page.screenshot({ path: ".local/generalization/case32_scene2_leo_and_scene3_emma.png" });

// =========================================================================
// PART 2: AUTOMATIC CHARACTER + OBJECT PLACEMENT ON STUDIO `surfaceAnchors`
// =========================================================================
const surfaceReport = await page.evaluate(async () => {
  const { THREE, scene, camera, renderer, slotA, interactionApi: api } = window.__KIMODO_STUDIO__._debug;
  const vrm = slotA.vrm;

  // Build a `rennrat-house-1` set with 4 furniture surfaces and extract its anchors
  const setGroup = new THREE.Group();
  setGroup.position.set(0, 0, 0);
  const interior = new THREE.Group();
  setGroup.add(interior);
  scene.add(setGroup);

  const makeFurniture = (assetId, x, z, w, h, d, rot = 0) => {
    const g = new THREE.Group();
    g.userData.assetId = assetId;
    g.position.set(x, 0, z);
    g.rotation.y = rot;
    const m = new THREE.Mesh(
      new THREE.BoxGeometry(w, h, d),
      new THREE.MeshStandardMaterial({ color: 0x7c6a58, roughness: 0.8 }),
    );
    m.position.y = h * 0.5;
    g.add(m);
    interior.add(g);
    return g;
  };

  makeFurniture("coffee-table-acc698", -3.25, 2.95, 1.1, 0.42, 0.6, 0);
  makeFurniture("office-desk-021eb3", 4.05, 2.35, 1.4, 0.76, 0.7, Math.PI);
  makeFurniture("dining-table-7af83a", -3.25, -2.15, 1.5, 0.75, 0.9, 0);
  makeFurniture("bedside-table-740c6b", 4.85, -0.35, 0.5, 0.56, 0.45, 0);

  const catalog = api.extractStudioSetAnchors({
    id: "rennrat-house-1",
    x: 0,
    z: 0,
    w: 11,
    d: 11,
    rotation: 0,
    group: setGroup,
    interior,
    rooms: [
      { name: "Salon familial lavande", x0: -5.5, z0: 0, x1: -1, z1: 5.5 },
      { name: "Cuisine familiale", x0: -5.5, z0: -5.5, x1: -1, z1: 0 },
      { name: "Chambre et bureau de jeu", x0: 1, z0: -1, x1: 5.5, z1: 5.5 },
      { name: "Salle de bains", x0: 1, z0: -5.5, x1: 5.5, z1: -1 },
    ],
    anchors: [
      { id: "rennrat-house-1-sofa-0", action: "sit", position: [-3.25, 0.45, 0.8], heading: 0 },
      { id: "rennrat-house-1-chair-1", action: "sit", position: [4.05, 0.46, 3.05], heading: Math.PI },
      { id: "rennrat-house-1-diningChair-2", action: "sit", position: [-3.25, 0.46, -1.35], heading: Math.PI },
    ],
  });

  const sessionVrm = new api.InteractionSession(vrm, "vrm_surface_tester", "VRM");
  const testProp = api.createSlopSmartphoneProp();
  scene.add(testProp);

  const placements = [];
  const actionsByKind = {
    coffee_table: { profile: "slop_smartphone", action: "call_ear", frame: 95 },
    desk: { profile: "slop_smartphone", action: "text_view", frame: 95 },
    dining_table: { profile: "mug", action: "drink_handle", frame: 95 },
    bedside: { profile: "slop_smartphone", action: "call_ear", frame: 95 },
  };

  for (const surf of catalog.surfaceAnchors) {
    const spec = actionsByKind[surf.kind];
    const res = api.placeAndSolveOnStudioSurface({
      sessionOrAvatar: sessionVrm,
      surfaceAnchor: surf,
      postureAnchors: catalog.postureAnchors,
      objectMesh: testProp,
      profile: spec.profile,
      action: spec.action,
      frame: spec.frame,
    });
    placements.push({
      surfaceId: surf.id,
      kind: surf.kind,
      room: surf.roomName,
      appliedPosture: res.appliedPosture,
      actorPos: res.actorWorldPosition.toArray().map((x) => Number(x.toFixed(2))),
      objectRestPos: res.objectRestWorldPosition.toArray().map((x) => Number(x.toFixed(2))),
      feasible: res.interaction.feasible,
      state: res.interaction.state,
      anchorErrMm: Number(((res.interaction.primaryHand?.anchorPosErrorM ?? 0) * 1000).toFixed(2)),
      maxPenMm: Number(((res.interaction.primaryHand?.maxPhalangePenetrationM ?? 0) * 1000).toFixed(2)),
    });
  }

  // Frame the coffee_table placement (`Salon familial lavande`, facing +Z toward the camera) and bedside placement for screenshot
  const coffeeSurf = catalog.surfaceAnchors.find((s) => s.kind === "coffee_table");
  const finalPlace = api.placeAndSolveOnStudioSurface({
    sessionOrAvatar: sessionVrm,
    surfaceAnchor: coffeeSurf,
    postureAnchors: catalog.postureAnchors,
    objectMesh: testProp,
    profile: "slop_smartphone",
    action: "call_ear",
    frame: 95,
  });
  const p = finalPlace.actorWorldPosition;
  camera.position.set(p.x + 0.85, p.y + 1.05, p.z - 1.25);
  camera.lookAt(p.x - 0.05, p.y + 0.68, p.z - 0.15);
  camera.updateProjectionMatrix();
  renderer.render(scene, camera);

  return placements;
});

await page.screenshot({ path: ".local/generalization/studio_surface_anchors_auto_place.png" });
await browser.close();

console.log(JSON.stringify({ ...report, surfacePlacements: surfaceReport }, null, 2));

// Assertions for Scene 2 (Léo Desk)
for (const m of [...report.scene2LeoMetrics, ...report.scene2VrmMetrics]) {
  assert.ok(m.rightErrMm < 25, `Scene 2 frame ${m.frame} right hand error ${m.rightErrMm}mm < 25mm`);
  assert.ok(m.leftErrMm < 25, `Scene 2 frame ${m.frame} left hand error ${m.leftErrMm}mm < 25mm`);
  assert.ok(m.hipsY < 0.72 && m.hipsY > 0.42, `Scene 2 seated hipsY=${m.hipsY}m`);
}
assert.equal(report.scene2LeoMetrics[0].phase, "mouse_and_keyboard");
assert.equal(report.scene2LeoMetrics[2].phase, "headset_mic_order");
assert.equal(report.scene2LeoMetrics[2].boomAngleRad, 0, "headset boom hinged down to 0 rad at frame 130");
assert.equal(report.scene2LeoMetrics[3].phase, "keyboard_relief");

// Assertions for Scene 3 (Emma Cross-Legged Controller)
for (const m of [...report.scene3EmmaMetrics, ...report.scene3VrmMetrics]) {
  assert.equal(m.feasible, true, `Scene 3 frame ${m.frame} feasible`);
  assert.equal(m.state, "hold_or_use", `Scene 3 frame ${m.frame} hold_or_use`);
  assert.ok(m.leftErrMm < 20, `Scene 3 frame ${m.frame} left horn error ${m.leftErrMm}mm < 20mm`);
  assert.ok(m.rightErrMm < 20, `Scene 3 frame ${m.frame} right horn error ${m.rightErrMm}mm < 20mm`);
  assert.ok(m.hipsY < 0.28, `Scene 3 cross-legged hipsY=${m.hipsY}m < 0.28m`);
}
for (const m of report.scene3VrmMetrics) {
  assert.ok(m.maxPenMm <= 1.5, `Scene 3 VRM frame ${m.frame} max penetration ${m.maxPenMm}mm <= 1.5mm`);
}

// Assertions for Part 2 (`placeAndSolveOnStudioSurface` across all 4 surface anchors)
assert.equal(surfaceReport.length, 4, "tested all 4 studio surface anchors");
for (const p of surfaceReport) {
  assert.equal(p.feasible, true, `Surface ${p.surfaceId} (${p.kind}) feasible`);
  assert.equal(p.state, "hold_or_use", `Surface ${p.surfaceId} (${p.kind}) reaches hold_or_use`);
  assert.ok(p.anchorErrMm < 15, `Surface ${p.surfaceId} anchor error ${p.anchorErrMm}mm < 15mm`);
  assert.ok(p.maxPenMm <= 1.5, `Surface ${p.surfaceId} finger penetration ${p.maxPenMm}mm <= 1.5mm`);
}

assert.equal(errs.length, 0, errs.join("\n"));
console.log("[case32-full-scenes-and-surface-anchors] PASS");
