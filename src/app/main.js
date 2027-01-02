import {
  DEFAULT_BOARD_TITLE,
  LOCAL_ROOM_STORAGE_KEY,
  STROKE_PALETTE,
  FILL_PALETTE,
} from './config.js';
import { AppState } from './app-state.js';
import { Viewport, ZOOM_STEP, MIN_ZOOM } from '../canvas/viewport.js';
import { CanvasRenderer } from '../canvas/canvas-renderer.js';
import { MinimapRenderer } from '../canvas/minimap-renderer.js';
import { PresentationController } from '../canvas/presentation-controller.js';
import { FollowController, viewportToWorldCenter } from '../canvas/follow-controller.js';
import { imageCache } from '../canvas/image-cache.js';
import {
  applyThemeToDocument,
  getStoredThemePreference,
  normalizeTheme,
  persistThemePreference,
  resolveInitialTheme,
} from '../canvas/theme-palette.js';
import { createBoardObject, OBJECT_TYPES } from '../objects/document-schema.js';
import {
  computeCascadedInsertCenter,
  getObjectBounds,
  getSelectionBounds,
} from '../objects/object-geometry.js';
import {
  computeAlignPatches,
  computeDistributePatches,
} from '../objects/object-arrangement.js';
import { prepareImageBlobForBoard } from '../utils/image-import.js';
import { DocStore } from '../collaboration/doc-store.js';
import { CollabSession } from '../collaboration/collab-session.js';
import { base64ToUint8 } from '../collaboration/message-protocol.js';
import { HostKeyStore } from '../collaboration/peer-security.js';
import {
  getSignalingConfig,
  getSignalingUrlUpdateMessage,
  saveRuntimeSignalingUrl,
} from '../networking/signaling-config.js';
import {
  RoomApiClient,
  buildSignedInviteLink,
  parseInviteInput,
  sha256ShortFingerprint,
} from '../networking/room-api-client.js';
import {
  exportPublicKeySpki,
  generateHostKeypair,
  generateRoomE2eeKeyString,
  isValidAesKeyBase64Url,
} from '../utils/crypto.js';
import { PersistenceAdapter } from '../storage/persistence-adapter.js';
import {
  requestPersistentStorage,
  formatStorageErrorMessage,
} from '../storage/indexeddb-service.js';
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
  const rawKey = params.get('k') || '';
  const e2eeKey = rawKey && isValidAesKeyBase64Url(rawKey) ? rawKey : '';

  const securityParams = { role };
  if (invite) securityParams.invite = invite;
  if (parsedEpoch !== null && parsedEpoch >= 1) securityParams.epoch = parsedEpoch;

  return { roomId, role, e2eeKey, securityParams };
}

function getRoomIdFromLocalStorage() {
  try {
    return normalizeRoomId(window.localStorage.getItem(LOCAL_ROOM_STORAGE_KEY));
  } catch {
    return null;
  }
}

