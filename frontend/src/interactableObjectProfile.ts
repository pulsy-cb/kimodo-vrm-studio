/**
 * Declarative Interactable Object Profiles, Three-Level Extensibility, MeshBVH Surface Queries & Pluggable Grasp Interface.
 *
 * Implements Sections 4B, 8, and 10 of the specification:
 * - Separates `geometricFamily` (box_slab, cylinder_mug, dual_grip_controller, thin_sheet, surface_button, keyboard_matrix)
 *   from `usageActions` (call_ear, text_view, film_camera, drink_handle, carry_body, play_two_hands, handover_transfer, press_button, type_discrete_keys).
 * - Defines local-space grasp anchors, approach vectors, pre-contact offsets, allowed/forbidden contact zones, and usage targets.
 * - Integrates `three-mesh-bvh` (`MeshBVH`) for fast closest-point and surface-normal queries on rigid object meshes,
 *   plus explicit double-sided planar surface clearance for thin/open meshes (`sheet`) where interior SDFs fail.
 * - Provides 3-level extensibility:
 *   1. Level 1: Parametric dimension/scale adaptation on known families (`adaptObjectProfileToDimensions`).
 *   2. Level 2: Automatic geometric/OBB/BVH candidate grasp synthesis (`estimateCandidateGraspsFromGeometry`).
 *   3. Level 3: Interactive anchor editing + JSON profile export/import (`exportObjectProfileToJson`, `importObjectProfileFromJson`).
 * - Exposes a clean `PluggableGraspGenerator` interface so heuristic/geometric and future learned generators share the exact same contract.
 */

import * as THREE from "three";
import { MeshBVH } from "three-mesh-bvh";
import type { FingerCurlProfile, HandSide } from "./handGripSystem";

export type ObjectGeometricFamily =
  | "box_slab"
  | "cylinder_mug"
  | "dual_grip_controller"
  | "thin_sheet"
  | "surface_button"
  | "keyboard_matrix"
  | "custom_mesh";

export type GripPoseFamily =
  | "pinch"
  | "power_wrap"
  | "lateral_side"
  | "handle_hook"
  | "surface_press"
  | "keystroke";

export type InteractionActionId =
  | "call_ear"
  | "text_view"
  | "film_camera"
  | "drink_handle"
  | "carry_body"
  | "play_two_hands"
  | "pick_thin_pinch"
  | "handover_transfer"
  | "press_button"
  | "type_discrete_keys"
  | "drink_vessel"
  | "read_held"
  | "point_remote";

export interface ContactRegionBoxLocal {
  id: string;
  label: string;
  minLocal: [number, number, number];
  maxLocal: [number, number, number];
  kind: "allowed" | "forbidden";
  reason?: string;
}

export interface GraspAnchorSpec {
  id: string;
  label: string;
  action: InteractionActionId;
  handSide: HandSide;
  role?: "primary" | "secondary" | "donor" | "receiver";
  gripFamily: GripPoseFamily;
  /** Target position of the hand's anatomical contact point (`gripCenterLocal` or `palmCenterLocal`) in Object local space (meters) */
  localPosition: [number, number, number];
  /** Desired direction of the hand's `distalAxis` in Object local space (unit vector) */
  localDistalAxis: [number, number, number];
  /** Desired direction of the hand's `palmNormal` (pointing OUT of inner palm toward object surface) in Object local space */
  localPalmNormal: [number, number, number];
  /** Approach direction in Object local space (vector from pre-contact point toward `localPosition`) */
  approachDirectionLocal: [number, number, number];
  /** Pre-contact standoff distance along `-approachDirectionLocal` before closing fingers (meters) */
  preContactOffsetM: number;
  /** Required finger-to-thumb aperture span in meters (compared against `AvatarInteractionProfile.maxHandApertureM`) */
  apertureSpanM: number;
  /** Optional local thumb target in Object space (used for Gamepad joysticks/buttons or precision pinch) */
  thumbTargetLocal?: [number, number, number];
  /** Optional custom base finger curl profile before iterative BVH/OBB surface adaptation */
  baseFingerCurl?: FingerCurlProfile;
  /** Quality score in [0..1] when ranked among candidates */
  qualityScore: number;
}

export interface UsageAnchorSpec {
  action: InteractionActionId;
  label: string;
  referenceFrame: "head" | "chest" | "world_desk" | "inter_avatar_mid";
  /** Offset in reference frame (meters) */
  offsetM: [number, number, number];
  /** Desired object local axis that should point toward the avatar's head/eyes/ear during use */
  objectFunctionalAxisLocal: [number, number, number];
  /** Desired target direction in reference frame for `objectFunctionalAxisLocal` */
  targetFunctionalDirRef: [number, number, number];
  /** Secondary object local up axis for full 3D orientation lock during use */
  objectUpAxisLocal: [number, number, number];
  targetUpDirRef: [number, number, number];
}

export interface DiscreteKeyZoneSpec {
  keyId: string;
  handSide: HandSide;
  finger: "thumb" | "index" | "middle" | "ring" | "little";
  localOffsetFromDeckCenter: [number, number, number];
  strokeDepthM: number;
}

export interface InteractableObjectProfile {
  schemaVersion: "2.0.0";
  objectId: string;
  label: string;
  geometricFamily: ObjectGeometricFamily;
  /** Bounding dimensions `[widthX, heightY, lengthZ]` in meters */
  dimensionsM: [number, number, number];
  massKg: number;
  isThinMesh: boolean;
  thinThicknessM?: number;
  defaultRestWorldPos: [number, number, number];
  defaultRestWorldEulerRad: [number, number, number];
  supportedActions: InteractionActionId[];
  defaultAction: InteractionActionId;
  graspAnchors: GraspAnchorSpec[];
  usageAnchors: UsageAnchorSpec[];
  contactRegions: ContactRegionBoxLocal[];
  discreteKeyZones?: DiscreteKeyZoneSpec[];
  /** Optional handle torus/loop center and radius in object local space (for `cylinder_mug`) */
  handleSpecLocal?: {
    centerLocal: [number, number, number];
    outerRadiusM: number;
    tubeRadiusM: number;
  };
}

export interface SurfaceQueryPointResult {
  closestPointWorld: THREE.Vector3;
  normalWorld: THREE.Vector3;
  signedDistanceM: number;
  isPenetrating: boolean;
  penetrationDepthM: number;
  inForbiddenRegion: boolean;
}

export interface GraspCandidateEvaluation {
  candidate: GraspAnchorSpec;
  feasible: boolean;
  score: number;
  warnings: string[];
  failureCode?:
    | "OUT_OF_REACH"
    | "OBJECT_TOO_LARGE_FOR_HAND"
    | "INCOMPLETE_PROFILE"
    | "FORBIDDEN_CONTACT_ZONE"
    | "HAND_SIDE_UNSUPPORTED"
    | null;
}

export interface PluggableGraspGeneratorInput {
  objectProfile: InteractableObjectProfile;
  action: InteractionActionId;
  handSide: HandSide;
  maxHandApertureM: number;
  armReachM: number;
  shoulderToObjectDistanceM?: number;
}

export interface PluggableGraspGenerator {
  readonly generatorId: string;
  readonly description: string;
  computeCandidates(input: PluggableGraspGeneratorInput): GraspCandidateEvaluation[];
}

// ============================================================================
// BASE PARAMETRIC FINGER CURL TEMPLATES FOR THE 4 GRIP FAMILIES
// ============================================================================

