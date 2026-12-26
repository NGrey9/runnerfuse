import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const DOCS_DIR = path.join(ROOT, 'docs');

function loadBrowserCalc() {
  const sandbox = { module: { exports: {} }, exports: {} };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(fs.readFileSync(path.join(DOCS_DIR, 'app.js'), 'utf8'), sandbox, {
    filename: 'docs/app.js',
  });
  return sandbox.module.exports;
}

const calc = loadBrowserCalc();

const HTML_FILES = ['index.html', 'privacy.html', 'terms.html', 'refund.html'];
const ALL_DOCS_FILES = [...HTML_FILES, 'styles.css', 'app.js'];

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

function inspectHtmlDocument(html, fileLabel) {
  assert.match(html, /^<!DOCTYPE html>/i, `${fileLabel}: missing <!DOCTYPE html>`);
  assert.match(html, /<html\b[^>]*\blang="en"/i, `${fileLabel}: missing <html lang="en">`);
  assert.match(html, /<meta\b[^>]*charset="UTF-8"/i, `${fileLabel}: missing UTF-8 charset meta`);
  assert.match(html, /<meta\b[^>]*name="viewport"/i, `${fileLabel}: missing viewport meta`);
  assert.match(html, /<title>[^<]+<\/title>/i, `${fileLabel}: missing <title>`);

  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '<script></script>')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '<style></style>');

  const stack = [];
  const tagRegex = /<\/?([a-zA-Z][a-zA-Z0-9-]*)(?:\s[^<>]*?)?\/?>/g;
  let match;
  while ((match = tagRegex.exec(cleaned)) !== null) {
    const full = match[0];
    const tag = match[1].toLowerCase();
    if (VOID_TAGS.has(tag) || full.endsWith('/>')) continue;
    if (full.startsWith('</')) {
      assert.ok(stack.length > 0, `${fileLabel}: unexpected closing tag </${tag}>`);
      const popped = stack.pop();
      assert.equal(popped, tag, `${fileLabel}: mismatched closing tag </${tag}>, expected </${popped}>`);
    } else {
      stack.push(tag);
    }
  }
  assert.deepEqual(stack, [], `${fileLabel}: unclosed HTML tags: ${stack.join(', ')}`);

  const h1Matches = cleaned.match(/<h1\b/gi) || [];
  assert.equal(h1Matches.length, 1, `${fileLabel}: expected exactly 1 <h1>, found ${h1Matches.length}`);

  const ids = new Set();
  const idRegex = /\bid="([^"]+)"/g;
  while ((match = idRegex.exec(cleaned)) !== null) {
    assert.ok(!ids.has(match[1]), `${fileLabel}: duplicate id="${match[1]}"`);
    ids.add(match[1]);
  }

  const refs = [];
  const refRegex = /\b(href|src)="([^"]+)"/g;
  while ((match = refRegex.exec(cleaned)) !== null) {
    refs.push({ attr: match[1], value: match[2] });
  }

  return { ids, refs };
}

function listFilesRecursive(dir, isRoot = true) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name === '.git' || entry.name === 'node_modules' || (isRoot && entry.name === 'dist')) {
        continue;
      }
      results.push(...listFilesRecursive(path.join(dir, entry.name), false));
    } else {
      results.push(path.join(dir, entry.name));
    }
  }
  return results;
}

