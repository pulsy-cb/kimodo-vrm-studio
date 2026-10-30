"""Real SOMA77 Forward Kinematics & Analytical 2-Bone Inverse Kinematics Adapter for Kimodo.

Converts high-level spatial/postural constraints (root_2d_waypoints, end_effectors, full_body_keyframes)
into exact SOMA77 77-joint local axis-angle poses and root positions expected by nv-tlabs/kimodo's
Root2DConstraintSet, FullBodyConstraintSet, and EndEffectorConstraintSet.
"""

from __future__ import annotations

import math
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
from scipy.spatial.transform import Rotation

from .schemas import ConstraintsInput, EndEffectorConstraintInput, FullBodyKeyframeInput
from .soma77_data import SOMA77_JOINTS, SOMA77_RELAXED_HANDS_ROT_MATS

SOMA77_NAME_TO_IDX: Dict[str, int] = {j["name"]: i for i, j in enumerate(SOMA77_JOINTS)}
SOMA77_PARENTS: np.ndarray = np.array([j["parent"] for j in SOMA77_JOINTS], dtype=np.int64)
SOMA77_OFFSETS: np.ndarray = np.array([j["offset"] for j in SOMA77_JOINTS], dtype=np.float64)
SOMA77_NEUTRAL: np.ndarray = np.array([j["neutral"] for j in SOMA77_JOINTS], dtype=np.float64)

# Default standing pelvis height in meters for SOMA77 (puts feet at y ≈ 0.045m, toes at y ≈ 0.0m)
DEFAULT_STANDING_PELVIS_Y = 0.96

LIMB_CHAINS = {
    "left_hand": ("LeftArm", "LeftForeArm", "LeftHand", "left-hand"),
    "right_hand": ("RightArm", "RightForeArm", "RightHand", "right-hand"),
    "left_foot": ("LeftLeg", "LeftShin", "LeftFoot", "left-foot"),
    "right_foot": ("RightLeg", "RightShin", "RightFoot", "right-foot"),
}


def rot_y(yaw: float) -> np.ndarray:
    """3x3 rotation matrix around +Y axis by `yaw` radians."""
    c, s = math.cos(yaw), math.sin(yaw)
    return np.array([[c, 0.0, s], [0.0, 1.0, 0.0], [-s, 0.0, c]], dtype=np.float64)


def rot_x(pitch: float) -> np.ndarray:
    """3x3 rotation matrix around +X axis by `pitch` radians."""
    c, s = math.cos(pitch), math.sin(pitch)
    return np.array([[1.0, 0.0, 0.0], [0.0, c, -s], [0.0, s, c]], dtype=np.float64)


def rot_z(roll: float) -> np.ndarray:
    """3x3 rotation matrix around +Z axis by `roll` radians."""
    c, s = math.cos(roll), math.sin(roll)
    return np.array([[c, -s, 0.0], [s, c, 0.0], [0.0, 0.0, 1.0]], dtype=np.float64)


def axis_angle_to_mat(aa: np.ndarray) -> np.ndarray:
    """Convert (..., 3) axis-angle vectors to (..., 3, 3) rotation matrices."""
    aa = np.asarray(aa, dtype=np.float64)
    shape = aa.shape[:-1]
    flat = aa.reshape(-1, 3)
    mats = Rotation.from_rotvec(flat).as_matrix()
    return mats.reshape(*shape, 3, 3)


def mat_to_axis_angle(mats: np.ndarray) -> np.ndarray:
    """Convert (..., 3, 3) rotation matrices to (..., 3) axis-angle vectors."""
    mats = np.asarray(mats, dtype=np.float64)
    shape = mats.shape[:-2]
    flat = mats.reshape(-1, 3, 3)
    rotvecs = Rotation.from_matrix(flat).as_rotvec()
    return rotvecs.reshape(*shape, 3)


def quat_xyzw_to_mat(q: List[float] | np.ndarray) -> np.ndarray:
    """Convert [x, y, z, w] unit quaternion to (3, 3) rotation matrix."""
    arr = np.asarray(q, dtype=np.float64)
    return Rotation.from_quat(arr).as_matrix()


