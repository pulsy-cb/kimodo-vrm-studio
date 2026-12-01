"""Deterministic phase splitting and hard-constraint enforcement for ScenarioSpec."""

from __future__ import annotations

import re
from typing import List, Optional, Tuple

from backend.action_planner import (
    PlanRequest,
    SceneObjectState,
    SceneStateInput,
    SymbolicActionPlan,
    SymbolicActionStep,
    default_studio_objects,
    plan_autonomous_action,
)
from backend.agent.models import ConstraintSpec, PhasePlan, PhaseSpec, ScenarioSpec

BOUNDARY_BEFORE = {"grasp", "stow", "place_on", "sit", "lie", "stand_up", "jump"}
BOUNDARY_AFTER = {"grasp", "stow", "place_on", "jump"}


def resolve_scene_for_spec(spec: ScenarioSpec) -> SceneStateInput:
    """Build `SceneStateInput` from `ScenarioSpec` and enforce `avoid` constraints as non-graspable obstacles."""
    objs: List[SceneObjectState] = [
        o.model_copy(deep=True) for o in (spec.objects if spec.objects is not None else default_studio_objects())
    ]
    avoid_ids = {oid.lower() for c in spec.constraints if c.type == "avoid" for oid in c.objects}
    for o in objs:
        if o.id.lower() in avoid_ids:
            o.graspable = False

    # Validate explicit target references
    known_ids = {o.id.lower() for o in objs}
    for c in spec.constraints:
        if c.type in ("reach", "face", "hold_until") and c.target and c.target.lower() not in known_ids:
            raise ValueError(f"Unknown target {c.target!r} in constraint {c.type!r}.")

    return SceneStateInput(
        avatar_position=list(spec.avatar.position),
        avatar_yaw=float(spec.avatar.yaw),
        objects=objs,
    )


def split_into_phases(plan: SymbolicActionPlan) -> List[List[SymbolicActionStep]]:
    """Deterministically split a `SymbolicActionPlan` into single-goal phases (1.5..5.5s)."""
    phases: List[List[SymbolicActionStep]] = []
    cur: List[SymbolicActionStep] = []
    cur_dur = 0.0
    for step in plan.steps:
        must_cut = bool(
            cur
            and (
                step.kind in BOUNDARY_BEFORE
                or cur[-1].kind in BOUNDARY_AFTER
                or cur_dur + float(step.duration_sec) > 5.5
            )
        )
        if must_cut:
            phases.append(cur)
            cur, cur_dur = [], 0.0
        cur.append(step.model_copy(deep=True))
        cur_dur += float(step.duration_sec)
    if cur:
        phases.append(cur)
    return phases


def _phase_name_and_goal(steps: List[SymbolicActionStep], idx: int) -> Tuple[str, str, List[str]]:
    primary = steps[0]
    for s in steps:
        if s.kind in ("grasp", "stow", "place_on", "sit", "lie", "stand_up", "touch", "jump"):
            primary = s
            break
    obj = primary.target_object or "area"
    clean_obj = re.sub(r"[^a-z0-9_]+", "_", obj.lower()).strip("_") or "area"

    if primary.kind == "grasp":
        hand = primary.hand or "right"
        return (
            f"pickup_{clean_obj}",
            f"Reach and grasp {obj} cleanly with the {hand} hand.",
            [f"{hand} hand within 3 cm of {obj} at contact frame", "wrist twist < 35 deg"],
        )
    if primary.kind == "stow":
        return (
            f"stow_{clean_obj}",
            f"Tuck {obj} smoothly into the pocket at waist level.",
            ["wrist twist < 35 deg", "no furniture penetration"],
        )
    if primary.kind == "place_on":
        return (
            f"place_{clean_obj}",
            f"Place held object gently on {obj}.",
            ["wrist twist < 35 deg", "no furniture penetration"],
        )
    if primary.kind == "jump":
        return (
            f"jump_{idx}",
            "Jump cleanly into the air and land balanced.",
            ["airborne apex > 1.15m", "no furniture penetration"],
        )
    if primary.kind == "walk_to":
        if primary.action == "walk_around":
            return (
                f"walk_around_{clean_obj}",
                f"Walk smoothly around {obj} without colliding.",
                ["no furniture penetration", "foot skate ratio < 0.1"],
            )
        if primary.target_object is None:
            return (
                f"walk_away_{idx}",
                "Continue walking smoothly in the target direction.",
                ["no furniture penetration", "foot skate ratio < 0.1"],
            )
        return (
            f"walk_to_{clean_obj}",
            f"Walk smoothly toward {obj}.",
            ["no furniture penetration", "foot skate ratio < 0.1"],
        )
    return (
        f"{primary.kind}_{idx}",
        primary.prompt_hint or f"Perform {primary.kind} naturally.",
        ["no furniture penetration"],
    )


def _rescale_durations(phase_steps: List[List[SymbolicActionStep]], target_total: float) -> None:
    durs = [max(1.5, min(5.5, sum(float(s.duration_sec) for s in steps))) for steps in phase_steps]
    cur_total = sum(durs)
    if cur_total <= 1e-6 or abs(cur_total - target_total) <= 0.15:
        return
    scale = target_total / cur_total
    for steps in phase_steps:
        p_dur = max(1.5, min(5.5, round(sum(float(s.duration_sec) for s in steps) * scale, 2)))
        per = round(p_dur / len(steps), 2)
        for s in steps:
            s.duration_sec = max(1.0, min(5.5, per))


