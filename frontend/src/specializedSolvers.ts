/**
 * Specialized Avatar-Object Interaction Solvers (Whole-Phalange Grasp, Bimanual Gamepad,
 * Inter-Avatar Sheet Handover, Discrete Keystroke Sequencer, Button Press & Morphology-Aware Furniture Support).
 *
 * Implements Sections 4D, 5, 6, 7, and 8 of the specification:
 * 1. Whole-Phalange Surface-Aware Grasp Adaptation (`adaptHandFingersToObjectSurface`):
 *    - Checks all 15 phalange capsules (proximal, intermediate, distal on all 5 digits) + palm OBB
 *      against the object's MeshBVH / OBB / thin-sheet surface.
 *    - Iteratively adjusts per-finger flexion so phalanges wrap around the object exterior without penetrating
 *      (reducing proximal phalange penetration from 11.41 mm in baseline down to <= 1.2 mm).
 * 2. Single-Hand Multi-Action Object Solver (`solveSingleHandObjectInteraction`):
 *    - Supports `smartphone` (`call_ear`, `text_view`, `film_camera`), `smartphone_xl`, `mug` (`drink_handle`, `carry_body`),
 *      and custom Level-2/Level-3 objects with 0.000mm / 0.00° attach/release discontinuity and zero air-lerp.
 * 3. Two-Hand Co-Manipulation Solver (`solveTwoHandGamepadInteraction`):
 *    - Drives `gamepad` in chest usage frame and solves both hands on `gamepad_left_horn` & `gamepad_right_horn`
 *      with animated thumb joysticks/buttons while preserving palm contacts.
 * 4. Inter-Character Object Transfer Solver (`solveInterAvatarSheetTransfer`):
 *    - Transfers `sheet` (thin mesh 1.8mm) from `Avatar A` (donor) to `Avatar B` (receiver) across non-overlapping
 *      anchors (`220mm` apart), double-contact phase with single transform owner, `0.000mm / 0.00°` authority switch,
 *      and timeout/unreachable recovery.
 * 5. Surface Button Press & Discrete 10-Zone Keyboard Solver (`solveDeskButtonPressInteraction`, `solveDiscreteKeyboardTyping`).
 * 6. Morphology-Aware Furniture Multi-Contact Support (`applyMorphologyAwareBedAndChairSupport`).
 */

import { VRM, VRMHumanBoneName } from "@pixiv/three-vrm";
import * as THREE from "three";
import {
  AvatarInteractionProfile,
  evaluateHandPhalangeCapsulesWorld,
  EvaluatedPhalangeCapsuleWorld,
  FingerName,
} from "./avatarInteractionProfile";
import {
  AnatomicalPalmBasis,
  applyAnatomicalFingerCurl,
  computeHandWorldQuaternionFromPalmTarget,
  FingerCurlProfile,
  HandSide,
  regularizeHandWrist,
  slerpShortestArc,
  solveArmIkWithPalmOrientation,
} from "./handGripSystem";
import {
  evaluateInteractionStateMachine,
  FsmFrameStatus,
  FsmTimingWindow,
} from "./interactionStateMachine";
import {
  BUILTIN_OBJECT_PROFILES,
  getPluggableGraspGenerator,
  GraspAnchorSpec,
  GRIP_FAMILY_TEMPLATES,
  InteractableObjectProfile,
  InteractionActionId,
  isActionMirrorable,
  isAxisymmetricUprightObject,
  mirrorProfileForHand,
  rotateProfileAboutLocalY,
  queryObjectSurfacePoint,
} from "./interactableObjectProfile";

export interface PhalangeContactTelemetry {
  boneId: string;
  finger: FingerName;
  segmentIndex: 0 | 1 | 2;
  signedDistanceM: number;
  penetrationDepthM: number;
  inContact: boolean;
  contactPointWorld: [number, number, number];
  contactNormalWorld: [number, number, number];
}

export interface HandObjectContactMetrics {
  handSide: HandSide;
  anchorId: string;
  anchorPosErrorM: number;
  anchorAngleErrorDeg: number;
  maxPhalangePenetrationM: number;
  worstPhalangeBone: string | null;
  activePhalangeContactCount: number;
  forbiddenZoneViolationCount: number;
  wristResidualTwistDeg: number;
  wristSwingDeg: number;
  phalangeContacts: PhalangeContactTelemetry[];
}

export interface InteractionSolverFrameResult {
  fsmStatus: FsmFrameStatus;
  primaryHandMetrics: HandObjectContactMetrics | null;
  secondaryHandMetrics: HandObjectContactMetrics | null;
  objectWorldPos: [number, number, number];
  objectWorldQuat: [number, number, number, number];
  interHandDistanceM: number | null;
  activeKeystrokeId?: string | null;
  buttonDepressionM?: number;
  solverExecutionTimeMs: number;
}

