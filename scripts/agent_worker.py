#!/usr/bin/env python3
"""Background worker process polling SQLite `scenarios` and running the autonomous motion agent."""

from __future__ import annotations

import asyncio
import logging
import sys
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from backend.agent.db import AgentDB
from backend.agent.phase_store import PhaseStore
from backend.agent.runner import AgentServices, run_scenario

logging.basicConfig(level=logging.INFO, format="%(asctime)s [agent-worker] %(levelname)s %(message)s")
log = logging.getLogger("agent-worker")


async def worker_loop(db: AgentDB, store: PhaseStore, poll_sec: float = 1.0) -> None:
    services = AgentServices.default()
    log.info("Agent worker started (db=%s)", db.db_path)
    while True:
        sid = db.claim_next_queued()
        if sid:
            log.info("Claimed scenario %s", sid)
            try:
                await run_scenario(db, store, sid, services=services)
                log.info("Finished scenario %s", sid)
            except Exception as exc:
                log.exception("Scenario %s failed: %s", sid, exc)
        else:
            await asyncio.sleep(poll_sec)


def main() -> None:
    db = AgentDB()
    store = PhaseStore(db)
    asyncio.run(worker_loop(db, store))


if __name__ == "__main__":
    main()
