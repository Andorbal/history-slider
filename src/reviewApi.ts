/**
 * Writing to a pull request's (GitHub) or merge request's (GitLab) review:
 * comments on lines, replies, resolving threads, submitting a review with a
 * verdict, and reading what the review panel shows about it (reviewers,
 * checks, description). Free of `vscode` imports so it can be tested on its own.
 */
import { getPages, githubHeaders, gitlabHeaders, graphql, request, RemoteApiError, type LookupOptions, type RemoteRepo } from './remote';
import type { Hunk } from './staging';
import type {
  ChecksSummary,
  CheckRun,
  CommentTarget,
  DraftComment,
  PullRequestInfo,
  ReviewerState,
  ReviewEvent,
  ReviewStatus,
} from './shared/branchProtocol';

/** GitLab's three commits that place a comment in a merge request's diff. */
export interface DiffRefs {
  baseSha: string;
  startSha: string;
  headSha: string;
}

/** A line on each side of a diff: a changed line has just its own side, an unchanged one both. */
export interface LinePair {
  oldLine?: number;
  newLine?: number;
}

/**
 * Where a line of one side of a diff is on the other, from the diff's hunks
 * (`git diff -U0`): nowhere when the line was added (or removed), otherwise
 * shifted by the lines added and removed above it.
 */
export function linePair(hunks: readonly Hunk[], side: 'old' | 'new', line: number): LinePair {
  let shift = 0;
  for (const h of hunks) {
    const [start, count, otherStart, otherCount] = side === 'new' ? [h.newStart, h.newCount, h.oldStart, h.oldCount] : [h.oldStart, h.oldCount, h.newStart, h.newCount];
    if (count > 0 && line >= start && line < start + count) return side === 'new' ? { newLine: line } : { oldLine: line };
    // A hunk with nothing on this side sits after `start`.
    const end = count > 0 ? start + count - 1 : start;
    if (end < line) shift = otherStart + (otherCount > 0 ? otherCount - 1 : 0) - end;
  }
  const other = line + shift;
  return side === 'new' ? { oldLine: other, newLine: line } : { oldLine: line, newLine: other };
}

function gitlabProject(repo: RemoteRepo): string {
  return `${repo.apiUrl}/projects/${encodeURIComponent(repo.path)}`;
}

function githubRepo(repo: RemoteRepo): string {
  return `${repo.apiUrl}/repos/${repo.path}`;
}

/** Where GitLab puts a comment: the merge request's diff refs and the line on each side. */
export function gitlabPosition(t: CommentTarget, refs: DiffRefs, lines: LinePair): Record<string, unknown> {
  return {
    position_type: 'text',
    base_sha: refs.baseSha,
    start_sha: refs.startSha,
    head_sha: refs.headSha,
    old_path: t.oldPath ?? t.path,
    new_path: t.path,
    ...(lines.oldLine !== undefined ? { old_line: lines.oldLine } : {}),
    ...(lines.newLine !== undefined ? { new_line: lines.newLine } : {}),
  };
}

/** A GitHub review comment's place: its line (and first line) on the head (RIGHT) or base (LEFT) side. */
function githubPlace(t: CommentTarget): Record<string, unknown> {
  const side = t.side === 'old' ? 'LEFT' : 'RIGHT';
  const multi = t.startLine !== undefined && t.startLine < t.line;
  return { path: t.path, line: t.line, side, ...(multi ? { start_line: t.startLine, start_side: side } : {}) };
}

/** Works out a GitLab comment's lines on both sides of the merge request's diff. */
export type PositionLookup = (t: CommentTarget) => Promise<{ refs: DiffRefs; lines: LinePair }>;

/** Posts a comment on a line of the pull request right away, outside a review. */
export async function postComment(repo: RemoteRepo, pr: PullRequestInfo, t: CommentTarget, body: string, o: LookupOptions, position?: PositionLookup): Promise<void> {
  if (repo.provider === 'github') {
    await request(`${githubRepo(repo)}/pulls/${pr.number}/comments`, githubHeaders(o.token), o, { body: { body, commit_id: t.commitId, ...githubPlace(t) } });
    return;
  }
  if (!position) throw new Error('GitLab needs the merge request’s diff to place a comment');
  const { refs, lines } = await position(t);
  await request(`${gitlabProject(repo)}/merge_requests/${pr.number}/discussions`, gitlabHeaders(o.token), o, { body: { body, position: gitlabPosition(t, refs, lines) } });
}

