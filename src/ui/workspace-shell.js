import {
  APP_NAME,
  BRAND_NAME,
  TAGLINE,
  STROKE_PALETTE,
  FILL_PALETTE,
  STICKY_PALETTE,
} from '../app/config.js';
import { TOOL_DEFINITIONS } from '../tools/tool-constants.js';
import { sanitizeBoardTitle, normalizeRoomId, isValidColor } from '../utils/validation.js';
import { COLLABORATOR_COLORS } from '../collaboration/awareness.js';
import { el, clearChildren } from '../utils/dom.js';
import { createIcon } from './icons.js';
import { DialogFocusController } from './dialog-focus.js';
import { countArrangementUnits } from '../objects/object-arrangement.js';
import { formatStorageErrorMessage } from '../storage/indexeddb-service.js';
import brandMarkUrl from '../../assets/icons/nym-board-mark.svg';

const ALLOWLISTED_SWATCH_COLORS = new Set([...STROKE_PALETTE, ...FILL_PALETTE]);
const ALLOWLISTED_PEER_COLORS = new Set([...STROKE_PALETTE, ...COLLABORATOR_COLORS]);

/**
 * Builds and synchronizes the NYM Board hybrid workspace chrome.
 * Pure DOM + CSS Modules; zero framework dependencies.
 */
export class WorkspaceShell {
  constructor({ root, appState, docStore, callbacks }) {
    this.root = root;
    this.appState = appState;
    this.docStore = docStore;
    this.callbacks = callbacks;
    this._toastTimer = null;

    this._toolButtons = new Map();
    this._strokeSwatches = new Map();
    this._fillSwatches = new Map();
    this._confirmDeleteBoardId = null;
    this._renamingBoardId = null;
    this._confirmClearBoard = false;
    this._boardsRenderKey = '';
    this._participantsRenderKey = '';
    this._renderedThemeIcon = null;
    this._lastCommandPaletteOpen = false;
    this._commandPalettePromise = null;
    this._contextMenuPromise = null;
    this._contextMenuSeq = 0;
    this._destroyed = false;
    this._isMac =
      typeof navigator !== 'undefined' &&
      /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent || '');
    this._focusController = new DialogFocusController();

