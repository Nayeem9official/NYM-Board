import {
  DEFAULT_BOARD_TITLE,
  LOCAL_ROOM_STORAGE_KEY,
  STROKE_PALETTE,
  FILL_PALETTE,
} from './config.js';
import { AppState } from './app-state.js';
import { Viewport, ZOOM_STEP } from '../canvas/viewport.js';
import { CanvasRenderer } from '../canvas/canvas-renderer.js';
import {
  downloadDocumentJson,
  downloadDocumentPng,
  downloadDocumentSvg,
  importJsonIntoDocStore,
} from '../canvas/exporter.js';
import { createBoardObject, OBJECT_TYPES } from '../objects/document-schema.js';
import { prepareImageBlobForBoard } from '../utils/image-import.js';
import { DocStore } from '../collaboration/doc-store.js';
import { CollabSession } from '../collaboration/collab-session.js';
import {
  getSignalingConfig,
  getSignalingUrlUpdateMessage,
  saveRuntimeSignalingUrl,
} from '../networking/signaling-config.js';
import { PersistenceAdapter } from '../storage/persistence-adapter.js';
import { InteractionController } from '../tools/interaction-controller.js';
import { SHORTCUT_TO_TOOL, TOOLS } from '../tools/tool-constants.js';
import { WorkspaceShell } from '../ui/workspace-shell.js';
import { createRoomId, createId } from '../utils/ids.js';
import { clamp, normalizeRoomId, sanitizeBoardTitle } from '../utils/validation.js';

const INLINE_EDITOR_STROKE_COLORS = new Set(STROKE_PALETTE);
const INLINE_EDITOR_FILL_COLORS = new Set(FILL_PALETTE.filter((c) => c !== 'transparent'));

function parseRoomSecurityFromHash() {
  const rawHash = window.location.hash.startsWith('#')
    ? window.location.hash.slice(1)
    : window.location.hash;
  const params = new URLSearchParams(rawHash);
  const rawRoom = params.get('room');
  const roomId = rawRoom ? normalizeRoomId(rawRoom) : null;
  const rawRole = String(params.get('role') || '').toLowerCase();
  const role = rawRole === 'viewer' ? 'viewer' : 'editor';
  const rawInvite = params.get('invite');
  const invite = rawInvite && /^[a-zA-Z0-9_-]{16,8192}$/.test(rawInvite) ? rawInvite : null;
  const rawEpoch = params.get('epoch');
  const parsedEpoch = rawEpoch !== null && /^\d+$/.test(rawEpoch) ? Number(rawEpoch) : null;

  const securityParams = { role };
  if (invite) securityParams.invite = invite;
  if (parsedEpoch !== null && parsedEpoch >= 1) securityParams.epoch = parsedEpoch;

  return { roomId, role, securityParams };
}

function getRoomIdFromLocalStorage() {
  try {
    return normalizeRoomId(window.localStorage.getItem(LOCAL_ROOM_STORAGE_KEY));
  } catch {
    return null;
  }
}

function persistRoomPointer(roomId, security = null) {
  const parts = [`room=${encodeURIComponent(roomId)}`];
  if (security?.role === 'viewer') {
    parts.push('role=viewer');
  }
  if (security?.invite) {
    parts.push(`invite=${encodeURIComponent(security.invite)}`);
  }
  if (security?.epoch !== undefined && security?.epoch !== null) {
    parts.push(`epoch=${encodeURIComponent(String(security.epoch))}`);
  }
  window.history.replaceState(null, '', `#${parts.join('&')}`);
  try {
    window.localStorage.setItem(LOCAL_ROOM_STORAGE_KEY, roomId);
  } catch {
    // Ignore storage access errors in restricted contexts.
  }
}

