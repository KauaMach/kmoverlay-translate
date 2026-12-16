import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { clearRefererRules, refererFor, withPageReferer } from '@/utils/referer-rules';

const IMAGE_URL = 'https://cdn.exemplo/series/1/001.jpg';
const PAGE_URL = 'https://leitor.exemplo/serie/1/capitulo-1?pagina=2';

// The fake browser does not implement these methods and types them with their callback overloads.
function mockSessionRules(rules: Array<{ id: number }> = []) {
  return {
    update: vi.spyOn(fakeBrowser.declarativeNetRequest, 'updateSessionRules').mockResolvedValue(undefined as never),
    get: vi.spyOn(fakeBrowser.declarativeNetRequest, 'getSessionRules').mockResolvedValue(rules as never),
  };
}

beforeEach(() => {
  fakeBrowser.reset();
  vi.restoreAllMocks();
});

describe('refererFor', () => {
  it('sends only the origin of a web page, as browsers do for other sites', () => {
    expect(refererFor(PAGE_URL)).toBe('https://leitor.exemplo/');
    expect(refererFor('about:blank')).toBeNull();
    expect(refererFor('não é endereço')).toBeNull();
    expect(refererFor(undefined)).toBeNull();
  });
});

describe('withPageReferer', () => {
  it('gives the download the Referer of its page, then removes the rule', async () => {
    const rules = mockSessionRules();
    const download = vi.fn(async () => 'bytes');

    await expect(withPageReferer(IMAGE_URL, PAGE_URL, download)).resolves.toBe('bytes');

    const [added, removed] = rules.update.mock.calls.map(([update]) => update as Record<string, unknown>);
    const [rule] = added?.addRules as Array<{ id: number }>;
    expect(rule).toMatchObject({
      action: {
        type: 'modifyHeaders',
        requestHeaders: [{ header: 'referer', operation: 'set', value: 'https://leitor.exemplo/' }],
      },
      // Only the extension's own request for this image: no tab, exact address.
      condition: { urlFilter: `|${IMAGE_URL}|`, tabIds: [-1], resourceTypes: ['xmlhttprequest'] },
    });
    expect(removed).toEqual({ removeRuleIds: [rule?.id] });
  });

  it('removes the rule when the download fails', async () => {
    const rules = mockSessionRules();
    const failure = new TypeError('Failed to fetch');

    await expect(withPageReferer(IMAGE_URL, PAGE_URL, () => Promise.reject(failure))).rejects.toBe(failure);

    expect(rules.update).toHaveBeenCalledTimes(2);
  });

  it('downloads directly when there is no web page or the image is not on the web', async () => {
    const rules = mockSessionRules();

    await withPageReferer(IMAGE_URL, undefined, async () => 'a');
    await withPageReferer('data:image/png;base64,AAAA', PAGE_URL, async () => 'b');

    expect(rules.update).not.toHaveBeenCalled();
  });
});

describe('clearRefererRules', () => {
  it('removes the rules left by an earlier run of the background', async () => {
    const rules = mockSessionRules([{ id: 3 }, { id: 7 }]);

    await clearRefererRules();

    expect(rules.update).toHaveBeenCalledWith({ removeRuleIds: [3, 7] });
  });
});
