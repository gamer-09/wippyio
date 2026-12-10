#!/usr/bin/env node
/**
 * sync-projects.js
 *
 * Reads projects.json from storage-packed, strips heavy fields, detects GitHub
 * repos, and captures screenshots of web-based projects using system Chrome.
 * Also runs Python web apps (Flask / FastAPI / Django / http.server) and
 * captures Python desktop GUIs (Tkinter / Qt / wx / pygame) on Windows.
 *
 * Usage:
 *   node sync-projects.js                          (sync data only)
 *   node sync-projects.js --screenshots             (sync + capture screenshots)
 *   node sync-projects.js ../storage-packed         (explicit path)
 *   node sync-projects.js ../storage-packed --screenshots
 *   node sync-projects.js --screenshots --only id1,id2   (capture only these ids)
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');

// ---------------------------------------------------------------------------
// Parse arguments
// ---------------------------------------------------------------------------

const args = process.argv.slice(2);
const captureScreenshots = args.includes('--screenshots');

function flagValue(flag) {
  const inline = args.find((a) => a.startsWith(flag + '='));
  if (inline) return inline.slice(flag.length + 1);
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : null;
}

const onlyIds = (() => {
  const raw = flagValue('--only');
  if (!raw) return null;
  const ids = raw.split(',').map((s) => s.trim()).filter(Boolean);
  return ids.length ? new Set(ids) : null;
})();

const explicitPath = args.find((a, i) => !a.startsWith('-') && args[i - 1] !== '--only');

let sourceDir;
if (explicitPath) {
  sourceDir = path.resolve(explicitPath);
} else {
  sourceDir = path.resolve(__dirname, '..', 'storage-packed');
}

const sourceFile = path.join(sourceDir, 'data', 'projects.json');
const projectsDir = path.join(sourceDir, 'data', 'projects');
const outFile = path.join(__dirname, 'data', 'projects.json');
const screenshotsDir = path.join(__dirname, 'data', 'screenshots');

if (!fs.existsSync(sourceFile)) {
  console.error(`❌  Source file not found: ${sourceFile}`);
  console.error('   node sync-projects.js /path/to/storage-packed [--screenshots]');
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Gradient fallbacks
// ---------------------------------------------------------------------------

const GRADIENT_PALETTES = [
  ['#ff6b35', '#ff9f1c'],
  ['#9b5de5', '#c084fc'],
  ['#00bbf9', '#38bdf8'],
  ['#00e5a0', '#34d399'],
  ['#ff006e', '#f43f5e'],
  ['#e05520', '#f97316'],
  ['#06b6d4', '#22d3ee'],
  ['#ffc857', '#fbbf24'],
];

const PROJECT_EMOJIS = {
  'web': '🌐', 'api': '⚡', 'server': '🖥️', 'app': '📱',
  'game': '🎮', 'bot': '🤖', 'chat': '💬', 'mail': '📧',
  'security': '🔒', 'camera': '📷', 'music': '🎵', 'video': '🎬',
  'photo': '📸', 'weather': '🌤️', 'timer': '⏱️', 'quiz': '❓',
  'todo': '✅', 'note': '📝', 'search': '🔍', 'share': '🔗',
  'qr': '📱', 'countdown': '🕐', 'calendar': '📅', 'recipe': '🍳',
  'shop': '🛒', 'blog': '✍️', 'portfolio': '💼', 'manga': '📚',
  'phone': '📱', 'organizer': '📂', 'dashboard': '📊', 'finance': '💰',
  'health': '❤️', 'fitness': '💪', 'travel': '✈️', 'movie': '🎬',
  'book': '📚', 'news': '📰', 'ai': '🧠', 'data': '📈', 'test': '🧪',
};

function getProjectEmoji(name, fileTypes) {
  const lower = (name || '').toLowerCase();
  for (const [kw, em] of Object.entries(PROJECT_EMOJIS)) {
    if (lower.includes(kw)) return em;
  }
  if (fileTypes && fileTypes.some((f) => ['html', 'css', 'js'].includes((f.name || '').toLowerCase()))) return '🌐';
  if (fileTypes && fileTypes.some((f) => ['py'].includes((f.name || '').toLowerCase()))) return '🐍';
  return '📁';
}

function getGradientPalette(id) {
  let hash = 0;
  for (let i = 0; i < id.length; i++) hash = ((hash << 5) - hash + id.charCodeAt(i)) | 0;
  return GRADIENT_PALETTES[Math.abs(hash) % GRADIENT_PALETTES.length];
}

// ---------------------------------------------------------------------------
// Find system Chrome
// ---------------------------------------------------------------------------

function findChrome() {
  const candidates = [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Python helpers
// ---------------------------------------------------------------------------

const PY_ENTRY_NAMES = ['app.py', 'server.py', 'main.py', 'manage.py', 'wsgi.py', 'asgi.py', 'run.py'];
const SKIP_DIRS = new Set(['node_modules', '.git', 'vendor', '.venv', 'venv', 'env', '__pycache__', 'site-packages']);

let cachedPython;
function findPythonExecutable() {
  if (cachedPython !== undefined) return cachedPython;
  const candidates = [
    { cmd: 'python', args: [] },
    { cmd: 'python3', args: [] },
    { cmd: 'py', args: ['-3'] },
  ];
  for (const c of candidates) {
    try {
      execFileSync(c.cmd, [...c.args, '--version'], { stdio: 'ignore', timeout: 5000 });
      cachedPython = c;
      return c;
    } catch {}
  }
  cachedPython = null;
  return null;
}

function findVenvPython(cwd) {
  const candidates = process.platform === 'win32'
    ? ['.venv/Scripts/python.exe', 'venv/Scripts/python.exe', 'env/Scripts/python.exe']
    : ['.venv/bin/python', 'venv/bin/python', 'env/bin/python'];
  for (const rel of candidates) {
    const p = path.join(cwd, rel);
    if (fs.existsSync(p)) return { cmd: p, args: [] };
  }
  return null;
}

function pythonCanImport(py, mod, cwd) {
  try {
    execFileSync(py.cmd, [...py.args, '-c', `import ${mod}`], { cwd, stdio: 'ignore', timeout: 15000 });
    return true;
  } catch {
    return false;
  }
}

function ensurePythonDeps(py, cwd, framework) {
  const mod = { flask: 'flask', fastapi: 'fastapi', django: 'django' }[framework];
  if (!mod || pythonCanImport(py, mod, cwd)) return;
  const reqFile = path.join(cwd, 'requirements.txt');
  if (!fs.existsSync(reqFile)) return;
  console.log(`   📦  Installing Python deps for ${path.basename(cwd)}...`);
  try {
    execFileSync(py.cmd, [...py.args, '-m', 'pip', 'install', '-r', reqFile, '--disable-pip-version-check', '-q'], {
      cwd,
      timeout: 180000,
      stdio: 'ignore',
    });
  } catch (e) {
    console.log(`   ⚠️  pip install failed: ${String(e.message).slice(0, 80)}`);
  }
}

// Returns { framework, appVar } or null. Deliberately ignores bare words like
// "uvicorn" inside comments/prompts — it requires a real import or constructor.
function detectPythonFramework(file, content) {
  if (
    file === 'manage.py' ||
    /DJANGO_SETTINGS_MODULE|from\s+django|import\s+django|django\.core/.test(content)
  ) {
    return { framework: 'django', appVar: null };
  }
  const fastapiVar = content.match(/(\w+)\s*=\s*FastAPI\s*\(/);
  if (fastapiVar || /from\s+fastapi\s+import|import\s+fastapi|FastAPI\s*\(|from\s+uvicorn\s+import|import\s+uvicorn|uvicorn\.run\s*\(/.test(content)) {
    return { framework: 'fastapi', appVar: fastapiVar ? fastapiVar[1] : 'app' };
  }
  const flaskVar = content.match(/(\w+)\s*=\s*Flask\s*\(/);
  if (flaskVar || /from\s+flask\s+import|import\s+flask|Flask\s*\(/.test(content)) {
    return { framework: 'flask', appVar: flaskVar ? flaskVar[1] : 'app' };
  }
  if (/from\s+http\.server\s+import|import\s+http\.server|HTTPServer|SimpleHTTPRequestHandler/.test(content)) {
    return { framework: 'http.server', appVar: null };
  }
  return null;
}

function hasPythonServerFile(dir) {
  return PY_ENTRY_NAMES.some((f) => fs.existsSync(path.join(dir, f)));
}

function readHead(file, maxBytes = 65536) {
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(maxBytes);
    const n = fs.readSync(fd, buf, 0, maxBytes, 0);
    fs.closeSync(fd);
    return buf.toString('utf8', 0, n);
  } catch {
    return '';
  }
}

function findPythonFiles(dir, results, depth, maxDepth) {
  if (depth > maxDepth) return;
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isFile() && /\.py$/i.test(e.name)) {
        results.push(full);
      } else if (e.isDirectory() && !SKIP_DIRS.has(e.name)) {
        findPythonFiles(full, results, depth + 1, maxDepth);
      }
    }
  } catch {}
}

function killProcessTree(proc) {
  if (!proc || proc.killed || proc.exitCode !== null) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', timeout: 10000 });
    } catch {}
  } else {
    try { process.kill(-proc.pid, 'SIGTERM'); } catch {
      try { proc.kill('SIGTERM'); } catch {}
    }
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

(async () => {
  console.log(`📖  Reading ${sourceFile}`);
  const raw = fs.readFileSync(sourceFile, 'utf8');
  const db = JSON.parse(raw);

  if (!Array.isArray(db.projects)) {
    console.error('❌  projects.json does not contain a projects array.');
    process.exit(1);
  }

  if (captureScreenshots) {
    fs.mkdirSync(screenshotsDir, { recursive: true });
  }

  let browser = null;
  if (captureScreenshots) {
    const chromePath = findChrome();
    if (!chromePath) {
      console.error('⚠️  Chrome not found. Screenshot capture skipped.');
    } else {
      console.log(`📸  Using Chrome: ${chromePath}`);
      try {
        const puppeteer = require('puppeteer-core');
        browser = await puppeteer.launch({
          executablePath: chromePath,
          headless: 'new',
          args: [
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-dev-shm-usage',
            '--disable-gpu',
            '--window-size=1280,800',
          ],
        });
        console.log('📸  Browser launched');
      } catch (err) {
        if (err.code === 'MODULE_NOT_FOUND') {
          console.error('⚠️  puppeteer-core not installed. Run: npm install puppeteer-core');
          console.error('   Using gradient fallbacks for all projects.');
        } else {
          console.error(`⚠️  Could not launch Chrome: ${err.message}`);
        }
      }
    }
  }

  const slimProjects = [];
  let screenshotCount = 0;
  let desktopCount = 0;
  let gradientCount = 0;
  let sanitizedCount = 0;

  // Keep values that vanish on a transient API failure (e.g. GitHub's
  // unauthenticated rate limit) instead of blanking them in the output.
  const previousProjects = new Map();
  try {
    const prev = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    for (const p of prev.projects || []) previousProjects.set(p.id, p);
  } catch {}

  for (const p of db.projects) {
    const completionStatus = normalizeCompletion(p.completionStatus);
    const githubUrl = await detectGitHubUrl(p);

    // Check repo visibility (public/private)
    let repoVisibility = '';
    if (githubUrl) {
      repoVisibility = await checkRepoVisibility(githubUrl);
      if (!repoVisibility) {
        const prev = previousProjects.get(p.id);
        if (prev && prev.githubUrl === githubUrl) repoVisibility = prev.repoVisibility || '';
      }
    }

    // Detect if project was updated after creation
    const isUpdated = detectUpdate(p);

    // Strip LLM chatter from summaries (e.g. "The previous response was complete...")
    const rawSummary = p.summary || '';
    const summary = sanitizeSummary(rawSummary);
    if (summary !== rawSummary) sanitizedCount++;

    // Check for existing screenshot first
    let screenshotFile = '';
    const existingJpg = path.join(screenshotsDir, `${p.id}.jpg`);
    const existingSvg = path.join(screenshotsDir, `${p.id}.svg`);

    const shouldCapture = captureScreenshots && (!onlyIds || onlyIds.has(p.id));

    // If the project has been updated on disk, we force a new screenshot to capture theme/code changes
    const forceRefresh = isUpdated && fs.existsSync(existingJpg) && shouldCapture;

    if (fs.existsSync(existingJpg) && !forceRefresh) {
      screenshotFile = `data/screenshots/${p.id}.jpg`;
    } else if (shouldCapture) {
      // Web projects: static HTML, Node dev server, or Python web framework.
      const webEntry = findWebEntry(p.id);
      if (webEntry && browser) {
        screenshotFile = await captureScreenshot(browser, p.id, webEntry);
        if (screenshotFile) screenshotCount++;
      }

      // Native Python GUI projects (Tkinter / Qt / wx / pygame). Tried when
      // there is no web entry, or when the web capture failed — a real GUI is
      // still better than a gradient card.
      if (!screenshotFile) {
        const desktopEntry = findDesktopEntry(p.id);
        if (desktopEntry) {
          screenshotFile = await captureDesktopApp(p.id, desktopEntry);
          if (screenshotFile) desktopCount++;
        }
      }
    }

    // Only generate a gradient fallback if no real screenshot exists
    if (!screenshotFile) {
      if (fs.existsSync(existingSvg)) {
        screenshotFile = `data/screenshots/${p.id}.svg`;
      } else if (shouldCapture) {
        screenshotFile = generateGradientCard(p.id, p.name, p.topFileTypes);
        gradientCount++;
      }
    }

    slimProjects.push({
      id: p.id,
      name: p.name,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
      status: p.status,
      completionStatus,
      completionReason: p.completionReason || '',
      summary,
      acceptedAt: p.acceptedAt || null,
      fileCount: p.fileCount || 0,
      totalBytes: p.totalBytes || 0,
      totalSizeLabel: p.totalSizeLabel || '0 B',
      topLanguages: (p.topLanguages || []).slice(0, 8),
      topFileTypes: (p.topFileTypes || []).slice(0, 12),
      githubUrl: githubUrl || '',
      repoVisibility,
      isUpdated,
      thumbnail: screenshotFile || '',
    });
  }

  slimProjects.sort((a, b) => {
    const dateA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
    const dateB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
    return dateB - dateA;
  });

  const outDb = { projects: slimProjects };
  fs.mkdirSync(path.join(__dirname, 'data'), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(outDb, null, 2));

  if (browser) await browser.close();

  const originalKB = Math.round(Buffer.byteLength(raw) / 1024);
  const slimKB = Math.round(Buffer.byteLength(JSON.stringify(outDb)) / 1024);
  const withRepo = slimProjects.filter((p) => p.githubUrl).length;
  const withThumb = slimProjects.filter((p) => p.thumbnail).length;

  console.log(`✅  Wrote ${slimProjects.length} projects to ${outFile}`);
  console.log(`    ${originalKB} KB → ${slimKB} KB  (${Math.round((1 - slimKB / originalKB) * 100)}% smaller)`);
  console.log(`    ${withRepo} project(s) with GitHub repos detected`);
  if (captureScreenshots) {
    console.log(`    ${screenshotCount} web screenshot(s), ${desktopCount} desktop screenshot(s), ${gradientCount} gradient fallback(s)`);
  }
  console.log(`    ${withThumb} project(s) with thumbnails`);
  if (sanitizedCount > 0) {
    console.log(`    🧹  ${sanitizedCount} summary(ies) sanitized (LLM chatter removed)`);
  }
})();

// ---------------------------------------------------------------------------
// Web entry detection
// ---------------------------------------------------------------------------

function findWebEntry(projectId) {
  const projectRoot = path.join(projectsDir, projectId, 'files');
  if (!fs.existsSync(projectRoot)) return null;

  const entries = fs.readdirSync(projectRoot, { withFileTypes: true });
  let projectDir = projectRoot;
  if (entries.length === 1 && entries[0].isDirectory()) {
    projectDir = path.join(projectRoot, entries[0].name);
  }

  // --- Pass 1: standard candidates in the project root ---
  const candidates = [
    'public/index.html',
    'index.html',
    'public/index.htm',
    'dist/index.html',
    'build/index.html',
    'src/index.html',
    'static/index.html',
  ];

  for (const c of candidates) {
    const full = path.join(projectDir, c);
    if (fs.existsSync(full)) {
      return { dir: projectDir, entry: full, prefix: path.dirname(c) };
    }
  }

  // --- Pass 2: Vite/React projects — try building ---
  const pkgPath = path.join(projectDir, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg.scripts?.build) {
        return { dir: projectDir, entry: null, needsBuild: true };
      }
    } catch {}
  }

  // --- Pass 3: search recursively for HTML files ---
  const allHtml = [];
  findAnyHtml(projectDir, allHtml, 0, 2); // Reduced depth from 4 to 2 to prevent hangs
  if (allHtml.length > 0) {
    const scored = allHtml.map((p) => {
      const rel = path.relative(projectDir, p).toLowerCase();
      let s = 0;
      if (/^dist[/\\\\]index/i.test(rel)) s += 20;
      if (/^build[/\\\\]index/i.test(rel)) s += 18;
      if (/^public[/\\\\]index/i.test(rel)) s += 16;
      if (/^client[/\\\\].*index/i.test(rel)) s += 15;
      if (/^src[/\\\\]index/i.test(rel)) s += 14;
      if (/^templates[/\\\\]index/i.test(rel)) s += 13;
      if (/index\.html$/i.test(rel)) s += 10;
      if (/extension|plugin|addon/i.test(rel)) s -= 20;
      if (/popup\.html$/i.test(rel)) s -= 15;
      if (/options\.html$/i.test(rel)) s -= 15;
      if (/test|spec|demo/i.test(rel)) s -= 10;
      const dirOf = path.dirname(p);
      if (fs.existsSync(path.join(dirOf, 'package.json'))) s += 5;
      if (fs.existsSync(path.join(dirOf, 'app.py'))) s += 5;
      if (fs.existsSync(path.join(dirOf, 'server.js'))) s += 5;
      return { file: p, score: s };
    });
    scored.sort((a, b) => b.score - a.score);
    const best = scored[0];
    const htmlDir = path.dirname(best.file);
    const serverRoot = findServerRoot(htmlDir, projectDir);
    const prefix = path.relative(serverRoot, htmlDir);
    return {
      dir: serverRoot,
      entry: best.file,
      prefix: prefix === '.' ? '' : prefix.replace(/\\/g, '/'),
    };
  }

  return null;
}

// Walk up from a directory to find the nearest dir with a server (package.json dev/start, Python framework)
function findServerRoot(fromDir, stopAt) {
  let dir = fromDir;
  while (dir && dir !== path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, 'package.json'))) {
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
        if (pkg.scripts?.dev || pkg.scripts?.start) return dir;
      } catch {}
    }
    // A Python entry with a real framework marker makes this the server root.
    // Check stopAt too — it is often the actual app root (e.g. templates/ → app/).
    for (const f of PY_ENTRY_NAMES) {
      const p = path.join(dir, f);
      if (!fs.existsSync(p)) continue;
      if (detectPythonFramework(f, readHead(p))) return dir;
    }
    if (dir === stopAt) break;
    dir = path.dirname(dir);
  }
  // Fallback: use the HTML dir itself
  return fromDir;
}

function findIndexHtml(dir, results, depth, maxDepth) {
  if (depth > maxDepth) return;
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isFile() && /^index\.html?$/i.test(e.name)) {
        results.push(full);
      } else if (e.isDirectory() && !['node_modules', '.git', 'vendor', '.venv'].includes(e.name)) {
        findIndexHtml(full, results, depth + 1, maxDepth);
      }
    }
  } catch {}
}

function findAnyHtml(dir, results, depth, maxDepth) {
  if (depth > maxDepth) return;
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isFile() && /\.html?$/i.test(e.name)) {
        results.push(full);
      } else if (e.isDirectory() && !['node_modules', '.git', 'vendor', '.venv'].includes(e.name)) {
        findAnyHtml(full, results, depth + 1, maxDepth);
      }
    }
  } catch {}
}

// ---------------------------------------------------------------------------
// Screenshot capture
// ---------------------------------------------------------------------------

async function captureScreenshot(browser, projectId, webEntry) {
  const outPath = path.join(screenshotsDir, `${projectId}.jpg`);

  if (!webEntry.entry) return '';
  const { execSync } = require('child_process');

  // ---- Step 1: Determine what kind of project this is ----
  // Walk up from the HTML dir to find the nearest package.json
  const serverRoot = findServerRoot(path.dirname(webEntry.entry), webEntry.dir);
  let hasPackageJson = fs.existsSync(path.join(serverRoot, 'package.json'));
  let hasPythonServer = hasPythonServerFile(serverRoot);
  let hasNodeModules = fs.existsSync(path.join(serverRoot, 'node_modules'));
  let actualServerRoot = serverRoot;

  // If package.json found but no node_modules, check subdirectories
  if (hasPackageJson && !hasNodeModules) {
    try {
      for (const e of fs.readdirSync(serverRoot, { withFileTypes: true })) {
        if (e.isDirectory() && !['node_modules', '.git', 'vendor', '.venv'].includes(e.name)) {
          const subPkg = path.join(serverRoot, e.name, 'package.json');
          const subNm = path.join(serverRoot, e.name, 'node_modules');
          if (fs.existsSync(subPkg) && fs.existsSync(subNm)) {
            actualServerRoot = path.join(serverRoot, e.name);
            hasNodeModules = true;
            break;
          }
        }
      }
    } catch {}
  }

  const isAlreadyBuilt = /[/\\](dist|build)[/\\]/.test(webEntry.entry);

  let serveDir = null;
  let serverProcess = null;
  let port;

  // ---- Step 2: If already in dist/build, just serve statically ----
  if (isAlreadyBuilt) {
    serveDir = path.dirname(webEntry.entry);
  }

  // ---- Step 3: If Vite/React with node_modules, build then serve dist/ ----
  if (!serveDir && hasPackageJson && hasNodeModules && !isAlreadyBuilt) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(actualServerRoot, 'package.json'), 'utf8'));
      if (pkg.scripts?.build) {
        console.log(`   🔨  Building ${projectId}...`);
        try {
          execSync('npm run build', { cwd: actualServerRoot, timeout: 120000, stdio: 'pipe' });
        } catch (e) {
          console.log(`   ⚠️  Build failed: ${e.message?.slice(0, 60)}`);
        }
        // Look for dist/index.html or build/index.html
        for (const dp of ['dist/index.html', 'build/index.html']) {
          if (fs.existsSync(path.join(actualServerRoot, dp))) {
            serveDir = path.join(actualServerRoot, path.dirname(dp));
            break;
          }
        }
      }
    } catch {}
  }

  // ---- Step 4: If has package.json with dev/start but no node_modules, skip server ----
  // (Can't run without deps — fall through to static serving of the HTML dir)

  // ---- Step 5: Try running a Node or Python server ----
  if (!serveDir && (hasPythonServer || (hasPackageJson && hasNodeModules))) {
    const needsServer = await detectNeedsServer({ dir: actualServerRoot, entry: webEntry.entry });
    // A plain http.server project is already static HTML — static serving is
    // safer and avoids side effects from running an arbitrary server.py.
    if (needsServer && needsServer.framework !== 'http.server') {
      const result = await startProjectServer({ dir: actualServerRoot, entry: webEntry.entry }, needsServer);
      if (result) {
        serverProcess = result.proc;
        port = result.port;
      }
    }
  }

  // ---- Step 6: Fallback — static serve the HTML directory ----
  if (!port) {
    // A raw Jinja template is not a rendered page. If the real server did not
    // start, screenshotting the source is worse than a gradient fallback.
    const entryHead = readHead(webEntry.entry, 4000);
    const looksLikeJinja =
      /\{%\s*(extends|block|include|import|from|macro)\b/.test(entryHead) ||
      /\{\{\s*url_for\s*\(/.test(entryHead) ||
      /\{\{\s*(?:config|request|session|g)\./.test(entryHead);
    if (looksLikeJinja) {
      console.log(`   ⚠️  ${projectId}: raw template without a running server — skipping`);
      return '';
    }

    if (!serveDir) {
      serveDir = path.dirname(webEntry.entry);
    }
    const staticServer = await startSafeServer(serveDir);
    port = staticServer.address().port;
    // Store for cleanup
    if (!serverProcess) serverProcess = null;
    webEntry._staticServer = staticServer;
  }

  // ---- Step 7: Screenshot ----
  // Build the URL: if serving statically, point to the specific HTML file
  let screenshotUrl = `http://127.0.0.1:${port}`;
  if (serverProcess) {
    // Some servers return JSON/API output at "/" and serve the UI elsewhere
    // (e.g. /ui). Probe for the page instead of screenshotting a data dump.
    const pageUrl = await findAppPageUrl(port, actualServerRoot, webEntry.entry, webEntry.prefix);
    if (pageUrl) screenshotUrl = pageUrl;
  } else if (serveDir) {
    // Static serving — navigate to the specific HTML file relative to serveDir
    const htmlRel = path.relative(serveDir, webEntry.entry).replace(/\\/g, '/');
    if (htmlRel && !htmlRel.startsWith('..')) {
      screenshotUrl = `http://127.0.0.1:${port}/${htmlRel}`;
    }
  }

  const page = await browser.newPage();
  try {
    await page.setViewport({ width: 1280, height: 800 });
    try {
      await page.goto(screenshotUrl, { waitUntil: 'domcontentloaded', timeout: 25000 });
    } catch (err) {
      // Slow pages (e.g. external API calls on load) may still have rendered
      // content. Keep the screenshot if there is a real document, else fail.
      const html = await page.content().catch(() => '');
      if (!html || html.length < 200) throw err;
    }
    // Give client-side rendering and late fonts/images a moment to settle.
    await new Promise((r) => setTimeout(r, 2500));
    await page.screenshot({ path: outPath, type: 'jpeg', quality: 80 });
    console.log(`   📸  Captured: ${projectId}`);
    return `data/screenshots/${projectId}.jpg`;
  } catch (err) {
    console.log(`   ⚠️  Screenshot failed: ${projectId} — ${err.message.slice(0, 60)}`);
    return '';
  } finally {
    await page.close().catch(() => {});
    if (webEntry._staticServer) webEntry._staticServer.close();
    if (serverProcess) {
      killProcessTree(serverProcess);
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}

// ---------------------------------------------------------------------------
// Project server detection & startup
// ---------------------------------------------------------------------------

async function detectNeedsServer(webEntry) {
  // Check dir and parent directories for server files
  const checkDirs = [webEntry.dir];
  // Also check 1-3 levels up (e.g. if HTML is in templates/ or client/dist/)
  let up = webEntry.dir;
  for (let i = 0; i < 3; i++) {
    up = path.dirname(up);
    if (up && up !== path.dirname(up)) checkDirs.push(up);
  }

  for (const dir of checkDirs) {
    // Python web frameworks (Flask / FastAPI / Django / http.server)
    for (const f of PY_ENTRY_NAMES) {
      const p = path.join(dir, f);
      if (!fs.existsSync(p)) continue;
      const info = detectPythonFramework(f, readHead(p));
      if (!info) continue;
      return {
        type: 'python',
        file: f,
        module: path.basename(f, '.py'),
        cwd: dir,
        ...info,
      };
    }

    // Node.js projects with package.json
    const pkgPath = path.join(dir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        const scripts = pkg.scripts || {};
        // Skip HTTPS servers (self-signed certs cause browser warnings and hangs)
        const serverFile = path.join(dir, 'server.js');
        if (fs.existsSync(serverFile)) {
          const serverCode = fs.readFileSync(serverFile, 'utf8');
          if (/https|selfsigned|certificate|createServer.*https/i.test(serverCode)) {
            return null; // Skip — use static serving instead
          }
        }
        // Prefer dev server (Vite, etc.) over start
        if (scripts.dev) return { type: 'node', cmd: 'npm run dev', cwd: dir, framework: 'node' };
        if (scripts.start) return { type: 'node', cmd: 'npm start', cwd: dir, framework: 'node' };
      } catch {}
    }
  }

  return null;
}

async function startProjectServer(webEntry, serverInfo) {
  const { spawn } = require('child_process');
  const dir = webEntry.dir;
  const cwd = serverInfo.cwd || dir;
  const preferredPort = await findFreePort();

  const env = {
    ...process.env,
    PORT: String(preferredPort),
    FLASK_RUN_PORT: String(preferredPort),
    PYTHONUNBUFFERED: '1',
    FORCE_COLOR: '0',
  };

  let launch;
  if (serverInfo.type === 'python') {
    const py = findVenvPython(cwd) || findPythonExecutable();
    if (!py) {
      console.log('   ⚠️  Python executable not found');
      return null;
    }

    ensurePythonDeps(py, cwd, serverInfo.framework);

    const moduleName = serverInfo.module || path.basename(serverInfo.file, '.py');
    const entryFile = path.join(cwd, serverInfo.file);
    if (serverInfo.framework === 'django') {
      launch = {
        cmd: py.cmd,
        args: [...py.args, entryFile, 'runserver', `127.0.0.1:${preferredPort}`, '--noreload'],
      };
    } else if (serverInfo.framework === 'fastapi') {
      launch = {
        cmd: py.cmd,
        args: [
          ...py.args, '-m', 'uvicorn',
          `${moduleName}:${serverInfo.appVar || 'app'}`,
          '--host', '127.0.0.1', '--port', String(preferredPort),
        ],
      };
    } else if (serverInfo.framework === 'flask') {
      env.FLASK_APP = `${moduleName}:${serverInfo.appVar || 'app'}`;
      launch = {
        cmd: py.cmd,
        args: [
          ...py.args, '-m', 'flask', '--app', env.FLASK_APP,
          'run', '--host', '127.0.0.1', '--port', String(preferredPort),
        ],
      };
    } else {
      // Generic Python server — run the file; it may choose its own port.
      launch = { cmd: py.cmd, args: [...py.args, entryFile] };
    }
  } else if (serverInfo.type === 'node') {
    const cmd = serverInfo.cmd;
    const isNpm = cmd.startsWith('npm');
    // "npm run dev" and "npm start" both become ["run", script]
    const script = cmd.replace(/^npm\s+(?:run\s+)?/, '');
    // For Vite, pass --port flag so it uses our port
    const isVite = /vite/i.test(cmd);
    const args = isNpm ? ['run', ...script.split(/\s+/)] : cmd.split(' ');
    if (isVite) args.push('--port', String(preferredPort));
    launch = { cmd: isNpm ? 'npm' : 'node', args };
  } else {
    return null;
  }

  // Servers often ignore PORT and hardcode 3000/5000/8000, so we probe common
  // ports too — but only ones that were free before launch. Otherwise a server
  // that failed to start could "become ready" by connecting to an unrelated
  // local service and we would screenshot the wrong page.
  const candidates = [preferredPort, 5000, 3000, 8000, 8080, 5001, 3001, 8501, 7000, 8081];
  const busyPorts = new Set();
  for (const p of candidates) {
    if (await canConnect(p, 250)) busyPorts.add(p);
  }

  let proc;
  try {
    // npm is npm.cmd on Windows and cannot be spawned without a shell.
    const needsShell = process.platform === 'win32' && launch.cmd === 'npm';
    const cmd = needsShell ? [launch.cmd, ...launch.args].join(' ') : launch.cmd;
    proc = spawn(cmd, needsShell ? [] : launch.args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      shell: needsShell,
      detached: process.platform !== 'win32',
    });
  } catch (e) {
    console.log(`   ⚠️  Could not start server: ${String(e.message).slice(0, 60)}`);
    return null;
  }

  const state = { text: '', exited: false };
  proc.stdout?.on('data', (d) => { state.text += d.toString(); });
  proc.stderr?.on('data', (d) => { state.text += d.toString(); });
  proc.on('exit', () => { state.exited = true; });
  proc.on('error', (e) => {
    state.text += ` ${e.code || e.message}`;
    state.exited = true;
  });

  // Wait for the server to be ready (up to 20s for Python + deps)
  const port = await waitForServerPort(proc, state, candidates, busyPorts, 20000);
  if (!port) {
    const tail = state.text
      .replace(/\s+/g, ' ')
      .replace(/A complete log of this run can be found in:.*$/i, '')
      .trim()
      .slice(-140);
    console.log(`   ⚠️  Server did not become ready — using static fallback${tail ? ` (${tail})` : ''}`);
    killProcessTree(proc);
    return null;
  }

  return { proc, port };
}

function findFreePort() {
  return new Promise((resolve) => {
    const srv = require('net').createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function canConnect(port, timeoutMs = 1000) {
  return new Promise((resolve) => {
    const sock = require('net').createConnection({ port, host: '127.0.0.1' });
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch {}
      resolve(value);
    };
    sock.on('connect', () => finish(true));
    sock.on('error', () => finish(false));
    sock.setTimeout(timeoutMs, () => finish(false));
  });
}

async function waitForServerPort(proc, state, candidates, busyPorts, timeoutMs) {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (state.exited) return 0;
    // Prefer the port the server actually announces (Flask, uvicorn, Vite).
    const match = state.text.match(/(?:https?:\/\/[^\s:]+:|port\s+)(\d{2,5})/i);
    const ordered = match ? [Number(match[1]), ...candidates] : candidates;
    for (const port of [...new Set(ordered)]) {
      if (busyPorts.has(port)) continue;
      if (await canConnect(port)) return port;
    }
    await new Promise((r) => setTimeout(r, 500));
  }

  return 0;
}

// Fetches a URL and reports status/content-type plus a slice of the body.
function probePage(port, pathname, timeoutMs = 2500) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathname, timeout: timeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { if (body.length < 200000) body += chunk; });
      res.on('end', () => resolve({
        status: res.statusCode,
        type: String(res.headers['content-type'] || ''),
        location: res.headers.location,
        body,
      }));
      res.on('error', () => resolve(null));
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

// A running server may answer "/" with JSON (health/API output) and host the
// UI on a sub-path (e.g. /ui). Try the likely page URLs and return the first
// real HTML document, so we never screenshot a raw data dump.
async function findAppPageUrl(port, serverRoot, entryFile, prefix) {
  const candidates = [];
  const add = (p) => { if (p && !candidates.includes(p)) candidates.push(p); };

  add('/');
  const relDir = path.relative(serverRoot, path.dirname(entryFile)).replace(/\\/g, '/');
  for (const rel of [prefix, relDir]) {
    if (!rel || rel === '.') continue;
    add(path.posix.join('/', rel));
    add(path.posix.join('/', rel, 'index.html'));
  }
  for (const p of ['/index.html', '/ui', '/ui/', '/dashboard', '/app', '/home']) add(p);

  const looksLikePage = (res) =>
    res && res.status === 200 && /text\/html/i.test(res.type) && res.body.length > 300;

  for (const p of candidates) {
    const res = await probePage(port, p);
    if (!res) continue;
    if (res.status >= 300 && res.status < 400 && res.location) {
      // Resolve relative redirects without normalising away a trailing slash
      // (/ui/ → "/ui/" stays a directory URL rather than looping on /ui).
      const baseDir = p.endsWith('/') ? p : path.posix.dirname(p);
      const loc = res.location.startsWith('http')
        ? res.location
        : (res.location.startsWith('/') ? res.location : path.posix.join(baseDir, res.location));
      if (looksLikePage(await probePage(port, loc))) {
        return `http://127.0.0.1:${port}${loc}`;
      }
      continue;
    }
    if (looksLikePage(res)) return `http://127.0.0.1:${port}${p}`;
  }
  return '';
}

// Safe HTTP server — filters out node_modules and .git, auto-closes after 30s
function startSafeServer(dir) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      let url;
      try { url = decodeURIComponent(req.url.split('?')[0]); } catch { url = req.url.split('?')[0]; }
      // Block node_modules and .git
      if (url.includes('node_modules') || url.includes('.git')) {
        res.writeHead(403); res.end(); return;
      }
      let filePath = path.join(dir, url);
      if (filePath.endsWith('/')) filePath = path.join(filePath, 'index.html');
      // Prevent path traversal
      if (!filePath.startsWith(dir)) { res.writeHead(403); res.end(); return; }
      if (!fs.existsSync(filePath)) { res.writeHead(404); res.end(); return; }
      // If it's a directory, serve index.html
      if (fs.statSync(filePath).isDirectory()) {
        filePath = path.join(filePath, 'index.html');
        if (!fs.existsSync(filePath)) { res.writeHead(404); res.end(); return; }
      }
      const ext = path.extname(filePath).toLowerCase();
      const mimes = {
        '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript',
        '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg',
        '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff': 'font/woff',
        '.woff2': 'font/woff2', '.ttf': 'font/ttf',
      };
      res.writeHead(200, { 'Content-Type': mimes[ext] || 'application/octet-stream' });
      fs.createReadStream(filePath).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
    server.on('error', reject);
    // Auto-close safety net
    setTimeout(() => { try { server.close(); } catch {} }, 30000);
  });
}

// ---------------------------------------------------------------------------
// Desktop (native GUI) capture
// ---------------------------------------------------------------------------

function detectGuiFramework(content) {
  if (/\bimport\s+tkinter\b|\bfrom\s+tkinter\s+import\b/.test(content)) return 'tkinter';
  if (/\bPyQt6\b/.test(content)) return 'PyQt6';
  if (/\bPyQt5\b/.test(content)) return 'PyQt5';
  if (/\bPySide6\b/.test(content)) return 'PySide6';
  if (/\bPySide2\b/.test(content)) return 'PySide2';
  if (/\bimport\s+wx\b|\bfrom\s+wx\b/.test(content)) return 'wx';
  if (/\bimport\s+pygame\b|\bfrom\s+pygame\b/.test(content)) return 'pygame';
  return null;
}

function projectRootFor(projectId) {
  const projectRoot = path.join(projectsDir, projectId, 'files');
  if (!fs.existsSync(projectRoot)) return null;
  let dir = projectRoot;
  try {
    const entries = fs.readdirSync(projectRoot, { withFileTypes: true });
    if (entries.length === 1 && entries[0].isDirectory()) {
      dir = path.join(projectRoot, entries[0].name);
    }
  } catch {
    return null;
  }
  return dir;
}

// Finds the launcher for a native Python GUI. Returns { file, framework } or null.
function findDesktopEntry(projectId) {
  if (process.platform !== 'win32') return null;

  const root = projectRootFor(projectId);
  if (!root) return null;

  const pyFiles = [];
  findPythonFiles(root, pyFiles, 0, 3);
  if (!pyFiles.length) return null;

  const rel = (f) => path.relative(root, f).replace(/\\/g, '/');
  const infos = [];
  let projectFramework = null;
  let hasWeb = false;

  for (const file of pyFiles.slice(0, 120)) {
    const content = readHead(file);
    if (!content) continue;
    const framework = detectGuiFramework(content);
    const web = detectPythonFramework(path.basename(file), content);
    if (framework && !projectFramework) projectFramework = framework;
    // Only a real entry point counts as a web app — a Flask helper/test deep
    // in the tree should not disable desktop capture.
    if (web && web.framework !== 'http.server' && (!rel(file).includes('/') || /if\s+__name__\s*==/.test(content))) {
      hasWeb = true;
    }
    infos.push({ file, content, gui: Boolean(framework) });
  }

  // A web app or a plain script collection is not a desktop app.
  if (!projectFramework || hasWeb) return null;

  const isRoot = (f) => !rel(f).includes('/');
  const hasMain = (c) => /if\s+__name__\s*==\s*['"]__main__['"]/.test(c);
  const preferred = ['run.py', 'main.py', 'app.py', 'gui.py', 'gui_main.py'];
  const score = (i) => {
    const name = path.basename(i.file).toLowerCase();
    let s = 0;
    if (i.gui) s += 40;
    if (hasMain(i.content)) s += 30;
    if (isRoot(i.file)) s += 20;
    if (preferred.includes(name)) s += 15;
    if (name === 'run.py') s += 5;
    if (/test|spec|build|setup|install|create_icons|selftest/i.test(name)) s -= 60;
    return s;
  };

  infos.sort((a, b) => score(b) - score(a));
  const best = infos[0];
  return best && score(best) > 0 ? { file: best.file, framework: projectFramework } : null;
}

function ensureDesktopDeps(py, cwd, framework, reqFile) {
  if (!framework || framework === 'tkinter') return; // stdlib
  if (pythonCanImport(py, framework, cwd)) return;
  if (!fs.existsSync(reqFile)) return;
  console.log(`   📦  Installing Python GUI deps for ${path.basename(cwd)}...`);
  try {
    execFileSync(py.cmd, [...py.args, '-m', 'pip', 'install', '-r', reqFile, '--disable-pip-version-check', '-q'], {
      cwd,
      timeout: 180000,
      stdio: 'ignore',
    });
  } catch (e) {
    console.log(`   ⚠️  pip install failed: ${String(e.message).slice(0, 80)}`);
  }
}

async function captureDesktopApp(projectId, desktopEntry) {
  const outPath = path.join(screenshotsDir, `${projectId}.jpg`);

  const cwd = path.dirname(desktopEntry.file);
  const py = findVenvPython(cwd) || findPythonExecutable();
  if (!py) {
    console.log('   ⚠️  Python executable not found');
    return '';
  }

  ensureDesktopDeps(py, cwd, desktopEntry.framework, path.join(cwd, 'requirements.txt'));

  const helper = path.join(__dirname, 'scripts', 'capture-window.ps1');
  if (!fs.existsSync(helper)) {
    console.log('   ⚠️  scripts/capture-window.ps1 is missing — desktop capture skipped');
    return '';
  }

  const { spawn } = require('child_process');
  let proc;
  try {
    proc = spawn(py.cmd, [...py.args, desktopEntry.file], {
      cwd,
      env: { ...process.env, PYTHONUNBUFFERED: '1' },
      stdio: 'ignore',
      windowsHide: true,
    });
  } catch (e) {
    console.log(`   ⚠️  Could not launch ${projectId}: ${String(e.message).slice(0, 60)}`);
    return '';
  }

  try {
    execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', helper,
      '-ProcessId', String(proc.pid),
      '-Out', outPath,
      '-TimeoutMs', '25000',
      '-SettleMs', '2000',
    ], { stdio: 'pipe', timeout: 45000, windowsHide: true });

    if (fs.existsSync(outPath)) {
      console.log(`   🖥️  Captured desktop: ${projectId}`);
      return `data/screenshots/${projectId}.jpg`;
    }
    console.log(`   ⚠️  Desktop capture produced no file: ${projectId}`);
    return '';
  } catch (err) {
    const msg = (err.stderr ? err.stderr.toString() : '') || String(err.message || '');
    console.log(`   ⚠️  Desktop capture failed: ${projectId} — ${msg.trim().slice(0, 80)}`);
    return '';
  } finally {
    killProcessTree(proc);
    await new Promise((r) => setTimeout(r, 400));
  }
}

// ---------------------------------------------------------------------------
// Gradient card generation
// ---------------------------------------------------------------------------

function generateGradientCard(projectId, name, fileTypes) {
  const palette = getGradientPalette(projectId);
  const emoji = getProjectEmoji(name, fileTypes);
  const initials = name.split(/[\s_-]+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('');

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400" viewBox="0 0 640 400">
  <defs>
    <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="${palette[0]}"/>
      <stop offset="100%" stop-color="${palette[1]}"/>
    </linearGradient>
    <filter id="grain">
      <feTurbulence type="fractalNoise" baseFrequency="0.6" numOctaves="3"/>
      <feColorMatrix type="saturate" values="0"/>
      <feBlend in="SourceGraphic" mode="multiply" result="blend"/>
      <feComponentTransfer><feFuncA type="linear" slope="0.08"/></feComponentTransfer>
      <feComposite in2="SourceGraphic" operator="in"/>
    </filter>
  </defs>
  <rect width="640" height="400" fill="url(#bg)"/>
  <rect width="640" height="400" filter="url(#grain)" opacity="0.3"/>
  <circle cx="520" cy="80" r="120" fill="white" opacity="0.06"/>
  <circle cx="100" cy="340" r="80" fill="white" opacity="0.05"/>
  <text x="320" y="180" text-anchor="middle" font-size="64" fill="white" opacity="0.9">${emoji}</text>
  <text x="320" y="240" text-anchor="middle" font-family="system-ui,sans-serif" font-size="28" font-weight="700" fill="white" opacity="0.95">${escSvg(name.length > 30 ? name.slice(0, 28) + '…' : name)}</text>
  <text x="320" y="275" text-anchor="middle" font-family="monospace" font-size="16" fill="white" opacity="0.5">${escSvg(initials)}</text>
</svg>`;

  const outPath = path.join(screenshotsDir, `${projectId}.svg`);
  fs.writeFileSync(outPath, svg);
  return `data/screenshots/${projectId}.svg`;
}

function escSvg(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ---------------------------------------------------------------------------
// GitHub detection
// ---------------------------------------------------------------------------

async function detectGitHubUrl(project) {
  const projectRoot = path.join(projectsDir, project.id, 'files');
  if (!fs.existsSync(projectRoot)) return '';

  // --- Pass 1: Check source JSON first (Highest Priority) ---
  if (project.githubUrl && typeof project.githubUrl === 'string' && project.githubUrl.trim().startsWith('http')) {
    return project.githubUrl.trim();
  }

  // --- Pass 2: Deep .git config search ---
  const gitConfigPath = findFile(projectRoot, /\.git[\\/]config$/i);
  if (gitConfigPath) {
    const url = await extractGitConfigUrl(gitConfigPath);
    if (url) return url;
  }

  // --- Pass 3: package.json ---
  const pkgPath = findFile(projectRoot, /package\.json$/i, /node_modules/);
  if (pkgPath) {
    const url = await extractPackageJsonUrl(pkgPath);
    if (url) return url;
  }

  // --- Pass 4: Broad text search ---
  const mdFiles = findFiles(projectRoot, /\.(md|txt)$/i, /node_modules/).slice(0, 15);
  for (const mdFile of mdFiles) {
    const url = await extractGitHubUrlFromText(mdFile);
    if (url) return url;
  }

  return '';
}

function findFile(root, pattern, exclude) {
  try {
    const entries = fs.readdirSync(root, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(root, entry.name);
      if (entry.isFile() && pattern.test(entry.name) && (!exclude || !exclude.test(full))) return full;
      if (entry.isDirectory() && entry.name !== 'node_modules' && entry.name !== '.git') {
        const found = findFile(full, pattern, exclude);
        if (found) return found;
      }
    }
    const gitDir = path.join(root, '.git');
    if (fs.existsSync(gitDir) && pattern.test('.git/config')) {
      const configPath = path.join(gitDir, 'config');
      if (fs.existsSync(configPath)) return configPath;
    }
  } catch {}
  return '';
}

function findFiles(root, pattern, exclude) {
  const results = [];
  try {
    const entries = fs.readdirSync(root, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(root, entry.name);
      if (entry.isFile() && pattern.test(entry.name) && (!exclude || !exclude.test(full))) results.push(full);
      if (entry.isDirectory() && entry.name !== 'node_modules' && entry.name !== '.git') {
        results.push(...findFiles(full, pattern, exclude));
      }
    }
  } catch {}
  return results;
}

async function extractGitConfigUrl(filePath) {
  try {
    const text = await fsp.readFile(filePath, 'utf8');
    const originBlock = text.match(/\[remote\s+"origin"\]([\s\S]*?)(?:\n\[|$)/i);
    const block = originBlock ? originBlock[1] : text;
    const urlMatch = block.match(/url\s*=\s*(.+)/i);
    if (urlMatch) return parseGitHubUrl(urlMatch[1].trim());
  } catch {}
  return '';
}

async function extractPackageJsonUrl(filePath) {
  try {
    const text = await fsp.readFile(filePath, 'utf8');
    const pkg = JSON.parse(text);
    const repo = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url;
    if (repo) return parseGitHubUrl(repo);
  } catch {}
  return '';
}

async function extractGitHubUrlFromText(filePath) {
  try {
    const text = await fsp.readFile(filePath, 'utf8');
    const match = text.match(/https?:\/\/github\.com\/[^/\s)]+\/[^/\s).#]+(?:\.git)?/i);
    if (match) return parseGitHubUrl(match[0]);
  } catch {}
  return '';
}

function parseGitHubUrl(raw) {
  if (!raw) return '';
  const cleaned = raw.replace(/^git\+/, '').replace(/^url\s*=\s*/i, '').trim();
  const https = cleaned.match(/^https?:\/\/(?:[^/@\s]+@)?github\.com[:/]([^/\s]+)\/([^/\s#?]+?)(?:\.git)?(?:[/?#].*)?$/i);
  if (https) return `https://github.com/${https[1]}/${https[2]}`;
  const ssh = cleaned.match(/^git@github\.com:([^/\s]+)\/([^/\s#?]+?)(?:\.git)?$/i);
  if (ssh) return `https://github.com/${ssh[1]}/${ssh[2]}`;
  const short = cleaned.match(/^([^/\s]+)\/([^/\s#?]+?)(?:\.git)?$/i);
  if (short && !cleaned.includes(' ')) return `https://github.com/${short[1]}/${short[2]}`;
  return '';
}

// ---------------------------------------------------------------------------
// Repo visibility check (public/private)
// ---------------------------------------------------------------------------

const GITHUB_TOKEN = process.env.GITHUB_TOKEN || '';
const repoCache = new Map();

async function checkRepoVisibility(githubUrl) {
  // Extract owner/repo from URL
  const match = githubUrl.match(/github\.com\/([^/]+)\/([^/]+)/i);
  if (!match) return '';
  const owner = match[1];
  const repo = match[2].replace(/\.git$/, '');
  const key = `${owner}/${repo}`;
  if (repoCache.has(key)) return repoCache.get(key);

  try {
    const headers = { 'User-Agent': 'wippyio-sync' };
    if (GITHUB_TOKEN) headers['Authorization'] = `token ${GITHUB_TOKEN}`;
    const res = await fetch(`https://api.github.com/repos/${owner}/${repo}`, { headers, signal: AbortSignal.timeout(5000) });
    if (!res.ok) { repoCache.set(key, ''); return ''; }
    const data = await res.json();
    const vis = data.private ? 'private' : 'public';
    repoCache.set(key, vis);
    return vis;
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------
// Update detection
// ---------------------------------------------------------------------------

function detectUpdate(project) {
  if (!project.id) return false;
  const projectRoot = path.join(projectsDir, project.id, 'files');
  if (!fs.existsSync(projectRoot)) return false;

  try {
    const entries = fs.readdirSync(projectRoot, { recursive: true });
    let newest = 0;
    for (const e of entries) {
      const full = path.join(projectRoot, e);
      if (fs.existsSync(full)) {
        const stats = fs.statSync(full);
        if (stats.mtimeMs > newest) newest = stats.mtimeMs;
      }
    }
    if (!project.createdAt) return true;
    return newest > new Date(project.createdAt).getTime();
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Summary sanitization (strip LLM chatter that leaks into vault metadata)
// ---------------------------------------------------------------------------

const LLM_CHATTER_PATTERNS = [
  /the previous response was complete[^.\n]*\.?/gi,
  /there is nothing further to continue\.?/gi,
  /nothing further to continue\.?/gi,
  /this response (?:is|was) complete[^.\n]*\.?/gi,
  /i hope this (?:response |answer )?helps?[^.\n]*\.?/gi,
  /as an? ai(?: language)? model[^.\n]*\.?/gi,
  /would you like me to[^?\n]*\?/gi,
  /let me know if you[^.\n]*\.?/gi,
  /^(?:sure|certainly|of course)[!,.]?\s*here(?:'s| is)[^\n]*\n?/gim,
];

function sanitizeSummary(text) {
  let s = String(text || '');
  for (const pattern of LLM_CHATTER_PATTERNS) {
    s = s.replace(pattern, '');
  }
  // Tidy whitespace left behind by removals
  return s.replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function normalizeCompletion(value) {
  const v = String(value || '').trim().toLowerCase();
  if (['completed', 'complete', 'done', 'finished', 'yes', 'true', '1'].includes(v)) return 'completed';
  return 'not-completed';
}
