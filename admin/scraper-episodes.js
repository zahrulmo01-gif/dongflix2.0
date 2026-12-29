import puppeteer from 'puppeteer-extra';
import StealthPlugin from 'puppeteer-extra-plugin-stealth';
import * as cheerio from 'cheerio';
import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';
import {
  MIRROR_DOMAINS,
  parseEpisodeNumber,
  parseSeasonNumber,
  getEpisodeKey,
  detectResetSeasons,
  formatEpisodeLabel,
  compareEpisodesDesc,
  formatMasterEpisode
} from './episode-utils.js';

puppeteer.use(StealthPlugin());

const CONCURRENCY = 4;
const PUSH_INTERVAL = 50;
const DM_WORKER_URL = 'https://dongflix-dailymotion.zahrulmo01.workers.dev/?id=';
const SKIP_GIT_PUSH = process.env.SKIP_GIT_PUSH === '1' || process.argv.includes('--no-push');

const REAL_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

function resolveUrl(baseUrl, url) {
  if (!url) return '';
  if (url.startsWith('http://') || url.startsWith('https://')) return url;
  if (url.startsWith('//')) return `https:${url}`;
  return `${baseUrl}${url.startsWith('/') ? '' : '/'}${url}`;
}

function extractCleanUrl(rawVal) {
  if (!rawVal || rawVal === '0') return '';
  let processed = rawVal.trim();

  const directIframeMatch = processed.match(/src=["'](.*?)["']/i);
  if (directIframeMatch && directIframeMatch[1]) {
    processed = directIframeMatch[1];
  } else if (!processed.startsWith('http') && processed.length > 20) {
    try {
      const decoded = Buffer.from(processed, 'base64').toString('utf-8');
      const srcMatch = decoded.match(/src=["'](.*?)["']/i);
      if (srcMatch && srcMatch[1]) {
        processed = srcMatch[1];
      } else if (decoded.startsWith('http') || decoded.startsWith('//')) {
        processed = decoded;
      }
    } catch (_) {}
  }

  if (processed.startsWith('//')) {
    processed = `https:${processed}`;
  }

  return processed.startsWith('http') ? processed : '';
}

function extractDailymotionId(url) {
  const nunaMatch = url.match(/[?&]video=([a-zA-Z0-9]+)/);
  if (nunaMatch) return nunaMatch[1];

  const dmMatch = url.match(/(?:video\/|embed\/video\/|dailymotion\.com\/)([a-zA-Z0-9]+)/);
  if (dmMatch) return dmMatch[1];

  return null;
}

function normalizeAndSortServers(rawServers) {
  const okruServers = [];
  const dtubeServers = [];
  const dailyServers = [];
  const otherServers = [];

  const hasIndoOption = rawServers.some((s) => /\b(indo|indonesia)\b/i.test(s.name));

  for (const s of rawServers) {
    const l = s.link.toLowerCase();
    const n = s.name.toLowerCase();

    if (hasIndoOption && /\b(eng|english)\b/i.test(n) && !/\b(indo|indonesia)\b/i.test(n)) {
      continue;
    }

    if (l.includes('ok.ru')) {
      okruServers.push({ name: 'OK.ru', link: s.link });
    } else if (l.includes('d.tube')) {
      dtubeServers.push({ name: 'D-Tube', link: s.link });
    } else if (l.includes('dailymotion.com') || l.includes('nunadrama') || n.includes('dailymotion')) {
      const dmId = extractDailymotionId(s.link);
      if (dmId && !dailyServers.some((d) => d.link.includes(dmId))) {
        dailyServers.push({
          name: 'Dailymotion',
          link: `${DM_WORKER_URL}${dmId}`
        });
      }
    } else {
      let cleanName = s.name;
      if (n.includes('ok.ru') || n.includes('okru') || n.includes('d.tube') || n.includes('dtube')) {
        try {
          const host = new URL(s.link).hostname.replace(/^www\./, '').split('.')[0];
          cleanName = host ? host.charAt(0).toUpperCase() + host.slice(1) : 'Mirror';
        } catch (_) {
          cleanName = 'Mirror';
        }
      }
      otherServers.push({ name: cleanName, link: s.link });
    }
  }

  return [...okruServers, ...dtubeServers, ...dailyServers, ...otherServers];
}

function parseServersFromHtml(html) {
  const $$ = cheerio.load(html);
  const rawServers = [];

  $$('select.mirror option, select[name="server"] option, .server-select option').each((_, opt) => {
    const o = $$(opt);
    let name = o.text().trim();
    const val = o.attr('value') || '';

    if (name && !name.toLowerCase().includes('pilih server')) {
      const cleanLink = extractCleanUrl(val);
      if (cleanLink && !rawServers.some((s) => s.link === cleanLink)) {
        rawServers.push({ name, link: cleanLink });
      }
    }
  });

  $$('.mirror a, .mobius a, ul.post-servers li a').each((_, a) => {
    const el = $$(a);
    let name = el.text().trim();
    const rawHref = el.attr('href') || el.attr('data-embed') || '';

    if (name && rawHref && rawHref !== '#' && !name.toLowerCase().includes('pilih server')) {
      const cleanLink = extractCleanUrl(rawHref);
      if (cleanLink && !rawServers.some((s) => s.link === cleanLink)) {
        rawServers.push({ name, link: cleanLink });
      }
    }
  });

  const defaultIframe = $$('.player-embed iframe, #pembed iframe, .responsive-embed-stream iframe').attr('src');
  if (defaultIframe) {
    const cleanIframe = extractCleanUrl(defaultIframe);
    if (cleanIframe && !rawServers.some((s) => s.link === cleanIframe)) {
      rawServers.unshift({ name: 'Default', link: cleanIframe });
    }
  }

  return normalizeAndSortServers(rawServers);
}

async function fetchAjaxServersFromHtml(html, pageUrl) {
  const $$ = cheerio.load(html);
  const episodeId = $$('#as-servers').attr('data-episode');
  if (!episodeId) return [];

  let origin = '';
  try {
    origin = new URL(pageUrl).origin;
  } catch (_) {
    return [];
  }

  const headers = {
    'User-Agent': REAL_USER_AGENT,
    'Accept': 'application/json, text/javascript, */*; q=0.01',
    'Referer': pageUrl,
    'X-Requested-With': 'XMLHttpRequest'
  };

  try {
    const listRes = await fetch(
      `${origin}/api/theme/episode/servers?episodeId=${encodeURIComponent(episodeId)}`,
      { headers, signal: AbortSignal.timeout(12000) }
    );
    if (!listRes.ok) return [];
    const listData = await listRes.json();
    if (!listData || !listData.html) return [];

    const $s = cheerio.load(listData.html);
    const items = [];

    $s('.server-item a[data-hash]').each((_, a) => {
      const el = $s(a);
      const hash = (el.attr('data-hash') || '').trim();
      const name = el.text().trim();
      if (hash && name) items.push({ name, hash });
    });

    if (items.length === 0) {
      $s('select.mirror option').each((_, opt) => {
        const el = $s(opt);
        const hash = (el.attr('value') || '').trim();
        const name = el.text().trim();
        if (hash && name && !name.toLowerCase().includes('pilih server')) {
          items.push({ name, hash });
        }
      });
    }

    if (items.length === 0) return [];

    const resolved = await Promise.all(
      items.map(async (item) => {
        try {
          const srcRes = await fetch(
            `${origin}/api/theme/episode/source?get=${encodeURIComponent(item.hash)}`,
            { headers, signal: AbortSignal.timeout(10000) }
          );
          if (!srcRes.ok) return null;
          const srcData = await srcRes.json();
          if (srcData && srcData.status && srcData.url) {
            const cleanLink = extractCleanUrl(srcData.url);
            if (cleanLink) return { name: item.name, link: cleanLink };
          }
        } catch (_) {}
        return null;
      })
    );

    const rawServers = [];
    for (const s of resolved) {
      if (s && !rawServers.some((x) => x.link === s.link)) {
        rawServers.push(s);
      }
    }

    return normalizeAndSortServers(rawServers);
  } catch (_) {
    return [];
  }
}

async function fetchEpisodeUrlOnce(url) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);

  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': REAL_USER_AGENT,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'id-ID,id;q=0.9,en-US;q=0.8'
      }
    });
    clearTimeout(timeout);

    if (!res.ok) return null;
    const html = await res.text();

    if (html.includes('Just a moment...') || html.includes('challenge-running')) {
      return null;
    }

    let servers = parseServersFromHtml(html);
    if (servers.length === 0) {
      servers = await fetchAjaxServersFromHtml(html, url);
    }
    if (servers.length === 0) return null;
    return servers;
  } catch (_) {
    clearTimeout(timeout);
    return null;
  }
}

