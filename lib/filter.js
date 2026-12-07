// Фильтр кодов до отправки на сайт: формат, чёрный список, каналы в игноре,
// и коды, которые уже пробовали раньше (по results.csv).
const fs = require('fs');
const { category, FINAL, readCsv } = require('./stats');

// Все 377 настоящих кодов в истории (успешные и «уже использован»)
// — ровно 8 символов, без 0, 1, I, L, O.
const DEFAULTS = {
  enabled: true,
  pattern: '^[2-9A-HJKMNP-Z]{8}$',
  blacklist: [],
  skipTried: true,
  ignoreChannels: [],
};

const CAT_LABEL = {
  success: 'уже активирован',
  used: 'был исчерпан',
  junk: 'сайт его не нашёл',
  already: 'уже участвуем в акции',
};

class CodeFilter {
  constructor(cfg, resultsFile, filteredFile) {
    this.cfg = cfg;
    this.resultsFile = resultsFile;
    this.filteredFile = filteredFile;
    this.tried = new Map(); // code -> { cat, at }
    this.rejected = [];
    this.count = 0;
    if (!fs.existsSync(filteredFile)) fs.writeFileSync(filteredFile, 'time;code;reason;source;channel\n', 'utf8');
    for (const r of readCsv(resultsFile)) this.markTried(r.code, r.status, r.message, r.time);
  }

  conf() {
    return { ...DEFAULTS, ...(this.cfg.filter || {}) };
  }

  regex() {
    const p = this.conf().pattern;
    if (p === this._p) return this._re;
    this._p = p;
    try {
      this._re = p ? new RegExp(p, 'i') : null;
    } catch {
      this._re = null;
    }
    return this._re;
  }

  markTried(code, status, message, at) {
    if (!code) return;
    const cat = category(status, message);
    if (FINAL.has(cat)) this.tried.set(code, { cat, at: at || new Date().toISOString() });
  }

  /** null — код можно отправлять; иначе причина отсева. */
  check(code, meta = {}) {
    const c = this.conf();
    if (!c.enabled) return null;
    const names = [meta.channel, meta.username].filter(Boolean).map((s) => String(s).toLowerCase());
    const ign = (c.ignoreChannels || []).map((s) => String(s).toLowerCase());
    if (names.some((n) => ign.includes(n))) return 'канал в игноре';
    const bad = (c.blacklist || []).map((w) => String(w).trim().toUpperCase()).filter(Boolean);
    const hit = bad.find((w) => code.includes(w));
    if (hit) return 'чёрный список: ' + hit;
    const re = this.regex();
    if (re && !re.test(code)) return 'не похож на код Fonbet';
    if (c.skipTried && this.tried.has(code)) {
      const t = this.tried.get(code);
      const day = String(t.at).slice(0, 10).split('-').reverse().slice(0, 2).join('.');
      return `уже пробовали ${day}: ${CAT_LABEL[t.cat] || t.cat}`;
    }
    return null;
  }

  reject(code, reason, source, meta = {}) {
    const row = {
      code,
      reason,
      source: source || '',
      channel: meta.channel || '',
      channelUser: meta.username || '',
      at: Date.now(),
    };
    this.count++;
    this.rejected.push(row);
    if (this.rejected.length > 300) this.rejected.shift();
    const clean = (s) => String(s || '').replace(/[\r\n;]/g, ' ');
    try {
      fs.appendFileSync(
        this.filteredFile,
        [new Date(row.at).toISOString(), code, clean(reason), clean(row.source), clean(row.channel)].join(';') + '\n',
        'utf8'
      );
    } catch {}
  }

  forget(code) {
    this.rejected = this.rejected.filter((r) => r.code !== code);
  }

  state() {
    return { conf: this.conf(), rejected: this.rejected.slice(-60), count: this.count };
  }
}

module.exports = { CodeFilter, DEFAULTS };