export const GRIP_FAMILY_TEMPLATES: Record<GripPoseFamily, FingerCurlProfile> = {
  pinch: {
    index: [0.58, 0.78, 0.48],
    middle: [0.46, 0.58, 0.36],
    ring: [0.38, 0.48, 0.28],
    little: [0.34, 0.42, 0.24],
    thumbOpposition: 0.64,
    thumbFlexion: [0.38, 0.52, 0.44],
    spread: [0.03, 0.01, -0.02, -0.04],
  },
  power_wrap: {
    index: [0.68, 0.88, 0.56],
    middle: [0.72, 0.92, 0.60],
    ring: [0.74, 0.94, 0.60],
    little: [0.70, 0.88, 0.54],
    thumbOpposition: 0.56,
    thumbFlexion: [0.32, 0.48, 0.38],
    spread: [0.04, 0.01, -0.02, -0.05],
  },
  lateral_side: {
    index: [0.62, 0.82, 0.52],
    middle: [0.66, 0.86, 0.54],
    ring: [0.68, 0.88, 0.56],
    little: [0.64, 0.82, 0.50],
    thumbOpposition: 0.48,
    thumbFlexion: [0.28, 0.44, 0.34],
    spread: [0.05, 0.02, -0.01, -0.04],
  },
  handle_hook: {
    index: [0.82, 1.08, 0.72],
    middle: [0.86, 1.12, 0.76],
    ring: [0.86, 1.10, 0.74],
    little: [0.78, 0.98, 0.64],
    thumbOpposition: 0.42,
    thumbFlexion: [0.24, 0.36, 0.28],
    spread: [0.01, 0.0, -0.01, -0.02],
  },
  surface_press: {
    index: [0.16, 0.22, 0.12],
    middle: [0.88, 1.04, 0.68],
    ring: [0.92, 1.08, 0.72],
    little: [0.94, 1.08, 0.72],
    thumbOpposition: 0.38,
    thumbFlexion: [0.32, 0.44, 0.30],
    spread: [0.02, 0.0, -0.02, -0.03],
  },
  keystroke: {
    index: [0.44, 0.62, 0.36],
    middle: [0.46, 0.64, 0.38],
    ring: [0.48, 0.64, 0.38],
    little: [0.50, 0.62, 0.36],
    thumbOpposition: 0.28,
    thumbFlexion: [0.22, 0.30, 0.20],
    spread: [0.04, 0.01, -0.02, -0.04],
  },
};

// ============================================================================
// BUILT-IN DECLARATIVE OBJECT PROFILES
// ============================================================================

