const http = require('http');
const fs = require('fs');
const path = require('path');
const { Engine, sleep, rnd } = require('./lib/engine');
const { extractCodes, normalizeManual } = require('./lib/codes');
const { startClipboardWatcher } = require('./lib/watcher');
const { TelegramWatcher } = require('./lib/telegram');
const { TelegramWeb } = require('./lib/telegram-web');
const { CodeFilter } = require('./lib/filter');
const { buildStats, migrateResultsHeader } = require('./lib/stats');
const cfg = require('./config.json');

const PORT = Number(process.env.PORT || 7777);
const PUBLIC = path.join(__dirname, 'public');
const CONFIG_FILE = path.join(__dirname, 'config.json');
const RESULTS_FILE = path.join(__dirname, 'results.csv');
const FILTERED_FILE = path.join(__dirname, 'filtered.csv');
migrateResultsHeader(RESULTS_FILE);
const filter = new CodeFilter(cfg, RESULTS_FILE, FILTERED_FILE);
let statsCache = null;
let statsAt = 0;

const state = {
  running: false,
  paused: false,
  clipboardAuto: true,
  autoStart: cfg.autoStart !== false,
  queue: [],
  log: [],
};

function log(line) {
  const row = { t: new Date().toLocaleTimeString('ru-RU'), line };
  state.log.push(row);
  if (state.log.length > 300) state.log.shift();
  console.log(line);
}

const engine = new Engine(log);
let loopActive = false;

const tg = new TelegramWatcher(log, (text, meta) => {
  const codes = extractCodes(text);
  if (!codes.length) return;
  handleIncoming(codes, 'telegram', meta);
});

const tgWeb = new TelegramWeb(
  log,
  (text, meta) => {
    const codes = extractCodes(text);
    if (!codes.length) {
      if (meta.priority) {
        const tag = meta.comment ? 'комментарий' : 'пост';
        log(`★ «${meta.channel}»: новый ${tag} без промокода`);
      }
      return;
    }
    const tag = meta.comment ? 'комментарий' : 'пост';
    log(
      `${meta.priority ? '★ ' : ''}${tag} «${meta.channel}»: найдено кодов — ${codes.length}`
    );
    handleIncoming(codes, 'telegram', meta);
  },
  cfg.watchChannels || [],
  {
    watchComments: cfg.watchComments !== false,
    commentWatchMs: cfg.commentWatchMs,
    commentNames: cfg.commentChannels || cfg.watchChannels || [],
  }
);

function handleIncoming(codes, source, meta = {}) {
  const added = addCodes(codes, source, meta);
  if (!added) return;
  const from = meta.channel ? ` — из «${meta.channel}»` : '';
  log(`${meta.priority ? '★ ' : ''}${source === 'telegram' ? 'Telegram' : 'Буфер'}: новых кодов — ${added}${from}`);
  if (state.autoStart && !state.running) {
    log('Автостарт по новому коду');
    startRun();
  } else if (state.autoStart && state.paused) {
    state.paused = false;
    log('Снимаю паузу: пришёл новый код');
  }
}

function saveConfig(patch) {
  const next = { ...cfg, ...patch };
  if (patch.telegram) next.telegram = { ...cfg.telegram, ...patch.telegram };
  if (patch.filter) next.filter = { ...(cfg.filter || {}), ...patch.filter };
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(next, null, 2) + '\n', 'utf8');
  Object.assign(cfg, next);
  if (next.telegram) cfg.telegram = next.telegram;
}

