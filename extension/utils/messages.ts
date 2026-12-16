import { browser } from 'wxt/browser';
import { isSourceLanguage, isTargetLanguage, type SourceLanguage, type TargetLanguage } from './languages';
import { isServerStatus, type ServerStatus } from './server-status';

/** Sent by the content script when its queue changes, for the badge of the toolbar icon. */
export interface QueueChangedMessage {
  type: 'queue-changed';
  pending: number;
}

/** Requests handled by the background script. */
export type BackgroundRequest = { type: 'check-server' } | QueueChangedMessage | TranslateTextRequest;

/** Most texts in one request to `/v1/translate-text` (the server limit). */
export const MAX_TEXTS_PER_REQUEST = 64;
/** A language code such as "fr" or "zh-TW", or "auto" (the server accepts the same). */
const TEXT_LANGUAGE_PATTERN = /^(auto|[a-z]{2,3}(-[A-Za-z0-9]{2,8})*)$/;
export const INVALID_TEXT_ANSWER_REASON = 'Resposta inválida da extensão.';

/** Sentences of a page that a content script asks the background to translate. */
export interface TranslateTextRequest {
  type: 'translate-text';
  /** Sentences in page order, with numbered markers for links and formatting (`<0>…</0>`, `<1/>`). */
  texts: string[];
  /** Detected language of every text, or `auto` when it is not known. */
  sourceLanguage: string;
  targetLanguage: TargetLanguage;
  priority: 'visible' | 'prefetch';
}

/** Answer to a {@link TranslateTextRequest}: one translation per text, markers kept. */
export type TranslateTextResult = { state: 'translated'; translations: string[] } | { state: 'error'; reason: string };

/** Name of the port a content script opens to translate one image; disconnecting it cancels the work. */
export const TRANSLATE_PORT_NAME = 'translate-image';

/**
 * Sent by the content script on a translation port while it waits. Browsers
 * stop an idle background after about 30 seconds (Firefox event pages, Chrome
 * service workers) even with a download open; a message on the port counts as activity.
 */
export const KEEP_ALIVE_MESSAGE = { type: 'keep-alive' } as const;

/** Most images in one request: a few strip slices plus one context slice on each side. */
export const MAX_IMAGES_PER_REQUEST = 5;

/** One image of a translation request. */
export interface TranslateImageEntry {
  url: string;
  /**
   * A neighbor slice of a webtoon strip, sent only so balloons cut at the edge
   * are read whole. Its translation is not returned.
   */
  context: boolean;
}

/**
 * First (and only) message a content script sends on a translation port: one
 * image, or consecutive slices of a strip in reading order.
 */
export interface TranslateImageRequest {
  images: TranslateImageEntry[];
  sourceLanguage: SourceLanguage;
  targetLanguage: TargetLanguage;
  priority: 'visible' | 'prefetch';
}

/** Start of the data URL of every translated part. */
export const PATCH_DATA_URL_PREFIX = 'data:image/webp;base64,';

/** A translated part of an image, in pixels of the original image. */
export interface TranslatedPatch {
  x: number;
  y: number;
  width: number;
  height: number;
  /** WebP data URL. */
  dataUrl: string;
}

/**
 * Translation of one image: only the parts that changed, drawn over the
 * original. Its size is the unit of the patches; an image without text has none.
 */
export interface TranslatedImage {
  width: number;
  height: number;
  patches: TranslatedPatch[];
}

/** Answer of the background script on a translation port. */
export type TranslateImageResult =
  /** One translation per image that is not context, in the same order. */
  | { state: 'translated'; images: TranslatedImage[] }
  | { state: 'error'; reason: string };

/**
 * Requests handled by the content script. `retry-failed` comes from the
 * background when a permission is granted, so images that failed for lack of
 * access are tried again.
 */
export type ContentRequest = { type: 'get-page-status' } | { type: 'toggle-original' } | { type: 'retry-failed' };

const CONTENT_REQUEST_TYPES = new Set(['get-page-status', 'toggle-original', 'retry-failed']);

/** What the content script reports about the current page. */
export interface PageStatus {
  translatedImages: number;
  totalImages: number;
  showingOriginal: boolean;
}

/**
 * Error texts (Chrome and Firefox) for a tab that has no listener for the
 * message, or whose listener finished without answering.
 */
const NO_ANSWER_ERRORS = ['Receiving end does not exist', 'message port closed before a response was received'];

/** Type guard for messages the background script handles. */
export function isBackgroundRequest(message: unknown): message is BackgroundRequest {
  if (!isRecord(message)) {
    return false;
  }
  return (
    message.type === 'check-server' ||
    (message.type === 'queue-changed' && isCount(message.pending)) ||
    isTranslateTextRequest(message)
  );
}

/** Type guard for the page texts a content script sends to translate. */
export function isTranslateTextRequest(value: unknown): value is TranslateTextRequest {
  return (
    isRecord(value) &&
    value.type === 'translate-text' &&
    Array.isArray(value.texts) &&
    value.texts.length > 0 &&
    value.texts.length <= MAX_TEXTS_PER_REQUEST &&
    value.texts.every((text) => typeof text === 'string' && text.length > 0) &&
    typeof value.sourceLanguage === 'string' &&
    TEXT_LANGUAGE_PATTERN.test(value.sourceLanguage) &&
    isTargetLanguage(value.targetLanguage) &&
    (value.priority === 'visible' || value.priority === 'prefetch')
  );
}

