import { browser } from 'wxt/browser';
import { createImageCache, imageCacheKey, type CachedTranslation, type ImageCache } from './image-cache';
import {
  PATCH_DATA_URL_PREFIX,
  isTranslatedImage,
  type TranslateImageRequest,
  type TranslateImageResult,
  type TranslatedImage,
} from './messages';
import { withPageReferer } from './referer-rules';
import { isLocalServer, serverPermissionPattern } from './server-status';
import { loadSettings, type Settings } from './settings';

const HEALTH_PATH = '/v1/health';
const LOOKUP_PATH = '/v1/lookup';
const TRANSLATE_PATH = '/v1/translate';
const HTTP_NOT_FOUND = 404;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const DEFAULT_IMAGE_TYPE = 'application/octet-stream';
/** How long the pipeline version of the server is trusted before asking again. */
const PIPELINE_VERSION_MEMO_MS = 30_000;

/** Last pipeline version seen per server address (`null`: the server did not answer). */
const pipelineVersions = new Map<string, { version: string | null; checkedAt: number }>();
let sharedCache: ImageCache | null = null;

export const SERVER_UNREACHABLE_REASON = 'Servidor não encontrado.';
export const TOKEN_REFUSED_REASON = 'Token recusado pelo servidor.';
export const NO_SERVER_PERMISSION_REASON = 'Sem permissão para acessar o servidor; teste a conexão nas opções.';
export const INVALID_SERVER_RESPONSE_REASON = 'Resposta inválida do servidor.';
export const NO_IMAGE_RESULT_REASON = 'O servidor não devolveu a imagem traduzida.';

/** Options sent to the server, in the format of the API contract. */
interface ServerTranslateOptions {
  source_lang: string;
  target_lang: string;
  reading_direction: 'ltr' | 'strip';
  /** Only the translated parts come back: a fraction of the size of whole pictures. */
  output: 'patches';
  priority: 'visible' | 'prefetch';
  /** Strip slices sent only as context; the server reads just the band next to the others. */
  context_indexes: number[];
}

/** How a translation runs; only `signal` is required. */
export interface TranslateImageOptions {
  /** Aborts every request. */
  signal: AbortSignal;
  /** Page that shows the images: its origin goes as the Referer of the downloads. */
  pageUrl?: string;
  fetchFunction?: typeof fetch;
  cache?: ImageCache;
}

/**
 * Translates one image, or consecutive slices of a strip: downloads them (the
 * background script is not limited by CORS) and looks for the translation, in
 * this order, in the browser cache, in the server cache, and only then uploads
 * the images. Pages in the browser cache are used when the server has the same
 * pipeline version or does not answer, so translated pages still show with the
 * server off. Failures become an `error` result with a message for the reader.
 */
export async function translateImage(
  request: TranslateImageRequest,
  options: TranslateImageOptions,
): Promise<TranslateImageResult> {
  const { signal, pageUrl } = options;
  const fetchFunction = options.fetchFunction ?? fetch;
  const cache = options.cache ?? sharedImageCache();
  const settings = await loadSettings();
  if (!(await canReachServer(settings.serverUrl))) {
    return { state: 'error', reason: NO_SERVER_PERMISSION_REASON };
  }
  const downloads = await Promise.all(
    request.images.map((entry) =>
      withPageReferer(entry.url, pageUrl, () => downloadImage(entry.url, signal, fetchFunction)),
    ),
  );
  const images: DownloadedImage[] = [];
  for (const download of downloads) {
    if (download.state === 'error') {
      return download;
    }
    images.push(download);
  }
  const hashes = await Promise.all(images.map((image) => sha256Hex(image.bytes)));
  const targets = targetIndexes(request);
  const keys = targets.map((index) => imageCacheKey(hashes[index] ?? '', request.sourceLanguage, request.targetLanguage));
  const stored = await readUpToDate(cache, keys, settings, signal, fetchFunction);
  if (stored !== null) {
    return { state: 'translated', images: stored };
  }
  const serverOptions = toServerOptions(request);
  const cached = await callServer(
    settings,
    LOOKUP_PATH,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ image_sha256s: hashes, options: serverOptions }) },
    signal,
    fetchFunction,
  );
  if (cached.state !== 'not-found') {
    return finish(cached, targets, cache, keys);
  }
  const form = new FormData();
  images.forEach((image, index) => form.append('images', new Blob([image.bytes], { type: image.type }), `image-${index}`));
  form.append('options', JSON.stringify(serverOptions));
  return finish(await callServer(settings, TRANSLATE_PATH, { method: 'POST', body: form }, signal, fetchFunction), targets, cache, keys);
}

/** Forgets the pipeline versions seen, e.g. between tests. */
export function clearPipelineVersions(): void {
  pipelineVersions.clear();
}

/**
 * The translations of a `/v1/translate` or `/v1/lookup` body asked with
 * `output: 'patches'`, one per image sent, or `null` when the body is malformed.
 */