async function fetchEpisodeDirect(ep) {
  const candidateUrls = [ep.link];
  try {
    const parsed = new URL(ep.link);
    const epPath = parsed.pathname + parsed.search;
    for (const domain of MIRROR_DOMAINS) {
      const altUrl = `${domain}${epPath}`;
      if (!candidateUrls.includes(altUrl)) {
        candidateUrls.push(altUrl);
      }
    }
  } catch (_) {}

  for (const url of candidateUrls) {
    const servers = await fetchEpisodeUrlOnce(url);
    if (servers && servers.length > 0) {
      return {
        episode: ep.epNum,
        title: ep.title,
        link: url,
        date: ep.date,
        servers
      };
    }
  }

  return null;
}

async function launchBrowser() {
  return await puppeteer.launch({
    headless: 'new',
    protocolTimeout: 240000,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--disable-blink-features=AutomationControlled',
      '--window-size=1920,1080'
    ]
  });
}

async function createIsolatedPage(browser) {
  const page = await browser.newPage();
  await page.setViewport({ width: 1920, height: 1080 });
  await page.setUserAgent(REAL_USER_AGENT);

  await page.evaluateOnNewDocument(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  });

  return page;
}

async function scrapeEpisodeWithPage(page, ep) {
  try {
    await page.goto(ep.link, { waitUntil: 'domcontentloaded', timeout: 30000 });
    const content = await page.content();
    const servers = parseServersFromHtml(content);

    return {
      episode: ep.epNum,
      title: ep.title,
      link: ep.link,
      date: ep.date,
      servers
    };
  } catch (_) {
    return {
      episode: ep.epNum,
      title: ep.title,
      link: ep.link,
      date: ep.date,
      servers: []
    };
  }
}

