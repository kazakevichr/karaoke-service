#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Небольшой мост между server.js и библиотекой yandex-music.

Яндекс.Музыка здесь — основной источник и метаданных, и текста, и самого
аудио: Spotify требует Premium у владельца приложения, а YouTube с серверного
адреса почти ничего не отдаёт.

Использование:
    python3 ym_lookup.py search "<текстовый запрос>"
    python3 ym_lookup.py match "<исполнитель>" "<название>"
    python3 ym_lookup.py lyrics "<исполнитель>" "<название>"
    python3 ym_lookup.py lyrics_id "<id трека>"
    python3 ym_lookup.py download "<текстовый запрос>" "<путь .mp3>"
    python3 ym_lookup.py download_id "<id трека>" "<путь .mp3>"

В stdout печатается ровно одна строка JSON — её и читает server.js. Любая
ошибка тоже возвращается как JSON с полем "error".

Почему не «первый результат поиска». У зарубежных хитов (Britney Spears, Sia,
Jennifer Lopez и т.д.) оригиналов в Яндекс.Музыке нет вовсе — на их месте
каверы, караоке и «tribute»-сборники, и именно они стоят первыми в выдаче.
Брать первый результат — значит записать в банк кавер под чужим именем и с
чужим текстом. Поэтому трек выбирается по совпадению исполнителя и названия,
а каверы и караоке отсеиваются; если подходящего нет — честное «не нашли».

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


def split_artists(s):
    parts = re.split(r'\s*(?:,|&|\+|/|\bfeat\.?|\bft\.?|\bx\b|\bи\b|\band\b|\bvs\.?)\s*', s or '', flags=re.I)
    return [p for p in (key(p) for p in parts) if p]


def artist_matches(wanted, names):
    """Хотя бы один из названных исполнителей есть у трека."""
    want = split_artists(wanted)
    if not want:
        return True
    have = [key(n) for n in names if n]
    whole = key(', '.join(names))
    for w in want:
        for h in have + [whole]:
            if similar(w, h) >= 0.82 or (len(w) >= 4 and (w in h or h in w)):
                return True
    return False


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
    return has_mark(track_text(t), COVER_MARKS, query_lower)


def is_variant(t, query_lower):
    return has_mark(((t.version or '') + ' ' + (t.title or '')).lower(), VARIANT_MARKS, query_lower)


def search_tracks(client, query, limit=20):
    result = client.search(query, type_='track')
    if result and result.tracks and result.tracks.results:
        return result.tracks.results[:limit]
    return []


def pick_best(candidates, artist, title):
    """Лучший трек под «исполнитель — название» или None."""
    query_lower = f'{artist} {title}'.lower()
    want_title = key(strip_title(title))
    scored = []
    for pos, t in enumerate(candidates):
        if t.available is False:
            continue
        if is_cover(t, query_lower):
            continue
        names = [a.name for a in (t.artists or []) if a.name]
        if artist and not artist_matches(artist, names):
            continue
        have_title = key(strip_title(t.title))
        sim = similar(want_title, have_title)
        if want_title and not (sim >= 0.85 or (len(want_title) >= 5 and (want_title in have_title or have_title in want_title))):
            continue
        score = 100 - pos
        if sim == 1.0:
            score += 30
        # Исполнитель — главный на треке, а не «при участии»: «DAVA feat.
        # Руки Вверх» — уже другая запись.
        if artist and names and artist_matches(artist, names[:1]):
            score += 40
        if is_variant(t, query_lower):
            score -= 60
        scored.append((score, t))
    if not scored:
        return None
    scored.sort(key=lambda x: -x[0])
    return scored[0][1]


def track_meta(t):
    album = t.albums[0] if t.albums else None
    album_id = album.id if album else None
    return {
        'trackId': f'{t.id}:{album_id}' if album_id else str(t.id),
        'title': t.title or '',
        'artist': ', '.join(a.name for a in (t.artists or []) if a.name),
        'album': album.title if album else '',
        'cover': cover_url(t.cover_uri or (album.cover_uri if album else '')),
    }


# ---------------------------------------------------------------------------
# Текст песни
# ---------------------------------------------------------------------------
# Раньше текст лежал в «supplement» трека — Яндекс его оттуда убрал, и все
# тексты молча уходили в веб-поиск (отсюда алфавит и рецепты вместо песни).
# Теперь текст отдаётся отдельным запросом с подписью. Подпись проверяется
# вместе с заголовком клиента — берём пару от настольного приложения.
LYRICS_SIGN_KEY = 'kzqU4XhfCaY6B6JTHODeq5'
LYRICS_CLIENT = 'YandexMusicDesktopAppWindows/5.95.0'


def fetch_lyrics(track_id):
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
            {'format': 'TEXT', 'timeStamp': ts, 'sign': sign})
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


def do_match(artist, title, with_lyrics=True):
    client = make_client()
    candidates = search_tracks(client, f'{artist} {title}'.strip())
    best = pick_best(candidates, artist, title)
    if not best:
        q = f'{artist} {title}'.lower()
        covers_only = any(is_cover(t, q) for t in candidates)
        return {
            'error': ('в Яндекс.Музыке нет оригинала — только каверы и караоке-версии'
                      if covers_only else 'трек этого исполнителя не найден в Яндекс.Музыке'),
            'notFound': True,
            'coversOnly': covers_only,
        }
    out = track_meta(best)
    if with_lyrics:
        out['lyrics'] = fetch_lyrics(best.id)
    return {'track': out}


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
        elif mode == 'match':
            out = do_match(args[1], args[2] if len(args) > 2 else '')
        elif mode == 'lyrics':
            # lyrics "<исполнитель>" "<название>" — текст того же трека, что
            # выбрал бы match. Старый вызов одной строкой тоже понимаем.
            m = do_match(args[1], args[2]) if len(args) > 2 else do_match('', args[1])
            out = {'lyrics': m['track'].get('lyrics', ''), 'trackId': m['track']['trackId']} if 'track' in m else {'lyrics': ''}
        elif mode == 'lyrics_id':
            out = {'lyrics': fetch_lyrics(args[1])}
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