/** The provider's own id in a thread id (github:123, gitlab:abc). */
function threadKey(threadId: string, provider: 'github' | 'gitlab'): string {
  const [p, key] = threadId.split(':', 2);
  if (p !== provider || !key) throw new Error('That conversation is not on this pull request');
  return key;
}

/** Answers a review thread. */
export async function postReply(repo: RemoteRepo, pr: PullRequestInfo, threadId: string, body: string, o: LookupOptions): Promise<void> {
  const key = threadKey(threadId, repo.provider);
  if (repo.provider === 'github') {
    await request(`${githubRepo(repo)}/pulls/${pr.number}/comments/${key}/replies`, githubHeaders(o.token), o, { body: { body } });
  } else {
    await request(`${gitlabProject(repo)}/merge_requests/${pr.number}/discussions/${encodeURIComponent(key)}/notes`, gitlabHeaders(o.token), o, { body: { body } });
  }
}

/** Resolves a review thread, or opens it again. GitHub's need their GraphQL id (`nodeId`). */
export async function setThreadResolved(
  repo: RemoteRepo,
  pr: PullRequestInfo,
  thread: { id: string; nodeId?: string },
  resolved: boolean,
  o: LookupOptions,
): Promise<void> {
  if (repo.provider === 'github') {
    if (!thread.nodeId) throw new RemoteApiError('GitHub needs a sign-in to resolve conversations', 401);
    const name = resolved ? 'resolveReviewThread' : 'unresolveReviewThread';
    await graphql(repo, `mutation($id: ID!) { ${name}(input: { threadId: $id }) { thread { isResolved } } }`, { id: thread.nodeId }, o);
    return;
  }
  const key = threadKey(thread.id, 'gitlab');
  await request(`${gitlabProject(repo)}/merge_requests/${pr.number}/discussions/${encodeURIComponent(key)}?resolved=${resolved}`, gitlabHeaders(o.token), o, { method: 'PUT' });
}

export interface SubmitOptions {
  event: ReviewEvent;
  body: string;
  drafts: readonly DraftComment[];
  /** GitLab: where each comment goes. */
  position?: PositionLookup;
  /** GitLab posts the comments one at a time: called for each one sent, so a failure part way loses none. */
  onPosted?(id: string): void;
}

/**
 * Submits a review: the pending comments, a summary and a verdict. GitHub
 * takes it in one request. GitLab has no reviews with verdicts: the comments
 * become discussions, the summary a comment, and Approve approves.
 */
export async function submitReview(repo: RemoteRepo, pr: PullRequestInfo, s: SubmitOptions, o: LookupOptions): Promise<void> {
  const body = s.body.trim();
  if (repo.provider === 'github') {
    if (s.event === 'requestChanges' && !body) throw new Error('Say what should change: requesting changes needs a comment');
    if (s.event === 'comment' && !body && !s.drafts.length) throw new Error('Write a comment, or add comments to lines, before submitting');
    // The comments' lines are those of the commit they were written on.
    const commits = [...new Set(s.drafts.map((d) => d.commitId))];
    const commitId = commits.length === 1 ? commits[0] : pr.headSha;
    await request(`${githubRepo(repo)}/pulls/${pr.number}/reviews`, githubHeaders(o.token), o, {
      body: {
        ...(commitId ? { commit_id: commitId } : {}),
        ...(body ? { body } : {}),
        event: s.event === 'approve' ? 'APPROVE' : s.event === 'requestChanges' ? 'REQUEST_CHANGES' : 'COMMENT',
        comments: s.drafts.map((d) => ({ ...githubPlace(d), body: d.body })),
      },
    });
    for (const d of s.drafts) s.onPosted?.(d.id);
    return;
  }
  if (s.event === 'requestChanges') throw new Error('GitLab merge requests can’t request changes from here: comment instead, or revoke your approval');
  if (s.event === 'comment' && !body && !s.drafts.length) throw new Error('Write a comment, or add comments to lines, before submitting');
  const mr = `${gitlabProject(repo)}/merge_requests/${pr.number}`;
  const headers = gitlabHeaders(o.token);
  for (const d of s.drafts) {
    if (!s.position) throw new Error('GitLab needs the merge request’s diff to place a comment');
    const { refs, lines } = await s.position(d);
    await request(`${mr}/discussions`, headers, o, { body: { body: d.body, position: gitlabPosition(d, refs, lines) } });
    s.onPosted?.(d.id);
  }
  if (body) await request(`${mr}/notes`, headers, o, { body: { body } });
  if (s.event === 'approve') await request(`${mr}/approve`, headers, o, { body: pr.headSha ? { sha: pr.headSha } : {} });
}

