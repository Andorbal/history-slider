/**
 * GitHub and GitLab: working out where a branch's remote is hosted, links to
 * files on it, and finding the branch's pull request or merge request. All of
 * it is optional: anything that fails just leaves the links out. Free of
 * `vscode` imports so it can be tested on its own.
 */
import { createHash } from 'crypto';
import { runGitText } from './git';
import type { PullRequestInfo, RemoteViewed, ReviewComment, ReviewThread } from './shared/branchProtocol';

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

export type Fetch = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{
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

/** What an API said went wrong: GitHub's and GitLab's `message`, and GitHub's list of `errors`. */
async function errorDetail(res: { json(): Promise<unknown> }): Promise<string> {
  try {
    const body = (await res.json()) as { message?: unknown; error?: unknown; errors?: unknown };
    const parts: string[] = [];
    const add = (v: unknown) => {
      if (typeof v === 'string' && v.trim()) parts.push(v.trim());
      else if (Array.isArray(v)) v.forEach(add);
      else if (v && typeof v === 'object') {
        const o = v as { message?: unknown };
        if (typeof o.message === 'string') add(o.message);
        else for (const [k, x] of Object.entries(v)) add(Array.isArray(x) ? x.map((y) => `${k} ${String(y)}`) : x);
      }
    };
    add(body?.message ?? body?.error);
    add(body?.errors);
    return [...new Set(parts)].join('; ');
  } catch {
    return '';
  }
}

/** Sends a request to a REST or GraphQL API and reads its JSON answer (undefined when it has none). */
export async function request(
  url: string,
  headers: Record<string, string>,
  o: LookupOptions,
  send?: { method?: string; body?: unknown },
): Promise<unknown> {
  const doFetch = o.fetch ?? (globalThis.fetch as unknown as Fetch);
  const method = send?.method ?? (send?.body === undefined ? 'GET' : 'POST');
  const init =
    send?.body === undefined
      ? { method, headers }
      : { method, body: JSON.stringify(send.body), headers: { ...headers, 'Content-Type': 'application/json' } };
  const res = await doFetch(url, { ...init, signal: AbortSignal.timeout(o.timeoutMs ?? (method === 'GET' ? 8000 : 20000)) });
  if (!res.ok) {
    const detail = method === 'GET' ? '' : await errorDetail(res);
    throw new RemoteApiError(`${new URL(url).host} answered ${res.status}${detail ? `: ${detail}` : ''}`, res.status);
  }
  return res.json().catch(() => undefined);
}

async function getJson(url: string, headers: Record<string, string>, o: LookupOptions, post?: unknown): Promise<unknown> {
  return request(url, headers, o, post === undefined ? undefined : { body: post });
}

export function githubHeaders(token: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'history-slider-vscode',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

export function gitlabHeaders(token: string | undefined): Record<string, string> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (token) headers['PRIVATE-TOKEN'] = token;
  return headers;
}

/** Pages of a REST list, up to `maxPages` of 100. */
export async function getPages<T>(url: string, headers: Record<string, string>, o: LookupOptions, maxPages = 10): Promise<T[]> {
  const out: T[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const items = (await getJson(`${url}${url.includes('?') ? '&' : '?'}per_page=100&page=${page}`, headers, o)) as T[];
    if (!Array.isArray(items)) break;
    out.push(...items);
    if (items.length < 100) break;
  }
  return out;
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
  node_id?: string;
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
    const headers = githubHeaders(o.token);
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
      nodeId: p.node_id,
    };
  }
  const headers = gitlabHeaders(o.token);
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

// ---- review comments ----

interface GitHubReviewComment {
  id: number;
  in_reply_to_id?: number;
  path: string;
  line?: number | null;
  original_line?: number | null;
  start_line?: number | null;
  side?: 'LEFT' | 'RIGHT';
  subject_type?: 'line' | 'file';
  diff_hunk?: string;
  body?: string;
  user?: { login?: string } | null;
  created_at: string;
  html_url: string;
}

interface GitLabNote {
  id: number;
  body?: string;
  author?: { username?: string };
  created_at: string;
  system?: boolean;
  resolvable?: boolean;
  resolved?: boolean;
  position?: {
    position_type?: string;
    new_path?: string | null;
    old_path?: string | null;
    new_line?: number | null;
    old_line?: number | null;
    head_sha?: string;
    line_range?: { start?: { new_line?: number | null; old_line?: number | null } } | null;
  };
}

