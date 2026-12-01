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

export interface HoldPalmTarget {
  desiredPalmNormalWorld: THREE.Vector3;
  desiredDistalWorld: THREE.Vector3;
}

function smoothstepRamp(edge0: number, edge1: number, x: number): number {
  if (edge1 <= edge0) return x >= edge0 ? 1.0 : 0.0;
  const t = Math.max(0.0, Math.min(1.0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3.0 - 2.0 * t);
}

/**
 * Smooth [0..1] entry/exit ramp weight for hold palm orientation:
 * ramps up over [grabFrame - rampFrames, grabFrame] and down over [releaseFrame, releaseFrame + rampFrames].
 */
export function computeHoldPalmRamp(
  frameIdx: number,
  grabFrame: number,
  releaseFrame: number,
  rampFrames = 10,
): number {
  const wIn = smoothstepRamp(grabFrame - rampFrames, grabFrame, frameIdx);
  const wOut = 1.0 - smoothstepRamp(releaseFrame, releaseFrame + rampFrames, frameIdx);
  return Math.max(0.0, Math.min(1.0, Math.min(wIn, wOut)));
}

export class GraspContactSolver {
  private cache = new Map<string, HeldAttachment>();
  private palmTargetCache = new Map<string, HoldPalmTarget>();

  public clear(): void {
    this.cache.clear();
    this.palmTargetCache.clear();
  }

  public getOrCaptureHoldPalmTarget(
    key: string,
    computeFn: () => HoldPalmTarget,
  ): HoldPalmTarget {
    const cached = this.palmTargetCache.get(key);
    if (cached) {
      return {
        desiredPalmNormalWorld: cached.desiredPalmNormalWorld.clone(),
        desiredDistalWorld: cached.desiredDistalWorld.clone(),
      };
    }
    const computed = computeFn();
    const stored: HoldPalmTarget = {
      desiredPalmNormalWorld: computed.desiredPalmNormalWorld.clone(),
      desiredDistalWorld: computed.desiredDistalWorld.clone(),
    };
    this.palmTargetCache.set(key, stored);
    return {
      desiredPalmNormalWorld: stored.desiredPalmNormalWorld.clone(),
      desiredDistalWorld: stored.desiredDistalWorld.clone(),
    };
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
