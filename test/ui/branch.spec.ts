import { expect, test, type Page } from '@playwright/test';
import type { BranchHostMessage, BranchPanelState, BranchWebviewMessage, PullRequestInfo, ReviewThread, RowContext } from '../../src/shared/branchProtocol';
import { WORKING_ID } from '../../src/shared/protocol';
import { buildBranchFixture } from './branchFixture';
import { startHarness, type Scenario } from './harness';

let harness: Awaited<ReturnType<typeof startHarness>>;

test.beforeAll(async () => {
  harness = await startHarness();
});

test.afterAll(async () => {
  await harness.close();
});

const fx = buildBranchFixture();
const base = fx.init.base!;
const commits = fx.init.commits; // b1..b12
const tip = commits[commits.length - 1];
// Timeline: base, b1..b12, working copy.
const at = (i: number) => (i === 0 ? base.id : i === 13 ? WORKING_ID : commits[i - 1].id);

interface Debug {
  selection(): [string, string];
  ordered(): [string, string];
  shownFiles(): string[];
  selectedPath(): string | undefined;
  sides(): { oldPath?: string; newPath?: string };
  original(): string | undefined;
  modified(): string | undefined;
  stopCount(): number;
  stopIds(): string[];
  viewed(): Record<string, string>;
  editable(): boolean;
  zones(): string[];
}

async function open(page: Page, scenario: Scenario = {}): Promise<string[]> {
  const problems: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') problems.push(`${m.type()}: ${m.text()}`);
  });
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => console.error(`CSP violation: ${e.violatedDirective} ${e.blockedURI}`));
  });
  await page.goto(harness.url({ view: 'branch', ...scenario }));
  if (!scenario.error) await expect(page.locator('.app')).toHaveClass(/state-ready/);
  return problems;
}

const debug = <T,>(page: Page, fn: (d: Debug) => T) =>
  page.evaluate((src) => {
    const d = (window as unknown as { __historySlider: Debug }).__historySlider;
    return new Function('d', `return (${src})(d)`)(d);
  }, fn.toString()) as Promise<T>;

const sent = (page: Page) => page.evaluate(() => (window as unknown as { __sent: BranchWebviewMessage[] }).__sent);

async function settled(page: Page) {
  await expect(page.locator('.stats')).not.toContainText('comparing');
}

