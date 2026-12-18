import { describe, expect, it } from 'vitest';
import { parseRemoteUrl, type Fetch } from '../../src/remote';
import {
  fetchReviewStatus,
  gitlabPosition,
  linePair,
  postComment,
  postReply,
  reviewerStates,
  setThreadResolved,
  submitReview,
  summarizeChecks,
  unapprove,
  type DiffRefs,
} from '../../src/reviewApi';
import { parseHunks } from '../../src/staging';
import type { CommentTarget, DraftComment, PullRequestInfo } from '../../src/shared/branchProtocol';

/** A fetch that answers each method and URL from a list of handlers, and records the calls. */
function routes(handlers: [string, RegExp, (body: Record<string, unknown> | undefined) => unknown, number?][]) {
  const calls: { method: string; url: string; headers?: Record<string, string>; body?: Record<string, unknown> }[] = [];
  const fetch: Fetch = async (url, init) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, url, headers: init?.headers, body });
    const handler = handlers.find(([m, re]) => m === method && re.test(url));
    if (!handler) return { ok: false, status: 404, json: async () => ({ message: 'Not Found' }) };
    const status = handler[3] ?? 200;
    const data = handler[2](body);
    return { ok: status < 400, status, json: async () => data };
  };
  return { fetch, calls };
}

const github = parseRemoteUrl('https://github.com/acme/widgets')!;
const gitlab = parseRemoteUrl('https://gitlab.com/g/p')!;
const pr: PullRequestInfo = { provider: 'github', number: 7, title: 't', url: 'https://github.com/acme/widgets/pull/7', state: 'open', baseBranch: 'main', headSha: 'h2', author: 'ada' };
const mr: PullRequestInfo = { ...pr, provider: 'gitlab', url: 'https://gitlab.com/g/p/-/merge_requests/7' };
const target: CommentTarget = { path: 'src/a.ts', side: 'new', line: 12, anchor: 'const a = 1;', commitId: 'h2' };
const refs: DiffRefs = { baseSha: 'b0', startSha: 's0', headSha: 'h2' };
const draft = (id: string, extra: Partial<DraftComment> = {}): DraftComment => ({ ...target, id, body: `comment ${id}`, createdAt: '2026-01-01T00:00:00Z', ...extra });

describe('linePair', () => {
  // old: a b c d e      new: a X b d e Y
  const hunks = parseHunks('@@ -1,0 +2 @@\n+X\n@@ -3 +3,0 @@\n-c\n@@ -5,0 +6 @@\n+Y\n');

  it('gives an unchanged line its line on the other side', () => {
    expect(linePair(hunks, 'new', 1)).toEqual({ oldLine: 1, newLine: 1 });
    expect(linePair(hunks, 'new', 3)).toEqual({ oldLine: 2, newLine: 3 });
    expect(linePair(hunks, 'new', 4)).toEqual({ oldLine: 4, newLine: 4 });
    expect(linePair(hunks, 'new', 5)).toEqual({ oldLine: 5, newLine: 5 });
    expect(linePair(hunks, 'old', 2)).toEqual({ oldLine: 2, newLine: 3 });
    expect(linePair(hunks, 'old', 5)).toEqual({ oldLine: 5, newLine: 5 });
  });

  it('gives an added or removed line only its own side', () => {
    expect(linePair(hunks, 'new', 2)).toEqual({ newLine: 2 });
    expect(linePair(hunks, 'new', 6)).toEqual({ newLine: 6 });
    expect(linePair(hunks, 'old', 3)).toEqual({ oldLine: 3 });
  });

  it('maps lines one to one without changes', () => {
    expect(linePair([], 'new', 9)).toEqual({ oldLine: 9, newLine: 9 });
  });

  it('follows lines past a replaced block of another size', () => {
    // Lines 2-3 of the old side became lines 2-5 of the new.
    const h = parseHunks('@@ -2,2 +2,4 @@\n');
    expect(linePair(h, 'new', 6)).toEqual({ oldLine: 4, newLine: 6 });
    expect(linePair(h, 'old', 4)).toEqual({ oldLine: 4, newLine: 6 });
    expect(linePair(h, 'new', 4)).toEqual({ newLine: 4 });
  });
});