export function readResultImages(body: unknown): TranslatedImage[] | null {
  if (!isRecord(body) || !Array.isArray(body.results)) {
    return null;
  }
  const images: TranslatedImage[] = [];
  for (const result of body.results as unknown[]) {
    const image = readResultImage(result);
    if (image === null) {
      return null;
    }
    images.push(image);
  }
  return images;
}

function readResultImage(result: unknown): TranslatedImage | null {
  if (!isRecord(result) || !Array.isArray(result.regions) || !Array.isArray(result.patches)) {
    return null;
  }
  const patches = [];
  for (const patch of result.patches as unknown[]) {
    if (!isRecord(patch) || typeof patch.image_webp_base64 !== 'string') {
      return null;
    }
    patches.push({
      x: patch.x,
      y: patch.y,
      width: patch.width,
      height: patch.height,
      dataUrl: `${PATCH_DATA_URL_PREFIX}${patch.image_webp_base64}`,
    });
  }
  const image = { width: result.width, height: result.height, patches };
  // The same check as on the port: sizes are positive integers and patches lie inside the image.
  return isTranslatedImage(image) ? image : null;
}

interface DownloadedImage {
  state: 'downloaded';
  bytes: ArrayBuffer;
  type: string;
}

type DownloadResult = DownloadedImage | { state: 'error'; reason: string };

/** Pipeline version in a `/v1/translate`, `/v1/lookup` or `/v1/health` body, or `null`. */
export function readPipelineVersion(body: unknown): string | null {
  return isRecord(body) && typeof body.pipeline_version === 'string' ? body.pipeline_version : null;
}

/** Outcome of a call to the server; `not-found` only comes from `/v1/lookup`. */
export type ServerCall = { state: 'ok'; body: unknown } | { state: 'not-found' } | { state: 'error'; reason: string };

/** A local server needs no permission; one on the network needs its host permission. */
export async function canReachServer(serverUrl: string): Promise<boolean> {
  if (isLocalServer(serverUrl)) {
    return true;
  }
  return browser.permissions.contains({ origins: [serverPermissionPattern(serverUrl)] });
}

async function downloadImage(url: string, signal: AbortSignal, fetchFunction: typeof fetch): Promise<DownloadResult> {
  let response: Response;
  try {
    // Cookies go along, as when the page itself loads the image (logged-in readers).
    response = await fetchFunction(url, { credentials: 'include', signal });
  } catch (error) {
    if (isNetworkError(error)) {
      return { state: 'error', reason: await downloadFailureReason(url) };
    }
    throw error;
  }
  if (!response.ok) {
    return { state: 'error', reason: `${imageSource(url)} recusou a imagem (HTTP ${response.status}).` };
  }
  return {
    state: 'downloaded',
    bytes: await response.arrayBuffer(),
    type: response.headers.get('Content-Type') ?? DEFAULT_IMAGE_TYPE,
  };
}

/** Calls the server with the token; network, token and HTTP failures become an `error` with a reason for the reader. */
export async function callServer(
  settings: Settings,
  path: string,
  init: RequestInit,
  signal: AbortSignal,
  fetchFunction: typeof fetch,
): Promise<ServerCall> {
  let response: Response;
  try {
    response = await fetchFunction(`${settings.serverUrl}${path}`, {
      ...init,
      headers: { ...init.headers, ...authorization(settings) },
      signal,
    });
  } catch (error) {
    if (isNetworkError(error)) {
      return { state: 'error', reason: SERVER_UNREACHABLE_REASON };
    }
    throw error;
  }
  if (response.status === HTTP_NOT_FOUND && path === LOOKUP_PATH) {
    return { state: 'not-found' };
  }
  if (response.status === HTTP_UNAUTHORIZED || response.status === HTTP_FORBIDDEN) {
    return { state: 'error', reason: TOKEN_REFUSED_REASON };
  }
  const body = await readJson(response);
  if (!response.ok) {
    return { state: 'error', reason: readErrorMessage(body) ?? `O servidor respondeu com erro (HTTP ${response.status}).` };
  }
  return { state: 'ok', body };
}

/**
 * Why a download failed. Without access to the image host, the browser blocks
 * the request (CORS) exactly like a network failure, so the permission is checked.
 */
async function downloadFailureReason(url: string): Promise<string> {
  const { protocol, hostname } = new URL(url);
  const web = protocol === 'http:' || protocol === 'https:';
  if (web && !(await browser.permissions.contains({ origins: [`${protocol}//${hostname}/*`] }))) {
    return `Sem acesso a ${hostname}; permita o acesso a todos os sites no popup.`;
  }
  return `Não foi possível baixar a imagem de ${imageSource(url)}.`;
}

/** The host an image comes from, as the reader would recognize it. */
function imageSource(url: string): string {
  const { hostname } = new URL(url);
  return hostname === '' ? 'a página' : hostname;
}

