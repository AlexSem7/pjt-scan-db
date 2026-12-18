import {
  ALL_ZONE_CODES,
  DENSITY_META,
  STATUS_META,
  ZONE_METADATA,
  checkThreshold,
  escapeHtml,
  formatDateTime,
  inferZoneFromCoords,
} from './constants.js';
import { generateSessionPdfReport } from './pdfReport.js';
import { supabase } from './supabaseClient.js';
import { ScanViewer3D } from './viewer3d.js';

export class InspectorView {
  constructor({ getState, onDataChanged, showToast }) {
    this.getState = getState;
    this.onDataChanged = onDataChanged;
    this.showToast = showToast;

    this.pendingCoords = null;
    this.lastLoadedPotreeKey = null;

    this.viewerSourceInfo = document.getElementById('viewer-source-info');
    this.toggleAnnotateBtn = document.getElementById('toggle-annotate-btn');
    this.localStlInput = document.getElementById('local-stl-input');
    this.togglePointsBtn = document.getElementById('toggle-points-btn');
    this.resetCameraBtn = document.getElementById('reset-camera-btn');
    this.annotateBanner = document.getElementById('annotate-banner');

    this.annotationForm = document.getElementById('annotation-form');
    this.annCoordsDisplay = document.getElementById('ann-coords-display');
    this.annZoneSelect = document.getElementById('ann-zone');
    this.annStatutSelect = document.getElementById('ann-statut');
    this.annCommentInput = document.getElementById('ann-commentaire');
    this.cancelAnnBtn = document.getElementById('cancel-annotation-btn');
    this.saveAnnBtn = document.getElementById('save-annotation-btn');

    this.annotationsCountEl = document.getElementById('annotations-count');
    this.annotationsListEl = document.getElementById('annotations-list');

    this.traceContentEl = document.getElementById('traceability-content');
    this.auditLogListEl = document.getElementById('audit-log-list');
    this.downloadPdfBtn = document.getElementById('download-pdf-btn');

    this.inspZonesSummaryEl = document.getElementById('insp-zones-summary');
    this.inspZonesGridEl = document.getElementById('insp-zones-grid');
    this.validateSessionBtn = document.getElementById('validate-session-btn');
    this.rejectSessionBtn = document.getElementById('reject-session-btn');

    this.toggleMeasureBtn = document.getElementById('toggle-measure-form-btn');
    this.measureForm = document.getElementById('measure-form');
    this.cancelMeasureBtn = document.getElementById('cancel-measure-btn');
    this.measuresTbody = document.getElementById('measures-tbody');

    this._populateZoneSelect();
    this._initViewer();
    this._bindEvents();
  }

  _populateZoneSelect() {
    this.annZoneSelect.innerHTML = ALL_ZONE_CODES.map(
      (code) => `<option value="${code}">${escapeHtml(ZONE_METADATA[code].label)} (${code})</option>`
    ).join('');
  }

  _initViewer() {
    this.viewer = new ScanViewer3D(
      document.getElementById('viewer-container'),
      document.getElementById('viewer-overlay-labels'),
      document.getElementById('viewer-coords-hud'),
      {
        onPick: (coords) => this._openAnnotationForm(coords),
        onMarkerClick: (ann) => {
          this.showToast(
            `Marqueur ${ann.code_zone} (${STATUS_META[ann.statut]?.label || ann.statut}) : ${ann.commentaire}`,
            'success'
          );
        },
      }
    );
  }

