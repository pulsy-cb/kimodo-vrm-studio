/**
 * Anatomical Posture & Limb Naturalness Controller (`anatomicalPostureGuard.ts`).
 *
 * Inspects and enforces biomechanical naturalness across all humanoid limbs and body segments
 * (both VRM 0.x/1.0 avatars and Mixamo/Polyfork 31-joint rigs wrapped via `VRMHumanoid`):
 *
 * 1. Exact Child-Preserving Swing-Twist Decomposition (`UpperArm`, `LowerArm`, `UpperLeg`, `LowerLeg`):
 *    For any bone with child offset `a = normalize(child.position)` and local rotation `q`:
 *      `qSwing = setFromUnitVectors(a, q * a)`
 *      `qTwist = inv(qSwing) * q`
 *    Clamping `qTwist` around `a` and reconstructing `qNew = qSwing * qTwistClamped` mathematically
 *    preserves `qNew * a === q * a` (0.000 mm child joint displacement) while eliminating corkscrew
 *    mesh twisting!
 * 2. Elbow Hinge & Pole Plane Guard:
 *    - Prevents elbow hyper-extension (< 3 deg) and impossible biceps self-folding (> 145 deg).
 *    - Prevents "chicken-wing" high elbows (`elbowUp > -0.04 m` when hand is below eye level)
 *      and elbow-into-torso penetration by rotating the `(UpperArm, LowerArm)` triangle around the
 *      `Shoulder -> Wrist` chord toward the natural downward-outward anatomical pole.
 * 3. Wrist Broken-Angle & Twist Guard (`Hand` vs `LowerArm`):
 *    Ensures the angle between the forearm vector (`Elbow -> Wrist`) and the hand's distal axis
 *    never exceeds the human wrist flexion/deviation cone (<= 60 deg), and clamps residual wrist twist.
 * 4. Knee & Leg Axial Twist Guard (`UpperLeg`, `LowerLeg`, `Foot`).
 */

import { VRM, VRMHumanBoneName } from "@pixiv/three-vrm";
import * as THREE from "three";
import { computeAnatomicalPalmBasis, worldToLocalQuaternion } from "./handGripSystem";

export interface JointNaturalnessDiagnostic {
  bone: string;
  rawTwistDeg: number;
  clampedTwistDeg: number;
  swingDeg: number;
  wasCorrected: boolean;
  reason?: string;
}

export interface AnatomicalNaturalnessReport {
  /** True when all limbs satisfy anatomical bounds (after automatic correction if enabled). */
  isNatural: boolean;
  /** Names of joints that were actively corrected by the guard on this frame. */
  correctedJoints: string[];
  /** Maximum residual axial twist on any arm segment (deg). */
  maxArmTwistDeg: number;
  /** Maximum wrist bend angle between forearm and hand distal axis (deg). */
  maxWristBendDeg: number;
  leftElbowFlexionDeg: number;
  rightElbowFlexionDeg: number;
  leftWristBendDeg: number;
  rightWristBendDeg: number;
  diagnostics: Record<string, JointNaturalnessDiagnostic>;
}

export interface AnatomicalGuardOptions {
  /** Maximum axial twist on UpperArm around its bone vector (default: 38 deg). */
  maxUpperArmTwistDeg?: number;
  /** Maximum axial twist on LowerArm around its bone vector (default: 32 deg). */
  maxLowerArmTwistDeg?: number;
  /** Maximum wrist bend between forearm and hand distal axis (default: 60 deg). */
  maxWristBendDeg?: number;
  /** Maximum elbow flexion angle (default: 145 deg). */
  maxElbowFlexionDeg?: number;
  /** Minimum elbow flexion angle to prevent hyper-extension lock (default: 3 deg). */
  minElbowFlexionDeg?: number;
  /** Maximum axial twist on UpperLeg / LowerLeg (default: 35 deg). */
  maxLegTwistDeg?: number;
}

