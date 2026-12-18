/** The box a review comment, reply or summary is written in, shown between the lines of the diff or under a conversation. */
import type { CommentTarget } from '../src/shared/branchProtocol';
import { escapeHtml } from './format';

export type ComposerTarget =
  /** A new comment on lines of the diff. `where` says which, e.g. "lines 3–5". */
  | { kind: 'new'; target: CommentTarget; where: string; suggestion?: string }
  | { kind: 'reply'; threadId: string }
  | { kind: 'edit'; draftId: string; body: string };

export interface ComposerHooks {
  /** The main button (or Ctrl+Enter): add to the review, reply, or save. `now` for "Add single comment". */
  submit(now: boolean): void;
  cancel(): void;
}

export function sameTarget(a: ComposerTarget | undefined, b: ComposerTarget | undefined): boolean {
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === 'reply') return a.threadId === (b as typeof a).threadId;
  if (a.kind === 'edit') return a.draftId === (b as typeof a).draftId;
  const t = (b as typeof a).target;
  return a.target.path === t.path && a.target.side === t.side && a.target.line === t.line && a.target.startLine === t.startLine;
}

/**
 * One box at a time. Its element stays the same while the diff around it is
 * redrawn, so what was typed survives (Monaco moves the element between
 * view zones; the zone's HTML doesn't include a textarea's value).
 */
export class Composer {
  readonly el: HTMLElement;
  target?: ComposerTarget;
  private readonly textarea: HTMLTextAreaElement;
  private readonly where: HTMLElement;
  private readonly error: HTMLElement;
  private readonly primary: HTMLButtonElement;
  private readonly secondary: HTMLButtonElement;
  private readonly suggest: HTMLButtonElement;
  private busy = false;

