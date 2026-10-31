/**
 * AvatarInteractionProfile — Versioned Per-Avatar Morphological, Kinematic & Contact Profile.
 *
 * Coordinate Spaces & Units:
 * - All lengths, radii, and offsets are in **meters (m)**.
 * - All joint angle limits are in **radians (rad)**.
 * - `palmLeft` / `palmRight` vectors (`distalAxisLocal`, `palmNormalLocal`, `radialAxisLocal`,
 *   `palmCenterLocal`, `gripCenterLocal`, `typingContactLocal`, `fingerFlexionAxisLocal`) are expressed
 *   in the local coordinate frame of the respective VRM normalized `LeftHand` / `RightHand` bone in T-pose.
 * - `headRightEarOffsetLocal` and `headLeftEarOffsetLocal` are expressed in the VRM normalized `Head` bone local frame.
 * - `bodySurfaceOffsets` (`posteriorBackOffsetM`, `gluteInferiorOffsetM`, `thighInferiorRadiusM`, `calfPosteriorRadiusM`,
 *   `soleThicknessM`) represent the positive distance from the skeletal bone axis to the outer `SkinnedMesh` surface.
 *
 * VRM 0.0 vs VRM 1.0 Compatibility:
 * - Automatically detects `vrm.meta.metaVersion` (`"0"` vs `"1"`).
 * - Handles VRM 1.0 thumb chain (`thumbMetacarpal -> thumbProximal -> thumbDistal`) and VRM 0.0 thumb chain
 *   (`thumbProximal -> thumbIntermediate -> thumbDistal`) without ever calling `undefined` on missing bones.
 * - Gracefully handles optional torso bones (`upperChest` absent on `Seed-san.vrm`).
 */

import { VRM, VRMHumanBoneName } from "@pixiv/three-vrm";
import * as THREE from "three";
import { AnatomicalPalmBasis, computeAnatomicalPalmBasis } from "./handGripSystem";

export type FingerName = "thumb" | "index" | "middle" | "ring" | "little" | "palm";

export interface PhalangeSegmentVolume {
  /** Unique identifier of the phalange/palm volume */
  id: string;
  /** Humanoid bone name of the phalange start joint */
  boneName: VRMHumanBoneName;
  /** Finger group identifier */
  finger: FingerName;
  /** Segment index along finger (0 = proximal/metacarpal, 1 = intermediate/proximal, 2 = distal) */
  segmentIndex: 0 | 1 | 2;
  /** Length of the phalange segment in meters */
  lengthM: number;
  /** Capsule radius of the phalange in meters */
  radiusM: number;
  /** Rest direction unit vector in the bone's local frame */
  restDirLocal: [number, number, number];
}

export interface EvaluatedPhalangeCapsuleWorld {
  spec: PhalangeSegmentVolume;
  startWorld: THREE.Vector3;
  endWorld: THREE.Vector3;
  centerWorld: THREE.Vector3;
  quatWorld: THREE.Quaternion;
  halfLengthM: number;
}

export interface HandCalibrationMetrics {
  palmLengthM: number;
  palmWidthM: number;
  maxHandApertureM: number;
  armReachM: number;
}

export interface HandCollisionVolumes {
  side: "left" | "right";
  /** Palm OBB center in Hand local space (meters) */
  palmBoxCenterLocalM: [number, number, number];
  /** Palm OBB half-extents [hx, hy, hz] in Hand local space (meters) */
  palmBoxHalfExtentsM: [number, number, number];
  /** Capsule volumes for all 15 phalange segments (3 per finger x 5 fingers) */
  phalanges: PhalangeSegmentVolume[];
}

