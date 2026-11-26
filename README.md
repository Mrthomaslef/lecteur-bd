<img src="assets/icon.svg" width="64" height="64" alt="">

# Lecteur BD

Liseuse de BD (PDF / CBZ) pensée pour le téléphone, qui lit directement le dossier
`Mon Drive / 06 - Loisirs / Bande dessinée` via l'API Google Drive (lecture seule).

- Bibliothèque par séries, tomes triés, vraies couvertures, recherche, « Reprendre la lecture »
- **Lecture case par case** (détection automatique des cases, zoom sur chaque case, reste de la planche assombri) ; double-tap = planche entière
- Lecteur plein écran : glisser / taper à droite-gauche, pincer ou double-tap pour zoomer, paysage = largeur
- Progression mémorisée, albums gardés hors-ligne (12 derniers), album suivant pré-téléchargé
- Aucune BD n'est stockée dans ce dépôt : tout reste dans le Drive.

Couvertures : miniatures JPEG nommées `<id du fichier Drive>.jpg` dans le sous-dossier
`_Couvertures (app BD)` (générées avec `pdftoppm`). Pour un nouvel album, l'app crée la
couverture elle-même à la première ouverture.

https://mrthomaslef.github.io/lecteur-bd/
