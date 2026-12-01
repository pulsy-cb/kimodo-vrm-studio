"""Post-generation physical quality audit & automatic waypoint repair (HIGenNTO-style closed loop).

Audits any generated `vrm_json` against a 3D scene (`SceneStateInput`):
1. Foot-skate during stance (`foot_contacts` + `tracked_joint_positions_m` horizontal velocity)
2. Furniture / obstacle XZ penetration (`hips_position` vs non-graspable obstacles, excluding sit/lie targets)
3. Interaction reachability (`hips_position[start_frame]` vs `target_position` of grasp/hold/touch events)

When collisions or out-of-reach errors are detected and `original_request` is provided, synthesizes
`suggested_waypoint_fixes` and `repaired_request` so the caller can automatically re-run once.
"""

from __future__ import annotations

import math
from typing import Any, Dict, List, Literal, Optional, Tuple

import numpy as np
from pydantic import BaseModel, ConfigDict, Field

from backend.action_planner import SceneStateInput
from backend.schemas import ConstraintsInput, GenerationRequest


class AuditIssue(BaseModel):
    model_config = ConfigDict(extra="forbid")

    code: str
    severity: Literal["error", "warning"]
    frame: Optional[int] = None
    object_id: Optional[str] = None
    message: str


class MotionAuditRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    vrm_json: Dict[str, Any]
    scene: Optional[SceneStateInput] = None
    original_request: Optional[GenerationRequest] = None


class MotionAuditReport(BaseModel):
    model_config = ConfigDict(extra="forbid")

    passed: bool
    issues: List[AuditIssue] = Field(default_factory=list)
    metrics: Dict[str, float] = Field(default_factory=dict)
    suggested_waypoint_fixes: List[List[float]] = Field(default_factory=list)
    repaired_request: Optional[GenerationRequest] = None


def _compute_foot_skate(vrm_json: Dict[str, Any], fps: float) -> Tuple[float, float]:
    contacts = vrm_json.get("foot_contacts") or {}
    tracked = vrm_json.get("tracked_joint_positions_m") or {}
    hips = np.asarray(vrm_json.get("hips_position") or [], dtype=np.float64)
    n_frames = len(hips)
    if n_frames < 2:
        return 0.0, 0.0

    stance_count = 0
    skate_count = 0
    max_slip = 0.0

    for side, contact_key, joint_key in (
        ("left", "left_heel", "LeftFoot"),
        ("right", "right_heel", "RightFoot"),
    ):
        c_arr = contacts.get(contact_key)
        pos_arr = tracked.get(joint_key)
        if not c_arr or not pos_arr or len(pos_arr) < 2:
            continue
        p = np.asarray(pos_arr, dtype=np.float64)
        c = np.asarray(c_arr, dtype=np.float64)
        n = min(len(p), len(c))
        if n < 2:
            continue
        horiz_vel = np.linalg.norm(np.diff(p[:n, [0, 2]], axis=0), axis=-1) * fps
        stance_mask = c[1:n] > 0.5
        if np.any(stance_mask):
            stance_vels = horiz_vel[stance_mask]
            stance_count += int(stance_vels.size)
            skate_count += int(np.sum(stance_vels > 0.08))
            max_slip = max(max_slip, float(np.max(stance_vels)))

    ratio = (skate_count / stance_count) if stance_count > 0 else 0.0
    return round(ratio, 4), round(max_slip, 4)


def _audit_wrist_twist(vrm_json: Dict[str, Any], events: List[Dict[str, Any]]) -> Tuple[float, List[AuditIssue]]:
    """Detect excessive local wrist rotation (>70 deg) or sudden frame-to-frame wrist jumps (>40 deg) during interactions."""
    quats = vrm_json.get("vrm_humanoid_quats") or {}
    issues: List[AuditIssue] = []
    global_max_deg = 0.0

    for ev in events:
        ev_type = str(ev.get("type") or "")
        if ev_type not in ("grab", "grasp", "hold_at", "hold_ear", "release"):
            continue
        hand = "left" if ev.get("hand") == "left" else "right"
        bone_key = "leftHand" if hand == "left" else "rightHand"
        q_seq = quats.get(bone_key)
        if not q_seq or len(q_seq) < 2:
            continue

        sf = max(0, int(ev.get("start_frame") or 0))
        ef = min(len(q_seq) - 1, int(ev.get("end_frame") or sf))
        if ef < sf:
            continue

        worst_deg = 0.0
        worst_frame = sf
        max_jump_deg = 0.0
        prev_q: Optional[np.ndarray] = None
        for f in range(sf, ef + 1):
            q = np.asarray(q_seq[f], dtype=np.float64)
            n = float(np.linalg.norm(q))
            if n < 1e-6:
                continue
            q = q / n
            angle_deg = math.degrees(2.0 * math.acos(min(1.0, abs(float(q[3])))))
            if angle_deg > worst_deg:
                worst_deg = angle_deg
                worst_frame = f
            if prev_q is not None:
                dot = min(1.0, abs(float(np.dot(prev_q, q))))
                jump_deg = math.degrees(2.0 * math.acos(dot))
                if jump_deg > max_jump_deg:
                    max_jump_deg = jump_deg
            prev_q = q

        global_max_deg = max(global_max_deg, worst_deg)
        if worst_deg > 70.0 or max_jump_deg > 40.0:
            target_obj = str(ev.get("target_object") or "object")
            issues.append(
                AuditIssue(
                    code="WRIST_TWIST_EXCESSIVE",
                    severity="error",
                    frame=worst_frame,
                    object_id=target_obj,
                    message=(
                        f"{hand} wrist rotation reaches {worst_deg:.1f} deg "
                        f"(max step jump {max_jump_deg:.1f} deg) at frame {worst_frame} during {ev_type}:{target_obj}."
                    ),
                )
            )

    return round(global_max_deg, 2), issues


