import type { TranslateTextRequest, TranslateTextResult } from './messages';
import { loadSettings } from './settings';
import { INVALID_SERVER_RESPONSE_REASON, NO_SERVER_PERMISSION_REASON, callServer, canReachServer } from './translation-client';

const TRANSLATE_TEXT_PATH = '/v1/translate-text';

/**
 * Translates page texts with the server. Links and formatting travel as
 * numbered markers, which come back in every translation.
 */
export async function translateTexts(
  request: TranslateTextRequest,
  fetchFunction: typeof fetch = fetch,
): Promise<TranslateTextResult> {
  const settings = await loadSettings();
  if (!(await canReachServer(settings.serverUrl))) {
    return { state: 'error', reason: NO_SERVER_PERMISSION_REASON };
  }
  const body = {
    texts: request.texts,
    source_lang: request.sourceLanguage,
    target_lang: request.targetLanguage,
    priority: request.priority,
  };
  const call = await callServer(
    settings,
    TRANSLATE_TEXT_PATH,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
    // Texts are short and come first in the server queue; nothing cancels them.
    new AbortController().signal,
    fetchFunction,
  );
  if (call.state === 'error') {
    return call;
  }
  const translations = call.state === 'ok' ? readTranslations(call.body, request.texts.length) : null;
  return translations === null ? { state: 'error', reason: INVALID_SERVER_RESPONSE_REASON } : { state: 'translated', translations };
}

/** The translations of a `/v1/translate-text` body, or `null` when it does not have one per text. */
export function readTranslations(body: unknown, count: number): string[] | null {
  if (typeof body !== 'object' || body === null || !('translations' in body) || !Array.isArray(body.translations)) {
    return null;
  }
  const translations: unknown[] = body.translations;
  return translations.length === count && translations.every((translation) => typeof translation === 'string')
    ? (translations as string[])
    : null;
}
