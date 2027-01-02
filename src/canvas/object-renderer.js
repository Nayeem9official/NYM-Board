import {
  getObjectLocalBounds,
  getSelectionBounds,
  getTransformHandles,
  getArrowEndpointHandles,
  getConnectionAnchors,
  getQuickCreateHandles,
  getDiamondVertices,
  getShapeLabelBox,
  computeConnectorPath,
  getConnectorEndTangent,
  isConnectableObject,
  isQuickCreateEligible,
  canRotateObject,
  getStickyTextInset,
} from '../objects/object-geometry.js';
import { imageCache } from './image-cache.js';
import {
  getCanvasThemeColors,
  getContrastTextColor,
  mapColorForTheme,
  normalizeTheme,
} from './theme-palette.js';

const FONT_STACK = "'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";

function breakOverlongWord(ctx, word, maxWidth) {
  const chunks = [];
  let chunk = '';
  for (const ch of word) {
    const next = chunk + ch;
    if (ctx.measureText(next).width <= maxWidth || !chunk) {
      chunk = next;
    } else {
      chunks.push(chunk);
      chunk = ch;
    }
  }
  if (chunk) {
    chunks.push(chunk);
  }
  return chunks;
}

function wrapTextLines(ctx, text, maxWidth) {
  const paragraphs = String(text || '').split('\n');
  const lines = [];

  for (const para of paragraphs) {
    if (!maxWidth || maxWidth <= 0) {
      lines.push(para);
      continue;
    }

    const words = para.split(' ');
    let current = '';
    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (ctx.measureText(candidate).width <= maxWidth) {
        current = candidate;
      } else if (ctx.measureText(word).width > maxWidth) {
        if (current) {
          lines.push(current);
          current = '';
        }
        const parts = breakOverlongWord(ctx, word, maxWidth);
        for (let i = 0; i < parts.length - 1; i += 1) {
          lines.push(parts[i]);
        }
        current = parts[parts.length - 1] || '';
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

function drawRoundedRectPath(ctx, x, y, width, height, radius) {
  const r = Math.max(0, Math.min(radius, width / 2, height / 2));
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + width, y, x + width, y + height, r);
  ctx.arcTo(x + width, y + height, x, y + height, r);
  ctx.arcTo(x, y + height, x, y, r);
  ctx.arcTo(x, y, x + width, y, r);
  ctx.closePath();
}

function renderPen(ctx, obj, theme, palette) {
  const pts = obj.points || [];
  if (pts.length === 0) {
    return;
  }

  const ink = mapColorForTheme(obj.strokeColor || '#111827', theme, 'stroke') || palette.defaultInk;
  ctx.strokeStyle = ink;
  ctx.fillStyle = ink;
  ctx.lineWidth = Math.max(1, obj.strokeWidth || 2);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  if (pts.length === 1) {
    ctx.beginPath();
    ctx.arc(obj.x + pts[0].x, obj.y + pts[0].y, ctx.lineWidth / 2, 0, Math.PI * 2);
    ctx.fill();
    return;
  }

  ctx.beginPath();
  ctx.moveTo(obj.x + pts[0].x, obj.y + pts[0].y);
  for (let i = 1; i < pts.length - 1; i += 1) {
    const midX = (pts[i].x + pts[i + 1].x) / 2;
    const midY = (pts[i].y + pts[i + 1].y) / 2;
    ctx.quadraticCurveTo(obj.x + pts[i].x, obj.y + pts[i].y, obj.x + midX, obj.y + midY);
  }
  const last = pts[pts.length - 1];
  ctx.lineTo(obj.x + last.x, obj.y + last.y);
  ctx.stroke();
}

function renderShapeLabel(ctx, obj, bounds, theme, palette, effectiveFill = null) {
  const raw = typeof obj.text === 'string' ? obj.text : '';
  if (!raw.trim()) {
    return;
  }
  const box = getShapeLabelBox(obj, bounds);
  const fontSize = Math.max(10, Math.min(48, Number(obj.fontSize) || 15));
  const lineHeight = fontSize * 1.28;

  ctx.save();
  ctx.beginPath();
  ctx.rect(box.minX, box.minY, box.width, box.height);
  ctx.clip();

  ctx.font = `500 ${fontSize}px ${FONT_STACK}`;
  ctx.fillStyle = effectiveFill
    ? getContrastTextColor(effectiveFill, theme, palette.shapeLabel)
    : palette.shapeLabel;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  const lines = wrapTextLines(ctx, raw, box.width);
  const totalHeight = lines.length * lineHeight;
  const startY =
    totalHeight > box.height
      ? box.minY + lineHeight / 2
      : box.cy - totalHeight / 2 + lineHeight / 2;
  lines.forEach((line, index) => {
    ctx.fillText(line, box.cx, startY + index * lineHeight);
  });
  ctx.restore();
}

function renderRect(ctx, obj, theme, palette) {
  const b = getObjectLocalBounds(obj);
  drawRoundedRectPath(ctx, b.minX, b.minY, b.width, b.height, 4);

  let effectiveFill = null;
  if (obj.fillColor && obj.fillColor !== 'transparent') {
    effectiveFill = mapColorForTheme(obj.fillColor, theme, 'fill');
    ctx.fillStyle = effectiveFill;
    ctx.fill();
  }
  if ((obj.strokeWidth ?? 2) > 0 && obj.strokeColor !== 'transparent') {
    ctx.strokeStyle = mapColorForTheme(obj.strokeColor || '#111827', theme, 'stroke') || palette.defaultInk;
    ctx.lineWidth = obj.strokeWidth ?? 2;
    ctx.stroke();
  }
  renderShapeLabel(ctx, obj, b, theme, palette, effectiveFill);
}

function renderEllipse(ctx, obj, theme, palette) {
  const b = getObjectLocalBounds(obj);
  ctx.beginPath();
  ctx.ellipse(b.cx, b.cy, Math.max(0.5, b.width / 2), Math.max(0.5, b.height / 2), 0, 0, Math.PI * 2);

  let effectiveFill = null;
  if (obj.fillColor && obj.fillColor !== 'transparent') {
    effectiveFill = mapColorForTheme(obj.fillColor, theme, 'fill');
    ctx.fillStyle = effectiveFill;
    ctx.fill();
  }
  if ((obj.strokeWidth ?? 2) > 0 && obj.strokeColor !== 'transparent') {
    ctx.strokeStyle = mapColorForTheme(obj.strokeColor || '#111827', theme, 'stroke') || palette.defaultInk;
    ctx.lineWidth = obj.strokeWidth ?? 2;
    ctx.stroke();
  }
  renderShapeLabel(ctx, obj, b, theme, palette, effectiveFill);
}

function renderDiamond(ctx, obj, theme, palette) {
  const b = getObjectLocalBounds(obj);
  const verts = getDiamondVertices(b);
  ctx.beginPath();
  ctx.moveTo(verts[0].x, verts[0].y);
  for (let i = 1; i < verts.length; i += 1) {
    ctx.lineTo(verts[i].x, verts[i].y);
  }
  ctx.closePath();

  let effectiveFill = null;
  if (obj.fillColor && obj.fillColor !== 'transparent') {
    effectiveFill = mapColorForTheme(obj.fillColor, theme, 'fill');
    ctx.fillStyle = effectiveFill;
    ctx.fill();
  }
  if ((obj.strokeWidth ?? 2) > 0 && obj.strokeColor !== 'transparent') {
    ctx.strokeStyle = mapColorForTheme(obj.strokeColor || '#111827', theme, 'stroke') || palette.defaultInk;
    ctx.lineWidth = obj.strokeWidth ?? 2;
    ctx.lineJoin = 'round';
    ctx.stroke();
  }
  renderShapeLabel(ctx, obj, b, theme, palette, effectiveFill);
}

function renderLine(ctx, obj, withArrowHead, theme, palette) {
  const width = Math.max(1, obj.strokeWidth ?? 2);
  const ink = mapColorForTheme(obj.strokeColor || '#111827', theme, 'stroke') || palette.defaultInk;
  ctx.strokeStyle = ink;
  ctx.fillStyle = ink;
  ctx.lineWidth = width;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  const path = computeConnectorPath(obj);
  ctx.beginPath();
  if (path.routing === 'curved') {
    ctx.moveTo(path.start.x, path.start.y);
    ctx.bezierCurveTo(path.cp1.x, path.cp1.y, path.cp2.x, path.cp2.y, path.end.x, path.end.y);
  } else {
    const pts = path.points;
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i += 1) {
      ctx.lineTo(pts[i].x, pts[i].y);
    }
  }
  ctx.stroke();

  if (withArrowHead) {
    const tangent = getConnectorEndTangent(path);
    const angle = Math.atan2(tangent.y, tangent.x);
    const headLen = Math.max(10, width * 3.8);
    ctx.beginPath();
    ctx.moveTo(obj.x2, obj.y2);
    ctx.lineTo(
      obj.x2 - headLen * Math.cos(angle - Math.PI / 6),
      obj.y2 - headLen * Math.sin(angle - Math.PI / 6),
    );
    ctx.lineTo(
      obj.x2 - headLen * Math.cos(angle + Math.PI / 6),
      obj.y2 - headLen * Math.sin(angle + Math.PI / 6),
    );
    ctx.closePath();
    ctx.fill();
  }
}

function renderText(ctx, obj, theme, palette) {
  const fontSize = obj.fontSize || 18;
  const lineHeight = fontSize * 1.35;
  ctx.font = `500 ${fontSize}px ${FONT_STACK}`;
  ctx.fillStyle = mapColorForTheme(obj.strokeColor || '#111827', theme, 'text') || palette.defaultInk;
  ctx.textBaseline = 'top';
  ctx.textAlign = 'left';

  const lines = String(obj.text || '').split('\n');
  lines.forEach((line, index) => {
    ctx.fillText(line, obj.x, obj.y + index * lineHeight);
  });
}

function renderSticky(ctx, obj, theme, palette) {
  const b = getObjectLocalBounds(obj);
  const pad = getStickyTextInset();

  // Subtle card elevation shadow
  ctx.save();
  ctx.shadowColor = palette.stickyShadow;
  ctx.shadowBlur = 12;
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 4;

  drawRoundedRectPath(ctx, b.minX, b.minY, b.width, b.height, 6);
  const stickyFill =
    obj.fillColor && obj.fillColor !== 'transparent'
      ? mapColorForTheme(obj.fillColor, theme, 'stickyFill')
      : palette.defaultStickyFill;
  ctx.fillStyle = stickyFill;
  ctx.fill();
  ctx.restore();

  // Subtle hairline border
  drawRoundedRectPath(ctx, b.minX, b.minY, b.width, b.height, 6);
  ctx.strokeStyle = palette.stickyBorder;
  ctx.lineWidth = 1;
  ctx.stroke();

  // Subtle corner fold accent
  const fold = Math.min(14, b.width * 0.12, b.height * 0.12);
  ctx.beginPath();
  ctx.moveTo(b.maxX - fold, b.maxY);
  ctx.lineTo(b.maxX, b.maxY - fold);
  ctx.lineTo(b.maxX - fold, b.maxY - fold);
  ctx.closePath();
  ctx.fillStyle = palette.stickyFold;
  ctx.fill();

  // Wrapped text
  const fontSize = obj.fontSize || 15;
  const lineHeight = fontSize * 1.38;
  ctx.save();
  ctx.beginPath();
  ctx.rect(b.minX + pad, b.minY + pad, Math.max(0, b.width - pad * 2), Math.max(0, b.height - pad * 2));
  ctx.clip();

  ctx.font = `500 ${fontSize}px ${FONT_STACK}`;
  ctx.fillStyle = getContrastTextColor(stickyFill, theme, palette.stickyText);
  ctx.textBaseline = 'top';
  ctx.textAlign = 'left';

  const lines = wrapTextLines(ctx, obj.text || '', Math.max(10, b.width - pad * 2));
  lines.forEach((line, index) => {
    ctx.fillText(line, b.minX + pad, b.minY + pad + index * lineHeight);
  });
  ctx.restore();
}

function renderImage(ctx, obj, bitmapOverride = null, palette) {
  const b = getObjectLocalBounds(obj);
  const bitmap = bitmapOverride || imageCache.getBitmap(obj);

  ctx.save();
  drawRoundedRectPath(ctx, b.minX, b.minY, b.width, b.height, 4);
  ctx.clip();

  if (bitmap) {
    ctx.drawImage(bitmap, b.minX, b.minY, b.width, b.height);
  } else {
    ctx.fillStyle = palette.imagePlaceholderBg;
    ctx.fillRect(b.minX, b.minY, b.width, b.height);
    ctx.strokeStyle = palette.imagePlaceholderStroke;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(b.minX + b.width * 0.28, b.minY + b.height * 0.65);
    ctx.lineTo(b.minX + b.width * 0.45, b.minY + b.height * 0.48);
    ctx.lineTo(b.minX + b.width * 0.58, b.minY + b.height * 0.6);
    ctx.lineTo(b.minX + b.width * 0.72, b.minY + b.height * 0.42);
    ctx.stroke();
  }
  ctx.restore();

  drawRoundedRectPath(ctx, b.minX, b.minY, b.width, b.height, 4);
  ctx.strokeStyle = palette.imageBorder;
  ctx.lineWidth = 1;
  ctx.stroke();
}

function renderFrame(ctx, obj, theme, palette) {
  const b = getObjectLocalBounds(obj);
  const rawStroke = obj.strokeColor && obj.strokeColor !== 'transparent' ? obj.strokeColor : null;
  const strokeColor = rawStroke
    ? mapColorForTheme(rawStroke, theme, 'stroke')
    : palette.frameDefaultStroke;
  const hasFill = obj.fillColor && obj.fillColor !== 'transparent';

  ctx.save();
  drawRoundedRectPath(ctx, b.minX, b.minY, b.width, b.height, 10);
  if (hasFill) {
    ctx.fillStyle = mapColorForTheme(obj.fillColor, theme, 'frameFill');
    ctx.fill();
  } else {
    ctx.fillStyle = palette.frameDefaultFill;
    ctx.fill();
  }
  ctx.strokeStyle = strokeColor;
  ctx.lineWidth = Math.max(1, obj.strokeWidth || 1.5);
  ctx.setLineDash([6, 4]);
  ctx.stroke();
  ctx.restore();

  // Frame title label above the top-left edge
  const label = String(obj.label || 'Section').trim() || 'Section';
  ctx.save();
  ctx.font = `600 12px ${FONT_STACK}`;
  ctx.textBaseline = 'bottom';
  ctx.textAlign = 'left';
  ctx.fillStyle = strokeColor;
  ctx.fillText(label, b.minX + 4, b.minY - 6);
  ctx.restore();
}

export function renderObject(ctx, obj, options = {}) {
  if (!obj) {
    return;
  }

  const theme = normalizeTheme(options.theme);
  const palette = getCanvasThemeColors(theme);

  ctx.save();
  ctx.globalAlpha = options.opacity ?? obj.opacity ?? 1;

  const rotation = obj.rotation || 0;
  if (rotation) {
    const b = getObjectLocalBounds(obj);
    ctx.translate(b.cx, b.cy);
    ctx.rotate(rotation);
    ctx.translate(-b.cx, -b.cy);
  }

  switch (obj.type) {
    case 'pen':
      renderPen(ctx, obj, theme, palette);
      break;
    case 'rect':
      renderRect(ctx, obj, theme, palette);
      break;
    case 'ellipse':
      renderEllipse(ctx, obj, theme, palette);
      break;
    case 'diamond':
      renderDiamond(ctx, obj, theme, palette);
      break;
    case 'line':
      renderLine(ctx, obj, false, theme, palette);
      break;
    case 'arrow':
      renderLine(ctx, obj, true, theme, palette);
      break;
    case 'text':
      renderText(ctx, obj, theme, palette);
      break;
    case 'sticky':
      renderSticky(ctx, obj, theme, palette);
      break;
    case 'image':
      renderImage(ctx, obj, options.bitmap || null, palette);
      break;
    case 'frame':
      renderFrame(ctx, obj, theme, palette);
      break;
    default:
      break;
  }

  ctx.restore();
}

function drawBoundingOutline(ctx, bounds, zoom, color, lineDash = []) {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.5 / zoom;
  ctx.setLineDash(lineDash);
  ctx.strokeRect(bounds.minX, bounds.minY, bounds.width, bounds.height);
  ctx.restore();
}

function drawHandleBox(ctx, x, y, zoom, circular = false, palette) {
  const half = 4.2 / zoom;
  ctx.save();
  ctx.fillStyle = palette.handleFill;
  ctx.strokeStyle = palette.selection;
  ctx.lineWidth = 1.5 / zoom;
  if (circular) {
    ctx.beginPath();
    ctx.arc(x, y, half * 1.15, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  } else {
    ctx.fillRect(x - half, y - half, half * 2, half * 2);
    ctx.strokeRect(x - half, y - half, half * 2, half * 2);
  }
  ctx.restore();
}

export function renderSelectionOverlay(ctx, overlay, zoom = 1, theme = 'light') {
  const safeZoom = Math.max(0.1, zoom);
  const palette = getCanvasThemeColors(theme);

  // Hovered outline (subtle cue for select or red cue for eraser)
  if (overlay.hoveredObject) {
    const obj = overlay.hoveredObject;
    const isEraser = Boolean(overlay.eraserMode);
    ctx.save();
    if (obj.rotation) {
      const b = getObjectLocalBounds(obj);
      ctx.translate(b.cx, b.cy);
      ctx.rotate(obj.rotation);
      ctx.translate(-b.cx, -b.cy);
    }
    const b = getObjectLocalBounds(obj);
    drawBoundingOutline(
      ctx,
      b,
      safeZoom,
      isEraser ? palette.eraserHover : palette.hover,
      isEraser ? [4 / safeZoom, 3 / safeZoom] : [],
    );
    ctx.restore();
  }

  // Selected objects outline + transform handles (locked objects show a padlock badge without handles)
  const selected = overlay.selectedObjects || [];
  if (selected.length === 1) {
    const obj = selected[0];
    const isLocked = Boolean(obj.locked);
    if (obj.type === 'line' || obj.type === 'arrow') {
      if (isLocked) {
        const b = getObjectLocalBounds(obj);
        drawBoundingOutline(ctx, b, safeZoom, palette.lockedOutline, [4 / safeZoom, 3 / safeZoom]);
        drawLockBadge(ctx, b.maxX, b.minY, safeZoom, palette);
        return;
      }
      const endpoints = getArrowEndpointHandles(obj);
      if (endpoints) {
        drawHandleBox(ctx, endpoints.start.x, endpoints.start.y, safeZoom, true, palette);
        drawHandleBox(ctx, endpoints.end.x, endpoints.end.y, safeZoom, true, palette);
      }
      return;
    }

    const b = getObjectLocalBounds(obj);
    const includeRotate = !isLocked && canRotateObject(obj);
    const handles = isLocked ? {} : getTransformHandles(b, safeZoom, includeRotate);

    ctx.save();
    if (obj.rotation) {
      ctx.translate(b.cx, b.cy);
      ctx.rotate(obj.rotation);
      ctx.translate(-b.cx, -b.cy);
    }

    drawBoundingOutline(
      ctx,
      b,
      safeZoom,
      isLocked ? palette.lockedOutline : palette.selection,
      isLocked ? [4 / safeZoom, 3 / safeZoom] : [],
    );

    if (isLocked) {
      drawLockBadge(ctx, b.maxX, b.minY, safeZoom, palette);
    } else {
      if (includeRotate && handles.rotate) {
        ctx.strokeStyle = palette.selection;
        ctx.lineWidth = 1.25 / safeZoom;
        ctx.beginPath();
        ctx.moveTo(b.cx, b.minY);
        ctx.lineTo(handles.rotate.x, handles.rotate.y);
        ctx.stroke();
        drawHandleBox(ctx, handles.rotate.x, handles.rotate.y, safeZoom, true, palette);
      }

      for (const [name, pt] of Object.entries(handles)) {
        if (name === 'rotate') continue;
        drawHandleBox(ctx, pt.x, pt.y, safeZoom, false, palette);
      }
    }
    ctx.restore();
  } else if (selected.length > 1) {
    for (const obj of selected) {
      const b = getObjectLocalBounds(obj);
      ctx.save();
      if (obj.rotation) {
        ctx.translate(b.cx, b.cy);
        ctx.rotate(obj.rotation);
        ctx.translate(-b.cx, -b.cy);
      }
      drawBoundingOutline(ctx, b, safeZoom, palette.multiSelectOutline);
      ctx.restore();
    }

    const groupBounds = getSelectionBounds(selected);
    if (groupBounds) {
      drawBoundingOutline(ctx, groupBounds, safeZoom, palette.selection);
      const handles = getTransformHandles(groupBounds, safeZoom, false);
      for (const pt of Object.values(handles)) {
        drawHandleBox(ctx, pt.x, pt.y, safeZoom, false, palette);
      }
    }
  }

  // Marquee selection box
  if (overlay.marquee) {
    const m = overlay.marquee;
    ctx.save();
    ctx.fillStyle = palette.marqueeFill;
    ctx.strokeStyle = palette.selection;
    ctx.lineWidth = 1.25 / safeZoom;
    ctx.fillRect(m.minX, m.minY, m.width, m.height);
    ctx.strokeRect(m.minX, m.minY, m.width, m.height);
    ctx.restore();
  }
}

export function renderRemoteCursors(ctx, remotePeers = [], zoom = 1, theme = 'light') {
  if (!Array.isArray(remotePeers) || remotePeers.length === 0) {
    return;
  }
  const safeZoom = Math.max(0.1, zoom);
  const invScale = 1 / safeZoom;
  const palette = getCanvasThemeColors(theme);

  for (const peer of remotePeers) {
    if (!peer || !peer.cursor) {
      continue;
    }
    const { x, y } = peer.cursor;
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      continue;
    }

    const color = peer.color || '#2563eb';
    const label = String(peer.name || 'Guest').slice(0, 24);

    ctx.save();
    ctx.translate(x, y);
    ctx.scale(invScale, invScale);

    // Crisp pointer arrow
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(0, 15);
    ctx.lineTo(4.2, 11.4);
    ctx.lineTo(9.8, 11.8);
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();
    ctx.strokeStyle = palette.cursorStroke;
    ctx.lineWidth = 1.4;
    ctx.stroke();

    // Name tag beside cursor
    ctx.font = `600 11px ${FONT_STACK}`;
    const textWidth = ctx.measureText(label).width;
    const padX = 7;
    const pillW = textWidth + padX * 2;
    const pillH = 20;
    const pillX = 11;
    const pillY = 13;

    drawRoundedRectPath(ctx, pillX, pillY, pillW, pillH, 6);
    ctx.fillStyle = color;
    ctx.fill();

    ctx.fillStyle = '#ffffff';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.fillText(label, pillX + padX, pillY + pillH / 2 + 0.5);

    ctx.restore();
  }
}

export function renderSnapGuides(ctx, objects = [], activeAnchor = null, zoom = 1, theme = 'light') {
  const safeZoom = Math.max(0.1, zoom);
  const dotRadius = 4 / safeZoom;
  const palette = getCanvasThemeColors(theme);

  ctx.save();
  for (const obj of objects) {
    if (!isConnectableObject(obj)) {
      continue;
    }
    const anchors = getConnectionAnchors(obj);
    for (const pt of anchors) {
      const isActive =
        activeAnchor &&
        activeAnchor.objectId === pt.objectId &&
        activeAnchor.anchor === pt.anchor;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, isActive ? dotRadius * 1.45 : dotRadius, 0, Math.PI * 2);
      ctx.fillStyle = isActive ? palette.selection : palette.handleFill;
      ctx.fill();
      ctx.lineWidth = (isActive ? 2 : 1.5) / safeZoom;
      ctx.strokeStyle = isActive ? palette.handleFill : palette.selection;
      ctx.stroke();

      if (isActive) {
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, dotRadius * 2.15, 0, Math.PI * 2);
        ctx.strokeStyle = palette.snapRing;
        ctx.lineWidth = 2 / safeZoom;
        ctx.stroke();
      }
    }
  }
  ctx.restore();
}

