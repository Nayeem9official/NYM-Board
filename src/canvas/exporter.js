import { createDocumentEnvelope } from '../objects/document-schema.js';
import {
  getObjectBounds,
  getObjectLocalBounds,
  getSelectionBounds,
  getStickyTextInset,
  getDiamondVertices,
  getShapeLabelBox,
  computeConnectorPath,
  getConnectorEndTangent,
} from '../objects/object-geometry.js';
import { renderObject } from './object-renderer.js';
import { imageCache } from './image-cache.js';
import {
  getCanvasThemeColors,
  getContrastTextColor,
  mapColorForTheme,
  normalizeTheme,
} from './theme-palette.js';
import { createId } from '../utils/ids.js';
import {
  ALLOWED_IMAGE_MIME_TYPES,
  isValidColor,
  isValidImageBase64,
  safeJsonParse,
  sanitizeBoardObject,
  sanitizeBoardTitle,
  validateBoardObject,
} from '../utils/validation.js';
import { SCHEMA_VERSION } from '../app/config.js';

const MAX_IMPORT_BYTES = 5 * 1024 * 1024;
const MAX_SVG_IMPORT_BYTES = 12 * 1024 * 1024;
const MAX_IMPORT_OBJECTS = 10000;
const MAX_EXPORT_DIMENSION_PX = 8192;
const EXPORT_PADDING = 48;
const EXPORT_GRID_STEP = 24;
const EXPORT_GRID_MAJOR = 120;
const SVG_FONT_STACK = 'Inter, -apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif';
const ALLOWED_IMAGE_MIME_SET = new Set(ALLOWED_IMAGE_MIME_TYPES);

function sanitizeFilename(name) {
  return String(name || 'nym-board')
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'nym-board';
}

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function roundNum(value) {
  return Number.isFinite(value) ? Number(value.toFixed(2)) : 0;
}

function safeExportColor(color, fallback = '#111827') {
  return isValidColor(color) ? color : fallback;
}

function resolveBackgroundMode(options = {}) {
  if (options.background === 'transparent' || options.backgroundColor === 'transparent') {
    return 'transparent';
  }
  if (options.background === 'grid') {
    return 'grid';
  }
  return 'solid';
}

export function resolveExportObjects(docStore, options = {}) {
  const allObjects = Array.isArray(options.objectsOverride)
    ? options.objectsOverride
    : docStore.getAllObjects();
  const selectedIds = Array.isArray(options.selectedIds) ? options.selectedIds : [];
  const useSelection =
    options.selectionOnly === true ||
    (options.selectionOnly !== false && selectedIds.length > 0);
  if (useSelection && selectedIds.length > 0) {
    const idSet = new Set(selectedIds);
    const selected = allObjects.filter((obj) => obj && idSet.has(obj.id));
    if (selected.length > 0) {
      return { objects: selected, selectionOnly: true };
    }
  }
  return { objects: allObjects, selectionOnly: false };
}

function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function getExportLayout(objects, padding = EXPORT_PADDING) {
  const bounds =
    getSelectionBounds(objects) || {
      minX: 0,
      minY: 0,
      maxX: 800,
      maxY: 500,
      width: 800,
      height: 500,
    };

  const logicalWidth = Math.max(120, Math.ceil(bounds.width + padding * 2));
  const logicalHeight = Math.max(120, Math.ceil(bounds.height + padding * 2));
  return { bounds, logicalWidth, logicalHeight };
}

function drawCanvasDotGrid(ctx, logicalWidth, logicalHeight, originX, originY, palette) {
  const startX = Math.floor(originX / EXPORT_GRID_STEP) * EXPORT_GRID_STEP;
  const endX = Math.ceil((originX + logicalWidth) / EXPORT_GRID_STEP) * EXPORT_GRID_STEP;
  const startY = Math.floor(originY / EXPORT_GRID_STEP) * EXPORT_GRID_STEP;
  const endY = Math.ceil((originY + logicalHeight) / EXPORT_GRID_STEP) * EXPORT_GRID_STEP;

  ctx.fillStyle = palette.gridMinor;
  ctx.beginPath();
  for (let x = startX; x <= endX; x += EXPORT_GRID_STEP) {
    if (Math.abs(x % EXPORT_GRID_MAJOR) < 0.001) continue;
    for (let y = startY; y <= endY; y += EXPORT_GRID_STEP) {
      if (Math.abs(y % EXPORT_GRID_MAJOR) < 0.001) continue;
      const sx = x - originX;
      const sy = y - originY;
      ctx.moveTo(sx + 1.1, sy);
      ctx.arc(sx, sy, 1.1, 0, Math.PI * 2);
    }
  }
  ctx.fill();

  ctx.fillStyle = palette.gridMajor;
  ctx.beginPath();
  for (let x = startX; x <= endX; x += EXPORT_GRID_STEP) {
    for (let y = startY; y <= endY; y += EXPORT_GRID_STEP) {
      const isMajorX = Math.abs(x % EXPORT_GRID_MAJOR) < 0.001;
      const isMajorY = Math.abs(y % EXPORT_GRID_MAJOR) < 0.001;
      if (!isMajorX && !isMajorY) continue;
      const sx = x - originX;
      const sy = y - originY;
      ctx.moveTo(sx + 1.5, sy);
      ctx.arc(sx, sy, 1.5, 0, Math.PI * 2);
    }
  }
  ctx.fill();
}

function wrapTextForSvg(text, maxWidth, fontSize, { breakWords = false } = {}) {
  const approxCharWidth = Math.max(4, fontSize * 0.56);
  const maxChars = Math.max(2, Math.floor(maxWidth / approxCharWidth));
  const paragraphs = String(text || '').split('\n');
  const lines = [];

  for (const para of paragraphs) {
    if (!para) {
      lines.push('');
      continue;
    }
    const words = para.split(' ');
    let current = '';
    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (candidate.length <= maxChars || (!breakWords && !current)) {
        current = candidate;
      } else if (breakWords && word.length > maxChars) {
        if (current) {
          lines.push(current);
          current = '';
        }
        for (let i = 0; i < word.length; i += maxChars) {
          const part = word.slice(i, i + maxChars);
          if (i + maxChars < word.length) {
            lines.push(part);
          } else {
            current = part;
          }
        }
      } else {
        if (current) {
          lines.push(current);
        }
        current = word;
      }
    }
    lines.push(current);
  }
  return lines;
}

