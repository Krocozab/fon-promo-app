const { chromium } = require('playwright-core');
const cfg = require('../config.json');

const ELECTRON = process.env.FON_ELECTRON === '1';
const TG_URL = 'https://web.telegram.org/k/';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Следит за чатами в web.telegram.org (вкладка в том же Яндекс Браузере).
 *
 * Основной режим: читает список диалогов через внутренний API страницы
 * (rootScope.managers.dialogsStorage) и достаёт ПОЛНЫЙ текст новых сообщений
 * через appMessagesManager.getHistory + getMessageByPeer. Это важно, потому что
 * превью в списке чатов обрезается примерно на 99 символах и может потерять код.
 *
 * Если внутренний API недоступен, работает старый режим по DOM-превью.
 */
class TelegramWeb {
  constructor(log, onText, watchNames = [], opts = {}) {
    this.log = log || (() => {});
    this.onText = onText || (() => {});
    this.browser = null;
    this.page = null;
    this.timer = null;
    this.status = 'off'; // off | opening | login | waiting | connected | error
    this.error = '';
    this.seen = new Map(); // peerId -> top message id
    this.domSeen = new Map(); // peerId/название -> превью (запасной режим)
    this.primed = false;
    this.watchNames = Array.isArray(watchNames) ? watchNames : [];
    this.commentNames = Array.isArray(opts.commentNames) ? opts.commentNames : [];
    this.watchComments = opts.watchComments !== false;
    this.watch = [];
    this.watchResolveAt = 0;
    this.watchSig = '';
    this.apiFails = 0; // подряд идущие неудачные проверки связи
    this.healthAt = 0; // когда последний раз проверяли связь
    this.busy = false;
    // channelPeerId -> discussionPeerId
    this.channelToDiscussion = new Map();
    // discussionPeerId -> { channelName, channelPeerId }
    this.discussionToChannel = new Map();
    // discussionPeerId -> время истечения наблюдения комментариями (мс)
    this.postWatchUntil = new Map();
    this.commentWatchMs = Number(opts.commentWatchMs) || 30 * 60 * 1000; // 30 минут на чтение комментариев под новым постом
  }

  state() {
    return {
      status: this.status,
      error: this.error,
      tab: !!(this.page && !this.page.isClosed()),
      chats: this.seen.size,
      watchComments: this.watchComments,
      watch: this.watch.map((w) => ({
        name: w.name,
        title: w.title,
        username: w.username,
        peerId: w.peerId,
        found: w.found,
        lastAt: w.lastAt || 0,
      })),
      discussions: [...this.discussionToChannel.entries()].map(([peerId, info]) => ({
        discussionPeerId: peerId,
        channelName: info.channelName,
        channelPeerId: info.channelPeerId,
      })),
    };
  }

  async ensurePage() {
    if (!this.browser) {
      this.browser = await chromium.connectOverCDP(`http://127.0.0.1:${Number(cfg.cdpPort || 9222)}`);
      this.browser.on('disconnected', () => {
        this.browser = null;
        this.page = null;
        this.status = 'off';
      });
    }
    const ctx = this.browser.contexts()[0];
    if (!ctx) throw new Error('нет контекста браузера');
    const findTg = () => ctx.pages().find((p) => !p.isClosed() && p.url().includes('web.telegram.org'));
    let page = findTg();
    if (!page && ELECTRON && global.fonHost) {
      // В приложении Telegram Web — встроенная вкладка: открываем её, новых окон не создаём.
      global.fonHost.open('telegram', TG_URL);
      for (let i = 0; i < 75 && !page; i++) {
        await wait(200);
        page = findTg();
      }
      if (!page) throw new Error('вкладка Telegram не открылась');
    }
    if (!page) {
      page = await ctx.newPage();
      await page.goto('https://web.telegram.org/k/', { waitUntil: 'domcontentloaded', timeout: 90000 }).catch(() => {});
    }
    this.page = page;
    return page;
  }