function gitPushCheckpoint(slug, count, total) {
  if (SKIP_GIT_PUSH) {
    console.log(`  ℹ️ [Git Checkpoint] Dilewati (SKIP_GIT_PUSH / --no-push).`);
    return;
  }

  try {
    console.log(`\n  💾 [Git Checkpoint] Mendorong progres ${count}/${total} episode ke GitHub...`);
    execSync('git config --local user.email "action@github.com"', { stdio: 'ignore' });
    execSync('git config --local user.name "GitHub Action Bot"', { stdio: 'ignore' });
    execSync(`git add donghua/episodes/${slug}.json donghua/donghua.json`, { stdio: 'ignore' });

    const status = execSync('git status --porcelain').toString().trim();
    if (status) {
      execSync(`git commit -m "Auto: Progres ${slug} (${count}/${total} ep) [skip ci]"`, { stdio: 'ignore' });
      try {
        execSync('git pull --rebase origin main', { stdio: 'ignore' });
      } catch (_) {
        execSync('git pull --rebase', { stdio: 'ignore' });
      }
      execSync('git push origin main', { stdio: 'inherit' });
      console.log(`  🚀 [Git Checkpoint] Berhasil push progres ${count}/${total} ke GitHub!\n`);
    }
  } catch (err) {
    console.warn(`  ⚠️ [Git Checkpoint] Gagal push checkpoint: ${err.message}`);
    try {
      execSync('git rebase --abort', { stdio: 'ignore' });
    } catch (_) {}
  }
}

