import { browser } from 'wxt/browser';

/** Requests of the extension itself (the background downloads) belong to no tab. */
const NO_TAB_ID = -1;
const WEB_PROTOCOLS = new Set(['http:', 'https:']);

let nextRuleId = 1;

/**
 * Runs `download` with the Referer the page would send for its own image.
 * Readers with hotlink protection (webtoons.com answers 403 without it) then
 * let the image through. The session rule only touches requests of the
 * extension (no tab) to that exact address, and is removed afterwards.
 */
export async function withPageReferer<T>(
  imageUrl: string,
  pageUrl: string | undefined,
  download: () => Promise<T>,
): Promise<T> {
  const referer = refererFor(pageUrl);
  if (referer === null || !isWebUrl(imageUrl)) {
    return download();
  }
  const id = nextRuleId;
  nextRuleId += 1;
  await browser.declarativeNetRequest.updateSessionRules({
    // A rule left behind by a background that stopped mid-download may hold the same id.
    removeRuleIds: [id],
    addRules: [
      {
        id,
        priority: 1,
        action: {
          type: 'modifyHeaders',
          requestHeaders: [{ header: 'referer', operation: 'set', value: referer }],
        },
        condition: { urlFilter: `|${imageUrl}|`, tabIds: [NO_TAB_ID], resourceTypes: ['xmlhttprequest'] },
      },
    ],
  });
  try {
    return await download();
  } finally {
    await browser.declarativeNetRequest.updateSessionRules({ removeRuleIds: [id] });
  }
}

/** Removes the rules a previous run of the background may have left behind. */
export async function clearRefererRules(): Promise<void> {
  const rules = await browser.declarativeNetRequest.getSessionRules();
  if (rules.length > 0) {
    await browser.declarativeNetRequest.updateSessionRules({ removeRuleIds: rules.map((rule) => rule.id) });
  }
}

/**
 * The Referer of a page for an image on another site: only its origin, as
 * browsers send by default (`strict-origin-when-cross-origin`). `null` for
 * pages that are not on the web (or an address that cannot be read).
 */
export function refererFor(pageUrl: string | undefined): string | null {
  if (pageUrl === undefined || !isWebUrl(pageUrl)) {
    return null;
  }
  return `${new URL(pageUrl).origin}/`;
}

function isWebUrl(url: string): boolean {
  return URL.canParse(url) && WEB_PROTOCOLS.has(new URL(url).protocol);
}
