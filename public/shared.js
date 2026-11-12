/* ==========================================================================
   Общие мелкие утилиты для страниц сервиса (/, /setup, /bank, /admin) — каждая
   страница подключает этот файл первым тегом <script>. Специфичная для
   конкретной страницы логика (плеер, редактор трека, расстановка по числам
   и т.д.) живёт в собственном инлайн-скрипте каждой страницы, не здесь —
   страницы независимы друг от друга, общий рантайм между ними не течёт
   (это не SPA, а три отдельных документа).
   ========================================================================== */
const $ = id => document.getElementById(id);
const fmt = s => isFinite(s) ? Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0') : '0:00';
const escapeHtml = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const shuffleArr = arr => [...arr].sort(() => Math.random() - .5);
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

/* Код этого браузера — случайная строка, которая живёт в его localStorage.
   К нему сервер привязывает логин ведущего при первом входе: в другом
   браузере или на другом компьютере тот же логин уже не пустят. */
function mbDeviceId() {
  let id = null;
  try { id = localStorage.getItem('mb_device_id'); } catch (e) {}
  if (!id) {
    id = (crypto.randomUUID ? crypto.randomUUID() : uid() + uid());
    try { localStorage.setItem('mb_device_id', id); } catch (e) {}
  }
  return id;
}
async function apiMe() {
  const r = await fetch('/api/me');
  return r.ok ? r.json() : { role: null };
}
/* Сессия кончилась или у ведущего вышел срок — уводим на страницу входа,
   она объяснит, в чём дело. */
function redirectOnAuthError(r) {
  if (r.status === 401) location.href = '/login?next=' + encodeURIComponent(location.pathname);
  else if (r.status === 403) location.href = '/login?expired=1';
  else return false;
  return true;
}

async function apiGetTracks() {
  const r = await fetch('/api/tracks');
  if (!r.ok) {
    redirectOnAuthError(r);
    throw new Error('Не удалось загрузить банк треков с сервера');
  }
  return r.json();
}
/* Раунды хранятся на сервере одним документом с номером версии (_rev).
   Страница помнит, какую версию видела, и сохраняет только поверх неё.
   Если документ тем временем поменяли в другой вкладке (или банк треков
   убрал удалённый трек с чисел), сервер отвечает 409 и присылает свежую
   версию — страница её показывает через window.onSettingsConflict, а не
   затирает чужую работу своей устаревшей копией. */
let settingsRevSeen = 0;
async function apiGetSettings() {
  const r = await fetch('/api/settings', { cache: 'no-store' });
  if (!r.ok) { redirectOnAuthError(r); return null; }
  const data = await r.json();
  settingsRevSeen = data && Number.isInteger(data._rev) ? data._rev : 0;
  return data;
}
// Интерфейс на сохранение не ждёт. Сохранения идут строго по одному: пока
// одно в пути, следующие копятся, и потом уходит одно — с последним
// состоянием. keepalive — чтобы запрос не обрывался, если сразу после
// клика обновить страницу или перейти на другую.
const settingsSave = { busy: false, next: null, waiters: [] };
function apiSaveSettings(settings) {
  settingsSave.next = settings;
  if (!settingsSave.busy) pumpSettingsSave();
}
async function pumpSettingsSave() {
  settingsSave.busy = true;
  while (settingsSave.next) {
    const s = settingsSave.next;
    settingsSave.next = null;
    const body = JSON.stringify(Object.assign({}, s, { _rev: settingsRevSeen }));
    try {
      const r = await fetch('/api/settings', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body,
        keepalive: body.length < 60000,
      });
      if (r.ok) {
        const d = await r.json().catch(() => ({}));
        if (Number.isInteger(d.rev)) settingsRevSeen = d.rev;
      } else if (r.status === 409) {
        const d = await r.json().catch(() => ({}));
        settingsSave.next = null;
        const fresh = d.current || null;
        settingsRevSeen = fresh && Number.isInteger(fresh._rev) ? fresh._rev : 0;
        if (typeof window.onSettingsConflict === 'function') window.onSettingsConflict(fresh);
      } else if (!redirectOnAuthError(r)) {
        console.error('Не удалось сохранить раунды на сервере:', r.status);
      }
    } catch (e) {
      console.error('Не удалось сохранить раунды на сервере:', e);
    }
  }
  settingsSave.busy = false;
  settingsSave.waiters.splice(0).forEach(f => f());
}
// Дождаться, пока всё сохранено, — перед переходом на другую страницу.
function flushSettings() {
  return settingsSave.busy ? new Promise(res => settingsSave.waiters.push(res)) : Promise.resolve();
}
async function goTo(url) { await flushSettings(); location.href = url; }
// Вернулись на вкладку — подтянуть раунды, если их поменяли в другой.
// Так устаревшая вкладка показывает свежую расстановку ещё до первого клика.
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState !== 'visible' || settingsSave.busy) return;
  if (typeof window.onSettingsConflict !== 'function') return;
  try {
    const r = await fetch('/api/settings', { cache: 'no-store' });
    if (!r.ok) return;
    const fresh = await r.json();
    const rev = fresh && Number.isInteger(fresh._rev) ? fresh._rev : 0;
    if (rev !== settingsRevSeen && !settingsSave.busy) {
      settingsRevSeen = rev;
      window.onSettingsConflict(fresh, 'refresh');
    }
  } catch (e) { /* нет связи — покажем, что есть */ }
});
// Новая категория банка. Категории общие для всех и лежат у администратора,
// поэтому отдельным запросом, а не вместе с раундами (у ведущего они свои).
function apiAddCategory(name) {
  fetch('/api/categories', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) })
    .catch(e => console.error('Не удалось сохранить категорию на сервере:', e));
}
function freshRound() { return { category: '', size: 30, map: {}, played: {}, history: [], blanks: null }; }
function trackById(bank, id) { return bank.find(t => t.id === id); }
function tracksInCategory(bank, cat) {
  if (!cat) return [];
  return bank.filter(t => (t.categories || []).includes(cat));
}
function roundsContaining(rounds, trackId) {
  const res = [];
  rounds.forEach((r, ri) => { Object.keys(r.map || {}).forEach(n => { if (r.map[n] === trackId) res.push(`Раунд ${ri + 1} №${n}`); }); });
  return res;
}