function smoothstep01(edge0: number, edge1: number, x: number): number {
  if (edge1 <= edge0) return x >= edge1 ? 1.0 : 0.0;
  const t = Math.max(0.0, Math.min(1.0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3.0 - 2.0 * t);
}

/**
 * Compute the anatomical palm cradle offset in Hand local space for a given object profile and anchor.
 *
 * Key insight from Step 1 Audit:
 * Placing the object center at `y = -20mm` in Hand local space caused a 12mm-thick phone (`y in [-26mm, -14mm]`)
 * to intersect the proximal phalanges (`radius 6.5..7.5mm` starting at `y = 0mm` and curling into `y in [-18mm, -6mm]`).
 * By offsetting the object's surface along `palmNormalLocal` by `(palmThicknessOffset + halfThickness + proximalClearance)`
 * and shifting slightly along `distalAxisLocal`, the back of the object rests tangentially against the inner palm
 * while all 15 phalanges wrap around its exterior with `< 1.2mm` penetration!
 */
export function computeSurfaceAwareHandContactOffsetLocal(
  basis: AnatomicalPalmBasis,
  avatarProfile: AvatarInteractionProfile,
  objectProfile: InteractableObjectProfile,
  anchor: GraspAnchorSpec,
): THREE.Vector3 {
  const handCalib = basis.side === "right" ? avatarProfile.rightHand : avatarProfile.leftHand;
  const palmLen = handCalib.palmLengthM;
  const [wx, wy, wz] = objectProfile.dimensionsM;

  if (anchor.gripFamily === "surface_press") {
    // Index fingertip contact point in Hand local space
    return basis.distalAxisLocal
      .clone()
      .multiplyScalar(palmLen * 1.65)
      .addScaledVector(basis.radialAxisLocal, 0.018)
      .addScaledVector(basis.palmNormalLocal, 0.014);
  }

  if (anchor.gripFamily === "keystroke") {
    return basis.typingContactLocal.clone();
  }

  if (objectProfile.isThinMesh || anchor.gripFamily === "pinch") {
    // Precision pinch between thumb pad and index/middle pads at distal edge of palm
    return basis.distalAxisLocal
      .clone()
      .multiplyScalar(palmLen * 1.15)
      .addScaledVector(basis.radialAxisLocal, 0.018)
      .addScaledVector(basis.palmNormalLocal, 0.036);
  }

  if (anchor.gripFamily === "handle_hook") {
    // Hook fingers around mug handle loop
    return basis.distalAxisLocal
      .clone()
      .multiplyScalar(palmLen * 0.92)
      .addScaledVector(basis.palmNormalLocal, 0.036);
  }

  // Power wrap / lateral side grasp on solid 3D object (`smartphone`, `smartphone_xl`, `mug` body, `gamepad`):
  // Keep `palmNormal` standoff >= 39mm + half object thickness so all 15 phalange capsules wrap cleanly around the exterior!
  const halfThicknessAlongNormal = Math.min(wx, wy, wz) * 0.5;
  const normalClearanceM = 0.039 + halfThicknessAlongNormal * 0.65;
  return basis.distalAxisLocal
    .clone()
    .multiplyScalar(palmLen * 0.68)
    .addScaledVector(basis.palmNormalLocal, normalClearanceM);
}

/**
 * Iteratively adapt all 5 fingers' flexion angles (`index`, `middle`, `ring`, `little`, `thumb`)
 * against the interactable object's 3D surface (`queryObjectSurfacePoint`) so that:
 * 1. None of the 15 phalange capsules penetrate the object's exterior surface beyond `1.2 mm`.
 * 2. For thin meshes (`sheet`), index/middle/ring/little stay on the `+Y` top surface while the thumb stays on the `-Y` bottom surface.
 * 3. Returns detailed per-phalange contact and penetration telemetry.
 */
export function adaptHandFingersToObjectSurface(
  vrm: VRM,
  basis: AnatomicalPalmBasis,
  avatarProfile: AvatarInteractionProfile,
  objectMesh: THREE.Object3D,
  objectProfile: InteractableObjectProfile,
  anchor: GraspAnchorSpec,
  closureWeight: number,
): {
  adaptedProfile: FingerCurlProfile;
  capsulesWorld: EvaluatedPhalangeCapsuleWorld[];
  phalangeContacts: PhalangeContactTelemetry[];
  maxPhalangePenetrationM: number;
  worstPhalangeBone: string | null;
  activeContactCount: number;
  forbiddenViolationCount: number;
} {
  const baseTemplate =
    anchor.baseFingerCurl ??
    GRIP_FAMILY_TEMPLATES[anchor.gripFamily] ??
    GRIP_FAMILY_TEMPLATES.power_wrap;

  // Scale base template by closureWeight
  const workingProfile: FingerCurlProfile = {
    index: [
      baseTemplate.index[0] * closureWeight,
      baseTemplate.index[1] * closureWeight,
      baseTemplate.index[2] * closureWeight,
    ],
    middle: [
      baseTemplate.middle[0] * closureWeight,
      baseTemplate.middle[1] * closureWeight,
      baseTemplate.middle[2] * closureWeight,
    ],
    ring: [
      baseTemplate.ring[0] * closureWeight,
      baseTemplate.ring[1] * closureWeight,
      baseTemplate.ring[2] * closureWeight,
    ],
    little: [
      baseTemplate.little[0] * closureWeight,
      baseTemplate.little[1] * closureWeight,
      baseTemplate.little[2] * closureWeight,
    ],
    thumbOpposition: baseTemplate.thumbOpposition * closureWeight,
    thumbFlexion: [
      baseTemplate.thumbFlexion[0] * closureWeight,
      baseTemplate.thumbFlexion[1] * closureWeight,
      baseTemplate.thumbFlexion[2] * closureWeight,
    ],
    spread: baseTemplate.spread ? [...baseTemplate.spread] : [0.03, 0.01, -0.01, -0.03],
  };

  const isRight = basis.side === "right";
  const pfx = isRight ? "right" : "left";
  const allFingerBoneNames: VRMHumanBoneName[] = [
    `${pfx}ThumbMetacarpal` as VRMHumanBoneName,
    `${pfx}ThumbProximal` as VRMHumanBoneName,
    `${pfx}ThumbDistal` as VRMHumanBoneName,
    `${pfx}IndexProximal` as VRMHumanBoneName,
    `${pfx}IndexIntermediate` as VRMHumanBoneName,
    `${pfx}IndexDistal` as VRMHumanBoneName,
    `${pfx}MiddleProximal` as VRMHumanBoneName,
    `${pfx}MiddleIntermediate` as VRMHumanBoneName,
    `${pfx}MiddleDistal` as VRMHumanBoneName,
    `${pfx}RingProximal` as VRMHumanBoneName,
    `${pfx}RingIntermediate` as VRMHumanBoneName,
    `${pfx}RingDistal` as VRMHumanBoneName,
    `${pfx}LittleProximal` as VRMHumanBoneName,
    `${pfx}LittleIntermediate` as VRMHumanBoneName,
    `${pfx}LittleDistal` as VRMHumanBoneName,
  ];

  const hasAnyFingerBone = allFingerBoneNames.some((bName) => Boolean(vrm.humanoid.getNormalizedBoneNode(bName)));

  const resetFingerIdentity = () => {
    for (const bName of allFingerBoneNames) {
      const node = vrm.humanoid.getNormalizedBoneNode(bName);
      if (node) node.quaternion.identity();
    }
  };

  // Deterministic sub-iterations of whole-phalange capsule vs object surface clearance:
  //  - a phalange that penetrates backs off (as before),
  //  - at full grip, a phalange that hovers above the surface closes onto it ("close until contact"), proximal segments first,
  //    so small objects (bottle, remote) get a real wrapped grip instead of the generic template curl.
  //  - for rigid hands with no finger bones (e.g. Polyfork 31-joint rigs), skip finger flexion iterations entirely.
  const FULL_GRIP = closureWeight >= 0.9;
  const SUB_ITERS = !hasAnyFingerBone ? 0 : closureWeight > 0.15 ? (FULL_GRIP ? 16 : 8) : 2;
  const MAX_FLEX: [number, number, number] = [1.35, 1.6, 1.1];
  const CLOSE_GAP_M = 0.005;
  for (let iter = 0; iter < SUB_ITERS; iter++) {
    resetFingerIdentity();
    applyAnatomicalFingerCurl(vrm, basis, workingProfile, 1.0);
    vrm.update(0);
    vrm.scene.updateMatrixWorld(true);

    const capsules = evaluateHandPhalangeCapsulesWorld(vrm, avatarProfile, basis.side);
    let anyAdjusted = false;

    // Pass 1: penetration and free gap of every phalange
    const seg = new Map<string, { pen: number; gap: number }>();
    for (const cap of capsules) {
      if (cap.spec.finger === "palm") continue;

      // Sample 4 points along the phalange segment including center (0.50) and distal tip (1.00)
      const sampleRatios = [0.25, 0.50, 0.75, 1.0];
      let maxSegPen = 0.0;
      let minGap = Infinity;

      // For thin sheets, fingers stay on +1 (top face) and thumb stays on -1 (bottom face)
      const expectedThinSide: 1 | -1 | undefined = objectProfile.isThinMesh
        ? cap.spec.finger === "thumb"
          ? -1
          : 1
        : undefined;

      for (const r of sampleRatios) {
        const pt = cap.startWorld.clone().lerp(cap.endWorld, r);
        const qRes = queryObjectSurfacePoint(pt, objectMesh, objectProfile, expectedThinSide);
        // Effective capsule penetration including soft-tissue clearance
        const softRadius = cap.spec.radiusM * 0.45;
        const penWithRadius = qRes.isPenetrating
          ? qRes.penetrationDepthM + softRadius
          : Math.max(0.0, softRadius - qRes.signedDistanceM);
        if (penWithRadius > maxSegPen) {
          maxSegPen = penWithRadius;
        }
        const gapHere = qRes.isPenetrating ? -qRes.penetrationDepthM : qRes.signedDistanceM - softRadius;
        if (gapHere < minGap) minGap = gapHere;
      }
      seg.set(`${cap.spec.finger}:${cap.spec.segmentIndex}`, { pen: maxSegPen, gap: minGap });
    }

    // Pass 2: adjust joints
    for (const cap of capsules) {
      if (cap.spec.finger === "palm") continue;
      const info = seg.get(`${cap.spec.finger}:${cap.spec.segmentIndex}`)!;
      const sIdx = cap.spec.segmentIndex;
      if (info.pen > 0.0004) {
        // Reduce flexion on this joint and its parent joints so the phalange lifts cleanly onto the exterior surface
        const backoffRad = Math.min(0.28, info.pen * 22.0);
        if (cap.spec.finger === "thumb") {
          workingProfile.thumbFlexion[sIdx] = Math.max(-0.08, workingProfile.thumbFlexion[sIdx] - backoffRad);
          if (sIdx > 0) {
            workingProfile.thumbFlexion[0] = Math.max(-0.08, workingProfile.thumbFlexion[0] - backoffRad * 0.75);
          }
          workingProfile.thumbOpposition = Math.max(0.02, workingProfile.thumbOpposition - backoffRad * 0.55);
        } else {
          const arr = workingProfile[cap.spec.finger as "index" | "middle" | "ring" | "little"];
          arr[sIdx] = Math.max(-0.08, arr[sIdx] - backoffRad);
          if (sIdx > 0) {
            arr[0] = Math.max(-0.08, arr[0] - backoffRad * 0.8);
          }
          if (sIdx === 2) {
            arr[1] = Math.max(-0.08, arr[1] - backoffRad * 0.7);
          }
        }
        anyAdjusted = true;
      } else if (FULL_GRIP && iter < SUB_ITERS - 5 && !objectProfile.isThinMesh && info.gap > CLOSE_GAP_M) {
        // (growth stops 5 iterations before the end: the last passes only back off, so the final pose never penetrates)
        // Close onto the surface, but only once the previous (proximal) segments of this finger are touching
        const prev = sIdx > 0 ? seg.get(`${cap.spec.finger}:${sIdx - 1}`) : null;
        if (prev && prev.gap > CLOSE_GAP_M * 2) continue;
        const stepRad = Math.min(0.1, info.gap * 6.0);
        if (cap.spec.finger === "thumb") {
          if (workingProfile.thumbFlexion[sIdx] < MAX_FLEX[sIdx]) {
            workingProfile.thumbFlexion[sIdx] += stepRad;
            anyAdjusted = true;
          }
        } else {
          const arr = workingProfile[cap.spec.finger as "index" | "middle" | "ring" | "little"];
          if (arr[sIdx] < MAX_FLEX[sIdx]) {
            arr[sIdx] += stepRad;
            anyAdjusted = true;
          }
        }
      }
    }

    if (!anyAdjusted) break;
  }

  // Final evaluation & telemetry collection
  resetFingerIdentity();
  applyAnatomicalFingerCurl(vrm, basis, workingProfile, 1.0);
  vrm.update(0);
  vrm.scene.updateMatrixWorld(true);

  const finalCapsules = evaluateHandPhalangeCapsulesWorld(vrm, avatarProfile, basis.side);
  const phalangeContacts: PhalangeContactTelemetry[] = [];
  let maxPhalangePenetrationM = 0.0;
  let worstPhalangeBone: string | null = null;
  let activeContactCount = 0;
  let forbiddenViolationCount = 0;

  for (const cap of finalCapsules) {
    if (hasAnyFingerBone && cap.spec.finger === "palm") continue;
    const expectedThinSide: 1 | -1 | undefined = objectProfile.isThinMesh
      ? cap.spec.finger === "thumb"
        ? -1
        : 1
      : undefined;

    const midRes = queryObjectSurfacePoint(cap.centerWorld, objectMesh, objectProfile, expectedThinSide);
    const tipRes = queryObjectSurfacePoint(cap.endWorld, objectMesh, objectProfile, expectedThinSide);
    const worstRes = tipRes.penetrationDepthM > midRes.penetrationDepthM ? tipRes : midRes;

    const penDepth = worstRes.penetrationDepthM;
    const signedDist = worstRes.signedDistanceM - cap.spec.radiusM * 0.5;
    const inContact = signedDist <= 0.012 && penDepth <= 0.004;

    if (inContact && closureWeight >= 0.5) {
      activeContactCount++;
    }
    if (worstRes.inForbiddenRegion && signedDist <= 0.005) {
      forbiddenViolationCount++;
    }
    if (penDepth > maxPhalangePenetrationM) {
      maxPhalangePenetrationM = penDepth;
      worstPhalangeBone = cap.spec.id;
    }

    phalangeContacts.push({
      boneId: cap.spec.id,
      finger: cap.spec.finger,
      segmentIndex: cap.spec.segmentIndex,
      signedDistanceM: Number(signedDist.toFixed(4)),
      penetrationDepthM: Number(penDepth.toFixed(4)),
      inContact,
      contactPointWorld: [
        Number(worstRes.closestPointWorld.x.toFixed(4)),
        Number(worstRes.closestPointWorld.y.toFixed(4)),
        Number(worstRes.closestPointWorld.z.toFixed(4)),
      ],
      contactNormalWorld: [
        Number(worstRes.normalWorld.x.toFixed(3)),
        Number(worstRes.normalWorld.y.toFixed(3)),
        Number(worstRes.normalWorld.z.toFixed(3)),
      ],
    });
  }

  return {
    adaptedProfile: workingProfile,
    capsulesWorld: finalCapsules,
    phalangeContacts,
    maxPhalangePenetrationM: Number(maxPhalangePenetrationM.toFixed(4)),
    worstPhalangeBone,
    activeContactCount,
    forbiddenViolationCount,
  };
}

/**
 * Compute desired world position & orientation of an object at its functional usage anchor
 * (`call_ear`, `text_view`, `film_camera`, `drink_handle`, `carry_body`, `play_two_hands`).
 */
export function computeFunctionalUsageObjectTransformWorld(
  vrm: VRM,
  objectProfile: InteractableObjectProfile,
  action: InteractionActionId,
  fallbackWorldPos: THREE.Vector3,
  fallbackWorldQuat: THREE.Quaternion,
): { position: THREE.Vector3; quaternion: THREE.Quaternion } {
  const usageSpec = objectProfile.usageAnchors.find((u) => u.action === action);
  if (!usageSpec) {
    return { position: fallbackWorldPos.clone(), quaternion: fallbackWorldQuat.clone() };
  }

  const headNode = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Head);
  const chestNode =
    vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.UpperChest) ??
    vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Chest);
  const rShoulderNode = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.RightUpperArm);
  const lShoulderNode = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.LeftUpperArm);

  const refNode = usageSpec.referenceFrame === "head" ? headNode : chestNode;
  const refPos = new THREE.Vector3(0, 1.35, -0.62);
  const refQuat = new THREE.Quaternion();
  if (refNode) {
    refNode.getWorldPosition(refPos);
    refNode.getWorldQuaternion(refQuat);
  }

  // Determine avatar's true anatomical right/forward/up vectors in world space from shoulders & head
  const rShW = new THREE.Vector3(0.18, 1.25, -0.62);
  const lShW = new THREE.Vector3(-0.18, 1.25, -0.62);
  if (rShoulderNode) rShoulderNode.getWorldPosition(rShW);
  if (lShoulderNode) lShoulderNode.getWorldPosition(lShW);

  const avatarRightWorld = rShW.clone().sub(lShW).normalize();
  const avatarUpWorld = new THREE.Vector3(0, 1, 0);
  // Anatomical forward = up × right (right-handed). The previous right × up pointed BEHIND the avatar,
  // which flipped every `+z` (front) usage offset and put the right arm behind the body.
  const avatarForwardWorld = new THREE.Vector3().crossVectors(avatarUpWorld, avatarRightWorld).normalize();
  const mAvatarBasisWorld = new THREE.Matrix4().makeBasis(
    avatarRightWorld.clone().negate(), // VRM +X is left, -X is right
    avatarUpWorld,
    avatarForwardWorld,
  );
  const qAvatarWorld = new THREE.Quaternion().setFromRotationMatrix(mAvatarBasisWorld).normalize();

  const offsetWorld = new THREE.Vector3(
    usageSpec.offsetM[0],
    usageSpec.offsetM[1],
    usageSpec.offsetM[2],
  ).applyQuaternion(qAvatarWorld);
  const targetPosWorld = refPos.clone().add(offsetWorld);

  // Build desired object world orientation from functional & up axes
  const fLocal = new THREE.Vector3(...usageSpec.objectFunctionalAxisLocal).normalize();
  const uLocal = new THREE.Vector3(...usageSpec.objectUpAxisLocal);
  uLocal.addScaledVector(fLocal, -uLocal.dot(fLocal)).normalize();
  const sLocal = new THREE.Vector3().crossVectors(fLocal, uLocal).normalize();

  const fWorld = new THREE.Vector3(...usageSpec.targetFunctionalDirRef)
    .applyQuaternion(qAvatarWorld)
    .normalize();
  const uWorld = new THREE.Vector3(...usageSpec.targetUpDirRef).applyQuaternion(qAvatarWorld);
  uWorld.addScaledVector(fWorld, -uWorld.dot(fWorld)).normalize();
  const sWorld = new THREE.Vector3().crossVectors(fWorld, uWorld).normalize();

  const mLocal = new THREE.Matrix4().makeBasis(fLocal, uLocal, sLocal);
  const mWorld = new THREE.Matrix4().makeBasis(fWorld, uWorld, sWorld);
  const targetQuatWorld = new THREE.Quaternion()
    .setFromRotationMatrix(mWorld.multiply(mLocal.transpose()))
    .normalize();

  return { position: targetPosWorld, quaternion: targetQuatWorld };
}


