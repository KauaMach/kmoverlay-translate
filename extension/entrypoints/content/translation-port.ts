import { browser, type Browser } from 'wxt/browser';
import {
  KEEP_ALIVE_MESSAGE,
  TRANSLATE_PORT_NAME,
  isTranslateImageResult,
  type TranslateImageRequest,
  type TranslateImageResult,
} from '@/utils/messages';

export const CONNECTION_LOST_REASON = 'A extensão parou de responder; recarregue a página.';
export const INVALID_ANSWER_REASON = 'Resposta inválida da extensão.';
/** Half of the idle time after which browsers stop the background. */
export const KEEP_ALIVE_INTERVAL_MS = 15_000;
/**
 * New ports opened when the background stops before answering (a crash, or a
 * browser that stopped it anyway). The new port starts it again, and the
 * server keeps the work already done, so the request picks up where it was.
 */
export const MAX_RECONNECTIONS = 2;

/** A translation in progress; cancelling it stops the work in the background. */
export interface TranslationHandle {
  cancel(): void;
}

/** Starts the translation of one image and calls `onResult` exactly once (unless cancelled). */
export type TranslationStarter = (
  request: TranslateImageRequest,
  onResult: (result: TranslateImageResult) => void,
) => TranslationHandle;

/**
 * Opens one port per request. The background answers once and closes it;
 * closing it from here cancels the download and the server call. While it
 * waits, the port carries keep-alive messages so the background is not stopped.
 */
export const startTranslation: TranslationStarter = (request, onResult) => {
  let port: Browser.runtime.Port | null = null;
  let settled = false;
  let reconnections = 0;

  const settle = (result: TranslateImageResult): void => {
    if (!settled) {
      settled = true;
      clearInterval(keepAlive);
      onResult(result);
    }
  };

  const handleDisconnect = (): void => {
    if (settled) {
      return;
    }
    if (reconnections < MAX_RECONNECTIONS) {
      reconnections += 1;
      open();
      return;
    }
    settle({ state: 'error', reason: CONNECTION_LOST_REASON });
  };

  const open = (): void => {
    let opened: Browser.runtime.Port;
    try {
      opened = browser.runtime.connect({ name: TRANSLATE_PORT_NAME });
    } catch (error) {
      // The extension was updated or removed: this page keeps an old script that cannot reach it.
      console.error('KMOverlay: could not reach the extension.', error);
      settle({ state: 'error', reason: CONNECTION_LOST_REASON });
      return;
    }
    port = opened;
    opened.onMessage.addListener((message: unknown) => {
      settle(isTranslateImageResult(message) ? message : { state: 'error', reason: INVALID_ANSWER_REASON });
    });
    // The background answers before closing; closing without an answer means it stopped.
    opened.onDisconnect.addListener(handleDisconnect);
    opened.postMessage(request);
  };

  const sendKeepAlive = (): void => {
    try {
      port?.postMessage(KEEP_ALIVE_MESSAGE);
    } catch (error) {
      // The port closed and its disconnect event, which reconnects, has not run yet.
      console.debug('KMOverlay: keep-alive skipped on a closed port.', error);
    }
  };

  const keepAlive = setInterval(sendKeepAlive, KEEP_ALIVE_INTERVAL_MS);
  open();

  return {
    cancel() {
      if (!settled) {
        settled = true;
        clearInterval(keepAlive);
        port?.disconnect();
      }
    },
  };
};
