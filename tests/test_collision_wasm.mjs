/**
 * Real Rapier3D WASM Unit Test Suite for Character-Object Collision & Response.
 * Exercises @dimforge/rapier3d-compat WASM shapes, contactCollider manifolds,
 * KinematicCharacterController.computeColliderMovement, and dynamic/kinematic prop switching.
 */

import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const RAPIER = require("../frontend/node_modules/@dimforge/rapier3d-compat/rapier.cjs");

async function runRapierCollisionTests() {
  await RAPIER.init();
  const world = new RAPIER.World({ x: 0.0, y: -9.81, z: 0.0 });

  // 1. Build composite furniture colliders matching sceneProps.ts metric specs
  const floorBody = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(0, -0.05, 0));
  const floorCol = world.createCollider(RAPIER.ColliderDesc.cuboid(6.0, 0.05, 6.0), floorBody);

  // Desk top: (0, 0.73, -1.2), halfExtents (0.70, 0.02, 0.35) -> topY = 0.75m
  const deskBody = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(0, 0.73, -1.2));
  const deskTopCol = world.createCollider(RAPIER.ColliderDesc.cuboid(0.70, 0.02, 0.35), deskBody);

  // Chair seat: (0, 0.435, -0.65), halfExtents (0.24, 0.025, 0.23) -> topY = 0.46m
  const chairSeatBody = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(0, 0.435, -0.65));
  const chairSeatCol = world.createCollider(RAPIER.ColliderDesc.cuboid(0.24, 0.025, 0.23), chairSeatBody);

  // Chair backrest: (0, 0.70, -0.44), halfExtents (0.23, 0.24, 0.025)
  const chairBackBody = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(0, 0.70, -0.44));
  const chairBackCol = world.createCollider(RAPIER.ColliderDesc.cuboid(0.23, 0.24, 0.025), chairBackBody);

  // Bed mattress: (2.0, 0.31, 0.0), halfExtents (0.50, 0.19, 1.00) -> topY = 0.50m
  const bedBody = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(2.0, 0.31, 0.0));
  const bedMattressCol = world.createCollider(RAPIER.ColliderDesc.cuboid(0.50, 0.19, 1.00), bedBody);

  world.step();

  // TEST 1: KinematicCharacterController.computeColliderMovement avoids walking through chair backrest
  const rootBody = world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(0.18, 0.90, -0.15));
  const rootCol = world.createCollider(RAPIER.ColliderDesc.capsule(0.42, 0.15), rootBody);
  const kcc = world.createCharacterController(0.015);
  kcc.setSlideEnabled(true);
  world.step();

  // Attempt to move straight into chair at (0.18, 0.90, -0.65)
  const desiredDelta = { x: 0.0, y: 0.0, z: -0.50 };
  kcc.computeColliderMovement(rootCol, desiredDelta, RAPIER.QueryFilterFlags.EXCLUDE_SENSORY, undefined, (col) => col.handle !== rootCol.handle && col.handle !== floorCol.handle);
  const correctedMove = kcc.computedMovement();
  assert.ok(
    Math.abs(correctedMove.z) < Math.abs(desiredDelta.z) - 0.05,
    `Expected KCC to stop before chair backrest, got dz=${correctedMove.z.toFixed(4)}`,
  );
  console.log(`PASS [Test 1] KCC computeColliderMovement stopped root capsule before chair (dz=${correctedMove.z.toFixed(3)}m vs desired -0.500m)`);

  // TEST 2: Horizontal forearm capsule vs Desk tabletop contactCollider & normal push-out (Test 5 laptop typing scenario)
  const forearmBody = world.createRigidBody(
    RAPIER.RigidBodyDesc.kinematicPositionBased()
      .setTranslation(-0.18, 0.735, -0.95)
      .setRotation({ x: Math.SQRT1_2, y: 0, z: 0, w: Math.SQRT1_2 }),
  );
  const forearmCol = world.createCollider(RAPIER.ColliderDesc.capsule(0.11, 0.036), forearmBody);
  world.step();

  const rawDeskContact = forearmCol.contactCollider(deskTopCol, 0.04);
  assert.ok(rawDeskContact !== null, "Expected contactCollider to detect forearm-vs-desk contact");
  assert.ok(rawDeskContact.distance < 0, `Expected forearm penetration (distance < 0), got ${rawDeskContact.distance}`);
  const rawPenDepth = -rawDeskContact.distance;

  // Apply 3D normal2 push-out (+8mm clearance)
  forearmBody.setNextKinematicTranslation({
    x: -0.18 + rawDeskContact.normal2.x * (rawPenDepth + 0.008),
    y: 0.735 + rawDeskContact.normal2.y * (rawPenDepth + 0.008),
    z: -0.95 + rawDeskContact.normal2.z * (rawPenDepth + 0.008),
  });
  world.step();

  const afterDeskContact = forearmCol.contactCollider(deskTopCol, 0.04);
  const afterPenDepth = afterDeskContact && afterDeskContact.distance < 0 ? -afterDeskContact.distance : 0;
  assert.equal(afterPenDepth, 0, `Expected 0m penetration after push-out, got ${afterPenDepth}`);
  console.log(
    `PASS [Test 2] Forearm vs desk_top penetration resolved: ${(rawPenDepth * 1000).toFixed(1)}mm -> ${(afterPenDepth * 1000).toFixed(1)}mm`,
  );

  // TEST 3: Seated horizontal pelvis capsule vs chair_seat (Test 2 sit_chair scenario)
  const pelvisBody = world.createRigidBody(
    RAPIER.RigidBodyDesc.kinematicPositionBased()
      .setTranslation(0.0, 0.49, -0.65)
      .setRotation({ x: 0, y: 0, z: Math.SQRT1_2, w: Math.SQRT1_2 }),
  );
  const pelvisCol = world.createCollider(RAPIER.ColliderDesc.capsule(0.06, 0.088), pelvisBody);
  world.step();

  const rawSeatContact = pelvisCol.contactCollider(chairSeatCol, 0.04);
  assert.ok(rawSeatContact && rawSeatContact.distance < 0, "Expected sunken pelvis to penetrate chair_seat");
  const seatPenBefore = -rawSeatContact.distance;

  // Lift pelvis by penetration depth so capsule bottom sits tangentially on chair_seat (y=0.46m)
  pelvisBody.setNextKinematicTranslation({
    x: 0.0 + rawSeatContact.normal2.x * (seatPenBefore + 0.002),
    y: 0.49 + rawSeatContact.normal2.y * (seatPenBefore + 0.002),
    z: -0.65 + rawSeatContact.normal2.z * (seatPenBefore + 0.002),
  });
  world.step();
  const afterSeatContact = pelvisCol.contactCollider(chairSeatCol, 0.04);
  const seatPenAfter = afterSeatContact && afterSeatContact.distance < 0 ? -afterSeatContact.distance : 0;
  assert.ok(seatPenAfter < 0.001, `Expected seated pelvis penetration < 1mm, got ${seatPenAfter}`);
  console.log(
    `PASS [Test 3] Pelvis vs chair_seat penetration resolved: ${(seatPenBefore * 1000).toFixed(1)}mm -> ${(seatPenAfter * 1000).toFixed(1)}mm`,
  );

  // TEST 4: Supine horizontal lowerLeg capsule vs bed_mattress (Test 3 lie_bed scenario)
  const calfBody = world.createRigidBody(
    RAPIER.RigidBodyDesc.kinematicPositionBased()
      .setTranslation(2.0, 0.48, 0.42)
      .setRotation({ x: Math.SQRT1_2, y: 0, z: 0, w: Math.SQRT1_2 }),
  );
  const calfCol = world.createCollider(RAPIER.ColliderDesc.capsule(0.14, 0.046), calfBody);
  world.step();

  const rawBedContact = calfCol.contactCollider(bedMattressCol, 0.04);
  assert.ok(rawBedContact && rawBedContact.distance < 0, "Expected sunken calf to penetrate bed_mattress");
  const bedPenBefore = -rawBedContact.distance;

  calfBody.setNextKinematicTranslation({
    x: 2.0 + rawBedContact.normal2.x * (bedPenBefore + 0.004),
    y: 0.48 + rawBedContact.normal2.y * (bedPenBefore + 0.004),
    z: 0.42 + rawBedContact.normal2.z * (bedPenBefore + 0.004),
  });
  world.step();
  const afterBedContact = calfCol.contactCollider(bedMattressCol, 0.04);
  const bedPenAfter = afterBedContact && afterBedContact.distance < 0 ? -afterBedContact.distance : 0;
  assert.equal(bedPenAfter, 0, `Expected 0m bed penetration after correction, got ${bedPenAfter}`);
  console.log(
    `PASS [Test 4] Supine lowerLeg vs bed_mattress penetration resolved: ${(bedPenBefore * 1000).toFixed(1)}mm -> ${(bedPenAfter * 1000).toFixed(1)}mm`,
  );

  // TEST 5: Dynamic Smartphone gravity drop onto Desk & Kinematic hand grab switch (Test 4 phone_call)
  const phoneBody = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(0.35, 0.82, -1.0));
  const phoneCol = world.createCollider(RAPIER.ColliderDesc.cuboid(0.0375, 0.005, 0.075), phoneBody);

  for (let i = 0; i < 45; i++) {
    world.step();
  }
  const restingPos = phoneBody.translation();
  assert.ok(
    restingPos.y >= 0.752 && restingPos.y <= 0.762,
    `Expected dynamic smartphone to rest on desk_top (~0.755m), got y=${restingPos.y.toFixed(4)}m`,
  );

  // Switch to KinematicPositionBased when grabbed by right hand
  phoneBody.setBodyType(RAPIER.RigidBodyType.KinematicPositionBased, true);
  phoneBody.setNextKinematicTranslation({ x: 0.16, y: 1.48, z: -0.58 });
  world.step();
  const grabbedPos = phoneBody.translation();
  assert.ok(Math.abs(grabbedPos.y - 1.48) < 1e-4, "Expected grabbed kinematic smartphone at ear height y=1.48m");
  console.log(
    `PASS [Test 5] Smartphone Dynamic rest on desk (y=${restingPos.y.toFixed(3)}m) -> Kinematic hand grab (y=${grabbedPos.y.toFixed(3)}m)`,
  );

  console.log("ALL 5 RAPIER3D WASM COLLISION UNIT TESTS PASSED.");
}

runRapierCollisionTests().catch((err) => {
  console.error("Rapier3D WASM test failed:", err);
  process.exit(1);
});
