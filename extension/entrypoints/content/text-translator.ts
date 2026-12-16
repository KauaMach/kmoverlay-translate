import { browser } from 'wxt/browser';
import type { TargetLanguage } from '@/utils/languages';
import type { TranslateTextRequest, TranslateTextResult } from '@/utils/messages';
import { getSite, type Settings } from '@/utils/settings';
import type { ProximityCallback, ProximityChange, ProximityObserver } from './proximity-observer';
import { findTextRuns, isInPlace, showOriginal, showTranslation, type TextRun } from './text-runs';

/**
 * Size of a request. Text on screen goes in small requests, so it shows bit
 * by bit (a long paragraph goes alone); text ahead of the reader goes in
 * larger ones, which the model translates faster per sentence (measured with
 * gemma3:4b: 1 short text in 1.5 s, 64 in 26 s, 5 long paragraphs in 26 s).
 */
export const BATCH_LIMITS = {
  visible: { texts: 8, characters: 600 },
  prefetch: { texts: 24, characters: 3000 },
} as const;
/** The main text of the page goes before menus and sidebars on screen. */
const MAIN_CONTENT_SELECTOR = 'main, article, [role="main"]';
/** Requests at the same time: the server translates one while the next one waits ready. */
export const MAX_TEXT_REQUESTS_IN_FLIGHT = 2;
/** New text is gathered for a moment, so a page that adds a list item by item is scanned once. */
export const MUTATION_SCAN_DELAY_MS = 250;
/** Sent when the language of a sentence is unknown: the model reads each one as it is. */
export const AUTO_LANGUAGE = 'auto';

/** Browser features the text translator uses, replaceable in tests. */
export interface TextTranslatorDependencies {
  translateTexts(request: TranslateTextRequest): Promise<TranslateTextResult>;
  /** Language of a text ("en", "zh-TW"…), or `null` when it cannot be told reliably. */
  detectLanguage(text: string): Promise<string | null>;
  createProximityObserver(callback: ProximityCallback): ProximityObserver;
}

/** Translates the text of the current page while the site and its text are turned on. */
export interface TextTranslator {
  /** Follows the settings: turning the text off puts the original back. */
  applySettings(settings: Settings): void;
  isActive(): boolean;
  showingOriginal(): boolean;
  setShowingOriginal(value: boolean): void;
  /** Sends again the sentences whose translation failed (e.g. the server was off). */
  retryFailed(): void;
  stop(): void;
}

type RunStatus = 'waiting' | 'detecting' | 'queued' | 'translating' | 'translated' | 'skipped' | 'error';

interface TrackedRun {
  run: TextRun;
  status: RunStatus;
  near: boolean;
  visible: boolean;
  /** Detected language, or {@link AUTO_LANGUAGE}. */
  language: string;
  translation: string | null;
  /** Position in the page, as found. */
  order: number;
  /** Inside the main text of the page (not a menu or a sidebar). */
  main: boolean;
}

/**
 * Creates the text translator for the page of `host`. Sentences near the
 * screen are translated, those on screen first, in requests that share one
 * source language, so a page that mixes languages gets each one right.
 * Sentences already in the target language are left alone.
 */
