#!/usr/bin/env python3
"""Script de test bout-en-bout pour `scripts/upload_scan.py` (PJT SCAN).

Génère un faux fichier `.ply` léger (~15 Ko, valide au format ASCII PLY) dans
`potree_output/` (déjà exclu par `.gitignore`) puis lance `scripts/upload_scan.py`
avec `--skip-drive` sur la session de test existante (`TRAFIC_001`) dans Supabase.

Options :
- `--with-potree` : génère aussi un mini dossier Potree 1.7 factice (< 5 Ko)
  pour tester l'upload récursif dans le bucket Supabase Storage `scans`.
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path
from typing import Any, Optional

# Permet d'importer les utilitaires de scripts/upload_scan.py quel que soit le cwd
SCRIPT_DIR = Path(__file__).resolve().parent
PROJECT_ROOT = SCRIPT_DIR.parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from upload_scan import SupabaseClient, load_config  # noqa: E402

DEFAULT_CODE_VEHICULE = "TRAFIC_001"


def generate_mock_ply(output_path: Path, nx: int = 25, ny: int = 20) -> Path:
    """Génère un nuage de points `.ply` ASCII léger (~15 Ko) simulant une rampe PMR."""
    output_path.parent.mkdir(parents=True, exist_ok=True)
    num_vertices = nx * ny

    lines = [
        "ply",
        "format ascii 1.0",
        "comment PJT SCAN - fichier PLY factice de test (rampe PMR synthetique)",
        f"element vertex {num_vertices}",
        "property float x",
        "property float y",
        "property float z",
        "property uchar red",
        "property uchar green",
        "property uchar blue",
        "end_header",
    ]

    # Rampe synthétique de pente ~11.3° (< 14.04° réglementaire), largeur ~0.80 m
    for ix in range(nx):
        x = round(ix * 0.05, 4)        # longueur 0 -> 1.20 m
        z = round(x * 0.20, 4)         # pente 20 % (~11.31°)
        for iy in range(ny):
            y = round(iy * 0.042, 4)   # largeur ~0.80 m (>= 730 mm)
            lines.append(f"{x:.4f} {y:.4f} {z:.4f} 40 160 220")

    output_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return output_path


def generate_mock_potree_dir(output_dir: Path) -> Path:
    """Crée un mini dossier Potree 1.7 factice (< 5 Ko) pour tester l'upload Storage."""
    data_dir = output_dir / "data" / "r"
    data_dir.mkdir(parents=True, exist_ok=True)

    cloud_js = {
        "version": "1.7",
        "octreeDir": "data",
        "boundingBox": {
            "lx": 0.0, "ly": 0.0, "lz": 0.0,
            "ux": 1.2, "uy": 0.8, "uz": 0.25,
        },
        "pointAttributes": ["POSITION_CARTESIAN", "COLOR_PACKED"],
        "spacing": 0.05,
        "scale": 0.001,
        "hierarchyStepSize": 5,
        "points": 500,
    }
    (output_dir / "cloud.js").write_text(
        json.dumps(cloud_js, indent=2) + "\n",
        encoding="utf-8",
    )
    (data_dir / "r.hrc").write_bytes(b"\x01\x00\x00\x00\xf4\x01\x00\x00")
    (data_dir / "r.bin").write_bytes(b"\x00" * 1024)
    return output_dir


def resolve_test_session(
    client: SupabaseClient,
    code_vehicule: str,
) -> dict[str, Any]:
    """Récupère automatiquement la session de test existante pour `code_vehicule`."""
    veh_resp = client.http.get(
        f"{client.config.supabase_url}/rest/v1/vehicules",
        headers=client._headers(),
        params={"code_dossier": f"eq.{code_vehicule}", "select": "id,code_dossier,modele"},
        timeout=client.timeout,
    )
    client._raise_for_supabase_error(veh_resp, "recherche véhicule test")
    vehicules = veh_resp.json()
    if not vehicules:
        raise RuntimeError(
            f"Aucun véhicule trouvé avec code_dossier='{code_vehicule}'. "
            "Passez --session-id et --operateur-id manuellement."
        )

    vehicule = vehicules[0]
    sess_resp = client.http.get(
        f"{client.config.supabase_url}/rest/v1/sessions_scan",
        headers=client._headers(),
        params={
            "vehicule_id": f"eq.{vehicule['id']}",
            "select": "id,nom_test,operateur_id,statut",
            "order": "created_at.desc",
            "limit": "1",
        },
        timeout=client.timeout,
    )
    client._raise_for_supabase_error(sess_resp, "recherche session test")
    sessions = sess_resp.json()
    if not sessions:
        raise RuntimeError(
            f"Aucune session trouvée pour le véhicule '{code_vehicule}'."
        )

    return {
        "vehicule": vehicule,
        "session": sessions[0],
    }


