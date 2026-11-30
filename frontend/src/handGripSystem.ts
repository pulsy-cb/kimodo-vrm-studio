/**
 * Anatomical Hand, Wrist Swing-Twist Decomposition, Forearm Roll Distribution & Object Grip System.
 *
 * Solves the root causes of unnatural VRM hand/wrist twisting during object interactions:
 * 1. Computes an intrinsic anatomical palm basis (`distalAxis`, `radialAxis`, `palmNormal`, `palmCenter`,
 *    `gripCenter`, `typingContact`) directly from the VRM's hand & child finger bones in rest pose,
 *    with safe VRM0/VRM1 fallbacks when finger bones are absent.
 * 2. Performs sign-invariant shortest-arc quaternion blending (`slerpShortestArc`) and decomposes
 *    the wrist rotation relative to the forearm (`qRel = inv(qLowerArmWorld) * qDesiredHandWorld`)
 *    into axial pronation/supination twist (`qTwist` along the forearm bone axis) and 2-DOF wrist
 *    swing (`qSwing`: flexion/extension + radial/ulnar deviation).
 * 3. Distributes a configurable share (`~62%`) of axial pronation/supination roll onto `LowerArm`
 *    while clamping residual wrist twist (`<= 28 deg`), flexion/extension (`<= 42 deg`), and
 *    radial/ulnar deviation (`<= 25 deg`) so the wrist mesh never twists like a wrung towel.
 * 4. Computes coordinate-invariant finger flexion axes (`normalize(distalAxis x palmNormal)`) and
 *    thumb CMC opposition + MCP/IP flexion axes from the actual bone directions, preventing the
 *    inverted dorsal claw curl (`+Y` hyper-extension) that occurred with hardcoded Euler signs.
 */

import { VRM, VRMHumanBoneName } from "@pixiv/three-vrm";
import * as THREE from "three";

export type HandSide = "left" | "right";

export interface AnatomicalPalmBasis {
  side: HandSide;
  /** Unit vector along forearm->hand bone in LowerArm local space ((-1,0,0) for Right, (+1,0,0) for Left) */
  forearmAxisLocal: THREE.Vector3;
  /** Unit vector from wrist joint toward middle finger MCP in Hand local space */
  distalAxisLocal: THREE.Vector3;
  /** Unit vector across knuckles from little MCP toward index/thumb side in Hand local space */
  radialAxisLocal: THREE.Vector3;
  /** Unit vector pointing OUT of the inner palm in Hand local space ((0,-1,0) in VRM T-pose) */
  palmNormalLocal: THREE.Vector3;
  /** Unit axis in finger local space around which a positive rotation curls fingers INTO the palm */
  fingerFlexionAxisLocal: THREE.Vector3;
  /** Unit direction of the thumb ray in Hand local space */
  thumbDirLocal: THREE.Vector3;
  /** Unit axis in thumb local space that opposes the thumb downward toward palmNormal */
  thumbOppositionAxisLocal: THREE.Vector3;
  /** Unit axis in thumb local space that flexes the thumb across the palm toward the fingers */
  thumbFlexionAxisLocal: THREE.Vector3;
  /** Offset from wrist joint to anatomical palm center in Hand local space (~3.8cm) */
  palmCenterLocal: THREE.Vector3;
  /** Offset from wrist joint to held-object center (smartphone grip cradle) in Hand local space (~4.2cm) */
  gripCenterLocal: THREE.Vector3;
  /** Offset from wrist joint to keyboard home-row contact point in Hand local space (~5.6cm) */
  typingContactLocal: THREE.Vector3;
}

export interface WristClampLimits {
  /** Maximum total forearm + wrist axial twist (pronation/supination) in radians (default 80 deg) */
  maxForearmTwistRad: number;
  /** Fraction of axial twist transferred onto LowerArm roll [0..1] (default 0.62) */
  forearmTwistShare: number;
  /** Maximum residual axial twist allowed inside the wrist joint itself in radians (default 26 deg) */
  maxWristTwistRad: number;
  /** Maximum palmar flexion angle in radians (default 40 deg) */
  maxFlexionRad: number;
  /** Maximum dorsal extension angle in radians (default 36 deg) */
  maxExtensionRad: number;
  /** Maximum radial deviation (toward thumb) in radians (default 18 deg) */
  maxRadialDevRad: number;
  /** Maximum ulnar deviation (toward little finger) in radians (default 24 deg) */
  maxUlnarDevRad: number;
}

export const DEFAULT_WRIST_LIMITS: WristClampLimits = {
  maxForearmTwistRad: THREE.MathUtils.degToRad(155),
  forearmTwistShare: 0.78,
  maxWristTwistRad: THREE.MathUtils.degToRad(22),
  maxFlexionRad: THREE.MathUtils.degToRad(40),
  maxExtensionRad: THREE.MathUtils.degToRad(36),
  maxRadialDevRad: THREE.MathUtils.degToRad(18),
  maxUlnarDevRad: THREE.MathUtils.degToRad(24),
};

export interface WristDecompositionResult {
  /** Updated LowerArm world quaternion incorporating forearm pronation/supination roll */
  qLowerArmWorldNew: THREE.Quaternion;
  /** Updated Hand world quaternion after swing-twist clamping */
  qHandWorldNew: THREE.Quaternion;
  /** Updated Hand local quaternion relative to LowerArm (with forearm twist removed) */
  qHandLocalNew: THREE.Quaternion;
  /** Raw axial twist before clamping/splitting (degrees) */
  rawTwistDeg: number;
  /** Forearm roll angle applied to LowerArm (degrees) */
  forearmTwistDeg: number;
  /** Residual axial twist remaining on Hand (degrees) */
  residualWristTwistDeg: number;
  /** Clamped palmar flexion (+) / dorsal extension (-) angle (degrees) */
  flexionDeg: number;
  /** Clamped radial (+) / ulnar (-) deviation angle (degrees) */
  radialDevDeg: number;
  /** Total clamped wrist swing angle (degrees) */
  swingTotalDeg: number;
}

/**
 * Ensure two quaternions lie in the same hemisphere before slerping so we never take the 360-deg long path.
 */
export function slerpShortestArc(
  qFrom: THREE.Quaternion,
  qTo: THREE.Quaternion,
  alpha: number,
  out = new THREE.Quaternion(),
): THREE.Quaternion {
  const t = Math.max(0, Math.min(1, alpha));
  const target = qTo.clone();
  if (qFrom.dot(target) < 0) {
    target.set(-target.x, -target.y, -target.z, -target.w);
  }
  return out.copy(qFrom).slerp(target, t).normalize();
}

/**
 * Compute the intrinsic anatomical palm basis for a VRM hand ("left" | "right").
 * Inspects actual child finger bone offsets in Hand local space when present, with safe VRM0/1 fallbacks.
 */
