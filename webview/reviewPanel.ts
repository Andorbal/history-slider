/**
 * The branch view's Review panel: the pull request's (or merge request's)
 * reviewers, checks and description, the comments of the review being
 * written, and submitting it with a verdict.
 */
import type { ChecksSummary, DraftComment, PullRequestInfo, ReviewerState, ReviewEvent, ReviewStatus } from '../src/shared/branchProtocol';
import { commentHtml } from './comments';
import { escapeHtml, plural } from './format';

export interface ReviewPanelHooks {
  submit(event: ReviewEvent, body: string): void;
  discard(): void;
  unapprove(): void;
  /** Open the file of a pending comment at its line. */
  showDraft(id: string): void;
  deleteDraft(id: string): void;
  /** Put the handles on the pull request's base and head. */
  showChanges(): void;
  openUrl(url: string): void;
  close(): void;
}

const CHECK_ICON: Record<ChecksSummary['state'] | 'skipped', string> = {
  success: 'hsi-pass-filled',
  failure: 'hsi-error',
  pending: 'hsi-circle-filled',
  skipped: 'hsi-circle-slash',
};

const REVIEWER: Record<ReviewerState['state'], { icon: string; text: string }> = {
  approved: { icon: 'hsi-check', text: 'approved' },
  changesRequested: { icon: 'hsi-request-changes', text: 'requested changes' },
  commented: { icon: 'hsi-comment', text: 'commented' },
  dismissed: { icon: 'hsi-circle-slash', text: 'review dismissed' },
  requested: { icon: 'hsi-circle-large-outline', text: 'review requested' },
};

/** The checks in a word, e.g. for the pull request chip's tooltip. */
export function checksText(c: ChecksSummary): string {
  const failed = c.runs.filter((r) => r.state === 'failure').length;
  const pending = c.runs.filter((r) => r.state === 'pending').length;
  if (c.state === 'failure') return `${plural(failed, 'check')} failing`;
  if (c.state === 'pending') return `${plural(pending, 'check')} running`;
  return c.runs.length === 1 ? 'Check passed' : `All ${c.runs.length.toLocaleString()} checks passed`;
}

export function checksIconHtml(c: ChecksSummary | undefined, extraClass = ''): string {
  return c ? `<span class="hsi ${CHECK_ICON[c.state]} checks-${c.state}${extraClass ? ` ${extraClass}` : ''}"></span>` : '';
}

/** Approved, changes requested or neither, from the reviewers' verdicts. */
export function reviewVerdict(s: ReviewStatus | undefined): 'approved' | 'changesRequested' | undefined {
  if (!s) return undefined;
  if (s.reviewers.some((r) => r.state === 'changesRequested')) return 'changesRequested';
  if (s.approvalsLeft !== undefined) return s.approvalsLeft === 0 && s.reviewers.some((r) => r.state === 'approved') ? 'approved' : undefined;
  return s.reviewers.some((r) => r.state === 'approved') ? 'approved' : undefined;
}

export class ReviewPanel {
  readonly el: HTMLElement;
  private readonly body: HTMLTextAreaElement;
  private readonly status: HTMLElement;
  private readonly drafts: HTMLElement;
  private readonly events: HTMLElement;
  private readonly error: HTMLElement;
  private readonly submitButton: HTMLButtonElement;
  private readonly title: HTMLElement;
  private readonly extra: HTMLElement;
  private pr?: PullRequestInfo;
  private state?: ReviewStatus;
  private pending: DraftComment[] = [];
  private busy = false;
  private descriptionOpen = false;
  /** Discard was clicked once: the next click discards. */
  private confirmDiscard = false;

