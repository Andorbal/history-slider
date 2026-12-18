import * as path from 'path';
import * as vscode from 'vscode';
import { blobsAt, listRefs } from './branchGit';
import { BranchHistory } from './branchHistory';
import { gitPath, onRepositoryChange } from './gitExtension';
import { HistoryPanel, readDiffOptions } from './historyPanel';
import {
  PROVIDER_LABEL,
  branchRemote,
  fetchReviewThreads,
  fetchViewedFiles,
  fileUrl,
  findPullRequest,
  parseRemoteUrl,
  pullRequestFileUrl,
  remoteUrl,
  setFileViewed,
  type HostOptions,
  type RemoteRepo,
} from './remote';
import { fetchReviewStatus, linePair, postComment, postReply, setThreadResolved, submitReview, unapprove, type DiffRefs, type LinePair, type PositionLookup } from './reviewApi';
import { revisionUri } from './revisionProvider';
import {
  DEFAULT_FILTERS,
  type BranchHostMessage,
  type BranchInitPayload,
  type BranchPanelState,
  type BranchWebviewMessage,
  type DraftComment,
  type FilterState,
  type MenuAction,
  type PullRequestInfo,
  type RemoteInfo,
  type RemoteViewed,
  type RemoteViewedState,
  type ReviewAction,
  type ReviewStatus,
  type ReviewThread,
  type RowContext,
  type ViewedFiles,
} from './shared/branchProtocol';
import { BUILD_ID } from './shared/build';
import { runGitText } from './git';
import { parseHunks } from './staging';
import { STAGED_ID, WORKING_ID, type ContentResult } from './shared/protocol';
import { makeNonce, webviewHtml } from './webviewHtml';
import { EditQueue, openDocument, stageWorkingCopy } from './workingCopy';

export const BRANCH_VIEW_TYPE = 'historySlider.branch';
const FILTERS_KEY = 'historySlider.branchFilters';
const VIEWED_KEY = 'historySlider.viewed';
const DRAFTS_KEY = 'historySlider.reviewDrafts';
export const GITLAB_TOKEN_KEY = 'historySlider.gitlabToken';

/** What the file list's context menu can do: the webview's actions, and those the extension does itself. */
export type FileMenuAction =
  | MenuAction
  | 'copyPath'
  | 'copyRelativePath'
  | 'copyOldRelativePath'
  | 'revealInExplorer'
  | 'revealInOS';

/** The context menu's commands (contributed to webview/context in package.json). */
export const FILE_MENU_COMMANDS: [string, FileMenuAction][] = [
  ['historySlider.fileList.openDiff', 'openDiff'],
  ['historySlider.fileList.openHistory', 'openHistory'],
  ['historySlider.fileList.openFile', 'openFile'],
  ['historySlider.fileList.markViewed', 'markViewed'],
  ['historySlider.fileList.markNotViewed', 'markNotViewed'],
  ['historySlider.fileList.markAllNotViewed', 'markAllNotViewed'],
  ['historySlider.fileList.openInPullRequest', 'openInPullRequest'],
  ['historySlider.fileList.openInMergeRequest', 'openInPullRequest'],
  ['historySlider.fileList.openOnGitHub', 'openOnRemote'],
  ['historySlider.fileList.openOnGitLab', 'openOnRemote'],
  ['historySlider.fileList.copyPermalink', 'copyPermalink'],
  ['historySlider.fileList.copyPath', 'copyPath'],
  ['historySlider.fileList.copyRelativePath', 'copyRelativePath'],
  ['historySlider.fileList.copyOldRelativePath', 'copyOldRelativePath'],
  ['historySlider.fileList.revealInExplorer', 'revealInExplorer'],
  ['historySlider.fileList.revealInFinder', 'revealInOS'],
  ['historySlider.fileList.revealInFileExplorer', 'revealInOS'],
  ['historySlider.fileList.openContainingFolder', 'revealInOS'],
];

function hostOptions(): HostOptions {
  return {
    githubHosts: config().get<string[]>('githubEnterpriseHosts', []),
    gitlabHosts: config().get<string[]>('gitlabHosts', []),
  };
}

function config() {
  return vscode.workspace.getConfiguration('historySlider');
}

export interface BranchOpenOptions {
  /** Full ref of the branch; the checked-out one when left out. */
  branch?: string;
  /** Sha of the base level to start at. */
  baseSha?: string;
  selection?: [string, string];
  selectedPath?: string;
  query?: string;
}

/** One webview panel per repository showing a branch's history and what it changed. */
export class BranchPanel {
  private static readonly panels = new Map<string, BranchPanel>();

  private history?: BranchHistory;
  private readonly disposables: vscode.Disposable[] = [];
  private branchRef?: string;
  private baseSha?: string;
  private pending: { selection?: [string, string]; selectedPath?: string; reset?: boolean; query?: string };
  private initializing?: Promise<void>;
  private repoTimer?: ReturnType<typeof setTimeout>;
  private disposed = false;
  /** The branch's remote on GitHub or GitLab, and its pull request (or merge request) once found. */
  private remote?: RemoteRepo;
  private pr?: PullRequestInfo;
  private prLookup = 0;
  /** Look the pull request up again on the next load, rather than reuse the one found. */
  private refreshPr = false;
  /** The repository the pull request is in (the upstream one, for a fork), its review comments, and its files viewed on GitHub. */
  private prRepo?: RemoteRepo;
  private threads: ReviewThread[] = [];
  private prViewed?: { id: string; files: Record<string, RemoteViewed> };
  private syncWarned = false;
  /** Reviewers, checks and description of the pull request, and (GitLab) the commits its diff is between. */
  private status?: ReviewStatus;
  private diffRefs?: DiffRefs;
  /** Edits to working copies from the diff, applied to their documents in order. */
  private readonly edits = new EditQueue();
  private readonly docTimers = new Map<string, ReturnType<typeof setTimeout>>();

