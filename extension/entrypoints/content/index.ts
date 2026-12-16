import { browser } from 'wxt/browser';
import { defineContentScript } from 'wxt/utils/define-content-script';
import { isContentRequest, reportQueueSize, requestTextTranslation, type PageStatus } from '@/utils/messages';
import { loadSettings, watchSettings, type Settings } from '@/utils/settings';
import { inliningPageBlobs } from './page-blobs';
import { createPageTranslator } from './page-translator';
import { createProximityObserver } from './proximity-observer';
import { createTextTranslator, detectTextLanguage } from './text-translator';
import { startTranslation } from './translation-port';

/** Marks the page once the script runs, because the background may inject it again. */
const STARTED_FLAG = '__kmoverlayPageTranslatorStarted';

type ContentScope = typeof globalThis & { [STARTED_FLAG]?: boolean };

export default defineContentScript({
  // Registered by the background only on the sites the user turned on (see utils/content-script-registration.ts).
  registration: 'runtime',
  main(context) {
    const scope = globalThis as ContentScope;
    if (scope[STARTED_FLAG]) {
      return;
    }
    scope[STARTED_FLAG] = true;

    const translator = createPageTranslator(location.hostname, {
      startTranslation: inliningPageBlobs(startTranslation),
      createProximityObserver,
      reportQueueSize: (pending) => {
        reportQueueSize(pending).catch((error: unknown) => {
          console.error('KMOverlay: could not update the badge.', error);
        });
      },
    });

    const textTranslator = createTextTranslator(location.hostname, {
      translateTexts: requestTextTranslation,
      detectLanguage: detectTextLanguage,
      createProximityObserver,
    });

    // Images and text show the original together.
    const toggleOriginal = (): void => {
      const imageStatus = translator.pageStatus();
      const showOriginal = !(imageStatus?.showingOriginal ?? textTranslator.showingOriginal());
      if (imageStatus !== null) {
        translator.toggleOriginal();
      }
      textTranslator.setShowingOriginal(showOriginal);
    };

    const pageStatus = (): PageStatus | null => {
      const imageStatus = translator.pageStatus();
      if (imageStatus !== null || !textTranslator.isActive()) {
        return imageStatus;
      }
      return { translatedImages: 0, totalImages: 0, showingOriginal: textTranslator.showingOriginal() };
    };

    const handleMessage = (message: unknown, _sender: unknown, sendResponse: (response: unknown) => void) => {
      if (!isContentRequest(message)) {
        return undefined;
      }
      if (message.type === 'toggle-original') {
        toggleOriginal();
      } else if (message.type === 'retry-failed') {
        translator.retryFailed();
        textTranslator.retryFailed();
      }
      const status = pageStatus();
      // While the site is off there is nothing to report: no answer means "no translator" to the popup.
      if (status !== null) {
        sendResponse(status);
      }
      return undefined;
    };

    browser.runtime.onMessage.addListener(handleMessage);
    const applySettings = (settings: Settings): void => {
      translator.applySettings(settings);
      textTranslator.applySettings(settings);
    };
    const stopWatching = watchSettings(applySettings);
    loadSettings().then(
      applySettings,
      (error: unknown) => console.error('KMOverlay: could not load the settings.', error),
    );

    // An extension update or reload invalidates this script; a new one takes over.
    context.onInvalidated(() => {
      translator.stop();
      textTranslator.stop();
      stopWatching();
      browser.runtime.onMessage.removeListener(handleMessage);
      scope[STARTED_FLAG] = false;
    });
  },
});