/** Positions of the images whose translation is wanted (not the context slices). */
function targetIndexes(request: TranslateImageRequest): number[] {
  return request.images.flatMap((entry, index) => (entry.context ? [] : [index]));
}

/**
 * Cached translations of every wanted image, when all of them are cached and
 * up to date (or the server does not answer); otherwise `null`.
 */
async function readUpToDate(
  cache: ImageCache,
  keys: string[],
  settings: Settings,
  signal: AbortSignal,
  fetchFunction: typeof fetch,
): Promise<TranslatedImage[] | null> {
  const stored = await Promise.all(keys.map((key) => readCache(cache, key)));
  const present = stored.filter((entry): entry is CachedTranslation => entry !== null);
  if (present.length !== keys.length) {
    return null;
  }
  const serverVersion = await currentPipelineVersion(settings, signal, fetchFunction);
  if (serverVersion !== null && present.some((entry) => entry.pipelineVersion !== serverVersion)) {
    return null;
  }
  return present.map((entry) => entry.image);
}

/** Turns the server answer into a result and keeps the translations in the browser cache. */
async function finish(call: ServerCall, targets: number[], cache: ImageCache, keys: string[]): Promise<TranslateImageResult> {
  const result = toTranslateResult(call, targets);
  const pipelineVersion = call.state === 'ok' ? readPipelineVersion(call.body) : null;
  if (result.state === 'translated' && pipelineVersion !== null) {
    await Promise.all(
      result.images.map((image, index) => writeCache(cache, keys[index] ?? '', { image, pipelineVersion })),
    );
  }
  return result;
}

/**
 * The pipeline version the server uses now, remembered for a short time.
 * `null` when the server does not answer (off, wrong token): cached pages are then trusted.
 */
async function currentPipelineVersion(settings: Settings, signal: AbortSignal, fetchFunction: typeof fetch): Promise<string | null> {
  const remembered = pipelineVersions.get(settings.serverUrl);
  if (remembered !== undefined && Date.now() - remembered.checkedAt < PIPELINE_VERSION_MEMO_MS) {
    return remembered.version;
  }
  let version: string | null = null;
  try {
    const response = await fetchFunction(`${settings.serverUrl}${HEALTH_PATH}`, { headers: authorization(settings), signal });
    version = response.ok ? readPipelineVersion(await readJson(response)) : null;
  } catch (error) {
    if (!isNetworkError(error)) {
      throw error;
    }
  }
  pipelineVersions.set(settings.serverUrl, { version, checkedAt: Date.now() });
  return version;
}

/** The browser cache never blocks a translation: its failures are reported and skipped. */
async function readCache(cache: ImageCache, key: string): Promise<CachedTranslation | null> {
  try {
    return await cache.get(key);
  } catch (error) {
    console.error('KMOverlay: could not read the image cache.', error);
    return null;
  }
}

async function writeCache(cache: ImageCache, key: string, translation: CachedTranslation): Promise<void> {
  try {
    await cache.put(key, translation);
  } catch (error) {
    console.error('KMOverlay: could not write the image cache.', error);
  }
}

function sharedImageCache(): ImageCache {
  sharedCache ??= createImageCache();
  return sharedCache;
}

function authorization(settings: Settings): Record<string, string> {
  return settings.token === '' ? {} : { Authorization: `Bearer ${settings.token}` };
}

function toTranslateResult(call: ServerCall, targets: number[]): TranslateImageResult {
  if (call.state === 'error') {
    return call;
  }
  if (call.state === 'not-found') {
    return { state: 'error', reason: INVALID_SERVER_RESPONSE_REASON };
  }
  const images = readResultImages(call.body);
  const wanted = targets.map((index) => images?.[index]);
  if (!wanted.every((image) => image !== undefined)) {
    return { state: 'error', reason: NO_IMAGE_RESULT_REASON };
  }
  return { state: 'translated', images: wanted };
}

function toServerOptions(request: TranslateImageRequest): ServerTranslateOptions {
  return {
    source_lang: request.sourceLanguage,
    target_lang: request.targetLanguage,
    // Several images are consecutive slices of a strip: the server joins them so no balloon is cut.
    reading_direction: request.images.length > 1 ? 'strip' : 'ltr',
    output: 'patches',
    priority: request.priority,
    context_indexes: request.images.flatMap((entry, index) => (entry.context ? [index] : [])),
  };
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch (error) {
    if (error instanceof SyntaxError) {
      return null;
    }
    throw error;
  }
}

/** Message of the contract error format `{ error: { code, message } }`, if present. */
function readErrorMessage(body: unknown): string | null {
  if (isRecord(body) && isRecord(body.error) && typeof body.error.message === 'string') {
    return body.error.message;
  }
  return null;
}

async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** `fetch` rejects with a TypeError when the network fails; aborts are rethrown so callers can stop. */
function isNetworkError(error: unknown): boolean {
  return error instanceof TypeError;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