/** GitLab: takes back the signed-in user's approval. */
export async function unapprove(repo: RemoteRepo, pr: PullRequestInfo, o: LookupOptions): Promise<void> {
  if (repo.provider !== 'gitlab') throw new Error('Only GitLab approvals can be revoked from here');
  await request(`${gitlabProject(repo)}/merge_requests/${pr.number}/unapprove`, gitlabHeaders(o.token), o, { body: {} });
}

// ---- what the review panel shows ----

interface GitHubReview {
  user?: { login?: string } | null;
  state: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED' | 'PENDING';
  html_url?: string;
}

interface GitHubPullDetail {
  body?: string | null;
  user?: { login?: string } | null;
  requested_reviewers?: { login?: string }[];
  requested_teams?: { name?: string; slug?: string }[];
}

interface GitHubCheckRun {
  name: string;
  status: 'queued' | 'in_progress' | 'completed' | string;
  conclusion?: string | null;
  html_url?: string | null;
  details_url?: string | null;
}

interface GitHubStatus {
  context: string;
  state: 'success' | 'pending' | 'failure' | 'error';
  target_url?: string | null;
}

/**
 * Each reviewer's verdict, the way GitHub shows it: the latest approval or
 * request for changes stands until dismissed, and a later comment doesn't
 * replace it. Reviewers asked for a review show as requested.
 */
export function reviewerStates(reviews: readonly GitHubReview[], requested: readonly string[], author?: string): ReviewerState[] {
  const latest = new Map<string, ReviewerState>();
  const map = { APPROVED: 'approved', CHANGES_REQUESTED: 'changesRequested', COMMENTED: 'commented', DISMISSED: 'dismissed' } as const;
  for (const r of reviews) {
    const who = r.user?.login;
    if (!who || who === author || r.state === 'PENDING') continue;
    const state = map[r.state];
    if (!state) continue;
    const prev = latest.get(who)?.state;
    if (state === 'commented' && (prev === 'approved' || prev === 'changesRequested')) continue;
    latest.set(who, { author: who, state, url: r.html_url });
  }
  for (const who of requested) latest.set(who, { author: who, state: 'requested', url: latest.get(who)?.url });
  return [...latest.values()];
}

/** The overall state of some checks: failing if any fails, pending if any is still running. */
export function summarizeChecks(runs: CheckRun[], url?: string): ChecksSummary | undefined {
  if (!runs.length) return undefined;
  const state = runs.some((r) => r.state === 'failure') ? 'failure' : runs.some((r) => r.state === 'pending') ? 'pending' : 'success';
  return { state, runs, url };
}

function checkRunState(r: GitHubCheckRun): CheckRun['state'] {
  if (r.status !== 'completed') return 'pending';
  if (r.conclusion === 'success' || r.conclusion === 'neutral') return 'success';
  if (r.conclusion === 'skipped') return 'skipped';
  return 'failure';
}

function pipelineState(status: string): CheckRun['state'] {
  if (status === 'success') return 'success';
  if (status === 'skipped') return 'skipped';
  if (status === 'failed' || status === 'canceled' || status === 'canceling') return 'failure';
  return 'pending';
}

async function viewerLogin(url: string, headers: Record<string, string>, o: LookupOptions): Promise<string | undefined> {
  if (!o.token) return undefined;
  const user = (await request(url, headers, o).catch(() => undefined)) as { login?: string; username?: string } | undefined;
  return user?.login ?? user?.username;
}

/**
 * The pull request's reviewers, checks and description, for the review
 * panel, and for GitLab the diff refs comments are placed with. Anything
 * that can't be read is left out.
 */
