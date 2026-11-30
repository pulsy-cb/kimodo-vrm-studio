"""SQLite audit & state database for the autonomous motion agent.

Guarantees:
- Thread-local `sqlite3` connections (never `check_same_thread=False`).
- WAL journal mode + foreign keys enabled.
- Append-only audit tables (`llm_turns`, `tool_calls`, `events`) with no UPDATE/DELETE statements.
- Atomic scenario claiming via `UPDATE ... WHERE status='queued' RETURNING id`.
"""

from __future__ import annotations

import json
import secrets
import sqlite3
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

from backend.agent.config import DB_PATH

MIGRATION_001_SQL = """
PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;

CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS scenarios (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','planning','running','done','best_effort','failed','cancelled')),
  spec_json TEXT NOT NULL,
  phase_plan_json TEXT,
  final_motion_path TEXT,
  final_audit_json TEXT,
  agent_summary TEXT,
  gpu_jobs_used INTEGER NOT NULL DEFAULT 0,
  llm_turns_used INTEGER NOT NULL DEFAULT 0,
  error TEXT
);

CREATE TABLE IF NOT EXISTS phases (
  scenario_id TEXT NOT NULL REFERENCES scenarios(id) ON DELETE CASCADE,
  idx INTEGER NOT NULL,
  name TEXT NOT NULL,
  spec_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','generating','reviewing','approved','best_effort','failed')),
  selected_version INTEGER,
  approved_reason TEXT,
  PRIMARY KEY (scenario_id, idx)
);

CREATE TABLE IF NOT EXISTS phase_versions (
  scenario_id TEXT NOT NULL,
  phase_idx INTEGER NOT NULL,
  version INTEGER NOT NULL,
  parent_version INTEGER,
  created_at TEXT NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('initial','best_of_n','agent_edit','agent_reseed')),
  patch_json TEXT,
  kimodo_request_json TEXT NOT NULL,
  seed INTEGER NOT NULL,
  modal_job_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('draft','generating','ready','failed')),
  motion_path TEXT,
  audit_json TEXT,
  pose_json TEXT,
  contacts_json TEXT,
  score REAL,
  gpu_inference_sec REAL,
  PRIMARY KEY (scenario_id, phase_idx, version),
  FOREIGN KEY (scenario_id, phase_idx) REFERENCES phases(scenario_id, idx) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS llm_turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scenario_id TEXT NOT NULL REFERENCES scenarios(id) ON DELETE CASCADE,
  phase_idx INTEGER,
  created_at TEXT NOT NULL,
  model TEXT NOT NULL,
  request_messages_json TEXT NOT NULL,
  response_json TEXT NOT NULL,
  latency_ms REAL,
  prompt_tokens INTEGER,
  completion_tokens INTEGER
);

CREATE TABLE IF NOT EXISTS tool_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scenario_id TEXT NOT NULL REFERENCES scenarios(id) ON DELETE CASCADE,
  turn_id INTEGER REFERENCES llm_turns(id),
  created_at TEXT NOT NULL,
  tool TEXT NOT NULL,
  args_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ok','rejected','error')),
  result_json TEXT NOT NULL,
  duration_ms REAL
);

CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  scenario_id TEXT NOT NULL REFERENCES scenarios(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('preview_png','motion_json','report_json')),
  path TEXT NOT NULL,
  meta_json TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scenario_id TEXT NOT NULL REFERENCES scenarios(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS motion_library (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  tag TEXT NOT NULL,
  source_scenario_id TEXT,
  source_phase_idx INTEGER,
  source_version INTEGER,
  motion_path TEXT NOT NULL,
  score REAL NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tool_calls_scn ON tool_calls(scenario_id, id);
CREATE INDEX IF NOT EXISTS idx_events_scn ON events(scenario_id, id);
CREATE INDEX IF NOT EXISTS idx_scenarios_status ON scenarios(status, created_at);
"""


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _new_id(prefix: str) -> str:
    return f"{prefix}_{secrets.token_hex(6)}"