  static show(context: vscode.ExtensionContext, root: string, options: BranchOpenOptions = {}): BranchPanel {
    const existing = BranchPanel.panels.get(root);
    if (existing) {
      existing.panel.reveal();
      if (options.branch && options.branch !== existing.history?.branch.ref) {
        existing.branchRef = options.branch;
        existing.baseSha = undefined;
        existing.pending = { reset: true };
        void existing.initialize();
      }
      return existing;
    }
    const panel = vscode.window.createWebviewPanel(
      BRANCH_VIEW_TYPE,
      `Branch: ${path.basename(root)}`,
      vscode.ViewColumn.Active,
      BranchPanel.webviewOptions(context.extensionUri),
    );
    return new BranchPanel(panel, context, root, options);
  }

  static revive(panel: vscode.WebviewPanel, context: vscode.ExtensionContext, state: BranchPanelState | undefined): void {
    if (!state?.resource) {
      panel.dispose();
      return;
    }
    const root = vscode.Uri.parse(state.resource).fsPath;
    if (BranchPanel.panels.has(root)) {
      panel.dispose();
      return;
    }
    panel.webview.options = BranchPanel.webviewOptions(context.extensionUri);
    new BranchPanel(panel, context, root, {
      branch: state.branch,
      baseSha: state.baseSha,
      selection: state.selection,
      selectedPath: state.selectedPath,
      query: state.filters?.query,
    });
  }

  static broadcastOptions(): void {
    const options = readDiffOptions();
    for (const p of BranchPanel.panels.values()) p.post({ type: 'options', options });
  }

  /** Reloads every panel; with `refreshPr`, their pull requests (and comments, viewed files) are looked up again too. */
  static reloadAll(refreshPr = false): void {
    for (const p of BranchPanel.panels.values()) {
      p.refreshPr ||= refreshPr;
      void p.initialize();
    }
  }

  /** Runs a command from the file list's context menu, on the panel it was opened in. */
  static async menu(action: FileMenuAction, ctx: RowContext | undefined): Promise<void> {
    if (!ctx || typeof ctx.path !== 'string') return;
    const panels = [...BranchPanel.panels.values()];
    const panel = panels.find((p) => vscode.Uri.file(p.root).toString() === ctx.repo) ?? panels.find((p) => p.panel.active);
    if (!panel) return;
    try {
      await panel.onMenu(action, ctx);
    } catch (err) {
      void vscode.window.showErrorMessage(`History Slider: ${(err as Error).message}`);
    }
  }

  /** The GitLab instances the open panels show, for the token command to offer. */
  static gitlabHosts(): string[] {
    const hosts = [...BranchPanel.panels.values()].map((p) => p.remote).filter((r) => r?.provider === 'gitlab').map((r) => r!.host);
    return [...new Set(hosts)];
  }

  /** Looks up every panel's pull request again, e.g. after signing in. */
  static refreshPullRequests(): void {
    for (const p of BranchPanel.panels.values()) void p.lookUpPullRequest(true);
  }

