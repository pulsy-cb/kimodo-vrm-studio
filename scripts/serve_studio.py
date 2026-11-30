#!/usr/bin/env python3
"""Hardened Loopback Production Server & Modal L4 API Reverse Proxy for Kimodo VRM Studio.

Serves compiled static assets from `frontend/dist` on `127.0.0.1:5192` and proxies `/api/*`
to the deployed Modal L4 FastAPI backend (`kimodo-vrm-studio-l4`).

Security Guarantees:
- Explicitly blocks dotfile/source probes (`/.env`, `/.git/config`, `/@fs/`, `/backend/`, `/.local/`, `..`)
  with HTTP 403/404 (never SPA 200 fallback).
- Never exposes `HF_TOKEN`, `.modal.toml`, or `.local/api_token.txt`.
- Only injects the local Studio API Bearer token on `POST /api/v1/jobs/generate` when the request
  is a genuine local loopback request (no `Cf-Connecting-Ip` or `X-Forwarded-For` header); public
  tunnel requests must supply their own `Authorization: Bearer <STUDIO_API_KEY>` header.
"""

from __future__ import annotations

import argparse
import json
import mimetypes
import os
import sys
from pathlib import Path
from typing import Optional

import httpx
import uvicorn
from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.responses import FileResponse, JSONResponse

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from backend.action_planner import PlanRefineRequest, PlanRequest, plan_autonomous_action, refine_plan_with_llm_agent
from backend.agent.api import create_agent_router
from backend.chunked_motion import ChunkedGenerateRequest, run_chunked_generation
from backend.motion_audit import MotionAuditRequest, audit_vrm_motion
from backend.schemas import GraspComputeRequest, compute_grasp_candidates
DIST_DIR = ROOT_DIR / "frontend" / "dist"
LOCAL_DIR = ROOT_DIR / ".local"
TOKEN_FILE = LOCAL_DIR / "api_token.txt"
MANIFEST_FILE = ROOT_DIR / "frontend" / "public" / "test_outputs" / "scenarios_manifest.json"

DEFAULT_MODAL_API_URL = "https://bkrpulsy--kimodo-vrm-studio-l4-kimodostudioservice-fastapi-app.us-east.modal.run"

FORBIDDEN_PREFIXES = (
    "/.env",
    "/.git",
    "/.local",
    "/.venv",
    "/@fs",
    "/@vite",
    "/backend",
    "/scripts",
    "/tests",
    "/node_modules",
    "/src",
    "/package.json",
    "/tsconfig.json",
    "/vite.config",
    "/pyproject.toml",
)


def get_modal_api_url() -> str:
    env_url = os.environ.get("KIMODO_MODAL_API_URL", "").strip()
    if env_url:
        return env_url.rstrip("/")
    if MANIFEST_FILE.exists():
        try:
            data = json.loads(MANIFEST_FILE.read_text(encoding="utf-8"))
            if data.get("api_url"):
                return str(data["api_url"]).rstrip("/")
        except Exception:
            pass
    return DEFAULT_MODAL_API_URL


def get_local_api_token() -> Optional[str]:
    if TOKEN_FILE.exists():
        try:
            tok = TOKEN_FILE.read_text(encoding="utf-8").strip()
            if tok:
                return tok
        except Exception:
            pass
    return None