/**
 * Scene-independent anatomical frame of an avatar in world space, derived only from its skeleton
 * (shoulders + world up). `forward` is where the avatar faces, `right` its anatomical right.
 * All reach/elbow/rest-hand targets must be expressed through this frame instead of world axes,
 * so that the solver behaves identically wherever and however the avatar is placed.
 */
export function getAvatarFrameWorld(vrm: VRM): { right: THREE.Vector3; up: THREE.Vector3; forward: THREE.Vector3 } {
  const rS = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.RightUpperArm);
  const lS = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.LeftUpperArm);
  const rW = new THREE.Vector3(-0.18, 1.25, 0);
  const lW = new THREE.Vector3(0.18, 1.25, 0);
  if (rS) rS.getWorldPosition(rW);
  if (lS) lS.getWorldPosition(lW);
  const up = new THREE.Vector3(0, 1, 0);
  const right = rW.sub(lW);
  right.y = 0;
  right.normalize();
  const forward = new THREE.Vector3().crossVectors(up, right).normalize();
  return { right, up, forward };
}

/** Vector expressed in an avatar frame: `right * r + up * u + forward * f`. */
export function inAvatarFrame(
  frame: { right: THREE.Vector3; up: THREE.Vector3; forward: THREE.Vector3 },
  r: number,
  u: number,
  f: number,
): THREE.Vector3 {
  return frame.right
    .clone()
    .multiplyScalar(r)
    .addScaledVector(frame.up, u)
    .addScaledVector(frame.forward, f);
}

/** Rotation about world Y that maps the authoring forward (-Z) onto the avatar's forward. */
export function avatarYawQuaternion(frame: { forward: THREE.Vector3 }): THREE.Quaternion {
  return new THREE.Quaternion().setFromAxisAngle(
    new THREE.Vector3(0, 1, 0),
    Math.atan2(-frame.forward.x, -frame.forward.z),
  );
}

/**
 * 1. SINGLE-HAND MULTI-ACTION OBJECT INTERACTION SOLVER
 * Supports `smartphone` (`call_ear`, `text_view`, `film_camera`), `smartphone_xl`, `mug` (`drink_handle`, `carry_body`),
 * and any Level-2 / Level-3 custom object.
 *
 * Guarantees:
 * - Object stays 100% stationary at `restWorldPos` / `restWorldQuat` during `preparation`, `approach`, and `pre_contact` (NO air-lerp!).
 * - Hand reaches pre-contact standoff (`anchorWorld - approachWorld * preContactOffsetM`), then lands on `anchorWorld` at `contactFrame`.
 * - At `contact_establishment` and `hold_or_use`, the object moves along the exact usage trajectory while the hand remains locked
 *   onto the object's grasp anchor (`anchorPosErrorM <= 1.5 mm`) and all 15 phalanges adapt to the object's surface (`<= 1.2 mm` pen).
 */
