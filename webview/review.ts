/** Pure logic for marking files as viewed in the branch view. No DOM access. */
import type { FileChange, RemoteViewedState, ViewedFiles } from '../src/shared/branchProtocol';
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

// ---- syncing with GitHub ----

export interface ViewedSync {
  /** Files to mark as viewed on GitHub, and not viewed. */
  mark: string[];
  unmark: string[];
  /** What GitHub said for the files whose state was taken from it, to remember as synced. */
  seen: Record<string, boolean>;
  /** The files marked here changed. */
  changed: boolean;
}

/**
 * Merges the files marked as viewed on GitHub with those marked here
 * (changing `local`), and says what to send back. Whichever side changed since
 * the last sync wins: a file viewed on GitHub is marked here at the pull
 * request's head version; one viewed here at that version is marked on
 * GitHub. Nothing is sent without knowing that version (the head commit
 * hasn't been fetched).
 */
export function mergeRemoteViewed(local: Map<string, string>, state: RemoteViewedState): ViewedSync {
  const out: ViewedSync = { mark: [], unmark: [], seen: {}, changed: false };
  for (const [path, remote] of Object.entries(state.files)) {
    const onRemote = remote === 'viewed';
    const last = state.synced[path];
    const head = state.headBlobs[path];
    const mine = local.get(path);
    const mineAtHead = head !== undefined && mine === head;
    if (last === undefined || last !== onRemote) {
      // Changed on GitHub since the last sync, or never synced: take GitHub's state.
      if (onRemote) {
        if (head === undefined) continue; // can't tell which version; try again once it's fetched
        if (mine !== head) {
          local.set(path, head);
          out.changed = true;
        }
      } else if (last === true && remote === 'unviewed') {
        // Unchecked on GitHub. (Dismissed means it changed since: keep it, it shows as changed here.)
        if (local.delete(path)) out.changed = true;
      } else if (last === undefined && mineAtHead) {
        out.mark.push(path);
        continue;
      }
      out.seen[path] = onRemote;
    } else if (head !== undefined) {
      // Same as at the last sync on GitHub: what was done here since wins.
      if (mineAtHead && !onRemote) out.mark.push(path);
      else if (onRemote && mine === undefined) out.unmark.push(path);
    }
  }
  return out;
}

/**
 * What to send to GitHub after marking files here: a file goes to GitHub as
 * viewed only when the version marked is the pull request's head version.
 */
export function remoteViewedChanges(files: readonly FileChange[], on: boolean, state: RemoteViewedState): { mark: string[]; unmark: string[] } {
  const mark: string[] = [];
  const unmark: string[] = [];
  for (const f of files) {
    const remote = state.files[f.path];
    if (remote === undefined) continue;
    if (on) {
      const head = state.headBlobs[f.path];
      if (remote !== 'viewed' && head !== undefined && viewedFingerprint(f) === head) mark.push(f.path);
    } else if (remote === 'viewed') {
      unmark.push(f.path);
    }
  }
  return { mark, unmark };
}
