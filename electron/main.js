/**
 * Отдельное приложение (Electron): одно окно с вкладками «Панель», «Fonbet», «Telegram».
 * Яндекс Браузер не нужен: сайт и Telegram Web открываются во встроенном Chromium,
 * вход и куки хранятся в папке app-data рядом с приложением.
 * Сервер бота (server.js) работает внутри этого же процесса и управляет вкладками
 * через локальный порт отладки (127.0.0.1:cdpPort), как раньше управлял Яндекс Браузером.
 */
const { app, BaseWindow, WebContentsView, ipcMain, shell, Menu } = require('electron');
const path = require('path');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const cfg = require('../config.json');
const PORT = Number(process.env.PORT || 7777);
const CDP = Number(cfg.cdpPort || 9222);
const BAR = 44; // высота полосы вкладок
const PANEL_URL = `http://127.0.0.1:${PORT}/`;
const TG_URL = 'https://web.telegram.org/k/';

// Всё личное (вход на сайты, куки) — в app-data, а не в системной папке пользователя.
app.setPath('userData', path.join(ROOT, 'app-data'));
// Порт отладки только на 127.0.0.1: через него бот вводит коды и читает Telegram Web.
app.commandLine.appendSwitch('remote-debugging-port', String(CDP));
app.commandLine.appendSwitch('remote-debugging-address', '127.0.0.1');
// Сайты видят обычный Chrome, без пометок Electron и имени приложения.
app.userAgentFallback = app.userAgentFallback
  .replace(/\s?Electron\/\S+/i, '')
  .replace(/\s?fon-promo\/\S+/i, '');
process.env.FON_ELECTRON = '1';
process.env.PORT = String(PORT);

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  let win = null;
  let bar = null;
  const views = {};
  const titles = { panel: 'Панель', fonbet: 'Fonbet', telegram: 'Telegram' };
  let active = 'panel';

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function layout() {
    if (!win) return;
    const { width, height } = win.getContentBounds();
    bar.setBounds({ x: 0, y: 0, width, height: BAR });
    for (const v of Object.values(views)) {
      v.setBounds({ x: 0, y: BAR, width, height: Math.max(0, height - BAR) });
    }
  }

  function sendBar(ch, data) {
    if (bar && !bar.webContents.isDestroyed()) bar.webContents.send(ch, data);
  }

  function makeView(name, url) {
    const v = new WebContentsView({
      webPreferences: {
        // Скрытые вкладки должны работать как активные: бот вводит код в Fonbet,
        // пока вы смотрите панель, и читает Telegram в фоне.
        backgroundThrottling: false,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    v.setBackgroundColor('#0f1115');
    const wc = v.webContents;
    wc.on('did-navigate', () => sendBar('tab:url', { name, url: wc.getURL() }));
    wc.on('did-navigate-in-page', () => sendBar('tab:url', { name, url: wc.getURL() }));
    wc.on('page-title-updated', () => sendBar('tab:url', { name, url: wc.getURL() }));
    // Ctrl+1/2/3 — переключение вкладок из любой вкладки, F5 — обновить.
    wc.on('before-input-event', (e, input) => {
      if (input.type !== 'keyDown') return;
      const map = { '1': 'panel', '2': 'fonbet', '3': 'telegram' };
      if (input.control && map[input.key]) {
        e.preventDefault();
        show(map[input.key]);
      } else if (input.key === 'F5') {
        e.preventDefault();
        wc.reload();
      }
    });
    // Всплывающие окна (вход через сторонние сервисы) разрешены только для сайтов;
    // ссылки из панели открываются в обычном браузере.
    wc.setWindowOpenHandler(({ url }) => {
      if (name === 'panel') {
        if (/^https?:/i.test(url)) shell.openExternal(url);
        return { action: 'deny' };
      }
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          autoHideMenuBar: true,
          webPreferences: { backgroundThrottling: false, contextIsolation: true, sandbox: true },
        },
      };
    });
    win.contentView.addChildView(v);
    views[name] = v;
    if (url) wc.loadURL(url).catch(() => {});
    return v;
  }

  /** Показать вкладку: поднимаем её наверх. Остальные остаются под ней и продолжают работать. */
  function show(name) {
    const v = views[name];
    if (!v || !win) return;
    if (name === 'telegram' && /^about:blank|^$/.test(v.webContents.getURL())) {
      v.webContents.loadURL(TG_URL).catch(() => {});
    }
    win.contentView.addChildView(v); // повторное добавление = перенос наверх
    win.contentView.addChildView(bar);
    active = name;
    layout();
    sendBar('tab:active', name);
    if (win.isMinimized()) win.restore();
  }

  /** Открыть адрес во вкладке (без переключения на неё). */
  function open(name, url) {
    const v = views[name];
    if (!v) return;
    if (url && v.webContents.getURL() !== url) v.webContents.loadURL(url).catch(() => {});
  }

  function portUp(port) {
    return new Promise((resolve) => {
      const req = http.get({ host: '127.0.0.1', port, path: '/', timeout: 800 }, (res) => {
        res.resume();
        resolve(true);
      });
      req.on('error', () => resolve(false));
      req.on('timeout', () => {
        req.destroy();
        resolve(false);
      });
    });
  }

  async function loadPanelWhenReady() {
    for (let i = 0; i < 120; i++) {
      if (await portUp(PORT)) break;
      await sleep(250);
    }
    views.panel.webContents.loadURL(PANEL_URL).catch(() => {});
  }

  ipcMain.on('tab:show', (_e, name) => show(name));
  ipcMain.on('tab:reload', () => views[active] && views[active].webContents.reload());
  ipcMain.on('tab:back', () => {
    const h = views[active] && views[active].webContents.navigationHistory;
    if (h && h.canGoBack()) h.goBack();
  });
  ipcMain.on('tab:home', () => {
    if (active === 'fonbet') views.fonbet.webContents.loadURL(cfg.url).catch(() => {});
    else if (active === 'telegram') views.telegram.webContents.loadURL(TG_URL).catch(() => {});
    else views.panel.webContents.loadURL(PANEL_URL).catch(() => {});
  });
  ipcMain.handle('tab:list', () => ({ active, titles }));

  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });

  app.whenReady().then(() => {
    Menu.setApplicationMenu(null);
    win = new BaseWindow({
      width: 1360,
      height: 880,
      minWidth: 900,
      minHeight: 600,
      title: 'Fon Promo',
      backgroundColor: '#0f1115',
      autoHideMenuBar: true,
    });
    win.maximize();

    // Порядок создания: под панелью лежат Telegram и Fonbet.
    makeView('telegram', cfg.telegramWebEnabled ? TG_URL : 'about:blank');
    makeView('fonbet', cfg.url);
    makeView('panel', null);

    bar = new WebContentsView({
      webPreferences: {
        preload: path.join(__dirname, 'tabs-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    bar.setBackgroundColor('#0f1115');
    win.contentView.addChildView(bar);
    bar.webContents.loadFile(path.join(__dirname, 'tabs.html')).catch(() => {});

    win.on('resize', layout);
    win.on('maximize', layout);
    win.on('unmaximize', layout);
    win.on('closed', () => {
      win = null;
      app.quit();
    });
    layout();
    show('panel');

    // Сервер бота работает внутри приложения и управляет вкладками через fonHost.
    global.fonHost = {
      show,
      open,
      url: (name) => (views[name] ? views[name].webContents.getURL() : ''),
    };
    require('../server.js');
    loadPanelWhenReady();
  });

  app.on('window-all-closed', () => app.quit());
}
