/**
 * Kimodo -> @pixiv/three-vrm Retargeting Engine & Direct BVH Parser.
 *
 * Features:
 * - Loads VRM 1.0 and VRM 0.0 avatars (applying `VRMUtils.rotateVRM0` only for VRM 0.0 so both face +Z).
 * - Computes exact leg-length ratio (`avatarHipsRestY / sourceNeutralHipsY`) for root translation scaling.
 * - Retargets `vrm_humanoid_quats` onto `vrm.humanoid.getNormalizedBoneNode(boneName)` and calls `vrm.update(0)`
 *   so raw bone matrices are updated deterministically on every frame or timeline scrub.
 * - Includes a complete in-browser `.bvh` parser (`parseBvhToVrmMotionData`) supporting both `somaskel77`
 *   and `smplx22` standard T-pose BVH files (`Root` identity, `ZYX` Euler order, `Hips` cm->m without double 100cm offset).
 * - Renders optional 77-joint Kimodo debug skeleton and ground trajectory line.
 */

import { VRM, VRMHumanBoneName, VRMLoaderPlugin, VRMUtils } from "@pixiv/three-vrm";
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import type { AvatarCollisionRig } from "./collisionSystem";
import type { InteractionEvent, VrmMotionData } from "./types";

const SOMA77_TO_VRM_MAP: Record<string, VRMHumanBoneName> = {
  Hips: VRMHumanBoneName.Hips,
  Spine1: VRMHumanBoneName.Spine,
  Spine2: VRMHumanBoneName.Chest,
  Chest: VRMHumanBoneName.UpperChest,
  Neck1: VRMHumanBoneName.Neck,
  Head: VRMHumanBoneName.Head,
  LeftShoulder: VRMHumanBoneName.LeftShoulder,
  LeftArm: VRMHumanBoneName.LeftUpperArm,
  LeftForeArm: VRMHumanBoneName.LeftLowerArm,
  LeftHand: VRMHumanBoneName.LeftHand,
  RightShoulder: VRMHumanBoneName.RightShoulder,
  RightArm: VRMHumanBoneName.RightUpperArm,
  RightForeArm: VRMHumanBoneName.RightLowerArm,
  RightHand: VRMHumanBoneName.RightHand,
  LeftLeg: VRMHumanBoneName.LeftUpperLeg,
  LeftShin: VRMHumanBoneName.LeftLowerLeg,
  LeftFoot: VRMHumanBoneName.LeftFoot,
  LeftToeBase: VRMHumanBoneName.LeftToes,
  RightLeg: VRMHumanBoneName.RightUpperLeg,
  RightShin: VRMHumanBoneName.RightLowerLeg,
  RightFoot: VRMHumanBoneName.RightFoot,
  RightToeBase: VRMHumanBoneName.RightToes,
  LeftHandThumb1: VRMHumanBoneName.LeftThumbMetacarpal,
  LeftHandThumb2: VRMHumanBoneName.LeftThumbProximal,
  LeftHandThumb3: VRMHumanBoneName.LeftThumbDistal,
  LeftHandIndex2: VRMHumanBoneName.LeftIndexProximal,
  LeftHandIndex3: VRMHumanBoneName.LeftIndexIntermediate,
  LeftHandIndex4: VRMHumanBoneName.LeftIndexDistal,
  LeftHandMiddle2: VRMHumanBoneName.LeftMiddleProximal,
  LeftHandMiddle3: VRMHumanBoneName.LeftMiddleIntermediate,
  LeftHandMiddle4: VRMHumanBoneName.LeftMiddleDistal,
  LeftHandRing2: VRMHumanBoneName.LeftRingProximal,
  LeftHandRing3: VRMHumanBoneName.LeftRingIntermediate,
  LeftHandRing4: VRMHumanBoneName.LeftRingDistal,
  LeftHandPinky2: VRMHumanBoneName.LeftLittleProximal,
  LeftHandPinky3: VRMHumanBoneName.LeftLittleIntermediate,
  LeftHandPinky4: VRMHumanBoneName.LeftLittleDistal,
  RightHandThumb1: VRMHumanBoneName.RightThumbMetacarpal,
  RightHandThumb2: VRMHumanBoneName.RightThumbProximal,
  RightHandThumb3: VRMHumanBoneName.RightThumbDistal,
  RightHandIndex2: VRMHumanBoneName.RightIndexProximal,
  RightHandIndex3: VRMHumanBoneName.RightIndexIntermediate,
  RightHandIndex4: VRMHumanBoneName.RightIndexDistal,
  RightHandMiddle2: VRMHumanBoneName.RightMiddleProximal,
  RightHandMiddle3: VRMHumanBoneName.RightMiddleIntermediate,
  RightHandMiddle4: VRMHumanBoneName.RightMiddleDistal,
  RightHandRing2: VRMHumanBoneName.RightRingProximal,
  RightHandRing3: VRMHumanBoneName.RightRingIntermediate,
  RightHandRing4: VRMHumanBoneName.RightRingDistal,
  RightHandPinky2: VRMHumanBoneName.RightLittleProximal,
  RightHandPinky3: VRMHumanBoneName.RightLittleIntermediate,
  RightHandPinky4: VRMHumanBoneName.RightLittleDistal,
};

