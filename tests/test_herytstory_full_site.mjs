/**
 * End-to-End Verification of the `herytstory` Studio Site (`Herytstory · East Village Gardens`, Project 41,
 * Manhattan world coordinates `X: [1289, 1501], Z: [2623, 2767], laneZ = 2686, FLOOR = 0.24m`):
 *
 * Tests all 3 visitable/furnished buildings in `herytstory` on BOTH Polyfork GLBs and VRM avatars:
 * 1. `herytstory-house-1` (`[1305, 0.24, 2669]`, `11×11 m`, `rotation: 0`):
 *    - `Séjour ouvert et cuisine intégrée` (`openLiving`): `kitchen-island-47f4c8` (`counter`), `coffee-table-acc698` (`coffee_table`).
 *    - `Suite aux boiseries claires` (`bedroom`): Emma cross-legged controller gameplay (`solveCase32EmmaGamingFrame`).
 *    - `Bureau vitré` (`study`): `office-desk-021eb3` + `office-chair-7c9874` (`desk` + `sit`).
 * 2. `herytstory-house-2` (`[1327, 0.24, 2669]`, `12×12 m`, `rotation: 0`):
 *    - `Salon contemporain` (`living`): `low-media-unit-645e61` (`media_unit`).
 *    - `Cuisine avec îlot` (`kitchen`): `dining-table-7af83a` + pushed-back `dining-chair-530532` (`dx ± 0.55, dz ± 0.95`).
 *    - `Suite et dressing` (`bedroom`): `bedside-table-740c6b` (`bedside`).
 * 3. `shared-reception` (`Réception et café`, `[1474, 0.24, 2720]`, `22×20 m`, `rotation: Math.PI`):
 *    - `Réception` (`waiting`): `reception-desk-3d6913` (`counter`), `sideboard-dd343b` (`counter` rotated `-π/2` inside `π`-rotated building),
 *      plus two-avatar `solveHandover` (`sheet`) at `[1468, 0.24, 2716]`.
 *    - `Café` (`canteen`): `servery-counter-3afbb9` (`counter`), `folding-dining-table-7b68ce` (`dining_table` + `sit`).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { chromium } from "../frontend/node_modules/playwright/index.mjs";

const SLOP_DIR = `${process.env.HOME}/Musique/slop-newyork`;
const CLERK_GLB = fs.existsSync(`${SLOP_DIR}/.local/npc-polyfork/front-desk-clerk-99f0c2.glb`)
  ? `${SLOP_DIR}/.local/npc-polyfork/front-desk-clerk-99f0c2.glb`
  : `${SLOP_DIR}/.local/polyfork/front-desk-clerk.glb`;
const OWNER_GLB = fs.existsSync(`${SLOP_DIR}/.local/npc-polyfork/skate-shop-owner-137ca9.glb`)
  ? `${SLOP_DIR}/.local/npc-polyfork/skate-shop-owner-137ca9.glb`
  : CLERK_GLB;
const EMMA_GLB = fs.existsSync(`${SLOP_DIR}/.local/npc-polyfork/teen-player-37865e.glb`)
  ? `${SLOP_DIR}/.local/npc-polyfork/teen-player-37865e.glb`
  : CLERK_GLB;

if (!fs.existsSync(CLERK_GLB)) {
  console.log(`[herytstory-test] SKIP: ${CLERK_GLB} not found`);
  process.exit(0);
}

const clerkB64 = fs.readFileSync(CLERK_GLB).toString("base64");
const ownerB64 = fs.readFileSync(OWNER_GLB).toString("base64");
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
  async ({ clerkB64, ownerB64, emmaB64 }) => {
    window.__KIMODO_STUDIO__.setPlaying(false);
    const { THREE, scene, camera, renderer, slotA, slotB, GLTFLoader, interactionApi: api } =
      window.__KIMODO_STUDIO__._debug;

    const vrmA = slotA.vrm;
    const vrmB = slotB.vrm;
    vrmA.scene.visible = true;
    if (vrmB?.scene) vrmB.scene.visible = false;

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

    const clerkRoot = await parseGlb(clerkB64);
    const ownerRoot = await parseGlb(ownerB64);
    const emmaRoot = await parseGlb(emmaB64);
    scene.add(clerkRoot, ownerRoot, emmaRoot);

    const sessionClerk = new api.InteractionSession(clerkRoot, "poly_clerk", "Clerk");
    const sessionOwner = new api.InteractionSession(ownerRoot, "poly_owner", "Owner");
    const sessionEmma = new api.InteractionSession(emmaRoot, "poly_emma", "Emma");
    const sessionVrmA = new api.InteractionSession(vrmA, "vrm_a", "VRM_A");

    const FLOOR = 0.24;
    const localToWorld = (b, x, z) => {
      const c = Math.cos(b.rotation);
      const s = Math.sin(b.rotation);
      return { x: b.x + x * c + z * s, z: b.z - x * s + z * c };
    };

    // Helper to build a `slop-newyork` set at its exact world coordinates from `studio-layout.js` & `studio-plans.js`
    const buildMockSet = (def, rooms, furnitureList) => {
      const group = new THREE.Group();
      group.position.set(def.x, FLOOR, def.z);
      group.rotation.y = def.rotation;
      const interior = new THREE.Group();
      group.add(interior);
      scene.add(group);

      const anchors = [];
      for (const f of furnitureList) {
        const g = new THREE.Group();
        g.userData.assetId = f.assetId;
        g.position.set(f.x, 0, f.z);
        g.rotation.y = f.rot ?? 0;
        const m = new THREE.Mesh(
          new THREE.BoxGeometry(f.w, f.h, f.d),
          new THREE.MeshStandardMaterial({ color: f.color ?? 0x9b8b75, roughness: 0.78 }),
        );
        m.position.y = f.h * 0.5;
        g.add(m);
        interior.add(g);

        if (f.action) {
          const wp = localToWorld(def, f.x, f.z);
          anchors.push({
            id: `${def.id}-${f.key}-${anchors.length}`,
            action: f.action,
            position: [
              Number(wp.x.toFixed(3)),
              Number((FLOOR + (f.action === "sleep" ? 0.55 : 0.45)).toFixed(3)),
              Number(wp.z.toFixed(3)),
            ],
            heading: def.rotation + (f.rot ?? 0),
          });
        }
      }

      return {
        ...def,
        group,
        interior,
        rooms,
        anchors,
      };
    };

    // -------------------------------------------------------------------------
    // 1. `herytstory-house-1` (`[1305, 0.24, 2669]`, `w: 11, d: 11, rotation: 0`)
    // -------------------------------------------------------------------------
    const house1 = buildMockSet(
      { id: "herytstory-house-1", x: 1305, z: 2669, w: 11, d: 11, rotation: 0 },
      [
        { name: "Séjour ouvert et cuisine intégrée", x0: -5.5, z0: 0, x1: 5.5, z1: 5.5 },
        { name: "Suite aux boiseries claires", x0: -5.5, z0: -5.5, x1: -1, z1: 0 },
        { name: "Salle d’eau contemporaine", x0: 1, z0: -5.5, x1: 5.5, z1: -2.5 },
        { name: "Bureau vitré", x0: 1, z0: -2.5, x1: 5.5, z1: 0 },
      ],
      [
        // `openLiving`
        { key: "coffee", assetId: "coffee-table-acc698", x: -3.75, z: 2.95, w: 1.1, h: 0.42, d: 0.6, rot: 0 },
        { key: "island", assetId: "kitchen-island-47f4c8", x: 3.35, z: 3.25, w: 1.8, h: 0.90, d: 0.85, rot: 0 },
        { key: "stool0", assetId: "bar-stool-0de3c8", x: 2.85, z: 4.85, w: 0.42, h: 0.65, d: 0.42, rot: Math.PI, action: "sit" },
        // `bedroom` (`Suite aux boiseries claires`)
        { key: "bedside", assetId: "bedside-table-740c6b", x: -1.65, z: -4.85, w: 0.5, h: 0.56, d: 0.45, rot: 0 },
        // `study` (`Bureau vitré`)
        { key: "officeDesk", assetId: "office-desk-021eb3", x: 3.25, z: -1.85, w: 1.4, h: 0.76, d: 0.7, rot: 0 },
        { key: "chair", assetId: "office-chair-7c9874", x: 3.25, z: -1.0, w: 0.6, h: 0.9, d: 0.6, rot: Math.PI, action: "sit" },
      ],
    );
    const catHouse1 = api.extractStudioSetAnchors(house1);

    // -------------------------------------------------------------------------
    // 2. `herytstory-house-2` (`[1327, 0.24, 2669]`, `w: 12, d: 12, rotation: 0`)
    // -------------------------------------------------------------------------
    const house2 = buildMockSet(
      { id: "herytstory-house-2", x: 1327, z: 2669, w: 12, d: 12, rotation: 0 },
      [
        { name: "Salon contemporain", x0: -6, z0: -1, x1: -1, z1: 6 },
        { name: "Cuisine avec îlot", x0: 1, z0: -0.5, x1: 6, z1: 6 },
        { name: "Suite et dressing", x0: 1, z0: -6, x1: 6, z1: -0.5 },
        { name: "Salle de bains", x0: -6, z0: -6, x1: -1, z1: -1 },
      ],
      [
        // `living`
        { key: "media", assetId: "low-media-unit-645e61", x: -3.5, z: 5.35, w: 1.6, h: 0.46, d: 0.48, rot: Math.PI },
        // `kitchen` (`dining` with pushed-back chairs at `dx ± 0.55, dz ± 0.95`)
        { key: "table", assetId: "dining-table-7af83a", x: 3.5, z: 4.35, w: 1.5, h: 0.75, d: 0.9, rot: 0 },
        { key: "diningChair", assetId: "dining-chair-530532", x: 2.95, z: 5.30, w: 0.5, h: 0.85, d: 0.5, rot: Math.PI, action: "sit" },
        // `bedroom`
        { key: "bedside", assetId: "bedside-table-740c6b", x: 5.35, z: -5.35, w: 0.5, h: 0.56, d: 0.45, rot: 0 },
      ],
    );
    const catHouse2 = api.extractStudioSetAnchors(house2);

    // -------------------------------------------------------------------------
    // 3. `shared-reception` (`Réception et café`, `[1474, 0.24, 2720]`, `w: 22, d: 20, rotation: Math.PI`)
    // -------------------------------------------------------------------------
    const reception = buildMockSet(
      { id: "shared-reception", x: 1474, z: 2720, w: 22, d: 20, rotation: Math.PI },
      [
        { name: "Préparation", x0: -11, z0: -10, x1: -1.25, z1: -2 },
        { name: "Café", x0: -11, z0: -2, x1: -1.25, z1: 10 },
        { name: "Scène et cérémonie", x0: 1.25, z0: -10, x1: 11, z1: -2 },
        { name: "Réception", x0: 1.25, z0: -2, x1: 11, z1: 10 },
      ],
      [
        // `Café` (`canteen`)
        { key: "servery", assetId: "servery-counter-3afbb9", x: -6.125, z: -1.35, w: 2.4, h: 0.90, d: 0.75, rot: 0 },
        { key: "dining", assetId: "folding-dining-table-7b68ce", x: -8.5, z: 1.65, w: 1.6, h: 0.74, d: 0.85, rot: 0 },
        { key: "diningChair", assetId: "dining-chair-530532", x: -7.9, z: 2.60, w: 0.5, h: 0.85, d: 0.5, rot: Math.PI, action: "sit" },
        // `Réception` (`waiting`)
        { key: "reception", assetId: "reception-desk-3d6913", x: 6.125, z: -0.35, w: 2.2, h: 1.05, d: 0.80, rot: 0 },
        { key: "chair", assetId: "office-chair-7c9874", x: 6.125, z: -1.35, w: 0.6, h: 0.9, d: 0.6, rot: 0, action: "sit" },
        { key: "sideboard", assetId: "sideboard-dd343b", x: 10.35, z: 1.65, w: 1.5, h: 0.82, d: 0.50, rot: -Math.PI / 2 },
      ],
    );
    const catReception = api.extractStudioSetAnchors(reception);

    // Test every single surface anchor across `herytstory-house-1`, `herytstory-house-2`, and `shared-reception`
    // on BOTH Polyfork (`sessionOwner` / `sessionClerk`) AND VRM (`sessionVrmA`)!
    const testProp = api.createSlopSmartphoneProp();
    scene.add(testProp);

    const actionByKind = {
      coffee_table: { profile: "tv_remote", action: "point_remote" },
      counter: { profile: "mug", action: "drink_handle" },
      desk: { profile: "book", action: "read_held" },
      bedside: { profile: "slop_smartphone", action: "call_ear" },
      media_unit: { profile: "tv_remote", action: "point_remote" },
      dining_table: { profile: "water_bottle", action: "drink_vessel" },
    };

    const evaluateCatalog = (cat, polySession) => {
      const results = [];
      for (const surf of cat.surfaceAnchors) {
        const spec = actionByKind[surf.kind] || { profile: "slop_smartphone", action: "call_ear" };
        const resPoly = api.placeAndSolveOnStudioSurface({
          sessionOrAvatar: polySession,
          surfaceAnchor: surf,
          postureAnchors: cat.postureAnchors,
          objectMesh: testProp,
          profile: spec.profile,
          action: spec.action,
          frame: 95,
        });
        const resVrm = api.placeAndSolveOnStudioSurface({
          sessionOrAvatar: sessionVrmA,
          surfaceAnchor: surf,
          postureAnchors: cat.postureAnchors,
          objectMesh: testProp,
          profile: spec.profile,
          action: spec.action,
          frame: 95,
        });
        results.push({
          surfaceId: surf.id,
          assetId: surf.assetId,
          kind: surf.kind,
          room: surf.roomName,
          appliedPosture: resVrm.appliedPosture,
          actorPos: resVrm.actorWorldPosition.toArray().map((x) => Number(x.toFixed(2))),
          polyFeasible: resPoly.interaction.feasible,
          polyState: resPoly.interaction.state,
          polyErrMm: Number(((resPoly.interaction.primaryHand?.anchorPosErrorM ?? 0) * 1000).toFixed(2)),
          vrmFeasible: resVrm.interaction.feasible,
          vrmState: resVrm.interaction.state,
          vrmErrMm: Number(((resVrm.interaction.primaryHand?.anchorPosErrorM ?? 0) * 1000).toFixed(2)),
          vrmMaxPenMm: Number(((resVrm.interaction.primaryHand?.maxPhalangePenetrationM ?? 0) * 1000).toFixed(2)),
        });
      }
      return results;
    };

    const house1Results = evaluateCatalog(catHouse1, sessionOwner);
    const house2Results = evaluateCatalog(catHouse2, sessionOwner);
    const receptionResults = evaluateCatalog(catReception, sessionClerk);

    // Also test Emma (`solveCase32EmmaGamingFrame`) at her exact world position in `herytstory-house-1` (`Suite aux boiseries claires`)
    const emmaWorldPos = localToWorld(house1, -3.25, -2.75);
    emmaRoot.position.set(emmaWorldPos.x, FLOOR, emmaWorldPos.z);
    emmaRoot.rotation.set(0, Math.PI, 0);
    sessionEmma.resetPose();
    const emmaPad = api.createSlopControllerProp();
    const emmaHeadset = api.createSlopHeadsetProp();
    scene.add(emmaPad, emmaHeadset);
    const emmaRes = api.solveCase32EmmaGamingFrame(sessionEmma, { controller: emmaPad, headset: emmaHeadset }, 110);

    // Also test two-avatar `solveHandover` inside `shared-reception` (`[1468, 0.24, 2716]`)
    const sessionVrmB = new api.InteractionSession(vrmB, "vrm_b", "VRM_B");
    vrmB.scene.visible = true;
    vrmA.scene.position.set(1468.0, FLOOR, 2715.6);
    vrmA.scene.rotation.set(0, 0, 0);
    vrmB.scene.position.set(1468.0, FLOOR, 2716.45);
    vrmB.scene.rotation.set(0, Math.PI, 0);
    sessionVrmA.resetPose();
    sessionVrmB.resetPose();

    const sheetMesh = new THREE.Mesh(
      new THREE.BoxGeometry(0.21, 0.002, 0.297),
      new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.4 }),
    );
    scene.add(sheetMesh);
    const handoverOwners = [];
    for (const f of [40, 75, 90, 96, 105, 130]) {
      sessionVrmA.resetPose();
      sessionVrmB.resetPose();
      const hRes = api.solveHandover(sessionVrmA, sessionVrmB, {
        object: {
          profile: "sheet",
          mesh: sheetMesh,
          restPosition: new THREE.Vector3(1468.0, FLOOR + 0.95, 2716.0),
          restQuaternion: new THREE.Quaternion(),
        },
        frame: f,
      });
      handoverOwners.push({
        frame: f,
        owner: hRes.owner,
        donorErrMm: Number(((hRes.primaryHand?.anchorPosErrorM ?? 0) * 1000).toFixed(2)),
        receiverErrMm: Number(((hRes.secondaryHand?.anchorPosErrorM ?? 0) * 1000).toFixed(2)),
      });
    }

    // Compose a visual showcase in `shared-reception` (`Réception` desk at `[1467.88, 0.24, 2720.35]`) for screenshot:
    // - `clerkRoot` (Polyfork) standing at `reception-desk-3d6913` holding `mug` (`drink_handle`)
    // - `vrmA` & `vrmB` performing the `sheet` handover right next to the reception desk!
    vrmA.scene.position.set(1466.9, FLOOR, 2719.5);
    vrmA.scene.rotation.set(0, 0, 0);
    vrmB.scene.position.set(1466.9, FLOOR, 2720.35);
    vrmB.scene.rotation.set(0, Math.PI, 0);
    sessionVrmA.resetPose();
    sessionVrmB.resetPose();
    api.applyStudioPosture(sessionVrmA, "standing");
    api.applyStudioPosture(sessionVrmB, "standing");
    api.solveHandover(sessionVrmA, sessionVrmB, {
      object: {
        profile: "sheet",
        mesh: sheetMesh,
        restPosition: new THREE.Vector3(1466.9, FLOOR + 0.95, 2719.9),
        restQuaternion: new THREE.Quaternion(),
      },
      frame: 92, // double-contact handover frame!
    });

    const recDeskSurf = catReception.surfaceAnchors.find((s) => s.assetId === "reception-desk-3d6913");
    api.placeAndSolveOnStudioSurface({
      sessionOrAvatar: sessionClerk,
      surfaceAnchor: recDeskSurf,
      postureAnchors: catReception.postureAnchors,
      objectMesh: testProp,
      profile: "slop_smartphone",
      action: "call_ear",
      frame: 95,
    });

    camera.position.set(1465.6, FLOOR + 1.55, 2718.2);
    camera.lookAt(1467.4, FLOOR + 1.05, 2719.9);
    camera.updateProjectionMatrix();
    renderer.render(scene, camera);

    return {
      house1Navigation: catHouse1.navigationAnchors,
      receptionNavigation: catReception.navigationAnchors,
      house1Results,
      house2Results,
      receptionResults,
      emmaWorldTest: {
        pos: [Number(emmaWorldPos.x.toFixed(2)), FLOOR, Number(emmaWorldPos.z.toFixed(2))],
        feasible: emmaRes.feasible,
        state: emmaRes.state,
        leftErrMm: Number(((emmaRes.primaryHand?.anchorPosErrorM ?? 0) * 1000).toFixed(2)),
        rightErrMm: Number(((emmaRes.secondaryHand?.anchorPosErrorM ?? 0) * 1000).toFixed(2)),
      },
      handoverOwners,
    };
  },
  { clerkB64, ownerB64, emmaB64 },
);

fs.mkdirSync(".local/generalization", { recursive: true });
await page.screenshot({ path: ".local/generalization/herytstory_site_verification.png" });
await browser.close();

console.log(JSON.stringify(report, null, 2));

const allSurfaces = [
  ...report.house1Results,
  ...report.house2Results,
  ...report.receptionResults,
];
assert.equal(allSurfaces.length, 11, "tested all 11 surfaces across herytstory-house-1, herytstory-house-2, and shared-reception");

for (const s of allSurfaces) {
  assert.equal(s.polyFeasible, true, `${s.surfaceId} (${s.room}) Polyfork feasible`);
  assert.equal(s.vrmFeasible, true, `${s.surfaceId} (${s.room}) VRM feasible`);
  assert.equal(s.polyState, "hold_or_use", `${s.surfaceId} Polyfork hold_or_use`);
  assert.equal(s.vrmState, "hold_or_use", `${s.surfaceId} VRM hold_or_use`);
  assert.ok(s.polyErrMm < 15, `${s.surfaceId} Polyfork anchor error ${s.polyErrMm}mm < 15mm`);
  assert.ok(s.vrmErrMm < 15, `${s.surfaceId} VRM anchor error ${s.vrmErrMm}mm < 15mm`);
  assert.ok(s.vrmMaxPenMm <= 1.5, `${s.surfaceId} VRM finger penetration ${s.vrmMaxPenMm}mm <= 1.5mm`);
}

// Verify `reception-desk-3d6913` in `shared-reception` (`topY = 1.29m`) used `"standing"` posture automatically
const recDesk = report.receptionResults.find((r) => r.assetId === "reception-desk-3d6913");
assert.equal(recDesk.appliedPosture, "standing", "reception-desk-3d6913 (1.05m counter) uses standing posture");

// Verify Emma at `herytstory-house-1` world coordinates `[1301.75, 0.24, 2666.25]`
assert.equal(report.emmaWorldTest.feasible, true);
assert.equal(report.emmaWorldTest.state, "hold_or_use");
assert.ok(report.emmaWorldTest.leftErrMm < 5);
assert.ok(report.emmaWorldTest.rightErrMm < 5);

// Verify `solveHandover` at `shared-reception` world coordinates `[1468, 0.24, 2716]`
assert.deepEqual(
  report.handoverOwners.map((h) => h.owner),
  ["avatar_a", "avatar_a", "avatar_a", "avatar_b", "avatar_b", "avatar_b"],
  "clean single-authority handover switch at frame 96 in shared-reception",
);

assert.equal(errs.length, 0, errs.join("\n"));
console.log("[herytstory-full-site] PASS");