export interface JointLimitSpec {
  maxWristTwistRad: number;
  maxForearmTwistRad: number;
  maxWristFlexionRad: number;
  maxWristExtensionRad: number;
  maxWristRadialDevRad: number;
  maxWristUlnarDevRad: number;
  maxFingerMcpFlexionRad: number;
  maxFingerPipFlexionRad: number;
  maxFingerDipFlexionRad: number;
  maxFingerHyperExtensionRad: number;
  maxThumbOppositionRad: number;
  maxThumbFlexionRad: number;
}

export interface BodySurfaceOffsets {
  /** Distance from Hips/Spine bone axis to posterior back/sacrum surface (meters) */
  posteriorBackOffsetM: number;
  /** Distance from Hips bone center to inferior seated glute surface (meters) */
  gluteInferiorOffsetM: number;
  /** Radius of thigh below UpperLeg->LowerLeg axis when seated/supine (meters) */
  thighInferiorRadiusM: number;
  /** Radius of calf behind LowerLeg->Foot axis when supine (meters) */
  calfPosteriorRadiusM: number;
  /** Vertical sole offset from Foot bone to ground contact plane (meters) */
  soleThicknessM: number;
  /** Cranium sphere radius around Head bone + local offset (meters) */
  headRadiusM: number;
  /** Head sphere center offset in Head local frame (meters) */
  headCenterLocalM: [number, number, number];
  /** Right ear acoustic contact target in Head local frame (meters) */
  rightEarAnchorLocalM: [number, number, number];
  /** Left ear acoustic contact target in Head local frame (meters) */
  leftEarAnchorLocalM: [number, number, number];
}

export interface AvatarInteractionProfileData {
  schemaVersion: "1.0.0";
  avatarId: string;
  avatarName: string;
  vrmMetaVersion: "0" | "1";
  units: {
    length: "meters";
    angle: "radians";
    coordinateSystem: "threejs_right_handed_y_up";
    boneSpace: "vrm_normalized_humanoid";
  };
  proportions: {
    totalHeightM: number;
    hipsRestYM: number;
    headRestYM: number;
    footRestYM: number;
    shoulderWidthM: number;
    upperArmLengthM: number;
    forearmLengthM: number;
    maxArmReachM: number;
    upperLegLengthM: number;
    lowerLegLengthM: number;
    palmLengthM: number;
    palmWidthM: number;
    middleFingerLengthM: number;
  };
  availableBones: string[];
  missingBones: string[];
  thumbChainMapping: {
    left: [VRMHumanBoneName, VRMHumanBoneName, VRMHumanBoneName];
    right: [VRMHumanBoneName, VRMHumanBoneName, VRMHumanBoneName];
  };
  jointLimits: JointLimitSpec;
  bodySurfaceOffsets: BodySurfaceOffsets;
  leftHandVolumes: HandCollisionVolumes;
  rightHandVolumes: HandCollisionVolumes;
  /** User-editable persistent overrides (palm anchor offsets, ear offsets, body surface offsets) */
  userOverrides: {
    rightPalmGripOffsetDeltaM: [number, number, number];
    leftPalmGripOffsetDeltaM: [number, number, number];
    rightEarOffsetDeltaM: [number, number, number];
    seatHipsHeightDeltaM: number;
    bedSupineHeightDeltaM: number;
  };
}

export interface AvatarInteractionProfile {
  data: AvatarInteractionProfileData;
  avatarId: string;
  modelLabel: string;
  displayName: string;
  estimatedHeightM: number;
  hipsRestHeightM: number;
  missingBones: string[];
  hasUpperChest: boolean;
  leftHand: HandCalibrationMetrics;
  rightHand: HandCalibrationMetrics;
  rightHandSpanM: number;
  rightArmReachM: number;
  leftPalmBasis: AnatomicalPalmBasis;
  rightPalmBasis: AnatomicalPalmBasis;
  /** Recompute derived bases after user override edits */
  applyOverrides: () => void;
}