function drawLockBadge(ctx, x, y, zoom, palette) {
  const safeZoom = Math.max(0.1, zoom);
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(1 / safeZoom, 1 / safeZoom);

  drawRoundedRectPath(ctx, -18, -20, 18, 18, 4);
  ctx.fillStyle = palette.lockBadgeBg;
  ctx.fill();

  ctx.strokeStyle = palette.lockBadgeFg;
  ctx.lineWidth = 1.5;
  ctx.strokeRect(-13, -10.5, 8, 5.5);
  ctx.beginPath();
  ctx.arc(-9, -10.5, 2.5, Math.PI, 0);
  ctx.stroke();
  ctx.restore();
}

export function renderAlignmentGuides(ctx, guides = [], zoom = 1, theme = 'light') {
  if (!Array.isArray(guides) || guides.length === 0) {
    return;
  }
  const safeZoom = Math.max(0.1, zoom);
  const palette = getCanvasThemeColors(theme);
  ctx.save();
  ctx.strokeStyle = palette.alignmentGuide;
  ctx.lineWidth = 1.15 / safeZoom;
  ctx.setLineDash([4 / safeZoom, 3 / safeZoom]);
  for (const guide of guides) {
    ctx.beginPath();
    if (guide.orientation === 'vertical') {
      ctx.moveTo(guide.pos, guide.start);
      ctx.lineTo(guide.pos, guide.end);
    } else {
      ctx.moveTo(guide.start, guide.pos);
      ctx.lineTo(guide.end, guide.pos);
    }
    ctx.stroke();
  }
  ctx.restore();
}

