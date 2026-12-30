import {
  MESSAGE_TYPES,
  MessageDeduplicator,
  createEnvelope,
  validateProtocolMessage,
} from '../collaboration/message-protocol.js';

const CHANNEL_PREFIX = 'nym-board:';

/**
 * Same-browser, cross-tab synchronization fallback via BroadcastChannel.
 * NOTE: BroadcastChannel ONLY synchronizes tabs/windows within the same browser
 * origin and profile. It does NOT provide cross-device or internet networking.
 */
export class BroadcastTransport {
  constructor({
    roomId,
    peerId,
    BroadcastChannelImpl = globalThis.BroadcastChannel,
    onMessage = () => {},
    onPeerLeave = () => {},
  }) {
    this.roomId = roomId;
    this.peerId = peerId;
    this._BroadcastChannel = BroadcastChannelImpl;
    this._onMessage = onMessage;
    this._onPeerLeave = onPeerLeave;

    this._channel = null;
    this._dedupe = new MessageDeduplicator(2048);
    this._closed = false;

    this._handleMessage = (event) => {
      this._onChannelMessage(event?.data);
    };

    this._handlePageHide = () => {
      this.announceLeave();
    };
  }

  isSupported() {
    return typeof this._BroadcastChannel === 'function';
  }

  isOpen() {
    return Boolean(this._channel) && !this._closed;
  }

  open() {
    if (!this.isSupported() || this._closed || this._channel) {
      return Boolean(this._channel);
    }

    try {
      this._channel = new this._BroadcastChannel(`${CHANNEL_PREFIX}${this.roomId}`);
      this._channel.addEventListener('message', this._handleMessage);
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('pagehide', this._handlePageHide);
      }
      return true;
    } catch {
      this._channel = null;
      return false;
    }
  }

  _onChannelMessage(raw) {
    if (this._closed) {
      return;
    }

    const check = validateProtocolMessage(raw);
    if (!check.valid) {
      return;
    }

    const message = check.message;
    // Prevent echo/looping back our own messages.
    if (message.senderId === this.peerId) {
      return;
    }

    if (this._dedupe.markAndCheck(message.msgId)) {
      return;
    }

    if (message.type === MESSAGE_TYPES.LEAVE) {
      this._onPeerLeave(message.senderId);
      return;
    }

    this._onMessage(message, check.bytes ?? null, message.senderId);
  }

  send(envelope) {
    if (!this.isOpen()) {
      return false;
    }
    try {
      this._channel.postMessage(envelope);
      return true;
    } catch {
      return false;
    }
  }

  announceLeave() {
    if (!this.isOpen()) {
      return;
    }
    this.send(createEnvelope(MESSAGE_TYPES.LEAVE, this.peerId, null));
  }

  close() {
    if (this._closed) {
      return;
    }
    this.announceLeave();
    this._closed = true;

    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('pagehide', this._handlePageHide);
    }

    if (this._channel) {
      this._channel.removeEventListener('message', this._handleMessage);
      try {
        this._channel.close();
      } catch {
        // Ignore close errors.
      }
      this._channel = null;
    }
    this._dedupe.clear();
  }
}
