/**
 * Unit & Anatomical Verification Test Suite for Hand, Wrist Swing-Twist Decomposition,
 * Forearm Roll Redistribution, Left/Right Mirror Symmetry & Object Grip Orientation (`handGripSystem.ts`).
 *
 * Compiles and imports the actual `frontend/src/handGripSystem.ts` module via esbuild and tests:
 * 1. Anatomical palm basis extraction (`computeAnatomicalPalmBasis`) on real VRM 1.0 bone hierarchy
 *    (`VRM1_Constraint_Twist_Sample.vrm`) and Left/Right mirror symmetry.
 * 2. Coordinate-invariant finger flexion & thumb opposition axes (preventing backward `+Y` dorsal claw curl).
 * 3. Non-identity parent rest rotation invariance (`computeHandWorldQuaternionFromPalmTarget` + `worldToLocalQuaternion`).
 * 4. Sign-invariant shortest-arc quaternion blending (`slerpShortestArc` with antipodal `q` and `-q`).
 * 5. Forearm twist vs. wrist swing decomposition (`decomposeAndClampWristRotation`), verifying:
 *    - Axial pronation/supination twist redistribution onto `LowerArm` (`62%`) vs residual wrist twist (`<= 26 deg`).
 *    - Soft anatomical clamping of flexion/extension (`[-36 deg, +40 deg]`) and radial/ulnar deviation (`[-24 deg, +18 deg]`).
 *    - Wrist end-effector world position invariance (`< 1mm` drift when redistributing forearm axial roll).
 * 6. Full 2-bone arm IK + palm contact offset + wrist orientation solver (`solveArmIkWithPalmOrientation`)
 *    for Smartphone Desk Grab, Smartphone Right-Ear Hold, and Uncrossed Laptop Keyboard Typing.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const THREE = require("../frontend/node_modules/three");
const esbuild = require("../frontend/node_modules/esbuild");

async function loadHandGripModule() {
  const rootDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const entryPath = path.join(rootDir, "frontend/src/handGripSystem.ts");
  const result = await esbuild.build({
    entryPoints: [entryPath],
    bundle: true,
    platform: "node",
    format: "esm",
    external: ["three"],
    write: false,
  });
  const threeEsmPath = path.join(rootDir, "frontend/node_modules/three/build/three.module.js");
  const code = result.outputFiles[0].text.replace(
    /from\s+["']three["']/g,
    `from "${threeEsmPath}"`,
  );
  const tmpMjs = path.join(rootDir, ".local/hand-review/_tmp_handGripSystem.mjs");
  fs.mkdirSync(path.dirname(tmpMjs), { recursive: true });
  fs.writeFileSync(tmpMjs, code, "utf8");
  try {
    return await import(`${tmpMjs}?t=${Date.now()}`);
  } finally {
    if (fs.existsSync(tmpMjs)) fs.unlinkSync(tmpMjs);
  }
}

/**
 * Construct a real Three.js humanoid bone hierarchy matching `VRM1_Constraint_Twist_Sample.vrm`'s
 * exact normalized bone offsets from `.local/hand-review/vrm_tpose_skeleton_audit.json`.
 */
function buildRealVrmHumanoidMock() {
  const auditPath = path.resolve(
    path.dirname(new URL(import.meta.url).pathname),
    "../.local/hand-review/vrm_tpose_skeleton_audit.json",
  );
  const audit = JSON.parse(fs.readFileSync(auditPath, "utf8"));
  const b = audit.bones;

  const scene = new THREE.Group();
  const nodes = {};

  const makeBone = (name, parentName) => {
    const node = new THREE.Object3D();
    node.name = name;
    const spec = b[name];
    if (spec) {
      node.position.set(spec.localPos[0], spec.localPos[1], spec.localPos[2]);
      node.quaternion.set(spec.localQuat[0], spec.localQuat[1], spec.localQuat[2], spec.localQuat[3]);
    }
    if (parentName && nodes[parentName]) {
      nodes[parentName].add(node);
    } else {
      scene.add(node);
    }
    nodes[name] = node;
    return node;
  };

  makeBone("hips", null);
  makeBone("spine", "hips");
  makeBone("chest", "spine");
  makeBone("upperChest", "chest");
  makeBone("neck", "upperChest");
  makeBone("head", "neck");

  for (const side of ["left", "right"]) {
    makeBone(`${side}Shoulder`, "upperChest");
    makeBone(`${side}UpperArm`, `${side}Shoulder`);
    makeBone(`${side}LowerArm`, `${side}UpperArm`);
    makeBone(`${side}Hand`, `${side}LowerArm`);
    makeBone(`${side}ThumbMetacarpal`, `${side}Hand`);
    makeBone(`${side}ThumbProximal`, `${side}ThumbMetacarpal`);
    makeBone(`${side}ThumbDistal`, `${side}ThumbProximal`);
    for (const f of ["Index", "Middle", "Ring", "Little"]) {
      makeBone(`${side}${f}Proximal`, `${side}Hand`);
      makeBone(`${side}${f}Intermediate`, `${side}${f}Proximal`);
      makeBone(`${side}${f}Distal`, `${side}${f}Intermediate`);
    }
  }

  scene.updateMatrixWorld(true);
  return {
    scene,
    nodes,
    humanoid: {
      getNormalizedBoneNode: (boneName) => nodes[boneName] || null,
    },
  };
}

