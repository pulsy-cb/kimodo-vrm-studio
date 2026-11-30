"""Unit tests for T8: Agent FastAPI router (POST 202, GET state, audit-log, auth)."""

from __future__ import annotations

from pathlib import Path

from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.agent.api import create_agent_router
from backend.agent.db import AgentDB
from backend.agent.phase_store import PhaseStore


def test_agent_api_endpoints_and_auth(tmp_path: Path, monkeypatch):
    db = AgentDB(tmp_path / "agent.db")
    store = PhaseStore(db, data_dir=tmp_path)
    app = FastAPI()
    app.include_router(create_agent_router(db=db, store=store))
    client = TestClient(app)

    # 1. POST /api/v1/agent/scenario -> 202 queued
    r = client.post(
        "/api/v1/agent/scenario",
        json={"instruction": "Walk around desk", "duration_sec": 6.0},
    )
    assert r.status_code == 202
    sid = r.json()["scenario_id"]
    assert sid.startswith("scn_")

    # 2. GET state & audit-log
    st = client.get(f"/api/v1/agent/scenario/{sid}")
    assert st.status_code == 200
    assert st.json()["status"] == "queued"

    log = client.get(f"/api/v1/agent/scenario/{sid}/audit-log")
    assert log.status_code == 200
    assert log.json()["scenario"]["id"] == sid

    # 3. Unknown target in constraint -> 422
    bad = client.post(
        "/api/v1/agent/scenario",
        json={"instruction": "Pick up ghost", "constraints": [{"type": "reach", "target": "ghost_item"}]},
    )
    assert bad.status_code == 422

    # 4. External tunneled request without Bearer token -> 401
    monkeypatch.setenv("AGENT_API_KEY", "secret_key_123")
    unauth = client.get(f"/api/v1/agent/scenario/{sid}", headers={"x-forwarded-for": "1.2.3.4"})
    assert unauth.status_code == 401
    auth_ok = client.get(
        f"/api/v1/agent/scenario/{sid}",
        headers={"x-forwarded-for": "1.2.3.4", "Authorization": "Bearer secret_key_123"},
    )
    assert auth_ok.status_code == 200
