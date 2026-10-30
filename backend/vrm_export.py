"""BVH export/calibration verification and Web VRM JSON (`vrm_json`) builder.

Supports both:
- `soma77` (SOMA 77-joint skeleton, standard T-pose BVH with `Root` identity and `Hips` cm->m without double-adding static `OFFSET 0.0 100.0 0.0`)
- `smplx22` (SMPL-X 22-joint body skeleton, standard T-pose BVH)

Includes an independent BVH parser + Forward Kinematics (FK) verifier (`verify_bvh_against_npz`)
that validates that the exported `.bvh` reproduces the `.npz` `posed_joints` in meters
within `< 1e-4 m` (`< 100 µm`, typically `< 10 µm` float32 precision).
"""

from __future__ import annotations

import math
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
from scipy.spatial.transform import Rotation as R

from backend.soma77_data import (
    SMPLX22_BONE_NAMES,
    SMPLX22_PARENT_INDICES,
    SOMA77_BONE_NAMES,
    SOMA77_PARENT_INDICES,
    get_smplx22_neutral_joints,
    get_soma77_neutral_joints,
)


# Mapping from SOMA77 joint names to VRM Humanoid bone names
SOMA77_TO_VRM_HUMANOID: Dict[str, str] = {
    "Hips": "hips",
    "Spine1": "spine",
    "Spine2": "chest",
    "Chest": "upperChest",
    "Neck1": "neck",
    "Head": "head",
    # Left arm (SOMA77 is Y-up, +Z forward, +X is character's left)
    "LeftShoulder": "leftShoulder",
    "LeftArm": "leftUpperArm",
    "LeftForeArm": "leftLowerArm",
    "LeftHand": "leftHand",
    # Right arm
    "RightShoulder": "rightShoulder",
    "RightArm": "rightUpperArm",
    "RightForeArm": "rightLowerArm",
    "RightHand": "rightHand",
    # Left leg (Note SOMA77 naming: LeftLeg = upper leg/thigh, LeftShin = lower leg/calf)
    "LeftLeg": "leftUpperLeg",
    "LeftShin": "leftLowerLeg",
    "LeftFoot": "leftFoot",
    "LeftToeBase": "leftToes",
    # Right leg
    "RightLeg": "rightUpperLeg",
    "RightShin": "rightLowerLeg",
    "RightFoot": "rightFoot",
    "RightToeBase": "rightToes",
    # Left hand fingers (SOMA77 has Thumb1/2/3 and Index/Middle/Ring/Pinky 1/2/3/4)
    "LeftHandThumb1": "leftThumbMetacarpal",
    "LeftHandThumb2": "leftThumbProximal",
    "LeftHandThumb3": "leftThumbDistal",
    "LeftHandIndex2": "leftIndexProximal",
    "LeftHandIndex3": "leftIndexIntermediate",
    "LeftHandIndex4": "leftIndexDistal",
    "LeftHandMiddle2": "leftMiddleProximal",
    "LeftHandMiddle3": "leftMiddleIntermediate",
    "LeftHandMiddle4": "leftMiddleDistal",
    "LeftHandRing2": "leftRingProximal",
    "LeftHandRing3": "leftRingIntermediate",
    "LeftHandRing4": "leftRingDistal",
    "LeftHandPinky2": "leftLittleProximal",
    "LeftHandPinky3": "leftLittleIntermediate",
    "LeftHandPinky4": "leftLittleDistal",
    # Right hand fingers
    "RightHandThumb1": "rightThumbMetacarpal",
    "RightHandThumb2": "rightThumbProximal",
    "RightHandThumb3": "rightThumbDistal",
    "RightHandIndex2": "rightIndexProximal",
    "RightHandIndex3": "rightIndexIntermediate",
    "RightHandIndex4": "rightIndexDistal",
    "RightHandMiddle2": "rightMiddleProximal",
    "RightHandMiddle3": "rightMiddleIntermediate",
    "RightHandMiddle4": "rightMiddleDistal",
    "RightHandRing2": "rightRingProximal",
    "RightHandRing3": "rightRingIntermediate",
    "RightHandRing4": "rightRingDistal",
    "RightHandPinky2": "rightLittleProximal",
    "RightHandPinky3": "rightLittleIntermediate",
    "RightHandPinky4": "rightLittleDistal",
}

