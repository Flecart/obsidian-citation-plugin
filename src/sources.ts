// Several citation databases, merged into one library.
//
// The main database (settings: "Citation database path") is read first; the
// "Additional citation databases" follow, one path or glob per line, e.g.
//
//   posts/bib/*.bib
//   /home/me/papers/**/references.bib
//
// On a citekey found in more than one file the first one wins, so the main
// library always takes precedence and an extra file only adds keys it lacks.
// Each file's format comes from its extension (.json → CSL-JSON, .bib →
// BibLaTeX), falling back to the format chosen in the settings.
//
// Pure functions, tested without Obsidian.

import * as fs from 'fs';
import * as path from 'path';

import { DatabaseType, Entry } from './types';

/** Extra database lines from the settings text: trimmed, no blanks, no `#` comments. */
export function parseSourceLines(text: string): string[] {
  return (text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'));
}

export function isGlob(p: string): boolean {
  return /[*?[\]{}]/.test(p);
}

/** A glob over `/`-separated paths: `**` spans folders, `*` and `?` stay within one. */
export function globToRegExp(pattern: string): RegExp {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        const slash = pattern[i + 2] === '/';
        re += slash ? '(?:.*/)?' : '.*';
        i += slash ? 2 : 1;
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

/** Minimal file-system view, so expansion can be tested on a temporary folder. */
export interface FsLike {
  existsSync(p: string): boolean;
  readdirSync(p: string, opts: { withFileTypes: true }): fs.Dirent[];
}

/**
 * The files an absolute path or glob names, sorted. A plain path is returned
 * as is (even if missing, so the caller can report it); a glob is matched
 * under its longest folder prefix that has no wildcard.
 */
export function expandSource(
  absPattern: string,
  fsLike: FsLike = fs,
): string[] {
  const norm = absPattern.split(path.sep).join('/');
  if (!isGlob(norm)) return [absPattern];
  const parts = norm.split('/');
  const firstGlob = parts.findIndex(isGlob);
  const base = parts.slice(0, firstGlob).join('/') || '/';
  const rest = parts.slice(firstGlob).join('/');
  const re = globToRegExp(rest);
  const out: string[] = [];
  if (!fsLike.existsSync(base)) return out;
  const walk = (dir: string, rel: string) => {
    for (const e of fsLike.readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue; // .git, .obsidian, .trash
      const r = rel ? `${rel}/${e.name}` : e.name;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, r);
      else if (e.isFile() && re.test(r)) out.push(full);
    }
  };
  walk(base, '');
  return out.sort();
}

/** The format of one database file, from its extension. */
export function formatFor(
  filePath: string,
  fallback: DatabaseType,
): DatabaseType {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.json') return 'csl-json';
  if (ext === '.bib' || ext === '.bibtex' || ext === '.biblatex')
    return 'biblatex';
  return fallback;
}

export interface LoadedSource {
  /** Absolute path of the database file. */
  source: string;
  entries: Entry[];
}

/**
 * One citekey → entry map from several databases, in order; the first file
 * holding a key wins. Each kept entry records the file it came from.
 */
export function mergeSources(
  sources: LoadedSource[],
): {
  entries: { [citekey: string]: Entry };
  duplicates: string[];
} {
  const entries: { [citekey: string]: Entry } = {};
  const duplicates: string[] = [];
  for (const s of sources) {
    for (const e of s.entries) {
      if (Object.prototype.hasOwnProperty.call(entries, e.id)) {
        duplicates.push(e.id);
        continue;
      }
      e.source = s.source;
      entries[e.id] = e;
    }
  }
  return { entries, duplicates };
}
