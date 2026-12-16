import tokensCss from '@/assets/styles/tokens.css?inline';
import { createImageOverlay, type ImageOverlay, type ImageOverlayCallbacks } from '@/components/image-overlay';
import { h } from '@/utils/dom';
import type { TranslatedImage, TranslatedPatch } from '@/utils/messages';
import layerCss from './image-layer.css?inline';
import { ensureOverlayFonts } from './overlay-fonts';
import type { PictureGeometry } from './picture-geometry';

/** Above page content, below the browser's own UI (the maximum z-index is 2147483647). */
const LAYER_Z_INDEX = 2147483000;

/**
 * Inline styles resist most page CSS. The layer never takes clicks, so links
 * and page turns on the original image keep working, and it clips what lies
 * outside the image, as the image clips a picture cropped by `object-fit`.
 */
const HOST_STYLE = [
  'position: fixed',
  'top: 0',
  'left: 0',
  'width: 0',
  'height: 0',
  'margin: 0',
  'padding: 0',
  'border: 0',
  'pointer-events: none',
  'overflow: hidden',
  `z-index: ${LAYER_Z_INDEX}`,
  'display: none',
].join('; ');

/** What the extension draws over one image: the translated parts and the status overlay. */
export interface ImageLayer {
  host: HTMLDivElement;
  overlay: ImageOverlay;
  /**
   * Draws the translated parts over the original, or shows the original with
   * `null`. Showing the same translation again costs nothing, so switching
   * back from the original is instant.
   */
  showTranslation(image: TranslatedImage | null): void;
  /** Moves the layer over the picture of the image, or hides it with `null`. */
  place(geometry: PictureGeometry | null): void;
  destroy(): void;
}

/** Creates the layer; the caller appends `host` to the page and keeps it placed over the image. */
export function createImageLayer(callbacks: ImageOverlayCallbacks): ImageLayer {
  ensureOverlayFonts();
  const host = document.createElement('div');
  host.style.cssText = HOST_STYLE;
  const root = host.attachShadow({ mode: 'open' });

  const style = document.createElement('style');
  style.textContent = `${tokensCss}\n${layerCss}`;
  const translation = h('div', { class: 'translation', hidden: true });
  let drawn: TranslatedImage | null = null;
  const overlay = createImageOverlay(callbacks);
  overlay.host.style.position = 'absolute';
  overlay.host.style.inset = '0';
  root.append(style, translation, overlay.host);

  return {
    host,
    overlay,
    showTranslation(image) {
      if (image === null) {
        translation.hidden = true;
        return;
      }
      if (image !== drawn) {
        translation.replaceChildren(...image.patches.map((patch) => patchElement(patch, image)));
        drawn = image;
      }
      translation.hidden = false;
    },
    place(geometry) {
      if (geometry === null) {
        host.style.display = 'none';
        return;
      }
      const { clip, picture } = geometry;
      host.style.display = 'block';
      host.style.transform = `translate(${clip.left}px, ${clip.top}px)`;
      host.style.width = `${clip.width}px`;
      host.style.height = `${clip.height}px`;
      // The parts are placed on the whole picture, which may be offset or larger (object-fit).
      translation.style.left = `${picture.left - clip.left}px`;
      translation.style.top = `${picture.top - clip.top}px`;
      translation.style.width = `${picture.width}px`;
      translation.style.height = `${picture.height}px`;
    },
    destroy() {
      overlay.destroy();
      host.remove();
    },
  };
}

/**
 * One translated part. Positions are fractions of the original image, so the
 * part follows the image at any displayed size without redrawing.
 */
function patchElement(patch: TranslatedPatch, image: TranslatedImage): HTMLImageElement {
  const element = h('img', { class: 'patch', src: patch.dataUrl, alt: '', decoding: 'async' });
  element.style.left = percent(patch.x, image.width);
  element.style.top = percent(patch.y, image.height);
  element.style.width = percent(patch.width, image.width);
  element.style.height = percent(patch.height, image.height);
  return element;
}

function percent(part: number, whole: number): string {
  return `${(part / whole) * 100}%`;
}