const DEFAULT_GUARD_OPTIONS: Required<AnatomicalGuardOptions> = {
  maxUpperArmTwistDeg: 38,
  maxLowerArmTwistDeg: 32,
  maxWristBendDeg: 60,
  maxElbowFlexionDeg: 145,
  minElbowFlexionDeg: 3,
  maxLegTwistDeg: 35,
};

/**
 * Exact child-position-preserving Swing-Twist decomposition of `boneNode.quaternion` (`q`):
 *   `d = q * axis`
 *   `qSwing = setFromUnitVectors(axis, d)`
 *   `qTwist = inv(qSwing) * q`
 * Because `setFromAxisAngle(axis, clampedTwistRad)` leaves `axis` invariant,
 * `qSwing * qTwistClamped` maps `axis` to the EXACT same vector `d`, leaving `childNode`'s
 * world position 100% unchanged!
 */
function clampBoneLocalAxialTwist(
  boneNode: THREE.Object3D,
  childNode: THREE.Object3D,
  maxTwistRad: number,
  boneLabel: string,
): JointNaturalnessDiagnostic {
  const axis = childNode.position.clone();
  if (axis.lengthSq() < 1e-6) {
    axis.set(0, -1, 0);
  } else {
    axis.normalize();
  }

  const q = boneNode.quaternion.clone().normalize();
  const directedAxis = axis.clone().applyQuaternion(q).normalize();

  // Handle near-180deg opposite vector safely
  const qSwing = new THREE.Quaternion();
  if (axis.dot(directedAxis) < -0.9999) {
    const ortho = Math.abs(axis.x) < 0.9 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0);
    const rotAx = new THREE.Vector3().crossVectors(axis, ortho).normalize();
    qSwing.setFromAxisAngle(rotAx, Math.PI);
  } else {
    qSwing.setFromUnitVectors(axis, directedAxis);
  }

  const qTwist = qSwing.clone().invert().multiply(q).normalize();
  if (qTwist.w < 0) qTwist.set(-qTwist.x, -qTwist.y, -qTwist.z, -qTwist.w);

  const vPart = new THREE.Vector3(qTwist.x, qTwist.y, qTwist.z);
  const signedProj = vPart.dot(axis);
  const rawTwistRad = 2 * Math.atan2(signedProj, qTwist.w);
  const swingRad = 2 * Math.acos(Math.min(1, Math.max(-1, Math.abs(qSwing.w))));

  const clampedTwistRad = THREE.MathUtils.clamp(rawTwistRad, -maxTwistRad, maxTwistRad);
  const wasCorrected = Math.abs(rawTwistRad - clampedTwistRad) > THREE.MathUtils.degToRad(0.5);

  if (wasCorrected) {
    const qTwistClamped = new THREE.Quaternion().setFromAxisAngle(axis, clampedTwistRad);
    boneNode.quaternion.copy(qSwing).multiply(qTwistClamped).normalize();
    boneNode.updateMatrixWorld(true);
  }

  return {
    bone: boneLabel,
    rawTwistDeg: Number(THREE.MathUtils.radToDeg(rawTwistRad).toFixed(2)),
    clampedTwistDeg: Number(THREE.MathUtils.radToDeg(clampedTwistRad).toFixed(2)),
    swingDeg: Number(THREE.MathUtils.radToDeg(swingRad).toFixed(2)),
    wasCorrected,
    reason: wasCorrected
      ? `axial_twist_clamped(${THREE.MathUtils.radToDeg(rawTwistRad).toFixed(1)}->${THREE.MathUtils.radToDeg(clampedTwistRad).toFixed(1)}deg)`
      : undefined,
  };
}

