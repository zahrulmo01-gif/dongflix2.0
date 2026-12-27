import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';
import * as cheerio from 'cheerio';
import {
  MIRROR_DOMAINS,
  parseEpisodeNumber,
  parseSeasonNumber,
  getEpisodeKey,
  detectResetSeasons,
  compareEpisodesDesc,
  formatMasterEpisode
} from './episode-utils.js';

const SKIP_GIT_PUSH = process.env.SKIP_GIT_PUSH === '1' || process.argv.includes('--no-push');

function gitCommitAndPush(slug, epLabel) {
  if (SKIP_GIT_PUSH) {
    console.log(`  ℹ️ Git commit/push dilewati (SKIP_GIT_PUSH / --no-push).`);
    return;
  }

  try {
    console.log(`  💾 Menyimpan & commit perubahan untuk ${slug}...`);
    execSync('git config --local user.email "action@github.com"', { stdio: 'ignore' });
    execSync('git config --local user.name "GitHub Action Bot"', { stdio: 'ignore' });
    execSync(`git add donghua/donghua.json donghua/episodes/${slug}.json`, { stdio: 'ignore' });

    const status = execSync('git status --porcelain').toString().trim();
    if (status) {
      execSync(`git commit -m "Auto Update: ${slug} (${epLabel}) [skip ci]"`, { stdio: 'inherit' });

      try {
        execSync('git pull --rebase origin main', { stdio: 'inherit' });
      } catch (_) {
        execSync('git pull --rebase', { stdio: 'inherit' });
      }

      execSync('git push origin main', { stdio: 'inherit' });
      console.log(`  🚀 Berhasil push ke GitHub untuk ${slug}!`);
    } else {
      console.log(`  ℹ️ Tidak ada perubahan file untuk di-push.`);
    }
  } catch (err) {
    console.warn(`  ⚠️ Gagal git push otomatis: ${err.message}`);
    try {
      execSync('git rebase --abort', { stdio: 'ignore' });
    } catch (_) {}
  }
}

async function fetchHtmlWithTimeout(url, timeoutMs = 15000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
      }
    });
    clearTimeout(timeout);
    if (res.status === 403 || res.status === 525 || res.status === 503) {
      return { html: null, domainBlocked: true };
    }
    if (!res.ok) return { html: null, domainBlocked: false };
    const html = await res.text();
    if (html.includes('Just a moment...') || html.includes('challenge-running')) {
      return { html: null, domainBlocked: true };
    }
    return { html, domainBlocked: false };
  } catch (_) {
    clearTimeout(timeout);
    return { html: null, domainBlocked: true };
  }
}

