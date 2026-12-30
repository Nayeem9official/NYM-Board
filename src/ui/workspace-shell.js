import {
  APP_NAME,
  BRAND_NAME,
  TAGLINE,
  STROKE_PALETTE,
  FILL_PALETTE,
} from '../app/config.js';
import { TOOL_DEFINITIONS } from '../tools/tool-constants.js';
import { sanitizeBoardTitle } from '../utils/validation.js';
import { el, clearChildren } from '../utils/dom.js';
import { createIcon } from './icons.js';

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

    this.exportMenu = el(
      'div',
      {
        className: 'dropdown-menu',
        attrs: { role: 'menu', hidden: true },
        events: { click: (event) => event.stopPropagation() },
      },
      [
        el(
          'button',
          {
            className: 'dropdown-item',
            attrs: { type: 'button', role: 'menuitem' },
            events: { click: () => this.callbacks.onExportPng() },
          },
          [createIcon('image'), el('span', { text: 'Export as PNG' })],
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
        el('div', { className: 'dropdown-sep', attrs: { role: 'separator' } }),
        el(
          'button',
          {
            className: 'dropdown-item',
            attrs: { type: 'button', role: 'menuitem' },
            events: { click: () => this.fileImportInput.click() },
          },
          [createIcon('upload'), el('span', { text: 'Import JSON…' })],
        ),
      ],
    );

    this.fileImportInput = el('input', {
      className: 'sr-only',
      attrs: {
        type: 'file',
        accept: '.json,application/json',
        'aria-label': 'Import board JSON file',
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

    const topbar = el('header', { className: 'topbar', attrs: { role: 'banner' } }, [
      el('div', { className: 'topbar__left' }, [
        el('div', { className: 'brand' }, [
          el('img', {
            className: 'brand__mark',
            attrs: { src: './assets/icons/nym-board-mark.svg', alt: `${APP_NAME} logo` },
          }),
          el('div', { className: 'brand__text' }, [
            el('span', { className: 'brand__name', text: APP_NAME }),
            el('span', { className: 'brand__sub', text: BRAND_NAME }),
          ]),
        ]),
        el('div', { className: 'topbar-divider', attrs: { 'aria-hidden': 'true' } }),
        this.titleInput,
      ]),
      el('div', { className: 'topbar__center' }, [
        el('span', { className: 'tagline-caption', text: TAGLINE }),
      ]),
      el('div', { className: 'topbar__right' }, [
        this.roomBadge,
        this.inspectorToggleBtn,
        el('div', { className: 'menu-anchor' }, [this.exportMenuBtn, this.exportMenu, this.fileImportInput]),
        shareBtn,
      ]),
    ]);

    // Canvas Stage + Inline Text Editor Overlay
    this.canvas = el('canvas', {
      className: 'canvas-stage__surface',
      attrs: {
        id: 'board-canvas',
        'aria-label': 'Interactive whiteboard canvas',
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

    this.canvasStage = el('main', { className: 'canvas-stage' }, [this.canvas, this.inlineEditor]);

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
            title: `${tool.label} (${tool.shortcut})`,
            'aria-label': `${tool.label} tool`,
            'aria-keyshortcuts': tool.shortcut,
            'aria-pressed': 'false',
          },
          dataset: { tool: tool.id },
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
    ]);

    // Right Collapsible Inspector
    this.inspector = this._buildInspector();

    // Room Modal
    this.roomModalBackdrop = this._buildRoomModal();

    // Toast Region
    this.toastRegion = el('div', {
      className: 'toast-region',
      attrs: { role: 'status', 'aria-live': 'polite' },
    });

    this.root.append(
      topbar,
      this.canvasStage,
      toolDock,
      this.inspector,
      bottomLeft,
      bottomRight,
      this.roomModalBackdrop,
      this.toastRegion,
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
          style: `background-color: ${color};`,
        },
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
          style: isTransparent ? undefined : `background-color: ${color};`,
        },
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
        this._buildSelectionSection(),
      ],
    );
  }

  _buildSelectionSection() {
    this.selectionCountLabel = el('span', { text: 'No selection' });
    this.deleteSelectedBtn = el(
      'button',
      {
        className: 'btn btn--danger btn--full',
        attrs: { type: 'button', disabled: true, 'aria-label': 'Delete selected objects' },
        events: { click: () => this.callbacks.onDeleteSelected() },
      },
      [createIcon('trash'), el('span', { text: 'Delete Selected' })],
    );

    this.selectionSection = el('div', { className: 'inspector__section' }, [
      el('div', { className: 'selection-meta' }, [
        el('span', { className: 'inspector__label', text: 'Selection' }),
        this.selectionCountLabel,
      ]),
      this.deleteSelectedBtn,
    ]);
    return this.selectionSection;
  }

  _buildRoomModal() {
    this.roomIdInput = el('input', {
      className: 'text-input',
      attrs: {
        type: 'text',
        readonly: true,
        'aria-label': 'Room identifier',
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
        el('div', { className: 'modal' }, [
          el('div', { className: 'modal__header' }, [
            el('h2', { className: 'modal__title', id: 'room-modal-title', text: 'Board Room' }),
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
            el('div', { className: 'modal__field' }, [
              el('label', { className: 'modal__label', text: 'Room ID' }),
              this.roomIdInput,
            ]),
            el('div', { className: 'modal__field' }, [
              el('label', { className: 'modal__label', text: 'Room Link' }),
              el('div', { className: 'modal__input-row' }, [
                this.roomLinkInput,
                el(
                  'button',
                  {
                    className: 'btn btn--secondary',
                    attrs: { type: 'button', 'aria-label': 'Copy room link' },
                    events: { click: () => this.callbacks.onCopyRoomLink() },
                  },
                  [createIcon('copy'), el('span', { text: 'Copy' })],
                ),
              ]),
            ]),
            el('p', {
              className: 'modal__note',
              text: 'Multi-device WebRTC DataChannel sync and Cloudflare Worker (Durable Objects) signaling are scheduled for Phase 5. IndexedDB persistence is scheduled for Phase 3.',
            }),
          ]),
          el('div', { className: 'modal__footer' }, [
            el('button', {
              className: 'btn btn--secondary',
              attrs: { type: 'button' },
              text: 'New Room',
              events: { click: () => this.callbacks.onCreateNewRoom() },
            }),
            el('button', {
              className: 'btn btn--primary',
              attrs: { type: 'button' },
              text: 'Done',
              events: { click: () => this.callbacks.onToggleRoomModal(false) },
            }),
          ]),
        ]),
      ],
    );

    return backdrop;
  }

  _bindState() {
    this._onStateChange = () => this.sync();
    this.appState.addEventListener('change', this._onStateChange);
    this._unsubDoc = this.docStore.subscribe(() => this.syncHistory());
  }

  sync() {
    const state = this.appState.getSnapshot();

    this.canvasStage.dataset.tool = state.activeTool;

    for (const [toolId, button] of this._toolButtons.entries()) {
      button.setAttribute('aria-pressed', String(toolId === state.activeTool));
    }

    for (const [color, swatch] of this._strokeSwatches.entries()) {
      swatch.setAttribute('aria-pressed', String(color === state.strokeColor));
    }

    for (const [color, swatch] of this._fillSwatches.entries()) {
      swatch.setAttribute('aria-pressed', String(color === state.fillColor));
    }

    this.strokeWidthInput.value = String(state.strokeWidth);
    this.strokeWidthValue.textContent = `${state.strokeWidth}px`;

    this.zoomReadout.textContent = `${Math.round(state.zoom * 100)}%`;
    this.coordReadout.textContent = `x: ${Math.round(state.pointerWorld.x)}  y: ${Math.round(state.pointerWorld.y)}`;

    const isLocalOnly = state.connectionMode !== 'connected';
    this.roomBadge.dataset.state = isLocalOnly ? 'local' : 'connected';
    this.roomBadgeLabel.textContent = isLocalOnly ? 'Local workspace' : 'Connected';

    if (document.activeElement !== this.titleInput) {
      this.titleInput.value = state.boardTitle;
    }

    this.inspector.hidden = !state.inspectorOpen;
    this.inspectorToggleBtn.setAttribute('aria-pressed', String(state.inspectorOpen));
    this.inspectorToggleBtn.classList.toggle('btn--active', state.inspectorOpen);

    this.exportMenu.hidden = !state.exportMenuOpen;
    this.exportMenuBtn.setAttribute('aria-expanded', String(state.exportMenuOpen));

    const selectedCount = (state.selectedIds || []).length;
    this.selectionCountLabel.textContent =
      selectedCount === 0
        ? 'No selection'
        : selectedCount === 1
          ? '1 object'
          : `${selectedCount} objects`;
    this.deleteSelectedBtn.disabled = selectedCount === 0;

    this.roomModalBackdrop.hidden = !state.roomModalOpen;
    this.roomIdInput.value = state.roomId;
    this.roomLinkInput.value = `${window.location.origin}${window.location.pathname}#room=${state.roomId}`;

    this.syncHistory();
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
    this.appState.removeEventListener('change', this._onStateChange);
    this._unsubDoc();
    window.clearTimeout(this._toastTimer);
  }
}