def soma77_fk(
    local_rot_mats: np.ndarray,
    root_pos: np.ndarray,
) -> Tuple[np.ndarray, np.ndarray]:
    """Run forward kinematics on SOMA77 skeleton.

    Args:
        local_rot_mats: (77, 3, 3) or (T, 77, 3, 3) local rotation matrices in standard T-pose.
        root_pos: (3,) or (T, 3) root (Hips) world positions in meters.

    Returns:
        (global_rot_mats, posed_joints) with shapes matching input batching.
    """
    single = local_rot_mats.ndim == 3
    if single:
        local_rot_mats = local_rot_mats[None, ...]
        root_pos = np.asarray(root_pos, dtype=np.float64)[None, ...]
    else:
        local_rot_mats = np.asarray(local_rot_mats, dtype=np.float64)
        root_pos = np.asarray(root_pos, dtype=np.float64)

    T = local_rot_mats.shape[0]
    global_rots = np.zeros((T, 77, 3, 3), dtype=np.float64)
    posed_joints = np.zeros((T, 77, 3), dtype=np.float64)

    for i in range(77):
        p = SOMA77_PARENTS[i]
        if p < 0:
            global_rots[:, i] = local_rot_mats[:, i]
            posed_joints[:, i] = root_pos
        else:
            global_rots[:, i] = np.matmul(global_rots[:, p], local_rot_mats[:, i])
            off = SOMA77_OFFSETS[i]
            posed_joints[:, i] = posed_joints[:, p] + np.einsum("tij,j->ti", global_rots[:, p], off)

    if single:
        return global_rots[0], posed_joints[0]
    return global_rots, posed_joints


def _rot_between_unit_vecs(u: np.ndarray, v: np.ndarray) -> np.ndarray:
    """Return 3x3 rotation matrix rotating unit vector `u` to unit vector `v`."""
    u = u / max(np.linalg.norm(u), 1e-12)
    v = v / max(np.linalg.norm(v), 1e-12)
    dot = float(np.clip(np.dot(u, v), -1.0, 1.0))
    if dot > 1.0 - 1e-10:
        return np.eye(3, dtype=np.float64)
    if dot < -1.0 + 1e-10:
        # 180 degree rotation around an orthogonal axis
        ortho = np.array([1.0, 0.0, 0.0], dtype=np.float64)
        if abs(u[0]) > 0.9:
            ortho = np.array([0.0, 1.0, 0.0], dtype=np.float64)
        axis = np.cross(u, ortho)
        axis /= np.linalg.norm(axis)
        return Rotation.from_rotvec(axis * math.pi).as_matrix()
    axis = np.cross(u, v)
    axis_len = np.linalg.norm(axis)
    axis /= axis_len
    angle = math.acos(dot)
    return Rotation.from_rotvec(axis * angle).as_matrix()


