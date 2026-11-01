# Pipeline vidéo : casting, décor, plans, QA (réutilisable pour n'importe quel projet)

Chaque étape est pilotée par des **données** (JSON) et vérifiable. Un autre agent, sur une autre vidéo, ne change aucun code : il produit ces fichiers.

| Étape | Commande | Entrée | Sortie |
|---|---|---|---|
| 1. Casting | `node scripts/polyfork_assets.mjs cast <projectId> [--pin CHAR=assetId]` | personnages de l'histoire (API 8005) | `frontend/public/casts/<id>.json` (+ GLB en cache, SHA256 dans `config/polyfork-pins.json`) |
| 2. Décor | `node scripts/studio-decor.mjs resolve --project <id> --api http://127.0.0.1:8005` (dans `slop-newyork`) | sets de l'histoire | `.local/studio-decor/<id>.decor.json` : lieu + pièce réels de la ville, confiance, alternatives |
| 2b. Vérif décor | `node scripts/studio-decor.mjs inspect --from <decor.json>` | décor résolu | PNG (plan + vues de chaque pièce) + `review.json` pour un modèle vision |
| 3. Plans | écrire `frontend/public/shotlists/<id>.json` | découpage | liste de plans |
| 4. QA caméra | `node scripts/render_project_<id>_short.mjs <id> --qa` | shot list | `.local/generalization/qa_<id>/{review.json,montage.png}` |
| 5. Correction auto | `... --autofix` | plans en échec | angles/distances alternatifs réécrits dans la shot list |
| 6. Rendu | `node scripts/render_project_<id>_short.mjs <id>` | tout | MP4 |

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
- Les GLB Polyfork ne sont pas versionnés (licence : pas de redistribution des fichiers). Seuls les SHA256 le sont.
- Les surcharges manuelles (`--pin`, `studio/decor/overrides/<id>.json`) l'emportent toujours sur le choix automatique.
- Confiance `low` d'un décor = repli procédural + revue obligatoire, jamais un choix silencieux.
