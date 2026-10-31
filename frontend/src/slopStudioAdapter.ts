/**
 * Adapter, Set Anchor Extractor, Surface Auto-Placer & Case 32 Full 3-Scene Solver for `slop-newyork`.
 *
 * Bridges the `kimodo-vrm-studio` interaction solver (`InteractionSession`) with `slop-newyork`:
 * 1. Works identically on Polyfork 31-bone Mixamo rigs (`front-desk-clerk-99f0c2.glb` Sarah, `student-in-a-hoodie-7c8223.glb` Léo,
 *    `teen-player-37865e.glb` Emma, `skate-shop-owner-137ca9.glb`) AND VRM 0.0 / 1.0 avatars (`Seed-san.vrm`, `Twist.vrm`).
 * 2. Provides native profiles and procedural builders matching `slop-newyork`'s props (`smartphone`, `controller`,
 *    `keyboard`, `mouse`, `headset`, `monitor`) in `studio/runtime/interactions.mjs`.
 * 3. Extracts structured 3D attachment points (`surface`, `sit`, `sleep`, `doorway`, `sidewalk`) from any populated
 *    `slop-newyork` set and automatically places characters + everyday objects on any table, desk, counter, or chair
 *    via `placeAndSolveOnStudioSurface(...)`.
 * 4. Solves all 3 scenes of Project 32 (`Case 32`):
 *    - Scene 1 (`solveCase32PhoneFrame`): Sarah standing in `Salon familial lavande` with `smartphone` (`call_ear` / `text_view`).
 *    - Scene 2 (`solveCase32LeoDeskFrame`): Léo seated at `office-desk-021eb3` in `Chambre et bureau de jeu` with `keyboard`, `mouse`, and articulated `headset` microphone boom.
 *    - Scene 3 (`solveCase32EmmaGamingFrame`): Emma seated cross-legged on `wool-rug-ab2bd1` in `Suite aux boiseries claires` playing two-handed on `controller` with `headset`.
 */

import { VRMHumanBoneName } from "@pixiv/three-vrm";
import * as THREE from "three";
import { enforceAnatomicalPostureNaturalness } from "./anatomicalPostureGuard";
import {
  applyAnatomicalFingerCurl,
  solveArmIkWithPalmOrientation,
  worldToLocalQuaternion,
} from "./handGripSystem";
import {
  BUILTIN_OBJECT_PROFILES,
  getInteractableObjectProfile,
  GRIP_FAMILY_TEMPLATES,
  importObjectProfileFromJson,
  type InteractableObjectProfile,
  type InteractionActionId,
  upsertInteractableObjectProfile,
} from "./interactableObjectProfile";
import {
  type AvatarInput,
  type HandSide,
  type InteractionResult,
  InteractionSession,
  solveHandover,
  STANDARD_TIMING_WINDOW,
} from "./interactionApi";
import type { FsmTimingWindow } from "./interactionStateMachine";
import { getAvatarFrameWorld } from "./specializedSolvers";

// ============================================================================
// 1. SLOP-NEWYORK PROCEDURAL PROFILES & PROP BUILDERS
// ============================================================================

/**
 * Exact profile for `slop-newyork`'s `makeProp("smartphone")` (`studio/runtime/interactions.mjs` lines 157-162),
 * where the chassis is `[0.074, 0.150, 0.012]` (width X = 74mm, height Y = 150mm, thickness Z = 12mm),
 * screen & earpiece are on the `+Z` face (`z = +0.008..+0.011`), top earpiece is at `+Y` (`y = +0.061`),
 * and rear camera lens is on `-Z` (`[0.023, 0.056, -0.009]`).
 */
export const SLOP_SMARTPHONE_PROFILE: InteractableObjectProfile = {
  schemaVersion: "2.0.0",
  objectId: "slop_smartphone",
  label: "Smartphone Studio 32 (74×150×12 mm, écran +Z, écouteur +Y)",
  geometricFamily: "box_slab",
  dimensionsM: [0.074, 0.150, 0.012],
  massKg: 0.185,
  isThinMesh: false,
  defaultRestWorldPos: [-3.25, 0.42, 2.95],
  defaultRestWorldEulerRad: [-Math.PI / 2, 0, 0],
  supportedActions: ["call_ear", "text_view", "film_camera"],
  defaultAction: "call_ear",
  graspAnchors: [
    {
      id: "slop_phone_call_right_wrap",
      label: "Prise appel oreille droite (Dos -Z, Écouteur +Y)",
      action: "call_ear",
      handSide: "right",
      role: "primary",
      gripFamily: "power_wrap",
      localPosition: [0.0, -0.008, -0.004],
      localDistalAxis: [0.0, 1.0, 0.0],
      localPalmNormal: [0.0, 0.0, 1.0],
      approachDirectionLocal: [0.0, 0.0, 1.0],
      preContactOffsetM: 0.045,
      apertureSpanM: 0.074,
      baseFingerCurl: GRIP_FAMILY_TEMPLATES.power_wrap,
      qualityScore: 0.96,
    },
    {
      id: "slop_phone_text_right_lateral",
      label: "Prise lecture écran / choc (Lateral Side, Écran +Z vers visage)",
      action: "text_view",
      handSide: "right",
      role: "primary",
      gripFamily: "lateral_side",
      localPosition: [0.006, -0.018, -0.004],
      localDistalAxis: [-0.25, 0.968, 0.0],
      localPalmNormal: [-0.18, 0.0, 0.983],
      approachDirectionLocal: [0.2, 0.0, 0.98],
      preContactOffsetM: 0.045,
      apertureSpanM: 0.074,
      thumbTargetLocal: [0.012, -0.015, 0.007],
      baseFingerCurl: GRIP_FAMILY_TEMPLATES.lateral_side,
      qualityScore: 0.93,
    },
    {
      id: "slop_phone_camera_right_pinch",
      label: "Prise caméra horizontale",
      action: "film_camera",
      handSide: "right",
      role: "primary",
      gripFamily: "pinch",
      localPosition: [0.022, -0.035, -0.004],
      localDistalAxis: [-1.0, 0.0, 0.0],
      localPalmNormal: [0.0, 0.0, 1.0],
      approachDirectionLocal: [0.707, 0.0, 0.707],
      preContactOffsetM: 0.045,
      apertureSpanM: 0.048,
      baseFingerCurl: GRIP_FAMILY_TEMPLATES.pinch,
      qualityScore: 0.89,
    },
  ],
  usageAnchors: [
    {
      action: "call_ear",
      label: "Oreille droite (Appel téléphonique — Case 32 Scene 1)",
      referenceFrame: "head",
      offsetM: [-0.155, 0.012, 0.025],
      objectFunctionalAxisLocal: [0, 0, 1],
      targetFunctionalDirRef: [1, 0, 0],
      objectUpAxisLocal: [0, 1, 0],
      targetUpDirRef: [0, 0.88, 0.47],
    },
    {
      action: "text_view",
      label: "Lecture écran devant le buste (Réaction choc frame 106)",
      referenceFrame: "chest",
      offsetM: [-0.08, 0.14, 0.32],
      objectFunctionalAxisLocal: [0, 0, 1],
      targetFunctionalDirRef: [0, 0.42, -0.91],
      objectUpAxisLocal: [0, 1, 0],
      targetUpDirRef: [0, 0.91, 0.42],
    },
    {
      action: "film_camera",
      label: "Visée photo/vidéo",
      referenceFrame: "head",
      offsetM: [-0.04, -0.04, 0.36],
      objectFunctionalAxisLocal: [0, 0, 1],
      targetFunctionalDirRef: [0, 0, -1],
      objectUpAxisLocal: [1, 0, 0],
      targetUpDirRef: [0, 1, 0],
    },
  ],
  contactRegions: [
    {
      id: "slop_phone_chassis",
      label: "Tranches latérales et dos (-Z)",
      minLocal: [-0.038, -0.076, -0.008],
      maxLocal: [0.038, 0.076, 0.004],
      kind: "allowed",
    },
    {
      id: "slop_phone_camera_lens",
      label: "Optique caméra arrière ([0.023, 0.056, -0.009])",
      minLocal: [0.014, 0.046, -0.015],
      maxLocal: [0.032, 0.066, -0.004],
      kind: "forbidden",
      reason: "Ne pas couvrir l'objectif caméra arrière",
    },
  ],
};

/**
 * Exact profile for `slop-newyork`'s `makeProp("controller")` (`studio/runtime/interactions.mjs` lines 163-170):
 * central body `[0.18, 0.052, 0.095]`, left/right horns at `[±0.065, -0.026, 0.025]`, thumbsticks at `[±0.038, 0.033, 0.015]`.
 */
export const SLOP_CONTROLLER_PROFILE: InteractableObjectProfile = {
  ...structuredClone(BUILTIN_OBJECT_PROFILES.gamepad),
  objectId: "slop_controller",
  label: "Manette Studio 32 (180×52×95 mm — Case 32 Scene 3 Emma)",
  dimensionsM: [0.180, 0.052, 0.095],
  graspAnchors: [
    {
      ...structuredClone(BUILTIN_OBJECT_PROFILES.gamepad.graspAnchors[0]),
      id: "slop_controller_left_horn",
      localPosition: [-0.082, 0.010, 0.016],
      thumbTargetLocal: [-0.038, 0.033, 0.015],
    },
    {
      ...structuredClone(BUILTIN_OBJECT_PROFILES.gamepad.graspAnchors[1]),
      id: "slop_controller_right_horn",
      localPosition: [0.082, 0.010, 0.016],
      thumbTargetLocal: [0.038, 0.033, 0.015],
    },
  ],
};

/**
 * Exact profile for `slop-newyork`'s `makeProp("keyboard")` (`studio/runtime/interactions.mjs` lines 199-208):
 * `[0.38, 0.018, 0.14]`, keys on `+Y` (`y = 0.012`).
 */
export const SLOP_KEYBOARD_PROFILE: InteractableObjectProfile = {
  ...structuredClone(BUILTIN_OBJECT_PROFILES.laptop_keyboard),
  objectId: "slop_keyboard",
  label: "Clavier Studio 32 (380×18×140 mm — Case 32 Scene 2 Léo)",
  dimensionsM: [0.380, 0.018, 0.140],
};

/**
 * Exact profile for `slop-newyork`'s `makeProp("mouse")` (`studio/runtime/interactions.mjs` lines 195-198):
 * hemisphere/ball `r = 0.035` + scroll wheel at `[0, 0.035, 0.01]`.
 */
export const SLOP_MOUSE_PROFILE: InteractableObjectProfile = {
  schemaVersion: "2.0.0",
  objectId: "slop_mouse",
  label: "Souris PC Studio 32 (70×38×70 mm — Case 32 Scene 2 Léo)",
  geometricFamily: "box_slab",
  dimensionsM: [0.068, 0.038, 0.095],
  massKg: 0.095,
  isThinMesh: false,
  defaultRestWorldPos: [3.85, 0.785, 2.72],
  defaultRestWorldEulerRad: [0, Math.PI, 0],
  supportedActions: ["carry_body"],
  defaultAction: "carry_body",
  graspAnchors: [
    {
      id: "slop_mouse_right_palm",
      label: "Main droite posée sur la souris",
      action: "carry_body",
      handSide: "right",
      role: "primary",
      gripFamily: "keystroke",
      localPosition: [0.0, 0.018, -0.008],
      localDistalAxis: [0.0, 0.0, 1.0],
      localPalmNormal: [0.0, -1.0, 0.0],
      approachDirectionLocal: [0.0, -1.0, 0.0],
      preContactOffsetM: 0.035,
      apertureSpanM: 0.068,
      baseFingerCurl: GRIP_FAMILY_TEMPLATES.keystroke,
      qualityScore: 0.95,
    },
  ],
  usageAnchors: [
    {
      action: "carry_body",
      label: "Glisse sur le tapis de bureau",
      referenceFrame: "chest",
      offsetM: [-0.20, -0.18, 0.38],
      objectFunctionalAxisLocal: [0, 1, 0],
      targetFunctionalDirRef: [0, 1, 0],
      objectUpAxisLocal: [0, 0, 1],
      targetUpDirRef: [0, 0, 1],
    },
  ],
  contactRegions: [],
};

