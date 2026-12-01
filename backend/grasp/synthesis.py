"""Geometry-driven grasp synthesis producing wrist targets, pre-grasp approach, and finger contact points."""

from __future__ import annotations

from typing import Any, List, Literal, Tuple

import numpy as np
from pydantic import BaseModel
from scipy.spatial.transform import Rotation as R


class GraspPlan(BaseModel):
    object_id: str
    hand: Literal["left", "right"]
    grip_family: str
    wrist_position: List[float]
    wrist_rotation_quat: List[float]
    pregrasp_position: List[float]
    approach_dir: List[float]
    contact_points: List[List[float]]
    pelvis_height: float
    finger_profile: str


def _quat_from_basis(x: np.ndarray, y: np.ndarray, z: np.ndarray) -> List[float]:
    xn = x / max(float(np.linalg.norm(x)), 1e-9)
    yn = y - np.dot(y, xn) * xn
    if float(np.linalg.norm(yn)) < 1e-6:
        fallback = np.array([0.0, 1.0, 0.0]) if abs(float(xn[1])) < 0.9 else np.array([1.0, 0.0, 0.0])
        yn = fallback - np.dot(fallback, xn) * xn
    yn = yn / max(float(np.linalg.norm(yn)), 1e-9)
    zn = np.cross(xn, yn)
    zn = zn / max(float(np.linalg.norm(zn)), 1e-9)
    m = np.stack([xn, yn, zn], axis=1)
    return [float(v) for v in R.from_matrix(m).as_quat()]


def synthesize_grasp(obj: Any, avatar_xz: Tuple[float, float], hand: Literal["left", "right"] = "right") -> GraspPlan:
    """Synthesize a deterministic contact-based grasp plan for any `SceneObjectState`."""
    ox, oy, oz = [float(v) for v in obj.position]
    w, h, d = [float(v) for v in obj.dimensions_m]
    fam = str(obj.geometric_family).lower()

    to_obj = np.array([ox - float(avatar_xz[0]), 0.0, oz - float(avatar_xz[1])], dtype=np.float64)
    n_to = float(np.linalg.norm(to_obj))
    to_obj = np.array([0.0, 0.0, -1.0], dtype=np.float64) if n_to < 1e-6 else to_obj / n_to

    if "thin" in fam or "sheet" in fam:
        approach = np.array([0.0, -1.0, 0.0], dtype=np.float64)
        top = oy + max(h, 0.002)
        contact_mid = np.array([ox, top, oz], dtype=np.float64) - to_obj * (min(w, d) * 0.35)
        wrist = contact_mid - to_obj * 0.075 + np.array([0.0, 0.145 if oy < 0.45 else 0.035, 0.0])
        distal = to_obj
        palm_normal = np.array([0.0, -1.0, 0.0], dtype=np.float64)
        radial = np.cross(palm_normal, distal) * (1.0 if hand == "right" else -1.0)
        contacts = [(contact_mid + radial * 0.01).tolist(), (contact_mid - radial * 0.01).tolist()]
        profile = "pinch"
        pelvis = 0.50 if oy < 0.45 else 0.96
    elif "handle" in fam:
        approach = to_obj
        contact_mid = np.array([ox + 0.06, oy + h * 0.5, oz], dtype=np.float64)
        wrist = contact_mid - to_obj * 0.08
        distal = np.array([0.0, 0.0, -1.0], dtype=np.float64)
        palm_normal = -to_obj
        contacts = [contact_mid.tolist()]
        profile = "handle_hook"
        pelvis = 0.96
    else:
        approach = to_obj
        contact_mid = np.array([ox, oy + h * 0.5, oz], dtype=np.float64) - to_obj * (d * 0.5)
        wrist = contact_mid - to_obj * 0.06
        distal = to_obj
        palm_normal = np.cross(np.array([0.0, 1.0, 0.0], dtype=np.float64), to_obj)
        if np.linalg.norm(palm_normal) < 1e-6:
            palm_normal = np.array([1.0, 0.0, 0.0], dtype=np.float64)
        contacts = [contact_mid.tolist()]
        profile = "power_wrap"
        pelvis = 0.55 if oy < 0.45 else 0.96

    x_axis = -distal if hand == "right" else distal
    y_axis = -palm_normal
    z_axis = np.cross(x_axis, y_axis)
    q = _quat_from_basis(x_axis, y_axis, z_axis)

    return GraspPlan(
        object_id=str(obj.id),
        hand=hand,
        grip_family=profile,
        wrist_position=[round(float(v), 4) for v in wrist],
        wrist_rotation_quat=[round(float(v), 6) for v in q],
        pregrasp_position=[round(float(v), 4) for v in (wrist - approach * 0.10)],
        approach_dir=[round(float(v), 4) for v in approach],
        contact_points=[[round(float(c), 4) for c in p] for p in contacts],
        pelvis_height=pelvis,
        finger_profile=profile,
    )


