/**
 * Natural head/neck look-at controller orienting the character toward the active interaction target.
 */

import { VRM, VRMHumanBoneName } from "@pixiv/three-vrm";
import * as THREE from "three";

export function applyHeadLookAtTarget(
  vrm: VRM,
  targetWorld: THREE.Vector3,
  weight: number,
): void {
  const w = THREE.MathUtils.clamp(weight, 0, 0.7);
  if (w < 0.01) return;

  const head = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Head);
  if (!head || !head.parent) return;

  const headPos = head.getWorldPosition(new THREE.Vector3());
  const toTarget = targetWorld.clone().sub(headPos);
  if (toTarget.lengthSq() < 1e-4) return;
  toTarget.normalize();

  const parentQuat = head.parent.getWorldQuaternion(new THREE.Quaternion());
  const localDir = toTarget.clone().applyQuaternion(parentQuat.clone().invert()).normalize();

  const yaw = THREE.MathUtils.clamp(Math.atan2(localDir.x, localDir.z), -THREE.MathUtils.degToRad(60), THREE.MathUtils.degToRad(60));
  const pitch = THREE.MathUtils.clamp(-Math.asin(THREE.MathUtils.clamp(localDir.y, -1, 1)), -THREE.MathUtils.degToRad(35), THREE.MathUtils.degToRad(35));

  const qGoal = new THREE.Quaternion().setFromEuler(new THREE.Euler(pitch, yaw, 0, "YXZ"));
  head.quaternion.slerp(qGoal, w);
}
