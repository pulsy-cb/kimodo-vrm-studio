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
