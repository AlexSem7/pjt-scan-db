import {
  CHRONO_TARGET_MIN,
  DENSITY_META,
  STATUS_META,
  ZONE_METADATA,
  escapeHtml,
  formatDateTime,
} from './constants.js';
import { STORAGE_BUCKET, supabase } from './supabaseClient.js';

const CHRONO_FIELDS = [
  'duree_prep_min',
  'duree_ext_min',
  'duree_int_min',
  'duree_ctrl_rescan_min',
  'duree_upload_min',
];

export class OperatorView {
  constructor({ getState, onDataChanged, showToast }) {
    this.getState = getState;
    this.onDataChanged = onDataChanged;
    this.showToast = showToast;

    this.extListEl = document.getElementById('op-zones-ext');
    this.intListEl = document.getElementById('op-zones-int');
    this.zonesCountEl = document.getElementById('op-zones-count');
    this.zonesBarEl = document.getElementById('op-zones-bar');

    this.chronoForm = document.getElementById('chrono-form');
    this.chronoBadgeEl = document.getElementById('chrono-total-badge');
    this.chronoGaugeFill = document.getElementById('chrono-gauge-fill');
    this.chronoStatusText = document.getElementById('chrono-status-text');
    this.saveChronoBtn = document.getElementById('save-chrono-btn');

    this.canvas = document.getElementById('signature-canvas');
    this.ctx = this.canvas.getContext('2d');
    this.sigHint = document.getElementById('signature-hint');
    this.clearSigBtn = document.getElementById('clear-signature-btn');
    this.submitSigBtn = document.getElementById('submit-signature-btn');
    this.existingSigWrap = document.getElementById('existing-signature-preview');
    this.existingSigImg = document.getElementById('existing-signature-img');
    this.existingSigDate = document.getElementById('existing-signature-date');

    this.isDrawing = false;
    this.hasInk = false;

    this._initChronoListeners();
    this._initSignatureCanvas();
  }

  render() {
    const { session, zones } = this.getState();
    this._renderZones(zones || []);
    this._renderChrono(session);
    this._renderExistingSignature(session);
    this._resizeCanvasPreserve(false);
  }

  _renderZones(zones) {
    const sorted = [...zones].sort(
      (a, b) => (ZONE_METADATA[a.code_zone]?.order || 99) - (ZONE_METADATA[b.code_zone]?.order || 99)
    );
    const extZones = sorted.filter((z) => ZONE_METADATA[z.code_zone]?.group === 'ext');
    const intZones = sorted.filter((z) => ZONE_METADATA[z.code_zone]?.group === 'int');

    const scannedCount = sorted.filter((z) => z.scanne_par_operateur).length;
    const total = sorted.length || 12;
    this.zonesCountEl.textContent = `${scannedCount} / ${total}`;
    this.zonesBarEl.style.width = `${Math.round((scannedCount / total) * 100)}%`;

    this.extListEl.innerHTML = extZones.map((z) => this._zoneCardHtml(z)).join('');
    this.intListEl.innerHTML = intZones.map((z) => this._zoneCardHtml(z)).join('');

    for (const container of [this.extListEl, this.intListEl]) {
      container.querySelectorAll('input[type="checkbox"]').forEach((checkbox) => {
        checkbox.addEventListener('change', async (e) => {
          const zoneId = e.target.dataset.zoneId;
          const checked = e.target.checked;
          const card = e.target.closest('.zone-item');
          card?.classList.toggle('checked', checked);
          await this._toggleZone(zoneId, checked, e.target);
        });
      });
    }
  }

  _zoneCardHtml(zone) {
    const meta = ZONE_METADATA[zone.code_zone] || { label: zone.code_zone };
    const density = DENSITY_META[zone.densite_cible] || DENSITY_META.standard;
    const inspStatus = STATUS_META[zone.statut_inspecteur] || STATUS_META.a_valider;

    return `
      <label class="zone-item ${zone.scanne_par_operateur ? 'checked' : ''}">
        <input
          type="checkbox"
          data-zone-id="${escapeHtml(zone.id)}"
          ${zone.scanne_par_operateur ? 'checked' : ''}
        />
        <div class="zone-item-body">
          <div class="zone-item-top">
            <span class="zone-name">${escapeHtml(meta.label)}</span>
            <span class="badge ${density.className}">${escapeHtml(density.label)}</span>
          </div>
          <div class="zone-item-meta">
            <code>${escapeHtml(zone.code_zone)}</code>
            <span class="badge ${inspStatus.className}">Inspecteur : ${escapeHtml(inspStatus.label)}</span>
            ${zone.nb_rescans > 0 ? `<span>Rescans : ${zone.nb_rescans}</span>` : ''}
          </div>
          ${
            zone.commentaire_zone
              ? `<div class="muted" style="margin-top:4px;">💬 ${escapeHtml(zone.commentaire_zone)}</div>`
              : ''
          }
        </div>
      </label>
    `;
  }

