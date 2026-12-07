const $ = (id) => document.getElementById(id);

const LABELS = { idle: 'ожидание', running: 'работает', paused: 'пауза', stopped: 'нет связи' };
const LABELS_FLAT = { pending: 'в очереди', running: 'отправляется', success: 'успешно', fail: 'ошибка', unknown: 'неясно' };
const PROMO_LABELS = { pending: 'в очереди', running: 'отправляется на сайт', success: 'успешно', fail: 'ошибка', unknown: 'неясно' };
const FILTERS = {
  all: () => true,
  success: (q) => q.status === 'success',
  fail: (q) => q.status === 'fail' || q.status === 'unknown',
  active: (q) => q.status === 'pending' || q.status === 'running',
};

let lastQueueKey = '';
let lastQueue = [];
let queueFilter = 'all';
let promoCode = '';
let seenSuccess = null; // множество уже виденных успешных кодов
const prevCounts = {};

async function api(path, body) {
  const opt = body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  const r = await fetch(path, opt);
  return r.json();
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function toast(text, type = '') {
  const el = document.createElement('div');
  el.className = 'toast ' + type;
  el.textContent = text;
  $('toasts').appendChild(el);
  setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 300); }, type === 'bad' ? 6000 : 3500);
}

function setPill(status, paused) {
  const s = paused ? 'paused' : status;
  $('pill').className = 'pill ' + s;
  $('pillText').textContent = LABELS[s] || s;
}

function fmtTime(ts) {
  if (!ts) return '';
  return new Date(ts).toLocaleTimeString('ru-RU');
}

function sourceLabel(q) {
  const star = q.priority ? '★ ' : '';
  if (q.channel) return star + q.channel + (q.channelUser ? ' @' + q.channelUser : '');
  if (q.source === 'clipboard') return star + 'буфер';
  if (q.source === 'manual') return star + 'вручную';
  if (q.source === 'telegram') return star + 'Telegram';
  return star + (q.source || '');
}

function setCount(id, value) {
  const el = $(id);
  const v = value || 0;
  if (prevCounts[id] !== undefined && prevCounts[id] !== v) {
    const tile = el.parentElement;
    tile.classList.remove('bump');
    void tile.offsetWidth;
    tile.classList.add('bump');
  }
  prevCounts[id] = v;
  el.textContent = v;
}

function renderCounts(c) {
  setCount('cSuccess', c.success);
  setCount('cFail', c.fail);
  setCount('cUnknown', c.unknown);
  setCount('cPending', c.pending);
  setCount('cFiltered', c.filtered);
  const done = (c.success || 0) + (c.fail || 0) + (c.unknown || 0);
  const rate = done ? ((c.success || 0) / done) * 100 : 0;
  $('cRate').textContent = done ? (rate < 10 ? rate.toFixed(1).replace('.', ',') : Math.round(rate)) + '%' : '—';
  const active = (c.pending || 0) + (c.running || 0);
  document.title = (active ? `(${active}) ` : '') + 'Fonbet promo';
}

function renderTabs(queue) {
  document.querySelectorAll('#queueTabs button').forEach((b) => {
    const n = queue.filter(FILTERS[b.dataset.f]).length;
    const base = b.dataset.label || (b.dataset.label = b.textContent);
    b.innerHTML = escapeHtml(base) + (n ? `<span class="n">${n}</span>` : '');
    b.classList.toggle('on', b.dataset.f === queueFilter);
  });
}

