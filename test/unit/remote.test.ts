import { createHash } from 'crypto';
import { describe, expect, it } from 'vitest';
import { branchRemote, fetchReviewThreads, fetchViewedFiles, fileUrl, findPullRequest, hunkAnchor, parseRemoteUrl, pullRequestFileUrl, setFileViewed, type Fetch } from '../../src/remote';
import type { PullRequestInfo } from '../../src/shared/branchProtocol';

describe('parseRemoteUrl', () => {
  it('understands every way git writes a GitHub remote', () => {
    for (const url of [
      'https://github.com/acme/widgets.git',
      'https://user@github.com/acme/widgets',
      'git@github.com:acme/widgets.git',
      'ssh://git@github.com/acme/widgets.git',
      'ssh://git@ssh.github.com:443/acme/widgets.git',
      'git://github.com/acme/widgets',
    ]) {
      expect(parseRemoteUrl(url), url).toEqual({
        provider: 'github',
        host: 'github.com',
        path: 'acme/widgets',
        webUrl: 'https://github.com/acme/widgets',
        apiUrl: 'https://api.github.com',
      });
    }
  });

  it('keeps GitLab’s nested groups and recognises self-hosted instances', () => {
    expect(parseRemoteUrl('git@gitlab.com:group/sub/project.git')).toMatchObject({
      provider: 'gitlab',
      path: 'group/sub/project',
      webUrl: 'https://gitlab.com/group/sub/project',
      apiUrl: 'https://gitlab.com/api/v4',
    });
    expect(parseRemoteUrl('ssh://git@gitlab.example.com:2222/team/app.git')).toMatchObject({ provider: 'gitlab', webUrl: 'https://gitlab.example.com/team/app' });
    expect(parseRemoteUrl('https://git.example.com:8443/team/app.git', { gitlabHosts: ['git.example.com'] })).toMatchObject({
      provider: 'gitlab',
      webUrl: 'https://git.example.com:8443/team/app',
      apiUrl: 'https://git.example.com:8443/api/v4',
    });
    expect(parseRemoteUrl('git@github.example.com:org/repo.git', { githubHosts: ['github.example.com'] })).toMatchObject({
      provider: 'github',
      apiUrl: 'https://github.example.com/api/v3',
    });
  });

  it('leaves other hosts and local paths alone', () => {
    expect(parseRemoteUrl('https://bitbucket.org/acme/widgets.git')).toBeUndefined();
    expect(parseRemoteUrl('/srv/git/widgets.git')).toBeUndefined();
    expect(parseRemoteUrl('../widgets')).toBeUndefined();
    expect(parseRemoteUrl('https://github.com/acme')).toBeUndefined();
  });
});

describe('links', () => {
  const gh = parseRemoteUrl('git@github.com:acme/widgets.git')!;
  const gl = parseRemoteUrl('git@gitlab.com:acme/widgets.git')!;

  it('points at a file at a commit, with lines', () => {
    expect(fileUrl(gh, 'abc', 'src/a b#.ts')).toBe('https://github.com/acme/widgets/blob/abc/src/a%20b%23.ts');
    expect(fileUrl(gh, 'abc', 'a.ts', { start: 3, end: 5 })).toBe('https://github.com/acme/widgets/blob/abc/a.ts#L3-L5');
    expect(fileUrl(gl, 'abc', 'a.ts', { start: 3, end: 5 })).toBe('https://gitlab.com/acme/widgets/-/blob/abc/a.ts#L3-5');
    expect(fileUrl(gl, 'abc', 'a.ts', { start: 3 })).toBe('https://gitlab.com/acme/widgets/-/blob/abc/a.ts#L3');
  });

  it('points at a file in a pull request’s or merge request’s changes', () => {
    const sha256 = createHash('sha256').update('src/a.ts').digest('hex');
    const sha1 = createHash('sha1').update('src/a.ts').digest('hex');
    expect(pullRequestFileUrl({ provider: 'github', url: 'https://github.com/acme/widgets/pull/7' }, 'src/a.ts')).toBe(`https://github.com/acme/widgets/pull/7/files#diff-${sha256}`);
    expect(pullRequestFileUrl({ provider: 'gitlab', url: 'https://gitlab.com/acme/widgets/-/merge_requests/7' }, 'src/a.ts')).toBe(
      `https://gitlab.com/acme/widgets/-/merge_requests/7/diffs#${sha1}`,
    );
  });
});

