'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

// ---------- Тохиргоо ----------
const SYMBOLS = ['BOOM1000','BOOM900','BOOM600','BOOM500','BOOM300N','CRASH1000','CRASH900','CRASH600','CRASH500','CRASH300N'];
const DERIV_WS = process.env.DERIV_WS || 'wss://api.derivws.com/trading/v1/options/ws/public';
const PORT = Number(process.env.PORT) || 3000;
const TG_TOKEN = process.env.TELEGRAM_TOKEN;
const TG_CHAT = process.env.TELEGRAM_CHAT_ID;
const GRAN = 60;        // 1 минутын лаа
const MIN_SCORE = 4;    // 5 нөхцлөөс хамгийн багадаа хэдэн нь хангагдах
const COOLDOWN = 10;    // сигналын хоорондох доод зай (лаа)
const EXPIRE = 120;     // нээлттэй сигнал хэдэн лааны дараа хугацаа дуусах
const RR = 2;           // Take Profit = 2 x эрсдэл
const HIST_TARGET = 10000; // түүхээс хамгийн багадаа хэдэн tick татах
const HIST_PAGE = 5000;    // нэг хүсэлтийн хэмжээ (Deriv өөрөө багасгаж болно)
const HIST_MAX_PAGES = 6;  // хамгийн ихдээ хэдэн хуудас татах
const SPIKE_MULT = 10;  // tick-ийн өөрчлөлт > 10 x median бол spike гэж үзнэ

// ---------- Индикатор ----------
function ema(v, p) {
  const k = 2 / (p + 1), out = [];
  for (let i = 0; i < v.length; i++) out.push(i === 0 ? v[0] : v[i] * k + out[i - 1] * (1 - k));
  return out;
}
function rsi(v, p = 14) {
  const out = new Array(v.length).fill(null);
  if (v.length <= p) return out;
  let g = 0, l = 0;
  for (let i = 1; i <= p; i++) { const d = v[i] - v[i - 1]; if (d >= 0) g += d; else l -= d; }
  g /= p; l /= p;
  out[p] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  for (let i = p + 1; i < v.length; i++) {
    const d = v[i] - v[i - 1];
    g = (g * (p - 1) + (d > 0 ? d : 0)) / p;
    l = (l * (p - 1) + (d < 0 ? -d : 0)) / p;
    out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  }
  return out;
}
function pivots(cs, n = 2) {
  const highs = [], lows = [];
  for (let i = n; i < cs.length - n; i++) {
    let h = true, l = true;
    for (let k = 1; k <= n; k++) {
      if (cs[i].high <= cs[i - k].high || cs[i].high <= cs[i + k].high) h = false;
      if (cs[i].low >= cs[i - k].low || cs[i].low >= cs[i + k].low) l = false;
    }
    if (h) highs.push({ i, price: cs[i].high });
    if (l) lows.push({ i, price: cs[i].low });
  }
  return { highs, lows };
}
const mirror = c => ({ time: c.time, open: -c.open, high: -c.low, low: -c.high, close: -c.close });

// BUY талын дүрэм. SELL-д лааг толин тусгалаар (үнийг сөрөг) өгч ашиглана.
function evaluate(cs) {
  const L = cs.length - 1;
  if (L < 205) return null; // EMA200-д хангалттай өгөгдөл
  const closes = cs.map(c => c.close);
  const e50 = ema(closes, 50)[L], e200 = ema(closes, 200)[L], r = rsi(closes)[L];
  const { highs, lows } = pivots(cs);
  const pl = [...lows].reverse().find(p => p.i <= L - 3);
  const ph = [...highs].reverse().find(p => p.i <= L - 3);

  let sweep = false, bos = false, fvg = false;
  if (pl) for (let j = L - 2; j <= L; j++) if (cs[j].low < pl.price && cs[j].close > pl.price) sweep = true;
  if (ph && cs[L - 3].close <= ph.price) for (let j = L - 2; j <= L; j++) if (cs[j].close > ph.price) bos = true;
  for (let i = Math.max(2, L - 10); i <= L && !fvg; i++) {
    if (cs[i].low > cs[i - 2].high) {
      let filled = false;
      for (let k = i + 1; k <= L; k++) if (cs[k].low <= cs[i - 2].high) filled = true;
      if (!filled) fvg = true;
    }
  }
  const conds = { sweep, bos, fvg, rsi: r !== null && r < 35, ema: e50 > e200 };
  const score = Object.values(conds).filter(Boolean).length;
  const out = { score, conds, time: cs[L].time, rsi: r, signal: null };
  if (score >= MIN_SCORE) {
    const entry = cs[L].close;
    const sl = Math.min(...cs.slice(L - 9).map(c => c.low));
    const risk = entry - sl;
    if (risk > 0) out.signal = { entry, sl, tp: entry + RR * risk };
  }
  return out;
}

