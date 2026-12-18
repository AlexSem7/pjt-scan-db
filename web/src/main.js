import { STATUS_META, escapeHtml } from './constants.js';
import { InspectorView } from './inspectorView.js';
import { NewScanModal } from './newScanModal.js';
import { OperatorView } from './operatorView.js';
import { supabase } from './supabaseClient.js';

const state = {
  users: [],
  usersById: {},
  activeUser: null,
  sessions: [],
  session: null,
  zones: [],
  fichiers: [],
  annotations: [],
  mesures: [],
  logs: [],
  activeTab: 'operator',
};

const sessionSelect = document.getElementById('session-select');
const userSelect = document.getElementById('user-select');
const statusBadge = document.getElementById('session-status-badge');
const refreshBtn = document.getElementById('refresh-btn');
const globalAlert = document.getElementById('global-alert');
const toastContainer = document.getElementById('toast-container');

function showToast(message, type = 'success') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  toastContainer.appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

function showAlert(message) {
  if (!message) {
    globalAlert.classList.add('hidden');
    globalAlert.textContent = '';
    return;
  }
  globalAlert.textContent = message;
  globalAlert.classList.remove('hidden');
}

const operatorView = new OperatorView({
  getState: () => state,
  onDataChanged: async (opts) => loadSessionDetails(state.session?.id, opts),
  showToast,
});

const inspectorView = new InspectorView({
  getState: () => state,
  onDataChanged: async (opts) => loadSessionDetails(state.session?.id, opts),
  showToast,
});

new NewScanModal({
  getState: () => state,
  onSessionCreated: async (newSessionId) => {
    localStorage.setItem('pjt_scan_session_id', newSessionId);
    setActiveTab('operator');
    await bootstrap(newSessionId);
  },
  showToast,
});

function setActiveTab(tab) {
  state.activeTab = tab;
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    const active = btn.dataset.tab === tab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  document.getElementById('panel-operator').classList.toggle('active', tab === 'operator');
  document.getElementById('panel-inspector').classList.toggle('active', tab === 'inspector');

  if (tab === 'inspector') {
    inspectorView.onTabActivated();
  } else {
    operatorView.render();
  }
}

document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => setActiveTab(btn.dataset.tab));
});

sessionSelect.addEventListener('change', async () => {
  const id = sessionSelect.value;
  if (id) {
    localStorage.setItem('pjt_scan_session_id', id);
    await loadSessionDetails(id);
  }
});

userSelect.addEventListener('change', () => {
  const id = userSelect.value;
  state.activeUser = state.usersById[id] || null;
  if (id) localStorage.setItem('pjt_scan_user_id', id);
  showToast(`Profil actif : ${state.activeUser?.nom || '—'} (${state.activeUser?.role || '—'})`, 'success');
});

refreshBtn.addEventListener('click', async () => {
  await bootstrap();
  showToast('Données synchronisées avec Supabase.', 'success');
});

function updateStatusBadge(statut) {
  const meta = STATUS_META[statut] || { label: statut || '—', className: 'badge-neutral' };
  statusBadge.className = `badge ${meta.className}`;
  statusBadge.textContent = meta.label;
}