def solve_two_bone_ik(
    local_rot_mats: np.ndarray,
    root_pos: np.ndarray,
    upper_name: str,
    mid_name: str,
    end_name: str,
    target_pos: np.ndarray,
    pole_vector_world: np.ndarray,
    end_world_rot: Optional[np.ndarray] = None,
    strict_reach: bool = True,
) -> Dict[str, Any]:
    """Analytical two-bone IK solver on SOMA77 modifying `local_rot_mats` in place.

    Solves global orientations for `upper_name` and `mid_name` (and optionally `end_name`)
    so `end_name` reaches `target_pos` with bend plane guided by `pole_vector_world`.
    """
    u_idx = SOMA77_NAME_TO_IDX[upper_name]
    m_idx = SOMA77_NAME_TO_IDX[mid_name]
    e_idx = SOMA77_NAME_TO_IDX[end_name]
    u_parent = SOMA77_PARENTS[u_idx]

    global_rots, posed = soma77_fk(local_rot_mats, root_pos)
    origin = posed[u_idx].copy()
    mid_cur = posed[m_idx].copy()
    end_cur = posed[e_idx].copy()

    l1 = float(np.linalg.norm(mid_cur - origin))
    l2 = float(np.linalg.norm(end_cur - mid_cur))
    max_reach = l1 + l2
    min_reach = abs(l1 - l2)

    target = np.asarray(target_pos, dtype=np.float64)
    vec_to_target = target - origin
    dist = float(np.linalg.norm(vec_to_target))

    # Reject completely unreasonable targets (e.g. > max_reach + 0.35m when strict_reach=True)
    if strict_reach and dist > max_reach + 0.35:
        raise ValueError(
            f"End-effector target for {end_name} at {target.tolist()} is unreachable from "
            f"{upper_name} at {origin.round(4).tolist()} (distance={dist:.3f}m, limb_length={max_reach:.3f}m)."
        )

    clamped_dist = float(np.clip(dist, min_reach + 1e-4, max_reach - 1e-4))
    dir_unit = vec_to_target / max(dist, 1e-9) if dist > 1e-9 else np.array([0.0, -1.0, 0.0], dtype=np.float64)

    # Compute bend direction from pole vector orthogonal to dir_unit
    pole_rel = np.asarray(pole_vector_world, dtype=np.float64) - origin
    bend = pole_rel - np.dot(pole_rel, dir_unit) * dir_unit
    if np.linalg.norm(bend) < 1e-6:
        fallback = np.array([0.0, 0.0, 1.0], dtype=np.float64)
        bend = fallback - np.dot(fallback, dir_unit) * dir_unit
        if np.linalg.norm(bend) < 1e-6:
            fallback = np.array([1.0, 0.0, 0.0], dtype=np.float64)
            bend = fallback - np.dot(fallback, dir_unit) * dir_unit
    bend /= np.linalg.norm(bend)

    along = (l1 * l1 - l2 * l2 + clamped_dist * clamped_dist) / (2.0 * clamped_dist)
    perp = math.sqrt(max(0.0, l1 * l1 - along * along))
    desired_mid = origin + dir_unit * along + bend * perp
    desired_end = origin + dir_unit * clamped_dist

    # 1. Rotate upper bone so (mid - origin) aligns with (desired_mid - origin)
    cur_u_dir = (mid_cur - origin) / l1
    des_u_dir = (desired_mid - origin) / l1
    delta_u = _rot_between_unit_vecs(cur_u_dir, des_u_dir)
    new_u_global = delta_u @ global_rots[u_idx]
    parent_u_global = global_rots[u_parent] if u_parent >= 0 else np.eye(3, dtype=np.float64)
    local_rot_mats[u_idx] = parent_u_global.T @ new_u_global

    # Re-evaluate FK after upper bone update
    global_rots, posed = soma77_fk(local_rot_mats, root_pos)
    mid_new = posed[m_idx]
    end_new = posed[e_idx]

    # 2. Rotate middle bone so (end - mid) aligns with (desired_end - mid)
    cur_m_dir = (end_new - mid_new) / l2
    des_m_dir = (desired_end - mid_new) / max(np.linalg.norm(desired_end - mid_new), 1e-9)
    delta_m = _rot_between_unit_vecs(cur_m_dir, des_m_dir)
    new_m_global = delta_m @ global_rots[m_idx]
    local_rot_mats[m_idx] = global_rots[u_idx].T @ new_m_global

    # Re-evaluate FK after middle bone update
    global_rots, posed = soma77_fk(local_rot_mats, root_pos)

    # 3. Set end-effector global orientation if requested
    if end_world_rot is not None:
        local_rot_mats[e_idx] = global_rots[m_idx].T @ end_world_rot
        global_rots, posed = soma77_fk(local_rot_mats, root_pos)

    achieved = posed[e_idx]
    residual = float(np.linalg.norm(achieved - desired_end))
    target_err = float(np.linalg.norm(achieved - target))
    return {
        "effector": end_name,
        "origin": origin.tolist(),
        "target": target.tolist(),
        "achieved": achieved.tolist(),
        "limb_length": max_reach,
        "requested_distance": dist,
        "clamped_distance": clamped_dist,
        "ik_residual_m": residual,
        "target_error_m": target_err,
    }


