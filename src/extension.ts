import * as path from 'path';
import * as vscode from 'vscode';
import { repoRoot } from './branchGit';
import { BRANCH_VIEW_TYPE, BranchPanel, FILE_MENU_COMMANDS, GITLAB_TOKEN_KEY } from './branchPanel';
import { gitPath, repositoryRoots } from './gitExtension';
import { HistoryPanel, VIEW_TYPE, type OpenOptions } from './historyPanel';
import { REVISION_SCHEME, RevisionContentProvider } from './revisionProvider';
import type { BranchPanelState, RowContext } from './shared/branchProtocol';
import type { PanelState } from './shared/protocol';

export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('historySlider.showHistory', (...args: unknown[]) => showHistory(context, args)),
    vscode.commands.registerCommand('historySlider.showBranchHistory', (...args: unknown[]) => showBranchHistory(context, args)),
    vscode.workspace.registerTextDocumentContentProvider(REVISION_SCHEME, new RevisionContentProvider()),
    vscode.window.registerWebviewPanelSerializer(VIEW_TYPE, {
      async deserializeWebviewPanel(panel: vscode.WebviewPanel, state: PanelState | undefined) {
        HistoryPanel.revive(panel, context.extensionUri, state);
      },
    }),
    vscode.window.registerWebviewPanelSerializer(BRANCH_VIEW_TYPE, {
      async deserializeWebviewPanel(panel: vscode.WebviewPanel, state: BranchPanelState | undefined) {
        BranchPanel.revive(panel, context, state);
      },
    }),
    ...FILE_MENU_COMMANDS.map(([id, action]) => vscode.commands.registerCommand(id, (ctx: RowContext) => BranchPanel.menu(action, ctx))),
    vscode.commands.registerCommand('historySlider.setGitLabToken', () => setGitLabToken(context)),
    vscode.commands.registerCommand('historySlider.signInToGitHub', () => signInToGitHub()),
    vscode.authentication.onDidChangeSessions((e) => {
      if (e.provider.id === 'github' || e.provider.id === 'github-enterprise') BranchPanel.refreshPullRequests();
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration('historySlider')) return;
      const branchKeys = ['lookUpPullRequests', 'gitlabHosts', 'githubEnterpriseHosts', 'showReviewComments', 'syncViewedWithGitHub'];
      if (branchKeys.some((k) => e.affectsConfiguration(`historySlider.${k}`))) BranchPanel.reloadAll(true);
      const historyKeys = ['pageSize', 'followRenames', 'firstParentOnly', 'showStaged', 'maxFileSizeMB', 'editWorkingCopy'];
      if (historyKeys.some((k) => e.affectsConfiguration(`historySlider.${k}`))) {
        HistoryPanel.reloadAll();
        BranchPanel.reloadAll();
      } else {
        HistoryPanel.broadcastOptions();
        BranchPanel.broadcastOptions();
      }
    }),
  );
  void openOnStartup(context);
}

export function deactivate(): void {}

/**
 * Opens History Slider when the window starts, if `historySlider.openOnStartup`
 * says to (the `history-slider` launcher turns it on): the history of the file
 * the window was opened with, otherwise the branch view of its folder. The
 * extension activates once per window, so this runs once per window.
 */
async function openOnStartup(context: vscode.ExtensionContext): Promise<void> {
  const mode = vscode.workspace.getConfiguration('historySlider').get<string>('openOnStartup', 'off');
  if (mode !== 'open' && mode !== 'focus') return;
  const editor = vscode.window.activeTextEditor;
  const file = editor?.document.uri.scheme === 'file' ? editor.document.uri : undefined;
  if (file) showHistory(context, [file]);
  // A panel restored from the last session already shows what the window is for.
  else if (!ownPanelOpen()) await showBranchHistory(context, []);
  if (mode !== 'focus') return;
  for (const command of ['workbench.action.closeSidebar', 'workbench.action.closePanel', 'workbench.action.closeAuxiliaryBar']) {
    await vscode.commands.executeCommand(command).then(undefined, () => undefined);
  }
  // The file only came along to say whose history to show. Unsaved edits keep it open.
  if (file) {
    const key = file.toString();
    const tabs = vscode.window.tabGroups.all
      .flatMap((g) => g.tabs)
      .filter((t) => t.input instanceof vscode.TabInputText && t.input.uri.toString() === key && !t.isDirty);
    if (tabs.length) await vscode.window.tabGroups.close(tabs, true);
  }
}

/** Whether a History Slider panel (a file's or a branch's) is open in this window. */
function ownPanelOpen(): boolean {
  return vscode.window.tabGroups.all
    .flatMap((g) => g.tabs)
    .some((t) => t.input instanceof vscode.TabInputWebview && [VIEW_TYPE, BRANCH_VIEW_TYPE].some((v) => (t.input as vscode.TabInputWebview).viewType.endsWith(v)));
}

function isUri(value: unknown): value is vscode.Uri {
  return value instanceof vscode.Uri;
}