/** Type guard for the answer of the background to a {@link TranslateTextRequest}. */
export function isTranslateTextResult(value: unknown): value is TranslateTextResult {
  return (
    isRecord(value) &&
    ((value.state === 'translated' &&
      Array.isArray(value.translations) &&
      value.translations.every((translation) => typeof translation === 'string')) ||
      (value.state === 'error' && typeof value.reason === 'string'))
  );
}

/** Asks the background to translate page texts: only the background talks to the server. */
export async function requestTextTranslation(request: TranslateTextRequest): Promise<TranslateTextResult> {
  const response: unknown = await browser.runtime.sendMessage(request);
  const complete =
    isTranslateTextResult(response) &&
    (response.state === 'error' || response.translations.length === request.texts.length);
  return complete ? response : { state: 'error', reason: INVALID_TEXT_ANSWER_REASON };
}

/** True for the keep-alive messages of a translation port. */
export function isKeepAliveMessage(value: unknown): boolean {
  return isRecord(value) && value.type === KEEP_ALIVE_MESSAGE.type;
}

/** Type guard for the request a content script sends on a translation port. */
export function isTranslateImageRequest(value: unknown): value is TranslateImageRequest {
  return (
    isRecord(value) &&
    Array.isArray(value.images) &&
    value.images.length > 0 &&
    value.images.length <= MAX_IMAGES_PER_REQUEST &&
    value.images.every(isImageEntry) &&
    value.images.some((entry: TranslateImageEntry) => !entry.context) &&
    // Context slices only make sense at the ends of a strip (and the server accepts no others).
    value.images.every(
      (entry: TranslateImageEntry, index: number, images: unknown[]) =>
        !entry.context || index === 0 || index === images.length - 1,
    ) &&
    isSourceLanguage(value.sourceLanguage) &&
    isTargetLanguage(value.targetLanguage) &&
    (value.priority === 'visible' || value.priority === 'prefetch')
  );
}

/** Type guard for the answer the background script sends on a translation port. */
export function isTranslateImageResult(value: unknown): value is TranslateImageResult {
  if (!isRecord(value)) {
    return false;
  }
  return (
    (value.state === 'translated' && Array.isArray(value.images) && value.images.every(isTranslatedImage)) ||
    (value.state === 'error' && typeof value.reason === 'string')
  );
}

/** Type guard for the translation of one image; its patches must lie inside it. */
export function isTranslatedImage(value: unknown): value is TranslatedImage {
  if (!isRecord(value) || !isSide(value.width) || !isSide(value.height) || !Array.isArray(value.patches)) {
    return false;
  }
  const { width, height } = value;
  return value.patches.every(
    (patch: unknown) =>
      isRecord(patch) &&
      isCount(patch.x) &&
      isCount(patch.y) &&
      isSide(patch.width) &&
      isSide(patch.height) &&
      patch.x + patch.width <= width &&
      patch.y + patch.height <= height &&
      typeof patch.dataUrl === 'string' &&
      patch.dataUrl.startsWith(PATCH_DATA_URL_PREFIX),
  );
}

/** Type guard for messages the content script handles. */
export function isContentRequest(message: unknown): message is ContentRequest {
  return isRecord(message) && typeof message.type === 'string' && CONTENT_REQUEST_TYPES.has(message.type);
}

/** Tells the background script how many images of this tab are waiting, for the badge. */
export async function reportQueueSize(pending: number): Promise<void> {
  const message: QueueChangedMessage = { type: 'queue-changed', pending };
  try {
    await browser.runtime.sendMessage(message);
  } catch (error) {
    // The background does not answer this message; only real failures matter.
    if (!isNoAnswerError(error)) {
      throw error;
    }
  }
}

/** Asks the background script to check the configured server. */
export async function requestServerCheck(): Promise<ServerStatus> {
  const request: BackgroundRequest = { type: 'check-server' };
  const response: unknown = await browser.runtime.sendMessage(request);
  if (!isServerStatus(response)) {
    throw new Error('The background script returned an invalid server status.');
  }
  return response;
}

/**
 * Sends a request to the content script of a tab. Resolves to `null` when the
 * page has no content script (not enabled, not loaded yet, or a browser page)
 * or when it did not answer. Other failures (e.g. a closed tab) are rethrown.
 */
export async function sendToContentScript(tabId: number, request: ContentRequest): Promise<unknown> {
  try {
    return await browser.tabs.sendMessage(tabId, request);
  } catch (error) {
    if (isNoAnswerError(error)) {
      return null;
    }
    throw error;
  }
}

/** True for the errors browsers give when nobody listens to a message, or nobody answers it. */
function isNoAnswerError(error: unknown): boolean {
  const message = errorMessage(error);
  return NO_ANSWER_ERRORS.some((text) => message.includes(text));
}

/** Status of the page in a tab, or `null` when there is no content script to answer. */
export async function requestPageStatus(tabId: number): Promise<PageStatus | null> {
  const response = await sendToContentScript(tabId, { type: 'get-page-status' });
  return isPageStatus(response) ? response : null;
}

/** Type guard for the content script's answer to `get-page-status`. */
export function isPageStatus(value: unknown): value is PageStatus {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return isCount(record.translatedImages) && isCount(record.totalImages) && typeof record.showingOriginal === 'boolean';
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/** A width or height in pixels. */
function isSide(value: unknown): value is number {
  return isCount(value) && value > 0;
}

function isImageEntry(value: unknown): value is TranslateImageEntry {
  return isRecord(value) && typeof value.url === 'string' && typeof value.context === 'boolean';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Message of a rejection. Firefox can reject with errors from another realm,
 * where `instanceof Error` is false, so any object with a string message counts.
 */
function errorMessage(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string') {
    return error.message;
  }
  return String(error);
}
