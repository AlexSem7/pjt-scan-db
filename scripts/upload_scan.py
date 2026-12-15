#!/usr/bin/env python3
"""Chaîne automatisée de fin de scan 3D — Projet PJT SCAN (homologation PMR).

Étapes exécutées :
1. Validation des arguments, de la session et de l'opérateur dans Supabase.
2. Vérification du fichier brut, calcul taille (Mo) + SHA-256 par blocs (> 2 Go)
   et écriture du fichier `<nom>.sha256` à côté du fichier source (sans jamais
   supprimer ni modifier le fichier source).
3. Archivage optionnel sur Google Drive via `rclone copy` (`--skip-drive` pour ignorer).
4. Vérification taille <= 50 Mo/fichier et upload récursif du dossier Potree vers
   le bucket Supabase Storage `scans` (`<code_vehicule>/<nom_test>/02_potree/`).
5. Insertion des métadonnées dans `fichiers_3d`.
6. Traçabilité dans `logs_audit` (`action = 'UPLOAD_BRUT'`).
7. Mise à jour de `sessions_scan.statut` à `'a_valider'`.
"""

from __future__ import annotations

import argparse
import hashlib
import logging
import mimetypes
import os
import re
import shutil
import subprocess
import sys
import time
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Optional
from urllib.parse import quote

import requests
from dotenv import load_dotenv

# ---------------------------------------------------------------------------
# Constantes métier PJT SCAN
# ---------------------------------------------------------------------------

ALLOWED_RAW_EXTENSIONS: dict[str, tuple[str, str]] = {
    ".e57": ("E57", "nuage_brut"),
    ".ply": ("PLY", "nuage_brut"),
    ".stl": ("STL", "maillage"),
    ".obj": ("OBJ", "maillage"),
}

ALLOWED_PROTOCOLES_TRAITEMENT = ("aucun", "protocole_A_pro", "protocole_B_gratuit")

SUPABASE_STORAGE_BUCKET = "scans"
MAX_SUPABASE_FILE_BYTES = 50 * 1024 * 1024  # 50 Mo (limite Supabase Storage)
SHA256_CHUNK_SIZE = 8 * 1024 * 1024         # 8 Mio par bloc (faible empreinte RAM)
DEFAULT_RCLONE_REMOTE_ROOT = "gdrive:SCAN"

SAFE_SEGMENT_RE = re.compile(r"^[A-Za-z0-9._-]+$")

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    datefmt="%H:%M:%S",
)
logger = logging.getLogger("pjt_scan.upload")


# ---------------------------------------------------------------------------
# Configuration (.env)
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class SupabaseConfig:
    supabase_url: str
    supabase_secret_key: str
    storage_web_base_url: str
    storage_bucket: str = SUPABASE_STORAGE_BUCKET


def load_config(env_path: Optional[Path] = None) -> SupabaseConfig:
    """Charge la configuration depuis `.env` sans jamais afficher la clé secrète."""
    project_root = Path(__file__).resolve().parent.parent
    candidate_env = env_path if env_path else project_root / ".env"

    if candidate_env.is_file():
        load_dotenv(dotenv_path=candidate_env, override=False)
    else:
        load_dotenv(override=False)

    supabase_url = os.getenv("SUPABASE_URL", "").strip().rstrip("/")
    secret_key = os.getenv("SUPABASE_SECRET_KEY", "").strip()
    storage_web_base_url = os.getenv("STORAGE_WEB_BASE_URL", "").strip().rstrip("/")

    missing = [
        name
        for name, val in (
            ("SUPABASE_URL", supabase_url),
            ("SUPABASE_SECRET_KEY", secret_key),
            ("STORAGE_WEB_BASE_URL", storage_web_base_url),
        )
        if not val
    ]
    if missing:
        raise RuntimeError(
            "Variables d'environnement manquantes dans .env : "
            + ", ".join(missing)
            + ". Copiez .env.example en .env et renseignez vos identifiants."
        )

    return SupabaseConfig(
        supabase_url=supabase_url,
        supabase_secret_key=secret_key,
        storage_web_base_url=storage_web_base_url,
    )


# ---------------------------------------------------------------------------
# Validations d'entrée
# ---------------------------------------------------------------------------

