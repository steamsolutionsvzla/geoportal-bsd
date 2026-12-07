// map-export.js
// Editor de exportación del mapa: widgets fijos en pantalla (logo, texto y
// leyenda) que se arrastran sobre el canvas y se dibujan sobre la captura
// WebGL para generar un PNG sin los laterales del geoportal.

import { getMap } from './map-config.js';
import { getAvailableLayers } from './layer-manager.js';

const STORAGE_KEY = 'geoportal.export.layout.v7';
const LEGACY_STORAGE_KEY = 'geoportal.export.layout.v6';
const FONTS = ['Inter', 'Arial', 'Plus Jakarta Sans', 'Fraunces', 'JetBrains Mono'];
const LOGO_DEFAULT = '/img/logo.png';
const SAFE_LEFT = 290;
const SAFE_RIGHT = 390;
const CORNERS = ['nw', 'ne', 'sw', 'se'];
const WIDGET_NAMES = {
  logo: 'Logo',
  text: 'Título / texto',
  legend: 'Leyenda',
  compass: 'Brújula',
  scale: 'Escala',
};
const PANEL_TITLES = {
  logo: 'Editar logo',
  text: 'Editar texto',
  legend: 'Editar leyenda',
  compass: 'Editar brújula',
  scale: 'Editar escala',
};
const MAP_HANDLERS = [
  'dragPan', 'scrollZoom', 'boxZoom', 'doubleClickZoom',
  'dragRotate', 'keyboard', 'touchZoomRotate',
];
const PADLOCK_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true">'
  + '<rect x="5" y="10.5" width="14" height="9.5" rx="2.2"></rect>'
  + '<path d="M8 10.5V7.6a4 4 0 0 1 8 0v2.9"></path></svg>';

function widgetActions(widget) {
  return `<div class="ew-actions">
      <button type="button" class="ew-lock" data-lock="${widget.id}" title="Fijar widget" aria-label="Fijar widget">${PADLOCK_SVG}</button>
      <button type="button" class="ew-remove" data-remove="${widget.id}" title="Quitar">&times;</button>
    </div>`;
}

function widgetHandles(widget) {
  return CORNERS.map((corner) => (
    `<span class="ew-handle ew-${corner}" data-resize="${widget.id}" data-corner="${corner}"></span>`
  )).join('');
}

const WIDGET_DEFAULTS = {
  logo: {
    x: 24,
    y: 24,
    w: 190,
    h: 64,
    src: LOGO_DEFAULT,
  },
  text: {
    x: null,
    y: 24,
    w: 380,
    h: null,
    title: 'Geoportal BSD',
    body: 'Banco Soberano de Datos de Petróleo y Gas',
    family: 'Plus Jakarta Sans',
    titleSize: 30,
    bodySize: 15,
    weight: 700,
    italic: false,
    color: '#122b5a',
    align: 'left',
    lineHeight: 1.35,
    letterSpacing: 0,
    bg: '#ffffff',
    bgOpacity: 0.92,
    padding: 18,
    radius: 12,
    shadow: true,
  },
  legend: {
    x: null,
    y: null,
    w: 280,
    h: null,
    title: 'Leyenda',
    bg: '#ffffff',
    bgOpacity: 0.94,
    padding: 14,
    radius: 10,
    shadow: true,
    color: '#122b5a',
    titleSize: 14,
    itemSize: 12.5,
  },
  compass: {
    x: null,
    y: 24,
    w: 72,
    h: 72,
  },
  scale: {
    x: 24,
    y: null,
    w: 180,
    h: 52,
  },
};

let idSeq = 0;

function newWidgetId(type) {
  idSeq += 1;
  return `${type}-${Date.now().toString(36)}-${idSeq}`;
}

function createInstance(type, extra = {}) {
  return {
    id: extra.id || newWidgetId(type),
    type,
    enabled: true,
    locked: false,
    ...clone(WIDGET_DEFAULTS[type]),
    ...extra,
  };
}

function defaultState() {
  return {
    mapLocked: false,
    ui: {
      libraryMinimized: false,
      panelMinimized: false,
    },
    widgets: {
      'compass-1': createInstance('compass', { id: 'compass-1' }),
      'scale-1': createInstance('scale', { id: 'scale-1' }),
    },
  };
}

function normalizeState(saved) {
  const next = defaultState();
  next.widgets = {};
  next.mapLocked = Boolean(saved?.mapLocked);
  next.ui = { ...next.ui, ...(saved?.ui || {}) };
  Object.values(saved?.widgets || {}).forEach((widget) => {
    if (!widget || !widget.type || !WIDGET_DEFAULTS[widget.type]) return;
    const id = widget.id || newWidgetId(widget.type);
    next.widgets[id] = createInstance(widget.type, { ...widget, id });
  });
  return next;
}

function migrateState(saved) {
  if (!saved) return defaultState();
  const first = Object.values(saved.widgets || {})[0];
  // Formato nuevo: cada entrada ya trae "type".
  if (first && first.type) return normalizeState(saved);

  // Formato antiguo (v6): un widget por tipo con enabled.
  const next = defaultState();
  next.widgets = {};
  next.mapLocked = Boolean(saved.mapLocked);
  next.ui = { ...next.ui, ...(saved.ui || {}) };
  Object.entries(saved.widgets || {}).forEach(([type, widget]) => {
    if (!widget || !widget.enabled || !WIDGET_DEFAULTS[type]) return;
    const id = `${type}-1`;
    next.widgets[id] = createInstance(type, { ...widget, id, type });
  });
  if (!Object.keys(next.widgets).length) return defaultState();
  return next;
}

let state = null;
let panel = null;
let library = null;
let layerEl = null;
let mapWrap = null;
let map = null;
let elements = {};
let startView = null;
let saveTimer = null;
let toastTimer = null;
let savedHandlers = null;

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
      || localStorage.getItem(LEGACY_STORAGE_KEY);
    if (!raw) return defaultState();
    return migrateState(JSON.parse(raw));
  } catch (_) {
    return defaultState();
  }
}

function saveState() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (_) { /* cuota llena: el editor sigue funcionando */ }
  }, 180);
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function safeInsets(rect) {
  // Colocación libre: el editor y la biblioteca son capas flotantes y no
  // deben empujar a los widgets. Solo se deja un margen mínimo.
  const pad = 6;
  return { left: pad, right: pad, maxX: Math.max(pad, rect.width - pad) };
}

function panelInsets(rect) {
  // Solo para la posición inicial de un widget nuevo: evita que nazca debajo
  // de un panel abierto.
  const left = state?.ui?.libraryMinimized
    ? 16
    : Math.min(SAFE_LEFT, Math.round(rect.width * 0.32));
  const right = state?.ui?.panelMinimized
    ? 16
    : Math.min(SAFE_RIGHT, Math.round(rect.width * 0.36));
  return { left, right };
}

function hexToRgba(hex, alpha) {
  const clean = String(hex || '#ffffff').replace('#', '');
  const full = clean.length === 3
    ? clean.split('').map((c) => c + c).join('')
    : clean;
  const num = parseInt(full, 16);
  if (!Number.isFinite(num)) return `rgba(255,255,255,${alpha})`;
  const r = (num >> 16) & 255;
  const g = (num >> 8) & 255;
  const b = num & 255;
  return `rgba(${r},${g},${b},${alpha})`;
}

function activeLegendEntries() {
  const active = new Set(
    Array.from(document.querySelectorAll('#layersGroupsContainer .toggle.on[data-table]'))
      .map((toggle) => toggle.getAttribute('data-table')),
  );
  return getAvailableLayers()
    .filter((layer) => active.has(layer.id))
    .map((layer) => ({
      id: layer.id,
      name: layer.name || layer.id.split(':').pop(),
      color: layer.color || '#2d5296',
    }));
}