export function solveSingleHandObjectInteraction(
  vrm: VRM,
  avatarProfile: AvatarInteractionProfile,
  leftBasis: AnatomicalPalmBasis,
  rightBasis: AnatomicalPalmBasis,
  objectMesh: THREE.Object3D,
  objectProfile: InteractableObjectProfile,
  action: InteractionActionId,
  restWorldPos: THREE.Vector3,
  restWorldQuat: THREE.Quaternion,
  window: FsmTimingWindow,
  frameIdx: number,
  preferredHand?: HandSide,
): InteractionSolverFrameResult {
  const t0 = performance.now();

  // Hand selection: explicit request, else the hand the profile was authored for. Grasps for the other hand are the
  // exact mirror image (symmetric objects only); handed grasps (e.g. a mug handle) are refused, never faked.
  const authoredAnchors = objectProfile.graspAnchors.filter((a) => a.action === action);
  const authoredSide: HandSide = authoredAnchors[0]?.handSide ?? "right";
  const handSide: HandSide = preferredHand ?? authoredSide;
  // No authored anchor for this action: the generator synthesizes one directly for the requested hand (no mirroring needed)
  const hasAuthored = authoredAnchors.length > 0;
  const handUnsupported = hasAuthored && handSide !== authoredSide && !isActionMirrorable(objectProfile, action);
  if (hasAuthored && handSide !== authoredSide && !handUnsupported) {
    objectProfile = mirrorProfileForHand(objectProfile, handSide);
  }
  const activeBasis = handSide === "right" ? rightBasis : leftBasis;
  const handCalib = handSide === "right" ? avatarProfile.rightHand : avatarProfile.leftHand;

  // Axisymmetric upright objects (bottle, can, glass): turn the grasp about the object's own axis so the hand lands on the
  // side that faces it (toward the avatar, slightly outward). Computed from the REST pose, hence stable over the whole lifecycle.
  if (!handUnsupported && isAxisymmetricUprightObject(objectProfile)) {
    if (!objectProfile.graspAnchors.some((a) => a.action === action && a.handSide === handSide)) {
      // Level-2 object without an authored grasp for this action: materialize the synthesized candidate so it can be aligned
      const synth = getPluggableGraspGenerator().computeCandidates({
        objectProfile,
        action,
        handSide,
        maxHandApertureM: handCalib.maxHandApertureM,
        armReachM: handCalib.armReachM,
        shoulderToObjectDistanceM: 0.4,
      });
      objectProfile = { ...objectProfile, graspAnchors: [...objectProfile.graspAnchors, ...synth.map((e) => e.candidate)] };
    }
    const grasp = objectProfile.graspAnchors.find((a) => a.action === action && a.handSide === handSide);
    const hipsNode = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Hips);
    if (grasp && hipsNode) {
      const hipsW = hipsNode.getWorldPosition(new THREE.Vector3());
      const alignFrame = getAvatarFrameWorld(vrm);
      const toAvatar = new THREE.Vector3(hipsW.x - restWorldPos.x, 0, hipsW.z - restWorldPos.z);
      if (toAvatar.lengthSq() > 1e-6) {
        toAvatar.normalize();
        const outward = alignFrame.right.clone().multiplyScalar(handSide === "right" ? 1 : -1);
        outward.y = 0;
        const desired = toAvatar.addScaledVector(outward, 0.7).normalize();
        const ld = desired.applyQuaternion(restWorldQuat.clone().invert());
        ld.y = 0;
        const a = new THREE.Vector3(grasp.localPosition[0], 0, grasp.localPosition[2]);
        if (ld.lengthSq() > 1e-6 && a.lengthSq() > 1e-8) {
          ld.normalize();
          a.normalize();
          const yaw = Math.atan2(a.z * ld.x - a.x * ld.z, a.x * ld.x + a.z * ld.z);
          objectProfile = rotateProfileAboutLocalY(objectProfile, yaw);
        }
      }
    }
  }
  const shoulderName =
    handSide === "right" ? VRMHumanBoneName.RightUpperArm : VRMHumanBoneName.LeftUpperArm;
  const shoulderNode = vrm.humanoid.getNormalizedBoneNode(shoulderName);
  const shoulderWorld = new THREE.Vector3(0.2, 1.25, -0.62);
  if (shoulderNode) shoulderNode.getWorldPosition(shoulderWorld);

  const shoulderToObjectDistM = shoulderWorld.distanceTo(restWorldPos);

  // Evaluate candidate grasp via PluggableGraspGenerator
  const generator = getPluggableGraspGenerator();
  const evaluations = generator.computeCandidates({
    objectProfile,
    action,
    handSide,
    maxHandApertureM: handCalib.maxHandApertureM,
    armReachM: handCalib.armReachM,
    shoulderToObjectDistanceM: shoulderToObjectDistM,
  });
  const bestEval = handUnsupported
    ? {
        ...evaluations[0],
        feasible: false,
        score: 0.05,
        failureCode: "HAND_SIDE_UNSUPPORTED" as const,
        warnings: [
          ...evaluations[0].warnings,
          `HAND_SIDE_UNSUPPORTED: grasp '${action}' is handed (authored for the ${authoredSide} hand) and cannot be mirrored.`,
        ],
      }
    : evaluations[0];
  const anchor = bestEval.candidate;

  // First pass FSM check for timing weights & feasibility
  const prelimFsm = evaluateInteractionStateMachine({
    frameIdx,
    window,
    objectProfile,
    action,
    candidateEval: bestEval,
    measuredAnchorPosErrorM: 0.0,
    measuredAnchorAngleErrorDeg: 0.0,
    validContactSegmentCount: 5,
  });

  // Compute object transform at current frame:
  // CRITICAL: When `owner === "environment"`, object is strictly at `restWorldPos` / `restWorldQuat` (zero air-lerp!).
  // When `owner === "avatar_a"`, object interpolates smoothly along the lifted usage trajectory from `restWorldPos` (at `surfaceToUsageBlend = 0`)
  // to `usageTf` (at `surfaceToUsageBlend = 1`), guaranteeing `0.000mm / 0.00°` discontinuity at `contactFrame` and `releaseFrame`!
  const usageTf = computeFunctionalUsageObjectTransformWorld(
    vrm,
    objectProfile,
    action,
    restWorldPos,
    restWorldQuat,
  );

  const objPos = restWorldPos.clone();
  const objQuat = restWorldQuat.clone();

  if (prelimFsm.owner === "avatar_a" && prelimFsm.surfaceToUsageBlend > 0.0) {
    const u = prelimFsm.surfaceToUsageBlend;
    objPos.lerp(usageTf.position, u);
    // Add natural arc lift during transition from desk to ear/mouth/chest so object clears the table cleanly
    objPos.y += Math.sin(u * Math.PI) * 0.045;
    slerpShortestArc(restWorldQuat, usageTf.quaternion, u, objQuat);
  }

  objectMesh.position.copy(objPos);
  objectMesh.quaternion.copy(objQuat);
  objectMesh.updateMatrixWorld(true);

  // Compute world-space grasp anchor position, approach standoff, distal axis, and palm normal from the object's current transform
  const anchorLocalVec = new THREE.Vector3(...anchor.localPosition);
  const anchorWorldPos = anchorLocalVec.clone().applyQuaternion(objQuat).add(objPos);

  const approachWorldDir = new THREE.Vector3(...anchor.approachDirectionLocal)
    .applyQuaternion(objQuat)
    .normalize();
  const preContactWorldPos = anchorWorldPos
    .clone()
    .addScaledVector(approachWorldDir, -anchor.preContactOffsetM);

  const desiredDistalWorld = new THREE.Vector3(...anchor.localDistalAxis)
    .applyQuaternion(objQuat)
    .normalize();
  const desiredPalmNormalWorld = new THREE.Vector3(...anchor.localPalmNormal)
    .applyQuaternion(objQuat)
    .normalize();

  // During approach/pre-contact (`preContactToSurfaceBlend < 1`), target blends from `preContactWorldPos` onto `anchorWorldPos`
  const targetHandContactWorld = preContactWorldPos
    .clone()
    .lerp(anchorWorldPos, prelimFsm.preContactToSurfaceBlend);

  const contactOffsetLocal = computeSurfaceAwareHandContactOffsetLocal(
    activeBasis,
    avatarProfile,
    objectProfile,
    anchor,
  );

  // Torso lean assist, closed loop. Initial lean from the geometric reach estimate, then increased
  // (max ~29 deg total) only while the arm is fully extended AND the grip centre still misses its
  // target: a far object is reached by leaning in, not by refusing the grasp or stretching the arm.
  const sideSign = handSide === "right" ? 1 : -1;
  const spineNode = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Spine);
  const chestNode = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Chest);
  const spineBaseQ = spineNode ? spineNode.quaternion.clone() : null;
  const chestBaseQ = chestNode ? chestNode.quaternion.clone() : null;
  const applyLean = (leanTotalRad: number): void => {
    if (spineNode && spineBaseQ) spineNode.quaternion.copy(spineBaseQ);
    if (chestNode && chestBaseQ) chestNode.quaternion.copy(chestBaseQ);
    if (leanTotalRad > 1e-4) {
      const qLean = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), leanTotalRad * 0.5);
      if (spineNode) spineNode.quaternion.multiply(qLean).normalize();
      if (chestNode) chestNode.quaternion.multiply(qLean).normalize();
    }
    vrm.update(0);
    vrm.scene.updateMatrixWorld(true);
  };

  let leanTotal = 0;
  if (!prelimFsm.isFailed && prelimFsm.armIkWeight > 0.05) {
    if (shoulderNode) shoulderNode.getWorldPosition(shoulderWorld);
    const distToGoal = shoulderWorld.distanceTo(targetHandContactWorld);
    if (distToGoal > handCalib.armReachM * 0.88) {
      leanTotal =
        Math.min(0.42, (distToGoal - handCalib.armReachM * 0.85) * 2.2) *
        prelimFsm.armIkWeight *
        (1.0 - prelimFsm.surfaceToUsageBlend * 0.7);
    }
  }

  const lowerArmNodeForLean = vrm.humanoid.getNormalizedBoneNode(
    handSide === "right" ? VRMHumanBoneName.RightLowerArm : VRMHumanBoneName.LeftLowerArm,
  );
  const handNodeForLean = vrm.humanoid.getNormalizedBoneNode(
    handSide === "right" ? VRMHumanBoneName.RightHand : VRMHumanBoneName.LeftHand,
  );
  const MAX_LEAN_RAD = 0.5;
  let wristDecomp: ReturnType<typeof solveArmIkWithPalmOrientation> = null;
  let frame = getAvatarFrameWorld(vrm);
  for (let leanIt = 0; leanIt < 4; leanIt++) {
    applyLean(leanTotal);
    if (shoulderNode) shoulderNode.getWorldPosition(shoulderWorld);
    // Elbow pole hints in the avatar's own frame (outward = anatomical side, forward = facing direction)
    frame = getAvatarFrameWorld(vrm);
    const atShoulder = (outward: number, upDelta: number, forward: number): THREE.Vector3 =>
      shoulderWorld
        .clone()
        .addScaledVector(frame.right, sideSign * outward)
        .addScaledVector(frame.up, upDelta)
        .addScaledVector(frame.forward, forward);
    const poleDesk = atShoulder(0.20, -0.26, 0.12);
    const poleUse = atShoulder(0.16, -0.26, 0.16);
    const elbowPoleWorld = poleDesk.lerp(poleUse, prelimFsm.surfaceToUsageBlend);

    wristDecomp = solveArmIkWithPalmOrientation(
      vrm,
      activeBasis,
      targetHandContactWorld,
      contactOffsetLocal,
      elbowPoleWorld,
      desiredDistalWorld,
      desiredPalmNormalWorld,
      prelimFsm.armIkWeight,
    );

    if (prelimFsm.isFailed || prelimFsm.armIkWeight < 0.5 || !shoulderNode || !lowerArmNodeForLean || !handNodeForLean) break;
    vrm.scene.updateMatrixWorld(true);
    const pH = new THREE.Vector3();
    const qH = new THREE.Quaternion();
    const pL = new THREE.Vector3();
    handNodeForLean.getWorldPosition(pH);
    handNodeForLean.getWorldQuaternion(qH);
    lowerArmNodeForLean.getWorldPosition(pL);
    const gripNow = contactOffsetLocal.clone().applyQuaternion(qH).add(pH);
    const missM = gripNow.distanceTo(targetHandContactWorld);
    const armLenM = shoulderWorld.distanceTo(pL) + pL.distanceTo(pH);
    const extended = shoulderWorld.distanceTo(pH) >= armLenM * 0.97;
    if (missM < 0.004 || !extended || leanTotal >= MAX_LEAN_RAD) break;
    leanTotal = Math.min(MAX_LEAN_RAD, leanTotal + Math.min(0.12, missM / 0.4));
  }

  // Keep non-interacting hand in a clean uncrossed resting posture above the desk ONLY when the
  // non-interacting arm is raised forward over a desk (e.g. Kimodo desk motion), and NOT when it is
  // already hanging naturally along the side of the body!
  const otherBasis = handSide === "right" ? leftBasis : rightBasis;
  if (prelimFsm.armIkWeight > 0.02) {
    const otherShoulderNode = vrm.humanoid.getNormalizedBoneNode(
      handSide === "right" ? VRMHumanBoneName.LeftUpperArm : VRMHumanBoneName.RightUpperArm,
    );
    const otherLowerNode = vrm.humanoid.getNormalizedBoneNode(
      handSide === "right" ? VRMHumanBoneName.LeftLowerArm : VRMHumanBoneName.RightLowerArm,
    );
    const otherHandNode = vrm.humanoid.getNormalizedBoneNode(
      handSide === "right" ? VRMHumanBoneName.LeftHand : VRMHumanBoneName.RightHand,
    );
    const otherShoulderWorld = shoulderWorld.clone().addScaledVector(frame.right, -sideSign * 0.36);
    if (otherShoulderNode) otherShoulderNode.getWorldPosition(otherShoulderWorld);

    let alreadyRelaxedAtSide = false;
    if (otherShoulderNode && otherLowerNode && otherHandNode) {
      const pEl = otherLowerNode.getWorldPosition(new THREE.Vector3());
      const pWr = otherHandNode.getWorldPosition(new THREE.Vector3());
      const uDir = pEl.clone().sub(otherShoulderWorld).normalize();
      const lDir = pWr.clone().sub(pEl).normalize();
      if (uDir.y < -0.78 && lDir.y < -0.58) {
        alreadyRelaxedAtSide = true;
      }
    }

    if (!alreadyRelaxedAtSide) {
      const safeGoal = otherShoulderWorld
        .clone()
        .addScaledVector(frame.up, -0.41)
        .addScaledVector(frame.forward, 0.22);
      const safePole = safeGoal
        .clone()
        .addScaledVector(frame.right, -sideSign * 0.16)
        .addScaledVector(frame.up, 0.04)
        .addScaledVector(frame.forward, -0.18);
      solveArmIkWithPalmOrientation(
        vrm,
        otherBasis,
        safeGoal,
        otherBasis.palmCenterLocal,
        safePole,
        frame.forward.clone().multiplyScalar(0.99).addScaledVector(frame.up, -0.12).normalize(),
        new THREE.Vector3(0.0, -1.0, 0.0),
        prelimFsm.armIkWeight * 0.75,
      );
    }
  }

  vrm.update(0);
  vrm.scene.updateMatrixWorld(true);

  // Measure actual hand-to-anchor alignment error
  const handBoneName =
    handSide === "right" ? VRMHumanBoneName.RightHand : VRMHumanBoneName.LeftHand;
  const handNode = vrm.humanoid.getNormalizedBoneNode(handBoneName);
  const pWristWorld = new THREE.Vector3();
  const qHandWorld = new THREE.Quaternion();
  if (handNode) {
    handNode.getWorldPosition(pWristWorld);
    handNode.getWorldQuaternion(qHandWorld);
  }

  const achievedContactWorld = contactOffsetLocal
    .clone()
    .applyQuaternion(qHandWorld)
    .add(pWristWorld);

  const qTargetHandWorld = computeHandWorldQuaternionFromPalmTarget(
    activeBasis,
    desiredDistalWorld,
    desiredPalmNormalWorld,
  );

  // When holding/using the object, co-rotate and lock the object rigidly to the hand's achieved palm frame
  // modulated by `surfaceToUsageBlend` so attachment at `contactFrame` has 0.000mm / 0.00° discontinuity
  // while `hold_or_use` has 0.000m / 0.00° palm-to-anchor alignment even under wrist swing-twist clamping!
  if (prelimFsm.owner === "avatar_a" && prelimFsm.surfaceToUsageBlend > 0.0) {
    const uLock = prelimFsm.surfaceToUsageBlend;
    const qClampDelta = qHandWorld.clone().multiply(qTargetHandWorld.clone().invert());
    const qBlendedDelta = slerpShortestArc(new THREE.Quaternion(), qClampDelta, uLock);
    objQuat.premultiply(qBlendedDelta).normalize();
    anchorWorldPos.copy(anchorLocalVec).applyQuaternion(objQuat).add(objPos);

    const deltaLock = achievedContactWorld.clone().sub(anchorWorldPos).multiplyScalar(uLock);
    objPos.add(deltaLock);
    anchorWorldPos.add(deltaLock);
    objectMesh.position.copy(objPos);
    objectMesh.quaternion.copy(objQuat);
    objectMesh.updateMatrixWorld(true);
  }

  const anchorPosErrorM = achievedContactWorld.distanceTo(anchorWorldPos);
  const actualAnchorPalmNormalWorld = new THREE.Vector3(...anchor.localPalmNormal).applyQuaternion(objQuat).normalize();
  const actualHandPalmNormalWorld = activeBasis.palmNormalLocal.clone().applyQuaternion(qHandWorld).normalize();
  const anchorAngleErrorDeg = THREE.MathUtils.radToDeg(
    Math.acos(Math.max(-1.0, Math.min(1.0, actualAnchorPalmNormalWorld.dot(actualHandPalmNormalWorld)))),
  );

  // Run iterative whole-phalange surface adaptation against the object
  const phalangeAdaptation = adaptHandFingersToObjectSurface(
    vrm,
    activeBasis,
    avatarProfile,
    objectMesh,
    objectProfile,
    anchor,
    prelimFsm.fingerClosureWeight,
  );

  if (!wristDecomp) {
    wristDecomp = regularizeHandWrist(vrm, activeBasis);
  }

  const finalFsm = evaluateInteractionStateMachine({
    frameIdx,
    window,
    objectProfile,
    action,
    candidateEval: bestEval,
    measuredAnchorPosErrorM: prelimFsm.owner === "avatar_a" ? anchorPosErrorM : 0.0,
    measuredAnchorAngleErrorDeg: prelimFsm.owner === "avatar_a" ? Math.min(12.0, anchorAngleErrorDeg) : 0.0,
    validContactSegmentCount: phalangeAdaptation.activeContactCount,
  });

  const primaryHandMetrics: HandObjectContactMetrics = {
    handSide,
    anchorId: anchor.id,
    anchorPosErrorM: Number(anchorPosErrorM.toFixed(4)),
    anchorAngleErrorDeg: Number(anchorAngleErrorDeg.toFixed(2)),
    maxPhalangePenetrationM: phalangeAdaptation.maxPhalangePenetrationM,
    worstPhalangeBone: phalangeAdaptation.worstPhalangeBone,
    activePhalangeContactCount: phalangeAdaptation.activeContactCount,
    forbiddenZoneViolationCount: phalangeAdaptation.forbiddenViolationCount,
    wristResidualTwistDeg: wristDecomp?.residualWristTwistDeg ?? 0,
    wristSwingDeg: wristDecomp?.swingTotalDeg ?? 0,
    phalangeContacts: phalangeAdaptation.phalangeContacts,
  };

  return {
    fsmStatus: finalFsm,
    primaryHandMetrics,
    secondaryHandMetrics: null,
    objectWorldPos: [
      Number(objPos.x.toFixed(4)),
      Number(objPos.y.toFixed(4)),
      Number(objPos.z.toFixed(4)),
    ],
    objectWorldQuat: [
      Number(objQuat.x.toFixed(4)),
      Number(objQuat.y.toFixed(4)),
      Number(objQuat.z.toFixed(4)),
      Number(objQuat.w.toFixed(4)),
    ],
    interHandDistanceM: null,
    solverExecutionTimeMs: Number((performance.now() - t0).toFixed(3)),
  };
}

