import * as monaco from 'monaco-editor/editor/editor.api';
import { StandaloneServices } from 'monaco-editor/editor/standalone/browser/standaloneServices';
import { MenuId, MenuRegistry } from 'monaco-editor/platform/actions/common/actions';
import { ContextKeyExpr, IContextKeyService } from 'monaco-editor/platform/contextkey/common/contextkey';
import type { ContentResult, DiffOptions, LineRange, TextEdit } from '../src/shared/protocol';
import { applyTheme, editorFont, onThemeChange } from './theme';

export interface Side {
  id: string;
  result: ContentResult;
}

export interface DiffStats {
  added: number;
  removed: number;
  changes: number;
}

/** 'first' reveals the first change; a number reveals that line of the new side. */
export type Reveal = 'first' | number;

export interface DiffHooks {
  /** The user edited the new side (only possible while it is editable). */
  onEdit?(edits: TextEdit[]): void;
  /** Ctrl+S / Cmd+S in the diff. */
  onSave?(): void;
  /** Stage (or unstage) the changes on these lines of the new side (see `setStaging`). */
  onStage?(unstage: boolean, ranges: LineRange[]): void;
  /** Write a review comment on these lines of one side (see `setCommenting`). */
  onComment?(side: 'old' | 'new', start: number, end: number): void;
}

/** Which sides' lines can take a review comment. */
export interface CommentSides {
  old: boolean;
  new: boolean;
}

/** What the new side's changes can do in git: be staged (working copy), unstaged (staged version), or neither. */
export type StageMode = 'stage' | 'unstage' | undefined;

/** Something shown between the lines of one side, e.g. a review comment. */
export interface Zone {
  side: 'old' | 'new';
  /** The line it goes below (0 for above the first line). */
  afterLine: number;
  node: HTMLElement;
}

/** A webview has one diff view; the gutter's Stage / Unstage buttons go to it. */
let activeView: DiffView | undefined;
let stageModeKey: { set(value: string): void } | undefined;
let commentKeys: { old?: { set(value: boolean): void }; new?: { set(value: boolean): void } } = {};

interface GutterArg {
  mapping?: { modified?: { startLineNumber: number; endLineNumberExclusive: number } };
}

/**
 * Adds Stage / Unstage to the diff editor's gutter toolbar (beside Revert),
 * the way VS Code shows them for a file's unstaged and staged changes. They
 * show when the context key historySlider.stageMode says which applies.
 */
function registerStaging(): void {
  if (stageModeKey) return;
  try {
    stageModeKey = StandaloneServices.get<{ createKey(key: string, value: string): { set(value: string): void } }>(IContextKeyService).createKey(
      'historySlider.stageMode',
      '',
    );
    for (const [mode, title, selectionTitle, icon] of [
      ['stage', 'Stage Block', 'Stage Selection', 'add'],
      ['unstage', 'Unstage Block', 'Unstage Selection', 'remove'],
    ] as const) {
      const id = `historySlider.${mode}Block`;
      monaco.editor.registerCommand(id, (_accessor, arg?: GutterArg) => {
        const m = arg?.mapping?.modified;
        // An empty range is a deletion just above that line.
        if (m) activeView?.stage(mode === 'unstage', [{ start: m.startLineNumber, end: Math.max(m.startLineNumber, m.endLineNumberExclusive - 1) }]);
        else activeView?.stageSelection(mode === 'unstage');
      });
      const when = ContextKeyExpr.deserialize(`historySlider.stageMode == '${mode}'`);
      MenuRegistry.appendMenuItem(MenuId.DiffEditorHunkToolbar, { command: { id, title, icon: { id: icon } }, when, order: 6, group: 'primary' });
      MenuRegistry.appendMenuItem(MenuId.DiffEditorSelectionToolbar, { command: { id, title: selectionTitle, icon: { id: icon } }, when, order: 6, group: 'primary' });
    }
  } catch (err) {
    // Monaco's internals moved: the toolbar and context menu still stage.
    console.warn('History Slider: no Stage buttons in the diff gutter', err);
  }
}