const COMPASS_SVG = `<svg viewBox="0 0 64 64" aria-hidden="true">
        <circle cx="32" cy="32" r="29" fill="rgba(255,255,255,.94)" stroke="rgba(45,82,150,.35)" stroke-width="1.4"/>
        <circle cx="32" cy="32" r="23" fill="none" stroke="rgba(45,82,150,.22)" stroke-width="1"/>
        <g stroke="rgba(45,82,150,.5)" stroke-width="1.4">
          <line x1="32" y1="4" x2="32" y2="9"/><line x1="32" y1="55" x2="32" y2="60"/>
          <line x1="4" y1="32" x2="9" y2="32"/><line x1="55" y1="32" x2="60" y2="32"/>
        </g>
        <g class="ew-compass-needle">
          <polygon points="32,10 27,32 32,32" fill="#c1584a"/>
          <polygon points="32,10 37,32 32,32" fill="rgba(193,88,74,.55)"/>
          <polygon points="32,54 27,32 32,32" fill="#122b5a"/>
          <polygon points="32,54 37,32 32,32" fill="rgba(18,43,90,.5)"/>
        </g>
        <circle cx="32" cy="32" r="2.6" fill="#fff" stroke="#122b5a" stroke-width="1"/>
        <text x="32" y="8.5" text-anchor="middle" font-family="'JetBrains Mono', monospace" font-size="6.5" font-weight="700" fill="#122b5a">N</text>
      </svg>`;

function widgetMarkup(widget) {
  const actions = widgetActions(widget);
  const handles = widgetHandles(widget);
  switch (widget.type) {
    case 'logo':
      return `<img class="ew-logo-img" alt="Logo" draggable="false">${actions}${handles}`;
    case 'text':
      return `<div class="ew-text-title"></div><div class="ew-text-body"></div>${actions}${handles}`;
    case 'legend':
      return `<div class="ew-legend-title"></div><div class="ew-legend-items"></div>${actions}${handles}`;
    case 'compass':
      return `${actions}${handles}${COMPASS_SVG}`;
    case 'scale':
      return `${actions}<div class="ew-scale-bar"></div><div class="ew-scale-label">--</div>`;
    default:
      return '';
  }
}

function createWidgetElement(widget) {
  const el = document.createElement('div');
  el.className = `export-widget ew-${widget.type}`;
  el.dataset.widget = widget.type;
  el.dataset.id = widget.id;
  el.innerHTML = widgetMarkup(widget);
  el.hidden = !widget.enabled;
  layerEl.appendChild(el);
  elements[widget.id] = el;
  makeDraggable(widget.id);
  makeResizable(widget.id);
  applyWidgetStyle(widget);
  return el;
}

function buildWidgetDom() {
  layerEl = document.createElement('div');
  layerEl.className = 'map-export-layer';
  layerEl.id = 'mapExportLayer';
  layerEl.hidden = true;
  mapWrap.appendChild(layerEl);

  elements = {};
  Object.values(state.widgets).forEach(createWidgetElement);
}

function buildPanelDom() {
  library = document.createElement('aside');
  library.className = 'export-library';
  library.id = 'exportLibrary';
  library.hidden = true;
  library.innerHTML = `
    <header class="ep-header">
      <div>
        <span class="ep-eyebrow">Biblioteca</span>
        <h2>Widgets</h2>
      </div>
      <div class="ep-head-actions">
        <button type="button" class="ep-min" id="epLibraryMin" title="Minimizar" aria-label="Minimizar">&minus;</button>
        <button type="button" class="ep-close" id="epLibraryClose" aria-label="Cerrar">&times;</button>
      </div>
    </header>
    <div class="ep-body">
      <p class="ep-hint">Arrastra un widget al mapa o haz clic para agregarlo.</p>
      <div class="ep-widgets">
        <button type="button" class="ep-widget-chip" draggable="true" data-add="logo">
          <span class="ep-widget-icon">▣</span><span>Logo</span>
        </button>
        <button type="button" class="ep-widget-chip" draggable="true" data-add="text">
          <span class="ep-widget-icon">T</span><span>Título / texto</span>
        </button>
        <button type="button" class="ep-widget-chip" draggable="true" data-add="legend">
          <span class="ep-widget-icon">☰</span><span>Leyenda</span>
        </button>
        <button type="button" class="ep-widget-chip" draggable="true" data-add="compass">
          <span class="ep-widget-icon">✥</span><span>Brújula</span>
        </button>
        <button type="button" class="ep-widget-chip" draggable="true" data-add="scale">
          <span class="ep-widget-icon">⊞</span><span>Escala</span>
        </button>
      </div>
    </div>`;
  document.body.appendChild(library);

  panel = document.createElement('aside');
  panel.className = 'export-panel';
  panel.id = 'exportPanel';
  panel.hidden = true;
  panel.innerHTML = `
    <header class="ep-header">
      <div>
        <span class="ep-eyebrow" id="epPanelEyebrow">Propiedades</span>
        <h2 id="epPanelTitle">Editar mapa</h2>
      </div>
      <div class="ep-head-actions">
        <button type="button" class="ep-min" id="epPanelMin" title="Minimizar" aria-label="Minimizar">&minus;</button>
        <button type="button" class="ep-close" id="epClose" aria-label="Cerrar">&times;</button>
      </div>
    </header>
    <div class="ep-body">
      <section class="ep-section" id="epWidgetSection" hidden>
        <h3 id="epWidgetName">Widget</h3>
        <p class="ep-hint">Arrastra los cuadros de las esquinas para cambiar el tamaño.</p>
        <div class="ep-row">
          <button type="button" class="ep-small ep-wide" id="epWidgetLock">Fijar</button>
          <button type="button" class="ep-small ep-wide" id="epWidgetRemove">Quitar</button>
        </div>
      </section>

      <section class="ep-section" id="epMapSection">
        <h3>Mapa</h3>
        <label class="ep-range">
          <span>Zoom <output id="epZoomValue">--</output></span>
          <input type="range" id="epZoom" min="0" max="20" step="0.1">
        </label>
        <div class="ep-row">
          <button type="button" class="ep-small" id="epZoomOut">−</button>
          <button type="button" class="ep-small" id="epZoomIn">+</button>
          <button type="button" class="ep-small ep-wide" id="epZoomReset">Restablecer vista</button>
        </div>
        <button type="button" class="ep-lock-toggle" id="epMapLock" aria-pressed="false">
          <span class="ep-lock-icon">${PADLOCK_SVG}</span>
          <span class="ep-lock-text">Bloquear mapa</span>
        </button>
      </section>

      <section class="ep-section" id="epTextSection" hidden>
        <label class="ep-field">Título
          <input type="text" id="epTextTitle" maxlength="90">
        </label>
        <label class="ep-field">Texto
          <textarea id="epTextBody" rows="3" maxlength="320"></textarea>
        </label>
        <label class="ep-field">Tipografía
          <select id="epFamily"></select>
        </label>
        <div class="ep-grid2">
          <label class="ep-field">Tamaño título
            <input type="number" id="epTitleSize" min="8" max="120" step="1">
          </label>
          <label class="ep-field">Tamaño texto
            <input type="number" id="epBodySize" min="6" max="80" step="1">
          </label>
        </div>
        <div class="ep-grid2">
          <label class="ep-field">Grosor
            <select id="epWeight">
              <option value="300">Light</option>
              <option value="400">Regular</option>
              <option value="500">Medium</option>
              <option value="600">Semibold</option>
              <option value="700">Bold</option>
              <option value="800">ExtraBold</option>
            </select>
          </label>
          <label class="ep-field">Color
            <input type="color" id="epColor">
          </label>
        </div>
        <div class="ep-grid2">
          <label class="ep-field">Alineación
            <select id="epAlign">
              <option value="left">Izquierda</option>
              <option value="center">Centro</option>
              <option value="right">Derecha</option>
            </select>
          </label>
          <label class="ep-field">Interlineado
            <input type="number" id="epLineHeight" min="0.8" max="2.5" step="0.05">
          </label>
        </div>
        <div class="ep-grid2">
          <label class="ep-field">Espaciado
            <input type="number" id="epLetterSpacing" min="-2" max="12" step="0.1">
          </label>
          <label class="ep-field">Padding
            <input type="number" id="epPadding" min="0" max="60" step="1">
          </label>
        </div>
        <div class="ep-grid2">
          <label class="ep-field">Fondo
            <input type="color" id="epBg">
          </label>
          <label class="ep-field">Opacidad
            <input type="number" id="epBgOpacity" min="0" max="1" step="0.05">
          </label>
        </div>
        <div class="ep-grid2">
          <label class="ep-field">Redondeo
            <input type="number" id="epRadius" min="0" max="40" step="1">
          </label>
          <label class="ep-check"><input type="checkbox" id="epShadow"> Sombra</label>
        </div>
        <label class="ep-check"><input type="checkbox" id="epItalic"> Cursiva</label>
      </section>

      <section class="ep-section" id="epLogoSection" hidden>
        <div class="ep-field">Imagen
          <label class="ep-file" for="epLogoFile">
            <span class="ep-file-icon">
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M12 16V4"/>
                <path d="M7 9l5-5 5 5"/>
                <path d="M5 20h14"/>
              </svg>
            </span>
            <span class="ep-file-text" id="epLogoFileName">Seleccionar imagen</span>
            <input type="file" id="epLogoFile" accept="image/*">
          </label>
        </div>
      </section>

      <section class="ep-section" id="epLegendSection" hidden>
        <label class="ep-field">Título
          <input type="text" id="epLegendTitle" maxlength="60">
        </label>
        <div class="ep-grid2">
          <label class="ep-field">Tamaño título
            <input type="number" id="epLegendTitleSize" min="8" max="40" step="1">
          </label>
          <label class="ep-field">Tamaño ítems
            <input type="number" id="epLegendItemSize" min="6" max="30" step="0.5">
          </label>
        </div>
        <div class="ep-grid2">
          <label class="ep-field">Opacidad fondo
            <input type="number" id="epLegendOpacity" min="0" max="1" step="0.05">
          </label>
          <label class="ep-field">Redondeo
            <input type="number" id="epLegendRadius" min="0" max="40" step="1">
          </label>
        </div>
        <label class="ep-check"><input type="checkbox" id="epLegendShadow"> Sombra</label>
      </section>

      <section class="ep-section ep-export">
        <label class="ep-field">Resolución
          <select id="epResolution">
            <option value="1">Estándar (1x)</option>
            <option value="2">Alta (2x)</option>
            <option value="3" selected>Máxima (3x)</option>
            <option value="4">Ultra (4x)</option>
          </select>
        </label>
        <button type="button" class="ep-download" id="epDownload">Descargar PNG</button>
        <p class="ep-status" id="epStatus" hidden></p>
      </section>
    </div>`;
  document.body.appendChild(panel);

  const restore = document.createElement('button');
  restore.type = 'button';
  restore.className = 'ep-restore ep-restore-left';
  restore.id = 'epLibraryRestore';
  restore.hidden = true;
  restore.title = 'Mostrar widgets';
  restore.setAttribute('aria-label', 'Mostrar widgets');
  restore.innerHTML = '<span class="ep-restore-icon">▦</span>';
  document.body.appendChild(restore);

  const restorePanel = document.createElement('button');
  restorePanel.type = 'button';
  restorePanel.className = 'ep-restore ep-restore-right';
  restorePanel.id = 'epPanelRestore';
  restorePanel.hidden = true;
  restorePanel.title = 'Mostrar edición';
  restorePanel.setAttribute('aria-label', 'Mostrar edición');
  restorePanel.innerHTML = '<span class="ep-restore-icon">⚙</span>';
  document.body.appendChild(restorePanel);

  const toast = document.createElement('div');
  toast.className = 'export-toast';
  toast.id = 'exportToast';
  toast.hidden = true;
  document.body.appendChild(toast);
}

