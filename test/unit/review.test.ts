import { describe, expect, it } from 'vitest';
import type { FileChange } from '../../src/shared/branchProtocol';
import { buildTree } from '../../webview/fileFilter';
import { countViewed, filesUnder, nodeFiles, setViewed, toViewedFiles, viewedFingerprint, viewedStatus } from '../../webview/review';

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
