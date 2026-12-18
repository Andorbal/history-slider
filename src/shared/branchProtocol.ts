/**
 * Messages and types for the branch view, shared by the extension host and the webview.
 * Keep this file free of runtime imports other than types.
 */
import type { ContentResult, DiffOptions, LineRange, Stop, TextEdit } from './protocol';

/** A branch the branch view can show. */
export interface BranchInfo {
  /** Full ref: refs/heads/x, refs/remotes/origin/x, or HEAD when detached. */
  ref: string;
  /** Display name: x, origin/x, or "HEAD". */
  name: string;
  sha: string;
  remote: boolean;
  /** Checked out in this worktree, so it has a working copy. */
  head: boolean;
}

/**
 * One step up the tree: the commit where the line being shown meets another
 * branch. The first level is where the branch was branched; the next is where
 * that branch was branched, and so on.
 */
export interface BaseLevel {
  sha: string;
  shortSha: string;
  /** Branches that contain this commit, best guess at "the parent" first. */
  branches: string[];
  /** First-parent commits between this level and the branch tip. */
  distance: number;
}

/**
 * How a file changed between the two handles. Every file gets exactly one
 * kind, so each can be filtered on its own.
 */
export type ChangeKind =
  | 'added'
  | 'modified'
  | 'deleted'
  | 'renamed'
  | 'renamedModified'
  | 'copied'
  | 'whitespace'
  | 'mode';

export const CHANGE_KINDS: readonly ChangeKind[] = [
  'added',
  'modified',
  'deleted',
  'renamed',
  'renamedModified',
  'copied',
  'whitespace',
  'mode',
];

export interface FileChange {
  /** Repo-relative path on the new side (the old path for deletions). */
  path: string;
  /** Path on the old side when it differs (renames and copies). */
  oldPath?: string;
  /** git's status letter: A, M, D, R, C, T, U. */
  status: string;
  /** Similarity percentage for renames and copies. */
  score?: number;
  kind: ChangeKind;
  added?: number;
  deleted?: number;
  binary?: boolean;
  /** File mode on each side, e.g. 100644; differs for chmod changes. */
  oldMode?: string;
  newMode?: string;
  /** Not tracked by git yet (working copy only). */
  untracked?: boolean;
  /** A submodule (gitlink) rather than a file. */
  submodule?: boolean;
  /**
   * The blob on the new side, which identifies the version of the file a
   * reviewer saw. For the working copy it is what `git add` would store.
   */
  newOid?: string;
}

/** Files marked as viewed, by path: what was viewed (see `viewedFingerprint`). */
export type ViewedFiles = Record<string, string>;

export interface RepoDiff {
  requestId: number;
  oldId: string;
  newId: string;
  files: FileChange[];
  error?: string;
}

/** Where a selected file was at each commit that changed it, for tracking it through renames. */
export interface FileTouch {
  /** Commit id (a stop id). */
  id: string;
  status: string;
  /** Path after the commit. */
  path: string;
  /** Path before the commit, when it was renamed or copied. */
  oldPath?: string;
}

export interface BranchInitPayload {
  /** The repository root's file URI, stored in webview state so the panel can be restored. */
  resource: string;
  repoName: string;
  branch: BranchInfo;
  /** Every level found, nearest first. Empty when the branch has no base (a default branch, or no other branches). */
  levels: BaseLevel[];
  /** Index into `levels` of the base on the left end, or -1 for plain history without a base. */
  level: number;
  /** The base commit on the left end of the timeline (missing without a base). */
  base?: Stop;
  /** Commits after the base, oldest first. */
  commits: Stop[];
  /** More commits between the base and the oldest loaded commit (or older history without a base). */
  hasMore: boolean;
  /** Staged and working copy stops, when the branch is checked out and they differ. */
  specials: Stop[];
  options: DiffOptions;
  filters: FilterState;
  build?: string;
  /**
   * Stop ids the two handles start on. Without it the panel keeps its handles
   * where they are, if those stops still exist.
   */
  selection?: [string, string];
  /** Forget the current handles and file: a different branch is showing. */
  reset?: boolean;
  /** File to show in the side pane after loading (restoring a panel). */
  selectedPath?: string;
  /** Files marked as viewed on this branch. */
  viewed?: ViewedFiles;
  /** Where the branch's pull request or merge request lives, when its remote is on GitHub or GitLab. */
  remote?: RemoteInfo;
  /** The branch is checked out, so its working copy can be edited in the diff (see InitPayload.editable). */
  editable?: boolean;
  /** The branch is checked out, so changes can be staged and unstaged from the diff. */
  canStage?: boolean;
  /** Show the pull request's review comments in the diff. */
  showComments?: boolean;
  error?: string;
}

