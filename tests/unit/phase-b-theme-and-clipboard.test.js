import { describe, it, expect, vi, afterEach } from 'vitest';
import { DocStore } from '../../src/collaboration/doc-store.js';
import { createBoardObject, OBJECT_TYPES } from '../../src/objects/document-schema.js';
import { LOCAL_THEME_STORAGE_KEY } from '../../src/app/config.js';
import {
  THEMES,
  normalizeTheme,
  getStoredThemePreference,
  resolveInitialTheme,
  persistThemePreference,
  applyThemeToDocument,
  getCanvasThemeColors,
  getContrastTextColor,
  mapColorForTheme,
} from '../../src/canvas/theme-palette.js';
import {
  exportDocumentToSvg,
  renderBoardToCanvas,
  resolveExportObjects,
  canvasToPngBlob,
  copyDocumentPngToClipboard,
  copyDocumentSvgToClipboard,
} from '../../src/canvas/exporter.js';

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, val) => {
      map.set(key, String(val));
    },
  };
}

function createCanvasStubRecorder() {
  const calls = [];
  const ctx = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    globalAlpha: 1,
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    save: vi.fn(),
    restore: vi.fn(),
    scale: vi.fn(),
    translate: vi.fn(),
    rotate: vi.fn(),
    beginPath: vi.fn(),
    closePath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    quadraticCurveTo: vi.fn(),
    bezierCurveTo: vi.fn(),
    arc: vi.fn(),
    arcTo: vi.fn(),
    ellipse: vi.fn(),
    rect: vi.fn(),
    roundRect: vi.fn(),
    clip: vi.fn(),
    setLineDash: vi.fn(),
    measureText: vi.fn((text) => ({ width: String(text || '').length * 8 })),
    fillRect: vi.fn((...args) => {
      calls.push({ op: 'fillRect', fillStyle: ctx.fillStyle, args });
    }),
    fill: vi.fn(() => {
      calls.push({ op: 'fill', fillStyle: ctx.fillStyle });
    }),
    stroke: vi.fn(() => {
      calls.push({ op: 'stroke', strokeStyle: ctx.strokeStyle });
    }),
    fillText: vi.fn((text) => {
      calls.push({ op: 'fillText', text, fillStyle: ctx.fillStyle });
    }),
  };

  const canvas = {
    width: 0,
    height: 0,
    getContext: vi.fn(() => ctx),
    toBlob: vi.fn((cb, mime = 'image/png') => {
      cb(new Blob([new Uint8Array([137, 80, 78, 71])], { type: mime }));
    }),
  };

  return { canvas, ctx, calls };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Phase B — Theme Preference, Non-Destructive Dark Palette & Clipboard Export', () => {
  it('resolves initial theme from storage first, then prefers-color-scheme, safely handling errors', () => {
    const emptyStorage = createMemoryStorage();
    expect(resolveInitialTheme({ storage: emptyStorage, matchMedia: () => ({ matches: true }) })).toBe(THEMES.DARK);
    expect(resolveInitialTheme({ storage: emptyStorage, matchMedia: () => ({ matches: false }) })).toBe(THEMES.LIGHT);

    const lightStored = createMemoryStorage({ [LOCAL_THEME_STORAGE_KEY]: 'light' });
    expect(resolveInitialTheme({ storage: lightStored, matchMedia: () => ({ matches: true }) })).toBe(THEMES.LIGHT);

    const darkStored = createMemoryStorage({ [LOCAL_THEME_STORAGE_KEY]: 'dark' });
    expect(resolveInitialTheme({ storage: darkStored, matchMedia: () => ({ matches: false }) })).toBe(THEMES.DARK);

    const brokenStorage = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };
    expect(getStoredThemePreference(brokenStorage)).toBeNull();
    expect(resolveInitialTheme({ storage: brokenStorage, matchMedia: () => ({ matches: true }) })).toBe(THEMES.DARK);
    expect(persistThemePreference('dark', brokenStorage)).toBe(THEMES.DARK);

    const fakeDoc = { documentElement: { dataset: {} } };
    applyThemeToDocument('dark', fakeDoc);
    expect(fakeDoc.documentElement.dataset.theme).toBe('dark');
    applyThemeToDocument('light', fakeDoc);
    expect(fakeDoc.documentElement.dataset.theme).toBe('light');
    expect(normalizeTheme('unknown')).toBe(THEMES.LIGHT);
  });

  it('maps light colors into accessible dark counterparts without altering light mode or transparent values', () => {
    expect(mapColorForTheme('#111827', 'light', 'stroke')).toBe('#111827');
    expect(mapColorForTheme('#ffffff', 'light', 'fill')).toBe('#ffffff');

    expect(mapColorForTheme('transparent', 'dark', 'fill')).toBe('transparent');
    expect(mapColorForTheme('none', 'dark', 'stroke')).toBe('none');

    expect(mapColorForTheme('#111827', 'dark', 'stroke')).toBe('#f1f5f9');
    expect(mapColorForTheme('#ffffff', 'dark', 'fill')).toBe('#1e293b');
    expect(mapColorForTheme('#fef3c7', 'dark', 'stickyFill')).toBe('#4a3412');

    // Arbitrary custom dark stroke & bright custom fill should adjust contrast cleanly
    const customInk = mapColorForTheme('#05080f', 'dark', 'stroke');
    expect(customInk).not.toBe('#05080f');
    const customFill = mapColorForTheme('#f0f4ff', 'dark', 'fill');
    expect(customFill).not.toBe('#f0f4ff');

    expect(getCanvasThemeColors('dark').background).toBe('#0f172a');
    expect(getCanvasThemeColors('light').background).toBe('#f6f7f9');
  });

  it('renders dark-mode SVG and Canvas non-destructively without mutating Yjs CRDT objects', () => {
    const docStore = new DocStore('theme-non-destructive');
    docStore.setTitle('Phase B Board');
    docStore.addObject(
      createBoardObject(OBJECT_TYPES.RECT, {
        id: 'rect_1',
        x: 40,
        y: 60,
        width: 180,
        height: 90,
        strokeColor: '#111827',
        fillColor: '#ffffff',
        text: 'API Gateway',
      }),
    );
    docStore.addObject(
      createBoardObject(OBJECT_TYPES.STICKY, {
        id: 'sticky_1',
        x: 280,
        y: 60,
        fillColor: '#fef3c7',
        text: 'Ship dark mode',
      }),
    );

    const lightSvg = exportDocumentToSvg(docStore, { theme: 'light', background: 'solid' });
    const darkSvg = exportDocumentToSvg(docStore, { theme: 'dark', background: 'solid' });
    const darkGridSvg = exportDocumentToSvg(docStore, { theme: 'dark', background: 'grid' });
    const clearSvg = exportDocumentToSvg(docStore, { theme: 'dark', background: 'transparent' });

    expect(lightSvg).toContain('fill="#f6f7f9"');
    expect(lightSvg).toContain('stroke="#111827"');
    expect(darkSvg).toContain('fill="#0f172a"');
    expect(darkSvg).toContain('stroke="#f1f5f9"');
    expect(darkSvg).toContain('fill="#1e293b"');
    expect(darkSvg).toContain('fill="#4a3412"');
    expect(darkGridSvg).toContain('url(#nym-dot-grid)');
    expect(clearSvg).not.toContain('fill="#0f172a"');

    // Verify CRDT storage remained untouched
    expect(docStore.getObject('rect_1')?.strokeColor).toBe('#111827');
    expect(docStore.getObject('rect_1')?.fillColor).toBe('#ffffff');
    expect(docStore.getObject('sticky_1')?.fillColor).toBe('#fef3c7');

    // Render onto stubbed 2D canvas in dark mode and confirm dark background & no Yjs mutation
    const { canvas, calls } = createCanvasStubRecorder();
    vi.stubGlobal('document', {
      createElement: vi.fn((tag) => (tag === 'canvas' ? canvas : {})),
    });

    renderBoardToCanvas(docStore, { theme: 'dark', background: 'solid', scale: 2 });
    const bgFill = calls.find((c) => c.op === 'fillRect');
    expect(bgFill?.fillStyle).toBe('#0f172a');
    expect(docStore.getObject('rect_1')?.strokeColor).toBe('#111827');

    docStore.destroy();
  });

  it('scopes clipboard and export output to selectedIds when selection is non-empty', () => {
    const docStore = new DocStore('selection-scope-room');
    docStore.addObject(
      createBoardObject(OBJECT_TYPES.RECT, {
        id: 'sel_rect',
        x: 100,
        y: 100,
        width: 120,
        height: 80,
        text: 'Selected Box',
      }),
    );
    docStore.addObject(
      createBoardObject(OBJECT_TYPES.RECT, {
        id: 'other_rect',
        x: 900,
        y: 900,
        width: 120,
        height: 80,
        text: 'Unselected Box',
      }),
    );

    const selectedScope = resolveExportObjects(docStore, { selectedIds: ['sel_rect'] });
    expect(selectedScope.selectionOnly).toBe(true);
    expect(selectedScope.objects.map((o) => o.id)).toEqual(['sel_rect']);

    const fullScope = resolveExportObjects(docStore, { selectedIds: [] });
    expect(fullScope.selectionOnly).toBe(false);
    expect(fullScope.objects).toHaveLength(2);

    const selectedSvg = exportDocumentToSvg(docStore, {
      selectedIds: ['sel_rect'],
      theme: 'dark',
    });
    expect(selectedSvg).toContain('Selected Box');
    expect(selectedSvg).not.toContain('Unselected Box');
    // Tight width should be around 120 + 48*2 = 216, not 1000+
    expect(selectedSvg).toContain('width="216"');

    docStore.destroy();
  });

  it('copies PNG to clipboard using Safari async ClipboardItem Promise<Blob> and sync fallback', async () => {
    const docStore = new DocStore('clipboard-png-room');
    docStore.addObject(createBoardObject(OBJECT_TYPES.RECT, { id: 'rect_01', x: 10, y: 10, width: 100, height: 60 }));

    const { canvas } = createCanvasStubRecorder();
    vi.stubGlobal('document', {
      createElement: vi.fn((tag) => (tag === 'canvas' ? canvas : {})),
    });

    // 1. Primary path: ClipboardItem accepts Promise<Blob>
    const writes = [];
    class AsyncClipboardItem {
      constructor(items) {
        this.items = items;
      }
    }
    const clipboard = {
      write: vi.fn(async (items) => {
        writes.push(items);
      }),
    };

    const res1 = await copyDocumentPngToClipboard(docStore, {
      theme: 'dark',
      selectedIds: ['rect_01'],
      clipboard,
      ClipboardItemRef: AsyncClipboardItem,
    });
    expect(res1).toEqual({ ok: true, count: 1, selectionOnly: true });
    expect(clipboard.write).toHaveBeenCalledTimes(1);
    const passedPromise = writes[0][0].items['image/png'];
    expect(typeof passedPromise?.then).toBe('function');
    const resolvedBlob = await passedPromise;
    expect(resolvedBlob).toBeInstanceOf(Blob);

    // 2. Fallback path: ClipboardItem throws synchronously when passed a Promise
    class SyncOnlyClipboardItem {
      constructor(items) {
        const val = items['image/png'];
        if (typeof val?.then === 'function') {
          throw new TypeError('Promise not supported');
        }
        this.items = items;
      }
    }
    const fallbackClipboard = { write: vi.fn(async () => {}) };
    const res2 = await copyDocumentPngToClipboard(docStore, {
      theme: 'light',
      clipboard: fallbackClipboard,
      ClipboardItemRef: SyncOnlyClipboardItem,
    });
    expect(res2).toEqual({ ok: true, count: 1, selectionOnly: false });
    expect(fallbackClipboard.write).toHaveBeenCalledTimes(1);

    // 3. Unsupported environment throws user-friendly message
    await expect(
      copyDocumentPngToClipboard(docStore, { clipboard: null, ClipboardItemRef: null }),
    ).rejects.toThrow(/not supported/i);

    docStore.destroy();
  });

  it('copies SVG to clipboard via writeText and falls back to ClipboardItem text/plain', async () => {
    const docStore = new DocStore('clipboard-svg-room');
    docStore.addObject(
      createBoardObject(OBJECT_TYPES.DIAMOND, {
        id: 'diam_01',
        x: 50,
        y: 50,
        width: 140,
        height: 100,
        text: 'Valid?',
      }),
    );

    const writeText = vi.fn(async () => {});
    const res1 = await copyDocumentSvgToClipboard(docStore, {
      theme: 'dark',
      selectedIds: ['diam_01'],
      clipboard: { writeText },
      ClipboardItemRef: null,
    });
    expect(res1.ok).toBe(true);
    expect(res1.selectionOnly).toBe(true);
    expect(res1.svg).toContain('fill="#0f172a"');
    expect(res1.svg).toContain('Valid?');
    expect(writeText).toHaveBeenCalledWith(res1.svg);

    // Fallback when writeText rejects
    class TextClipboardItem {
      constructor(items) {
        this.items = items;
      }
    }
    const write = vi.fn(async () => {});
    const res2 = await copyDocumentSvgToClipboard(docStore, {
      theme: 'light',
      clipboard: {
        writeText: vi.fn(async () => {
          throw new Error('NotAllowedError');
        }),
        write,
      },
      ClipboardItemRef: TextClipboardItem,
    });
    expect(res2.ok).toBe(true);
    expect(write).toHaveBeenCalledTimes(1);

    docStore.destroy();
  });

  it('handles empty boards gracefully in clipboard copy without calling Clipboard API', async () => {
    const emptyDoc = new DocStore('empty-clipboard-room');
    const write = vi.fn(async () => {});
    const writeText = vi.fn(async () => {});

    const pngRes = await copyDocumentPngToClipboard(emptyDoc, {
      clipboard: { write },
      ClipboardItemRef: class {},
    });
    const svgRes = await copyDocumentSvgToClipboard(emptyDoc, {
      clipboard: { writeText, write },
      ClipboardItemRef: class {},
    });

    expect(pngRes).toEqual({ ok: false, empty: true, count: 0, selectionOnly: false });
    expect(svgRes).toEqual({ ok: false, empty: true, count: 0, selectionOnly: false });
    expect(write).not.toHaveBeenCalled();
    expect(writeText).not.toHaveBeenCalled();

    emptyDoc.destroy();
  });

  it('maps 4-digit/8-digit hex and computes contrast-safe labels without triggering Yjs updates or undo entries', () => {
    // 8-digit & 4-digit hex preservation of alpha during dark mapping
    const translucentDarkInk = mapColorForTheme('#11182780', 'dark', 'stroke');
    expect(translucentDarkInk).toMatch(/^rgba\(/);
    expect(translucentDarkInk).toContain('0.5');

    const translucentLightFill = mapColorForTheme('#fffc', 'dark', 'fill');
    expect(translucentLightFill).toMatch(/^rgba\(/);

    // Contrast text picks dark ink on bright/mid-tone fills (e.g. amber #f59e0b) and light ink on dark fills
    expect(getContrastTextColor('#f59e0b', 'dark')).toBe('#0f172a');
    expect(getContrastTextColor('#1e293b', 'dark')).toBe('#f8fafc');
    expect(getContrastTextColor('#111827', 'light')).toBe('#f8fafc');
    expect(getContrastTextColor('rgba(255, 255, 255, 0.9)', 'dark')).toBe('#0f172a');

    const docStore = new DocStore('crdt-integrity-room');
    docStore.addObject(
      createBoardObject(OBJECT_TYPES.RECT, {
        id: 'amber_rect',
        x: 20,
        y: 20,
        width: 160,
        height: 80,
        fillColor: '#f59e0b',
        strokeColor: '#111827',
        text: 'Readable Label',
      }),
    );

    const onUpdate = vi.fn();
    docStore.doc.on('update', onUpdate);
    const unsubUpdate = docStore.subscribeUpdate(onUpdate);
    docStore.undoManager.clear();
    expect(docStore.canUndo()).toBe(false);

    const svg = exportDocumentToSvg(docStore, { theme: 'dark' });
    expect(svg).toContain('fill="#0f172a"');
    expect(svg).toContain('Readable Label');

    const { canvas } = createCanvasStubRecorder();
    vi.stubGlobal('document', {
      createElement: vi.fn((tag) => (tag === 'canvas' ? canvas : {})),
    });
    renderBoardToCanvas(docStore, { theme: 'dark' });

    expect(onUpdate).not.toHaveBeenCalled();
    expect(docStore.canUndo()).toBe(false);
    expect(docStore.getObject('amber_rect')?.fillColor).toBe('#f59e0b');
    expect(docStore.getObject('amber_rect')?.strokeColor).toBe('#111827');

    unsubUpdate();
    docStore.destroy();
  });

  it('guards SecurityError on tainted canvas and propagates NotAllowedError without duplicate clipboard write', async () => {
    const taintedCanvas = {
      toBlob: vi.fn(() => {
        const err = new Error('Tainted canvas');
        err.name = 'SecurityError';
        throw err;
      }),
    };
    await expect(canvasToPngBlob(taintedCanvas)).rejects.toMatchObject({
      name: 'SecurityError',
    });

    const docStore = new DocStore('clipboard-write-fallback-room');
    docStore.addObject(createBoardObject(OBJECT_TYPES.RECT, { id: 'rect_02', x: 0, y: 0, width: 80, height: 60 }));

    const { canvas } = createCanvasStubRecorder();
    vi.stubGlobal('document', {
      createElement: vi.fn((tag) => (tag === 'canvas' ? canvas : {})),
    });

    class PermissiveItem {
      constructor(items) {
        this.items = items;
      }
    }

    // If write() rejects with TypeError (promise item rejected at write time), fallback retries with resolved Blob
    let callIdx = 0;
    const retryClipboard = {
      write: vi.fn(async () => {
        callIdx += 1;
        if (callIdx === 1) {
          throw new TypeError('Promise item rejected at write');
        }
      }),
    };
    const retryRes = await copyDocumentPngToClipboard(docStore, {
      clipboard: retryClipboard,
      ClipboardItemRef: PermissiveItem,
    });
    expect(retryRes).toEqual({ ok: true, count: 1, selectionOnly: false });
    expect(retryClipboard.write).toHaveBeenCalledTimes(2);

    // If write() rejects with NotAllowedError (permission denied), do NOT retry
    const deniedClipboard = {
      write: vi.fn(async () => {
        const err = new Error('Permission denied');
        err.name = 'NotAllowedError';
        throw err;
      }),
    };
    await expect(
      copyDocumentPngToClipboard(docStore, {
        clipboard: deniedClipboard,
        ClipboardItemRef: PermissiveItem,
      }),
    ).rejects.toMatchObject({ name: 'NotAllowedError' });
    expect(deniedClipboard.write).toHaveBeenCalledTimes(1);

    docStore.destroy();
  });
});

