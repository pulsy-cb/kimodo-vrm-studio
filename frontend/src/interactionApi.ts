/**
 * Public, viewer-independent API of the avatar <-> object interaction system.
 *
 * Everything here works on plain Three.js + @pixiv/three-vrm objects: no scene, no DOM, no Rapier, no backend call.
 * All geometry is expressed in the WORLD space of the caller (meters, Y up); the solvers derive the avatar's own
 * frame (right / up / forward) from its skeleton, so avatars and objects can be anywhere and face any direction.
 *
 * Typical use (see docs/interaction-api.md):
 *
 *   const session = new InteractionSession(vrm);
 *   // each frame, AFTER your own animation has posed `vrm.humanoid` for this frame:
 *   const r = session.solve({ object: {...}, action: "call_ear", frame });
 */

import { VRM } from "@pixiv/three-vrm";
import * as THREE from "three";
import { AvatarInteractionProfile, buildAvatarInteractionProfile } from "./avatarInteractionProfile";
import { AnatomicalPalmBasis, computeAnatomicalPalmBasis } from "./handGripSystem";
import type { FsmTimingWindow } from "./interactionStateMachine";
import {
  BUILTIN_OBJECT_PROFILES,
  getInteractableObjectProfile,
  type InteractableObjectProfile,
  type InteractionActionId,
} from "./interactableObjectProfile";
import {
  InteractionSolverFrameResult,
  solveDeskButtonPressInteraction,
  solveDiscreteKeyboardTypingInteraction,
  solveInterAvatarSheetTransfer,
  solveSingleHandObjectInteraction,
  solveTwoHandGamepadInteraction,
} from "./specializedSolvers";

export type HandSide = "left" | "right";

/** Default lifecycle (frames @ any fps): prepare -> approach -> contact -> use -> release -> retract. */
export const STANDARD_TIMING_WINDOW: FsmTimingWindow = Object.freeze({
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
}) as FsmTimingWindow;

/** Shift every frame number of a window (e.g. to start the interaction at frame N of your own timeline). */
export function offsetTimingWindow(window: FsmTimingWindow, deltaFrames: number): FsmTimingWindow {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(window)) out[k] = (v as number) + deltaFrames;
  return out as unknown as FsmTimingWindow;
}

export interface InteractionObject {
  /** Profile object, or the id of a registered/builtin profile (e.g. "smartphone", "mug"). */
  profile: InteractableObjectProfile | string;
  /** Mesh that the solver MOVES while the avatar holds it (position/quaternion written in world space; parent must be identity). */
  mesh: THREE.Object3D;
  /** Pose of the object when nobody holds it (e.g. on the table), world space. */
  restPosition: THREE.Vector3;
  restQuaternion: THREE.Quaternion;
}

export interface InteractionRequest {
  object: InteractionObject;
  action: InteractionActionId;
  /** Frame index on YOUR timeline; the state machine is a pure function of it (seek-safe, no hidden state). */
  frame: number;
  /** Lifecycle window; defaults to STANDARD_TIMING_WINDOW. */
  timing?: FsmTimingWindow;
  /** Hand to use for single-hand actions. Default: the hand the profile was authored for (right). */
  hand?: HandSide;
}

export interface InteractionResult {
  /** True when the interaction is possible and not aborted. When false, `failureCode` says why; the object stays at rest. */
  feasible: boolean;
  /** e.g. OUT_OF_REACH, OBJECT_TOO_LARGE_FOR_HAND, INCOMPLETE_PROFILE, HAND_SIDE_UNSUPPORTED, ANCHOR_ALIGNMENT_ERROR. */
  failureCode: string | null;
  diagnosticMessage: string;
  /** FSM state: preparation | approach | pre_contact | contact_establishment | hold_or_use | release | retract | failed_or_cancelled. */
  state: string;
  /** Who currently drives the object transform: environment | avatar_a | avatar_b | bimanual_avatar_a. */
  owner: string;
  /** World pose written to `object.mesh` this frame. */
  objectPosition: THREE.Vector3;
  objectQuaternion: THREE.Quaternion;
  /** Contact quality of the main hand (anchor error, phalange penetration, wrist twist/swing...). */
  primaryHand: InteractionSolverFrameResult["primaryHandMetrics"];
  secondaryHand: InteractionSolverFrameResult["secondaryHandMetrics"];
  /** Typing: key hit this frame, if any. */
  activeKeystrokeId: string | null;
  /** Full low-level result for advanced use / debugging. */
  raw: InteractionSolverFrameResult;
}

function resolveProfile(p: InteractableObjectProfile | string): InteractableObjectProfile {
  if (typeof p !== "string") return p;
  const prof = getInteractableObjectProfile(p) ?? BUILTIN_OBJECT_PROFILES[p];
  if (!prof) throw new Error(`Unknown object profile '${p}'. Pass a profile object or register one first.`);
  return prof;
}

function wrap(raw: InteractionSolverFrameResult, mesh?: THREE.Object3D): InteractionResult {
  const f = raw.fsmStatus;
  return {
    feasible: !f.isFailed,
    failureCode: f.failureCode,
    diagnosticMessage: f.diagnosticMessage,
    state: f.state,
    owner: f.owner,
    // Full precision: the pose actually written to the mesh (the raw result is rounded for telemetry)
    objectPosition: mesh ? mesh.position.clone() : new THREE.Vector3(...raw.objectWorldPos),
    objectQuaternion: mesh ? mesh.quaternion.clone() : new THREE.Quaternion(...raw.objectWorldQuat),
    primaryHand: raw.primaryHandMetrics,
    secondaryHand: raw.secondaryHandMetrics,
    activeKeystrokeId: raw.activeKeystrokeId ?? null,
    raw,
  };
}

