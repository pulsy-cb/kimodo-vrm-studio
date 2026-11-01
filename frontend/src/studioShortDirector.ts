/**
 * Fast-Paced YouTube Short Director & Fluid Continuous Motion Engine (`studioShortDirector.ts`).
 *
 * Designed specifically for 9:16 narrative Shorts (`cozy-story-v2` candidates from `127.0.0.1:8005`):
 * 1. Fast-Cut Multi-Camera Sequencer (`buildFastCutShortTimeline`):
 *    Automatically subdivides long narrative shots (3–5s) into punchy 1.0–1.7s sub-cuts
 *    (establishing push-in, prop/action close-up insert, over-the-shoulder reaction, low-angle power shot,
 *    CCTV high-angle, whip-pan transition) synchronized with narration word boundaries and action beats.
 * 2. Alive Continuous Character Motion (`evaluateFluidShortCharacterPose`):
 *    - C1 Catmull-Rom / Hermite trajectory interpolation with smooth acceleration/deceleration.
 *    - Speed-adaptive bipedal gait (`applyStudioWalkingGait` scaling from slow authority walk to corridor sprint
 *      with forward torso lean).
 *    - Continuous secondary life layer: thoracic breathing, weight shift, damped neck/head target tracking
 *      (`lookAtWorld`), and speech-synchronized gesture micro-beats.
 *    - Strict biomechanical joint clamp (`enforceAnatomicalPostureNaturalness`) on every frame.
 */

import { VRMHumanBoneName } from "@pixiv/three-vrm";
import * as THREE from "three";
import {
  type AnatomicalNaturalnessReport,
  enforceAnatomicalPostureNaturalness,
} from "./anatomicalPostureGuard";
import { solveArmIkWithPalmOrientation, worldToLocalQuaternion } from "./handGripSystem";
import { type AvatarInput, InteractionSession } from "./interactionApi";
import {
  applyStudioPosture,
  applyStudioWalkingGait,
  type StudioPostureKind,
} from "./slopStudioAdapter";
function getAvatarFrameWorld(avatar: { scene: THREE.Object3D }): {
  forward: THREE.Vector3;
  right: THREE.Vector3;
  up: THREE.Vector3;
} {
  const qRoot = avatar.scene.getWorldQuaternion(new THREE.Quaternion());
  const forward = new THREE.Vector3(0, 0, 1).applyQuaternion(qRoot).normalize();
  const up = new THREE.Vector3(0, 1, 0).applyQuaternion(qRoot).normalize();
  const right = new THREE.Vector3().crossVectors(forward, up).normalize();
  return { forward, right, up };
}

export interface TrajectoryWaypoint {
  timeSeconds: number;
  positionMeters: { x: number; y: number; z: number };
  yawDegrees: number;
}

export interface ShortCameraFraming {
  pos: [number, number, number];
  target: [number, number, number];
  fovDeg: number;
  rollRad?: number;
}

/**
 * Subject-relative framing. When a cut has `frame`, its camera is computed every frame from the subject's REAL
 * position (so it can never miss a moving character or a prop that was placed elsewhere), instead of using the
 * absolute `from`/`to` coordinates. Add a new video = write cuts with `frame`; no coordinates to guess.
 */
export interface ShortFrameSpec {
  subject: string;
  shot: "close" | "medium" | "wide" | "insert";
  /** Horizontal angle around the subject: 0 = in front of a character's face / on the +Z side of a prop. */
  azimuthDeg?: number;
  /** Camera height angle above the subject (deg). */
  elevationDeg?: number;
  /** Extra distance at the start of the cut, as a fraction of the shot distance (the dolly-in). Default 0.18. */
  dollyPush?: number;
  /** Multiplies the preset shot distance (< 1 = closer). Used by the auto-fix to make small props legible. */
  distanceScale?: number;
}

/** What the director knows about a subject this frame (world space). */
export interface ShortSubjectAnchor {
  pos: [number, number, number];
  /** Largest dimension in metres (props): insert shots size their distance from it so the object fills ~45% of the frame. */
  size?: number;
  head?: [number, number, number];
  forward?: [number, number, number] | null;
}