function addCodes(codes, source, meta = {}) {
  let added = 0;
  const seen = new Set(state.queue.map((q) => q.code));
  let insertAt = null;
  const rejected = [];
  // Ручной ввод и «Отправить всё равно» фильтр не проходят: ты решил сам.
  const useFilter = source !== 'manual' && !meta.force;
  for (const raw of codes) {
    const code = normalizeManual(raw);
    if (!code || seen.has(code)) continue;
    seen.add(code);
    if (useFilter) {
      const reason = filter.check(code, meta);
      if (reason) {
        filter.reject(code, reason, source, meta);
        rejected.push(`${code} (${reason})`);
        continue;
      }
    }
    filter.forget(code);
    const item = {
      code,
      status: 'pending',
      message: '',
      source: source || 'manual',
      channel: meta.channel || '',
      channelUser: meta.username || '',
      priority: !!meta.priority,
      postAt: meta.date ? Number(meta.date) * 1000 : null,
      at: Date.now(),
    };
    if (item.priority) {
      if (insertAt === null) {
        insertAt = state.queue.findIndex((q) => q.status === 'pending');
        if (insertAt < 0) insertAt = state.queue.length;
      }
      state.queue.splice(insertAt++, 0, item);
    } else {
      state.queue.push(item);
    }
    added++;
  }
  if (rejected.length) {
    const from = meta.channel ? ` из «${meta.channel}»` : source === 'clipboard' ? ' из буфера' : '';
    const list = rejected.slice(0, 4).join(', ') + (rejected.length > 4 ? ` и ещё ${rejected.length - 4}` : '');
    log(`⛔ Отсеяно${from}: ${list}`);
  }
  if (added)
    log(
      `+${added} код(ов) из ${source === 'clipboard' ? 'буфера' : source === 'telegram' ? 'Telegram' : 'вручную'}${
        meta.priority ? ' (приоритет)' : ''
      }`
    );
  return added;
}

async function loop() {
  if (loopActive) return;
  loopActive = true;
  try {
    while (state.running) {
      if (state.paused) {
        await sleep(400);
        continue;
      }
      const item = state.queue.find((q) => q.status === 'pending');
      if (!item) {
        await sleep(600);
        continue;
      }

      item.status = 'running';
      item.startedAt = Date.now();

      let res;
      try {
        res = await engine.submitCode(item.code);
      } catch (e) {
        res = { status: 'unknown', message: String(e.message || e) };
      }

      item.status = res.status;
      item.message = res.message || '';
      item.finishedAt = Date.now();
      const t = engine.record(item.code, item.status, item.message, {
        source: item.source,
        channel: item.channel,
        postAt: item.postAt,
        detectedAt: item.at,
        startedAt: item.startedAt,
        finishedAt: item.finishedAt,
      });
      Object.assign(item, t || {});
      filter.markTried(item.code, item.status, item.message);
      statsCache = null;

      const wait = rnd(cfg.minDelayMs, cfg.maxDelayMs);
      const end = Date.now() + wait;
      while (Date.now() < end && state.running) await sleep(200);
    }
  } finally {
    loopActive = false;
  }
}

function startRun() {
  if (state.running) {
    state.paused = false;
    return { ok: true };
  }
  state.running = true;
  state.paused = false;
  engine.consecutiveFailures = 0;
  log('▶ Старт');
  engine
    .ensureBrowser()
    .then(() => engine.openSite())
    .then((r) => log(r.ready ? 'Страница промокода готова' : '⚠ ' + r.note))
    .catch((e) => log('⚠ Браузер: ' + e.message));
  loop();
  return { ok: true };
}

function stopRun() {
  state.running = false;
  state.paused = false;
  log('■ Стоп');
}

function json(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        resolve({});
      }
    });
  });
}

