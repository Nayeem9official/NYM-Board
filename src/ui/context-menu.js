import { el, clearChildren } from '../utils/dom.js';
import { createIcon } from './icons.js';

const STEPS_COUNT = 25; // 4% quantization steps across container dimensions
const DEFAULT_MENU_WIDTH = 236;
const DEFAULT_SUBMENU_WIDTH = 212;

/**
 * Computes CSP-safe quantized CSS positioning attributes for a context menu inside stageRect
 * so it opens near the pointer without overflowing viewport boundaries.
 */
export function computeContextMenuPosition(
  clientX,
  clientY,
  stageRect,
  { menuWidth = DEFAULT_MENU_WIDTH, menuHeight = 320, mobileBreakpointPx = 640 } = {},
) {
  const width = Math.max(1, Number(stageRect?.width) || 1024);
  const height = Math.max(1, Number(stageRect?.height) || 768);
  const left = Number(stageRect?.left) || 0;
  const top = Number(stageRect?.top) || 0;

  const relX = Math.max(0, Math.min(width, (Number(clientX) || 0) - left));
  const relY = Math.max(0, Math.min(height, (Number(clientY) || 0) - top));

  const qx = Math.max(0, Math.min(STEPS_COUNT, Math.round((relX / width) * STEPS_COUNT)));
  const qy = Math.max(0, Math.min(STEPS_COUNT, Math.round((relY / height) * STEPS_COUNT)));

  const spaceRight = width - relX;
  const spaceBottom = height - relY;

  const flipX = spaceRight < menuWidth + 8 && relX > spaceRight;
  const flipY = spaceBottom < menuHeight + 8 && relY > spaceBottom;
  const subFlipX =
    flipX ||
    (relX + menuWidth + DEFAULT_SUBMENU_WIDTH > width - 8 &&
      (relX >= DEFAULT_SUBMENU_WIDTH + 12 || relX > spaceRight - menuWidth));
  const mobile = width <= mobileBreakpointPx;

  let clampedRelX = relX;
  let clampedRelY = relY;
  if (!mobile) {
    if (!flipX && spaceRight < menuWidth + 8) {
      clampedRelX = Math.max(8, width - menuWidth - 8);
    } else if (flipX && relX < menuWidth + 8) {
      clampedRelX = Math.min(width - 8, menuWidth + 8);
    }
    if (!flipY && spaceBottom < menuHeight + 8) {
      clampedRelY = Math.max(8, height - menuHeight - 8);
    } else if (flipY && relY < menuHeight + 8) {
      clampedRelY = Math.min(height - 8, menuHeight + 8);
    }
  }

  const finalQx = Math.max(0, Math.min(STEPS_COUNT, Math.round((clampedRelX / width) * STEPS_COUNT)));
  const finalQy = Math.max(0, Math.min(STEPS_COUNT, Math.round((clampedRelY / height) * STEPS_COUNT)));

  return {
    qx: String(finalQx),
    qy: String(finalQy),
    flipX: String(flipX),
    flipY: String(flipY),
    subFlipX: String(subFlipX),
    mobile: String(mobile),
  };
}

/**
 * Pure menu-schema builder for canvas right-click / long-press context menus.
 */
