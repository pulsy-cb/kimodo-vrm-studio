# Pipeline vidéo : casting, décor, plans, QA (réutilisable pour n'importe quel projet)

Chaque étape est pilotée par des **données** (JSON) et vérifiable. Un autre agent, sur une autre vidéo, ne change aucun code : il produit ces fichiers.

| Étape | Commande | Entrée | Sortie |
|---|---|---|---|
| 1. Casting | Écrire `frontend/public/casts/<id>.json` | personnages de l'histoire (API 8005) | `frontend/public/casts/<id>.json` (modèles `.vrm` + `scale`/`tint` par rôle) |
| 2. Décor | `node scripts/studio-decor.mjs resolve --project <id> --api http://127.0.0.1:8005` (dans `slop-newyork`) | sets de l'histoire | `.local/studio-decor/<id>.decor.json` : lieu + pièce réels de la ville, confiance, alternatives |
| 2b. Vérif décor | `node scripts/studio-decor.mjs inspect --from <decor.json>` | décor résolu | PNG (plan + vues de chaque pièce) + `review.json` pour un modèle vision |
| 2c. Export décor | `node scripts/studio-decor.mjs export --location <locId> --out .../frontend/public/decor/<locId>.glb` | lieu de la ville | `.glb` + `.json` (pièces, ancres, mobilier) |
| 3. Mise en scène | écrire `frontend/public/stagings/<id>.json` | chorégraphie | accessoires (`props`), scènes, trajectoires (`waypoints`), regards (`lookAt`), mains IK (`leftHand`/`rightHand`) & interactions Kimodo (`kimodoInteraction`) |
| 4. Plans caméra | écrire `frontend/public/shotlists/<id>.json` | découpage | liste de plans + offsets `decor.stages` |
| 5. QA caméra | `node scripts/render_short_project.mjs <id> --qa` | staging + shotlist | `.local/generalization/qa_<id>/{review.json,montage.png}` |
| 6. Correction auto | `node scripts/render_short_project.mjs <id> --autofix` | plans en échec | angles/distances alternatifs réécrits dans la shot list |
| 7. Rendu & 3D Live | `node scripts/render_short_project.mjs <id>` / `?project=<id>` | les 3 JSON | `.local/generalization/short_<id>_fastcut.mp4` + viewer 3D interactif dans le navigateur |

## Shot list (`shotlist-1`)
Un plan = `{ id, label, startFrame, endFrame, easing, shakeIntensity, from, to, subjects, frame? }`.
- `subjects` : ce que le plan doit montrer (le premier = le sujet du plan). Un plan sans sujet est signalé en erreur par le QA : rien n'a pu être vérifié.
- `frame` (recommandé) : cadrage **relatif au sujet**, calculé à chaque image à partir de sa vraie position : `{ subject, shot: close|medium|wide|insert, azimuthDeg, elevationDeg, dollyPush, distanceScale }`. La caméra ne peut plus rater un personnage qui bouge.
- `from`/`to` : cadrage absolu, utilisé sans `frame`.

Sujets connus : `CHAR_<id de l'histoire>` (personnages) et `PROP_*` (accessoires déclarés par le script de rendu).

## QA : deux niveaux complémentaires
1. **Géométrique, déterministe** (`frontend/src/directorQa.ts`) : sujet dans le champ, tête coupée, trop petit, vu de dos, occulté par un mur ou un objet, caméra dans la géométrie ou sous le sol, sujet absent de la scène.
2. **Vision (à faire par un modèle multimodal)** : lire `montage.png` et répondre à `visionQuestions` de `review.json` (bon personnage ? sujet lisible ? placement plausible ? décor conforme ?).
   Le géométrique ne juge pas la lisibilité : un accessoire peut passer tous les tests de taille et rester un aplat de mur. **Un plan n'est valide que si les deux niveaux passent.**

## Règles apprises
- Les modèles de personnages sont exclusivement des avatars `.vrm` (`VRM1_Constraint_Twist_Sample.vrm`, `Seed-san.vrm`, ou tout `.vrm` importé).
- Les surcharges manuelles (`studio/decor/overrides/<id>.json`) l'emportent toujours sur le choix automatique.
- Confiance `low` d'un décor = repli procédural + revue obligatoire, jamais un choix silencieux.
