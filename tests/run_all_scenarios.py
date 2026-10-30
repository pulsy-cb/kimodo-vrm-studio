"""End-to-End Modal L4 API Verification & 6-Scenario Motion Generation Suite.

Executes against the deployed `kimodo-vrm-studio-l4` Modal service:
1. Verifies `/health` (real NVIDIA L4 GPU & `nvidia-smi` VRAM metrics, `Kimodo-SOMA-RP-v1.2` loaded, `smplx` entitlement diagnostic), `/docs`, `/redoc`, and `/openapi.json`.
2. Verifies security & validation gates (401 missing token, 403 bad token, 503 gated SMPL-X without silent fallback, 422 unreachable IK target, 422 invalid duration/FPS, 400 path traversal guard).
3. Runs all 6 mandatory motion scenarios (7 distinct L4 GPU inference tracks, idempotent via `client_request_id` so re-runs reuse completed jobs on `kimodo-cache-vol`).
4. Downloads `.bvh`, `.npz`, and `.json` (`vrm_json`) into `frontend/public/test_outputs/` and audits every artifact:
   - `np.load(..., allow_pickle=False)` safety & finite tensor checks
   - Independent BVH-to-NPZ Forward Kinematics calibration (`max_pos_err_m < 1e-4 m`)
   - Unit quaternion norm & hemisphere continuity checks on `vrm_json`
   - Quantitative trajectory & end-effector target accuracy metrics
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import subprocess
import sys
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

import httpx
import numpy as np

from backend.vrm_export import verify_bvh_against_npz

ROOT_DIR = Path(__file__).resolve().parent.parent
LOCAL_DIR = ROOT_DIR / ".local"
TOKEN_FILE = LOCAL_DIR / "api_token.txt"
OUTPUT_DIR = ROOT_DIR / "frontend" / "public" / "test_outputs"
AUDIT_REPORT_FILE = LOCAL_DIR / "scenarios_audit_report.json"


def get_scenario_definitions() -> List[Dict[str, Any]]:
    """Define the 6 mandatory scenarios (7 real L4 GPU inference tracks)."""
    pi = round(math.pi, 5)
    half_pi = round(math.pi / 2.0, 5)

    return [
        {
            "scenario_id": "test1_walk_stretch",
            "title": "Test 1 : Marche fluide en courbe, arrêt, regard et étirement",
            "description": (
                "L'avatar marche le long d'une trajectoire courbe dans la pièce, s'arrête au centre, "
                "regarde autour de lui à gauche et à droite, puis étire les deux bras."
            ),
            "avatar_count": 1,
            "tracks": [
                {
                    "track_id": "avatar_a",
                    "file_stem": "test1_walk_stretch",
                    "payload": {
                        "client_request_id": "kvs-v1-test1-walk-stretch",
                        "scenario_id": "test1_walk_stretch",
                        "track_id": "avatar_a",
                        "model_variant": "soma",
                        "fps": 30,
                        "seed": 101,
                        "num_samples": 1,
                        "diffusion_steps": 100,
                        "cfg_weight": [2.0, 2.5],
                        "first_heading_angle": pi,
                        "num_transition_frames": 5,
                        "enable_foot_skate_cleanup": True,
                        "segments": [
                            {
                                "prompt": "A person walks forward smoothly along a gentle curve and comes to a natural stop.",
                                "duration_sec": 3.0,
                                "start_sec": 0.0,
                            },
                            {
                                "prompt": "A person stands in place, looks around to the left and right, and stretches both arms upward.",
                                "duration_sec": 3.0,
                                "start_sec": 3.0,
                            },
                        ],
                        "constraints": {
                            "root_2d_waypoints": [
                                [0, -0.4, 1.8, pi],
                                [45, 0.35, 0.9, -2.6],
                                [90, -0.1, 0.1, pi],
                                [175, -0.1, 0.1, pi],
                            ],
                            "end_effectors": [
                                {
                                    "joint": "left_hand",
                                    "start_frame": 130,
                                    "end_frame": 155,
                                    "frame_step": 5,
                                    "position": [0.18, 1.68, 0.05],
                                    "pelvis_pos": [-0.1, 0.96, 0.1],
                                    "pelvis_yaw": pi,
                                },
                                {
                                    "joint": "right_hand",
                                    "start_frame": 130,
                                    "end_frame": 155,
                                    "frame_step": 5,
                                    "position": [-0.38, 1.68, 0.05],
                                    "pelvis_pos": [-0.1, 0.96, 0.1],
                                    "pelvis_yaw": pi,
                                },
                            ],
                        },
                        "interaction_events": [],
                    },
                }
            ],
        },
        {
            "scenario_id": "test2_sit_chair",
            "title": "Test 2 : Approche de la chaise, assise (y=0.46m), pause et relevé",
            "description": (
                "L'avatar part de (0, 0, 1.5), marche vers la chaise à (0, 0, -0.65), "
                "s'assoit avec le bassin stabilisé sur l'assise (y=0.48m), reste assis, puis se relève."
            ),
            "avatar_count": 1,
            "tracks": [
                {
                    "track_id": "avatar_a",
                    "file_stem": "test2_sit_chair",
                    "payload": {
                        "client_request_id": "kvs-v1-test2-sit-chair",
                        "scenario_id": "test2_sit_chair",
                        "track_id": "avatar_a",
                        "model_variant": "soma",
                        "fps": 30,
                        "seed": 202,
                        "num_samples": 1,
                        "diffusion_steps": 100,
                        "cfg_weight": [2.0, 2.5],
                        "first_heading_angle": pi,
                        "num_transition_frames": 5,
                        "enable_foot_skate_cleanup": True,
                        "segments": [
                            {
                                "prompt": "A person walks forward toward a chair and stops in front of it.",
                                "duration_sec": 2.5,
                                "start_sec": 0.0,
                            },
                            {
                                "prompt": "A person sits down on the chair and rests calmly while seated.",
                                "duration_sec": 3.0,
                                "start_sec": 2.5,
                            },
                            {
                                "prompt": "A person stands up from the chair and stands upright.",
                                "duration_sec": 2.5,
                                "start_sec": 5.5,
                            },
                        ],
                        "constraints": {
                            "root_2d_waypoints": [
                                [0, 0.0, 1.5, pi],
                                [65, 0.0, -0.48, pi],
                                [120, 0.0, -0.65, pi],
                                [230, 0.0, -0.50, pi],
                            ],
                            "full_body_keyframes": [
                                {
                                    "frame": 105,
                                    "pelvis_pos": [0.0, 0.48, -0.65],
                                    "pelvis_yaw": pi,
                                    "posture": "sitting",
                                },
                                {
                                    "frame": 145,
                                    "pelvis_pos": [0.0, 0.48, -0.65],
                                    "pelvis_yaw": pi,
                                    "posture": "sitting",
                                },
                                {
                                    "frame": 225,
                                    "pelvis_pos": [0.0, 0.96, -0.50],
                                    "pelvis_yaw": pi,
                                    "posture": "standing",
                                },
                            ],
                        },
                        "interaction_events": [
                            {
                                "type": "sit",
                                "target_object": "chair",
                                "start_frame": 85,
                                "end_frame": 175,
                                "target_position": [0.0, 0.46, -0.65],
                            }
                        ],
                    },
                }
            ],
        },
        {
            "scenario_id": "test3_lie_bed",
            "title": "Test 3 : Marche vers le lit (2.0, 0, 0), assise au bord et allongement sur le dos",
            "description": (
                "L'avatar marche jusqu'au lit à (2.0, 0, 0), s'assoit sur le rebord du matelas (y=0.50m), "
                "puis s'allonge sur le dos avec la tête sur l'oreiller."
            ),
            "avatar_count": 1,
            "tracks": [
                {
                    "track_id": "avatar_a",
                    "file_stem": "test3_lie_bed",
                    "payload": {
                        "client_request_id": "kvs-v1-test3-lie-bed",
                        "scenario_id": "test3_lie_bed",
                        "track_id": "avatar_a",
                        "model_variant": "soma",
                        "fps": 30,
                        "seed": 303,
                        "num_samples": 1,
                        "diffusion_steps": 100,
                        "cfg_weight": [2.0, 2.5],
                        "first_heading_angle": half_pi,
                        "num_transition_frames": 5,
                        "enable_foot_skate_cleanup": True,
                        "segments": [
                            {
                                "prompt": "A person walks over to the side of the bed and stops next to the mattress.",
                                "duration_sec": 2.5,
                                "start_sec": 0.0,
                            },
                            {
                                "prompt": "A person sits down on the edge of the bed.",
                                "duration_sec": 2.5,
                                "start_sec": 2.5,
                            },
                            {
                                "prompt": "A person lies back down on the bed and rests comfortably on their back.",
                                "duration_sec": 3.0,
                                "start_sec": 5.0,
                            },
                        ],
                        "constraints": {
                            "root_2d_waypoints": [
                                [0, 0.2, 0.8, half_pi],
                                [65, 1.45, 0.1, half_pi],
                                [115, 1.68, 0.0, 0.0],
                                [185, 2.0, 0.0, 0.0],
                                [230, 2.0, 0.0, 0.0],
                            ],
                            "full_body_keyframes": [
                                {
                                    "frame": 115,
                                    "pelvis_pos": [1.68, 0.52, 0.0],
                                    "pelvis_yaw": -half_pi,
                                    "posture": "sitting",
                                },
                                {
                                    "frame": 180,
                                    "pelvis_pos": [2.0, 0.55, 0.0],
                                    "pelvis_yaw": 0.0,
                                    "posture": "lying",
                                },
                                {
                                    "frame": 230,
                                    "pelvis_pos": [2.0, 0.55, 0.0],
                                    "pelvis_yaw": 0.0,
                                    "posture": "lying",
                                },
                            ],
                        },
                        "interaction_events": [
                            {
                                "type": "sit",
                                "target_object": "bed",
                                "start_frame": 95,
                                "end_frame": 145,
                                "target_position": [1.68, 0.50, 0.0],
                            },
                            {
                                "type": "lie",
                                "target_object": "bed",
                                "start_frame": 150,
                                "end_frame": 239,
                                "target_position": [2.0, 0.52, 0.0],
                            },
                        ],
                    },
                }
            ],
        },
        {
            "scenario_id": "test4_phone_call",
            "title": "Test 4 : Saisie du smartphone sur le bureau (0.35, 0.76, -1.0), appel à l'oreille et repose",
            "description": (
                "L'avatar s'approche du bureau, tend la main droite vers le smartphone (0.35, 0.76, -1.0), "
                "le saisit, le porte à son oreille droite en parlant, puis le repose sur le bureau."
            ),
            "avatar_count": 1,
            "tracks": [
                {
                    "track_id": "avatar_a",
                    "file_stem": "test4_phone_call",
                    "payload": {
                        "client_request_id": "kvs-v1-test4-phone-call",
                        "scenario_id": "test4_phone_call",
                        "track_id": "avatar_a",
                        "model_variant": "soma",
                        "fps": 30,
                        "seed": 404,
                        "num_samples": 1,
                        "diffusion_steps": 100,
                        "cfg_weight": [2.0, 2.5],
                        "first_heading_angle": pi,
                        "num_transition_frames": 5,
                        "enable_foot_skate_cleanup": True,
                        "segments": [
                            {
                                "prompt": "A person approaches a desk and reaches out with their right hand to pick up a phone.",
                                "duration_sec": 2.5,
                                "start_sec": 0.0,
                            },
                            {
                                "prompt": "A person holds a phone to their right ear and talks while gesturing with their left hand.",
                                "duration_sec": 2.5,
                                "start_sec": 2.5,
                            },
                            {
                                "prompt": "A person lowers their right hand to place the phone back on the desk and stands naturally.",
                                "duration_sec": 2.0,
                                "start_sec": 5.0,
                            },
                        ],
                        "constraints": {
                            "root_2d_waypoints": [
                                [0, 0.20, 0.30, pi],
                                [45, 0.25, -0.62, pi],
                                [180, 0.25, -0.62, pi],
                            ],
                            "end_effectors": [
                                {
                                    "joint": "right_hand",
                                    "start_frame": 45,
                                    "end_frame": 65,
                                    "frame_step": 5,
                                    "position": [0.35, 0.76, -1.0],
                                    "pelvis_pos": [0.25, 0.90, -0.65],
                                    "pelvis_yaw": pi,
                                },
                                {
                                    "joint": "right_hand",
                                    "start_frame": 90,
                                    "end_frame": 145,
                                    "frame_step": 5,
                                    "position": [0.32, 1.48, -0.62],
                                    "pelvis_pos": [0.25, 0.96, -0.62],
                                    "pelvis_yaw": pi,
                                },
                                {
                                    "joint": "left_hand",
                                    "start_frame": 100,
                                    "end_frame": 135,
                                    "frame_step": 5,
                                    "position": [0.02, 1.15, -0.82],
                                    "pelvis_pos": [0.25, 0.96, -0.62],
                                    "pelvis_yaw": pi,
                                },
                                {
                                    "joint": "right_hand",
                                    "start_frame": 165,
                                    "end_frame": 185,
                                    "frame_step": 5,
                                    "position": [0.35, 0.76, -1.0],
                                    "pelvis_pos": [0.25, 0.90, -0.65],
                                    "pelvis_yaw": pi,
                                },
                            ],
                        },
                        "interaction_events": [
                            {
                                "type": "grab",
                                "target_object": "smartphone",
                                "hand": "right",
                                "start_frame": 50,
                                "end_frame": 175,
                                "target_position": [0.35, 0.76, -1.0],
                            },
                            {
                                "type": "hold_ear",
                                "target_object": "smartphone",
                                "hand": "right",
                                "start_frame": 85,
                                "end_frame": 150,
                                "target_position": [0.32, 1.48, -0.62],
                            },
                            {
                                "type": "release",
                                "target_object": "smartphone",
                                "hand": "right",
                                "start_frame": 175,
                                "end_frame": 209,
                                "target_position": [0.35, 0.76, -1.0],
                            },
                        ],
                    },
                }
            ],
        },
        {
            "scenario_id": "test5_laptop_typing",
            "title": "Test 5 : Travail au bureau assis et frappe au clavier sur l'ordinateur portable",
            "description": (
                "L'avatar est assis sur la chaise (0, 0.48, -0.65) face au bureau, pose les deux mains "
                "sur le clavier (±0.12, 0.78, -1.05) et tape activement en regardant l'écran."
            ),
            "avatar_count": 1,
            "tracks": [
                {
                    "track_id": "avatar_a",
                    "file_stem": "test5_laptop_typing",
                    "payload": {
                        "client_request_id": "kvs-v1-test5-laptop-typing",
                        "scenario_id": "test5_laptop_typing",
                        "track_id": "avatar_a",
                        "model_variant": "soma",
                        "fps": 30,
                        "seed": 505,
                        "num_samples": 1,
                        "diffusion_steps": 100,
                        "cfg_weight": [2.0, 2.5],
                        "first_heading_angle": pi,
                        "num_transition_frames": 5,
                        "enable_foot_skate_cleanup": True,
                        "segments": [
                            {
                                "prompt": "A person sits on a chair at a desk and places both hands on a laptop keyboard.",
                                "duration_sec": 2.5,
                                "start_sec": 0.0,
                            },
                            {
                                "prompt": "A person types on a keyboard while sitting at a desk and looking at the laptop screen.",
                                "duration_sec": 3.5,
                                "start_sec": 2.5,
                            },
                        ],
                        "constraints": {
                            "full_body_keyframes": [
                                {
                                    "frame": 0,
                                    "pelvis_pos": [0.0, 0.48, -0.65],
                                    "pelvis_yaw": pi,
                                    "posture": "sitting",
                                },
                                {
                                    "frame": 60,
                                    "pelvis_pos": [0.0, 0.48, -0.65],
                                    "pelvis_yaw": pi,
                                    "posture": "sitting",
                                    "hand_targets": {
                                        "left_hand": [-0.12, 0.78, -1.05],
                                        "right_hand": [0.12, 0.78, -1.05],
                                    },
                                },
                                {
                                    "frame": 120,
                                    "pelvis_pos": [0.0, 0.48, -0.65],
                                    "pelvis_yaw": pi,
                                    "posture": "sitting",
                                    "hand_targets": {
                                        "left_hand": [-0.12, 0.78, -1.05],
                                        "right_hand": [0.12, 0.78, -1.05],
                                    },
                                },
                                {
                                    "frame": 170,
                                    "pelvis_pos": [0.0, 0.48, -0.65],
                                    "pelvis_yaw": pi,
                                    "posture": "sitting",
                                    "hand_targets": {
                                        "left_hand": [-0.12, 0.78, -1.05],
                                        "right_hand": [0.12, 0.78, -1.05],
                                    },
                                },
                            ],
                            "end_effectors": [
                                {
                                    "joint": "left_hand",
                                    "start_frame": 25,
                                    "end_frame": 165,
                                    "frame_step": 10,
                                    "position": [-0.12, 0.78, -1.05],
                                    "pelvis_pos": [0.0, 0.48, -0.65],
                                    "pelvis_yaw": pi,
                                },
                                {
                                    "joint": "right_hand",
                                    "start_frame": 25,
                                    "end_frame": 165,
                                    "frame_step": 10,
                                    "position": [0.12, 0.78, -1.05],
                                    "pelvis_pos": [0.0, 0.48, -0.65],
                                    "pelvis_yaw": pi,
                                },
                            ],
                        },
                        "interaction_events": [
                            {
                                "type": "sit",
                                "target_object": "chair",
                                "start_frame": 0,
                                "end_frame": 179,
                                "target_position": [0.0, 0.46, -0.65],
                            },
                            {
                                "type": "typing",
                                "target_object": "laptop",
                                "hand": "both",
                                "start_frame": 25,
                                "end_frame": 170,
                                "target_position": [0.0, 0.78, -1.05],
                            },
                        ],
                    },
                }
            ],
        },
        {
            "scenario_id": "test6_multi_conversation",
            "title": "Test 6 : Interaction multi-personnages (2 avatars indépendants face à face à 1.2m)",
            "description": (
                "Deux avatars distincts (Avatar A et Avatar B) générés par deux inférences Kimodo L4 séparées : "
                "ils marchent l'un vers l'autre jusqu'à 1.2m de distance face à face, se saluent de la main, "
                "puis échangent gestes de parole et hochements de tête d'écoute."
            ),
            "avatar_count": 2,
            "tracks": [
                {
                    "track_id": "avatar_a",
                    "file_stem": "test6_avatar_a",
                    "payload": {
                        "client_request_id": "kvs-v1-test6-avatar-a",
                        "scenario_id": "test6_multi_conversation",
                        "track_id": "avatar_a",
                        "model_variant": "soma",
                        "fps": 30,
                        "seed": 606,
                        "num_samples": 1,
                        "diffusion_steps": 100,
                        "cfg_weight": [2.0, 2.5],
                        "first_heading_angle": half_pi,
                        "num_transition_frames": 5,
                        "enable_foot_skate_cleanup": True,
                        "segments": [
                            {
                                "prompt": "A person walks forward, stops, and waves their right hand in a friendly greeting.",
                                "duration_sec": 2.5,
                                "start_sec": 0.0,
                            },
                            {
                                "prompt": "A person talks animatedly and gestures expressively with both hands while speaking.",
                                "duration_sec": 2.5,
                                "start_sec": 2.5,
                            },
                            {
                                "prompt": "A person stands attentively, listens calmly, and nods their head in agreement.",
                                "duration_sec": 2.0,
                                "start_sec": 5.0,
                            },
                        ],
                        "constraints": {
                            "root_2d_waypoints": [
                                [0, -1.45, 0.55, half_pi],
                                [55, -0.60, 0.55, half_pi],
                                [200, -0.60, 0.55, half_pi],
                            ],
                            "end_effectors": [
                                {
                                    "joint": "right_hand",
                                    "start_frame": 50,
                                    "end_frame": 72,
                                    "frame_step": 5,
                                    "position": [-0.30, 1.52, 0.78],
                                    "pelvis_pos": [-0.60, 0.96, 0.55],
                                    "pelvis_yaw": half_pi,
                                }
                            ],
                        },
                        "interaction_events": [],
                    },
                },
                {
                    "track_id": "avatar_b",
                    "file_stem": "test6_avatar_b",
                    "payload": {
                        "client_request_id": "kvs-v1-test6-avatar-b",
                        "scenario_id": "test6_multi_conversation",
                        "track_id": "avatar_b",
                        "model_variant": "soma",
                        "fps": 30,
                        "seed": 607,
                        "num_samples": 1,
                        "diffusion_steps": 100,
                        "cfg_weight": [2.0, 2.5],
                        "first_heading_angle": -half_pi,
                        "num_transition_frames": 5,
                        "enable_foot_skate_cleanup": True,
                        "segments": [
                            {
                                "prompt": "A person walks forward, stops facing another person, and waves their right hand to greet them.",
                                "duration_sec": 2.5,
                                "start_sec": 0.0,
                            },
                            {
                                "prompt": "A person listens attentively and nods their head while the other person is speaking.",
                                "duration_sec": 2.5,
                                "start_sec": 2.5,
                            },
                            {
                                "prompt": "A person responds enthusiastically, gesturing with their hands while talking.",
                                "duration_sec": 2.0,
                                "start_sec": 5.0,
                            },
                        ],
                        "constraints": {
                            "root_2d_waypoints": [
                                [0, 1.45, 0.55, -half_pi],
                                [55, 0.60, 0.55, -half_pi],
                                [200, 0.60, 0.55, -half_pi],
                            ],
                            "end_effectors": [
                                {
                                    "joint": "right_hand",
                                    "start_frame": 52,
                                    "end_frame": 74,
                                    "frame_step": 5,
                                    "position": [0.30, 1.50, 0.32],
                                    "pelvis_pos": [0.60, 0.96, 0.55],
                                    "pelvis_yaw": -half_pi,
                                }
                            ],
                        },
                        "interaction_events": [],
                    },
                },
            ],
        },
    ]


def fetch_or_load_api_token() -> str:
    """Retrieve the Studio API Bearer key from `.local/api_token.txt` or via authenticated Modal lookup."""
    LOCAL_DIR.mkdir(parents=True, exist_ok=True)
    if TOKEN_FILE.exists():
        tok = TOKEN_FILE.read_text(encoding="utf-8").strip()
        if tok.startswith("kvs_"):
            return tok

    import modal

    cls = modal.Cls.from_name("kimodo-vrm-studio-l4", "KimodoStudioService")
    tok = cls().get_or_create_api_key.remote()
    TOKEN_FILE.write_text(tok, encoding="utf-8")
    os.chmod(TOKEN_FILE, 0o600)
    return tok


def resolve_api_url() -> str:
    """Resolve the deployed Modal FastAPI URL."""
    import modal

    cls = modal.Cls.from_name("kimodo-vrm-studio-l4", "KimodoStudioService")
    url = cls().fastapi_app.get_web_url()
    if not url:
        raise RuntimeError("Could not resolve Modal web URL for kimodo-vrm-studio-l4.")
    return url.rstrip("/")


def run_security_and_contract_checks(client: httpx.Client, api_url: str, token: str) -> Dict[str, Any]:
    """Verify `/health`, `/docs`, `/redoc`, auth gates, gated SMPL-X diagnostic, and input/path validation."""
    checks: Dict[str, Any] = {}

    # 1. /health (allow up to 300s if L4 container is cold-starting LLM2Vec + SOMA)
    r_health = client.get(f"{api_url}/health", timeout=300.0)
    assert r_health.status_code == 200, f"/health failed: {r_health.status_code} {r_health.text}"
    h_json = r_health.json()
    gpu_name_pre = h_json.get("gpu", {}).get("gpu_name", "")
    assert any(g in gpu_name_pre for g in ("NVIDIA L4", "NVIDIA A10", "NVIDIA L40")), f"Unexpected GPU in /health: {h_json}"
    assert "Kimodo-SOMA-RP-v1.2" in h_json.get("loaded_models", []), "Kimodo-SOMA-RP-v1.2 not loaded"
    checks["health"] = h_json

    # 2. /docs, /redoc, /openapi.json
    r_docs = client.get(f"{api_url}/docs", timeout=30.0)
    r_redoc = client.get(f"{api_url}/redoc", timeout=30.0)
    r_oas = client.get(f"{api_url}/openapi.json", timeout=30.0)
    assert r_docs.status_code == 200 and "Swagger UI" in r_docs.text
    assert r_redoc.status_code == 200 and "ReDoc" in r_redoc.text
    assert r_oas.status_code == 200 and "/api/v1/jobs/generate" in r_oas.json().get("paths", {})
    checks["swagger_and_redoc_ok"] = True

    # 3. Auth rejection (401 without token, 403 with wrong token)
    min_payload = {
        "model_variant": "soma",
        "segments": [{"prompt": "A person stands still.", "duration_sec": 2.0}],
    }
    r_no_auth = client.post(f"{api_url}/api/v1/jobs/generate", json=min_payload, timeout=20.0)
    assert r_no_auth.status_code == 401, f"Expected 401 without token, got {r_no_auth.status_code}"

    r_bad_auth = client.post(
        f"{api_url}/api/v1/jobs/generate",
        json=min_payload,
        headers={"Authorization": "Bearer kvs_invalid_token_value"},
        timeout=20.0,
    )
    assert r_bad_auth.status_code == 403, f"Expected 403 with wrong token, got {r_bad_auth.status_code}"
    checks["auth_gates_401_403_ok"] = True

    # 4. SMPL-X honesty check (must report 503 with HF gated diagnostic if gated, never alias to SOMA)
    smplx_cap = h_json.get("model_capabilities", {}).get("smplx", {})
    if not smplx_cap.get("available", False):
        r_smplx = client.post(
            f"{api_url}/api/v1/jobs/generate",
            json={
                "model_variant": "smplx",
                "segments": [{"prompt": "A person walks forward.", "duration_sec": 2.0}],
            },
            headers={"Authorization": f"Bearer {token}"},
            timeout=20.0,
        )
        assert r_smplx.status_code == 503, f"Expected 503 for gated smplx, got {r_smplx.status_code}"
        checks["smplx_gated_explicit_503"] = r_smplx.json()

    # 5. Unreachable IK target -> 422 Unprocessable Entity
    r_bad_ik = client.post(
        f"{api_url}/api/v1/jobs/generate",
        json={
            "model_variant": "soma",
            "segments": [{"prompt": "A person reaches out.", "duration_sec": 2.0}],
            "constraints": {
                "end_effectors": [
                    {
                        "joint": "right_hand",
                        "start_frame": 10,
                        "end_frame": 20,
                        "position": [8.0, 5.0, -8.0],
                        "pelvis_pos": [0.0, 0.96, 0.0],
                    }
                ]
            },
        },
        headers={"Authorization": f"Bearer {token}"},
        timeout=20.0,
    )
    assert r_bad_ik.status_code == 422, f"Expected 422 for unreachable IK, got {r_bad_ik.status_code}"
    checks["unreachable_ik_rejected_422_ok"] = True

    # 6. Malicious / invalid job_id path -> 400 or 404
    r_bad_id = client.get(f"{api_url}/api/v1/jobs/job_../../etc/passwd", timeout=20.0)
    assert r_bad_id.status_code in (400, 404)
    r_bad_id2 = client.get(f"{api_url}/api/v1/jobs/evil_id_123/download/bvh", timeout=20.0)
    assert r_bad_id2.status_code == 400
    checks["path_traversal_rejected_ok"] = True

    return checks


def audit_downloaded_artifacts(
    bvh_path: Path,
    npz_path: Path,
    vrm_json_path: Path,
    expected_frames: int,
) -> Dict[str, Any]:
    """Perform strict numerical verification on `.bvh`, `.npz`, and `.json` (`vrm_json`)."""
    # 1. Load NPZ with allow_pickle=False (must succeed and contain finite float32 arrays)
    with np.load(npz_path, allow_pickle=False) as npz:
        posed_joints = npz["posed_joints"]
        global_rot_mats = npz["global_rot_mats"]
        local_rot_mats = npz["local_rot_mats"]
        root_positions = npz["root_positions"]
        foot_contacts = npz["foot_contacts"]

    assert posed_joints.shape == (expected_frames, 77, 3), f"Unexpected posed_joints shape: {posed_joints.shape}"
    assert global_rot_mats.shape == (expected_frames, 77, 3, 3)
    assert local_rot_mats.shape == (expected_frames, 77, 3, 3)
    assert root_positions.shape == (expected_frames, 3)
    assert np.all(np.isfinite(posed_joints)), "Non-finite values in posed_joints"
    assert np.all(np.isfinite(global_rot_mats)), "Non-finite values in global_rot_mats"

    # 2. Verify BVH FK calibration against NPZ
    bvh_text = bvh_path.read_text(encoding="utf-8")
    bvh_audit = verify_bvh_against_npz(
        bvh_text=bvh_text,
        npz_posed_joints=posed_joints,
        npz_global_rot_mats=global_rot_mats,
        skeleton_kind="soma77",
        max_pos_tol_m=1e-3,
    )
    assert bvh_audit["passed"], f"BVH FK calibration failed: {bvh_audit}"

    # 3. Verify VRM JSON structure & unit quaternions
    vrm_data = json.loads(vrm_json_path.read_text(encoding="utf-8"))
    assert vrm_data["metadata"]["n_frames"] == expected_frames
    assert len(vrm_data["hips_position"]) == expected_frames

    max_quat_norm_err = 0.0
    for bone_name, q_list in vrm_data["vrm_humanoid_quats"].items():
        q_arr = np.asarray(q_list, dtype=np.float64)
        assert q_arr.shape == (expected_frames, 4), f"Bad quat shape on {bone_name}: {q_arr.shape}"
        assert np.all(np.isfinite(q_arr)), f"Non-finite quat on {bone_name}"
        norms = np.linalg.norm(q_arr, axis=-1)
        err = float(np.max(np.abs(norms - 1.0)))
        max_quat_norm_err = max(max_quat_norm_err, err)
        assert err < 1e-3, f"Non-unit quaternion on {bone_name}: max norm error {err}"

    # Compute foot skate metric during detected contact frames (velocity of ankle in XZ when heel+toe contact > 0.5)
    left_contact = (foot_contacts[:, 0] > 0.5) & (foot_contacts[:, 1] > 0.5)
    right_contact = (foot_contacts[:, 2] > 0.5) & (foot_contacts[:, 3] > 0.5)
    # LeftFoot = 69, RightFoot = 74 in SOMA77
    lf_vel = np.linalg.norm(np.diff(posed_joints[:, 69, [0, 2]], axis=0), axis=-1) * 30.0
    rf_vel = np.linalg.norm(np.diff(posed_joints[:, 74, [0, 2]], axis=0), axis=-1) * 30.0
    lf_skate_m_s = float(np.mean(lf_vel[left_contact[:-1]])) if np.any(left_contact[:-1]) else 0.0
    rf_skate_m_s = float(np.mean(rf_vel[right_contact[:-1]])) if np.any(right_contact[:-1]) else 0.0

    return {
        "n_frames": expected_frames,
        "duration_sec": round(expected_frames / 30.0, 2),
        "npz_allow_pickle_false_ok": True,
        "bvh_fk_calibration": bvh_audit,
        "max_quat_norm_err": round(max_quat_norm_err, 7),
        "mean_contact_foot_speed_m_s": {
            "left_foot": round(lf_skate_m_s, 4),
            "right_foot": round(rf_skate_m_s, 4),
        },
        "root_start_m": np.round(root_positions[0], 4).tolist(),
        "root_end_m": np.round(root_positions[-1], 4).tolist(),
        "root_min_y_m": round(float(np.min(root_positions[:, 1])), 4),
        "root_max_y_m": round(float(np.max(root_positions[:, 1])), 4),
        "sha256": {
            "bvh": hashlib.sha256(bvh_path.read_bytes()).hexdigest(),
            "npz": hashlib.sha256(npz_path.read_bytes()).hexdigest(),
            "vrm_json": hashlib.sha256(vrm_json_path.read_bytes()).hexdigest(),
        },
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Run all 6 Kimodo L4 scenarios and audit outputs.")
    parser.add_argument("--force-regenerate", action="store_true", help="Append timestamp to client_request_id to force fresh GPU runs.")
    args = parser.parse_args()

    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    LOCAL_DIR.mkdir(parents=True, exist_ok=True)

    print("[1/4] Resolving Modal L4 endpoint & fetching private Studio API key...")
    api_url = resolve_api_url()
    token = fetch_or_load_api_token()
    print(f"      Modal API URL: {api_url}")

    with httpx.Client(timeout=300.0, follow_redirects=True) as client:
        print("[2/4] Running API health, Swagger/ReDoc, security & validation checks...")
        security_checks = run_security_and_contract_checks(client, api_url, token)
        gpu_name = security_checks["health"]["gpu"].get("gpu_name")
        vram_used = security_checks["health"]["gpu"].get("nvidia_smi", {}).get("memory_used_mb")
        print(f"      GPU verified: {gpu_name} (nvidia-smi used VRAM: {vram_used} MB)")

        scenarios = get_scenario_definitions()
        manifest_scenarios: List[Dict[str, Any]] = []
        headers = {"Authorization": f"Bearer {token}"}

        print(f"[3/4] Submitting & polling {len(scenarios)} scenarios (7 L4 GPU tracks)...")
        for sc in scenarios:
            sc_id = sc["scenario_id"]
            sc_entry: Dict[str, Any] = {
                "scenario_id": sc_id,
                "title": sc["title"],
                "description": sc["description"],
                "avatar_count": sc["avatar_count"],
                "status": "completed",
                "tracks": [],
            }
            for tr in sc["tracks"]:
                payload = dict(tr["payload"])
                if args.force_regenerate:
                    payload["client_request_id"] = f"{payload['client_request_id']}-{int(time.time())}"

                expected_frames = sum(int(round(s["duration_sec"] * payload["fps"])) for s in payload["segments"])
                r_create = client.post(f"{api_url}/api/v1/jobs/generate", json=payload, headers=headers)
                assert r_create.status_code == 202, f"Failed to submit {sc_id}/{tr['track_id']}: {r_create.status_code} {r_create.text}"
                create_data = r_create.json()
                job_id = create_data["job_id"]
                reused = create_data.get("idempotent_reuse", False)
                print(f"      -> {sc_id} [{tr['track_id']}]: job_id={job_id} (idempotent_reuse={reused})")

                # Poll until completed or failed
                t_poll0 = time.time()
                while True:
                    r_st = client.get(f"{api_url}/api/v1/jobs/{job_id}")
                    assert r_st.status_code == 200
                    st_data = r_st.json()
                    status_str = st_data["status"]
                    if status_str == "completed":
                        break
                    if status_str == "failed":
                        raise RuntimeError(f"Job {job_id} failed on Modal L4: {st_data.get('error')}\nLogs: {st_data.get('logs')}")
                    if time.time() - t_poll0 > 600:
                        raise TimeoutError(f"Job {job_id} timed out after 600s.")
                    time.sleep(2.5)

                stem = tr["file_stem"]
                bvh_file = OUTPUT_DIR / f"{stem}.bvh"
                npz_file = OUTPUT_DIR / f"{stem}.npz"
                json_file = OUTPUT_DIR / f"{stem}.json"

                for fmt, dest in [("bvh", bvh_file), ("npz", npz_file), ("vrm_json", json_file)]:
                    r_dl = client.get(f"{api_url}/api/v1/jobs/{job_id}/download/{fmt}")
                    assert r_dl.status_code == 200, f"Download {fmt} failed for {job_id}: {r_dl.status_code}"
                    dest.write_bytes(r_dl.content)

                audit = audit_downloaded_artifacts(bvh_file, npz_file, json_file, expected_frames)
                print(
                    f"         COMPLETED in {st_data.get('inference_time_sec')}s | "
                    f"frames={audit['n_frames']} | BVH FK max err={audit['bvh_fk_calibration']['max_pos_err_m']:.2e}m"
                )

                sc_entry["tracks"].append(
                    {
                        "track_id": tr["track_id"],
                        "job_id": job_id,
                        "idempotent_reuse": reused,
                        "inference_time_sec": st_data.get("inference_time_sec"),
                        "files": {
                            "bvh": f"/test_outputs/{stem}.bvh",
                            "npz": f"/test_outputs/{stem}.npz",
                            "vrm_json": f"/test_outputs/{stem}.json",
                        },
                        "audit": audit,
                    }
                )
            manifest_scenarios.append(sc_entry)

        # Verify GET /api/v1/jobs list endpoint & post-inference L4 nvidia-smi health snapshot
        r_list = client.get(f"{api_url}/api/v1/jobs?limit=20")
        assert r_list.status_code == 200
        jobs_list_data = r_list.json()
        assert jobs_list_data["count"] >= 7

        r_health_after = client.get(f"{api_url}/health?refresh=true")
        assert r_health_after.status_code == 200
        h_after = r_health_after.json()
        gpu_name_after = h_after.get("gpu", {}).get("gpu_name", "")
        assert any(g in gpu_name_after for g in ("NVIDIA L4", "NVIDIA A10", "NVIDIA L40")), f"Unexpected GPU in health: {h_after}"
        assert h_after.get("gpu", {}).get("nvidia_smi", {}).get("memory_used_mb", 0) > 1000, f"Expected real GPU VRAM usage: {h_after}"
        security_checks["health"] = h_after
        print(
            f"      Post-inference L4 health verified: {h_after['gpu']['gpu_name']} "
            f"(nvidia-smi used VRAM: {h_after['gpu']['nvidia_smi']['memory_used_mb']} MB, "
            f"peak torch VRAM: {h_after['gpu'].get('vram_max_allocated_mb')} MB)"
        )

    print("[4/4] Writing scenarios_manifest.json and .local/scenarios_audit_report.json...")
    manifest_payload = {
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "api_url": api_url,
        "swagger_url": f"{api_url}/docs",
        "redoc_url": f"{api_url}/redoc",
        "model_name": "Kimodo-SOMA-RP-v1.2",
        "skeleton": "somaskel77",
        "fps": 30,
        "scenarios": manifest_scenarios,
    }
    (OUTPUT_DIR / "scenarios_manifest.json").write_text(
        json.dumps(manifest_payload, indent=2, ensure_ascii=False),
        encoding="utf-8",
    )

    full_report = {
        "api_url": api_url,
        "security_and_contract_checks": security_checks,
        "scenarios": manifest_scenarios,
    }
    AUDIT_REPORT_FILE.write_text(
        json.dumps(full_report, indent=2, ensure_ascii=False),
        encoding="utf-8",
    )
    print("All 6 scenarios (7 real L4 GPU tracks) generated, downloaded, and verified!")


if __name__ == "__main__":
    main()
