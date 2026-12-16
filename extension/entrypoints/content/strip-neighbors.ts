import { MAX_IMAGES_PER_REQUEST } from '@/utils/messages';

/** Webtoon readers stack the slices of a strip with no gap; a few pixels are tolerated. */
export const STRIP_MAX_GAP_PX = 4;
/** Slices of the same strip have the same left edge and width, up to rounding. */
export const STRIP_ALIGNMENT_TOLERANCE_PX = 2;
/** Slices translated together, plus one context slice on each side. */
export const STRIP_BATCH_SIZE = MAX_IMAGES_PER_REQUEST - 2;
/**
 * Most strip translated in one request, in widths of the strip: about four
 * webtoon slices. Taller slices go one per request, so a batch never keeps the
 * reader waiting for long.
 */
export const MAX_BATCH_HEIGHT_WIDTHS = 6;

/** The part of a `DOMRect` the strip test needs (viewport coordinates). */
export interface ImageBox {
  left: number;
  top: number;
  bottom: number;
  width: number;
}

/** True when `below` continues `above` in a vertical strip (same column, touching). */
export function continuesStrip(above: ImageBox, below: ImageBox): boolean {
  if (above.width <= 0 || below.width <= 0) {
    return false;
  }
  const aligned =
    Math.abs(above.left - below.left) <= STRIP_ALIGNMENT_TOLERANCE_PX &&
    Math.abs(above.width - below.width) <= STRIP_ALIGNMENT_TOLERANCE_PX;
  const gap = below.top - above.bottom;
  return aligned && gap >= -STRIP_ALIGNMENT_TOLERANCE_PX && gap <= STRIP_MAX_GAP_PX;
}