function renderShapeLabelSvg(obj, b, index, theme, palette, effectiveFill = null) {
  const raw = typeof obj.text === 'string' ? obj.text : '';
  if (!raw.trim()) {
    return '';
  }
  const box = getShapeLabelBox(obj, b);
  const fontSize = Math.max(10, Math.min(48, Number(obj.fontSize) || 15));
  const lineHeight = fontSize * 1.28;
  const clipId = `nym-shape-clip-${index}`;
  const labelFill =
    effectiveFill && effectiveFill !== 'none' && effectiveFill !== 'transparent'
      ? getContrastTextColor(effectiveFill, theme, palette.shapeLabel)
      : palette.shapeLabel;
  const lines = wrapTextForSvg(raw, box.width, fontSize, { breakWords: true });
  const totalHeight = lines.length * lineHeight;
  const startY =
    totalHeight > box.height
      ? box.minY + lineHeight / 2
      : box.cy - totalHeight / 2 + lineHeight / 2;
  const tspans = lines
    .map(
      (line, idx) =>
        `<tspan x="${roundNum(box.cx)}" y="${roundNum(startY + idx * lineHeight)}">${escapeXml(line)}</tspan>`,
    )
    .join('');

  return [
    `<defs><clipPath id="${clipId}"><rect x="${roundNum(box.minX)}" y="${roundNum(box.minY)}" width="${roundNum(box.width)}" height="${roundNum(box.height)}" /></clipPath></defs>`,
    `<text clip-path="url(#${clipId})" font-family="${SVG_FONT_STACK}" font-size="${roundNum(fontSize)}" font-weight="500" fill="${labelFill}" text-anchor="middle" dominant-baseline="central">${tspans}</text>`,
  ].join('');
}

