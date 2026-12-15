/**
 * Constantes métier PJT SCAN (12 zones, densités cibles, statuts et seuils Arrêté 23 août 2013).
 */

export const ZONE_METADATA = {
  ext_avant: { label: 'Extérieur — Avant', group: 'ext', order: 1 },
  ext_cote_gauche: { label: 'Extérieur — Côté gauche', group: 'ext', order: 2 },
  ext_arriere: { label: 'Extérieur — Arrière', group: 'ext', order: 3 },
  ext_cote_droit: { label: 'Extérieur — Côté droit', group: 'ext', order: 4 },
  ext_toit: { label: 'Extérieur — Toit', group: 'ext', order: 5 },
  ext_bas_de_caisse: { label: 'Extérieur — Bas de caisse', group: 'ext', order: 6 },
  int_poste_conduite: { label: 'Intérieur — Poste de conduite', group: 'int', order: 7 },
  int_zone_passagers: { label: 'Intérieur — Zone passagers / PMR', group: 'int', order: 8 },
  int_vis_dessous_sieges: { label: 'Intérieur — Vis & dessous sièges', group: 'int', order: 9 },
  int_plancher_parois: { label: 'Intérieur — Plancher & parois', group: 'int', order: 10 },
  int_zone_hayon_rampe: { label: 'Intérieur — Zone hayon & rampe', group: 'int', order: 11 },
  int_seuils_portes: { label: 'Intérieur — Seuils & portes', group: 'int', order: 12 },
};

export const ALL_ZONE_CODES = Object.keys(ZONE_METADATA);

export const DENSITY_META = {
  basse: { label: 'Basse', className: 'badge-density-basse' },
  standard: { label: 'Standard', className: 'badge-density-standard' },
  haute_critique: { label: 'Haute critique', className: 'badge-density-critique' },
};

export const STATUS_META = {
  en_cours: { label: 'En cours', className: 'badge-info' },
  a_valider: { label: 'À valider', className: 'badge-warn' },
  valide: { label: 'Valide', className: 'badge-ok' },
  rejete: { label: 'Rejeté', className: 'badge-danger' },
};

export const CHRONO_TARGET_MIN = 150; // 2h30

export const COMPLIANCE_THRESHOLDS = {
  pente_rampe_deg: { op: '<=', limit: 14.04, unit: '°' },
  hauteur_seuil_mm: { op: '<', limit: 320, unit: 'mm' },
  largeur_rampe_mm: { op: '>=', limit: 730, unit: 'mm' },
  hauteur_acces_cm: { op: '>=', limit: 125, unit: 'cm' },
  hauteur_interieure_cm: { op: '>=', limit: 135, unit: 'cm' },
};

export function checkThreshold(field, value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  if (Number.isNaN(num)) return null;
  const rule = COMPLIANCE_THRESHOLDS[field];
  if (!rule) return null;
  if (rule.op === '<=') return num <= rule.limit;
  if (rule.op === '<') return num < rule.limit;
  if (rule.op === '>=') return num >= rule.limit;
  return null;
}

export function formatDateTime(iso) {
  if (!iso) return '—';
  try {
    return new Intl.DateTimeFormat('fr-FR', {
      dateStyle: 'short',
      timeStyle: 'short',
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

export function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * Suggère automatiquement une des 12 zones à partir d'un point (x, y, z)
 * dans le repère véhicule Three.js (X: longueur avant +2.5 -> arrière -2.5,
 * Y: hauteur 0 -> 2.0, Z: largeur gauche -1.0 -> droite +1.0).
 */
export function inferZoneFromCoords(x, y, z) {
  if (x < -2.35) return 'int_zone_hayon_rampe';
  if (y > 1.78) return 'ext_toit';
  if (y < 0.34 && Math.abs(z) > 0.78) return 'ext_bas_de_caisse';
  if (x > 1.65) return 'ext_avant';
  if (x < -1.85 && Math.abs(z) < 0.85) return 'ext_arriere';
  if (Math.abs(z) > 0.92) {
    return z < 0 ? 'ext_cote_gauche' : 'ext_cote_droit';
  }
  if (x > 0.55) return 'int_poste_conduite';
  if (y < 0.52 && x > -1.35 && x <= 0.55) return 'int_vis_dessous_sieges';
  if (Math.abs(z) > 0.76 && y < 0.95) return 'int_seuils_portes';
  if (x < -1.1) return 'int_zone_hayon_rampe';
  if (y < 0.65) return 'int_plancher_parois';
  return 'int_zone_passagers';
}