export function computeAnatomicalPalmBasis(vrm: VRM | null, side: HandSide): AnatomicalPalmBasis {
  const isRight = side === "right";
  const pfx = isRight ? "right" : "left";
  const signX = isRight ? -1 : 1;

  // Safe anatomical defaults for VRM normalized T-pose (where arms extend along +-X, palms face -Y, thumbs point +Z)
  const forearmAxisLocal = new THREE.Vector3(signX, 0, 0);
  const distalAxisLocal = new THREE.Vector3(signX, 0, 0);
  const radialAxisLocal = new THREE.Vector3(0, 0, 1);
  const palmNormalLocal = new THREE.Vector3(0, -1, 0);
  const thumbDirLocal = new THREE.Vector3(signX * 0.76, -0.06, 0.65).normalize();
  const middleLen = 0.0664;

  if (vrm?.humanoid) {
    const handNode = vrm.humanoid.getNormalizedBoneNode(`${pfx}Hand` as VRMHumanBoneName);
    const lArmNode = vrm.humanoid.getNormalizedBoneNode(`${pfx}LowerArm` as VRMHumanBoneName);
    const idxProx = vrm.humanoid.getNormalizedBoneNode(`${pfx}IndexProximal` as VRMHumanBoneName);
    const midProx = vrm.humanoid.getNormalizedBoneNode(`${pfx}MiddleProximal` as VRMHumanBoneName);
    const litProx = vrm.humanoid.getNormalizedBoneNode(`${pfx}LittleProximal` as VRMHumanBoneName);
    const thbMeta = vrm.humanoid.getNormalizedBoneNode(`${pfx}ThumbMetacarpal` as VRMHumanBoneName);
    const thbProx = vrm.humanoid.getNormalizedBoneNode(`${pfx}ThumbProximal` as VRMHumanBoneName);

    if (handNode && lArmNode && handNode.position.lengthSq() > 1e-5) {
      forearmAxisLocal.copy(handNode.position).normalize();
    }

    if (midProx && midProx.position.lengthSq() > 1e-5) {
      distalAxisLocal.copy(midProx.position).normalize();
    } else {
      // VRM avatar without optional finger bones:
      // The hand's distal axis MUST continue along the forearm bone axis `forearmAxisLocal`,
      // NEVER stay at (+-1, 0, 0) when the arm is in an A-pose or vertical rest pose!
      distalAxisLocal.copy(forearmAxisLocal);
    }

    if (idxProx && litProx) {
      const across = idxProx.position.clone().sub(litProx.position);
      if (across.lengthSq() > 1e-6) {
        // Gram-Schmidt orthogonalize against distalAxisLocal
        across.addScaledVector(distalAxisLocal, -across.dot(distalAxisLocal));
        if (across.lengthSq() > 1e-6) {
          radialAxisLocal.copy(across).normalize();
        }
      }
    } else {
      // Gram-Schmidt orthogonalize default radial/thumb direction (+Z) against distalAxisLocal
      radialAxisLocal.set(0, 0, 1).addScaledVector(distalAxisLocal, -distalAxisLocal.z);
      if (radialAxisLocal.lengthSq() < 1e-6) {
        radialAxisLocal.set(0, 1, 0).addScaledVector(distalAxisLocal, -distalAxisLocal.y);
      }
      radialAxisLocal.normalize();
    }

    // Compute palmNormalLocal using right-hand rule:
    // Left hand: distal (+X) x radial (+Z) = (0, -1, 0)
    // Right hand: radial (+Z) x distal (-X) = (0, -1, 0)
    if (isRight) {
      palmNormalLocal.crossVectors(radialAxisLocal, distalAxisLocal).normalize();
    } else {
      palmNormalLocal.crossVectors(distalAxisLocal, radialAxisLocal).normalize();
    }

    // Verify palmar direction using thumb metacarpal offset (thumb base is always on the palmar side of the dorsal knuckles)
    if (thbMeta && midProx) {
      const thumbRelKnuckle = thbMeta.position.clone().sub(midProx.position);
      if (thumbRelKnuckle.dot(palmNormalLocal) < -1e-4) {
        palmNormalLocal.negate();
      }
    }

    // Re-orthogonalize radialAxisLocal so (distal, radial, palmNormal) is strictly orthonormal
    if (isRight) {
      radialAxisLocal.crossVectors(distalAxisLocal, palmNormalLocal).normalize();
    } else {
      radialAxisLocal.crossVectors(palmNormalLocal, distalAxisLocal).normalize();
    }

    if (thbProx && thbProx.position.lengthSq() > 1e-6) {
      thumbDirLocal.copy(thbProx.position).normalize();
    }
  }

  // Coordinate-system invariant flexion axis: rotating distalAxisLocal by +theta around fingerFlexionAxisLocal
  // rotates distalAxisLocal toward +palmNormalLocal (because fingerFlexionAxisLocal x distalAxisLocal = +palmNormalLocal)!
  const fingerFlexionAxisLocal = new THREE.Vector3()
    .crossVectors(distalAxisLocal, palmNormalLocal)
    .normalize();

  // Thumb opposition axis: rotates thumbDirLocal toward +palmNormalLocal
  const thumbOppositionAxisLocal = new THREE.Vector3()
    .crossVectors(thumbDirLocal, palmNormalLocal)
    .normalize();

  // Thumb inward flexion axis: rotates thumbDirLocal across the palm (+0.50*palmNormal - 0.86*radialAxis)
  const inwardGripDir = palmNormalLocal
    .clone()
    .multiplyScalar(0.50)
    .addScaledVector(radialAxisLocal, -0.86)
    .normalize();
  const thumbFlexionAxisLocal = new THREE.Vector3()
    .crossVectors(thumbDirLocal, inwardGripDir)
    .normalize();

  const palmCenterLocal = distalAxisLocal
    .clone()
    .multiplyScalar(middleLen * 0.56)
    .addScaledVector(palmNormalLocal, 0.012);

  const gripCenterLocal = distalAxisLocal
    .clone()
    .multiplyScalar(middleLen * 0.68)
    .addScaledVector(palmNormalLocal, 0.033);

  const typingContactLocal = distalAxisLocal
    .clone()
    .multiplyScalar(middleLen * 0.85)
    .addScaledVector(palmNormalLocal, 0.016);

  return {
    side,
    forearmAxisLocal,
    distalAxisLocal,
    radialAxisLocal,
    palmNormalLocal,
    fingerFlexionAxisLocal,
    thumbDirLocal,
    thumbOppositionAxisLocal,
    thumbFlexionAxisLocal,
    palmCenterLocal,
    gripCenterLocal,
    typingContactLocal,
  };
}

/**
 * Compute the exact world quaternion `qHandWorld` that aligns the hand's local anatomical palm basis
 * `(distalAxisLocal, radialAxisLocal, palmNormalLocal)` with a desired world basis `(desiredDistalWorld, desiredPalmNormalWorld)`.
 */
export function computeHandWorldQuaternionFromPalmTarget(
  basis: AnatomicalPalmBasis,
  desiredDistalWorld: THREE.Vector3,
  desiredPalmNormalWorld: THREE.Vector3,
): THREE.Quaternion {
  const isRight = basis.side === "right";
  const dWorld = desiredDistalWorld.clone().normalize();

  // Orthogonalize desiredPalmNormalWorld against dWorld
  const nWorld = desiredPalmNormalWorld
    .clone()
    .addScaledVector(dWorld, -desiredPalmNormalWorld.dot(dWorld));
  if (nWorld.lengthSq() < 1e-6) {
    nWorld.set(0, -1, 0).addScaledVector(dWorld, -dWorld.y);
  }
  nWorld.normalize();

  // Construct right-handed third column so det(M) = +1:
  // For Left hand: d x r = n  =>  r = n x d, and d x r = +n
  // For Right hand: r x d = n =>  r = d x n, and d x r = -n
  const rWorld = isRight
    ? new THREE.Vector3().crossVectors(dWorld, nWorld).normalize()
    : new THREE.Vector3().crossVectors(nWorld, dWorld).normalize();

  const thirdWorld = isRight ? nWorld.clone().negate() : nWorld.clone();
  const thirdLocal = isRight ? basis.palmNormalLocal.clone().negate() : basis.palmNormalLocal.clone();

  const mWorld = new THREE.Matrix4().makeBasis(dWorld, rWorld, thirdWorld);
  const mLocal = new THREE.Matrix4().makeBasis(basis.distalAxisLocal, basis.radialAxisLocal, thirdLocal);
  const mRot = mWorld.multiply(mLocal.transpose());

  return new THREE.Quaternion().setFromRotationMatrix(mRot).normalize();
}

