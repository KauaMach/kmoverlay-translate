/**
 * Sentences of a page as the translator sees them. A run is a sequence of
 * sibling nodes (text and inline elements) that reads as one piece of text.
 * Inline elements become numbered markers (`<0>…</0>`, or `<1/>` for those
 * kept as they are), so links and formatting survive the translation: the
 * translated text is rebuilt by moving the original elements, never by
 * parsing HTML.
 */

/** Inline elements whose text is translated together with the sentence around them. */
const INLINE_TAGS = new Set([
  'a', 'abbr', 'acronym', 'b', 'bdi', 'bdo', 'big', 'cite', 'data', 'del', 'dfn', 'em', 'font', 'i', 'ins',
  'label', 'mark', 'nobr', 'q', 'rp', 'rt', 'ruby', 's', 'small', 'span', 'strike', 'strong', 'sub', 'sup',
  'time', 'tt', 'u',
]);
/** Inline content kept exactly as it is inside a translated sentence. */
const KEPT_INLINE_TAGS = new Set([
  'br', 'wbr', 'img', 'picture', 'code', 'kbd', 'samp', 'var', 'svg', 'math', 'input', 'select', 'textarea',
  'script', 'style', 'noscript', 'template', 'slot',
]);
/** Content that is never translated: code, form fields, scripts and media. */
const UNTRANSLATABLE_TAGS = new Set([
  'script', 'style', 'noscript', 'template', 'textarea', 'input', 'select', 'option', 'code', 'pre', 'kbd',
  'samp', 'var', 'svg', 'math', 'canvas', 'video', 'audio', 'iframe', 'object', 'embed',
]);
/** An inline element with any of these inside works as a container, not as part of a sentence. */
const BLOCK_SELECTOR = [
  'address', 'article', 'aside', 'blockquote', 'button', 'details', 'dialog', 'div', 'dl', 'fieldset',
  'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main', 'nav', 'ol',
  'p', 'pre', 'section', 'summary', 'table', 'ul',
].join(',');
/** Less than this and there is nothing to translate (numbers, symbols, a lone initial). */
const MIN_LETTERS = 2;
/** The server takes texts up to this length; longer runs are left alone. */
export const MAX_RUN_LENGTH = 5000;
const LETTER = /\p{L}/gu;
const MARKER = /<(\/?)(\d+)(\/?)>/g;

/** A piece of the translated text: plain text, or a marker with its content. */
type Piece = string | { index: number; children: Piece[] } | { index: number };

/** One sentence of the page and everything needed to swap it with its translation. */
export interface TextRun {
  parent: Element;
  /** The text sent to the translator: plain text with numbered markers. */
  source: string;
  /** The words only, for the language detection. */
  plainText: string;
  /** Whitespace around the sentence, kept out of the translation. */
  leading: string;
  trailing: string;
  /** Top-level nodes of the original sentence, in page order. */
  original: Node[];
  /** Element (or kept node) of each marker number. */
  markers: Node[];
  /** Original children of the elements whose text is translated. */
  originalChildren: Map<Element, Node[]>;
  /** Top-level nodes on the page now (the original or the translation). */
  shown: Node[];
}

/**
 * Finds the runs under `root`, in page order. Nodes in `claimed` (already in
 * a run, or written by the extension) are left out, so new content can be
 * scanned without picking up what is already handled.
 */
export function findTextRuns(root: Element, claimed: WeakSet<Node> = new WeakSet()): TextRun[] {
  const runs: TextRun[] = [];
  visit(root, claimed, runs);
  return runs;
}

function visit(element: Element, claimed: WeakSet<Node>, runs: TextRun[]): void {
  if (isUntranslatable(element)) {
    return;
  }
  let members: Node[] = [];
  const flush = (): void => {
    const run = createRun(element, members);
    if (run !== null) {
      runs.push(run);
    }
    members = [];
  };
  for (const child of Array.from(element.childNodes)) {
    if (claimed.has(child)) {
      flush();
    } else if (child.nodeType === Node.TEXT_NODE || child.nodeType === Node.COMMENT_NODE) {
      members.push(child);
    } else if (child instanceof Element && isSentencePart(child)) {
      members.push(child);
    } else {
      flush();
      if (child instanceof Element) {
        visit(child, claimed, runs);
      }
    }
  }
  flush();
}

/** True for inline content that belongs to the sentence around it. */
function isSentencePart(element: Element): boolean {
  const name = element.localName;
  if (KEPT_INLINE_TAGS.has(name)) {
    return true;
  }
  return INLINE_TAGS.has(name) && element.querySelector(BLOCK_SELECTOR) === null;
}

function isUntranslatable(element: Element): boolean {
  return (
    UNTRANSLATABLE_TAGS.has(element.localName) ||
    element.getAttribute('translate') === 'no' ||
    element.classList.contains('notranslate') ||
    (element instanceof HTMLElement && element.isContentEditable)
  );
}