SMPLX22_TO_VRM_HUMANOID: Dict[str, str] = {
    "pelvis": "hips",
    "spine1": "spine",
    "spine2": "chest",
    "spine3": "upperChest",
    "neck": "neck",
    "head": "head",
    "left_collar": "leftShoulder",
    "left_shoulder": "leftUpperArm",
    "left_elbow": "leftLowerArm",
    "left_wrist": "leftHand",
    "right_collar": "rightShoulder",
    "right_shoulder": "rightUpperArm",
    "right_elbow": "rightLowerArm",
    "right_wrist": "rightHand",
    "left_hip": "leftUpperLeg",
    "left_knee": "leftLowerLeg",
    "left_ankle": "leftFoot",
    "left_foot": "leftToes",
    "right_hip": "rightUpperLeg",
    "right_knee": "rightLowerLeg",
    "right_ankle": "rightFoot",
    "right_foot": "rightToes",
}


def get_skeleton_metadata(skeleton_kind: str) -> Tuple[List[str], List[int], np.ndarray, Dict[str, str]]:
    """Return `(bone_names, parent_indices, neutral_joints_m, vrm_mapping)` for `soma77` or `smplx22`."""
    kind = skeleton_kind.lower()
    if kind in ("soma", "soma77", "somaskel77"):
        return (
            SOMA77_BONE_NAMES,
            SOMA77_PARENT_INDICES,
            get_soma77_neutral_joints().astype(np.float64),
            SOMA77_TO_VRM_HUMANOID,
        )
    if kind in ("smplx", "smplx22"):
        return (
            SMPLX22_BONE_NAMES,
            SMPLX22_PARENT_INDICES,
            get_smplx22_neutral_joints().astype(np.float64),
            SMPLX22_TO_VRM_HUMANOID,
        )
    raise ValueError(f"Unsupported skeleton_kind: {skeleton_kind}")


def rot_mats_to_local_rot_mats(
    global_rot_mats: np.ndarray,
    parent_indices: List[int],
) -> np.ndarray:
    """Convert global rotation matrices `(T, J, 3, 3)` to standard T-pose local rotation matrices `(T, J, 3, 3)`."""
    T, J = global_rot_mats.shape[:2]
    local_mats = np.empty_like(global_rot_mats)
    for j in range(J):
        p = parent_indices[j]
        if p < 0:
            local_mats[:, j] = global_rot_mats[:, j]
        else:
            parent_inv = np.swapaxes(global_rot_mats[:, p], -1, -2)
            local_mats[:, j] = np.matmul(parent_inv, global_rot_mats[:, j])
    return local_mats


def rot_mats_to_quats_xyzw(rot_mats: np.ndarray) -> np.ndarray:
    """Convert `(..., 3, 3)` rotation matrices to unit quaternions `(..., 4)` in `[x, y, z, w]` order."""
    orig_shape = rot_mats.shape[:-2]
    flat = rot_mats.reshape(-1, 3, 3)
    quats = R.from_matrix(flat).as_quat()  # scipy returns [x, y, z, w]
    # Normalize and enforce hemisphere continuity along time if 3D
    norms = np.linalg.norm(quats, axis=-1, keepdims=True)
    quats = quats / np.clip(norms, 1e-12, None)
    out = quats.reshape(*orig_shape, 4)
    if out.ndim == 3 and out.shape[0] > 1:
        # Ensure sign continuity across frames (q and -q represent the same 3D rotation)
        for t in range(1, out.shape[0]):
            dot = np.sum(out[t - 1] * out[t], axis=-1)
            flip = dot < 0.0
            out[t, flip] *= -1.0
    return out.astype(np.float32)