export const BUILTIN_OBJECT_PROFILES: Record<string, InteractableObjectProfile> = {
  smartphone: {
    schemaVersion: "2.0.0",
    objectId: "smartphone",
    label: "Smartphone (76×12×152 mm)",
    geometricFamily: "box_slab",
    dimensionsM: [0.076, 0.012, 0.152],
    massKg: 0.185,
    isThinMesh: false,
    defaultRestWorldPos: [0.35, 0.756, -1.0],
    defaultRestWorldEulerRad: [0, 0.15, 0],
    supportedActions: ["call_ear", "text_view", "film_camera"],
    defaultAction: "call_ear",
    graspAnchors: [
      {
        id: "phone_call_right_wrap",
        label: "Prise appel oreille droite (Power Wrap)",
        action: "call_ear",
        handSide: "right",
        role: "primary",
        gripFamily: "power_wrap",
        // Placed on top/lateral surface (+Y on desk) so palm approaches from above (-Y normal) without supine twist
        localPosition: [0.0, 0.004, 0.008],
        localDistalAxis: [0.0, 0.0, -1.0],
        localPalmNormal: [0.0, -1.0, 0.0],
        approachDirectionLocal: [0.0, -1.0, 0.0],
        preContactOffsetM: 0.045,
        apertureSpanM: 0.076,
        baseFingerCurl: GRIP_FAMILY_TEMPLATES.power_wrap,
        qualityScore: 0.96,
      },
      {
        id: "phone_text_right_lateral",
        label: "Prise lecture écran / SMS (Lateral Side + Pouce écran)",
        action: "text_view",
        handSide: "right",
        role: "primary",
        gripFamily: "lateral_side",
        localPosition: [0.006, 0.004, 0.018],
        localDistalAxis: [-0.25, 0.0, -0.968],
        localPalmNormal: [-0.18, -0.983, 0.0],
        approachDirectionLocal: [0.2, -0.98, 0.0],
        preContactOffsetM: 0.045,
        apertureSpanM: 0.076,
        thumbTargetLocal: [0.012, 0.007, 0.015],
        baseFingerCurl: GRIP_FAMILY_TEMPLATES.lateral_side,
        qualityScore: 0.93,
      },
      {
        id: "phone_camera_right_pinch",
        label: "Prise caméra / visée horizontale (Pinch Latéral)",
        action: "film_camera",
        handSide: "right",
        role: "primary",
        gripFamily: "pinch",
        localPosition: [0.022, 0.004, 0.035],
        localDistalAxis: [-1.0, 0.0, 0.0],
        localPalmNormal: [0.0, -1.0, 0.0],
        approachDirectionLocal: [0.707, -0.707, 0.0],
        preContactOffsetM: 0.045,
        apertureSpanM: 0.048,
        baseFingerCurl: GRIP_FAMILY_TEMPLATES.pinch,
        qualityScore: 0.89,
      },
    ],
    usageAnchors: [
      {
        action: "call_ear",
        label: "Oreille droite (Appel téléphonique)",
        referenceFrame: "head",
        offsetM: [-0.155, 0.012, 0.025],
        objectFunctionalAxisLocal: [0, -1, 0], // Acoustic face (-Y opposite palm) faces inward toward right ear
        targetFunctionalDirRef: [1, 0, 0],
        objectUpAxisLocal: [0, 0, -1], // Top earpiece (-Z) points upward/forward along temple
        targetUpDirRef: [0, 0.88, 0.47],
      },
      {
        action: "text_view",
        label: "Lecture écran devant le buste",
        referenceFrame: "chest",
        offsetM: [-0.08, 0.06, 0.34],
        objectFunctionalAxisLocal: [0, -1, 0],
        targetFunctionalDirRef: [0, 0.42, -0.91],
        objectUpAxisLocal: [0, 0, -1],
        targetUpDirRef: [0, 0.91, 0.42],
      },
      {
        action: "film_camera",
        label: "Visée photo/vidéo à hauteur des yeux",
        referenceFrame: "head",
        offsetM: [-0.04, -0.04, 0.36],
        objectFunctionalAxisLocal: [0, -1, 0],
        targetFunctionalDirRef: [0, 0, 1],
        objectUpAxisLocal: [1, 0, 0], // Landscape orientation
        targetUpDirRef: [0, 1, 0],
      },
    ],
    contactRegions: [
      {
        id: "phone_chassis_sides",
        label: "Tranches latérales et dos du téléphone",
        minLocal: [-0.040, -0.008, -0.078],
        maxLocal: [0.040, 0.004, 0.078],
        kind: "allowed",
      },
      {
        id: "phone_camera_lens",
        label: "Optique caméra arrière supérieure",
        minLocal: [-0.036, -0.008, -0.074],
        maxLocal: [-0.010, -0.005, -0.042],
        kind: "forbidden",
        reason: "Ne pas occulter l'objectif caméra avec les doigts",
      },
    ],
  },

  smartphone_xl: {
    schemaVersion: "2.0.0",
    objectId: "smartphone_xl",
    label: "Phablette XL (96×15×178 mm — Variation Dimensions)",
    geometricFamily: "box_slab",
    dimensionsM: [0.096, 0.015, 0.178],
    massKg: 0.265,
    isThinMesh: false,
    defaultRestWorldPos: [0.35, 0.7575, -1.0],
    defaultRestWorldEulerRad: [0, 0.15, 0],
    supportedActions: ["call_ear", "text_view", "film_camera"],
    defaultAction: "call_ear",
    graspAnchors: [
      {
        id: "phone_xl_call_right_wrap",
        label: "Prise large Phablette XL (Power Wrap adapté)",
        action: "call_ear",
        handSide: "right",
        role: "primary",
        gripFamily: "power_wrap",
        localPosition: [0.0, 0.005, 0.010],
        localDistalAxis: [0.0, 0.0, -1.0],
        localPalmNormal: [0.0, -1.0, 0.0],
        approachDirectionLocal: [0.0, -1.0, 0.0],
        preContactOffsetM: 0.050,
        apertureSpanM: 0.096,
        baseFingerCurl: {
          // Wider object -> Automatically reduced finger flexion so phalanges wrap 96mm width without penetrating!
          index: [0.52, 0.68, 0.42],
          middle: [0.55, 0.72, 0.44],
          ring: [0.56, 0.74, 0.44],
          little: [0.52, 0.68, 0.40],
          thumbOpposition: 0.46,
          thumbFlexion: [0.24, 0.36, 0.28],
          spread: [0.05, 0.02, -0.02, -0.05],
        },
        qualityScore: 0.91,
      },
    ],
    usageAnchors: [
      {
        action: "call_ear",
        label: "Oreille droite",
        referenceFrame: "head",
        offsetM: [-0.160, 0.012, 0.025],
        objectFunctionalAxisLocal: [0, -1, 0],
        targetFunctionalDirRef: [1, 0, 0],
        objectUpAxisLocal: [0, 0, -1],
        targetUpDirRef: [0, 0.88, 0.47],
      },
    ],
    contactRegions: [],
  },

  mug: {
    schemaVersion: "2.0.0",
    objectId: "mug",
    label: "Tasse / Mug avec anse (Ø84×98 mm)",
    geometricFamily: "cylinder_mug",
    dimensionsM: [0.084, 0.098, 0.114],
    massKg: 0.32,
    isThinMesh: false,
    defaultRestWorldPos: [-0.36, 0.799, -0.96],
    defaultRestWorldEulerRad: [0, 0.35, 0],
    supportedActions: ["drink_handle", "carry_body"],
    defaultAction: "drink_handle",
    handleSpecLocal: {
      centerLocal: [0.054, 0.0, 0.0],
      outerRadiusM: 0.030,
      tubeRadiusM: 0.0065,
    },
    graspAnchors: [
      {
        id: "mug_handle_right_hook",
        label: "Prise par l'anse latérale (+X) pour boire (Handle Hook)",
        action: "drink_handle",
        handSide: "right",
        role: "primary",
        gripFamily: "handle_hook",
        // Anchor on the outer handle loop (+X = +0.060m) with palm normal facing -X toward the mug body
        localPosition: [0.058, 0.002, 0.0],
        localDistalAxis: [0.0, 0.0, -1.0],
        localPalmNormal: [-1.0, 0.0, 0.0],
        approachDirectionLocal: [-1.0, 0.0, 0.0],
        preContactOffsetM: 0.050,
        apertureSpanM: 0.036,
        baseFingerCurl: GRIP_FAMILY_TEMPLATES.handle_hook,
        qualityScore: 0.97,
      },
      {
        id: "mug_body_right_wrap",
        label: "Prise cylindrique par le corps de la tasse (Power Wrap)",
        action: "carry_body",
        handSide: "right",
        role: "primary",
        gripFamily: "power_wrap",
        // Anchor on the cylindrical side opposite the handle (-X = -0.042m)
        localPosition: [-0.040, 0.0, 0.0],
        localDistalAxis: [0.0, 0.0, -1.0],
        localPalmNormal: [1.0, 0.0, 0.0],
        approachDirectionLocal: [1.0, 0.0, 0.0],
        preContactOffsetM: 0.050,
        apertureSpanM: 0.084,
        baseFingerCurl: {
          index: [0.58, 0.74, 0.46],
          middle: [0.62, 0.78, 0.48],
          ring: [0.62, 0.78, 0.48],
          little: [0.56, 0.72, 0.44],
          thumbOpposition: 0.52,
          thumbFlexion: [0.28, 0.42, 0.32],
          spread: [0.05, 0.02, -0.02, -0.05],
        },
        qualityScore: 0.92,
      },
    ],
    usageAnchors: [
      {
        action: "drink_handle",
        label: "Porter la tasse à la bouche (inclinaison contrôlée)",
        referenceFrame: "head",
        offsetM: [-0.04, -0.085, 0.22],
        objectFunctionalAxisLocal: [0, 1, 0], // Mug top opening (+Y) tilts slightly toward mouth
        targetFunctionalDirRef: [0, 0.86, -0.51],
        objectUpAxisLocal: [-1, 0, 0], // -X opposite of +X handle -> points toward avatarLeft (+X in qAvatarWorld) so +X handle faces right hand!
        targetUpDirRef: [1, 0, 0],
      },
      {
        action: "carry_body",
        label: "Transport vertical stable devant le buste",
        referenceFrame: "chest",
        offsetM: [-0.14, 0.02, 0.30],
        objectFunctionalAxisLocal: [0, 1, 0], // Keep mug strictly upright (+Y = world up)
        targetFunctionalDirRef: [0, 1, 0],
        objectUpAxisLocal: [0, 0, -1],
        targetUpDirRef: [0, 0, 1],
      },
    ],
    contactRegions: [
      {
        id: "mug_interior_hot",
        label: "Cavité intérieure liquide chaud",
        minLocal: [-0.035, 0.015, -0.035],
        maxLocal: [0.035, 0.052, 0.035],
        kind: "forbidden",
        reason: "Zone liquide chaud / ouverture supérieure interdite aux doigts",
      },
      {
        id: "mug_handle_zone",
        label: "Anse ergonomique latérale",
        minLocal: [0.038, -0.035, -0.015],
        maxLocal: [0.082, 0.035, 0.015],
        kind: "allowed",
      },
    ],
  },

  gamepad: {
    schemaVersion: "2.0.0",
    objectId: "gamepad",
    label: "Manette Bimanuelle Gamepad (156×42×102 mm)",
    geometricFamily: "dual_grip_controller",
    dimensionsM: [0.156, 0.042, 0.102],
    massKg: 0.28,
    isThinMesh: false,
    defaultRestWorldPos: [0.12, 0.785, -0.80],
    defaultRestWorldEulerRad: [0.22, 0, 0],
    supportedActions: ["play_two_hands"],
    defaultAction: "play_two_hands",
    graspAnchors: [
      {
        id: "gamepad_left_horn",
        label: "Poignée gauche Gamepad + Stick analogique G",
        action: "play_two_hands",
        handSide: "left",
        role: "primary",
        gripFamily: "power_wrap",
        // Left grip horn exterior surface at x = -0.080m in standard world-aligned local space
        localPosition: [-0.080, 0.014, 0.014],
        localDistalAxis: [0.0, -0.10, -0.995],
        localPalmNormal: [0.78, -0.62, 0.0],
        approachDirectionLocal: [0.78, -0.62, 0.0],
        preContactOffsetM: 0.045,
        apertureSpanM: 0.044,
        thumbTargetLocal: [-0.032, 0.022, 0.008],
        baseFingerCurl: {
          index: [0.42, 0.56, 0.36],
          middle: [0.48, 0.62, 0.40],
          ring: [0.50, 0.64, 0.42],
          little: [0.46, 0.58, 0.38],
          thumbOpposition: 0.34,
          thumbFlexion: [0.18, 0.28, 0.22],
          spread: [0.04, 0.0, -0.02, -0.04],
        },
        qualityScore: 0.98,
      },
      {
        id: "gamepad_right_horn",
        label: "Poignée droite Gamepad + Boutons action D",
        action: "play_two_hands",
        handSide: "right",
        role: "secondary",
        gripFamily: "power_wrap",
        localPosition: [0.080, 0.014, 0.014],
        localDistalAxis: [0.0, -0.10, -0.995],
        localPalmNormal: [-0.78, -0.62, 0.0],
        approachDirectionLocal: [-0.78, -0.62, 0.0],
        preContactOffsetM: 0.045,
        apertureSpanM: 0.044,
        thumbTargetLocal: [0.032, 0.022, -0.006],
        baseFingerCurl: {
          index: [0.42, 0.56, 0.36],
          middle: [0.48, 0.62, 0.40],
          ring: [0.50, 0.64, 0.42],
          little: [0.46, 0.58, 0.38],
          thumbOpposition: 0.34,
          thumbFlexion: [0.18, 0.28, 0.22],
          spread: [0.04, 0.0, -0.02, -0.04],
        },
        qualityScore: 0.98,
      },
    ],
    usageAnchors: [
      {
        action: "play_two_hands",
        label: "Manipulation bimanuelle coordonnée devant le buste",
        referenceFrame: "chest",
        offsetM: [0.0, -0.06, 0.31],
        objectFunctionalAxisLocal: [0, 1, 0],
        targetFunctionalDirRef: [0, 0.82, -0.57],
        objectUpAxisLocal: [0, 0, -1],
        targetUpDirRef: [0, 0.57, 0.82],
      },
    ],
    contactRegions: [],
  },

  sheet: {
    schemaVersion: "2.0.0",
    objectId: "sheet",
    label: "Feuille / Dossier Fin A4 (210×1.8×297 mm — Maillage Mince)",
    geometricFamily: "thin_sheet",
    dimensionsM: [0.210, 0.0018, 0.297],
    massKg: 0.045,
    isThinMesh: true,
    thinThicknessM: 0.0018,
    defaultRestWorldPos: [0.02, 1.02, 0.48],
    defaultRestWorldEulerRad: [0.12, 0.0, 0.0],
    supportedActions: ["handover_transfer", "pick_thin_pinch"],
    defaultAction: "handover_transfer",
    graspAnchors: [
      {
        id: "sheet_donor_right_pinch",
        label: "Prise Donneur (Avatar A) — Bord Droit (-Z/donneur)",
        action: "handover_transfer",
        handSide: "right",
        role: "donor",
        gripFamily: "pinch",
        // Donor holds the -Z / +X corner edge of the sheet, leaving the +Z / -X edge completely free for the receiver!
        localPosition: [0.068, 0.0, -0.085],
        localDistalAxis: [-0.85, 0.0, 0.52],
        localPalmNormal: [0.0, -1.0, 0.0],
        approachDirectionLocal: [-0.707, 0.0, 0.707],
        preContactOffsetM: 0.040,
        apertureSpanM: 0.008,
        baseFingerCurl: {
          // Precision flat pinch: thumb beneath (-Y), index & middle pressing top (+Y) without slicing through the sheet plane!
          index: [0.38, 0.52, 0.28],
          middle: [0.36, 0.48, 0.26],
          ring: [0.28, 0.36, 0.20],
          little: [0.24, 0.30, 0.18],
          thumbOpposition: 0.58,
          thumbFlexion: [0.22, 0.32, 0.24],
          spread: [0.02, 0.0, -0.01, -0.02],
        },
        qualityScore: 0.96,
      },
      {
        id: "sheet_receiver_right_pinch",
        label: "Prise Receveur (Avatar B) — Bord Opposé Libre (+Z/receveur)",
        action: "handover_transfer",
        handSide: "right",
        role: "receiver",
        gripFamily: "pinch",
        // Receiver grasps the opposite edge (+Z = +0.085m, x = -0.068m), 22cm away from donor hand -> zero hand-hand overlap!
        localPosition: [-0.068, 0.0, 0.085],
        localDistalAxis: [0.85, 0.0, -0.52],
        localPalmNormal: [0.0, -1.0, 0.0],
        approachDirectionLocal: [0.707, 0.0, -0.707],
        preContactOffsetM: 0.045,
        apertureSpanM: 0.008,
        baseFingerCurl: {
          index: [0.38, 0.52, 0.28],
          middle: [0.36, 0.48, 0.26],
          ring: [0.28, 0.36, 0.20],
          little: [0.24, 0.30, 0.18],
          thumbOpposition: 0.58,
          thumbFlexion: [0.22, 0.32, 0.24],
          spread: [0.02, 0.0, -0.01, -0.02],
        },
        qualityScore: 0.96,
      },
      {
        id: "sheet_single_pick_pinch",
        label: "Saisie fine latérale d'une feuille posée (Pinch Mince)",
        action: "pick_thin_pinch",
        handSide: "right",
        role: "primary",
        gripFamily: "pinch",
        localPosition: [0.075, 0.0, 0.0],
        localDistalAxis: [-1.0, 0.0, 0.0],
        localPalmNormal: [0.0, -1.0, 0.0],
        approachDirectionLocal: [-1.0, 0.0, 0.0],
        preContactOffsetM: 0.035,
        apertureSpanM: 0.006,
        baseFingerCurl: GRIP_FAMILY_TEMPLATES.pinch,
        qualityScore: 0.94,
      },
    ],
    usageAnchors: [
      {
        action: "handover_transfer",
        label: "Point d'échange inter-personnages (Zone médiane A ↔ B)",
        referenceFrame: "inter_avatar_mid",
        offsetM: [0.0, 1.04, 0.0],
        objectFunctionalAxisLocal: [0, 1, 0],
        targetFunctionalDirRef: [0, 1, 0],
        objectUpAxisLocal: [0, 0, 1],
        targetUpDirRef: [0, 0, 1],
      },
    ],
    contactRegions: [],
  },

  desk_button: {
    schemaVersion: "2.0.0",
    objectId: "desk_button",
    label: "Bouton Poussoir de Bureau (Ø64×28 mm)",
    geometricFamily: "surface_button",
    dimensionsM: [0.064, 0.028, 0.064],
    massKg: 0.15,
    isThinMesh: false,
    defaultRestWorldPos: [-0.28, 0.764, -0.94],
    defaultRestWorldEulerRad: [0, 0, 0],
    supportedActions: ["press_button"],
    defaultAction: "press_button",
    graspAnchors: [
      {
        id: "button_index_press_left",
        label: "Appui index gauche sur dôme du bouton",
        action: "press_button",
        handSide: "left",
        role: "primary",
        gripFamily: "surface_press",
        localPosition: [0.0, 0.016, 0.0],
        localDistalAxis: [0.0, -0.25, -0.968],
        localPalmNormal: [0.0, -1.0, 0.0],
        approachDirectionLocal: [0.0, -1.0, 0.0],
        preContactOffsetM: 0.045,
        apertureSpanM: 0.020,
        baseFingerCurl: GRIP_FAMILY_TEMPLATES.surface_press,
        qualityScore: 0.98,
      },
    ],
    usageAnchors: [],
    contactRegions: [
      {
        id: "button_cap_top",
        label: "Surface supérieure du bouton poussoir",
        minLocal: [-0.024, 0.008, -0.024],
        maxLocal: [0.024, 0.022, 0.024],
        kind: "allowed",
      },
    ],
  },

  laptop_keyboard: {
    schemaVersion: "2.0.0",
    objectId: "laptop_keyboard",
    label: "Clavier d'Ordinateur Portable (Matrice 10 Zones de Frappe)",
    geometricFamily: "keyboard_matrix",
    dimensionsM: [0.310, 0.008, 0.140],
    massKg: 1.45,
    isThinMesh: false,
    defaultRestWorldPos: [0.0, 0.777, -1.05],
    defaultRestWorldEulerRad: [0, 0, 0],
    supportedActions: ["type_discrete_keys"],
    defaultAction: "type_discrete_keys",
    graspAnchors: [
      {
        id: "kb_home_row_left",
        label: "Rangée d'accueil main gauche (Q-S-D-F + Espace)",
        action: "type_discrete_keys",
        handSide: "left",
        role: "primary",
        gripFamily: "keystroke",
        localPosition: [-0.072, 0.010, 0.012],
        localDistalAxis: [0.06, -0.05, -0.997],
        localPalmNormal: [0.08, -0.995, -0.05],
        approachDirectionLocal: [0.0, -1.0, 0.0],
        preContactOffsetM: 0.030,
        apertureSpanM: 0.065,
        baseFingerCurl: GRIP_FAMILY_TEMPLATES.keystroke,
        qualityScore: 0.97,
      },
      {
        id: "kb_home_row_right",
        label: "Rangée d'accueil main droite (J-K-L-M + Espace)",
        action: "type_discrete_keys",
        handSide: "right",
        role: "secondary",
        gripFamily: "keystroke",
        localPosition: [0.072, 0.010, 0.012],
        localDistalAxis: [-0.06, -0.05, -0.997],
        localPalmNormal: [-0.08, -0.995, -0.05],
        approachDirectionLocal: [0.0, -1.0, 0.0],
        preContactOffsetM: 0.030,
        apertureSpanM: 0.065,
        baseFingerCurl: GRIP_FAMILY_TEMPLATES.keystroke,
        qualityScore: 0.97,
      },
    ],
    usageAnchors: [],
    contactRegions: [],
    discreteKeyZones: [
      { keyId: "Key_A", handSide: "left", finger: "little", localOffsetFromDeckCenter: [-0.112, 0.004, -0.008], strokeDepthM: 0.0035 },
      { keyId: "Key_S", handSide: "left", finger: "ring", localOffsetFromDeckCenter: [-0.092, 0.004, -0.004], strokeDepthM: 0.0035 },
      { keyId: "Key_E", handSide: "left", finger: "middle", localOffsetFromDeckCenter: [-0.072, 0.004, -0.022], strokeDepthM: 0.0035 },
      { keyId: "Key_F", handSide: "left", finger: "index", localOffsetFromDeckCenter: [-0.050, 0.004, 0.002], strokeDepthM: 0.0035 },
      { keyId: "Space_L", handSide: "left", finger: "thumb", localOffsetFromDeckCenter: [-0.028, 0.004, 0.038], strokeDepthM: 0.0030 },
      { keyId: "Space_R", handSide: "right", finger: "thumb", localOffsetFromDeckCenter: [0.028, 0.004, 0.038], strokeDepthM: 0.0030 },
      { keyId: "Key_J", handSide: "right", finger: "index", localOffsetFromDeckCenter: [0.050, 0.004, 0.002], strokeDepthM: 0.0035 },
      { keyId: "Key_I", handSide: "right", finger: "middle", localOffsetFromDeckCenter: [0.072, 0.004, -0.022], strokeDepthM: 0.0035 },
      { keyId: "Key_O", handSide: "right", finger: "ring", localOffsetFromDeckCenter: [0.092, 0.004, -0.018], strokeDepthM: 0.0035 },
      { keyId: "Key_Enter", handSide: "right", finger: "little", localOffsetFromDeckCenter: [0.114, 0.004, 0.004], strokeDepthM: 0.0035 },
    ],
  },
};

