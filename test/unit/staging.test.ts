import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyHunks, parseHunks, reverseHunks, selectHunks, splitLines, stageChanges, unstageChanges } from '../../src/staging';
import { TestRepo } from './gitRepo';

describe('hunks', () => {
  it('reads hunk headers, with counts of 1 left out', () => {
    const diff = ['diff --git a/x b/x', '@@ -1 +1 @@', '-a', '+b', '@@ -4,0 +5,2 @@ ctx', '+c', '+d', '@@ -9,3 +10,0 @@', '-e', '-f', '-g'].join('\n');
    expect(parseHunks(diff)).toEqual([
      { oldStart: 1, oldCount: 1, newStart: 1, newCount: 1 },
      { oldStart: 4, oldCount: 0, newStart: 5, newCount: 2 },
      { oldStart: 9, oldCount: 3, newStart: 10, newCount: 0 },
    ]);
  });

  it('selects the hunks a range touches, cutting partly selected ones down', () => {
    const hunks = [
      { oldStart: 2, oldCount: 3, newStart: 2, newCount: 3 },
      { oldStart: 8, oldCount: 1, newStart: 8, newCount: 3 },
      { oldStart: 12, oldCount: 2, newStart: 13, newCount: 0 },
    ];
    expect(selectHunks(hunks, [{ start: 3, end: 3 }])).toEqual([{ oldStart: 3, oldCount: 1, newStart: 3, newCount: 1 }]);
    expect(selectHunks(hunks, [{ start: 9, end: 20 }])).toEqual([
      { oldStart: 8, oldCount: 1, newStart: 9, newCount: 2 },
      { oldStart: 12, oldCount: 2, newStart: 13, newCount: 0 },
    ]);
    // A deletion between lines 13 and 14 is touched from either line.
    expect(selectHunks(hunks, [{ start: 14, end: 14 }])).toHaveLength(1);
    expect(selectHunks(hunks, [{ start: 5, end: 7 }])).toEqual([]);
  });

  it('applies and reverses hunks, keeping line endings', () => {
    const oldLines = splitLines('a\r\nb\r\nc');
    const newLines = splitLines('a\r\nB\r\nc\r\nd\n');
    const hunks = [
      { oldStart: 2, oldCount: 1, newStart: 2, newCount: 1 },
      { oldStart: 3, oldCount: 1, newStart: 3, newCount: 2 },
    ];
    expect(applyHunks(oldLines, newLines, hunks).join('')).toBe('a\r\nB\r\nc\r\nd\n');
    expect(applyHunks(oldLines, newLines, [hunks[0]]).join('')).toBe('a\r\nB\r\nc');
    expect(applyHunks(newLines, oldLines, reverseHunks([hunks[1]])).join('')).toBe('a\r\nB\r\nc');
  });
});

describe('staging', () => {
  let repo: TestRepo;
  const opts = (file: string) => ({ git: 'git', root: repo.root, file });
  const staged = (file: string) => repo.git('show', `:${file}`);

  beforeEach(() => {
    repo = new TestRepo();
    repo.write('src/a.txt', 'one\ntwo\nthree\nfour\nfive\n');
    repo.commit('add a');
  });
  afterEach(() => repo.dispose());

  it('stages only the changes on the selected lines', async () => {
    repo.write('src/a.txt', 'ONE\ntwo\nthree\nfour\nFIVE\nsix\n');
    expect(await stageChanges({ ...opts('src/a.txt'), ranges: [{ start: 5, end: 6 }] })).toBe(1);
    expect(staged('src/a.txt')).toBe('one\ntwo\nthree\nfour\nFIVE\nsix\n');
    expect(await stageChanges({ ...opts('src/a.txt'), ranges: [{ start: 1, end: 1 }] })).toBe(1);
    expect(staged('src/a.txt')).toBe('ONE\ntwo\nthree\nfour\nFIVE\nsix\n');
    expect(await stageChanges({ ...opts('src/a.txt'), ranges: [{ start: 1, end: 6 }] })).toBe(0);
  });

  it('stages unsaved text rather than the file on disk', async () => {
    const working = Buffer.from('one\ntwo\nTHREE\nfour\nfive\n');
    expect(await stageChanges({ ...opts('src/a.txt'), working, ranges: [{ start: 3, end: 3 }] })).toBe(1);
    expect(staged('src/a.txt')).toBe('one\ntwo\nTHREE\nfour\nfive\n');
  });

  it('stages a deletion selected from the line next to it', async () => {
    repo.write('src/a.txt', 'one\nfour\nfive\n');
    expect(await stageChanges({ ...opts('src/a.txt'), ranges: [{ start: 2, end: 2 }] })).toBe(1);
    expect(staged('src/a.txt')).toBe('one\nfour\nfive\n');
  });

  it('stages a whole new file, and its first lines', async () => {
    repo.write('new.txt', 'x\ny\n');
    expect(await stageChanges({ ...opts('new.txt'), ranges: [{ start: 1, end: 1 }] })).toBe(1);
    expect(staged('new.txt')).toBe('x\n');
    expect(await stageChanges(opts('new.txt'))).toBe(1);
    expect(staged('new.txt')).toBe('x\ny\n');
  });

  it('stages a deleted file as deleted', async () => {
    repo.git('rm', '-q', '--cached', 'src/a.txt');
    repo.git('reset', '-q');
    (await import('fs')).rmSync(repo.path('src/a.txt'));
    expect(await stageChanges(opts('src/a.txt'))).toBe(1);
    expect(repo.git('ls-files', 'src/a.txt')).toBe('');
  });

  it('keeps the line endings git would store', async () => {
    repo.git('config', 'core.autocrlf', 'true');
    repo.write('src/a.txt', 'one\r\nTWO\r\nthree\r\nfour\r\nFIVE\r\n');
    expect(await stageChanges({ ...opts('src/a.txt'), ranges: [{ start: 2, end: 2 }] })).toBe(1);
    expect(staged('src/a.txt')).toBe('one\nTWO\nthree\nfour\nfive\n');
  });

  it('unstages the selected lines of the staged version, or all of it', async () => {
    repo.write('src/a.txt', 'ONE\ntwo\nthree\nfour\nFIVE\n');
    await stageChanges(opts('src/a.txt'));
    expect(await unstageChanges({ ...opts('src/a.txt'), ranges: [{ start: 5, end: 5 }] })).toBe(1);
    expect(staged('src/a.txt')).toBe('ONE\ntwo\nthree\nfour\nfive\n');
    expect(await unstageChanges(opts('src/a.txt'))).toBe(1);
    expect(staged('src/a.txt')).toBe('one\ntwo\nthree\nfour\nfive\n');
    expect(await unstageChanges(opts('src/a.txt'))).toBe(0);
  });

  it('unstages a new file by taking it out of the index', async () => {
    repo.write('new.txt', 'x\n');
    await stageChanges(opts('new.txt'));
    expect(await unstageChanges(opts('new.txt'))).toBe(1);
    expect(repo.git('ls-files', 'new.txt')).toBe('');
  });
});