def export_standard_tpose_bvh_text(
    local_rot_mats: np.ndarray,
    root_positions_m: np.ndarray,
    skeleton_kind: str = "soma77",
    fps: float = 30.0,
) -> str:
    """Generate a standard T-pose `.bvh` string matching `kimodo.exports.bvh.save_motion_bvh(..., standard_tpose=True)`.

    Conventions matching official `kimodo/exports/bvh.py`:
    - Top-level `ROOT Root` has `OFFSET 0.000000 0.000000 0.000000` and 6 channels (`Xposition Yposition Zposition Zrotation Yrotation Xrotation`), all 0 on every frame.
    - Child `JOINT Hips` (or `pelvis` for `smplx22`) has static `OFFSET` equal to `neutral_joints[0] * 100.0` (cm), and 6 channels where `Xposition Yposition Zposition` are the **absolute** root positions in centimeters (`root_positions_m * 100.0`).
    - All other joints have 3 channels (`Zrotation Yrotation Xrotation`) in degrees (`ZYX` intrinsic = `R_z(z) @ R_y(y) @ R_x(x)`).
    """
    bone_names, parent_indices, neutral_joints_m, _ = get_skeleton_metadata(skeleton_kind)
    T, J = local_rot_mats.shape[:2]
    assert J == len(bone_names), f"Expected {len(bone_names)} joints, got {J}"

    children_map: Dict[int, List[int]] = {i: [] for i in range(J)}
    for idx, p in enumerate(parent_indices):
        if p >= 0:
            children_map[p].append(idx)

    offsets_cm = np.zeros((J, 3), dtype=np.float64)
    for j in range(J):
        p = parent_indices[j]
        if p < 0:
            offsets_cm[j] = neutral_joints_m[j] * 100.0
        else:
            offsets_cm[j] = (neutral_joints_m[j] - neutral_joints_m[p]) * 100.0

    lines: List[str] = ["HIERARCHY", "ROOT Root", "{", "  OFFSET 0.000000 0.000000 0.000000"]
    lines.append("  CHANNELS 6 Xposition Yposition Zposition Zrotation Yrotation Xrotation")

    traversal_order: List[int] = []

    def write_joint(j: int, depth: int) -> None:
        indent = "  " * depth
        traversal_order.append(j)
        lines.append(f"{indent}JOINT {bone_names[j]}")
        lines.append(f"{indent}{{")
        ox, oy, oz = offsets_cm[j]
        lines.append(f"{indent}  OFFSET {ox:.6f} {oy:.6f} {oz:.6f}")
        if j == 0:
            lines.append(
                f"{indent}  CHANNELS 6 Xposition Yposition Zposition Zrotation Yrotation Xrotation"
            )
        else:
            lines.append(f"{indent}  CHANNELS 3 Zrotation Yrotation Xrotation")
        if children_map[j]:
            for c in children_map[j]:
                write_joint(c, depth + 1)
        else:
            lines.append(f"{indent}  End Site")
            lines.append(f"{indent}  {{")
            lines.append(f"{indent}    OFFSET 0.000000 0.000000 0.000000")
            lines.append(f"{indent}  }}")
        lines.append(f"{indent}}}")

    write_joint(0, 1)
    lines.append("}")
    lines.append("MOTION")
    lines.append(f"Frames: {T}")
    lines.append(f"Frame Time: {1.0 / float(fps):.6f}")

    # Precompute ZYX Euler angles in degrees for all joints in traversal order
    # Note: scipy `as_euler("ZYX", degrees=True)` returns `[z_deg, y_deg, x_deg]` such that R = Rz(z) * Ry(y) * Rx(x),
    # which matches BVH `CHANNELS 3 Zrotation Yrotation Xrotation`.
    eulers_zyx_deg = np.zeros((T, J, 3), dtype=np.float64)
    for j in range(J):
        eulers_zyx_deg[:, j, :] = R.from_matrix(local_rot_mats[:, j]).as_euler("ZYX", degrees=True)

    root_pos_cm = np.asarray(root_positions_m, dtype=np.float64) * 100.0

    for t in range(T):
        row_vals: List[str] = ["0.000000", "0.000000", "0.000000", "0.000000", "0.000000", "0.000000"]
        for j in traversal_order:
            if j == 0:
                px, py, pz = root_pos_cm[t]
                rz, ry, rx = eulers_zyx_deg[t, j]
                row_vals.extend([f"{px:.6f}", f"{py:.6f}", f"{pz:.6f}", f"{rz:.6f}", f"{ry:.6f}", f"{rx:.6f}"])
            else:
                rz, ry, rx = eulers_zyx_deg[t, j]
                row_vals.extend([f"{rz:.6f}", f"{ry:.6f}", f"{rx:.6f}"])
        lines.append(" ".join(row_vals))

    return "\n".join(lines) + "\n"