// ============================================================================
// MESH BVH SURFACE QUERY & THIN-MESH CLEARANCE ENGINE
// ============================================================================

const objectBvhCache = new WeakMap<THREE.BufferGeometry, MeshBVH>();

export function getOrCreateGeometryBvh(geometry: THREE.BufferGeometry): MeshBVH {
  let bvh = objectBvhCache.get(geometry);
  if (!bvh) {
    bvh = new MeshBVH(geometry);
    objectBvhCache.set(geometry, bvh);
  }
  return bvh;
}

/**
 * Query the closest point, outward surface normal, and signed penetration depth of a world point `pointWorld`
 * against an interactable object's mesh/OBB and profile.
 *
 * Crucial design feature (Section 8 / Step 10):
 * - For `isThinMesh = true` (`sheet`), interior signed distance fields (SDF) are degenerate because thickness is ~1.8mm.
 *   We therefore evaluate the point in the sheet's local planar frame `(x, y, z)` and enforce one-sided surface clearance
 *   according to which face (`+Y` top or `-Y` bottom) belongs to the finger vs thumb!
 */
export function queryObjectSurfacePoint(
  pointWorld: THREE.Vector3,
  objectMesh: THREE.Object3D,
  profile: InteractableObjectProfile,
  expectedSideSignY?: 1 | -1,
): SurfaceQueryPointResult {
  objectMesh.updateMatrixWorld(true);
  const invMat = objectMesh.matrixWorld.clone().invert();
  const qWorld = new THREE.Quaternion();
  objectMesh.getWorldQuaternion(qWorld);

  const pLocal = pointWorld.clone().applyMatrix4(invMat);
  const [wx, wy, wz] = profile.dimensionsM;
  const hx = wx * 0.5;
  const hy = wy * 0.5;
  const hz = wz * 0.5;

  // Check if point falls inside a forbidden region
  let inForbiddenRegion = false;
  for (const reg of profile.contactRegions) {
    if (reg.kind !== "forbidden") continue;
    if (
      pLocal.x >= reg.minLocal[0] &&
      pLocal.x <= reg.maxLocal[0] &&
      pLocal.y >= reg.minLocal[1] &&
      pLocal.y <= reg.maxLocal[1] &&
      pLocal.z >= reg.minLocal[2] &&
      pLocal.z <= reg.maxLocal[2]
    ) {
      inForbiddenRegion = true;
      break;
    }
  }

  // Case 1: Thin sheet / planar mesh (`isThinMesh = true`)
  if (profile.isThinMesh) {
    const halfT = (profile.thinThicknessM ?? wy) * 0.5;
    const clampedX = THREE.MathUtils.clamp(pLocal.x, -hx, hx);
    const clampedZ = THREE.MathUtils.clamp(pLocal.z, -hz, hz);
    const inPlanarFootprint = Math.abs(pLocal.x) <= hx + 0.008 && Math.abs(pLocal.z) <= hz + 0.008;

    const sideSign = expectedSideSignY ?? (pLocal.y >= 0 ? 1 : -1);
    const targetSurfaceY = sideSign * halfT;
    const closestLocal = new THREE.Vector3(clampedX, targetSurfaceY, clampedZ);
    const normalLocal = new THREE.Vector3(0, sideSign, 0);

    // If a finger belonging to the top face (+Y) crosses below +halfT (into or through the sheet), it is penetrating!
    const signedVertical = sideSign * (pLocal.y - targetSurfaceY);
    const isPenetrating = inPlanarFootprint && signedVertical < 0;
    const penetrationDepthM = isPenetrating ? -signedVertical : 0;
    const signedDistanceM = inPlanarFootprint
      ? signedVertical
      : pLocal.distanceTo(closestLocal);

    return {
      closestPointWorld: closestLocal.applyMatrix4(objectMesh.matrixWorld),
      normalWorld: normalLocal.applyQuaternion(qWorld).normalize(),
      signedDistanceM,
      isPenetrating,
      penetrationDepthM,
      inForbiddenRegion,
    };
  }

  // Case 1b: upright axisymmetric solid (bottle / can / glass without handle): exact cylinder instead of its bounding box,
  // so grasps rotated about the vertical axis still see a round surface.
  if (isAxisymmetricUprightObject(profile)) {
    const radius = Math.min(wx, wz) * 0.5;
    const rad = Math.hypot(pLocal.x, pLocal.z);
    const dirX = rad > 1e-9 ? pLocal.x / rad : 1;
    const dirZ = rad > 1e-9 ? pLocal.z / rad : 0;
    const inside = rad < radius && Math.abs(pLocal.y) < hy;
    const closest = new THREE.Vector3();
    const normal = new THREE.Vector3();
    let signedDistance: number;
    let penetration = 0;
    if (inside) {
      const dSide = radius - rad;
      const dCap = hy - Math.abs(pLocal.y);
      if (dSide <= dCap) {
        closest.set(dirX * radius, pLocal.y, dirZ * radius);
        normal.set(dirX, 0, dirZ);
        penetration = dSide;
      } else {
        const sy = pLocal.y >= 0 ? 1 : -1;
        closest.set(pLocal.x, sy * hy, pLocal.z);
        normal.set(0, sy, 0);
        penetration = dCap;
      }
      signedDistance = -penetration;
    } else {
      closest.set(dirX * Math.min(rad, radius), THREE.MathUtils.clamp(pLocal.y, -hy, hy), dirZ * Math.min(rad, radius));
      const delta = pLocal.clone().sub(closest);
      signedDistance = delta.length();
      if (signedDistance > 1e-9) normal.copy(delta).divideScalar(signedDistance);
      else normal.set(dirX, 0, dirZ);
    }
    return {
      closestPointWorld: closest.applyMatrix4(objectMesh.matrixWorld),
      normalWorld: normal.applyQuaternion(qWorld).normalize(),
      signedDistanceM: signedDistance,
      isPenetrating: inside,
      penetrationDepthM: penetration,
      inForbiddenRegion,
    };
  }

  // Case 2: Standard 3D solid OBB / Cylinder + optional MeshBVH refinement
  const dx = Math.abs(pLocal.x) - hx;
  const dy = Math.abs(pLocal.y) - hy;
  const dz = Math.abs(pLocal.z) - hz;

  const isInsideObb = dx < 0 && dy < 0 && dz < 0;
  const closestLocal = new THREE.Vector3(
    THREE.MathUtils.clamp(pLocal.x, -hx, hx),
    THREE.MathUtils.clamp(pLocal.y, -hy, hy),
    THREE.MathUtils.clamp(pLocal.z, -hz, hz),
  );
  const normalLocal = new THREE.Vector3(0, 1, 0);

  let signedDistanceM = 0;
  let penetrationDepthM = 0;

  if (isInsideObb) {
    // Find nearest face to push out along minimum-penetration axis
    if (dx >= dy && dx >= dz) {
      const s = pLocal.x >= 0 ? 1 : -1;
      closestLocal.x = s * hx;
      normalLocal.set(s, 0, 0);
      penetrationDepthM = -dx;
    } else if (dy >= dx && dy >= dz) {
      const s = pLocal.y >= 0 ? 1 : -1;
      closestLocal.y = s * hy;
      normalLocal.set(0, s, 0);
      penetrationDepthM = -dy;
    } else {
      const s = pLocal.z >= 0 ? 1 : -1;
      closestLocal.z = s * hz;
      normalLocal.set(0, 0, s);
      penetrationDepthM = -dz;
    }
    signedDistanceM = -penetrationDepthM;
  } else {
    const outVec = pLocal.clone().sub(closestLocal);
    signedDistanceM = outVec.length();
    if (signedDistanceM > 1e-6) {
      normalLocal.copy(outVec).divideScalar(signedDistanceM);
    }
  }

  // Also refine with Three-Mesh-BVH on the primary child Mesh if present
  let primaryChildMesh: THREE.Mesh | null = null;
  objectMesh.traverse((child) => {
    if (!primaryChildMesh && (child as THREE.Mesh).isMesh) {
      primaryChildMesh = child as THREE.Mesh;
    }
  });
  if (primaryChildMesh && (primaryChildMesh as THREE.Mesh).geometry) {
    const mesh = primaryChildMesh as THREE.Mesh;
    const bvh = getOrCreateGeometryBvh(mesh.geometry);
    const targetHit = { point: new THREE.Vector3(), distance: Infinity, faceIndex: 0 };
    const pInChild = pointWorld.clone().applyMatrix4(mesh.matrixWorld.clone().invert());
    if (bvh.closestPointToPoint(pInChild, targetHit)) {
      // Keep the analytic OBB sign for inside/outside robustness while recording BVH surface proximity
      if (!isInsideObb && targetHit.distance < signedDistanceM) {
        signedDistanceM = targetHit.distance;
      }
    }
  }

  return {
    closestPointWorld: closestLocal.applyMatrix4(objectMesh.matrixWorld),
    normalWorld: normalLocal.applyQuaternion(qWorld).normalize(),
    signedDistanceM,
    isPenetrating: isInsideObb,
    penetrationDepthM,
    inForbiddenRegion,
  };
}

