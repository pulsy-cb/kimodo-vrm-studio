# Kimodo VRM Studio — NVIDIA L4 Cloud Motion & 3D VRM Physics Workbench

Plateforme **End-to-End** de génération de mouvements 3D humains par diffusion (**NVIDIA Kimodo** `nv-tlabs/kimodo`, commit `e1c219c99b4b94ba48be1fb6a1cbc64ecee4c954`) sur GPU **NVIDIA L4 (24 Go VRAM)** via **Modal**, couplée à un studio Web interactif **Three.js (`r180`) + `@pixiv/three-vrm` (`3.5.5`) + `@dimforge/rapier3d-compat`**.

---

## 1. Architecture Technique

```
kimodo-vrm-studio/
├── backend/
│   ├── modal_app.py        # Application Modal L4 + FastAPI (/health, /docs, /redoc, /api/v1/jobs/*)
│   ├── schemas.py          # Schémas Pydantic v2 stricts (validation FPS=30, durées, quaternions unitaires)
│   ├── soma77_data.py      # Squelettes exacts SOMA77 (77 os) et SMPLX22 (22 os) + rest poses
│   ├── ik_adapter.py       # Solveur FK & IK analytique 2-os SOMA77 -> contraintes natives Kimodo
│   └── vrm_export.py       # Export BVH standard_tpose, audit FK BVH-vs-NPZ (< 10 µm), export vrm_json
├── frontend/
│   ├── index.html          # Interface technique du studio 3D
│   ├── public/
│   │   ├── models/         # VRM1_Constraint_Twist_Sample.vrm & Seed-san.vrm (redistribuables, morphologies distinctes)
│   │   └── test_outputs/   # Les 6 scénarios générés sur GPU L4 (.bvh, .npz, .json + scenarios_manifest.json)
│   └── src/
│       ├── main.ts                      # Scène Three.js, OrbitControls, TransformControls, Timeline, UI V2 & API Cloud
│       ├── sceneProps.ts                # Mobilier métrique exact + objets V2 (Mug, Gamepad, Sheet, DeskButton) + Rapier3D
│       ├── avatarInteractionProfile.ts  # Calibration morphologique par avatar (15 phalanges, VRM0/1, os optionnels)
│       ├── interactableObjectProfile.ts # Profils d'objets déclaratifs v2.0.0, MeshBVH/OBB, extensibilité 3 niveaux
│       ├── interactionStateMachine.ts   # Automate 8 états (FSM) & autorité unique de transformation (0 saut, 0 air-lerp)
│       ├── specializedSolvers.ts        # Solveurs V2 (15 phalanges, Gamepad 2 mains, échange A->B, bouton, frappe 10 zones)
│       ├── collisionSystem.ts           # Rig articulé 16-os Rapier3D, KinematicCharacterController, audit SkinnedMesh
│       ├── handGripSystem.ts            # Base anatomique des paumes, décomposition Swing-Twist, pronation avant-bras
│       ├── retargeter.ts                # KimodoVRMRetargeter (vrm_json + parseur .BVH direct, 1 ou 2 avatars)
│       └── interactionController.ts     # Orchestrateur IK VRM, GrabManager & intégration des 16 modes d'interaction V2
├── docs/
│   ├── collision-system.md              # Documentation technique du moteur de collision articulé Rapier3D + VRM
│   ├── hand-interaction-system.md       # Documentation biomécanique des mains, poignets, avant-bras & saisies d'objets
│   ├── interaction-v2-validation.md     # Rapport de validation V2 (13 sections, 10 étapes, preuves chiffrées & visuelles)
│   └── adding-an-interactable-object.md # Guide d'extensibilité à 3 niveaux (échelle, synthèse OBB/BVH, JSON & API)
├── scripts/
│   ├── fetch-vrm.mjs                # Téléchargement et audit SHA256/licence des avatars VRM 1.0 (VRM1 Sample & Seed-san)
│   ├── serve_studio.py              # Serveur loopback sécurisé (127.0.0.1:5192) + /api/v1/grasp/compute + proxy Modal
│   ├── generate_v2_contact_sheets.py# Génération des planches-contacts visuelles V2 (.local/interaction-v2/)
│   ├── start_public_tunnel.sh       # Démarrage autonome du serveur + tunnel Cloudflare (trycloudflare.com)
│   └── stop_public_tunnel.sh        # Arrêt propre scopé par fichiers PID (.local/*.pid)
└── tests/
    ├── test_backend_units.py            # Tests unitaires pytest (schémas, IK SOMA77, BVH/NPZ, /api/v1/grasp/compute)
    ├── test_collision_wasm.mjs          # Tests unitaires réels Rapier3D WASM (sans mock)
    ├── test_hand_grip.mjs               # Tests unitaires biomécaniques mains/poignets/saisies sur le vrai VRM (8/8)
    ├── test_interaction_v2_all_steps.mjs# Suite de validation E2E WebGL des 10 étapes d'interaction V2 & cas limites
    ├── run_all_scenarios.py             # Génération réelle et audit des 6 scénarios sur GPU Modal
    └── verify_frontend_playwright.mjs   # Vérification Playwright headless (6 scènes, collisions BEFORE/AFTER, captures)
```