    this._build();
    this._bindState();
    this.sync();
  }

  _build() {
    clearChildren(this.root);

    // Top bar
    this.titleInput = el('input', {
      className: 'board-title-input',
      attrs: {
        type: 'text',
        value: this.appState.get('boardTitle'),
        'aria-label': 'Board title',
        maxlength: '80',
        spellcheck: 'false',
      },
      events: {
        change: () => {
          const nextTitle = sanitizeBoardTitle(this.titleInput.value);
          this.titleInput.value = nextTitle;
          this.callbacks.onRenameBoard(nextTitle);
        },
        keydown: (event) => {
          if (event.key === 'Enter') {
            this.titleInput.blur();
          }
        },
      },
    });

    this.boardsBtn = el(
      'button',
      {
        className: 'btn btn--ghost btn--icon',
        attrs: {
          type: 'button',
          title: 'Manage local boards',
          'aria-label': 'Manage local boards',
        },
        events: { click: () => this.callbacks.onOpenBoardsModal() },
      },
      [createIcon('folder')],
    );

    this.saveStatusLabel = el('span', { className: 'save-status__label', text: 'Saved locally' });
    this.saveStatusBtn = el(
      'button',
      {
        className: 'save-status',
        attrs: {
          type: 'button',
          'aria-label': 'Local save status',
          title: 'Saved locally in this browser (IndexedDB)',
        },
        dataset: { status: 'saved' },
        events: {
          click: () => {
            const status = this.appState.get('saveStatus');
            if (status === 'error' || status === 'unavailable') {
              this.callbacks.onRetrySave();
            } else {
              this.callbacks.onOpenBoardsModal();
            }
          },
        },
      },
      [el('span', { className: 'save-status__dot', attrs: { 'aria-hidden': 'true' } }), this.saveStatusLabel],
    );

    this.roomBadgeLabel = el('span', { className: 'room-badge__label' });
    this.roomBadge = el(
      'button',
      {
        className: 'room-badge',
        attrs: { type: 'button', 'aria-label': 'Room connection details' },
        events: { click: () => this.callbacks.onToggleRoomModal(true) },
      },
      [el('span', { className: 'room-badge__dot', attrs: { 'aria-hidden': 'true' } }), this.roomBadgeLabel],
    );

    this.offlineBadge = el(
      'span',
      {
        className: 'offline-badge',
        attrs: { hidden: true, role: 'status', title: 'Editing offline — changes save locally and sync on reconnect' },
      },
      [createIcon('wifiOff'), el('span', { className: 'offline-badge__label', text: 'Offline' })],
    );

    this.installAppBtn = el(
      'button',
      {
        className: 'install-app-btn',
        attrs: {
          type: 'button',
          hidden: true,
          title: 'Install NYM Board as an app',
          'aria-label': 'Install NYM Board app',
        },
        events: { click: () => this.callbacks.onInstallPwa?.() },
      },
      [createIcon('installApp'), el('span', { className: 'install-app-btn__label', text: 'Install' })],
    );

    this.themeToggleBtn = el(
      'button',
      {
        className: 'btn btn--secondary btn--icon',
        attrs: {
          type: 'button',
          title: 'Switch to Dark Mode (Alt+Shift+D)',
          'aria-label': 'Switch to Dark Mode',
          'aria-pressed': 'false',
        },
        events: { click: () => this.callbacks.onToggleTheme?.() },
      },
      [createIcon('moon')],
    );

    this.inspectorToggleBtn = el(
      'button',
      {
        className: 'btn btn--secondary btn--icon',
        attrs: {
          type: 'button',
          title: 'Toggle style inspector',
          'aria-label': 'Toggle style inspector',
          'aria-pressed': 'false',
        },
        events: { click: () => this.callbacks.onToggleInspector() },
      },
      [createIcon('sliders')],
    );

    this.exportMenuBtn = el(
      'button',
      {
        className: 'btn btn--secondary',
        attrs: {
          type: 'button',
          title: 'Export or import board',
          'aria-label': 'Export or import board',
          'aria-haspopup': 'menu',
          'aria-expanded': 'false',
        },
        events: {
          click: (event) => {
            event.stopPropagation();
            this.callbacks.onToggleExportMenu();
          },
        },
      },
      [createIcon('download'), el('span', { className: 'export-btn__label', text: 'Export' })],
    );

    this.importJsonMenuBtn = el(
      'button',
      {
        className: 'dropdown-item',
        attrs: { type: 'button', role: 'menuitem' },
        events: { click: () => this.fileImportInput.click() },
      },
      [
        createIcon('upload'),
        el('span', { text: 'Import Board / Diagram…' }),
        el('span', { className: 'dropdown-item__meta', text: '.nym.svg / .excalidraw' }),
      ],
    );

    this.importImageMenuBtn = el(
      'button',
      {
        className: 'dropdown-item',
        attrs: { type: 'button', role: 'menuitem' },
        events: { click: () => this.callbacks.onRequestImageImport?.() },
      },
      [createIcon('image'), el('span', { text: 'Import Image…' })],
    );

    this._exportBgButtons = new Map();
    const bgOptions = [
      { id: 'solid', label: 'Solid' },
      { id: 'grid', label: 'Grid' },
      { id: 'transparent', label: 'Clear' },
    ];
    const bgToggle = el(
      'div',
      { className: 'segmented-toggle', attrs: { role: 'group', 'aria-label': 'Export background' } },
      bgOptions.map((opt) => {
        const btn = el('button', {
          className: 'segmented-toggle__btn',
          attrs: { type: 'button', 'aria-pressed': String(opt.id === this.appState.get('exportBackground')) },
          text: opt.label,
          events: { click: () => this.callbacks.onSetExportBackground(opt.id) },
        });
        this._exportBgButtons.set(opt.id, btn);
        return btn;
      }),
    );

    this._exportThemeButtons = new Map();
    const themeOptions = [
      { id: 'auto', label: 'Auto' },
      { id: 'light', label: 'Light' },
      { id: 'dark', label: 'Dark' },
    ];
    const exportThemeToggle = el(
      'div',
      { className: 'segmented-toggle', attrs: { role: 'group', 'aria-label': 'Export theme' } },
      themeOptions.map((opt) => {
        const btn = el('button', {
          className: 'segmented-toggle__btn',
          attrs: {
            type: 'button',
            'aria-pressed': String(opt.id === (this.appState.get('exportTheme') || 'auto')),
          },
          text: opt.label,
          events: { click: () => this.callbacks.onSetExportTheme?.(opt.id) },
        });
        this._exportThemeButtons.set(opt.id, btn);
        return btn;
      }),
    );

    this.copyPngMeta = el('span', { className: 'dropdown-item__meta', text: '2× Hi-Res' });
    this.copyPngMenuBtn = el(
      'button',
      {
        className: 'dropdown-item',
        attrs: { type: 'button', role: 'menuitem' },
        events: { click: () => this.callbacks.onCopyPng?.() },
      },
      [createIcon('copy'), el('span', { text: 'Copy as PNG' }), this.copyPngMeta],
    );

    this.copySvgMeta = el('span', { className: 'dropdown-item__meta', text: 'Vector' });
    this.copySvgMenuBtn = el(
      'button',
      {
        className: 'dropdown-item',
        attrs: { type: 'button', role: 'menuitem' },
        events: { click: () => this.callbacks.onCopySvg?.() },
      },
      [createIcon('copy'), el('span', { text: 'Copy as SVG' }), this.copySvgMeta],
    );

    this.exportMenu = el(
      'div',
      {
        className: 'dropdown-menu',
        attrs: { role: 'menu', hidden: true },
        events: { click: (event) => event.stopPropagation() },
      },
      [
        el('div', { className: 'dropdown-section' }, [
          el('span', { className: 'dropdown-section__label', text: 'Background' }),
          bgToggle,
        ]),
        el('div', { className: 'dropdown-section' }, [
          el('span', { className: 'dropdown-section__label', text: 'Theme' }),
          exportThemeToggle,
        ]),
        el('div', { className: 'dropdown-sep', attrs: { role: 'separator' } }),
        this.copyPngMenuBtn,
        this.copySvgMenuBtn,
        el(
          'button',
          {
            className: 'dropdown-item',
            attrs: { type: 'button', role: 'menuitem' },
            events: { click: () => this.callbacks.onExportPng() },
          },
          [
            createIcon('image'),
            el('span', { text: 'Export PNG' }),
            el('span', { className: 'dropdown-item__meta', text: '2× Hi-Res' }),
          ],
        ),
        el(
          'button',
          {
            className: 'dropdown-item',
            attrs: { type: 'button', role: 'menuitem' },
            events: { click: () => this.callbacks.onExportSvg() },
          },
          [
            createIcon('download'),
            el('span', { text: 'Export SVG' }),
            el('span', { className: 'dropdown-item__meta', text: 'Vector' }),
          ],
        ),
        el(
          'button',
          {
            className: 'dropdown-item',
            attrs: { type: 'button', role: 'menuitem' },
            events: { click: () => this.callbacks.onExportEditableSvg?.() },
          },
          [
            createIcon('download'),
            el('span', { text: 'Export Editable .nym.svg' }),
            el('span', { className: 'dropdown-item__meta', text: 'Round-trip' }),
          ],
        ),
        el(
          'button',
          {
            className: 'dropdown-item',
            attrs: { type: 'button', role: 'menuitem' },
            events: { click: () => this.callbacks.onExportJson() },
          },
          [createIcon('fileJson'), el('span', { text: 'Export JSON' })],
        ),
        el(
          'button',
          {
            className: 'dropdown-item',
            attrs: { type: 'button', role: 'menuitem' },
            events: { click: () => this.callbacks.onExportMermaid?.() },
          },
          [
            createIcon('mermaid'),
            el('span', { text: 'Copy Mermaid.js' }),
            el('span', { className: 'dropdown-item__meta', text: 'Flowchart' }),
          ],
        ),
        el('div', { className: 'dropdown-sep', attrs: { role: 'separator' } }),
        this.importImageMenuBtn,
        this.importJsonMenuBtn,
        (this.importMermaidMenuBtn = el(
          'button',
          {
            className: 'dropdown-item',
            attrs: { type: 'button', role: 'menuitem' },
            events: { click: () => this.callbacks.onOpenMermaidModal?.('import') },
          },
          [
            createIcon('mermaid'),
            el('span', { text: 'Import Mermaid / AI…' }),
            el('span', { className: 'dropdown-item__meta', text: 'Diagram' }),
          ],
        )),
      ],
    );

    this.imageImportInput = el('input', {
      className: 'sr-only',
      attrs: {
        type: 'file',
        accept: 'image/png,image/jpeg,image/webp,image/gif',
        'aria-label': 'Import local image file',
      },
      events: {
        change: () => {
          const file = this.imageImportInput.files?.[0];
          this.imageImportInput.value = '';
          if (file) {
            this.callbacks.onImportImageFile(file);
          }
        },
      },
    });

    this.fileImportInput = el('input', {
      className: 'sr-only',
      attrs: {
        type: 'file',
        accept: '.nym.svg,.svg,.excalidraw,.json,image/svg+xml,application/json',
        'aria-label': 'Import .nym.svg, .excalidraw, or .json file',
      },
      events: {
        change: () => {
          const file = this.fileImportInput.files?.[0];
          this.fileImportInput.value = '';
          if (file) {
            this.callbacks.onImportJsonFile(file);
          }
        },
      },
    });

    const shareBtn = el(
      'button',
      {
        className: 'btn btn--primary',
        attrs: { type: 'button', 'aria-label': 'Share room link' },
        events: { click: () => this.callbacks.onToggleRoomModal(true) },
      },
      [createIcon('share'), el('span', { text: 'Room' })],
    );

    this.commandPaletteBtn = el(
      'button',
      {
        className: 'command-btn',
        attrs: {
          type: 'button',
          title: `Open Command Palette (${this._isMac ? 'Cmd+K' : 'Ctrl+K'})`,
          'aria-label': 'Open Command Palette',
          'aria-keyshortcuts': this._isMac ? 'Meta+k' : 'Control+k',
        },
        events: { click: () => this.callbacks.onToggleCommandPalette?.(true) },
      },
      [
        createIcon('search'),
        el('span', { className: 'command-btn__label', text: 'Commands' }),
        el('kbd', { className: 'kbd command-btn__kbd', text: this._isMac ? '⌘K' : 'Ctrl+K' }),
      ],
    );

    this.templatesBtn = el(
      'button',
      {
        className: 'templates-btn',
        attrs: {
          type: 'button',
          title: 'Insert diagram template',
          'aria-label': 'Open templates library',
        },
        events: { click: () => this.callbacks.onToggleTemplatesModal?.(true) },
      },
      [createIcon('templates'), el('span', { className: 'templates-btn__label', text: 'Templates' })],
    );

    this.presentBtn = el(
      'button',
      {
        className: 'present-btn',
        attrs: {
          type: 'button',
          title: 'Present frames as slides (F5)',
          'aria-label': 'Present frames as slides',
        },
        events: { click: () => this.callbacks.onStartPresentation?.() },
      },
      [createIcon('play'), el('span', { className: 'present-btn__label', text: 'Present' })],
    );

    this.securityBadge = el('span', {
      className: 'security-badge',
      attrs: { hidden: true, 'aria-live': 'polite' },
    });

    const topbar = el('header', { className: 'topbar', attrs: { role: 'banner' } }, [
      el('div', { className: 'topbar__left' }, [
        el('div', { className: 'brand' }, [
          el('img', {
            className: 'brand__mark',
            attrs: { src: brandMarkUrl, alt: `${APP_NAME} logo` },
          }),
          el('div', { className: 'brand__text' }, [
            el('span', { className: 'brand__name', text: APP_NAME }),
            el('span', { className: 'brand__sub', text: BRAND_NAME }),
          ]),
        ]),
        el('div', { className: 'topbar-divider', attrs: { 'aria-hidden': 'true' } }),
        this.boardsBtn,
        this.titleInput,
      ]),
      el('div', { className: 'topbar__center' }, [
        el('span', { className: 'tagline-caption', text: TAGLINE }),
      ]),
      el('div', { className: 'topbar__right' }, [
        this.offlineBadge,
        this.securityBadge,
        this.saveStatusBtn,
        this.roomBadge,
        this.installAppBtn,
        this.commandPaletteBtn,
        this.templatesBtn,
        this.presentBtn,
        this.themeToggleBtn,
        this.inspectorToggleBtn,
        el('div', { className: 'menu-anchor' }, [
          this.exportMenuBtn,
          this.exportMenu,
          this.fileImportInput,
          this.imageImportInput,
        ]),
        shareBtn,
      ]),
    ]);

    // Canvas Stage + Inline Text Editor Overlay
    this.canvas = el('canvas', {
      className: 'canvas-stage__surface',
      attrs: {
        id: 'board-canvas',
        tabindex: '-1',
        'aria-label': 'Interactive whiteboard canvas',
      },
    });

    this.cursorCanvas = el('canvas', {
      className: 'canvas-stage__overlay',
      attrs: {
        id: 'board-cursor-canvas',
        'aria-hidden': 'true',
      },
    });

    this.inlineEditor = el('textarea', {
      className: 'inline-editor',
      attrs: {
        hidden: true,
        'aria-label': 'Edit board text',
        spellcheck: 'true',
      },
      events: {
        input: () => this.callbacks.onTextEditInput?.(this.inlineEditor.value),
        blur: () => this.callbacks.onCommitTextEdit(),
        keydown: (event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            this.callbacks.onCancelTextEdit();
          } else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            this.callbacks.onCommitTextEdit();
          }
        },
        pointerdown: (event) => event.stopPropagation(),
      },
    });

    this._emptyEditHints = [
      el(
        'button',
        {
          className: 'hint-btn',
          attrs: { type: 'button' },
          events: { click: () => this.callbacks.onSelectTool('pen') },
        },
        [el('span', { text: 'Draw' }), el('kbd', { className: 'kbd', text: 'P' })],
      ),
      el(
        'button',
        {
          className: 'hint-btn',
          attrs: { type: 'button' },
          events: { click: () => this.callbacks.onSelectTool('sticky') },
        },
        [el('span', { text: 'Sticky' }), el('kbd', { className: 'kbd', text: 'S' })],
      ),
      el(
        'button',
        {
          className: 'hint-btn',
          attrs: { type: 'button' },
          events: { click: () => this.callbacks.onSelectTool('rect') },
        },
        [el('span', { text: 'Shape' }), el('kbd', { className: 'kbd', text: 'R' })],
      ),
      el(
        'button',
        {
          className: 'hint-btn',
          attrs: { type: 'button' },
          events: { click: () => this.callbacks.onToggleTemplatesModal?.(true) },
        },
        [createIcon('templates'), el('span', { text: 'Templates' })],
      ),
    ];

    this.loadSampleBtn = el(
      'button',
      {
        className: 'btn btn--primary canvas-empty__cta',
        attrs: { type: 'button', 'aria-label': 'Load Sample Architecture' },
        events: { click: () => this.callbacks.onLoadSampleArchitecture?.() },
      },
      [createIcon('templates'), el('span', { text: 'Load Sample Architecture' })],
    );

    this.canvasEmpty = el(
      'div',
      {
        className: 'canvas-empty',
        attrs: { 'aria-label': 'Empty board quick actions', hidden: true },
      },
      [
        el('p', { className: 'canvas-empty__title', text: 'Think Together. Create Together.' }),
        el('p', {
          className: 'canvas-empty__subtitle',
          text: 'Select a tool on the left dock or start with a quick action below.',
        }),
        this.loadSampleBtn,
        el('div', { className: 'canvas-empty__hints' }, [
          ...this._emptyEditHints,
          el(
            'button',
            {
              className: 'hint-btn',
              attrs: { type: 'button' },
              events: { click: () => this.callbacks.onToggleShortcutsModal(true) },
            },
            [el('span', { text: 'Shortcuts' }), el('kbd', { className: 'kbd', text: '?' })],
          ),
        ]),
      ],
    );

    this.contextMenu = null;

    this.canvasStage = el('main', { className: 'canvas-stage' }, [
      this.canvas,
      this.cursorCanvas,
      this.canvasEmpty,
      this.inlineEditor,
    ]);

    // Contextual Dark Selection Bar
    this.selectionBar = this._buildSelectionBar();

    // Dark Floating Tool Dock
    const dockChildren = [];
    let lastGroup = null;
    for (const tool of TOOL_DEFINITIONS) {
      if (lastGroup !== null && tool.group !== lastGroup) {
        dockChildren.push(el('div', { className: 'dock-divider', attrs: { role: 'separator' } }));
      }
      lastGroup = tool.group;

      const btn = el(
        'button',
        {
          className: 'tool-btn',
          attrs: {
            type: 'button',
            'aria-label': `${tool.label} tool`,
            'aria-keyshortcuts': tool.shortcut,
            'aria-pressed': 'false',
          },
          dataset: {
            tool: tool.id,
            tooltip: `${tool.label} (${tool.shortcut})`,
          },
          events: {
            click: () => this.callbacks.onSelectTool(tool.id),
          },
        },
        [createIcon(tool.icon), el('span', { className: 'tool-btn__key', text: tool.shortcut })],
      );

      this._toolButtons.set(tool.id, btn);
      dockChildren.push(btn);
    }

    const toolDock = el(
      'nav',
      {
        className: 'tool-dock',
        attrs: { 'aria-label': 'Drawing tools' },
      },
      dockChildren,
    );

    // Bottom Left Controls (Undo/Redo + Coordinates)
    this.undoBtn = el(
      'button',
      {
        className: 'btn btn--ghost btn--icon',
        attrs: {
          type: 'button',
          title: 'Undo (Ctrl+Z)',
          'aria-label': 'Undo',
          disabled: true,
        },
        events: { click: () => this.callbacks.onUndo() },
      },
      [createIcon('undo')],
    );

    this.redoBtn = el(
      'button',
      {
        className: 'btn btn--ghost btn--icon',
        attrs: {
          type: 'button',
          title: 'Redo (Ctrl+Y)',
          'aria-label': 'Redo',
          disabled: true,
        },
        events: { click: () => this.callbacks.onRedo() },
      },
      [createIcon('redo')],
    );

    this.coordReadout = el('span', { className: 'coord-readout', text: 'x: 0  y: 0' });

    const bottomLeft = el('div', { className: 'hud-bottom-left' }, [
      el('div', { className: 'control-group' }, [this.undoBtn, this.redoBtn]),
      el('div', { className: 'control-group' }, [this.coordReadout]),
    ]);

    // Bottom Right Zoom Controls
    this.zoomReadout = el('button', {
      className: 'zoom-readout',
      attrs: {
        type: 'button',
        title: 'Reset zoom and center view (0)',
        'aria-label': 'Reset zoom to 100 percent',
      },
      text: '100%',
      events: { click: () => this.callbacks.onResetView() },
    });

    const bottomRight = el('div', { className: 'hud-bottom-right', attrs: { 'aria-label': 'Zoom controls' } }, [
      el(
        'button',
        {
          className: 'btn btn--ghost btn--icon',
          attrs: { type: 'button', title: 'Zoom out', 'aria-label': 'Zoom out' },
          events: { click: () => this.callbacks.onZoomStep(-1) },
        },
        [createIcon('minus')],
      ),
      this.zoomReadout,
      el(
        'button',
        {
          className: 'btn btn--ghost btn--icon',
          attrs: { type: 'button', title: 'Zoom in', 'aria-label': 'Zoom in' },
          events: { click: () => this.callbacks.onZoomStep(1) },
        },
        [createIcon('plus')],
      ),
      el('div', { className: 'topbar-divider', attrs: { 'aria-hidden': 'true' } }),
      (this.minimapToggleBtn = el(
        'button',
        {
          className: 'btn btn--ghost btn--icon',
          attrs: {
            type: 'button',
            title: 'Toggle minimap',
            'aria-label': 'Toggle minimap',
            'aria-pressed': 'true',
          },
          events: { click: () => this.callbacks.onToggleMinimap?.() },
        },
        [createIcon('map')],
      )),
      el(
        'button',
        {
          className: 'btn btn--ghost btn--icon',
          attrs: { type: 'button', title: 'Keyboard shortcuts (?)', 'aria-label': 'Keyboard shortcuts' },
          events: { click: () => this.callbacks.onToggleShortcutsModal(true) },
        },
        [createIcon('keyboard')],
      ),
    ]);

    this.minimapCanvas = el('canvas', {
      className: 'minimap__canvas',
      attrs: { id: 'board-minimap', 'aria-label': 'Canvas navigation minimap' },
    });
    this.minimap = el('div', { className: 'minimap' }, [this.minimapCanvas]);

    // Right Collapsible Inspector
    this.inspector = this._buildInspector();

    // Modals
    this.roomModalBackdrop = this._buildRoomModal();
    this.boardsModalBackdrop = this._buildBoardsModal();
    this.templatesModalBackdrop = this._buildTemplatesModal();
    this.mermaidModalBackdrop = this._buildMermaidModal();
    this.shortcutsModalBackdrop = this._buildShortcutsModal();

    // Presentation Mode Floating Navigation Bar
    this.presPrevBtn = el(
      'button',
      {
        className: 'presentation-bar__btn',
        attrs: { type: 'button', title: 'Previous slide (Left Arrow)', 'aria-label': 'Previous slide' },
        events: { click: () => this.callbacks.onPresentationPrev?.() },
      },
      [createIcon('chevronLeft')],
    );
    this.presLabel = el('span', { className: 'presentation-bar__label', text: '1 / 1' });
    this.presNextBtn = el(
      'button',
      {
        className: 'presentation-bar__btn',
        attrs: { type: 'button', title: 'Next slide (Right Arrow)', 'aria-label': 'Next slide' },
        events: { click: () => this.callbacks.onPresentationNext?.() },
      },
      [createIcon('chevronRight')],
    );
    this.presLaserBtn = el(
      'button',
      {
        className: 'presentation-bar__btn',
        attrs: {
          type: 'button',
          title: 'Toggle laser pointer (K)',
          'aria-label': 'Toggle laser pointer',
          'aria-pressed': 'false',
        },
        events: { click: () => this.callbacks.onTogglePresentationLaser?.() },
      },
      [createIcon('laser'), el('span', { text: 'Laser' })],
    );
    this.presExitBtn = el(
      'button',
      {
        className: 'presentation-bar__btn',
        attrs: { type: 'button', title: 'Exit presentation (Esc)', 'aria-label': 'Exit presentation' },
        events: { click: () => this.callbacks.onStopPresentation?.() },
      },
      [createIcon('close'), el('span', { text: 'Exit' })],
    );
    this.presentationBar = el(
      'div',
      {
        className: 'presentation-bar',
        attrs: { role: 'toolbar', 'aria-label': 'Slide presentation controls', hidden: true },
      },
      [
        this.presPrevBtn,
        this.presLabel,
        this.presNextBtn,
        el('div', { className: 'presentation-bar__divider', attrs: { 'aria-hidden': 'true' } }),
        this.presLaserBtn,
        this.presExitBtn,
      ],
    );

    this.followBannerLabel = el('span', { text: '' });
    this.followBannerStopBtn = el('button', {
      className: 'follow-banner__stop',
      attrs: { type: 'button', 'aria-label': 'Stop following' },
      text: 'Stop',
      events: {
        click: () => {
          if (this.appState.get('followingPeerId')) {
            this.callbacks.onStopFollowing?.();
          } else if (this.appState.get('isSpotlighting')) {
            this.callbacks.onToggleSpotlight?.(false);
          }
        },
      },
    });
    this.followBanner = el(
      'div',
      {
        className: 'follow-banner',
        attrs: { role: 'status', 'aria-live': 'polite', hidden: true },
      },
      [createIcon('eye'), this.followBannerLabel, this.followBannerStopBtn],
    );

    this.commandPalette = null;

    // Toast Region
    this.toastRegion = el('div', {
      className: 'toast-region',
      attrs: { role: 'status', 'aria-live': 'polite' },
    });

    this.root.append(
      topbar,
      this.canvasStage,
      this.selectionBar,
      toolDock,
      this.inspector,
      bottomLeft,
      this.minimap,
      bottomRight,
      this.presentationBar,
      this.followBanner,
      this.roomModalBackdrop,
      this.boardsModalBackdrop,
      this.templatesModalBackdrop,
      this.mermaidModalBackdrop,
      this.shortcutsModalBackdrop,
      this.toastRegion,
    );
  }

  _ensureCommandPalette() {
    if (this.commandPalette) {
      return Promise.resolve(this.commandPalette);
    }
    if (!this._commandPalettePromise) {
      this._commandPalettePromise = import('./command-palette.js')
        .then(({ CommandPalette, buildCommandRegistry }) => {
          if (this._destroyed) {
            return null;
          }
          if (!this.commandPalette) {
            this.commandPalette = new CommandPalette({
              commands: buildCommandRegistry({ isMac: this._isMac }),
              getContext: () => this.getMenuContext(),
              onExecute: (cmd) => this.callbacks.onExecuteCommand?.(cmd.action),
              onClose: () => this.callbacks.onToggleCommandPalette?.(false),
            });
            this.root.insertBefore(this.commandPalette.backdrop, this.toastRegion);
          }
          return this.commandPalette;
        })
        .catch((err) => {
          this._commandPalettePromise = null;
          throw err;
        });
    }
    return this._commandPalettePromise;
  }

  _ensureContextMenu() {
    if (this.contextMenu) {
      return Promise.resolve(this.contextMenu);
    }
    if (!this._contextMenuPromise) {
      this._contextMenuPromise = import('./context-menu.js')
        .then(({ ContextMenu }) => {
          if (this._destroyed) {
            return null;
          }
          if (!this.contextMenu) {
            this.contextMenu = new ContextMenu({
              isMac: this._isMac,
              onExecute: (action) => this.callbacks.onExecuteCommand?.(action),
              onClose: () => {
                this.canvas?.focus?.();
              },
            });
            this.canvasStage?.append(this.contextMenu.root);
          }
          return this.contextMenu;
        })
        .catch((err) => {
          this._contextMenuPromise = null;
          throw err;
        });
    }
    return this._contextMenuPromise;
  }

  getMenuContext() {
    const state = this.appState.getSnapshot();
    const isReadOnly = Boolean(state.isReadOnly);
    const selectedIds = state.selectedIds || [];
    const selectedObjects = selectedIds.map((id) => this.docStore.getObject(id)).filter(Boolean);
    const unlockedCount = selectedObjects.filter((obj) => !obj.locked).length;
    const allLocked = selectedObjects.length > 0 && unlockedCount === 0;
    const uniqueGroupIds = new Set(selectedObjects.map((obj) => obj.groupId).filter(Boolean));
    const hasGroupedSelection = uniqueGroupIds.size > 0;
    const allShareSingleGroup =
      selectedObjects.length >= 2 &&
      uniqueGroupIds.size === 1 &&
      selectedObjects.every((obj) => Boolean(obj.groupId));

    return {
      selectedCount: selectedObjects.length,
      unlockedCount,
      arrangementCount: countArrangementUnits(selectedIds, this.docStore.getAllObjects()),
      isReadOnly,
      allLocked,
      canGroup: !isReadOnly && unlockedCount >= 2 && !allShareSingleGroup,
      canUngroup: !isReadOnly && !allLocked && hasGroupedSelection,
      canUndo: this.docStore.canUndo(),
      canRedo: this.docStore.canRedo(),
      objectCount: this.docStore.getObjectCount(),
      theme: state.theme || 'light',
    };
  }

  openContextMenu({ clientX, clientY }) {
    if (!this.canvasStage) {
      return;
    }
    const seq = ++this._contextMenuSeq;
    this._ensureContextMenu()
      .then((menu) => {
        if (!menu || this._destroyed || seq !== this._contextMenuSeq || !this.canvasStage) {
          return;
        }
        const st = this.appState.getSnapshot();
        if (
          st.commandPaletteOpen ||
          st.boardsModalOpen ||
          st.templatesModalOpen ||
          st.mermaidModalOpen ||
          st.roomModalOpen ||
          st.shortcutsModalOpen ||
          Boolean(st.editingObjectId)
        ) {
          return;
        }
        const stageRect = this.canvasStage.getBoundingClientRect();
        menu.openAt({
          clientX,
          clientY,
          stageRect,
          context: this.getMenuContext(),
        });
      })
      .catch(() => {
        if (!this._destroyed && seq === this._contextMenuSeq) {
          this.showToast('Unable to open context menu. Check your connection and try again.');
        }
      });
  }

  closeContextMenu() {
    this._contextMenuSeq += 1;
    this.contextMenu?.close();
  }

  setMermaidInput(text) {
    if (this.mermaidInput) {
      this.mermaidInput.value = String(text || '');
    }
  }

  setMermaidFeedback(message = '', tone = 'error') {
    if (!this.mermaidFeedback) {
      return;
    }
    this.mermaidFeedback.textContent = message;
    this.mermaidFeedback.dataset.tone = tone;
    this.mermaidFeedback.hidden = !message;
  }

  setAiFeedback(message = '', tone = 'error') {
    if (!this.aiFeedback) {
      return;
    }
    this.aiFeedback.textContent = message;
    this.aiFeedback.dataset.tone = tone;
    this.aiFeedback.hidden = !message;
  }

  _buildMermaidModal() {
    this.mermaidTabImportBtn = el('button', {
      className: 'modal-tab',
      attrs: {
        type: 'button',
        role: 'tab',
        id: 'mermaid-tab-import',
        'aria-selected': 'true',
        'aria-controls': 'mermaid-panel-import',
      },
      text: 'Import Mermaid',
      events: { click: () => this.callbacks.onSelectMermaidTab?.('import') },
    });

    this.mermaidTabAiBtn = el('button', {
      className: 'modal-tab',
      attrs: {
        type: 'button',
        role: 'tab',
        id: 'mermaid-tab-ai',
        'aria-selected': 'false',
        'aria-controls': 'mermaid-panel-ai',
      },
      text: 'AI Generate',
      events: { click: () => this.callbacks.onSelectMermaidTab?.('ai') },
    });

    this.mermaidInput = el('textarea', {
      className: 'mermaid-textarea',
      attrs: {
        id: 'mermaid-source-input',
        'aria-label': 'Mermaid flowchart syntax',
        spellcheck: 'false',
        placeholder: 'flowchart LR\n  A[Client] --> B[API Gateway]\n  B --> C{Authorized?}\n  C -->|Yes| D(Service)\n  C -->|No| E[401 Error]',
      },
    });
    this.mermaidFeedback = el('p', {
      className: 'mermaid-feedback',
      attrs: { role: 'alert', hidden: true },
    });
    this.mermaidInsertBtn = el(
      'button',
      {
        className: 'btn btn--primary',
        attrs: { type: 'button' },
        events: {
          click: () => this.callbacks.onImportMermaid?.(this.mermaidInput.value),
        },
      },
      [createIcon('mermaid'), el('span', { text: 'Insert Diagram' })],
    );

    this.mermaidImportPanel = el(
      'div',
      {
        className: 'modal-panel',
        attrs: {
          role: 'tabpanel',
          id: 'mermaid-panel-import',
          'aria-labelledby': 'mermaid-tab-import',
        },
      },
      [
        el('label', {
          className: 'modal__label',
          attrs: { for: 'mermaid-source-input' },
          text: 'Paste Mermaid flowchart syntax (graph TD, flowchart LR, [ ], ( ), { }, -->)',
        }),
        this.mermaidInput,
        this.mermaidFeedback,
        el('div', { className: 'modal-actions-end' }, [
          el('button', {
            className: 'btn btn--ghost',
            attrs: { type: 'button' },
            text: 'Cancel',
            events: { click: () => this.callbacks.onCloseMermaidModal?.() },
          }),
          this.mermaidInsertBtn,
        ]),
      ],
    );

    this.aiPromptInput = el('textarea', {
      className: 'mermaid-textarea mermaid-textarea--prompt',
      attrs: {
        id: 'ai-diagram-prompt',
        'aria-label': 'Describe the diagram to generate',
        maxlength: '600',
        placeholder: 'e.g., User signup flow with email verification, password hashing, and welcome email fallback',
      },
    });
    this.aiFeedback = el('p', {
      className: 'mermaid-feedback',
      attrs: { role: 'alert', hidden: true },
    });
    this.aiGenerateBtn = el(
      'button',
      {
        className: 'btn btn--primary',
        attrs: { type: 'button' },
        events: {
          click: () => this.callbacks.onGenerateDiagramWithAi?.(this.aiPromptInput.value),
        },
      },
      [el('span', { text: 'Generate Diagram' })],
    );

    this.mermaidAiPanel = el(
      'div',
      {
        className: 'modal-panel',
        attrs: {
          role: 'tabpanel',
          id: 'mermaid-panel-ai',
          'aria-labelledby': 'mermaid-tab-ai',
          hidden: true,
        },
      },
      [
        el('div', { className: 'privacy-notice', attrs: { role: 'note' } }, [
          createIcon('shield'),
          el('span', {
            text: 'Privacy notice: Only the text prompt below is sent to Cloudflare Workers AI. Zero board content, room IDs, or E2EE encryption keys ever leave your browser.',
          }),
        ]),
        el('label', {
          className: 'modal__label',
          attrs: { for: 'ai-diagram-prompt' },
          text: 'Describe your diagram (max 600 characters)',
        }),
        this.aiPromptInput,
        this.aiFeedback,
        el('div', { className: 'modal-actions-end' }, [
          el('button', {
            className: 'btn btn--ghost',
            attrs: { type: 'button' },
            text: 'Cancel',
            events: { click: () => this.callbacks.onCloseMermaidModal?.() },
          }),
          this.aiGenerateBtn,
        ]),
      ],
    );

    const backdrop = el(
      'div',
      {
        className: 'modal-backdrop',
        attrs: {
          hidden: true,
          role: 'dialog',
          'aria-modal': 'true',
          'aria-labelledby': 'mermaid-modal-title',
        },
        events: {
          click: (event) => {
            if (event.target === backdrop) {
              this.callbacks.onCloseMermaidModal?.();
            }
          },
        },
      },
      [
        el('div', { className: 'modal modal--wide' }, [
          el('div', { className: 'modal__header' }, [
            el('div', {}, [
              el('h2', {
                className: 'modal__title',
                id: 'mermaid-modal-title',
                text: 'Import Mermaid & AI Generator',
              }),
              el('p', {
                className: 'modal__subtitle',
                text: 'Convert Mermaid flowchart syntax — or generate one from a prompt — into editable shapes and bound connectors.',
              }),
            ]),
            el(
              'button',
              {
                className: 'btn btn--ghost btn--icon',
                attrs: { type: 'button', 'aria-label': 'Close Mermaid import dialog' },
                events: { click: () => this.callbacks.onCloseMermaidModal?.() },
              },
              [createIcon('close')],
            ),
          ]),
          el('div', { className: 'modal__body' }, [
            el('div', { className: 'modal-tabs', attrs: { role: 'tablist', 'aria-label': 'Diagram import mode' } }, [
              this.mermaidTabImportBtn,
              this.mermaidTabAiBtn,
            ]),
            this.mermaidImportPanel,
            this.mermaidAiPanel,
          ]),
        ]),
      ],
    );
    return backdrop;
  }

  _buildTemplatePreviewSvg(primitives) {
    const svgNs = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNs, 'svg');
    svg.setAttribute('viewBox', '0 0 120 72');
    svg.setAttribute('class', 'template-card__preview');
    svg.setAttribute('aria-hidden', 'true');
    for (const [tag, attrs] of primitives || []) {
      const node = document.createElementNS(svgNs, tag);
      for (const [k, v] of Object.entries(attrs)) {
        node.setAttribute(k, String(v));
      }
      svg.appendChild(node);
    }
    return svg;
  }

  _populateTemplatesGrid() {
    if (this._templatesPopulated || this._templatesLoadingPromise || !this.templatesGrid) {
      return;
    }
    clearChildren(this.templatesGrid);
    this.templatesGrid.append(el('div', { className: 'boards-empty', text: 'Loading templates…' }));
    this._templatesLoadingPromise = import('../templates/presets.js')
      .then(({ TEMPLATE_PRESETS }) => {
        if (!this.templatesGrid) return;
        clearChildren(this.templatesGrid);
        for (const tpl of TEMPLATE_PRESETS) {
          this.templatesGrid.append(
            el(
              'button',
              {
                className: 'template-card',
                attrs: {
                  type: 'button',
                  role: 'listitem',
                  'aria-label': `Insert ${tpl.title} template`,
                },
                dataset: { templateId: tpl.id },
                events: {
                  click: () => this.callbacks.onInsertTemplate?.(tpl.id),
                },
              },
              [
                this._buildTemplatePreviewSvg(tpl.preview),
                el('div', { className: 'template-card__meta' }, [
                  el('span', { className: 'template-card__title', text: tpl.title }),
                  el('span', { className: 'template-card__category', text: tpl.category }),
                ]),
                el('p', { className: 'template-card__desc', text: tpl.description }),
              ],
            ),
          );
        }
        this._templatesPopulated = true;
      })
      .catch(() => {
        if (!this._destroyed) {
          this.showToast('Unable to load templates. Check your connection and try again.');
        }
        if (!this.templatesGrid) return;
        clearChildren(this.templatesGrid);
        this.templatesGrid.append(
          el('div', { className: 'boards-empty', text: 'Could not load template previews.' }),
        );
      })
      .finally(() => {
        this._templatesLoadingPromise = null;
      });
  }

  _buildTemplatesModal() {
    this._templatesPopulated = false;
    this._templatesLoadingPromise = null;
    this.templatesGrid = el('div', { className: 'templates-grid', attrs: { role: 'list' } });

    const backdrop = el(
      'div',
      {
        className: 'modal-backdrop',
        attrs: {
          hidden: true,
          role: 'dialog',
          'aria-modal': 'true',
          'aria-labelledby': 'templates-modal-title',
        },
        events: {
          click: (event) => {
            if (event.target === backdrop) {
              this.callbacks.onToggleTemplatesModal?.(false);
            }
          },
        },
      },
      [
        el('div', { className: 'modal modal--wide' }, [
          el('div', { className: 'modal__header' }, [
            el('div', {}, [
              el('h2', {
                className: 'modal__title',
                id: 'templates-modal-title',
                text: 'Templates Library',
              }),
              el('p', {
                className: 'modal__subtitle',
                text: 'Offline-ready diagram presets — inserted at the center of your view in one undo step.',
              }),
            ]),
            el(
              'button',
              {
                className: 'btn btn--ghost btn--icon',
                attrs: { type: 'button', 'aria-label': 'Close templates dialog' },
                events: { click: () => this.callbacks.onToggleTemplatesModal?.(false) },
              },
              [createIcon('close')],
            ),
          ]),
          el('div', { className: 'modal__body' }, [this.templatesGrid]),
        ]),
      ],
    );
    return backdrop;
  }

  _buildSelectionBar() {
    this.selBarCount = el('span', { className: 'sel-bar__count', text: '1 selected' });

    this._selStrokeSwatches = STROKE_PALETTE.slice(0, 5).map((color) =>
      el('button', {
        className: 'sel-bar__swatch',
        attrs: {
          type: 'button',
          title: `Set stroke ${color}`,
          'aria-label': `Set stroke color ${color}`,
        },
        dataset: { swatchColor: color },
        events: { click: () => this.callbacks.onStyleChange({ strokeColor: color }) },
      }),
    );

    this._selStickySwatches = STICKY_PALETTE.map((color) =>
      el('button', {
        className: 'sel-bar__swatch',
        attrs: {
          type: 'button',
          title: `Set sticky note color ${color}`,
          'aria-label': `Set sticky note color ${color}`,
          hidden: true,
        },
        dataset: { swatchColor: color },
        events: { click: () => this.callbacks.onStyleChange({ fillColor: color }) },
      }),
    );

    return el(
      'div',
      {
        className: 'selection-bar',
        attrs: { role: 'toolbar', 'aria-label': 'Selected object actions', hidden: true },
      },
      [
        this.selBarCount,
        el('div', { className: 'sel-bar__divider', attrs: { 'aria-hidden': 'true' } }),
        ...this._selStrokeSwatches,
        ...this._selStickySwatches,
        el('div', { className: 'sel-bar__divider', attrs: { 'aria-hidden': 'true' } }),
        el(
          'button',
          {
            className: 'sel-bar__btn',
            attrs: { type: 'button', title: 'Duplicate (Ctrl+D)', 'aria-label': 'Duplicate selected' },
            events: { click: () => this.callbacks.onDuplicateSelected() },
          },
          [createIcon('copy')],
        ),
        el(
          'button',
          {
            className: 'sel-bar__btn',
            attrs: { type: 'button', title: 'Bring to front', 'aria-label': 'Bring to front' },
            events: { click: () => this.callbacks.onMoveLayer('front') },
          },
          [createIcon('layersUp')],
        ),
        el(
          'button',
          {
            className: 'sel-bar__btn',
            attrs: { type: 'button', title: 'Send to back', 'aria-label': 'Send to back' },
            events: { click: () => this.callbacks.onMoveLayer('back') },
          },
          [createIcon('layersDown')],
        ),
        (this.selGroupBtn = el(
          'button',
          {
            className: 'sel-bar__btn',
            attrs: {
              type: 'button',
              title: 'Group selected (Ctrl+G)',
              'aria-label': 'Group selected',
            },
            events: { click: () => this.callbacks.onGroupSelected?.() },
          },
          [createIcon('group')],
        )),
        (this.selUngroupBtn = el(
          'button',
          {
            className: 'sel-bar__btn',
            attrs: {
              type: 'button',
              title: 'Ungroup selected (Ctrl+Shift+G)',
              'aria-label': 'Ungroup selected',
            },
            events: { click: () => this.callbacks.onUngroupSelected?.() },
          },
          [createIcon('ungroup')],
        )),
        (this.selLockBtn = el(
          'button',
          {
            className: 'sel-bar__btn',
            attrs: {
              type: 'button',
              title: 'Lock / unlock selected object',
              'aria-label': 'Lock or unlock selected',
              'aria-pressed': 'false',
            },
            events: { click: () => this.callbacks.onToggleLockSelected?.() },
          },
          [createIcon('lock')],
        )),
        el('div', { className: 'sel-bar__divider', attrs: { 'aria-hidden': 'true' } }),
        el(
          'button',
          {
            className: 'sel-bar__btn sel-bar__btn--danger',
            attrs: { type: 'button', title: 'Delete (Del)', 'aria-label': 'Delete selected' },
            events: { click: () => this.callbacks.onDeleteSelected() },
          },
          [createIcon('trash')],
        ),
      ],
    );
  }

  _buildInspector() {
    const strokeGrid = el('div', { className: 'swatch-grid' });
    for (const color of STROKE_PALETTE) {
      const btn = el('button', {
        className: 'swatch',
        attrs: {
          type: 'button',
          'aria-label': `Stroke color ${color}`,
          'aria-pressed': 'false',
        },
        dataset: { swatchColor: color },
        events: { click: () => this.callbacks.onStyleChange({ strokeColor: color }) },
      });
      this._strokeSwatches.set(color, btn);
      strokeGrid.append(btn);
    }

    const fillGrid = el('div', { className: 'swatch-grid' });
    for (const color of FILL_PALETTE) {
      const isTransparent = color === 'transparent';
      const btn = el('button', {
        className: isTransparent ? 'swatch swatch--transparent' : 'swatch',
        attrs: {
          type: 'button',
          'aria-label': isTransparent ? 'No fill' : `Fill color ${color}`,
          'aria-pressed': 'false',
        },
        dataset: isTransparent || !ALLOWLISTED_SWATCH_COLORS.has(color) ? undefined : { swatchColor: color },
        events: { click: () => this.callbacks.onStyleChange({ fillColor: color }) },
      });
      this._fillSwatches.set(color, btn);
      fillGrid.append(btn);
    }

    this.strokeWidthInput = el('input', {
      className: 'range-input',
      attrs: {
        type: 'range',
        min: '1',
        max: '16',
        step: '1',
        value: String(this.appState.get('strokeWidth')),
        'aria-label': 'Stroke width',
      },
      events: {
        input: () => {
          const width = Number(this.strokeWidthInput.value);
          this.callbacks.onStyleChange({ strokeWidth: width });
        },
      },
    });
    this.strokeWidthValue = el('span', {
      className: 'range-value',
      text: `${this.appState.get('strokeWidth')}px`,
    });

    this._routingButtons = new Map();
    const routingGrid = el('div', {
      className: 'routing-group',
      attrs: { role: 'group', 'aria-label': 'Connector routing style' },
    });
    for (const [id, label] of [
      ['straight', 'Straight'],
      ['curved', 'Curved'],
      ['elbow', 'Elbow'],
    ]) {
      const btn = el('button', {
        className: 'routing-btn',
        attrs: {
          type: 'button',
          'aria-pressed': String(this.appState.get('connectorRouting') === id),
        },
        text: label,
        events: {
          click: () => this.callbacks.onStyleChange({ connectorRouting: id }),
        },
      });
      this._routingButtons.set(id, btn);
      routingGrid.append(btn);
    }

    return el(
      'aside',
      {
        className: 'inspector',
        attrs: { 'aria-label': 'Style properties', hidden: true },
      },
      [
        el('div', { className: 'inspector__header' }, [
          el('h2', { className: 'inspector__title', text: 'Style' }),
          el(
            'button',
            {
              className: 'btn btn--ghost btn--icon',
              attrs: { type: 'button', 'aria-label': 'Close style inspector' },
              events: { click: () => this.callbacks.onToggleInspector(false) },
            },
            [createIcon('close')],
          ),
        ]),
        el('div', { className: 'inspector__section' }, [
          el('span', { className: 'inspector__label', text: 'Stroke' }),
          strokeGrid,
        ]),
        el('div', { className: 'inspector__section' }, [
          el('span', { className: 'inspector__label', text: 'Fill' }),
          fillGrid,
        ]),
        el('div', { className: 'inspector__section' }, [
          el('span', { className: 'inspector__label', text: 'Stroke Width' }),
          el('div', { className: 'range-row' }, [this.strokeWidthInput, this.strokeWidthValue]),
        ]),
        el('div', { className: 'inspector__section' }, [
          el('span', { className: 'inspector__label', text: 'Connector Style' }),
          routingGrid,
        ]),
        this._buildSelectionSection(),
      ],
    );
  }

  _buildSelectionSection() {
    this.selectionCountLabel = el('span', { text: 'No selection' });

    this.duplicateBtn = el(
      'button',
      {
        className: 'btn btn--secondary btn--icon',
        attrs: { type: 'button', title: 'Duplicate (Ctrl+D)', 'aria-label': 'Duplicate selected', disabled: true },
        events: { click: () => this.callbacks.onDuplicateSelected() },
      },
      [createIcon('copy')],
    );

    this.bringFrontBtn = el(
      'button',
      {
        className: 'btn btn--secondary btn--icon',
        attrs: { type: 'button', title: 'Bring to front', 'aria-label': 'Bring to front', disabled: true },
        events: { click: () => this.callbacks.onMoveLayer('front') },
      },
      [createIcon('layersUp')],
    );

    this.sendBackBtn = el(
      'button',
      {
        className: 'btn btn--secondary btn--icon',
        attrs: { type: 'button', title: 'Send to back', 'aria-label': 'Send to back', disabled: true },
        events: { click: () => this.callbacks.onMoveLayer('back') },
      },
      [createIcon('layersDown')],
    );

    this.deleteSelectedBtn = el(
      'button',
      {
        className: 'btn btn--danger btn--full',
        attrs: { type: 'button', disabled: true, 'aria-label': 'Delete selected objects' },
        events: { click: () => this.callbacks.onDeleteSelected() },
      },
      [createIcon('trash'), el('span', { text: 'Delete Selected' })],
    );

    this.clearBoardBtn = el(
      'button',
      {
        className: 'btn btn--ghost btn--full',
        attrs: { type: 'button', disabled: true, 'aria-label': 'Clear all board objects' },
        events: {
          click: () => {
            if (!this._confirmClearBoard) {
              this._confirmClearBoard = true;
              this.sync();
              return;
            }
            this._confirmClearBoard = false;
            this.callbacks.onClearBoard();
          },
        },
      },
      [el('span', { text: 'Clear Board' })],
    );

    this.selectionSection = el('div', { className: 'inspector__section' }, [
      el('div', { className: 'selection-meta' }, [
        el('span', { className: 'inspector__label', text: 'Selection' }),
        this.selectionCountLabel,
      ]),
      el('div', { className: 'inspector__action-grid' }, [
        this.duplicateBtn,
        this.bringFrontBtn,
        this.sendBackBtn,
      ]),
      this.deleteSelectedBtn,
      el('div', { className: 'inspector__divider', attrs: { 'aria-hidden': 'true' } }),
      this.clearBoardBtn,
    ]);
    return this.selectionSection;
  }

  _buildRoomModal() {
    this.roomStatusCard = el('div', {
      className: 'room-status-card',
      dataset: { mode: 'local-only' },
    });
    this.roomStatusStateLabel = el('span', { text: 'Local only' });
    this.roomStatusCount = el('span', { className: 'room-status-card__count', text: '1 participant' });
    this.roomStatusDetail = el('p', { className: 'room-status-card__detail' });
    this.roomStatusError = el('p', {
      className: 'room-status-card__error',
      attrs: { hidden: true },
    });
    this.roomKeyMismatchBox = el('div', {
      className: 'room-status-card__warning',
      attrs: { hidden: true, role: 'alert' },
    });
    this.roomKeyMismatchNote = el('p', {
      className: 'room-status-card__warning-text',
      text: 'This commonly happens after a signaling Worker redeploy. Only trust the new key if you control or expect this server update.',
    });
    this.trustServerKeyBtn = el('button', {
      className: 'btn btn--secondary room-status-card__warning-btn',
      attrs: { type: 'button' },
      text: 'Trust New Server Key & Reconnect',
      events: {
        click: () => this.callbacks.onTrustNewServerKey?.(),
      },
    });
    this.roomKeyMismatchBox.append(this.roomKeyMismatchNote, this.trustServerKeyBtn);

    this.roomStatusCard.append(
      el('div', { className: 'room-status-card__row' }, [
        el('span', { className: 'room-status-card__state' }, [
          el('span', { className: 'room-status-card__dot', attrs: { 'aria-hidden': 'true' } }),
          this.roomStatusStateLabel,
        ]),
        this.roomStatusCount,
      ]),
      this.roomStatusDetail,
      this.roomStatusError,
      this.roomKeyMismatchBox,
    );

    this.spotlightToggleBtn = el(
      'button',
      {
        className: 'spotlight-toggle-btn',
        attrs: {
          type: 'button',
          'aria-pressed': 'false',
          title: 'Broadcast your camera view so others follow you',
        },
        events: { click: () => this.callbacks.onToggleSpotlight?.() },
      },
      [createIcon('spotlight'), el('span', { text: 'Follow Me / Spotlight' })],
    );

    this.roomParticipantsList = el('div', {
      className: 'participants-list',
      attrs: { role: 'list', 'aria-label': 'Active participants' },
    });

    this.roomIdInput = el('input', {
      className: 'text-input',
      attrs: {
        type: 'text',
        readonly: true,
        'aria-label': 'Current room identifier',
      },
    });

    this.roomLinkInput = el('input', {
      className: 'text-input',
      attrs: {
        type: 'text',
        readonly: true,
        'aria-label': 'Room share link',
      },
    });

    this.joinRoomInput = el('input', {
      className: 'text-input',
      attrs: {
        type: 'text',
        placeholder: 'e.g. abcd-1234-efgh',
        maxlength: '48',
        'aria-label': 'Room ID to join',
        spellcheck: 'false',
      },
      events: {
        keydown: (event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            this._submitJoinRoom();
          }
        },
        input: () => {
          this.joinRoomError.hidden = true;
        },
      },
    });
    this.joinRoomError = el('p', {
      className: 'room-input-error',
      attrs: { hidden: true, role: 'alert' },
    });

    this.signalingUrlInput = el('input', {
      className: 'text-input',
      attrs: {
        type: 'url',
        placeholder: 'wss://your-worker.workers.dev',
        'aria-label': 'Signaling server WebSocket URL',
        spellcheck: 'false',
      },
      events: {
        input: () => {
          this.signalingUrlError.hidden = true;
        },
      },
    });
    this.signalingUrlError = el('p', {
      className: 'room-input-error',
      attrs: { hidden: true, role: 'alert' },
    });

    const backdrop = el(
      'div',
      {
        className: 'modal-backdrop',
        attrs: { hidden: true, role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'room-modal-title' },
        events: {
          click: (event) => {
            if (event.target === backdrop) {
              this.callbacks.onToggleRoomModal(false);
            }
          },
        },
      },
      [
        el('div', { className: 'modal modal--wide' }, [
          el('div', { className: 'modal__header' }, [
            el('h2', { className: 'modal__title', id: 'room-modal-title', text: 'Collaboration Room' }),
            el(
              'button',
              {
                className: 'btn btn--ghost btn--icon',
                attrs: { type: 'button', 'aria-label': 'Close dialog' },
                events: { click: () => this.callbacks.onToggleRoomModal(false) },
              },
              [createIcon('close')],
            ),
          ]),
          el('div', { className: 'modal__body' }, [
            this.roomStatusCard,
            el('div', { className: 'modal__field' }, [
              el('div', { className: 'participants-header' }, [
                el('span', { className: 'modal__label', text: 'Participants' }),
                this.spotlightToggleBtn,
              ]),
              this.roomParticipantsList,
            ]),
            el('div', { className: 'modal__field' }, [
              el('label', { className: 'modal__label', text: 'Current Room ID' }),
              this.roomIdInput,
            ]),
            el('div', { className: 'modal__field' }, [
              el('label', { className: 'modal__label', text: 'Invite Link' }),
              el('div', { className: 'modal__input-row' }, [
                this.roomLinkInput,
                el(
                  'button',
                  {
                    className: 'btn btn--secondary',
                    attrs: { type: 'button', 'aria-label': 'Copy room invite link' },
                    events: { click: () => this.callbacks.onCopyRoomLink() },
                  },
                  [createIcon('copy'), el('span', { text: 'Copy' })],
                ),
              ]),
            ]),
            this._buildHostSecurityPanel(),
            el('div', { className: 'room-divider', attrs: { 'aria-hidden': 'true' } }),
            el('div', { className: 'modal__field' }, [
              el('label', { className: 'modal__label', text: 'Join Room by ID or Signed Invite Link' }),
              el('div', { className: 'modal__input-row' }, [
                this.joinRoomInput,
                el('button', {
                  className: 'btn btn--secondary',
                  attrs: { type: 'button' },
                  text: 'Join',
                  events: { click: () => this._submitJoinRoom() },
                }),
              ]),
              this.joinRoomError,
            ]),
            el('details', { className: 'room-signaling-details' }, [
              el('summary', { text: 'Signaling Server (Cross-Device WebRTC)' }),
              el('div', { className: 'modal__input-row' }, [
                this.signalingUrlInput,
                el('button', {
                  className: 'btn btn--secondary',
                  attrs: { type: 'button' },
                  text: 'Apply',
                  events: {
                    click: () => {
                      const err = this.callbacks.onUpdateSignalingUrl(this.signalingUrlInput.value);
                      if (err) {
                        this.signalingUrlError.textContent = err;
                        this.signalingUrlError.hidden = false;
                      } else {
                        this.signalingUrlError.hidden = true;
                      }
                    },
                  },
                }),
              ]),
              this.signalingUrlError,
              el('p', {
                className: 'modal__hint',
                text: 'Leave blank to run in local + same-browser cross-tab mode (BroadcastChannel does NOT sync across different devices). Deploy worker/signaling.js on Cloudflare Workers for cross-device WebRTC DataChannel sync.',
              }),
            ]),
          ]),
          el('div', { className: 'modal__footer modal__footer--split' }, [
            el('div', { className: 'modal__footer-group' }, [
              el('button', {
                className: 'btn btn--secondary',
                attrs: { type: 'button' },
                text: 'New Room',
                events: { click: () => this.callbacks.onCreateNewRoom() },
              }),
              el('button', {
                className: 'btn btn--danger',
                attrs: { type: 'button' },
                text: 'Leave Room',
                events: { click: () => this.callbacks.onLeaveRoom() },
              }),
            ]),
            el('div', { className: 'modal__footer-group' }, [
              el('button', {
                className: 'btn btn--secondary',
                attrs: { type: 'button' },
                text: 'Boards',
                events: {
                  click: () => {
                    this.callbacks.onToggleRoomModal(false);
                    this.callbacks.onOpenBoardsModal();
                  },
                },
              }),
              el('button', {
                className: 'btn btn--primary',
                attrs: { type: 'button' },
                text: 'Done',
                events: { click: () => this.callbacks.onToggleRoomModal(false) },
              }),
            ]),
          ]),
        ]),
      ],
    );

    return backdrop;
  }

  _buildHostSecurityPanel() {
    this.serverKeyPinPill = el('span', {
      className: 'security-status-pill',
      text: 'Unverified',
    });
    this.securityEpochValue = el('span', { className: 'security-meta-item__value', text: '1' });
    this.serverKeyFpValue = el('span', { className: 'security-meta-item__value', text: 'None' });
    this.hostKeyFpValue = el('span', { className: 'security-meta-item__value', text: 'Not registered' });

    this.registerHostBtn = el('button', {
      className: 'btn btn--secondary',
      attrs: { type: 'button' },
      text: 'Register as Host',
      events: { click: () => this.callbacks.onRegisterHost?.() },
    });
    this.revokeEpochBtn = el('button', {
      className: 'btn btn--secondary',
      attrs: { type: 'button' },
      text: 'Revoke Epoch',
      events: { click: () => this.callbacks.onRevokeEpoch?.() },
    });
    this.toggleLockdownBtn = el('button', {
      className: 'btn btn--danger',
      attrs: { type: 'button' },
      text: 'Lock Room',
      events: { click: () => this.callbacks.onToggleLockdown?.() },
    });

    this.inviteRoleSelect = el(
      'select',
      {
        className: 'security-select',
        attrs: { 'aria-label': 'Signed invite role' },
      },
      [
        el('option', { attrs: { value: 'editor' }, text: 'Editor' }),
        el('option', { attrs: { value: 'viewer' }, text: 'Viewer (read-only)' }),
      ],
    );
    this.inviteTtlSelect = el(
      'select',
      {
        className: 'security-select',
        attrs: { 'aria-label': 'Signed invite expiration' },
      },
      [
        el('option', { attrs: { value: '3600' }, text: '1 hour' }),
        el('option', { attrs: { value: '21600' }, text: '6 hours' }),
        el('option', { attrs: { value: '86400' }, text: '24 hours (max)' }),
      ],
    );
    this.generateInviteBtn = el('button', {
      className: 'btn btn--primary',
      attrs: { type: 'button' },
      text: 'Generate Signed Invite',
      events: {
        click: () =>
          this.callbacks.onGenerateSignedInvite?.({
            role: this.inviteRoleSelect.value,
            ttlSeconds: Number(this.inviteTtlSelect.value) || 3600,
          }),
      },
    });
    this.signedInviteOutput = el('input', {
      className: 'text-input text-input--mono',
      attrs: {
        type: 'text',
        readonly: true,
        placeholder: 'Generate a single-use Ed25519 signed invite link…',
        'aria-label': 'Generated signed invite link',
      },
    });
    this.copySignedInviteBtn = el('button', {
      className: 'btn btn--secondary',
      attrs: { type: 'button', 'aria-label': 'Copy signed invite link' },
      events: { click: () => this.callbacks.onCopySignedInvite?.() },
    }, [createIcon('copy'), el('span', { text: 'Copy' })]);

    this.transferKeyInput = el('input', {
      className: 'text-input text-input--mono',
      attrs: {
        type: 'text',
        placeholder: 'Target host ECDSA P-256 SPKI public key',
        'aria-label': 'Target host public key',
        spellcheck: 'false',
      },
    });
    this.transferOwnershipBtn = el('button', {
      className: 'btn btn--danger',
      attrs: { type: 'button' },
      text: 'Transfer',
      events: {
        click: () => {
          const target = this.transferKeyInput.value.trim();
          this.callbacks.onTransferOwnership?.(target);
        },
      },
    });

    this.hostFeedbackText = el('p', {
      className: 'security-feedback',
      attrs: { hidden: true, role: 'status' },
    });

    return el('div', { className: 'security-panel' }, [
      el('div', { className: 'security-panel__header' }, [
        el('h3', { className: 'security-panel__title', text: 'Room Security & Host Controls' }),
        this.serverKeyPinPill,
      ]),
      el('div', { className: 'security-meta-grid' }, [
        el('div', { className: 'security-meta-item' }, [
          el('span', { className: 'security-meta-item__label', text: 'Epoch' }),
          this.securityEpochValue,
        ]),
        el('div', { className: 'security-meta-item' }, [
          el('span', { className: 'security-meta-item__label', text: 'Server Key' }),
          this.serverKeyFpValue,
        ]),
        el('div', { className: 'security-meta-item' }, [
          el('span', { className: 'security-meta-item__label', text: 'Host Key' }),
          this.hostKeyFpValue,
        ]),
      ]),
      el('div', { className: 'security-controls-row' }, [
        this.registerHostBtn,
        this.revokeEpochBtn,
        this.toggleLockdownBtn,
      ]),
      el('div', { className: 'security-controls-row' }, [
        this.inviteRoleSelect,
        this.inviteTtlSelect,
        this.generateInviteBtn,
      ]),
      el('div', { className: 'modal__input-row' }, [
        this.signedInviteOutput,
        this.copySignedInviteBtn,
      ]),
      el('details', { className: 'room-signaling-details' }, [
        el('summary', { text: 'Transfer Room Ownership' }),
        el('div', { className: 'modal__input-row' }, [
          this.transferKeyInput,
          this.transferOwnershipBtn,
        ]),
      ]),
      this.hostFeedbackText,
      el('div', { className: 'e2ee-panel-row' }, [
        el('div', { className: 'e2ee-panel-row__info' }, [
          el('span', { className: 'e2ee-panel-row__title' }, [
            createIcon('shield'),
            (this.e2eeStatusLabel = el('span', { text: 'Zero-Knowledge E2EE: Off' })),
          ]),
          el('span', {
            className: 'e2ee-panel-row__desc',
            text: 'AES-GCM 256-bit key stays strictly in the URL #k= fragment and is never sent to any server.',
          }),
        ]),
        (this.toggleE2eeBtn = el('button', {
          className: 'btn btn--secondary',
          attrs: { type: 'button' },
          text: 'Enable E2EE',
          events: { click: () => this.callbacks.onToggleE2ee?.() },
        })),
      ]),
      el('p', {
        className: 'modal__hint',
        text: 'Protected by Ed25519 SessionTickets, ECDSA P-256 non-extractable host keys, single-use signed invites (max 24h), server key pinning, and optional AES-256-GCM E2EE.',
      }),
    ]);
  }

  _submitJoinRoom() {
    const raw = this.joinRoomInput.value;
    if (raw.includes('#') || raw.includes('invite=') || raw.includes('room=')) {
      const err = this.callbacks.onJoinRoomInput?.(raw);
      if (err) {
        this.joinRoomError.textContent = err;
        this.joinRoomError.hidden = false;
        return;
      }
      this.joinRoomError.hidden = true;
      this.joinRoomInput.value = '';
      return;
    }
    const normalized = normalizeRoomId(raw);
    if (!normalized) {
      this.joinRoomError.textContent =
        'Enter a valid room ID (4–48 characters) or paste a signed invite link.';
      this.joinRoomError.hidden = false;
      return;
    }
    this.joinRoomError.hidden = true;
    this.joinRoomInput.value = '';
    this.callbacks.onJoinRoom(normalized);
  }

  _buildBoardsModal() {
    this.boardsErrorBanner = el('div', {
      className: 'save-error-banner',
      attrs: { hidden: true, role: 'alert' },
    });
    this.boardsErrorText = el('span');
    const retryBtn = el('button', {
      className: 'btn btn--secondary',
      attrs: { type: 'button' },
      text: 'Retry save',
      events: { click: () => this.callbacks.onRetrySave() },
    });
    this.boardsErrorBanner.append(this.boardsErrorText, retryBtn);

    this.boardsListContainer = el('div', { className: 'boards-list', attrs: { role: 'list' } });

    const backdrop = el(
      'div',
      {
        className: 'modal-backdrop',
        attrs: { hidden: true, role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'boards-modal-title' },
        events: {
          click: (event) => {
            if (event.target === backdrop) {
              this._confirmDeleteBoardId = null;
              this._renamingBoardId = null;
              this.callbacks.onToggleBoardsModal(false);
            }
          },
        },
      },
      [
        el('div', { className: 'modal modal--wide' }, [
          el('div', { className: 'modal__header' }, [
            el('h2', { className: 'modal__title', id: 'boards-modal-title', text: 'Local Boards' }),
            el(
              'button',
              {
                className: 'btn btn--ghost btn--icon',
                attrs: { type: 'button', 'aria-label': 'Close boards dialog' },
                events: {
                  click: () => {
                    this._confirmDeleteBoardId = null;
                    this._renamingBoardId = null;
                    this.callbacks.onToggleBoardsModal(false);
                  },
                },
              },
              [createIcon('close')],
            ),
          ]),
          el('div', { className: 'modal__body' }, [
            this.boardsErrorBanner,
            el('div', { className: 'boards-toolbar' }, [
              el('span', { className: 'modal__label', text: 'Saved in this browser (IndexedDB)' }),
              el(
                'button',
                {
                  className: 'btn btn--primary',
                  attrs: { type: 'button' },
                  events: { click: () => this.callbacks.onCreateNewBoard() },
                },
                [createIcon('plus'), el('span', { text: 'New Board' })],
              ),
            ]),
            this._buildBoardSearchInput(),
            this.boardsListContainer,
            el('p', {
              className: 'modal__note',
              text: 'Storage is local to this browser profile only — it is not cloud backup or cross-device sync. Export important boards to JSON for external backup.',
            }),
          ]),
        ]),
      ],
    );

    return backdrop;
  }

  _buildBoardSearchInput() {
    this.boardsSearchInput = el('input', {
      className: 'text-input',
      attrs: {
        type: 'search',
        placeholder: 'Filter boards by name…',
        'aria-label': 'Filter saved boards',
      },
      events: {
        input: () => this.callbacks.onBoardsSearchChange(this.boardsSearchInput.value),
      },
    });
    return el('div', { className: 'search-field' }, [createIcon('search'), this.boardsSearchInput]);
  }

  _buildShortcutsModal() {
    const groups = [
      {
        title: 'Tools',
        items: [
          ['Select', ['V']],
          ['Pan Canvas', ['H']],
          ['Pen', ['P']],
          ['Eraser', ['E']],
          ['Rectangle', ['R']],
          ['Diamond', ['D']],
          ['Ellipse', ['O']],
          ['Line / Arrow', ['L', 'A']],
          ['Text / Sticky', ['T', 'S']],
          ['Import Image', ['I']],
        ],
      },
      {
        title: 'Editing & View',
        items: [
          ['Command Palette', ['Ctrl', 'K']],
          ['Undo', ['Ctrl', 'Z']],
          ['Redo', ['Ctrl', 'Y']],
          ['Group', ['Ctrl', 'G']],
          ['Ungroup', ['Ctrl', 'Shift', 'G']],
          ['Duplicate', ['Ctrl', 'D']],
          ['Paste', ['Ctrl', 'V']],
          ['Select All', ['Ctrl', 'A']],
          ['Delete', ['Del']],
          ['Temp Pan', ['Space']],
          ['Zoom', ['Ctrl', 'Scroll']],
          ['Reset View', ['0']],
          ['Dark Mode', ['Alt', 'Shift', 'D']],
        ],
      },
    ];

    const grid = el('div', { className: 'shortcuts-grid' });
    for (const group of groups) {
      const list = el('div', { className: 'shortcut-list' });
      for (const [label, keys] of group.items) {
        list.append(
          el('div', { className: 'shortcut-row' }, [
            el('span', { text: label }),
            el(
              'span',
              { className: 'shortcut-keys' },
              keys.map((key) => el('kbd', { className: 'kbd', text: key })),
            ),
          ]),
        );
      }
      grid.append(
        el('div', {}, [el('h3', { className: 'shortcut-group__title', text: group.title }), list]),
      );
    }

    const backdrop = el(
      'div',
      {
        className: 'modal-backdrop',
        attrs: {
          hidden: true,
          role: 'dialog',
          'aria-modal': 'true',
          'aria-labelledby': 'shortcuts-modal-title',
        },
        events: {
          click: (event) => {
            if (event.target === backdrop) {
              this.callbacks.onToggleShortcutsModal(false);
            }
          },
        },
      },
      [
        el('div', { className: 'modal modal--wide' }, [
          el('div', { className: 'modal__header' }, [
            el('h2', { className: 'modal__title', id: 'shortcuts-modal-title', text: 'Keyboard Shortcuts' }),
            el(
              'button',
              {
                className: 'btn btn--ghost btn--icon',
                attrs: { type: 'button', 'aria-label': 'Close shortcuts dialog' },
                events: { click: () => this.callbacks.onToggleShortcutsModal(false) },
              },
              [createIcon('close')],
            ),
          ]),
          el('div', { className: 'modal__body' }, [
            grid,
            el('p', {
              className: 'modal__note',
              text: 'Hold Shift while drawing shapes to constrain proportions, while resizing to preserve aspect ratio, or while rotating to snap to 15° increments.',
            }),
          ]),
        ]),
      ],
    );

    return backdrop;
  }

  _formatTimestamp(ts) {
    if (!ts) return 'Unknown date';
    try {
      return new Intl.DateTimeFormat(undefined, {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }).format(new Date(ts));
    } catch {
      return new Date(ts).toLocaleString();
    }
  }

  _renderBoardsList(state) {
    clearChildren(this.boardsListContainer);

    if (state.boardsLoading) {
      this.boardsListContainer.append(
        el('div', { className: 'boards-empty', text: 'Loading local boards…' }),
      );
      return;
    }

    const query = String(state.boardsSearch || '').trim().toLowerCase();
    const allBoards = state.boards || [];
    const boards = query
      ? allBoards.filter((b) => b.title.toLowerCase().includes(query) || b.id.includes(query))
      : allBoards;

    if (allBoards.length === 0) {
      this.boardsListContainer.append(
        el('div', {
          className: 'boards-empty',
          text: 'No saved local boards yet. Changes save automatically once storage is available.',
        }),
      );
      return;
    }

    if (boards.length === 0) {
      this.boardsListContainer.append(
        el('div', {
          className: 'boards-empty',
          text: `No boards match "${state.boardsSearch}".`,
        }),
      );
      return;
    }

    for (const board of boards) {
      const isActive = board.id === state.roomId;
      const isConfirmingDelete = this._confirmDeleteBoardId === board.id;
      const isRenaming = this._renamingBoardId === board.id;

      let mainContent;
      if (isRenaming) {
        const input = el('input', {
          className: 'text-input',
          attrs: {
            type: 'text',
            value: board.title,
            maxlength: '80',
            'aria-label': `Rename ${board.title}`,
          },
          events: {
            keydown: (event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                this._renamingBoardId = null;
                this.callbacks.onRenameBoardById(board.id, sanitizeBoardTitle(input.value, board.title));
              } else if (event.key === 'Escape') {
                event.preventDefault();
                this._renamingBoardId = null;
                this._renderBoardsList(this.appState.getSnapshot());
              }
            },
          },
        });
        mainContent = el('div', { className: 'board-row__main' }, [input]);
        window.requestAnimationFrame(() => {
          input.focus();
          input.select();
        });
      } else {
        const countLabel = `${board.objectCount} object${board.objectCount === 1 ? '' : 's'}`;
        const metaText = `${isActive ? 'Active · ' : ''}${countLabel} · Updated ${this._formatTimestamp(board.updatedAt)}`;
        mainContent = el('div', { className: 'board-row__main' }, [
          el('button', {
            className: 'board-row__title-btn',
            attrs: { type: 'button', title: `Open ${board.title}` },
            text: board.title,
            events: {
              click: () => {
                if (!isActive) {
                  this._confirmDeleteBoardId = null;
                  this._renamingBoardId = null;
                  this.callbacks.onOpenBoard(board.id);
                } else {
                  this.callbacks.onToggleBoardsModal(false);
                }
              },
            },
          }),
          el('span', { className: 'board-row__meta', text: metaText }),
        ]);
      }

      const actions = [];
      if (isConfirmingDelete) {
        actions.push(
          el('button', {
            className: 'btn btn--danger',
            attrs: { type: 'button', 'aria-label': `Confirm delete ${board.title}` },
            text: 'Confirm',
            events: {
              click: () => {
                this._confirmDeleteBoardId = null;
                this.callbacks.onDeleteBoard(board.id);
              },
            },
          }),
          el('button', {
            className: 'btn btn--ghost',
            attrs: { type: 'button' },
            text: 'Cancel',
            events: {
              click: () => {
                this._confirmDeleteBoardId = null;
                this._renderBoardsList(this.appState.getSnapshot());
              },
            },
          }),
        );
      } else if (isRenaming) {
        actions.push(
          el(
            'button',
            {
              className: 'btn btn--secondary btn--icon',
              attrs: { type: 'button', 'aria-label': 'Save board name' },
              events: {
                click: (event) => {
                  const row = event.currentTarget.closest('.board-row');
                  const input = row?.querySelector('input');
                  const nextTitle = sanitizeBoardTitle(input?.value || board.title, board.title);
                  this._renamingBoardId = null;
                  this.callbacks.onRenameBoardById(board.id, nextTitle);
                },
              },
            },
            [createIcon('check')],
          ),
          el(
            'button',
            {
              className: 'btn btn--ghost btn--icon',
              attrs: { type: 'button', 'aria-label': 'Cancel rename' },
              events: {
                click: () => {
                  this._renamingBoardId = null;
                  this._renderBoardsList(this.appState.getSnapshot());
                },
              },
            },
            [createIcon('close')],
          ),
        );
      } else {
        actions.push(
          el(
            'button',
            {
              className: 'btn btn--ghost btn--icon',
              attrs: { type: 'button', title: 'Rename board', 'aria-label': `Rename ${board.title}` },
              events: {
                click: () => {
                  this._confirmDeleteBoardId = null;
                  this._renamingBoardId = board.id;
                  this._renderBoardsList(this.appState.getSnapshot());
                },
              },
            },
            [createIcon('edit')],
          ),
          el(
            'button',
            {
              className: 'btn btn--ghost btn--icon',
              attrs: { type: 'button', title: 'Delete board', 'aria-label': `Delete ${board.title}` },
              events: {
                click: () => {
                  this._renamingBoardId = null;
                  this._confirmDeleteBoardId = board.id;
                  this._renderBoardsList(this.appState.getSnapshot());
                },
              },
            },
            [createIcon('trash')],
          ),
        );
      }

      this.boardsListContainer.append(
        el(
          'div',
          {
            className: 'board-row',
            attrs: { role: 'listitem' },
            dataset: { active: String(isActive) },
          },
          [mainContent, el('div', { className: 'board-row__actions' }, actions)],
        ),
      );
    }
  }

  _bindState() {
    this._onStateChange = () => this.sync();
    this.appState.addEventListener('change', this._onStateChange);
    this._unsubDoc = this.docStore.subscribe(() => this.syncHistory());
  }

  setDocStore(nextDocStore) {
    if (this._unsubDoc) {
      this._unsubDoc();
    }
    this.docStore = nextDocStore;
    this._unsubDoc = this.docStore.subscribe(() => this.syncHistory());
    this.syncHistory();
  }

  sync() {
    const state = this.appState.getSnapshot();
    const isReadOnly = Boolean(state.isReadOnly);

    this.canvasStage.dataset.tool = state.activeTool;
    this.canvasStage.dataset.readonly = String(isReadOnly);

    if (state.isLockedDown) {
      this.securityBadge.hidden = false;
      this.securityBadge.dataset.mode = 'lockdown';
      this.securityBadge.textContent = 'Locked Down';
      this.securityBadge.title = 'Emergency security lockdown active (read-only)';
    } else if (state.role === 'viewer') {
      this.securityBadge.hidden = false;
      this.securityBadge.dataset.mode = 'viewer';
      this.securityBadge.textContent = 'View Only';
      this.securityBadge.title = 'Read-only Viewer access';
    } else if (state.isEncrypted) {
      this.securityBadge.hidden = false;
      this.securityBadge.dataset.mode = 'e2ee';
      this.securityBadge.textContent = 'E2EE';
      this.securityBadge.title = 'Zero-Knowledge AES-256-GCM encryption enabled (key kept in URL #k=)';
    } else {
      this.securityBadge.hidden = true;
    }

    if (this.offlineBadge) {
      this.offlineBadge.hidden = !state.isOffline;
    }
    if (this.installAppBtn) {
      this.installAppBtn.hidden = !state.pwaInstallAvailable;
    }
    if (this.minimap) {
      this.minimap.hidden = !state.minimapOpen;
    }
    if (this.minimapToggleBtn) {
      this.minimapToggleBtn.setAttribute('aria-pressed', String(Boolean(state.minimapOpen)));
    }
    if (this.presentationBar) {
      const presenting = Boolean(state.isPresenting);
      this.presentationBar.hidden = !presenting;
      if (presenting) {
        this.root.dataset.presenting = 'true';
        const idx = Math.max(0, Number(state.slideIndex) || 0);
        const total = Math.max(1, Number(state.slideTotal) || 1);
        const label = state.slideLabel ? ` · ${state.slideLabel}` : '';
        this.presLabel.textContent = `${idx + 1} / ${total}${label}`;
        this.presPrevBtn.disabled = idx <= 0;
        this.presNextBtn.disabled = idx >= total - 1;
        this.presLaserBtn.setAttribute('aria-pressed', String(state.activeTool === 'laser'));
      } else {
        delete this.root.dataset.presenting;
      }
    }

    for (const [toolId, button] of this._toolButtons.entries()) {
      button.setAttribute('aria-pressed', String(toolId === state.activeTool));
      button.disabled = isReadOnly && toolId !== 'hand' && toolId !== 'select' && toolId !== 'laser';
    }

    for (const [color, swatch] of this._strokeSwatches.entries()) {
      swatch.setAttribute('aria-pressed', String(color === state.strokeColor));
      swatch.disabled = isReadOnly;
    }

    for (const [color, swatch] of this._fillSwatches.entries()) {
      swatch.setAttribute('aria-pressed', String(color === state.fillColor));
      swatch.disabled = isReadOnly;
    }

    this.strokeWidthInput.value = String(state.strokeWidth);
    this.strokeWidthInput.disabled = isReadOnly;
    this.strokeWidthValue.textContent = `${state.strokeWidth}px`;

    if (this._routingButtons) {
      const selectedConnectors = (state.selectedIds || [])
        .map((id) => this.docStore.getObject(id))
        .filter((obj) => obj && (obj.type === 'line' || obj.type === 'arrow'));
      const activeRouting =
        selectedConnectors.length === 1
          ? selectedConnectors[0].routing || 'straight'
          : state.connectorRouting || 'straight';
      for (const [id, btn] of this._routingButtons.entries()) {
        btn.setAttribute('aria-pressed', String(id === activeRouting));
        btn.disabled = isReadOnly;
      }
    }

    this.zoomReadout.textContent = `${Math.round(state.zoom * 100)}%`;
    this.coordReadout.textContent = `x: ${Math.round(state.pointerWorld.x)}  y: ${Math.round(state.pointerWorld.y)}`;

    const connMode = state.connectionMode || 'local-only';
    const transportType = state.iceTransportType || 'idle';
    const participantCount = state.participantCount || 1;
    const peerCapState = state.peerCapState || 'ok';
    const peerCapMax = state.peerCapMax || 15;
    this.roomBadge.dataset.state = connMode;
    this.roomBadge.dataset.transport = transportType;
    this.roomBadge.dataset.peerCap = peerCapState;

    let badgeLabel = state.connectionLabel || 'Local only';
    if (transportType === 'reconnecting') {
      badgeLabel = 'Reconnecting…';
    } else if (connMode === 'connected' && state.webrtcPeerCount > 0) {
      badgeLabel =
        transportType === 'relay'
          ? `TURN Relay (${participantCount})`
          : `P2P Direct (${participantCount})`;
    }
    if (peerCapState === 'capped') {
      badgeLabel = `${badgeLabel} · Cap ${peerCapMax}`;
    } else if (peerCapState === 'warning') {
      badgeLabel = `${badgeLabel} · Busy`;
    }
    this.roomBadgeLabel.textContent = badgeLabel;
    this.roomBadge.title =
      peerCapState === 'capped'
        ? `WebRTC full-mesh cap reached (${peerCapMax} active peers max per room)`
        : peerCapState === 'warning'
          ? `Large room active (${state.peerCapCount}/${peerCapMax} WebRTC peers) — full-mesh cap is ${peerCapMax}`
          : transportType === 'reconnecting'
            ? 'Reconnecting WebRTC peer path (ICE restart active)…'
            : connMode === 'connected' && state.webrtcPeerCount > 0
              ? transportType === 'relay'
                ? 'Connected via Ephemeral Cloudflare TURN Relay'
                : state.hasTurnServer
                  ? 'Connected via P2P Direct (Ephemeral TURN Relay ready)'
                  : 'Connected via P2P Direct (STUN)'
              : connMode === 'broadcast-only'
                ? 'Syncs tabs in this browser only (BroadcastChannel) — not across devices'
                : connMode === 'connected'
                  ? 'Connected to collaborative room'
                  : state.collabError || 'Room connection details';

    this.titleInput.readOnly = isReadOnly;
    if (document.activeElement !== this.titleInput) {
      this.titleInput.value = state.boardTitle;
    }

    const isDark = state.theme === 'dark';
    const targetThemeIcon = isDark ? 'sun' : 'moon';
    if (this.themeToggleBtn) {
      this.themeToggleBtn.setAttribute('aria-pressed', String(isDark));
      const label = isDark ? 'Switch to Light Mode (Alt+Shift+D)' : 'Switch to Dark Mode (Alt+Shift+D)';
      this.themeToggleBtn.title = label;
      this.themeToggleBtn.setAttribute('aria-label', isDark ? 'Switch to Light Mode' : 'Switch to Dark Mode');
      if (this._renderedThemeIcon !== targetThemeIcon) {
        clearChildren(this.themeToggleBtn);
        this.themeToggleBtn.append(createIcon(targetThemeIcon));
        this._renderedThemeIcon = targetThemeIcon;
      }
    }

    this.inspector.hidden = !state.inspectorOpen;
    this.inspectorToggleBtn.setAttribute('aria-pressed', String(state.inspectorOpen));
    this.inspectorToggleBtn.classList.toggle('btn--active', state.inspectorOpen);

    this.exportMenu.hidden = !state.exportMenuOpen;
    this.exportMenuBtn.setAttribute('aria-expanded', String(state.exportMenuOpen));
    this.importJsonMenuBtn.disabled = isReadOnly;
    this.importImageMenuBtn.disabled = isReadOnly;
    if (this.importMermaidMenuBtn) {
      this.importMermaidMenuBtn.disabled = isReadOnly;
    }
    const activeExportBg = state.exportBackground || 'solid';
    for (const [bgId, btn] of this._exportBgButtons.entries()) {
      btn.setAttribute('aria-pressed', String(bgId === activeExportBg));
    }
    const activeExportTheme = state.exportTheme || 'auto';
    for (const [themeId, btn] of this._exportThemeButtons.entries()) {
      btn.setAttribute('aria-pressed', String(themeId === activeExportTheme));
    }

    const selectedIds = state.selectedIds || [];
    const selectedCount = selectedIds.length;
    const hasSelection = selectedCount > 0;
    if (this.copyPngMeta) {
      this.copyPngMeta.textContent = hasSelection ? 'Selection (2×)' : '2× Hi-Res';
    }
    if (this.copySvgMeta) {
      this.copySvgMeta.textContent = hasSelection ? 'Selection' : 'Vector';
    }
    const onlyStickiesSelected =
      hasSelection &&
      selectedIds.every((id) => this.docStore.getObject(id)?.type === 'sticky');
    for (const swatch of this._selStrokeSwatches) {
      swatch.hidden = onlyStickiesSelected;
    }
    for (const swatch of this._selStickySwatches) {
      swatch.hidden = !onlyStickiesSelected;
    }
    this.selectionCountLabel.textContent =
      selectedCount === 0
        ? 'No selection'
        : selectedCount === 1
          ? '1 object'
          : `${selectedCount} objects`;
    this.selBarCount.textContent =
      selectedCount === 1 ? '1 selected' : `${selectedCount} selected`;

    const selectedObjects = selectedIds.map((id) => this.docStore.getObject(id)).filter(Boolean);
    const allLocked = selectedObjects.length > 0 && selectedObjects.every((obj) => Boolean(obj.locked));
    const uniqueGroupIds = new Set(selectedObjects.map((obj) => obj.groupId).filter(Boolean));
    const hasGroupedSelection = uniqueGroupIds.size > 0;
    const allShareSingleGroup =
      selectedObjects.length >= 2 &&
      uniqueGroupIds.size === 1 &&
      selectedObjects.every((obj) => Boolean(obj.groupId));
    const canGroup = !isReadOnly && !allLocked && selectedObjects.length >= 2 && !allShareSingleGroup;
    const canUngroup = !isReadOnly && !allLocked && hasGroupedSelection;

    this.selBarCount.textContent = allShareSingleGroup
      ? `${selectedCount} grouped`
      : selectedCount === 1
        ? '1 selected'
        : `${selectedCount} selected`;

    if (this.selGroupBtn) {
      this.selGroupBtn.disabled = !canGroup;
    }
    if (this.selUngroupBtn) {
      this.selUngroupBtn.disabled = !canUngroup;
    }
    if (this.selLockBtn) {
      this.selLockBtn.setAttribute('aria-pressed', String(allLocked));
      this.selLockBtn.title = allLocked ? 'Unlock selected object' : 'Lock selected object';
      clearChildren(this.selLockBtn);
      this.selLockBtn.append(createIcon(allLocked ? 'unlock' : 'lock'));
    }

    if (this.followBanner) {
      if (state.followingPeerId) {
        this.followBanner.hidden = false;
        this.followBannerLabel.textContent = `Following ${state.followingPeerName || 'collaborator'} — pan or zoom to stop`;
        this.followBannerStopBtn.textContent = 'Stop';
        this.followBannerStopBtn.setAttribute('aria-label', 'Stop following');
      } else if (state.isSpotlighting) {
        this.followBanner.hidden = false;
        this.followBannerLabel.textContent = 'Spotlight active — others follow your view';
        this.followBannerStopBtn.textContent = 'Stop';
        this.followBannerStopBtn.setAttribute('aria-label', 'Stop spotlight mode');
      } else {
        this.followBanner.hidden = true;
      }
    }

    this.deleteSelectedBtn.disabled = isReadOnly || !hasSelection || allLocked;
    this.duplicateBtn.disabled = isReadOnly || !hasSelection;
    this.bringFrontBtn.disabled = isReadOnly || !hasSelection;
    this.sendBackBtn.disabled = isReadOnly || !hasSelection;
    this.selectionBar.hidden = isReadOnly || !hasSelection || Boolean(state.editingObjectId);

    const hasObjects = (state.objectCount || 0) > 0;
    if (!hasObjects || isReadOnly) {
      this._confirmClearBoard = false;
    }
    this.clearBoardBtn.disabled = isReadOnly || !hasObjects;
    this.clearBoardBtn.textContent = this._confirmClearBoard ? 'Confirm Clear Board?' : 'Clear Board';
    this.clearBoardBtn.classList.toggle('btn--danger', this._confirmClearBoard);
    this.clearBoardBtn.classList.toggle('btn--ghost', !this._confirmClearBoard);

    if (this.templatesBtn) {
      this.templatesBtn.disabled = isReadOnly;
    }
    if (this.loadSampleBtn) {
      this.loadSampleBtn.disabled = isReadOnly;
    }
    for (const btn of this._emptyEditHints) {
      btn.disabled = isReadOnly;
    }
    this.canvasEmpty.hidden = hasObjects || Boolean(state.editingObjectId);

    const saveStatus = state.saveStatus || 'idle';
    this.saveStatusBtn.dataset.status = saveStatus;
    const statusMap = {
      idle: 'Local',
      unsaved: 'Unsaved',
      saving: 'Saving…',
      saved: state.temporaryMemory ? 'Temporary memory' : 'Saved locally',
      error: 'Save failed — retry',
      unavailable: state.temporaryMemory ? 'Temporary memory' : 'Storage unavailable',
    };
    this.saveStatusLabel.textContent = statusMap[saveStatus] || 'Local';
    const formattedError = state.saveError ? formatStorageErrorMessage(state.saveError) : '';
    this.saveStatusBtn.title = formattedError
      ? `${statusMap[saveStatus]}: ${formattedError}`
      : state.lastSavedAt
        ? `Last saved locally at ${this._formatTimestamp(state.lastSavedAt)}`
        : 'Saved locally in this browser (IndexedDB)';

    this.boardsErrorBanner.hidden = !(
      state.saveStatus === 'error' ||
      state.saveStatus === 'unavailable' ||
      state.temporaryMemory
    );
    this.boardsErrorText.textContent = formattedError || formatStorageErrorMessage(state.saveError);

    this.roomModalBackdrop.hidden = !state.roomModalOpen;
    this.roomIdInput.value = state.roomId;
    const keyHashSuffix = state.e2eeKeyFragment ? `&k=${encodeURIComponent(state.e2eeKeyFragment)}` : '';
    this.roomLinkInput.value = `${window.location.origin}${window.location.pathname}#room=${encodeURIComponent(state.roomId)}${keyHashSuffix}`;
    if (this.e2eeStatusLabel && this.toggleE2eeBtn) {
      this.e2eeStatusLabel.textContent = state.isEncrypted
        ? 'Zero-Knowledge E2EE: On (AES-256-GCM)'
        : 'Zero-Knowledge E2EE: Off';
      this.toggleE2eeBtn.textContent = state.isEncrypted ? 'Disable E2EE' : 'Enable E2EE';
      this.toggleE2eeBtn.disabled = isReadOnly;
    }
    this._syncRoomModalDetails(state);

    this.boardsModalBackdrop.hidden = !state.boardsModalOpen;
    if (this.templatesModalBackdrop) {
      this.templatesModalBackdrop.hidden = !state.templatesModalOpen;
      if (state.templatesModalOpen) {
        this._populateTemplatesGrid();
      }
    }
    if (this.mermaidModalBackdrop) {
      this.mermaidModalBackdrop.hidden = !state.mermaidModalOpen;
      const activeTab = state.mermaidModalTab === 'ai' ? 'ai' : 'import';
      this.mermaidTabImportBtn.setAttribute('aria-selected', String(activeTab === 'import'));
      this.mermaidTabAiBtn.setAttribute('aria-selected', String(activeTab === 'ai'));
      this.mermaidImportPanel.hidden = activeTab !== 'import';
      this.mermaidAiPanel.hidden = activeTab !== 'ai';
      this.aiGenerateBtn.disabled = Boolean(state.aiBusy);
      this.aiGenerateBtn.textContent = state.aiBusy ? 'Generating…' : 'Generate Diagram';
      this.mermaidInsertBtn.disabled = isReadOnly;
    }
    this.shortcutsModalBackdrop.hidden = !state.shortcutsModalOpen;

    if (state.boardsModalOpen) {
      const renderKey = `${state.roomId}|${state.boardsLoading}|${state.boardsSearch}|${this._confirmDeleteBoardId}|${this._renamingBoardId}|${(state.boards || []).map((b) => `${b.id}:${b.title}:${b.updatedAt}:${b.objectCount}`).join(',')}`;
      if (renderKey !== this._boardsRenderKey) {
        this._boardsRenderKey = renderKey;
        this._renderBoardsList(state);
      }
      if (document.activeElement !== this.boardsSearchInput) {
        this.boardsSearchInput.value = state.boardsSearch || '';
      }
    } else {
      this._boardsRenderKey = '';
    }

    const commandPaletteOpen = Boolean(state.commandPaletteOpen);
    const paletteJustClosed = !commandPaletteOpen && this._lastCommandPaletteOpen;
    if (commandPaletteOpen !== this._lastCommandPaletteOpen) {
      this._lastCommandPaletteOpen = commandPaletteOpen;
      if (commandPaletteOpen) {
        if (this.commandPalette) {
          this.commandPalette.setOpen(true);
        } else {
          this._ensureCommandPalette()
            .then((palette) => {
              if (!palette || this._destroyed || !this.appState.get('commandPaletteOpen')) {
                return;
              }
              palette.setOpen(true);
              this._focusController.activate(palette.backdrop);
            })
            .catch(() => {
              if (!this._destroyed && this.appState.get('commandPaletteOpen')) {
                this._lastCommandPaletteOpen = false;
                this.callbacks.onToggleCommandPalette?.(false);
                this.showToast('Unable to load Command Palette. Check your connection and try again.');
              }
            });
        }
      } else {
        this.commandPalette?.setOpen(false);
      }
    }

    if (
      commandPaletteOpen ||
      state.boardsModalOpen ||
      state.templatesModalOpen ||
      state.mermaidModalOpen ||
      state.roomModalOpen ||
      state.shortcutsModalOpen ||
      Boolean(state.editingObjectId)
    ) {
      this.closeContextMenu();
    }

    // Accessible focus trapping for the currently active modal
    const anyOtherModalOpen = Boolean(
      state.boardsModalOpen ||
        state.templatesModalOpen ||
        state.mermaidModalOpen ||
        state.roomModalOpen ||
        state.shortcutsModalOpen,
    );
    if (commandPaletteOpen && this.commandPalette?.backdrop) {
      this._focusController.activate(this.commandPalette.backdrop);
    } else if (state.boardsModalOpen) {
      this._focusController.activate(this.boardsModalBackdrop);
    } else if (state.templatesModalOpen) {
      this._focusController.activate(this.templatesModalBackdrop);
    } else if (state.mermaidModalOpen) {
      this._focusController.activate(this.mermaidModalBackdrop);
    } else if (state.roomModalOpen) {
      this._focusController.activate(this.roomModalBackdrop);
    } else if (state.shortcutsModalOpen) {
      this._focusController.activate(this.shortcutsModalBackdrop);
    } else {
      this._focusController.deactivate();
      if (paletteJustClosed && !anyOtherModalOpen && !state.editingObjectId) {
        this.canvas?.focus?.({ preventScroll: true });
      }
    }

    this.syncHistory();
  }

  _syncRoomModalDetails(state) {
    const mode = state.connectionMode || 'local-only';
    const transportType = state.iceTransportType || 'idle';
    const peerCapState = state.peerCapState || 'ok';
    const peerCapMax = state.peerCapMax || 15;
    this.roomStatusCard.dataset.mode = mode;
    this.roomStatusCard.dataset.transport = transportType;
    this.roomStatusCard.dataset.peerCap = peerCapState;
    this.roomStatusStateLabel.textContent =
      transportType === 'reconnecting'
        ? 'Reconnecting…'
        : mode === 'connected' && state.webrtcPeerCount > 0
          ? transportType === 'relay'
            ? `TURN Relay (${state.participantCount || 1})`
            : `P2P Direct (${state.participantCount || 1})`
          : state.connectionLabel || 'Local only';

    const count = state.participantCount || 1;
    this.roomStatusCount.textContent = `${count} participant${count === 1 ? '' : 's'}`;

    if (peerCapState === 'capped') {
      this.roomStatusDetail.textContent =
        `Full-mesh WebRTC peer cap reached (${peerCapMax} active peers max) so the browser stays responsive.`;
    } else if (peerCapState === 'warning') {
      this.roomStatusDetail.textContent =
        `Large room active (${state.peerCapCount}/${peerCapMax} WebRTC peers). Full-mesh P2P caps at ${peerCapMax} simultaneous peers.`;
    } else if (transportType === 'reconnecting') {
      this.roomStatusDetail.textContent =
        'Connection interrupted — attempting automatic WebRTC ICE restart over STUN/TURN.';
    } else if (mode === 'connected' && state.webrtcPeerCount > 0) {
      if (transportType === 'relay') {
        this.roomStatusDetail.textContent =
          'Live peer-to-peer WebRTC DataChannel active via Ephemeral TURN Relay.';
      } else if (state.hasTurnServer) {
        this.roomStatusDetail.textContent =
          'Live peer-to-peer WebRTC DataChannel active (P2P Direct; Ephemeral TURN Relay ready).';
      } else {
        this.roomStatusDetail.textContent =
          'Live peer-to-peer WebRTC DataChannel active (P2P Direct STUN — strict NATs may need TURN).';
      }
    } else if (mode === 'connected') {
      this.roomStatusDetail.textContent = state.hasTurnServer
        ? 'Signaling connected with Ephemeral TURN Relay ready. Share a room link to collaborate live.'
        : 'Signaling connected. Open a signed invite link on another device to establish a WebRTC DataChannel.';
    } else if (mode === 'connecting' || mode === 'reconnecting') {
      this.roomStatusDetail.textContent =
        'Attempting to connect to signaling server. Same-browser tabs still sync via BroadcastChannel.';
    } else if (state.authRequired) {
      this.roomStatusDetail.textContent =
        'Signaling server ready. Click "Register as Host" below to connect this room live, or paste a signed invite link above to join.';
    } else if (mode === 'fallback') {
      this.roomStatusDetail.textContent =
        'Signaling server unreachable. Falling back to local storage and same-browser BroadcastChannel only (not cross-device).';
    } else if (mode === 'broadcast-only') {
      this.roomStatusDetail.textContent =
        'Same-browser cross-tab sync active via BroadcastChannel. This does NOT sync across different devices or networks.';
    } else {
      this.roomStatusDetail.textContent =
        'Running offline in local-only mode. BroadcastChannel is unavailable in this environment.';
    }

    if (state.collabError) {
      this.roomStatusError.textContent = state.collabError;
      this.roomStatusError.hidden = false;
    } else {
      this.roomStatusError.hidden = true;
    }

    if (this.roomKeyMismatchBox) {
      const showTrustOverride = Boolean(
        state.serverKeyMismatch &&
        state.serverKeyMismatchCanOverride &&
        state.serverKeySource !== 'config' &&
        state.pendingServerPublicKey,
      );
      this.roomKeyMismatchBox.hidden = !showTrustOverride;
      this.trustServerKeyBtn.disabled = !showTrustOverride;
    }

    if (document.activeElement !== this.signalingUrlInput) {
      this.signalingUrlInput.value = state.signalingUrl || '';
    }

    // Sync Host Security Panel
    if (this.securityEpochValue) {
      this.securityEpochValue.textContent = String(state.epoch || 1);
      this.serverKeyFpValue.textContent = state.serverKeyFingerprint || 'None';
      this.hostKeyFpValue.textContent = state.hostKeyFingerprint || 'Not registered';

      if (state.isLockedDown) {
        this.serverKeyPinPill.textContent = 'Lockdown';
        this.serverKeyPinPill.dataset.state = 'lockdown';
      } else if (state.serverKeySource === 'config') {
        this.serverKeyPinPill.textContent = 'Pinned';
        this.serverKeyPinPill.dataset.state = 'pinned';
      } else if (state.serverKeySource === 'tofu' && state.serverKeyPinned) {
        this.serverKeyPinPill.textContent = 'TOFU Pinned';
        this.serverKeyPinPill.dataset.state = 'tofu';
      } else {
        this.serverKeyPinPill.textContent = 'Unverified';
        delete this.serverKeyPinPill.dataset.state;
      }

      const busy = Boolean(state.hostBusy);
      const hasWorker = Boolean(state.signalingConfigured);
      this.registerHostBtn.disabled = busy || !hasWorker;
      this.revokeEpochBtn.disabled = busy || !hasWorker || !state.hostKeyRegistered;
      this.toggleLockdownBtn.disabled = busy || !hasWorker || !state.hostKeyRegistered;
      this.toggleLockdownBtn.textContent = state.isLockedDown ? 'Unlock Room' : 'Lock Room';
      this.generateInviteBtn.disabled = busy || !hasWorker || !state.hostKeyRegistered;
      this.transferOwnershipBtn.disabled = busy || !hasWorker || !state.hostKeyRegistered;
      this.signedInviteOutput.value = state.generatedInviteLink || '';
      this.copySignedInviteBtn.disabled = !state.generatedInviteLink;

      if (state.hostFeedback) {
        this.hostFeedbackText.textContent = state.hostFeedback;
        this.hostFeedbackText.dataset.tone = state.hostFeedbackTone || 'info';
        this.hostFeedbackText.hidden = false;
      } else {
        this.hostFeedbackText.hidden = true;
      }
    }

    if (!state.roomModalOpen) {
      return;
    }

    if (this.spotlightToggleBtn) {
      const canSpotlight =
        state.role !== 'viewer' &&
        (state.hostKeyRegistered || !state.authRequired || Boolean(state.isSpotlighting));
      this.spotlightToggleBtn.hidden = !canSpotlight;
      this.spotlightToggleBtn.setAttribute('aria-pressed', String(Boolean(state.isSpotlighting)));
    }

    const participants = state.participants || [];
    const followingId = state.followingPeerId || '';
    const renderKey = [
      followingId,
      state.isSpotlighting ? '1' : '0',
      ...participants.map(
        (p) =>
          `${p.peerId}:${p.name}:${p.color}:${p.isLocal ? '1' : '0'}:${p.transport || ''}:${p.spotlight ? '1' : '0'}`,
      ),
    ].join('|');
    if (renderKey === this._participantsRenderKey) {
      return;
    }
    this._participantsRenderKey = renderKey;
    clearChildren(this.roomParticipantsList);

    for (const peer of participants) {
      const meta = peer.isLocal
        ? 'You'
        : peer.transport === 'webrtc'
          ? 'WebRTC'
          : 'Tab';
      const candidateColor =
        isValidColor(peer.color) && peer.color !== 'transparent' ? peer.color.toLowerCase() : '#2563eb';
      const safeColor = ALLOWLISTED_PEER_COLORS.has(candidateColor) ? candidateColor : '#2563eb';
      const children = [
        el('span', {
          className: 'participant-chip__dot',
          attrs: { 'aria-hidden': 'true' },
          dataset: { peerColor: safeColor },
        }),
        el('span', { text: peer.name }),
        el('span', { className: 'participant-chip__meta', text: meta }),
      ];

      if (peer.spotlight && !peer.isLocal) {
        children.push(el('span', { className: 'participant-chip__spotlight', text: 'Live' }));
      }

      if (!peer.isLocal) {
        const isFollowingThisPeer = followingId === peer.peerId;
        children.push(
          el('button', {
            className: 'participant-chip__follow',
            attrs: {
              type: 'button',
              'aria-pressed': String(isFollowingThisPeer),
              'aria-label': isFollowingThisPeer
                ? `Stop following ${peer.name}`
                : `Follow ${peer.name}`,
            },
            text: isFollowingThisPeer ? 'Following' : 'Follow',
            events: {
              click: () => {
                if (isFollowingThisPeer) {
                  this.callbacks.onStopFollowing?.();
                } else {
                  this.callbacks.onFollowPeer?.(peer.peerId);
                }
              },
            },
          }),
        );
      }

      this.roomParticipantsList.append(
        el('span', { className: 'participant-chip', attrs: { role: 'listitem' } }, children),
      );
    }
  }

  syncHistory() {
    this.undoBtn.disabled = !this.docStore.canUndo();
    this.redoBtn.disabled = !this.docStore.canRedo();
  }

  setPanning(active) {
    this.canvasStage.dataset.panning = active ? 'true' : 'false';
  }

  showToast(message) {
    clearChildren(this.toastRegion);
    const toast = el('div', { className: 'toast', text: message });
    this.toastRegion.append(toast);

    window.clearTimeout(this._toastTimer);
    this._toastTimer = window.setTimeout(() => {
      clearChildren(this.toastRegion);
    }, 2400);
  }

  destroy() {
    this._destroyed = true;
    this._focusController.deactivate();
    this.appState.removeEventListener('change', this._onStateChange);
    this._unsubDoc();
    window.clearTimeout(this._toastTimer);
  }
}