  async connect() {
    try {
      this.status = 'opening';
      this.error = '';
      this.seen.clear();
      this.domSeen.clear();
      this.primed = false;
      this.watch = [];
      this.watchResolveAt = 0;
      this.watchSig = '';
      this.apiFails = 0;
      this.healthAt = 0;
      this.busy = false;
      await this.ensurePage();
      if (ELECTRON && global.fonHost) global.fonHost.show('telegram');
      else await this.page.bringToFront().catch(() => {});
      this.startLoop();
      await this.tick();
      return { ok: true, ...this.state() };
    } catch (e) {
      this.status = 'error';
      this.error = e.message;
      return { ok: false, error: e.message };
    }
  }

  startLoop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => {
      this.tick().catch(() => {});
    }, 1000);
  }

  /**
   * Находит в списке чатов каналы, которые нужно держать под наблюдением.
   * Сопоставление по названию или @username (без учёта регистра).
   */
  async resolveWatch() {
    if (!this.watchNames.length) return;
    const allFound = this.watch.length === this.watchNames.length && this.watch.every((w) => w.found);
    if (allFound) return;
    if (Date.now() - this.watchResolveAt < 60000) return;
    this.watchResolveAt = Date.now();

    try {
      const found = await this.page.evaluate(async (names) => {
        const m = window.rootScope.managers;
        const api = window.apiManagerProxy;
        const res = await m.dialogsStorage.getDialogs({ limit: 500 });
        const norm = (s) => String(s || '').trim().toLowerCase();
        const targets = names.map(norm);
        const out = {};
        for (const d of res.dialogs || []) {
          let p;
          try {
            p = await api.getPeer(String(d.peerId));
          } catch {
            continue;
          }
          if (!p) continue;
          const title =
            p.title ||
            [p.firstName, p.lastName].filter(Boolean).join(' ') ||
            p.username ||
            '';
          const username =
            p.username ||
            (Array.isArray(p.usernames) && p.usernames[0] && p.usernames[0].username) ||
            '';
          const t = norm(title);
          const u = norm(username);
          for (let i = 0; i < names.length; i++) {
            if (out[i]) continue;
            if (t === targets[i] || u === targets[i] || (targets[i] && t.includes(targets[i]))) {
              out[i] = {
                name: names[i],
                peerId: String(d.peerId),
                title,
                username,
                found: true,
              };
            }
          }
        }
        return out;
      }, this.watchNames);

      this.watch = this.watchNames.map((name, i) => {
        const prev = this.watch.find((w) => w.name === name) || {};
        const f = found[i];
        return f
          ? { ...f, lastAt: prev.lastAt || 0 }
          : { name, peerId: '', title: '', username: '', found: false, lastAt: prev.lastAt || 0 };
      });

      const sig = this.watch.map((w) => `${w.name}:${w.found ? w.title + '@' + w.username : '-'}`).join('|');
      if (sig !== this.watchSig) {
        this.watchSig = sig;
        const ok = this.watch.filter((w) => w.found);
        const missing = this.watch.filter((w) => !w.found).map((w) => w.name);
        if (ok.length) {
          this.log(
            'Наблюдение: ' + ok.map((w) => `${w.title}${w.username ? ' (@' + w.username + ')' : ''}`).join(', ')
          );
        }
        if (missing.length) this.log('Наблюдение: не найдены — ' + missing.join(', '));
      }
    } catch (e) {
      this.log('Наблюдение: ошибка поиска каналов — ' + e.message);
    }
  }

  /**
   * Ищет группы обсуждения для отслеживаемых каналов.
   * Группа обсуждения обычно называется «Обсуждение «<название канала>»».
   * Сохраняет соответствие channelPeerId -> discussionPeerId.
   */
  async resolveDiscussionGroups() {
    if (!this.watchComments || !this.commentNames.length) return;
    try {
      const dialogs = await this.page.evaluate(async () => {
        const m = window.rootScope.managers;
        const res = await m.dialogsStorage.getDialogs({ limit: 500 });
        return (res.dialogs || []).map((d) => ({
          peerId: String(d.peerId),
          top: String(d.top_message != null ? d.top_message : d.topMessage != null ? d.topMessage : 0),
        }));
      });

      const peers = await this.page.evaluate(async (peerIds) => {
        const api = window.apiManagerProxy;
        const out = {};
        for (const pid of peerIds) {
          try {
            const p = await api.getPeer(pid);
            out[pid] = p;
          } catch {}
        }
        return out;
      }, dialogs.map((d) => d.peerId));

      const norm = (s) => String(s || '').trim().toLowerCase().replace(/[«»"']/g, '');

      for (const w of this.watch) {
        if (!w.found || !w.peerId) continue;
        if (!this.commentNames.includes(w.name)) continue;
        const channelTitle = norm(w.title);
        const channelPeerId = w.peerId;

        if (this.channelToDiscussion.has(channelPeerId)) continue;

        for (const d of dialogs) {
          const p = peers[d.peerId];
          if (!p) continue;
          const title = norm(p.title || '');
          if (!title) continue;
          const isDiscussion =
            /обсуждение|discussion|коммент/i.test(title) &&
            (title.includes(channelTitle) ||
              channelTitle.includes(title.replace(/(обсуждение|discussion|коммент)/i, '').trim()));
          if (isDiscussion && d.peerId !== channelPeerId) {
            this.channelToDiscussion.set(channelPeerId, d.peerId);
            this.discussionToChannel.set(d.peerId, {
              channelName: w.title,
              channelPeerId,
            });
            this.log(
              `Комментарии канала «${w.title}»: группа обсуждения найдена (${p.title || d.peerId})`
            );
            break;
          }
        }
      }
    } catch (e) {
      this.log('Поиск групп обсуждения: ' + e.message);
    }
  }

  async tick() {
    // Тик может длиться дольше секунды (проверка связи, чтение истории),
    // поэтому не даём новым тикам наслаиваться друг на друга.
    if (this.busy) return;
    this.busy = true;
    try {
      await this.tickOnce();
    } finally {
      this.busy = false;
    }
  }

  async tickOnce() {
    if (!this.page || this.page.isClosed()) {
      await this.ensurePage();
    }

    const snap = await this.page.evaluate(() => {
      const bodyText = document.body ? document.body.innerText || '' : '';
      const login = /Log in by QR Code|Scan with Telegram app|Log in by phone number|Вход по QR|Войти по номеру/i.test(
        bodyText
      );
      const hasChatlist = !!document.querySelector('.chatlist');
      const m = window.rootScope && window.rootScope.managers;
      const api = window.apiManagerProxy;
      const ready = !!(m && m.dialogsStorage && m.appMessagesManager && api);
      return { login, hasChatlist, ready };
    });

    if (snap.login) {
      if (this.status !== 'login') this.log('Telegram Web: ожидаю сканирование QR');
      this.status = 'login';
      return;
    }

    if (!snap.ready) {
      await this.tickDom(snap.hasChatlist);
      return;
    }

    // Проверка живой связи: список чатов WebK отдаёт из кэша даже при
    // оборванном соединении, поэтому без явного запроса статус врёт.
    const probeDue =
      Date.now() - this.healthAt >= (this.status === 'offline' ? 5000 : 10000);
    if (this.status === 'offline' && !probeDue) return;

    if (probeDue) {
      this.healthAt = Date.now();
      const probe = await this.page
        .evaluate(async () => {
          try {
            await Promise.race([
              window.rootScope.managers.apiManager.invokeApi('help.getConfig', {}),
              new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 4000)),
            ]);
            return 'ok';
          } catch (e) {
            const msg = String((e && e.message) || e);
            return /No method/i.test(msg) ? 'skip' : 'fail';
          }
        })
        .catch(() => 'fail');

      if (probe === 'ok' || probe === 'skip') {
        this.apiFails = 0;
        if (this.status === 'offline') {
          this.error = '';
          this.status = 'waiting';
          this.log('Telegram Web: связь восстановлена');
        }
      } else if (++this.apiFails >= 2) {
        if (this.status !== 'offline') {
          this.log('Telegram Web: нет связи с серверами Telegram');
        }
        this.status = 'offline';
        this.error =
          'Нет связи с Telegram: запросы не проходят. Похоже, провайдер блокирует Telegram — включите VPN.';
        return;
      }
    }

    const dialogs = await this.page.evaluate(async () => {
      try {
        const m = window.rootScope.managers;
        const res = await m.dialogsStorage.getDialogs({ limit: 500 });
        return (res.dialogs || []).map((d) => ({
          peerId: String(d.peerId),
          top: String(d.top_message != null ? d.top_message : d.topMessage != null ? d.topMessage : 0),
        }));
      } catch (e) {
        return { error: String((e && e.message) || e) };
      }
    });

    if (!Array.isArray(dialogs)) {
      this.status = snap.hasChatlist ? 'waiting' : 'login';
      return;
    }
    if (!dialogs.length) {
      this.status = snap.hasChatlist ? 'waiting' : 'login';
      return;
    }

    await this.resolveWatch();
    await this.resolveDiscussionGroups();
    const watched = new Map(
      this.watch.filter((w) => w.found && w.peerId).map((w) => [w.peerId, w])
    );
    const discussed = new Map(
      [...this.discussionToChannel.entries()].map(([peerId, info]) => [
        peerId,
        info,
      ])
    );

    const now = Date.now();

    // Снимаем истекшее наблюдение комментариями
    for (const [discussionId, until] of this.postWatchUntil) {
      if (until <= now) {
        this.postWatchUntil.delete(discussionId);
        this.log(
          `Комментарии под постом: наблюдение закончено (диалог ${discussionId})`
        );
      }
    }

    if (this.status !== 'connected') {
      this.status = 'connected';
      this.error = '';
      if (this.apiFails === 0) this.log('Telegram Web подключён, чатов в списке: ' + dialogs.length);
    }

    if (!this.primed) {
      for (const d of dialogs) this.seen.set(d.peerId, d.top);
      this.primed = true;
      return;
    }

    const changed = [];
    for (const d of dialogs) {
      const prev = this.seen.get(d.peerId);
      if (prev === undefined) {
        // новый чат появился в списке — старые сообщения не трогаем
        this.seen.set(d.peerId, d.top);
        continue;
      }
      if (d.top !== prev) {
        changed.push({ peerId: d.peerId, prevTop: prev });
        this.seen.set(d.peerId, d.top);
        const w = watched.get(d.peerId);
        if (w) {
          const discussionId = this.channelToDiscussion.get(d.peerId);
          if (discussionId) {
            this.postWatchUntil.set(
              discussionId,
              now + this.commentWatchMs
            );
            this.log(
              `Новый пост в «${w.title}»: читаю комментарии 30 минут (диалог ${discussionId})`
            );
          }
        }
      }
    }

    // Также читаем диалоги, под которыми идет 30-минутное наблюдение комментариями
    for (const [discussionId] of this.postWatchUntil) {
      if (!changed.some((c) => c.peerId === discussionId)) {
        changed.push({
          peerId: discussionId,
          prevTop: this.seen.get(discussionId) || 0,
        });
      }
    }

    if (!changed.length) return;

    const fetched = await this.page.evaluate(async (list) => {
      const m = window.rootScope.managers;
      const api = window.apiManagerProxy;
      const out = [];
      const titles = {};

      const getTitle = async (peerId) => {
        if (titles[peerId]) return titles[peerId];
        const t = { title: '', username: '' };
        try {
          const p = await api.getPeer(peerId);
          if (p) {
            t.title =
              p.title ||
              [p.firstName, p.lastName].filter(Boolean).join(' ') ||
              p.username ||
              '';
            t.username =
              p.username ||
              (Array.isArray(p.usernames) && p.usernames[0] && p.usernames[0].username) ||
              '';
          }
        } catch {}
        titles[peerId] = t;
        return t;
      };

      for (const c of list) {
        try {
          const h = await Promise.race([
            m.appMessagesManager.getHistory({ peerId: c.peerId, limit: 20 }),
            new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 5000)),
          ]);
          const mids = (h.history || [])
            .filter((mid) => Number(mid) > Number(c.prevTop))
            .sort((a, b) => Number(a) - Number(b));

          const meta = await getTitle(c.peerId);

          for (const mid of mids) {
            const msg = await m.appMessagesManager.getMessageByPeer(c.peerId, mid);
            if (!msg || msg.action) continue;
            const text = msg.message || msg.text || '';
            if (!text) continue;
            const replyTo = msg.reply_to || msg.replyTo || null;
            out.push({
              peerId: c.peerId,
              mid: String(mid),
              date: Number(msg.date) || 0,
              text,
              title: meta.title,
              username: meta.username,
              replyTo: replyTo
                ? {
                    peerId: String(
                      replyTo.reply_to_peer_id ||
                        replyTo.replyToPeerId ||
                        replyTo.peer_id ||
                        ''
                    ),
                    msgId: String(
                      replyTo.reply_to_msg_id ||
                        replyTo.replyToMsgId ||
                        replyTo.id ||
                        ''
                    ),
                  }
                : null,
            });
          }
        } catch (e) {
          out.push({ peerId: c.peerId, error: String((e && e.message) || e) });
        }
      }
      return out;
    }, changed);

    for (const item of fetched) {
      if (item.error) {
        this.log('Telegram Web: не удалось прочитать историю — ' + item.error);
        continue;
      }

      const w = watched.get(item.peerId);
      if (w) w.lastAt = Date.now();

      // Если это группа обсуждения — обрабатываем только комментарии-ответы
      // на посты отслеживаемых каналов.
      const dInfo = discussed.get(item.peerId);
      if (dInfo) {
        const until = this.postWatchUntil.get(item.peerId);
        if (!until || until <= Date.now()) continue; // окно наблюдения комментариев закрыто
        const rt = item.replyTo;
        if (!rt || !rt.peerId) continue; // не ответ на пост — пропускаем
        const channelWatched = watched.get(rt.peerId);
        if (!channelWatched) continue; // ответ не на канал из списка — пропускаем
        this.onText(item.text, {
          id: item.mid,
          date: item.date || 0,
          channel: channelWatched.title || 'Telegram',
          username: channelWatched.username || '',
          priority: true,
          comment: true,
        });
        continue;
      }

      this.onText(item.text, {
        id: item.mid,
        date: item.date || 0,
        channel: item.title || 'Telegram',
        username: item.username || '',
        priority: !!w,
      });
    }
  }

  /** Запасной режим: превью из списка чатов (может быть обрезано). */
  async tickDom(hasChatlist) {
    const snap = await this.page.evaluate(() => {
      const items = [];
      const nodes = document.querySelectorAll(
        '.chatlist-chat, .chatlist .chatlist-chat, .chatlist-chat-container'
      );
      for (const el of nodes) {
        const titleEl = el.querySelector('.peer-title, .row-title, .user-title');
        const subEl = el.querySelector('.row-subtitle, .last-message, .dialog-subtitle');
        const id = titleEl ? titleEl.innerText.trim() : '';
        items.push({
          id: String(id),
          title: titleEl ? titleEl.innerText.trim() : '',
          sub: subEl ? subEl.innerText.trim() : '',
        });
      }
      return { items };
    });

    if (!snap.items.length) {
      this.status = hasChatlist ? 'waiting' : 'login';
      return;
    }

    if (this.status !== 'connected') {
      this.status = 'connected';
      this.log('Telegram Web подключён (режим превью), чатов в списке: ' + snap.items.length);
    }

    if (!this.primed) {
      for (const it of snap.items) this.domSeen.set(it.id, it.sub);
      this.primed = true;
      return;
    }

    const alive = new Set();
    for (const it of snap.items) {
      alive.add(it.id);
      const prev = this.domSeen.get(it.id);
      if (prev === undefined) {
        this.domSeen.set(it.id, it.sub);
        continue;
      }
      if (it.sub && it.sub !== prev) {
        this.domSeen.set(it.id, it.sub);
        this.onText(it.sub, { channel: it.title });
      }
    }
    for (const key of [...this.domSeen.keys()]) {
      if (!alive.has(key)) this.domSeen.delete(key);
    }
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.status = 'off';
    this.seen.clear();
    this.domSeen.clear();
    this.primed = false;
  }
}

module.exports = { TelegramWeb };