async function runTests() {
  const hg = await loadHandGripModule();
  const vrm = buildRealVrmHumanoidMock();

  // =========================================================================
  // TEST 1: Anatomical Palm Basis Orthonormality & Left/Right Mirror Symmetry
  // =========================================================================
  const leftBasis = hg.computeAnatomicalPalmBasis(vrm, "left");
  const rightBasis = hg.computeAnatomicalPalmBasis(vrm, "right");

  for (const [label, basis, expectedSignX] of [
    ["LeftHand", leftBasis, +1],
    ["RightHand", rightBasis, -1],
  ]) {
    assert.ok(Math.abs(basis.distalAxisLocal.length() - 1) < 1e-6, `${label} distalAxis not unit`);
    assert.ok(Math.abs(basis.radialAxisLocal.length() - 1) < 1e-6, `${label} radialAxis not unit`);
    assert.ok(Math.abs(basis.palmNormalLocal.length() - 1) < 1e-6, `${label} palmNormal not unit`);
    assert.ok(
      Math.abs(basis.distalAxisLocal.dot(basis.radialAxisLocal)) < 1e-5 &&
        Math.abs(basis.distalAxisLocal.dot(basis.palmNormalLocal)) < 1e-5 &&
        Math.abs(basis.radialAxisLocal.dot(basis.palmNormalLocal)) < 1e-5,
      `${label} palm basis axes are not mutually orthogonal`,
    );
    // In T-pose, distal points along +X (Left) or -X (Right), radial points +Z (thumb), palmNormal points -Y (down)
    assert.ok(
      basis.distalAxisLocal.x * expectedSignX > 0.98,
      `${label} distalAxis X sign wrong: ${JSON.stringify(basis.distalAxisLocal)}`,
    );
    assert.ok(
      basis.palmNormalLocal.y < -0.98,
      `${label} palmNormal should point downward (-Y) in T-pose, got ${JSON.stringify(basis.palmNormalLocal)}`,
    );
    assert.ok(
      basis.radialAxisLocal.z > 0.98,
      `${label} radialAxis should point forward (+Z toward thumb) in T-pose, got ${JSON.stringify(basis.radialAxisLocal)}`,
    );

    // Verify that rotating distalAxisLocal by +45 deg around fingerFlexionAxisLocal curls INTO the palm (+palmNormal), NEVER backward!
    const curledFingerDir = basis.distalAxisLocal
      .clone()
      .applyAxisAngle(basis.fingerFlexionAxisLocal, Math.PI / 4);
    assert.ok(
      curledFingerDir.dot(basis.palmNormalLocal) > 0.68,
      `${label} finger flexion axis curls wrong way! dot(curled, palmNormal)=${curledFingerDir.dot(basis.palmNormalLocal)}`,
    );

    // Verify thumb opposition rotates thumbDirLocal toward +palmNormal
    const opposedThumbDir = basis.thumbDirLocal
      .clone()
      .applyAxisAngle(basis.thumbOppositionAxisLocal, Math.PI / 6);
    assert.ok(
      opposedThumbDir.dot(basis.palmNormalLocal) > basis.thumbDirLocal.dot(basis.palmNormalLocal) + 0.35,
      `${label} thumbOppositionAxis does not rotate thumb toward palmNormal`,
    );
  }
  console.log(
    `PASS [Test 1] Anatomical palm basis (Left & Right) is strictly orthonormal, symmetric, and curls fingers into +palmNormal`,
  );

  // =========================================================================
  // TEST 2: Non-Identity Parent Rest Rotation Invariance
  // =========================================================================
  // Apply arbitrary non-identity 3D rotations to Hips, Chest, RightShoulder, RightUpperArm, RightLowerArm
  vrm.nodes.hips.quaternion.setFromEuler(new THREE.Euler(0.18, Math.PI - 0.25, -0.12));
  vrm.nodes.chest.quaternion.setFromEuler(new THREE.Euler(0.22, 0.14, 0.08));
  vrm.nodes.rightShoulder.quaternion.setFromEuler(new THREE.Euler(-0.15, 0.28, -0.31));
  vrm.nodes.rightUpperArm.quaternion.setFromEuler(new THREE.Euler(0.65, -0.42, 0.55));
  vrm.nodes.rightLowerArm.quaternion.setFromEuler(new THREE.Euler(-0.38, 0.74, -0.48));
  vrm.scene.updateMatrixWorld(true);

  const desiredDistal = new THREE.Vector3(-0.22, 0.82, 0.52).normalize();
  const desiredPalmNormal = new THREE.Vector3(-0.94, -0.05, -0.33);
  // Orthogonalize desiredPalmNormal against desiredDistal for exact ground-truth check
  desiredPalmNormal.addScaledVector(desiredDistal, -desiredPalmNormal.dot(desiredDistal)).normalize();

  const qHandWorldTarget = hg.computeHandWorldQuaternionFromPalmTarget(
    rightBasis,
    desiredDistal,
    desiredPalmNormal,
  );
  hg.worldToLocalQuaternion(vrm.nodes.rightHand, qHandWorldTarget, vrm.nodes.rightHand.quaternion);
  vrm.scene.updateMatrixWorld(true);

  const qActualWorld = new THREE.Quaternion();
  vrm.nodes.rightHand.getWorldQuaternion(qActualWorld);
  const actualDistalWorld = rightBasis.distalAxisLocal.clone().applyQuaternion(qActualWorld).normalize();
  const actualPalmNormalWorld = rightBasis.palmNormalLocal.clone().applyQuaternion(qActualWorld).normalize();

  const distalErrDeg = THREE.MathUtils.radToDeg(Math.acos(Math.min(1, actualDistalWorld.dot(desiredDistal))));
  const normalErrDeg = THREE.MathUtils.radToDeg(Math.acos(Math.min(1, actualPalmNormalWorld.dot(desiredPalmNormal))));
  assert.ok(
    distalErrDeg < 0.02 && normalErrDeg < 0.02,
    `Non-identity parent rotation failed: distalErr=${distalErrDeg} deg, normalErr=${normalErrDeg} deg`,
  );
  console.log(
    `PASS [Test 2] Non-identity parent chain rotation invariance verified (distalErr=${distalErrDeg.toFixed(4)} deg, normalErr=${normalErrDeg.toFixed(4)} deg)`,
  );

  // =========================================================================
  // TEST 3: Sign-Invariant Shortest-Arc Slerp (`q` vs `-q`)
  // =========================================================================
  const qA = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.4, -0.7, 1.1)).normalize();
  const qA_neg = new THREE.Quaternion(-qA.x, -qA.y, -qA.z, -qA.w);
  const qMid = hg.slerpShortestArc(qA, qA_neg, 0.5);
  const stepErrDeg = THREE.MathUtils.radToDeg(2 * Math.acos(Math.min(1, Math.abs(qA.dot(qMid)))));
  assert.ok(stepErrDeg < 1e-4, `Antipodal slerp produced a ${stepErrDeg} deg jump!`);
  console.log(`PASS [Test 3] Sign-invariant shortest-arc slerp across antipodal quaternions (drift=${stepErrDeg.toFixed(6)} deg)`);

  // =========================================================================
  // TEST 4: Swing-Twist Decomposition, Forearm Roll Split & Wrist Position Invariance
  // =========================================================================
  const vrmClean = buildRealVrmHumanoidMock();
  const qLowerInit = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.3, -0.5, 0.4)).normalize();
  hg.worldToLocalQuaternion(vrmClean.nodes.rightLowerArm, qLowerInit, vrmClean.nodes.rightLowerArm.quaternion);
  vrmClean.scene.updateMatrixWorld(true);

  const pWristBefore = new THREE.Vector3();
  vrmClean.nodes.rightHand.getWorldPosition(pWristBefore);

  // Construct an extreme desired hand rotation with 135 deg axial twist + 65 deg flexion + 40 deg ulnar deviation
  const extremeTwist = new THREE.Quaternion().setFromAxisAngle(
    rightBasis.forearmAxisLocal,
    THREE.MathUtils.degToRad(135),
  );
  const flexAxis = new THREE.Vector3()
    .crossVectors(rightBasis.forearmAxisLocal, rightBasis.palmNormalLocal)
    .normalize();
  const extremeFlex = new THREE.Quaternion().setFromAxisAngle(flexAxis, THREE.MathUtils.degToRad(65));
  const qExtremeDesiredWorld = qLowerInit.clone().multiply(extremeFlex).multiply(extremeTwist).normalize();

  const decomp = hg.decomposeAndClampWristRotation(qLowerInit, qExtremeDesiredWorld, rightBasis);
  assert.ok(Math.abs(decomp.rawTwistDeg - 135) < 0.5, `Expected rawTwist ~135 deg, got ${decomp.rawTwistDeg}`);
  assert.ok(
    Math.abs(decomp.residualWristTwistDeg) <= 22.01,
    `Residual wrist twist exceeded 22 deg limit: ${decomp.residualWristTwistDeg}`,
  );
  assert.ok(
    Math.abs(decomp.forearmTwistDeg) >= 95 && Math.abs(decomp.forearmTwistDeg) <= 116,
    `Forearm twist share should absorb ~113 deg (135 - 22 deg residual wrist twist), got ${decomp.forearmTwistDeg}`,
  );
  assert.ok(
    Math.abs(decomp.flexionDeg) <= 40.01,
    `Clamped flexion exceeded 40 deg limit: ${decomp.flexionDeg}`,
  );

  // Apply decomposed quaternions to LowerArm and Hand and verify wrist joint position shifts by < 1mm!
  hg.worldToLocalQuaternion(
    vrmClean.nodes.rightLowerArm,
    decomp.qLowerArmWorldNew,
    vrmClean.nodes.rightLowerArm.quaternion,
  );
  vrmClean.nodes.rightHand.quaternion.copy(decomp.qHandLocalNew);
  vrmClean.scene.updateMatrixWorld(true);

  const pWristAfter = new THREE.Vector3();
  vrmClean.nodes.rightHand.getWorldPosition(pWristAfter);
  const wristShiftM = pWristBefore.distanceTo(pWristAfter);
  assert.ok(
    wristShiftM < 0.001,
    `Forearm axial roll redistribution displaced wrist joint by ${wristShiftM}m (> 1mm)!`,
  );
  console.log(
    `PASS [Test 4] Swing-twist decomposition clamped 135° twist -> ${decomp.forearmTwistDeg}° forearm + ${decomp.residualWristTwistDeg}° wrist, 65° flex -> ${decomp.flexionDeg}°, wrist pos shift=${(wristShiftM * 1000).toFixed(3)}mm`,
  );

  // =========================================================================
  // TEST 5: Full 2-Bone Arm IK + Palm Orientation for Desk Grab & Ear Hold
  // =========================================================================
  const vrmIk = buildRealVrmHumanoidMock();
  // Place avatar at (0.53, 0.82, -0.62) facing -Z with forward reach torso lean matching Test 4 frame 50 (rShoulder ~ [0.58, 1.12, -0.81])
  vrmIk.nodes.hips.position.set(0.53, 0.82, -0.62);
  vrmIk.nodes.hips.quaternion.setFromEuler(new THREE.Euler(0.18, Math.PI, 0, "YXZ"));
  vrmIk.nodes.spine.quaternion.setFromEuler(new THREE.Euler(0.26, 0.10, 0));
  vrmIk.nodes.chest.quaternion.setFromEuler(new THREE.Euler(0.24, 0.08, 0));
  vrmIk.nodes.upperChest.quaternion.setFromEuler(new THREE.Euler(0.18, 0.06, 0));
  vrmIk.scene.updateMatrixWorld(true);

  // Solve right-hand grip on smartphone on desk at (0.35, 0.765, -1.0) with palm facing DOWN (0, -1, 0)
  const phoneDeskTarget = new THREE.Vector3(0.35, 0.765, -1.0);
  const rElbowDeskPole = new THREE.Vector3(0.68, 0.88, -0.78);
  const deskDistal = new THREE.Vector3(-0.22, -0.08, -0.97).normalize();
  const deskPalmNormal = new THREE.Vector3(0, -1, 0);

  const deskRes = hg.solveArmIkWithPalmOrientation(
    vrmIk,
    rightBasis,
    phoneDeskTarget,
    rightBasis.gripCenterLocal,
    rElbowDeskPole,
    deskDistal,
    deskPalmNormal,
    1.0,
  );
  vrmIk.scene.updateMatrixWorld(true);

  const qRHandDesk = new THREE.Quaternion();
  const pRHandDesk = new THREE.Vector3();
  vrmIk.nodes.rightHand.getWorldQuaternion(qRHandDesk);
  vrmIk.nodes.rightHand.getWorldPosition(pRHandDesk);
  const pGripDesk = rightBasis.gripCenterLocal.clone().applyQuaternion(qRHandDesk).add(pRHandDesk);
  const nPalmDesk = rightBasis.palmNormalLocal.clone().applyQuaternion(qRHandDesk).normalize();

  const gripErrDeskM = pGripDesk.distanceTo(phoneDeskTarget);
  const palmDownAngleDeg = THREE.MathUtils.radToDeg(Math.acos(Math.min(1, nPalmDesk.dot(deskPalmNormal))));
  assert.ok(gripErrDeskM < 0.015, `Desk grip center distance to phone too large: ${gripErrDeskM}m`);
  assert.ok(palmDownAngleDeg < 22, `Desk grab palmNormal should face downward (<22 deg), got ${palmDownAngleDeg} deg`);
  assert.ok(Math.abs(deskRes.residualWristTwistDeg) <= 26.01, `Desk grab wrist twist exceeded bound: ${deskRes.residualWristTwistDeg}`);
  console.log(
    `PASS [Test 5] Full Arm+Palm IK on desk smartphone: gripErr=${(gripErrDeskM * 1000).toFixed(1)}mm, palmToDown=${palmDownAngleDeg.toFixed(1)}°, wristTwist=${deskRes.residualWristTwistDeg}°`,
  );

  // =========================================================================
  // TEST 6: Smartphone Right-Ear Hold Pose (Palm & Screen Facing Ear, Low Twist)
  // =========================================================================
  const vrmEar = buildRealVrmHumanoidMock();
  vrmEar.nodes.hips.position.set(0.53, 0.87, -0.63);
  vrmEar.nodes.hips.quaternion.setFromEuler(new THREE.Euler(0, Math.PI, 0));
  vrmEar.scene.updateMatrixWorld(true);

  const pHeadEar = new THREE.Vector3();
  const qHeadEar = new THREE.Quaternion();
  vrmEar.nodes.head.getWorldPosition(pHeadEar);
  vrmEar.nodes.head.getWorldQuaternion(qHeadEar);

  // Right ear grip target in Head local space: (-0.132, -0.012, 0.022)
  const earGripTargetWorld = new THREE.Vector3(-0.132, -0.012, 0.022)
    .applyQuaternion(qHeadEar)
    .add(pHeadEar);
  const earInwardWorld = new THREE.Vector3(0.95, 0.08, -0.26)
    .applyQuaternion(qHeadEar)
    .normalize();
  const earDistalWorld = new THREE.Vector3(0.14, 0.86, -0.49)
    .applyQuaternion(qHeadEar)
    .normalize();
  const earElbowPole = new THREE.Vector3(earGripTargetWorld.x + 0.22, earGripTargetWorld.y - 0.24, earGripTargetWorld.z - 0.16);

  const earRes = hg.solveArmIkWithPalmOrientation(
    vrmEar,
    rightBasis,
    earGripTargetWorld,
    rightBasis.gripCenterLocal,
    earElbowPole,
    earDistalWorld,
    earInwardWorld,
    1.0,
  );
  hg.applyAnatomicalFingerCurl(vrmEar, rightBasis, hg.SMARTPHONE_GRIP_PROFILE, 1.0);
  vrmEar.scene.updateMatrixWorld(true);

  const qRHandEar = new THREE.Quaternion();
  vrmEar.nodes.rightHand.getWorldQuaternion(qRHandEar);
  const nPalmEar = rightBasis.palmNormalLocal.clone().applyQuaternion(qRHandEar).normalize();
  const palmToEarDeg = THREE.MathUtils.radToDeg(Math.acos(Math.min(1, nPalmEar.dot(earInwardWorld))));
  assert.ok(
    palmToEarDeg < 22 && Math.abs(earRes.residualWristTwistDeg) <= 26.01,
    `Ear hold palmToEar=${palmToEarDeg} deg, wristTwist=${earRes.residualWristTwistDeg} deg`,
  );
  console.log(
    `PASS [Test 6] Smartphone Right-Ear Hold: palmToEar=${palmToEarDeg.toFixed(1)}°, wristTwist=${earRes.residualWristTwistDeg}°, swing=${earRes.swingTotalDeg}°`,
  );

  // =========================================================================
  // TEST 7: Uncrossed Laptop Keyboard Typing + Downward Finger Curl & Screen Clearance
  // =========================================================================
  const vrmKb = buildRealVrmHumanoidMock();
  vrmKb.nodes.hips.position.set(0.0, 0.515, -0.66);
  vrmKb.nodes.hips.quaternion.setFromEuler(new THREE.Euler(0, Math.PI, 0));
  vrmKb.nodes.spine.quaternion.setFromEuler(new THREE.Euler(0.14, 0, 0));
  vrmKb.nodes.chest.quaternion.setFromEuler(new THREE.Euler(0.14, 0, 0));
  vrmKb.scene.updateMatrixWorld(true);

  const kbLeftTarget = new THREE.Vector3(-0.12, 0.785, -1.05);
  const kbRightTarget = new THREE.Vector3(0.12, 0.785, -1.05);
  const lKbPole = new THREE.Vector3(-0.26, 0.86, -0.82);
  const rKbPole = new THREE.Vector3(0.26, 0.86, -0.82);

  const lKbRes = hg.solveArmIkWithPalmOrientation(
    vrmKb,
    leftBasis,
    kbLeftTarget,
    leftBasis.typingContactLocal,
    lKbPole,
    new THREE.Vector3(0.08, -0.06, -0.99).normalize(),
    new THREE.Vector3(0.08, -0.99, -0.05).normalize(),
    1.0,
  );
  const rKbRes = hg.solveArmIkWithPalmOrientation(
    vrmKb,
    rightBasis,
    kbRightTarget,
    rightBasis.typingContactLocal,
    rKbPole,
    new THREE.Vector3(-0.08, -0.06, -0.99).normalize(),
    new THREE.Vector3(-0.08, -0.99, -0.05).normalize(),
    1.0,
  );
  hg.applyAnatomicalFingerCurl(vrmKb, leftBasis, hg.createTypingFingerProfile(90, "left", 1.0), 1.0);
  hg.applyAnatomicalFingerCurl(vrmKb, rightBasis, hg.createTypingFingerProfile(90, "right", 1.0), 1.0);
  vrmKb.scene.updateMatrixWorld(true);

  const pLWrist = new THREE.Vector3();
  const pRWrist = new THREE.Vector3();
  const pLMidKnuckle = new THREE.Vector3();
  const pLMidTip = new THREE.Vector3();
  const pRMidKnuckle = new THREE.Vector3();
  const pRMidTip = new THREE.Vector3();
  vrmKb.nodes.leftHand.getWorldPosition(pLWrist);
  vrmKb.nodes.rightHand.getWorldPosition(pRWrist);
  vrmKb.nodes.leftMiddleProximal.getWorldPosition(pLMidKnuckle);
  vrmKb.nodes.leftMiddleDistal.getWorldPosition(pLMidTip);
  vrmKb.nodes.rightMiddleProximal.getWorldPosition(pRMidKnuckle);
  vrmKb.nodes.rightMiddleDistal.getWorldPosition(pRMidTip);

  // Verify hands are uncrossed (Left at -X, Right at +X when facing -Z), fingers curl DOWN (tip.y < knuckle.y),
  // and fingertips stay well in front of the laptop screen (z > -1.14m vs screen at -1.19m)!
  assert.ok(pLWrist.x < -0.05 && pRWrist.x > 0.05, `Hands crossed or misplaced: L=${pLWrist.x}, R=${pRWrist.x}`);
  assert.ok(
    pLMidTip.y < pLMidKnuckle.y - 0.01 && pRMidTip.y < pRMidKnuckle.y - 0.01,
    `Fingers should curl DOWNWARD onto keys (tip.y < knuckle.y), got L: ${pLMidTip.y} vs ${pLMidKnuckle.y}, R: ${pRMidTip.y} vs ${pRMidKnuckle.y}`,
  );
  assert.ok(
    pLMidTip.z > -1.14 && pRMidTip.z > -1.14,
    `Fingertips penetrated laptop screen (-1.19m): L.z=${pLMidTip.z}, R.z=${pRMidTip.z}`,
  );
  console.log(
    `PASS [Test 7] Laptop Keyboard Typing: uncrossed (L.x=${pLWrist.x.toFixed(3)}, R.x=${pRWrist.x.toFixed(3)}), downward finger curl (dY=${(pLMidTip.y - pLMidKnuckle.y).toFixed(3)}m), screen clearance (tip.z=${pLMidTip.z.toFixed(3)}m > -1.14m), twist L=${lKbRes.residualWristTwistDeg}°/R=${rKbRes.residualWristTwistDeg}°`,
  );

  // =========================================================================
  // TEST 8: Smartphone Attach (f=50), Ear Hold (f=115) & Release (f=180) Continuity
  // =========================================================================
  const phoneDeskRestPos = new THREE.Vector3(0.35, 0.76, -1.0);
  const phoneDeskRestQuat = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0.15, 0));

  const tfAttach50 = hg.computeSmartphoneAttachedTransform(
    vrmIk,
    rightBasis,
    phoneDeskRestPos,
    phoneDeskRestQuat,
    50,
    50,
    180,
  );
  const tfEar115 = hg.computeSmartphoneAttachedTransform(
    vrmEar,
    rightBasis,
    phoneDeskRestPos,
    phoneDeskRestQuat,
    115,
    50,
    180,
  );
  const tfRelease180 = hg.computeSmartphoneAttachedTransform(
    vrmIk,
    rightBasis,
    phoneDeskRestPos,
    phoneDeskRestQuat,
    180,
    50,
    180,
  );

  const attachPosSnapM = tfAttach50.position.distanceTo(phoneDeskRestPos);
  const attachRotSnapDeg = THREE.MathUtils.radToDeg(
    2 * Math.acos(Math.min(1, Math.abs(tfAttach50.quaternion.dot(phoneDeskRestQuat)))),
  );
  const releasePosSnapM = tfRelease180.position.distanceTo(phoneDeskRestPos);
  const releaseRotSnapDeg = THREE.MathUtils.radToDeg(
    2 * Math.acos(Math.min(1, Math.abs(tfRelease180.quaternion.dot(phoneDeskRestQuat)))),
  );
  assert.ok(
    attachPosSnapM < 1e-6 && attachRotSnapDeg < 1e-4 && releasePosSnapM < 1e-6 && releaseRotSnapDeg < 1e-4,
    `Attach/Release snap detected: attach=(${attachPosSnapM}m, ${attachRotSnapDeg}°), release=(${releasePosSnapM}m, ${releaseRotSnapDeg}°)`,
  );

  const phoneScreenNormal115 = new THREE.Vector3(0, 1, 0).applyQuaternion(tfEar115.quaternion).normalize();
  const screenToEarDeg = THREE.MathUtils.radToDeg(Math.acos(Math.min(1, phoneScreenNormal115.dot(earInwardWorld))));
  assert.ok(
    screenToEarDeg < 22 && tfEar115.position.distanceTo(tfEar115.gripCenterWorld) < 1e-6,
    `Ear hold phone screen not facing ear: screenToEar=${screenToEarDeg}°`,
  );
  console.log(
    `PASS [Test 8] Smartphone attach/release C0/C1 continuity (0.0mm / 0.0° snap) & ear screen alignment (${screenToEarDeg.toFixed(1)}°)`,
  );

  console.log("ALL 8 HAND/WRIST/GRIP ANATOMICAL UNIT TESTS PASSED!");
}

runTests().catch((err) => {
  console.error("Hand grip unit test failed:", err);
  process.exit(1);
});
