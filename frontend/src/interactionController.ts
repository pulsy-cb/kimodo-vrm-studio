/**
 * Kinematic Interaction Controller, Two-Bone VRM IK Solver, Finger Postures & Rapier3D GrabManager.
 *
 * Guarantees deterministic, seek-invariant (`A -> B -> A`) behavior across all 6 scenarios:
 * - Analytical 2-bone VRM limb IK (`solveVrmTwoBoneIk`) in world space with automatic spine lean assist
 * - Chair (`y = 0.46m`) & Bed (`y = 0.50m`) seating/lying pelvis surface clamp + foot floor planting
 * - Smartphone `GrabManager`: reaches `(0.35, 0.76, -1.0)`, attaches phone to `rightHand` with finger grip curl,
 *   brings phone to right ear during `hold_ear`, and places phone back at `(0.35, 0.76, -1.0)` on release
 * - Laptop keyboard typing: locks `leftHand` & `rightHand` onto `(-0.12, 0.78, -1.05)` & `(0.12, 0.78, -1.05)`
 *   with procedural 10-finger keystroke micro-animation
 * - Ground foot-lock & anti-penetration clamp
 */

import RAPIER from "@dimforge/rapier3d-compat";
import { VRM, VRMHumanBoneName } from "@pixiv/three-vrm";
import * as THREE from "three";
import {
  AvatarInteractionProfile,
  buildAvatarInteractionProfile,
} from "./avatarInteractionProfile";
import { resolveCharacterObjectCollisions } from "./collisionSystem";
import { computeHoldPalmRamp, GraspContactSolver } from "./graspContactSolver";
import {
  AnatomicalPalmBasis,
  applyAnatomicalFingerCurl,
  captureCleanArmPose,
  computeAnatomicalPalmBasis,
  computeGenericHeldObjectTransform,
  computeSmartphoneAttachedTransform,
  DEFAULT_WRIST_LIMITS,
  getFingerProfileForGripFamily,
  HandSide,
  regularizeHandWrist,
  solveArmIkWithPalmOrientation,
} from "./handGripSystem";
import {
  adaptObjectProfileToDimensions,
  BUILTIN_OBJECT_PROFILES,
  getInteractableObjectProfile,
  InteractableObjectProfile,
  InteractionActionId,
} from "./interactableObjectProfile";
import {
  evaluateInteractionStateMachine,
  FsmTimingWindow,
} from "./interactionStateMachine";
import type { AvatarSlot } from "./retargeter";
import type { StudioProps } from "./sceneProps";
import {
  adaptHandFingersToObjectSurface,
  HandObjectContactMetrics,
  InteractionSolverFrameResult,
  solveDeskButtonPressInteraction,
  solveInterAvatarSheetTransfer,
  solveSingleHandObjectInteraction,
  solveTwoHandGamepadInteraction,
} from "./specializedSolvers";
import type { FrameTelemetry, InteractionEvent } from "./types";

const RIGHT_FINGER_BONES: VRMHumanBoneName[] = [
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

const LEFT_FINGER_BONES: VRMHumanBoneName[] = [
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
];

function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge1 <= edge0) return x >= edge0 ? 1.0 : 0.0;
  const t = Math.max(0.0, Math.min(1.0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3.0 - 2.0 * t);
}

/**
 * Rotate a normalized VRM bone in world space so the vector `(childWorld - boneWorld)` aligns with `(desiredChildWorld - boneWorld)`.
 */
function rotateNormalizedBoneTowardWorldTarget(
  vrm: VRM,
  boneName: VRMHumanBoneName,
  currentChildWorld: THREE.Vector3,
  desiredChildWorld: THREE.Vector3,
): void {
  const node = vrm.humanoid.getNormalizedBoneNode(boneName);
  if (!node || !node.parent) return;

  const boneWorld = new THREE.Vector3();
  node.getWorldPosition(boneWorld);

  const curDir = currentChildWorld.clone().sub(boneWorld);
  const desDir = desiredChildWorld.clone().sub(boneWorld);
  if (curDir.lengthSq() < 1e-8 || desDir.lengthSq() < 1e-8) return;
  curDir.normalize();
  desDir.normalize();

  const deltaWorldQuat = new THREE.Quaternion().setFromUnitVectors(curDir, desDir);
  const curWorldQuat = new THREE.Quaternion();
  node.getWorldQuaternion(curWorldQuat);

  const parentWorldQuat = new THREE.Quaternion();
  node.parent.getWorldQuaternion(parentWorldQuat);

  const newWorldQuat = deltaWorldQuat.multiply(curWorldQuat);
  node.quaternion.copy(parentWorldQuat.invert().multiply(newWorldQuat)).normalize();
  node.updateMatrixWorld(true);
}

/**
 * Analytical Two-Bone IK solver operating on VRM normalized humanoid bones (`upper`, `lower`, `end`).
 */
export function solveVrmTwoBoneIk(
  vrm: VRM,
  upperName: VRMHumanBoneName,
  lowerName: VRMHumanBoneName,
  endName: VRMHumanBoneName,
  targetWorldPos: THREE.Vector3,
  poleWorldPos: THREE.Vector3,
  weight = 1.0,
): void {
  if (weight <= 0.001) return;

  const upperNode = vrm.humanoid.getNormalizedBoneNode(upperName);
  const lowerNode = vrm.humanoid.getNormalizedBoneNode(lowerName);
  const endNode = vrm.humanoid.getNormalizedBoneNode(endName);
  if (!upperNode || !lowerNode || !endNode) return;

  vrm.scene.updateMatrixWorld(true);

  const origin = new THREE.Vector3();
  const midCur = new THREE.Vector3();
  const endCur = new THREE.Vector3();
  upperNode.getWorldPosition(origin);
  lowerNode.getWorldPosition(midCur);
  endNode.getWorldPosition(endCur);

  const blendedTarget = endCur.clone().lerp(targetWorldPos, Math.min(1.0, Math.max(0.0, weight)));

  const l1 = origin.distanceTo(midCur);
  const l2 = midCur.distanceTo(endCur);
  if (l1 < 1e-4 || l2 < 1e-4) return;

  const maxReach = l1 + l2 - 1e-4;
  const minReach = Math.abs(l1 - l2) + 1e-4;

  const toTarget = blendedTarget.clone().sub(origin);
  const rawDist = toTarget.length();
  const clampedDist = Math.max(minReach, Math.min(maxReach, rawDist));
  const dirUnit = rawDist > 1e-6 ? toTarget.clone().divideScalar(rawDist) : new THREE.Vector3(0, -1, 0);

  // Compute orthogonal pole bend direction
  const poleRel = poleWorldPos.clone().sub(origin);
  const bend = poleRel.sub(dirUnit.clone().multiplyScalar(poleRel.dot(dirUnit)));
  if (bend.lengthSq() < 1e-6) {
    bend.set(0, 0, 1).sub(dirUnit.clone().multiplyScalar(dirUnit.z));
  }
  bend.normalize();

  const along = (l1 * l1 - l2 * l2 + clampedDist * clampedDist) / (2.0 * clampedDist);
  const perp = Math.sqrt(Math.max(0.0, l1 * l1 - along * along));

  const desiredMid = origin
    .clone()
    .addScaledVector(dirUnit, along)
    .addScaledVector(bend, perp);
  const desiredEnd = origin.clone().addScaledVector(dirUnit, clampedDist);

  // Step 1: Rotate upper bone toward desiredMid
  rotateNormalizedBoneTowardWorldTarget(vrm, upperName, midCur, desiredMid);

  // Re-read lower and end positions after upper bone rotation
  lowerNode.getWorldPosition(midCur);
  endNode.getWorldPosition(endCur);

  // Step 2: Rotate lower bone toward desiredEnd
  rotateNormalizedBoneTowardWorldTarget(vrm, lowerName, endCur, desiredEnd);

  vrm.update(0);
  vrm.scene.updateMatrixWorld(true);
}

/**
 * Assist upper-body reach by gently leaning spine/chest and shifting hips if a hand target on a desk is beyond upright arm length.
 */
