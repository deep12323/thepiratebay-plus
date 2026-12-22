import titleParser from '../vendor/parse-torrent-title/index.js';

const MANIFEST = {
  id: 'com.stremio.thepiratebay.plus',
  version: '1.4.0',
  name: 'ThePirateBay+',
  description: 'Search for movies, series and anime from ThePirateBay',
  catalogs: [],
  resources: ['stream'],
  types: ['movie', 'series'],
  idPrefixes: ['tt'],
  background: 'https://i.imgur.com/t8wVwcg.jpg',
  logo: 'https://i.imgur.com/dPa2clS.png',
};

const CINEMETA_URL = 'https://v3-cinemeta.strem.io';
const APIBAY_URL = 'https://apibay.org';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const CACHE_MAX_AGE = 24 * 60 * 60;
const CACHE_MAX_AGE_EMPTY = 4 * 60 * 60;
const STALE_REVALIDATE_AGE = 4 * 60 * 60;
const STALE_ERROR_AGE = 7 * 24 * 60 * 60;
const EMPTY_OBJECT = {};

const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': '*',
  'access-control-allow-methods': 'GET, HEAD, OPTIONS',
};

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseName(name) {
  try {
    return titleParser.parse(name) || {};
  } catch (e) {
    return {};
  }
}

function isVideoPath(path) {
  return /\.(3g2|3gp|avi|flv|mkv|mk3d|mov|mp2|mp4|m4v|mpe|mpeg|mpg|mpv|webm|wmv|ogm|divx|ts|m2ts|vob|rm|rmvb)$/i.test(path);
}

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function escapeTitle(title, hyphenEscape = true) {
  return String(title).toLowerCase()
      .normalize('NFKD')
      .replace(/[\u0300-\u036F]/g, '')
      .replace(/&/g, 'and')
      .replace(hyphenEscape ? /[.,_+ -]+/g : /[.,_+ ]+/g, ' ')
      .replace(/[^\w- ()]/gi, '')
      .trim();
}

function mostCommonTitle(torrents) {
  const counts = new Map();
  let best = null;
  let bestCount = 0;
  for (const torrent of torrents) {
    const parsed = parseName(torrent.name);
    if (!parsed.title) continue;
    const title = escapeTitle(parsed.title);
    if (!title) continue;
    const count = (counts.get(title) || 0) + 1;
    counts.set(title, count);
    if (count > bestCount) {
      best = title;
      bestCount = count;
    }
  }
  return best;
}

function filterMovieTitles(torrents, movieInfo) {
  if (!movieInfo || !movieInfo.title || !movieInfo.year) return [];
  const title = escapeRegex(movieInfo.title);
  const year = escapeRegex(movieInfo.year);
  const movieRegex = new RegExp(`\\b${title}\\b.*\\b${year}\\b`, 'i');
  return torrents.filter((torrent) => movieRegex.test(escapeTitle(torrent.name)));
}

function canContainEpisode(torrent, seriesInfo, seasonInfoOnly = false) {
  if (seriesInfo.title.length > 50) {
    // tpb title is limited to 60 symbols and may truncate season info
    return seriesInfo.title.includes(escapeTitle(torrent.name));
  }
  const titleInfo = parseName(torrent.name);
  const titleParts = [escapeRegex(seriesInfo.title)];
  if (seriesInfo.communityTitle) {
    titleParts.push(escapeRegex(seriesInfo.communityTitle));
  }
  const titleRegex = new RegExp(`(?:^|\\()(?:${titleParts.join('|')})`, 'i');
  const matchesTitle = seasonInfoOnly || titleRegex.test(escapeTitle(titleInfo.title || ''));
  const matchesSeason = titleInfo.seasons
    && titleInfo.seasons.includes(seriesInfo.season)
    || (!titleInfo.seasons && !!titleInfo.episodes);
  const matchesEpisode = !titleInfo.episodes
    || titleInfo.episodes.includes(seriesInfo.episode)
    || titleInfo.episodes.includes(seriesInfo.absoluteEpisode);
  const isComplete = titleInfo.complete || (!titleInfo.seasons && !titleInfo.episodes);

  return matchesTitle && (matchesEpisode && matchesSeason || isComplete);
}

