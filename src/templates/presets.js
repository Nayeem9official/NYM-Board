import { createBoardObject, OBJECT_TYPES } from '../objects/document-schema.js';
import { getObjectBounds } from '../objects/object-geometry.js';
import { createId } from '../utils/ids.js';

/**
 * Computes the anchor point on the edge of a bounded node for clean connector endpoints.
 */
function nodeAnchorPoint(node, side) {
  const cx = node.x + node.width / 2;
  const cy = node.y + node.height / 2;
  switch (side) {
    case 'top':
      return { x: cx, y: node.y };
    case 'bottom':
      return { x: cx, y: node.y + node.height };
    case 'left':
      return { x: node.x, y: cy };
    case 'right':
      return { x: node.x + node.width, y: cy };
    default:
      return { x: cx, y: cy };
  }
}

/**
 * Creates a fresh local builder context so every insertion generates unique CRDT IDs.
 */
function createBuilder() {
  const objects = [];
  const nodes = new Map();

  function add(type, props = {}, ref = null) {
    const obj = createBoardObject(type, {
      ...props,
      id: props.id || createId(type),
    });
    objects.push(obj);
    if (ref) {
      nodes.set(ref, obj);
    }
    return obj;
  }

  function frame(x, y, width, height, label, opts = {}) {
    return add(OBJECT_TYPES.FRAME, {
      x,
      y,
      width,
      height,
      label,
      strokeColor: opts.strokeColor || '#64748b',
      fillColor: opts.fillColor || 'transparent',
      strokeWidth: opts.strokeWidth ?? 1.5,
    }, opts.ref);
  }

  function box(ref, x, y, width, height, label, opts = {}) {
    const fill = opts.fillColor || '#ffffff';
    const stroke = opts.strokeColor || '#1e293b';
    return add(
      OBJECT_TYPES.RECT,
      {
        x,
        y,
        width,
        height,
        fillColor: fill,
        strokeColor: stroke,
        strokeWidth: opts.strokeWidth ?? 2,
        rotation: opts.rotation ?? 0,
        ...(label ? { text: label, fontSize: opts.fontSize ?? 14 } : {}),
      },
      ref,
    );
  }

  function oval(ref, x, y, width, height, label, opts = {}) {
    const fill = opts.fillColor || '#eff6ff';
    const stroke = opts.strokeColor || '#2563eb';
    return add(
      OBJECT_TYPES.ELLIPSE,
      {
        x,
        y,
        width,
        height,
        fillColor: fill,
        strokeColor: stroke,
        strokeWidth: opts.strokeWidth ?? 2,
        ...(label ? { text: label, fontSize: opts.fontSize ?? 14 } : {}),
      },
      ref,
    );
  }

  function sticky(x, y, width, height, text, fillColor = '#fef3c7', opts = {}) {
    return add(OBJECT_TYPES.STICKY, {
      x,
      y,
      width,
      height,
      text,
      fillColor,
      strokeColor: opts.strokeColor || '#334155',
      strokeWidth: 1,
      fontSize: opts.fontSize ?? 13,
    }, opts.ref);
  }

  function label(x, y, text, opts = {}) {
    return add(OBJECT_TYPES.TEXT, {
      x,
      y,
      text,
      fontSize: opts.fontSize ?? 13,
      strokeColor: opts.color || '#334155',
      fillColor: 'transparent',
      strokeWidth: 0,
    });
  }

  function arrow(fromRef, fromSide, toRef, toSide, opts = {}) {
    const source = nodes.get(fromRef);
    const target = nodes.get(toRef);
    if (!source || !target) {
      return null;
    }
    const p1 = nodeAnchorPoint(source, fromSide);
    const p2 = nodeAnchorPoint(target, toSide);
    return add(OBJECT_TYPES.ARROW, {
      x: p1.x,
      y: p1.y,
      x2: p2.x,
      y2: p2.y,
      strokeColor: opts.strokeColor || '#475569',
      fillColor: 'transparent',
      strokeWidth: opts.strokeWidth ?? 2,
      routing: opts.routing || 'elbow',
      startAnchor: { objectId: source.id, anchor: fromSide },
      endAnchor: { objectId: target.id, anchor: toSide },
    });
  }

  function diamond(ref, cx, cy, size, labelText, opts = {}) {
    const x = cx - size / 2;
    const y = cy - size / 2;
    return add(
      OBJECT_TYPES.DIAMOND,
      {
        x,
        y,
        width: size,
        height: size,
        fillColor: opts.fillColor || '#fef3c7',
        strokeColor: opts.strokeColor || '#d97706',
        strokeWidth: 2,
        ...(labelText ? { text: labelText, fontSize: opts.fontSize ?? 13 } : {}),
      },
      ref,
    );
  }

  return { objects, frame, box, oval, sticky, label, arrow, diamond };
}