def main(argv: Optional[list[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        prog="test_upload.py",
        description="Génère un faux fichier .ply léger et teste scripts/upload_scan.py avec --skip-drive.",
    )
    parser.add_argument(
        "--code-vehicule",
        default=DEFAULT_CODE_VEHICULE,
        help=f"Code dossier véhicule à utiliser (défaut: {DEFAULT_CODE_VEHICULE})",
    )
    parser.add_argument("--session-id", default=None, help="UUID explicite de la session (optionnel)")
    parser.add_argument("--nom-test", default=None, help="Nom explicite du test (optionnel)")
    parser.add_argument("--operateur-id", default=None, help="UUID explicite de l'opérateur (optionnel)")
    parser.add_argument(
        "--with-potree",
        action="store_true",
        help="Génère et uploade aussi un mini dossier Potree factice dans le bucket 'scans'",
    )
    args = parser.parse_args(argv)

    config = load_config()
    client = SupabaseClient(config)

    session_id = args.session_id
    nom_test = args.nom_test
    operateur_id = args.operateur_id

    if not (session_id and nom_test and operateur_id):
        resolved = resolve_test_session(client, args.code_vehicule)
        session = resolved["session"]
        session_id = session_id or session["id"]
        nom_test = nom_test or session["nom_test"]
        operateur_id = operateur_id or session["operateur_id"]

    # Génération dans potree_output/ (exclu par .gitignore, jamais supprimé)
    raw_ply = generate_mock_ply(PROJECT_ROOT / "potree_output" / f"test_{args.code_vehicule.lower()}.ply")
    size_ko = raw_ply.stat().st_size / 1024
    print(f"[TEST] Faux fichier PLY généré : {raw_ply} ({size_ko:.1f} Ko)")

    cmd = [
        sys.executable,
        str(SCRIPT_DIR / "upload_scan.py"),
        "--session-id",
        session_id,
        "--code-vehicule",
        args.code_vehicule,
        "--nom-test",
        nom_test,
        "--raw-file",
        str(raw_ply),
        "--operateur-id",
        operateur_id,
        "--skip-drive",
    ]

    if args.with_potree:
        mock_potree = generate_mock_potree_dir(PROJECT_ROOT / "potree_output" / "mock_potree_test")
        print(f"[TEST] Mini dossier Potree généré : {mock_potree}")
        cmd.extend(["--potree-dir", str(mock_potree)])

    print("[TEST] Lancement de scripts/upload_scan.py...")
    proc = subprocess.run(cmd)
    if proc.returncode != 0:
        print(f"[TEST] ÉCHEC (code retour {proc.returncode}).", file=sys.stderr)
        return proc.returncode

    # Vérification rapide dans Supabase
    sess_check = client.http.get(
        f"{client.config.supabase_url}/rest/v1/sessions_scan",
        headers=client._headers(),
        params={"id": f"eq.{session_id}", "select": "id,nom_test,statut"},
        timeout=client.timeout,
    )
    client._raise_for_supabase_error(sess_check, "vérification finale sessions_scan")
    statut = sess_check.json()[0]["statut"]

    files_check = client.http.get(
        f"{client.config.supabase_url}/rest/v1/fichiers_3d",
        headers=client._headers(),
        params={
            "session_id": f"eq.{session_id}",
            "select": "id,type_fichier,format,taille_mo,hash_sha256,url_stockage_web,version",
            "order": "date_upload.desc",
            "limit": "5",
        },
        timeout=client.timeout,
    )
    client._raise_for_supabase_error(files_check, "vérification finale fichiers_3d")

    print("\n[TEST] SUCCÈS — Vérification Supabase :")
    print(f"  - Session {session_id} ({nom_test}) -> statut = '{statut}'")
    print(f"  - Dernières entrées fichiers_3d ({len(files_check.json())}) :")
    for row in files_check.json():
        print(
            f"      • v{row['version']} | {row['type_fichier']} ({row['format']}) | "
            f"{row['taille_mo']} Mo | sha256={row['hash_sha256'][:12]}... | "
            f"web={row['url_stockage_web']}"
        )
    print(f"  - Fichier source conservé localement : {raw_ply}")
    print(f"  - Empreinte générée localement       : {raw_ply.with_name(raw_ply.name + '.sha256')}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