def build_base_soma77_pose(
    pelvis_pos: List[float] | np.ndarray,
    pelvis_yaw: float = 0.0,
    posture: str = "standing",
    foot_targets: Optional[Dict[str, List[float]]] = None,
    hand_targets: Optional[Dict[str, List[float]]] = None,
    joint_rotations: Optional[Dict[str, List[float]]] = None,
) -> Tuple[np.ndarray, np.ndarray, List[Dict[str, Any]]]:
    """Construct a complete SOMA77 pose (local_rot_mats [77,3,3], root_pos [3]) with FK/IK evidence."""
    local_rots = SOMA77_RELAXED_HANDS_ROT_MATS.copy()
    root = np.asarray(pelvis_pos, dtype=np.float64).copy()
    evidence: List[Dict[str, Any]] = []

    fwd = np.array([math.sin(pelvis_yaw), 0.0, math.cos(pelvis_yaw)], dtype=np.float64)
    left_vec = np.array([math.cos(pelvis_yaw), 0.0, -math.sin(pelvis_yaw)], dtype=np.float64)

    if posture == "lying":
        # Lying supine on the bed: pelvis pitched back -86 deg so torso lies horizontally along -fwd
        local_rots[0] = rot_y(pelvis_yaw) @ rot_x(-math.radians(86.0))
        local_rots[SOMA77_NAME_TO_IDX["Spine1"]] = rot_x(math.radians(6.0))
        local_rots[SOMA77_NAME_TO_IDX["Neck1"]] = rot_x(math.radians(14.0))
        # Relax arms alongside body instead of T-pose
        local_rots[SOMA77_NAME_TO_IDX["LeftArm"]] = rot_z(-math.radians(72.0)) @ rot_x(math.radians(8.0))
        local_rots[SOMA77_NAME_TO_IDX["RightArm"]] = rot_z(math.radians(72.0)) @ rot_x(math.radians(8.0))
        local_rots[SOMA77_NAME_TO_IDX["LeftForeArm"]] = rot_y(-math.radians(15.0))
        local_rots[SOMA77_NAME_TO_IDX["RightForeArm"]] = rot_y(math.radians(15.0))
        # Relax legs slightly on mattress
        local_rots[SOMA77_NAME_TO_IDX["LeftLeg"]] = rot_x(-math.radians(8.0))
        local_rots[SOMA77_NAME_TO_IDX["RightLeg"]] = rot_x(-math.radians(8.0))
        local_rots[SOMA77_NAME_TO_IDX["LeftShin"]] = rot_x(math.radians(12.0))
        local_rots[SOMA77_NAME_TO_IDX["RightShin"]] = rot_x(math.radians(12.0))
    elif posture == "sitting":
        # Upright seated posture
        local_rots[0] = rot_y(pelvis_yaw)
        local_rots[SOMA77_NAME_TO_IDX["Spine1"]] = rot_x(math.radians(4.0))
        local_rots[SOMA77_NAME_TO_IDX["Chest"]] = rot_x(math.radians(3.0))
        # Relaxed arms down by default unless overridden by hand_targets / end_effectors
        local_rots[SOMA77_NAME_TO_IDX["LeftArm"]] = rot_z(-math.radians(68.0)) @ rot_x(-math.radians(18.0))
        local_rots[SOMA77_NAME_TO_IDX["RightArm"]] = rot_z(math.radians(68.0)) @ rot_x(-math.radians(18.0))
        local_rots[SOMA77_NAME_TO_IDX["LeftForeArm"]] = rot_y(-math.radians(35.0))
        local_rots[SOMA77_NAME_TO_IDX["RightForeArm"]] = rot_y(math.radians(35.0))

        # Solve both legs so feet are planted on floor in front of chair
        default_l_foot = root + left_vec * 0.12 + fwd * 0.36
        default_l_foot[1] = 0.045
        default_r_foot = root - left_vec * 0.12 + fwd * 0.36
        default_r_foot[1] = 0.045
        l_target = np.asarray((foot_targets or {}).get("left_foot", default_l_foot), dtype=np.float64)
        r_target = np.asarray((foot_targets or {}).get("right_foot", default_r_foot), dtype=np.float64)

        knee_pole_l = root + left_vec * 0.14 + fwd * 0.55 + np.array([0.0, 0.15, 0.0])
        knee_pole_r = root - left_vec * 0.14 + fwd * 0.55 + np.array([0.0, 0.15, 0.0])
        foot_world_rot = rot_y(pelvis_yaw)
        evidence.append(
            solve_two_bone_ik(
                local_rots, root, "LeftLeg", "LeftShin", "LeftFoot", l_target, knee_pole_l, foot_world_rot, strict_reach=False
            )
        )
        evidence.append(
            solve_two_bone_ik(
                local_rots, root, "RightLeg", "RightShin", "RightFoot", r_target, knee_pole_r, foot_world_rot, strict_reach=False
            )
        )
    else:
        # Standing or custom posture
        local_rots[0] = rot_y(pelvis_yaw)
        # Natural relaxed arms at sides instead of rigid horizontal T-pose
        local_rots[SOMA77_NAME_TO_IDX["LeftArm"]] = rot_z(-math.radians(74.0)) @ rot_x(-math.radians(6.0))
        local_rots[SOMA77_NAME_TO_IDX["RightArm"]] = rot_z(math.radians(74.0)) @ rot_x(-math.radians(6.0))
        local_rots[SOMA77_NAME_TO_IDX["LeftForeArm"]] = rot_y(-math.radians(18.0))
        local_rots[SOMA77_NAME_TO_IDX["RightForeArm"]] = rot_y(math.radians(18.0))

        # Plant feet on floor beneath pelvis unless foot_targets override
        default_l_foot = np.array([root[0], 0.045, root[2]]) + left_vec * 0.105 + fwd * 0.01
        default_r_foot = np.array([root[0], 0.045, root[2]]) - left_vec * 0.105 + fwd * 0.01
        l_target = np.asarray((foot_targets or {}).get("left_foot", default_l_foot), dtype=np.float64)
        r_target = np.asarray((foot_targets or {}).get("right_foot", default_r_foot), dtype=np.float64)
        knee_pole_l = root + left_vec * 0.12 + fwd * 0.45 - np.array([0.0, 0.45, 0.0])
        knee_pole_r = root - left_vec * 0.12 + fwd * 0.45 - np.array([0.0, 0.45, 0.0])
        foot_world_rot = rot_y(pelvis_yaw)
        evidence.append(
            solve_two_bone_ik(
                local_rots, root, "LeftLeg", "LeftShin", "LeftFoot", l_target, knee_pole_l, foot_world_rot, strict_reach=False
            )
        )
        evidence.append(
            solve_two_bone_ik(
                local_rots, root, "RightLeg", "RightShin", "RightFoot", r_target, knee_pole_r, foot_world_rot, strict_reach=False
            )
        )

    # Apply explicit joint_rotations overrides if provided
    if joint_rotations:
        for bname, rot_val in joint_rotations.items():
            if bname not in SOMA77_NAME_TO_IDX:
                raise ValueError(f"Unknown SOMA77 bone name in joint_rotations: {bname!r}")
            j_idx = SOMA77_NAME_TO_IDX[bname]
            if len(rot_val) == 3:
                local_rots[j_idx] = axis_angle_to_mat(np.asarray(rot_val, dtype=np.float64))
            elif len(rot_val) == 4:
                local_rots[j_idx] = quat_xyzw_to_mat(rot_val)

    # Apply optional hand_targets on full-body keyframe
    if hand_targets:
        for h_key, h_pos in hand_targets.items():
            if h_key not in ("left_hand", "right_hand"):
                raise ValueError(f"Unsupported hand_targets key: {h_key!r}")
            u_name, m_name, e_name, _ = LIMB_CHAINS[h_key]
            target_arr = np.asarray(h_pos, dtype=np.float64)
            _assist_spine_and_clavicle_for_hand_reach(local_rots, root, u_name, target_arr)
            side_sign = 1.0 if h_key == "left_hand" else -1.0
            elbow_pole = root + left_vec * (0.32 * side_sign) - fwd * 0.15 + np.array([0.0, 0.15, 0.0])
            evidence.append(
                solve_two_bone_ik(
                    local_rots, root, u_name, m_name, e_name, target_arr, elbow_pole, None, strict_reach=True
                )
            )

    return local_rots, root, evidence