// ============================================================================
// LEVEL 1 EXTENSIBILITY: AUTOMATIC SCALE / DIMENSION ADAPTATION
// ============================================================================

/**
 * Adapt an existing `InteractableObjectProfile` to new dimensions `[newWx, newWy, newWz]` without code changes.
 * Automatically scales anchor offsets and adjusts finger flexion angles so wider objects open the grip
 * and narrower objects close the grip cleanly.
 */
export function adaptObjectProfileToDimensions(
  baseProfile: InteractableObjectProfile,
  newDimensionsM: [number, number, number],
  newObjectId?: string,
  newLabel?: string,
): InteractableObjectProfile {
  const [oldX, oldY, oldZ] = baseProfile.dimensionsM;
  const [newX, newY, newZ] = newDimensionsM;
  const sx = oldX > 1e-4 ? newX / oldX : 1.0;
  const sy = oldY > 1e-4 ? newY / oldY : 1.0;
  const sz = oldZ > 1e-4 ? newZ / oldZ : 1.0;

  // Compute width change delta in meters to adapt finger flexion
  const widthDeltaM = newX - oldX;
  // Every +10mm of object width reduces proximal/intermediate curl by ~0.09 rad so fingers don't pierce the wider sides
  const curlDeltaRad = THREE.MathUtils.clamp(-widthDeltaM * 9.0, -0.42, 0.32);

  const adaptCurl = (curl?: FingerCurlProfile): FingerCurlProfile | undefined => {
    if (!curl) return undefined;
    const adj = (arr: [number, number, number]): [number, number, number] => [
      THREE.MathUtils.clamp(arr[0] + curlDeltaRad, 0.15, 1.35),
      THREE.MathUtils.clamp(arr[1] + curlDeltaRad * 1.1, 0.20, 1.45),
      THREE.MathUtils.clamp(arr[2] + curlDeltaRad * 0.8, 0.12, 1.20),
    ];
    return {
      index: adj(curl.index),
      middle: adj(curl.middle),
      ring: adj(curl.ring),
      little: adj(curl.little),
      thumbOpposition: THREE.MathUtils.clamp(curl.thumbOpposition + curlDeltaRad * 0.5, 0.18, 0.85),
      thumbFlexion: adj(curl.thumbFlexion),
      spread: curl.spread ? [...curl.spread] : undefined,
    };
  };

  return {
    ...structuredClone(baseProfile),
    objectId: newObjectId ?? baseProfile.objectId,
    label: newLabel ?? `${baseProfile.label} (${Math.round(newX * 1000)}×${Math.round(newY * 1000)}×${Math.round(newZ * 1000)}mm)`,
    dimensionsM: [newX, newY, newZ],
    thinThicknessM: baseProfile.isThinMesh ? newY : baseProfile.thinThicknessM,
    graspAnchors: baseProfile.graspAnchors.map((a) => ({
      ...a,
      localPosition: [
        Number((a.localPosition[0] * sx).toFixed(4)),
        Number((a.localPosition[1] * sy).toFixed(4)),
        Number((a.localPosition[2] * sz).toFixed(4)),
      ],
      apertureSpanM: Number((a.apertureSpanM * sx).toFixed(4)),
      baseFingerCurl: adaptCurl(a.baseFingerCurl),
    })),
  };
}

