# Intégration du système d'interaction dans le studio (`~/Musique/slop-newyork`)

Ce document détaille :
1. **L'architecture réutilisable de `slop-newyork`** (quartiers, rues, trottoirs, maisons visitables, bâtiments publics, plans de pièces, mobilier 3D et points d'attache `anchors`).
2. **L'API unifiée Polyfork + VRM** (`InteractionSession` dans [`frontend/src/interactionApi.ts`](../frontend/src/interactionApi.ts) et [`frontend/src/slopStudioAdapter.ts`](../frontend/src/slopStudioAdapter.ts)).
3. **L'intégration et la vérification sur le téléphone du Projet 32 (Case 32 — Sarah)** avec à la fois **Polyfork (`front-desk-clerk-99f0c2.glb`)** et **VRM (`Twist.vrm`)**.

---

## 1. Cartographie de ce qui est réutilisable dans `~/Musique/slop-newyork`

### A. Les 2 quartiers de tournage, rues et trottoirs (`js/studio-layout.js`, `js/studio-sets.js`, `js/studio-region.js`)

Le studio implante deux zones de tournage dans le repère métrique de Manhattan (`FLOOR = 0.24 m`) :

| Zone | Projet | Coordonnées parcelle (`X`, `Z`) | Voie privée (`laneZ`) | Contenu |
|---|---|---|---|---|
| **Rennrat · Clinton Gardens** (`rennrat`) | **Projet 32** | `X: [-1873, -1693]` (180 m)<br>`Z: [-955, -805]` (150 m) | `laneZ = -901` | 8 maisons (dont **Maisons 1 et 2 visitables/meublées**), **École commune**, **Centre médical commun**, **Commissariat commun** |
| **Herytstory · East Village Gardens** (`herytstory`) | **Projet 41** | `X: [1289, 1501]` (212 m)<br>`Z: [2623, 2767]` (144 m) | `laneZ = 2686` | 13 maisons (9 principales dont **Maisons 1 et 2 visitables/meublées** + 4 voisins), **Réception et café** |

**Structure 3D réutilisable des rues et trottoirs (`js/studio-sets.js` lignes 65–88 & 182–186) :**
- **Chaussée privée (`surfaces.road`)** : largeur `6 m` centrée sur `z = site.laneZ` (`y = 0.215 m`).
- **Trottoirs Nord et Sud (`surfaces.walk`)** : deux trottoirs continus de `2.4 m` de large à `z = site.laneZ - 4.2` et `z = site.laneZ + 4.2` (`y = 0.225 m`), bordés par des bordures (`surfaces.curb` à `z = site.laneZ ± 3.1`, hauteur `0.24 m`).
- **Promenades périphériques (`surfaces.walk`)** : largeur `5 m` tout autour de la parcelle (`minZ + 2.5`, `maxZ - 2.5`, `minX + 2.5`, `maxX - 2.5`).
- **Passages piétons** : bandes zébrées aux deux extrémités de la rue (`x = site.minX + 5` et `x = site.maxX - 5`).
- **Allées d'entrée (`walkway`)** : chaque bâtiment possède une allée pavée (`2 m` de large pour une maison, `3 m` pour un bâtiment public) reliant sa porte d'entrée (`zLocal = D/2 + 0.3`) au trottoir de la rue (`site.laneZ ± 5.3`).
- **Mobilier urbain extérieur (`dressStudioExterior` dans `js/studio-dressing.js`)** : lampadaires tous les `22 m` (`z = site.laneZ ± 5.7`), boîtes aux lettres (`[1.1, 0.9, front + 2.9]`), murets/grilles de jardin, bancs de parc (`park-bench-dc8b62`), tables de pique-nique (`picnic-table-4ee33a`), râtelier à vélos, panier de basket, bus scolaire, ambulance, voiture de police.

---

### B. Les 4 maisons visitables et les 4 bâtiments publics (`js/studio-plans.js`)