function renderQueue(queue, force) {
  const key = JSON.stringify(queue.map((q) => [q.code, q.status, q.message, q.finishedAt, q.channel, q.priority, q.totalMs]));
  if (key === lastQueueKey && !force) return;
  lastQueueKey = key;
  lastQueue = queue;
  renderTabs(queue);

  const body = $('queue');
  $('queueCount').textContent = queue.length ? `(${queue.length})` : '';
  const rows = queue.map((q, i) => ({ q, num: i + 1 })).filter(({ q }) => FILTERS[queueFilter](q)).reverse();
  if (!rows.length) {
    body.innerHTML = queue.length
      ? '<tr><td colspan="7"><div class="empty">В этом фильтре пусто.</div></td></tr>'
      : '<tr><td colspan="7"><div class="empty"><b>Пока пусто</b>Скопируй сообщение с кодом или дождись нового поста в Telegram.</div></td></tr>';
    return;
  }
  body.innerHTML = rows
    .map(({ q, num }) => {
      const time = q.finishedAt ? fmtTime(q.finishedAt) : q.startedAt ? fmtTime(q.startedAt) : '';
      return `<tr class="row-${q.status}">
        <td class="num">${num}</td>
        <td class="code">${escapeHtml(q.code)}</td>
        <td class="src">${escapeHtml(sourceLabel(q))}</td>
        <td><span class="badge ${q.status}">${LABELS_FLAT[q.status] || q.status}</span></td>
        <td class="msg">${escapeHtml(q.message || '')}</td>
        ${speedCell(q)}
        <td class="time">${time}</td>
      </tr>`;
    })
    .join('');
}

// ── скорость ──
function fmtSec(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  if (ms < 10000) return (ms / 1000).toFixed(1).replace('.', ',') + ' с';
  if (ms < 60000) return Math.round(ms / 1000) + ' с';
  const m = Math.floor(ms / 60000);
  const s = Math.round((ms % 60000) / 1000);
  return m + ' мин' + (s ? ' ' + s + ' с' : '');
}

function speedCell(q) {
  if (q.totalMs === null || q.totalMs === undefined) return '<td class="speed-cell"></td>';
  const parts = [];
  if (q.detectMs !== null && q.detectMs !== undefined) parts.push('пост → бот: ' + fmtSec(q.detectMs));
  if (q.queueMs !== null && q.queueMs !== undefined) parts.push('очередь: ' + fmtSec(q.queueMs));
  if (q.submitMs !== null && q.submitMs !== undefined) parts.push('сайт: ' + fmtSec(q.submitMs));
  const cls = q.totalMs <= 5000 ? 'fast' : q.totalMs >= 20000 ? 'slow' : '';
  const from = q.postAt ? 'от поста' : 'без времени поста';
  return `<td class="speed-cell ${cls}" title="${escapeHtml(parts.join(' · '))}"><b>${fmtSec(q.totalMs)}</b><br>${from}</td>`;
}

// ── фильтр ──
let blacklistDirty = false;
const SRC_SHORT = { clipboard: 'буфер', telegram: 'Telegram', manual: 'вручную' };

function renderFilter(f) {
  if (!f) return;
  const c = f.conf || {};
  $('fltEnabled').checked = c.enabled !== false;
  $('fltTried').checked = c.skipTried !== false;
  const pill = $('fltPill');
  pill.className = 'pill ' + (c.enabled !== false ? 'running' : 'idle');
  pill.textContent = c.enabled !== false ? 'вкл' : 'выкл';
  if (!blacklistDirty && document.activeElement !== $('fltBlacklist')) {
    $('fltBlacklist').value = (c.blacklist || []).join(' ');
  }
  $('rejCount').textContent = f.count ? `(${f.count} с запуска)` : '';
  const key = JSON.stringify((f.rejected || []).map((r) => [r.code, r.at]));
  if (key === renderFilter.key) return;
  renderFilter.key = key;
  $('rejected').innerHTML = (f.rejected || [])
    .slice(-12)
    .reverse()
    .map((r) => {
      const from = r.channel || SRC_SHORT[r.source] || r.source || '';
      return `<div class="rej">
        <span class="rc" title="${escapeHtml(r.code)}">${escapeHtml(r.code)}</span>
        <button class="ghost xs" data-force="${escapeHtml(r.code)}" data-src="${escapeHtml(r.source || '')}" data-ch="${escapeHtml(r.channel || '')}" title="Отправить на сайт, несмотря на фильтр">Отправить</button>
        <span class="rr" title="${escapeHtml(r.reason + (from ? ' · ' + from : ''))}">${escapeHtml(r.reason)}${from ? ' · ' + escapeHtml(from) : ''} · ${fmtTime(r.at)}</span>
      </div>`;
    })
    .join('');
}

// ── каналы и скорость ──
let chFilter = 'all';
let lastStats = null;
const VERDICT = { good: 'рабочий', junk: 'мусорный', few: 'мало данных' };
const pct = (x) => (x ? Math.round(x * 100) + '%' : '0%');

