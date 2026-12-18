-- =====================================================================
-- PJT SCAN — POLITIQUES RLS PRODUCTION (SUPABASE AUTH : OPERATEUR vs INSPECTEUR)
-- =====================================================================
-- ATTENTION : NE PAS EXÉCUTER PENDANT LA PHASE DE PROTOTYPAGE / TESTS TERRAIN.
-- Ce script est destiné à la mise en production chez l'entreprise cliente,
-- une fois Supabase Auth activé (chaque utilisateur connecté ayant
-- `public.utilisateurs.id = auth.uid()`).
--
-- Principes de sécurité appliqués :
--   1. Aucun accès anonyme (`anon`) sur les tables métier.
--   2. Séparation stricte des rôles `operateur`, `inspecteur` et `admin`.
--   3. Immutabilité cryptographique :
--        - `logs_audit`   : écriture seule (SELECT + INSERT, jamais UPDATE/DELETE)
--        - `fichiers_3d`  : jamais de UPDATE ni DELETE (intégrité SHA-256)
--   4. Le script Python (`scripts/upload_scan.py`) utilise `SUPABASE_SECRET_KEY`
--      (`service_role`) et continue de contourner RLS côté backend sécurisé.
-- =====================================================================

BEGIN;

-- ---------------------------------------------------------------------
-- 0. Nettoyage des politiques prototypes (si présentes)
-- ---------------------------------------------------------------------
DROP POLICY IF EXISTS "proto_utilisateurs_select" ON public.utilisateurs;
DROP POLICY IF EXISTS "proto_vehicules_select" ON public.vehicules;
DROP POLICY IF EXISTS "proto_vehicules_insert" ON public.vehicules;

DROP POLICY IF EXISTS "proto_sessions_scan_select" ON public.sessions_scan;
DROP POLICY IF EXISTS "proto_sessions_scan_insert" ON public.sessions_scan;
DROP POLICY IF EXISTS "proto_sessions_scan_update" ON public.sessions_scan;

DROP POLICY IF EXISTS "proto_validation_zones_select" ON public.validation_zones;
DROP POLICY IF EXISTS "proto_validation_zones_insert" ON public.validation_zones;
DROP POLICY IF EXISTS "proto_validation_zones_update" ON public.validation_zones;

DROP POLICY IF EXISTS "proto_fichiers_3d_select" ON public.fichiers_3d;
DROP POLICY IF EXISTS "proto_fichiers_3d_insert" ON public.fichiers_3d;

DROP POLICY IF EXISTS "proto_mesures_conformite_select" ON public.mesures_conformite;
DROP POLICY IF EXISTS "proto_mesures_conformite_insert" ON public.mesures_conformite;
DROP POLICY IF EXISTS "proto_mesures_conformite_update" ON public.mesures_conformite;

DROP POLICY IF EXISTS "proto_annotations_3d_select" ON public.annotations_3d;
DROP POLICY IF EXISTS "proto_annotations_3d_insert" ON public.annotations_3d;
DROP POLICY IF EXISTS "proto_annotations_3d_update" ON public.annotations_3d;

DROP POLICY IF EXISTS "proto_logs_audit_select" ON public.logs_audit;
DROP POLICY IF EXISTS "proto_logs_audit_insert" ON public.logs_audit;

DROP POLICY IF EXISTS "proto_storage_scans_select_public" ON storage.objects;
DROP POLICY IF EXISTS "proto_storage_scans_insert_signatures" ON storage.objects;

-- ---------------------------------------------------------------------
-- 1. Révocation des privilèges destructifs et de tout accès `anon`
-- ---------------------------------------------------------------------
REVOKE ALL ON public.utilisateurs,
             public.vehicules,
             public.sessions_scan,
             public.validation_zones,
             public.fichiers_3d,
             public.mesures_conformite,
             public.annotations_3d,
             public.logs_audit
FROM anon;

REVOKE UPDATE, DELETE ON public.logs_audit FROM authenticated;
REVOKE UPDATE, DELETE ON public.fichiers_3d FROM authenticated;
REVOKE DELETE ON public.sessions_scan,
                public.validation_zones,
                public.annotations_3d
FROM authenticated;

-- S'assurer que RLS est actif sur toutes les tables
ALTER TABLE public.utilisateurs       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vehicules          ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sessions_scan      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.validation_zones   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fichiers_3d        ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mesures_conformite ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.annotations_3d     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.logs_audit         ENABLE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------
-- 2. Fonctions utilitaires sécurisées (évite la récursion RLS)
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.pjt_current_role()
RETURNS VARCHAR(20)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
    SELECT role
    FROM public.utilisateurs
    WHERE id = auth.uid()
    LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.pjt_is_admin()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
    SELECT COALESCE(public.pjt_current_role() = 'admin', FALSE);