describe('branchRemote', () => {
  const remotes = ['origin', 'upstream', 'my/fork'];
  it('uses the upstream, the remote of a remote branch, or origin', () => {
    expect(branchRemote({ ref: 'refs/heads/x', remote: false }, 'refs/remotes/upstream/feature/x', remotes)).toEqual({ remote: 'upstream', branch: 'feature/x' });
    expect(branchRemote({ ref: 'refs/remotes/my/fork/topic', remote: true }, undefined, remotes)).toEqual({ remote: 'my/fork', branch: 'topic' });
    expect(branchRemote({ ref: 'refs/heads/topic', remote: false }, undefined, remotes)).toEqual({ remote: 'origin', branch: 'topic' });
    expect(branchRemote({ ref: 'refs/heads/topic', remote: false }, undefined, [])).toBeUndefined();
    expect(branchRemote({ ref: 'HEAD', remote: false }, undefined, remotes)).toBeUndefined();
  });
});

describe('findPullRequest', () => {
  function fake(body: unknown, status = 200) {
    const calls: { url: string; headers?: Record<string, string> }[] = [];
    const fetch: Fetch = async (url, init) => {
      calls.push({ url, headers: init?.headers });
      return { ok: status < 400, status, json: async () => body };
    };
    return { fetch, calls };
  }

  it('asks GitHub for the branch’s pull requests and prefers an open one', async () => {
    const { fetch, calls } = fake([
      { number: 3, title: 'Old try', html_url: 'https://github.com/acme/widgets/pull/3', state: 'closed', merged_at: null, base: { ref: 'main' }, head: { sha: 'a' } },
      { number: 9, title: 'Add widgets', html_url: 'https://github.com/acme/widgets/pull/9', state: 'open', draft: true, user: { login: 'ada' }, base: { ref: 'develop' }, head: { sha: 'b' } },
    ]);
    const repo = parseRemoteUrl('git@github.com:acme/widgets.git')!;
    const pr = await findPullRequest(repo, 'feature/x', 'ada-fork', { fetch, token: 'tok' });
    expect(pr).toEqual({ provider: 'github', number: 9, title: 'Add widgets', url: 'https://github.com/acme/widgets/pull/9', state: 'draft', author: 'ada', baseBranch: 'develop', headSha: 'b' });
    expect(calls[0].url).toBe('https://api.github.com/repos/acme/widgets/pulls?state=all&per_page=10&head=ada-fork%3Afeature%2Fx');
    expect(calls[0].headers?.Authorization).toBe('Bearer tok');
  });

  it('reports a merged pull request as merged', async () => {
    const { fetch } = fake([{ number: 3, title: 'Done', html_url: 'u', state: 'closed', merged_at: '2026-01-01T00:00:00Z', base: { ref: 'main' }, head: { sha: 'a' } }]);
    const pr = await findPullRequest(parseRemoteUrl('https://github.com/acme/widgets')!, 'x', undefined, { fetch });
    expect(pr?.state).toBe('merged');
  });

  it('asks GitLab for merge requests from the branch', async () => {
    const { fetch, calls } = fake([
      { iid: 12, title: 'Draft: widgets', web_url: 'https://gitlab.com/g/p/-/merge_requests/12', state: 'opened', draft: true, author: { username: 'grace' }, target_branch: 'main', sha: 'c' },
    ]);
    const pr = await findPullRequest(parseRemoteUrl('git@gitlab.com:g/p.git')!, 'topic', undefined, { fetch, token: 'glpat' });
    expect(pr).toMatchObject({ provider: 'gitlab', number: 12, state: 'draft', baseBranch: 'main', author: 'grace' });
    expect(calls[0].url).toBe('https://gitlab.com/api/v4/projects/g%2Fp/merge_requests?state=all&order_by=updated_at&per_page=10&source_branch=topic');
    expect(calls[0].headers?.['PRIVATE-TOKEN']).toBe('glpat');
  });

  it('finds nothing when there is none, and fails on errors', async () => {
    expect(await findPullRequest(parseRemoteUrl('https://github.com/a/b')!, 'x', undefined, { fetch: fake([]).fetch })).toBeUndefined();
    await expect(findPullRequest(parseRemoteUrl('https://github.com/a/b')!, 'x', undefined, { fetch: fake({}, 404).fetch })).rejects.toThrow('404');
  });
});