function buildSystemArchitecture() {
  const b = createBuilder();
  b.frame(0, 0, 960, 420, 'System Architecture');

  b.box('client', 40, 175, 145, 72, 'Web / Mobile\nClient', {
    fillColor: '#eff6ff',
    strokeColor: '#2563eb',
  });
  b.box('gateway', 250, 175, 145, 72, 'API Gateway\n(Auth & TLS)', {
    fillColor: '#f8fafc',
    strokeColor: '#0f172a',
  });

  b.box('auth', 470, 65, 165, 68, 'Auth Service\n(Tokens / Keys)', {
    fillColor: '#f0fdf4',
    strokeColor: '#059669',
  });
  b.box('core', 470, 177, 165, 68, 'Core API\nService', {
    fillColor: '#f0fdf4',
    strokeColor: '#059669',
  });
  b.box('worker', 470, 290, 165, 68, 'Async Worker\nQueue', {
    fillColor: '#f0fdf4',
    strokeColor: '#059669',
  });

  b.box('db', 720, 110, 180, 74, 'Primary DB\n(PostgreSQL)', {
    fillColor: '#fef3c7',
    strokeColor: '#d97706',
  });
  b.box('cache', 720, 240, 180, 74, 'Cache / PubSub\n(Redis)', {
    fillColor: '#fee2e2',
    strokeColor: '#dc2626',
  });

  b.arrow('client', 'right', 'gateway', 'left');
  b.arrow('gateway', 'right', 'auth', 'left');
  b.arrow('gateway', 'right', 'core', 'left');
  b.arrow('gateway', 'right', 'worker', 'left');
  b.arrow('auth', 'right', 'db', 'left');
  b.arrow('core', 'right', 'db', 'left');
  b.arrow('core', 'right', 'cache', 'left');
  b.arrow('worker', 'right', 'cache', 'left');

  return b.objects;
}

function buildSoftwareFlowchart() {
  const b = createBuilder();
  b.frame(0, 0, 760, 560, 'Software Flowchart');

  b.oval('start', 180, 46, 140, 56, 'Start', { fillColor: '#dcfce7', strokeColor: '#059669' });
  b.box('receive', 155, 138, 190, 62, 'Receive Input', { fillColor: '#eff6ff', strokeColor: '#2563eb' });
  b.diamond('valid', 250, 292, 92, 'Valid?');
  b.box('process', 155, 382, 190, 62, 'Process & Save', { fillColor: '#f8fafc', strokeColor: '#0f172a' });
  b.box('error', 435, 261, 180, 62, 'Return Error\n& Log Event', { fillColor: '#fee2e2', strokeColor: '#dc2626' });
  b.oval('end', 180, 476, 140, 56, 'End', { fillColor: '#f1f5f9', strokeColor: '#475569' });

  b.arrow('start', 'bottom', 'receive', 'top');
  b.arrow('receive', 'bottom', 'valid', 'top');
  b.arrow('valid', 'bottom', 'process', 'top');
  b.label(262, 344, 'Yes', { fontSize: 12, color: '#059669' });
  b.arrow('valid', 'right', 'error', 'left');
  b.label(346, 268, 'No', { fontSize: 12, color: '#dc2626' });
  b.arrow('process', 'bottom', 'end', 'top');
  b.arrow('error', 'bottom', 'end', 'right');

  return b.objects;
}

