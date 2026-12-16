import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import type { ProximityCallback, ProximityChange } from '@/entrypoints/content/proximity-observer';
import {
  BATCH_LIMITS,
  createTextTranslator,
  detectTextLanguage,
  type TextTranslator,
} from '@/entrypoints/content/text-translator';
import { h } from '@/utils/dom';
import type { TranslateTextRequest, TranslateTextResult } from '@/utils/messages';
import { createDefaultSettings, setSiteEnabled, updateSite, type Settings } from '@/utils/settings';

const HOST = 'leitor.exemplo';

interface PendingRequest {
  request: TranslateTextRequest;
  finish(result: TranslateTextResult): void;
}

let requests: PendingRequest[];
let observed: Element[];
let proximityCallback: ProximityCallback;
let languages: Record<string, string | null>;
let translator: TextTranslator;

function textSettings(text = true): Settings {
  return updateSite(setSiteEnabled(createDefaultSettings(), HOST, true), HOST, { text });
}

/** Reports proximity changes, then lets the language detection and the queue run. */
async function move(...changes: Array<[Element, ProximityChange]>): Promise<void> {
  for (const [element, change] of changes) {
    proximityCallback(element, change);
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function sent(): Array<Pick<TranslateTextRequest, 'texts' | 'sourceLanguage' | 'priority'>> {
  return requests.map(({ request }) => ({
    texts: request.texts,
    sourceLanguage: request.sourceLanguage,
    priority: request.priority,
  }));
}

beforeEach(() => {
  document.body.replaceChildren();
  requests = [];
  observed = [];
  languages = {};
  translator = createTextTranslator(HOST, {
    translateTexts: (request) =>
      new Promise((resolve) => {
        requests.push({ request, finish: resolve });
      }),
    detectLanguage: async (text) => (text in languages ? (languages[text] ?? null) : 'en'),
    createProximityObserver: (callback) => {
      proximityCallback = callback;
      return { observe: (element) => observed.push(element), unobserve: vi.fn(), disconnect: vi.fn() };
    },
  });
});

afterEach(() => {
  translator.stop();
});

describe('createTextTranslator', () => {
  it('translates the sentences near the screen, those on screen first, keeping links', async () => {
    const link = h('a', { href: '/mundo' }, ['world']);
    const first = h('p', {}, ['Hello ', link]);
    const second = h('p', {}, ['Second paragraph']);
    const far = h('p', {}, ['Far away']);
    document.body.append(first, second, far);
    translator.applySettings(textSettings());

    await move([second, { near: true }], [first, { near: true, visible: true }]);

    expect(sent()).toEqual([
      { texts: ['Hello <0>world</0>'], sourceLanguage: 'en', priority: 'visible' },
      { texts: ['Second paragraph'], sourceLanguage: 'en', priority: 'prefetch' },
    ]);
    requests[0]?.finish({ state: 'translated', translations: ['Olá <0>mundo</0>'] });
    await move();

    expect(first.textContent).toBe('Olá mundo');
    expect(first.querySelector('a')).toBe(link);
    expect(far.textContent).toBe('Far away');
  });

  it('sends each language apart and leaves alone what is already in the target language', async () => {
    const paragraphs = ['Bonjour tout le monde', 'Hello there', 'Texto já em português', 'Good morning', 'Ok'].map(
      (text) => h('p', {}, [text]),
    );
    languages = { 'Bonjour tout le monde': 'fr', 'Texto já em português': 'pt', Ok: null };
    document.body.append(...paragraphs);
    translator.applySettings(textSettings());

    await move(...paragraphs.map((paragraph): [Element, ProximityChange] => [paragraph, { near: true }]));
    // Two requests at a time: the third one goes when they are answered.
    for (const pending of [...requests]) {
      pending.finish({ state: 'translated', translations: pending.request.texts });
    }
    await move();

    expect(sent()).toEqual([
      { texts: ['Bonjour tout le monde'], sourceLanguage: 'fr', priority: 'prefetch' },
      { texts: ['Hello there', 'Good morning'], sourceLanguage: 'en', priority: 'prefetch' },
      { texts: ['Ok'], sourceLanguage: 'auto', priority: 'prefetch' },
    ]);
  });

  it('sends the main text on screen first, in small requests', async () => {
    const menu = h('nav', {}, Array.from({ length: 3 }, (_, index) => h('p', {}, [`Menu item ${index}`])));
    const article = h('article', {}, Array.from({ length: BATCH_LIMITS.visible.texts + 2 }, (_, index) => h('p', {}, [`Story line ${index}`])));
    document.body.append(menu, article);
    translator.applySettings(textSettings());

    await move(...[...menu.children, ...article.children].map((element): [Element, ProximityChange] => [element, { near: true, visible: true }]));

    expect(sent().map((request) => request.texts)).toEqual([
      Array.from({ length: BATCH_LIMITS.visible.texts }, (_, index) => `Story line ${index}`),
      ['Story line 8', 'Story line 9', 'Menu item 0', 'Menu item 1', 'Menu item 2'],
    ]);
  });

  it('shows the original on request and the translation again', async () => {
    const paragraph = h('p', {}, ['Hello world']);
    document.body.append(paragraph);
    translator.applySettings(textSettings());
    await move([paragraph, { near: true, visible: true }]);
    requests[0]?.finish({ state: 'translated', translations: ['Olá mundo'] });
    await move();

    translator.setShowingOriginal(true);
    expect(paragraph.textContent).toBe('Hello world');
    expect(translator.showingOriginal()).toBe(true);

    translator.setShowingOriginal(false);
    expect(paragraph.textContent).toBe('Olá mundo');
  });

  it('translates the text the page adds later', async () => {
    document.body.append(h('p', {}, ['First comment']));
    translator.applySettings(textSettings());
    const added = h('p', {}, ['A new comment']);

    document.body.append(added);

    await vi.waitFor(() => expect(observed).toContain(added));
    await move([added, { near: true }]);
    expect(sent()).toEqual([{ texts: ['A new comment'], sourceLanguage: 'en', priority: 'prefetch' }]);
  });

  it('keeps a sentence as it is when the translation lost its markers', async () => {
    const paragraph = h('p', {}, ['Read ', h('b', {}, ['this'])]);
    document.body.append(paragraph);
    translator.applySettings(textSettings());
    await move([paragraph, { near: true, visible: true }]);

    requests[0]?.finish({ state: 'translated', translations: ['Leia isto'] });
    await move();

    expect(paragraph.textContent).toBe('Read this');
  });

  it('tries the failed sentences again when asked', async () => {
    const paragraph = h('p', {}, ['Hello world']);
    document.body.append(paragraph);
    translator.applySettings(textSettings());
    await move([paragraph, { near: true }]);
    requests[0]?.finish({ state: 'error', reason: 'Servidor não encontrado.' });
    await move();

    translator.retryFailed();

    expect(sent()).toHaveLength(2);
  });

  it('puts the page back and ignores late answers when the text is turned off', async () => {
    const translated = h('p', {}, ['Hello world']);
    const pending = h('p', {}, ['Still waiting']);
    document.body.append(translated, pending);
    translator.applySettings(textSettings());
    await move([translated, { near: true, visible: true }]);
    requests[0]?.finish({ state: 'translated', translations: ['Olá mundo'] });
    await move([pending, { near: true }]);

    translator.applySettings(textSettings(false));
    requests[1]?.finish({ state: 'translated', translations: ['Ainda esperando'] });
    await move();

    expect(translated.textContent).toBe('Hello world');
    expect(pending.textContent).toBe('Still waiting');
    expect(translator.isActive()).toBe(false);
  });
});

describe('detectTextLanguage', () => {
  it('trusts only reliable answers of the browser detector', async () => {
    const detect = vi.spyOn(fakeBrowser.i18n, 'detectLanguage');
    detect.mockResolvedValueOnce({ isReliable: true, languages: [{ language: 'ja', percentage: 97 }] } as never);
    detect.mockResolvedValueOnce({ isReliable: false, languages: [{ language: 'en', percentage: 40 }] } as never);
    detect.mockResolvedValueOnce({ isReliable: true, languages: [{ language: 'und', percentage: 100 }] } as never);

    expect(await detectTextLanguage('今日は')).toBe('ja');
    expect(await detectTextLanguage('Ok')).toBeNull();
    expect(await detectTextLanguage('1234')).toBeNull();
  });
});
