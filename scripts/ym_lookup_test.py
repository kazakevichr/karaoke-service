#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Проверки разбора списков и сравнения записей — без сети и библиотек:
    python3 scripts/ym_lookup_test.py
Строки — из настоящих списков, на которых массовая загрузка спотыкалась."""
import os
import sys
import unittest
from types import SimpleNamespace as NS

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ym_lookup as ym


def track(artists, title, version='', album='', text=True):
    return NS(title=title, version=version, artists=[NS(name=a) for a in artists],
              albums=[NS(title=album)], lyrics_info=NS(has_available_text_lyrics=text, has_available_sync_lyrics=False))


class ParseLink(unittest.TestCase):
    def test_links(self):
        for url, want in {
            'https://music.yandex.ru/playlists/ed.45a892cb-6784-4b6d-a5ec-bab9aaec9424?utm_source=web': ('playlist', 'ed.45a892cb-6784-4b6d-a5ec-bab9aaec9424'),
            'https://music.yandex.ru/users/some.name@yandex.ru/playlists/3': ('user', 'some.name@yandex.ru', '3'),
            'https://music.yandex.com/album/3952987/track/123': ('track', '123'),
            'https://music.yandex.kz/album/3952987/': ('album', '3952987'),
            'https://music.yandex.ru/artist/41075': None,
            'https://example.com/playlists/1': None,
        }.items():
            self.assertEqual(ym.parse_link(url), want, url)


class ParseLine(unittest.TestCase):
    def check(self, line, first_pair, hint='', order='any'):
        p = ym.parse_line(line)
        self.assertEqual(p['pairs'][0], first_pair, line)
        self.assertEqual(p['hint'], hint, line)
        if order != 'any':
            self.assertEqual(p['order'], order, line)

    def test_title_first(self):
        self.check('2. «Пять минут» — Людмила Гурченко', ('Людмила Гурченко', 'Пять минут'), order='title')

    def test_both_quoted_tries_both_orders(self):
        pairs = ym.parse_line('6. «Снег кружится» — «Пламя»')['pairs']
        self.assertIn(('Пламя', 'Снег кружится'), pairs)
        self.assertIn(('Снег кружится', 'Пламя'), pairs)

    def test_source_is_not_artist(self):
        self.check('3. «Расскажи, Снегурочка» — из м/ф «Ну, погоди!»', ('', 'Расскажи, Снегурочка'), 'Ну, погоди!', 'title')
        self.check('«Чунга-чанга» (из м/ф «Катерок»)', ('', 'Чунга-чанга'), 'Катерок')
        self.check('Прекрасное далёко — из фильма «Гостья из будущего»', ('', 'Прекрасное далёко'), 'Гостья из будущего')

    def test_plain_lines(self):
        self.check('Любэ - Конь', ('Любэ', 'Конь'))
        self.check('Любэ- Конь', ('Любэ', 'Конь'))
        self.check('Любэ — Конь 3:35', ('Любэ', 'Конь'))
        self.check('14. «Ой, мороз, мороз»', ('', 'Ой, мороз, мороз'))
        self.check('Людмила Гурченко «Пять минут»', ('Людмила Гурченко', 'Пять минут'))
        self.check('Катюша — народная', ('', 'Катюша'))

    def test_numbers_in_names_survive(self):
        self.check('5 минут', ('', '5 минут'))
        self.check('3. 5 минут — Жанна Фриске', ('5 минут', 'Жанна Фриске'))
        self.check('Би-2 - Полковнику никто не пишет', ('Би-2', 'Полковнику никто не пишет'))
        self.check('7Б - Молодые ветра', ('7Б', 'Молодые ветра'))

    def test_file_names(self):
        self.check('Любэ_-_Конь.mp3', ('Любэ', 'Конь'))
        self.check('ABBA - Happy New Year (@SomeMusicBot).mp3', ('ABBA', 'Happy New Year'))

    def test_extra_in_brackets(self):
        p = ym.parse_line('13. «Зима» («У леса на опушке…») — «Самоцветы»')
        self.assertIn(('Самоцветы', 'Зима'), p['pairs'])
        self.assertEqual(p['extra'], ['У леса на опушке…'])


class Compare(unittest.TestCase):
    def test_artist(self):
        same = [('Пламя', 'ВИА Пламя'), ('Зиверт', 'Zivert'), ('Гурченко', 'Людмила Гурченко'),
                ('Л. Гурченко', 'Людмила Гурченко'), ('Лазарев Сергей', 'Сергей Лазарев'),
                ('Rauf и Faik', 'Rauf & Faik'), ('Тату', 't.A.T.u.'), ('Wham', 'Wham!')]
        for a, b in same:
            self.assertEqual(ym.artist_level(a, [b]), 2, (a, b))
        for a, b in [('ABBA', 'ABBA Stars'), ('Sia', 'Amy Sia'), ('Queen', 'Queen Band')]:
            self.assertEqual(ym.artist_level(a, [b]), 1, (a, b))
        for a, b in [('Мираж', 'Инна Маликова & Новые Самоцветы'), ('Boney M', 'Boney James'), ('Мари', 'Марина')]:
            self.assertEqual(ym.artist_level(a, [b]), 0, (a, b))

    def test_title(self):
        self.assertEqual(ym.title_level('5 минут', track(['А'], 'Пять минут')), 3)
        self.assertEqual(ym.title_level('Песенка о снежинке', track(['А'], 'Песня о снежинке')), 3)
        self.assertEqual(ym.title_level('Потолок ледяной', track(['Эдуард Хиль'], 'Зима', 'Потолок ледяной')), 3)
        self.assertEqual(ym.title_level('Белый снег', track(['А'], 'Снилось мне')), 0)

    def test_cover(self):
        self.assertFalse(ym.is_cover(track(['Клара Румянова', 'Инструментальный ансамбль «Мелодия»'], 'Песня Деда Мороза'), ''))
        self.assertTrue(ym.is_cover(track(['Руки Вверх!'], 'Крошка моя', 'Instrumental'), ''))
        self.assertTrue(ym.is_cover(track(['Karaoke'], 'Toxic', '', 'The Karaoke Channel'), 'britney spears toxic'))

    def test_famous_beats_lyrics(self):
        known = ym.track_score(track(['Надежда Кадышева'], 'Ой, мороз, мороз', text=False), 0, '', 0, 3, '')
        # На сервере, с ключом Яндекса, он в выдаче четвёртый.
        punk = ym.track_score(track(['Бахыт Компот'], 'Ой, мороз, мороз'), 3, '', 0, 3, '')
        self.assertGreater(known, punk)


if __name__ == '__main__':
    unittest.main()
