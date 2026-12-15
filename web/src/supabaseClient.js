import { createClient } from '@supabase/supabase-js';

/**
 * Initialise le client Supabase côté navigateur en utilisant UNIQUEMENT
 * SUPABASE_URL et SUPABASE_PUBLISHABLE_KEY (jamais SUPABASE_SECRET_KEY).
 */

function readEnvConfig() {
  const fromWindow = typeof window !== 'undefined' ? window.__PJT_ENV__ : null;
  const fromVite = typeof import.meta !== 'undefined' && import.meta.env ? import.meta.env : null;

  const url = (
    fromWindow?.SUPABASE_URL ||
    fromVite?.VITE_SUPABASE_URL ||
    ''
  ).trim().replace(/\/+$/, '');

  const publishableKey = (
    fromWindow?.SUPABASE_PUBLISHABLE_KEY ||
    fromVite?.VITE_SUPABASE_PUBLISHABLE_KEY ||
    ''
  ).trim();

  if (!url || !publishableKey) {
    throw new Error(
      'Configuration Supabase manquante. Exécutez `py scripts/sync_web_env.py` pour générer web/env-config.js et web/.env.'
    );
  }

  if (publishableKey.startsWith('sb_secret_') || publishableKey.includes('service_role')) {
    throw new Error(
      'Sécurité : une clé secrète ne doit jamais être utilisée dans le navigateur. Utilisez uniquement SUPABASE_PUBLISHABLE_KEY.'
    );
  }

  return { url, publishableKey };
}

const { url: SUPABASE_URL, publishableKey: SUPABASE_PUBLISHABLE_KEY } = readEnvConfig();

export const STORAGE_BUCKET = 'scans';
export const SUPABASE_PUBLIC_URL = SUPABASE_URL;

export const supabase = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
  auth: {
    persistSession: false,
    autoRefreshToken: false,
  },
});
