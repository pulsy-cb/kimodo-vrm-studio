"""Pre-computed per-frame prop tracks (`pos`, `quat`, `state`) for non-legacy objects."""

from __future__ import annotations

from typing import Any, Dict, List, Optional

import numpy as np

LEGACY_OBJECTS = frozenset({"smartphone", "laptop", "chair", "bed"})


def _smoothstep(edge0: float, edge1: float, x: float) -> float:
    if edge1 <= edge0:
        return 1.0 if x >= edge0 else 0.0
    t = max(0.0, min(1.0, (x - edge0) / (edge1 - edge0)))
    return t * t * (3.0 - 2.0 * t)


def _slerp_xyzw(q0: np.ndarray, q1: np.ndarray, t: float) -> np.ndarray:
    a = np.asarray(q0, dtype=np.float64)
    b = np.asarray(q1, dtype=np.float64)
    na = float(np.linalg.norm(a))
    nb = float(np.linalg.norm(b))
    a = np.array([0.0, 0.0, 0.0, 1.0]) if na < 1e-8 else a / na
    b = np.array([0.0, 0.0, 0.0, 1.0]) if nb < 1e-8 else b / nb
    dot = float(np.dot(a, b))
    if dot < 0.0:
        b = -b
        dot = -dot
    if dot > 0.9995:
        out = a + t * (b - a)
        return out / max(float(np.linalg.norm(out)), 1e-8)
    theta0 = float(np.arccos(min(1.0, max(-1.0, dot))))
    theta = theta0 * t
    sin_theta0 = float(np.sin(theta0))
    s0 = float(np.cos(theta)) - dot * float(np.sin(theta)) / sin_theta0
    s1 = float(np.sin(theta)) / sin_theta0
    out = s0 * a + s1 * b
    return out / max(float(np.linalg.norm(out)), 1e-8)


def _resolve_scene_rest_pos(obj_id: str, scene: Optional[Any]) -> Optional[List[float]]:
    if scene is None:
        return None
    objs = getattr(scene, "objects", None)
    if objs is None and isinstance(scene, dict):
        objs = scene.get("objects")
    if not objs:
        return None
    for o in objs:
        oid = getattr(o, "id", None) if not isinstance(o, dict) else o.get("id")
        if oid == obj_id:
            pos = getattr(o, "position", None) if not isinstance(o, dict) else o.get("position")
            if pos and len(pos) == 3:
                return [float(v) for v in pos]
    return None


