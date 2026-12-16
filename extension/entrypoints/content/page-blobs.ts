import type { TranslateImageRequest } from '@/utils/messages';
import type { TranslationHandle, TranslationStarter } from './translation-port';

export const PAGE_IMAGE_UNREADABLE_REASON = 'Não foi possível ler a imagem na página.';

const BLOB_PROTOCOL = 'blob:';

/**
 * Wraps a starter so images at `blob:` addresses travel as `data:` URLs.
 * Those addresses belong to the page that made them: only this script can
 * read them, not the background. Requests without them start right away.
 */
export function inliningPageBlobs(start: TranslationStarter, fetchFunction: typeof fetch = fetch): TranslationStarter {
  return (request, onResult) => {
    if (!request.images.some((entry) => entry.url.startsWith(BLOB_PROTOCOL))) {
      return start(request, onResult);
    }
    let inner: TranslationHandle | null = null;
    let cancelled = false;
    inlinePageBlobs(request, fetchFunction).then(
      (inlined) => {
        if (!cancelled) {
          inner = start(inlined, onResult);
        }
      },
      (error: unknown) => {
        // The page revoked the address (it moved to another chapter) or the read failed.
        console.error('KMOverlay: could not read an image of the page.', error);
        if (!cancelled) {
          onResult({ state: 'error', reason: PAGE_IMAGE_UNREADABLE_REASON });
        }
      },
    );
    return {
      cancel() {
        cancelled = true;
        inner?.cancel();
      },
    };
  };
}

async function inlinePageBlobs(request: TranslateImageRequest, fetchFunction: typeof fetch): Promise<TranslateImageRequest> {
  const images = await Promise.all(
    request.images.map(async (entry) =>
      entry.url.startsWith(BLOB_PROTOCOL) ? { ...entry, url: await readAsDataUrl(entry.url, fetchFunction) } : entry,
    ),
  );
  return { ...request, images };
}

async function readAsDataUrl(url: string, fetchFunction: typeof fetch): Promise<string> {
  const response = await fetchFunction(url);
  if (!response.ok) {
    throw new Error(`Reading ${url} answered HTTP ${response.status}.`);
  }
  const blob = await response.blob();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error('The image could not be read.'));
    reader.readAsDataURL(blob);
  });
}
