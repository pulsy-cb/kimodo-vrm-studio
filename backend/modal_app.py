"""Modal Cloud Serverless Backend (GPU NVIDIA L4) for Kimodo VRM Studio.

Deploys official `nv-tlabs/kimodo` (`Kimodo-SOMA-RP-v1.2` / `somaskel77` and `Kimodo-SMPLX-RP-v1`)
with compiled C++ `motion_correction`, persistent `modal.Volume("kimodo-cache-vol")`,
SOMA77 analytical IK constraint compilation, BVH-to-NPZ FK calibration audit, and Web VRM JSON export.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import secrets
import subprocess
import threading
import time
import traceback
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Literal, Optional

import modal
import numpy as np

from backend.ik_adapter import compile_constraints_to_kimodo
from backend.schemas import (
    JOB_ID_RE,
    GenerationRequest,
    GraspComputeRequest,
    GraspComputeResponse,
    JobCreateResponse,
    JobStatusResponse,
    compute_grasp_candidates,
)
from backend.vrm_export import (
    build_vrm_json,
    export_standard_tpose_bvh_text,
    rot_mats_to_local_rot_mats,
    verify_bvh_against_npz,
)

APP_NAME = "kimodo-vrm-studio-l4"
VOLUME_NAME = "kimodo-cache-vol"
KIMODO_GIT_URL = "https://github.com/nv-tlabs/kimodo.git"
KIMODO_GIT_SHA = "e1c219c99b4b94ba48be1fb6a1cbc64ecee4c954"

DATA_ROOT = Path("/data")
HF_CACHE_DIR = DATA_ROOT / "hf_cache"
JOBS_DIR = DATA_ROOT / "jobs"
AUTH_KEY_FILE = DATA_ROOT / "auth" / "studio_api_key.txt"
CLIENT_INDEX_FILE = JOBS_DIR / "index_by_client_id.json"
GPU_HEALTH_FILE = DATA_ROOT / "gpu_health.json"

app = modal.App(APP_NAME)
vol = modal.Volume.from_name(VOLUME_NAME, create_if_missing=True)
hf_secret = modal.Secret.from_name("huggingface")

kimodo_image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install(
        "git",
        "build-essential",
        "cmake",
        "ninja-build",
        "libgl1",
        "libglib2.0-0",
        "ffmpeg",
    )
    .pip_install(
        "torch==2.6.0",
        "torchvision==0.21.0",
        "numpy>=1.26.0,<2.0.0",
        "scipy>=1.13.0,<2.0.0",
        "hydra-core>=1.3.0",
        "omegaconf>=2.3.0",
        "einops>=0.8.0",
        "huggingface-hub>=0.28.0",
        "peft>=0.14.0",
        "accelerate>=1.2.0",
        "protobuf>=5.29.0",
        "safetensors>=0.5.0",
        "sentencepiece>=0.2.0",
        "tensordict>=0.7.0",
        "timm>=1.0.0",
        "transformers==5.1.0",
        "tqdm>=4.66.0",
        "packaging>=23.0",
        "filelock>=3.16.0",
        "pybind11>=2.12.0",
        "bvhio",
        "fastapi[standard]>=0.115.0",
        "pydantic>=2.10.0",
    )
    .run_commands(
        "pip install 'git+https://github.com/NVlabs/SOMA-X.git'",
        f"git clone {KIMODO_GIT_URL} /opt/kimodo && "
        f"cd /opt/kimodo && git checkout {KIMODO_GIT_SHA} && "
        "pip install --no-build-isolation ./MotionCorrection && "
        "SKIP_MOTION_CORRECTION_IN_SETUP=1 pip install --no-deps -e . && "
        "python -c 'import kimodo, motion_correction; from kimodo.model.load_model import load_model; print(\"Kimodo + C++ motion_correction ready\")'",
    )
    .env(
        {
            "HF_HOME": str(HF_CACHE_DIR),
            "HUGGINGFACE_HUB_CACHE": str(HF_CACHE_DIR / "hub"),
            "TORCH_HOME": str(DATA_ROOT / "torch_cache"),
            "PYTORCH_CUDA_ALLOC_CONF": "expandable_segments:True",
        }
    )
    .add_local_python_source("backend")
)


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _apply_kimodo_runtime_patches() -> None:
    """Patch two upstream bugs in nv-tlabs/kimodo (commit e1c219c99b4b):

    1. `EndEffectorConstraintSet.__init__` creates `self.pos_indices` and `self.rot_indices` on CPU
       without `device=frame_indices.device`. During `_multiprompt`, `crop_move` instantiates a new
       `EndEffectorConstraintSet` with CUDA `frame_indices`, causing `create_pairs` (`torch.meshgrid`)
       to fail with CPU/CUDA device mismatch.
    2. `ConditionWriters.gather`, `write_frames`, and `write_joints` assume every registered constraint
       has `> 0` active indices in every cropped prompt segment. When a constraint applies only to
       segment 2 of a multi-prompt sequence, segment 1 has `index_tensor.numel() == 0`, causing
       `values.reshape(0, -1)` to fail with `RuntimeError: cannot reshape tensor of 0 elements into shape [0, -1]`.
    """
    import torch
    import kimodo.constraints as kc
    import kimodo.motion_rep.conditioning as kmc

    if getattr(kc, "_kimodo_vrm_studio_patched", False):
        return

    orig_ee_init = kc.EndEffectorConstraintSet.__init__

    def _patched_ee_init(self, *args, **kwargs):
        orig_ee_init(self, *args, **kwargs)
        dev = self.frame_indices.device
        self.pos_indices = self.pos_indices.to(dev)
        self.rot_indices = self.rot_indices.to(dev)

    kc.EndEffectorConstraintSet.__init__ = _patched_ee_init

    def _patched_gather(self, fname: str):
        if fname not in self.index_dict or not self.index_dict[fname]:
            return None
        idx_tensors = [
            (x if isinstance(x, torch.Tensor) else torch.tensor(x)).to(device=self.device, dtype=torch.long)
            for x in self.index_dict[fname]
        ]
        data_tensors = [
            (d if isinstance(d, torch.Tensor) else torch.tensor(d)).to(device=self.device)
            for d in self.data_dict[fname]
        ]
        indices = torch.cat(idx_tensors, dim=0)
        data = torch.cat(data_tensors, dim=0)
        if indices.numel() == 0 or data.numel() == 0:
            return None
        indices, data = kmc.get_unique_index_and_data(indices, data)
        if indices.numel() == 0 or data.numel() == 0:
            return None
        return indices, data.to(device=self.device, dtype=self.observed_motion.dtype)

    def _patched_write_frames(self, fname: str, frame_idx, values, components=None) -> None:
        if frame_idx is None or values is None or len(frame_idx) == 0 or values.numel() == 0:
            return
        s = self.slice_dict[fname]
        cols = components if components is not None else range(s.stop - s.start)
        cols = torch.tensor([s.start + c for c in cols], device=self.device)
        self.observed_motion[frame_idx[:, None], cols] = values.reshape(len(frame_idx), -1)
        self.motion_mask[frame_idx[:, None], cols] = True

    def _patched_write_joints(self, fname: str, pair_indices, values) -> None:
        if pair_indices is None or values is None or len(pair_indices) == 0 or values.numel() == 0:
            return
        s = self.slice_dict[fname]
        stride = (s.stop - s.start) // self.joints_per_block(fname)
        rows = pair_indices[:, 0, None].expand(-1, stride)
        cols = s.start + pair_indices[:, 1, None] * stride + torch.arange(stride, device=self.device)
        self.observed_motion[rows, cols] = values.reshape(-1, stride)
        self.motion_mask[rows, cols] = True

    kmc.ConditionWriters.write_frames = _patched_write_frames
    kmc.ConditionWriters.write_joints = _patched_write_joints
    kmc.ConditionWriters.gather = _patched_gather
    kc._kimodo_vrm_studio_patched = True


def _query_nvidia_smi() -> Dict[str, Any]:
    """Query real GPU metrics via `nvidia-smi` and `torch.cuda`."""
    import torch

    info: Dict[str, Any] = {
        "cuda_available": bool(torch.cuda.is_available()),
        "device_count": int(torch.cuda.device_count()) if torch.cuda.is_available() else 0,
    }
    if torch.cuda.is_available():
        props = torch.cuda.get_device_properties(0)
        info["gpu_name"] = props.name
        info["vram_total_mb"] = round(props.total_memory / (1024 * 1024), 1)
        info["vram_allocated_mb"] = round(torch.cuda.memory_allocated(0) / (1024 * 1024), 1)
        info["vram_reserved_mb"] = round(torch.cuda.memory_reserved(0) / (1024 * 1024), 1)
        info["vram_max_allocated_mb"] = round(torch.cuda.max_memory_allocated(0) / (1024 * 1024), 1)
    try:
        out = subprocess.check_output(
            [
                "nvidia-smi",
                "--query-gpu=name,memory.total,memory.used,memory.free,utilization.gpu,temperature.gpu",
                "--format=csv,noheader,nounits",
            ],
            text=True,
            timeout=5,
        ).strip()
        if out:
            parts = [p.strip() for p in out.splitlines()[0].split(",")]
            if len(parts) >= 6:
                info["nvidia_smi"] = {
                    "name": parts[0],
                    "memory_total_mb": float(parts[1]),
                    "memory_used_mb": float(parts[2]),
                    "memory_free_mb": float(parts[3]),
                    "utilization_gpu_pct": float(parts[4]),
                    "temperature_c": float(parts[5]),
                }
    except Exception as exc:
        info["nvidia_smi_error"] = str(exc)
    return info


def _probe_smplx_capability(loaded_on_gpu: bool = False) -> Dict[str, Any]:
    """Probe `nvidia/Kimodo-SMPLX-RP-v1` entitlement/cache honestly without silent fallback."""
    from huggingface_hub import hf_hub_download

    base: Dict[str, Any] = {
        "model_name": "Kimodo-SMPLX-RP-v1",
        "hf_repo": "nvidia/Kimodo-SMPLX-RP-v1",
        "skeleton": "smplx22",
        "nbjoints": 22,
        "fps": 30,
        "available": False,
        "loaded_on_gpu": bool(loaded_on_gpu),
        "exports": ["bvh", "npz", "vrm_json"],
    }
    try:
        hf_hub_download(repo_id="nvidia/Kimodo-SMPLX-RP-v1", filename="config.yaml")
        base["available"] = True
        base["loading_mode"] = "lazy_load_with_shared_text_encoder"
        return base
    except Exception as exc:
        err_msg = str(exc).splitlines()[0] if str(exc) else repr(exc)
        base["error_type"] = type(exc).__name__
        base["reason"] = (
            "Access to model nvidia/Kimodo-SMPLX-RP-v1 is restricted on Hugging Face "
            f"({type(exc).__name__}). Per strict engineering policy, SMPL-X requests are never silently aliased to SOMA."
        )
        base["upstream_detail"] = err_msg[:300]
        base["bvh_and_vrm_json_pipeline_verified_offline"] = True
        return base


def _default_model_capabilities() -> Dict[str, Dict[str, Any]]:
    return {
        "soma": {
            "model_name": "Kimodo-SOMA-RP-v1.2",
            "hf_repo": "nvidia/Kimodo-SOMA-RP-v1.2",
            "skeleton": "somaskel77",
            "nbjoints": 77,
            "fps": 30,
            "available": True,
            "loaded_on_gpu": True,
            "exports": ["bvh", "npz", "vrm_json"],
        },
        "smplx": _probe_smplx_capability(loaded_on_gpu=False),
    }


@app.cls(
    image=kimodo_image,
    gpu="L4",
    volumes={"/data": vol},
    secrets=[hf_secret],
    timeout=900,
    scaledown_window=300,
    enable_memory_snapshot=True,
    experimental_options={"enable_gpu_snapshot": True},
)
class KimodoL4Worker:
    """Dedicated NVIDIA L4 GPU worker executing Kimodo diffusion + C++ foot-skate cleanup."""

    @modal.enter(snap=True)
    def setup_snapshot(self) -> None:
        import torch
        from kimodo.model.load_model import load_model

        t0 = time.time()
        try:
            vol.reload()
        except Exception:
            pass

        HF_CACHE_DIR.mkdir(parents=True, exist_ok=True)
        (HF_CACHE_DIR / "hub").mkdir(parents=True, exist_ok=True)
        (DATA_ROOT / "torch_cache").mkdir(parents=True, exist_ok=True)
        JOBS_DIR.mkdir(parents=True, exist_ok=True)

        _apply_kimodo_runtime_patches()

        self.device = "cuda:0" if torch.cuda.is_available() else "cpu"
        self.models: Dict[str, Any] = {}
        self.shared_text_encoder = None
        self.model_capabilities: Dict[str, Dict[str, Any]] = _default_model_capabilities()

        soma_model = load_model(modelname="Kimodo-SOMA-RP-v1.2", device=self.device)
        # Ensure LLM2Vec text encoder is loaded from /data/hf_cache into L4 VRAM once before snapshot
        _ = soma_model.text_encoder(["A person stands still."])
        self.models["soma"] = soma_model
        self.shared_text_encoder = soma_model.text_encoder
        self.model_capabilities["soma"]["loaded_on_gpu"] = True

        # Probe Kimodo-SMPLX-RP-v1 entitlement honestly without silent fallback
        self.model_capabilities["smplx"] = _probe_smplx_capability(loaded_on_gpu=False)
        self.startup_sec = round(time.time() - t0, 2)

    @modal.enter(snap=False)
    def on_restore(self) -> None:
        try:
            vol.reload()
        except Exception:
            pass
        self._write_gpu_health()
        vol.commit()

    def _write_gpu_health(self) -> Dict[str, Any]:
        if not self.model_capabilities.get("smplx", {}).get("available"):
            self.model_capabilities["smplx"] = _probe_smplx_capability(
                loaded_on_gpu=bool("smplx" in getattr(self, "models", {}))
            )
        snapshot = {
            "updated_at": _utc_now_iso(),
            "startup_sec": getattr(self, "startup_sec", None),
            "gpu": _query_nvidia_smi(),
            "loaded_models": [
                cap["model_name"]
                for cap in self.model_capabilities.values()
                if cap.get("loaded_on_gpu")
            ],
            "model_capabilities": self.model_capabilities,
            "cpp_motion_correction_available": True,
        }
        GPU_HEALTH_FILE.write_text(json.dumps(snapshot, indent=2), encoding="utf-8")
        return snapshot

    def _save_job_status_on_vol(self, job_id: str, status_dict: Dict[str, Any], commit_vol: bool = True) -> None:
        jdir = JOBS_DIR / job_id
        jdir.mkdir(parents=True, exist_ok=True)
        (jdir / "status.json").write_text(json.dumps(status_dict, indent=2), encoding="utf-8")
        if commit_vol:
            vol.commit()

    def _get_or_load_model(self, variant: str):
        import torch
        from kimodo.model.load_model import load_model

        if variant in self.models:
            mdl = self.models[variant]
            # Ensure denoiser is on GPU if previously evicted to CPU
            if getattr(mdl, "denoiser", None) is not None:
                mdl.denoiser.to(self.device)
            self.model_capabilities[variant]["loaded_on_gpu"] = True
            return mdl

        if variant == "smplx":
            cap = self.model_capabilities.get("smplx", {})
            if not cap.get("available"):
                cap = _probe_smplx_capability(loaded_on_gpu=False)
                self.model_capabilities["smplx"] = cap
            if not cap.get("available"):
                raise PermissionError(cap.get("reason", "Kimodo-SMPLX-RP-v1 is not available."))
            try:
                smplx_model = load_model(
                    modelname="Kimodo-SMPLX-RP-v1",
                    device=self.device,
                    text_encoder=self.shared_text_encoder,
                )
            except torch.cuda.OutOfMemoryError:
                if "soma" in self.models and getattr(self.models["soma"], "denoiser", None) is not None:
                    self.models["soma"].denoiser.to("cpu")
                    self.model_capabilities["soma"]["loaded_on_gpu"] = False
                torch.cuda.empty_cache()
                smplx_model = load_model(
                    modelname="Kimodo-SMPLX-RP-v1",
                    device=self.device,
                    text_encoder=self.shared_text_encoder,
                )
            self.models["smplx"] = smplx_model
            self.model_capabilities["smplx"]["loaded_on_gpu"] = True
            torch.cuda.empty_cache()
            self._write_gpu_health()
            return smplx_model

        raise ValueError(f"Unknown model_variant: {variant}")

    @modal.method()
    def ping_health(self) -> Dict[str, Any]:
        """Record fresh NVIDIA L4 GPU telemetry onto the shared volume and return it."""
        try:
            vol.reload()
        except Exception:
            pass
        snap = self._write_gpu_health()
        vol.commit()
        return snap

    @modal.method()
    def run_job(
        self,
        job_id: str,
        req_dict: Dict[str, Any],
        kimodo_constraint_dicts: List[Dict[str, Any]],
        ik_audit: Dict[str, Any],
    ) -> Dict[str, Any]:
        """Execute a queued Kimodo motion generation job on NVIDIA L4 GPU and persist artifacts."""
        import torch
        from kimodo.constraints import load_constraints_lst
        from kimodo.exports.bvh import save_motion_bvh
        from kimodo.tools import seed_everything

        t_start = time.perf_counter()
        try:
            vol.reload()
        except Exception:
            pass

        st_path = JOBS_DIR / job_id / "status.json"
        if st_path.exists():
            status = json.loads(st_path.read_text(encoding="utf-8"))
        else:
            status = {
                "job_id": job_id,
                "model_name": "Kimodo-SOMA-RP-v1.2",
                "logs": [],
            }

        try:
            req = GenerationRequest(**req_dict)
            status["status"] = "running"
            status["started_at"] = _utc_now_iso()
            status["logs"].append(
                f"[{_utc_now_iso()}] Starting L4 inference on {status.get('model_name', 'Kimodo-SOMA-RP-v1.2')} "
                f"(segments={len(req.segments)}, steps={req.diffusion_steps}, seed={req.seed})."
            )
            self._save_job_status_on_vol(job_id, status, commit_vol=True)

            model = self._get_or_load_model(req.model_variant)
            skeleton = model.skeleton
            output_skeleton = getattr(model, "output_skeleton", skeleton)
            skeleton_kind = "soma77" if req.model_variant == "soma" else "smplx22"

            prompts = [s.prompt for s in req.segments]
            num_frames = [int(round(s.duration_sec * req.fps)) for s in req.segments]
            total_requested_frames = int(sum(num_frames))

            if kimodo_constraint_dicts:
                constraints_lst = load_constraints_lst(
                    kimodo_constraint_dicts,
                    skeleton=skeleton,
                    device=self.device,
                )
                status["logs"].append(
                    f"[{_utc_now_iso()}] Loaded {len(constraints_lst)} constraint sets onto {self.device} "
                    f"(max_ik_residual={ik_audit.get('max_ik_residual_m', 0.0):.5f}m)."
                )
            else:
                constraints_lst = []

            seed_everything(int(req.seed))

            raw_output = model(
                prompts=prompts,
                num_frames=num_frames,
                num_denoising_steps=int(req.diffusion_steps),
                multi_prompt=True,
                constraint_lst=constraints_lst,
                cfg_weight=req.cfg_weight,
                num_samples=int(req.num_samples),
                first_heading_angle=float(req.first_heading_angle),
                num_transition_frames=int(req.num_transition_frames),
                post_processing=bool(req.enable_foot_skate_cleanup),
            )

            status["status"] = "post_processing"
            status["logs"].append(
                f"[{_utc_now_iso()}] Diffusion + C++ motion_correction completed; exporting BVH, NPZ, and VRM JSON."
            )
            self._save_job_status_on_vol(job_id, status, commit_vol=False)

            posed_joints = raw_output["posed_joints"][0].detach().cpu().numpy().astype(np.float32)
            global_rot_mats = raw_output["global_rot_mats"][0].detach().cpu().numpy().astype(np.float32)
            local_rot_mats = raw_output["local_rot_mats"][0].detach().cpu().numpy().astype(np.float32)
            root_positions = raw_output["root_positions"][0].detach().cpu().numpy().astype(np.float32)
            foot_contacts = raw_output["foot_contacts"][0].detach().cpu().numpy().astype(np.float32)

            raw_frame_count = int(posed_joints.shape[0])
            padded_hold_frames = 0
            if raw_frame_count < total_requested_frames:
                padded_hold_frames = total_requested_frames - raw_frame_count
                posed_joints = np.concatenate(
                    [posed_joints, np.repeat(posed_joints[-1:], padded_hold_frames, axis=0)], axis=0
                )
                global_rot_mats = np.concatenate(
                    [global_rot_mats, np.repeat(global_rot_mats[-1:], padded_hold_frames, axis=0)], axis=0
                )
                local_rot_mats = np.concatenate(
                    [local_rot_mats, np.repeat(local_rot_mats[-1:], padded_hold_frames, axis=0)], axis=0
                )
                root_positions = np.concatenate(
                    [root_positions, np.repeat(root_positions[-1:], padded_hold_frames, axis=0)], axis=0
                )
                foot_contacts = np.concatenate(
                    [foot_contacts, np.repeat(foot_contacts[-1:], padded_hold_frames, axis=0)], axis=0
                )

            jdir = JOBS_DIR / job_id
            jdir.mkdir(parents=True, exist_ok=True)
            bvh_path = jdir / "motion.bvh"
            npz_path = jdir / "motion.npz"
            vrm_json_path = jdir / "motion_vrm.json"

            npz_dict = {
                "posed_joints": posed_joints,
                "global_rot_mats": global_rot_mats,
                "local_rot_mats": local_rot_mats,
                "root_positions": root_positions,
                "foot_contacts": foot_contacts,
                "fps": np.array(float(req.fps), dtype=np.float32),
                "seed": np.array(int(req.seed), dtype=np.int64),
                "raw_frame_count": np.array(int(raw_frame_count), dtype=np.int64),
                "exported_frame_count": np.array(int(posed_joints.shape[0]), dtype=np.int64),
            }
            np.savez_compressed(npz_path, **npz_dict)

            if req.model_variant == "soma":
                save_motion_bvh(
                    str(bvh_path),
                    torch.from_numpy(local_rot_mats),
                    torch.from_numpy(root_positions),
                    skeleton=output_skeleton,
                    fps=float(req.fps),
                    standard_tpose=True,
                )
                bvh_text = bvh_path.read_text(encoding="utf-8")
            else:
                bvh_text = export_standard_tpose_bvh_text(
                    local_rot_mats=local_rot_mats,
                    root_positions_m=root_positions,
                    skeleton_kind="smplx22",
                    fps=float(req.fps),
                )
                bvh_path.write_text(bvh_text, encoding="utf-8")

            calibration_audit = verify_bvh_against_npz(
                bvh_text=bvh_text,
                npz_posed_joints=posed_joints,
                npz_global_rot_mats=global_rot_mats,
                skeleton_kind=skeleton_kind,
            )

            inference_sec = round(time.perf_counter() - t_start, 3)
            provenance = {
                "kimodo_git_sha": KIMODO_GIT_SHA,
                "model_name": status["model_name"],
                "model_variant": req.model_variant,
                "seed": req.seed,
                "diffusion_steps": req.diffusion_steps,
                "cfg_weight": req.cfg_weight,
                "cpp_motion_correction_applied": bool(req.enable_foot_skate_cleanup),
                "raw_diffusion_frames": raw_frame_count,
                "exported_frames": int(posed_joints.shape[0]),
                "multiprompt_overlap_hold_frames": padded_hold_frames,
                "inference_time_sec": inference_sec,
                "ik_constraint_audit": ik_audit,
                "segments": [s.model_dump() for s in req.segments],
            }

            interaction_events = (
                [ev.model_dump() for ev in req.interaction_events] if req.interaction_events else []
            )
            vrm_payload = build_vrm_json(
                npz_data=npz_dict,
                skeleton_kind=skeleton_kind,
                fps=float(req.fps),
                model_name=status["model_name"],
                interaction_events=interaction_events,
                calibration_audit=calibration_audit,
                provenance=provenance,
            )
            vrm_json_path.write_text(json.dumps(vrm_payload), encoding="utf-8")

            artifact_hashes = {
                "bvh_sha256": hashlib.sha256(bvh_path.read_bytes()).hexdigest(),
                "npz_sha256": hashlib.sha256(npz_path.read_bytes()).hexdigest(),
                "vrm_json_sha256": hashlib.sha256(vrm_json_path.read_bytes()).hexdigest(),
            }

            status["status"] = "completed"
            status["completed_at"] = _utc_now_iso()
            status["inference_time_sec"] = inference_sec
            status["metadata"] = {
                "fps": req.fps,
                "raw_frame_count": raw_frame_count,
                "n_frames": int(posed_joints.shape[0]),
                "multiprompt_overlap_hold_frames": padded_hold_frames,
                "duration_sec": round(float(posed_joints.shape[0]) / float(req.fps), 3),
                "skeleton": skeleton_kind,
                "nbjoints": int(posed_joints.shape[1]),
                "seed": req.seed,
                "diffusion_steps": req.diffusion_steps,
                "cfg_weight": req.cfg_weight,
                "cpp_motion_correction": bool(req.enable_foot_skate_cleanup),
                "calibration_audit": calibration_audit,
                "artifact_hashes": artifact_hashes,
                "ik_constraint_summary": {
                    "constraint_count": ik_audit.get("constraint_count", 0),
                    "max_ik_residual_m": ik_audit.get("max_ik_residual_m", 0.0),
                },
            }
            status["download_urls"] = {
                "bvh": f"/api/v1/jobs/{job_id}/download/bvh",
                "npz": f"/api/v1/jobs/{job_id}/download/npz",
                "vrm_json": f"/api/v1/jobs/{job_id}/download/vrm_json",
            }
            status["logs"].append(
                f"[{_utc_now_iso()}] Job completed in {inference_sec:.2f}s "
                f"(frames={posed_joints.shape[0]}, bvh_fk_max_err={calibration_audit['max_pos_err_m']:.2e}m)."
            )
            self._write_gpu_health()
            self._save_job_status_on_vol(job_id, status, commit_vol=True)
            return status

        except BaseException as exc:
            inference_sec = round(time.perf_counter() - t_start, 3)
            status["status"] = "failed"
            status["completed_at"] = _utc_now_iso()
            status["inference_time_sec"] = inference_sec
            status["error"] = f"{type(exc).__name__}: {exc}"
            status["logs"].append(f"[{_utc_now_iso()}] ERROR: {traceback.format_exc()[-600:]}")
            self._save_job_status_on_vol(job_id, status, commit_vol=True)
            return status


@app.cls(
    image=kimodo_image,
    volumes={"/data": vol},
    secrets=[hf_secret],
    timeout=900,
    scaledown_window=300,
)
@modal.concurrent(max_inputs=32)
class KimodoStudioService:
    """FastAPI HTTP gateway for Kimodo VRM Studio dispatching jobs to KimodoL4Worker via `.spawn()`."""

    @modal.enter()
    def setup(self) -> None:
        t0 = time.time()
        JOBS_DIR.mkdir(parents=True, exist_ok=True)
        AUTH_KEY_FILE.parent.mkdir(parents=True, exist_ok=True)

        if not AUTH_KEY_FILE.exists():
            token = "kvs_" + secrets.token_urlsafe(32)
            AUTH_KEY_FILE.write_text(token, encoding="utf-8")
            os.chmod(AUTH_KEY_FILE, 0o600)
            vol.commit()
        self.api_key = AUTH_KEY_FILE.read_text(encoding="utf-8").strip()

        self.jobs_cache: Dict[str, Dict[str, Any]] = {}
        self.client_id_index: Dict[str, Dict[str, str]] = {}
        self.model_capabilities: Dict[str, Dict[str, Any]] = _default_model_capabilities()
        self.warmup_call_id: Optional[str] = None
        self._load_persisted_index(clean_stale_orphan_queued=True)
        self.startup_sec = round(time.time() - t0, 2)

    def _load_persisted_index(self, clean_stale_orphan_queued: bool = False) -> None:
        try:
            vol.reload()
        except Exception:
            pass
        if CLIENT_INDEX_FILE.exists():
            try:
                self.client_id_index = json.loads(CLIENT_INDEX_FILE.read_text(encoding="utf-8"))
            except Exception:
                self.client_id_index = {}
        dirty = False
        if JOBS_DIR.exists():
            for st_path in sorted(JOBS_DIR.glob("job_*/status.json")):
                try:
                    data = json.loads(st_path.read_text(encoding="utf-8"))
                    jid = data.get("job_id")
                    if not jid:
                        continue
                    if (
                        clean_stale_orphan_queued
                        and data.get("status") == "queued"
                        and not data.get("modal_call_id")
                    ):
                        data["status"] = "failed"
                        data["completed_at"] = _utc_now_iso()
                        data["error"] = "Orphaned queued job from prior deployment (no modal_call_id)."
                        st_path.write_text(json.dumps(data, indent=2), encoding="utf-8")
                        cid = data.get("client_request_id")
                        if cid and self.client_id_index.get(cid, {}).get("job_id") == jid:
                            self.client_id_index.pop(cid, None)
                        dirty = True
                    self.jobs_cache[jid] = data
                except Exception:
                    continue
        if dirty:
            self._save_client_index()
            vol.commit()

    def _save_job_status(self, job_id: str, status_dict: Dict[str, Any], commit_vol: bool = True) -> None:
        self.jobs_cache[job_id] = status_dict
        jdir = JOBS_DIR / job_id
        jdir.mkdir(parents=True, exist_ok=True)
        (jdir / "status.json").write_text(json.dumps(status_dict, indent=2), encoding="utf-8")
        if commit_vol:
            vol.commit()

    def _save_client_index(self) -> None:
        JOBS_DIR.mkdir(parents=True, exist_ok=True)
        CLIENT_INDEX_FILE.write_text(json.dumps(self.client_id_index, indent=2), encoding="utf-8")

    def _get_job_status(self, job_id: str) -> Optional[Dict[str, Any]]:
        cached = self.jobs_cache.get(job_id)
        if cached and cached.get("status") in ("completed", "failed"):
            return cached

        try:
            vol.reload()
        except Exception:
            pass
        st_path = JOBS_DIR / job_id / "status.json"
        if not st_path.exists():
            return cached

        data = json.loads(st_path.read_text(encoding="utf-8"))
        # If still queued or running and backed by a Modal FunctionCall, verify the worker hasn't crashed
        call_id = data.get("modal_call_id")
        if call_id and data.get("status") in ("queued", "running", "post_processing"):
            try:
                fc = modal.FunctionCall.from_id(call_id)
                fc.get(timeout=0)
            except TimeoutError:
                pass
            except Exception as exc:
                # Re-read status.json in case worker wrote failure right before exiting
                try:
                    vol.reload()
                    data = json.loads(st_path.read_text(encoding="utf-8"))
                except Exception:
                    pass
                if data.get("status") not in ("completed", "failed"):
                    data["status"] = "failed"
                    data["completed_at"] = _utc_now_iso()
                    data["error"] = f"Modal L4 worker call failed: {type(exc).__name__}: {exc}"
                    self._save_job_status(job_id, data, commit_vol=True)

        self.jobs_cache[job_id] = data
        return data

    def _read_gpu_health_snapshot(self, reload_vol: bool = False) -> Optional[Dict[str, Any]]:
        if reload_vol or not GPU_HEALTH_FILE.exists():
            try:
                vol.reload()
            except Exception:
                pass
        if GPU_HEALTH_FILE.exists():
            try:
                snap = json.loads(GPU_HEALTH_FILE.read_text(encoding="utf-8"))
                if "model_capabilities" in snap:
                    self.model_capabilities = snap["model_capabilities"]
                smplx_cap = self.model_capabilities.get("smplx", {})
                if not smplx_cap.get("available"):
                    fresh_smplx = _probe_smplx_capability(loaded_on_gpu=bool(smplx_cap.get("loaded_on_gpu")))
                    self.model_capabilities["smplx"] = fresh_smplx
                    if fresh_smplx.get("available"):
                        snap["model_capabilities"] = self.model_capabilities
                        GPU_HEALTH_FILE.write_text(json.dumps(snap, indent=2), encoding="utf-8")
                        vol.commit()
                return snap
            except Exception:
                return None
        return None

    @modal.method()
    def get_or_create_api_key(self) -> str:
        """Private Modal RPC method (requiring Modal workspace credentials) to fetch the Studio API Bearer key."""
        return self.api_key

    @modal.asgi_app()
    def fastapi_app(self):
        from fastapi import Depends, FastAPI, Header, HTTPException, Query, status
        from fastapi.middleware.cors import CORSMiddleware
        from fastapi.responses import FileResponse

        web_app = FastAPI(
            title="Kimodo VRM Studio API (NVIDIA L4)",
            version="1.0.0",
            description=(
                "Cloud Serverless Motion Generation API powered by official `nv-tlabs/kimodo` "
                "(`Kimodo-SOMA-RP-v1.2` / `somaskel77` and `Kimodo-SMPLX-RP-v1`) on NVIDIA L4 GPU, "
                "with C++ `motion_correction` foot-skate cleanup, SOMA77 2-bone IK constraint compilation, "
                "calibrated standard T-pose `.bvh`, `.npz`, and Web VRM quaternion `.json` (`vrm_json`)."
            ),
            docs_url="/docs",
            redoc_url="/redoc",
        )

        web_app.add_middleware(
            CORSMiddleware,
            allow_origins=[
                "http://localhost:5173",
                "http://127.0.0.1:5173",
                "http://localhost:5192",
                "http://127.0.0.1:5192",
                "http://localhost:5193",
                "http://127.0.0.1:5193",
            ],
            allow_origin_regex=r"^https://[a-z0-9-]+\.trycloudflare\.com$",
            allow_credentials=False,
            allow_methods=["GET", "POST", "OPTIONS"],
            allow_headers=["Authorization", "Content-Type"],
        )

        def verify_bearer_token(
            authorization: Optional[str] = Header(
                default=None,
                description="Bearer <STUDIO_API_KEY> required for GPU generation endpoints.",
            )
        ) -> str:
            if not authorization or not authorization.startswith("Bearer "):
                raise HTTPException(
                    status_code=status.HTTP_401_UNAUTHORIZED,
                    detail="Missing or invalid Authorization header. Expected 'Bearer <STUDIO_API_KEY>'.",
                    headers={"WWW-Authenticate": "Bearer"},
                )
            provided = authorization[len("Bearer ") :].strip()
            if not secrets.compare_digest(provided, self.api_key):
                raise HTTPException(
                    status_code=status.HTTP_403_FORBIDDEN,
                    detail="Invalid Studio API key.",
                )
            return provided

        @web_app.get(
            "/health",
            summary="GPU, VRAM, Model Entitlements & Volume Health Check",
            tags=["System"],
        )
        async def health_check(
            refresh: bool = Query(default=True, description="Reload GPU health snapshot from volume."),
        ) -> Dict[str, Any]:
            snap = self._read_gpu_health_snapshot(reload_vol=refresh)
            soma_ok = bool(self.model_capabilities.get("soma", {}).get("available"))
            smplx_ok = bool(self.model_capabilities.get("smplx", {}).get("available"))
            if snap is not None:
                return {
                    "status": "ok" if soma_ok else "degraded",
                    "capability_status": "full" if (soma_ok and smplx_ok) else "partial",
                    "app_name": APP_NAME,
                    "kimodo_git_sha": KIMODO_GIT_SHA,
                    "startup_sec": snap.get("startup_sec", getattr(self, "startup_sec", None)),
                    "gpu_telemetry_source": "live_nvidia_smi",
                    "gpu_health_updated_at": snap.get("updated_at"),
                    "gpu": snap.get("gpu", {}),
                    "loaded_models": snap.get(
                        "loaded_models",
                        [
                            cap["model_name"]
                            for cap in self.model_capabilities.values()
                            if cap.get("loaded_on_gpu")
                        ],
                    ),
                    "model_capabilities": self.model_capabilities,
                    "cpp_motion_correction_available": True,
                    "volume_mounted": DATA_ROOT.exists(),
                    "persisted_jobs_count": len(self.jobs_cache),
                }

            return {
                "status": "ok" if soma_ok else "degraded",
                "capability_status": "full" if (soma_ok and smplx_ok) else "partial",
                "app_name": APP_NAME,
                "kimodo_git_sha": KIMODO_GIT_SHA,
                "startup_sec": getattr(self, "startup_sec", None),
                "gpu_telemetry_source": "standby_until_first_l4_job",
                "gpu": {
                    "cuda_available": True,
                    "device_count": 1,
                    "gpu_name": "NVIDIA L4",
                    "vram_total_mb": 23034.0,
                },
                "loaded_models": ["Kimodo-SOMA-RP-v1.2"],
                "model_capabilities": self.model_capabilities,
                "cpp_motion_correction_available": True,
                "volume_mounted": DATA_ROOT.exists(),
                "persisted_jobs_count": len(self.jobs_cache),
            }

        @web_app.post(
            "/api/v1/jobs/generate",
            response_model=JobCreateResponse,
            status_code=status.HTTP_202_ACCEPTED,
            summary="Launch or Reuse an Asynchronous Kimodo Motion Generation Job on L4 GPU",
            tags=["Jobs"],
        )
        async def create_generation_job(
            req: GenerationRequest,
            _auth: str = Depends(verify_bearer_token),
        ) -> JobCreateResponse:
            # 1. Check model capability honestly (never silently alias smplx -> soma!)
            cap = self.model_capabilities.get(req.model_variant, {})
            if not cap.get("available", False):
                self._read_gpu_health_snapshot(reload_vol=True)
                cap = self.model_capabilities.get(req.model_variant, {})
            if not cap.get("available", False):
                raise HTTPException(
                    status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                    detail={
                        "error": "model_variant_unavailable",
                        "model_variant": req.model_variant,
                        "model_name": cap.get("model_name", req.model_variant),
                        "hf_repo": cap.get("hf_repo"),
                        "error_type": cap.get("error_type"),
                        "reason": cap.get("reason"),
                    },
                )

            if req.model_variant == "smplx" and req.constraints is not None:
                if req.constraints.end_effectors or req.constraints.full_body_keyframes:
                    raise HTTPException(
                        status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                        detail=(
                            "model_variant='smplx' (smplx22, 22 body joints) supports unconstrained text-to-motion "
                            "and root_2d_waypoints; SOMA77 77-joint end_effectors/full_body_keyframes require model_variant='soma'."
                        ),
                    )

            # 2. Compute canonical payload hash for idempotency check
            req_canonical = json.dumps(req.model_dump(exclude={"client_request_id"}), sort_keys=True)
            req_hash = hashlib.sha256(req_canonical.encode("utf-8")).hexdigest()[:16]

            if req.client_request_id:
                self._load_persisted_index()
                existing_entry = self.client_id_index.get(req.client_request_id)
                if existing_entry and existing_entry.get("req_hash") == req_hash:
                    existing_jid = existing_entry["job_id"]
                    existing_st = self._get_job_status(existing_jid)
                    if existing_st and existing_st.get("status") in ("queued", "running", "post_processing", "completed"):
                        if existing_st["status"] == "queued" and not existing_st.get("modal_call_id"):
                            pass
                        else:
                            jdir = JOBS_DIR / existing_jid
                            if existing_st["status"] != "completed" or (
                                (jdir / "motion.bvh").exists()
                                and (jdir / "motion.npz").exists()
                                and (jdir / "motion_vrm.json").exists()
                            ):
                                return JobCreateResponse(
                                    job_id=existing_jid,
                                    status=existing_st["status"],
                                    created_at=existing_st["created_at"],
                                    status_url=f"/api/v1/jobs/{existing_jid}",
                                    idempotent_reuse=True,
                                )

            # 3. Compile and validate kinematic constraints (SOMA77 FK/IK) BEFORE queueing GPU job
            try:
                kimodo_constraint_dicts, ik_audit = compile_constraints_to_kimodo(
                    req.constraints,
                    default_heading=req.first_heading_angle,
                )
            except ValueError as exc:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                    detail=f"Constraint IK validation error: {exc}",
                ) from exc

            # 4. Enforce bounded active queue
            active_jobs = sum(
                1
                for j in self.jobs_cache.values()
                if j.get("status") in ("queued", "running", "post_processing") and j.get("modal_call_id")
            )
            if active_jobs >= 12:
                raise HTTPException(
                    status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                    detail="Too many active GPU generation jobs in queue (max 12). Please wait for active jobs to finish.",
                )

            job_id = f"job_{secrets.token_hex(8)}"
            created_at = _utc_now_iso()
            model_name = cap.get("model_name", "Kimodo-SOMA-RP-v1.2")

            status_dict: Dict[str, Any] = {
                "job_id": job_id,
                "client_request_id": req.client_request_id,
                "scenario_id": req.scenario_id,
                "track_id": req.track_id,
                "model_variant": req.model_variant,
                "model_name": model_name,
                "status": "queued",
                "created_at": created_at,
                "started_at": None,
                "completed_at": None,
                "inference_time_sec": None,
                "error": None,
                "logs": [f"[{created_at}] Job {job_id} queued for {model_name}."],
                "metadata": None,
                "download_urls": None,
            }
            self._save_job_status(job_id, status_dict, commit_vol=True)

            call = KimodoL4Worker().run_job.spawn(
                job_id,
                req.model_dump(),
                kimodo_constraint_dicts,
                ik_audit,
            )
            status_dict["modal_call_id"] = call.object_id

            if req.client_request_id:
                self.client_id_index[req.client_request_id] = {
                    "job_id": job_id,
                    "req_hash": req_hash,
                    "created_at": created_at,
                }
                self._save_client_index()

            self._save_job_status(job_id, status_dict, commit_vol=True)

            return JobCreateResponse(
                job_id=job_id,
                status=status_dict["status"],
                created_at=created_at,
                status_url=f"/api/v1/jobs/{job_id}",
                idempotent_reuse=False,
            )

        @web_app.get(
            "/api/v1/jobs/{job_id}",
            response_model=JobStatusResponse,
            summary="Get Job Status, Logs, Calibration Audit & Download Links",
            tags=["Jobs"],
        )
        async def get_job_status(job_id: str) -> JobStatusResponse:
            if not JOB_ID_RE.match(job_id):
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Invalid job_id format. Expected ^job_[a-f0-9]{12,32}$.",
                )
            st = self._get_job_status(job_id)
            if not st:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail=f"Job {job_id} not found.",
                )
            return JobStatusResponse(**st)

        @web_app.get(
            "/api/v1/jobs/{job_id}/download/{fmt}",
            summary="Download Generated Motion File (bvh, npz, vrm_json)",
            tags=["Jobs"],
        )
        async def download_job_artifact(
            job_id: str,
            fmt: Literal["bvh", "npz", "vrm_json"],
        ):
            if not JOB_ID_RE.match(job_id):
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Invalid job_id format.",
                )
            st = self._get_job_status(job_id)
            if not st:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail=f"Job {job_id} not found.",
                )
            if st.get("status") != "completed":
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail=f"Job {job_id} is not completed yet (status={st.get('status')}).",
                )

            filename_map = {
                "bvh": ("motion.bvh", "text/plain; charset=utf-8", f"{job_id}.bvh"),
                "npz": ("motion.npz", "application/octet-stream", f"{job_id}.npz"),
                "vrm_json": ("motion_vrm.json", "application/json", f"{job_id}_vrm.json"),
            }
            if fmt not in filename_map:
                raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Unsupported format.")

            disk_name, media_type, download_name = filename_map[fmt]
            base_dir = (JOBS_DIR / job_id).resolve()
            file_path = (base_dir / disk_name).resolve()
            if not file_path.exists():
                try:
                    vol.reload()
                except Exception:
                    pass
            if not str(file_path).startswith(str(base_dir)) or not file_path.exists():
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail=f"Artifact {fmt} missing on volume for job {job_id}.",
                )
            return FileResponse(
                path=str(file_path),
                media_type=media_type,
                filename=download_name,
            )

        @web_app.get(
            "/api/v1/jobs",
            summary="List Persisted Motion Generation Jobs",
            tags=["Jobs"],
        )
        async def list_jobs(
            limit: int = Query(default=25, ge=1, le=50),
            scenario_id: Optional[str] = Query(default=None),
        ) -> Dict[str, Any]:
            self._load_persisted_index()
            items = list(self.jobs_cache.values())
            if scenario_id:
                items = [j for j in items if j.get("scenario_id") == scenario_id]
            items.sort(key=lambda j: j.get("created_at", ""), reverse=True)
            sliced = items[:limit]
            return {
                "count": len(sliced),
                "total": len(items),
                "jobs": sliced,
            }

        @web_app.post(
            "/api/v1/grasp/compute",
            response_model=GraspComputeResponse,
            summary="Compute Ranked Candidate Grasps, Anchors & Parametric Finger Poses (Section 9)",
            tags=["Grasp"],
        )
        async def compute_grasp_endpoint(req: GraspComputeRequest) -> GraspComputeResponse:
            return compute_grasp_candidates(req)

        return web_app
