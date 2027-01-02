import { LOCAL_THEME_STORAGE_KEY } from '../app/config.js';

export const THEMES = Object.freeze({
  LIGHT: 'light',
  DARK: 'dark',
});

const CANVAS_THEMES = Object.freeze({
  light: Object.freeze({
    background: '#f6f7f9',
    gridMinor: '#d2d8e2',
    gridMajor: '#b4becd',
    originCrosshair: 'rgba(37, 99, 235, 0.28)',
    selection: '#2563eb',
    hover: 'rgba(37, 99, 235, 0.55)',
    eraserHover: '#dc2626',
    marqueeFill: 'rgba(37, 99, 235, 0.08)',
    multiSelectOutline: 'rgba(37, 99, 235, 0.4)',
    lockedOutline: '#64748b',
    handleFill: '#ffffff',
    snapRing: 'rgba(37, 99, 235, 0.45)',
    quickCreateBg: 'rgba(255, 255, 255, 0.96)',
    quickCreateBorder: 'rgba(37, 99, 235, 0.52)',
    alignmentGuide: '#2563eb',
    shapeLabel: '#0f172a',
    defaultInk: '#111827',
    defaultStickyFill: '#fef3c7',
    stickyText: '#1f2937',
    stickyShadow: 'rgba(17, 24, 39, 0.12)',
    stickyBorder: 'rgba(17, 24, 39, 0.12)',
    stickyFold: 'rgba(17, 24, 39, 0.08)',
    imageBorder: 'rgba(17, 24, 39, 0.14)',
    imagePlaceholderBg: '#eef2f6',
    imagePlaceholderStroke: '#94a3b8',
    frameDefaultStroke: '#64748b',
    frameDefaultFill: 'rgba(255, 255, 255, 0.42)',
    cursorStroke: '#ffffff',
    lockBadgeBg: '#334155',
    lockBadgeFg: '#ffffff',
    minimapBg: '#f8fafc',
    minimapFrameStroke: 'rgba(100, 116, 139, 0.7)',
    minimapFallbackFill: '#475569',
    minimapViewportFill: 'rgba(37, 99, 235, 0.12)',
    minimapViewportStroke: '#2563eb',
  }),
  dark: Object.freeze({
    background: '#0f172a',
    gridMinor: '#1e293b',
    gridMajor: '#334155',
    originCrosshair: 'rgba(96, 165, 250, 0.35)',
    selection: '#60a5fa',
    hover: 'rgba(96, 165, 250, 0.65)',
    eraserHover: '#f87171',
    marqueeFill: 'rgba(96, 165, 250, 0.14)',
    multiSelectOutline: 'rgba(96, 165, 250, 0.48)',
    lockedOutline: '#94a3b8',
    handleFill: '#0f172a',
    snapRing: 'rgba(96, 165, 250, 0.45)',
    quickCreateBg: 'rgba(30, 41, 59, 0.96)',
    quickCreateBorder: 'rgba(96, 165, 250, 0.62)',
    alignmentGuide: '#60a5fa',
    shapeLabel: '#f1f5f9',
    defaultInk: '#f1f5f9',
    defaultStickyFill: '#4a3412',
    stickyText: '#f8fafc',
    stickyShadow: 'rgba(0, 0, 0, 0.42)',
    stickyBorder: 'rgba(248, 250, 252, 0.16)',
    stickyFold: 'rgba(248, 250, 252, 0.14)',
    imageBorder: 'rgba(248, 250, 252, 0.18)',
    imagePlaceholderBg: '#1e293b',
    imagePlaceholderStroke: '#64748b',
    frameDefaultStroke: '#94a3b8',
    frameDefaultFill: 'rgba(30, 41, 59, 0.46)',
    cursorStroke: '#0f172a',
    lockBadgeBg: '#475569',
    lockBadgeFg: '#f8fafc',
    minimapBg: '#0b1120',
    minimapFrameStroke: 'rgba(148, 163, 184, 0.6)',
    minimapFallbackFill: '#94a3b8',
    minimapViewportFill: 'rgba(96, 165, 250, 0.18)',
    minimapViewportStroke: '#60a5fa',
  }),
});

const DARK_STROKE_MAP = Object.freeze({
  '#000': '#f8fafc',
  '#000000': '#f8fafc',
  '#111827': '#f1f5f9',
  '#1e1e1e': '#f1f5f9',
  '#0f172a': '#f1f5f9',
  '#1e293b': '#e2e8f0',
  '#334155': '#cbd5e1',
  '#475569': '#cbd5e1',
  '#4b5563': '#cbd5e1',
  '#64748b': '#94a3b8',
  '#6b7280': '#94a3b8',
  '#2563eb': '#60a5fa',
  '#1d4ed8': '#60a5fa',
  '#059669': '#34d399',
  '#d97706': '#fbbf24',
  '#dc2626': '#f87171',
  '#7c3aed': '#a78bfa',
  '#0891b2': '#22d3ee',
  '#be123c': '#fb7185',
  '#4f46e5': '#818cf8',
});