def validate_uuid(value: str, label: str) -> str:
    try:
        return str(uuid.UUID(value))
    except ValueError as exc:
        raise ValueError(f"{label} invalide (UUID attendu) : {value!r}") from exc


def validate_path_segment(value: str, label: str) -> str:
    cleaned = value.strip()
    if not cleaned or not SAFE_SEGMENT_RE.match(cleaned) or ".." in cleaned:
        raise ValueError(
            f"{label} invalide ({value!r}). "
            "Utilisez uniquement lettres, chiffres, '.', '_' ou '-'."
        )
    return cleaned


def validate_raw_file(raw_file: Path) -> tuple[str, str]:
    """Vérifie l'existence et l'extension du fichier brut.

    Retourne `(format_sql, type_fichier)` compatibles avec la table `fichiers_3d`.
    """
    if not raw_file.exists():
        raise FileNotFoundError(f"Fichier brut introuvable : {raw_file}")
    if not raw_file.is_file():
        raise ValueError(f"Le chemin --raw-file n'est pas un fichier : {raw_file}")

    ext = raw_file.suffix.lower()
    if ext not in ALLOWED_RAW_EXTENSIONS:
        allowed = ", ".join(sorted(ALLOWED_RAW_EXTENSIONS))
        raise ValueError(
            f"Extension non supportée : {ext or '(aucune)'}. Formats autorisés : {allowed}"
        )
    return ALLOWED_RAW_EXTENSIONS[ext]


# ---------------------------------------------------------------------------
# Intégrité cryptographique (SHA-256 par blocs)
# ---------------------------------------------------------------------------

def bytes_to_mo(num_bytes: int) -> float:
    return round(num_bytes / (1024 * 1024), 2)


def compute_sha256_chunked(file_path: Path, chunk_size: int = SHA256_CHUNK_SIZE) -> tuple[str, int]:
    """Calcule le SHA-256 et la taille en octets par lecture séquentielle par blocs."""
    hasher = hashlib.sha256()
    total_bytes = 0
    with file_path.open("rb") as handle:
        while True:
            chunk = handle.read(chunk_size)
            if not chunk:
                break
            hasher.update(chunk)
            total_bytes += len(chunk)
    return hasher.hexdigest(), total_bytes


def write_sha256_sidecar(raw_file: Path, sha256_hex: str) -> Path:
    """Écrit `<nom>.sha256` à côté du fichier brut au format standard `sha256sum`."""
    sidecar_path = raw_file.with_name(f"{raw_file.name}.sha256")
    sidecar_path.write_text(f"{sha256_hex}  {raw_file.name}\n", encoding="utf-8")
    return sidecar_path


# ---------------------------------------------------------------------------
# Archivage Google Drive (rclone copy — non destructif et relançable)
# ---------------------------------------------------------------------------

def upload_raw_to_gdrive(
    raw_file: Path,
    sha256_file: Path,
    code_vehicule: str,
    nom_test: str,
    remote_root: str = DEFAULT_RCLONE_REMOTE_ROOT,
) -> str:
    """Copie le fichier brut et son `.sha256` sur Google Drive via `rclone copy`.

    Utilise `rclone copy` (jamais `move`) avec `--checksum` et retries pour
    permettre une reprise sûre après coupure réseau sans perte locale.
    """
    rclone_bin = shutil.which("rclone")
    if not rclone_bin:
        raise RuntimeError(
            "L'exécutable 'rclone' est introuvable dans le PATH. "
            "Installez/configurez rclone ou utilisez --skip-drive pour tester en local."
        )

    dest_dir = f"{remote_root.rstrip('/')}/{code_vehicule}/{nom_test}/01_brut/"
    files_to_copy = [raw_file, sha256_file]

    for src in files_to_copy:
        cmd = [
            rclone_bin,
            "copy",
            str(src),
            dest_dir,
            "--checksum",
            "--retries",
            "5",
            "--low-level-retries",
            "10",
            "--retries-sleep",
            "5s",
            "--stats",
            "10s",
            "--stats-one-line",
        ]
        logger.info("rclone copy : %s -> %s", src.name, dest_dir)
        try:
            subprocess.run(cmd, check=True)
        except subprocess.CalledProcessError as exc:
            raise RuntimeError(
                f"Échec rclone copy pour '{src.name}' (code retour {exc.returncode}). "
                "Aucun fichier local n'a été supprimé : vous pouvez relancer la même "
                "commande une fois le réseau rétabli pour reprendre sans perte."
            ) from exc

    return f"{dest_dir}{raw_file.name}"