const ALL_CANDIDATE_BONES: VRMHumanBoneName[] = [
  VRMHumanBoneName.Hips,
  VRMHumanBoneName.Spine,
  VRMHumanBoneName.Chest,
  VRMHumanBoneName.UpperChest,
  VRMHumanBoneName.Neck,
  VRMHumanBoneName.Head,
  VRMHumanBoneName.LeftShoulder,
  VRMHumanBoneName.LeftUpperArm,
  VRMHumanBoneName.LeftLowerArm,
  VRMHumanBoneName.LeftHand,
  VRMHumanBoneName.RightShoulder,
  VRMHumanBoneName.RightUpperArm,
  VRMHumanBoneName.RightLowerArm,
  VRMHumanBoneName.RightHand,
  VRMHumanBoneName.LeftUpperLeg,
  VRMHumanBoneName.LeftLowerLeg,
  VRMHumanBoneName.LeftFoot,
  VRMHumanBoneName.LeftToes,
  VRMHumanBoneName.RightUpperLeg,
  VRMHumanBoneName.RightLowerLeg,
  VRMHumanBoneName.RightFoot,
  VRMHumanBoneName.RightToes,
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

function resolveThumbChain(vrm: VRM, side: "left" | "right"): [VRMHumanBoneName, VRMHumanBoneName, VRMHumanBoneName] {
  const pfx = side === "right" ? "right" : "left";
  const metaName = `${pfx}ThumbMetacarpal` as VRMHumanBoneName;
  const proxName = `${pfx}ThumbProximal` as VRMHumanBoneName;
  const interName = `${pfx}ThumbIntermediate` as VRMHumanBoneName;
  const distName = `${pfx}ThumbDistal` as VRMHumanBoneName;

  const hasMeta = Boolean(vrm.humanoid.getNormalizedBoneNode(metaName));
  const hasInter = Boolean(vrm.humanoid.getNormalizedBoneNode(interName));
  if (hasMeta) {
    return [metaName, proxName, distName];
  }
  if (hasInter) {
    return [proxName, interName, distName];
  }
  return [metaName, proxName, distName];
}

function buildHandCollisionVolumes(
  vrm: VRM,
  side: "left" | "right",
  basis: AnatomicalPalmBasis,
  thumbChain: [VRMHumanBoneName, VRMHumanBoneName, VRMHumanBoneName],
): HandCollisionVolumes {
  const isRight = side === "right";
  const pfx = isRight ? "right" : "left";
  const handName = isRight ? VRMHumanBoneName.RightHand : VRMHumanBoneName.LeftHand;
  const handNode = vrm.humanoid.getNormalizedBoneNode(handName);

  const phalanges: PhalangeSegmentVolume[] = [];
  const defaultDir: [number, number, number] = [isRight ? -1 : 1, 0, 0];

  const fingerDefs: [
    "thumb" | "index" | "middle" | "ring" | "little",
    [VRMHumanBoneName, VRMHumanBoneName, VRMHumanBoneName],
    [number, number, number],
  ][] = [
    ["thumb", thumbChain, [0.0085, 0.0075, 0.0068]],
    [
      "index",
      [
        `${pfx}IndexProximal` as VRMHumanBoneName,
        `${pfx}IndexIntermediate` as VRMHumanBoneName,
        `${pfx}IndexDistal` as VRMHumanBoneName,
      ],
      [0.0072, 0.0064, 0.0056],
    ],
    [
      "middle",
      [
        `${pfx}MiddleProximal` as VRMHumanBoneName,
        `${pfx}MiddleIntermediate` as VRMHumanBoneName,
        `${pfx}MiddleDistal` as VRMHumanBoneName,
      ],
      [0.0075, 0.0066, 0.0058],
    ],
    [
      "ring",
      [
        `${pfx}RingProximal` as VRMHumanBoneName,
        `${pfx}RingIntermediate` as VRMHumanBoneName,
        `${pfx}RingDistal` as VRMHumanBoneName,
      ],
      [0.0070, 0.0062, 0.0055],
    ],
    [
      "little",
      [
        `${pfx}LittleProximal` as VRMHumanBoneName,
        `${pfx}LittleIntermediate` as VRMHumanBoneName,
        `${pfx}LittleDistal` as VRMHumanBoneName,
      ],
      [0.0064, 0.0056, 0.0050],
    ],
  ];

  const pA = new THREE.Vector3();
  const pB = new THREE.Vector3();

  for (const [finger, chain, radii] of fingerDefs) {
    for (let s = 0; s < 3; s++) {
      const bName = chain[s];
      const node = vrm.humanoid.getNormalizedBoneNode(bName);
      let lengthM = s === 0 ? 0.032 : s === 1 ? 0.022 : 0.017;
      let restDir: [number, number, number] = [...defaultDir];

      if (node) {
        node.getWorldPosition(pA);
        if (s < 2) {
          const childNode = vrm.humanoid.getNormalizedBoneNode(chain[s + 1]);
          if (childNode) {
            childNode.getWorldPosition(pB);
            const d = pB.clone().sub(pA);
            if (d.length() > 0.004) {
              lengthM = Number(d.length().toFixed(4));
              d.normalize();
              restDir = [Number(d.x.toFixed(4)), Number(d.y.toFixed(4)), Number(d.z.toFixed(4))];
            }
          }
        } else {
          const prevNode = vrm.humanoid.getNormalizedBoneNode(chain[s - 1]);
          if (prevNode) {
            prevNode.getWorldPosition(pB);
            const d = pA.clone().sub(pB);
            if (d.length() > 0.004) {
              lengthM = Number((d.length() * 0.78).toFixed(4));
              d.normalize();
              restDir = [Number(d.x.toFixed(4)), Number(d.y.toFixed(4)), Number(d.z.toFixed(4))];
            }
          }
        }
      }

      phalanges.push({
        id: bName,
        boneName: bName,
        finger,
        segmentIndex: s as 0 | 1 | 2,
        lengthM,
        radiusM: radii[s],
        restDirLocal: restDir,
      });
    }
  }

  // Palm OBB in Hand local space
  const palmCenter: [number, number, number] = [
    Number((basis.palmCenterLocal.x * 0.85).toFixed(4)),
    Number((basis.palmCenterLocal.y * 0.45).toFixed(4)),
    Number(basis.palmCenterLocal.z.toFixed(4)),
  ];
  const palmHalfExtents: [number, number, number] = [0.032, 0.013, 0.032];
  if (handNode) {
    // Scale slightly with measured palm Center distance
    const pLen = Math.max(0.055, basis.palmCenterLocal.length() * 1.65);
    palmHalfExtents[0] = Number((pLen * 0.48).toFixed(4));
  }

  return {
    side,
    palmBoxCenterLocalM: palmCenter,
    palmBoxHalfExtentsM: palmHalfExtents,
    phalanges,
  };
}

/**
 * Automatically extract and calibrate a versioned `AvatarInteractionProfile` from any loaded VRM 0.0 or 1.0 model.
 */
export function buildAvatarInteractionProfile(
  vrm: VRM,
  avatarId = "avatar_a",
  avatarName = "VRM_Avatar",
  modelLabel?: string,
): AvatarInteractionProfile {
  // Temporarily sample in clean T-pose if needed
  const savedQuats = new Map<VRMHumanBoneName, THREE.Quaternion>();
  const hipsNode = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Hips);
  const savedHipsPos = hipsNode ? hipsNode.position.clone() : new THREE.Vector3();

  for (const bName of ALL_CANDIDATE_BONES) {
    const n = vrm.humanoid.getNormalizedBoneNode(bName);
    if (n) savedQuats.set(bName, n.quaternion.clone());
  }

  vrm.humanoid.resetNormalizedPose();
  if (hipsNode) {
    // Estimate rest hips Y from leg chain if hips was moved
    const uLeg = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.LeftUpperLeg);
    const lLeg = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.LeftLowerLeg);
    const foot = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.LeftFoot);
    hipsNode.position.set(0, savedHipsPos.y > 0.35 ? savedHipsPos.y : 0.88, 0);
    hipsNode.quaternion.identity();
    vrm.update(0);
    vrm.scene.updateMatrixWorld(true);
    if (uLeg && lLeg && foot) {
      const pFoot = new THREE.Vector3();
      foot.getWorldPosition(pFoot);
      if (pFoot.y < 0.02 || pFoot.y > 0.20) {
        hipsNode.position.y += 0.085 - pFoot.y;
      }
    }
  }
  vrm.update(0);
  vrm.scene.updateMatrixWorld(true);

  const availableBones: string[] = [];
  const missingBones: string[] = [];
  for (const bName of ALL_CANDIDATE_BONES) {
    if (vrm.humanoid.getNormalizedBoneNode(bName)) {
      availableBones.push(bName);
    } else {
      missingBones.push(bName);
    }
  }

  const pos = (b: VRMHumanBoneName): THREE.Vector3 | null => {
    const n = vrm.humanoid.getNormalizedBoneNode(b);
    if (!n) return null;
    const v = new THREE.Vector3();
    n.getWorldPosition(v);
    return v;
  };

  const pHips = pos(VRMHumanBoneName.Hips) || new THREE.Vector3(0, 0.88, 0);
  const pHead = pos(VRMHumanBoneName.Head) || new THREE.Vector3(0, 1.38, 0);
  const pLFoot = pos(VRMHumanBoneName.LeftFoot) || new THREE.Vector3(0.09, 0.09, 0);
  const pLSh = pos(VRMHumanBoneName.LeftUpperArm) || new THREE.Vector3(0.14, 1.28, 0);
  const pRSh = pos(VRMHumanBoneName.RightUpperArm) || new THREE.Vector3(-0.14, 1.28, 0);
  const pLElb = pos(VRMHumanBoneName.LeftLowerArm) || pLSh.clone().add(new THREE.Vector3(0.22, 0, 0));
  const pLWr = pos(VRMHumanBoneName.LeftHand) || pLElb.clone().add(new THREE.Vector3(0.21, 0, 0));
  const pLMidMcp = pos(VRMHumanBoneName.LeftMiddleProximal);
  const pLMidPip = pos(VRMHumanBoneName.LeftMiddleIntermediate);
  const pLMidDip = pos(VRMHumanBoneName.LeftMiddleDistal);
  const pLIdxMcp = pos(VRMHumanBoneName.LeftIndexProximal);
  const pLLitMcp = pos(VRMHumanBoneName.LeftLittleProximal);
  const pLThigh = pos(VRMHumanBoneName.LeftUpperLeg) || new THREE.Vector3(0.09, 0.84, 0);
  const pLKnee = pos(VRMHumanBoneName.LeftLowerLeg) || new THREE.Vector3(0.09, 0.46, 0);

  const shoulderWidthM = pLSh.distanceTo(pRSh);
  const upperArmLengthM = pLSh.distanceTo(pLElb);
  const forearmLengthM = pLElb.distanceTo(pLWr);
  const palmLengthM = pLMidMcp ? pLWr.distanceTo(pLMidMcp) : Math.max(0.068, Math.min(0.088, forearmLengthM * 0.34));
  const palmWidthM = pLIdxMcp && pLLitMcp ? pLIdxMcp.distanceTo(pLLitMcp) : Math.max(0.068, Math.min(0.086, palmLengthM * 0.96));
  const middleFingerLengthM =
    pLMidMcp && pLMidPip && pLMidDip
      ? pLMidMcp.distanceTo(pLMidPip) + pLMidPip.distanceTo(pLMidDip) * 1.65
      : palmLengthM * 0.92;
  const maxArmReachM = upperArmLengthM + forearmLengthM + palmLengthM * 0.85;
  const upperLegLengthM = pLThigh.distanceTo(pLKnee);
  const lowerLegLengthM = pLKnee.distanceTo(pLFoot);

  // Measure SkinnedMesh bounding box & anatomical surface offsets
  const box = new THREE.Box3();
  const vTemp = new THREE.Vector3();
  let posteriorBackOffsetM = 0.075;
  let gluteInferiorOffsetM = 0.068;

  vrm.scene.traverse((obj) => {
    const sm = obj as THREE.SkinnedMesh;
    if (!sm.isSkinnedMesh || !sm.geometry) return;
    const nameL = (sm.name || "").toLowerCase();
    if (nameL.includes("hair")) return;
    const posAttr = sm.geometry.getAttribute("position");
    const step = Math.max(1, Math.floor(posAttr.count / 1200));
    for (let i = 0; i < posAttr.count; i += step) {
      sm.getVertexPosition(i, vTemp);
      vTemp.applyMatrix4(sm.matrixWorld);
      box.expandByPoint(vTemp);
      // Core posterior torso/glute thickness (restrict |x| < 0.11m to exclude loose sleeves/coats)
      if (vTemp.y >= pHips.y - 0.08 && vTemp.y <= pHips.y + 0.22 && Math.abs(vTemp.x) < 0.11) {
        const backDist = pHips.z - vTemp.z;
        if (backDist > posteriorBackOffsetM && backDist < 0.145) {
          posteriorBackOffsetM = backDist;
        }
      }
      if (vTemp.y >= pHips.y - 0.12 && vTemp.y <= pHips.y && Math.abs(vTemp.x) < 0.12) {
        const drop = pHips.y - vTemp.y;
        if (drop > gluteInferiorOffsetM && drop < 0.12) {
          gluteInferiorOffsetM = drop;
        }
      }
    }
  });

  const totalHeightM = box.isEmpty() ? 1.58 : Math.max(1.2, box.max.y - box.min.y);
  const leftBasis = computeAnatomicalPalmBasis(vrm, "left");
  const rightBasis = computeAnatomicalPalmBasis(vrm, "right");

  const leftThumbChain = resolveThumbChain(vrm, "left");
  const rightThumbChain = resolveThumbChain(vrm, "right");

  const leftHandVolumes = buildHandCollisionVolumes(vrm, "left", leftBasis, leftThumbChain);
  const rightHandVolumes = buildHandCollisionVolumes(vrm, "right", rightBasis, rightThumbChain);

  // Restore original pose
  for (const [bName, q] of savedQuats.entries()) {
    const n = vrm.humanoid.getNormalizedBoneNode(bName);
    if (n) n.quaternion.copy(q);
  }
  if (hipsNode) hipsNode.position.copy(savedHipsPos);
  vrm.update(0);
  vrm.scene.updateMatrixWorld(true);

  const metaVer = vrm.meta?.metaVersion === "0" ? "0" : "1";

  const data: AvatarInteractionProfileData = {
    schemaVersion: "1.0.0",
    avatarId,
    avatarName,
    vrmMetaVersion: metaVer,
    units: {
      length: "meters",
      angle: "radians",
      coordinateSystem: "threejs_right_handed_y_up",
      boneSpace: "vrm_normalized_humanoid",
    },
    proportions: {
      totalHeightM: Number(totalHeightM.toFixed(4)),
      hipsRestYM: Number(pHips.y.toFixed(4)),
      headRestYM: Number(pHead.y.toFixed(4)),
      footRestYM: Number(pLFoot.y.toFixed(4)),
      shoulderWidthM: Number(shoulderWidthM.toFixed(4)),
      upperArmLengthM: Number(upperArmLengthM.toFixed(4)),
      forearmLengthM: Number(forearmLengthM.toFixed(4)),
      maxArmReachM: Number(maxArmReachM.toFixed(4)),
      upperLegLengthM: Number(upperLegLengthM.toFixed(4)),
      lowerLegLengthM: Number(lowerLegLengthM.toFixed(4)),
      palmLengthM: Number(palmLengthM.toFixed(4)),
      palmWidthM: Number(palmWidthM.toFixed(4)),
      middleFingerLengthM: Number(middleFingerLengthM.toFixed(4)),
    },
    availableBones,
    missingBones,
    thumbChainMapping: {
      left: leftThumbChain,
      right: rightThumbChain,
    },
    jointLimits: {
      maxWristTwistRad: THREE.MathUtils.degToRad(22),
      maxForearmTwistRad: THREE.MathUtils.degToRad(155),
      maxWristFlexionRad: THREE.MathUtils.degToRad(40),
      maxWristExtensionRad: THREE.MathUtils.degToRad(36),
      maxWristRadialDevRad: THREE.MathUtils.degToRad(20),
      maxWristUlnarDevRad: THREE.MathUtils.degToRad(26),
      maxFingerMcpFlexionRad: THREE.MathUtils.degToRad(82),
      maxFingerPipFlexionRad: THREE.MathUtils.degToRad(95),
      maxFingerDipFlexionRad: THREE.MathUtils.degToRad(72),
      maxFingerHyperExtensionRad: THREE.MathUtils.degToRad(8),
      maxThumbOppositionRad: THREE.MathUtils.degToRad(58),
      maxThumbFlexionRad: THREE.MathUtils.degToRad(65),
    },
    bodySurfaceOffsets: {
      posteriorBackOffsetM: Number(posteriorBackOffsetM.toFixed(4)),
      gluteInferiorOffsetM: Number(gluteInferiorOffsetM.toFixed(4)),
      thighInferiorRadiusM: 0.056,
      calfPosteriorRadiusM: 0.046,
      soleThicknessM: Number(Math.max(0.035, pLFoot.y * 0.42).toFixed(4)),
      headRadiusM: 0.092,
      headCenterLocalM: [0.0, 0.072, 0.01],
      rightEarAnchorLocalM: [-0.145, 0.018, 0.024],
      leftEarAnchorLocalM: [0.145, 0.018, 0.024],
    },
    leftHandVolumes,
    rightHandVolumes,
    userOverrides: {
      rightPalmGripOffsetDeltaM: [0, 0, 0],
      leftPalmGripOffsetDeltaM: [0, 0, 0],
      rightEarOffsetDeltaM: [0, 0, 0],
      seatHipsHeightDeltaM: 0,
      bedSupineHeightDeltaM: 0,
    },
  };

  const baseRightGrip = rightBasis.gripCenterLocal.clone();
  const baseLeftGrip = leftBasis.gripCenterLocal.clone();

  const maxHandApertureM = Number(Math.max(0.085, (palmLengthM + middleFingerLengthM) * 0.95).toFixed(4));
  const handCalib: HandCalibrationMetrics = {
    palmLengthM: data.proportions.palmLengthM,
    palmWidthM: data.proportions.palmWidthM,
    maxHandApertureM,
    armReachM: data.proportions.maxArmReachM,
  };
  const resolvedLabel = modelLabel ?? avatarName;

  const profile: AvatarInteractionProfile = {
    data,
    avatarId,
    modelLabel: resolvedLabel,
    displayName: resolvedLabel,
    estimatedHeightM: data.proportions.totalHeightM,
    hipsRestHeightM: data.proportions.hipsRestYM,
    missingBones: data.missingBones,
    hasUpperChest: !data.missingBones.includes(VRMHumanBoneName.UpperChest),
    leftHand: { ...handCalib },
    rightHand: { ...handCalib },
    rightHandSpanM: maxHandApertureM,
    rightArmReachM: data.proportions.maxArmReachM,
    leftPalmBasis: leftBasis,
    rightPalmBasis: rightBasis,
    applyOverrides: () => {
      const ro = data.userOverrides.rightPalmGripOffsetDeltaM;
      const lo = data.userOverrides.leftPalmGripOffsetDeltaM;
      rightBasis.gripCenterLocal.set(
        baseRightGrip.x + ro[0],
        baseRightGrip.y + ro[1],
        baseRightGrip.z + ro[2],
      );
      leftBasis.gripCenterLocal.set(
        baseLeftGrip.x + lo[0],
        baseLeftGrip.y + lo[1],
        baseLeftGrip.z + lo[2],
      );
    },
  };

  return profile;
}