export function buildContextMenuItems(context = {}, { isMac = false } = {}) {
  const mod = isMac ? 'Cmd' : 'Ctrl';
  const selectedCount = Number(context.selectedCount) || 0;
  const unlockedCount = Number(context.unlockedCount) || 0;
  const arrangementCount =
    context.arrangementCount !== undefined ? Number(context.arrangementCount) || 0 : unlockedCount;
  const isReadOnly = Boolean(context.isReadOnly);
  const allLocked = Boolean(context.allLocked);
  const canGroup = Boolean(context.canGroup);
  const canUngroup = Boolean(context.canUngroup);
  const objectCount = Number(context.objectCount) || 0;
  const isDark = context.theme === 'dark';

  if (selectedCount > 0) {
    const canReorder = !isReadOnly && unlockedCount >= 1;
    const items = [
      {
        id: 'ctx:duplicate',
        type: 'item',
        label: 'Duplicate',
        icon: 'copy',
        shortcut: `${mod}+D`,
        disabled: isReadOnly,
        action: { type: 'duplicate' },
      },
      {
        id: 'ctx:copy-png',
        type: 'item',
        label: 'Copy as PNG',
        icon: 'image',
        disabled: false,
        action: { type: 'copy-png' },
      },
      {
        id: 'ctx:copy-svg',
        type: 'item',
        label: 'Copy as SVG',
        icon: 'download',
        disabled: false,
        action: { type: 'copy-svg' },
      },
      { type: 'separator', id: 'sep-layer' },
      {
        id: 'ctx:bring-front',
        type: 'item',
        label: 'Bring to Front',
        icon: 'layersUp',
        disabled: !canReorder,
        action: { type: 'layer', direction: 'front' },
      },
      {
        id: 'ctx:bring-forward',
        type: 'item',
        label: 'Bring Forward',
        icon: 'layerStepUp',
        disabled: !canReorder,
        action: { type: 'layer', direction: 'forward' },
      },
      {
        id: 'ctx:send-backward',
        type: 'item',
        label: 'Send Backward',
        icon: 'layerStepDown',
        disabled: !canReorder,
        action: { type: 'layer', direction: 'backward' },
      },
      {
        id: 'ctx:send-back',
        type: 'item',
        label: 'Send to Back',
        icon: 'layersDown',
        disabled: !canReorder,
        action: { type: 'layer', direction: 'back' },
      },
    ];

    if (selectedCount >= 2) {
      const canAlign = !isReadOnly && arrangementCount >= 2;
      const canDistribute = !isReadOnly && arrangementCount >= 3;
      const subItems = [
        {
          id: 'ctx:align-left',
          type: 'item',
          label: 'Align Left',
          icon: 'alignLeft',
          disabled: !canAlign,
          action: { type: 'align', alignment: 'left' },
        },
        {
          id: 'ctx:align-center',
          type: 'item',
          label: 'Align Center',
          icon: 'alignCenter',
          disabled: !canAlign,
          action: { type: 'align', alignment: 'center' },
        },
        {
          id: 'ctx:align-right',
          type: 'item',
          label: 'Align Right',
          icon: 'alignRight',
          disabled: !canAlign,
          action: { type: 'align', alignment: 'right' },
        },
        { type: 'separator', id: 'sep-align-v' },
        {
          id: 'ctx:align-top',
          type: 'item',
          label: 'Align Top',
          icon: 'alignTop',
          disabled: !canAlign,
          action: { type: 'align', alignment: 'top' },
        },
        {
          id: 'ctx:align-middle',
          type: 'item',
          label: 'Align Middle',
          icon: 'alignMiddle',
          disabled: !canAlign,
          action: { type: 'align', alignment: 'middle' },
        },
        {
          id: 'ctx:align-bottom',
          type: 'item',
          label: 'Align Bottom',
          icon: 'alignBottom',
          disabled: !canAlign,
          action: { type: 'align', alignment: 'bottom' },
        },
      ];

      if (selectedCount >= 3) {
        subItems.push(
          { type: 'separator', id: 'sep-dist' },
          {
            id: 'ctx:distribute-horizontal',
            type: 'item',
            label: 'Distribute Horizontally',
            icon: 'distributeHoriz',
            disabled: !canDistribute,
            action: { type: 'distribute', axis: 'horizontal' },
          },
          {
            id: 'ctx:distribute-vertical',
            type: 'item',
            label: 'Distribute Vertically',
            icon: 'distributeVert',
            disabled: !canDistribute,
            action: { type: 'distribute', axis: 'vertical' },
          },
        );
      }

      items.push(
        { type: 'separator', id: 'sep-align' },
        {
          id: 'ctx:align-distribute',
          type: 'submenu',
          label: 'Align & Distribute',
          icon: 'alignCenter',
          disabled: !canAlign,
          items: subItems,
        },
      );
    }

    items.push({ type: 'separator', id: 'sep-group' });
    if (canGroup) {
      items.push({
        id: 'ctx:group',
        type: 'item',
        label: 'Group',
        icon: 'group',
        shortcut: `${mod}+G`,
        disabled: isReadOnly,
        action: { type: 'group' },
      });
    }
    if (canUngroup) {
      items.push({
        id: 'ctx:ungroup',
        type: 'item',
        label: 'Ungroup',
        icon: 'ungroup',
        shortcut: `${mod}+Shift+G`,
        disabled: isReadOnly,
        action: { type: 'ungroup' },
      });
    }
    items.push({
      id: 'ctx:toggle-lock',
      type: 'item',
      label: allLocked ? 'Unlock' : 'Lock',
      icon: allLocked ? 'unlock' : 'lock',
      disabled: isReadOnly,
      action: { type: 'toggle-lock' },
    });
    items.push({ type: 'separator', id: 'sep-delete' });
    items.push({
      id: 'ctx:delete',
      type: 'item',
      label: 'Delete',
      icon: 'trash',
      shortcut: 'Del',
      tone: 'danger',
      disabled: isReadOnly || allLocked,
      action: { type: 'delete' },
    });

    return items;
  }

  // Empty canvas context menu
  return [
    {
      id: 'ctx:paste',
      type: 'item',
      label: 'Paste',
      icon: 'copy',
      shortcut: `${mod}+V`,
      disabled: isReadOnly,
      action: { type: 'paste' },
    },
    {
      id: 'ctx:select-all',
      type: 'item',
      label: 'Select All',
      icon: 'selectAll',
      shortcut: `${mod}+A`,
      disabled: objectCount === 0,
      action: { type: 'select-all' },
    },
    {
      id: 'ctx:zoom-fit',
      type: 'item',
      label: 'Zoom to Fit',
      icon: 'maximize',
      disabled: objectCount === 0,
      action: { type: 'zoom-fit' },
    },
    {
      id: 'ctx:reset-zoom',
      type: 'item',
      label: 'Reset Zoom (100%)',
      icon: 'search',
      shortcut: '0',
      disabled: false,
      action: { type: 'reset-zoom' },
    },
    { type: 'separator', id: 'sep-empty-view' },
    {
      id: 'ctx:toggle-theme',
      type: 'item',
      label: isDark ? 'Switch to Light Mode' : 'Switch to Dark Mode',
      icon: isDark ? 'sun' : 'moon',
      shortcut: 'Alt+Shift+D',
      disabled: false,
      action: { type: 'toggle-theme' },
    },
    {
      id: 'ctx:command-palette',
      type: 'item',
      label: 'Open Command Palette',
      icon: 'command',
      shortcut: `${mod}+K`,
      disabled: false,
      action: { type: 'open-command-palette' },
    },
  ];
}