/** The hosting service of the branch's remote, for links to files and commits. */
export interface RemoteInfo {
  provider: 'github' | 'gitlab';
  /** e.g. GitHub or GitLab, for menu titles and tooltips. */
  label: string;
  /** The repository's web page, e.g. https://github.com/owner/repo. */
  webUrl: string;
}

/** The pull request (GitHub) or merge request (GitLab) for the branch. */
export interface PullRequestInfo {
  provider: 'github' | 'gitlab';
  number: number;
  title: string;
  url: string;
  state: 'open' | 'draft' | 'merged' | 'closed';
  author?: string;
  /** The branch it merges into, e.g. main. */
  baseBranch: string;
  /** The commit it was last pushed with. */
  headSha?: string;
  /** GitHub's GraphQL id, for marking files as viewed. */
  nodeId?: string;
}

/** How GitHub shows a file of a pull request to the signed-in user: viewed, not, or viewed before it changed again. */
export type RemoteViewed = 'viewed' | 'unviewed' | 'dismissed';

/** The pull request's files marked as viewed on GitHub, for syncing with the ones marked here. */
export interface RemoteViewedState {
  files: Record<string, RemoteViewed>;
  /**
   * Each file's blob at the pull request's head commit ('deleted' when it is
   * gone there): GitHub's viewed means viewed at that version. Empty when
   * that commit hasn't been fetched.
   */
  headBlobs: Record<string, string>;
  /** Whether each file was viewed on GitHub at the last sync, to tell which side changed since. */
  synced: Record<string, boolean>;
}

export interface ReviewComment {
  author: string;
  body: string;
  /** ISO date. */
  createdAt: string;
  url?: string;
}

/** A review comment and its replies on a pull request or merge request, as they are on GitHub or GitLab. */
export interface ReviewThread {
  id: string;
  /** The file's path on the side the comment is on. */
  path: string;
  /** The pull request's new side (its head) or old side (its base). */
  side: 'new' | 'old';
  /** 1-based line on that side at the pull request's head; missing when the comment is outdated or on the whole file. */
  line?: number;
  /** The line it was written on, in the version it was written on. */
  originalLine?: number;
  /** The first line of a comment on several lines. */
  startLine?: number;
  /** The text of the line commented on (GitHub only), to find it in other versions of the file. */
  anchor?: string;
  /** On the whole file rather than a line. */
  onFile?: boolean;
  /** The lines it was written on have changed since. */
  outdated?: boolean;
  resolved?: boolean;
  /** It can be resolved (or unresolved) from here: GitHub's needs a sign-in, GitLab's must be resolvable. */
  canResolve?: boolean;
  /** GitHub's GraphQL id of the thread, for resolving it. */
  nodeId?: string;
  /** A comment of the review being written here, not sent yet (see DraftComment). */
  pending?: boolean;
  url: string;
  comments: ReviewComment[];
}

/** Where a new review comment goes: a line (or lines) of one side of the pull request's diff. */
export interface CommentTarget {
  /** The file's path on the new side, and on the old side when it was renamed. */
  path: string;
  oldPath?: string;
  /** The pull request's head (new) or base (old) version of the file. */
  side: 'new' | 'old';
  /** 1-based line on that side; the last one for a comment on several lines. */
  line: number;
  /** The first line, for a comment on several lines. */
  startLine?: number;
  /** The text of the line, to find it again after the file changes. */
  anchor?: string;
  /** The commit it was written on: the pull request's head at the time. */
  commitId: string;
}

