// crawl-wiki.ts
import { chromium, type Page } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

import dotenv from 'dotenv';

// Load environment variables
dotenv.config();

const BASE = process.env['BASE_URL'];
const ORIGIN = new URL(BASE!).origin;
const SCOPE_PREFIX = process.env['SCOPE_PREFIX']!;
const OUT_DIR = process.env['OUT_DIR'] || 'wiki_export';
const JSONL_PATH = path.join(OUT_DIR, 'wiki.jsonl');
const CRAWLER_USER_AGENT =
  process.env['USER_AGENT'] ||
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const LOCALE = process.env['LOCALE'] || 'es-ES';
const ACCEPT_LANGUAGE = process.env['ACCEPT_LANGUAGE'] || 'es-ES,es;q=0.9';
const MAX_PAGES = parseInt(process.env['MAX_PAGES'] || '500', 10);

type PageItem = {
  url: string;
  status: number | null;
  title: string;
  byline?: string | null;
  textContent: string;
  html?: string;
  visitedAt: string;
};

async function extractWithReadability(page: Page) {
  // First, remove unwanted elements before extraction
  await page.evaluate(() => {
    // Remove common header/footer elements
    const selectorsToRemove = [
      'header',
      'footer',
      'nav',
      '[role="navigation"]',
      '[role="banner"]',
      '[role="contentinfo"]',
      '.header',
      '.footer',
      '.navbar',
      '.navigation',
      '#header',
      '#footer',
      '#nav',
      // Remove script and style elements
      'script',
      'style',
      'noscript',
      'link[rel="stylesheet"]',
      // Remove ads and sidebars
      '.sidebar',
      '.advertisement',
      '.ads',
      '[class*="advertisement"]',
      '[id*="advertisement"]',
      // Remove social media widgets
      '.social-share',
      '.social-media',
      '[class*="social"]',
      // Remove cookie notices
      '[class*="cookie"]',
      '[id*="cookie"]',
      '[class*="consent"]',
      '[class*="gdpr"]',
    ];

    selectorsToRemove.forEach((selector) => {
      document.querySelectorAll(selector).forEach((el) => el.remove());
    });
  });

  // Inject Readability if it's not there
  await page
    .addScriptTag({
      url: 'https://unpkg.com/@mozilla/readability@0.5.0/Readability.js',
    })
    .catch(() => {});

  const result = await page.evaluate(() => {
    // @ts-expect-error - window.Readability is injected
    if (window.Readability) {
      const doc = document.cloneNode(true);
      // @ts-expect-error - window.Readability is injected
      const reader = new window.Readability(doc);
      const art = reader.parse();
      if (art) {
        // Clean the text content further
        let cleanText = (art.textContent || '')
          .replace(/\s+/g, ' ') // Multiple spaces to single space
          .replace(/\n{3,}/g, '\n\n') // Multiple newlines to double newline
          .trim();

        return {
          title: art.title || document.title || '',
          byline: art.byline || null,
          textContent: cleanText,
          html: null, // We don't need HTML since we only want text
          usedReadability: true,
        };
      }
    }

    // Fallback: take main/article if exists
    const main = document.querySelector('main, article, [role="main"]') || document.body;
    const title = (document.querySelector('h1')?.textContent || '').trim() || document.title || '';
    const textContent = (main?.textContent || '')
      .replace(/\s+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    return {
      title,
      byline: null,
      textContent,
      html: null,
      usedReadability: false,
    };
  });
  return result;
}

function normalizeUrl(href: string, base: string): string | null {
  try {
    if (!href) return null;
    // Ignorar anchors/mailto/tel
    if (href.startsWith('#') || href.startsWith('mailto:') || href.startsWith('tel:')) return null;

    const u = new URL(href, base);
    // Mismo origen
    if (u.origin !== ORIGIN) return null;
    // Dentro de /public/wiki
    if (!u.pathname.startsWith(SCOPE_PREFIX)) return null;
    // Normalizar quitando anchors/query redundantes
    u.hash = '';
    return u.toString();
  } catch {
    return null;
  }
}

async function saveMarkdown(item: PageItem) {
  const rel = item.url.replace(ORIGIN, '').replace(/^\/+/, '');
  // directorio por ruta, archivo index.md
  const dir = path.join(OUT_DIR, rel || 'root');
  await fs.promises.mkdir(dir, { recursive: true });
  const filename = path.join(dir, 'index.md');

  const md = [
    `# ${item.title || '(sin título)'}\n`,
    `> URL: ${item.url}`,
    `> Fecha: ${item.visitedAt}`,
    '',
    item.textContent || '',
    '',
  ].join('\n');

  await fs.promises.writeFile(filename, md, 'utf-8');
}

async function appendJSONL(item: PageItem) {
  const line = JSON.stringify(item) + '\n';
  await fs.promises.appendFile(JSONL_PATH, line, 'utf-8');
}

async function main() {
  await fs.promises.mkdir(OUT_DIR, { recursive: true });
  if (fs.existsSync(JSONL_PATH)) await fs.promises.unlink(JSONL_PATH);

  const browser = await chromium.launch({ headless: true });

  const context = await browser.newContext({
    userAgent: CRAWLER_USER_AGENT,
    locale: LOCALE,
    extraHTTPHeaders: {
      'Accept-Language': ACCEPT_LANGUAGE,
    },
  });
  const page = await context.newPage();

  const queue: string[] = [BASE];
  const seen = new Set<string>(queue);

  let processed = 0;

  while (queue.length && processed < MAX_PAGES) {
    const url = queue.shift()!;
    processed += 1;

    try {
      const resp = await page.goto(url, {
        waitUntil: 'networkidle',
        timeout: 60_000,
      });
      // Por si la SPA redirige internamente
      await page.waitForLoadState('networkidle', { timeout: 30_000 }).catch(() => {});

      // A veces el contenido “central” aparece con un selector estable: probamos rápido
      await page
        .waitForSelector('main, article, [role="main"]', { timeout: 8_000 })
        .catch(() => {});

      const status = resp ? resp.status() : null;
      const data = await extractWithReadability(page);
      const item: PageItem = {
        url: page.url(),
        status,
        title: (data.title || '').trim(),
        byline: data.byline || null,
        textContent: (data.textContent || '').trim(),
        html: data.html || undefined,
        visitedAt: new Date().toISOString(),
      };

      await appendJSONL(item);
      await saveMarkdown(item);

      // Descubrir nuevos enlaces
      const hrefs = await page.$$eval('a[href]', (as) =>
        as.map((a) => a.getAttribute('href') || '')
      );

      for (const href of hrefs) {
        const norm = normalizeUrl(href, page.url());
        if (norm && !seen.has(norm)) {
          seen.add(norm);
          queue.push(norm);
        }
      }

      // Pequeño delay para no cargar el server
      await page.waitForTimeout(250);
      console.log(`✓ ${item.title || '(sin título)'} :: ${item.url}`);
    } catch (err) {
      console.error(`✗ Error en ${url}`, err);
    }
  }

  await browser.close();
  console.log(`Listo. Páginas procesadas: ${processed}. Output -> ${OUT_DIR}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