$$;

CREATE OR REPLACE FUNCTION public.pjt_is_inspecteur()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
    SELECT COALESCE(public.pjt_current_role() = 'inspecteur', FALSE);
$$;

CREATE OR REPLACE FUNCTION public.pjt_is_operateur()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
    SELECT COALESCE(public.pjt_current_role() = 'operateur', FALSE);
$$;

CREATE OR REPLACE FUNCTION public.pjt_can_access_session(p_session_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.sessions_scan s
        WHERE s.id = p_session_id
          AND (
              public.pjt_is_admin()
              OR (public.pjt_is_operateur() AND s.operateur_id = auth.uid())
              OR (public.pjt_is_inspecteur() AND (s.inspecteur_id = auth.uid() OR s.inspecteur_id IS NULL))
          )
    );
$$;

REVOKE ALL ON FUNCTION public.pjt_current_role() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.pjt_is_admin() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.pjt_is_inspecteur() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.pjt_is_operateur() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.pjt_can_access_session(UUID) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.pjt_current_role() TO authenticated;
GRANT EXECUTE ON FUNCTION public.pjt_is_admin() TO authenticated;
GRANT EXECUTE ON FUNCTION public.pjt_is_inspecteur() TO authenticated;
GRANT EXECUTE ON FUNCTION public.pjt_is_operateur() TO authenticated;
GRANT EXECUTE ON FUNCTION public.pjt_can_access_session(UUID) TO authenticated;

-- ---------------------------------------------------------------------
-- 3. Table `utilisateurs`
-- ---------------------------------------------------------------------
-- Lecture de son propre profil ; inspecteurs et admins peuvent lire l'annuaire
CREATE POLICY "prod_utilisateurs_select"
ON public.utilisateurs
FOR SELECT
TO authenticated
USING (
    id = auth.uid()
    OR public.pjt_is_admin()
    OR public.pjt_is_inspecteur()
);

-- Un utilisateur ne peut modifier que son profil (sans escalade de rôle)
CREATE POLICY "prod_utilisateurs_update_self"
ON public.utilisateurs
FOR UPDATE
TO authenticated
USING (id = auth.uid())
WITH CHECK (
    id = auth.uid()
    AND role = public.pjt_current_role()
);

-- Gestion complète réservée aux administrateurs
CREATE POLICY "prod_utilisateurs_admin_all"
ON public.utilisateurs
FOR ALL
TO authenticated
USING (public.pjt_is_admin())
WITH CHECK (public.pjt_is_admin());

-- ---------------------------------------------------------------------
-- 4. Table `vehicules`
-- ---------------------------------------------------------------------
CREATE POLICY "prod_vehicules_select"
ON public.vehicules
FOR SELECT
TO authenticated
USING (public.pjt_current_role() IN ('operateur', 'inspecteur', 'admin'));

CREATE POLICY "prod_vehicules_insert"
ON public.vehicules
FOR INSERT
TO authenticated
WITH CHECK (public.pjt_current_role() IN ('operateur', 'admin'));

CREATE POLICY "prod_vehicules_update"
ON public.vehicules
FOR UPDATE
TO authenticated
USING (public.pjt_current_role() IN ('operateur', 'admin'))
WITH CHECK (public.pjt_current_role() IN ('operateur', 'admin'));

CREATE POLICY "prod_vehicules_delete_admin"
ON public.vehicules
FOR DELETE
TO authenticated
USING (public.pjt_is_admin());

-- ---------------------------------------------------------------------
-- 5. Table `sessions_scan`
-- ---------------------------------------------------------------------
CREATE POLICY "prod_sessions_select"
ON public.sessions_scan
FOR SELECT
TO authenticated
USING (
    public.pjt_is_admin()
    OR (public.pjt_is_operateur() AND operateur_id = auth.uid())
    OR (public.pjt_is_inspecteur() AND (inspecteur_id = auth.uid() OR inspecteur_id IS NULL))
);

-- L'opérateur crée ses propres sessions (en statut 'en_cours')
CREATE POLICY "prod_sessions_insert_operateur"
ON public.sessions_scan
FOR INSERT
TO authenticated
WITH CHECK (
    public.pjt_is_admin()
    OR (
        public.pjt_is_operateur()
        AND operateur_id = auth.uid()
        AND statut = 'en_cours'
    )
);

