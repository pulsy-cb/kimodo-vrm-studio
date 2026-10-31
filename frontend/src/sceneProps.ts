/**
 * 3D Room Environment, Metric 0.5m Grid, Interactive Props, and Composite Rapier3D Physics World.
 *
 * Exact coordinates required by the specification:
 * - Desk (`Desk`): `(0.0, 0.0, -1.2)` with top surface at `y = 0.75m` (composite tabletop + 4 legs, open under-desk legroom)
 * - Laptop (`Laptop`): `(0.0, 0.76, -1.1)` with keyboard targets `(-0.12, 0.78, -1.05)` & `(0.12, 0.78, -1.05)`
 * - Smartphone (`Smartphone`): `(0.35, 0.76, -1.0)` (Dynamic when free/released, Kinematic when attached to hand)
 * - Chair (`Chair`): `(0.0, 0.0, -0.65)` with seat surface at `y = 0.46m`, backrest at `z = -0.44m`, and 4 legs
 * - Bed (`Bed`): `(2.0, 0.0, 0.0)` with mattress surface at `y = 0.50m`, pillow at `(2.0, 0.545, -0.72)`, headboard at `z = -1.03m`
 */

import RAPIER from "@dimforge/rapier3d-compat";
import * as THREE from "three";

export interface ObstacleColliderInfo {
  id: string;
  category:
    | "floor"
    | "desk"
    | "laptop"
    | "chair"
    | "bed"
    | "smartphone"
    | "mug"
    | "gamepad"
    | "sheet"
    | "desk_button"
    | "custom";
  supportTopY?: number;
  collider: RAPIER.Collider;
  body: RAPIER.RigidBody;
  debugMesh?: THREE.LineSegments;
}

export interface StudioProps {
  rootGroup: THREE.Group;
  deskGroup: THREE.Group;
  laptopGroup: THREE.Group;
  smartphoneMesh: THREE.Group;
  smartphoneRestWorldPos: THREE.Vector3;
  smartphoneRestWorldQuat: THREE.Quaternion;
  mugMesh: THREE.Group;
  mugRestWorldPos: THREE.Vector3;
  mugRestWorldQuat: THREE.Quaternion;
  gamepadMesh: THREE.Group;
  gamepadRestWorldPos: THREE.Vector3;
  gamepadRestWorldQuat: THREE.Quaternion;
  sheetMesh: THREE.Group;
  sheetRestWorldPos: THREE.Vector3;
  sheetRestWorldQuat: THREE.Quaternion;
  deskButtonGroup: THREE.Group;
  deskButtonPlunger: THREE.Mesh;
  deskButtonRestWorldPos: THREE.Vector3;
  deskButtonRestWorldQuat: THREE.Quaternion;
  customPropMesh: THREE.Group;
  customPropRestWorldPos: THREE.Vector3;
  customPropRestWorldQuat: THREE.Quaternion;
  interactableMeshesById: Record<string, THREE.Group>;
  chairGroup: THREE.Group;
  bedGroup: THREE.Group;
  gizmoGroup: THREE.Group;
  furnitureDebugGroup: THREE.Group;
  gizmoTargets: Record<string, THREE.Mesh>;
  physicsWorld: RAPIER.World;
  smartphoneBody: RAPIER.RigidBody;
  smartphoneCollider: RAPIER.Collider;
  obstacleColliders: ObstacleColliderInfo[];
  obstacleByHandle: Map<number, ObstacleColliderInfo>;
}

// Collision group bitmasks (16-bit membership in upper 16 bits, 16-bit filter in lower 16 bits)
export const CG_ENVIRONMENT = 0x0001;
export const CG_DYNAMIC_PROP = 0x0002;
export const CG_AVATAR_A = 0x0004;
export const CG_AVATAR_B = 0x0008;

export function packInteractionGroups(memberships: number, filter: number): number {
  return ((memberships & 0xffff) << 16) | (filter & 0xffff);
}

function createTextBadgeSprite(text: string, colorHex = "#79c0ff"): THREE.Sprite {
  const canvas = document.createElement("canvas");
  canvas.width = 320;
  canvas.height = 64;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    ctx.fillStyle = "rgba(13, 17, 23, 0.82)";
    ctx.strokeStyle = colorHex;
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.roundRect(4, 4, 312, 56, 10);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = "#e6edf3";
    ctx.font = "bold 20px monospace";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(text, 160, 33);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  const mat = new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true });
  const sprite = new THREE.Sprite(mat);
  sprite.scale.set(0.55, 0.11, 1.0);
  return sprite;
}