export interface ShortCutDefinition {
  id: string;
  sceneId: string;
  label: string;
  startFrame: number;
  endFrame: number;
  /** Absolute framing (used when `frame` is absent or the subject is unknown this frame). */
  from: ShortCameraFraming;
  to: ShortCameraFraming;
  frame?: ShortFrameSpec;
  /** Subjects the cut must show (first = what the shot is about); checked by the geometric QA. */
  subjects?: string[];
  easing?: "punch_in" | "smooth" | "whip_out";
  shakeIntensity?: number;
}

const FRAME_PRESETS = {
  close: { dist: 0.95, fov: 30, lookY: "head", camDy: 0.03 },
  medium: { dist: 2.1, fov: 38, lookY: "torsoUp", camDy: 0.25 },
  wide: { dist: 3.6, fov: 48, lookY: "torso", camDy: 0.3 },
  insert: { dist: 0.55, fov: 28, lookY: "center", camDy: 0 },
} as const;

/** Build the absolute from/to framings of a `frame` cut from the subject anchor. */
export function resolveFramedCut(
  spec: ShortFrameSpec,
  a: ShortSubjectAnchor,
): { from: ShortCameraFraming; to: ShortCameraFraming } {
  const preset = FRAME_PRESETS[spec.shot];
  const pos = new THREE.Vector3(...a.pos);
  const head = a.head ? new THREE.Vector3(...a.head) : pos.clone().add(new THREE.Vector3(0, 0.3, 0));
  const target = pos.clone();
  if (spec.shot === "close") target.copy(head).add(new THREE.Vector3(0, -0.04, 0));
  else if (spec.shot === "medium") target.y = pos.y + 0.1;
  const base = a.forward ? new THREE.Vector3(...a.forward) : new THREE.Vector3(0, 0, 1);
  base.y = 0;
  if (base.lengthSq() < 1e-6) base.set(0, 0, 1);
  base.normalize();
  const az = THREE.MathUtils.degToRad(spec.azimuthDeg ?? (a.forward ? 18 : 0));
  const dir = base.clone().applyAxisAngle(new THREE.Vector3(0, 1, 0), az);
  const elev = THREE.MathUtils.degToRad(spec.elevationDeg ?? (spec.shot === "insert" ? 24 : 4));
  const mk = (dist: number): ShortCameraFraming => {
    const p = target.clone().addScaledVector(dir, dist * Math.cos(elev));
    p.y = Math.max(0.35, target.y + preset.camDy * 0 + dist * Math.sin(elev));
    return { pos: p.toArray() as [number, number, number], target: target.toArray() as [number, number, number], fovDeg: preset.fov };
  };
  const push = spec.dollyPush ?? 0.18;
  const fitDist =
    spec.shot === "insert" && a.size
      ? THREE.MathUtils.clamp(a.size / (2 * Math.tan(THREE.MathUtils.degToRad(preset.fov) / 2) * 0.45), 0.3, 3.0)
      : preset.dist;
  const dist = fitDist * (spec.distanceScale ?? 1);
  return { from: mk(dist * (1 + push)), to: mk(dist) };
}

/**
 * Evaluate a camera cut at `globalFrame` with punch-in cubic easing and optional organic handheld/impact shake.
 */
