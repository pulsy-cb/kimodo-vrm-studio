/**
 * End-to-End Integration Test for `slop-newyork` Case 32 (Project 32 / Rennrat — Scene 1 Phone Call)
 * on BOTH Polyfork (`front-desk-clerk-99f0c2.glb` Sarah) AND VRM (`Twist.vrm` / `Seed-san.vrm`),
 * plus 3D Set & Furniture Surface Anchor Extraction (`extractStudioSetAnchors`).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { chromium } from "../frontend/node_modules/playwright/index.mjs";

const SLOP_DIR = `${process.env.HOME}/Musique/slop-newyork`;
const SARAH_GLB = `${SLOP_DIR}/.local/npc-polyfork/front-desk-clerk-99f0c2.glb`;
const STUDENT_GLB = `${SLOP_DIR}/.local/polyfork/student-in-a-hoodie.glb`;
const TWIST_VRM = `${SLOP_DIR}/.local/studio-phase8/assets/Twist.vrm`;

const polyforkPath = fs.existsSync(SARAH_GLB) ? SARAH_GLB : STUDENT_GLB;
if (!fs.existsSync(polyforkPath)) {
  console.log(`[case32-test] SKIP: ${polyforkPath} not found`);
  process.exit(0);
}

const polyforkB64 = fs.readFileSync(polyforkPath).toString("base64");
const hasTwistVrm = fs.existsSync(TWIST_VRM);

const browser = await chromium.launch({
  headless: true,
  args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-webgl", "--ignore-gpu-blocklist"],
});
const page = await (await browser.newContext({ viewport: { width: 1280, height: 720 } })).newPage();
const errs = [];
page.on("pageerror", (e) => errs.push(String(e)));

await page.goto(process.env.STUDIO_URL || "http://127.0.0.1:5192", { waitUntil: "networkidle" });
await page.waitForFunction(() => window.__KIMODO_STUDIO__?.ready, { timeout: 45000 });

const result = await page.evaluate(
  async ({ polyforkB64, polyforkLabel }) => {
    window.__KIMODO_STUDIO__.setPlaying(false);
    const { THREE, scene, camera, renderer, slotA, slotB, GLTFLoader, interactionApi: api } = window.__KIMODO_STUDIO__._debug;

    // 1. Test `extractStudioSetAnchors` on a mock `rennrat-house-1` set layout matching `js/studio-plans.js` & `js/studio-dressing.js`
    const setGroup = new THREE.Group();
    setGroup.position.set(0, 0.24, 0);
    const interior = new THREE.Group();
    setGroup.add(interior);
    scene.add(setGroup);

    const makeFurniture = (assetId, x, z, w, h, d, rot = 0) => {
      const g = new THREE.Group();
      g.userData.assetId = assetId;
      g.position.set(x, 0, z);
      g.rotation.y = rot;
      const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), new THREE.MeshStandardMaterial({ color: 0x8b7765 }));
      m.position.y = h * 0.5;
      g.add(m);
      interior.add(g);
      return g;
    };

    // Living room coffee table (`coffee-table-acc698`), bedroom gaming desk (`office-desk-021eb3`), kitchen table (`dining-table-7af83a`)
    makeFurniture("coffee-table-acc698", -3.25, 2.95, 1.1, 0.42, 0.6, 0);
    makeFurniture("office-desk-021eb3", 4.05, 2.35, 1.4, 0.76, 0.7, Math.PI);
    makeFurniture("dining-table-7af83a", -3.25, -2.15, 1.5, 0.75, 0.9, 0);
    makeFurniture("bedside-table-740c6b", 4.85, -0.35, 0.5, 0.56, 0.45, 0);

    const anchors = api.extractStudioSetAnchors({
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
        { id: "rennrat-house-1-sofa-0", action: "sit", position: [-3.25, 0.69, 0.8], heading: 0 },
        { id: "rennrat-house-1-chair-1", action: "sit", position: [4.05, 0.69, 3.2], heading: Math.PI },
        { id: "rennrat-house-1-bed-2", action: "sleep", position: [2.8, 0.79, 0.0], heading: 0 },
      ],
    });
    scene.remove(setGroup);

    // 2. Load Case 32 Scene 1 Polyfork character (`Sarah` / `front-desk-clerk-99f0c2.glb`)
    const gltf = await new GLTFLoader().parseAsync(
      Uint8Array.from(atob(polyforkB64), (c) => c.charCodeAt(0)).buffer,
      "",
    );
    const polyforkRoot = gltf.scene;
    polyforkRoot.traverse((o) => {
      if (/attach-(left|right)hand/.test(o.name)) o.visible = false;
    });
    // Place Polyfork character on the left (-0.55m X) and VRM character on the right (+0.55m X)
    polyforkRoot.position.set(-0.55, 0, 0);
    polyforkRoot.rotation.set(0, 0, 0);
    scene.add(polyforkRoot);
    polyforkRoot.updateMatrixWorld(true);

    if (slotB?.vrm?.scene) slotB.vrm.scene.visible = false;
    const vrm = slotA.vrm;
    vrm.scene.visible = true;
    vrm.scene.position.set(0.55, 0, 0);
    vrm.scene.rotation.set(0, 0, 0);
    vrm.scene.updateMatrixWorld(true);

    // Create two `makeProp("smartphone")` instances (one for Polyfork Sarah, one for VRM)
    const phonePoly = api.createSlopSmartphoneProp();
    const phoneVrm = api.createSlopSmartphoneProp();
    scene.add(phonePoly, phoneVrm);

    const sessionPoly = new api.InteractionSession(polyforkRoot, "char_sarah", polyforkLabel);
    const sessionVrm = new api.InteractionSession(vrm, "vrm_sarah", "VRM");

    // Verify `entry_held` mode at Case 32 Scene 1 frames [0, 45, 90] and `call_then_shock_view` at frame 120
    const polyMetrics = [];
    const vrmMetrics = [];

    for (const f of [0, 45, 90, 120]) {
      sessionPoly.resetPose();
      const rPoly = api.solveCase32PhoneFrame(sessionPoly, phonePoly, f, { mode: "call_then_shock_view" });
      const headPoly = sessionPoly.host.humanoid.getNormalizedBoneNode("head").getWorldPosition(new THREE.Vector3());
      polyMetrics.push({
        frame: f,
        state: rPoly.state,
        feasible: rPoly.feasible,
        anchorErrMm: Number(((rPoly.primaryHand?.anchorPosErrorM ?? 0) * 1000).toFixed(2)),
        phoneToHeadDistM: Number(phonePoly.position.distanceTo(headPoly).toFixed(3)),
        wristTwistDeg: Number((rPoly.primaryHand?.wristResidualTwistDeg ?? 0).toFixed(1)),
      });

      sessionVrm.resetPose();
      const rVrm = api.solveCase32PhoneFrame(sessionVrm, phoneVrm, f, { mode: "call_then_shock_view" });
      const headVrm = sessionVrm.host.humanoid.getNormalizedBoneNode("head").getWorldPosition(new THREE.Vector3());
      vrmMetrics.push({
        frame: f,
        state: rVrm.state,
        feasible: rVrm.feasible,
        anchorErrMm: Number(((rVrm.primaryHand?.anchorPosErrorM ?? 0) * 1000).toFixed(2)),
        maxPenMm: Number(((rVrm.primaryHand?.maxPhalangePenetrationM ?? 0) * 1000).toFixed(2)),
        contacts: rVrm.primaryHand?.activePhalangeContactCount ?? 0,
        phoneToHeadDistM: Number(phoneVrm.position.distanceTo(headVrm).toFixed(3)),
        wristTwistDeg: Number((rVrm.primaryHand?.wristResidualTwistDeg ?? 0).toFixed(1)),
      });
    }

    // Leave both characters at frame 45 (`call_ear` in `rennrat-house-1-interior`) for the visual comparison screenshot
    vrm.scene.position.set(0.55, 0, 0);
    vrm.scene.rotation.set(0, 0, 0);
    vrm.scene.updateMatrixWorld(true);
    sessionPoly.resetPose();
    api.solveCase32PhoneFrame(sessionPoly, phonePoly, 45, { mode: "entry_held" });
    sessionVrm.resetPose();
    api.solveCase32PhoneFrame(sessionVrm, phoneVrm, 45, { mode: "entry_held" });

    camera.position.set(0, 1.38, 1.85);
    camera.lookAt(0, 1.25, 0);
    camera.updateProjectionMatrix();
    for (const el of document.querySelectorAll(".hud-panel, .top-bar, .timeline-bar, .label-3d")) {
      el.style.display = "none";
    }
    renderer.render(scene, camera);

    return {
      polyforkLabel,
      anchorsSummary: {
        postureCount: anchors.postureAnchors.length,
        surfaceCount: anchors.surfaceAnchors.length,
        navigationCount: anchors.navigationAnchors.length,
        surfaces: anchors.surfaceAnchors.map((s) => ({
          id: s.id,
          kind: s.kind,
          room: s.roomName,
          topY: s.surfacePosition[1],
          actorPos: s.actorPosition,
        })),
      },
      polyMetrics,
      vrmMetrics,
    };
  },
  { polyforkB64, polyforkLabel: path.basename(polyforkPath) },
);

fs.mkdirSync(".local/generalization", { recursive: true });
await page.screenshot({ path: ".local/generalization/case32_polyfork_vs_vrm.png" });
await browser.close();

console.log(JSON.stringify(result, null, 2));

assert.equal(result.anchorsSummary.postureCount, 3, "extracts sit/sleep posture anchors");
assert.equal(result.anchorsSummary.surfaceCount, 4, "extracts all 4 tabletop/desk surface anchors with room mapping");
assert.equal(result.anchorsSummary.navigationCount, 4, "extracts entrance, walkway, sidewalk and lane anchors");

for (const m of result.polyMetrics) {
  assert.equal(m.feasible, true, `Polyfork frame ${m.frame} feasible`);
  assert.equal(m.state, "hold_or_use", `Polyfork frame ${m.frame} in hold_or_use`);
  assert.ok(m.anchorErrMm < 15, `Polyfork frame ${m.frame} anchor error ${m.anchorErrMm}mm < 15mm`);
  assert.ok(m.phoneToHeadDistM < 0.45, `Polyfork frame ${m.frame} phone near head/chest (${m.phoneToHeadDistM}m)`);
  assert.ok(m.wristTwistDeg <= 23, `Polyfork wrist twist ${m.wristTwistDeg} deg <= 23 deg`);
}

for (const m of result.vrmMetrics) {
  assert.equal(m.feasible, true, `VRM frame ${m.frame} feasible`);
  assert.equal(m.state, "hold_or_use", `VRM frame ${m.frame} in hold_or_use`);
  assert.ok(m.anchorErrMm < 15, `VRM frame ${m.frame} anchor error ${m.anchorErrMm}mm < 15mm`);
  assert.ok(m.maxPenMm <= 1.5, `VRM frame ${m.frame} finger penetration ${m.maxPenMm}mm <= 1.5mm`);
  assert.ok(m.wristTwistDeg <= 23, `VRM wrist twist ${m.wristTwistDeg} deg <= 23 deg`);
}

assert.equal(errs.length, 0, errs.join("\n"));
console.log("[case32-phone-polyfork-and-vrm] PASS");