-- L'opérateur met à jour ses sessions non validées (ne peut jamais s'auto-valider)
CREATE POLICY "prod_sessions_update_operateur"
ON public.sessions_scan
FOR UPDATE
TO authenticated
USING (
    public.pjt_is_operateur()
    AND operateur_id = auth.uid()
    AND statut IN ('en_cours', 'rejete')
)
WITH CHECK (
    public.pjt_is_operateur()
    AND operateur_id = auth.uid()
    AND statut IN ('en_cours', 'a_valider')
);

-- L'inspecteur évalue, valide ou rejette les sessions qui lui sont affectées
CREATE POLICY "prod_sessions_update_inspecteur"
ON public.sessions_scan
FOR UPDATE
TO authenticated
USING (
    public.pjt_is_inspecteur()
    AND (inspecteur_id = auth.uid() OR inspecteur_id IS NULL)
)
WITH CHECK (
    public.pjt_is_inspecteur()
    AND inspecteur_id = auth.uid()
    AND statut IN ('a_valider', 'valide', 'rejete')
);

CREATE POLICY "prod_sessions_update_admin"
ON public.sessions_scan
FOR UPDATE
TO authenticated
USING (public.pjt_is_admin())
WITH CHECK (public.pjt_is_admin());

-- ---------------------------------------------------------------------
-- 6. Table `validation_zones`
-- ---------------------------------------------------------------------
CREATE POLICY "prod_zones_select"
ON public.validation_zones
FOR SELECT
TO authenticated
USING (public.pjt_can_access_session(session_id));

-- Nécessaire pour le trigger `trg_init_zones` lors de l'INSERT dans `sessions_scan`
CREATE POLICY "prod_zones_insert"
ON public.validation_zones
FOR INSERT
TO authenticated
WITH CHECK (
    public.pjt_is_admin()
    OR EXISTS (
        SELECT 1
        FROM public.sessions_scan s
        WHERE s.id = session_id
          AND public.pjt_is_operateur()
          AND s.operateur_id = auth.uid()
    )
);

-- L'opérateur coche les zones scannées / rescans sur sa session (sans pouvoir passer à 'valide')
CREATE POLICY "prod_zones_update_operateur"
ON public.validation_zones
FOR UPDATE
TO authenticated
USING (
    EXISTS (
        SELECT 1
        FROM public.sessions_scan s
        WHERE s.id = session_id
          AND public.pjt_is_operateur()
          AND s.operateur_id = auth.uid()
          AND s.statut IN ('en_cours', 'rejete')
    )
)
WITH CHECK (
    statut_inspecteur <> 'valide'
    AND EXISTS (
        SELECT 1
        FROM public.sessions_scan s
        WHERE s.id = session_id
          AND public.pjt_is_operateur()
          AND s.operateur_id = auth.uid()
          AND s.statut IN ('en_cours', 'rejete')
    )
);

-- L'inspecteur valide ou rejette chaque zone
CREATE POLICY "prod_zones_update_inspecteur"
ON public.validation_zones
FOR UPDATE
TO authenticated
USING (
    EXISTS (
        SELECT 1
        FROM public.sessions_scan s
        WHERE s.id = session_id
          AND public.pjt_is_inspecteur()
          AND (s.inspecteur_id = auth.uid() OR s.inspecteur_id IS NULL)
    )
)
WITH CHECK (
    EXISTS (
        SELECT 1
        FROM public.sessions_scan s
        WHERE s.id = session_id
          AND public.pjt_is_inspecteur()
          AND (s.inspecteur_id = auth.uid() OR s.inspecteur_id IS NULL)
    )
);

CREATE POLICY "prod_zones_update_admin"
ON public.validation_zones
FOR UPDATE
TO authenticated
USING (public.pjt_is_admin())
WITH CHECK (public.pjt_is_admin());

-- ---------------------------------------------------------------------
-- 7. Table `fichiers_3d` (immuable : SELECT + INSERT uniquement, jamais UPDATE/DELETE)
-- ---------------------------------------------------------------------
CREATE POLICY "prod_fichiers_3d_select"
ON public.fichiers_3d
FOR SELECT
TO authenticated
USING (public.pjt_can_access_session(session_id));

CREATE POLICY "prod_fichiers_3d_insert"
ON public.fichiers_3d
FOR INSERT
TO authenticated
WITH CHECK (
    public.pjt_is_admin()
    OR EXISTS (
        SELECT 1
        FROM public.sessions_scan s
        WHERE s.id = session_id
          AND public.pjt_is_operateur()
          AND s.operateur_id = auth.uid()
          AND s.statut IN ('en_cours', 'rejete')
    )
);