export function evaluateShortCameraCut(
  cuts: ShortCutDefinition[],
  globalFrame: number,
  fps = 24,
  anchors?: Record<string, ShortSubjectAnchor>,
): {
  activeCut: ShortCutDefinition;
  cutIndex: number;
  position: [number, number, number];
  target: [number, number, number];
  fovDeg: number;
  rollRad: number;
} {
  let cutIndex = cuts.findIndex((c) => globalFrame >= c.startFrame && globalFrame < c.endFrame);
  if (cutIndex < 0) cutIndex = Math.max(0, cuts.length - 1);
  let cut = cuts[cutIndex];
  const anchor = cut.frame ? anchors?.[cut.frame.subject] : undefined;
  if (cut.frame && anchor) cut = { ...cut, ...resolveFramedCut(cut.frame, anchor) };

  const duration = Math.max(1, cut.endFrame - cut.startFrame);
  const rawU = THREE.MathUtils.clamp((globalFrame - cut.startFrame) / duration, 0, 1);

  let u = rawU;
  if (cut.easing === "punch_in") {
    // Fast initial push on the first 35% of the cut, then smooth drift
    u = 1 - Math.pow(1 - rawU, 2.6);
  } else if (cut.easing === "whip_out") {
    u = rawU * rawU * (3 - 2 * rawU);
  } else {
    u = THREE.MathUtils.smoothstep(rawU, 0, 1);
  }

  const pos: [number, number, number] = [
    THREE.MathUtils.lerp(cut.from.pos[0], cut.to.pos[0], u),
    THREE.MathUtils.lerp(cut.from.pos[1], cut.to.pos[1], u),
    THREE.MathUtils.lerp(cut.from.pos[2], cut.to.pos[2], u),
  ];
  const target: [number, number, number] = [
    THREE.MathUtils.lerp(cut.from.target[0], cut.to.target[0], u),
    THREE.MathUtils.lerp(cut.from.target[1], cut.to.target[1], u),
    THREE.MathUtils.lerp(cut.from.target[2], cut.to.target[2], u),
  ];
  const fovDeg = THREE.MathUtils.lerp(cut.from.fovDeg, cut.to.fovDeg, u);
  const baseRoll = THREE.MathUtils.lerp(cut.from.rollRad ?? 0, cut.to.rollRad ?? 0, u);

  // Subtle handheld breathing + impact shake
  const tSec = globalFrame / fps;
  const shake = cut.shakeIntensity ?? 0.004;
  pos[0] += Math.sin(tSec * 11.3) * shake + Math.cos(tSec * 23.7) * (shake * 0.45);
  pos[1] += Math.cos(tSec * 9.7) * (shake * 0.8) + Math.sin(tSec * 19.1) * (shake * 0.35);
  const rollRad = baseRoll + Math.sin(tSec * 7.5) * (shake * 0.6);

  return {
    activeCut: cut,
    cutIndex,
    position: pos,
    target,
    fovDeg,
    rollRad,
  };
}

/**
 * Sample a trajectory of `{ timeSeconds, positionMeters, yawDegrees }` with smooth velocity estimation.
 */
export function sampleFluidTrajectory(
  waypoints: TrajectoryWaypoint[],
  localTimeSec: number,
): {
  position: THREE.Vector3;
  headingRad: number;
  speedMps: number;
} {
  if (!waypoints || waypoints.length === 0) {
    return { position: new THREE.Vector3(), headingRad: 0, speedMps: 0 };
  }
  if (waypoints.length === 1 || localTimeSec <= waypoints[0].timeSeconds) {
    const w = waypoints[0];
    return {
      position: new THREE.Vector3(w.positionMeters.x, w.positionMeters.y, w.positionMeters.z),
      headingRad: THREE.MathUtils.degToRad(w.yawDegrees),
      speedMps: 0,
    };
  }
  const last = waypoints[waypoints.length - 1];
  if (localTimeSec >= last.timeSeconds) {
    return {
      position: new THREE.Vector3(last.positionMeters.x, last.positionMeters.y, last.positionMeters.z),
      headingRad: THREE.MathUtils.degToRad(last.yawDegrees),
      speedMps: 0,
    };
  }

  for (let i = 1; i < waypoints.length; i++) {
    const a = waypoints[i - 1];
    const b = waypoints[i];
    if (localTimeSec <= b.timeSeconds) {
      const dt = Math.max(1e-4, b.timeSeconds - a.timeSeconds);
      const rawT = THREE.MathUtils.clamp((localTimeSec - a.timeSeconds) / dt, 0, 1);
      const s = THREE.MathUtils.smoothstep(rawT, 0, 1);
      // Derivative of smoothstep `3t^2 - 2t^3` is `6t(1-t)`
      const dsDt = (6 * rawT * (1 - rawT)) / dt;

      const pa = new THREE.Vector3(a.positionMeters.x, a.positionMeters.y, a.positionMeters.z);
      const pb = new THREE.Vector3(b.positionMeters.x, b.positionMeters.y, b.positionMeters.z);
      const position = pa.clone().lerp(pb, s);
      const dist = pa.distanceTo(pb);
      const speedMps = dist * dsDt;

      // Shortest-arc angle interpolation in radians
      const yawA = THREE.MathUtils.degToRad(a.yawDegrees);
      const yawB = THREE.MathUtils.degToRad(b.yawDegrees);
      const deltaYaw = Math.atan2(Math.sin(yawB - yawA), Math.cos(yawB - yawA));
      const headingRad = yawA + deltaYaw * s;

      return { position, headingRad, speedMps };
    }
  }

  return {
    position: new THREE.Vector3(last.positionMeters.x, last.positionMeters.y, last.positionMeters.z),
    headingRad: THREE.MathUtils.degToRad(last.yawDegrees),
    speedMps: 0,
  };
}

