import { ROOM_ID_PATTERN } from '../utils/validation.js';

export const APP_NAME = 'NYM Board';
export const BRAND_NAME = 'NYM TECH';
export const TAGLINE = 'Think Together. Create Together.';
export const SCHEMA_VERSION = 1;

export const DEFAULT_BOARD_TITLE = 'Untitled Board';
export const LOCAL_ROOM_STORAGE_KEY = 'nym-board:last-room-id';

export const STROKE_PALETTE = Object.freeze([
  '#111827',
  '#4b5563',
  '#2563eb',
  '#059669',
  '#d97706',
  '#dc2626',
]);

export const FILL_PALETTE = Object.freeze([
  'transparent',
  '#ffffff',
  '#dbeafe',
  '#d1fae5',
  '#fef3c7',
  '#fee2e2',
]);

export const DEFAULT_STYLE = Object.freeze({
  strokeColor: '#111827',
  fillColor: 'transparent',
  strokeWidth: 2,
});

export function isValidRoomIdFormat(value) {
  return typeof value === 'string' && ROOM_ID_PATTERN.test(value);
}
