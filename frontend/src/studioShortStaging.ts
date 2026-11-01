/**
 * Declarative Scene Staging Engine (`studioShortStaging.ts`).
 *
 * Drives 3D sets, story props, VFX animations, actor trajectories, gaze tracking,
 * hand IK targets, and Kimodo object interactions purely from a JSON staging document
 * (`frontend/public/stagings/<projectId>.json`).
 *
 * Shared between:
 * - Headless video renderer & QA/autofix CLI (`scripts/render_short_project.mjs`)
 * - Interactive browser 3D WebGL stage (`frontend/src/projectCEIXLiveStage.ts`)
 */

import * as THREE from "three";
import { analyzeShot, type QaSubject, type ShotQaReport } from "./directorQa";
import type { InteractionActionId } from "./interactableObjectProfile";
import { InteractionSession, offsetTimingWindow, STANDARD_TIMING_WINDOW } from "./interactionApi";
import {
  createSlopControllerProp,
  createSlopHeadsetProp,
  createSlopKeyboardProp,
  createSlopMonitorProp,
  createSlopMouseProp,
  createSlopSmartphoneProp,
  placeAndSolveOnStudioSurface,
  type StudioPostureKind,
  type StudioSurfaceAnchor,
} from "./slopStudioAdapter";
import {
  evaluateFluidShortCharacterPose,
  evaluateShortCameraCut,
  sampleFluidTrajectory,
  type ShortCutDefinition,
  type ShortSubjectAnchor,
  type TrajectoryWaypoint,
} from "./studioShortDirector";

export interface ProceduralBoxSpec {
  size: [number, number, number];
  position: [number, number, number];
  rotation?: [number, number, number];
  color: number | string;
  emissive?: number | string;
  opacity?: number;
}

export interface StagingPropSpec {
  id: string;
  /** Which set group owns this prop ("GLOBAL" attaches directly to the stage root). */
  setId: string;
  kind:
    | "box"
    | "slop_monitor"
    | "slop_keyboard"
    | "slop_smartphone"
    | "slop_controller"
    | "slop_mouse"
    | "slop_headset"
    | "door"
    | "sparks"
    | "point_light";
  size?: [number, number, number];
  position: [number, number, number];
  rotation?: [number, number, number];
  color?: number | string;
  emissive?: number | string;
  opacity?: number;
  count?: number;
  distance?: number;
  /** Keep this prop visible when a real exported city `.glb` decor replaces procedural room boxes. */
  keepInRealDecor?: boolean;
  /** Expose this prop in `subjectIndex` and `anchors` for subject-relative camera framing & QA. */
  isSubject?: boolean;
}

export type StagingPropAnimationSpec =
  | {
      propId: string;
      kind: "sparks_burst";
      startTime: number;
    }
  | {
      propId: string;
      kind: "pulse_light";
      baseIntensity: number;
      ampIntensity: number;
      freqRadPerSec: number;
    }
  | {
      propId: string;
      kind: "door_hinge";
      startTime: number;
      endTime: number;
      targetYawRad: number;
    }
  | {
      propId: string;
      kind: "fall_drop";
      startTime: number;
      duration: number;
      restPosition: [number, number, number];
      dropStartPosition: [number, number, number];
      dropDelta: [number, number, number];
      dropRotation: [number, number, number];
    }
  | {
      propId: string;
      kind: "color_switch";
      switchTime: number;
      beforeColor: number | string;
      beforeEmissive: number | string;
      afterColor: number | string;
      afterEmissive: number | string;
    };

export interface StagingLookAtSpec {
  point?: [number, number, number];
  actorId?: string;
  offset?: [number, number, number];
  pitchOsc?: {
    startTime: number;
    freq: number;
    amp: number;
  };
}

export interface StagingHandTargetSpec {
  point?: [number, number, number];
  actorOffset?: [number, number, number];
  osc?: {
    axis: "x" | "y" | "z";
    freq: number;
    amp: number;
    minZero?: boolean;
  };
  weight?: number;
}

export interface StagingPropTransformSpec {
  propId: string;
  visible?: boolean;
  position?: [number, number, number];
  rotation?: [number, number, number];
  actorOffset?: [number, number, number];
}