  constructor(private readonly hooks: ReviewPanelHooks) {
    this.el = document.createElement('section');
    this.el.className = 'review-panel';
    this.el.hidden = true;
    this.el.setAttribute('aria-label', 'Review');
    this.el.innerHTML = `
      <div class="rp-head">
        <strong class="rp-title">Review</strong>
        <button class="rp-close" data-rp="close" title="Close (Escape)"><span class="hsi hsi-close"></span></button>
      </div>
      <div class="rp-scroll">
        <div class="rp-status"></div>
        <div class="rp-drafts"></div>
        <label class="rp-label" for="rp-body">Summary</label>
        <textarea id="rp-body" class="rp-body" rows="4" placeholder="Leave a comment (Markdown)"></textarea>
        <div class="rp-events" role="radiogroup" aria-label="Verdict"></div>
        <div class="rp-error" role="alert" hidden></div>
      </div>
      <div class="rp-actions">
        <span class="rp-extra"></span>
        <button class="primary" data-rp="submit">Submit review</button>
      </div>`;
    const q = <T extends HTMLElement>(sel: string) => this.el.querySelector(sel) as T;
    this.body = q('.rp-body');
    this.status = q('.rp-status');
    this.drafts = q('.rp-drafts');
    this.events = q('.rp-events');
    this.error = q('.rp-error');
    this.submitButton = q('[data-rp="submit"]');
    this.title = q('.rp-title');
    this.extra = q('.rp-extra');
    this.el.addEventListener('click', (e) => this.onClick(e));
    for (const type of ['keydown', 'keyup', 'keypress'] as const) {
      this.el.addEventListener(type, (e) => {
        const ke = e as KeyboardEvent;
        if (type === 'keydown' && ke.key === 'Escape') {
          e.preventDefault();
          this.hooks.close();
        } else if (type === 'keydown' && ke.key === 'Enter' && (ke.ctrlKey || ke.metaKey)) {
          e.preventDefault();
          this.submit();
        }
        // The panel's own keys: not the branch view's shortcuts.
        if ((e.target as HTMLElement).closest('textarea, input')) e.stopPropagation();
      });
    }
    this.el.addEventListener('change', () => this.renderSubmit());
  }

  get open(): boolean {
    return !this.el.hidden;
  }

  show(): void {
    this.el.hidden = false;
    this.render();
    requestAnimationFrame(() => this.body.focus({ preventScroll: true }));
  }

  hide(): void {
    this.el.hidden = true;
    this.confirmDiscard = false;
  }

  update(pr: PullRequestInfo | undefined, status: ReviewStatus | undefined, drafts: DraftComment[]): void {
    if (pr?.url !== this.pr?.url) {
      this.body.value = '';
      this.setError(undefined);
    }
    if (drafts.length !== this.pending.length) this.confirmDiscard = false;
    this.pr = pr;
    this.state = status;
    this.pending = drafts;
    if (!pr) this.hide();
    if (this.open) this.render();
  }

  setBusy(busy: boolean): void {
    this.busy = busy;
    this.el.classList.toggle('busy', busy);
    this.body.readOnly = busy;
    this.renderSubmit();
  }

  setError(message: string | undefined): void {
    this.error.hidden = !message;
    this.error.innerHTML = message ? `<span class="hsi hsi-error"></span> ${escapeHtml(message)}` : '';
  }

  /** After a review was submitted: start the next one empty. */
  submitted(): void {
    this.body.value = '';
    this.setError(undefined);
    const comment = this.events.querySelector<HTMLInputElement>('input[value="comment"]');
    if (comment) comment.checked = true;
  }

  private event(): ReviewEvent {
    return (this.events.querySelector<HTMLInputElement>('input:checked')?.value as ReviewEvent | undefined) ?? 'comment';
  }

  private submit(): void {
    if (this.busy || this.submitButton.disabled) return;
    this.setError(undefined);
    this.hooks.submit(this.event(), this.body.value);
  }