async function tickCenter(page: Page, index: number) {
  const box = (await page.locator('.tl-tick').nth(index).boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

async function drag(page: Page, handle: 'old' | 'new', index: number, opts: { release?: boolean } = {}) {
  const knob = page.locator(`.tl-handle.is-${handle} .tl-handle-knob`);
  const from = (await knob.boundingBox())!;
  const to = await tickCenter(page, index);
  const start = { x: from.x + from.width / 2, y: from.y + from.height / 2 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) await page.mouse.move(start.x + ((to.x - start.x) * i) / 10, start.y);
  if (opts.release !== false) await page.mouse.up();
}

const row = (page: Page, name: string) => page.locator('.fl-row.file').filter({ has: page.locator('.fl-name', { hasText: new RegExp(`^${name.replace('.', '\\.')}$`) }) });
const chip = (page: Page, kind: string) => page.locator(`.chip[data-kind="${kind}"]`);

test('opens on the whole branch: from where it was branched to its newest commit', async ({ page }) => {
  const problems = await open(page);
  await settled(page);
  expect(await debug(page, (d) => d.ordered())).toEqual([base.id, tip.id]);
  // main › feature-a (the base, highlighted) › feature-b
  await expect(page.locator('.chain .level')).toHaveText(['main', 'feature-a']);
  await expect(page.locator('.chain .level.active')).toHaveText('feature-a');
  await expect(page.locator('.branch-name')).toHaveText('feature-b');
  await expect(page.locator('.file-count')).toHaveText('12 commits since feature-a');
  await expect(page.locator('.tl-tick')).toHaveCount(14);
  await expect(page.locator('.tl-more')).toHaveText(/main/);
  await expect(page.locator('.side.old')).toContainText('feature-a');
  await expect(page.locator('.stats')).toContainText('48 files');
  await expect(page.locator('.stats')).toContainText('12 commits');
  await expect(chip(page, 'renamed')).toContainText('Renamed37');
  await expect(chip(page, 'renamedModified')).toContainText('3');
  await expect(chip(page, 'whitespace')).toContainText('2');
  await expect(chip(page, 'mode')).toContainText('1');
  await expect(page.locator('.files-count')).toHaveText('48 files');
  await expect(page.locator('.pane-empty')).toBeVisible();
  // The list only renders the rows in view; the rest come in as it scrolls.
  expect(await page.locator('.fl-row').count()).toBeLessThan(48);
  await page.locator('.file-list').evaluate((el) => (el.scrollTop = el.scrollHeight));
  await expect(row(page, 'legacy.ts').locator('.fl-badge')).toHaveText('D');
  await expect(row(page, 'build.sh')).toContainText('+x');
  await expect(row(page, 'strings.ts')).toContainText('← src/util/strings.ts');
  expect(problems).toEqual([]);
});

test('renames and other changes that leave the lines alone can be filtered out', async ({ page }) => {
  const problems = await open(page);
  await settled(page);
  await chip(page, 'renamed').click();
  await expect(chip(page, 'renamed')).toHaveClass(/off/);
  await expect(page.locator('.files-count')).toContainText('11 of 48 files');
  expect(await debug(page, (d) => d.shownFiles())).not.toContain('packages/core/src/mod00.ts');
  // "Content changes only" also hides whitespace-only and mode-only changes.
  await page.locator('label.check').click();
  await expect(chip(page, 'whitespace')).toHaveClass(/off/);
  await expect(chip(page, 'mode')).toHaveClass(/off/);
  const shown = await debug(page, (d) => d.shownFiles());
  expect(shown.sort()).toEqual(
    [
      'docs/guide.md',
      'package.json',
      'packages/core/src/index.ts',
      'packages/core/src/mod03.ts',
      'packages/core/src/mod05.ts',
      'packages/core/src/strings.ts',
      'packages/core/test/a.test.ts',
      'src/legacy.ts',
    ].sort(),
  );
  // Alt+click shows only one kind; doing it again shows everything.
  await chip(page, 'added').click({ modifiers: ['Alt'] });
  expect((await debug(page, (d) => d.shownFiles())).sort()).toEqual(['packages/core/src/index.ts', 'packages/core/test/a.test.ts']);
  await chip(page, 'added').click({ modifiers: ['Alt'] });
  await expect(page.locator('.files-count')).toHaveText('48 files');
  await expect.poll(async () => (await sent(page)).filter((m) => m.type === 'saveFilters').length).toBeGreaterThan(0);
  expect(problems).toEqual([]);
});

test('the filter box takes globs, exclusions and regular expressions', async ({ page }) => {
  await open(page);
  await settled(page);
  const query = page.locator('input.query');
  await query.fill('*.md');
  await expect.poll(() => debug(page, (d) => d.shownFiles().sort())).toEqual(['README.md', 'docs/guide.md']);
  await query.fill('packages/ !*.test.ts !mod');
  await expect.poll(() => debug(page, (d) => d.shownFiles().sort())).toEqual(['packages/core/src/index.ts', 'packages/core/src/strings.ts']);
  // Renamed files match by their old path too.
  await query.fill('src/util');
  await expect.poll(() => debug(page, (d) => d.shownFiles())).toEqual(['packages/core/src/strings.ts']);
  // The chips count what the text matches.
  await query.fill('mod0');
  await expect(chip(page, 'renamed')).toContainText('7');
  await page.locator('[data-filter="regex"]').click();
  await query.fill('mod0[35]\\.ts$');
  await expect.poll(() => debug(page, (d) => d.shownFiles().sort())).toEqual(['packages/core/src/mod03.ts', 'packages/core/src/mod05.ts']);
  await query.fill('mod(');
  await expect(query).toHaveClass(/invalid/);
  // Escape clears it.
  await query.press('Escape');
  await expect(query).toHaveValue('');
  await expect(page.locator('.files-count')).toHaveText('48 files');
});

test('a file opens beside the list and follows the slider, through renames', async ({ page }) => {
  const problems = await open(page);
  await settled(page);
  await row(page, 'mod03.ts').click();
  await expect(page.locator('.pane-name')).toHaveText('mod03.ts');
  await expect(page.locator('.pane-head')).toContainText('changed in 4 commits');
  // b1 (the move), b2, b7 and b11 changed it; they are pointed out on the timeline.
  await expect(page.locator('.tl-tick.mark')).toHaveCount(4);
  await expect.poll(() => debug(page, (d) => d.original())).toContain('version = 0');
  await expect.poll(() => debug(page, (d) => d.modified())).toContain('version = 3');
  expect(await debug(page, (d) => d.sides())).toMatchObject({ oldPath: 'src/mod03.ts', newPath: 'packages/core/src/mod03.ts' });

  // Locked to the slider: drag the new handle back to b2, after one edit.
  await drag(page, 'new', 2);
  await settled(page);
  await expect.poll(() => debug(page, (d) => d.modified())).toContain('version = 1');
  // The edit is to one of the 40 moved files, so it is a rename with edits now.
  await expect(page.locator('.stats')).toContainText('40 files');
  await expect(chip(page, 'renamedModified')).toContainText('1');
  // Back to before the move: the file is under its old name on both sides, unchanged.
  await drag(page, 'old', 1);
  await drag(page, 'new', 0);
  await settled(page);
  await expect.poll(() => debug(page, (d) => d.sides())).toMatchObject({ oldPath: 'src/mod03.ts', newPath: 'packages/core/src/mod03.ts' });
  expect(problems).toEqual([]);
});

test('steps through the commits that changed the selected file', async ({ page }) => {
  await open(page);
  await settled(page);
  await row(page, 'mod03.ts').click();
  await expect(page.locator('.tl-tick.mark')).toHaveCount(4);
  // From the whole range, "previous" goes to the newest change to the file (b11)...
  await page.locator('[data-cmd="prevTouch"]').click();
  expect(await debug(page, (d) => d.ordered())).toEqual([at(10), at(11)]);
  await expect.poll(() => debug(page, (d) => d.modified())).toContain('version = 3');
  // ...then the one before it (b7), with the keyboard.
  await page.locator('body').press('{');
  expect(await debug(page, (d) => d.ordered())).toEqual([at(6), at(7)]);
  await page.locator('body').press('}');
  expect(await debug(page, (d) => d.ordered())).toEqual([at(10), at(11)]);
  await expect(page.locator('[data-cmd="nextTouch"]')).toBeDisabled();
});

test('the arrow keys and , . move through the files', async ({ page }) => {
  await open(page);
  await settled(page);
  await page.locator('body').press('.');
  await expect.poll(() => debug(page, (d) => d.selectedPath())).toBe('docs/guide.md');
  await page.locator('body').press('.');
  await expect.poll(() => debug(page, (d) => d.selectedPath())).toBe('packages/core/src/index.ts');
  await page.locator('.file-list').focus();
  await page.keyboard.press('ArrowDown');
  await expect.poll(() => debug(page, (d) => d.selectedPath())).toBe('packages/core/src/mod00.ts');
  // Collapsing the folder with the keyboard.
  await page.keyboard.press('ArrowLeft'); // to the folder
  await page.keyboard.press('ArrowLeft'); // collapse it
  await expect(row(page, 'mod00.ts')).toHaveCount(0);
  await page.keyboard.press('ArrowRight');
  await expect(row(page, 'mod00.ts')).toHaveCount(1);
  // "/" jumps to the filter box.
  await page.locator('body').press('/');
  await expect(page.locator('input.query')).toBeFocused();
});

test('going up the tree starts the slider where the parent branch was branched', async ({ page }) => {
  const problems = await open(page);
  await settled(page);
  await row(page, 'mod01.ts').click();
  await page.locator('.tl-more').click();
  await expect(page.locator('.chain .level.active')).toHaveText('main');
  await expect(page.locator('.tl-tick')).toHaveCount(22);
  expect((await sent(page)).find((m) => m.type === 'setLevel')).toEqual({ type: 'setLevel', level: 1, selection: [fx.upper.base.id, tip.id] });
  expect(await debug(page, (d) => d.ordered())).toEqual([fx.upper.base.id, tip.id]);
  await settled(page);
  // feature-a's own changes are part of the comparison now.
  await expect(page.locator('.stats')).toContainText('48 files');
  await expect(row(page, 'guide.md').locator('.fl-badge')).toHaveText('A');
  // The selected file stays, and its track covers feature-a's commits too.
  await expect(page.locator('.pane-name')).toHaveText('mod01.ts');
  await expect(page.locator('.tl-tick.mark')).toHaveCount(3);
  // Nothing further up, and the base where feature-b met feature-a is marked inside the range.
  await expect(page.locator('.tl-more')).toBeHidden();
  await expect(page.locator('.tl-tick.fork')).toHaveCount(2);
  // Back down by clicking feature-a in the chain (or Shift+U).
  await page.locator('.chain .level', { hasText: 'feature-a' }).click();
  await expect(page.locator('.chain .level.active')).toHaveText('feature-a');
  await expect(page.locator('.tl-tick')).toHaveCount(14);
  expect(await debug(page, (d) => d.ordered())).toEqual([base.id, tip.id]);
  await page.locator('body').press('u');
  await expect(page.locator('.chain .level.active')).toHaveText('main');
  expect(problems).toEqual([]);
});

test('picking another branch resets the slider, the file and the base', async ({ page }) => {
  await open(page);
  await settled(page);
  await row(page, 'mod03.ts').click();
  await drag(page, 'old', 4);
  await page.locator('.branch-pick').click();
  expect((await sent(page)).filter((m) => m.type === 'pickBranch')).toHaveLength(1);
  await expect(page.locator('.branch-name')).toHaveText('feature-a');
  await expect(page.locator('.chain .level')).toHaveText(['main']);
  const other = fx.other;
  expect(await debug(page, (d) => d.ordered())).toEqual([other.base!.id, other.commits[other.commits.length - 1].id]);
  await expect(page.locator('.pane-empty')).toBeVisible();
  await expect(page.locator('.tl-tick.mark')).toHaveCount(0);
  await expect(page.locator('.tl-tick')).toHaveCount(9);
});

test('opens a file in its own History Slider or the diff editor, starting from these handles', async ({ page }) => {
  await open(page);
  await settled(page);
  const r = row(page, 'mod03.ts');
  await r.hover();
  await r.locator('[data-row-action="history"]').click();
  expect((await sent(page)).find((m) => m.type === 'openFileHistory')).toEqual({
    type: 'openFileHistory',
    oldId: base.id,
    newId: tip.id,
    oldPath: 'src/mod03.ts',
    newPath: 'packages/core/src/mod03.ts',
  });
  await r.locator('[data-row-action="diff"]').click();
  expect((await sent(page)).find((m) => m.type === 'openDiff')).toMatchObject({ oldPath: 'src/mod03.ts', newPath: 'packages/core/src/mod03.ts' });
  // A new file has no old side; double-click opens it too.
  await row(page, 'index.ts').dblclick();
  expect((await sent(page)).filter((m) => m.type === 'openFileHistory')[1]).toMatchObject({ oldPath: undefined, newPath: 'packages/core/src/index.ts' });
});

test('the working copy is the last stop, untracked files included', async ({ page }) => {
  await open(page);
  await settled(page);
  await drag(page, 'new', 13);
  await settled(page);
  expect(await debug(page, (d) => d.ordered())).toEqual([base.id, WORKING_ID]);
  await page.locator('input.query').fill('notes');
  await expect(row(page, 'notes.txt').locator('.fl-badge')).toHaveText('U');
  await expect(row(page, 'notes.txt')).toContainText('untracked');
  await page.locator('input.query').fill('index');
  await row(page, 'index.ts').click();
  await expect.poll(() => debug(page, (d) => d.modified())).toContain('version = 1');
  // R resets to the whole branch.
  await page.locator('body').press('r');
  expect(await debug(page, (d) => d.ordered())).toEqual([base.id, tip.id]);
});

test('remembers the handles, the base, the file and the filters', async ({ page }) => {
  await open(page);
  await settled(page);
  await drag(page, 'old', 3);
  await row(page, 'package.json').click();
  await page.locator('input.query').fill('json');
  await expect.poll(() => debug(page, (d) => d.shownFiles())).toEqual(['package.json']);
  const state = (await page.evaluate(() => (window as unknown as { __host: { state(): unknown } }).__host.state())) as BranchPanelState;
  expect(state).toMatchObject({
    view: 'branch',
    resource: 'file:///repo',
    branch: 'refs/heads/feature-b',
    baseSha: base.id,
    selection: [at(3), tip.id],
    selectedPath: 'package.json',
    filters: { query: 'json' },
  });
});

test('errors offer a retry and a way to pick another branch', async ({ page }) => {
  await open(page, { error: 'Branch refs/heads/gone no longer exists.' });
  await expect(page.locator('.status')).toContainText('no longer exists');
  await page.locator('.status [data-cmd="pickBranch"]').click();
  expect((await sent(page)).filter((m) => m.type === 'pickBranch')).toHaveLength(1);
});

test('the list keeps up while a handle is dragged, asking for one diff at a time', async ({ page }) => {
  await open(page, { diffDelay: 120 });
  await settled(page);
  await drag(page, 'new', 1, { release: false });
  await page.mouse.up();
  await settled(page);
  expect(await debug(page, (d) => d.ordered())).toEqual([base.id, at(1)]);
  // b1 only moved files.
  await expect(page.locator('.files-count')).toHaveText('40 files');
  await expect(chip(page, 'renamed')).toContainText('40');
  // The drag passed 11 stops, but slow diffs were not all asked for.
  const diffs = (await sent(page)).filter((m) => m.type === 'getDiff');
  expect(diffs.length).toBeLessThan(8);
});

// ---- reviewing ----

const hostSend = (page: Page, msg: BranchHostMessage) => page.evaluate((m) => (window as unknown as { __host: { send(m: unknown): void } }).__host.send(m), msg);
const hostViewed = (page: Page) => page.evaluate(() => (window as unknown as { __host: { viewed(): Record<string, string> | undefined } }).__host.viewed());
const contextOf = async (page: Page, name: string): Promise<RowContext> => JSON.parse((await row(page, name).getAttribute('data-vscode-context'))!);
const folder = (page: Page, name: string) => page.locator('.fl-row.dir').filter({ has: page.locator('.fl-name', { hasText: new RegExp(`^${name}$`) }) });

test('files can be marked as viewed, hidden and brought back', async ({ page }) => {
  const problems = await open(page);
  await settled(page);
  const toggle = page.locator('.viewed-toggle');
  await expect(toggle).toContainText('0/48 viewed');

  // The row's checkbox.
  await row(page, 'guide.md').hover();
  await row(page, 'guide.md').locator('.fl-viewed').click();
  await expect(row(page, 'guide.md')).toHaveClass(/\bviewed\b/);
  await expect(toggle).toContainText('1/48 viewed');
  await expect.poll(() => hostViewed(page)).toHaveProperty(['docs/guide.md']);
  // A folder whose files are all viewed is ticked.
  await expect(folder(page, 'docs')).toHaveClass(/\bviewed\b/);

  // V marks the file in the pane as viewed and moves on to the next one.
  await row(page, 'mod03.ts').click();
  await expect(page.locator('.pane-name')).toHaveText('mod03.ts');
  await page.keyboard.press('v');
  await expect(row(page, 'mod03.ts')).toHaveClass(/\bviewed\b/);
  await expect(page.locator('.pane-name')).toHaveText('mod04.ts');
  await expect(toggle).toContainText('2/48 viewed');
  // The pane's checkbox says so too, and unmarks it.
  await row(page, 'mod03.ts').click();
  await expect(page.locator('.viewed-check')).toHaveAttribute('aria-checked', 'true');
  await page.locator('.viewed-check').click();
  await expect(row(page, 'mod03.ts')).not.toHaveClass(/\bviewed\b/);
  await page.keyboard.press('v');

  // Hide the viewed files, and bring them back with Shift+V.
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => debug(page, (d) => d.shownFiles())).not.toContain('docs/guide.md');
  expect(await debug(page, (d) => d.shownFiles())).not.toContain('packages/core/src/mod03.ts');
  await expect(page.locator('.files-count')).toContainText('46 of 48 files');
  await page.locator('.file-list').focus();
  await page.keyboard.press('Shift+V');
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('.files-count')).toHaveText('48 files');
  await expect.poll(async () => (await sent(page)).filter((m) => m.type === 'saveFilters').pop()).toMatchObject({ filters: { hideViewed: false } });
  expect(problems).toEqual([]);
});

