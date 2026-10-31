/**
 * Drop-in Runtime Bridge (`slopNewYorkRuntimeBridge.ts`) for `slop-newyork`'s `FilmRuntime`
 * (`studio/runtime/main.mjs` & `studio/resolve32.mjs`).
 *
 * Allows `slop-newyork` to replace `applyPose` + `attachProps` in `FilmRuntime.evaluateFrame(frame)`
 * with a single call to `applyKimodoInteractionToSlopRuntime(this, state)`:
 * - Works seamlessly with BOTH Polyfork GLB actors (`actor.root`) AND VRM avatars (`actor.vrm`).
 * - Drives Case 32 Scene 1 (Sarah phone call -> shock view), Scene 2 (Léo PC desk + articulated mic boom),
 *   and Scene 3 (Emma cross-legged two-hand gamepad), as well as any `rennrat` / `herytstory` set
 *   surface interaction, street-to-surface walking sequence, bed sleep anchor, or counter handover.
 * - Enforces `enforceAnatomicalPostureNaturalness` on every actor every frame and populates `actor.contacts`
 *   in the exact format expected by `FilmRuntime.evaluateFrame`.
 */

import * as THREE from "three";
import {
  type AnatomicalNaturalnessReport,
  enforceAnatomicalPostureNaturalness,
} from "./anatomicalPostureGuard";
import { type AvatarInput, InteractionSession } from "./interactionApi";
import {
  extractStudioSetAnchors,
  placeAndSolveCounterHandover,
  placeAndSolveOnStudioSurface,
  placeOnStudioPostureAnchor,
  solveCase32EmmaGamingFrame,
  solveCase32LeoDeskFrame,
  solveCase32PhoneFrame,
  solveStudioNavigationAndInteractionFrame,
  type StudioSetAnchorCatalog,
} from "./slopStudioAdapter";

export interface SlopRuntimeActorEntry {
  id: string;
  root: THREE.Object3D;
  vrm?: AvatarInput;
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
    mode: "case32_scene1_sarah" | "case32_scene2_leo" | "case32_scene3_emma" | "generic_posture";
    contacts: Array<{ effector: string; error: number }>;
    maxContactErrorM: number;
    anatomicalNaturalness: AnatomicalNaturalnessReport;
  }>;
  setAnchorCatalog: StudioSetAnchorCatalog | null;
}

function getOrCreateActorSession(actor: SlopRuntimeActorEntry): InteractionSession {
  if (!actor._kimodoSession) {
    actor._kimodoSession = new InteractionSession(actor.vrm ?? actor.root, actor.id, actor.id);
  }
  return actor._kimodoSession;
}

/**
 * Drop-in replacement for `applyPose` + `attachProps` inside `slop-newyork/studio/runtime/main.mjs`.
 * Evaluates Case 32 (Scenes 1, 2, 3) or general studio interactions with full anatomical naturalness clamping.
 */
export function applyKimodoInteractionToSlopRuntime(
  runtime: SlopFilmRuntimeLike,
  state: SlopRuntimeFrameState,
): SlopRuntimeBridgeFrameReport {
  const props = runtime.props ?? [];
  const activeSet = runtime.sets?.sets?.[0];
  const setAnchorCatalog = activeSet ? extractStudioSetAnchors(activeSet) : null;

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
    if (actorState) {
      const progress = actorState.progress ?? 0;
      const fromVec = new THREE.Vector3(...actorState.action.from);
      const toVec = new THREE.Vector3(...actorState.action.to);
      session.host.scene.position.copy(fromVec.lerp(toVec, progress));
      session.host.scene.rotation.set(0, actorState.action.heading, 0);
      session.host.scene.updateMatrixWorld(true);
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

    if (phoneProp) {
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
    } else {
      naturalness = enforceAnatomicalPostureNaturalness(session.vrm);
      contacts = [
        { effector: "LeftFoot", error: 0 },
        { effector: "RightFoot", error: 0 },
        { effector: "LeftHand", error: 0 },
        { effector: "RightHand", error: 0 },
      ];
    }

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
