import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';

const PIN_COLORS = {
  valide: 0x10b981,
  rejete: 0xef4444,
  a_valider: 0xf59e0b,
};

/**
 * Visionneuse 3D PJT SCAN (Potree 1.7 / STLLoader / Three.js) :
 * - Charge Potree si `url_stockage_web` / `url_r2` pointe vers un export Potree valide.
 * - Charge un `.stl` distant si l'URL pointe vers un `.stl`, OU un `.stl` local via
 *   `loadLocalStlFile(file)` (100 % navigateur, sans aucun upload).
 * - Bascule automatiquement sur une scène 3D interactive Three.js (gabarit cliquable)
 *   si le fichier est un `.stl` non hébergé en web (ex: 106,56 Mo) ou si aucun Potree n'existe.
 * - Gère le picking (x, y, z) par raycasting et l'affichage des marqueurs `annotations_3d`.
 */
export class ScanViewer3D {
  constructor(container, overlayLabelsEl, hudEl, { onPick, onMarkerClick } = {}) {
    this.container = container;
    this.overlayLabelsEl = overlayLabelsEl;
    this.hudEl = hudEl;
    this.onPick = onPick || (() => {});
    this.onMarkerClick = onMarkerClick || (() => {});

    this.annotateMode = false;
    this.displayMode = 'both'; // 'both' | 'points' | 'mesh'
    this.pickableMeshes = [];
    this.pointCloudObj = null;
    this.meshGroupObj = null;
    this.modelGroup = new THREE.Group();
    this.markersGroup = new THREE.Group();
    this.previewPin = null;
    this.annotations = [];
    this.markerEntries = [];
    this.defaultCameraPos = new THREE.Vector3(4.8, 3.1, 4.9);
    this.defaultTarget = new THREE.Vector3(-0.3, 0.9, 0);

    this._pointerDownPos = null;
    this._raycaster = new THREE.Raycaster();
    this._raycaster.params.Points.threshold = 0.08;
    this._mouse = new THREE.Vector2();
    this._stlLoader = new STLLoader();

    this._initScene();
    this._bindEvents();
    this._animate();
  }

  _initScene() {
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x060b16);

    const width = Math.max(this.container.clientWidth, 320);
    const height = Math.max(this.container.clientHeight, 320);

    this.camera = new THREE.PerspectiveCamera(45, width / height, 0.02, 500);
    this.camera.position.copy(this.defaultCameraPos);

    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(width, height);
    this.container.prepend(this.renderer.domElement);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.target.copy(this.defaultTarget);
    this.controls.maxDistance = 120;
    this.controls.minDistance = 0.3;

    // Éclairage atelier métrologie
    const ambient = new THREE.AmbientLight(0xdbeafe, 0.9);
    const keyLight = new THREE.DirectionalLight(0xffffff, 1.15);
    keyLight.position.set(6, 9, 6);
    const fillLight = new THREE.DirectionalLight(0x38bdf8, 0.55);
    fillLight.position.set(-7, 4, -5);
    const backLight = new THREE.DirectionalLight(0xe2e8f0, 0.35);
    backLight.position.set(0, -4, -6);
    this.scene.add(ambient, keyLight, fillLight, backLight);

    // Sol métrologie (grille 12 m x 12 m) + repère XYZ
    const grid = new THREE.GridHelper(12, 24, 0x1e3a5f, 0x132036);
    this.scene.add(grid);
    const axes = new THREE.AxesHelper(1.1);
    axes.position.set(-3.8, 0.01, -1.8);
    this.scene.add(axes);

    this.scene.add(this.modelGroup);
    this.scene.add(this.markersGroup);