function getAvatarBasisWorld(vrm: VRM): {
  right: THREE.Vector3;
  up: THREE.Vector3;
  forward: THREE.Vector3;
  hipsPos: THREE.Vector3;
} {
  const hips = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Hips);
  const lSh = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.LeftUpperArm);
  const rSh = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.RightUpperArm);
  const hipsPos = hips ? hips.getWorldPosition(new THREE.Vector3()) : vrm.scene.getWorldPosition(new THREE.Vector3());
  const up = new THREE.Vector3(0, 1, 0);

  if (lSh && rSh) {
    const pL = lSh.getWorldPosition(new THREE.Vector3());
    const pR = rSh.getWorldPosition(new THREE.Vector3());
    const right = pR.sub(pL);
    right.y = 0;
    if (right.lengthSq() > 1e-6) {
      right.normalize();
      // Right-handed basis: up x right = forward (Matches getAvatarFrameWorld in specializedSolvers.ts)
      const forward = new THREE.Vector3().crossVectors(up, right).normalize();
      return { right, up, forward, hipsPos };
    }
  }

  const qRoot = vrm.scene.getWorldQuaternion(new THREE.Quaternion());
  const forward = new THREE.Vector3(0, 0, 1).applyQuaternion(qRoot);
  forward.y = 0;
  if (forward.lengthSq() < 1e-6) forward.set(0, 0, 1);
  forward.normalize();
  const right = new THREE.Vector3().crossVectors(forward, up).normalize();
  return { right, up, forward, hipsPos };
}

/**
 * Inspect and enforce anatomical joint & limb naturalness on a VRM or Polyfork (`HumanoidHost`) avatar.
 */
