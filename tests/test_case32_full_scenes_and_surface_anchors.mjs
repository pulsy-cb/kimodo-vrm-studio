/**
 * End-to-End Verification of:
 * 1. Project 32 (Case 32) Scenes 2 (Léo PC Desk / Keyboard / Mouse / Articulated Headset Mic)
 *    & Scene 3 (Emma Cross-Legged / Two-Hand Controller / Headset) on BOTH Polyfork (`student-in-a-hoodie-7c8223.glb`,
 *    `teen-player-37865e.glb`) AND VRM (`VRM1_Constraint_Twist_Sample.vrm`).
 * 2. Automatic Character + Object Placement & Interaction on `slop-newyork` Set `surfaceAnchors`
 *    (`placeAndSolveOnStudioSurface`) across `coffee_table`, `desk` (with nearby `sit` chair), `dining_table`, and `bedside`.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { chromium } from "../frontend/node_modules/playwright/index.mjs";

const SLOP_DIR = `${process.env.HOME}/Musique/slop-newyork`;
const LEO_GLB = fs.existsSync(`${SLOP_DIR}/.local/npc-polyfork/student-in-a-hoodie-7c8223.glb`)
  ? `${SLOP_DIR}/.local/npc-polyfork/student-in-a-hoodie-7c8223.glb`
  : `${SLOP_DIR}/.local/polyfork/student-in-a-hoodie.glb`;
const EMMA_GLB = fs.existsSync(`${SLOP_DIR}/.local/npc-polyfork/teen-player-37865e.glb`)
  ? `${SLOP_DIR}/.local/npc-polyfork/teen-player-37865e.glb`
  : LEO_GLB;

if (!fs.existsSync(LEO_GLB)) {
  console.log(`[case32-full-test] SKIP: ${LEO_GLB} not found`);
  process.exit(0);
}

const leoB64 = fs.readFileSync(LEO_GLB).toString("base64");
const emmaB64 = fs.readFileSync(EMMA_GLB).toString("base64");

const browser = await chromium.launch({
  headless: true,
  args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-webgl", "--ignore-gpu-blocklist"],
});
const page = await (await browser.newContext({ viewport: { width: 1280, height: 720 } })).newPage();
const errs = [];
page.on("pageerror", (e) => errs.push(String(e)));

await page.goto(process.env.STUDIO_URL || "http://127.0.0.1:5192", { waitUntil: "networkidle" });
await page.waitForFunction(() => window.__KIMODO_STUDIO__?.ready, { timeout: 45000 });

const report = await page.evaluate(
  async ({ leoB64, emmaB64 }) => {
    window.__KIMODO_STUDIO__.setPlaying(false);
    const { THREE, scene, camera, renderer, slotA, slotB, GLTFLoader, interactionApi: api } =
      window.__KIMODO_STUDIO__._debug;

    if (slotB?.vrm?.scene) slotB.vrm.scene.visible = false;
    const vrm = slotA.vrm;
    vrm.scene.visible = true;

    const loader = new GLTFLoader();
    const parseGlb = async (b64) => {
      const gltf = await loader.parseAsync(
        Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)).buffer,
        "",
      );
      gltf.scene.traverse((o) => {
        if (/attach-(left|right)hand/.test(o.name)) o.visible = false;
      });
      return gltf.scene;
    };

    const leoRoot = await parseGlb(leoB64);
    const emmaRoot = await parseGlb(emmaB64);
    scene.add(leoRoot, emmaRoot);

    // =========================================================================
    // PART 1A: SCENE 2 — LÉO SEATED AT GAMING DESK (KEYBOARD + MOUSE + HEADSET MIC)
    // =========================================================================
    leoRoot.position.set(-0.68, 0, 0);
    leoRoot.rotation.set(0, 0, 0);
    leoRoot.updateMatrixWorld(true);

    const leoPropsPoly = {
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
      leoPropsPoly.keyboard,
      leoPropsPoly.mouse,
      leoPropsPoly.headset,
      leoPropsVrm.keyboard,
      leoPropsVrm.mouse,
      leoPropsVrm.headset,
    );

    const sessionLeoPoly = new api.InteractionSession(leoRoot, "char_leo", "Polyfork_Leo");
    const sessionVrm = new api.InteractionSession(vrm, "vrm_actor", "VRM");

    const scene2PolyMetrics = [];
    const scene2VrmMetrics = [];

    for (const f of [20, 55, 130, 230]) {
      sessionLeoPoly.resetPose();
      const rPoly = api.solveCase32LeoDeskFrame(sessionLeoPoly, leoPropsPoly, f);
      scene2PolyMetrics.push({
        frame: f,
        phase: rPoly.phase,
        boomAngleRad: rPoly.boomAngleRad,
        rightErrMm: Number((rPoly.rightHandToTargetErrorM * 1000).toFixed(2)),
        leftErrMm: Number((rPoly.leftHandToKeyboardErrorM * 1000).toFixed(2)),
        hipsY: Number(
          sessionLeoPoly.host.humanoid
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
          sessionVrm.host.humanoid
            .getNormalizedBoneNode("hips")
            .getWorldPosition(new THREE.Vector3())
            .y.toFixed(3),
        ),
      });
    }

    // =========================================================================
    // PART 1B: SCENE 3 — EMMA CROSS-LEGGED ON RUG (TWO-HAND CONTROLLER + HEADSET)
    // =========================================================================
    emmaRoot.position.set(0, 0, 0.25);
    emmaRoot.rotation.set(0, 0, 0);
    emmaRoot.updateMatrixWorld(true);

    const emmaPropsPoly = {
      controller: api.createSlopControllerProp(),
      headset: api.createSlopHeadsetProp(),
    };
    const emmaPropsVrm = {
      controller: api.createSlopControllerProp(),
      headset: api.createSlopHeadsetProp(),
    };
    scene.add(
      emmaPropsPoly.controller,
      emmaPropsPoly.headset,
      emmaPropsVrm.controller,
      emmaPropsVrm.headset,
    );

    const sessionEmmaPoly = new api.InteractionSession(emmaRoot, "char_emma", "Polyfork_Emma");

    const scene3PolyMetrics = [];
    const scene3VrmMetrics = [];

    for (const f of [20, 80, 130, 170]) {
      sessionEmmaPoly.resetPose();
      const rPoly = api.solveCase32EmmaGamingFrame(sessionEmmaPoly, emmaPropsPoly, f);
      scene3PolyMetrics.push({
        frame: f,
        feasible: rPoly.feasible,
        state: rPoly.state,
        leftErrMm: Number(((rPoly.primaryHand?.anchorPosErrorM ?? 0) * 1000).toFixed(2)),
        rightErrMm: Number(((rPoly.secondaryHand?.anchorPosErrorM ?? 0) * 1000).toFixed(2)),
        hipsY: Number(
          sessionEmmaPoly.host.humanoid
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
          sessionVrm.host.humanoid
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

    sessionLeoPoly.resetPose();
    api.solveCase32LeoDeskFrame(sessionLeoPoly, leoPropsPoly, 130);

    sessionEmmaPoly.resetPose();
    api.solveCase32EmmaGamingFrame(sessionEmmaPoly, emmaPropsPoly, 45);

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
      scene2PolyMetrics,
      scene2VrmMetrics,
      scene3PolyMetrics,
      scene3VrmMetrics,
    };
  },
  { leoB64, emmaB64 },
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
for (const m of [...report.scene2PolyMetrics, ...report.scene2VrmMetrics]) {
  assert.ok(m.rightErrMm < 25, `Scene 2 frame ${m.frame} right hand error ${m.rightErrMm}mm < 25mm`);
  assert.ok(m.leftErrMm < 25, `Scene 2 frame ${m.frame} left hand error ${m.leftErrMm}mm < 25mm`);
  assert.ok(m.hipsY < 0.72 && m.hipsY > 0.42, `Scene 2 seated hipsY=${m.hipsY}m`);
}
assert.equal(report.scene2PolyMetrics[0].phase, "mouse_and_keyboard");
assert.equal(report.scene2PolyMetrics[2].phase, "headset_mic_order");
assert.equal(report.scene2PolyMetrics[2].boomAngleRad, 0, "headset boom hinged down to 0 rad at frame 130");
assert.equal(report.scene2PolyMetrics[3].phase, "keyboard_relief");

// Assertions for Scene 3 (Emma Cross-Legged Controller)
for (const m of [...report.scene3PolyMetrics, ...report.scene3VrmMetrics]) {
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