/**
 * Swing-Twist decomposition of wrist rotation `qRel = inv(qLowerArmWorld) * qDesiredHandWorld`
 * along the anatomical forearm bone axis (`basis.forearmAxisLocal`), transferring `forearmTwistShare`
 * of the axial pronation/supination twist onto `LowerArm` and clamping residual wrist twist & swing
 * to anatomical bounds.
 */
export function decomposeAndClampWristRotation(
  qLowerArmWorld: THREE.Quaternion,
  qDesiredHandWorld: THREE.Quaternion,
  basis: AnatomicalPalmBasis,
  limits: WristClampLimits = DEFAULT_WRIST_LIMITS,
): WristDecompositionResult {
  const qRel = qLowerArmWorld.clone().invert().multiply(qDesiredHandWorld).normalize();
  if (qRel.w < 0) {
    qRel.set(-qRel.x, -qRel.y, -qRel.z, -qRel.w);
  }

  const axis = basis.forearmAxisLocal;
  const vPart = new THREE.Vector3(qRel.x, qRel.y, qRel.z);
  const signedProj = vPart.dot(axis);
  const rawTwistRad = 2 * Math.atan2(signedProj, qRel.w);

  const qTwistRaw = new THREE.Quaternion().setFromAxisAngle(axis, rawTwistRad);
  const qSwingRaw = qRel.clone().multiply(qTwistRaw.clone().invert()).normalize();
  if (qSwingRaw.w < 0) {
    qSwingRaw.set(-qSwingRaw.x, -qSwingRaw.y, -qSwingRaw.z, -qSwingRaw.w);
  }

  // 1. Clamp total pronation/supination twist and split between LowerArm and Hand
  // Residual wrist twist is strictly bounded by maxWristTwistRad (<= 22 deg), while LowerArm
  // absorbs the remaining pronation/supination roll so the palm achieves the exact target normal!
  const clampedTotalTwistRad = THREE.MathUtils.clamp(
    rawTwistRad,
    -limits.maxForearmTwistRad,
    limits.maxForearmTwistRad,
  );
  const residualWristTwistRad = THREE.MathUtils.clamp(
    clampedTotalTwistRad * (1 - limits.forearmTwistShare),
    -limits.maxWristTwistRad,
    limits.maxWristTwistRad,
  );
  const forearmTwistRad = clampedTotalTwistRad - residualWristTwistRad;

  // 2. Decompose 2-DOF wrist swing into Flexion/Extension and Radial/Ulnar Deviation
  const swingAngleRaw = 2 * Math.acos(Math.min(1, Math.max(-1, qSwingRaw.w)));
  const swingSinHalf = Math.sqrt(Math.max(0, 1 - qSwingRaw.w * qSwingRaw.w));
  const swingVec = new THREE.Vector3();
  if (swingSinHalf > 1e-6 && swingAngleRaw > 1e-6) {
    swingVec
      .set(qSwingRaw.x / swingSinHalf, qSwingRaw.y / swingSinHalf, qSwingRaw.z / swingSinHalf)
      .multiplyScalar(swingAngleRaw);
  }

  // Orthogonal anatomical swing axes perpendicular to forearmAxisLocal:
  // Flexion (+) rotates distalAxis toward +palmNormal: axis = forearmAxis x palmNormal
  const flexAxis = new THREE.Vector3().crossVectors(axis, basis.palmNormalLocal).normalize();
  // Radial deviation (+) rotates distalAxis toward +radialAxis: axis = forearmAxis x radialAxis
  const devAxis = new THREE.Vector3().crossVectors(axis, basis.radialAxisLocal).normalize();

  const flexRad = THREE.MathUtils.clamp(
    swingVec.dot(flexAxis),
    -limits.maxExtensionRad,
    limits.maxFlexionRad,
  );
  const radialDevRad = THREE.MathUtils.clamp(
    swingVec.dot(devAxis),
    -limits.maxUlnarDevRad,
    limits.maxRadialDevRad,
  );

  const clampedSwingVec = flexAxis
    .clone()
    .multiplyScalar(flexRad)
    .addScaledVector(devAxis, radialDevRad);
  const clampedSwingAngle = clampedSwingVec.length();
  const qSwingClamped = new THREE.Quaternion();
  if (clampedSwingAngle > 1e-6) {
    qSwingClamped.setFromAxisAngle(
      clampedSwingVec.clone().divideScalar(clampedSwingAngle),
      clampedSwingAngle,
    );
  }

  // 3. Reconstruct LowerArm world quaternion (with forearm roll) and Hand local/world quaternions
  // Note: qLowerArmWorldNew * qHandLocalNew = qLowerArmWorld * qSwingClamped * R(axis, forearmTwistRad + residualWristTwistRad)
  const qForearmRoll = new THREE.Quaternion().setFromAxisAngle(axis, forearmTwistRad);
  const qForearmRollInv = new THREE.Quaternion().setFromAxisAngle(axis, -forearmTwistRad);
  const qTotalAppliedTwist = new THREE.Quaternion().setFromAxisAngle(
    axis,
    forearmTwistRad + residualWristTwistRad,
  );

  const qLowerArmWorldNew = qLowerArmWorld.clone().multiply(qForearmRoll).normalize();
  const qHandLocalNew = qForearmRollInv
    .clone()
    .multiply(qSwingClamped)
    .multiply(qTotalAppliedTwist)
    .normalize();
  const qHandWorldNew = qLowerArmWorldNew.clone().multiply(qHandLocalNew).normalize();

  return {
    qLowerArmWorldNew,
    qHandWorldNew,
    qHandLocalNew,
    rawTwistDeg: Number(THREE.MathUtils.radToDeg(rawTwistRad).toFixed(2)),
    forearmTwistDeg: Number(THREE.MathUtils.radToDeg(forearmTwistRad).toFixed(2)),
    residualWristTwistDeg: Number(THREE.MathUtils.radToDeg(residualWristTwistRad).toFixed(2)),
    flexionDeg: Number(THREE.MathUtils.radToDeg(flexRad).toFixed(2)),
    radialDevDeg: Number(THREE.MathUtils.radToDeg(radialDevRad).toFixed(2)),
    swingTotalDeg: Number(THREE.MathUtils.radToDeg(clampedSwingAngle).toFixed(2)),
  };
}

/**
 * Convert a desired world quaternion `qTargetWorld` into a node's local quaternion,
 * properly accounting for arbitrary non-identity parent world rotations!
 */
export function worldToLocalQuaternion(
  node: THREE.Object3D,
  qTargetWorld: THREE.Quaternion,
  out = new THREE.Quaternion(),
): THREE.Quaternion {
  const qParentWorld = new THREE.Quaternion();
  if (node.parent) {
    node.parent.getWorldQuaternion(qParentWorld);
  }
  return out.copy(qParentWorld).invert().multiply(qTargetWorld).normalize();
}

