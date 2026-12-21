#!/usr/bin/env node
/* ==========================================================================
   Имитация гостей гонки бочонков — проверка нагрузки до прогона в зале.

   Каждый «гость» ведёт себя как телефон (public/race.html): входит с
   именем и столом, раз в полторы секунды отмечается, а во время гонки три
   раза в секунду шлёт громкость. Кричат по-разному: у каждого своя сила
   голоса, передышки и случайные провалы; часть едет нажатиями.

   Два режима:
     node scripts/race-sim.js --drive --players 300 --password <пароль админа>
       сам ведёт гонку от лица администратора: открывает, стартует, финал,
       пьедестал — и печатает задержки ответов сервера;
     node scripts/race-sim.js --code <код ведущего> --players 50 [--duration 600]
       только гости, гонку ведёт человек с экрана игры (для показа и
       скриншотов). Код — в настройках гонки или в адресе /r/<код>.

   Остальные ключи: --base http://localhost:3000, --heat 30 (секунд забега
   в режиме --drive), --final 20. Пароль можно передать и через ADMIN_PASSWORD.
   ========================================================================== */
const args = process.argv.slice(2);
const opt = (name, d) => { const i = args.indexOf('--' + name); return i < 0 ? d : (args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : true); };
const BASE = String(opt('base', 'http://localhost:3000')).replace(/\/$/, '');
const N = Math.max(1, parseInt(opt('players', 50), 10));
const DRIVE = !!opt('drive', false);
const PASSWORD = opt('password', process.env.ADMIN_PASSWORD || '');
const DURATION = parseInt(opt('duration', 0), 10) || 0;
const HEAT = parseInt(opt('heat', 30), 10);
const FINAL = parseInt(opt('final', 20), 10);
let CODE = opt('code', '');

const NAMES = ['Маша', 'Саша', 'Даша', 'Лёша', 'Оля', 'Катя', 'Дима', 'Игорь', 'Настя', 'Женя', 'Вика', 'Паша', 'Аня', 'Миша',
  'Лена', 'Коля', 'Юля', 'Рома', 'Таня', 'Артём', 'Света', 'Кирилл', 'Полина', 'Денис', 'Алина', 'Влад', 'Ира', 'Макс',
  'Наташа', 'Олег', 'Ксюша', 'Слава', 'Лиза', 'Егор', 'Вера', 'Гоша', 'Соня', 'Тимур', 'Карина', 'Стас', 'Яна', 'Антон',
  'Кристина', 'Вадим', 'Диана', 'Глеб', 'Марина', 'Илья', 'Ульяна', 'Фёдор'];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const rnd = (a, b) => a + Math.random() * (b - a);

/* ---------- Учёт задержек ---------- */
const stats = { req: 0, err: 0, lat: [], runLat: [], errs: {}, runReq: 0, runMs: 0 };
async function call(path, body, cookie, method) {
  const t0 = performance.now();
  stats.req++;
  try {
    const r = await fetch(BASE + path, {
      method: method || (body ? 'POST' : 'GET'),
      headers: Object.assign(body ? { 'Content-Type': 'application/json' } : {}, cookie ? { Cookie: cookie } : {}),
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(8000),
    });
    const d = await r.json().catch(() => ({}));
    const ms = performance.now() - t0;
    stats.lat.push(ms);
    if (inRun) { stats.runLat.push(ms); stats.runReq++; }
    if (!r.ok) throw Object.assign(new Error(d.error || 'HTTP ' + r.status), { status: r.status, data: d });
    return { d, res: r };
  } catch (e) {
    stats.err++;
    const k = e.status ? 'HTTP ' + e.status : e.name === 'TimeoutError' ? 'таймаут' : e.code || e.message;
    stats.errs[k] = (stats.errs[k] || 0) + 1;
    e.message = path.split('?')[0] + ': ' + e.message;
    throw e;
  }
}
const pct = (a, q) => { if (!a.length) return 0; const s = a.slice().sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };
const fmtLat = a => `p50 ${pct(a, .5).toFixed(0)} мс · p95 ${pct(a, .95).toFixed(0)} мс · p99 ${pct(a, .99).toFixed(0)} мс · макс ${Math.max(0, ...a).toFixed(0)} мс`;
let inRun = false;

