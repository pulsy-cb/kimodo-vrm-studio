"""Unit tests for Lot A cozy interactions: prop_tracks, palm_off_deg, two-hand carry & hinge arc."""

from __future__ import annotations

import math
import numpy as np
from scipy.spatial.transform import Rotation as R

from backend.action_planner import SceneObjectState
from backend.agent.contacts import measure_vrm_contacts
from backend.agent.generator import score_version
from backend.agent.models import ContactReport, PoseReport
from backend.agent.prop_tracks import build_prop_tracks
from backend.grasp.synthesis import synthesize_hinge_arc, synthesize_two_hand_carry
from backend.ik_adapter import SOMA77_NAME_TO_IDX, build_base_soma77_pose, soma77_fk
from backend.motion_audit import MotionAuditReport


def test_build_prop_tracks_resting_held_stowed_and_smooth_attach():
    n_frames = 40
    hand_pos = [[0.2, 0.9, -0.5] for _ in range(n_frames)]
    for f in range(15, n_frames):
        hand_pos[f] = [0.2 + 0.01 * (f - 15), 0.95, -0.4]
    hand_quat = [[0.0, 0.0, 0.0, 1.0] for _ in range(n_frames)]

    vrm_json = {
        "metadata": {"n_frames": n_frames, "fps": 30.0},
        "hips_position": [[0.0, 0.96, 0.0] for _ in range(n_frames)],
        "tracked_joint_positions_m": {"RightHand": hand_pos},
        "vrm_humanoid_quats": {"RightHand": hand_quat},
        "interaction_events": [
            {
                "type": "grab",
                "target_object": "smartphone",
                "hand": "right",
                "start_frame": 10,
                "end_frame": 25,
                "target_position": [0.35, 0.76, -1.0],
            },
            {
                "type": "grasp",
                "target_object": "mug",
                "hand": "right",
                "start_frame": 10,
                "end_frame": 25,
                "target_position": [0.0, 0.80, -0.6],
            },
            {
                "type": "release",
                "target_object": "mug",
                "hand": "right",
                "start_frame": 30,
                "end_frame": 35,
                "action": "stow_pocket",
                "target_zone": "at_waist",
            },
        ],
    }

    tracks = build_prop_tracks(vrm_json)
    assert "smartphone" not in tracks
    assert "mug" in tracks
    mug = tracks["mug"]
    assert len(mug["pos"]) == n_frames
    assert len(mug["quat"]) == n_frames
    assert len(mug["state"]) == n_frames

    # Resting before grab (frame 0..9)
    assert mug["state"][0] == "resting"
    assert mug["state"][9] == "resting"
    assert np.allclose(mug["pos"][0], [0.0, 0.80, -0.6], atol=1e-4)

    # Smooth 10-frame attach blend over [10, 20]
    assert mug["state"][10] == "held"
    assert np.allclose(mug["pos"][10], [0.0, 0.80, -0.6], atol=1e-4)
    mid_x = mug["pos"][15][0]
    assert 0.0 < mid_x < hand_pos[15][0]
    assert mug["state"][20] == "held"
    assert np.allclose(mug["pos"][20], hand_pos[20], atol=1e-4)

    # Stowed at release_frame = 30
    assert mug["state"][30] == "stowed"
    assert mug["state"][39] == "stowed"


def test_palm_off_deg_detects_misoriented_hand_and_penalizes_score():
    n_frames = 20
    # Rotate RightHand by 90 deg around X so local palm [0, -1, 0] -> [0, 0, -1], 90 deg off from [0, -1, 0]
    misoriented_q = R.from_euler("x", 90.0, degrees=True).as_quat().tolist()
    vrm_json = {
        "metadata": {"n_frames": n_frames, "fps": 30.0},
        "hips_position": [[0.0, 0.96, 0.0] for _ in range(n_frames)],
        "tracked_joint_positions_m": {
            "RightHand": [[0.0, 0.80, -0.5] for _ in range(n_frames)],
        },
        "vrm_humanoid_quats": {
            "RightHand": [misoriented_q for _ in range(n_frames)],
        },
        "interaction_events": [
            {
                "type": "grasp",
                "target_object": "mug",
                "hand": "right",
                "start_frame": 5,
                "end_frame": 15,
                "target_position": [0.0, 0.80, -0.5],
                "grasp_plan": {"approach_dir": [0.0, -1.0, 0.0]},
            }
        ],
    }

    report = measure_vrm_contacts(vrm_json)
    assert abs(report.palm_off_deg - 90.0) < 1e-2

    audit = MotionAuditReport(
        passed=True,
        issues=[],
        metrics={"foot_skate_ratio": 0.0},
    )
    pose = PoseReport()
    s_bad = score_version(audit, report, pose)
    s_good = score_version(audit, ContactReport(palm_off_deg=0.0), pose)
    expected_penalty = 0.35 * (90.0 - 25.0)
    assert abs((s_good - s_bad) - expected_penalty) < 0.05


def test_synthesize_two_hand_carry_soma77_fk_within_1cm():
    crate = SceneObjectState(
        id="crate",
        label="Crate",
        position=[0.0, 0.65, -0.45],
        dimensions_m=[0.30, 0.20, 0.25],
        geometric_family="box",
        graspable=True,
    )
    plan = synthesize_two_hand_carry(crate, avatar_xz=(0.0, 0.0))
    assert plan.grip_family == "two_hand"
    assert abs(plan.right_wrist_position[0] - plan.left_wrist_position[0] - 0.30) < 1e-3

    local_rots, root_vec, _ = build_base_soma77_pose(
        pelvis_pos=[0.0, plan.pelvis_height, 0.0],
        pelvis_yaw=math.pi,
        posture="standing",
        hand_targets={
            "left_hand": plan.left_wrist_position,
            "right_hand": plan.right_wrist_position,
        },
    )
    _, posed = soma77_fk(local_rots, root_vec)
    err_l = float(np.linalg.norm(posed[SOMA77_NAME_TO_IDX["LeftHand"]] - np.asarray(plan.left_wrist_position)))
    err_r = float(np.linalg.norm(posed[SOMA77_NAME_TO_IDX["RightHand"]] - np.asarray(plan.right_wrist_position)))
    assert err_l < 0.01, f"LeftHand IK error too high: {err_l:.4f}m"
    assert err_r < 0.01, f"RightHand IK error too high: {err_r:.4f}m"


def test_synthesize_hinge_arc_constant_radius():
    door = SceneObjectState(
        id="cabinet_door",
        label="Cabinet Door",
        position=[0.40, 0.80, -0.50],
        dimensions_m=[0.04, 0.50, 0.40],
        geometric_family="hinged",
        graspable=False,
    )
    pivot = [0.0, 1.05, -0.50]
    axis = [0.0, 1.0, 0.0]
    arc = synthesize_hinge_arc(door, hinge_pivot=pivot, hinge_axis=axis, open_angle_deg=90.0, steps=6)
    assert len(arc.waypoints) == 6
    radii = [float(np.linalg.norm(np.asarray(wp) - np.asarray(pivot))) for wp in arc.waypoints]
    for r in radii:
        assert abs(r - radii[0]) < 1e-3, f"Radius drifted along hinge arc: {radii}"