class AgentDB:
    """Thread-safe SQLite store for scenarios, phases, versions, and append-only agent audit logs."""

    def __init__(self, db_path: Path | str = DB_PATH) -> None:
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._local = threading.local()
        self._init_lock = threading.Lock()
        self.migrate()

    def _conn(self) -> sqlite3.Connection:
        conn = getattr(self._local, "conn", None)
        if conn is None:
            conn = sqlite3.connect(str(self.db_path), timeout=30.0)
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA journal_mode=WAL;")
            conn.execute("PRAGMA foreign_keys=ON;")
            conn.execute("PRAGMA busy_timeout=15000;")
            self._local.conn = conn
        return conn

    def close(self) -> None:
        conn = getattr(self._local, "conn", None)
        if conn is not None:
            conn.close()
            self._local.conn = None

    def migrate(self) -> None:
        with self._init_lock:
            conn = self._conn()
            conn.executescript(MIGRATION_001_SQL)
            cur = conn.execute("SELECT 1 FROM schema_migrations WHERE version = '001_init'")
            if cur.fetchone() is None:
                conn.execute(
                    "INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)",
                    ("001_init", _utc_now()),
                )
                conn.commit()

    # --- Scenarios ---
    def create_scenario(self, spec_dict: Dict[str, Any]) -> str:
        sid = _new_id("scn")
        now = _utc_now()
        conn = self._conn()
        conn.execute(
            """
            INSERT INTO scenarios(id, created_at, updated_at, status, spec_json)
            VALUES (?, ?, ?, 'queued', ?)
            """,
            (sid, now, now, json.dumps(spec_dict, ensure_ascii=False)),
        )
        conn.commit()
        return sid

    def claim_next_queued(self) -> Optional[str]:
        """Atomically claim the oldest queued scenario and transition it to `planning`."""
        conn = self._conn()
        now = _utc_now()
        with conn:
            row = conn.execute(
                """
                UPDATE scenarios
                SET status = 'planning', updated_at = ?
                WHERE id = (
                    SELECT id FROM scenarios
                    WHERE status = 'queued'
                    ORDER BY created_at ASC, rowid ASC
                    LIMIT 1
                )
                AND status = 'queued'
                RETURNING id
                """,
                (now,),
            ).fetchone()
            return str(row["id"]) if row else None

    def get_scenario(self, scenario_id: str) -> Optional[Dict[str, Any]]:
        row = self._conn().execute("SELECT * FROM scenarios WHERE id = ?", (scenario_id,)).fetchone()
        return dict(row) if row else None

    def list_scenarios(self, limit: int = 50) -> List[Dict[str, Any]]:
        rows = self._conn().execute(
            "SELECT * FROM scenarios ORDER BY created_at DESC LIMIT ?",
            (max(1, min(200, int(limit))),),
        ).fetchall()
        return [dict(r) for r in rows]

    def update_scenario(self, scenario_id: str, **fields: Any) -> None:
        allowed = {
            "status",
            "phase_plan_json",
            "final_motion_path",
            "final_audit_json",
            "agent_summary",
            "gpu_jobs_used",
            "llm_turns_used",
            "error",
        }
        updates = {k: v for k, v in fields.items() if k in allowed}
        if not updates:
            return
        updates["updated_at"] = _utc_now()
        cols = ", ".join(f"{k} = ?" for k in updates)
        vals = list(updates.values()) + [scenario_id]
        conn = self._conn()
        conn.execute(f"UPDATE scenarios SET {cols} WHERE id = ?", vals)
        conn.commit()

    def increment_scenario_counters(
        self,
        scenario_id: str,
        gpu_jobs_delta: int = 0,
        llm_turns_delta: int = 0,
    ) -> None:
        conn = self._conn()
        conn.execute(
            """
            UPDATE scenarios
            SET gpu_jobs_used = gpu_jobs_used + ?,
                llm_turns_used = llm_turns_used + ?,
                updated_at = ?
            WHERE id = ?
            """,
            (int(gpu_jobs_delta), int(llm_turns_delta), _utc_now(), scenario_id),
        )
        conn.commit()

    # --- Phases ---
    def upsert_phase(self, scenario_id: str, idx: int, name: str, spec_dict: Dict[str, Any], status: str = "pending") -> None:
        conn = self._conn()
        conn.execute(
            """
            INSERT INTO phases(scenario_id, idx, name, spec_json, status)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(scenario_id, idx) DO UPDATE SET
              name = excluded.name,
              spec_json = excluded.spec_json,
              status = excluded.status
            """,
            (scenario_id, int(idx), name, json.dumps(spec_dict, ensure_ascii=False), status),
        )
        conn.commit()

    def update_phase(
        self,
        scenario_id: str,
        idx: int,
        status: Optional[str] = None,
        selected_version: Optional[int] = None,
        approved_reason: Optional[str] = None,
    ) -> None:
        updates: Dict[str, Any] = {}
        if status is not None:
            updates["status"] = status
        if selected_version is not None:
            updates["selected_version"] = int(selected_version)
        if approved_reason is not None:
            updates["approved_reason"] = approved_reason
        if not updates:
            return
        cols = ", ".join(f"{k} = ?" for k in updates)
        conn = self._conn()
        conn.execute(
            f"UPDATE phases SET {cols} WHERE scenario_id = ? AND idx = ?",
            list(updates.values()) + [scenario_id, int(idx)],
        )
        conn.commit()

    def list_phases(self, scenario_id: str) -> List[Dict[str, Any]]:
        rows = self._conn().execute(
            "SELECT * FROM phases WHERE scenario_id = ? ORDER BY idx ASC",
            (scenario_id,),
        ).fetchall()
        return [dict(r) for r in rows]

    def get_phase(self, scenario_id: str, idx: int) -> Optional[Dict[str, Any]]:
        row = self._conn().execute(
            "SELECT * FROM phases WHERE scenario_id = ? AND idx = ?",
            (scenario_id, int(idx)),
        ).fetchone()
        return dict(row) if row else None

    # --- Phase versions ---
    def next_phase_version_number(self, scenario_id: str, phase_idx: int) -> int:
        row = self._conn().execute(
            "SELECT COALESCE(MAX(version), 0) AS m FROM phase_versions WHERE scenario_id = ? AND phase_idx = ?",
            (scenario_id, int(phase_idx)),
        ).fetchone()
        return int(row["m"]) + 1 if row else 1

    def add_phase_version(
        self,
        scenario_id: str,
        phase_idx: int,
        origin: str,
        kimodo_request_dict: Dict[str, Any],
        seed: int,
        status: str = "draft",
        parent_version: Optional[int] = None,
        patch_dict: Optional[Dict[str, Any]] = None,
    ) -> int:
        conn = self._conn()
        with conn:
            ver = self.next_phase_version_number(scenario_id, phase_idx)
            conn.execute(
                """
                INSERT INTO phase_versions(
                  scenario_id, phase_idx, version, parent_version, created_at,
                  origin, patch_json, kimodo_request_json, seed, status
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    scenario_id,
                    int(phase_idx),
                    ver,
                    parent_version,
                    _utc_now(),
                    origin,
                    json.dumps(patch_dict, ensure_ascii=False) if patch_dict is not None else None,
                    json.dumps(kimodo_request_dict, ensure_ascii=False),
                    int(seed),
                    status,
                ),
            )
            return ver

    def update_phase_version(self, scenario_id: str, phase_idx: int, version: int, **fields: Any) -> None:
        allowed = {
            "modal_job_id",
            "status",
            "motion_path",
            "audit_json",
            "pose_json",
            "contacts_json",
            "score",
            "gpu_inference_sec",
        }
        updates = {k: v for k, v in fields.items() if k in allowed}
        if not updates:
            return
        cols = ", ".join(f"{k} = ?" for k in updates)
        conn = self._conn()
        conn.execute(
            f"UPDATE phase_versions SET {cols} WHERE scenario_id = ? AND phase_idx = ? AND version = ?",
            list(updates.values()) + [scenario_id, int(phase_idx), int(version)],
        )
        conn.commit()

    def get_phase_version(self, scenario_id: str, phase_idx: int, version: int) -> Optional[Dict[str, Any]]:
        row = self._conn().execute(
            "SELECT * FROM phase_versions WHERE scenario_id = ? AND phase_idx = ? AND version = ?",
            (scenario_id, int(phase_idx), int(version)),
        ).fetchone()
        return dict(row) if row else None

    def list_phase_versions(self, scenario_id: str, phase_idx: int) -> List[Dict[str, Any]]:
        rows = self._conn().execute(
            "SELECT * FROM phase_versions WHERE scenario_id = ? AND phase_idx = ? ORDER BY version ASC",
            (scenario_id, int(phase_idx)),
        ).fetchall()
        return [dict(r) for r in rows]

    # --- Append-only audit logs ---
    def log_llm_turn(
        self,
        scenario_id: str,
        phase_idx: Optional[int],
        model: str,
        request_messages_json: str,
        response_json: str,
        latency_ms: Optional[float] = None,
        prompt_tokens: Optional[int] = None,
        completion_tokens: Optional[int] = None,
    ) -> int:
        conn = self._conn()
        cur = conn.execute(
            """
            INSERT INTO llm_turns(
              scenario_id, phase_idx, created_at, model,
              request_messages_json, response_json, latency_ms,
              prompt_tokens, completion_tokens
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                scenario_id,
                phase_idx,
                _utc_now(),
                model,
                request_messages_json,
                response_json,
                latency_ms,
                prompt_tokens,
                completion_tokens,
            ),
        )
        conn.commit()
        return int(cur.lastrowid)

    def log_tool_call(
        self,
        scenario_id: str,
        turn_id: Optional[int],
        tool: str,
        args_json: str,
        status: str,
        result_json: str,
        duration_ms: float,
    ) -> int:
        conn = self._conn()
        cur = conn.execute(
            """
            INSERT INTO tool_calls(
              scenario_id, turn_id, created_at, tool, args_json, status, result_json, duration_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (scenario_id, turn_id, _utc_now(), tool, args_json, status, result_json, float(duration_ms)),
        )
        conn.commit()
        return int(cur.lastrowid)

    def emit_event(self, scenario_id: str, event_type: str, payload: Dict[str, Any]) -> int:
        conn = self._conn()
        cur = conn.execute(
            "INSERT INTO events(scenario_id, created_at, type, payload_json) VALUES (?, ?, ?, ?)",
            (scenario_id, _utc_now(), event_type, json.dumps(payload, ensure_ascii=False)),
        )
        conn.commit()
        return int(cur.lastrowid)

    def list_events(self, scenario_id: str, after_id: int = 0) -> List[Dict[str, Any]]:
        rows = self._conn().execute(
            "SELECT * FROM events WHERE scenario_id = ? AND id > ? ORDER BY id ASC",
            (scenario_id, int(after_id)),
        ).fetchall()
        return [dict(r) for r in rows]

    # --- Artifacts & Motion library ---
    def add_artifact(
        self,
        scenario_id: str,
        kind: str,
        path: str,
        meta: Optional[Dict[str, Any]] = None,
    ) -> str:
        aid = _new_id("art")
        conn = self._conn()
        conn.execute(
            "INSERT INTO artifacts(id, scenario_id, kind, path, meta_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
            (aid, scenario_id, kind, str(path), json.dumps(meta or {}, ensure_ascii=False), _utc_now()),
        )
        conn.commit()
        return aid

    def get_artifact(self, scenario_id: str, artifact_id: str) -> Optional[Dict[str, Any]]:
        row = self._conn().execute(
            "SELECT * FROM artifacts WHERE scenario_id = ? AND id = ?",
            (scenario_id, artifact_id),
        ).fetchone()
        return dict(row) if row else None

    def add_motion_library_entry(
        self,
        tag: str,
        motion_path: str,
        score: float,
        source_scenario_id: Optional[str] = None,
        source_phase_idx: Optional[int] = None,
        source_version: Optional[int] = None,
    ) -> str:
        lid = _new_id("lib")
        conn = self._conn()
        conn.execute(
            """
            INSERT INTO motion_library(
              id, created_at, tag, source_scenario_id, source_phase_idx, source_version, motion_path, score
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (lid, _utc_now(), tag, source_scenario_id, source_phase_idx, source_version, str(motion_path), float(score)),
        )
        conn.commit()
        return lid

    def find_best_library_motion(self, tag: str) -> Optional[Dict[str, Any]]:
        row = self._conn().execute(
            "SELECT * FROM motion_library WHERE tag = ? ORDER BY score DESC, created_at DESC LIMIT 1",
            (tag,),
        ).fetchone()
        return dict(row) if row else None

    def get_audit_log(self, scenario_id: str) -> Dict[str, Any]:
        conn = self._conn()
        turns = [
            dict(r)
            for r in conn.execute("SELECT * FROM llm_turns WHERE scenario_id = ? ORDER BY id ASC", (scenario_id,)).fetchall()
        ]
        calls = [
            dict(r)
            for r in conn.execute("SELECT * FROM tool_calls WHERE scenario_id = ? ORDER BY id ASC", (scenario_id,)).fetchall()
        ]
        events = self.list_events(scenario_id)
        artifacts = [
            dict(r)
            for r in conn.execute("SELECT * FROM artifacts WHERE scenario_id = ? ORDER BY created_at ASC", (scenario_id,)).fetchall()
        ]
        return {
            "scenario": self.get_scenario(scenario_id),
            "phases": self.list_phases(scenario_id),
            "llm_turns": turns,
            "tool_calls": calls,
            "events": events,
            "artifacts": artifacts,
        }