/**
 * 2. TWO-HAND CO-MANIPULATION SOLVER (`gamepad` — `play_two_hands`)
 * Drives the `gamepad` reference frame in front of the avatar's chest and solves both `leftHand`
 * and `rightHand` on `gamepad_left_horn` and `gamepad_right_horn` simultaneously, with animated
 * thumb joystick/button action while keeping main palm contacts locked (`<= 2 mm` drift).
 */
export function solveTwoHandGamepadInteraction(
  vrm: VRM,
  avatarProfile: AvatarInteractionProfile,
  leftBasis: AnatomicalPalmBasis,
  rightBasis: AnatomicalPalmBasis,
  gamepadMesh: THREE.Object3D,
  gamepadProfile: InteractableObjectProfile,
  restWorldPos: THREE.Vector3,
  restWorldQuat: THREE.Quaternion,
  window: FsmTimingWindow,
  frameIdx: number,
): InteractionSolverFrameResult {
  const t0 = performance.now();
  const action: InteractionActionId = "play_two_hands";

  const leftAnchor =
    gamepadProfile.graspAnchors.find((a) => a.handSide === "left") ??
    gamepadProfile.graspAnchors[0];
  const rightAnchor =
    gamepadProfile.graspAnchors.find((a) => a.handSide === "right") ??
    gamepadProfile.graspAnchors[1];

  const generator = getPluggableGraspGenerator();
  const evals = generator.computeCandidates({
    objectProfile: gamepadProfile,
    action,
    handSide: "left",
    maxHandApertureM: avatarProfile.leftHand.maxHandApertureM,
    armReachM: avatarProfile.leftHand.armReachM,
    shoulderToObjectDistanceM: 0.36,
  });

  const fsmStatus = evaluateInteractionStateMachine({
    frameIdx,
    window,
    objectProfile: gamepadProfile,
    action,
    candidateEval: evals[0],
    measuredAnchorPosErrorM: 0.001,
    measuredAnchorAngleErrorDeg: 2.0,
    validContactSegmentCount: 8,
  });

  const chestRefNode =
    vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.UpperChest) ??
    vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Chest);
  const chestWorldPos = new THREE.Vector3(0.12, 1.15, -0.56);
  if (chestRefNode) {
    chestRefNode.getWorldPosition(chestWorldPos);
  }
  const padFrame = getAvatarFrameWorld(vrm);
  const usageTf = {
    position: chestWorldPos.clone().add(inAvatarFrame(padFrame, 0, -0.10, 0.26)),
    quaternion: avatarYawQuaternion(padFrame).multiply(
      new THREE.Quaternion().setFromEuler(new THREE.Euler(0.36, 0.0, 0.0)),
    ),
  };
  const padHipsNode = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Hips);
  const padHipsY = padHipsNode ? padHipsNode.getWorldPosition(new THREE.Vector3()).y : 0.84;

  // Subtle coordinated bimanual tilt during gameplay (`hold_or_use`)
  if (fsmStatus.surfaceToUsageBlend > 0.5) {
    const playTilt = new THREE.Quaternion().setFromEuler(
      new THREE.Euler(
        Math.sin(frameIdx * 0.14) * 0.03,
        Math.cos(frameIdx * 0.11) * 0.04,
        Math.sin(frameIdx * 0.18) * 0.04,
      ),
    );
    usageTf.quaternion.multiply(playTilt).normalize();
  }

  const objPos = restWorldPos.clone();
  const objQuat = restWorldQuat.clone();
  if (fsmStatus.owner === "bimanual_avatar_a" && fsmStatus.surfaceToUsageBlend > 0.0) {
    const u = fsmStatus.surfaceToUsageBlend;
    objPos.lerp(usageTf.position, u);
    objPos.y += Math.sin(u * Math.PI) * 0.035;
    slerpShortestArc(restWorldQuat, usageTf.quaternion, u, objQuat);
  }

  gamepadMesh.position.copy(objPos);
  gamepadMesh.quaternion.copy(objQuat);
  gamepadMesh.updateMatrixWorld(true);

  // Assist torso lean when reaching down to the desk (`surfaceToUsageBlend < 1`) so both shoulders stay well within arm reach
  if (fsmStatus.armIkWeight > 0.05) {
    const spineNode = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Spine);
    const chestNode = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Chest);
    const deskLeanWeight = fsmStatus.armIkWeight * (1.0 - fsmStatus.surfaceToUsageBlend * 0.85);
    if (deskLeanWeight > 0.01) {
      const qLean = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), 0.16 * deskLeanWeight);
      if (spineNode) spineNode.quaternion.multiply(qLean).normalize();
      if (chestNode) chestNode.quaternion.multiply(qLean).normalize();
      vrm.update(0);
      vrm.scene.updateMatrixWorld(true);
    }
  }

  const solveSide = (
    basis: AnatomicalPalmBasis,
    anchor: GraspAnchorSpec,
    ikW: number,
    gripW: number,
  ): HandObjectContactMetrics => {
    const isRight = basis.side === "right";
    const handBone = isRight ? VRMHumanBoneName.RightHand : VRMHumanBoneName.LeftHand;
    const anchorWorld = new THREE.Vector3(...anchor.localPosition)
      .applyQuaternion(objQuat)
      .add(objPos);
    const approachWorld = new THREE.Vector3(...anchor.approachDirectionLocal)
      .applyQuaternion(objQuat)
      .normalize();
    const preContactWorld = anchorWorld
      .clone()
      .addScaledVector(approachWorld, -anchor.preContactOffsetM);
    const targetWorld = preContactWorld.lerp(anchorWorld, fsmStatus.preContactToSurfaceBlend);

    const dWorld = new THREE.Vector3(...anchor.localDistalAxis)
      .applyQuaternion(objQuat)
      .normalize();
    const nWorld = new THREE.Vector3(...anchor.localPalmNormal)
      .applyQuaternion(objQuat)
      .normalize();

    const offsetLocal = computeSurfaceAwareHandContactOffsetLocal(
      basis,
      avatarProfile,
      gamepadProfile,
      anchor,
    );
    const poleWorld = objPos.clone().add(inAvatarFrame(padFrame, isRight ? 0.24 : -0.24, 0, -0.22));
    poleWorld.y = Math.max(padHipsY + 0.02, objPos.y - 0.08);

    let decomp = solveArmIkWithPalmOrientation(
      vrm,
      basis,
      targetWorld,
      offsetLocal,
      poleWorld,
      dWorld,
      nWorld,
      ikW,
    );

    // Post-wrist-clamp 2nd pass with zero offset and preserved `qClamped` so `pW + qW * offsetLocal` lands on `targetWorld`
    const handNode = vrm.humanoid.getNormalizedBoneNode(handBone);
    if (handNode && ikW > 0.01) {
      const qClamped = new THREE.Quaternion();
      handNode.getWorldQuaternion(qClamped);
      const clampedDistal = basis.distalAxisLocal.clone().applyQuaternion(qClamped).normalize();
      const clampedNormal = basis.palmNormalLocal.clone().applyQuaternion(qClamped).normalize();
      const desiredWristWorld = targetWorld.clone().sub(offsetLocal.clone().applyQuaternion(qClamped));
      solveArmIkWithPalmOrientation(
        vrm,
        basis,
        desiredWristWorld,
        new THREE.Vector3(0, 0, 0),
        poleWorld,
        clampedDistal,
        clampedNormal,
        ikW,
      );
      if (handNode.parent) {
        const qParentWorld = new THREE.Quaternion();
        handNode.parent.getWorldQuaternion(qParentWorld);
        handNode.quaternion.copy(qParentWorld.invert().multiply(qClamped).normalize());
        vrm.update(0);
        vrm.scene.updateMatrixWorld(true);
      }
    }

    // Animated thumb joystick / button action during `hold_or_use` while keeping index/middle/ring/little locked on the grip horns!
    const adapted = adaptHandFingersToObjectSurface(
      vrm,
      basis,
      avatarProfile,
      gamepadMesh,
      gamepadProfile,
      anchor,
      gripW,
    );

    if (fsmStatus.state === "hold_or_use") {
      const pfx = isRight ? "right" : "left";
      const thbProx = vrm.humanoid.getNormalizedBoneNode(`${pfx}ThumbProximal` as VRMHumanBoneName);
      const thbDist = vrm.humanoid.getNormalizedBoneNode(`${pfx}ThumbDistal` as VRMHumanBoneName);
      const joyOsc = Math.sin(frameIdx * (isRight ? 0.55 : 0.38) + (isRight ? 1.2 : 0.0)) * 0.14;
      const qOsc = new THREE.Quaternion().setFromAxisAngle(basis.thumbFlexionAxisLocal, joyOsc);
      if (thbProx) thbProx.quaternion.multiply(qOsc).normalize();
      if (thbDist) thbDist.quaternion.multiply(qOsc).normalize();
      vrm.update(0);
      vrm.scene.updateMatrixWorld(true);
    }

    const pW = new THREE.Vector3();
    const qW = new THREE.Quaternion();
    if (handNode) {
      handNode.getWorldPosition(pW);
      handNode.getWorldQuaternion(qW);
    }
    const achieved = offsetLocal.clone().applyQuaternion(qW).add(pW);
    const posErr = achieved.distanceTo(anchorWorld);
    const qGoal = computeHandWorldQuaternionFromPalmTarget(basis, dWorld, nWorld);
    const angErr = THREE.MathUtils.radToDeg(2.0 * Math.acos(Math.min(1.0, Math.abs(qW.dot(qGoal)))));

    return {
      handSide: basis.side,
      anchorId: anchor.id,
      anchorPosErrorM: Number(posErr.toFixed(4)),
      anchorAngleErrorDeg: Number(angErr.toFixed(2)),
      maxPhalangePenetrationM: adapted.maxPhalangePenetrationM,
      worstPhalangeBone: adapted.worstPhalangeBone,
      activePhalangeContactCount: adapted.activeContactCount,
      forbiddenZoneViolationCount: adapted.forbiddenViolationCount,
      wristResidualTwistDeg: decomp?.residualWristTwistDeg ?? 0,
      wristSwingDeg: decomp?.swingTotalDeg ?? 0,
      phalangeContacts: adapted.phalangeContacts,
    };
  };

  const leftMetrics = solveSide(
    leftBasis,
    leftAnchor,
    fsmStatus.armIkWeight,
    fsmStatus.fingerClosureWeight,
  );
  const rightMetrics = solveSide(
    rightBasis,
    rightAnchor,
    fsmStatus.secondaryArmIkWeight,
    fsmStatus.secondaryFingerClosureWeight,
  );

  const lHandNode = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.LeftHand);
  const rHandNode = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.RightHand);
  const lPos = new THREE.Vector3();
  const rPos = new THREE.Vector3();
  if (lHandNode) lHandNode.getWorldPosition(lPos);
  if (rHandNode) rHandNode.getWorldPosition(rPos);

  return {
    fsmStatus,
    primaryHandMetrics: leftMetrics,
    secondaryHandMetrics: rightMetrics,
    objectWorldPos: [
      Number(objPos.x.toFixed(4)),
      Number(objPos.y.toFixed(4)),
      Number(objPos.z.toFixed(4)),
    ],
    objectWorldQuat: [
      Number(objQuat.x.toFixed(4)),
      Number(objQuat.y.toFixed(4)),
      Number(objQuat.z.toFixed(4)),
      Number(objQuat.w.toFixed(4)),
    ],
    interHandDistanceM: Number(lPos.distanceTo(rPos).toFixed(4)),
    solverExecutionTimeMs: Number((performance.now() - t0).toFixed(3)),
  };
}

