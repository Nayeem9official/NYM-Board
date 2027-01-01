import { createBoardObject, OBJECT_TYPES } from '../objects/document-schema.js';
import { getObjectBounds } from '../objects/object-geometry.js';
import { createId } from '../utils/ids.js';

export const MAX_MERMAID_INPUT_CHARS = 12000;
export const MAX_MERMAID_NODES = 60;
export const MAX_MERMAID_EDGES = 120;

const HEADER_PATTERN = /^(?:flowchart|graph)\s+(TD|TB|BT|LR|RL)\b/i;
const EDGE_OP_PATTERN = /^(?:--+>|\.-+>|\.-+>|==+>|-->|-\.->|==>|--\s+[^-]+\s+-->|---+)/;
const NODE_ID_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,47}/;

function cleanLabel(raw) {
  let label = String(raw || '').trim();
  if (
    (label.startsWith('"') && label.endsWith('"')) ||
    (label.startsWith("'") && label.endsWith("'"))
  ) {
    label = label.slice(1, -1);
  }
  return label
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 120);
}

/**
 * Extracts raw Mermaid flowchart text from an LLM response that may include
 * markdown code fences or conversational wrapper text.
 */
export function extractMermaidFromAiResponse(rawText) {
  const text = String(rawText || '').trim();
  if (!text) {
    return '';
  }

  const fenceMatch = text.match(/```(?:mermaid)?\s*([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1]) {
    return fenceMatch[1].trim().slice(0, MAX_MERMAID_INPUT_CHARS);
  }

  const lines = text.split(/\r?\n/);
  const startIdx = lines.findIndex((line) => HEADER_PATTERN.test(line.trim()));
  if (startIdx >= 0) {
    return lines.slice(startIdx).join('\n').trim().slice(0, MAX_MERMAID_INPUT_CHARS);
  }

  return text.slice(0, MAX_MERMAID_INPUT_CHARS);
}

/**
 * Parses a single node token starting at `segment[0]` (e.g. `A[Client]`, `B("API")`,
 * `C{Valid?}`, `D((End))`, or bare `A`). Returns `{ node, rest }` or `null`.
 */
function parseNodeToken(segment) {
  const trimmed = segment.trimStart();
  const idMatch = trimmed.match(NODE_ID_PATTERN);
  if (!idMatch) {
    return null;
  }
  const id = idMatch[0];
  let rest = trimmed.slice(id.length);
  let shape = null;
  let label = null;

  const shapeSpecs = [
    { open: '([', close: '])', shape: 'ellipse' },
    { open: '((', close: '))', shape: 'ellipse' },
    { open: '{{', close: '}}', shape: 'diamond' },
    { open: '[[', close: ']]', shape: 'rect' },
    { open: '[', close: ']', shape: 'rect' },
    { open: '(', close: ')', shape: 'ellipse' },
    { open: '{', close: '}', shape: 'diamond' },
  ];

  for (const spec of shapeSpecs) {
    if (rest.startsWith(spec.open)) {
      const closeIdx = rest.indexOf(spec.close, spec.open.length);
      if (closeIdx !== -1) {
        label = cleanLabel(rest.slice(spec.open.length, closeIdx));
        shape = spec.shape;
        rest = rest.slice(closeIdx + spec.close.length);
        break;
      }
    }
  }

  return {
    node: { id, shape, label },
    rest: rest.trimStart(),
  };
}

/**
 * Parses a single edge operator starting at `segment[0]`.
 * Supports `-->`, `-->|Label|`, `-- Label -->`, `-.->`, `==>`, and `---`.
 */
function parseEdgeToken(segment) {
  const trimmed = segment.trimStart();
  if (!trimmed) {
    return null;
  }

  // Case 1: `-- Label -->` or `-- Label ---`
  const labeledDash = trimmed.match(/^--\s+([^->\n]{1,60}?)\s+(-->|---|-\.->|==>)/);
  if (labeledDash) {
    const kind = labeledDash[2] === '---' ? 'line' : 'arrow';
    return {
      edge: { kind, label: cleanLabel(labeledDash[1]) },
      rest: trimmed.slice(labeledDash[0].length).trimStart(),
    };
  }

  // Case 2: Standard arrow/line followed by optional `|Label|`
  const opMatch = trimmed.match(EDGE_OP_PATTERN);
  if (!opMatch) {
    return null;
  }
  const op = opMatch[0];
  let rest = trimmed.slice(op.length).trimStart();
  let label = '';
  if (rest.startsWith('|')) {
    const endPipe = rest.indexOf('|', 1);
    if (endPipe !== -1) {
      label = cleanLabel(rest.slice(1, endPipe));
      rest = rest.slice(endPipe + 1).trimStart();
    }
  }

  const kind = op.startsWith('---') && !op.includes('>') ? 'line' : 'arrow';
  return { edge: { kind, label }, rest };
}

/**
 * Parses Mermaid flowchart syntax into normalized nodes, edges, and direction.
 */
export function parseMermaidFlowchart(rawSource) {
  const source = extractMermaidFromAiResponse(rawSource);
  if (!source) {
    return {
      direction: 'TD',
      nodes: [],
      edges: [],
      warnings: ['Paste Mermaid flowchart syntax (for example: graph TD\\n  A[Start] --> B[End]).'],
    };
  }

  if (String(rawSource || '').length > MAX_MERMAID_INPUT_CHARS) {
    return {
      direction: 'TD',
      nodes: [],
      edges: [],
      warnings: [`Input exceeds ${MAX_MERMAID_INPUT_CHARS.toLocaleString()} characters.`],
    };
  }

  const warnings = [];
  const nodeMap = new Map();
  const edges = [];
  let direction = 'TD';
  let sawHeader = false;

  const upsertNode = (token) => {
    const existing = nodeMap.get(token.id);
    if (!existing) {
      if (nodeMap.size >= MAX_MERMAID_NODES) {
        if (!warnings.some((w) => w.includes('Maximum node'))) {
          warnings.push(`Maximum node limit (${MAX_MERMAID_NODES}) reached; extra nodes skipped.`);
        }
        return false;
      }
      nodeMap.set(token.id, {
        id: token.id,
        label: token.label !== null && token.label !== '' ? token.label : token.id,
        shape: token.shape || 'rect',
      });
      return true;
    }
    if (token.shape) {
      existing.shape = token.shape;
    }
    if (token.label !== null && token.label !== '') {
      existing.label = token.label;
    }
    return true;
  };

  // Support semicolon-separated statements on a single line
  const rawLines = source.split(/\r?\n|;/);

  for (const rawLine of rawLines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('%%')) {
      continue;
    }

    const headerMatch = line.match(HEADER_PATTERN);
    if (headerMatch) {
      const dir = headerMatch[1].toUpperCase();
      direction = dir === 'TB' ? 'TD' : dir;
      sawHeader = true;
      continue;
    }

    // Safely skip styling / structural directives that don't define nodes
    if (/^(?:subgraph\b|end\b|classDef\b|class\b|style\b|linkStyle\b|click\b|direction\b)/i.test(line)) {
      continue;
    }

    let cursor = line;
    const first = parseNodeToken(cursor);
    if (!first) {
      continue;
    }
    if (!upsertNode(first.node)) {
      continue;
    }

    let prevId = first.node.id;
    cursor = first.rest;

    // Follow chained edges like `A[Client] --> B[Gateway] -->|TLS| C[Service]`
    while (cursor.length > 0) {
      const edgeParsed = parseEdgeToken(cursor);
      if (!edgeParsed) {
        break;
      }
      const nextParsed = parseNodeToken(edgeParsed.rest);
      if (!nextParsed) {
        break;
      }
      if (!upsertNode(nextParsed.node)) {
        break;
      }
      if (edges.length >= MAX_MERMAID_EDGES) {
        if (!warnings.some((w) => w.includes('Maximum edge'))) {
          warnings.push(`Maximum edge limit (${MAX_MERMAID_EDGES}) reached; extra edges skipped.`);
        }
        break;
      }
      edges.push({
        from: prevId,
        to: nextParsed.node.id,
        label: edgeParsed.edge.label,
        kind: edgeParsed.edge.kind,
      });
      prevId = nextParsed.node.id;
      cursor = nextParsed.rest;
    }
  }

  if (!sawHeader && nodeMap.size === 0) {
    warnings.push('No Mermaid flowchart header or valid nodes found.');
  }

  return {
    direction,
    nodes: Array.from(nodeMap.values()),
    edges,
    warnings,
  };
}

function estimateNodeSize(node) {
  const lines = node.label.split('\n');
  const maxLineLen = Math.max(4, ...lines.map((l) => l.length));
  if (node.shape === 'diamond') {
    const size = Math.min(140, Math.max(92, maxLineLen * 7.5 + 32));
    return { width: Math.round(size), height: Math.round(size) };
  }
  const width = Math.min(240, Math.max(128, maxLineLen * 8.4 + 40));
  const height = Math.min(120, Math.max(58, lines.length * 20 + 30));
  return { width: Math.round(width), height: Math.round(height) };
}

function assignRanks(nodes, edges) {
  const inDegree = new Map();
  const outgoing = new Map();
  for (const node of nodes) {
    inDegree.set(node.id, 0);
    outgoing.set(node.id, []);
  }
  for (const edge of edges) {
    if (edge.from === edge.to) continue;
    if (!inDegree.has(edge.from) || !inDegree.has(edge.to)) continue;
    outgoing.get(edge.from).push(edge.to);
    inDegree.set(edge.to, inDegree.get(edge.to) + 1);
  }

  const ranks = new Map();
  const queue = [];
  for (const node of nodes) {
    if (inDegree.get(node.id) === 0) {
      ranks.set(node.id, 0);
      queue.push(node.id);
    }
  }
  // Cycle fallback: start from first node if every node has incoming edge
  if (queue.length === 0 && nodes.length > 0) {
    ranks.set(nodes[0].id, 0);
    queue.push(nodes[0].id);
  }

  const maxRankCap = nodes.length;
  while (queue.length > 0) {
    const current = queue.shift();
    const curRank = ranks.get(current) ?? 0;
    for (const nextId of outgoing.get(current) || []) {
      const candidateRank = Math.min(maxRankCap, curRank + 1);
      const prevRank = ranks.get(nextId);
      if (prevRank === undefined || candidateRank > prevRank) {
        if (prevRank === undefined || candidateRank < maxRankCap) {
          ranks.set(nextId, candidateRank);
          if (queue.length < nodes.length * 4) {
            queue.push(nextId);
          }
        }
      }
    }
  }

  for (const node of nodes) {
    if (!ranks.has(node.id)) {
      ranks.set(node.id, 0);
    }
  }
  return ranks;
}

function getEdgeAnchorSides(sourceCenter, targetCenter, direction) {
  const isHorizontal = direction === 'LR' || direction === 'RL';
  if (isHorizontal) {
    if (Math.abs(targetCenter.x - sourceCenter.x) >= Math.abs(targetCenter.y - sourceCenter.y) * 0.5) {
      return targetCenter.x >= sourceCenter.x
        ? { from: 'right', to: 'left' }
        : { from: 'left', to: 'right' };
    }
    return targetCenter.y >= sourceCenter.y
      ? { from: 'bottom', to: 'top' }
      : { from: 'top', to: 'bottom' };
  }
  if (Math.abs(targetCenter.y - sourceCenter.y) >= Math.abs(targetCenter.x - sourceCenter.x) * 0.5) {
    return targetCenter.y >= sourceCenter.y
      ? { from: 'bottom', to: 'top' }
      : { from: 'top', to: 'bottom' };
  }
  return targetCenter.x >= sourceCenter.x
    ? { from: 'right', to: 'left' }
    : { from: 'left', to: 'right' };
}

function anchorPoint(box, side) {
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  switch (side) {
    case 'top':
      return { x: cx, y: box.y };
    case 'bottom':
      return { x: cx, y: box.y + box.height };
    case 'left':
      return { x: box.x, y: cy };
    case 'right':
      return { x: box.x + box.width, y: cy };
    default:
      return { x: cx, y: cy };
  }
}

/**
 * Converts Mermaid flowchart syntax into auto-laid-out, schema-validated board
 * objects centered around `(centerX, centerY)`.
 */
export function mermaidToBoardObjects(rawSource, { centerX = 0, centerY = 0 } = {}) {
  const parsed = parseMermaidFlowchart(rawSource);
  if (parsed.nodes.length === 0) {
    return {
      ...parsed,
      objects: [],
    };
  }

  const ranks = assignRanks(parsed.nodes, parsed.edges);
  const layers = new Map();
  let maxRank = 0;
  for (const node of parsed.nodes) {
    const r = ranks.get(node.id) ?? 0;
    maxRank = Math.max(maxRank, r);
    if (!layers.has(r)) {
      layers.set(r, []);
    }
    layers.get(r).push({ ...node, ...estimateNodeSize(node) });
  }

  const isHorizontal = parsed.direction === 'LR' || parsed.direction === 'RL';
  const isReversed = parsed.direction === 'BT' || parsed.direction === 'RL';
  const layerGap = isHorizontal ? 96 : 84;
  const itemGap = isHorizontal ? 44 : 52;

  const placed = new Map();
  let primaryCursor = 0;

  for (let r = 0; r <= maxRank; r += 1) {
    const layerIndex = isReversed ? maxRank - r : r;
    const items = layers.get(layerIndex) || [];
    if (items.length === 0) continue;

    const layerThickness = Math.max(...items.map((n) => (isHorizontal ? n.width : n.height)));
    const totalCross =
      items.reduce((sum, n) => sum + (isHorizontal ? n.height : n.width), 0) +
      Math.max(0, items.length - 1) * itemGap;
    let crossCursor = -totalCross / 2;

    for (const item of items) {
      const x = isHorizontal
        ? primaryCursor + (layerThickness - item.width) / 2
        : crossCursor;
      const y = isHorizontal
        ? crossCursor
        : primaryCursor + (layerThickness - item.height) / 2;
      placed.set(item.id, {
        ...item,
        x: Math.round(x),
        y: Math.round(y),
      });
      crossCursor += (isHorizontal ? item.height : item.width) + itemGap;
    }

    primaryCursor += layerThickness + layerGap;
  }

  const rawObjects = [];
  const createdByKey = new Map();

  for (const node of placed.values()) {
    const objectId = createId(node.shape === 'ellipse' ? 'ellipse' : 'rect');
    const isDiamond = node.shape === 'diamond';
    const isEllipse = node.shape === 'ellipse';
    const fillColor = isDiamond ? '#fef3c7' : isEllipse ? '#eff6ff' : '#ffffff';
    const strokeColor = isDiamond ? '#d97706' : isEllipse ? '#2563eb' : '#1e293b';

    const shapeObj = createBoardObject(
      isEllipse ? OBJECT_TYPES.ELLIPSE : OBJECT_TYPES.RECT,
      {
        id: objectId,
        x: node.x,
        y: node.y,
        width: node.width,
        height: node.height,
        fillColor,
        strokeColor,
        strokeWidth: 2,
        rotation: isDiamond ? Math.PI / 4 : 0,
      },
    );
    rawObjects.push(shapeObj);
    createdByKey.set(node.id, shapeObj);

    const fontSize = 13;
    const lines = node.label.split('\n');
    const estW = Math.max(...lines.map((l) => l.length)) * fontSize * 0.56;
    const estH = lines.length * fontSize * 1.25;
    rawObjects.push(
      createBoardObject(OBJECT_TYPES.TEXT, {
        id: createId('text'),
        x: Math.round(node.x + Math.max(6, (node.width - estW) / 2)),
        y: Math.round(node.y + Math.max(6, (node.height - estH) / 2)),
        text: node.label,
        fontSize,
        strokeColor: '#0f172a',
        fillColor: 'transparent',
        strokeWidth: 0,
      }),
    );
  }

  for (const edge of parsed.edges) {
    const source = createdByKey.get(edge.from);
    const target = createdByKey.get(edge.to);
    if (!source || !target) continue;

    const sCenter = { x: source.x + source.width / 2, y: source.y + source.height / 2 };
    const tCenter = { x: target.x + target.width / 2, y: target.y + target.height / 2 };
    const sides = getEdgeAnchorSides(sCenter, tCenter, parsed.direction);
    const p1 = anchorPoint(source, sides.from);
    const p2 = anchorPoint(target, sides.to);

    rawObjects.push(
      createBoardObject(edge.kind === 'line' ? OBJECT_TYPES.LINE : OBJECT_TYPES.ARROW, {
        id: createId(edge.kind === 'line' ? 'line' : 'arrow'),
        x: p1.x,
        y: p1.y,
        x2: p2.x,
        y2: p2.y,
        strokeColor: '#475569',
        fillColor: 'transparent',
        strokeWidth: 2,
        startAnchor: { objectId: source.id, anchor: sides.from },
        endAnchor: { objectId: target.id, anchor: sides.to },
      }),
    );

    if (edge.label) {
      rawObjects.push(
        createBoardObject(OBJECT_TYPES.TEXT, {
          id: createId('text'),
          x: Math.round((p1.x + p2.x) / 2 - edge.label.length * 3),
          y: Math.round((p1.y + p2.y) / 2 - 14),
          text: edge.label,
          fontSize: 11,
          strokeColor: '#334155',
          fillColor: 'transparent',
          strokeWidth: 0,
        }),
      );
    }
  }

  // Center the generated diagram around the user's current viewport center
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const obj of rawObjects) {
    const b = getObjectBounds(obj);
    if (!b) continue;
    minX = Math.min(minX, b.minX);
    minY = Math.min(minY, b.minY);
    maxX = Math.max(maxX, b.maxX);
    maxY = Math.max(maxY, b.maxY);
  }
  const dx = Number.isFinite(minX) ? Math.round(centerX - (minX + maxX) / 2) : 0;
  const dy = Number.isFinite(minY) ? Math.round(centerY - (minY + maxY) / 2) : 0;

  const objects = rawObjects.map((obj) => {
    const moved = { ...obj, x: obj.x + dx, y: obj.y + dy };
    if (obj.type === OBJECT_TYPES.LINE || obj.type === OBJECT_TYPES.ARROW) {
      moved.x2 = obj.x2 + dx;
      moved.y2 = obj.y2 + dy;
    }
    return moved;
  });

  return {
    ...parsed,
    objects,
  };
}
