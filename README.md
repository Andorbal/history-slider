# History Slider

Scrub through a file's git history with a slider and watch the diff update as you drag.

![History Slider opening on lib/response.js with Ctrl+Alt+H, then dragging the old handle back through its history while the diff updates and a commit card follows the handle; dragging past the oldest loaded commit loads 50 more](media/demo/scrub-history.gif)

<sub>The recordings of a file's history on this page were made in VS Code on the history of [Express](https://github.com/expressjs/express) (MIT License).</sub>

Most history tools give you a list of commits. To see how a file changed, you open a commit, find the file, pick "compare with previous" or "compare with working copy", and repeat for the next commit. History Slider puts the file's whole history on one timeline above a diff and gives you two handles to drag.

## Using it

Open a file and press **Ctrl+Alt+H** (**⌃⌘H** on macOS). You can also run it from:

- the **Show File History Slider** button (the compare icon) in the editor title bar
- the right-click menu of a file in the Explorer, an editor tab, or the Source Control view
- a commit in the **Timeline** view, which opens the slider on that commit's change
- the Command Palette: **History Slider: Show File History Slider**

### The timeline

- **Each dot is a commit that changed this file.** The oldest loaded commit is on the left. Your **working copy** is the diamond on the far right. If the file has staged changes, a **Staged** stop sits just before it.
- **The bar above each commit shows how much it changed** (green for added lines, red for removed), on a log scale so small fixes stay visible next to big rewrites. Commits whose changes are inside the current diff are highlighted.
- Tags show as small tag markers. Month and year labels run along the bottom.
- **Commits that don't change what the diff shows are left out**: ones that only rename the file, change its mode, or convert its line endings. The header says how many are hidden. Uncheck **Content changes only** in the toolbar to put them back on the timeline.

![Following examples/error-pages/index.js back to 2010, when it was examples/pages/app.js: Home moves the old handle to the first commit, then unchecking Content changes only brings back the two commits that only renamed the file, whose cards say what it was renamed from](media/demo/follow-renames.gif)

### The two handles

When the slider opens, one handle sits on the **latest commit** and the other on the **working copy**, so you see your uncommitted changes. From there:

- **Drag a handle.** The diff updates live, and a card follows the handle showing the commit's message, author, date, and line counts.
- **Drag the other handle too.** Each handle moves on its own, and they can cross. **Whichever handle is further left is always the _old_ side of the diff** (red), and the right one is the _new_ side (green).
- **Click anywhere on the timeline** to jump the nearest handle there, then keep dragging.
- **Need older history?** Drag a handle to the left end and more commits load as you go. You can also click **‹ Older** (Shift+click loads the entire history). Only the first 50 commits load up front, so the slider opens fast on long histories.

### Other things you can do

![Double-clicking a commit to see just its change, then stepping both handles back one commit at a time with the bracket keys and jumping to each change with N](media/demo/step-through-commits.gif)

- **Double-click a commit** (or use **Show this change** on its card) to see just the change that commit made.
- **Walk the history one commit at a time**: `[` and `]` (or Shift+←/→) move both handles together, keeping the gap between them.
- **Live working copy.** Edits you make to the file, saved or not, show up in the diff as you type.
- **Edit the working copy in the diff.** When the new side is the working copy, type right into it. Hover a change and click the arrow beside it (**Revert Block**) to put it back the way the old side has it, or select some lines and revert just those; the toolbar's revert button does every change at once. The old side can be any commit, so this also restores code from further back. Edits go to the file in VS Code like any other edit: unsaved until you press **Ctrl+S** (**⌘S**) in the diff or save the file, and undoable. Turn it off with `historySlider.editWorkingCopy`.
- **Stage changes from the diff.** When the new side is the working copy, hover a change and click **+** (**Stage Block**) to stage just that change, or select some lines and stage those (also right-click → **Stage Selected Ranges**, or Ctrl+K Ctrl+Alt+S). The toolbar's + stages the whole file. With the new side on **Staged**, the **−** beside a change unstages it (Ctrl+K Ctrl+N for the selected lines). It works like the gutter in VS Code's own diff editor, with unsaved edits staged as they are, and the slider gains or loses its **Staged** stop to match.
- **Follows renames.** History continues through `git mv`, and the old side shows the file under its old name.
- **Refreshes itself** when you commit, check out, or stage, even from a terminal.
- **Open in VS Code's own diff editor** (toolbar button or `O`) to get full language features on the same comparison.
- **Open a file at any revision** or **copy a commit SHA** from the commit card.
- Toggle **side-by-side / inline**, **ignore whitespace**, **collapse unchanged regions**, and **word wrap** from the toolbar. Moved code blocks are detected and marked.
- The panel survives a window reload and comes back with the same handles selected.