async def plan_scenario_phases(
    spec: ScenarioSpec,
    use_llm: bool = True,
    symbolic_plan_override: Optional[SymbolicActionPlan] = None,
) -> Tuple[PhasePlan, SceneStateInput]:
    """Plan and split a `ScenarioSpec` into a validated `PhasePlan` honoring hard `ConstraintSpec`s."""
    scene = resolve_scene_for_spec(spec)
    instruction = spec.instruction
    if spec.duration_sec is not None:
        instruction = f"{instruction.rstrip('.')} Total duration: {spec.duration_sec:.1f} seconds."

    if symbolic_plan_override is not None:
        sym_plan = symbolic_plan_override
    else:
        plan_res = await plan_autonomous_action(
            PlanRequest(
                instruction=instruction,
                scene=scene,
                diffusion_steps=50 if spec.quality == "fast" else 100,
                seed=spec.seed,
                use_llm=use_llm,
                initial_held_objects=dict(spec.avatar.held_objects),
            )
        )
        sym_plan = plan_res.symbolic_plan

    grouped = split_into_phases(sym_plan)

    # Enforce hard `path` constraint: attach path_waypoints and pace onto first walk_to step (or prepend one)
    path_constraints = [c for c in spec.constraints if c.type == "path" and c.waypoints and len(c.waypoints) >= 2]
    if path_constraints:
        pc = path_constraints[0]
        attached = False
        for steps in grouped:
            for s in steps:
                if s.kind == "walk_to":
                    s.path_waypoints = [list(pt) for pt in pc.waypoints]
                    if pc.pace is not None:
                        s.pace = pc.pace
                    attached = True
                    break
            if attached:
                break
        if not attached:
            path_dur = max(1.5, min(5.5, float(pc.waypoints[-1][0]) or 2.5))
            grouped.insert(
                0,
                [
                    SymbolicActionStep(
                        kind="walk_to",
                        target_object=None,
                        action="walk_forward",
                        duration_sec=path_dur,
                        pace=pc.pace,
                        path_waypoints=[list(pt) for pt in pc.waypoints],
                    )
                ],
            )

    # Enforce hard `goto` constraint: ensure a final walk_to step exists & propagate pace
    goto_constraints = [c for c in spec.constraints if c.type == "goto" and c.position]
    if goto_constraints and grouped[-1][-1].kind != "walk_to":
        grouped.append([SymbolicActionStep(kind="walk_to", target_object=None, action="walk_forward", duration_sec=2.5)])
    for c in spec.constraints:
        if c.type == "goto" and c.pace is not None:
            for steps in reversed(grouped):
                walk_steps = [s for s in steps if s.kind == "walk_to"]
                if walk_steps:
                    walk_steps[-1].pace = c.pace
                    break

    # Enforce `reach` time_sec window if provided
    for c in spec.constraints:
        if c.type == "reach" and c.target and c.time_sec and len(c.time_sec) == 2:
            t_start = float(c.time_sec[0])
            for p_idx, steps in enumerate(grouped):
                if any(s.kind == "grasp" and s.target_object == c.target for s in steps):
                    if c.hand:
                        for s in steps:
                            if s.kind == "grasp":
                                s.hand = c.hand
                    if p_idx > 0:
                        prev_total = sum(sum(float(s.duration_sec) for s in g) for g in grouped[:p_idx])
                        if prev_total > 0 and abs(prev_total - t_start) > 0.25:
                            _rescale_durations(grouped[:p_idx], max(1.5 * p_idx, t_start))
                    break

    # Enforce total duration_sec if provided
    dur_target = spec.duration_sec
    for c in spec.constraints:
        if c.type == "duration" and c.by_time_sec is not None:
            dur_target = float(c.by_time_sec)
    if dur_target is not None:
        _rescale_durations(grouped, dur_target)

    phases: List[PhaseSpec] = []
    cur_t = 0.0
    for idx, steps in enumerate(grouped[:8]):
        p_dur = max(1.5, min(5.5, round(sum(float(s.duration_sec) for s in steps), 2)))
        name, goal, criteria = _phase_name_and_goal(steps, idx)
        # Attach relevant hard constraints to this phase
        p_hard: List[ConstraintSpec] = []
        for c in spec.constraints:
            if c.type == "avoid":
                p_hard.append(c)
            elif c.type == "reach" and any(s.kind == "grasp" and s.target_object == c.target for s in steps):
                p_hard.append(c)
            elif c.type == "goto" and idx == len(grouped[:8]) - 1:
                p_hard.append(c)
            elif c.type == "path" and c.waypoints and len(c.waypoints) >= 2 and any(
                s.kind == "walk_to" and s.path_waypoints is not None for s in steps
            ):
                p_hard.append(c)

        phases.append(
            PhaseSpec(
                index=idx,
                name=name,
                goal=goal,
                steps=steps,
                duration_sec=p_dur,
                start_time_sec=round(cur_t, 2),
                success_criteria=criteria,
                hard_constraints=p_hard,
            )
        )
        cur_t += p_dur

    return PhasePlan(phases=phases), scene