describe('writing comments', () => {
  it('posts a GitHub comment on a line, or on several', async () => {
    const { fetch, calls } = routes([['POST', /pulls\/7\/comments$/, () => ({ id: 1 })]]);
    await postComment(github, pr, target, 'Why?', { fetch, token: 'tok' });
    await postComment(github, pr, { ...target, side: 'old', startLine: 10 }, 'Hmm', { fetch, token: 'tok' });
    expect(calls[0]).toMatchObject({ method: 'POST', url: 'https://api.github.com/repos/acme/widgets/pulls/7/comments', headers: { Authorization: 'Bearer tok' } });
    expect(calls[0].body).toEqual({ body: 'Why?', commit_id: 'h2', path: 'src/a.ts', line: 12, side: 'RIGHT' });
    expect(calls[1].body).toEqual({ body: 'Hmm', commit_id: 'h2', path: 'src/a.ts', line: 12, side: 'LEFT', start_line: 10, start_side: 'LEFT' });
  });

  it('places a GitLab comment with the diff refs and the line on each side', async () => {
    const { fetch, calls } = routes([['POST', /discussions$/, () => ({ id: 'd' })]]);
    await postComment(gitlab, mr, { ...target, oldPath: 'src/old-a.ts' }, 'Why?', { fetch, token: 'glpat' }, async () => ({ refs, lines: { oldLine: 10, newLine: 12 } }));
    expect(calls[0].url).toBe('https://gitlab.com/api/v4/projects/g%2Fp/merge_requests/7/discussions');
    expect(calls[0].headers).toMatchObject({ 'PRIVATE-TOKEN': 'glpat' });
    expect(calls[0].body).toEqual({
      body: 'Why?',
      position: { position_type: 'text', base_sha: 'b0', start_sha: 's0', head_sha: 'h2', old_path: 'src/old-a.ts', new_path: 'src/a.ts', old_line: 10, new_line: 12 },
    });
    expect(gitlabPosition(target, refs, { newLine: 12 })).not.toHaveProperty('old_line');
  });

  it('says why the API refused, in its own words', async () => {
    const { fetch } = routes([
      ['POST', /comments$/, () => ({ message: 'Validation Failed', errors: [{ message: 'line must be part of the diff' }] }), 422],
    ]);
    await expect(postComment(github, pr, target, 'x', { fetch, token: 'tok' })).rejects.toThrow('api.github.com answered 422: Validation Failed; line must be part of the diff');
    const gl = routes([['POST', /discussions$/, () => ({ message: { base: ['line_code can’t be blank'] } }), 400]]);
    await expect(postComment(gitlab, mr, target, 'x', { fetch: gl.fetch }, async () => ({ refs, lines: {} }))).rejects.toThrow('400: base line_code can’t be blank');
  });

  it('replies to threads and resolves them', async () => {
    const { fetch, calls } = routes([
      ['POST', /replies$/, () => ({})],
      ['POST', /discussions\/d1\/notes$/, () => ({})],
      ['POST', /graphql$/, () => ({ data: { resolveReviewThread: { thread: { isResolved: true } } } })],
      ['PUT', /discussions\/d1\?resolved=false$/, () => ({})],
    ]);
    await postReply(github, pr, 'github:42', 'Thanks', { fetch, token: 'tok' });
    await postReply(gitlab, mr, 'gitlab:d1', 'Thanks', { fetch, token: 'glpat' });
    await setThreadResolved(github, pr, { id: 'github:42', nodeId: 'PRRT_1' }, true, { fetch, token: 'tok' });
    await setThreadResolved(gitlab, mr, { id: 'gitlab:d1' }, false, { fetch, token: 'glpat' });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'POST https://api.github.com/repos/acme/widgets/pulls/7/comments/42/replies',
      'POST https://gitlab.com/api/v4/projects/g%2Fp/merge_requests/7/discussions/d1/notes',
      'POST https://api.github.com/graphql',
      'PUT https://gitlab.com/api/v4/projects/g%2Fp/merge_requests/7/discussions/d1?resolved=false',
    ]);
    expect(calls[0].body).toEqual({ body: 'Thanks' });
    expect(calls[2].body?.query).toContain('resolveReviewThread');
    expect(calls[2].body?.variables).toEqual({ id: 'PRRT_1' });
    await expect(setThreadResolved(github, pr, { id: 'github:42' }, true, { fetch, token: 'tok' })).rejects.toThrow('sign-in');
    await expect(postReply(github, pr, 'gitlab:d1', 'x', { fetch, token: 'tok' })).rejects.toThrow('not on this pull request');
  });
});