# ---------------------------------------------------------------------------
# Client REST Supabase (compatible sb_secret_... et JWT service_role)
# ---------------------------------------------------------------------------

class SupabaseClient:
    """Client léger pour PostgREST et Supabase Storage via la clé secrète."""

    def __init__(self, config: SupabaseConfig, timeout: int = 120) -> None:
        self.config = config
        self.timeout = timeout
        self.http = requests.Session()

    def _headers(self, extra: Optional[dict[str, str]] = None) -> dict[str, str]:
        # Les nouvelles clés opaques `sb_secret_...` doivent être transmises dans
        # l'en-tête `apikey` uniquement (ne pas les mettre dans `Authorization: Bearer`).
        # Les anciennes clés JWT `service_role` nécessitent `apikey` + `Authorization`.
        headers: dict[str, str] = {
            "apikey": self.config.supabase_secret_key,
            "User-Agent": "pjt-scan-uploader/1.0",
        }
        if not self.config.supabase_secret_key.startswith("sb_"):
            headers["Authorization"] = f"Bearer {self.config.supabase_secret_key}"
        if extra:
            headers.update(extra)
        return headers

    @staticmethod
    def _raise_for_supabase_error(resp: requests.Response, context: str) -> None:
        if resp.ok:
            return
        try:
            detail = resp.json()
        except ValueError:
            detail = resp.text[:500]
        raise RuntimeError(f"Erreur Supabase ({context}) [HTTP {resp.status_code}] : {detail}")

    def verify_session_and_operator(self, session_id: str, operateur_id: str) -> dict[str, Any]:
        """Vérifie en amont que la session et l'opérateur existent bien en base."""
        sess_url = f"{self.config.supabase_url}/rest/v1/sessions_scan"
        resp_s = self.http.get(
            sess_url,
            headers=self._headers(),
            params={"id": f"eq.{session_id}", "select": "id,nom_test,statut,vehicule_id"},
            timeout=self.timeout,
        )
        self._raise_for_supabase_error(resp_s, "vérification sessions_scan")
        sessions = resp_s.json()
        if not sessions:
            raise ValueError(f"Session introuvable dans sessions_scan : {session_id}")

        op_url = f"{self.config.supabase_url}/rest/v1/utilisateurs"
        resp_o = self.http.get(
            op_url,
            headers=self._headers(),
            params={"id": f"eq.{operateur_id}", "select": "id,nom,role"},
            timeout=self.timeout,
        )
        self._raise_for_supabase_error(resp_o, "vérification utilisateurs")
        users = resp_o.json()
        if not users:
            raise ValueError(f"Opérateur introuvable dans utilisateurs : {operateur_id}")

        return {"session": sessions[0], "operateur": users[0]}

    def get_next_version(self, session_id: str, type_fichier: str) -> int:
        url = f"{self.config.supabase_url}/rest/v1/fichiers_3d"
        resp = self.http.get(
            url,
            headers=self._headers(),
            params={
                "session_id": f"eq.{session_id}",
                "type_fichier": f"eq.{type_fichier}",
                "select": "version",
                "order": "version.desc",
                "limit": "1",
            },
            timeout=self.timeout,
        )
        self._raise_for_supabase_error(resp, "lecture version fichiers_3d")
        rows = resp.json()
        if not rows or rows[0].get("version") is None:
            return 1
        return int(rows[0]["version"]) + 1

    def upload_storage_file(
        self,
        local_path: Path,
        object_path: str,
        max_retries: int = 3,
    ) -> None:
        """Uploade un fichier dans le bucket Supabase Storage `scans` (upsert activé)."""
        encoded_path = "/".join(quote(part, safe="") for part in object_path.split("/"))
        url = f"{self.config.supabase_url}/storage/v1/object/{self.config.storage_bucket}/{encoded_path}"

        mime_type, _ = mimetypes.guess_type(str(local_path))
        content_type = mime_type or "application/octet-stream"

        headers = self._headers(
            {
                "Content-Type": content_type,
                "x-upsert": "true",
            }
        )

        last_error: Optional[Exception] = None
        for attempt in range(1, max_retries + 1):
            try:
                with local_path.open("rb") as payload:
                    resp = self.http.post(
                        url,
                        headers=headers,
                        data=payload,
                        timeout=self.timeout,
                    )
                if resp.status_code in (429, 500, 502, 503, 504) and attempt < max_retries:
                    wait_s = 2 ** attempt
                    logger.warning(
                        "Upload Storage HTTP %s sur %s (tentative %d/%d), nouvel essai dans %ds...",
                        resp.status_code,
                        object_path,
                        attempt,
                        max_retries,
                        wait_s,
                    )
                    time.sleep(wait_s)
                    continue
                self._raise_for_supabase_error(resp, f"upload Storage {object_path}")
                return
            except requests.RequestException as exc:
                last_error = exc
                if attempt < max_retries:
                    wait_s = 2 ** attempt
                    logger.warning(
                        "Erreur réseau Storage sur %s (tentative %d/%d), nouvel essai dans %ds...",
                        object_path,
                        attempt,
                        max_retries,
                        wait_s,
                    )
                    time.sleep(wait_s)
                else:
                    raise RuntimeError(
                        f"Échec upload Supabase Storage pour '{object_path}' après {max_retries} tentatives : {exc}"
                    ) from last_error

    def insert_fichier_3d(self, record: dict[str, Any]) -> dict[str, Any]:
        url = f"{self.config.supabase_url}/rest/v1/fichiers_3d"
        resp = self.http.post(
            url,
            headers=self._headers(
                {
                    "Content-Type": "application/json",
                    "Prefer": "return=representation",
                }
            ),
            json=record,
            timeout=self.timeout,
        )
        self._raise_for_supabase_error(resp, "insertion fichiers_3d")
        rows = resp.json()
        return rows[0] if isinstance(rows, list) and rows else rows

    def insert_log_audit(
        self,
        session_id: str,
        utilisateur_id: str,
        action: str,
        details: dict[str, Any],
    ) -> dict[str, Any]:
        url = f"{self.config.supabase_url}/rest/v1/logs_audit"
        payload = {
            "session_id": session_id,
            "utilisateur_id": utilisateur_id,
            "action": action,
            "details": details,
        }
        resp = self.http.post(
            url,
            headers=self._headers(
                {
                    "Content-Type": "application/json",
                    "Prefer": "return=representation",
                }
            ),
            json=payload,
            timeout=self.timeout,
        )
        self._raise_for_supabase_error(resp, "insertion logs_audit")
        rows = resp.json()
        return rows[0] if isinstance(rows, list) and rows else rows

    def update_session_statut(self, session_id: str, statut: str = "a_valider") -> dict[str, Any]:
        url = f"{self.config.supabase_url}/rest/v1/sessions_scan"
        resp = self.http.patch(
            url,
            headers=self._headers(
                {
                    "Content-Type": "application/json",
                    "Prefer": "return=representation",
                }
            ),
            params={"id": f"eq.{session_id}"},
            json={"statut": statut},
            timeout=self.timeout,
        )
        self._raise_for_supabase_error(resp, "mise à jour sessions_scan.statut")
        rows = resp.json()
        return rows[0] if isinstance(rows, list) and rows else rows