upsertInteractableObjectProfile(SLOP_SMARTPHONE_PROFILE, false);
upsertInteractableObjectProfile(SLOP_CONTROLLER_PROFILE, false);
upsertInteractableObjectProfile(SLOP_KEYBOARD_PROFILE, false);
upsertInteractableObjectProfile(SLOP_MOUSE_PROFILE, false);

// Pre-register the 3 everyday studio object profiles (`water_bottle`, `book`, `tv_remote`) with Level-2 synthesized anchors
importObjectProfileFromJson(
  JSON.stringify({
    schemaVersion: "2.0.0",
    objectId: "water_bottle",
    label: "Bouteille d'eau (Ø66×220 mm)",
    geometricFamily: "cylinder_mug",
    dimensionsM: [0.066, 0.22, 0.066],
    massKg: 0.55,
    isThinMesh: false,
    defaultRestWorldPos: [0.2, 0.78, -0.9],
    defaultRestWorldEulerRad: [0, 0, 0],
    supportedActions: ["drink_vessel", "carry_body"],
    defaultAction: "drink_vessel",
    graspAnchors: [],
    usageAnchors: [
      {
        action: "drink_vessel",
        label: "Boire à la bouteille",
        referenceFrame: "head",
        offsetM: [-0.04, -0.08, 0.22],
        objectFunctionalAxisLocal: [0, 1, 0],
        targetFunctionalDirRef: [0, 0.6, -0.8],
        objectUpAxisLocal: [0, 0, 1],
        targetUpDirRef: [0, 0.8, 0.6],
      },
    ],
    contactRegions: [],
  }),
  false,
);
importObjectProfileFromJson(
  JSON.stringify({
    schemaVersion: "2.0.0",
    objectId: "book",
    label: "Livre (150×25×210 mm)",
    geometricFamily: "box_slab",
    dimensionsM: [0.15, 0.025, 0.21],
    massKg: 0.45,
    isThinMesh: false,
    defaultRestWorldPos: [0.2, 0.78, -0.9],
    defaultRestWorldEulerRad: [0, 0, 0],
    supportedActions: ["read_held"],
    defaultAction: "read_held",
    graspAnchors: [],
    usageAnchors: [
      {
        action: "read_held",
        label: "Lire un livre tenu devant le buste",
        referenceFrame: "chest",
        offsetM: [0.0, 0.06, 0.32],
        objectFunctionalAxisLocal: [0, 1, 0],
        targetFunctionalDirRef: [0, 0.55, -0.83],
        objectUpAxisLocal: [0, 0, -1],
        targetUpDirRef: [0, 0.83, 0.55],
      },
    ],
    contactRegions: [],
  }),
  false,
);
importObjectProfileFromJson(
  JSON.stringify({
    schemaVersion: "2.0.0",
    objectId: "tv_remote",
    label: "Télécommande (45×20×170 mm)",
    geometricFamily: "box_slab",
    dimensionsM: [0.045, 0.02, 0.17],
    massKg: 0.1,
    isThinMesh: false,
    defaultRestWorldPos: [0.2, 0.78, -0.9],
    defaultRestWorldEulerRad: [0, 0, 0],
    supportedActions: ["point_remote"],
    defaultAction: "point_remote",
    graspAnchors: [],
    usageAnchors: [
      {
        action: "point_remote",
        label: "Viser avec la télécommande",
        referenceFrame: "chest",
        offsetM: [-0.05, 0.1, 0.34],
        objectFunctionalAxisLocal: [0, 0, -1],
        targetFunctionalDirRef: [0, 0.1, 1],
        objectUpAxisLocal: [0, 1, 0],
        targetUpDirRef: [0, 1, 0],
      },
    ],
    contactRegions: [],
  }),
  false,
);

function addBoxMesh(
  parent: THREE.Object3D,
  size: [number, number, number],
  pos: [number, number, number],
  color: number,
  emissive = 0,
): THREE.Mesh {
  const m = new THREE.Mesh(
    new THREE.BoxGeometry(...size),
    new THREE.MeshStandardMaterial({
      color,
      roughness: 0.65,
      emissive,
      emissiveIntensity: emissive ? 0.7 : 0,
    }),
  );
  m.position.fromArray(pos);
  parent.add(m);
  return m;
}

function addBallMesh(
  parent: THREE.Object3D,
  radius: number,
  pos: [number, number, number],
  color: number,
): THREE.Mesh {
  const m = new THREE.Mesh(
    new THREE.SphereGeometry(radius, 12, 8),
    new THREE.MeshStandardMaterial({ color, roughness: 0.65 }),
  );
  m.position.fromArray(pos);
  parent.add(m);
  return m;
}

/** Build the procedural `smartphone` prop exactly as `makeProp("smartphone")` in `slop-newyork/studio/runtime/interactions.mjs`. */
export function createSlopSmartphoneProp(): THREE.Group {
  const g = new THREE.Group();
  g.name = "smartphone";
  addBoxMesh(g, [0.074, 0.15, 0.012], [0, 0, 0], 0xbac4ce);
  addBoxMesh(g, [0.065, 0.132, 0.003], [0, 0, 0.008], 0x111c27);
  addBoxMesh(g, [0.025, 0.004, 0.003], [0, 0.061, 0.011], 0x516477);
  addBallMesh(g, 0.006, [0.023, 0.056, -0.009], 0x20252a);
  return g;
}

/** Build the procedural `controller` prop exactly as `makeProp("controller")` in `slop-newyork/studio/runtime/interactions.mjs`. */
export function createSlopControllerProp(): THREE.Group {
  const g = new THREE.Group();
  g.name = "controller";
  addBoxMesh(g, [0.18, 0.052, 0.095], [0, 0, 0], 0xe9e8e4);
  for (const s of [-1, 1]) {
    addBoxMesh(g, [0.052, 0.08, 0.055], [s * 0.065, -0.026, 0.025], 0xe9e8e4);
    addBallMesh(g, 0.014, [s * 0.038, 0.033, 0.015], 0x20252b);
  }
  for (const x of [-0.072, 0.072]) addBallMesh(g, 0.009, [x, 0.03, -0.019], 0x566880);
  return g;
}

/** Build the procedural `headset` prop with articulated `boom` child group exactly as `makeProp("headset")` in `slop-newyork`. */
export function createSlopHeadsetProp(): THREE.Group {
  const g = new THREE.Group();
  g.name = "headset";
  const arc = new THREE.Mesh(
    new THREE.TorusGeometry(0.105, 0.012, 8, 24, Math.PI),
    new THREE.MeshStandardMaterial({ color: 0x20232b, roughness: 0.65 }),
  );
  arc.position.y = 0.09;
  g.add(arc);
  for (const s of [-1, 1]) {
    addBoxMesh(g, [0.035, 0.072, 0.06], [s * 0.106, 0.05, 0], 0x15191f);
  }
  const boom = new THREE.Group();
  boom.name = "boom";
  boom.position.set(-0.106, 0.03, 0);
  g.add(boom);
  addBoxMesh(boom, [0.009, 0.13, 0.009], [0, -0.06, 0.055], 0x272b32);
  addBoxMesh(boom, [0.075, 0.009, 0.009], [0.037, -0.12, 0.15], 0x272b32);
  const micTip = addBallMesh(boom, 0.018, [0.076, -0.12, 0.15], 0x15181d);
  micTip.name = "mic_tip";
  return g;
}

/** Build the procedural `keyboard` prop exactly as `makeProp("keyboard")` in `slop-newyork`. */
export function createSlopKeyboardProp(): THREE.Group {
  const g = new THREE.Group();
  g.name = "keyboard";
  addBoxMesh(g, [0.38, 0.018, 0.14], [0, 0, 0], 0x222b34);
  for (let x = 0; x < 12; x++) {
    for (let z = 0; z < 4; z++) {
      addBoxMesh(g, [0.022, 0.006, 0.022], [(x - 5.5) * 0.028, 0.012, (z - 1.5) * 0.03], 0x60849a);
    }
  }
  return g;
}

/** Build the procedural `mouse` prop exactly as `makeProp("mouse")` in `slop-newyork`. */
export function createSlopMouseProp(): THREE.Group {
  const g = new THREE.Group();
  g.name = "mouse";
  addBallMesh(g, 0.035, [0, 0, 0], 0x272d35);
  addBoxMesh(g, [0.005, 0.004, 0.015], [0, 0.035, 0.01], 0x36aab8);
  return g;
}

/** Build the procedural `monitor` prop exactly as `makeProp("monitor")` in `slop-newyork`. */
export function createSlopMonitorProp(): THREE.Group {
  const g = new THREE.Group();
  g.name = "monitor";
  addBoxMesh(g, [0.63, 0.37, 0.035], [0, 0.23, 0], 0x171e29);
  addBoxMesh(g, [0.58, 0.32, 0.005], [0, 0.23, 0.021], 0x16405a, 0x16405a);
  addBoxMesh(g, [0.035, 0.12, 0.03], [0, 0.02, 0], 0x252d36);
  addBoxMesh(g, [0.22, 0.02, 0.15], [0, -0.045, 0], 0x252d36);
  return g;
}

// ============================================================================
// 2. LOWER-BODY, POSTURE & GAIT SOLVER FOR POLYFORK & VRM ("standing" | "seated" | "crossleg" | "sleep")
// ============================================================================

export type StudioPostureKind = "standing" | "seated" | "crossleg" | "sleep";