function applyTextStyle(widget) {
  const el = elements[widget.id];
  if (!el) return;
  el.style.width = `${widget.w}px`;
  if (widget.h) el.style.height = `${widget.h}px`;
  else el.style.height = 'auto';
  el.style.background = hexToRgba(widget.bg, widget.bgOpacity);
  el.style.borderRadius = `${widget.radius}px`;
  el.style.padding = `${widget.padding}px`;
  el.style.boxShadow = widget.shadow
    ? '0 10px 26px rgba(15,23,42,.20)' : 'none';
  el.style.color = widget.color;
  el.style.textAlign = widget.align;

  const title = el.querySelector('.ew-text-title');
  const body = el.querySelector('.ew-text-body');
  title.textContent = widget.title || '';
  body.textContent = widget.body || '';
  const family = `'${widget.family}', sans-serif`;
  title.style.fontFamily = family;
  body.style.fontFamily = family;
  title.style.fontSize = `${widget.titleSize}px`;
  body.style.fontSize = `${widget.bodySize}px`;
  title.style.fontWeight = String(widget.weight);
  body.style.fontWeight = '400';
  title.style.fontStyle = widget.italic ? 'italic' : 'normal';
  body.style.fontStyle = widget.italic ? 'italic' : 'normal';
  title.style.lineHeight = String(widget.lineHeight);
  body.style.lineHeight = String(widget.lineHeight);
  title.style.letterSpacing = `${widget.letterSpacing}px`;
  body.style.letterSpacing = `${widget.letterSpacing}px`;
}

function legendMarkup(entries) {
  if (!entries.length) {
    return '<div class="ew-legend-empty">Sin capas activas</div>';
  }
  return entries.map((entry) => `
    <div class="ew-legend-item">
      <span class="ew-legend-swatch" style="background:${escapeHtml(entry.color)}"></span>
      <span>${escapeHtml(entry.name)}</span>
    </div>`).join('');
}

function applyLegendStyle(widget) {
  const el = elements[widget.id];
  if (!el) return;
  el.style.width = `${widget.w}px`;
  if (widget.h) el.style.height = `${widget.h}px`;
  else el.style.height = 'auto';
  el.style.background = hexToRgba(widget.bg, widget.bgOpacity);
  el.style.borderRadius = `${widget.radius}px`;
  el.style.padding = `${widget.padding}px`;
  el.style.boxShadow = widget.shadow
    ? '0 10px 26px rgba(15,23,42,.20)' : 'none';
  el.style.color = widget.color;
  el.querySelector('.ew-legend-title').textContent = widget.title || 'Leyenda';
  el.querySelector('.ew-legend-title').style.fontSize = `${widget.titleSize}px`;
  el.querySelector('.ew-legend-items').innerHTML = legendMarkup(activeLegendEntries());
  el.querySelectorAll('.ew-legend-item').forEach((item) => {
    item.style.fontSize = `${widget.itemSize}px`;
  });
}

function applyLogoStyle(widget) {
  const el = elements[widget.id];
  if (!el) return;
  el.style.width = `${widget.w}px`;
  el.style.height = `${widget.h}px`;
  const img = el.querySelector('.ew-logo-img');
  if (img) img.src = widget.src || LOGO_DEFAULT;
}