export async function fetchReviewStatus(repo: RemoteRepo, pr: PullRequestInfo, o: LookupOptions): Promise<{ status: ReviewStatus; refs?: DiffRefs }> {
  if (repo.provider === 'github') {
    const base = githubRepo(repo);
    const headers = githubHeaders(o.token);
    const head = pr.headSha;
    const [detail, reviews, viewer, runs, statuses] = await Promise.all([
      request(`${base}/pulls/${pr.number}`, headers, o).catch(() => undefined) as Promise<GitHubPullDetail | undefined>,
      getPages<GitHubReview>(`${base}/pulls/${pr.number}/reviews`, headers, o, 3).catch(() => [] as GitHubReview[]),
      viewerLogin(`${repo.apiUrl}/user`, headers, o),
      head
        ? (request(`${base}/commits/${head}/check-runs?per_page=100`, headers, o).then((r) => (r as { check_runs?: GitHubCheckRun[] })?.check_runs ?? []).catch(() => []) as Promise<GitHubCheckRun[]>)
        : Promise.resolve([] as GitHubCheckRun[]),
      head
        ? (request(`${base}/commits/${head}/status`, headers, o).then((r) => (r as { statuses?: GitHubStatus[] })?.statuses ?? []).catch(() => []) as Promise<GitHubStatus[]>)
        : Promise.resolve([] as GitHubStatus[]),
    ]);
    const author = detail?.user?.login ?? pr.author;
    const requested = [
      ...(detail?.requested_reviewers ?? []).map((u) => u.login).filter((x): x is string => !!x),
      ...(detail?.requested_teams ?? []).map((t) => t.slug ?? t.name).filter((x): x is string => !!x),
    ];
    const checks: CheckRun[] = [
      ...runs.map((r) => ({ name: r.name, state: checkRunState(r), url: r.html_url ?? r.details_url ?? undefined })),
      ...statuses.map((s) => ({ name: s.context, state: (s.state === 'error' ? 'failure' : s.state) as CheckRun['state'], url: s.target_url ?? undefined })),
    ];
    const isAuthor = !!viewer && viewer === author;
    return {
      status: {
        viewer,
        isAuthor: isAuthor || undefined,
        reviewers: reviewerStates(reviews, requested, author),
        checks: summarizeChecks(checks, `${pr.url}/checks`),
        description: detail?.body ?? undefined,
        canRequestChanges: true,
        canUnapprove: false,
      },
    };
  }
  const mrUrl = `${gitlabProject(repo)}/merge_requests/${pr.number}`;
  const headers = gitlabHeaders(o.token);
  type MergeRequest = {
    description?: string | null;
    author?: { username?: string };
    reviewers?: { username?: string }[];
    head_pipeline?: { status?: string; web_url?: string } | null;
    diff_refs?: { base_sha?: string; start_sha?: string; head_sha?: string } | null;
  };
  type Approvals = { approvals_required?: number; approvals_left?: number; approved_by?: { user?: { username?: string } }[]; user_has_approved?: boolean };
  const [mr, approvals, viewer] = await Promise.all([
    request(mrUrl, headers, o).catch(() => undefined) as Promise<MergeRequest | undefined>,
    request(`${mrUrl}/approvals`, headers, o).catch(() => undefined) as Promise<Approvals | undefined>,
    viewerLogin(`${repo.apiUrl}/user`, headers, o),
  ]);
  const approvedBy = (approvals?.approved_by ?? []).map((a) => a.user?.username).filter((x): x is string => !!x);
  const reviewers: ReviewerState[] = approvedBy.map((author) => ({ author, state: 'approved' }));
  for (const r of mr?.reviewers ?? []) if (r.username && !approvedBy.includes(r.username)) reviewers.push({ author: r.username, state: 'requested' });
  const approvedByViewer = approvals?.user_has_approved ?? (!!viewer && approvedBy.includes(viewer));
  const pipeline = mr?.head_pipeline;
  const refs = mr?.diff_refs;
  return {
    status: {
      viewer,
      isAuthor: (!!viewer && viewer === (mr?.author?.username ?? pr.author)) || undefined,
      reviewers,
      checks: pipeline?.status ? summarizeChecks([{ name: 'Pipeline', state: pipelineState(pipeline.status), url: pipeline.web_url }], pipeline.web_url) : undefined,
      description: mr?.description ?? undefined,
      approvalsRequired: approvals?.approvals_required,
      approvalsLeft: approvals?.approvals_left,
      approvedByViewer: approvedByViewer || undefined,
      canRequestChanges: false,
      canUnapprove: approvedByViewer,
    },
    refs: refs?.base_sha && refs.head_sha ? { baseSha: refs.base_sha, startSha: refs.start_sha ?? refs.base_sha, headSha: refs.head_sha } : undefined,
  };
}