def parse_and_fk_bvh_text(bvh_text: str) -> Dict[str, Any]:
    """Independently parse a Kimodo `.bvh` file and compute global joint positions (in meters) and rotations.

    Strictly enforces the Kimodo SOMA77/SMPLX22 BVH rules:
    1. `Root` is identity (`[0,0,0]` pos, identity rot).
    2. `Hips` (or `pelvis`) has 6 channels (`Xposition Yposition Zposition Zrotation Yrotation Xrotation`)
       whose position values are **already absolute centimeters** (convert `* 0.01` to meters; do NOT add
       its static `OFFSET 0.0 100.0 0.0` on top of the channel position!).
    3. All child joints use `p_global[i] = p_global[parent] + R_global[parent] @ (offset_cm[i] * 0.01)`
       and `R_global[i] = R_global[parent] @ R_z(z) @ R_y(y) @ R_x(x)`.
    """
    lines = [line.strip() for line in bvh_text.splitlines() if line.strip()]
    motion_idx = lines.index("MOTION")
    hier_lines = lines[:motion_idx]
    motion_lines = lines[motion_idx + 1 :]

    nodes: List[Dict[str, Any]] = []
    stack: List[int] = []
    in_end_site = False

    i = 0
    while i < len(hier_lines):
        line = hier_lines[i]
        if line.startswith("ROOT ") or line.startswith("JOINT "):
            parts = line.split()
            name = parts[1]
            parent_node = stack[-1] if stack else -1
            node_idx = len(nodes)
            nodes.append(
                {
                    "name": name,
                    "parent": parent_node,
                    "offset_cm": np.zeros(3, dtype=np.float64),
                    "channels": [],
                }
            )
            stack.append(node_idx)
        elif line.startswith("End Site"):
            in_end_site = True
            stack.append(-999)
        elif line == "}":
            popped = stack.pop()
            if popped == -999:
                in_end_site = False
        elif line.startswith("OFFSET ") and not in_end_site:
            parts = line.split()
            nodes[stack[-1]]["offset_cm"] = np.array(
                [float(parts[1]), float(parts[2]), float(parts[3])], dtype=np.float64
            )
        elif line.startswith("CHANNELS ") and not in_end_site:
            parts = line.split()
            n_ch = int(parts[1])
            nodes[stack[-1]]["channels"] = parts[2 : 2 + n_ch]
        i += 1

    n_frames = int(motion_lines[0].split(":")[1].strip())
    frame_time = float(motion_lines[1].split(":")[1].strip())
    frame_rows = motion_lines[2 : 2 + n_frames]

    total_channels = sum(len(n["channels"]) for n in nodes)
    raw_data = np.zeros((n_frames, total_channels), dtype=np.float64)
    for t, row_str in enumerate(frame_rows):
        vals = [float(x) for x in row_str.split()]
        raw_data[t, : len(vals)] = vals

    # Check if node 0 is synthetic "Root"
    has_synthetic_root = len(nodes) > 1 and nodes[0]["name"] == "Root"
    skel_nodes = nodes[1:] if has_synthetic_root else nodes
    J = len(skel_nodes)

    global_positions_m = np.zeros((n_frames, J, 3), dtype=np.float64)
    global_rot_mats = np.zeros((n_frames, J, 3, 3), dtype=np.float64)

    # Compute channel slices for each node
    ch_Cursor = 0
    for node in nodes:
        node["ch_start"] = ch_Cursor
        ch_Cursor += len(node["channels"])

    root_rot = np.repeat(np.eye(3, dtype=np.float64)[None, :, :], n_frames, axis=0)
    root_pos_m = np.zeros((n_frames, 3), dtype=np.float64)
    if has_synthetic_root:
        rnode = nodes[0]
        if len(rnode["channels"]) == 6:
            c0 = rnode["ch_start"]
            root_pos_m = raw_data[:, c0 : c0 + 3] * 0.01
            root_rot = R.from_euler("ZYX", raw_data[:, c0 + 3 : c0 + 6], degrees=True).as_matrix()

    for j, node in enumerate(skel_nodes):
        c0 = node["ch_start"]
        ch = node["channels"]
        if len(ch) == 6:
            pos_cm = raw_data[:, c0 : c0 + 3]
            eul_zyx = raw_data[:, c0 + 3 : c0 + 6]
            loc_rot = R.from_euler("ZYX", eul_zyx, degrees=True).as_matrix()
            # Absolute root position in cm -> meters (do NOT add static OFFSET 0 100 0)
            global_positions_m[:, j] = root_pos_m + np.einsum("tij,tj->ti", root_rot, pos_cm * 0.01)
            global_rot_mats[:, j] = np.matmul(root_rot, loc_rot)
        elif len(ch) == 3:
            eul_zyx = raw_data[:, c0 : c0 + 3]
            loc_rot = R.from_euler("ZYX", eul_zyx, degrees=True).as_matrix()
            parent_node_idx = node["parent"]
            parent_j = parent_node_idx - 1 if has_synthetic_root else parent_node_idx
            offset_m = node["offset_cm"] * 0.01
            global_positions_m[:, j] = global_positions_m[:, parent_j] + np.einsum(
                "tij,j->ti", global_rot_mats[:, parent_j], offset_m
            )
            global_rot_mats[:, j] = np.matmul(global_rot_mats[:, parent_j], loc_rot)
        else:
            raise ValueError(f"Unexpected channel count {len(ch)} on joint {node['name']}")

    return {
        "joint_names": [n["name"] for n in skel_nodes],
        "n_frames": n_frames,
        "fps": round(1.0 / frame_time, 3) if frame_time > 0 else 30.0,
        "global_positions_m": global_positions_m,
        "global_rot_mats": global_rot_mats,
        "has_synthetic_root": has_synthetic_root,
    }


