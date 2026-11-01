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
import {
  type AnatomicalGuardOptions,
  type AnatomicalNaturalnessReport,
  enforceAnatomicalPostureNaturalness,
} from "./anatomicalPostureGuard";
import { AvatarInteractionProfile, buildAvatarInteractionProfile } from "./avatarInteractionProfile";
import { AnatomicalPalmBasis, computeAnatomicalPalmBasis } from "./handGripSystem";
import type { FsmTimingWindow } from "./interactionStateMachine";
import {
  BUILTIN_OBJECT_PROFILES,
  getInteractableObjectProfile,
  type InteractableObjectProfile,
  type InteractionActionId,
} from "./interactableObjectProfile";
import { type HumanoidHost, MIXAMO_TO_VRM, wrapSkeletonAsHumanoidHost } from "./rigAdapter";
import {
  InteractionSolverFrameResult,
  solveDeskButtonPressInteraction,
  solveDiscreteKeyboardTypingInteraction,
  solveInterAvatarSheetTransfer,
  solveSingleHandObjectInteraction,
  solveTwoHandGamepadInteraction,
} from "./specializedSolvers";

export type AvatarInput = VRM | HumanoidHost | THREE.Object3D;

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
  /** Biomechanical joint & limb naturalness report (axial twist, elbow plane, wrist cone, knee hinge). */
  anatomicalNaturalness: AnatomicalNaturalnessReport;
  /** Full low-level result for advanced use / debugging. */
  raw: InteractionSolverFrameResult;
}

function resolveProfile(p: InteractableObjectProfile | string): InteractableObjectProfile {
  if (typeof p !== "string") return p;
  const prof = getInteractableObjectProfile(p) ?? BUILTIN_OBJECT_PROFILES[p];
  if (!prof) throw new Error(`Unknown object profile '${p}'. Pass a profile object or register one first.`);
  return prof;
}

function wrap(
  raw: InteractionSolverFrameResult,
  mesh: THREE.Object3D | undefined,
  anatomicalNaturalness: AnatomicalNaturalnessReport,
): InteractionResult {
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
    anatomicalNaturalness,
    raw,
  };
}

/**
 * Interaction solver bound to ONE avatar (either a `VRM`, a `HumanoidHost`, or a raw Polyfork/Mixamo `THREE.Object3D`).
 * Calibrates once (height, arm reach, hand aperture, palm frames) and then solves any number of frames/objects.
 */
export class InteractionSession {
  public readonly vrm: VRM;
  public readonly host: HumanoidHost;
  public readonly isWrappedSkeleton: boolean;
  public readonly profile: AvatarInteractionProfile;
  public readonly leftBasis: AnatomicalPalmBasis;
  public readonly rightBasis: AnatomicalPalmBasis;

  constructor(avatarOrRoot: AvatarInput, avatarId = "avatar", label?: string) {
    const isHostOrVrm = Boolean(avatarOrRoot && typeof avatarOrRoot === "object" && "humanoid" in avatarOrRoot && avatarOrRoot.humanoid);
    const resolvedHost: HumanoidHost = isHostOrVrm
      ? (avatarOrRoot as HumanoidHost)
      : wrapSkeletonAsHumanoidHost(avatarOrRoot as THREE.Object3D);
    const resolvedVrm = resolvedHost as unknown as VRM;
    const resolvedLabel = label ?? (isHostOrVrm ? "VRM" : "Polyfork");
    this.vrm = resolvedVrm;
    this.host = resolvedHost;
    this.isWrappedSkeleton = !isHostOrVrm;
    // Calibration samples the T-pose and restores the current pose afterwards.
    this.profile = buildAvatarInteractionProfile(resolvedVrm, avatarId, resolvedLabel, resolvedLabel);
    this.leftBasis = computeAnatomicalPalmBasis(resolvedVrm, "left");
    this.rightBasis = computeAnatomicalPalmBasis(resolvedVrm, "right");
  }