/**
 * Analytical 2-Bone Arm IK + Palm Contact Offset + Wrist Swing-Twist Decomposition + Forearm Roll Solver.
 *
 * Given a desired world position for a specific point on the hand (`contactOffsetLocal` in Hand space,
 * e.g., `gripCenterLocal`, `typingContactLocal`, or `palmCenterLocal`) and a desired palm orientation
 * (`desiredDistalWorld`, `desiredPalmNormalWorld`), this function:
 * 1. Computes the target world hand quaternion `qHandTargetWorld` from `(desiredDistalWorld, desiredPalmNormalWorld)`.
 * 2. Subtracts the rotated `contactOffsetLocal` from `contactTargetWorld` to obtain the exact wrist joint goal `pWristGoal`.
 * 3. Solves 2-bone hinge IK on `(UpperArm, LowerArm)` toward `pWristGoal` with `elbowPoleWorld`.
 * 4. Blends from the animation's wrist orientation toward `qHandTargetWorld` using `slerpShortestArc`.
 * 5. Runs `decomposeAndClampWristRotation` to transfer `62%` of axial pronation/supination twist onto `LowerArm`
 *    and clamp `Hand` flexion/extension, radial/ulnar deviation, and residual twist within anatomical limits.
 */
export function solveArmIkWithPalmOrientation(
  vrm: VRM,
  basis: AnatomicalPalmBasis,
  contactTargetWorld: THREE.Vector3,
  contactOffsetLocal: THREE.Vector3,
  elbowPoleWorld: THREE.Vector3,
  desiredDistalWorld: THREE.Vector3,
  desiredPalmNormalWorld: THREE.Vector3,
  ikWeight: number,
  limits: WristClampLimits = DEFAULT_WRIST_LIMITS,
): WristDecompositionResult | null {
  if (ikWeight <= 1e-4) return null;
  const w = Math.max(0, Math.min(1, ikWeight));

  const isRight = basis.side === "right";
  const shoulderName = isRight ? VRMHumanBoneName.RightShoulder : VRMHumanBoneName.LeftShoulder;
  const upperName = isRight ? VRMHumanBoneName.RightUpperArm : VRMHumanBoneName.LeftUpperArm;
  const lowerName = isRight ? VRMHumanBoneName.RightLowerArm : VRMHumanBoneName.LeftLowerArm;
  const handName = isRight ? VRMHumanBoneName.RightHand : VRMHumanBoneName.LeftHand;

  const shoulder = vrm.humanoid.getNormalizedBoneNode(shoulderName);
  const root = vrm.humanoid.getNormalizedBoneNode(upperName);
  const mid = vrm.humanoid.getNormalizedBoneNode(lowerName);
  const eff = vrm.humanoid.getNormalizedBoneNode(handName);
  if (!root || !mid || !eff) return null;

  vrm.scene.updateMatrixWorld(true);

  // Capture initial animation local & world rotations before 2-bone IK moves the arm
  const qRootAnimWorld = new THREE.Quaternion();
  const qMidAnimWorld = new THREE.Quaternion();
  const qHandAnimWorld = new THREE.Quaternion();
  root.getWorldQuaternion(qRootAnimWorld);
  mid.getWorldQuaternion(qMidAnimWorld);
  eff.getWorldQuaternion(qHandAnimWorld);

  // 1. Compute target world quaternion of the hand from desired palm orientation
  const qHandTargetWorld = computeHandWorldQuaternionFromPalmTarget(
    basis,
    desiredDistalWorld,
    desiredPalmNormalWorld,
  );

  // 2. Compute exact wrist joint goal by subtracting rotated contactOffsetLocal from contactTargetWorld
  const qHandBlendedForOffset = slerpShortestArc(qHandAnimWorld, qHandTargetWorld, w);
  const worldOffset = contactOffsetLocal.clone().applyQuaternion(qHandBlendedForOffset);
  const wristTargetWorld = contactTargetWorld.clone().sub(worldOffset);

  // 2b. Subtle anatomical clavicle (Shoulder) protraction when reaching near full arm extension
  if (shoulder) {
    const pShoulder = new THREE.Vector3();
    const pUpper = new THREE.Vector3();
    shoulder.getWorldPosition(pShoulder);
    root.getWorldPosition(pUpper);
    const curClavDir = pUpper.clone().sub(pShoulder).normalize();
    const toTargetDir = wristTargetWorld.clone().sub(pShoulder).normalize();
    const qClavDeltaWorld = new THREE.Quaternion().setFromUnitVectors(curClavDir, toTargetDir);
    const angle = 2 * Math.acos(Math.min(1, Math.abs(qClavDeltaWorld.w)));
    const maxClavRad = THREE.MathUtils.degToRad(14) * w;
    if (angle > 1e-4) {
      const scale = Math.min(0.35 * w, maxClavRad / angle);
      const qClavStep = slerpShortestArc(new THREE.Quaternion(), qClavDeltaWorld, scale);
      const qShoulderWorld = new THREE.Quaternion();
      shoulder.getWorldQuaternion(qShoulderWorld);
      worldToLocalQuaternion(shoulder, qClavStep.multiply(qShoulderWorld), shoulder.quaternion);
      shoulder.updateMatrixWorld(true);
    }
  }

  // 3. Solve 2-bone position IK for (UpperArm, LowerArm) -> wristTargetWorld
  const pRoot = new THREE.Vector3();
  const pMid = new THREE.Vector3();
  const pEff = new THREE.Vector3();
  root.getWorldPosition(pRoot);
  mid.getWorldPosition(pMid);
  eff.getWorldPosition(pEff);

  const l1 = pRoot.distanceTo(pMid);
  const l2 = pMid.distanceTo(pEff);
  const maxReach = (l1 + l2) * 0.994;
  // Prevent acute self-folding (> 142 deg elbow flexion) where the forearm crushes back into the upper arm/collarbone
  const minReach = Math.max(Math.abs(l1 - l2) + 0.03, (l1 + l2) * 0.34);

  const pGoal = pEff.clone().lerp(wristTargetWorld, w);
  const rootToGoal = pGoal.clone().sub(pRoot);
  const dist = THREE.MathUtils.clamp(rootToGoal.length(), minReach, maxReach);
  if (rootToGoal.lengthSq() > 1e-8) {
    rootToGoal.normalize().multiplyScalar(dist);
  }
  const pTarget = pRoot.clone().add(rootToGoal);

  const cosAlpha = THREE.MathUtils.clamp(
    (l1 * l1 + dist * dist - l2 * l2) / (2 * l1 * dist),
    -1.0,
    1.0,
  );
  const alpha = Math.acos(cosAlpha);

  // Blend the elbow pole smoothly from the current animation elbow position (pMid) to elbowPoleWorld
  // so small ikWeight values (e.g., w = 0.01 at reach start/end) NEVER cause a 90-deg elbow plane flip!
  const blendedPoleWorld = pMid.clone().lerp(elbowPoleWorld, w);
  const dirToTarget = pTarget.clone().sub(pRoot).normalize();
  const dirToPole = blendedPoleWorld.sub(pRoot);
  let planeNormal = new THREE.Vector3().crossVectors(dirToTarget, dirToPole);
  if (planeNormal.lengthSq() < 1e-6) {
    planeNormal.set(0, 0, 1);
  } else {
    planeNormal.normalize();
  }

  const desiredUpperDir = dirToTarget.clone().applyAxisAngle(planeNormal, alpha).normalize();
  const currentUpperDir = pMid.clone().sub(pRoot).normalize();
  const qUpperDeltaWorld = new THREE.Quaternion().setFromUnitVectors(currentUpperDir, desiredUpperDir);

  const qRootWorld = new THREE.Quaternion();
  root.getWorldQuaternion(qRootWorld);
  const qRootFullWorld = qUpperDeltaWorld.multiply(qRootWorld).normalize();
  const qRootBlendedWorld = slerpShortestArc(qRootAnimWorld, qRootFullWorld, w);
  worldToLocalQuaternion(root, qRootBlendedWorld, root.quaternion);
  root.updateMatrixWorld(true);

  mid.getWorldPosition(pMid);
  eff.getWorldPosition(pEff);
  const currentLowerDir = pEff.clone().sub(pMid).normalize();
  const desiredLowerDir = pTarget.clone().sub(pMid).normalize();
  const qLowerDeltaWorld = new THREE.Quaternion().setFromUnitVectors(currentLowerDir, desiredLowerDir);

  const qMidWorld = new THREE.Quaternion();
  mid.getWorldQuaternion(qMidWorld);
  const qMidFullWorld = qLowerDeltaWorld.multiply(qMidWorld).normalize();
  const qMidAfterIkWorld = slerpShortestArc(qMidAnimWorld, qMidFullWorld, w);
  worldToLocalQuaternion(mid, qMidAfterIkWorld, mid.quaternion);
  mid.updateMatrixWorld(true);

  // 4. Blend Hand world rotation from its animation world pose toward qHandTargetWorld
  const qHandBlendedWorld = slerpShortestArc(qHandAnimWorld, qHandTargetWorld, w);

  // 5. Decompose & clamp wrist rotation + transfer forearm pronation/supination roll onto LowerArm
  let decomp = decomposeAndClampWristRotation(qMidAfterIkWorld, qHandBlendedWorld, basis, limits);

  // 6. Second-pass lever-arm compensation: because clamping wrist swing changes the direction of
  // `contactOffsetLocal`, re-compute `wristTargetWorld` using the clamped hand orientation `decomp.qHandWorldNew`
  // so that `pWrist + R(qHandClamped)*contactOffsetLocal` lands on `contactTargetWorld` to within ~1mm!
  // Iterate: clamping the wrist swing changes the lever arm, so a single refinement can leave
  // 1-3 cm of residual error at far reaches; 4 passes converge it (fixed point, cheap 2-bone IK).
  for (let refineIt = 0; refineIt < 4 && contactOffsetLocal.lengthSq() > 1e-6 && w > 0.2; refineIt++) {
    const exactWorldOffset = contactOffsetLocal.clone().applyQuaternion(decomp.qHandWorldNew);
    const refinedWristTarget = contactTargetWorld.clone().sub(exactWorldOffset);
    const pGoal2 = pEff.clone().lerp(refinedWristTarget, w);
    const rootToGoal2 = pGoal2.clone().sub(pRoot);
    const dist2 = THREE.MathUtils.clamp(rootToGoal2.length(), minReach, maxReach);
    if (rootToGoal2.lengthSq() > 1e-8) {
      rootToGoal2.normalize().multiplyScalar(dist2);
    }
    const pTarget2 = pRoot.clone().add(rootToGoal2);
    const cosAlpha2 = THREE.MathUtils.clamp(
      (l1 * l1 + dist2 * dist2 - l2 * l2) / (2 * l1 * dist2),
      -1.0,
      1.0,
    );
    const alpha2 = Math.acos(cosAlpha2);
    const dirToTarget2 = pTarget2.clone().sub(pRoot).normalize();
    const desiredUpperDir2 = dirToTarget2.clone().applyAxisAngle(planeNormal, alpha2).normalize();
    const qUpperDelta2 = new THREE.Quaternion().setFromUnitVectors(currentUpperDir, desiredUpperDir2);
    const qRootFull2 = qUpperDelta2.multiply(qRootWorld).normalize();
    worldToLocalQuaternion(root, slerpShortestArc(qRootAnimWorld, qRootFull2, w), root.quaternion);
    root.updateMatrixWorld(true);

    mid.getWorldPosition(pMid);
    eff.getWorldPosition(pEff);
    const curLower2 = pEff.clone().sub(pMid).normalize();
    const desLower2 = pTarget2.clone().sub(pMid).normalize();
    const qLowerDelta2 = new THREE.Quaternion().setFromUnitVectors(curLower2, desLower2);
    const qMidWorld2 = new THREE.Quaternion();
    mid.getWorldQuaternion(qMidWorld2);
    const qMidAfter2 = slerpShortestArc(
      qMidAnimWorld,
      qLowerDelta2.multiply(qMidWorld2).normalize(),
      w,
    );
    decomp = decomposeAndClampWristRotation(qMidAfter2, qHandBlendedWorld, basis, limits);
  }

  worldToLocalQuaternion(mid, decomp.qLowerArmWorldNew, mid.quaternion);
  mid.updateMatrixWorld(true);

  eff.quaternion.copy(decomp.qHandLocalNew);
  eff.updateMatrixWorld(true);

  return decomp;
}

