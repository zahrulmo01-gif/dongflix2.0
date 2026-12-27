export const MIRROR_DOMAINS = [
  'https://anichin.co',
  'https://anichin.my',
  'https://anichin.moe',
  'https://donghive.vip',
  'https://donghub.vip',
  'https://nontondonghua.com',
  'https://anichin.site',
  'https://anichin.vip',
  'https://anichin.top',
  'https://anichin.dev',
  'https://anichin.club',
  'https://anichin.xyz'
];

export function parseEpisodeNumber(epString) {
  if (!epString || epString === 'null' || epString === null) return 0;
  const cleaned = String(epString)
    .replace(/\b(?:season|s)[\s-]*0*\d+\b/gi, '')
    .trim();
  const match = cleaned.match(/(\d+(\.\d+)?)/);
  return match ? parseFloat(match[1]) : 0;
}

export function parseSeasonNumber(input) {
  if (!input) return 1;

  if (typeof input === 'string') {
    const m = input.match(/\b(?:season|s)[\s-]*0*(\d+)\b/i);
    return m ? parseInt(m[1], 10) : 1;
  }

  const epLabel = String(input.episode ?? input.epNum ?? '');
  const labelMatch = epLabel.match(/\b(?:season|s)[\s-]*0*(\d+)\b/i);
  if (labelMatch) return parseInt(labelMatch[1], 10);

  const title = String(input.title ?? '');
  const titleMatch =
    title.match(/\bseason\s*0*(\d+)\b/i) ||
    title.match(/\bS0*(\d+)\s*(?:Ep|Episode)\b/i);
  if (titleMatch) return parseInt(titleMatch[1], 10);

  const link = String(input.link ?? '');
  if (link) {
    const pathname = normalizeEpisodePath(link);
    const linkMatch =
      pathname.match(/(?:^|[\/_-])season[-_]?0*(\d+)(?:[\/_-]|$)/i) ||
      pathname.match(/(?:^|[\/_-])s0*(\d+)[-_]?ep(?:isode)?/i);
    if (linkMatch) return parseInt(linkMatch[1], 10);
  }

  return 1;
}

export function normalizeEpisodePath(link) {
  if (!link) return '';
  try {
    const url = new URL(link);
    return url.pathname.replace(/^\/+|\/+$/g, '').toLowerCase();
  } catch (_) {
    return String(link)
      .replace(/^https?:\/\/[^/]+/i, '')
      .replace(/[?#].*$/, '')
      .replace(/^\/+|\/+$/g, '')
      .toLowerCase();
  }
}

export function getEpisodeKey(ep) {
  if (!ep) return '';
  const season = parseSeasonNumber(ep);
  const epNum = parseEpisodeNumber(ep.episode ?? ep.epNum);
  if (epNum > 0) {
    return `s${season}-e${epNum}`;
  }
  const pathKey = normalizeEpisodePath(ep.link);
  if (pathKey) return `path:${pathKey}`;
  return `raw:${String(ep.episode ?? ep.epNum ?? '').trim().toLowerCase()}`;
}

export function detectResetSeasons(episodes) {
  const bySeason = new Map();
  for (const ep of episodes) {
    const season = parseSeasonNumber(ep);
    const epNum = parseEpisodeNumber(ep.episode ?? ep.epNum);
    if (epNum <= 0) continue;

    if (!bySeason.has(season)) {
      bySeason.set(season, { min: epNum, max: epNum });
    } else {
      const stats = bySeason.get(season);
      if (epNum < stats.min) stats.min = epNum;
      if (epNum > stats.max) stats.max = epNum;
    }
  }

  const seasons = Array.from(bySeason.keys()).sort((a, b) => a - b);
  const resetSeasons = new Set();
  if (seasons.length <= 1) return resetSeasons;

  let prevMax = bySeason.get(seasons[0]).max;
  for (let i = 1; i < seasons.length; i++) {
    const s = seasons[i];
    const stats = bySeason.get(s);
    if (stats.min <= prevMax) {
      resetSeasons.add(s);
    }
    if (stats.max > prevMax) {
      prevMax = stats.max;
    }
  }

  return resetSeasons;
}

export function formatEpisodeLabel(rawEpNum, season, resetSeasons) {
  const cleanLabel = String(rawEpNum || '').trim();
  if (season > 1 && resetSeasons && resetSeasons.has(season)) {
    if (!/^\s*s\d+\b/i.test(cleanLabel)) {
      return `S${season} ${cleanLabel}`;
    }
  }
  return cleanLabel;
}

export function compareEpisodesDesc(a, b) {
  const seasonDiff = parseSeasonNumber(b) - parseSeasonNumber(a);
  if (seasonDiff !== 0) return seasonDiff;
  return parseEpisodeNumber(b.episode ?? b.epNum) - parseEpisodeNumber(a.episode ?? a.epNum);
}

export function formatMasterEpisode(latestEp, resetSeasons = null) {
  if (!latestEp) {
    return { latestEpisode: '1', displayEpisode: 'Ep 1' };
  }

  const rawLabel = typeof latestEp === 'string'
    ? latestEp
    : String(latestEp.episode ?? latestEp.epNum ?? '');
  const epNum = parseEpisodeNumber(rawLabel);
  const season = parseSeasonNumber(latestEp);
  const hasSeasonPrefix = /^\s*s\d+\b/i.test(rawLabel);
  const isReset = hasSeasonPrefix || (resetSeasons && resetSeasons.has(season));

  const safeNum = epNum > 0 ? String(epNum) : '1';
  if (season > 1 && isReset) {
    return {
      latestEpisode: `S${season} ${safeNum}`,
      displayEpisode: `S${season} Ep ${safeNum}`
    };
  }

  return {
    latestEpisode: safeNum,
    displayEpisode: `Ep ${safeNum}`
  };
}