  private static webviewOptions(extensionUri: vscode.Uri): vscode.WebviewPanelOptions & vscode.WebviewOptions {
    return {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'dist', 'webview')],
    };
  }

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly context: vscode.ExtensionContext,
    private readonly root: string,
    options: BranchOpenOptions,
  ) {
    this.branchRef = options.branch;
    this.baseSha = options.baseSha;
    this.pending = { selection: options.selection, selectedPath: options.selectedPath, query: options.query };
    BranchPanel.panels.set(root, this);
    panel.iconPath = {
      light: vscode.Uri.joinPath(context.extensionUri, 'media', 'history-light.svg'),
      dark: vscode.Uri.joinPath(context.extensionUri, 'media', 'history-dark.svg'),
    };
    panel.webview.html = this.html();
    this.disposables.push(
      panel.onDidDispose(() => this.dispose()),
      panel.webview.onDidReceiveMessage((m: BranchWebviewMessage) => this.onMessage(m)),
      vscode.workspace.onDidSaveTextDocument((d) => {
        if (d.uri.scheme === 'file' && !path.relative(root, d.uri.fsPath).startsWith('..')) this.scheduleRepositoryCheck();
      }),
      vscode.workspace.onDidChangeTextDocument((e) => this.onDocumentChange(e.document)),
    );
    void onRepositoryChange(vscode.Uri.file(root), () => this.scheduleRepositoryCheck()).then((d) => {
      if (this.disposed) d.dispose();
      else this.disposables.push(d);
    });
  }

  private post(message: BranchHostMessage): void {
    if (!this.disposed) void this.panel.webview.postMessage(message);
  }

  private async onMessage(m: BranchWebviewMessage): Promise<void> {
    try {
      switch (m.type) {
        case 'refresh':
          this.refreshPr = true;
          await this.initialize();
          break;
        case 'ready':
          await this.initialize();
          break;
        case 'loadMore':
          await this.loadMore();
          break;
        case 'setLevel':
          await this.setLevel(m.level, m.selection);
          break;
        case 'pickBranch':
          await this.pickBranch();
          break;
        case 'getDiff':
          await this.sendDiff(m.requestId, m.oldId, m.newId);
          break;
        case 'getContent': {
          const h = this.history;
          if (!h) break;
          const result = m.stopId === WORKING_ID ? await this.workingContent(h, m.requestId, m.path) : await h.content(m.requestId, m.stopId, m.path);
          this.post({ type: 'content', result: { ...result, path: m.path } });
          break;
        }
        case 'editWorking':
          this.edits.push(this.fileUri(m.path), m.seq, m.edits, () => this.post({ type: 'documentChanged', path: m.path }), !this.canEdit());
          break;
        case 'saveWorking':
          await this.edits.save(this.fileUri(m.path));
          break;
        case 'stage': {
          const h = this.history;
          if (!h?.branch.head) break;
          await stageWorkingCopy({ git: h.options.git, root: this.root, file: m.path, unstage: m.unstage, ranges: m.ranges }, this.edits);
          this.scheduleRepositoryCheck();
          break;
        }
        case 'syncViewed':
          await this.syncViewed(m.mark, m.unmark, m.seen);
          break;
        case 'review':
          await this.review(m);
          break;
        case 'track': {
          const h = this.history;
          if (!h) break;
          this.post({ type: 'track', path: m.path, touches: await h.track(m.path) });
          break;
        }
        case 'openDiff':
          await this.openDiff(m.oldId, m.newId, m.oldPath, m.newPath);
          break;
        case 'openFile':
          await this.openFile(m.stopId, m.path);
          break;
        case 'openFileHistory':
          await this.openFileHistory(m.oldId, m.newId, m.oldPath, m.newPath);
          break;
        case 'copy':
          await vscode.env.clipboard.writeText(m.text);
          vscode.window.setStatusBarMessage(`Copied ${m.label ?? 'to clipboard'}`, 2000);
          break;
        case 'setOption':
          await config().update(m.key, m.value, vscode.ConfigurationTarget.Global);
          break;
        case 'saveFilters': {
          // The text query belongs to this panel; the rest is remembered for new ones.
          const { query: _query, ...rest } = m.filters;
          await this.context.globalState.update(FILTERS_KEY, rest);
          break;
        }
        case 'saveViewed':
          await this.saveViewed(m.branch, m.viewed);
          break;
        case 'openUrl':
          if (/^https?:\/\//i.test(m.url)) await vscode.env.openExternal(vscode.Uri.parse(m.url, true));
          break;
        case 'remoteLink':
          await this.remoteLink(m.stopId, m.path, m.copy);
          break;
        case 'reloadWindow':
          await vscode.commands.executeCommand('workbench.action.reloadWindow');
          break;
      }
    } catch (err) {
      void vscode.window.showErrorMessage(`History Slider: ${(err as Error).message}`);
    }
  }

  private viewedKey(branch: string): string {
    return `${VIEWED_KEY}\0${this.root}\0${branch}`;
  }

  private fileUri(file: string): vscode.Uri {
    return vscode.Uri.file(path.join(this.root, ...file.split('/')));
  }

  /** The checked-out branch's working copies can be edited in the diff. */
  private canEdit(): boolean {
    return !!this.history?.branch.head && config().get('editWorkingCopy', true);
  }

  /** A file's working copy as VS Code has it (with unsaved changes), and the last edit from the panel it includes. */
  private async workingContent(h: BranchHistory, requestId: number, file: string): Promise<ContentResult> {
    const editSeq = await this.edits.settled();
    const doc = openDocument(this.fileUri(file));
    if (!doc) return { ...(await h.content(requestId, WORKING_ID, file)), editSeq };
    const text = doc.getText();
    if (text.length > h.options.maxBytes) return { requestId, stopId: WORKING_ID, tooLarge: true, editSeq };
    return { requestId, stopId: WORKING_ID, text, editSeq };
  }

  /** Tells the panel a file's document changed (typed in, here or in an editor), at most every 300 ms per file. */
  private onDocumentChange(doc: vscode.TextDocument): void {
    if (doc.uri.scheme !== 'file' || !this.history?.branch.head) return;
    const rel = path.relative(this.root, doc.uri.fsPath);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return;
    const file = rel.split(path.sep).join('/');
    clearTimeout(this.docTimers.get(file));
    this.docTimers.set(
      file,
      setTimeout(() => {
        this.docTimers.delete(file);
        this.post({ type: 'documentChanged', path: file });
      }, 300),
    );
  }

  private viewed(branch: string): ViewedFiles {
    return this.context.workspaceState.get<ViewedFiles>(this.viewedKey(branch)) ?? {};
  }

  private async saveViewed(branch: string, viewed: ViewedFiles): Promise<void> {
    await this.context.workspaceState.update(this.viewedKey(branch), Object.keys(viewed).length ? viewed : undefined);
  }

  private remoteInfo(): RemoteInfo | undefined {
    const r = this.remote;
    return r && { provider: r.provider, label: PROVIDER_LABEL[r.provider], webUrl: r.webUrl };
  }

  /** Finds where the branch is pushed, on GitHub or GitLab. */
  private async resolveRemote(h: BranchHistory): Promise<RemoteRepo | undefined> {
    const upstream = h.refs.find((r) => r.ref === h.branch.ref)?.upstream;
    const where = branchRemote(h.branch, upstream, h.remotes);
    const name = where?.remote ?? (h.remotes.includes('origin') ? 'origin' : undefined);
    const url = name && (await remoteUrl(h.options.git, h.options.root, name));
    return url ? parseRemoteUrl(url, hostOptions()) : undefined;
  }

  private filters(): FilterState {
    const saved = this.context.globalState.get<Partial<FilterState>>(FILTERS_KEY) ?? {};
    return { ...DEFAULT_FILTERS, ...saved, query: this.pending.query ?? '' };
  }

  private initialize(): Promise<void> {
    this.initializing ??= this.doInitialize().finally(() => (this.initializing = undefined));
    return this.initializing;
  }

  private async doInitialize(): Promise<void> {
    this.post({ type: 'loading', message: 'Loading branch history…' });
    const repoName = path.basename(this.root);
    const pending = this.pending;
    this.pending = {};
    const base: BranchInitPayload = {
      resource: vscode.Uri.file(this.root).toString(),
      repoName,
      branch: { ref: this.branchRef ?? '', name: this.branchRef?.replace(/^refs\/(heads|remotes)\//, '') ?? '', sha: '', remote: false, head: false },
      levels: [],
      level: -1,
      commits: [],
      hasMore: false,
      specials: [],
      options: readDiffOptions(),
      filters: this.filters(),
      build: BUILD_ID,
    };
    let history: BranchHistory;
    try {
      history = await BranchHistory.open(
        {
          git: await gitPath(),
          root: this.root,
          pageSize: Math.max(100, config().get('pageSize', 50) * 2),
          maxBytes: Math.round(config().get('maxFileSizeMB', 5) * 1024 * 1024),
        },
        this.branchRef,
        // Keep the level in use across refreshes, but start a newly picked branch at its nearest base.
        this.baseSha ?? (pending.reset ? undefined : this.history?.base?.sha),
      );
    } catch (err) {
      this.post({ type: 'init', payload: { ...base, error: (err as Error).message } });
      return;
    }
    if (this.disposed) {
      history.dispose();
      return;
    }
    this.history?.dispose();
    const sameBranch = this.history?.branch.ref === history.branch.ref;
    this.history = history;
    this.branchRef = history.branch.ref;
    this.baseSha = undefined;
    this.panel.title = `Branch: ${history.branch.name}`;
    this.remote = await this.resolveRemote(history).catch(() => undefined);
    if (!sameBranch) {
      this.pr = undefined;
      this.prRepo = undefined;
      this.threads = [];
      this.prViewed = undefined;
      this.status = undefined;
      this.diffRefs = undefined;
    }
    this.post({
      type: 'init',
      payload: {
        ...base,
        branch: history.branch,
        levels: history.levels,
        level: history.level,
        base: history.base,
        commits: history.commits,
        hasMore: history.hasMore,
        specials: history.specials(),
        selection: pending.selection,
        selectedPath: pending.selectedPath,
        reset: pending.reset,
        viewed: this.viewed(history.branch.ref),
        remote: this.remoteInfo(),
        editable: this.canEdit(),
        canStage: history.branch.head,
        showComments: config().get('showReviewComments', true),
      },
    });
    void this.lookUpPullRequest(!sameBranch || this.refreshPr);
    this.refreshPr = false;
  }

  /**
   * Finds the branch's pull request (GitHub) or merge request (GitLab), and
   * tells the panel. Public repositories need no sign-in; private ones use the
   * GitHub account VS Code is signed in to, or a GitLab token (see the
   * historySlider.setGitLabToken command). Failing is fine: the panel works without it.
   */
  private async lookUpPullRequest(force: boolean): Promise<void> {
    const h = this.history;
    const seq = ++this.prLookup;
    if (!h || !config().get('lookUpPullRequests', true)) {
      this.setPullRequest(undefined, undefined);
      return;
    }
    if (this.pr && !force) {
      await this.sendReview();
      return;
    }
    const upstream = h.refs.find((r) => r.ref === h.branch.ref)?.upstream;
    const where = branchRemote(h.branch, upstream, h.remotes);
    if (!where) return;
    const push = await remoteUrl(h.options.git, h.options.root, where.remote).then((u) => u && parseRemoteUrl(u, hostOptions()));
    if (!push) return;
    // A pull request from a fork is opened on the repository it was forked from.
    const candidates = [where.remote, 'upstream', 'origin'].filter((r, i, all) => h.remotes.includes(r) && all.indexOf(r) === i);
    let found: PullRequestInfo | undefined;
    let foundIn: RemoteRepo | undefined;
    for (const name of candidates) {
      const repo = name === where.remote ? push : await remoteUrl(h.options.git, h.options.root, name).then((u) => u && parseRemoteUrl(u, hostOptions()));
      if (!repo) continue;
      try {
        found = await findPullRequest(repo, where.branch, push.provider === 'github' ? push.path.split('/')[0] : undefined, { token: await this.token(repo) });
      } catch {
        found = undefined;
      }
      if (found) {
        foundIn = repo;
        break;
      }
    }
    if (seq !== this.prLookup || h !== this.history || this.disposed) return;
    this.setPullRequest(found, foundIn);
    if (!found || !foundIn) return;
    // Comments and viewed files are extras: without them (signed out, offline) the panel works the same.
    const token = await this.token(foundIn);
    const [threads, viewed, status] = await Promise.all([
      config().get('showReviewComments', true) ? fetchReviewThreads(foundIn, found, { token }).catch(() => []) : [],
      this.canSyncViewed(found, foundIn, token) ? fetchViewedFiles(foundIn, found.number, { token }).catch(() => undefined) : undefined,
      fetchReviewStatus(foundIn, found, { token }).catch(() => undefined),
    ]);
    if (seq !== this.prLookup || h !== this.history || this.disposed) return;
    this.threads = threads;
    this.prViewed = viewed;
    this.status = status?.status;
    this.diffRefs = status?.refs;
    await this.sendReview();
  }

  private setPullRequest(pr: PullRequestInfo | undefined, repo: RemoteRepo | undefined): void {
    this.pr = pr;
    this.prRepo = repo;
    this.threads = [];
    this.prViewed = undefined;
    this.status = undefined;
    this.diffRefs = undefined;
    this.post({ type: 'pullRequest', pr });
    this.post({ type: 'reviewStatus', status: undefined });
    this.post({ type: 'drafts', drafts: pr ? this.drafts(pr) : [] });
  }

  /** Viewed files are synced with an open pull request on GitHub, when signed in (GitHub only says what the signed-in user viewed). */
  private canSyncViewed(pr: PullRequestInfo, repo: RemoteRepo, token: string | undefined): boolean {
    return repo.provider === 'github' && !!token && (pr.state === 'open' || pr.state === 'draft') && config().get('syncViewedWithGitHub', true);
  }

  /** Sends the pull request and what was found with it: its review comments, and its files viewed on GitHub. */
  private async sendReview(): Promise<void> {
    const h = this.history;
    const pr = this.pr;
    this.post({ type: 'pullRequest', pr });
    if (!h || !pr) return;
    this.post({ type: 'reviewThreads', threads: config().get('showReviewComments', true) ? this.threads : [] });
    this.post({ type: 'drafts', drafts: this.drafts(pr) });
    this.post({ type: 'reviewStatus', status: this.status });
    this.post({ type: 'remoteViewed', state: await this.remoteViewedState(h, pr) });
  }

  // ---- writing the review ----

  private draftsKey(pr: PullRequestInfo): string {
    return `${DRAFTS_KEY}\0${pr.url}`;
  }

  /** The comments of the review being written here, kept in the workspace until it's submitted. */
  private drafts(pr: PullRequestInfo): DraftComment[] {
    return this.context.workspaceState.get<DraftComment[]>(this.draftsKey(pr)) ?? [];
  }

  private async saveDrafts(pr: PullRequestInfo, drafts: DraftComment[]): Promise<void> {
    await this.context.workspaceState.update(this.draftsKey(pr), drafts.length ? drafts : undefined);
    if (pr === this.pr) this.post({ type: 'drafts', drafts });
  }

  /** Runs a review action from the panel and tells it how that went, so it can keep what was typed when it fails. */
  private async review(m: { requestId: number } & ReviewAction): Promise<void> {
    let error: string | undefined;
    try {
      await this.doReview(m);
    } catch (err) {
      error = this.reviewError(err);
    }
    this.post({ type: 'reviewDone', requestId: m.requestId, error });
  }

  private reviewError(err: unknown): string {
    const e = err as Error & { status?: number };
    const repo = this.prRepo;
    let message = e.message || String(err);
    if (/did not consent|cancel/i.test(message)) return `Sign in to ${repo ? PROVIDER_LABEL[repo.provider] : 'GitHub'} to write reviews`;
    if (repo?.provider === 'gitlab' && (e.status === 401 || e.status === 403)) {
      message += '. Writing needs a GitLab token with the api scope: run History Slider: Set GitLab Access Token';
    } else if (repo?.provider === 'github' && (e.status === 403 || e.status === 404)) {
      message += '. Check that your GitHub account can write to this repository';
    }
    return message;
  }

  private async doReview(m: ReviewAction): Promise<void> {
    const pr = this.pr;
    const repo = this.prRepo;
    if (!pr || !repo) throw new Error('This branch has no pull request to review');
    switch (m.action) {
      case 'addComment': {
        if (!m.body.trim()) throw new Error('The comment is empty');
        if (!m.now) {
          const draft: DraftComment = { ...m.target, id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`, body: m.body, createdAt: new Date().toISOString() };
          await this.saveDrafts(pr, [...this.drafts(pr), draft]);
          return;
        }
        await postComment(repo, pr, m.target, m.body, { token: await this.writeToken(repo) }, this.positionLookup(repo, pr));
        await this.refreshReview();
        return;
      }
      case 'editDraft':
        if (!m.body.trim()) throw new Error('The comment is empty');
        await this.saveDrafts(pr, this.drafts(pr).map((d) => (d.id === m.id ? { ...d, body: m.body } : d)));
        return;
      case 'deleteDraft':
        await this.saveDrafts(pr, this.drafts(pr).filter((d) => d.id !== m.id));
        return;
      case 'discardDrafts':
        await this.saveDrafts(pr, []);
        return;
      case 'reply':
        if (!m.body.trim()) throw new Error('The reply is empty');
        await postReply(repo, pr, m.threadId, m.body, { token: await this.writeToken(repo) });
        await this.refreshReview();
        return;
      case 'resolve': {
        const token = await this.writeToken(repo);
        let thread = this.threads.find((t) => t.id === m.threadId);
        // Signed in only now: GitHub's thread ids come with a sign-in.
        if (repo.provider === 'github' && thread && !thread.nodeId) {
          this.threads = await fetchReviewThreads(repo, pr, { token });
          thread = this.threads.find((t) => t.id === m.threadId);
        }
        if (!thread) throw new Error('That conversation is gone');
        await setThreadResolved(repo, pr, thread, m.resolved, { token });
        await this.refreshReview();
        return;
      }
      case 'submitReview': {
        const token = await this.writeToken(repo);
        let left = this.drafts(pr);
        try {
          await submitReview(
            repo,
            pr,
            { event: m.event, body: m.body, drafts: left, position: this.positionLookup(repo, pr), onPosted: (id) => (left = left.filter((d) => d.id !== id)) },
            { token },
          );
        } finally {
          await this.saveDrafts(pr, left);
          await this.refreshReview();
        }
        return;
      }
      case 'unapprove':
        await unapprove(repo, pr, { token: await this.writeToken(repo) });
        await this.refreshReview();
        return;
    }
  }

  /** Reads the review comments and status again after writing to them. */
  private async refreshReview(): Promise<void> {
    const pr = this.pr;
    const repo = this.prRepo;
    if (!pr || !repo) return;
    const token = await this.token(repo);
    const [threads, status] = await Promise.all([
      config().get('showReviewComments', true) ? fetchReviewThreads(repo, pr, { token }).catch(() => this.threads) : this.threads,
      fetchReviewStatus(repo, pr, { token }).catch(() => undefined),
    ]);
    if (pr !== this.pr) return;
    this.threads = threads;
    if (status) {
      this.status = status.status;
      this.diffRefs = status.refs ?? this.diffRefs;
    }
    await this.sendReview();
  }

  /**
   * GitLab places a comment by its line on both sides of the merge request's
   * diff (just one side for an added or removed line), so the other side's
   * line comes from git. Without the base commit, only the side's own line is sent.
   */
  private positionLookup(repo: RemoteRepo, pr: PullRequestInfo): PositionLookup | undefined {
    if (repo.provider !== 'gitlab') return undefined;
    return async (t) => {
      let refs = this.diffRefs;
      if (!refs) {
        refs = (await fetchReviewStatus(repo, pr, { token: await this.token(repo) })).refs;
        this.diffRefs = refs;
      }
      if (!refs) throw new Error('GitLab didn’t say which commits the merge request’s diff is between');
      let lines: LinePair = t.side === 'new' ? { newLine: t.line } : { oldLine: t.line };
      const h = this.history;
      if (h) {
        const paths = [...new Set([t.oldPath ?? t.path, t.path])];
        try {
          const diff = await runGitText(h.options.git, ['diff', '--no-color', '--no-ext-diff', '-U0', '-M', refs.baseSha, refs.headSha, '--', ...paths], this.root);
          lines = linePair(parseHunks(diff), t.side, t.line);
        } catch {
          // The base commit isn't here (not fetched): GitLab may still find the line.
        }
      }
      return { refs, lines };
    };
  }

  /** A token that can write: asks to sign in to GitHub, or for a GitLab token, when there is none. */
  private async writeToken(repo: RemoteRepo): Promise<string> {
    if (repo.provider === 'gitlab') {
      const stored = await this.token(repo);
      if (stored) return stored;
      const pick = await vscode.window.showWarningMessage(
        `History Slider: writing to merge requests on ${repo.host} needs a GitLab access token with the api scope.`,
        'Set GitLab Access Token',
      );
      if (pick) await vscode.commands.executeCommand('historySlider.setGitLabToken');
      const token = await this.token(repo);
      if (!token) throw new Error(`No GitLab access token for ${repo.host}`);
      return token;
    }
    const providerId = repo.host === 'github.com' ? 'github' : 'github-enterprise';
    const session = await vscode.authentication.getSession(providerId, ['repo'], { createIfNone: true });
    return session.accessToken;
  }

  private syncedKey(branch: string, pr: PullRequestInfo): string {
    return `${VIEWED_KEY}.github\0${this.root}\0${branch}\0${pr.url}`;
  }

  private async remoteViewedState(h: BranchHistory, pr: PullRequestInfo): Promise<RemoteViewedState | undefined> {
    const v = this.prViewed;
    if (!v || !config().get('syncViewedWithGitHub', true)) return undefined;
    const files = Object.keys(v.files);
    const headBlobs = pr.headSha ? await blobsAt(h.options.git, this.root, pr.headSha, files).catch(() => ({})) : {};
    const synced = this.context.workspaceState.get<Record<string, boolean>>(this.syncedKey(h.branch.ref, pr)) ?? {};
    return { files: { ...v.files }, headBlobs, synced };
  }

  /**
   * Marks files as viewed (or not) on GitHub, and remembers what GitHub has
   * now, so the next sync can tell which side changed since.
   */
  private async syncViewed(mark: string[], unmark: string[], seen: Record<string, boolean>): Promise<void> {
    const h = this.history;
    const pr = this.pr;
    const repo = this.prRepo;
    const v = this.prViewed;
    if (!h || !pr || !repo || !v) return;
    const key = this.syncedKey(h.branch.ref, pr);
    const synced = { ...(this.context.workspaceState.get<Record<string, boolean>>(key) ?? {}), ...seen };
    const token = await this.token(repo);
    let failed: string | undefined;
    for (const [list, on] of [
      [mark, true],
      [unmark, false],
    ] as const) {
      for (const file of list) {
        try {
          await setFileViewed(repo, v.id, file, on, { token });
          synced[file] = on;
          v.files[file] = on ? 'viewed' : 'unviewed';
        } catch (err) {
          failed ??= (err as Error).message;
        }
      }
    }
    await this.context.workspaceState.update(key, synced);
    if (failed && !this.syncWarned) {
      this.syncWarned = true;
      void vscode.window.showWarningMessage(`History Slider: couldn't mark files as viewed on GitHub (${failed}). They are still marked here.`);
    }
  }

  private async token(repo: RemoteRepo): Promise<string | undefined> {
    if (repo.provider === 'gitlab') return this.context.secrets.get(`${GITLAB_TOKEN_KEY}:${repo.host}`);
    try {
      const providerId = repo.host === 'github.com' ? 'github' : 'github-enterprise';
      const session = await vscode.authentication.getSession(providerId, ['repo'], { silent: true });
      return session?.accessToken;
    } catch {
      return undefined;
    }
  }

  private async setLevel(level: number, selection?: [string, string]): Promise<void> {
    const h = this.history;
    if (!h || !h.levels[level]) return;
    this.post({ type: 'loading', message: 'Loading branch history…' });
    await h.setLevel(level);
    if (h !== this.history) return;
    this.pending = { selection };
    // Same history, so no need to read the branches again: just send everything.
    this.post({
      type: 'init',
      payload: {
        resource: vscode.Uri.file(this.root).toString(),
        repoName: path.basename(this.root),
        branch: h.branch,
        levels: h.levels,
        level: h.level,
        base: h.base,
        commits: h.commits,
        hasMore: h.hasMore,
        specials: h.specials(),
        options: readDiffOptions(),
        filters: this.filters(),
        build: BUILD_ID,
        selection,
        viewed: this.viewed(h.branch.ref),
        remote: this.remoteInfo(),
        editable: this.canEdit(),
        canStage: h.branch.head,
        showComments: config().get('showReviewComments', true),
      },
    });
    this.pending = {};
    if (this.pr) void this.sendReview();
  }

  private async loadMore(): Promise<void> {
    const h = this.history;
    if (!h) return;
    try {
      const commits = await h.loadMore();
      if (h === this.history) this.post({ type: 'more', commits, hasMore: h.hasMore });
    } catch (err) {
      this.post({ type: 'moreFailed', error: (err as Error).message });
    }
  }

  private async sendDiff(requestId: number, oldId: string, newId: string): Promise<void> {
    const h = this.history;
    if (!h) return;
    try {
      const files = await h.diff(oldId, newId);
      this.post({ type: 'diff', result: { requestId, oldId, newId, files } });
    } catch (err) {
      this.post({ type: 'diff', result: { requestId, oldId, newId, files: [], error: (err as Error).message } });
    }
  }

  private async pickBranch(): Promise<void> {
    const git = await gitPath();
    const refs = (await listRefs(git, this.root)).filter((r) => !r.symref);
    const current = this.history?.branch.ref;
    const headRef = this.history?.head.ref;
    type Item = vscode.QuickPickItem & { ref?: string };
    const toItem = (r: (typeof refs)[number]): Item => ({
      label: `${r.remote ? '$(cloud)' : '$(git-branch)'} ${r.name}`,
      description: [r.sha.slice(0, 8), r.ref === headRef ? 'checked out' : '', r.ref === current ? 'showing' : ''].filter(Boolean).join(' · '),
      detail: r.subject,
      ref: r.ref,
    });
    const byDate = (a: (typeof refs)[number], b: (typeof refs)[number]) => b.date - a.date;
    const locals = refs.filter((r) => !r.remote).sort(byDate);
    const remotes = refs.filter((r) => r.remote).sort(byDate);
    const items: Item[] = [];
    if (this.history && !this.history.head.ref && this.history.head.sha) {
      items.push({ label: '$(git-commit) HEAD', description: `detached at ${this.history.head.sha.slice(0, 8)}`, ref: 'HEAD' });
    }
    if (locals.length) items.push({ label: 'Branches', kind: vscode.QuickPickItemKind.Separator }, ...locals.map(toItem));
    if (remotes.length) items.push({ label: 'Remote branches', kind: vscode.QuickPickItemKind.Separator }, ...remotes.map(toItem));
    const picked = await vscode.window.showQuickPick(items, {
      title: 'Show the history of a branch',
      placeHolder: 'The slider runs from where the branch was branched to its newest commit',
      matchOnDescription: true,
      matchOnDetail: true,
    });
    if (!picked?.ref) return;
    this.branchRef = picked.ref;
    this.baseSha = undefined;
    this.pending = { reset: true };
    await this.initialize();
  }

  private label(stopId: string): string {
    if (stopId === WORKING_ID) return 'Working Copy';
    if (stopId === STAGED_ID) return 'Staged';
    return stopId.slice(0, 7);
  }

  private uriFor(stopId: string, file: string | undefined): vscode.Uri {
    const h = this.history!;
    if (stopId === WORKING_ID && file) return vscode.Uri.file(path.join(this.root, file));
    // No file on this side: an empty document.
    return revisionUri(this.root, file ?? 'file', file ? h.specFor(stopId, file) : undefined, this.label(stopId));
  }

  private async openDiff(oldId: string, newId: string, oldPath?: string, newPath?: string): Promise<void> {
    if (!this.history) return;
    const name = path.basename(newPath ?? oldPath ?? '');
    const title = `${name} (${this.label(oldId)} ↔ ${this.label(newId)})`;
    await vscode.commands.executeCommand('vscode.diff', this.uriFor(oldId, oldPath), this.uriFor(newId, newPath), title, { preview: true });
  }

  private async openFile(stopId: string, file: string): Promise<void> {
    if (!this.history) return;
    await vscode.window.showTextDocument(this.uriFor(stopId, file), { preview: true });
  }

  /**
   * Opens the file in its own History Slider, independent of this panel. Its
   * handles start where this panel's are: on the newest commits that changed
   * the file at or before each handle.
   */
  private async openFileHistory(oldId: string, newId: string, oldPath?: string, newPath?: string): Promise<void> {
    const h = this.history;
    const file = newPath ?? oldPath;
    if (!h || !file) return;
    const special = (id: string) => id === STAGED_ID || id === WORKING_ID;
    const map = async (id: string, p: string | undefined) => {
      if (special(id)) return id;
      return p ? h.lastChange(id, p) : undefined;
    };
    let [from, to] = await Promise.all([map(oldId, oldPath), map(newId, newPath)]);
    if (!from && to) {
      // The file didn't exist yet on the old side: start on the commit that added it.
      const tip = special(newId) ? h.branch.sha : newId;
      from = (await h.firstChangeAfter(oldId, tip, file)) ?? to;
    }
    if (!to && from) to = from; // deleted on the new side
    const rev = h.branch.head ? undefined : h.branch.ref;
    HistoryPanel.show(
      this.context.extensionUri,
      vscode.Uri.file(path.join(this.root, file)),
      { start: from && to ? [from, to] : undefined, rev, revLabel: rev ? h.branch.name : undefined },
      vscode.ViewColumn.Beside,
    );
  }

  // ---- the file list's context menu ----

  private async onMenu(action: FileMenuAction, ctx: RowContext): Promise<void> {
    const rel = ctx.path;
    const abs = (p: string) => path.join(this.root, ...p.split('/'));
    const relative = (p: string) => {
      const sep = vscode.workspace.getConfiguration('explorer').get<string>('copyRelativePathSeparator', 'auto');
      return sep === '\\' || (sep === 'auto' && process.platform === 'win32') ? p.replace(/\//g, '\\') : p;
    };
    const copy = async (text: string, label: string) => {
      await vscode.env.clipboard.writeText(text);
      vscode.window.setStatusBarMessage(`Copied ${label}`, 2000);
    };
    switch (action) {
      case 'copyPath':
        await copy(rel ? abs(rel) : this.root, 'path');
        return;
      case 'copyRelativePath':
        await copy(relative(rel), 'relative path');
        return;
      case 'copyOldRelativePath':
        if (ctx.oldPath) await copy(relative(ctx.oldPath), 'relative path before the rename');
        return;
      case 'revealInExplorer':
        await vscode.commands.executeCommand('revealInExplorer', await this.existing(abs(rel)));
        return;
      case 'revealInOS':
        await vscode.commands.executeCommand('revealFileInOS', await this.existing(abs(rel)));
        return;
      case 'openFile': {
        const uri = vscode.Uri.file(abs(rel));
        try {
          await vscode.workspace.fs.stat(uri);
        } catch {
          void vscode.window.showInformationMessage(`History Slider: ${rel} isn't in the working tree.`);
          return;
        }
        await vscode.commands.executeCommand('vscode.open', uri);
        return;
      }
      case 'openInPullRequest':
        if (this.pr) await vscode.env.openExternal(vscode.Uri.parse(pullRequestFileUrl(this.pr, rel), true));
        return;
      default:
        this.post({ type: 'menu', action, path: rel, section: ctx.webviewSection });
    }
  }

  /** The URI of a path, or of the nearest folder above it that exists (a deleted file's folder may be gone too). */
  private async existing(p: string): Promise<vscode.Uri> {
    for (let dir = p; dir.length >= this.root.length; dir = path.dirname(dir)) {
      try {
        await vscode.workspace.fs.stat(vscode.Uri.file(dir));
        return vscode.Uri.file(dir);
      } catch {
        if (path.dirname(dir) === dir) break;
      }
    }
    return vscode.Uri.file(this.root);
  }

  /** Opens the file as it is at a stop on GitHub or GitLab, or copies that link. */
  private async remoteLink(stopId: string, file: string, copy: boolean): Promise<void> {
    const h = this.history;
    const repo = this.remote;
    if (!h || !repo) return;
    // The staged and working copies aren't on the remote: link to the branch's newest commit.
    const sha = stopId === STAGED_ID || stopId === WORKING_ID ? h.branch.sha : stopId;
    const url = fileUrl(repo, sha, file);
    if (!(await h.isPushed(sha))) {
      void vscode.window.showWarningMessage(
        `History Slider: ${sha.slice(0, 7)} isn't on any remote branch yet, so this link to ${PROVIDER_LABEL[repo.provider]} won't work until it is pushed.`,
      );
    }
    if (copy) {
      await vscode.env.clipboard.writeText(url);
      vscode.window.setStatusBarMessage('Copied permalink', 2000);
    } else {
      await vscode.env.openExternal(vscode.Uri.parse(url, true));
    }
  }

  private scheduleRepositoryCheck(): void {
    clearTimeout(this.repoTimer);
    this.repoTimer = setTimeout(async () => {
      const h = this.history;
      if (this.disposed || !h || this.initializing) return;
      try {
        if ((await h.signature()) !== h.currentSignature()) {
          await this.initialize();
        } else if (h.specials().length) {
          // Same files changed, but maybe not the same way.
          h.working.invalidate();
          this.post({ type: 'workingChanged' });
        }
      } catch {
        // Ignore transient failures (e.g. index.lock); the next change retries.
      }
    }, 500);
  }

  private html(): string {
    const webview = this.panel.webview;
    return webviewHtml({
      cspSource: webview.cspSource,
      nonce: makeNonce(),
      view: 'branch',
      asset: (name) => webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview', name)).toString(),
    });
  }

  private dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    clearTimeout(this.repoTimer);
    for (const t of this.docTimers.values()) clearTimeout(t);
    BranchPanel.panels.delete(this.root);
    this.history?.dispose();
    this.disposables.forEach((d) => d.dispose());
  }
}
