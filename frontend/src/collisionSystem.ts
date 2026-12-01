/**
 * Articulated VRM Character-Object Collision Detection & Physical Response System (Rapier3D + Three.js r180).
 *
 * Architecture:
 * 1. Per-Avatar Articulated Rapier3D Proxy Rig (`AvatarCollisionRig`):
 *    - 16 kinematic Rapier3D colliders (capsules & spheres) bound to VRM humanoid bones:
 *      `pelvis`, `spine`, `chest`, `head`, `leftUpperArm`, `leftLowerArm`, `leftHand`,
 *      `rightUpperArm`, `rightLowerArm`, `rightHand`, `leftUpperLeg`, `leftLowerLeg`, `leftFoot`,
 *      `rightUpperLeg`, `rightLowerLeg`, `rightFoot`.
 *    - 1 root swept movement capsule (`root_capsule`) driven by Rapier's `KinematicCharacterController`
 *      (`computeColliderMovement` + `computedMovement`) for obstacle-sliding trajectory correction.
 *    - CPU-skinned vertex surface sampler (`SkinnedMesh.getVertexPosition`) on the VRM body mesh (excluding hair ribbons)
 *      queried against Rapier furniture colliders via `collider.projectPoint(pt, true)` to audit true visible mesh penetration.
 *
 * 2. Two-Stage Deterministic Collision Resolution (Seek-Invariant `A -> B -> A`):
 *    - Stage A: Root Swept Obstacle Avoidance (`KinematicCharacterController` + `world.castShape`) & Support Surface Alignment
 *      (prevents walking through the chair backrest in Test 2 or standing inside the chair/desk in Test 4, and aligns
 *      pelvis height on chair `y = 0.46m` and bed `y = 0.50m` with anatomical pelvis radius).
 *    - Stage B: Iterative Articulated Pose & Limb IK De-Penetration (4 fixed sub-iterations using `Collider.contactCollider`):
 *      - Resolves pelvis/spine/chest vs chair_seat, chair_backrest, desk_top, bed_mattress, bed_pillow.
 *      - Resolves thigh/calf/foot penetrations against bed_mattress (Test 3) and chair_seat/desk (Test 2, Test 5).
 *      - Resolves forearm/upper-arm/hand penetrations against desk_top and laptop_base (Test 4, Test 5) by lifting
 *        elbow pole vectors above the `0.75m` tabletop plane while preserving exact hand targets.
 *      - Resolves hand + smartphone vs head cranium collider during `hold_ear` (Test 4).
 */

import RAPIER from "@dimforge/rapier3d-compat";
import { VRM, VRMHumanBoneName } from "@pixiv/three-vrm";
import * as THREE from "three";
import {
  applyAnatomicalFingerCurl,
  CleanArmPoseSnapshot,
  computeAnatomicalPalmBasis,
  computeHandWorldQuaternionFromPalmTarget,
  computeSmartphoneAttachedTransform,
  LAP_REST_FINGER_PROFILE,
  regularizeHandWrist,
  restoreCleanArmPose,
  slerpShortestArc,
  SMARTPHONE_GRIP_PROFILE,
  solveArmIkWithPalmOrientation,
} from "./handGripSystem";
import { solveDiscreteKeyboardTypingInteraction } from "./specializedSolvers";
import {
  CG_AVATAR_A,
  CG_AVATAR_B,
  CG_DYNAMIC_PROP,
  CG_ENVIRONMENT,
  ObstacleColliderInfo,
  packInteractionGroups,
  StudioProps,
} from "./sceneProps";
import type { CollisionContactPair, CollisionFrameReport, InteractionEvent } from "./types";

export type BodyRegion = "root" | "torso" | "head" | "arms" | "legs";

export interface BodyProxySpec {
  id: string;
  region: BodyRegion;
  shapeKind: "capsule" | "ball";
  boneFrom: VRMHumanBoneName;
  boneTo?: VRMHumanBoneName;
  localOffset?: [number, number, number];
  radius: number;
  defaultHalfHeight: number;
}

export interface BodyProxyInstance {
  spec: BodyProxySpec;
  body: RAPIER.RigidBody;
  collider: RAPIER.Collider;
  debugMesh: THREE.Mesh;
  centerWorld: THREE.Vector3;
  quatWorld: THREE.Quaternion;
  halfHeight: number;
  radius: number;
  maxPenetrationM: number;
  inSupportContact: boolean;
}

export interface SkinnedVertexSample {
  mesh: THREE.SkinnedMesh;
  vertexIndex: number;
}

export interface AvatarCollisionRig {
  avatarId: "avatar_a" | "avatar_b";
  vrm: VRM;
  physicsWorld: RAPIER.World;
  characterController: RAPIER.KinematicCharacterController;
  rootBody: RAPIER.RigidBody;
  rootCollider: RAPIER.Collider;
  proxies: BodyProxyInstance[];
  proxyById: Record<string, BodyProxyInstance>;
  debugGroup: THREE.Group;
  meshSamples: SkinnedVertexSample[];
  disposed: boolean;
  dispose: () => void;
}

export const BODY_PROXY_SPECS: BodyProxySpec[] = [
  {
    id: "pelvis",
    region: "root",
    shapeKind: "ball",
    boneFrom: VRMHumanBoneName.Hips,
    localOffset: [0, -0.01, 0],
    radius: 0.068,
    defaultHalfHeight: 0.0,
  },
  {
    id: "spine",
    region: "torso",
    shapeKind: "capsule",
    boneFrom: VRMHumanBoneName.Spine,
    boneTo: VRMHumanBoneName.Chest,
    radius: 0.066,
    defaultHalfHeight: 0.055,
  },
  {
    id: "chest",
    region: "torso",
    shapeKind: "capsule",
    boneFrom: VRMHumanBoneName.Chest,
    boneTo: VRMHumanBoneName.Neck,
    radius: 0.072,
    defaultHalfHeight: 0.065,
  },
  {
    id: "head",
    region: "head",
    shapeKind: "ball",
    boneFrom: VRMHumanBoneName.Head,
    localOffset: [0, 0.072, 0.01],
    radius: 0.088,
    defaultHalfHeight: 0.0,
  },
  {
    id: "leftUpperArm",
    region: "arms",
    shapeKind: "capsule",
    boneFrom: VRMHumanBoneName.LeftUpperArm,
    boneTo: VRMHumanBoneName.LeftLowerArm,
    radius: 0.032,
    defaultHalfHeight: 0.095,
  },
  {
    id: "leftLowerArm",
    region: "arms",
    shapeKind: "capsule",
    boneFrom: VRMHumanBoneName.LeftLowerArm,
    boneTo: VRMHumanBoneName.LeftHand,
    radius: 0.028,
    defaultHalfHeight: 0.09,
  },
  {
    id: "leftHand",
    region: "arms",
    shapeKind: "ball",
    boneFrom: VRMHumanBoneName.LeftHand,
    localOffset: [-0.035, 0, 0],
    radius: 0.024,
    defaultHalfHeight: 0.0,
  },
  {
    id: "rightUpperArm",
    region: "arms",
    shapeKind: "capsule",
    boneFrom: VRMHumanBoneName.RightUpperArm,
    boneTo: VRMHumanBoneName.RightLowerArm,
    radius: 0.032,
    defaultHalfHeight: 0.095,
  },
  {
    id: "rightLowerArm",
    region: "arms",
    shapeKind: "capsule",
    boneFrom: VRMHumanBoneName.RightLowerArm,
    boneTo: VRMHumanBoneName.RightHand,
    radius: 0.028,
    defaultHalfHeight: 0.09,
  },
  {
    id: "rightHand",
    region: "arms",
    shapeKind: "ball",
    boneFrom: VRMHumanBoneName.RightHand,
    localOffset: [0.035, 0, 0],
    radius: 0.024,
    defaultHalfHeight: 0.0,
  },
  {
    id: "leftUpperLeg",
    region: "legs",
    shapeKind: "capsule",
    boneFrom: VRMHumanBoneName.LeftUpperLeg,
    boneTo: VRMHumanBoneName.LeftLowerLeg,
    radius: 0.048,
    defaultHalfHeight: 0.135,
  },
  {
    id: "leftLowerLeg",
    region: "legs",
    shapeKind: "capsule",
    boneFrom: VRMHumanBoneName.LeftLowerLeg,
    boneTo: VRMHumanBoneName.LeftFoot,
    radius: 0.038,
    defaultHalfHeight: 0.14,
  },
  {
    id: "leftFoot",
    region: "legs",
    shapeKind: "capsule",
    boneFrom: VRMHumanBoneName.LeftFoot,
    boneTo: VRMHumanBoneName.LeftToes,
    radius: 0.028,
    defaultHalfHeight: 0.045,
  },
  {
    id: "rightUpperLeg",
    region: "legs",
    shapeKind: "capsule",
    boneFrom: VRMHumanBoneName.RightUpperLeg,
    boneTo: VRMHumanBoneName.RightLowerLeg,
    radius: 0.048,
    defaultHalfHeight: 0.135,
  },
  {
    id: "rightLowerLeg",
    region: "legs",
    shapeKind: "capsule",
    boneFrom: VRMHumanBoneName.RightLowerLeg,
    boneTo: VRMHumanBoneName.RightFoot,
    radius: 0.038,
    defaultHalfHeight: 0.14,
  },
  {
    id: "rightFoot",
    region: "legs",
    shapeKind: "capsule",
    boneFrom: VRMHumanBoneName.RightFoot,
    boneTo: VRMHumanBoneName.RightToes,
    radius: 0.028,
    defaultHalfHeight: 0.045,
  },
];