  /** Reset the underlying normalized humanoid pose to rest and propagate to raw bones. */
  public resetPose(): void {
    this.host.humanoid.resetNormalizedPose();
    this.host.update(0);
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
      case "play_two_hands": {
        const raw = solveTwoHandGamepadInteraction(this.vrm, this.profile, this.leftBasis, this.rightBasis, mesh, profile, pos, quat, win, req.frame);
        const nat = enforceAnatomicalPostureNaturalness(this.vrm);
        return wrap(raw, mesh, nat);
      }
      case "press_button": {
        const raw = solveDeskButtonPressInteraction(this.vrm, this.profile, this.leftBasis, mesh, null, profile, pos, quat, win, req.frame);
        const nat = enforceAnatomicalPostureNaturalness(this.vrm);
        return wrap(raw, mesh, nat);
      }
      case "type_discrete_keys": {
        // Typing deck frame: hands rest at the home row, expressed in the object's local axes.
        const left = new THREE.Vector3(-0.12, 0.02, 0.05).applyQuaternion(quat).add(pos);
        const right = new THREE.Vector3(0.12, 0.02, 0.05).applyQuaternion(quat).add(pos);
        const ik = Math.max(0, Math.min(1, (req.frame - win.prepStartFrame) / Math.max(1, win.contactFrame - win.prepStartFrame)));
        const k = solveDiscreteKeyboardTypingInteraction(this.vrm, this.leftBasis, this.rightBasis, left, right, req.frame, ik, ik);
        const nat = enforceAnatomicalPostureNaturalness(this.vrm);
        const empty = { fsmStatus: {
          state: ik > 0 ? "hold_or_use" : "preparation", owner: "bimanual_avatar_a", isFailed: false, failureCode: null,
          diagnosticMessage: k.activeKeyId ? `Keystroke ${k.activeKeyId}` : "Typing", objectId: profile.objectId,
        }, primaryHandMetrics: null, secondaryHandMetrics: null, objectWorldPos: [pos.x, pos.y, pos.z],
          objectWorldQuat: [quat.x, quat.y, quat.z, quat.w], interHandDistanceM: null, activeKeystrokeId: k.activeKeyId,
          solverExecutionTimeMs: 0 } as unknown as InteractionSolverFrameResult;
        return wrap(empty, mesh, nat);
      }
      case "handover_transfer":
        throw new Error("Handover involves two avatars: use solveHandover(donorSession, receiverSession, request).");
      default: {
        const raw = solveSingleHandObjectInteraction(this.vrm, this.profile, this.leftBasis, this.rightBasis, mesh, profile, req.action, pos, quat, win, req.frame, req.hand);
        const nat = enforceAnatomicalPostureNaturalness(this.vrm);
        return wrap(raw, mesh, nat);
      }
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
  const raw = solveInterAvatarSheetTransfer(
    donor.vrm, donor.profile, donor.rightBasis, receiver.vrm, receiver.profile, receiver.rightBasis,
    req.object.mesh, profile, req.timing ?? STANDARD_TIMING_WINDOW, req.frame, req.simulateReceiverTimeout ?? false,
  );
  const nat = enforceAnatomicalPostureNaturalness(donor.vrm);
  enforceAnatomicalPostureNaturalness(receiver.vrm);
  return wrap(raw, req.object.mesh, nat);
}

export { enforceAnatomicalPostureNaturalness } from "./anatomicalPostureGuard";
export type {
  AnatomicalGuardOptions,
  AnatomicalNaturalnessReport,
  JointNaturalnessDiagnostic,
} from "./anatomicalPostureGuard";

export {
  BUILTIN_OBJECT_PROFILES,
  adaptObjectProfileToDimensions,
  exportObjectProfileToJson,
  getInteractableObjectProfile,
  importObjectProfileFromJson,
  isActionMirrorable,
  mirrorProfileForHand,
} from "./interactableObjectProfile";
export { MIXAMO_TO_VRM, wrapSkeletonAsHumanoidHost } from "./rigAdapter";
export type { HumanoidHost } from "./rigAdapter";
export {
  applyStudioPosture,
  applyStudioWalkingGait,
  buildStudioRouteToSurface,
  CASE32_ENTRY_HELD_TIMING_WINDOW,
  createSlopControllerProp,
  createSlopHeadsetProp,
  createSlopKeyboardProp,
  createSlopMonitorProp,
  createSlopMouseProp,
  createSlopSmartphoneProp,
  extractStudioSetAnchors,
  placeAndSolveCounterHandover,
  placeAndSolveOnStudioSurface,
  placeOnStudioPostureAnchor,
  SLOP_CONTROLLER_PROFILE,
  SLOP_KEYBOARD_PROFILE,
  SLOP_MOUSE_PROFILE,
  SLOP_SMARTPHONE_PROFILE,
  solveCase32EmmaGamingFrame,
  solveCase32LeoDeskFrame,
  solveCase32PhoneFrame,
  solveStudioNavigationAndInteractionFrame,
  STUDIO_SURFACE_ASSETS,
} from "./slopStudioAdapter";
export type {
  Case32EmmaProps,
  Case32LeoFrameResult,
  Case32LeoProps,
  Case32PhoneSolveOptions,
  PlaceAndSolveCounterHandoverRequest,
  PlaceAndSolveCounterHandoverResult,
  PlaceAndSolveOnSurfaceRequest,
  PlaceAndSolveOnSurfaceResult,
  StudioNavigationAndInteractionRequest,
  StudioNavigationAndInteractionResult,
  StudioNavigationRoute,
  StudioPostureKind,
  StudioSetAnchorCatalog,
  StudioSurfaceAnchor,
} from "./slopStudioAdapter";
export { applyKimodoInteractionToSlopRuntime } from "./slopNewYorkRuntimeBridge";
export type {
  SlopFilmRuntimeLike,
  SlopRuntimeActorEntry,
  SlopRuntimeActorState,
  SlopRuntimeBridgeFrameReport,
  SlopRuntimeFrameState,
  SlopRuntimePropEntry,
} from "./slopNewYorkRuntimeBridge";
export {
  evaluateFluidShortCharacterPose,
  evaluateShortCameraCut,
  resolveFramedCut,
  sampleFluidTrajectory,
} from "./studioShortDirector";
export type {
  FluidCharacterPoseRequest,
  ShortCameraFraming,
  ShortCutDefinition,
  ShortFrameSpec,
  ShortSubjectAnchor,
  TrajectoryWaypoint,
} from "./studioShortDirector";
export type { InteractableObjectProfile, InteractionActionId } from "./interactableObjectProfile";
export type { AvatarInteractionProfile } from "./avatarInteractionProfile";
export type { FsmTimingWindow } from "./interactionStateMachine";
export { analyzeShot, summarizeQa } from "./directorQa";
export type { QaIssue, QaOptions, QaSubject, ShotQaReport } from "./directorQa";
export { buildStagingRuntime, evaluateStagingFrame } from "./studioShortStaging";
export type {
  ProceduralBoxSpec,
  StagingActorPhaseSpec,
  StagingActorTrackSpec,
  StagingDecorStageSpec,
  StagingDocument,
  StagingHandTargetSpec,
  StagingKimodoInteractionSpec,
  StagingLoadedActor,
  StagingLookAtSpec,
  StagingPropAnimationSpec,
  StagingPropSpec,
  StagingPropTransformSpec,
  StagingRuntime,
  StagingSceneSpec,
} from "./studioShortStaging";
