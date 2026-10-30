# Système d'Orientation Anatomique des Mains, Poignets, Avant-Bras & Saisie d'Objets VRM (`handGripSystem.ts`)

Ce document détaille l'investigation diagnostique, les causes racines identifiées sur les mouvements VRM d'interactions manuelles (`Test 4` smartphone, `Test 5` clavier d'ordinateur portable, `Test 2` posture assise mains sur les cuisses), ainsi que l'architecture mathématique et biomécanique mise en place dans [`frontend/src/handGripSystem.ts`](file:///home/azy/Musique/kimodo-vrm-studio/frontend/src/handGripSystem.ts) et intégrée à [`frontend/src/interactionController.ts`](file:///home/azy/Musique/kimodo-vrm-studio/frontend/src/interactionController.ts) et [`frontend/src/collisionSystem.ts`](file:///home/azy/Musique/kimodo-vrm-studio/frontend/src/collisionSystem.ts).

---

## 1. Diagnostic AVANT Correction (`BEFORE` — Causes Racines Identifiées)

Avant toute modification, un audit complet image par image (`630 frames` cumulées sur `Test 4`, `Test 5` et `Test 2`) et une inspection visuelle gros-plan face (`3/4`) + profil (`90°`) ont été exécutés et archivés dans [`.local/hand-review/before_metrics.json`](file:///home/azy/Musique/kimodo-vrm-studio/.local/hand-review/before_metrics.json) et [`.local/hand-review/contact_sheet_BEFORE.png`](file:///home/azy/Musique/kimodo-vrm-studio/.local/hand-review/contact_sheet_BEFORE.png).

Cinq causes racines distinctes provoquaient les torsions de poignets et les saisies non naturelles :

### 1.1 Inversion du signe d'enroulement des doigts (`-Z` droite / `+Z` gauche)
Dans le repère normalisé T-Pose de `@pixiv/three-vrm` ([`.local/hand-review/vrm_tpose_skeleton_audit.json`](file:///home/azy/Musique/kimodo-vrm-studio/.local/hand-review/vrm_tpose_skeleton_audit.json)) :
- Les phalanges de la **main droite** (`RightIndexProximal`, `RightMiddleProximal`, etc.) s'étendent le long de **`-X`** (`[-0.996, 0, -0.091]`), avec la normale palmaire orientée vers **`-Y`** (vers le sol en T-Pose).
- Or, une rotation d'angle négatif autour de `+Z` (`curlAngle = -1.05 rad` dans l'ancien `applyRightHandGripCurl`) envoie le vecteur `-X` vers **`+Y` (dos de la main)** :
  $$\operatorname{Rot}_Z(-\theta)\begin{bmatrix}-1\\0\\0\end{bmatrix} = \begin{bmatrix}-\cos\theta\\+\sin\theta\\0\end{bmatrix}$$
- De même, pour la **main gauche** dont les doigts s'étendent le long de **`+X`**, une rotation d'angle positif autour de `+Z` (`+0.48 rad` dans l'ancien `applyTypingFingerAnimation`) envoie `+X` vers **`+Y` (extension dorsale)**.
- **Conséquence** : lors de la saisie du smartphone (`Test 4`) et de la frappe au clavier (`Test 5`), les doigts se cambraient vers le haut en « griffe inversée » au lieu de se refermer vers l'intérieur de la paume.

### 1.2 IK 2-os aveugle à l'orientation de la paume et double résolution IK contradictoire
- Les solveurs `solveVrmTwoBoneIk` (`interactionController.ts`) et `solveLimbTwoBoneIk` (`collisionSystem.ts`) déplaçaient `UpperArm` et `LowerArm` par rotation de vecteur directeur (`setFromUnitVectors`), mais **ne résolvaient jamais l'orientation monde de `Hand`**.
- Ainsi, lorsque l'avant-bras pivotait pour atteindre le bureau ou l'oreille, la main conservait son quaternion local issu de la génération SOMA, laissant la paume orientée sur la tranche (`rPalmToDownAngleDeg = 101.29°` à la frame 50 de `Test 4`) ou vers le plafond à l'oreille (`rPalmToEarAngleDeg = 80.34°`, torsion axiale jusqu'à **`171.87°`**).
- De plus, l'application d'une première passe IK dans `InteractionController` suivie d'une seconde passe IK dans `resolveAvatarCollisions` (avec un pôle de coude différent) provoquait un cisaillement d'orientation entre les deux passes.

### 1.3 Saut brusque du plan de coude (`poleWorldPos` non pondéré par `weight`)
- Dans l'ancien `solveVrmTwoBoneIk`, seule la distance d'extension était interpolée par `weight`, tandis que la direction normale du plan de flexion (`poleWorldPos`) était imposée à **100 % dès `weight = 0.01`**.
- **Conséquence mesurée** : dès l'entrée dans la fenêtre d'interaction (`frame 33` de `Test 4` où `wReach = 0.009`, et `frame 185` de `Test 2` où le poids des jambes restait fixé à `0.92`), le coude et la main subissaient un saut instantané de **`96.26°`** en une seule frame (`Test 4`) et **`56.25°`** (`Test 2`).

### 1.4 Attachement du smartphone au pivot du poignet (`0,0,0`) avec quaternion brut (`Test 4`)
- Lorsque le smartphone passait à l'état saisi (`smartphoneAttached = true`), sa position était copiée sur l'origine du poignet (`RightHand` world position) et son quaternion recevait `handQuat * Euler(0.2, 0, -Math.PI/2)`.
- Comme l'origine de `RightHand` est l'articulation du poignet (et non le creux de la paume, situé à `+4.1 cm` le long des métacarpes et `+2.0 cm` sous la surface palmaire), le boîtier du smartphone traversait perpendiculairement le poignet, avec l'écran tourné à **`93.52°`** de l'oreille à la frame 115.

### 1.5 Cible clavier appliquée au poignet plutôt qu'aux doigts (`Test 5`)
- Placer l'articulation du poignet directement sur la cible `z = -1.05 m` projetait la paume et les doigts (`12.6 cm` de longueur main+doigts) jusqu'à `z = -1.18 m`, traversant la dalle de l'écran du laptop (`z = -1.19 m`).

---

## 2. Architecture Biomécanique Implémentée (`frontend/src/handGripSystem.ts`)

### 2.1 Base Anatomique Orthonormée de la Paume (`computeAnatomicalPalmBasis`)
Pour chaque main (`left` / `right`), la base anatomique est calculée dynamiquement à partir des positions réelles au repos des articulations enfants (`IndexProximal`, `MiddleProximal`, `RingProximal`, `LittleProximal`, `ThumbMetacarpal`, `MiddleDistal`) dans le repère de `Hand` :
1. **Axe distal $\hat{d}$ (`distalAxisLocal`)** : vecteur unitaire du poignet (`Hand`) vers l'articulation métacarpo-phalangienne médiane (`MiddleProximal`).
2. **Axe radial $\hat{r}$ (`radialAxisLocal`)** : vecteur unitaire transversal des métacarpes (`LittleProximal` $\to$ `IndexProximal`), orthogonalisé par Gram-Schmidt contre $\hat{d}$ (pointe toujours du côté du pouce).
3. **Normale palmaire $\hat{n}$ (`palmNormalLocal`)** :
   $$\hat{n}_{\text{right}} = \frac{\hat{r} \times \hat{d}}{\|\hat{r} \times \hat{d}\|}, \qquad \hat{n}_{\text{left}} = \frac{\hat{d} \times \hat{r}}{\|\hat{d} \times \hat{r}\|}$$
   Garantit une base directe ($\det([\hat{d}, \hat{n}, \hat{r}]) = \pm 1$ contrôlé) où $\hat{n}$ sort systématiquement de **l'intérieur de la paume** quelle que soit la convention VRM 0.0 ou VRM 1.0.
4. **Axe de flexion des doigts invariant (`fingerFlexionAxisLocal`)** :
   $$\hat{a}_{\text{flex}} = \frac{\hat{d} \times \hat{n}}{\|\hat{d} \times \hat{n}\|}$$
   Par la règle de la main droite, toute rotation d'angle positif $\theta > 0$ autour de $\hat{a}_{\text{flex}}$ fait tourner $\hat{d}$ vers $+\hat{n}$ (intérieur de la paume) sur la main droite **comme** sur la main gauche.
5. **Points d'ancrage anatomiques dans le repère de la main** :
   - `palmCenterLocal` : centre de la surface interne de la paume ($58\,\%$ vers `MiddleProximal`, décalé de $+1.4\text{ cm}$ selon $\hat{n}$).
   - `gripCenterLocal` : berceau de préhension du smartphone ($55\,\%$ vers `MiddleProximal`, décalé de $+2.0\text{ cm}$ selon $\hat{n}$).
   - `typingContactLocal` : point de frappe des coussinets des doigts ($72\,\%$ vers `MiddleDistal`, décalé de $+1.8\text{ cm}$ selon $\hat{n}$).

### 2.2 Décomposition Swing-Twist du Poignet & Répartition de Pronation/Supination sur l'Avant-Bras (`decomposeAndClampWristRotation`)
Chez l'humain, l'articulation radio-carpienne (poignet) est un joint ellipsoïde à **2 degrés de liberté** (flexion/extension et déviation radiale/ulnaire) ; la rotation axiale (pronation/supination) est produite par le croisement radius/ulna dans **l'avant-bras (`LowerArm`)** et par les contraintes de torsion VRM (`VRMRollConstraint` d'axe `[1,0,0]` et poids `0.5`).

Pour toute rotation relative désirée $q_{\text{rel}} = q_{\text{lower}}^{-1} q_{\text{hand}}^{\text{target}}$ entre l'avant-bras et la main :
1. **Projection Twist** le long de l'axe longitudinal de l'os $\hat{b}$ (`forearmAxisLocal`) :
   $$q_{\text{twist}} = \operatorname{normalize}\!\left(\begin{bmatrix} (\vec{v}_{q_{\text{rel}}} \cdot \hat{b})\,\hat{b} \\ w_{q_{\text{rel}}} \end{bmatrix}\right), \qquad q_{\text{swing}} = q_{\text{rel}}\,q_{\text{twist}}^{-1}$$
2. **Transfert de la torsion axiale vers `LowerArm`** :
   - L'angle de twist $\theta_{\text{twist}} \in [-\pi, \pi]$ est borné à $\pm 155^\circ$ d'amplitude totale pronation/supination.
   - Au moins $82\,\%$ de cette torsion est absorbée par une rotation axiale pure de `LowerArm` autour de $\hat{b}$ (**déplacement spatial du poignet strictement nul : `0.000 mm`**), tandis que le résidu sur `Hand` est borné à **$|\theta_{\text{wrist,twist}}| \le 22^\circ$**.
3. **Clamping elliptique du Swing** :
   - Le vecteur rotation de swing est décomposé sur l'axe de flexion/extension ($\le 40^\circ$) et l'axe de déviation radiale/ulnaire ($\le 24^\circ$), éliminant toute cassure du poignet.

### 2.3 Continuité Temporelle $C^0/C^1$ & Déterminisme `A -> B -> A`
- **Restauration propre de la pose (`captureCleanArmPose` / `restoreCleanArmPose`)** : chaque frame sauvegarde la pose SOMA retargetée avant l'IK et les collisions ; la passe finale d'IK opère en une seule résolution unifiée après le déplacement pelvien KCC, sans double IK contradictoire.
- **Pôle de coude interpolé continûment** : le vecteur de pliage du coude (`bendDir`) interpole progressivement entre le coude animé (`curBend`) et le pôle anatomique (`poleBend`) proportionnellement à `weight`, supprimant tout saut d'entrée/sortie d'événement.
- **Shortest-Arc Slerp (`slerpShortestArc`)** : garantit $q_a \cdot q_b \ge 0$ avant toute interpolation quaternionique (absence totale de retournement antipodal de $360^\circ$).

---

## 3. Comparatif Quantitatif AVANT (`BEFORE`) vs APRÈS (`AFTER`)

Source : [`.local/hand-review/before_after_hand_metrics.json`](file:///home/azy/Musique/kimodo-vrm-studio/.local/hand-review/before_after_hand_metrics.json) (échantillonnage exhaustif des 630 frames sur `Test 4`, `Test 5` et `Test 2`).

### 3.1 `Test 4` — Saisie du Smartphone sur le Bureau, Appel à l'Oreille & Relâchement (`210 frames`)

| Métrique Biomécanique (`test4_phone_call`) | AVANT (`BEFORE`) | APRÈS (`AFTER`) | Gain / Conformité |
| :--- | :---: | :---: | :--- |
| **Torsion axiale max poignet droit** (`rightMaxAbsTwistDeg`) | `171.87°` (poignet retourné) | **`8.71°`** | **-94.9 %** ($\le 22^\circ$) |
| **Torsion axiale poignet droit à la saisie (`f50`)** | `37.63°` | **`-3.74°`** | Alignement naturel |
| **Torsion axiale poignet droit à l'oreille (`f115`)** | `-60.99°` | **`-4.59°`** | Zéro torsion parasite |
| **Angle Paume Droite $\leftrightarrow$ Bas sur bureau (`f50`)** | `101.29°` (sur la tranche) | **`11.19°`** | Paume à plat sur le téléphone |
| **Angle Paume Droite $\leftrightarrow$ Oreille (`f115`)** | `80.34°` (vers le plafond) | **`7.61°`** | Paume face à l'oreille |
| **Angle Écran Smartphone $\leftrightarrow$ Oreille (`f115`)** | `93.52°` (perpendiculaire) | **`7.61°`** | Écran plaqué contre l'oreille |
| **Distance Centre Paume $\leftrightarrow$ Smartphone (`f115`)** | `40.6 mm` (flotte au poignet) | **`8.4 mm`** | Logé dans le creux de la main |
| **Saut angulaire max inter-frame (`rightMaxStepDeg`)** | `96.26°` (snap brutal à `f33`) | **`18.60°`** | Transition fluide |
| **Frames avec croisement gauche/droite** | `18 frames` | **`0 frame`** | Mains décroisées |

### 3.2 `Test 5` — Frappe au Clavier d'Ordinateur Portable (`180 frames`)

| Métrique Biomécanique (`test5_laptop_typing`) | AVANT (`BEFORE`) | APRÈS (`AFTER`) | Gain / Conformité |
| :--- | :---: | :---: | :--- |
| **Torsion axiale max poignet gauche / droit** | `41.19°` / `24.88°` | **`1.16°` / `1.13°`** | **-97.2 %** (zéro vrille) |
| **Torsion axiale en frappe active (`f90` G / D)** | `-15.82°` / `16.24°` | **`0.16°` / `0.23°`** | Poignets parfaitement neutres |
| **Angle Paume $\leftrightarrow$ Clavier (`f90` G / D)** | `40.09°` / `39.52°` | **`7.64°` / `7.12°`** | Paumes parallèles au clavier |
| **Enroulement des doigts** | Vers le haut (`+Y` dorsal) | **Vers le bas (`-Y` touches)** | Doigts courbés sur les touches |
| **Saut angulaire max inter-frame (G / D)** | `24.58°` / `18.86°` | **`6.22°` / `4.99°`** | Frappe régulière et continue |
| **Séparation latérale G/D (`lHandMinusRHandAlongLeftM`)** | `+0.235 m` | **`+0.247 m`** | Mains bien parallèles (`0` croisement) |

### 3.3 `Test 2` — Marche, Assise sur la Chaise & Mains Posées sur les Cuisses (`240 frames`)

| Métrique Biomécanique (`test2_sit_chair`) | AVANT (`BEFORE`) | APRÈS (`AFTER`) | Gain / Conformité |
| :--- | :---: | :---: | :--- |
| **Torsion axiale max poignet gauche / droit** | `20.58°` / `20.86°` | **`4.11°` / `4.61°`** | **-78 %** |
| **Angle Paume $\leftrightarrow$ Cuisses à l'assise (`f120` G / D)** | `68.12°` / `64.15°` | **`13.57°` / `13.67°`** | Paumes posées naturellement sur les cuisses |
| **Saut angulaire max poignet droit (`rightMaxStepDeg`)** | `56.25°` (snap à `f185`) | **`9.52°`** | Lever de chaise continu |

---

## 4. Preuves Visuelles & Suites de Tests Automatisées

- **Planche comparative AVANT / APRÈS (10 vues gros-plan face & profil)** : [`.local/hand-review/contact_sheet_BEFORE_vs_AFTER.png`](file:///home/azy/Musique/kimodo-vrm-studio/.local/hand-review/contact_sheet_BEFORE_vs_AFTER.png)
- **Planche gros-plan APRÈS correction** : [`.local/hand-review/contact_sheet_AFTER.png`](file:///home/azy/Musique/kimodo-vrm-studio/.local/hand-review/contact_sheet_AFTER.png)
- **Vidéos ralenties gros-plan AVANT / APRÈS** : [`.local/hand-review/hands_BEFORE.webm`](file:///home/azy/Musique/kimodo-vrm-studio/.local/hand-review/hands_BEFORE.webm) et [`.local/hand-review/hands_AFTER.webm`](file:///home/azy/Musique/kimodo-vrm-studio/.local/hand-review/hands_AFTER.webm)
- **Option UI temps réel** : Case à cocher **`Axes Paumes & Grips (Debug)`** (`#chk-debug-hands`) dans le panneau de gauche pour afficher en direct le trièdre anatomique $\text{RGB} = (\hat{d}_{\text{distal}}, \hat{n}_{\text{palmaire}}, \hat{r}_{\text{radial}})$ et le point d'ancrage de préhension sur chaque main.
- **Tests unitaires biomécaniques (`8/8 PASS`)** : [`tests/test_hand_grip.mjs`](file:///home/azy/Musique/kimodo-vrm-studio/tests/test_hand_grip.mjs) (invariance sous rotation parent non-identité `0.0000°`, slerp antipodal `0.0000°`, swing-twist `0.000mm` shift, saisie bureau, maintien oreille, frappe clavier décroisée, continuité $C^0/C^1$ attach/release).