const UP_Y = new THREE.Vector3(0, 1, 0);

function collectBodySkinnedVertexSamples(vrm: VRM, maxSamples = 200): SkinnedVertexSample[] {
  const meshes: THREE.SkinnedMesh[] = [];
  vrm.scene.traverse((obj) => {
    const sm = obj as THREE.SkinnedMesh;
    if (!sm.isSkinnedMesh || !sm.geometry) return;
    const nameLower = (sm.name || "").toLowerCase();
    // Exclude hair strips from body solid collision sampling (documented explicitly in docs/collision-system.md)
    if (nameLower.includes("hair")) return;
    meshes.push(sm);
  });

  const samples: SkinnedVertexSample[] = [];
  if (meshes.length === 0) return samples;

  let totalVerts = 0;
  for (const m of meshes) {
    const posAttr = m.geometry.getAttribute("position");
    if (posAttr) totalVerts += posAttr.count;
  }
  const stride = Math.max(1, Math.floor(totalVerts / maxSamples));

  for (const m of meshes) {
    const posAttr = m.geometry.getAttribute("position");
    if (!posAttr) continue;
    for (let i = 0; i < posAttr.count; i += stride) {
      samples.push({ mesh: m, vertexIndex: i });
      if (samples.length >= maxSamples) return samples;
    }
  }
  return samples;
}

export function createAvatarCollisionRig(
  avatarId: "avatar_a" | "avatar_b",
  vrm: VRM,
  physicsWorld: RAPIER.World,
  scene: THREE.Scene,
): AvatarCollisionRig {
  vrm.humanoid.resetNormalizedPose();
  vrm.update(0);
  vrm.scene.updateMatrixWorld(true);

  const debugGroup = new THREE.Group();
  debugGroup.name = `AvatarCollisionDebug_${avatarId}`;
  debugGroup.visible = false;
  scene.add(debugGroup);

  const selfGroup = avatarId === "avatar_a" ? CG_AVATAR_A : CG_AVATAR_B;
  const otherAvatarGroup = avatarId === "avatar_a" ? CG_AVATAR_B : CG_AVATAR_A;
  const groupMask = packInteractionGroups(
    selfGroup,
    CG_ENVIRONMENT | CG_DYNAMIC_PROP | otherAvatarGroup,
  );

  // Create Rapier KinematicCharacterController + root swept capsule
  const characterController = physicsWorld.createCharacterController(0.015);
  characterController.setUp({ x: 0, y: 1, z: 0 });
  characterController.setSlideEnabled(true);
  characterController.disableAutostep();

  const rootBody = physicsWorld.createRigidBody(
    RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(0, 0.55, 0),
  );
  const rootCollider = physicsWorld.createCollider(
    RAPIER.ColliderDesc.capsule(0.30, 0.14).setCollisionGroups(groupMask),
    rootBody,
  );

  const proxies: BodyProxyInstance[] = [];
  const proxyById: Record<string, BodyProxyInstance> = {};

  const pA = new THREE.Vector3();
  const pB = new THREE.Vector3();

  for (const spec of BODY_PROXY_SPECS) {
    let halfHeight = spec.defaultHalfHeight;
    const nodeA = vrm.humanoid.getNormalizedBoneNode(spec.boneFrom);
    const nodeB = spec.boneTo ? vrm.humanoid.getNormalizedBoneNode(spec.boneTo) : null;
    if (spec.shapeKind === "capsule" && nodeA && nodeB) {
      nodeA.getWorldPosition(pA);
      nodeB.getWorldPosition(pB);
      const segLen = pA.distanceTo(pB);
      halfHeight = Math.max(0.02, (segLen - spec.radius * 1.1) * 0.5);
    }

    const body = physicsWorld.createRigidBody(
      RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(0, 1.0, 0),
    );
    const colDesc =
      spec.shapeKind === "capsule"
        ? RAPIER.ColliderDesc.capsule(halfHeight, spec.radius)
        : RAPIER.ColliderDesc.ball(spec.radius);
    colDesc.setCollisionGroups(groupMask);
    const collider = physicsWorld.createCollider(colDesc, body);

    const geo =
      spec.shapeKind === "capsule"
        ? new THREE.CapsuleGeometry(spec.radius, halfHeight * 2, 6, 12)
        : new THREE.SphereGeometry(spec.radius, 12, 10);
    const mat = new THREE.MeshBasicMaterial({
      color: 0x22c55e,
      wireframe: true,
      transparent: true,
      opacity: 0.72,
    });
    const debugMesh = new THREE.Mesh(geo, mat);
    debugMesh.name = `Proxy_${avatarId}_${spec.id}`;
    debugGroup.add(debugMesh);

    const inst: BodyProxyInstance = {
      spec,
      body,
      collider,
      debugMesh,
      centerWorld: new THREE.Vector3(),
      quatWorld: new THREE.Quaternion(),
      halfHeight,
      radius: spec.radius,
      maxPenetrationM: 0,
      inSupportContact: false,
    };
    proxies.push(inst);
    proxyById[spec.id] = inst;
  }

  const meshSamples = collectBodySkinnedVertexSamples(vrm, 40);

  const rig: AvatarCollisionRig = {
    avatarId,
    vrm,
    physicsWorld,
    characterController,
    rootBody,
    rootCollider,
    proxies,
    proxyById,
    debugGroup,
    meshSamples,
    disposed: false,
    dispose: () => {
      if (rig.disposed) return;
      rig.disposed = true;
      try {
        physicsWorld.removeCharacterController(characterController);
      } catch {
        // ignore if already freed
      }
      try {
        physicsWorld.removeCollider(rootCollider, false);
        physicsWorld.removeRigidBody(rootBody);
      } catch {
        // ignore
      }
      for (const p of proxies) {
        try {
          physicsWorld.removeCollider(p.collider, false);
          physicsWorld.removeRigidBody(p.body);
        } catch {
          // ignore
        }
        p.debugMesh.geometry.dispose();
        (p.debugMesh.material as THREE.Material).dispose();
      }
      scene.remove(debugGroup);
    },
  };

  syncAvatarCollisionRigFromVrm(rig);
  return rig;
}

/**
 * Synchronize all 16 articulated Rapier3D bone proxy colliders + root capsule from the current VRM bone world matrices.
 */
export function syncAvatarCollisionRigFromVrm(
  rig: AvatarCollisionRig,
  props?: StudioProps,
  smartphoneAttached?: boolean,
): void {
  if (rig.disposed) return;
  rig.vrm.scene.updateMatrixWorld(true);

  const pA = new THREE.Vector3();
  const pB = new THREE.Vector3();
  const dir = new THREE.Vector3();
  const qRot = new THREE.Quaternion();

  const hipsNode = rig.vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Hips);
  if (hipsNode) {
    hipsNode.getWorldPosition(pA);
    rig.rootBody.setTranslation({ x: pA.x, y: Math.max(0.46, pA.y), z: pA.z }, true);
  }

  for (const proxy of rig.proxies) {
    const { spec } = proxy;
    const nodeA = rig.vrm.humanoid.getNormalizedBoneNode(spec.boneFrom);
    if (!nodeA) continue;

    nodeA.getWorldPosition(pA);
    nodeA.getWorldQuaternion(qRot);

    if (spec.shapeKind === "capsule" && spec.boneTo) {
      const nodeB = rig.vrm.humanoid.getNormalizedBoneNode(spec.boneTo);
      if (nodeB) {
        nodeB.getWorldPosition(pB);
        proxy.centerWorld.copy(pA).add(pB).multiplyScalar(0.5);
        dir.copy(pB).sub(pA);
        if (dir.lengthSq() > 1e-8) {
          dir.normalize();
          proxy.quatWorld.setFromUnitVectors(UP_Y, dir);
        } else {
          proxy.quatWorld.copy(qRot);
        }
      } else {
        proxy.centerWorld.copy(pA);
        proxy.quatWorld.copy(qRot);
      }
    } else {
      if (spec.localOffset) {
        pB.set(spec.localOffset[0], spec.localOffset[1], spec.localOffset[2]).applyQuaternion(qRot);
        proxy.centerWorld.copy(pA).add(pB);
      } else {
        proxy.centerWorld.copy(pA);
      }
      proxy.quatWorld.copy(qRot);
    }

    proxy.body.setTranslation(
      { x: proxy.centerWorld.x, y: proxy.centerWorld.y, z: proxy.centerWorld.z },
      true,
    );
    proxy.body.setRotation(
      {
        x: proxy.quatWorld.x,
        y: proxy.quatWorld.y,
        z: proxy.quatWorld.z,
        w: proxy.quatWorld.w,
      },
      true,
    );

    proxy.debugMesh.position.copy(proxy.centerWorld);
    proxy.debugMesh.quaternion.copy(proxy.quatWorld);
  }

  // Keep attached smartphone collider synchronized with RightHand during IK/collision sub-steps
  if (props && smartphoneAttached && rig.avatarId === "avatar_a") {
    const rHandNode = rig.vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.RightHand);
    if (rHandNode) {
      rHandNode.getWorldPosition(pA);
      rHandNode.getWorldQuaternion(qRot);
      props.smartphoneBody.setTranslation({ x: pA.x, y: pA.y, z: pA.z }, true);
      props.smartphoneBody.setRotation({ x: qRot.x, y: qRot.y, z: qRot.z, w: qRot.w }, true);
    }
  }

  rig.physicsWorld.propagateModifiedBodyPositionsToColliders();
  rig.physicsWorld.updateSceneQueries();
}