  private onClick(e: MouseEvent): void {
    const el = (e.target as HTMLElement).closest<HTMLElement>('[data-rp]');
    if (!el) return;
    e.stopPropagation();
    const id = el.closest<HTMLElement>('[data-draft]')?.dataset.draft;
    switch (el.dataset.rp) {
      case 'close':
        this.hooks.close();
        break;
      case 'submit':
        this.submit();
        break;
      case 'discard':
        if (this.busy) break;
        if (this.confirmDiscard) {
          this.confirmDiscard = false;
          this.hooks.discard();
        } else {
          this.confirmDiscard = true;
          this.renderSubmit();
        }
        break;
      case 'unapprove':
        if (!this.busy) this.hooks.unapprove();
        break;
      case 'showChanges':
        this.hooks.showChanges();
        break;
      case 'showDraft':
        if (id) this.hooks.showDraft(id);
        break;
      case 'deleteDraft':
        if (id && !this.busy) this.hooks.deleteDraft(id);
        break;
      case 'description':
        this.descriptionOpen = !this.descriptionOpen;
        this.renderStatus();
        break;
      case 'url':
        if (el.dataset.url) this.hooks.openUrl(el.dataset.url);
        break;
    }
  }

  private render(): void {
    const pr = this.pr;
    if (!pr) return;
    const ref = pr.provider === 'gitlab' ? `!${pr.number}` : `#${pr.number}`;
    this.title.textContent = `Review ${ref}`;
    this.title.title = pr.title;
    this.renderStatus();
    this.renderDrafts();
    this.renderEvents();
    this.renderSubmit();
  }

  private renderStatus(): void {
    const s = this.state;
    const pr = this.pr!;
    const parts: string[] = [];
    if (!s) {
      parts.push('<div class="rp-row muted"><span class="hsi hsi-loading hsi-modifier-spin"></span> Looking up reviewers and checks…</div>');
    } else {
      const c = s.checks;
      if (c) {
        const failing = c.runs.filter((r) => r.state === 'failure');
        const shown = (failing.length ? failing : c.runs.filter((r) => r.state === 'pending')).slice(0, 6);
        parts.push(`<div class="rp-row">${checksIconHtml(c)}${
          c.url ? `<button class="link" data-rp="url" data-url="${escapeHtml(c.url)}" title="Open the checks">${escapeHtml(checksText(c))}</button>` : `<span>${escapeHtml(checksText(c))}</span>`
        }</div>`);
        for (const r of shown) {
          const name = r.url ? `<button class="link" data-rp="url" data-url="${escapeHtml(r.url)}">${escapeHtml(r.name)}</button>` : escapeHtml(r.name);
          parts.push(`<div class="rp-row rp-sub"><span class="hsi ${CHECK_ICON[r.state]} checks-${r.state}"></span>${name}</div>`);
        }
      }
      if (s.approvalsRequired) {
        const left = s.approvalsLeft ?? 0;
        parts.push(`<div class="rp-row"><span class="hsi ${left ? 'hsi-circle-large-outline' : 'hsi-pass-filled checks-success'}"></span>${
          left ? `${plural(left, 'more approval')} needed of ${s.approvalsRequired.toLocaleString()}` : 'Approved'
        }</div>`);
      }
      if (s.reviewers.length) {
        for (const r of s.reviewers) {
          const look = REVIEWER[r.state];
          const who = `<strong>${escapeHtml(r.author)}</strong>${r.author === s.viewer ? ' <span class="muted">(you)</span>' : ''}`;
          parts.push(`<div class="rp-row rv-${r.state}"><span class="hsi ${look.icon}"></span>${who}<span class="muted">${look.text}</span></div>`);
        }
      } else {
        parts.push('<div class="rp-row muted"><span class="hsi hsi-circle-large-outline"></span>No reviews yet</div>');
      }
      if (s.description?.trim()) {
        const open = this.descriptionOpen;
        parts.push(`<button class="rp-desc-head" data-rp="description" aria-expanded="${open}"><span class="hsi ${open ? 'hsi-chevron-down' : 'hsi-chevron-right'}"></span>Description</button>`);
        if (open) parts.push(`<div class="rp-desc">${commentHtml(s.description)}</div>`);
      }
    }
    const what = pr.provider === 'gitlab' ? 'merge request' : 'pull request';
    parts.push(
      `<div class="rp-row"><button class="link" data-rp="showChanges" title="Put the handles on where the ${what} starts and its newest commit: the lines you can comment on"><span class="hsi hsi-diff-multiple"></span>Show the ${what}’s changes</button></div>`,
    );
    this.status.innerHTML = parts.join('');
  }