function haversine(lng1, lat1, lng2, lat2) {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLng = (lng2 - lng1) * rad;
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2;
  return 6371008.8 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function currentScale(maxWidth = 140) {
  if (!map || !mapWrap) return { label: '—', width: 80 };
  const rect = mapWrap.getBoundingClientRect();
  const y = rect.height / 2;
  const a = map.unproject([rect.width / 2 - 60, y]);
  const b = map.unproject([rect.width / 2 + 60, y]);
  const metersPerPixel = haversine(a.lng, a.lat, b.lng, b.lat) / 120;
  if (!Number.isFinite(metersPerPixel) || metersPerPixel <= 0) {
    return { label: '—', width: 80 };
  }
  const maxMeters = metersPerPixel * maxWidth;
  const power = 10 ** Math.floor(Math.log10(maxMeters));
  const candidates = [1, 2, 5, 10]
    .map((factor) => factor * power)
    .filter((value) => value <= maxMeters);
  const meters = candidates[candidates.length - 1] || power;
  return {
    label: meters >= 1000
      ? `${Math.round(meters / 1000)} km`
      : `${Math.round(meters)} m`,
    width: Math.min(maxWidth, meters / metersPerPixel),
  };
}

function updateScaleWidget(widget) {
  const el = elements[widget.id];
  if (!widget || !el) return;
  const scale = currentScale();
  const width = Math.round(Math.max(120, Math.min(230, scale.width + 28)));
  widget.w = width;
  el.style.width = `${width}px`;
  el.style.height = '52px';
  el.style.background = 'rgba(255,255,255,.92)';
  el.style.borderRadius = '5px';
  el.style.padding = '5px 8px 4px';
  el.style.boxShadow = '0 6px 18px rgba(15,23,42,.16)';
  el.style.color = '#122b5a';
  const bar = el.querySelector('.ew-scale-bar');
  const labelEl = el.querySelector('.ew-scale-label');
  if (bar) bar.style.width = `${Math.max(40, Math.min(170, scale.width))}px`;
  if (labelEl) labelEl.textContent = scale.label;
}

function applyCompassStyle(widget) {
  const el = elements[widget.id];
  if (!widget || !el) return;
  el.style.width = `${widget.w}px`;
  el.style.height = `${widget.h}px`;
  const needle = el.querySelector('.ew-compass-needle');
  if (needle) {
    needle.setAttribute(
      'transform',
      `rotate(${-Number(map?.getBearing?.() || 0)} 32 32)`,
    );
  }
}

function applyWidgetStyle(widget) {
  const el = elements[widget.id];
  if (!el) return;
  if (widget.x !== null && widget.x !== undefined) {
    el.style.left = `${widget.x}px`;
  }
  if (widget.y !== null && widget.y !== undefined) {
    el.style.top = `${widget.y}px`;
  }
  switch (widget.type) {
    case 'text': applyTextStyle(widget); break;
    case 'legend': applyLegendStyle(widget); break;
    case 'logo': applyLogoStyle(widget); break;
    case 'compass': applyCompassStyle(widget); break;
    case 'scale': updateScaleWidget(widget); break;
    default: break;
  }
}

function applyAllStyles() {
  Object.values(state.widgets).forEach(applyWidgetStyle);
  applyAllLocks();
}

function placeWidget(id, clientX, clientY, stack = 0) {
  const widget = state.widgets[id];
  const el = elements[id];
  if (!widget || !el || !mapWrap) return;
  widget.enabled = true;
  el.hidden = false;
  applyWidgetStyle(widget);

  const rect = mapWrap.getBoundingClientRect();
  const insets = safeInsets(rect);
  const pin = panelInsets(rect);
  const maxWidth = Math.max(160, rect.width - pin.left - pin.right);
  if ((widget.type === 'text' || widget.type === 'legend') && widget.w > maxWidth) {
    widget.w = maxWidth;
    applyWidgetStyle(widget);
  }
  const width = el.offsetWidth || widget.w;
  const height = el.offsetHeight || widget.h || 80;
  const maxX = Math.max(insets.left, rect.width - insets.right - width);
  const maxY = Math.max(0, rect.height - height);
  if (Number.isFinite(clientX) && Number.isFinite(clientY)) {
    widget.x = clamp(
      clientX - rect.left - width / 2,
      insets.left,
      maxX,
    );
    widget.y = clamp(clientY - rect.top - height / 2, 8, maxY);
  } else if (widget.x === null || widget.y === null) {
    const dMaxX = Math.max(pin.left, rect.width - pin.right - width);
    const dMaxY = Math.max(8, rect.height - height);
    if (widget.type === 'text') {
      widget.x = pin.left
        + Math.max(0, (rect.width - pin.right - pin.left - width) / 2);
      widget.y = 100;
    } else if (widget.type === 'legend') {
      widget.x = dMaxX;
      widget.y = dMaxY;
    } else if (widget.type === 'compass') {
      widget.x = dMaxX;
      widget.y = 24;
    } else if (widget.type === 'scale') {
      widget.x = pin.left + 16;
      widget.y = dMaxY;
    } else {
      widget.x = pin.left + 24;
      widget.y = 24;
    }
  }
  if (stack > 0) {
    widget.x += stack * 26;
    widget.y += stack * 26;
  }
  widget.x = clamp(widget.x, insets.left, maxX);
  widget.y = clamp(widget.y, 8, maxY);
  el.style.left = `${widget.x}px`;
  el.style.top = `${widget.y}px`;
  selectWidget(id);
  revealPanel();
  saveState();
}

function addWidget(type, clientX, clientY) {
  if (!WIDGET_DEFAULTS[type]) return;
  const id = newWidgetId(type);
  state.widgets[id] = createInstance(type, { id });
  createWidgetElement(state.widgets[id]);
  const sameType = Object.values(state.widgets)
    .filter((widget) => widget.type === type).length;
  const stack = Number.isFinite(clientX)
    ? 0
    : Math.max(0, sameType - 1);
  placeWidget(id, clientX, clientY, stack);
  saveState();
}

function removeWidget(id) {
  if (!state.widgets[id]) return;
  delete state.widgets[id];
  const el = elements[id];
  if (el) el.remove();
  delete elements[id];
  if (panel?.dataset.selected === id) selectWidget(null);
  saveState();
}

function selectedWidget() {
  const id = panel?.dataset.selected;
  return id ? state.widgets[id] : null;
}

function selectWidget(id) {
  Object.entries(elements).forEach(([key, el]) => {
    el.classList.toggle('is-selected', key === id);
  });
  panel.dataset.selected = id || '';
  const widget = id ? state.widgets[id] : null;
  updatePanelSections(widget ? widget.type : null);
  syncPanelControls();
}

function revealPanel() {
  if (state?.ui?.panelMinimized) setMinimized('panel', false);
}

function updatePanelSections(type) {
  if (!panel) return;
  const show = (selector, visible) => {
    const section = panel.querySelector(selector);
    if (section) section.hidden = !visible;
  };
  show('#epMapSection', !type);
  show('#epWidgetSection', Boolean(type));
  show('#epTextSection', type === 'text');
  show('#epLogoSection', type === 'logo');
  show('#epLegendSection', type === 'legend');

  const nameEl = panel.querySelector('#epWidgetName');
  if (nameEl) nameEl.textContent = WIDGET_NAMES[type] || 'Widget';
  const titleEl = panel.querySelector('#epPanelTitle');
  if (titleEl) {
    titleEl.textContent = type
      ? (PANEL_TITLES[type] || 'Editar widget')
      : 'Editar mapa';
  }
  const eyebrowEl = panel.querySelector('#epPanelEyebrow');
  if (eyebrowEl) eyebrowEl.textContent = 'Propiedades';
  const lockBtn = panel.querySelector('#epWidgetLock');
  if (lockBtn) {
    lockBtn.textContent = selectedWidget()?.locked ? 'Desfijar' : 'Fijar';
  }
}

function makeDraggable(id) {
  const el = elements[id];
  const widget = state.widgets[id];
  if (!el || !widget) return;

  el.addEventListener('pointerdown', (event) => {
    if (event.target.closest('input,textarea,select,button,label,.ew-handle,.ew-actions')) return;
    event.preventDefault();
    selectWidget(id);
    if (widget.locked) {
      revealPanel();
      return;
    }
    const rect = mapWrap.getBoundingClientRect();
    const insets = safeInsets(rect);
    const startX = event.clientX;
    const startY = event.clientY;
    const startLeft = widget.x ?? el.offsetLeft;
    const startTop = widget.y ?? el.offsetTop;
    const maxX = Math.max(insets.left,
      rect.width - insets.right - el.offsetWidth);
    const maxY = Math.max(0, rect.height - el.offsetHeight);
    let moved = false;

    const move = (ev) => {
      if (Math.abs(ev.clientX - startX) > 3
        || Math.abs(ev.clientY - startY) > 3) moved = true;
      widget.x = clamp(startLeft + ev.clientX - startX, insets.left, maxX);
      widget.y = clamp(startTop + ev.clientY - startY, 8, maxY);
      el.style.left = `${widget.x}px`;
      el.style.top = `${widget.y}px`;
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      saveState();
      // Un clic (sin arrastrar) muestra el menú de edición del widget.
      if (!moved) revealPanel();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up, { once: true });
  });
}

function makeResizable(id) {
  const el = elements[id];
  const widget = state.widgets[id];
  if (!el || !widget) return;

  el.querySelectorAll('.ew-handle').forEach((handle) => {
    handle.addEventListener('pointerdown', (event) => {
      if (widget.locked) return;
      event.preventDefault();
      event.stopPropagation();
      selectWidget(id);
      const type = widget.type;
      const corner = handle.dataset.corner || 'se';
      const startX = event.clientX;
      const startY = event.clientY;
      const startW = el.offsetWidth;
      const startH = el.offsetHeight;
      const startLeft = widget.x ?? el.offsetLeft;
      const startTop = widget.y ?? el.offsetTop;
      const ratio = startW / Math.max(1, startH);
      const rect = mapWrap.getBoundingClientRect();
      const insets = safeInsets(rect);
      const minW = type === 'compass' ? 40 : 88;
      const minH = type === 'compass' ? 40 : 40;

      const move = (ev) => {
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        const right = startLeft + startW;
        const bottom = startTop + startH;
        const west = corner.includes('w');
        const north = corner.includes('n');

        let width = west ? startW - dx : startW + dx;
        let height = north ? startH - dy : startH + dy;

        const availW = west
          ? right - insets.left
          : rect.width - insets.right - startLeft;
        const availH = north ? bottom - 8 : rect.height - startTop;

        if (type === 'logo') {
          const limit = Math.max(minW, Math.min(availW, availH * ratio));
          width = Math.min(Math.max(width, minW), limit);
          height = width / ratio;
        } else if (type === 'compass') {
          const limit = Math.max(minH, Math.min(availW, availH));
          const size = Math.min(Math.max(width, height, minH), limit);
          width = size;
          height = size;
        } else {
          width = Math.min(Math.max(width, minW), Math.max(minW, availW));
          height = Math.min(Math.max(height, minH), Math.max(minH, availH));
        }

        const left = west ? right - width : startLeft;
        const top = north ? bottom - height : startTop;

        widget.x = Math.round(left);
        widget.y = Math.round(top);
        widget.w = Math.round(width);
        widget.h = Math.round(height);
        applyWidgetStyle(widget);
        el.style.left = `${widget.x}px`;
        el.style.top = `${widget.y}px`;
      };
      const up = () => {
        window.removeEventListener('pointermove', move);
        saveState();
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up, { once: true });
    });
  });
}

function applyWidgetLock(id) {
  const widget = state.widgets[id];
  const el = elements[id];
  if (!widget || !el) return;
  const locked = Boolean(widget.locked);
  el.classList.toggle('is-locked', locked);
  el.style.cursor = locked ? 'default' : '';
  const btn = el.querySelector('.ew-lock');
  if (btn) {
    const label = locked ? 'Desfijar widget' : 'Fijar widget';
    btn.title = label;
    btn.setAttribute('aria-label', label);
    btn.setAttribute('aria-pressed', String(locked));
  }
}

function applyAllLocks() {
  Object.keys(state.widgets).forEach(applyWidgetLock);
}

function syncPanelControls() {
  if (!panel) return;
  const set = (id, value) => {
    const el = panel.querySelector(id);
    if (el) el.value = value;
  };
  const family = panel.querySelector('#epFamily');
  if (family && family.options.length === 0) {
    family.innerHTML = FONTS
      .map((font) => `<option value="${font}">${font}</option>`)
      .join('');
  }

  const widget = selectedWidget();
  if (widget?.type === 'text') {
    set('#epTextTitle', widget.title);
    set('#epTextBody', widget.body);
    set('#epFamily', widget.family);
    set('#epTitleSize', widget.titleSize);
    set('#epBodySize', widget.bodySize);
    set('#epWeight', String(widget.weight));
    set('#epColor', widget.color);
    set('#epAlign', widget.align);
    set('#epLineHeight', widget.lineHeight);
    set('#epLetterSpacing', widget.letterSpacing);
    set('#epPadding', widget.padding);
    set('#epBg', widget.bg);
    set('#epBgOpacity', widget.bgOpacity);
    set('#epRadius', widget.radius);
    const shadow = panel.querySelector('#epShadow');
    if (shadow) shadow.checked = Boolean(widget.shadow);
    const italic = panel.querySelector('#epItalic');
    if (italic) italic.checked = Boolean(widget.italic);
  } else if (widget?.type === 'legend') {
    set('#epLegendTitle', widget.title);
    set('#epLegendTitleSize', widget.titleSize);
    set('#epLegendItemSize', widget.itemSize);
    set('#epLegendOpacity', widget.bgOpacity);
    set('#epLegendRadius', widget.radius);
    const legendShadow = panel.querySelector('#epLegendShadow');
    if (legendShadow) legendShadow.checked = Boolean(widget.shadow);
  } else if (widget?.type === 'logo') {
    const nameEl = panel.querySelector('#epLogoFileName');
    if (nameEl && widget.src && widget.src !== LOGO_DEFAULT) {
      nameEl.textContent = 'Cambiar imagen';
    }
  }
  updateZoomUi();
}

function bindPanelEvents() {
  const on = (selector, event, handler) => {
    const el = panel.querySelector(selector);
    if (el) el.addEventListener(event, handler);
  };

  on('#epClose', 'click', () => closeEditor());
  on('#epPanelMin', 'click', () => setMinimized('panel', true));
  library.querySelector('#epLibraryClose')
    ?.addEventListener('click', () => closeEditor());
  library.querySelector('#epLibraryMin')
    ?.addEventListener('click', () => setMinimized('library', true));
  document.getElementById('epLibraryRestore')
    ?.addEventListener('click', () => setMinimized('library', false));
  document.getElementById('epPanelRestore')
    ?.addEventListener('click', () => setMinimized('panel', false));

  library.querySelectorAll('[data-add]').forEach((chip) => {
    chip.addEventListener('dragstart', (event) => {
      event.dataTransfer.setData('text/x-geoportal-widget', chip.dataset.add);
      event.dataTransfer.effectAllowed = 'copy';
    });
    chip.addEventListener('click', () => addWidget(chip.dataset.add));
  });

  const bindText = (selector, key, parser = (v) => v) => {
    const handler = (event) => {
      const widget = selectedWidget();
      if (!widget || widget.type !== 'text') return;
      widget[key] = parser(event.target.value);
      applyTextStyle(widget);
      saveState();
    };
    on(selector, 'input', handler);
    on(selector, 'change', handler);
  };
  bindText('#epTextTitle', 'title');
  bindText('#epTextBody', 'body');
  bindText('#epFamily', 'family');
  bindText('#epTitleSize', 'titleSize', Number);
  bindText('#epBodySize', 'bodySize', Number);
  bindText('#epWeight', 'weight', Number);
  bindText('#epColor', 'color');
  bindText('#epAlign', 'align');
  bindText('#epLineHeight', 'lineHeight', Number);
  bindText('#epLetterSpacing', 'letterSpacing', Number);
  bindText('#epPadding', 'padding', Number);
  bindText('#epBg', 'bg');
  bindText('#epBgOpacity', 'bgOpacity', Number);
  bindText('#epRadius', 'radius', Number);
  on('#epShadow', 'change', (event) => {
    const widget = selectedWidget();
    if (!widget || widget.type !== 'text') return;
    widget.shadow = event.target.checked;
    applyTextStyle(widget);
    saveState();
  });
  on('#epItalic', 'change', (event) => {
    const widget = selectedWidget();
    if (!widget || widget.type !== 'text') return;
    widget.italic = event.target.checked;
    applyTextStyle(widget);
    saveState();
  });

  on('#epLogoFile', 'change', (event) => {
    const widget = selectedWidget();
    if (!widget || widget.type !== 'logo') return;
    const file = event.target.files?.[0];
    if (!file) return;
    const nameEl = panel.querySelector('#epLogoFileName');
    if (nameEl) nameEl.textContent = file.name;
    const reader = new FileReader();
    reader.onload = () => {
      widget.src = String(reader.result || LOGO_DEFAULT);
      applyLogoStyle(widget);
      saveState();
    };
    reader.readAsDataURL(file);
  });

  const bindLegend = (selector, key, parser = (v) => v) => {
    const handler = (event) => {
      const widget = selectedWidget();
      if (!widget || widget.type !== 'legend') return;
      widget[key] = parser(event.target.value);
      applyLegendStyle(widget);
      saveState();
    };
    on(selector, 'input', handler);
    on(selector, 'change', handler);
  };
  bindLegend('#epLegendTitle', 'title');
  bindLegend('#epLegendTitleSize', 'titleSize', Number);
  bindLegend('#epLegendItemSize', 'itemSize', Number);
  bindLegend('#epLegendOpacity', 'bgOpacity', Number);
  bindLegend('#epLegendRadius', 'radius', Number);
  on('#epLegendShadow', 'change', (event) => {
    const widget = selectedWidget();
    if (!widget || widget.type !== 'legend') return;
    widget.shadow = event.target.checked;
    applyLegendStyle(widget);
    saveState();
  });

  on('#epWidgetLock', 'click', () => {
    const widget = selectedWidget();
    if (!widget) return;
    widget.locked = !widget.locked;
    applyWidgetLock(widget.id);
    updatePanelSections(widget.type);
    saveState();
  });
  on('#epWidgetRemove', 'click', () => {
    const widget = selectedWidget();
    if (!widget) return;
    removeWidget(widget.id);
  });

  const zoom = panel.querySelector('#epZoom');
  zoom?.addEventListener('input', () => {
    map?.setZoom(Number(zoom.value));
    updateZoomUi();
  });
  on('#epZoomIn', 'click', () => map?.zoomIn({ duration: 180 }));
  on('#epZoomOut', 'click', () => map?.zoomOut({ duration: 180 }));
  on('#epZoomReset', 'click', () => {
    if (!startView) return;
    map?.jumpTo({ center: startView.center, zoom: startView.zoom });
  });

  on('#epMapLock', 'click', () => setMapLocked(!state.mapLocked));

  on('#epDownload', 'click', exportPng);
}

function updateZoomUi() {
  if (!panel || !map) return;
  const zoom = map.getZoom();
  const slider = panel.querySelector('#epZoom');
  const out = panel.querySelector('#epZoomValue');
  if (slider && document.activeElement !== slider) slider.value = String(zoom);
  if (out) out.textContent = zoom.toFixed(1);
}

function applyMapLock() {
  if (!map) return;
  const locked = Boolean(state.mapLocked);
  const btn = panel?.querySelector('#epMapLock');
  if (btn) {
    btn.classList.toggle('is-active', locked);
    btn.setAttribute('aria-pressed', String(locked));
    const text = btn.querySelector('.ep-lock-text');
    if (text) text.textContent = locked ? 'Mapa bloqueado' : 'Bloquear mapa';
  }
  document.querySelector('.map-wrap')?.classList.toggle('map-locked', locked);

  if (locked) {
    if (!savedHandlers) {
      savedHandlers = {};
      MAP_HANDLERS.forEach((name) => {
        const handler = map[name];
        if (!handler) return;
        savedHandlers[name] = typeof handler.isEnabled === 'function'
          ? handler.isEnabled()
          : true;
      });
    }
    MAP_HANDLERS.forEach((name) => map[name]?.disable?.());
  } else {
    restoreMapHandlers();
  }
}

function restoreMapHandlers() {
  if (map && savedHandlers) {
    MAP_HANDLERS.forEach((name) => {
      if (savedHandlers[name] === false) return;
      map[name]?.enable?.();
    });
  }
  savedHandlers = null;
  document.querySelector('.map-wrap')?.classList.remove('map-locked');
}

function setMapLocked(next) {
  if (!state) return;
  state.mapLocked = Boolean(next);
  applyMapLock();
  saveState();
}

function bindMapDrop() {
  mapWrap.addEventListener('dragover', (event) => {
    if (!event.dataTransfer?.types.includes('text/x-geoportal-widget')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  });
  mapWrap.addEventListener('drop', (event) => {
    const type = event.dataTransfer?.getData('text/x-geoportal-widget');
    if (!type || !WIDGET_DEFAULTS[type]) return;
    event.preventDefault();
    addWidget(type, event.clientX, event.clientY);
  });
}

function setMinimized(which, minimized) {
  if (!state) return;
  const isLibrary = which === 'library';
  const key = isLibrary ? 'libraryMinimized' : 'panelMinimized';
  state.ui[key] = Boolean(minimized);
  const target = isLibrary ? library : panel;
  if (target) target.hidden = Boolean(minimized);
  const restore = document.getElementById(
    isLibrary ? 'epLibraryRestore' : 'epPanelRestore',
  );
  if (restore) restore.hidden = !minimized;
  if (!minimized) clampAllWidgets();
  saveState();
}

function applyMinimizedState() {
  const ui = state.ui || {};
  if (library) library.hidden = Boolean(ui.libraryMinimized);
  if (panel) panel.hidden = Boolean(ui.panelMinimized);
  const libraryRestore = document.getElementById('epLibraryRestore');
  const panelRestore = document.getElementById('epPanelRestore');
  if (libraryRestore) libraryRestore.hidden = !ui.libraryMinimized;
  if (panelRestore) panelRestore.hidden = !ui.panelMinimized;
}

function openEditor() {
  if (!panel || !layerEl) return;
  startView = {
    center: map.getCenter(),
    zoom: map.getZoom(),
  };
  layerEl.hidden = false;
  applyMinimizedState();
  selectWidget(null);
  document.querySelector('.app')?.classList.add('export-mode');
  document.getElementById('exportMapBtn')?.classList.add('active');
  const quickExport = document.getElementById('exportQuickBtn');
  if (quickExport) quickExport.hidden = false;
  syncPanelControls();
  map?.resize();
  setTimeout(() => {
    map?.resize();
    Object.values(state.widgets).forEach((widget) => {
      const el = elements[widget.id];
      if (!el) return;
      el.hidden = !widget.enabled;
      if (widget.enabled) {
        applyWidgetStyle(widget);
        if (widget.x === null || widget.y === null) {
          placeWidget(widget.id);
        }
      }
    });
    selectWidget(null);
    clampAllWidgets();
    updateZoomUi();
    applyMapLock();
  }, 370);
}

function closeEditor() {
  if (!panel || !layerEl) return;
  panel.hidden = true;
  library.hidden = true;
  document.getElementById('epLibraryRestore')?.setAttribute('hidden', '');
  document.getElementById('epPanelRestore')?.setAttribute('hidden', '');
  layerEl.hidden = true;
  document.querySelector('.app')?.classList.remove('export-mode');
  document.getElementById('exportMapBtn')?.classList.remove('active');
  const quickExport = document.getElementById('exportQuickBtn');
  if (quickExport) quickExport.hidden = true;
  Object.values(elements).forEach((el) => el.classList.remove('is-selected'));
  restoreMapHandlers();
  setTimeout(() => map?.resize(), 360);
}

function canvasFromWebGL(canvas) {
  try {
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
    if (!gl || typeof gl.readPixels !== 'function' || gl.isContextLost()) return canvas;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    const width = canvas.width;
    const height = canvas.height;
    const pixels = new Uint8Array(width * height * 4);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    const out = document.createElement('canvas');
    out.width = width;
    out.height = height;
    const ctx = out.getContext('2d');
    const image = ctx.createImageData(width, height);
    const row = width * 4;
    for (let y = 0; y < height; y += 1) {
      image.data.set(
        pixels.subarray((height - 1 - y) * row, (height - y) * row),
        y * row,
      );
    }
    ctx.putImageData(image, 0, 0);
    return out;
  } catch (error) {
    console.warn('No se pudo leer el WebGL; se usará el canvas directo:', error);
    return canvas;
  }
}

function wrapLines(ctx, text, maxWidth) {
  const lines = [];
  const paragraphs = String(text || '').split(/\r?\n/);
  paragraphs.forEach((paragraph) => {
    if (!paragraph) {
      lines.push('');
      return;
    }
    let line = '';
    paragraph.split(/\s+/).forEach((word) => {
      const candidate = line ? `${line} ${word}` : word;
      if (ctx.measureText(candidate).width > maxWidth && line) {
        lines.push(line);
        line = word;
      } else {
        line = candidate;
      }
    });
    if (line) lines.push(line);
  });
  return lines;
}

function drawRoundedRect(ctx, x, y, w, h, radius) {
  const r = Math.min(radius, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });
}

function drawCompass(ctx, rect, bearing) {
  const size = Math.min(rect.width, rect.height);
  const cx = size / 2;
  const cy = size / 2;
  const radius = size * 0.44;
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(255,255,255,.94)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(45,82,150,.35)';
  ctx.lineWidth = 1.4;
  ctx.stroke();

  ctx.strokeStyle = 'rgba(45,82,150,.5)';
  ctx.lineWidth = 1.4;
  [[0, -1], [0, 1], [-1, 0], [1, 0]].forEach(([dx, dy]) => {
    ctx.beginPath();
    ctx.moveTo(cx + dx * (radius - 3), cy + dy * (radius - 3));
    ctx.lineTo(cx + dx * (radius + 1), cy + dy * (radius + 1));
    ctx.stroke();
  });

  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate((-Number(bearing || 0) * Math.PI) / 180);
  const tip = -radius * 0.74;
  const half = radius * 0.13;
  ctx.beginPath();
  ctx.moveTo(0, tip);
  ctx.lineTo(-half, 0);
  ctx.lineTo(0, 0);
  ctx.closePath();
  ctx.fillStyle = '#c1584a';
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(0, tip);
  ctx.lineTo(half, 0);
  ctx.lineTo(0, 0);
  ctx.closePath();
  ctx.fillStyle = 'rgba(193,88,74,.55)';
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(0, -tip);
  ctx.lineTo(-half, 0);
  ctx.lineTo(0, 0);
  ctx.closePath();
  ctx.fillStyle = '#122b5a';
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(0, -tip);
  ctx.lineTo(half, 0);
  ctx.lineTo(0, 0);
  ctx.closePath();
  ctx.fillStyle = 'rgba(18,43,90,.5)';
  ctx.fill();
  ctx.restore();

  ctx.beginPath();
  ctx.arc(cx, cy, 2.6, 0, Math.PI * 2);
  ctx.fillStyle = '#fff';
  ctx.fill();
  ctx.strokeStyle = '#122b5a';
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.fillStyle = '#122b5a';
  ctx.font = `700 ${Math.max(7, size * 0.11)}px 'JetBrains Mono', monospace`;
  ctx.textAlign = 'center';
  ctx.fillText('N', cx, cy - radius * 0.88);
  ctx.restore();
}

function drawScale(ctx, rect, el) {
  const label = el?.querySelector('.ew-scale-label')?.textContent || '';
  const barEl = el?.querySelector('.ew-scale-bar');
  const barWidth = barEl?.getBoundingClientRect().width || (rect.width - 28);
  ctx.save();
  ctx.fillStyle = 'rgba(255,255,255,.92)';
  drawRoundedRect(ctx, 0, 0, rect.width, rect.height, 5);
  ctx.fill();
  ctx.fillStyle = '#122b5a';
  ctx.font = "600 11px 'Inter', sans-serif";
  ctx.textAlign = 'left';
  ctx.fillText(label, 8, 15);

  const x = 8;
  const y = rect.height - 14;
  const w = Math.min(barWidth, rect.width - 16);
  const h = 6;
  ctx.fillStyle = '#fff';
  ctx.fillRect(x, y, w, h);
  ctx.strokeStyle = '#122b5a';
  ctx.lineWidth = 1;
  ctx.strokeRect(x, y, w, h);
  const segment = w / 4;
  ctx.fillStyle = '#122b5a';
  for (let i = 0; i < 4; i += 2) {
    ctx.fillRect(x + i * segment, y, segment, h);
  }
  ctx.restore();
}

async function drawWidgets(ctx, mapRect) {
  for (const widget of Object.values(state.widgets)) {
    const type = widget.type;
    if (!widget.enabled) continue;
    const el = elements[widget.id];
    if (!el) continue;
    const rect = el.getBoundingClientRect();
    const x = rect.left - mapRect.left;
    const y = rect.top - mapRect.top;
    ctx.save();
    ctx.translate(x, y);

    if (type === 'compass') {
      drawCompass(ctx, rect, map?.getBearing?.() || 0);
      ctx.restore();
      continue;
    }

    if (type === 'scale') {
      drawScale(ctx, rect, el);
      ctx.restore();
      continue;
    }

    if (type === 'logo') {
      try {
        const boxW = rect.width;
        const boxH = rect.height;
        if (widget.shadow) {
          ctx.shadowColor = 'rgba(15,23,42,.18)';
          ctx.shadowBlur = 14;
          ctx.shadowOffsetY = 5;
        }
        ctx.fillStyle = '#ffffff';
        drawRoundedRect(ctx, 0, 0, boxW, boxH, 6);
        ctx.fill();
        ctx.shadowColor = 'transparent';
        ctx.shadowBlur = 0;
        ctx.shadowOffsetY = 0;
        const img = await loadImage(widget.src || LOGO_DEFAULT);
        const padX = 14;
        const padY = 10;
        const maxW = Math.max(1, boxW - padX * 2);
        const maxH = Math.max(1, boxH - padY * 2);
        const ratio = Math.min(maxW / img.width, maxH / img.height);
        const drawW = img.width * ratio;
        const drawH = img.height * ratio;
        ctx.drawImage(
          img,
          (boxW - drawW) / 2,
          (boxH - drawH) / 2,
          drawW,
          drawH,
        );
      } catch (_) { /* logo no disponible */ }
      ctx.restore();
      continue;
    }

    if (type === 'text') {
      const w = rect.width;
      const h = rect.height;
      if (widget.shadow) {
        ctx.shadowColor = 'rgba(15,23,42,.20)';
        ctx.shadowBlur = 18;
        ctx.shadowOffsetY = 6;
      }
      ctx.fillStyle = hexToRgba(widget.bg, widget.bgOpacity);
      drawRoundedRect(ctx, 0, 0, w, h, widget.radius);
      ctx.fill();
      ctx.shadowColor = 'transparent';
      ctx.shadowBlur = 0;
      ctx.shadowOffsetY = 0;
      ctx.fillStyle = widget.color;
      ctx.textAlign = widget.align;
      const alignX = widget.align === 'center' ? w / 2
        : widget.align === 'right' ? w - widget.padding : widget.padding;
      const maxWidth = Math.max(20, w - widget.padding * 2);
      let cursorY = widget.padding;
      const fontFor = (size, weight) => {
        const italic = widget.italic ? 'italic ' : '';
        return `${italic}${weight} ${size}px '${widget.family}', sans-serif`;
      };
      ctx.font = fontFor(widget.titleSize, widget.weight);
      if ('letterSpacing' in ctx) ctx.letterSpacing = `${widget.letterSpacing}px`;
      const titleLines = wrapLines(ctx, widget.title, maxWidth);
      titleLines.forEach((line) => {
        ctx.fillText(line, alignX, cursorY + widget.titleSize * 0.9);
        cursorY += widget.titleSize * widget.lineHeight;
      });
      if (widget.body) {
        cursorY += widget.bodySize * 0.35;
        ctx.font = fontFor(widget.bodySize, 400);
        const bodyLines = wrapLines(ctx, widget.body, maxWidth);
        bodyLines.forEach((line) => {
          ctx.fillText(line, alignX, cursorY + widget.bodySize * 0.9);
          cursorY += widget.bodySize * widget.lineHeight;
        });
      }
      ctx.restore();
      continue;
    }

    if (type === 'legend') {
      const w = rect.width;
      const h = rect.height;
      if (widget.shadow) {
        ctx.shadowColor = 'rgba(15,23,42,.20)';
        ctx.shadowBlur = 18;
        ctx.shadowOffsetY = 6;
      }
      ctx.fillStyle = hexToRgba(widget.bg, widget.bgOpacity);
      drawRoundedRect(ctx, 0, 0, w, h, widget.radius);
      ctx.fill();
      ctx.shadowColor = 'transparent';
      ctx.shadowBlur = 0;
      ctx.shadowOffsetY = 0;
      ctx.fillStyle = widget.color;
      ctx.textAlign = 'left';
      let cursorY = widget.padding;
      ctx.font = `700 ${widget.titleSize}px 'Inter', sans-serif`;
      ctx.fillText(widget.title || 'Leyenda', widget.padding, cursorY + widget.titleSize * 0.9);
      cursorY += widget.titleSize * 1.6;
      const entries = activeLegendEntries();
      const rowHeight = widget.itemSize * 1.9;
      ctx.font = `400 ${widget.itemSize}px 'Inter', sans-serif`;
      entries.forEach((entry) => {
        ctx.fillStyle = entry.color;
        drawRoundedRect(ctx, widget.padding, cursorY + 2, 10, 10, 2);
        ctx.fill();
        ctx.fillStyle = widget.color;
        ctx.fillText(
          String(entry.name).slice(0, 40),
          widget.padding + 17,
          cursorY + widget.itemSize * 0.9,
        );
        cursorY += rowHeight;
      });
      if (!entries.length) {
        ctx.fillStyle = '#64748b';
        ctx.fillText('Sin capas activas', widget.padding, cursorY + widget.itemSize * 0.9);
      }
      ctx.restore();
    }
  }
}

async function waitForMapFrame() {
  if (!map) return;
  await new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    map.once('render', finish);
    map.triggerRepaint();
    setTimeout(finish, 1500);
  });
}