Toutes les structures visitables (`b.furnished === true`) sont de plain-pied avec :
- **Hauteur sous plafond** : `H = 3.1 m` (maisons) ou `H = 3.6 m` (bâtiments publics).
- **Portes animées (`set.doors`)** : largeur d'ouverture `1.6 m`, ouverture automatique à `< 3.2 m` (ou désactivation du collider), toit et façade d'étage escamotables ensemble (`set.roof.visible = !cutaway`).
- **Chargement de proximité** : `set.populate()` instancie les meubles/lumières/anchors à `< 100 m` (ou immédiatement dans `FilmRuntime.plateau()`), `set.unload()` les libère à `> 160 m`.

#### Les 4 plans de maisons visitables :
1. **`rennrat-house-1` (Projet 32 · Maison 1 — `11×11 m`, origine `[-1857, 0.24, -918]`)** :
   - `Salon familial lavande` (`living`, `x: [-5.5, -1]`, `z: [0, 5.5]`) — **lieu de la Scène 1 du Cas 32 (Sarah au téléphone)**
   - `Cuisine familiale` (`kitchen`, `x: [-5.5, -1]`, `z: [-5.5, 0]`)
   - `Chambre et bureau de jeu` (`bedroom`, `x: [1, 5.5]`, `z: [-1, 5.5]`) — **lieu de la Scène 2 du Cas 32 (Léo au bureau PC)**
   - `Salle de bains` (`bath`, `x: [1, 5.5]`, `z: [-5.5, -1]`)
2. **`rennrat-house-2` (Projet 32 · Maison 2 — `12×12 m`)** :
   - `Salon et coin lecture` (`living`), `Chambre familiale` (`bedroom`), `Cuisine et repas` (`kitchen`), `Salle d'eau` (`bath`).
3. **`herytstory-house-1` (Projet 41 · Maison 1 — `11×11 m`, origine `[1305, 0.24, 2669]`)** :
   - `Séjour ouvert et cuisine intégrée` (`openLiving`, avec îlot central et tabourets de bar)
   - `Suite aux boiseries claires` (`bedroom`, `x: [-5.5, -1]`, `z: [-5.5, 0]`) — **lieu de la Scène 3 du Cas 32 (Emma avec manette)**
   - `Bureau vitré` (`study`), `Salle d'eau contemporaine` (`bath`).
4. **`herytstory-house-2` (Projet 41 · Maison 2 — `12×12 m`)** :
   - `Salon contemporain` (`living`), `Cuisine avec îlot` (`kitchen`), `Suite et dressing` (`bedroom`), `Salle de bains` (`bath`).

