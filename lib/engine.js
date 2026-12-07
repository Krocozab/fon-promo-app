const { chromium } = require('playwright-core');
const fs = require('fs');
const path = require('path');
const cfg = require('../config.json');
const { ensureMainBrowser } = require('./main-browser');

const PROFILE = path.join(__dirname, '..', '.browser-profile');
const DEBUG = path.join(__dirname, '..', 'debug');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Запуск внутри отдельного приложения (Electron): сайт и Telegram Web — встроенные вкладки окна.
const ELECTRON = process.env.FON_ELECTRON === '1';
const host = () => global.fonHost || null;
const rnd = (a, b) => Math.floor(a + Math.random() * (b - a));

async function firstVisible(locator) {
  const n = await locator.count().catch(() => 0);
  for (let i = 0; i < Math.min(n, 12); i++) {
    const el = locator.nth(i);
    if (await el.isVisible().catch(() => false)) return el;
  }
  return null;
}

class Engine {
  constructor(log) {
    this.log = log || (() => {});
    this.ctx = null;
    this.browser = null;
    this.page = null;
    this.mode = ELECTRON ? 'electron' : cfg.browserMode === 'main' ? 'main' : 'isolated';
    this.modeInfo = null;
    this.headless = process.env.HEADLESS === '1' ? true : cfg.headless;
    this.busy = false;
    this.status = 'idle'; // idle | running | paused
    this.ready = false;
    this.note = '';
    this.results = [];
    this.consecutiveFailures = 0;
    this.inputSel = null;       // селектор поля, который сработал в прошлый раз
    this.submitStrategy = null; // способ поиска кнопки, который сработал
  }

  state() {
    return {
      status: this.status,
      ready: this.ready,
      note: this.note,
      mode: this.mode,
      modeInfo: this.modeInfo,
      browser: this.ctx ? 'open' : 'closed',
      url: this.page && !this.page.isClosed() ? this.page.url() : null,
      results: this.results.slice(-200),
    };
  }

  isSite(page) {
    return !!page && !page.isClosed() && page.url().includes('fon.bet');
  }

  pickPage() {
    if (!this.ctx) return null;
    const pages = this.ctx.pages().filter((p) => !p.isClosed());
    // Только вкладка Fonbet: панель и Telegram Web трогать нельзя.
    this.page = pages.find((p) => p.url().includes('fon.bet')) || null;
    return this.page;
  }