function buildKanbanBoard() {
  const b = createBuilder();
  const colWidth = 230;
  const colHeight = 460;
  const gap = 24;

  const columns = [
    {
      title: 'Backlog',
      color: '#64748b',
      notes: [
        ['Define API contract\nfor webhook sync', '#fef3c7'],
        ['Audit keyboard nav\non mobile toolbar', '#e0f2fe'],
        ['Plan Q2 roadmap\nreview deck', '#f3e8ff'],
      ],
    },
    {
      title: 'In Progress',
      color: '#2563eb',
      notes: [
        ['Implement CRDT\ngrouping shortcut', '#fef3c7'],
        ['Benchmark canvas\nculling at 1k nodes', '#dcfce7'],
      ],
    },
    {
      title: 'Review',
      color: '#d97706',
      notes: [
        ['Verify CSP headers\non Pages preview', '#fee2e2'],
        ['QA follow-user\nspotlight mode', '#e0f2fe'],
      ],
    },
    {
      title: 'Done',
      color: '#059669',
      notes: [
        ['Ship offline PWA\nauto-activation', '#dcfce7'],
        ['Add IndexedDB\nfallback adapter', '#dcfce7'],
      ],
    },
  ];

  columns.forEach((col, colIndex) => {
    const x = colIndex * (colWidth + gap);
    b.frame(x, 0, colWidth, colHeight, col.title, { strokeColor: col.color });
    col.notes.forEach(([text, fill], noteIndex) => {
      b.sticky(x + 20, 44 + noteIndex * 130, colWidth - 40, 108, text, fill);
    });
  });

  return b.objects;
}

function buildMindMap() {
  const b = createBuilder();

  b.oval('center', 340, 200, 190, 96, 'Central Topic', {
    fillColor: '#eff6ff',
    strokeColor: '#2563eb',
    fontSize: 16,
  });

  b.box('b1', 60, 40, 175, 68, 'Users & Needs', { fillColor: '#fef3c7', strokeColor: '#d97706' });
  b.sticky(20, 126, 170, 86, 'Interviews &\nkey pain points', '#fef3c7');

  b.box('b2', 640, 40, 175, 68, 'Core Features', { fillColor: '#dcfce7', strokeColor: '#059669' });
  b.sticky(690, 126, 170, 86, 'MVP scope &\nquick wins', '#dcfce7');

  b.box('b3', 60, 388, 175, 68, 'Growth', { fillColor: '#f3e8ff', strokeColor: '#7c3aed' });
  b.sticky(20, 286, 170, 86, 'Channels &\nonboarding funnel', '#f3e8ff');

  b.box('b4', 640, 388, 175, 68, 'Operations', { fillColor: '#fee2e2', strokeColor: '#dc2626' });
  b.sticky(690, 286, 170, 86, 'Reliability &\nsupport metrics', '#fee2e2');

  b.arrow('center', 'left', 'b1', 'bottom', { strokeColor: '#d97706' });
  b.arrow('center', 'right', 'b2', 'bottom', { strokeColor: '#059669' });
  b.arrow('center', 'left', 'b3', 'top', { strokeColor: '#7c3aed' });
  b.arrow('center', 'right', 'b4', 'top', { strokeColor: '#dc2626' });

  return b.objects;
}

function buildUserJourneyFlow() {
  const b = createBuilder();
  const stageW = 190;
  const gap = 36;
  const stages = [
    ['Discover', 'Lands from link or\nshared invite', '#eff6ff', '#2563eb'],
    ['Onboard', 'Opens board with\nzero signup friction', '#e0f2fe', '#0284c7'],
    ['Create', 'Sketches diagram\nor drops a template', '#fef3c7', '#d97706'],
    ['Collaborate', 'Invites teammates\nin real time', '#dcfce7', '#059669'],
    ['Retain', 'Exports & returns\nto saved boards', '#f3e8ff', '#7c3aed'],
  ];

  b.frame(0, 0, stages.length * stageW + (stages.length - 1) * gap + 48, 300, 'User Journey Flow');

  stages.forEach(([title, desc, fill, stroke], idx) => {
    const x = 24 + idx * (stageW + gap);
    const ref = `stage_${idx}`;
    b.box(ref, x, 54, stageW, 56, title, { fillColor: fill, strokeColor: stroke });
    b.sticky(x + 6, 134, stageW - 12, 126, desc, fill);
    if (idx > 0) {
      b.arrow(`stage_${idx - 1}`, 'right', ref, 'left', { strokeColor: '#64748b' });
    }
  });

  return b.objects;
}