function staticFile(res, file) {
  const ext = path.extname(file);
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
  fs.readFile(file, (err, buf) => {
    if (err) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(buf);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;

  if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
    return staticFile(res, path.join(PUBLIC, 'index.html'));
  }
  if (req.method === 'GET' && (p === '/app.js' || p === '/style.css')) {
    return staticFile(res, path.join(PUBLIC, p.slice(1)));
  }

  if (p === '/api/state') {
    const creds = tg.creds();
    return json(res, 200, {
      running: state.running,
      paused: state.paused,
      clipboardAuto: state.clipboardAuto,
      autoStart: state.autoStart,
      queue: state.queue.slice(-400),
      log: state.log.slice(-120),
      engine: engine.state(),
      telegram: {
        ...tg.state(),
        hasCreds: !!(creds.apiId && creds.apiHash),
        apiId: creds.apiId || '',
      },
      telegramWeb: tgWeb.state(),
      filter: filter.state(),
      counts: { ...countByStatus(), filtered: filter.count },
    });
  }

  if (p === '/api/stats') {
    if (!statsCache || Date.now() - statsAt > 5000) {
      statsCache = buildStats(RESULTS_FILE, FILTERED_FILE, filter.conf().ignoreChannels);
      statsAt = Date.now();
    }
    return json(res, 200, statsCache);
  }

  if (p === '/api/filter' && req.method === 'POST') {
    const body = await readBody(req);
    const patch = {};
    if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
    if (typeof body.skipTried === 'boolean') patch.skipTried = body.skipTried;
    if (Array.isArray(body.blacklist)) {
      patch.blacklist = [...new Set(body.blacklist.map((w) => String(w).trim().toUpperCase()).filter(Boolean))];
    }
    if (typeof body.pattern === 'string') {
      try {
        new RegExp(body.pattern);
        patch.pattern = body.pattern.trim();
      } catch {
        return json(res, 400, { ok: false, error: 'Неверный шаблон' });
      }
    }
    saveConfig({ filter: patch });
    log('Фильтр: настройки сохранены');
    return json(res, 200, { ok: true, conf: filter.conf() });
  }
  if (p === '/api/filter/ignore-channel' && req.method === 'POST') {
    const body = await readBody(req);
    const name = String(body.channel || '').trim();
    if (!name) return json(res, 400, { ok: false });
    const list = (filter.conf().ignoreChannels || []).filter((c) => c.toLowerCase() !== name.toLowerCase());
    if (body.ignore) list.push(name);
    saveConfig({ filter: { ignoreChannels: list } });
    statsCache = null;
    log(body.ignore ? `Фильтр: канал «${name}» в игноре` : `Фильтр: канал «${name}» снова слушаю`);
    return json(res, 200, { ok: true, ignoreChannels: list });
  }
  if (p === '/api/filter/force' && req.method === 'POST') {
    const body = await readBody(req);
    const code = normalizeManual(body.code || '');
    if (!code) return json(res, 400, { ok: false });
    const added = addCodes([code], body.source || 'manual', { force: true, channel: body.channel || '' });
    if (added && !state.running) startRun();
    return json(res, 200, { ok: !!added, code });
  }

  if (p === '/api/codes' && req.method === 'POST') {
    const body = await readBody(req);
    const added = addCodes(body.codes || [], body.source);
    return json(res, 200, { added });
  }

  if (p === '/api/activate' && req.method === 'POST') {
    const body = await readBody(req);
    const code = normalizeManual(body.code || '');
    if (!code || code.length < 4) return json(res, 400, { ok: false, error: 'Введите промокод' });
    const added = addCodes([code], 'manual', { priority: true });
    if (!added) return json(res, 200, { ok: false, code, error: 'Этот код уже есть в очереди' });
    log(`Промокод ${code} — активирую`);
    startRun();
    return json(res, 200, { ok: true, code });
  }

  if (p === '/api/start' && req.method === 'POST') return json(res, 200, startRun());
  if (p === '/api/pause' && req.method === 'POST') {
    state.paused = true;
    log('⏸ Пауза');
    return json(res, 200, { ok: true });
  }
  if (p === '/api/resume' && req.method === 'POST') {
    state.paused = false;
    log('▶ Продолжаем');
    return json(res, 200, { ok: true });
  }
  if (p === '/api/stop' && req.method === 'POST') return json(res, 200, stopRun());
  if (p === '/api/clear' && req.method === 'POST') {
    const body = await readBody(req);
    state.queue = body.finishedOnly ? state.queue.filter((q) => q.status === 'pending' || q.status === 'running') : [];
    return json(res, 200, { ok: true });
  }
  if (p === '/api/open-site' && req.method === 'POST') {
    const r = await engine.openSite().catch((e) => ({ ready: false, note: e.message }));
    return json(res, 200, r);
  }
  if (p === '/api/connect-main' && req.method === 'POST') {
    log('Подключаю основной браузер…');
    const r = await engine
      .connectMain()
      .then(() => engine.openSite())
      .catch((e) => ({ ready: false, note: e.message }));
    await engine.openPanel().catch(() => {});
    return json(res, 200, r);
  }
  if (p === '/api/refresh-profile' && req.method === 'POST') {
    log('Обновляю профиль входа из основного браузера…');
    const r = await engine
      .connectMain({ refresh: true })
      .then(() => engine.openSite())
      .catch((e) => ({ ready: false, note: e.message }));
    await engine.openPanel().catch(() => {});
    return json(res, 200, r);
  }
  if (p === '/api/check' && req.method === 'POST') {
    const r = await engine.inspect();
    return json(res, 200, r);
  }
  if (p === '/api/scan' && req.method === 'POST') {
    const r = await engine.scan().catch((e) => ({ error: e.message }));
    return json(res, 200, r);
  }
  if (p === '/api/clipboard' && req.method === 'POST') {
    const body = await readBody(req);
    state.clipboardAuto = !!body.enabled;
    log(state.clipboardAuto ? 'Буфер: авто-добавление включено' : 'Буфер: авто-добавление выключено');
    return json(res, 200, { enabled: state.clipboardAuto });
  }

  if (p === '/api/telegram-web/connect' && req.method === 'POST') {
    log('Подключаю Telegram Web…');
    const r = await tgWeb.connect();
    if (r.ok) saveConfig({ telegramWebEnabled: true });
    return json(res, 200, r);
  }
  if (p === '/api/telegram-web/stop' && req.method === 'POST') {
    tgWeb.stop();
    saveConfig({ telegramWebEnabled: false });
    log('Telegram Web: наблюдение остановлено');
    return json(res, 200, { ok: true });
  }
  if (p === '/api/telegram/creds' && req.method === 'POST') {
    const body = await readBody(req);
    const apiId = Number(body.apiId || 0);
    const apiHash = String(body.apiHash || '').trim();
    if (!apiId || !apiHash) return json(res, 400, { ok: false, error: 'Нужны api_id и api_hash' });
    saveConfig({ telegram: { apiId, apiHash } });
    log('Telegram: api_id/api_hash сохранены');
    return json(res, 200, { ok: true });
  }
  if (p === '/api/telegram/login' && req.method === 'POST') {
    const r = await tg.startQrLogin();
    if (!r.ok) {
      log('Telegram API недоступен: ' + (r.error || 'неизвестная ошибка') + ' — включаю Telegram Web');
      const web = await tgWeb.connect().catch((e) => ({ ok: false, error: e.message }));
      if (web.ok) saveConfig({ telegramWebEnabled: true });
      return json(res, 200, { ...r, fallback: 'telegram-web', web });
    }
    return json(res, 200, r);
  }
  if (p === '/api/telegram/password' && req.method === 'POST') {
    const body = await readBody(req);
    const ok = tg.submitPassword(body.password || '');
    return json(res, 200, { ok });
  }
  if (p === '/api/telegram/connect' && req.method === 'POST') {
    const ok = await tg.connect();
    return json(res, 200, { ok, state: tg.state() });
  }
  if (p === '/api/telegram/logout' && req.method === 'POST') {
    await tg.logout();
    return json(res, 200, { ok: true });
  }
  if (p === '/api/autostart' && req.method === 'POST') {
    const body = await readBody(req);
    state.autoStart = !!body.enabled;
    saveConfig({ autoStart: state.autoStart });
    log(state.autoStart ? 'Автостарт включён' : 'Автостарт выключен');
    return json(res, 200, { enabled: state.autoStart });
  }

  json(res, 404, { error: 'not found' });
});

function countByStatus() {
  const c = { pending: 0, running: 0, success: 0, fail: 0, unknown: 0 };
  for (const q of state.queue) c[q.status] = (c[q.status] || 0) + 1;
  return c;
}

startClipboardWatcher((text) => {  if (!state.clipboardAuto) return;
  const codes = extractCodes(text);
  if (codes.length) handleIncoming(codes, 'clipboard');
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.log(`Уже запущено: http://localhost:${PORT}`);
    process.exit(0);
  }
  throw e;
});

// Всё в одном окне: панель, сайт и Telegram Web — вкладками в браузере автоматизации.
async function openWorkspace() {
  try {
    await engine.ensureBrowser();
    if (cfg.telegramWebEnabled) await tgWeb.connect().catch(() => {});
    await engine.openSite();
    await engine.openPanel();
    log('Готово: панель, сайт и Telegram — во вкладках одного окна');
  } catch (e) {
    log('⚠ Браузер: ' + e.message + ` — откройте http://localhost:${PORT} вручную`);
  }
}

server.listen(PORT, '127.0.0.1', () => {
  console.log(`\n  Fonbet promo helper: http://localhost:${PORT}\n`);
  tg.connect().catch((e) => log('Telegram: ' + e.message));
  openWorkspace();
});