const DARK_FILL_MAP = Object.freeze({
  '#fff': '#1e293b',
  '#ffffff': '#1e293b',
  '#f8fafc': '#1e293b',
  '#f6f7f9': '#1e293b',
  '#f1f3f6': '#1e293b',
  '#f1f5f9': '#1e293b',
  '#e2e8f0': '#334155',
  '#cbd5e1': '#334155',
  '#dbeafe': '#1e3a5f',
  '#d1fae5': '#134e3a',
  '#dcfce7': '#134e3a',
  '#fef3c7': '#4a3412',
  '#fee2e2': '#522129',
  '#ede9fe': '#33255c',
  '#f3e8ff': '#33255c',
  '#ffedd5': '#522c16',
});

const DARK_STICKY_MAP = Object.freeze({
  '#fff': '#334155',
  '#ffffff': '#334155',
  '#f8fafc': '#334155',
  '#fef3c7': '#4a3412',
  '#d1fae5': '#134e3a',
  '#dcfce7': '#134e3a',
  '#dbeafe': '#1e3a5f',
  '#fee2e2': '#522129',
  '#ede9fe': '#33255c',
  '#f3e8ff': '#33255c',
  '#ffedd5': '#522c16',
});

export function normalizeTheme(value) {
  return value === THEMES.DARK ? THEMES.DARK : THEMES.LIGHT;
}

export function getStoredThemePreference(storage = typeof window !== 'undefined' ? window.localStorage : null) {
  if (!storage || typeof storage.getItem !== 'function') {
    return null;
  }
  try {
    const raw = storage.getItem(LOCAL_THEME_STORAGE_KEY);
    if (raw === THEMES.DARK || raw === THEMES.LIGHT) {
      return raw;
    }
  } catch {
    // Ignore storage errors in restricted contexts.
  }
  return null;
}

export function resolveInitialTheme({
  storage = typeof window !== 'undefined' ? window.localStorage : null,
  matchMedia = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia.bind(window)
    : null,
} = {}) {
  const stored = getStoredThemePreference(storage);
  if (stored) {
    return stored;
  }
  try {
    if (matchMedia && matchMedia('(prefers-color-scheme: dark)')?.matches) {
      return THEMES.DARK;
    }
  } catch {
    // Ignore matchMedia errors in restricted contexts.
  }
  return THEMES.LIGHT;
}

export function persistThemePreference(
  theme,
  storage = typeof window !== 'undefined' ? window.localStorage : null,
) {
  const normalized = normalizeTheme(theme);
  if (!storage || typeof storage.setItem !== 'function') {
    return normalized;
  }
  try {
    storage.setItem(LOCAL_THEME_STORAGE_KEY, normalized);
  } catch {
    // Ignore storage quota or privacy errors.
  }
  return normalized;
}

export function applyThemeToDocument(theme, doc = typeof document !== 'undefined' ? document : null) {
  const normalized = normalizeTheme(theme);
  if (doc?.documentElement?.dataset) {
    doc.documentElement.dataset.theme = normalized;
  }
  return normalized;
}

export function getCanvasThemeColors(theme = THEMES.LIGHT) {
  return normalizeTheme(theme) === THEMES.DARK ? CANVAS_THEMES.dark : CANVAS_THEMES.light;
}

function parseColorComponents(color) {
  if (typeof color !== 'string') {
    return null;
  }
  const trimmed = color.trim().toLowerCase();
  const hexMatch = trimmed.match(/^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/);
  if (hexMatch) {
    const hex = hexMatch[1];
    if (hex.length === 3 || hex.length === 4) {
      const a = hex.length === 4 ? parseInt(hex[3] + hex[3], 16) / 255 : 1;
      return {
        r: parseInt(hex[0] + hex[0], 16),
        g: parseInt(hex[1] + hex[1], 16),
        b: parseInt(hex[2] + hex[2], 16),
        a,
      };
    }
    const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
    return {
      r: parseInt(hex.slice(0, 2), 16),
      g: parseInt(hex.slice(2, 4), 16),
      b: parseInt(hex.slice(4, 6), 16),
      a,
    };
  }

  const rgbMatch = trimmed.match(
    /^rgba?\(\s*(\d{1,3})\s*[\s,]\s*(\d{1,3})\s*[\s,]\s*(\d{1,3})(?:\s*[,/]\s*(0|1(?:\.0+)?|0?\.\d+|\.\d+))?\s*\)$/,
  );
  if (rgbMatch) {
    return {
      r: Math.min(255, Number(rgbMatch[1])),
      g: Math.min(255, Number(rgbMatch[2])),
      b: Math.min(255, Number(rgbMatch[3])),
      a: rgbMatch[4] === undefined ? 1 : Math.max(0, Math.min(1, Number(rgbMatch[4]))),
    };
  }
  return null;
}