function solveTwoBoneNormalizedLeg(
  session: InteractionSession,
  side: "left" | "right",
  footTargetWorld: THREE.Vector3,
  kneePoleWorld: THREE.Vector3,
  avatarForwardWorld: THREE.Vector3,
): number {
  const pfx = side === "left" ? "left" : "right";
  const uLeg = session.host.humanoid.getNormalizedBoneNode(`${pfx}UpperLeg` as VRMHumanBoneName);
  const lLeg = session.host.humanoid.getNormalizedBoneNode(`${pfx}LowerLeg` as VRMHumanBoneName);
  const foot = session.host.humanoid.getNormalizedBoneNode(`${pfx}Foot` as VRMHumanBoneName);
  if (!uLeg || !lLeg || !foot) return 0;

  session.host.scene.updateMatrixWorld(true);
  const pHip = uLeg.getWorldPosition(new THREE.Vector3());
  const pKnee = lLeg.getWorldPosition(new THREE.Vector3());
  const pAnkle = foot.getWorldPosition(new THREE.Vector3());

  const l1 = pHip.distanceTo(pKnee);
  const l2 = pKnee.distanceTo(pAnkle);
  const hipToGoal = footTargetWorld.clone().sub(pHip);
  const rawDist = hipToGoal.length();
  const dist = THREE.MathUtils.clamp(rawDist, Math.abs(l1 - l2) + 1e-4, (l1 + l2) * 0.996);
  const dir = hipToGoal.lengthSq() > 1e-8 ? hipToGoal.clone().normalize() : new THREE.Vector3(0, -1, 0);

  const vPole = kneePoleWorld.clone().sub(pHip);
  const bend = vPole.addScaledVector(dir, -vPole.dot(dir));
  if (bend.lengthSq() < 1e-8) bend.copy(avatarForwardWorld);
  bend.normalize();

  const along = (l1 * l1 + dist * dist - l2 * l2) / (2 * dist);
  const height = Math.sqrt(Math.max(0, l1 * l1 - along * along));
  const desiredKneeWorld = pHip.clone().addScaledVector(dir, along).addScaledVector(bend, height);
  const desiredAnkleWorld = pHip.clone().addScaledVector(dir, dist);

  // Aim UpperLeg -> desiredKneeWorld
  const curUpperDir = pKnee.clone().sub(pHip).normalize();
  const desUpperDir = desiredKneeWorld.clone().sub(pHip).normalize();
  const qUpperWorld = uLeg.getWorldQuaternion(new THREE.Quaternion());
  const qUpperNew = new THREE.Quaternion().setFromUnitVectors(curUpperDir, desUpperDir).multiply(qUpperWorld).normalize();
  worldToLocalQuaternion(uLeg, qUpperNew, uLeg.quaternion);
  uLeg.updateMatrixWorld(true);

  // Aim LowerLeg -> desiredAnkleWorld
  const pKneeNow = lLeg.getWorldPosition(new THREE.Vector3());
  const pAnkleNow = foot.getWorldPosition(new THREE.Vector3());
  const curLowerDir = pAnkleNow.clone().sub(pKneeNow).normalize();
  const desLowerDir = desiredAnkleWorld.clone().sub(pKneeNow).normalize();
  const qLowerWorld = lLeg.getWorldQuaternion(new THREE.Quaternion());
  const qLowerNew = new THREE.Quaternion().setFromUnitVectors(curLowerDir, desLowerDir).multiply(qLowerWorld).normalize();
  worldToLocalQuaternion(lLeg, qLowerNew, lLeg.quaternion);
  lLeg.updateMatrixWorld(true);

  // Keep foot level with avatar heading
  const avatarRight = new THREE.Vector3().crossVectors(avatarForwardWorld, new THREE.Vector3(0, 1, 0)).normalize();
  const mFoot = new THREE.Matrix4().makeBasis(avatarRight.negate(), new THREE.Vector3(0, 1, 0), avatarForwardWorld);
  const qFootWorld = new THREE.Quaternion().setFromRotationMatrix(mFoot);
  worldToLocalQuaternion(foot, qFootWorld, foot.quaternion);
  foot.updateMatrixWorld(true);

  return foot.getWorldPosition(new THREE.Vector3()).distanceTo(footTargetWorld);
}

/**
 * Apply `"standing"`, `"seated"` (chair/desk), `"crossleg"` (floor/rug), or `"sleep"` (bed/mattress) posture
 * to EITHER a Polyfork rig OR a VRM avatar.
 */
export function applyStudioPosture(
  session: InteractionSession,
  posture: StudioPostureKind,
  options: {
    seatSurfaceYM?: number;
    mattressSurfaceYM?: number;
    headEulerRad?: [number, number, number];
    torsoEulerRad?: [number, number, number];
  } = {},
): void {
  const hips = session.host.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Hips);
  const spine = session.host.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Spine);
  const head = session.host.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Head);
  if (!hips) return;

  session.host.scene.updateMatrixWorld(true);
  const rootWorldPos = session.host.scene.getWorldPosition(new THREE.Vector3());
  const groundY = rootWorldPos.y;
  const frame = getAvatarFrameWorld(session.vrm);
  const hipsWorldNow = hips.getWorldPosition(new THREE.Vector3());

  if (posture === "sleep") {
    const mattressY = options.mattressSurfaceYM ?? options.seatSurfaceYM ?? groundY + 0.56;
    const desiredHipsWorld = rootWorldPos
      .clone()
      .addScaledVector(frame.forward, -0.04);
    desiredHipsWorld.y = mattressY + 0.11;
    if (hips.parent) {
      hips.parent.updateMatrixWorld(true);
      hips.position.copy(hips.parent.worldToLocal(desiredHipsWorld.clone()));
    } else {
      hips.position.y += desiredHipsWorld.y - hipsWorldNow.y;
    }

    // Rotate the pelvis from vertical (`+Y`) to supine along `-frame.forward` (head toward headboard, face toward `+Y` ceiling)
    const qHipsWorld = hips.getWorldQuaternion(new THREE.Quaternion());
    const desiredTorsoAxis = frame.forward
      .clone()
      .negate()
      .addScaledVector(new THREE.Vector3(0, 1, 0), 0.10)
      .normalize();
    const qSupine = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), desiredTorsoAxis);
    const qHipsTarget = qSupine.multiply(qHipsWorld).normalize();
    worldToLocalQuaternion(hips, qHipsTarget, hips.quaternion);
    session.host.scene.updateMatrixWorld(true);

    // Slightly prop the head on the pillow (`+0.20 rad` forward pitch toward the chest)
    if (head) {
      const qHeadWorld = head.getWorldQuaternion(new THREE.Quaternion());
      const qPillowTilt = new THREE.Quaternion().setFromAxisAngle(frame.right, -0.18);
      worldToLocalQuaternion(head, qPillowTilt.multiply(qHeadWorld).normalize(), head.quaternion);
      head.updateMatrixWorld(true);
    }

    // Rest both arms naturally alongside the torso on the mattress
    for (const [pfx, sign] of [
      ["left", -1],
      ["right", 1],
    ] as const) {
      const uArm = session.host.humanoid.getNormalizedBoneNode(`${pfx}UpperArm` as VRMHumanBoneName);
      const lArm = session.host.humanoid.getNormalizedBoneNode(`${pfx}LowerArm` as VRMHumanBoneName);
      const hand = session.host.humanoid.getNormalizedBoneNode(`${pfx}Hand` as VRMHumanBoneName);
      if (!uArm || !lArm || !hand) continue;
      const pSh = uArm.getWorldPosition(new THREE.Vector3());
      const pEl = lArm.getWorldPosition(new THREE.Vector3());
      const curUpperDir = pEl.clone().sub(pSh).normalize();
      const desUpperDir = frame.forward
        .clone()
        .multiplyScalar(0.94)
        .addScaledVector(frame.right, sign * 0.24)
        .addScaledVector(new THREE.Vector3(0, 1, 0), -0.14)
        .normalize();
      const qUWorld = uArm.getWorldQuaternion(new THREE.Quaternion());
      const qUNew = new THREE.Quaternion().setFromUnitVectors(curUpperDir, desUpperDir).multiply(qUWorld).normalize();
      worldToLocalQuaternion(uArm, qUNew, uArm.quaternion);
      uArm.updateMatrixWorld(true);

      const pElNow = lArm.getWorldPosition(new THREE.Vector3());
      const pWrNow = hand.getWorldPosition(new THREE.Vector3());
      const curLowerDir = pWrNow.clone().sub(pElNow).normalize();
      const desLowerDir = frame.forward
        .clone()
        .multiplyScalar(0.88)
        .addScaledVector(frame.right, -sign * 0.22)
        .addScaledVector(new THREE.Vector3(0, 1, 0), 0.12)
        .normalize();
      const qLWorld = lArm.getWorldQuaternion(new THREE.Quaternion());
      const qLNew = new THREE.Quaternion().setFromUnitVectors(curLowerDir, desLowerDir).multiply(qLWorld).normalize();
      worldToLocalQuaternion(lArm, qLNew, lArm.quaternion);
      lArm.updateMatrixWorld(true);
    }

    session.host.update(0);
    return;
  }

  if (posture === "Seated" as never || posture === "seated") {
    const seatY = options.seatSurfaceYM ?? groundY + 0.46;
    const desiredHipsWorldY = seatY + session.profile.data.bodySurfaceOffsets.gluteInferiorOffsetM;
    const deltaY = desiredHipsWorldY - hipsWorldNow.y;
    hips.position.y += deltaY;
    session.host.scene.updateMatrixWorld(true);

    const soleY = groundY + Math.max(0.06, session.profile.data.bodySurfaceOffsets.soleThicknessM);
    for (const [side, sign] of [
      ["left", -1],
      ["right", 1],
    ] as const) {
      // `frame.right` points to the avatar's anatomical right (+1 for right, -1 for left)
      const footTarget = rootWorldPos
        .clone()
        .addScaledVector(frame.right, sign * 0.15)
        .addScaledVector(frame.forward, 0.33);
      footTarget.y = soleY;
      const kneePole = rootWorldPos
        .clone()
        .addScaledVector(frame.right, sign * 0.16)
        .addScaledVector(frame.forward, 0.46);
      kneePole.y = seatY + 0.12;
      solveTwoBoneNormalizedLeg(session, side, footTarget, kneePole, frame.forward);
    }
  } else if (posture === "crossleg") {
    const desiredHipsWorldY = groundY + 0.17;
    const deltaY = desiredHipsWorldY - hipsWorldNow.y;
    hips.position.y += deltaY;
    session.host.scene.updateMatrixWorld(true);

    const leftFootTarget = rootWorldPos
      .clone()
      .addScaledVector(frame.right, 0.14)
      .addScaledVector(frame.forward, 0.36);
    leftFootTarget.y = groundY + 0.09;
    const leftKneePole = rootWorldPos
      .clone()
      .addScaledVector(frame.right, -0.58)
      .addScaledVector(frame.forward, 0.42);
    leftKneePole.y = groundY + 0.22;

    const rightFootTarget = rootWorldPos
      .clone()
      .addScaledVector(frame.right, -0.14)
      .addScaledVector(frame.forward, 0.44);
    rightFootTarget.y = groundY + 0.09;
    const rightKneePole = rootWorldPos
      .clone()
      .addScaledVector(frame.right, 0.58)
      .addScaledVector(frame.forward, 0.42);
    rightKneePole.y = groundY + 0.22;

    solveTwoBoneNormalizedLeg(session, "left", leftFootTarget, leftKneePole, frame.forward);
    solveTwoBoneNormalizedLeg(session, "right", rightFootTarget, rightKneePole, frame.forward);
  }

  if (options.torsoEulerRad && spine) {
    spine.quaternion.multiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(...options.torsoEulerRad)));
  }
  if (options.headEulerRad && head) {
    head.quaternion.multiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(...options.headEulerRad)));
  }

  // Relax any horizontal T-pose arms (`curUpperDir.y > -0.60`) to a natural idle side posture
  // so non-active arms never stick out horizontally during single-hand or handover interactions!
  session.host.scene.updateMatrixWorld(true);
  for (const [pfx, sign] of [
    ["left", -1],
    ["right", 1],
  ] as const) {
    const uArm = session.host.humanoid.getNormalizedBoneNode(`${pfx}UpperArm` as VRMHumanBoneName);
    const lArm = session.host.humanoid.getNormalizedBoneNode(`${pfx}LowerArm` as VRMHumanBoneName);
    const hand = session.host.humanoid.getNormalizedBoneNode(`${pfx}Hand` as VRMHumanBoneName);
    if (!uArm || !lArm || !hand) continue;
    const pSh = uArm.getWorldPosition(new THREE.Vector3());
    const pEl = lArm.getWorldPosition(new THREE.Vector3());
    const curUpperDir = pEl.clone().sub(pSh).normalize();
    if (curUpperDir.y > -0.60) {
      const desUpperDir = frame.right
        .clone()
        .multiplyScalar(sign * 0.22)
        .addScaledVector(frame.up, -0.96)
        .addScaledVector(frame.forward, 0.08)
        .normalize();
      const qUWorld = uArm.getWorldQuaternion(new THREE.Quaternion());
      const qUNew = new THREE.Quaternion().setFromUnitVectors(curUpperDir, desUpperDir).multiply(qUWorld).normalize();
      worldToLocalQuaternion(uArm, qUNew, uArm.quaternion);
      uArm.updateMatrixWorld(true);

      const pElNow = lArm.getWorldPosition(new THREE.Vector3());
      const pWrNow = hand.getWorldPosition(new THREE.Vector3());
      const curLowerDir = pWrNow.clone().sub(pElNow).normalize();
      const desLowerDir = frame.right
        .clone()
        .multiplyScalar(sign * 0.10)
        .addScaledVector(frame.up, -0.88)
        .addScaledVector(frame.forward, 0.44)
        .normalize();
      const qLWorld = lArm.getWorldQuaternion(new THREE.Quaternion());
      const qLNew = new THREE.Quaternion().setFromUnitVectors(curLowerDir, desLowerDir).multiply(qLWorld).normalize();
      worldToLocalQuaternion(lArm, qLNew, lArm.quaternion);
      lArm.updateMatrixWorld(true);
    }
  }

  session.host.update(0);
}

