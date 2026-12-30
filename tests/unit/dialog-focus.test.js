import { describe, it, expect } from 'vitest';
import { getFocusableElements } from '../../src/ui/dialog-focus.js';

describe('dialog-focus helpers', () => {
  it('filters out hidden and aria-hidden elements safely', () => {
    const visibleBtn = {
      hasAttribute: (attr) => attr === 'hidden' && false,
      getAttribute: () => null,
    };
    const hiddenBtn = {
      hasAttribute: (attr) => attr === 'hidden',
      getAttribute: () => null,
    };
    const ariaHiddenBtn = {
      hasAttribute: () => false,
      getAttribute: (attr) => (attr === 'aria-hidden' ? 'true' : null),
    };

    const mockContainer = {
      querySelectorAll: () => [visibleBtn, hiddenBtn, ariaHiddenBtn],
    };

    expect(getFocusableElements(mockContainer)).toEqual([visibleBtn]);
    expect(getFocusableElements(null)).toEqual([]);
  });
});