interface GitLabDiscussion {
  id: string;
  notes: GitLabNote[];
}

/** The line a GitHub comment is on, from the end of its diff hunk (without the +, - or space in front). */
export function hunkAnchor(hunk: string | undefined): string | undefined {
  const last = hunk?.replace(/\r?\n$/, '').split('\n').pop();
  return last && /^[ +-]/.test(last) ? last.slice(1).replace(/\r$/, '') : undefined;
}

/**
 * The review comments of a pull request (GitHub) or merge request (GitLab),
 * as threads: a comment on a line and its replies. With a token, GitHub's also
 * say which are resolved.
 */
export async function fetchReviewThreads(repo: RemoteRepo, pr: PullRequestInfo, o: LookupOptions = {}): Promise<ReviewThread[]> {
  if (repo.provider === 'gitlab') {
    const url = `${repo.apiUrl}/projects/${encodeURIComponent(repo.path)}/merge_requests/${pr.number}/discussions`;
    const discussions = await getPages<GitLabDiscussion>(url, gitlabHeaders(o.token), o);
    return discussions.flatMap((d) => gitlabThread(d, pr) ?? []);
  }
  const url = `${repo.apiUrl}/repos/${repo.path}/pulls/${pr.number}/comments`;
  const comments = await getPages<GitHubReviewComment>(url, githubHeaders(o.token), o);
  const info = o.token ? await githubThreadInfo(repo, pr.number, o).catch(() => undefined) : undefined;
  const roots = comments.filter((c) => !c.in_reply_to_id);
  const replies = new Map<number, GitHubReviewComment[]>();
  for (const c of comments) if (c.in_reply_to_id) replies.set(c.in_reply_to_id, [...(replies.get(c.in_reply_to_id) ?? []), c]);
  const toComment = (c: GitHubReviewComment): ReviewComment => ({ author: c.user?.login ?? 'ghost', body: c.body ?? '', createdAt: c.created_at, url: c.html_url });
  return roots.map((c) => {
    const onFile = c.subject_type === 'file';
    const thread = [c, ...(replies.get(c.id) ?? [])].sort((a, b) => a.created_at.localeCompare(b.created_at));
    const t = info?.get(c.id);
    return {
      id: `github:${c.id}`,
      path: c.path,
      side: c.side === 'LEFT' ? 'old' : 'new',
      line: c.line ?? undefined,
      originalLine: c.original_line ?? undefined,
      startLine: c.start_line ?? undefined,
      anchor: onFile ? undefined : hunkAnchor(c.diff_hunk),
      onFile: onFile || undefined,
      outdated: !onFile && c.line == null ? true : undefined,
      resolved: t?.isResolved || undefined,
      canResolve: t ? true : undefined,
      nodeId: t?.id,
      url: c.html_url,
      comments: thread.map(toComment),
    };
  });
}

function gitlabThread(d: GitLabDiscussion, pr: PullRequestInfo): ReviewThread | undefined {
  const notes = d.notes.filter((n) => !n.system);
  const first = notes[0];
  const pos = first?.position;
  if (!first || !pos || (pos.position_type && pos.position_type !== 'text')) return undefined;
  const isNew = pos.new_line != null;
  const line = (isNew ? pos.new_line : pos.old_line) ?? undefined;
  const start = pos.line_range?.start;
  const startLine = (isNew ? start?.new_line : start?.old_line) ?? undefined;
  const resolvable = notes.filter((n) => n.resolvable);
  return {
    id: `gitlab:${d.id}`,
    path: (isNew ? pos.new_path : pos.old_path) ?? pos.new_path ?? pos.old_path ?? '',
    side: isNew ? 'new' : 'old',
    line,
    originalLine: line,
    startLine: startLine !== line ? startLine : undefined,
    outdated: pos.head_sha && pr.headSha && pos.head_sha !== pr.headSha ? true : undefined,
    resolved: resolvable.length && resolvable.every((n) => n.resolved) ? true : undefined,
    canResolve: resolvable.length ? true : undefined,
    url: `${pr.url}#note_${first.id}`,
    comments: notes.map((n) => ({ author: n.author?.username ?? 'ghost', body: n.body ?? '', createdAt: n.created_at, url: `${pr.url}#note_${n.id}` })),
  };
}