def _assist_spine_and_clavicle_for_hand_reach(
    local_rots: np.ndarray,
    root: np.ndarray,
    upper_arm_name: str,
    target_xyz: np.ndarray,
) -> None:
    """Naturally lean the spine (`Spine1`, `Spine2`, `Chest`) when a hand target on a desk/table requires torso flexion."""
    u_idx = SOMA77_NAME_TO_IDX[upper_arm_name]
    m_name = "LeftForeArm" if "Left" in upper_arm_name else "RightForeArm"
    e_name = "LeftHand" if "Left" in upper_arm_name else "RightHand"
    m_idx = SOMA77_NAME_TO_IDX[m_name]
    e_idx = SOMA77_NAME_TO_IDX[e_name]

    _, posed = soma77_fk(local_rots, root)
    arm_len = float(np.linalg.norm(posed[m_idx] - posed[u_idx]) + np.linalg.norm(posed[e_idx] - posed[m_idx]))
    dist = float(np.linalg.norm(target_xyz - posed[u_idx]))
    if dist <= arm_len - 0.01 or dist > arm_len + 0.35:
        return

    # Pitch Spine1, Spine2, Chest forward progressively up to 54 degrees total until shoulder is within arm_len - 0.015m
    s1_idx = SOMA77_NAME_TO_IDX["Spine1"]
    s2_idx = SOMA77_NAME_TO_IDX["Spine2"]
    ch_idx = SOMA77_NAME_TO_IDX["Chest"]
    sh_name = "LeftShoulder" if "Left" in upper_arm_name else "RightShoulder"
    sh_idx = SOMA77_NAME_TO_IDX[sh_name]
    side_sign = -1.0 if "Left" in upper_arm_name else 1.0
    base_s1 = local_rots[s1_idx].copy()
    base_s2 = local_rots[s2_idx].copy()
    base_ch = local_rots[ch_idx].copy()
    base_sh = local_rots[sh_idx].copy()

    for deg in range(4, 58, 4):
        rad_each = math.radians(deg / 3.0)
        pitch_mat = rot_x(rad_each)
        local_rots[s1_idx] = base_s1 @ pitch_mat
        local_rots[s2_idx] = base_s2 @ pitch_mat
        local_rots[ch_idx] = base_ch @ pitch_mat
        # Depress and protract clavicle slightly toward low/forward target
        clav_rad = math.radians(min(20.0, deg * 0.35))
        local_rots[sh_idx] = base_sh @ rot_z(side_sign * clav_rad) @ rot_y(-side_sign * clav_rad * 0.6)
        _, posed_try = soma77_fk(local_rots, root)
        new_dist = float(np.linalg.norm(target_xyz - posed_try[u_idx]))
        if new_dist <= arm_len - 0.015:
            break
    else:
        # If still slightly short (e.g. standing slightly back from a low desk), lower pelvis slightly (knee bend) and shift horizontally
        _, posed_try = soma77_fk(local_rots, root)
        sh_pos = posed_try[u_idx].copy()
        dy = float(sh_pos[1] - target_xyz[1])
        r_goal = arm_len - 0.015
        if dy > r_goal * 0.82:
            drop_y = min(0.12, dy - r_goal * 0.78)
            root[1] -= drop_y
            sh_pos[1] -= drop_y
            dy = float(sh_pos[1] - target_xyz[1])
        vec_xz = np.array([target_xyz[0] - sh_pos[0], 0.0, target_xyz[2] - sh_pos[2]], dtype=np.float64)
        n_xz = float(np.linalg.norm(vec_xz))
        if abs(dy) < r_goal and n_xz > 1e-6:
            max_xz = math.sqrt(max(0.0, r_goal * r_goal - dy * dy))
            if n_xz > max_xz and (n_xz - max_xz) <= 0.35:
                root += (vec_xz / n_xz) * (n_xz - max_xz)