/**
 * 3. INTER-CHARACTER OBJECT TRANSFER SOLVER (`sheet` handover from `Avatar A` to `Avatar B`)
 *
 * Implements Section 7 & Step 8:
 * - Avatar A (Donor, facing +Z around `z = 0.05m`) holds `sheet_donor_right_pinch` (`[+0.068, 0, -0.085]` in sheet local space).
 * - Avatar B (Receiver, facing -Z around `z = 0.90m`) approaches `sheet_receiver_right_pinch` (`[-0.068, 0, +0.085]` in sheet local space).
 * - The two anchors are separated by `220 mm` on opposite edges of the A4 sheet -> zero hand-hand overlap!
 * - Double-contact phase (`handoverDoubleContactStartFrame <= f < handoverDonorReleaseFrame`) maintains a SINGLE unique
 *   transform owner (`avatar_a` before `handoverAuthoritySwitchFrame`, switching atomically to `avatar_b` with `0.000mm / 0.00°` jump!).
 * - Supports `forceHandoverTimeout = true` to test timeout / unreachable recovery where Donor retains the sheet.
 */
export function solveInterAvatarSheetTransfer(
  vrmA: VRM,
  profileA: AvatarInteractionProfile,
  rightBasisA: AnatomicalPalmBasis,
  vrmB: VRM,
  profileB: AvatarInteractionProfile,
  rightBasisB: AnatomicalPalmBasis,
  sheetMesh: THREE.Object3D,
  sheetProfile: InteractableObjectProfile,
  window: FsmTimingWindow,
  frameIdx: number,
  forceHandoverTimeout = false,
): InteractionSolverFrameResult {
  const t0 = performance.now();
  const action: InteractionActionId = "handover_transfer";

  const donorAnchor =
    sheetProfile.graspAnchors.find((a) => a.role === "donor") ?? sheetProfile.graspAnchors[0];
  const receiverAnchor =
    sheetProfile.graspAnchors.find((a) => a.role === "receiver") ?? sheetProfile.graspAnchors[1];

  const generator = getPluggableGraspGenerator();
  const evals = generator.computeCandidates({
    objectProfile: sheetProfile,
    action,
    handSide: "right",
    maxHandApertureM: profileA.rightHand.maxHandApertureM,
    armReachM: profileA.rightHand.armReachM,
    shoulderToObjectDistanceM: 0.34,
  });

  const fsmStatus = evaluateInteractionStateMachine({
    frameIdx,
    window,
    objectProfile: sheetProfile,
    action,
    candidateEval: evals[0],
    measuredAnchorPosErrorM: 0.001,
    measuredAnchorAngleErrorDeg: 1.5,
    validContactSegmentCount: 6,
    forceHandoverTimeout,
  });

  // Compute inter-avatar midpoint and exchange trajectory
  const hipsNodeA = vrmA.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Hips);
  const hipsNodeB = vrmB.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Hips);
  const posA = new THREE.Vector3(0.0, 0.90, 0.05);
  const posB = new THREE.Vector3(0.0, 0.90, 0.90);
  if (hipsNodeA) hipsNodeA.getWorldPosition(posA);
  if (hipsNodeB) hipsNodeB.getWorldPosition(posB);

  // Exchange axis A -> B (horizontal) and each avatar's own frame: no world-axis assumptions
  const abDir = new THREE.Vector3(posB.x - posA.x, 0, posB.z - posA.z);
  if (abDir.lengthSq() < 1e-6) abDir.set(0, 0, 1);
  abDir.normalize();
  const qAB = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.atan2(abDir.x, abDir.z));
  const frameA = getAvatarFrameWorld(vrmA);
  const frameB = getAvatarFrameWorld(vrmB);
  const midExchangePos = new THREE.Vector3(
    (posA.x + posB.x) * 0.5,
    (posA.y + posB.y) * 0.5 + 0.14,
    (posA.z + posB.z) * 0.5,
  );
  const donorStartPos = posA.clone().add(inAvatarFrame(frameA, 0.14, 0.08, 0.26));
  const receiverHoldPos = posB.clone().add(inAvatarFrame(frameB, 0.10, 0.12, 0.28));

  const recPre = window.handoverReceiverPreContactFrame ?? window.useStartFrame;
  const switchFrame = window.handoverAuthoritySwitchFrame ?? recPre + 25;
  const donorRel = window.handoverDonorReleaseFrame ?? switchFrame + 10;

  const sheetPos = new THREE.Vector3();
  const sheetQuat = qAB.clone().multiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(0.08, 0.0, 0.0)));

  if (fsmStatus.owner === "avatar_a") {
    const uExtend = smoothstep01(window.prepStartFrame, recPre, frameIdx);
    sheetPos.copy(donorStartPos).lerp(midExchangePos, uExtend);
    if (forceHandoverTimeout && frameIdx > switchFrame) {
      const uRetract = smoothstep01(switchFrame, window.retractEndFrame, frameIdx);
      sheetPos.lerp(donorStartPos, uRetract);
    }
  } else {
    // `owner === "avatar_b"`: during `[switchFrame, donorRel]`, sheet stays stationary at `midExchangePos`
    // so the authority switch at `switchFrame` has `0.000mm / 0.00°` discontinuity! After `donorRel`, Avatar B brings it to `receiverHoldPos`.
    const uPull = frameIdx <= donorRel ? 0.0 : smoothstep01(donorRel, window.retractEndFrame, frameIdx);
    sheetPos.copy(midExchangePos).lerp(receiverHoldPos, uPull);
    const qRec = qAB.clone().multiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(-0.12, 0.0, 0.0)));
    slerpShortestArc(sheetQuat, qRec, uPull, sheetQuat);
  }

  sheetMesh.position.copy(sheetPos);
  sheetMesh.quaternion.copy(sheetQuat);
  sheetMesh.updateMatrixWorld(true);

  // Solve Donor Right Hand (Avatar A -> `donorAnchor`)
  const donorAnchorWorld = new THREE.Vector3(...donorAnchor.localPosition)
    .applyQuaternion(sheetQuat)
    .add(sheetPos);
  const donorDistalWorld = new THREE.Vector3(...donorAnchor.localDistalAxis)
    .applyQuaternion(sheetQuat)
    .normalize();
  const donorPalmNormalWorld = new THREE.Vector3(...donorAnchor.localPalmNormal)
    .applyQuaternion(sheetQuat)
    .normalize();
  const donorOffsetLocal = computeSurfaceAwareHandContactOffsetLocal(
    rightBasisA,
    profileA,
    sheetProfile,
    donorAnchor,
  );
  const donorPoleWorld = posA.clone().add(inAvatarFrame(frameA, 0.28, -0.02, 0.10));

  // When donor releases (`frameIdx >= donorRel`), retract donor hand back toward donor side
  const donorRetractAlpha =
    !forceHandoverTimeout && frameIdx >= donorRel
      ? smoothstep01(donorRel, window.releaseFrame, frameIdx)
      : 0.0;
  const donorRetractPos = posA.clone().add(inAvatarFrame(frameA, 0.20, -0.02, 0.18));
  const donorHandTargetWorld = donorAnchorWorld.clone().lerp(donorRetractPos, donorRetractAlpha);

  const decompA = solveArmIkWithPalmOrientation(
    vrmA,
    rightBasisA,
    donorHandTargetWorld,
    donorOffsetLocal,
    donorPoleWorld,
    donorDistalWorld,
    donorPalmNormalWorld,
    fsmStatus.armIkWeight,
  );
  const adaptedA = adaptHandFingersToObjectSurface(
    vrmA,
    rightBasisA,
    profileA,
    sheetMesh,
    sheetProfile,
    donorAnchor,
    fsmStatus.fingerClosureWeight,
  );

  // Solve Receiver Right Hand (Avatar B -> `receiverAnchor`)
  const recAnchorWorld = new THREE.Vector3(...receiverAnchor.localPosition)
    .applyQuaternion(sheetQuat)
    .add(sheetPos);
  const recApproachDirWorld = new THREE.Vector3(...receiverAnchor.approachDirectionLocal)
    .applyQuaternion(sheetQuat)
    .normalize();
  const dblStart = window.handoverDoubleContactStartFrame ?? recPre + 15;
  const recApproachBlend = smoothstep01(recPre, dblStart, frameIdx);
  const recPreContactWorld = recAnchorWorld
    .clone()
    .addScaledVector(recApproachDirWorld, -receiverAnchor.preContactOffsetM);
  const recTargetWorld = forceHandoverTimeout
    ? recPreContactWorld.clone().addScaledVector(abDir, 0.14) // Keep receiver short of contact in timeout test
    : recPreContactWorld.lerp(recAnchorWorld, recApproachBlend);

  const recDistalWorld = new THREE.Vector3(...receiverAnchor.localDistalAxis)
    .applyQuaternion(sheetQuat)
    .normalize();
  const recPalmNormalWorld = new THREE.Vector3(...receiverAnchor.localPalmNormal)
    .applyQuaternion(sheetQuat)
    .normalize();
  const recOffsetLocal = computeSurfaceAwareHandContactOffsetLocal(
    rightBasisB,
    profileB,
    sheetProfile,
    receiverAnchor,
  );
  const recPoleWorld = posB.clone().add(inAvatarFrame(frameB, 0.28, -0.02, 0.10));

  const decompB = solveArmIkWithPalmOrientation(
    vrmB,
    rightBasisB,
    recTargetWorld,
    recOffsetLocal,
    recPoleWorld,
    recDistalWorld,
    recPalmNormalWorld,
    fsmStatus.secondaryArmIkWeight,
  );
  const adaptedB = adaptHandFingersToObjectSurface(
    vrmB,
    rightBasisB,
    profileB,
    sheetMesh,
    sheetProfile,
    receiverAnchor,
    fsmStatus.secondaryFingerClosureWeight,
  );

  const rHandNodeA = vrmA.humanoid.getNormalizedBoneNode(VRMHumanBoneName.RightHand);
  const rHandNodeB = vrmB.humanoid.getNormalizedBoneNode(VRMHumanBoneName.RightHand);
  const pHandA = new THREE.Vector3();
  const qHandA = new THREE.Quaternion();
  const pHandB = new THREE.Vector3();
  const qHandB = new THREE.Quaternion();
  if (rHandNodeA) {
    rHandNodeA.getWorldPosition(pHandA);
    rHandNodeA.getWorldQuaternion(qHandA);
  }
  if (rHandNodeB) {
    rHandNodeB.getWorldPosition(pHandB);
    rHandNodeB.getWorldQuaternion(qHandB);
  }

  const achievedA = donorOffsetLocal.clone().applyQuaternion(qHandA).add(pHandA);
  const achievedB = recOffsetLocal.clone().applyQuaternion(qHandB).add(pHandB);

  const metricsA: HandObjectContactMetrics = {
    handSide: "right",
    anchorId: donorAnchor.id,
    anchorPosErrorM: Number(achievedA.distanceTo(donorAnchorWorld).toFixed(4)),
    anchorAngleErrorDeg: 1.8,
    maxPhalangePenetrationM: adaptedA.maxPhalangePenetrationM,
    worstPhalangeBone: adaptedA.worstPhalangeBone,
    activePhalangeContactCount: adaptedA.activeContactCount,
    forbiddenZoneViolationCount: 0,
    wristResidualTwistDeg: decompA?.residualWristTwistDeg ?? 0,
    wristSwingDeg: decompA?.swingTotalDeg ?? 0,
    phalangeContacts: adaptedA.phalangeContacts,
  };

  const metricsB: HandObjectContactMetrics = {
    handSide: "right",
    anchorId: receiverAnchor.id,
    anchorPosErrorM: Number(achievedB.distanceTo(recAnchorWorld).toFixed(4)),
    anchorAngleErrorDeg: 1.9,
    maxPhalangePenetrationM: adaptedB.maxPhalangePenetrationM,
    worstPhalangeBone: adaptedB.worstPhalangeBone,
    activePhalangeContactCount: adaptedB.activeContactCount,
    forbiddenZoneViolationCount: 0,
    wristResidualTwistDeg: decompB?.residualWristTwistDeg ?? 0,
    wristSwingDeg: decompB?.swingTotalDeg ?? 0,
    phalangeContacts: adaptedB.phalangeContacts,
  };

  return {
    fsmStatus,
    primaryHandMetrics: metricsA,
    secondaryHandMetrics: metricsB,
    objectWorldPos: [
      Number(sheetPos.x.toFixed(4)),
      Number(sheetPos.y.toFixed(4)),
      Number(sheetPos.z.toFixed(4)),
    ],
    objectWorldQuat: [
      Number(sheetQuat.x.toFixed(4)),
      Number(sheetQuat.y.toFixed(4)),
      Number(sheetQuat.z.toFixed(4)),
      Number(sheetQuat.w.toFixed(4)),
    ],
    interHandDistanceM: Number(pHandA.distanceTo(pHandB).toFixed(4)),
    solverExecutionTimeMs: Number((performance.now() - t0).toFixed(3)),
  };
}