async function loadSessionDetails(sessionId, { silent = false } = {}) {
  if (!sessionId) return;
  try {
    const [sessRes, zonesRes, filesRes, annRes, mesRes, logsRes] = await Promise.all([
      supabase
        .from('sessions_scan')
        .select('*, vehicules(id, code_dossier, vin, modele, immatriculation, genre_immat, carrosserie, categorie)')
        .eq('id', sessionId)
        .single(),
      supabase.from('validation_zones').select('*').eq('session_id', sessionId),
      supabase
        .from('fichiers_3d')
        .select('*')
        .eq('session_id', sessionId)
        .order('date_upload', { ascending: false }),
      supabase
        .from('annotations_3d')
        .select('*')
        .eq('session_id', sessionId)
        .order('created_at', { ascending: true }),
      supabase
        .from('mesures_conformite')
        .select('*')
        .eq('session_id', sessionId)
        .order('created_at', { ascending: false }),
      supabase
        .from('logs_audit')
        .select('*')
        .eq('session_id', sessionId)
        .order('created_at', { ascending: false })
        .limit(30),
    ]);

    for (const r of [sessRes, zonesRes, filesRes, annRes, mesRes, logsRes]) {
      if (r.error) throw r.error;
    }

    state.session = sessRes.data;
    state.zones = zonesRes.data || [];
    state.fichiers = filesRes.data || [];
    state.annotations = annRes.data || [];
    state.mesures = mesRes.data || [];
    state.logs = logsRes.data || [];

    updateStatusBadge(state.session?.statut);
    operatorView.render();
    await inspectorView.render();

    if (!silent) showAlert('');
  } catch (err) {
    showAlert(`Erreur chargement session Supabase : ${err.message}`);
  }
}

async function bootstrap(preferredSessionId = null) {
  showAlert('');
  try {
    const [usersRes, sessionsRes] = await Promise.all([
      supabase.from('utilisateurs').select('*').order('role', { ascending: true }),
      supabase
        .from('sessions_scan')
        .select('id, nom_test, statut, created_at, vehicules(code_dossier, modele)')
        .order('created_at', { ascending: false }),
    ]);

    if (usersRes.error) throw usersRes.error;
    if (sessionsRes.error) throw sessionsRes.error;

    state.users = usersRes.data || [];
    state.usersById = Object.fromEntries(state.users.map((u) => [u.id, u]));

    const savedUserId = localStorage.getItem('pjt_scan_user_id');
    const defaultUser =
      (savedUserId && state.usersById[savedUserId]) ||
      state.users.find((u) => u.role === 'operateur') ||
      state.users[0] ||
      null;
    state.activeUser = defaultUser;

    userSelect.innerHTML = state.users
      .map(
        (u) =>
          `<option value="${escapeHtml(u.id)}">${escapeHtml(u.nom)} (${escapeHtml(u.role)}${u.organisme ? ` · ${escapeHtml(u.organisme)}` : ''})</option>`
      )
      .join('');
    if (defaultUser) userSelect.value = defaultUser.id;

    state.sessions = sessionsRes.data || [];
    if (!state.sessions.length) {
      sessionSelect.innerHTML = '<option value="">Aucune session en base</option>';
      showAlert('Aucune session trouvée dans sessions_scan.');
      return;
    }

    sessionSelect.innerHTML = state.sessions
      .map((s) => {
        const code = s.vehicules?.code_dossier || 'VEH';
        const modele = s.vehicules?.modele ? ` (${s.vehicules.modele})` : '';
        return `<option value="${escapeHtml(s.id)}">${escapeHtml(code)} — ${escapeHtml(s.nom_test)}${escapeHtml(modele)}</option>`;
      })
      .join('');

    const params = new URLSearchParams(window.location.search);
    const urlSessionId = params.get('session');
    const urlTab = params.get('tab');

    const savedSessionId = localStorage.getItem('pjt_scan_session_id');
    const selectedId =
      (preferredSessionId && state.sessions.some((s) => s.id === preferredSessionId) && preferredSessionId) ||
      (urlSessionId && state.sessions.some((s) => s.id === urlSessionId) && urlSessionId) ||
      (savedSessionId && state.sessions.some((s) => s.id === savedSessionId) && savedSessionId) ||
      state.sessions[0].id;
    sessionSelect.value = selectedId;

    if (!preferredSessionId && (urlTab === 'inspector' || urlTab === 'operator')) {
      setActiveTab(urlTab);
    }

    await loadSessionDetails(selectedId);
    if (state.activeTab === 'inspector') {
      inspectorView.onTabActivated();
    }
  } catch (err) {
    showAlert(`Impossible de se connecter à Supabase : ${err.message}`);
  }
}

bootstrap();