/**
 * Apply an analytical bipedal walking gait cycle (`phaseRad`) with foot clearance, knee flexion,
 * pelvis bob, contra-lateral arm swing, and biomechanical naturalness clamping.
 */
export function applyStudioWalkingGait(
  sessionOrAvatar: InteractionSession | AvatarInput,
  phaseRad: number,
  options: {
    strideScale?: number;
  } = {},
): InteractionSession {
  const session =
    sessionOrAvatar instanceof InteractionSession
      ? sessionOrAvatar
      : new InteractionSession(sessionOrAvatar);
  const strideScale = THREE.MathUtils.clamp(options.strideScale ?? 1.0, 0, 1.25);

  session.resetPose();
  session.host.scene.updateMatrixWorld(true);

  const hips = session.host.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Hips);
  const spine = session.host.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Spine);
  const rootWorldPos = session.host.scene.getWorldPosition(new THREE.Vector3());
  const groundY = rootWorldPos.y;
  const frame = getAvatarFrameWorld(session.vrm);

  if (hips) {
    const bobY = Math.abs(Math.sin(phaseRad)) * 0.022 * strideScale;
    hips.position.y += bobY;
    session.host.scene.updateMatrixWorld(true);
  }
  if (spine) {
    const yawTwist = Math.sin(phaseRad) * 0.055 * strideScale;
    spine.quaternion.multiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(0.03 * strideScale, yawTwist, 0)));
    spine.updateMatrixWorld(true);
  }

  const soleY = groundY + Math.max(0.06, session.profile.data.bodySurfaceOffsets.soleThicknessM);
  for (const [side, sign, legPhase] of [
    ["left", -1, phaseRad],
    ["right", 1, phaseRad + Math.PI],
  ] as const) {
    const stepForward = Math.sin(legPhase) * 0.25 * strideScale;
    const footLift = Math.max(0, Math.cos(legPhase)) * 0.075 * strideScale;
    const footTarget = rootWorldPos
      .clone()
      .addScaledVector(frame.right, sign * 0.11)
      .addScaledVector(frame.forward, stepForward);
    footTarget.y = soleY + footLift;

    const kneePole = rootWorldPos
      .clone()
      .addScaledVector(frame.right, sign * 0.12)
      .addScaledVector(frame.forward, stepForward + 0.38);
    kneePole.y = groundY + 0.48 + footLift;

    solveTwoBoneNormalizedLeg(session, side, footTarget, kneePole, frame.forward);
  }

  // Contra-lateral arm swing
  for (const [pfx, sign, armPhase] of [
    ["left", -1, phaseRad + Math.PI],
    ["right", 1, phaseRad],
  ] as const) {
    const uArm = session.host.humanoid.getNormalizedBoneNode(`${pfx}UpperArm` as VRMHumanBoneName);
    const lArm = session.host.humanoid.getNormalizedBoneNode(`${pfx}LowerArm` as VRMHumanBoneName);
    const hand = session.host.humanoid.getNormalizedBoneNode(`${pfx}Hand` as VRMHumanBoneName);
    if (!uArm || !lArm || !hand) continue;

    const swingFwd = Math.sin(armPhase) * 0.28 * strideScale;
    const pSh = uArm.getWorldPosition(new THREE.Vector3());
    const pEl = lArm.getWorldPosition(new THREE.Vector3());
    const curUpperDir = pEl.clone().sub(pSh).normalize();
    const desUpperDir = frame.right
      .clone()
      .multiplyScalar(sign * 0.19)
      .addScaledVector(frame.up, -0.95)
      .addScaledVector(frame.forward, swingFwd)
      .normalize();
    const qUWorld = uArm.getWorldQuaternion(new THREE.Quaternion());
    const qUNew = new THREE.Quaternion().setFromUnitVectors(curUpperDir, desUpperDir).multiply(qUWorld).normalize();
    worldToLocalQuaternion(uArm, qUNew, uArm.quaternion);
    uArm.updateMatrixWorld(true);

    const pElNow = lArm.getWorldPosition(new THREE.Vector3());
    const pWrNow = hand.getWorldPosition(new THREE.Vector3());
    const curLowerDir = pWrNow.clone().sub(pElNow).normalize();
    const elbowFlexFwd = Math.max(0.18, swingFwd + 0.32 * strideScale);
    const desLowerDir = frame.right
      .clone()
      .multiplyScalar(sign * 0.08)
      .addScaledVector(frame.up, -0.88)
      .addScaledVector(frame.forward, elbowFlexFwd)
      .normalize();
    const qLWorld = lArm.getWorldQuaternion(new THREE.Quaternion());
    const qLNew = new THREE.Quaternion().setFromUnitVectors(curLowerDir, desLowerDir).multiply(qLWorld).normalize();
    worldToLocalQuaternion(lArm, qLNew, lArm.quaternion);
    lArm.updateMatrixWorld(true);
  }

  session.host.update(0);
  session.host.scene.updateMatrixWorld(true);
  enforceAnatomicalPostureNaturalness(session.vrm);
  return session;
}

/**
 * Place an avatar (Polyfork or VRM) directly onto a `sit` or `sleep` posture anchor from `extractStudioSetAnchors(set).postureAnchors`.
 */
export function placeOnStudioPostureAnchor(
  sessionOrAvatar: InteractionSession | AvatarInput,
  postureAnchor: StudioSetAnchorCatalog["postureAnchors"][number],
  options: {
    groundY?: number;
  } = {},
): {
  session: InteractionSession;
  appliedPosture: StudioPostureKind;
  actorWorldPosition: THREE.Vector3;
  actorHeadingRad: number;
} {
  const session =
    sessionOrAvatar instanceof InteractionSession
      ? sessionOrAvatar
      : new InteractionSession(sessionOrAvatar);
  const groundY = options.groundY ?? 0;
  const actorPos = new THREE.Vector3(postureAnchor.position[0], groundY, postureAnchor.position[2]);
  const appliedPosture: StudioPostureKind = postureAnchor.action === "sleep" ? "sleep" : "seated";

  session.resetPose();
  session.host.scene.position.copy(actorPos);
  session.host.scene.rotation.set(0, postureAnchor.heading, 0);
  session.host.scene.updateMatrixWorld(true);

  applyStudioPosture(session, appliedPosture, {
    seatSurfaceYM: postureAnchor.position[1],
    mattressSurfaceYM: postureAnchor.position[1],
  });
  enforceAnatomicalPostureNaturalness(session.vrm);

  return {
    session,
    appliedPosture,
    actorWorldPosition: actorPos,
    actorHeadingRad: postureAnchor.heading,
  };
}

// ============================================================================
// 3. STUDIO SET 3D ANCHOR EXTRACTOR & AUTOMATIC SURFACE PLACEMENT
// ============================================================================

export const STUDIO_SURFACE_ASSETS: Record<
  string,
  { kind: "desk" | "coffee_table" | "dining_table" | "bedside" | "counter" | "media_unit"; standOffsetZ: number }
> = {
  "office-desk-021eb3": { kind: "desk", standOffsetZ: 0.68 },
  "teacher-s-desk-381eeb": { kind: "desk", standOffsetZ: 0.68 },
  "pupil-table-1eebd1": { kind: "desk", standOffsetZ: 0.58 },
  "reception-desk-3d6913": { kind: "counter", standOffsetZ: 0.62 },
  "coffee-table-acc698": { kind: "coffee_table", standOffsetZ: 0.66 },
  "dining-table-7af83a": { kind: "dining_table", standOffsetZ: 0.68 },
  "folding-dining-table-7b68ce": { kind: "dining_table", standOffsetZ: 0.68 },
  "picnic-table-4ee33a": { kind: "dining_table", standOffsetZ: 0.68 },
  "bedside-table-740c6b": { kind: "bedside", standOffsetZ: 0.52 },
  "kitchen-island-47f4c8": { kind: "counter", standOffsetZ: 0.58 },
  "base-cabinet-run-71d050": { kind: "counter", standOffsetZ: 0.58 },
  "servery-counter-3afbb9": { kind: "counter", standOffsetZ: 0.58 },
  "low-media-unit-645e61": { kind: "media_unit", standOffsetZ: 0.68 },
  "sideboard-dd343b": { kind: "counter", standOffsetZ: 0.56 },
};

export interface StudioSurfaceAnchor {
  id: string;
  assetId: string;
  kind: "desk" | "coffee_table" | "dining_table" | "bedside" | "counter" | "media_unit";
  roomName: string | null;
  /** Center of the horizontal top surface in world (or plateau) space [x, topY, z] */
  surfacePosition: [number, number, number];
  /** Usable horizontal width and depth [widthM, depthM] */
  surfaceSpanM: [number, number];
  /** Recommended character standing/seated position in front of this surface [x, groundY, z] */
  actorPosition: [number, number, number];
  /** Heading (radians) so the character faces the surface */
  actorHeading: number;
}

export interface StudioSetAnchorCatalog {
  setId: string;
  postureAnchors: Array<{
    id: string;
    action: "sit" | "sleep";
    position: [number, number, number];
    heading: number;
  }>;
  surfaceAnchors: StudioSurfaceAnchor[];
  navigationAnchors: Array<{
    id: string;
    kind: "entrance" | "walkway" | "sidewalk" | "lane";
    position: [number, number, number];
    heading: number;
  }>;
}

/**
 * Inspect a populated `slop-newyork` set (from `buildStudioSets`) and return all posture (`sit`/`sleep`),
 * horizontal furniture surface (`desk`, `coffee_table`, `dining_table`, `bedside`, `counter`), and
 * street/sidewalk (`trottoir`) attachment points.
 */
