"""Deterministic offline fakes for testing the autonomous agent without Modal or live LLM calls."""

from __future__ import annotations

import math
from typing import Any, Dict, List, Optional, Tuple


class FakeGenerator:
    """Returns a deterministic synthetic `vrm_json` matching the requested segment duration & waypoints."""

    def __init__(self, wrist_angle_by_seed: Optional[Dict[int, float]] = None) -> None:
        self.wrist_angle_by_seed = wrist_angle_by_seed or {}
        self.calls: List[Tuple[int, Dict[str, Any]]] = []

    async def generate(self, kimodo_req: Dict[str, Any], seed: int) -> Tuple[Dict[str, Any], float, Optional[str]]:
        self.calls.append((seed, kimodo_req))
        fps = int(kimodo_req.get("fps") or 30)
        total_dur = sum(float(s["duration_sec"]) for s in kimodo_req.get("segments") or [{"duration_sec": 2.0}])
        n_frames = max(15, int(round(total_dur * fps)))

        wps = ((kimodo_req.get("constraints") or {}).get("root_2d_waypoints")) or []
        fbks = ((kimodo_req.get("constraints") or {}).get("full_body_keyframes")) or []
        if wps:
            x0, z0 = float(wps[0][1]), float(wps[0][2])
            x1, z1 = float(wps[-1][1]), float(wps[-1][2])
        elif fbks:
            x0, z0 = float(fbks[0]["pelvis_pos"][0]), float(fbks[0]["pelvis_pos"][2])
            x1, z1 = float(fbks[-1]["pelvis_pos"][0]), float(fbks[-1]["pelvis_pos"][2])
        else:
            x0, z0, x1, z1 = 0.0, 1.5, 0.0, 1.5

        hips = [
            [
                round(x0 + (x1 - x0) * (f / max(1, n_frames - 1)), 4),
                0.96,
                round(z0 + (z1 - z0) * (f / max(1, n_frames - 1)), 4),
            ]
            for f in range(n_frames)
        ]
        for kf in ((kimodo_req.get("constraints") or {}).get("full_body_keyframes")) or []:
            kf_f = max(0, min(n_frames - 1, int(kf["frame"])))
            ppos = kf["pelvis_pos"]
            for f in range(max(0, kf_f - 5), min(n_frames, kf_f + 6)):
                hips[f][1] = round(float(ppos[1]), 4)

        wrist_deg = float(self.wrist_angle_by_seed.get(seed, 10.0))
        half_rad = math.radians(wrist_deg) * 0.5
        # Twist around rightHand forearm axis (-1, 0, 0)
        r_hand_q = [-math.sin(half_rad), 0.0, 0.0, math.cos(half_rad)]

        ident = [0.0, 0.0, 0.0, 1.0]
        quats = {
            "hips": [[0.0, 1.0, 0.0, 0.0]] * n_frames,
            "spine": [ident] * n_frames,
            "chest": [ident] * n_frames,
            "upperChest": [ident] * n_frames,
            "neck": [ident] * n_frames,
            "head": [ident] * n_frames,
            "leftUpperArm": [ident] * n_frames,
            "leftLowerArm": [ident] * n_frames,
            "leftHand": [ident] * n_frames,
            "rightUpperArm": [ident] * n_frames,
            "rightLowerArm": [ident] * n_frames,
            "rightHand": [r_hand_q] * n_frames,
            "leftUpperLeg": [ident] * n_frames,
            "leftLowerLeg": [ident] * n_frames,
            "leftFoot": [ident] * n_frames,
            "rightUpperLeg": [ident] * n_frames,
            "rightLowerLeg": [ident] * n_frames,
            "rightFoot": [ident] * n_frames,
        }

        events = list(kimodo_req.get("interaction_events") or [])
        r_hand_pos = [[hips[f][0] - 0.15, 0.90, hips[f][2] - 0.20] for f in range(n_frames)]
        for ev in events:
            if ev.get("type") in ("grasp", "grab") and ev.get("target_position"):
                sf = max(0, min(n_frames - 1, int(ev.get("start_frame") or 0)))
                r_hand_pos[sf] = list(ev["target_position"])

        vrm_json = {
            "metadata": {"fps": fps, "n_frames": n_frames, "duration_sec": round(n_frames / fps, 3)},
            "hips_position": hips,
            "vrm_humanoid_quats": quats,
            "tracked_joint_positions_m": {
                "LeftFoot": [[hips[f][0] + 0.1, 0.05, hips[f][2]] for f in range(n_frames)],
                "RightFoot": [[hips[f][0] - 0.1, 0.05, hips[f][2]] for f in range(n_frames)],
                "RightHand": r_hand_pos,
                "LeftHand": [[hips[f][0] + 0.15, 0.90, hips[f][2] - 0.20] for f in range(n_frames)],
            },
            "foot_contacts": {"left_heel": [0.0] * n_frames, "right_heel": [0.0] * n_frames},
            "interaction_events": events,
        }
        return vrm_json, 0.05, f"job_fake_{seed}"


class FakeLLM:
    """Replays a scripted list of assistant messages (with optional `tool_calls`)."""

    def __init__(self, script: List[Dict[str, Any]]) -> None:
        self.script = script
        self.i = 0
        self.calls: List[List[Dict[str, Any]]] = []

    async def __call__(self, messages: List[Dict[str, Any]], tools: List[Dict[str, Any]]) -> Dict[str, Any]:
        self.calls.append(messages)
        msg = self.script[min(self.i, len(self.script) - 1)]
        self.i += 1
        return msg


class FakePreview:
    """Returns fake preview paths without launching Chromium."""

    async def render(self, motion_path: str, frames: List[int], cameras: List[str], out_dir: str) -> List[Dict[str, Any]]:
        from pathlib import Path

        Path(out_dir).mkdir(parents=True, exist_ok=True)
        out: List[Dict[str, Any]] = []
        for f in frames:
            for c in cameras:
                p = Path(out_dir) / f"f{f}_{c}.png"
                # 1x1 valid PNG bytes
                p.write_bytes(
                    b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
                    b"\x08\x02\x00\x00\x00\x90wS\xde\x00\x00\x00\x0cIDATx\x9cc\xf8\x0f\x00"
                    b"\x00\x01\x01\x00\x05\x18\xd8N\x00\x00\x00\x00IEND\xaeB`\x82"
                )
                out.append({"frame": f, "camera": c, "png_path": str(p), "telemetry": {"frameIndex": f}})
        return out