function containSingleEpisode(torrent, seriesInfo) {
  const titleInfo = parseName(torrent.name);
  return titleInfo.season === seriesInfo.season && titleInfo.episode === seriesInfo.episode;
}

function isCorrectEpisode(torrent, file, seriesInfo) {
  const titleInfo = parseName(file.name);
  let pathSeason = null;
  const season = titleInfo.season;
  const episodes = titleInfo.episodes;

  // the episode may be in a folder containing season number
  if (!season && episodes && (episodes.includes(seriesInfo.episode) || episodes.includes(seriesInfo.absoluteEpisode))) {
    const folders = file.path.split('/');
    const pathInfo = parseName(folders[folders.length - 2] || torrent.name);
    pathSeason = pathInfo.season;
  }

  if (!episodes) {
    return false;
  } else if ((season || pathSeason) === seriesInfo.season && episodes.includes(seriesInfo.episode)) {
    file.season = season || pathSeason;
    file.episode = seriesInfo.episode;
    return true;
  } else if (episodes.includes(seriesInfo.absoluteEpisode)
    && ((!season && !pathSeason || pathSeason === seriesInfo.season)
    || seriesInfo.absoluteEpisode > seriesInfo.episodesInSeason)) {
    file.season = pathSeason;
    file.episode = seriesInfo.absoluteEpisode;
    return true;
  } else if (seriesInfo.episode < 100 && seriesInfo.season > 0 && episodes.includes(seriesInfo.season * 100 + seriesInfo.episode)) {
    file.season = season;
    file.episode = seriesInfo.season * 100 + seriesInfo.episode;
    return true;
  }
  return false;
}

// prune out files not containing episode number in them
// so that we dont explode them to properties unnecessarily later on.
function onlyPossibleEpisodes(files, season, episode, absoluteEpisode) {
  const episodeRegex = (`@${episode}`).slice(-2).replace(/@/g, '0?');
  const absoluteEpisodeRegex = (`@@${absoluteEpisode}`).slice(-3).replace(/@/g, '0?');
  const seasonEpisodeRegex = `${season * 100 + episode}`;
  const fullRegex = new RegExp(`(?:\\D|^)(${episodeRegex}|${absoluteEpisodeRegex}|${seasonEpisodeRegex})\\D`);

  return files.filter((file) => fullRegex.test(file.name));
}

// ---------------------------------------------------------------------------
// Cache (in-memory + Cloudflare Cache API)
// ---------------------------------------------------------------------------

const memCache = new Map();
const MEM_CACHE_MAX = 500;

function memSet(key, value, ttlSec) {
  memCache.set(key, { value, expires: Date.now() + ttlSec * 1000 });
  if (memCache.size > MEM_CACHE_MAX) {
    const oldest = memCache.keys().next().value;
    memCache.delete(oldest);
  }
}

function cacheKeyRequest(key) {
  return new Request(`https://tpb-plus-cache.internal/${encodeURIComponent(key)}`, { method: 'GET' });
}

async function cacheGet(key) {
  const mem = memCache.get(key);
  if (mem && mem.expires > Date.now()) return mem.value;
  if (mem) memCache.delete(key);
  try {
    if (typeof caches !== 'undefined' && caches.default) {
      const hit = await caches.default.match(cacheKeyRequest(key));
      if (hit) {
        const value = await hit.json();
        memSet(key, value, 300);
        return value;
      }
    }
  } catch (e) {
    // cache is best-effort only
  }
  return undefined;
}

async function cacheSet(key, value, ttlSec) {
  memSet(key, value, ttlSec);
  try {
    if (typeof caches !== 'undefined' && caches.default) {
      const response = new Response(JSON.stringify(value), {
        headers: {
          'content-type': 'application/json',
          'cache-control': `public, max-age=${Math.max(60, ttlSec)}`,
        },
      });
      await caches.default.put(cacheKeyRequest(key), response);
    }
  } catch (e) {
    // cache is best-effort only
  }
}

async function cached(key, ttlSec, loader) {
  const hit = await cacheGet(key);
  if (hit !== undefined) return hit;
  const value = await loader();
  if (value !== undefined && value !== null) await cacheSet(key, value, ttlSec);
  return value;
}

// ---------------------------------------------------------------------------
// Network
// ---------------------------------------------------------------------------