// ---- GitHub's GraphQL API: resolved threads and viewed files ----

function graphqlUrl(repo: RemoteRepo): string {
  return repo.apiUrl === 'https://api.github.com' ? 'https://api.github.com/graphql' : repo.apiUrl.replace(/\/v3$/, '/graphql');
}

export async function graphql<T>(repo: RemoteRepo, query: string, variables: Record<string, unknown>, o: LookupOptions): Promise<T> {
  if (!o.token) throw new RemoteApiError('GitHub needs a sign-in for this', 401);
  const res = (await getJson(graphqlUrl(repo), githubHeaders(o.token), o, { query, variables })) as { data?: T; errors?: { message?: string }[] };
  if (res.errors?.length || !res.data) throw new RemoteApiError(res.errors?.[0]?.message ?? 'GitHub sent no data', 200);
  return res.data;
}

interface Page<T> {
  nodes: T[];
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
}

/** Pages of a pull request's connection (files, reviewThreads), up to `maxPages` of 100. */
async function pullRequestPages<T, Extra = unknown>(
  repo: RemoteRepo,
  number: number,
  field: string,
  o: LookupOptions,
  maxPages = 30,
): Promise<{ nodes: T[]; extra?: Extra }> {
  const [owner, name] = repo.path.split('/');
  const query = `query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { id ${field.replace('$PAGE', 'first: 100, after: $cursor')} } }
}`;
  const key = field.slice(0, field.indexOf('('));
  const nodes: T[] = [];
  let cursor: string | null = null;
  let extra: Extra | undefined;
  for (let i = 0; i < maxPages; i++) {
    type Data = { repository: { pullRequest: ({ id: string } & Record<string, Page<T>>) | null } | null };
    const data: Data = await graphql<Data>(repo, query, { owner, name, number, cursor }, o);
    const pr = data.repository?.pullRequest;
    if (!pr) break;
    extra ??= { id: pr.id } as Extra;
    const page = pr[key];
    nodes.push(...page.nodes);
    if (!page.pageInfo.hasNextPage) break;
    cursor = page.pageInfo.endCursor;
  }
  return { nodes, extra };
}

/** A pull request's review threads by the id of their first comment: GraphQL id, and whether resolved. */
async function githubThreadInfo(repo: RemoteRepo, number: number, o: LookupOptions): Promise<Map<number, { id: string; isResolved: boolean }>> {
  type Thread = { id: string; isResolved: boolean; comments: { nodes: { databaseId: number | null }[] } };
  const { nodes } = await pullRequestPages<Thread>(repo, number, 'reviewThreads($PAGE) { nodes { id isResolved comments(first: 1) { nodes { databaseId } } } pageInfo { hasNextPage endCursor } }', o, 10);
  return new Map(nodes.map((t) => [t.comments.nodes[0]?.databaseId ?? -1, { id: t.id, isResolved: t.isResolved }]));
}

/** Which of a pull request's files the signed-in user has marked as viewed on GitHub, and the pull request's GraphQL id. */
export async function fetchViewedFiles(repo: RemoteRepo, number: number, o: LookupOptions): Promise<{ id: string; files: Record<string, RemoteViewed> }> {
  type File = { path: string; viewerViewedState: 'VIEWED' | 'UNVIEWED' | 'DISMISSED' };
  const { nodes, extra } = await pullRequestPages<File, { id: string }>(repo, number, 'files($PAGE) { nodes { path viewerViewedState } pageInfo { hasNextPage endCursor } }', o);
  if (!extra) throw new RemoteApiError(`Pull request #${number} wasn't found`, 404);
  const files: Record<string, RemoteViewed> = {};
  for (const f of nodes) files[f.path] = f.viewerViewedState === 'VIEWED' ? 'viewed' : f.viewerViewedState === 'DISMISSED' ? 'dismissed' : 'unviewed';
  return { id: extra.id, files };
}

/** Marks a pull request's file as viewed on GitHub, or not. */
export async function setFileViewed(repo: RemoteRepo, pullRequestId: string, file: string, viewed: boolean, o: LookupOptions): Promise<void> {
  const name = viewed ? 'markFileAsViewed' : 'unmarkFileAsViewed';
  await graphql(repo, `mutation($id: ID!, $path: String!) { ${name}(input: { pullRequestId: $id, path: $path }) { clientMutationId } }`, { id: pullRequestId, path: file }, o);
}