test('Required OpenSSF, GitHub Marketplace, Docker, Action & GitHub Pages files exist cleanly', () => {
  const requiredFiles = [
    'LICENSE',
    'README.md',
    'SECURITY.md',
    'CONTRIBUTING.md',
    'CHANGELOG.md',
    '.gitignore',
    '.env.example',
    'Dockerfile',
    '.dockerignore',
    'github-app-manifest.json',
    'package.json',
    'package-lock.json',
    '.github/workflows/ci.yml',
    'action/action.yml',
    'action/dist/index.mjs',
    'docs/.nojekyll',
    'docs/index.html',
    'docs/privacy.html',
    'docs/terms.html',
    'docs/refund.html',
    'docs/styles.css',
    'docs/app.js',
  ];

  for (const rel of requiredFiles) {
    assert.ok(fs.existsSync(path.join(ROOT, rel)), `Missing required file: ${rel}`);
  }

  assert.equal(fs.statSync(path.join(DOCS_DIR, '.nojekyll')).size, 0, 'docs/.nojekyll must be 0 bytes');

  execFileSync(process.execPath, ['--check', path.join(DOCS_DIR, 'app.js')], { stdio: 'pipe' });
  execFileSync(process.execPath, ['--check', path.join(ROOT, 'action/dist/index.mjs')], { stdio: 'pipe' });

  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'github-app-manifest.json'), 'utf8'));
  assert.equal(manifest.name, 'RunnerFuse');
  assert.equal(manifest.url, 'https://ngrey9.github.io/runnerfuse/');
  assert.equal(manifest.default_permissions.actions, 'write');
  assert.deepEqual(manifest.default_events, ['workflow_run', 'workflow_job', 'push']);
});

test('All docs/ HTML pages have balanced tags, zero broken links, and GitHub Pages subpath-safe ./ URLs', () => {
  const parsedByFile = new Map();

  for (const file of HTML_FILES) {
    const html = fs.readFileSync(path.join(DOCS_DIR, file), 'utf8');
    const parsed = inspectHtmlDocument(html, `docs/${file}`);
    assert.ok(parsed.ids.has('nav-toggle'), `docs/${file}: missing #nav-toggle`);
    assert.ok(parsed.ids.has('primary-nav'), `docs/${file}: missing #primary-nav`);
    parsedByFile.set(file, parsed);
  }

  for (const [file, { ids, refs }] of parsedByFile.entries()) {
    for (const { attr, value } of refs) {
      assert.ok(!value.startsWith('http://'), `docs/${file}: insecure http:// link ${value}`);
      assert.ok(!value.startsWith('javascript:'), `docs/${file}: forbidden javascript: link ${value}`);
      assert.ok(!value.startsWith('/'), `docs/${file}: root-absolute path breaks /runnerfuse/ subpath: ${attr}="${value}"`);

      if (value.startsWith('mailto:')) {
        assert.match(value, /^mailto:nguyennhanqng123@gmail\.com(\?.*)?$/, `docs/${file}: unexpected mailto ${value}`);
        continue;
      }

      if (value.startsWith('https://')) {
        const u = new URL(value);
        const disallowedHosts = [
          ['example', 'com'].join('.'),
          ['runnerfuse', 'dev'].join('.'),
          ['api', 'runnerfuse', 'dev'].join('.'),
          ['buy', 'polar', 'sh'].join('.'),
          ['polar', 'sh'].join('.'),
        ];
        assert.ok(
          !disallowedHosts.includes(u.hostname),
          `docs/${file}: unowned or fake external host in ${attr}="${value}"`
        );
        continue;
      }

      if (value.startsWith('#')) {
        assert.ok(ids.has(value.slice(1)), `docs/${file}: broken in-page anchor ${value}`);
        continue;
      }

      assert.ok(value.startsWith('./'), `docs/${file}: local link must start with ./ (${attr}="${value}")`);
      const [targetWithDot, hash] = value.split('#');
      const targetRel = targetWithDot.slice(2);
      assert.ok(fs.existsSync(path.join(DOCS_DIR, targetRel)), `docs/${file}: broken local target ${value}`);
      if (hash && parsedByFile.has(targetRel)) {
        assert.ok(parsedByFile.get(targetRel).ids.has(hash), `docs/${file}: missing cross-page anchor ${value}`);
      }
    }
  }
});