function updateMasterDonghuaJson(slug, latestEpisodeValue) {
  const masterPath = path.resolve('donghua/donghua.json');
  if (!fs.existsSync(masterPath)) return;

  try {
    const rawData = fs.readFileSync(masterPath, 'utf-8');
    const donghuaList = JSON.parse(rawData);
    const targetIndex = donghuaList.findIndex((item) => item.slug === slug);

    if (targetIndex !== -1) {
      const [updatedItem] = donghuaList.splice(targetIndex, 1);
      let formatted = null;

      const epFile = path.resolve(`donghua/episodes/${slug}.json`);
      if (fs.existsSync(epFile)) {
        try {
          const eps = JSON.parse(fs.readFileSync(epFile, 'utf-8'));
          if (Array.isArray(eps) && eps.length > 0) {
            const sorted = [...eps].sort(compareEpisodesDesc);
            const resetSeasons = detectResetSeasons(sorted);
            formatted = formatMasterEpisode(sorted[0], resetSeasons);
          }
        } catch (_) {}
      }

      if (!formatted && latestEpisodeValue) {
        formatted = formatMasterEpisode(latestEpisodeValue);
      }

      if (!formatted) {
        const fallbackRaw =
          (updatedItem['latest-episode'] && updatedItem['latest-episode'] !== 'null')
            ? updatedItem['latest-episode']
            : updatedItem.episode;
        formatted = formatMasterEpisode(fallbackRaw);
      }

      updatedItem['latest-episode'] = formatted.latestEpisode;
      updatedItem.episode = formatted.displayEpisode;
      updatedItem.updated_at = new Date().toISOString();

      donghuaList.unshift(updatedItem);
      fs.writeFileSync(masterPath, JSON.stringify(donghuaList, null, 2), 'utf-8');
      console.log(`  🔝 Berhasil memindahkan ${slug} (${formatted.displayEpisode}) ke urutan teratas di donghua.json!`);
    }
  } catch (err) {
    console.warn(`  ⚠️ Gagal memperbarui urutan donghua.json: ${err.message}`);
  }
}

const rawSlug = process.env.TARGET_SLUG || process.argv[2];
if (!rawSlug) {
  console.error('Target slug tidak ditemukan!');
  process.exit(1);
}

const cleanSlug = rawSlug.replace(/^\/+|\/+$/g, '');

let targetFilterEpisodes = null;
const epArg = process.argv.find(arg => arg.startsWith('--episodes='));
if (epArg) {
  const epStr = epArg.split('=')[1];
  if (epStr) {
    targetFilterEpisodes = epStr
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
      .map(raw => {
        const hasSeason = /\b(?:season|s)[\s-]*0*\d+\b/i.test(raw);
        return {
          hasSeason,
          season: hasSeason ? parseSeasonNumber(raw) : null,
          num: parseEpisodeNumber(raw)
        };
      })
      .filter(f => f.num > 0);
  }
}

const urlArg = process.argv.find(arg => arg.startsWith('--url='));
const directTargetUrl = (urlArg ? urlArg.slice('--url='.length) : (process.env.TARGET_URL || '')).trim();

// Cek apakah halaman memiliki container episode
function hasEpisodeContainer(html) {
  if (!html) return false;
  if (html.includes('Just a moment...') || html.includes('challenge-running')) return false;
  return html.includes('eplister') || 
         html.includes('episodelist') || 
         html.includes('bxcl') || 
         html.includes('clstyle');
}