![Typing in lib/response.js beside the slider: the new lines appear on the working copy side of the diff as they are typed](media/demo/live-working-copy.gif)

### Keyboard

| Keys | Action |
| --- | --- |
| ← / → | Move the focused handle one commit |
| Shift + ← / → or `[` / `]` | Move both handles together |
| Home / End | Move the focused handle to the oldest / newest stop |
| Tab | Switch between the two handles |
| `N` / Shift+`N` | Next / previous change in the diff |
| `S` · `W` · `C` · `Z` | Toggle side-by-side · ignore whitespace · collapse unchanged · word wrap |
| `R` | Reset to latest commit ↔ working copy |
| `O` | Open this comparison in the VS Code diff editor |
| Ctrl+S / ⌘S in the diff | Save the working copy after editing it |
| Ctrl+K Ctrl+Alt+S in the diff | Stage the changes on the selected lines |
| Ctrl+K Ctrl+N in the diff | Unstage the selected lines (new side on **Staged**) |
| `?` | Show the shortcuts |

Clicking the **OLD** or **NEW** label under the timeline focuses that handle.

## A whole branch

**History Slider: Show Branch History Slider** (the branch button in the Source Control view's title bar, or **Ctrl+Alt+Shift+H** / **⌃⇧⌘H**) puts a branch on the same kind of timeline. Instead of one file's diff, it shows every file the branch changed.

![The branch view on restructure-docs, which is stacked on restructure: clicking the main button at the left end of the timeline moves the base up to where restructure was branched from main, and the list fills with renamed files; checking Content changes only leaves the 6 files whose lines changed; clicking diffView.ts shows its diff beside the list and marks the two commits that changed it; dragging the new handle back updates the list and the diff together; R resets, typing in the filter narrows the list, and hovering a commit shows its card](media/demo/branch-history.gif)

<sub>The branch view's pictures show its panel on a copy of this repository, with a stacked pair of branches that move the code into packages.</sub>

- **The timeline runs from where the branch was branched to its newest commit.** The base sits at the left end; commits after it follow the branch's first-parent line, so merging main in is one step. On the checked-out branch, **Staged** and **Working copy** stops (untracked files included) come after the newest commit when there are any.
- **Go up the tree for stacked branches.** The title shows the bases it found, like `main › feature-a › feature-b`. Click the button at the left end of the timeline (it names the next branch up), press `U`, or click a branch in the title to start from where *that* branch was branched instead; `Shift+U` goes back down. The handles can't be put on just any two commits: they stay on the line between the base and the branch.
- **Pick another branch** with the branch name in the title (or `B`). Local and remote branches both work; everything resets to the new branch, from its nearest base.
- The handles, the commit card, double-click to see one commit's change and the keyboard work as they do for a file.

![The title reads main › restructure › restructure-docs with main highlighted as the base; the timeline marks where restructure was branched, and the list shows 25 files, most of them renamed with nothing else changed](media/demo/branch-up-the-tree.png)

### The file list

Every file that changed between the two handles, as a tree or a flat list, with git's status letter, the old name of anything renamed, and line counts.

- **Filter by kind of change.** Each file is one of **Added**, **Modified**, **Deleted**, **Renamed** (moved, content unchanged), **Renamed + edited**, **Copied**, **Whitespace only** (whitespace or line endings) or **Mode only** (like `chmod +x`). Click a chip to hide or show that kind; Alt+click shows only that kind. **Content changes only** hides pure renames, whitespace-only and mode-only changes in one go, leaving just the files whose lines actually changed. The kinds you hide are remembered.
- **Filter by name** (`/`): terms separated by spaces must all match the path (or a renamed file's old path). Plain text matches anywhere, globs like `*.ts`, `src/**/*.test.ts` and `*.{ts,tsx}` work, `a,b` matches either, and `!term` leaves matches out: `src/ !*.lock !**/generated/**`. Turn on the `.*` button for a regular expression, `Aa` to match case.
- Sort by name, lines changed or kind, and collapse folders.
- **Right-click a file or folder** for VS Code's usual menu: **Open Changes**, **Open File**, **Open in History Slider**, **Copy Path**, **Copy Relative Path** (relative to the repository root, using your `explorer.copyRelativePathSeparator`), **Copy Relative Path Before Rename**, **Reveal in Explorer View** and **Reveal in File Explorer** (Finder on macOS), plus the review and GitHub/GitLab actions below. The menu key and Shift+F10 open it on the focused row.

![Content changes only is checked, so the Renamed, Whitespace only and Mode only chips are crossed out and 6 of 25 files are left; diffView.ts is open beside the list, and the two commits that changed it are highlighted on the timeline](media/demo/branch-content-changes.png)

### The file beside it

Click a file (or move through them with the arrow keys, or `,` and `.`) to see its diff next to the list. It's **locked to the slider**: drag a handle and it updates along with the list, following the file through renames. The commits that changed it light up on the timeline, and `{` / `}` jump to the previous or next of them.

To look at a file on its own, use **Open in a new History Slider** (on the row, in the pane, `H`, Shift+Enter, or double-click). It opens the file's usual History Slider beside the branch view, starting on the same two points (the newest commits at or before each handle that changed the file), and the two panels don't affect each other after that. **Open in the VS Code diff editor** (`O`) is there too.

**On the checked-out branch, the working copy can be edited in the diff** just like in a file's History Slider: type into it, revert or stage a change from beside it, and save with Ctrl+S (⌘S). Edits you make in an editor show up in the diff as you type.

![The new handle is on the working copy: the list includes an untracked notes.txt, and historyPanel.ts shows the line just added to it on disk](media/demo/branch-working-copy.png)

### Reviewing a branch

- **Mark files as viewed**, like on a GitHub pull request: tick the circle at the end of a row, the **Viewed** box above the file's diff, or press `V`. From the box or `V`, the next file opens, so you can work down the list. Right-click a folder to mark everything in it. Viewed files are dimmed, and the bar above the list shows how many of the changed files you've viewed.
- **Hide the viewed files** by clicking that bar (or `Shift+V`), and click it again to bring them back.
- **A file that changes after you viewed it says so.** History Slider remembers which version of each file you viewed (its git blob). If a new commit changes it again, or the handles show another version, its circle turns into a ↺ and it shows up again when viewed files are hidden.
- What you've viewed is remembered for each branch in the workspace, so it's still there after reloading the window. Right-click a file and choose **Mark Every File as Not Viewed** to start over.

### GitHub and GitLab

When the branch is pushed to GitHub or GitLab, History Slider adds some shortcuts to it. None of it is needed for anything else to work.

- **The pull request (or merge request)** for the branch shows in the title, with its number, title and whether it is a draft, merged or closed. Click it to open it in the browser. The branch it merges into gets a pull request icon in the title, so you can compare from there in one click.
- **Review comments beside the code.** The pull request's (or merge request's) review comments show under the lines they were left on, in the diff beside the list, with who wrote them, when, the replies, and whether they're resolved or outdated. Resolved threads start folded; click a thread's heading to fold or unfold it. A GitHub comment remembers its line's text, so it follows that line when later commits move it. Comments on lines that the versions you're comparing don't have (an old side that isn't showing, a line that has since changed) are listed above the diff instead. Files with comments show a count in the list. `M` (or the button above the diff) hides and shows them, and `historySlider.showReviewComments` turns them off.
- **Viewed files stay in step with GitHub.** When you're signed in (below) and the pull request is open, marking a file as viewed in History Slider ticks its **Viewed** box on GitHub, and the other way around: files you've viewed in the browser are marked when the branch view looks up the pull request. GitHub counts a file as viewed until the pull request changes it again, so History Slider only takes those it can tell are the version you'd see. `historySlider.syncViewedWithGitHub` turns this off. GitLab has no such box, so there what you've viewed stays in VS Code.
- **Review the pull request without leaving VS Code.** Write comments, reply, resolve conversations and approve or request changes from the branch view; see [Writing a review](#writing-a-review) below.
- **Right-click a file** for **Open in Pull Request** (straight to that file in the pull request's changes), **Open on GitHub** / **Open on GitLab** (the file as it is on the new side, or the old side for a deleted file), and **Copy Permalink**. The working copy and staged changes aren't on the remote, so their links use the branch's newest commit. If that commit isn't pushed yet, you're told the link won't work until it is.
- Public repositories need no sign-in to read. For private ones, to sync viewed files with GitHub, and to write reviews, run **History Slider: Sign In to GitHub for Pull Requests** (it uses the GitHub account VS Code signs in to; writing asks you to sign in if you haven't), or **History Slider: Set GitLab Access Token** with a token that has the `read_api` scope to read, or the `api` scope to also comment and approve (it's kept in VS Code's secret storage). Self-hosted GitLab works when its host name contains `gitlab` or is listed in `historySlider.gitlabHosts`; GitHub Enterprise Server hosts go in `historySlider.githubEnterpriseHosts`. Turn the lookup off with `historySlider.lookUpPullRequests`.

### Writing a review

Everything on GitHub's **Files changed** tab, or GitLab's **Changes** tab, can be done from the branch view.

- **Comment on a line.** A comment belongs to the pull request's newest commit, so the new handle has to be on it. The pull request button above the file's diff (or **Show the pull request's changes** in the Review panel) puts the handles on the pull request's changes: from where it branched off the branch it merges into, to its newest commit. Then hover a line and click the **+** in the gutter, or select several lines and click **+** (or right-click → **Add Review Comment**) to comment on all of them. On the old side, the old handle has to be on the pull request's base too, with the diff side by side.
- **Start a review, or comment straight away.** **Start a review** (Ctrl+Enter) keeps the comment as a **Pending** one in your review, shown under its line in yellow, where you can edit or delete it; **Add single comment** posts it now. Pending comments are kept in the workspace, so they survive closing the panel or reloading the window, until you submit or discard the review.
- **Suggest a change**: the button under the comment box puts the lines in a ```` ```suggestion ```` block for you to edit, which GitHub and GitLab both offer to apply.
- **Reply and resolve.** Every conversation has **Reply** and **Resolve** (or **Unresolve**) under it.
- **Submit the review** from the **Review** button beside the pull request in the title (or `Shift+R`). Write a summary, choose **Comment**, **Approve** or **Request changes**, and submit: the pending comments go with it. On GitLab, the comments are posted, the summary becomes a comment, and **Approve** approves the merge request; GitLab has no request for changes to send, but you can revoke your approval. **Discard pending** throws the pending comments away.
- **The Review panel also shows** how the pull request stands: each reviewer's latest verdict (approved, changes requested, or still asked for a review), GitLab's approvals still needed, the newest commit's checks (or pipeline) with links to the failing ones, and the description. The chip in the title shows the checks and the verdict too.
- If something can't be sent (you're signed out, the line isn't part of the pull request's diff, a GitLab token without the `api` scope), the box says why and keeps what you wrote.

## Settings

| Setting | Default | |
| --- | --- | --- |
| `historySlider.pageSize` | `50` | Commits loaded at a time (twice that, at least 100, in the branch view) |
| `historySlider.followRenames` | `true` | Follow history across renames (`git log --follow`) |
| `historySlider.firstParentOnly` | `false` | Only show first-parent commits, so each merged branch is one step |
| `historySlider.showStaged` | `true` | Add a **Staged** stop when the file has staged changes |
| `historySlider.maxFileSizeMB` | `5` | Revisions larger than this aren't loaded |
| `historySlider.renderSideBySide` | `true` | Side-by-side or inline diff (also a toolbar toggle) |
| `historySlider.ignoreTrimWhitespace` | `false` | Ignore leading/trailing whitespace (also a toolbar toggle) |
| `historySlider.hideUnchangedRegions` | `false` | Collapse unchanged regions (also a toolbar toggle) |
| `historySlider.wordWrap` | `false` | Wrap long lines (also a toolbar toggle) |
| `historySlider.contentChangesOnly` | `true` | Hide commits that only rename the file, change its mode or convert its line endings (also the **Content changes only** checkbox) |
| `historySlider.editWorkingCopy` | `true` | Edit the working copy in the diff (a file's, and the branch view's on the checked-out branch), with buttons to revert changes |
| `historySlider.showEditorTitleButton` | `true` | Show the button in the editor title bar |
| `historySlider.lookUpPullRequests` | `true` | Find the branch's pull request (GitHub) or merge request (GitLab) in the branch view |
| `historySlider.showReviewComments` | `true` | Show the pull request's review comments in the branch view's diff |
| `historySlider.syncViewedWithGitHub` | `true` | Keep files marked as viewed in step with the pull request's **Viewed** boxes on GitHub (needs sign-in) |
| `historySlider.gitlabHosts` | `[]` | Self-hosted GitLab hosts whose name doesn't contain `gitlab` |
| `historySlider.githubEnterpriseHosts` | `[]` | GitHub Enterprise Server hosts |

## Requirements

- VS Code 1.90 or newer
- `git` (the extension uses the same git that VS Code's built-in Git extension uses)

## Limitations

- Only the working copy can be edited in a file's diff, and only without language features (completion, go to definition...). Use **Open in VS Code diff editor** for those. In the branch view, only the checked-out branch's working copy can be edited.
- Syntax highlighting comes from the Monaco editor's built-in grammars. It follows your theme's editor and diff colors, but token colors can differ slightly from your editor's.
- Binary files, and revisions over `historySlider.maxFileSizeMB`, show a message instead of a diff.
- Merge commits are compared against their first parent.
- The branch view finds a branch's base from the other branches (local and remote) that share its history. When two branches have both moved on since they split, git can't tell which one was branched from the other; History Slider uses the branch's reflog (where it pointed when it was created) to tell, so a branch stacked on yours isn't mistaken for its base. If the reflog has expired or the branch was rebased, a wrong guess shows up as an extra level in the title, which you can step past. The repository's default branch (what `origin/HEAD` points at, or `main`/`master`) has no base and shows its history.
- Viewed files sync with GitHub only when you're signed in and the pull request is open. GitLab has no **Viewed** box to sync with.
- New review comments go on the pull request's newest commit (or its base, for the old side), so its newest commit has to be on the branch view's timeline: pull or fetch the branch first. GitHub only takes comments on lines that are part of the pull request's diff (changed lines and the few around them). A comment on several lines goes on its last line on GitLab. GitLab merge requests can't request changes from here, and GitHub doesn't let you approve or request changes on your own pull request.
- Staging a few selected lines out of a larger change follows the same rules as VS Code's diff editor, so a change whose old and new lines don't line up one for one may stage more of it than the lines you selected.

## Installing

Install **History Slider** from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=AndrewBenz.history-slider): search for it in the Extensions view, or run `code --install-extension AndrewBenz.history-slider`.

To try a build that isn't released yet, download the `.vsix` from the artifacts of a [Build workflow run](https://github.com/Andorbal/history-slider/actions/workflows/build.yml), then run `code --install-extension history-slider-<version>.vsix`. Builds between releases share a version number, and VS Code keeps running the old build until you reload the window. If a panel opened after installing says **History Slider was updated while this window was open**, reload the window.

To build it yourself:

```sh
npm install
npm run package          # creates history-slider-<version>.vsix
code --install-extension history-slider-<version>.vsix
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for development and testing.