/* ---------- Гость ---------- */
class Guest {
  constructor(i) {
    const base = NAMES[i % NAMES.length];
    this.name = i < NAMES.length ? base : base + ' ' + (Math.floor(i / NAMES.length) + 1);
    this.table = 1 + Math.floor(Math.random() * 30);
    this.mode = Math.random() < 0.85 ? 'mic' : 'tap';
    this.power = this.mode === 'tap' ? rnd(0.4, 0.85) : Math.pow(Math.random(), 0.6);   // сила голоса
    this.wave = rnd(0.5, 1.6); this.shift = rnd(0, 6);
    this.off = 0; this.st = null; this.acc = 0; this.ms = 0; this.lastT = 0; this.stop = false;
  }
  level(t) {
    const T = this.st && this.st.t;
    if (!T || t < T.runAt || t >= T.endAt) return Math.random() * 0.05;                // до старта — тихо
    const s = (t - T.runAt) / 1000;
    const breath = (s + this.shift) % 4.2 < 0.6 ? 0.15 : 1;                            // вдох
    const v = this.power * (0.7 + 0.3 * Math.sin(s * this.wave + this.shift)) * breath + rnd(-0.08, 0.08);
    return Math.max(0, Math.min(this.mode === 'tap' ? 0.7 : 1, v));
  }
  async run() {
    await sleep(rnd(0, Math.min(15000, N * 40)));                                         // заходят не все сразу
    while (!this.stop) {
      try {
        const { d } = await call(`/api/race/${CODE}/join`, { name: this.name, table: this.table, mode: this.mode });
        Object.assign(this, { pid: d.pid, token: d.token });
        break;
      } catch (e) { await sleep(3000); }
    }
    let tick = Date.now();
    while (!this.stop) {
      // Громкость копится по 100 мс, как на телефоне.
      const now = Date.now();
      for (let t = tick + 100; t <= now; t += 100) {
        const T = this.st && this.st.t, ts = t + this.off;
        if (T && ts >= T.runAt && ts < T.endAt && this.st.me && this.st.me.racing) { this.acc += this.level(ts) * 100; this.ms += 100; }
        tick = t;
      }
      const body = { pid: this.pid, token: this.token, mode: this.mode, lv: +this.level(now + this.off).toFixed(3) };
      if (this.ms) { body.a = +(this.acc / this.ms).toFixed(3); body.ms = this.ms; this.acc = this.ms = 0; }
      const t0 = Date.now();
      try {
        const { d } = await call(`/api/race/${CODE}/ping`, body);
        this.off = d.now - (t0 + Date.now()) / 2;
        this.st = d;
        if (d.gone) {                         // новый вечер — заходим заново
          const { d: j } = await call(`/api/race/${CODE}/join`, { name: this.name, table: this.table, mode: this.mode });
          Object.assign(this, { pid: j.pid, token: j.token });
        }
      } catch (e) { await sleep(1000); }
      const T = this.st && this.st.t, ts = Date.now() + this.off;
      const ph = !this.st || !this.st.open ? 'closed' : !T ? this.st.stage : ts < T.countAt ? 'calib' : ts < T.runAt ? 'count' : ts < T.endAt ? 'run' : 'finish';
      await sleep(ph === 'run' ? 300 : ph === 'calib' || ph === 'count' || ph === 'finish' ? 500 : ph === 'lobby' ? 1500 : ph === 'closed' ? 3000 : 2500);
    }
  }
}

/* ---------- Ведущий (режим --drive) ---------- */
let cookie = '';
async function login() {
  if (!PASSWORD) throw new Error('Нужен пароль администратора: --password или ADMIN_PASSWORD');
  const { res } = await call('/api/login', { login: 'admin', password: PASSWORD });
  cookie = (res.headers.get('set-cookie') || '').split(';')[0];
}
const host = (path, body, method) => call('/api/race/host' + path, body, cookie, method).then(x => x.d);
async function waitStage(stage, maxMs) {
  const until = Date.now() + maxMs;
  while (Date.now() < until) {
    const d = await host('');
    if (d.race && d.race.stage === stage) return d.race;
    await sleep(500);
  }
  throw new Error('не дождались этапа ' + stage);
}

(async function main() {
  if (DRIVE) {
    await login();
    const info = await host('');
    CODE = info.code;
    await host('/settings', { heatSec: HEAT, finalSec: FINAL }, 'PUT');
    await host('/clear', {});
  } else if (!CODE) {
    if (!PASSWORD) { console.error('Укажите --code <код ведущего> или --password, чтобы узнать код'); process.exit(1); }
    await login();
    CODE = (await host('')).code;
  }
  console.log(`Сервер ${BASE}, гонка /r/${CODE}, гостей ${N}${DRIVE ? ', веду гонку сам' : ''}`);
  const guests = Array.from({ length: N }, (_, i) => new Guest(i));
  guests.forEach(g => g.run());
  const finish = () => {
    guests.forEach(g => { g.stop = true; });
    console.log(`\nЗапросов ${stats.req}, ошибок ${stats.err}${stats.err ? ' ' + JSON.stringify(stats.errs) : ''}`);
    console.log('Все запросы:  ' + fmtLat(stats.lat));
    if (stats.runLat.length) {
      const sec = stats.runMs / 1000 || 1;
      console.log(`Во время гонок: ${(stats.runReq / sec).toFixed(0)} запросов/с · ` + fmtLat(stats.runLat));
    }
    process.exit(stats.err > stats.req * 0.01 ? 1 : 0);
  };
  process.on('SIGINT', finish);

  if (!DRIVE) {
    if (DURATION) setTimeout(finish, DURATION * 1000);
    setInterval(() => process.stdout.write(`\rВошли ${guests.filter(g => g.pid).length} из ${N} · запросов ${stats.req} · ошибок ${stats.err}   `), 1000);
    return;
  }

  // Ждём, пока все войдут.
  const t0 = Date.now();
  for (;;) {
    const d = await host('');
    if (d.race && d.race.count >= N) break;
    if (Date.now() - t0 > 60000) { console.log(`Вошли не все: ${d.race ? d.race.count : 0} из ${N}`); break; }
    await sleep(1000);
  }
  console.log(`Все вошли за ${((Date.now() - t0) / 1000).toFixed(1)} с`);

  const race = async (path, stage, sec) => {
    const r = await host(path, {});
    await sleep(r.t.runAt - r.now);
    const from = Date.now();
    inRun = true;
    await sleep(sec * 1000);
    inRun = false;
    stats.runMs += Date.now() - from;
    return waitStage(stage, 10000);
  };
  const heat = await race('/start', 'heatDone', HEAT);
  console.log('Забег: в финале ' + heat.finalists.map((p, i) => `${i + 1}. ${p.name} (${Math.round(p.d * 10)} м)`).join(', '));
  if (heat.loudTable) console.log(`Самый громкий стол — № ${heat.loudTable.table}`);
  const pod = await race('/final', 'podium', FINAL);
  console.log('Пьедестал: ' + pod.podium.map((p, i) => `${i + 1}. ${p.name} — ${p.prize}`).join(' · '));
  finish();
})().catch(e => { console.error('Не получилось:', e.message); process.exit(1); });