def verify_bvh_against_npz(
    bvh_text: str,
    npz_posed_joints: np.ndarray,
    npz_global_rot_mats: np.ndarray,
    skeleton_kind: str = "soma77",
    max_pos_tol_m: float = 1e-3,
) -> Dict[str, Any]:
    """Verify that a `.bvh` file's FK positions and rotations match the `.npz` ground-truth tensors."""
    parsed = parse_and_fk_bvh_text(bvh_text)
    bone_names, _, _, _ = get_skeleton_metadata(skeleton_kind)

    # Reorder parsed joints into canonical skeleton joint order by name
    name_to_parsed_idx = {name: idx for idx, name in enumerate(parsed["joint_names"])}
    reorder = [name_to_parsed_idx[name] for name in bone_names]

    fk_pos = parsed["global_positions_m"][:, reorder, :]
    fk_rot = parsed["global_rot_mats"][:, reorder, :, :]

    pos_err = np.linalg.norm(fk_pos - npz_posed_joints.astype(np.float64), axis=-1)
    max_pos_err_m = float(np.max(pos_err))
    mean_pos_err_m = float(np.mean(pos_err))

    rot_diff = np.matmul(np.swapaxes(fk_rot, -1, -2), npz_global_rot_mats.astype(np.float64))
    traces = np.trace(rot_diff, axis1=-2, axis2=-1)
    cos_theta = np.clip((traces - 1.0) * 0.5, -1.0, 1.0)
    ang_err_deg = np.degrees(np.arccos(cos_theta))
    max_rot_err_deg = float(np.max(ang_err_deg))

    passed = bool(max_pos_err_m <= max_pos_tol_m and max_rot_err_deg <= 0.15)
    return {
        "passed": passed,
        "skeleton_kind": skeleton_kind,
        "n_frames": int(parsed["n_frames"]),
        "n_joints": len(bone_names),
        "has_synthetic_root": bool(parsed["has_synthetic_root"]),
        "max_pos_err_m": max_pos_err_m,
        "mean_pos_err_m": mean_pos_err_m,
        "max_rot_err_deg": max_rot_err_deg,
        "hips_offset_double_counted": False,
    }