function persistRoomPointer(roomId, security = null, e2eeKey = '') {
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
  if (e2eeKey && isValidAesKeyBase64Url(e2eeKey)) {
    parts.push(`k=${encodeURIComponent(e2eeKey)}`);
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

  // Safely request persistent storage on mobile / desktop browsers to protect against eviction
  requestPersistentStorage().catch(() => {});

  const hashInfo = parseRoomSecurityFromHash();
  const initialRoomId = hashInfo.roomId || getRoomIdFromLocalStorage() || createRoomId();
  let activeSecurityParams = hashInfo.securityParams;
  let activeE2eeKey = hashInfo.e2eeKey || '';
  persistRoomPointer(initialRoomId, activeSecurityParams, activeE2eeKey);

  const signalingConfig = getSignalingConfig();
  const configuredServerPin =
    typeof import.meta !== 'undefined' && import.meta.env?.VITE_SERVER_ED25519_PUBLIC_KEY
      ? String(import.meta.env.VITE_SERVER_ED25519_PUBLIC_KEY).trim()
      : '';
  const withConfiguredPin = (params) =>
    configuredServerPin ? { ...params, pinnedServerPublicKey: configuredServerPin } : { ...params };
  if (configuredServerPin) {
    activeSecurityParams = withConfiguredPin(activeSecurityParams);
  }
  const hostKeyStore = new HostKeyStore();
  const roomApi = new RoomApiClient({ signalingUrl: signalingConfig.signalingUrl });
  const initialTheme = resolveInitialTheme();
  applyThemeToDocument(initialTheme);

  const appState = new AppState({
    roomId: initialRoomId,
    signalingConfigured: signalingConfig.isWorkerConfigured,
    theme: initialTheme,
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
  let e2eeRotateSeq = 0;
  if (activeE2eeKey) {
    const seq = ++e2eeRotateSeq;
    const initStore = docStore;
    const initKey = activeE2eeKey;
    initStore.setEncryptionKey(initKey).then(() => {
      if (seq !== e2eeRotateSeq || docStore !== initStore) {
        return;
      }
      appState.update({ isEncrypted: true, e2eeKeyFragment: initKey });
    }).catch(() => {});
  }
  let unsubDocRender = null;

  const persistence = new PersistenceAdapter({
    onStatusChange(statusInfo) {
      appState.update({
        saveStatus: statusInfo.status,
        saveError: statusInfo.error ? formatStorageErrorMessage(statusInfo.error) : null,
        lastSavedAt: statusInfo.lastSavedAt,
        temporaryMemory: Boolean(statusInfo.temporaryMemory),
      });
    },
  });
  imageCache.setAssetStore(persistence);

  const viewport = new Viewport();
  let presentation = null;

  let renderer;
  let minimap;
  let followController = null;
  let interactions;
  let shell;
  let collab;
  let editingIsNew = false;
  let editingInitialText = '';
  let lastReadOnlyToastAt = 0;
  let lastLockedToastAt = 0;
  let lastPeerCapToastAt = 0;
  let pendingImageWorldPt = null;
  let deferredInstallPrompt = null;
  let aiRequestSeq = 0;
  let insertCascadeCount = 0;
  let lastInsertAnchor = null;

  let exporterModulePromise = null;
  function loadExporter() {
    if (!exporterModulePromise) {
      exporterModulePromise = import('../canvas/exporter.js').catch((err) => {
        exporterModulePromise = null;
        throw err;
      });
    }
    return exporterModulePromise;
  }

  let excalidrawImporterPromise = null;
  function loadExcalidrawImporter() {
    if (!excalidrawImporterPromise) {
      excalidrawImporterPromise = import('../canvas/excalidraw-importer.js').catch((err) => {
        excalidrawImporterPromise = null;
        throw err;
      });
    }
    return excalidrawImporterPromise;
  }

  let presetsModulePromise = null;
  function loadPresets() {
    if (!presetsModulePromise) {
      presetsModulePromise = import('../templates/presets.js').catch((err) => {
        presetsModulePromise = null;
        throw err;
      });
    }
    return presetsModulePromise;
  }

  let mermaidImporterPromise = null;
  function loadMermaidImporter() {
    if (!mermaidImporterPromise) {
      mermaidImporterPromise = import('../templates/mermaid-importer.js').catch((err) => {
        mermaidImporterPromise = null;
        throw err;
      });
    }
    return mermaidImporterPromise;
  }

  function setClientTheme(nextTheme, { persist = true, toast = false } = {}) {
    const normalized = normalizeTheme(nextTheme);
    applyThemeToDocument(normalized);
    if (persist) {
      persistThemePreference(normalized);
    }
    appState.update({ theme: normalized });
    renderer?.setTheme(normalized);
    minimap?.setTheme(normalized);
    if (toast) {
      shell?.showToast(normalized === 'dark' ? 'Dark mode enabled' : 'Light mode enabled');
    }
  }

  function resolveEffectiveExportTheme() {
    const mode = appState.get('exportTheme');
    if (mode === 'light' || mode === 'dark') {
      return mode;
    }
    return normalizeTheme(appState.get('theme'));
  }

  function resolveDiagramInsertCenter(rawCenter) {
    const anchorMoved =
      !lastInsertAnchor ||
      Math.hypot(rawCenter.x - lastInsertAnchor.x, rawCenter.y - lastInsertAnchor.y) > 24;
    if (anchorMoved) {
      lastInsertAnchor = { x: rawCenter.x, y: rawCenter.y };
      insertCascadeCount = 0;
    }
    const existing = docStore.getAllObjects();
    const cascaded = computeCascadedInsertCenter(rawCenter, existing);
    if (cascaded.x !== rawCenter.x || cascaded.y !== rawCenter.y) {
      insertCascadeCount = (insertCascadeCount + 1) % 6;
      return cascaded;
    }
    const step = insertCascadeCount % 6;
    insertCascadeCount += 1;
    if (existing.length > 0 && step > 0) {
      return { x: rawCenter.x + step * 36, y: rawCenter.y + step * 36 };
    }
    return rawCenter;
  }

  async function refreshSecurityMetadata(targetRoomId = docStore.roomId) {
    const keyStatus = collab?.security?.getServerKeyStatus?.() || {
      serverPublicKey: '',
      pinned: false,
      source: 'none',
    };
    const serverKeyFingerprint = keyStatus.serverPublicKey
      ? await sha256ShortFingerprint(keyStatus.serverPublicKey).catch(() => 'Unavailable')
      : 'None';

    let hostKeyFingerprint = 'Not registered';
    let hostKeyRegistered = false;
    try {
      const existingHost = await hostKeyStore.getHostKeypair(targetRoomId);
      if (existingHost?.publicKey) {
        const spki = await exportPublicKeySpki(existingHost.publicKey);
        hostKeyFingerprint = await sha256ShortFingerprint(spki);
        hostKeyRegistered = true;
      }
    } catch {
      hostKeyFingerprint = 'Unavailable';
    }

    appState.update({
      serverKeyPinned: Boolean(keyStatus.pinned),
      serverKeySource: keyStatus.source || 'none',
      serverKeyFingerprint,
      hostKeyFingerprint,
      hostKeyRegistered,
      epoch: collab?.security?.getCurrentEpoch?.() || 1,
    });
  }

  async function syncServerPublicKey(targetRoomId = docStore.roomId) {
    if (!roomApi.getHttpBaseUrl()) {
      await refreshSecurityMetadata(targetRoomId);
      return;
    }
    try {
      const res = await roomApi.fetchServerPublicKey(targetRoomId);
      if (docStore.roomId !== targetRoomId) {
        return;
      }
      if (typeof res?.serverPublicKey === 'string' && res.serverPublicKey.trim()) {
        const pinRes = collab?.security?.verifyAndPinServerPublicKey?.(res.serverPublicKey);
        if (pinRes && !pinRes.valid && pinRes.keyMismatch) {
          appState.update({
            collabError: pinRes.reason,
            serverKeyMismatch: true,
            serverKeyMismatchCanOverride: Boolean(pinRes.canOverridePin),
            pendingServerPublicKey: pinRes.incomingServerPublicKey || res.serverPublicKey.trim(),
          });
          shell?.showToast(pinRes.reason);
        } else if (pinRes?.valid) {
          appState.update({
            serverKeyMismatch: false,
            serverKeyMismatchCanOverride: false,
            pendingServerPublicKey: '',
          });
        }
      }
    } catch {
      // Non-fatal when signaling worker is offline or unreachable; metadata stays honest.
    }
    await refreshSecurityMetadata(targetRoomId);
  }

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

  function notifyObjectLockedBlocked() {
    const now = Date.now();
    if (now - lastLockedToastAt < 1500) {
      return;
    }
    lastLockedToastAt = now;
    shell?.showToast('Object is locked — click Unlock in the selection bar to edit');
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

  let boardSwitchSeq = 0;

  async function activateBoard(boardId, { flushCurrent = true, createIfMissing = false } = {}) {
    const switchSeq = ++boardSwitchSeq;
    if (appState.get('editingObjectId')) {
      commitTextEdit();
    }

    if (flushCurrent && docStore) {
      await persistence.flush().catch(() => {});
      if (switchSeq !== boardSwitchSeq) {
        return;
      }
    }

    const loaded = await persistence.loadBoard(boardId);
    if (switchSeq !== boardSwitchSeq) {
      return;
    }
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
      if (switchSeq !== boardSwitchSeq) {
        return;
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

    if (activeE2eeKey) {
      await nextStore.setEncryptionKey(activeE2eeKey).catch(() => {});
      if (switchSeq !== boardSwitchSeq) {
        nextStore.destroy();
        return;
      }
    }

    const existingHostKeypair = await hostKeyStore.getHostKeypair(boardId).catch(() => null);
    if (switchSeq !== boardSwitchSeq) {
      nextStore.destroy();
      return;
    }
    if (existingHostKeypair && !activeSecurityParams?.invite) {
      activeSecurityParams = withConfiguredPin({
        ...activeSecurityParams,
        invite: null,
      });
    }

    docStore = nextStore;
    persistRoomPointer(boardId, activeSecurityParams, activeE2eeKey);

    const isReadOnly =
      appState.get('role') === 'viewer' || Boolean(collab?.security?.isLockedDown());
    docStore.setReadOnly(isReadOnly);

    renderer.setDocStore(docStore);
    minimap?.setDocStore(docStore);
    renderer.setOverlay({
      selectedIds: [],
      hoveredObject: null,
      draftObject: null,
      previewOverrides: null,
      hiddenObjectId: null,
      marquee: null,
      alignmentGuides: [],
    });
    interactions.setDocStore(docStore);
    shell.setDocStore(docStore);
    attachRenderSubscription(docStore);
    collab?.switchDocStore(docStore, activeSecurityParams, {
      hostKeypair: existingHostKeypair,
    });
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
    aiRequestSeq += 1;
    insertCascadeCount = 0;
    lastInsertAnchor = null;
    appState.update({
      roomId: boardId,
      boardTitle: docStore.getTitle(DEFAULT_BOARD_TITLE),
      selectedIds: [],
      editingObjectId: null,
      templatesModalOpen: false,
      mermaidModalOpen: false,
      commandPaletteOpen: false,
      aiBusy: false,
      objectCount: docStore.getObjectCount(),
      zoom: viewport.zoom,
      isLockedDown: lockdownAfterSwitch,
      isReadOnly: effectiveReadOnly,
      isEncrypted: docStore.isEncrypted(),
      e2eeKeyFragment: activeE2eeKey,
      generatedInviteLink: '',
      hostFeedback: '',
      activeTool: effectiveReadOnly ? TOOLS.HAND : appState.get('activeTool'),
    });
    await refreshSecurityMetadata(boardId);
    syncServerPublicKey(boardId).catch(() => {});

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

    const editableTypes = new Set(['text', 'sticky', 'frame', 'rect', 'ellipse', 'diamond']);
    const obj = docStore.getObject(editingId);
    if (!obj || !editableTypes.has(obj.type)) {
      shell.inlineEditor.hidden = true;
      appState.update({ editingObjectId: null });
      renderer.setOverlay({ previewOverrides: null });
      return;
    }

    const isSticky = obj.type === 'sticky';
    const isFrame = obj.type === 'frame';
    const isShape = obj.type === 'rect' || obj.type === 'ellipse' || obj.type === 'diamond';
    const editor = shell.inlineEditor;

    // Pure-CSS docked composer: zero inline style assignments for strict CSP compliance.
    editor.classList.toggle('inline-editor--sticky', isSticky);
    editor.classList.toggle('inline-editor--frame', isFrame);
    editor.classList.toggle('inline-editor--shape', isShape);

    const keyboardOpen = document.documentElement.dataset.keyboardOpen === 'true';
    let dock = keyboardOpen ? 'top' : 'bottom';
    if (!keyboardOpen && renderer?.height > 0) {
      const b = getObjectBounds(obj);
      const screenPt = viewport.worldToScreen(b.cx, b.cy);
      if (screenPt.y >= renderer.height * 0.55) {
        dock = 'top';
      }
    }
    editor.dataset.dock = dock;

    editor.placeholder = isShape
      ? 'Type label inside shape… (Esc to cancel, Ctrl+Enter to save)'
      : isFrame
        ? 'Frame label…'
        : isSticky
          ? 'Sticky note text…'
          : 'Text…';
    if (isSticky) {
      const normalizedFill = typeof obj.fillColor === 'string' ? obj.fillColor.trim().toLowerCase() : '';
      delete editor.dataset.strokeColor;
      if (INLINE_EDITOR_FILL_COLORS.has(normalizedFill)) {
        editor.dataset.fillColor = normalizedFill;
      } else {
        delete editor.dataset.fillColor;
      }
    } else if (isShape) {
      delete editor.dataset.fillColor;
      delete editor.dataset.strokeColor;
    } else {
      const normalizedStroke = typeof obj.strokeColor === 'string' ? obj.strokeColor.trim().toLowerCase() : '';
      delete editor.dataset.fillColor;
      if (INLINE_EDITOR_STROKE_COLORS.has(normalizedStroke)) {
        editor.dataset.strokeColor = normalizedStroke;
      } else {
        delete editor.dataset.strokeColor;
      }
    }
  }

  function previewTextEdit(nextText) {
    const editingId = appState.get('editingObjectId');
    if (!editingId) {
      return;
    }
    const obj = docStore.getObject(editingId);
    if (
      !obj ||
      (obj.type !== 'text' &&
        obj.type !== 'sticky' &&
        obj.type !== 'frame' &&
        obj.type !== 'rect' &&
        obj.type !== 'ellipse' &&
        obj.type !== 'diamond')
    ) {
      return;
    }
    const overrides = new Map();
    if (obj.type === 'frame') {
      overrides.set(editingId, { ...obj, label: nextText });
    } else {
      overrides.set(editingId, { ...obj, text: nextText });
    }
    renderer.setOverlay({ previewOverrides: overrides, selectedIds: [editingId] });
  }

  function beginTextEdit(objectId, isNew) {
    const obj = docStore.getObject(objectId);
    if (
      !obj ||
      (obj.type !== 'text' &&
        obj.type !== 'sticky' &&
        obj.type !== 'frame' &&
        obj.type !== 'rect' &&
        obj.type !== 'ellipse' &&
        obj.type !== 'diamond')
    ) {
      return;
    }
    if (obj.locked) {
      notifyObjectLockedBlocked();
      return;
    }

    editingIsNew = Boolean(isNew);
    editingInitialText = obj.type === 'frame' ? (obj.label || 'Section') : (obj.text || '');
    appState.update({ editingObjectId: objectId, exportMenuOpen: false });
    renderer.setOverlay({ hiddenObjectId: null, selectedIds: [objectId], previewOverrides: null });

    shell.inlineEditor.value = editingInitialText;
    shell.inlineEditor.hidden = false;
    positionInlineEditor();
    shell.inlineEditor.focus({ preventScroll: true });
    window.requestAnimationFrame(() => {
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
    renderer.setOverlay({ hiddenObjectId: null, previewOverrides: null });

    if (!obj || obj.locked) {
      return;
    }

    if (obj.type === 'frame') {
      const cleanLabel = nextText.trim().slice(0, 120) || 'Section';
      if (cleanLabel !== obj.label) {
        docStore.updateObject(editingId, { label: cleanLabel });
      }
      return;
    }

    if (obj.type === 'text' && nextText.trim() === '') {
      docStore.deleteObject(editingId);
      appState.update({ selectedIds: [] });
      renderer.setOverlay({ selectedIds: [] });
      return;
    }

    if (nextText !== (obj.text || '')) {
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
    renderer.setOverlay({ hiddenObjectId: null, previewOverrides: null });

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
    const unlockedIds = ids.filter((id) => {
      const obj = docStore.getObject(id);
      return obj && !obj.locked;
    });
    if (unlockedIds.length === 0) {
      notifyObjectLockedBlocked();
      return;
    }
    const deleted = docStore.deleteObjects(unlockedIds);
    if (deleted > 0) {
      const remaining = ids.filter((id) => !unlockedIds.includes(id));
      appState.update({ selectedIds: remaining });
      renderer.setOverlay({ selectedIds: remaining, hoveredObject: null });
    }
  }

  function applyStylePatch(patch) {
    appState.update(patch);
    const selectedIds = appState.get('selectedIds') || [];
    if (selectedIds.length === 0) {
      return;
    }

    const hasRoutingOnly =
      Object.prototype.hasOwnProperty.call(patch, 'connectorRouting') &&
      Object.keys(patch).length === 1;
    const entries = [];
    for (const id of selectedIds) {
      const obj = docStore.getObject(id);
      if (!obj || obj.locked) {
        continue;
      }
      if (hasRoutingOnly) {
        if (obj.type === 'line' || obj.type === 'arrow') {
          entries.push({ id, patch: { routing: patch.connectorRouting } });
        }
      } else {
        const nextPatch = { ...patch };
        if (Object.prototype.hasOwnProperty.call(nextPatch, 'connectorRouting')) {
          if (obj.type === 'line' || obj.type === 'arrow') {
            nextPatch.routing = nextPatch.connectorRouting;
          }
          delete nextPatch.connectorRouting;
        }
        if (Object.keys(nextPatch).length > 0) {
          entries.push({ id, patch: nextPatch });
        }
      }
    }
    if (entries.length > 0) {
      docStore.updateObjects(entries);
    }
  }

  function toggleLockSelectedObjects() {
    if (docStore.isReadOnly()) {
      notifyReadOnlyBlocked();
      return;
    }
    const selectedIds = appState.get('selectedIds') || [];
    const objs = selectedIds.map((id) => docStore.getObject(id)).filter(Boolean);
    if (objs.length === 0) {
      return;
    }
    const nextLocked = !objs.every((obj) => Boolean(obj.locked));
    const entries = objs.map((obj) => ({ id: obj.id, patch: { locked: nextLocked } }));
    docStore.updateObjects(entries);
    appState.update({ selectedIds: [...selectedIds] });
    renderer.requestRender();
    shell.sync();
    shell.showToast(nextLocked ? 'Object locked' : 'Object unlocked');
  }

  function groupSelectedObjects() {
    if (docStore.isReadOnly()) {
      notifyReadOnlyBlocked();
      return;
    }
    const selectedIds = appState.get('selectedIds') || [];
    const result = docStore.groupObjects(selectedIds);
    if (!result) {
      shell.showToast('Select 2 or more unlocked objects to group');
      return;
    }
    appState.update({ selectedIds: result.memberIds });
    renderer.setOverlay({ selectedIds: result.memberIds });
    shell.sync();
    shell.showToast(`Grouped ${result.memberIds.length} objects`);
  }

  function ungroupSelectedObjects() {
    if (docStore.isReadOnly()) {
      notifyReadOnlyBlocked();
      return;
    }
    const selectedIds = appState.get('selectedIds') || [];
    const count = docStore.ungroupObjects(selectedIds);
    if (count === 0) {
      return;
    }
    renderer.requestRender();
    shell.sync();
    shell.showToast(`Ungrouped ${count} object${count === 1 ? '' : 's'}`);
  }

  function duplicateSelectedObjects() {
    const selectedIds = appState.get('selectedIds') || [];
    if (selectedIds.length === 0) {
      return;
    }
    const clones = [];
    const offset = 20;
    const remappedGroupIds = new Map();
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
      if (orig.groupId) {
        if (!remappedGroupIds.has(orig.groupId)) {
          remappedGroupIds.set(orig.groupId, createId('grp'));
        }
        copy.groupId = remappedGroupIds.get(orig.groupId);
      }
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

  function moveSelectedLayer(direction) {
    if (docStore.isReadOnly()) {
      notifyReadOnlyBlocked();
      return;
    }
    const selectedIds = appState.get('selectedIds') || [];
    if (selectedIds.length === 0) {
      return;
    }
    const unlocked = selectedIds.filter((id) => {
      const obj = docStore.getObject(id);
      return obj && !obj.locked;
    });
    if (unlocked.length === 0) {
      notifyObjectLockedBlocked();
      return;
    }
    if (docStore.moveLayer(selectedIds, direction)) {
      renderer.requestRender();
      const labels = {
        front: 'Brought to front',
        forward: 'Brought forward',
        backward: 'Sent backward',
        back: 'Sent to back',
      };
      shell.showToast(labels[direction] || 'Updated layer order');
    }
  }

  function alignSelectedObjects(alignment) {
    if (docStore.isReadOnly()) {
      notifyReadOnlyBlocked();
      return;
    }
    const selectedIds = appState.get('selectedIds') || [];
    const res = computeAlignPatches(selectedIds, docStore.getAllObjects(), alignment);
    if (res.patches.length > 0) {
      docStore.updateObjects(res.patches);
      renderer.requestRender();
      shell.showToast(`Aligned ${alignment}`);
    } else if (res.lockedCount > 0 && res.movedCount === 0) {
      notifyObjectLockedBlocked();
    }
  }

  function distributeSelectedObjects(axis) {
    if (docStore.isReadOnly()) {
      notifyReadOnlyBlocked();
      return;
    }
    const selectedIds = appState.get('selectedIds') || [];
    const res = computeDistributePatches(selectedIds, docStore.getAllObjects(), axis);
    if (res.patches.length > 0) {
      docStore.updateObjects(res.patches);
      renderer.requestRender();
      shell.showToast(
        axis === 'horizontal' ? 'Distributed horizontally' : 'Distributed vertically',
      );
    } else if (res.lockedCount > 0 && res.movedCount === 0) {
      notifyObjectLockedBlocked();
    }
  }

  function zoomToFitObjects() {
    const objects = docStore.getAllObjects();
    if (objects.length === 0) {
      viewport.reset(renderer.width, renderer.height);
      appState.update({ zoom: viewport.zoom });
      handleUserViewportChanged();
      renderer.requestRender();
      return;
    }
    const bounds = getSelectionBounds(objects);
    if (!bounds) {
      return;
    }
    const padPx = 72;
    const availW = Math.max(120, (renderer.width || 800) - padPx * 2);
    const availH = Math.max(120, (renderer.height || 600) - padPx * 2);
    const rawZoom = Math.min(availW / Math.max(1, bounds.width), availH / Math.max(1, bounds.height));
    const nextZoom = clamp(rawZoom, MIN_ZOOM, 1.5);
    viewport.zoom = nextZoom;
    viewport.offsetX = renderer.width / 2 - bounds.cx * nextZoom;
    viewport.offsetY = renderer.height / 2 - bounds.cy * nextZoom;
    appState.update({ zoom: viewport.zoom });
    handleUserViewportChanged();
    renderer.requestRender();
  }

  async function pasteFromContextAction() {
    if (docStore.isReadOnly()) {
      notifyReadOnlyBlocked();
      return;
    }
    if (typeof navigator !== 'undefined' && navigator.clipboard?.read) {
      try {
        const items = await navigator.clipboard.read();
        for (const item of items) {
          const imageType = (item.types || []).find((t) => t.startsWith('image/'));
          if (imageType) {
            const blob = await item.getType(imageType);
            await importImageBlob(blob, appState.get('pointerWorld'));
            return;
          }
        }
        shell.showToast('No image found in clipboard');
        return;
      } catch {
        // Permission denied or unsupported — prompt keyboard paste
      }
    }
    shell.showToast('Press Ctrl+V (or Cmd+V) to paste from clipboard');
  }

  function broadcastLocalViewport({ immediate = false } = {}) {
    if (!collab || !renderer) {
      return;
    }
    const center = viewportToWorldCenter(viewport, renderer.width, renderer.height);
    collab.setLocalViewport(center, { immediate });
  }

  function handleUserViewportChanged() {
    shell?.closeContextMenu();
    followController?.handleUserInteraction();
    positionInlineEditor();
    broadcastLocalViewport();
  }

  shell = new WorkspaceShell({
    root,
    appState,
    docStore,
    callbacks: {
      onSelectTool(toolId) {
        if (docStore.isReadOnly() && toolId !== TOOLS.HAND && toolId !== TOOLS.SELECT && toolId !== TOOLS.LASER) {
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
        moveSelectedLayer(direction);
      },
      onToggleLockSelected() {
        toggleLockSelectedObjects();
      },
      onToggleCommandPalette(open) {
        const next = typeof open === 'boolean' ? open : !appState.get('commandPaletteOpen');
        if (next && appState.get('editingObjectId')) {
          commitTextEdit();
        }
        shell?.closeContextMenu();
        appState.update({
          commandPaletteOpen: next,
          templatesModalOpen: next ? false : appState.get('templatesModalOpen'),
          mermaidModalOpen: next ? false : appState.get('mermaidModalOpen'),
          boardsModalOpen: next ? false : appState.get('boardsModalOpen'),
          roomModalOpen: next ? false : appState.get('roomModalOpen'),
          shortcutsModalOpen: next ? false : appState.get('shortcutsModalOpen'),
          exportMenuOpen: false,
        });
      },
      onExecuteCommand(action) {
        if (!action || !action.type) {
          return;
        }
        switch (action.type) {
          case 'select-tool':
            shell.callbacks.onSelectTool(action.toolId);
            break;
          case 'align':
            alignSelectedObjects(action.alignment);
            break;
          case 'distribute':
            distributeSelectedObjects(action.axis);
            break;
          case 'layer':
            moveSelectedLayer(action.direction);
            break;
          case 'group':
            groupSelectedObjects();
            break;
          case 'ungroup':
            ungroupSelectedObjects();
            break;
          case 'duplicate':
            if (docStore.isReadOnly()) notifyReadOnlyBlocked();
            else duplicateSelectedObjects();
            break;
          case 'toggle-lock':
            toggleLockSelectedObjects();
            break;
          case 'delete':
            if (docStore.isReadOnly()) notifyReadOnlyBlocked();
            else deleteSelectedObjects();
            break;
          case 'undo':
            shell.callbacks.onUndo();
            break;
          case 'redo':
            shell.callbacks.onRedo();
            break;
          case 'paste':
            pasteFromContextAction();
            break;
          case 'select-all': {
            const allIds = docStore.getAllObjects().map((obj) => obj.id);
            appState.update({ selectedIds: allIds, activeTool: TOOLS.SELECT });
            renderer.setOverlay({ selectedIds: allIds });
            break;
          }
          case 'clear-selection':
            appState.update({ selectedIds: [] });
            renderer.setOverlay({ selectedIds: [] });
            break;
          case 'zoom-fit':
            zoomToFitObjects();
            break;
          case 'reset-zoom':
            shell.callbacks.onResetView();
            break;
          case 'zoom-step':
            shell.callbacks.onZoomStep(action.direction || 1);
            break;
          case 'toggle-theme':
            shell.callbacks.onToggleTheme();
            break;
          case 'toggle-minimap':
            shell.callbacks.onToggleMinimap();
            break;
          case 'toggle-inspector':
            shell.callbacks.onToggleInspector();
            break;
          case 'start-presentation':
            shell.callbacks.onStartPresentation();
            break;
          case 'open-shortcuts':
            shell.callbacks.onToggleShortcutsModal(true);
            break;
          case 'open-boards':
            shell.callbacks.onOpenBoardsModal();
            break;
          case 'open-room':
            shell.callbacks.onToggleRoomModal(true);
            break;
          case 'open-command-palette':
            shell.callbacks.onToggleCommandPalette(true);
            break;
          case 'copy-png':
            shell.callbacks.onCopyPng();
            break;
          case 'copy-svg':
            shell.callbacks.onCopySvg();
            break;
          case 'export-png':
            shell.callbacks.onExportPng();
            break;
          case 'export-svg':
            shell.callbacks.onExportSvg();
            break;
          case 'export-editable-svg':
            shell.callbacks.onExportEditableSvg();
            break;
          case 'export-json':
            shell.callbacks.onExportJson();
            break;
          case 'export-mermaid':
            shell.callbacks.onExportMermaid();
            break;
          case 'import-file':
            if (docStore.isReadOnly()) notifyReadOnlyBlocked();
            else shell.fileImportInput.click();
            break;
          case 'open-templates':
            shell.callbacks.onToggleTemplatesModal(true);
            break;
          case 'open-mermaid':
            shell.callbacks.onOpenMermaidModal(action.tab || 'import');
            break;
          case 'insert-template':
            shell.callbacks.onInsertTemplate(action.templateId);
            break;
          default:
            break;
        }
      },
      onToggleTemplatesModal(open) {
        if (open && docStore.isReadOnly()) {
          notifyReadOnlyBlocked();
          return;
        }
        appState.update({
          templatesModalOpen: Boolean(open),
          mermaidModalOpen: open ? false : appState.get('mermaidModalOpen'),
          boardsModalOpen: open ? false : appState.get('boardsModalOpen'),
          roomModalOpen: open ? false : appState.get('roomModalOpen'),
          shortcutsModalOpen: open ? false : appState.get('shortcutsModalOpen'),
          commandPaletteOpen: open ? false : appState.get('commandPaletteOpen'),
          exportMenuOpen: false,
        });
      },
      async onInsertTemplate(templateId) {
        if (docStore.isReadOnly()) {
          notifyReadOnlyBlocked();
          return;
        }
        try {
          const { instantiateTemplate } = await loadPresets();
          const rawCenter = viewport.screenToWorld(renderer.width / 2, renderer.height / 2);
          const center = resolveDiagramInsertCenter(rawCenter);
          const result = instantiateTemplate(templateId, {
            centerX: center.x,
            centerY: center.y,
          });
          if (!result || result.objects.length === 0) {
            shell.showToast('Unable to load selected template');
            return;
          }
          docStore.addObjects(result.objects);
          const nextIds = result.objects.map((obj) => obj.id);
          appState.update({
            templatesModalOpen: false,
            activeTool: TOOLS.SELECT,
            selectedIds: nextIds,
          });
          renderer.setOverlay({ selectedIds: nextIds, hoveredObject: null });
          renderer.requestRender();
          shell.showToast(`Inserted ${result.preset.title} template`);
        } catch {
          shell.showToast('Unable to load template module');
        }
      },
      async onLoadSampleArchitecture() {
        if (docStore.isReadOnly()) {
          notifyReadOnlyBlocked();
          return;
        }
        if (appState.get('editingObjectId')) {
          commitTextEdit();
        }
        try {
          const { createSampleArchitectureObjects } = await loadPresets();
          const objects = createSampleArchitectureObjects({ centerX: 0, centerY: 0 });
          if (!objects || objects.length === 0) {
            shell.showToast('Unable to load sample architecture');
            return;
          }
          docStore.addObjects(objects);
          appState.update({
            selectedIds: [],
            activeTool: TOOLS.SELECT,
            templatesModalOpen: false,
            exportMenuOpen: false,
          });
          renderer.setOverlay({ selectedIds: [], hoveredObject: null });
          zoomToFitObjects();
          renderer.requestRender();
          shell.canvas?.focus?.({ preventScroll: true });
          shell.showToast('Loaded sample architecture — Ctrl+Z to undo');
        } catch {
          shell.showToast('Unable to load sample architecture');
        }
      },
      onOpenMermaidModal(tab = 'import') {
        if (docStore.isReadOnly()) {
          notifyReadOnlyBlocked();
          return;
        }
        shell.setMermaidFeedback('', 'info');
        shell.setAiFeedback('', 'info');
        appState.update({
          mermaidModalOpen: true,
          mermaidModalTab: tab === 'ai' ? 'ai' : 'import',
          templatesModalOpen: false,
          boardsModalOpen: false,
          roomModalOpen: false,
          shortcutsModalOpen: false,
          exportMenuOpen: false,
        });
      },
      onSelectMermaidTab(tab) {
        appState.update({ mermaidModalTab: tab === 'ai' ? 'ai' : 'import' });
      },
      onCloseMermaidModal() {
        aiRequestSeq += 1;
        appState.update({ mermaidModalOpen: false, aiBusy: false });
      },
      async onImportMermaid(rawSyntax) {
        if (docStore.isReadOnly()) {
          notifyReadOnlyBlocked();
          return;
        }
        try {
          const { mermaidToBoardObjects } = await loadMermaidImporter();
          const rawCenter = viewport.screenToWorld(renderer.width / 2, renderer.height / 2);
          const center = resolveDiagramInsertCenter(rawCenter);
          const result = mermaidToBoardObjects(rawSyntax, {
            centerX: center.x,
            centerY: center.y,
          });
          if (!result || result.objects.length === 0) {
            shell.setMermaidFeedback(
              result?.warnings?.[0] || 'Could not parse Mermaid flowchart nodes.',
              'error',
            );
            return;
          }
          docStore.addObjects(result.objects);
          const nextIds = result.objects.map((obj) => obj.id);
          shell.setMermaidFeedback('', 'info');
          appState.update({
            mermaidModalOpen: false,
            activeTool: TOOLS.SELECT,
            selectedIds: nextIds,
          });
          renderer.setOverlay({ selectedIds: nextIds, hoveredObject: null });
          renderer.requestRender();
          shell.showToast(
            `Imported Mermaid diagram (${result.nodes.length} nodes, ${result.edges.length} edges)`,
          );
        } catch {
          shell.setMermaidFeedback('Unable to load Mermaid importer module.', 'error');
        }
      },
      async onGenerateDiagramWithAi(rawPrompt) {
        if (docStore.isReadOnly()) {
          notifyReadOnlyBlocked();
          return;
        }
        const prompt = String(rawPrompt || '').trim();
        if (!prompt) {
          shell.setAiFeedback('Please describe the diagram you want to generate.', 'error');
          return;
        }
        if (!roomApi.getHttpBaseUrl()) {
          shell.setAiFeedback(
            'AI generation requires a configured Cloudflare Worker URL (Room → Server URL). You can still paste Mermaid directly in the Import Mermaid tab.',
            'error',
          );
          return;
        }
        const reqSeq = ++aiRequestSeq;
        shell.setAiFeedback('Sending only your prompt to Cloudflare Workers AI…', 'info');
        appState.update({ aiBusy: true });
        try {
          const res = await roomApi.generateDiagram({ prompt });
          if (reqSeq !== aiRequestSeq || !appState.get('mermaidModalOpen')) {
            return;
          }
          if (!res?.mermaid) {
            throw new Error('The AI response did not include valid Mermaid syntax.');
          }
          shell.setMermaidInput(res.mermaid);
          shell.setAiFeedback('', 'info');
          shell.setMermaidFeedback('Generated Mermaid syntax — review or click Insert Diagram.', 'ok');
          appState.update({ mermaidModalTab: 'import' });
        } catch (error) {
          if (reqSeq !== aiRequestSeq) {
            return;
          }
          shell.setAiFeedback(
            error?.message ||
              'Unable to generate diagram right now. You can paste Mermaid syntax manually in the Import Mermaid tab.',
            'error',
          );
        } finally {
          if (reqSeq === aiRequestSeq) {
            appState.update({ aiBusy: false });
          }
        }
      },
      onGroupSelected() {
        groupSelectedObjects();
      },
      onUngroupSelected() {
        ungroupSelectedObjects();
      },
      onFollowPeer(peerId) {
        const peer = (collab?.getRemotePeers() || []).find((p) => p.peerId === peerId);
        if (!peer) {
          shell.showToast('Participant is no longer connected');
          return;
        }
        if (collab?.isLocalSpotlight()) {
          collab.setLocalSpotlight(false);
          appState.update({ isSpotlighting: false });
        }
        followController?.startFollowing(peer.peerId, {
          name: peer.name,
          viewport: peer.viewport || null,
          auto: false,
        });
        shell.showToast(`Following ${peer.name}`);
      },
      onStopFollowing() {
        followController?.stopFollowing('manual');
      },
      onToggleSpotlight(forceValue) {
        const current = Boolean(collab?.isLocalSpotlight());
        const next = typeof forceValue === 'boolean' ? forceValue : !current;
        if (next) {
          followController?.stopFollowing('spotlight');
          broadcastLocalViewport({ immediate: true });
        }
        collab?.setLocalSpotlight(next);
        appState.update({ isSpotlighting: next });
        shell.showToast(
          next
            ? 'Spotlight mode active — participants will follow your view'
            : 'Spotlight mode ended',
        );
      },
      onToggleMinimap() {
        const next = !appState.get('minimapOpen');
        appState.update({ minimapOpen: next });
        if (next) {
          window.requestAnimationFrame(() => minimap?.render());
        }
      },
      onInstallPwa() {
        if (deferredInstallPrompt) {
          deferredInstallPrompt.prompt();
          deferredInstallPrompt.userChoice
            .then((choice) => {
              if (choice?.outcome === 'accepted') {
                appState.update({ pwaInstallAvailable: false });
              }
              deferredInstallPrompt = null;
            })
            .catch(() => {
              deferredInstallPrompt = null;
            });
          return;
        }
        shell.showToast('On iPhone/iPad: tap Share → Add to Home Screen');
      },
      async onToggleE2ee() {
        if (docStore.isReadOnly()) {
          notifyReadOnlyBlocked();
          return;
        }
        if (docStore.isEncrypted()) {
          docStore.clearEncryptionKey();
          activeE2eeKey = '';
          persistRoomPointer(docStore.roomId, activeSecurityParams, '');
          appState.update({ isEncrypted: false, e2eeKeyFragment: '' });
          shell.showToast('Zero-Knowledge E2EE disabled for this room');
          return;
        }
        try {
          const newKey = await generateRoomE2eeKeyString();
          await docStore.setEncryptionKey(newKey);
          activeE2eeKey = newKey;
          persistRoomPointer(docStore.roomId, activeSecurityParams, newKey);
          appState.update({ isEncrypted: true, e2eeKeyFragment: newKey });
          shell.showToast('AES-256-GCM E2EE enabled — share the #k= link with collaborators');
        } catch {
          shell.showToast('Could not enable room encryption');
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
      onToggleTheme() {
        const nextTheme = appState.get('theme') === 'dark' ? 'light' : 'dark';
        setClientTheme(nextTheme, { persist: true, toast: true });
      },
      onSetExportBackground(mode) {
        const allowed = mode === 'grid' || mode === 'transparent' ? mode : 'solid';
        appState.update({ exportBackground: allowed });
      },
      onSetExportTheme(mode) {
        const allowed = mode === 'light' || mode === 'dark' ? mode : 'auto';
        appState.update({ exportTheme: allowed });
      },
      async onCopyPng() {
        appState.update({ exportMenuOpen: false });
        try {
          const { copyDocumentPngToClipboard } = await loadExporter();
          const background = appState.get('exportBackground') || 'solid';
          const theme = resolveEffectiveExportTheme();
          const selectedIds = appState.get('selectedIds') || [];
          const result = await copyDocumentPngToClipboard(docStore, {
            scale: 2,
            background,
            theme,
            selectedIds,
          });
          if (result?.empty) {
            shell.showToast('Board is empty — add something before copying');
            return;
          }
          shell.showToast(
            result?.selectionOnly ? 'Copied selected objects as PNG' : 'Copied PNG to clipboard',
          );
        } catch (err) {
          if (err?.name === 'NotAllowedError') {
            shell.showToast('Clipboard access blocked — allow permission or use Export PNG');
            return;
          }
          shell.showToast(err?.message || 'Could not copy PNG to clipboard');
        }
      },
      async onCopySvg() {
        appState.update({ exportMenuOpen: false });
        try {
          const { copyDocumentSvgToClipboard } = await loadExporter();
          const background = appState.get('exportBackground') || 'solid';
          const theme = resolveEffectiveExportTheme();
          const selectedIds = appState.get('selectedIds') || [];
          const result = await copyDocumentSvgToClipboard(docStore, {
            background,
            theme,
            selectedIds,
          });
          if (result?.empty) {
            shell.showToast('Board is empty — add something before copying');
            return;
          }
          shell.showToast(
            result?.selectionOnly ? 'Copied selected objects as SVG' : 'Copied SVG to clipboard',
          );
        } catch (err) {
          if (err?.name === 'NotAllowedError') {
            shell.showToast('Clipboard access blocked — allow permission or use Export SVG');
            return;
          }
          shell.showToast(err?.message || 'Could not copy SVG to clipboard');
        }
      },
      async onExportPng() {
        appState.update({ exportMenuOpen: false });
        try {
          const { downloadDocumentPng } = await loadExporter();
          const background = appState.get('exportBackground') || 'solid';
          const theme = resolveEffectiveExportTheme();
          const filename = await downloadDocumentPng(docStore, {
            scale: 2,
            background,
            theme,
            selectionOnly: false,
          });
          shell.showToast(`Exported ${filename}`);
        } catch {
          shell.showToast('Failed to export PNG');
        }
      },
      async onExportSvg() {
        appState.update({ exportMenuOpen: false });
        try {
          const { downloadDocumentSvg } = await loadExporter();
          const background = appState.get('exportBackground') || 'solid';
          const theme = resolveEffectiveExportTheme();
          const filename = downloadDocumentSvg(docStore, {
            background,
            theme,
            selectionOnly: false,
          });
          shell.showToast(`Exported ${filename}`);
        } catch {
          shell.showToast('Failed to export SVG');
        }
      },
      async onExportEditableSvg() {
        appState.update({ exportMenuOpen: false });
        try {
          const { downloadDocumentEditableSvg } = await loadExporter();
          const background = appState.get('exportBackground') || 'solid';
          const theme = resolveEffectiveExportTheme();
          const filename = downloadDocumentEditableSvg(docStore, {
            background,
            theme,
            selectionOnly: false,
          });
          shell.showToast(`Exported editable ${filename}`);
        } catch {
          shell.showToast('Failed to export editable .nym.svg');
        }
      },
      async onExportJson() {
        appState.update({ exportMenuOpen: false });
        try {
          const { downloadDocumentJson } = await loadExporter();
          downloadDocumentJson(docStore);
          shell.showToast('Exported board JSON');
        } catch {
          shell.showToast('Failed to export JSON');
        }
      },
      async onExportMermaid() {
        appState.update({ exportMenuOpen: false });
        try {
          const { exportDocumentToMermaid } = await loadExporter();
          const mermaid = exportDocumentToMermaid(docStore, { direction: 'LR' });
          if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(mermaid);
            shell.showToast('Copied Mermaid.js flowchart to clipboard');
          } else {
            const blob = new Blob([mermaid], { type: 'text/plain;charset=utf-8' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = 'diagram.mmd';
            document.body.appendChild(a);
            a.click();
            a.remove();
            URL.revokeObjectURL(url);
            shell.showToast('Downloaded Mermaid.js flowchart (.mmd)');
          }
        } catch {
          shell.showToast('Could not copy Mermaid.js syntax');
        }
      },
      onStartPresentation() {
        if (appState.get('editingObjectId')) {
          commitTextEdit();
        }
        const selected = appState.get('selectedIds') || [];
        const startFrame = selected.find((id) => docStore.getObject(id)?.type === 'frame') || null;
        appState.update({ exportMenuOpen: false, inspectorOpen: false, selectedIds: [] });
        const result = presentation?.start(startFrame);
        if (!result?.started) {
          shell.showToast(result?.reason || 'Add at least one Frame (F) to present slides.');
        }
      },
      onStopPresentation() {
        presentation?.stop({ restoreCamera: true });
        if (appState.get('activeTool') === TOOLS.LASER) {
          appState.update({ activeTool: docStore.isReadOnly() ? TOOLS.HAND : TOOLS.SELECT });
        }
      },
      onPresentationPrev() {
        presentation?.prev();
      },
      onPresentationNext() {
        presentation?.next();
      },
      onTogglePresentationLaser() {
        const nextTool =
          appState.get('activeTool') === TOOLS.LASER
            ? (docStore.isReadOnly() ? TOOLS.HAND : TOOLS.SELECT)
            : TOOLS.LASER;
        appState.update({ activeTool: nextTool });
        interactions?.syncSelectionOverlay();
      },
      onImportJsonFile(file) {
        appState.update({ exportMenuOpen: false });
        if (docStore.isReadOnly()) {
          notifyReadOnlyBlocked();
          return;
        }
        if (appState.get('editingObjectId')) {
          commitTextEdit();
        }
        Promise.all([file.text(), loadExcalidrawImporter()])
          .then(([raw, { importBoardFileIntoDocStore }]) => {
            const result = importBoardFileIntoDocStore(raw, docStore, {
              filename: file.name || '',
            });
            if (!result.valid) {
              shell.showToast(`Import failed: ${result.error}`);
              return;
            }
            appState.update({
              boardTitle: docStore.getTitle(result.title || DEFAULT_BOARD_TITLE),
              selectedIds: [],
              activeTool: TOOLS.SELECT,
            });
            renderer.setOverlay({ selectedIds: [], hoveredObject: null });
            zoomToFitObjects();
            if (result.source === 'excalidraw') {
              shell.showToast(
                `Imported ${result.count} element${result.count === 1 ? '' : 's'} from Excalidraw`,
              );
            } else if (result.source === 'nym-svg') {
              shell.showToast(
                `Imported ${result.count} editable object${result.count === 1 ? '' : 's'} from .nym.svg`,
              );
            } else {
              shell.showToast(`Imported ${result.count} object${result.count === 1 ? '' : 's'}`);
            }
          })
          .catch(() => shell.showToast('Could not read imported file'));
      },
      onToggleRoomModal(open) {
        appState.update({
          roomModalOpen: Boolean(open),
          boardsModalOpen: open ? false : appState.get('boardsModalOpen'),
          templatesModalOpen: open ? false : appState.get('templatesModalOpen'),
          mermaidModalOpen: open ? false : appState.get('mermaidModalOpen'),
          shortcutsModalOpen: open ? false : appState.get('shortcutsModalOpen'),
          exportMenuOpen: false,
        });
      },
      onToggleShortcutsModal(open) {
        const next = typeof open === 'boolean' ? open : !appState.get('shortcutsModalOpen');
        appState.update({
          shortcutsModalOpen: next,
          boardsModalOpen: next ? false : appState.get('boardsModalOpen'),
          templatesModalOpen: next ? false : appState.get('templatesModalOpen'),
          mermaidModalOpen: next ? false : appState.get('mermaidModalOpen'),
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
          templatesModalOpen: false,
          mermaidModalOpen: false,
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
          const result = await persistence.retrySave();
          await refreshBoardsList();
          if (result?.unavailable || result?.temporaryMemory) {
            shell.showToast('Storage still unavailable — running in temporary memory. Export JSON to back up.');
          } else {
            shell.showToast('Saved locally');
          }
        } catch {
          shell.showToast(
            formatStorageErrorMessage(appState.get('saveError')) || 'Save failed — export JSON to back up',
          );
        }
      },
      onCopyRoomLink() {
        const keyPart = activeE2eeKey ? `&k=${encodeURIComponent(activeE2eeKey)}` : '';
        const url = `${window.location.origin}${window.location.pathname}#room=${encodeURIComponent(appState.get('roomId'))}${keyPart}`;
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          navigator.clipboard
            .writeText(url)
            .then(() => shell.showToast(activeE2eeKey ? 'Encrypted room link (#k=) copied' : 'Room invite link copied'))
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
        activeSecurityParams = withConfiguredPin({ role: 'editor' });
        activeE2eeKey = '';
        appState.update({ role: 'editor', isLockedDown: false, isReadOnly: false });
        await activateBoard(roomId, { flushCurrent: true, createIfMissing: true });
        appState.update({ roomModalOpen: false });
        shell.showToast(`Joined room ${roomId}`);
      },
      async onCreateNewRoom() {
        const nextId = createRoomId();
        activeSecurityParams = withConfiguredPin({ role: 'editor' });
        activeE2eeKey = '';
        appState.update({ role: 'editor', isLockedDown: false, isReadOnly: false });
        await activateBoard(nextId, { flushCurrent: true, createIfMissing: true });
        shell.showToast(`Created room ${nextId}`);
      },
      async onLeaveRoom() {
        const nextId = createRoomId();
        activeSecurityParams = withConfiguredPin({ role: 'editor' });
        activeE2eeKey = '';
        appState.update({ role: 'editor', isLockedDown: false, isReadOnly: false });
        await activateBoard(nextId, { flushCurrent: true, createIfMissing: true });
        appState.update({ roomModalOpen: false });
        shell.showToast('Left room and opened a new local board');
      },
      onJoinRoomInput(rawInput) {
        const parsed = parseInviteInput(rawInput);
        if (!parsed.valid) {
          return parsed.reason;
        }
        activeSecurityParams = withConfiguredPin(parsed.securityParams);
        activeE2eeKey = parsed.e2eeKey || '';
        const nextReadOnly = parsed.role === 'viewer';
        appState.update({
          role: parsed.role,
          isLockedDown: false,
          isReadOnly: nextReadOnly,
          activeTool: nextReadOnly ? TOOLS.HAND : TOOLS.SELECT,
          roomModalOpen: false,
        });
        activateBoard(parsed.roomId, { flushCurrent: true, createIfMissing: true })
          .then(() => {
            shell.showToast(`Joined room ${parsed.roomId}${parsed.securityParams.invite ? ' with signed invite' : ''}`);
          })
          .catch(() => shell.showToast('Failed to join room'));
        return null;
      },
      async onTrustNewServerKey() {
        const pendingKey = appState.get('pendingServerPublicKey') || '';
        const res = collab?.trustNewServerKeyAndReconnect?.(pendingKey);
        if (!res?.valid) {
          shell.showToast(res?.reason || 'Unable to trust the new server key.');
          return;
        }
        appState.update({
          collabError: null,
          serverKeyMismatch: false,
          serverKeyMismatchCanOverride: false,
          pendingServerPublicKey: '',
        });
        await refreshSecurityMetadata(docStore.roomId);
        shell.showToast('Trusted new server key and reconnecting…');
      },
      async onRegisterHost() {
        const roomId = docStore.roomId;
        appState.update({ hostBusy: true, hostFeedback: 'Registering room host key…', hostFeedbackTone: 'info' });
        try {
          let keypair = await hostKeyStore.getHostKeypair(roomId);
          let isNewKeypair = false;
          if (!keypair) {
            keypair = await generateHostKeypair(false);
            isNewKeypair = true;
          }
          if (!keypair) {
            throw new Error('Web Crypto API is unavailable in this browser.');
          }
          const res = await roomApi.registerRoom({
            roomId,
            title: docStore.getTitle(DEFAULT_BOARD_TITLE),
            hostKeypair: keypair,
          });
          if (isNewKeypair) {
            await hostKeyStore.saveHostKeypair(roomId, keypair);
          }
          await syncServerPublicKey(roomId).catch(() => {});
          const registeredEpoch = res.epoch || 1;
          activeSecurityParams = withConfiguredPin({
            role: 'editor',
            epoch: registeredEpoch,
          });
          persistRoomPointer(roomId, activeSecurityParams, activeE2eeKey);
          collab?.setSecurityParams(activeSecurityParams);
          collab?.setHostKeypair(keypair, { connect: true });
          const fp = await sha256ShortFingerprint(res.hostPublicKey);
          appState.update({
            hostBusy: false,
            hostKeyRegistered: true,
            hostKeyFingerprint: fp,
            epoch: registeredEpoch,
            hostFeedback: 'Room registered & live signaling connecting. You can now issue single-use signed invites.',
            hostFeedbackTone: 'info',
          });
          shell.showToast('Room registered with ECDSA P-256 host key');
        } catch (err) {
          appState.update({
            hostBusy: false,
            hostFeedback: err?.message || 'Failed to register room host key.',
            hostFeedbackTone: 'error',
          });
        }
      },
      async onGenerateSignedInvite({ role, ttlSeconds }) {
        const roomId = docStore.roomId;
        appState.update({ hostBusy: true, hostFeedback: 'Signing invite token…', hostFeedbackTone: 'info' });
        try {
          const keypair = await hostKeyStore.getHostKeypair(roomId);
          if (!keypair) {
            throw new Error('Register this room as Host first.');
          }
          const res = await roomApi.issueInvite({
            roomId,
            hostKeypair: keypair,
            epoch: collab?.security?.getCurrentEpoch?.() || appState.get('epoch') || 1,
            role,
            ttlSeconds,
          });
          const link = buildSignedInviteLink({
            origin: window.location.origin,
            pathname: window.location.pathname,
            roomId,
            role: res.invite?.role || role,
            inviteToken: res.inviteToken,
            epoch: res.invite?.epoch || appState.get('epoch') || 1,
            e2eeKey: activeE2eeKey,
          });
          appState.update({
            hostBusy: false,
            generatedInviteLink: link,
            hostFeedback: `Single-use ${res.invite?.role || role} invite generated (expires in ${Math.round(ttlSeconds / 3600)}h).`,
            hostFeedbackTone: 'info',
          });
          shell.showToast('Signed invite link generated');
        } catch (err) {
          appState.update({
            hostBusy: false,
            hostFeedback: err?.message || 'Failed to generate signed invite.',
            hostFeedbackTone: 'error',
          });
        }
      },
      onCopySignedInvite() {
        const link = appState.get('generatedInviteLink');
        if (!link) {
          return;
        }
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          navigator.clipboard
            .writeText(link)
            .then(() => shell.showToast('Signed invite link copied'))
            .catch(() => shell.showToast('Select and copy the signed invite link manually'));
        } else {
          shell.showToast('Select and copy the signed invite link manually');
        }
      },
      async onRevokeEpoch() {
        const roomId = docStore.roomId;
        appState.update({ hostBusy: true, hostFeedback: 'Revoking current epoch…', hostFeedbackTone: 'info' });
        try {
          const keypair = await hostKeyStore.getHostKeypair(roomId);
          if (!keypair) {
            throw new Error('Register this room as Host first.');
          }
          const res = await roomApi.revokeEpoch({
            roomId,
            hostKeypair: keypair,
            epoch: collab?.security?.getCurrentEpoch?.() || appState.get('epoch') || 1,
          });
          const nextEpoch = res.newEpoch || (appState.get('epoch') || 1) + 1;
          activeSecurityParams = withConfiguredPin({
            role: appState.get('role') || 'editor',
            epoch: nextEpoch,
          });
          collab?.setSecurityParams(activeSecurityParams, { reconnect: true });
          appState.update({
            hostBusy: false,
            epoch: nextEpoch,
            generatedInviteLink: '',
            hostFeedback: `Epoch revoked. All prior invites invalidated (new epoch: ${nextEpoch}).`,
            hostFeedbackTone: 'info',
          });
          shell.showToast(`Epoch rotated to ${nextEpoch}`);
        } catch (err) {
          appState.update({
            hostBusy: false,
            hostFeedback: err?.message || 'Failed to revoke epoch.',
            hostFeedbackTone: 'error',
          });
        }
      },
      async onToggleLockdown() {
        const roomId = docStore.roomId;
        const currentlyLocked = Boolean(appState.get('isLockedDown'));
        appState.update({
          hostBusy: true,
          hostFeedback: currentlyLocked ? 'Lifting room lockdown…' : 'Locking room to read-only…',
          hostFeedbackTone: 'info',
        });
        try {
          const keypair = await hostKeyStore.getHostKeypair(roomId);
          if (!keypair) {
            throw new Error('Register this room as Host first.');
          }
          const epoch = collab?.security?.getCurrentEpoch?.() || appState.get('epoch') || 1;
          if (currentlyLocked) {
            const res = await roomApi.triggerUnlock({ roomId, hostKeypair: keypair, epoch });
            if (res.unlock) {
              await collab?.security?.verifyAndClearLockdown(res.unlock);
            }
            const nextEpoch = res.newEpoch || epoch + 1;
            activeSecurityParams = withConfiguredPin({
              role: appState.get('role') || 'editor',
              epoch: nextEpoch,
            });
            collab?.setSecurityParams(activeSecurityParams, {
              reconnect: collab?.getStatus?.()?.mode !== 'connected',
            });
            appState.update({
              hostBusy: false,
              isLockedDown: false,
              isReadOnly: appState.get('role') === 'viewer',
              epoch: nextEpoch,
              hostFeedback: 'Room unlocked (epoch incremented).',
              hostFeedbackTone: 'info',
            });
            shell.showToast('Room unlocked');
          } else {
            const res = await roomApi.triggerLockdown({ roomId, hostKeypair: keypair, epoch });
            if (res.lockdown) {
              await collab?.security?.verifyAndApplyLockdown(res.lockdown);
            }
            appState.update({
              hostBusy: false,
              isLockedDown: true,
              isReadOnly: true,
              hostFeedback: 'Room locked in read-only mode.',
              hostFeedbackTone: 'info',
            });
            shell.showToast('Room locked down');
          }
        } catch (err) {
          appState.update({
            hostBusy: false,
            hostFeedback: err?.message || 'Lockdown action failed.',
            hostFeedbackTone: 'error',
          });
        }
      },
      async onTransferOwnership(targetPublicKey) {
        const roomId = docStore.roomId;
        if (!targetPublicKey) {
          appState.update({
            hostFeedback: 'Paste the target host ECDSA P-256 SPKI public key first.',
            hostFeedbackTone: 'error',
          });
          return;
        }
        appState.update({ hostBusy: true, hostFeedback: 'Transferring room ownership…', hostFeedbackTone: 'info' });
        try {
          const keypair = await hostKeyStore.getHostKeypair(roomId);
          if (!keypair) {
            throw new Error('Register this room as Host first.');
          }
          const res = await roomApi.transferOwnership({
            roomId,
            hostKeypair: keypair,
            epoch: collab?.security?.getCurrentEpoch?.() || appState.get('epoch') || 1,
            targetHostPublicKey: targetPublicKey,
          });
          await hostKeyStore.deleteHostKeypair(roomId).catch(() => {});
          collab?.setHostKeypair(null, { connect: false });
          appState.update({
            hostBusy: false,
            hostKeyRegistered: false,
            hostKeyFingerprint: 'Transferred',
            generatedInviteLink: '',
            epoch: res.newEpoch || (appState.get('epoch') || 1) + 1,
            hostFeedback: 'Ownership transferred and prior sessions purged.',
            hostFeedbackTone: 'info',
          });
          shell.showToast('Room ownership transferred');
        } catch (err) {
          appState.update({
            hostBusy: false,
            hostFeedback: err?.message || 'Ownership transfer failed.',
            hostFeedbackTone: 'error',
          });
        }
      },
      onUpdateSignalingUrl(rawUrl) {
        const result = saveRuntimeSignalingUrl(rawUrl);
        if (!result.valid) {
          return result.reason;
        }
        const nextConfig = getSignalingConfig({ signalingUrl: result.url });
        roomApi.setSignalingUrl(nextConfig.signalingUrl);
        collab?.updateSignalingConfig(nextConfig);
        syncServerPublicKey(docStore.roomId).catch(() => {});
        shell.showToast(getSignalingUrlUpdateMessage(result.url, nextConfig));
        return null;
      },
      onTextEditInput(nextText) {
        previewTextEdit(nextText);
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
          handleUserViewportChanged();
          renderer.requestRender();
        }
      },
      onResetView() {
        viewport.reset(renderer.width, renderer.height);
        appState.update({ zoom: viewport.zoom });
        handleUserViewportChanged();
        renderer.requestRender();
      },
    },
  });

  renderer = new CanvasRenderer({
    canvas: shell.canvas,
    overlayCanvas: shell.cursorCanvas,
    viewport,
    docStore,
    theme: initialTheme,
    onRender: () => minimap?.render(),
  });
  minimap = new MinimapRenderer({
    canvas: shell.minimapCanvas,
    viewport,
    docStore,
    theme: initialTheme,
    getStageSize: () => ({ width: renderer.width, height: renderer.height }),
    onNavigate: () => {
      handleUserViewportChanged();
      renderer.requestRender();
    },
  });
  followController = new FollowController({
    viewport,
    getStageSize: () => ({ width: renderer.width, height: renderer.height }),
    onApplyViewport() {
      appState.update({ zoom: viewport.zoom });
      positionInlineEditor();
      renderer.requestRender();
    },
    onStateChange({ peerId, peerName, reason }) {
      appState.update({
        followingPeerId: peerId,
        followingPeerName: peerName || '',
      });
      renderer?.setOverlay({
        isFollowing: Boolean(peerId),
        alignmentGuides: [],
        quickCreateHovered: null,
      });
      interactions?.syncSelectionOverlay?.();
      if (reason === 'peer-left') {
        shell.showToast('Stopped following — participant left the room');
      }
    },
  });
  presentation = new PresentationController({
    viewport,
    renderer,
    getDocStore: () => docStore,
    onStateChange(pState) {
      appState.update({
        isPresenting: pState.active,
        slideIndex: pState.index,
        slideTotal: pState.total,
        slideLabel: pState.label,
        zoom: viewport.zoom,
      });
      if (pState.active) {
        broadcastLocalViewport({ immediate: true });
      }
    },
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
        handleUserViewportChanged();
      },
      onPointerWorldMove(worldPt) {
        const isLaser = appState.get('activeTool') === TOOLS.LASER;
        collab?.setLocalCursor(worldPt, { laser: isLaser });
      },
      onLaserPoint(worldPt) {
        renderer.pushLaserPoint('local', worldPt, '#ef4444');
        collab?.setLocalCursor(worldPt, { laser: true });
      },
      onPointerLeave() {
        collab?.clearLocalCursor();
      },
      onReadOnlyBlocked() {
        notifyReadOnlyBlocked();
      },
      onObjectLockedBlocked() {
        notifyObjectLockedBlocked();
      },
      onRequestImageImport(worldPt) {
        if (docStore.isReadOnly()) {
          notifyReadOnlyBlocked();
          return;
        }
        pendingImageWorldPt = worldPt;
        shell.imageImportInput.click();
      },
      isContextMenuOpen() {
        return Boolean(shell.contextMenu?.isOpen());
      },
      onDismissContextMenu() {
        shell.closeContextMenu();
      },
      onContextMenu({ clientX, clientY }) {
        appState.update({ exportMenuOpen: false });
        shell.openContextMenu({ clientX, clientY });
      },
    },
  });

  collab = new CollabSession({
    docStore,
    assetStore: persistence,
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
        authRequired: Boolean(status.authRequired),
        hasTurnServer: status.hasTurnServer,
        iceTransportType: status.iceTransportType || 'idle',
        iceDiagnostics: status.iceDiagnostics || null,
        webrtcPeerCount: status.webrtcPeerCount,
        peerCapState: status.peerGuardrail?.state || 'ok',
        peerCapCount: status.peerGuardrail?.activePeerCount || 0,
        peerCapMax: status.peerGuardrail?.maxPeers || 15,
        participantCount: status.participantCount,
        participants: status.participants,
        role: status.role || 'editor',
        epoch: status.epoch || 1,
        isLockedDown: Boolean(status.isLockedDown),
        isReadOnly: nextReadOnly,
        isSpotlighting: Boolean(status.isSpotlighting),
        serverKeyMismatch: Boolean(status.serverKeyMismatch),
        serverKeyMismatchCanOverride: Boolean(status.serverKeyMismatchCanOverride),
        pendingServerPublicKey: status.pendingServerPublicKey || '',
        collabError: status.lastError,
      });
      refreshSecurityMetadata(docStore.roomId).catch(() => {});
    },
    onPeerCapEvent(ev) {
      const now = Date.now();
      if (now - lastPeerCapToastAt < 6000) {
        return;
      }
      lastPeerCapToastAt = now;
      const activeCount = ev.activePeers ?? ev.activePeerCount ?? 0;
      if (ev.type === 'peer-cap-reached') {
        shell.showToast(
          `Room reached ${ev.maxPeers}-peer WebRTC cap to keep connections fast`,
        );
      } else if (ev.type === 'peer-soft-warning') {
        shell.showToast(
          `Large room (${activeCount}/${ev.maxPeers} peers) — WebRTC caps at ${ev.maxPeers} peers`,
        );
      }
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
      } else if (ev.type === 'e2ee-decrypt-failed' || ev.type === 'e2ee-plaintext-rejected') {
        shell.showToast(ev.reason || 'Blocked unreadable encrypted update');
      }
    },
    onAwarenessChange(snapshot) {
      renderer.setOverlay({ remoteCursors: snapshot.remotePeers });
      for (const peer of snapshot.remotePeers || []) {
        if (peer?.laser && peer?.cursor) {
          renderer.pushLaserPoint(peer.peerId, peer.cursor, '#ef4444');
        }
      }
      followController?.updateRemotePeers(snapshot.remotePeers || []);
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

  syncServerPublicKey(initialRoomId).catch(() => {});

  // Initialize IndexedDB persistence & recover last valid board
  persistence.initialize().then(async (ready) => {
    if (!ready) {
      persistence.attachDocStore(docStore);
      const existingHost = await hostKeyStore.getHostKeypair(initialRoomId).catch(() => null);
      if (existingHost) {
        collab?.setHostKeypair(existingHost, { connect: !activeSecurityParams?.invite });
      }
      await refreshSecurityMetadata(initialRoomId);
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
      const imageBytes = base64ToUint8(prepared.imageData);
      const stored = await persistence.putAsset({
        bytes: imageBytes,
        mimeType: prepared.mimeType,
      });
      await imageCache.storeAssetBytes(stored.hash, prepared.mimeType, imageBytes);

      const center = worldPt || viewport.screenToWorld(renderer.width / 2, renderer.height / 2);
      const imageObj = createBoardObject(OBJECT_TYPES.IMAGE, {
        x: center.x - prepared.width / 2,
        y: center.y - prepared.height / 2,
        width: prepared.width,
        height: prepared.height,
        mimeType: prepared.mimeType,
        assetHash: stored.hash,
        assetByteLength: stored.byteLength,
        naturalWidth: prepared.naturalWidth,
        naturalHeight: prepared.naturalHeight,
      });
      docStore.addObject(imageObj);
      appState.update({ selectedIds: [imageObj.id], activeTool: TOOLS.SELECT });
      interactions.syncSelectionOverlay();
      shell.showToast(stored.deduplicated ? 'Reused existing image from local store' : 'Image added to board');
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
    if (!docStore.isReadOnly()) {
      shell.canvasStage.dataset.dropActive = 'true';
    }
  };
  const handleDragLeave = (event) => {
    if (event.target === shell.canvasStage || !shell.canvasStage.contains(event.relatedTarget)) {
      delete shell.canvasStage.dataset.dropActive;
    }
  };
  const isBoardDiagramFile = (file) => {
    if (!file) return false;
    const name = String(file.name || '').toLowerCase();
    const type = String(file.type || '').toLowerCase();
    return (
      name.endsWith('.nym.svg') ||
      name.endsWith('.svg') ||
      name.endsWith('.excalidraw') ||
      name.endsWith('.json') ||
      type === 'image/svg+xml' ||
      type === 'application/json'
    );
  };
  const handleDrop = (event) => {
    delete shell.canvasStage.dataset.dropActive;
    const files = Array.from(event.dataTransfer?.files || []);
    if (files.length === 0) {
      return;
    }
    if (docStore.isReadOnly()) {
      event.preventDefault();
      notifyReadOnlyBlocked();
      return;
    }
    const boardFile = files.find((f) => isBoardDiagramFile(f));
    if (boardFile) {
      event.preventDefault();
      shell.callbacks.onImportJsonFile(boardFile);
      return;
    }
    const imageFile = files.find(
      (f) => f.type.startsWith('image/') && f.type !== 'image/svg+xml',
    );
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

  const handleGlobalClick = (event) => {
    if (appState.get('exportMenuOpen')) {
      appState.update({ exportMenuOpen: false });
    }
    if (shell.contextMenu?.isOpen() && !shell.contextMenu.root.contains(event.target)) {
      shell.closeContextMenu();
    }
  };
  const handleGlobalPointerDown = (event) => {
    if (shell.contextMenu?.isOpen() && !shell.contextMenu.root.contains(event.target) && event.button !== 2) {
      shell.closeContextMenu();
    }
  };
  window.addEventListener('click', handleGlobalClick);
  window.addEventListener('pointerdown', handleGlobalPointerDown);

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
    activeSecurityParams = withConfiguredPin(nextHash.securityParams);
    activeE2eeKey = nextHash.e2eeKey || '';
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
    } else {
      collab?.setSecurityParams(activeSecurityParams);
      if (activeE2eeKey) {
        const seq = ++e2eeRotateSeq;
        const targetStore = docStore;
        const targetKey = activeE2eeKey;
        targetStore.setEncryptionKey(targetKey).then(() => {
          if (seq !== e2eeRotateSeq || docStore !== targetStore) {
            return;
          }
          appState.update({ isEncrypted: true, e2eeKeyFragment: targetKey });
        }).catch(() => {});
      } else if (docStore.isEncrypted()) {
        e2eeRotateSeq += 1;
        docStore.clearEncryptionKey();
        appState.update({ isEncrypted: false, e2eeKeyFragment: '' });
      }
    }
  };
  window.addEventListener('hashchange', handleHashChange);

  // Offline-first status & automatic flush + signaling reconnect on network recovery
  const updateOnlineStatus = () => {
    const offline = navigator.onLine === false;
    appState.update({ isOffline: offline });
    if (offline) {
      shell.showToast('You are offline — edits are saved locally and sync on reconnect');
    } else {
      persistence.flush().catch(() => {});
      collab?.reconnectNow?.();
    }
  };
  appState.update({ isOffline: navigator.onLine === false });
  window.addEventListener('online', updateOnlineStatus);
  window.addEventListener('offline', updateOnlineStatus);

  // Mobile virtual keyboard detection without inline styles (drives CSS [data-keyboard-open="true"])
  const syncVisualViewport = () => {
    const vv = window.visualViewport;
    if (!vv) {
      delete document.documentElement.dataset.keyboardOpen;
      return;
    }
    const baseHeight = Math.max(window.innerHeight || 0, document.documentElement.clientHeight || 0);
    const keyboardOpen = baseHeight > 0 && vv.height < baseHeight * 0.78;
    if (keyboardOpen) {
      document.documentElement.dataset.keyboardOpen = 'true';
      if (appState.get('editingObjectId')) {
        positionInlineEditor();
      } else {
        const active = document.activeElement;
        if (active && isEditableTarget(active) && typeof active.scrollIntoView === 'function') {
          active.scrollIntoView({ block: 'nearest' });
        }
      }
    } else {
      delete document.documentElement.dataset.keyboardOpen;
      if (appState.get('editingObjectId')) {
        positionInlineEditor();
      }
    }
  };
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', syncVisualViewport);
    window.visualViewport.addEventListener('scroll', syncVisualViewport);
  }

  // Follow OS prefers-color-scheme updates only when user has not explicitly picked a theme
  const colorSchemeQuery =
    typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)')
      : null;
  const handleSystemThemeChange = (event) => {
    if (getStoredThemePreference() !== null) {
      return;
    }
    setClientTheme(event?.matches ? 'dark' : 'light', { persist: false, toast: false });
  };
  if (colorSchemeQuery?.addEventListener) {
    colorSchemeQuery.addEventListener('change', handleSystemThemeChange);
  } else if (colorSchemeQuery?.addListener) {
    colorSchemeQuery.addListener(handleSystemThemeChange);
  }

  // PWA Install Prompt (Chromium) + standalone detection
  const isStandalone =
    window.matchMedia?.('(display-mode: standalone)')?.matches ||
    window.navigator.standalone === true;
  const handleBeforeInstallPrompt = (event) => {
    event.preventDefault();
    if (isStandalone) return;
    deferredInstallPrompt = event;
    appState.update({ pwaInstallAvailable: true });
  };
  const handleAppInstalled = () => {
    deferredInstallPrompt = null;
    appState.update({ pwaInstallAvailable: false });
    shell.showToast('NYM Board installed');
  };
  window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
  window.addEventListener('appinstalled', handleAppInstalled);

  // Register CSP-safe Service Worker in production builds for offline-first app shell caching
  let swRegistration = null;
  let handleSwControllerChange = null;
  let handleSwVisibilityUpdate = null;
  if (
    typeof navigator !== 'undefined' &&
    'serviceWorker' in navigator &&
    typeof import.meta !== 'undefined' &&
    import.meta.env?.PROD
  ) {
    const hadController = Boolean(navigator.serviceWorker.controller);
    let swReloadTriggered = false;
    handleSwControllerChange = () => {
      if (!hadController || swReloadTriggered) {
        return;
      }
      swReloadTriggered = true;
      shell?.showToast('Update available — reloading latest version…');
      persistence
        .flush()
        .catch(() => {})
        .finally(() => {
          window.location.reload();
        });
    };
    navigator.serviceWorker.addEventListener('controllerchange', handleSwControllerChange);

    handleSwVisibilityUpdate = () => {
      if (document.visibilityState === 'visible') {
        swRegistration?.update?.().catch(() => {});
      }
    };
    document.addEventListener('visibilitychange', handleSwVisibilityUpdate);

    navigator.serviceWorker
      .register('./sw.js', { scope: './', updateViaCache: 'none' })
      .then((reg) => {
        swRegistration = reg;
        if (reg.waiting) {
          reg.waiting.postMessage({ type: 'SKIP_WAITING' });
        }
        reg.update?.().catch(() => {});
      })
      .catch(() => {});
  }

  function isEditableTarget(target) {
    if (!target || !(target instanceof HTMLElement)) {
      return false;
    }
    return target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable;
  }

  function hasOpenOverlay() {
    return Boolean(
      shell.contextMenu?.isOpen() ||
        appState.get('commandPaletteOpen') ||
        appState.get('boardsModalOpen') ||
        appState.get('templatesModalOpen') ||
        appState.get('mermaidModalOpen') ||
        appState.get('shortcutsModalOpen') ||
        appState.get('roomModalOpen'),
    );
  }

  // Keyboard Navigation & Shortcuts
  const handleWindowKeyDown = (event) => {
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      if (appState.get('editingObjectId')) {
        commitTextEdit();
      }
      shell.callbacks.onToggleCommandPalette(!appState.get('commandPaletteOpen'));
      return;
    }

    if (event.key === 'Escape') {
      if (shell.contextMenu?.isOpen()) {
        event.preventDefault();
        shell.closeContextMenu();
        shell.canvas?.focus?.({ preventScroll: true });
        return;
      }
      if (appState.get('commandPaletteOpen')) {
        event.preventDefault();
        appState.update({ commandPaletteOpen: false });
        return;
      }
      if (appState.get('exportMenuOpen')) {
        event.preventDefault();
        appState.update({ exportMenuOpen: false });
        return;
      }
      if (appState.get('boardsModalOpen')) {
        event.preventDefault();
        appState.update({ boardsModalOpen: false });
        return;
      }
      if (appState.get('templatesModalOpen')) {
        event.preventDefault();
        appState.update({ templatesModalOpen: false });
        return;
      }
      if (appState.get('mermaidModalOpen')) {
        event.preventDefault();
        appState.update({ mermaidModalOpen: false });
        return;
      }
      if (appState.get('shortcutsModalOpen')) {
        event.preventDefault();
        appState.update({ shortcutsModalOpen: false });
        return;
      }
      if (appState.get('roomModalOpen')) {
        event.preventDefault();
        appState.update({ roomModalOpen: false });
        return;
      }
      if (presentation?.isActive() && !isEditableTarget(event.target)) {
        event.preventDefault();
        presentation.stop({ restoreCamera: true });
        return;
      }
      if (!isEditableTarget(event.target) && (appState.get('selectedIds') || []).length > 0) {
        appState.update({ selectedIds: [] });
        renderer.setOverlay({ selectedIds: [] });
        return;
      }
    }

    if (hasOpenOverlay() || isEditableTarget(event.target)) {
      return;
    }

    if (event.key === 'F5') {
      event.preventDefault();
      if (presentation?.isActive()) {
        presentation.stop({ restoreCamera: true });
      } else {
        const result = presentation?.start();
        if (!result?.started) {
          shell.showToast(result?.reason || 'Add at least one Frame (F) to present slides.');
        }
      }
      return;
    }

    if (presentation?.isActive()) {
      if (event.key === 'ArrowRight' || event.key === 'PageDown' || event.code === 'Space') {
        event.preventDefault();
        presentation.next();
        return;
      }
      if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
        event.preventDefault();
        presentation.prev();
        return;
      }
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

    if (event.key === 'Enter' && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const selectedIds = appState.get('selectedIds') || [];
      if (selectedIds.length === 1 && !docStore.isReadOnly()) {
        const obj = docStore.getObject(selectedIds[0]);
        if (
          obj &&
          (obj.type === 'rect' ||
            obj.type === 'ellipse' ||
            obj.type === 'diamond' ||
            obj.type === 'sticky' ||
            obj.type === 'text' ||
            obj.type === 'frame')
        ) {
          event.preventDefault();
          beginTextEdit(obj.id, false);
          return;
        }
      }
    }

    const lowerKey = event.key.toLowerCase();

    if ((event.ctrlKey || event.metaKey) && lowerKey === 'g') {
      event.preventDefault();
      if (event.shiftKey) {
        ungroupSelectedObjects();
      } else {
        groupSelectedObjects();
      }
      return;
    }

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

    if (event.altKey && event.shiftKey && !event.ctrlKey && !event.metaKey && lowerKey === 'd') {
      event.preventDefault();
      const nextTheme = appState.get('theme') === 'dark' ? 'light' : 'dark';
      setClientTheme(nextTheme, { persist: true, toast: true });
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
        handleUserViewportChanged();
        renderer.requestRender();
        return;
      }

      const mappedTool = SHORTCUT_TO_TOOL[lowerKey];
      if (mappedTool) {
        if (docStore.isReadOnly() && mappedTool !== TOOLS.HAND && mappedTool !== TOOLS.SELECT && mappedTool !== TOOLS.LASER) {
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
  };
  window.addEventListener('keydown', handleWindowKeyDown);

  const handleWindowKeyUp = (event) => {
    if (event.code === 'Space') {
      interactions.setSpacePressed(false);
      shell.setPanning(false);
    }
  };
  window.addEventListener('keyup', handleWindowKeyUp);

  window.addEventListener('beforeunload', () => {
    persistence.flush().catch(() => {});
    window.removeEventListener('keydown', handleWindowKeyDown);
    window.removeEventListener('keyup', handleWindowKeyUp);
    window.removeEventListener('click', handleGlobalClick);
    window.removeEventListener('pointerdown', handleGlobalPointerDown);
    window.removeEventListener('paste', handlePaste);
    shell.canvasStage.removeEventListener('dragover', handleDragOver);
    shell.canvasStage.removeEventListener('dragleave', handleDragLeave);
    shell.canvasStage.removeEventListener('drop', handleDrop);
    document.removeEventListener('visibilitychange', handleVisibilityChange);
    window.removeEventListener('pagehide', handlePageHide);
    window.removeEventListener('hashchange', handleHashChange);
    window.removeEventListener('online', updateOnlineStatus);
    window.removeEventListener('offline', updateOnlineStatus);
    window.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
    window.removeEventListener('appinstalled', handleAppInstalled);
    if (window.visualViewport) {
      window.visualViewport.removeEventListener('resize', syncVisualViewport);
      window.visualViewport.removeEventListener('scroll', syncVisualViewport);
    }
    if (colorSchemeQuery?.removeEventListener) {
      colorSchemeQuery.removeEventListener('change', handleSystemThemeChange);
    } else if (colorSchemeQuery?.removeListener) {
      colorSchemeQuery.removeListener(handleSystemThemeChange);
    }
    if (handleSwControllerChange && typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      navigator.serviceWorker.removeEventListener('controllerchange', handleSwControllerChange);
    }
    if (handleSwVisibilityUpdate) {
      document.removeEventListener('visibilitychange', handleSwVisibilityUpdate);
    }
    delete document.documentElement.dataset.keyboardOpen;
    if (unsubDocRender) {
      unsubDocRender();
    }
    collab?.destroy();
    persistence.destroy();
    followController?.destroy();
    interactions.destroy();
    presentation?.destroy();
    minimap?.destroy();
    renderer.destroy();
    shell.destroy();
    docStore.destroy();
  });
}

bootstrap();
