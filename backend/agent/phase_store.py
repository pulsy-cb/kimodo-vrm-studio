"""Phase version file storage, selection, stitching, and motion-library caching."""

from __future__ import annotations

import json
import shutil
from pathlib import Path
from typing import Any, Dict, List, Optional

from backend.agent.config import DATA_DIR, OVERLAP_FRAMES
from backend.agent.db import AgentDB
from backend.agent.prop_tracks import build_prop_tracks
from backend.chunked_motion import stitch_vrm_motions


class PhaseStore:
    """Manages on-disk motion JSON artifacts for scenarios, phase versions, and the motion library."""

    def __init__(self, db: AgentDB, data_dir: Path | str = DATA_DIR) -> None:
        self.db = db
        self.data_dir = Path(data_dir)
        self.scenarios_dir = self.data_dir / "scenarios"
        self.library_dir = self.data_dir / "library"
        self.scenarios_dir.mkdir(parents=True, exist_ok=True)
        self.library_dir.mkdir(parents=True, exist_ok=True)

    def scenario_dir(self, scenario_id: str) -> Path:
        d = self.scenarios_dir / scenario_id
        d.mkdir(parents=True, exist_ok=True)
        return d

    def save_phase_motion(self, scenario_id: str, phase_idx: int, version: int, vrm_json: Dict[str, Any]) -> Path:
        path = self.scenario_dir(scenario_id) / f"phase_{phase_idx}_v{version}.json"
        path.write_text(json.dumps(vrm_json), encoding="utf-8")
        return path

    def load_motion(self, path: str | Path) -> Dict[str, Any]:
        return json.loads(Path(path).read_text(encoding="utf-8"))

    def load_selected_phase_motion(self, scenario_id: str, phase_idx: int) -> Optional[Dict[str, Any]]:
        ph = self.db.get_phase(scenario_id, phase_idx)
        if not ph or ph.get("selected_version") is None:
            return None
        pv = self.db.get_phase_version(scenario_id, phase_idx, int(ph["selected_version"]))
        if not pv or not pv.get("motion_path"):
            return None
        return self.load_motion(pv["motion_path"])

    def select_best_version(self, scenario_id: str, phase_idx: int) -> Optional[int]:
        versions = [v for v in self.db.list_phase_versions(scenario_id, phase_idx) if v["status"] == "ready"]
        if not versions:
            return None
        best = max(versions, key=lambda v: float(v["score"] if v["score"] is not None else -1e9))
        ver_num = int(best["version"])
        self.db.update_phase(scenario_id, phase_idx, selected_version=ver_num)
        return ver_num

    def stitch_selected_phases(
        self,
        scenario_id: str,
        overlap_frames: int = OVERLAP_FRAMES,
    ) -> tuple[Dict[str, Any], Path]:
        phases = self.db.list_phases(scenario_id)
        chunks: List[Dict[str, Any]] = []
        for ph in phases:
            m = self.load_selected_phase_motion(scenario_id, int(ph["idx"]))
            if m is None:
                raise ValueError(f"Phase {ph['idx']} has no selected ready motion.")
            chunks.append(m)
        stitched = stitch_vrm_motions(chunks, overlap_frames=overlap_frames)
        stitched["prop_tracks"] = build_prop_tracks(stitched)
        out_path = self.scenario_dir(scenario_id) / "final_motion.json"
        out_path.write_text(json.dumps(stitched), encoding="utf-8")
        self.db.update_scenario(scenario_id, final_motion_path=str(out_path))
        self.db.add_artifact(scenario_id, "motion_json", str(out_path), {"n_frames": stitched["metadata"]["n_frames"]})
        return stitched, out_path

    def cache_to_library(
        self,
        tag: str,
        scenario_id: str,
        phase_idx: int,
        version: int,
        score: float,
    ) -> Optional[str]:
        if score < 85.0:
            return None
        pv = self.db.get_phase_version(scenario_id, phase_idx, version)
        if not pv or not pv.get("motion_path"):
            return None
        src = Path(pv["motion_path"])
        if not src.exists():
            return None
        dst = self.library_dir / f"{tag}_{scenario_id}_p{phase_idx}_v{version}.json"
        shutil.copy2(src, dst)
        return self.db.add_motion_library_entry(
            tag=tag,
            motion_path=str(dst),
            score=score,
            source_scenario_id=scenario_id,
            source_phase_idx=phase_idx,
            source_version=version,
        )