async function run() {
  console.log(`=== Memulai High-Speed Scrape Multi-Mirror: ${cleanSlug} (Workers: ${CONCURRENCY}) ===`);
  if (directTargetUrl) {
    console.log(`🔗 Prioritas URL langsung: ${directTargetUrl}`);
  }
  if (targetFilterEpisodes && targetFilterEpisodes.length > 0) {
    const labelList = targetFilterEpisodes.map(f => f.hasSeason ? `S${f.season} ${f.num}` : String(f.num));
    console.log(`🎯 Mode Parsial Aktif: Memproses episode [${labelList.join(', ')}]`);
  }

  const outDir = path.resolve('donghua/episodes');
  const targetJsonPath = path.join(outDir, `${cleanSlug}.json`);
  let existingEpisodes = [];

  if (fs.existsSync(targetJsonPath)) {
    try {
      existingEpisodes = JSON.parse(fs.readFileSync(targetJsonPath, 'utf-8'));
      if (!Array.isArray(existingEpisodes)) existingEpisodes = [];
    } catch (_) {
      existingEpisodes = [];
    }
  }

  const existingEpKeys = new Set(
    existingEpisodes.map((ep) => getEpisodeKey(ep))
  );

  let rawEpisodeList = [];
  let latestEpisodeFound = '';
  let activeBaseUrl = MIRROR_DOMAINS[0];

  // Susun semua target URL yang akan diuji dari semua mirror
  const testUrls = [];
  if (directTargetUrl && /^https?:\/\//i.test(directTargetUrl)) {
    try {
      const parsedDirect = new URL(directTargetUrl);
      testUrls.push({ domain: parsedDirect.origin, url: directTargetUrl });
    } catch (_) {}
  }
  for (const domain of MIRROR_DOMAINS) {
    testUrls.push({ domain, url: `${domain}/donghua/${cleanSlug}/` });
    testUrls.push({ domain, url: `${domain}/series/${cleanSlug}/` });
    testUrls.push({ domain, url: `${domain}/${cleanSlug}/` });
    testUrls.push({ domain, url: `${domain}/anime/${cleanSlug}/` });
  }

  let indexHtml = null;

  // 1. Coba Direct HTTP Fetch ke semua mirror (skip sisa path jika domain kena CF 403 / error jaringan)
  console.log('  🔍 Menguji mirror HTTP langsung...');
  const blockedDomains = new Set();
  for (const target of testUrls) {
    if (blockedDomains.has(target.domain)) continue;
    try {
      const res = await fetch(target.url, {
        headers: { 
          'User-Agent': REAL_USER_AGENT,
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
        },
        signal: AbortSignal.timeout(15000)
      });

      if (res.status === 403 || res.status === 525 || res.status === 503) {
        blockedDomains.add(target.domain);
        continue;
      }

      if (res.ok) {
        const text = await res.text();
        if (text.includes('Just a moment...') || text.includes('challenge-running')) {
          blockedDomains.add(target.domain);
          continue;
        }
        if (hasEpisodeContainer(text)) {
          indexHtml = text;
          activeBaseUrl = target.domain;
          console.log(`  ⚡ Berhasil menemukan container via HTTP di: ${target.url}`);
          break;
        }
      }
    } catch (_) {
      blockedDomains.add(target.domain);
    }
  }

  let browser = null;

  // 2. Jika HTTP terblokir, coba via Puppeteer
  if (!indexHtml) {
    console.log('  🌐 HTTP gagal, mencoba buka via Browser Engine ke mirror...');
    browser = await launchBrowser();
    const page = await createIsolatedPage(browser);

    for (const target of testUrls) {
      try {
        console.log(`  ➡️ Mencoba rute: ${target.url}`);
        await page.goto(target.url, { waitUntil: 'domcontentloaded', timeout: 35000 });
        await new Promise(r => setTimeout(r, 2000));
        const content = await page.content();

        if (hasEpisodeContainer(content)) {
          indexHtml = content;
          activeBaseUrl = target.domain;
          console.log(`  ✅ Berhasil membuka via browser di: ${target.url}`);
          break;
        }
      } catch (_) {}
    }

    await page.close().catch(() => {});
  }

  if (!indexHtml) {
    console.error('Container list episode tidak ditemukan di semua domain mirror.');
    if (browser) await browser.close().catch(() => {});
    process.exit(1);
  }

  const $ = cheerio.load(indexHtml);

  $('.lastend .inep, .episodegap, .epcur, .epcurlast, div').each((_, el) => {
    const txt = $(el).text().trim();
    if (txt.includes('Episode Baru')) {
      const match = txt.match(/Episode\s*Baru[\s\S]*?(?:Episode\s*)?(\d+[\w.-]*)/i);
      if (match && match[1]) latestEpisodeFound = match[1].trim();
    }
  });

  $('.eplister ul li, .episodelist ul li, ul.clstyle li, .bxcl ul li, ul[class*="episode"] li').each((_, el) => {
    const item = $(el);
    const linkEl = item.find('a');
    const fullLink = resolveUrl(activeBaseUrl, linkEl.attr('href') || '');
    const epNum = item.find('.epl-num, .epx, .centang').text().trim() || linkEl.text().trim();
    const epTitle = item.find('.epl-title').text().trim() || linkEl.attr('title') || epNum;
    const date = item.find('.epl-date, .date').text().trim() || '-';

    if (fullLink && fullLink.startsWith('http') && parseEpisodeNumber(epNum) > 0) {
      rawEpisodeList.push({ epNum, title: epTitle, link: fullLink, date });
    }
  });

  if (rawEpisodeList.length === 0) {
    const slugLower = cleanSlug.toLowerCase();
    $('a[href*="-episode-"]').each((_, a) => {
      const linkEl = $(a);
      const fullLink = resolveUrl(activeBaseUrl, linkEl.attr('href') || '');
      if (!fullLink.toLowerCase().includes(slugLower)) return;
      const rawText = linkEl.text().trim();
      const num = parseEpisodeNumber(rawText) || parseEpisodeNumber(fullLink);
      const candidate = {
        epNum: String(num),
        title: rawText || `Episode ${num}`,
        link: fullLink,
        date: '-'
      };
      const key = getEpisodeKey(candidate);
      if (fullLink && num > 0 && !rawEpisodeList.some(e => getEpisodeKey(e) === key)) {
        rawEpisodeList.push(candidate);
      }
    });
  }

  // Deteksi apakah ada Season 2+ yang digabung dengan penomoran ulang (reset ke Ep 01)
  const resetSeasons = detectResetSeasons([...existingEpisodes, ...rawEpisodeList]);
  for (const ep of rawEpisodeList) {
    const season = parseSeasonNumber(ep);
    ep.epNum = formatEpisodeLabel(ep.epNum, season, resetSeasons);
  }

  if (rawEpisodeList.length > 0) {
    const sortedWeb = [...rawEpisodeList].sort(compareEpisodesDesc);
    latestEpisodeFound = sortedWeb[0];
  }

  const newEpisodesToScrape = rawEpisodeList.filter((ep) => {
    const num = parseEpisodeNumber(ep.epNum);
    const season = parseSeasonNumber(ep);
    if (targetFilterEpisodes && targetFilterEpisodes.length > 0) {
      return targetFilterEpisodes.some(f =>
        f.hasSeason ? (f.season === season && f.num === num) : (f.num === num)
      );
    }
    return !existingEpKeys.has(getEpisodeKey(ep));
  });

  console.log(`Total episode di web: ${rawEpisodeList.length}`);
  console.log(`Episode sudah tersimpan: ${existingEpisodes.length}`);
  console.log(`Episode baru yang akan discrape: ${newEpisodesToScrape.length}`);

  if (newEpisodesToScrape.length === 0) {
    console.log('Semua episode sudah tersimpan lengkap. Tidak ada antrean baru.');
    updateMasterDonghuaJson(cleanSlug, latestEpisodeFound);
    if (browser) await browser.close().catch(() => {});
    return;
  }

  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

  const newlyScrapedResults = [];
  let processedCount = 0;
  let lastPushedCount = 0;

  const saveProgress = () => {
    const combinedMap = new Map();
    existingEpisodes.forEach(ep => combinedMap.set(getEpisodeKey(ep), ep));
    newlyScrapedResults.forEach(ep => combinedMap.set(getEpisodeKey(ep), ep));

    const finalSorted = Array.from(combinedMap.values()).sort(compareEpisodesDesc);

    fs.writeFileSync(targetJsonPath, JSON.stringify(finalSorted, null, 2), 'utf-8');
  };

  let queueIndex = 0;

  async function worker(workerId) {
    let workerPage = null;

    while (queueIndex < newEpisodesToScrape.length) {
      const idx = queueIndex++;
      const ep = newEpisodesToScrape[idx];

      let result = await fetchEpisodeDirect(ep);

      if (!result || !result.servers || result.servers.length === 0) {
        if (!browser) {
          browser = await launchBrowser();
        }
        if (!workerPage) {
          workerPage = await createIsolatedPage(browser);
        }
        result = await scrapeEpisodeWithPage(workerPage, ep);
      }

      newlyScrapedResults.push(result);
      processedCount++;
      console.log(`[W-${workerId}] Episode diproses: ${processedCount}/${newEpisodesToScrape.length} (Ep ${ep.epNum})`);

      saveProgress();

      if (processedCount - lastPushedCount >= PUSH_INTERVAL) {
        updateMasterDonghuaJson(cleanSlug, latestEpisodeFound);
        gitPushCheckpoint(cleanSlug, processedCount, newEpisodesToScrape.length);
        lastPushedCount = processedCount;
      }
    }

    if (workerPage) {
      await workerPage.close().catch(() => {});
    }
  }

  const workers = [];
  const activeWorkersCount = Math.min(CONCURRENCY, newEpisodesToScrape.length);
  for (let i = 0; i < activeWorkersCount; i++) {
    workers.push(worker(i + 1));
  }

  await Promise.all(workers);

  if (browser) await browser.close().catch(() => {});

  updateMasterDonghuaJson(cleanSlug, latestEpisodeFound);
  if (processedCount > lastPushedCount) {
    gitPushCheckpoint(cleanSlug, processedCount, newEpisodesToScrape.length);
  }

  console.log(`\nSelesai! Berhasil memproses ${processedCount} episode untuk ${cleanSlug}.json`);
}

run();