export function extractStudioSetAnchors(set: {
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
}): StudioSetAnchorCatalog {
  set.group.updateMatrixWorld(true);
  const rootPos = new THREE.Vector3();
  set.group.getWorldPosition(rootPos);
  const groundY = rootPos.y;

  const surfaceAnchors: StudioSurfaceAnchor[] = [];
  let idx = 0;

  for (const child of set.interior.children) {
    const assetId = child.userData?.assetId as string | undefined;
    if (!assetId || !(assetId in STUDIO_SURFACE_ASSETS)) continue;
    const spec = STUDIO_SURFACE_ASSETS[assetId];
    child.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(child);
    if (box.isEmpty()) continue;

    const cx = (box.min.x + box.max.x) * 0.5;
    const cz = (box.min.z + box.max.z) * 0.5;
    const topY = box.max.y;
    const spanX = box.max.x - box.min.x;
    const spanZ = box.max.z - box.min.z;

    const lx = child.position.x;
    const lz = child.position.z;
    const room = set.rooms?.find((r) => lx >= r.x0 && lx <= r.x1 && lz >= r.z0 && lz <= r.z1);

    const worldRot = set.rotation + child.rotation.y;
    const forwardX = Math.sin(worldRot);
    const forwardZ = Math.cos(worldRot);
    const actorX = cx + forwardX * spec.standOffsetZ;
    const actorZ = cz + forwardZ * spec.standOffsetZ;
    const actorHeading = worldRot + Math.PI;

    surfaceAnchors.push({
      id: `${set.id}-surface-${spec.kind}-${idx++}`,
      assetId,
      kind: spec.kind,
      roomName: room?.name ?? null,
      surfacePosition: [Number(cx.toFixed(3)), Number(topY.toFixed(3)), Number(cz.toFixed(3))],
      surfaceSpanM: [Number(spanX.toFixed(3)), Number(spanZ.toFixed(3))],
      actorPosition: [Number(actorX.toFixed(3)), Number(groundY.toFixed(3)), Number(actorZ.toFixed(3))],
      actorHeading: Number(actorHeading.toFixed(4)),
    });
  }

  const c = Math.cos(set.rotation);
  const s = Math.sin(set.rotation);
  const toWorld = (lx: number, lz: number): [number, number, number] => [
    Number((rootPos.x + lx * c + lz * s).toFixed(3)),
    Number(groundY.toFixed(3)),
    Number((rootPos.z - lx * s + lz * c).toFixed(3)),
  ];

  const navigationAnchors: StudioSetAnchorCatalog["navigationAnchors"] = [
    {
      id: `${set.id}-front-door`,
      kind: "entrance",
      position: toWorld(0, set.d * 0.5 + 0.6),
      heading: set.rotation + Math.PI,
    },
    {
      id: `${set.id}-front-walk`,
      kind: "walkway",
      position: toWorld(0, set.d * 0.5 + 3.0),
      heading: set.rotation + Math.PI,
    },
    {
      id: `${set.id}-sidewalk-near`,
      kind: "sidewalk",
      position: toWorld(0, set.d * 0.5 + 12.8),
      heading: set.rotation + Math.PI * 0.5,
    },
    {
      id: `${set.id}-private-lane`,
      kind: "lane",
      position: toWorld(0, set.d * 0.5 + 17.0),
      heading: set.rotation + Math.PI * 0.5,
    },
  ];

  return {
    setId: set.id,
    postureAnchors: (set.anchors ?? []).map((a) => ({ ...a })),
    surfaceAnchors,
    navigationAnchors,
  };
}

export interface PlaceAndSolveOnSurfaceRequest {
  sessionOrAvatar: InteractionSession | AvatarInput;
  surfaceAnchor: StudioSurfaceAnchor;
  /** Optional list of posture anchors (`set.anchors`) to auto-detect a chair in front of a desk/table */
  postureAnchors?: StudioSetAnchorCatalog["postureAnchors"];
  objectMesh: THREE.Object3D;
  profile: InteractableObjectProfile | string;
  action: InteractionActionId;
  frame: number;
  timing?: FsmTimingWindow;
  hand?: HandSide;
  /** If true (default for `desk` and `dining_table` or low `coffee_table`), sit when a chair is present or surface is low */
  autoPosture?: boolean;
}

export interface PlaceAndSolveOnSurfaceResult {
  session: InteractionSession;
  appliedPosture: StudioPostureKind;
  actorWorldPosition: THREE.Vector3;
  actorHeadingRad: number;
  objectRestWorldPosition: THREE.Vector3;
  objectRestWorldQuaternion: THREE.Quaternion;
  interaction: InteractionResult;
}

/**
 * Automatically place an avatar (Polyfork or VRM) and an interactable object at any `StudioSurfaceAnchor`
 * (`desk`, `coffee_table`, `dining_table`, `bedside`, `counter`, `media_unit`) and solve the requested interaction!
 */
export function placeAndSolveOnStudioSurface(req: PlaceAndSolveOnSurfaceRequest): PlaceAndSolveOnSurfaceResult {
  const session =
    req.sessionOrAvatar instanceof InteractionSession
      ? req.sessionOrAvatar
      : new InteractionSession(req.sessionOrAvatar);

  const prof =
    typeof req.profile === "string"
      ? getInteractableObjectProfile(req.profile) ?? BUILTIN_OBJECT_PROFILES[req.profile]
      : req.profile;
  if (!prof) {
    throw new Error(`placeAndSolveOnStudioSurface: unknown profile '${String(req.profile)}'`);
  }

  const surf = req.surfaceAnchor;
  const surfPos = new THREE.Vector3(...surf.surfacePosition);

  const groundY = surf.actorPosition[1];
  const surfaceHeightAboveFloor = surfPos.y - groundY;

  // Check if there is a `sit` chair anchor in front of this surface (for standard-height desks/tables <= 0.85m)
  const nearbySeat =
    surfaceHeightAboveFloor <= 0.85
      ? (req.postureAnchors ?? []).find((a) => {
          if (a.action !== "sit") return false;
          const dx = a.position[0] - surfPos.x;
          const dz = a.position[2] - surfPos.z;
          return Math.hypot(dx, dz) <= 1.18;
        })
      : undefined;

  const actorPos = new THREE.Vector3(...surf.actorPosition);
  let actorHeading = surf.actorHeading;
  let posture: StudioPostureKind = "standing";
  let seatSurfaceY = groundY + 0.46;

  if (req.autoPosture !== false) {
    if (nearbySeat) {
      // Pull pushed-back chairs (`0.85..1.10m` in rest dressing) up to working/dining distance (`0.60m` from table center)
      const seatOffset = new THREE.Vector3(nearbySeat.position[0] - surfPos.x, 0, nearbySeat.position[2] - surfPos.z);
      const seatDist = seatOffset.length();
      if (seatDist > 0.60) {
        seatOffset.multiplyScalar(0.60 / seatDist);
      }
      actorPos.set(surfPos.x + seatOffset.x, groundY, surfPos.z + seatOffset.z);
      // Face from the seat toward the surface center
      actorHeading = Math.atan2(surfPos.x - actorPos.x, surfPos.z - actorPos.z);
      posture = "seated";
      seatSurfaceY = nearbySeat.position[1];
    } else if (surf.kind === "coffee_table" || surf.kind === "media_unit" || surfaceHeightAboveFloor < 0.62) {
      // Low coffee tables (~0.42m above floor) are naturally reached while seated!
      posture = "seated";
      seatSurfaceY = groundY + 0.44;
    }
  }

  // Position and orient the avatar root in world space
  session.host.scene.position.copy(actorPos);
  session.host.scene.rotation.set(0, actorHeading, 0);
  session.resetPose();
  applyStudioPosture(session, posture, { seatSurfaceYM: seatSurfaceY });

  // Place the object on the tabletop at a comfortable reach distance (~0.36m in front of the avatar along the surface)
  const forward = new THREE.Vector3(Math.sin(actorHeading), 0, Math.cos(actorHeading));
  const right = new THREE.Vector3(forward.z, 0, -forward.x);
  const handSign = req.hand === "left" ? -1 : 1;

  // Pull object toward the avatar's edge of the table so even deep dining tables keep the object within arm reach
  const avatarToSurfaceCenter = surfPos.clone().sub(actorPos);
  avatarToSurfaceCenter.y = 0;
  const distToCenter = avatarToSurfaceCenter.length();
  const idealHorizDist = 0.36;
  const pullTowardAvatar = Math.max(0, Math.min(0.28, distToCenter - idealHorizDist));

  const halfHeight = prof.objectId === "slop_smartphone" ? prof.dimensionsM[2] * 0.5 : prof.dimensionsM[1] * 0.5;
  const restPosition = new THREE.Vector3(
    surfPos.x - forward.x * pullTowardAvatar + right.x * (handSign * 0.06),
    surfPos.y + halfHeight,
    surfPos.z - forward.z * pullTowardAvatar + right.z * (handSign * 0.06),
  );

  const baseEuler = new THREE.Euler(...(prof.defaultRestWorldEulerRad ?? [0, 0, 0]));
  const qYaw = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), actorHeading);
  const restQuaternion = qYaw.multiply(new THREE.Quaternion().setFromEuler(baseEuler)).normalize();

  const interaction = session.solve({
    object: {
      profile: prof,
      mesh: req.objectMesh,
      restPosition,
      restQuaternion,
    },
    action: req.action,
    frame: req.frame,
    timing: req.timing ?? STANDARD_TIMING_WINDOW,
    hand: req.hand,
  });

  return {
    session,
    appliedPosture: posture,
    actorWorldPosition: actorPos,
    actorHeadingRad: actorHeading,
    objectRestWorldPosition: restPosition,
    objectRestWorldQuaternion: restQuaternion,
    interaction,
  };
}

export interface StudioNavigationRoute {
  setId: string;
  targetSurfaceId: string;
  waypoints: THREE.Vector3[];
  cumulativeLengthsM: number[];
  totalLengthM: number;
  finalActorPosition: THREE.Vector3;
  finalActorHeadingRad: number;
  finalPosture: StudioPostureKind;
  seatSurfaceYM: number;
}

/**
 * Build a continuous navigation route from a street/sidewalk anchor (`sidewalk` -> `walkway` -> `entrance` -> interior -> `surfaceAnchor`)
 * so an avatar can walk from outside the house right up to any interior furniture surface.
 */
