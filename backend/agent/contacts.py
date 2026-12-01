"""Contact, reach, furniture penetration, and foot-skate measurements for the autonomous agent."""

from __future__ import annotations

from typing import Any, Dict, List, Optional

import numpy as np
from scipy.spatial.transform import Rotation as R

from backend.action_planner import SceneStateInput
from backend.agent.models import ContactReport
from backend.motion_audit import _compute_foot_skate


def measure_vrm_contacts(
    vrm_json: Dict[str, Any],
    scene: Optional[SceneStateInput] = None,
    frames: Optional[List[int]] = None,
) -> ContactReport:
    """Measure hand-to-target distance at grasp contact, furniture penetrations, and foot-skate."""
    scene_obj = scene or SceneStateInput()
    hips = np.asarray(vrm_json.get("hips_position") or [], dtype=np.float64)
    n_frames = int(hips.shape[0]) if hips.ndim == 2 else 0
    if n_frames == 0:
        return ContactReport()

    fps = float((vrm_json.get("metadata") or {}).get("fps") or 30.0)
    skate_ratio, _ = _compute_foot_skate(vrm_json, fps)
    tracked = vrm_json.get("tracked_joint_positions_m") or {}
    quats = vrm_json.get("vrm_humanoid_quats") or {}
    events = vrm_json.get("interaction_events") or []

    # 1. Hand-to-target distance and palm-to-face orientation error at grasp contact
    worst_hand_cm = 0.0
    worst_palm_off_deg = 0.0
    local_palm_normal = np.array([0.0, -1.0, 0.0], dtype=np.float64)
    for ev in events:
        if ev.get("type") not in ("grasp", "grab"):
            continue
        sf = max(0, min(n_frames - 1, int(ev.get("start_frame") or 0)))
        hand_key = "LeftHand" if ev.get("hand") == "left" else "RightHand"
        if ev.get("target_position"):
            hand_seq = tracked.get(hand_key)
            if hand_seq and sf < len(hand_seq):
                d_m = float(np.linalg.norm(np.asarray(hand_seq[sf], dtype=np.float64) - np.asarray(ev["target_position"], dtype=np.float64)))
                err_cm = max(0.0, (d_m - 0.07) * 100.0)
                worst_hand_cm = max(worst_hand_cm, err_cm)

        hand_quats = quats.get(hand_key)
        if hand_quats and sf < len(hand_quats):
            hq = np.asarray(hand_quats[sf], dtype=np.float64)
            if float(np.linalg.norm(hq)) > 1e-6:
                palm_world = R.from_quat(hq).apply(local_palm_normal)
                grasp_plan = ev.get("grasp_plan") or {}
                expected_raw = grasp_plan.get("approach_dir") if isinstance(grasp_plan, dict) else None
                expected = np.asarray(expected_raw if expected_raw else [0.0, -1.0, 0.0], dtype=np.float64)
                exp_norm = float(np.linalg.norm(expected))
                if exp_norm > 1e-6:
                    expected = expected / exp_norm
                    palm_norm = float(np.linalg.norm(palm_world))
                    if palm_norm > 1e-6:
                        dot = float(np.clip(np.dot(palm_world / palm_norm, expected), -1.0, 1.0))
                        angle_deg = float(np.degrees(np.arccos(dot)))
                        worst_palm_off_deg = max(worst_palm_off_deg, angle_deg)

    # 2. Per-frame furniture XZ penetration
    posture_targets = {
        str(ev.get("target_object"))
        for ev in events
        if ev.get("type") in ("sit", "lie") and ev.get("target_object")
    }
    check_frames = sorted({max(0, min(n_frames - 1, int(f))) for f in frames}) if frames else list(range(n_frames))
    avatar_radius = 0.16
    max_pen_cm = 0.0
    pen_frames: List[Dict[str, Any]] = []

    for obj in scene_obj.objects:
        if obj.graspable or obj.id in posture_targets:
            continue
        ox, _, oz = [float(v) for v in obj.position]
        hw = float(obj.dimensions_m[0]) * 0.5 + avatar_radius
        hd = float(obj.dimensions_m[2]) * 0.5 + avatar_radius
        for f in check_frames:
            pen_x = hw - abs(float(hips[f, 0]) - ox)
            pen_z = hd - abs(float(hips[f, 2]) - oz)
            if pen_x > 0.0 and pen_z > 0.0:
                pen_cm = round(min(pen_x, pen_z) * 100.0, 2)
                max_pen_cm = max(max_pen_cm, pen_cm)
                if len(pen_frames) < 30:
                    pen_frames.append({"frame": f, "object_id": obj.id, "penetration_cm": pen_cm})

    return ContactReport(
        hand_to_target_at_contact_cm=round(worst_hand_cm, 2),
        max_furniture_penetration_cm=round(max_pen_cm, 2),
        foot_skate_ratio=skate_ratio,
        palm_off_deg=round(worst_palm_off_deg, 2),
        penetration_frames=pen_frames,
    )
