"""Anatomical joint-angle & swing-twist inspection on VRM motion JSON."""

from __future__ import annotations

import math
from typing import Any, Dict, List, Optional, Sequence, Tuple

import numpy as np

from backend.agent.models import PoseReport, PoseViolation

WRIST_AXES: Dict[str, Tuple[str, np.ndarray]] = {
    "right_wrist": ("rightHand", np.array([-1.0, 0.0, 0.0], dtype=np.float64)),
    "left_wrist": ("leftHand", np.array([1.0, 0.0, 0.0], dtype=np.float64)),
}

HINGE_BONES: Dict[str, Tuple[str, str]] = {
    "right_elbow": ("rightLowerArm", "elbow_flex"),
    "left_elbow": ("leftLowerArm", "elbow_flex"),
    "right_knee": ("rightLowerLeg", "knee_flex"),
    "left_knee": ("leftLowerLeg", "knee_flex"),
}

LIMITS_DEG: Dict[str, float] = {
    "wrist_twist": 35.0,
    "wrist_swing": 55.0,
    "elbow_flex": 150.0,
    "knee_flex": 150.0,
    "spine_bend": 70.0,
}

ALL_BODY_PARTS = ("right_wrist", "left_wrist", "right_elbow", "left_elbow", "right_knee", "left_knee", "spine")


def swing_twist(q_xyzw: np.ndarray, axis: np.ndarray) -> Tuple[float, float]:
    """Return `(twist_deg, swing_deg)` of local quaternion `q_xyzw` around unit `axis`."""
    q = np.asarray(q_xyzw, dtype=np.float64)
    n = float(np.linalg.norm(q))
    if n < 1e-9:
        return 0.0, 0.0
    q = q / n
    ax = np.asarray(axis, dtype=np.float64)
    ax = ax / max(float(np.linalg.norm(ax)), 1e-9)

    v, w = q[:3], float(q[3])
    proj = float(np.dot(v, ax)) * ax
    twist = np.array([proj[0], proj[1], proj[2], w], dtype=np.float64)
    tn = float(np.linalg.norm(twist))
    twist = np.array([0.0, 0.0, 0.0, 1.0]) if tn < 1e-9 else twist / tn
    twist_deg = math.degrees(2.0 * math.atan2(float(np.linalg.norm(twist[:3])), abs(float(twist[3]))))

    # swing = q * inv(twist)
    tx, ty, tz, tw = twist
    inv = np.array([-tx, -ty, -tz, tw], dtype=np.float64)
    x1, y1, z1, w1 = q
    x2, y2, z2, w2 = inv
    sw = w1 * w2 - x1 * x2 - y1 * y2 - z1 * z2
    swing_deg = math.degrees(2.0 * math.acos(min(1.0, abs(float(sw)))))
    return round(twist_deg, 2), round(swing_deg, 2)


def _quat_angle_deg(q_xyzw: Sequence[float]) -> float:
    q = np.asarray(q_xyzw, dtype=np.float64)
    n = float(np.linalg.norm(q))
    if n < 1e-9:
        return 0.0
    return round(math.degrees(2.0 * math.acos(min(1.0, abs(float(q[3] / n))))), 2)


def inspect_vrm_pose(
    vrm_json: Dict[str, Any],
    frames: Optional[List[int]] = None,
    body_parts: Optional[List[str]] = None,
) -> PoseReport:
    """Compute anatomical joint metrics and limit violations across requested frames."""
    quats = vrm_json.get("vrm_humanoid_quats") or {}
    hips = vrm_json.get("hips_position") or []
    n_frames = len(hips)
    if n_frames == 0:
        return PoseReport()

    if frames is None:
        step = max(1, n_frames // 20)
        sel_frames = list(range(0, n_frames, step))
        if (n_frames - 1) not in sel_frames:
            sel_frames.append(n_frames - 1)
    else:
        sel_frames = sorted({max(0, min(n_frames - 1, int(f))) for f in frames})[:30]

    parts = [p for p in (body_parts or list(ALL_BODY_PARTS)) if p in ALL_BODY_PARTS]
    per_frame: Dict[str, Dict[str, Dict[str, float]]] = {}
    violations: List[PoseViolation] = []
    max_wrist_twist = 0.0

    for f in sel_frames:
        f_dict: Dict[str, Dict[str, float]] = {}
        for part in parts:
            if part in WRIST_AXES:
                bone, axis = WRIST_AXES[part]
                seq = quats.get(bone)
                if seq and f < len(seq):
                    tw, sw = swing_twist(np.asarray(seq[f], dtype=np.float64), axis)
                    f_dict[part] = {"twist_deg": tw, "swing_deg": sw}
                    max_wrist_twist = max(max_wrist_twist, tw)
                    if tw > LIMITS_DEG["wrist_twist"]:
                        violations.append(
                            PoseViolation(frame=f, body_part=part, metric="wrist_twist", value=tw, limit=LIMITS_DEG["wrist_twist"])
                        )
                    if sw > LIMITS_DEG["wrist_swing"]:
                        violations.append(
                            PoseViolation(frame=f, body_part=part, metric="wrist_swing", value=sw, limit=LIMITS_DEG["wrist_swing"])
                        )
            elif part in HINGE_BONES:
                bone, lim_key = HINGE_BONES[part]
                seq = quats.get(bone)
                if seq and f < len(seq):
                    ang = _quat_angle_deg(seq[f])
                    f_dict[part] = {"flex_deg": ang}
                    if ang > LIMITS_DEG[lim_key]:
                        violations.append(
                            PoseViolation(frame=f, body_part=part, metric=lim_key, value=ang, limit=LIMITS_DEG[lim_key])
                        )
            elif part == "spine":
                total_bend = 0.0
                for sb in ("spine", "chest", "upperChest"):
                    seq = quats.get(sb)
                    if seq and f < len(seq):
                        total_bend += _quat_angle_deg(seq[f])
                total_bend = round(total_bend, 2)
                f_dict["spine"] = {"bend_deg": total_bend}
                if total_bend > LIMITS_DEG["spine_bend"]:
                    violations.append(
                        PoseViolation(frame=f, body_part="spine", metric="spine_bend", value=total_bend, limit=LIMITS_DEG["spine_bend"])
                    )
        per_frame[str(f)] = f_dict

    return PoseReport(
        per_frame=per_frame,
        violations=violations,
        max_wrist_twist_deg=round(max_wrist_twist, 2),
    )