# ---------------------------------------------------------------------------
# Traitement Potree (vérification <= 50 Mo + upload récursif)
# ---------------------------------------------------------------------------

def inspect_potree_directory(potree_dir: Path) -> tuple[list[Path], int, str]:
    """Vérifie le dossier Potree : aucun fichier > 50 Mo, calcule taille totale et SHA-256 global."""
    if not potree_dir.exists():
        raise FileNotFoundError(f"Dossier Potree introuvable : {potree_dir}")
    if not potree_dir.is_dir():
        raise ValueError(f"--potree-dir doit être un dossier : {potree_dir}")

    all_files = sorted(
        (p for p in potree_dir.rglob("*") if p.is_file()),
        key=lambda p: p.relative_to(potree_dir).as_posix(),
    )
    if not all_files:
        raise ValueError(f"Le dossier Potree est vide : {potree_dir}")

    oversized: list[tuple[str, float]] = []
    manifest_hasher = hashlib.sha256()
    total_bytes = 0

    for file_path in all_files:
        rel_posix = file_path.relative_to(potree_dir).as_posix()
        file_size = file_path.stat().st_size
        if file_size > MAX_SUPABASE_FILE_BYTES:
            oversized.append((rel_posix, bytes_to_mo(file_size)))

    if oversized:
        details = "\n".join(f"  - {name} ({size_mo:.2f} Mo)" for name, size_mo in oversized)
        raise ValueError(
            "Upload annulé : certains fichiers du dossier Potree dépassent la limite "
            f"de 50 Mo imposée par Supabase Storage :\n{details}"
        )

    for file_path in all_files:
        rel_posix = file_path.relative_to(potree_dir).as_posix()
        file_sha, file_size = compute_sha256_chunked(file_path)
        total_bytes += file_size
        manifest_hasher.update(f"{rel_posix}:{file_sha}\n".encode("utf-8"))

    return all_files, total_bytes, manifest_hasher.hexdigest()