export function buildStudioRouteToSurface(
  catalog: StudioSetAnchorCatalog,
  surfaceAnchor: StudioSurfaceAnchor,
  options: {
    startKind?: "lane" | "sidewalk" | "walkway" | "entrance";
    autoPosture?: boolean;
  } = {},
): StudioNavigationRoute {
  const startKind = options.startKind ?? "sidewalk";
  const order: Array<"lane" | "sidewalk" | "walkway" | "entrance"> = ["lane", "sidewalk", "walkway", "entrance"];
  const startIdx = Math.max(0, order.indexOf(startKind));

  const surfPos = new THREE.Vector3(...surfaceAnchor.surfacePosition);
  const groundY = surfaceAnchor.actorPosition[1];
  const surfaceHeightAboveFloor = surfPos.y - groundY;

  const nearbySeat =
    surfaceHeightAboveFloor <= 0.85
      ? catalog.postureAnchors.find((a) => {
          if (a.action !== "sit") return false;
          const dx = a.position[0] - surfPos.x;
          const dz = a.position[2] - surfPos.z;
          return Math.hypot(dx, dz) <= 1.18;
        })
      : undefined;

  const finalActorPosition = new THREE.Vector3(...surfaceAnchor.actorPosition);
  let finalActorHeadingRad = surfaceAnchor.actorHeading;
  let finalPosture: StudioPostureKind = "standing";
  let seatSurfaceYM = groundY + 0.46;

  if (options.autoPosture !== false) {
    if (nearbySeat) {
      const seatOffset = new THREE.Vector3(nearbySeat.position[0] - surfPos.x, 0, nearbySeat.position[2] - surfPos.z);
      const seatDist = seatOffset.length();
      if (seatDist > 0.60) {
        seatOffset.multiplyScalar(0.60 / seatDist);
      }
      finalActorPosition.set(surfPos.x + seatOffset.x, groundY, surfPos.z + seatOffset.z);
      finalActorHeadingRad = Math.atan2(surfPos.x - finalActorPosition.x, surfPos.z - finalActorPosition.z);
      finalPosture = "seated";
      seatSurfaceYM = nearbySeat.position[1];
    } else if (
      surfaceAnchor.kind === "coffee_table" ||
      surfaceAnchor.kind === "media_unit" ||
      surfaceHeightAboveFloor < 0.62
    ) {
      finalPosture = "seated";
      seatSurfaceYM = groundY + 0.44;
    }
  }

  const waypoints: THREE.Vector3[] = [];
  for (let i = startIdx; i < order.length; i++) {
    const kind = order[i];
    const nav = catalog.navigationAnchors.find((n) => n.kind === kind);
    if (nav) {
      waypoints.push(new THREE.Vector3(nav.position[0], groundY, nav.position[2]));
    }
  }

  // Add an interior foyer waypoint 1.25m inside the entrance door before heading to the furniture surface
  const entranceNav = catalog.navigationAnchors.find((n) => n.kind === "entrance");
  const walkwayNav = catalog.navigationAnchors.find((n) => n.kind === "walkway");
  if (entranceNav && walkwayNav) {
    const inDir = new THREE.Vector3(
      entranceNav.position[0] - walkwayNav.position[0],
      0,
      entranceNav.position[2] - walkwayNav.position[2],
    );
    if (inDir.lengthSq() > 1e-6) {
      inDir.normalize();
      waypoints.push(
        new THREE.Vector3(
          entranceNav.position[0] + inDir.x * 1.25,
          groundY,
          entranceNav.position[2] + inDir.z * 1.25,
        ),
      );
    }
  }

  waypoints.push(finalActorPosition.clone());

  // Deduplicate near-identical consecutive points
  const filtered: THREE.Vector3[] = [];
  for (const pt of waypoints) {
    if (filtered.length === 0 || filtered[filtered.length - 1].distanceTo(pt) > 0.05) {
      filtered.push(pt);
    }
  }
  if (filtered.length === 1) {
    filtered.unshift(finalActorPosition.clone().add(new THREE.Vector3(0, 0, 2.0)));
  }

  const cumulativeLengthsM: number[] = [0];
  let totalLengthM = 0;
  for (let i = 1; i < filtered.length; i++) {
    totalLengthM += filtered[i - 1].distanceTo(filtered[i]);
    cumulativeLengthsM.push(totalLengthM);
  }

  return {
    setId: catalog.setId,
    targetSurfaceId: surfaceAnchor.id,
    waypoints: filtered,
    cumulativeLengthsM,
    totalLengthM,
    finalActorPosition,
    finalActorHeadingRad,
    finalPosture,
    seatSurfaceYM,
  };
}

function sampleStudioNavigationRoute(
  route: StudioNavigationRoute,
  distanceM: number,
): { position: THREE.Vector3; headingRad: number } {
  const clamped = THREE.MathUtils.clamp(distanceM, 0, route.totalLengthM);
  const pts = route.waypoints;
  const lens = route.cumulativeLengthsM;
  for (let i = 1; i < pts.length; i++) {
    if (clamped <= lens[i] || i === pts.length - 1) {
      const segStart = lens[i - 1];
      const segLen = Math.max(1e-6, lens[i] - segStart);
      const t = THREE.MathUtils.clamp((clamped - segStart) / segLen, 0, 1);
      const position = pts[i - 1].clone().lerp(pts[i], t);
      const dir = pts[i].clone().sub(pts[i - 1]);
      const headingRad = dir.lengthSq() > 1e-8 ? Math.atan2(dir.x, dir.z) : route.finalActorHeadingRad;
      return { position, headingRad };
    }
  }
  return {
    position: route.finalActorPosition.clone(),
    headingRad: route.finalActorHeadingRad,
  };
}

export interface StudioNavigationAndInteractionRequest {
  sessionOrAvatar: InteractionSession | AvatarInput;
  catalog: StudioSetAnchorCatalog;
  surfaceAnchor: StudioSurfaceAnchor;
  objectMesh: THREE.Object3D;
  profile: InteractableObjectProfile | string;
  action: InteractionActionId;
  frame: number;
  startKind?: "lane" | "sidewalk" | "walkway" | "entrance";
  walkFrames?: number;
  transitionFrames?: number;
  timing?: FsmTimingWindow;
  hand?: HandSide;
  autoPosture?: boolean;
}

export interface StudioNavigationAndInteractionResult {
  session: InteractionSession;
  route: StudioNavigationRoute;
  phase: "walking_from_street" | "settling_at_surface" | "interacting";
  appliedPosture: StudioPostureKind;
  actorWorldPosition: THREE.Vector3;
  actorHeadingRad: number;
  distanceTraveledM: number;
  interaction: InteractionResult | null;
}

/**
 * Solve a complete continuous sequence:
 * 1. `"walking_from_street"`: Avatar walks from the sidewalk/walkway through the front door up to `surfaceAnchor` with bipedal walking gait.
 * 2. `"settling_at_surface"`: Avatar aligns with the furniture surface and transitions to `seated` or `standing`.
 * 3. `"interacting"`: Avatar reaches for the object on `surfaceAnchor`, grasps/uses it, and places it back.
 */
export function solveStudioNavigationAndInteractionFrame(
  req: StudioNavigationAndInteractionRequest,
): StudioNavigationAndInteractionResult {
  const session =
    req.sessionOrAvatar instanceof InteractionSession
      ? req.sessionOrAvatar
      : new InteractionSession(req.sessionOrAvatar);
  const prof =
    typeof req.profile === "string"
      ? getInteractableObjectProfile(req.profile) ?? BUILTIN_OBJECT_PROFILES[req.profile]
      : req.profile;
  if (!prof) {
    throw new Error(`solveStudioNavigationAndInteractionFrame: unknown profile '${String(req.profile)}'`);
  }

  const walkFrames = Math.max(10, req.walkFrames ?? 90);
  const transitionFrames = Math.max(6, req.transitionFrames ?? 18);
  const route = buildStudioRouteToSurface(req.catalog, req.surfaceAnchor, {
    startKind: req.startKind ?? "sidewalk",
    autoPosture: req.autoPosture,
  });

  // Ensure the object is resting on the target surface during the walk & settle phases
  const surfPos = new THREE.Vector3(...req.surfaceAnchor.surfacePosition);
  const forward = new THREE.Vector3(Math.sin(route.finalActorHeadingRad), 0, Math.cos(route.finalActorHeadingRad));
  const right = new THREE.Vector3(forward.z, 0, -forward.x);
  const handSign = req.hand === "left" ? -1 : 1;
  const avatarToSurfaceCenter = surfPos.clone().sub(route.finalActorPosition);
  avatarToSurfaceCenter.y = 0;
  const pullTowardAvatar = Math.max(0, Math.min(0.28, avatarToSurfaceCenter.length() - 0.36));
  const halfHeight = prof.objectId === "slop_smartphone" ? prof.dimensionsM[2] * 0.5 : prof.dimensionsM[1] * 0.5;
  const restPosition = new THREE.Vector3(
    surfPos.x - forward.x * pullTowardAvatar + right.x * (handSign * 0.06),
    surfPos.y + halfHeight,
    surfPos.z - forward.z * pullTowardAvatar + right.z * (handSign * 0.06),
  );
  const baseEuler = new THREE.Euler(...(prof.defaultRestWorldEulerRad ?? [0, 0, 0]));
  const qYaw = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), route.finalActorHeadingRad);
  const restQuaternion = qYaw.multiply(new THREE.Quaternion().setFromEuler(baseEuler)).normalize();

  if (req.frame < walkFrames) {
    const uRaw = THREE.MathUtils.clamp(req.frame / walkFrames, 0, 1);
    const uSmooth = THREE.MathUtils.smoothstep(uRaw, 0, 1);
    const distanceTraveledM = uSmooth * route.totalLengthM;
    const sampled = sampleStudioNavigationRoute(route, distanceTraveledM);

    session.host.scene.position.copy(sampled.position);
    session.host.scene.rotation.set(0, sampled.headingRad, 0);
    session.host.scene.updateMatrixWorld(true);

    const envelope = Math.sin(uRaw * Math.PI);
    const strideScale = THREE.MathUtils.clamp(0.35 + 0.65 * envelope, 0.25, 1.0);
    applyStudioWalkingGait(session, distanceTraveledM * 3.8, { strideScale });

    req.objectMesh.position.copy(restPosition);
    req.objectMesh.quaternion.copy(restQuaternion);
    req.objectMesh.updateMatrixWorld(true);

    return {
      session,
      route,
      phase: "walking_from_street",
      appliedPosture: "standing",
      actorWorldPosition: sampled.position,
      actorHeadingRad: sampled.headingRad,
      distanceTraveledM,
      interaction: null,
    };
  }

  if (req.frame < walkFrames + transitionFrames) {
    const t = THREE.MathUtils.smoothstep(req.frame, walkFrames, walkFrames + transitionFrames);
    const endWalkSample = sampleStudioNavigationRoute(route, route.totalLengthM);
    const heading = THREE.MathUtils.lerp(endWalkSample.headingRad, route.finalActorHeadingRad, t);

    session.resetPose();
    session.host.scene.position.copy(route.finalActorPosition);
    session.host.scene.rotation.set(0, heading, 0);
    session.host.scene.updateMatrixWorld(true);

    const appliedPosture: StudioPostureKind = t >= 0.5 ? route.finalPosture : "standing";
    const blendedSeatY =
      route.finalPosture === "seated"
        ? THREE.MathUtils.lerp(route.finalActorPosition.y + 0.72, route.seatSurfaceYM, t)
        : route.seatSurfaceYM;
    applyStudioPosture(session, appliedPosture, { seatSurfaceYM: blendedSeatY });
    enforceAnatomicalPostureNaturalness(session.vrm);

    req.objectMesh.position.copy(restPosition);
    req.objectMesh.quaternion.copy(restQuaternion);
    req.objectMesh.updateMatrixWorld(true);

    return {
      session,
      route,
      phase: "settling_at_surface",
      appliedPosture,
      actorWorldPosition: route.finalActorPosition.clone(),
      actorHeadingRad: heading,
      distanceTraveledM: route.totalLengthM,
      interaction: null,
    };
  }

  const localFrame = req.frame - (walkFrames + transitionFrames);
  const solved = placeAndSolveOnStudioSurface({
    sessionOrAvatar: session,
    surfaceAnchor: req.surfaceAnchor,
    postureAnchors: req.catalog.postureAnchors,
    objectMesh: req.objectMesh,
    profile: prof,
    action: req.action,
    frame: localFrame,
    timing: req.timing ?? STANDARD_TIMING_WINDOW,
    hand: req.hand,
    autoPosture: req.autoPosture,
  });

  return {
    session,
    route,
    phase: "interacting",
    appliedPosture: solved.appliedPosture,
    actorWorldPosition: solved.actorWorldPosition,
    actorHeadingRad: solved.actorHeadingRad,
    distanceTraveledM: route.totalLengthM,
    interaction: solved.interaction,
  };
}