// ---------- Туслах ----------
const median = a => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const sum = a => a.reduce((x, y) => x + y, 0);
const round2 = x => Math.round(x * 100) / 100;
const label = s => { const m = /^(BOOM|CRASH)(\d+)N?$/.exec(s); return m ? `${m[1] === 'BOOM' ? 'Boom' : 'Crash'} ${m[2]}` : s; };

async function tg(text) {
  if (!TG_TOKEN || !TG_CHAT) return;
  try {
    const res = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: TG_CHAT, text })
    });
    if (!res.ok) console.error('Telegram алдаа:', res.status, await res.text());
  } catch (e) { console.error('Telegram алдаа:', e.message); }
}

// ---------- Index бүрийн төлөв ----------
class Market {
  constructor(symbol) {
    this.symbol = symbol;
    this.dir = symbol.startsWith('BOOM') ? 'BUY' : 'SELL'; // Boom: spike дээш, Crash: spike доош
    this.file = path.join(__dirname, `data-${symbol}.json`);
    this.db = { signals: [], spikes: [] };
    try { this.db = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (_) {}
    this.candles = []; this.lastPrice = null; this.prevQuote = null;
    this.sinceSpike = 0; this.baseline = false; this.dirty = false;
    this.deltas = []; this.error = null; this.checks = null;
  }
  save() { fs.writeFileSync(this.file, JSON.stringify(this.db)); }
  viewers() { for (const c of wss.clients) if (c.symbol === this.symbol) return true; return false; }
  emit(o) { o.symbol = this.symbol; wss.clients.forEach(c => { if (c.symbol === this.symbol) send(c, o); }); }
  series() {
    const cl = this.candles.map(c => c.close);
    return { e50: ema(cl, 50), e200: ema(cl, 200), r: rsi(cl) };
  }
  stats() {
    const done = this.db.signals.filter(s => s.status !== 'open');
    const wins = done.filter(s => s.r > 0), losses = done.filter(s => s.r <= 0);
    const gw = sum(wins.map(s => s.r)), gl = -sum(losses.map(s => s.r));
    return {
      total: this.db.signals.length, open: this.db.signals.length - done.length, closed: done.length,
      wins: wins.length, losses: losses.length,
      winRate: done.length ? (wins.length / done.length) * 100 : null,
      profitFactor: gl > 0 ? round2(gw / gl) : null,
      expectancy: done.length ? round2(sum(done.map(s => s.r)) / done.length) : null,
      totalR: round2(sum(done.map(s => s.r)))
    };
  }
  state() {
    const gaps = this.db.spikes.map(s => s.gap).filter(g => g !== null);
    return {
      symbol: this.symbol, dir: this.dir, minScore: MIN_SCORE, rr: RR, gran: GRAN,
      signals: this.db.signals.slice(-100).reverse(), stats: this.stats(),
      spikes: {
        total: this.db.spikes.length, gaps: gaps.length,
        avg: gaps.length ? Math.round(sum(gaps) / gaps.length) : null,
        min: gaps.length ? Math.min(...gaps) : null,
        max: gaps.length ? Math.max(...gaps) : null,
        recent: gaps.slice(-8)
      }
    };
  }
  initMsg() {
    const { e50, e200, r } = this.series();
    return {
      type: 'init', symbol: this.symbol, error: this.error, checks: this.checks, price: this.lastPrice,
      since: this.sinceSpike, baseline: this.baseline, state: this.state(),
      candles: this.candles.map((c, i) => ({ ...c, ema50: e50[i], ema200: e200[i], rsi: r[i] }))
    };
  }
  closeSignal(s, status, price) {
    const risk = Math.abs(s.entry - s.sl);
    let r;
    if (status === 'win') r = RR;
    else if (status === 'loss') r = -1;
    else r = (s.dir === 'BUY' ? price - s.entry : s.entry - price) / risk;
    s.status = status; s.r = round2(r); s.closedAt = Math.floor(Date.now() / 1000);
    this.dirty = true;
    tg(`${label(this.symbol)} ${s.dir} сигнал хаагдлаа: ${status} (${s.r}R)`);
  }
  // Deriv-ийн tick түүхээс сүүлийн spike-ийг эргээд олж, тоолуур болон spike статистикийг бөглөнө
  backfill(prices, times) {
    if (!prices || !prices.length) return;
    const deltas = [], found = [];
    let since = 0, base = false, prev = null;
    for (let i = 0; i < prices.length; i++) {
      const q = +prices[i];
      if (prev !== null) {
        const d = q - prev, a = Math.abs(d);
        const dirOk = this.dir === 'BUY' ? d > 0 : d < 0;
        let spike = false;
        if (dirOk && deltas.length >= 50) { const m = median(deltas); if (m > 0 && a > SPIKE_MULT * m) spike = true; }
        if (spike) { found.push({ time: +times[i], gap: base ? since : null }); base = true; since = 0; }
        else { deltas.push(a); if (deltas.length > 300) deltas.shift(); since++; }
      }
      prev = q;
    }
    this.deltas = deltas; this.sinceSpike = since; this.baseline = base;
    this.prevQuote = prev; this.lastPrice = prev;
    const t0 = +times[0];
    this.db.spikes = this.db.spikes.filter(x => x.time < t0).concat(found).slice(-500);
    this.save();
    this.emit({ type: 'tick', price: prev, since, baseline: base });
    this.emit({ type: 'state', state: this.state() });
    console.log(`${this.symbol}: түүхээс (${prices.length} tick) ${found.length} spike олдлоо, сүүлийнхөөс хойш ${since} tick${base ? '' : ' (spike олдсонгүй)'}`);
  }
  // Хаагдсан лаа дээр 5 нөхцөл тус бүр хангагдсан эсэхийг шалгаж, хуудас руу илгээнэ
  refreshChecks(closed) {
    const r = closed.length ? evaluate(this.dir === 'BUY' ? closed : closed.map(mirror)) : null;
    this.checks = r ? { conds: r.conds, score: r.score, time: r.time, rsi: r.rsi == null ? null : (this.dir === 'BUY' ? r.rsi : 100 - r.rsi) } : null;
    this.emit({ type: 'checks', checks: this.checks });
    return r;
  }
  setCandles(list) {
    this.candles = list.map(c => ({ time: +c.epoch, open: +c.open, high: +c.high, low: +c.low, close: +c.close }));
    this.error = null;
    this.refreshChecks(this.candles.slice(0, -1));
    this.emit(this.initMsg());
  }
  onOhlc(o) {
    if (!this.candles.length) return;
    const c = { time: +o.open_time, open: +o.open, high: +o.high, low: +o.low, close: +o.close };
    const last = this.candles[this.candles.length - 1];
    if (c.time === last.time) this.candles[this.candles.length - 1] = c;
    else if (c.time > last.time) { this.candles.push(c); if (this.candles.length > 1500) this.candles.shift(); this.onCandleClosed(); }
    else return;
    if (!this.viewers()) return;
    const { e50, e200, r } = this.series(), i = this.candles.length - 1;
    this.emit({ type: 'candle', candle: { ...this.candles[i], ema50: e50[i], ema200: e200[i], rsi: r[i] } });
  }
  onCandleClosed() {
    const closed = this.candles.slice(0, -1);
    if (!closed.length) return;
    for (const s of this.db.signals) if (s.status === 'open') { s.age++; if (s.age >= EXPIRE) this.closeSignal(s, 'expired', this.lastPrice); }
    const hasOpen = this.db.signals.some(s => s.status === 'open');
    const last = this.db.signals[this.db.signals.length - 1];
    const L = closed[closed.length - 1];
    const r = this.refreshChecks(closed);
    if (!hasOpen && !(last && L.time - last.time < COOLDOWN * GRAN)) {
      if (r && r.signal) {
        const k = this.dir === 'BUY' ? 1 : -1; // SELL үед толин тусгалаас буцаана
        const s = {
          id: Date.now(), time: r.time, dir: this.dir, entry: k * r.signal.entry, sl: k * r.signal.sl, tp: k * r.signal.tp,
          score: r.score, conds: r.conds, status: 'open', age: 0, r: null
        };
        this.db.signals.push(s);
        broadcast(feedMsg());
        const names = Object.keys(s.conds).filter(x => s.conds[x]).join(', ');
        tg(`${label(this.symbol)} ${s.dir}\nEntry: ${s.entry.toFixed(3)}\nSL: ${s.sl.toFixed(3)}\nTP: ${s.tp.toFixed(3)}\nНөхцөл: ${s.score}/5 (${names})\nЭнэ нь таамаг биш, дүрэмд суурилсан дохио.`);
      }
    }
    this.dirty = false; this.save(); this.emit({ type: 'state', state: this.state() });
  }
  onTick(q, epoch) {
    this.lastPrice = q; this.error = null;
    if (this.prevQuote !== null) {
      const d = q - this.prevQuote, a = Math.abs(d);
      const dirOk = this.dir === 'BUY' ? d > 0 : d < 0;
      let spike = false;
      if (this.deltas.length >= 50 && dirOk) { const m = median(this.deltas); if (m > 0 && a > SPIKE_MULT * m) spike = true; }
      if (spike) {
        this.db.spikes.push({ time: epoch, gap: this.baseline ? this.sinceSpike : null });
        if (this.db.spikes.length > 500) this.db.spikes.shift();
        this.baseline = true; this.sinceSpike = 0; this.dirty = true;
      } else {
        this.deltas.push(a); if (this.deltas.length > 300) this.deltas.shift();
        this.sinceSpike++;
      }
    }
    this.prevQuote = q;
    for (const s of this.db.signals) {
      if (s.status !== 'open') continue;
      const buy = s.dir === 'BUY';
      if (buy ? q <= s.sl : q >= s.sl) this.closeSignal(s, 'loss', q);
      else if (buy ? q >= s.tp : q <= s.tp) this.closeSignal(s, 'win', q);
    }
    this.emit({ type: 'tick', price: q, since: this.sinceSpike, baseline: this.baseline });
    if (this.dirty) { this.dirty = false; this.save(); this.emit({ type: 'state', state: this.state() }); }
  }
}

const markets = new Map(SYMBOLS.map(s => [s, new Market(s)]));
// Бүх index-ийн сүүлийн сигналуудыг нэг жагсаалт болгоно (шинэ нь эхэнд)
function feedMsg() {
  const list = [];
  markets.forEach(mk => mk.db.signals.forEach(s => list.push({ symbol: mk.symbol, label: label(mk.symbol), dir: s.dir, time: s.time, created: s.id })));
  list.sort((a, b) => b.created - a.created);
  return { type: 'feed', list: list.slice(0, 60) };
}
const symbolList = () => SYMBOLS.map(s => ({ symbol: s, label: label(s), ok: !markets.get(s).error }));

// ---------- Вэб сервер ----------
const server = http.createServer((req, res) => {
  if (req.url === '/' || req.url === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    fs.createReadStream(path.join(__dirname, 'public', 'index.html')).pipe(res);
  } else { res.writeHead(404); res.end(); }
});
const wss = new WebSocket.Server({ server });
const send = (ws, o) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(o)); };
const broadcast = o => wss.clients.forEach(c => send(c, o));
wss.on('connection', ws => {
  ws.symbol = null;
  send(ws, { type: 'symbols', list: symbolList() });
  send(ws, feedMsg());
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch (_) { return; }
    if (m.type === 'select' && markets.has(m.symbol)) { ws.symbol = m.symbol; send(ws, markets.get(m.symbol).initMsg()); }
  });
});