/**
 * CSP-strict floating Context Menu mounted inside `.canvas-stage`.
 */
export class ContextMenu {
  constructor({ onExecute, onClose, isMac = false }) {
    this.onExecute = onExecute;
    this.onClose = onClose;
    this.isMac = isMac;

    this._open = false;
    this._submenuOpenId = null;
    this._menuButtons = [];
    this._submenuElement = null;
    this._submenuTrigger = null;

    this.root = el('div', {
      className: 'context-menu',
      attrs: {
        role: 'menu',
        'aria-label': 'Canvas context menu',
        hidden: true,
        tabindex: '-1',
      },
      events: {
        pointerdown: (event) => event.stopPropagation(),
        click: (event) => event.stopPropagation(),
        contextmenu: (event) => event.preventDefault(),
        keydown: (event) => this._handleKeyDown(event),
      },
    });
  }

  isOpen() {
    return this._open;
  }

  openAt({ clientX, clientY, stageRect, context }) {
    const items = buildContextMenuItems(context, { isMac: this.isMac });
    this._submenuOpenId = null;
    this._renderItems(items);

    const estimatedHeight = Math.min(440, items.length * 32 + 24);
    const pos = computeContextMenuPosition(clientX, clientY, stageRect, {
      menuHeight: estimatedHeight,
    });
    this.root.dataset.qx = pos.qx;
    this.root.dataset.qy = pos.qy;
    this.root.dataset.flipX = pos.flipX;
    this.root.dataset.flipY = pos.flipY;
    this.root.dataset.subFlipX = pos.subFlipX;
    this.root.dataset.mobile = pos.mobile;

    this._open = true;
    this.root.hidden = false;

    const scheduleFrame =
      typeof globalThis.requestAnimationFrame === 'function'
        ? globalThis.requestAnimationFrame.bind(globalThis)
        : (fn) => globalThis.setTimeout(fn, 0);
    scheduleFrame(() => {
      if (!this._open) return;
      const firstEnabled = this._menuButtons.find((b) => !b.disabled);
      (firstEnabled || this.root).focus?.();
    });
  }

  close() {
    if (!this._open) {
      return;
    }
    this._open = false;
    this._submenuOpenId = null;
    this.root.hidden = true;
    clearChildren(this.root);
    this._menuButtons = [];
    this._submenuElement = null;
    this._submenuTrigger = null;
  }

