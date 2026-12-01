"""Modal L4 motion generator client, best-of-N parallel execution, and version scoring."""

from __future__ import annotations

import asyncio
import os
from pathlib import Path
from typing import Any, Dict, List, Optional, Protocol, Tuple

import httpx

from backend.agent.models import ContactReport, PoseReport
from backend.motion_audit import MotionAuditReport

DEFAULT_MODAL_URL = "https://bkrpulsy--kimodo-vrm-studio-l4-kimodostudioservice-fastapi-app.us-east.modal.run"


class MotionGeneratorProtocol(Protocol):
    async def generate(self, kimodo_req: Dict[str, Any], seed: int) -> Tuple[Dict[str, Any], float, Optional[str]]:
        """Return `(vrm_json, gpu_inference_sec, modal_job_id)`."""
        ...


def _read_modal_token() -> str:
    env_tok = os.environ.get("STUDIO_API_KEY", "").strip()
    if env_tok:
        return env_tok
    tok_file = os.environ.get("MODAL_TOKEN_FILE", "").strip()
    candidates = [Path(tok_file)] if tok_file else []
    candidates.append(Path(__file__).resolve().parent.parent.parent / ".local" / "api_token.txt")
    for p in candidates:
        if p.exists():
            return p.read_text(encoding="utf-8").strip()
    return ""


class ModalGenerator:
    """Async client that submits Kimodo jobs to Modal L4 and downloads `vrm_json`."""

    def __init__(self, modal_base_url: Optional[str] = None, api_token: Optional[str] = None) -> None:
        self.base_url = (modal_base_url or os.environ.get("MODAL_API_URL") or DEFAULT_MODAL_URL).rstrip("/")
        self.api_token = api_token if api_token is not None else _read_modal_token()

    async def generate(self, kimodo_req: Dict[str, Any], seed: int) -> Tuple[Dict[str, Any], float, Optional[str]]:
        import copy
        req_payload = copy.deepcopy(kimodo_req)
        req_payload["seed"] = int(seed)
        saved_grasp_plans: Dict[int, Any] = {}
        for idx, ev in enumerate(req_payload.get("interaction_events") or []):
            if isinstance(ev, dict) and "grasp_plan" in ev:
                gp = ev.pop("grasp_plan")
                if gp is not None:
                    saved_grasp_plans[idx] = gp
        headers: Dict[str, str] = {"Content-Type": "application/json"}
        if self.api_token:
            headers["Authorization"] = f"Bearer {self.api_token}"

        async with httpx.AsyncClient(timeout=120.0, follow_redirects=True) as client:
            gr = await client.post(f"{self.base_url}/api/v1/jobs/generate", json=req_payload, headers=headers)
            if gr.status_code >= 400:
                raise RuntimeError(f"Modal HTTP {gr.status_code}: {gr.text[:500]}")
            job_id = str(gr.json()["job_id"])
            while True:
                await asyncio.sleep(1.5)
                st = (await client.get(f"{self.base_url}/api/v1/jobs/{job_id}", headers=headers)).json()
                if st["status"] == "completed":
                    dl = await client.get(f"{self.base_url}/api/v1/jobs/{job_id}/download/vrm_json", headers=headers)
                    dl.raise_for_status()
                    vrm_json = dl.json()
                    for idx, gp in saved_grasp_plans.items():
                        evs = vrm_json.get("interaction_events") or []
                        if idx < len(evs):
                            evs[idx]["grasp_plan"] = gp
                    return vrm_json, float(st.get("inference_time_sec") or 0.0), job_id
                if st["status"] == "failed":
                    raise RuntimeError(f"Modal job {job_id} failed: {st.get('error')}")


def score_version(audit: MotionAuditReport, contacts: ContactReport, pose: PoseReport) -> float:
    """Compute a 0..100 quality score for a phase version."""
    s = 100.0
    s -= 40.0 * sum(1 for i in audit.issues if i.severity == "error")
    s -= 10.0 * sum(1 for i in audit.issues if i.severity == "warning")
    s -= 0.5 * max(0.0, float(pose.max_wrist_twist_deg) - 35.0)
    s -= 2.0 * float(contacts.max_furniture_penetration_cm)
    s -= 1.5 * max(0.0, float(contacts.hand_to_target_at_contact_cm) - 3.0)
    s -= 0.35 * max(0.0, float(contacts.palm_off_deg) - 25.0)
    s -= 30.0 * float(audit.metrics.get("foot_skate_ratio", 0.0))
    return round(s, 2)


async def generate_best_of_n(
    generator: MotionGeneratorProtocol,
    kimodo_req: Dict[str, Any],
    seeds: List[int],
) -> List[Tuple[int, Dict[str, Any], float, Optional[str]]]:
    """Run N generations concurrently and return `[(seed, vrm_json, gpu_sec, job_id), ...]`."""
    async def _one(seed: int) -> Tuple[int, Dict[str, Any], float, Optional[str]]:
        vrm_json, gpu_sec, job_id = await generator.generate(kimodo_req, seed)
        return seed, vrm_json, gpu_sec, job_id

    return list(await asyncio.gather(*[_one(s) for s in seeds]))