-- ---------------------------------------------------------------------
-- 8. Table `mesures_conformite`
-- ---------------------------------------------------------------------
CREATE POLICY "prod_mesures_select"
ON public.mesures_conformite
FOR SELECT
TO authenticated
USING (public.pjt_can_access_session(session_id));

CREATE POLICY "prod_mesures_insert"
ON public.mesures_conformite
FOR INSERT
TO authenticated
WITH CHECK (
    public.pjt_is_admin()
    OR public.pjt_is_inspecteur()
    OR EXISTS (
        SELECT 1
        FROM public.sessions_scan s
        WHERE s.id = session_id
          AND public.pjt_is_operateur()
          AND s.operateur_id = auth.uid()
          AND s.statut IN ('en_cours', 'rejete')
    )
);

CREATE POLICY "prod_mesures_update"
ON public.mesures_conformite
FOR UPDATE
TO authenticated
USING (
    public.pjt_is_admin()
    OR public.pjt_is_inspecteur()
    OR EXISTS (
        SELECT 1
        FROM public.sessions_scan s
        WHERE s.id = session_id
          AND public.pjt_is_operateur()
          AND s.operateur_id = auth.uid()
          AND s.statut IN ('en_cours', 'rejete')
    )
)
WITH CHECK (
    public.pjt_is_admin()
    OR public.pjt_is_inspecteur()
    OR EXISTS (
        SELECT 1
        FROM public.sessions_scan s
        WHERE s.id = session_id
          AND public.pjt_is_operateur()
          AND s.operateur_id = auth.uid()
          AND s.statut IN ('en_cours', 'rejete')
    )
);

-- ---------------------------------------------------------------------
-- 9. Table `annotations_3d` (créées et mises à jour par les inspecteurs)
-- ---------------------------------------------------------------------
CREATE POLICY "prod_annotations_select"
ON public.annotations_3d
FOR SELECT
TO authenticated
USING (public.pjt_can_access_session(session_id));

CREATE POLICY "prod_annotations_insert_inspecteur"
ON public.annotations_3d
FOR INSERT
TO authenticated
WITH CHECK (
    (public.pjt_is_inspecteur() OR public.pjt_is_admin())
    AND auteur_id = auth.uid()
    AND public.pjt_can_access_session(session_id)
);

CREATE POLICY "prod_annotations_update_inspecteur"
ON public.annotations_3d
FOR UPDATE
TO authenticated
USING (
    public.pjt_is_admin()
    OR (public.pjt_is_inspecteur() AND auteur_id = auth.uid())
)
WITH CHECK (
    public.pjt_is_admin()
    OR (public.pjt_is_inspecteur() AND auteur_id = auth.uid())
);

-- ---------------------------------------------------------------------
-- 10. Table `logs_audit` (écriture seule : SELECT + INSERT, jamais UPDATE/DELETE)
-- ---------------------------------------------------------------------
CREATE POLICY "prod_logs_audit_select"
ON public.logs_audit
FOR SELECT
TO authenticated
USING (
    public.pjt_is_admin()
    OR (session_id IS NOT NULL AND public.pjt_can_access_session(session_id))
    OR utilisateur_id = auth.uid()
);

CREATE POLICY "prod_logs_audit_insert"
ON public.logs_audit
FOR INSERT
TO authenticated
WITH CHECK (
    utilisateur_id = auth.uid()
    AND (session_id IS NULL OR public.pjt_can_access_session(session_id))
);

-- ---------------------------------------------------------------------
-- 11. Supabase Storage : bucket `scans`
-- ---------------------------------------------------------------------
-- En production, il est recommandé de basculer le bucket `scans` en privé
-- (UPDATE storage.buckets SET public = false WHERE id = 'scans';)
-- et de servir Potree / PDF via des URLs signées pour les utilisateurs authentifiés.

CREATE POLICY "prod_storage_scans_select_authenticated"
ON storage.objects
FOR SELECT
TO authenticated
USING (bucket_id = 'scans');

-- Seul un opérateur authentifié peut déposer sa signature sous `signatures/<uid>/...`
CREATE POLICY "prod_storage_scans_insert_signatures"
ON storage.objects
FOR INSERT
TO authenticated
WITH CHECK (
    bucket_id = 'scans'
    AND (storage.foldername(name))[1] = 'signatures'
    AND (
        public.pjt_is_admin()
        OR (
            public.pjt_is_operateur()
            AND (storage.foldername(name))[2] = auth.uid()::text
        )
    )
);

COMMIT;