function relativeLuminance({ r, g, b }) {
  const linearize = (v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linearize(r) + 0.7152 * linearize(g) + 0.0722 * linearize(b);
}

function rgbToHsl({ r, g, b }) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) {
    return { h: 0, s: 0, l };
  }
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h;
  switch (max) {
    case rn:
      h = (gn - bn) / d + (gn < bn ? 6 : 0);
      break;
    case gn:
      h = (bn - rn) / d + 2;
      break;
    default:
      h = (rn - gn) / d + 4;
      break;
  }
  return { h: h / 6, s, l };
}

function hslToRgb(h, s, l) {
  if (s === 0) {
    const v = Math.round(l * 255);
    return { r: v, g: v, b: v };
  }
  const hue2rgb = (p, q, t) => {
    let tn = t;
    if (tn < 0) tn += 1;
    if (tn > 1) tn -= 1;
    if (tn < 1 / 6) return p + (q - p) * 6 * tn;
    if (tn < 1 / 2) return q;
    if (tn < 2 / 3) return p + (q - p) * (2 / 3 - tn) * 6;
    return p;
  };
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return {
    r: Math.round(hue2rgb(p, q, h + 1 / 3) * 255),
    g: Math.round(hue2rgb(p, q, h) * 255),
    b: Math.round(hue2rgb(p, q, h - 1 / 3) * 255),
  };
}

function formatRgbOrHex({ r, g, b }, alpha = 1) {
  const clampByte = (v) => Math.max(0, Math.min(255, Math.round(v)));
  const cr = clampByte(r);
  const cg = clampByte(g);
  const cb = clampByte(b);
  if (alpha < 1) {
    return `rgba(${cr}, ${cg}, ${cb}, ${Number(alpha.toFixed(2))})`;
  }
  return `#${[cr, cg, cb].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

/**
 * Pure render-time color mapper for non-destructive Light/Dark mode rendering.
 * Never mutates CRDT document colors; in light mode, returns the input color unchanged.
 */
export function mapColorForTheme(color, theme = THEMES.LIGHT, role = 'stroke') {
  if (typeof color !== 'string' || color.length === 0) {
    return color;
  }
  if (normalizeTheme(theme) !== THEMES.DARK) {
    return color;
  }

  const trimmed = color.trim();
  const lower = trimmed.toLowerCase();
  if (lower === 'transparent' || lower === 'none') {
    return lower;
  }

  if (role === 'stickyFill' && DARK_STICKY_MAP[lower]) {
    return DARK_STICKY_MAP[lower];
  }
  if ((role === 'fill' || role === 'frameFill') && DARK_FILL_MAP[lower]) {
    return DARK_FILL_MAP[lower];
  }
  if ((role === 'stroke' || role === 'text') && DARK_STROKE_MAP[lower]) {
    return DARK_STROKE_MAP[lower];
  }

  const comps = parseColorComponents(lower);
  if (!comps) {
    return color;
  }

  const lum = relativeLuminance(comps);
  const { h, s, l } = rgbToHsl(comps);

  if (role === 'fill' || role === 'stickyFill' || role === 'frameFill') {
    if (lum > 0.55) {
      const targetL = role === 'frameFill' ? 0.2 : Math.max(0.18, Math.min(0.28, 0.96 - l));
      const targetS = s > 0.65 ? 0.52 : s;
      const rgb = hslToRgb(h, targetS, targetL);
      return formatRgbOrHex(rgb, comps.a);
    }
    return color;
  }

  // Stroke or text ink on dark canvas (#0f172a)
  if (lum < 0.16) {
    const targetL = Math.max(0.78, Math.min(0.95, 0.95 - l * 0.45));
    const rgb = hslToRgb(h, Math.min(s, 0.35), targetL);
    return formatRgbOrHex(rgb, comps.a);
  }
  if (lum < 0.42) {
    const targetL = Math.max(0.66, l + 0.22);
    const rgb = hslToRgb(h, Math.min(0.92, s), targetL);
    return formatRgbOrHex(rgb, comps.a);
  }
  return color;
}

/**
 * Selects a high-contrast foreground text color for labels rendered over a shape or sticky fill.
 * Composites semi-transparent fills over the active theme canvas background first.
 */
export function getContrastTextColor(fillColor, theme = THEMES.LIGHT, fallbackColor = null) {
  const palette = getCanvasThemeColors(theme);
  const fallback = fallbackColor || palette.shapeLabel;
  if (typeof fillColor !== 'string') {
    return fallback;
  }
  const lower = fillColor.trim().toLowerCase();
  if (!lower || lower === 'transparent' || lower === 'none') {
    return fallback;
  }
  const fg = parseColorComponents(lower);
  const bg = parseColorComponents(palette.background);
  if (!fg || !bg) {
    return fallback;
  }
  const alpha = Math.max(0, Math.min(1, fg.a));
  const composited = {
    r: fg.r * alpha + bg.r * (1 - alpha),
    g: fg.g * alpha + bg.g * (1 - alpha),
    b: fg.b * alpha + bg.b * (1 - alpha),
  };
  return relativeLuminance(composited) > 0.36 ? '#0f172a' : '#f8fafc';
}
