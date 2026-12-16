/** Smaller images are icons, avatars or ads, not comic pages. */
export const MIN_IMAGE_SIDE_PX = 300;

/**
 * Protocols of the images the extension can read. The background downloads
 * web and `data:` addresses; `blob:` ones belong to the page, so this script
 * reads them (see page-blobs.ts).
 */
const READABLE_PROTOCOLS = new Set(['http:', 'https:', 'data:', 'blob:']);

/** True when the image (already loaded) is big enough to be a page or a strip slice. */
export function isLargeEnough(image: HTMLImageElement): boolean {
  return image.naturalWidth >= MIN_IMAGE_SIDE_PX && image.naturalHeight >= MIN_IMAGE_SIDE_PX;
}

/**
 * Absolute URL of the picture the browser shows (`currentSrc` follows `srcset`
 * and `<picture>`), or `null` when the extension cannot read it.
 */
export function translatableImageUrl(image: HTMLImageElement, baseUrl: string = document.baseURI): string | null {
  const source = image.currentSrc || image.getAttribute('src') || '';
  if (source === '') {
    return null;
  }
  try {
    const url = new URL(source, baseUrl);
    return READABLE_PROTOCOLS.has(url.protocol) ? url.href : null;
  } catch (error) {
    if (error instanceof TypeError) {
      return null;
    }
    throw error;
  }
}