class TwoHandGraspPlan(BaseModel):
    object_id: str
    left_wrist_position: List[float]
    left_wrist_rotation_quat: List[float]
    right_wrist_position: List[float]
    right_wrist_rotation_quat: List[float]
    pelvis_height: float
    grip_family: str = "two_hand"


class HingeArcPlan(BaseModel):
    object_id: str
    hinge_pivot: List[float]
    hinge_axis: List[float]
    open_angle_deg: float
    waypoints: List[List[float]]


def synthesize_two_hand_carry(obj: Any, avatar_xz: Tuple[float, float]) -> TwoHandGraspPlan:
    """Synthesize symmetric two-hand lateral carry targets on opposite ±w/2 faces."""
    ox, oy, oz = [float(v) for v in obj.position]
    w, h, _ = [float(v) for v in obj.dimensions_m]

    to_obj = np.array([ox - float(avatar_xz[0]), 0.0, oz - float(avatar_xz[1])], dtype=np.float64)
    n_to = float(np.linalg.norm(to_obj))
    to_obj = np.array([0.0, 0.0, -1.0], dtype=np.float64) if n_to < 1e-6 else to_obj / n_to

    up = np.array([0.0, 1.0, 0.0], dtype=np.float64)
    right_lat = np.cross(to_obj, up)
    n_lat = float(np.linalg.norm(right_lat))
    right_lat = np.array([1.0, 0.0, 0.0], dtype=np.float64) if n_lat < 1e-6 else right_lat / n_lat

    center = np.array([ox, oy + h * 0.5, oz], dtype=np.float64)
    left_wrist = center - right_lat * (w * 0.5)
    right_wrist = center + right_lat * (w * 0.5)

    # Inward-facing palms: left palm normal = +right_lat, right palm normal = -right_lat
    left_x = to_obj
    left_y = -right_lat
    left_z = np.cross(left_x, left_y)
    left_q = _quat_from_basis(left_x, left_y, left_z)

    right_x = -to_obj
    right_y = right_lat
    right_z = np.cross(right_x, right_y)
    right_q = _quat_from_basis(right_x, right_y, right_z)

    pelvis = 0.55 if oy < 0.45 else 0.96

    return TwoHandGraspPlan(
        object_id=str(obj.id),
        left_wrist_position=[round(float(v), 4) for v in left_wrist],
        left_wrist_rotation_quat=[round(float(v), 6) for v in left_q],
        right_wrist_position=[round(float(v), 4) for v in right_wrist],
        right_wrist_rotation_quat=[round(float(v), 6) for v in right_q],
        pelvis_height=pelvis,
    )


def synthesize_hinge_arc(
    obj: Any,
    hinge_pivot: List[float],
    hinge_axis: List[float],
    open_angle_deg: float,
    steps: int = 5,
) -> HingeArcPlan:
    """Generate world-space hand waypoints along a circular arc around hinge_pivot/hinge_axis."""
    pivot = np.asarray(hinge_pivot, dtype=np.float64)
    axis = np.asarray(hinge_axis, dtype=np.float64)
    n_axis = float(np.linalg.norm(axis))
    axis_unit = np.array([0.0, 1.0, 0.0], dtype=np.float64) if n_axis < 1e-8 else axis / n_axis

    ox, oy, oz = [float(v) for v in obj.position]
    _, h, _ = [float(v) for v in obj.dimensions_m]
    p0 = np.array([ox, oy + h * 0.5, oz], dtype=np.float64)
    rel0 = p0 - pivot

    n_steps = max(1, int(steps))
    waypoints: List[List[float]] = []
    for i in range(n_steps):
        frac = 1.0 if n_steps == 1 else float(i) / float(n_steps - 1)
        theta = np.deg2rad(float(open_angle_deg) * frac)
        p_i = R.from_rotvec(axis_unit * theta).apply(rel0) + pivot
        waypoints.append([round(float(v), 4) for v in p_i])

    return HingeArcPlan(
        object_id=str(obj.id),
        hinge_pivot=[round(float(v), 4) for v in pivot],
        hinge_axis=[round(float(v), 6) for v in axis_unit],
        open_angle_deg=float(open_angle_deg),
        waypoints=waypoints,
    )
