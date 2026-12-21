/* ==========================================================================
   Гонка бочонков — конкурс голосом для первого блока.

   Ведущий открывает гонку кнопкой «Гонка» на экране игры
   (public/race-host.js), гости заходят по QR со своих телефонов
   (public/race.html) — без установки и без входа: имя и номер стола. Пока
   идёт гонка, телефон три раза в секунду присылает одно число — насколько
   громко сейчас рядом с ним, от 0 до 1. Звук с телефона не уходит и нигде
   не пишется: громкость считает браузер гостя, относительно тишины,
   замеренной на этом же телефоне перед стартом, и сверху она ограничена
   единицей — телефон у колонки не наберёт больше, чем гость, который
   кричит в свой.

   Из чисел сервер складывает путь бочонка: громкость × время. Кто дальше
   укатил, тот впереди. После забега — финал для лучших (по умолчанию
   десяти) и пьедестал.

   Ход гонки задан моментами времени (t): замер тишины, отсчёт 3-2-1, сама
   гонка, финиш. Таймеров на сервере нет — фаза считается из часов при
   каждом запросе (phaseOf), а итог фиксируется первым запросом после
   финиша (tick). Телефоны и экран показывают отсчёт по тем же моментам,
   поправив свои часы на часы сервера, поэтому «3-2-1» у всех одновременно.

   Гонка живёт в памяти процесса: она длится минуты, а перезапуск сервера
   посреди вечера всё равно оборвал бы её на полуслове. В базе (race_hosts)
   — только то, что должно пережить перезапуск: постоянная ссылка ведущего
   /r/<код> и его настройки (призы, ссылка «Стол на следующее Музлото»,
   длительность).

   Нагрузка: до 300 телефонов по ~3 запроса в секунду во время гонки, в
   остальное время раз в полторы секунды. Запросы крошечные, в базу ничего
   не пишут, а места считаются не на каждый запрос, а не чаще пяти раз в
   секунду (standings). Экрану ведущего сервер сам шлёт состояние (SSE):
   четыре раза в секунду во время гонки, в остальное время — когда что-то
   поменялось.
   ========================================================================== */
const crypto = require('crypto');

const CODE_ABC = 'abcdefghjkmnpqrstuvwxyz23456789';   // без l/1 и o/0: ссылку могут и продиктовать
const CODE_RE = /^[a-z0-9]{4,10}$/;
const MAX_PLAYERS = 400;
const NAME_MAX = 20;
const CALIB_MS = 3000;          // тишина в зале: телефоны замеряют свой фон
const COUNT_MS = 3000;          // 3-2-1
const GRACE_MS = 1500;          // после финиша ещё доезжают последние числа с телефонов
const LANES = 10;               // дорожек на экране
const TOP = 8;                  // лидеров справа
const ONLINE_MS = 15000;        // телефон, который молчит дольше, ушёл со страницы
const FRESH_MS = 1500;          // громкость старше этого в «громкость зала» не идёт
const IDLE_MS = 12 * 3600 * 1000;
// Призы по умолчанию — услуги crazy-меню: 1-е место, 2-е, 3-е.
const DEFAULT_PRIZES = ['order', 'number', 'extra'];

const newCode = () => Array.from(crypto.randomBytes(5), b => CODE_ABC[b % CODE_ABC.length]).join('');
const newToken = () => crypto.randomBytes(16).toString('hex');
const round2 = n => Math.round(n * 100) / 100;
const clampInt = (v, lo, hi, d) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d; };

/* Имена видит весь зал на большом экране. Грубые слова не пускаем сразу,
   остальное ведущий убирает нажатием на имя. Латиницу, похожую на
   кириллицу, и цифры-подмены переводим, чтобы «xуй» не проскочил. */
const LOOKALIKE = { a: 'а', b: 'в', c: 'с', e: 'е', h: 'н', k: 'к', m: 'м', o: 'о', p: 'р', t: 'т', x: 'х', y: 'у', 3: 'з', 0: 'о', 6: 'б' };
const RUDE = /(ху[йеяию]|пизд|еба[лнт]|ебну|бля|пид[оа]р|педик|залуп|шлюх|гандон|муда[кч]|мудил|дроч|сучк|сука|fuck|shit|dick|cunt)/;
function isRude(name) {
  const s = name.toLowerCase().replace(/ё/g, 'е');
  const ru = s.replace(/[a-z0-9]/g, ch => LOOKALIKE[ch] || ch).replace(/[^а-я]/g, '');
  return RUDE.test(ru) || RUDE.test(s.replace(/[^a-zа-я]/g, ''));
}
const cleanName = s => String(s || '').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX);