/** Context keys saying which side of the diff can take a review comment, for the context menu. */
function registerCommentKeys(): void {
  if (commentKeys.old) return;
  try {
    const service = StandaloneServices.get<{ createKey(key: string, value: boolean): { set(value: boolean): void } }>(IContextKeyService);
    commentKeys = { old: service.createKey('historySlider.commentOld', false), new: service.createKey('historySlider.commentNew', false) };
  } catch (err) {
    console.warn('History Slider: no Add Review Comment in the diff’s context menu', err);
  }
}

const MAX_MODELS = 24;

function diffOptions(o: DiffOptions): monaco.editor.IDiffEditorOptions {
  return {
    renderSideBySide: o.renderSideBySide,
    ignoreTrimWhitespace: o.ignoreTrimWhitespace,
    hideUnchangedRegions: {
      enabled: o.hideUnchangedRegions,
      contextLineCount: 3,
      minimumLineCount: 3,
      revealLineCount: 20,
    },
    wordWrap: o.wordWrap ? 'on' : 'off',
    diffWordWrap: o.wordWrap ? 'on' : 'off',
  };
}

function problemOf(r: ContentResult): string | undefined {
  if (r.binary) return 'This revision is a binary file, so there is no text diff to show.';
  if (r.tooLarge) return 'This revision is larger than the historySlider.maxFileSizeMB setting allows.';
  if (r.error) return `Could not load this revision: ${r.error}`;
  if (r.text === undefined) return 'This revision has no content.';
  return undefined;
}

/** Wraps Monaco's diff editor: caches one model per revision and keeps the scroll position while models swap. */
export class DiffView {
  readonly editor: monaco.editor.IStandaloneDiffEditor;
  private readonly models = new Map<string, monaco.editor.ITextModel>();
  private readonly empty: [monaco.editor.ITextModel, monaco.editor.ITextModel];
  private pending?: { old: Side; new: Side; reveal?: Reveal; editable: boolean };
  /** The new side can be typed in. */
  private editable = false;
  /** Set while the text changes for reasons other than typing (new revisions, live updates). */
  private applying = 0;
  private frame = 0;
  private generation = 0;
  private afterDiff?: { viewState?: monaco.editor.ICodeEditorViewState | null; reveal?: Reveal };
  private language = 'plaintext';
  private fileName = 'file';
  private stageMode: StageMode;
  private zones: Zone[] = [];
  private zoneIds: { editor: monaco.editor.ICodeEditor; id: string; observer: ResizeObserver; holder: HTMLElement }[] = [];
  /** What the zones in place show, so the same ones aren't rebuilt on every update (e.g. while typing). */
  private placedKey = '';
  private commenting: CommentSides = { old: false, new: false };
  /** The + shown in the gutter of the line under the mouse, on each side. */
  private readonly hoverGlyph: Record<'old' | 'new', monaco.editor.IEditorDecorationsCollection>;