async function getWebEpisodeInfo(slug) {
  const slugAliases = {
    'renegade-immortal': ['xian-ni', 'xian-ni-sub-indo', 'renegade-immortal-sub-indo'],
    'perfect-world': ['wanmei-shijie', 'perfect-world-sub-indo'],
    'battle-through-the-heavens': ['doupo-cangqiong', 'btth'],
    'swallowed-star': ['tunshi-xingkong'],
    'soul-land': ['douluo-dalu'],
    'soul-land-2': ['douluo-dalu-2'],
    'against-the-gods': ['nitian-xie-shen'],
    'shrouding-the-heavens': ['zhetian'],
    'tales-of-herding-gods': ['mudushenji', 'mu-du-shen-ji'],
    'beyond-times-gaze': ['guang-yin-zhi-wai', 'guangyin-zhi-wai']
  };

  const possible = [slug];
  if (slugAliases[slug]) possible.push(...slugAliases[slug]);
  if (!slug.endsWith('-sub-indo')) possible.push(`${slug}-sub-indo`);

  const targets = [];
  for (const domain of MIRROR_DOMAINS) {
    for (const s of possible) {
      targets.push({ domain, url: `${domain}/donghua/${s}/` });
      targets.push({ domain, url: `${domain}/series/${s}/` });
      targets.push({ domain, url: `${domain}/${s}/` });
      targets.push({ domain, url: `${domain}/anime/${s}/` });
    }
  }

  const blockedDomains = new Set();

  for (const target of targets) {
    if (blockedDomains.has(target.domain)) continue;
    const { html, domainBlocked } = await fetchHtmlWithTimeout(target.url);
    if (domainBlocked) {
      blockedDomains.add(target.domain);
      continue;
    }
    if (!html) continue;

    const $ = cheerio.load(html);
    const episodes = [];

    $('.eplister ul li, .episodelist ul li, ul.clstyle li, .bxcl ul li, ul[class*="episode"] li').each((_, el) => {
      const item = $(el);
      const linkEl = item.find('a');
      const link = linkEl.attr('href') || '';
      const epNum = item.find('.epl-num, .epx, .centang').text().trim() || linkEl.text().trim();
      const title = item.find('.epl-title').text().trim() || linkEl.attr('title') || epNum;

      if (link && parseEpisodeNumber(epNum) > 0) {
        episodes.push({ epNum, title, link });
      }
    });

    let epFound = '';
    $('.lastend .inep, .episodegap, .epcur, .epcurlast, div').each((_, el) => {
      const txt = $(el).text().trim();
      if (txt.includes('Episode Baru')) {
        const match = txt.match(/Episode\s*Baru[\s\S]*?(?:Episode\s*)?(\d+[\w.-]*)/i);
        if (match && match[1]) epFound = match[1].trim();
      }
    });

    if (episodes.length > 0) {
      const sorted = [...episodes].sort(compareEpisodesDesc);
      const resetSeasons = detectResetSeasons(sorted);
      const latestFormatted = formatMasterEpisode(sorted[0], resetSeasons);
      return {
        episodes: sorted,
        keys: new Set(sorted.map(getEpisodeKey)),
        totalEpisodes: sorted.length,
        latestEpisode: sorted[0],
        latestEpRaw: latestFormatted.displayEpisode
      };
    }

    if (epFound) {
      return {
        episodes: [],
        keys: new Set(),
        totalEpisodes: 0,
        latestEpisode: null,
        latestEpRaw: epFound
      };
    }
  }

  return null;
}

// Cek apakah ada filter slug pilihan
let targetSelectedSlugs = null;
const slugsArg = process.argv.find(arg => arg.startsWith('--slugs='));
if (slugsArg) {
  const rawList = slugsArg.split('=')[1];
  if (rawList) {
    targetSelectedSlugs = new Set(
      rawList.split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
    );
  }
}

