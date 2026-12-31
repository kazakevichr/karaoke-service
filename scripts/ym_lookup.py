#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Небольшой мост между server.js и библиотекой yandex-music.

Яндекс.Музыка здесь — основной источник и метаданных, и текста, и самого
аудио: Spotify требует Premium у владельца приложения, а YouTube с серверного
адреса почти ничего не отдаёт.

Использование:
    python3 ym_lookup.py search "<текстовый запрос>"
    python3 ym_lookup.py line "<строка списка как есть>"
    python3 ym_lookup.py lyrics "<исполнитель>" "<название>"
    python3 ym_lookup.py lyrics_id "<id трека>"
    python3 ym_lookup.py lrc "<id трека>"
    python3 ym_lookup.py song_lrc "<исполнитель>" "<название>" "<длина записи, сек>"
    python3 ym_lookup.py song_lyrics "<id трека>" "<исполнитель>" "<название>" ["<строка списка>"]
    python3 ym_lookup.py playlist "<ссылка на плейлист, альбом или трек>"
    python3 ym_lookup.py year "<исполнитель>" "<название>"
    python3 ym_lookup.py download "<текстовый запрос>" "<путь .mp3>"
    python3 ym_lookup.py download_id "<id трека>" "<путь .mp3>"

В stdout печатается ровно одна строка JSON — её и читает server.js. Любая
ошибка тоже возвращается как JSON с полем "error".

Почему не «первый результат поиска». У зарубежных хитов (Britney Spears, Sia,
Jennifer Lopez и т.д.) оригиналов в Яндекс.Музыке нет вовсе — на их месте
каверы, караоке и «tribute»-сборники, и именно они стоят первыми в выдаче.
Брать первый результат — значит записать в банк кавер под чужим именем и с
чужим текстом. Поэтому трек выбирается по совпадению исполнителя и названия,
а каверы и караоке отсеиваются. Если уверенности нет, сами ничего не берём —
отдаём варианты, а выбирает человек.