export interface StagingKimodoInteractionSpec {
  propId: string;
  profile: string;
  action: InteractionActionId;
  hand?: "left" | "right";
  startFrameOffset?: number;
  surfaceAnchor?: StudioSurfaceAnchor;
}

export interface StagingActorPhaseSpec {
  startTime?: number;
  endTime?: number;
  lookAt?: StagingLookAtSpec;
  torsoEulerOffsetRad?: [number, number, number];
  speechEnergy?: number;
  leftHand?: StagingHandTargetSpec;
  rightHand?: StagingHandTargetSpec;
  propTransforms?: StagingPropTransformSpec[];
  kimodoInteraction?: StagingKimodoInteractionSpec;
}

export interface StagingActorTrackSpec {
  actorId: string;
  visibleFromTime?: number;
  posture?: StudioPostureKind;
  seatSurfaceYM?: number;
  waypoints: TrajectoryWaypoint[];
  phases?: StagingActorPhaseSpec[];
}

export interface StagingSceneSpec {
  id: string;
  label?: string;
  startFrame: number;
  endFrame: number;
  activeSet: string;
  hiddenProps?: string[];
  propAnimations?: StagingPropAnimationSpec[];
  actors: StagingActorTrackSpec[];
}

export interface StagingDecorStageSpec {
  locationId?: string;
  room?: string;
  offset: [number, number, number];
  yawDeg?: number;
  bounds: {
    min: [number, number, number];
    max: [number, number, number];
  };
}

export interface StagingDocument {
  schemaVersion: "kimodo-staging-v1";
  projectId: string;
  fps?: number;
  durationFrames: number;
  castFallback?: Record<string, string>;
  narrationSegments?: Array<{ start: number; end: number; text: string }>;
  proceduralSets?: Record<string, ProceduralBoxSpec[]>;
  realDecorWallPlates?: Array<{
    setId: string;
    size: [number, number, number];
    position: [number, number, number];
    color: number | string;
  }>;
  props: StagingPropSpec[];
  scenes: StagingSceneSpec[];
}

export interface StagingLoadedActor {
  root: THREE.Object3D;
  session: InteractionSession;
}

export interface StagingRuntime {
  doc: StagingDocument;
  root: THREE.Group;
  sets: Record<string, THREE.Group>;
  props: Record<string, THREE.Object3D>;
  propSpecs: Record<string, StagingPropSpec>;
  actors: Record<string, StagingLoadedActor>;
  decor: {
    root: THREE.Group;
    stages: Record<string, StagingDecorStageSpec>;
  } | null;
}

