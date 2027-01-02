import { TOOL_DEFINITIONS } from '../tools/tool-constants.js';
import { TEMPLATE_METADATA } from '../templates/preset-metadata.js';
import { el, clearChildren } from '../utils/dom.js';
import { createIcon } from './icons.js';

export const COMMAND_CATEGORIES = Object.freeze([
  'Arrange',
  'Tools',
  'Actions',
  'View',
  'Export',
  'Templates',
]);

/**
 * Computes fuzzy match score between a search query and target text.
 * Returns -1 when there is no match.
 */
export function fuzzyScoreText(query, text) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) {
    return 0;
  }
  const target = String(text || '').toLowerCase();
  if (!target) {
    return -1;
  }

  if (target === q) {
    return 200;
  }
  if (target.startsWith(q)) {
    return 140 - Math.min(20, target.length - q.length);
  }

  const wordBoundaryIdx = target.search(new RegExp(`(?:^|[\\s/\\-_:])${escapeRegExp(q)}`));
  if (wordBoundaryIdx !== -1) {
    return 105 - Math.min(20, wordBoundaryIdx);
  }

  const substrIdx = target.indexOf(q);
  if (substrIdx !== -1) {
    return 75 - Math.min(25, substrIdx);
  }

  // Fuzzy subsequence check
  let qi = 0;
  let lastMatch = -1;
  let gapPenalty = 0;
  for (let ti = 0; ti < target.length && qi < q.length; ti += 1) {
    if (target[ti] === q[qi]) {
      if (lastMatch !== -1 && ti - lastMatch > 1) {
        gapPenalty += Math.min(4, ti - lastMatch - 1);
      }
      lastMatch = ti;
      qi += 1;
    }
  }
  if (qi === q.length) {
    return Math.max(10, 45 - gapPenalty);
  }
  return -1;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Scores a single command entry against a query string.
 */
export function scoreCommand(command, query) {
  const q = String(query || '').trim();
  if (!q) {
    return 0;
  }
  const titleScore = fuzzyScoreText(q, command.title);
  const categoryScore = fuzzyScoreText(q, command.category);
  let bestKeyword = -1;
  for (const kw of command.keywords || []) {
    const s = fuzzyScoreText(q, kw);
    if (s > bestKeyword) {
      bestKeyword = s;
    }
  }
  const weighted = Math.max(
    titleScore,
    categoryScore >= 0 ? Math.round(categoryScore * 0.65) : -1,
    bestKeyword >= 0 ? Math.round(bestKeyword * 0.85) : -1,
  );
  return weighted;
}

/**
 * Resolves command availability for current workspace context and filters/ranks by query.
 */
export function filterCommands(commands, query, context = {}) {
  const q = String(query || '').trim();
  const hasSelection = (context.selectedCount || 0) > 0;

  const evaluated = [];
  for (let i = 0; i < commands.length; i += 1) {
    const cmd = commands[i];
    const availability = typeof cmd.isAvailable === 'function'
      ? cmd.isAvailable(context)
      : { enabled: true };
    const enabled = availability?.enabled !== false;
    const reason = availability?.reason || '';

    const matchScore = q ? scoreCommand(cmd, q) : 0;
    if (q && matchScore < 0) {
      continue;
    }

    // Boost contextual Arrange commands slightly on empty query when objects are selected
    const contextBoost = !q && hasSelection && cmd.category === 'Arrange' ? 15 : 0;
    evaluated.push({
      ...cmd,
      enabled,
      disabledReason: reason,
      _score: matchScore + contextBoost + (enabled ? 5 : 0),
      _order: i,
    });
  }

  evaluated.sort((a, b) => {
    if (a.enabled !== b.enabled) {
      return a.enabled ? -1 : 1;
    }
    if (b._score !== a._score) {
      return b._score - a._score;
    }
    return a._order - b._order;
  });

  return evaluated;
}

/**
 * Builds the declarative Command Palette registry covering Tools, Arrange, Actions, View, Export, Templates.
 */