function showExportToast(text, error = false) {
  const toast = document.getElementById('exportToast');
  if (!toast) return;
  clearTimeout(toastTimer);
  toast.hidden = !text;
  toast.textContent = text || '';
  toast.classList.toggle('is-error', error);
  if (text) {
    toastTimer = setTimeout(() => { toast.hidden = true; }, 4200);
  }
}

async function exportPng() {
  const status = panel.querySelector('#epStatus');
  const button = panel.querySelector('#epDownload');
  const quick = document.getElementById('exportQuickBtn');
  const setStatus = (text, error = false) => {
    if (status) {
      status.hidden = !text;
      status.textContent = text || '';
      status.classList.toggle('is-error', error);
    }
    showExportToast(text, error);
  };
  if (button) button.disabled = true;
  if (quick) quick.disabled = true;
  setStatus('Generando imagen…');
  try {
    if (!map) throw new Error('Mapa no disponible.');
    if (map.isMoving()) {
      await new Promise((resolve) => map.once('idle', resolve));
    }
    await document.fonts.ready;
    Object.values(state.widgets).forEach((widget) => {
      if (widget.type === 'scale') updateScaleWidget(widget);
      else if (widget.type === 'compass') applyCompassStyle(widget);
    });
    await waitForMapFrame();
    const mapCanvas = canvasFromWebGL(map.getCanvas());
    const mapRect = mapWrap.getBoundingClientRect();
    let resolution = Number(panel.querySelector('#epResolution')?.value || 3);
    if (!Number.isFinite(resolution) || resolution <= 0) resolution = 3;
    const maxArea = 36000000;
    const area = mapRect.width * mapRect.height * resolution * resolution;
    if (area > maxArea) {
      resolution = Math.sqrt(maxArea / (mapRect.width * mapRect.height));
    }

    // 1) Mapa + widgets rasterizados a alta resolución
    const stage = document.createElement('canvas');
    stage.width = Math.max(1, Math.round(mapRect.width * resolution));
    stage.height = Math.max(1, Math.round(mapRect.height * resolution));
    const sctx = stage.getContext('2d');
    sctx.imageSmoothingEnabled = true;
    sctx.imageSmoothingQuality = 'high';
    sctx.drawImage(mapCanvas, 0, 0, stage.width, stage.height);
    sctx.save();
    sctx.scale(resolution, resolution);
    await drawWidgets(sctx, mapRect);
    sctx.restore();

    // 2) Marco tipo mapa: margen blanco + borde
    const margin = Math.max(12, Math.round(18 * resolution));
    const border = Math.max(2, Math.round(2.5 * resolution));
    const radius = Math.round(5 * resolution);
    const out = document.createElement('canvas');
    out.width = stage.width + margin * 2;
    out.height = stage.height + margin * 2;
    const ctx = out.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, out.width, out.height);

    // Sombra suave alrededor del mapa
    ctx.save();
    ctx.shadowColor = 'rgba(15,23,42,.22)';
    ctx.shadowBlur = Math.round(16 * resolution);
    ctx.shadowOffsetY = Math.round(5 * resolution);
    ctx.fillStyle = '#ffffff';
    drawRoundedRect(ctx, margin, margin, stage.width, stage.height, radius);
    ctx.fill();
    ctx.restore();

    // Mapa recortado con esquinas redondeadas
    ctx.save();
    drawRoundedRect(ctx, margin, margin, stage.width, stage.height, radius);
    ctx.clip();
    ctx.drawImage(stage, margin, margin);
    ctx.restore();

    // Borde exterior del mapa
    ctx.strokeStyle = '#122b5a';
    ctx.lineWidth = border;
    drawRoundedRect(
      ctx,
      margin - border / 2,
      margin - border / 2,
      stage.width + border,
      stage.height + border,
      radius + border / 2,
    );
    ctx.stroke();

    // Filete interior claro (efecto de marco)
    const inner = Math.max(1, Math.round(1.2 * resolution));
    ctx.strokeStyle = 'rgba(255,255,255,.8)';
    ctx.lineWidth = inner;
    drawRoundedRect(
      ctx,
      margin + inner / 2,
      margin + inner / 2,
      stage.width - inner,
      stage.height - inner,
      Math.max(0, radius - inner / 2),
    );
    ctx.stroke();

    const blob = await new Promise((resolve) => out.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('No se pudo generar el PNG.');
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    link.href = url;
    link.download = `mapa_geoportal_${stamp}.png`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    setStatus(`Imagen descargada (${out.width}×${out.height} px).`);
    setTimeout(() => setStatus(''), 2600);
  } catch (error) {
    console.error('Error exportando el mapa:', error);
    setStatus(error?.message || 'No se pudo exportar el mapa.', true);
  } finally {
    if (button) button.disabled = false;
    if (quick) quick.disabled = false;
  }
}