// ============================================================================
// LEVEL 2 EXTENSIBILITY: AUTOMATIC GEOMETRIC / OBB CANDIDATE GRASP ESTIMATOR
// ============================================================================

/**
 * Automatically synthesize and rank candidate grasps from an arbitrary object's dimensions/mesh,
 * geometric family, requested action, and avatar hand capabilities.
 */
export function estimateCandidateGraspsFromGeometry(
  objectProfile: InteractableObjectProfile,
  action: InteractionActionId,
  handSide: HandSide,
  maxHandApertureM: number,
  armReachM: number,
  shoulderToObjectDistanceM = 0.42,
): GraspCandidateEvaluation[] {
  const evaluations: GraspCandidateEvaluation[] = [];

  // Check if profile is incomplete (missing dimensions or zero volume)
  const [wx, wy, wz] = objectProfile.dimensionsM;
  if (!wx || !wy || !wz || wx <= 0 || wy <= 0 || wz <= 0) {
    return [
      {
        candidate: {
          id: "invalid_incomplete_candidate",
          label: "Profil incomplet (dimensions manquantes)",
          action,
          handSide,
          gripFamily: "power_wrap",
          localPosition: [0, 0, 0],
          localDistalAxis: [0, 0, -1],
          localPalmNormal: [0, -1, 0],
          approachDirectionLocal: [0, -1, 0],
          preContactOffsetM: 0.04,
          apertureSpanM: 0.08,
          qualityScore: 0,
        },
        feasible: false,
        score: 0,
        warnings: ["INCOMPLETE_PROFILE: dimensionsM invalides ou nulles."],
        failureCode: "INCOMPLETE_PROFILE",
      },
    ];
  }

  const isOutOfReach = shoulderToObjectDistanceM > armReachM * 1.45;

  // Gather declared anchors matching action (or all anchors if none match action)
  let baseAnchors = objectProfile.graspAnchors.filter(
    (a) => a.action === action && (a.handSide === handSide || action === "play_two_hands"),
  );

  // If no explicit anchors exist in the profile (e.g., newly imported Level-2 object), synthesize them from OBB principal axes!
  if (baseAnchors.length === 0) {
    const minSpan = Math.min(wx, wy, wz);
    const midSpan = [wx, wy, wz].sort((a, b) => a - b)[1];
    const isThin = objectProfile.isThinMesh || minSpan <= 0.004;

    const isUprightCylinder =
      objectProfile.geometricFamily === "cylinder_mug" && !objectProfile.handleSpecLocal && !isThin;
    if (isUprightCylinder) {
      // Bottle / can / glass: wrap the SIDE of the cylinder (palm on the lateral surface, fingers around the circumference),
      // same template as the hand-authored mug body grasp. Right hand on the -x side, left hand on the +x side.
      const sgn = handSide === "right" ? -1 : 1;
      const radius = wx * 0.5;
      baseAnchors = [
        {
          id: `${objectProfile.objectId}_auto_cylinder_wrap_${handSide}`,
          label: `Prise cylindrique auto (diametre ${Math.round(wx * 1000)}mm)`,
          action,
          handSide,
          role: "primary",
          gripFamily: "power_wrap",
          localPosition: [sgn * (radius - 0.004), 0, 0],
          localDistalAxis: [0, 0, -1],
          localPalmNormal: [-sgn, 0, 0],
          approachDirectionLocal: [-sgn, 0, 0],
          preContactOffsetM: 0.05,
          apertureSpanM: wx,
          baseFingerCurl: {
            index: [0.58, 0.74, 0.46],
            middle: [0.62, 0.78, 0.48],
            ring: [0.62, 0.78, 0.48],
            little: [0.56, 0.72, 0.44],
            thumbOpposition: 0.52,
            thumbFlexion: [0.28, 0.42, 0.32],
            spread: [0.05, 0.02, -0.02, -0.05],
          },
          qualityScore: 0.9,
        },
      ];
    } else if (isThin) {
      baseAnchors = [
        {
          id: `${objectProfile.objectId}_auto_thin_pinch_${handSide}`,
          label: `Pinch géométrique auto (${Math.round(minSpan * 1000)}mm)`,
          action,
          handSide,
          role: "primary",
          gripFamily: "pinch",
          localPosition: [handSide === "right" ? wx * 0.35 : -wx * 0.35, 0, 0],
          localDistalAxis: [handSide === "right" ? -1 : 1, 0, 0],
          localPalmNormal: [0, -1, 0],
          approachDirectionLocal: [handSide === "right" ? -1 : 1, 0, 0],
          preContactOffsetM: 0.038,
          apertureSpanM: Math.max(0.005, minSpan * 2.0),
          baseFingerCurl: GRIP_FAMILY_TEMPLATES.pinch,
          qualityScore: 0.90,
        },
      ];
    } else {
      // Synthesize a top/back power wrap along the intermediate span + a side lateral pinch
      const wrapAperture = midSpan;
      const openRatio = THREE.MathUtils.clamp((wrapAperture - 0.065) * 6.5, -0.35, 0.35);
      baseAnchors = [
        {
          id: `${objectProfile.objectId}_auto_obb_wrap_${handSide}`,
          label: `Power Wrap OBB auto (largeur ${Math.round(wrapAperture * 1000)}mm)`,
          action,
          handSide,
          role: "primary",
          gripFamily: "power_wrap",
          localPosition: [0, wy * 0.35, 0],
          localDistalAxis: [0, 0, -1],
          localPalmNormal: [0, -1, 0],
          approachDirectionLocal: [0, -1, 0],
          preContactOffsetM: 0.045,
          apertureSpanM: wrapAperture,
          baseFingerCurl: {
            index: [0.68 - openRatio, 0.88 - openRatio, 0.56 - openRatio * 0.7],
            middle: [0.72 - openRatio, 0.92 - openRatio, 0.60 - openRatio * 0.7],
            ring: [0.74 - openRatio, 0.94 - openRatio, 0.60 - openRatio * 0.7],
            little: [0.70 - openRatio, 0.88 - openRatio, 0.54 - openRatio * 0.7],
            thumbOpposition: 0.54 - openRatio * 0.4,
            thumbFlexion: [0.30, 0.45, 0.35],
            spread: [0.04, 0.01, -0.02, -0.05],
          },
          qualityScore: 0.88,
        },
        {
          id: `${objectProfile.objectId}_auto_obb_lateral_${handSide}`,
          label: `Prise latérale OBB auto`,
          action,
          handSide,
          role: "primary",
          gripFamily: "lateral_side",
          localPosition: [handSide === "right" ? wx * 0.42 : -wx * 0.42, 0, 0],
          localDistalAxis: [0, 0, -1],
          localPalmNormal: [handSide === "right" ? -1 : 1, 0, 0],
          approachDirectionLocal: [handSide === "right" ? -1 : 1, 0, 0],
          preContactOffsetM: 0.045,
          apertureSpanM: minSpan,
          baseFingerCurl: GRIP_FAMILY_TEMPLATES.lateral_side,
          qualityScore: 0.82,
        },
      ];
    }
  }

  for (const cand of baseAnchors) {
    const warnings: string[] = [];
    let feasible = true;
    let failureCode: GraspCandidateEvaluation["failureCode"] = null;
    let score = cand.qualityScore;

    if (objectProfile.isThinMesh) {
      warnings.push("THIN_OPEN_MESH: utilisation du solveur de surface bilatérale (sans SDF intérieur).");
    }

    if (cand.apertureSpanM > maxHandApertureM) {
      feasible = false;
      failureCode = "OBJECT_TOO_LARGE_FOR_HAND";
      score = Math.max(0.05, score - 0.75);
      warnings.push(
        `OBJECT_TOO_LARGE_FOR_HAND: ouverture requise ${(cand.apertureSpanM * 1000).toFixed(1)}mm > capacité main ${(maxHandApertureM * 1000).toFixed(1)}mm.`,
      );
    }

    if (isOutOfReach) {
      feasible = false;
      failureCode = "OUT_OF_REACH";
      score = Math.max(0.05, score - 0.80);
      warnings.push(
        `OUT_OF_REACH: distance épaule→objet ${(shoulderToObjectDistanceM * 1000).toFixed(0)}mm > portée max ${(armReachM * 1.28 * 1000).toFixed(0)}mm.`,
      );
    }

    evaluations.push({
      candidate: cand,
      feasible,
      score: Number(score.toFixed(3)),
      warnings,
      failureCode,
    });
  }

  evaluations.sort((a, b) => b.score - a.score);
  return evaluations;
}

