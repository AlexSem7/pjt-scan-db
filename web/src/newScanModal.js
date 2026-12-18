import { escapeHtml } from './constants.js';
import { supabase } from './supabaseClient.js';

export class NewScanModal {
  constructor({ getState, onSessionCreated, showToast }) {
    this.getState = getState;
    this.onSessionCreated = onSessionCreated;
    this.showToast = showToast;

    this.backdrop = document.getElementById('new-scan-modal');
    this.form = document.getElementById('new-scan-form');
    this.errorBox = document.getElementById('new-scan-error');
    this.closeBtn = document.getElementById('close-new-scan-modal');
    this.cancelBtn = document.getElementById('cancel-new-scan-btn');
    this.submitBtn = document.getElementById('submit-new-scan-btn');

    this.existingFields = document.getElementById('existing-vehicle-fields');
    this.newFields = document.getElementById('new-vehicle-fields');
    this.vehiculeSelect = document.getElementById('ns-vehicule-id');
    this.codeDossierInput = document.getElementById('ns-code-dossier');
    this.modeleInput = document.getElementById('ns-modele');
    this.immatInput = document.getElementById('ns-immatriculation');
    this.vinInput = document.getElementById('ns-vin');

    this.nomTestInput = document.getElementById('ns-nom-test');
    this.protocoleSelect = document.getElementById('ns-protocole-scan');
    this.materielInput = document.getElementById('ns-materiel');
    this.operateurSelect = document.getElementById('ns-operateur-id');
    this.inspecteurSelect = document.getElementById('ns-inspecteur-id');

    this._bindEvents();
  }

  _bindEvents() {
    document.getElementById('new-scan-btn')?.addEventListener('click', () => this.open());
    document.getElementById('op-new-scan-btn')?.addEventListener('click', () => this.open());
    this.closeBtn?.addEventListener('click', () => this.close());
    this.cancelBtn?.addEventListener('click', () => this.close());

    this.backdrop?.addEventListener('click', (e) => {
      if (e.target === this.backdrop) this.close();
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !this.backdrop.classList.contains('hidden')) {
        this.close();
      }
    });

    this.form?.querySelectorAll('input[name="vehicle_mode"]').forEach((radio) => {
      radio.addEventListener('change', () => this._syncVehicleMode());
    });

