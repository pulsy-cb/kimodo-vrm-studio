"""Unit tests for T9: geometry-driven contact grasp synthesis and SOMA77 IK compilation."""

from __future__ import annotations

import math
import numpy as np

from backend.action_planner import SceneObjectState
from backend.grasp.synthesis import synthesize_grasp
from backend.ik_adapter import SOMA77_NAME_TO_IDX, build_base_soma77_pose, soma77_fk


def test_synthesize_grasp_banknote_floor_and_mug_desk():
    banknote = SceneObjectState(
        id="banknote",
        label="Billet",
        position=[-1.15, 0.015, -1.15],
        dimensions_m=[0.15, 0.002, 0.07],
        geometric_family="thin_sheet",
        graspable=True,
    )
    gp = synthesize_grasp(banknote, avatar_xz=(-1.15, -0.82), hand="right")
    assert gp.finger_profile == "pinch"
    assert gp.pelvis_height == 0.50
    assert len(gp.contact_points) == 2

    # Verify SOMA77 IK reaches synthesized wrist_position within 1 cm
    local_rots, root_vec, _ = build_base_soma77_pose(
        pelvis_pos=[-1.15, gp.pelvis_height, -0.82],
        pelvis_yaw=math.pi,
        posture="standing",
        hand_targets={"right_hand": gp.wrist_position},
    )
    _, posed = soma77_fk(local_rots, root_vec)
    err = float(np.linalg.norm(posed[SOMA77_NAME_TO_IDX["RightHand"]] - np.asarray(gp.wrist_position)))
    assert err < 0.01, f"Wrist IK error too high: {err:.4f}m"

    mug = SceneObjectState(
        id="mug",
        label="Mug",
        position=[-0.38, 0.80, -1.0],
        dimensions_m=[0.085, 0.10, 0.085],
        geometric_family="handle_vessel",
        graspable=True,
    )
    gp_mug = synthesize_grasp(mug, avatar_xz=(-0.38, -0.52), hand="right")
    assert gp_mug.finger_profile == "handle_hook"
    assert gp_mug.pelvis_height == 0.96