// ============================================================================
// PLUGGABLE GRASP GENERATOR REGISTRY (SECTION 9 & 10)
// ============================================================================

export class HeuristicGeometricGraspGenerator implements PluggableGraspGenerator {
  public readonly generatorId = "heuristic_obb_bvh_v2";
  public readonly description =
    "Générateur géométrique déterministe par boîtes orientées (OBB), normales de surface MeshBVH et gabarits articulés.";

  public computeCandidates(input: PluggableGraspGeneratorInput): GraspCandidateEvaluation[] {
    return estimateCandidateGraspsFromGeometry(
      input.objectProfile,
      input.action,
      input.handSide,
      input.maxHandApertureM,
      input.armReachM,
      input.shoulderToObjectDistanceM,
    );
  }
}

const registeredGenerators = new Map<string, PluggableGraspGenerator>();
const defaultGenerator = new HeuristicGeometricGraspGenerator();
registeredGenerators.set(defaultGenerator.generatorId, defaultGenerator);

export function registerPluggableGraspGenerator(gen: PluggableGraspGenerator): void {
  registeredGenerators.set(gen.generatorId, gen);
}

export function getPluggableGraspGenerator(generatorId = "heuristic_obb_bvh_v2"): PluggableGraspGenerator {
  return registeredGenerators.get(generatorId) ?? defaultGenerator;
}

// ============================================================================
// LEVEL 3 EXTENSIBILITY: RUNTIME PROFILE REGISTRY, ANCHOR EDITING & JSON IO
// ============================================================================

const CUSTOM_OBJECT_PROFILES_STORAGE_KEY = "kimodo_custom_object_profiles_v2";

const activeProfileRegistry: Record<string, InteractableObjectProfile> = structuredClone(
  BUILTIN_OBJECT_PROFILES,
);