  _renderItems(items) {
    clearChildren(this.root);
    this._menuButtons = [];
    this._submenuElement = null;
    this._submenuTrigger = null;

    for (const entry of items) {
      if (entry.type === 'separator') {
        this.root.append(el('div', { className: 'context-menu__sep', attrs: { role: 'separator' } }));
        continue;
      }

      if (entry.type === 'submenu') {
        const trigger = el(
          'button',
          {
            className: 'context-menu__item context-menu__item--submenu',
            attrs: {
              type: 'button',
              role: 'menuitem',
              'aria-haspopup': 'menu',
              'aria-expanded': 'false',
              disabled: Boolean(entry.disabled),
            },
            events: {
              pointerenter: () => {
                if (!entry.disabled && this.root.dataset.mobile !== 'true') {
                  this._setSubmenuOpen(entry.id, true);
                }
              },
              click: () => {
                if (entry.disabled) return;
                const next = this._submenuOpenId !== entry.id;
                this._setSubmenuOpen(entry.id, next);
              },
            },
          },
          [
            createIcon(entry.icon),
            el('span', { className: 'context-menu__label', text: entry.label }),
            createIcon('chevronRight'),
          ],
        );

        const submenu = el(
          'div',
          {
            className: 'context-menu__submenu',
            attrs: { role: 'menu', hidden: true, 'aria-label': entry.label },
          },
          entry.items.map((sub) => {
            if (sub.type === 'separator') {
              return el('div', { className: 'context-menu__sep', attrs: { role: 'separator' } });
            }
            return this._createActionButton(sub);
          }),
        );

        const wrapper = el(
          'div',
          {
            className: 'context-menu__submenu-wrap',
            events: {
              pointerleave: () => {
                if (this.root.dataset.mobile !== 'true') {
                  this._setSubmenuOpen(entry.id, false);
                }
              },
            },
          },
          [trigger, submenu],
        );

        this._submenuElement = submenu;
        this._submenuTrigger = trigger;
        this._menuButtons.push(trigger);
        this.root.append(wrapper);
        continue;
      }

      const btn = this._createActionButton(entry);
      this._menuButtons.push(btn);
      this.root.append(btn);
    }
  }

  _createActionButton(entry) {
    const children = [
      createIcon(entry.icon),
      el('span', { className: 'context-menu__label', text: entry.label }),
    ];
    if (entry.shortcut) {
      children.push(el('span', { className: 'context-menu__shortcut', text: entry.shortcut }));
    }

    return el(
      'button',
      {
        className:
          entry.tone === 'danger'
            ? 'context-menu__item context-menu__item--danger'
            : 'context-menu__item',
        attrs: {
          type: 'button',
          role: 'menuitem',
          disabled: Boolean(entry.disabled),
        },
        events: {
          click: () => {
            if (entry.disabled) return;
            this.close();
            this.onExecute?.(entry.action);
          },
        },
      },
      children,
    );
  }

  _setSubmenuOpen(id, open) {
    if (!this._submenuElement || !this._submenuTrigger) {
      return;
    }
    this._submenuOpenId = open ? id : null;
    this._submenuElement.hidden = !open;
    this._submenuTrigger.setAttribute('aria-expanded', String(Boolean(open)));
    this._submenuTrigger.dataset.submenuOpen = String(Boolean(open));
    if (open && this.root.dataset.mobile === 'true' && typeof this._submenuElement.scrollIntoView === 'function') {
      this._submenuElement.scrollIntoView({ block: 'nearest' });
    }
  }

  _handleKeyDown(event) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.close();
      this.onClose?.();
      return;
    }

    const inOpenSubmenu = Boolean(
      this._submenuOpenId && this._submenuElement?.contains(document.activeElement),
    );
    const activePool = inOpenSubmenu
      ? Array.from(this._submenuElement.querySelectorAll('button:not(:disabled)'))
      : this._menuButtons.filter((b) => !b.disabled);
    if (activePool.length === 0) {
      return;
    }
    const activeIdx = activePool.indexOf(document.activeElement);

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      const next = activeIdx < 0 ? 0 : (activeIdx + 1) % activePool.length;
      activePool[next].focus();
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      const prev =
        activeIdx < 0
          ? activePool.length - 1
          : (activeIdx - 1 + activePool.length) % activePool.length;
      activePool[prev].focus();
      return;
    }
    if (event.key === 'ArrowRight' && document.activeElement === this._submenuTrigger && !this._submenuTrigger.disabled) {
      event.preventDefault();
      this._setSubmenuOpen('ctx:align-distribute', true);
      const firstSub = this._submenuElement?.querySelector('button:not(:disabled)');
      firstSub?.focus();
      return;
    }
    if (event.key === 'ArrowLeft' && this._submenuOpenId && this._submenuElement?.contains(document.activeElement)) {
      event.preventDefault();
      this._setSubmenuOpen('ctx:align-distribute', false);
      this._submenuTrigger?.focus();
    }
  }
}
