/**
 * Drop-in Runtime Bridge (`slopNewYorkRuntimeBridge.ts`) for `slop-newyork`'s `FilmRuntime`
 * (`studio/runtime/main.mjs` & `studio/resolve32.mjs`).
 *
 * Allows `slop-newyork` to run Kimodo posture, locomotion, surface placement, and object grasp IK
 * directly inside `FilmRuntime.evaluateFrame(frame)` via `applyKimodoInteractionToSlopRuntime(this, state)`:
 * - Works on VRM avatars (`actor.vrm`).
 * - Drives Case 32 Scene 1 (Sarah phone call -> shock view), Scene 2 (Léo PC desk + articulated mic boom),
 *   and Scene 3 (Emma cross-legged two-hand gamepad), as well as any `rennrat` / `herytstory` / `shared-*` set
 *   surface interaction (`placeAndSolveOnStudioSurface`), street-to-surface walking sequence
 *   (`solveStudioNavigationAndInteractionFrame`), bed/chair posture anchor (`placeOnStudioPostureAnchor`),
 *   or authored `pose` action (`evaluateFluidShortCharacterPose`).
 * - Enforces `enforceAnatomicalPostureNaturalness` on every actor every frame and populates `actor.contacts`
 *   in the exact format expected by `FilmRuntime.evaluateFrame`.
 */

import type { VRM } from "@pixiv/three-vrm";
import * as THREE from "three";
import {
  type AnatomicalNaturalnessReport,
  enforceAnatomicalPostureNaturalness,
} from "./anatomicalPostureGuard";
import type { InteractionActionId } from "./interactableObjectProfile";
import { type AvatarInput, InteractionSession } from "./interactionApi";
import {
  applyStudioPosture,
  extractStudioSetAnchors,
  placeAndSolveCounterHandover,
  placeAndSolveOnStudioSurface,
  placeOnStudioPostureAnchor,
  solveCase32EmmaGamingFrame,
  solveCase32LeoDeskFrame,
  solveCase32PhoneFrame,
  solveStudioNavigationAndInteractionFrame,
  type StudioPostureKind,
  type StudioSetAnchorCatalog,
  type StudioSurfaceAnchor,
} from "./slopStudioAdapter";
import { evaluateFluidShortCharacterPose } from "./studioShortDirector";

export interface SlopRuntimeActorEntry {
  id: string;
  root: THREE.Object3D;
  vrm: VRM;
  adapter?: {
    maxReachError?: number;
    bones?: Record<string, THREE.Object3D>;
  };
  contacts?: Array<{ effector: string; error: number }>;
  _kimodoSession?: InteractionSession;
}

export interface SlopRuntimePropEntry {
  def: {
    id: string;
    kind: string;
    actor?: string;
    position: [number, number, number];
    rotation?: [number, number, number];
    socket?: string;
    startFrame?: number;
    endFrame?: number;
    releaseFrame?: number;
    hinge?: {
      fromAngle: number;
      toAngle: number;
      startFrame: number;
      endFrame: number;
    };
  };
  root: THREE.Object3D;
}

export interface SlopAuthorPoseSample {
  pelvis?: [number, number, number];
  torso?: [number, number, number];
  head?: [number, number, number];
  leftHand?: [number, number, number];
  rightHand?: [number, number, number];
}

export interface SlopRuntimeActorState {
  id: string;
  kind?: string;
  progress?: number;
  action: {
    id?: string;
    actor?: string;
    from: [number, number, number];
    to: [number, number, number];
    heading: number;
    support?: string;
    motion?: string;
    pose?: {
      from: SlopAuthorPoseSample;
      to: SlopAuthorPoseSample;
    };
    surfaceInteraction?: {
      surfaceAnchorId?: string;
      propId: string;
      profile: string;
      action: InteractionActionId;
      hand?: "left" | "right";
    };
    walkToSurface?: {
      surfaceAnchorId?: string;
      propId: string;
      profile: string;
      action: InteractionActionId;
      walkFrames?: number;
      transitionFrames?: number;
    };
  };
}

export interface SlopRuntimeFrameState {
  localFrame: number;
  scene: {
    id: string;
    location?: string;
    startFrame: number;
    endFrame: number;
  };
  actors: SlopRuntimeActorState[];
}

export interface SlopFilmRuntimeLike {
  cast: SlopRuntimeActorEntry[];
  props?: SlopRuntimePropEntry[];
  compiled?: {
    film?: {
      fps?: number;
    };
  };
  sets?: {
    sets?: Array<{
      id: string;
      x: number;
      z: number;
      w: number;
      d: number;
      rotation: number;
      group: THREE.Object3D;
      interior: THREE.Object3D;
      rooms?: Array<{ name: string; x0: number; x1: number; z0: number; z1: number }>;
      anchors?: Array<{ id: string; action: "sit" | "sleep"; position: [number, number, number]; heading: number }>;
    }>;
  };
}