function renderSpeed(sp) {
  const box = $('speed');
  if (!sp || !sp.samples) {
    box.innerHTML = '<div class="speed-empty">Скорость появится после первых кодов на этой версии: старые записи время не хранили.</div>';
    return;
  }
  const tile = (cls, label, ms, note) =>
    `<div class="sp ${cls}"><span title="${escapeHtml(label)}">${label}</span><b>${fmtSec(ms)}</b>${note ? `<small>${note}</small>` : ''}</div>`;
  box.innerHTML =
    tile('win', 'Успели: пост → ответ', sp.winMs, sp.winN ? `медиана, кодов: ${sp.winN}` : 'пока нет') +
    tile('late', 'Опоздали: пост → ответ', sp.lateMs, sp.lateN ? `медиана, кодов: ${sp.lateN}` : 'пока нет') +
    tile('', 'Пост → бот увидел', sp.detectMs, '±1 с, точность Telegram') +
    tile('', 'Очередь + сайт', (sp.queueMs || 0) + (sp.submitMs || 0), `очередь ${fmtSec(sp.queueMs)} · сайт ${fmtSec(sp.submitMs)}`);
}

function renderChannels(st) {
  if (!st) return;
  lastStats = st;
  $('statsSince').textContent = st.since ? `(с ${new Date(st.since).toLocaleDateString('ru-RU')})` : '';
  renderSpeed(st.speed);
  document.querySelectorAll('#chTabs button').forEach((b) => {
    const n = st.channels.filter((c) => b.dataset.f === 'all' || c.verdict === b.dataset.f).length;
    const base = b.dataset.label || (b.dataset.label = b.textContent);
    b.innerHTML = escapeHtml(base) + (n ? `<span class="n">${n}</span>` : '');
    b.classList.toggle('on', b.dataset.f === chFilter);
  });
  const list = st.channels.filter((c) => chFilter === 'all' || c.verdict === chFilter);
  if (!list.length) {
    $('channels').innerHTML = '<tr><td colspan="9"><div class="empty">Пока пусто.</div></td></tr>';
    return;
  }
  const n = (v, cls) => `<td class="r ${v ? cls || '' : 'zero'}">${v || 0}</td>`;
  $('channels').innerHTML = list
    .map((c) => {
      const v = c.ignored ? '<span class="verdict ign">в игноре</span>' : `<span class="verdict ${c.verdict}">${VERDICT[c.verdict]}</span>`;
      const btn = c.isSource
        ? ''
        : `<button class="ghost xs" data-ign="${escapeHtml(c.channel)}" data-on="${c.ignored ? 0 : 1}" title="${c.ignored ? 'Снова брать коды из этого канала' : 'Не брать коды из этого канала'}">${c.ignored ? 'Вернуть' : 'Игнор'}</button>`;
      return `<tr class="${c.ignored ? 'ignored' : ''}">
        <td class="chn ${c.isSource ? 'src' : ''}" title="${escapeHtml(c.channel)}">${escapeHtml(c.channel)}</td>
        ${n(c.attempts)}
        ${n(c.real, 'okn')}
        <td class="r ${c.real ? 'okn' : 'zero'}">${pct(c.realRate)}</td>
        ${n(c.junk, 'badn')}
        ${n(c.filtered)}
        <td class="r ${c.speedMs === null ? 'zero' : ''}">${fmtSec(c.speedMs)}</td>
        <td>${v}</td>
        <td>${btn}</td>
      </tr>`;
    })
    .join('');
}

async function refreshStats() {
  try {
    renderChannels(await api('/api/stats'));
  } catch {}
}

function notifySuccesses(queue) {
  const ok = queue.filter((q) => q.status === 'success').map((q) => q.code + '|' + (q.finishedAt || ''));
  if (seenSuccess === null) { seenSuccess = new Set(ok); return; }
  for (const k of ok) {
    if (!seenSuccess.has(k)) {
      seenSuccess.add(k);
      toast('✓ Код ' + k.split('|')[0] + ' активирован', 'ok');
    }
  }
}

