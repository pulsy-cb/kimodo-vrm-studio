# SPEC — Agent autonome par phases, prises par contacts, physique et mode API

> **Destinataire** : un modèle d'implémentation qui doit suivre ce document **à la lettre**, ticket par ticket.
> **Projet** : `/home/azy/Musique/kimodo-vrm-studio` (branche `feat/decor-reuse-and-vision-qa`).
> **Langue du code** : anglais (identifiants, docstrings). **Langue des messages utilisateur** : français.

---

## 0. Règles impératives pour l'implémenteur

1. Réaliser les tickets **dans l'ordre** (section 10). Un ticket = un commit : `feat(agent): T<n> <titre>`.
2. Ne **jamais** modifier ni committer `.env`, `.local/`, `data/` ou une clé API. Avant chaque commit : `git diff --cached --name-only | grep -E '(\.env|\.local|^data/)'` doit être vide.
3. Ne **jamais** réintroduire Polyfork / Mixamo / un personnage non-VRM.
4. Ne pas renommer ni casser les fonctions existantes listées en section 1.2 : on étend, on ne réécrit pas.
5. Après chaque ticket, ces commandes doivent toutes passer :
   ```bash
   ./.venv/bin/pytest tests/ -q -k "not playwright"
   node tests/test_hand_grip.mjs
   cd frontend && npm run typecheck && npm run build
   ```
6. Chaque nouveau module Python doit avoir ses tests dans `tests/test_agent_*.py`. Les tests ne doivent **jamais** appeler le vrai LLM ni Modal : utiliser les fakes de la section 9.
7. Si un point de la spec est ambigu : choisir l'option la plus simple qui respecte les critères d'acceptation, puis l'écrire dans `docs/specs/DECISIONS.md`.

---

## 1. Contexte existant (à connaître avant de coder)

### 1.1 Conventions
| Élément | Valeur |
|---|---|
| Repère | Y vers le haut, mètres, 30 FPS |
| Yaw | `atan2(dx, dz)` ; `yaw = π` → le personnage regarde vers `-Z` (vers le bureau) |
| Squelette backend | SOMA77 (`backend/soma77_data.py`), mapping VRM : `SOMA77_TO_VRM_HUMANOID` dans `backend/vrm_export.py` |
| Quaternions | `[x, y, z, w]` partout (JSON et Python) |
| Bassin debout | `pelvis_y = 0.96` ; assis `0.48` ; accroupi pour ramasser `0.50` |
| Scène studio | `desk [0,0,-1.2] 1.4×0.75×0.7`, `chair [0,0,-0.65] 0.5×0.9×0.5`, `bed [2,0.5,0] 1.2×0.5×2.0` |

### 1.2 Fonctions / endpoints existants à réutiliser
| Où | Quoi |
|---|---|
| `backend/action_planner.py` | `SceneObjectState`, `SceneStateInput`, `SymbolicActionStep`, `SymbolicActionPlan`, `PlanRequest`, `plan_autonomous_action()`, `compile_symbolic_plan_to_kimodo(plan, scene, req, prefix_keyframes=None)`, `_route_around_obstacles()`, `refine_plan_with_llm_agent()`, `_load_dotenv_if_present()` |
| `backend/motion_audit.py` | `audit_vrm_motion(vrm_json, scene, original_request)` → `MotionAuditReport` (issues, metrics) |
| `backend/chunked_motion.py` | `split_plan_into_chunks()`, `extract_prefix_keyframes_from_vrm_json()`, `stitch_vrm_motions()` |
| `backend/ik_adapter.py` | `compile_constraints_to_kimodo()`, `build_base_soma77_pose()`, `solve_two_bone_ik(..., end_world_rot=...)` |
| `backend/schemas.py` | `GenerationRequest`, `ConstraintsInput`, `EndEffectorConstraintInput` (accepte `rotation_quat`), `FullBodyKeyframeInput`, `InteractionEventSpec`, `GraspComputeRequest`, `compute_grasp_candidates()` |
| Backend Modal L4 | `POST /api/v1/jobs/generate`, `GET /api/v1/jobs/{id}`, `GET /api/v1/jobs/{id}/download/vrm_json` ; URL dans `scripts/serve_studio.py::get_modal_api_url()`, jeton Bearer dans `.local/api_token.txt` |
| Serveur local | `scripts/serve_studio.py` (FastAPI, `127.0.0.1:5192`, sert `frontend/dist`) |
| Viewer | `frontend/viewer.html` + `frontend/src/viewer.ts`, API globale `window.__KIMODO_VIEWER__ = { ready, seekToFrame(f), setPlaying(b), getState() }` |
| Frontend prises | `frontend/src/handGripSystem.ts` (`computeAnatomicalPalmBasis`, `solveArmIkWithPalmOrientation`, `applyAnatomicalFingerCurl`, `getFingerProfileForGripFamily`, `computeGenericHeldObjectTransform`), `frontend/src/specializedSolvers.ts` (`adaptHandFingersToObjectSurface`), `frontend/src/interactionController.ts` (section `3b` = objets génériques) |
| Physique | `frontend/src/collisionSystem.ts` (Rapier, capsules du corps `BODY_PROXY_SPECS`, groupes `CG_*`) |
| LLM | `.env` : `PLANNER_LLM_BASE_URL`, `PLANNER_LLM_API_KEY`, `PLANNER_LLM_MODEL` (DeepSeek-V4.1-Flash, **compatible vision**, API OpenAI) |

---

## 2. Vue d'ensemble de l'architecture cible

```mermaid
flowchart TD
  API["POST /api/v1/agent/scenario"] --> DB[("SQLite data/agent.db")]
  API --> Q["File de scénarios"]
  Q --> W["Agent worker (Docker, sandbox)"]
  W --> LLM["DeepSeek-V4.1-Flash (texte + vision)"]
  W --> TOOLS["Registre d'outils (liste blanche)"]
  TOOLS --> GEN["regenerate_phase -> Modal L4"]
  TOOLS --> PREV["preview_frames -> Playwright + viewer"]
  TOOLS --> POSE["inspect_pose / measure_contacts / audit_phase"]
  TOOLS --> EDIT["edit_constraints (bornes)"]
  TOOLS --> DB
  W --> STITCH["Assemblage final -> vrm_json"]
  STITCH --> DB
  VIEW["viewer.html?scenario=ID"] --> DB
```

**Principe** : le LLM ne touche **jamais** directement à des fichiers ni à un shell. Il ne peut agir que par les **outils** du registre. Chaque appel d'outil est validé (Pydantic + politique de bornes), exécuté, puis **journalisé dans SQLite** avec ses entrées, ses sorties, sa durée et les artefacts produits.

