import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { MIN_IMAGE_SIDE_PX, isLargeEnough, translatableImageUrl } from '@/entrypoints/content/image-candidates';
import { STRIP_MAX_GAP_PX, continuesStrip } from '@/entrypoints/content/strip-neighbors';
import { TranslationQueue } from '@/entrypoints/content/translation-queue';
import {
  CONNECTION_LOST_REASON,
  INVALID_ANSWER_REASON,
  KEEP_ALIVE_INTERVAL_MS,
  MAX_RECONNECTIONS,
  startTranslation,
} from '@/entrypoints/content/translation-port';
import type { TranslateImageRequest, TranslateImageResult } from '@/utils/messages';

const TRANSLATED: TranslateImageResult = {
  state: 'translated',
  images: [{ width: 800, height: 1200, patches: [{ x: 0, y: 0, width: 10, height: 10, dataUrl: 'data:image/webp;base64,AA' }] }],
};
const REQUEST: TranslateImageRequest = {
  images: [{ url: 'https://leitor.exemplo/p1.png', context: false }],
  sourceLanguage: 'en',
  targetLanguage: 'pt-BR',
  priority: 'visible',
};

describe('TranslationQueue', () => {
  it('sends images on screen first, then follows the page order', () => {
    const queue = new TranslationQueue<string>();
    queue.add('page-3', false, 3000);
    queue.add('page-1', false, 1000);
    queue.add('page-2', true, 2000);

    expect(queue.ordered()).toEqual(['page-2', 'page-1', 'page-3']);
    expect(queue.position('page-1')).toBe(2);

    queue.setVisible('page-3', true);
    expect(queue.takeNext()).toBe('page-2');
    expect(queue.takeNext()).toBe('page-3');
    expect(queue.position('page-3')).toBeNull();
    expect(queue.size).toBe(1);
  });

  it('removes and clears items', () => {
    const queue = new TranslationQueue<string>();
    queue.add('a', false, 1);
    queue.add('b', false, 2);

    queue.remove('a');
    expect(queue.has('a')).toBe(false);
    queue.clear();
    expect(queue.takeNext()).toBeUndefined();
  });
});

describe('image candidates', () => {
  function image(src: string, width: number, height: number): HTMLImageElement {
    const element = document.createElement('img');
    element.setAttribute('src', src);
    Object.defineProperty(element, 'naturalWidth', { value: width });
    Object.defineProperty(element, 'naturalHeight', { value: height });
    return element;
  }

  it('keeps pages and strip slices, not icons', () => {
    expect(isLargeEnough(image('page.png', 800, 1200))).toBe(true);
    expect(isLargeEnough(image('slice.png', MIN_IMAGE_SIDE_PX, MIN_IMAGE_SIDE_PX))).toBe(true);
    expect(isLargeEnough(image('avatar.png', 64, 64))).toBe(false);
    expect(isLargeEnough(image('banner.png', 900, 120))).toBe(false);
  });

  it('returns an absolute URL and skips what the extension cannot read', () => {
    // `currentSrc` is already resolved against the page, as in browsers.
    expect(translatableImageUrl(image('/pages/1.png', 1, 1))).toBe(new URL('/pages/1.png', document.baseURI).href);
    expect(translatableImageUrl(image('data:image/png;base64,AAAA', 1, 1))).toBe('data:image/png;base64,AAAA');
    expect(translatableImageUrl(image('blob:https://leitor.exemplo/123', 1, 1))).toBe('blob:https://leitor.exemplo/123');
    expect(translatableImageUrl(image('chrome-extension://abcdef/page.png', 1, 1))).toBeNull();
    expect(translatableImageUrl(document.createElement('img'))).toBeNull();
  });
});