function renderLog(rows) {
  const box = $('log');
  const atBottom = box.scrollTop + box.clientHeight >= box.scrollHeight - 30;
  box.innerHTML = rows
    .map((r) => {
      const l = String(r.line || '');
      const cls = /успеш|активирован|подключён/i.test(l) ? 'l-ok' : /ошиб|не удалось|error|нет связи/i.test(l) ? 'l-bad' : '';
      return `<div class="${cls}"><span class="t">${escapeHtml(r.t)}</span>${escapeHtml(l)}</div>`;
    })
    .join('');
  if (atBottom) box.scrollTop = box.scrollHeight;
}

const TG_LABELS = {
  off: ['idle', 'выкл'],
  'no-creds': ['paused', 'нужны ключи'],
  'no-session': ['idle', 'нет входа'],
  connecting: ['paused', 'подключение'],
  qr: ['paused', 'ждёт QR'],
  'need-password': ['paused', 'нужен пароль'],
  connected: ['running', 'подключён'],
  error: ['stopped', 'ошибка'],
};
const TW_LABELS = {
  off: ['idle', 'выключен'],
  opening: ['paused', 'открываю'],
  login: ['paused', 'ждёт QR'],
  waiting: ['paused', 'ждёт чаты'],
  connected: ['running', 'подключён'],
  offline: ['stopped', 'нет связи'],
  error: ['stopped', 'ошибка'],
};

function renderTelegramWeb(tw) {
  if (!tw) return;
  const [cls, label] = TW_LABELS[tw.status] || ['idle', tw.status];
  const pill = $('twStatus');
  pill.className = 'pill ' + cls;
  pill.textContent = label + (tw.status === 'connected' && tw.chats ? ` · ${tw.chats}` : '');
  pill.title = tw.error || (tw.status === 'connected' ? `чатов в списке: ${tw.chats}` : '');
  $('twWatch').innerHTML = (tw.watch || [])
    .map((w) => {
      const title = escapeHtml(w.title || w.name);
      const user = w.username ? ' @' + escapeHtml(w.username) : '';
      const when = w.lastAt ? ' · ' + fmtTime(w.lastAt) : '';
      return `<span class="wchip ${w.found ? 'on' : 'off'}" title="${w.found ? 'канал под наблюдением' : 'канал не найден в списке чатов'}">${w.found ? '★' : '·'} ${title}${user}${when}</span>`;
    })
    .join('');
}

function renderTelegram(tg) {
  if (!tg) return;
  const [cls, label] = TG_LABELS[tg.status] || ['idle', tg.status];
  const pill = $('tgStatus');
  pill.className = 'pill ' + cls;
  pill.textContent = 'API: ' + label;
  if (tg.apiId && !$('tgApiId').value && document.activeElement !== $('tgApiId')) $('tgApiId').value = tg.apiId;

  const qrBox = $('tgQrBox');
  const hasQr = tg.qr && String(tg.qr).startsWith('data:image');
  if (hasQr) {
    if ($('tgQr').getAttribute('src') !== tg.qr) $('tgQr').src = tg.qr;
    qrBox.classList.remove('hidden');
  } else {
    $('tgQr').removeAttribute('src');
    qrBox.classList.add('hidden');
  }
  $('tgPwdBox').classList.toggle('hidden', !tg.needPassword);
  if (hasQr || tg.needPassword) $('advanced').open = true;

  let me = '';
  if (tg.me) {
    me = tg.me.username ? '@' + tg.me.username : tg.me.name;
    me += tg.channels && tg.channels.length ? ` · каналов: ${tg.channels.length}` : ' · все чаты';
  } else if (tg.error) {
    me = tg.error;
  }
  $('tgMe').textContent = me;
}

function setPromoStatus(text, status) {
  const el = $('promoStatus');
  if (!text) { el.className = 'promo-status hidden'; el.textContent = ''; return; }
  el.className = 'promo-status ' + (status || 'pending');
  el.textContent = text;
}

function showNote(text) {
  if (!text) return;
  $('note').textContent = text;
  $('note').classList.remove('hidden');
}