async function main() {
  console.log('=== Memulai Scrape Donghua ===');

  const masterPath = path.resolve('donghua/donghua.json');
  if (!fs.existsSync(masterPath)) {
    console.error('File donghua/donghua.json tidak ditemukan!');
    process.exit(1);
  }

  let donghuaList = [];
  try {
    donghuaList = JSON.parse(fs.readFileSync(masterPath, 'utf-8'));
  } catch (e) {
    console.error('Format donghua.json rusak:', e.message);
    process.exit(1);
  }

  // Jika ada pilihan slug dari checklist admin, filter donghuaList
  if (targetSelectedSlugs && targetSelectedSlugs.size > 0) {
    donghuaList = donghuaList.filter(d => targetSelectedSlugs.has(String(d.slug).toLowerCase()));
    console.log(`🎯 Mode Pilihan Terpilih Aktif: Memproses ${donghuaList.length} donghua terpilih.`);
  }

  const episodesDir = path.resolve('donghua/episodes');
  if (!fs.existsSync(episodesDir)) fs.mkdirSync(episodesDir, { recursive: true });

  const total = donghuaList.length;
  console.log(`Total judul yang akan diperiksa: ${total}`);

  for (let i = 0; i < total; i++) {
    const item = donghuaList[i];
    const slug = item.slug;
    console.log(`\n[${i + 1}/${total}] Memeriksa: ${item.title} (${slug})`);

    const epFilePath = path.join(episodesDir, `${slug}.json`);
    let localEpisodes = [];

    if (fs.existsSync(epFilePath)) {
      try {
        const epData = JSON.parse(fs.readFileSync(epFilePath, 'utf-8'));
        if (Array.isArray(epData)) localEpisodes = epData;
      } catch (_) {}
    }

    const sortedLocal = [...localEpisodes].sort(compareEpisodesDesc);
    const localResetSeasons = detectResetSeasons(sortedLocal);
    const localLatest = sortedLocal.length > 0 ? formatMasterEpisode(sortedLocal[0], localResetSeasons) : null;
    const localEpKeys = new Set(localEpisodes.map(getEpisodeKey));
    const localHighestEp = sortedLocal.length > 0 ? parseEpisodeNumber(sortedLocal[0].episode) : 0;

    const webInfo = await getWebEpisodeInfo(slug);
    let missingCount = 0;
    if (webInfo && webInfo.keys.size > 0) {
      for (const key of webInfo.keys) {
        if (!localEpKeys.has(key)) missingCount++;
      }
    }

    const webHighestEp = webInfo ? parseEpisodeNumber(webInfo.latestEpRaw) : 0;

    console.log(`  - Episode Lokal : ${localLatest ? `${localLatest.displayEpisode} (${localEpisodes.length} ep)` : 'Belum discrape'}`);
    console.log(`  - Episode di Web: ${webInfo ? `${webInfo.latestEpRaw}${webInfo.totalEpisodes > 0 ? ` (${webInfo.totalEpisodes} ep, ${missingCount} baru)` : ''}` : 'Tidak terdeteksi'}`);

    // Jika mode checklist terpilih, selalu jalankan scrape untuk donghua tersebut
    const isTargetSelected = targetSelectedSlugs && targetSelectedSlugs.has(String(slug).toLowerCase());
    const hasNewWebEpisodes = missingCount > 0 || (webInfo && webInfo.totalEpisodes === 0 && webHighestEp > localHighestEp);

    if (isTargetSelected || hasNewWebEpisodes || localEpisodes.length === 0) {
      console.log(`  🚀 Memulai proses scrape episode untuk ${slug}...`);

      try {
        const extraFlag = SKIP_GIT_PUSH ? ' --no-push' : '';
        execSync(`node admin/scraper-episodes.js ${slug}${extraFlag}`, { stdio: 'inherit' });

        let formatted = null;

        if (fs.existsSync(epFilePath)) {
          try {
            const savedEps = JSON.parse(fs.readFileSync(epFilePath, 'utf-8'));
            if (Array.isArray(savedEps) && savedEps.length > 0) {
              const sortedSaved = [...savedEps].sort(compareEpisodesDesc);
              const resetSeasons = detectResetSeasons(sortedSaved);
              formatted = formatMasterEpisode(sortedSaved[0], resetSeasons);
            }
          } catch (_) {}
        }

        if (!formatted && webInfo && webInfo.latestEpisode) {
          formatted = formatMasterEpisode(webInfo.latestEpisode);
        }

        const currentMaster = JSON.parse(fs.readFileSync(masterPath, 'utf-8'));
        const targetIndex = currentMaster.findIndex(d => d.slug === slug);

        if (targetIndex > -1) {
          const [updatedItem] = currentMaster.splice(targetIndex, 1);
          if (!formatted) {
            formatted = formatMasterEpisode(updatedItem['latest-episode'] || updatedItem.episode || '1');
          }

          updatedItem['latest-episode'] = formatted.latestEpisode;
          updatedItem.episode = formatted.displayEpisode;
          updatedItem.updated_at = new Date().toISOString();

          currentMaster.unshift(updatedItem);
          fs.writeFileSync(masterPath, JSON.stringify(currentMaster, null, 2), 'utf-8');

          gitCommitAndPush(slug, formatted.displayEpisode);
        }

      } catch (err) {
        console.error(`  ❌ Gagal memproses ${slug}: ${err.message}`);
        console.log(`  ➡️ Melanjutkan ke donghua berikutnya...`);
      }
    } else {
      console.log(`  ✅ Sudah up-to-date. Lewati.`);
    }
  }

  console.log('\n=== Semua donghua selesai diperiksa! ===');
}

main();
