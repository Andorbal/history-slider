/**
 * Staging and unstaging changes to one file, whole or just some lines: what
 * VS Code's "Stage Selected Ranges" does, with git plumbing. Free of `vscode`
 * imports so it can be tested against real repositories.
 *
 * Lines are handled as bytes (latin1 strings), so any encoding survives, and
 * the working copy goes through git's clean filters (line endings) first, so
 * the lines compared are the ones `git add` would store.
 */
import * as fs from 'fs';
import * as path from 'path';
import { GitError, isBinary, runGit } from './git';
import type { LineRange } from './shared/protocol';

export type { LineRange };

/**
 * One change from `git diff -U0`. A count of 0 means nothing on that side:
 * the start is then the line the change comes after.
 */
export interface Hunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
}

/** Reads the hunk headers (`@@ -a,b +c,d @@`) of a unified diff. */
export function parseHunks(diff: string): Hunk[] {
  const hunks: Hunk[] = [];
  for (const m of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    hunks.push({
      oldStart: Number(m[1]),
      oldCount: m[2] === undefined ? 1 : Number(m[2]),
      newStart: Number(m[3]),
      newCount: m[4] === undefined ? 1 : Number(m[4]),
    });
  }
  return hunks;
}

/**
 * The parts of `hunks` inside `ranges` (new-side lines). A hunk partly
 * selected is cut down the way VS Code does it: line by line when both sides
 * have as many lines, otherwise the selected new lines replace all the old ones.
 * A deletion is selected when a range touches the line before or after it.
 */
export function selectHunks(hunks: readonly Hunk[], ranges: readonly LineRange[]): Hunk[] {
  const out: Hunk[] = [];
  for (const h of hunks) {
    if (h.newCount === 0) {
      if (ranges.some((r) => r.start - 1 <= h.newStart && h.newStart <= r.end)) out.push(h);
      continue;
    }
    const first = h.newStart;
    const last = h.newStart + h.newCount - 1;
    const hits = ranges.filter((r) => r.start <= last && r.end >= first);
    if (!hits.length) continue;
    const lo = Math.max(first, Math.min(...hits.map((r) => r.start)));
    const hi = Math.min(last, Math.max(...hits.map((r) => r.end)));
    if (lo === first && hi === last) out.push(h);
    else if (h.oldCount === h.newCount) out.push({ oldStart: h.oldStart + (lo - first), oldCount: hi - lo + 1, newStart: lo, newCount: hi - lo + 1 });
    else out.push({ oldStart: h.oldStart, oldCount: h.oldCount, newStart: lo, newCount: hi - lo + 1 });
  }
  return out;
}

/** Splits text into lines, each keeping its line ending. */
export function splitLines(text: string): string[] {
  return text ? text.split(/(?<=\n)/) : [];
}

/** `oldLines` with the given hunks taken from `newLines`. */
export function applyHunks(oldLines: readonly string[], newLines: readonly string[], hunks: readonly Hunk[]): string[] {
  const out: string[] = [];
  let at = 0;
  for (const h of [...hunks].sort((a, b) => a.oldStart - b.oldStart)) {
    const oldFrom = h.oldCount ? h.oldStart - 1 : h.oldStart;
    const newFrom = h.newCount ? h.newStart - 1 : h.newStart;
    if (oldFrom < at) continue; // overlapping hunks can't both apply
    out.push(...oldLines.slice(at, oldFrom), ...newLines.slice(newFrom, newFrom + h.newCount));
    at = oldFrom + h.oldCount;
  }
  out.push(...oldLines.slice(at));
  return out;
}

/** The same hunks, from the new side to the old one (to undo them). */
export function reverseHunks(hunks: readonly Hunk[]): Hunk[] {
  return hunks.map((h) => ({ oldStart: h.newStart, oldCount: h.newCount, newStart: h.oldStart, newCount: h.oldCount }));
}

interface Entry {
  mode: string;
  oid: string;
}

const LITERAL = { GIT_LITERAL_PATHSPECS: '1' };

async function indexEntry(git: string, root: string, file: string): Promise<Entry | undefined> {
  const out = (await runGit(git, ['ls-files', '-s', '-z', '--', file], root, undefined, LITERAL)).toString('utf8');
  const entries = out.split('\0').filter(Boolean);
  if (entries.some((e) => !/^\d+ [0-9a-f]+ 0\t/.test(e))) {
    throw new GitError(`${file} has merge conflicts. Resolve them before staging parts of it.`);
  }
  const m = /^(\d+) ([0-9a-f]+) 0\t/.exec(entries[0] ?? '');
  return m ? { mode: m[1], oid: m[2] } : undefined;
}

async function headEntry(git: string, root: string, file: string): Promise<Entry | undefined> {
  try {
    const out = (await runGit(git, ['ls-tree', '-z', '--full-tree', 'HEAD', '--', file], root, undefined, LITERAL)).toString('utf8');
    const m = /^(\d+) blob ([0-9a-f]+)\t/.exec(out);
    return m ? { mode: m[1], oid: m[2] } : undefined;
  } catch {
    return undefined; // no commits yet
  }
}

async function readBlob(git: string, root: string, oid: string): Promise<Buffer> {
  return runGit(git, ['cat-file', 'blob', oid], root);
}