  constructor(
    host: HTMLElement,
    private readonly overlay: HTMLElement,
    options: DiffOptions,
    private readonly onStats: (stats: DiffStats | undefined) => void,
    private readonly hooks: DiffHooks = {},
  ) {
    applyTheme(monaco);
    this.editor = monaco.editor.createDiffEditor(host, {
      ...diffOptions(options),
      ...editorFont(),
      readOnly: true,
      domReadOnly: true,
      originalEditable: false,
      automaticLayout: true,
      useInlineViewWhenSpaceIsLimited: true,
      renderSideBySideInlineBreakpoint: 600,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      renderOverviewRuler: true,
      renderMarginRevertIcon: false,
      renderIndicators: true,
      enableSplitViewResizing: true,
      diffAlgorithm: 'advanced',
      maxComputationTime: 5000,
      maxFileSize: 100,
      experimental: { showMoves: true },
      fixedOverflowWidgets: true,
      padding: { top: 4 },
    });
    this.empty = [monaco.editor.createModel(''), monaco.editor.createModel('')];
    this.editor.onDidUpdateDiff(() => this.onDiffUpdated());
    const modifiedEditor = this.editor.getModifiedEditor();
    modifiedEditor.onDidChangeModelContent((e) => {
      if (this.applying || !this.editable || e.isFlush) return;
      // Monaco orders the changes from the end of the document, so every range
      // refers to the text before the event and they can be applied together.
      this.hooks.onEdit?.(
        e.changes.map((c) => ({
          startLine: c.range.startLineNumber,
          startColumn: c.range.startColumn,
          endLine: c.range.endLineNumber,
          endColumn: c.range.endColumn,
          text: c.text,
        })),
      );
    });
    modifiedEditor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => this.hooks.onSave?.());
    activeView = this;
    registerStaging();
    registerCommentKeys();
    this.hoverGlyph = { old: this.editor.getOriginalEditor().createDecorationsCollection(), new: modifiedEditor.createDecorationsCollection() };
    for (const side of ['old', 'new'] as const) this.setupCommenting(side);
    for (const [mode, label, key] of [
      ['stage', 'Stage Selected Ranges', monaco.KeyCode.KeyS],
      ['unstage', 'Unstage Selected Ranges', monaco.KeyCode.KeyN],
    ] as const) {
      modifiedEditor.addAction({
        id: `historySlider.${mode}SelectedRanges`,
        label,
        precondition: `historySlider.stageMode == '${mode}'`,
        contextMenuGroupId: '1_modification',
        contextMenuOrder: 0,
        // VS Code's own keys for these: Ctrl+K Ctrl+Alt+S / Ctrl+K Ctrl+N.
        keybindings: [monaco.KeyMod.chord(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyK, monaco.KeyMod.CtrlCmd | (mode === 'stage' ? monaco.KeyMod.Alt : 0) | key)],
        run: () => this.stageSelection(mode === 'unstage'),
      });
    }
    onThemeChange(() => {
      applyTheme(monaco);
      this.editor.updateOptions(editorFont());
    });
  }

  setFile(fileName: string, language: string): void {
    this.fileName = fileName.replace(/[^\w.-]/g, '_') || 'file';
    if (language === this.language) return;
    this.language = language;
    for (const m of this.models.values()) monaco.editor.setModelLanguage(m, language);
  }

  setOptions(options: DiffOptions): void {
    this.editor.updateOptions(diffOptions(options));
  }

  /**
   * Shows a diff. Coalesced to one update per animation frame so dragging stays
   * smooth. `editable` lets the user type in the new side (and revert changes).
   */
  show(oldSide: Side, newSide: Side, reveal?: Reveal, editable = false): void {
    this.pending = { old: oldSide, new: newSide, reveal: reveal ?? this.pending?.reveal, editable };
    if (!this.frame) {
      this.frame = requestAnimationFrame(() => {
        this.frame = 0;
        this.apply();
      });
    }
  }

  /** Updates a cached revision's text in place (used for the live working copy). */
  updateText(id: string, text: string): void {
    const model = this.models.get(id);
    if (model) this.replace(model, text);
  }

  /** The text a cached revision has now, including anything typed into it. */
  textOf(id: string): string | undefined {
    return this.models.get(id)?.getValue();
  }

  isEditable(): boolean {
    return this.editable;
  }

  /** Whether the new side's changes can be staged or unstaged from the diff (gutter buttons and context menu). */
  setStaging(mode: StageMode): void {
    this.stageMode = mode;
    stageModeKey?.set(mode ?? '');
  }

  stage(unstage: boolean, ranges: LineRange[]): void {
    if (this.stageMode === (unstage ? 'unstage' : 'stage')) this.hooks.onStage?.(unstage, ranges);
  }

  /** Stages (or unstages) the changes on the selected lines, or on the cursor's line. */
  stageSelection(unstage: boolean): void {
    const selections = this.editor.getModifiedEditor().getSelections() ?? [];
    const ranges = selections.map((s) => ({
      start: s.startLineNumber,
      // A selection ending at the start of a line doesn't include that line.
      end: s.endColumn === 1 && s.endLineNumber > s.startLineNumber ? s.endLineNumber - 1 : s.endLineNumber,
    }));
    if (ranges.length) this.stage(unstage, ranges);
  }

  /**
   * Lets the lines of each side take review comments: a + in the gutter of the
   * line under the mouse (for the selected lines when it is among them), and
   * Add Review Comment in the context menu.
   */
  setCommenting(sides: CommentSides): void {
    if (sides.old === this.commenting.old && sides.new === this.commenting.new) return;
    this.commenting = { ...sides };
    for (const side of ['old', 'new'] as const) {
      this.sideEditor(side).updateOptions({ glyphMargin: sides[side] });
      if (!sides[side]) this.hoverGlyph[side].clear();
      commentKeys[side]?.set(sides[side]);
    }
  }

  /** Which sides can take review comments now. */
  commentingSides(): CommentSides {
    return { ...this.commenting };
  }

  /** The text of a line of one side, without its line ending. */
  lineText(side: 'old' | 'new', line: number): string | undefined {
    const model = this.sideEditor(side).getModel();
    return model && line >= 1 && line <= model.getLineCount() ? model.getLineContent(line) : undefined;
  }

  /** Lines `start` to `end` of one side, joined. */
  linesText(side: 'old' | 'new', start: number, end: number): string | undefined {
    const model = this.sideEditor(side).getModel();
    if (!model || start < 1 || end > model.getLineCount()) return undefined;
    return model.getValueInRange(new monaco.Range(start, 1, end, model.getLineMaxColumn(end)));
  }

  /** Scrolls a line of one side into the middle of the view. */
  revealLine(side: 'old' | 'new', line: number): void {
    const editor = this.sideEditor(side);
    const n = Math.min(Math.max(1, line), editor.getModel()?.getLineCount() ?? 1);
    editor.revealLineInCenter(n);
  }

  private sideEditor(side: 'old' | 'new'): monaco.editor.IStandaloneCodeEditor {
    return side === 'old' ? this.editor.getOriginalEditor() : this.editor.getModifiedEditor();
  }

  /** The lines a comment started from `line` covers: the selection, when the line is in it. */
  private commentRange(side: 'old' | 'new', line?: number): [number, number] | undefined {
    const sel = this.sideEditor(side).getSelection();
    if (sel && !sel.isEmpty()) {
      const end = sel.endColumn === 1 && sel.endLineNumber > sel.startLineNumber ? sel.endLineNumber - 1 : sel.endLineNumber;
      if (line === undefined || (line >= sel.startLineNumber && line <= end)) return [sel.startLineNumber, end];
    }
    return line === undefined ? (sel ? [sel.positionLineNumber, sel.positionLineNumber] : undefined) : [line, line];
  }

  private setupCommenting(side: 'old' | 'new'): void {
    const editor = this.sideEditor(side);
    const Target = monaco.editor.MouseTargetType;
    editor.onMouseMove((e) => {
      const line = e.target.position?.lineNumber;
      if (!this.commenting[side] || !line || e.target.type === Target.CONTENT_VIEW_ZONE || e.target.type === Target.GUTTER_VIEW_ZONE) {
        this.hoverGlyph[side].clear();
        return;
      }
      const [start, end] = this.commentRange(side, line)!;
      this.hoverGlyph[side].set([
        {
          range: new monaco.Range(line, 1, line, 1),
          options: { glyphMarginClassName: 'hs-comment-glyph hsi hsi-add', glyphMarginHoverMessage: { value: start === end ? 'Add a review comment' : `Add a review comment on lines ${start}–${end}` } },
        },
      ]);
    });
    editor.onMouseLeave(() => this.hoverGlyph[side].clear());
    editor.onMouseDown((e) => {
      const line = e.target.position?.lineNumber;
      if (!this.commenting[side] || !line || e.target.type !== Target.GUTTER_GLYPH_MARGIN) return;
      const range = this.commentRange(side, line)!;
      this.hooks.onComment?.(side, range[0], range[1]);
    });
    editor.addAction({
      id: `historySlider.addReviewComment.${side}`,
      label: 'Add Review Comment',
      precondition: side === 'old' ? 'historySlider.commentOld' : 'historySlider.commentNew',
      contextMenuGroupId: '1_modification',
      contextMenuOrder: 1,
      run: () => {
        const range = this.commentRange(side);
        if (range && this.commenting[side]) this.hooks.onComment?.(side, range[0], range[1]);
      },
    });
  }

  /**
   * Shows nodes between lines (review comments), replacing those shown before.
   * They're placed again whenever the models change.
   */
  setZones(zones: Zone[]): void {
    this.zones = zones;
    if (!this.pending) this.placeZones();
  }

  private clearZones(): void {
    for (const z of this.zoneIds) {
      z.observer.disconnect();
      z.editor.changeViewZones((a) => a.removeZone(z.id));
    }
    this.zoneIds = [];
    this.placedKey = '';
  }

  private placeZones(): void {
    const model = this.editor.getModel();
    const key = this.zones.map((z) => `${z.side}:${z.afterLine}:${z.node.innerHTML}`).join('\0');
    if (key === this.placedKey && this.zoneIds.length === this.zones.length) {
      // The same zones, perhaps drawn again: show the new nodes (something may have moved into them, like a reply box).
      this.zones.forEach((zone, i) => {
        const z = this.zoneIds[i];
        if (z.holder.firstElementChild === zone.node) return;
        z.holder.replaceChildren(zone.node);
        z.observer.disconnect();
        z.observer.observe(zone.node);
      });
      return;
    }
    this.clearZones();
    if (!model || model.modified === this.empty[1]) return;
    this.placedKey = key;
    for (const zone of this.zones) {
      const editor = zone.side === 'old' ? this.editor.getOriginalEditor() : this.editor.getModifiedEditor();
      const lines = editor.getModel()?.getLineCount() ?? 0;
      const holder = document.createElement('div');
      holder.className = 'hs-zone';
      holder.appendChild(zone.node);
      // Monaco captures the pointer on mouse down, which would send the click
      // to its own element: keep it out, so links, buttons and text selection work.
      for (const type of ['pointerdown', 'mousedown'] as const) holder.addEventListener(type, (e) => e.stopPropagation());
      const spec: monaco.editor.IViewZone = {
        afterLineNumber: Math.min(Math.max(0, zone.afterLine), lines),
        heightInPx: 40,
        domNode: holder,
        // Let clicks reach the comment's links and buttons.
        suppressMouseDown: true,
      };
      let id = '';
      editor.changeViewZones((a) => (id = a.addZone(spec)));
      // The node's height depends on the editor's width: follow it.
      const observer = new ResizeObserver(() => {
        const node = holder.firstElementChild;
        const height = node ? Math.ceil(node.getBoundingClientRect().height) + 8 : 0;
        if (height > 8 && height !== spec.heightInPx) {
          spec.heightInPx = height;
          editor.changeViewZones((a) => a.layoutZone(id));
        }
      });
      observer.observe(zone.node);
      this.zoneIds.push({ editor, id, observer, holder });
    }
  }

  /** Makes the new side the same as the old side, as one edit the user can undo. */
  revertAll(): boolean {
    const model = this.editor.getModel();
    if (!this.editable || !model) return false;
    const editor = this.editor.getModifiedEditor();
    const text = model.original.getValue();
    if (text === model.modified.getValue()) return false;
    editor.pushUndoStop();
    editor.executeEdits('historySlider.revertAll', [{ range: model.modified.getFullModelRange(), text }]);
    editor.pushUndoStop();
    return true;
  }

  private setEditable(editable: boolean): void {
    if (editable === this.editable) return;
    this.editable = editable;
    this.editor.updateOptions({ readOnly: !editable, domReadOnly: !editable });
  }

  private replace(model: monaco.editor.ITextModel, text: string): void {
    this.applying++;
    try {
      replaceText(model, text);
    } finally {
      this.applying--;
    }
  }

  /** Drops every cached model, e.g. before showing a different file. */
  clear(): void {
    this.pending = undefined;
    this.afterDiff = undefined;
    this.zones = [];
    this.clearZones();
    this.setEditable(false);
    this.editor.setModel({ original: this.empty[0], modified: this.empty[1] });
    for (const m of this.models.values()) disposeLater(m);
    this.models.clear();
  }

  /** Drops cached models for revisions whose content can change. */
  forget(id: string): void {
    const model = this.models.get(id);
    const current = this.editor.getModel();
    if (!model || current?.original === model || current?.modified === model) return;
    disposeLater(model);
    this.models.delete(id);
  }

  goToChange(direction: 1 | -1): boolean {
    const changes = this.editor.getLineChanges();
    if (!changes?.length) return false;
    const editor = this.editor.getModifiedEditor();
    const current = editor.getPosition()?.lineNumber ?? 0;
    const starts = changes.map((c) => Math.max(1, c.modifiedStartLineNumber));
    const target =
      direction > 0
        ? (starts.find((s) => s > current) ?? starts[0])
        : ([...starts].reverse().find((s) => s < current) ?? starts[starts.length - 1]);
    editor.setPosition({ lineNumber: target, column: 1 });
    editor.revealLineInCenter(target, monaco.editor.ScrollType.Smooth);
    return true;
  }

  /** 1-based line at the top of the new side's viewport. */
  visibleLine(): number {
    return this.editor.getModifiedEditor().getVisibleRanges()[0]?.startLineNumber ?? 1;
  }

  focus(): void {
    this.editor.getModifiedEditor().focus();
  }

  private apply(): void {
    const p = this.pending;
    this.pending = undefined;
    if (!p) return;
    const problem = problemOf(p.old.result) ?? problemOf(p.new.result);
    if (problem) {
      this.overlay.textContent = problem;
      this.overlay.hidden = false;
      this.setEditable(false);
      this.clearZones();
      this.editor.setModel({ original: this.empty[0], modified: this.empty[1] });
      this.onStats(undefined);
      return;
    }
    this.overlay.hidden = true;
    // Monaco needs two distinct models, so the same revision on both sides gets a twin.
    const originalKey = p.old.id === p.new.id ? `${p.old.id}#twin` : p.old.id;
    const original = this.model(originalKey, p.old.result.text!);
    const modified = this.model(p.new.id, p.new.result.text!);
    // The same revision on both sides has nothing to revert to.
    this.setEditable(p.editable && p.old.id !== p.new.id);
    const current = this.editor.getModel();
    if (current?.original === original && current.modified === modified) {
      this.placeZones();
      if (p.reveal) this.reveal(p.reveal);
      // Nothing to recompute unless the text changed (then onDidUpdateDiff follows), so
      // report the current result straight away.
      this.emitStats();
      return;
    }
    const editor = this.editor.getModifiedEditor();
    const hadModel = !!current && current.modified !== this.empty[1];
    const viewState = hadModel ? editor.saveViewState() : null;
    this.clearZones();
    this.editor.setModel({ original, modified });
    this.placeZones();
    if (viewState) editor.restoreViewState(viewState);
    // Restore again once the diff (and its padding for removed lines) is in place.
    this.afterDiff = { viewState, reveal: p.reveal };
    this.evict(new Set([original, modified]));
  }

  private onDiffUpdated(): void {
    const after = this.afterDiff;
    this.afterDiff = undefined;
    if (after?.viewState) this.editor.getModifiedEditor().restoreViewState(after.viewState);
    if (after?.reveal) this.reveal(after.reveal);
    this.emitStats();
  }

  private emitStats(): void {
    const model = this.editor.getModel();
    if (!model || model.modified === this.empty[1]) return;
    const changes = this.editor.getLineChanges();
    if (!changes) {
      this.onStats(undefined);
      return;
    }
    let added = 0;
    let removed = 0;
    for (const c of changes) {
      if (c.originalEndLineNumber > 0) removed += c.originalEndLineNumber - c.originalStartLineNumber + 1;
      if (c.modifiedEndLineNumber > 0) added += c.modifiedEndLineNumber - c.modifiedStartLineNumber + 1;
    }
    this.onStats({ added, removed, changes: changes.length });
  }

  private reveal(reveal: Reveal): void {
    const editor = this.editor.getModifiedEditor();
    if (reveal === 'first') {
      const first = this.editor.getLineChanges()?.[0];
      if (!first) return;
      const line = Math.max(1, first.modifiedStartLineNumber);
      editor.setPosition({ lineNumber: line, column: 1 });
      editor.revealLineInCenterIfOutsideViewport(line);
    } else {
      const line = Math.min(Math.max(1, reveal), editor.getModel()?.getLineCount() ?? 1);
      editor.setPosition({ lineNumber: line, column: 1 });
      editor.revealLineInCenter(line);
    }
  }

  private model(key: string, text: string): monaco.editor.ITextModel {
    const existing = this.models.get(key);
    if (existing) {
      // Revisions starting with "::" (working copy, staged) can change; commits never do.
      if (key.startsWith('::')) this.replace(existing, text);
      this.models.delete(key);
      this.models.set(key, existing);
      return existing;
    }
    const uri = monaco.Uri.from({
      scheme: 'history-slider',
      path: `/${++this.generation}/${this.fileName}`,
    });
    const model = monaco.editor.createModel(text, this.language, uri);
    this.models.set(key, model);
    return model;
  }

  private evict(keep: Set<monaco.editor.ITextModel>): void {
    for (const [key, model] of this.models) {
      if (this.models.size <= MAX_MODELS) break;
      if (keep.has(model)) continue;
      disposeLater(model);
      this.models.delete(key);
    }
  }
}

