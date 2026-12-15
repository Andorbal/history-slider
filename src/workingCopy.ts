/**
 * Editing and staging files' working copies from a panel, shared by the file
 * and branch views. Edits go to VS Code's documents (unsaved until saved, and
 * undoable); staging writes to git's index directly.
 */
import * as path from 'path';
import * as vscode from 'vscode';
import type { LineRange, TextEdit } from './shared/protocol';
import { stageChanges, unstageChanges } from './staging';

/** The document VS Code has open for a file, if any. */
export function openDocument(uri: vscode.Uri): vscode.TextDocument | undefined {
  const key = uri.toString();
  return vscode.workspace.textDocuments.find((d) => d.uri.toString() === key);
}

/**
 * Applies a panel's edits to documents one at a time, in order. Edits are
 * numbered by the panel, so content read afterwards can say which edits it includes.
 */
export class EditQueue {
  private queue: Promise<void> = Promise.resolve();
  private applied = 0;

  /**
   * Applies edits to `uri`'s document. `onError` runs if they can't be (the
   * panel should reload the text), or straight away when `refuse` is set
   * (editing was turned off after the panel allowed it).
   */
  push(uri: vscode.Uri, seq: number, edits: TextEdit[], onError: () => void, refuse = false): void {
    this.queue = this.queue.then(async () => {
      try {
        if (refuse) throw new Error('editing the working copy is turned off (historySlider.editWorkingCopy).');
        const doc = openDocument(uri) ?? (await vscode.workspace.openTextDocument(uri));
        const edit = new vscode.WorkspaceEdit();
        for (const e of edits) {
          const range = new vscode.Range(e.startLine - 1, e.startColumn - 1, e.endLine - 1, e.endColumn - 1);
          edit.replace(doc.uri, doc.validateRange(range), e.text);
        }
        if (!(await vscode.workspace.applyEdit(edit))) throw new Error('VS Code did not apply the edit.');
      } catch (err) {
        void vscode.window.showErrorMessage(`History Slider: could not edit ${path.basename(uri.fsPath)}: ${(err as Error).message}`);
        onError();
      } finally {
        this.applied = Math.max(this.applied, seq);
      }
    });
  }

  /** Waits for every edit sent so far, and returns the number of the last one. */
  async settled(): Promise<number> {
    await this.queue;
    return this.applied;
  }

  async save(uri: vscode.Uri): Promise<void> {
    await this.queue;
    await openDocument(uri)?.save();
  }
}

export interface StageRequest {
  git: string;
  root: string;
  /** Repo-relative path with forward slashes. */
  file: string;
  unstage?: boolean;
  /** Lines of the new side (working copy, or the staged version when unstaging); the whole file when left out. */
  ranges?: LineRange[];
}

/**
 * Stages or unstages a file's changes, from the text in VS Code when the file
 * has unsaved changes (the way VS Code's own Stage Selected Ranges does).
 * Reports the result in the status bar.
 */
export async function stageWorkingCopy(r: StageRequest, edits?: EditQueue): Promise<void> {
  await edits?.settled();
  const uri = vscode.Uri.file(path.join(r.root, ...r.file.split('/')));
  const doc = openDocument(uri);
  const name = path.basename(r.file);
  const count = r.unstage
    ? await unstageChanges({ git: r.git, root: r.root, file: r.file, ranges: r.ranges })
    : await stageChanges({
        git: r.git,
        root: r.root,
        file: r.file,
        ranges: r.ranges,
        working: doc?.isDirty ? Buffer.from(doc.getText(), 'utf8') : undefined,
      });
  const what = r.ranges ? (count === 1 ? '1 change' : `${count} changes`) : 'all changes';
  if (!count) {
    vscode.window.setStatusBarMessage(`History Slider: nothing to ${r.unstage ? 'unstage' : 'stage'}${r.ranges ? ' on those lines' : ''} in ${name}`, 4000);
    return;
  }
  vscode.window.setStatusBarMessage(`$(check) ${r.unstage ? 'Unstaged' : 'Staged'} ${what} in ${name}`, 4000);
}