/**
 * Interaction solver bound to ONE avatar. Calibrates once (height, arm reach, hand aperture, palm frames) and then
 * solves any number of frames/objects. Create one per VRM; recreate if you swap the VRM.
 */
export class InteractionSession {
  public readonly vrm: VRM;
  public readonly profile: AvatarInteractionProfile;
  public readonly leftBasis: AnatomicalPalmBasis;
  public readonly rightBasis: AnatomicalPalmBasis;

  constructor(vrm: VRM, avatarId = "avatar", label = "VRM") {
    this.vrm = vrm;
    // Calibration samples the T-pose and restores the current pose afterwards.
    this.profile = buildAvatarInteractionProfile(vrm, avatarId, label, label);
    this.leftBasis = computeAnatomicalPalmBasis(vrm, "left");
    this.rightBasis = computeAnatomicalPalmBasis(vrm, "right");
  }

  /**
   * Solve one frame. PRECONDITION: your animation has already posed `vrm.humanoid` (normalized bones) for `frame`.
   * The solver then adds the arm/torso/finger IK on top (weights fade in/out through the lifecycle window, so your
   * animation takes over again outside of it), moves `object.mesh`, and calls `vrm.update(0)`.
   */
  public solve(req: InteractionRequest): InteractionResult {
    const profile = resolveProfile(req.object.profile);
    const win = req.timing ?? STANDARD_TIMING_WINDOW;
    const pos = req.object.restPosition.clone();
    const quat = req.object.restQuaternion.clone();
    const mesh = req.object.mesh;

    switch (req.action) {
      case "play_two_hands":
        return wrap(
          solveTwoHandGamepadInteraction(this.vrm, this.profile, this.leftBasis, this.rightBasis, mesh, profile, pos, quat, win, req.frame),
          mesh,
        );
      case "press_button":
        return wrap(
          solveDeskButtonPressInteraction(this.vrm, this.profile, this.leftBasis, mesh, null, profile, pos, quat, win, req.frame),
          mesh,
        );
      case "type_discrete_keys": {
        // Typing deck frame: hands rest at the home row, expressed in the object's local axes.
        const left = new THREE.Vector3(-0.12, 0.02, 0.05).applyQuaternion(quat).add(pos);
        const right = new THREE.Vector3(0.12, 0.02, 0.05).applyQuaternion(quat).add(pos);
        const ik = Math.max(0, Math.min(1, (req.frame - win.prepStartFrame) / Math.max(1, win.contactFrame - win.prepStartFrame)));
        const k = solveDiscreteKeyboardTypingInteraction(this.vrm, this.leftBasis, this.rightBasis, left, right, req.frame, ik, ik);
        const empty = { fsmStatus: {
          state: ik > 0 ? "hold_or_use" : "preparation", owner: "bimanual_avatar_a", isFailed: false, failureCode: null,
          diagnosticMessage: k.activeKeyId ? `Keystroke ${k.activeKeyId}` : "Typing", objectId: profile.objectId,
        }, primaryHandMetrics: null, secondaryHandMetrics: null, objectWorldPos: [pos.x, pos.y, pos.z],
          objectWorldQuat: [quat.x, quat.y, quat.z, quat.w], interHandDistanceM: null, activeKeystrokeId: k.activeKeyId,
          solverExecutionTimeMs: 0 } as unknown as InteractionSolverFrameResult;
        return wrap(empty);
      }
      case "handover_transfer":
        throw new Error("Handover involves two avatars: use solveHandover(donorSession, receiverSession, request).");
      default:
        return wrap(
          solveSingleHandObjectInteraction(this.vrm, this.profile, this.leftBasis, this.rightBasis, mesh, profile, req.action, pos, quat, win, req.frame, req.hand),
          mesh,
        );
    }
  }
}

export interface HandoverRequest {
  object: InteractionObject;
  frame: number;
  timing?: FsmTimingWindow;
  /** Force the receiver to miss, to exercise the timeout recovery (the donor keeps the object). */
  simulateReceiverTimeout?: boolean;
}

/** A -> B object transfer (single authority at every frame, no pose jump at the switch). Both avatars are posed. */
export function solveHandover(donor: InteractionSession, receiver: InteractionSession, req: HandoverRequest): InteractionResult {
  const profile = resolveProfile(req.object.profile);
  return wrap(
    solveInterAvatarSheetTransfer(
      donor.vrm, donor.profile, donor.rightBasis, receiver.vrm, receiver.profile, receiver.rightBasis,
      req.object.mesh, profile, req.timing ?? STANDARD_TIMING_WINDOW, req.frame, req.simulateReceiverTimeout ?? false,
    ),
    req.object.mesh,
  );
}

export {
  BUILTIN_OBJECT_PROFILES,
  adaptObjectProfileToDimensions,
  exportObjectProfileToJson,
  getInteractableObjectProfile,
  importObjectProfileFromJson,
  isActionMirrorable,
  mirrorProfileForHand,
} from "./interactableObjectProfile";
export type { InteractableObjectProfile, InteractionActionId } from "./interactableObjectProfile";
export type { AvatarInteractionProfile } from "./avatarInteractionProfile";
export type { FsmTimingWindow } from "./interactionStateMachine";
