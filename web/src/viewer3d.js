import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const PIN_COLORS = {
  valide: 0x10b981,
  rejete: 0xef4444,
  a_valider: 0xf59e0b,
};

/**
 * Visionneuse 3D PJT SCAN (Potree 1.7 / Three.js) :
 * - Tente de charger un nuage Potree depuis `fichiers_3d.url_stockage_web` (cloud.js).
 * - Bascule automatiquement sur un gabarit 3D Renault Trafic PMR + rampe arrière
 *   (maillage + nuage de points synthétique) si `cloud.js` est absent ou factice.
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

    this._pointerDownPos = null;
    this._raycaster = new THREE.Raycaster();
    this._raycaster.params.Points.threshold = 0.08;
    this._mouse = new THREE.Vector2();

    this._initScene();
    this._bindEvents();
    this._animate();
  }

  _initScene() {
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x060b16);

    const width = Math.max(this.container.clientWidth, 320);
    const height = Math.max(this.container.clientHeight, 320);

    this.camera = new THREE.PerspectiveCamera(45, width / height, 0.05, 120);
    this.camera.position.set(4.8, 3.1, 4.9);

    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(width, height);
    this.container.prepend(this.renderer.domElement);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.target.set(-0.3, 0.9, 0);
    this.controls.maxDistance = 24;
    this.controls.minDistance = 0.7;

    // Éclairage atelier métrologie
    const ambient = new THREE.AmbientLight(0xdbeafe, 0.85);
    const keyLight = new THREE.DirectionalLight(0xffffff, 1.15);
    keyLight.position.set(6, 9, 6);
    const fillLight = new THREE.DirectionalLight(0x38bdf8, 0.5);
    fillLight.position.set(-7, 4, -5);
    this.scene.add(ambient, keyLight, fillLight);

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
          ? 'Cliquez sur le véhicule 3D pour placer un marqueur'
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
    this.camera.position.set(4.8, 3.1, 4.9);
    this.controls.target.set(-0.3, 0.9, 0);
    this.controls.update();
  }

  focusPoint(x, y, z) {
    this.controls.target.set(x, y, z);
    this.camera.position.set(x + 2.2, y + 1.4, z + 2.2);
    this.controls.update();
  }

  /**
   * Charge le nuage Potree depuis `urlStockageWeb` si c'est un vrai export Potree 1.7,
   * sinon bascule automatiquement sur le Renault Trafic PMR interactif Three.js.
   */
  async loadFromPotreeUrl(urlStockageWeb) {
    this._clearModel();

    if (urlStockageWeb) {
      try {
        const res = await fetch(urlStockageWeb, { cache: 'no-store' });
        if (res.ok) {
          const meta = await res.json();
          const pointsCount = Number(meta.points || 0);
          const isRealPotree =
            pointsCount > 1000 &&
            meta.boundingBox &&
            Array.isArray(meta.pointAttributes) &&
            meta.octreeDir;

          if (isRealPotree) {
            const loaded = await this._tryLoadPotreeRootBin(urlStockageWeb, meta);
            if (loaded) {
              return {
                mode: 'potree',
                message: `Nuage Potree chargé (${loaded.toLocaleString('fr-FR')} points) depuis Supabase Storage`,
              };
            }
          }

          this._buildRenaultTraficFallback();
          return {
            mode: 'fallback_mock',
            message:
              'cloud.js de test détecté (nuage factice) — Fallback actif : Renault Trafic PMR + rampe 3D interactive (Three.js)',
          };
        }
      } catch {
        // Fallback silencieux sur le modèle Three.js
      }
    }

    this._buildRenaultTraficFallback();
    return {
      mode: 'fallback_empty',
      message:
        'Aucun nuage Potree réel lié — Scène 3D interactive Renault Trafic PMR + rampe active (Three.js)',
    };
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
      const cz = (bb.lz + bb.uz) / 2;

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
      return count;
    } catch {
      return 0;
    }
  }

  _clearModel() {
    while (this.modelGroup.children.length > 0) {
      const child = this.modelGroup.children[0];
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

    // 1. Plancher abaissé TPMR (décaissement central + arrière)
    const floor = new THREE.Mesh(new THREE.BoxGeometry(4.3, 0.08, 1.84), floorMat);
    floor.position.set(0.05, 0.30, 0);
    registerMesh(floor);

    // 2. Capot / Bloc avant (X: +1.65 -> +2.45)
    const hood = new THREE.Mesh(new THREE.BoxGeometry(0.88, 0.82, 1.88), bodyMat);
    hood.position.set(2.02, 0.78, 0);
    registerMesh(hood);

    // 3. Pare-brise incliné / cabine avant
    const cabin = new THREE.Mesh(new THREE.BoxGeometry(1.15, 1.48, 1.90), cabinMat);
    cabin.position.set(1.05, 1.16, 0);
    registerMesh(cabin);

    // 4. Caisse arrière / cellule passagers PMR (ouverte à l'arrière pour voir l'intérieur)
    const leftWall = new THREE.Mesh(new THREE.BoxGeometry(2.65, 1.54, 0.07), bodyMat);
    leftWall.position.set(-0.82, 1.15, -0.92);
    registerMesh(leftWall);

    const rightWall = new THREE.Mesh(new THREE.BoxGeometry(2.65, 1.54, 0.07), bodyMat);
    rightWall.position.set(-0.82, 1.15, 0.92);
    registerMesh(rightWall);

    const roof = new THREE.Mesh(new THREE.BoxGeometry(3.85, 0.07, 1.90), bodyMat);
    roof.position.set(-0.22, 1.92, 0);
    registerMesh(roof);

    // 5. Hayon arrière ouvert vers le haut
    const tailgate = new THREE.Mesh(new THREE.BoxGeometry(1.15, 0.06, 1.72), cabinMat);
    tailgate.position.set(-2.66, 2.02, 0);
    tailgate.rotation.z = -0.14;
    registerMesh(tailgate);

    // 6. Rampe d'accès PMR déployée (largeur 0.84 m >= 730 mm, longueur 1.35 m, pente ~11.5° <= 14.04°)
    const ramp = new THREE.Mesh(new THREE.BoxGeometry(1.38, 0.04, 0.84), rampMat);
    ramp.position.set(-2.76, 0.16, 0);
    ramp.rotation.z = 0.20;
    registerMesh(ramp);

    // 7. Rails & points d'ancrage fauteuil roulant (zone haute_critique : int_vis_dessous_sieges)
    for (const zOff of [-0.32, 0.32]) {
      const rail = new THREE.Mesh(new THREE.BoxGeometry(1.65, 0.04, 0.07), criticalMat);
      rail.position.set(-0.75, 0.36, zOff);
      registerMesh(rail);
    }

    // 8. Gabarit volume fauteuil PMR (filaire cyan indicatif)
    const pmrBox = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(1.20, 1.35, 0.75)),
      new THREE.LineBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.7 })
    );
    pmrBox.position.set(-0.85, 1.03, 0);
    meshGroup.add(pmrBox);

    // 9. Seuils de portes latérales (haute_critique)
    for (const zSide of [-0.94, 0.94]) {
      const sill = new THREE.Mesh(new THREE.BoxGeometry(1.25, 0.06, 0.10), criticalMat);
      sill.position.set(0.05, 0.33, zSide);
      registerMesh(sill);
    }

    // 10. 4 Roues (empattement ~3.10 m)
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

    // Arêtes propres du véhicule pour lisibilité métrologie
    const hullEdges = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(3.85, 1.56, 1.90)),
      new THREE.LineBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.4 })
    );
    hullEdges.position.set(-0.22, 1.15, 0);
    meshGroup.add(hullEdges);

    // 11. Nuage de points synthétique (~8 500 points) recouvrant carrosserie + plancher + rampe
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

    // Parois gauche / droite & toit (densité basse/standard)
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
    // Avant / capot
    for (let i = 0; i < 900; i++) {
      const y = 0.36 + rand() * 0.86;
      const z = -0.94 + rand() * 1.88;
      pushPoint(2.46, y, z, 0.45, 0.75, 0.98);
    }
    // Plancher intérieur + rails (haute densité critique)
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
    // Rampe PMR arrière (haute densité critique - vert émeraude)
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