  /**
   * Открывает панель управления вкладкой в том же браузере, где сайт и Telegram,
   * и выводит её на передний план. Новых окон не создаёт.
   */
  async openPanel() {
    if (this.mode === 'electron') {
      // Панель — своя вкладка приложения, достаточно её показать.
      if (host()) host().show('panel');
      return null;
    }
    await this.ensureBrowser();
    if (!this.ctx) throw new Error('браузер не подключён');
    const port = Number(process.env.PORT || 7777);
    const url = `http://localhost:${port}/`;
    const pages = this.ctx.pages().filter((p) => !p.isClosed());
    let page = pages.find((p) => /^https?:\/\/(localhost|127\.0\.0\.1):\d+\//i.test(p.url()));
    if (!page) page = await this.ctx.newPage();
    if (!page.url().startsWith(url)) {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    }
    this.panel = page;
    await page.bringToFront().catch(() => {});
    return page;
  }

  async connectMain(opts = {}) {
    if (this.mode === 'electron') return this.connectElectron();
    const info = await ensureMainBrowser(this.log, opts);
    if (this.browser) {
      try {
        await this.browser.close();
      } catch {}
      this.browser = null;
      this.ctx = null;
    }
    this.browser = await chromium.connectOverCDP(`http://127.0.0.1:${info.port}`);
    this.browser.on('disconnected', () => {
      this.browser = null;
      this.ctx = null;
      this.page = null;
      this.ready = false;
      this.status = 'idle';
    });
    this.ctx = this.browser.contexts()[0];
    this.modeInfo = info;
    this.pickPage();
    return this.ctx;
  }

  /**
   * Подключение к встроенному браузеру приложения по CDP (порт cfg.cdpPort).
   * Браузер не закрываем: это само приложение.
   */
  async connectElectron() {
    if (this.browser && this.browser.isConnected() && this.ctx) {
      this.pickPage();
      return this.ctx;
    }
    const port = Number(cfg.cdpPort || 9222);
    let lastErr = null;
    for (let i = 0; i < 20; i++) {
      try {
        this.browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
        break;
      } catch (e) {
        lastErr = e;
        await sleep(500);
      }
    }
    if (!this.browser) throw new Error('не удалось подключиться к окну приложения: ' + (lastErr && lastErr.message));
    this.browser.on('disconnected', () => {
      this.browser = null;
      this.ctx = null;
      this.page = null;
      this.ready = false;
      this.status = 'idle';
    });
    this.ctx = this.browser.contexts()[0];
    if (!this.ctx) throw new Error('нет контекста браузера приложения');
    this.modeInfo = { port, mode: 'electron' };
    this.pickPage();
    return this.ctx;
  }

  /** Вкладка Fonbet приложения. Если ушла с fon.bet, возвращает её на страницу промокода. */
  async electronPage() {
    let p = this.pickPage();
    if (p) return p;
    if (host()) host().open('fonbet', cfg.url);
    for (let i = 0; i < 75; i++) {
      await sleep(200);
      p = this.pickPage();
      if (p) return p;
    }
    return null;
  }

  async ensureBrowser() {
    if (this.ctx) return this.ctx;

    if (this.mode === 'electron') {
      return this.connectElectron();
    }

    if (this.mode === 'main') {
      return this.connectMain();
    }

    fs.mkdirSync(DEBUG, { recursive: true });
    this.ctx = await chromium.launchPersistentContext(PROFILE, {
      ...(cfg.browserExecutablePath
        ? { executablePath: cfg.browserExecutablePath }
        : { channel: 'msedge' }),
      headless: this.headless,
      viewport: null,
      args: [
        '--start-maximized',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-features=msEdgeSidebarV2,msEdgeCollections,msEdgeShoppingAssistant',
      ],
    });
    this.ctx.on('close', () => {
      this.ctx = null;
      this.page = null;
      this.ready = false;
      this.status = 'idle';
    });
    const pages = this.ctx.pages();
    this.page = pages[0] || (await this.ctx.newPage());
    return this.ctx;
  }

  async pageOrNull() {
    if (this.mode === 'electron') {
      if (this.isSite(this.page)) return this.page;
      if (!this.ctx) return null;
      return this.electronPage();
    }
    if (this.page && !this.page.isClosed()) {
      // Панель и Telegram Web — не наша страница: для сайта нужна отдельная вкладка.
      if (this.mode !== 'main' || this.isSite(this.page) || this.page.url() === 'about:blank') {
        return this.page;
      }
    }
    if (!this.ctx) return null;
    if (this.mode === 'main') {
      const found = this.pickPage();
      if (found) return found;
      this.page = await this.ctx.newPage();
      return this.page;
    }
    const pages = this.ctx.pages();
    this.page = pages[0] || (await this.ctx.newPage());
    return this.page;
  }

  async openSite() {
    await this.ensureBrowser();
    let page = await this.pageOrNull();
    if (!page) {
      if (this.mode === 'electron') return { ready: false, note: 'Вкладка Fonbet не открылась. Откройте её вверху окна и нажмите «Проверить страницу».' };
      page = await this.ctx.newPage();
    }
    if (!page.url().includes('fon.bet')) {
      await page.goto(cfg.url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
      await sleep(2500);
    }
    return this.inspect();
  }

  async inspect() {
    const page = await this.pageOrNull();
    if (!page) return { ready: false, note: 'браузер не запущен' };
    const input = await this.findInput(page);
    const url = page.url();
    let note = '';
    if (!input) {
      note = /\/promos\/actions/.test(url)
        ? 'Страница промокода перенаправила на список акций — вероятно, нужен вход в аккаунт. Войдите в открытом окне и нажмите «Проверить страницу».'
        : 'Поле ввода промокода не найдено. Откройте страницу https://fon.bet/promos/promocode и войдите в аккаунт.';
    }
    this.ready = !!input;
    this.note = note;
    return { ready: this.ready, note, url };
  }

  async findInput(page) {
    // Селектор, сработавший в прошлый раз, пробуем первым — это экономит
    // по несколько запросов к странице на каждый код.
    const sels = this.inputSel
      ? [this.inputSel, ...cfg.inputSelectors.filter((s) => s !== this.inputSel)]
      : cfg.inputSelectors;
    for (const sel of sels) {
      try {
        const el = await firstVisible(page.locator(sel));
        if (el) {
          this.inputSel = sel;
          return el;
        }
      } catch {}
    }
    return null;
  }

  async snapshot(page) {
    try {
      const text = await page.evaluate(() => document.body.innerText || '');
      return new Set(
        text.split('\n').map((s) => s.replace(/\s+/g, ' ').trim()).filter((s) => s.length >= 3)
      );
    } catch {
      return new Set();
    }
  }

  classify(lines) {
    const success = new RegExp(cfg.successKeywords.join('|'), 'i');
    const fail = new RegExp(cfg.failKeywords.join('|'), 'i');
    for (const l of lines) {
      if (success.test(l)) return { status: 'success', message: l };
    }
    for (const l of lines) {
      if (fail.test(l)) return { status: 'fail', message: l };
    }
    return null;
  }

  async findSubmit(page) {
    const exact = new RegExp('^\\s*(' + cfg.submitButtonText + ')\\s*$', 'i');
    const loose = new RegExp(cfg.submitButtonText, 'i');

    const strategies = [
      // 1. Точный текст — на fon.bet кнопка сделана как <span>, а не <button>.
      async () => {
        const el = await firstVisible(page.getByText(exact));
        if (!el) return null;
        const tag = await el.evaluate((e) => e.tagName).catch(() => '');
        return ['SPAN', 'BUTTON', 'A', 'DIV', 'LABEL'].includes(tag) ? el : null;
      },
      // 2. Роль button с точным именем.
      () => firstVisible(page.getByRole('button', { name: exact })),
      // 3. Роль button с частичным именем.
      () => firstVisible(page.getByRole('button', { name: loose })),
    ];

    // Сначала пробуем способ, который сработал в прошлый раз.
    const all = strategies.map((_, i) => i);
    const order = this.submitStrategy == null
      ? all
      : [this.submitStrategy, ...all.filter((i) => i !== this.submitStrategy)];

    for (const i of order) {
      try {
        const el = await strategies[i]();
        if (el) {
          this.submitStrategy = i;
          return el;
        }
      } catch {}
    }
    return null;
  }

  async installResultObserver(page) {
    await page
      .evaluate(() => {
        window.__promoLog = [];
        try {
          window.__promoObs && window.__promoObs.disconnect();
        } catch {}
        const push = (t) => {
          t = (t || '').replace(/\s+/g, ' ').trim();
          if (t) window.__promoLog.push(t);
        };
        const obs = new MutationObserver((muts) => {
          for (const m of muts) {
            if (m.type === 'characterData') push(m.target.data);
            for (const n of m.addedNodes || []) {
              if (n.nodeType === 1) {
                const hidden = n.offsetParent === null && getComputedStyle(n).position !== 'fixed';
                if (!hidden) push(n.innerText || n.textContent);
              } else if (n.nodeType === 3) push(n.textContent);
            }
          }
        });
        obs.observe(document.body, { childList: true, subtree: true, characterData: true });
        window.__promoObs = obs;
      })
      .catch(() => {});
  }

  async readResultLog(page) {
    return page
      .evaluate(() => {
        const arr = window.__promoLog || [];
        window.__promoLog = [];
        return arr.join('\n');
      })
      .catch(() => '');
  }

  async submitCode(code) {
    if (!this.ctx) {
      try {
        await this.ensureBrowser();
      } catch (e) {
        return { status: 'unknown', message: 'не удалось подключить браузер: ' + e.message };
      }
    }
    const page = await this.pageOrNull();
    if (!page) return { status: 'unknown', message: 'браузер не запущен' };

    if (!/promocode/.test(page.url())) {
      await page.goto(cfg.url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
      await sleep(2500);
    }

    let input = await this.findInput(page);
    if (!input) {
      // Страница могла уйти или подвиснуть — один раз перезагружаем.
      await page.goto(cfg.url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
      await sleep(3000);
      input = await this.findInput(page);
    }
    if (!input) {
      this.ready = false;
      return { status: 'unknown', message: 'нет поля ввода промокода (нужен вход в аккаунт?)' };
    }
    this.ready = true;

    try {
      await page.keyboard.press('Escape').catch(() => {});
      await input.scrollIntoViewIfNeeded().catch(() => {});
      await input.click({ timeout: 5000 });
      await input.fill('').catch(() => {});
      await input.pressSequentially(code, { delay: cfg.typeDelayMs ?? 5 }).catch(async () => {
        await input.fill(code);
      });
    } catch (e) {
      return { status: 'unknown', message: 'не удалось ввести код: ' + e.message };
    }

    await sleep(cfg.settleMs ?? 60);
    await this.installResultObserver(page);

    let clicked = false;
    try {
      const btn = await this.findSubmit(page);
      if (btn) {
        // Кнопка становится активной после ввода — ждём, если ещё disabled.
        const poll = cfg.disabledPollMs ?? 40;
        const tries = Math.max(1, Math.ceil((cfg.disabledWaitMs ?? 1200) / poll));
        for (let i = 0; i < tries; i++) {
          const cls = await btn.evaluate((e) => String(e.className)).catch(() => '');
          if (!/_disabled/.test(cls)) break;
          await sleep(poll);
        }
        await btn.click({ timeout: 5000 });
        clicked = true;
      }
    } catch {}
    if (!clicked) {
      await input.press('Enter').catch(() => {});
    }

    const deadline = Date.now() + cfg.submitTimeoutMs;
    let collected = [];
    while (Date.now() < deadline) {
      await sleep(cfg.resultPollMs ?? 120);
      const log = await this.readResultLog(page);
      if (log) {
        const lines = log.split('\n').map((s) => s.trim()).filter((s) => s.length >= 3);
        collected = collected.concat(lines);
        const verdict = this.classify(lines);
        if (verdict) return verdict;
      }
      if (!page.url().includes('promocode')) break; // ушли со страницы
    }

    // Ничего явного не нашли — сохраняем скриншот для разбора
    try {
      fs.mkdirSync(DEBUG, { recursive: true });
      await page.screenshot({ path: path.join(DEBUG, 'last.png'), fullPage: false });
      fs.writeFileSync(
        path.join(DEBUG, 'last.txt'),
        `code: ${code}\nurl: ${page.url()}\nnew text:\n${collected.join('\n')}\n`,
        'utf8'
      );
    } catch {}

    const hint = collected.find((l) => l.length < 160) || 'ответ не распознан';
    return { status: 'unknown', message: hint };
  }

  async scan() {
    const page = await this.pageOrNull();
    if (!page) throw new Error('браузер не запущен');
    const info = await page.evaluate(() => ({
      url: location.href,
      text: (document.body.innerText || '').slice(0, 3000),
      inputs: [...document.querySelectorAll('input')].map((e) => ({
        type: e.type,
        name: e.name,
        id: e.id,
        placeholder: e.placeholder,
        cls: String(e.className),
        visible: !!(e.offsetWidth || e.offsetHeight),
      })),
      buttons: [...document.querySelectorAll('button')]
        .map((e) => ({
          text: (e.innerText || '').trim().slice(0, 60),
          cls: String(e.className),
          visible: !!(e.offsetWidth || e.offsetHeight),
        }))
        .filter((b) => b.visible)
        .slice(0, 80),
    }));
    fs.mkdirSync(DEBUG, { recursive: true });
    fs.writeFileSync(path.join(DEBUG, 'scan.json'), JSON.stringify(info, null, 2), 'utf8');
    return info;
  }

  record(code, status, message, meta = {}) {
    const t = timings(meta);
    const row = {
      code,
      status,
      message,
      source: meta.source || '',
      channel: meta.channel || '',
      at: new Date().toISOString(),
      ...t,
    };
    this.results.push(row);
    if (this.results.length > 2000) this.results.shift();
    const clean = (s) => String(s || '').replace(/[\r\n;]/g, ' ');
    const n = (v) => (v === null || v === undefined ? '' : String(v));
    const csv = [
      row.at, code, status, clean(message), clean(row.source), clean(row.channel),
      n(t.postAt), n(t.detectMs), n(t.queueMs), n(t.submitMs), n(t.totalMs),
    ].join(';');
    fs.appendFileSync(path.join(__dirname, '..', 'results.csv'), csv + '\n', 'utf8');
    const from = row.channel ? ` (${row.channel})` : '';
    const speed = t.totalMs !== null ? ` · ${(t.totalMs / 1000).toFixed(1)} с${t.postAt ? ' от поста' : ''}` : '';
    this.log(`[${status}] ${code}${from} — ${message || ''}${speed}`);
    return t;
  }
}

/**
 * Раскладка времени по этапам (мс):
 *  detectMs — от поста в Telegram до того, как бот увидел код
 *  queueMs  — ожидание в очереди
 *  submitMs — ввод на сайте и ответ
 *  totalMs  — от поста (или от появления кода, если время поста неизвестно) до ответа
 * Время поста Telegram отдаёт с точностью до секунды, поэтому detectMs — ±1 с.
 */
function timings(meta = {}) {
  const d = (a, b) => (a && b ? Math.max(0, Math.round(a - b)) : null);
  const postAt = meta.postAt || null;
  const detectedAt = meta.detectedAt || null;
  return {
    postAt,
    detectMs: d(detectedAt, postAt),
    queueMs: d(meta.startedAt, detectedAt),
    submitMs: d(meta.finishedAt, meta.startedAt),
    totalMs: d(meta.finishedAt, postAt || detectedAt),
  };
}

module.exports = { Engine, sleep, rnd, timings };