// ---------- Deriv холболт ----------
let dws, reqMap = {}, nextReq = 1, histBuf = {};
function request(sock, symbol, kind, body) {
  const id = nextReq++;
  reqMap[id] = { symbol, kind };
  sock.send(JSON.stringify({ ...body, req_id: id }));
}
const subscribeTicks = (sock, symbol) => request(sock, symbol, 'ticks', { ticks: symbol, subscribe: 1 });

function connect() {
  const sock = new WebSocket(DERIV_WS);
  dws = sock; reqMap = {}; nextReq = 1; histBuf = {};
  sock.on('open', () => {
    console.log('Deriv-тэй холбогдлоо');
    broadcast({ type: 'status', text: 'Deriv-тэй холбогдсон' });
    SYMBOLS.forEach((symbol, i) => setTimeout(() => {
      if (dws !== sock || sock.readyState !== WebSocket.OPEN) return;
      request(sock, symbol, 'candles', { ticks_history: symbol, adjust_start_time: 1, count: 1000, end: 'latest', style: 'candles', granularity: GRAN, subscribe: 1 });
      request(sock, symbol, 'history', { ticks_history: symbol, adjust_start_time: 1, count: HIST_PAGE, end: 'latest', style: 'ticks' });
    }, i * 300)); // rate limit-ээс сэргийлж зайтай илгээнэ
  });
  sock.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch (_) { return; }
    const req = reqMap[m.req_id];
    const sym = req ? req.symbol : (m.echo_req && (m.echo_req.ticks || m.echo_req.ticks_history));
    const mk = markets.get(sym);
    if (m.error) {
      console.error('Deriv алдаа' + (sym ? ` (${sym})` : '') + ':', m.error.message);
      if (req && req.kind === 'history' && mk) { // түүх татахад алдаа гарвал цуглуулсан хэсгээрээ үргэлжлүүлнэ
        const buf = histBuf[sym]; delete histBuf[sym];
        if (buf && buf.times.length) mk.backfill(buf.prices, buf.times);
        subscribeTicks(sock, sym);
        return;
      }
      if (mk) { mk.error = m.error.message; broadcast({ type: 'symbols', list: symbolList() }); mk.emit(mk.initMsg()); }
      return;
    }
    if (!mk) return;
    if (m.msg_type === 'candles') mk.setCandles(m.candles);
    else if (m.msg_type === 'history') {
      const h = m.history || { prices: [], times: [] };
      const buf = histBuf[sym] || (histBuf[sym] = { prices: [], times: [], pages: 0 });
      const first = buf.times.length ? buf.times[0] : Infinity;
      let np = [], nt = [];
      for (let i = 0; i < h.times.length; i++) if (+h.times[i] < first) { np.push(+h.prices[i]); nt.push(+h.times[i]); }
      buf.prices = np.concat(buf.prices); buf.times = nt.concat(buf.times); buf.pages++;
      if (nt.length && buf.times.length < HIST_TARGET && buf.pages < HIST_MAX_PAGES) {
        const end = buf.times[0] - 1; // өмнөх хугацаа руу дараагийн хуудсыг хүснэ
        setTimeout(() => {
          if (dws === sock && sock.readyState === WebSocket.OPEN) request(sock, sym, 'history', { ticks_history: sym, end, count: HIST_PAGE, style: 'ticks' });
        }, 400);
      } else {
        delete histBuf[sym];
        mk.backfill(buf.prices, buf.times);
        subscribeTicks(sock, sym); // түүхийг боловсруулсны дараа live tick эхэлнэ
      }
    }
    else if (m.msg_type === 'ohlc') mk.onOhlc(m.ohlc);
    else if (m.msg_type === 'tick') mk.onTick(+m.tick.quote, m.tick.epoch);
  });
  sock.on('close', () => {
    console.log('Холболт тасарлаа, 3 секундийн дараа дахин оролдоно');
    markets.forEach(mk => { mk.prevQuote = null; });
    broadcast({ type: 'status', text: 'Deriv холболт тасарсан, дахин оролдож байна...' });
    setTimeout(connect, 3000);
  });
  sock.on('error', e => console.error('WS алдаа:', e.message));
}
setInterval(() => { if (dws && dws.readyState === WebSocket.OPEN) dws.send(JSON.stringify({ ping: 1 })); }, 30000);

server.listen(PORT, '127.0.0.1', () => { console.log(`http://localhost:${PORT}`); connect(); });
