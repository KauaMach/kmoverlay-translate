import { afterEach, describe, expect, it, vi } from 'vitest';
import { PAGE_IMAGE_UNREADABLE_REASON, inliningPageBlobs } from '@/entrypoints/content/page-blobs';
import type { TranslationStarter } from '@/entrypoints/content/translation-port';
import type { TranslateImageRequest } from '@/utils/messages';

const BLOB_URL = 'blob:https://leitor.exemplo/5b8a2c1e';
const WEB_URL = 'https://leitor.exemplo/p2.png';
const IMAGE_BYTES = new Uint8Array([137, 80, 78, 71]);

function request(...urls: string[]): TranslateImageRequest {
  return {
    images: urls.map((url) => ({ url, context: false })),
    sourceLanguage: 'en',
    targetLanguage: 'pt-BR',
    priority: 'visible',
  };
}

function fakeStarter() {
  const cancel = vi.fn();
  const start = vi.fn<TranslationStarter>(() => ({ cancel }));
  return { start, cancel };
}

const readBlob = vi.fn<typeof fetch>(async () => new Response(new Blob([IMAGE_BYTES], { type: 'image/png' })));

afterEach(() => {
  vi.restoreAllMocks();
  readBlob.mockClear();
});

describe('inliningPageBlobs', () => {
  it('starts requests without page blobs right away', () => {
    const { start } = fakeStarter();
    const onResult = vi.fn();

    inliningPageBlobs(start, readBlob)(request(WEB_URL), onResult);

    expect(start).toHaveBeenCalledExactlyOnceWith(request(WEB_URL), onResult);
    expect(readBlob).not.toHaveBeenCalled();
  });

  it('sends the bytes of blob: images as data URLs', async () => {
    const { start } = fakeStarter();

    inliningPageBlobs(start, readBlob)(request(BLOB_URL, WEB_URL), vi.fn());

    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
    expect(start.mock.calls[0]?.[0].images).toEqual([
      { url: 'data:image/png;base64,iVBORw==', context: false },
      { url: WEB_URL, context: false },
    ]);
  });

  it('does not start, or stops, a request cancelled by the page', async () => {
    const early = fakeStarter();
    inliningPageBlobs(early.start, readBlob)(request(BLOB_URL), vi.fn()).cancel();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(early.start).not.toHaveBeenCalled();

    const late = fakeStarter();
    const handle = inliningPageBlobs(late.start, readBlob)(request(BLOB_URL), vi.fn());
    await vi.waitFor(() => expect(late.start).toHaveBeenCalledOnce());
    handle.cancel();
    expect(late.cancel).toHaveBeenCalledOnce();
  });

  it('reports a blob the page already revoked', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { start } = fakeStarter();
    const onResult = vi.fn();
    const revoked = vi.fn<typeof fetch>(async () => {
      throw new TypeError('NetworkError when attempting to fetch resource.');
    });

    inliningPageBlobs(start, revoked)(request(BLOB_URL), onResult);

    await vi.waitFor(() =>
      expect(onResult).toHaveBeenCalledExactlyOnceWith({ state: 'error', reason: PAGE_IMAGE_UNREADABLE_REASON }),
    );
    expect(start).not.toHaveBeenCalled();
  });
});
