import { createHash } from 'crypto';
import { describe, expect, it } from 'vitest';
import { branchRemote, fileUrl, findPullRequest, parseRemoteUrl, pullRequestFileUrl, type Fetch } from '../../src/remote';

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
