import {
  DEFAULT_BOARD_TITLE,
  LOCAL_ROOM_STORAGE_KEY,
} from './config.js';
import { AppState } from './app-state.js';
import { Viewport, ZOOM_STEP } from '../canvas/viewport.js';
import { CanvasRenderer } from '../canvas/canvas-renderer.js';
import { DocStore } from '../collaboration/doc-store.js';
import { getSignalingConfig } from '../networking/signaling-config.js';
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

  const shell = new WorkspaceShell({
    root,
    appState,
    docStore,
    callbacks: {
      onSelectTool(toolId) {
        appState.update({ activeTool: toolId });
      },
      onRenameBoard(nextTitle) {
        const title = sanitizeBoardTitle(nextTitle, DEFAULT_BOARD_TITLE);
        docStore.setTitle(title);
        appState.update({ boardTitle: title });
      },
      onStyleChange(patch) {
        appState.update(patch);
      },
      onToggleInspector(forceValue) {
        const next = typeof forceValue === 'boolean' ? forceValue : !appState.get('inspectorOpen');
        appState.update({ inspectorOpen: next });
      },
      onToggleRoomModal(open) {
        appState.update({ roomModalOpen: Boolean(open) });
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
      onUndo() {
        docStore.undo();
        renderer.requestRender();
      },
      onRedo() {
        docStore.redo();
        renderer.requestRender();
      },
      onZoomStep(direction) {
        const factor = direction > 0 ? ZOOM_STEP : 1 / ZOOM_STEP;
        const centerX = renderer.width / 2;
        const centerY = renderer.height / 2;
        if (viewport.zoomAt(centerX, centerY, viewport.zoom * factor)) {
          appState.update({ zoom: viewport.zoom });
          renderer.requestRender();
        }
      },
      onResetView() {
        viewport.reset(renderer.width, renderer.height);
        appState.update({ zoom: viewport.zoom });
        renderer.requestRender();
      },
    },
  });

  const renderer = new CanvasRenderer({
    canvas: shell.canvas,
    viewport,
    docStore,
  });
  appState.update({ zoom: viewport.zoom });

  // Canvas Pan & Zoom interactions (Space-drag, Hand tool, Middle-drag, Wheel zoom)
  let isPanning = false;
  let spacePressed = false;
  let lastPointer = { x: 0, y: 0 };

  function isEditableTarget(target) {
    if (!target || !(target instanceof HTMLElement)) {
      return false;
    }
    return target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable;
  }

  shell.canvas.addEventListener('pointerdown', (event) => {
    const canPan =
      event.button === 1 ||
      spacePressed ||
      appState.get('activeTool') === TOOLS.HAND;

    if (!canPan) {
      return;
    }

    isPanning = true;
    lastPointer = { x: event.clientX, y: event.clientY };
    shell.setPanning(true);
    shell.canvas.setPointerCapture(event.pointerId);
  });

  shell.canvas.addEventListener('pointermove', (event) => {
    const rect = shell.canvas.getBoundingClientRect();
    const screenX = event.clientX - rect.left;
    const screenY = event.clientY - rect.top;

    if (isPanning) {
      viewport.panBy(event.clientX - lastPointer.x, event.clientY - lastPointer.y);
      lastPointer = { x: event.clientX, y: event.clientY };
      renderer.requestRender();
    }

    appState.update({ pointerWorld: viewport.screenToWorld(screenX, screenY) });
  });

  function stopPanning(event) {
    if (!isPanning) {
      return;
    }
    isPanning = false;
    shell.setPanning(false);
    if (event && shell.canvas.hasPointerCapture(event.pointerId)) {
      shell.canvas.releasePointerCapture(event.pointerId);
    }
  }

  shell.canvas.addEventListener('pointerup', stopPanning);
  shell.canvas.addEventListener('pointercancel', stopPanning);

  shell.canvas.addEventListener(
    'wheel',
    (event) => {
      event.preventDefault();
      const rect = shell.canvas.getBoundingClientRect();
      const screenX = event.clientX - rect.left;
      const screenY = event.clientY - rect.top;

      if (event.ctrlKey || event.metaKey) {
        const factor = event.deltaY < 0 ? 1.08 : 1 / 1.08;
        if (viewport.zoomAt(screenX, screenY, viewport.zoom * factor)) {
          appState.update({ zoom: viewport.zoom });
          renderer.requestRender();
        }
      } else {
        viewport.panBy(-event.deltaX, -event.deltaY);
        renderer.requestRender();
      }
      appState.update({ pointerWorld: viewport.screenToWorld(screenX, screenY) });
    },
    { passive: false },
  );

  // Keyboard Navigation & Shortcuts
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && appState.get('roomModalOpen')) {
      appState.update({ roomModalOpen: false });
      return;
    }

    if (isEditableTarget(event.target)) {
      return;
    }

    if (event.code === 'Space' && !event.repeat) {
      event.preventDefault();
      spacePressed = true;
      shell.setPanning(true);
      return;
    }

    const lowerKey = event.key.toLowerCase();

    if ((event.ctrlKey || event.metaKey) && lowerKey === 'z') {
      event.preventDefault();
      if (event.shiftKey) {
        docStore.redo();
      } else {
        docStore.undo();
      }
      renderer.requestRender();
      return;
    }

    if ((event.ctrlKey || event.metaKey) && lowerKey === 'y') {
      event.preventDefault();
      docStore.redo();
      renderer.requestRender();
      return;
    }

    if (!event.ctrlKey && !event.metaKey && !event.altKey) {
      if (lowerKey === '0') {
        viewport.reset(renderer.width, renderer.height);
        appState.update({ zoom: viewport.zoom });
        renderer.requestRender();
        return;
      }

      const mappedTool = SHORTCUT_TO_TOOL[lowerKey];
      if (mappedTool) {
        appState.update({ activeTool: mappedTool });
      }
    }
  });

  window.addEventListener('keyup', (event) => {
    if (event.code === 'Space') {
      spacePressed = false;
      if (!isPanning) {
        shell.setPanning(false);
      }
    }
  });

  docStore.subscribe(() => {
    renderer.requestRender();
  });

  window.addEventListener('beforeunload', () => {
    renderer.destroy();
    shell.destroy();
    docStore.destroy();
  });
}

bootstrap();