function renderObjectToSvg(obj, index, theme, palette) {
  if (!obj) return '';
  const opacity = Number.isFinite(obj.opacity) ? Math.max(0, Math.min(1, obj.opacity)) : 1;
  const rotationDeg = obj.rotation ? roundNum((obj.rotation * 180) / Math.PI) : 0;
  const b = getObjectLocalBounds(obj);
  const attrs = [];
  if (opacity < 1) {
    attrs.push(`opacity="${roundNum(opacity)}"`);
  }
  if (rotationDeg) {
    attrs.push(`transform="rotate(${rotationDeg} ${roundNum(b.cx)} ${roundNum(b.cy)})"`);
  }

  let body = '';
  switch (obj.type) {
    case 'pen': {
      const pts = obj.points || [];
      if (pts.length === 0) return '';
      const stroke = mapColorForTheme(safeExportColor(obj.strokeColor, '#111827'), theme, 'stroke');
      const sw = Math.max(1, obj.strokeWidth || 2);
      if (pts.length === 1) {
        body = `<circle cx="${roundNum(obj.x + pts[0].x)}" cy="${roundNum(obj.y + pts[0].y)}" r="${roundNum(sw / 2)}" fill="${stroke}" />`;
      } else {
        let d = `M ${roundNum(obj.x + pts[0].x)} ${roundNum(obj.y + pts[0].y)}`;
        for (let i = 1; i < pts.length - 1; i += 1) {
          const midX = (pts[i].x + pts[i + 1].x) / 2;
          const midY = (pts[i].y + pts[i + 1].y) / 2;
          d += ` Q ${roundNum(obj.x + pts[i].x)} ${roundNum(obj.y + pts[i].y)} ${roundNum(obj.x + midX)} ${roundNum(obj.y + midY)}`;
        }
        const last = pts[pts.length - 1];
        d += ` L ${roundNum(obj.x + last.x)} ${roundNum(obj.y + last.y)}`;
        body = `<path d="${d}" fill="none" stroke="${stroke}" stroke-width="${roundNum(sw)}" stroke-linecap="round" stroke-linejoin="round" />`;
      }
      break;
    }
    case 'rect': {
      const fill =
        obj.fillColor && obj.fillColor !== 'transparent'
          ? mapColorForTheme(safeExportColor(obj.fillColor, 'none'), theme, 'fill')
          : 'none';
      const sw = obj.strokeWidth ?? 2;
      const stroke =
        sw > 0 && obj.strokeColor !== 'transparent'
          ? mapColorForTheme(safeExportColor(obj.strokeColor, '#111827'), theme, 'stroke')
          : 'none';
      body = `<rect x="${roundNum(b.minX)}" y="${roundNum(b.minY)}" width="${roundNum(b.width)}" height="${roundNum(b.height)}" rx="4" ry="4" fill="${fill}" stroke="${stroke}" stroke-width="${roundNum(sw)}" />${renderShapeLabelSvg(obj, b, index, theme, palette, fill)}`;
      break;
    }
    case 'ellipse': {
      const fill =
        obj.fillColor && obj.fillColor !== 'transparent'
          ? mapColorForTheme(safeExportColor(obj.fillColor, 'none'), theme, 'fill')
          : 'none';
      const sw = obj.strokeWidth ?? 2;
      const stroke =
        sw > 0 && obj.strokeColor !== 'transparent'
          ? mapColorForTheme(safeExportColor(obj.strokeColor, '#111827'), theme, 'stroke')
          : 'none';
      body = `<ellipse cx="${roundNum(b.cx)}" cy="${roundNum(b.cy)}" rx="${roundNum(Math.max(0.5, b.width / 2))}" ry="${roundNum(Math.max(0.5, b.height / 2))}" fill="${fill}" stroke="${stroke}" stroke-width="${roundNum(sw)}" />${renderShapeLabelSvg(obj, b, index, theme, palette, fill)}`;
      break;
    }
    case 'diamond': {
      const fill =
        obj.fillColor && obj.fillColor !== 'transparent'
          ? mapColorForTheme(safeExportColor(obj.fillColor, 'none'), theme, 'fill')
          : 'none';
      const sw = obj.strokeWidth ?? 2;
      const stroke =
        sw > 0 && obj.strokeColor !== 'transparent'
          ? mapColorForTheme(safeExportColor(obj.strokeColor, '#111827'), theme, 'stroke')
          : 'none';
      const ptsAttr = getDiamondVertices(b)
        .map((v) => `${roundNum(v.x)},${roundNum(v.y)}`)
        .join(' ');
      body = `<polygon points="${ptsAttr}" fill="${fill}" stroke="${stroke}" stroke-width="${roundNum(sw)}" stroke-linejoin="round" />${renderShapeLabelSvg(obj, b, index, theme, palette, fill)}`;
      break;
    }
    case 'line':
    case 'arrow': {
      const sw = Math.max(1, obj.strokeWidth ?? 2);
      const stroke = mapColorForTheme(safeExportColor(obj.strokeColor, '#111827'), theme, 'stroke');
      const path = computeConnectorPath(obj);
      if (path.routing === 'curved') {
        const d = `M ${roundNum(path.start.x)} ${roundNum(path.start.y)} C ${roundNum(path.cp1.x)} ${roundNum(path.cp1.y)}, ${roundNum(path.cp2.x)} ${roundNum(path.cp2.y)}, ${roundNum(path.end.x)} ${roundNum(path.end.y)}`;
        body = `<path d="${d}" fill="none" stroke="${stroke}" stroke-width="${roundNum(sw)}" stroke-linecap="round" stroke-linejoin="round" />`;
      } else if (path.routing === 'elbow') {
        const ptsAttr = path.points.map((pt) => `${roundNum(pt.x)},${roundNum(pt.y)}`).join(' ');
        body = `<polyline points="${ptsAttr}" fill="none" stroke="${stroke}" stroke-width="${roundNum(sw)}" stroke-linecap="round" stroke-linejoin="round" />`;
      } else {
        body = `<line x1="${roundNum(obj.x)}" y1="${roundNum(obj.y)}" x2="${roundNum(obj.x2)}" y2="${roundNum(obj.y2)}" stroke="${stroke}" stroke-width="${roundNum(sw)}" stroke-linecap="round" />`;
      }
      if (obj.type === 'arrow') {
        const tangent = getConnectorEndTangent(path);
        const angle = Math.atan2(tangent.y, tangent.x);
        const headLen = Math.max(10, sw * 3.8);
        const x1 = obj.x2 - headLen * Math.cos(angle - Math.PI / 6);
        const y1 = obj.y2 - headLen * Math.sin(angle - Math.PI / 6);
        const x2 = obj.x2 - headLen * Math.cos(angle + Math.PI / 6);
        const y2 = obj.y2 - headLen * Math.sin(angle + Math.PI / 6);
        body += `<polygon points="${roundNum(obj.x2)},${roundNum(obj.y2)} ${roundNum(x1)},${roundNum(y1)} ${roundNum(x2)},${roundNum(y2)}" fill="${stroke}" />`;
      }
      break;
    }
    case 'text': {
      const fontSize = obj.fontSize || 18;
      const lineHeight = fontSize * 1.35;
      const fill = mapColorForTheme(safeExportColor(obj.strokeColor, '#111827'), theme, 'text');
      const lines = String(obj.text || '').split('\n');
      const tspans = lines
        .map(
          (line, idx) =>
            `<tspan x="${roundNum(obj.x)}" y="${roundNum(obj.y + idx * lineHeight)}">${escapeXml(line)}</tspan>`,
        )
        .join('');
      body = `<text font-family="${SVG_FONT_STACK}" font-size="${roundNum(fontSize)}" font-weight="500" fill="${fill}" dominant-baseline="text-before-edge">${tspans}</text>`;
      break;
    }
    case 'sticky': {
      const pad = getStickyTextInset();
      const fill =
        obj.fillColor && obj.fillColor !== 'transparent'
          ? mapColorForTheme(safeExportColor(obj.fillColor, '#fef3c7'), theme, 'stickyFill')
          : palette.defaultStickyFill;
      const fold = Math.min(14, b.width * 0.12, b.height * 0.12);
      const fontSize = obj.fontSize || 15;
      const lineHeight = fontSize * 1.38;
      const clipId = `nym-sticky-clip-${index}`;
      const lines = wrapTextForSvg(obj.text || '', Math.max(10, b.width - pad * 2), fontSize);
      const tspans = lines
        .map(
          (line, idx) =>
            `<tspan x="${roundNum(b.minX + pad)}" y="${roundNum(b.minY + pad + idx * lineHeight)}">${escapeXml(line)}</tspan>`,
        )
        .join('');

      const stickyTextFill = getContrastTextColor(fill, theme, palette.stickyText);
      body = [
        `<defs><clipPath id="${clipId}"><rect x="${roundNum(b.minX + pad)}" y="${roundNum(b.minY + pad)}" width="${roundNum(Math.max(0, b.width - pad * 2))}" height="${roundNum(Math.max(0, b.height - pad * 2))}" /></clipPath></defs>`,
        `<rect x="${roundNum(b.minX)}" y="${roundNum(b.minY)}" width="${roundNum(b.width)}" height="${roundNum(b.height)}" rx="6" ry="6" fill="${fill}" stroke="${palette.stickyBorder}" stroke-width="1" />`,
        `<polygon points="${roundNum(b.maxX - fold)},${roundNum(b.maxY)} ${roundNum(b.maxX)},${roundNum(b.maxY - fold)} ${roundNum(b.maxX - fold)},${roundNum(b.maxY - fold)}" fill="${palette.stickyFold}" />`,
        `<text clip-path="url(#${clipId})" font-family="${SVG_FONT_STACK}" font-size="${roundNum(fontSize)}" font-weight="500" fill="${stickyTextFill}" dominant-baseline="text-before-edge">${tspans}</text>`,
      ].join('');
      break;
    }
    case 'image': {
      const inlineData = isValidImageBase64(obj.imageData)
        ? obj.imageData
        : obj.assetHash
          ? imageCache.getAssetBase64(obj.assetHash)
          : null;
      if (!ALLOWED_IMAGE_MIME_SET.has(obj.mimeType) || !inlineData || !isValidImageBase64(inlineData)) {
        return '';
      }
      const clipId = `nym-img-clip-${index}`;
      const href = `data:${obj.mimeType};base64,${inlineData}`;
      body = [
        `<defs><clipPath id="${clipId}"><rect x="${roundNum(b.minX)}" y="${roundNum(b.minY)}" width="${roundNum(b.width)}" height="${roundNum(b.height)}" rx="4" ry="4" /></clipPath></defs>`,
        `<image x="${roundNum(b.minX)}" y="${roundNum(b.minY)}" width="${roundNum(b.width)}" height="${roundNum(b.height)}" preserveAspectRatio="none" clip-path="url(#${clipId})" href="${href}" />`,
        `<rect x="${roundNum(b.minX)}" y="${roundNum(b.minY)}" width="${roundNum(b.width)}" height="${roundNum(b.height)}" rx="4" ry="4" fill="none" stroke="${palette.imageBorder}" stroke-width="1" />`,
      ].join('');
      break;
    }
    case 'frame': {
      const rawStroke = obj.strokeColor && obj.strokeColor !== 'transparent' ? safeExportColor(obj.strokeColor, '#64748b') : null;
      const stroke = rawStroke ? mapColorForTheme(rawStroke, theme, 'stroke') : palette.frameDefaultStroke;
      const rawFill = obj.fillColor && obj.fillColor !== 'transparent' ? safeExportColor(obj.fillColor, 'rgba(255,255,255,0.42)') : null;
      const fill = rawFill ? mapColorForTheme(rawFill, theme, 'frameFill') : palette.frameDefaultFill;
      const sw = Math.max(1, obj.strokeWidth || 1.5);
      const label = escapeXml(String(obj.label || 'Section').trim() || 'Section');
      body = [
        `<rect x="${roundNum(b.minX)}" y="${roundNum(b.minY)}" width="${roundNum(b.width)}" height="${roundNum(b.height)}" rx="10" ry="10" fill="${fill}" stroke="${stroke}" stroke-width="${roundNum(sw)}" stroke-dasharray="6 4" />`,
        `<text x="${roundNum(b.minX + 4)}" y="${roundNum(b.minY - 6)}" font-family="${SVG_FONT_STACK}" font-size="12" font-weight="600" fill="${stroke}">${label}</text>`,
      ].join('');
      break;
    }
    default:
      return '';
  }

  return attrs.length > 0 ? `<g ${attrs.join(' ')}>${body}</g>` : body;
}

