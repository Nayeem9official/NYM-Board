import { describe, it, expect } from 'vitest';
import {
  normalizeRoomId,
  isValidColor,
  sanitizeBoardTitle,
  validateBoardObject,
} from '../../src/utils/validation.js';
import { createBoardObject, OBJECT_TYPES } from '../../src/objects/document-schema.js';

describe('validation utilities', () => {
  it('validates and normalizes room IDs', () => {
    expect(normalizeRoomId('  AbCd-1234  ')).toBe('abcd-1234');
    expect(normalizeRoomId('x')).toBeNull();
    expect(normalizeRoomId('../etc/passwd')).toBeNull();
    expect(normalizeRoomId('')).toBeNull();
  });

  it('accepts hex colors and transparent only', () => {
    expect(isValidColor('#2563eb')).toBe(true);
    expect(isValidColor('#fff')).toBe(true);
    expect(isValidColor('transparent')).toBe(true);
    expect(isValidColor('javascript:alert(1)')).toBe(false);
    expect(isValidColor('rgb(0,0,0)')).toBe(false);
  });

  it('strips control characters and trims board titles', () => {
    expect(sanitizeBoardTitle('  Sprint\u0000 Plan  ')).toBe('Sprint Plan');
    expect(sanitizeBoardTitle('   ', 'Fallback')).toBe('Fallback');
  });

  it('validates normalized board objects created from schema helpers', () => {
    const rect = createBoardObject(OBJECT_TYPES.RECT, {
      x: 10,
      y: 20,
      width: 120,
      height: 80,
    });
    expect(validateBoardObject(rect)).toEqual({ valid: true });

    const invalid = validateBoardObject({ id: 'a', type: 'unknown', x: 0, y: 0 });
    expect(invalid.valid).toBe(false);
  });
});
