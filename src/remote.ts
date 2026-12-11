/**
 * GitHub and GitLab: working out where a branch's remote is hosted, links to
 * files on it, and finding the branch's pull request or merge request. All of
 * it is optional: anything that fails just leaves the links out. Free of
 * `vscode` imports so it can be tested on its own.
 */
import { createHash } from 'crypto';
import { runGitText } from './git';
import type { PullRequestInfo } from './shared/branchProtocol';

export type Provider = 'github' | 'gitlab';

export interface RemoteRepo {
  provider: Provider;
  host: string;
  /** owner/repo on GitHub; group/subgroup/project on GitLab. */
  path: string;
  /** The repository's web page. */
  webUrl: string;
  /** Base URL of the REST API. */
  apiUrl: string;
}

export interface HostOptions {
  /** Hosts of GitHub Enterprise Server. */
  githubHosts?: readonly string[];
  /** Self-hosted GitLab instances whose name doesn't say "gitlab". */
  gitlabHosts?: readonly string[];
}

export const PROVIDER_LABEL: Record<Provider, string> = { github: 'GitHub', gitlab: 'GitLab' };

/**
 * Parses a remote URL in any of git's forms (https://host/owner/repo.git,
 * git@host:owner/repo.git, ssh://git@host:22/owner/repo, git://...) into a
 * GitHub or GitLab repository. Undefined for other hosts.
 */
export function parseRemoteUrl(url: string, o: HostOptions = {}): RemoteRepo | undefined {
  const trimmed = url.trim();
  let host: string;
  let repoPath: string;
  let scheme = 'https';
  const scp = /^(?:[^@/]+@)?([^:/]+):(?!\/)(.+)$/.exec(trimmed);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    let u: URL;
    try {
      u = new URL(trimmed);
    } catch {
      return undefined;
    }
    host = u.hostname.toLowerCase();
    repoPath = decodeURIComponent(u.pathname);
    // Keep the port of a web server (it is part of its address), not of an ssh server.
    if (/^https?:$/.test(u.protocol)) {
      scheme = u.protocol.slice(0, -1);
      if (u.port) host = `${host}:${u.port}`;
    }
  } else if (scp) {
    host = scp[1].toLowerCase();
    repoPath = scp[2];
  } else {
    return undefined;
  }
  repoPath = repoPath.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '');
  if (!repoPath.includes('/')) return undefined;
  const bare = host.replace(/:\d+$/, '').replace(/^(www|ssh)\./, '');
  const inList = (list?: readonly string[]) => !!list?.some((h) => h.toLowerCase() === host || h.toLowerCase() === bare);
  let provider: Provider | undefined;
  if (bare === 'github.com' || inList(o.githubHosts)) provider = 'github';
  else if (bare === 'gitlab.com' || inList(o.gitlabHosts) || /(^|[.-])gitlab([.-]|$)/.test(bare)) provider = 'gitlab';
  if (!provider) return undefined;
  if (provider === 'github') repoPath = repoPath.split('/').slice(0, 2).join('/');
  const webHost = bare === 'github.com' ? 'github.com' : host.replace(/^ssh\./, '');
  const webUrl = `${scheme}://${webHost}/${repoPath}`;
  const apiUrl =
    provider === 'github' ? (bare === 'github.com' ? 'https://api.github.com' : `${scheme}://${webHost}/api/v3`) : `${scheme}://${webHost}/api/v4`;
  return { provider, host: webHost, path: repoPath, webUrl, apiUrl };
}

function encodePath(p: string): string {
  return p.split('/').map(encodeURIComponent).join('/');
}

/** The file as it is at a commit, on the repository's web page. Lines are 1-based and inclusive. */
export function fileUrl(repo: RemoteRepo, sha: string, file: string, lines?: { start: number; end?: number }): string {
  const sep = repo.provider === 'gitlab' ? '/-/blob/' : '/blob/';
  let url = `${repo.webUrl}${sep}${sha}/${encodePath(file)}`;
  if (lines) {
    const end = lines.end && lines.end !== lines.start ? lines.end : undefined;
    url += repo.provider === 'gitlab' ? `#L${lines.start}${end ? `-${end}` : ''}` : `#L${lines.start}${end ? `-L${end}` : ''}`;
  }
  return url;
}

/**
 * The file in the pull request's (or merge request's) list of changes. GitHub
 * names each file's anchor after the SHA-256 of its path, GitLab after its SHA-1.
 */
export function pullRequestFileUrl(pr: Pick<PullRequestInfo, 'provider' | 'url'>, file: string): string {
  if (pr.provider === 'gitlab') return `${pr.url}/diffs#${createHash('sha1').update(file).digest('hex')}`;
  return `${pr.url}/files#diff-${createHash('sha256').update(file).digest('hex')}`;
}

// ---- which remote ----

export interface BranchRemote {
  /** The remote the branch is pushed to (its upstream's, or the remote of a remote branch). */
  remote: string;
  /** The branch's name there. */
  branch: string;
}