describe('startTranslation', () => {
  interface FakePort {
    postMessage: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
    answer(message: unknown): void;
    close(): void;
  }

  function createPort(): FakePort & { port: unknown } {
    const messageListeners: Array<(message: unknown) => void> = [];
    const disconnectListeners: Array<() => void> = [];
    const port = {
      name: 'translate-image',
      postMessage: vi.fn(),
      disconnect: vi.fn(),
      onMessage: { addListener: (listener: (message: unknown) => void) => messageListeners.push(listener) },
      onDisconnect: { addListener: (listener: () => void) => disconnectListeners.push(listener) },
    };
    return {
      port,
      postMessage: port.postMessage,
      disconnect: port.disconnect,
      answer: (message) => messageListeners.forEach((listener) => listener(message)),
      close: () => disconnectListeners.forEach((listener) => listener()),
    };
  }

  /** Every `runtime.connect` gets the next port of the list. */
  function fakePorts(count: number): FakePort[] {
    const ports = Array.from({ length: count }, createPort);
    const connect = vi.spyOn(fakeBrowser.runtime, 'connect');
    for (const { port } of ports) {
      connect.mockReturnValueOnce(port as never);
    }
    return ports;
  }

  function fakePort(): FakePort {
    const [port] = fakePorts(1);
    return port!;
  }

  beforeEach(() => {
    fakeBrowser.reset();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends the request and reports the answer once', () => {
    const port = fakePort();
    const onResult = vi.fn();

    startTranslation(REQUEST, onResult);
    port.answer(TRANSLATED);
    port.close();

    expect(port.postMessage).toHaveBeenCalledWith(REQUEST);
    expect(onResult).toHaveBeenCalledOnce();
    expect(onResult).toHaveBeenCalledWith(TRANSLATED);
  });

  it('asks again on a new port when the background stops, then gives up', () => {
    const ports = fakePorts(MAX_RECONNECTIONS + 1);
    const onResult = vi.fn();

    startTranslation(REQUEST, onResult);
    for (const port of ports.slice(0, -1)) {
      port.close();
      expect(onResult).not.toHaveBeenCalled();
    }
    ports.at(-1)?.close();

    expect(ports.map((port) => port.postMessage.mock.calls[0]?.[0])).toEqual(ports.map(() => REQUEST));
    expect(onResult).toHaveBeenCalledExactlyOnceWith({ state: 'error', reason: CONNECTION_LOST_REASON });
  });

  it('gets the answer on the port opened after a lost connection', () => {
    const [first, second] = fakePorts(2);
    const onResult = vi.fn();

    startTranslation(REQUEST, onResult);
    first?.close();
    second?.answer(TRANSLATED);

    expect(onResult).toHaveBeenCalledExactlyOnceWith(TRANSLATED);
  });

  it('keeps the background awake while it waits, and stops once answered', () => {
    vi.useFakeTimers();
    const port = fakePort();

    startTranslation(REQUEST, vi.fn());
    vi.advanceTimersByTime(KEEP_ALIVE_INTERVAL_MS * 2);
    expect(port.postMessage.mock.calls.map(([message]) => message)).toEqual([
      REQUEST,
      { type: 'keep-alive' },
      { type: 'keep-alive' },
    ]);

    port.answer({ state: 'error', reason: 'Servidor não encontrado.' });
    vi.advanceTimersByTime(KEEP_ALIVE_INTERVAL_MS * 2);
    expect(port.postMessage).toHaveBeenCalledTimes(3);
  });

  it('reports an invalid answer as an error', () => {
    const invalid = fakePort();
    const onInvalid = vi.fn();
    startTranslation(REQUEST, onInvalid);
    invalid.answer({ state: 'done' });
    expect(onInvalid).toHaveBeenCalledWith({ state: 'error', reason: INVALID_ANSWER_REASON });
  });

  it('closes the port on cancel and ignores what comes after', () => {
    const port = fakePort();
    const onResult = vi.fn();

    const handle = startTranslation(REQUEST, onResult);
    handle.cancel();
    port.answer(TRANSLATED);

    expect(port.disconnect).toHaveBeenCalledOnce();
    expect(onResult).not.toHaveBeenCalled();
  });
});

describe('continuesStrip', () => {
  const slice = (top: number, left = 100, width = 720) => ({ left, top, bottom: top + 1000, width });

  it('joins slices that touch in the same column', () => {
    expect(continuesStrip(slice(0), slice(1000))).toBe(true);
    expect(continuesStrip(slice(0), slice(1000 + STRIP_MAX_GAP_PX))).toBe(true);
    expect(continuesStrip(slice(0), slice(999))).toBe(true);
  });

  it('keeps apart pages with a gap, another column or another width', () => {
    expect(continuesStrip(slice(0), slice(1000 + STRIP_MAX_GAP_PX + 1))).toBe(false);
    expect(continuesStrip(slice(0), slice(1000, 400))).toBe(false);
    expect(continuesStrip(slice(0), slice(1000, 100, 600))).toBe(false);
    expect(continuesStrip(slice(1000), slice(0))).toBe(false);
    expect(continuesStrip({ left: 0, top: 0, bottom: 0, width: 0 }, slice(0))).toBe(false);
  });
});
