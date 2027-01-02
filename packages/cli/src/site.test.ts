import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { HTMX_VERSION } from '@passa/render';
import { describe, expect, it } from 'vitest';
import { grantDates, parseRules } from './deploy.ts';
import { initSite } from './init.ts';
import { buildSite } from './site.ts';

const main = new URL('./main.ts', import.meta.url).pathname;
const site = (files: Record<string, string>) => {
  const root = mkdtempSync(join(tmpdir(), 'passa-cli-'));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
};
const html = (build: ReturnType<typeof buildSite>, path: string) => build.pages.find((p) => p.path === path)?.html ?? '';
const listLayout = { '_layouts/default.html': '<link href="/theme.css" rel="stylesheet">{{{content}}}|{{#pages}}[{{title}}]{{/pages}}' };

describe('without a rules file (R93)', () => {
  const root = site({
    'index.md': '---\ntitle: Home\naccess: public\n---\nSee [[Plan]] and ![logo](logo.png).',
    'post.md': '---\ntitle: Post\naccess: public\ndate: 2026-01-01\n---\nPublic post.',
    'plan.md': '---\ntitle: Plan\n---\nSecret plan. ![chart](secret-chart.png)',
    'logo.png': 'png', 'secret-chart.png': 'png', 'unused.txt': 'x',
    'theme.css': 'body{background:url(img/paper.png)} @import "extra.css";', 'img/paper.png': 'png', 'extra.css': '',
    ...listLayout,
  });
  const build = buildSite(root);

  it('builds only pages marked access: public', () => {
    expect(build.access).toBe('front-matter');
    expect(build.pages.map((p) => p.path).sort()).toEqual(['index.html', 'post/index.html']);
    expect(build.skippedPages).toEqual(['plan.md']);
    for (const p of build.pages) expect(p.html).not.toContain('Secret');
  });

  it('counts links to pages that aren\'t public, without calling them problems', () => {
    expect(build.linksToSkipped).toBe(1);
    expect(build.problems).toEqual([]);
    expect(html(build, 'index.html')).toContain('<span class="wikilink missing">Plan</span>');
  });

  it('copies only files the built pages use, following stylesheets', () => {
    expect(build.files).toEqual(['extra.css', 'img/paper.png', 'logo.png', 'theme.css']);
    expect(build.skippedFiles).toEqual(expect.arrayContaining(['secret-chart.png', 'unused.txt']));
  });

  it('builds everything with --include-private, without a feed', () => {
    const all = buildSite(root, { includePrivate: true });
    expect(all.access).toBe('everything');
    expect(all.pages.map((p) => p.path)).toContain('plan/index.html');
    expect(all.files).toContain('secret-chart.png');
    expect(all.feed).toBeUndefined();
  });
});

describe('the .well-known folder (RFC 8615)', () => {
  it('publishes the site\'s own .well-known/ at its top, and no other dot names', () => {
    const root = site({
      'index.md': '---\ntitle: Home\naccess: public\n---\nHi.',
      '.well-known/security.txt': 'Contact: mailto:security@example.com\n',
      '.well-known/.DS_Store': 'x', '.env': 'SECRET=1', '.git/config': 'x', 'docs/.well-known/security.txt': 'x',
      '_site.yml': 'access:\n  /: [public]\n',
    });
    const build = buildSite(root);
    expect(build.files).toContain('.well-known/security.txt');
    expect(build.files.filter((f) => f.split('/').some((s) => s.startsWith('.')))).toEqual(['.well-known/security.txt']);
  });

  it('keeps .well-known/ files out of a build when the rules don\'t make them public', () => {
    const files = { 'index.md': '---\ntitle: Home\n---\nHi.', '.well-known/security.txt': 'Contact: mailto:security@example.com\n' };
    expect(buildSite(site({ ...files, '_site.yml': 'access:\n  /: private\n' })).files).toEqual([]);
    const opened = buildSite(site({ ...files, '_site.yml': 'access:\n  /: private\n  /.well-known/: [public]\n' }));
    expect(opened.files).toEqual(['.well-known/security.txt']);
    expect(opened.problems).toEqual([]);
  });
});

