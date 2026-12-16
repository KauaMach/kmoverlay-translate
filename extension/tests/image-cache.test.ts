import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import { deleteIndexedDatabase } from '@/entrypoints/options/cache-section';
import { createImageCache, IMAGE_CACHE_DATABASE_NAME, imageCacheKey } from '@/utils/image-cache';

const PATCH_URL = 'data:image/webp;base64,AAAA';
const PAGE = {
  image: {
    width: 800,
    height: 1200,
    patches: [
      { x: 10, y: 20, width: 100, height: 50, dataUrl: PATCH_URL },
      { x: 300, y: 900, width: 80, height: 40, dataUrl: PATCH_URL },
    ],
  },
  pipelineVersion: 'ocr-2+rapidocr-1+ollama:gemma3:4b:prompt-3',
};
/** Each data URL character counts as 2 bytes. */
const BYTES_PER_PAGE = 2 * PATCH_URL.length * 2;

describe('createImageCache', () => {
  it('keys pages by image hash and languages', () => {
    expect(imageCacheKey('abc', 'en', 'pt-BR')).toBe('abc|en|pt-BR');
  });

  it('stores and returns translated pages, and counts them', async () => {
    const cache = createImageCache({ factory: new IDBFactory() });

    expect(await cache.get('missing')).toBeNull();
    await cache.put('page-1', PAGE);
    await cache.put('page-2', PAGE);

    expect(await cache.get('page-1')).toEqual(PAGE);
    expect(await cache.stats()).toEqual({ pages: 2, bytes: 2 * BYTES_PER_PAGE });
  });

  it('drops the least recently used pages beyond the size limit', async () => {
    let clock = 0;
    const cache = createImageCache({
      factory: new IDBFactory(),
      maxBytes: 2 * BYTES_PER_PAGE,
      now: () => ++clock,
    });
    await cache.put('old', PAGE);
    await cache.put('used', PAGE);
    await cache.get('old'); // reading it makes it recent again

    await cache.put('new', PAGE);

    expect(await cache.get('used')).toBeNull();
    expect(await cache.get('old')).toEqual(PAGE);
    expect(await cache.get('new')).toEqual(PAGE);
    expect((await cache.stats()).pages).toBe(2);
  });

  it('lets the options page delete it and works again afterwards', async () => {
    const factory = new IDBFactory();
    const cache = createImageCache({ factory });
    await cache.put('page-1', PAGE);

    // The open connection closes itself, so the deletion is not blocked.
    await expect(deleteIndexedDatabase(IMAGE_CACHE_DATABASE_NAME, factory)).resolves.toBe('deleted');

    expect(await cache.get('page-1')).toBeNull();
    await cache.put('page-2', PAGE);
    expect(await cache.get('page-2')).toEqual(PAGE);
  });

  it('drops the whole pictures kept by the first version of the database', async () => {
    const factory = new IDBFactory();
    await createFirstVersion(factory, { key: 'old-page', imageDataUrl: PATCH_URL });
    const cache = createImageCache({ factory });

    expect(await cache.get('old-page')).toBeNull();
    expect(await cache.stats()).toEqual({ pages: 0, bytes: 0 });
    await cache.put('page-1', PAGE);
    expect(await cache.get('page-1')).toEqual(PAGE);
  });
});

/** The database as the first version of the extension left it, with one page. */
function createFirstVersion(factory: IDBFactory, image: { key: string; imageDataUrl: string }): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = factory.open(IMAGE_CACHE_DATABASE_NAME, 1);
    request.onupgradeneeded = () => {
      const entries = request.result.createObjectStore('entries', { keyPath: 'key' });
      const images = request.result.createObjectStore('images', { keyPath: 'key' });
      entries.put({ key: image.key, pipelineVersion: 'ocr-1', size: image.imageDataUrl.length * 2, lastUsed: 1 });
      images.put(image);
    };
    request.onsuccess = () => {
      request.result.close();
      resolve();
    };
    request.onerror = () => reject(request.error);
  });
}
