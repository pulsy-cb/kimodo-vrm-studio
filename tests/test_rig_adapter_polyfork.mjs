/**
 * Feasibility check: run the interaction API on a NON-VRM rig (studio's Polyfork character: Mixamo names, 31 joints,
 * rigid hands without fingers) through frontend/src/rigAdapter.ts. The GLB is a third-party licensed asset that is NOT
 * stored in this repo: set POLYFORK_GLB=/path/to/student-in-a-hoodie.glb (test is skipped otherwise).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { chromium } from "../frontend/node_modules/playwright/index.mjs";

const glbPath = process.env.POLYFORK_GLB || `${process.env.HOME}/Musique/slop-newyork/.local/polyfork/student-in-a-hoodie.glb`;
if (!fs.existsSync(glbPath)) { console.log(`[rig-adapter] SKIP: ${glbPath} not found`); process.exit(0); }
const b64 = fs.readFileSync(glbPath).toString("base64");
const browser = await chromium.launch({ headless: true, args: ["--use-gl=angle","--use-angle=swiftshader","--enable-webgl","--ignore-gpu-blocklist"] });
const page = await (await browser.newContext()).newPage();
const errs = []; page.on("pageerror", (e) => errs.push(String(e)));
await page.goto(process.env.STUDIO_URL || "http://127.0.0.1:5192", { waitUntil: "networkidle" });
await page.waitForFunction(() => window.__KIMODO_STUDIO__?.ready, { timeout: 45000 });

const r = await page.evaluate(async (b64) => {
  const { THREE, scene, GLTFLoader, rigAdapter, interactionApi: api } = window.__KIMODO_STUDIO__._debug;
  const gltf = await new GLTFLoader().parseAsync(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)).buffer, "");
  const root = gltf.scene; scene.add(root); root.updateMatrixWorld(true);
  // Pass raw Polyfork THREE.Object3D directly to InteractionSession (auto-wraps via wrapSkeletonAsHumanoidHost):
  const session = new api.InteractionSession(root);
  const host = session.host;
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(0.076, 0.012, 0.152), new THREE.MeshBasicMaterial()); scene.add(mesh);
  const hipsY = host.humanoid.getNormalizedBoneNode("hips").getWorldPosition(new THREE.Vector3()).y;
  const rest = new THREE.Vector3(0, hipsY - 0.08, 0.40);
  const out = { isWrapped: session.isWrappedSkeleton, states: [], maxRawVsNormMm: 0, lift: 0, holdErrMm: 99, palmCapsules: 0 };
  for (const f of [0, 45, 60, 90, 120, 195]) {
    session.resetPose();
    const res = session.solve({ object: { profile: "smartphone", mesh, restPosition: rest, restQuaternion: new THREE.Quaternion() }, action: "call_ear", frame: f });
    out.states.push(res.state);
    const n = host.humanoid.getNormalizedBoneNode("rightHand").getWorldPosition(new THREE.Vector3());
    const raw = root.getObjectByName("RightHand").getWorldPosition(new THREE.Vector3());
    out.maxRawVsNormMm = Math.max(out.maxRawVsNormMm, n.distanceTo(raw) * 1000);
    if (res.state === "hold_or_use") {
      out.holdErrMm = Math.min(out.holdErrMm, (res.primaryHand?.anchorPosErrorM ?? 1) * 1000);
      out.lift = Math.max(out.lift, mesh.position.y - rest.y);
      out.palmCapsules = Math.max(out.palmCapsules, res.primaryHand?.phalangeContacts?.length ?? 0);
    }
  }
  return out;
}, b64);
await browser.close();
console.log(JSON.stringify(r));
assert.equal(r.isWrapped, true, "auto-detected and wrapped raw Polyfork Object3D");
assert.ok(r.states.includes("hold_or_use"), "reaches hold");
assert.ok(r.holdErrMm < 10, `anchor error ${r.holdErrMm} mm`);
assert.ok(r.lift > 0.3, `object lifted ${r.lift} m`);
assert.ok(r.maxRawVsNormMm < 0.01, "pose reaches the real skeleton bones");
assert.equal(r.palmCapsules, 1, "rigid hand emits 1 palm contact capsule");
assert.equal(errs.length, 0, errs.join("\n"));
console.log("[rig-adapter] PASS");