async function refresh() {
  try {
    const s = await api('/api/state');
    setPill(s.running ? 'running' : 'idle', s.paused);
    renderCounts(s.counts || {});
    if (s.engine.mode === 'electron') {
      // В отдельном приложении профиль Яндекса не нужен: вход хранится внутри приложения.
      $('btnRefresh').classList.add('hidden');
      $('btnMain').textContent = 'Переподключить вкладки';
      $('btnMain').title = 'Заново подключиться к вкладкам Fonbet и Telegram в окне приложения';
    }

    if (!s.engine.ready && s.engine.note) showNote(s.engine.note);
    else $('note').classList.add('hidden');

    $('clipToggle').checked = !!s.clipboardAuto;
    $('autoStartToggle').checked = !!s.autoStart;
    renderTelegram(s.telegram);
    renderTelegramWeb(s.telegramWeb);
    renderFilter(s.filter);
    renderQueue(s.queue);
    notifySuccesses(s.queue);
    if (promoCode) {
      const item = s.queue.slice().reverse().find((q) => q.code === promoCode);
      if (item) {
        const label = PROMO_LABELS[item.status] || item.status;
        setPromoStatus(`${item.code} — ${label}${item.message ? ': ' + item.message : ''}`, item.status);
      }
    }
    renderLog(s.log);
  } catch {
    setPill('stopped');
  }
}

async function addManual() {
  const raw = $('manual').value;
  if (!raw.trim()) return;
  const codes = raw
    .replace(/([A-Za-z0-9])[ \t]*\*+[ \t]*(?=[A-Za-z0-9])/g, '$1')
    .split(/[\s,;]+/)
    .filter(Boolean);
  const r = await api('/api/codes', { codes, source: 'manual' });
  if (r.added) {
    $('manual').value = '';
    toast(`Добавлено в очередь: ${r.added}`, 'ok');
  } else {
    toast('Кодов не найдено или они уже в очереди', 'bad');
  }
  refresh();
}

async function activatePromo() {
  const raw = $('promo').value.trim();
  if (!raw) { $('promo').focus(); return; }
  const btn = $('promoActivate');
  btn.disabled = true;
  try {
    const r = await api('/api/activate', { code: raw });
    if (!r.ok) { setPromoStatus(r.error || 'Не удалось добавить код', 'fail'); return; }
    promoCode = r.code;
    $('promo').value = '';
    setPromoStatus(`${r.code} — в очереди`, 'pending');
  } catch {
    setPromoStatus('Нет связи с ботом (localhost:7777)', 'fail');
  } finally {
    btn.disabled = false;
    refresh();
  }
}

async function withBusy(btn, fn) {
  btn.disabled = true;
  try { await fn(); } catch (e) { toast('Ошибка: ' + (e.message || e), 'bad'); } finally { btn.disabled = false; refresh(); }
}