  constructor(private readonly hooks: ComposerHooks) {
    this.el = document.createElement('div');
    this.el.className = 'hs-composer';
    this.el.innerHTML = `
      <div class="hs-composer-where"></div>
      <textarea rows="3" spellcheck="true" aria-label="Comment"></textarea>
      <div class="hs-composer-error" role="alert" hidden></div>
      <div class="hs-composer-actions">
        <button class="link hs-composer-suggest" data-composer="suggest" title="Insert the lines as a suggested change, for the author to apply"><span class="hsi hsi-diff"></span> Suggest a change</button>
        <span class="hs-composer-hint muted">Markdown · Ctrl+Enter</span>
        <button data-composer="cancel">Cancel</button>
        <button class="secondary" data-composer="now"></button>
        <button class="primary" data-composer="primary"></button>
      </div>`;
    this.textarea = this.el.querySelector('textarea')!;
    this.where = this.el.querySelector('.hs-composer-where')!;
    this.error = this.el.querySelector('.hs-composer-error')!;
    this.primary = this.el.querySelector('[data-composer="primary"]')!;
    this.secondary = this.el.querySelector('[data-composer="now"]')!;
    this.suggest = this.el.querySelector('[data-composer="suggest"]')!;
    this.el.addEventListener('click', (e) => {
      const cmd = (e.target as HTMLElement).closest<HTMLElement>('[data-composer]')?.dataset.composer;
      if (!cmd) return;
      e.stopPropagation();
      if (this.busy) return;
      if (cmd === 'cancel') this.hooks.cancel();
      else if (cmd === 'primary') this.hooks.submit(false);
      else if (cmd === 'now') this.hooks.submit(true);
      else if (cmd === 'suggest') this.insertSuggestion();
    });
    // Keys typed here are the box's: keep them from Monaco's keybindings and the panel's shortcuts.
    for (const type of ['keydown', 'keyup', 'keypress'] as const) this.el.addEventListener(type, (e) => e.stopPropagation());
    this.textarea.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        if (!this.busy) this.hooks.submit(false);
      } else if (e.key === 'Escape' && !this.textarea.value.trim()) {
        e.preventDefault();
        this.hooks.cancel();
      }
    });
    this.textarea.addEventListener('input', () => this.autosize());
  }

  /** Opens the box for a target; what was typed is kept when it's the same one. */
  open(target: ComposerTarget, labels: { primary: string; secondary?: string }): void {
    const same = sameTarget(this.target, target);
    this.target = target;
    if (!same) {
      this.textarea.value = target.kind === 'edit' ? target.body : '';
      this.setError(undefined);
      this.setBusy(false);
    }
    this.where.textContent = target.kind === 'new' ? `Comment on ${target.where}` : target.kind === 'reply' ? 'Reply' : 'Edit pending comment';
    this.textarea.placeholder = target.kind === 'reply' ? 'Write a reply (Markdown)' : 'Leave a comment (Markdown)';
    this.primary.textContent = labels.primary;
    this.secondary.textContent = labels.secondary ?? '';
    this.secondary.hidden = !labels.secondary;
    this.suggest.hidden = !(target.kind === 'new' && target.suggestion !== undefined);
    this.autosize();
  }

  close(): void {
    this.stopCatching();
    this.target = undefined;
    this.textarea.value = '';
    this.setError(undefined);
    this.setBusy(false);
    this.el.remove();
  }

  text(): string {
    return this.textarea.value;
  }

  focus(): void {
    // Monaco attaches a new zone on a later frame: try until the box is in the page. Whatever is
    // typed meanwhile goes into the box, not to the panel's shortcuts.
    this.stopCatching();
    let buffered = '';
    const catcher = (e: KeyboardEvent) => {
      if (e.target === this.textarea || e.ctrlKey || e.metaKey || e.altKey || e.key.length !== 1) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      buffered += e.key;
    };
    window.addEventListener('keydown', catcher, true);
    this.catcher = catcher;
    let tries = 0;
    const attempt = () => {
      if (this.catcher !== catcher) return;
      if (!this.target) return this.stopCatching();
      if (this.textarea.isConnected && this.textarea.offsetParent) this.textarea.focus({ preventScroll: true });
      if (document.activeElement !== this.textarea && ++tries < 20) {
        requestAnimationFrame(attempt);
        return;
      }
      this.stopCatching();
      if (buffered) {
        const ta = this.textarea;
        const at = ta.selectionStart ?? ta.value.length;
        ta.value = ta.value.slice(0, at) + buffered + ta.value.slice(ta.selectionEnd ?? at);
        ta.setSelectionRange(at + buffered.length, at + buffered.length);
        this.autosize();
      }
    };
    requestAnimationFrame(attempt);
  }

  private catcher?: (e: KeyboardEvent) => void;

  private stopCatching(): void {
    if (this.catcher) window.removeEventListener('keydown', this.catcher, true);
    this.catcher = undefined;
  }

  hasFocus(): boolean {
    return document.activeElement === this.textarea;
  }

  setBusy(busy: boolean): void {
    this.busy = busy;
    this.el.classList.toggle('busy', busy);
    this.textarea.readOnly = busy;
    for (const b of this.el.querySelectorAll('button')) b.disabled = busy;
  }

  setError(message: string | undefined): void {
    this.error.hidden = !message;
    this.error.innerHTML = message ? `<span class="hsi hsi-error"></span> ${escapeHtml(message)}` : '';
  }

  private insertSuggestion(): void {
    const t = this.target;
    if (t?.kind !== 'new' || t.suggestion === undefined) return;
    const block = `\`\`\`suggestion\n${t.suggestion}\n\`\`\`\n`;
    const ta = this.textarea;
    const at = ta.selectionStart ?? ta.value.length;
    const before = ta.value.slice(0, at);
    const sep = before && !before.endsWith('\n') ? '\n' : '';
    ta.value = `${before}${sep}${block}${ta.value.slice(ta.selectionEnd ?? at)}`;
    const caret = before.length + sep.length + block.length;
    ta.setSelectionRange(caret, caret);
    ta.focus();
    this.autosize();
  }

  private autosize(): void {
    const ta = this.textarea;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(320, Math.max(60, ta.scrollHeight + 2))}px`;
  }
}