describe('with a rules file', () => {
  const root = site({
    '_passa/access.yml': '- { path: /, access: [public] }\n- { path: /notes/, access: private }\n',
    'index.md': '# Home',
    'post.md': '---\ntitle: Post\n---\nPublic.',
    'notes/plan.md': '---\ntitle: Secret plan\naccess: public\n---\nPrivate, whatever the front matter says.',
    ...listLayout,
  });
  const build = buildSite(root);

  it('decides access by the rules, ignoring front matter', () => {
    expect(build.access).toBe('rules');
    expect(build.pages.map((p) => p.path)).not.toContain('notes/plan/index.html');
    expect(build.skippedPages).toEqual(['notes/plan.md']);
    for (const p of build.pages) expect(p.html).not.toContain('Secret');
  });

  it('never serves the rules file or other _passa files', () => {
    expect(build.files.some((f) => f.startsWith('_passa/'))).toBe(false);
  });
});

describe('refusals, as a publish would', () => {
  it('refuses a page that would replace a plain file', () => {
    const build = buildSite(site({ 'plan.md': '---\naccess: public\n---\nA', 'plan/index.html': '<p>B</p>' }));
    expect(build.refusing.map((p) => p.kind)).toContain('conflict');
  });

  it('refuses a page marked private that the rules make public, until confirmed', () => {
    const root = site({ '_passa/access.yml': '- { path: /, access: [public] }\n', 'a.md': '---\naccess: private\n---\nA' });
    expect(buildSite(root).refusing.map((p) => p.kind)).toEqual(['access-private-made-public']);
    expect(buildSite(root, { confirmPublic: true }).refusing).toEqual([]);
  });
});

describe('access declared in _site.yml (M6 R150)', () => {
  it('builds the pages its files make public, without a rules file or front matter on every page', () => {
    const build = buildSite(site({
      '_site.yml': 'title: Course\ntiers: [gold]\naccess:\n  /: [public]\n  /members/: [gold]\n',
      'index.md': '# Home',
      'about.md': '# About',
      'members/lesson.md': '# Lesson',
      'members/free.md': '---\naccess: public\n---\n# Free',
    }));
    expect(build.access).toBe('rules');
    expect(build.pages.map((p) => p.path).sort()).toEqual(['about/index.html', 'index.html', 'members/free/index.html']);
    expect(build.skippedPages).toEqual(['members/lesson.md']);
  });
});

describe('passa init', () => {
  it('starts a site that builds as it is, and never overwrites', () => {
    const root = mkdtempSync(join(tmpdir(), 'passa-init-'));
    expect(initSite(root)).toEqual(['_site.yml', 'index.md', 'first-post.md']);
    const build = buildSite(root);
    expect(build.fromMarkdown).toBe(2);
    expect(build.problems).toEqual([]);
    expect(() => initSite(root)).toThrow(/already exist/);
  });
});