test('viewed files come back with the branch, and say when they changed since', async ({ page }) => {
  const problems = await open(page);
  await settled(page);
  // Viewed between feature-a and the newest commit...
  await row(page, 'mod03.ts').click();
  await page.locator('.viewed-check').click();
  await expect(row(page, 'mod03.ts')).toHaveClass(/\bviewed\b/);
  // Like V, the pane's checkbox moves on to the next file.
  await expect(page.locator('.pane-name')).toHaveText('mod04.ts');
  await row(page, 'mod03.ts').click();
  const viewed = await debug(page, (d) => d.viewed());
  // ...is a different version of the file at b2.
  await drag(page, 'new', 2);
  await settled(page);
  await expect(row(page, 'mod03.ts')).toHaveClass(/\bchanged\b/);
  await expect(page.locator('.viewed-check')).toHaveClass(/changed/);
  await expect(page.locator('.viewed-toggle')).toHaveAttribute('title', /1 file changed since you viewed it/);

  // Opening the panel again brings back what was viewed.
  await page.goto(harness.url({ view: 'branch', viewed }));
  await settled(page);
  await expect(row(page, 'mod03.ts')).toHaveClass(/\bviewed\b/);
  await expect(page.locator('.viewed-toggle')).toContainText('1/48 viewed');
  expect(problems).toEqual([]);
});

