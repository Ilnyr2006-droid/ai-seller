#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Парсер публичного сайта https://ozelifkoja.ru/ (Tilda)

Что собирает:
- все внутренние страницы в пределах домена
- title, description, h1, h2, текст страницы
- телефоны, email, соцсети/мессенджеры
- категории каталога
- попытку вытащить карточки/товары из HTML и встроенных JS-данных Tilda
- результаты в JSON и CSV

Запуск:
    python ozelif_parser.py
или
    python ozelif_parser.py --max-pages 60 --delay 0.5
"""

from __future__ import annotations

import argparse
import csv
import json
import re
import sys
import time
from collections import deque
from dataclasses import dataclass, asdict
from pathlib import Path
from typing import Any, Iterable
from urllib.parse import urljoin, urlparse, urldefrag

import requests
from bs4 import BeautifulSoup

BASE_URL = "https://ozelifkoja.ru/"
DOMAIN = "ozelifkoja.ru"
USER_AGENT = "Mozilla/5.0 (compatible; OzelifParser/1.0)"
DEFAULT_START_PATHS = [
    "/",
    "/contacts",
    "/odejnayakozha",
    "/zamsha",
    "/obuvnaya",
    "/galantereynaya",
    "/furnitura",
    "/delivery",
    "/about",
]


@dataclass
class PageRecord:
    url: str
    status_code: int
    title: str
    description: str
    h1: str
    h2: list[str]
    phones: list[str]
    emails: list[str]
    socials: list[str]
    category_links: list[str]
    candidate_product_links: list[str]
    text: str


def normalize_url(url: str) -> str:
    if not re.match(r"^https?://", url, flags=re.I):
        url = urljoin(BASE_URL, url)
    url, _ = urldefrag(url)
    return url.rstrip("/") if url.rstrip("/") else url


def is_internal(url: str) -> bool:
    parsed = urlparse(url)
    return parsed.netloc in ("", DOMAIN, f"www.{DOMAIN}")


def clean_text(text: str) -> str:
    return re.sub(r"\s+", " ", text or "").strip()


def extract_phones(text: str) -> list[str]:
    pattern = re.compile(r"(?:\+7|8)[\s\-()]*(?:\d[\s\-()]*){10,12}")
    phones = []
    for m in pattern.findall(text):
        phone = clean_text(m)
        if phone not in phones:
            phones.append(phone)
    return phones


def extract_emails(text: str) -> list[str]:
    pattern = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
    emails = []
    for m in pattern.findall(text):
        if m not in emails:
            emails.append(m)
    return emails


def unique(seq: Iterable[Any]) -> list[Any]:
    out = []
    seen = set()
    for item in seq:
        key = json.dumps(item, ensure_ascii=False, sort_keys=True) if isinstance(item, (dict, list)) else str(item)
        if key not in seen:
            seen.add(key)
            out.append(item)
    return out


class OzelifParser:
    def __init__(self, max_pages: int = 50, delay: float = 0.4, timeout: int = 20):
        self.max_pages = max_pages
        self.delay = delay
        self.timeout = timeout
        self.session = requests.Session()
        self.session.headers.update({"User-Agent": USER_AGENT})
        self.pages: list[PageRecord] = []
        self.raw_products: list[dict] = []

    def fetch(self, url: str) -> requests.Response:
        return self.session.get(url, timeout=self.timeout, allow_redirects=True)

    def extract_socials(self, soup: BeautifulSoup) -> list[str]:
        socials = []
        for a in soup.select("a[href]"):
            href = a.get("href", "").strip()
            if any(x in href for x in ("t.me", "telegram.me", "wa.me", "api.whatsapp.com", "vk.com", "instagram.com")):
                if href not in socials:
                    socials.append(href)
        return socials

    def extract_internal_links(self, soup: BeautifulSoup, current_url: str) -> list[str]:
        links = []
        for a in soup.select("a[href]"):
            href = a.get("href", "").strip()
            if not href or href.startswith(("javascript:", "mailto:", "tel:", "#")):
                continue
            abs_url = normalize_url(urljoin(current_url, href))
            if is_internal(abs_url):
                links.append(abs_url)
        return unique(links)

    def extract_category_links(self, soup: BeautifulSoup, current_url: str) -> list[str]:
        candidates = []
        keywords = (
            "одеж", "дубл", "замш", "обув", "галантер", "фурнит",
            "novinki", "sale", "rasprod", "каталог"
        )
        for a in soup.select("a[href]"):
            text = clean_text(a.get_text(" ", strip=True)).lower()
            href = a.get("href", "").strip().lower()
            if any(k in text for k in keywords) or any(k in href for k in keywords):
                abs_url = normalize_url(urljoin(current_url, href))
                if is_internal(abs_url):
                    candidates.append(abs_url)
        return unique(candidates)

    def extract_candidate_product_links(self, soup: BeautifulSoup, current_url: str) -> list[str]:
        candidates = []
        for a in soup.select("a[href]"):
            href = a.get("href", "").strip()
            text = clean_text(a.get_text(" ", strip=True))
            classes = " ".join(a.get("class", []))
            joined = f"{href} {text} {classes}".lower()
            if any(k in joined for k in ("product", "товар", "buy now", "купить", "card", "shop")):
                abs_url = normalize_url(urljoin(current_url, href))
                if is_internal(abs_url):
                    candidates.append(abs_url)
        return unique(candidates)

    def extract_text(self, soup: BeautifulSoup) -> str:
        for tag in soup.select("script, style, noscript, svg"):
            tag.decompose()
        root = soup.select_one("#allrecords") or soup.select_one("main") or soup.body or soup
        text = clean_text(root.get_text(" ", strip=True))
        return text

    def extract_meta(self, soup: BeautifulSoup) -> tuple[str, str, str, list[str]]:
        title = clean_text(soup.title.get_text(strip=True)) if soup.title else ""
        desc_tag = soup.select_one('meta[name="description"]')
        description = clean_text(desc_tag.get("content", "")) if desc_tag else ""
        h1 = clean_text(soup.select_one("h1").get_text(" ", strip=True)) if soup.select_one("h1") else ""
        h2 = [clean_text(h.get_text(" ", strip=True)) for h in soup.select("h2")]
        h2 = [x for x in h2 if x]
        return title, description, h1, unique(h2)

    def try_extract_products_from_html(self, soup: BeautifulSoup, current_url: str) -> list[dict]:
        products = []

        selectors = [
            "[data-product-gen-uid]",
            "[data-product-lid]",
            ".js-product",
            ".t-store__card",
            ".t-store__prod-snippet",
            ".t-card",
            ".t776__col",
            ".t-storegrid__card",
        ]

        seen = set()
        for selector in selectors:
            for node in soup.select(selector):
                text = clean_text(node.get_text(" ", strip=True))
                if len(text) < 3:
                    continue

                name = ""
                for s in (
                    ".js-product-name",
                    ".t-store__card__title",
                    ".t-name",
                    "h3",
                    "h4",
                    "strong",
                ):
                    el = node.select_one(s)
                    if el:
                        name = clean_text(el.get_text(" ", strip=True))
                        if name:
                            break

                price = ""
                price_match = re.search(r"(\d[\d\s]{1,12})(?:руб|₽)", text, flags=re.I)
                if price_match:
                    price = clean_text(price_match.group(0))

                img = ""
                img_tag = node.select_one("img")
                if img_tag and img_tag.get("src"):
                    img = urljoin(current_url, img_tag.get("src"))

                href = ""
                a = node.select_one("a[href]")
                if a:
                    href = normalize_url(urljoin(current_url, a.get("href", "")))

                item = {
                    "source_url": current_url,
                    "name": name or text[:120],
                    "price": price,
                    "image": img,
                    "link": href,
                    "raw_text": text[:500],
                }

                key = json.dumps(item, ensure_ascii=False, sort_keys=True)
                if key not in seen:
                    seen.add(key)
                    products.append(item)
        return products

    def try_extract_products_from_scripts(self, html: str, current_url: str) -> list[dict]:
        products = []

        # Пытаемся найти JSON-подобные куски Tilda с name/title/price/picture/img
        patterns = [
            r'\{[^{}]{0,1200}"title"\s*:\s*"[^"]+"[^{}]{0,2000}\}',
            r'\{[^{}]{0,1200}"name"\s*:\s*"[^"]+"[^{}]{0,2000}\}',
        ]

        seen = set()
        for pattern in patterns:
            for match in re.finditer(pattern, html, flags=re.S):
                chunk = match.group(0)

                # грубая нормализация экранирования
                safe = chunk.replace("\\/", "/")
                try:
                    obj = json.loads(safe)
                except Exception:
                    continue

                name = obj.get("title") or obj.get("name") or ""
                if not name:
                    continue

                price = ""
                for key in ("price", "amount", "salePrice", "actualPrice"):
                    if key in obj and obj[key] not in (None, ""):
                        price = str(obj[key])
                        break

                image = ""
                for key in ("img", "image", "picture", "photo"):
                    if key in obj and obj[key]:
                        image = urljoin(current_url, str(obj[key]))
                        break

                link = ""
                for key in ("url", "link", "href"):
                    if key in obj and obj[key]:
                        link = normalize_url(urljoin(current_url, str(obj[key])))
                        break

                item = {
                    "source_url": current_url,
                    "name": clean_text(str(name)),
                    "price": clean_text(price),
                    "image": image,
                    "link": link,
                    "raw_text": "",
                }
                key = json.dumps(item, ensure_ascii=False, sort_keys=True)
                if key not in seen:
                    seen.add(key)
                    products.append(item)

        return products

    def parse_page(self, url: str) -> tuple[PageRecord, list[str], list[dict]]:
        response = self.fetch(url)
        response.encoding = response.encoding or "utf-8"
        html = response.text

        soup = BeautifulSoup(html, "lxml")
        title, description, h1, h2 = self.extract_meta(soup)
        text = self.extract_text(soup)
        phones = extract_phones(text)
        emails = extract_emails(text)
        socials = self.extract_socials(soup)
        links = self.extract_internal_links(soup, response.url)
        category_links = self.extract_category_links(soup, response.url)
        candidate_product_links = self.extract_candidate_product_links(soup, response.url)

        page = PageRecord(
            url=response.url.rstrip("/"),
            status_code=response.status_code,
            title=title,
            description=description,
            h1=h1,
            h2=h2,
            phones=phones,
            emails=emails,
            socials=socials,
            category_links=category_links,
            candidate_product_links=candidate_product_links,
            text=text[:20000],
        )

        products = self.try_extract_products_from_html(soup, response.url)
        script_products = self.try_extract_products_from_scripts(html, response.url)
        products = unique(products + script_products)

        return page, links, products

    def crawl(self, start_urls: list[str]) -> None:
        queue = deque(unique([normalize_url(u) for u in start_urls]))
        visited = set()

        while queue and len(visited) < self.max_pages:
            url = queue.popleft()
            if url in visited:
                continue
            if not is_internal(url):
                continue

            try:
                page, links, products = self.parse_page(url)
                self.pages.append(page)
                self.raw_products.extend(products)
                visited.add(url)
                print(f"[OK] {page.status_code} {page.url} | title={page.title[:60]}")
            except requests.RequestException as e:
                visited.add(url)
                print(f"[ERR] {url} -> {e}")
                continue
            except Exception as e:
                visited.add(url)
                print(f"[ERR] {url} -> {e}")
                continue

            for link in links:
                if link not in visited and len(visited) + len(queue) < self.max_pages * 3:
                    queue.append(link)

            time.sleep(self.delay)

    def build_summary(self) -> dict[str, Any]:
        pages = [asdict(p) for p in self.pages]
        all_phones = unique([p for page in self.pages for p in page.phones])
        all_emails = unique([e for page in self.pages for e in page.emails])
        all_socials = unique([s for page in self.pages for s in page.socials])
        all_categories = unique([c for page in self.pages for c in page.category_links])

        products = unique(self.raw_products)
        products = [p for p in products if p.get("name")]

        return {
            "site": BASE_URL,
            "pages_count": len(self.pages),
            "products_found": len(products),
            "phones": all_phones,
            "emails": all_emails,
            "socials": all_socials,
            "categories": all_categories,
            "pages": pages,
            "products": products,
        }

    def save(self, output_dir: str = "output_ozelif") -> Path:
        out = Path(output_dir)
        out.mkdir(parents=True, exist_ok=True)

        summary = self.build_summary()

        (out / "ozelif_summary.json").write_text(
            json.dumps(summary, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )

        # CSV по страницам
        with (out / "pages.csv").open("w", newline="", encoding="utf-8") as f:
            writer = csv.writer(f, delimiter=";")
            writer.writerow([
                "url", "status_code", "title", "description", "h1",
                "h2", "phones", "emails", "socials",
                "category_links", "candidate_product_links", "text"
            ])
            for p in self.pages:
                writer.writerow([
                    p.url,
                    p.status_code,
                    p.title,
                    p.description,
                    p.h1,
                    " | ".join(p.h2),
                    " | ".join(p.phones),
                    " | ".join(p.emails),
                    " | ".join(p.socials),
                    " | ".join(p.category_links),
                    " | ".join(p.candidate_product_links),
                    p.text,
                ])

        products = summary["products"]
        with (out / "products.csv").open("w", newline="", encoding="utf-8") as f:
            writer = csv.writer(f, delimiter=";")
            writer.writerow(["source_url", "name", "price", "image", "link", "raw_text"])
            for p in products:
                writer.writerow([
                    p.get("source_url", ""),
                    p.get("name", ""),
                    p.get("price", ""),
                    p.get("image", ""),
                    p.get("link", ""),
                    p.get("raw_text", ""),
                ])

        contacts = {
            "phones": summary["phones"],
            "emails": summary["emails"],
            "socials": summary["socials"],
        }
        (out / "contacts.json").write_text(
            json.dumps(contacts, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )

        return out


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--max-pages", type=int, default=50)
    parser.add_argument("--delay", type=float, default=0.4)
    parser.add_argument("--timeout", type=int, default=20)
    parser.add_argument("--output-dir", default="output_ozelif")
    args = parser.parse_args()

    start_urls = [urljoin(BASE_URL, p) for p in DEFAULT_START_PATHS]

    crawler = OzelifParser(
        max_pages=args.max_pages,
        delay=args.delay,
        timeout=args.timeout,
    )
    crawler.crawl(start_urls)
    out = crawler.save(args.output_dir)

    print(f"\nГотово. Результаты сохранены в: {out.resolve()}")
    print(f"Страниц: {len(crawler.pages)}")
    print(f"Кандидатов товаров: {len(unique(crawler.raw_products))}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
