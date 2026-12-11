/** Pure logic for marking files as viewed in the branch view. No DOM access. */
import type { FileChange, ViewedFiles } from '../src/shared/branchProtocol';
import type { DirNode } from './fileFilter';

/**
 * Identifies the version of a file a reviewer saw: its blob on the new side,
 * or, when that is unknown, how it changed.
 */
export function viewedFingerprint(f: FileChange): string {
  if (f.status === 'D') return 'deleted';
  if (f.newOid) return f.newOid;
  return `lines:${f.binary ? 'binary' : `+${f.added ?? '?'}-${f.deleted ?? '?'}`}`;
}

/**
 * - `viewed`: marked as viewed, and this is the version that was viewed.
 * - `changed`: marked as viewed, but this version is different (it changed since, or the handles show another one).
 * - undefined: not marked.
 */
export type ViewedStatus = 'viewed' | 'changed' | undefined;

export function viewedStatus(viewed: ReadonlyMap<string, string>, f: FileChange): ViewedStatus {
  const seen = viewed.get(f.path);
  if (seen === undefined) return undefined;
  return seen === viewedFingerprint(f) ? 'viewed' : 'changed';
}

/** Marks files as viewed (remembering the version shown) or not. Returns whether anything changed. */
export function setViewed(viewed: Map<string, string>, files: readonly FileChange[], on: boolean): boolean {
  let changed = false;
  for (const f of files) {
    if (on) {
      const fp = viewedFingerprint(f);
      if (viewed.get(f.path) !== fp) {
        viewed.set(f.path, fp);
        changed = true;
      }
    } else if (viewed.delete(f.path)) {
      changed = true;
    }
  }
  return changed;
}

export function toViewedFiles(viewed: ReadonlyMap<string, string>): ViewedFiles {
  return Object.fromEntries(viewed);
}

export interface ViewedCounts {
  viewed: number;
  /** Marked as viewed, but a different version. */
  changed: number;
  total: number;
}

export function countViewed(viewed: ReadonlyMap<string, string>, files: readonly FileChange[]): ViewedCounts {
  let v = 0;
  let c = 0;
  for (const f of files) {
    const s = viewedStatus(viewed, f);
    if (s === 'viewed') v++;
    else if (s === 'changed') c++;
  }
  return { viewed: v, changed: c, total: files.length };
}

/** The files of `files` inside folder `dir` ('' for all of them). */
export function filesUnder(files: readonly FileChange[], dir: string): FileChange[] {
  if (!dir) return [...files];
  const prefix = `${dir}/`;
  return files.filter((f) => f.path.startsWith(prefix));
}

/** Every file in a folder node, however deep. */
export function nodeFiles(node: DirNode): FileChange[] {
  const out: FileChange[] = [...node.files];
  for (const d of node.dirs) out.push(...nodeFiles(d));
  return out;
}