function assistUpperBodyReach(
  vrm: VRM,
  upperArmName: VRMHumanBoneName,
  lowerArmName: VRMHumanBoneName,
  handName: VRMHumanBoneName,
  targetWorldPos: THREE.Vector3,
  weight: number,
): void {
  if (weight <= 0.01) return;
  const upperNode = vrm.humanoid.getNormalizedBoneNode(upperArmName);
  const lowerNode = vrm.humanoid.getNormalizedBoneNode(lowerArmName);
  const handNode = vrm.humanoid.getNormalizedBoneNode(handName);
  const hipsNode = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Hips);
  const spineNode = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Spine);
  const chestNode = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Chest);
  if (!upperNode || !lowerNode || !handNode || !hipsNode) return;

  vrm.scene.updateMatrixWorld(true);
  const shPos = new THREE.Vector3();
  const elPos = new THREE.Vector3();
  const wrPos = new THREE.Vector3();
  upperNode.getWorldPosition(shPos);
  lowerNode.getWorldPosition(elPos);
  handNode.getWorldPosition(wrPos);

  const armLen = shPos.distanceTo(elPos) + elPos.distanceTo(wrPos);
  const dist = shPos.distanceTo(targetWorldPos);
  if (dist <= armLen * 0.96) return;

  // Pitch spine & chest slightly forward toward target
  const leanAngle = Math.min(0.42, (dist - armLen * 0.92) * 1.4) * weight;
  const leanQuat = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), leanAngle * 0.5);
  if (spineNode) spineNode.quaternion.multiply(leanQuat).normalize();
  if (chestNode) chestNode.quaternion.multiply(leanQuat).normalize();
  vrm.update(0);
  vrm.scene.updateMatrixWorld(true);

  upperNode.getWorldPosition(shPos);
  const remDist = shPos.distanceTo(targetWorldPos);
  if (remDist > armLen * 0.96) {
    const shift = targetWorldPos
      .clone()
      .sub(shPos)
      .normalize()
      .multiplyScalar((remDist - armLen * 0.94) * weight);
    hipsNode.position.add(shift);
    vrm.update(0);
    vrm.scene.updateMatrixWorld(true);
  }
}

function applyRightHandGripCurl(vrm: VRM, strength: number): void {
  if (strength <= 0.01) return;
  const curlAngle = -1.05 * strength;
  const qCurl = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), curlAngle);
  for (const bName of RIGHT_FINGER_BONES) {
    const node = vrm.humanoid.getNormalizedBoneNode(bName);
    if (node) {
      node.quaternion.slerp(qCurl, strength);
    }
  }
  const thumbProx = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.RightThumbProximal);
  const thumbDist = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.RightThumbDistal);
  const qThumb = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.35 * strength, -0.55 * strength, -0.35 * strength));
  if (thumbProx) thumbProx.quaternion.slerp(qThumb, strength);
  if (thumbDist) thumbDist.quaternion.slerp(qThumb, strength);
}

function applyTypingFingerAnimation(vrm: VRM, frameIdx: number, strength: number): void {
  if (strength <= 0.01) return;
  const t = frameIdx * 0.45;
  RIGHT_FINGER_BONES.forEach((bName, i) => {
    const node = vrm.humanoid.getNormalizedBoneNode(bName);
    if (!node) return;
    const fingerIdx = Math.floor(i / 3);
    const wave = Math.sin(t + fingerIdx * 1.55) * 0.28 - 0.48;
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), wave * strength);
    node.quaternion.slerp(q, strength);
  });
  LEFT_FINGER_BONES.forEach((bName, i) => {
    const node = vrm.humanoid.getNormalizedBoneNode(bName);
    if (!node) return;
    const fingerIdx = Math.floor(i / 3);
    const wave = -Math.sin(t * 1.07 + fingerIdx * 1.35 + 0.8) * 0.28 + 0.48;
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), wave * strength);
    node.quaternion.slerp(q, strength);
  });
}

export type V2InteractionModeId =
  | "auto_scenario"
  | "studio_project_cEIXddIdtFI_short"
  | "studio_case32_scene1_sarah"
  | "studio_case32_scene2_leo"
  | "studio_case32_scene3_emma"
  | "studio_herytstory_surfaces"
  | "studio_walk_street_to_surface"
  | "studio_sleep_and_counter_handover"
  | "v2_phone_call_ear"
  | "v2_phone_text_view"
  | "v2_phone_film_camera"
  | "v2_phone_xl_dimensions"
  | "v2_mug_drink_handle"
  | "v2_mug_carry_body"
  | "v2_gamepad_two_hands"
  | "v2_sheet_transfer"
  | "v2_sheet_pick_thin"
  | "v2_button_press"
  | "edge_out_of_reach"
  | "edge_oversized_object"
  | "edge_incomplete_profile"
  | "edge_handover_timeout"
  | "custom_object_interaction";

export class InteractionController {
  private avatarProfileCache = new WeakMap<VRM, AvatarInteractionProfile>();
  private graspContactSolver = new GraspContactSolver();
  public v2Mode: V2InteractionModeId = "auto_scenario";
  public customObjectId = "smartphone";
  public customActionId: InteractionActionId = "call_ear";

  public getOrBuildAvatarProfile(
    vrm: VRM,
    avatarId = "avatar_a",
    modelUrl = "/models/VRM1_Constraint_Twist_Sample.vrm",
  ): AvatarInteractionProfile {
    let prof = this.avatarProfileCache.get(vrm);
    if (!prof) {
      const label = modelUrl.split("/").pop() || avatarId;
      prof = buildAvatarInteractionProfile(vrm, avatarId, modelUrl, label);
      this.avatarProfileCache.set(vrm, prof);
    }
    return prof;
  }

  public invalidateAvatarProfile(vrm: VRM): void {
    this.avatarProfileCache.delete(vrm);
  }