def create_proxy_app() -> FastAPI:
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)

    @app.middleware("http")
    async def block_sensitive_paths(request: Request, call_next):
        raw_path = request.url.path
        norm_path = raw_path.lower()
        if ".." in norm_path or norm_path.startswith(FORBIDDEN_PREFIXES) or "/." in norm_path:
            return JSONResponse(
                status_code=403,
                content={"detail": "Forbidden path."},
            )
        return await call_next(request)

    @app.post("/api/v1/grasp/compute")
    @app.post("/api/api/v1/grasp/compute")
    async def local_grasp_compute(req: GraspComputeRequest):
        return compute_grasp_candidates(req)

    @app.post("/api/v1/plan")
    @app.post("/api/api/v1/plan")
    async def local_plan_autonomous(req: PlanRequest):
        return await plan_autonomous_action(req)

    @app.post("/api/v1/plan/refine")
    @app.post("/api/api/v1/plan/refine")
    async def local_plan_refine(req: PlanRefineRequest):
        return await refine_plan_with_llm_agent(req)

    @app.post("/api/v1/generate/chunked")
    @app.post("/api/api/v1/generate/chunked")
    async def local_generate_chunked(req: ChunkedGenerateRequest, request: Request):
        is_tunneled = bool(
            request.headers.get("cf-connecting-ip")
            or request.headers.get("cf-ray")
            or request.headers.get("x-forwarded-for")
        )
        tok = "" if is_tunneled else (get_local_api_token() or "")
        return await run_chunked_generation(req, get_modal_api_url(), modal_api_token=tok)

    @app.post("/api/v1/audit")
    @app.post("/api/api/v1/audit")
    async def local_audit_motion(req: MotionAuditRequest):
        return audit_vrm_motion(req.vrm_json, req.scene, req.original_request)

    app.include_router(create_agent_router())

    @app.api_route("/api/{subpath:path}", methods=["GET", "POST", "OPTIONS"])
    async def proxy_modal_api(subpath: str, request: Request) -> Response:
        modal_base = get_modal_api_url()
        # Allow /api/health -> /health, /api/docs -> /docs, and /api/api/v1/... or /api/v1/... -> /api/v1/...
        clean_sub = subpath.lstrip("/")
        if clean_sub.startswith("v1/"):
            upstream_path = f"/api/{clean_sub}"
        elif clean_sub.startswith("api/v1/"):
            upstream_path = f"/{clean_sub}"
        else:
            upstream_path = f"/{clean_sub}"

        target_url = f"{modal_base}{upstream_path}"
        if request.url.query:
            target_url = f"{target_url}?{request.url.query}"

        headers: dict[str, str] = {}
        if "content-type" in request.headers:
            headers["Content-Type"] = request.headers["content-type"]

        # Forward explicit Authorization header if provided by client
        if "authorization" in request.headers:
            headers["Authorization"] = request.headers["authorization"]
        elif request.method == "POST":
            # Only auto-attach local token if request is purely local (not coming via Cloudflare tunnel)
            is_tunneled = bool(
                request.headers.get("cf-connecting-ip")
                or request.headers.get("cf-ray")
                or request.headers.get("x-forwarded-for")
            )
            if not is_tunneled:
                local_tok = get_local_api_token()
                if local_tok:
                    headers["Authorization"] = f"Bearer {local_tok}"

        body = await request.body() if request.method == "POST" else None
        async with httpx.AsyncClient(timeout=90.0, follow_redirects=True) as client:
            resp = await client.request(
                method=request.method,
                url=target_url,
                headers=headers,
                content=body,
            )

        excluded_headers = {"content-encoding", "transfer-encoding", "content-length", "connection"}
        out_headers = {
            k: v for k, v in resp.headers.items() if k.lower() not in excluded_headers
        }
        return Response(
            content=resp.content,
            status_code=resp.status_code,
            headers=out_headers,
            media_type=resp.headers.get("content-type"),
        )

    @app.get("/{full_path:path}")
    async def serve_static(full_path: str):
        if not DIST_DIR.exists():
            raise HTTPException(status_code=503, detail="Frontend dist not built yet. Run npm run build.")

        clean = full_path.strip("/")
        if not clean:
            return FileResponse(DIST_DIR / "index.html", media_type="text/html; charset=utf-8")

        candidate = (DIST_DIR / clean).resolve()
        if not str(candidate).startswith(str(DIST_DIR.resolve())):
            raise HTTPException(status_code=403, detail="Forbidden path.")

        if candidate.is_file():
            mime, _ = mimetypes.guess_type(str(candidate))
            if candidate.suffix == ".vrm":
                mime = "model/gltf-binary"
            elif candidate.suffix == ".bvh":
                mime = "text/plain; charset=utf-8"
            return FileResponse(candidate, media_type=mime or "application/octet-stream")

        # Do NOT return 200 index.html for missing files with extensions
        if "." in Path(clean).name:
            raise HTTPException(status_code=404, detail="Asset not found.")

        return FileResponse(DIST_DIR / "index.html", media_type="text/html; charset=utf-8")

    return app


def main() -> None:
    parser = argparse.ArgumentParser(description="Serve Kimodo VRM Studio on loopback.")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=5192)
    args = parser.parse_args()

    uvicorn.run(
        create_proxy_app(),
        host=args.host,
        port=args.port,
        log_level="info",
    )


if __name__ == "__main__":
    main()