/** A comment of the review being written here, kept until the review is submitted (or discarded). */
export interface DraftComment extends CommentTarget {
  id: string;
  body: string;
  /** ISO date. */
  createdAt: string;
}

/** How someone has reviewed the pull request: their latest verdict, or that they were asked to. */
export interface ReviewerState {
  author: string;
  state: 'approved' | 'changesRequested' | 'commented' | 'dismissed' | 'requested';
  url?: string;
}

export interface CheckRun {
  name: string;
  state: 'success' | 'failure' | 'pending' | 'skipped';
  url?: string;
}

/** The CI checks of the pull request's head commit. */
export interface ChecksSummary {
  state: 'success' | 'failure' | 'pending';
  runs: CheckRun[];
  /** The page that lists them. */
  url?: string;
}

/** What the review panel shows and offers, beyond the pull request itself. */
export interface ReviewStatus {
  /** The signed-in user, when known. */
  viewer?: string;
  /** The signed-in user opened the pull request, so can't approve it or request changes on GitHub. */
  isAuthor?: boolean;
  reviewers: ReviewerState[];
  checks?: ChecksSummary;
  /** The pull request's description (Markdown). */
  description?: string;
  /** GitLab: how many approvals it needs, and how many are still missing. */
  approvalsRequired?: number;
  approvalsLeft?: number;
  /** GitLab: the signed-in user has approved it, so can revoke that. */
  approvedByViewer?: boolean;
  /** Whether Request changes is offered (GitHub) and Revoke approval (GitLab). */
  canRequestChanges: boolean;
  canUnapprove: boolean;
}

export type ReviewEvent = 'comment' | 'approve' | 'requestChanges';

export type ListMode = 'tree' | 'list';
export type SortMode = 'path' | 'size' | 'kind';

/** The file list's filters. Kinds, mode and sort are remembered across panels. */
export interface FilterState {
  hiddenKinds: ChangeKind[];
  query: string;
  matchCase: boolean;
  regex: boolean;
  mode: ListMode;
  sort: SortMode;
  /** Leave files marked as viewed out of the list. */
  hideViewed: boolean;
}

export const DEFAULT_FILTERS: FilterState = {
  hiddenKinds: [],
  query: '',
  matchCase: false,
  regex: false,
  mode: 'tree',
  sort: 'path',
  hideViewed: false,
};

/**
 * What the file list's context menu (contributed to `webview/context` in
 * package.json) asks the panel to do with a file or folder.
 */
export type MenuAction =
  | 'openDiff'
  | 'openHistory'
  | 'openFile'
  | 'markViewed'
  | 'markNotViewed'
  | 'markAllNotViewed'
  | 'openInPullRequest'
  | 'openOnRemote'
  | 'copyPermalink';

/**
 * Set on each row as `data-vscode-context`. VS Code passes it to the menu's
 * commands, and makes each key a context key for the menu's `when` clauses.
 */
export interface RowContext {
  webviewSection: 'file' | 'folder';
  /** The repository root's URI, to find the panel. */
  repo: string;
  /** Repo-relative path: the file's path on the new side, or the folder. */
  path: string;
  oldPath?: string;
  /** The file is gone on the new side. */
  hsDeleted?: boolean;
  hsRenamed?: boolean;
  /** File: marked as viewed. Folder: every file in it is. */
  hsViewed?: boolean;
  /** Folder: some file in it is marked as viewed. */
  hsSomeViewed?: boolean;
  /** github or gitlab, when the branch's remote is on one of them. */
  hsRemote?: string;
  /** The branch has a pull request (or merge request). */
  hsPr?: boolean;
  preventDefaultContextMenuItems: true;
}

