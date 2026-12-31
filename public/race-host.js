/* ==========================================================================
   Гонка бочонков — экран ведущего: отдельная вкладка /gonka (gonka.html),
   её же открывает кнопка «Гонка» в игре.

   Сервер и правила — lib/race.js, телефон гостя — race.html. Здесь — то,
   что видит зал на проекторе:
     сбор        — большой QR, подсказка, счётчик игроков и облако имён;
     гонка       — замер тишины, отсчёт 3-2-1, дорожки с бочонками,
                   лидеры справа, все бочонки строкой и «громкость зала»;
     финалисты и пьедестал с конфетти.
   Состояние присылает сервер (SSE /api/race/host/events), страница не
   перезагружается. Отсчёт и таймер идут по часам сервера, поэтому цифры на
   экране и на телефонах меняются одновременно.

   o — связь со страницей:
     pauseMusic()  — поставить песню на паузу: колонки не должны
                     перекрикивать гостей;
     page          — гонка занимает всю вкладку: сворачивать её некуда,
                     вместо «Свернуть» — «Во весь экран».
   ========================================================================== */
const MBRace = (function () {
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const word = (n, one, few, many) => { const a = n % 10, b = n % 100; return a === 1 && b !== 11 ? one : a >= 2 && a <= 4 && (b < 12 || b > 14) ? few : many; };
  const meters = d => Math.round((d || 0) * 10) + ' м';       // единица громкости за секунду — десять метров
  const table = t => (t ? `стол ${t}` : 'без стола');
  const hash = s => { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return Math.abs(h); };
  const SEG = 24;            // делений на «громкости зала»
  const CLOUD_MAX = 180;     // имён в облаке, дальше — «и ещё N»

  // QR строим сами (qrcode-generator), без внешних сервисов. Белое поле
  // вокруг — две клетки: камеры телефонов на тёмном экране иначе путаются.
  function qrSvg(text) {
    const q = qrcode(0, 'M');
    q.addData(text);
    q.make();
    const n = q.getModuleCount(), m = 2;
    let d = '';
    for (let r = 0; r < n; r++) {
      let c = 0;
      while (c < n) {
        if (!q.isDark(r, c)) { c++; continue; }
        let e = c;
        while (e < n && q.isDark(r, e)) e++;
        d += `M${c + m} ${r + m}h${e - c}v1h${c - e}z`;
        c = e;
      }
    }
    return `<svg viewBox="0 0 ${n + 2 * m} ${n + 2 * m}" shape-rendering="crispEdges" aria-label="QR-код гонки"><rect width="100%" height="100%" fill="#fff"/><path d="${d}" fill="#0a0e19"/></svg>`;
  }

  function create(o) {
    const layer = cls => document.body.appendChild(Object.assign(document.createElement('div'), { className: cls }));
    const root = layer('race'), set = layer('race-set');
    const q = s => root.querySelector(s);
    let info = null;           // { code, settings } — ссылка и настройки ведущего
    let snap;                  // последнее состояние с сервера; null — гонка закрыта
    let screen = '';           // какой экран нарисован: lobby, run, done, podium, closed
    let es = null, offs = [], off = 0, raf = 0, note = '', noteErr = false;
    let lastBig = '', confetti = null;
    const srv = () => Date.now() + off;
    const url = () => (info ? location.origin + '/r/' + info.code : '');
    const hideBtn = o.page ? '<button class="gh" data-act="full">Во весь экран</button>' : '<button class="gh" data-act="hide">Свернуть</button>';

    async function api(path, method, body) {
      const r = await fetch('/api/race/host' + path, {
        method: method || 'GET', cache: 'no-store',
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      }).catch(() => { throw new Error('нет интернета. Раздайте его с телефона и попробуйте ещё раз'); });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        if (typeof redirectOnAuthError === 'function') redirectOnAuthError(r);
        throw new Error(d.error || 'сервер не ответил');
      }
      return d;
    }
    function say(text, err) { note = text; noteErr = !!err; const el = q('[data-note]'); if (el) { el.textContent = text; el.classList.toggle('err', noteErr); } }

    /* ---------- Открыть, свернуть ---------- */
    async function open() {
      root.classList.add('on');
      if (!info) root.innerHTML = '<div class="rc-wait">Открываем гонку…</div>';
      try {
        info = await api('');
        accept(await api('/open', 'POST'));
        listen();
        loop();
      } catch (e) {
        screen = '';
        root.innerHTML = `<div class="rc-wait">Не получилось открыть гонку: ${esc(e.message)}<br><br>${o.page ? '<button data-act="retry">Попробовать ещё раз</button>' : '<button class="sec" data-act="hide">Закрыть</button>'}</div>`;
      }
    }
    function hide() {
      root.classList.remove('on');
      set.classList.remove('on');
      if (es) { es.close(); es = null; }
      cancelAnimationFrame(raf); raf = 0;
      stopConfetti();
    }
    // Состояние присылает сервер; оборвалась связь — EventSource переподключится сам.
    function listen() {
      if (es) return;
      es = new EventSource('/api/race/host/events');
      es.onmessage = e => { try { accept(JSON.parse(e.data)); } catch (err) { console.error(err); } };
    }
    // Часы сервера: задержка сети только уменьшает разницу, поэтому берём
    // наибольшую из последних.
    function accept(d) {
      offs.push(d.now - Date.now());
      if (offs.length > 30) offs.shift();
      off = Math.max(...offs);
      if (d.race === null) { snap = null; draw(); return; }
      const prev = snap;
      snap = d;
      if (info && d.settings) info.settings = d.settings;
      draw(prev);
    }

    /* ---------- Экраны ---------- */
    const screenOf = s => (!s ? 'closed' : s.stage === 'lobby' ? 'lobby' : s.stage === 'heat' || s.stage === 'final' ? 'run' : s.stage === 'heatDone' ? 'done' : 'podium');
    function draw(prev) {
      if (!root.classList.contains('on')) return;
      const sc = screenOf(snap);
      if (sc !== screen || (sc === 'run' && prev && prev.stage !== snap.stage)) { screen = sc; build(); }
      fill();
    }
    const bar = inner => `<div class="rc-bar"><span class="rc-note${noteErr ? ' err' : ''}" data-note>${esc(note)}</span><span class="sp"></span>${inner}</div>`;
    function build() {
      stopConfetti();
      lastBig = '';
      note = ''; noteErr = false;
      if (screen === 'closed') {
        root.innerHTML = `<div class="rc-wait">Гонка закрыта. Телефоны гостей ждут, пока её откроют снова.<br><br>
          <button data-act="reopen">Открыть гонку</button> ${hideBtn}</div>`;
        return;
      }
      if (screen === 'lobby') {
        note = 'Перед стартом музыка встанет на паузу. Нажмите на имя, чтобы убрать его с экрана.';
        root.innerHTML = `<div class="rc-scr rc-lobby">
            <div class="rc-qr"><div class="rc-qrimg">${qrSvg(url())}</div>
              <b>${esc(url().replace(/^https?:\/\//, ''))}</b>
              <p>Наведи камеру, впиши имя,<br>разреши микрофон</p></div>
            <div class="rc-hall">
              <h2>Гонка бочонков</h2>
              <p class="rc-how">Кричи в телефон — и твой бочонок покатится. Кто громче всех, тот и выиграл.</p>
              <ol class="rc-prizes" data-prizes></ol>
              <div class="rc-count"><b data-count>0</b><span data-count-w></span><small data-mics></small></div>
              <div class="rc-cloud" data-cloud></div>
              <div class="rc-more" data-more></div>
            </div>
          </div>${bar('<button class="gh" data-act="settings">Настройки</button>' + hideBtn + '<button data-act="start">Старт</button>')}`;
        return;
      }
      if (screen === 'run') {
        const final = snap.stage === 'final';
        root.innerHTML = `<div class="rc-scr rc-run">
            <header class="rc-head"><h2>${final ? 'Финал' : 'Гонка бочонков'}</h2><span class="rc-sub" data-sub></span><span class="sp"></span><b class="rc-timer" data-timer></b></header>
            <div class="rc-main"><div class="rc-lanes" data-lanes></div><aside class="rc-top"><h4>Лидеры</h4><ol data-top></ol></aside></div>
            <div class="rc-foot">
              <div class="rc-pack" data-packbox><span>Все бочонки</span><canvas data-pack></canvas></div>
              <div class="rc-meter"><span>Громкость зала</span><div class="rc-seg" data-seg>${'<i></i>'.repeat(SEG)}</div><small data-loud></small></div>
            </div>
            <div class="rc-big" data-big></div>
          </div>${bar('<button class="gh" data-act="again" title="Остановить и вернуться к сбору">Остановить</button>' + hideBtn)}`;
        return;
      }
      if (screen === 'done') {
        root.innerHTML = `<div class="rc-scr rc-done">
            <header class="rc-head"><h2>Финиш! Вот кто в финале</h2></header>
            <p class="rc-lead" data-lead></p>
            <div class="rc-fin" data-fin></div>
          </div>${bar('<button class="gh" data-act="again">Ещё раз</button><button class="sec" data-act="award">Наградить без финала</button><button data-act="final">Финал</button>')}`;
        return;
      }
      root.innerHTML = `<div class="rc-scr rc-pod">
          <canvas class="rc-confetti" data-confetti></canvas>
          <h2>Победители гонки</h2>
          <div class="rc-steps" data-steps></div>
          <ol class="rc-rest" data-rest></ol>
        </div>${bar('<button class="gh" data-act="settings">Настройки</button>' + hideBtn + '<button data-act="again">Ещё раз</button>')}`;
    }

    function fill() {
      if (!snap) return;
      if (screen === 'lobby') return fillLobby();
      if (screen === 'run') return fillRun();
      if (screen === 'done') return fillDone();
      if (screen === 'podium') return fillPodium();
    }
    function fillLobby() {
      const s = snap, n = s.count;
      const prizes = (s.settings.prizes || []).map((p, i) => (p ? `<li>${MBWatch.barrel(i + 1)}${esc(p)}</li>` : '')).join('');
      const pr = q('[data-prizes]');
      if (pr.dataset.v !== prizes) { pr.innerHTML = prizes; pr.dataset.v = prizes; }
      q('[data-count]').textContent = n;
      q('[data-count-w]').textContent = word(n, 'игрок', 'игрока', 'игроков');
      q('[data-mics]').textContent = n ? `с микрофоном ${s.mics} · на связи ${s.online}` : '';
      // Облако: новые имена появляются первыми — гость сразу видит своё, а
      // если имён больше, чем влезает, за нижний край уходят самые ранние.
      // Убранные ведущим исчезают, остальные стоят на местах.
      const box = q('[data-cloud]'), names = s.names || [], want = names.slice(-CLOUD_MAX);
      box.style.setProperty('--k', n <= 24 ? 1.25 : n <= 60 ? 1 : n <= 120 ? 0.8 : 0.66);
      const keep = new Set(want.map(x => x[0]));
      [...box.children].forEach(el => { if (!keep.has(el.dataset.id)) el.remove(); });
      const have = new Set([...box.children].map(el => el.dataset.id));
      want.forEach(([id, name, t]) => {
        if (have.has(id)) return;
        const h = hash(id), b = document.createElement('button');
        b.type = 'button';
        b.className = `rc-chip c${h % 4} s${(h >> 3) % 3}`;
        b.dataset.id = id; b.dataset.name = name;
        b.title = 'Убрать с экрана и из гонки';
        b.innerHTML = esc(name) + (t ? `<i>${t}</i>` : '');
        box.prepend(b);
      });
      q('[data-more]').textContent = names.length > want.length ? `и ещё ${names.length - want.length}` : '';
      q('[data-act="start"]').disabled = !n;
    }
    function fillRun() {
      const s = snap;
      q('[data-sub]').textContent = `${s.of} ${word(s.of, 'бочонок', 'бочонка', 'бочонков')}`;
      // Дорожки: элементы создаём по мере надобности, дальше только двигаем бочонки.
      const box = q('[data-lanes]'), lanes = s.lanes || [];
      while (box.children.length < lanes.length) {
        box.insertAdjacentHTML('beforeend', '<div class="rc-lane"><div class="rc-who"><b class="pl"></b><span class="nm"><b></b><small></small></span></div><div class="rc-track"><div class="rc-ball"></div></div></div>');
      }
      [...box.children].forEach((el, i) => {
        const l = lanes[i];
        el.classList.toggle('off', !l);
        if (!l) return;
        const p = Math.min(1, s.scale ? l.d / s.scale : 0);
        el.querySelector('.pl').textContent = l.place || '';
        el.querySelector('.nm b').textContent = l.name;
        el.querySelector('.nm small').textContent = `${table(l.table)} · ${meters(l.d)}`;
        el.classList.toggle('lead', l.place === 1 && l.d > 0);
        // Бочонок катится, а номер на нём стоит прямо: перевёрнутую 9 зал прочёл бы как 6.
        const ball = el.querySelector('.rc-ball');
        if (!ball.firstChild) ball.innerHTML = MBWatch.barrel('') + '<b></b>';
        ball.lastChild.textContent = l.place || '';
        ball.style.left = `calc(${p.toFixed(4)} * (100% - var(--bw)))`;
        ball.firstChild.style.transform = `rotate(${Math.round(p * 1080)}deg)`;
      });
      q('[data-top]').innerHTML = (s.top || []).map((p, i) =>
        `<li><b>${i + 1}</b><span>${esc(p.name)}<small>${table(p.table)}</small></span><em>${meters(p.d)}</em></li>`).join('');
      // Все бочонки строкой — когда гостей больше, чем дорожек.
      const pack = s.pack || [];
      q('[data-packbox]').hidden = !pack.length;
      if (pack.length) drawPack(q('[data-pack]'), pack, s.scale);
      const lit = Math.round(Math.min(1, s.hall ? s.hall.lv : 0) * SEG);
      [...q('[data-seg]').children].forEach((el, i) => { el.className = i < lit ? (i >= SEG - 5 ? 'hot' : 'on') : ''; });
      q('[data-loud]').textContent = s.hall ? `кричат ${s.hall.loud} из ${s.of}` : '';
    }
    function drawPack(cv, pack, scale) {
      const r = cv.getBoundingClientRect(), k = window.devicePixelRatio || 1;
      if (!r.width) return;
      if (cv.width !== Math.round(r.width * k)) { cv.width = Math.round(r.width * k); cv.height = Math.round(r.height * k); }
      const g = cv.getContext('2d'), w = cv.width, h = cv.height, rad = Math.max(2, h / 11), pad = rad + 2;
      g.clearRect(0, 0, w, h);
      g.fillStyle = 'rgba(238,241,247,.85)';
      g.fillRect(w - 3 * k, 0, 3 * k, h);                               // финиш
      g.fillStyle = 'rgba(143,173,255,.75)';
      pack.forEach((d, i) => {
        // Высоту строки даёт номер гостя по порядку входа: точка не прыгает вверх-вниз.
        const x = pad + Math.min(1, scale ? d / scale : 0) * (w - 2 * pad), y = pad + ((i * 37) % 11) / 10 * (h - 2 * pad);
        g.beginPath(); g.arc(x, y, rad, 0, Math.PI * 2); g.fill();
      });
    }
    function fillDone() {
      const s = snap, f = s.finalists || [];
      q('[data-lead]').textContent = `В финал проходят ${f.length} ${word(f.length, 'лучший', 'лучших', 'лучших')} из ${s.of}.`
        + (s.loudTable ? ` Самый громкий стол — № ${s.loudTable.table}: в среднем ${meters(s.loudTable.d)} на человека.` : '');
      const html = f.map((p, i) => `<div class="rc-fcard" style="animation-delay:${i * 70}ms">${MBWatch.barrel(i + 1)}<b>${esc(p.name)}</b><small>${table(p.table)} · ${meters(p.d)}</small></div>`).join('');
      const box = q('[data-fin]');
      if (box.dataset.v !== html) { box.innerHTML = html; box.dataset.v = html; }
      q('[data-act="final"]').disabled = f.length < 2;
    }
    function fillPodium() {
      const s = snap, pod = s.podium || [];
      const step = i => {
        const p = pod[i];
        if (!p) return `<div class="rc-step p${i + 1} none"><div class="rc-block">${i + 1}</div></div>`;
        return `<div class="rc-step p${i + 1}">${MBWatch.barrel(i + 1)}<b>${esc(p.name)}</b><small>${table(p.table)} · ${meters(p.d)}</small>
          ${p.prize ? `<em>${esc(p.prize)}</em>` : '<span class="rc-gap"></span>'}<div class="rc-block">${i + 1}</div></div>`;
      };
      const html = [1, 0, 2].map(step).join('');
      const box = q('[data-steps]');
      if (box.dataset.v !== html) {
        box.innerHTML = html; box.dataset.v = html;
        startConfetti(q('[data-confetti]'));
      }
      q('[data-rest]').innerHTML = (s.rest || []).map(p => `<li><b>${p.place}</b>${esc(p.name)}</li>`).join('');
    }

    /* ---------- Отсчёт, таймер, звуки: по часам сервера ---------- */
    function loop() {
      cancelAnimationFrame(raf);
      const frame = () => { tickBig(); raf = requestAnimationFrame(frame); };
      raf = requestAnimationFrame(frame);
    }
    function tickBig() {
      if (screen !== 'run' || !snap || !snap.t) return;
      const t = snap.t, now = srv();
      const timer = q('[data-timer]');
      const sec = Math.ceil((now < t.runAt ? t.sec * 1000 : Math.max(0, t.endAt - now)) / 1000);
      const txt = Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0');
      if (timer.textContent !== txt) timer.textContent = txt;
      let big = '', dim = false;
      if (now < t.countAt) {
        dim = true;
        const p = Math.max(0, Math.min(1, (now - t.calibAt) / (t.countAt - t.calibAt)));
        big = `<h3>Тишина в зале!</h3><p>Замеряем шум: телефоны запоминают тишину, чтобы считать только ваш крик</p><div class="rc-prog"><i style="width:${(p * 100).toFixed(1)}%"></i></div>`;
        if (lastBig.indexOf('<h3>Тишина') !== 0) { lastBig = big; set1(big, dim); return; }
        const bar = q('.rc-prog i'); if (bar) bar.style.width = (p * 100).toFixed(1) + '%';
        return;
      } else if (now < t.runAt) {
        dim = true;
        const n = Math.max(1, Math.ceil((t.runAt - now) / 1000));
        big = `<div class="rc-num">${n}</div>`;
        if (big !== lastBig) beep(660, 160);
      } else if (now < t.runAt + 900) {
        big = '<div class="rc-num go">Кричи!</div>';
        if (big !== lastBig) beep(990, 320);
      } else if (now >= t.endAt) {
        dim = true;
        big = '<div class="rc-num">Финиш!</div>';
        if (big !== lastBig) { beep(880, 180); setTimeout(() => beep(1320, 380), 200); }
      }
      if (big !== lastBig) { lastBig = big; set1(big, dim); }
    }
    function set1(html, dim) {
      const el = q('[data-big]');
      if (!el) return;
      el.innerHTML = html;
      el.classList.toggle('on', !!html);
      el.classList.toggle('dim', !!dim);
    }
    let actx = null;
    function beep(f, ms) {
      try {
        actx = actx || new (window.AudioContext || window.webkitAudioContext)();
        const osc = actx.createOscillator(), g = actx.createGain(), t = actx.currentTime;
        osc.type = 'triangle'; osc.frequency.value = f;
        g.gain.setValueAtTime(0.22, t); g.gain.exponentialRampToValueAtTime(0.001, t + ms / 1000);
        osc.connect(g); g.connect(actx.destination);
        osc.start(t); osc.stop(t + ms / 1000 + 0.02);
      } catch (e) { /* без звука — не беда */ }
    }

    /* ---------- Конфетти: своё, без библиотек ---------- */
    function startConfetti(cv) {
      stopConfetti();
      if (!cv || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
      const k = window.devicePixelRatio || 1, w = cv.width = cv.clientWidth * k, h = cv.height = cv.clientHeight * k, g = cv.getContext('2d');
      const colors = ['#d92d45', '#8fadff', '#f0a83a', '#eef1f7', '#e6bd88', '#2f5bf0'];
      const bits = Array.from({ length: 220 }, () => ({
        x: Math.random() * w, y: -Math.random() * h * 0.8, vx: (Math.random() - 0.5) * 2.2 * k, vy: (2 + Math.random() * 3) * k,
        s: (5 + Math.random() * 7) * k, a: Math.random() * 6.3, va: (Math.random() - 0.5) * 0.3, c: colors[Math.floor(Math.random() * colors.length)],
      }));
      const until = Date.now() + 9000;
      const step = () => {
        g.clearRect(0, 0, w, h);
        const going = Date.now() < until;
        let alive = 0;
        bits.forEach(b => {
          b.x += b.vx + Math.sin(b.a) * 0.6 * k; b.y += b.vy; b.a += b.va;
          if (b.y > h + 20 && going) { b.y = -20; b.x = Math.random() * w; }
          if (b.y <= h + 20) alive++;
          g.save(); g.translate(b.x, b.y); g.rotate(b.a); g.fillStyle = b.c;
          g.fillRect(-b.s / 2, -b.s / 4, b.s, b.s / 2 * (0.4 + Math.abs(Math.cos(b.a)))); g.restore();
        });
        confetti = alive ? requestAnimationFrame(step) : null;
      };
      confetti = requestAnimationFrame(step);
    }
    function stopConfetti() { if (confetti) cancelAnimationFrame(confetti); confetti = null; }

    /* ---------- Кнопки ---------- */
    async function act(name, el) {
      try {
        if (name === 'hide') return hide();
        if (name === 'retry') return open();
        if (name === 'full') return document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen();
        if (name === 'settings') return openSettings();
        if (name === 'reopen') { accept(await api('/open', 'POST')); return; }
        if (name === 'start') {
          beep(1, 1);                                 // звук разрешён, пока идёт нажатие
          if (o.pauseMusic) o.pauseMusic();
          el.disabled = true;
          accept(await api('/start', 'POST'));
          return;
        }
        if (name === 'again') {
          if (screen === 'run' && !confirm('Остановить гонку? Счёт обнулится, гости останутся в списке.')) return;
          accept(await api('/again', 'POST'));
          return;
        }
        if (name === 'final') { beep(1, 1); if (o.pauseMusic) o.pauseMusic(); el.disabled = true; accept(await api('/final', 'POST')); return; }
        if (name === 'award') { accept(await api('/award', 'POST')); return; }
      } catch (e) {
        if (el) el.disabled = false;
        say('Не получилось: ' + e.message, true);
      }
    }
    root.addEventListener('click', e => {
      const chip = e.target.closest('.rc-chip');
      if (chip) {
        if (!confirm(`Убрать «${chip.dataset.name}» с экрана и из гонки?`)) return;
        api('/kick', 'POST', { id: chip.dataset.id }).then(() => chip.remove()).catch(err => say('Не получилось: ' + err.message, true));
        return;
      }
      const b = e.target.closest('[data-act]');
      if (b) act(b.dataset.act, b);
    });

    /* ---------- Настройки ---------- */
    function openSettings() {
      const s = (info && info.settings) || {};
      const menu = (typeof MBBlanks !== 'undefined' ? MBBlanks.MENU : []).map(m => `<option value="${esc(m.name)}">`).join('');
      set.innerHTML = `<div class="sheet">
          <header><h3>Настройки гонки</h3><button class="gh" data-sclose>Закрыть</button></header>
          <p>Что впишете, то зал увидит на экране, а победитель — на телефоне. Пусто — приз вручаете сами, без подписи.</p>
          ${[0, 1, 2].map(i => `<label class="f">${i + 1}-е место<input data-prize="${i}" list="rcMenu" maxlength="60" value="${esc((s.prizes || [])[i] || '')}"></label>`).join('')}
          <datalist id="rcMenu">${menu}</datalist>
          <label class="f">Ссылка на кнопке «Стол на следующее Музлото» — гости видят её после финиша
            <input data-k="tableUrl" placeholder="https://t.me/..." value="${esc(s.tableUrl || '')}"></label>
          <div class="rc-row">
            <label class="f">Гонка, секунд<input type="number" data-k="heatSec" min="10" max="90" value="${s.heatSec || 30}"></label>
            <label class="f">Финал, секунд<input type="number" data-k="finalSec" min="10" max="90" value="${s.finalSec || 20}"></label>
            <label class="f">В финал проходят<input type="number" data-k="finalists" min="2" max="20" value="${s.finalists || 10}"></label>
          </div>
          <div class="rc-msg" data-smsg></div>
          <div class="rc-row"><button data-ssave>Сохранить</button></div>
          <hr>
          <h4>Ссылка гонки</h4>
          <div class="rc-url">${esc(url())}</div>
          <p>Постоянная: QR на экране ведёт сюда же. Чтобы напечатать её на бланках, скопируйте и вставьте в игре: «Бланки для участников» → «Оформление» → ссылка для QR-кода.</p>
          <div class="rc-row"><button class="sec" data-scopy>Скопировать ссылку</button></div>
          <div class="rc-msg" data-bmsg></div>
          <hr>
          <p>Новый вечер — список игроков с нуля. Закрыть гонку — QR перестанет пускать в гонку, пока её не откроют снова.</p>
          <div class="rc-row"><button class="gh" data-sclear>Новый вечер</button><button class="gh" data-sshut>Закрыть гонку</button></div>
        </div>`;
      set.classList.add('on');
    }
    const smsg = (t, err, where) => { const el = set.querySelector(where || '[data-smsg]'); if (el) { el.textContent = t; el.classList.toggle('err', !!err); } };
    set.addEventListener('click', async e => {
      if (e.target === set) return set.classList.remove('on');
      const b = e.target.closest('button');
      if (!b) return;
      const d = b.dataset;
      try {
        if ('sclose' in d) set.classList.remove('on');
        else if ('ssave' in d) {
          const body = { prizes: [0, 1, 2].map(i => set.querySelector(`[data-prize="${i}"]`).value.trim()) };
          set.querySelectorAll('[data-k]').forEach(el => { body[el.dataset.k] = el.value.trim(); });
          const r = await api('/settings', 'PUT', body);
          info.settings = r.settings;
          smsg('Сохранено');
          if (snap) { snap.settings = r.settings; fill(); }
        } else if ('scopy' in d) {
          await navigator.clipboard.writeText(url());
          smsg('Скопировано', false, '[data-bmsg]');
        } else if ('sclear' in d) {
          if (!confirm('Очистить список игроков? Телефоны, где страница гонки открыта, войдут заново сами.')) return;
          accept(await api('/clear', 'POST'));
          set.classList.remove('on');
        } else if ('sshut' in d) {
          if (!confirm('Закрыть гонку? Счёт и список игроков пропадут.')) return;
          await api('/close', 'POST');
          accept({ race: null, now: Date.now() + off });
          set.classList.remove('on');
        }
      } catch (err) { smsg('Не получилось: ' + err.message, true); }
    });

    // Escape закрывает настройки, потом сворачивает гонку — и не доходит до плеера.
    document.addEventListener('keydown', e => {
      if (e.code !== 'Escape' || !root.classList.contains('on')) return;
      e.stopImmediatePropagation();
      if (set.classList.contains('on')) set.classList.remove('on'); else if (!o.page) hide();
    }, true);
    window.addEventListener('resize', () => { if (screen === 'run') fill(); });

    return { open, hide, url };
  }

  return { create };
})();