test('Zero innerHTML, inline handlers/styles, external CDNs, or trackers in docs/', () => {
  const appJs = fs.readFileSync(path.join(DOCS_DIR, 'app.js'), 'utf8');
  for (const sink of [/\binnerHTML\b/i, /\bouterHTML\b/i, /\binsertAdjacentHTML\s*\(/i, /\bdocument\.write\s*\(/i, /\beval\s*\(/, /\bnew\s+Function\s*\(/]) {
    assert.doesNotMatch(appJs, sink, `docs/app.js matched forbidden sink ${sink}`);
  }

  const forbiddenCdn = [
    /fonts\.googleapis\.com/i, /fonts\.gstatic\.com/i, /cdnjs\.cloudflare\.com/i,
    /cdn\.jsdelivr\.net/i, /unpkg\.com/i, /googletagmanager\.com/i, /google-analytics\.com/i,
  ];
  for (const file of ALL_DOCS_FILES) {
    const content = fs.readFileSync(path.join(DOCS_DIR, file), 'utf8');
    for (const pat of forbiddenCdn) {
      assert.doesNotMatch(content, pat, `docs/${file}: matched forbidden external CDN/tracker ${pat}`);
    }
  }

  for (const file of HTML_FILES) {
    const html = fs.readFileSync(path.join(DOCS_DIR, file), 'utf8');
    assert.doesNotMatch(html, /\bon[a-z]+\s*=/i, `docs/${file}: inline event handler forbidden`);
    assert.doesNotMatch(html, /\bstyle\s*=/i, `docs/${file}: inline style attribute forbidden`);
    assert.doesNotMatch(html, /<script\b[^>]*src="https?:/i, `docs/${file}: external script forbidden`);
    assert.doesNotMatch(html, /<link\b[^>]*href="https?:/i, `docs/${file}: external stylesheet forbidden`);
  }
});

test('Repository hygiene: zero local paths, placeholders, unowned domains, fake Polar URLs, or secrets', () => {
  const files = listFilesRecursive(ROOT);
  const forbiddenPatterns = [
    new RegExp(['Make', 'Moneyv2'].join(''), 'i'),
    new RegExp(['C:', 'Users', ''].join('\\\\'), 'i'),
    new RegExp(['d:', 'projects', ''].join('\\\\'), 'i'),
    new RegExp('\\b' + ['Y', 'OUR_'].join('') + '[A-Z0-9_]+\\b'),
    new RegExp('\\b' + ['TO', 'DO'].join('') + '\\b'),
    new RegExp('\\b' + ['FIX', 'ME'].join('') + '\\b'),
    new RegExp('\\b' + ['T', 'BD'].join('') + '\\b'),
    new RegExp(['runnerfuse', '\\.dev'].join(''), 'i'),
    new RegExp(['example', '\\.com'].join(''), 'i'),
    new RegExp(['buy\\.', 'polar\\.sh'].join(''), 'i'),
    new RegExp(['polar', '_cl_'].join(''), 'i'),
    new RegExp(['gh', 'p_'].join('') + '[A-Za-z0-9]{20,}'),
    new RegExp(['github', '_pat_'].join('') + '[A-Za-z0-9_]{20,}'),
    new RegExp(['AK', 'IA'].join('') + '[0-9A-Z]{16}'),
    new RegExp(['Verifier', ' Audit #'].join(''), 'i'),
  ];

  for (const fullPath of files) {
    if (path.basename(fullPath) === 'package-lock.json') continue;
    const content = fs.readFileSync(fullPath, 'utf8');
    const rel = path.relative(ROOT, fullPath);
    for (const pat of forbiddenPatterns) {
      assert.doesNotMatch(content, pat, `${rel}: matched forbidden hygiene pattern ${pat}`);
    }
  }

  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  const license = fs.readFileSync(path.join(ROOT, 'LICENSE'), 'utf8');
  const indexHtml = fs.readFileSync(path.join(DOCS_DIR, 'index.html'), 'utf8');
  const privacyHtml = fs.readFileSync(path.join(DOCS_DIR, 'privacy.html'), 'utf8');
  const termsHtml = fs.readFileSync(path.join(DOCS_DIR, 'terms.html'), 'utf8');

  for (const [label, text] of [
    ['README.md', readme],
    ['docs/index.html', indexHtml],
    ['docs/privacy.html', privacyHtml],
    ['docs/terms.html', termsHtml],
  ]) {
    assert.ok(text.includes('Nguyen Thanh Nhan'), `${label}: missing real maintainer name`);
    assert.ok(text.includes('nguyennhanqng123@gmail.com'), `${label}: missing real maintainer email`);
    assert.ok(text.includes('https://github.com/NGrey9/runnerfuse'), `${label}: missing repo URL`);
    assert.ok(text.includes('https://ngrey9.github.io/veristack-studio/'), `${label}: missing studio URL`);
  }
  assert.ok(license.includes('MIT License'), 'LICENSE missing MIT header');
  assert.ok(license.includes('2026 Nguyen Thanh Nhan / VeriStack Studio'), 'LICENSE missing copyright holder');
});

test('Interactive AI CI Loop Cost Calculator produces exact BigInt GitHub Actions math', () => {
  const macBurn = calc.calculateLoopBurn({
    runner: 'macos-std',
    minutesPerJob: 15,
    matrixJobs: 8,
    loopRuns: 40,
    breakerCutoffRuns: 6,
  });
  assert.equal(macBurn.perRunMinutes, 120);
  assert.equal(macBurn.perRunUsd, '$9.60');
  assert.equal(macBurn.runawayUsd, '$384.00');
  assert.equal(macBurn.protectedUsd, '$57.60');
  assert.equal(macBurn.savedUsd, '$326.40');

  const linuxBurn = calc.calculateLoopBurn({
    runner: 'linux-2',
    minutesPerJob: 10,
    matrixJobs: 5,
    loopRuns: 20,
    breakerCutoffRuns: 6,
  });
  assert.equal(linuxBurn.perRunUsd, '$0.40');
  assert.equal(linuxBurn.runawayUsd, '$8.00');
  assert.equal(linuxBurn.protectedUsd, '$2.40');
  assert.equal(linuxBurn.savedUsd, '$5.60');
});

test('Zero-dependency Companion GitHub Action enforces local macOS and max-attempt guards offline', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-verify-action-'));
  try {
    const outPath = path.join(tmpDir, 'out.txt');
    const sumPath = path.join(tmpDir, 'sum.md');
    fs.writeFileSync(outPath, '', 'utf8');
    fs.writeFileSync(sumPath, '', 'utf8');

    const macRes = spawnSync(process.execPath, [path.join(ROOT, 'action/dist/index.mjs')], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GITHUB_OUTPUT: outPath,
        GITHUB_STEP_SUMMARY: sumPath,
        GITHUB_REPOSITORY: 'NGrey9/runnerfuse',
        GITHUB_WORKFLOW: 'CI',
        GITHUB_REF_NAME: 'main',
        GITHUB_ACTOR: 'claude-code',
        GITHUB_RUN_ATTEMPT: '1',
        RUNNER_OS: 'macOS',
        INPUT_BLOCK_MACOS: 'true',
      },
    });
    assert.equal(macRes.status, 1, 'Expected macOS 10x local guard to exit 1');
    assert.match(macRes.stderr, /RunnerFuse Circuit Breaker/);

    const okRes = spawnSync(process.execPath, [path.join(ROOT, 'action/dist/index.mjs')], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GITHUB_OUTPUT: outPath,
        GITHUB_STEP_SUMMARY: sumPath,
        GITHUB_REPOSITORY: 'NGrey9/runnerfuse',
        GITHUB_WORKFLOW: 'CI',
        GITHUB_REF_NAME: 'main',
        GITHUB_ACTOR: 'NGrey9',
        GITHUB_RUN_ATTEMPT: '1',
        RUNNER_OS: 'Linux',
        INPUT_BLOCK_MACOS: 'true',
        INPUT_MAX_ATTEMPT: '5',
      },
    });
    assert.equal(okRes.status, 0, 'Expected clean Linux run #1 to exit 0');
    assert.match(okRes.stdout, /RunnerFuse Preflight/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
