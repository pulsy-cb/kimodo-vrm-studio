/**
 * Deterministic contact-based held-object solver.
 * Captures `T_obj_in_hand = inv(T_hand) * T_obj_world` at the contact frame so the object never pops into the wrist.
 */

import { VRM, VRMHumanBoneName } from "@pixiv/three-vrm";
import * as THREE from "three";

export interface HeldAttachment {
  objectId: string;
  hand: "left" | "right";
  contactFrame: number;
  objInHand: THREE.Matrix4;
}

export class GraspContactSolver {
  private cache = new Map<string, HeldAttachment>();

  public clear(): void {
    this.cache.clear();
  }

  public captureAtContact(
    key: string,
    vrm: VRM,
    hand: "left" | "right",
    objWorld: THREE.Object3D,
    contactFrame: number,
  ): HeldAttachment | null {
    const cached = this.cache.get(key);
    if (cached) return cached;
    const handNode = vrm.humanoid.getNormalizedBoneNode(
      hand === "right" ? VRMHumanBoneName.RightHand : VRMHumanBoneName.LeftHand,
    );
    if (!handNode) return null;
    handNode.updateWorldMatrix(true, false);
    objWorld.updateWorldMatrix(true, false);
    const objInHand = new THREE.Matrix4().copy(handNode.matrixWorld).invert().multiply(objWorld.matrixWorld);
    const att: HeldAttachment = { objectId: objWorld.name, hand, contactFrame, objInHand };
    this.cache.set(key, att);
    return att;
  }

  public applyHeld(att: HeldAttachment, vrm: VRM, objWorld: THREE.Object3D): void {
    const handNode = vrm.humanoid.getNormalizedBoneNode(
      att.hand === "right" ? VRMHumanBoneName.RightHand : VRMHumanBoneName.LeftHand,
    );
    if (!handNode) return;
    handNode.updateWorldMatrix(true, false);
    const m = new THREE.Matrix4().copy(handNode.matrixWorld).multiply(att.objInHand);
    const scale = new THREE.Vector3();
    m.decompose(objWorld.position, objWorld.quaternion, scale);
  }
}