export function renderQuickCreateHandles(
  ctx,
  selectedObjects = [],
  { hoveredDirection = null, isDragging = false, zoom = 1, theme = 'light' } = {},
) {
  if (isDragging || !Array.isArray(selectedObjects) || selectedObjects.length !== 1) {
    return;
  }
  const target = selectedObjects[0];
  if (!isQuickCreateEligible(target)) {
    return;
  }
  const safeZoom = Math.max(0.1, zoom);
  const handles = getQuickCreateHandles(target, safeZoom);
  const plusHalf = 4.2 / safeZoom;
  const palette = getCanvasThemeColors(theme);

  ctx.save();
  for (const handle of handles) {
    const isHovered = hoveredDirection === handle.direction;
    const r = isHovered ? handle.radius * 1.12 : handle.radius;

    ctx.beginPath();
    ctx.arc(handle.x, handle.y, r, 0, Math.PI * 2);
    ctx.fillStyle = isHovered ? palette.selection : palette.quickCreateBg;
    ctx.fill();
    ctx.lineWidth = (isHovered ? 1.5 : 1.25) / safeZoom;
    ctx.strokeStyle = isHovered ? palette.selection : palette.quickCreateBorder;
    ctx.stroke();

    ctx.beginPath();
    ctx.strokeStyle = isHovered ? palette.handleFill : palette.selection;
    ctx.lineWidth = 1.6 / safeZoom;
    ctx.lineCap = 'round';
    ctx.moveTo(handle.x - plusHalf, handle.y);
    ctx.lineTo(handle.x + plusHalf, handle.y);
    ctx.moveTo(handle.x, handle.y - plusHalf);
    ctx.lineTo(handle.x, handle.y + plusHalf);
    ctx.stroke();
  }
  ctx.restore();
}