/**
 * Regularize a hand's wrist rotation relative to its forearm on any frame (including non-IK frames
 * or post-collision micro-adjustments), ensuring residual wrist twist never exceeds `maxWristTwistRad`
 * and wrist swing stays within anatomical flexion/extension/deviation bounds.
 */
export function regularizeHandWrist(
  vrm: VRM,
  basis: AnatomicalPalmBasis,
  limits: WristClampLimits = DEFAULT_WRIST_LIMITS,
): WristDecompositionResult | null {
  const isRight = basis.side === "right";
  const lowerName = isRight ? VRMHumanBoneName.RightLowerArm : VRMHumanBoneName.LeftLowerArm;
  const handName = isRight ? VRMHumanBoneName.RightHand : VRMHumanBoneName.LeftHand;
  const mid = vrm.humanoid.getNormalizedBoneNode(lowerName);
  const eff = vrm.humanoid.getNormalizedBoneNode(handName);
  if (!mid || !eff) return null;

  vrm.scene.updateMatrixWorld(true);
  const qMidWorld = new THREE.Quaternion();
  const qHandWorld = new THREE.Quaternion();
  mid.getWorldQuaternion(qMidWorld);
  eff.getWorldQuaternion(qHandWorld);

  const decomp = decomposeAndClampWristRotation(qMidWorld, qHandWorld, basis, limits);
  worldToLocalQuaternion(mid, decomp.qLowerArmWorldNew, mid.quaternion);
  mid.updateMatrixWorld(true);
  eff.quaternion.copy(decomp.qHandLocalNew);
  eff.updateMatrixWorld(true);
  return decomp;
}