  _bindEvents() {
    this.toggleAnnotateBtn.addEventListener('click', () => {
      const next = !this.viewer.annotateMode;
      this.viewer.setAnnotateMode(next);
      this.toggleAnnotateBtn.classList.toggle('active', next);
      this.toggleAnnotateBtn.textContent = next
        ? '📍 Mode Annoter en 3D : ON'
        : '📍 Mode Annoter en 3D : OFF';
      this.annotateBanner.classList.toggle('hidden', !next);
      if (!next) this.annotationForm.classList.add('hidden');
    });

    this.togglePointsBtn.addEventListener('click', () => {
      const mode = this.viewer.cycleDisplayMode();
      const labels = {
        both: 'Nuage + Gabarit',
        points: 'Nuage seul',
        mesh: 'Gabarit seul',
      };
      this.togglePointsBtn.textContent = labels[mode] || 'Nuage + Gabarit';
    });

    this.resetCameraBtn.addEventListener('click', () => this.viewer.resetCamera());

    this.localStlInput?.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      this.viewerSourceInfo.textContent = `Chargement du fichier STL local (${file.name}, ${(file.size / (1024 * 1024)).toFixed(2)} Mo)…`;
      try {
        const info = await this.viewer.loadLocalStlFile(file);
        this.viewerSourceInfo.textContent = info.message;
        this.showToast(`Maillage STL chargé : ${file.name}`, 'success');
      } catch (err) {
        this.viewerSourceInfo.textContent = `Erreur lecture STL (${file.name}) : ${err.message}`;
        this.showToast(`Impossible de lire le STL : ${err.message}`, 'error');
      } finally {
        e.target.value = '';
      }
    });

    this.cancelAnnBtn.addEventListener('click', () => {
      this.pendingCoords = null;
      this.annotationForm.classList.add('hidden');
      this.viewer.clearPreviewPin();
    });

    this.annotationForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      await this._saveAnnotation();
    });

    this.validateSessionBtn.addEventListener('click', () => this._updateSessionVerdict('valide'));
    this.rejectSessionBtn.addEventListener('click', () => this._updateSessionVerdict('rejete'));

    this.downloadPdfBtn?.addEventListener('click', () => this._handleDownloadPdf());

    this.toggleMeasureBtn.addEventListener('click', () => {
      this.measureForm.classList.toggle('hidden');
    });
    this.cancelMeasureBtn.addEventListener('click', () => {
      this.measureForm.reset();
      this.measureForm.classList.add('hidden');
    });
    this.measureForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      await this._saveMeasure();
    });
  }

  async _handleDownloadPdf() {
    const state = this.getState();
    if (!state.session) {
      this.showToast('Aucune session active à exporter en PDF.', 'error');
      return;
    }

    this.downloadPdfBtn.disabled = true;
    const originalText = this.downloadPdfBtn.textContent;
    this.downloadPdfBtn.textContent = '⏳ Génération PDF…';
    try {
      const filename = await generateSessionPdfReport(state);
      this.showToast(`Rapport PDF téléchargé : ${filename}`, 'success');
    } catch (err) {
      this.showToast(`Erreur génération PDF : ${err.message}`, 'error');
    } finally {
      this.downloadPdfBtn.disabled = false;
      this.downloadPdfBtn.textContent = originalText;
    }
  }

  onTabActivated() {
    this.viewer.resize();
  }

  async render() {
    const { session, zones, fichiers, annotations, mesures, logs, usersById } = this.getState();

    const uploadBrutLog = (logs || []).find((l) => l.action === 'UPLOAD_BRUT');
    const rawFileName = uploadBrutLog?.details?.fichier_brut || null;

    // Recharge la scène 3D uniquement si la session ou la liste des fichiers change
    const filesSig = (fichiers || [])
      .map((f) => `${f.id}:${f.url_stockage_web || f.url_r2 || ''}`)
      .join('|');
    const loadKey = `${session?.id || ''}::${filesSig}`;
    if (loadKey !== this.lastLoadedPotreeKey) {
      this.lastLoadedPotreeKey = loadKey;
      this.viewerSourceInfo.textContent = 'Chargement de la scène 3D…';
      const info = await this.viewer.loadFromSessionFiles(fichiers || [], rawFileName);
      this.viewerSourceInfo.textContent = info.message;
    }

    this.viewer.setAnnotations(annotations || []);
    this._renderAnnotationsList(annotations || [], usersById || {});
    this._renderTraceability(session, fichiers || [], logs || [], usersById || {});
    this._renderAuditLogs(logs || [], usersById || {});
    this._renderInspectorZones(zones || []);
    this._renderMeasures(mesures || []);
  }

  /* ---------------- Annotations 3D ---------------- */

  _openAnnotationForm(coords) {
    this.pendingCoords = coords;
    this.annCoordsDisplay.textContent = `x: ${coords.x.toFixed(3)}, y: ${coords.y.toFixed(3)}, z: ${coords.z.toFixed(3)}`;
    this.annZoneSelect.value = inferZoneFromCoords(coords.x, coords.y, coords.z);
    this.annStatutSelect.value = 'a_valider';
    this.annCommentInput.value = '';
    this.annotationForm.classList.remove('hidden');
    this.annCommentInput.focus();
  }

  async _saveAnnotation() {
    const { session, activeUser } = this.getState();
    if (!session || !this.pendingCoords) return;

    const commentaire = this.annCommentInput.value.trim();
    if (!commentaire) return;

    this.saveAnnBtn.disabled = true;
    try {
      const { error } = await supabase.from('annotations_3d').insert({
        session_id: session.id,
        auteur_id: activeUser?.id || session.inspecteur_id || session.operateur_id,
        code_zone: this.annZoneSelect.value,
        x: this.pendingCoords.x,
        y: this.pendingCoords.y,
        z: this.pendingCoords.z,
        commentaire,
        statut: this.annStatutSelect.value,
      });
      if (error) throw error;

      this.pendingCoords = null;
      this.annotationForm.classList.add('hidden');
      this.viewer.clearPreviewPin();
      this.showToast('Annotation 3D enregistrée dans annotations_3d.', 'success');
      await this.onDataChanged({ silent: true });
    } catch (err) {
      this.showToast(`Erreur enregistrement annotation : ${err.message}`, 'error');
    } finally {
      this.saveAnnBtn.disabled = false;
    }
  }

  _renderAnnotationsList(annotations, usersById) {
    this.annotationsCountEl.textContent = String(annotations.length);
    if (!annotations.length) {
      this.annotationsListEl.innerHTML =
        '<p class="muted">Aucune annotation 3D pour cette session. Activez le mode « Annoter en 3D » puis cliquez sur le modèle.</p>';
      return;
    }

    this.annotationsListEl.innerHTML = annotations
      .map((ann, idx) => {
        const statusMeta = STATUS_META[ann.statut] || STATUS_META.a_valider;
        const zoneLabel = ZONE_METADATA[ann.code_zone]?.label || ann.code_zone;
        const auteur = usersById[ann.auteur_id]?.nom || 'Inspecteur';
        const coords =
          ann.x !== null && ann.y !== null && ann.z !== null
            ? `(${Number(ann.x).toFixed(2)}, ${Number(ann.y).toFixed(2)}, ${Number(ann.z).toFixed(2)})`
            : '—';

        return `
          <div class="annotation-card">
            <div class="annotation-card-top">
              <strong>#${idx + 1} · ${escapeHtml(zoneLabel)}</strong>
              <span class="badge ${statusMeta.className}">${escapeHtml(statusMeta.label)}</span>
            </div>
            <div>${escapeHtml(ann.commentaire)}</div>
            <div class="annotation-card-top muted">
              <span><code>${coords}</code> · ${escapeHtml(auteur)} · ${formatDateTime(ann.created_at)}</span>
              <div style="display:flex;gap:6px;">
                <button type="button" class="btn btn-ghost btn-sm" data-focus-idx="${idx}">🎯 Voir</button>
                <button type="button" class="btn btn-success btn-sm" data-ann-id="${escapeHtml(ann.id)}" data-ann-status="valide">✓</button>
                <button type="button" class="btn btn-danger btn-sm" data-ann-id="${escapeHtml(ann.id)}" data-ann-status="rejete">✕</button>
              </div>
            </div>
          </div>
        `;
      })
      .join('');

    this.annotationsListEl.querySelectorAll('[data-focus-idx]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const ann = annotations[Number(btn.dataset.focusIdx)];
        if (ann && ann.x !== null) {
          this.viewer.focusPoint(Number(ann.x), Number(ann.y), Number(ann.z));
        }
      });
    });

    this.annotationsListEl.querySelectorAll('[data-ann-id]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const annId = btn.dataset.annId;
        const newStatus = btn.dataset.annStatus;
        btn.disabled = true;
        try {
          const { error } = await supabase
            .from('annotations_3d')
            .update({ statut: newStatus })
            .eq('id', annId);
          if (error) throw error;
          this.showToast(`Statut de l'annotation passé à '${newStatus}'.`, 'success');
          await this.onDataChanged({ silent: true });
        } catch (err) {
          this.showToast(`Erreur mise à jour annotation : ${err.message}`, 'error');
        } finally {
          btn.disabled = false;
        }
      });
    });
  }

  /* ---------------- Traçabilité & Journal d'audit ---------------- */

  _renderTraceability(session, fichiers, logs, usersById) {
    if (!session) {
      this.traceContentEl.innerHTML = '<p class="muted">Aucune session sélectionnée.</p>';
      return;
    }

    const operateur = usersById[session.operateur_id];
    const inspecteur = usersById[session.inspecteur_id];
    const statusMeta = STATUS_META[session.statut] || { label: session.statut || '—', className: 'badge-neutral' };
    const rawFile =
      fichiers.find((f) => f.type_fichier === 'nuage_brut' || f.type_fichier === 'maillage') ||
      fichiers[0];
    const potreeFile = fichiers.find((f) => f.type_fichier === 'potree_web');
    const uploadBrutLog = logs.find((l) => l.action === 'UPLOAD_BRUT');
    const rawFileName = uploadBrutLog?.details?.fichier_brut || null;

    const driveValue = rawFile?.url_archive_drive;
    const driveHtml = driveValue
      ? driveValue.startsWith('http://') || driveValue.startsWith('https://')
        ? `<a href="${escapeHtml(driveValue)}" target="_blank" rel="noopener" style="color:#38bdf8;">Ouvrir l'archive Drive ↗</a>`
        : `<code>${escapeHtml(driveValue)}</code>`
      : '<span class="muted">Non archivé sur Drive (--skip-drive ou en attente)</span>';

    const potreeUrl = potreeFile?.url_stockage_web || potreeFile?.url_r2 || null;
    const potreeHtml = potreeUrl
      ? `<a href="${escapeHtml(potreeUrl)}" target="_blank" rel="noopener" style="color:#38bdf8;word-break:break-all;">${escapeHtml(potreeUrl)}</a>`
      : '<span class="muted">Aucun dossier Potree web lié (fallback 3D / STL local actif)</span>';

    const uploadBrutHtml = uploadBrutLog
      ? `<div><strong>${escapeHtml(uploadBrutLog.details?.fichier_brut || 'Fichier brut')}</strong> · ${formatDateTime(uploadBrutLog.created_at)}</div>
         <div class="muted">Par ${escapeHtml(usersById[uploadBrutLog.utilisateur_id]?.nom || operateur?.nom || 'Opérateur')} · ${escapeHtml(uploadBrutLog.details?.format || rawFile?.format || '')} (${uploadBrutLog.details?.taille_mo ?? rawFile?.taille_mo ?? '—'} Mo) · skip_drive=${String(Boolean(uploadBrutLog.details?.skip_drive))}</div>`
      : '<span class="muted">Aucune trace UPLOAD_BRUT enregistrée.</span>';

    this.traceContentEl.innerHTML = `
      <div class="trace-row">
        <label>Session &amp; Statut</label>
        <div class="value" style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;">
          <div>
            <strong>${escapeHtml(session.nom_test)}</strong>
            <div class="muted"><code>${escapeHtml(session.id)}</code></div>
          </div>
          <span class="badge ${statusMeta.className}">${escapeHtml(statusMeta.label)}</span>
        </div>
      </div>

      <div class="trace-row">
        <label>Opérateur, Inspecteur &amp; Matériel</label>
        <div class="value">
          <div>Opérateur : <strong>${escapeHtml(operateur?.nom || 'Inconnu')}</strong> ${operateur?.organisme ? `<span class="muted">(${escapeHtml(operateur.organisme)})</span>` : ''}</div>
          <div>Inspecteur : <strong>${escapeHtml(inspecteur?.nom || 'Non affecté')}</strong> ${inspecteur?.organisme ? `<span class="muted">(${escapeHtml(inspecteur.organisme)})</span>` : ''}</div>
          <div class="muted">${escapeHtml(session.materiel_utilise)} · <code>${escapeHtml(session.protocole_scan)}</code></div>
        </div>
      </div>

      <div class="trace-row">
        <label>Signature opérateur</label>
        <div class="value">
          ${
            session.signature_operateur_url
              ? `<div>Signé le <strong>${formatDateTime(session.date_signature)}</strong></div>
                 <img src="${escapeHtml(session.signature_operateur_url)}" alt="Signature opérateur" class="sig-thumb" />`
              : '<span class="muted">Aucune signature enregistrée pour le moment.</span>'
          }
        </div>
      </div>

      <div class="trace-row">
        <label>Empreinte SHA-256 ${rawFile ? `(${rawFileName ? `${escapeHtml(rawFileName)} · ` : ''}${escapeHtml(rawFile.format)} · ${rawFile.taille_mo ?? '—'} Mo)` : ''}</label>
        <div class="hash-box">
          ${
            rawFile?.hash_sha256
              ? `<code>${escapeHtml(rawFile.hash_sha256)}</code>
                 <button type="button" class="btn btn-ghost btn-sm" id="copy-sha256-btn">Copier</button>`
              : '<span class="muted">Aucun fichier brut enregistré dans fichiers_3d.</span>'
          }
        </div>
        ${rawFile ? `<div class="muted" style="margin-top:4px;">ID <code>${escapeHtml(rawFile.id)}</code> · ${escapeHtml(rawFile.type_fichier)} · v${rawFile.version ?? 1}</div>` : ''}
      </div>

      <div class="trace-row">
        <label>Trace UPLOAD_BRUT (logs_audit)</label>
        <div class="value">${uploadBrutHtml}</div>
      </div>

      <div class="trace-row">
        <label>Archive Google Drive (Brut / CAO)</label>
        <div class="value">${driveHtml}</div>
      </div>

      <div class="trace-row">
        <label>Stockage Web Potree (Bucket scans)</label>
        <div class="value">${potreeHtml}</div>
      </div>
    `;

    const copyBtn = document.getElementById('copy-sha256-btn');
    if (copyBtn && rawFile?.hash_sha256) {
      copyBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(rawFile.hash_sha256);
          this.showToast('Empreinte SHA-256 copiée dans le presse-papiers.', 'success');
        } catch {
          this.showToast('Copie impossible sur ce navigateur.', 'error');
        }
      });
    }
  }

  _renderAuditLogs(logs, usersById) {
    if (!logs.length) {
      this.auditLogListEl.innerHTML = '<p class="muted">Aucune entrée d’audit pour cette session.</p>';
      return;
    }

    this.auditLogListEl.innerHTML = logs
      .slice(0, 12)
      .map((entry) => {
        const user = usersById[entry.utilisateur_id]?.nom || 'Système';
        const summary = entry.details?.code_zone
          ? `Zone : ${entry.details.code_zone}`
          : entry.details?.fichier_brut
            ? `Fichier : ${entry.details.fichier_brut}`
            : entry.details?.storage_path
              ? `Signature : ${entry.details.storage_path}`
              : '';
        return `
          <div class="audit-item">
            <div class="audit-item-top">
              <span>${escapeHtml(entry.action)}</span>
              <span class="muted">${formatDateTime(entry.created_at)}</span>
            </div>
            <div class="muted">${escapeHtml(user)}${summary ? ` · ${escapeHtml(summary)}` : ''}</div>
          </div>
        `;
      })
      .join('');
  }

  /* ---------------- Validation des 12 zones ---------------- */

  _renderInspectorZones(zones) {
    const sorted = [...zones].sort(
      (a, b) => (ZONE_METADATA[a.code_zone]?.order || 99) - (ZONE_METADATA[b.code_zone]?.order || 99)
    );

    const nbValide = sorted.filter((z) => z.statut_inspecteur === 'valide').length;
    const nbRejete = sorted.filter((z) => z.statut_inspecteur === 'rejete').length;
    this.inspZonesSummaryEl.textContent = `${nbValide} validées · ${nbRejete} rejetées · ${sorted.length - nbValide - nbRejete} en attente`;

    this.inspZonesGridEl.innerHTML = sorted
      .map((z) => {
        const meta = ZONE_METADATA[z.code_zone] || { label: z.code_zone };
        const density = DENSITY_META[z.densite_cible] || DENSITY_META.standard;
        const status = STATUS_META[z.statut_inspecteur] || STATUS_META.a_valider;

        return `
          <div class="insp-zone-card ${escapeHtml(z.statut_inspecteur)}">
            <div class="insp-zone-head">
              <div>
                <div class="zone-name">${escapeHtml(meta.label)}</div>
                <code>${escapeHtml(z.code_zone)}</code>
              </div>
              <span class="badge ${status.className}">${escapeHtml(status.label)}</span>
            </div>
            <div class="insp-zone-badges">
              <span class="badge ${density.className}">${escapeHtml(density.label)}</span>
              <span class="badge ${z.scanne_par_operateur ? 'badge-ok' : 'badge-neutral'}">
                ${z.scanne_par_operateur ? '✓ Scannée opérateur' : '○ Non scannée'}
              </span>
            </div>
            <input
              type="text"
              class="insp-zone-comment"
              data-comment-zone="${escapeHtml(z.id)}"
              value="${escapeHtml(z.commentaire_zone || '')}"
              placeholder="Commentaire d'inspection (optionnel)…"
            />
            <div class="insp-zone-actions">
              <button
                type="button"
                class="btn btn-success btn-sm"
                data-zone-action="valide"
                data-zone-id="${escapeHtml(z.id)}"
                data-code-zone="${escapeHtml(z.code_zone)}"
              >✓ Valider</button>
              <button
                type="button"
                class="btn btn-danger btn-sm"
                data-zone-action="rejete"
                data-zone-id="${escapeHtml(z.id)}"
                data-code-zone="${escapeHtml(z.code_zone)}"
              >✕ Rejeter</button>
            </div>
          </div>
        `;
      })
      .join('');

    this.inspZonesGridEl.querySelectorAll('[data-zone-action]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const zoneId = btn.dataset.zoneId;
        const codeZone = btn.dataset.codeZone;
        const newStatus = btn.dataset.zoneAction;
        const commentInput = this.inspZonesGridEl.querySelector(`[data-comment-zone="${zoneId}"]`);
        const commentaire = commentInput ? commentInput.value.trim() : '';
        await this._validateZone(zoneId, codeZone, newStatus, commentaire, btn);
      });
    });
  }

  async _validateZone(zoneId, codeZone, newStatus, commentaire, btn) {
    const { session, activeUser } = this.getState();
    if (!session) return;

    btn.disabled = true;
    try {
      const { error: updErr } = await supabase
        .from('validation_zones')
        .update({
          statut_inspecteur: newStatus,
          commentaire_zone: commentaire || null,
          updated_at: new Date().toISOString(),
        })
        .eq('id', zoneId);
      if (updErr) throw updErr;

      const auditAction = newStatus === 'valide' ? 'VALIDATION_ZONE' : 'REJET_ZONE';
      const { error: auditErr } = await supabase.from('logs_audit').insert({
        session_id: session.id,
        utilisateur_id: activeUser?.id || session.inspecteur_id || session.operateur_id,
        action: auditAction,
        details: {
          code_zone: codeZone,
          statut_inspecteur: newStatus,
          commentaire_zone: commentaire || null,
        },
      });
      if (auditErr) throw auditErr;

      this.showToast(`Zone ${codeZone} -> ${newStatus} (${auditAction} journalisé).`, 'success');
      await this.onDataChanged({ silent: true });
    } catch (err) {
      this.showToast(`Erreur validation zone : ${err.message}`, 'error');
    } finally {
      btn.disabled = false;
    }
  }

  async _updateSessionVerdict(statut) {
    const { session, activeUser } = this.getState();
    if (!session) return;

    this.validateSessionBtn.disabled = true;
    this.rejectSessionBtn.disabled = true;
    try {
      const { error: updErr } = await supabase
        .from('sessions_scan')
        .update({ statut })
        .eq('id', session.id);
      if (updErr) throw updErr;

      const action = statut === 'valide' ? 'VALIDATION_SESSION' : 'REJET_SESSION';
      const { error: auditErr } = await supabase.from('logs_audit').insert({
        session_id: session.id,
        utilisateur_id: activeUser?.id || session.inspecteur_id || session.operateur_id,
        action,
        details: { nouveau_statut: statut },
      });
      if (auditErr) throw auditErr;

      this.showToast(`Dossier mis à jour : statut '${statut}'.`, 'success');
      await this.onDataChanged();
    } catch (err) {
      this.showToast(`Erreur mise à jour dossier : ${err.message}`, 'error');
    } finally {
      this.validateSessionBtn.disabled = false;
      this.rejectSessionBtn.disabled = false;
    }
  }

  /* ---------------- Mesures de conformité ---------------- */

  _renderMeasures(mesures) {
    if (!mesures.length) {
      this.measuresTbody.innerHTML =
        '<tr><td colspan="9" class="muted center">Aucune mesure enregistrée pour cette session. Cliquez sur « + Ajouter une mesure » pour saisir un relevé.</td></tr>';
      return;
    }

    const fmtCell = (field, val, suffix) => {
      if (val === null || val === undefined) return '<span class="muted">—</span>';
      const ok = checkThreshold(field, val);
      const cls = ok === true ? 'cell-ok' : ok === false ? 'cell-fail' : '';
      const icon = ok === true ? '✓ ' : ok === false ? '✕ ' : '';
      return `<span class="${cls}">${icon}${val} ${suffix}</span>`;
    };

    this.measuresTbody.innerHTML = mesures
      .map((m) => {
        const gabaritHtml =
          m.gabarit_conforme === true
            ? '<span class="badge badge-ok">✓ Conforme</span>'
            : m.gabarit_conforme === false
              ? '<span class="badge badge-danger">✕ Non conforme</span>'
              : '<span class="muted">—</span>';

        const verdictHtml =
          m.conforme_reglementaire === true
            ? '<span class="badge badge-ok">✓ CONFORME</span>'
            : '<span class="badge badge-danger">✕ NON CONFORME</span>';

        return `
          <tr>
            <td>
              <strong>${escapeHtml(m.outil_mesure)}</strong>
              <div class="muted"><code>${escapeHtml(m.protocole_traitement)}</code>${m.duree_traitement_min != null ? ` · ${m.duree_traitement_min} min` : ''}</div>
              ${m.notes ? `<div class="muted">${escapeHtml(m.notes)}</div>` : ''}
            </td>
            <td>${fmtCell('pente_rampe_deg', m.pente_rampe_deg, '°')}</td>
            <td>${fmtCell('hauteur_seuil_mm', m.hauteur_seuil_mm, 'mm')}</td>
            <td>${fmtCell('largeur_rampe_mm', m.largeur_rampe_mm, 'mm')}</td>
            <td>${fmtCell('hauteur_acces_cm', m.hauteur_acces_cm, 'cm')}</td>
            <td>${fmtCell('hauteur_interieure_cm', m.hauteur_interieure_cm, 'cm')}</td>
            <td>${gabaritHtml}</td>
            <td>${m.ecart_vs_manuel_mm != null ? `${m.ecart_vs_manuel_mm} mm` : '<span class="muted">—</span>'}</td>
            <td>${verdictHtml}</td>
          </tr>
        `;
      })
      .join('');
  }

  async _saveMeasure() {
    const { session } = this.getState();
    if (!session) return;

    const fd = new FormData(this.measureForm);
    const numOrNull = (key) => {
      const raw = String(fd.get(key) ?? '').trim();
      if (!raw) return null;
      const num = Number(raw);
      return Number.isNaN(num) ? null : num;
    };

    const payload = {
      session_id: session.id,
      protocole_traitement: String(fd.get('protocole_traitement')),
      outil_mesure: String(fd.get('outil_mesure')).trim(),
      duree_traitement_min: numOrNull('duree_traitement_min'),
      pente_rampe_deg: numOrNull('pente_rampe_deg'),
      hauteur_seuil_mm: numOrNull('hauteur_seuil_mm'),
      largeur_rampe_mm: numOrNull('largeur_rampe_mm'),
      hauteur_acces_cm: numOrNull('hauteur_acces_cm'),
      hauteur_interieure_cm: numOrNull('hauteur_interieure_cm'),
      ecart_vs_manuel_mm: numOrNull('ecart_vs_manuel_mm'),
      gabarit_conforme: fd.get('gabarit_conforme') === 'true',
      notes: String(fd.get('notes') ?? '').trim() || null,
    };

    try {
      const { error } = await supabase.from('mesures_conformite').insert(payload);
      if (error) throw error;
      this.measureForm.reset();
      this.measureForm.classList.add('hidden');
      this.showToast('Mesure enregistrée et conformité calculée automatiquement.', 'success');
      await this.onDataChanged({ silent: true });
    } catch (err) {
      this.showToast(`Erreur enregistrement mesure : ${err.message}`, 'error');
    }
  }
}