  private renderDrafts(): void {
    const d = this.pending;
    if (!d.length) {
      this.drafts.innerHTML = '';
      return;
    }
    const items = d
      .map((x) => {
        const lines = x.startLine !== undefined && x.startLine < x.line ? `${x.startLine}–${x.line}` : `${x.line}`;
        const file = x.side === 'old' ? (x.oldPath ?? x.path) : x.path;
        const snippet = x.body.replace(/\s+/g, ' ').trim();
        return `<li data-draft="${escapeHtml(x.id)}">
          <button class="link rp-draft" data-rp="showDraft" title="${escapeHtml(`${file}:${lines}${x.side === 'old' ? ' (old side)' : ''}\n${x.body}`)}">
            <span class="rp-draft-where">${escapeHtml(file.split('/').pop() ?? file)}:${lines}</span><span class="muted">${escapeHtml(snippet)}</span>
          </button>
          <button class="rp-icon" data-rp="deleteDraft" title="Delete this comment"><span class="hsi hsi-trash"></span></button>
        </li>`;
      })
      .join('');
    this.drafts.innerHTML = `<div class="rp-label">${plural(d.length, 'pending comment')}</div><ul class="rp-draft-list">${items}</ul>`;
  }

  private renderEvents(): void {
    const s = this.state;
    const pr = this.pr!;
    const current = this.events.querySelector<HTMLInputElement>('input:checked')?.value ?? 'comment';
    const own = !!s?.isAuthor && pr.provider === 'github';
    const options: { value: ReviewEvent; label: string; help: string; disabled?: string }[] = [
      { value: 'comment', label: 'Comment', help: 'Submit general feedback without explicit approval' },
      { value: 'approve', label: 'Approve', help: pr.provider === 'gitlab' ? 'Approve the merge request' : 'Submit feedback and approve merging these changes', disabled: own ? 'You can’t approve your own pull request' : undefined },
    ];
    if (pr.provider === 'github') {
      options.push({ value: 'requestChanges', label: 'Request changes', help: 'Submit feedback that must be addressed before merging', disabled: own ? 'You can’t request changes on your own pull request' : undefined });
    }
    this.events.innerHTML = options
      .map((o) => {
        const checked = o.value === current && !o.disabled;
        return `<label class="rp-event${o.disabled ? ' disabled' : ''}" title="${escapeHtml(o.disabled ?? o.help)}">
          <input type="radio" name="rp-event" value="${o.value}"${checked ? ' checked' : ''}${o.disabled ? ' disabled' : ''}>
          <span><strong>${o.label}</strong><span class="muted">${escapeHtml(o.disabled ?? o.help)}</span></span>
        </label>`;
      })
      .join('');
    if (!this.events.querySelector('input:checked')) this.events.querySelector<HTMLInputElement>('input[value="comment"]')!.checked = true;
  }

  private renderSubmit(): void {
    const pr = this.pr;
    if (!pr) return;
    const n = this.pending.length;
    const event = this.event();
    this.submitButton.disabled = this.busy;
    this.submitButton.innerHTML = this.busy
      ? '<span class="hsi hsi-loading hsi-modifier-spin"></span> Submitting…'
      : event === 'approve'
        ? `Approve${n ? ` with ${plural(n, 'comment')}` : ''}`
        : event === 'requestChanges'
          ? 'Request changes'
          : `Submit review${n ? ` (${plural(n, 'comment')})` : ''}`;
    const extra: string[] = [];
    if (n) {
      extra.push(
        this.confirmDiscard
          ? `<button class="danger" data-rp="discard" title="Click again to delete ${n === 1 ? 'it' : `all ${n}`}"${this.busy ? ' disabled' : ''}>Discard ${plural(n, 'comment')}?</button>`
          : `<button data-rp="discard" title="Delete the pending comments without sending them"${this.busy ? ' disabled' : ''}>Discard pending</button>`,
      );
    }
    if (this.state?.canUnapprove) extra.push(`<button data-rp="unapprove" title="Take back your approval"${this.busy ? ' disabled' : ''}>Revoke approval</button>`);
    this.extra.innerHTML = extra.join('');
  }
}