def upload_potree_directory(
    client: SupabaseClient,
    potree_dir: Path,
    files: list[Path],
    code_vehicule: str,
    nom_test: str,
    storage_web_base_url: str,
) -> str:
    """Uploade récursivement le dossier Potree dans `scans/<code_vehicule>/<nom_test>/02_potree/`."""
    prefix = f"{code_vehicule}/{nom_test}/02_potree"
    total = len(files)

    for idx, local_file in enumerate(files, start=1):
        rel_posix = local_file.relative_to(potree_dir).as_posix()
        object_path = f"{prefix}/{rel_posix}"
        logger.info("Upload Potree [%d/%d] : %s", idx, total, object_path)
        client.upload_storage_file(local_file, object_path)

    base = storage_web_base_url.rstrip("/")
    if (potree_dir / "cloud.js").is_file():
        return f"{base}/{prefix}/cloud.js"
    if (potree_dir / "metadata.json").is_file():
        return f"{base}/{prefix}/metadata.json"
    return f"{base}/{prefix}/"


# ---------------------------------------------------------------------------
# Orchestration principale
# ---------------------------------------------------------------------------

def run_upload_pipeline(
    session_id: str,
    code_vehicule: str,
    nom_test: str,
    raw_file: Path,
    operateur_id: str,
    potree_dir: Optional[Path] = None,
    skip_drive: bool = False,
    protocole_traitement: str = "aucun",
    version: Optional[int] = None,
    rclone_remote_root: str = DEFAULT_RCLONE_REMOTE_ROOT,
    env_path: Optional[Path] = None,
) -> dict[str, Any]:
    """Exécute la chaîne complète de fin de scan et retourne le récapitulatif."""
    session_uuid = validate_uuid(session_id, "--session-id")
    operateur_uuid = validate_uuid(operateur_id, "--operateur-id")
    safe_vehicule = validate_path_segment(code_vehicule, "--code-vehicule")
    safe_nom_test = validate_path_segment(nom_test, "--nom-test")

    if protocole_traitement not in ALLOWED_PROTOCOLES_TRAITEMENT:
        raise ValueError(
            f"protocole_traitement invalide : {protocole_traitement!r}. "
            f"Valeurs autorisées : {', '.join(ALLOWED_PROTOCOLES_TRAITEMENT)}"
        )

    raw_path = raw_file.expanduser().resolve()
    raw_format, raw_type_fichier = validate_raw_file(raw_path)

    config = load_config(env_path=env_path)
    client = SupabaseClient(config)

    # 1. Vérification préalable de la session et de l'opérateur dans Supabase
    logger.info("Vérification de la session %s et de l'opérateur %s...", session_uuid, operateur_uuid)
    meta = client.verify_session_and_operator(session_uuid, operateur_uuid)
    logger.info(
        "Session confirmée : %s (statut actuel : %s) | Opérateur : %s",
        meta["session"]["nom_test"],
        meta["session"]["statut"],
        meta["operateur"]["nom"],
    )

    # 2. Calcul taille + SHA-256 par blocs + écriture du fichier .sha256
    logger.info("Calcul SHA-256 par blocs pour %s...", raw_path.name)
    raw_sha256, raw_size_bytes = compute_sha256_chunked(raw_path)
    raw_size_mo = bytes_to_mo(raw_size_bytes)
    sha256_sidecar = write_sha256_sidecar(raw_path, raw_sha256)
    logger.info(
        "Fichier brut : %.2f Mo | SHA-256 : %s | Sidecar : %s",
        raw_size_mo,
        raw_sha256,
        sha256_sidecar.name,
    )

    # 3. Validation préalable du dossier Potree (avant tout transfert réseau)
    potree_files: list[Path] = []
    potree_total_bytes = 0
    potree_manifest_sha256 = ""
    potree_resolved: Optional[Path] = None
    if potree_dir is not None:
        potree_resolved = potree_dir.expanduser().resolve()
        logger.info("Inspection du dossier Potree : %s", potree_resolved)
        potree_files, potree_total_bytes, potree_manifest_sha256 = inspect_potree_directory(
            potree_resolved
        )
        logger.info(
            "Dossier Potree valide : %d fichier(s), total %.2f Mo (tous <= 50 Mo).",
            len(potree_files),
            bytes_to_mo(potree_total_bytes),
        )

    # 4. Archivage Google Drive (rclone copy)
    url_archive_drive: Optional[str] = None
    if skip_drive:
        logger.info("Option --skip-drive activée : copie rclone vers Google Drive ignorée.")
    else:
        url_archive_drive = upload_raw_to_gdrive(
            raw_file=raw_path,
            sha256_file=sha256_sidecar,
            code_vehicule=safe_vehicule,
            nom_test=safe_nom_test,
            remote_root=rclone_remote_root,
        )
        logger.info("Archive Google Drive enregistrée : %s", url_archive_drive)

    # 5. Upload récursif Potree vers Supabase Storage
    url_stockage_web: Optional[str] = None
    if potree_resolved is not None:
        url_stockage_web = upload_potree_directory(
            client=client,
            potree_dir=potree_resolved,
            files=potree_files,
            code_vehicule=safe_vehicule,
            nom_test=safe_nom_test,
            storage_web_base_url=config.storage_web_base_url,
        )
        logger.info("Potree publié sur Supabase Storage : %s", url_stockage_web)

    # 6. Insertion dans fichiers_3d (colonnes exactes du schéma V2.0)
    raw_version = version if version is not None else client.get_next_version(session_uuid, raw_type_fichier)
    raw_record = {
        "session_id": session_uuid,
        "etape": "etape_1_scan",
        "protocole_traitement": protocole_traitement,
        "type_fichier": raw_type_fichier,
        "format": raw_format,
        "url_stockage_web": None,
        "url_archive_drive": url_archive_drive,
        "taille_mo": raw_size_mo,
        "hash_sha256": raw_sha256,
        "version": raw_version,
    }
    inserted_raw = client.insert_fichier_3d(raw_record)
    logger.info("Ligne fichiers_3d insérée (brut) : id=%s (v%d)", inserted_raw.get("id"), raw_version)

    inserted_potree: Optional[dict[str, Any]] = None
    if potree_resolved is not None and url_stockage_web is not None:
        potree_version = version if version is not None else client.get_next_version(session_uuid, "potree_web")
        potree_record = {
            "session_id": session_uuid,
            "etape": "etape_1_scan",
            "protocole_traitement": protocole_traitement,
            "type_fichier": "potree_web",
            "format": "POTREE",
            "url_stockage_web": url_stockage_web,
            "url_archive_drive": None,
            "taille_mo": bytes_to_mo(potree_total_bytes),
            "hash_sha256": potree_manifest_sha256,
            "version": potree_version,
        }
        inserted_potree = client.insert_fichier_3d(potree_record)
        logger.info(
            "Ligne fichiers_3d insérée (Potree) : id=%s (v%d)",
            inserted_potree.get("id"),
            potree_version,
        )

    # 7. Journal d'audit (`UPLOAD_BRUT`)
    audit_details: dict[str, Any] = {
        "fichier_brut": raw_path.name,
        "format": raw_format,
        "type_fichier": raw_type_fichier,
        "taille_mo": raw_size_mo,
        "hash_sha256": raw_sha256,
        "fichier_sha256": sha256_sidecar.name,
        "code_vehicule": safe_vehicule,
        "nom_test": safe_nom_test,
        "skip_drive": skip_drive,
        "url_archive_drive": url_archive_drive,
        "potree_uploade": potree_resolved is not None,
        "url_stockage_web": url_stockage_web,
        "nb_fichiers_potree": len(potree_files),
    }
    inserted_audit = client.insert_log_audit(
        session_id=session_uuid,
        utilisateur_id=operateur_uuid,
        action="UPLOAD_BRUT",
        details=audit_details,
    )
    logger.info("Entrée logs_audit enregistrée : id=%s (action=UPLOAD_BRUT)", inserted_audit.get("id"))

    # 8. Mise à jour du statut de la session -> 'a_valider'
    updated_session = client.update_session_statut(session_uuid, statut="a_valider")
    logger.info(
        "Session %s mise à jour : statut = '%s'",
        session_uuid,
        updated_session.get("statut", "a_valider"),
    )

    return {
        "raw_file": str(raw_path),
        "sha256_file": str(sha256_sidecar),
        "raw_sha256": raw_sha256,
        "raw_size_mo": raw_size_mo,
        "fichier_3d_brut": inserted_raw,
        "fichier_3d_potree": inserted_potree,
        "log_audit": inserted_audit,
        "session": updated_session,
    }