---

## 2. Coordonnées Métriques de la Scène 3D

| Objet (`THREE.Object3D.name`) | Position Monde `(x, y, z)` | Détails Cinématiques & Physiques |
|---|---|---|
| `Desk` (Bureau) | `(0.0, 0.0, -1.2)` | Plateau supérieur à `y = 0.75m`, collider fixe Rapier3D |
| `Laptop` (Ordinateur portable) | `(0.0, 0.76, -1.1)` | Cibles clavier : main gauche `(-0.12, 0.78, -1.05)`, main droite `(0.12, 0.78, -1.05)` |
| `Smartphone` | `(0.35, 0.76, -1.0)` | RigidBody cinématique Rapier3D + `GrabManager` (attachement `rightHand` + flexion doigts) |
| `Chair` (Chaise) | `(0.0, 0.0, -0.65)` | Surface d'assise à `y = 0.46m`, dossier `y = 0.72m`, 4 pieds séparés |
| `Bed` (Lit) | `(2.0, 0.0, 0.0)` | Surface du matelas à `y = 0.50m`, oreiller à `(2.0, 0.54, -0.72)`, tête de lit |

---

## 2.5 Système de Collision Personnage-Objets (Rapier3D + VRM)

Documentation complète : [`docs/collision-system.md`](docs/collision-system.md)

- **Colliders composites du mobilier** (`sceneProps.ts`) : plateau et 4 pieds séparés pour le bureau (espace libre sous le plateau pour les jambes), assise + dossier + 4 pieds pour la chaise, matelas + oreiller + tête de lit pour le lit, base + écran pour l'ordinateur portable, et `RigidBody` hybride `Dynamic`/`KinematicPositionBased` pour le smartphone.
- **Rig de collision articulé 16-os + `KinematicCharacterController`** (`collisionSystem.ts`) : capsules et sphères anatomiques calibrées sur le squelette VRM en pose de repos, couplées à une passe d'évitement racine (`computeColliderMovement`), une résolution IK 2-os tenant compte des obstacles (plateau du bureau, assise, matelas/oreiller, tête/oreille), un audit direct des sommets déformés `THREE.SkinnedMesh.getVertexPosition` et une dé-pénétration itérative bornée (`contactCollider`).
- **Contrôles UI & API programmatique** : cases à cocher `#chk-collision-enabled` (comparaison BEFORE/AFTER en temps réel), `#chk-debug-colliders` (wireframes des colliders Rapier3D) et `#chk-debug-hands` (trièdres anatomiques des paumes & points de saisie), encart `#collision-diagnostic-box`, et méthodes `window.__KIMODO_STUDIO__.setCollisionEnabled(bool)` / `setDebugColliders(bool)` / `setDebugHands(bool)`.

---

## 2.6 Système Biomécanique des Mains, Poignets & Saisie d'Objets

Documentation complète : [`docs/hand-interaction-system.md`](docs/hand-interaction-system.md)

- **Base anatomique orthonormée des paumes** (`computeAnatomicalPalmBasis`) : dérivée dynamiquement des positions réelles au repos des articulations enfants (`IndexProximal`, `MiddleProximal`, `LittleProximal`, `ThumbMetacarpal`, `MiddleDistal`) avec axe de flexion des doigts invariant au signe ($\hat{a}_{\text{flex}} = \hat{d} \times \hat{n}$).
- **Décomposition Swing-Twist & Pronation/Supination de l'avant-bras** (`decomposeAndClampWristRotation`) : absorbe $\ge 82\,\%$ de la torsion axiale dans `LowerArm` (déplacement spatial du poignet `0.000 mm`), borne la torsion résiduelle du poignet à $\le 22^\circ$ (`Test 4` réduit de `171.87°` à **`8.71°`**, `Test 5` réduit de `41.19°` à **`1.16°`**) et borne la flexion/déviation dans un cône elliptique anatomique.
- **Berceau palmaire du smartphone & frappe clavier** : ancrage du smartphone dans `gripCenterLocal` avec écran aligné vers l'oreille (`7.61°` à `f115` contre `93.52°` avant), transition $C^0/C^1$ sans saut, et frappe clavier à plat (`7.1°–7.6°`) sans croisement gauche/droite.

---

## 3. Commandes d'Exécution

### Tests unitaires Backend, Rapier3D WASM & Biomécanique des Mains VRM
```bash
./.venv/bin/pytest tests/test_backend_units.py -v
node tests/test_collision_wasm.mjs
node tests/test_hand_grip.mjs
```

### Déploiement Modal GPU L4 & Génération des 6 Scénarios
```bash
./.venv/bin/modal deploy backend/modal_app.py
PYTHONPATH=. ./.venv/bin/python tests/run_all_scenarios.py
```

### Build Frontend & Lancement du Serveur + Tunnel Cloudflare
```bash
cd frontend && npm run build && cd ..
./scripts/start_public_tunnel.sh
```

### Arrêt propre du Serveur & Tunnel
```bash
./scripts/stop_public_tunnel.sh
```

## Using the interaction solver from another studio

See [docs/interaction-api.md](docs/interaction-api.md) (`InteractionSession`, `solveHandover`, library build `npm run build:lib`).