def _interpolate_root_at_frame(
    frame: int,
    waypoints: List[List[float]],
    full_body_keyframes: List[FullBodyKeyframeInput],
    default_heading: float = 0.0,
) -> Tuple[np.ndarray, float, str]:
    """Estimate reference pelvis [x, y, z], yaw, and posture at `frame` for End-Effector IK solving."""
    # Check if a full_body_keyframe is nearby or exact
    if full_body_keyframes:
        nearest_fb = min(full_body_keyframes, key=lambda k: abs(k.frame - frame))
        if abs(nearest_fb.frame - frame) <= 25:
            return (
                np.asarray(nearest_fb.pelvis_pos, dtype=np.float64).copy(),
                float(nearest_fb.pelvis_yaw),
                nearest_fb.posture,
            )

    if not waypoints:
        return np.array([0.0, DEFAULT_STANDING_PELVIS_Y, 0.0], dtype=np.float64), default_heading, "standing"

    if frame <= int(waypoints[0][0]):
        wp = waypoints[0]
        yaw = float(wp[3]) if len(wp) == 4 else default_heading
        return np.array([wp[1], DEFAULT_STANDING_PELVIS_Y, wp[2]], dtype=np.float64), yaw, "standing"

    if frame >= int(waypoints[-1][0]):
        wp = waypoints[-1]
        yaw = float(wp[3]) if len(wp) == 4 else default_heading
        return np.array([wp[1], DEFAULT_STANDING_PELVIS_Y, wp[2]], dtype=np.float64), yaw, "standing"

    for i in range(len(waypoints) - 1):
        w0, w1 = waypoints[i], waypoints[i + 1]
        f0, f1 = int(w0[0]), int(w1[0])
        if f0 <= frame <= f1:
            alpha = (frame - f0) / max(1, f1 - f0)
            x = (1.0 - alpha) * w0[1] + alpha * w1[1]
            z = (1.0 - alpha) * w0[2] + alpha * w1[2]
            if len(w0) == 4 and len(w1) == 4:
                yaw = (1.0 - alpha) * w0[3] + alpha * w1[3]
            elif len(w0) == 4:
                yaw = float(w0[3])
            elif len(w1) == 4:
                yaw = float(w1[3])
            else:
                dx, dz = w1[1] - w0[1], w1[2] - w0[2]
                yaw = math.atan2(dx, dz) if math.hypot(dx, dz) > 1e-3 else default_heading
            return np.array([x, DEFAULT_STANDING_PELVIS_Y, z], dtype=np.float64), float(yaw), "standing"

    return np.array([0.0, DEFAULT_STANDING_PELVIS_Y, 0.0], dtype=np.float64), default_heading, "standing"