const ARM_AND_FINGER_BONES: VRMHumanBoneName[] = [
  VRMHumanBoneName.LeftShoulder,
  VRMHumanBoneName.LeftUpperArm,
  VRMHumanBoneName.LeftLowerArm,
  VRMHumanBoneName.LeftHand,
  VRMHumanBoneName.RightShoulder,
  VRMHumanBoneName.RightUpperArm,
  VRMHumanBoneName.RightLowerArm,
  VRMHumanBoneName.RightHand,
  VRMHumanBoneName.LeftThumbMetacarpal,
  VRMHumanBoneName.LeftThumbProximal,
  VRMHumanBoneName.LeftThumbDistal,
  VRMHumanBoneName.LeftIndexProximal,
  VRMHumanBoneName.LeftIndexIntermediate,
  VRMHumanBoneName.LeftIndexDistal,
  VRMHumanBoneName.LeftMiddleProximal,
  VRMHumanBoneName.LeftMiddleIntermediate,
  VRMHumanBoneName.LeftMiddleDistal,
  VRMHumanBoneName.LeftRingProximal,
  VRMHumanBoneName.LeftRingIntermediate,
  VRMHumanBoneName.LeftRingDistal,
  VRMHumanBoneName.LeftLittleProximal,
  VRMHumanBoneName.LeftLittleIntermediate,
  VRMHumanBoneName.LeftLittleDistal,
  VRMHumanBoneName.RightThumbMetacarpal,
  VRMHumanBoneName.RightThumbProximal,
  VRMHumanBoneName.RightThumbDistal,
  VRMHumanBoneName.RightIndexProximal,
  VRMHumanBoneName.RightIndexIntermediate,
  VRMHumanBoneName.RightIndexDistal,
  VRMHumanBoneName.RightMiddleProximal,
  VRMHumanBoneName.RightMiddleIntermediate,
  VRMHumanBoneName.RightMiddleDistal,
  VRMHumanBoneName.RightRingProximal,
  VRMHumanBoneName.RightRingIntermediate,
  VRMHumanBoneName.RightRingDistal,
  VRMHumanBoneName.RightLittleProximal,
  VRMHumanBoneName.RightLittleIntermediate,
  VRMHumanBoneName.RightLittleDistal,
];

export type CleanArmPoseSnapshot = Map<VRMHumanBoneName, THREE.Quaternion>;

export function captureCleanArmPose(vrm: VRM): CleanArmPoseSnapshot {
  const snap: CleanArmPoseSnapshot = new Map();
  for (const bName of ARM_AND_FINGER_BONES) {
    const node = vrm.humanoid.getNormalizedBoneNode(bName);
    if (node) {
      snap.set(bName, node.quaternion.clone());
    }
  }
  return snap;
}

export function restoreCleanArmPose(vrm: VRM, snap: CleanArmPoseSnapshot): void {
  for (const [bName, quat] of snap.entries()) {
    const node = vrm.humanoid.getNormalizedBoneNode(bName);
    if (node) {
      node.quaternion.copy(quat);
    }
  }
  vrm.scene.updateMatrixWorld(true);
}

export interface FingerCurlProfile {
  /** Index finger proximal/intermediate/distal flexion angles in radians */
  index: [number, number, number];
  /** Middle finger proximal/intermediate/distal flexion angles in radians */
  middle: [number, number, number];
  /** Ring finger proximal/intermediate/distal flexion angles in radians */
  ring: [number, number, number];
  /** Little finger proximal/intermediate/distal flexion angles in radians */
  little: [number, number, number];
  /** Thumb CMC opposition angle + [metacarpal, proximal, distal] inward flexion angles in radians */
  thumbOpposition: number;
  thumbFlexion: [number, number, number];
  /** Optional lateral spread (abduction/adduction around palmNormal) per finger [index, middle, ring, little] */
  spread?: [number, number, number, number];
}

/**
 * Apply anatomically oriented finger flexion and thumb opposition around the hand's true anatomical axes.
 * Always computes target quaternions relative to identity rest pose (or current pre-grip frame pose)
 * using `slerpShortestArc` so it NEVER bends fingers backward (`+Y` dorsal claw) and NEVER accumulates twice.
 */
export function applyAnatomicalFingerCurl(
  vrm: VRM,
  basis: AnatomicalPalmBasis,
  profile: FingerCurlProfile,
  weight: number,
): void {
  const w = Math.max(0, Math.min(1, weight));
  if (w <= 1e-4) return;

  const isRight = basis.side === "right";
  const pfx = isRight ? "right" : "left";

  const fingerSpecs: [string, [number, number, number], number][] = [
    ["Index", profile.index, profile.spread ? profile.spread[0] : 0],
    ["Middle", profile.middle, profile.spread ? profile.spread[1] : 0],
    ["Ring", profile.ring, profile.spread ? profile.spread[2] : 0],
    ["Little", profile.little, profile.spread ? profile.spread[3] : 0],
  ];

  const phalangeNames = ["Proximal", "Intermediate", "Distal"] as const;
  const maxPhalangeRad = THREE.MathUtils.degToRad(85);

  for (const [fName, angles, spreadAngle] of fingerSpecs) {
    for (let i = 0; i < 3; i++) {
      const boneName = `${pfx}${fName}${phalangeNames[i]}` as VRMHumanBoneName;
      const node = vrm.humanoid.getNormalizedBoneNode(boneName);
      if (!node) continue;

      const clampedFlex = THREE.MathUtils.clamp(angles[i], -0.15, maxPhalangeRad);
      const qTarget = new THREE.Quaternion().setFromAxisAngle(
        basis.fingerFlexionAxisLocal,
        clampedFlex,
      );
      if (i === 0 && Math.abs(spreadAngle) > 1e-4) {
        const qSpread = new THREE.Quaternion().setFromAxisAngle(
          basis.palmNormalLocal,
          isRight ? -spreadAngle : spreadAngle,
        );
        qTarget.premultiply(qSpread);
      }
      slerpShortestArc(node.quaternion, qTarget, w, node.quaternion);
    }
  }

  // Thumb: CMC (ThumbMetacarpal), MCP (ThumbProximal), IP (ThumbDistal)
  const thumbBones: [string, number, number][] = [
    [`${pfx}ThumbMetacarpal`, profile.thumbOpposition, profile.thumbFlexion[0]],
    [`${pfx}ThumbProximal`, 0, profile.thumbFlexion[1]],
    [`${pfx}ThumbDistal`, 0, profile.thumbFlexion[2]],
  ];

  for (const [tBone, oppRad, flexRad] of thumbBones) {
    const node = vrm.humanoid.getNormalizedBoneNode(tBone as VRMHumanBoneName);
    if (!node) continue;
    const qOpp = new THREE.Quaternion().setFromAxisAngle(
      basis.thumbOppositionAxisLocal,
      THREE.MathUtils.clamp(oppRad, -0.2, THREE.MathUtils.degToRad(55)),
    );
    const qFlex = new THREE.Quaternion().setFromAxisAngle(
      basis.thumbFlexionAxisLocal,
      THREE.MathUtils.clamp(flexRad, -0.2, THREE.MathUtils.degToRad(65)),
    );
    const qThumbTarget = qOpp.multiply(qFlex).normalize();
    slerpShortestArc(node.quaternion, qThumbTarget, w, node.quaternion);
  }
}

/**
 * Pre-defined ergonomic finger curl profiles for Smartphone Grip, Laptop Typing, and Seated Lap Rest.
 */
export const SMARTPHONE_GRIP_PROFILE: FingerCurlProfile = {
  // Wrap 4 fingers around the 7.6cm wide smartphone body with proximal clearance so proximal phalanges never pierce the case
  index: [0.46, 0.72, 0.48],
  middle: [0.48, 0.74, 0.50],
  ring: [0.48, 0.74, 0.50],
  little: [0.44, 0.68, 0.46],
  // Thumb opposes onto the opposite edge of the smartphone case
  thumbOpposition: 0.44,
  thumbFlexion: [0.22, 0.36, 0.28],
  spread: [0.04, 0.01, -0.02, -0.05],
};