/** Stores content as a blob. With `file`, git's clean filters for that path run first, as for `git add`. */
async function writeBlob(git: string, root: string, content: Uint8Array, file?: string): Promise<string> {
  const args = ['hash-object', '-w', '--stdin', ...(file ? [`--path=${file}`] : ['--no-filters'])];
  return (await runGit(git, args, root, content)).toString('utf8').trim();
}

async function diffHunks(git: string, root: string, oldOid: string, newOid: string): Promise<Hunk[]> {
  const out = await runGit(git, ['diff', '-U0', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', oldOid, newOid], root);
  return parseHunks(out.toString('latin1'));
}

async function setIndex(git: string, root: string, file: string, entry: Entry | undefined): Promise<void> {
  if (entry) await runGit(git, ['update-index', '--add', '--cacheinfo', `${entry.mode},${entry.oid},${file}`], root);
  else await runGit(git, ['update-index', '--force-remove', '--', file], root, undefined, LITERAL);
}

function checkMode(file: string, mode: string | undefined): void {
  if (mode === '120000' || mode === '160000') {
    throw new GitError(`${file} is a ${mode === '120000' ? 'symbolic link' : 'submodule'}, so its lines can't be staged here.`);
  }
}

/** The new side's lines after applying the selected changes to the old side. */
async function combine(git: string, root: string, oldOid: string, newOid: string, ranges: readonly LineRange[], reverse: boolean): Promise<{ oid: string; count: number }> {
  const [oldBuf, newBuf] = await Promise.all([readBlob(git, root, oldOid), readBlob(git, root, newOid)]);
  if (isBinary(oldBuf) || isBinary(newBuf)) throw new GitError('This is a binary file: only the whole file can be staged.');
  const chosen = selectHunks(await diffHunks(git, root, oldOid, newOid), ranges);
  if (!chosen.length) return { oid: reverse ? newOid : oldOid, count: 0 };
  const oldLines = splitLines(oldBuf.toString('latin1'));
  const newLines = splitLines(newBuf.toString('latin1'));
  const lines = reverse ? applyHunks(newLines, oldLines, reverseHunks(chosen)) : applyHunks(oldLines, newLines, chosen);
  const oid = await writeBlob(git, root, Buffer.from(lines.join(''), 'latin1'));
  return { oid, count: chosen.length };
}

export interface StageOptions {
  git: string;
  root: string;
  /** Repo-relative path, with forward slashes. */
  file: string;
  /** Only the changes on these lines; the whole file when left out. */
  ranges?: readonly LineRange[];
}

/**
 * Stages the working copy's changes to a file: all of them, or those on some
 * lines. `working` is the text to stage, e.g. an editor's unsaved document;
 * the file on disk when left out. Returns how many changes were staged.
 */
export async function stageChanges(o: StageOptions & { working?: Uint8Array }): Promise<number> {
  const { git, root, file } = o;
  const index = await indexEntry(git, root, file);
  checkMode(file, index?.mode);
  const abs = path.join(root, ...file.split('/'));
  let working = o.working;
  let mode = index?.mode;
  if (!working || !mode) {
    let stat: fs.Stats | undefined;
    try {
      stat = await fs.promises.lstat(abs);
    } catch {
      stat = undefined;
    }
    if (stat?.isSymbolicLink()) throw new GitError(`${file} is a symbolic link, so its lines can't be staged here.`);
    if (!working) {
      if (!stat) {
        // Deleted: staging all of it stages the deletion.
        if (o.ranges || !index) return 0;
        await setIndex(git, root, file, undefined);
        return 1;
      }
      working = await fs.promises.readFile(abs);
    }
    mode ??= stat && stat.mode & 0o111 ? '100755' : '100644';
  }
  const workOid = await writeBlob(git, root, working, file);
  let oid = workOid;
  let count = 1;
  if (o.ranges) {
    const baseOid = index?.oid ?? (await writeBlob(git, root, new Uint8Array()));
    ({ oid, count } = await combine(git, root, baseOid, workOid, o.ranges, false));
  }
  if (!count || oid === index?.oid) return 0;
  await setIndex(git, root, file, { mode, oid });
  return count;
}

/**
 * Unstages a file's staged changes: all of them (back to HEAD), or those on
 * some lines of the staged version. Returns how many changes were unstaged.
 */
export async function unstageChanges(o: StageOptions): Promise<number> {
  const { git, root, file } = o;
  const [index, head] = await Promise.all([indexEntry(git, root, file), headEntry(git, root, file)]);
  if (!index) {
    if (!head || o.ranges) return 0;
    await setIndex(git, root, file, head); // a staged deletion
    return 1;
  }
  checkMode(file, index.mode);
  if (!o.ranges) {
    if (head && head.oid === index.oid && head.mode === index.mode) return 0;
    await setIndex(git, root, file, head);
    return 1;
  }
  const headOid = head?.oid ?? (await writeBlob(git, root, new Uint8Array()));
  const { oid, count } = await combine(git, root, headOid, index.oid, o.ranges, true);
  if (!count || oid === index.oid) return 0;
  await setIndex(git, root, file, { mode: index.mode, oid });
  return count;
}