export interface SlopRuntimeBridgeFrameReport {
  sceneId: string;
  localFrame: number;
  actors: Array<{
    actorId: string;
    mode:
      | "case32_scene1_sarah"
      | "case32_scene2_leo"
      | "case32_scene3_emma"
      | "studio_walk_to_surface"
      | "studio_surface_interaction"
      | "studio_posture_anchor"
      | "generic_posture";
    contacts: Array<{ effector: string; error: number }>;
    maxContactErrorM: number;
    anatomicalNaturalness: AnatomicalNaturalnessReport;
  }>;
  setAnchorCatalog: StudioSetAnchorCatalog | null;
}

function getOrCreateActorSession(actor: SlopRuntimeActorEntry): InteractionSession {
  if (!actor._kimodoSession) {
    if (!actor.vrm) {
      throw new Error(`SlopRuntimeActorEntry '${actor.id}' must provide a loaded VRM instance in actor.vrm.`);
    }
    actor._kimodoSession = new InteractionSession(actor.vrm, actor.id, actor.id);
  }
  return actor._kimodoSession;
}

function lerpTuple3(
  a: [number, number, number] | undefined,
  b: [number, number, number] | undefined,
  t: number,
  fallback: [number, number, number],
): [number, number, number] {
  const va = a ?? fallback;
  const vb = b ?? va;
  return [
    THREE.MathUtils.lerp(va[0], vb[0], t),
    THREE.MathUtils.lerp(va[1], vb[1], t),
    THREE.MathUtils.lerp(va[2], vb[2], t),
  ];
}

function findSurfaceAnchor(
  catalog: StudioSetAnchorCatalog | null,
  anchorId: string | undefined,
  actorPos: THREE.Vector3,
): StudioSurfaceAnchor | null {
  if (!catalog || catalog.surfaceAnchors.length === 0) return null;
  if (anchorId) {
    const exact = catalog.surfaceAnchors.find((s) => s.id === anchorId || s.assetId === anchorId);
    if (exact) return exact;
  }
  let best = catalog.surfaceAnchors[0];
  let bestDist = Infinity;
  for (const s of catalog.surfaceAnchors) {
    const d = actorPos.distanceTo(new THREE.Vector3(...s.surfacePosition));
    if (d < bestDist) {
      bestDist = d;
      best = s;
    }
  }
  return best;
}

/**
 * Drop-in replacement / companion for `applyPose` + `attachProps` inside `slop-newyork/studio/runtime/main.mjs`.
 * Evaluates Case 32 (Scenes 1, 2, 3), studio surface interactions, posture anchors, or authored `pose` actions
 * with full anatomical naturalness clamping.
 */