def _audit_pelvis_flips_and_teleports(
    vrm_json: Dict[str, Any],
    events: List[Dict[str, Any]],
    fps: float,
) -> Tuple[float, List[AuditIssue]]:
    """Detect unnatural pelvis flips/saltos (outside lie/jump) and sudden pelvis teleportation."""
    from scipy.spatial.transform import Rotation as R

    hips = np.asarray(vrm_json.get("hips_position") or [], dtype=np.float64)
    hq = np.asarray((vrm_json.get("vrm_humanoid_quats") or {}).get("hips") or [], dtype=np.float64)
    n_frames = int(hips.shape[0]) if hips.ndim == 2 else 0
    issues: List[AuditIssue] = []
    max_speed_mps = 0.0

    if n_frames >= 2:
        horiz_speeds = np.linalg.norm(np.diff(hips[:, [0, 2]], axis=0), axis=-1) * fps
        max_speed_mps = float(np.max(horiz_speeds))
        if max_speed_mps > 4.5:
            worst_f = int(np.argmax(horiz_speeds))
            issues.append(
                AuditIssue(
                    code="PELVIS_TELEPORT_SPEED",
                    severity="error",
                    frame=worst_f,
                    message=f"Pelvis horizontal speed reaches {max_speed_mps:.2f} m/s at frame {worst_f} (> 4.5 m/s).",
                )
            )

    exempt_frames = set()
    for ev in events:
        if ev.get("type") in ("lie", "jump"):
            sf = max(0, int(ev.get("start_frame") or 0) - 10)
            ef = int(ev.get("end_frame") or sf) + 10
            exempt_frames.update(range(sf, ef + 1))

    if hq.ndim == 2 and hq.shape[1] == 4:
        worst_tilt = 0.0
        worst_f = -1
        for f in range(len(hq)):
            if f in exempt_frames:
                continue
            q = hq[f]
            n = float(np.linalg.norm(q))
            if n < 1e-6:
                continue
            up_y = float(R.from_quat(q / n).apply([0.0, 1.0, 0.0])[1])
            tilt = math.degrees(math.acos(max(-1.0, min(1.0, up_y))))
            if tilt > worst_tilt:
                worst_tilt = tilt
                worst_f = f
        if worst_tilt > 55.0 and worst_f >= 0:
            issues.append(
                AuditIssue(
                    code="PELVIS_FLIP_SALTO",
                    severity="error",
                    frame=worst_f,
                    message=f"Pelvis tilted {worst_tilt:.1f} deg at frame {worst_f} (unwanted flip/salto).",
                )
            )

    return round(max_speed_mps, 3), issues


