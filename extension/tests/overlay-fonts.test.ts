import { afterEach, describe, expect, it, vi } from 'vitest';
import { dataUrlBytes, ensureOverlayFonts, resetOverlayFonts } from '@/entrypoints/content/overlay-fonts';

afterEach(() => {
  resetOverlayFonts();
});

function fakeFontFace(load: () => Promise<unknown> = async () => undefined) {
  return vi.fn((family: string, source: ArrayBuffer, descriptors: FontFaceDescriptors) => {
    return { family, source, descriptors, load } as unknown as FontFace;
  });
}

describe('ensureOverlayFonts', () => {
  it('registers the two design fonts once, from bytes bundled in the script', () => {
    const added: FontFace[] = [];
    const createFontFace = fakeFontFace();

    ensureOverlayFonts({ add: (font) => added.push(font) }, createFontFace);
    ensureOverlayFonts({ add: (font) => added.push(font) }, createFontFace);

    expect(createFontFace.mock.calls.map(([family]) => family)).toEqual(['KMOverlay Inter', 'KMOverlay Space Grotesk']);
    expect(added).toHaveLength(2);
    const [, source, descriptors] = createFontFace.mock.calls[0] ?? [];
    expect(source?.byteLength).toBeGreaterThan(1000);
    expect(descriptors).toEqual({ weight: '400 600', style: 'normal' });
  });

  it('keeps the fallback fonts when FontFace is missing or a font fails', async () => {
    ensureOverlayFonts({ add: () => undefined }, undefined);
    expect(() => ensureOverlayFonts(undefined, fakeFontFace())).not.toThrow();

    resetOverlayFonts();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    ensureOverlayFonts({ add: () => undefined }, fakeFontFace(async () => Promise.reject(new Error('bad font'))));

    await vi.waitFor(() => expect(consoleError).toHaveBeenCalledTimes(2));
  });
});

describe('dataUrlBytes', () => {
  it('decodes a base64 data URL', () => {
    expect([...new Uint8Array(dataUrlBytes('data:font/woff2;base64,AQID'))]).toEqual([1, 2, 3]);
  });
});
