import interFont from '@/assets/fonts/inter-latin.woff2?inline';
import spaceGroteskFont from '@/assets/fonts/space-grotesk-latin.woff2?inline';

/**
 * Fonts of the design for the layers drawn on web pages. The bytes travel
 * inside the content script: loading them from an extension URL would let any
 * site detect the extension, and many sites block foreign fonts with their CSP.
 * Names match `--font-body` and `--font-display` in `tokens.css`.
 */
const OVERLAY_FONTS = [
  { family: 'KMOverlay Inter', dataUrl: interFont, weight: '400 600' },
  { family: 'KMOverlay Space Grotesk', dataUrl: spaceGroteskFont, weight: '500 700' },
] as const;

/** Where the fonts are registered and how they are built, replaceable in tests. */
export interface FontRegistry {
  add(font: FontFace): unknown;
}

export type FontFaceFactory = (family: string, source: ArrayBuffer, descriptors: FontFaceDescriptors) => FontFace;

let registered = false;

/**
 * Registers the overlay fonts on the page once. Without `FontFace` (or if a
 * font fails to load) the layers keep the system fonts of the fallback stack.
 */
export function ensureOverlayFonts(
  registry: FontRegistry | undefined = document.fonts,
  createFontFace: FontFaceFactory | undefined = typeof FontFace === 'undefined'
    ? undefined
    : (family, source, descriptors) => new FontFace(family, source, descriptors),
): void {
  if (registered || registry === undefined || createFontFace === undefined) {
    return;
  }
  registered = true;
  for (const font of OVERLAY_FONTS) {
    const face = createFontFace(font.family, dataUrlBytes(font.dataUrl), { weight: font.weight, style: 'normal' });
    registry.add(face);
    face.load().catch((error: unknown) => {
      console.error(`KMOverlay: could not load the font ${font.family}.`, error);
    });
  }
}

/** Lets tests register the fonts again. */
export function resetOverlayFonts(): void {
  registered = false;
}

/** Bytes of a base64 data URL (`data:font/woff2;base64,...`). */
export function dataUrlBytes(dataUrl: string): ArrayBuffer {
  const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes.buffer;
}
