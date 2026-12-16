import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import type { TranslateTextRequest } from '@/utils/messages';
import { createDefaultSettings, saveSettings } from '@/utils/settings';
import { readTranslations, translateTexts } from '@/utils/text-client';
import { INVALID_SERVER_RESPONSE_REASON, SERVER_UNREACHABLE_REASON, TOKEN_REFUSED_REASON } from '@/utils/translation-client';

const SERVER = 'http://127.0.0.1:8000';
const TOKEN = 'token-de-teste-123456';
const REQUEST: TranslateTextRequest = {
  type: 'translate-text',
  texts: ['Read <0>chapter one</0>', 'Hello'],
  sourceLanguage: 'en',
  targetLanguage: 'pt-BR',
  priority: 'visible',
};

function answer(body: unknown, status = 200) {
  return vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body), { status }));
}

beforeEach(async () => {
  fakeBrowser.reset();
  await saveSettings({ ...createDefaultSettings(), token: TOKEN });
});

describe('translateTexts', () => {
  it('sends the texts with the token and returns one translation per text', async () => {
    const fetchFunction = answer({ text_version: 'web-1', translations: ['Leia o <0>capítulo um</0>', 'Olá'], timings_ms: {} });

    await expect(translateTexts(REQUEST, fetchFunction)).resolves.toEqual({
      state: 'translated',
      translations: ['Leia o <0>capítulo um</0>', 'Olá'],
    });
    const [url, init] = fetchFunction.mock.calls[0] ?? [];
    expect(url).toBe(`${SERVER}/v1/translate-text`);
    expect(JSON.parse(String(init?.body))).toEqual({
      texts: REQUEST.texts,
      source_lang: 'en',
      target_lang: 'pt-BR',
      priority: 'visible',
    });
    expect(init?.headers).toMatchObject({ Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' });
  });

  it('explains failures and rejects incomplete answers', async () => {
    await expect(translateTexts(REQUEST, answer({}, 401))).resolves.toEqual({ state: 'error', reason: TOKEN_REFUSED_REASON });
    const offline = vi.fn<typeof fetch>(async () => {
      throw new TypeError('Failed to fetch');
    });
    await expect(translateTexts(REQUEST, offline)).resolves.toEqual({ state: 'error', reason: SERVER_UNREACHABLE_REASON });
    await expect(translateTexts(REQUEST, answer({ translations: ['Só uma'] }))).resolves.toEqual({
      state: 'error',
      reason: INVALID_SERVER_RESPONSE_REASON,
    });
  });

  it('reads only bodies with one string per text', () => {
    expect(readTranslations({ translations: ['a', 'b'] }, 2)).toEqual(['a', 'b']);
    expect(readTranslations({ translations: ['a', 2] }, 2)).toBeNull();
    expect(readTranslations({ translations: ['a'] }, 2)).toBeNull();
    expect(readTranslations(null, 1)).toBeNull();
  });
});
