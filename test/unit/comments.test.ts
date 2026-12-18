import { describe, expect, it } from 'vitest';
import type { ReviewThread } from '../../src/shared/branchProtocol';
import { commentHtml, draftId, draftThread, placeThreads, threadHtml } from '../../webview/comments';

const thread = (id: string, extra: Partial<ReviewThread>): ReviewThread => ({ id, path: 'a.ts', side: 'new', url: 'u', comments: [], ...extra });
const text = ['one', 'two', 'three', 'two', 'five'].join('\n');

describe('placing review comments', () => {
  const opts = { newPath: 'a.ts', oldPath: 'a.ts', oldText: text, newText: text, atHead: false, showOld: true };

  it('puts a comment on its line, or on the nearest line with its text when the file changed', () => {
    const p = placeThreads(
      [thread('same', { line: 2, anchor: 'two' }), thread('moved', { line: 5, anchor: 'two' }), thread('gone', { line: 1, anchor: 'nope' }), thread('outdated', { originalLine: 3, outdated: true, anchor: 'three' })],
      opts,
    );
    expect(p.placed.map((x) => [x.thread.id, x.afterLine, !!x.moved])).toEqual([
      ['same', 2, false],
      ['moved', 4, true],
      ['outdated', 3, true],
    ]);
    expect(p.elsewhere.map((t) => t.id)).toEqual(['gone']);
  });

  it('places comments without their line’s text (GitLab) on the head version only', () => {
    const t = thread('g', { line: 3 });
    expect(placeThreads([t], opts).elsewhere).toEqual([t]);
    expect(placeThreads([t], { ...opts, atHead: true }).placed[0].afterLine).toBe(3);
    expect(placeThreads([{ ...t, line: 99 }], { ...opts, atHead: true }).elsewhere).toHaveLength(1);
  });

  it('keeps old-side comments for when the old side shows, file comments at the top, and other files out', () => {
    const old = thread('old', { side: 'old', line: 1, anchor: 'one' });
    const onFile = thread('file', { onFile: true });
    const other = thread('other', { path: 'b.ts', line: 1, anchor: 'one' });
    expect(placeThreads([old, onFile, other], opts).placed.map((x) => [x.thread.id, x.side, x.afterLine])).toEqual([
      ['old', 'old', 1],
      ['file', 'new', 0],
    ]);
    expect(placeThreads([old], { ...opts, showOld: false }).elsewhere).toEqual([old]);
    // A blank line could be anywhere: only where it was written.
    expect(placeThreads([thread('blank', { line: 1, anchor: '' })], opts).elsewhere).toHaveLength(1);
  });
});

describe('comment text', () => {
  it('escapes everything, and formats code, bold and suggested changes', () => {
    expect(commentHtml('Use `x<y>` **now**')).toBe('<div class="hs-text">Use <code>x&lt;y&gt;</code> <strong>now</strong></div>');
    expect(commentHtml('Try:\n```suggestion\nconst a = 1;\n```\nok')).toBe(
      '<div class="hs-text">Try:</div><div class="hs-code-label">Suggested change</div><pre class="hs-code">const a = 1;</pre><div class="hs-text">ok</div>',
    );
    expect(commentHtml('<img src=x onerror=alert(1)>')).not.toContain('<img');
  });
});

describe('pending comments', () => {
  const draft = { id: 'd1', path: 'b.ts', oldPath: 'a.ts', side: 'old' as const, line: 4, startLine: 2, anchor: 'x', commitId: 'abc', body: 'Hm', createdAt: '2026-01-01T00:00:00Z' };

  it('become threads on their side’s path, marked as pending', () => {
    const t = draftThread(draft, 'me');
    expect(t).toMatchObject({ id: 'draft:d1', path: 'a.ts', side: 'old', line: 4, startLine: 2, pending: true, url: '' });
    expect(t.comments).toEqual([{ author: 'me', body: 'Hm', createdAt: draft.createdAt }]);
    expect(draftThread({ ...draft, side: 'new' }, 'me').path).toBe('b.ts');
    expect(draftId(t.id)).toBe('d1');
    expect(draftId('github:5')).toBeUndefined();
  });

  it('offer edit and delete, while posted ones offer reply and resolve when they can', () => {
    const look = { provider: 'GitHub', collapsed: false, actions: true };
    const pending = threadHtml(draftThread(draft, 'me'), look);
    expect(pending).toContain('data-cmd="editDraft"');
    expect(pending).not.toContain('data-cmd="replyThread"');
    const posted = threadHtml(thread('github:1', { comments: [{ author: 'a', body: 'b', createdAt: '' }], canResolve: true, resolved: true }), look);
    expect(posted).toContain('data-cmd="replyThread"');
    expect(posted).toContain('data-resolved="false"');
    expect(threadHtml(thread('github:2', { comments: [{ author: 'a', body: 'b', createdAt: '' }] }), look)).not.toContain('resolveThread');
    expect(threadHtml(thread('github:3', { comments: [{ author: 'a', body: 'b', createdAt: '' }] }), { ...look, actions: false })).not.toContain('replyThread');
  });
});