#### Les 4 bâtiments publics partagés :
- **`shared-school` (`25×22 m`)** : `Classe A`, `Classe B`, `Cantine`, `Vie scolaire` + couloir central avec banques de casiers (`locker-bank-1784b8`) et cour de récréation/terrain de basket.
- **`shared-clinic` (`20×18 m`)** : `Consultation`, `Accueil et attente`, `Chambre de soins` (lits d'hôpital + moniteurs vitaux), `Examen`.
- **`shared-police` (`18×17 m`)** : `Salle d'interrogatoire`, `Accueil du commissariat`, `Cellule`, `Bureau des enquêteurs`.
- **`shared-reception` (`22×20 m`)** : `Préparation`, `Café`, `Scène et cérémonie`, `Réception`.

---

### C. Points d'attache (`anchors`) et représentations 3D pour personnages et objets

Dans `slop-newyork` aujourd'hui :
1. **Points de posture existants (`set.anchors` / `window.studio.anchors` dans `js/studio-sets.js` ligne 228)** :
   - Créés uniquement lorsque `place(..., action)` reçoit `'sit'` (`y + 0.45 m`) ou `'sleep'` (`y + 0.55 m`) sur :
     `sofa`, `chair`, `diningChair`, `stool`, `pupilChair`, `waiting`, `bench`, `bed`, `hospitalBed`.
2. **Meubles à surface plane déjà présents en 3D (`js/studio-assets.js` & `js/studio-dressing.js`), mais sans anchors de surface exposés jusqu'ici** :
   - Bureaux : `office-desk-021eb3` (`topY ≈ 0.76 m`), `teacher-s-desk-381eeb`, `pupil-table-1eebd1`, `reception-desk-3d6913` (`topY ≈ 1.05 m`)
   - Tables : `coffee-table-acc698` (`topY ≈ 0.42 m`), `dining-table-7af83a` (`topY ≈ 0.75 m`), `folding-dining-table-7b68ce`
   - Tables de chevet / meubles bas : `bedside-table-740c6b` (`topY ≈ 0.56 m`), `low-media-unit-645e61` (`topY ≈ 0.46 m`), `sideboard-dd343b`
   - Plans de travail / îlots : `kitchen-island-47f4c8`, `base-cabinet-run-71d050`, `servery-counter-3afbb9`
3. **Ce qu'apporte `extractStudioSetAnchors(set)` ([`frontend/src/slopStudioAdapter.ts`](../frontend/src/slopStudioAdapter.ts))** :
   - Parcourt automatiquement `set.interior.children`, calcule la `THREE.Box3` réelle de chaque meuble porteur, associe la pièce correspondante (`Salon familial lavande`, `Chambre et bureau de jeu`, etc.) et retourne :
     - `postureAnchors` (`sit` / `sleep`)
     - `surfaceAnchors` : `surfacePosition: [cx, topY, cz]` (où poser un objet 3D comme un téléphone, mug, clavier, livre) + `actorPosition: [ax, groundY, az]` et `actorHeading` (où placer le personnage face au meuble pour interagir avec l'objet)
     - `navigationAnchors` : `entrance` (seuil de porte), `walkway` (allée), `sidewalk` (trottoir), `lane` (rue).

---

## 2. Support double Polyfork + VRM dans l'API (`InteractionSession`)

Conformément au choix d'architecture (supporter **soit Polyfork, soit VRM** avec la même API) :
- `new InteractionSession(avatarOrRoot)` ([`frontend/src/interactionApi.ts`](../frontend/src/interactionApi.ts)) accepte directement :
  - un **`VRM`** (`VRM 0.0` comme `Seed-san.vrm` ou `VRM 1.0` comme `Twist.vrm`), **OU**
  - un **`THREE.Object3D` Polyfork / Mixamo** (`front-desk-clerk-99f0c2.glb` Sarah, `student-in-a-hoodie-7c8223.glb` Léo, `teen-player-37865e.glb` Emma, `skate-shop-owner-137ca9.glb`), automatiquement enveloppé par `wrapSkeletonAsHumanoidHost`.
- Pour un squelette Polyfork (31 os, mains rigides sans os de doigts) :
  - `buildAvatarInteractionProfile` déduit la longueur/largeur de paume anatomique à partir de l'avant-bras (`0.34 × forearmLengthM`) quelle que soit la position du personnage dans la scène.
  - `wrapSkeletonAsHumanoidHost` construit le `VRMHumanoid` dans le repère local de la racine (sans doubler la translation monde).
  - `adaptHandFingersToObjectSurface` saute les 16 sous-itérations de flexion de doigts (`SUB_ITERS = 0`) et évalue directement la capsule de contact de la paume.

---

## 3. Premier cas intégré : Téléphone du Projet 32 (`solveCase32PhoneFrame`)

Le module [`frontend/src/slopStudioAdapter.ts`](../frontend/src/slopStudioAdapter.ts) fournit :
- `SLOP_SMARTPHONE_PROFILE` (`"slop_smartphone"`) : profil calibré aux dimensions et axes exacts du `makeProp("smartphone")` de `slop-newyork/studio/runtime/interactions.mjs` (`[0.074, 0.150, 0.012]`, écran et écouteur sur `+Z`, haut du téléphone sur `+Y`, optique caméra arrière sur `-Z` en zone interdite).
- `solveCase32PhoneFrame(sessionOrAvatar, phoneMesh, frame, options)` avec 3 modes :
  - `"entry_held"` : téléphone déjà tenu à l'oreille droite dès la frame `0` (contrat `resolve32.mjs` ligne 271).
  - `"call_then_shock_view"` : téléphone à l'oreille droite sur `frames 0..90` (`call_ear`), puis abaissé devant le visage/buste à partir de `frame 106` (`text_view`, réaction `shock` de Sarah).
  - `"pickup_from_table"` : prise complète depuis une table du salon (`coffee-table-acc698`) jusqu'à l'oreille.

### Résultats vérifiés (`tests/test_case32_phone_polyfork_and_vrm.mjs`)
- **Sarah Polyfork (`front-desk-clerk-99f0c2.glb`)** :
  - `frames 0, 45, 90` (`call_ear`) : `feasible: true`, `anchorErrMm: 0.00 mm`, `phoneToHeadDistM: 0.154 m`, `wristTwistDeg: -22°`.
  - `frame 120` (`text_view`) : `feasible: true`, `anchorErrMm: 0.00 mm`, `phoneToHeadDistM: 0.364 m`, `wristTwistDeg: +22°`.
- **Avatar VRM (`VRM1_Constraint_Twist_Sample.vrm`)** :
  - `frames 0, 45, 90` (`call_ear`) : `feasible: true`, `anchorErrMm: 0.00 mm`, `maxPenMm: 0.00 mm`, `contacts: 8` phalanges enroulées autour du téléphone, `phoneToHeadDistM: 0.154 m`.
  - `frame 120` (`text_view`) : `feasible: true`, `anchorErrMm: 0.00 mm`, `maxPenMm: 0.00 mm`, `contacts: 9` phalanges, `phoneToHeadDistM: 0.367 m`.
- Rendu comparatif côte-à-côte généré dans `.local/generalization/case32_polyfork_vs_vrm.png`.

---

## 4. Scène 2 du Projet 32 : Léo au bureau PC (`solveCase32LeoDeskFrame`)

Dans `Chambre et bureau de jeu` (`rennrat-house-1-interior`, `281` frames @ 24 fps), Léo (`student-in-a-hoodie-7c8223.glb` ou VRM) est assis sur la chaise gaming (`office-chair-7c9874`) devant le bureau (`office-desk-021eb3`) :
- **Posture assise analytique (`applyStudioPosture(session, "seated")`)** : IK analytique 2-segments (`UpperLeg`/`LowerLeg`/`Foot`) sur les os normalisés (`hipsY = 0.528 m` sur Polyfork, `0.578 m` sur VRM) avec pieds posés à plat au sol.
- **Casque micro articulé (`createSlopHeadsetProp()`)** : fixé sur l'os `Head` avec son bras `boom` qui pivote de `-0.65 rad` à `0.0 rad` entre `frames 65..129`.
- **Séquence des 3 phases de mains (`solveCase32LeoDeskFrame`)** :
  1. `frames 0..64` (`mouse_and_keyboard`) : main gauche sur le clavier (`SLOP_KEYBOARD_PROFILE`), main droite sur la souris (`SLOP_MOUSE_PROFILE`, `frames 0..35`) puis transition vers le clavier (`frames 36..64`).
  2. `frames 65..192` (`headset_mic_order`) : main gauche sur le clavier, main droite qui monte pincer/ajuster l'embout du micro (`mic_tip`) pendant que le `boom` s'abaisse devant la bouche.
  3. `frames 193..281` (`keyboard_relief`) : frappe discrète à 10 zones (`type_discrete_keys`) des deux mains sur le clavier.

### Résultats vérifiés (`tests/test_case32_full_scenes_and_surface_anchors.mjs`)
- **Léo Polyfork (`student-in-a-hoodie-7c8223.glb`)** :
  - `frame 20` (`mouse_and_keyboard`) : `rightErrMm: 0.0 mm`, `leftErrMm: 0.1 mm`, `boomAngleRad: -0.65 rad`.
  - `frame 130` (`headset_mic_order`) : `rightErrMm: 0.0 mm` sur l'embout du micro, `leftErrMm: 4.5 mm`, `boomAngleRad: 0.0 rad`.
  - `frame 230` (`keyboard_relief`) : `rightErrMm: 7.0 mm` (décalage de frappe active), `leftErrMm: 0.1 mm`.
- **Avatar VRM (`VRM1_Constraint_Twist_Sample.vrm`)** :
  - `frame 20` : `rightErrMm: 0.0 mm`, `leftErrMm: 0.0 mm`.
  - `frame 130` : `rightErrMm: 0.0 mm`, `leftErrMm: 4.7 mm`.
  - `frame 230` : `rightErrMm: 7.0 mm`, `leftErrMm: 0.0 mm`.

---

## 5. Scène 3 du Projet 32 : Emma assise en tailleur avec manette (`solveCase32EmmaGamingFrame`)

Dans `Suite aux boiseries claires` (`herytstory-house-1-interior`, `184` frames @ 24 fps), Emma (`teen-player-37865e.glb` ou VRM) est assise en tailleur sur le tapis (`wool-rug-ab2bd1`) avec son casque (`headset`) et joue des deux mains sur la manette (`SLOP_CONTROLLER_PROFILE`, `play_two_hands`) :
- **Posture en tailleur (`applyStudioPosture(session, "crossleg")`)** : abaisse le bassin à `hipsY = 0.17 m` au-dessus du tapis et croise les jambes avec les genoux ouverts sur les côtés (`±0.58 m`).
- **Co-manipulation bimanuelle (`play_two_hands`)** : les deux mains verrouillées sur les poignées gauche et droite (`slop_controller_left_horn` / `slop_controller_right_horn`) avec oscillation active des pouces sur les joysticks sur VRM.

### Résultats vérifiés (`tests/test_case32_full_scenes_and_surface_anchors.mjs`)
- **Emma Polyfork (`teen-player-37865e.glb`)** : `feasible: true`, `state: "hold_or_use"`, `leftErrMm: 0.0 mm`, `rightErrMm: 0.0 mm`, `hipsY: 0.17 m` sur toutes les frames (`20, 80, 130, 170`).
- **Emma VRM (`VRM1_Constraint_Twist_Sample.vrm`)** : `feasible: true`, `state: "hold_or_use"`, `leftErrMm: 0.0 mm`, `rightErrMm: 0.0 mm`, `maxPenMm: 0.0 mm`, `hipsY: 0.17 m`.
- Rendu comparatif généré dans `.local/generalization/case32_scene2_leo_and_scene3_emma.png`.

---

## 6. Placement et résolution automatiques sur les `surfaceAnchors` (`placeAndSolveOnStudioSurface`)

La fonction `placeAndSolveOnStudioSurface(req)` ([`frontend/src/slopStudioAdapter.ts`](../frontend/src/slopStudioAdapter.ts)) permet de passer directement n'importe quelle `StudioSurfaceAnchor` extraite d'une maison ou d'un bâtiment de `slop-newyork` (`extractStudioSetAnchors(set)`) :
1. Détecte automatiquement s'il existe une chaise (`action: "sit"`) dans `postureAnchors` à moins de `1.15 m` de la surface (ex. chaise de bureau devant `office-desk-021eb3` ou chaise de salle à manger devant `dining-table-7af83a`) ou si la surface est basse (`coffee_table`, `media_unit`, `bedside`), et applique automatiquement la posture `"seated"` ou `"standing"`.
2. Positionne l'objet 3D (`slop_smartphone`, `mug`, `water_bottle`, `book`, `tv_remote`, `slop_controller`, `slop_keyboard`, `slop_mouse`) sur le plateau (`topY`) à distance ergonomique du bord faisant face au personnage.
3. Résout l'interaction demandée (`call_ear`, `text_view`, `drink_handle`, `drink_bottle`, `read_open`, `press_remote`, etc.) avec `0.0 mm` d'erreur d'ancre et `0.0 mm` de pénétration des phalanges :

| Surface (`rennrat-house-1`) | Pièce | Posture auto | Objet / Action | `anchorErrMm` | `maxPenMm` |
|---|---|---|---|---|---|
| `coffee_table` (`coffee-table-acc698`) | `Salon familial lavande` | `seated` | `slop_smartphone` (`call_ear`) | **`0.0 mm`** | **`0.0 mm`** |
| `desk` (`office-desk-021eb3` + chaise) | `Chambre et bureau de jeu` | `seated` | `slop_smartphone` (`text_view`) | **`0.0 mm`** | **`0.0 mm`** |
| `dining_table` (`dining-table-7af83a` + chaise) | `Cuisine familiale` | `seated` | `mug` (`drink_handle`) | **`0.0 mm`** | **`0.0 mm`** |
| `bedside` (`bedside-table-740c6b`) | `Chambre et bureau de jeu` | `seated` | `slop_smartphone` (`call_ear`) | **`0.0 mm`** | **`0.0 mm`** |

- Rendu visuel généré dans `.local/generalization/studio_surface_anchors_auto_place.png`.

---

## 7. Vérification complète du quartier `herytstory` (Projet 41 — `Herytstory · East Village Gardens`)

Le test de bout en bout [`tests/test_herytstory_full_site.mjs`](../tests/test_herytstory_full_site.mjs) vérifie les **3 bâtiments visitables** du quartier `herytstory` à leurs coordonnées monde réelles de Manhattan (`X: [1289, 1501]`, `Z: [2623, 2767]`, `laneZ = 2686`, `FLOOR = 0.24 m`) sur **Polyfork** (`front-desk-clerk-99f0c2.glb`, `skate-shop-owner-137ca9.glb`, `teen-player-37865e.glb`) et **VRM** (`VRM1_Constraint_Twist_Sample.vrm`) :

### Résultats sur les 11 surfaces de `herytstory-house-1`, `herytstory-house-2` et `shared-reception`

| Bâtiment (`setId`) | Pièce | Meuble (`assetId`) | Type | Posture auto | Objet / Action | Erreur Polyfork | Erreur VRM | Pénétration VRM |
|---|---|---|---|---|---|---|---|---|
| `herytstory-house-1` (`[1305, 2669]`) | `Séjour ouvert et cuisine intégrée` | `coffee-table-acc698` | `coffee_table` | `seated` | `tv_remote` (`point_remote`) | **`0.0 mm`** | **`0.0 mm`** | **`0.0 mm`** |
| `herytstory-house-1` | `Séjour ouvert et cuisine intégrée` | `kitchen-island-47f4c8` | `counter` | `standing` | `mug` (`drink_handle`) | **`0.0 mm`** | **`0.0 mm`** | **`0.0 mm`** |
| `herytstory-house-1` | `Suite aux boiseries claires` | `bedside-table-740c6b` | `bedside` | `seated` | `slop_smartphone` (`call_ear`) | **`0.0 mm`** | **`0.0 mm`** | **`0.0 mm`** |
| `herytstory-house-1` | `Bureau vitré` | `office-desk-021eb3` + chaise | `desk` | `seated` | `book` (`read_held`) | **`0.0 mm`** | **`0.0 mm`** | **`0.0 mm`** |
| `herytstory-house-2` (`[1327, 2669]`) | `Salon contemporain` | `low-media-unit-645e61` | `media_unit` | `seated` | `tv_remote` (`point_remote`) | **`0.0 mm`** | **`0.0 mm`** | **`0.0 mm`** |
| `herytstory-house-2` | `Cuisine avec îlot` | `dining-table-7af83a` + chaise | `dining_table` | `seated` | `water_bottle` (`drink_vessel`) | **`0.0 mm`** | **`0.0 mm`** | **`0.0 mm`** |
| `herytstory-house-2` | `Suite et dressing` | `bedside-table-740c6b` | `bedside` | `seated` | `slop_smartphone` (`call_ear`) | **`0.0 mm`** | **`0.0 mm`** | **`0.0 mm`** |
| `shared-reception` (`[1474, 2720]`, `rot = π`) | `Café` | `servery-counter-3afbb9` | `counter` | `standing` | `mug` (`drink_handle`) | **`0.0 mm`** | **`0.0 mm`** | **`0.0 mm`** |
| `shared-reception` | `Café` | `folding-dining-table-7b68ce` + chaise | `dining_table` | `seated` | `water_bottle` (`drink_vessel`) | **`0.0 mm`** | **`0.0 mm`** | **`0.0 mm`** |
| `shared-reception` | `Réception` | `reception-desk-3d6913` (`topY = 1.05 m`) | `counter` | `standing` | `mug` (`drink_handle`) | **`0.0 mm`** | **`0.0 mm`** | **`0.0 mm`** |
| `shared-reception` | `Réception` | `sideboard-dd343b` (`rot = -π/2`) | `counter` | `standing` | `mug` (`drink_handle`) | **`0.0 mm`** | **`0.0 mm`** | **`0.0 mm`** |

### Interactions multi-personnages et navigation vérifiées dans `herytstory`
- **Échange d'objet à 2 personnages (`solveHandover`, `sheet`) au comptoir d'accueil de `shared-reception` (`[1468, 0.24, 2716]`)** : transfert d'autorité unique `avatar_a -> avatar_b` à la frame `96` avec `0.5 mm` d'erreur côté donneur et `0.7 mm` côté receveur.
- **Emma en tailleur (`solveCase32EmmaGamingFrame`) aux coordonnées monde réelles de `herytstory-house-1` (`[1301.75, 0.24, 2666.25]`)** : `leftErrMm: 0.0 mm`, `rightErrMm: 0.0 mm`.
- **Ancres de navigation rue/trottoir (`navigationAnchors`)** : relient `herytstory-house-1` (côté Sud) et `shared-reception` (côté Nord, tourné de `180°`) aux trottoirs et à la chaussée privée `laneZ = 2686`.
- Rendu visuel généré dans `.local/generalization/herytstory_site_verification.png`.

---

## 8. Contrôleur Biomécanique de Naturalité des Membres (`enforceAnatomicalPostureNaturalness`)

Le module [`frontend/src/anatomicalPostureGuard.ts`](../frontend/src/anatomicalPostureGuard.ts) inspecte et corrige automatiquement tous les segments corporels (Polyfork 31 os et VRM 0.x/1.0) à chaque frame :
1. **Décomposition Swing-Twist préservant la position de l'enfant (`0.000 mm` de dérive)** :
   Pour tout os (`UpperArm`, `LowerArm`, `UpperLeg`, `LowerLeg`) d'axe enfant unitaire $a$ et rotation locale $q$ :
   $$q_{\text{swing}} = \text{setFromUnitVectors}(a, q \cdot a), \quad q_{\text{twist}} = q_{\text{swing}}^{-1} \cdot q$$
   La composante axiale $q_{\text{twist}}$ est bornée aux limites anatomiques humaines (`[-52°, +52°]` sur `UpperArm`, `[-72°, +72°]` sur `LowerArm`, `[-32°, +32°]` sur `UpperLeg`, `[-25°, +25°]` sur `LowerLeg`) en restaurant le quaternion monde de l'avant-bras après correction du bras supérieur.
2. **Garde-fou du plan de pliage du coude (`correctUnnaturalElbowPlane`)** :
   Empêche les coudes « aile de poulet » ou rentrés dans le buste en faisant pivoter le triangle `(UpperArm, LowerArm)` autour de la corde `Épaule -> Poignet` vers le pôle anatomique bas-extérieur (`0.000 mm` de déplacement du poignet).
3. **Cône de flexion/déviation du poignet (`clampWristBrokenAngleAndTwist`)** :
   Impose un angle maximal de `60°` entre l'axe de l'avant-bras (`Elbow -> Wrist`) et l'axe distal de la paume.

---

## 9. Étape 1 — Enchaînement continu « Rue / Trottoir $\to$ Porte $\to$ Pièce $\to$ Meuble $\to$ Interaction »

Dans [`frontend/src/slopStudioAdapter.ts`](../frontend/src/slopStudioAdapter.ts) :
- **`buildStudioRouteToSurface(catalog, surfaceAnchor, options)`** : construit automatiquement la polyligne continue reliant les `navigationAnchors` extérieurs (`lane` $\to$ `sidewalk` $\to$ `walkway` $\to$ `entrance`) au seuil intérieur de la porte d'entrée (`+1.25 m`) puis au point d'interaction devant le meuble (`surfaceAnchor` ou chaise `sit` associée).
- **`applyStudioWalkingGait(sessionOrAvatar, phaseRad, options)`** : cycle de marche bipède analytique (IK 2-segments des jambes avec levé de pied, flexion du genou, oscillation verticale du bassin, balancement contralatéral des bras et garde-fou biomécanique).
- **`solveStudioNavigationAndInteractionFrame(req)`** : résout sur une timeline unique les 3 phases `"walking_from_street"` $\to$ `"settling_at_surface"` $\to$ `"interacting"` (`0.0..2.0 mm` d'erreur de contact, `isNatural: true` sur Polyfork et VRM).

---

## 10. Étape 2 — Posture allongée (`sleep` sur les lits) & Échange bilatéral au comptoir

Dans [`frontend/src/slopStudioAdapter.ts`](../frontend/src/slopStudioAdapter.ts) :
- **`applyStudioPosture(session, "sleep")` & `placeOnStudioPostureAnchor(sessionOrAvatar, postureAnchor)`** : place automatiquement un personnage Polyfork ou VRM sur n'importe quelle ancre de lit (`double-bed`, `single-bed`, `hospital-bed`, `action: "sleep"`), oriente le bassin et le buste à l'horizontale sur le matelas (`hipsY = 0.67 m`, `headY = 0.69..0.72 m`), incline légèrement la tête sur l'oreiller et repose les deux bras le long du corps.
- **`placeAndSolveCounterHandover(req)`** : positionne automatiquement le Donneur (`Donor`) et le Receveur (`Receiver`) face à face de part et d'autre d'un comptoir ou îlot (`kitchen-island-47f4c8`, `reception-desk-3d6913`, `servery-counter-3afbb9`) et résout le passage d'objet (`solveHandover`, autorité unique `avatar_a` $\to$ `avatar_b`, `0.8..1.1 mm` d'erreur au moment du transfert).

---

## 11. Étape 3 — Pont d'intégration directe pour `slop-newyork` (`applyKimodoInteractionToSlopRuntime`)

Le module [`frontend/src/slopNewYorkRuntimeBridge.ts`](../frontend/src/slopNewYorkRuntimeBridge.ts) (exporté dans [`frontend/dist-lib/kimodo-interaction.js`](../frontend/dist-lib/kimodo-interaction.js)) fournit la fonction clé en main `applyKimodoInteractionToSlopRuntime(runtime, state)` directement compatible avec `FilmRuntime.evaluateFrame(frame)` de `~/Musique/slop-newyork/studio/runtime/main.mjs` :

```js
import { applyKimodoInteractionToSlopRuntime } from "./kimodo-interaction.mjs";

// Dans FilmRuntime.evaluateFrame(frame) (remplace applyPose + attachProps) :
const bridgeReport = applyKimodoInteractionToSlopRuntime(this, state);
```

Vérifié de bout en bout par [`tests/test_studio_steps_1_2_3_end_to_end.mjs`](../tests/test_studio_steps_1_2_3_end_to_end.mjs) sur les 3 scènes de `resolve32.mjs` (`SCENE_01` Sarah `0.0 mm`, `SCENE_02` Léo `4.6 mm`, `SCENE_03` Emma `0.0 mm`, toutes `< 25 mm` et `isNatural: true`).
