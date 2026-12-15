/** A pull request's review comments in the branch view's diff: where each goes, and how it looks. */
import type { ReviewThread } from '../src/shared/branchProtocol';
import { escapeHtml, relativeTime } from './format';

export interface PlacedThread {
  thread: ReviewThread;
  side: 'old' | 'new';
  /** Shown below this line (0: above the first line). */
  afterLine: number;
  /** Found on another line than the one it was written on (the file changed). */
  moved?: boolean;
}

export interface Placement {
  placed: PlacedThread[];
  /** Comments on this file that aren't on these versions' lines. */
  elsewhere: ReviewThread[];
}

export interface PlaceOptions {
  oldPath?: string;
  newPath?: string;
  oldText?: string;
  newText?: string;
  /**
   * The new side is the pull request's head, so a comment without the text of
   * its line (GitLab's) can go by its line number.
   */
  atHead: boolean;
  /** The old side is showing (side by side): otherwise its comments go with those elsewhere. */
  showOld: boolean;
}

function lines(text: string): string[] {
  return text.split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
}

/** The line nearest to `near` whose text is `anchor`, 1-based. */
function findLine(all: readonly string[], anchor: string, near: number): number | undefined {
  let best: number | undefined;
  for (let i = 0; i < all.length; i++) {
    if (all[i] !== anchor) continue;
    if (best === undefined || Math.abs(i + 1 - near) < Math.abs(best - near)) best = i + 1;
  }
  return best;
}

/**
 * Finds where each of a file's review threads goes in the diff. A GitHub
 * comment knows its line's text, so it is found even after the file changed
 * (on the line with that text nearest to where it was); a GitLab comment goes
 * by its line number, on the pull request's head version only.
 */
export function placeThreads(threads: readonly ReviewThread[], o: PlaceOptions): Placement {
  const out: Placement = { placed: [], elsewhere: [] };
  const text = { old: o.oldText, new: o.newText };
  const split: Partial<Record<'old' | 'new', string[]>> = {};
  for (const t of threads) {
    if (t.path !== o.newPath && t.path !== o.oldPath) continue;
    const side = t.side;
    const content = text[side];
    if (t.onFile) {
      if (o.newText !== undefined) out.placed.push({ thread: t, side: 'new', afterLine: 0 });
      else out.elsewhere.push(t);
      continue;
    }
    if (content === undefined || (side === 'old' && !o.showOld)) {
      out.elsewhere.push(t);
      continue;
    }
    const all = (split[side] ??= lines(content));
    const want = t.line ?? t.originalLine ?? 1;
    let line: number | undefined;
    if (t.anchor !== undefined) {
      if (!t.outdated && all[want - 1] === t.anchor) line = want;
      // A blank line could be anywhere: only take it where it was.
      else if (t.anchor.trim()) line = findLine(all, t.anchor, want);
    } else if (!t.outdated && o.atHead && t.line !== undefined && t.line <= all.length) {
      line = t.line;
    }
    if (line === undefined) out.elsewhere.push(t);
    else out.placed.push({ thread: t, side, afterLine: line, moved: line !== t.line || undefined });
  }
  return out;
}

/** A comment's text: plain, with `code`, **bold** and fenced blocks (GitHub's suggested changes among them). */
export function commentHtml(body: string): string {
  const parts: string[] = [];
  const fence = /```([\w-]*)[^\n]*\n([\s\S]*?)(?:```|$)/g;
  let at = 0;
  for (const m of body.matchAll(fence)) {
    parts.push(inline(body.slice(at, m.index)));
    const label = m[1] === 'suggestion' ? '<div class="hs-code-label">Suggested change</div>' : '';
    parts.push(`${label}<pre class="hs-code">${escapeHtml(m[2].replace(/\n$/, ''))}</pre>`);
    at = m.index + m[0].length;
  }
  parts.push(inline(body.slice(at)));
  return parts.join('');
}

function inline(text: string): string {
  const trimmed = text.replace(/^\n+|\s+$/g, '');
  if (!trimmed) return '';
  const html = escapeHtml(trimmed)
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  return `<div class="hs-text">${html}</div>`;
}

export interface ThreadLook {
  /** e.g. GitHub, for the link's title. */
  provider: string;
  collapsed: boolean;
  moved?: boolean;
  /** Shown in the list of comments elsewhere: say where it was. */
  where?: string;
}

/** A thread as HTML. Its head toggles it (data-cmd toggleThread) and links open on the provider (data-cmd openUrl). */
export function threadHtml(t: ReviewThread, look: ThreadLook): string {
  const first = t.comments[0];
  const replies = t.comments.length - 1;
  const when = first ? relativeTime(Date.parse(first.createdAt)) : '';
  const tags = [
    t.resolved ? '<span class="hs-tag resolved">Resolved</span>' : '',
    t.outdated ? '<span class="hs-tag">Outdated</span>' : '',
    look.moved && !t.outdated ? '<span class="hs-tag" title="The file changed since: this is the line with the same text">Moved</span>' : '',
    t.onFile ? '<span class="hs-tag">On the file</span>' : '',
  ].join('');
  const where = look.where ? `<span class="hs-where">${escapeHtml(look.where)}</span>` : '';
  const comments = t.comments
    .map(
      (c) => `<div class="hs-comment">
        <div class="hs-comment-meta"><strong>${escapeHtml(c.author)}</strong><span class="muted">${escapeHtml(relativeTime(Date.parse(c.createdAt)))}</span></div>
        ${commentHtml(c.body)}
      </div>`,
    )
    .join('');
  return `<div class="hs-thread${look.collapsed ? ' collapsed' : ''}${t.resolved ? ' resolved' : ''}" data-thread="${escapeHtml(t.id)}">
    <div class="hs-thread-head" data-cmd="toggleThread" title="${look.collapsed ? 'Show' : 'Hide'} this conversation">
      <span class="hsi ${look.collapsed ? 'hsi-chevron-right' : 'hsi-chevron-down'}"></span>
      <span class="hsi hsi-comment-discussion"></span>
      <strong>${escapeHtml(first?.author ?? '')}</strong>
      <span class="muted">${escapeHtml(when)}${replies ? ` · ${replies === 1 ? '1 reply' : `${replies.toLocaleString()} replies`}` : ''}</span>
      ${tags}${where}
      <button class="link hs-open" data-cmd="openUrl" data-url="${escapeHtml(t.url)}" title="Open this conversation on ${escapeHtml(look.provider)}"><span class="hsi hsi-link-external"></span></button>
    </div>
    <div class="hs-thread-body">${comments}</div>
  </div>`;
}