function buildDatabaseErd() {
  const b = createBuilder();
  b.frame(0, 0, 860, 470, 'Database ERD Schema');

  function entity(ref, x, y, title, fields, accent) {
    const headerH = 38;
    const bodyH = Math.max(90, fields.length * 22 + 24);
    b.box(`${ref}_hdr`, x, y, 210, headerH, title, {
      fillColor: accent,
      strokeColor: '#0f172a',
      textColor: '#ffffff',
      fontSize: 13,
    });
    b.box(ref, x, y + headerH, 210, bodyH, '', {
      fillColor: '#ffffff',
      strokeColor: '#0f172a',
    });
    b.label(x + 14, y + headerH + 12, fields.join('\n'), {
      fontSize: 12,
      color: '#1e293b',
    });
  }

  entity(
    'users',
    40,
    56,
    'users',
    ['PK  id : uuid', '    email : text (uniq)', '    name : text', '    created_at : ts'],
    '#1e293b',
  );
  entity(
    'workspaces',
    325,
    56,
    'workspaces',
    ['PK  id : uuid', 'FK  owner_id : uuid', '    title : text', '    plan : text'],
    '#2563eb',
  );
  entity(
    'memberships',
    40,
    274,
    'memberships',
    ['PK  id : uuid', 'FK  user_id : uuid', 'FK  workspace_id : uuid', '    role : text'],
    '#059669',
  );
  entity(
    'boards',
    610,
    160,
    'boards',
    ['PK  id : uuid', 'FK  workspace_id : uuid', '    title : text', '    yjs_state : bytea', '    updated_at : ts'],
    '#d97706',
  );

  b.arrow('users', 'right', 'workspaces', 'left', { strokeColor: '#2563eb' });
  b.label(262, 66, '1 : N', { fontSize: 11, color: '#2563eb' });

  b.arrow('users', 'bottom', 'memberships', 'top', { strokeColor: '#059669' });
  b.label(154, 218, '1 : N', { fontSize: 11, color: '#059669' });

  b.arrow('workspaces', 'bottom', 'memberships', 'right', { strokeColor: '#059669' });
  b.label(300, 290, '1 : N', { fontSize: 11, color: '#059669' });

  b.arrow('workspaces', 'right', 'boards', 'left', { strokeColor: '#d97706' });
  b.label(548, 134, '1 : N', { fontSize: 11, color: '#d97706' });

  return b.objects;
}