/** A fetch that answers each URL from a list of handlers, and records the calls. */
function routes(handlers: [RegExp, (body: { query?: string; variables?: Record<string, unknown> } | undefined) => unknown][]) {
  const calls: { url: string; method?: string; headers?: Record<string, string>; body?: { query?: string; variables?: Record<string, unknown> } }[] = [];
  const fetch: Fetch = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : undefined;
    calls.push({ url, method: init?.method, headers: init?.headers, body });
    const handler = handlers.find(([re]) => re.test(url));
    if (!handler) return { ok: false, status: 404, json: async () => ({}) };
    const data = handler[1](body);
    return { ok: true, status: 200, json: async () => data };
  };
  return { fetch, calls };
}

const github = parseRemoteUrl('https://github.com/acme/widgets')!;
const gitlab = parseRemoteUrl('https://gitlab.com/g/p')!;
const ghPr: PullRequestInfo = { provider: 'github', number: 7, title: 't', url: 'https://github.com/acme/widgets/pull/7', state: 'open', baseBranch: 'main', headSha: 'h2' };

describe('review comments', () => {
  it('reads the line a GitHub comment is on from the end of its hunk', () => {
    expect(hunkAnchor('@@ -1,3 +1,4 @@\n a\n+b = 1;\n')).toBe('b = 1;');
    expect(hunkAnchor('@@ -1 +1 @@\n-gone\r\n')).toBe('gone');
    expect(hunkAnchor(undefined)).toBeUndefined();
  });

  it('groups GitHub review comments into threads, with replies in order and resolved ones marked', async () => {
    const comments = [
      { id: 1, path: 'src/a.ts', line: 12, original_line: 10, side: 'RIGHT', diff_hunk: '@@ -9 +9,2 @@\n x\n+const a = 1;', body: 'Why?', user: { login: 'ada' }, created_at: '2026-01-01T00:00:00Z', html_url: 'u1' },
      { id: 3, in_reply_to_id: 1, path: 'src/a.ts', body: 'Because.', user: { login: 'grace' }, created_at: '2026-01-02T00:00:00Z', html_url: 'u3' },
      { id: 2, path: 'src/b.ts', line: null, original_line: 4, side: 'LEFT', diff_hunk: '@@ -4 +4 @@\n-old()', body: 'Outdated', user: null, created_at: '2026-01-01T00:00:00Z', html_url: 'u2' },
      { id: 4, path: 'src/c.ts', subject_type: 'file', line: null, body: 'On the file', user: { login: 'ada' }, created_at: '2026-01-01T00:00:00Z', html_url: 'u4' },
    ];
    const { fetch, calls } = routes([
      [/pulls\/7\/comments/, () => comments],
      [/graphql/, () => ({ data: { repository: { pullRequest: { id: 'PR_1', reviewThreads: { nodes: [{ isResolved: true, comments: { nodes: [{ databaseId: 2 }] } }], pageInfo: { hasNextPage: false, endCursor: null } } } } } })],
    ]);
    const threads = await fetchReviewThreads(github, ghPr, { fetch, token: 'tok' });
    expect(calls[0].url).toBe('https://api.github.com/repos/acme/widgets/pulls/7/comments?per_page=100&page=1');
    expect(threads).toEqual([
      {
        id: 'github:1',
        path: 'src/a.ts',
        side: 'new',
        line: 12,
        originalLine: 10,
        startLine: undefined,
        anchor: 'const a = 1;',
        onFile: undefined,
        outdated: undefined,
        resolved: undefined,
        url: 'u1',
        comments: [
          { author: 'ada', body: 'Why?', createdAt: '2026-01-01T00:00:00Z', url: 'u1' },
          { author: 'grace', body: 'Because.', createdAt: '2026-01-02T00:00:00Z', url: 'u3' },
        ],
      },
      expect.objectContaining({ id: 'github:2', side: 'old', line: undefined, originalLine: 4, anchor: 'old()', outdated: true, resolved: true }),
      expect.objectContaining({ id: 'github:4', onFile: true, anchor: undefined, outdated: undefined }),
    ]);
    // Without a token there's no GraphQL call, so nothing is known to be resolved.
    const anon = routes([[/pulls\/7\/comments/, () => comments]]);
    expect((await fetchReviewThreads(github, ghPr, { fetch: anon.fetch }))[1].resolved).toBeUndefined();
    expect(anon.calls).toHaveLength(1);
  });

  it('turns GitLab discussions on lines into threads, leaving out the rest', async () => {
    const mr: PullRequestInfo = { ...ghPr, provider: 'gitlab', url: 'https://gitlab.com/g/p/-/merge_requests/7' };
    const note = (id: number, extra: object) => ({ id, body: `note ${id}`, author: { username: 'ada' }, created_at: '2026-01-01T00:00:00Z', ...extra });
    const { fetch, calls } = routes([
      [
        /discussions/,
        () => [
          { id: 'd1', notes: [note(1, { resolvable: true, resolved: true, position: { position_type: 'text', new_path: 'a.ts', old_path: 'a.ts', new_line: 5, old_line: null, head_sha: 'h2' } }), note(2, { resolvable: true, resolved: true })] },
          { id: 'd2', notes: [note(3, { position: { position_type: 'text', new_path: 'b.ts', old_path: 'b-old.ts', new_line: null, old_line: 8, head_sha: 'h1' } })] },
          { id: 'd3', notes: [note(4, {})] },
          { id: 'd4', notes: [note(5, { system: true, position: { position_type: 'text', new_path: 'a.ts', new_line: 1 } })] },
        ],
      ],
    ]);
    const threads = await fetchReviewThreads(gitlab, mr, { fetch, token: 'glpat' });
    expect(calls[0].url).toBe('https://gitlab.com/api/v4/projects/g%2Fp/merge_requests/7/discussions?per_page=100&page=1');
    expect(calls[0].headers).toMatchObject({ 'PRIVATE-TOKEN': 'glpat' });
    expect(threads).toEqual([
      expect.objectContaining({ id: 'gitlab:d1', path: 'a.ts', side: 'new', line: 5, resolved: true, outdated: undefined, url: `${mr.url}#note_1` }),
      expect.objectContaining({ id: 'gitlab:d2', path: 'b-old.ts', side: 'old', line: 8, outdated: true }),
    ]);
    expect(threads[0].comments.map((c) => c.body)).toEqual(['note 1', 'note 2']);
  });
});