module.exports = function mountRace(app, { db, requirePlayer, MENU }) {
  /* ---------- Ссылка и настройки ведущего (в базе) ---------- */
  const menuName = id => (MENU.find(m => m.id === id) || {}).name || '';
  function cleanSettings(s) {
    s = s || {};
    const url = String(s.tableUrl || '').trim().slice(0, 300);
    return {
      prizes: [0, 1, 2].map(i => (Array.isArray(s.prizes) && s.prizes[i] != null
        ? String(s.prizes[i]).trim().slice(0, 60) : menuName(DEFAULT_PRIZES[i]))),
      tableUrl: /^https?:\/\/\S+$/i.test(url) ? url : '',
      heatSec: clampInt(s.heatSec, 10, 90, 30),
      finalSec: clampInt(s.finalSec, 10, 90, 20),
      finalists: clampInt(s.finalists, 2, 20, 10),
    };
  }
  // Ссылка у ведущего постоянная: её печатают на бланках и вешают QR на
  // стол, поэтому код создаётся один раз и больше не меняется.
  const codeByOwner = new Map();
  function hostRow(owner) {
    let row = db.prepare('SELECT * FROM race_hosts WHERE owner = ?').get(owner);
    if (!row) {
      let code;
      do code = newCode(); while (db.prepare('SELECT 1 FROM race_hosts WHERE code = ?').get(code));
      db.prepare('INSERT INTO race_hosts (owner, code, data) VALUES (?, ?, ?)').run(owner, code, '{}');
      row = { owner, code, data: '{}' };
    }
    codeByOwner.set(owner, row.code);
    return row;
  }
  const settingsOf = row => cleanSettings(JSON.parse(row.data || '{}'));

  /* ---------- Гонки (в памяти) ---------- */
  const races = new Map();      // код ведущего → гонка
  function raceOf(owner) {
    const code = codeByOwner.get(owner) || hostRow(owner).code;
    return races.get(code) || null;
  }
  function makeRace(row, players) {
    return {
      id: 'r' + Date.now().toString(36) + crypto.randomBytes(2).toString('hex'),
      owner: row.owner, code: row.code, settings: settingsOf(row),
      stage: 'lobby',           // lobby → heat → heatDone → (final →) podium
      t: null,                  // моменты текущего забега: calibAt, countAt, runAt, endAt, sec
      players: players || new Map(),
      kicked: new Set(),
      heat: null, heatPlace: null, finalists: null, finalSet: null, places: null, podium: null,
      lanes: [], rev: 0, cache: null, touchedAt: Date.now(),
    };
  }
  // Старые гонки, брошенные открытыми, не копятся в памяти.
  setInterval(() => {
    const now = Date.now();
    races.forEach((r, code) => { if (now - r.touchedAt > IDLE_MS) races.delete(code); });
  }, 10 * 60 * 1000).unref();

  const live = stage => stage === 'heat' || stage === 'final';
  function phaseOf(r, now) {
    if (!live(r.stage)) return r.stage;
    const t = r.t;
    return now < t.countAt ? 'calib' : now < t.runAt ? 'count' : now < t.endAt ? 'run' : 'finish';
  }
  function startRun(r, stage, sec) {
    const now = Date.now();
    r.stage = stage;
    r.t = { calibAt: now, countAt: now + CALIB_MS, runAt: now + CALIB_MS + COUNT_MS, endAt: now + CALIB_MS + COUNT_MS + sec * 1000, sec };
    r.lanes = []; r.cache = null; r.rev++;
  }
  function resetScores(r) {
    r.players.forEach(p => { p.d = 0; p.fd = 0; p.lv = 0; p.creditAt = 0; });
    Object.assign(r, { stage: 'lobby', t: null, heat: null, heatPlace: null, finalists: null, finalSet: null, places: null, podium: null, lanes: [], cache: null });
    r.rev++;
  }

  // Кто едет сейчас: в забеге — все, в финале — только финалисты.
  const racers = r => (r.stage === 'final' ? r.finalists.map(id => r.players.get(id)).filter(Boolean) : [...r.players.values()]);
  const racing = (r, p) => r.stage === 'heat' || (r.stage === 'final' && r.finalSet.has(p.id));
  // Места. Сотни телефонов спрашивают своё место три раза в секунду —
  // сортируем не на каждый запрос, а раз в 200 мс.
  function standings(r, force) {
    const now = Date.now();
    if (!force && r.cache && now - r.cache.at < 200) return r.cache;
    const key = r.stage === 'final' ? 'fd' : 'd';
    const list = racers(r).sort((a, b) => b[key] - a[key] || a.joinedAt - b.joinedAt);
    r.cache = { at: now, key, list, place: new Map(list.map((p, i) => [p.id, i + 1])) };
    return r.cache;
  }
  function award(r, order) {
    r.places = new Map(order.map((id, i) => [id, i + 1]));
    r.podium = order.slice(0, 3);
    r.stage = 'podium';
  }
  // Время вышло и последние числа доехали — фиксируем итог.
  function tick(r, now) {
    if (!live(r.stage) || now < r.t.endAt + GRACE_MS) return;
    const st = standings(r, true);
    if (r.stage === 'heat') {
      r.heat = st.list.map(p => ({ id: p.id, d: p.d }));
      r.heatPlace = new Map(r.heat.map((x, i) => [x.id, i + 1]));
      r.stage = 'heatDone';
    } else {
      // Финалисты — по финалу, остальные за ними — по забегу.
      const rest = r.heat.map(x => x.id).filter(id => !r.finalSet.has(id) && r.players.has(id));
      award(r, [...st.list.map(p => p.id), ...rest]);
    }
    r.cache = null; r.rev++;
  }
  function placeOf(r, p) {
    if (r.stage === 'heat') return standings(r).place.get(p.id) || null;
    if (r.stage === 'heatDone') return r.heatPlace.get(p.id) || null;
    if (r.stage === 'final') return r.finalSet.has(p.id) ? standings(r).place.get(p.id) : r.heatPlace.get(p.id) || null;
    if (r.stage === 'podium') return r.places.get(p.id) || null;
    return null;
  }
  // Стол, который кричал громче всех (в среднем на человека). Стол из
  // одного гостя не в счёт: это просто громкость самого гостя.
  function loudestTable(r) {
    const by = new Map();
    r.heat.forEach(x => {
      const p = r.players.get(x.id);
      if (!p || !p.table) return;
      const t = by.get(p.table) || { table: p.table, sum: 0, n: 0 };
      t.sum += x.d; t.n++;
      by.set(p.table, t);
    });
    const list = [...by.values()].filter(t => t.n >= 2 && t.sum > 0).sort((a, b) => b.sum / b.n - a.sum / a.n);
    return list.length ? { table: list[0].table, n: list[0].n, d: round2(list[0].sum / list[0].n) } : null;
  }
  /* Дорожки на экране. Пока гостей не больше десяти, у каждого своя
     дорожка на всю гонку. Когда больше — на дорожках десять лучших, и
     каждый держит свою дорожку, пока не выпадет из десятки: бочонки едут
     вперёд, а не прыгают между строками. */
  function laneIds(r, st) {
    if (r.stage === 'final') return r.finalists.slice(0, LANES);
    const top = st.list.slice(0, LANES).map(p => p.id), want = new Set(top);
    const lanes = r.lanes.map(id => (want.has(id) ? id : null));
    const fresh = top.filter(id => !lanes.includes(id));
    for (let i = 0; i < lanes.length && fresh.length; i++) if (!lanes[i]) lanes[i] = fresh.shift();
    while (lanes.length < LANES && fresh.length) lanes.push(fresh.shift());
    r.lanes = lanes;
    return lanes;
  }

  const pub = p => ({ id: p.id, name: p.name, table: p.table });
  function hostView(r, now) {
    tick(r, now);
    const s = r.settings, v = {
      raceId: r.id, code: r.code, stage: r.stage, phase: phaseOf(r, now), now, t: r.t, settings: s,
      count: r.players.size, online: 0,
    };
    r.players.forEach(p => { if (now - p.seenAt < ONLINE_MS) v.online++; });
    if (r.stage === 'lobby') {
      v.names = [...r.players.values()].map(p => [p.id, p.name, p.table]);
      v.mics = 0;
      r.players.forEach(p => { if (p.mode === 'mic' && now - p.seenAt < ONLINE_MS) v.mics++; });
    }
    if (live(r.stage)) {
      // Экрану — всегда свежий порядок: места и метры на нём должны сходиться.
      const st = standings(r, true), key = st.key;
      const lead = st.list.length ? st.list[0][key] : 0;
      // Финишная черта — там, куда за всю гонку доезжает гость, который
      // кричит громко, но с передышками. Ушёл дальше — черта отодвигается.
      v.scale = round2(Math.max(r.t.sec * 0.55, lead * 1.05));
      v.lanes = laneIds(r, st).map(id => {
        const p = id && r.players.get(id);
        return p ? Object.assign(pub(p), { d: round2(p[key]), place: st.place.get(id) || 0, lv: now - p.lvAt < FRESH_MS ? round2(p.lv) : 0 }) : null;
      });
      v.top = st.list.slice(0, TOP).map(p => Object.assign(pub(p), { d: round2(p[key]) }));
      v.pack = st.list.length > LANES ? st.list.map(p => round2(p[key])) : [];
      v.of = st.list.length;
      let sum = 0, n = 0, loud = 0;
      st.list.forEach(p => { if (now - p.lvAt < FRESH_MS) { sum += p.lv; n++; if (p.lv > 0.25) loud++; } });
      v.hall = { lv: n ? round2(sum / n) : 0, active: n, loud };
    }
    if (r.stage === 'heatDone') {
      v.of = r.heat.length;
      v.finalists = r.heat.slice(0, s.finalists).map(x => r.players.get(x.id)).filter(Boolean).map(p => Object.assign(pub(p), { d: round2(p.d) }));
      v.loudTable = loudestTable(r);
    }
    if (r.stage === 'podium') {
      const key = r.finalists ? 'fd' : 'd';
      const row = (id, i) => { const p = r.players.get(id); return p ? Object.assign(pub(p), { place: i + 1, d: round2(p[key]) }) : null; };
      v.podium = r.podium.map((id, i) => Object.assign(row(id, i) || { name: '—' }, { prize: s.prizes[i] || '' }));
      v.rest = [...r.places.keys()].slice(3, r.finalists ? r.finalists.length : 10).map((id, i) => row(id, i + 3)).filter(Boolean);
      v.of = r.places.size;
    }
    return v;
  }
  function phoneView(r, p, now) {
    tick(r, now);
    const s = r.settings, v = {
      open: true, raceId: r.id, stage: r.stage, phase: phaseOf(r, now), now, count: r.players.size,
      prizes: s.prizes,
    };
    if (live(r.stage)) v.t = { calibAt: r.t.calibAt, countAt: r.t.countAt, runAt: r.t.runAt, endAt: r.t.endAt };
    if (r.stage === 'heatDone' || r.stage === 'final') v.finalists = s.finalists;
    if (r.stage === 'podium') v.tableUrl = s.tableUrl;
    if (p) {
      const me = v.me = { name: p.name, table: p.table, place: placeOf(r, p), racing: live(r.stage) && racing(r, p) };
      me.of = r.stage === 'final' && r.finalSet.has(p.id) ? r.finalists.length : r.stage === 'podium' ? r.places.size : r.players.size;
      if (r.finalSet) me.finalist = r.finalSet.has(p.id);
      if (r.stage === 'heatDone') me.finalist = (r.heatPlace.get(p.id) || 99) <= s.finalists;
      if (r.stage === 'podium' && me.place && me.place <= 3) me.prize = s.prizes[me.place - 1] || '';
      me.d = round2(r.stage === 'final' || (r.stage === 'podium' && r.finalSet && r.finalSet.has(p.id)) ? p.fd : p.d);
    }
    return v;
  }

  /* ---------- API ведущего ---------- */
  function hostRace(req) {
    const row = hostRow(req.user.owner);
    const r = races.get(row.code) || null;
    if (r) r.touchedAt = Date.now();
    return { row, r };
  }
  const fail = (res, status, error) => res.status(status).json({ error });

  app.get('/api/race/host', requirePlayer, (req, res) => {
    const { row, r } = hostRace(req);
    res.json({ code: row.code, settings: settingsOf(row), race: r ? hostView(r, Date.now()) : null, now: Date.now() });
  });
  app.put('/api/race/host/settings', requirePlayer, (req, res) => {
    const { row, r } = hostRace(req);
    const b = req.body || {};
    const url = String(b.tableUrl || '').trim();
    if (url && !/^https?:\/\/\S+$/i.test(url)) return fail(res, 400, 'Ссылка «Стол на следующее Музлото» должна начинаться с https://');
    const s = cleanSettings(Object.assign(settingsOf(row), b));
    db.prepare('UPDATE race_hosts SET data = ? WHERE owner = ?').run(JSON.stringify(s), row.owner);
    // Призы и ссылку видно сразу, длительность — со следующего старта.
    if (r) { r.settings = s; r.rev++; }
    res.json({ settings: s });
  });
  // Открыть гонку: появляется QR, гости заходят. Уже открытую не трогаем.
  app.post('/api/race/host/open', requirePlayer, (req, res) => {
    const { row } = hostRace(req);
    if (!races.has(row.code)) races.set(row.code, makeRace(row));
    res.json(hostView(races.get(row.code), Date.now()));
  });
  app.post('/api/race/host/start', requirePlayer, (req, res) => {
    const { row, r } = hostRace(req);
    if (!r) return fail(res, 409, 'Гонка не открыта');
    if (live(r.stage)) return fail(res, 409, 'Гонка уже идёт');
    if (!r.players.size) return fail(res, 409, 'Пока никто не зашёл — пусть гости наведут камеру на QR');
    if (r.stage !== 'lobby') resetScores(r);
    r.settings = settingsOf(row);
    startRun(r, 'heat', r.settings.heatSec);
    res.json(hostView(r, Date.now()));
  });
  app.post('/api/race/host/final', requirePlayer, (req, res) => {
    const { r } = hostRace(req);
    if (!r || r.stage !== 'heatDone') return fail(res, 409, 'Финал — после забега');
    r.finalists = r.heat.slice(0, r.settings.finalists).map(x => x.id).filter(id => r.players.has(id));
    r.finalSet = new Set(r.finalists);
    r.players.forEach(p => { p.fd = 0; p.creditAt = 0; });
    startRun(r, 'final', r.settings.finalSec);
    res.json(hostView(r, Date.now()));
  });
  // Наградить по забегу, без финала: гостей мало или время поджимает.
  app.post('/api/race/host/award', requirePlayer, (req, res) => {
    const { r } = hostRace(req);
    if (!r || r.stage !== 'heatDone') return fail(res, 409, 'Наградить можно после забега');
    award(r, r.heat.map(x => x.id).filter(id => r.players.has(id)));
    r.rev++;
    res.json(hostView(r, Date.now()));
  });
  // Ещё раз: те же гости, счёт с нуля, снова сбор — можно дозайти.
  app.post('/api/race/host/again', requirePlayer, (req, res) => {
    const { r } = hostRace(req);
    if (!r) return fail(res, 409, 'Гонка не открыта');
    resetScores(r);
    res.json(hostView(r, Date.now()));
  });
  // Новый вечер: список гостей с нуля. Телефоны, где страница ещё открыта,
  // войдут заново сами, под теми же именами.
  app.post('/api/race/host/clear', requirePlayer, (req, res) => {
    const { row } = hostRace(req);
    races.set(row.code, makeRace(row));
    res.json(hostView(races.get(row.code), Date.now()));
  });
  app.post('/api/race/host/close', requirePlayer, (req, res) => {
    const { row } = hostRace(req);
    races.delete(row.code);
    res.json({ ok: true });
  });
  app.post('/api/race/host/kick', requirePlayer, (req, res) => {
    const { r } = hostRace(req);
    const id = String((req.body || {}).id || '');
    if (r && r.players.delete(id)) {
      r.kicked.add(id);
      r.lanes = r.lanes.map(x => (x === id ? null : x));
      r.cache = null; r.rev++;
    }
    res.json({ ok: true });
  });
  // Экран ведущего получает состояние сам, без перезагрузки и опроса.
  app.get('/api/race/host/events', requirePlayer, (req, res) => {
    const owner = req.user.owner;
    hostRow(owner);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
    });
    res.write('retry: 1500\n\n');
    let lastRev = null, lastAt = 0;
    const send = () => {
      const now = Date.now(), r = raceOf(owner);
      if (r) tick(r, now);
      const moving = r && live(r.stage);
      const rev = r ? r.id + ':' + r.rev : 'none';
      // Во время гонки — четыре раза в секунду, иначе — когда что-то
      // поменялось, и раз в две секунды, чтобы было видно, кто на связи.
      if (!moving && rev === lastRev && now - lastAt < 2000) return;
      lastRev = rev; lastAt = now;
      res.write(`data: ${JSON.stringify(r ? hostView(r, now) : { race: null, now })}\n\n`);
    };
    send();
    const timer = setInterval(send, 250);
    req.on('close', () => clearInterval(timer));
  });

  /* ---------- API телефона (без входа) ---------- */
  function codeRace(req, res) {
    const code = String(req.params.code || '').toLowerCase();
    if (!CODE_RE.test(code)) { fail(res, 404, 'Такой гонки нет — проверьте ссылку'); return null; }
    const r = races.get(code);
    if (!r && !db.prepare('SELECT 1 FROM race_hosts WHERE code = ?').get(code)) { fail(res, 404, 'Такой гонки нет — проверьте ссылку'); return null; }
    return { code, r: r || null };
  }
  const notOpen = () => ({ open: false, now: Date.now() });

  app.get('/api/race/:code', (req, res) => {
    const c = codeRace(req, res);
    if (!c) return;
    res.json(c.r ? phoneView(c.r, null, Date.now()) : notOpen());
  });
  app.post('/api/race/:code/join', (req, res) => {
    const c = codeRace(req, res);
    if (!c) return;
    const r = c.r, b = req.body || {};
    if (!r) return res.status(409).json({ error: 'Ведущий ещё не открыл гонку', code: 'not_open' });
    const name = cleanName(b.name);
    if (!name) return fail(res, 400, 'Напиши имя — его покажут на экране');
    if (isRude(name)) return res.status(400).json({ error: 'Такое имя на экран не выйдет. Придумай другое', code: 'rude' });
    const table = clampInt(b.table, 0, 999, 0);
    const now = Date.now();
    // Тот же телефон вошёл ещё раз (обновил страницу) — это он же, а не новый гость.
    const same = r.players.get(String(b.pid || ''));
    if (same && same.token === b.token) {
      Object.assign(same, { name, table, seenAt: now });
      r.cache = null; r.rev++;
      return res.json({ pid: same.id, token: same.token, raceId: r.id });
    }
    if (r.players.size >= MAX_PLAYERS) return res.status(409).json({ error: 'В гонке уже ' + MAX_PLAYERS + ' человек — мест нет', code: 'full' });
    const p = {
      id: crypto.randomBytes(6).toString('hex'), token: newToken(), name, table,
      mode: b.mode === 'tap' ? 'tap' : 'mic', joinedAt: now, seenAt: now,
      d: 0, fd: 0, lv: 0, lvAt: 0, creditAt: 0,
    };
    r.players.set(p.id, p);
    r.touchedAt = now; r.cache = null; r.rev++;
    res.json({ pid: p.id, token: p.token, raceId: r.id });
  });
  /* Телефон присылает громкость и забирает состояние гонки одним запросом.
       lv — громкость сейчас (0..1), для «громкости зала» и проверки микрофона;
       a, ms — средняя громкость за отрезок гонки с прошлого запроса и его
         длина в миллисекундах. Из них складывается путь бочонка. */
  app.post('/api/race/:code/ping', (req, res) => {
    const c = codeRace(req, res);
    if (!c) return;
    const r = c.r, now = Date.now(), b = req.body || {};
    if (!r) return res.json(notOpen());
    r.touchedAt = now;
    tick(r, now);
    const p = r.players.get(String(b.pid || ''));
    if (!p || p.token !== b.token) {
      return res.json(Object.assign(phoneView(r, null, now), { gone: true, kicked: r.kicked.has(String(b.pid || '')) }));
    }
    p.seenAt = now;
    if (b.mode === 'mic' || b.mode === 'tap') p.mode = b.mode;
    const lv = Number(b.lv);
    if (Number.isFinite(lv)) { p.lv = Math.max(0, Math.min(1, lv)); p.lvAt = now; }
    const a = Number(b.a), ms = Number(b.ms);
    const ph = phaseOf(r, now);
    // Засчитываем только то, что пришло во время гонки (и чуть после финиша,
    // пока доезжают последние числа), не чаще раза в 100 мс и не больше, чем
    // успело пройти времени: громкость выше единицы не бывает.
    if (Number.isFinite(a) && Number.isFinite(ms) && ms > 0 && (ph === 'run' || ph === 'finish') && racing(r, p) && now - p.creditAt >= 100) {
      const key = r.stage === 'final' ? 'fd' : 'd';
      const most = (Math.min(now, r.t.endAt) - r.t.runAt) / 1000 + 0.7;
      p[key] = Math.min(most, p[key] + Math.max(0, Math.min(1, a)) * Math.min(ms, 700) / 1000);
      p.creditAt = now;
    }
    res.json(phoneView(r, p, now));
  });

  return { races };
};
