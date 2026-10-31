/**
 * Adapter & Anchor Extractor for `slop-newyork` Studio Sets and Case 32 (`rennrat-house-1-interior`).
 *
 * Bridges the `kimodo-vrm-studio` interaction solver (`InteractionSession`) with `slop-newyork`:
 * 1. Works identically on Polyfork 31-bone Mixamo rigs (`front-desk-clerk-99f0c2.glb`, `student-in-a-hoodie-7c8223.glb`,
 *    `teen-player-37865e.glb`) AND VRM 0.0 / 1.0 avatars (`Seed-san.vrm`, `Twist.vrm`).
 * 2. Provides native profiles matching `slop-newyork`'s procedural props (`makeProp("smartphone")`, `makeProp("controller")`,
 *    `makeProp("keyboard")`) in `studio/runtime/interactions.mjs`.
 * 3. Extracts structured 3D attachment points (`surface`, `sit`, `sleep`, `doorway`, `sidewalk`) from any populated
 *    `slop-newyork` set (`rennrat-house-1`, `rennrat-house-2`, `herytstory-house-1`, `herytstory-house-2`,
 *    `shared-school`, `shared-clinic`, `shared-police`, `shared-reception`) so characters and everyday objects can be placed
 *    automatically on tables, desks, counters, chairs, beds, and sidewalks (`trottoirs`).
 */

