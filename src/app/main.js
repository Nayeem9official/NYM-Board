import {
  DEFAULT_BOARD_TITLE,
  LOCAL_ROOM_STORAGE_KEY,
} from './config.js';
import { AppState } from './app-state.js';
import { Viewport, ZOOM_STEP } from '../canvas/viewport.js';
import { CanvasRenderer } from '../canvas/canvas-renderer.js';
import {
  downloadDocumentJson,
  downloadDocumentPng,
  importJsonIntoDocStore,
} from '../canvas/exporter.js';
import { DocStore } from '../collaboration/doc-store.js';
import { getSignalingConfig } from '../networking/signaling-config.js';
import { InteractionController } from '../tools/interaction-controller.js';
import { SHORTCUT_TO_TOOL, TOOLS } from '../tools/tool-constants.js';
import { WorkspaceShell } from '../ui/workspace-shell.js';
import { createRoomId } from '../utils/ids.js';
import { normalizeRoomId, sanitizeBoardTitle } from '../utils/validation.js';

function resolveRoomId() {
  const hashMatch = window.location.hash.match(/room=([^&]+)/i);
  const fromHash = hashMatch ? normalizeRoomId(decodeURIComponent(hashMatch[1])) : null;
  if (fromHash) {
    return fromHash;
  }

  try {
    const stored = normalizeRoomId(window.localStorage.getItem(LOCAL_ROOM_STORAGE_KEY));
    if (stored) {
      return stored;
    }
  } catch {
    // Ignore storage access errors in restricted browser contexts.
  }

  return createRoomId();
}

function persistRoomId(roomId) {
  window.history.replaceState(null, '', `#room=${roomId}`);
  try {
    window.localStorage.setItem(LOCAL_ROOM_STORAGE_KEY, roomId);
  } catch {
    // Ignore storage access errors.
  }
}