function createRun(parent: Element, nodes: Node[]): TextRun | null {
  if (nodes.length === 0) {
    return null;
  }
  const markers: Node[] = [];
  const originalChildren = new Map<Element, Node[]>();
  const serialized = serialize(nodes, markers, originalChildren);
  // Only the words that are translated count: the text of kept elements (code, fields) does not.
  const plainText = serialized.replace(MARKER, ' ').replace(/\s+/g, ' ').trim();
  const source = serialized.trim();
  if ((plainText.match(LETTER)?.length ?? 0) < MIN_LETTERS || source.length > MAX_RUN_LENGTH) {
    return null;
  }
  const leading = serialized.slice(0, serialized.length - serialized.trimStart().length);
  const trailing = serialized.slice(serialized.trimEnd().length);
  return { parent, source, plainText, leading, trailing, original: nodes, markers, originalChildren, shown: nodes };
}

/** Text with markers; HTML collapses runs of whitespace, so they become one space. */
function serialize(nodes: Node[], markers: Node[], originalChildren: Map<Element, Node[]>): string {
  let text = '';
  for (const node of nodes) {
    if (node.nodeType === Node.TEXT_NODE) {
      text += (node.textContent ?? '').replace(/\s+/g, ' ');
    } else if (node instanceof Element) {
      const index = markers.push(node) - 1;
      if (isKeptWhole(node)) {
        text += `<${index}/>`;
      } else {
        const children = Array.from(node.childNodes);
        originalChildren.set(node, children);
        text += `<${index}>${serialize(children, markers, originalChildren)}</${index}>`;
      }
    }
    // Comments are left out of the translation and come back with the original.
  }
  return text;
}

function isKeptWhole(element: Element): boolean {
  return KEPT_INLINE_TAGS.has(element.localName) || isUntranslatable(element);
}

/**
 * Shows the translation of `run`. Returns false (and changes nothing) when
 * the translation lost or invented markers, or when the page already
 * replaced the sentence.
 */
export function showTranslation(run: TextRun, translation: string, claimed: WeakSet<Node>): boolean {
  const pieces = parseMarked(translation, run);
  if (pieces === null || !isInPlace(run)) {
    return false;
  }
  const nodes = [
    ...(run.leading === '' ? [] : [document.createTextNode(run.leading)]),
    ...build(pieces, run, claimed),
    ...(run.trailing === '' ? [] : [document.createTextNode(run.trailing)]),
  ];
  for (const node of nodes) {
    claimed.add(node);
  }
  swap(run, nodes);
  return true;
}

/** Puts the original sentence back. */
export function showOriginal(run: TextRun): void {
  if (run.shown === run.original || !isInPlace(run)) {
    return;
  }
  for (const [element, children] of run.originalChildren) {
    element.replaceChildren(...children);
  }
  swap(run, run.original);
}

/** True while the nodes of the run are still where the extension left them. */
export function isInPlace(run: TextRun): boolean {
  return run.parent.isConnected && run.shown.every((node) => node.parentNode === run.parent);
}

function swap(run: TextRun, nodes: Node[]): void {
  const placeholder = document.createTextNode('');
  run.parent.insertBefore(placeholder, run.shown[0] ?? null);
  for (const node of run.shown) {
    node.parentNode?.removeChild(node);
  }
  for (const node of nodes) {
    run.parent.insertBefore(node, placeholder);
  }
  placeholder.remove();
  run.shown = nodes;
}

function build(pieces: Piece[], run: TextRun, claimed: WeakSet<Node>): Node[] {
  return pieces.map((piece) => {
    if (typeof piece === 'string') {
      const text = document.createTextNode(piece);
      claimed.add(text);
      return text;
    }
    const node = run.markers[piece.index] as Node;
    if ('children' in piece) {
      (node as Element).replaceChildren(...build(piece.children, run, claimed));
    }
    return node;
  });
}

/**
 * Reads the markers of a translation. Every marker of the original must come
 * back once, in the same form (paired or kept whole), properly nested.
 */
export function parseMarked(translation: string, run: Pick<TextRun, 'markers' | 'originalChildren'>): Piece[] | null {
  const root: Piece[] = [];
  const stack: Array<{ index: number; children: Piece[] }> = [];
  const seen = new Set<number>();
  let position = 0;
  const current = (): Piece[] => stack.at(-1)?.children ?? root;
  for (const match of translation.matchAll(MARKER)) {
    const [whole, closing, digits, selfClosing] = match;
    const index = Number(digits);
    if (match.index > position) {
      current().push(translation.slice(position, match.index));
    }
    position = match.index + whole.length;
    const node = run.markers[index];
    if (node === undefined) {
      return null;
    }
    const paired = node instanceof Element && run.originalChildren.has(node);
    if (closing === '/') {
      if (stack.pop()?.index !== index) {
        return null;
      }
      continue;
    }
    if (seen.has(index) || paired === (selfClosing === '/')) {
      return null;
    }
    seen.add(index);
    if (paired) {
      const piece = { index, children: [] as Piece[] };
      current().push(piece);
      stack.push(piece);
    } else {
      current().push({ index });
    }
  }
  if (position < translation.length) {
    current().push(translation.slice(position));
  }
  return stack.length === 0 && seen.size === run.markers.length ? root : null;
}