describe("GitHub's viewed files", () => {
  it('reads every page of files, and marks and unmarks them', async () => {
    const page = (nodes: object[], next: string | null) => ({ data: { repository: { pullRequest: { id: 'PR_kw', files: { nodes, pageInfo: { hasNextPage: !!next, endCursor: next } } } } } });
    const { fetch, calls } = routes([
      [
        /graphql/,
        (body) =>
          body?.query?.includes('mutation')
            ? { data: { markFileAsViewed: { clientMutationId: null } } }
            : body?.variables?.cursor
              ? page([{ path: 'c.ts', viewerViewedState: 'DISMISSED' }], null)
              : page([{ path: 'a.ts', viewerViewedState: 'VIEWED' }, { path: 'b.ts', viewerViewedState: 'UNVIEWED' }], 'next'),
      ],
    ]);
    expect(await fetchViewedFiles(github, 7, { fetch, token: 'tok' })).toEqual({ id: 'PR_kw', files: { 'a.ts': 'viewed', 'b.ts': 'unviewed', 'c.ts': 'dismissed' } });
    expect(calls[0]).toMatchObject({ url: 'https://api.github.com/graphql', method: 'POST', headers: { Authorization: 'Bearer tok' }, body: { variables: { owner: 'acme', name: 'widgets', number: 7, cursor: null } } });
    expect(calls[1].body!.variables!.cursor).toBe('next');
    await setFileViewed(github, 'PR_kw', 'a.ts', true, { fetch, token: 'tok' });
    expect(calls[2].body).toMatchObject({ variables: { id: 'PR_kw', path: 'a.ts' } });
    expect(calls[2].body!.query).toContain('markFileAsViewed');
  });

  it('needs a sign-in, and reports GraphQL errors', async () => {
    await expect(fetchViewedFiles(github, 7, {})).rejects.toThrow('sign-in');
    const { fetch } = routes([[/graphql/, () => ({ errors: [{ message: 'Resource not accessible' }] })]]);
    await expect(setFileViewed(github, 'PR_kw', 'a.ts', false, { fetch, token: 'tok' })).rejects.toThrow('Resource not accessible');
  });

  it('talks to GitHub Enterprise Server at its own GraphQL address', async () => {
    const ghe = parseRemoteUrl('https://git.acme.dev/team/app', { githubHosts: ['git.acme.dev'] })!;
    const { fetch, calls } = routes([[/graphql/, () => ({ data: {} })]]);
    await setFileViewed(ghe, 'id', 'a.ts', true, { fetch, token: 'tok' });
    expect(calls[0].url).toBe('https://git.acme.dev/api/graphql');
  });
});