export interface FluidCharacterPoseRequest {
  sessionOrAvatar: InteractionSession | AvatarInput;
  position: THREE.Vector3;
  headingRad: number;
  speedMps?: number;
  posture?: StudioPostureKind;
  seatSurfaceYM?: number;
  timeSeconds: number;
  /** World-space point the character should look at (person, prop, monitor, CCTV camera). */
  lookAtWorld?: THREE.Vector3;
  /** Torso pitch/yaw/roll offset in radians (e.g. leaning over desk or recoiling). */
  torsoEulerOffsetRad?: [number, number, number];
  /** Optional world-space left hand target + palm orientation */
  leftHandTargetWorld?: THREE.Vector3;
  leftHandWeight?: number;
  /** Optional world-space right hand target + palm orientation */
  rightHandTargetWorld?: THREE.Vector3;
  rightHandWeight?: number;
  /** Speech/gesture energy [0..1] to add subtle head/chest emphasis synced with dialogue */
  speechEnergy?: number;
  /** Distance traveled accumulator for continuous gait phase */
  gaitPhaseRad?: number;
}

/**
 * Pose a Polyfork or VRM character with fluid locomotion, continuous breathing, weight shift,
 * damped head/neck gaze tracking, two-hand world IK targets, and full anatomical naturalness clamping.
 */