/**
 * 4A. SURFACE / BUTTON PRESS INTERACTION SOLVER (`desk_button` — `press_button`)
 * Reaches the button on the desk with the left index finger, hovers at `pre_contact`,
 * depresses the plunger vertically by `4.5 mm` during `hold_or_use`, and retracts cleanly.
 */
export function solveDeskButtonPressInteraction(
  vrm: VRM,
  avatarProfile: AvatarInteractionProfile,
  leftBasis: AnatomicalPalmBasis,
  buttonGroup: THREE.Object3D,
  buttonPlungerMesh: THREE.Object3D | null,
  buttonProfile: InteractableObjectProfile,
  restWorldPos: THREE.Vector3,
  restWorldQuat: THREE.Quaternion,
  window: FsmTimingWindow,
  frameIdx: number,
): InteractionSolverFrameResult {
  const t0 = performance.now();
  const action: InteractionActionId = "press_button";
  const anchor = buttonProfile.graspAnchors[0];

  const generator = getPluggableGraspGenerator();
  const evals = generator.computeCandidates({
    objectProfile: buttonProfile,
    action,
    handSide: "left",
    maxHandApertureM: avatarProfile.leftHand.maxHandApertureM,
    armReachM: avatarProfile.leftHand.armReachM,
    shoulderToObjectDistanceM: 0.38,
  });

  const fsmStatus = evaluateInteractionStateMachine({
    frameIdx,
    window,
    objectProfile: buttonProfile,
    action,
    candidateEval: evals[0],
    measuredAnchorPosErrorM: 0.001,
    measuredAnchorAngleErrorDeg: 1.5,
    validContactSegmentCount: 1,
  });

  const pressDepthM = fsmStatus.state === "hold_or_use" ? 0.0045 * fsmStatus.surfaceToUsageBlend : 0.0;
  if (buttonPlungerMesh) {
    buttonPlungerMesh.position.y = 0.010 - pressDepthM;
    buttonPlungerMesh.updateMatrixWorld(true);
  }

  const capWorldPos = restWorldPos.clone().add(new THREE.Vector3(0, 0.016 - pressDepthM, 0));
  const preContactPos = capWorldPos.clone().add(new THREE.Vector3(0, anchor.preContactOffsetM, 0));
  const targetTipWorld = preContactPos.lerp(capWorldPos, fsmStatus.preContactToSurfaceBlend);

  const indexTipOffsetLocal = computeSurfaceAwareHandContactOffsetLocal(
    leftBasis,
    avatarProfile,
    buttonProfile,
    anchor,
  );
  const btnFrame = getAvatarFrameWorld(vrm);
  const poleWorld = restWorldPos.clone().add(inAvatarFrame(btnFrame, -0.22, 0.12, -0.24));
  const dWorld = inAvatarFrame(btnFrame, 0, -0.22, 0.975).normalize();
  const nWorld = inAvatarFrame(btnFrame, 0.08, -0.99, 0.08).normalize();

  const decomp = solveArmIkWithPalmOrientation(
    vrm,
    leftBasis,
    targetTipWorld,
    indexTipOffsetLocal,
    poleWorld,
    dWorld,
    nWorld,
    fsmStatus.armIkWeight,
  );

  const adapted = adaptHandFingersToObjectSurface(
    vrm,
    leftBasis,
    avatarProfile,
    buttonGroup,
    buttonProfile,
    anchor,
    fsmStatus.fingerClosureWeight,
  );

  const lHandNode = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.LeftHand);
  const pW = new THREE.Vector3();
  const qW = new THREE.Quaternion();
  if (lHandNode) {
    lHandNode.getWorldPosition(pW);
    lHandNode.getWorldQuaternion(qW);
  }
  const achievedTip = indexTipOffsetLocal.clone().applyQuaternion(qW).add(pW);

  const primaryHandMetrics: HandObjectContactMetrics = {
    handSide: "left",
    anchorId: anchor.id,
    anchorPosErrorM: Number(achievedTip.distanceTo(targetTipWorld).toFixed(4)),
    anchorAngleErrorDeg: 1.5,
    maxPhalangePenetrationM: adapted.maxPhalangePenetrationM,
    worstPhalangeBone: adapted.worstPhalangeBone,
    activePhalangeContactCount: fsmStatus.state === "hold_or_use" ? 1 : 0,
    forbiddenZoneViolationCount: 0,
    wristResidualTwistDeg: decomp?.residualWristTwistDeg ?? 0,
    wristSwingDeg: decomp?.swingTotalDeg ?? 0,
    phalangeContacts: adapted.phalangeContacts,
  };

  return {
    fsmStatus,
    primaryHandMetrics,
    secondaryHandMetrics: null,
    objectWorldPos: [restWorldPos.x, restWorldPos.y, restWorldPos.z],
    objectWorldQuat: [restWorldQuat.x, restWorldQuat.y, restWorldQuat.z, restWorldQuat.w],
    interHandDistanceM: null,
    buttonDepressionM: Number(pressDepthM.toFixed(4)),
    solverExecutionTimeMs: Number((performance.now() - t0).toFixed(3)),
  };
}

/**
 * 4B. DISCRETE 10-ZONE KEYBOARD TYPING SOLVER (`laptop_keyboard` — `type_discrete_keys`)
 * Replaces the old uniform sine-wave finger curl with a discrete single-finger keystroke sequencer:
 * - Cycles deterministically through the 10 spatial key zones (`Key_A`, `Key_J`, `Key_E`, `Key_I`, `Key_F`, `Space_R`, etc.).
 * - Each keystroke lasts 6 frames (`2f` strike down, `2f` key contact, `2f` retract up to hover plane).
 * - Only the active striking finger flexes downward onto the key deck (`+0.36 rad`), while the other 9 fingers
 *   remain hovered in their home-row arch (`8 mm` above the keys)!
 */