test('every row carries what VS Code’s context menu needs', async ({ page }) => {
  const problems = await open(page);
  await settled(page);
  expect(await contextOf(page, 'guide.md')).toEqual({
    webviewSection: 'file',
    repo: 'file:///repo',
    path: 'docs/guide.md',
    preventDefaultContextMenuItems: true,
  });
  await page.locator('.file-list').evaluate((el) => (el.scrollTop = el.scrollHeight));
  expect(await contextOf(page, 'strings.ts')).toMatchObject({ path: 'packages/core/src/strings.ts', oldPath: 'src/util/strings.ts', hsRenamed: true });
  expect(await contextOf(page, 'legacy.ts')).toMatchObject({ path: 'src/legacy.ts', hsDeleted: true });
  await page.locator('.file-list').evaluate((el) => (el.scrollTop = 0));
  const docs = folder(page, 'docs');
  expect(JSON.parse((await docs.getAttribute('data-vscode-context'))!)).toMatchObject({ webviewSection: 'folder', path: 'docs' });

  // Marking files as viewed shows up in the menu's context.
  await hostSend(page, { type: 'menu', action: 'markViewed', path: 'docs', section: 'folder' });
  await expect(row(page, 'guide.md')).toHaveClass(/\bviewed\b/);
  expect(JSON.parse((await docs.getAttribute('data-vscode-context'))!)).toMatchObject({ hsViewed: true, hsSomeViewed: true });
  expect(await contextOf(page, 'guide.md')).toMatchObject({ hsViewed: true });

  // From the keyboard (the menu key or Shift+F10) the menu opens on the focused row.
  await row(page, 'index.ts').click();
  const opened = await page.evaluate(() => {
    let found: string | undefined;
    window.addEventListener('contextmenu', (e) => (found = (e.target as HTMLElement).closest<HTMLElement>('[data-vscode-context]')?.dataset.vscodeContext), { once: true });
    document.querySelector('.file-list')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    return found;
  });
  expect(JSON.parse(opened!)).toMatchObject({ path: 'packages/core/src/index.ts' });
  expect(problems).toEqual([]);
});