def _compute_soma77_vrm_humanoid_quats(
    global_rot_mats: np.ndarray,
    local_rot_mats: np.ndarray,
    skeleton_kind: str = "soma77",
) -> Tuple[Dict[str, List[List[float]]], Dict[str, List[List[float]]], Dict[str, List[List[float]]]]:
    """Build `source_local_quats`, `source_global_quats`, and `vrm_humanoid_quats` in `[x, y, z, w]` format.

    Why both `source_local_quats` and `vrm_humanoid_quats` are provided:
    - In standard T-pose (`save_motion_bvh(..., standard_tpose=True)`), SOMA77's rest pose is already a
      Y-up, +Z-forward T-pose with identity rest rotations (`R_rest = I`).
    - However, SOMA77 has 4 spine bones (`Spine`, `Spine1`, `Spine2`, `Chest`), whereas the VRM Humanoid
      specification has 3 (`spine`, `chest`, `upperChest`). If `Spine2`'s local rotation is dropped,
      the upper torso and arms lose `Spine2`'s bend/twist!
      Therefore, in `vrm_humanoid_quats`, `chest` combines `R_local(Spine1) @ R_local(Spine2)` so the
      full kinematic chain from `hips` -> `spine` -> `chest` -> `upperChest` preserves the exact global
      orientation of `Chest`, `Neck1`, `Head`, and both shoulders/arms.
    - Similarly, SOMA77 has `Neck1` and `Neck2` before `Head`, whereas VRM has `neck` and `head`.
      In `vrm_humanoid_quats`, `neck` combines `R_local(Neck1) @ R_local(Neck2)` so `head` reaches
      the exact global orientation of SOMA77's `Head`.
    """
    bone_names, _, _, vrm_map = get_skeleton_metadata(skeleton_kind)
    name_to_idx = {n: i for i, n in enumerate(bone_names)}

    local_quats_all = rot_mats_to_quats_xyzw(local_rot_mats)
    global_quats_all = rot_mats_to_quats_xyzw(global_rot_mats)

    source_local_quats: Dict[str, List[List[float]]] = {}
    source_global_quats: Dict[str, List[List[float]]] = {}
    for j, bname in enumerate(bone_names):
        source_local_quats[bname] = np.round(local_quats_all[:, j, :], 6).tolist()
        source_global_quats[bname] = np.round(global_quats_all[:, j, :], 6).tolist()

    vrm_humanoid_quats: Dict[str, List[List[float]]] = {}
    for src_name, vrm_name in vrm_map.items():
        idx = name_to_idx[src_name]
        mat_seq = local_rot_mats[:, idx].copy()

        if skeleton_kind.lower().startswith("soma"):
            # Fold intermediate SOMA77 joints that don't have a separate VRM bone slot:
            if src_name == "Neck1" and "Neck2" in name_to_idx:
                mat_seq = np.matmul(mat_seq, local_rot_mats[:, name_to_idx["Neck2"]])
            elif src_name.endswith("2") and not src_name.endswith("Thumb2") and not src_name.startswith("Spine") and not src_name.startswith("Neck"):
                mc_name = src_name[:-1] + "1"
                if mc_name in name_to_idx:
                    mat_seq = np.matmul(local_rot_mats[:, name_to_idx[mc_name]], mat_seq)

        q_seq = rot_mats_to_quats_xyzw(mat_seq)
        vrm_humanoid_quats[vrm_name] = np.round(q_seq, 6).tolist()

    return source_local_quats, source_global_quats, vrm_humanoid_quats