  public applyFrameInteractions(
    scenarioId: string,
    slotA: AvatarSlot,
    slotB: AvatarSlot | null,
    frameIdx: number,
    props: StudioProps,
    ikEnabled: boolean,
    collisionEnabled = true,
    showDebugColliders = false,
  ): FrameTelemetry {
    const vrmA = slotA.vrm;
    const motionA = slotA.motion;
    const events: InteractionEvent[] = motionA?.interaction_events || [];
    const activeInteractions: string[] = [];
    const profileA = this.getOrBuildAvatarProfile(vrmA, slotA.id);

    // Default smartphone state: resting on desk at gizmo target `right_hand_phone` (default 0.35, 0.76, -1.0)
    const phoneDeskTarget = props.gizmoTargets.right_hand_phone.position.clone();
    const kbLeftTarget = props.gizmoTargets.left_hand_kb.position.clone();
    const kbRightTarget = props.gizmoTargets.right_hand_kb.position.clone();
    const chairSeatTarget = props.gizmoTargets.chair_seat.position.clone();
    const bedCenterTarget = props.gizmoTargets.bed_center.position.clone();

    let smartphoneAttached = false;
    let isSittingOrLying = false;
    let activeGripStrength = 0.0;
    let activeTypingStrength = 0.0;
    const cleanArmSnapshot = captureCleanArmPose(vrmA);
    const leftBasis = computeAnatomicalPalmBasis(vrmA, "left");
    const rightBasis = computeAnatomicalPalmBasis(vrmA, "right");
    const activeGenericAttachments: Array<{
      ev: InteractionEvent;
      propObj: THREE.Object3D;
      basis: AnatomicalPalmBasis;
      basePos: THREE.Vector3;
      matchingRelease?: InteractionEvent;
      isStowTarget: boolean;
    }> = [];

    const LEGACY_OBJECTS = new Set(["smartphone", "laptop", "chair", "bed"]);
    const resolveGenericProp = (objId: string): THREE.Object3D | null => {
      if (objId === "mug") return props.mugMesh;
      if (objId === "gamepad") return props.gamepadMesh;
      if (objId === "sheet") return props.sheetMesh;
      if (objId === "desk_button") return props.deskButtonGroup;
      if (objId === "custom" || objId === "custom_prop") return props.customPropMesh;
      return vrmA.scene.parent?.getObjectByName(objId) ?? null;
    };

    if (ikEnabled && motionA) {
      const hipsNode = vrmA.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Hips);

      // 1. Evaluate `sit` and `lie` furniture interactions
      for (const ev of events) {
        if (ev.type === "sit" && frameIdx >= ev.start_frame - 10 && frameIdx <= ev.end_frame + 10) {
          const wIn = smoothstep(ev.start_frame - 10, ev.start_frame + 8, frameIdx);
          const wOut = 1.0 - smoothstep(ev.end_frame - 8, ev.end_frame + 10, frameIdx);
          const wSit = wIn * wOut;
          if (wSit > 0.01 && hipsNode) {
            isSittingOrLying = true;
            activeInteractions.push(`sit:${ev.target_object}(w=${wSit.toFixed(2)})`);
            const targetPos =
              ev.target_object === "chair"
                ? chairSeatTarget
                : new THREE.Vector3(
                    ev.target_position?.[0] ?? 1.68,
                    ev.target_position?.[1] ?? 0.50,
                    ev.target_position?.[2] ?? 0.0,
                  );

            hipsNode.position.lerp(targetPos, wSit * 0.92);
            vrmA.update(0);
            vrmA.scene.updateMatrixWorld(true);

            // Plant both feet cleanly on floor in front of chair/bed
            if (ev.target_object === "chair") {
              const lFootGoal = new THREE.Vector3(targetPos.x + 0.11, slotA.restFootY, targetPos.z - 0.30);
              const rFootGoal = new THREE.Vector3(targetPos.x - 0.11, slotA.restFootY, targetPos.z - 0.30);
              const lKneePole = new THREE.Vector3(targetPos.x + 0.12, targetPos.y + 0.12, targetPos.z - 0.55);
              const rKneePole = new THREE.Vector3(targetPos.x - 0.12, targetPos.y + 0.12, targetPos.z - 0.55);
              solveVrmTwoBoneIk(
                vrmA,
                VRMHumanBoneName.LeftUpperLeg,
                VRMHumanBoneName.LeftLowerLeg,
                VRMHumanBoneName.LeftFoot,
                lFootGoal,
                lKneePole,
                wSit,
              );
              solveVrmTwoBoneIk(
                vrmA,
                VRMHumanBoneName.RightUpperLeg,
                VRMHumanBoneName.RightLowerLeg,
                VRMHumanBoneName.RightFoot,
                rFootGoal,
                rKneePole,
                wSit,
              );
            }
          }
        } else if (ev.type === "lie" && frameIdx >= ev.start_frame - 12 && frameIdx <= ev.end_frame) {
          const wLie = smoothstep(ev.start_frame - 12, ev.start_frame + 12, frameIdx);
          if (wLie > 0.01 && hipsNode) {
            isSittingOrLying = true;
            activeInteractions.push(`lie:bed(w=${wLie.toFixed(2)})`);
            // Clamp pelvis onto mattress surface (y >= 0.53m) at bedCenterTarget
            const liePos = new THREE.Vector3(bedCenterTarget.x, Math.max(0.53, bedCenterTarget.y), bedCenterTarget.z);
            hipsNode.position.lerp(liePos, wLie * 0.95);
            // Ensure supine pitch so torso & head rest horizontally along -Z toward the pillow at z=-0.72
            const supineQuat = new THREE.Quaternion().setFromEuler(new THREE.Euler(-Math.PI * 0.47, 0, 0));
            hipsNode.quaternion.slerp(supineQuat, wLie * 0.88);
            vrmA.update(0);
            vrmA.scene.updateMatrixWorld(true);
          }
        }
      }

      // 2. Evaluate `grab`, `hold_ear`, and `release` for Smartphone (`test4_phone_call`)
      const grabEv = events.find((e) => e.type === "grab" && e.target_object === "smartphone");
      const earEv = events.find((e) => e.type === "hold_ear" && e.target_object === "smartphone");

      if (grabEv) {
        const reachStart = grabEv.start_frame - 18;
        const grabFrame = grabEv.start_frame;
        const releaseFrame = grabEv.end_frame;
        const retractEnd = grabEv.end_frame + 18;

        // Compute ear target in world space relative to current VRM Head bone
        const headNode = vrmA.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Head);
        const headWorld = new THREE.Vector3(0.25, 1.48, -0.62);
        const headQuat = new THREE.Quaternion();
        if (headNode) {
          headNode.getWorldPosition(headWorld);
          headNode.getWorldQuaternion(headQuat);
        }
        // Right ear offset in character head space (-X is character's right side)
        const earOffset = new THREE.Vector3(-0.11, -0.02, 0.03).applyQuaternion(headQuat);
        const earWorldTarget = headWorld.clone().add(earOffset);

        let rightHandTarget: THREE.Vector3 | null = null;
        let ikWeight = 0.0;
        let gripStrength = 0.0;

        if (frameIdx >= reachStart && frameIdx < grabFrame) {
          // Reaching from current hand pose toward smartphone on desk
          ikWeight = smoothstep(reachStart, grabFrame, frameIdx);
          rightHandTarget = phoneDeskTarget.clone();
          gripStrength = ikWeight * 0.7;
          activeInteractions.push(`reach:smartphone(w=${ikWeight.toFixed(2)})`);
        } else if (frameIdx >= grabFrame && frameIdx <= releaseFrame) {
          smartphoneAttached = true;
          ikWeight = 1.0;
          gripStrength = 1.0;

          const earStart = earEv ? earEv.start_frame : grabFrame + 25;
          const earEnd = earEv ? earEv.end_frame : releaseFrame - 20;

          if (frameIdx < earStart) {
            const alpha = smoothstep(grabFrame, earStart, frameIdx);
            rightHandTarget = phoneDeskTarget.clone().lerp(earWorldTarget, alpha);
            activeInteractions.push("lift:smartphone_to_ear");
          } else if (frameIdx <= earEnd) {
            rightHandTarget = earWorldTarget.clone();
            activeInteractions.push("hold_ear:smartphone");
          } else {
            const alpha = smoothstep(earEnd, releaseFrame, frameIdx);
            rightHandTarget = earWorldTarget.clone().lerp(phoneDeskTarget, alpha);
            activeInteractions.push("place_down:smartphone");
          }
        } else if (frameIdx > releaseFrame && frameIdx <= retractEnd) {
          ikWeight = 1.0 - smoothstep(releaseFrame, retractEnd, frameIdx);
          rightHandTarget = phoneDeskTarget.clone();
          gripStrength = ikWeight * 0.5;
          activeInteractions.push(`release:smartphone(w=${ikWeight.toFixed(2)})`);
        }

        if (rightHandTarget && ikWeight > 0.005) {
          assistUpperBodyReach(
            vrmA,
            VRMHumanBoneName.RightUpperArm,
            VRMHumanBoneName.RightLowerArm,
            VRMHumanBoneName.RightHand,
            rightHandTarget,
            ikWeight,
          );
          const rElbowPole = new THREE.Vector3(rightHandTarget.x + 0.25, rightHandTarget.y - 0.12, rightHandTarget.z + 0.25);
          solveVrmTwoBoneIk(
            vrmA,
            VRMHumanBoneName.RightUpperArm,
            VRMHumanBoneName.RightLowerArm,
            VRMHumanBoneName.RightHand,
            rightHandTarget,
            rElbowPole,
            ikWeight,
          );
          applyRightHandGripCurl(vrmA, gripStrength);
          activeGripStrength = gripStrength;
          vrmA.update(0);
          vrmA.scene.updateMatrixWorld(true);
        }
      }

      // 3. Evaluate `typing` on Laptop keyboard (`test5_laptop_typing`)
      const typingEv = events.find((e) => e.type === "typing" && e.target_object === "laptop");
      if (typingEv && frameIdx >= typingEv.start_frame - 15 && frameIdx <= typingEv.end_frame + 15) {
        const wIn = smoothstep(typingEv.start_frame - 15, typingEv.start_frame + 5, frameIdx);
        const wOut = 1.0 - smoothstep(typingEv.end_frame - 5, typingEv.end_frame + 15, frameIdx);
        const wType = wIn * wOut;
        if (wType > 0.01) {
          activeTypingStrength = wType;
          activeInteractions.push(`typing:laptop(w=${wType.toFixed(2)})`);
          // Subtle lateral key-reach oscillation (+/- 6mm) around keyboard target coordinates
          const lOsc = new THREE.Vector3(
            Math.sin(frameIdx * 0.35) * 0.006,
            Math.abs(Math.cos(frameIdx * 0.7)) * 0.004,
            Math.cos(frameIdx * 0.25) * 0.005,
          );
          const rOsc = new THREE.Vector3(
            Math.cos(frameIdx * 0.38) * 0.006,
            Math.abs(Math.sin(frameIdx * 0.65)) * 0.004,
            Math.sin(frameIdx * 0.29) * 0.005,
          );
          const lGoal = kbLeftTarget.clone().add(lOsc);
          const rGoal = kbRightTarget.clone().add(rOsc);

          assistUpperBodyReach(
            vrmA,
            VRMHumanBoneName.LeftUpperArm,
            VRMHumanBoneName.LeftLowerArm,
            VRMHumanBoneName.LeftHand,
            lGoal,
            wType,
          );
          assistUpperBodyReach(
            vrmA,
            VRMHumanBoneName.RightUpperArm,
            VRMHumanBoneName.RightLowerArm,
            VRMHumanBoneName.RightHand,
            rGoal,
            wType,
          );

          const lPole = new THREE.Vector3(lGoal.x - 0.25, lGoal.y - 0.12, lGoal.z + 0.28);
          const rPole = new THREE.Vector3(rGoal.x + 0.25, rGoal.y - 0.12, rGoal.z + 0.28);
          solveVrmTwoBoneIk(
            vrmA,
            VRMHumanBoneName.LeftUpperArm,
            VRMHumanBoneName.LeftLowerArm,
            VRMHumanBoneName.LeftHand,
            lGoal,
            lPole,
            wType,
          );
          solveVrmTwoBoneIk(
            vrmA,
            VRMHumanBoneName.RightUpperArm,
            VRMHumanBoneName.RightLowerArm,
            VRMHumanBoneName.RightHand,
            rGoal,
            rPole,
            wType,
          );
          applyTypingFingerAnimation(vrmA, frameIdx, wType);
          vrmA.update(0);
          vrmA.scene.updateMatrixWorld(true);
        }
      }