export interface PlaceAndSolveCounterHandoverRequest {
  donorSessionOrAvatar: InteractionSession | AvatarInput;
  receiverSessionOrAvatar: InteractionSession | AvatarInput;
  surfaceAnchor: StudioSurfaceAnchor;
  objectMesh: THREE.Object3D;
  profile: InteractableObjectProfile | string;
  frame: number;
  timing?: FsmTimingWindow;
  donorHand?: HandSide;
  receiverHand?: HandSide;
}

export interface PlaceAndSolveCounterHandoverResult {
  donorSession: InteractionSession;
  receiverSession: InteractionSession;
  donorWorldPosition: THREE.Vector3;
  receiverWorldPosition: THREE.Vector3;
  transferWorldPosition: THREE.Vector3;
  handover: ReturnType<typeof solveHandover>;
}

/**
 * Automatically place two avatars (Donor & Receiver, Polyfork or VRM) face-to-face on opposite sides
 * of a counter or table (`reception-desk`, `servery-counter`, `kitchen-island`, `dining-table`) and
 * solve a bilateral object handover (`pass_to_peer`) across the surface!
 */
export function placeAndSolveCounterHandover(
  req: PlaceAndSolveCounterHandoverRequest,
): PlaceAndSolveCounterHandoverResult {
  const donorSession =
    req.donorSessionOrAvatar instanceof InteractionSession
      ? req.donorSessionOrAvatar
      : new InteractionSession(req.donorSessionOrAvatar);
  const receiverSession =
    req.receiverSessionOrAvatar instanceof InteractionSession
      ? req.receiverSessionOrAvatar
      : new InteractionSession(req.receiverSessionOrAvatar);

  const prof =
    typeof req.profile === "string"
      ? getInteractableObjectProfile(req.profile) ?? BUILTIN_OBJECT_PROFILES[req.profile]
      : req.profile;
  if (!prof) {
    throw new Error(`placeAndSolveCounterHandover: unknown profile '${String(req.profile)}'`);
  }

  const surf = req.surfaceAnchor;
  const surfPos = new THREE.Vector3(...surf.surfacePosition);
  const groundY = surf.actorPosition[1];

  const approachVec = new THREE.Vector3(
    surf.actorPosition[0] - surfPos.x,
    0,
    surf.actorPosition[2] - surfPos.z,
  );
  if (approachVec.lengthSq() < 1e-6) {
    approachVec.set(0, 0, 1);
  }
  const approachDir = approachVec.clone().normalize();
  const standDist = 0.45;

  const donorWorldPosition = new THREE.Vector3(
    surfPos.x + approachDir.x * standDist,
    groundY,
    surfPos.z + approachDir.z * standDist,
  );
  const donorHeading = Math.atan2(-approachDir.x, -approachDir.z);

  const receiverWorldPosition = new THREE.Vector3(
    surfPos.x - approachDir.x * standDist,
    groundY,
    surfPos.z - approachDir.z * standDist,
  );
  const receiverHeading = Math.atan2(approachDir.x, approachDir.z);

  donorSession.resetPose();
  donorSession.host.scene.position.copy(donorWorldPosition);
  donorSession.host.scene.rotation.set(0, donorHeading, 0);
  donorSession.host.scene.updateMatrixWorld(true);
  applyStudioPosture(donorSession, "standing");

  receiverSession.resetPose();
  receiverSession.host.scene.position.copy(receiverWorldPosition);
  receiverSession.host.scene.rotation.set(0, receiverHeading, 0);
  receiverSession.host.scene.updateMatrixWorld(true);
  applyStudioPosture(receiverSession, "standing");

  const halfHeight = prof.objectId === "slop_smartphone" ? prof.dimensionsM[2] * 0.5 : prof.dimensionsM[1] * 0.5;
  const restPosition = new THREE.Vector3(
    surfPos.x + approachDir.x * 0.10,
    surfPos.y + halfHeight,
    surfPos.z + approachDir.z * 0.10,
  );
  const baseEuler = new THREE.Euler(...(prof.defaultRestWorldEulerRad ?? [0, 0, 0]));
  const qYaw = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), donorHeading);
  const restQuaternion = qYaw.multiply(new THREE.Quaternion().setFromEuler(baseEuler)).normalize();

  const transferWorldPosition = new THREE.Vector3(
    surfPos.x,
    surfPos.y + halfHeight + 0.15,
    surfPos.z,
  );

  const handover = solveHandover(donorSession, receiverSession, {
    object: {
      profile: prof,
      mesh: req.objectMesh,
      restPosition,
      restQuaternion,
    },
    frame: req.frame,
    timing: req.timing ?? STANDARD_TIMING_WINDOW,
  });

  return {
    donorSession,
    receiverSession,
    donorWorldPosition,
    receiverWorldPosition,
    transferWorldPosition: handover.objectPosition.clone(),
    handover,
  };
}

// ============================================================================
// 4. PROJECT 32 (CASE 32) — ALL 3 SCENES (SARAH PHONE, LÉO DESK, EMMA GAMEPAD)
// ============================================================================

export const CASE32_ENTRY_HELD_TIMING_WINDOW: FsmTimingWindow = Object.freeze({
  prepStartFrame: -60,
  approachStartFrame: -50,
  preContactFrame: -40,
  contactFrame: -30,
  useStartFrame: 0,
  useEndFrame: 10000,
  releaseFrame: 10050,
  retractEndFrame: 10100,
  handoverReceiverPreContactFrame: 65,
  handoverDoubleContactStartFrame: 82,
  handoverAuthoritySwitchFrame: 96,
  handoverDonorReleaseFrame: 110,
}) as FsmTimingWindow;

export interface Case32PhoneSolveOptions {
  mode?: "entry_held" | "pickup_from_table" | "call_then_shock_view";
  restPosition?: THREE.Vector3;
  restQuaternion?: THREE.Quaternion;
  hand?: HandSide;
}

/**
 * Scene 1 of Case 32: Sarah's smartphone interaction in `rennrat-house-1-interior` (`Salon familial lavande`).
 * Works on EITHER Polyfork (`front-desk-clerk-99f0c2.glb`) OR VRM (`Twist.vrm` / `Seed-san.vrm`).
 */
export function solveCase32PhoneFrame(
  sessionOrAvatar: InteractionSession | AvatarInput,
  phoneMesh: THREE.Object3D,
  frame: number,
  options: Case32PhoneSolveOptions = {},
): InteractionResult {
  const session =
    sessionOrAvatar instanceof InteractionSession
      ? sessionOrAvatar
      : new InteractionSession(sessionOrAvatar);

  const mode = options.mode ?? "entry_held";
  const hand = options.hand ?? "right";

  const hipsNode = session.host.humanoid.getNormalizedBoneNode("hips" as never);
  const headNode = session.host.humanoid.getNormalizedBoneNode("head" as never);
  const hipsPos = new THREE.Vector3(0, 0.92, 0);
  const headQuat = new THREE.Quaternion();
  if (hipsNode) hipsNode.getWorldPosition(hipsPos);
  if (headNode) headNode.getWorldQuaternion(headQuat);

  const forward = new THREE.Vector3(0, 0, 1).applyQuaternion(headQuat);
  forward.y = 0;
  if (forward.lengthSq() < 1e-6) forward.set(0, 0, 1);
  forward.normalize();

  const restPosition =
    options.restPosition ??
    hipsPos.clone().addScaledVector(forward, 0.36).add(new THREE.Vector3(0, -0.06, 0));
  const restQuaternion =
    options.restQuaternion ??
    new THREE.Quaternion().setFromEuler(new THREE.Euler(-Math.PI / 2, 0, 0));

  if (mode === "pickup_from_table") {
    return session.solve({
      object: {
        profile: SLOP_SMARTPHONE_PROFILE,
        mesh: phoneMesh,
        restPosition,
        restQuaternion,
      },
      action: "call_ear",
      frame,
      timing: STANDARD_TIMING_WINDOW,
      hand,
    });
  }

  const action = mode === "call_then_shock_view" && frame >= 106 ? "text_view" : "call_ear";
  return session.solve({
    object: {
      profile: SLOP_SMARTPHONE_PROFILE,
      mesh: phoneMesh,
      restPosition,
      restQuaternion,
    },
    action,
    frame: Math.max(0, frame),
    timing: CASE32_ENTRY_HELD_TIMING_WINDOW,
    hand,
  });
}

export interface Case32LeoProps {
  keyboard: THREE.Object3D;
  mouse: THREE.Object3D;
  headset: THREE.Object3D;
}

export interface Case32LeoFrameResult {
  phase: "mouse_and_keyboard" | "headset_mic_order" | "keyboard_relief";
  boomAngleRad: number;
  micTipWorld: THREE.Vector3;
  rightHandToTargetErrorM: number;
  leftHandToKeyboardErrorM: number;
  activeKeystrokeId: string | null;
  interaction: InteractionResult;
}

/**
 * Scene 2 of Case 32: Léo seated at `office-desk-021eb3` in `rennrat-house-1-interior` (`Chambre et bureau de jeu`, `281` frames @ 24fps):
 * - Applies seated posture (`chair-gaming`).
 * - Attaches `headset` to `Head` and animates its articulated `boom` hinge (`frames 65..129`: `-0.65 rad -> 0 rad`).
 * - Solves Léo's hands across the 3 narrative phases:
 *   1. `frames 0..64` (`mouse_and_keyboard`): left hand on keyboard, right hand on mouse (`frames 0..35`) -> keyboard (`frames 36..64`).
 *   2. `frames 65..192` (`headset_mic_order`): left hand on keyboard, right hand reaches up to grasp/adjust the headset `boom` microphone tip!
 *   3. `frames 193..281` (`keyboard_relief`): both hands on keyboard home row (`type_discrete_keys`).
 */