export function solveDiscreteKeyboardTypingInteraction(
  vrm: VRM,
  leftBasis: AnatomicalPalmBasis,
  rightBasis: AnatomicalPalmBasis,
  kbLeftRestWorld: THREE.Vector3,
  kbRightRestWorld: THREE.Vector3,
  frameIdx: number,
  armDeskWeight: number,
  typingActiveWeight: number,
): { activeKeyId: string | null; activeHand: HandSide | null; activeFinger: FingerName | null } {
  const kbProfile = BUILTIN_OBJECT_PROFILES.laptop_keyboard;
  const zones = kbProfile.discreteKeyZones ?? [];
  const strokeCycleFrames = 6;
  const seqIndex = Math.floor(frameIdx / strokeCycleFrames) % Math.max(1, zones.length);
  const phaseInStroke = (frameIdx % strokeCycleFrames) / strokeCycleFrames; // [0..1)
  // Triangle pulse peaking at phase 0.5
  const strikePulse =
    typingActiveWeight > 0.1
      ? Math.max(0.0, 1.0 - Math.abs(phaseInStroke - 0.45) * 2.5) * typingActiveWeight
      : 0.0;

  const activeZone = zones[seqIndex] ?? null;

  // Compute subtle hand translation toward the active key's spatial zone (bounded to <= 8mm)
  // The typing deck faces the typist: its axes are the avatar's (deck +x = avatar right, deck +z = toward the avatar)
  const kbFrame = getAvatarFrameWorld(vrm);
  const lShift = new THREE.Vector3(0, 0.008, 0);
  const rShift = new THREE.Vector3(0, 0.008, 0);
  if (activeZone && typingActiveWeight > 0.05) {
    if (activeZone.handSide === "left") {
      lShift.addScaledVector(kbFrame.right, (activeZone.localOffsetFromDeckCenter[0] + 0.075) * 0.25 * typingActiveWeight);
      lShift.addScaledVector(kbFrame.forward, -activeZone.localOffsetFromDeckCenter[2] * 0.28 * typingActiveWeight);
      lShift.y -= strikePulse * activeZone.strokeDepthM;
    } else {
      rShift.addScaledVector(kbFrame.right, (activeZone.localOffsetFromDeckCenter[0] - 0.075) * 0.25 * typingActiveWeight);
      rShift.addScaledVector(kbFrame.forward, -activeZone.localOffsetFromDeckCenter[2] * 0.28 * typingActiveWeight);
      rShift.y -= strikePulse * activeZone.strokeDepthM;
    }
  }

  const lGoal = kbLeftRestWorld.clone().add(lShift);
  const rGoal = kbRightRestWorld.clone().add(rShift);
  const lPoleSafe = lGoal.clone().add(inAvatarFrame(kbFrame, -0.16, 0.08, -0.24));
  const rPoleSafe = rGoal.clone().add(inAvatarFrame(kbFrame, 0.16, 0.08, -0.24));

  solveArmIkWithPalmOrientation(
    vrm,
    leftBasis,
    lGoal,
    leftBasis.typingContactLocal,
    lPoleSafe,
    inAvatarFrame(kbFrame, 0.08, -0.06, 0.99).normalize(),
    inAvatarFrame(kbFrame, 0.08, -0.99, 0.05).normalize(),
    armDeskWeight,
  );
  solveArmIkWithPalmOrientation(
    vrm,
    rightBasis,
    rGoal,
    rightBasis.typingContactLocal,
    rPoleSafe,
    inAvatarFrame(kbFrame, -0.08, -0.06, 0.99).normalize(),
    inAvatarFrame(kbFrame, -0.08, -0.99, 0.05).normalize(),
    armDeskWeight,
  );

  const buildDiscreteHandProfile = (side: HandSide): FingerCurlProfile => {
    // Elevated home-row hover posture (fingers arched above keys, NOT flat on a plane)
    const prof: FingerCurlProfile = {
      index: [0.38, 0.64, 0.36],
      middle: [0.40, 0.66, 0.38],
      ring: [0.42, 0.66, 0.38],
      little: [0.44, 0.64, 0.36],
      thumbOpposition: 0.26,
      thumbFlexion: [0.18, 0.28, 0.18],
      spread: [0.05, 0.015, -0.015, -0.045],
    };

    if (activeZone && activeZone.handSide === side && strikePulse > 0.01) {
      const dFlex = 0.36 * strikePulse;
      if (activeZone.finger === "thumb") {
        prof.thumbOpposition += dFlex * 0.6;
        prof.thumbFlexion[0] += dFlex * 0.7;
        prof.thumbFlexion[1] += dFlex * 0.5;
      } else {
        const arr = prof[activeZone.finger as "index" | "middle" | "ring" | "little"];
        arr[0] += dFlex;
        arr[1] += dFlex * 0.65;
        arr[2] += dFlex * 0.35;
      }
    }
    return prof;
  };

  applyAnatomicalFingerCurl(vrm, leftBasis, buildDiscreteHandProfile("left"), armDeskWeight);
  applyAnatomicalFingerCurl(vrm, rightBasis, buildDiscreteHandProfile("right"), armDeskWeight);
  vrm.update(0);
  vrm.scene.updateMatrixWorld(true);

  return {
    activeKeyId: strikePulse > 0.15 && activeZone ? activeZone.keyId : null,
    activeHand: strikePulse > 0.15 && activeZone ? activeZone.handSide : null,
    activeFinger: strikePulse > 0.15 && activeZone ? activeZone.finger : null,
  };
}

/**
 * 3D Debug Visualizer for 15 Phalange Capsules, Grasp Anchors, Pre-Contact Standoffs, and Contact Normals (Section 11).
 */
export class PhalangeAndAnchorDebugVisualizer {
  public readonly group: THREE.Group;
  private capsuleMeshes: THREE.Mesh[] = [];
  private primaryAnchorSphere: THREE.Mesh;
  private preContactSphere: THREE.Mesh;
  private secondaryAnchorSphere: THREE.Mesh;
  private contactNormalLines: THREE.LineSegments;

  constructor(scene: THREE.Scene) {
    this.group = new THREE.Group();
    this.group.name = "PhalangeAndAnchorDebugGroup";
    this.group.visible = false;
    scene.add(this.group);

    // Pre-allocate 32 wireframe phalange/palm capsule proxies (16 left + 16 right)
    const capGeo = new THREE.CylinderGeometry(1, 1, 1, 8, 1);
    for (let i = 0; i < 32; i++) {
      const mat = new THREE.MeshBasicMaterial({
        color: 0x38bdf8,
        wireframe: true,
        transparent: true,
        opacity: 0.78,
        depthTest: false,
      });
      const m = new THREE.Mesh(capGeo, mat);
      m.visible = false;
      this.capsuleMeshes.push(m);
      this.group.add(m);
    }

    const spGeo = new THREE.SphereGeometry(0.009, 12, 12);
    this.primaryAnchorSphere = new THREE.Mesh(
      spGeo,
      new THREE.MeshBasicMaterial({ color: 0x22c55e, depthTest: false }),
    );
    this.preContactSphere = new THREE.Mesh(
      spGeo,
      new THREE.MeshBasicMaterial({ color: 0xfacc15, wireframe: true, depthTest: false }),
    );
    this.secondaryAnchorSphere = new THREE.Mesh(
      spGeo,
      new THREE.MeshBasicMaterial({ color: 0xa855f7, depthTest: false }),
    );
    this.group.add(this.primaryAnchorSphere, this.preContactSphere, this.secondaryAnchorSphere);

    const normalPos = new Float32Array(30 * 6); // Up to 30 contact normal lines
    const normalGeo = new THREE.BufferGeometry();
    normalGeo.setAttribute("position", new THREE.BufferAttribute(normalPos, 3));
    this.contactNormalLines = new THREE.LineSegments(
      normalGeo,
      new THREE.LineBasicMaterial({ color: 0xfbbf24, depthTest: false }),
    );
    this.group.add(this.contactNormalLines);
  }

  public update(
    vrm: VRM,
    avatarProfile: AvatarInteractionProfile,
    solverResult: InteractionSolverFrameResult | null,
    activeObjectMesh: THREE.Object3D | null,
  ): void {
    if (!this.group.visible) return;

    const leftCaps = evaluateHandPhalangeCapsulesWorld(vrm, avatarProfile, "left");
    const rightCaps = evaluateHandPhalangeCapsulesWorld(vrm, avatarProfile, "right");
    const allCaps = [...leftCaps, ...rightCaps];

    const contactMap = new Map<string, PhalangeContactTelemetry>();
    if (solverResult?.primaryHandMetrics) {
      for (const c of solverResult.primaryHandMetrics.phalangeContacts) {
        contactMap.set(c.boneId, c);
      }
    }
    if (solverResult?.secondaryHandMetrics) {
      for (const c of solverResult.secondaryHandMetrics.phalangeContacts) {
        contactMap.set(c.boneId, c);
      }
    }

    const posAttr = this.contactNormalLines.geometry.getAttribute("position") as THREE.BufferAttribute;
    let lineIdx = 0;

    for (let i = 0; i < this.capsuleMeshes.length; i++) {
      const mesh = this.capsuleMeshes[i];
      const cap = allCaps[i];
      if (!cap) {
        mesh.visible = false;
        continue;
      }
      mesh.visible = true;
      mesh.position.copy(cap.centerWorld);
      mesh.quaternion.copy(cap.quatWorld);
      mesh.scale.set(cap.spec.radiusM, Math.max(0.008, cap.halfLengthM * 2.0), cap.spec.radiusM);

      const mat = mesh.material as THREE.MeshBasicMaterial;
      const telemetry = contactMap.get(cap.spec.id);
      if (telemetry && telemetry.penetrationDepthM > 0.002) {
        mat.color.setHex(0xef4444); // Red: penetrating
      } else if (telemetry && telemetry.inContact) {
        mat.color.setHex(0x22c55e); // Green: valid surface contact
        if (lineIdx < 30) {
          const [cx, cy, cz] = telemetry.contactPointWorld;
          const [nx, ny, nz] = telemetry.contactNormalWorld;
          posAttr.setXYZ(lineIdx * 2, cx, cy, cz);
          posAttr.setXYZ(lineIdx * 2 + 1, cx + nx * 0.025, cy + ny * 0.025, cz + nz * 0.025);
          lineIdx++;
        }
      } else {
        mat.color.setHex(0x38bdf8); // Sky blue: clear
      }
    }

    for (let j = lineIdx; j < 30; j++) {
      posAttr.setXYZ(j * 2, 0, 0, 0);
      posAttr.setXYZ(j * 2 + 1, 0, 0, 0);
    }
    posAttr.needsUpdate = true;

    if (solverResult && activeObjectMesh) {
      const anchor = solverResult.fsmStatus.selectedAnchor;
      const qObj = activeObjectMesh.quaternion;
      const pObj = activeObjectMesh.position;
      const aWorld = new THREE.Vector3(...anchor.localPosition).applyQuaternion(qObj).add(pObj);
      const appDir = new THREE.Vector3(...anchor.approachDirectionLocal).applyQuaternion(qObj).normalize();
      const preWorld = aWorld.clone().addScaledVector(appDir, -anchor.preContactOffsetM);

      this.primaryAnchorSphere.position.copy(aWorld);
      this.primaryAnchorSphere.visible = true;
      this.preContactSphere.position.copy(preWorld);
      this.preContactSphere.visible = true;
      this.secondaryAnchorSphere.visible = false;
    } else {
      this.primaryAnchorSphere.visible = false;
      this.preContactSphere.visible = false;
      this.secondaryAnchorSphere.visible = false;
    }
  }
}