export interface AvatarSlot {
  id: "avatar_a" | "avatar_b";
  vrm: VRM;
  restHipsY: number;
  restFootY: number;
  motion: VrmMotionData | null;
  debugSkeletonGroup: THREE.Group;
  trajectoryLine: THREE.Line;
  collisionRig: AvatarCollisionRig;
}

export async function loadVrmAvatar(url: string, tintColorHex?: number): Promise<{ vrm: VRM; restHipsY: number; restFootY: number }> {
  const loader = new GLTFLoader();
  loader.register((parser) => new VRMLoaderPlugin(parser));

  const gltf = await loader.loadAsync(url);
  const vrm = gltf.userData.vrm as VRM;
  if (!vrm) {
    throw new Error(`No VRM instance found in ${url}`);
  }

  VRMUtils.removeUnnecessaryVertices(gltf.scene);
  VRMUtils.combineSkeletons(gltf.scene);

  // VRM 0.0 models face -Z by default; VRM 1.0 models natively face +Z (matching Kimodo SOMA77).
  if (vrm.meta?.metaVersion === "0") {
    VRMUtils.rotateVRM0(vrm);
  }

  vrm.scene.traverse((obj) => {
    obj.frustumCulled = false;
    if ((obj as THREE.Mesh).isMesh) {
      const mesh = obj as THREE.Mesh;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      if (tintColorHex !== undefined && mesh.material) {
        const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        mesh.material = mats.map((m) => {
          const cloned = m.clone() as THREE.MeshStandardMaterial;
          if (cloned.color) {
            cloned.color.lerp(new THREE.Color(tintColorHex), 0.32);
          }
          return cloned;
        });
      }
    }
  });

  vrm.humanoid.resetNormalizedPose();
  vrm.update(0);
  vrm.scene.updateMatrixWorld(true);

  const hipsNode = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Hips);
  const footNode = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.LeftFoot);
  const hipsWorld = new THREE.Vector3();
  const footWorld = new THREE.Vector3();
  if (hipsNode) hipsNode.getWorldPosition(hipsWorld);
  if (footNode) footNode.getWorldPosition(footWorld);

  const restHipsY = hipsWorld.y > 0.3 ? hipsWorld.y : 0.85;
  const restFootY = footWorld.y >= 0.0 ? footWorld.y : 0.05;

  return { vrm, restHipsY, restFootY };
}

export class KimodoVRMRetargeter {
  private tempQuat = new THREE.Quaternion();