function bootstrap() {
  const root = document.getElementById('app');
  if (!root) {
    throw new Error('NYM Board root element (#app) was not found.');
  }

  const roomId = resolveRoomId();
  persistRoomId(roomId);

  const signalingConfig = getSignalingConfig();
  const appState = new AppState({
    roomId,
    signalingConfigured: signalingConfig.isWorkerConfigured,
  });
  const docStore = new DocStore(roomId);
  docStore.setTitle(DEFAULT_BOARD_TITLE, 'init');

  const viewport = new Viewport();

  let renderer;
  let interactions;
  let editingIsNew = false;
  let editingInitialText = '';

  function positionInlineEditor() {
    const editingId = appState.get('editingObjectId');
    if (!editingId) {
      shell.inlineEditor.hidden = true;
      return;
    }

    const obj = docStore.getObject(editingId);
    if (!obj || (obj.type !== 'text' && obj.type !== 'sticky')) {
      shell.inlineEditor.hidden = true;
      appState.update({ editingObjectId: null });
      renderer.setOverlay({ hiddenObjectId: null });
      return;
    }

    const pos = viewport.worldToScreen(obj.x, obj.y);
    const zoom = viewport.zoom;
    const isSticky = obj.type === 'sticky';
    const editor = shell.inlineEditor;

    editor.classList.toggle('inline-editor--sticky', isSticky);
    editor.style.left = `${pos.x}px`;
    editor.style.top = `${pos.y}px`;
    editor.style.transform = `scale(${zoom}) rotate(${obj.rotation || 0}rad)`;

    if (isSticky) {
      editor.style.width = `${Math.max(120, Math.abs(obj.width))}px`;
      editor.style.height = `${Math.max(96, Math.abs(obj.height))}px`;
      editor.style.backgroundColor = obj.fillColor && obj.fillColor !== 'transparent' ? obj.fillColor : '#fef3c7';
      editor.style.color = '#1f2937';
      editor.style.fontSize = `${obj.fontSize || 15}px`;
      editor.style.fontWeight = '500';
      editor.style.padding = '14px';
    } else {
      editor.style.width = '240px';
      editor.style.height = `${Math.max(40, (obj.fontSize || 18) * 2.2)}px`;
      editor.style.backgroundColor = 'rgba(255, 255, 255, 0.94)';
      editor.style.color = obj.strokeColor || '#111827';
      editor.style.fontSize = `${obj.fontSize || 18}px`;
      editor.style.fontWeight = '500';
      editor.style.padding = '2px 4px';
    }
  }

  function beginTextEdit(objectId, isNew) {
    const obj = docStore.getObject(objectId);
    if (!obj || (obj.type !== 'text' && obj.type !== 'sticky')) {
      return;
    }

    editingIsNew = Boolean(isNew);
    editingInitialText = obj.text || '';
    appState.update({ editingObjectId: objectId, exportMenuOpen: false });
    renderer.setOverlay({ hiddenObjectId: objectId, selectedIds: [objectId] });

    shell.inlineEditor.value = editingInitialText;
    shell.inlineEditor.hidden = false;
    positionInlineEditor();
    window.requestAnimationFrame(() => {
      shell.inlineEditor.focus();
      shell.inlineEditor.select();
    });
  }

  function commitTextEdit() {
    const editingId = appState.get('editingObjectId');
    if (!editingId) {
      return;
    }

    const obj = docStore.getObject(editingId);
    const nextText = shell.inlineEditor.value;

    shell.inlineEditor.hidden = true;
    appState.update({ editingObjectId: null });
    renderer.setOverlay({ hiddenObjectId: null });

    if (!obj) {
      return;
    }

    if (obj.type === 'text' && nextText.trim() === '') {
      docStore.deleteObject(editingId);
      appState.update({ selectedIds: [] });
      renderer.setOverlay({ selectedIds: [] });
      return;
    }

    if (nextText !== obj.text) {
      docStore.updateObject(editingId, { text: nextText });
    }
  }

  function cancelTextEdit() {
    const editingId = appState.get('editingObjectId');
    if (!editingId) {
      return;
    }

    const obj = docStore.getObject(editingId);
    shell.inlineEditor.hidden = true;
    appState.update({ editingObjectId: null });
    renderer.setOverlay({ hiddenObjectId: null });

    if (obj && editingIsNew && obj.type === 'text' && editingInitialText.trim() === '') {
      docStore.deleteObject(editingId);
      appState.update({ selectedIds: [] });
      renderer.setOverlay({ selectedIds: [] });
    }
  }

  function deleteSelectedObjects() {
    const ids = appState.get('selectedIds') || [];
    if (ids.length === 0) {
      return;
    }
    const deleted = docStore.deleteObjects(ids);
    if (deleted > 0) {
      appState.update({ selectedIds: [] });
      renderer.setOverlay({ selectedIds: [], hoveredObject: null });
    }
  }

  function applyStylePatch(patch) {
    appState.update(patch);
    const selectedIds = appState.get('selectedIds') || [];
    if (selectedIds.length === 0) {
      return;
    }

    const entries = selectedIds
      .filter((id) => docStore.getObject(id))
      .map((id) => ({ id, patch }));
    if (entries.length > 0) {
      docStore.updateObjects(entries);
    }
  }

  const shell = new WorkspaceShell({
    root,
    appState,
    docStore,
    callbacks: {
      onSelectTool(toolId) {
        if (appState.get('editingObjectId')) {
          commitTextEdit();
        }
        appState.update({ activeTool: toolId, exportMenuOpen: false });
        if (toolId !== TOOLS.SELECT) {
          appState.update({ selectedIds: [] });
        }
        interactions?.syncSelectionOverlay();
      },
      onRenameBoard(nextTitle) {
        const title = sanitizeBoardTitle(nextTitle, DEFAULT_BOARD_TITLE);
        docStore.setTitle(title);
        appState.update({ boardTitle: title });
      },
      onStyleChange(patch) {
        applyStylePatch(patch);
      },
      onDeleteSelected() {
        deleteSelectedObjects();
      },
      onToggleInspector(forceValue) {
        const next = typeof forceValue === 'boolean' ? forceValue : !appState.get('inspectorOpen');
        appState.update({ inspectorOpen: next, exportMenuOpen: false });
      },
      onToggleExportMenu(forceValue) {
        const next = typeof forceValue === 'boolean' ? forceValue : !appState.get('exportMenuOpen');
        appState.update({ exportMenuOpen: next });
      },
      onExportPng() {
        appState.update({ exportMenuOpen: false });
        downloadDocumentPng(docStore)
          .then((filename) => shell.showToast(`Exported ${filename}`))
          .catch(() => shell.showToast('Failed to export PNG'));
      },
      onExportJson() {
        appState.update({ exportMenuOpen: false });
        try {
          downloadDocumentJson(docStore);
          shell.showToast('Exported board JSON');
        } catch {
          shell.showToast('Failed to export JSON');
        }
      },
      onImportJsonFile(file) {
        appState.update({ exportMenuOpen: false });
        file
          .text()
          .then((raw) => {
            const result = importJsonIntoDocStore(raw, docStore);
            if (!result.valid) {
              shell.showToast(`Import failed: ${result.error}`);
              return;
            }
            appState.update({ boardTitle: result.title, selectedIds: [] });
            renderer.setOverlay({ selectedIds: [], hoveredObject: null });
            shell.showToast(`Imported ${result.count} object${result.count === 1 ? '' : 's'}`);
          })
          .catch(() => shell.showToast('Could not read JSON file'));
      },
      onToggleRoomModal(open) {
        appState.update({ roomModalOpen: Boolean(open), exportMenuOpen: false });
      },
      onCopyRoomLink() {
        const url = `${window.location.origin}${window.location.pathname}#room=${appState.get('roomId')}`;
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          navigator.clipboard
            .writeText(url)
            .then(() => shell.showToast('Room link copied'))
            .catch(() => shell.showToast('Select and copy the room link manually'));
        } else {
          shell.showToast('Select and copy the room link manually');
        }
      },
      onCreateNewRoom() {
        const nextRoomId = createRoomId();
        persistRoomId(nextRoomId);
        appState.update({ roomId: nextRoomId });
        shell.showToast(`Switched to room ${nextRoomId}`);
      },
      onCommitTextEdit() {
        commitTextEdit();
      },
      onCancelTextEdit() {
        cancelTextEdit();
      },
      onUndo() {
        if (appState.get('editingObjectId')) {
          commitTextEdit();
        }
        docStore.undo();
        const validIds = (appState.get('selectedIds') || []).filter((id) => docStore.getObject(id));
        appState.update({ selectedIds: validIds });
        renderer.setOverlay({ selectedIds: validIds, hoveredObject: null });
      },
      onRedo() {
        if (appState.get('editingObjectId')) {
          commitTextEdit();
        }
        docStore.redo();
        const validIds = (appState.get('selectedIds') || []).filter((id) => docStore.getObject(id));
        appState.update({ selectedIds: validIds });
        renderer.setOverlay({ selectedIds: validIds, hoveredObject: null });
      },
      onZoomStep(direction) {
        const factor = direction > 0 ? ZOOM_STEP : 1 / ZOOM_STEP;
        const centerX = renderer.width / 2;
        const centerY = renderer.height / 2;
        if (viewport.zoomAt(centerX, centerY, viewport.zoom * factor)) {
          appState.update({ zoom: viewport.zoom });
          positionInlineEditor();
          renderer.requestRender();
        }
      },
      onResetView() {
        viewport.reset(renderer.width, renderer.height);
        appState.update({ zoom: viewport.zoom });
        positionInlineEditor();
        renderer.requestRender();
      },
    },
  });

  renderer = new CanvasRenderer({
    canvas: shell.canvas,
    viewport,
    docStore,
  });
  appState.update({ zoom: viewport.zoom });

  interactions = new InteractionController({
    canvas: shell.canvas,
    viewport,
    renderer,
    docStore,
    appState,
    callbacks: {
      onSetPanning(active) {
        shell.setPanning(active);
      },
      onBeginTextEdit(objectId, isNew) {
        beginTextEdit(objectId, isNew);
      },
      onCommitTextEdit() {
        commitTextEdit();
      },
      onViewportChanged() {
        positionInlineEditor();
      },
    },
  });

  // Close export popover when clicking elsewhere in document
  const handleGlobalClick = () => {
    if (appState.get('exportMenuOpen')) {
      appState.update({ exportMenuOpen: false });
    }
  };
  window.addEventListener('click', handleGlobalClick);

  function isEditableTarget(target) {
    if (!target || !(target instanceof HTMLElement)) {
      return false;
    }
    return target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable;
  }

  // Keyboard Navigation & Shortcuts
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      if (appState.get('exportMenuOpen')) {
        appState.update({ exportMenuOpen: false });
        return;
      }
      if (appState.get('roomModalOpen')) {
        appState.update({ roomModalOpen: false });
        return;
      }
      if (!isEditableTarget(event.target) && (appState.get('selectedIds') || []).length > 0) {
        appState.update({ selectedIds: [] });
        renderer.setOverlay({ selectedIds: [] });
        return;
      }
    }

    if (isEditableTarget(event.target)) {
      return;
    }

    if (event.code === 'Space' && !event.repeat) {
      event.preventDefault();
      interactions.setSpacePressed(true);
      shell.setPanning(true);
      return;
    }

    if (event.key === 'Delete' || event.key === 'Backspace') {
      if ((appState.get('selectedIds') || []).length > 0) {
        event.preventDefault();
        deleteSelectedObjects();
      }
      return;
    }

    const lowerKey = event.key.toLowerCase();

    if ((event.ctrlKey || event.metaKey) && lowerKey === 'a') {
      event.preventDefault();
      const allIds = docStore.getAllObjects().map((obj) => obj.id);
      appState.update({ selectedIds: allIds, activeTool: TOOLS.SELECT });
      renderer.setOverlay({ selectedIds: allIds });
      return;
    }

    if ((event.ctrlKey || event.metaKey) && lowerKey === 'z') {
      event.preventDefault();
      if (event.shiftKey) {
        docStore.redo();
      } else {
        docStore.undo();
      }
      const validIds = (appState.get('selectedIds') || []).filter((id) => docStore.getObject(id));
      appState.update({ selectedIds: validIds });
      renderer.setOverlay({ selectedIds: validIds, hoveredObject: null });
      return;
    }

    if ((event.ctrlKey || event.metaKey) && lowerKey === 'y') {
      event.preventDefault();
      docStore.redo();
      const validIds = (appState.get('selectedIds') || []).filter((id) => docStore.getObject(id));
      appState.update({ selectedIds: validIds });
      renderer.setOverlay({ selectedIds: validIds, hoveredObject: null });
      return;
    }

    if (!event.ctrlKey && !event.metaKey && !event.altKey) {
      if (lowerKey === '0') {
        viewport.reset(renderer.width, renderer.height);
        appState.update({ zoom: viewport.zoom });
        positionInlineEditor();
        renderer.requestRender();
        return;
      }

      const mappedTool = SHORTCUT_TO_TOOL[lowerKey];
      if (mappedTool) {
        appState.update({ activeTool: mappedTool });
        if (mappedTool !== TOOLS.SELECT) {
          appState.update({ selectedIds: [] });
        }
        interactions.syncSelectionOverlay();
      }
    }
  });

  window.addEventListener('keyup', (event) => {
    if (event.code === 'Space') {
      interactions.setSpacePressed(false);
      shell.setPanning(false);
    }
  });

  docStore.subscribe(() => {
    renderer.requestRender();
  });

  window.addEventListener('beforeunload', () => {
    window.removeEventListener('click', handleGlobalClick);
    interactions.destroy();
    renderer.destroy();
    shell.destroy();
    docStore.destroy();
  });
}

bootstrap();
