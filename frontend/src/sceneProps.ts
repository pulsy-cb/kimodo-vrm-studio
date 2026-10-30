/**
 * 3D Room Environment, Metric 0.5m Grid, Interactive Props, and Rapier3D Physics World.
 *
 * Exact coordinates required by the specification:
 * - Desk (`Desk`): `(0.0, 0.0, -1.2)` with top surface at `y = 0.75m`
 * - Laptop (`Laptop`): `(0.0, 0.76, -1.1)` with keyboard targets `(-0.12, 0.78, -1.05)` & `(0.12, 0.78, -1.05)`
 * - Smartphone (`Smartphone`): `(0.35, 0.76, -1.0)`
 * - Chair (`Chair`): `(0.0, 0.0, -0.65)` with seat surface at `y = 0.46m`
 * - Bed (`Bed`): `(2.0, 0.0, 0.0)` with mattress surface at `y = 0.50m`
 */

import RAPIER from "@dimforge/rapier3d-compat";
import * as THREE from "three";

export interface StudioProps {
  rootGroup: THREE.Group;
  deskGroup: THREE.Group;
  laptopGroup: THREE.Group;
  smartphoneMesh: THREE.Group;
  smartphoneRestWorldPos: THREE.Vector3;
  smartphoneRestWorldQuat: THREE.Quaternion;
  chairGroup: THREE.Group;
  bedGroup: THREE.Group;
  gizmoGroup: THREE.Group;
  gizmoTargets: Record<string, THREE.Mesh>;
  physicsWorld: RAPIER.World;
  smartphoneBody: RAPIER.RigidBody;
}

function createTextBadgeSprite(text: string, colorHex = "#79c0ff"): THREE.Sprite {
  const canvas = document.createElement("canvas");
  canvas.width = 320;
  canvas.height = 64;
  const ctx = canvas.getContext("2d")!;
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

  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  const mat = new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true });
  const sprite = new THREE.Sprite(mat);
  sprite.scale.set(0.55, 0.11, 1.0);
  return sprite;
}