export function exportDocumentToJson(docStore) {
  const envelope = createDocumentEnvelope({
    roomId: docStore.roomId,
    title: docStore.getTitle(),
    objects: docStore.getAllObjects(),
  });
  return JSON.stringify(envelope, null, 2);
}

export function downloadDocumentJson(docStore) {
  const json = exportDocumentToJson(docStore);
  const blob = new Blob([json], { type: 'application/json' });
  const filename = `${sanitizeFilename(docStore.getTitle())}.nym.json`;
  triggerDownload(blob, filename);
}

export function exportDocumentToSvg(docStore, options = {}) {
  const theme = normalizeTheme(options.theme);
  const palette = getCanvasThemeColors(theme);
  const { objects } = resolveExportObjects(docStore, options);
  const padding = options.padding ?? EXPORT_PADDING;
  const backgroundMode = resolveBackgroundMode(options);
  const backgroundColor =
    isValidColor(options.backgroundColor) && options.backgroundColor !== 'transparent'
      ? options.backgroundColor
      : palette.background;

  const { bounds, logicalWidth, logicalHeight } = getExportLayout(objects, padding);
  const translateX = roundNum(padding - bounds.minX);
  const translateY = roundNum(padding - bounds.minY);
  const safeTitle = escapeXml(sanitizeBoardTitle(docStore.getTitle(), 'NYM Board'));

  const defs = [];
  const bgLayers = [];
  if (backgroundMode === 'solid' || backgroundMode === 'grid') {
    bgLayers.push(`<rect width="${logicalWidth}" height="${logicalHeight}" fill="${backgroundColor}" />`);
  }
  if (backgroundMode === 'grid') {
    const offsetX = roundNum((padding - bounds.minX) % EXPORT_GRID_MAJOR);
    const offsetY = roundNum((padding - bounds.minY) % EXPORT_GRID_MAJOR);
    const dots = [];
    for (let x = 0; x < EXPORT_GRID_MAJOR; x += EXPORT_GRID_STEP) {
      for (let y = 0; y < EXPORT_GRID_MAJOR; y += EXPORT_GRID_STEP) {
        const isMajor = x === 0 || y === 0;
        dots.push(
          `<circle cx="${x}" cy="${y}" r="${isMajor ? 1.5 : 1.1}" fill="${isMajor ? palette.gridMajor : palette.gridMinor}" />`,
        );
      }
    }
    defs.push(
      `<pattern id="nym-dot-grid" width="${EXPORT_GRID_MAJOR}" height="${EXPORT_GRID_MAJOR}" patternUnits="userSpaceOnUse" patternTransform="translate(${offsetX} ${offsetY})">${dots.join('')}</pattern>`,
    );
    bgLayers.push(`<rect width="${logicalWidth}" height="${logicalHeight}" fill="url(#nym-dot-grid)" />`);
  }

  const ordered = [
    ...objects.filter((obj) => obj && obj.type === 'frame'),
    ...objects.filter((obj) => obj && obj.type !== 'frame'),
  ];
  const content = ordered.map((obj, idx) => renderObjectToSvg(obj, idx, theme, palette)).filter(Boolean).join('\n  ');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${logicalWidth} ${logicalHeight}" width="${logicalWidth}" height="${logicalHeight}" role="img" aria-label="${safeTitle}">`,
    `  <title>${safeTitle}</title>`,
    defs.length > 0 ? `  <defs>${defs.join('')}</defs>` : '',
    bgLayers.length > 0 ? `  ${bgLayers.join('\n  ')}` : '',
    `  <g transform="translate(${translateX} ${translateY})">`,
    content ? `    ${content}` : '',
    '  </g>',
    '</svg>',
  ]
    .filter((line) => line !== '')
    .join('\n');
}

