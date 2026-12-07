const { spawn, execFileSync } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');

const CONFIG = require('../config.json');

const COPY_DIR = path.join(__dirname, '..', '.main-profile');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function resolveDir(p) {
  return String(p || '').replace(/%([^%]+)%/g, (_, name) => process.env[name] || '');
}

function portUp(port, timeout = 800) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/json/version', timeout }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

function processCount() {
  try {
    const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq browser.exe', '/NH'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    return (out.match(/browser\.exe/gi) || []).length;
  } catch {
    return 0;
  }
}

function taskkill(force) {
  const args = ['/IM', 'browser.exe', '/T'];
  if (force) args.push('/F');
  try {
    execFileSync('taskkill', args, { windowsHide: true, stdio: 'ignore' });
  } catch {}
}

async function closeBrowser(log) {
  if (processCount() === 0) return;
  log('Закрываю Яндекс Браузер…');
  taskkill(false);
  for (let i = 0; i < 15; i++) {
    await sleep(400);
    if (processCount() === 0) return;
  }
  log('Браузер не закрылся сам — закрываю принудительно.');
  taskkill(true);
  await sleep(1500);
}

function launch(exe, userDataDir, port) {
  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    // '--restore-last-session',
    '--no-first-run',
    '--no-default-browser-check',
  ];
  const child = spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: false });
  child.unref();
}

async function waitPort(port, ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await portUp(port)) return true;
    await sleep(500);
  }
  return false;
}

function copyProfile(src, dst, log) {
  fs.mkdirSync(dst, { recursive: true });
  log('Копирую профиль основного браузера (первый раз это может занять минуту)…');
  const exclude = [
    'Cache',
    'Code Cache',
    'GPUCache',
    'ShaderCache',
    'GrShaderCache',
    'DawnGraphiteCache',
    'DawnWebGPUCache',
    'Crashpad',
    'BrowserMetrics',
    'Safe Browsing',
    'Service Worker',
    'component_crx_cache',
    'extensions_crx_cache',
  ];
  const args = [src, dst, '/E', '/NFL', '/NDL', '/NJH', '/NJS', '/NP', '/R:1', '/W:1'];
  for (const name of exclude) args.push('/XD', path.join(src, name));
  try {
    execFileSync('robocopy', args, { windowsHide: true, stdio: 'ignore' });
  } catch (e) {
    if ((e.status || 0) > 7) throw new Error('robocopy завершился с кодом ' + e.status);
  }
}

function copyReady() {
  return fs.existsSync(path.join(COPY_DIR, 'Local State'));
}

/**
 * Яндекс Браузер с профилем пользователя и открытым портом отладки.
 *
 * Chromium не разрешает remote debugging на профиле по умолчанию, поэтому
 * один раз делается копия профиля (.main-profile) — вход и куки сохраняются.
 * Повторные запуски не трогают обычный браузер пользователя.
 */
async function ensureMainBrowser(log, opts = {}) {
  const port = Number(CONFIG.cdpPort || 9222);
  const exe = CONFIG.yandexExecutablePath;
  const mainDir = resolveDir(CONFIG.yandexUserDataDir);

  if (await portUp(port)) return { port, mode: 'copy' };

  if (!fs.existsSync(exe)) throw new Error('Не найден Яндекс Браузер: ' + exe);

  if (opts.refresh || !copyReady()) {
    await closeBrowser(log);
    copyProfile(mainDir, COPY_DIR, log);
  }

  launch(exe, COPY_DIR, port);
  if (await waitPort(port, 30000)) {
    log('Браузер подключён (профиль с сохранённым входом).');
    return { port, mode: 'copy' };
  }

  // Копия могла устареть или побиться — пересобираем.
  log('Не удалось подключиться к копии профиля, обновляю её…');
  await closeBrowser(log);
  copyProfile(mainDir, COPY_DIR, log);
  launch(exe, COPY_DIR, port);
  if (await waitPort(port, 30000)) return { port, mode: 'copy' };

  throw new Error('Не удалось открыть порт отладки Яндекс Браузера.');
}

module.exports = { ensureMainBrowser, portUp, closeBrowser, COPY_DIR };