export const LASER_TRAIL_TTL_MS = 750;

export function renderLaserTrails(ctx, trailsMap, now = performance.now(), zoom = 1) {
  if (!trailsMap || trailsMap.size === 0) {
    return false;
  }
  const safeZoom = Math.max(0.1, zoom);
  const invScale = 1 / safeZoom;
  let hasActive = false;

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  for (const [peerId, entry] of trailsMap.entries()) {
    const pts = (entry.points || []).filter((p) => now - p.t < LASER_TRAIL_TTL_MS);
    if (pts.length === 0) {
      trailsMap.delete(peerId);
      continue;
    }
    entry.points = pts;
    hasActive = true;

    const color = entry.color || '#ef4444';

    // Fading glowing ribbon segments
    for (let i = 1; i < pts.length; i += 1) {
      const p0 = pts[i - 1];
      const p1 = pts[i];
      const ageRatio = Math.max(0, 1 - (now - p1.t) / LASER_TRAIL_TTL_MS);
      if (ageRatio <= 0) continue;

      ctx.strokeStyle = color;
      ctx.globalAlpha = ageRatio * 0.28;
      ctx.lineWidth = (9 * ageRatio + 2) * invScale;
      ctx.beginPath();
      ctx.moveTo(p0.x, p0.y);
      ctx.lineTo(p1.x, p1.y);
      ctx.stroke();

      ctx.strokeStyle = '#ffffff';
      ctx.globalAlpha = ageRatio * 0.9;
      ctx.lineWidth = Math.max(1, 2.6 * ageRatio) * invScale;
      ctx.beginPath();
      ctx.moveTo(p0.x, p0.y);
      ctx.lineTo(p1.x, p1.y);
      ctx.stroke();
    }

    // Crisp glowing tip dot
    const tip = pts[pts.length - 1];
    const tipAlpha = Math.max(0, 1 - (now - tip.t) / LASER_TRAIL_TTL_MS);
    if (tipAlpha > 0) {
      ctx.globalAlpha = tipAlpha * 0.35;
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(tip.x, tip.y, 10 * invScale, 0, Math.PI * 2);
      ctx.fill();

      ctx.globalAlpha = tipAlpha;
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(tip.x, tip.y, 4.5 * invScale, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(tip.x, tip.y, 2 * invScale, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  ctx.restore();
  return hasActive;
}
