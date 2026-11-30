/**
 * Deterministic Rapier3D prop physics: pre-simulated seek-invariant drop trajectories
 * and held-object body-penetration prevention.
 */

import type RAPIER_NS from "@dimforge/rapier3d-compat";
import * as THREE from "three";

export type PropPhysicsState = "resting" | "held" | "falling" | "stowed";

export interface StaticBoxSpec {
  center: THREE.Vector3;
  half: THREE.Vector3;
}

export interface DropPoseSample {
  pos: THREE.Vector3;
  quat: THREE.Quaternion;
}

/**
 * Pre-simulate a deterministic 30 FPS drop trajectory in an isolated Rapier world so
 * timeline scrubbing (`A -> B -> A`) always yields the exact same pose.
 */
export function precomputeDropTrajectory(
  RAPIER: typeof RAPIER_NS,
  start: { pos: THREE.Vector3; quat: THREE.Quaternion; linvel: THREE.Vector3 },
  halfExtents: THREE.Vector3,
  staticBoxes: StaticBoxSpec[],
  frames: number,
): DropPoseSample[] {
  const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
  world.createCollider(RAPIER.ColliderDesc.cuboid(20, 0.05, 20).setTranslation(0, -0.05, 0));
  for (const b of staticBoxes) {
    world.createCollider(
      RAPIER.ColliderDesc.cuboid(b.half.x, b.half.y, b.half.z).setTranslation(b.center.x, b.center.y, b.center.z),
    );
  }
  const body = world.createRigidBody(
    RAPIER.RigidBodyDesc.dynamic()
      .setTranslation(start.pos.x, start.pos.y, start.pos.z)
      .setRotation({ x: start.quat.x, y: start.quat.y, z: start.quat.z, w: start.quat.w })
      .setLinvel(start.linvel.x, start.linvel.y, start.linvel.z),
  );
  world.createCollider(
    RAPIER.ColliderDesc.cuboid(halfExtents.x, halfExtents.y, halfExtents.z).setFriction(0.8).setRestitution(0.05),
    body,
  );

  const out: DropPoseSample[] = [];
  for (let f = 0; f < frames; f++) {
    world.step();
    world.step(); // 2 x 1/60s per 30 FPS frame
    const t = body.translation();
    const r = body.rotation();
    out.push({
      pos: new THREE.Vector3(t.x, t.y, t.z),
      quat: new THREE.Quaternion(r.x, r.y, r.z, r.w),
    });
  }
  world.free();
  return out;
}