Токен (YANDEX_MUSIC_TOKEN) нужен для текстов песен: без входа Яндекс текст
не отдаёт.
"""
import sys
import os
import json
import re
import time
import hmac
import hashlib
import base64
import difflib
import urllib.error
import urllib.request
import urllib.parse


def make_client():
    from yandex_music import Client
    token = os.environ.get('YANDEX_MUSIC_TOKEN') or None
    return Client(token).init()


def cover_url(cover_uri, size='400x400'):
    if not cover_uri:
        return ''
    return 'https://' + cover_uri.replace('%%', size)


# ---------------------------------------------------------------------------
# Сравнение названий и исполнителей
# ---------------------------------------------------------------------------
TRANSLIT = {
    'а': 'a', 'б': 'b', 'в': 'v', 'г': 'g', 'д': 'd', 'е': 'e', 'ё': 'e', 'ж': 'zh',
    'з': 'z', 'и': 'i', 'й': 'y', 'к': 'k', 'л': 'l', 'м': 'm', 'н': 'n', 'о': 'o',
    'п': 'p', 'р': 'r', 'с': 's', 'т': 't', 'у': 'u', 'ф': 'f', 'х': 'h', 'ц': 'ts',
    'ч': 'ch', 'ш': 'sh', 'щ': 'sch', 'ъ': '', 'ы': 'y', 'ь': '', 'э': 'e', 'ю': 'yu',
    'я': 'ya',
}


def key(s):
    """Строка для сравнения: транслит кириллицы, только буквы и цифры.
    «Зиверт» и «Zivert», «Макс Корж» и «Max Korzh» дают одно и то же."""
    s = (s or '').lower()
    s = ''.join(TRANSLIT.get(ch, ch) for ch in s)
    s = s.replace('x', 'ks').replace('kh', 'h').replace('w', 'v').replace('y', 'i')
    return re.sub(r'[^a-z0-9]', '', s)


def strip_title(s):
    """Название без хвостов: «(feat. …)», «[Remix]», « - Radio Edit»."""
    s = re.sub(r'\([^)]*\)|\[[^\]]*\]', ' ', s or '')
    s = re.split(r'\s+[-–—]\s+', s)[0]
    s = re.split(r'\b(?:feat|ft)\.?\s', s, flags=re.I)[0]
    return s.strip()


def similar(a, b):
    if not a or not b:
        return 0.0
    if a == b:
        return 1.0
    return difflib.SequenceMatcher(None, a, b).ratio()


# Слова, которые в списках то пишут, то нет: «Пламя» и «ВИА Пламя» — одно.
GROUP_WORDS = {key(w) for w in ('виа', 'группа', 'гр', 'ансамбль', 'певица', 'певец', 'dj', 'the')}
JOIN_WORDS = {key(w) for w in ('и', 'and', 'feat', 'ft', 'vs')}


def words(s):
    """Слова строки в виде для сравнения; «5 минут» и «пять минут» — одно."""
    out = []
    for w in re.findall(r"[^\W_]+(?:['’.][^\W_]+)*", (s or '').lower()):
        k = key(NUMBERS.get(w, w))
        if k:
            out.append(SAME_WORDS.get(k, k))
    return out


NUMBERS = {
    '1': 'один', '2': 'два', '3': 'три', '4': 'четыре', '5': 'пять', '6': 'шесть', '7': 'семь',
    '8': 'восемь', '9': 'девять', '10': 'десять', '12': 'двенадцать', '20': 'двадцать', '100': 'сто',
}
SAME_WORDS = {key('песенка'): key('песня')}


def split_artists(s):
    parts = re.split(r'\s*(?:,|;|&|\+|/|\bfeat\.?|\bft\.?|\bx\b|\bи\b|\band\b|\bvs\.?)\s*', s or '', flags=re.I)
    return [p for p in parts if key(p)]


def name_words(s):
    found = [w for w in words(s) if w not in JOIN_WORDS]
    return [w for w in found if w not in GROUP_WORDS] or found


def same_word(a, b):
    if a == b:
        return True
    if len(a) == 1 or len(b) == 1:  # «Л. Гурченко»
        return a[0] == b[0]
    return len(a) >= 4 and len(b) >= 4 and similar(a, b) >= 0.85


def is_subset(small, big):
    """Все слова одного имени есть в другом (одних инициалов мало)."""
    return (any(len(w) > 2 for w in small)
            and all(any(same_word(w, v) for v in big) for w in small)
            and any(len(w) > 1 and any(len(v) > 1 and same_word(w, v) for v in big) for w in small))


def artist_level(wanted, names):
    """2 — тот же исполнитель, 1 — похоже, но не уверены, 0 — другой.
    «Похоже» — это латиница с лишним словом: «ABBA» и «ABBA Stars», «Sia» и
    «Amy Sia» — чужие записи под знакомым именем, такое подтверждает человек.
    У русских имён лишнее слово — обычно просто имя: «Гурченко»."""
    level = 0
    pairs = [(wanted, n) for n in names] + [(wanted, ' '.join(names))]
    pairs += [(w, n) for w in split_artists(wanted) for n in names]
    for w, n in pairs:
        a, b = name_words(w), name_words(n)
        if not a or not b:
            continue
        if sorted(a) == sorted(b) or similar(''.join(a), ''.join(b)) >= 0.88:
            return 2
        if is_subset(a, b) or is_subset(b, a):
            if re.search('[а-яё]', w.lower()) or re.search('[а-яё]', n.lower()):
                return 2
            level = 1
    return level


def title_similarity(wanted, t):
    want = ''.join(words(strip_title(wanted)))
    return max(similar(want, ''.join(words(x))) for x in (strip_title(t.title), t.version or ''))


def title_level(wanted, t):
    """3 — то же название, 2 — почти то же, 1 — одно внутри другого, 0 — другое."""
    want = ''.join(words(strip_title(wanted)))
    if not want:
        return 0
    have = ''.join(words(strip_title(t.title)))
    # Второе название Яндекс кладёт в «версию»: «Зима» (Потолок ледяной).
    sim = title_similarity(wanted, t)
    if sim == 1.0:
        return 3
    if sim >= 0.85:
        return 2
    if min(len(want), len(have)) >= 5 and (want in have or have in want):
        return 1
    return 0


# Признаки кавера, караоке и минусовки. Ищем в названии, версии, имени
# исполнителя и альбоме — с границы слова, чтобы «Discovery» не стал
# «cover». Если человек сам попросил такое слово — не мешаем.
COVER_MARKS = [
    'tribute', 'трибьют', 'трибут', 'karaoke', 'караоке', 'cover', 'кавер', 'remake', 'instrumental',
    'инструментал', 'минус', 'originally performed', 'made famous', 'in the style of',
    'backing track', 'vocal melody', 'sing like', 'clone', 'performed by',
    'popularized by',
]
# Не кавер, но и не оригинал — берём, только если ничего лучше нет.
VARIANT_MARKS = [
    'remix', 'mix', 'live', 'acoustic', 'акустика', 'edit', 'speed up', 'sped up',
    'slowed', 'nightcore', 'version', 'версия', 'radio', 'extended', 'rework',
]


def has_mark(text, marks, query_lower):
    return any(re.search(r'\b' + re.escape(m), text) and m not in query_lower for m in marks)


def track_text(t):
    album = t.albums[0] if t.albums else None
    return ' '.join([
        t.title or '', t.version or '',
        ' '.join(a.name or '' for a in (t.artists or [])),
        (album.title or '') if album else '',
    ]).lower()


def is_cover(t, query_lower):
    # «Инструментальный ансамбль «Мелодия» в исполнителях — это оркестр, который
    # аккомпанирует певцу, а не минусовка.
    text = re.sub(r'инструментальн\w+\s+(?:ансамбл|оркестр|квартет|трио|групп)\w*', '', track_text(t))
    return has_mark(text, COVER_MARKS, query_lower)


def is_variant(t, query_lower):
    return has_mark(((t.version or '') + ' ' + (t.title or '')).lower(), VARIANT_MARKS, query_lower)


def search_tracks(client, query, limit=20):
    result = client.search(query, type_='track')
    if result and result.tracks and result.tracks.results:
        return result.tracks.results[:limit]
    return []


def has_lyrics(t):
    info = t.lyrics_info
    return bool(info and (info.has_available_text_lyrics or info.has_available_sync_lyrics))


def track_score(t, pos, artist, level_a, level_t, query_lower):
    # Без исполнителя решает порядок Яндекса, то есть известность; готовый
    # текст — плюс только между соседями по выдаче. Иначе вместо Кадышевой
    # «Ой, мороз, мороз» споёт «Бахыт Компот»: у него текст есть, у неё нет.
    score = 100 - pos + level_t * 15 + (has_lyrics(t) and (12 if artist else 1.5))
    # Исполнитель — главный на треке, а не «при участии»: «DAVA feat.
    # Руки Вверх» — уже другая запись.
    names = [a.name for a in (t.artists or []) if a.name]
    if artist and level_a == 2:
        score += 40 if artist_level(artist, names[:1]) == 2 else 0
    if is_variant(t, query_lower):
        score -= 60
    return score


def pick_best(candidates, artist, title):
    """Лучший трек под «исполнитель — название» или None."""
    query_lower = f'{artist} {title}'.lower()
    scored = []
    for pos, t in enumerate(candidates):
        if t.available is False or is_cover(t, query_lower):
            continue
        level_a = artist_level(artist, [a.name for a in (t.artists or []) if a.name]) if artist else 2
        level_t = title_level(title, t)
        if level_a == 2 and level_t:
            scored.append((track_score(t, pos, artist, level_a, level_t, query_lower), t))
    return max(scored, key=lambda x: x[0])[1] if scored else None


def track_meta(t):
    album = t.albums[0] if t.albums else None
    album_id = album.id if album else None
    return {
        'trackId': f'{t.id}:{album_id}' if album_id else str(t.id),
        'title': t.title or '',
        'artist': ', '.join(dict.fromkeys(a.name for a in (t.artists or []) if a.name)),
        'album': album.title if album else '',
        'cover': cover_url(t.cover_uri or (album.cover_uri if album else '')),
        'version': t.version or '',
        'duration': round((t.duration_ms or 0) / 1000),
    }


# ---------------------------------------------------------------------------
# Строка списка -> что искать
# ---------------------------------------------------------------------------
# Списки присылают как попало: «1. «Пять минут» — Людмила Гурченко», «Любэ -
# Конь», «Три белых коня — из к/ф «Чародеи»», «Ой, мороз, мороз». Поэтому
# порядок «исполнитель/название» не угадываем: пробуем оба, а верным считаем
# тот, при котором в Яндексе совпало и то и другое.
QUOTED = r'«[^«»]*(?:«[^«»]*»[^«»]*)*»|"[^"]*"|“[^“”]*”|„[^„“”]*[“”]'
# «из к/ф …» — подсказка, откуда песня, а не исполнитель.
SOURCE = (r'(?:(?:песн\w+|музыка|саундтрек)\s+)?(?:из|к)\s+(?:[кмхт]\s*/\s*[фс]\b|(?:теле|мульт|кино)?(?:фильм|сериал)\w*'
          r'|мультик\w*|мюзикл\w*|сказки\b|спектакл\w*|оперетт\w*|[«"“„])'
          r'|[кмхт]\s*/\s*[фс]\b|(?:мультфильм|кинофильм|фильм|сериал|мюзикл)\s*[«"“„]|OST\b|саундтрек\b')
NO_ARTIST = re.compile(
    r'(?:(?:рус\w*|украинск\w*|цыганск\w*)\s+)?нар(?:одн\w*|\.)(?:\s+песн\w*)?|(?:детск|новогодн|рождественск)\w+\s+песн\w+'
    r'|(?:автор|исполнитель)\s+неизвест\w+|неизвестный\s+исполнитель|разные\s+исполнители|various\s+artists|unknown(?:\s+artist)?',
    re.I)


def plain(s):
    """Без кавычек, лишних пробелов и знаков по краям."""
    s = re.sub(r'[«»"“”„]', ' ', s or '')
    return re.sub(r'\s+', ' ', s).strip(' \t,;:.–—-|')


def split_parts(s):
    """Делит строку по тире, но не внутри кавычек: «Ну, погоди — 2» цело."""
    masked = re.sub(QUOTED, lambda m: '\0' * len(m.group()), s)
    parts, last = [], 0
    for m in re.finditer(r'\s*[—–−|\t]\s*|\s+-+\s*|\s*-+\s+', masked):
        parts.append(s[last:m.start()])
        last = m.end()
    parts.append(s[last:])
    return [p.strip() for p in parts if key(p)]


def parse_line(raw):
    """Строка -> {'pairs': [(исполнитель, название), …], 'hint': …, 'extra': […]}.
    Пары идут от более вероятной; исполнитель '' — в строке его нет."""
    s = (raw or '').replace('\u00a0', ' ').replace('\ufeff', '')
    s = re.sub('[\U0001F000-\U0001FAFF\u2600-\u27BF\uFE0F\u200B-\u200D]', ' ', s)
    s = re.sub(r'\.(?:mp3|m4a|wav|ogg|flac)\s*$', '', s, flags=re.I)
    s = re.sub(r'@\w+|\b(?:https?://)?t\.me/\S+', ' ', s)  # подпись бота в имени файла
    if ' ' not in s.strip():
        s = s.replace('_', ' ')
    s = re.sub(r'^[\s•·*▪◦●■—–-]+', '', s)
    s = re.sub(r'^(?:№\s*)?\d{1,3}\s*[.)\]:](?=\D)|^№\s*\d{1,3}\s|^\d{1,3}\t', '', s)
    s = re.sub(r'\s[\[(]?\d{1,2}:\d{2}[\])]?\s*$', '', s).strip()

    hints, extra = [], []

    def bracket(m):
        inner = m.group(1)
        src = re.match(r'\s*(?:' + SOURCE + ')', inner, flags=re.I)
        if src:
            hints.append(plain(inner[src.end():]))
        elif plain(inner):
            extra.append(plain(inner))
        return ' '
    no_brackets = re.sub(r'[(\[]([^)\]]*)[)\]]', bracket, s)
    parts = []
    for p in split_parts(no_brackets):
        src = re.search(r'(?:^|,\s*|\s)(?:' + SOURCE + ')', p, flags=re.I)
        if src:
            hints.append(plain(p[src.end():]))
            p = p[:src.start()]
        if key(p):
            parts.append(p.strip())
    if len(parts) > 2 and re.fullmatch(r'\d{1,3}', plain(parts[0])):
        parts = parts[1:]
    if len(parts) > 1:
        parts = [p for p in parts if not NO_ARTIST.fullmatch(plain(p))] or parts

    # order — что в строке стоит первым; None — по самой строке не понять.
    pairs, order = [], ('title' if hints and len(parts) == 1 else None)
    if len(parts) > 1:
        a, b = parts[0], ' - '.join(parts[1:])
        straight, swapped = (plain(a), plain(b)), (plain(b), plain(a))
        a_quoted, b_quoted = re.match(QUOTED, a), re.match(QUOTED, b)
        pairs = [swapped, straight] if a_quoted and not b_quoted else [straight, swapped]
        if bool(a_quoted) != bool(b_quoted):
            order = 'title' if a_quoted else 'artist'
    elif parts:
        p = parts[0]
        inner = re.search(QUOTED, p)
        outer = plain(p[:inner.start()] + ' ' + p[inner.end():]) if inner else ''
        if key(outer):  # Людмила Гурченко «Пять минут»
            pairs = [(outer, plain(inner.group()))]
        else:
            pairs = [(e, plain(p)) for e in extra] + [('', plain(p))]
    elif extra or plain(s):
        pairs = [('', extra[0] if extra else plain(s))]
    return {'pairs': pairs, 'order': order, 'first': plain(parts[0]) if len(parts) > 1 else '',
            'hint': ' '.join(h for h in hints if h), 'extra': extra, 'text': plain(' '.join(parts))}


def whole_line_match(text, t):
    """Строка без тире: «Пять минут Людмила Гурченко». Подходит, если она
    целиком складывается из названия и исполнителя трека."""
    line = words(text)
    title = words(strip_title(t.title))
    rest = [w for w in line if w not in title]
    if not title or not rest or not all(w in line for w in title):
        return ''
    names = [a.name for a in (t.artists or []) if a.name]
    known = [w for n in names for w in words(n)]
    return ', '.join(names) if all(any(same_word(w, k) for k in known) for w in rest) and max(map(len, rest)) > 2 else ''


# ---------------------------------------------------------------------------
# Текст песни
# ---------------------------------------------------------------------------
# Раньше текст лежал в «supplement» трека — Яндекс его оттуда убрал, и все
# тексты молча уходили в веб-поиск (отсюда алфавит и рецепты вместо песни).
# Теперь текст отдаётся отдельным запросом с подписью. Подпись проверяется
# вместе с заголовком клиента — берём пару от настольного приложения.
LYRICS_SIGN_KEY = 'kzqU4XhfCaY6B6JTHODeq5'
LYRICS_CLIENT = 'YandexMusicDesktopAppWindows/5.95.0'


def fetch_lyrics(track_id, fmt='TEXT'):
    """Текст записи. fmt='LRC' — со временем каждой строки: «[00:12.34] слова»."""
    token = os.environ.get('YANDEX_MUSIC_TOKEN')
    if not token:
        return ''
    num = str(track_id).split(':')[0]
    last_error = None
    for attempt in range(3):
        ts = int(time.time())
        sign = base64.b64encode(
            hmac.new(LYRICS_SIGN_KEY.encode(), f'{num}{ts}'.encode(), hashlib.sha256).digest()
        ).decode()
        url = f'https://api.music.yandex.net/tracks/{num}/lyrics?' + urllib.parse.urlencode(
            {'format': fmt, 'timeStamp': ts, 'sign': sign})
        req = urllib.request.Request(url, headers={
            'Authorization': 'OAuth ' + token, 'X-Yandex-Music-Client': LYRICS_CLIENT})
        try:
            with urllib.request.urlopen(req, timeout=15) as r:
                info = json.load(r).get('result') or {}
            if not info.get('downloadUrl'):
                return ''
            with urllib.request.urlopen(info['downloadUrl'], timeout=15) as r:
                return r.read().decode('utf-8').strip()
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return ''  # у трека нет текста
            last_error = e
            if e.code == 429:  # «слишком часто» — подождать и повторить
                time.sleep(1.5 * (attempt + 1))
                continue
            break
        except Exception as e:
            last_error = e
            break
    if last_error:
        sys.stderr.write(f'Текст из Яндекс.Музыки не получен: {last_error}\n')
    return ''


# ---------------------------------------------------------------------------
# Режимы
# ---------------------------------------------------------------------------
def do_search(query, limit=8):
    client = make_client()
    q = query.lower()
    found = search_tracks(client, query)
    # Каверы и караоке не прячем (вдруг нужен именно он), но ставим в конец.
    found.sort(key=lambda t: 1 if is_cover(t, q) else 0)
    return {'tracks': [track_meta(t) for t in found[:limit]]}


def do_line(raw):
    """Одна строка списка. status:
      exact  — исполнитель и название совпали, можно брать;
      guess  — исполнителя в строке нет, взяли самую известную запись;
      choose — уверенности нет, выбирает человек (options);
      none   — ничего похожего.
    order — что в строке первым, название или исполнитель: в одном списке
    порядок обычно один, и страница по остальным строкам понимает, какие
    варианты спорной строки показать первыми (side у варианта)."""
    p = parse_line(raw)
    if not p['pairs']:
        return {'status': 'none', 'options': [], 'why': 'empty'}
    client = make_client()
    q = ' '.join([p['text'], p['hint']] + p['extra']).lower()
    has_artist = all(a for a, _ in p['pairs'])
    pool, seen = [], set()

    def collect(query):
        fresh = []
        for t in search_tracks(client, query):
            if t.id not in seen and t.available is not False:
                seen.add(t.id)
                fresh.append(t)
        pool.extend(fresh)

    def best_exact():
        found = []
        for pos, t in enumerate(pool):
            if is_cover(t, q):
                continue
            names = [a.name for a in (t.artists or []) if a.name]
            for artist, title in p['pairs']:
                level_t = title_level(title, t)
                if artist and level_t and artist_level(artist, names) == 2:
                    found.append((track_score(t, pos, artist, 2, level_t, q), t, artist, title))
            if len(p['pairs']) == 1 and not p['pairs'][0][0] and whole_line_match(p['text'], t):
                found.append((track_score(t, pos, '', 0, 3, q), t, '', t.title))
        return max(found, key=lambda x: x[0]) if found else None

    def from_source(t):
        text = words(track_text(t))
        want = [w for w in words(p['hint']) if len(w) > 2]
        return bool(want) and all(any(same_word(w, v) for v in text) for w in want)

    # От самого точного запроса к более широким; нашли точно — дальше не идём.
    title = p['pairs'][0][1]
    queries = [' '.join(x for x in (p['text'], p['hint']) if x)]
    if p['extra']:
        queries.append(' '.join([title] + p['extra']))
    queries += [t for _, t in p['pairs']]
    exact = None
    for query in dict.fromkeys(queries):
        collect(query)
        exact = best_exact()
        if exact:
            break

    chosen, typed, status = None, {'artist': p['pairs'][0][0], 'title': title}, 'choose'
    if exact:
        _, chosen, artist, typed_title = exact
        artist = re.sub(r'^(?:группа|гр\.|певица|певец)\s+', '', artist, flags=re.I)
        typed, status = {'artist': artist, 'title': typed_title}, 'exact'
    elif not has_artist:
        found = [(track_score(t, pos, '', 0, title_level(title, t), q) + (1 if from_source(t) else 0), t)
                 for pos, t in enumerate(pool)
                 if title_level(title, t) >= 2 and not is_cover(t, q) and not is_variant(t, q)]
        if found:
            chosen, status = max(found, key=lambda x: x[0])[1], 'guess'
            typed['artist'] = ''

    def side(title):
        return 'title' if title == p['first'] else 'artist'

    def closeness(pos, t):
        """Насколько трек похож на строку и при каком порядке сторон."""
        names = [a.name for a in (t.artists or []) if a.name]
        near, title = max((title_similarity(tt, t) * 60 + (15 if title_level(tt, t) == 3 else 0)
                           + (artist_level(a, names) * 15 if a else 0), tt) for a, tt in p['pairs'])
        near += (40 if from_source(t) else 0) + (2 if has_lyrics(t) else 0) - (30 if is_variant(t, q) else 0)
        return near - pos * 0.5, title

    def own(t):  # перезапись самого исполнителя — не чужой кавер
        names = [a.name for a in (t.artists or []) if a.name]
        return any(a and artist_level(a, names) == 2 for a, _ in p['pairs'])
    originals = [(*closeness(i, t), t) for i, t in enumerate(pool)
                 if (own(t) or not is_cover(t, q))
                 # песня уже выбрана — «другая версия» это только она же
                 and (chosen is None or (t.id != chosen.id and title_level(typed['title'], t) >= 2))]
    originals.sort(key=lambda x: -x[0])
    # Одну и ту же запись перевыпускают в десятке сборников — показываем раз.
    options, shown = [], set()
    for _, near_title, t in originals:
        m = track_meta(t)
        k = (key(m['artist']), key(strip_title(m['title'])), key(m['version']))
        if k in shown:
            continue
        shown.add(k)
        m['side'] = side(near_title)
        # По шесть на каждый порядок сторон, чтобы ни один не вытеснил другой.
        if sum(o['side'] == m['side'] for o in options) < 6:
            options.append(m)
    out = {'status': status if (chosen or options) else 'none', 'typed': typed, 'options': options,
           'order': p['order'] or (side(typed['title']) if status == 'exact' and p['first'] else None)}
    if chosen:
        out['track'] = track_meta(chosen)
        out['track']['lyrics'] = fetch_lyrics(chosen.id)
    elif not options:
        out['why'] = 'covers' if pool else 'empty'
    else:
        out['why'] = 'artist' if any(title_level(tt, t) >= 2 for _, tt in p['pairs'] for *_, t in originals) else 'similar'
    return out


def do_lyrics(artist, title):
    client = make_client()
    best = pick_best(search_tracks(client, f'{artist} {title}'.strip()), artist, title)
    return {'lyrics': fetch_lyrics(best.id), 'trackId': track_meta(best)['trackId']} if best else {'lyrics': ''}


def same_text(a, b):
    return similar(' '.join(words(a)[:60]), ' '.join(words(b)[:60])) >= 0.8


def do_song_lyrics(track_id, artist, title, line=''):
    """Текст песни, даже если у самой записи его нет: own — свой, иначе
    variants — тексты других записей с тем же названием. Название совпадает
    и у разных песен («Зима»), поэтому чей текст верный, решает страница:
    сверяет каждый со звуком. Каверы и караоке здесь годятся — слова те же."""
    if track_id:
        own = fetch_lyrics(track_id)
        if own:
            return {'own': own}
    client = make_client()
    p = parse_line(line)
    num = str(track_id).split(':')[0]
    found, seen = [], {num}
    # Подсказка из строки списка (первая строчка, фильм) точнее названия.
    clue = ' '.join([p['hint']] + p['extra']).strip()
    queries = ([f'{strip_title(title)} {clue}'] if clue else []) + [f'{title} {artist}'.strip(), strip_title(title)]
    for q in dict.fromkeys(queries):
        for t in search_tracks(client, q):
            if str(t.id) not in seen and has_lyrics(t) and title_level(title, t) == 3:
                seen.add(str(t.id))
                found.append(t)
    found.sort(key=lambda t: 0 if artist and artist_level(artist, [a.name for a in (t.artists or []) if a.name]) == 2 else 1)
    variants = []
    for t in found[:8]:
        text = fetch_lyrics(t.id)
        if text and not any(same_text(text, v['lyrics']) for v in variants):
            variants.append({'lyrics': text, 'artist': track_meta(t)['artist']})
        if len(variants) == 5:
            break
    return {'variants': variants}


def do_song_lrc(artist, title, duration):
    """Готовая разметка по строкам для записи, которая уже лежит в банке: своего
    id Яндекса у неё нет, поэтому та же ли это запись, судим по длине."""
    client = make_client()
    need = float(duration or 0)
    seen, found = set(), []
    for q in dict.fromkeys([f'{title} {artist}'.strip(), strip_title(title)]):
        for t in search_tracks(client, q):
            info = t.lyrics_info
            if str(t.id) in seen or not (info and info.has_available_sync_lyrics) or title_level(title, t) < 3:
                continue
            seen.add(str(t.id))
            diff = abs((t.duration_ms or 0) / 1000 - need)
            same = artist_level(artist, [a.name for a in (t.artists or []) if a.name]) if artist else 1
            if diff <= 3 and same:
                found.append((diff, t))
    found.sort(key=lambda x: x[0])
    for diff, t in found[:3]:
        lrc = fetch_lyrics(t.id, 'LRC')
        if lrc:
            return {'lrc': lrc, 'diff': round(diff, 2), 'trackId': track_meta(t)['trackId']}
    return {'lrc': ''}


def parse_link(url):
    """Ссылка Яндекс.Музыки -> ('track', id) | ('album', id) | ('user', логин,
    номер) | ('playlist', код). Не она — None."""
    m = re.match(r'https?://music\.yandex\.[a-z.]+/([^?#]*)', (url or '').strip(), flags=re.I)
    path = urllib.parse.unquote(m.group(1)) if m else ''
    for kind, pattern in (('track', r'(?:album/\d+/)?track/(\d+)'), ('album', r'album/(\d+)'),
                          ('user', r'users/([^/]+)/playlists/(\d+)'), ('playlist', r'playlists/([\w.-]+)')):
        found = re.match(pattern + r'/?$', path)
        if found:
            return (kind, *found.groups())
    return None


def do_playlist(url):
    link = parse_link(url)
    if not link:
        return {'error': 'не похоже на ссылку Яндекс.Музыки на плейлист, альбом или песню'}
    client = make_client()
    kind, title = link[0], ''
    try:
        if kind == 'track':
            tracks = client.tracks([link[1]])
        elif kind == 'album':
            album = client.albums_with_tracks(link[1])
            title, tracks = album.title, [t for volume in (album.volumes or []) for t in volume]
        else:
            p = client.users_playlists(link[2], link[1]) if kind == 'user' else client.playlist(link[1])
            p = p[0] if isinstance(p, list) else p
            title, short = p.title, p.tracks or []
            tracks = [t.track for t in short if t.track]
            missing = [t.track_id for t in short if not t.track]
            if missing:
                tracks += client.tracks(missing)
    except Exception as e:
        sys.stderr.write(f'{e}\n')
        return {'error': 'не открывается — проверьте, что плейлист открыт для всех'}
    tracks = [t for t in tracks if t and t.available is not False]
    if not tracks:
        return {'error': 'там нет песен, которые можно скачать'}
    return {'title': title or '', 'tracks': [track_meta(t) for t in tracks]}


def do_year(artist, title):
    """Год песни — самый ранний среди её записей у этого исполнителя: старые
    песни перевыпускают в сборниках, и год одной записи бывает поздним."""
    client = make_client()
    years = []
    for t in search_tracks(client, f'{artist} {title}'.strip()):
        if title_level(title, t) == 3 and artist_level(artist, [a.name for a in (t.artists or []) if a.name]) == 2:
            for album in t.albums or []:
                years += [y for y in (getattr(album, 'original_release_year', None), album.year) if y and y > 1930]
    return {'year': min(years) if years else None}


def do_download_track(t, out_path):
    try:
        # Яндекс сам отдаёт готовый mp3 нужного битрейта — перекодировать не нужно.
        t.download(out_path, codec='mp3', bitrate_in_kbps=192)
    except Exception as first:
        # 192 кбит/с есть не у всех треков — берём лучший mp3, какой есть.
        try:
            infos = [i for i in (t.get_download_info() or []) if i.codec == 'mp3']
            # 30-секундный отрывок вместо песни — не скачивание, а брак.
            if infos and all(getattr(i, 'preview', False) for i in infos):
                return {'error': 'Яндекс.Музыка отдаёт только 30-секундный отрывок — проверьте токен YANDEX_MUSIC_TOKEN'}
            infos = [i for i in infos if not getattr(i, 'preview', False)]
            if not infos:
                raise first
            max(infos, key=lambda i: i.bitrate_in_kbps or 0).download(out_path)
        except Exception as e:
            return {'error': f'Не удалось скачать через Яндекс.Музыку: {e}'}
    if not os.path.exists(out_path) or os.path.getsize(out_path) == 0:
        return {'error': 'Яндекс.Музыка не отдала файл (пустой ответ)'}
    return dict(track_meta(t), ok=True)


def do_download_id(track_id, out_path):
    client = make_client()
    tracks = client.tracks([track_id])
    if not tracks:
        return {'error': 'Трек не найден в Яндекс.Музыке'}
    return do_download_track(tracks[0], out_path)


def do_download(query, out_path):
    """Старый путь «по строке запроса»: первый результат, но не кавер."""
    client = make_client()
    found = search_tracks(client, query)
    q = query.lower()
    originals = [t for t in found if not is_cover(t, q)]
    if not originals:
        return {'error': 'В Яндекс.Музыке нет оригинала — только каверы' if found else 'Трек не найден в Яндекс.Музыке'}
    return do_download_track(originals[0], out_path)


def main():
    args = sys.argv[1:]
    if len(args) < 2:
        print(json.dumps({'error': 'Использование: ym_lookup.py <режим> <аргументы>'}, ensure_ascii=False))
        sys.exit(1)
    mode = args[0]
    try:
        if mode == 'search':
            out = do_search(args[1])
        elif mode == 'line':
            out = do_line(args[1])
        elif mode == 'lyrics':
            # Старый вызов одной строкой, без исполнителя, тоже понимаем.
            out = do_lyrics(args[1], args[2]) if len(args) > 2 else do_lyrics('', args[1])
        elif mode == 'lyrics_id':
            out = {'lyrics': fetch_lyrics(args[1])}
        elif mode == 'lrc':
            out = {'lrc': fetch_lyrics(args[1], 'LRC')}
        elif mode == 'song_lrc':
            out = do_song_lrc(*(args[1:4] + [''] * 3)[:3])
        elif mode == 'song_lyrics':
            out = do_song_lyrics(*(args[1:5] + [''] * 4)[:4])
        elif mode == 'playlist':
            out = do_playlist(args[1])
        elif mode == 'year':
            out = do_year(args[1], args[2] if len(args) > 2 else '')
        elif mode == 'download':
            out = do_download(args[1], args[2]) if len(args) > 2 else {'error': 'Нужен путь для сохранения'}
        elif mode == 'download_id':
            out = do_download_id(args[1], args[2]) if len(args) > 2 else {'error': 'Нужен путь для сохранения'}
        else:
            out = {'error': f'Неизвестный режим: {mode}'}
        print(json.dumps(out, ensure_ascii=False))
    except Exception as e:
        print(json.dumps({'error': str(e)}, ensure_ascii=False))
        sys.exit(1)


if __name__ == '__main__':
    main()
