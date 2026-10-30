# Architecture du Système de Collisions Articulées Personnage–Objets (Rapier3D + Three.js VRM)

Ce document décrit le pipeline de détection et de réponse physique aux collisions entre les avatars VRM 1.0/0.0 et le mobilier d'interaction (`Desk`, `Laptop`, `Smartphone`, `Chair`, `Bed`) dans **Kimodo VRM Studio**.

---

## 1. Constat sur le Comportement de Base et les Limites de `KinematicCharacterController`

1. **Corps cinématiques animés par squelette** :
   - Les mouvements générés par `Kimodo-SOMA-RP-v1` pilotent à chaque frame la racine (`hips`) et les rotations des os humanoïdes VRM.
   - Dans Rapier3D (`@dimforge/rapier3d-compat`), deux corps `KinematicPositionBased` ou `Fixed` ne se repoussent pas automatiquement lors de `world.step()`.
2. **Rôle exact de `KinematicCharacterController.computeColliderMovement`** :
   - Conformément à la documentation officielle de Rapier ([Character Controller](https://rapier.rs/docs/user_guides/javascript/character_controller/)), `computeColliderMovement` effectue un *move-and-slide* par balayage (*shape cast*) d'une forme unique en **translation uniquement**.
   - Une capsule racine unique est utile pour éviter qu'un personnage en marche traverse le dossier d'une chaise ou le bord d'un bureau, mais **ne suffit pas** pour :
     - empêcher les avant-bras (`leftLowerArm`, `rightLowerArm`) de traverser le plateau du bureau (`y = 0.75 m`) lors de la frappe au clavier (`Test 5`),
     - supporter anatomiquement le bassin (`hips`) et les cuisses (`upperLeg`) sur l'assise de la chaise (`y = 0.46 m`) sans que le dossier ne bloque l'assise (`Test 2`),
     - supporter le tronc, les cuisses, les mollets et les pieds à l'horizontale sur le matelas (`y = 0.50 m`) en posture allongée (`Test 3`),
     - empêcher la main droite et le smartphone de pénétrer le collider de la tête (`head`) lors de l'appel téléphonique (`Test 4`).

---

## 2. Représentation Hybride : Colliders Articulés Rapier3D + Audit du Maillage Skinné VRM

### 2.1 Colliders composites du mobilier (`frontend/src/sceneProps.ts`)
Le mobilier n'utilise plus de boîtes englobantes pleines mais une décomposition géométrique fidèle :
- **`Desk` (`(0, 0, -1.2)`)** :
  - `desk_top` : `cuboid(0.70, 0.02, 0.35)` centré à `(0, 0.73, -1.2)` (surface supérieure à `y = 0.75 m`),
  - `desk_leg_fl`, `desk_leg_fr`, `desk_leg_bl`, `desk_leg_br` : 4 pieds séparés laissant l'espace sous le bureau ouvert pour les jambes.
- **`Laptop` (`(0, 0.76, -1.1)`)** :
  - `laptop_base` (`cuboid(0.18, 0.009, 0.125)`) + `laptop_screen` incliné (`cuboid(0.18, 0.11, 0.008)`).
- **`Chair` (`(0, 0, -0.65)`)** :
  - `chair_seat` : `cuboid(0.24, 0.025, 0.23)` centré à `(0, 0.435, -0.65)` (surface supérieure à `y = 0.46 m`),
  - `chair_backrest` : `cuboid(0.23, 0.24, 0.025)` centré à `(0, 0.70, -0.44)`,
  - 4 pieds `chair_leg_*`.
- **`Bed` (`(2.0, 0, 0)`)** :
  - `bed_mattress` : `cuboid(0.50, 0.19, 1.00)` centré à `(2.0, 0.31, 0.0)` (surface supérieure à `y = 0.50 m`),
  - `bed_pillow` (`cuboid(0.35, 0.055, 0.19)`) + `bed_headboard` (`cuboid(0.51, 0.475, 0.04)`).
- **`Smartphone` (`(0.35, 0.76, -1.0)`)** :
  - `RigidBody` Rapier3D commutant entre **`Dynamic`** (soumis à la gravité et posé physiquement sur `desk_top` hors saisie) et **`KinematicPositionBased`** (attaché au repère de `rightHand` pendant la saisie, avec filtrage de collision vis-à-vis de `rightHand`/`rightLowerArm` uniquement tout en restant solide vis-à-vis de `head`/`chest`).

### 2.2 Proxy articulé de 16 segments anatomiques (`frontend/src/collisionSystem.ts`)
Chaque avatar (`avatar_a`, `avatar_b`) possède un `AvatarCollisionRig` composé de :
1. **Un collider racine balayé (`rootKccCollider`)** piloté par `KinematicCharacterController` (`offset = 0.012 m`, slide activé).
2. **16 colliders cinématiques articulés** (`pelvis`, `spine`, `chest`, `head`, `leftUpperArm`, `leftLowerArm`, `leftHand`, `rightUpperArm`, `rightLowerArm`, `rightHand`, `leftUpperLeg`, `leftLowerLeg`, `leftFoot`, `rightUpperLeg`, `rightLowerLeg`, `rightFoot`) dont les rayons et longueurs sont calibrés sur les distances osseuses au repos du VRM (en excluant les mèches de cheveux secondaires afin d'éviter des volumes englobants artificiellement gonflés).

### 2.3 Audit direct du maillage déformé (`THREE.SkinnedMesh.getVertexPosition`)
En complément des distances signées entre primitives Rapier (`Collider.contactCollider(other, prediction)`), la fonction `measureDeformedMeshPenetration` échantillonne directement les sommets déformés par skinning CPU (`SkinnedMesh.getVertexPosition`) des maillages corporels VRM et interroge `obs.collider.containsPoint(pt)` + `obs.collider.projectPoint(pt, false)` pour mesurer la pénétration réelle du maillage VRM dans les obstacles.

---

## 3. Pipeline de Résolution Physique par Frame (`resolveCharacterObjectCollisions`)

À chaque évaluation de frame (`evaluateFrame` -> `applyFrameInteractions`) :
1. **Mesure AVANT (`BEFORE`)** :
   - Synchronisation des 16 colliders sur la pose animée/IK initiale et requête `contactCollider(obs, 0.04)` sur toutes les paires `(segment, obstacle)` pour enregistrer `rawMaxPenetrationM`, `rawMeshMaxPenetrationM` et `worstRawPair`.
2. **Étape A — Trajectoire racine balayée & alignement des surfaces de support** :
   - **Locomotion & contournement (`Test 2`, `Test 4`)** : lorsque l'avatar est debout ou en approche/relèvement près de la chaise (`chair_seat`, `chair_backrest`), le `KinematicCharacterController` et le champ de répulsion latéral dévient la trajectoire racine autour du dossier (`x` décalé hors de `[-0.24, +0.24] m`) au lieu de traverser le dossier.
   - **Support d'assise (`Test 2`)** : en phase assise, la hauteur `hips.y` est alignée sur `chair_seat.topY + pelvisRadius - supportMargin` (`~0.54 m`), avec recul contrôlé devant `chair_backrest`.
   - **Support matelas en posture allongée (`Test 3`)** : lorsque l'inclinaison du bassin dépasse `35°`, la hauteur du bassin est maintenue au-dessus de `bed_mattress.topY` (`0.50 m`) et les jambes (`upperLeg`, `lowerLeg`, `foot`) ainsi que les bras sont relevés par rotation locale pour reposer tangentiellement sur le matelas (`y >= 0.55 m`).
3. **Étape B — Dé-pénétration analytique et IK des membres supérieurs (`Test 4`, `Test 5`)** :
   - **Clavier / Bureau (`Test 5`)** : élévation des pôles de coudes au-dessus du plan `desk_top` (`y >= 0.85 m`) et résolution IK analytique à 2 os + correction d'inclinaison des avant-bras (`LowerArm`) pour garantir une garde positive au-dessus de `y = 0.75 m` tout en conservant les mains à `< 2 cm` des touches cibles `(±0.12, 0.78, -1.05)`.
   - **Smartphone / Tête (`Test 4`)** : maintien de la cible d'écoute à distance de sécurité de la sphère `head` (`+3.5 cm` latéralement) afin que ni `rightHand` ni `smartphone` ne pénètrent la tête.
4. **Étape C — Boucle itérative bornée sur les manifolds Rapier3D (4 itérations)** :
   - À chaque sous-itération, `queryRigObstacleContacts` extrait les pénétrations résiduelles (`penetrationDepthM > 1 mm`) et applique des déplacements bornés (`<= 6 cm` racine, rotations articulaires bornées pour les membres) le long de la normale de séparation Rapier (`normal2`).
5. **Mesure APRÈS (`AFTER`)** :
   - Calcul de `resolvedMaxPenetrationM`, `resolvedMeshMaxPenetrationM` et mise à jour du HUD et des wireframes de debug (`chk-debug-colliders`).

---

## 4. Limites Résiduelles Documentées Honnêtement

- **Cheveux et accessoires secondaires** : les mèches de cheveux (`Hair`) ne sont volontairement pas incluses dans les capsules rigides de collision afin d'éviter des rebonds artificiels de la tête lors des mouvements proches du dossier ou de l'oreiller.
- **Déformation locale des tissus mous** : les coussins (`chair_seat`, `bed_mattress`) sont modélisés par des primitives rigides Rapier3D avec une marge de contact tangentiel autorisée (`supportMarginM = 3 à 5 mm`) plutôt que par éléments finis (FEM).
