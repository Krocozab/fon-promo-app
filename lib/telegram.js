const fs = require('fs');
const path = require('path');
const QRCode = require('qrcode');
const { TelegramClient } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { NewMessage } = require('telegram/events');

const cfg = require('../config.json');

const SESSION_FILE = path.join(__dirname, '..', 'telegram-session.txt');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function withTimeout(promise, ms, message) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(message)), ms)),
  ]);
}

class TelegramWatcher {
  constructor(log, onText) {
    this.log = log || (() => {});
    this.onText = onText || (() => {});
    this.client = null;
    this.status = 'off'; // off | no-creds | no-session | connecting | qr | need-password | connected | error
    this.error = '';
    this.me = null;
    this.qr = null;
    this.qrAt = 0;
    this.allowed = new Set();
    this.chatCache = new Map();
    this.passwordResolver = null;
    this._onText = this._onText.bind(this);
  }

  conf() {
    return cfg.telegram || {};
  }

  creds() {
    const c = this.conf();
    return {
      apiId: Number(process.env.TG_API_ID || c.apiId || 0),
      apiHash: String(process.env.TG_API_HASH || c.apiHash || ''),
    };
  }

  hasSession() {
    return fs.existsSync(SESSION_FILE) && fs.readFileSync(SESSION_FILE, 'utf8').trim().length > 20;
  }

  state() {
    return {
      status: this.status,
      error: this.error,
      me: this.me ? { id: String(this.me.id), username: this.me.username || '', name: [this.me.firstName, this.me.lastName].filter(Boolean).join(' ') } : null,
      qr: this.status === 'qr' ? this.qr : null,
      needPassword: this.status === 'need-password',
      hasSession: this.hasSession(),
      channels: [...this.allowed],
    };
  }

  async connect() {
    if (this.client && this.status === 'connected') return true;
    const { apiId, apiHash } = this.creds();
    if (!apiId || !apiHash) {
      this.status = 'no-creds';
      return false;
    }
    if (!this.hasSession()) {
      this.status = 'no-session';
      return false;
    }

    try {
      this.status = 'connecting';
      const session = new StringSession(fs.readFileSync(SESSION_FILE, 'utf8').trim());
      this.client = new TelegramClient(session, apiId, apiHash, {
        connectionRetries: 5,
        autoReconnect: true,
        retryDelay: 2000,
        useWSS: true,
      });
      await withTimeout(
        this.client.connect(),
        20000,
        'Нет соединения с Telegram (сеть блокирует MTProto)'
      );
      if (!(await this.client.isUserAuthorized())) {
        this.status = 'no-session';
        return false;
      }
      await this.afterLogin();
      return true;
    } catch (e) {
      this.status = 'error';
      this.error = e.message || String(e);
      this.log('Telegram: ошибка подключения — ' + this.error);
      return false;
    }
  }

  async afterLogin() {
    this.me = await this.client.getMe();
    await this.resolveChannels();
    this.client.addEventHandler(this._onText, new NewMessage({}));
    this.status = 'connected';
    this.error = '';
    const who = this.me.username ? '@' + this.me.username : this.me.id.toString();
    this.log('Telegram подключён: ' + who + (this.allowed.size ? `, каналов: ${this.allowed.size}` : ', слушаю все чаты'));
  }

  async resolveChannels() {
    this.allowed = new Set();
    const list = this.conf().channels || [];
    for (const name of list) {
      try {
        const ent = await this.client.getEntity(name);
        if (ent && ent.id != null) this.allowed.add(String(ent.id));
      } catch (e) {
        this.log('Telegram: не найден канал ' + name);
      }
    }
  }

  async _onText(event) {
    try {
      const msg = event.message;
      if (!msg || msg.out) return;
      if (msg.action) return; // сервисные сообщения (вход, закреп и т.п.)

      if (this.allowed.size) {
        const cid = msg.peerId && msg.peerId.channelId != null ? String(msg.peerId.channelId) : null;
        if (!cid || !this.allowed.has(cid)) return;
      }

      const text = msg.message || msg.text || '';
      if (!text) return;

      const peer = msg.peerId || null;
      let cid = null;
      if (peer) {
        if (peer.channelId != null) cid = 'c' + peer.channelId.toString();
        else if (peer.chatId != null) cid = 'g' + peer.chatId.toString();
        else if (peer.userId != null) cid = 'u' + peer.userId.toString();
      }

      let chat = cid ? this.chatCache.get(cid) : null;
      if (!chat && peer) {
        try {
          const ent = await this.client.getEntity(peer);
          chat = {
            title:
              ent.title ||
              [ent.firstName, ent.lastName].filter(Boolean).join(' ') ||
              ent.username ||
              'без названия',
            username: ent.username || '',
          };
        } catch {
          chat = { title: 'неизвестный чат', username: '' };
        }
        if (cid) this.chatCache.set(cid, chat);
      }

      this.onText(text, {
        id: String(msg.id || ''),
        date: msg.date || 0,
        channel: chat ? chat.title : '',
        username: chat ? chat.username : '',
      });
    } catch (e) {
      this.log('Telegram: ошибка обработки сообщения — ' + e.message);
    }
  }

  async startQrLogin() {
    const { apiId, apiHash } = this.creds();
    if (!apiId || !apiHash) {
      this.status = 'no-creds';
      this.error = 'Сначала укажите api_id и api_hash';
      return { ok: false, error: this.error };
    }

    try {
      if (this.client) {
        await this.client.disconnect().catch(() => {});
        this.client = null;
      }
      this.status = 'qr';
      this.error = '';
      this.qr = null;

      const session = new StringSession('');
      this.client = new TelegramClient(session, apiId, apiHash, {
        connectionRetries: 5,
        useWSS: true,
      });
      await withTimeout(
        this.client.connect(),
        20000,
        'Нет соединения с Telegram: сеть не пускает MTProto. Попробуйте Telegram Web.'
      );

      this.client
        .signInUserWithQrCode(
          { apiId, apiHash },
          {
            qrCode: async (code) => {
              const token = Buffer.from(code.token).toString('base64url');
              const url = 'tg://login?token=' + token;
              this.qr = await QRCode.toDataURL(url, { margin: 1, width: 320 });
              this.qrAt = Date.now();
            },
            password: async () => {
              this.status = 'need-password';
              return new Promise((resolve) => {
                this.passwordResolver = resolve;
              });
            },
            onError: (e) => {
              this.error = e.message || String(e);
              this.log('Telegram: ' + this.error);
            },
          }
        )
        .then(async () => {
          fs.writeFileSync(SESSION_FILE, this.client.session.save(), 'utf8');
          this.qr = null;
          this.passwordResolver = null;
          await this.afterLogin();
        })
        .catch((e) => {
          this.status = 'error';
          this.error = e.message || String(e);
          this.qr = null;
          this.log('Telegram: вход не удался — ' + this.error);
        });

      return { ok: true };
    } catch (e) {
      this.status = 'error';
      this.error = e.message || String(e);
      return { ok: false, error: this.error };
    }
  }

  submitPassword(pwd) {
    if (!this.passwordResolver) return false;
    const r = this.passwordResolver;
    this.passwordResolver = null;
    this.status = 'qr';
    r(String(pwd || ''));
    return true;
  }

  async logout() {
    try {
      if (this.client) await this.client.disconnect();
    } catch {}
    this.client = null;
    this.me = null;
    this.status = 'no-session';
    this.qr = null;
    try {
      fs.unlinkSync(SESSION_FILE);
    } catch {}
    this.log('Telegram отключён, сессия удалена');
  }
}

module.exports = { TelegramWatcher, SESSION_FILE };
