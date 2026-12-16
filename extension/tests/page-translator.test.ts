import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import {
  MAX_TRANSLATIONS_IN_FLIGHT,
  createPageTranslator,
  type PageTranslator,
} from '@/entrypoints/content/page-translator';
import type { ProximityCallback, ProximityChange } from '@/entrypoints/content/proximity-observer';
import type { TranslateImageRequest, TranslateImageResult } from '@/utils/messages';
import { createDefaultSettings, setSiteEnabled, updateSite, type Settings } from '@/utils/settings';

const HOST = 'leitor.exemplo';
const TRANSLATED = 'data:image/webp;base64,UklGRg==';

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
function addSlice(name: string, top: number): HTMLImageElement {
  const image = addImage(name, 720, 1000);
  const box = { left: 100, top, bottom: top + 1000, right: 820, width: 720, height: 1000, x: 100, y: top };
  Object.defineProperty(image, 'getBoundingClientRect', { value: () => ({ ...box, toJSON: () => box }) });
  return image;
}

/** Layers are the shadow hosts the translator adds to the page. */
function layers(): HTMLElement[] {
  return [...document.body.children].filter((child): child is HTMLElement => child instanceof HTMLDivElement);
}

function overlayText(layer: HTMLElement): string {
  const overlayHost = layer.shadowRoot?.querySelector('div');
  return overlayHost?.shadowRoot?.textContent ?? '';
}

function shownImage(layer: HTMLElement): HTMLImageElement | null | undefined {
  return layer.shadowRoot?.querySelector<HTMLImageElement>('img.translated:not([hidden])');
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

    translations[0]?.finish({ state: 'translated', imageDataUrls: [TRANSLATED] });

    const [layer] = layers();
    expect(shownImage(layer!)?.getAttribute('src')).toBe(TRANSLATED);
    expect(translator.pageStatus()).toEqual({ translatedImages: 1, totalImages: 1, showingOriginal: false });
    expect(reportQueueSize).toHaveBeenLastCalledWith(0);

    translator.toggleOriginal();

    expect(shownImage(layer!)).toBeNull();
    expect(translator.pageStatus()?.showingOriginal).toBe(true);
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
    const errorPill = layer!.shadowRoot?.querySelector('div')?.shadowRoot?.querySelector('.error');
    expect(errorPill?.getAttribute('title')).toBe('Servidor não encontrado.');

    const overlayRoot = layer!.shadowRoot?.querySelector('div')?.shadowRoot;
    const retryButton = [...(overlayRoot?.querySelectorAll('button') ?? [])].find((button) =>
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
    translations[0]?.finish({ state: 'translated', imageDataUrls: [TRANSLATED] });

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

  it('translates touching slices together, with their neighbors as context', async () => {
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
      ['slice-2.png', false],
      ['slice-3.png', false],
      ['slice-4.png', true],
    ]);
    expect(urls(translations[1])).toEqual([
      ['slice-3.png', true],
      ['slice-4.png', false],
    ]);

    translations[0]?.finish({ state: 'translated', imageDataUrls: ['data:one', 'data:two', 'data:three'] });

    const [, second, third] = layers();
    expect(shownImage(second!)?.getAttribute('src')).toBe('data:one');
    expect(shownImage(third!)?.getAttribute('src')).toBe('data:two');
    expect(translator.pageStatus()).toMatchObject({ translatedImages: 3, totalImages: 5 });
  });

  it('marks every slice of the batch as failed when the request fails', async () => {
    const slices = [0, 1].map((index) => addSlice(`slice-${index}`, index * 1000));
    translator.applySettings(enabledSettings());
    await move([slices[0]!, { near: true, visible: true }], [slices[1]!, { near: true }]);

    translations[0]?.finish({ state: 'error', reason: 'Servidor não encontrado.' });

    expect(layers().map((layer) => overlayText(layer))).toEqual([
      expect.stringContaining('Falhou'),
      expect.stringContaining('Falhou'),
    ]);
  });

  it('sends the other slices again when one of them leaves the page mid-request', async () => {
    const slices = [0, 1, 2].map((index) => addSlice(`slice-${index}`, index * 1000));
    translator.applySettings(enabledSettings());
    await move(
      [slices[0]!, { near: true, visible: true }],
      [slices[1]!, { near: true }],
      [slices[2]!, { near: true }],
    );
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