describe('submitting a review', () => {
  it('sends a GitHub review in one request, with its comments and verdict', async () => {
    const { fetch, calls } = routes([['POST', /pulls\/7\/reviews$/, () => ({ id: 9 })]]);
    const posted: string[] = [];
    await submitReview(github, pr, { event: 'requestChanges', body: ' Fix these ', drafts: [draft('a'), draft('b', { line: 3, startLine: 1 })], onPosted: (id) => posted.push(id) }, { fetch, token: 'tok' });
    expect(calls[0].body).toEqual({
      commit_id: 'h2',
      body: 'Fix these',
      event: 'REQUEST_CHANGES',
      comments: [
        { path: 'src/a.ts', line: 12, side: 'RIGHT', body: 'comment a' },
        { path: 'src/a.ts', line: 3, side: 'RIGHT', start_line: 1, start_side: 'RIGHT', body: 'comment b' },
      ],
    });
    expect(posted).toEqual(['a', 'b']);
    await submitReview(github, pr, { event: 'approve', body: '', drafts: [] }, { fetch, token: 'tok' });
    expect(calls[1].body).toEqual({ commit_id: 'h2', event: 'APPROVE', comments: [] });
  });

  it('refuses a GitHub review that says nothing', async () => {
    const { fetch, calls } = routes([]);
    await expect(submitReview(github, pr, { event: 'comment', body: ' ', drafts: [] }, { fetch })).rejects.toThrow('Write a comment');
    await expect(submitReview(github, pr, { event: 'requestChanges', body: '', drafts: [draft('a')] }, { fetch })).rejects.toThrow('needs a comment');
    expect(calls).toHaveLength(0);
  });

  it('turns a GitLab review into discussions, a comment and an approval, keeping what failed', async () => {
    let n = 0;
    const { fetch, calls } = routes([
      ['POST', /discussions$/, () => ({ message: 'boom' }), undefined],
      ['POST', /notes$/, () => ({})],
      ['POST', /approve$/, () => ({})],
    ]);
    const posted: string[] = [];
    const position = async (t: CommentTarget) => ({ refs, lines: { newLine: t.line } });
    await submitReview(gitlab, mr, { event: 'approve', body: 'LGTM', drafts: [draft('a'), draft('b')], position, onPosted: (id) => posted.push(id) }, { fetch, token: 'glpat' });
    expect(calls.map((c) => c.url.replace('https://gitlab.com/api/v4/projects/g%2Fp/merge_requests/7', ''))).toEqual(['/discussions', '/discussions', '/notes', '/approve']);
    expect(calls[2].body).toEqual({ body: 'LGTM' });
    expect(calls[3].body).toEqual({ sha: 'h2' });
    expect(posted).toEqual(['a', 'b']);

    // The second comment fails: the first is posted, nothing after it is.
    const failing = routes([['POST', /discussions$/, () => (++n === 2 ? { message: 'line_code is invalid' } : {}), undefined]]);
    const fail: Fetch = async (url, init) => {
      const res = await failing.fetch(url, init);
      return n === 2 ? { ...res, ok: false, status: 400 } : res;
    };
    const left: string[] = [];
    await expect(
      submitReview(gitlab, mr, { event: 'approve', body: 'LGTM', drafts: [draft('a'), draft('b'), draft('c')], position, onPosted: (id) => left.push(id) }, { fetch: fail, token: 'glpat' }),
    ).rejects.toThrow('line_code is invalid');
    expect(left).toEqual(['a']);
    expect(failing.calls).toHaveLength(2);
  });

  it('can’t request changes on GitLab, and revokes approvals there only', async () => {
    const { fetch, calls } = routes([['POST', /unapprove$/, () => ({})]]);
    await expect(submitReview(gitlab, mr, { event: 'requestChanges', body: 'x', drafts: [] }, { fetch })).rejects.toThrow('can’t request changes');
    await unapprove(gitlab, mr, { fetch, token: 'glpat' });
    expect(calls.map((c) => c.url)).toEqual(['https://gitlab.com/api/v4/projects/g%2Fp/merge_requests/7/unapprove']);
    await expect(unapprove(github, pr, { fetch })).rejects.toThrow('Only GitLab');
  });
});