    this.form?.addEventListener('submit', async (e) => {
      e.preventDefault();
      await this._handleSubmit();
    });
  }

  _getVehicleMode() {
    return this.form.querySelector('input[name="vehicle_mode"]:checked')?.value || 'existing';
  }

  _syncVehicleMode() {
    const isNew = this._getVehicleMode() === 'new';
    this.existingFields.classList.toggle('hidden', isNew);
    this.newFields.classList.toggle('hidden', !isNew);
    this.vehiculeSelect.required = !isNew;
    this.codeDossierInput.required = isNew;
    this.modeleInput.required = isNew;
  }

  _showError(message) {
    if (!message) {
      this.errorBox.textContent = '';
      this.errorBox.classList.add('hidden');
      return;
    }
    this.errorBox.textContent = message;
    this.errorBox.classList.remove('hidden');
  }

  async open() {
    this._showError('');
    this.form.reset();

    // Charger la liste fraîche des véhicules depuis Supabase
    const { data: vehicules, error: vehErr } = await supabase
      .from('vehicules')
      .select('id, code_dossier, modele, immatriculation')
      .order('created_at', { ascending: false });

    if (vehErr) {
      this._showError(`Impossible de charger les véhicules : ${vehErr.message}`);
    }

    const list = vehicules || [];
    if (list.length) {
      this.vehiculeSelect.innerHTML = list
        .map(
          (v) =>
            `<option value="${escapeHtml(v.id)}">${escapeHtml(v.code_dossier)} — ${escapeHtml(v.modele)}${v.immatriculation ? ` (${escapeHtml(v.immatriculation)})` : ''}</option>`
        )
        .join('');
      const existingRadio = this.form.querySelector('input[name="vehicle_mode"][value="existing"]');
      if (existingRadio) existingRadio.checked = true;
    } else {
      this.vehiculeSelect.innerHTML = '<option value="">Aucun véhicule enregistré</option>';
      const newRadio = this.form.querySelector('input[name="vehicle_mode"][value="new"]');
      if (newRadio) newRadio.checked = true;
    }

    const { users = [], activeUser } = this.getState();
    const operateurs = users.filter((u) => u.role === 'operateur');
    const inspecteurs = users.filter((u) => u.role === 'inspecteur');

    this.operateurSelect.innerHTML = operateurs.length
      ? operateurs
          .map(
            (u) =>
              `<option value="${escapeHtml(u.id)}">${escapeHtml(u.nom)}${u.organisme ? ` (${escapeHtml(u.organisme)})` : ''}</option>`
          )
          .join('')
      : '<option value="">Aucun opérateur en base</option>';

    if (activeUser && activeUser.role === 'operateur') {
      this.operateurSelect.value = activeUser.id;
    }

    this.inspecteurSelect.innerHTML =
      '<option value="">— Non affecté (optionnel) —</option>' +
      inspecteurs
        .map(
          (u) =>
            `<option value="${escapeHtml(u.id)}">${escapeHtml(u.nom)}${u.organisme ? ` (${escapeHtml(u.organisme)})` : ''}</option>`
        )
        .join('');

    if (inspecteurs.length) {
      this.inspecteurSelect.value = inspecteurs[0].id;
    }

    this._syncVehicleMode();
    this.backdrop.classList.remove('hidden');
    this.nomTestInput.focus();
  }

  close() {
    this.backdrop.classList.add('hidden');
    this._showError('');
  }

  async _handleSubmit() {
    this._showError('');

    const mode = this._getVehicleMode();
    const nomTest = this.nomTestInput.value.trim();
    const protocoleScan = this.protocoleSelect.value;
    const materiel = this.materielInput.value.trim();
    const operateurId = this.operateurSelect.value;
    const inspecteurId = this.inspecteurSelect.value || null;

    if (!nomTest || !materiel || !operateurId) {
      this._showError('Veuillez renseigner le nom du test, le matériel utilisé et un opérateur.');
      return;
    }

    this.submitBtn.disabled = true;
    const originalLabel = this.submitBtn.textContent;
    this.submitBtn.textContent = '⏳ Création en cours…';

    try {
      let vehiculeId = this.vehiculeSelect.value;

      if (mode === 'new') {
        const codeDossier = this.codeDossierInput.value.trim();
        const modele = this.modeleInput.value.trim();
        const immatriculation = this.immatInput.value.trim() || null;
        const vin = this.vinInput.value.trim() || null;

        if (!codeDossier || !modele) {
          throw new Error('Code dossier et modèle sont obligatoires pour créer un nouveau véhicule.');
        }

        const { data: createdVeh, error: createVehErr } = await supabase
          .from('vehicules')
          .insert({
            code_dossier: codeDossier,
            modele,
            immatriculation,
            vin,
            genre_immat: 'VASP',
            carrosserie: 'HANDICAP',
            categorie: 'M1',
          })
          .select('id, code_dossier')
          .single();

        if (createVehErr) {
          if (createVehErr.code === '42501') {
            throw new Error(
              'Insertion refusée par RLS sur la table `vehicules` : activez d’abord la policy INSERT (proto_vehicules_insert) dans Supabase.'
            );
          }
          if (createVehErr.code === '23505') {
            throw new Error('Ce code_dossier ou ce VIN existe déjà dans la table `vehicules`.');
          }
          throw createVehErr;
        }
        vehiculeId = createdVeh.id;
      }

      if (!vehiculeId) {
        throw new Error('Veuillez sélectionner un véhicule existant ou en créer un nouveau.');
      }

      const { data: createdSession, error: sessErr } = await supabase
        .from('sessions_scan')
        .insert({
          vehicule_id: vehiculeId,
          operateur_id: operateurId,
          inspecteur_id: inspecteurId,
          nom_test: nomTest,
          protocole_scan: protocoleScan,
          materiel_utilise: materiel,
          statut: 'en_cours',
        })
        .select('id, nom_test')
        .single();

      if (sessErr) throw sessErr;

      this.close();
      this.showToast(
        `Session « ${createdSession.nom_test} » créée ! Les 12 zones ont été générées automatiquement.`,
        'success'
      );
      await this.onSessionCreated(createdSession.id);
    } catch (err) {
      this._showError(err.message || 'Erreur lors de la création de la session.');
    } finally {
      this.submitBtn.disabled = false;
      this.submitBtn.textContent = originalLabel;
    }
  }
}
