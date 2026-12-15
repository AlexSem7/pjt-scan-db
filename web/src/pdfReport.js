import { jsPDF } from 'jspdf';
import autoTableModule from 'jspdf-autotable';

const autoTable =
  typeof autoTableModule === 'function'
    ? autoTableModule
    : typeof autoTableModule?.default === 'function'
      ? autoTableModule.default
      : typeof autoTableModule?.autoTable === 'function'
        ? autoTableModule.autoTable
        : (doc, opts) => doc.autoTable(opts);
import {
  CHRONO_TARGET_MIN,
  DENSITY_META,
  STATUS_META,
  ZONE_METADATA,
  checkThreshold,
  formatDateTime,
} from './constants.js';

const COLOR_DARK = [15, 23, 42];
const COLOR_PRIMARY = [2, 132, 199];
const COLOR_MUTED = [100, 116, 139];
const COLOR_OK = [5, 150, 105];
const COLOR_WARN = [217, 119, 6];
const COLOR_DANGER = [220, 38, 38];
const COLOR_BORDER = [203, 213, 225];

function sanitizeFilename(value) {
  return String(value || 'dossier')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

async function fetchImageAsDataUrl(url) {
  if (!url) return null;
  try {
    const res = await fetch(url, { mode: 'cors', cache: 'no-store' });
    if (!res.ok) return null;
    const blob = await res.blob();
    return await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve(typeof reader.result === 'string' ? reader.result : null);
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(blob);
    });
  } catch {
    return null;
  }
}

function addSectionTitle(doc, title, y) {
  const pageH = doc.internal.pageSize.getHeight();
  let nextY = y;
  if (nextY > pageH - 32) {
    doc.addPage();
    nextY = 20;
  }
  doc.setFillColor(241, 245, 249);
  doc.setDrawColor(...COLOR_PRIMARY);
  doc.rect(14, nextY, 182, 8, 'F');
  doc.setFillColor(...COLOR_PRIMARY);
  doc.rect(14, nextY, 2.5, 8, 'F');

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10.5);
  doc.setTextColor(...COLOR_DARK);
  doc.text(title, 19.5, nextY + 5.5);
  return nextY + 11;
}

function fmtNum(val, suffix = '') {
  if (val === null || val === undefined || val === '') return '—';
  return `${val}${suffix ? ` ${suffix}` : ''}`;
}

/**
 * Génère et télécharge côté navigateur un rapport PDF complet pour la session active.
 */
