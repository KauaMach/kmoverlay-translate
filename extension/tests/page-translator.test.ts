import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import {
  MAX_TRANSLATIONS_IN_FLIGHT,
  createPageTranslator,
  type PageTranslator,
} from '@/entrypoints/content/page-translator';
import type { ProximityCallback, ProximityChange } from '@/entrypoints/content/proximity-observer';
import type { TranslatedImage, TranslateImageRequest, TranslateImageResult } from '@/utils/messages';
import { createDefaultSettings, setSiteEnabled, updateSite, type Settings } from '@/utils/settings';

const HOST = 'leitor.exemplo';
const TRANSLATED_PART = 'data:image/webp;base64,UklGRg==';

/** Translation of an 800×1200 page with one translated balloon. */
function translatedPage(dataUrl = TRANSLATED_PART): TranslatedImage {
  return { width: 800, height: 1200, patches: [{ x: 80, y: 120, width: 400, height: 300, dataUrl }] };
}

interface PendingTranslation {
  request: TranslateImageRequest;
  finish(result: TranslateImageResult): void;
  cancel: ReturnType<typeof vi.fn>;
}

let translations: PendingTranslation[];
let proximityCallback: ProximityCallback;
let reportQueueSize: Mock<(pending: number) => void>;
let translator: PageTranslator;

function enabledSettings(): Settings {
  return setSiteEnabled(createDefaultSettings(), HOST, true);
}

function addImage(name: string, width = 800, height = 1200): HTMLImageElement {
  const image = document.createElement('img');
  image.src = `https://${HOST}/${name}.png`;
  Object.defineProperty(image, 'complete', { value: true });
  Object.defineProperty(image, 'naturalWidth', { value: width });
  Object.defineProperty(image, 'naturalHeight', { value: height });
  document.body.append(image);
  return image;
}

/** Reports proximity changes as one browser callback, then lets the queue run. */
async function move(...changes: Array<[Element, ProximityChange]>): Promise<void> {
  for (const [image, change] of changes) {
    proximityCallback(image, change);
  }
  await Promise.resolve();
}

/** A strip slice laid out at `top` (happy-dom has no layout, so the box is given). */
function addSlice(name: string, top: number, height = 1000): HTMLImageElement {
  const image = addImage(name, 720, height);
  const box = { left: 100, top, bottom: top + height, right: 820, width: 720, height, x: 100, y: top };
  Object.defineProperty(image, 'getBoundingClientRect', { value: () => ({ ...box, toJSON: () => box }) });
  return image;
}

/** Layers are the shadow hosts the translator adds to the page. */
function layers(): HTMLElement[] {
  return [...document.body.children].filter((child): child is HTMLElement => child instanceof HTMLDivElement);
}

/** The status overlay of a layer: the element with its own shadow root. */
function overlayRoot(layer: HTMLElement): ShadowRoot | undefined {
  const hosts = [...(layer.shadowRoot?.querySelectorAll('div') ?? [])];
  return hosts.find((host) => host.shadowRoot !== null)?.shadowRoot ?? undefined;
}

function overlayText(layer: HTMLElement): string {
  return overlayRoot(layer)?.textContent ?? '';
}

/** The translated parts drawn over the image; none while the original shows. */
function shownPatches(layer: HTMLElement): HTMLImageElement[] {
  return [...(layer.shadowRoot?.querySelectorAll<HTMLImageElement>('.translation:not([hidden]) img.patch') ?? [])];
}