/** Works out which file (and optionally which commit) a command invocation refers to. */
function resolveTarget(args: unknown[]): { uri?: vscode.Uri; options: OpenOptions } {
  const [first, second] = args;
  const options: OpenOptions = {};

  // Timeline item: (item, uri, source). Git timeline items use the commit sha as their id.
  if (isUri(second) && first && typeof first === 'object' && !isUri(first)) {
    const item = first as { id?: unknown; ref?: unknown };
    const sha = [item.ref, item.id].find((v): v is string => typeof v === 'string' && /^[0-9a-f]{7,64}$/i.test(v));
    if (sha) options.sha = sha;
    return { uri: second, options };
  }
  // Explorer / editor title: (uri, selectedUris?)
  if (isUri(first)) return { uri: first, options };
  // SCM resource state
  if (first && typeof first === 'object' && isUri((first as { resourceUri?: unknown }).resourceUri)) {
    return { uri: (first as { resourceUri: vscode.Uri }).resourceUri, options };
  }

  const editor = vscode.window.activeTextEditor;
  if (editor && editor.document.uri.scheme === 'file') {
    options.line = editor.selection.active.line + 1;
    return { uri: editor.document.uri, options };
  }
  // A diff editor or other tab that wraps a file.
  const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  if (input instanceof vscode.TabInputText) return { uri: input.uri, options };
  if (input instanceof vscode.TabInputTextDiff) return { uri: input.modified, options };
  return { options };
}

function showHistory(context: vscode.ExtensionContext, args: unknown[]): void {
  const { uri, options } = resolveTarget(args);
  if (!uri) {
    void vscode.window.showInformationMessage('History Slider: open a file first, then run this command.');
    return;
  }
  if (uri.scheme !== 'file') {
    void vscode.window.showInformationMessage('History Slider only works with files on disk.');
    return;
  }
  const editor = vscode.window.activeTextEditor;
  if (options.line === undefined && editor?.document.uri.toString() === uri.toString()) {
    options.line = editor.selection.active.line + 1;
  }
  HistoryPanel.show(context.extensionUri, uri, options);
}

/**
 * Works out which repository the branch command refers to: the Source Control
 * repository it was invoked on, the file it was invoked on, the active
 * editor's file, the only open repository, or one the user picks.
 */
async function resolveRepository(args: unknown[]): Promise<string | undefined> {
  const [first] = args;
  const git = await gitPath();
  const rootOf = (uri: vscode.Uri, isFile: boolean) => repoRoot(git, isFile ? path.dirname(uri.fsPath) : uri.fsPath);
  const scm = first as { rootUri?: unknown } | undefined;
  if (scm && isUri(scm.rootUri)) return rootOf(scm.rootUri, false);
  if (isUri(first) && first.scheme === 'file') return rootOf(first, true);
  const editor = vscode.window.activeTextEditor?.document.uri;
  if (editor?.scheme === 'file') {
    try {
      return await rootOf(editor, true);
    } catch {
      // Not in a repository; look at the open ones instead.
    }
  }
  const roots = await repositoryRoots();
  if (roots.length === 1) return rootOf(roots[0], false);
  if (roots.length > 1) {
    const picked = await vscode.window.showQuickPick(
      roots.map((r) => ({ label: path.basename(r.fsPath), description: r.fsPath, uri: r })),
      { title: 'Show the branch history of which repository?' },
    );
    return picked ? rootOf(picked.uri, false) : undefined;
  }
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
  return folder?.scheme === 'file' ? rootOf(folder, false) : undefined;
}

async function showBranchHistory(context: vscode.ExtensionContext, args: unknown[]): Promise<void> {
  let root: string | undefined;
  try {
    root = await resolveRepository(args);
  } catch (err) {
    void vscode.window.showInformationMessage(`History Slider: ${(err as Error).message}`);
    return;
  }
  if (!root) {
    void vscode.window.showInformationMessage('History Slider: open a folder or file in a git repository first.');
    return;
  }
  BranchPanel.show(context, root);
}

/** Stores (or, left empty, forgets) a GitLab access token, for merge requests of private projects. */
async function setGitLabToken(context: vscode.ExtensionContext): Promise<void> {
  const known = BranchPanel.gitlabHosts();
  let host = known.length === 1 ? known[0] : undefined;
  if (!host) {
    host = await vscode.window.showInputBox({
      title: 'GitLab instance',
      prompt: 'The host name of the GitLab instance the token is for',
      value: known[0] ?? 'gitlab.com',
      validateInput: (v) => (/^[a-z0-9.-]+(:\d+)?$/i.test(v.trim()) ? undefined : 'A host name, like gitlab.com'),
    });
    if (!host) return;
    host = host.trim().toLowerCase();
  }
  const token = await vscode.window.showInputBox({
    title: `GitLab access token for ${host}`,
    prompt: 'A personal access token with the read_api scope, to find the merge requests of private projects. Leave empty to forget the stored one.',
    password: true,
    ignoreFocusOut: true,
  });
  if (token === undefined) return;
  const key = `${GITLAB_TOKEN_KEY}:${host}`;
  if (token.trim()) await context.secrets.store(key, token.trim());
  else await context.secrets.delete(key);
  void vscode.window.showInformationMessage(token.trim() ? `History Slider: saved the GitLab token for ${host}.` : `History Slider: forgot the GitLab token for ${host}.`);
  BranchPanel.refreshPullRequests();
}

/** Signs in to GitHub, so the pull requests of private repositories can be found. */
async function signInToGitHub(): Promise<void> {
  try {
    await vscode.authentication.getSession('github', ['repo'], { createIfNone: true });
  } catch (err) {
    void vscode.window.showErrorMessage(`History Slider: could not sign in to GitHub: ${(err as Error).message}`);
    return;
  }
  BranchPanel.refreshPullRequests();
}