export async function createStudioRoomAndPhysics(scene: THREE.Scene): Promise<StudioProps> {
  await RAPIER.init();
  const physicsWorld = new RAPIER.World({ x: 0.0, y: -9.81, z: 0.0 });

  const rootGroup = new THREE.Group();
  rootGroup.name = "StudioRoomEnvironment";
  scene.add(rootGroup);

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

  // Ground physics collider
  const groundBody = physicsWorld.createRigidBody(RAPIER.RigidBodyDesc.fixed());
  physicsWorld.createCollider(RAPIER.ColliderDesc.cuboid(5.0, 0.05, 5.0).setTranslation(0, -0.05, 0), groundBody);

  // 2. Desk (`Desk`) at (0.0, 0.0, -1.2), top surface at y = 0.75m
  const deskGroup = new THREE.Group();
  deskGroup.name = "Desk";
  deskGroup.position.set(0.0, 0.0, -1.2);
  rootGroup.add(deskGroup);

  const woodMat = new THREE.MeshStandardMaterial({ color: 0x5c4033, roughness: 0.65, metalness: 0.05 });
  const darkMetalMat = new THREE.MeshStandardMaterial({ color: 0x262d38, roughness: 0.45, metalness: 0.65 });

  // Tabletop: thickness 0.04m, top at y = 0.75m -> center at y = 0.73m
  const deskTop = new THREE.Mesh(new THREE.BoxGeometry(1.36, 0.04, 0.68), woodMat);
  deskTop.position.set(0.0, 0.73, 0.0);
  deskTop.castShadow = true;
  deskTop.receiveShadow = true;
  deskGroup.add(deskTop);

  for (const [lx, lz] of [
    [-0.62, -0.28],
    [0.62, -0.28],
    [-0.62, 0.28],
    [0.62, 0.28],
  ]) {
    const leg = new THREE.Mesh(new THREE.BoxGeometry(0.04, 0.71, 0.04), darkMetalMat);
    leg.position.set(lx, 0.355, lz);
    leg.castShadow = true;
    deskGroup.add(leg);
  }

  const deskLabel = createTextBadgeSprite("Desk (0, 0.75, -1.2)");
  deskLabel.position.set(0.0, 1.18, 0.0);
  deskGroup.add(deskLabel);

  const deskBody = physicsWorld.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(0.0, 0.73, -1.2));
  physicsWorld.createCollider(RAPIER.ColliderDesc.cuboid(0.68, 0.02, 0.34), deskBody);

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

  // Base deck: extends from z=-1.24 to z=-0.96 so keyboard center sits at z=-1.05, y=0.775m
  const laptopBase = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.016, 0.26), aluMat);
  laptopBase.position.set(0.0, 0.008, 0.04);
  laptopBase.castShadow = true;
  laptopGroup.add(laptopBase);

  const keyboardDeck = new THREE.Mesh(new THREE.BoxGeometry(0.31, 0.006, 0.14), kbMat);
  keyboardDeck.position.set(0.0, 0.017, 0.05);
  laptopGroup.add(keyboardDeck);

  // Laptop screen hinged at the back edge (z = -0.08 in laptop local space, facing +Z toward the chair at z=-0.65)
  const screenPanel = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.23, 0.012), aluMat);
  screenPanel.position.set(0.0, 0.12, -0.09);
  screenPanel.rotation.x = -0.18;
  screenPanel.castShadow = true;
  laptopGroup.add(screenPanel);

  const screenDisplay = new THREE.Mesh(new THREE.PlaneGeometry(0.33, 0.20), screenGlowMat);
  screenDisplay.position.set(0.0, 0.12, -0.082);
  screenDisplay.rotation.x = -0.18;
  laptopGroup.add(screenDisplay);

  // 4. Smartphone (`Smartphone`) at (0.35, 0.76, -1.0)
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
    RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(
      smartphoneRestWorldPos.x,
      smartphoneRestWorldPos.y,
      smartphoneRestWorldPos.z,
    ),
  );
  physicsWorld.createCollider(RAPIER.ColliderDesc.cuboid(0.038, 0.006, 0.076), smartphoneBody);

  // 5. Chair (`Chair`) at (0.0, 0.0, -0.65), seat surface at y = 0.46m, facing the desk (-Z)
  const chairGroup = new THREE.Group();
  chairGroup.name = "Chair";
  chairGroup.position.set(0.0, 0.0, -0.65);
  rootGroup.add(chairGroup);

  const cushionMat = new THREE.MeshStandardMaterial({ color: 0x253549, roughness: 0.7, metalness: 0.1 });
  // Seat cushion: top surface at y = 0.46m -> thickness 0.05m -> center at y = 0.435m
  const seatMesh = new THREE.Mesh(new THREE.BoxGeometry(0.48, 0.05, 0.46), cushionMat);
  seatMesh.position.set(0.0, 0.435, 0.0);
  seatMesh.castShadow = true;
  seatMesh.receiveShadow = true;
  chairGroup.add(seatMesh);

  // Backrest at the +Z side of the chair so the avatar can walk in or sit facing -Z toward the desk
  const backrestMesh = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.42, 0.045), cushionMat);
  backrestMesh.position.set(0.0, 0.67, 0.21);
  backrestMesh.castShadow = true;
  chairGroup.add(backrestMesh);

  for (const [cx, cz] of [
    [-0.2, -0.19],
    [0.2, -0.19],
    [-0.2, 0.19],
    [0.2, 0.19],
  ]) {
    const cLeg = new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.018, 0.41, 10), darkMetalMat);
    cLeg.position.set(cx, 0.205, cz);
    cLeg.castShadow = true;
    chairGroup.add(cLeg);
  }

  const chairLabel = createTextBadgeSprite("Chair (0, 0.46, -0.65)");
  chairLabel.position.set(0.0, 0.98, 0.0);
  chairGroup.add(chairLabel);

  const chairBody = physicsWorld.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(0.0, 0.435, -0.65));
  physicsWorld.createCollider(RAPIER.ColliderDesc.cuboid(0.24, 0.025, 0.23), chairBody);

  // 6. Bed (`Bed`) at (2.0, 0.0, 0.0), mattress top surface at y = 0.50m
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

  // Mattress: top surface at y = 0.50m -> height 0.24m -> center at y = 0.38m
  const mattress = new THREE.Mesh(new THREE.BoxGeometry(1.10, 0.24, 2.00), mattressMat);
  mattress.position.set(0.0, 0.38, 0.0);
  mattress.castShadow = true;
  mattress.receiveShadow = true;
  bedGroup.add(mattress);

  const blanket = new THREE.Mesh(new THREE.BoxGeometry(1.11, 0.02, 1.35), blanketMat);
  blanket.position.set(0.0, 0.502, 0.30);
  bedGroup.add(blanket);

  // Pillow at the -Z head of the bed (since posture="lying" with yaw=0 pitches torso back toward -Z)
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

  const bedBody = physicsWorld.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(2.0, 0.38, 0.0));
  physicsWorld.createCollider(RAPIER.ColliderDesc.cuboid(0.55, 0.12, 1.0), bedBody);

  // 7. Interactive 3D Target Spheres (`gizmoTargets`) for TransformControls
  const gizmoGroup = new THREE.Group();
  gizmoGroup.name = "IKGizmoTargets";
  rootGroup.add(gizmoGroup);

  const makeTargetSphere = (name: string, pos: [number, number, number], colorHex: number): THREE.Mesh => {
    const geo = new THREE.SphereGeometry(0.036, 18, 18);
    const mat = new THREE.MeshStandardMaterial({
      color: colorHex,
      emissive: colorHex,
      emissiveIntensity: 0.55,
      roughness: 0.2,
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
  };

  return {
    rootGroup,
    deskGroup,
    laptopGroup,
    smartphoneMesh,
    smartphoneRestWorldPos,
    smartphoneRestWorldQuat,
    chairGroup,
    bedGroup,
    gizmoGroup,
    gizmoTargets,
    physicsWorld,
    smartphoneBody,
  };
}