export async function generateSessionPdfReport({
  session,
  zones = [],
  fichiers = [],
  annotations = [],
  mesures = [],
  usersById = {},
}) {
  if (!session) {
    throw new Error('Aucune session sélectionnée pour générer le rapport PDF.');
  }

  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const pageW = doc.internal.pageSize.getWidth();
  const pageH = doc.internal.pageSize.getHeight();

  const veh = session.vehicules || {};
  const operateur = usersById[session.operateur_id];
  const inspecteur = usersById[session.inspecteur_id];
  const statusLabel = (STATUS_META[session.statut]?.label || session.statut || '—').toUpperCase();

  // -------------------------------------------------------------------------
  // Bandeau d'en-tête
  // -------------------------------------------------------------------------
  doc.setFillColor(...COLOR_DARK);
  doc.rect(0, 0, pageW, 28, 'F');
  doc.setFillColor(...COLOR_PRIMARY);
  doc.rect(0, 28, pageW, 1.5, 'F');

  doc.setTextColor(255, 255, 255);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(15);
  doc.text('PJT SCAN — RAPPORT D’INSPECTION PMR', 14, 12.5);

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.setTextColor(186, 230, 253);
  doc.text(
    `Homologation Véhicules PMR (Arrêté du 23 août 2013)  |  Généré le ${formatDateTime(new Date().toISOString())}`,
    14,
    19.5
  );

  // Pastille statut global
  const statusColor =
    session.statut === 'valide'
      ? COLOR_OK
      : session.statut === 'rejete'
        ? COLOR_DANGER
        : COLOR_WARN;
  doc.setFillColor(...statusColor);
  doc.roundedRect(pageW - 48, 8, 34, 10, 2, 2, 'F');
  doc.setTextColor(255, 255, 255);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.5);
  doc.text(statusLabel, pageW - 31, 14.3, { align: 'center' });

  let y = 35;

  // -------------------------------------------------------------------------
  // 1. Informations véhicule, session & chronométrage
  // -------------------------------------------------------------------------
  y = addSectionTitle(doc, '1. Véhicule, Session de scan et Chronométrage', y);

  const prep = Number(session.duree_prep_min || 0);
  const ext = Number(session.duree_ext_min || 0);
  const inte = Number(session.duree_int_min || 0);
  const ctrl = Number(session.duree_ctrl_rescan_min || 0);
  const upl = Number(session.duree_upload_min || 0);
  const totalMin =
    session.duree_totale_min != null ? Number(session.duree_totale_min) : prep + ext + inte + ctrl + upl;
  const chronoOk = totalMin <= CHRONO_TARGET_MIN;
  const chronoVerdict = chronoOk
    ? `${totalMin} / ${CHRONO_TARGET_MIN} min (CONFORME <= 2h30)`
    : `${totalMin} / ${CHRONO_TARGET_MIN} min (DÉPASSEMENT +${totalMin - CHRONO_TARGET_MIN} min)`;

  autoTable(doc, {
    startY: y,
    theme: 'grid',
    margin: { left: 14, right: 14 },
    styles: { fontSize: 8.5, cellPadding: 2.5, textColor: COLOR_DARK, lineColor: COLOR_BORDER },
    columnStyles: {
      0: { fontStyle: 'bold', fillColor: [248, 250, 252], cellWidth: 38 },
      1: { cellWidth: 53 },
      2: { fontStyle: 'bold', fillColor: [248, 250, 252], cellWidth: 38 },
      3: { cellWidth: 53 },
    },
    body: [
      [
        'Code dossier',
        veh.code_dossier || '—',
        'Nom du test',
        session.nom_test || '—',
      ],
      [
        'Modèle véhicule',
        veh.modele || '—',
        'Protocole scan',
        session.protocole_scan || '—',
      ],
      [
        'Immatriculation / VIN',
        [veh.immatriculation, veh.vin].filter(Boolean).join(' · ') || '—',
        'Matériel utilisé',
        session.materiel_utilise || '—',
      ],
      [
        'Genre / Carrosserie',
        [veh.genre_immat, veh.carrosserie, veh.categorie].filter(Boolean).join(' / ') || '—',
        'Certificat métrologie',
        session.certificat_metrologie_ref || 'Non renseigné',
      ],
      [
        'Opérateur',
        operateur ? `${operateur.nom}${operateur.organisme ? ` (${operateur.organisme})` : ''}` : '—',
        'Inspecteur',
        inspecteur ? `${inspecteur.nom}${inspecteur.organisme ? ` (${inspecteur.organisme})` : ''}` : 'Non affecté',
      ],
    ],
  });

  y = doc.lastAutoTable.finalY + 4;

  autoTable(doc, {
    startY: y,
    theme: 'grid',
    margin: { left: 14, right: 14 },
    headStyles: { fillColor: COLOR_DARK, textColor: [255, 255, 255], fontSize: 8, halign: 'center' },
    styles: { fontSize: 8.2, cellPadding: 2.3, halign: 'center', lineColor: COLOR_BORDER },
    head: [['Préparation', 'Scan Ext.', 'Scan Int.', 'Contrôle/Rescan', 'Upload', 'Total / Objectif 150 min']],
    body: [[`${prep} min`, `${ext} min`, `${inte} min`, `${ctrl} min`, `${upl} min`, chronoVerdict]],
    didParseCell: (hookData) => {
      if (hookData.section === 'body' && hookData.column.index === 5) {
        hookData.cell.styles.fontStyle = 'bold';
        hookData.cell.styles.textColor = chronoOk ? COLOR_OK : COLOR_DANGER;
      }
    },
  });

  y = doc.lastAutoTable.finalY + 7;

  // -------------------------------------------------------------------------
  // 2. Tableau des 12 zones (validation_zones)
  // -------------------------------------------------------------------------
  y = addSectionTitle(doc, '2. Validation des 12 zones de scan (validation_zones)', y);

  const sortedZones = [...zones].sort(
    (a, b) => (ZONE_METADATA[a.code_zone]?.order || 99) - (ZONE_METADATA[b.code_zone]?.order || 99)
  );

  autoTable(doc, {
    startY: y,
    theme: 'striped',
    margin: { left: 14, right: 14 },
    headStyles: { fillColor: COLOR_DARK, textColor: [255, 255, 255], fontSize: 8 },
    styles: { fontSize: 8, cellPadding: 2.2, textColor: COLOR_DARK, lineColor: COLOR_BORDER },
    columnStyles: {
      0: { cellWidth: 52 },
      1: { cellWidth: 26, halign: 'center' },
      2: { cellWidth: 20, halign: 'center' },
      3: { cellWidth: 24, halign: 'center' },
      4: { cellWidth: 14, halign: 'center' },
      5: { cellWidth: 46 },
    },
    head: [['Zone', 'Densité cible', 'Scanné', 'Inspecteur', 'Rescans', 'Commentaire']],
    body: sortedZones.length
      ? sortedZones.map((z) => [
          `${ZONE_METADATA[z.code_zone]?.label || z.code_zone}\n(${z.code_zone})`,
          DENSITY_META[z.densite_cible]?.label || z.densite_cible || '—',
          z.scanne_par_operateur ? 'Oui' : 'Non',
          STATUS_META[z.statut_inspecteur]?.label || z.statut_inspecteur || '—',
          String(z.nb_rescans ?? 0),
          z.commentaire_zone || '—',
        ])
      : [['Aucune zone enregistrée pour cette session', '', '', '', '', '']],
    didParseCell: (hookData) => {
      if (hookData.section !== 'body' || !sortedZones.length) return;
      const z = sortedZones[hookData.row.index];
      if (!z) return;
      if (hookData.column.index === 1 && z.densite_cible === 'haute_critique') {
        hookData.cell.styles.textColor = COLOR_DANGER;
        hookData.cell.styles.fontStyle = 'bold';
      }
      if (hookData.column.index === 2) {
        hookData.cell.styles.textColor = z.scanne_par_operateur ? COLOR_OK : COLOR_MUTED;
        hookData.cell.styles.fontStyle = 'bold';
      }
      if (hookData.column.index === 3) {
        hookData.cell.styles.fontStyle = 'bold';
        hookData.cell.styles.textColor =
          z.statut_inspecteur === 'valide'
            ? COLOR_OK
            : z.statut_inspecteur === 'rejete'
              ? COLOR_DANGER
              : COLOR_WARN;
      }
    },
  });

  y = doc.lastAutoTable.finalY + 7;

  // -------------------------------------------------------------------------
  // 3. Mesures de conformité réglementaire (mesures_conformite)
  // -------------------------------------------------------------------------
  y = addSectionTitle(doc, '3. Mesures de conformité réglementaire (Arrêté du 23 août 2013)', y);

  autoTable(doc, {
    startY: y,
    theme: 'grid',
    margin: { left: 14, right: 14 },
    headStyles: { fillColor: COLOR_DARK, textColor: [255, 255, 255], fontSize: 7.6, halign: 'center' },
    styles: { fontSize: 7.8, cellPadding: 2.2, halign: 'center', textColor: COLOR_DARK, lineColor: COLOR_BORDER },
    columnStyles: {
      0: { halign: 'left', cellWidth: 38 },
    },
    head: [[
      'Protocole / Outil',
      'Pente\n(<= 14.04°)',
      'Seuil\n(< 320 mm)',
      'Largeur\n(>= 730 mm)',
      'H. accès\n(>= 125 cm)',
      'H. int.\n(>= 135 cm)',
      'Gabarit',
      'Écart\nmanuel',
      'Verdict',
    ]],
    body: mesures.length
      ? mesures.map((m) => [
          `${m.outil_mesure}\n(${m.protocole_traitement})`,
          fmtNum(m.pente_rampe_deg, '°'),
          fmtNum(m.hauteur_seuil_mm, 'mm'),
          fmtNum(m.largeur_rampe_mm, 'mm'),
          fmtNum(m.hauteur_acces_cm, 'cm'),
          fmtNum(m.hauteur_interieure_cm, 'cm'),
          m.gabarit_conforme === true ? 'Conforme' : m.gabarit_conforme === false ? 'Non conf.' : '—',
          fmtNum(m.ecart_vs_manuel_mm, 'mm'),
          m.conforme_reglementaire ? 'CONFORME' : 'NON CONFORME',
        ])
      : [['Aucune mesure de conformité enregistrée pour cette session.', '', '', '', '', '', '', '', '']],
    didParseCell: (hookData) => {
      if (hookData.section !== 'body' || !mesures.length) return;
      const m = mesures[hookData.row.index];
      if (!m) return;
      const fieldByCol = {
        1: 'pente_rampe_deg',
        2: 'hauteur_seuil_mm',
        3: 'largeur_rampe_mm',
        4: 'hauteur_acces_cm',
        5: 'hauteur_interieure_cm',
      };
      const field = fieldByCol[hookData.column.index];
      if (field) {
        const ok = checkThreshold(field, m[field]);
        if (ok === true) {
          hookData.cell.styles.textColor = COLOR_OK;
          hookData.cell.styles.fontStyle = 'bold';
        } else if (ok === false) {
          hookData.cell.styles.textColor = COLOR_DANGER;
          hookData.cell.styles.fontStyle = 'bold';
        }
      }
      if (hookData.column.index === 6 && m.gabarit_conforme !== null) {
        hookData.cell.styles.textColor = m.gabarit_conforme ? COLOR_OK : COLOR_DANGER;
        hookData.cell.styles.fontStyle = 'bold';
      }
      if (hookData.column.index === 8) {
        hookData.cell.styles.fontStyle = 'bold';
        hookData.cell.styles.textColor = m.conforme_reglementaire ? COLOR_OK : COLOR_DANGER;
      }
    },
  });

  y = doc.lastAutoTable.finalY + 7;

  // -------------------------------------------------------------------------
  // 4. Liste des annotations 3D (annotations_3d)
  // -------------------------------------------------------------------------
  y = addSectionTitle(doc, `4. Annotations 3D de l'inspecteur (${annotations.length})`, y);

  autoTable(doc, {
    startY: y,
    theme: 'striped',
    margin: { left: 14, right: 14 },
    headStyles: { fillColor: COLOR_DARK, textColor: [255, 255, 255], fontSize: 8 },
    styles: { fontSize: 8, cellPadding: 2.2, textColor: COLOR_DARK, lineColor: COLOR_BORDER },
    columnStyles: {
      0: { cellWidth: 10, halign: 'center' },
      1: { cellWidth: 38 },
      2: { cellWidth: 34, halign: 'center' },
      3: { cellWidth: 20, halign: 'center' },
      4: { cellWidth: 80 },
    },
    head: [['#', 'Zone', 'Coordonnées (x, y, z)', 'Statut', 'Commentaire']],
    body: annotations.length
      ? annotations.map((ann, idx) => {
          const coords =
            ann.x !== null && ann.y !== null && ann.z !== null
              ? `${Number(ann.x).toFixed(3)}, ${Number(ann.y).toFixed(3)}, ${Number(ann.z).toFixed(3)}`
              : '—';
          return [
            String(idx + 1),
            `${ZONE_METADATA[ann.code_zone]?.label || ann.code_zone}\n(${ann.code_zone})`,
            coords,
            STATUS_META[ann.statut]?.label || ann.statut || '—',
            ann.commentaire || '—',
          ];
        })
      : [['—', 'Aucune annotation 3D enregistrée pour cette session.', '', '', '']],
    didParseCell: (hookData) => {
      if (hookData.section !== 'body' || !annotations.length) return;
      const ann = annotations[hookData.row.index];
      if (ann && hookData.column.index === 3) {
        hookData.cell.styles.fontStyle = 'bold';
        hookData.cell.styles.textColor =
          ann.statut === 'valide'
            ? COLOR_OK
            : ann.statut === 'rejete'
              ? COLOR_DANGER
              : COLOR_WARN;
      }
    },
  });

  y = doc.lastAutoTable.finalY + 7;

  // -------------------------------------------------------------------------
  // 5. Encart Traçabilité, Intégrité SHA-256 & Signature électronique
  // -------------------------------------------------------------------------
  if (y > pageH - 72) {
    doc.addPage();
    y = 20;
  }
  y = addSectionTitle(doc, '5. Traçabilité, Intégrité Cryptographique & Signature Opérateur', y);

  const rawFile = fichiers.find((f) => f.type_fichier === 'nuage_brut' || f.type_fichier === 'maillage');
  const potreeFile = fichiers.find((f) => f.type_fichier === 'potree_web');
  const sigDataUrl = await fetchImageAsDataUrl(session.signature_operateur_url);

  const boxTop = y;
  const boxHeight = sigDataUrl ? 56 : 44;
  doc.setDrawColor(...COLOR_BORDER);
  doc.setFillColor(248, 250, 252);
  doc.roundedRect(14, boxTop, 182, boxHeight, 2, 2, 'FD');

  // Colonne gauche : Preuves fichiers & SHA-256
  let ty = boxTop + 6;
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.2);
  doc.setTextColor(...COLOR_DARK);
  doc.text('Fichier brut de référence :', 18, ty);
  doc.setFont('helvetica', 'normal');
  doc.text(
    rawFile
      ? `${rawFile.format} (v${rawFile.version ?? 1}) — ${rawFile.taille_mo ?? '—'} Mo`
      : 'Aucun fichier brut enregistré dans fichiers_3d',
    58,
    ty
  );

  ty += 6;
  doc.setFont('helvetica', 'bold');
  doc.text('Empreinte SHA-256 :', 18, ty);
  ty += 4.5;
  doc.setFont('courier', 'normal');
  doc.setFontSize(7.5);
  doc.setTextColor(...COLOR_PRIMARY);
  const shaText = rawFile?.hash_sha256 || 'Non disponible';
  doc.text(doc.splitTextToSize(shaText, 112), 18, ty);

  ty += 8;
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.2);
  doc.setTextColor(...COLOR_DARK);
  doc.text('Archive Google Drive :', 18, ty);
  ty += 4.2;
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.6);
  doc.setTextColor(...COLOR_MUTED);
  const driveText = rawFile?.url_archive_drive || 'Non archivé sur Drive (--skip-drive ou en attente)';
  doc.text(doc.splitTextToSize(driveText, 112), 18, ty);

  ty += 7.5;
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.2);
  doc.setTextColor(...COLOR_DARK);
  doc.text('Nuage web Potree (Supabase) :', 18, ty);
  ty += 4.2;
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.3);
  doc.setTextColor(...COLOR_MUTED);
  const potreeText = potreeFile?.url_stockage_web || 'Aucun export Potree web lié';
  doc.text(doc.splitTextToSize(potreeText, 112), 18, ty);

  // Colonne droite : Encadré signature électronique opérateur
  const sigBoxX = 135;
  const sigBoxY = boxTop + 4;
  const sigBoxW = 57;
  const sigBoxH = boxHeight - 8;
  doc.setFillColor(255, 255, 255);
  doc.setDrawColor(...COLOR_BORDER);
  doc.roundedRect(sigBoxX, sigBoxY, sigBoxW, sigBoxH, 1.5, 1.5, 'FD');

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8);
  doc.setTextColor(...COLOR_DARK);
  doc.text('Signature opérateur', sigBoxX + sigBoxW / 2, sigBoxY + 5, { align: 'center' });

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.2);
  doc.setTextColor(...COLOR_MUTED);
  doc.text(operateur?.nom || 'Opérateur', sigBoxX + sigBoxW / 2, sigBoxY + 9.2, { align: 'center' });
  doc.text(
    session.date_signature ? `Le ${formatDateTime(session.date_signature)}` : 'Non signée',
    sigBoxX + sigBoxW / 2,
    sigBoxY + 13,
    { align: 'center' }
  );

  if (sigDataUrl) {
    try {
      doc.addImage(sigDataUrl, 'PNG', sigBoxX + 4, sigBoxY + 15.5, sigBoxW - 8, sigBoxH - 18.5);
    } catch {
      doc.text('(Aperçu signature indisponible)', sigBoxX + sigBoxW / 2, sigBoxY + 28, { align: 'center' });
    }
  } else {
    doc.setTextColor(...COLOR_MUTED);
    doc.text('Aucune signature PNG', sigBoxX + sigBoxW / 2, sigBoxY + 25, { align: 'center' });
  }

  // -------------------------------------------------------------------------
  // Pied de page numéroté sur chaque page
  // -------------------------------------------------------------------------
  const totalPages = doc.getNumberOfPages();
  for (let p = 1; p <= totalPages; p++) {
    doc.setPage(p);
    doc.setDrawColor(...COLOR_BORDER);
    doc.line(14, pageH - 12, pageW - 14, pageH - 12);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.5);
    doc.setTextColor(...COLOR_MUTED);
    doc.text(
      `PJT SCAN · Dossier ${veh.code_dossier || ''} / ${session.nom_test || ''} · Session ${session.id}`,
      14,
      pageH - 7.5
    );
    doc.text(`Page ${p} / ${totalPages}`, pageW - 14, pageH - 7.5, { align: 'right' });
  }

  const filename = `Rapport_PJT_SCAN_${sanitizeFilename(veh.code_dossier)}_${sanitizeFilename(session.nom_test)}.pdf`;
  doc.save(filename);
  return filename;
}
