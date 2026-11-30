"""Unit tests for T4: swing-twist wrist decomposition, pose inspection, and contact measurements."""

from __future__ import annotations

import math
import numpy as np

from backend.agent.contacts import measure_vrm_contacts
from backend.agent.pose_inspect import inspect_vrm_pose, swing_twist


def test_swing_twist_pure_twist_and_pure_swing():
    axis = np.array([-1.0, 0.0, 0.0])
    # 110 deg pure twist around forearm axis (-1, 0, 0)
    h = math.radians(110.0) * 0.5
    q_twist = np.array([-math.sin(h), 0.0, 0.0, math.cos(h)])
    tw, sw = swing_twist(q_twist, axis)
    assert abs(tw - 110.0) < 1.0
    assert sw < 1.0

    # 60 deg pure swing around Z (0, 0, 1)
    h2 = math.radians(60.0) * 0.5
    q_swing = np.array([0.0, 0.0, math.sin(h2), math.cos(h2)])
    tw2, sw2 = swing_twist(q_swing, axis)
    assert tw2 < 1.0
    assert abs(sw2 - 60.0) < 1.0


def test_pose_inspect_and_contacts_detect_violations():
    h = math.radians(95.0) * 0.5
    q_bad = [-math.sin(h), 0.0, 0.0, math.cos(h)]
    vrm_json = {
        "metadata": {"fps": 30},
        "hips_position": [[0.0, 0.96, -1.2]] * 10,  # inside desk [0, 0, -1.2]
        "vrm_humanoid_quats": {"rightHand": [q_bad] * 10},
        "tracked_joint_positions_m": {"RightHand": [[0.0, 0.8, -1.2]] * 10},
        "interaction_events": [{"type": "grasp", "target_object": "mug", "hand": "right", "start_frame": 5, "end_frame": 9, "target_position": [-0.38, 0.80, -1.0]}],
    }
    pose = inspect_vrm_pose(vrm_json, frames=[5], body_parts=["right_wrist"])
    assert pose.max_wrist_twist_deg > 90.0
    assert any(v.metric == "wrist_twist" for v in pose.violations)

    contacts = measure_vrm_contacts(vrm_json)
    assert contacts.max_furniture_penetration_cm > 10.0
    assert contacts.hand_to_target_at_contact_cm > 20.0