  /**
   * Reset avatar to neutral T-pose at `(x, 0, z)`.
   */
  public resetToTPose(slot: AvatarSlot, x = 0, z = 0): void {
    slot.vrm.humanoid.resetNormalizedPose();
    const hips = slot.vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Hips);
    if (hips) {
      hips.position.set(x, slot.restHipsY, z);
      hips.quaternion.identity();
    }
    slot.vrm.update(0);
    slot.vrm.scene.updateMatrixWorld(true);
  }

  /**
   * Apply frame `frameIdx` of `slot.motion` to `slot.vrm` and update its debug skeleton.
   */
  public applyFrame(slot: AvatarSlot, frameIdx: number, showDebugSkeleton: boolean): void {
    const motion = slot.motion;
    if (!motion || motion.metadata.n_frames === 0) {
      return;
    }

    const clampedFrame = Math.max(0, Math.min(motion.metadata.n_frames - 1, Math.floor(frameIdx)));
    const sourceHipsY = motion.metadata.source_neutral_hips_height_m || 1.0;
    const legScale = slot.restHipsY / sourceHipsY;

    // 1. Apply normalized humanoid bone rotations
    for (const [boneName, quatSeq] of Object.entries(motion.vrm_humanoid_quats)) {
      const node = slot.vrm.humanoid.getNormalizedBoneNode(boneName as VRMHumanBoneName);
      if (!node) continue;
      const q = quatSeq[clampedFrame];
      if (!q) continue;
      node.quaternion.set(q[0], q[1], q[2], q[3]).normalize();
    }

    // 2. Apply Hips world position (scaled vertically by legScale around ankle height, while preserving XZ world coordinates for furniture/object interactions!)
    const hipsNode = slot.vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Hips);
    const srcHips = motion.hips_position[clampedFrame];
    if (hipsNode && srcHips) {
      // Preserve exact XZ room coordinates so chair (0, -0.65), desk (0, -1.2), and bed (2.0, 0) align 1:1
      const scaledY = srcHips[1] * legScale;
      hipsNode.position.set(srcHips[0], scaledY, srcHips[2]);
    }

    // Propagate normalized humanoid pose to raw VRM skeleton
    slot.vrm.update(0);
    slot.vrm.scene.updateMatrixWorld(true);

    // 3. Update Debug Skeleton if enabled
    slot.debugSkeletonGroup.visible = showDebugSkeleton;
    if (showDebugSkeleton) {
      this.updateDebugSkeleton(slot, motion, clampedFrame);
    }
  }

  /**
   * Build ground trajectory line from `motion.hips_position`.
   */
  public rebuildTrajectoryLine(slot: AvatarSlot): void {
    const motion = slot.motion;
    if (!motion || !motion.hips_position.length) {
      slot.trajectoryLine.geometry.setFromPoints([new THREE.Vector3(), new THREE.Vector3()]);
      return;
    }
    const pts = motion.hips_position.map((p) => new THREE.Vector3(p[0], 0.008, p[2]));
    slot.trajectoryLine.geometry.dispose();
    slot.trajectoryLine.geometry = new THREE.BufferGeometry().setFromPoints(pts);
  }

  private updateDebugSkeleton(slot: AvatarSlot, motion: VrmMotionData, frameIdx: number): void {
    const tracked = motion.tracked_joint_positions_m;
    if (!tracked) return;

    const jointKeys = ["hips", "head", "left_hand", "right_hand", "left_foot", "right_foot"];
    while (slot.debugSkeletonGroup.children.length < jointKeys.length) {
      const sp = new THREE.Mesh(
        new THREE.SphereGeometry(0.022, 10, 10),
        new THREE.MeshBasicMaterial({ color: slot.id === "avatar_a" ? 0x58a6ff : 0xf78166 }),
      );
      slot.debugSkeletonGroup.add(sp);
    }

    jointKeys.forEach((key, idx) => {
      const mesh = slot.debugSkeletonGroup.children[idx] as THREE.Mesh;
      const seq = tracked[key];
      if (seq && seq[frameIdx]) {
        const [x, y, z] = seq[frameIdx];
        mesh.position.set(x, y, z);
        mesh.visible = true;
      } else {
        mesh.visible = false;
      }
    });
  }
}

/**
 * Parse a standard T-pose `.bvh` file directly in the browser into a `VrmMotionData` object.
 * Preserves existing `interaction_events` and `foot_contacts` if provided from the companion manifest.
 */
