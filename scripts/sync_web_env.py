#!/usr/bin/env python3
"""Synchronise UNIQUEMENT les variables publiques Supabase vers `web/`.

Lit `SUPABASE_URL` et `SUPABASE_PUBLISHABLE_KEY` depuis le `.env` racine et génère :
  - `web/.env` (format Vite : VITE_SUPABASE_URL + VITE_SUPABASE_PUBLISHABLE_KEY)
  - `web/env-config.js` (format statique navigateur, ignoré par Git)

Ne copie JAMAIS `SUPABASE_SECRET_KEY` et n'affiche aucune clé sur la console.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from dotenv import dotenv_values

PROJECT_ROOT = Path(__file__).resolve().parent.parent
ROOT_ENV = PROJECT_ROOT / ".env"
WEB_ENV = PROJECT_ROOT / "web" / ".env"
WEB_ENV_JS = PROJECT_ROOT / "web" / "env-config.js"


def main() -> int:
    if not ROOT_ENV.is_file():
        print("Erreur : fichier .env racine introuvable.", file=sys.stderr)
        return 1

    values = dotenv_values(ROOT_ENV)
    url = (values.get("SUPABASE_URL") or "").strip().rstrip("/")
    pub_key = (values.get("SUPABASE_PUBLISHABLE_KEY") or "").strip()

    if not url or not pub_key:
        print(
            "Erreur : SUPABASE_URL ou SUPABASE_PUBLISHABLE_KEY manquant dans .env racine.",
            file=sys.stderr,
        )
        return 1

    if "COLLER_ICI" in pub_key:
        print(
            "Erreur : SUPABASE_PUBLISHABLE_KEY contient encore le placeholder.",
            file=sys.stderr,
        )
        return 1

    WEB_ENV.parent.mkdir(parents=True, exist_ok=True)
    WEB_ENV.write_text(
        "# Généré automatiquement depuis .env racine (clés publiques uniquement)\n"
        f"VITE_SUPABASE_URL={url}\n"
        f"VITE_SUPABASE_PUBLISHABLE_KEY={pub_key}\n",
        encoding="utf-8",
    )

    js_payload = json.dumps(
        {
            "SUPABASE_URL": url,
            "SUPABASE_PUBLISHABLE_KEY": pub_key,
        },
        indent=2,
    )
    WEB_ENV_JS.write_text(
        "// Généré automatiquement par scripts/sync_web_env.py (ignoré par Git)\n"
        "// Contient UNIQUEMENT la clé publique Publishable (jamais SUPABASE_SECRET_KEY).\n"
        f"window.__PJT_ENV__ = {js_payload};\n",
        encoding="utf-8",
    )

    print("OK : web/.env et web/env-config.js générés (URL + Publishable key uniquement).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
