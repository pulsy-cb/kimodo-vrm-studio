# Integrating the interaction system into the studio (`~/Musique/slop-newyork`)

Analysis done read-only on `slop-newyork` (branch `feat/studio-next`). Nothing was modified there.

## What the studio is (observed)

- **Agent-driven short-film pipeline**: an agent writes a resolved film JSON (`studio-film-1`, `studio/schema/film.schema.json`);
  `scripts/studio.mjs` validates, compiles, reviews and renders it (Playwright frames -> ffmpeg, narration audio kept). Offline,
  deterministic: every frame must be reproducible by seek (A->B->A tests).
- **Film vocabulary today**: actions `walk` (+ Kimodo motion clips), shots `fixed`/`travel`, props
  `smartphone | controller | headset | mouse | monitor | keyboard | snacks` with sockets `world | Head | LeftHand | RightHand`.
- **Characters**: Polyfork GLBs, Mixamo-style names, 31 joints, **rigid hands (no fingers)**, face bones. Kimodo SOMA motion is
  retargeted onto them (`studio/runtime/motion.mjs`). A VRM path (Seed-san, three-vrm, Three 0.180) exists only as an isolated experiment.
- **Interactions today** (`studio/runtime/interactions.mjs`): authored poses + analytic 2-bone IK (`solveLimb`) with hand-written
  elbow poles. The studio's own notes list the resulting defects: approximate phone contact, brusque left wrist (0.44 rad/frame),
  no fingers, "naturalness not accepted". Its roadmap step 5 is "first certified interaction (sit or grasp)".
- **Three versions**: city uses `three/webgpu` (187dev); the VRM experiment uses 0.180.

## Fit with what we built

| Studio need / defect | What we have |
|---|---|
| Hand-written elbow poles, scene-specific | Poles/targets in the avatar's own frame; 0 mm dependence on placement (tests) |
| Phone ear contact approximate, wrist jumps | Anchored contact, wrist swing/twist clamps, iterated IK, continuity at attach/release (0 mm / 0 deg) |
| "Interactions one by one: approach, orientation, duration, object, effector, contact, exit" | 8-state lifecycle driven by a frame window; single authority over the object |
| Seek determinism (A->B->A) | `solve()` is a pure function of `frame` given the posed rig (tested) |
| Unknown action must be refused | Explicit failure codes (`OUT_OF_REACH`, `HAND_SIDE_UNSUPPORTED`, unknown profile throws) |
| New props | JSON profiles, grasp synthesized (bottle/book/remote done) |
| Offline render | Solver cost (24 ms median) is NOT a constraint for offline frame-by-frame rendering |

## Feasibility spike (done)

`frontend/src/rigAdapter.ts` wraps any Mixamo-named skeleton in a three-vrm `VRMHumanoid`; the unchanged solver then drives it.
`tests/test_rig_adapter_polyfork.mjs` (needs the licensed GLB, not stored here; skipped if absent) on `student-in-a-hoodie.glb`:
states preparation -> pre_contact -> hold_or_use -> retract, anchor error 0 mm, phone lifted 0.66 m to the ear, pose reaches the real bones
(0 mm raw vs normalized), no console error. Screenshot reviewed: plausible phone-call pose. **Only one model and one action checked.**

## Proposed integration (nothing implemented in the studio yet)

1. **Polyfork campaign**: the 4 local Polyfork models x phone / controller / keyboard; fix what a fingerless rigid hand needs
   (palm frame, no finger adaptation) and measure reach/penetration per model.
2. **Prop profiles** for the studio's kinds: smartphone and controller (gamepad) and keyboard exist; headset, mouse, snacks to author
   (JSON). Same unit/frames as `studio/catalog`.
3. **Film schema**: new action kind `interact` `{actor, object, action, hand?, startFrame, endFrame}`; the validator refuses unknown
   actions/objects, reach failures and hand-side conflicts before rendering (exit code 2/3 like today).
4. **Runtime hook**: in `applyPose`, after the Kimodo/walk pose is applied and before render, call `InteractionSession.solve` with the
   frame mapped to the action window (24 fps); the prop leaves its socket while the solver owns it.
5. **First certified interaction**: the phone call of case 32 (the film mentions a smartphone absent from props: resolve it), with
   numeric checks + visual review on the actual models, as the studio's rules require.
6. **Later**: sit/sleep (studio has anchors; our chair/bed support lives in the Rapier layer, not in the API yet), two-actor handover (case 41).

## Open questions for the owner

1. Production characters: Polyfork (rigid hands) or VRM? Finger work only matters for VRM.
2. May I work in `slop-newyork` (own branch/worktree) or should changes stay as a patch proposal in this repo?
3. First target: case 32 phone call, or an interaction from case 41?
4. Is sit/sleep part of the first batch (needs the support layer in the API)?
5. Bundling: the studio serves `three` via import maps (webgpu build). The library treats `three` and `@pixiv/three-vrm` as externals;
   the runtime must provide both (VRM module is only used for the bone-name enum and `VRMHumanoid`).