describe('the review panel’s status', () => {
  it('takes each reviewer’s latest verdict, which a later comment doesn’t replace', () => {
    const r = (login: string, state: string) => ({ user: { login }, state, html_url: `${login}-${state}` }) as Parameters<typeof reviewerStates>[0][number];
    expect(
      reviewerStates(
        [r('grace', 'CHANGES_REQUESTED'), r('grace', 'COMMENTED'), r('linus', 'APPROVED'), r('linus', 'DISMISSED'), r('ada', 'COMMENTED'), r('bob', 'PENDING'), r('kim', 'COMMENTED'), r('kim', 'APPROVED')],
        ['tim', 'kim'],
        'ada',
      ),
    ).toEqual([
      { author: 'grace', state: 'changesRequested', url: 'grace-CHANGES_REQUESTED' },
      { author: 'linus', state: 'dismissed', url: 'linus-DISMISSED' },
      { author: 'kim', state: 'requested', url: 'kim-APPROVED' },
      { author: 'tim', state: 'requested', url: undefined },
    ]);
  });

  it('sums up checks', () => {
    expect(summarizeChecks([])).toBeUndefined();
    expect(summarizeChecks([{ name: 'a', state: 'success' }, { name: 'b', state: 'skipped' }])?.state).toBe('success');
    expect(summarizeChecks([{ name: 'a', state: 'success' }, { name: 'b', state: 'pending' }])?.state).toBe('pending');
    expect(summarizeChecks([{ name: 'a', state: 'failure' }, { name: 'b', state: 'pending' }])?.state).toBe('failure');
  });

  it('reads GitHub’s reviewers, checks and description', async () => {
    const { fetch } = routes([
      ['GET', /pulls\/7$/, () => ({ body: 'The *why*', user: { login: 'ada' }, requested_reviewers: [{ login: 'tim' }], requested_teams: [{ slug: 'core' }] })],
      ['GET', /pulls\/7\/reviews/, () => [{ user: { login: 'grace' }, state: 'APPROVED' }]],
      ['GET', /\/user$/, () => ({ login: 'ada' })],
      ['GET', /commits\/h2\/check-runs/, () => ({ check_runs: [{ name: 'build', status: 'completed', conclusion: 'failure', html_url: 'run1' }, { name: 'lint', status: 'in_progress' }] })],
      ['GET', /commits\/h2\/status$/, () => ({ statuses: [{ context: 'ci/legacy', state: 'success', target_url: 'legacy' }] })],
    ]);
    const { status, refs: none } = await fetchReviewStatus(github, pr, { fetch, token: 'tok' });
    expect(none).toBeUndefined();
    expect(status).toEqual({
      viewer: 'ada',
      isAuthor: true,
      reviewers: [
        { author: 'grace', state: 'approved', url: undefined },
        { author: 'tim', state: 'requested', url: undefined },
        { author: 'core', state: 'requested', url: undefined },
      ],
      checks: {
        state: 'failure',
        url: 'https://github.com/acme/widgets/pull/7/checks',
        runs: [
          { name: 'build', state: 'failure', url: 'run1' },
          { name: 'lint', state: 'pending', url: undefined },
          { name: 'ci/legacy', state: 'success', url: 'legacy' },
        ],
      },
      description: 'The *why*',
      canRequestChanges: true,
      canUnapprove: false,
    });
  });

  it('reads GitLab’s approvals, pipeline, description and diff refs', async () => {
    const { fetch } = routes([
      [
        'GET',
        /merge_requests\/7$/,
        () => ({
          description: 'Desc',
          author: { username: 'ada' },
          reviewers: [{ username: 'grace' }, { username: 'me' }],
          head_pipeline: { status: 'running', web_url: 'pipe' },
          diff_refs: { base_sha: 'b0', start_sha: 's0', head_sha: 'h2' },
        }),
      ],
      ['GET', /approvals$/, () => ({ approvals_required: 2, approvals_left: 1, approved_by: [{ user: { username: 'me' } }], user_has_approved: true })],
      ['GET', /\/user$/, () => ({ username: 'me' })],
    ]);
    const { status, refs: r } = await fetchReviewStatus(gitlab, mr, { fetch, token: 'glpat' });
    expect(r).toEqual(refs);
    expect(status).toMatchObject({
      viewer: 'me',
      reviewers: [
        { author: 'me', state: 'approved' },
        { author: 'grace', state: 'requested' },
      ],
      checks: { state: 'pending', runs: [{ name: 'Pipeline', state: 'pending', url: 'pipe' }], url: 'pipe' },
      description: 'Desc',
      approvalsRequired: 2,
      approvalsLeft: 1,
      approvedByViewer: true,
      canRequestChanges: false,
      canUnapprove: true,
    });
    expect(status.isAuthor).toBeUndefined();
  });

  it('leaves out what can’t be read', async () => {
    const { status } = await fetchReviewStatus(github, pr, { fetch: routes([]).fetch });
    expect(status).toEqual({ viewer: undefined, isAuthor: undefined, reviewers: [], checks: undefined, description: undefined, canRequestChanges: true, canUnapprove: false });
  });
});