export function applyKimodoInteractionToSlopRuntime(
  runtime: SlopFilmRuntimeLike,
  state: SlopRuntimeFrameState,
): SlopRuntimeBridgeFrameReport {
  const props = runtime.props ?? [];
  const activeSet = runtime.sets?.sets?.[0];
  const setAnchorCatalog = activeSet ? extractStudioSetAnchors(activeSet) : null;
  const fps = runtime.compiled?.film?.fps ?? 24;

  // Ensure world-static props (like monitors or snacks) have their world transforms applied
  for (const p of props) {
    const startF = p.def.startFrame ?? 0;
    const endF = p.def.endFrame ?? Number.POSITIVE_INFINITY;
    p.root.visible = state.localFrame >= startF && state.localFrame < endF;
    if (p.def.socket === "world" || !p.def.socket) {
      p.root.position.fromArray(p.def.position);
      if (p.def.rotation) {
        p.root.rotation.set(p.def.rotation[0], p.def.rotation[1], p.def.rotation[2]);
      }
      p.root.updateMatrixWorld(true);
    }
  }

  const actorReports: SlopRuntimeBridgeFrameReport["actors"] = [];

  for (const actor of runtime.cast) {
    const session = getOrCreateActorSession(actor);
    const actorState = state.actors.find((x) => x.id === actor.id);
    const progress = actorState?.progress ?? 0;
    const actorPos = new THREE.Vector3();
    let actorHeading = 0;

    if (actorState) {
      const fromVec = new THREE.Vector3(...actorState.action.from);
      const toVec = new THREE.Vector3(...actorState.action.to);
      actorPos.copy(fromVec.lerp(toVec, progress));
      actorHeading = actorState.action.heading;
      session.vrm.scene.position.copy(actorPos);
      session.vrm.scene.rotation.set(0, actorHeading, 0);
      session.vrm.scene.updateMatrixWorld(true);
    }

    session.resetPose();

    const phoneProp = props.find((p) => p.def.actor === actor.id && p.def.kind === "smartphone");
    const kbProp = props.find((p) => p.def.kind === "keyboard");
    const mouseProp = props.find((p) => p.def.kind === "mouse");
    const headsetProp = props.find((p) => p.def.actor === actor.id && p.def.kind === "headset");
    const ctrlProp = props.find((p) => p.def.actor === actor.id && p.def.kind === "controller");

    let mode: SlopRuntimeBridgeFrameReport["actors"][number]["mode"] = "generic_posture";
    let contacts: Array<{ effector: string; error: number }> = [];
    let naturalness: AnatomicalNaturalnessReport;

    if (actorState?.action.walkToSurface && setAnchorCatalog) {
      const wSpec = actorState.action.walkToSurface;
      const surf = findSurfaceAnchor(setAnchorCatalog, wSpec.surfaceAnchorId, actorPos);
      const propEntry = props.find((p) => p.def.id === wSpec.propId || p.def.actor === actor.id);
      if (surf && propEntry) {
        mode = "studio_walk_to_surface";
        const navRes = solveStudioNavigationAndInteractionFrame({
          sessionOrAvatar: session,
          catalog: setAnchorCatalog,
          surfaceAnchor: surf,
          objectMesh: propEntry.root,
          profile: wSpec.profile,
          action: wSpec.action,
          frame: state.localFrame,
          walkFrames: wSpec.walkFrames,
          transitionFrames: wSpec.transitionFrames,
        });
        const errR = navRes.interaction?.primaryHand?.anchorPosErrorM ?? 0;
        contacts = [
          { effector: "LeftFoot", error: 0 },
          { effector: "RightFoot", error: 0 },
          { effector: "LeftHand", error: 0 },
          { effector: "RightHand", error: errR },
        ];
        naturalness =
          navRes.interaction?.anatomicalNaturalness ?? enforceAnatomicalPostureNaturalness(session.vrm);
      } else {
        naturalness = enforceAnatomicalPostureNaturalness(session.vrm);
        contacts = [
          { effector: "LeftFoot", error: 0 },
          { effector: "RightFoot", error: 0 },
          { effector: "LeftHand", error: 0 },
          { effector: "RightHand", error: 0 },
        ];
      }
    } else if (actorState?.action.surfaceInteraction) {
      const sSpec = actorState.action.surfaceInteraction;
      const surf = findSurfaceAnchor(setAnchorCatalog, sSpec.surfaceAnchorId, actorPos);
      const propEntry = props.find((p) => p.def.id === sSpec.propId || p.def.actor === actor.id);
      if (surf && propEntry) {
        mode = "studio_surface_interaction";
        const surfRes = placeAndSolveOnStudioSurface({
          sessionOrAvatar: session,
          surfaceAnchor: surf,
          objectMesh: propEntry.root,
          profile: sSpec.profile,
          action: sSpec.action,
          frame: state.localFrame,
          hand: sSpec.hand,
        });
        const errP = surfRes.interaction.primaryHand?.anchorPosErrorM ?? 0;
        contacts = [
          { effector: "LeftFoot", error: 0 },
          { effector: "RightFoot", error: 0 },
          { effector: "LeftHand", error: sSpec.hand === "left" ? errP : 0 },
          { effector: "RightHand", error: sSpec.hand === "left" ? 0 : errP },
        ];
        naturalness = surfRes.interaction.anatomicalNaturalness;
      } else {
        naturalness = enforceAnatomicalPostureNaturalness(session.vrm);
        contacts = [
          { effector: "LeftFoot", error: 0 },
          { effector: "RightFoot", error: 0 },
          { effector: "LeftHand", error: 0 },
          { effector: "RightHand", error: 0 },
        ];
      }
    } else if (phoneProp) {
      mode = "case32_scene1_sarah";
      const res = solveCase32PhoneFrame(session, phoneProp.root, state.localFrame, {
        mode: "call_then_shock_view",
      });
      const errR = res.primaryHand?.anchorPosErrorM ?? 0;
      contacts = [
        { effector: "LeftFoot", error: 0 },
        { effector: "RightFoot", error: 0 },
        { effector: "LeftHand", error: 0 },
        { effector: "RightHand", error: errR },
      ];
      naturalness = res.anatomicalNaturalness;
    } else if (kbProp && mouseProp && headsetProp) {
      mode = "case32_scene2_leo";
      const res = solveCase32LeoDeskFrame(
        session,
        {
          keyboard: kbProp.root,
          mouse: mouseProp.root,
          headset: headsetProp.root,
        },
        state.localFrame,
      );
      contacts = [
        { effector: "LeftFoot", error: 0 },
        { effector: "RightFoot", error: 0 },
        { effector: "LeftHand", error: res.leftHandToKeyboardErrorM },
        { effector: "RightHand", error: res.rightHandToTargetErrorM },
      ];
      naturalness = enforceAnatomicalPostureNaturalness(session.vrm);
    } else if (ctrlProp) {
      mode = "case32_scene3_emma";
      const res = solveCase32EmmaGamingFrame(
        session,
        {
          controller: ctrlProp.root,
          headset: headsetProp?.root,
        },
        state.localFrame,
      );
      const errL = res.primaryHand?.anchorPosErrorM ?? 0;
      const errR = res.secondaryHand?.anchorPosErrorM ?? 0;
      contacts = [
        { effector: "LeftFoot", error: 0 },
        { effector: "RightFoot", error: 0 },
        { effector: "LeftHand", error: errL },
        { effector: "RightHand", error: errR },
      ];
      naturalness = res.anatomicalNaturalness;
    } else if (
      actorState?.action.support &&
      setAnchorCatalog?.postureAnchors.some((a) => a.id === actorState.action.support) &&
      !actorState.action.pose
    ) {
      mode = "studio_posture_anchor";
      const anchor = setAnchorCatalog.postureAnchors.find((a) => a.id === actorState.action.support)!;
      placeOnStudioPostureAnchor(session, anchor);
      naturalness = enforceAnatomicalPostureNaturalness(session.vrm);
      contacts = [
        { effector: "LeftFoot", error: 0 },
        { effector: "RightFoot", error: 0 },
        { effector: "LeftHand", error: 0 },
        { effector: "RightHand", error: 0 },
      ];
    } else if (actorState?.action.pose) {
      const pFrom = actorState.action.pose.from;
      const pTo = actorState.action.pose.to;
      const pelvis = lerpTuple3(pFrom.pelvis, pTo.pelvis, progress, [0, 0.92, 0]);
      const torso = lerpTuple3(pFrom.torso, pTo.torso, progress, [0, 0, 0]);
      const lHandLocal = lerpTuple3(pFrom.leftHand, pTo.leftHand, progress, [0.22, 0.82, 0.08]);
      const rHandLocal = lerpTuple3(pFrom.rightHand, pTo.rightHand, progress, [-0.22, 0.82, 0.08]);

      let posture: StudioPostureKind = "standing";
      if (pelvis[1] < 0.35 || actorState.action.support?.includes("rug")) {
        posture = "crossleg";
      } else if (pelvis[1] < 0.68 || actorState.action.support?.includes("chair")) {
        posture = "seated";
      } else if (actorState.action.support?.includes("bed")) {
        posture = "sleep";
      }

      const qYaw = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), actorHeading);
      const lHandWorld = new THREE.Vector3(...lHandLocal).applyQuaternion(qYaw).add(actorPos);
      const rHandWorld = new THREE.Vector3(...rHandLocal).applyQuaternion(qYaw).add(actorPos);

      const poseRes = evaluateFluidShortCharacterPose({
        sessionOrAvatar: session,
        position: actorPos,
        headingRad: actorHeading,
        posture,
        seatSurfaceYM: posture === "seated" ? Math.max(0.38, pelvis[1] - 0.1) : undefined,
        timeSeconds: state.localFrame / fps,
        torsoEulerOffsetRad: torso,
        leftHandTargetWorld: lHandWorld,
        leftHandWeight: 0.85,
        rightHandTargetWorld: rHandWorld,
        rightHandWeight: 0.85,
      });
      naturalness = poseRes.naturalness;
      contacts = [
        { effector: "LeftFoot", error: 0 },
        { effector: "RightFoot", error: 0 },
        { effector: "LeftHand", error: 0 },
        { effector: "RightHand", error: 0 },
      ];
    } else {
      applyStudioPosture(session, "standing");
      naturalness = enforceAnatomicalPostureNaturalness(session.vrm);
      contacts = [
        { effector: "LeftFoot", error: 0 },
        { effector: "RightFoot", error: 0 },
        { effector: "LeftHand", error: 0 },
        { effector: "RightHand", error: 0 },
      ];
    }

    actor.root.updateMatrixWorld(true);
    const maxContactErrorM = contacts.reduce((acc, c) => Math.max(acc, c.error), 0);
    actor.contacts = contacts;
    if (actor.adapter) {
      actor.adapter.maxReachError = maxContactErrorM;
    }

    actorReports.push({
      actorId: actor.id,
      mode,
      contacts,
      maxContactErrorM,
      anatomicalNaturalness: naturalness,
    });
  }

  return {
    sceneId: state.scene.id,
    localFrame: state.localFrame,
    actors: actorReports,
    setAnchorCatalog,
  };
}

export {
  extractStudioSetAnchors,
  placeAndSolveCounterHandover,
  placeAndSolveOnStudioSurface,
  placeOnStudioPostureAnchor,
  solveStudioNavigationAndInteractionFrame,
};