function clampAllWidgets() {
  if (!mapWrap) return;
  const rect = mapWrap.getBoundingClientRect();
  const insets = safeInsets(rect);
  Object.values(state.widgets).forEach((widget) => {
    const el = elements[widget.id];
    if (!widget.enabled || !el) return;
    const maxX = Math.max(insets.left, rect.width - insets.right - el.offsetWidth);
    widget.x = clamp(widget.x ?? el.offsetLeft, insets.left, maxX);
    widget.y = clamp(widget.y ?? el.offsetTop, 8, Math.max(8, rect.height - el.offsetHeight));
    el.style.left = `${widget.x}px`;
    el.style.top = `${widget.y}px`;
  });
  saveState();
}

export function initMapExport() {
  map = getMap();
  mapWrap = document.querySelector('.map-wrap');
  if (!map || !mapWrap) return;

  state = loadState();
  buildWidgetDom();
  buildPanelDom();
  applyAllStyles();
  bindPanelEvents();
  bindMapDrop();
  layerEl.addEventListener('click', (event) => {
    const lockBtn = event.target.closest('[data-lock]');
    if (lockBtn) {
      const id = lockBtn.dataset.lock;
      const widget = state.widgets[id];
      if (!widget) return;
      widget.locked = !widget.locked;
      applyWidgetLock(id);
      selectWidget(id);
      revealPanel();
      saveState();
      return;
    }
    const button = event.target.closest('[data-remove]');
    if (!button) return;
    const id = button.dataset.remove;
    if (!state.widgets[id]) return;
    removeWidget(id);
  });

  const button = document.getElementById('exportMapBtn');
  button?.addEventListener('click', () => {
    const active = document.querySelector('.app')?.classList.contains('export-mode');
    if (active) closeEditor();
    else openEditor();
  });

  document.getElementById('exportQuickBtn')
    ?.addEventListener('click', exportPng);

  map.on('click', () => {
    if (layerEl && !layerEl.hidden) selectWidget(null);
  });

  map.on('zoom', () => {
    updateZoomUi();
    Object.values(state.widgets).forEach((widget) => {
      if (widget.type === 'compass') applyCompassStyle(widget);
      else if (widget.type === 'scale') updateScaleWidget(widget);
    });
  });
  map.on('rotate', () => {
    Object.values(state.widgets)
      .filter((widget) => widget.type === 'compass')
      .forEach(applyCompassStyle);
  });
  map.on('moveend', () => {
    Object.values(state.widgets)
      .filter((widget) => widget.type === 'scale')
      .forEach(updateScaleWidget);
  });
  window.addEventListener('resize', () => {
    if (layerEl && !layerEl.hidden) clampAllWidgets();
  });
  // Refrescar la leyenda cuando se enciende/apaga una capa.
  document.getElementById('sidebar')?.addEventListener('click', () => {
    if (!layerEl || layerEl.hidden) return;
    setTimeout(() => {
      Object.values(state.widgets)
        .filter((widget) => widget.type === 'legend')
        .forEach(applyLegendStyle);
    }, 0);
  });
}
