import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
  expandSource,
  formatFor,
  globToRegExp,
  mergeSources,
  parseSourceLines,
} from '../sources';
import { Entry } from '../types';

const entry = (id: string, title: string) =>
  (({ id, title } as unknown) as Entry);

describe('parseSourceLines', () => {
  it('drops blanks and comments', () => {
    expect(parseSourceLines(' a.bib \n\n# x\nposts/bib/*.bib\r\n')).toEqual([
      'a.bib',
      'posts/bib/*.bib',
    ]);
    expect(parseSourceLines(undefined)).toEqual([]);
  });
});

describe('globToRegExp', () => {
  it('keeps * within a folder and lets ** span folders', () => {
    expect(globToRegExp('*.bib').test('a.bib')).toBe(true);
    expect(globToRegExp('*.bib').test('x/a.bib')).toBe(false);
    expect(globToRegExp('**/*.bib').test('a.bib')).toBe(true);
    expect(globToRegExp('**/*.bib').test('x/y/a.bib')).toBe(true);
    expect(globToRegExp('a.bib').test('aXbib')).toBe(false);
  });
});

describe('expandSource', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cite-'));
  fs.mkdirSync(path.join(dir, 'posts/bib/sub'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.git'));
  for (const f of [
    'posts/bib/b.bib',
    'posts/bib/a.bib',
    'posts/bib/n.md',
    'posts/bib/sub/c.bib',
    '.git/x.bib',
  ])
    fs.writeFileSync(path.join(dir, f), '');

  it('matches a glob, sorted, one folder deep', () => {
    expect(expandSource(path.join(dir, 'posts/bib/*.bib'))).toEqual([
      path.join(dir, 'posts/bib/a.bib'),
      path.join(dir, 'posts/bib/b.bib'),
    ]);
  });
  it('matches ** recursively and skips dot folders', () => {
    expect(expandSource(path.join(dir, '**/*.bib'))).toEqual([
      path.join(dir, 'posts/bib/a.bib'),
      path.join(dir, 'posts/bib/b.bib'),
      path.join(dir, 'posts/bib/sub/c.bib'),
    ]);
  });
  it('returns a plain path as is, and nothing for a missing glob base', () => {
    expect(expandSource('/nope/x.bib')).toEqual(['/nope/x.bib']);
    expect(expandSource('/nope/*.bib')).toEqual([]);
  });
});

describe('formatFor', () => {
  it('follows the extension, else the fallback', () => {
    expect(formatFor('/a/x.json', 'biblatex')).toBe('csl-json');
    expect(formatFor('/a/x.BIB', 'csl-json')).toBe('biblatex');
    expect(formatFor('/a/x.txt', 'biblatex')).toBe('biblatex');
  });
});

describe('mergeSources', () => {
  it('keeps the first file on a duplicate key and records sources', () => {
    const { entries, duplicates } = mergeSources([
      {
        source: '/main.bib',
        entries: [entry('k1', 'main'), entry('k2', 'main')],
      },
      {
        source: '/post.bib',
        entries: [entry('k2', 'post'), entry('k3', 'post')],
      },
    ]);
    expect(Object.keys(entries).sort()).toEqual(['k1', 'k2', 'k3']);
    expect(entries.k2.title).toBe('main');
    expect(entries.k2.source).toBe('/main.bib');
    expect(entries.k3.source).toBe('/post.bib');
    expect(duplicates).toEqual(['k2']);
  });
});