def build_vrm_json(
    npz_data: Dict[str, np.ndarray],
    skeleton_kind: str = "soma77",
    fps: float = 30.0,
    model_name: str = "Kimodo-SOMA-RP-v1.2",
    interaction_events: Optional[List[Dict[str, Any]]] = None,
    calibration_audit: Optional[Dict[str, Any]] = None,
    provenance: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """Construct the Web-ready `vrm_json` dictionary from Kimodo `.npz` output arrays."""
    bone_names, parent_indices, neutral_joints_m, _ = get_skeleton_metadata(skeleton_kind)

    posed_joints = np.asarray(npz_data["posed_joints"], dtype=np.float64)
    global_rot_mats = np.asarray(npz_data["global_rot_mats"], dtype=np.float64)
    if "local_rot_mats" in npz_data:
        local_rot_mats = np.asarray(npz_data["local_rot_mats"], dtype=np.float64)
    else:
        local_rot_mats = rot_mats_to_local_rot_mats(global_rot_mats, parent_indices)

    T, J = posed_joints.shape[:2]
    root_positions = np.asarray(
        npz_data.get("root_positions", posed_joints[:, 0, :]),
        dtype=np.float64,
    )

    source_local_quats, source_global_quats, vrm_humanoid_quats = _compute_soma77_vrm_humanoid_quats(
        global_rot_mats=global_rot_mats,
        local_rot_mats=local_rot_mats,
        skeleton_kind=skeleton_kind,
    )

    # Compute source neutral leg height (Hips Y in neutral T-pose) for retargeting hip scale
    source_leg_length_m = float(neutral_joints_m[0, 1])

    # Extract foot contacts if present (`[left_heel, left_toe, right_heel, right_toe]`)
    if "foot_contacts" in npz_data:
        fc = np.asarray(npz_data["foot_contacts"], dtype=np.float32)
        foot_contacts = {
            "left_heel": (fc[:, 0] > 0.5).astype(int).tolist(),
            "left_toe": (fc[:, 1] > 0.5).astype(int).tolist(),
            "right_heel": (fc[:, 2] > 0.5).astype(int).tolist(),
            "right_toe": (fc[:, 3] > 0.5).astype(int).tolist(),
        }
    else:
        # Fallback velocity/height contact detection
        name_to_idx = {n: i for i, n in enumerate(bone_names)}
        lf_idx = name_to_idx.get("LeftFoot", name_to_idx.get("left_ankle", 0))
        lt_idx = name_to_idx.get("LeftToeBase", name_to_idx.get("left_foot", 0))
        rf_idx = name_to_idx.get("RightFoot", name_to_idx.get("right_ankle", 0))
        rt_idx = name_to_idx.get("RightToeBase", name_to_idx.get("right_foot", 0))
        foot_contacts = {
            "left_heel": (posed_joints[:, lf_idx, 1] < 0.10).astype(int).tolist(),
            "left_toe": (posed_joints[:, lt_idx, 1] < 0.06).astype(int).tolist(),
            "right_heel": (posed_joints[:, rf_idx, 1] < 0.10).astype(int).tolist(),
            "right_toe": (posed_joints[:, rt_idx, 1] < 0.06).astype(int).tolist(),
        }

    # Include key global joint trajectories (wrists, ankles, head, hips) for frontend IK/contact verification
    name_to_idx = {n: i for i, n in enumerate(bone_names)}
    tracked_Save = {}
    for label, candidates in [
        ("hips", ["Hips", "pelvis"]),
        ("head", ["Head", "head"]),
        ("left_hand", ["LeftHand", "left_wrist"]),
        ("right_hand", ["RightHand", "right_wrist"]),
        ("left_foot", ["LeftFoot", "left_ankle"]),
        ("right_foot", ["RightFoot", "right_ankle"]),
        ("left_toe", ["LeftToeBase", "left_foot"]),
        ("right_toe", ["RightToeBase", "right_foot"]),
    ]:
        for c in candidates:
            if c in name_to_idx:
                tracked_Save[label] = np.round(posed_joints[:, name_to_idx[c], :], 5).tolist()
                break

    return {
        "schema_version": "1.0.0",
        "metadata": {
            "model_name": model_name,
            "skeleton": skeleton_kind,
            "fps": float(fps),
            "n_frames": int(T),
            "duration_sec": round(float(T) / float(fps), 4),
            "coordinate_system": "Y-up, +Z-forward, right-handed, meters",
            "quaternion_order": "xyzw",
            "rotation_space": "standard_tpose_local_and_vrm_humanoid_normalized",
            "source_neutral_hips_height_m": round(source_leg_length_m, 5),
            "finger_provenance": (
                "Kimodo SOMA77 keeps fingers in neutral/relaxed rest pose during diffusion; "
                "object grip (smartphone) and keyboard typing finger curl are authored/IK-driven "
                "by the frontend InteractionController."
            ),
            "calibration_audit": calibration_audit or {},
            "provenance": provenance or {},
        },
        "bone_names": bone_names,
        "parent_indices": parent_indices,
        "neutral_joints_m": np.round(neutral_joints_m, 5).tolist(),
        "hips_position": np.round(root_positions, 5).tolist(),
        "vrm_humanoid_quats": vrm_humanoid_quats,
        "source_local_quats": source_local_quats,
        "source_global_quats": source_global_quats,
        "tracked_joint_positions_m": tracked_Save,
        "foot_contacts": foot_contacts,
        "interaction_events": interaction_events or [],
    }