async function fetchJson(url, timeoutMs = 7000) {
  const response = await fetch(url, {
    headers: {
      'accept': 'application/json,text/plain,*/*',
      'user-agent': UA,
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    const err = new Error(`HTTP ${response.status}`);
    err.status = response.status;
    throw err;
  }
  return response.json();
}

async function apiBayRequest(endpoint, retries = 1) {
  try {
    return await fetchJson(`${APIBAY_URL}/${endpoint}`, 7000);
  } catch (e) {
    // Do not hammer apibay.org on 429/403 rate limits; retrying immediately
    // amplifies throttling on shared Cloudflare egress IPs.
    const status = e && e.status;
    if (status === 429 || status === 403) {
      throw e;
    }
    if (retries > 0) {
      await sleep(400);
      return apiBayRequest(endpoint, retries - 1);
    }
    throw e;
  }
}

// ---------------------------------------------------------------------------
// ThePirateBay API
// ---------------------------------------------------------------------------

async function tpbSearchRaw(keyword) {
  const data = await apiBayRequest(`q.php?q=${encodeURIComponent(keyword)}&cat=200`);
  if (!Array.isArray(data)) {
    throw new Error('Unexpected TPB response');
  }
  return data
      .map((result) => ({
        id: String(result.id || ''),
        name: String(result.name || ''),
        size: Number(result.size) || 0,
        seeders: Number(result.seeders) || 0,
        infoHash: String(result.info_hash || '').toLowerCase(),
      }))
      .filter((torrent) => torrent.infoHash && torrent.infoHash !== '0000000000000000000000000000000000000000');
}

async function torrentSearch(query, useCache = false, ctx = null) {
  if (!query) return [];
  const keyword = String(query).trim().substring(0, 60);
  if (!keyword) return [];
  const loader = async () => {
    const results = await tpbSearchRaw(keyword);
    console.log(`pirata: ${keyword}=${results.length}`);
    return results;
  };
  try {
    if (useCache) {
      return await cached(`tpb:search:${keyword}`, 6 * 60 * 60, loader);
    }
    return await loader();
  } catch (error) {
    if (ctx) ctx.hadError = true;
    console.log(`failed "${keyword}" query: ${error?.message || error}`);
    return [];
  }
}

async function tpbFiles(torrent, ctx = null) {
  if (!torrent || !torrent.id || torrent.id === '0') return [];
  const cacheKey = `tpb:files:${torrent.id}`;
  try {
    return await cached(cacheKey, 30 * 24 * 60 * 60, async () => {
      const data = await apiBayRequest(`f.php?id=${encodeURIComponent(torrent.id)}`);
      if (!Array.isArray(data) || data.length === 0) throw new Error('No files');
      const first = data[0];
      const firstName = first && first.name && (Array.isArray(first.name) ? first.name[0] : first.name['0']);
      if (typeof firstName === 'string' && firstName.startsWith('Filelist not found')) {
        throw new Error('No files');
      }
      const files = [];
      data.forEach((entry, fileId) => {
        if (!entry || !entry.name || !entry.size) return;
        const rawPath = Array.isArray(entry.name) ? entry.name[0] : entry.name['0'];
        const rawSize = Array.isArray(entry.size) ? entry.size[0] : entry.size['0'];
        if (typeof rawPath !== 'string' || !rawPath) return;
        if (!isVideoPath(rawPath)) return;
        const path = rawPath.replace(/^[^/]+\//, '');
        files.push({
          name: path.replace(/.+\//, ''),
          path,
          index: fileId,
          size: Number(rawSize) || 0,
        });
      });
      return files;
    });
  } catch (e) {
    if (ctx && e?.message !== 'No files') ctx.hadError = true;
    return [];
  }
}

// ---------------------------------------------------------------------------
// Cinemeta metadata
// ---------------------------------------------------------------------------

async function getMetadata(imdbId, type) {
  return cached(`meta:${type}:${imdbId}`, 7 * 24 * 60 * 60, async () => {
    const data = await fetchJson(`${CINEMETA_URL}/meta/${type}/${imdbId}.json`, 7000);
    const meta = data && data.meta;
    if (!meta || !meta.name) throw new Error('Empty Body');
    const result = {
      title: escapeTitle(meta.name),
      year: meta.year,
    };
    if (Array.isArray(meta.videos)) {
      const seasonCounts = new Map();
      for (const video of meta.videos) {
        const season = parseInt(video.season, 10);
        if (!Number.isNaN(season) && season !== 0) {
          seasonCounts.set(season, (seasonCounts.get(season) || 0) + 1);
        }
      }
      if (seasonCounts.size > 0) {
        result.episodeCount = [...seasonCounts.keys()]
            .sort((a, b) => a - b)
            .map((season) => seasonCounts.get(season));
      }
    }
    return result;
  });
}

async function addCommunityTitle(imdbId, communityTitle) {
  // No persistent metadata store without MongoDB; the community title is
  // computed on each request and used for filtering within that request.
  return null;
}

async function seriesMetadata(args) {
  const idInfo = args.id.split(':');
  const imdbId = idInfo[0];
  const season = parseInt(idInfo[1], 10);
  const episode = parseInt(idInfo[2], 10);
  if (!imdbId || Number.isNaN(season) || Number.isNaN(episode)) return null;
  const seasonString = season < 10 ? `0${season}` : `${season}`;
  const episodeString = episode < 10 ? `0${episode}` : `${episode}`;

  const metadata = await getMetadata(imdbId, args.type);
  const hasEpisodeCount = metadata.episodeCount && metadata.episodeCount.length >= season;

  return {
    imdb: imdbId,
    title: metadata.title,
    communityTitle: metadata.communityTitle,
    episodeTitle: `${metadata.title} s${seasonString}e${episodeString}`,
    season,
    episode,
    absoluteEpisode: hasEpisodeCount && metadata.episodeCount.slice(0, season - 1).reduce((a, b) => a + b, episode),
    totalEpisodes: hasEpisodeCount && metadata.episodeCount.reduce((a, b) => a + b, 0),
    episodesInSeason: hasEpisodeCount && metadata.episodeCount[season - 1],
  };
}

async function movieMetadata(args) {
  const metadata = await getMetadata(args.id, args.type);
  return {
    title: metadata.title,
    year: metadata.year,
  };
}

// ---------------------------------------------------------------------------
// Stream formatting
// ---------------------------------------------------------------------------

function joinDetailParts(parts, prefix = '', delimiter = ' ') {
  const filtered = parts.filter((part) => part).join(delimiter);
  return filtered.length > 0 ? `${prefix}${filtered}` : null;
}

function formatSize(size) {
  if (!size) return undefined;
  const i = size === 0 ? 0 : Math.floor(Math.log(size) / Math.log(1024));
  return Number((size / Math.pow(1024, i)).toFixed(2)) + ' ' + ['B', 'kB', 'MB', 'GB', 'TB'][i];
}

function movieStream(torrent) {
  const titleInfo = parseName(torrent.name);
  const title = joinDetailParts(
      [
        joinDetailParts([torrent.name.replace(/[, ]+/g, ' ')]),
        joinDetailParts([titleInfo.resolution, titleInfo.source], '📺 '),
        joinDetailParts([
          joinDetailParts([torrent.seeders], '👤 '),
          joinDetailParts([formatSize(torrent.size)], '💾 '),
        ]),
      ],
      '',
      '\n'
  );

  return {
    name: 'TPB+',
    title: title,
    infoHash: torrent.infoHash,
    tag: titleInfo.resolution,
  };
}

function seriesStream(torrent, episode) {
  const tInfo = parseName(torrent.name);
  const eInfo = parseName(episode.name);
  const sameInfo = tInfo.season === eInfo.season && tInfo.episode && eInfo.episode === tInfo.episode;
  const resolution = tInfo.resolution || eInfo.resolution;
  const quality = tInfo.source || eInfo.source;
  const title = joinDetailParts(
      [
        joinDetailParts([torrent.name.replace(/[, ]+/g, ' ')]),
        joinDetailParts([!sameInfo && episode.name.replace(/[, ]+/g, ' ')]),
        joinDetailParts([resolution, quality], '📺 '),
        joinDetailParts([
          joinDetailParts([torrent.seeders], '👤 '),
          joinDetailParts([formatSize(episode.size)], '💾 '),
        ]),
      ],
      '',
      '\n'
  );

  return {
    name: 'TPB+',
    title: title,
    infoHash: torrent.infoHash,
    fileIdx: episode && episode.index,
    tag: tInfo.resolution || eInfo.resolution,
    behaviorHints: {
      bingeGroup: sameInfo
        ? `tpb+|${resolution || quality}|${eInfo.group}`
        : `tpb+|${torrent.infoHash}`,
    },
  };
}

// ---------------------------------------------------------------------------
// Stream handlers
// ---------------------------------------------------------------------------

async function findEpisodes(torrent, seriesInfo, ctx = null) {
  if (containSingleEpisode(torrent, seriesInfo)) {
    // no need to open torrent containing just the correct episode
    torrent.episodes = [{ name: torrent.name, size: torrent.size }];
    return torrent;
  }

  const season = seriesInfo.season;
  const episode = seriesInfo.episode;
  const absEpisode = seriesInfo.absoluteEpisode;
  try {
    const files = await tpbFiles(torrent, ctx);
    let episodes = onlyPossibleEpisodes(files, season, episode, absEpisode)
        .filter((file) => isCorrectEpisode(torrent, file, seriesInfo))
        .sort((a, b) => a.episode - b.episode);

    // try to prune out extras/samples
    if (episodes.length > 1) {
      const pruned = episodes.filter((ep) => !ep.name.match(/extra|sample/gi));
      if (pruned.length > 0) {
        episodes = pruned;
      }
    }
    // try to detect most probable episode
    if (episodes.length > 1) {
      if (episodes.find((file) => file.season === season && file.episode === absEpisode)) {
        // Episode can follow absolute episode structure but be placed inside a season folder
        episodes = episodes.filter((file) => file.season === season && file.episode === absEpisode);
      } else if (seriesInfo.totalEpisodes && episodes.find((file) => file.episode > seriesInfo.totalEpisodes)) {
        // in case we have combined season and episode naming like 101
        // we want to differentiate later seasons from absolute episodes
        episodes = episodes.filter((file) => file.episode > seriesInfo.totalEpisodes);
      } else {
        // in case of absolute episode both 001 and 101 for S01E01 are valid
        // but if both of these cases are present we only want the 001
        // so we take the min from available episodes
        episodes = episodes.filter((file) => file.episode <= episodes[0].episode);
      }
    }

    torrent.episodes = episodes.length > 0 ? episodes : null;
    return torrent;
  } catch (e) {
    console.log(`failed opening: ${torrent.name}:${torrent.seeders}`);
    torrent.episodes = null;
    return torrent;
  }
}

async function seriesStreamHandler(args, ctx = null) {
  const seriesInfo = await seriesMetadata(args).catch(() => EMPTY_OBJECT);
  if (!seriesInfo.title) {
    if (ctx) ctx.hadError = true;
    return [];
  }

  // Query IMDb ID first (cached across episodes) to avoid unnecessary burst
  // traffic against apibay.org, then fall back to title/episode queries if needed.
  const imdbResults = await torrentSearch(seriesInfo.imdb, true, ctx);
  const allResults = [imdbResults];

  if (!seriesInfo.communityTitle) {
    const communityTitle = mostCommonTitle(imdbResults);
    if (communityTitle && communityTitle !== seriesInfo.title) {
      console.log(`found communityTitle=${communityTitle};`);
      seriesInfo.communityTitle = communityTitle;
      await addCommunityTitle(seriesInfo.imdb, communityTitle);
    }
  }

  const imdbSeeded = imdbResults.filter((torrent) => torrent.seeders > 0);
  if (imdbSeeded.length < 10) {
    const extraQueries = [
      torrentSearch(seriesInfo.title, true, ctx),
      torrentSearch(seriesInfo.episodeTitle, true, ctx),
    ];
    if (seriesInfo.communityTitle) {
      extraQueries.push(torrentSearch(seriesInfo.communityTitle, true, ctx));
    }
    const extraResults = await Promise.all(extraQueries);
    allResults.push(...extraResults);
  }

  const candidates = uniqueBy(
      allResults.flat(),
      (torrent) => torrent.infoHash
  )
      .filter((torrent) => torrent.seeders > 0)
      .filter((torrent) => canContainEpisode(torrent, seriesInfo, imdbResults.includes(torrent)))
      .sort((a, b) => b.seeders - a.seeders)
      .slice(0, 10);

  // Open candidate filelists with limited concurrency (2 at a time) to avoid
  // triggering apibay.org 429 rate limits.
  const torrents = [];
  for (let i = 0; i < candidates.length; i += 2) {
    const batch = candidates.slice(i, i + 2);
    const opened = await Promise.all(batch.map((torrent) => findEpisodes(torrent, seriesInfo, ctx)));
    torrents.push(...opened);
    const streamCount = torrents
        .filter((torrent) => torrent.episodes)
        .reduce((acc, torrent) => acc + Math.min(torrent.episodes.length, 3), 0);
    if (streamCount >= 6) break;
  }

  return torrents
      .filter((torrent) => torrent.episodes)
      .flatMap((torrent) => torrent.episodes
          .map((episode) => seriesStream(torrent, episode))
          .slice(0, 3))
      .filter((stream) => stream.infoHash);
}

async function movieStreamHandler(args, ctx = null) {
  // Query IMDb ID first (cached) to cut apibay.org request volume in half for
  // popular movies that already return plenty of seeded results.
  const imdbResults = await torrentSearch(args.id, true, ctx);
  const imdbSeeded = uniqueBy(imdbResults, (torrent) => torrent.infoHash)
      .filter((torrent) => torrent.seeders > 0);

  let results = imdbResults;
  if (imdbSeeded.length < 4) {
    const movieInfo = await movieMetadata(args).catch(() => EMPTY_OBJECT);
    if (movieInfo.title) {
      const titleResults = await torrentSearch(movieInfo.title, true, ctx);
      results = [...imdbResults, ...filterMovieTitles(titleResults, movieInfo)];
    }
  }

  return uniqueBy(results, (torrent) => torrent.infoHash)
      .filter((torrent) => torrent.seeders > 0)
      .sort((a, b) => b.seeders - a.seeders)
      .slice(0, 4)
      .map((torrent) => movieStream(torrent));
}

function uniqueBy(items, keyFn) {
  const seen = new Set();
  const result = [];
  for (const item of items) {
    const key = keyFn(item);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(item);
  }
  return result;
}

async function handleStream(type, id) {
  const cacheKey = `stream:${type}:${id}`;
  const hit = await cacheGet(cacheKey);
  if (hit && Array.isArray(hit.streams)) return { payload: hit, transientError: false };

  const ctx = { hadError: false };
  let streams = [];
  try {
    if (type === 'movie') {
      streams = await movieStreamHandler({ type, id }, ctx);
    } else if (type === 'series') {
      streams = await seriesStreamHandler({ type, id }, ctx);
    }
  } catch (error) {
    ctx.hadError = true;
    console.log(`Failed request ${id}: ${error?.message || error}`);
    streams = [];
  }

  const transientError = streams.length === 0 && ctx.hadError;
  const payload = {
    streams,
    cacheMaxAge: streams.length ? CACHE_MAX_AGE : (transientError ? 0 : CACHE_MAX_AGE_EMPTY),
    staleRevalidate: transientError ? 0 : STALE_REVALIDATE_AGE,
    staleError: transientError ? 0 : STALE_ERROR_AGE,
  };
  if (!transientError) {
    await cacheSet(cacheKey, payload, streams.length ? 48 * 60 * 60 : 10 * 60);
  }
  return { payload, transientError };
}

// ---------------------------------------------------------------------------
// Landing page
// ---------------------------------------------------------------------------

function landingPage(origin) {
  const installUrl = `${origin}/manifest.json`;
  const webUrl = `https://web.stremio.com/#/addons?addon=${encodeURIComponent(installUrl)}`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ThePirateBay+ · Stremio Addon</title>
<style>
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    color: #eef2f7;
    background: linear-gradient(135deg, #0b1220 0%, #16243b 55%, #0d1b2a 100%);
    padding: 24px;
  }
  .card {
    width: 100%; max-width: 560px; background: rgba(13, 22, 38, .86);
    border: 1px solid rgba(255,255,255,.12); border-radius: 20px; padding: 34px 30px;
    box-shadow: 0 20px 60px rgba(0,0,0,.45); text-align: center;
  }
  .logo { width: 92px; height: 92px; border-radius: 22px; object-fit: cover; margin-bottom: 16px; background:#1e2e47; }
  h1 { margin: 0 0 8px; font-size: 30px; letter-spacing: -.5px; }
  p { margin: 0 auto 22px; color: #b8c5d9; line-height: 1.55; max-width: 440px; }
  .buttons { display: flex; gap: 12px; flex-wrap: wrap; justify-content: center; margin-bottom: 22px; }
  .btn {
    display: inline-flex; align-items: center; justify-content: center; gap: 8px;
    padding: 12px 20px; border-radius: 12px; font-weight: 700; font-size: 15px;
    text-decoration: none; transition: transform .15s ease, opacity .15s ease;
    min-width: 150px;
  }
  .btn:hover { transform: translateY(-1px); opacity: .95; }
  .btn-primary { background: #7b5cff; color: white; }
  .btn-secondary { background: rgba(255,255,255,.1); color: #eef2f7; border: 1px solid rgba(255,255,255,.18); }
  .url-box {
    display: flex; gap: 8px; align-items: center; text-align: left;
    background: rgba(255,255,255,.06); border: 1px solid rgba(255,255,255,.12);
    border-radius: 12px; padding: 10px 12px; margin-bottom: 14px;
  }
  .url-box code { flex: 1; font-size: 12.5px; color: #9fe3c2; word-break: break-all; }
  .copy-btn {
    background: rgba(255,255,255,.1); color: #eef2f7; border: 1px solid rgba(255,255,255,.18);
    border-radius: 8px; padding: 7px 10px; font-size: 12px; cursor: pointer; white-space: nowrap;
  }
  .hint { font-size: 12.5px; color: #8fa0b8; margin: 0; }
</style>
</head>
<body>
  <main class="card">
    <img class="logo" src="https://i.imgur.com/dPa2clS.png" alt="ThePirateBay+ logo">
    <h1>ThePirateBay+</h1>
    <p>Search for movies, series and anime from ThePirateBay directly inside Stremio. Powered by a rebuilt Cloudflare Pages instance.</p>
    <div class="buttons">
      <a class="btn btn-primary" href="stremio://${origin.replace(/^https?:\/\//, '')}/manifest.json">Install in Stremio</a>
      <a class="btn btn-secondary" href="${webUrl}" target="_blank" rel="noopener">Open in Stremio Web</a>
    </div>
    <div class="url-box">
      <code id="manifestUrl">${installUrl}</code>
      <button class="copy-btn" type="button" onclick="navigator.clipboard&&navigator.clipboard.writeText(document.getElementById('manifestUrl').textContent)">Copy URL</button>
    </div>
    <p class="hint">You can also paste the manifest URL manually in Stremio → Addons → Install from URL.</p>
  </main>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

export async function onRequest(context) {
  const { request } = context;
  try {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return jsonResponse({ error: 'Method not allowed' }, 405);
    }

    const url = new URL(request.url);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';

    if (pathname === '/' || pathname === '/index.html') {
      return new Response(landingPage(url.origin), {
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'public, max-age=300',
          ...CORS_HEADERS,
        },
      });
    }

    if (pathname === '/manifest.json') {
      return jsonResponse(MANIFEST, 200, { 'cache-control': 'public, max-age=3600' });
    }

    const streamMatch = pathname.match(/^\/stream\/(movie|series)\/(.+)\.json$/);
    if (streamMatch) {
      const type = streamMatch[1];
      const id = decodeURIComponent(streamMatch[2]);
      if (!/tt\d+/i.test(id)) {
        return jsonResponse({ streams: [] });
      }
      const { payload, transientError } = await handleStream(type, id);
      const extraHeaders = transientError
        ? { 'cache-control': 'no-store', 'x-tpb-upstream-error': '1' }
        : {};
      return jsonResponse(payload, 200, extraHeaders);
    }

    if (pathname === '/health' || pathname === '/healthz') {
      return jsonResponse({ ok: true, addon: MANIFEST.name, version: MANIFEST.version });
    }

    return jsonResponse({ error: 'Not found' }, 404);
  } catch (error) {
    console.log(`Unhandled error: ${error?.stack || error}`);
    return jsonResponse({ streams: [], err: 'internal' }, 200);
  }
}