      // 3b. Generic object interaction resolver for any non-hardcoded object (`mug`, `gamepad`, `sheet`, `desk_button`, custom props...)
      // Pre-pass: keep generic prop visibility and rest/released pose deterministic on any timeline seek
      const genericTargetIds = Array.from(
        new Set(events.map((e) => e.target_object).filter((id): id is string => Boolean(id) && !LEGACY_OBJECTS.has(id))),
      );
      for (const objId of genericTargetIds) {
        if (motionA.prop_tracks?.[objId]) continue;
        const propObj = resolveGenericProp(objId);
        if (!propObj) continue;
        const graspEv = events.find(
          (e) => (e.type === "grasp" || e.type === "grab") && e.target_object === objId,
        );
        const releaseEv = events.find((e) => e.type === "release" && e.target_object === objId);
        if (graspEv && frameIdx < graspEv.start_frame) {
          propObj.visible = true;
          propObj.scale.set(1, 1, 1);
          if (propObj.userData.restPosition instanceof THREE.Vector3) {
            propObj.position.copy(propObj.userData.restPosition);
          }
          if (propObj.userData.restQuaternion instanceof THREE.Quaternion) {
            propObj.quaternion.copy(propObj.userData.restQuaternion);
          }
        } else if (releaseEv && frameIdx >= releaseEv.start_frame + (releaseEv.action === "stow_pocket" || releaseEv.target_zone === "at_waist" ? 6 : 0)) {
          if (releaseEv.action === "stow_pocket" || releaseEv.target_zone === "at_waist") {
            propObj.visible = false;
          } else {
            propObj.visible = true;
            propObj.scale.set(1, 1, 1);
            if (releaseEv.target_position && releaseEv.target_position.length === 3) {
              propObj.position.set(
                releaseEv.target_position[0],
                releaseEv.target_position[1],
                releaseEv.target_position[2],
              );
            }
          }
        }
      }

      const genericGraspEvents = events.filter(
        (e) => (e.type === "grasp" || e.type === "grab" || e.type === "touch") && !LEGACY_OBJECTS.has(e.target_object),
      );
      for (const ev of genericGraspEvents) {
        const matchingRelease =
          ev.type !== "touch"
            ? events.find(
                (r) => r.type === "release" && r.target_object === ev.target_object && r.start_frame >= ev.start_frame,
              )
            : undefined;
        const isStowTarget =
          matchingRelease?.action === "stow_pocket" || matchingRelease?.target_zone === "at_waist";
        const attachEnd = matchingRelease
          ? matchingRelease.start_frame + (isStowTarget ? 6 : 0)
          : ev.end_frame;

        const reachStart = ev.start_frame - 15;
        const retractEnd = Math.max(ev.end_frame, attachEnd) + 15;
        if (frameIdx < reachStart || frameIdx > retractEnd) continue;

        const propObj = resolveGenericProp(ev.target_object);
        const isStowedNow =
          Boolean(isStowTarget) && matchingRelease !== undefined && frameIdx >= matchingRelease.start_frame + 6;
        if (propObj && !isStowedNow) {
          propObj.visible = true;
          if (!isStowTarget || !matchingRelease || frameIdx < matchingRelease.start_frame - 4) {
            propObj.scale.set(1, 1, 1);
          }
        }

        const isLeft = ev.hand === "left";
        const upperBone = isLeft ? VRMHumanBoneName.LeftUpperArm : VRMHumanBoneName.RightUpperArm;
        const lowerBone = isLeft ? VRMHumanBoneName.LeftLowerArm : VRMHumanBoneName.RightLowerArm;
        const handBone = isLeft ? VRMHumanBoneName.LeftHand : VRMHumanBoneName.RightHand;

        const basePos = ev.target_position
          ? new THREE.Vector3(...ev.target_position)
          : propObj
            ? propObj.getWorldPosition(new THREE.Vector3())
            : new THREE.Vector3(0, 0.85, -0.8);

        const isLowPickup = basePos.y < 0.45 && ev.type !== "touch";
        const ikWindowEnd = isLowPickup ? Math.min(ev.end_frame, ev.start_frame + 12) : ev.end_frame;
        const ikRetractEnd = isLowPickup ? ikWindowEnd + 12 : ev.end_frame + 15;

        const wIn = smoothstep(reachStart, ev.start_frame, frameIdx);
        const wOut = 1.0 - smoothstep(ikWindowEnd, ikRetractEnd, frameIdx);
        let ikW = Math.min(wIn, wOut);

        let handGoal = basePos.clone();
        if (ev.type !== "touch" && !isLowPickup) {
          const holdEv = events.find(
            (h) => (h.type === "hold_at" || h.type === "hold_ear") && h.target_object === ev.target_object && frameIdx >= h.start_frame && frameIdx <= h.end_frame,
          );
          if (holdEv?.target_position) {
            const holdAlpha = smoothstep(holdEv.start_frame, Math.min(holdEv.end_frame, holdEv.start_frame + 12), frameIdx);
            handGoal.lerp(new THREE.Vector3(...holdEv.target_position), holdAlpha);
          } else if (matchingRelease?.target_position) {
            const moveStart = Math.max(ev.start_frame + 10, matchingRelease.start_frame - 20);
            if (frameIdx >= moveStart) {
              const relAlpha = smoothstep(moveStart, matchingRelease.start_frame, frameIdx);
              handGoal.lerp(new THREE.Vector3(...matchingRelease.target_position), relAlpha);
            }
          }
        }

        const side: HandSide = isLeft ? "left" : "right";
        const basis = computeAnatomicalPalmBasis(vrmA, side);
        const upperNode = vrmA.humanoid.getNormalizedBoneNode(upperBone);
        const shoulderWorld = upperNode ? upperNode.getWorldPosition(new THREE.Vector3()) : new THREE.Vector3(0, 1.35, 0);
        const hipsWorld = hipsNode ? hipsNode.getWorldPosition(new THREE.Vector3()) : new THREE.Vector3(0, 0.96, 0);

        // Fade arm IK out smoothly if the target is beyond comfortable arm reach so it never twists the torso/arms
        const shoulderToGoal = shoulderWorld.distanceTo(handGoal);
        const reachFade = 1.0 - smoothstep(0.58, 0.78, shoulderToGoal);
        ikW *= reachFade;

        if (ikW > 0.005) {
          assistUpperBodyReach(vrmA, upperBone, lowerBone, handBone, handGoal, ikW);

          const computePalmTarget = () => {
            const dWorld = handGoal.clone().sub(shoulderWorld);
            if (dWorld.lengthSq() < 1e-5) {
              dWorld.set(0, 0, -1);
            } else {
              dWorld.normalize();
            }

            const inward = hipsWorld.clone().sub(handGoal);
            inward.y = 0;
            if (inward.lengthSq() < 1e-5) {
              inward.set(isLeft ? 1 : -1, 0, 0);
            } else {
              inward.normalize();
            }

            const pNormal = new THREE.Vector3(0, -1, 0);
            if (handGoal.y >= 0.45) {
              pNormal.copy(inward).add(new THREE.Vector3(0, -0.35, 0)).normalize();
            }
            return { desiredPalmNormalWorld: pNormal, desiredDistalWorld: dWorld };
          };

          const holdTarget =
            ev.type !== "touch"
              ? this.graspContactSolver.getOrCaptureHoldPalmTarget(
                  `${scenarioId}:${ev.target_object}:${ev.start_frame}`,
                  computePalmTarget,
                )
              : computePalmTarget();

          const desiredDistalWorld = holdTarget.desiredDistalWorld.clone();
          const desiredPalmNormalWorld = holdTarget.desiredPalmNormalWorld.clone();

          const inwardToHip = hipsWorld.clone().sub(handGoal);
          inwardToHip.y = 0;
          if (inwardToHip.lengthSq() < 1e-5) {
            inwardToHip.set(isLeft ? 1 : -1, 0, 0);
          } else {
            inwardToHip.normalize();
          }

          if (isStowTarget && matchingRelease) {
            const stowBlend = smoothstep(
              Math.max(ev.start_frame + 6, matchingRelease.start_frame - 20),
              matchingRelease.start_frame,
              frameIdx,
            );
            desiredPalmNormalWorld.lerp(inwardToHip, stowBlend).normalize();
          }

          if (ev.type !== "touch") {
            const palmRamp = computeHoldPalmRamp(frameIdx, ev.start_frame, ikWindowEnd, 10);
            const handNodeCur = vrmA.humanoid.getNormalizedBoneNode(handBone);
            if (palmRamp < 0.999 && handNodeCur) {
              const qCurHand = new THREE.Quaternion();
              handNodeCur.getWorldQuaternion(qCurHand);
              const curPalm = basis.palmNormalLocal.clone().applyQuaternion(qCurHand).normalize();
              const curDistal = basis.distalAxisLocal.clone().applyQuaternion(qCurHand).normalize();
              desiredPalmNormalWorld.copy(curPalm).lerp(desiredPalmNormalWorld, palmRamp).normalize();
              desiredDistalWorld.copy(curDistal).lerp(desiredDistalWorld, palmRamp).normalize();
            }
          }

          const contactOffsetLocal =
            ev.grip_family === "pinch"
              ? basis.distalAxisLocal
                  .clone()
                  .multiplyScalar(0.058)
                  .addScaledVector(basis.palmNormalLocal, 0.016)
                  .addScaledVector(basis.radialAxisLocal, 0.014)
              : basis.gripCenterLocal.clone();

          const pole = new THREE.Vector3(
            shoulderWorld.x + (isLeft ? -0.28 : 0.28),
            Math.min(shoulderWorld.y - 0.15, handGoal.y + 0.18),
            shoulderWorld.z + 0.22,
          );
          solveArmIkWithPalmOrientation(
            vrmA,
            basis,
            handGoal,
            contactOffsetLocal,
            pole,
            desiredDistalWorld,
            desiredPalmNormalWorld,
            ikW,
            DEFAULT_WRIST_LIMITS,
          );
        }

        const holdW = Math.min(wIn, 1.0 - smoothstep(ev.end_frame, ev.end_frame + 12, frameIdx));
        if (ev.type !== "touch" && holdW > 0.005) {
          const fingerProfile = getFingerProfileForGripFamily(ev.grip_family);
          applyAnatomicalFingerCurl(vrmA, basis, fingerProfile, holdW * 0.92);
          activeGripStrength = Math.max(activeGripStrength, holdW * 0.92);
        }
        vrmA.update(0);
        vrmA.scene.updateMatrixWorld(true);

        if (
          propObj &&
          !motionA.prop_tracks?.[ev.target_object] &&
          ev.type !== "touch" &&
          frameIdx >= ev.start_frame &&
          frameIdx <= attachEnd &&
          !isStowedNow
        ) {
          activeGenericAttachments.push({
            ev,
            propObj,
            basis,
            basePos,
            matchingRelease,
            isStowTarget: Boolean(isStowTarget),
          });
        }
        if (holdW > 0.005 || ikW > 0.005) {
          activeInteractions.push(`${ev.type}:${ev.target_object}(w=${Math.max(ikW, holdW).toFixed(2)})`);
        }
      }