  async _toggleZone(zoneId, checked, checkboxEl) {
    checkboxEl.disabled = true;
    try {
      const { error } = await supabase
        .from('validation_zones')
        .update({
          scanne_par_operateur: checked,
          updated_at: new Date().toISOString(),
        })
        .eq('id', zoneId);

      if (error) throw error;
      this.showToast(checked ? 'Zone marquée comme scannée.' : 'Zone décochée.', 'success');
      await this.onDataChanged({ silent: true });
    } catch (err) {
      checkboxEl.checked = !checked;
      checkboxEl.closest('.zone-item')?.classList.toggle('checked', !checked);
      this.showToast(`Erreur mise à jour zone : ${err.message}`, 'error');
    } finally {
      checkboxEl.disabled = false;
    }
  }

  /* ---------------- Chronométrage 5 phases ---------------- */

  _initChronoListeners() {
    for (const field of CHRONO_FIELDS) {
      const input = document.getElementById(field);
      input?.addEventListener('input', () => this._updateChronoGauge());
    }

    this.chronoForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const { session } = this.getState();
      if (!session) return;

      const payload = {};
      for (const field of CHRONO_FIELDS) {
        const val = parseInt(document.getElementById(field).value, 10);
        payload[field] = Number.isNaN(val) || val < 0 ? 0 : val;
      }

      this.saveChronoBtn.disabled = true;
      try {
        const { error } = await supabase
          .from('sessions_scan')
          .update(payload)
          .eq('id', session.id);

        if (error) throw error;
        this.showToast('Temps des 5 phases enregistrés dans Supabase.', 'success');
        await this.onDataChanged({ silent: true });
      } catch (err) {
        this.showToast(`Erreur enregistrement chronos : ${err.message}`, 'error');
      } finally {
        this.saveChronoBtn.disabled = false;
      }
    });
  }

  _renderChrono(session) {
    for (const field of CHRONO_FIELDS) {
      const input = document.getElementById(field);
      if (input) input.value = session ? Number(session[field] || 0) : 0;
    }
    this._updateChronoGauge();
  }

  _updateChronoGauge() {
    const total = CHRONO_FIELDS.reduce((sum, field) => {
      const val = parseInt(document.getElementById(field)?.value || '0', 10);
      return sum + (Number.isNaN(val) || val < 0 ? 0 : val);
    }, 0);

    const pct = Math.min(100, Math.round((total / CHRONO_TARGET_MIN) * 100));
    this.chronoGaugeFill.style.width = `${pct}%`;
    this.chronoGaugeFill.classList.remove('warn', 'over');
    this.chronoBadgeEl.classList.remove('badge-ok', 'badge-warn', 'badge-danger');

    const hours = Math.floor(total / 60);
    const mins = total % 60;
    const hhmm = hours > 0 ? `${hours}h${String(mins).padStart(2, '0')}` : `${mins} min`;
    this.chronoBadgeEl.textContent = `${total} / ${CHRONO_TARGET_MIN} min (${hhmm})`;

    if (total > CHRONO_TARGET_MIN) {
      this.chronoGaugeFill.classList.add('over');
      this.chronoBadgeEl.classList.add('badge-danger');
      this.chronoStatusText.textContent = `Dépassement de +${total - CHRONO_TARGET_MIN} min`;
    } else if (total >= 135) {
      this.chronoGaugeFill.classList.add('warn');
      this.chronoBadgeEl.classList.add('badge-warn');
      this.chronoStatusText.textContent = `Proche de la limite (${CHRONO_TARGET_MIN - total} min restantes)`;
    } else {
      this.chronoBadgeEl.classList.add('badge-ok');
      this.chronoStatusText.textContent = `Dans l'objectif (${CHRONO_TARGET_MIN - total} min de marge)`;
    }
  }

  /* ---------------- Signature électronique HTML5 Canvas ---------------- */

  _initSignatureCanvas() {
    this._resizeCanvasPreserve(false);

    const getPoint = (e) => {
      const rect = this.canvas.getBoundingClientRect();
      return {
        x: e.clientX - rect.left,
        y: e.clientY - rect.top,
      };
    };

    this.canvas.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      this.canvas.setPointerCapture(e.pointerId);
      const pt = getPoint(e);
      this.isDrawing = true;
      this.hasInk = true;
      this.sigHint.classList.add('hidden');
      this.ctx.beginPath();
      this.ctx.moveTo(pt.x, pt.y);
      this.ctx.lineTo(pt.x + 0.1, pt.y + 0.1);
      this.ctx.stroke();
    });

    this.canvas.addEventListener('pointermove', (e) => {
      if (!this.isDrawing) return;
      e.preventDefault();
      const pt = getPoint(e);
      this.ctx.lineTo(pt.x, pt.y);
      this.ctx.stroke();
    });

    const endStroke = () => {
      if (!this.isDrawing) return;
      this.isDrawing = false;
      this.ctx.closePath();
    };
    this.canvas.addEventListener('pointerup', endStroke);
    this.canvas.addEventListener('pointercancel', endStroke);

    this.clearSigBtn.addEventListener('click', () => this.clearSignature());
    this.submitSigBtn.addEventListener('click', () => this._submitSignature());

    window.addEventListener('resize', () => this._resizeCanvasPreserve(true));
  }

  _resizeCanvasPreserve(preserve) {
    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const targetW = Math.round(rect.width * dpr);
    const targetH = Math.round(rect.height * dpr);
    if (this.canvas.width === targetW && this.canvas.height === targetH) return;

    let snapshot = null;
    if (preserve && this.hasInk && this.canvas.width > 0 && this.canvas.height > 0) {
      snapshot = this.canvas.toDataURL('image/png');
    }

    this.canvas.width = targetW;
    this.canvas.height = targetH;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.ctx.fillStyle = '#ffffff';
    this.ctx.fillRect(0, 0, rect.width, rect.height);
    this.ctx.strokeStyle = '#0f172a';
    this.ctx.lineWidth = 2.6;
    this.ctx.lineCap = 'round';
    this.ctx.lineJoin = 'round';

    if (snapshot) {
      const img = new Image();
      img.onload = () => this.ctx.drawImage(img, 0, 0, rect.width, rect.height);
      img.src = snapshot;
    }
  }

  clearSignature() {
    const rect = this.canvas.getBoundingClientRect();
    this.ctx.fillStyle = '#ffffff';
    this.ctx.fillRect(0, 0, rect.width || this.canvas.width, rect.height || this.canvas.height);
    this.hasInk = false;
    this.sigHint.classList.remove('hidden');
  }

  _renderExistingSignature(session) {
    if (session?.signature_operateur_url) {
      this.existingSigWrap.classList.remove('hidden');
      this.existingSigImg.src = session.signature_operateur_url;
      this.existingSigDate.textContent = `Signé le ${formatDateTime(session.date_signature)}`;
    } else {
      this.existingSigWrap.classList.add('hidden');
    }
  }

  async _submitSignature() {
    const { session, activeUser, zones } = this.getState();
    if (!session) return;
    if (!this.hasInk) {
      this.showToast('Veuillez d’abord apposer votre signature dans le cadre blanc.', 'error');
      return;
    }

    this.submitSigBtn.disabled = true;
    try {
      const blob = await new Promise((resolve, reject) => {
        this.canvas.toBlob(
          (b) => (b ? resolve(b) : reject(new Error('Export PNG de la signature impossible.'))),
          'image/png'
        );
      });

      // Chemin exact conforme à la policy RLS : signatures/<session_id>_<timestamp>.png
      const storagePath = `signatures/${session.id}_${Date.now()}.png`;

      const { error: uploadErr } = await supabase.storage
        .from(STORAGE_BUCKET)
        .upload(storagePath, blob, {
          contentType: 'image/png',
          upsert: false,
        });
      if (uploadErr) throw uploadErr;

      const { data: pubData } = supabase.storage.from(STORAGE_BUCKET).getPublicUrl(storagePath);
      const signatureUrl = pubData.publicUrl;
      const signedAt = new Date().toISOString();

      const { error: updateErr } = await supabase
        .from('sessions_scan')
        .update({
          signature_operateur_url: signatureUrl,
          date_signature: signedAt,
          statut: 'a_valider',
        })
        .eq('id', session.id);
      if (updateErr) throw updateErr;

      const scannedCount = (zones || []).filter((z) => z.scanne_par_operateur).length;
      const { error: auditErr } = await supabase.from('logs_audit').insert({
        session_id: session.id,
        utilisateur_id: activeUser?.id || session.operateur_id,
        action: 'SIGNATURE_OPERATEUR',
        details: {
          signature_url: signatureUrl,
          storage_path: storagePath,
          zones_scannees: scannedCount,
          total_zones: (zones || []).length,
        },
      });
      if (auditErr) throw auditErr;

      this.clearSignature();
      this.showToast('Signature enregistrée ! Dossier soumis (statut : À valider).', 'success');
      await this.onDataChanged();
    } catch (err) {
      this.showToast(`Erreur lors de la signature : ${err.message}`, 'error');
    } finally {
      this.submitSigBtn.disabled = false;
    }
  }
}
