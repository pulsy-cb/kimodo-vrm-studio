"""Unit tests for T1: AgentDB SQLite migrations, atomic claiming, and append-only audit guarantees."""

from __future__ import annotations

import re
import threading
from pathlib import Path

from backend.agent.db import AgentDB


def test_agent_db_idempotent_migration_and_crud(tmp_path: Path):
    db_file = tmp_path / "agent.db"
    db = AgentDB(db_file)
    # Second migration must be idempotent
    db.migrate()

    sid = db.create_scenario({"instruction": "Walk around desk"})
    assert sid.startswith("scn_")
    scn = db.get_scenario(sid)
    assert scn is not None and scn["status"] == "queued"

    db.upsert_phase(sid, 0, "walk_around_desk", {"index": 0, "name": "walk_around_desk"})
    ver = db.add_phase_version(sid, 0, "initial", {"segments": []}, seed=42, status="ready")
    assert ver == 1

    tid = db.log_llm_turn(sid, 0, "deepseek", "[]", "{}")
    cid = db.log_tool_call(sid, tid, "get_phase_report", "{}", "ok", "{}", 12.3)
    eid = db.emit_event(sid, "phase_started", {"phase": 0})
    assert tid > 0 and cid > 0 and eid > 0

    log = db.get_audit_log(sid)
    assert len(log["llm_turns"]) == 1
    assert len(log["tool_calls"]) == 1
    assert len(log["events"]) == 1


def test_agent_db_atomic_claim_two_threads(tmp_path: Path):
    db_file = tmp_path / "claim.db"
    db = AgentDB(db_file)
    sid = db.create_scenario({"instruction": "Single queued scenario"})

    results: list[str | None] = []
    barrier = threading.Barrier(2)

    def worker():
        barrier.wait()
        results.append(db.claim_next_queued())

    t1 = threading.Thread(target=worker)
    t2 = threading.Thread(target=worker)
    t1.start()
    t2.start()
    t1.join()
    t2.join()

    winners = [r for r in results if r is not None]
    assert winners == [sid], f"Expected exactly one winner, got {results}"


def test_append_only_audit_tables_never_updated_or_deleted():
    src = (Path(__file__).resolve().parent.parent / "backend" / "agent" / "db.py").read_text(encoding="utf-8")
    for table in ("llm_turns", "tool_calls", "events"):
        assert not re.search(rf"\b(UPDATE|DELETE\s+FROM)\s+{table}\b", src, flags=re.IGNORECASE), (
            f"Append-only table {table} must never be updated or deleted!"
        )