test('context menu commands act on the row they were chosen on', async ({ page }) => {
  const problems = await open(page);
  await settled(page);
  await hostSend(page, { type: 'menu', action: 'openDiff', path: 'packages/core/src/strings.ts', section: 'file' });
  await hostSend(page, { type: 'menu', action: 'openHistory', path: 'README.md', section: 'file' });
  await hostSend(page, { type: 'menu', action: 'copyPermalink', path: 'README.md', section: 'file' });
  await hostSend(page, { type: 'menu', action: 'openOnRemote', path: 'src/legacy.ts', section: 'file' });
  await expect.poll(async () => (await sent(page)).filter((m) => m.type === 'remoteLink').length).toBe(2);
  const msgs = await sent(page);
  expect(msgs.find((m) => m.type === 'openDiff')).toMatchObject({ oldId: base.id, newId: tip.id, oldPath: 'src/util/strings.ts', newPath: 'packages/core/src/strings.ts' });
  expect(msgs.find((m) => m.type === 'openFileHistory')).toMatchObject({ newPath: 'README.md' });
  const links = msgs.filter((m) => m.type === 'remoteLink');
  expect(links[0]).toEqual({ type: 'remoteLink', stopId: tip.id, path: 'README.md', copy: true });
  // A deleted file is linked as it was on the old side.
  expect(links[1]).toEqual({ type: 'remoteLink', stopId: base.id, path: 'src/legacy.ts', copy: false });

  await hostSend(page, { type: 'menu', action: 'markViewed', path: 'packages', section: 'folder' });
  await expect(page.locator('.viewed-toggle')).toContainText('/48 viewed');
  expect(Object.keys(await debug(page, (d) => d.viewed())).every((p) => p.startsWith('packages/'))).toBe(true);
  await hostSend(page, { type: 'menu', action: 'markAllNotViewed', path: 'README.md', section: 'file' });
  await expect(page.locator('.viewed-toggle')).toContainText('0/48 viewed');
  await expect.poll(() => hostViewed(page)).toEqual({});
  expect(problems).toEqual([]);
});

test('shows the pull request, and the level it merges into', async ({ page }) => {
  const pr: PullRequestInfo = {
    provider: 'github',
    number: 42,
    title: 'Move the sources into packages/core',
    url: 'https://github.com/acme/demo/pull/42',
    state: 'open',
    author: 'ada',
    baseBranch: 'main',
  };
  const problems = await open(page, { pr, remote: { provider: 'github', label: 'GitHub', webUrl: 'https://github.com/acme/demo' } });
  await settled(page);
  const chipEl = page.locator('.pr-chip');
  await expect(chipEl).toBeVisible();
  await expect(chipEl).toContainText('#42');
  await expect(chipEl).toContainText('Move the sources');
  await expect(page.locator('.chain .level.pr-base')).toHaveText('main');
  expect(await contextOf(page, 'guide.md')).toMatchObject({ hsPr: true, hsRemote: 'github' });
  await chipEl.click();
  expect((await sent(page)).find((m) => m.type === 'openUrl')).toEqual({ type: 'openUrl', url: pr.url });
  expect(problems).toEqual([]);
});

test('without a remote or a pull request there is no chip and no remote menu', async ({ page }) => {
  await open(page);
  await settled(page);
  await expect(page.locator('.pr-chip')).toBeHidden();
  const ctx = await contextOf(page, 'guide.md');
  expect(ctx.hsPr).toBeUndefined();
  expect(ctx.hsRemote).toBeUndefined();
});

async function toggleRowViewed(page: Page, name: string) {
  await row(page, name).hover();
  await row(page, name).locator('.fl-viewed').click();
}

const hostWorking = (page: Page, p: string) => page.evaluate((x) => (window as unknown as { __host: { working(p: string): string } }).__host.working(x), p);

test('the checked-out branch’s working copy can be edited, saved and staged in the diff', async ({ page }) => {
  const problems = await open(page);
  await settled(page);
  await drag(page, 'new', 13);
  await expect.poll(() => debug(page, (d) => d.ordered())).toEqual([base.id, WORKING_ID]);
  await settled(page);
  await row(page, 'index.ts').click();
  await expect.poll(() => debug(page, (d) => d.editable())).toBe(true);
  await expect(page.locator('.pane-tools [data-cmd="revertAll"]')).toBeVisible();
  await expect(page.locator('.pane-tools [data-cmd="stageAll"]')).toBeVisible();

  const file = 'packages/core/src/index.ts';
  await page.locator('.editor.modified .view-line').first().click();
  await page.keyboard.press('ControlOrMeta+Home');
  await page.keyboard.press('End');
  await page.keyboard.type(' // edited');
  await expect.poll(() => hostWorking(page, file)).toContain('// edited');
  // The host's echo (documentChanged, then the new content) keeps the typing.
  await page.waitForTimeout(300);
  expect((await debug(page, (d) => d.modified()))!.split('\n')[0]).toContain('// edited');
  expect(await debug(page, (d) => d.modified())).toBe(await hostWorking(page, file));
  const edits = (await sent(page)).filter((m) => m.type === 'editWorking');
  expect(edits.every((m) => m.type === 'editWorking' && m.path === file)).toBe(true);

  await page.keyboard.press('ControlOrMeta+s');
  await expect.poll(async () => (await sent(page)).find((m) => m.type === 'saveWorking')).toEqual({ type: 'saveWorking', path: file });
  await page.locator('.pane-tools [data-cmd="stageAll"]').click();
  await expect.poll(async () => (await sent(page)).find((m) => m.type === 'stage')).toEqual({ type: 'stage', path: file, unstage: false });

  // Between two commits nothing is editable.
  await drag(page, 'new', 12);
  await settled(page);
  await expect.poll(() => debug(page, (d) => d.editable())).toBe(false);
  await expect(page.locator('.pane-tools [data-cmd="stageAll"]')).toHaveCount(0);
  expect(problems).toEqual([]);
});

