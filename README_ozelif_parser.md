# Парсер для ozelifkoja.ru

Файлы:
- `ozelif_parser.py` — основной парсер
- `output_ozelif/ozelif_summary.json` — общий JSON
- `output_ozelif/pages.csv` — страницы
- `output_ozelif/products.csv` — найденные товары/карточки
- `output_ozelif/contacts.json` — телефоны, email, соцсети

## Установка
```bash
pip install requests beautifulsoup4 lxml
```

## Запуск
```bash
npm run crawl:site
```

## Параметры
```bash
npm run crawl:site -- --max-pages 60 --delay 0.5 --output-dir my_output
```

Если нужен конкретный интерпретатор Python:

```bash
PYTHON=/usr/bin/python3 npm run crawl:site
```

## Что важно
Это парсер публичного сайта. Он не обходит авторизацию и не ломает защиту.
Так как сайт сделан на Tilda, часть карточек может подгружаться через JS. Поэтому скрипт:
1. парсит HTML,
2. ищет ссылки и категории,
3. пытается достать карточки из встроенных JSON/JS-кусков.

Парсер не встроен в рантайм бота и не запускается на каждый пользовательский вопрос. Его лучше использовать как ручной или cron-based фоновый сборщик.
