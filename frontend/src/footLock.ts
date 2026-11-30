/**
 * Post-retargeting foot-lock helper: clamps stance foot XZ drift during `foot_contacts > 0.5`.
 */

import { VRM, VRMHumanBoneName } from "@pixiv/three-vrm";
import * as THREE from "three";

export class FootLockController {
  private leftAnchor: THREE.Vector3 | null = null;
  private rightAnchor: THREE.Vector3 | null = null;

  public reset(): void {
    this.leftAnchor = null;
    this.rightAnchor = null;
  }

  public applyStanceClamp(
    vrm: VRM,
    leftContact: number,
    rightContact: number,
    floorY = 0.035,
  ): void {
    const hips = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Hips);
    const lFoot = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.LeftFoot);
    const rFoot = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.RightFoot);
    if (!hips || !lFoot || !rFoot) return;

    const lp = lFoot.getWorldPosition(new THREE.Vector3());
    const rp = rFoot.getWorldPosition(new THREE.Vector3());

    if (leftContact > 0.5) {
      if (!this.leftAnchor) this.leftAnchor = lp.clone();
      const driftX = this.leftAnchor.x - lp.x;
      const driftZ = this.leftAnchor.z - lp.z;
      if (Math.hypot(driftX, driftZ) < 0.08) {
        hips.position.x += driftX * 0.5;
        hips.position.z += driftZ * 0.5;
      }
      if (lp.y < floorY) hips.position.y += floorY - lp.y;
    } else {
      this.leftAnchor = null;
    }

    if (rightContact > 0.5) {
      if (!this.rightAnchor) this.rightAnchor = rp.clone();
      const driftX = this.rightAnchor.x - rp.x;
      const driftZ = this.rightAnchor.z - rp.z;
      if (Math.hypot(driftX, driftZ) < 0.08) {
        hips.position.x += driftX * 0.5;
        hips.position.z += driftZ * 0.5;
      }
      if (rp.y < floorY) hips.position.y += floorY - rp.y;
    } else {
      this.rightAnchor = null;
    }
  }
}