export const TEMPLATE_PRESETS = Object.freeze([
  {
    id: 'system-architecture',
    title: 'System Architecture',
    category: 'Engineering',
    description: 'Client → API Gateway → Services → DB / Cache',
    build: buildSystemArchitecture,
    preview: [
      ['rect', { x: 8, y: 28, width: 18, height: 16, rx: 2, class: 'tpl-pv-blue' }],
      ['rect', { x: 34, y: 28, width: 18, height: 16, rx: 2, class: 'tpl-pv-slate' }],
      ['rect', { x: 60, y: 12, width: 22, height: 12, rx: 2, class: 'tpl-pv-green' }],
      ['rect', { x: 60, y: 30, width: 22, height: 12, rx: 2, class: 'tpl-pv-green' }],
      ['rect', { x: 60, y: 48, width: 22, height: 12, rx: 2, class: 'tpl-pv-green' }],
      ['rect', { x: 92, y: 18, width: 20, height: 14, rx: 2, class: 'tpl-pv-amber' }],
      ['rect', { x: 92, y: 40, width: 20, height: 14, rx: 2, class: 'tpl-pv-red' }],
      ['line', { x1: 26, y1: 36, x2: 34, y2: 36, class: 'tpl-pv-line' }],
      ['line', { x1: 52, y1: 36, x2: 60, y2: 18, class: 'tpl-pv-line' }],
      ['line', { x1: 52, y1: 36, x2: 60, y2: 36, class: 'tpl-pv-line' }],
      ['line', { x1: 52, y1: 36, x2: 60, y2: 54, class: 'tpl-pv-line' }],
      ['line', { x1: 82, y1: 18, x2: 92, y2: 25, class: 'tpl-pv-line' }],
      ['line', { x1: 82, y1: 36, x2: 92, y2: 25, class: 'tpl-pv-line' }],
      ['line', { x1: 82, y1: 36, x2: 92, y2: 47, class: 'tpl-pv-line' }],
      ['line', { x1: 82, y1: 54, x2: 92, y2: 47, class: 'tpl-pv-line' }],
    ],
  },
  {
    id: 'software-flowchart',
    title: 'Software Flowchart',
    category: 'Logic',
    description: 'Start, decision diamond, process nodes & end',
    build: buildSoftwareFlowchart,
    preview: [
      ['ellipse', { cx: 42, cy: 12, rx: 14, ry: 6, class: 'tpl-pv-green' }],
      ['rect', { x: 26, y: 24, width: 32, height: 10, rx: 2, class: 'tpl-pv-blue' }],
      ['polygon', { points: '42,38 54,46 42,54 30,46', class: 'tpl-pv-amber' }],
      ['rect', { x: 74, y: 40, width: 28, height: 12, rx: 2, class: 'tpl-pv-red' }],
      ['ellipse', { cx: 42, cy: 63, rx: 14, ry: 6, class: 'tpl-pv-slate' }],
      ['line', { x1: 42, y1: 18, x2: 42, y2: 24, class: 'tpl-pv-line' }],
      ['line', { x1: 42, y1: 34, x2: 42, y2: 38, class: 'tpl-pv-line' }],
      ['line', { x1: 54, y1: 46, x2: 74, y2: 46, class: 'tpl-pv-line' }],
      ['line', { x1: 42, y1: 54, x2: 42, y2: 57, class: 'tpl-pv-line' }],
      ['line', { x1: 88, y1: 52, x2: 56, y2: 63, class: 'tpl-pv-line' }],
    ],
  },
  {
    id: 'kanban-board',
    title: 'Kanban Board',
    category: 'Planning',
    description: 'Backlog, In Progress, Review & Done frames',
    build: buildKanbanBoard,
    preview: [
      ['rect', { x: 8, y: 10, width: 23, height: 52, rx: 2, class: 'tpl-pv-frame' }],
      ['rect', { x: 35, y: 10, width: 23, height: 52, rx: 2, class: 'tpl-pv-frame' }],
      ['rect', { x: 62, y: 10, width: 23, height: 52, rx: 2, class: 'tpl-pv-frame' }],
      ['rect', { x: 89, y: 10, width: 23, height: 52, rx: 2, class: 'tpl-pv-frame' }],
      ['rect', { x: 11, y: 16, width: 17, height: 10, rx: 1, class: 'tpl-pv-amber' }],
      ['rect', { x: 11, y: 29, width: 17, height: 10, rx: 1, class: 'tpl-pv-blue' }],
      ['rect', { x: 11, y: 42, width: 17, height: 10, rx: 1, class: 'tpl-pv-purple' }],
      ['rect', { x: 38, y: 16, width: 17, height: 10, rx: 1, class: 'tpl-pv-amber' }],
      ['rect', { x: 38, y: 29, width: 17, height: 10, rx: 1, class: 'tpl-pv-green' }],
      ['rect', { x: 65, y: 16, width: 17, height: 10, rx: 1, class: 'tpl-pv-red' }],
      ['rect', { x: 92, y: 16, width: 17, height: 10, rx: 1, class: 'tpl-pv-green' }],
      ['rect', { x: 92, y: 29, width: 17, height: 10, rx: 1, class: 'tpl-pv-green' }],
    ],
  },
  {
    id: 'mind-map',
    title: 'Mind Map',
    category: 'Ideation',
    description: 'Central topic radiating to 4 colored branches',
    build: buildMindMap,
    preview: [
      ['line', { x1: 60, y1: 36, x2: 24, y2: 18, class: 'tpl-pv-line' }],
      ['line', { x1: 60, y1: 36, x2: 96, y2: 18, class: 'tpl-pv-line' }],
      ['line', { x1: 60, y1: 36, x2: 24, y2: 54, class: 'tpl-pv-line' }],
      ['line', { x1: 60, y1: 36, x2: 96, y2: 54, class: 'tpl-pv-line' }],
      ['ellipse', { cx: 60, cy: 36, rx: 16, ry: 10, class: 'tpl-pv-blue' }],
      ['rect', { x: 10, y: 11, width: 28, height: 12, rx: 2, class: 'tpl-pv-amber' }],
      ['rect', { x: 82, y: 11, width: 28, height: 12, rx: 2, class: 'tpl-pv-green' }],
      ['rect', { x: 10, y: 49, width: 28, height: 12, rx: 2, class: 'tpl-pv-purple' }],
      ['rect', { x: 82, y: 49, width: 28, height: 12, rx: 2, class: 'tpl-pv-red' }],
    ],
  },
  {
    id: 'user-journey',
    title: 'User Journey Flow',
    category: 'Product',
    description: 'Discover → Onboard → Create → Collaborate → Retain',
    build: buildUserJourneyFlow,
    preview: [
      ['rect', { x: 6, y: 18, width: 18, height: 10, rx: 2, class: 'tpl-pv-blue' }],
      ['rect', { x: 28, y: 18, width: 18, height: 10, rx: 2, class: 'tpl-pv-blue' }],
      ['rect', { x: 50, y: 18, width: 18, height: 10, rx: 2, class: 'tpl-pv-amber' }],
      ['rect', { x: 72, y: 18, width: 18, height: 10, rx: 2, class: 'tpl-pv-green' }],
      ['rect', { x: 94, y: 18, width: 18, height: 10, rx: 2, class: 'tpl-pv-purple' }],
      ['line', { x1: 24, y1: 23, x2: 28, y2: 23, class: 'tpl-pv-line' }],
      ['line', { x1: 46, y1: 23, x2: 50, y2: 23, class: 'tpl-pv-line' }],
      ['line', { x1: 68, y1: 23, x2: 72, y2: 23, class: 'tpl-pv-line' }],
      ['line', { x1: 90, y1: 23, x2: 94, y2: 23, class: 'tpl-pv-line' }],
      ['rect', { x: 7, y: 34, width: 16, height: 22, rx: 1, class: 'tpl-pv-frame' }],
      ['rect', { x: 29, y: 34, width: 16, height: 22, rx: 1, class: 'tpl-pv-frame' }],
      ['rect', { x: 51, y: 34, width: 16, height: 22, rx: 1, class: 'tpl-pv-frame' }],
      ['rect', { x: 73, y: 34, width: 16, height: 22, rx: 1, class: 'tpl-pv-frame' }],
      ['rect', { x: 95, y: 34, width: 16, height: 22, rx: 1, class: 'tpl-pv-frame' }],
    ],
  },
  {
    id: 'database-erd',
    title: 'Database ERD Schema',
    category: 'Data',
    description: 'Relational tables with PK/FK links & cardinality',
    build: buildDatabaseErd,
    preview: [
      ['rect', { x: 10, y: 10, width: 28, height: 22, rx: 2, class: 'tpl-pv-frame' }],
      ['rect', { x: 10, y: 10, width: 28, height: 7, rx: 1, class: 'tpl-pv-slate' }],
      ['rect', { x: 46, y: 10, width: 28, height: 22, rx: 2, class: 'tpl-pv-frame' }],
      ['rect', { x: 46, y: 10, width: 28, height: 7, rx: 1, class: 'tpl-pv-blue' }],
      ['rect', { x: 10, y: 42, width: 28, height: 22, rx: 2, class: 'tpl-pv-frame' }],
      ['rect', { x: 10, y: 42, width: 28, height: 7, rx: 1, class: 'tpl-pv-green' }],
      ['rect', { x: 84, y: 24, width: 28, height: 26, rx: 2, class: 'tpl-pv-frame' }],
      ['rect', { x: 84, y: 24, width: 28, height: 7, rx: 1, class: 'tpl-pv-amber' }],
      ['line', { x1: 38, y1: 21, x2: 46, y2: 21, class: 'tpl-pv-line' }],
      ['line', { x1: 24, y1: 32, x2: 24, y2: 42, class: 'tpl-pv-line' }],
      ['line', { x1: 60, y1: 32, x2: 38, y2: 52, class: 'tpl-pv-line' }],
      ['line', { x1: 74, y1: 21, x2: 84, y2: 34, class: 'tpl-pv-line' }],
    ],
  },
]);