export function buildCommandRegistry({ isMac = false } = {}) {
  const mod = isMac ? 'Cmd' : 'Ctrl';

  const toolCommands = TOOL_DEFINITIONS.map((tool) => ({
    id: `tool:${tool.id}`,
    title: `${tool.label} Tool`,
    category: 'Tools',
    icon: tool.icon,
    shortcut: [tool.shortcut],
    keywords: ['tool', 'draw', tool.id, tool.label],
    isAvailable: (ctx) => {
      const allowedReadOnly = tool.id === 'hand' || tool.id === 'select' || tool.id === 'laser';
      if (ctx.isReadOnly && !allowedReadOnly) {
        return { enabled: false, reason: 'View-only mode' };
      }
      return { enabled: true };
    },
    action: { type: 'select-tool', toolId: tool.id },
  }));

  const arrangeCommands = [
    {
      id: 'arrange:align-left',
      title: 'Align Left',
      category: 'Arrange',
      icon: 'alignLeft',
      keywords: ['align', 'left', 'edges', 'x'],
      isAvailable: (ctx) => {
        if (ctx.isReadOnly) return { enabled: false, reason: 'View-only mode' };
        const count = ctx.arrangementCount ?? ctx.unlockedCount ?? 0;
        if (count < 2) return { enabled: false, reason: 'Select 2+ unlocked objects' };
        return { enabled: true };
      },
      action: { type: 'align', alignment: 'left' },
    },
    {
      id: 'arrange:align-center',
      title: 'Align Center (Horizontal)',
      category: 'Arrange',
      icon: 'alignCenter',
      keywords: ['align', 'center', 'horizontal', 'middle'],
      isAvailable: (ctx) => {
        if (ctx.isReadOnly) return { enabled: false, reason: 'View-only mode' };
        const count = ctx.arrangementCount ?? ctx.unlockedCount ?? 0;
        if (count < 2) return { enabled: false, reason: 'Select 2+ unlocked objects' };
        return { enabled: true };
      },
      action: { type: 'align', alignment: 'center' },
    },
    {
      id: 'arrange:align-right',
      title: 'Align Right',
      category: 'Arrange',
      icon: 'alignRight',
      keywords: ['align', 'right', 'edges'],
      isAvailable: (ctx) => {
        if (ctx.isReadOnly) return { enabled: false, reason: 'View-only mode' };
        const count = ctx.arrangementCount ?? ctx.unlockedCount ?? 0;
        if (count < 2) return { enabled: false, reason: 'Select 2+ unlocked objects' };
        return { enabled: true };
      },
      action: { type: 'align', alignment: 'right' },
    },
    {
      id: 'arrange:align-top',
      title: 'Align Top',
      category: 'Arrange',
      icon: 'alignTop',
      keywords: ['align', 'top', 'edges', 'y'],
      isAvailable: (ctx) => {
        if (ctx.isReadOnly) return { enabled: false, reason: 'View-only mode' };
        const count = ctx.arrangementCount ?? ctx.unlockedCount ?? 0;
        if (count < 2) return { enabled: false, reason: 'Select 2+ unlocked objects' };
        return { enabled: true };
      },
      action: { type: 'align', alignment: 'top' },
    },
    {
      id: 'arrange:align-middle',
      title: 'Align Middle (Vertical)',
      category: 'Arrange',
      icon: 'alignMiddle',
      keywords: ['align', 'middle', 'vertical', 'center'],
      isAvailable: (ctx) => {
        if (ctx.isReadOnly) return { enabled: false, reason: 'View-only mode' };
        const count = ctx.arrangementCount ?? ctx.unlockedCount ?? 0;
        if (count < 2) return { enabled: false, reason: 'Select 2+ unlocked objects' };
        return { enabled: true };
      },
      action: { type: 'align', alignment: 'middle' },
    },
    {
      id: 'arrange:align-bottom',
      title: 'Align Bottom',
      category: 'Arrange',
      icon: 'alignBottom',
      keywords: ['align', 'bottom', 'edges'],
      isAvailable: (ctx) => {
        if (ctx.isReadOnly) return { enabled: false, reason: 'View-only mode' };
        const count = ctx.arrangementCount ?? ctx.unlockedCount ?? 0;
        if (count < 2) return { enabled: false, reason: 'Select 2+ unlocked objects' };
        return { enabled: true };
      },
      action: { type: 'align', alignment: 'bottom' },
    },
    {
      id: 'arrange:distribute-horizontal',
      title: 'Distribute Horizontally',
      category: 'Arrange',
      icon: 'distributeHoriz',
      keywords: ['distribute', 'spacing', 'even', 'horizontal', 'gap'],
      isAvailable: (ctx) => {
        if (ctx.isReadOnly) return { enabled: false, reason: 'View-only mode' };
        const count = ctx.arrangementCount ?? ctx.unlockedCount ?? 0;
        if (count < 3) return { enabled: false, reason: 'Select 3+ unlocked objects' };
        return { enabled: true };
      },
      action: { type: 'distribute', axis: 'horizontal' },
    },
    {
      id: 'arrange:distribute-vertical',
      title: 'Distribute Vertically',
      category: 'Arrange',
      icon: 'distributeVert',
      keywords: ['distribute', 'spacing', 'even', 'vertical', 'gap'],
      isAvailable: (ctx) => {
        if (ctx.isReadOnly) return { enabled: false, reason: 'View-only mode' };
        const count = ctx.arrangementCount ?? ctx.unlockedCount ?? 0;
        if (count < 3) return { enabled: false, reason: 'Select 3+ unlocked objects' };
        return { enabled: true };
      },
      action: { type: 'distribute', axis: 'vertical' },
    },
    {
      id: 'arrange:bring-front',
      title: 'Bring to Front',
      category: 'Arrange',
      icon: 'layersUp',
      keywords: ['layer', 'z-order', 'top', 'front', 'order'],
      isAvailable: (ctx) => {
        if (ctx.isReadOnly) return { enabled: false, reason: 'View-only mode' };
        if ((ctx.selectedCount || 0) < 1) return { enabled: false, reason: 'Select an object' };
        if ((ctx.unlockedCount ?? ctx.selectedCount ?? 0) < 1) return { enabled: false, reason: 'Object is locked' };
        return { enabled: true };
      },
      action: { type: 'layer', direction: 'front' },
    },
    {
      id: 'arrange:bring-forward',
      title: 'Bring Forward',
      category: 'Arrange',
      icon: 'layerStepUp',
      keywords: ['layer', 'z-order', 'forward', 'up', 'step'],
      isAvailable: (ctx) => {
        if (ctx.isReadOnly) return { enabled: false, reason: 'View-only mode' };
        if ((ctx.selectedCount || 0) < 1) return { enabled: false, reason: 'Select an object' };
        if ((ctx.unlockedCount ?? ctx.selectedCount ?? 0) < 1) return { enabled: false, reason: 'Object is locked' };
        return { enabled: true };
      },
      action: { type: 'layer', direction: 'forward' },
    },
    {
      id: 'arrange:send-backward',
      title: 'Send Backward',
      category: 'Arrange',
      icon: 'layerStepDown',
      keywords: ['layer', 'z-order', 'backward', 'down', 'step'],
      isAvailable: (ctx) => {
        if (ctx.isReadOnly) return { enabled: false, reason: 'View-only mode' };
        if ((ctx.selectedCount || 0) < 1) return { enabled: false, reason: 'Select an object' };
        if ((ctx.unlockedCount ?? ctx.selectedCount ?? 0) < 1) return { enabled: false, reason: 'Object is locked' };
        return { enabled: true };
      },
      action: { type: 'layer', direction: 'backward' },
    },
    {
      id: 'arrange:send-back',
      title: 'Send to Back',
      category: 'Arrange',
      icon: 'layersDown',
      keywords: ['layer', 'z-order', 'bottom', 'back', 'order'],
      isAvailable: (ctx) => {
        if (ctx.isReadOnly) return { enabled: false, reason: 'View-only mode' };
        if ((ctx.selectedCount || 0) < 1) return { enabled: false, reason: 'Select an object' };
        if ((ctx.unlockedCount ?? ctx.selectedCount ?? 0) < 1) return { enabled: false, reason: 'Object is locked' };
        return { enabled: true };
      },
      action: { type: 'layer', direction: 'back' },
    },
    {
      id: 'arrange:group',
      title: 'Group Selected Objects',
      category: 'Arrange',
      icon: 'group',
      shortcut: [mod, 'G'],
      keywords: ['group', 'combine'],
      isAvailable: (ctx) => {
        if (ctx.isReadOnly) return { enabled: false, reason: 'View-only mode' };
        if (!ctx.canGroup) return { enabled: false, reason: 'Select 2+ ungrouped objects' };
        return { enabled: true };
      },
      action: { type: 'group' },
    },
    {
      id: 'arrange:ungroup',
      title: 'Ungroup Selected Objects',
      category: 'Arrange',
      icon: 'ungroup',
      shortcut: [mod, 'Shift', 'G'],
      keywords: ['ungroup', 'split'],
      isAvailable: (ctx) => {
        if (ctx.isReadOnly) return { enabled: false, reason: 'View-only mode' };
        if (!ctx.canUngroup) return { enabled: false, reason: 'Select a grouped object' };
        return { enabled: true };
      },
      action: { type: 'ungroup' },
    },
    {
      id: 'arrange:duplicate',
      title: 'Duplicate Selection',
      category: 'Arrange',
      icon: 'copy',
      shortcut: [mod, 'D'],
      keywords: ['duplicate', 'clone', 'copy'],
      isAvailable: (ctx) => {
        if (ctx.isReadOnly) return { enabled: false, reason: 'View-only mode' };
        if ((ctx.selectedCount || 0) < 1) return { enabled: false, reason: 'Select an object' };
        return { enabled: true };
      },
      action: { type: 'duplicate' },
    },
    {
      id: 'arrange:toggle-lock',
      title: 'Lock / Unlock Selected',
      category: 'Arrange',
      icon: 'lock',
      keywords: ['lock', 'unlock', 'freeze', 'pin'],
      isAvailable: (ctx) => {
        if (ctx.isReadOnly) return { enabled: false, reason: 'View-only mode' };
        if ((ctx.selectedCount || 0) < 1) return { enabled: false, reason: 'Select an object' };
        return { enabled: true };
      },
      action: { type: 'toggle-lock' },
    },
    {
      id: 'arrange:delete',
      title: 'Delete Selected Objects',
      category: 'Arrange',
      icon: 'trash',
      shortcut: ['Del'],
      keywords: ['delete', 'remove', 'trash'],
      isAvailable: (ctx) => {
        if (ctx.isReadOnly) return { enabled: false, reason: 'View-only mode' };
        if ((ctx.unlockedCount || 0) < 1) return { enabled: false, reason: 'Select an unlocked object' };
        return { enabled: true };
      },
      action: { type: 'delete' },
    },
  ];

  const actionCommands = [
    {
      id: 'action:undo',
      title: 'Undo',
      category: 'Actions',
      icon: 'undo',
      shortcut: [mod, 'Z'],
      keywords: ['undo', 'revert', 'history'],
      isAvailable: (ctx) => {
        if (ctx.isReadOnly) return { enabled: false, reason: 'View-only mode' };
        if (!ctx.canUndo) return { enabled: false, reason: 'Nothing to undo' };
        return { enabled: true };
      },
      action: { type: 'undo' },
    },
    {
      id: 'action:redo',
      title: 'Redo',
      category: 'Actions',
      icon: 'redo',
      shortcut: [mod, 'Y'],
      keywords: ['redo', 'repeat', 'history'],
      isAvailable: (ctx) => {
        if (ctx.isReadOnly) return { enabled: false, reason: 'View-only mode' };
        if (!ctx.canRedo) return { enabled: false, reason: 'Nothing to redo' };
        return { enabled: true };
      },
      action: { type: 'redo' },
    },
    {
      id: 'action:select-all',
      title: 'Select All Objects',
      category: 'Actions',
      icon: 'selectAll',
      shortcut: [mod, 'A'],
      keywords: ['select all', 'everything'],
      isAvailable: (ctx) => {
        if ((ctx.objectCount || 0) < 1) return { enabled: false, reason: 'Board is empty' };
        return { enabled: true };
      },
      action: { type: 'select-all' },
    },
    {
      id: 'action:clear-selection',
      title: 'Clear Selection',
      category: 'Actions',
      icon: 'close',
      shortcut: ['Esc'],
      keywords: ['deselect', 'clear selection'],
      isAvailable: (ctx) => {
        if ((ctx.selectedCount || 0) < 1) return { enabled: false, reason: 'Nothing selected' };
        return { enabled: true };
      },
      action: { type: 'clear-selection' },
    },
    {
      id: 'action:manage-boards',
      title: 'Manage Local Boards',
      category: 'Actions',
      icon: 'folder',
      keywords: ['boards', 'files', 'switch', 'open'],
      action: { type: 'open-boards' },
    },
    {
      id: 'action:room-settings',
      title: 'Room & Security Details',
      category: 'Actions',
      icon: 'shield',
      keywords: ['room', 'share', 'e2ee', 'security', 'invite', 'webrtc'],
      action: { type: 'open-room' },
    },
  ];

  const viewCommands = [
    {
      id: 'view:toggle-theme',
      title: 'Toggle Dark / Light Mode',
      category: 'View',
      icon: 'moon',
      shortcut: ['Alt', 'Shift', 'D'],
      keywords: ['dark mode', 'light mode', 'theme', 'appearance'],
      action: { type: 'toggle-theme' },
    },
    {
      id: 'view:zoom-fit',
      title: 'Zoom to Fit All Objects',
      category: 'View',
      icon: 'maximize',
      keywords: ['zoom', 'fit', 'center', 'frame', 'all'],
      isAvailable: (ctx) => {
        if ((ctx.objectCount || 0) < 1) return { enabled: false, reason: 'Board is empty' };
        return { enabled: true };
      },
      action: { type: 'zoom-fit' },
    },
    {
      id: 'view:reset-zoom',
      title: 'Reset Zoom to 100%',
      category: 'View',
      icon: 'search',
      shortcut: ['0'],
      keywords: ['zoom', 'reset', '100%', 'center'],
      action: { type: 'reset-zoom' },
    },
    {
      id: 'view:zoom-in',
      title: 'Zoom In',
      category: 'View',
      icon: 'plus',
      keywords: ['zoom in', 'magnify'],
      action: { type: 'zoom-step', direction: 1 },
    },
    {
      id: 'view:zoom-out',
      title: 'Zoom Out',
      category: 'View',
      icon: 'minus',
      keywords: ['zoom out', 'shrink'],
      action: { type: 'zoom-step', direction: -1 },
    },
    {
      id: 'view:toggle-minimap',
      title: 'Toggle Navigation Minimap',
      category: 'View',
      icon: 'map',
      keywords: ['minimap', 'overview', 'navigation'],
      action: { type: 'toggle-minimap' },
    },
    {
      id: 'view:toggle-inspector',
      title: 'Toggle Style Inspector',
      category: 'View',
      icon: 'sliders',
      keywords: ['inspector', 'styles', 'colors', 'stroke', 'fill'],
      action: { type: 'toggle-inspector' },
    },
    {
      id: 'view:start-presentation',
      title: 'Start Slide Presentation',
      category: 'View',
      icon: 'play',
      shortcut: ['F5'],
      keywords: ['present', 'slides', 'deck', 'frames'],
      action: { type: 'start-presentation' },
    },
    {
      id: 'view:shortcuts',
      title: 'Keyboard Shortcuts Reference',
      category: 'View',
      icon: 'keyboard',
      shortcut: ['?'],
      keywords: ['shortcuts', 'hotkeys', 'help'],
      action: { type: 'open-shortcuts' },
    },
  ];

  const exportCommands = [
    {
      id: 'export:copy-png',
      title: 'Copy as PNG to Clipboard',
      category: 'Export',
      icon: 'copy',
      keywords: ['copy', 'png', 'image', 'clipboard'],
      isAvailable: (ctx) => ((ctx.objectCount || 0) < 1 ? { enabled: false, reason: 'Board is empty' } : { enabled: true }),
      action: { type: 'copy-png' },
    },
    {
      id: 'export:copy-svg',
      title: 'Copy as SVG to Clipboard',
      category: 'Export',
      icon: 'copy',
      keywords: ['copy', 'svg', 'vector', 'clipboard'],
      isAvailable: (ctx) => ((ctx.objectCount || 0) < 1 ? { enabled: false, reason: 'Board is empty' } : { enabled: true }),
      action: { type: 'copy-svg' },
    },
    {
      id: 'export:download-png',
      title: 'Export PNG Image (2x Hi-Res)',
      category: 'Export',
      icon: 'image',
      keywords: ['download', 'export', 'png'],
      action: { type: 'export-png' },
    },
    {
      id: 'export:download-svg',
      title: 'Export SVG Vector',
      category: 'Export',
      icon: 'download',
      keywords: ['download', 'export', 'svg'],
      action: { type: 'export-svg' },
    },
    {
      id: 'export:download-editable-svg',
      title: 'Export Editable .nym.svg',
      category: 'Export',
      icon: 'download',
      keywords: ['download', 'export', 'svg', 'nym', 'editable', 'roundtrip', 'scene'],
      action: { type: 'export-editable-svg' },
    },
    {
      id: 'export:download-json',
      title: 'Export Board JSON Backup',
      category: 'Export',
      icon: 'fileJson',
      keywords: ['download', 'export', 'json', 'backup'],
      action: { type: 'export-json' },
    },
    {
      id: 'export:copy-mermaid',
      title: 'Copy Mermaid.js Flowchart',
      category: 'Export',
      icon: 'mermaid',
      keywords: ['mermaid', 'flowchart', 'markdown', 'export', 'copy'],
      action: { type: 'export-mermaid' },
    },
    {
      id: 'import:board-file',
      title: 'Import File (.nym.svg, .excalidraw, .json)',
      category: 'Export',
      icon: 'upload',
      keywords: ['import', 'open', 'load', 'excalidraw', 'nym.svg', 'svg', 'json'],
      isAvailable: (ctx) => (ctx.isReadOnly ? { enabled: false, reason: 'View-only mode' } : { enabled: true }),
      action: { type: 'import-file' },
    },
  ];

  const templateCommands = [
    {
      id: 'template:open-library',
      title: 'Browse Templates Library',
      category: 'Templates',
      icon: 'templates',
      keywords: ['templates', 'presets', 'diagrams'],
      isAvailable: (ctx) => (ctx.isReadOnly ? { enabled: false, reason: 'View-only mode' } : { enabled: true }),
      action: { type: 'open-templates' },
    },
    {
      id: 'template:import-mermaid',
      title: 'Import Mermaid Flowchart',
      category: 'Templates',
      icon: 'mermaid',
      keywords: ['mermaid', 'import', 'flowchart', 'diagram'],
      isAvailable: (ctx) => (ctx.isReadOnly ? { enabled: false, reason: 'View-only mode' } : { enabled: true }),
      action: { type: 'open-mermaid', tab: 'import' },
    },
    {
      id: 'template:ai-diagram',
      title: 'Generate Diagram with Workers AI',
      category: 'Templates',
      icon: 'mermaid',
      keywords: ['ai', 'generate', 'diagram', 'mermaid', 'prompt'],
      isAvailable: (ctx) => (ctx.isReadOnly ? { enabled: false, reason: 'View-only mode' } : { enabled: true }),
      action: { type: 'open-mermaid', tab: 'ai' },
    },
    ...TEMPLATE_METADATA.map((preset) => ({
      id: `template:insert:${preset.id}`,
      title: `Insert Template: ${preset.title}`,
      category: 'Templates',
      icon: 'templates',
      keywords: ['template', 'insert', preset.id, preset.title, preset.category, preset.description],
      isAvailable: (ctx) => (ctx.isReadOnly ? { enabled: false, reason: 'View-only mode' } : { enabled: true }),
      action: { type: 'insert-template', templateId: preset.id },
    })),
  ];

  return [
    ...toolCommands,
    ...arrangeCommands,
    ...actionCommands,
    ...viewCommands,
    ...exportCommands,
    ...templateCommands,
  ];
}