export function createTextTranslator(host: string, dependencies: TextTranslatorDependencies): TextTranslator {
  const tracked = new Set<TrackedRun>();
  const byElement = new Map<Element, TrackedRun[]>();
  /** Nodes already in a sentence or written by the extension: scans skip them. */
  let claimed = new WeakSet<Node>();
  let target: TargetLanguage | null = null;
  let original = false;
  let proximity: ProximityObserver | null = null;
  let mutations: MutationObserver | null = null;
  let pendingRoots = new Set<Element>();
  let removalsSeen = false;
  let scanTimer: ReturnType<typeof setTimeout> | null = null;
  let inFlight = 0;
  let nextOrder = 0;
  /** Sentences that came near the screen in this round, waiting for their language. */
  let detectionQueue: TrackedRun[] = [];
  let detectionScheduled = false;
  /** Changes when the work starts over: answers to older requests are dropped. */
  let generation = 0;

  /** Changes the page and forgets the mutation records it caused (keeping those of the page). */
  function write(change: () => void): void {
    const pending = mutations?.takeRecords() ?? [];
    if (pending.length > 0) {
      noteMutations(pending);
    }
    change();
    mutations?.takeRecords();
  }

  function track(run: TextRun): void {
    const item: TrackedRun = {
      run,
      status: 'waiting',
      near: false,
      visible: false,
      language: AUTO_LANGUAGE,
      translation: null,
      order: nextOrder,
      main: run.parent.closest(MAIN_CONTENT_SELECTOR) !== null,
    };
    nextOrder += 1;
    for (const node of run.original) {
      claimed.add(node);
    }
    tracked.add(item);
    const siblings = byElement.get(run.parent);
    if (siblings === undefined) {
      byElement.set(run.parent, [item]);
      proximity?.observe(run.parent);
    } else {
      siblings.push(item);
    }
  }

  function untrack(item: TrackedRun): void {
    tracked.delete(item);
    const siblings = byElement.get(item.run.parent)?.filter((other) => other !== item) ?? [];
    if (siblings.length === 0) {
      byElement.delete(item.run.parent);
      proximity?.unobserve(item.run.parent);
    } else {
      byElement.set(item.run.parent, siblings);
    }
  }

  function scan(root: Element): void {
    for (const run of findTextRuns(root, claimed)) {
      track(run);
    }
  }

  function handleProximity(element: Element, change: ProximityChange): void {
    for (const item of byElement.get(element) ?? []) {
      item.visible = change.visible ?? item.visible;
      item.near = change.near ?? item.near;
      if (item.near && item.status === 'waiting') {
        item.status = 'detecting';
        detectionQueue.push(item);
      }
    }
    if (detectionQueue.length > 0 && !detectionScheduled) {
      // The browser reports a scroll as many changes in a row: they are detected (and batched) together.
      detectionScheduled = true;
      queueMicrotask(detectQueued);
    }
    pump();
  }

  /** Detects the language of the waiting sentences, then queues them all at once. */
  function detectQueued(): void {
    detectionScheduled = false;
    const items = detectionQueue;
    detectionQueue = [];
    const started = generation;
    const detections = items.map((item) =>
      dependencies.detectLanguage(item.run.plainText).catch((error: unknown) => {
        console.error('KMOverlay: could not detect the language of a text.', error);
        return null;
      }),
    );
    Promise.all(detections).then((detected) => {
      const current = target;
      if (started !== generation || current === null) {
        return;
      }
      items.forEach((item, index) => queueDetected(item, detected[index] ?? null, current));
      pump();
    }, reportFailure);
  }

  function queueDetected(item: TrackedRun, language: string | null, targetLanguage: TargetLanguage): void {
    if (item.status !== 'detecting' || !tracked.has(item)) {
      return;
    }
    if (language !== null && sameLanguage(language, targetLanguage)) {
      item.status = 'skipped';
      return;
    }
    item.language = language ?? AUTO_LANGUAGE;
    item.status = 'queued';
  }

  function pump(): void {
    while (target !== null && inFlight < MAX_TEXT_REQUESTS_IN_FLIGHT) {
      const batch = nextBatch();
      if (batch.length === 0) {
        return;
      }
      send(batch, target);
    }
  }

  /**
   * The next sentences to send, all in one language: on screen first, the main
   * text before menus, then in page order.
   */
  function nextBatch(): TrackedRun[] {
    const ready = [...tracked]
      .filter((item) => item.status === 'queued' && item.near)
      .sort((a, b) => Number(b.visible) - Number(a.visible) || Number(b.main) - Number(a.main) || a.order - b.order);
    const first = ready[0];
    const limits = first?.visible ? BATCH_LIMITS.visible : BATCH_LIMITS.prefetch;
    const batch: TrackedRun[] = [];
    let characters = 0;
    for (const item of ready) {
      if (item.language !== first?.language || item.visible !== first.visible) {
        continue;
      }
      if (batch.length >= limits.texts || (batch.length > 0 && characters + item.run.source.length > limits.characters)) {
        break;
      }
      batch.push(item);
      characters += item.run.source.length;
    }
    return batch;
  }

  function send(batch: TrackedRun[], targetLanguage: TargetLanguage): void {
    inFlight += 1;
    const started = generation;
    for (const item of batch) {
      item.status = 'translating';
    }
    const first = batch[0];
    dependencies
      .translateTexts({
        type: 'translate-text',
        texts: batch.map((item) => item.run.source),
        sourceLanguage: first?.language ?? AUTO_LANGUAGE,
        targetLanguage,
        priority: first?.visible ? 'visible' : 'prefetch',
      })
      .then(
        (result) => finish(batch, started, result),
        (error: unknown) => {
          console.error('KMOverlay: could not reach the extension to translate the text.', error);
          finish(batch, started, { state: 'error', reason: String(error) });
        },
      );
  }

  function finish(batch: TrackedRun[], started: number, result: TranslateTextResult): void {
    if (started !== generation) {
      return;
    }
    inFlight -= 1;
    batch.forEach((item, index) => {
      if (!tracked.has(item) || item.status !== 'translating') {
        return;
      }
      const translation = result.state === 'translated' ? result.translations[index] : undefined;
      if (translation === undefined) {
        item.status = 'error';
        return;
      }
      item.translation = translation;
      item.status = 'translated';
      if (!original) {
        write(() => {
          // A translation that lost its markers, or a sentence the page replaced, is left as it is.
          if (!showTranslation(item.run, translation, claimed)) {
            item.status = 'skipped';
          }
        });
      }
    });
    pump();
  }

  function noteMutations(records: MutationRecord[]): void {
    for (const record of records) {
      for (const node of record.addedNodes) {
        const root = node instanceof Element ? node : node.parentElement;
        if (!claimed.has(node) && root !== null) {
          pendingRoots.add(root);
        }
      }
      removalsSeen ||= record.removedNodes.length > 0;
    }
    if (scanTimer === null && (pendingRoots.size > 0 || removalsSeen)) {
      scanTimer = setTimeout(scanChanges, MUTATION_SCAN_DELAY_MS);
    }
  }

  function scanChanges(): void {
    scanTimer = null;
    if (removalsSeen) {
      removalsSeen = false;
      for (const item of [...tracked]) {
        // The page removed or rewrote the sentence: its new text, if any, is scanned as new.
        if (!isInPlace(item.run)) {
          untrack(item);
        }
      }
    }
    const roots = [...pendingRoots].filter((root) => root.isConnected);
    pendingRoots = new Set();
    for (const root of roots) {
      scan(root);
    }
  }

  function setOriginal(value: boolean): void {
    original = value;
    write(() => {
      for (const item of tracked) {
        if (item.status !== 'translated' || item.translation === null) {
          continue;
        }
        if (value) {
          showOriginal(item.run);
        } else if (!showTranslation(item.run, item.translation, claimed)) {
          item.status = 'skipped';
        }
      }
    });
  }

  function activate(language: TargetLanguage): void {
    target = language;
    proximity = dependencies.createProximityObserver(handleProximity);
    mutations = new MutationObserver(noteMutations);
    mutations.observe(document.documentElement, { childList: true, subtree: true });
    if (document.body !== null) {
      scan(document.body);
    }
  }

  /** Puts the page back as it was and forgets every sentence. */
  function reset(): void {
    generation += 1;
    write(() => {
      for (const item of tracked) {
        showOriginal(item.run);
      }
    });
    tracked.clear();
    byElement.clear();
    claimed = new WeakSet();
    inFlight = 0;
    detectionQueue = [];
    pendingRoots = new Set();
    removalsSeen = false;
    if (scanTimer !== null) {
      clearTimeout(scanTimer);
      scanTimer = null;
    }
  }

  function deactivate(): void {
    reset();
    proximity?.disconnect();
    mutations?.disconnect();
    proximity = null;
    mutations = null;
    target = null;
  }

  return {
    applySettings(settings) {
      const site = getSite(settings, host);
      const wanted = site !== undefined && site.enabled && site.text;
      if (!wanted) {
        if (target !== null) {
          deactivate();
        }
        return;
      }
      if (target === null) {
        activate(settings.targetLanguage);
      } else if (target !== settings.targetLanguage) {
        // Every sentence starts over in the new language.
        deactivate();
        activate(settings.targetLanguage);
      }
    },
    isActive() {
      return target !== null;
    },
    showingOriginal() {
      return original;
    },
    setShowingOriginal(value) {
      if (value !== original) {
        setOriginal(value);
      }
    },
    retryFailed() {
      for (const item of tracked) {
        if (item.status === 'error') {
          item.status = 'queued';
        }
      }
      pump();
    },
    stop() {
      if (target !== null) {
        deactivate();
      }
    },
  };
}

function reportFailure(error: unknown): void {
  console.error('KMOverlay: the page text translation failed.', error);
}

/** "pt" and "pt-BR" are the same language for this purpose; so are "zh-TW" and "zh". */
function sameLanguage(detected: string, target: string): boolean {
  return detected.split('-')[0]?.toLowerCase() === target.split('-')[0]?.toLowerCase();
}

/**
 * Language of a page text by the browser's own detector, or `null` when the
 * detector is unsure (short texts such as menu items).
 */
export async function detectTextLanguage(text: string): Promise<string | null> {
  const result = await browser.i18n.detectLanguage(text);
  const best = result.languages[0];
  return result.isReliable && best !== undefined && best.language !== 'und' ? best.language : null;
}
