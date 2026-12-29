import puppeteer from 'puppeteer-extra';
import StealthPlugin from 'puppeteer-extra-plugin-stealth';
import * as cheerio from 'cheerio';
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import {
  MIRROR_DOMAINS,
  parseEpisodeNumber,
  detectResetSeasons,
  compareEpisodesDesc,
  formatMasterEpisode
} from './episode-utils.js';

puppeteer.use(StealthPlugin());

const REAL_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const SKIP_GIT_PUSH = process.env.SKIP_GIT_PUSH === '1' || process.argv.includes('--no-push');

function extractSlugFromUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const segments = parsed.pathname.split('/').filter(Boolean);
    const ignored = new Set(['donghua', 'anime', 'series', 'seri', 'watch']);
    for (let i = segments.length - 1; i >= 0; i--) {
      const seg = segments[i].trim().toLowerCase();
      if (seg && !ignored.has(seg)) return seg;
    }
    return '';
  } catch (_) {
    return '';
  }
}

function cleanTitleText(raw) {
  if (!raw) return '';
  let str = String(raw)
    .replace(/\s*[-|–]\s*(anichin|animexin|donghua|nonton).*$/i, '')
    .replace(/\s*subtitle\s+indonesia.*$/i, '')
    .replace(/\s*sub\s+indo.*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();

  const half = Math.floor(str.length / 2);
  if (str.length > 4 && str.slice(0, half) === str.slice(half)) {
    str = str.slice(0, half).trim();
  }
  return str;
}

function hasDetailOrEpisodeContent(html) {
  if (!html) return false;
  if (html.includes('Just a moment...') || html.includes('challenge-running')) return false;
  return (
    html.includes('eplister') ||
    html.includes('episodelist') ||
    html.includes('bxcl') ||
    html.includes('clstyle') ||
    html.includes('info-content') ||
    html.includes('entry-title')
  );
}

async function fetchDetailPage(targetUrl, slug) {
  const candidates = [];
  try {
    const parsed = new URL(targetUrl);
    candidates.push({ domain: parsed.origin, url: targetUrl });
    const pathname = parsed.pathname;
    for (const domain of MIRROR_DOMAINS) {
      if (domain !== parsed.origin) {
        candidates.push({ domain, url: `${domain}${pathname}` });
      }
    }
  } catch (_) {
    candidates.push({ domain: MIRROR_DOMAINS[0], url: targetUrl });
  }

  for (const domain of MIRROR_DOMAINS) {
    for (const p of [`/donghua/${slug}/`, `/anime/${slug}/`, `/series/${slug}/`, `/${slug}/`]) {
      const u = `${domain}${p}`;
      if (!candidates.some(c => c.url === u)) {
        candidates.push({ domain, url: u });
      }
    }
  }

  const blockedDomains = new Set();

  for (const item of candidates) {
    if (blockedDomains.has(item.domain)) continue;
    try {
      const res = await fetch(item.url, {
        headers: {
          'User-Agent': REAL_USER_AGENT,
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'id-ID,id;q=0.9,en-US;q=0.8'
        },
        signal: AbortSignal.timeout(15000)
      });

      if (res.status === 403 || res.status === 503 || res.status === 525) {
        blockedDomains.add(item.domain);
        continue;
      }

      if (res.ok) {
        const html = await res.text();
        if (html.includes('Just a moment...') || html.includes('challenge-running')) {
          blockedDomains.add(item.domain);
          continue;
        }
        if (hasDetailOrEpisodeContent(html)) {
          console.log(`⚡ Berhasil mengambil halaman donghua via HTTP: ${item.url}`);
          return { html, url: item.url, domain: item.domain };
        }
      }
    } catch (_) {
      blockedDomains.add(item.domain);
    }
  }

  console.log('🌐 HTTP gagal di semua mirror, mencoba Browser Engine...');
  const browser = await puppeteer.launch({
    headless: 'new',
    protocolTimeout: 240000,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--disable-blink-features=AutomationControlled'
    ]
  });

  try {
    const page = await browser.newPage();
    await page.setUserAgent(REAL_USER_AGENT);
    for (const item of candidates.slice(0, 8)) {
      try {
        console.log(`  ➡️ [Browser] Mencoba: ${item.url}`);
        await page.goto(item.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await new Promise(r => setTimeout(r, 2000));
        const html = await page.content();
        if (hasDetailOrEpisodeContent(html)) {
          console.log(`✅ Berhasil membuka via browser: ${item.url}`);
          return { html, url: item.url, domain: item.domain };
        }
      } catch (_) {}
    }
  } finally {
    await browser.close().catch(() => {});
  }

  return null;
}

function parseDonghuaMetadata(html, pageUrl, slug) {
  const $ = cheerio.load(html);

  const rawTitle =
    $('h1.entry-title').first().text().trim() ||
    $('.infox h1, .bigcontent h1, h1').first().text().trim() ||
    $('meta[property="og:title"]').attr('content') ||
    slug.replace(/-/g, ' ');

  const title = cleanTitleText(rawTitle) || slug;

  const genres = [];
  $('.genxed a, .genre-info a, .info-content .spe span:contains("Genre") a').each((_, el) => {
    const g = $(el).text().trim();
    if (g && !genres.includes(g)) genres.push(g);
  });

  let synopsis = $('.entry-content p, .synp .entry-content, .desc p').first().text().trim();
  if (!synopsis) {
    synopsis = $('.entry-content, .desc').first().text().trim();
  }

  let released = 'Tanggal -';
  let status = 'Ongoing';
  let detectedType = 'Donghua';
  let totalEp = 0;

  $('.spe span, .info-content span').each((_, el) => {
    const txt = $(el).text().trim();
    const lower = txt.toLowerCase();

    if (lower.includes('tanggal rilis') || lower.includes('released')) {
      released = txt.replace(/tanggal rilis\s*:\s*/i, '').replace(/released\s*:\s*/i, '').trim();
    }
    if (lower.includes('status')) {
      if (lower.includes('completed') || lower.includes('tamat')) {
        status = 'Completed';
      } else if (lower.includes('ongoing')) {
        status = 'Ongoing';
      }
    }
    if (lower.includes('tipe') || lower.includes('type')) {
      if (lower.includes('movie')) detectedType = 'Movie';
    }
    if (lower.includes('episode')) {
      const epFound = parseEpisodeNumber(txt);
      if (epFound > 0) totalEp = epFound;
    }
  });

  if (`${title} ${slug}`.toLowerCase().includes('movie')) {
    detectedType = 'Movie';
  }

  let cover =
    $('.thumb img, .bigcontent img').first().attr('src') ||
    $('.thumb img, .bigcontent img').first().attr('data-src') ||
    $('meta[property="og:image"]').attr('content') ||
    '';
  if (cover.startsWith('//')) cover = `https:${cover}`;

  const webEpisodes = [];
  $('.eplister ul li, .episodelist ul li, ul.clstyle li, .bxcl ul li').each((_, el) => {
    const item = $(el);
    const linkEl = item.find('a');
    const epNum = item.find('.epl-num, .epx, .centang').text().trim() || linkEl.text().trim();
    const epTitle = item.find('.epl-title').text().trim() || linkEl.attr('title') || epNum;
    const epLink = linkEl.attr('href') || '';
    if (epLink && parseEpisodeNumber(epNum) > 0) {
      webEpisodes.push({ epNum, title: epTitle, link: epLink });
    }
  });

  let formatted = formatMasterEpisode(totalEp > 0 ? String(totalEp) : '1');
  if (webEpisodes.length > 0) {
    const sorted = [...webEpisodes].sort(compareEpisodesDesc);
    const resetSeasons = detectResetSeasons(sorted);
    formatted = formatMasterEpisode(sorted[0], resetSeasons);
  }

  return {
    title,
    slug,
    link: pageUrl,
    cover,
    type: detectedType,
    status,
    episode: formatted.displayEpisode,
    released: released.startsWith('Tanggal') ? released : `Tanggal  ${released}`,
    genres: genres.length > 0 ? genres : ['Action', 'Adventure', 'Fantasy', 'Martial Arts', 'Cultivation'],
    synopsis: synopsis || '',
    'latest-episode': formatted.latestEpisode,
    updated_at: new Date().toISOString()
  };
}

async function main() {
  const rawUrl = (process.env.TARGET_URL || process.argv.find(a => /^https?:\/\//i.test(a)) || '').trim();
  if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) {
    console.error('❌ Link donghua tidak valid! Gunakan: node admin/scrape-url.js "https://anichin.co/donghua/judul/"');
    process.exit(1);
  }

  const slug = extractSlugFromUrl(rawUrl);
  if (!slug) {
    console.error(`❌ Gagal mengekstrak slug dari URL: ${rawUrl}`);
    process.exit(1);
  }

  console.log(`=== Manual Scrape Donghua dari Link ===`);
  console.log(`🔗 URL  : ${rawUrl}`);
  console.log(`🏷️ Slug : ${slug}`);

  const masterPath = path.resolve('donghua/donghua.json');
  if (!fs.existsSync(masterPath)) {
    console.error('File donghua/donghua.json tidak ditemukan!');
    process.exit(1);
  }

  const fetched = await fetchDetailPage(rawUrl, slug);
  if (!fetched) {
    console.error(`❌ Gagal membuka halaman donghua dari URL maupun mirror lain.`);
    process.exit(1);
  }

  const meta = parseDonghuaMetadata(fetched.html, fetched.url, slug);
  console.log(`📘 Judul: ${meta.title} (${meta.type}, ${meta.status}, ${meta.episode})`);

  let masterList = JSON.parse(fs.readFileSync(masterPath, 'utf-8'));
  const existingIdx = masterList.findIndex(d => String(d.slug).toLowerCase() === slug);

  if (existingIdx > -1) {
    const [existing] = masterList.splice(existingIdx, 1);
    existing.title = existing.title || meta.title;
    existing.link = fetched.url;
    if (!existing.cover && meta.cover) existing.cover = meta.cover;
    if (!existing.synopsis && meta.synopsis) existing.synopsis = meta.synopsis;
    if ((!existing.genres || existing.genres.length === 0) && meta.genres.length > 0) existing.genres = meta.genres;
    existing.status = meta.status || existing.status;
    existing.type = meta.type || existing.type;
    existing.episode = meta.episode;
    existing['latest-episode'] = meta['latest-episode'];
    existing.updated_at = new Date().toISOString();
    masterList.unshift(existing);
    console.log(`🔄 Donghua sudah ada di donghua.json, diperbarui & dipindahkan ke urutan teratas.`);
  } else {
    masterList.unshift(meta);
    console.log(`✨ Donghua baru ditambahkan ke urutan teratas donghua.json.`);
  }

  fs.writeFileSync(masterPath, JSON.stringify(masterList, null, 2), 'utf-8');

  console.log(`\n🚀 Menjalankan scrape episode untuk ${slug}...`);
  const args = ['admin/scraper-episodes.js', slug, `--url=${fetched.url}`];
  if (SKIP_GIT_PUSH) args.push('--no-push');

  execFileSync('node', args, { stdio: 'inherit' });
  console.log(`\n✅ Selesai scrape manual untuk ${meta.title} (${slug})!`);
}

main();