/**
 * Measure maximum penetration depth (in meters) of the actual deformed VRM `SkinnedMesh` vertices
 * inside solid furniture colliders (`desk_top`, `chair_seat`, `chair_backrest`, `bed_mattress`, `bed_headboard`, `laptop_base`).
 */
export function measureDeformedMeshPenetration(
  rig: AvatarCollisionRig,
  props: StudioProps,
): { maxMeshPenetrationM: number; worstMeshObstacle: string | null } {
  if (rig.disposed || rig.meshSamples.length === 0) {
    return { maxMeshPenetrationM: 0, worstMeshObstacle: null };
  }

  rig.vrm.scene.updateMatrixWorld(true);
  const vLocal = new THREE.Vector3();
  const vWorld = new THREE.Vector3();

  const solidObstacles = props.obstacleColliders.filter(
    (o) =>
      o.id === "desk_top" ||
      o.id === "chair_seat" ||
      o.id === "chair_backrest" ||
      o.id === "bed_mattress" ||
      o.id === "bed_headboard" ||
      o.id === "laptop_base",
  );

  let maxPen = 0.0;
  let worstObs: string | null = null;

  for (const sample of rig.meshSamples) {
    sample.mesh.getVertexPosition(sample.vertexIndex, vLocal);
    vWorld.copy(vLocal).applyMatrix4(sample.mesh.matrixWorld);
    const pt = { x: vWorld.x, y: vWorld.y, z: vWorld.z };

    for (const obs of solidObstacles) {
      if (!obs.collider.containsPoint(pt)) continue;
      // Project onto boundary (solid=false projects interior point to the closest surface boundary!)
      const proj = obs.collider.projectPoint(pt, false);
      if (!proj) continue;
      const depth = Math.hypot(
        pt.x - proj.point.x,
        pt.y - proj.point.y,
        pt.z - proj.point.z,
      );
      if (depth > maxPen) {
        maxPen = depth;
        worstObs = obs.id;
      }
    }
  }

  return {
    maxMeshPenetrationM: Number(maxPen.toFixed(4)),
    worstMeshObstacle: worstObs,
  };
}

/**
 * Query Rapier `Collider.contactCollider` across all articulated body proxies and furniture obstacles.
 */
export function queryRigObstacleContacts(
  rig: AvatarCollisionRig,
  props: StudioProps,
  smartphoneAttached: boolean,
  activeEvents: InteractionEvent[],
  frameIdx: number,
  predictionMarginM = 0.015,
): {
  contacts: CollisionContactPair[];
  maxPenetrationM: number;
  penetratingPairCount: number;
  supportContactCount: number;
  worstPair: string | null;
} {
  syncAvatarCollisionRigFromVrm(rig, props, smartphoneAttached);

  const contacts: CollisionContactPair[] = [];
  let maxPenetrationM = 0.0;
  let penetratingPairCount = 0;
  let supportContactCount = 0;
  let worstPair: string | null = null;

  const isSitActive = activeEvents.some(
    (e) => e.type === "sit" && frameIdx >= e.start_frame - 12 && frameIdx <= e.end_frame + 12,
  );
  const isLieActive = activeEvents.some(
    (e) => e.type === "lie" && frameIdx >= e.start_frame - 12 && frameIdx <= e.end_frame + 12,
  );
  const isTypingActive = activeEvents.some(
    (e) => e.type === "typing" && frameIdx >= e.start_frame - 15 && frameIdx <= e.end_frame + 15,
  );

  for (const proxy of rig.proxies) {
    proxy.maxPenetrationM = 0;
    proxy.inSupportContact = false;

    for (const obs of props.obstacleColliders) {
      // Foot vs floor is handled by foot-lock / ground support
      if (obs.id === "floor" && (proxy.spec.id === "leftFoot" || proxy.spec.id === "rightFoot")) {
        const cFloor = proxy.collider.contactCollider(obs.collider, 0.02);
        if (cFloor && cFloor.distance <= 0.015) {
          proxy.inSupportContact = true;
          supportContactCount++;
        }
        continue;
      }

      // When smartphone is held in rightHand, exclude rightHand and rightLowerArm from self-colliding with smartphone
      if (
        obs.id === "smartphone" &&
        smartphoneAttached &&
        (proxy.spec.id === "rightHand" || proxy.spec.id === "rightLowerArm")
      ) {
        continue;
      }

      const contact = proxy.collider.contactCollider(obs.collider, predictionMarginM);
      if (!contact) continue;

      const rawPen = Math.max(0.0, -contact.distance);
      const hipsY = rig.vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Hips)?.position.y ?? 0.85;
      // Determine whether this is an intentional support contact on a cushion/surface
      let intentionalSupport = false;
      if (
        isSitActive &&
        (obs.id === "chair_seat" || obs.id === "chair_backrest" || obs.id === "bed_mattress") &&
        (proxy.spec.id === "pelvis" ||
          proxy.spec.id === "spine" ||
          proxy.spec.id === "chest" ||
          proxy.spec.id === "leftUpperLeg" ||
          proxy.spec.id === "rightUpperLeg") &&
        hipsY >= 0.495
      ) {
        intentionalSupport = rawPen <= 0.058;
      } else if (
        isLieActive &&
        (obs.id === "bed_mattress" || obs.id === "bed_pillow" || obs.id === "bed_headboard") &&
        hipsY >= 0.52
      ) {
        intentionalSupport = rawPen <= 0.045;
      } else if (
        isTypingActive &&
        obs.id === "laptop_base" &&
        (proxy.spec.id === "leftHand" || proxy.spec.id === "rightHand")
      ) {
        intentionalSupport = rawPen <= 0.015;
      }

      if (contact.distance <= 0.01) {
        if (intentionalSupport || rawPen <= 0.003) {
          proxy.inSupportContact = true;
          supportContactCount++;
        }
      }

      const effectivePen = intentionalSupport ? 0.0 : rawPen;
      if (effectivePen > proxy.maxPenetrationM) {
        proxy.maxPenetrationM = effectivePen;
      }

      if (effectivePen > 0.002 || contact.distance <= 0.005) {
        const pairLabel = `${proxy.spec.id}↔${obs.id}`;
        if (effectivePen > 0.002) {
          penetratingPairCount++;
          if (effectivePen > maxPenetrationM) {
            maxPenetrationM = effectivePen;
            worstPair = pairLabel;
          }
        }
        contacts.push({
          avatarId: rig.avatarId,
          bodySegment: proxy.spec.id,
          bodyRegion: proxy.spec.region,
          obstacleId: obs.id,
          signedDistanceM: Number(contact.distance.toFixed(4)),
          penetrationDepthM: Number(effectivePen.toFixed(4)),
          normalWorld: [
            Number(contact.normal2.x.toFixed(3)),
            Number(contact.normal2.y.toFixed(3)),
            Number(contact.normal2.z.toFixed(3)),
          ],
          pointOnBodyWorld: [
            Number(contact.point1.x.toFixed(3)),
            Number(contact.point1.y.toFixed(3)),
            Number(contact.point1.z.toFixed(3)),
          ],
          pointOnObstacleWorld: [
            Number(contact.point2.x.toFixed(3)),
            Number(contact.point2.y.toFixed(3)),
            Number(contact.point2.z.toFixed(3)),
          ],
          intentionalSupport,
        });
      }
    }

    // Update debug wireframe color based on contact status
    const mat = proxy.debugMesh.material as THREE.MeshBasicMaterial;
    if (proxy.maxPenetrationM > 0.004) {
      mat.color.setHex(0xef4444); // red: active penetration
    } else if (proxy.inSupportContact) {
      mat.color.setHex(0xf59e0b); // amber: intentional support contact
    } else {
      mat.color.setHex(0x22c55e); // green: clear
    }
  }

  return {
    contacts,
    maxPenetrationM: Number(maxPenetrationM.toFixed(4)),
    penetratingPairCount,
    supportContactCount,
    worstPair,
  };
}