/**
 * Where a branch lives on a remote: a local branch's upstream, or the remote
 * a remote-tracking branch belongs to. A local branch without an upstream is
 * assumed to be pushed to origin (or the only remote) under its own name.
 */
export function branchRemote(
  branch: { ref: string; remote: boolean },
  upstream: string | undefined,
  remotes: readonly string[],
): BranchRemote | undefined {
  const split = (ref: string): BranchRemote | undefined => {
    const name = ref.replace(/^refs\/remotes\//, '');
    const remote = [...remotes].sort((a, b) => b.length - a.length).find((r) => name.startsWith(`${r}/`));
    return remote ? { remote, branch: name.slice(remote.length + 1) } : undefined;
  };
  if (branch.remote) return split(branch.ref);
  if (upstream?.startsWith('refs/remotes/')) {
    const found = split(upstream);
    if (found) return found;
  }
  if (!branch.ref.startsWith('refs/heads/')) return undefined;
  const fallback = remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0] : undefined;
  return fallback ? { remote: fallback, branch: branch.ref.slice('refs/heads/'.length) } : undefined;
}

export async function remoteUrl(git: string, root: string, remote: string): Promise<string | undefined> {
  const out = await runGitText(git, ['remote', 'get-url', remote], root).catch(() => '');
  return out.trim() || undefined;
}

// ---- pull requests and merge requests ----

export type Fetch = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export interface LookupOptions {
  /** A token for the provider's API; public repositories work without one. */
  token?: string;
  fetch?: Fetch;
  timeoutMs?: number;
}

export class RemoteApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function getJson(url: string, headers: Record<string, string>, o: LookupOptions): Promise<unknown> {
  const doFetch = o.fetch ?? (globalThis.fetch as unknown as Fetch);
  const res = await doFetch(url, { headers, signal: AbortSignal.timeout(o.timeoutMs ?? 8000) });
  if (!res.ok) throw new RemoteApiError(`${new URL(url).host} answered ${res.status}`, res.status);
  return res.json();
}

interface GitHubPull {
  number: number;
  title: string;
  html_url: string;
  state: 'open' | 'closed';
  draft?: boolean;
  merged_at?: string | null;
  user?: { login?: string };
  base: { ref: string };
  head: { sha: string };
}

interface GitLabMergeRequest {
  iid: number;
  title: string;
  web_url: string;
  state: 'opened' | 'closed' | 'merged' | 'locked';
  draft?: boolean;
  work_in_progress?: boolean;
  author?: { username?: string };
  target_branch: string;
  sha?: string;
}

/** Open ones first, then the most recently updated (the API's order). */
function pick<T>(items: T[], isOpen: (t: T) => boolean): T | undefined {
  return items.find(isOpen) ?? items[0];
}

/**
 * Finds the pull request (GitHub) or merge request (GitLab) in `repo` whose
 * source is `branch`, pushed to the repository owned by `headOwner` (for pull
 * requests from forks). Prefers an open one.
 */
export async function findPullRequest(repo: RemoteRepo, branch: string, headOwner: string | undefined, o: LookupOptions = {}): Promise<PullRequestInfo | undefined> {
  if (repo.provider === 'github') {
    const owner = headOwner ?? repo.path.split('/')[0];
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'history-slider-vscode',
    };
    if (o.token) headers.Authorization = `Bearer ${o.token}`;
    const url = `${repo.apiUrl}/repos/${repo.path}/pulls?state=all&per_page=10&head=${encodeURIComponent(`${owner}:${branch}`)}`;
    const pulls = (await getJson(url, headers, o)) as GitHubPull[];
    if (!Array.isArray(pulls)) return undefined;
    const p = pick(pulls, (x) => x.state === 'open');
    if (!p) return undefined;
    return {
      provider: 'github',
      number: p.number,
      title: p.title,
      url: p.html_url,
      state: p.merged_at ? 'merged' : p.state === 'closed' ? 'closed' : p.draft ? 'draft' : 'open',
      author: p.user?.login,
      baseBranch: p.base.ref,
      headSha: p.head.sha,
    };
  }
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (o.token) headers['PRIVATE-TOKEN'] = o.token;
  const url = `${repo.apiUrl}/projects/${encodeURIComponent(repo.path)}/merge_requests?state=all&order_by=updated_at&per_page=10&source_branch=${encodeURIComponent(branch)}`;
  const mrs = (await getJson(url, headers, o)) as GitLabMergeRequest[];
  if (!Array.isArray(mrs)) return undefined;
  const m = pick(mrs, (x) => x.state === 'opened');
  if (!m) return undefined;
  return {
    provider: 'gitlab',
    number: m.iid,
    title: m.title,
    url: m.web_url,
    state: m.state === 'merged' ? 'merged' : m.state === 'opened' ? (m.draft || m.work_in_progress ? 'draft' : 'open') : 'closed',
    author: m.author?.username,
    baseBranch: m.target_branch,
    headSha: m.sha,
  };
}