import * as THREE from "three";
import {
  GRIP_FAMILY_TEMPLATES,
  type InteractableObjectProfile,
  upsertInteractableObjectProfile,
} from "./interactableObjectProfile";
import {
  type AvatarInput,
  type HandSide,
  type InteractionResult,
  InteractionSession,
  STANDARD_TIMING_WINDOW,
} from "./interactionApi";
import type { FsmTimingWindow } from "./interactionStateMachine";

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
      objectFunctionalAxisLocal: [0, 0, 1], // Screen (+Z) faces inward toward right ear (+X in avatar basis)
      targetFunctionalDirRef: [1, 0, 0],
      objectUpAxisLocal: [0, 1, 0], // Top earpiece (+Y) points upward/forward along temple
      targetUpDirRef: [0, 0.88, 0.47],
    },
    {
      action: "text_view",
      label: "Lecture écran devant le buste (Réaction choc frame 106)",
      referenceFrame: "chest",
      offsetM: [-0.08, 0.14, 0.32],
      objectFunctionalAxisLocal: [0, 0, 1], // Screen (+Z) faces back/up toward avatar's eyes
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

// Register so callers can pass `profile: "slop_smartphone"` by name
upsertInteractableObjectProfile(SLOP_SMARTPHONE_PROFILE, false);

/**
 * Build the procedural `smartphone` prop exactly as `makeProp("smartphone")` in `slop-newyork/studio/runtime/interactions.mjs`.
 */
export function createSlopSmartphoneProp(): THREE.Group {
  const g = new THREE.Group();
  g.name = "smartphone";
  const addBox = (size: [number, number, number], pos: [number, number, number], color: number) => {
    const m = new THREE.Mesh(
      new THREE.BoxGeometry(...size),
      new THREE.MeshStandardMaterial({ color, roughness: 0.65 }),
    );
    m.position.fromArray(pos);
    g.add(m);
  };
  addBox([0.074, 0.15, 0.012], [0, 0, 0], 0xbac4ce);
  addBox([0.065, 0.132, 0.003], [0, 0, 0.008], 0x111c27);
  addBox([0.025, 0.004, 0.003], [0, 0.061, 0.011], 0x516477);
  const cam = new THREE.Mesh(
    new THREE.SphereGeometry(0.006, 12, 8),
    new THREE.MeshStandardMaterial({ color: 0x20252a }),
  );
  cam.position.set(0.023, 0.056, -0.009);
  g.add(cam);
  return g;
}

/**
 * Furniture asset IDs in `slop-newyork` (`js/studio-assets.js` & `js/studio-dressing.js`) that provide horizontal
 * support surfaces for placing everyday objects (`smartphone`, `mug`, `controller`, `keyboard`, `mouse`, `book`, etc.).
 */
export const STUDIO_SURFACE_ASSETS: Record<
  string,
  { kind: "desk" | "coffee_table" | "dining_table" | "bedside" | "counter" | "media_unit"; standOffsetZ: number }
> = {
  "office-desk-021eb3": { kind: "desk", standOffsetZ: 0.72 },
  "teacher-s-desk-381eeb": { kind: "desk", standOffsetZ: 0.72 },
  "pupil-table-1eebd1": { kind: "desk", standOffsetZ: 0.62 },
  "reception-desk-3d6913": { kind: "desk", standOffsetZ: 0.78 },
  "coffee-table-acc698": { kind: "coffee_table", standOffsetZ: 0.58 },
  "dining-table-7af83a": { kind: "dining_table", standOffsetZ: 0.75 },
  "folding-dining-table-7b68ce": { kind: "dining_table", standOffsetZ: 0.75 },
  "bedside-table-740c6b": { kind: "bedside", standOffsetZ: 0.55 },
  "kitchen-island-47f4c8": { kind: "counter", standOffsetZ: 0.68 },
  "base-cabinet-run-71d050": { kind: "counter", standOffsetZ: 0.65 },
  "servery-counter-3afbb9": { kind: "counter", standOffsetZ: 0.72 },
  "low-media-unit-645e61": { kind: "media_unit", standOffsetZ: 0.60 },
  "sideboard-dd343b": { kind: "counter", standOffsetZ: 0.62 },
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
  /** Existing sit/sleep posture anchors from `set.anchors` */
  postureAnchors: Array<{
    id: string;
    action: "sit" | "sleep";
    position: [number, number, number];
    heading: number;
  }>;
  /** Automatically extracted horizontal tabletop/counter anchors for placing objects and characters */
  surfaceAnchors: StudioSurfaceAnchor[];
  /** Exterior navigation anchors (front entrance, private lane, North/South sidewalks `trottoirs`) */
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

    // Find containing room in set-local coordinates
    const lx = child.position.x;
    const lz = child.position.z;
    const room = set.rooms?.find((r) => lx >= r.x0 && lx <= r.x1 && lz >= r.z0 && lz <= r.z1);

    // Character stands on the front side of the furniture (transformed by furniture + set rotation)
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

/**
 * Timing window where the object is ALREADY held in the hand at frame 0 (matching `resolve32.mjs` line 271:
 * "Entry-state props are held from frame zero. No invented pickup preceding the story").
 */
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
  /**
   * "entry_held": phone is already held at the right ear from frame 0 (`resolve32.mjs` contract).
   * "pickup_from_table": avatar picks up the phone from `restPosition` and brings it to the right ear.
   * "call_then_shock_view": holds phone at ear for frames `0..90`, then lowers slightly in front of face at frame `106..186` (`shock`).
   */
  mode?: "entry_held" | "pickup_from_table" | "call_then_shock_view";
  /** World position of the phone when on a table (used in `pickup_from_table` or as fallback reference) */
  restPosition?: THREE.Vector3;
  restQuaternion?: THREE.Quaternion;
  hand?: HandSide;
}

/**
 * Solve a frame of Case 32 Scene 1 (Sarah's smartphone interaction in `rennrat-house-1-interior`)
 * on EITHER a Polyfork rig (`front-desk-clerk-99f0c2.glb`) OR a VRM avatar (`Twist.vrm` / `Seed-san.vrm`).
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

  // Default reachable rest position in front of the avatar if none is provided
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

  // In Case 32 Scene 1 (`resolve32.mjs` lines 111-119):
  // - Frames 0..90: Sarah listens at the phone (`call_ear`)
  // - Frames 106..186: `shock` reaction (can either stay `call_ear` or switch to `text_view` in `call_then_shock_view`)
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