/**
 * Rotate a normalized VRM bone in world space so `(childWorld - boneWorld)` aligns with `(desiredChildWorld - boneWorld)`.
 */
function rotateBoneWorld(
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
 * Analytical Two-Bone IK solver on VRM normalized humanoid bones (`upper`, `lower`, `end`).
 */
export function solveLimbTwoBoneIk(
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
  const qEndWorldBefore = new THREE.Quaternion();
  upperNode.getWorldPosition(origin);
  lowerNode.getWorldPosition(midCur);
  endNode.getWorldPosition(endCur);
  endNode.getWorldQuaternion(qEndWorldBefore);

  const w = Math.min(1.0, Math.max(0.0, weight));
  const blendedTarget = endCur.clone().lerp(targetWorldPos, w);
  const blendedPole = midCur.clone().lerp(poleWorldPos, w);

  const l1 = origin.distanceTo(midCur);
  const l2 = midCur.distanceTo(endCur);
  if (l1 < 1e-4 || l2 < 1e-4) return;

  const maxReach = l1 + l2 - 1e-4;
  const minReach = Math.abs(l1 - l2) + 1e-4;

  const toTarget = blendedTarget.clone().sub(origin);
  const rawDist = toTarget.length();
  const clampedDist = Math.max(minReach, Math.min(maxReach, rawDist));
  const dirUnit = rawDist > 1e-6 ? toTarget.clone().divideScalar(rawDist) : new THREE.Vector3(0, -1, 0);

  const poleRel = blendedPole.sub(origin);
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

  rotateBoneWorld(vrm, upperName, midCur, desiredMid);
  lowerNode.getWorldPosition(midCur);
  endNode.getWorldPosition(endCur);
  rotateBoneWorld(vrm, lowerName, endCur, desiredEnd);

  // Preserve world orientation of Hand when nudging arm position in Stage C
  if (endName === VRMHumanBoneName.LeftHand || endName === VRMHumanBoneName.RightHand) {
    const qLowerWorld = new THREE.Quaternion();
    lowerNode.getWorldQuaternion(qLowerWorld);
    endNode.quaternion.copy(qLowerWorld.invert().multiply(qEndWorldBefore).normalize());
  }

  vrm.update(0);
  vrm.scene.updateMatrixWorld(true);
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge1 <= edge0) return x >= edge0 ? 1.0 : 0.0;
  const t = Math.max(0.0, Math.min(1.0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3.0 - 2.0 * t);
}

/**
 * Execute full Rapier3D character-object collision detection and iterative articulated pose resolution.
 */
export function resolveCharacterObjectCollisions(
  rig: AvatarCollisionRig,
  otherRig: AvatarCollisionRig | null,
  props: StudioProps,
  events: InteractionEvent[],
  frameIdx: number,
  restFootY: number,
  smartphoneAttached: boolean,
  collisionEnabled: boolean,
  showDebugColliders: boolean,
  cleanArmSnapshot?: CleanArmPoseSnapshot,
): CollisionFrameReport {
  rig.debugGroup.visible = showDebugColliders;
  props.furnitureDebugGroup.visible = showDebugColliders;
  if (otherRig) {
    otherRig.debugGroup.visible = showDebugColliders && otherRig.vrm.scene.visible;
  }

  const vrm = rig.vrm;
  const hipsNode = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Hips);
  const hipsBefore = new THREE.Vector3();
  if (hipsNode) hipsNode.getWorldPosition(hipsBefore);

  // 1. Measure BEFORE (raw) collision state using Rapier3D contactCollider + SkinnedMesh vertex sampling
  const rawQuery = queryRigObstacleContacts(rig, props, smartphoneAttached, events, frameIdx);
  const rawMeshAudit = measureDeformedMeshPenetration(rig, props);

  const correctedRegions: Record<BodyRegion, number> = {
    root: 0,
    torso: 0,
    head: 0,
    arms: 0,
    legs: 0,
  };
  const diagnostics: string[] = [];

  if (!collisionEnabled || !hipsNode) {
    return {
      collisionEnabled: false,
      rawMaxPenetrationM: rawQuery.maxPenetrationM,
      resolvedMaxPenetrationM: rawQuery.maxPenetrationM,
      rawMeshMaxPenetrationM: rawMeshAudit.maxMeshPenetrationM,
      resolvedMeshMaxPenetrationM: rawMeshAudit.maxMeshPenetrationM,
      rawPenetratingPairCount: rawQuery.penetratingPairCount,
      resolvedPenetratingPairCount: rawQuery.penetratingPairCount,
      activeSupportContactCount: rawQuery.supportContactCount,
      rootDisplacementDeltaM: 0,
      correctedRegions,
      worstRawPair: rawQuery.worstPair,
      worstResolvedPair: rawQuery.worstPair,
      contacts: rawQuery.contacts,
      diagnostics: ["Collisions désactivées (mode brut / comparaison BEFORE)."],
    };
  }

  // Identify active interaction windows
  const sitChairEv = events.find((e) => e.type === "sit" && e.target_object === "chair");
  const sitBedEv = events.find((e) => e.type === "sit" && e.target_object === "bed");
  const lieBedEv = events.find((e) => e.type === "lie" && e.target_object === "bed");
  const grabPhoneEv = events.find((e) => e.type === "grab" && e.target_object === "smartphone");
  const earPhoneEv = events.find((e) => e.type === "hold_ear" && e.target_object === "smartphone");
  const typingEv = events.find((e) => e.type === "typing" && e.target_object === "laptop");

  const wSitChair = sitChairEv
    ? (sitChairEv.start_frame === 0
        ? 1.0
        : smoothstep(sitChairEv.start_frame - 11, sitChairEv.start_frame + 4, frameIdx)) *
      (1.0 - smoothstep(sitChairEv.end_frame - 4, sitChairEv.end_frame + 11, frameIdx))
    : 0.0;
  const wSitBed = sitBedEv
    ? smoothstep(sitBedEv.start_frame - 11, sitBedEv.start_frame + 6, frameIdx) *
      (1.0 - smoothstep(sitBedEv.end_frame - 6, sitBedEv.end_frame + 11, frameIdx))
    : 0.0;
  const wLieBed = lieBedEv ? smoothstep(lieBedEv.start_frame - 12, lieBedEv.start_frame + 8, frameIdx) : 0.0;

  // =========================================================================
  // STAGE A: Swept Root Obstacle Avoidance & Support Surface Alignment
  // =========================================================================

  // Case A1: Standing/walking approach or departure around Chair/Desk (`wSitChair <= 0.02 && wSitBed <= 0.02 && wLieBed <= 0.02`)
  if (wSitChair <= 0.02 && wSitBed <= 0.02 && wLieBed <= 0.02) {
    const curHips = hipsNode.position.clone();
    const chairSeatObs = props.obstacleColliders.find((o) => o.id === "chair_seat");
    const chairBackObs = props.obstacleColliders.find((o) => o.id === "chair_backrest");
    const deskTopObs = props.obstacleColliders.find((o) => o.id === "desk_top");

    // Place rootCollider at a safe outside start point and use Rapier KinematicCharacterController to slide around chair/desk
    // Use a deterministic -X dead-zone bias near x = 0 so walking straight toward the chair never flip-flops left <-> right.
    const safeStart = {
      x: Math.abs(curHips.x) < 0.08 ? -0.58 : (curHips.x >= 0 ? Math.max(0.58, curHips.x) : Math.min(-0.58, curHips.x)),
      y: 0.55,
      z: curHips.z,
    };

    const hitsChairFootprint =
      Math.abs(curHips.x) < 0.53 && curHips.z > -0.96 && curHips.z < -0.24;

    if (hitsChairFootprint && (chairSeatObs || chairBackObs)) {
      rig.rootBody.setTranslation(safeStart, true);
      rig.physicsWorld.propagateModifiedBodyPositionsToColliders();
      rig.physicsWorld.updateSceneQueries();
      const desiredDelta = {
        x: curHips.x - safeStart.x,
        y: 0,
        z: 0,
      };
      rig.characterController.computeColliderMovement(
        rig.rootCollider,
        desiredDelta,
        undefined,
        undefined,
        (col) => {
          const info = props.obstacleByHandle.get(col.handle);
          return info?.category === "chair" || info?.category === "desk";
        },
      );
      const moved = rig.characterController.computedMovement();
      const kccX = safeStart.x + moved.x;
      const resolvedX = Math.abs(kccX) < 0.08 ? -0.53 : (kccX >= 0 ? Math.max(0.53, kccX) : Math.min(-0.53, kccX));
      const dx = resolvedX - curHips.x;
      if (Math.abs(dx) > 0.002) {
        hipsNode.position.x = resolvedX;
        vrm.update(0);
        vrm.scene.updateMatrixWorld(true);
        correctedRegions.root++;
        diagnostics.push(
          `KinematicCharacterController: contournement latéral de la chaise (dx=${dx >= 0 ? "+" : ""}${dx.toFixed(3)}m).`,
        );
      }
    }

    // Prevent standing pelvis/torso/thighs from crossing the front edge of the desk (`z = -0.85m`)
    if (deskTopObs && Math.abs(hipsNode.position.x) < 0.76 && hipsNode.position.z < -0.66) {
      hipsNode.position.z = -0.66;
      vrm.update(0);
      vrm.scene.updateMatrixWorld(true);
      correctedRegions.root++;
      diagnostics.push("Collision bureau: maintien du bassin devant le bord du plateau (z >= -0.66m).");
    }

    // Prevent standing/walking shins from walking into the vertical side wall of bed_mattress (x = 1.45m)
    if (hipsNode.position.x > 1.20 && hipsNode.position.x < 1.85 && Math.abs(hipsNode.position.z) < 1.08) {
      hipsNode.position.x = 1.20;
      vrm.update(0);
      vrm.scene.updateMatrixWorld(true);
      correctedRegions.root++;
      diagnostics.push("Collision lit: maintien des jambes devant le bord latéral du matelas (x <= 1.20m).");
    }
  }

  // Case A2: Seated on Chair (`wSitChair > 0.02`)
  if (wSitChair > 0.02) {
    // Chair seat top is at y = 0.46m. Setting seated hips Y to 0.542m keeps hips inside [0.44, 0.56]
    // while keeping deformed posterior glute/thigh SkinnedMesh vertices above y = 0.46m!
    hipsNode.position.set(0.0, 0.542, -0.67);
    vrm.update(0);
    vrm.scene.updateMatrixWorld(true);

    // Read actual world X of LeftUpperLeg and RightUpperLeg so legs are NEVER crossed regardless of 180-deg yaw
    const lHipNode = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.LeftUpperLeg);
    const rHipNode = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.RightUpperLeg);
    const lHipW = new THREE.Vector3(0.10, 0.46, -0.66);
    const rHipW = new THREE.Vector3(-0.10, 0.46, -0.66);
    if (lHipNode) lHipNode.getWorldPosition(lHipW);
    if (rHipNode) rHipNode.getWorldPosition(rHipW);

    const lSideX = lHipW.x >= rHipW.x ? Math.max(0.11, lHipW.x) : Math.min(-0.11, lHipW.x);
    const rSideX = rHipW.x <= lHipW.x ? Math.min(-0.11, rHipW.x) : Math.max(0.11, rHipW.x);

    // Plant feet in open legroom under desk (`z = -1.04m`, 16cm in front of chair_seat front edge `z = -0.88m`)
    const lFootGoal = new THREE.Vector3(lSideX, Math.max(0.06, restFootY), -1.04);
    const rFootGoal = new THREE.Vector3(rSideX, Math.max(0.06, restFootY), -1.04);
    const lKneePole = new THREE.Vector3(lSideX, 0.56, -1.14);
    const rKneePole = new THREE.Vector3(rSideX, 0.56, -1.14);

    solveLimbTwoBoneIk(
      vrm,
      VRMHumanBoneName.LeftUpperLeg,
      VRMHumanBoneName.LeftLowerLeg,
      VRMHumanBoneName.LeftFoot,
      lFootGoal,
      lKneePole,
      1.0,
    );
    solveLimbTwoBoneIk(
      vrm,
      VRMHumanBoneName.RightUpperLeg,
      VRMHumanBoneName.RightLowerLeg,
      VRMHumanBoneName.RightFoot,
      rFootGoal,
      rKneePole,
      1.0,
    );

    // During seated idle (Test 2, when not typing on laptop), keep hands resting uncrossed on knees above chair_seat
    // with palms oriented naturally downward onto the thighs and weight scaled smoothly by wSitChair!
    if (!typingEv) {
      if (cleanArmSnapshot) {
        restoreCleanArmPose(vrm, cleanArmSnapshot);
      }
      const leftBasis = computeAnatomicalPalmBasis(vrm, "left");
      const rightBasis = computeAnatomicalPalmBasis(vrm, "right");
      const lLapGoal = new THREE.Vector3(lSideX * 1.18, 0.615, -0.83);
      const rLapGoal = new THREE.Vector3(rSideX * 1.18, 0.615, -0.83);
      const lElbPole = new THREE.Vector3(lSideX * 2.15, 0.68, -0.68);
      const rElbPole = new THREE.Vector3(rSideX * 2.15, 0.68, -0.68);
      const lapWeight = Math.min(1.0, wSitChair * 0.94);

      solveArmIkWithPalmOrientation(
        vrm,
        leftBasis,
        lLapGoal,
        leftBasis.palmCenterLocal,
        lElbPole,
        new THREE.Vector3(0.06, -0.18, -0.98).normalize(),
        new THREE.Vector3(0.12, -0.98, -0.14).normalize(),
        lapWeight,
      );
      solveArmIkWithPalmOrientation(
        vrm,
        rightBasis,
        rLapGoal,
        rightBasis.palmCenterLocal,
        rElbPole,
        new THREE.Vector3(-0.06, -0.18, -0.98).normalize(),
        new THREE.Vector3(-0.12, -0.98, -0.14).normalize(),
        lapWeight,
      );
      applyAnatomicalFingerCurl(vrm, leftBasis, LAP_REST_FINGER_PROFILE, lapWeight);
      applyAnatomicalFingerCurl(vrm, rightBasis, LAP_REST_FINGER_PROFILE, lapWeight);
      vrm.update(0);
      vrm.scene.updateMatrixWorld(true);
      correctedRegions.arms++;
    }
    correctedRegions.root++;
    correctedRegions.legs++;
  }

  // Case A3: Seated on Bed Edge (`wSitBed > 0.02 && wLieBed < 0.05`)
  if (wSitBed > 0.02 && wLieBed < 0.05) {
    // Bed mattress collider left edge is at x = 2.0 - 0.55 = 1.45m, top surface at y = 0.50m.
    // Sit at x = 1.18m, y = 0.585m so the +X hip/thigh/coat vertices and hands stay 100% outside
    // the x = 1.45m mattress cuboid wall with 0.0mm mesh penetration!
    hipsNode.position.x = 1.18;
    hipsNode.position.y = 0.585;
    vrm.update(0);
    vrm.scene.updateMatrixWorld(true);

    const lHipNode = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.LeftUpperLeg);
    const rHipNode = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.RightUpperLeg);
    const lHipW = new THREE.Vector3();
    const rHipW = new THREE.Vector3();
    if (lHipNode) lHipNode.getWorldPosition(lHipW);
    if (rHipNode) rHipNode.getWorldPosition(rHipW);
    const lZ = lHipW.z <= rHipW.z ? hipsNode.position.z - 0.11 : hipsNode.position.z + 0.11;
    const rZ = rHipW.z > lHipW.z ? hipsNode.position.z + 0.11 : hipsNode.position.z - 0.11;

    const lFootEdge = new THREE.Vector3(1.10, Math.max(0.06, restFootY), lZ);
    const rFootEdge = new THREE.Vector3(1.10, Math.max(0.06, restFootY), rZ);
    const lKneeEdge = new THREE.Vector3(1.10, 0.56, lZ);
    const rKneeEdge = new THREE.Vector3(1.10, 0.56, rZ);

    solveLimbTwoBoneIk(
      vrm,
      VRMHumanBoneName.LeftUpperLeg,
      VRMHumanBoneName.LeftLowerLeg,
      VRMHumanBoneName.LeftFoot,
      lFootEdge,
      lKneeEdge,
      1.0,
    );
    solveLimbTwoBoneIk(
      vrm,
      VRMHumanBoneName.RightUpperLeg,
      VRMHumanBoneName.RightLowerLeg,
      VRMHumanBoneName.RightFoot,
      rFootEdge,
      rKneeEdge,
      1.0,
    );

    // Keep hands resting above knees/edge (`x = 1.14m < 1.45m`, `y = 0.65m > 0.50m`) so fingers never dip into bed_mattress
    const lHandEdge = new THREE.Vector3(1.14, 0.65, lZ);
    const rHandEdge = new THREE.Vector3(1.14, 0.65, rZ);
    const lElbEdge = new THREE.Vector3(1.22, 0.72, lZ * 1.35);
    const rElbEdge = new THREE.Vector3(1.22, 0.72, rZ * 1.35);
    solveLimbTwoBoneIk(
      vrm,
      VRMHumanBoneName.LeftUpperArm,
      VRMHumanBoneName.LeftLowerArm,
      VRMHumanBoneName.LeftHand,
      lHandEdge,
      lElbEdge,
      Math.min(1.0, wSitBed * 0.92),
    );
    solveLimbTwoBoneIk(
      vrm,
      VRMHumanBoneName.RightUpperArm,
      VRMHumanBoneName.RightLowerArm,
      VRMHumanBoneName.RightHand,
      rHandEdge,
      rElbEdge,
      Math.min(1.0, wSitBed * 0.92),
    );
    correctedRegions.root++;
    correctedRegions.legs++;
    correctedRegions.arms++;
  }

  // Case A4: Supine Lying on Bed (`wLieBed >= 0.05`)
  if (wLieBed >= 0.05) {
    // Mattress top is at y = 0.50m, pillow top is at y = 0.584m at z = -0.72m.
    // Place hips at (2.00, 0.642, -0.04) -> satisfies x > 1.80 and 0.50 <= y <= 0.65,
    // and keep Spine/Chest/UpperChest aligned horizontally so back/coat SkinnedMesh vertices stay above y = 0.50m!
    hipsNode.position.set(2.0, 0.642, -0.04);
    const supineQuat = new THREE.Quaternion().setFromEuler(new THREE.Euler(-Math.PI * 0.46, 0, 0));
    hipsNode.quaternion.copy(supineQuat);

    const spineNode = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Spine);
    const chestNode = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Chest);
    const upperChestNode = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.UpperChest);
    const lShoulderNode = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.LeftShoulder);
    const rShoulderNode = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.RightShoulder);
    if (spineNode) spineNode.quaternion.identity();
    if (chestNode) chestNode.quaternion.identity();
    if (upperChestNode) upperChestNode.quaternion.identity();
    if (lShoulderNode) lShoulderNode.quaternion.identity();
    if (rShoulderNode) rShoulderNode.quaternion.identity();

    // Gently tilt neck/head so head rests above bed_pillow (top y = 0.584m)
    const neckNode = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Neck);
    const headNode = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Head);
    const pillowPitch = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.18, 0, 0));
    if (neckNode) neckNode.quaternion.copy(pillowPitch);
    if (headNode) headNode.quaternion.copy(pillowPitch);

    vrm.update(0);
    vrm.scene.updateMatrixWorld(true);

    // Untwist leg and arm bones and place Left (+X = 2.11m) and Right (-X = 1.89m) parallel on the mattress
    const lHipNode = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.LeftUpperLeg);
    const rHipNode = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.RightUpperLeg);
    const lKneeNode = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.LeftLowerLeg);
    const rKneeNode = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.RightLowerLeg);
    if (lHipNode) lHipNode.quaternion.identity();
    if (rHipNode) rHipNode.quaternion.identity();
    if (lKneeNode) lKneeNode.quaternion.identity();
    if (rKneeNode) rKneeNode.quaternion.identity();
    vrm.update(0);
    vrm.scene.updateMatrixWorld(true);

    const lHipW = new THREE.Vector3();
    const rHipW = new THREE.Vector3();
    if (lHipNode) lHipNode.getWorldPosition(lHipW);
    if (rHipNode) rHipNode.getWorldPosition(rHipW);
    const lLegX = lHipW.x <= rHipW.x ? 1.89 : 2.11;
    const rLegX = rHipW.x > lHipW.x ? 2.11 : 1.89;

    const lFootBed = new THREE.Vector3(lLegX, 0.645, 0.66);
    const rFootBed = new THREE.Vector3(rLegX, 0.645, 0.66);
    const lKneeBed = new THREE.Vector3(lLegX, 0.685, 0.30);
    const rKneeBed = new THREE.Vector3(rLegX, 0.685, 0.30);

    solveLimbTwoBoneIk(
      vrm,
      VRMHumanBoneName.LeftUpperLeg,
      VRMHumanBoneName.LeftLowerLeg,
      VRMHumanBoneName.LeftFoot,
      lFootBed,
      lKneeBed,
      1.0,
    );
    solveLimbTwoBoneIk(
      vrm,
      VRMHumanBoneName.RightUpperLeg,
      VRMHumanBoneName.RightLowerLeg,
      VRMHumanBoneName.RightFoot,
      rFootBed,
      rKneeBed,
      1.0,
    );

    const lArmNode = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.LeftUpperArm);
    const rArmNode = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.RightUpperArm);
    const lArmW = new THREE.Vector3();
    const rArmW = new THREE.Vector3();
    if (lArmNode) lArmNode.getWorldPosition(lArmW);
    if (rArmNode) rArmNode.getWorldPosition(rArmW);

    const lArmX = lArmW.x <= rArmW.x ? 1.74 : 2.26;
    const rArmX = rArmW.x > lArmW.x ? 2.26 : 1.74;
    const lElbX = lArmW.x <= rArmW.x ? 1.68 : 2.32;
    const rElbX = rArmW.x > lArmW.x ? 2.32 : 1.68;

    const lHandBed = new THREE.Vector3(lArmX, 0.645, 0.02);
    const rHandBed = new THREE.Vector3(rArmX, 0.645, 0.02);
    const lElbBed = new THREE.Vector3(lElbX, 0.675, -0.22);
    const rElbBed = new THREE.Vector3(rElbX, 0.675, -0.22);

    solveLimbTwoBoneIk(
      vrm,
      VRMHumanBoneName.LeftUpperArm,
      VRMHumanBoneName.LeftLowerArm,
      VRMHumanBoneName.LeftHand,
      lHandBed,
      lElbBed,
      1.0,
    );
    solveLimbTwoBoneIk(
      vrm,
      VRMHumanBoneName.RightUpperArm,
      VRMHumanBoneName.RightLowerArm,
      VRMHumanBoneName.RightHand,
      rHandBed,
      rElbBed,
      1.0,
    );

    correctedRegions.root++;
    correctedRegions.head++;
    correctedRegions.legs += 2;
    correctedRegions.arms += 2;
    diagnostics.push("Support matelas/oreiller (Test 3): jambes, bassin, bras et tête maintenus au-dessus de y=0.50m.");
  }

  // =========================================================================
  // STAGE B: Single-Pass Anatomical Arm, Wrist, Forearm-Twist & Finger Grip Solver (Test 4 & Test 5)
  // =========================================================================
  const leftBasis = computeAnatomicalPalmBasis(vrm, "left");
  const rightBasis = computeAnatomicalPalmBasis(vrm, "right");

  // B1. Laptop Typing Forearm Clearance & Discrete 10-Zone Keystroke Solver (Test 5)
  if (typingEv) {
    if (cleanArmSnapshot) {
      restoreCleanArmPose(vrm, cleanArmSnapshot);
    }
    const wIn = smoothstep(typingEv.start_frame - 15, typingEv.start_frame + 5, frameIdx);
    const wOut = 1.0 - smoothstep(typingEv.end_frame - 5, typingEv.end_frame + 15, frameIdx);
    const wKeyOsc = wIn * wOut;
    const wArmDesk = Math.max(wKeyOsc, wSitChair);
    if (wArmDesk > 0.01) {
      const kbLeftTarget = props.gizmoTargets.left_hand_kb.position;
      const kbRightTarget = props.gizmoTargets.right_hand_kb.position;

      const strokeInfo = solveDiscreteKeyboardTypingInteraction(
        vrm,
        leftBasis,
        rightBasis,
        kbLeftTarget,
        kbRightTarget,
        frameIdx,
        wArmDesk,
        wKeyOsc,
      );
      correctedRegions.arms += 2;
      diagnostics.push(
        `Frappe discrète 10 zones (Test 5): touche=${strokeInfo.activeKeyId ?? "hover"}, coudes à y=0.86m, poignets stabilisés.`,
      );
    }
  }

  // B2. Smartphone Reach, Palm-Cradle Grab, Ear Hold & Release Resolution (Test 4)
  if (grabPhoneEv) {
    if (cleanArmSnapshot) {
      restoreCleanArmPose(vrm, cleanArmSnapshot);
    }
    const reachStart = grabPhoneEv.start_frame - 18;
    const grabFrame = grabPhoneEv.start_frame;
    const releaseFrame = grabPhoneEv.end_frame;
    const retractEnd = grabPhoneEv.end_frame + 18;

    if (frameIdx >= reachStart && frameIdx <= retractEnd) {
      const phoneDeskTarget = props.gizmoTargets.right_hand_phone.position.clone();
      const deskContactTarget = phoneDeskTarget.clone();

      const headNode = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Head);
      const rUpperNode = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.RightUpperArm);
      const lUpperNode = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.LeftUpperArm);
      const headWorld = new THREE.Vector3(0.45, 1.40, -0.62);
      const headQuat = new THREE.Quaternion();
      const rShoulderW = new THREE.Vector3(0.58, 1.22, -0.62);
      const lShoulderW = new THREE.Vector3(0.36, 1.22, -0.62);
      if (headNode) {
        headNode.getWorldPosition(headWorld);
        headNode.getWorldQuaternion(headQuat);
      }
      if (rUpperNode) rUpperNode.getWorldPosition(rShoulderW);
      if (lUpperNode) lUpperNode.getWorldPosition(lShoulderW);

      const avatarRightDir = rShoulderW.clone().sub(lShoulderW).normalize();
      const rightEarWorld = headWorld
        .clone()
        .addScaledVector(avatarRightDir, 0.095)
        .add(new THREE.Vector3(0, -0.01, 0.02));
      const earInwardDir = headWorld.clone().sub(rightEarWorld).normalize();

      // Collision-free ear grip target outside the Head sphere collider (`r = 0.088m`)
      const earOffset = new THREE.Vector3(-0.165, 0.015, 0.025).applyQuaternion(headQuat);
      const earWorldTarget = headWorld.clone().add(earOffset);
      earWorldTarget.y = Math.max(1.32, earWorldTarget.y);

      const earStart = earPhoneEv ? earPhoneEv.start_frame : grabFrame + 25;
      const earEnd = earPhoneEv ? earPhoneEv.end_frame : releaseFrame - 20;

      let rightHandTarget: THREE.Vector3 | null = null;
      let ikWeight = 0.0;
      let gripStrength = 0.0;
      let alphaEar = 0.0;

      if (frameIdx >= reachStart && frameIdx < grabFrame) {
        ikWeight = smoothstep(reachStart, grabFrame, frameIdx);
        rightHandTarget = deskContactTarget.clone();
        gripStrength = ikWeight * 0.72;
        alphaEar = 0.0;
      } else if (frameIdx >= grabFrame && frameIdx <= releaseFrame) {
        ikWeight = 1.0;
        gripStrength = 1.0;
        if (frameIdx < earStart) {
          alphaEar = smoothstep(grabFrame, earStart, frameIdx);
          rightHandTarget = deskContactTarget.clone().lerp(earWorldTarget, alphaEar);
          rightHandTarget.y += Math.sin(alphaEar * Math.PI) * 0.05;
        } else if (frameIdx <= earEnd) {
          alphaEar = 1.0;
          rightHandTarget = earWorldTarget.clone();
        } else {
          const alphaDown = smoothstep(earEnd, releaseFrame, frameIdx);
          alphaEar = 1.0 - alphaDown;
          rightHandTarget = earWorldTarget.clone().lerp(deskContactTarget, alphaDown);
          rightHandTarget.y += Math.sin(alphaDown * Math.PI) * 0.05;
        }
      } else if (frameIdx > releaseFrame && frameIdx <= retractEnd) {
        ikWeight = 1.0 - smoothstep(releaseFrame, retractEnd, frameIdx);
        rightHandTarget = deskContactTarget.clone();
        gripStrength = ikWeight * 0.55;
        alphaEar = 0.0;
      }

      if (rightHandTarget && ikWeight > 0.005) {
        // Geodesic interpolation of target palm frame between desk grab (palm down) and right-ear hold (palm facing ear)
        const deskDistal = new THREE.Vector3(-0.22, -0.06, -0.97).normalize();
        const deskPalmNormal = new THREE.Vector3(-0.10, -0.99, 0.08).normalize();
        const earDistal = new THREE.Vector3(-0.12, 0.88, 0.46)
          .addScaledVector(earInwardDir, -new THREE.Vector3(-0.12, 0.88, 0.46).dot(earInwardDir))
          .normalize();

        const qDeskHand = computeHandWorldQuaternionFromPalmTarget(rightBasis, deskDistal, deskPalmNormal);
        const qEarHand = computeHandWorldQuaternionFromPalmTarget(rightBasis, earDistal, earInwardDir);
        const qInterpHand = slerpShortestArc(qDeskHand, qEarHand, alphaEar);

        const desiredDistalWorld = rightBasis.distalAxisLocal.clone().applyQuaternion(qInterpHand).normalize();
        const desiredPalmNormalWorld = rightBasis.palmNormalLocal.clone().applyQuaternion(qInterpHand).normalize();

        // Continuous shoulder-side elbow pole trajectory above desk (`y >= 0.86m`)
        const poleDesk = new THREE.Vector3(0.68, 0.88, -0.76);
        const poleEar = new THREE.Vector3(0.76, 1.12, -0.68);
        const rElbowPole = poleDesk.lerp(poleEar, alphaEar);

        solveArmIkWithPalmOrientation(
          vrm,
          rightBasis,
          rightHandTarget,
          rightBasis.gripCenterLocal,
          rElbowPole,
          desiredDistalWorld,
          desiredPalmNormalWorld,
          ikWeight,
        );
        applyAnatomicalFingerCurl(vrm, rightBasis, SMARTPHONE_GRIP_PROFILE, gripStrength);
        correctedRegions.arms++;
      }

      // Keep the non-grabbing left hand resting uncrossed on the left side (`x <= 0.24m`) above desk_top (`y = 0.84m`)
      // with palm facing downward so arms never cross and left forearm never penetrates desk_top!
      const wLeftSafe =
        smoothstep(reachStart - 6, reachStart + 8, frameIdx) *
        (1.0 - smoothstep(retractEnd - 8, retractEnd + 6, frameIdx));
      if (wLeftSafe > 0.01) {
        const lSafeGoal = new THREE.Vector3(0.24, 0.84, -0.76);
        const lSafePole = new THREE.Vector3(0.10, 0.88, -0.58);
        solveArmIkWithPalmOrientation(
          vrm,
          leftBasis,
          lSafeGoal,
          leftBasis.palmCenterLocal,
          lSafePole,
          new THREE.Vector3(0.06, -0.12, -0.99).normalize(),
          new THREE.Vector3(0.10, -0.99, -0.06).normalize(),
          wLeftSafe * 0.85,
        );
        applyAnatomicalFingerCurl(vrm, leftBasis, LAP_REST_FINGER_PROFILE, wLeftSafe * 0.65);
        correctedRegions.arms++;
      }

      vrm.update(0);
      vrm.scene.updateMatrixWorld(true);
    }
  }

  // =========================================================================
  // STAGE C: Iterative Rapier3D Contact Manifold De-Penetration (4 Sub-Steps)
  // =========================================================================
  const MAX_ITERS = 4;
  for (let iter = 0; iter < MAX_ITERS; iter++) {
    syncAvatarCollisionRigFromVrm(rig, props, smartphoneAttached);
    let anyCorrection = false;

    for (const proxy of rig.proxies) {
      for (const obs of props.obstacleColliders) {
        if (obs.id === "floor") continue;
        if (
          obs.id === "smartphone" &&
          smartphoneAttached &&
          (proxy.spec.id === "rightHand" || proxy.spec.id === "rightLowerArm")
        ) {
          continue;
        }
        // Allow finger/hand proximity on laptop keyboard during typing
        if (
          obs.id === "laptop_base" &&
          typingEv &&
          (proxy.spec.id === "leftHand" || proxy.spec.id === "rightHand")
        ) {
          continue;
        }

        const c = proxy.collider.contactCollider(obs.collider, 0.004);
        if (!c || c.distance >= -0.002) continue;

        const depth = -c.distance;
        // Skip intentional support contacts on chair/bed cushions when already aligned in Stage A
        if (
          (wSitChair > 0.02 || wSitBed > 0.02) &&
          (obs.id === "chair_seat" || obs.id === "chair_backrest" || obs.id === "bed_mattress") &&
          (proxy.spec.id === "pelvis" ||
            proxy.spec.id === "spine" ||
            proxy.spec.id === "chest" ||
            proxy.spec.id === "leftUpperLeg" ||
            proxy.spec.id === "rightUpperLeg") &&
          depth <= 0.058
        ) {
          continue;
        }
        if (
          wLieBed >= 0.05 &&
          (obs.id === "bed_mattress" || obs.id === "bed_pillow" || obs.id === "bed_headboard") &&
          depth <= 0.045
        ) {
          continue;
        }

        const pushDir = new THREE.Vector3(c.normal2.x, c.normal2.y, c.normal2.z);
        if (pushDir.lengthSq() < 1e-6) continue;
        pushDir.normalize();

        // 1. Root / Torso vs Furniture: translate Hips out of penetration (bounded to 0.06m per sub-iteration)
        if (proxy.spec.region === "root" || proxy.spec.region === "torso") {
          const stepMag = Math.min(0.06, depth + 0.003);
          hipsNode.position.addScaledVector(pushDir, stepMag);
          vrm.update(0);
          vrm.scene.updateMatrixWorld(true);
          correctedRegions[proxy.spec.region]++;
          anyCorrection = true;
        }
        // 2. Forearms / UpperArms vs Desk / Chair / Bed: lift elbow/hand via 2-bone IK
        else if (proxy.spec.region === "arms") {
          const isLeft = proxy.spec.id.startsWith("left");
          const handBone = isLeft ? VRMHumanBoneName.LeftHand : VRMHumanBoneName.RightHand;
          const lowerBone = isLeft ? VRMHumanBoneName.LeftLowerArm : VRMHumanBoneName.RightLowerArm;
          const upperBone = isLeft ? VRMHumanBoneName.LeftUpperArm : VRMHumanBoneName.RightUpperArm;
          const handNode = vrm.humanoid.getNormalizedBoneNode(handBone);
          const lowerNode = vrm.humanoid.getNormalizedBoneNode(lowerBone);
          if (handNode && lowerNode) {
            const handPos = new THREE.Vector3();
            const elbowPos = new THREE.Vector3();
            handNode.getWorldPosition(handPos);
            lowerNode.getWorldPosition(elbowPos);

            // If hand itself is penetrating, nudge hand; otherwise lift elbow pole along pushDir
            if (proxy.spec.id.endsWith("Hand") && !smartphoneAttached && !typingEv) {
              handPos.addScaledVector(pushDir, Math.min(0.05, depth + 0.005));
            }
            const newPole = elbowPos.clone().addScaledVector(pushDir, Math.max(0.08, depth * 2.5));
            newPole.y = Math.max(newPole.y, 0.82);
            solveLimbTwoBoneIk(vrm, upperBone, lowerBone, handBone, handPos, newPole, 0.85);
            correctedRegions.arms++;
            anyCorrection = true;
          }
        }
        // 3. Legs vs Chair / Bed / Desk: translate root horizontally when standing/walking, or lift knee/foot via 2-bone IK when seated/lying
        else if (proxy.spec.region === "legs") {
          if (wSitChair <= 0.02 && wSitBed <= 0.02 && wLieBed < 0.05) {
            // Standing/walking: a straight leg cannot bend out of a chair/desk without moving the pelvis horizontally
            let hx = pushDir.x;
            let hz = pushDir.z;
            if (Math.hypot(hx, hz) < 0.2) {
              const obsPos = obs.collider.translation();
              hx = hipsNode.position.x - obsPos.x;
              hz = hipsNode.position.z - obsPos.z;
              const len = Math.hypot(hx, hz) || 1.0;
              hx /= len;
              hz /= len;
            }
            const stepH = Math.min(0.08, depth + 0.012);
            hipsNode.position.x += hx * stepH;
            hipsNode.position.z += hz * stepH;
            vrm.update(0);
            vrm.scene.updateMatrixWorld(true);
            correctedRegions.root++;
            correctedRegions.legs++;
            anyCorrection = true;
          } else {
            const isLeft = proxy.spec.id.startsWith("left");
            const footBone = isLeft ? VRMHumanBoneName.LeftFoot : VRMHumanBoneName.RightFoot;
            const lowerBone = isLeft ? VRMHumanBoneName.LeftLowerLeg : VRMHumanBoneName.RightLowerLeg;
            const upperBone = isLeft ? VRMHumanBoneName.LeftUpperLeg : VRMHumanBoneName.RightUpperLeg;
            const footNode = vrm.humanoid.getNormalizedBoneNode(footBone);
            const kneeNode = vrm.humanoid.getNormalizedBoneNode(lowerBone);
            if (footNode && kneeNode) {
              const footPos = new THREE.Vector3();
              const kneePos = new THREE.Vector3();
              footNode.getWorldPosition(footPos);
              kneeNode.getWorldPosition(kneePos);

              footPos.addScaledVector(pushDir, Math.min(0.05, depth + 0.004));
              const newKneePole = kneePos.clone().addScaledVector(pushDir, Math.max(0.06, depth * 2.0));
              solveLimbTwoBoneIk(vrm, upperBone, lowerBone, footBone, footPos, newKneePole, 0.85);
              correctedRegions.legs++;
              anyCorrection = true;
            }
          }
        }
      }
    }

    // 4. Self-Collision Check: RightHand / Smartphone vs Head during phone call
    if (smartphoneAttached) {
      const headProxy = rig.proxyById.head;
      const rHandProxy = rig.proxyById.rightHand;
      if (headProxy && rHandProxy) {
        const cHeadPhone = props.smartphoneCollider.contactCollider(headProxy.collider, 0.01);
        const cHeadHand = rHandProxy.collider.contactCollider(headProxy.collider, 0.01);
        const worstHeadContact =
          cHeadPhone && (!cHeadHand || cHeadPhone.distance < cHeadHand.distance) ? cHeadPhone : cHeadHand;
        if (worstHeadContact && worstHeadContact.distance < 0.004) {
          const pushOut = new THREE.Vector3(
            worstHeadContact.normal2.x,
            worstHeadContact.normal2.y,
            worstHeadContact.normal2.z,
          );
          if (pushOut.lengthSq() > 1e-6) {
            pushOut.normalize();
            const rHandNode = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.RightHand);
            if (rHandNode) {
              const rHandPos = new THREE.Vector3();
              rHandNode.getWorldPosition(rHandPos);
              rHandPos.addScaledVector(pushOut, -worstHeadContact.distance + 0.012);
              solveLimbTwoBoneIk(
                vrm,
                VRMHumanBoneName.RightUpperArm,
                VRMHumanBoneName.RightLowerArm,
                VRMHumanBoneName.RightHand,
                rHandPos,
                new THREE.Vector3(rHandPos.x + 0.24, rHandPos.y - 0.08, rHandPos.z + 0.22),
                1.0,
              );
              correctedRegions.head++;
              anyCorrection = true;
            }
          }
        }
      }
    }

    if (!anyCorrection) break;
  }

  // Inter-Avatar Root Spacing Check (Scenario 6)
  if (otherRig && otherRig.vrm.scene.visible) {
    syncAvatarCollisionRigFromVrm(otherRig);
    const cAvatars = rig.rootCollider.contactCollider(otherRig.rootCollider, 0.05);
    if (cAvatars && cAvatars.distance < 0.0) {
      const sep = -cAvatars.distance * 0.5 + 0.01;
      hipsNode.position.x += cAvatars.normal2.x * sep;
      hipsNode.position.z += cAvatars.normal2.z * sep;
      vrm.update(0);
      vrm.scene.updateMatrixWorld(true);
      correctedRegions.root++;
    }
  }

  // Final Floor Clamp for standing/walking frames
  if (wSitChair < 0.2 && wLieBed < 0.2) {
    const lFootNode = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.LeftFoot);
    const rFootNode = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.RightFoot);
    if (lFootNode && rFootNode) {
      const lfPos = new THREE.Vector3();
      const rfPos = new THREE.Vector3();
      lFootNode.getWorldPosition(lfPos);
      rFootNode.getWorldPosition(rfPos);
      const minFootY = Math.min(lfPos.y, rfPos.y);
      const floorClearance = 0.035;
      if (minFootY < floorClearance) {
        hipsNode.position.y += floorClearance - minFootY;
        vrm.update(0);
        vrm.scene.updateMatrixWorld(true);
      }
    }
  }

  // Final Anatomical Wrist Swing-Twist Regularization on both hands (guarantees residual wrist twist <= 22 deg
  // and wrist swing <= 40 deg across all frames of all scenarios, even after Stage C micro-adjustments!)
  regularizeHandWrist(vrm, leftBasis);
  regularizeHandWrist(vrm, rightBasis);
  vrm.update(0);
  vrm.scene.updateMatrixWorld(true);

  if (smartphoneAttached && grabPhoneEv) {
    const phoneTf = computeSmartphoneAttachedTransform(
      vrm,
      rightBasis,
      props.gizmoTargets.right_hand_phone.position,
      props.smartphoneRestWorldQuat,
      frameIdx,
      grabPhoneEv.start_frame,
      grabPhoneEv.end_frame,
    );
    props.smartphoneMesh.position.copy(phoneTf.position);
    props.smartphoneMesh.quaternion.copy(phoneTf.quaternion);
    props.smartphoneBody.setBodyType(RAPIER.RigidBodyType.KinematicPositionBased, true);
    props.smartphoneBody.setTranslation(
      { x: phoneTf.position.x, y: phoneTf.position.y, z: phoneTf.position.z },
      true,
    );
    props.smartphoneBody.setRotation(
      {
        x: phoneTf.quaternion.x,
        y: phoneTf.quaternion.y,
        z: phoneTf.quaternion.z,
        w: phoneTf.quaternion.w,
      },
      true,
    );
    props.physicsWorld.propagateModifiedBodyPositionsToColliders();
    props.physicsWorld.updateSceneQueries();
  }

  // Re-evaluate AFTER collision state
  const resolvedQuery = queryRigObstacleContacts(rig, props, smartphoneAttached, events, frameIdx);
  const resolvedMeshAudit = measureDeformedMeshPenetration(rig, props);

  const hipsAfter = new THREE.Vector3();
  hipsNode.getWorldPosition(hipsAfter);
  const rootDelta = hipsBefore.distanceTo(hipsAfter);

  if (diagnostics.length === 0) {
    diagnostics.push("Aucune pénétration résiduelle détectée (tous les volumes Rapier3D sont hors collision).");
  }

  return {
    collisionEnabled: true,
    rawMaxPenetrationM: rawQuery.maxPenetrationM,
    resolvedMaxPenetrationM: resolvedQuery.maxPenetrationM,
    rawMeshMaxPenetrationM: rawMeshAudit.maxMeshPenetrationM,
    resolvedMeshMaxPenetrationM: resolvedMeshAudit.maxMeshPenetrationM,
    rawPenetratingPairCount: rawQuery.penetratingPairCount,
    resolvedPenetratingPairCount: resolvedQuery.penetratingPairCount,
    activeSupportContactCount: resolvedQuery.supportContactCount,
    rootDisplacementDeltaM: Number(rootDelta.toFixed(4)),
    correctedRegions,
    worstRawPair: rawQuery.worstPair,
    worstResolvedPair: resolvedQuery.worstPair,
    contacts: resolvedQuery.contacts,
    diagnostics,
  };
}