export const LAP_REST_FINGER_PROFILE: FingerCurlProfile = {
  // Soft, relaxed natural hand curvature while resting on thighs
  index: [0.32, 0.42, 0.24],
  middle: [0.36, 0.46, 0.28],
  ring: [0.40, 0.48, 0.30],
  little: [0.42, 0.50, 0.30],
  thumbOpposition: 0.22,
  thumbFlexion: [0.16, 0.24, 0.18],
  spread: [0.03, 0.01, -0.01, -0.03],
};

export const PINCH_GRIP_PROFILE: FingerCurlProfile = {
  // Precision pinch: thumb opposed against index fingertip; middle/ring/little softly curled
  index: [0.58, 0.72, 0.42],
  middle: [0.52, 0.62, 0.34],
  ring: [0.58, 0.68, 0.38],
  little: [0.62, 0.70, 0.40],
  thumbOpposition: 0.52,
  thumbFlexion: [0.28, 0.44, 0.32],
  spread: [0.01, 0.01, -0.01, -0.02],
};

export const HANDLE_HOOK_GRIP_PROFILE: FingerCurlProfile = {
  // Ergonomic wrap around a mug/cup handle
  index: [0.62, 0.88, 0.60],
  middle: [0.66, 0.90, 0.62],
  ring: [0.64, 0.86, 0.58],
  little: [0.56, 0.78, 0.52],
  thumbOpposition: 0.38,
  thumbFlexion: [0.18, 0.26, 0.20],
  spread: [0.03, 0.01, -0.01, -0.03],
};

export function getFingerProfileForGripFamily(gripFamily?: string | null): FingerCurlProfile {
  if (gripFamily === "pinch") return PINCH_GRIP_PROFILE;
  if (gripFamily === "handle_hook") return HANDLE_HOOK_GRIP_PROFILE;
  if (gripFamily === "surface_press") return LAP_REST_FINGER_PROFILE;
  return SMARTPHONE_GRIP_PROFILE;
}

export function createTypingFingerProfile(frameIdx: number, side: HandSide, oscWeight: number): FingerCurlProfile {
  const phaseOffset = side === "left" ? 0.0 : 1.7;
  const f = frameIdx;
  const w = oscWeight;

  const stroke = (freq: number, phase: number) =>
    Math.max(0, Math.sin(f * freq + phase + phaseOffset)) * 0.30 * w;

  const sIdx = stroke(0.85, 0.2);
  const sMid = stroke(0.95, 1.5);
  const sRng = stroke(0.75, 2.8);
  const sLit = stroke(0.65, 4.1);
  const sThb = stroke(0.55, 0.9) * 0.6;

  return {
    index: [0.44 + sIdx, 0.62 + sIdx * 0.7, 0.36 + sIdx * 0.4],
    middle: [0.46 + sMid, 0.64 + sMid * 0.7, 0.38 + sMid * 0.4],
    ring: [0.48 + sRng, 0.64 + sRng * 0.7, 0.38 + sRng * 0.4],
    little: [0.50 + sLit, 0.62 + sLit * 0.7, 0.36 + sLit * 0.4],
    thumbOpposition: 0.28 + sThb,
    thumbFlexion: [0.22 + sThb, 0.30 + sThb * 0.5, 0.20],
    spread: [0.04, 0.01, -0.02, -0.04],
  };
}

function smoothstep01(edge0: number, edge1: number, x: number): number {
  if (edge1 <= edge0) return x >= edge1 ? 1.0 : 0.0;
  const t = Math.max(0.0, Math.min(1.0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3.0 - 2.0 * t);
}

/**
 * Compute the world position and world quaternion of the Smartphone when held in the right hand
 * (`frameIdx` in `[grabFrame, releaseFrame]`), guaranteeing:
 * - C0/C1 continuity with `phoneDeskPos` / `phoneDeskQuat` at attach (`grabFrame`) and detach (`releaseFrame`).
 * - Anatomical placement in the palm's `gripCenterLocal` cradle (`~4.1cm` distal from wrist, `2.0cm` along `palmNormal`)
 *   so the phone never slices through the wrist cuff.
 * - Phone screen normal (`+Y` local) aligned with `palmNormalWorld` (facing the right ear during `hold_ear`),
 *   and phone top earpiece (`-Z` local) aligned with `distalAxisWorld`.
 */
export function computeSmartphoneAttachedTransform(
  vrm: VRM,
  rightBasis: AnatomicalPalmBasis,
  phoneDeskPos: THREE.Vector3,
  phoneDeskQuat: THREE.Quaternion,
  frameIdx: number,
  grabFrame: number,
  releaseFrame: number,
): { position: THREE.Vector3; quaternion: THREE.Quaternion; gripCenterWorld: THREE.Vector3 } {
  const handNode = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.RightHand);
  const pWrist = new THREE.Vector3();
  const qHand = new THREE.Quaternion();
  if (handNode) {
    handNode.getWorldPosition(pWrist);
    handNode.getWorldQuaternion(qHand);
  }

  const gripCenterWorld = rightBasis.gripCenterLocal.clone().applyQuaternion(qHand).add(pWrist);
  const dWorld = rightBasis.distalAxisLocal.clone().applyQuaternion(qHand).normalize();
  const nWorld = rightBasis.palmNormalLocal.clone().applyQuaternion(qHand).normalize();

  // Construct orthonormal phone basis in the palm:
  // +Y (screen) = +nWorld (palmNormal, facing inward toward ear during call)
  // -Z (top earpiece) = +dWorld (distalAxis, pointing along fingers toward temple/ear) -> +Z = -dWorld
  const phoneY = nWorld.clone();
  const phoneZ = dWorld.clone().negate();
  phoneZ.addScaledVector(phoneY, -phoneZ.dot(phoneY)).normalize();
  const phoneX = new THREE.Vector3().crossVectors(phoneY, phoneZ).normalize();
  const mPhone = new THREE.Matrix4().makeBasis(phoneX, phoneY, phoneZ);
  const qPhoneInHand = new THREE.Quaternion().setFromRotationMatrix(mPhone).normalize();

  // Smooth transition over 12 frames after grab and 12 frames before release so attach/detach has 0 snap
  const wIn = smoothstep01(grabFrame, grabFrame + 12, frameIdx);
  const wOut = 1.0 - smoothstep01(releaseFrame - 12, releaseFrame, frameIdx);
  const inHandBlend = wIn * wOut;

  const position = phoneDeskPos.clone().lerp(gripCenterWorld, inHandBlend);
  const quaternion = slerpShortestArc(phoneDeskQuat, qPhoneInHand, inHandBlend);

  return { position, quaternion, gripCenterWorld };
}

/**
 * Compute natural world position and orientation for any generic held object (`pinch`, `handle_hook`,
 * `power_wrap`, etc.) in the hand's anatomical palm/pinch cradle with C0/C1 attach/release blending.
 */