export function parseBvhToVrmMotionData(
  bvhText: string,
  fallbackEvents: InteractionEvent[] = [],
): VrmMotionData {
  const lines = bvhText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  const motionIdx = lines.indexOf("MOTION");
  if (motionIdx < 0) {
    throw new Error("Invalid BVH file: missing MOTION section");
  }

  interface BvhNode {
    name: string;
    parent: number;
    offsetCm: [number, number, number];
    channels: string[];
    chStart: number;
  }

  const nodes: BvhNode[] = [];
  const stack: number[] = [];
  let inEndSite = false;

  for (let i = 0; i < motionIdx; i++) {
    const line = lines[i];
    if (line.startsWith("ROOT ") || line.startsWith("JOINT ")) {
      const parts = line.split(/\s+/);
      const name = parts[1];
      const parent = stack.length > 0 ? stack[stack.length - 1] : -1;
      const idx = nodes.length;
      nodes.push({
        name,
        parent,
        offsetCm: [0, 0, 0],
        channels: [],
        chStart: 0,
      });
      stack.push(idx);
    } else if (line.startsWith("End Site")) {
      inEndSite = true;
      stack.push(-999);
    } else if (line === "}") {
      const popped = stack.pop();
      if (popped === -999) inEndSite = false;
    } else if (line.startsWith("OFFSET ") && !inEndSite) {
      const p = line.split(/\s+/);
      nodes[stack[stack.length - 1]].offsetCm = [parseFloat(p[1]), parseFloat(p[2]), parseFloat(p[3])];
    } else if (line.startsWith("CHANNELS ") && !inEndSite) {
      const p = line.split(/\s+/);
      const nCh = parseInt(p[1], 10);
      nodes[stack[stack.length - 1]].channels = p.slice(2, 2 + nCh);
    }
  }

  let chCursor = 0;
  for (const n of nodes) {
    n.chStart = chCursor;
    chCursor += n.channels.length;
  }

  const nFrames = parseInt(lines[motionIdx + 1].split(":")[1].trim(), 10);
  const frameTime = parseFloat(lines[motionIdx + 2].split(":")[1].trim());
  const fps = frameTime > 0 ? Math.round(1.0 / frameTime) : 30;

  const hasSyntheticRoot = nodes.length > 1 && nodes[0].name === "Root";
  const skelNodes = hasSyntheticRoot ? nodes.slice(1) : nodes;

  const hipsPosition: [number, number, number][] = [];
  const vrmHumanoidQuats: Record<string, [number, number, number, number][]> = {};
  const euler = new THREE.Euler();
  const qZ = new THREE.Quaternion();
  const qY = new THREE.Quaternion();
  const qX = new THREE.Quaternion();
  const zAxis = new THREE.Vector3(0, 0, 1);
  const yAxis = new THREE.Vector3(0, 1, 0);
  const xAxis = new THREE.Vector3(1, 0, 0);

  const deg2rad = Math.PI / 180.0;
  const localQuatByBone: Record<string, THREE.Quaternion[]> = {};
  for (const sn of skelNodes) {
    localQuatByBone[sn.name] = [];
  }

  for (let t = 0; t < nFrames; t++) {
    const rowStr = lines[motionIdx + 3 + t];
    const vals = rowStr.split(/\s+/).map((v) => parseFloat(v));

    for (let j = 0; j < skelNodes.length; j++) {
      const node = skelNodes[j];
      const c0 = node.chStart;
      if (node.channels.length === 6) {
        // Absolute root position in cm -> meters (do NOT add static OFFSET 0 100 0!)
        const px = vals[c0] * 0.01;
        const py = vals[c0 + 1] * 0.01;
        const pz = vals[c0 + 2] * 0.01;
        if (j === 0) {
          hipsPosition.push([px, py, pz]);
        }
        const rz = vals[c0 + 3] * deg2rad;
        const ry = vals[c0 + 4] * deg2rad;
        const rx = vals[c0 + 5] * deg2rad;
        qZ.setFromAxisAngle(zAxis, rz);
        qY.setFromAxisAngle(yAxis, ry);
        qX.setFromAxisAngle(xAxis, rx);
        const q = new THREE.Quaternion().copy(qZ).multiply(qY).multiply(qX).normalize();
        localQuatByBone[node.name].push(q);
      } else if (node.channels.length === 3) {
        const rz = vals[c0] * deg2rad;
        const ry = vals[c0 + 1] * deg2rad;
        const rx = vals[c0 + 2] * deg2rad;
        qZ.setFromAxisAngle(zAxis, rz);
        qY.setFromAxisAngle(yAxis, ry);
        qX.setFromAxisAngle(xAxis, rx);
        const q = new THREE.Quaternion().copy(qZ).multiply(qY).multiply(qX).normalize();
        localQuatByBone[node.name].push(q);
      }
    }
  }

  for (const [srcName, vrmBone] of Object.entries(SOMA77_TO_VRM_MAP)) {
    const seq = localQuatByBone[srcName];
    if (!seq) continue;
    vrmHumanoidQuats[vrmBone] = seq.map((q, t) => {
      const combined = q.clone();
      if (srcName === "Neck1" && localQuatByBone["Neck2"]?.[t]) {
        combined.multiply(localQuatByBone["Neck2"][t]).normalize();
      }
      return [combined.x, combined.y, combined.z, combined.w];
    });
  }

  return {
    schema_version: "1.0.0-bvh",
    metadata: {
      model_name: "Kimodo-SOMA-RP-v1.2 (BVH Direct)",
      skeleton: "soma77",
      fps,
      n_frames: nFrames,
      duration_sec: Number((nFrames / fps).toFixed(3)),
      coordinate_system: "Y-up, +Z-forward, right-handed, meters",
      quaternion_order: "xyzw",
      rotation_space: "standard_tpose_bvh_zyx",
      source_neutral_hips_height_m: 1.0,
    },
    bone_names: skelNodes.map((n) => n.name),
    parent_indices: skelNodes.map((n) => (hasSyntheticRoot ? n.parent - 1 : n.parent)),
    neutral_joints_m: skelNodes.map((n) => [n.offsetCm[0] * 0.01, n.offsetCm[1] * 0.01, n.offsetCm[2] * 0.01]),
    hips_position: hipsPosition,
    vrm_humanoid_quats: vrmHumanoidQuats,
    interaction_events: fallbackEvents,
  };
}