### 2.1 Arborescence à créer
```
backend/agent/
  __init__.py
  config.py          # limites, chemins, flags (T1)
  db.py              # SQLite + migrations + accès (T1)
  models.py          # Pydantic : ScenarioSpec, PhaseSpec, ConstraintSpec... (T2)
  phase_planner.py   # spec/instruction -> phases (T2)
  phase_store.py     # versions de phases, sélection, assemblage (T3)
  generator.py       # client Modal (submit/poll/download) + best-of-N (T3)
  pose_inspect.py    # angles articulaires depuis vrm_json (T4)
  contacts.py        # mesures main<->objet, corps<->meubles (T4)
  preview.py         # rendu headless de frames (T5)
  tools.py           # registre d'outils + politique + journalisation (T6)
  llm.py             # client OpenAI-compatible avec vision + tool calling (T6)
  runner.py          # boucle agent autonome (T7)
  api.py             # routeur FastAPI /api/v1/agent/* (T8)
backend/grasp/
  __init__.py
  synthesis.py       # synthèse de prise par géométrie (T9)
frontend/src/
  graspContactSolver.ts   # fermeture des doigts au contact + transform relative (T10)
  propPhysics.ts          # colliders objets, résolution pénétration, chute (T11)
  agentTimeline.ts        # timeline phases + journal agent dans viewer (T8)
scripts/
  agent_preview.mjs       # rendu Playwright appelé par preview.py (T5)
  agent_worker.py         # point d'entrée du worker (T7)
docker/agent/Dockerfile   # (T12)
docker-compose.yml        # (T12)
docs/specs/DECISIONS.md
tests/test_agent_db.py, test_agent_phases.py, test_agent_pose.py, test_agent_tools.py,
tests/test_agent_runner.py, test_agent_api.py, test_grasp_synthesis.py
```

---

## 3. Point 1 — Génération par phases avec revue entre chaque phase

### 3.1 Concepts
- **Scenario** : une demande complète (instruction + scène + contraintes + durée).
- **Phase** : un segment de 1,5 à 5,5 s avec **un seul but** (ex. `walk_around_desk`, `pickup_banknote`, `walk_away_holding`). Une phase contient 1 à 3 `SymbolicActionStep`.
- **PhaseVersion** : une génération concrète d'une phase (contraintes compilées + `vrm_json` + audit + score). Une phase peut avoir plusieurs versions ; **une seule est `selected`**.
- **Continuité** : la phase `k` démarre sur les 8 dernières frames de la version sélectionnée de la phase `k-1` (`extract_prefix_keyframes_from_vrm_json`). Elle hérite aussi de la position et du yaw de fin, et de l'**objet tenu** (voir 3.3).

### 3.2 Modèles (dans `backend/agent/models.py`)
```python
from __future__ import annotations
from typing import Any, Dict, List, Literal, Optional
from pydantic import BaseModel, ConfigDict, Field

from backend.action_planner import SceneObjectState, SymbolicActionStep

class AvatarState(BaseModel):
    model_config = ConfigDict(extra="forbid")
    position: List[float] = Field(default_factory=lambda: [0.0, 0.0, 1.5], min_length=3, max_length=3)
    yaw: float = 3.14159
    held_objects: Dict[str, str] = Field(default_factory=dict)  # {"right": "banknote"}

class ConstraintSpec(BaseModel):
    """Hard constraint provided by the API caller. Always overrides LLM choices."""
    model_config = ConfigDict(extra="forbid")
    type: Literal["goto", "reach", "avoid", "face", "hold_until", "duration"]
    target: Optional[str] = None                 # object id
    position: Optional[List[float]] = None       # [x, y, z]
    hand: Optional[Literal["left", "right"]] = None
    time_sec: Optional[List[float]] = None       # [start, end] window
    by_time_sec: Optional[float] = None
    objects: List[str] = Field(default_factory=list)

class ScenarioSpec(BaseModel):
    model_config = ConfigDict(extra="forbid")
    instruction: str = Field(..., min_length=2, max_length=1200)
    duration_sec: Optional[float] = Field(default=None, ge=2.0, le=30.0)
    avatar: AvatarState = Field(default_factory=AvatarState)
    objects: Optional[List[SceneObjectState]] = None   # None => default_studio_objects()
    constraints: List[ConstraintSpec] = Field(default_factory=list)
    review_mode: Literal["autonomous"] = "autonomous"
    quality: Literal["fast", "quality"] = "fast"        # 50 or 100 diffusion steps
    best_of_n: int = Field(default=2, ge=1, le=4)
    seed: int = Field(default=42, ge=0, le=999999)
    webhook_url: Optional[str] = None

class PhaseSpec(BaseModel):
    model_config = ConfigDict(extra="forbid")
    index: int
    name: str                                  # snake_case goal, e.g. "pickup_banknote"
    goal: str                                  # one English sentence
    steps: List[SymbolicActionStep] = Field(..., min_length=1, max_length=3)
    duration_sec: float = Field(..., ge=1.5, le=5.5)
    start_time_sec: float
    success_criteria: List[str] = Field(default_factory=list)  # human-readable checks
    hard_constraints: List[ConstraintSpec] = Field(default_factory=list)

class PhasePlan(BaseModel):
    model_config = ConfigDict(extra="forbid")
    phases: List[PhaseSpec] = Field(..., min_length=1, max_length=8)
```

### 3.3 Découpage en phases (`backend/agent/phase_planner.py`)
1. Appeler `plan_autonomous_action()` pour obtenir un `SymbolicActionPlan`. Si `ScenarioSpec.duration_sec` est donné, l'ajouter à l'instruction : `"Total duration: {d} seconds."`.
2. Découper en phases avec ces **règles déterministes** (pas de LLM ici) :
   - Une **frontière de phase** avant chaque `grasp`, `stow`, `place_on`, `sit`, `lie`, `stand_up`.
   - Une frontière après chaque `grasp` / `stow` / `place_on`.
   - Fusionner les steps `walk_to` / `motion` consécutifs tant que la durée cumulée est `≤ 5.5 s`.