const rotY = (v: [number, number, number], yaw: number): [number, number, number] => {
  const c = Math.cos(yaw);
  const sn = Math.sin(yaw);
  return [v[0] * c + v[2] * sn, v[1], -v[0] * sn + v[2] * c];
};

/** True for objects whose grasp may be freely rotated about their vertical axis (upright bottle / can / glass without handle). */
export function isAxisymmetricUprightObject(profile: InteractableObjectProfile): boolean {
  return profile.geometricFamily === "cylinder_mug" && !profile.handleSpecLocal && !profile.isThinMesh;
}

/**
 * Rotate the whole interaction description (grasp anchors + usage axes) about the object's local Y axis.
 * Physically identical for axisymmetric objects; lets the solver put the hand on the side that faces it.
 */
export function rotateProfileAboutLocalY(profile: InteractableObjectProfile, yawRad: number): InteractableObjectProfile {
  if (Math.abs(yawRad) < 1e-6) return profile;
  return {
    ...profile,
    graspAnchors: profile.graspAnchors.map((a) => ({
      ...a,
      localPosition: rotY(a.localPosition, yawRad),
      localDistalAxis: rotY(a.localDistalAxis, yawRad),
      localPalmNormal: rotY(a.localPalmNormal, yawRad),
      approachDirectionLocal: rotY(a.approachDirectionLocal, yawRad),
      thumbTargetLocal: a.thumbTargetLocal ? rotY(a.thumbTargetLocal, yawRad) : undefined,
    })),
    usageAnchors: profile.usageAnchors.map((u) => ({
      ...u,
      objectFunctionalAxisLocal: rotY(u.objectFunctionalAxisLocal, yawRad),
      objectUpAxisLocal: rotY(u.objectUpAxisLocal, yawRad),
    })),
  };
}

const mirrorX = (v: [number, number, number]): [number, number, number] => [-v[0], v[1], v[2]];

/** True when the grasp for `action` is a pure geometric mirror of the opposite hand's grasp (no handle/side-specific feature). */
export function isActionMirrorable(profile: InteractableObjectProfile, action: InteractionActionId): boolean {
  const anchors = profile.graspAnchors.filter((a) => a.action === action);
  return anchors.length > 0 && anchors.every((a) => a.gripFamily !== "handle_hook");
}

/**
 * Left/right hand support: returns a copy of `profile` whose grasp anchors, usage anchors and contact regions are
 * reflected across the object's local x = 0 plane (and the avatar's sagittal plane for usage targets), so a
 * grasp authored for the right hand becomes the exact mirror image for `targetSide`. Mirror-symmetric objects only
 * (see `isActionMirrorable`); the caller must refuse handed grasps (e.g. a mug handle) instead.
 */
export function mirrorProfileForHand(profile: InteractableObjectProfile, targetSide: HandSide): InteractableObjectProfile {
  const needsMirror = profile.graspAnchors.some((a) => a.handSide !== targetSide);
  if (!needsMirror) return profile;
  return {
    ...profile,
    graspAnchors: profile.graspAnchors.map((a) =>
      a.handSide === targetSide
        ? a
        : {
            ...a,
            id: `${a.id}__mirror_${targetSide}`,
            handSide: targetSide,
            localPosition: mirrorX(a.localPosition),
            localDistalAxis: mirrorX(a.localDistalAxis),
            localPalmNormal: mirrorX(a.localPalmNormal),
            approachDirectionLocal: mirrorX(a.approachDirectionLocal),
            thumbTargetLocal: a.thumbTargetLocal ? mirrorX(a.thumbTargetLocal) : undefined,
          },
    ),
    usageAnchors: profile.usageAnchors.map((u) => ({
      ...u,
      offsetM: mirrorX(u.offsetM),
      objectFunctionalAxisLocal: mirrorX(u.objectFunctionalAxisLocal),
      objectUpAxisLocal: mirrorX(u.objectUpAxisLocal),
      targetFunctionalDirRef: mirrorX(u.targetFunctionalDirRef),
      targetUpDirRef: mirrorX(u.targetUpDirRef),
    })),
    contactRegions: profile.contactRegions.map((r) => ({
      ...r,
      minLocal: [-r.maxLocal[0], r.minLocal[1], r.minLocal[2]],
      maxLocal: [-r.minLocal[0], r.maxLocal[1], r.maxLocal[2]],
    })),
  };
}

export function getInteractableObjectProfile(objectId: string): InteractableObjectProfile | null {
  return activeProfileRegistry[objectId] ?? null;
}

export function listInteractableObjectProfiles(): InteractableObjectProfile[] {
  return Object.values(activeProfileRegistry);
}

export function upsertInteractableObjectProfile(profile: InteractableObjectProfile, persist = true): void {
  activeProfileRegistry[profile.objectId] = structuredClone(profile);
  if (persist && typeof window !== "undefined" && window.localStorage) {
    try {
      const storedRaw = window.localStorage.getItem(CUSTOM_OBJECT_PROFILES_STORAGE_KEY);
      const map: Record<string, InteractableObjectProfile> = storedRaw ? JSON.parse(storedRaw) : {};
      map[profile.objectId] = activeProfileRegistry[profile.objectId];
      window.localStorage.setItem(CUSTOM_OBJECT_PROFILES_STORAGE_KEY, JSON.stringify(map));
    } catch {
      // ignore storage errors
    }
  }
}

export function loadPersistedCustomObjectProfiles(): void {
  if (typeof window === "undefined" || !window.localStorage) return;
  try {
    const raw = window.localStorage.getItem(CUSTOM_OBJECT_PROFILES_STORAGE_KEY);
    if (!raw) return;
    const map = JSON.parse(raw) as Record<string, InteractableObjectProfile>;
    for (const [id, prof] of Object.entries(map)) {
      if (prof && prof.schemaVersion === "2.0.0" && prof.objectId) {
        activeProfileRegistry[id] = prof;
      }
    }
  } catch {
    // ignore
  }
}

export function resetObjectProfileToBuiltin(objectId: string): InteractableObjectProfile | null {
  if (BUILTIN_OBJECT_PROFILES[objectId]) {
    activeProfileRegistry[objectId] = structuredClone(BUILTIN_OBJECT_PROFILES[objectId]);
    return activeProfileRegistry[objectId];
  }
  return null;
}

export function exportObjectProfileToJson(objectId: string): string {
  const prof = getInteractableObjectProfile(objectId);
  if (!prof) {
    throw new Error(`Profil d'objet introuvable: ${objectId}`);
  }
  return JSON.stringify(prof, null, 2);
}

export function importObjectProfileFromJson(jsonText: string, persist = true): InteractableObjectProfile {
  const parsed = JSON.parse(jsonText) as InteractableObjectProfile;
  if (!parsed || typeof parsed.objectId !== "string" || !Array.isArray(parsed.dimensionsM)) {
    throw new Error("Format JSON InteractableObjectProfile invalide (objectId et dimensionsM requis).");
  }
  parsed.schemaVersion = "2.0.0";
  if (!Array.isArray(parsed.defaultRestWorldPos)) {
    parsed.defaultRestWorldPos = [0.18, 0.78, -0.88];
  }
  if (!Array.isArray(parsed.defaultRestWorldEulerRad)) {
    parsed.defaultRestWorldEulerRad = [0, 0.15, 0];
  }
  if (!Array.isArray(parsed.usageAnchors) || parsed.usageAnchors.length === 0) {
    parsed.usageAnchors = structuredClone(BUILTIN_OBJECT_PROFILES.smartphone.usageAnchors);
  }
  if (!Array.isArray(parsed.contactRegions)) {
    parsed.contactRegions = [];
  }
  // If imported profile has no graspAnchors yet, synthesize default candidates via Level-2 estimator!
  if (!Array.isArray(parsed.graspAnchors) || parsed.graspAnchors.length === 0) {
    const defaultAct = parsed.defaultAction || "call_ear";
    const evals = estimateCandidateGraspsFromGeometry(parsed, defaultAct, "right", 0.14, 0.55, 0.38);
    parsed.graspAnchors = evals.map((e) => e.candidate);
  }
  upsertInteractableObjectProfile(parsed, persist);
  return parsed;
}