beforeEach(() => {
  document.body.replaceChildren();
  translations = [];
  reportQueueSize = vi.fn<(pending: number) => void>();
  translator = createPageTranslator(HOST, {
    reportQueueSize,
    createProximityObserver: (callback) => {
      proximityCallback = callback;
      return { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
    },
    startTranslation: (request, onResult) => {
      const cancel = vi.fn();
      translations.push({ request, finish: onResult, cancel });
      return { cancel };
    },
  });
});

// A translator left running would also track the images of the next test.
afterEach(() => {
  translator.stop();
});

describe('createPageTranslator', () => {
  it('stays out of the page while the site is off', () => {
    addImage('page-1');

    translator.applySettings(createDefaultSettings());

    expect(layers()).toHaveLength(0);
    expect(translator.pageStatus()).toBeNull();
  });

  it('tracks the large images only', () => {
    addImage('page-1');
    addImage('icon', 48, 48);

    translator.applySettings(enabledSettings());

    expect(layers()).toHaveLength(1);
    expect(translator.pageStatus()).toEqual({ translatedImages: 0, totalImages: 1, showingOriginal: false });
  });

  it('translates the images near the screen, a few at a time, visible ones first', async () => {
    const images = ['page-1', 'page-2', 'page-3'].map((name) => addImage(name));
    translator.applySettings(enabledSettings());

    await move([images[2]!, { near: true, visible: true }]);
    await move([images[0]!, { near: true }]);
    await move([images[1]!, { near: true }]);

    expect(translations.map((translation) => translation.request.images[0]?.url)).toEqual([
      `https://${HOST}/page-3.png`,
      `https://${HOST}/page-1.png`,
    ]);
    expect(translations).toHaveLength(MAX_TRANSLATIONS_IN_FLIGHT);
    expect(translations[0]?.request).toMatchObject({ sourceLanguage: 'en', targetLanguage: 'pt-BR', priority: 'visible' });
    expect(translations[1]?.request.priority).toBe('prefetch');
    expect(overlayText(layers()[1]!)).toContain('Na fila · 1ª');
    expect(reportQueueSize).toHaveBeenLastCalledWith(3);
  });

  it('shows the translation, then the original on toggle', async () => {
    const [image] = [addImage('page-1')];
    translator.applySettings(enabledSettings());
    await move([image!, { near: true, visible: true }]);

    translations[0]?.finish({ state: 'translated', images: [translatedPage()] });

    const [layer] = layers();
    const [patch] = shownPatches(layer!);
    expect(patch?.getAttribute('src')).toBe(TRANSLATED_PART);
    // Fractions of the original image, so the part follows the image at any displayed size.
    expect([patch?.style.left, patch?.style.top, patch?.style.width, patch?.style.height]).toEqual([
      '10%',
      '10%',
      '50%',
      '25%',
    ]);
    expect(translator.pageStatus()).toEqual({ translatedImages: 1, totalImages: 1, showingOriginal: false });
    expect(reportQueueSize).toHaveBeenLastCalledWith(0);

    translator.toggleOriginal();

    expect(shownPatches(layer!)).toEqual([]);
    expect(translator.pageStatus()?.showingOriginal).toBe(true);

    translator.toggleOriginal();

    // The parts already drawn come back as they were.
    expect(shownPatches(layer!)).toEqual([patch]);
  });

  it('draws the translation where the picture is, inside an image with object-fit', async () => {
    // A single-page reader: the element fills the screen and the page is fitted inside it.
    const image = addImage('page-1');
    image.style.objectFit = 'contain';
    const box = { left: 0, top: 0, width: 1000, height: 600, right: 1000, bottom: 600, x: 0, y: 0 };
    Object.defineProperty(image, 'getBoundingClientRect', { value: () => ({ ...box, toJSON: () => box }) });
    translator.applySettings(enabledSettings());
    await move([image, { near: true, visible: true }]);
    translations[0]?.finish({ state: 'translated', images: [translatedPage()] });

    const [layer] = layers();
    await vi.waitFor(() => expect(layer!.style.display).toBe('block'));
    const translation = layer!.shadowRoot?.querySelector<HTMLElement>('.translation');
    expect([layer!.style.width, layer!.style.height]).toEqual(['1000px', '600px']);
    expect([translation?.style.left, translation?.style.top, translation?.style.width, translation?.style.height]).toEqual([
      '300px',
      '0px',
      '400px',
      '600px',
    ]);
  });

  it('tries the failed images again when asked (access was granted)', async () => {
    const image = addImage('page-1');
    translator.applySettings(enabledSettings());
    await move([image, { near: true, visible: true }]);
    translations[0]?.finish({ state: 'error', reason: 'Sem acesso a cdn.exemplo.' });

    translator.retryFailed();
    await Promise.resolve();

    expect(translations).toHaveLength(2);
    expect(translations[1]?.request.images[0]?.url).toBe(`https://${HOST}/page-1.png`);
  });

  it('shows a failure and tries again from the overlay', async () => {
    const image = addImage('page-1');
    translator.applySettings(enabledSettings());
    await move([image, { near: true, visible: true }]);

    translations[0]?.finish({ state: 'error', reason: 'Servidor não encontrado.' });
    const [layer] = layers();
    expect(overlayText(layer!)).toContain('Falhou');
    const errorPill = overlayRoot(layer!)?.querySelector('.error');
    expect(errorPill?.getAttribute('title')).toBe('Servidor não encontrado.');

    const retryButton = [...(overlayRoot(layer!)?.querySelectorAll('button') ?? [])].find((button) =>
      button.textContent?.includes('Tentar de novo'),
    );
    retryButton?.click();

    expect(translations).toHaveLength(2);
  });

  it('cancels the work and removes the layer when the image leaves the page', async () => {
    const image = addImage('page-1');
    translator.applySettings(enabledSettings());
    await move([image, { near: true }]);

    image.remove();
    await vi.waitFor(() => expect(layers()).toHaveLength(0));

    expect(translations[0]?.cancel).toHaveBeenCalledOnce();
  });

  it('starts over when the languages change and cleans up when the site is turned off', async () => {
    const image = addImage('page-1');
    translator.applySettings(enabledSettings());
    await move([image, { near: true }]);
    translations[0]?.finish({ state: 'translated', images: [translatedPage()] });

    translator.applySettings(updateSite(enabledSettings(), HOST, { sourceLanguage: 'ja' }));
    expect(translations[1]?.request.sourceLanguage).toBe('ja');

    translator.applySettings(createDefaultSettings());
    expect(translations[1]?.cancel).toHaveBeenCalledOnce();
    expect(layers()).toHaveLength(0);
    expect(translator.pageStatus()).toBeNull();
  });
});

describe('createPageTranslator with webtoon strips', () => {
  function urls(translation: PendingTranslation | undefined): Array<[string, boolean]> {
    return (translation?.request.images ?? []).map((entry) => [entry.url.replace(`https://${HOST}/`, ''), entry.context]);
  }

  it('sends the slice on screen alone, then the next ones together, with their neighbors as context', async () => {
    const slices = [0, 1, 2, 3, 4].map((index) => addSlice(`slice-${index}`, index * 1000));
    translator.applySettings(enabledSettings());

    await move(
      [slices[1]!, { near: true, visible: true }],
      [slices[2]!, { near: true }],
      [slices[3]!, { near: true }],
      [slices[4]!, { near: true }],
    );

    expect(urls(translations[0])).toEqual([
      ['slice-0.png', true],
      ['slice-1.png', false],
      ['slice-2.png', true],
    ]);
    expect(urls(translations[1])).toEqual([
      ['slice-1.png', true],
      ['slice-2.png', false],
      ['slice-3.png', false],
      ['slice-4.png', false],
    ]);

    const [one, two, three] = ['one', 'two', 'three'].map((name) => `data:image/webp;base64,${name}`);
    translations[0]?.finish({ state: 'translated', images: [translatedPage(one)] });
    translations[1]?.finish({
      state: 'translated',
      images: [translatedPage(two), translatedPage(three), { width: 720, height: 1000, patches: [] }],
    });

    const [, second, third, , fifth] = layers();
    expect(shownPatches(second!).map((patch) => patch.getAttribute('src'))).toEqual([one]);
    expect(shownPatches(third!).map((patch) => patch.getAttribute('src'))).toEqual([two]);
    // A slice without text is translated too: there is just nothing to draw.
    expect(shownPatches(fifth!)).toEqual([]);
    expect(translator.pageStatus()).toMatchObject({ translatedImages: 4, totalImages: 5 });
  });

  it('sends tall slices one per request, so the reader never waits for a long batch', async () => {
    const sliceHeight = 12_800;
    const slices = [0, 1, 2].map((index) => addSlice(`slice-${index}`, index * sliceHeight, sliceHeight));
    translator.applySettings(enabledSettings());

    await move([slices[0]!, { near: true }], [slices[1]!, { near: true }], [slices[2]!, { near: true }]);

    expect(translations.map((translation) => urls(translation))).toEqual([
      [
        ['slice-0.png', false],
        ['slice-1.png', true],
      ],
      [
        ['slice-0.png', true],
        ['slice-1.png', false],
        ['slice-2.png', true],
      ],
    ]);
  });

  it('marks every slice of the batch as failed when the request fails', async () => {
    const slices = [0, 1].map((index) => addSlice(`slice-${index}`, index * 1000));
    translator.applySettings(enabledSettings());
    await move([slices[0]!, { near: true }], [slices[1]!, { near: true }]);

    translations[0]?.finish({ state: 'error', reason: 'Servidor não encontrado.' });

    expect(layers().map((layer) => overlayText(layer))).toEqual([
      expect.stringContaining('Falhou'),
      expect.stringContaining('Falhou'),
    ]);
  });

  it('sends the other slices again when one of them leaves the page mid-request', async () => {
    const slices = [0, 1, 2].map((index) => addSlice(`slice-${index}`, index * 1000));
    translator.applySettings(enabledSettings());
    await move([slices[0]!, { near: true }], [slices[1]!, { near: true }], [slices[2]!, { near: true }]);
    expect(urls(translations[0]).map(([url]) => url)).toEqual(['slice-0.png', 'slice-1.png', 'slice-2.png']);

    slices[1]!.remove();
    // Without the middle slice, slices 0 and 2 no longer touch: each goes in its own request.
    await vi.waitFor(() => expect(translations).toHaveLength(3));

    expect(translations[0]?.cancel).toHaveBeenCalledOnce();
    expect(translations.slice(1).map((translation) => urls(translation))).toEqual([
      [['slice-0.png', false]],
      [['slice-2.png', false]],
    ]);
  });

  it('treats images that do not touch as separate pages', async () => {
    const first = addSlice('page-1', 0);
    const second = addSlice('page-2', 1100);
    translator.applySettings(enabledSettings());

    await move([first, { near: true, visible: true }], [second, { near: true }]);

    expect(translations.map((translation) => urls(translation))).toEqual([
      [['page-1.png', false]],
      [['page-2.png', false]],
    ]);
  });
});