export function enforceAnatomicalPostureNaturalness(
  vrm: VRM,
  options: AnatomicalGuardOptions = {},
): AnatomicalNaturalnessReport {
  const opts = { ...DEFAULT_GUARD_OPTIONS, ...options };
  const diagnostics: Record<string, JointNaturalnessDiagnostic> = {};
  const correctedJoints: string[] = [];

  vrm.scene.updateMatrixWorld(true);
  const avatarBasis = getAvatarBasisWorld(vrm);

  let maxArmTwistDeg = 0;
  let maxWristBendDeg = 0;
  let leftElbowFlexionDeg = 0;
  let rightElbowFlexionDeg = 0;
  let leftWristBendDeg = 0;
  let rightWristBendDeg = 0;

  // 1. Arm chain naturalness (Left & Right): Elbow pole plane + Hinge bounds + Axial twist + Wrist cone
  for (const side of ["left", "right"] as const) {
    const isRight = side === "right";
    const sideSign = isRight ? 1 : -1;
    const pfx = isRight ? "right" : "left";

    const uArm = vrm.humanoid.getNormalizedBoneNode(
      isRight ? VRMHumanBoneName.RightUpperArm : VRMHumanBoneName.LeftUpperArm,
    );
    const lArm = vrm.humanoid.getNormalizedBoneNode(
      isRight ? VRMHumanBoneName.RightLowerArm : VRMHumanBoneName.LeftLowerArm,
    );
    const hand = vrm.humanoid.getNormalizedBoneNode(
      isRight ? VRMHumanBoneName.RightHand : VRMHumanBoneName.LeftHand,
    );
    if (!uArm || !lArm || !hand) continue;

    // Save desired wrist world position and hand world orientation before any upper/lower arm adjustments
    const pWristGoal = hand.getWorldPosition(new THREE.Vector3());
    const qHandWorldBefore = hand.getWorldQuaternion(new THREE.Quaternion());

    // 1a. Elbow Plane & Torso Anti-Penetration Guard
    const pShoulder = uArm.getWorldPosition(new THREE.Vector3());
    const pElbow = lArm.getWorldPosition(new THREE.Vector3());

    const l1 = pShoulder.distanceTo(pElbow);
    const l2 = pElbow.distanceTo(pWristGoal);
    const chord = pWristGoal.clone().sub(pShoulder);
    const chordLen = chord.length();

    const elbowRelShoulder = pElbow.clone().sub(pShoulder);
    const elbowOutward = elbowRelShoulder.dot(avatarBasis.right) * sideSign;
    const elbowForward = elbowRelShoulder.dot(avatarBasis.forward);
    const elbowUp = elbowRelShoulder.y;

    // - High/chicken-wing elbow: elbow above `pShoulder.y - 0.03` when hand is below head (`pWristGoal.y < pShoulder.y + 0.14`)
    // - Inside-torso elbow: elbow crossing inward into the ribcage (`elbowOutward < -0.04`)
    const isChickenWing = elbowUp > -0.03 && pWristGoal.y < pShoulder.y + 0.14;
    const isInsideTorso = elbowOutward < -0.04 && elbowUp < 0.02 && Math.abs(elbowForward) < 0.16;

    const uDir0 = pElbow.clone().sub(pShoulder).normalize();
    const lDir0 = pWristGoal.clone().sub(pElbow).normalize();
    const rawFlexRad = Math.acos(THREE.MathUtils.clamp(uDir0.dot(lDir0), -1, 1));
    const minFlexRad = THREE.MathUtils.degToRad(opts.minElbowFlexionDeg);
    const maxFlexRad = THREE.MathUtils.degToRad(opts.maxElbowFlexionDeg);
    const isHyperFlexedOrExtended =
      rawFlexRad > maxFlexRad || (rawFlexRad < minFlexRad && chordLen < (l1 + l2) * 0.995);

    if ((isChickenWing || isInsideTorso || isHyperFlexedOrExtended) && chordLen > 1e-4) {
      const minDist = Math.sqrt(
        Math.max(1e-4, l1 * l1 + l2 * l2 - 2 * l1 * l2 * Math.cos(Math.PI - maxFlexRad)),
      );
      const maxDist = (l1 + l2) * 0.996;
      const safeDist = THREE.MathUtils.clamp(chordLen, minDist, maxDist);
      const chordDir = chord.clone().normalize();

      const naturalPoleWorld = pShoulder
        .clone()
        .addScaledVector(avatarBasis.right, sideSign * 0.18)
        .addScaledVector(avatarBasis.up, -0.28)
        .addScaledVector(avatarBasis.forward, 0.14);

      const targetPole =
        isChickenWing || isInsideTorso
          ? naturalPoleWorld
          : pElbow.clone().lerp(naturalPoleWorld, 0.65);
      const vPole = targetPole.sub(pShoulder);
      const bendDir = vPole.addScaledVector(chordDir, -vPole.dot(chordDir));
      if (bendDir.lengthSq() < 1e-6) {
        bendDir.copy(avatarBasis.right).multiplyScalar(sideSign);
      } else {
        bendDir.normalize();
      }

      const along = (l1 * l1 + safeDist * safeDist - l2 * l2) / (2 * safeDist);
      const height = Math.sqrt(Math.max(0, l1 * l1 - along * along));
      const desiredElbowWorld = pShoulder
        .clone()
        .addScaledVector(chordDir, along)
        .addScaledVector(bendDir, height);
      const desiredWristWorld = pShoulder.clone().addScaledVector(chordDir, safeDist);
      pWristGoal.copy(desiredWristWorld);

      const qUWorld = uArm.getWorldQuaternion(new THREE.Quaternion());
      const desUDir = desiredElbowWorld.clone().sub(pShoulder).normalize();
      const qUNew = new THREE.Quaternion().setFromUnitVectors(uDir0, desUDir).multiply(qUWorld).normalize();
      worldToLocalQuaternion(uArm, qUNew, uArm.quaternion);
      uArm.updateMatrixWorld(true);

      const pElbowNow = lArm.getWorldPosition(new THREE.Vector3());
      const pWristNow = hand.getWorldPosition(new THREE.Vector3());
      const curLDir = pWristNow.clone().sub(pElbowNow).normalize();
      const desLDir = pWristGoal.clone().sub(pElbowNow).normalize();
      const qLWorld = lArm.getWorldQuaternion(new THREE.Quaternion());
      const qLNew = new THREE.Quaternion().setFromUnitVectors(curLDir, desLDir).multiply(qLWorld).normalize();
      worldToLocalQuaternion(lArm, qLNew, lArm.quaternion);
      lArm.updateMatrixWorld(true);

      correctedJoints.push(`${pfx}ElbowPlane`);
    }

    // 1b. Clamp UpperArm axial twist while preserving `lArm`'s world quaternion!
    const qLowerArmWorldBeforeU = lArm.getWorldQuaternion(new THREE.Quaternion());
    const diagU = clampBoneLocalAxialTwist(
      uArm,
      lArm,
      THREE.MathUtils.degToRad(opts.maxUpperArmTwistDeg),
      `${pfx}UpperArm`,
    );
    diagnostics[`${pfx}UpperArm`] = diagU;
    if (diagU.wasCorrected) {
      correctedJoints.push(`${pfx}UpperArm`);
      worldToLocalQuaternion(lArm, qLowerArmWorldBeforeU, lArm.quaternion);
      lArm.updateMatrixWorld(true);
    }

    // 1c. Clamp LowerArm axial twist around `lArm -> hand` (leaves `hand` world position 100% invariant!)
    const diagL = clampBoneLocalAxialTwist(
      lArm,
      hand,
      THREE.MathUtils.degToRad(opts.maxLowerArmTwistDeg),
      `${pfx}LowerArm`,
    );
    diagnostics[`${pfx}LowerArm`] = diagL;
    if (diagL.wasCorrected) correctedJoints.push(`${pfx}LowerArm`);

    // Restore `qHandWorldBefore` after parent twist adjustments, then check wrist cone & twist relative to LowerArm
    worldToLocalQuaternion(hand, qHandWorldBefore, hand.quaternion);
    hand.updateMatrixWorld(true);

    maxArmTwistDeg = Math.max(
      maxArmTwistDeg,
      Math.abs(diagU.clampedTwistDeg),
      Math.abs(diagL.clampedTwistDeg),
    );

    // 1d. Wrist Cone & Twist Continuity Guard (Hand vs LowerArm)
    const palmBasis = computeAnatomicalPalmBasis(vrm, side);
    const pElbowFinal = lArm.getWorldPosition(new THREE.Vector3());
    const pWristFinal = hand.getWorldPosition(new THREE.Vector3());
    const forearmDirWorld = pWristFinal.clone().sub(pElbowFinal).normalize();

    const qHandWorld = hand.getWorldQuaternion(new THREE.Quaternion());
    const handDistalWorld = palmBasis.distalAxisLocal.clone().applyQuaternion(qHandWorld).normalize();
    const wristBendRad = Math.acos(THREE.MathUtils.clamp(forearmDirWorld.dot(handDistalWorld), -1, 1));
    const maxWristRad = THREE.MathUtils.degToRad(opts.maxWristBendDeg);
    let finalWristBendRad = wristBendRad;
    let wristCorrected = false;

    if (wristBendRad > maxWristRad) {
      const excessRad = wristBendRad - maxWristRad;
      const rotAxis = new THREE.Vector3().crossVectors(handDistalWorld, forearmDirWorld);
      if (rotAxis.lengthSq() > 1e-6) {
        rotAxis.normalize();
        const qPullBack = new THREE.Quaternion().setFromAxisAngle(rotAxis, excessRad);
        const qHandClampedWorld = qPullBack.multiply(qHandWorld).normalize();
        worldToLocalQuaternion(hand, qHandClampedWorld, hand.quaternion);
        hand.updateMatrixWorld(true);
        finalWristBendRad = maxWristRad;
        wristCorrected = true;
        correctedJoints.push(`${pfx}Hand`);
      }
    }

    const wristBendDeg = Number(THREE.MathUtils.radToDeg(finalWristBendRad).toFixed(2));
    maxWristBendDeg = Math.max(maxWristBendDeg, wristBendDeg);
    if (isRight) rightWristBendDeg = wristBendDeg;
    else leftWristBendDeg = wristBendDeg;

    diagnostics[`${pfx}Hand`] = {
      bone: `${pfx}Hand`,
      rawTwistDeg: 0,
      clampedTwistDeg: 0,
      swingDeg: wristBendDeg,
      wasCorrected: wristCorrected,
      reason: wristCorrected
        ? `wrist_cone_clamped(${THREE.MathUtils.radToDeg(wristBendRad).toFixed(1)}->${wristBendDeg}deg)`
        : undefined,
    };

    // Measure final elbow flexion angle
    const pShFinal = uArm.getWorldPosition(new THREE.Vector3());
    const uDirFinal = pElbowFinal.clone().sub(pShFinal).normalize();
    const flexDeg = Number(
      THREE.MathUtils.radToDeg(Math.acos(THREE.MathUtils.clamp(uDirFinal.dot(forearmDirWorld), -1, 1))).toFixed(2),
    );
    if (isRight) rightElbowFlexionDeg = flexDeg;
    else leftElbowFlexionDeg = flexDeg;
  }

  // 2. Leg chain axial twist guard (Left & Right) while keeping ankle position & foot orientation invariant
  for (const side of ["left", "right"] as const) {
    const isRight = side === "right";
    const pfx = isRight ? "right" : "left";
    const uLeg = vrm.humanoid.getNormalizedBoneNode(
      isRight ? VRMHumanBoneName.RightUpperLeg : VRMHumanBoneName.LeftUpperLeg,
    );
    const lLeg = vrm.humanoid.getNormalizedBoneNode(
      isRight ? VRMHumanBoneName.RightLowerLeg : VRMHumanBoneName.LeftLowerLeg,
    );
    const foot = vrm.humanoid.getNormalizedBoneNode(
      isRight ? VRMHumanBoneName.RightFoot : VRMHumanBoneName.LeftFoot,
    );
    if (!uLeg || !lLeg || !foot) continue;

    const qLowerLegWorldBeforeU = lLeg.getWorldQuaternion(new THREE.Quaternion());
    const qFootWorldBefore = foot.getWorldQuaternion(new THREE.Quaternion());

    const diagULeg = clampBoneLocalAxialTwist(
      uLeg,
      lLeg,
      THREE.MathUtils.degToRad(opts.maxLegTwistDeg),
      `${pfx}UpperLeg`,
    );
    diagnostics[`${pfx}UpperLeg`] = diagULeg;
    if (diagULeg.wasCorrected) {
      correctedJoints.push(`${pfx}UpperLeg`);
      worldToLocalQuaternion(lLeg, qLowerLegWorldBeforeU, lLeg.quaternion);
      lLeg.updateMatrixWorld(true);
    }

    const diagLLeg = clampBoneLocalAxialTwist(
      lLeg,
      foot,
      THREE.MathUtils.degToRad(opts.maxLegTwistDeg),
      `${pfx}LowerLeg`,
    );
    diagnostics[`${pfx}LowerLeg`] = diagLLeg;
    if (diagLLeg.wasCorrected) {
      correctedJoints.push(`${pfx}LowerLeg`);
      worldToLocalQuaternion(foot, qFootWorldBefore, foot.quaternion);
      foot.updateMatrixWorld(true);
    }
  }

  vrm.update(0);
  vrm.scene.updateMatrixWorld(true);

  const isNatural =
    maxArmTwistDeg <= Math.max(opts.maxUpperArmTwistDeg, opts.maxLowerArmTwistDeg) + 0.5 &&
    maxWristBendDeg <= opts.maxWristBendDeg + 0.5 &&
    leftElbowFlexionDeg <= opts.maxElbowFlexionDeg + 1.0 &&
    rightElbowFlexionDeg <= opts.maxElbowFlexionDeg + 1.0;

  return {
    isNatural,
    correctedJoints,
    maxArmTwistDeg: Number(maxArmTwistDeg.toFixed(2)),
    maxWristBendDeg: Number(maxWristBendDeg.toFixed(2)),
    leftElbowFlexionDeg,
    rightElbowFlexionDeg,
    leftWristBendDeg,
    rightWristBendDeg,
    diagnostics,
  };
}
