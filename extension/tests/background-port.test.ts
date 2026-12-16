import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Browser } from 'wxt/browser';
import { handleTranslationPort } from '@/entrypoints/background';
import {
  KEEP_ALIVE_MESSAGE,
  TRANSLATE_PORT_NAME,
  type TranslateImageRequest,
  type TranslateImageResult,
} from '@/utils/messages';
import { translateImage } from '@/utils/translation-client';

vi.mock('@/utils/translation-client', () => ({ translateImage: vi.fn() }));

const PAGE_URL = 'https://leitor.exemplo/capitulo-1';
const REQUEST: TranslateImageRequest = {
  images: [{ url: 'https://leitor.exemplo/p1.png', context: false }],
  sourceLanguage: 'en',
  targetLanguage: 'pt-BR',
  priority: 'visible',
};
const RESULT: TranslateImageResult = { state: 'translated', images: [{ width: 800, height: 1200, patches: [] }] };

interface PortHarness {
  port: Browser.runtime.Port;
  postMessage: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
  send(message: unknown): void;
}

/** The background side of a port opened by a content script. */
function openPort(): PortHarness {
  const messageListeners: Array<(message: unknown) => void> = [];
  const postMessage = vi.fn();
  const disconnect = vi.fn();
  const port = {
    name: TRANSLATE_PORT_NAME,
    sender: { url: PAGE_URL },
    postMessage,
    disconnect,
    onMessage: { addListener: (listener: (message: unknown) => void) => messageListeners.push(listener) },
    onDisconnect: { addListener: vi.fn() },
  };
  handleTranslationPort(port as unknown as Browser.runtime.Port);
  return {
    port: port as unknown as Browser.runtime.Port,
    postMessage,
    disconnect,
    send: (message) => messageListeners.forEach((listener) => listener(message)),
  };
}

describe('handleTranslationPort (background)', () => {
  beforeEach(() => {
    vi.mocked(translateImage).mockReset();
  });

  it('ignores keep-alive messages and answers the request with the page as Referer', async () => {
    vi.mocked(translateImage).mockResolvedValue(RESULT);
    const harness = openPort();

    harness.send(KEEP_ALIVE_MESSAGE);
    expect(translateImage).not.toHaveBeenCalled();
    harness.send(REQUEST);
    harness.send(KEEP_ALIVE_MESSAGE);

    expect(translateImage).toHaveBeenCalledExactlyOnceWith(REQUEST, {
      signal: expect.any(AbortSignal),
      pageUrl: PAGE_URL,
    });
    await vi.waitFor(() => expect(harness.postMessage).toHaveBeenCalledExactlyOnceWith(RESULT));
    expect(harness.disconnect).toHaveBeenCalledOnce();
  });

  it('closes the port and cancels the work when a second request arrives', () => {
    vi.mocked(translateImage).mockReturnValue(new Promise(() => undefined));
    const harness = openPort();

    harness.send(REQUEST);
    harness.send(REQUEST);

    const signal = vi.mocked(translateImage).mock.calls[0]?.[1].signal;
    expect(translateImage).toHaveBeenCalledOnce();
    expect(signal?.aborted).toBe(true);
    expect(harness.disconnect).toHaveBeenCalledOnce();
    expect(harness.postMessage).not.toHaveBeenCalled();
  });

  it('closes the port on a message that is not a request', () => {
    const harness = openPort();

    harness.send({ type: 'translate-everything' });

    expect(translateImage).not.toHaveBeenCalled();
    expect(harness.disconnect).toHaveBeenCalledOnce();
  });
});
