# PJT SCAN — Guide d'utilisation de la chaîne d'upload (`scripts/upload_scan.py`)

Ce guide explique comment exécuter automatiquement la chaîne de fin de scan 3D pour le projet **PJT SCAN** (homologation véhicules PMR) vers **Google Drive (`rclone`)** et **Supabase** (Storage + PostgreSQL).

---

## 1. Prérequis

- **Python 3.9+**
- **rclone** installé et configuré avec un remote nommé `gdrive` (facultatif si vous utilisez `--skip-drive`).
- Le fichier `.env` configuré à la racine du dépôt (à partir de `.env.example`).

### Installation des dépendances Python

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
```

### Configuration du fichier `.env`

Copiez `.env.example` en `.env` et renseignez vos identifiants Supabase (ne committez **jamais** `.env`) :

```env
SUPABASE_URL=https://<votre-project-ref>.supabase.co
SUPABASE_SECRET_KEY=<votre-cle-secrete-sb_secret-ou-service_role>
STORAGE_WEB_BASE_URL=https://<votre-project-ref>.supabase.co/storage/v1/object/public/scans
```

> Le script est compatible aussi bien avec les nouvelles clés secrètes Supabase (`sb_secret_...`) qu'avec les anciennes clés JWT `service_role`.

---

## 2. Étapes exécutées par `scripts/upload_scan.py`

1. **Validation préalable** : vérifie l'existence de la session (`sessions_scan`) et de l'opérateur (`utilisateurs`) dans Supabase, ainsi que le format du fichier brut (`.e57`, `.ply`, `.stl`, `.obj`).
2. **Empreinte SHA-256 par blocs** : lit le fichier brut par blocs de 8 Mio (compatible fichiers > 2 Go sans saturer la RAM), calcule sa taille en Mo et écrit `<nom_du_fichier>.sha256` à côté du fichier source. **Aucun fichier source local n'est jamais modifié ni supprimé.**
3. **Archivage Google Drive (`rclone copy`)** *(sauf si `--skip-drive`)* : copie le fichier brut + son `.sha256` vers `gdrive:SCAN/<code_vehicule>/<nom_test>/01_brut/` avec `--checksum` et retries automatiques. En cas de coupure réseau, relancez simplement la même commande pour reprendre sans perte.
4. **Upload Potree vers Supabase Storage** *(si `--potree-dir` est fourni)* :
   - Vérifie **avant tout transfert** qu'aucun fichier du dossier ne dépasse **50 Mo** (limite Supabase Storage).
   - Uploade récursivement tout le dossier dans le bucket public `scans` sous `<code_vehicule>/<nom_test>/02_potree/` avec `x-upsert: true`.
5. **Enregistrement en base (`fichiers_3d`)** : insère les métadonnées exactes (`session_id`, `etape`, `protocole_traitement`, `type_fichier`, `format`, `url_stockage_web`, `url_archive_drive`, `taille_mo`, `hash_sha256`, `version`) pour le fichier brut et, le cas échéant, pour l'export `potree_web`.
6. **Journal d'audit (`logs_audit`)** : ajoute une ligne avec `action = 'UPLOAD_BRUT'` et les détails JSON (hash SHA-256, nom du fichier, taille, URLs).
7. **Transition de statut (`sessions_scan`)** : passe `sessions_scan.statut` à `'a_valider'`.

---

## 3. Utilisation en ligne de commande

### Paramètres

| Paramètre | Obligatoire | Description |
|---|---|---|
| `--session-id` | Oui | UUID de la session dans `sessions_scan` |
| `--code-vehicule` | Oui | Code dossier véhicule (ex. `TRAFIC_001`) |
| `--nom-test` | Oui | Nom du test (ex. `TEST_01_J1M_PROTO_A_EXT`) |
| `--raw-file` | Oui | Chemin du fichier brut (`.e57`, `.ply`, `.stl`, `.obj`) |
| `--operateur-id` | Oui | UUID de l'opérateur dans `utilisateurs` |
| `--potree-dir` | Non | Dossier converti avec PotreeConverter 1.7 |
| `--skip-drive` | Non | Ignore `rclone copy` (test local sans Google Drive) |
| `--protocole-traitement` | Non | `aucun` (défaut), `protocole_A_pro` ou `protocole_B_gratuit` |
| `--version` | Non | Numéro de version explicite (défaut : incrément automatique) |

### Exemple complet (production avec Google Drive + Potree)

```powershell
python scripts/upload_scan.py `
  --session-id 0788abeb-c627-4250-b5e8-cac18c780a69 `
  --code-vehicule TRAFIC_001 `
  --nom-test TEST_01_J1M_PROTO_A_EXT `
  --raw-file "D:\Scans\TRAFIC_001\scan_ext.e57" `
  --potree-dir "D:\Scans\TRAFIC_001\potree_output" `
  --operateur-id ce4afc85-c88f-4252-983b-3f3b811028d1
```

### Exemple local sans `rclone` (`--skip-drive`)

```powershell
python scripts/upload_scan.py `
  --session-id 0788abeb-c627-4250-b5e8-cac18c780a69 `
  --code-vehicule TRAFIC_001 `
  --nom-test TEST_01_J1M_PROTO_A_EXT `
  --raw-file ".\potree_output\test_trafic_001.ply" `
  --operateur-id ce4afc85-c88f-4252-983b-3f3b811028d1 `
  --skip-drive
```

---

## 4. Test rapide bout-en-bout (`scripts/test_upload.py`)

Un script dédié génère un faux nuage de points `.ply` léger (~15 Ko) dans `potree_output/` (ignoré par `.gitignore`) et exécute toute la chaîne avec `--skip-drive` sur la session test `TRAFIC_001` déjà présente dans Supabase :

```powershell
# Test simple (fichier brut .ply + SHA-256 + fichiers_3d + logs_audit + statut 'a_valider')
python scripts/test_upload.py

# Test complet incluant un mini dossier Potree uploadé dans le bucket Supabase Storage "scans"
python scripts/test_upload.py --with-potree
```

---

## 5. Règles de sécurité & bonnes pratiques

- **Aucune suppression locale** : le script n'efface jamais vos scans sources (`.e57`, `.ply`, `.stl`, `.obj`) ni vos dossiers Potree.
- **Git propre** : `.env`, les formats 3D (`*.e57`, `*.ply`, `*.stl`, `*.obj`, `*.step`, `*.iges`) et `potree_output/` sont exclus dans `.gitignore`.
- **Reprise sur incident réseau** : `rclone copy --checksum` et l'en-tête `x-upsert: true` de Supabase Storage permettent de relancer la commande autant de fois que nécessaire sans perte de données.