export function solveCase32LeoDeskFrame(
  sessionOrAvatar: InteractionSession | AvatarInput,
  props: Case32LeoProps,
  frame: number,
  options: {
    seatSurfaceYM?: number;
    keyboardWorldPos?: THREE.Vector3;
    keyboardWorldQuat?: THREE.Quaternion;
    mouseWorldPos?: THREE.Vector3;
  } = {},
): Case32LeoFrameResult {
  const session =
    sessionOrAvatar instanceof InteractionSession
      ? sessionOrAvatar
      : new InteractionSession(sessionOrAvatar);

  session.host.scene.updateMatrixWorld(true);
  const rootPos = session.host.scene.getWorldPosition(new THREE.Vector3());
  const seatY = options.seatSurfaceYM ?? rootPos.y + 0.46;

  // Narrative head & torso angles from `resolve32.mjs` lines 54-79
  const torsoEuler: [number, number, number] =
    frame >= 110 && frame <= 210 ? [0.14, 0, 0] : [0.04, 0, 0];
  const headEuler: [number, number, number] =
    frame < 50 ? [0.04, -0.16, 0.02] : frame >= 220 ? [-0.03, 0.10, 0.02] : [-0.02, 0, 0];

  applyStudioPosture(session, "seated", {
    seatSurfaceYM: seatY,
    torsoEulerRad: torsoEuler,
    headEulerRad: headEuler,
  });

  const avatarFrame = getAvatarFrameWorld(session.vrm);
  // Right-handed basis for desk props: +X = avatar's right, +Y = world up, +Z = toward the avatar (front edge of keyboard)
  const avatarYawQ = new THREE.Quaternion().setFromRotationMatrix(
    new THREE.Matrix4().makeBasis(avatarFrame.right, avatarFrame.up, avatarFrame.forward.clone().negate()),
  );

  // Place keyboard and mouse on the desk in front of Léo if not overridden
  const deskY = seatY + 0.30;
  const kbPos =
    options.keyboardWorldPos ??
    rootPos
      .clone()
      .addScaledVector(avatarFrame.forward, 0.42)
      .addScaledVector(avatarFrame.right, -0.04)
      .setY(deskY);
  const kbQuat = options.keyboardWorldQuat ?? avatarYawQ.clone();
  props.keyboard.position.copy(kbPos);
  props.keyboard.quaternion.copy(kbQuat);
  props.keyboard.updateMatrixWorld(true);

  const mousePos =
    options.mouseWorldPos ??
    rootPos
      .clone()
      .addScaledVector(avatarFrame.forward, 0.40)
      .addScaledVector(avatarFrame.right, 0.24)
      .setY(deskY + 0.015);
  props.mouse.position.copy(mousePos);
  props.mouse.quaternion.copy(kbQuat);
  props.mouse.updateMatrixWorld(true);

  // Attach headset to Léo's Head bone and articulate the `boom` microphone hinge (`frames 65..129`)
  const headNode = session.host.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Head);
  const headPos = new THREE.Vector3();
  const headQuat = new THREE.Quaternion();
  if (headNode) {
    headNode.getWorldPosition(headPos);
    headNode.getWorldQuaternion(headQuat);
  }
  props.headset.position.copy(headPos).add(new THREE.Vector3(0, 0.065, 0).applyQuaternion(headQuat));
  props.headset.quaternion.copy(headQuat);

  let boomT = THREE.MathUtils.clamp((frame - 65) / (129 - 65), 0, 1);
  boomT = boomT * boomT * (3 - 2 * boomT);
  const boomAngleRad = -0.65 + (0 - -0.65) * boomT;
  const boomObj = props.headset.getObjectByName("boom");
  if (boomObj) {
    boomObj.rotation.x = boomAngleRad;
  }
  props.headset.updateMatrixWorld(true);

  const micTipObj = props.headset.getObjectByName("mic_tip") ?? boomObj ?? props.headset;
  const micTipWorld = micTipObj.getWorldPosition(new THREE.Vector3());

  // Solve keyboard typing base for both hands first
  const interaction = session.solve({
    object: {
      profile: SLOP_KEYBOARD_PROFILE,
      mesh: props.keyboard,
      restPosition: kbPos,
      restQuaternion: kbQuat,
    },
    action: "type_discrete_keys",
    frame: Math.max(30, frame),
    timing: CASE32_ENTRY_HELD_TIMING_WINDOW,
  });

  const leftHandNode = session.host.humanoid.getNormalizedBoneNode(VRMHumanBoneName.LeftHand);
  const rightHandNode = session.host.humanoid.getNormalizedBoneNode(VRMHumanBoneName.RightHand);
  const leftHomeWorld = new THREE.Vector3(-0.12, 0.028, 0.05).applyQuaternion(kbQuat).add(kbPos);
  const rightHomeWorld = new THREE.Vector3(0.12, 0.028, 0.05).applyQuaternion(kbQuat).add(kbPos);

  let phase: Case32LeoFrameResult["phase"] = "keyboard_relief";
  let rightTargetWorld = rightHomeWorld.clone();
  let rightContactLocal = session.rightBasis.typingContactLocal.clone();

  if (frame < 65) {
    phase = "mouse_and_keyboard";
    const mouseBlend = frame <= 35 ? 1.0 : Math.max(0, 1.0 - (frame - 35) / 25);
    const mouseContactWorld = mousePos.clone().add(new THREE.Vector3(0, 0.025, 0));
    rightTargetWorld.lerp(mouseContactWorld, mouseBlend);
    rightContactLocal = session.rightBasis.typingContactLocal
      .clone()
      .lerp(session.rightBasis.palmCenterLocal, mouseBlend);

    const poleRight = rootPos
      .clone()
      .addScaledVector(avatarFrame.right, 0.34)
      .addScaledVector(avatarFrame.up, seatY - rootPos.y + 0.18)
      .addScaledVector(avatarFrame.forward, 0.12);
    solveArmIkWithPalmOrientation(
      session.vrm,
      session.rightBasis,
      rightTargetWorld,
      rightContactLocal,
      poleRight,
      avatarFrame.forward.clone(),
      new THREE.Vector3(0, -1, 0),
      1.0,
    );
    applyAnatomicalFingerCurl(session.vrm, session.rightBasis, GRIP_FAMILY_TEMPLATES.keystroke, 0.85);
    session.host.update(0);
    session.host.scene.updateMatrixWorld(true);
  } else if (frame <= 192) {
    phase = "headset_mic_order";
    // Smoothly reach from keyboard up to the headset microphone boom tip (`frames 65..85`), hold (`85..175`), lower (`175..192`)
    const reachIn = THREE.MathUtils.smoothstep(frame, 65, 85);
    const reachOut = 1.0 - THREE.MathUtils.smoothstep(frame, 175, 192);
    const micWeight = Math.min(reachIn, reachOut);

    // Pinch point just on the outer side of the microphone boom so the hand never penetrates the face
    const micGraspWorld = micTipWorld
      .clone()
      .addScaledVector(avatarFrame.right, 0.022)
      .addScaledVector(avatarFrame.forward, 0.012);
    rightTargetWorld.lerp(micGraspWorld, micWeight);
    rightContactLocal = session.rightBasis.typingContactLocal
      .clone()
      .lerp(session.rightBasis.gripCenterLocal, micWeight);

    const poleRight = rootPos
      .clone()
      .addScaledVector(avatarFrame.right, 0.24)
      .addScaledVector(avatarFrame.up, seatY - rootPos.y + 0.22)
      .addScaledVector(avatarFrame.forward, 0.16);

    const desiredDistal = avatarFrame.up
      .clone()
      .multiplyScalar(0.85)
      .addScaledVector(avatarFrame.right, -0.35)
      .addScaledVector(avatarFrame.forward, 0.38)
      .normalize();
    const desiredPalmNormal = avatarFrame.right.clone().negate();

    solveArmIkWithPalmOrientation(
      session.vrm,
      session.rightBasis,
      rightTargetWorld,
      rightContactLocal,
      poleRight,
      desiredDistal,
      desiredPalmNormal,
      1.0,
    );
    applyAnatomicalFingerCurl(session.vrm, session.rightBasis, GRIP_FAMILY_TEMPLATES.pinch, micWeight);
    session.host.update(0);
    session.host.scene.updateMatrixWorld(true);
  }

  enforceAnatomicalPostureNaturalness(session.vrm);

  const rHandNow = rightHandNode
    ? rightContactLocal
        .clone()
        .applyQuaternion(rightHandNode.getWorldQuaternion(new THREE.Quaternion()))
        .add(rightHandNode.getWorldPosition(new THREE.Vector3()))
    : rightTargetWorld;
  const lHandNow = leftHandNode
    ? session.leftBasis.typingContactLocal
        .clone()
        .applyQuaternion(leftHandNode.getWorldQuaternion(new THREE.Quaternion()))
        .add(leftHandNode.getWorldPosition(new THREE.Vector3()))
    : leftHomeWorld;

  return {
    phase,
    boomAngleRad: Number(boomAngleRad.toFixed(4)),
    micTipWorld,
    rightHandToTargetErrorM: Number(rHandNow.distanceTo(rightTargetWorld).toFixed(4)),
    leftHandToKeyboardErrorM: Number(lHandNow.distanceTo(leftHomeWorld).toFixed(4)),
    activeKeystrokeId: interaction.activeKeystrokeId,
    interaction,
  };
}

export interface Case32EmmaProps {
  controller: THREE.Object3D;
  headset?: THREE.Object3D;
}

/**
 * Scene 3 of Case 32: Emma seated cross-legged on the rug in `herytstory-house-1-interior` (`Suite aux boiseries claires`, `184` frames @ 24fps)
 * playing two-handed on `controller` (`play_two_hands`) with `headset`.
 * Works on EITHER Polyfork (`teen-player-37865e.glb`) OR VRM (`Twist.vrm` / `Seed-san.vrm`).
 */
export function solveCase32EmmaGamingFrame(
  sessionOrAvatar: InteractionSession | AvatarInput,
  props: Case32EmmaProps,
  frame: number,
): InteractionResult {
  const session =
    sessionOrAvatar instanceof InteractionSession
      ? sessionOrAvatar
      : new InteractionSession(sessionOrAvatar);

  // Expressive torso & head reaction keyframes from `resolve32.mjs` lines 80-100
  const torsoEuler: [number, number, number] =
    frame < 65
      ? [0.06, 0, 0]
      : frame < 112
        ? [-0.02, 0, 0]
        : frame < 151
          ? [-0.03, 0.06, 0]
          : [-0.08, 0, 0];
  const headEuler: [number, number, number] =
    frame < 65
      ? [0.02, 0.04, 0]
      : frame < 112
        ? [-0.12, 0.04, 0]
        : frame < 151
          ? [-0.10, -0.14, 0.04]
          : [-0.14, 0.08, -0.02];

  applyStudioPosture(session, "crossleg", {
    torsoEulerRad: torsoEuler,
    headEulerRad: headEuler,
  });

  if (props.headset) {
    const headNode = session.host.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Head);
    if (headNode) {
      const headPos = headNode.getWorldPosition(new THREE.Vector3());
      const headQuat = headNode.getWorldQuaternion(new THREE.Quaternion());
      props.headset.position.copy(headPos).add(new THREE.Vector3(0, 0.065, 0).applyQuaternion(headQuat));
      props.headset.quaternion.copy(headQuat);
      props.headset.updateMatrixWorld(true);
    }
  }

  const avatarFrame = getAvatarFrameWorld(session.vrm);
  const rootPos = session.host.scene.getWorldPosition(new THREE.Vector3());
  const restPosition = rootPos
    .clone()
    .addScaledVector(avatarFrame.forward, 0.34)
    .addScaledVector(avatarFrame.up, 0.42);
  const restQuaternion = new THREE.Quaternion().setFromRotationMatrix(
    new THREE.Matrix4().makeBasis(avatarFrame.right.clone().negate(), avatarFrame.up, avatarFrame.forward),
  );

  return session.solve({
    object: {
      profile: SLOP_CONTROLLER_PROFILE,
      mesh: props.controller,
      restPosition,
      restQuaternion,
    },
    action: "play_two_hands",
    frame: Math.max(0, frame),
    timing: CASE32_ENTRY_HELD_TIMING_WINDOW,
  });
}
