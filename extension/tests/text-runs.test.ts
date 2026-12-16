import { beforeEach, describe, expect, it } from 'vitest';
import { findTextRuns, parseMarked, showOriginal, showTranslation, type TextRun } from '@/entrypoints/content/text-runs';
import { h } from '@/utils/dom';

function sources(root: Element, claimed?: WeakSet<Node>): string[] {
  return findTextRuns(root, claimed).map((run) => run.source);
}

function onlyRun(root: Element): TextRun {
  const runs = findTextRuns(root);
  expect(runs).toHaveLength(1);
  return runs[0]!;
}

beforeEach(() => {
  document.body.replaceChildren();
});

describe('findTextRuns', () => {
  it('turns links and formatting into numbered markers', () => {
    const paragraph = h('p', {}, ['Read ', h('a', { href: '/c1' }, ['chapter ', h('b', {}, ['one'])]), ' now.', h('br'), 'Next line']);

    expect(sources(h('div', {}, [paragraph]))).toEqual(['Read <0>chapter <1>one</1></0> now.<2/>Next line']);
  });

  it('keeps inline code whole and skips code blocks, fields, editable and marked content', () => {
    const root = h('div', {}, [
      h('pre', {}, ['const value = 1;']),
      h('p', { translate: 'no' }, ['Brand name']),
      h('p', { class: 'notranslate' }, ['Product code']),
      h('textarea', {}, ['Typed text']),
      h('p', { contenteditable: 'true' }, ['Draft text']),
      h('p', {}, ['Call ', h('code', {}, ['save()']), ' first']),
    ]);

    expect(sources(root)).toEqual(['Call <0/> first']);
  });

  it('splits text around nested blocks and reads inline wrappers of blocks as containers', () => {
    const root = h('div', {}, [
      'Intro text',
      h('p', {}, ['Paragraph']),
      'Closing text',
      h('a', { href: '/card' }, [h('div', {}, ['Card title']), h('p', {}, ['Card text'])]),
    ]);

    expect(sources(root)).toEqual(['Intro text', 'Paragraph', 'Closing text', 'Card title', 'Card text']);
  });

  it('skips text without words', () => {
    expect(sources(h('div', {}, [h('p', {}, ['12:30']), h('p', {}, [' — ']), h('p', {}, ['A'])]))).toEqual([]);
  });

  it('leaves out what is already handled', () => {
    const first = h('p', {}, ['Old text']);
    const root = h('div', {}, [first]);
    const claimed = new WeakSet<Node>([...first.childNodes]);
    root.append(h('p', {}, ['New text']));

    expect(sources(root, claimed)).toEqual(['New text']);
  });
});

describe('showTranslation and showOriginal', () => {
  it('rebuilds the sentence with the original elements, in the translated order, and restores it', () => {
    const bold = h('b', {}, ['one']);
    const link = h('a', { href: '/c1' }, ['chapter ', bold]);
    const paragraph = h('p', {}, ['  Read ', link, ' now.  ']);
    document.body.append(paragraph);
    const run = onlyRun(paragraph);
    const claimed = new WeakSet<Node>();

    expect(showTranslation(run, 'Leia agora o <0>capítulo <1>um</1></0>.', claimed)).toBe(true);

    expect(paragraph.textContent).toBe(' Leia agora o capítulo um. ');
    expect(paragraph.querySelector('a')).toBe(link);
    expect(link.getAttribute('href')).toBe('/c1');
    expect(link.querySelector('b')).toBe(bold);
    expect([...paragraph.childNodes].every((node) => claimed.has(node))).toBe(true);

    showOriginal(run);

    expect(paragraph.textContent).toBe('  Read chapter one now.  ');
    expect([...link.childNodes].map((node) => node.textContent)).toEqual(['chapter ', 'one']);
    expect(findTextRuns(paragraph).map((again) => again.source)).toEqual([run.source]);
  });

  it('rejects translations that lose, invent or misplace markers', () => {
    const paragraph = h('p', {}, ['Read ', h('a', { href: '/c1' }, ['chapter ', h('b', {}, ['one'])]), h('br')]);
    document.body.append(paragraph);
    const run = onlyRun(paragraph);

    for (const broken of [
      'Leia o <0>capítulo um</0><2/>',
      'Leia <0>o <1>um</1></0><2/><3/>',
      'Leia <0>o <1>um</0></1><2/>',
      'Leia <0/> <1>um</1><2/>',
      'Leia <0>o <1>um</1></0><2/><2/>',
    ]) {
      expect(parseMarked(broken, run)).toBeNull();
      expect(showTranslation(run, broken, new WeakSet())).toBe(false);
    }
    expect(paragraph.textContent).toBe('Read chapter one');
  });

  it('leaves alone a sentence the page already replaced', () => {
    const paragraph = h('p', {}, ['Old text']);
    document.body.append(paragraph);
    const run = onlyRun(paragraph);

    paragraph.replaceChildren('Updated by the page');

    expect(showTranslation(run, 'Texto antigo', new WeakSet())).toBe(false);
    expect(paragraph.textContent).toBe('Updated by the page');
  });
});