$('btnStart').onclick = () => withBusy($('btnStart'), () => api('/api/start', {}));
$('btnPause').onclick = () => withBusy($('btnPause'), async () => {
  const s = await api('/api/state');
  await api(s.paused ? '/api/resume' : '/api/pause', {});
});
$('btnStop').onclick = () => withBusy($('btnStop'), () => api('/api/stop', {}));
$('btnSite').onclick = () => withBusy($('btnSite'), () => api('/api/open-site', {}));
$('btnCheck').onclick = () => withBusy($('btnCheck'), async () => {
  const r = await api('/api/check', {});
  if (!r.ready && r.note) showNote(r.note); else toast('Страница готова', 'ok');
});
$('btnMain').onclick = () => withBusy($('btnMain'), async () => {
  const r = await api('/api/connect-main', {});
  if (!r.ready && r.note) showNote(r.note); else toast('Основной браузер подключён', 'ok');
});
$('btnRefresh').onclick = () => {
  if (!confirm('Чтобы перечитать вход и куки, Яндекс Браузер будет закрыт и запущен заново с вашим профилем. Продолжить?')) return;
  withBusy($('btnRefresh'), async () => {
    const r = await api('/api/refresh-profile', {});
    if (!r.ready && r.note) showNote(r.note); else toast('Профиль обновлён', 'ok');
  });
};
$('btnScan').onclick = () => withBusy($('btnScan'), async () => {
  const r = await api('/api/scan', {});
  console.log(r);
  toast(r.error ? 'Ошибка: ' + r.error : 'Структура страницы сохранена в debug/scan.json', r.error ? 'bad' : 'ok');
});
$('btnAdd').onclick = addManual;
$('promoActivate').onclick = activatePromo;
$('promo').addEventListener('keydown', (e) => { if (e.key === 'Enter') activatePromo(); });
$('manual').addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) addManual(); });
$('clipToggle').onchange = (e) => api('/api/clipboard', { enabled: e.target.checked });
$('autoStartToggle').onchange = (e) => api('/api/autostart', { enabled: e.target.checked });
$('twConnect').onclick = () => withBusy($('twConnect'), async () => {
  const r = await api('/api/telegram-web/connect', {});
  if (!r.ok) toast(r.error || 'Не удалось открыть Telegram Web', 'bad');
});
$('twStop').onclick = () => withBusy($('twStop'), () => api('/api/telegram-web/stop', {}));
$('tgSave').onclick = () => {
  const apiId = $('tgApiId').value.trim();
  const apiHash = $('tgApiHash').value.trim();
  if (!apiId || !apiHash) { toast('Введи api_id и api_hash с my.telegram.org', 'bad'); return; }
  withBusy($('tgSave'), async () => {
    const r = await api('/api/telegram/creds', { apiId: Number(apiId), apiHash });
    $('tgApiHash').value = '';
    toast(r.ok ? 'Ключи сохранены' : r.error || 'Не сохранилось', r.ok ? 'ok' : 'bad');
  });
};
$('tgLogin').onclick = () => withBusy($('tgLogin'), async () => {
  const r = await api('/api/telegram/login', {});
  if (r.fallback === 'telegram-web') toast((r.error || 'API недоступен') + '. Включил Telegram Web — отсканируй QR на вкладке web.telegram.org.', 'bad');
  else if (!r.ok) toast(r.error || 'Не удалось начать вход', 'bad');
});
$('tgLogout').onclick = () => {
  if (!confirm('Отключить Telegram и удалить сохранённую сессию?')) return;
  withBusy($('tgLogout'), () => api('/api/telegram/logout', {}));
};
$('tgPwdBtn').onclick = () => withBusy($('tgPwdBtn'), async () => {
  await api('/api/telegram/password', { password: $('tgPassword').value });
  $('tgPassword').value = '';
});
$('btnClearFinished').onclick = () => withBusy($('btnClearFinished'), async () => {
  await api('/api/clear', { finishedOnly: true });
  lastQueueKey = '';
});

$('queueTabs').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  queueFilter = b.dataset.f;
  renderQueue(lastQueue, true);
});
document.addEventListener('keydown', (e) => {
  if (e.key === '/' && !/INPUT|TEXTAREA/.test(document.activeElement.tagName)) {
    e.preventDefault();
    $('promo').focus();
  }
});

// ── фильтр и каналы: обработчики ──
$('fltEnabled').onchange = (e) => api('/api/filter', { enabled: e.target.checked }).then(refresh);
$('fltTried').onchange = (e) => api('/api/filter', { skipTried: e.target.checked }).then(refresh);
$('fltBlacklist').addEventListener('input', () => (blacklistDirty = true));
$('fltSave').onclick = () => withBusy($('fltSave'), async () => {
  const words = $('fltBlacklist').value.split(/[\s,;]+/).filter(Boolean);
  const r = await api('/api/filter', { blacklist: words });
  blacklistDirty = false;
  toast(r.ok ? `Чёрный список: ${words.length} слов` : r.error || 'Не сохранилось', r.ok ? 'ok' : 'bad');
});
$('rejected').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-force]');
  if (!b) return;
  withBusy(b, async () => {
    const r = await api('/api/filter/force', { code: b.dataset.force, source: b.dataset.src, channel: b.dataset.ch });
    toast(r.ok ? `${r.code} — в очереди` : 'Уже в очереди', r.ok ? 'ok' : 'bad');
  });
});
$('channels').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-ign]');
  if (!b) return;
  const on = b.dataset.on === '1';
  withBusy(b, async () => {
    await api('/api/filter/ignore-channel', { channel: b.dataset.ign, ignore: on });
    toast(on ? `«${b.dataset.ign}» в игноре` : `«${b.dataset.ign}» снова слушаю`, 'ok');
    await refreshStats();
  });
});
$('chTabs').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  chFilter = b.dataset.f;
  renderChannels(lastStats);
});

refresh();
refreshStats();
$('promo').focus();
setInterval(refresh, 900);
setInterval(refreshStats, 10000);