/**
 * Evaluate the world-space capsule transforms of all 15 phalanges (+ palm center volume) for a given hand in the current VRM pose.
 */
export function evaluateHandPhalangeCapsulesWorld(
  vrm: VRM,
  profile: AvatarInteractionProfile,
  side: "left" | "right",
): EvaluatedPhalangeCapsuleWorld[] {
  const volumes = side === "right" ? profile.data.rightHandVolumes : profile.data.leftHandVolumes;
  const out: EvaluatedPhalangeCapsuleWorld[] = [];
  const upY = new THREE.Vector3(0, 1, 0);

  for (const phal of volumes.phalanges) {
    const node = vrm.humanoid.getNormalizedBoneNode(phal.boneName);
    if (!node) continue;
    const startWorld = new THREE.Vector3();
    const qWorld = new THREE.Quaternion();
    node.getWorldPosition(startWorld);
    node.getWorldQuaternion(qWorld);

    const dirWorld = new THREE.Vector3(...phal.restDirLocal).applyQuaternion(qWorld).normalize();
    const endWorld = startWorld.clone().addScaledVector(dirWorld, phal.lengthM);
    const centerWorld = startWorld.clone().lerp(endWorld, 0.5);
    const cylQuat = new THREE.Quaternion().setFromUnitVectors(upY, dirWorld);

    out.push({
      spec: phal,
      startWorld,
      endWorld,
      centerWorld,
      quatWorld: cylQuat,
      halfLengthM: phal.lengthM * 0.5,
    });
  }

  // Fallback for rigid hands without finger bones (e.g. Polyfork / Mixamo 31-joint rigs):
  // emit a single palm capsule along the hand's distal axis so contact telemetry still measures palm-to-object clearance.
  if (out.length === 0) {
    const handBoneName = side === "right" ? VRMHumanBoneName.RightHand : VRMHumanBoneName.LeftHand;
    const handNode = vrm.humanoid.getNormalizedBoneNode(handBoneName);
    if (handNode) {
      const basis = side === "right" ? profile.rightPalmBasis : profile.leftPalmBasis;
      const startWorld = new THREE.Vector3();
      const qWorld = new THREE.Quaternion();
      handNode.getWorldPosition(startWorld);
      handNode.getWorldQuaternion(qWorld);
      const dirWorld = basis.distalAxisLocal.clone().applyQuaternion(qWorld).normalize();
      const palmLenM = Math.max(0.055, (side === "right" ? profile.rightHand : profile.leftHand).palmLengthM);
      const endWorld = startWorld.clone().addScaledVector(dirWorld, palmLenM);
      const centerWorld = startWorld.clone().lerp(endWorld, 0.5);
      const cylQuat = new THREE.Quaternion().setFromUnitVectors(upY, dirWorld);
      out.push({
        spec: {
          id: `${side}Palm`,
          boneName: handBoneName,
          finger: "palm",
          segmentIndex: 0,
          lengthM: palmLenM,
          radiusM: volumes.palmBoxHalfExtentsM[1] || 0.013,
          restDirLocal: [basis.distalAxisLocal.x, basis.distalAxisLocal.y, basis.distalAxisLocal.z],
        },
        startWorld,
        endWorld,
        centerWorld,
        quatWorld: cylQuat,
        halfLengthM: palmLenM * 0.5,
      });
    }
  }

  return out;
}
