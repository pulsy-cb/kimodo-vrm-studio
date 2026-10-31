# Guide d'Extensibilité — Ajouter un Nouvel Objet Interactif (`InteractableObjectProfile` v2.0.0)

Ce guide documente le système d'extensibilité à **3 niveaux** implémenté dans [`frontend/src/interactableObjectProfile.ts`](file:///home/azy/Musique/kimodo-vrm-studio/frontend/src/interactableObjectProfile.ts), [`frontend/src/specializedSolvers.ts`](file:///home/azy/Musique/kimodo-vrm-studio/frontend/src/specializedSolvers.ts) et l'endpoint backend [`POST /api/v1/grasp/compute`](file:///home/azy/Musique/kimodo-vrm-studio/backend/schemas.py#L508-L703).

---

## Architecture Découplée : Famille Géométrique vs Usage Fonctionnel

Chaque objet interactif est décrit par un profil déclaratif versionné (`schemaVersion: "2.0.0"`) qui sépare strictement :
1. **Sa géométrie physique (`geometricFamily` + `dimensionsM` + `isThinMesh`)** :
   - `box_slab` : pavé / dalle rectangulaire (`smartphone`, `smartphone_xl`, tablette, livre)
   - `cylinder_mug` : corps cylindrique avec ou sans anse latérale (`mug`, bouteille, verre)
   - `dual_grip_controller` : objet bimanuel à deux poignées (`gamepad`)
   - `thin_sheet` : objet mince ou maillage ouvert (`isThinMesh: true`, ex. `sheet` A4 de `1.8 mm` d'épaisseur) utilisant le solveur de surface bilatérale (`+Y` doigts / `-Y` pouce) sans dépendre d'une SDF volumique interne instable
   - `surface_button` : bouton ou interrupteur à course verticale (`desk_button`)
   - `keyboard_matrix` : matrice de frappe discrète à 10 zones (`laptop_keyboard`)
2. **Ses actions d'usage (`supportedActions` + `usageAnchors`)** :
   - `call_ear` : porter la face acoustique vers l'oreille du personnage (`head` frame)
   - `text_view` : orienter l'écran vers le regard devant le buste (`chest` frame)
   - `film_camera` : viser horizontalement à hauteur des yeux sans occulter l'objectif (`forbidden` zone)
   - `drink_handle` / `carry_body` : boire par l'anse ou transporter verticalement par le corps cylindrique
   - `play_two_hands` : manipulation bimanuelle coordonnée (`bimanual_avatar_a`)
   - `handover_transfer` : transfert inter-personnages (`Avatar A -> Avatar B`) avec double contact et bascule d'autorité sans saut (`0.000 mm / 0.00°`)
   - `press_button` / `type_discrete` : appui d'index ou frappe séquentielle à 10 doigts

---

## Niveau 1 — Adaptation Automatique d'Échelle et de Dimensions (Zéro Code)

Lorsqu'un objet appartient à une famille existante mais change de dimensions (ex. passage d'un smartphone `76×12×152 mm` à une phablette XL `96×15×178 mm`), appelez [`adaptObjectProfileToDimensions`](file:///home/azy/Musique/kimodo-vrm-studio/frontend/src/interactableObjectProfile.ts#L961-L1013) :

```ts
import { adaptObjectProfileToDimensions, BUILTIN_OBJECT_PROFILES } from "./interactableObjectProfile";

const phabletProfile = adaptObjectProfileToDimensions(
  BUILTIN_OBJECT_PROFILES.smartphone,
  [0.096, 0.015, 0.178], // [largeur_x, épaisseur_y, longueur_z] en mètres
  "smartphone_xl",
  "Phablette XL (96×15×178 mm)",
);
```

- Les positions locales des ancres (`localPosition`) et l'ouverture requise (`apertureSpanM`) sont automatiquement mises à l'échelle.
- Les angles de flexion de base (`baseFingerCurl`) sont automatiquement ouverts proportionnellement à l'augmentation de largeur (`-9.0 rad/m`), puis affinés par l'adaptation de surface sur les **15 phalanges** (`adaptHandFingersToObjectSurface`).
- Si la nouvelle dimension dépasse l'ouverture maximale de la main de l'avatar (`avatarProfile.rightHand.maxHandApertureM`), l'évaluateur rejette proprement la prise avec le code explicite `OBJECT_TOO_LARGE_FOR_HAND`.

---

## Niveau 2 — Synthèse Géométrique Automatique d'Ancres (`graspAnchors: []`)

Pour un nouvel objet dont on ne fournit que les dimensions (`dimensionsM`), la famille géométrique (`geometricFamily`) et l'action souhaitée (`defaultAction`), laissez `graspAnchors: []` vide :

- **Côté Frontend** : [`estimateCandidateGraspsFromGeometry`](file:///home/azy/Musique/kimodo-vrm-studio/frontend/src/interactableObjectProfile.ts#L1023-L1180) analyse les axes principaux de l'OBB / MeshBVH, détecte automatiquement si l'objet est mince (`isThinMesh || min(wx,wy,wz) <= 4mm`), génère et classe par score (`qualityScore`) des ancres candidates (`power_wrap`, `lateral_side`, `pinch`, `handle_hook`), et vérifie la portée du bras (`OUT_OF_REACH`) ainsi que l'ouverture de main (`OBJECT_TOO_LARGE_FOR_HAND`).
- **Côté Backend API** : envoyez une requête `POST /api/v1/grasp/compute` :

```bash
curl -s -X POST http://127.0.0.1:5192/api/v1/grasp/compute \
  -H "Content-Type: application/json" \
  -d '{
    "schema_version": "2.0.0",
    "object_id": "custom_tablet_mini",
    "geometric_family": "box_slab",
    "dimensions_m": [0.088, 0.011, 0.162],
    "is_thin_mesh": false,
    "action": "text_view",
    "hand_side": "right",
    "max_hand_aperture_m": 0.145,
    "arm_reach_m": 0.52,
    "shoulder_to_object_dist_m": 0.36
  }'
```

---

## Niveau 3 — Édition / Import de Profil Déclaratif JSON & `PluggableGraspGenerator`

### 1. Importer un profil JSON via l'UI ou `window.__KIMODO_STUDIO__`

Dans le panneau gauche (**Section 3 — Interactions V2, FSM & Extensibilité**) :
1. Cliquez sur **Exporter Profil JSON** pour inspecter un profil existant dans la zone de texte JSON.
2. Modifiez les ancres (`graspAnchors`), les zones interdites (`contactRegions`), ou collez un nouveau profil JSON complet, puis cliquez sur **Appliquer JSON** (ou appelez `window.__KIMODO_STUDIO__.importObjectProfileJson(jsonText)`).
3. Sélectionnez `Objet Personnalisé / Importé JSON (Niveaux 2 & 3)` dans le sélecteur de mode V2 pour visualiser immédiatement l'interaction et les 15 capsules de phalanges.

### 2. Brancher un Générateur Externe via `PluggableGraspGenerator`

L'architecture fournit l'interface [`PluggableGraspGenerator`](file:///home/azy/Musique/kimodo-vrm-studio/frontend/src/interactableObjectProfile.ts#L780-L810) enregistrable à chaud via `registerPluggableGraspGenerator(customGenerator)` :
- Par défaut, le générateur géométrique déterministe `HeuristicObbBvhGraspGenerator` (`id: "heuristic_obb_bvh_v2"`) est actif sans aucune dépendance à des poids appris externes.
- Tout planificateur externe futur respectant le contrat `computeCandidates(request): GraspCandidateEvaluation[]` peut être substitué sans modifier la machine d'états (`InteractionStateMachine`) ni les solveurs cinématiques (`specializedSolvers.ts`).
