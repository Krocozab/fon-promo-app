// Разбор results.csv: категории ответов сайта, статистика по каналам и скорость.
const fs = require('fs');

const RESULTS_HEADER =
  'time;code;status;message;source;channel;postAt;detectMs;queueMs;submitMs;totalMs';

/**
 * Категория ответа сайта:
 *  success — код активирован
 *  used    — код настоящий, но мы опоздали (исчерпан)
 *  junk    — сайт не знает такого кода (мусор)
 *  already — уже участвуем в акции
 *  ratelimit — «Слишком много неудачных попыток»
 *  other   — сеть, браузер, тех. работы и т.п.
 */
function category(status, message) {
  const m = String(message || '').toLowerCase();
  if (status === 'success') return 'success';
  if (/слишком много/.test(m)) return 'ratelimit';
  if (/участвует в акции/.test(m)) return 'already';
  // Выводы делаем только по ответу сайта (fail). Ошибки браузера и сети (unknown)
  // не говорят ничего о самом коде: его можно попробовать снова.
  if (status !== 'fail') return 'other';
  if (/не удалось найти|не найден|не существует|недействител|неверн/.test(m)) return 'junk';
  if (/использован/.test(m)) return 'used';
  return 'other';
}

// Итоговые ответы: код с таким ответом повторно отправлять бессмысленно.
const FINAL = new Set(['success', 'used', 'junk', 'already']);

function readCsv(file) {
  if (!fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  const head = (lines.shift() || '').split(';');
  const out = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    const cols = line.split(';');
    const row = {};
    head.forEach((h, i) => (row[h] = cols[i] ?? ''));
    out.push(row);
  }
  return out;
}

/** Дописывает новые колонки в заголовок старого results.csv (данные не трогает). */
function migrateResultsHeader(file) {
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, RESULTS_HEADER + '\n', 'utf8');
    return;
  }
  const text = fs.readFileSync(file, 'utf8');
  const nl = text.search(/\r?\n/);
  const first = nl < 0 ? text : text.slice(0, nl);
  if (first.trim() === RESULTS_HEADER) return;
  if (!first.startsWith('time;code;status')) return; // незнакомый файл — не трогаем
  fs.writeFileSync(file, RESULTS_HEADER + (nl < 0 ? '\n' : text.slice(nl)), 'utf8');
}

function median(xs) {
  const a = xs.filter((x) => Number.isFinite(x)).sort((p, q) => p - q);
  if (!a.length) return null;
  const mid = Math.floor(a.length / 2);
  return a.length % 2 ? a[mid] : Math.round((a[mid - 1] + a[mid]) / 2);
}

function channelKey(row) {
  if (row.channel) return row.channel;
  if (row.source === 'clipboard') return '(буфер обмена)';
  if (row.source === 'manual') return '(вручную)';
  return '(' + (row.source || 'неизвестно') + ')';
}

function num(v) {
  if (v === '' || v === undefined || v === null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * Статистика по каналам и скорости.
 * filteredRows — строки filtered.csv (отсеянные фильтром коды).
 */
function buildStats(resultsFile, filteredFile, ignore = []) {
  const rows = readCsv(resultsFile);
  const filtered = readCsv(filteredFile);
  const ignored = new Set(ignore.map((s) => String(s).toLowerCase()));
  const ch = new Map();
  const get = (k) => {
    if (!ch.has(k))
      ch.set(k, { channel: k, attempts: 0, success: 0, used: 0, junk: 0, ratelimit: 0, already: 0, other: 0, filtered: 0, times: [], lastAt: '' });
    return ch.get(k);
  };

  const timing = { detect: [], queue: [], submit: [], totalWin: [], totalLate: [] };
  for (const r of rows) {
    const c = get(channelKey(r));
    const cat = category(r.status, r.message);
    c.attempts++;
    c[cat]++;
    if (r.time > c.lastAt) c.lastAt = r.time;
    const total = num(r.totalMs);
    if (total !== null && (cat === 'success' || cat === 'used')) c.times.push(total);
    if (num(r.detectMs) !== null) timing.detect.push(num(r.detectMs));
    if (num(r.queueMs) !== null) timing.queue.push(num(r.queueMs));
    if (num(r.submitMs) !== null) timing.submit.push(num(r.submitMs));
    if (total !== null && num(r.postAt)) {
      if (cat === 'success') timing.totalWin.push(total);
      if (cat === 'used') timing.totalLate.push(total);
    }
  }
  for (const f of filtered) get(channelKey(f)).filtered++;

  const channels = [...ch.values()].map((c) => {
    const real = c.success + c.used;
    let verdict = 'few';
    const rate = c.attempts ? real / c.attempts : 0;
    if (c.success > 0 || (c.used >= 3 && rate >= 0.1)) verdict = 'good';
    else if (c.attempts + c.filtered >= 5 && rate < 0.1) verdict = 'junk';
    const isSource = c.channel.startsWith('(');
    return {
      channel: c.channel,
      attempts: c.attempts,
      success: c.success,
      used: c.used,
      junk: c.junk,
      ratelimit: c.ratelimit,
      filtered: c.filtered,
      real,
      realRate: c.attempts ? real / c.attempts : 0,
      speedMs: median(c.times),
      verdict,
      isSource,
      ignored: ignored.has(c.channel.toLowerCase()),
      lastAt: c.lastAt,
    };
  });
  const order = { good: 0, few: 1, junk: 2 };
  channels.sort((a, b) => order[a.verdict] - order[b.verdict] || b.real - a.real || b.attempts - a.attempts);

  const totals = { attempts: rows.length, success: 0, used: 0, junk: 0, ratelimit: 0, filtered: filtered.length };
  for (const c of channels) {
    totals.success += c.success;
    totals.used += c.used;
    totals.junk += c.junk;
    totals.ratelimit += c.ratelimit;
  }

  return {
    totals,
    channels,
    speed: {
      samples: timing.submit.length,
      detectMs: median(timing.detect),
      queueMs: median(timing.queue),
      submitMs: median(timing.submit),
      winMs: median(timing.totalWin),
      winN: timing.totalWin.length,
      lateMs: median(timing.totalLate),
      lateN: timing.totalLate.length,
    },
    since: rows.length ? rows[0].time : null,
  };
}

module.exports = { category, FINAL, readCsv, migrateResultsHeader, buildStats, RESULTS_HEADER, channelKey };