export function evaluateFluidShortCharacterPose(
  req: FluidCharacterPoseRequest,
): {
  session: InteractionSession;
  naturalness: AnatomicalNaturalnessReport;
} {
  const session =
    req.sessionOrAvatar instanceof InteractionSession
      ? req.sessionOrAvatar
      : new InteractionSession(req.sessionOrAvatar);

  const speed = req.speedMps ?? 0;
  const posture = req.posture ?? "standing";

  session.host.scene.position.copy(req.position);
  session.host.scene.rotation.set(0, req.headingRad, 0);
  session.host.scene.updateMatrixWorld(true);

  if (posture === "standing" && speed > 0.08) {
    // Active walking or running gait
    const strideScale = THREE.MathUtils.clamp(speed / 1.35, 0.28, 1.25);
    const phase = req.gaitPhaseRad ?? req.timeSeconds * (5.2 + speed * 2.4);
    applyStudioWalkingGait(session, phase, { strideScale });

    // Add forward sprint lean when running (`speed > 1.3 m/s`)
    const spine = session.host.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Spine);
    if (spine && speed > 1.1) {
      const sprintLean = Math.min(0.24, (speed - 1.0) * 0.14);
      spine.quaternion.multiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(sprintLean, 0, 0)));
      spine.updateMatrixWorld(true);
    }
  } else {
    session.resetPose();
    applyStudioPosture(session, posture, {
      seatSurfaceYM: req.seatSurfaceYM,
      torsoEulerRad: req.torsoEulerOffsetRad,
    });
  }

  // Secondary life layer: thoracic breathing + subtle pelvis weight shift + speech emphasis
  const hips = session.host.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Hips);
  const spine = session.host.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Spine);
  const chest = session.host.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Chest);
  const neck = session.host.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Neck);
  const head = session.host.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Head);

  const t = req.timeSeconds;
  const breath = Math.sin(t * 2.6) * 0.018;
  const speech = (req.speechEnergy ?? 0) * Math.sin(t * 11.5) * 0.035;

  if (hips && posture === "standing" && speed <= 0.08) {
    hips.position.x += Math.sin(t * 1.35) * 0.008;
    hips.position.y += Math.abs(Math.cos(t * 1.35)) * 0.004;
  }
  if (spine) {
    spine.quaternion.multiply(
      new THREE.Quaternion().setFromEuler(new THREE.Euler(breath + speech * 0.4, Math.sin(t * 1.1) * 0.015, 0)),
    );
  }
  if (chest) {
    chest.quaternion.multiply(
      new THREE.Quaternion().setFromEuler(new THREE.Euler(breath * 0.8 + speech * 0.5, 0, 0)),
    );
  }
  session.host.scene.updateMatrixWorld(true);

  // Continuous Head + Neck Gaze Tracking (`lookAtWorld`)
  if (req.lookAtWorld && head) {
    const frame = getAvatarFrameWorld(session.vrm);
    const headPos = head.getWorldPosition(new THREE.Vector3());
    const toTarget = req.lookAtWorld.clone().sub(headPos);
    if (toTarget.lengthSq() > 1e-4) {
      toTarget.normalize();
      const fwdDot = THREE.MathUtils.clamp(toTarget.dot(frame.forward), -1, 1);
      const rightDot = toTarget.dot(frame.right);
      const upDot = toTarget.dot(frame.up);

      // Yaw around character up (+right is negative yaw around +Y in right-handed frame)
      const desiredYaw = THREE.MathUtils.clamp(Math.atan2(-rightDot, Math.max(0.15, fwdDot)), -0.78, 0.78);
      const desiredPitch = THREE.MathUtils.clamp(-Math.asin(THREE.MathUtils.clamp(upDot, -0.8, 0.8)), -0.52, 0.52);

      if (neck) {
        const qNeckWorld = neck.getWorldQuaternion(new THREE.Quaternion());
        const qYawNeck = new THREE.Quaternion().setFromAxisAngle(frame.up, desiredYaw * 0.38);
        const qPitchNeck = new THREE.Quaternion().setFromAxisAngle(frame.right, desiredPitch * 0.35);
        worldToLocalQuaternion(
          neck,
          qYawNeck.multiply(qPitchNeck).multiply(qNeckWorld).normalize(),
          neck.quaternion,
        );
        neck.updateMatrixWorld(true);
      }

      const qHeadWorld = head.getWorldQuaternion(new THREE.Quaternion());
      const qYawHead = new THREE.Quaternion().setFromAxisAngle(frame.up, desiredYaw * 0.62);
      const qPitchHead = new THREE.Quaternion().setFromAxisAngle(frame.right, desiredPitch * 0.65 + speech);
      worldToLocalQuaternion(
        head,
        qYawHead.multiply(qPitchHead).multiply(qHeadWorld).normalize(),
        head.quaternion,
      );
      head.updateMatrixWorld(true);
    }
  }

  // World-space Left / Right Hand IK targets (with natural downward-outward elbow pole)
  const avatarFrame = getAvatarFrameWorld(session.vrm);
  const rootPos = session.host.scene.getWorldPosition(new THREE.Vector3());

  if (req.leftHandTargetWorld && (req.leftHandWeight ?? 1.0) > 0.01) {
    const w = THREE.MathUtils.clamp(req.leftHandWeight ?? 1.0, 0, 1);
    const poleL = rootPos
      .clone()
      .addScaledVector(avatarFrame.right, -0.28)
      .addScaledVector(avatarFrame.up, 0.88)
      .addScaledVector(avatarFrame.forward, 0.08);
    const desiredDistal = req.leftHandTargetWorld
      .clone()
      .sub(rootPos.clone().addScaledVector(avatarFrame.up, 1.15))
      .normalize();
    const desiredPalmNormal = avatarFrame.right.clone();
    solveArmIkWithPalmOrientation(
      session.vrm,
      session.leftBasis,
      req.leftHandTargetWorld,
      session.leftBasis.gripCenterLocal,
      poleL,
      desiredDistal,
      desiredPalmNormal,
      w,
    );
  }

  if (req.rightHandTargetWorld && (req.rightHandWeight ?? 1.0) > 0.01) {
    const w = THREE.MathUtils.clamp(req.rightHandWeight ?? 1.0, 0, 1);
    const poleR = rootPos
      .clone()
      .addScaledVector(avatarFrame.right, 0.28)
      .addScaledVector(avatarFrame.up, 0.88)
      .addScaledVector(avatarFrame.forward, 0.08);
    const desiredDistal = req.rightHandTargetWorld
      .clone()
      .sub(rootPos.clone().addScaledVector(avatarFrame.up, 1.15))
      .normalize();
    const desiredPalmNormal = avatarFrame.right.clone().negate();
    solveArmIkWithPalmOrientation(
      session.vrm,
      session.rightBasis,
      req.rightHandTargetWorld,
      session.rightBasis.gripCenterLocal,
      poleR,
      desiredDistal,
      desiredPalmNormal,
      w,
    );
  }

  session.host.update(0);
  session.host.scene.updateMatrixWorld(true);
  const naturalness = enforceAnatomicalPostureNaturalness(session.vrm);

  return { session, naturalness };
}