def compile_constraints_to_kimodo(
    constraints: Optional[ConstraintsInput],
    default_heading: float = 0.0,
) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
    """Compile high-level `ConstraintsInput` into Kimodo native constraint dicts + audit report.

    Returns:
        `(kimodo_constraint_dicts, ik_audit_report)`
    """
    if constraints is None:
        return [], {"constraint_count": 0, "ik_solves": []}

    kimodo_list: List[Dict[str, Any]] = []
    ik_solves: List[Dict[str, Any]] = []

    # 1. Root 2D waypoints -> Root2DConstraintSet dict
    if constraints.root_2d_waypoints:
        frame_indices: List[int] = []
        smooth_root_2d: List[List[float]] = []
        headings: List[List[float]] = []
        has_all_yaws = all(len(wp) == 4 for wp in constraints.root_2d_waypoints)

        for wp in constraints.root_2d_waypoints:
            f = int(round(wp[0]))
            frame_indices.append(f)
            smooth_root_2d.append([float(wp[1]), float(wp[2])])
            if has_all_yaws:
                yaw = float(wp[3])
                headings.append([math.cos(yaw), math.sin(yaw)])

        root2d_dict: Dict[str, Any] = {
            "type": "root2d",
            "frame_indices": frame_indices,
            "smooth_root_2d": smooth_root_2d,
        }
        if has_all_yaws and headings:
            root2d_dict["global_root_heading"] = headings
        kimodo_list.append(root2d_dict)

    # 2. Full-body keyframes -> FullBodyConstraintSet dict
    if constraints.full_body_keyframes:
        sorted_fb = sorted(constraints.full_body_keyframes, key=lambda k: k.frame)
        fb_frames: List[int] = []
        fb_local_rots: List[List[List[float]]] = []
        fb_roots: List[List[float]] = []

        for fb in sorted_fb:
            local_mats, root_vec, ev = build_base_soma77_pose(
                pelvis_pos=fb.pelvis_pos,
                pelvis_yaw=fb.pelvis_yaw,
                posture=fb.posture,
                foot_targets=fb.foot_targets,
                hand_targets=fb.hand_targets,
                joint_rotations=fb.joint_rotations,
            )
            aa = mat_to_axis_angle(local_mats)  # (77, 3)
            fb_frames.append(int(fb.frame))
            fb_local_rots.append(aa.tolist())
            fb_roots.append(root_vec.tolist())
            ik_solves.append(
                {
                    "kind": "fullbody",
                    "frame": int(fb.frame),
                    "posture": fb.posture,
                    "pelvis_pos": root_vec.tolist(),
                    "pelvis_yaw": float(fb.pelvis_yaw),
                    "limb_solves": ev,
                }
            )

        kimodo_list.append(
            {
                "type": "fullbody",
                "frame_indices": fb_frames,
                "local_joints_rot": fb_local_rots,
                "root_positions": fb_roots,
            }
        )

    # 3. End-effector constraints -> grouped by joint type into LeftHand/RightHand/LeftFoot/RightFoot dicts
    if constraints.end_effectors:
        by_joint: Dict[str, Dict[int, Tuple[List[List[float]], List[float], Dict[str, Any]]]] = {}

        for ee in constraints.end_effectors:
            u_name, m_name, e_name, kimodo_type = LIMB_CHAINS[ee.joint]
            frames = list(range(ee.start_frame, ee.end_frame + 1, ee.frame_step))
            if ee.end_frame not in frames:
                frames.append(ee.end_frame)

            for f in frames:
                ref_root, ref_yaw, ref_posture = _interpolate_root_at_frame(
                    f,
                    constraints.root_2d_waypoints,
                    constraints.full_body_keyframes,
                    default_heading=default_heading,
                )
                if ee.pelvis_pos is not None:
                    ref_root = np.asarray(ee.pelvis_pos, dtype=np.float64).copy()
                if ee.pelvis_yaw is not None:
                    ref_yaw = float(ee.pelvis_yaw)

                target_xyz = np.asarray(ee.position, dtype=np.float64)

                # Automatically position reference pelvis within natural ergonomic reach if not explicitly overridden
                if ee.pelvis_pos is None and ee.joint in ("left_hand", "right_hand"):
                    horiz_dist = math.hypot(target_xyz[0] - ref_root[0], target_xyz[2] - ref_root[2])
                    if horiz_dist > 0.55 and horiz_dist < 1.15:
                        # Shift reference root slightly toward target so shoulder-to-hand is comfortably reachable
                        dir_xz = np.array([target_xyz[0] - ref_root[0], target_xyz[2] - ref_root[2]], dtype=np.float64)
                        dir_xz /= np.linalg.norm(dir_xz)
                        ref_root[0] = target_xyz[0] - dir_xz[0] * 0.42
                        ref_root[2] = target_xyz[2] - dir_xz[1] * 0.42

                local_mats, root_vec, _ = build_base_soma77_pose(
                    pelvis_pos=ref_root,
                    pelvis_yaw=ref_yaw,
                    posture=ref_posture,
                )
                if "hand" in ee.joint:
                    _assist_spine_and_clavicle_for_hand_reach(local_mats, root_vec, u_name, target_xyz)

                fwd = np.array([math.sin(ref_yaw), 0.0, math.cos(ref_yaw)], dtype=np.float64)
                left_vec = np.array([math.cos(ref_yaw), 0.0, -math.sin(ref_yaw)], dtype=np.float64)
                side_sign = 1.0 if "left" in ee.joint else -1.0

                if "hand" in ee.joint:
                    pole = root_vec + left_vec * (0.35 * side_sign) - fwd * 0.18 + np.array([0.0, 0.10, 0.0])
                else:
                    pole = root_vec + left_vec * (0.14 * side_sign) + fwd * 0.45 + np.array([0.0, 0.10, 0.0])

                end_rot = quat_xyzw_to_mat(ee.rotation_quat) if ee.rotation_quat is not None else None
                solve_info = solve_two_bone_ik(
                    local_mats,
                    root_vec,
                    u_name,
                    m_name,
                    e_name,
                    target_xyz,
                    pole,
                    end_world_rot=end_rot,
                    strict_reach=True,
                )
                aa = mat_to_axis_angle(local_mats)
                by_joint.setdefault(kimodo_type, {})[f] = (aa.tolist(), root_vec.tolist(), solve_info)

        for kimodo_type, frame_map in by_joint.items():
            sorted_frames = sorted(frame_map.keys())
            kimodo_list.append(
                {
                    "type": kimodo_type,
                    "frame_indices": sorted_frames,
                    "local_joints_rot": [frame_map[f][0] for f in sorted_frames],
                    "root_positions": [frame_map[f][1] for f in sorted_frames],
                }
            )
            for f in sorted_frames:
                ik_solves.append({"kind": kimodo_type, "frame": f, **frame_map[f][2]})

    max_ik_err = max((s.get("ik_residual_m", 0.0) for s in ik_solves if "ik_residual_m" in s), default=0.0)
    return kimodo_list, {
        "constraint_count": len(kimodo_list),
        "max_ik_residual_m": max_ik_err,
        "ik_solves": ik_solves,
    }