function parseColorHex(c: number | string | undefined, fallback = 0xffffff): number {
  if (typeof c === "number") return c;
  if (typeof c === "string") {
    const clean = c.trim().replace(/^#/, "").replace(/^0x/i, "");
    const parsed = Number.parseInt(clean, 16);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  return fallback;
}

function addBoxMesh(parent: THREE.Object3D, spec: ProceduralBoxSpec): THREE.Mesh<THREE.BoxGeometry, THREE.MeshStandardMaterial> {
  const color = parseColorHex(spec.color, 0x64748b);
  const emissive = spec.emissive !== undefined ? parseColorHex(spec.emissive, 0) : 0;
  const opacity = spec.opacity ?? 1.0;
  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(...spec.size),
    new THREE.MeshStandardMaterial({
      color,
      roughness: 0.72,
      emissive,
      emissiveIntensity: emissive ? 0.85 : 0,
      transparent: opacity < 1.0,
      opacity,
    }),
  );
  mesh.position.fromArray(spec.position);
  if (spec.rotation) {
    mesh.rotation.set(spec.rotation[0], spec.rotation[1], spec.rotation[2]);
  }
  parent.add(mesh);
  return mesh;
}

function createDoorProp(spec: StagingPropSpec): THREE.Group {
  const doorPivot = new THREE.Group();
  doorPivot.position.fromArray(spec.position);
  if (spec.rotation) {
    doorPivot.rotation.set(spec.rotation[0], spec.rotation[1], spec.rotation[2]);
  }
  addBoxMesh(doorPivot, {
    size: [0.07, 2.2, 0.82],
    position: [0, 1.1, -0.41],
    color: spec.color ?? 0x7c2d12,
  });
  addBoxMesh(doorPivot, {
    size: [0.03, 0.85, 0.52],
    position: [0, 1.48, -0.41],
    color: 0x93c5fd,
    emissive: 0xf97316,
    opacity: 0.42,
  });
  addBoxMesh(doorPivot, {
    size: [0.14, 0.04, 0.12],
    position: [0.06, 1.05, -0.72],
    color: 0xe2e8f0,
  });
  return doorPivot;
}

function createSparksProp(spec: StagingPropSpec): THREE.Group {
  const count = spec.count ?? 18;
  const group = new THREE.Group();
  // Deterministic pseudo-random directions so renders and QA are 100% reproducible
  for (let i = 0; i < count; i++) {
    const s1 = Math.sin(i * 12.9898 + 1.23) * 43758.5453;
    const s2 = Math.sin(i * 78.233 + 4.56) * 43758.5453;
    const s3 = Math.sin(i * 39.346 + 7.89) * 43758.5453;
    const r1 = s1 - Math.floor(s1);
    const r2 = s2 - Math.floor(s2);
    const r3 = s3 - Math.floor(s3);
    const sp = new THREE.Mesh(
      new THREE.SphereGeometry(0.028, 8, 8),
      new THREE.MeshStandardMaterial({
        color: 0xfef08a,
        emissive: 0xf97316,
        emissiveIntensity: 2.2,
      }),
    );
    sp.userData.dir = new THREE.Vector3((r1 - 0.5) * 2.2, 0.5 + r2 * 1.8, (r3 - 0.2) * 2.0);
    group.add(sp);
  }
  group.position.fromArray(spec.position);
  return group;
}

/**
 * Construct all procedural fallback sets, story props, and optional exported city decor `.glb`
 * inside `parentGroup` from a declarative `StagingDocument`.
 */
export function buildStagingRuntime(options: {
  doc: StagingDocument;
  parentGroup: THREE.Object3D;
  actors?: Record<string, StagingLoadedActor>;
  decorLoadedScene?: THREE.Object3D | null;
  decorStages?: Record<string, StagingDecorStageSpec> | null;
}): StagingRuntime {
  const { doc, parentGroup } = options;
  const root = new THREE.Group();
  root.name = `StagingRuntime_${doc.projectId}`;
  parentGroup.add(root);

  const sets: Record<string, THREE.Group> = {};
  const ensureSetGroup = (setId: string): THREE.Group => {
    if (!sets[setId]) {
      const g = new THREE.Group();
      g.name = `Set_${setId}`;
      root.add(g);
      sets[setId] = g;
    }
    return sets[setId];
  };

  for (const [setId, boxes] of Object.entries(doc.proceduralSets ?? {})) {
    const g = ensureSetGroup(setId);
    for (const b of boxes) {
      addBoxMesh(g, b);
    }
  }

  const props: Record<string, THREE.Object3D> = {};
  const propSpecs: Record<string, StagingPropSpec> = {};
  const keepInDecorSet = new Set<THREE.Object3D>();

  for (const spec of doc.props) {
    propSpecs[spec.id] = spec;
    const targetParent = spec.setId === "GLOBAL" ? root : ensureSetGroup(spec.setId);
    let obj: THREE.Object3D;

    switch (spec.kind) {
      case "slop_monitor":
        obj = createSlopMonitorProp();
        break;
      case "slop_keyboard":
        obj = createSlopKeyboardProp();
        break;
      case "slop_smartphone":
        obj = createSlopSmartphoneProp();
        break;
      case "slop_controller":
        obj = createSlopControllerProp();
        break;
      case "slop_mouse":
        obj = createSlopMouseProp();
        break;
      case "slop_headset":
        obj = createSlopHeadsetProp();
        break;
      case "door":
        obj = createDoorProp(spec);
        break;
      case "sparks":
        obj = createSparksProp(spec);
        break;
      case "point_light": {
        const light = new THREE.PointLight(parseColorHex(spec.color, 0xff2200), 0, spec.distance ?? 8.0);
        light.position.fromArray(spec.position);
        targetParent.add(light);
        obj = light;
        break;
      }
      case "box":
      default:
        obj = addBoxMesh(targetParent, {
          size: spec.size ?? [0.1, 0.1, 0.1],
          position: spec.position,
          rotation: spec.rotation,
          color: spec.color ?? 0x94a3b8,
          emissive: spec.emissive,
          opacity: spec.opacity,
        });
        break;
    }

    if (spec.kind !== "box" && spec.kind !== "door" && spec.kind !== "sparks" && spec.kind !== "point_light") {
      obj.position.fromArray(spec.position);
      if (spec.rotation) {
        obj.rotation.set(spec.rotation[0], spec.rotation[1], spec.rotation[2]);
      }
      targetParent.add(obj);
    }

    obj.name = spec.id;
    props[spec.id] = obj;
    if (spec.keepInRealDecor) {
      keepInDecorSet.add(obj);
    }
  }

  let decor: StagingRuntime["decor"] = null;
  if (options.decorLoadedScene && options.decorStages) {
    const decorRoot = new THREE.Group();
    decorRoot.name = "ExportedCityDecorRoot";
    decorRoot.matrixAutoUpdate = false;
    decorRoot.add(options.decorLoadedScene);
    root.add(decorRoot);

    for (const g of Object.values(sets)) {
      for (const child of g.children) {
        if (!keepInDecorSet.has(child) && !(child as THREE.Light).isLight) {
          child.visible = false;
        }
      }
    }

    for (const plate of doc.realDecorWallPlates ?? []) {
      const g = ensureSetGroup(plate.setId);
      addBoxMesh(g, {
        size: plate.size,
        position: plate.position,
        color: plate.color,
      });
    }

    decor = {
      root: decorRoot,
      stages: options.decorStages,
    };
  }

  return {
    doc,
    root,
    sets,
    props,
    propSpecs,
    actors: options.actors ?? {},
    decor,
  };
}

function visibleInHierarchy(o: THREE.Object3D): boolean {
  for (let n: THREE.Object3D | null = o; n; n = n.parent) {
    if (!n.visible) return false;
  }
  return true;
}

function evalHandTarget(
  spec: StagingHandTargetSpec | undefined,
  actorPos: THREE.Vector3,
  tLocal: number,
): { target?: THREE.Vector3; weight: number } {
  if (!spec) return { target: undefined, weight: 0 };
  let base: THREE.Vector3;
  if (spec.actorOffset) {
    base = actorPos.clone().add(new THREE.Vector3(...spec.actorOffset));
  } else if (spec.point) {
    base = new THREE.Vector3(...spec.point);
  } else {
    return { target: undefined, weight: 0 };
  }

  if (spec.osc) {
    let delta = Math.sin(tLocal * spec.osc.freq) * spec.osc.amp;
    if (spec.osc.minZero) delta = Math.max(0, delta);
    base[spec.osc.axis] += delta;
  }

  return { target: base, weight: spec.weight ?? 0.95 };
}

/**
 * Evaluate a single frame `f` of a `StagingRuntime`:
 * - Positions the real decor stage for the active cut's scene
 * - Evaluates all prop animations and actor trajectories/postures/IK/Kimodo interactions
 * - Computes `subjectIndex` and `anchors` for all visible characters and `isSubject` props
 * - Re-evaluates `evaluateShortCameraCut` with `anchors` so subject-relative `frame` cuts track their real 3D subject
 * - Optionally runs `analyzeShot` when `qaCutSubjects` is provided
 */
export function evaluateStagingFrame(options: {
  runtime: StagingRuntime;
  cuts: ShortCutDefinition[];
  frame: number;
  camera?: THREE.PerspectiveCamera;
  applyCamera?: boolean;
  orbitTarget?: THREE.Vector3;
  qaCutSubjects?: Record<string, string[]> | null;
}): {
  allNatural: boolean;
  cutId: string;
  cutIndex: number;
  activeCut: ShortCutDefinition;
  camFinal: ReturnType<typeof evaluateShortCameraCut>;
  subjectIndex: Record<string, QaSubject>;
  anchors: Record<string, ShortSubjectAnchor>;
  stageBounds: THREE.Box3 | null;
  qa: ShotQaReport | null;
} {
  const { runtime, cuts, frame, camera } = options;
  const applyCam = options.applyCamera ?? true;
  const fps = runtime.doc.fps ?? 24;
  const f = THREE.MathUtils.clamp(Math.round(frame), 0, Math.max(0, runtime.doc.durationFrames - 1));
  const tGlobal = f / fps;

  // 1. Initial camera cut lookup (for active sceneId & stage placement)
  const camInit = evaluateShortCameraCut(cuts, f, fps);
  let stageBounds: THREE.Box3 | null = null;
  if (runtime.decor) {
    const stg = runtime.decor.stages[camInit.activeCut.sceneId];
    if (stg) {
      const m = new THREE.Matrix4().compose(
        new THREE.Vector3(...stg.offset),
        new THREE.Quaternion().setFromAxisAngle(
          new THREE.Vector3(0, 1, 0),
          THREE.MathUtils.degToRad(stg.yawDeg || 0),
        ),
        new THREE.Vector3(1, 1, 1),
      );
      const inv = m.clone().invert();
      runtime.decor.root.matrix.copy(inv);
      runtime.decor.root.updateMatrixWorld(true);
      const lo = new THREE.Vector3(...stg.bounds.min).applyMatrix4(inv);
      const hi = new THREE.Vector3(...stg.bounds.max).applyMatrix4(inv);
      stageBounds = new THREE.Box3(lo.clone().min(hi), lo.clone().max(hi));
    }
  }

  // 2. Hide all sets, actors, and global props first
  for (const g of Object.values(runtime.sets)) {
    g.visible = false;
  }
  for (const actor of Object.values(runtime.actors)) {
    actor.root.visible = false;
  }
  for (const [pid, spec] of Object.entries(runtime.propSpecs)) {
    const obj = runtime.props[pid];
    if (!obj) continue;
    if (spec.setId === "GLOBAL") {
      obj.visible = false;
    } else if (spec.kind === "point_light") {
      (obj as THREE.PointLight).intensity = 0;
    }
  }

  // 3. Find active scene for frame `f`
  const sceneSpec =
    runtime.doc.scenes.find((s) => f >= s.startFrame && f < s.endFrame) ??
    runtime.doc.scenes[runtime.doc.scenes.length - 1];

  let allNatural = true;

  if (sceneSpec) {
    const tLocal = (f - sceneSpec.startFrame) / fps;
    const setGroup = runtime.sets[sceneSpec.activeSet];
    if (setGroup) setGroup.visible = true;

    // Reset set-bound story props visibility unless hidden by `hiddenProps`
    const hiddenSet = new Set(sceneSpec.hiddenProps ?? []);
    for (const [pid, spec] of Object.entries(runtime.propSpecs)) {
      if (spec.setId === sceneSpec.activeSet && runtime.props[pid] && spec.keepInRealDecor) {
        runtime.props[pid].visible = !hiddenSet.has(pid);
      } else if (spec.setId === sceneSpec.activeSet && runtime.props[pid] && !runtime.decor) {
        runtime.props[pid].visible = !hiddenSet.has(pid);
      }
    }

    // 4. Evaluate declarative prop animations
    for (const anim of sceneSpec.propAnimations ?? []) {
      const obj = runtime.props[anim.propId];
      if (!obj) continue;

      switch (anim.kind) {
        case "sparks_burst": {
          const isBursting = tLocal >= anim.startTime;
          obj.visible = isBursting;
          if (isBursting) {
            const dtExp = tLocal - anim.startTime;
            obj.children.forEach((sp, idx) => {
              const cycle = (dtExp * 2.4 + idx * 0.07) % 1.0;
              const dir = (sp.userData.dir as THREE.Vector3) ?? new THREE.Vector3(0, 1, 0);
              sp.position.copy(dir).multiplyScalar(cycle * 0.85);
              sp.position.y -= cycle * cycle * 0.65;
              sp.scale.setScalar(Math.max(0.15, 1.0 - cycle));
            });
          }
          break;
        }
        case "pulse_light": {
          const light = obj as THREE.PointLight;
          light.visible = true;
          light.intensity = anim.baseIntensity + Math.sin(tGlobal * anim.freqRadPerSec) * anim.ampIntensity;
          break;
        }
        case "door_hinge": {
          const openU = THREE.MathUtils.smoothstep(tLocal, anim.startTime, anim.endTime);
          obj.rotation.y = openU * anim.targetYawRad;
          break;
        }
        case "fall_drop": {
          if (tLocal < anim.startTime) {
            obj.position.fromArray(anim.restPosition);
            obj.rotation.set(0, 0, 0);
          } else {
            const fallU = Math.min(1, (tLocal - anim.startTime) / Math.max(1e-4, anim.duration));
            obj.position.set(
              anim.dropStartPosition[0] + fallU * anim.dropDelta[0],
              anim.dropStartPosition[1] + fallU * fallU * anim.dropDelta[1],
              anim.dropStartPosition[2] + fallU * anim.dropDelta[2],
            );
            obj.rotation.set(
              fallU * anim.dropRotation[0],
              fallU * anim.dropRotation[1],
              fallU * anim.dropRotation[2],
            );
          }
          break;
        }
        case "color_switch": {
          const mesh = obj as THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;
          if (mesh.material) {
            const switched = tLocal >= anim.switchTime;
            mesh.material.color.setHex(
              parseColorHex(switched ? anim.afterColor : anim.beforeColor),
            );
            mesh.material.emissive.setHex(
              parseColorHex(switched ? anim.afterEmissive : anim.beforeEmissive),
            );
          }
          break;
        }
      }
    }

    // 5. First pass: sample all actor trajectories in this scene so actors can look at each other's current position
    const sampledPositions: Record<string, { position: THREE.Vector3; headingRad: number; speedMps: number }> = {};
    for (const track of sceneSpec.actors) {
      if (tLocal < (track.visibleFromTime ?? 0)) continue;
      sampledPositions[track.actorId] = sampleFluidTrajectory(track.waypoints, tLocal);
    }

    // 6. Second pass: evaluate each visible actor's phase, props, posture, gaze, hand IK, and Kimodo interaction
    for (const track of sceneSpec.actors) {
      if (tLocal < (track.visibleFromTime ?? 0)) continue;
      const actor = runtime.actors[track.actorId];
      if (!actor) continue;

      actor.root.visible = true;
      const traj = sampledPositions[track.actorId];

      // Match active phase(s) in order (later matching phases override earlier defaults)
      let lookAtSpec: StagingLookAtSpec | undefined;
      let torsoEulerOffsetRad: [number, number, number] | undefined;
      let speechEnergy: number | undefined;
      let leftHandSpec: StagingHandTargetSpec | undefined;
      let rightHandSpec: StagingHandTargetSpec | undefined;
      let propTransforms: StagingPropTransformSpec[] = [];
      let kimodoInteraction: StagingKimodoInteractionSpec | undefined;

      for (const ph of track.phases ?? []) {
        const sT = ph.startTime ?? -Infinity;
        const eT = ph.endTime ?? Infinity;
        if (tLocal >= sT && tLocal < eT) {
          if (ph.lookAt !== undefined) lookAtSpec = ph.lookAt;
          if (ph.torsoEulerOffsetRad !== undefined) torsoEulerOffsetRad = ph.torsoEulerOffsetRad;
          if (ph.speechEnergy !== undefined) speechEnergy = ph.speechEnergy;
          if (ph.leftHand !== undefined) leftHandSpec = ph.leftHand;
          if (ph.rightHand !== undefined) rightHandSpec = ph.rightHand;
          if (ph.propTransforms) propTransforms = ph.propTransforms;
          if (ph.kimodoInteraction !== undefined) kimodoInteraction = ph.kimodoInteraction;
        }
      }

      // Resolve lookAtWorld
      let lookAtWorld: THREE.Vector3 | undefined;
      if (lookAtSpec) {
        if (lookAtSpec.actorId && sampledPositions[lookAtSpec.actorId]) {
          const otherPos = sampledPositions[lookAtSpec.actorId].position;
          const off = lookAtSpec.offset ?? [0, 1.35, 0];
          lookAtWorld = otherPos.clone().add(new THREE.Vector3(...off));
        } else if (lookAtSpec.point) {
          lookAtWorld = new THREE.Vector3(...lookAtSpec.point);
          if (lookAtSpec.pitchOsc && tLocal >= lookAtSpec.pitchOsc.startTime) {
            const dt = tLocal - lookAtSpec.pitchOsc.startTime;
            lookAtWorld.y += Math.sin(dt * lookAtSpec.pitchOsc.freq) * lookAtSpec.pitchOsc.amp;
          }
        }
      }

      // Resolve left/right hand targets
      const leftEval = evalHandTarget(leftHandSpec, traj.position, tLocal);
      const rightEval = evalHandTarget(rightHandSpec, traj.position, tLocal);

      // Apply prop transforms attached to this phase
      for (const pt of propTransforms) {
        const pObj = runtime.props[pt.propId];
        if (!pObj) continue;
        if (pt.visible !== undefined) pObj.visible = pt.visible;
        if (pt.actorOffset) {
          pObj.position.copy(traj.position).add(new THREE.Vector3(...pt.actorOffset));
        } else if (pt.position) {
          pObj.position.fromArray(pt.position);
        }
        if (pt.rotation) {
          pObj.rotation.set(pt.rotation[0], pt.rotation[1], pt.rotation[2]);
        }
      }

      // Evaluate fluid character pose
      const poseRes = evaluateFluidShortCharacterPose({
        sessionOrAvatar: actor.session,
        position: traj.position,
        headingRad: traj.headingRad,
        speedMps: traj.speedMps,
        posture: track.posture ?? "standing",
        seatSurfaceYM: track.seatSurfaceYM,
        timeSeconds: tGlobal,
        lookAtWorld,
        torsoEulerOffsetRad,
        leftHandTargetWorld: leftEval.target,
        leftHandWeight: leftEval.weight,
        rightHandTargetWorld: rightEval.target,
        rightHandWeight: rightEval.weight,
        speechEnergy,
      });

      let actorNatural = poseRes.naturalness.isNatural;

      // Optional full Kimodo object interaction solver on top
      if (kimodoInteraction && runtime.props[kimodoInteraction.propId]) {
        const propMesh = runtime.props[kimodoInteraction.propId];
        propMesh.visible = true;
        const localFrame = Math.round(tLocal * fps);
        if (kimodoInteraction.surfaceAnchor) {
          const surfRes = placeAndSolveOnStudioSurface({
            sessionOrAvatar: actor.session,
            surfaceAnchor: kimodoInteraction.surfaceAnchor,
            objectMesh: propMesh,
            profile: kimodoInteraction.profile,
            action: kimodoInteraction.action,
            frame: localFrame + (kimodoInteraction.startFrameOffset ?? 0),
            hand: kimodoInteraction.hand,
          });
          actorNatural = surfRes.interaction.anatomicalNaturalness.isNatural;
        } else {
          const timing = kimodoInteraction.startFrameOffset
            ? offsetTimingWindow(STANDARD_TIMING_WINDOW, kimodoInteraction.startFrameOffset)
            : STANDARD_TIMING_WINDOW;
          const ikRes = actor.session.solve({
            object: {
              profile: kimodoInteraction.profile,
              mesh: propMesh,
              restPosition: propMesh.position.clone(),
              restQuaternion: propMesh.quaternion.clone(),
            },
            action: kimodoInteraction.action,
            frame: localFrame,
            timing,
            hand: kimodoInteraction.hand,
          });
          actorNatural = ikRes.anatomicalNaturalness.isNatural;
        }
      }

      allNatural = allNatural && actorNatural;
    }
  }

  // 7. Build subjectIndex and anchors for all visible characters and `isSubject` props
  runtime.root.updateMatrixWorld(true);
  const subjectIndex: Record<string, QaSubject> = {};

  for (const [actorId, actor] of Object.entries(runtime.actors)) {
    if (!visibleInHierarchy(actor.root)) continue;
    const hum = actor.session.host.humanoid;
    const bonePos = (name: string): THREE.Vector3 | undefined =>
      hum.getNormalizedBoneNode(name as never)?.getWorldPosition(new THREE.Vector3());
    const q = actor.root.getWorldQuaternion(new THREE.Quaternion());
    const rootPos = actor.root.getWorldPosition(new THREE.Vector3());
    subjectIndex[actorId] = {
      id: actorId,
      kind: "character",
      root: actor.root,
      points: {
        head: bonePos("head"),
        torso: bonePos("chest") ?? bonePos("spine"),
        feet: new THREE.Vector3(rootPos.x, rootPos.y + 0.03, rootPos.z),
      },
      forward: new THREE.Vector3(0, 0, 1).applyQuaternion(q),
    };
  }

  for (const [propId, spec] of Object.entries(runtime.propSpecs)) {
    if (!spec.isSubject) continue;
    const obj = runtime.props[propId];
    if (!obj || !visibleInHierarchy(obj)) continue;
    const box = new THREE.Box3().setFromObject(obj);
    const center = box.getCenter(new THREE.Vector3());
    subjectIndex[propId] = {
      id: propId,
      kind: "prop",
      root: obj,
      bounds: box,
      points: { center },
    };
  }

  const anchors: Record<string, ShortSubjectAnchor> = {};
  for (const [sid, sj] of Object.entries(subjectIndex)) {
    const pos = sj.points.torso ?? sj.points.center;
    if (!pos) continue;
    const size = sj.bounds ? Math.max(...sj.bounds.getSize(new THREE.Vector3()).toArray()) : undefined;
    anchors[sid] = {
      pos: pos.toArray() as [number, number, number],
      head: sj.points.head ? (sj.points.head.toArray() as [number, number, number]) : undefined,
      forward: sj.forward ? (sj.forward.toArray() as [number, number, number]) : null,
      size,
    };
  }

  // 8. Re-evaluate camera with subject anchors so `frame` cuts track their subject
  const camFinal = evaluateShortCameraCut(cuts, f, fps, anchors);
  if (camera && applyCam) {
    camera.position.fromArray(camFinal.position);
    camera.up.set(Math.sin(camFinal.rollRad), Math.cos(camFinal.rollRad), 0);
    camera.lookAt(...camFinal.target);
    camera.fov = camFinal.fovDeg;
    camera.updateProjectionMatrix();
    if (options.orbitTarget) {
      options.orbitTarget.fromArray(camFinal.target);
    }
  } else if (camera) {
    camera.up.set(0, 1, 0);
  }

  // 9. Optional geometric QA analysis
  let qa: ShotQaReport | null = null;
  if (options.qaCutSubjects && camera) {
    const subjects: QaSubject[] = [];
    const extraIssues: ShotQaReport["issues"] = [];
    for (const sid of options.qaCutSubjects[camFinal.activeCut.id] ?? []) {
      if (subjectIndex[sid]) {
        subjects.push(subjectIndex[sid]);
      } else {
        extraIssues.push({
          code: "SUBJECT_ABSENT_FROM_SCENE",
          severity: "error",
          subject: sid,
          message: `${sid} is declared in this cut but is not present/visible in the scene`,
        });
      }
    }
    const occluderRoots = [
      ...Object.values(runtime.sets),
      runtime.decor?.root,
      ...Object.values(runtime.actors).map((a) => a.root),
    ].filter((o): o is THREE.Object3D => Boolean(o && visibleInHierarchy(o)));

    qa = analyzeShot(camera, subjects, {
      occluderRoots,
      minCharacterHeightFrac: 0.1,
      worldBounds: stageBounds ? { min: stageBounds.min, max: stageBounds.max } : undefined,
    });
    qa.issues.push(...extraIssues);
    if (extraIssues.some((i) => i.severity === "error")) {
      qa.ok = false;
    }
  }

  return {
    allNatural,
    cutId: camFinal.activeCut.id,
    cutIndex: camFinal.cutIndex,
    activeCut: camFinal.activeCut,
    camFinal,
    subjectIndex,
    anchors,
    stageBounds,
    qa,
  };
}