def audit_vrm_motion(
    vrm_json: Dict[str, Any],
    scene: Optional[SceneStateInput] = None,
    original_request: Optional[GenerationRequest] = None,
) -> MotionAuditReport:
    scene_obj = scene or SceneStateInput()
    meta = vrm_json.get("metadata") or {}
    fps = float(meta.get("fps") or 30.0)
    hips = np.asarray(vrm_json.get("hips_position") or [], dtype=np.float64)
    n_frames = int(hips.shape[0]) if hips.ndim == 2 else 0
    events = vrm_json.get("interaction_events") or []

    issues: List[AuditIssue] = []
    suggested_fixes: List[List[float]] = []

    # 1. Foot-skate audit
    skate_ratio, max_slip_mps = _compute_foot_skate(vrm_json, fps)
    if skate_ratio > 0.20:
        issues.append(
            AuditIssue(
                code="FOOT_SKATE_HIGH",
                severity="warning",
                message=f"Foot skate on {skate_ratio * 100:.1f}% of stance frames (max {max_slip_mps:.2f} m/s).",
            )
        )

    # 2. Furniture / obstacle collision audit
    posture_targets = {
        str(ev.get("target_object"))
        for ev in events
        if ev.get("type") in ("sit", "lie") and ev.get("target_object")
    }
    avatar_radius = 0.16
    collision_frames = 0
    max_penetration_m = 0.0

    if n_frames > 0:
        for obj in scene_obj.objects:
            if obj.graspable or obj.id in posture_targets:
                continue
            ox, _, oz = [float(v) for v in obj.position]
            half_w = float(obj.dimensions_m[0]) * 0.5 + avatar_radius
            half_d = float(obj.dimensions_m[2]) * 0.5 + avatar_radius
            best_pen = 0.0
            best_frame = -1
            for f in range(n_frames):
                dx = float(hips[f, 0]) - ox
                dz = float(hips[f, 2]) - oz
                pen_x = half_w - abs(dx)
                pen_z = half_d - abs(dz)
                if pen_x > 0.0 and pen_z > 0.0:
                    pen = min(pen_x, pen_z)
                    collision_frames += 1
                    if pen > best_pen:
                        best_pen = pen
                        best_frame = f
                    if pen > max_penetration_m:
                        max_penetration_m = pen

            if best_pen > 0.05 and best_frame >= 0:
                dx = float(hips[best_frame, 0]) - ox
                dz = float(hips[best_frame, 2]) - oz
                if abs(dx) > abs(dz):
                    safe_x = ox + (half_w + 0.12) * (1.0 if dx >= 0 else -1.0)
                    safe_z = float(hips[best_frame, 2])
                else:
                    safe_x = float(hips[best_frame, 0])
                    safe_z = oz + (half_d + 0.12) * (1.0 if dz >= 0 else -1.0)
                yaw = round(math.atan2(ox - safe_x, oz - safe_z), 4)
                suggested_fixes.append([int(best_frame), round(safe_x, 3), round(safe_z, 3), yaw])
                issues.append(
                    AuditIssue(
                        code="FURNITURE_COLLISION",
                        severity="error",
                        frame=best_frame,
                        object_id=obj.id,
                        message=f"Pelvis penetrates {obj.id} by {best_pen * 100:.1f} cm at frame {best_frame}.",
                    )
                )

    # 3. Interaction reachability audit
    max_reach_dist_m = 0.0
    if n_frames > 0:
        for ev in events:
            ev_type = str(ev.get("type") or "")
            tpos = ev.get("target_position")
            if ev_type not in ("grab", "grasp", "hold_at", "hold_ear", "touch") or not tpos or len(tpos) != 3:
                continue
            sf = max(0, min(n_frames - 1, int(ev.get("start_frame") or 0)))
            hip_pos = hips[sf]
            dist = float(np.linalg.norm(hip_pos - np.asarray(tpos, dtype=np.float64)))
            if dist > max_reach_dist_m:
                max_reach_dist_m = dist
            # Only flag grasp/grab/touch anchor reachability from hips; hold_at/hold_ear moves with the character
            if ev_type in ("grab", "grasp", "touch") and dist > 0.85:
                dx = float(tpos[0]) - float(hip_pos[0])
                dz = float(tpos[2]) - float(hip_pos[2])
                horiz = math.hypot(dx, dz) or 1.0
                stand_x = float(tpos[0]) - (dx / horiz) * 0.48
                stand_z = float(tpos[2]) - (dz / horiz) * 0.48
                yaw = round(math.atan2(dx, dz), 4)
                suggested_fixes.append([sf, round(stand_x, 3), round(stand_z, 3), yaw])
                issues.append(
                    AuditIssue(
                        code="OUT_OF_REACH",
                        severity="error",
                        frame=sf,
                        object_id=str(ev.get("target_object") or "object"),
                        message=f"Target {ev.get('target_object')} is {dist:.2f}m from hips at frame {sf} (> 0.85m).",
                    )
                )

    # 3b. Anatomical wrist-twist audit during object interactions
    max_wrist_angle_deg, wrist_issues = _audit_wrist_twist(vrm_json, events)
    issues.extend(wrist_issues)

    # 3c. Pelvis flip/salto and teleport speed audit
    max_pelvis_speed_mps, pelvis_issues = _audit_pelvis_flips_and_teleports(vrm_json, events, fps)
    issues.extend(pelvis_issues)

    repaired_req: Optional[GenerationRequest] = None
    if original_request is not None and suggested_fixes:
        repaired_req = original_request.model_copy(deep=True)
        existing = {int(round(wp[0])): list(wp) for wp in (repaired_req.constraints.root_2d_waypoints if repaired_req.constraints else [])}
        for fix in suggested_fixes:
            existing[int(round(fix[0]))] = fix
        merged = [existing[k] for k in sorted(existing.keys())]
        if repaired_req.constraints is None:
            repaired_req.constraints = ConstraintsInput(root_2d_waypoints=merged)
        else:
            repaired_req.constraints.root_2d_waypoints = merged
        repaired_req.client_request_id = f"{original_request.client_request_id or 'repaired'}-fix"

    passed = not any(i.severity == "error" for i in issues)
    return MotionAuditReport(
        passed=passed,
        issues=issues,
        metrics={
            "n_frames": float(n_frames),
            "foot_skate_ratio": skate_ratio,
            "max_foot_slip_mps": max_slip_mps,
            "collision_frames": float(collision_frames),
            "max_penetration_m": round(max_penetration_m, 4),
            "max_reach_dist_m": round(max_reach_dist_m, 4),
            "max_wrist_angle_deg": max_wrist_angle_deg,
            "max_pelvis_speed_mps": max_pelvis_speed_mps,
        },
        suggested_waypoint_fixes=suggested_fixes,
        repaired_request=repaired_req,
    )
