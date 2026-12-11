import { describe, expect, it } from 'vitest';
import type { FileChange } from '../../src/shared/branchProtocol';
import { buildTree } from '../../webview/fileFilter';
import { countViewed, filesUnder, mergeRemoteViewed, nodeFiles, remoteViewedChanges, setViewed, toViewedFiles, viewedFingerprint, viewedStatus } from '../../webview/review';

const file = (path: string, extra: Partial<FileChange> = {}): FileChange => ({ path, status: 'M', kind: 'modified', added: 2, deleted: 1, ...extra });

describe('viewed files', () => {
  it('remembers the version that was viewed, and notices when it is another one', () => {
    const viewed = new Map<string, string>();
    const a1 = file('src/a.ts', { newOid: 'a'.repeat(40) });
    const a2 = file('src/a.ts', { newOid: 'b'.repeat(40) });
    expect(viewedStatus(viewed, a1)).toBeUndefined();
    expect(setViewed(viewed, [a1], true)).toBe(true);
    expect(setViewed(viewed, [a1], true)).toBe(false);
    expect(viewedStatus(viewed, a1)).toBe('viewed');
    expect(viewedStatus(viewed, a2)).toBe('changed');
    expect(setViewed(viewed, [a2], false)).toBe(true);
    expect(viewedStatus(viewed, a1)).toBeUndefined();
  });

  it('falls back to how the file changed when its blob is unknown', () => {
    expect(viewedFingerprint(file('a', { added: 3, deleted: 0 }))).toBe('lines:+3-0');
    expect(viewedFingerprint(file('a', { binary: true, added: undefined, deleted: undefined }))).toBe('lines:binary');
    expect(viewedFingerprint(file('a', { status: 'D', kind: 'deleted', newOid: undefined }))).toBe('deleted');
  });

  it('counts viewed and changed files, and picks the files in a folder', () => {
    const files = [file('docs/a.md', { newOid: '1'.repeat(40) }), file('docs/sub/b.md', { newOid: '2'.repeat(40) }), file('docsx/c.md'), file('d.ts')];
    const viewed = new Map<string, string>();
    setViewed(viewed, filesUnder(files, 'docs'), true);
    expect([...viewed.keys()].sort()).toEqual(['docs/a.md', 'docs/sub/b.md']);
    viewed.set('d.ts', 'something else');
    expect(countViewed(viewed, files)).toEqual({ viewed: 2, changed: 1, total: 4 });
    expect(toViewedFiles(viewed)).toMatchObject({ 'docs/a.md': '1'.repeat(40) });
    expect(filesUnder(files, '')).toHaveLength(4);
    const docs = buildTree(files).dirs.find((d) => d.path === 'docs')!;
    expect(nodeFiles(docs).map((f) => f.path).sort()).toEqual(['docs/a.md', 'docs/sub/b.md']);
  });
});

describe('syncing viewed files with GitHub', () => {
  const head = (c: string) => c.repeat(40);
  const state = (files: Record<string, 'viewed' | 'unviewed' | 'dismissed'>, synced: Record<string, boolean> = {}, blobs = true) => ({
    files,
    synced,
    headBlobs: blobs ? Object.fromEntries(Object.keys(files).map((p) => [p, head(p[0])])) : {},
  });

  it('takes GitHub’s viewed files at the head version, and sends back ones viewed only here', () => {
    const local = new Map([['b.ts', head('b')], ['c.ts', 'old-version']]);
    const sync = mergeRemoteViewed(local, state({ 'a.ts': 'viewed', 'b.ts': 'unviewed', 'c.ts': 'unviewed', 'd.ts': 'unviewed' }));
    expect(local.get('a.ts')).toBe(head('a'));
    expect(sync).toEqual({ mark: ['b.ts'], unmark: [], seen: { 'a.ts': true, 'c.ts': false, 'd.ts': false }, changed: true });
    // c.ts was viewed here at another version: it stays, and isn't sent.
    expect(local.get('c.ts')).toBe('old-version');
  });

  it('lets whichever side changed since the last sync win', () => {
    const local = new Map([['a.ts', head('a')]]);
    // Unchecked on GitHub since: unmark here.
    let sync = mergeRemoteViewed(local, state({ 'a.ts': 'unviewed' }, { 'a.ts': true }));
    expect(local.has('a.ts')).toBe(false);
    expect(sync.seen).toEqual({ 'a.ts': false });
    // Unchecked here since (GitHub still as synced): unmark on GitHub.
    sync = mergeRemoteViewed(local, state({ 'a.ts': 'viewed' }, { 'a.ts': true }));
    expect(sync.unmark).toEqual(['a.ts']);
    expect(local.has('a.ts')).toBe(false);
    // Checked here since: mark on GitHub.
    local.set('a.ts', head('a'));
    sync = mergeRemoteViewed(local, state({ 'a.ts': 'unviewed' }, { 'a.ts': false }));
    expect(sync.mark).toEqual(['a.ts']);
  });

  it('keeps a file that changed after it was viewed, and does nothing without the head version', () => {
    const local = new Map([['a.ts', 'old-version']]);
    let sync = mergeRemoteViewed(local, state({ 'a.ts': 'dismissed' }, { 'a.ts': true }));
    expect(local.get('a.ts')).toBe('old-version');
    expect(sync.changed).toBe(false);
    sync = mergeRemoteViewed(local, state({ 'b.ts': 'viewed' }, {}, false));
    expect(sync).toEqual({ mark: [], unmark: [], seen: {}, changed: false });
  });

  it('sends marks made here only for the head version', () => {
    const s = state({ 'a.ts': 'unviewed', 'b.ts': 'viewed', 'c.ts': 'unviewed' });
    const files = [file('a.ts', { newOid: head('a') }), file('b.ts', { newOid: head('b') }), file('c.ts', { newOid: head('x') }), file('z.ts')];
    expect(remoteViewedChanges(files, true, s)).toEqual({ mark: ['a.ts'], unmark: [] });
    expect(remoteViewedChanges(files, false, s)).toEqual({ mark: [], unmark: ['b.ts'] });
  });
});