export type BranchHostMessage =
  | { type: 'init'; payload: BranchInitPayload }
  | { type: 'more'; commits: Stop[]; hasMore: boolean }
  | { type: 'moreFailed'; error: string }
  | { type: 'diff'; result: RepoDiff }
  | { type: 'content'; result: ContentResult & { path: string } }
  | { type: 'track'; path: string; touches: FileTouch[] }
  | { type: 'options'; options: DiffOptions }
  /** The index or working tree changed: anything cached for the staged and working stops is stale. */
  | { type: 'workingChanged' }
  | { type: 'loading'; message: string }
  | { type: 'pullRequest'; pr?: PullRequestInfo }
  /** A context menu command, chosen on a row with this path. */
  | { type: 'menu'; action: MenuAction; path: string; section: 'file' | 'folder' }
  /** A file's document changed in VS Code (typed in, or saved): its working copy may be different. */
  | { type: 'documentChanged'; path: string }
  /** The pull request's review comments. */
  | { type: 'reviewThreads'; threads: ReviewThread[] }
  /** The pull request's files marked as viewed on GitHub; missing when they aren't synced. */
  | { type: 'remoteViewed'; state?: RemoteViewedState }
  /** The comments of the review being written here. */
  | { type: 'drafts'; drafts: DraftComment[] }
  /** Reviewers, checks and description of the pull request; missing while unknown. */
  | { type: 'reviewStatus'; status?: ReviewStatus }
  /** A review action (see ReviewAction) finished, or failed with `error`. */
  | { type: 'reviewDone'; requestId: number; error?: string };

/** What the panel can ask the host to do with the pull request's review. Each is answered with reviewDone. */
export type ReviewAction =
  /** A new comment: posted now, or added to the pending review. */
  | { action: 'addComment'; target: CommentTarget; body: string; now: boolean }
  | { action: 'editDraft'; id: string; body: string }
  | { action: 'deleteDraft'; id: string }
  | { action: 'discardDrafts' }
  | { action: 'reply'; threadId: string; body: string }
  | { action: 'resolve'; threadId: string; resolved: boolean }
  /** Submits the review, with the pending comments. */
  | { action: 'submitReview'; event: ReviewEvent; body: string }
  /** GitLab: take back an approval. */
  | { action: 'unapprove' };

export type BranchWebviewMessage =
  | { type: 'ready' }
  | { type: 'refresh' }
  | { type: 'loadMore' }
  | { type: 'setLevel'; level: number; selection?: [string, string] }
  | { type: 'pickBranch' }
  | { type: 'getDiff'; requestId: number; oldId: string; newId: string }
  | { type: 'getContent'; requestId: number; stopId: string; path: string }
  | { type: 'track'; path: string }
  | { type: 'openDiff'; oldId: string; newId: string; oldPath?: string; newPath?: string }
  | { type: 'openFile'; stopId: string; path: string }
  | { type: 'openFileHistory'; oldId: string; newId: string; oldPath?: string; newPath?: string }
  | { type: 'copy'; text: string; label?: string }
  | { type: 'setOption'; key: keyof DiffOptions; value: boolean }
  | { type: 'saveFilters'; filters: FilterState }
  | { type: 'saveViewed'; branch: string; viewed: ViewedFiles }
  /** Open a link: a pull request, or a file or commit on the remote. */
  | { type: 'openUrl'; url: string }
  /** Open the file (at `stopId`, or the newest commit before it) on GitHub or GitLab, or copy that link. */
  | { type: 'remoteLink'; stopId: string; path: string; copy: boolean }
  /** Edits to a file's working copy in the diff (see the file view's editWorking). */
  | { type: 'editWorking'; path: string; seq: number; edits: TextEdit[] }
  | { type: 'saveWorking'; path: string }
  /** Stage or unstage a file's changes: those on `ranges` of the new side, or all of them. */
  | { type: 'stage'; path: string; unstage?: boolean; ranges?: LineRange[] }
  /**
   * Mark files as viewed (or not) on GitHub. `seen` is what GitHub said for
   * the files this panel took its state from, to remember as synced.
   */
  | { type: 'syncViewed'; mark: string[]; unmark: string[]; seen: Record<string, boolean> }
  /** Write to the pull request's review (see ReviewAction). */
  | ({ type: 'review'; requestId: number } & ReviewAction)
  | { type: 'reloadWindow' };

/** What the branch webview persists, used to restore the panel after a reload. */
export interface BranchPanelState {
  view: 'branch';
  resource: string;
  branch?: string;
  /** Sha of the base level in use, so the same level comes back. */
  baseSha?: string;
  selection?: [string, string];
  selectedPath?: string;
  filters?: FilterState;
}