/**
 * Accessible, CSP-strict Command Palette dialog controller.
 */
export class CommandPalette {
  constructor({ commands, getContext, onExecute, onClose }) {
    this.commands = Array.isArray(commands) ? commands : buildCommandRegistry();
    this.getContext = getContext;
    this.onExecute = onExecute;
    this.onClose = onClose;

    this._query = '';
    this._selectedIndex = 0;
    this._filtered = [];
    this._optionButtons = [];

    this._buildDom();
  }

  _buildDom() {
    this.input = el('input', {
      className: 'command-palette__input',
      attrs: {
        type: 'text',
        id: 'command-palette-input',
        placeholder: 'Type a command or search tools, align, export, templates…',
        'aria-label': 'Search commands',
        'aria-autocomplete': 'list',
        'aria-controls': 'command-palette-list',
        autocomplete: 'off',
        spellcheck: 'false',
      },
      events: {
        input: () => {
          this._query = this.input.value;
          this._selectedIndex = 0;
          this._renderList();
        },
        keydown: (event) => this._handleInputKeyDown(event),
      },
    });

    this.list = el('div', {
      className: 'command-palette__list',
      attrs: {
        id: 'command-palette-list',
        role: 'listbox',
        'aria-label': 'Available commands',
      },
    });

    this.dialog = el(
      'div',
      {
        className: 'command-palette',
        events: {
          click: (event) => event.stopPropagation(),
        },
      },
      [
        el('div', { className: 'command-palette__search' }, [
          createIcon('search'),
          this.input,
          el('kbd', { className: 'kbd', text: 'Esc' }),
        ]),
        this.list,
        el('div', { className: 'command-palette__footer' }, [
          el('span', { className: 'command-palette__hint' }, [
            el('kbd', { className: 'kbd', text: '↑' }),
            el('kbd', { className: 'kbd', text: '↓' }),
            el('span', { text: 'Navigate' }),
          ]),
          el('span', { className: 'command-palette__hint' }, [
            el('kbd', { className: 'kbd', text: 'Enter' }),
            el('span', { text: 'Run' }),
          ]),
        ]),
      ],
    );

    this.backdrop = el(
      'div',
      {
        className: 'modal-backdrop command-palette-backdrop',
        attrs: {
          hidden: true,
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': 'Command Palette',
        },
        events: {
          click: (event) => {
            if (event.target === this.backdrop) {
              this.onClose?.();
            }
          },
          keydown: (event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              this.onClose?.();
            }
          },
        },
      },
      [this.dialog],
    );
  }

  _handleInputKeyDown(event) {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (this._filtered.length > 0) {
        this._selectedIndex = (this._selectedIndex + 1) % this._filtered.length;
        this._syncActiveOption();
      }
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (this._filtered.length > 0) {
        this._selectedIndex = (this._selectedIndex - 1 + this._filtered.length) % this._filtered.length;
        this._syncActiveOption();
      }
      return;
    }
    if (event.key === 'Home') {
      event.preventDefault();
      if (this._filtered.length > 0) {
        this._selectedIndex = 0;
        this._syncActiveOption();
      }
      return;
    }
    if (event.key === 'End') {
      event.preventDefault();
      if (this._filtered.length > 0) {
        this._selectedIndex = this._filtered.length - 1;
        this._syncActiveOption();
      }
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      const target = this._filtered[this._selectedIndex];
      if (target && target.enabled) {
        this._runCommand(target);
      }
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.onClose?.();
    }
  }

  _runCommand(cmd) {
    if (!cmd || !cmd.enabled) {
      return;
    }
    this.onClose?.();
    this.onExecute?.(cmd);
  }

  _syncActiveOption() {
    for (let i = 0; i < this._optionButtons.length; i += 1) {
      const btn = this._optionButtons[i];
      const active = i === this._selectedIndex;
      btn.setAttribute('aria-selected', String(active));
      btn.dataset.active = String(active);
      if (active) {
        this.input.setAttribute('aria-activedescendant', btn.id);
        if (typeof btn.scrollIntoView === 'function') {
          btn.scrollIntoView({ block: 'nearest' });
        }
      }
    }
    if (this._optionButtons.length === 0) {
      this.input.removeAttribute('aria-activedescendant');
    }
  }

  _renderList() {
    clearChildren(this.list);
    this._optionButtons = [];
    const context = typeof this.getContext === 'function' ? this.getContext() : {};
    this._filtered = filterCommands(this.commands, this._query, context);

    if (this._filtered.length === 0) {
      this.list.append(
        el('div', {
          className: 'command-palette__empty',
          text: `No commands match "${this._query}"`,
        }),
      );
      this.input.removeAttribute('aria-activedescendant');
      return;
    }

    if (this._selectedIndex >= this._filtered.length) {
      this._selectedIndex = 0;
    }

    this._filtered.forEach((cmd, index) => {
      const rightChildren = [
        el('span', { className: 'command-palette__category', text: cmd.category }),
      ];
      if (!cmd.enabled && cmd.disabledReason) {
        rightChildren.push(
          el('span', { className: 'command-palette__reason', text: cmd.disabledReason }),
        );
      } else if (Array.isArray(cmd.shortcut) && cmd.shortcut.length > 0) {
        rightChildren.push(
          el(
            'span',
            { className: 'command-palette__keys' },
            cmd.shortcut.map((key) => el('kbd', { className: 'kbd', text: key })),
          ),
        );
      }

      const btn = el(
        'button',
        {
          className: 'command-palette__item',
          attrs: {
            type: 'button',
            id: `cmd-opt-${index}`,
            role: 'option',
            'aria-selected': String(index === this._selectedIndex),
            'aria-disabled': String(!cmd.enabled),
            disabled: !cmd.enabled,
          },
          dataset: {
            active: String(index === this._selectedIndex),
          },
          events: {
            pointerenter: () => {
              this._selectedIndex = index;
              this._syncActiveOption();
            },
            click: () => this._runCommand(cmd),
          },
        },
        [
          el('span', { className: 'command-palette__item-main' }, [
            createIcon(cmd.icon),
            el('span', { className: 'command-palette__title', text: cmd.title }),
          ]),
          el('span', { className: 'command-palette__item-meta' }, rightChildren),
        ],
      );

      this._optionButtons.push(btn);
      this.list.append(btn);
    });

    this._syncActiveOption();
  }

  setOpen(open) {
    const nextOpen = Boolean(open);
    this.backdrop.hidden = !nextOpen;
    if (nextOpen) {
      this._query = '';
      this._selectedIndex = 0;
      this.input.value = '';
      this._renderList();
      const scheduleFrame =
        typeof globalThis.requestAnimationFrame === 'function'
          ? globalThis.requestAnimationFrame.bind(globalThis)
          : (fn) => globalThis.setTimeout(fn, 0);
      scheduleFrame(() => {
        if (!this.backdrop.hidden) {
          this.input.focus?.();
          this.input.select?.();
        }
      });
    }
  }
}