function createBoxWireframe(
  hx: number,
  hy: number,
  hz: number,
  pos: [number, number, number],
  colorHex = 0x38bdf8,
  rotX = 0,
): THREE.LineSegments {
  const geo = new THREE.EdgesGeometry(new THREE.BoxGeometry(hx * 2, hy * 2, hz * 2));
  const mat = new THREE.LineBasicMaterial({ color: colorHex, transparent: true, opacity: 0.65 });
  const seg = new THREE.LineSegments(geo, mat);
  seg.position.set(pos[0], pos[1], pos[2]);
  if (rotX !== 0) {
    seg.rotation.x = rotX;
  }
  return seg;
}

export async function createStudioRoomAndPhysics(scene: THREE.Scene): Promise<StudioProps> {
  await RAPIER.init();
  const physicsWorld = new RAPIER.World({ x: 0.0, y: -9.81, z: 0.0 });

  const rootGroup = new THREE.Group();
  rootGroup.name = "StudioRoomEnvironment";
  scene.add(rootGroup);

  const furnitureDebugGroup = new THREE.Group();
  furnitureDebugGroup.name = "FurnitureDebugColliders";
  furnitureDebugGroup.visible = false;
  rootGroup.add(furnitureDebugGroup);

  const obstacleColliders: ObstacleColliderInfo[] = [];
  const obstacleByHandle = new Map<number, ObstacleColliderInfo>();

  const registerObstacle = (info: ObstacleColliderInfo) => {
    obstacleColliders.push(info);
    obstacleByHandle.set(info.collider.handle, info);
    if (info.debugMesh) {
      furnitureDebugGroup.add(info.debugMesh);
    }
  };

  const envGroups = packInteractionGroups(
    CG_ENVIRONMENT,
    CG_DYNAMIC_PROP | CG_AVATAR_A | CG_AVATAR_B,
  );

  // 1. Floor shadow receiver + 0.5m metric grid (8m x 8m -> 16 divisions = 0.5m per cell)
  const floorGeo = new THREE.PlaneGeometry(10, 10);
  const floorMat = new THREE.MeshStandardMaterial({
    color: 0x121820,
    roughness: 0.88,
    metalness: 0.08,
  });
  const floorMesh = new THREE.Mesh(floorGeo, floorMat);
  floorMesh.rotation.x = -Math.PI / 2;
  floorMesh.receiveShadow = true;
  floorMesh.name = "Floor";
  rootGroup.add(floorMesh);

  const gridHelper = new THREE.GridHelper(8, 16, 0x2f81f7, 0x222c3a);
  gridHelper.position.y = 0.002;
  rootGroup.add(gridHelper);

  // Ground physics collider (top surface at y = 0.00m)
  const groundBody = physicsWorld.createRigidBody(RAPIER.RigidBodyDesc.fixed());
  const groundCol = physicsWorld.createCollider(
    RAPIER.ColliderDesc.cuboid(5.0, 0.05, 5.0)
      .setTranslation(0, -0.05, 0)
      .setCollisionGroups(envGroups)
      .setFriction(0.8),
    groundBody,
  );
  registerObstacle({
    id: "floor",
    category: "floor",
    supportTopY: 0.0,
    collider: groundCol,
    body: groundBody,
  });

  // 2. Desk (`Desk`) at (0.0, 0.0, -1.2), top surface at y = 0.75m
  // Composite colliders: tabletop at y=0.73m (half-height 0.02m -> [0.71m, 0.75m]) + 4 corner legs, leaving under-desk space open!
  const deskGroup = new THREE.Group();
  deskGroup.name = "Desk";
  deskGroup.position.set(0.0, 0.0, -1.2);
  rootGroup.add(deskGroup);

  const woodMat = new THREE.MeshStandardMaterial({ color: 0x5c4033, roughness: 0.65, metalness: 0.05 });
  const darkMetalMat = new THREE.MeshStandardMaterial({ color: 0x262d38, roughness: 0.45, metalness: 0.65 });

  const deskTop = new THREE.Mesh(new THREE.BoxGeometry(1.36, 0.04, 0.68), woodMat);
  deskTop.position.set(0.0, 0.73, 0.0);
  deskTop.castShadow = true;
  deskTop.receiveShadow = true;
  deskGroup.add(deskTop);

  const deskBody = physicsWorld.createRigidBody(RAPIER.RigidBodyDesc.fixed());
  const deskTopCol = physicsWorld.createCollider(
    RAPIER.ColliderDesc.cuboid(0.68, 0.02, 0.34)
      .setTranslation(0.0, 0.73, -1.2)
      .setCollisionGroups(envGroups)
      .setFriction(0.7),
    deskBody,
  );
  registerObstacle({
    id: "desk_top",
    category: "desk",
    supportTopY: 0.75,
    collider: deskTopCol,
    body: deskBody,
    debugMesh: createBoxWireframe(0.68, 0.02, 0.34, [0.0, 0.73, -1.2], 0x38bdf8),
  });

  const deskLegCoords: [string, number, number][] = [
    ["desk_leg_bl", -0.62, -0.28],
    ["desk_leg_br", 0.62, -0.28],
    ["desk_leg_fl", -0.62, 0.28],
    ["desk_leg_fr", 0.62, 0.28],
  ];
  for (const [legId, lx, lz] of deskLegCoords) {
    const leg = new THREE.Mesh(new THREE.BoxGeometry(0.04, 0.71, 0.04), darkMetalMat);
    leg.position.set(lx, 0.355, lz);
    leg.castShadow = true;
    deskGroup.add(leg);

    const legCol = physicsWorld.createCollider(
      RAPIER.ColliderDesc.cuboid(0.02, 0.355, 0.02)
        .setTranslation(lx, 0.355, -1.2 + lz)
        .setCollisionGroups(envGroups),
      deskBody,
    );
    registerObstacle({
      id: legId,
      category: "desk",
      collider: legCol,
      body: deskBody,
      debugMesh: createBoxWireframe(0.02, 0.355, 0.02, [lx, 0.355, -1.2 + lz], 0x38bdf8),
    });
  }

  const deskLabel = createTextBadgeSprite("Desk (0, 0.75, -1.2)");
  deskLabel.position.set(0.0, 1.18, 0.0);
  deskGroup.add(deskLabel);

  // 3. Laptop (`Laptop`) at (0.0, 0.76, -1.1) with keyboard targets at (±0.12, 0.78, -1.05)
  const laptopGroup = new THREE.Group();
  laptopGroup.name = "Laptop";
  laptopGroup.position.set(0.0, 0.76, -1.1);
  rootGroup.add(laptopGroup);

  const aluMat = new THREE.MeshStandardMaterial({ color: 0x8d96a5, roughness: 0.32, metalness: 0.75 });
  const kbMat = new THREE.MeshStandardMaterial({ color: 0x1a1e26, roughness: 0.6, metalness: 0.2 });
  const screenGlowMat = new THREE.MeshStandardMaterial({
    color: 0x16335b,
    emissive: 0x1f6feb,
    emissiveIntensity: 0.6,
    roughness: 0.2,
  });

  const laptopBase = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.016, 0.26), aluMat);
  laptopBase.position.set(0.0, 0.008, 0.04);
  laptopBase.castShadow = true;
  laptopGroup.add(laptopBase);

  const keyboardDeck = new THREE.Mesh(new THREE.BoxGeometry(0.31, 0.006, 0.14), kbMat);
  keyboardDeck.position.set(0.0, 0.017, 0.05);
  laptopGroup.add(keyboardDeck);

  const screenPanel = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.23, 0.012), aluMat);
  screenPanel.position.set(0.0, 0.12, -0.09);
  screenPanel.rotation.x = -0.18;
  screenPanel.castShadow = true;
  laptopGroup.add(screenPanel);

  const screenDisplay = new THREE.Mesh(new THREE.PlaneGeometry(0.33, 0.20), screenGlowMat);
  screenDisplay.position.set(0.0, 0.12, -0.082);
  screenDisplay.rotation.x = -0.18;
  laptopGroup.add(screenDisplay);

  const laptopBaseCol = physicsWorld.createCollider(
    RAPIER.ColliderDesc.cuboid(0.18, 0.01, 0.13)
      .setTranslation(0.0, 0.766, -1.06)
      .setCollisionGroups(envGroups),
    deskBody,
  );
  registerObstacle({
    id: "laptop_base",
    category: "laptop",
    supportTopY: 0.776,
    collider: laptopBaseCol,
    body: deskBody,
    debugMesh: createBoxWireframe(0.18, 0.01, 0.13, [0.0, 0.766, -1.06], 0x818cf8),
  });

  const screenRot = new THREE.Quaternion().setFromEuler(new THREE.Euler(-0.18, 0, 0));
  const laptopScreenCol = physicsWorld.createCollider(
    RAPIER.ColliderDesc.cuboid(0.18, 0.115, 0.008)
      .setTranslation(0.0, 0.88, -1.19)
      .setRotation({ x: screenRot.x, y: screenRot.y, z: screenRot.z, w: screenRot.w })
      .setCollisionGroups(envGroups),
    deskBody,
  );
  registerObstacle({
    id: "laptop_screen",
    category: "laptop",
    collider: laptopScreenCol,
    body: deskBody,
    debugMesh: createBoxWireframe(0.18, 0.115, 0.008, [0.0, 0.88, -1.19], 0x818cf8, -0.18),
  });

  // 4. Smartphone (`Smartphone`) at (0.35, 0.76, -1.0)
  // Dynamic rigid body when free on desk (subject to gravity & table support), Kinematic when held by rightHand
  const smartphoneMesh = new THREE.Group();
  smartphoneMesh.name = "Smartphone";
  const smartphoneRestWorldPos = new THREE.Vector3(0.35, 0.76, -1.0);
  const smartphoneRestWorldQuat = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0.15, 0));
  smartphoneMesh.position.copy(smartphoneRestWorldPos);
  smartphoneMesh.quaternion.copy(smartphoneRestWorldQuat);
  rootGroup.add(smartphoneMesh);

  const phoneBodyMat = new THREE.MeshStandardMaterial({ color: 0x11151c, roughness: 0.25, metalness: 0.8 });
  const phoneScreenMat = new THREE.MeshStandardMaterial({
    color: 0x2ea043,
    emissive: 0x238636,
    emissiveIntensity: 0.75,
    roughness: 0.15,
  });
  const phoneBox = new THREE.Mesh(new THREE.BoxGeometry(0.076, 0.012, 0.152), phoneBodyMat);
  phoneBox.castShadow = true;
  smartphoneMesh.add(phoneBox);

  const phoneScreen = new THREE.Mesh(new THREE.PlaneGeometry(0.068, 0.14), phoneScreenMat);
  phoneScreen.rotation.x = -Math.PI / 2;
  phoneScreen.position.y = 0.0065;
  smartphoneMesh.add(phoneScreen);

  const smartphoneBody = physicsWorld.createRigidBody(
    RAPIER.RigidBodyDesc.dynamic()
      .setTranslation(smartphoneRestWorldPos.x, smartphoneRestWorldPos.y, smartphoneRestWorldPos.z)
      .setRotation({
        x: smartphoneRestWorldQuat.x,
        y: smartphoneRestWorldQuat.y,
        z: smartphoneRestWorldQuat.z,
        w: smartphoneRestWorldQuat.w,
      })
      .setLinearDamping(4.0)
      .setAngularDamping(6.0)
      .setCanSleep(false),
  );
  const phoneGroups = packInteractionGroups(
    CG_DYNAMIC_PROP,
    CG_ENVIRONMENT | CG_AVATAR_A | CG_AVATAR_B,
  );
  const smartphoneCollider = physicsWorld.createCollider(
    RAPIER.ColliderDesc.cuboid(0.038, 0.006, 0.076)
      .setCollisionGroups(phoneGroups)
      .setFriction(0.85)
      .setRestitution(0.05)
      .setDensity(400.0),
    smartphoneBody,
  );
  const phoneDebugMesh = createBoxWireframe(0.038, 0.006, 0.076, [0.35, 0.76, -1.0], 0x4ade80);
  registerObstacle({
    id: "smartphone",
    category: "smartphone",
    collider: smartphoneCollider,
    body: smartphoneBody,
    debugMesh: phoneDebugMesh,
  });

  // 5. Chair (`Chair`) at (0.0, 0.0, -0.65), seat surface at y = 0.46m, facing the desk (-Z)
  // Composite colliders: seat cushion + backrest at z = -0.44m + 4 chair legs
  const chairGroup = new THREE.Group();
  chairGroup.name = "Chair";
  chairGroup.position.set(0.0, 0.0, -0.65);
  rootGroup.add(chairGroup);

  const cushionMat = new THREE.MeshStandardMaterial({ color: 0x253549, roughness: 0.7, metalness: 0.1 });
  const seatMesh = new THREE.Mesh(new THREE.BoxGeometry(0.48, 0.05, 0.46), cushionMat);
  seatMesh.position.set(0.0, 0.435, 0.0);
  seatMesh.castShadow = true;
  seatMesh.receiveShadow = true;
  chairGroup.add(seatMesh);

  const backrestMesh = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.42, 0.045), cushionMat);
  backrestMesh.position.set(0.0, 0.67, 0.21);
  backrestMesh.castShadow = true;
  chairGroup.add(backrestMesh);

  const chairBody = physicsWorld.createRigidBody(RAPIER.RigidBodyDesc.fixed());
  const chairSeatCol = physicsWorld.createCollider(
    RAPIER.ColliderDesc.cuboid(0.24, 0.025, 0.23)
      .setTranslation(0.0, 0.435, -0.65)
      .setCollisionGroups(envGroups)
      .setFriction(0.75),
    chairBody,
  );
  registerObstacle({
    id: "chair_seat",
    category: "chair",
    supportTopY: 0.46,
    collider: chairSeatCol,
    body: chairBody,
    debugMesh: createBoxWireframe(0.24, 0.025, 0.23, [0.0, 0.435, -0.65], 0xf59e0b),
  });

  const chairBackrestCol = physicsWorld.createCollider(
    RAPIER.ColliderDesc.cuboid(0.23, 0.21, 0.0225)
      .setTranslation(0.0, 0.67, -0.44)
      .setCollisionGroups(envGroups),
    chairBody,
  );
  registerObstacle({
    id: "chair_backrest",
    category: "chair",
    collider: chairBackrestCol,
    body: chairBody,
    debugMesh: createBoxWireframe(0.23, 0.21, 0.0225, [0.0, 0.67, -0.44], 0xf59e0b),
  });

  const chairLegCoords: [string, number, number][] = [
    ["chair_leg_fl", -0.2, -0.19],
    ["chair_leg_fr", 0.2, -0.19],
    ["chair_leg_bl", -0.2, 0.19],
    ["chair_leg_br", 0.2, 0.19],
  ];
  for (const [cLegId, cx, cz] of chairLegCoords) {
    const cLeg = new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.018, 0.41, 10), darkMetalMat);
    cLeg.position.set(cx, 0.205, cz);
    cLeg.castShadow = true;
    chairGroup.add(cLeg);

    const cLegCol = physicsWorld.createCollider(
      RAPIER.ColliderDesc.capsule(0.185, 0.018)
        .setTranslation(cx, 0.205, -0.65 + cz)
        .setCollisionGroups(envGroups),
      chairBody,
    );
    registerObstacle({
      id: cLegId,
      category: "chair",
      collider: cLegCol,
      body: chairBody,
      debugMesh: createBoxWireframe(0.018, 0.205, 0.018, [cx, 0.205, -0.65 + cz], 0xf59e0b),
    });
  }

  const chairLabel = createTextBadgeSprite("Chair (0, 0.46, -0.65)");
  chairLabel.position.set(0.0, 0.98, 0.0);
  chairGroup.add(chairLabel);

  // 6. Bed (`Bed`) at (2.0, 0.0, 0.0), mattress top surface at y = 0.50m
  // Composite colliders: mattress + frame (top y = 0.50m), pillow (top y = 0.585m), headboard at z = -1.03m
  const bedGroup = new THREE.Group();
  bedGroup.name = "Bed";
  bedGroup.position.set(2.0, 0.0, 0.0);
  rootGroup.add(bedGroup);

  const frameMat = new THREE.MeshStandardMaterial({ color: 0x3b2d24, roughness: 0.7 });
  const mattressMat = new THREE.MeshStandardMaterial({ color: 0xd0d8e4, roughness: 0.82 });
  const blanketMat = new THREE.MeshStandardMaterial({ color: 0x24466e, roughness: 0.85 });
  const pillowMat = new THREE.MeshStandardMaterial({ color: 0xf0f4f8, roughness: 0.75 });

  const bedFrame = new THREE.Mesh(new THREE.BoxGeometry(1.16, 0.26, 2.06), frameMat);
  bedFrame.position.set(0.0, 0.13, 0.0);
  bedFrame.castShadow = true;
  bedFrame.receiveShadow = true;
  bedGroup.add(bedFrame);

  const mattress = new THREE.Mesh(new THREE.BoxGeometry(1.10, 0.24, 2.00), mattressMat);
  mattress.position.set(0.0, 0.38, 0.0);
  mattress.castShadow = true;
  mattress.receiveShadow = true;
  bedGroup.add(mattress);

  const blanket = new THREE.Mesh(new THREE.BoxGeometry(1.11, 0.02, 1.35), blanketMat);
  blanket.position.set(0.0, 0.502, 0.30);
  bedGroup.add(blanket);

  const pillow = new THREE.Mesh(new THREE.BoxGeometry(0.68, 0.09, 0.36), pillowMat);
  pillow.position.set(0.0, 0.54, -0.72);
  pillow.castShadow = true;
  bedGroup.add(pillow);

  const headboard = new THREE.Mesh(new THREE.BoxGeometry(1.16, 0.88, 0.07), frameMat);
  headboard.position.set(0.0, 0.44, -1.03);
  headboard.castShadow = true;
  bedGroup.add(headboard);

  const bedLabel = createTextBadgeSprite("Bed (2.0, 0.50, 0.0)");
  bedLabel.position.set(0.0, 1.05, -0.8);
  bedGroup.add(bedLabel);

  const bedBody = physicsWorld.createRigidBody(RAPIER.RigidBodyDesc.fixed());
  const bedMattressCol = physicsWorld.createCollider(
    RAPIER.ColliderDesc.cuboid(0.55, 0.25, 1.0)
      .setTranslation(2.0, 0.25, 0.0)
      .setCollisionGroups(envGroups)
      .setFriction(0.8),
    bedBody,
  );
  registerObstacle({
    id: "bed_mattress",
    category: "bed",
    supportTopY: 0.50,
    collider: bedMattressCol,
    body: bedBody,
    debugMesh: createBoxWireframe(0.55, 0.25, 1.0, [2.0, 0.25, 0.0], 0xf472b6),
  });

  const bedPillowCol = physicsWorld.createCollider(
    RAPIER.ColliderDesc.cuboid(0.34, 0.042, 0.18)
      .setTranslation(2.0, 0.542, -0.72)
      .setCollisionGroups(envGroups),
    bedBody,
  );
  registerObstacle({
    id: "bed_pillow",
    category: "bed",
    supportTopY: 0.584,
    collider: bedPillowCol,
    body: bedBody,
    debugMesh: createBoxWireframe(0.34, 0.042, 0.18, [2.0, 0.542, -0.72], 0xf472b6),
  });

  const bedHeadboardCol = physicsWorld.createCollider(
    RAPIER.ColliderDesc.cuboid(0.58, 0.44, 0.035)
      .setTranslation(2.0, 0.44, -1.03)
      .setCollisionGroups(envGroups),
    bedBody,
  );
  registerObstacle({
    id: "bed_headboard",
    category: "bed",
    collider: bedHeadboardCol,
    body: bedBody,
    debugMesh: createBoxWireframe(0.58, 0.44, 0.035, [2.0, 0.44, -1.03], 0xf472b6),
  });

  // 7. Interactive 3D Target Spheres (`gizmoTargets`) for TransformControls
  const gizmoGroup = new THREE.Group();
  gizmoGroup.name = "IKGizmoTargets";
  rootGroup.add(gizmoGroup);

  const makeTargetSphere = (name: string, pos: [number, number, number], colorHex: number): THREE.Mesh => {
    const geo = new THREE.SphereGeometry(0.015, 16, 16);
    const mat = new THREE.MeshStandardMaterial({
      color: colorHex,
      emissive: colorHex,
      emissiveIntensity: 0.55,
      roughness: 0.2,
      transparent: true,
      opacity: 0.42,
      depthWrite: false,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = name;
    mesh.position.set(pos[0], pos[1], pos[2]);
    gizmoGroup.add(mesh);
    return mesh;
  };

  const gizmoTargets: Record<string, THREE.Mesh> = {
    right_hand_phone: makeTargetSphere("right_hand_phone", [0.35, 0.76, -1.0], 0x3fb950),
    left_hand_kb: makeTargetSphere("left_hand_kb", [-0.12, 0.78, -1.05], 0x58a6ff),
    right_hand_kb: makeTargetSphere("right_hand_kb", [0.12, 0.78, -1.05], 0xd2a8ff),
    chair_seat: makeTargetSphere("chair_seat", [0.0, 0.48, -0.65], 0xf0883e),
    bed_center: makeTargetSphere("bed_center", [2.0, 0.54, 0.0], 0xff7b72),
    mug_target: makeTargetSphere("mug_target", [-0.36, 0.799, -0.96], 0xf59e0b),
    gamepad_target: makeTargetSphere("gamepad_target", [0.12, 0.785, -0.80], 0xa855f7),
    button_target: makeTargetSphere("button_target", [-0.28, 0.764, -0.94], 0xef4444),
  };

  // 8. Mug (`Mug`) with cylindrical body + side handle (+X) at (-0.36, 0.799, -0.96)
  const mugMesh = new THREE.Group();
  mugMesh.name = "Mug";
  const mugRestWorldPos = new THREE.Vector3(-0.36, 0.799, -0.96);
  const mugRestWorldQuat = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0.35, 0));
  mugMesh.position.copy(mugRestWorldPos);
  mugMesh.quaternion.copy(mugRestWorldQuat);
  rootGroup.add(mugMesh);

  const ceramicMat = new THREE.MeshStandardMaterial({ color: 0xe2e8f0, roughness: 0.28, metalness: 0.1 });
  const coffeeMat = new THREE.MeshStandardMaterial({ color: 0x3b1f0e, roughness: 0.2, metalness: 0.05 });
  const mugCyl = new THREE.Mesh(new THREE.CylinderGeometry(0.042, 0.039, 0.098, 24), ceramicMat);
  mugCyl.castShadow = true;
  mugMesh.add(mugCyl);

  const coffeeLiquid = new THREE.Mesh(new THREE.CircleGeometry(0.037, 20), coffeeMat);
  coffeeLiquid.rotation.x = -Math.PI / 2;
  coffeeLiquid.position.y = 0.042;
  mugMesh.add(coffeeLiquid);

  const mugHandle = new THREE.Mesh(
    new THREE.TorusGeometry(0.028, 0.0065, 12, 24, Math.PI * 1.15),
    ceramicMat,
  );
  mugHandle.rotation.z = -Math.PI * 0.575;
  mugHandle.position.set(0.042, 0.0, 0.0);
  mugHandle.castShadow = true;
  mugMesh.add(mugHandle);

  // 9. Gamepad (`Gamepad`) dual-grip controller at (0.12, 0.785, -0.80)
  const gamepadMesh = new THREE.Group();
  gamepadMesh.name = "Gamepad";
  const gamepadRestWorldPos = new THREE.Vector3(0.12, 0.785, -0.80);
  const gamepadRestWorldQuat = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.22, 0, 0));
  gamepadMesh.position.copy(gamepadRestWorldPos);
  gamepadMesh.quaternion.copy(gamepadRestWorldQuat);
  rootGroup.add(gamepadMesh);

  const padBodyMat = new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.35, metalness: 0.45 });
  const padAccentMat = new THREE.MeshStandardMaterial({
    color: 0x6366f1,
    emissive: 0x4f46e5,
    emissiveIntensity: 0.35,
    roughness: 0.25,
  });
  const padCore = new THREE.Mesh(new THREE.BoxGeometry(0.112, 0.026, 0.068), padBodyMat);
  padCore.castShadow = true;
  gamepadMesh.add(padCore);

  const leftHorn = new THREE.Mesh(new THREE.CapsuleGeometry(0.018, 0.058, 8, 12), padBodyMat);
  leftHorn.rotation.x = Math.PI * 0.42;
  leftHorn.rotation.z = -0.18;
  leftHorn.position.set(-0.062, -0.006, 0.018);
  gamepadMesh.add(leftHorn);

  const rightHorn = new THREE.Mesh(new THREE.CapsuleGeometry(0.018, 0.058, 8, 12), padBodyMat);
  rightHorn.rotation.x = Math.PI * 0.42;
  rightHorn.rotation.z = 0.18;
  rightHorn.position.set(0.062, -0.006, 0.018);
  gamepadMesh.add(rightHorn);

  const stickL = new THREE.Mesh(new THREE.CylinderGeometry(0.010, 0.006, 0.014, 12), padAccentMat);
  stickL.position.set(-0.032, 0.018, 0.008);
  gamepadMesh.add(stickL);

  const stickR = new THREE.Mesh(new THREE.CylinderGeometry(0.010, 0.006, 0.014, 12), padAccentMat);
  stickR.position.set(0.032, 0.018, -0.006);
  gamepadMesh.add(stickR);

  // 10. Sheet (`Sheet` — Thin Mesh A4 Document 210x1.8x297mm) for single-hand pinch & inter-avatar handover
  const sheetMesh = new THREE.Group();
  sheetMesh.name = "Sheet";
  const sheetRestWorldPos = new THREE.Vector3(0.02, 1.02, 0.48);
  const sheetRestWorldQuat = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.12, 0, 0));
  sheetMesh.position.copy(sheetRestWorldPos);
  sheetMesh.quaternion.copy(sheetRestWorldQuat);
  sheetMesh.visible = false; // Enabled automatically in handover / sheet scenarios
  rootGroup.add(sheetMesh);

  const paperMat = new THREE.MeshStandardMaterial({
    color: 0xf8fafc,
    roughness: 0.65,
    metalness: 0.02,
    side: THREE.DoubleSide,
  });
  const headerMat = new THREE.MeshStandardMaterial({ color: 0x2563eb, roughness: 0.4 });
  const paperBox = new THREE.Mesh(new THREE.BoxGeometry(0.210, 0.0018, 0.297), paperMat);
  paperBox.castShadow = true;
  sheetMesh.add(paperBox);

  const headerStripe = new THREE.Mesh(new THREE.BoxGeometry(0.175, 0.0022, 0.018), headerMat);
  headerStripe.position.set(0, 0.0005, -0.105);
  sheetMesh.add(headerStripe);

  // 11. Desk Push-Button (`DeskButton`) at (-0.28, 0.764, -0.94)
  const deskButtonGroup = new THREE.Group();
  deskButtonGroup.name = "DeskButton";
  const deskButtonRestWorldPos = new THREE.Vector3(-0.28, 0.764, -0.94);
  const deskButtonRestWorldQuat = new THREE.Quaternion();
  deskButtonGroup.position.copy(deskButtonRestWorldPos);
  rootGroup.add(deskButtonGroup);

  const btnBase = new THREE.Mesh(
    new THREE.CylinderGeometry(0.032, 0.034, 0.016, 20),
    darkMetalMat,
  );
  btnBase.position.y = -0.004;
  deskButtonGroup.add(btnBase);

  const btnCapMat = new THREE.MeshStandardMaterial({
    color: 0xef4444,
    emissive: 0xdc2626,
    emissiveIntensity: 0.45,
    roughness: 0.25,
  });
  const deskButtonPlunger = new THREE.Mesh(
    new THREE.CylinderGeometry(0.022, 0.024, 0.014, 20),
    btnCapMat,
  );
  deskButtonPlunger.position.y = 0.010;
  deskButtonGroup.add(deskButtonPlunger);

  // 12. Custom Imported / Level-2 / Level-3 Prop (`CustomProp`)
  const customPropMesh = new THREE.Group();
  customPropMesh.name = "CustomProp";
  const customPropRestWorldPos = new THREE.Vector3(0.35, 0.78, -0.96);
  const customPropRestWorldQuat = new THREE.Quaternion();
  customPropMesh.position.copy(customPropRestWorldPos);
  customPropMesh.visible = false;
  rootGroup.add(customPropMesh);

  const customBoxMesh = new THREE.Mesh(
    new THREE.BoxGeometry(0.08, 0.08, 0.08),
    new THREE.MeshStandardMaterial({ color: 0x38bdf8, roughness: 0.3, metalness: 0.3 }),
  );
  customBoxMesh.castShadow = true;
  customPropMesh.add(customBoxMesh);

  const interactableMeshesById: Record<string, THREE.Group> = {
    smartphone: smartphoneMesh,
    smartphone_xl: smartphoneMesh,
    mug: mugMesh,
    gamepad: gamepadMesh,
    sheet: sheetMesh,
    desk_button: deskButtonGroup,
    laptop_keyboard: laptopGroup,
    custom_prop: customPropMesh,
  };

  return {
    rootGroup,
    deskGroup,
    laptopGroup,
    smartphoneMesh,
    smartphoneRestWorldPos,
    smartphoneRestWorldQuat,
    mugMesh,
    mugRestWorldPos,
    mugRestWorldQuat,
    gamepadMesh,
    gamepadRestWorldPos,
    gamepadRestWorldQuat,
    sheetMesh,
    sheetRestWorldPos,
    sheetRestWorldQuat,
    deskButtonGroup,
    deskButtonPlunger,
    deskButtonRestWorldPos,
    deskButtonRestWorldQuat,
    customPropMesh,
    customPropRestWorldPos,
    customPropRestWorldQuat,
    interactableMeshesById,
    chairGroup,
    bedGroup,
    gizmoGroup,
    furnitureDebugGroup,
    gizmoTargets,
    physicsWorld,
    smartphoneBody,
    smartphoneCollider,
    obstacleColliders,
    obstacleByHandle,
  };
}