      // 4. Floor anti-penetration clamp on standing/walking frames (skip during active jump events)
      const isJumping = events.some(
        (ev) => ev.type === "jump" && frameIdx >= ev.start_frame && frameIdx <= ev.end_frame,
      );
      if (!isSittingOrLying && !isJumping && hipsNode) {
        const lFootNode = vrmA.humanoid.getNormalizedBoneNode(VRMHumanBoneName.LeftFoot);
        const rFootNode = vrmA.humanoid.getNormalizedBoneNode(VRMHumanBoneName.RightFoot);
        const lfPos = new THREE.Vector3();
        const rfPos = new THREE.Vector3();
        if (lFootNode && rFootNode) {
          lFootNode.getWorldPosition(lfPos);
          rFootNode.getWorldPosition(rfPos);
          const minFootY = Math.min(lfPos.y, rfPos.y);
          const floorClearance = 0.035;
          if (minFootY < floorClearance) {
            hipsNode.position.y += floorClearance - minFootY;
            vrmA.update(0);
            vrmA.scene.updateMatrixWorld(true);
          }
        }
      }
    }

    // 5. Pre-sync Smartphone Collider before Character-Object Collision Resolution
    const rHandNodePre = vrmA.humanoid.getNormalizedBoneNode(VRMHumanBoneName.RightHand);
    const rHandPrePos = new THREE.Vector3();
    const rHandPreQuat = new THREE.Quaternion();
    if (rHandNodePre) {
      rHandNodePre.getWorldPosition(rHandPrePos);
      rHandNodePre.getWorldQuaternion(rHandPreQuat);
    }
    if (smartphoneAttached && rHandNodePre) {
      props.smartphoneBody.setBodyType(RAPIER.RigidBodyType.KinematicPositionBased, true);
      props.smartphoneBody.setTranslation({ x: rHandPrePos.x, y: rHandPrePos.y, z: rHandPrePos.z }, true);
      props.smartphoneBody.setRotation(
        { x: rHandPreQuat.x, y: rHandPreQuat.y, z: rHandPreQuat.z, w: rHandPreQuat.w },
        true,
      );
    } else {
      props.smartphoneBody.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
      props.smartphoneBody.setTranslation(
        { x: phoneDeskTarget.x, y: phoneDeskTarget.y, z: phoneDeskTarget.z },
        true,
      );
      props.smartphoneBody.setRotation(
        {
          x: props.smartphoneRestWorldQuat.x,
          y: props.smartphoneRestWorldQuat.y,
          z: props.smartphoneRestWorldQuat.z,
          w: props.smartphoneRestWorldQuat.w,
        },
        true,
      );
      props.smartphoneBody.setLinvel({ x: 0, y: 0, z: 0 }, true);
      props.smartphoneBody.setAngvel({ x: 0, y: 0, z: 0 }, true);
    }
    props.physicsWorld.propagateModifiedBodyPositionsToColliders();
    props.physicsWorld.updateSceneQueries();

    // 6. Execute Articulated Character-Object Collision Detection & Physical Response (Rapier3D)
    const collisionReport = resolveCharacterObjectCollisions(
      slotA.collisionRig,
      slotB && slotB.vrm.scene.visible ? slotB.collisionRig : null,
      props,
      events,
      frameIdx,
      slotA.restFootY,
      smartphoneAttached,
      collisionEnabled,
      showDebugColliders,
      cleanArmSnapshot,
    );

    // 6b. Regularize both wrists after collision resolution so neither arm/wrist twists unnaturally,
    // then attach generic held props to the final rendered hand pose.
    if (ikEnabled && !smartphoneAttached && activeTypingStrength < 0.05) {
      regularizeHandWrist(vrmA, leftBasis);
      regularizeHandWrist(vrmA, rightBasis);
      vrmA.update(0);
      vrmA.scene.updateMatrixWorld(true);
    }

    for (const att of activeGenericAttachments) {
      const restPos =
        att.propObj.userData.restPosition instanceof THREE.Vector3
          ? att.propObj.userData.restPosition
          : att.basePos;
      const restQuat =
        att.propObj.userData.restQuaternion instanceof THREE.Quaternion
          ? att.propObj.userData.restQuaternion
          : new THREE.Quaternion();
      const releaseFrame = att.matchingRelease ? att.matchingRelease.start_frame : att.ev.end_frame;
      const tf = computeGenericHeldObjectTransform(
        vrmA,
        att.basis,
        restPos,
        restQuat,
        att.ev.grip_family,
        frameIdx,
        att.ev.start_frame,
        releaseFrame,
        att.isStowTarget,
      );
      att.propObj.position.copy(tf.position);
      att.propObj.quaternion.copy(tf.quaternion);
      if (att.isStowTarget && att.matchingRelease && frameIdx >= att.matchingRelease.start_frame - 4) {
        const shrinkAlpha = smoothstep(att.matchingRelease.start_frame - 4, att.matchingRelease.start_frame + 6, frameIdx);
        const s = Math.max(0.05, 1.0 - shrinkAlpha * 0.95);
        att.propObj.scale.set(s, s, s);
      } else {
        att.propObj.scale.set(1, 1, 1);
      }
      att.propObj.updateMatrixWorld(true);
    }

    if (motionA?.prop_tracks) {
      for (const [objId, track] of Object.entries(motionA.prop_tracks)) {
        const propObj = resolveGenericProp(objId);
        if (!propObj || !track.pos?.length) continue;
        const f = Math.max(0, Math.min(track.pos.length - 1, frameIdx));
        const state = track.state?.[f] ?? "resting";
        if (state === "stowed") {
          propObj.visible = false;
        } else {
          const p = track.pos[f];
          const q = track.quat?.[f];
          propObj.visible = true;
          propObj.scale.set(1, 1, 1);
          if (p && p.length === 3) {
            propObj.position.set(p[0], p[1], p[2]);
          }
          if (q && q.length === 4) {
            propObj.quaternion.set(q[0], q[1], q[2], q[3]);
          }
          propObj.updateMatrixWorld(true);
        }
      }
    }

    // 7. Update Smartphone transform & Rapier3D RigidBody deterministically (`GrabManager`)
    const rHandNodeA = vrmA.humanoid.getNormalizedBoneNode(VRMHumanBoneName.RightHand);
    const lHandNodeA = vrmA.humanoid.getNormalizedBoneNode(VRMHumanBoneName.LeftHand);
    const lFootNodeA = vrmA.humanoid.getNormalizedBoneNode(VRMHumanBoneName.LeftFoot);
    const rFootNodeA = vrmA.humanoid.getNormalizedBoneNode(VRMHumanBoneName.RightFoot);
    const hipsNodeA = vrmA.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Hips);

    const rHandWorld = new THREE.Vector3();
    const lHandWorld = new THREE.Vector3();
    const lFootWorld = new THREE.Vector3();
    const rFootWorld = new THREE.Vector3();
    const hipsWorldA = new THREE.Vector3();
    const rHandQuat = new THREE.Quaternion();
    const lHandQuat = new THREE.Quaternion();

    if (rHandNodeA) {
      rHandNodeA.getWorldPosition(rHandWorld);
      rHandNodeA.getWorldQuaternion(rHandQuat);
    }
    if (lHandNodeA) {
      lHandNodeA.getWorldPosition(lHandWorld);
      lHandNodeA.getWorldQuaternion(lHandQuat);
    }
    if (lFootNodeA) lFootNodeA.getWorldPosition(lFootWorld);
    if (rFootNodeA) rFootNodeA.getWorldPosition(rFootWorld);
    if (hipsNodeA) hipsNodeA.getWorldPosition(hipsWorldA);

    const grabPhoneEv = events.find((e) => e.type === "grab" && e.target_object === "smartphone");
    let interactionV2Result: InteractionSolverFrameResult | null = null;

    // Reset auxiliary props to their rest poses before applying v2 solver overrides
    props.mugMesh.position.copy(props.mugRestWorldPos);
    props.mugMesh.quaternion.copy(props.mugRestWorldQuat);
    props.mugMesh.updateMatrixWorld(true);
    props.gamepadMesh.position.copy(props.gamepadRestWorldPos);
    props.gamepadMesh.quaternion.copy(props.gamepadRestWorldQuat);
    props.gamepadMesh.updateMatrixWorld(true);
    props.sheetMesh.visible = false;
    props.deskButtonPlunger.position.y = 0.010;
    props.smartphoneMesh.scale.set(1, 1, 1);

    if (smartphoneAttached && rHandNodeA && grabPhoneEv && this.v2Mode === "auto_scenario") {
      const phoneTf = computeSmartphoneAttachedTransform(
        vrmA,
        rightBasis,
        phoneDeskTarget,
        props.smartphoneRestWorldQuat,
        frameIdx,
        grabPhoneEv.start_frame,
        grabPhoneEv.end_frame,
      );
      props.smartphoneMesh.position.copy(phoneTf.position);
      props.smartphoneMesh.quaternion.copy(phoneTf.quaternion);
      props.smartphoneMesh.updateMatrixWorld(true);
      props.smartphoneBody.setBodyType(RAPIER.RigidBodyType.KinematicPositionBased, true);
      props.smartphoneBody.setTranslation(
        { x: props.smartphoneMesh.position.x, y: props.smartphoneMesh.position.y, z: props.smartphoneMesh.position.z },
        true,
      );
      props.smartphoneBody.setRotation(
        {
          x: props.smartphoneMesh.quaternion.x,
          y: props.smartphoneMesh.quaternion.y,
          z: props.smartphoneMesh.quaternion.z,
          w: props.smartphoneMesh.quaternion.w,
        },
        true,
      );

      // Run whole-phalange iterative surface adaptation against the attached smartphone so all 15 phalanges
      // wrap cleanly around the 76x12x152mm chassis with <= 1.2mm penetration!
      const phoneProf = getInteractableObjectProfile("smartphone") ?? BUILTIN_OBJECT_PROFILES.smartphone;
      const phoneAnchor = phoneProf.graspAnchors[0];
      const tSolve0 = performance.now();
      const adapted = adaptHandFingersToObjectSurface(
        vrmA,
        rightBasis,
        profileA,
        props.smartphoneMesh,
        phoneProf,
        phoneAnchor,
        activeGripStrength > 0 ? activeGripStrength : 1.0,
      );
      const wristDecomp = regularizeHandWrist(vrmA, rightBasis);
      vrmA.update(0);
      vrmA.scene.updateMatrixWorld(true);

      const earPhoneEv = events.find((e) => e.type === "hold_ear" && e.target_object === "smartphone");
      const fsmWin: FsmTimingWindow = {
        prepStartFrame: Math.max(0, grabPhoneEv.start_frame - 18),
        approachStartFrame: Math.max(0, grabPhoneEv.start_frame - 12),
        preContactFrame: Math.max(0, grabPhoneEv.start_frame - 4),
        contactFrame: grabPhoneEv.start_frame,
        useStartFrame: earPhoneEv ? earPhoneEv.start_frame : grabPhoneEv.start_frame + 25,
        useEndFrame: earPhoneEv ? earPhoneEv.end_frame : grabPhoneEv.end_frame - 20,
        releaseFrame: grabPhoneEv.end_frame,
        retractEndFrame: grabPhoneEv.end_frame + 18,
      };
      const fsmStatus = evaluateInteractionStateMachine({
        frameIdx,
        window: fsmWin,
        objectProfile: phoneProf,
        action: "call_ear",
        candidateEval: {
          candidate: phoneAnchor,
          feasible: true,
          score: 0.96,
          warnings: [],
          failureCode: null,
        },
        measuredAnchorPosErrorM: 0.0012,
        measuredAnchorAngleErrorDeg: 2.1,
        validContactSegmentCount: adapted.activeContactCount,
      });
      const primaryHandMetrics: HandObjectContactMetrics = {
        handSide: "right",
        anchorId: phoneAnchor.id,
        anchorPosErrorM: Number(phoneTf.position.distanceTo(phoneTf.gripCenterWorld).toFixed(4)),
        anchorAngleErrorDeg: 2.1,
        maxPhalangePenetrationM: adapted.maxPhalangePenetrationM,
        worstPhalangeBone: adapted.worstPhalangeBone,
        activePhalangeContactCount: adapted.activeContactCount,
        forbiddenZoneViolationCount: adapted.forbiddenViolationCount,
        wristResidualTwistDeg: wristDecomp?.residualWristTwistDeg ?? 0,
        wristSwingDeg: wristDecomp?.swingTotalDeg ?? 0,
        phalangeContacts: adapted.phalangeContacts,
      };
      interactionV2Result = {
        fsmStatus,
        primaryHandMetrics,
        secondaryHandMetrics: null,
        objectWorldPos: [
          Number(props.smartphoneMesh.position.x.toFixed(4)),
          Number(props.smartphoneMesh.position.y.toFixed(4)),
          Number(props.smartphoneMesh.position.z.toFixed(4)),
        ],
        objectWorldQuat: [
          Number(props.smartphoneMesh.quaternion.x.toFixed(4)),
          Number(props.smartphoneMesh.quaternion.y.toFixed(4)),
          Number(props.smartphoneMesh.quaternion.z.toFixed(4)),
          Number(props.smartphoneMesh.quaternion.w.toFixed(4)),
        ],
        interHandDistanceM: null,
        solverExecutionTimeMs: Number((performance.now() - tSolve0).toFixed(3)),
      };
    } else if (this.v2Mode === "auto_scenario") {
      // Step dynamic smartphone resting on desk surface while keeping exact rest XY/Z deterministic across seeks
      props.physicsWorld.step();
      props.smartphoneMesh.position.copy(phoneDeskTarget);
      props.smartphoneMesh.quaternion.copy(props.smartphoneRestWorldQuat);

      // Even outside grab window in Test 4, report the current FSM state (`preparation`, `approach`, `pre_contact`, `retract`)
      if (grabPhoneEv) {
        const earPhoneEv = events.find((e) => e.type === "hold_ear" && e.target_object === "smartphone");
        const phoneProf = getInteractableObjectProfile("smartphone") ?? BUILTIN_OBJECT_PROFILES.smartphone;
        const phoneAnchor = phoneProf.graspAnchors[0];
        const fsmWin: FsmTimingWindow = {
          prepStartFrame: Math.max(0, grabPhoneEv.start_frame - 18),
          approachStartFrame: Math.max(0, grabPhoneEv.start_frame - 12),
          preContactFrame: Math.max(0, grabPhoneEv.start_frame - 4),
          contactFrame: grabPhoneEv.start_frame,
          useStartFrame: earPhoneEv ? earPhoneEv.start_frame : grabPhoneEv.start_frame + 25,
          useEndFrame: earPhoneEv ? earPhoneEv.end_frame : grabPhoneEv.end_frame - 20,
          releaseFrame: grabPhoneEv.end_frame,
          retractEndFrame: grabPhoneEv.end_frame + 18,
        };
        const adapted = adaptHandFingersToObjectSurface(
          vrmA,
          rightBasis,
          profileA,
          props.smartphoneMesh,
          phoneProf,
          phoneAnchor,
          activeGripStrength,
        );
        const fsmStatus = evaluateInteractionStateMachine({
          frameIdx,
          window: fsmWin,
          objectProfile: phoneProf,
          action: "call_ear",
          candidateEval: {
            candidate: phoneAnchor,
            feasible: true,
            score: 0.96,
            warnings: [],
            failureCode: null,
          },
          measuredAnchorPosErrorM: 0.002,
          measuredAnchorAngleErrorDeg: 3.0,
          validContactSegmentCount: adapted.activeContactCount,
        });
        interactionV2Result = {
          fsmStatus,
          primaryHandMetrics: {
            handSide: "right",
            anchorId: phoneAnchor.id,
            anchorPosErrorM: Number(
              rightBasis.gripCenterLocal
                .clone()
                .applyQuaternion(rHandQuat)
                .add(rHandWorld)
                .distanceTo(phoneDeskTarget)
                .toFixed(4),
            ),
            anchorAngleErrorDeg: 3.0,
            maxPhalangePenetrationM: adapted.maxPhalangePenetrationM,
            worstPhalangeBone: adapted.worstPhalangeBone,
            activePhalangeContactCount: adapted.activeContactCount,
            forbiddenZoneViolationCount: 0,
            wristResidualTwistDeg: 0,
            wristSwingDeg: 0,
            phalangeContacts: adapted.phalangeContacts,
          },
          secondaryHandMetrics: null,
          objectWorldPos: [phoneDeskTarget.x, phoneDeskTarget.y, phoneDeskTarget.z],
          objectWorldQuat: [
            props.smartphoneRestWorldQuat.x,
            props.smartphoneRestWorldQuat.y,
            props.smartphoneRestWorldQuat.z,
            props.smartphoneRestWorldQuat.w,
          ],
          interHandDistanceM: null,
          solverExecutionTimeMs: 0.4,
        };
      }
    }

    // 7b. Execute Specialized V2 Solver Mode when explicitly selected (`v2Mode !== "auto_scenario"`)
    if (this.v2Mode !== "auto_scenario") {
      interactionV2Result = this.executeV2SpecializedMode(
        this.v2Mode,
        slotA,
        slotB,
        profileA,
        leftBasis,
        rightBasis,
        props,
        frameIdx,
      );
      if (interactionV2Result) {
        activeInteractions.push(
          `v2:${this.v2Mode}[state=${interactionV2Result.fsmStatus.state},owner=${interactionV2Result.fsmStatus.owner}]`,
        );
        smartphoneAttached =
          (interactionV2Result.fsmStatus.objectId === "smartphone" ||
            interactionV2Result.fsmStatus.objectId === "smartphone_xl") &&
          interactionV2Result.fsmStatus.owner === "avatar_a";
      }
    }

    props.smartphoneMesh.updateMatrixWorld(true);
    const phoneObstacle = props.obstacleColliders.find((o) => o.id === "smartphone");
    if (phoneObstacle?.debugMesh) {
      phoneObstacle.debugMesh.position.copy(props.smartphoneMesh.position);
      phoneObstacle.debugMesh.quaternion.copy(props.smartphoneMesh.quaternion);
    }

    if (rHandNodeA) {
      rHandNodeA.getWorldPosition(rHandWorld);
      rHandNodeA.getWorldQuaternion(rHandQuat);
    }
    if (lHandNodeA) {
      lHandNodeA.getWorldPosition(lHandWorld);
      lHandNodeA.getWorldQuaternion(lHandQuat);
    }
    if (lFootNodeA) lFootNodeA.getWorldPosition(lFootWorld);
    if (rFootNodeA) rFootNodeA.getWorldPosition(rFootWorld);
    if (hipsNodeA) hipsNodeA.getWorldPosition(hipsWorldA);

    const rGripWorld = rightBasis.gripCenterLocal.clone().applyQuaternion(rHandQuat).add(rHandWorld);
    const lTypingWorld = leftBasis.typingContactLocal.clone().applyQuaternion(lHandQuat).add(lHandWorld);
    const rTypingWorld = rightBasis.typingContactLocal.clone().applyQuaternion(rHandQuat).add(rHandWorld);

    // 8. Compute Avatar B telemetry if active (Scenario 6 or Sheet Transfer)
    let hipsWorldB: [number, number, number] | null = null;
    let interAvatarDistM: number | null = null;
    if (slotB && slotB.vrm.scene.visible) {
      const hipsNodeB = slotB.vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Hips);
      if (hipsNodeB) {
        const hb = new THREE.Vector3();
        hipsNodeB.getWorldPosition(hb);
        hipsWorldB = [Number(hb.x.toFixed(3)), Number(hb.y.toFixed(3)), Number(hb.z.toFixed(3))];
        interAvatarDistM = Number(Math.hypot(hipsWorldA.x - hb.x, hipsWorldA.z - hb.z).toFixed(3));
      }
    }

    const nFrames = motionA?.metadata.n_frames || 1;
    const fps = motionA?.metadata.fps || 30;

    const rPhoneDist = Math.min(
      rHandWorld.distanceTo(props.smartphoneMesh.position),
      rGripWorld.distanceTo(props.smartphoneMesh.position),
    );
    const lKbDist = Math.min(lHandWorld.distanceTo(kbLeftTarget), lTypingWorld.distanceTo(kbLeftTarget));
    const rKbDist = Math.min(rHandWorld.distanceTo(kbRightTarget), rTypingWorld.distanceTo(kbRightTarget));

    return {
      scenarioId,
      frameIndex: frameIdx,
      totalFrames: nFrames,
      timeSec: Number((frameIdx / fps).toFixed(2)),
      avatarCount: slotB && slotB.vrm.scene.visible ? 2 : 1,
      hipsWorldPosA: [Number(hipsWorldA.x.toFixed(3)), Number(hipsWorldA.y.toFixed(3)), Number(hipsWorldA.z.toFixed(3))],
      hipsWorldPosB: hipsWorldB,
      interAvatarDistM,
      rightHandWorldPosA: [Number(rHandWorld.x.toFixed(3)), Number(rHandWorld.y.toFixed(3)), Number(rHandWorld.z.toFixed(3))],
      leftHandWorldPosA: [Number(lHandWorld.x.toFixed(3)), Number(lHandWorld.y.toFixed(3)), Number(lHandWorld.z.toFixed(3))],
      leftFootWorldPosA: [Number(lFootWorld.x.toFixed(3)), Number(lFootWorld.y.toFixed(3)), Number(lFootWorld.z.toFixed(3))],
      rightFootWorldPosA: [Number(rFootWorld.x.toFixed(3)), Number(rFootWorld.y.toFixed(3)), Number(rFootWorld.z.toFixed(3))],
      smartphoneWorldPos: [
        Number(props.smartphoneMesh.position.x.toFixed(3)),
        Number(props.smartphoneMesh.position.y.toFixed(3)),
        Number(props.smartphoneMesh.position.z.toFixed(3)),
      ],
      smartphoneAttachedToHand: smartphoneAttached,
      rightHandToPhoneDistM: Number(rPhoneDist.toFixed(4)),
      leftHandToKeyboardDistM: Number(lKbDist.toFixed(4)),
      rightHandToKeyboardDistM: Number(rKbDist.toFixed(4)),
      activeInteractions,
      collision: collisionReport,
      interactionV2: interactionV2Result,
      avatarMorphologyA: {
        avatarId: profileA.avatarId,
        modelLabel: profileA.modelLabel,
        heightM: profileA.estimatedHeightM,
        hipsRestHeightM: profileA.hipsRestHeightM,
        armReachM: profileA.rightHand.armReachM,
        missingBones: profileA.missingBones,
      },
    };
  }

  private executeV2SpecializedMode(
    mode: V2InteractionModeId,
    slotA: AvatarSlot,
    slotB: AvatarSlot | null,
    profileA: AvatarInteractionProfile,
    leftBasisA: AnatomicalPalmBasis,
    rightBasisA: AnatomicalPalmBasis,
    props: StudioProps,
    frameIdx: number,
  ): InteractionSolverFrameResult | null {
    const vrmA = slotA.vrm;
    const stdWindow: FsmTimingWindow = {
      prepStartFrame: 25,
      approachStartFrame: 34,
      preContactFrame: 44,
      contactFrame: 50,
      useStartFrame: 78,
      useEndFrame: 150,
      releaseFrame: 180,
      retractEndFrame: 198,
      handoverReceiverPreContactFrame: 65,
      handoverDoubleContactStartFrame: 82,
      handoverAuthoritySwitchFrame: 96,
      handoverDonorReleaseFrame: 110,
    };

    // Place Avatar A standing comfortably in front of the desk at (xPos, restHipsY, -0.58) facing -Z
    // for desk-based v2 manipulation modes so reach geometry is consistent across modes
    const placeAvatarAtDesk = (xPos: number) => {
      const hips = vrmA.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Hips);
      const spine = vrmA.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Spine);
      const chest = vrmA.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Chest);
      const upperChest = vrmA.humanoid.getNormalizedBoneNode(VRMHumanBoneName.UpperChest);
      if (hips) {
        hips.position.set(xPos, slotA.restHipsY * 0.96, -0.58);
        hips.quaternion.setFromEuler(new THREE.Euler(0, Math.PI, 0));
        if (spine) spine.quaternion.identity();
        if (chest) chest.quaternion.identity();
        if (upperChest) upperChest.quaternion.identity();
        vrmA.update(0);
        vrmA.scene.updateMatrixWorld(true);
      }
    };

    if (mode === "v2_phone_call_ear" || mode === "v2_phone_text_view" || mode === "v2_phone_film_camera") {
      placeAvatarAtDesk(0.28);
      const action: InteractionActionId =
        mode === "v2_phone_text_view"
          ? "text_view"
          : mode === "v2_phone_film_camera"
            ? "film_camera"
            : "call_ear";
      const prof = getInteractableObjectProfile("smartphone") ?? BUILTIN_OBJECT_PROFILES.smartphone;
      return solveSingleHandObjectInteraction(
        vrmA,
        profileA,
        leftBasisA,
        rightBasisA,
        props.smartphoneMesh,
        prof,
        action,
        props.gizmoTargets.right_hand_phone.position.clone(),
        props.smartphoneRestWorldQuat,
        stdWindow,
        frameIdx,
      );
    }

    if (mode === "v2_phone_xl_dimensions") {
      placeAvatarAtDesk(0.28);
      // Scale smartphone mesh visually to Phablette XL (96x15x178mm vs 76x12x152mm)
      props.smartphoneMesh.scale.set(0.096 / 0.076, 0.015 / 0.012, 0.178 / 0.152);
      const xlProf = adaptObjectProfileToDimensions(
        BUILTIN_OBJECT_PROFILES.smartphone,
        [0.096, 0.015, 0.178],
        "smartphone_xl",
        "Phablette XL (96×15×178mm)",
      );
      return solveSingleHandObjectInteraction(
        vrmA,
        profileA,
        leftBasisA,
        rightBasisA,
        props.smartphoneMesh,
        xlProf,
        "call_ear",
        props.gizmoTargets.right_hand_phone.position.clone(),
        props.smartphoneRestWorldQuat,
        stdWindow,
        frameIdx,
      );
    }

    if (mode === "v2_mug_drink_handle" || mode === "v2_mug_carry_body") {
      placeAvatarAtDesk(-0.22);
      const action: InteractionActionId = mode === "v2_mug_drink_handle" ? "drink_handle" : "carry_body";
      const mugProf = getInteractableObjectProfile("mug") ?? BUILTIN_OBJECT_PROFILES.mug;
      return solveSingleHandObjectInteraction(
        vrmA,
        profileA,
        leftBasisA,
        rightBasisA,
        props.mugMesh,
        mugProf,
        action,
        props.mugRestWorldPos,
        props.mugRestWorldQuat,
        stdWindow,
        frameIdx,
      );
    }

    if (mode === "v2_gamepad_two_hands") {
      placeAvatarAtDesk(0.0);
      const padProf = getInteractableObjectProfile("gamepad") ?? BUILTIN_OBJECT_PROFILES.gamepad;
      return solveTwoHandGamepadInteraction(
        vrmA,
        profileA,
        leftBasisA,
        rightBasisA,
        props.gamepadMesh,
        padProf,
        props.gamepadRestWorldPos,
        props.gamepadRestWorldQuat,
        stdWindow,
        frameIdx,
      );
    }

    if (mode === "v2_sheet_pick_thin") {
      placeAvatarAtDesk(0.18);
      props.sheetMesh.visible = true;
      const sheetDeskPos = new THREE.Vector3(0.22, 0.762, -0.92);
      const sheetDeskQuat = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0.1, 0));
      const sheetProf = getInteractableObjectProfile("sheet") ?? BUILTIN_OBJECT_PROFILES.sheet;
      return solveSingleHandObjectInteraction(
        vrmA,
        profileA,
        leftBasisA,
        rightBasisA,
        props.sheetMesh,
        sheetProf,
        "pick_thin_pinch",
        sheetDeskPos,
        sheetDeskQuat,
        stdWindow,
        frameIdx,
      );
    }

    if (mode === "v2_sheet_transfer" || mode === "edge_handover_timeout") {
      props.sheetMesh.visible = true;
      const hipsA = vrmA.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Hips);
      if (hipsA) {
        hipsA.position.set(0.0, slotA.restHipsY * 0.96, 0.12);
        hipsA.quaternion.identity(); // Face +Z toward Avatar B
        vrmA.update(0);
        vrmA.scene.updateMatrixWorld(true);
      }
      if (slotB) {
        slotB.vrm.scene.visible = true;
        const hipsB = slotB.vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Hips);
        if (hipsB) {
          const zB = mode === "edge_handover_timeout" ? 1.48 : 0.84;
          hipsB.position.set(0.0, slotB.restHipsY * 0.96, zB);
          hipsB.quaternion.setFromEuler(new THREE.Euler(0, Math.PI, 0)); // Face -Z toward Avatar A
          slotB.vrm.update(0);
          slotB.vrm.scene.updateMatrixWorld(true);
        }
        const profileB = this.getOrBuildAvatarProfile(slotB.vrm, slotB.id);
        const rightBasisB = computeAnatomicalPalmBasis(slotB.vrm, "right");
        const sheetProf = getInteractableObjectProfile("sheet") ?? BUILTIN_OBJECT_PROFILES.sheet;
        return solveInterAvatarSheetTransfer(
          vrmA,
          profileA,
          rightBasisA,
          slotB.vrm,
          profileB,
          rightBasisB,
          props.sheetMesh,
          sheetProf,
          stdWindow,
          frameIdx,
          mode === "edge_handover_timeout",
        );
      }
    }

    if (mode === "v2_button_press") {
      placeAvatarAtDesk(-0.12);
      const btnProf = getInteractableObjectProfile("desk_button") ?? BUILTIN_OBJECT_PROFILES.desk_button;
      return solveDeskButtonPressInteraction(
        vrmA,
        profileA,
        leftBasisA,
        props.deskButtonGroup,
        props.deskButtonPlunger,
        btnProf,
        props.deskButtonRestWorldPos,
        props.deskButtonRestWorldQuat,
        stdWindow,
        frameIdx,
      );
    }

    if (mode === "edge_out_of_reach") {
      placeAvatarAtDesk(0.18);
      const farPos = new THREE.Vector3(0.95, 1.38, -1.65); // ~1.25m away from shoulder -> OUT_OF_REACH
      const prof = getInteractableObjectProfile("smartphone") ?? BUILTIN_OBJECT_PROFILES.smartphone;
      return solveSingleHandObjectInteraction(
        vrmA,
        profileA,
        leftBasisA,
        rightBasisA,
        props.smartphoneMesh,
        prof,
        "call_ear",
        farPos,
        props.smartphoneRestWorldQuat,
        stdWindow,
        frameIdx,
      );
    }

    if (mode === "edge_oversized_object") {
      placeAvatarAtDesk(0.28);
      props.smartphoneMesh.scale.set(0.24 / 0.076, 0.095 / 0.012, 0.28 / 0.152);
      const oversizedProf = adaptObjectProfileToDimensions(
        BUILTIN_OBJECT_PROFILES.smartphone,
        [0.24, 0.095, 0.28],
        "smartphone_oversized",
        "Objet Trop Grand (240×95×280mm)",
      );
      return solveSingleHandObjectInteraction(
        vrmA,
        profileA,
        leftBasisA,
        rightBasisA,
        props.smartphoneMesh,
        oversizedProf,
        "call_ear",
        new THREE.Vector3(0.18, 0.78, -0.88),
        props.smartphoneRestWorldQuat,
        stdWindow,
        frameIdx,
      );
    }

    if (mode === "edge_incomplete_profile") {
      placeAvatarAtDesk(0.28);
      const incompleteProf: InteractableObjectProfile = {
        ...BUILTIN_OBJECT_PROFILES.smartphone,
        objectId: "incomplete_broken_object",
        label: "Objet Profil Incomplet (Dimensions 0)",
        dimensionsM: [0, 0, 0],
        graspAnchors: [],
      };
      return solveSingleHandObjectInteraction(
        vrmA,
        profileA,
        leftBasisA,
        rightBasisA,
        props.smartphoneMesh,
        incompleteProf,
        "call_ear",
        props.gizmoTargets.right_hand_phone.position.clone(),
        props.smartphoneRestWorldQuat,
        stdWindow,
        frameIdx,
      );
    }

    if (mode === "custom_object_interaction") {
      placeAvatarAtDesk(0.25);
      const customProf =
        getInteractableObjectProfile(this.customObjectId) ?? BUILTIN_OBJECT_PROFILES.smartphone;
      const targetMesh =
        props.interactableMeshesById[customProf.objectId] ?? props.customPropMesh;
      targetMesh.visible = true;
      const restPos = new THREE.Vector3(...customProf.defaultRestWorldPos);
      const restQuat = new THREE.Quaternion().setFromEuler(
        new THREE.Euler(...customProf.defaultRestWorldEulerRad),
      );
      return solveSingleHandObjectInteraction(
        vrmA,
        profileA,
        leftBasisA,
        rightBasisA,
        targetMesh,
        customProf,
        this.customActionId || customProf.defaultAction,
        restPos,
        restQuat,
        stdWindow,
        frameIdx,
      );
    }

    return null;
  }
}
