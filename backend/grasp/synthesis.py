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