const PR: PullRequestInfo = {
  provider: 'github',
  number: 42,
  title: 'Move the sources into packages/core',
  url: 'https://github.com/acme/demo/pull/42',
  state: 'open',
  baseBranch: 'main',
  headSha: tip.id,
};
const REMOTE = { provider: 'github' as const, label: 'GitHub', webUrl: 'https://github.com/acme/demo' };
const comment = (body: string, author = 'ada') => ({ author, body, createdAt: '2024-01-01T10:00:00Z', url: 'https://github.com/acme/demo/pull/42#discussion_r1' });

test('review comments show under their lines, the rest above the diff', async ({ page }) => {
  const threads: ReviewThread[] = [
    { id: 't1', path: 'docs/guide.md', side: 'new', line: 5, anchor: '  line(2);', url: 'https://github.com/acme/demo/pull/42#discussion_r1', comments: [comment('Why `line(2)` here?'), comment('Because **reasons**.', 'grace')] },
    { id: 't2', path: 'docs/guide.md', side: 'new', line: 3, anchor: '  line(0);', resolved: true, url: 'https://github.com/acme/demo/pull/42#discussion_r2', comments: [comment('Fixed.')] },
    { id: 't3', path: 'docs/guide.md', side: 'new', originalLine: 9, outdated: true, anchor: 'gone()', url: 'https://github.com/acme/demo/pull/42#discussion_r3', comments: [comment('This went away.')] },
  ];
  const problems = await open(page, { pr: PR, remote: REMOTE, threads });
  await settled(page);
  await expect(row(page, 'guide.md').locator('.fl-comments')).toHaveText('3');
  await row(page, 'guide.md').click();
  await expect.poll(() => debug(page, (d) => d.zones())).toEqual(['t1', 't2']);
  const zone = page.locator('.hs-zone .hs-thread[data-thread="t1"]');
  await expect(zone).toContainText('Why line(2) here?');
  await expect(zone.locator('code')).toHaveText('line(2)');
  await expect(zone).toContainText('1 reply');
  // Resolved conversations start closed; their head opens them.
  const resolved = page.locator('.hs-zone .hs-thread[data-thread="t2"]');
  await expect(resolved).toHaveClass(/collapsed/);
  await resolved.locator('.hs-thread-head').click();
  await expect(resolved).not.toHaveClass(/collapsed/);
  await expect(resolved).toContainText('Fixed.');
  // The zone sits below the line it is on.
  const lineBox = (await page.locator('.editor.modified .view-line', { hasText: 'line(2);' }).first().boundingBox())!;
  const zoneBox = (await zone.boundingBox())!;
  expect(zoneBox.y).toBeGreaterThanOrEqual(lineBox.y + lineBox.height - 1);
  expect(zoneBox.y).toBeLessThan(lineBox.y + lineBox.height + 30);

  // The outdated one is listed above the diff.
  await expect(page.locator('.pane-comments')).toContainText('1 comment not on these lines');
  await page.locator('.pane-comments-head').click();
  await expect(page.locator('.pane-comments-list')).toContainText('This went away.');
  await expect(page.locator('.pane-comments-list')).toContainText('line 9 of an older version');

  await zone.locator('[data-cmd="openUrl"]').click();
  expect((await sent(page)).find((m) => m.type === 'openUrl')).toEqual({ type: 'openUrl', url: threads[0].url });

  // M hides them, and shows them again.
  await page.locator('.pane-name').click();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press('m');
  await expect.poll(() => debug(page, (d) => d.zones())).toEqual([]);
  await expect(page.locator('.pane-comments')).toBeHidden();
  await page.locator('.comments-toggle').click();
  await expect.poll(() => debug(page, (d) => d.zones())).toEqual(['t1', 't2']);
  expect(problems).toEqual([]);
});