def build_prop_tracks(
    vrm_json: Dict[str, Any],
    scene: Optional[Any] = None,
) -> Dict[str, Dict[str, Any]]:
    """Build deterministic per-frame prop tracks (`pos`, `quat`, `state`) for grasped props."""
    hips = vrm_json.get("hips_position") or []
    n_frames = len(hips)
    if n_frames == 0:
        n_frames = int((vrm_json.get("metadata") or {}).get("n_frames") or 0)
    if n_frames <= 0:
        return {}

    events: List[Dict[str, Any]] = vrm_json.get("interaction_events") or []
    tracked = vrm_json.get("tracked_joint_positions_m") or {}
    quats = vrm_json.get("vrm_humanoid_quats") or {}

    grasp_by_obj: Dict[str, List[Dict[str, Any]]] = {}
    release_by_obj: Dict[str, List[Dict[str, Any]]] = {}
    for ev in events:
        obj_id = ev.get("target_object")
        if not obj_id or obj_id in LEGACY_OBJECTS:
            continue
        ev_type = ev.get("type")
        if ev_type in ("grasp", "grab"):
            grasp_by_obj.setdefault(str(obj_id), []).append(ev)
        elif ev_type == "release":
            release_by_obj.setdefault(str(obj_id), []).append(ev)

    tracks: Dict[str, Dict[str, Any]] = {}
    identity_quat = np.array([0.0, 0.0, 0.0, 1.0], dtype=np.float64)

    for obj_id, grasps in grasp_by_obj.items():
        grasps_sorted = sorted(grasps, key=lambda e: int(e.get("start_frame") or 0))
        releases_sorted = sorted(release_by_obj.get(obj_id, []), key=lambda e: int(e.get("start_frame") or 0))

        first_target = grasps_sorted[0].get("target_position")
        scene_pos = _resolve_scene_rest_pos(obj_id, scene)
        rest_pos = np.asarray(
            scene_pos if scene_pos is not None else (first_target if first_target else [0.0, 0.0, 0.0]),
            dtype=np.float64,
        )
        rest_quat = identity_quat.copy()

        pos_seq: List[List[float]] = []
        quat_seq: List[List[float]] = []
        state_seq: List[str] = []

        current_pos = rest_pos.copy()
        current_quat = rest_quat.copy()
        cur_rest_pos = rest_pos.copy()

        for f in range(n_frames):
            # Find latest grasp with start_frame <= f
            active_grasp: Optional[Dict[str, Any]] = None
            for g in grasps_sorted:
                if int(g.get("start_frame") or 0) <= f:
                    active_grasp = g
                else:
                    break

            if active_grasp is None:
                state_seq.append("resting")
                pos_seq.append([round(float(v), 4) for v in cur_rest_pos])
                quat_seq.append([round(float(v), 6) for v in rest_quat])
                continue

            grab_f = int(active_grasp.get("start_frame") or 0)
            grasp_end_f = int(active_grasp.get("end_frame") or grab_f)
            matching_rel: Optional[Dict[str, Any]] = None
            for r in releases_sorted:
                if int(r.get("start_frame") or 0) >= grab_f:
                    matching_rel = r
                    break

            is_stow = bool(
                matching_rel is not None
                and (matching_rel.get("action") == "stow_pocket" or matching_rel.get("target_zone") == "at_waist")
            )
            rel_f = int(matching_rel.get("start_frame") or 0) if matching_rel is not None else None

            if rel_f is not None and f >= rel_f:
                if is_stow:
                    state_seq.append("stowed")
                    pos_seq.append([round(float(v), 4) for v in current_pos])
                    quat_seq.append([round(float(v), 6) for v in current_quat])
                else:
                    rel_target = matching_rel.get("target_position") if matching_rel else None
                    cur_rest_pos = np.asarray(rel_target, dtype=np.float64) if rel_target else rest_pos.copy()
                    current_pos = cur_rest_pos.copy()
                    current_quat = rest_quat.copy()
                    state_seq.append("released")
                    pos_seq.append([round(float(v), 4) for v in current_pos])
                    quat_seq.append([round(float(v), 6) for v in current_quat])
            elif rel_f is None and f > grasp_end_f:
                state_seq.append("released")
                pos_seq.append([round(float(v), 4) for v in current_pos])
                quat_seq.append([round(float(v), 6) for v in current_quat])
            else:
                hand_key = "LeftHand" if active_grasp.get("hand") == "left" else "RightHand"
                hand_pos_list = tracked.get(hand_key) or []
                hand_quat_list = quats.get(hand_key) or []
                hand_pos = (
                    np.asarray(hand_pos_list[f], dtype=np.float64)
                    if f < len(hand_pos_list)
                    else cur_rest_pos.copy()
                )
                hand_quat = (
                    np.asarray(hand_quat_list[f], dtype=np.float64)
                    if f < len(hand_quat_list)
                    else rest_quat.copy()
                )
                alpha = _smoothstep(float(grab_f), float(grab_f + 10), float(f))
                current_pos = cur_rest_pos * (1.0 - alpha) + hand_pos * alpha
                current_quat = _slerp_xyzw(rest_quat, hand_quat, alpha)
                state_seq.append("held")
                pos_seq.append([round(float(v), 4) for v in current_pos])
                quat_seq.append([round(float(v), 6) for v in current_quat])

        tracks[obj_id] = {
            "pos": pos_seq,
            "quat": quat_seq,
            "state": state_seq,
        }

    return tracks