    // Marqueur temporaire lors de la création d'une annotation
    const previewGeo = new THREE.SphereGeometry(0.065, 16, 16);
    const previewMat = new THREE.MeshBasicMaterial({ color: 0x38bdf8 });
    this.previewPin = new THREE.Mesh(previewGeo, previewMat);
    this.previewPin.visible = false;
    this.scene.add(this.previewPin);
  }

  _bindEvents() {
    const dom = this.renderer.domElement;

    dom.addEventListener('pointerdown', (e) => {
      this._pointerDownPos = { x: e.clientX, y: e.clientY };
    });

    dom.addEventListener('pointermove', (e) => {
      const hit = this._raycastEvent(e);
      if (hit) {
        const { x, y, z } = hit.point;
        this.hudEl.textContent = `X: ${x.toFixed(3)} m  |  Y: ${y.toFixed(3)} m  |  Z: ${z.toFixed(3)} m`;
      } else {
        this.hudEl.textContent = this.annotateMode
          ? 'Cliquez sur le modèle 3D pour placer un marqueur (x, y, z)'
          : 'Glisser : tourner · Molette : zoom · Clic droit : déplacer';
      }
    });

    dom.addEventListener('pointerup', (e) => {
      if (!this.annotateMode || !this._pointerDownPos) return;
      const dx = e.clientX - this._pointerDownPos.x;
      const dy = e.clientY - this._pointerDownPos.y;
      this._pointerDownPos = null;
      if (Math.hypot(dx, dy) > 6) return; // Rotation caméra, pas un clic

      const hit = this._raycastEvent(e);
      if (!hit) return;

      const coords = {
        x: Number(hit.point.x.toFixed(3)),
        y: Number(hit.point.y.toFixed(3)),
        z: Number(hit.point.z.toFixed(3)),
      };
      this.previewPin.position.set(coords.x, coords.y, coords.z);
      this.previewPin.visible = true;
      this.onPick(coords);
    });

    this._resizeObserver = new ResizeObserver(() => this.resize());
    this._resizeObserver.observe(this.container);
  }

  _raycastEvent(event) {
    const rect = this.renderer.domElement.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    this._mouse.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    this._mouse.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
    this._raycaster.setFromCamera(this._mouse, this.camera);

    const targets = [];
    if (this.meshGroupObj && this.meshGroupObj.visible) {
      targets.push(...this.pickableMeshes);
    }
    if (this.pointCloudObj && this.pointCloudObj.visible) {
      targets.push(this.pointCloudObj);
    }
    if (!targets.length) return null;

    const hits = this._raycaster.intersectObjects(targets, false);
    return hits.length > 0 ? hits[0] : null;
  }

  resize() {
    const width = this.container.clientWidth;
    const height = this.container.clientHeight;
    if (width <= 0 || height <= 0) return;
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height);
  }

  setAnnotateMode(enabled) {
    this.annotateMode = Boolean(enabled);
    this.container.classList.toggle('annotating', this.annotateMode);
    if (!this.annotateMode) {
      this.clearPreviewPin();
    }
  }

  clearPreviewPin() {
    if (this.previewPin) this.previewPin.visible = false;
  }

  cycleDisplayMode() {
    const modes = ['both', 'points', 'mesh'];
    const nextIdx = (modes.indexOf(this.displayMode) + 1) % modes.length;
    this.displayMode = modes[nextIdx];
    this._applyDisplayMode();
    return this.displayMode;
  }

  _applyDisplayMode() {
    if (this.pointCloudObj) {
      this.pointCloudObj.visible = this.displayMode === 'both' || this.displayMode === 'points';
    }
    if (this.meshGroupObj) {
      this.meshGroupObj.visible = this.displayMode === 'both' || this.displayMode === 'mesh';
    }
  }

  resetCamera() {
    this.camera.position.copy(this.defaultCameraPos);
    this.controls.target.copy(this.defaultTarget);
    this.controls.update();
  }

  focusPoint(x, y, z) {
    this.controls.target.set(x, y, z);
    this.camera.position.set(x + 2.2, y + 1.4, z + 2.2);
    this.controls.update();
  }

  _fitCameraToObject(object3d) {
    const box = new THREE.Box3().setFromObject(object3d);
    if (box.isEmpty()) return;

    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    const maxDim = Math.max(size.x, size.y, size.z, 0.5);
    const dist = maxDim * 1.65;

    this.defaultTarget.copy(center);
    this.defaultCameraPos.set(center.x + dist * 0.78, center.y + dist * 0.52, center.z + dist * 0.82);
    this.controls.maxDistance = Math.max(30, maxDim * 8);
    this.resetCamera();
  }

  /**
   * Charge le modèle 3D le plus adapté depuis les entrées `fichiers_3d` de la session :
   * 1. Export Potree (`url_stockage_web` / `url_r2` -> cloud.js / metadata.json)
   * 2. Maillage STL distant si hébergé sur une URL web accessible
   * 3. Fallback automatique interactif Three.js (gabarit cliquable)
   */
  async loadFromSessionFiles(fichiers = [], rawFileName = null) {
    this._clearModel();

    const potreeFile = fichiers.find(
      (f) => f.type_fichier === 'potree_web' && (f.url_stockage_web || f.url_r2)
    );
    const potreeUrl = potreeFile ? potreeFile.url_stockage_web || potreeFile.url_r2 : null;

    if (potreeUrl) {
      const potreeResult = await this._tryLoadPotreeUrl(potreeUrl);
      if (potreeResult) return potreeResult;
    }

    const stlFile = fichiers.find(
      (f) =>
        (String(f.format || '').toUpperCase() === 'STL' ||
          String(f.url_stockage_web || f.url_r2 || '').toLowerCase().endsWith('.stl'))
    );
    const stlUrl = stlFile ? stlFile.url_stockage_web || stlFile.url_r2 : null;

    if (stlUrl && /^https?:\/\//i.test(stlUrl)) {
      try {
        const res = await fetch(stlUrl, { cache: 'no-store' });
        if (res.ok) {
          const buffer = await res.arrayBuffer();
          const label = rawFileName || stlUrl.split('/').pop() || 'scan.stl';
          return this._mountStlBuffer(buffer, label, 'distant');
        }
      } catch {
        // Fallback propre sur la scène 3D interactive
      }
    }

    this._buildRenaultTraficFallback();
    this.defaultTarget.set(-0.3, 0.9, 0);
    this.defaultCameraPos.set(4.8, 3.1, 4.9);
    this.resetCamera();

    if (stlFile) {
      const fileLabel = rawFileName || `fichier ${stlFile.format}`;
      const sizeStr = stlFile.taille_mo != null ? `${stlFile.taille_mo} Mo` : 'taille inconnue';
      return {
        mode: 'fallback_stl',
        message:
          `Maillage STL détecté (${fileLabel} · ${sizeStr}, non hébergé en web) — ` +
          'Scène 3D interactive de secours active. Utilisez « 📂 Charger un .stl local » pour inspecter votre maillage STL directement.',
      };
    }

    if (potreeUrl) {
      return {
        mode: 'fallback_mock',
        message:
          'cloud.js de test détecté (nuage factice) — Fallback actif : Renault Trafic PMR + rampe 3D interactive (Three.js)',
      };
    }

    return {
      mode: 'fallback_empty',
      message:
        'Aucun dossier Potree ou STL web lié — Scène 3D interactive de secours active (Three.js)',
    };
  }

  /**
   * Charge directement un fichier `.stl` sélectionné localement par l'inspecteur (0 upload).
   */
  async loadLocalStlFile(file) {
    if (!file) throw new Error('Aucun fichier sélectionné.');
    const buffer = await file.arrayBuffer();
    this._clearModel();
    return this._mountStlBuffer(buffer, file.name, 'local');
  }

  _mountStlBuffer(arrayBuffer, filename, originLabel) {
    const geometry = this._stlLoader.parse(arrayBuffer);
    geometry.computeVertexNormals();
    geometry.computeBoundingBox();

    const bbox = geometry.boundingBox;
    const rawSize = bbox.getSize(new THREE.Vector3());
    const maxDim = Math.max(rawSize.x, rawSize.y, rawSize.z, 1e-6);

    // Si le STL est en millimètres (dimensions > 25), on convertit en mètres (x 0.001)
    let scaleFactor = 1;
    let unitNote = 'm';
    if (maxDim > 25) {
      scaleFactor = 0.001;
      unitNote = 'mm → m';
      geometry.scale(scaleFactor, scaleFactor, scaleFactor);
      geometry.computeBoundingBox();
    }

    const centeredBox = geometry.boundingBox;
    const center = centeredBox.getCenter(new THREE.Vector3());
    geometry.translate(-center.x, -centeredBox.min.y, -center.z);
    geometry.computeBoundingBox();

    const meshGroup = new THREE.Group();
    const stlMat = new THREE.MeshStandardMaterial({
      color: 0x38bdf8,
      metalness: 0.22,
      roughness: 0.48,
      side: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(geometry, stlMat);
    meshGroup.add(mesh);
    this.pickableMeshes.push(mesh);

    // Sous-échantillonnage léger en nuage de points pour le mode "Nuage" (max 45 000 pts)
    const posAttr = geometry.getAttribute('position');
    if (posAttr && posAttr.count > 0) {
      const step = Math.max(1, Math.floor(posAttr.count / 45000));
      const sampled = [];
      for (let i = 0; i < posAttr.count; i += step) {
        sampled.push(posAttr.getX(i), posAttr.getY(i), posAttr.getZ(i));
      }
      const ptGeo = new THREE.BufferGeometry();
      ptGeo.setAttribute('position', new THREE.Float32BufferAttribute(sampled, 3));
      const ptMat = new THREE.PointsMaterial({
        color: 0x7dd3fc,
        size: 0.018,
        transparent: true,
        opacity: 0.85,
      });
      this.pointCloudObj = new THREE.Points(ptGeo, ptMat);
      this.modelGroup.add(this.pointCloudObj);
    }

    this.meshGroupObj = meshGroup;
    this.modelGroup.add(this.meshGroupObj);
    this._applyDisplayMode();
    this._fitCameraToObject(mesh);

    const triCount = Math.floor((posAttr?.count || 0) / 3);
    const finalSize = geometry.boundingBox.getSize(new THREE.Vector3());
    return {
      mode: originLabel === 'local' ? 'stl_local' : 'stl_remote',
      triangles: triCount,
      message:
        `Maillage STL ${originLabel} chargé : ${filename} ` +
        `(${triCount.toLocaleString('fr-FR')} triangles · ${finalSize.x.toFixed(2)}×${finalSize.y.toFixed(2)}×${finalSize.z.toFixed(2)} m [${unitNote}])`,
    };
  }

  async _tryLoadPotreeUrl(urlStockageWeb) {
    try {
      const res = await fetch(urlStockageWeb, { cache: 'no-store' });
      if (!res.ok) return null;
      const meta = await res.json();
      const pointsCount = Number(meta.points || 0);
      const isRealPotree =
        pointsCount > 1000 &&
        meta.boundingBox &&
        Array.isArray(meta.pointAttributes) &&
        meta.octreeDir;

      if (!isRealPotree) return null;

      const loaded = await this._tryLoadPotreeRootBin(urlStockageWeb, meta);
      if (!loaded) return null;
      return {
        mode: 'potree',
        message: `Nuage Potree chargé (${loaded.toLocaleString('fr-FR')} points) depuis Supabase Storage`,
      };
    } catch {
      return null;
    }
  }

  async _tryLoadPotreeRootBin(cloudJsUrl, meta) {
    try {
      const baseUrl = cloudJsUrl.substring(0, cloudJsUrl.lastIndexOf('/') + 1);
      const binUrl = `${baseUrl}${meta.octreeDir}/r/r.bin`;
      const binRes = await fetch(binUrl, { cache: 'no-store' });
      if (!binRes.ok) return 0;

      const buffer = await binRes.arrayBuffer();
      const hasColor = meta.pointAttributes.includes('COLOR_PACKED');
      const stride = hasColor ? 16 : 12;
      const count = Math.floor(buffer.byteLength / stride);
      if (count < 100) return 0;

      const view = new DataView(buffer);
      const scale = Number(meta.scale || 0.001);
      const bb = meta.boundingBox;
      const cx = (bb.lx + bb.ux) / 2;
      const cy = bb.ly;

      const positions = new Float32Array(count * 3);
      const colors = new Float32Array(count * 3);
      let nonZero = 0;

      for (let i = 0; i < count; i++) {
        const off = i * stride;
        const ix = view.getInt32(off, true);
        const iy = view.getInt32(off + 4, true);
        const iz = view.getInt32(off + 8, true);
        if (ix !== 0 || iy !== 0 || iz !== 0) nonZero++;

        // Potree Z-up -> Three.js Y-up
        positions[i * 3] = bb.lx + ix * scale - cx;
        positions[i * 3 + 1] = bb.lz + iz * scale - bb.lz;
        positions[i * 3 + 2] = -(bb.ly + iy * scale - cy);

        if (hasColor) {
          colors[i * 3] = view.getUint8(off + 12) / 255;
          colors[i * 3 + 1] = view.getUint8(off + 13) / 255;
          colors[i * 3 + 2] = view.getUint8(off + 14) / 255;
        } else {
          colors[i * 3] = 0.22;
          colors[i * 3 + 1] = 0.74;
          colors[i * 3 + 2] = 0.97;
        }
      }

      if (nonZero < 50) return 0;

      const geom = new THREE.BufferGeometry();
      geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
      geom.setAttribute('color', new THREE.BufferAttribute(colors, 3));
      const mat = new THREE.PointsMaterial({ size: 0.035, vertexColors: true });
      this.pointCloudObj = new THREE.Points(geom, mat);
      this.modelGroup.add(this.pointCloudObj);
      this._applyDisplayMode();
      this._fitCameraToObject(this.pointCloudObj);
      return count;
    } catch {
      return 0;
    }
  }

  _clearModel() {
    while (this.modelGroup.children.length > 0) {
      const child = this.modelGroup.children[0];
      child.traverse?.((obj) => {
        obj.geometry?.dispose?.();
        if (Array.isArray(obj.material)) obj.material.forEach((m) => m.dispose?.());
        else obj.material?.dispose?.();
      });
      this.modelGroup.remove(child);
    }
    this.pickableMeshes = [];
    this.pointCloudObj = null;
    this.meshGroupObj = null;
  }

  /**
   * Construit un gabarit 3D réaliste de Renault Trafic L1H1 TPMR (~5.0 m x 1.95 m x 1.97 m)
   * avec plancher abaissé, ancrages PMR, hayon ouvert et rampe arrière déployée (pente ~11.3°),
   * combinant maillage semi-transparent cliquable + nuage de points synthétique ~8 500 pts.
   */
  _buildRenaultTraficFallback() {
    const meshGroup = new THREE.Group();
    const registerMesh = (mesh) => {
      meshGroup.add(mesh);
      this.pickableMeshes.push(mesh);
      return mesh;
    };

    const bodyMat = new THREE.MeshStandardMaterial({
      color: 0x1e3a5f,
      metalness: 0.25,
      roughness: 0.55,
      transparent: true,
      opacity: 0.42,
      side: THREE.DoubleSide,
    });
    const cabinMat = new THREE.MeshStandardMaterial({
      color: 0x0ea5e9,
      metalness: 0.2,
      roughness: 0.35,
      transparent: true,
      opacity: 0.34,
    });
    const floorMat = new THREE.MeshStandardMaterial({
      color: 0x334155,
      roughness: 0.8,
      transparent: true,
      opacity: 0.85,
    });
    const rampMat = new THREE.MeshStandardMaterial({
      color: 0x10b981,
      metalness: 0.3,
      roughness: 0.5,
      transparent: true,
      opacity: 0.72,
    });
    const criticalMat = new THREE.MeshStandardMaterial({
      color: 0xf97316,
      metalness: 0.2,
      roughness: 0.45,
      transparent: true,
      opacity: 0.85,
    });
    const wheelMat = new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.9 });

    const floor = new THREE.Mesh(new THREE.BoxGeometry(4.3, 0.08, 1.84), floorMat);
    floor.position.set(0.05, 0.30, 0);
    registerMesh(floor);

    const hood = new THREE.Mesh(new THREE.BoxGeometry(0.88, 0.82, 1.88), bodyMat);
    hood.position.set(2.02, 0.78, 0);
    registerMesh(hood);

    const cabin = new THREE.Mesh(new THREE.BoxGeometry(1.15, 1.48, 1.90), cabinMat);
    cabin.position.set(1.05, 1.16, 0);
    registerMesh(cabin);

    const leftWall = new THREE.Mesh(new THREE.BoxGeometry(2.65, 1.54, 0.07), bodyMat);
    leftWall.position.set(-0.82, 1.15, -0.92);
    registerMesh(leftWall);

    const rightWall = new THREE.Mesh(new THREE.BoxGeometry(2.65, 1.54, 0.07), bodyMat);
    rightWall.position.set(-0.82, 1.15, 0.92);
    registerMesh(rightWall);

    const roof = new THREE.Mesh(new THREE.BoxGeometry(3.85, 0.07, 1.90), bodyMat);
    roof.position.set(-0.22, 1.92, 0);
    registerMesh(roof);

    const tailgate = new THREE.Mesh(new THREE.BoxGeometry(1.15, 0.06, 1.72), cabinMat);
    tailgate.position.set(-2.66, 2.02, 0);
    tailgate.rotation.z = -0.14;
    registerMesh(tailgate);

    const ramp = new THREE.Mesh(new THREE.BoxGeometry(1.38, 0.04, 0.84), rampMat);
    ramp.position.set(-2.76, 0.16, 0);
    ramp.rotation.z = 0.20;
    registerMesh(ramp);

    for (const zOff of [-0.32, 0.32]) {
      const rail = new THREE.Mesh(new THREE.BoxGeometry(1.65, 0.04, 0.07), criticalMat);
      rail.position.set(-0.75, 0.36, zOff);
      registerMesh(rail);
    }

    const pmrBox = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(1.20, 1.35, 0.75)),
      new THREE.LineBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.7 })
    );
    pmrBox.position.set(-0.85, 1.03, 0);
    meshGroup.add(pmrBox);

    for (const zSide of [-0.94, 0.94]) {
      const sill = new THREE.Mesh(new THREE.BoxGeometry(1.25, 0.06, 0.10), criticalMat);
      sill.position.set(0.05, 0.33, zSide);
      registerMesh(sill);
    }

    const wheelGeo = new THREE.CylinderGeometry(0.34, 0.34, 0.22, 24);
    wheelGeo.rotateX(Math.PI / 2);
    for (const [wx, wz] of [
      [1.55, -0.94],
      [1.55, 0.94],
      [-1.55, -0.94],
      [-1.55, 0.94],
    ]) {
      const wheel = new THREE.Mesh(wheelGeo, wheelMat);
      wheel.position.set(wx, 0.34, wz);
      registerMesh(wheel);
    }

    const hullEdges = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(3.85, 1.56, 1.90)),
      new THREE.LineBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.4 })
    );
    hullEdges.position.set(-0.22, 1.15, 0);
    meshGroup.add(hullEdges);

    const pts = [];
    const cols = [];
    let seed = 421337;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return seed / 4294967296;
    };
    const pushPoint = (x, y, z, r, g, b) => {
      pts.push(x + (rand() - 0.5) * 0.014, y + (rand() - 0.5) * 0.014, z + (rand() - 0.5) * 0.014);
      cols.push(r, g, b);
    };

    for (let i = 0; i < 2400; i++) {
      const x = -2.14 + rand() * 3.85;
      const y = 0.36 + rand() * 1.56;
      const side = rand() > 0.5 ? 0.95 : -0.95;
      pushPoint(x, y, side, 0.38, 0.72, 0.96);
    }
    for (let i = 0; i < 1200; i++) {
      const x = -2.14 + rand() * 3.85;
      const z = -0.95 + rand() * 1.9;
      pushPoint(x, 1.94, z, 0.52, 0.68, 0.86);
    }
    for (let i = 0; i < 900; i++) {
      const y = 0.36 + rand() * 0.86;
      const z = -0.94 + rand() * 1.88;
      pushPoint(2.46, y, z, 0.45, 0.75, 0.98);
    }
    for (let i = 0; i < 2200; i++) {
      const x = -2.1 + rand() * 3.6;
      const z = -0.88 + rand() * 1.76;
      const onRail = Math.abs(Math.abs(z) - 0.32) < 0.08 && x < 0.1 && x > -1.6;
      if (onRail) {
        pushPoint(x, 0.38, z, 0.98, 0.52, 0.16);
      } else {
        pushPoint(x, 0.34, z, 0.62, 0.78, 0.92);
      }
    }
    for (let i = 0; i < 1800; i++) {
      const t = rand();
      const x = -2.1 - t * 1.35;
      const y = 0.30 - t * 0.28;
      const z = -0.42 + rand() * 0.84;
      pushPoint(x, y, z, 0.12, 0.88, 0.62);
    }

    const cloudGeo = new THREE.BufferGeometry();
    cloudGeo.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
    cloudGeo.setAttribute('color', new THREE.Float32BufferAttribute(cols, 3));
    const cloudMat = new THREE.PointsMaterial({
      size: 0.032,
      vertexColors: true,
      transparent: true,
      opacity: 0.92,
    });
    this.pointCloudObj = new THREE.Points(cloudGeo, cloudMat);
    this.meshGroupObj = meshGroup;

    this.modelGroup.add(this.meshGroupObj);
    this.modelGroup.add(this.pointCloudObj);
    this._applyDisplayMode();
  }

  /**
   * Synchronise tous les marqueurs 3D depuis `annotations_3d`.
   */
  setAnnotations(annotations) {
    this.annotations = annotations || [];

    while (this.markersGroup.children.length > 0) {
      this.markersGroup.remove(this.markersGroup.children[0]);
    }
    this.overlayLabelsEl.innerHTML = '';
    this.markerEntries = [];

    const pinGeo = new THREE.SphereGeometry(0.06, 16, 16);
    const haloGeo = new THREE.RingGeometry(0.075, 0.105, 24);

    this.annotations.forEach((ann, index) => {
      if (ann.x === null || ann.y === null || ann.z === null) return;
      const x = Number(ann.x);
      const y = Number(ann.y);
      const z = Number(ann.z);
      if ([x, y, z].some((v) => Number.isNaN(v))) return;

      const color = PIN_COLORS[ann.statut] ?? PIN_COLORS.a_valider;
      const pin = new THREE.Mesh(pinGeo, new THREE.MeshBasicMaterial({ color }));
      pin.position.set(x, y, z);

      const halo = new THREE.Mesh(
        haloGeo,
        new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide, transparent: true, opacity: 0.75 })
      );
      halo.position.set(x, y, z);

      this.markersGroup.add(pin, halo);

      const labelEl = document.createElement('button');
      labelEl.type = 'button';
      labelEl.className = `pin-label ${ann.statut || 'a_valider'}`;
      labelEl.textContent = `#${index + 1} · ${ann.code_zone}`;
      labelEl.title = ann.commentaire || '';
      labelEl.addEventListener('click', (e) => {
        e.stopPropagation();
        this.focusPoint(x, y, z);
        this.onMarkerClick(ann);
      });
      this.overlayLabelsEl.appendChild(labelEl);

      this.markerEntries.push({
        pos: new THREE.Vector3(x, y, z),
        halo,
        labelEl,
      });
    });
  }

  _updateOverlayLabels() {
    const width = this.container.clientWidth;
    const height = this.container.clientHeight;
    if (!width || !height) return;

    for (const entry of this.markerEntries) {
      entry.halo.lookAt(this.camera.position);
      const projected = entry.pos.clone().project(this.camera);
      const visible = projected.z >= -1 && projected.z <= 1;
      if (!visible) {
        entry.labelEl.style.display = 'none';
        continue;
      }
      const sx = (projected.x * 0.5 + 0.5) * width;
      const sy = (-projected.y * 0.5 + 0.5) * height;
      entry.labelEl.style.display = 'block';
      entry.labelEl.style.left = `${sx}px`;
      entry.labelEl.style.top = `${sy}px`;
    }
  }

  _animate() {
    this._rafId = requestAnimationFrame(() => this._animate());
    this.controls.update();
    this._updateOverlayLabels();
    this.renderer.render(this.scene, this.camera);
  }
}