test('files marked as viewed sync with GitHub’s Viewed checkboxes both ways', async ({ page }) => {
  const problems = await open(page, { pr: PR, remote: REMOTE });
  await settled(page);
  const guide = 'docs/guide.md';
  const index = 'packages/core/src/index.ts';
  // What each version looks like here, to stand in for the blobs at the pull request's head.
  await toggleRowViewed(page, 'guide.md');
  await toggleRowViewed(page, 'index.ts');
  const fp = await debug(page, (d) => d.viewed());
  await toggleRowViewed(page, 'guide.md');
  expect(Object.keys(await debug(page, (d) => d.viewed()))).toEqual([index]);

  await hostSend(page, {
    type: 'remoteViewed',
    state: { files: { [guide]: 'viewed', [index]: 'unviewed', 'README.md': 'unviewed' }, headBlobs: { [guide]: fp[guide], [index]: fp[index], 'README.md': 'x' }, synced: {} },
  });
  // Viewed on GitHub: viewed here. Viewed only here: sent to GitHub.
  await expect(row(page, 'guide.md')).toHaveClass(/\bviewed\b/);
  await expect.poll(async () => (await sent(page)).filter((m) => m.type === 'syncViewed')).toEqual([
    { type: 'syncViewed', mark: [index], unmark: [], seen: { [guide]: true, 'README.md': false } },
  ]);
  await expect(page.locator('.viewed-toggle')).toHaveAttribute('title', /Synced with the Viewed checkboxes of #42 on GitHub/);

  // Unchecking here unchecks it on GitHub.
  await toggleRowViewed(page, 'guide.md');
  await expect.poll(async () => (await sent(page)).filter((m) => m.type === 'syncViewed').length).toBe(2);
  expect((await sent(page)).filter((m) => m.type === 'syncViewed')[1]).toEqual({ type: 'syncViewed', mark: [], unmark: [guide], seen: {} });
  expect(problems).toEqual([]);
});

// ---- writing reviews ----

const STATUS = {
  viewer: 'me',
  reviewers: [
    { author: 'grace', state: 'approved' as const },
    { author: 'linus', state: 'requested' as const },
  ],
  checks: {
    state: 'failure' as const,
    runs: [
      { name: 'build', state: 'failure' as const, url: 'https://ci.example.com/1' },
      { name: 'lint', state: 'success' as const },
    ],
    url: 'https://github.com/acme/demo/pull/42/checks',
  },
  description: 'Moves the sources into **packages/core**.',
  canRequestChanges: true,
  canUnapprove: false,
};

const hostReviews = (page: Page) => page.evaluate(() => (window as unknown as { __host: { reviews(): Record<string, unknown>[] } }).__host.reviews());

/** Hovers a line of one side of the diff and clicks the + in its gutter. */
async function commentOn(page: Page, side: 'original' | 'modified', text: string) {
  const line = page.locator(`.editor.${side} .view-line`, { hasText: text }).first();
  await line.hover();
  const box = (await line.boundingBox())!;
  const glyph = page.locator(`.editor.${side} .hs-comment-glyph`);
  await expect(glyph).toHaveCount(1);
  const g = (await glyph.boundingBox())!;
  expect(Math.abs(g.y + g.height / 2 - (box.y + box.height / 2))).toBeLessThan(box.height);
  await glyph.click();
}

test('a review: comments on lines go into it, then it is submitted with a verdict', async ({ page }) => {
  const problems = await open(page, { pr: PR, remote: REMOTE, reviewStatus: STATUS });
  await settled(page);
  // The chip shows the checks failing and the approval; the Review button opens the panel.
  await expect(page.locator('.pr-chip .checks-failure')).toBeVisible();
  await expect(page.locator('.pr-chip .pr-verdict.approved')).toBeVisible();
  await expect(page.locator('.pr-chip')).toHaveAttribute('title', /1 check failing/);
  await expect(page.locator('.review-button')).toHaveText('Review');

  await row(page, 'guide.md').click();
  // The new handle is on the pull request's head, so its lines take comments; the old one isn't on its base (main).
  await expect.poll(() => debug(page, (d) => (d as unknown as { commenting(): unknown }).commenting())).toEqual({ old: false, new: true });
  await commentOn(page, 'modified', 'line(2);');
  const composer = page.locator('.hs-zone .hs-composer');
  await expect(composer).toBeVisible();
  await expect(composer.locator('.hs-composer-where')).toHaveText('Comment on line 5');
  await expect(composer.locator('textarea')).toBeFocused();
  // Keys typed in the box stay in it: "m" doesn't hide the comments, "r" doesn't reset the handles.
  await page.keyboard.type('Rename me, maybe');
  await expect(composer).toBeVisible();
  await composer.locator('[data-composer="suggest"]').click();
  await expect(composer.locator('textarea')).toHaveValue('Rename me, maybe\n```suggestion\n  line(2);\n```\n');
  await composer.locator('[data-composer="primary"]').click();
  await expect.poll(async () => (await hostReviews(page)).at(-1)).toMatchObject({
    type: 'review',
    action: 'addComment',
    now: false,
    body: 'Rename me, maybe\n```suggestion\n  line(2);\n```\n',
    target: { path: 'docs/guide.md', side: 'new', line: 5, anchor: '  line(2);', commitId: tip.id },
  });
  // Now it's a pending comment under its line.
  const pending = page.locator('.hs-zone .hs-thread[data-thread="draft:d1"]');
  await expect(pending).toBeVisible();
  await expect(pending.locator('.hs-tag.pending')).toHaveText('Pending');
  await expect(pending.locator('.hs-code-label')).toHaveText('Suggested change');
  await expect(page.locator('.hs-zone .hs-composer')).toHaveCount(0);
  await expect(page.locator('.review-button .review-count')).toHaveText('1');
  await expect(row(page, 'guide.md').locator('.fl-comments')).toHaveText('1');

  // Edit it.
  await pending.locator('[data-cmd="editDraft"]').click();
  const editor = pending.locator('.hs-composer textarea');
  await expect(editor).toHaveValue(/^Rename me/);
  await editor.fill('Rename this');
  await editor.press('ControlOrMeta+Enter');
  await expect.poll(async () => (await hostReviews(page)).at(-1)).toMatchObject({ action: 'editDraft', id: 'd1', body: 'Rename this' });
  await expect(pending).toContainText('Rename this');

  // A second comment, on several lines: select them, then right-click.
  await commentOn(page, 'modified', 'line(5);');
  await page.locator('.hs-zone .hs-composer textarea').fill('And this one');
  await page.locator('.hs-zone .hs-composer [data-composer="primary"]').click();
  await expect(page.locator('.review-button .review-count')).toHaveText('2');

  // The panel: reviewers, checks, the pending comments, and the verdict.
  await page.locator('.pane-name').click();
  await page.keyboard.press('Shift+R');
  const panel = page.locator('.review-panel');
  await expect(panel).toBeVisible();
  await expect(panel.locator('.rp-title')).toHaveText('Review #42');
  await expect(panel.locator('.rp-status')).toContainText('1 check failing');
  await expect(panel.locator('.rp-status')).toContainText('build');
  await expect(panel.locator('.rv-approved')).toContainText('grace');
  await expect(panel.locator('.rv-requested')).toContainText('linus');
  await panel.locator('[data-rp="description"]').click();
  await expect(panel.locator('.rp-desc strong')).toHaveText('packages/core');
  await expect(panel.locator('.rp-drafts')).toContainText('2 pending comments');
  await expect(panel.locator('[data-rp="submit"]')).toHaveText('Submit review (2 comments)');
  await panel.locator('input[value="requestChanges"]').check();
  await expect(panel.locator('[data-rp="submit"]')).toHaveText('Request changes');
  await panel.locator('.rp-body').fill('A couple of things.');
  await panel.locator('[data-rp="submit"]').click();
  await expect.poll(async () => (await hostReviews(page)).at(-1)).toMatchObject({ action: 'submitReview', event: 'requestChanges', body: 'A couple of things.' });
  await expect(panel).toBeHidden();
  await expect(page.locator('.toast')).toHaveText('Changes requested');
  await expect(page.locator('.review-button .review-count')).toHaveCount(0);
  await expect.poll(() => debug(page, (d) => d.zones())).toEqual(['github:100', 'github:101']);
  expect(problems).toEqual([]);
});

test('conversations can be answered and resolved, and a failed comment keeps its text', async ({ page }) => {
  const threads: ReviewThread[] = [
    { id: 'github:1', path: 'docs/guide.md', side: 'new', line: 5, anchor: '  line(2);', canResolve: true, url: 'https://github.com/acme/demo/pull/42#discussion_r1', comments: [comment('Why `line(2)` here?')] },
  ];
  const problems = await open(page, { pr: PR, remote: REMOTE, threads, reviewError: 'github.com answered 422: Pull request review thread line must be part of the diff' });
  await settled(page);
  await row(page, 'guide.md').click();
  const thread = page.locator('.hs-zone .hs-thread[data-thread="github:1"]');
  await expect(thread).toBeVisible();

  await thread.locator('[data-cmd="replyThread"]').click();
  const box = thread.locator('.hs-composer textarea');
  await expect(box).toBeFocused();
  await page.keyboard.type('Because of the guide.');
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect.poll(async () => (await hostReviews(page)).at(-1)).toMatchObject({ action: 'reply', threadId: 'github:1', body: 'Because of the guide.' });
  await expect(thread).toContainText('1 reply');
  await expect(thread.locator('.hs-composer')).toHaveCount(0);

  await thread.locator('[data-cmd="resolveThread"]').click();
  await expect.poll(async () => (await hostReviews(page)).at(-1)).toMatchObject({ action: 'resolve', threadId: 'github:1', resolved: true });
  await expect(thread.locator('.hs-tag.resolved')).toBeVisible();
  await expect(thread).toHaveClass(/collapsed/);

  // A single comment the host can't post: the error shows, and the text stays.
  await commentOn(page, 'modified', 'line(7);');
  const composer = page.locator('.hs-zone .hs-composer');
  await composer.locator('textarea').fill('Keep me');
  await composer.locator('[data-composer="now"]').click();
  await expect(composer.locator('.hs-composer-error')).toContainText('must be part of the diff');
  await expect(composer.locator('textarea')).toHaveValue('Keep me');
  await composer.locator('[data-composer="cancel"]').click();
  await expect(page.locator('.hs-composer')).toHaveCount(0);
  expect(problems).toEqual([]);
});

test('comments need the pull request’s head on the new side, and its base for the old side', async ({ page }) => {
  const problems = await open(page, { pr: PR, remote: REMOTE });
  await settled(page);
  await page.locator('.query').fill('package.json');
  await row(page, 'package.json').click();
  const commenting = () => debug(page, (d) => (d as unknown as { commenting(): unknown }).commenting());
  await expect.poll(commenting).toEqual({ old: false, new: true });
  // Not on the head: no comments.
  await drag(page, 'new', 11);
  await settled(page);
  await expect.poll(commenting).toEqual({ old: false, new: false });
  await expect(page.locator('.pane-tools .pr-changes')).not.toHaveClass(/\bon\b/);
  // The button puts the handles on the pull request's changes: main's fork point to the head.
  await page.locator('.pane-tools .pr-changes').click();
  await expect.poll(() => debug(page, (d) => d.ordered())).toEqual([fx.upper.base.id, tip.id]);
  await expect(page.locator('.pane-tools .pr-changes')).toHaveClass(/\bon\b/);
  await expect.poll(commenting).toEqual({ old: true, new: true });
  await commentOn(page, 'original', 'version = 0');
  await expect(page.locator('.editor.original .hs-composer .hs-composer-where')).toHaveText('Comment on line 2 of the old side');
  await page.locator('.hs-composer textarea').fill('Old');
  await page.locator('.hs-composer [data-composer="primary"]').click();
  await expect.poll(async () => (await hostReviews(page)).at(-1)).toMatchObject({ action: 'addComment', target: { path: 'package.json', side: 'old', line: 2, anchor: 'export const version = 0;' } });
  await expect(page.locator('.hs-composer')).toHaveCount(0);
  await expect(page.locator('.hs-zone .hs-thread.pending')).toHaveCount(1);
  // Discarding the review takes two clicks.
  await page.keyboard.press('Shift+R');
  const discard = page.locator('.review-panel [data-rp="discard"]');
  await discard.click();
  await expect(discard).toHaveText('Discard 1 comment?');
  await discard.click();
  await expect.poll(async () => (await hostReviews(page)).at(-1)).toMatchObject({ action: 'discardDrafts' });
  await expect(page.locator('.review-panel [data-rp="discard"]')).toHaveCount(0);
  expect(problems).toEqual([]);
});