function encodeUtf8Base64(text) {
  const bytes = new TextEncoder().encode(String(text));
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function decodeUtf8Base64(base64) {
  const normalized = String(base64 || '').replace(/\s+/g, '');
  if (!normalized || normalized.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(normalized)) {
    throw new Error('Invalid base64 metadata payload.');
  }
  const binary = atob(normalized);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

export function downloadDocumentSvg(docStore, options = {}) {
  const svg = exportDocumentToSvg(docStore, options);
  const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
  const filename = `${sanitizeFilename(docStore.getTitle())}.svg`;
  triggerDownload(blob, filename);
  return filename;
}

export function exportDocumentToEditableSvg(docStore, options = {}) {
  const { objects } = resolveExportObjects(docStore, options);
  const portableObjects = objects.map((obj) => {
    if (obj && obj.type === 'image' && !obj.imageData && obj.assetHash) {
      const cached = imageCache.getAssetBase64(obj.assetHash);
      if (isValidImageBase64(cached)) {
        return { ...obj, imageData: cached };
      }
    }
    return obj;
  });

  const envelope = createDocumentEnvelope({
    roomId: docStore.roomId,
    title: docStore.getTitle(),
    objects: portableObjects,
  });
  const encodedScene = encodeUtf8Base64(JSON.stringify(envelope));
  const metadataBlock = `  <metadata id="nym-board-scene" data-version="1" data-encoding="base64"><![CDATA[${encodedScene}]]></metadata>`;

  const baseSvg = exportDocumentToSvg(docStore, {
    ...options,
    objectsOverride: objects,
    selectionOnly: false,
  });

  if (baseSvg.includes('</title>')) {
    return baseSvg.replace('</title>', `</title>\n${metadataBlock}`);
  }
  return baseSvg.replace('</svg>', `${metadataBlock}\n</svg>`);
}

export function downloadDocumentEditableSvg(docStore, options = {}) {
  const svg = exportDocumentToEditableSvg(docStore, options);
  const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
  const filename = `${sanitizeFilename(docStore.getTitle())}.nym.svg`;
  triggerDownload(blob, filename);
  return filename;
}

function escapeMermaidLabel(raw, fallback = 'Node') {
  const text = String(raw ?? '')
    .replace(/%%\{/g, '%')
    .replace(/[\r\n]+/g, ' ')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/[|[\]{}()#]/g, '')
    .trim()
    .slice(0, 80);
  return text || fallback;
}

function findEnclosingObject(pt, candidates, maxDistance = 26) {
  let best = null;
  let bestDist = Infinity;
  for (const obj of candidates) {
    const b = getObjectBounds(obj);
    const inside =
      pt.x >= b.minX - 6 && pt.x <= b.maxX + 6 && pt.y >= b.minY - 6 && pt.y <= b.maxY + 6;
    if (inside) {
      return obj;
    }
    const dx = Math.max(b.minX - pt.x, 0, pt.x - b.maxX);
    const dy = Math.max(b.minY - pt.y, 0, pt.y - b.maxY);
    const dist = Math.hypot(dx, dy);
    if (dist <= maxDistance && dist < bestDist) {
      bestDist = dist;
      best = obj;
    }
  }
  return best;
}

function pointInsideFrame(pt, frame) {
  const b = getObjectBounds(frame);
  return pt.x >= b.minX && pt.x <= b.maxX && pt.y >= b.minY && pt.y <= b.maxY;
}

/**
 * Converts connected Frames, Shapes, Sticky Notes, Text, and Arrows/Lines into clean
 * Mermaid.js flowchart syntax suitable for GitHub READMEs and Notion pages.
 */
export function exportDocumentToMermaid(docStore, { direction = 'LR' } = {}) {
  const safeDir = ['LR', 'RL', 'TB', 'TD', 'BT'].includes(direction) ? direction : 'LR';
  const objects = docStore.getAllObjects();
  const frames = objects.filter((o) => o && o.type === 'frame');
  const nodeShapes = objects.filter(
    (o) => o && (o.type === 'rect' || o.type === 'ellipse' || o.type === 'diamond' || o.type === 'sticky'),
  );
  const textObjects = objects.filter((o) => o && o.type === 'text' && String(o.text || '').trim());
  const connectors = objects.filter((o) => o && (o.type === 'arrow' || o.type === 'line'));

  // Prefer native embedded shape.text; fall back to enclosed standalone text objects
  const consumedTextIds = new Set();
  const labelForShape = new Map();
  for (const shape of nodeShapes) {
    if (shape.type === 'sticky') {
      labelForShape.set(shape.id, escapeMermaidLabel(shape.text, 'Note'));
      continue;
    }
    if (typeof shape.text === 'string' && shape.text.trim()) {
      labelForShape.set(
        shape.id,
        escapeMermaidLabel(
          shape.text,
          shape.type === 'diamond' ? 'Decision' : shape.type === 'ellipse' ? 'Node' : 'Step',
        ),
      );
      continue;
    }
    const b = getObjectBounds(shape);
    const insideTexts = textObjects.filter((t) => {
      if (consumedTextIds.has(t.id)) return false;
      const tb = getObjectBounds(t);
      return tb.cx >= b.minX && tb.cx <= b.maxX && tb.cy >= b.minY && tb.cy <= b.maxY;
    });
    if (insideTexts.length > 0) {
      for (const t of insideTexts) consumedTextIds.add(t.id);
      labelForShape.set(
        shape.id,
        escapeMermaidLabel(
          insideTexts.map((t) => t.text).join(' '),
          shape.type === 'diamond' ? 'Decision' : shape.type === 'ellipse' ? 'Circle' : 'Box',
        ),
      );
    } else {
      labelForShape.set(
        shape.id,
        shape.type === 'diamond' ? 'Decision' : shape.type === 'ellipse' ? 'Node' : 'Step',
      );
    }
  }

  const standaloneNodes = [
    ...nodeShapes,
    ...textObjects.filter((t) => !consumedTextIds.has(t.id)),
  ];

  if (standaloneNodes.length === 0 && frames.length === 0) {
    return `flowchart ${safeDir}\n  N1["Empty Board"]`;
  }

  const nodeIdMap = new Map();
  let nodeCounter = 0;
  const getNodeId = (objId) => {
    if (!nodeIdMap.has(objId)) {
      nodeCounter += 1;
      nodeIdMap.set(objId, `N${nodeCounter}`);
    }
    return nodeIdMap.get(objId);
  };

  const renderNodeLine = (obj, indent = '  ') => {
    const nid = getNodeId(obj.id);
    if (obj.type === 'diamond') {
      return `${indent}${nid}{"${labelForShape.get(obj.id) || 'Decision'}"}`;
    }
    if (obj.type === 'ellipse') {
      return `${indent}${nid}(["${labelForShape.get(obj.id) || 'Node'}"])`;
    }
    if (obj.type === 'sticky') {
      return `${indent}${nid}[["${labelForShape.get(obj.id) || 'Note'}"]]`;
    }
    if (obj.type === 'text') {
      return `${indent}${nid}["${escapeMermaidLabel(obj.text, 'Text')}"]`;
    }
    return `${indent}${nid}["${labelForShape.get(obj.id) || 'Step'}"]`;
  };

  const lines = [`flowchart ${safeDir}`];
  const groupedNodeIds = new Set();

  // Emit Frames as Mermaid subgraphs containing enclosed nodes
  frames.forEach((frame, idx) => {
    const subId = `F${idx + 1}`;
    const subTitle = escapeMermaidLabel(frame.label, `Section ${idx + 1}`);
    const members = standaloneNodes.filter((n) => {
      if (groupedNodeIds.has(n.id)) return false;
      const nb = getObjectBounds(n);
      return pointInsideFrame({ x: nb.cx, y: nb.cy }, frame);
    });
    lines.push(`  subgraph ${subId}["${subTitle}"]`);
    if (members.length === 0) {
      lines.push(`    ${subId}_EMPTY["${subTitle}"]`);
    } else {
      for (const m of members) {
        groupedNodeIds.add(m.id);
        lines.push(renderNodeLine(m, '    '));
      }
    }
    lines.push('  end');
  });

  // Emit ungrouped top-level nodes
  for (const node of standaloneNodes) {
    if (!groupedNodeIds.has(node.id)) {
      lines.push(renderNodeLine(node, '  '));
    }
  }

  // Emit edges from anchored or proximity-snapped connectors
  const edgeKeys = new Set();
  for (const conn of connectors) {
    const startObj =
      (conn.startAnchor?.objectId && nodeIdMap.has(conn.startAnchor.objectId)
        ? standaloneNodes.find((n) => n.id === conn.startAnchor.objectId)
        : null) || findEnclosingObject({ x: conn.x, y: conn.y }, standaloneNodes);

    const endObj =
      (conn.endAnchor?.objectId && nodeIdMap.has(conn.endAnchor.objectId)
        ? standaloneNodes.find((n) => n.id === conn.endAnchor.objectId)
        : null) || findEnclosingObject({ x: conn.x2, y: conn.y2 }, standaloneNodes);

    if (!startObj || !endObj || startObj.id === endObj.id) {
      continue;
    }
    const fromId = getNodeId(startObj.id);
    const toId = getNodeId(endObj.id);
    const op = conn.type === 'arrow' ? '-->' : '---';
    const key = `${fromId}:${op}:${toId}`;
    if (edgeKeys.has(key)) {
      continue;
    }
    edgeKeys.add(key);
    lines.push(`  ${fromId} ${op} ${toId}`);
  }

  return lines.join('\n');
}

export function parseAndValidateImportJson(rawText) {
  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    return { valid: false, error: 'Import file is empty.' };
  }

  if (rawText.length > MAX_IMPORT_BYTES) {
    return { valid: false, error: 'Import file exceeds the 5 MB safety limit.' };
  }

  let parsed;
  try {
    parsed = safeJsonParse(rawText);
  } catch {
    return { valid: false, error: 'File is not valid JSON.' };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { valid: false, error: 'Document root must be a JSON object.' };
  }

  if (parsed.format !== 'nym-board') {
    return { valid: false, error: 'Unsupported document format (expected "nym-board").' };
  }

  if (parsed.schemaVersion !== undefined && parsed.schemaVersion > SCHEMA_VERSION) {
    return {
      valid: false,
      error: `Document schema v${parsed.schemaVersion} is newer than supported v${SCHEMA_VERSION}.`,
    };
  }

  if (!Array.isArray(parsed.objects)) {
    return { valid: false, error: 'Document must include an objects array.' };
  }

  if (parsed.objects.length > MAX_IMPORT_OBJECTS) {
    return { valid: false, error: `Document exceeds maximum limit of ${MAX_IMPORT_OBJECTS} objects.` };
  }

  const seenIds = new Set();
  const validatedObjects = [];

  for (let i = 0; i < parsed.objects.length; i += 1) {
    const obj = parsed.objects[i];
    const check = validateBoardObject(obj);
    if (!check.valid) {
      return { valid: false, error: `Invalid object at index ${i}: ${check.reason}` };
    }
    if (seenIds.has(obj.id)) {
      return { valid: false, error: `Duplicate object id found: ${obj.id}` };
    }
    seenIds.add(obj.id);
    validatedObjects.push(sanitizeBoardObject(obj));
  }

  return {
    valid: true,
    data: {
      title: sanitizeBoardTitle(parsed.title, 'Imported Board'),
      objects: validatedObjects,
    },
  };
}

export function remapImportedObjectsForDocStore(objects, docStore) {
  const existingObjects = typeof docStore?.getAllObjects === 'function' ? docStore.getAllObjects() : [];
  const usedIds = new Set(existingObjects.map((o) => o?.id).filter(Boolean));
  const usedGroupIds = new Set(existingObjects.map((o) => o?.groupId).filter(Boolean));

  const idMap = new Map();
  const groupMap = new Map();

  for (const obj of objects) {
    if (!obj) continue;
    let nextId;
    do {
      nextId = createId(obj.type || 'obj');
    } while (usedIds.has(nextId));
    usedIds.add(nextId);
    idMap.set(obj.id, nextId);

    if (obj.groupId && !groupMap.has(obj.groupId)) {
      let nextGroupId;
      do {
        nextGroupId = createId('grp');
      } while (usedGroupIds.has(nextGroupId));
      usedGroupIds.add(nextGroupId);
      groupMap.set(obj.groupId, nextGroupId);
    }
  }

  return objects.map((obj) => {
    const cloned = structuredClone(obj);
    cloned.id = idMap.get(obj.id) || createId(obj.type || 'obj');
    if (cloned.groupId) {
      cloned.groupId = groupMap.get(cloned.groupId) || cloned.groupId;
    }
    if (cloned.type === 'line' || cloned.type === 'arrow') {
      if (cloned.startAnchor?.objectId) {
        cloned.startAnchor = idMap.has(cloned.startAnchor.objectId)
          ? { objectId: idMap.get(cloned.startAnchor.objectId), anchor: cloned.startAnchor.anchor }
          : null;
      }
      if (cloned.endAnchor?.objectId) {
        cloned.endAnchor = idMap.has(cloned.endAnchor.objectId)
          ? { objectId: idMap.get(cloned.endAnchor.objectId), anchor: cloned.endAnchor.anchor }
          : null;
      }
    }
    return cloned;
  });
}

export function importJsonIntoDocStore(rawText, docStore) {
  if (docStore?.isReadOnly?.()) {
    return {
      valid: false,
      readOnly: true,
      error: 'Read-only mode: view-only participants cannot import files onto the board.',
    };
  }
  const result = parseAndValidateImportJson(rawText);
  if (!result.valid) {
    return result;
  }

  docStore.replaceAll(result.data);
  return {
    valid: true,
    count: result.data.objects.length,
    title: result.data.title,
  };
}

const NYM_SCENE_METADATA_REGEX = /<metadata\b([^>]*\bid\s*=\s*["']nym-board-scene["'][^>]*)>([\s\S]*?)<\/metadata\s*>/i;
const UNSAFE_SVG_PATTERNS = [
  /<script\b/i,
  /<style\b/i,
  /<animate\b/i,
  /<animateTransform\b/i,
  /<animateMotion\b/i,
  /<set\b/i,
  /<foreignObject\b/i,
  /<iframe\b/i,
  /<object\b/i,
  /<embed\b/i,
  /javascript\s*:/i,
  /vbscript\s*:/i,
  /data\s*:\s*text\/html/i,
];

const SVG_URL_ATTRS = new Set(['href', 'xlink:href', 'src', 'action', 'formaction']);
const SAFE_DATA_IMAGE_URI_REGEX = /^data:image\/(?:png|jpeg|webp|gif);base64,[a-z0-9+/=]+$/i;

function decodeXmlEntitiesForCheck(value) {
  const named = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    colon: ':',
    tab: '\t',
    newline: '\n',
  };
  let decoded = String(value || '');
  for (let pass = 0; pass < 2; pass += 1) {
    const next = decoded
      .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => {
        const code = parseInt(hex, 16);
        return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
      })
      .replace(/&#(\d+);?/g, (_, dec) => {
        const code = parseInt(dec, 10);
        return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
      })
      .replace(/&(amp|lt|gt|quot|apos|colon|tab|newline);/gi, (match, name) => named[name.toLowerCase()] ?? match);
    if (next === decoded) {
      break;
    }
    decoded = next;
  }
  return decoded;
}

function isUnsafeSvgUrlAttributeValue(rawValue) {
  const compact = decodeXmlEntitiesForCheck(rawValue).replace(/[\u0000-\u0020\u007f]+/g, '');
  if (!compact) {
    return false;
  }
  const lower = compact.toLowerCase();
  if (lower.startsWith('javascript:') || lower.startsWith('vbscript:')) {
    return true;
  }
  if (lower.startsWith('data:')) {
    return !SAFE_DATA_IMAGE_URI_REGEX.test(compact);
  }
  return false;
}

/**
 * Quote-aware tag/attribute scanner rejecting event handler attributes (on*=),
 * inline style attributes, and unsafe entity-encoded URI schemes without triggering
 * false positives inside escaped safe text attributes like aria-label.
 * Fails closed on malformed tags or unclosed quoted attribute values.
 */
function hasUnsafeSvgEventAttribute(svgMarkup) {
  const len = svgMarkup.length;
  let i = 0;
  while (i < len) {
    const openIdx = svgMarkup.indexOf('<', i);
    if (openIdx === -1) break;

    if (svgMarkup.startsWith('<!--', openIdx)) {
      const commentEnd = svgMarkup.indexOf('-->', openIdx + 4);
      if (commentEnd === -1) return true;
      i = commentEnd + 3;
      continue;
    }
    if (svgMarkup.startsWith('<?', openIdx)) {
      const piEnd = svgMarkup.indexOf('?>', openIdx + 2);
      if (piEnd === -1) return true;
      i = piEnd + 2;
      continue;
    }
    if (svgMarkup.startsWith('<![CDATA[', openIdx)) {
      const cdataEnd = svgMarkup.indexOf(']]>', openIdx + 9);
      if (cdataEnd === -1) return true;
      i = cdataEnd + 3;
      continue;
    }
    if (svgMarkup.startsWith('</', openIdx)) {
      const closeEnd = svgMarkup.indexOf('>', openIdx + 2);
      if (closeEnd === -1) return true;
      i = closeEnd + 1;
      continue;
    }

    let pos = openIdx + 1;
    while (pos < len && /\s/.test(svgMarkup[pos])) pos += 1;
    const tagStart = pos;
    while (pos < len && /[a-zA-Z0-9:_-]/.test(svgMarkup[pos])) pos += 1;
    if (pos === tagStart) {
      i = openIdx + 1;
      continue;
    }

    while (pos < len) {
      while (pos < len && /\s/.test(svgMarkup[pos])) pos += 1;
      if (pos >= len) return true;
      if (svgMarkup[pos] === '>') {
        pos += 1;
        break;
      }
      if (svgMarkup[pos] === '/' && svgMarkup[pos + 1] === '>') {
        pos += 2;
        break;
      }

      const attrStart = pos;
      while (pos < len && /[a-zA-Z0-9:_-]/.test(svgMarkup[pos])) pos += 1;
      if (pos === attrStart) {
        return true;
      }
      const attrName = svgMarkup.slice(attrStart, pos);
      const attrLower = attrName.toLowerCase();
      if (/^on[a-z]{2,}$/.test(attrLower) || attrLower === 'style') {
        return true;
      }

      let attrValue = '';
      while (pos < len && /\s/.test(svgMarkup[pos])) pos += 1;
      if (svgMarkup[pos] === '=') {
        pos += 1;
        while (pos < len && /\s/.test(svgMarkup[pos])) pos += 1;
        if (pos >= len) return true;
        const quote = svgMarkup[pos];
        if (quote === '"' || quote === "'") {
          pos += 1;
          const valStart = pos;
          const closeQuote = svgMarkup.indexOf(quote, pos);
          if (closeQuote === -1) return true;
          attrValue = svgMarkup.slice(valStart, closeQuote);
          pos = closeQuote + 1;
        } else {
          const valStart = pos;
          while (pos < len && !/[\s>]/.test(svgMarkup[pos])) {
            if (svgMarkup[pos] === '/' && svgMarkup[pos + 1] === '>') break;
            pos += 1;
          }
          attrValue = svgMarkup.slice(valStart, pos);
        }
      }

      if (SVG_URL_ATTRS.has(attrLower) && isUnsafeSvgUrlAttributeValue(attrValue)) {
        return true;
      }
    }

    i = pos;
  }
  return false;
}

export function parseAndValidateNymSvg(rawText) {
  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    return { valid: false, error: 'SVG file is empty.' };
  }
  if (rawText.length > MAX_SVG_IMPORT_BYTES) {
    return { valid: false, error: 'SVG file exceeds the 12 MB safety limit.' };
  }
  if (!/<svg\b[\s\S]*<\/svg\s*>/i.test(rawText)) {
    return { valid: false, error: 'File is not a valid SVG document.' };
  }

  const metaMatch = NYM_SCENE_METADATA_REGEX.exec(rawText);
  if (!metaMatch) {
    return {
      valid: false,
      error: 'SVG does not contain NYM-Board editable scene metadata (#nym-board-scene).',
    };
  }

  const outerSvg = rawText.replace(NYM_SCENE_METADATA_REGEX, '');
  for (const pattern of UNSAFE_SVG_PATTERNS) {
    if (pattern.test(outerSvg)) {
      return { valid: false, error: 'Rejected SVG containing unsafe script or event handler markup.' };
    }
  }
  if (hasUnsafeSvgEventAttribute(outerSvg)) {
    return { valid: false, error: 'Rejected SVG containing unsafe script or event handler markup.' };
  }

  const attrs = metaMatch[1] || '';
  const versionMatch = /\bdata-version\s*=\s*["'](\d+)["']/i.exec(attrs);
  if (versionMatch && Number(versionMatch[1]) > 1) {
    return {
      valid: false,
      error: `Unsupported .nym.svg metadata version (${versionMatch[1]}).`,
    };
  }

  const encodingMatch = /\bdata-encoding\s*=\s*["']([a-z0-9_-]+)["']/i.exec(attrs);
  const encoding = encodingMatch ? encodingMatch[1].toLowerCase() : 'auto';

  let payload = (metaMatch[2] || '').trim();
  if (payload.startsWith('<![CDATA[') && payload.endsWith(']]>')) {
    payload = payload.slice(9, -3).trim();
  }
  if (!payload) {
    return { valid: false, error: 'Embedded #nym-board-scene metadata is empty.' };
  }

  let rawJson = '';
  if (encoding === 'base64' || !payload.startsWith('{')) {
    try {
      rawJson = decodeUtf8Base64(payload);
    } catch {
      return { valid: false, error: 'Embedded #nym-board-scene base64 payload is malformed.' };
    }
  } else {
    rawJson = payload;
  }

  return parseAndValidateImportJson(rawJson);
}

export function importNymSvgIntoDocStore(rawText, docStore) {
  if (docStore?.isReadOnly?.()) {
    return {
      valid: false,
      readOnly: true,
      error: 'Read-only mode: view-only participants cannot import files onto the board.',
    };
  }
  const result = parseAndValidateNymSvg(rawText);
  if (!result.valid) {
    return result;
  }
  const hasExistingObjects = typeof docStore.getObjectCount === 'function' && docStore.getObjectCount() > 0;
  if (hasExistingObjects) {
    const remapped = remapImportedObjectsForDocStore(result.data.objects, docStore);
    const added = docStore.addObjects(remapped);
    return {
      valid: true,
      merged: true,
      count: added,
      title: docStore.getTitle(result.data.title),
    };
  }
  docStore.replaceAll(result.data);
  return {
    valid: true,
    merged: false,
    count: result.data.objects.length,
    title: result.data.title,
  };
}

export function renderBoardToCanvas(docStore, options = {}) {
  const theme = normalizeTheme(options.theme);
  const palette = getCanvasThemeColors(theme);
  const { objects } = resolveExportObjects(docStore, options);
  const scale = options.scale ?? 2;
  const padding = options.padding ?? EXPORT_PADDING;
  const backgroundMode = resolveBackgroundMode(options);
  const backgroundColor =
    isValidColor(options.backgroundColor) && options.backgroundColor !== 'transparent'
      ? options.backgroundColor
      : palette.background;

  const { bounds, logicalWidth, logicalHeight } = getExportLayout(objects, padding);
  const maxScale = Math.min(
    scale,
    MAX_EXPORT_DIMENSION_PX / logicalWidth,
    MAX_EXPORT_DIMENSION_PX / logicalHeight,
  );
  const safeScale = Math.max(0.05, maxScale);

  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.min(MAX_EXPORT_DIMENSION_PX, Math.ceil(logicalWidth * safeScale)));
  canvas.height = Math.max(1, Math.min(MAX_EXPORT_DIMENSION_PX, Math.ceil(logicalHeight * safeScale)));

  const ctx = canvas.getContext('2d');
  ctx.scale(safeScale, safeScale);

  if (backgroundMode === 'solid' || backgroundMode === 'grid') {
    ctx.fillStyle = backgroundColor;
    ctx.fillRect(0, 0, logicalWidth, logicalHeight);
  }
  if (backgroundMode === 'grid') {
    drawCanvasDotGrid(ctx, logicalWidth, logicalHeight, bounds.minX - padding, bounds.minY - padding, palette);
  }

  ctx.translate(padding - bounds.minX, padding - bounds.minY);
  for (const obj of objects) {
    if (obj && obj.type === 'frame') {
      renderObject(ctx, obj, { theme });
    }
  }
  for (const obj of objects) {
    if (obj && obj.type !== 'frame') {
      renderObject(ctx, obj, { theme });
    }
  }

  return canvas;
}

export function canvasToPngBlob(canvas) {
  return new Promise((resolve, reject) => {
    if (!canvas || typeof canvas.toBlob !== 'function') {
      reject(new Error('PNG export requires a valid Canvas element.'));
      return;
    }
    try {
      canvas.toBlob((blob) => {
        if (!blob) {
          reject(new Error('Failed to generate PNG blob.'));
          return;
        }
        resolve(blob);
      }, 'image/png');
    } catch (err) {
      if (err?.name === 'SecurityError') {
        const secErr = new Error(
          'Cannot export PNG because an embedded image blocked canvas readback.',
        );
        secErr.name = 'SecurityError';
        reject(secErr);
        return;
      }
      reject(err instanceof Error ? err : new Error('Failed to generate PNG blob.'));
    }
  });
}

export async function downloadDocumentPng(docStore, options = {}) {
  const { objects } = resolveExportObjects(docStore, options);
  await imageCache.ensureAllLoaded(objects);
  const canvas = renderBoardToCanvas(docStore, {
    ...options,
    objectsOverride: objects,
    selectionOnly: false,
  });
  const blob = await canvasToPngBlob(canvas);
  const filename = `${sanitizeFilename(docStore.getTitle())}.png`;
  triggerDownload(blob, filename);
  return filename;
}

export async function copyDocumentPngToClipboard(docStore, options = {}) {
  const clipboard =
    options.clipboard !== undefined
      ? options.clipboard
      : typeof navigator !== 'undefined'
        ? navigator.clipboard
        : null;
  const ClipboardItemRef =
    options.ClipboardItemRef !== undefined
      ? options.ClipboardItemRef
      : typeof ClipboardItem === 'function'
        ? ClipboardItem
        : null;

  const { objects, selectionOnly } = resolveExportObjects(docStore, options);
  if (objects.length === 0) {
    return { ok: false, empty: true, count: 0, selectionOnly: false };
  }

  if (!clipboard || typeof clipboard.write !== 'function' || typeof ClipboardItemRef !== 'function') {
    throw new Error('PNG clipboard copy is not supported in this browser. Use Export PNG instead.');
  }

  const hasImages = objects.some((obj) => obj && obj.type === 'image');

  const buildPngBlob = async () => {
    if (hasImages) {
      await imageCache.ensureAllLoaded(objects);
    }
    const canvas = renderBoardToCanvas(docStore, {
      ...options,
      scale: options.scale ?? 2,
      objectsOverride: objects,
      selectionOnly: false,
    });
    return canvasToPngBlob(canvas);
  };

  // Construct ClipboardItem synchronously with Promise<Blob> so Safari / iOS preserves transient user activation.
  const blobPromise = buildPngBlob();
  // Prevent unhandled rejection warnings if a browser rejects ClipboardItem construction or write() early.
  blobPromise.catch(() => {});

  let item = null;
  let constructedWithPromise = false;
  try {
    item = new ClipboardItemRef({ 'image/png': blobPromise });
    constructedWithPromise = true;
  } catch {
    constructedWithPromise = false;
  }

  if (constructedWithPromise && item) {
    try {
      await clipboard.write([item]);
      return { ok: true, count: objects.length, selectionOnly };
    } catch (writeErr) {
      if (writeErr?.name === 'NotAllowedError' || writeErr?.name === 'SecurityError') {
        throw writeErr;
      }
      const resolvedBlob = await blobPromise;
      await clipboard.write([new ClipboardItemRef({ 'image/png': resolvedBlob })]);
      return { ok: true, count: objects.length, selectionOnly };
    }
  }

  const blob = await blobPromise;
  await clipboard.write([new ClipboardItemRef({ 'image/png': blob })]);
  return { ok: true, count: objects.length, selectionOnly };
}

export async function copyDocumentSvgToClipboard(docStore, options = {}) {
  const clipboard =
    options.clipboard !== undefined
      ? options.clipboard
      : typeof navigator !== 'undefined'
        ? navigator.clipboard
        : null;
  const ClipboardItemRef =
    options.ClipboardItemRef !== undefined
      ? options.ClipboardItemRef
      : typeof ClipboardItem === 'function'
        ? ClipboardItem
        : null;

  const { objects, selectionOnly } = resolveExportObjects(docStore, options);
  if (objects.length === 0) {
    return { ok: false, empty: true, count: 0, selectionOnly: false };
  }

  const svg = exportDocumentToSvg(docStore, {
    ...options,
    objectsOverride: objects,
    selectionOnly: false,
  });

  if (clipboard && typeof clipboard.writeText === 'function') {
    try {
      await clipboard.writeText(svg);
      return { ok: true, svg, count: objects.length, selectionOnly };
    } catch (writeTextErr) {
      if (clipboard && typeof clipboard.write === 'function' && typeof ClipboardItemRef === 'function') {
        await clipboard.write([
          new ClipboardItemRef({ 'text/plain': new Blob([svg], { type: 'text/plain' }) }),
        ]);
        return { ok: true, svg, count: objects.length, selectionOnly };
      }
      throw writeTextErr;
    }
  }

  if (clipboard && typeof clipboard.write === 'function' && typeof ClipboardItemRef === 'function') {
    await clipboard.write([
      new ClipboardItemRef({ 'text/plain': new Blob([svg], { type: 'text/plain' }) }),
    ]);
    return { ok: true, svg, count: objects.length, selectionOnly };
  }

  throw new Error('Clipboard text copy is not supported in this browser. Use Export SVG instead.');
}