export function computeGenericHeldObjectTransform(
  vrm: VRM,
  basis: AnatomicalPalmBasis,
  restPos: THREE.Vector3,
  restQuat: THREE.Quaternion,
  gripFamily: string | null | undefined,
  frameIdx: number,
  grabFrame: number,
  releaseFrame: number,
  isStowPocket = false,
): { position: THREE.Vector3; quaternion: THREE.Quaternion; contactCenterWorld: THREE.Vector3 } {
  const handName = basis.side === "left" ? VRMHumanBoneName.LeftHand : VRMHumanBoneName.RightHand;
  const handNode = vrm.humanoid.getNormalizedBoneNode(handName);
  const pWrist = new THREE.Vector3();
  const qHand = new THREE.Quaternion();
  if (handNode) {
    handNode.getWorldPosition(pWrist);
    handNode.getWorldQuaternion(qHand);
  }

  const localAnchor =
    gripFamily === "pinch"
      ? basis.distalAxisLocal
          .clone()
          .multiplyScalar(0.058)
          .addScaledVector(basis.palmNormalLocal, 0.016)
          .addScaledVector(basis.radialAxisLocal, 0.014)
      : basis.gripCenterLocal.clone();

  const contactCenterWorld = localAnchor.applyQuaternion(qHand).add(pWrist);
  const dWorld = basis.distalAxisLocal.clone().applyQuaternion(qHand).normalize();
  const nWorld = basis.palmNormalLocal.clone().applyQuaternion(qHand).normalize();
  const rWorld = basis.radialAxisLocal.clone().applyQuaternion(qHand).normalize();

  let objX: THREE.Vector3;
  let objY: THREE.Vector3;
  let objZ: THREE.Vector3;

  if (gripFamily === "pinch") {
    // Thin sheet / banknote pinched between thumb and index: +X along fingers, +Y along radial axis, +Z palm normal
    objX = dWorld.clone();
    objY = rWorld.clone().addScaledVector(objX, -rWorld.dot(objX)).normalize();
    objZ = new THREE.Vector3().crossVectors(objX, objY).normalize();
  } else if (gripFamily === "handle_hook") {
    // Upright vessel (mug/cup): +Y upright along radial axis, +Z along palm normal
    objY = rWorld.clone();
    objZ = nWorld.clone().addScaledVector(objY, -nWorld.dot(objY)).normalize();
    objX = new THREE.Vector3().crossVectors(objY, objZ).normalize();
  } else {
    // Default power_wrap / lateral_side / two_hand cradle
    objY = nWorld.clone();
    objZ = dWorld.clone().negate();
    objZ.addScaledVector(objY, -objZ.dot(objY)).normalize();
    objX = new THREE.Vector3().crossVectors(objY, objZ).normalize();
  }

  const mObj = new THREE.Matrix4().makeBasis(objX, objY, objZ);
  const qObjInHand = new THREE.Quaternion().setFromRotationMatrix(mObj).normalize();

  const wIn = smoothstep01(grabFrame, grabFrame + 10, frameIdx);
  const wOut = isStowPocket ? 1.0 : 1.0 - smoothstep01(Math.max(grabFrame + 1, releaseFrame - 8), releaseFrame, frameIdx);
  const blend = wIn * wOut;

  return {
    position: restPos.clone().lerp(contactCenterWorld, blend),
    quaternion: slerpShortestArc(restQuat, qObjInHand, blend),
    contactCenterWorld,
  };
}

/**
 * 3D Debug Visualizer for Left & Right Hand Anatomical Palm Axes (`distal=Red`, `palmNormal=Green`, `radial=Blue`)
 * and Grip/Contact Center Spheres.
 */
export class HandDebugVisualizer {
  public readonly group: THREE.Group;
  private leftAxes: THREE.LineSegments;
  private rightAxes: THREE.LineSegments;
  private leftGripDot: THREE.Mesh;
  private rightGripDot: THREE.Mesh;

  constructor(scene: THREE.Scene) {
    this.group = new THREE.Group();
    this.group.name = "HandPalmBasisDebugGroup";
    this.group.visible = false;
    scene.add(this.group);

    this.leftAxes = this.createRgbBasisLines();
    this.rightAxes = this.createRgbBasisLines();
    this.group.add(this.leftAxes);
    this.group.add(this.rightAxes);

    const dotGeo = new THREE.SphereGeometry(0.010, 10, 10);
    this.leftGripDot = new THREE.Mesh(dotGeo, new THREE.MeshBasicMaterial({ color: 0x38bdf8 }));
    this.rightGripDot = new THREE.Mesh(dotGeo, new THREE.MeshBasicMaterial({ color: 0x4ade80 }));
    this.group.add(this.leftGripDot);
    this.group.add(this.rightGripDot);
  }

  private createRgbBasisLines(): THREE.LineSegments {
    const positions = new Float32Array(18);
    const colors = new Float32Array([
      // Distal axis: Red
      1, 0.2, 0.2, 1, 0.2, 0.2,
      // Palm normal: Green
      0.2, 1, 0.3, 0.2, 1, 0.3,
      // Radial axis: Blue
      0.2, 0.6, 1, 0.2, 0.6, 1,
    ]);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    const mat = new THREE.LineBasicMaterial({ vertexColors: true, depthTest: false, transparent: true, opacity: 0.95 });
    return new THREE.LineSegments(geo, mat);
  }

  public update(vrm: VRM, leftBasis: AnatomicalPalmBasis, rightBasis: AnatomicalPalmBasis): void {
    if (!this.group.visible) return;
    this.updateSide(vrm, leftBasis, this.leftAxes, this.leftGripDot);
    this.updateSide(vrm, rightBasis, this.rightAxes, this.rightGripDot);
  }

  private updateSide(
    vrm: VRM,
    basis: AnatomicalPalmBasis,
    lines: THREE.LineSegments,
    dot: THREE.Mesh,
  ): void {
    const handName = basis.side === "right" ? VRMHumanBoneName.RightHand : VRMHumanBoneName.LeftHand;
    const handNode = vrm.humanoid.getNormalizedBoneNode(handName);
    if (!handNode) return;

    const pWrist = new THREE.Vector3();
    const qHand = new THREE.Quaternion();
    handNode.getWorldPosition(pWrist);
    handNode.getWorldQuaternion(qHand);

    const pPalm = basis.palmCenterLocal.clone().applyQuaternion(qHand).add(pWrist);
    const pGrip = basis.gripCenterLocal.clone().applyQuaternion(qHand).add(pWrist);
    const dWorld = basis.distalAxisLocal.clone().applyQuaternion(qHand).normalize();
    const nWorld = basis.palmNormalLocal.clone().applyQuaternion(qHand).normalize();
    const rWorld = basis.radialAxisLocal.clone().applyQuaternion(qHand).normalize();

    const len = 0.075;
    const posAttr = lines.geometry.getAttribute("position") as THREE.BufferAttribute;
    // Line 0: Distal (Red)
    posAttr.setXYZ(0, pPalm.x, pPalm.y, pPalm.z);
    posAttr.setXYZ(1, pPalm.x + dWorld.x * len, pPalm.y + dWorld.y * len, pPalm.z + dWorld.z * len);
    // Line 1: Palm Normal (Green)
    posAttr.setXYZ(2, pPalm.x, pPalm.y, pPalm.z);
    posAttr.setXYZ(3, pPalm.x + nWorld.x * len, pPalm.y + nWorld.y * len, pPalm.z + nWorld.z * len);
    // Line 2: Radial (Blue)
    posAttr.setXYZ(4, pPalm.x, pPalm.y, pPalm.z);
    posAttr.setXYZ(5, pPalm.x + rWorld.x * len, pPalm.y + rWorld.y * len, pPalm.z + rWorld.z * len);
    posAttr.needsUpdate = true;

    dot.position.copy(pGrip);
  }
}
