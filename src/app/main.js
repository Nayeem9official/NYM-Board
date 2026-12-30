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
import { CollabSession } from '../collaboration/collab-session.js';
import {
  getSignalingConfig,
  saveRuntimeSignalingUrl,
} from '../networking/signaling-config.js';
import { PersistenceAdapter } from '../storage/persistence-adapter.js';
import { InteractionController } from '../tools/interaction-controller.js';
import { SHORTCUT_TO_TOOL, TOOLS } from '../tools/tool-constants.js';
import { WorkspaceShell } from '../ui/workspace-shell.js';
import { createRoomId, createId } from '../utils/ids.js';
import { normalizeRoomId, sanitizeBoardTitle } from '../utils/validation.js';

function getRoomIdFromHash() {
  const hashMatch = window.location.hash.match(/room=([^&]+)/i);
  return hashMatch ? normalizeRoomId(decodeURIComponent(hashMatch[1])) : null;
}

function getRoomIdFromLocalStorage() {
  try {
    return normalizeRoomId(window.localStorage.getItem(LOCAL_ROOM_STORAGE_KEY));
  } catch {
    return null;
  }
}

function persistRoomPointer(roomId) {
  window.history.replaceState(null, '', `#room=${roomId}`);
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

  const initialRoomId = getRoomIdFromHash() || getRoomIdFromLocalStorage() || createRoomId();
  persistRoomPointer(initialRoomId);

  const signalingConfig = getSignalingConfig();
  const appState = new AppState({
    roomId: initialRoomId,
    signalingConfigured: signalingConfig.isWorkerConfigured,
  });

  let docStore = new DocStore(initialRoomId);
  docStore.setTitle(DEFAULT_BOARD_TITLE, 'init');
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
    persistRoomPointer(boardId);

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
        applyStylePatch(patch);
      },
      onDeleteSelected() {
        deleteSelectedObjects();
      },
      onDuplicateSelected() {
        duplicateSelectedObjects();
      },
      onMoveLayer(direction) {
        const selectedIds = appState.get('selectedIds') || [];
        if (docStore.moveLayer(selectedIds, direction)) {
          renderer.requestRender();
          shell.showToast(direction === 'front' ? 'Brought to front' : 'Sent to back');
        }
      },
      onClearBoard() {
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
        await activateBoard(roomId, { flushCurrent: true, createIfMissing: true });
        appState.update({ roomModalOpen: false });
        shell.showToast(`Joined room ${roomId}`);
      },
      async onCreateNewRoom() {
        const nextId = createRoomId();
        await activateBoard(nextId, { flushCurrent: true, createIfMissing: true });
        shell.showToast(`Created room ${nextId}`);
      },
      async onLeaveRoom() {
        const nextId = createRoomId();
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
        shell.showToast(
          result.url ? 'Signaling URL updated' : 'Cleared signaling URL — cross-tab mode active',
        );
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
    },
  });

  collab = new CollabSession({
    docStore,
    signalingConfig,
    onStatusChange(status) {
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
        collabError: status.lastError,
      });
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

  // Initialize IndexedDB persistence & recover last valid board
  persistence.initialize().then(async (ready) => {
    if (!ready) {
      persistence.attachDocStore(docStore);
      return;
    }

    const preferredId =
      getRoomIdFromHash() || (await persistence.getLastActiveBoardId()) || initialRoomId;
    await activateBoard(preferredId, { flushCurrent: false, createIfMissing: true });
    await refreshBoardsList();
  });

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
    const hashRoom = getRoomIdFromHash();
    if (hashRoom && hashRoom !== docStore.roomId) {
      activateBoard(hashRoom, { flushCurrent: true, createIfMissing: true }).catch(() => {});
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
        deleteSelectedObjects();
      }
      return;
    }

    const lowerKey = event.key.toLowerCase();

    if ((event.ctrlKey || event.metaKey) && lowerKey === 'd') {
      event.preventDefault();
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
