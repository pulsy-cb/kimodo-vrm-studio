# Interaction API (use the solver from your own Three.js studio)

Module: [`frontend/src/interactionApi.ts`](../frontend/src/interactionApi.ts) — plain Three.js + `@pixiv/three-vrm`.
No scene, no DOM, no Rapier, no network call. Verified as a foreign consumer by `tests/test_interaction_api.mjs`.

## Install / bundle

```bash
cd frontend && npm run build:lib      # -> dist-lib/kimodo-interaction.js + dist-lib/types/*.d.ts
```

`three` and `@pixiv/three-vrm` are **externals** (your studio provides them: a single shared Three instance is required).
Alternatively import `src/interactionApi.ts` directly from this repo.

## Minimal use (VRM or Polyfork / Mixamo `THREE.Object3D`)

```ts
import { InteractionSession, STANDARD_TIMING_WINDOW, offsetTimingWindow } from "kimodo-interaction";

// Pass EITHER a loaded VRM (`VRM0` / `VRM1`) OR a raw Polyfork / Mixamo THREE.Object3D root directly:
const session = new InteractionSession(vrmOrPolyforkRoot); // calibrates height, reach, hand aperture, palm frames once

// every frame, AFTER your animation posed session.host.humanoid (normalized bones) for this frame:
const r = session.solve({
  object: { profile: "smartphone", mesh: phoneMesh, restPosition, restQuaternion },
  action: "call_ear",
  frame: currentFrame,
  timing: offsetTimingWindow(STANDARD_TIMING_WINDOW, myStartFrame - 25), // optional: when it happens on your timeline
  hand: "right",                                                           // optional: "left" mirrors symmetric objects
});
if (!r.feasible) console.warn(r.failureCode, r.diagnosticMessage);       // object stays at rest, avatar keeps your animation
```

`solve()` adds arm / torso-lean / wrist / finger IK on top of your pose, moves `object.mesh` (world space, identity parent),
and calls `session.host.update(0)` (propagating normalized bone rotations to raw VRM or Polyfork Mixamo bones).
For Polyfork / Mixamo 31-joint rigs without finger bones, the solver automatically skips the 16 finger-curl iterations and
evaluates the palm contact capsule directly (`tests/test_rig_adapter_polyfork.mjs`).

## Conventions

- World space of the caller, meters, Y up. The avatar's own frame (right/up/forward) is derived from its skeleton:
  **the avatar and the object can be anywhere, facing any direction** (`tests/test_*scene_invariance.mjs`: identical avatar-local
  result, 0 mm, under rigid motion of the whole scene).
- `frame` is the only time input. The result is a pure function of it (no hidden state): seeking A→B→A gives identical poses.
- `restPosition/restQuaternion` = where the object is when nobody holds it.
- Lifecycle states: `preparation → approach → pre_contact → contact_establishment → hold_or_use → release → retract`, or `failed_or_cancelled`.

## Actions and objects

| action | `profile` (builtin) | notes |
|---|---|---|
| `call_ear`, `text_view`, `film_camera` | `smartphone`, `smartphone_xl` | one hand, right by default, left by mirror |
| `carry_body`, `drink_handle` | `mug` | `drink_handle` is right-hand only (`HAND_SIDE_UNSUPPORTED` for left) |
| `play_two_hands` | `gamepad` | both hands, animated thumbs |
| `press_button` | `desk_button` | left index finger; plunger animation is up to you |
| `type_discrete_keys` | `laptop_keyboard` | hands rest on the home row defined in the object's local axes; `activeKeystrokeId` tells the key hit |
| `drink_vessel`, `carry_body` | `water_bottle` (data-only profile) | upright handle-less cylinder: side wrap, rotated about the object's axis to face the hand, either hand |
| `read_held` | `book` (data-only profile) | box held in front of the chest |
| `point_remote` | `tv_remote` (data-only profile) | box held pointing forward |
| handover | `sheet` | `solveHandover(donor, receiver, {...})`, single authority per frame, no pose jump at the switch |

New objects: `adaptObjectProfileToDimensions(base, [w,h,l], id)` (scaled variant), `importObjectProfileFromJson(json, false)`
(hand-edited profile, see [adding-an-interactable-object.md](adding-an-interactable-object.md)), or pass a profile object directly.

## Failure codes

`OUT_OF_REACH`, `OBJECT_TOO_LARGE_FOR_HAND`, `INCOMPLETE_PROFILE`, `HAND_SIDE_UNSUPPORTED`, `FORBIDDEN_CONTACT_ZONE`,
`ANCHOR_ALIGNMENT_ERROR` (contact refused at first touch). Misuse (unknown profile id, handover through `solve`) throws.

## Everyday objects without code

`profiles/everyday/*.json` (water bottle, book, TV remote) contain only dimensions, family and a usage target; the grasp is synthesized
(Level 2) and fingers close until they touch the surface. Load with `importObjectProfileFromJson(json, false)`.
Checked by `tests/test_everyday_objects.mjs` (both hands, 3 placements each, 0 mm placement dependence, no penetration, >= 4 phalanges in contact).

## Known limits (be aware before integrating)

- Grasp realism is validated numerically (contacts, penetration, anchor error) and by screenshots only: the palm of an auto-synthesized
  grasp can stay several centimeters from the object (fingertips touch, knuckles hover); the hand-authored mug shows the same pattern.

- No furniture/world collision inside the API (the studio keeps Rapier collisions separate): keep objects on reachable, free spots.
- Reach: objects farther than ~1.45 × arm reach from the shoulder are refused (`OUT_OF_REACH`); the torso leans up to ~29° to help.
- During carrying, the hand may lag the anchor by up to ~35 mm / 40° (typically < 20 mm) when the wrist saturates.
- Verified numerically on the bundled VRM (plus Seed-san in the V2 suite); other morphologies should be re-checked with
  `tests/test_solver_scene_invariance.mjs` adapted to your avatar.
- Mirroring needs mirror-symmetric grasps; handed objects (mug handle) need a profile authored for that hand.
- Timing is frame-window based; you choose when the interaction starts and how long it lasts.