function centerObjectsAround(rawObjects, centerX = 0, centerY = 0) {
  if (!Array.isArray(rawObjects) || rawObjects.length === 0) {
    return [];
  }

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

  return rawObjects.map((obj) => {
    const moved = { ...obj, x: obj.x + dx, y: obj.y + dy };
    if (obj.type === OBJECT_TYPES.LINE || obj.type === OBJECT_TYPES.ARROW) {
      moved.x2 = obj.x2 + dx;
      moved.y2 = obj.y2 + dy;
    }
    return moved;
  });
}

/**
 * Generates fresh, schema-validated board objects for the given template preset,
 * translated so the preset's bounding box center sits at (centerX, centerY).
 */
export function instantiateTemplate(templateId, { centerX = 0, centerY = 0 } = {}) {
  const preset = TEMPLATE_PRESETS.find((tpl) => tpl.id === templateId);
  if (!preset) {
    return null;
  }

  const rawObjects = preset.build();
  return { preset, objects: centerObjectsAround(rawObjects, centerX, centerY) };
}

/**
 * Builds a showcase-ready system architecture diagram with Rectangles, Diamond
 * decision node, anchored 90-degree Elbow connectors, Frame, and Sticky Notes.
 */
export function createSampleArchitectureObjects({ centerX = 0, centerY = 0 } = {}) {
  const b = createBuilder();
  b.frame(0, 0, 960, 470, 'NYM Board — Real-Time Architecture');

  b.box('browser', 36, 150, 175, 76, 'Browser Client\n(Canvas 2D + Yjs)', {
    fillColor: '#eff6ff',
    strokeColor: '#2563eb',
  });
  b.box('signaling', 270, 150, 175, 76, 'Edge Signaling\n(Cloudflare DO)', {
    fillColor: '#f8fafc',
    strokeColor: '#0f172a',
  });
  b.diamond('natCheck', 575, 188, 120, 'Direct\nP2P?', {
    fillColor: '#fef3c7',
    strokeColor: '#d97706',
    fontSize: 13,
  });
  b.box('mesh', 715, 72, 200, 76, 'WebRTC Mesh\n(DataChannels E2EE)', {
    fillColor: '#f0fdf4',
    strokeColor: '#059669',
  });
  b.box('turn', 715, 250, 200, 76, 'Ephemeral TURN\n(Cloudflare Relay)', {
    fillColor: '#e0f2fe',
    strokeColor: '#0284c7',
  });

  b.arrow('browser', 'right', 'signaling', 'left', { routing: 'elbow', strokeColor: '#475569' });
  b.arrow('signaling', 'right', 'natCheck', 'left', { routing: 'elbow', strokeColor: '#475569' });
  b.arrow('natCheck', 'top', 'mesh', 'left', { routing: 'elbow', strokeColor: '#059669' });
  b.arrow('natCheck', 'bottom', 'turn', 'left', { routing: 'elbow', strokeColor: '#0284c7' });
  b.arrow('turn', 'top', 'mesh', 'bottom', { routing: 'elbow', strokeColor: '#0284c7' });

  b.sticky(
    36,
    315,
    255,
    118,
    'Double-click any shape or connector to edit labels & styles.\nPress Ctrl/Cmd+K for Command Palette.',
    '#fef3c7',
  );
  b.sticky(
    330,
    315,
    255,
    118,
    'Local-first IndexedDB persistence + optional #k= AES-GCM E2EE.\nUndo (Ctrl+Z) removes this sample in 1 step.',
    '#dcfce7',
  );

  return centerObjectsAround(b.objects, centerX, centerY);
}
