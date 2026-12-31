import { ALLOWED_IMAGE_MIME_TYPES, MAX_IMAGE_BASE64_LENGTH } from './validation.js';
import { uint8ToBase64 } from '../collaboration/message-protocol.js';

export const MAX_IMAGE_INPUT_BYTES = 8 * 1024 * 1024; // 8 MB raw file limit
export const MAX_IMPORT_CANVAS_PX = 1280;
export const DEFAULT_DISPLAY_MAX_WIDTH = 420;
export const DEFAULT_DISPLAY_MAX_HEIGHT = 320;

const ALLOWED_INPUT_MIME_SET = new Set(ALLOWED_IMAGE_MIME_TYPES);

/**
 * Verifies raster image magic bytes so renamed non-image files (e.g. HTML/SVG)
 * are rejected even if the caller passes a spoofed MIME type.
 */
export function detectImageMimeFromBytes(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 12) {
    return null;
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }

  // GIF: GIF87a / GIF89a
  if (
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return 'image/gif';
  }

  // WebP: RIFF....WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }

  return null;
}

export function fitDimensions(naturalWidth, naturalHeight, maxWidth, maxHeight) {
  const safeW = Math.max(1, Number(naturalWidth) || 1);
  const safeH = Math.max(1, Number(naturalHeight) || 1);
  const ratio = Math.min(1, maxWidth / safeW, maxHeight / safeH);
  return {
    width: Math.max(1, Math.round(safeW * ratio)),
    height: Math.max(1, Math.round(safeH * ratio)),
  };
}

async function encodeCanvasToBlob(canvas, preferredMime, quality) {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), preferredMime, quality);
  });
}

/**
 * Decodes, validates, resizes, and encodes a local raster image Blob/File without
 * ever creating DOM <img> tags or blob:/data: URLs, staying strictly under img-src 'self'.
 */
export async function prepareImageBlobForBoard(blob) {
  if (!blob || typeof blob.arrayBuffer !== 'function') {
    throw new Error('Please choose a valid image file.');
  }

  if (blob.size <= 0) {
    throw new Error('The selected image file is empty.');
  }

  if (blob.size > MAX_IMAGE_INPUT_BYTES) {
    throw new Error('Image exceeds the 8 MB upload limit.');
  }

  if (blob.type && !ALLOWED_INPUT_MIME_SET.has(blob.type.toLowerCase())) {
    throw new Error('Only PNG, JPEG, WebP, and GIF images are supported (SVG is blocked for safety).');
  }

  const rawBuffer = await blob.arrayBuffer();
  const rawBytes = new Uint8Array(rawBuffer);
  const detectedMime = detectImageMimeFromBytes(rawBytes);
  if (!detectedMime) {
    throw new Error('Unsupported or corrupted image file header.');
  }

  if (typeof globalThis.createImageBitmap !== 'function') {
    throw new Error('This browser does not support safe ImageBitmap decoding.');
  }

  const cleanBlob = new Blob([rawBytes], { type: detectedMime });
  let bitmap;
  try {
    bitmap = await globalThis.createImageBitmap(cleanBlob);
  } catch {
    throw new Error('Could not decode the selected image.');
  }

  try {
    const origW = Math.max(1, bitmap.width);
    const origH = Math.max(1, bitmap.height);
    const displaySize = fitDimensions(origW, origH, DEFAULT_DISPLAY_MAX_WIDTH, DEFAULT_DISPLAY_MAX_HEIGHT);

    // Preserve small PNG/JPEG/WebP/GIF binaries directly if already compact and within canvas cap.
    const rawBase64MaxBytes = Math.floor((MAX_IMAGE_BASE64_LENGTH * 3) / 4) - 8;
    if (
      rawBytes.byteLength <= rawBase64MaxBytes &&
      origW <= MAX_IMPORT_CANVAS_PX &&
      origH <= MAX_IMPORT_CANVAS_PX &&
      detectedMime === 'image/png'
    ) {
      return {
        mimeType: detectedMime,
        imageData: uint8ToBase64(rawBytes),
        naturalWidth: origW,
        naturalHeight: origH,
        width: displaySize.width,
        height: displaySize.height,
      };
    }

    const attempts = [
      { maxDim: MAX_IMPORT_CANVAS_PX, mime: detectedMime === 'image/jpeg' ? 'image/jpeg' : 'image/webp', quality: 0.84 },
      { maxDim: 960, mime: 'image/webp', quality: 0.72 },
      { maxDim: 720, mime: 'image/jpeg', quality: 0.68 },
      { maxDim: 520, mime: 'image/jpeg', quality: 0.6 },
    ];

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Could not initialize canvas for image compression.');
    }

    for (const attempt of attempts) {
      const target = fitDimensions(origW, origH, attempt.maxDim, attempt.maxDim);
      canvas.width = target.width;
      canvas.height = target.height;
      ctx.clearRect(0, 0, target.width, target.height);

      if (attempt.mime === 'image/jpeg') {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, target.width, target.height);
      }

      ctx.drawImage(bitmap, 0, 0, target.width, target.height);
      const outBlob = await encodeCanvasToBlob(canvas, attempt.mime, attempt.quality);
      if (!outBlob) {
        continue;
      }
      const outMime = ALLOWED_INPUT_MIME_SET.has(outBlob.type) ? outBlob.type : attempt.mime;
      const outBytes = new Uint8Array(await outBlob.arrayBuffer());
      if (outBytes.byteLength <= rawBase64MaxBytes) {
        return {
          mimeType: outMime,
          imageData: uint8ToBase64(outBytes),
          naturalWidth: target.width,
          naturalHeight: target.height,
          width: displaySize.width,
          height: displaySize.height,
        };
      }
    }

    throw new Error('Image is too large to sync after compression. Try a smaller image.');
  } finally {
    bitmap.close?.();
  }
}