describe('the passa command', () => {
  const run = (...args: string[]) => spawnSync(process.execPath, [main, ...args], { encoding: 'utf8' });

  it('check reports a page whose front matter can\'t be read, rather than quietly leaving it out', () => {
    const r = run('check', site({ 'a.md': '---\naccess: public\n---\nFine.', 'b.md': '---\ndescription: One: two\naccess: public\n---\nLost.' }));
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/b\.md: front matter isn't valid YAML .*needs quotes, such as description: "One: two"\. It's left out, since it can't say access: public\./);
  });

  it('check exits 1 when there are problems, 0 when there are none', () => {
    expect(run('check', site({ 'a.md': '---\naccess: public\n---\n[[Nowhere]]' })).status).toBe(1);
    expect(run('check', site({ 'a.md': '---\naccess: public\n---\nFine.' })).status).toBe(0);
  });

  it('render writes the site, and only replaces a folder it built', () => {
    const root = site({ 'a.md': '---\naccess: public\n---\nHello.' });
    const out = mkdtempSync(join(tmpdir(), 'passa-out-'));
    expect(run('render', root, '--out', out).status).toBe(0);
    expect(readFileSync(join(out, 'a/index.html'), 'utf8')).toContain('Hello.');
    expect(run('render', root, '--out', out).status).toBe(0); // its own build: replaced
    const other = site({ 'keep.txt': 'mine' });
    const refused = run('render', root, '--out', other);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('wasn\'t built by passa');
    expect(existsSync(join(other, 'keep.txt'))).toBe(true);
  });

  it('render draws a social card beside each page, as Passa would', () => {
    const root = site({ 'a.md': '---\ntitle: Card test\naccess: public\n---\nHello.' });
    const out = mkdtempSync(join(tmpdir(), 'passa-out-'));
    const r = run('render', root, '--out', out);
    expect(r.stdout).toMatch(/with \d+ social cards?/);
    const page = readFileSync(join(out, 'a/index.html'), 'utf8');
    const card = /og:image" content="http:\/\/localhost:4321\/(a\/_card-[0-9a-f]{20}\.png)"/.exec(page)?.[1] ?? '';
    expect(readFileSync(join(out, card)).subarray(1, 4).toString()).toBe('PNG');
  });

  it('theme guide prints the contract', () => {
    expect(run('theme', 'guide').stdout).toContain('# Passa theme guide');
  });
});

describe('access options', () => {
  it('turn --public, --private and --rule into rules', () => {
    expect(parseRules({ public: true })).toEqual([{ path: '/', access: ['public'] }]);
    expect(parseRules({ private: true })).toEqual([]);
    expect(parseRules({ rule: ['/=public', '/notes/=private'] })).toEqual([{ path: '/', access: ['public'] }, { path: '/notes/', access: 'private' }]);
    expect(parseRules({})).toBeUndefined();
    expect(parseRules({ rule: ['/lessons/=gold, silver'] })).toEqual([{ path: '/lessons/', access: ['gold', 'silver'] }]);
    expect(() => parseRules({ rule: ['public'] })).toThrow(/<path>=<access>/);
  });
});

describe('grant dates (M6 R158)', () => {
  const now = new Date('2026-11-07T10:00:00Z');
  it('turn --from, --expires and --for into a start and an end', () => {
    expect(grantDates({}, now)).toEqual({});
    expect(grantDates({ from: '2026-12-01', expires: '2026-12-31' }, now)).toEqual({ starts_at: '2026-12-01T00:00:00Z', expires_at: '2026-12-31T23:59:59Z' });
    expect(grantDates({ for: '30d' }, now)).toEqual({ expires_at: '2026-12-07T10:00:00.000Z' });
    expect(grantDates({ for: '2w' }, now)).toEqual({ expires_at: '2026-11-21T10:00:00.000Z' });
    expect(grantDates({ from: '2026-12-01', for: '6m' }, now)).toEqual({ starts_at: '2026-12-01T00:00:00Z', expires_at: '2027-06-01T00:00:00.000Z' });
    expect(grantDates({ for: '1y' }, now)).toEqual({ expires_at: '2027-11-07T10:00:00.000Z' });
  });

  it('refuses both an end and a duration, and durations it can\'t read', () => {
    expect(() => grantDates({ expires: '2026-12-31', for: '30d' }, now)).toThrow(/Choose one/);
    expect(() => grantDates({ for: '30' }, now)).toThrow(/--for takes/);
    expect(() => grantDates({ from: 'soon', for: '30d' }, now)).toThrow(/--from takes/);
  });
});

describe('HTMX (M7 R173)', () => {
  it('ships the version render names, which passa serve serves', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { dependencies: Record<string, string> };
    expect(pkg.dependencies['htmx.org']).toBe(HTMX_VERSION);
    const file = createRequire(import.meta.url).resolve('htmx.org/dist/htmx.min.js');
    expect(JSON.parse(readFileSync(join(dirname(file), '..', 'package.json'), 'utf8'))).toMatchObject({ version: HTMX_VERSION });
  });
});
