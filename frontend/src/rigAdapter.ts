/**
 * Adapter: drive the interaction solvers on a NON-VRM humanoid skeleton (e.g. Mixamo-named rigs such as the Polyfork
 * characters of the studio) by wrapping its bones in a three-vrm `VRMHumanoid`.
 *
 * three-vrm builds a normalized humanoid (identity rest rotations, world-aligned axes) on top of any skeleton and copies
 * the normalized pose back to the real bones on `update()`. The solvers only touch `humanoid.getNormalizedBoneNode`,
 * `scene` and `update`, so the wrapper below is a drop-in `VRM` for them. Rigs without finger bones (rigid hand) are
 * supported: the fingers are simply absent.
 */
import { VRMHumanBoneName, VRMHumanoid } from "@pixiv/three-vrm";
import type { VRM } from "@pixiv/three-vrm";
import * as THREE from "three";

/** Mixamo-style bone names -> VRM humanoid bone names. */
export const MIXAMO_TO_VRM: Record<string, VRMHumanBoneName> = {
  Hips: "hips",
  Spine: "spine",
  Spine1: "chest",
  Spine2: "upperChest",
  Neck: "neck",
  Head: "head",
  LeftShoulder: "leftShoulder",
  LeftArm: "leftUpperArm",
  LeftForeArm: "leftLowerArm",
  LeftHand: "leftHand",
  RightShoulder: "rightShoulder",
  RightArm: "rightUpperArm",
  RightForeArm: "rightLowerArm",
  RightHand: "rightHand",
  LeftUpLeg: "leftUpperLeg",
  LeftLeg: "leftLowerLeg",
  LeftFoot: "leftFoot",
  LeftToeBase: "leftToes",
  RightUpLeg: "rightUpperLeg",
  RightLeg: "rightLowerLeg",
  RightFoot: "rightFoot",
  RightToeBase: "rightToes",
} as unknown as Record<string, VRMHumanBoneName>;

/** What the solvers need from an avatar (a real `VRM` satisfies it). */
export interface HumanoidHost {
  humanoid: VRMHumanoid;
  scene: THREE.Object3D;
  update(deltaTime: number): void;
}

/** Wrap a skeleton in a VRMHumanoid-backed host usable by `InteractionSession`. `root` must hold the skeleton bones. */
export function wrapSkeletonAsHumanoidHost(
  root: THREE.Object3D,
  boneMap: Record<string, VRMHumanBoneName> = MIXAMO_TO_VRM,
): HumanoidHost {
  // Temporarily place `root` at origin with identity rotation so `new VRMHumanoid` measures bone rest offsets
  // in `root`-local space before parenting `normalizedHumanBonesRoot` under `root`.
  const savedPos = root.position.clone();
  const savedQuat = root.quaternion.clone();
  const savedScale = root.scale.clone();
  root.position.set(0, 0, 0);
  root.quaternion.identity();
  root.scale.set(1, 1, 1);
  root.updateMatrixWorld(true);

  const byName = new Map<string, THREE.Object3D>();
  root.traverse((o) => {
    if ((o as THREE.Bone).isBone || o.type === "Bone" || o.type === "Object3D" || o.type === "Group") byName.set(o.name, o);
  });
  const humanBones: Record<string, { node: THREE.Object3D }> = {};
  for (const [rigName, vrmName] of Object.entries(boneMap)) {
    const node = byName.get(rigName);
    if (node) humanBones[vrmName as string] = { node };
  }
  for (const required of ["hips", "spine", "head", "leftUpperArm", "leftLowerArm", "leftHand", "rightUpperArm", "rightLowerArm", "rightHand"]) {
    if (!humanBones[required]) throw new Error(`wrapSkeletonAsHumanoidHost: bone for '${required}' not found in the rig`);
  }
  const humanoid = new VRMHumanoid(humanBones as never, { autoUpdateHumanBones: true });
  root.add(humanoid.normalizedHumanBonesRoot);

  root.position.copy(savedPos);
  root.quaternion.copy(savedQuat);
  root.scale.copy(savedScale);
  root.updateMatrixWorld(true);

  return {
    humanoid,
    scene: root,
    update: () => {
      humanoid.update();
      root.updateMatrixWorld(true);
    },
  };
}