/**
 * Disposes a model that is no longer shown, after a moment: the diff worker
 * may still be comparing it, and fails ("no diff result available") if it
 * disappears mid-way.
 */
function disposeLater(model: monaco.editor.ITextModel): void {
  setTimeout(() => model.dispose(), 3000);
}

/** Replaces a model's text with a single minimal edit so cursor and scroll position survive. */
export function replaceText(model: monaco.editor.ITextModel, text: string): void {
  const current = model.getValue();
  if (current === text) return;
  let start = 0;
  const max = Math.min(current.length, text.length);
  while (start < max && current.charCodeAt(start) === text.charCodeAt(start)) start++;
  let end = 0;
  while (
    end < max - start &&
    current.charCodeAt(current.length - 1 - end) === text.charCodeAt(text.length - 1 - end)
  ) {
    end++;
  }
  // Never split a surrogate pair or a CRLF.
  const splits = (s: string, i: number) =>
    i > 0 && i < s.length && ((s.charCodeAt(i - 1) & 0xfc00) === 0xd800 || (s[i - 1] === '\r' && s[i] === '\n'));
  while (start > 0 && (splits(current, start) || splits(text, start))) start--;
  while (end > 0 && (splits(current, current.length - end) || splits(text, text.length - end))) end--;
  const from = model.getPositionAt(start);
  const to = model.getPositionAt(current.length - end);
  model.applyEdits([
    {
      range: new monaco.Range(from.lineNumber, from.column, to.lineNumber, to.column),
      text: text.slice(start, text.length - end),
    },
  ]);
}