function bootstrap() {
  const root = document.getElementById('app');
  if (!root) {
    throw new Error('NYM Board root element (#app) was not found.');
  }

  const hashInfo = parseRoomSecurityFromHash();
  const initialRoomId = hashInfo.roomId || getRoomIdFromLocalStorage() || createRoomId();
  let activeSecurityParams = hashInfo.securityParams;
  persistRoomPointer(initialRoomId, activeSecurityParams);

  const signalingConfig = getSignalingConfig();
  const appState = new AppState({
    roomId: initialRoomId,
    signalingConfigured: signalingConfig.isWorkerConfigured,
  });
  const initialReadOnly = hashInfo.role === 'viewer';
  appState.update({
    role: hashInfo.role,
    isReadOnly: initialReadOnly,
    activeTool: initialReadOnly ? TOOLS.HAND : TOOLS.SELECT,
  });

  let docStore = new DocStore(initialRoomId);
  docStore.setTitle(DEFAULT_BOARD_TITLE, 'init');
  docStore.setReadOnly(initialReadOnly);
  let unsubDocRender = null;

  const persistence = new PersistenceAdapter({
    onStatusChange(statusInfo) {
      appState.update({
        saveStatus: statusInfo.status,
        saveError: statusInfo.error,
        lastSavedAt: statusInfo.lastSavedAt,
      });
    },
  });

  const viewport = new Viewport();

  let renderer;
  let interactions;
  let shell;
  let collab;
  let editingIsNew = false;
  let editingInitialText = '';
  let lastReadOnlyToastAt = 0;
  let pendingImageWorldPt = null;

  function notifyReadOnlyBlocked() {
    const now = Date.now();
    if (now - lastReadOnlyToastAt < 1500) {
      return;
    }
    lastReadOnlyToastAt = now;
    const locked = appState.get('isLockedDown');
    shell?.showToast(
      locked
        ? 'Security lockdown active: workspace is read-only'
        : 'View-only mode: editing is disabled',
    );
  }

  function attachRenderSubscription(store) {
    if (unsubDocRender) {
      unsubDocRender();
    }
    unsubDocRender = store.subscribe(() => {
      appState.update({ objectCount: store.getObjectCount() });
      renderer?.requestRender();
    });
    appState.update({ objectCount: store.getObjectCount() });
  }

  async function refreshBoardsList({ showLoading = false } = {}) {
    if (showLoading) {
      appState.update({ boardsLoading: true });
    }
    try {
      const result = await persistence.listBoards();
      appState.update({ boards: result.boards, boardsLoading: false });
      return result;
    } catch {
      appState.update({ boardsLoading: false });
      return { boards: [], skippedCorrupted: 0 };
    }
  }

  async function activateBoard(boardId, { flushCurrent = true, createIfMissing = false } = {}) {
    if (appState.get('editingObjectId')) {
      commitTextEdit();
    }

    if (flushCurrent && docStore) {
      await persistence.flush().catch(() => {});
    }

    const loaded = await persistence.loadBoard(boardId);
    let record = null;

    if (loaded.found) {
      record = loaded.record;
    } else if (loaded.corrupted) {
      // Never silently overwrite corrupted storage — open a clean in-memory board and alert user.
      shell.showToast('Stored board data was corrupted; opened a safe blank recovery board');
    } else if (createIfMissing) {
      try {
        record = await persistence.createBoard({ id: boardId, title: DEFAULT_BOARD_TITLE });
      } catch {
        record = null;
      }
    }

    // Create a fresh isolated DocStore per board so CRDT & undo histories never mix.
    const previousStore = docStore;
    const nextStore = new DocStore(boardId);

    if (record) {
      nextStore.hydrateFromPersistence(record);
    } else {
      nextStore.setTitle(DEFAULT_BOARD_TITLE, 'init');
    }

    docStore = nextStore;
    persistRoomPointer(boardId, activeSecurityParams);

    const isReadOnly =
      appState.get('role') === 'viewer' || Boolean(collab?.security?.isLockedDown());
    docStore.setReadOnly(isReadOnly);

    renderer.setDocStore(docStore);
    renderer.setOverlay({
      selectedIds: [],
      hoveredObject: null,
      draftObject: null,
      previewOverrides: null,
      hiddenObjectId: null,
      marquee: null,
    });
    interactions.setDocStore(docStore);
    shell.setDocStore(docStore);
    attachRenderSubscription(docStore);
    collab?.switchDocStore(docStore);
    const lockdownAfterSwitch = Boolean(collab?.security?.isLockedDown());
    const effectiveReadOnly = appState.get('role') === 'viewer' || lockdownAfterSwitch;
    docStore.setReadOnly(effectiveReadOnly);

    persistence.attachDocStore(docStore, {
      createdAt: record?.createdAt ?? Date.now(),
      updatedAt: record?.updatedAt ?? null,
      revision: record?.revision ?? 0,
    });
    if (persistence.getStatus().status !== 'unavailable' && !loaded.corrupted) {
      await persistence.setLastActiveBoardId(boardId).catch(() => {});
    }

    viewport.reset(renderer.width, renderer.height);
    appState.update({
      roomId: boardId,
      boardTitle: docStore.getTitle(DEFAULT_BOARD_TITLE),
      selectedIds: [],
      editingObjectId: null,
      objectCount: docStore.getObjectCount(),
      zoom: viewport.zoom,
      isLockedDown: lockdownAfterSwitch,
      isReadOnly: effectiveReadOnly,
      activeTool: effectiveReadOnly ? TOOLS.HAND : appState.get('activeTool'),
    });

    previousStore.destroy();

    if (loaded.recovered) {
      shell.showToast('Recovered board from last valid backup snapshot');
    }

    if (appState.get('boardsModalOpen')) {
      await refreshBoardsList();
    }
  }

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
    const zoom = clamp(viewport.zoom, 0.05, 20);
    const rotation = clamp(obj.rotation || 0, -Math.PI * 4, Math.PI * 4);
    const safeX = Math.round(clamp(pos.x, -100000, 100000) * 100) / 100;
    const safeY = Math.round(clamp(pos.y, -100000, 100000) * 100) / 100;
    const isSticky = obj.type === 'sticky';
    const editor = shell.inlineEditor;

    editor.classList.toggle('inline-editor--sticky', isSticky);
    editor.style.left = `${safeX}px`;
    editor.style.top = `${safeY}px`;
    editor.style.transform = `scale(${zoom}) rotate(${rotation}rad)`;

    if (isSticky) {
      const normalizedFill = typeof obj.fillColor === 'string' ? obj.fillColor.trim().toLowerCase() : '';
      delete editor.dataset.strokeColor;
      if (INLINE_EDITOR_FILL_COLORS.has(normalizedFill)) {
        editor.dataset.fillColor = normalizedFill;
      } else {
        delete editor.dataset.fillColor;
      }
      const width = Math.round(clamp(Math.abs(obj.width || 180), 120, 4096));
      const height = Math.round(clamp(Math.abs(obj.height || 140), 96, 4096));
      const fontSize = Math.round(clamp(obj.fontSize || 15, 6, 200));
      editor.style.width = `${width}px`;
      editor.style.height = `${height}px`;
      editor.style.fontSize = `${fontSize}px`;
    } else {
      const normalizedStroke = typeof obj.strokeColor === 'string' ? obj.strokeColor.trim().toLowerCase() : '';
      delete editor.dataset.fillColor;
      if (INLINE_EDITOR_STROKE_COLORS.has(normalizedStroke)) {
        editor.dataset.strokeColor = normalizedStroke;
      } else {
        delete editor.dataset.strokeColor;
      }
      const fontSize = Math.round(clamp(obj.fontSize || 18, 6, 200));
      editor.style.width = '';
      editor.style.height = `${Math.round(Math.max(40, fontSize * 2.2))}px`;
      editor.style.fontSize = `${fontSize}px`;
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

  function duplicateSelectedObjects() {
    const selectedIds = appState.get('selectedIds') || [];
    if (selectedIds.length === 0) {
      return;
    }
    const clones = [];
    const offset = 20;
    for (const id of selectedIds) {
      const orig = docStore.getObject(id);
      if (!orig) continue;
      const copy = {
        ...structuredClone(orig),
        id: createId(orig.type),
        x: orig.x + offset,
        y: orig.y + offset,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      if (orig.type === 'line' || orig.type === 'arrow') {
        copy.x2 = orig.x2 + offset;
        copy.y2 = orig.y2 + offset;
        copy.startAnchor = null;
        copy.endAnchor = null;
      }
      clones.push(copy);
    }
    if (clones.length > 0) {
      docStore.addObjects(clones);
      const nextIds = clones.map((obj) => obj.id);
      appState.update({ selectedIds: nextIds, activeTool: TOOLS.SELECT });
      renderer.setOverlay({ selectedIds: nextIds });
      shell.showToast(`Duplicated ${clones.length} object${clones.length === 1 ? '' : 's'}`);
    }
  }

  shell = new WorkspaceShell({
    root,
    appState,
    docStore,
    callbacks: {
      onSelectTool(toolId) {
        if (docStore.isReadOnly() && toolId !== TOOLS.HAND && toolId !== TOOLS.SELECT) {
          notifyReadOnlyBlocked();
          return;
        }
        if (appState.get('editingObjectId')) {
          commitTextEdit();
        }
        if (toolId === TOOLS.IMAGE) {
          pendingImageWorldPt = null;
          appState.update({ exportMenuOpen: false });
          shell.imageImportInput.click();
          return;
        }
        appState.update({ activeTool: toolId, exportMenuOpen: false });
        if (toolId !== TOOLS.SELECT) {
          appState.update({ selectedIds: [] });
        }
        interactions?.syncSelectionOverlay();
      },
      onRequestImageImport(worldPt = null) {
        if (docStore.isReadOnly()) {
          notifyReadOnlyBlocked();
          return;
        }
        pendingImageWorldPt = worldPt;
        appState.update({ exportMenuOpen: false });
        shell.imageImportInput.click();
      },
      onImportImageFile(file, dropWorldPt = null) {
        const targetPt = dropWorldPt || pendingImageWorldPt;
        pendingImageWorldPt = null;
        importImageBlob(file, targetPt);
      },
      onRenameBoard(nextTitle) {
        if (docStore.isReadOnly()) {
          appState.update({ boardTitle: docStore.getTitle(DEFAULT_BOARD_TITLE) });
          notifyReadOnlyBlocked();
          return;
        }
        const title = sanitizeBoardTitle(nextTitle, DEFAULT_BOARD_TITLE);
        docStore.setTitle(title);
        appState.update({ boardTitle: title });
      },
      async onRenameBoardById(boardId, nextTitle) {
        const cleanTitle = sanitizeBoardTitle(nextTitle, DEFAULT_BOARD_TITLE);
        try {
          await persistence.renameBoard(boardId, cleanTitle);
          if (boardId === docStore.roomId) {
            appState.update({ boardTitle: cleanTitle });
          }
          await refreshBoardsList();
          shell.showToast('Board renamed');
        } catch {
          shell.showToast('Failed to rename board');
        }
      },
      onStyleChange(patch) {
        if (docStore.isReadOnly()) {
          notifyReadOnlyBlocked();
          return;
        }
        applyStylePatch(patch);
      },
      onDeleteSelected() {
        if (docStore.isReadOnly()) {
          notifyReadOnlyBlocked();
          return;
        }
        deleteSelectedObjects();
      },
      onDuplicateSelected() {
        if (docStore.isReadOnly()) {
          notifyReadOnlyBlocked();
          return;
        }
        duplicateSelectedObjects();
      },
      onMoveLayer(direction) {
        if (docStore.isReadOnly()) {
          notifyReadOnlyBlocked();
          return;
        }
        const selectedIds = appState.get('selectedIds') || [];
        if (docStore.moveLayer(selectedIds, direction)) {
          renderer.requestRender();
          shell.showToast(direction === 'front' ? 'Brought to front' : 'Sent to back');
        }
      },
      onClearBoard() {
        if (docStore.isReadOnly()) {
          notifyReadOnlyBlocked();
          return;
        }
        const count = docStore.clearObjects();
        if (count > 0) {
          appState.update({ selectedIds: [] });
          renderer.setOverlay({ selectedIds: [], hoveredObject: null });
          shell.showToast(`Cleared ${count} object${count === 1 ? '' : 's'} — undo to restore`);
        }
      },
      onToggleInspector(forceValue) {
        const next = typeof forceValue === 'boolean' ? forceValue : !appState.get('inspectorOpen');
        appState.update({ inspectorOpen: next, exportMenuOpen: false });
      },
      onToggleExportMenu(forceValue) {
        const next = typeof forceValue === 'boolean' ? forceValue : !appState.get('exportMenuOpen');
        appState.update({ exportMenuOpen: next });
      },
      onSetExportBackground(mode) {
        const allowed = mode === 'grid' || mode === 'transparent' ? mode : 'solid';
        appState.update({ exportBackground: allowed });
      },
      onExportPng() {
        appState.update({ exportMenuOpen: false });
        const background = appState.get('exportBackground') || 'solid';
        downloadDocumentPng(docStore, { scale: 2, background })
          .then((filename) => shell.showToast(`Exported ${filename}`))
          .catch(() => shell.showToast('Failed to export PNG'));
      },
      onExportSvg() {
        appState.update({ exportMenuOpen: false });
        try {
          const background = appState.get('exportBackground') || 'solid';
          const filename = downloadDocumentSvg(docStore, { background });
          shell.showToast(`Exported ${filename}`);
        } catch {
          shell.showToast('Failed to export SVG');
        }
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
        if (docStore.isReadOnly()) {
          notifyReadOnlyBlocked();
          return;
        }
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
        appState.update({
          roomModalOpen: Boolean(open),
          boardsModalOpen: open ? false : appState.get('boardsModalOpen'),
          shortcutsModalOpen: open ? false : appState.get('shortcutsModalOpen'),
          exportMenuOpen: false,
        });
      },
      onToggleShortcutsModal(open) {
        const next = typeof open === 'boolean' ? open : !appState.get('shortcutsModalOpen');
        appState.update({
          shortcutsModalOpen: next,
          boardsModalOpen: next ? false : appState.get('boardsModalOpen'),
          roomModalOpen: next ? false : appState.get('roomModalOpen'),
          exportMenuOpen: false,
        });
      },
      onBoardsSearchChange(value) {
        appState.update({ boardsSearch: String(value || '') });
      },
      async onOpenBoardsModal() {
        appState.update({
          boardsModalOpen: true,
          boardsSearch: '',
          exportMenuOpen: false,
          roomModalOpen: false,
          shortcutsModalOpen: false,
        });
        const result = await refreshBoardsList({ showLoading: true });
        if (result.skippedCorrupted > 0) {
          shell.showToast(`Skipped ${result.skippedCorrupted} corrupted local record(s)`);
        }
      },
      onToggleBoardsModal(open) {
        appState.update({ boardsModalOpen: Boolean(open) });
      },
      async onCreateNewBoard() {
        try {
          const newId = createRoomId();
          await persistence.flush().catch(() => {});
          await persistence.createBoard({ id: newId, title: DEFAULT_BOARD_TITLE });
          await activateBoard(newId, { flushCurrent: false, createIfMissing: false });
          appState.update({ boardsModalOpen: false });
          shell.showToast('Created new local board');
        } catch {
          shell.showToast('Could not create board in local storage');
        }
      },
      async onOpenBoard(boardId) {
        await activateBoard(boardId, { flushCurrent: true, createIfMissing: false });
        appState.update({ boardsModalOpen: false });
      },
      async onDeleteBoard(boardId) {
        try {
          const wasActive = boardId === docStore.roomId;
          await persistence.deleteBoard(boardId);
          const { boards } = await refreshBoardsList();
          if (wasActive) {
            if (boards.length > 0) {
              await activateBoard(boards[0].id, { flushCurrent: false, createIfMissing: false });
            } else {
              await activateBoard(createRoomId(), { flushCurrent: false, createIfMissing: true });
              await refreshBoardsList();
            }
          }
          shell.showToast('Board deleted');
        } catch {
          shell.showToast('Failed to delete board');
        }
      },
      async onRetrySave() {
        try {
          await persistence.retrySave();
          await refreshBoardsList();
          shell.showToast('Saved locally');
        } catch {
          shell.showToast(appState.get('saveError') || 'Save failed — export JSON to back up');
        }
      },
      onCopyRoomLink() {
        const url = `${window.location.origin}${window.location.pathname}#room=${appState.get('roomId')}`;
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          navigator.clipboard
            .writeText(url)
            .then(() => shell.showToast('Room invite link copied'))
            .catch(() => shell.showToast('Select and copy the room link manually'));
        } else {
          shell.showToast('Select and copy the room link manually');
        }
      },
      async onJoinRoom(roomId) {
        if (roomId === docStore.roomId) {
          shell.showToast('Already in this room');
          return;
        }
        activeSecurityParams = { role: 'editor' };
        appState.update({ role: 'editor', isLockedDown: false, isReadOnly: false });
        await activateBoard(roomId, { flushCurrent: true, createIfMissing: true });
        appState.update({ roomModalOpen: false });
        shell.showToast(`Joined room ${roomId}`);
      },
      async onCreateNewRoom() {
        const nextId = createRoomId();
        activeSecurityParams = { role: 'editor' };
        appState.update({ role: 'editor', isLockedDown: false, isReadOnly: false });
        await activateBoard(nextId, { flushCurrent: true, createIfMissing: true });
        shell.showToast(`Created room ${nextId}`);
      },
      async onLeaveRoom() {
        const nextId = createRoomId();
        activeSecurityParams = { role: 'editor' };
        appState.update({ role: 'editor', isLockedDown: false, isReadOnly: false });
        await activateBoard(nextId, { flushCurrent: true, createIfMissing: true });
        appState.update({ roomModalOpen: false });
        shell.showToast('Left room and opened a new local board');
      },
      onUpdateSignalingUrl(rawUrl) {
        const result = saveRuntimeSignalingUrl(rawUrl);
        if (!result.valid) {
          return result.reason;
        }
        const nextConfig = getSignalingConfig({ signalingUrl: result.url });
        collab?.updateSignalingConfig(nextConfig);
        shell.showToast(getSignalingUrlUpdateMessage(result.url, nextConfig));
        return null;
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
      onPointerWorldMove(worldPt) {
        collab?.setLocalCursor(worldPt);
      },
      onPointerLeave() {
        collab?.clearLocalCursor();
      },
      onReadOnlyBlocked() {
        notifyReadOnlyBlocked();
      },
      onRequestImageImport(worldPt) {
        if (docStore.isReadOnly()) {
          notifyReadOnlyBlocked();
          return;
        }
        pendingImageWorldPt = worldPt;
        shell.imageImportInput.click();
      },
    },
  });

  collab = new CollabSession({
    docStore,
    signalingConfig,
    role: hashInfo.role,
    securityParams: activeSecurityParams,
    onStatusChange(status) {
      const nextReadOnly = status.role === 'viewer' || Boolean(status.isLockedDown);
      docStore.setReadOnly(nextReadOnly);
      appState.update({
        connectionMode: status.mode,
        connectionLabel: status.label,
        transport: status.transport,
        signalingConfigured: status.signalingConfigured,
        signalingUrl: status.signalingUrl,
        hasTurnServer: status.hasTurnServer,
        webrtcPeerCount: status.webrtcPeerCount,
        participantCount: status.participantCount,
        participants: status.participants,
        role: status.role || 'editor',
        isLockedDown: Boolean(status.isLockedDown),
        isReadOnly: nextReadOnly,
        collabError: status.lastError,
      });
    },
    onSecurityEvent(ev) {
      if (ev.type === 'lockdown') {
        cancelTextEdit();
        appState.update({
          isLockedDown: true,
          isReadOnly: true,
          selectedIds: [],
          activeTool: TOOLS.HAND,
        });
        renderer.setOverlay({ selectedIds: [], hoveredObject: null });
        shell.showToast('Security lockdown active: workspace switched to read-only mode');
      } else if (ev.type === 'unlock') {
        const nextRole = appState.get('role');
        const stillReadOnly = nextRole === 'viewer';
        docStore.setReadOnly(stillReadOnly);
        appState.update({
          isLockedDown: false,
          isReadOnly: stillReadOnly,
        });
        shell.showToast('Security lockdown lifted');
      } else if (ev.type === 'session-terminated') {
        shell.showToast(ev.reason || 'Room session terminated by security policy');
      } else if (ev.type === 'viewer-mutation-blocked') {
        shell.showToast('Blocked unauthorized write from viewer peer');
      } else if (ev.type === 'peer-auth-failed' || ev.type === 'peer-pop-failed' || ev.type === 'fake-lockdown-rejected') {
        shell.showToast(ev.reason || 'Rejected unauthenticated peer message');
      }
    },
    onAwarenessChange(snapshot) {
      renderer.setOverlay({ remoteCursors: snapshot.remotePeers });
    },
    onRemoteSync() {
      const nextTitle = docStore.getTitle(DEFAULT_BOARD_TITLE);
      if (nextTitle !== appState.get('boardTitle')) {
        appState.update({ boardTitle: nextTitle });
      }
      const validIds = (appState.get('selectedIds') || []).filter((id) => docStore.getObject(id));
      if (validIds.length !== (appState.get('selectedIds') || []).length) {
        appState.update({ selectedIds: validIds });
        renderer.setOverlay({ selectedIds: validIds, hoveredObject: null });
      }
    },
  });

  attachRenderSubscription(docStore);
  if (collab.security.isLockedDown()) {
    docStore.setReadOnly(true);
    appState.update({ isLockedDown: true, isReadOnly: true, activeTool: TOOLS.HAND });
  }

  // Initialize IndexedDB persistence & recover last valid board
  persistence.initialize().then(async (ready) => {
    if (!ready) {
      persistence.attachDocStore(docStore);
      return;
    }

    const preferredId =
      hashInfo.roomId || (await persistence.getLastActiveBoardId()) || initialRoomId;
    await activateBoard(preferredId, { flushCurrent: false, createIfMissing: true });
    await refreshBoardsList();
  });

  async function importImageBlob(blob, worldPt = null) {
    if (docStore.isReadOnly()) {
      notifyReadOnlyBlocked();
      return;
    }
    try {
      const prepared = await prepareImageBlobForBoard(blob);
      const center = worldPt || viewport.screenToWorld(renderer.width / 2, renderer.height / 2);
      const imageObj = createBoardObject(OBJECT_TYPES.IMAGE, {
        x: center.x - prepared.width / 2,
        y: center.y - prepared.height / 2,
        width: prepared.width,
        height: prepared.height,
        mimeType: prepared.mimeType,
        imageData: prepared.imageData,
        naturalWidth: prepared.naturalWidth,
        naturalHeight: prepared.naturalHeight,
      });
      docStore.addObject(imageObj);
      appState.update({ selectedIds: [imageObj.id], activeTool: TOOLS.SELECT });
      interactions.syncSelectionOverlay();
      shell.showToast('Image added to board');
    } catch (err) {
      shell.showToast(err?.message || 'Could not import image');
    }
  }

  const handlePaste = (event) => {
    if (isEditableTarget(event.target) || !event.clipboardData) {
      return;
    }
    const items = Array.from(event.clipboardData.items || []);
    const imageItem = items.find((item) => item.kind === 'file' && item.type.startsWith('image/'));
    if (!imageItem) {
      return;
    }
    const file = imageItem.getAsFile();
    if (!file) {
      return;
    }
    event.preventDefault();
    const pointer = appState.get('pointerWorld');
    importImageBlob(file, pointer);
  };
  window.addEventListener('paste', handlePaste);

  const handleDragOver = (event) => {
    const hasFiles = Array.from(event.dataTransfer?.types || []).includes('Files');
    if (!hasFiles) {
      return;
    }
    event.preventDefault();
    shell.canvasStage.dataset.dropActive = 'true';
  };
  const handleDragLeave = (event) => {
    if (event.target === shell.canvasStage || !shell.canvasStage.contains(event.relatedTarget)) {
      delete shell.canvasStage.dataset.dropActive;
    }
  };
  const handleDrop = (event) => {
    delete shell.canvasStage.dataset.dropActive;
    const files = Array.from(event.dataTransfer?.files || []);
    const imageFile = files.find((f) => f.type.startsWith('image/'));
    if (!imageFile) {
      return;
    }
    event.preventDefault();
    const rect = shell.canvas.getBoundingClientRect();
    const worldPt = viewport.screenToWorld(event.clientX - rect.left, event.clientY - rect.top);
    importImageBlob(imageFile, worldPt);
  };
  shell.canvasStage.addEventListener('dragover', handleDragOver);
  shell.canvasStage.addEventListener('dragleave', handleDragLeave);
  shell.canvasStage.addEventListener('drop', handleDrop);

  const handleGlobalClick = () => {
    if (appState.get('exportMenuOpen')) {
      appState.update({ exportMenuOpen: false });
    }
  };
  window.addEventListener('click', handleGlobalClick);

  const handleVisibilityChange = () => {
    if (document.visibilityState === 'hidden') {
      persistence.flush().catch(() => {});
    }
  };
  document.addEventListener('visibilitychange', handleVisibilityChange);

  const handlePageHide = () => {
    persistence.flush().catch(() => {});
  };
  window.addEventListener('pagehide', handlePageHide);

  const handleHashChange = () => {
    const nextHash = parseRoomSecurityFromHash();
    activeSecurityParams = nextHash.securityParams;
    if (nextHash.role !== appState.get('role')) {
      collab?.setRole(nextHash.role);
      const nextReadOnly = nextHash.role === 'viewer' || Boolean(collab?.security?.isLockedDown());
      docStore.setReadOnly(nextReadOnly);
      appState.update({
        role: nextHash.role,
        isReadOnly: nextReadOnly,
        activeTool: nextReadOnly ? TOOLS.HAND : appState.get('activeTool'),
      });
    }
    if (nextHash.roomId && nextHash.roomId !== docStore.roomId) {
      activateBoard(nextHash.roomId, { flushCurrent: true, createIfMissing: true }).catch(() => {});
    }
  };
  window.addEventListener('hashchange', handleHashChange);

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
      if (appState.get('boardsModalOpen')) {
        appState.update({ boardsModalOpen: false });
        return;
      }
      if (appState.get('shortcutsModalOpen')) {
        appState.update({ shortcutsModalOpen: false });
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
        if (docStore.isReadOnly()) {
          notifyReadOnlyBlocked();
          return;
        }
        deleteSelectedObjects();
      }
      return;
    }

    const lowerKey = event.key.toLowerCase();

    if ((event.ctrlKey || event.metaKey) && lowerKey === 'd') {
      event.preventDefault();
      if (docStore.isReadOnly()) {
        notifyReadOnlyBlocked();
        return;
      }
      duplicateSelectedObjects();
      return;
    }

    if ((event.ctrlKey || event.metaKey) && lowerKey === 'a') {
      event.preventDefault();
      const allIds = docStore.getAllObjects().map((obj) => obj.id);
      appState.update({ selectedIds: allIds, activeTool: TOOLS.SELECT });
      renderer.setOverlay({ selectedIds: allIds });
      return;
    }

    if ((event.ctrlKey || event.metaKey) && lowerKey === 'z') {
      event.preventDefault();
      if (docStore.isReadOnly()) {
        notifyReadOnlyBlocked();
        return;
      }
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
      if (docStore.isReadOnly()) {
        notifyReadOnlyBlocked();
        return;
      }
      docStore.redo();
      const validIds = (appState.get('selectedIds') || []).filter((id) => docStore.getObject(id));
      appState.update({ selectedIds: validIds });
      renderer.setOverlay({ selectedIds: validIds, hoveredObject: null });
      return;
    }

    if (!event.ctrlKey && !event.metaKey && !event.altKey) {
      if (event.key === '?') {
        appState.update({ shortcutsModalOpen: !appState.get('shortcutsModalOpen') });
        return;
      }

      if (lowerKey === '0') {
        viewport.reset(renderer.width, renderer.height);
        appState.update({ zoom: viewport.zoom });
        positionInlineEditor();
        renderer.requestRender();
        return;
      }

      const mappedTool = SHORTCUT_TO_TOOL[lowerKey];
      if (mappedTool) {
        if (docStore.isReadOnly() && mappedTool !== TOOLS.HAND && mappedTool !== TOOLS.SELECT) {
          notifyReadOnlyBlocked();
          return;
        }
        if (mappedTool === TOOLS.IMAGE) {
          pendingImageWorldPt = null;
          shell.imageImportInput.click();
          return;
        }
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

  window.addEventListener('beforeunload', () => {
    persistence.flush().catch(() => {});
    window.removeEventListener('click', handleGlobalClick);
    window.removeEventListener('paste', handlePaste);
    shell.canvasStage.removeEventListener('dragover', handleDragOver);
    shell.canvasStage.removeEventListener('dragleave', handleDragLeave);
    shell.canvasStage.removeEventListener('drop', handleDrop);
    document.removeEventListener('visibilitychange', handleVisibilityChange);
    window.removeEventListener('pagehide', handlePageHide);
    window.removeEventListener('hashchange', handleHashChange);
    if (unsubDocRender) {
      unsubDocRender();
    }
    collab?.destroy();
    persistence.destroy();
    interactions.destroy();
    renderer.destroy();
    shell.destroy();
    docStore.destroy();
  });
}

bootstrap();
