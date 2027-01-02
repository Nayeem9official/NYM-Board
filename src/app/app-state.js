import { DEFAULT_STYLE, DEFAULT_BOARD_TITLE } from './config.js';
import { TOOLS } from '../tools/tool-constants.js';

/**
 * Lightweight EventTarget-based state container for UI and tool preferences.
 * Document geometry and undo history live in DocStore (Yjs), not here.
 */
export class AppState extends EventTarget {
  constructor({ roomId, signalingConfigured = false, theme = 'light' }) {
    super();
    this._state = {
      roomId,
      boardTitle: DEFAULT_BOARD_TITLE,
      activeTool: TOOLS.SELECT,
      strokeColor: DEFAULT_STYLE.strokeColor,
      fillColor: DEFAULT_STYLE.fillColor,
      strokeWidth: DEFAULT_STYLE.strokeWidth,
      connectorRouting: 'straight',
      zoom: 1,
      pointerWorld: { x: 0, y: 0 },
      selectedIds: [],
      editingObjectId: null,
      inspectorOpen: false,
      exportMenuOpen: false,
      exportBackground: 'solid',
      exportTheme: 'auto',
      theme: theme === 'dark' ? 'dark' : 'light',
      roomModalOpen: false,
      boardsModalOpen: false,
      templatesModalOpen: false,
      mermaidModalOpen: false,
      mermaidModalTab: 'import',
      commandPaletteOpen: false,
      aiBusy: false,
      shortcutsModalOpen: false,
      boards: [],
      boardsLoading: false,
      boardsSearch: '',
      objectCount: 0,
      saveStatus: 'idle',
      saveError: null,
      lastSavedAt: null,
      connectionMode: signalingConfigured ? 'connecting' : 'local-only',
      connectionLabel: signalingConfigured ? 'Connecting…' : 'Local only',
      transport: 'none',
      signalingConfigured: Boolean(signalingConfigured),
      signalingUrl: '',
      authRequired: false,
      hasTurnServer: false,
      iceTransportType: 'idle',
      iceDiagnostics: null,
      webrtcPeerCount: 0,
      peerCapState: 'ok',
      peerCapCount: 0,
      peerCapMax: 15,
      participantCount: 1,
      participants: [],
      role: 'editor',
      epoch: 1,
      isLockedDown: false,
      isReadOnly: false,
      serverKeyPinned: false,
      serverKeySource: 'none',
      serverKeyFingerprint: 'None',
      serverKeyMismatch: false,
      serverKeyMismatchCanOverride: false,
      pendingServerPublicKey: '',
      temporaryMemory: false,
      hostKeyFingerprint: 'Not registered',
      hostKeyRegistered: false,
      hostBusy: false,
      hostFeedback: '',
      hostFeedbackTone: 'info',
      generatedInviteLink: '',
      isEncrypted: false,
      e2eeKeyFragment: '',
      minimapOpen: true,
      isOffline: false,
      pwaInstallAvailable: false,
      isPresenting: false,
      slideIndex: 0,
      slideTotal: 0,
      slideLabel: '',
      followingPeerId: null,
      followingPeerName: '',
      isSpotlighting: false,
      collabError: null,
    };
  }

  getSnapshot() {
    return { ...this._state };
  }

  get(key) {
    return this._state[key];
  }

  update(patch) {
    let changed = false;
    for (const [key, value] of Object.entries(patch)) {
      if (Object.is(this._state[key], value)) {
        continue;
      }
      this._state[key] = value;
      changed = true;
    }

    if (changed) {
      this.dispatchEvent(new CustomEvent('change', { detail: this.getSnapshot() }));
    }
  }
}