3. Appliquer les `ConstraintSpec` :
   - `reach` avec `time_sec` : la phase qui contient le `grasp` de `target` doit couvrir cette fenêtre. Sinon, ajuster les `duration_sec` des phases précédentes (proportionnellement, bornes 1,5 à 5,5 s).
   - `goto` avec `by_time_sec` : ajouter un step `walk_to` final vers `position` si absent. Le compilateur doit poser un waypoint à `position` à la frame `round(by_time_sec*30)`.
   - `avoid` : ajouter ces objets à la liste des obstacles de `_route_around_obstacles` (même s'ils sont `graspable`).
   - `duration` : ajuster la somme des durées (à ±0,2 s près).
4. Remplir `success_criteria` automatiquement, par exemple :
   - `grasp` → `"right hand within 3 cm of banknote at contact frame"`, `"wrist twist < 35 deg"`.
   - `walk_to` → `"no furniture penetration"`, `"foot skate ratio < 0.1"`.

```python
BOUNDARY_BEFORE = {"grasp", "stow", "place_on", "sit", "lie", "stand_up"}
BOUNDARY_AFTER = {"grasp", "stow", "place_on"}

def split_into_phases(plan: SymbolicActionPlan) -> List[List[SymbolicActionStep]]:
    phases: List[List[SymbolicActionStep]] = []
    cur: List[SymbolicActionStep] = []
    cur_dur = 0.0
    for step in plan.steps:
        must_cut = cur and (step.kind in BOUNDARY_BEFORE or cur[-1].kind in BOUNDARY_AFTER
                            or cur_dur + step.duration_sec > 5.5)
        if must_cut:
            phases.append(cur)
            cur, cur_dur = [], 0.0
        cur.append(step)
        cur_dur += step.duration_sec
    if cur:
        phases.append(cur)
    return phases
```

**Exemple attendu** pour « il marche en contournant la table, ramasse le billet, le met dans sa poche et repart dans une autre direction » (10 s) :

| # | name | steps | durée |
|---|---|---|---|
| 0 | `walk_around_desk` | `walk_to(desk, walk_around)` | 3.0 s |
| 1 | `pickup_banknote` | `grasp(banknote, pinch)` | 2.5 s |
| 2 | `stow_banknote` | `stow(banknote, at_waist)` | 1.5 s |
| 3 | `walk_away` | `walk_to(null, walk_forward)` + direction modifiée | 3.0 s |

### 3.4 État hérité entre phases
`compile_symbolic_plan_to_kimodo` démarre sans objet tenu. Il faut donc ajouter à `PlanRequest` un champ optionnel `initial_held_objects: Dict[str, str] = {}`. Le compilateur l'utilise pour initialiser `held_object` : une phase `stow` peut ainsi référencer le billet saisi dans la phase précédente. **Modifier `action_planner.py` uniquement de façon additive.**

### 3.5 Best-of-N et score
Pour chaque phase, générer `best_of_n` versions **en parallèle** (seeds `seed + 1000*phase_index + i`), puis calculer :
```python
def score_version(audit: MotionAuditReport, contacts: ContactReport, pose: PoseReport) -> float:
    s = 100.0
    s -= 40.0 * sum(1 for i in audit.issues if i.severity == "error")
    s -= 10.0 * sum(1 for i in audit.issues if i.severity == "warning")
    s -= 0.5 * max(0.0, pose.max_wrist_twist_deg - 35.0)
    s -= 2.0 * contacts.max_furniture_penetration_cm
    s -= 1.5 * max(0.0, contacts.hand_to_target_at_contact_cm - 3.0)
    s -= 30.0 * audit.metrics.get("foot_skate_ratio", 0.0)
    return round(s, 2)
```
La version qui a le meilleur score est `selected = 1`. Une phase est **acceptée** si `score ≥ 70` **et** si elle ne contient aucune issue `error`. Sinon, l'agent doit corriger (section 4).

---

## 4. Point 2 — Agent autonome à outils

### 4.1 Boucle (`backend/agent/runner.py`)
```
pour chaque phase k (dans l'ordre) :
    generate (best-of-N) -> audit + pose + contacts -> score
    tant que phase non acceptée et itérations < MAX_PHASE_ITERS (4) :
        donner au LLM : spec de phase, rapport chiffré, (optionnel) previews PNG
        LLM répond par des tool_calls (edit_constraints, regenerate_phase, preview_frames, inspect_pose...)
        exécuter chaque tool_call via le registre (validation + bornes + log)
    si acceptée : approve_phase(k) ; sinon : marquer "best_effort" et continuer avec la meilleure version
assembler toutes les phases sélectionnées -> vrm_json final -> audit global -> stocker
```
Limites globales (`backend/agent/config.py`) :
```python
MAX_PHASE_ITERS = 4
MAX_GPU_JOBS_PER_SCENARIO = 24
MAX_LLM_TURNS_PER_SCENARIO = 40
MAX_PREVIEW_FRAMES_PER_CALL = 6
MAX_WAYPOINT_SHIFT_M = 1.0
MAX_TIME_SHIFT_SEC = 1.0
ACCEPT_SCORE = 70.0
DATA_DIR = Path(os.environ.get("AGENT_DATA_DIR", ROOT_DIR / "data"))
```

### 4.2 Outils (liste blanche — **aucun autre outil n'existe**)
| Outil | Arguments (JSON) | Effet | Bornes / politique |
|---|---|---|---|
| `get_phase_report` | `{phase}` | Spec + version sélectionnée + audit + pose + contacts + score | lecture seule |
| `inspect_pose` | `{phase, version?, frames:[int], body_parts:["right_wrist","left_elbow","spine",...]}` | Angles (flexion, déviation, torsion) + dépassements de limites | ≤ 30 frames |
| `measure_contacts` | `{phase, version?, frames?:[int]}` | Distance main↔cible, pénétrations meubles, glissement des pieds | lecture seule |
| `preview_frames` | `{phase, version?, frames:[int], cameras:["front","side","top","hand_close"]}` | PNG + télémétrie viewer ; renvoie des chemins d'artefacts **et** les images en entrée vision au tour suivant | ≤ 6 frames × 2 caméras |
| `edit_constraints` | `{phase, patch: ConstraintPatch}` | Crée une **nouvelle version brouillon** avec contraintes modifiées | voir 4.4 |
| `regenerate_phase` | `{phase, version_draft_id?, seeds?:[int], n?:int}` | Lance N jobs Modal sur le brouillon (ou sur la version courante avec de nouvelles seeds) | quota GPU global |
| `select_version` | `{phase, version}` | Change la version sélectionnée | version de la même phase |
| `approve_phase` | `{phase, reason}` | Valide la phase et passe à la suivante | refusé si issue `error` sans `force_reason` |
| `finish_scenario` | `{summary}` | Termine le scénario | toutes les phases approuvées ou best_effort |

L'agent **n'a pas** d'outil shell, fichier, réseau ou SQL.

### 4.3 Registre d'outils (`backend/agent/tools.py`)
```python
from __future__ import annotations
import json, time, traceback
from dataclasses import dataclass
from typing import Any, Awaitable, Callable, Dict, Type
from pydantic import BaseModel, ValidationError

from backend.agent.db import AgentDB

@dataclass
class ToolDef:
    name: str
    description: str
    args_model: Type[BaseModel]
    handler: Callable[["ToolContext", BaseModel], Awaitable[Dict[str, Any]]]

class ToolContext:
    def __init__(self, db: AgentDB, scenario_id: str, services: "AgentServices"):
        self.db, self.scenario_id, self.services = db, scenario_id, services

TOOLS: Dict[str, ToolDef] = {}

def tool(name: str, description: str, args_model: Type[BaseModel]):
    def deco(fn):
        TOOLS[name] = ToolDef(name, description, args_model, fn)
        return fn
    return deco

def openai_tool_schemas() -> list[dict]:
    return [
        {"type": "function",
         "function": {"name": t.name, "description": t.description,
                      "parameters": t.args_model.model_json_schema()}}
        for t in TOOLS.values()
    ]

async def execute_tool(ctx: ToolContext, name: str, raw_args: str, turn_id: int) -> Dict[str, Any]:
    t0 = time.perf_counter()
    status, result = "ok", {}
    try:
        if name not in TOOLS:
            raise PermissionError(f"Unknown tool: {name}")
        args = TOOLS[name].args_model.model_validate_json(raw_args or "{}")
        result = await TOOLS[name].handler(ctx, args)
    except (ValidationError, PermissionError, ValueError) as exc:
        status, result = "rejected", {"error": f"{type(exc).__name__}: {exc}"}
    except Exception as exc:  # never crash the loop
        status, result = "error", {"error": f"{type(exc).__name__}: {exc}", "trace": traceback.format_exc()[-800:]}
    ctx.db.log_tool_call(
        scenario_id=ctx.scenario_id, turn_id=turn_id, tool=name, args_json=raw_args or "{}",
        status=status, result_json=json.dumps(result, ensure_ascii=False)[:200_000],
        duration_ms=round((time.perf_counter() - t0) * 1000, 1),
    )
    return {"status": status, **result}
```

### 4.4 `ConstraintPatch` et bornes
```python
class WaypointPatch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    op: Literal["move", "insert", "delete"]
    index: Optional[int] = None          # for move/delete (index in phase-local waypoints)
    frame: Optional[int] = None          # phase-local frame for insert/move
    x: Optional[float] = None
    z: Optional[float] = None
    yaw: Optional[float] = None

class ConstraintPatch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    waypoints: List[WaypointPatch] = Field(default_factory=list, max_length=6)
    pelvis_height: Optional[float] = Field(default=None, ge=0.40, le=1.0)     # crouch depth at contact
    contact_frame_shift: Optional[int] = Field(default=None, ge=-30, le=30)  # move grasp/stow timing
    hand: Optional[Literal["left", "right"]] = None
    approach_side: Optional[Literal["front", "left", "right"]] = None        # grasp approach
    standoff_m: Optional[float] = Field(default=None, ge=0.20, le=0.70)
    prompt_hint: Optional[str] = Field(default=None, max_length=300)
    duration_sec: Optional[float] = Field(default=None, ge=1.5, le=5.5)
```
Politique appliquée **avant** de créer le brouillon (sinon `PermissionError`) :
- Un `move` ne peut pas déplacer un waypoint de plus de `MAX_WAYPOINT_SHIFT_M` par rapport à la version d'origine.
- Aucun waypoint dans une AABB d'obstacle élargie de 0,16 m (réutiliser `_obstacle_aabbs`).
- Les `frame` restent dans `[prefix_len, phase_frames-1]`.
- Une `ConstraintSpec` API dure (ex. `goto by_time_sec`) **ne peut pas** être violée par un patch.
- Le compilateur (`compile_symbolic_plan_to_kimodo` + `compile_constraints_to_kimodo`) doit réussir sur le brouillon. En cas de `ValueError` (IK inatteignable), le brouillon est rejeté et l'erreur est renvoyée au LLM.

### 4.5 Client LLM vision + tool calling (`backend/agent/llm.py`)
```python
import base64, httpx, os
from backend.action_planner import _load_dotenv_if_present

def image_part(png_path: str) -> dict:
    b64 = base64.b64encode(open(png_path, "rb").read()).decode()
    return {"type": "image_url", "image_url": {"url": f"data:image/png;base64,{b64}"}}

async def chat_with_tools(messages: list[dict], tools: list[dict]) -> dict:
    _load_dotenv_if_present()
    base = os.environ["PLANNER_LLM_BASE_URL"].rstrip("/")
    payload = {
        "model": os.environ["PLANNER_LLM_MODEL"],
        "temperature": 0.1,
        "max_tokens": 1500,
        "messages": messages,
        "tools": tools,
        "tool_choice": "auto",
    }
    headers = {"Authorization": f"Bearer {os.environ['PLANNER_LLM_API_KEY']}"}
    async with httpx.AsyncClient(timeout=90.0) as c:
        r = await c.post(f"{base}/chat/completions", json=payload, headers=headers)
        r.raise_for_status()
        return r.json()["choices"][0]["message"]   # may contain "tool_calls"
```
- Les messages utilisateur qui suivent un `preview_frames` contiennent un contenu **multipart** : texte + `image_part(...)` pour chaque PNG (6 images au maximum par tour).
- Flag `.env` `PLANNER_LLM_VISION=1` (par défaut `1`). S'il vaut `0`, on n'envoie que la télémétrie chiffrée.

### 4.6 Prompt système de l'agent (à placer dans `backend/agent/prompts.py`)
```text
You are an autonomous 3D motion-quality agent for a VRM character animated by the Kimodo diffusion model.
You work phase by phase. For the current phase you receive: its goal, success criteria, hard constraints,
and a numeric report (audit issues, joint angles, contacts, score). You may request previews (images).
Your job: make the phase physically plausible and natural, then approve it.
Rules:
- Only act through the provided tools. Never invent object ids or coordinates outside the scene.
- Prefer the smallest change that fixes the worst issue first (collision > out-of-reach > wrist twist > foot skate).
- Typical fixes: wrist twist -> change approach_side / hand / standoff, shift contact_frame later, lower pelvis_height
  for floor objects; collision -> move or insert a waypoint around the obstacle; out of reach -> reduce standoff.
- After every regenerate_phase, call get_phase_report before deciding.
- Approve when score >= 70 and there is no error issue. Never exceed 4 attempts per phase.
- Explain each decision in one short sentence in the `reason` fields.
```

### 4.7 `inspect_pose` — calculs (`backend/agent/pose_inspect.py`)
On n'utilise que `vrm_json["vrm_humanoid_quats"]` (quaternions **locaux** VRM normalisés, `[x,y,z,w]`) et `tracked_joint_positions_m`.

**Torsion du poignet** : décomposition *swing-twist* de la rotation locale `rightHand` autour de l'axe de l'avant-bras (`-X` pour la main droite, `+X` pour la gauche, dans le T-pose normalisé VRM).
```python
import math, numpy as np

def swing_twist(q_xyzw: np.ndarray, axis: np.ndarray) -> tuple[float, float]:
    """Return (twist_deg, swing_deg) of local quaternion q around unit axis."""
    q = q_xyzw / np.linalg.norm(q_xyzw)
    v, w = q[:3], q[3]
    proj = np.dot(v, axis) * axis
    twist = np.array([*proj, w])
    n = np.linalg.norm(twist)
    twist = np.array([0, 0, 0, 1.0]) if n < 1e-9 else twist / n
    twist_deg = math.degrees(2 * math.atan2(np.linalg.norm(twist[:3]), abs(twist[3])))
    # swing = q * inverse(twist)
    tx, ty, tz, tw = twist
    inv = np.array([-tx, -ty, -tz, tw])
    x1, y1, z1, w1 = q; x2, y2, z2, w2 = inv
    sw = w1*w2 - x1*x2 - y1*y2 - z1*z2
    swing_deg = math.degrees(2 * math.acos(min(1.0, abs(sw))))
    return twist_deg, swing_deg

AXES = {"right_wrist": ("rightHand", np.array([-1.0, 0, 0])),
        "left_wrist": ("leftHand", np.array([1.0, 0, 0]))}
LIMITS_DEG = {"wrist_twist": 35.0, "wrist_swing": 55.0, "elbow_flex": 150.0,
              "knee_flex": 150.0, "spine_bend": 70.0}
```
Sortie `PoseReport` : `per_frame` (dict `body_part -> {twist_deg, swing_deg, flex_deg}`), `violations` (liste `{frame, body_part, metric, value, limit}`), `max_wrist_twist_deg`.
- **Coude / genou** : flexion = angle de la rotation locale de `rightLowerArm` / `rightLowerLeg` : `2*acos(|w|)`.
- **Colonne** : somme des angles `spine` + `chest` + `upperChest`.

### 4.8 `measure_contacts` (`backend/agent/contacts.py`)
- `hand_to_target_at_contact_cm` : distance entre la position de la main (`tracked_joint_positions_m["RightHand"]` ou `"LeftHand"`) à la frame `start_frame` de l'événement `grasp` et la `target_position`, moins un offset de paume de 0,07 m (borné à ≥ 0).
- `max_furniture_penetration_cm` : même calcul que `motion_audit` (AABB XZ + rayon 0,16 m), mais renvoyé par frame.
- `foot_skate_ratio` : reprendre `_compute_foot_skate`.
- Si `tracked_joint_positions_m` ne contient pas les mains : l'ajouter côté Modal dans `backend/vrm_export.py::build_vrm_json` (joints `LeftHand`, `RightHand`, `LeftFoot`, `RightFoot`, `Head`). Vérifier d'abord avec `grep -n tracked_joint_positions_m backend/vrm_export.py`.

---

## 5. Point 3 — Prises naturelles par contacts (plus d'objet « collé » au poignet)

### 5.1 Principe
1. **Avant génération** (backend) : une *synthèse de prise* calcule où et comment la main doit arriver sur l'objet.
2. **Pendant la génération** : la prise est envoyée à Kimodo en contrainte `end_effector` **avec `rotation_quat`**, à la frame de contact. Une pré-prise (10 cm en arrière le long de la direction d'approche) est posée 8 frames avant.
3. **Au rendu** (frontend) : les doigts se ferment **jusqu'au contact** avec la boîte de l'objet. À la frame de contact, on **capture la transformation relative** `T_obj_in_hand = inverse(T_hand) * T_obj_world`. Ensuite, l'objet suit la main **avec cette transformation figée** : il ne saute pas dans la paume, c'est la main qui l'a attrapé là où il était.

### 5.2 Synthèse de prise (`backend/grasp/synthesis.py`)
```python
from __future__ import annotations
import math
from typing import List, Literal, Optional
import numpy as np
from pydantic import BaseModel, Field

class GraspPlan(BaseModel):
    object_id: str
    hand: Literal["left", "right"]
    grip_family: str
    wrist_position: List[float]          # world target for the wrist joint
    wrist_rotation_quat: List[float]     # world [x,y,z,w] of the hand
    pregrasp_position: List[float]       # 10 cm back along approach
    approach_dir: List[float]            # unit world vector (hand moves along it)
    contact_points: List[List[float]]    # world points for thumb / index (/palm)
    pelvis_height: float                 # 0.96 standing, ~0.50 floor
    finger_profile: str                  # "pinch" | "handle_hook" | "power_wrap" ...

def _quat_from_basis(x: np.ndarray, y: np.ndarray, z: np.ndarray) -> List[float]:
    m = np.stack([x, y, z], axis=1)
    from scipy.spatial.transform import Rotation as R
    return [float(v) for v in R.from_matrix(m).as_quat()]

def synthesize_grasp(obj, avatar_xz: tuple[float, float], hand: str = "right") -> GraspPlan:
    """obj: SceneObjectState. Deterministic, geometry-driven grasp for any family."""
    ox, oy, oz = obj.position
    w, h, d = obj.dimensions_m
    fam = obj.geometric_family.lower()
    to_obj = np.array([ox - avatar_xz[0], 0.0, oz - avatar_xz[1]])
    to_obj /= max(np.linalg.norm(to_obj), 1e-6)

    if "thin" in fam or "sheet" in fam:
        # Top-down pinch: palm faces down, fingers point along approach, thumb/index on the near edge.
        approach = np.array([0.0, -1.0, 0.0])
        top = oy + max(h, 0.002)
        contact_mid = np.array([ox, top, oz]) - to_obj * (min(w, d) * 0.35)
        wrist = contact_mid - to_obj * 0.075 + np.array([0, 0.035, 0])
        distal = to_obj                     # fingers forward
        palm_normal = np.array([0, -1.0, 0])
        radial = np.cross(palm_normal, distal) * (1 if hand == "right" else -1)
        contacts = [list(contact_mid + radial * 0.01), list(contact_mid - radial * 0.01)]
        profile, pelvis = "pinch", (0.50 if oy < 0.45 else 0.96)
    elif "handle" in fam:
        approach = to_obj
        contact_mid = np.array([ox + 0.06, oy + h * 0.5, oz])   # handle on +X side (convention)
        wrist = contact_mid - to_obj * 0.08
        distal, palm_normal = np.array([0, 0, -1.0]), -to_obj
        radial = np.array([0, 1.0, 0])
        contacts = [list(contact_mid)]
        profile, pelvis = "handle_hook", 0.96
    else:  # power wrap / box
        approach = to_obj
        contact_mid = np.array([ox, oy + h * 0.5, oz]) - to_obj * (d * 0.5)
        wrist = contact_mid - to_obj * 0.06
        distal, palm_normal = to_obj, np.cross(np.array([0, 1.0, 0]), to_obj)
        radial = np.array([0, 1.0, 0])
        contacts = [list(contact_mid)]
        profile, pelvis = "power_wrap", (0.55 if oy < 0.45 else 0.96)

    # VRM right hand local basis: +X(-distal), -Y palm normal, +Z radial  -> build world rotation
    x_axis = -distal if hand == "right" else distal
    y_axis = -palm_normal
    z_axis = np.cross(x_axis, y_axis)
    q = _quat_from_basis(x_axis / np.linalg.norm(x_axis), y_axis / np.linalg.norm(y_axis), z_axis / np.linalg.norm(z_axis))
    return GraspPlan(
        object_id=obj.id, hand=hand, grip_family=profile,
        wrist_position=[round(float(v), 4) for v in wrist],
        wrist_rotation_quat=[round(v, 6) for v in q],
        pregrasp_position=[round(float(v), 4) for v in (wrist - approach * 0.10)],
        approach_dir=[round(float(v), 4) for v in approach],
        contact_points=[[round(float(c), 4) for c in p] for p in contacts],
        pelvis_height=pelvis, finger_profile=profile,
    )
```
**Intégration** dans `compile_symbolic_plan_to_kimodo` (branche `grasp`, de façon additive) :
- Appeler `synthesize_grasp(obj, (cur_x, cur_z), hand)`.
- Poser un end-effector à `mid_f` avec `position=wrist_position`, `rotation_quat=wrist_rotation_quat`, `pelvis_pos=[cur_x, pelvis_height, cur_z]`.
- Poser un end-effector de pré-prise à `mid_f - 8`.
- Ajouter `grasp_plan` (dict) dans `InteractionEventSpec` via un nouveau champ optionnel `grasp_plan: Optional[Dict[str, Any]] = None` (backend `schemas.py` et frontend `types.ts`).
- **Vérifier** dans `ik_adapter.py` que `rotation_quat` est bien transmis à `solve_two_bone_ik(end_world_rot=...)`. Sinon, le brancher : `end_world_rot = quat_xyzw_to_mat(ee.rotation_quat)`.
- Test d'acceptation : `compile_constraints_to_kimodo` réussit, et la FK du poignet est à moins d'1 cm de `wrist_position` pour un billet au sol (`y=0.015`) avec `pelvis_height=0.50`.

### 5.3 Frontend `graspContactSolver.ts`
```ts
import * as THREE from "three";
import { VRM, VRMHumanBoneName } from "@pixiv/three-vrm";

export interface HeldAttachment {
  objectId: string;
  hand: "left" | "right";
  contactFrame: number;
  objInHand: THREE.Matrix4;      // captured once at contact frame
}

/** Deterministic & seek-safe: recompute the capture from the contact frame pose, never from the previous frame. */
export class GraspContactSolver {
  private cache = new Map<string, HeldAttachment>(); // key = `${motionId}:${objectId}:${contactFrame}`

  captureAtContact(
    key: string, vrm: VRM, hand: "left" | "right", objWorld: THREE.Object3D, contactFrame: number,
  ): HeldAttachment {
    const cached = this.cache.get(key);
    if (cached) return cached;
    const handNode = vrm.humanoid.getNormalizedBoneNode(
      hand === "right" ? VRMHumanBoneName.RightHand : VRMHumanBoneName.LeftHand,
    )!;
    handNode.updateWorldMatrix(true, false);
    objWorld.updateWorldMatrix(true, false);
    const objInHand = new THREE.Matrix4().copy(handNode.matrixWorld).invert().multiply(objWorld.matrixWorld);
    const att = { objectId: objWorld.name, hand, contactFrame, objInHand };
    this.cache.set(key, att);
    return att;
  }

  applyHeld(att: HeldAttachment, vrm: VRM, objWorld: THREE.Object3D): void {
    const handNode = vrm.humanoid.getNormalizedBoneNode(
      att.hand === "right" ? VRMHumanBoneName.RightHand : VRMHumanBoneName.LeftHand,
    )!;
    handNode.updateWorldMatrix(true, false);
    const m = new THREE.Matrix4().copy(handNode.matrixWorld).multiply(att.objInHand);
    m.decompose(objWorld.position, objWorld.quaternion, new THREE.Vector3());
  }
}
```
**Point clé du déterminisme** : le timeline est scrubbable, donc la capture ne peut pas dépendre de l'ordre de lecture. Au premier `seekToFrame(f ≥ contactFrame)`, le solveur doit :
1. évaluer la pose de la frame `contactFrame` (`retargeter.applyFrame(slot, contactFrame)` puis l'IK de prise) ;
2. faire la capture ;
3. ré-évaluer la frame `f`.

Le résultat est mis en cache par clé.

**Fermeture des doigts au contact** : réutiliser `adaptHandFingersToObjectSurface(...)` de `specializedSolvers.ts` avec un `InteractableObjectProfile` dérivé des dimensions (`adaptObjectProfileToDimensions`). Le poids de fermeture monte de 0 à 1 sur `[contactFrame-6, contactFrame]`. Si `maxPhalangePenetrationM > 0.004`, réduire la flexion de la phalange fautive (c'est déjà le rôle de `adaptedProfile`).

**Remplacement** : dans `interactionController.ts` section `3b`, remplacer l'appel à `computeGenericHeldObjectTransform` par `GraspContactSolver` lorsque `ev.grasp_plan` est présent. Garder l'ancien chemin en fallback si `grasp_plan` est absent (anciens JSON).

### 5.4 Critères d'acceptation (Playwright, `tests/test_grasp_contact.mjs`)
Sur `planned_banknote_10s.json` (ou un nouveau JSON généré avec `grasp_plan`) :
- Entre `contactFrame` et `release.start_frame`, la distance **entre le centre de l'objet et le point de contact pouce-index** est `≤ 2 cm`.
- **Aucun saut** : déplacement de l'objet entre `contactFrame-1` et `contactFrame` `≤ 1 cm`.
- Pénétration doigts ↔ objet `≤ 4 mm`.
- Le résultat est identique (`< 1 mm`) pour la séquence de seek `A→B→A` (déterminisme).

---

## 6. Point 4 — Physique objet ↔ corps (Rapier)

### 6.1 `frontend/src/propPhysics.ts`
- Créer, pour chaque objet générique (y compris spawné par `viewer.ts`), un collider **cuboïde** aux dimensions de l'objet, dans le groupe `CG_DYNAMIC_PROP`, filtré contre `CG_AVATAR_A | CG_ENVIRONMENT`.
- **États** : `resting` (fixe), `held` (cinématique, suit `GraspContactSolver`), `falling` (dynamique après un lâcher hors poche), `stowed` (désactivé, invisible).
- **Résolution de pénétration quand l'objet est tenu** : après `applyHeld`, interroger `physicsWorld.contactPairsWith(propCollider)` contre les capsules du corps (sauf celles des doigts et de la main qui tient). Pour chaque contact avec profondeur > 2 mm, déplacer **l'objet** (pas le corps) le long de la normale. Si la correction dépasse 3 cm, **déplacer la main** à la place via un léger ajustement IK (poids 0,5).
- **Chute déterministe** : au premier accès à une frame après le lâcher, pré-simuler la chute depuis `release.start_frame` jusqu'au repos (pas de 1/60 s, au maximum 120 pas) dans un **monde Rapier dédié** (sol + meubles + objet). Stocker la trajectoire `Map<frame, {pos, quat}>`. Lire ensuite la trajectoire par frame : c'est seek-invariant.

```ts
export function precomputeDropTrajectory(
  RAPIER: typeof import("@dimforge/rapier3d-compat"),
  start: { pos: THREE.Vector3; quat: THREE.Quaternion; linvel: THREE.Vector3 },
  halfExtents: THREE.Vector3,
  staticBoxes: Array<{ center: THREE.Vector3; half: THREE.Vector3 }>,
  frames: number,
): Array<{ pos: THREE.Vector3; quat: THREE.Quaternion }> {
  const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
  world.createCollider(RAPIER.ColliderDesc.cuboid(20, 0.05, 20).setTranslation(0, -0.05, 0));
  for (const b of staticBoxes) {
    world.createCollider(RAPIER.ColliderDesc.cuboid(b.half.x, b.half.y, b.half.z)
      .setTranslation(b.center.x, b.center.y, b.center.z));
  }
  const body = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic()
    .setTranslation(start.pos.x, start.pos.y, start.pos.z)
    .setRotation({ x: start.quat.x, y: start.quat.y, z: start.quat.z, w: start.quat.w })
    .setLinvel(start.linvel.x, start.linvel.y, start.linvel.z));
  world.createCollider(RAPIER.ColliderDesc.cuboid(halfExtents.x, halfExtents.y, halfExtents.z)
    .setFriction(0.8).setRestitution(0.05), body);
  const out: Array<{ pos: THREE.Vector3; quat: THREE.Quaternion }> = [];
  for (let f = 0; f < frames; f++) {
    world.step(); world.step();   // 2 x 1/60 s per 30 FPS frame
    const t = body.translation(), r = body.rotation();
    out.push({ pos: new THREE.Vector3(t.x, t.y, t.z), quat: new THREE.Quaternion(r.x, r.y, r.z, r.w) });
  }
  world.free();
  return out;
}
```

### 6.2 Télémétrie et audit
- Ajouter dans `FrameTelemetry` : `heldObjectPenetrationMm?: number`, `fingerObjectPenetrationMm?: number`, `propStates?: Record<string, "resting"|"held"|"falling"|"stowed">`.
- `preview_frames` renvoie cette télémétrie à l'agent. Une pénétration > 8 mm est une issue `error` `PROP_BODY_PENETRATION`.

---

## 7. Point 5 — Mode API piloté par l'agent

### 7.1 Endpoints (`backend/agent/api.py`, monté dans `serve_studio.py` **et** utilisable seul)
| Méthode | Chemin | Rôle |
|---|---|---|
| `POST` | `/api/v1/agent/scenario` | Body `ScenarioSpec` → `{scenario_id, status:"queued"}` (202) |
| `GET` | `/api/v1/agent/scenario/{id}` | État complet : phases, versions, sélection, scores, résumé de l'agent, URL du JSON final |
| `GET` | `/api/v1/agent/scenario/{id}/events` | **SSE** : `phase_started`, `version_generated`, `tool_call`, `phase_approved`, `scenario_done`, `error` |
| `GET` | `/api/v1/agent/scenario/{id}/motion` | `vrm_json` final assemblé (ou 409 si pas fini) |
| `GET` | `/api/v1/agent/scenario/{id}/phases/{k}/versions/{v}/motion` | `vrm_json` d'une version |
| `GET` | `/api/v1/agent/scenario/{id}/artifacts/{artifact_id}` | PNG de preview |
| `GET` | `/api/v1/agent/scenario/{id}/audit-log` | Journal complet (tours LLM, appels d'outils, jobs) en JSON |
| `POST` | `/api/v1/agent/scenario/{id}/cancel` | Annulation |
| `GET` | `/api/v1/agent/scenarios?limit=50` | Liste |

- **Auth** : header `Authorization: Bearer <AGENT_API_KEY>`. La clé est lue dans `.env` (`AGENT_API_KEY`). Les requêtes loopback sans header sont autorisées, comme pour le proxy existant.
- **Webhook** : si `webhook_url` est donné, envoyer un POST JSON à chaque `phase_approved` et à `scenario_done`. Header `X-Agent-Signature: sha256=<HMAC(AGENT_WEBHOOK_SECRET, body)>`. 3 tentatives avec backoff (1 s, 4 s, 10 s).
- **Priorité des contraintes** : les `ConstraintSpec` sont dures. Le LLM ne peut pas les contredire (vérifié par la politique `edit_constraints` et par un contrôle final : waypoint `goto` à ±0,15 m et ±3 frames).

### 7.2 Exemple d'appel
```bash
curl -s -X POST http://127.0.0.1:5192/api/v1/agent/scenario \
  -H 'Content-Type: application/json' \
  -d '{
    "instruction": "Il marche en contournant la table, ramasse le billet, le met dans sa poche et repart vers le lit",
    "duration_sec": 10,
    "avatar": {"position": [0, 0, 1.5], "yaw": 3.14159},
    "objects": null,
    "constraints": [
      {"type": "reach", "target": "banknote", "hand": "right", "time_sec": [3.5, 4.5]},
      {"type": "goto", "position": [1.2, 0, 0.6], "by_time_sec": 10},
      {"type": "avoid", "objects": ["desk", "chair"]}
    ],
    "quality": "fast",
    "best_of_n": 2
  }'
```
Remarque : le billet doit être présent dans `objects`. Si `objects` vaut `null`, utiliser `default_studio_objects()`. Il faut alors l'ajouter explicitement, sinon on obtient une erreur 422 `unknown target banknote`.

### 7.3 Exécution
- `POST` insère le scénario (`status=queued`) en base et rend la main immédiatement.
- Le **worker** (`scripts/agent_worker.py`) interroge la table `scenarios` toutes les secondes (`status='queued'`, verrou par `UPDATE ... WHERE status='queued' RETURNING id` avec SQLite ≥ 3.35) et exécute `runner.run_scenario(id)`.
- En local sans Docker : `serve_studio.py --with-agent-worker` lance le worker dans une tâche asyncio.

---

## 8. Base SQLite d'audit + sandbox Docker

### 8.1 Schéma (`backend/agent/db.py`, migration `001_init`)
```sql
PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;

CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS scenarios (
  id TEXT PRIMARY KEY,                     -- "scn_" + 12 hex
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','planning','running','done','best_effort','failed','cancelled')),
  spec_json TEXT NOT NULL,                 -- ScenarioSpec
  phase_plan_json TEXT,                    -- PhasePlan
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
  parent_version INTEGER,                  -- version it was derived from (edit lineage)
  created_at TEXT NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('initial','best_of_n','agent_edit','agent_reseed')),
  patch_json TEXT,                         -- ConstraintPatch applied (agent_edit)
  kimodo_request_json TEXT NOT NULL,
  seed INTEGER NOT NULL,
  modal_job_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('draft','generating','ready','failed')),
  motion_path TEXT,                        -- data/scenarios/<id>/phase_<k>_v<v>.json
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
  request_messages_json TEXT NOT NULL,     -- images replaced by artifact ids (no base64 in DB)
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
  id TEXT PRIMARY KEY,                     -- "art_" + 12 hex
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
  tag TEXT NOT NULL,                       -- e.g. "pickup_floor_pinch"
  source_scenario_id TEXT,
  source_phase_idx INTEGER,
  source_version INTEGER,
  motion_path TEXT NOT NULL,
  score REAL NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tool_calls_scn ON tool_calls(scenario_id, id);
CREATE INDEX IF NOT EXISTS idx_events_scn ON events(scenario_id, id);
CREATE INDEX IF NOT EXISTS idx_scenarios_status ON scenarios(status, created_at);
```
Règles :
- **Append-only** pour `llm_turns`, `tool_calls` et `events` : aucun `UPDATE` ni `DELETE` dans le code. Ajouter un test qui le vérifie (grep du code source).
- Les gros contenus (`vrm_json`, PNG) sont stockés en **fichiers** sous `data/scenarios/<id>/`. La base ne garde que les chemins.
- Une seule classe `AgentDB` avec des méthodes typées (`create_scenario`, `claim_next_queued`, `add_phase_version`, `log_tool_call`, `log_llm_turn`, `emit_event`, `get_audit_log`…). Utiliser `sqlite3` de la stdlib, **une connexion par thread**, `check_same_thread=False` interdit.
- `data/` est ajouté à `.gitignore`.

### 8.2 Sandbox Docker
**Objectif** : l'agent tourne dans un conteneur qui **ne peut modifier que `data/`**, n'a pas de shell exposé au LLM, et ne voit pas les secrets inutiles.

`docker/agent/Dockerfile` :
```dockerfile
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    AGENT_DATA_DIR=/data

RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates gnupg \
 && curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
 && apt-get install -y --no-install-recommends nodejs \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements-agent.txt /app/requirements-agent.txt
RUN pip install --no-cache-dir -r /app/requirements-agent.txt

# Playwright + Chromium for preview_frames
RUN npm init -y >/dev/null && npm install playwright@1.49.0 \
 && npx playwright install --with-deps chromium

# Code is mounted read-only at runtime (see compose); copy only for standalone builds
COPY backend /app/backend
COPY scripts/agent_worker.py scripts/agent_preview.mjs scripts/serve_studio.py /app/scripts/
COPY frontend/dist /app/frontend/dist

RUN useradd -m -u 10001 agent && mkdir -p /data && chown agent:agent /data
USER agent

CMD ["python", "scripts/agent_worker.py"]
```

`requirements-agent.txt` (nouveau fichier, versions identiques à celles du `.venv` actuel : vérifier avec `./.venv/bin/pip freeze`) : `fastapi`, `uvicorn`, `httpx`, `pydantic`, `numpy`, `scipy`, `sse-starlette`.

`docker-compose.yml` :
```yaml
services:
  agent-api:
    build: { context: ., dockerfile: docker/agent/Dockerfile }
    command: ["python", "scripts/serve_studio.py", "--host", "0.0.0.0", "--port", "5192"]
    ports: ["127.0.0.1:5192:5192"]
    env_file: .env
    environment:
      AGENT_DATA_DIR: /data
    volumes:
      - ./data:/data
      - ./.local/api_token.txt:/run/secrets/modal_token:ro
    read_only: true
    tmpfs: ["/tmp"]

  agent-worker:
    build: { context: ., dockerfile: docker/agent/Dockerfile }
    command: ["python", "scripts/agent_worker.py"]
    env_file: .env
    environment:
      AGENT_DATA_DIR: /data
      MODAL_TOKEN_FILE: /run/secrets/modal_token
      PREVIEW_BASE_URL: http://agent-api:5192
    volumes:
      - ./data:/data
      - ./.local/api_token.txt:/run/secrets/modal_token:ro
    read_only: true
    tmpfs: ["/tmp"]
    cap_drop: ["ALL"]
    security_opt: ["no-new-privileges:true"]
    depends_on: [agent-api]
```
- `serve_studio.py::get_local_api_token()` doit aussi lire `MODAL_TOKEN_FILE` s'il est défini (ajout rétro-compatible).
- **Réseau** : le worker a besoin de sortir vers l'API LLM et vers Modal. Documenter dans `docs/specs/DECISIONS.md` qu'une liste blanche d'egress peut être ajoutée plus tard via un proxy (hors périmètre).
- **Commandes** : `docker compose build && docker compose up -d`, puis `curl` de la section 7.2.

---

## 9. Point 6 — Améliorations complémentaires (à implémenter après le cœur)

| Amélioration | Où | Détail |
|---|---|---|
| **Bibliothèque de mouvements** | `motion_library` + `phase_store.py` | Après approbation d'une phase avec un score ≥ 85, l'enregistrer sous un tag (`pickup_floor_pinch`, `walk_around_obstacle`…). Au planning, si un tag correspond, l'utiliser comme **amorce** (prefix keyframes) |
| **Ancrage des pieds** | `frontend/src/footLock.ts` | Pendant les frames où `foot_contacts > 0.5`, verrouiller la position monde du pied (IK jambe 2 os) pour supprimer le glissement résiduel |
| **Regard vers l'objet** | `frontend/src/lookAt.ts` | Tête et cou orientés vers la `target_position` de l'événement actif (poids 0 → 0,7, limites ±60° yaw, ±35° pitch) ; utiliser `vrm.lookAt` si disponible |
| **Export** | `scripts/export_glb.mjs` | Export GLB animé (VRM + objet) via `GLTFExporter`, pour réutiliser ailleurs |
| **Timeline phases** | `frontend/src/agentTimeline.ts` | `viewer.html?scenario=<id>` : barre segmentée par phase (couleur selon le statut), clic = seek au début de phase, panneau latéral listant les appels d'outils (lecture seule) |

### 9.1 Fakes pour les tests (obligatoires)
```python
# tests/agent_fakes.py
class FakeGenerator:
    """Returns a deterministic synthetic vrm_json (straight walk / crouch) without Modal."""
    async def generate(self, kimodo_req: dict, seed: int) -> tuple[dict, float]: ...

class FakeLLM:
    """Replays a scripted list of assistant messages (with tool_calls)."""
    def __init__(self, script: list[dict]): self.script, self.i = script, 0
    async def __call__(self, messages, tools):
        msg = self.script[min(self.i, len(self.script) - 1)]; self.i += 1; return msg

class FakePreview:
    async def render(self, motion_path: str, frames: list[int], cameras: list[str]) -> list[dict]:
        return [{"frame": f, "camera": c, "png_path": "/tmp/fake.png", "telemetry": {}} for f in frames for c in cameras]
```
`runner.run_scenario` doit accepter ces dépendances par injection (`AgentServices(generator, llm, preview)`).

---

## 10. Tickets (ordre obligatoire)

| # | Titre | Fichiers | Critères d'acceptation |
|---|---|---|---|
| **T1** | Config + SQLite | `backend/agent/{__init__,config,db}.py`, `.gitignore` | `tests/test_agent_db.py` : migration idempotente, création scénario, `claim_next_queued` atomique (2 threads → 1 seul gagnant), tables append-only sans `UPDATE`/`DELETE` dans le code |
| **T2** | Modèles + découpage en phases | `backend/agent/{models,phase_planner}.py`, `PlanRequest.initial_held_objects` | `tests/test_agent_phases.py` : l'exemple billet donne 4 phases (3.4), somme = 10 s ±0,2 ; `reach time_sec` respecté ; `avoid` ajoute des obstacles |
| **T3** | Générateur + versions + best-of-N + assemblage | `backend/agent/{generator,phase_store}.py` | Avec `FakeGenerator` : N versions créées, meilleure sélectionnée, préfixe de 8 frames appliqué à la phase suivante, `stitch` donne le bon nombre de frames |
| **T4** | `inspect_pose` + `measure_contacts` | `backend/agent/{pose_inspect,contacts}.py`, éventuellement `vrm_export.py` | Quaternion de 110° autour de l'axe avant-bras → `twist ≈ 110°`, `swing ≈ 0` ; 60° autour de Z → `twist ≈ 0`, `swing ≈ 60` (±1°) ; pénétration bureau détectée |
| **T5** | Preview headless | `scripts/agent_preview.mjs`, `backend/agent/preview.py`, `viewer.ts` (`setCamera(preset)`, `getTelemetry()`) | `preview.render(...)` produit des PNG non vides pour 2 frames × 2 caméras sur `planned_banknote_10s.json` ; durée < 20 s |
| **T6** | Registre d'outils + LLM vision | `backend/agent/{tools,llm,prompts}.py` | Arguments invalides → `rejected` journalisé ; patch hors bornes → `PermissionError` ; `openai_tool_schemas()` contient exactement les 9 outils |
| **T7** | Boucle agent + worker | `backend/agent/runner.py`, `scripts/agent_worker.py` | `tests/test_agent_runner.py` avec `FakeLLM` scripté (`get_phase_report` → `edit_constraints` → `regenerate_phase` → `approve_phase`) : scénario `done`, toutes les étapes en base, quotas respectés |
| **T8** | API + SSE + timeline viewer | `backend/agent/api.py`, `serve_studio.py`, `frontend/src/agentTimeline.ts`, `viewer.ts` | `tests/test_agent_api.py` (TestClient) : POST 202, GET état, `audit-log` complet, 401 sans clé hors loopback ; `viewer.html?scenario=<id>` charge le JSON final |
| **T9** | Synthèse de prise backend | `backend/grasp/synthesis.py`, `action_planner.py` (branche grasp), `schemas.py` (`grasp_plan`), `ik_adapter.py` (rotation) | `tests/test_grasp_synthesis.py` : billet au sol → FK poignet < 1 cm de `wrist_position`, rotation < 10° ; tasse sur bureau compilable |
| **T10** | Prise par contacts frontend | `frontend/src/graspContactSolver.ts`, `interactionController.ts`, `types.ts` | `tests/test_grasp_contact.mjs` (5.4) |
| **T11** | Physique objets | `frontend/src/propPhysics.ts`, `interactionController.ts`, `types.ts` | Objet tenu : pénétration corps ≤ 8 mm ; lâcher sur la table : l'objet finit au repos sur la surface (±1 cm) ; seek `A→B→A` identique |
| **T12** | Docker | `docker/agent/Dockerfile`, `docker-compose.yml`, `requirements-agent.txt`, `serve_studio.py` (`MODAL_TOKEN_FILE`) | `docker compose build` OK ; dans le worker, `touch /app/x` échoue (lecture seule) et `touch /data/x` réussit ; un scénario de bout en bout passe en `done` |
| **T13** | Améliorations complémentaires | `footLock.ts`, `lookAt.ts`, `motion_library`, `export_glb.mjs` | Glissement des pieds réduit d'au moins 50 % sur le JSON billet ; la tête suit le billet pendant la prise |
| **T14** | Test réel de bout en bout | — | Vrai LLM + Modal : scénario billet de la section 7.2 → `done` ou `best_effort`, journal consultable via `/audit-log`, rendu correct dans `viewer.html?scenario=<id>` |

---

## 11. Définition de « terminé »
- Tous les tickets T1 à T14 sont commités, et les commandes de la règle 0.5 passent.
- Un appel `POST /api/v1/agent/scenario` produit, sans intervention humaine :
  - les phases versionnées en base ;
  - le journal complet (tours LLM, appels d'outils, jobs, previews) ;
  - un `vrm_json` final dans lequel le billet est saisi sans saut ni pénétration, rangé ou lâché de façon physique, avec les poignets sous 35° de torsion et zéro collision avec les meubles.
- `GET /api/v1/agent/scenario/{id}/audit-log` permet de reconstituer **chaque** décision de l'agent (quoi, pourquoi, avec quel résultat).
