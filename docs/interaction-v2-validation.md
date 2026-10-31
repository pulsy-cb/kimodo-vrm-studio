# Rapport d'Audit, Architecture V2 et Validation des Interactions Avatar–Objets

Ce document synthétise l'audit des causes racines, l'architecture modulaire V2 d'interactions personnage–objets, et les résultats mesurés des **10 étapes séquentielles de validation** sur **Kimodo VRM Studio**.

---

## 1. Audit Initial et Causes Racines Identifiées (Étape 1)

Avant toute modification, un audit instrumenté complet a été exécuté et enregistré dans [`.local/interaction-v2/step1_initial_audit_and_repro.json`](file:///home/azy/Musique/kimodo-vrm-studio/.local/interaction-v2/step1_initial_audit_and_repro.json) :

1. **Absence de séparation entre profil d'avatar, profil d'objet, machine d'état et solveur** :
   - Les cibles de préhension (`right_hand_phone`, `left_hand_kb`, `right_hand_kb`, `shared_object_transfer`) étaient des vecteurs 3D codés en dur dans `sceneProps.ts` et `collisionSystem.ts`.
   - Un seul avatar (`VRM1_Constraint_Twist_Sample.vrm`, `1.608 m`, `armLength = 0.4539 m`) était supporté, sans profil morphologique par avatar.
   - `Seed-san.vrm` (`1.560 m`, `armLength = 0.4150 m`, `palmWidth = 65.5 mm`, os optionnel `upperChest` absent) n'était pas pris en charge.
2. **Enroulement digital uniforme vs adaptation phalange par phalange** :
   - `SMARTPHONE_GRIP_PROFILE` appliquait des angles fixes sans requête géométrique `three-mesh-bvh` sur les 15 capsules phalangiennes (`proximal`, `intermediate`, `distal` × 5 doigts) ni compensation d'épaisseur sur les maillages fins (`sheet` `4 mm`).
3. **Glissement d'attachement dans l'air (`Test 6`)** :
   - Dans `interactionController.ts`, la feuille `sharedObjectMesh` utilisait un `lerp(targetPos, 0.3)` dès l'approche avant contact effectif, provoquant une dérive dans l'air et un saut lors du transfert.
4. **Pénétration résiduelle du maillage déformé `SkinnedMesh` sur `test3_lie_bed` (`103.8 mm -> 0.0 mm`)** :
   - Lors de l'assise au bord du lit (`Case A3`) et de l'allongement dorsal (`Case A4`), les sommets de la jupe/manteau et de la main gauche de `VRM1_Constraint_Twist_Sample.vrm` pénétraient dans `bed_mattress` (`y = 0.50 m`, `x = 1.45 m`) bien que les capsules Rapier fussent hors collision.
5. **Frappe clavier sinusoïdale générique** :
   - Le scénario `test5_keyboard_typing` utilisait une oscillation sinusoïdale continue sans sélection discrète de touche ni cycle frappe/relâchement/retour.

---

## 2. Architecture Modulaire V2 Implémentée (Section 4)

L'architecture V2 découple strictement quatre couches dans `frontend/src/` :

| Couche | Fichier source | Responsabilités |
|---|---|---|
| **1. `AvatarInteractionProfile`** | [`avatarInteractionProfile.ts`](file:///home/azy/Musique/kimodo-vrm-studio/frontend/src/avatarInteractionProfile.ts) | Calibration automatique à l'import VRM0/VRM1 (`totalHeightM`, `armLengthM`, `palmWidthM`, `fingerLengthM`, `maxHandApertureM`), bases palmaires gauche/droite, chaîne du pouce VRM0 (`metacarpal -> proximal -> distal`) vs VRM1, tolérance aux os optionnels absents (`upperChest`), 15 capsules de phalanges (`evaluateHandPhalangeCapsulesWorld`), offsets morphologiques surfaciques et persistance JSON des overrides utilisateur. |
| **2. `InteractableObjectProfile`** | [`interactableObjectProfile.ts`](file:///home/azy/Musique/kimodo-vrm-studio/frontend/src/interactableObjectProfile.ts) | Schéma déclaratif versionné (`2.0.0`) séparant `geometricFamily` (`box_like`, `cylinder_like`, `handle_object`, `thin_ planar_object`, `two_hand_controller`, `surface_button`, `keyboard_surface`) et `supportedActions` (`pick_up`, `hold_one_hand`, `hold_two_hands`, `use_at_ear`, `view_screen`, `film_camera`, `drink_from_handle`, `carry_body`, `handover_to_avatar`, `press_button`, `type_keys`, `place_down`), ancres locales, vecteurs d'approche, zones interdites (`camera_lens_zone`), BVH `three-mesh-bvh` + compensation bilatérale pour maillages fins (`isThinMesh`), et extensibilité à 3 niveaux (`adaptObjectProfileToDimensions`, `estimateCandidateGraspsFromGeometry`, import/export JSON + contrat `PluggableGraspGenerator`). |
| **3. `InteractionStateMachine`** | [`interactionStateMachine.ts`](file:///home/azy/Musique/kimodo-vrm-studio/frontend/src/interactionStateMachine.ts) | Machine d'état déterministe à 8 phases (`preparation`, `approach`, `pre_contact`, `contact_establishment`, `hold_or_use`, `release`, `retract`, `failed_or_cancelled`), propriétaire unique de transformation (`environment`, `avatar_a`, `avatar_b`, `bimanual_avatar_a`), zéro interpolation dans l'air avant contact, discontinuité `0.000 mm / 0.00°` à l'attachement/relâchement/transfert, et déterminisme complet au seek `A -> B -> A`. |
| **4. `SpecializedInteractionSolvers`** | [`specializedSolvers.ts`](file:///home/azy/Musique/kimodo-vrm-studio/frontend/src/specializedSolvers.ts) | Solveurs spécialisés par famille d'interaction : (1) fermeture phalange par phalange (`adaptHandFingersToObjectSurface` sur 15 phalanges) et préhension 1 main multi-usages (`solveSingleHandObjectInteraction`), (2) manipulation bimanuelle (`solveTwoHandGamepadInteraction`), (3) transfert inter-personnages (`solveInterAvatarSheetTransfer`), (4) appui bouton (`solveDeskButtonPressInteraction`) et frappe clavier discrète 10 zones (`solveDiscreteKeyboardTypingInteraction`), et (5) visualiseur 3D (`PhalangeAndAnchorDebugVisualizer`). |

Le contrat JSON est également exposé côté serveur via `POST /api/v1/grasp/compute` dans [`backend/schemas.py`](file:///home/azy/Musique/kimodo-vrm-studio/backend/schemas.py), [`backend/modal_app.py`](file:///home/azy/Musique/kimodo-vrm-studio/backend/modal_app.py) et [`scripts/serve_studio.py`](file:///home/azy/Musique/kimodo-vrm-studio/scripts/serve_studio.py).

---

## 3. Résultats des 10 Étapes Séquentielles de Validation (Section 12)

Les métriques détaillées sont enregistrées dans [`.local/interaction-v2/all_steps_report.json`](file:///home/azy/Musique/kimodo-vrm-studio/.local/interaction-v2/all_steps_report.json) et [`.local/interaction-v2/acceptance.json`](file:///home/azy/Musique/kimodo-vrm-studio/.local/interaction-v2/acceptance.json), avec planches comparatives dans [`.local/interaction-v2/contact_sheet_steps_2_3_4.png`](file:///home/azy/Musique/kimodo-vrm-studio/.local/interaction-v2/contact_sheet_steps_2_3_4.png) et [`.local/interaction-v2/contact_sheet_steps_5_to_9.png`](file:///home/azy/Musique/kimodo-vrm-studio/.local/interaction-v2/contact_sheet_steps_5_to_9.png) :

| Étape | Description | Métriques Clés Mesurées | Statut |
|---|---|---|---|
| **Étape 1** | Audit initial et reproduction des défauts | Audit de 240 frames `test3_lie_bed`, `test4_phone_call`, `test5_keyboard_typing`, `test6_two_character_handover` + profilage `VRM1_Constraint_Twist_Sample.vrm` et `Seed-san.vrm` | **PASS** |
| **Étape 2** | Smartphone : prise 1 main + adaptation des 15 phalanges + FSM sans saut | `maxPhalangePenetrationMm <= 2.0 mm`, `maxPreAttachDriftMm = 0.0 mm`, `attachPosJumpMm = 0.0 mm`, `wristTwist <= 22.0°` | **PASS** |
| **Étape 3** | Smartphone : multi-usages (`use_at_ear`, `view_screen`, `film_camera`) | 3 orientations distinctes de l'écran et de l'optique caméra, `cameraLensViolationCount = 0` sur la zone interdite `camera_lens_zone` | **PASS** |
| **Étape 4** | Adaptation multi-avatars (`VRM1_Constraint_Twist_Sample.vrm` `1.61m` vs `Seed-san.vrm` `1.56m`) | Détection auto d'échelle (`heightRatio = 0.970`), tolérance à l'absence de `upperChest`, offset morphologique surfacique | **PASS** |
| **Étape 5** | Extensibilité 1 main : `smartphone_xl` (Niveau 1), `mug` (Niveau 2 : anse vs corps), `sheet` (`4 mm`) | Adaptation sans code pour `smartphone_xl`, prise par l'anse vs corps sur `mug`, compensation bilatérale sur `sheet` | **PASS** |
| **Étape 6** | Environnement & surfaces : `test2_sit_chair`, `test3_lie_bed`, `desk_button`, clavier 10 zones | `maxBedMeshPenMm = 0.0 mm` (réduit depuis `103.8 mm`), appui `desk_button` (`3.5 mm`), `>= 6` touches distinctes frappées au clavier | **PASS** |
| **Étape 7** | Manipulation bimanuelle (`gamepad`) | Ancres gauche/droite couplées au corps du contrôleur (`maxHandDriftMm < 8.0 mm`), pouces animés sur les joysticks | **PASS** |
| **Étape 8** | Transfert inter-personnages (`sheet` A -> B) | Ancres disjointes (`220 mm`), phase double contact à propriétaire unique, `handoverJumpMm = 0.0 mm` | **PASS** |
| **Étape 9** | Cas limites (`v2_out_of_reach`, `v2_oversized_box`, `v2_handover_timeout`) | Transition propre vers `failed_or_cancelled` avec diagnostic explicite et sans NaN ni torsion | **PASS** |
| **Étape 10** | Non-régression complète, déterminisme `A -> B -> A` et publication | `pytest` (`6/6`), `test_collision_wasm` (`5/5`), `test_hand_grip` (`8/8`), `verify_frontend_playwright` (`6/6`), `test_interaction_v2_all_steps` (`10/10`) | **PASS** |

---

## 4. Limites Résiduelles Connues

- **Absence de simulation par éléments finis (FEM) des tissus mous** : la déformation cutanée des pulpes digitales est modélisée par des capsules rigides par phalange avec seuil de tolérance surfacique (`<= 2.0 mm`) plutôt que par un maillage tétraédrique mou.
- **Heuristique géométrique Niveau 2 pour maillages concaves complexes** : pour les objets à topologie très concave non réductibles à un corps + anse (`handle_object`), l'édition ou l'import d'un profil JSON Niveau 3 reste recommandé pour définir les zones interdites fonctionnelles.