# ---------------------------------------------------------------------------
# Interface ligne de commande (argparse)
# ---------------------------------------------------------------------------

def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="upload_scan.py",
        description=(
            "Chaîne de fin de scan PJT SCAN : calcul SHA-256, archivage Google Drive "
            "(rclone), upload Potree sur Supabase Storage et enregistrement PostgreSQL."
        ),
    )
    parser.add_argument(
        "--session-id",
        required=True,
        help="UUID de la session dans sessions_scan",
    )
    parser.add_argument(
        "--code-vehicule",
        required=True,
        help="Code dossier du véhicule (ex: TRAFIC_001)",
    )
    parser.add_argument(
        "--nom-test",
        required=True,
        help="Nom de la session / du test (ex: TEST_01_J1M_PROTO_A_EXT)",
    )
    parser.add_argument(
        "--raw-file",
        required=True,
        type=Path,
        help="Chemin du fichier brut (.e57, .ply, .stl ou .obj)",
    )
    parser.add_argument(
        "--potree-dir",
        required=False,
        default=None,
        type=Path,
        help="Optionnel : dossier déjà converti avec PotreeConverter 1.7",
    )
    parser.add_argument(
        "--operateur-id",
        required=True,
        help="UUID de l'opérateur dans utilisateurs",
    )
    parser.add_argument(
        "--skip-drive",
        action="store_true",
        help="Ignore l'étape rclone vers Google Drive (utile pour les tests locaux)",
    )
    parser.add_argument(
        "--protocole-traitement",
        default="aucun",
        choices=ALLOWED_PROTOCOLES_TRAITEMENT,
        help="Protocole de traitement pour fichiers_3d (défaut: aucun)",
    )
    parser.add_argument(
        "--version",
        type=int,
        default=None,
        help="Numéro de version explicite (défaut : incrément automatique)",
    )
    return parser


def main(argv: Optional[list[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    try:
        result = run_upload_pipeline(
            session_id=args.session_id,
            code_vehicule=args.code_vehicule,
            nom_test=args.nom_test,
            raw_file=args.raw_file,
            operateur_id=args.operateur_id,
            potree_dir=args.potree_dir,
            skip_drive=args.skip_drive,
            protocole_traitement=args.protocole_traitement,
            version=args.version,
        )
    except Exception as exc:
        logger.error("Échec de la chaîne d'upload : %s", exc)
        return 1

    logger.info("Chaîne terminée avec succès. Fichier brut ID : %s", result["fichier_3d_brut"].get("id"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
