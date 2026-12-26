// 爱美剧站源模块 v1.0
// 站点是 MacCMS（mxone 皮肤，导航 /vodshow/<type>-----------.html）。
// 标准采集接口 /api.php/provide/vod/ 被边缘网关单独挡掉（一律 503 upstream connect error），
// 所以全部走 HTML 解析，播放地址靠 /amj-play.php 用 token 换。
//
// 页面与接口：
//   GET  /vodshow/<type>-----------.html            分类第 1 页
//   GET  /vodshow/<type>--------<page>---.html      分类第 N 页
//   GET  /label/today.html                          今日更新第 1 页
//   GET  /label/today/page/<page>.html              今日更新第 N 页
//   GET  /label/rank.html                           排行榜（5 个榜单同一页）
//   GET  /vodsearch/<wd>-------------.html          搜索第 1 页
//   GET  /vodsearch/<wd>----------<page>---.html    搜索第 N 页
//   GET  /voddetail/<id>.html                       详情
//   GET  /vodplay/<id>-<sid>-<nid>.html             播放页（内含加密 token）
//   POST /amj-play.php  token=<token>               → {"url":"...","type":"mp4"}
//
// 三个必须知道的坑：
//   1. 播放地址在 #amj-player-data 里是 encrypt:4 的不可解密密文，前端自己也解不了
//      （artplayer-runtime 里 encrypt>2 直接抛「暂不支持此地址加密方式」），
//      真正的明文只能由 /amj-play.php 服务端换出来。
//   2. amj<N>.com 是同一批后端前面的数百个入口，随时大批 503，单域名不可信，
//      必须每次请求都做多域名重试；偶发 200 的 17k/24k 字节页面是域名停靠页，要按内容校验丢弃。
//   3. 「福利」分类（type 124）在网页端 302 或 404，是 APP 专属，模块不列。

const SITE = {
  name: "爱美剧",
  userAgent:
    "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36",
  pageSize: 24,
};

const HOST_COUNT = 100;
const MAX_HOST_TRIES = 7;
const PAGE_TIMEOUT_MS = 5000;
const LAST_HOST_KEY = "aimeiju-last-host";
const HOST_CACHE_TTL = 30 * 60 * 1000;

// 实测较常命中的入口，排在扫描队列前面
const WARM_HOSTS = [
  "https://amj26.com",
  "https://amj47.com",
  "https://amj48.com",
  "https://amj50.com",
  "https://amj10.com",
  "https://amj27.com",
  "https://amj31.com",
  "https://amj33.com",
  "https://amj34.com",
  "https://amj35.com",
  "https://amj37.com",
  "https://amj38.com",
  "https://amj41.com",
  "https://amj65.com",
  "https://amj73.com",
  "https://amj75.com",
  "https://amj76.com",
  "https://amj77.com",
  "https://amj78.com",
  "https://amj79.com",
  "https://amj80.com",
  "https://amj81.com",
  "https://amj82.com",
  "https://amj83.com",
  "https://amj84.com",
  "https://amj85.com",
  "https://amj15.com",
  "https://amj17.com",
  "https://amj12.com",
  "https://amj96.com",
];

// 网页导航里的频道，顺序与站点一致
const CHANNELS = [
  { id: "movie", name: "电影", type: "1" },
  { id: "tv", name: "连续剧", type: "2" },
  { id: "short", name: "短剧", type: "126" },
  { id: "anime", name: "动漫", type: "4" },
  { id: "variety", name: "综艺", type: "3" },
  { id: "today", name: "今日更新" },
  { id: "rank", name: "排行榜" },
];

let activeBase = "";

// 刚失败的入口记一下，60 秒内不再排到队首，免得反复撞同一个死节点
let badHosts = {};

function markBad(base) {
  badHosts[base] = Date.now();
}

function isBad(base) {
  const stamp = badHosts[base];
  return !!stamp && Date.now() - stamp < 60000;
}

function readCache(key) {
  try {
    const raw = host.cacheGet(key);
    return raw ? String(raw) : "";
  } catch (failure) {
    return "";
  }
}

function writeCache(key, value, ttlMs) {
  try {
    host.cacheSet(key, value, ttlMs);
  } catch (failure) {
    // 缓存不可用不影响功能
  }
}

function shuffle(items) {
  const out = items.slice();
  for (let index = out.length - 1; index > 0; index--) {
    const pick = Math.floor(Math.random() * (index + 1));
    const tmp = out[index];
    out[index] = out[pick];
    out[pick] = tmp;
  }
  return out;
}

// 上次成功的域名优先 → 预热列表 → 其余入口打乱
function hostQueue() {
  const queue = [];
  const push = function (base) {
    if (base && queue.indexOf(base) < 0) {
      queue.push(base);
    }
  };
  push(activeBase);
  push(readCache(LAST_HOST_KEY));
  for (const base of WARM_HOSTS) {
    push(base);
  }
  const rest = [];
  for (let index = 1; index <= HOST_COUNT; index++) {
    const base = "https://amj" + index + ".com";
    if (queue.indexOf(base) < 0) {
      rest.push(base);
    }
  }
  for (const base of shuffle(rest)) {
    queue.push(base);
  }
  const live = [];
  for (const base of queue) {
    if (!isBad(base)) {
      live.push(base);
    }
  }
  return live.slice(0, 80);
}

// 域名停靠页 / 网关错误页的特征，命中即丢弃
const JUNK_MARKERS = [
  "upstream connect error",
  "no-cache, no-store",
  "彩霸王",
  "AMJ Surveys",
  "<title>Domain",
];

function looksJunk(text) {
  if (!text || text.length < 2000) {
    return true;
  }
  for (const marker of JUNK_MARKERS) {
    if (text.indexOf(marker) >= 0) {
      return true;
    }
  }
  return false;
}

function requireText(needle) {
  return function (text) {
    return text.indexOf(needle) >= 0;
  };
}

// 依次换域名请求，命中校验通过的内容就返回。
// 站点是间歇性的：整批入口会在几秒内同时 503，过一会儿又恢复，
// 所以一轮打完要退避再打，最多三轮。
function fetchPage(pathBuilder, validate) {
  const path = pathBuilder();
  // 站点是整体通、整体断的：同一时刻换域名没用，所以每轮只快速探几个入口，
  // 确认全挂就退避等待，等窗口开了再打。
  const rounds = 6;
  const delays = [800, 1300, 1800, 2400, 3000];
  let lastError = null;
  let notFound = 0;
  for (let round = 0; round < rounds; round++) {
    const queue = hostQueue();
    let tried = 0;
    let dead = 0;
    for (const base of queue) {
      if (tried >= MAX_HOST_TRIES || dead >= 5) {
        break;
      }
      tried++;
      let response = null;
      try {
        response = host.fetch({
          url: base + path,
          method: "GET",
          headers: {
            Accept: "text/html,application/xhtml+xml",
            "User-Agent": SITE.userAgent,
          },
          timeoutMs: PAGE_TIMEOUT_MS,
          acceptStatus: [404, 410],
        });
      } catch (failure) {
        lastError = failure;
        markBad(base);
        dead++;
        continue;
      }
      const status = Number(response.status || 0);
      const text = String(response.body || "");
      if (status === 503 || status === 502 || status === 500 || status === 504) {
        markBad(base);
        dead++;
        continue;
      }
      // 单个入口的 404 多半是停靠域名或坏节点，先记账换下一个，别一口咬定页面没了
      if (status === 404 || status === 410) {
        markBad(base);
        notFound++;
        continue;
      }
      if (status !== 200 || looksJunk(text) || (validate && !validate(text))) {
        continue;
      }
      activeBase = base;
      writeCache(LAST_HOST_KEY, base, HOST_CACHE_TTL);
      return { base: base, text: text };
    }
    if (round + 1 < rounds) {
      const wait = delays[Math.min(round, delays.length - 1)];
      try {
        host.sleep(wait);
      } catch (failure) {
        // 宿主不支持 sleep 就直接进下一轮
      }
    }
  }
  if (notFound >= 2) {
    const gone = new Error(SITE.name + "页面不存在（可能已下线）");
    gone.notFound = true;
    throw gone;
  }
  const error = new Error(SITE.name + "暂时连不上，站点当前不稳定，请稍后重试");
  error.network = true;
  if (lastError && lastError.message) {
    host.log("最后一次失败：" + lastError.message);
  }
  throw error;
}

function decodeEntities(text) {
  if (!text) {
    return "";
  }
  return String(text)
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, function (all, code) {
      return String.fromCharCode(Number(code));
    });
}

function stripTags(text) {
  if (!text) {
    return "";
  }
  return decodeEntities(
    String(text)
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, "")
  ).trim();
}

function truncate(text, limit) {
  const value = (text || "").trim();
  const characters = Array.from(value);
  return characters.length <= limit ? value : characters.slice(0, limit).join("") + "...";
}

function absolute(base, ref) {
  const value = String(ref || "").trim();
  if (!value) {
    return "";
  }
  if (value.indexOf("http://") === 0 || value.indexOf("https://") === 0) {
    return value;
  }
  if (value.indexOf("//") === 0) {
    return "https:" + value;
  }
  if (value.charAt(0) === "/") {
    return base + value;
  }
  return base + "/" + value;
}

// ---- 列表解析 ----

const CARD_SPLIT = /<article class="film-card">([\s\S]*?)<\/article>/g;

function parseCards(base, text) {
  const items = [];
  const seen = {};
  CARD_SPLIT.lastIndex = 0;
  let match = CARD_SPLIT.exec(text);
  while (match) {
    const body = match[1];
    const idMatch = body.match(/\/voddetail\/(\d+)\.html/);
    if (idMatch) {
      const sourceId = idMatch[1];
      if (!seen[sourceId]) {
        seen[sourceId] = true;
        const picture = body.match(/<img[^>]+src="([^"]+)"/);
        const nameMatch = body.match(/<h3>\s*<a[^>]*>([\s\S]*?)<\/a>/);
        const stateMatch = body.match(/class="film-state">([^<]*)</);
        const scoreMatch = body.match(/class="film-score">([^<]*)</);
        const metaMatch = body.match(/<\/h3>\s*<p>([\s\S]*?)<\/p>/);
        const title = truncate(stripTags(nameMatch ? nameMatch[1] : ""), 120) || SITE.name + " " + sourceId;
        const drama = {
          id: host.dramaId(sourceId),
          source: host.source,
          sourceId: sourceId,
          title: title,
          name: title,
          cover: absolute(base, picture ? decodeEntities(picture[1]) : ""),
          badge: truncate(stripTags(stateMatch ? stateMatch[1] : ""), 14),
        };
        const score = scoreMatch ? stripTags(scoreMatch[1]) : "";
        if (score && Number(score) > 0) {
          drama.score = score;
        }
        const meta = stripTags(metaMatch ? metaMatch[1] : "");
        if (meta) {
          const tags = [];
          for (const piece of meta.split(/[·\/]/)) {
            const name = piece.trim();
            if (name && tags.indexOf(name) < 0 && tags.length < 6) {
              tags.push(name);
            }
          }
          if (tags.length > 0) {
            drama.tags = tags;
          }
        }
        items.push(drama);
      }
    }
    match = CARD_SPLIT.exec(text);
  }
  return items;
}

function hasMoreCards(text, page, pageSize) {
  const marker = '--------' + (page + 1) + '---';
  if (text.indexOf(marker) >= 0) {
    return true;
  }
  const marker2 = '/page/' + (page + 1) + '.html';
  if (text.indexOf(marker2) >= 0) {
    return true;
  }
  const cards = text.match(CARD_SPLIT) || [];
  return cards.length >= pageSize;
}

// ---- 分类 / 目录 ----

function channelById(id) {
  for (const channel of CHANNELS) {
    if (channel.id === id) {
      return channel;
    }
  }
  return null;
}

function categories() {
  const items = [];
  for (const channel of CHANNELS) {
    items.push({ id: channel.id, name: channel.name });
  }
  return items;
}

function validCategory(category) {
  if (category === "" || category === undefined || category === null) {
    return true;
  }
  return channelById(String(category)) !== null;
}

function listPath(typeId, page) {
  if (page <= 1) {
    return "/vodshow/" + typeId + "-----------.html";
  }
  return "/vodshow/" + typeId + "--------" + page + "---.html";
}

function todayPath(page) {
  if (page <= 1) {
    return "/label/today.html";
  }
  return "/label/today/page/" + page + ".html";
}

function searchPath(query, page) {
  const keyword = encodeURIComponent(query);
  if (page <= 1) {
    return "/vodsearch/" + keyword + "-------------.html";
  }
  return "/vodsearch/" + keyword + "----------" + page + "---.html";
}

// 排行榜页把 5 个榜单并列在一页，按 data-rank-type 切块
function parseRankBoards(base, text) {
  const items = [];
  const seen = {};
  const boards = text.split(/<section class="amj-rank-board"/);
  for (let index = 1; index < boards.length; index++) {
    const block = boards[index];
    const rows = block.split(/<li data-vod-id="/);
    for (let row = 1; row < rows.length; row++) {
      const body = rows[row];
      const idMatch = body.match(/^(\d+)/);
      if (!idMatch) {
        continue;
      }
      const sourceId = idMatch[1];
      if (seen[sourceId]) {
        continue;
      }
      seen[sourceId] = true;
      const nameMatch = body.match(/<strong>([\s\S]*?)<\/strong>/);
      const rankMatch = body.match(/class="amj-rank-number">(\d+)</);
      const noteMatch = body.match(/<small>([\s\S]*?)<\/small>/);
      const title = truncate(stripTags(nameMatch ? nameMatch[1] : ""), 120);
      if (!title) {
        continue;
      }
      const drama = {
        id: host.dramaId(sourceId),
        source: host.source,
        sourceId: sourceId,
        title: title,
        name: title,
        cover: "",
        badge: truncate(stripTags(noteMatch ? noteMatch[1] : ""), 14),
      };
      if (rankMatch) {
        drama.rank = Number(rankMatch[1]);
      }
      items.push(drama);
    }
  }
  return items;
}

function catalogPage(page, category) {
  if (!(page >= 1 && page <= 5000)) {
    throw new Error(SITE.name + "目录页码无效");
  }
  if (!validCategory(category)) {
    throw new Error(SITE.name + "分类无效");
  }
  const channel = category ? channelById(String(category)) : null;
  if (channel && channel.id === "rank") {
    if (page > 1) {
      return { items: [], hasMore: false };
    }
    const ranked = fetchPage(function () {
      return "/label/rank.html";
    }, requireText("amj-rank-board"));
    const list = parseRankBoards(ranked.base, ranked.text);
    if (list.length === 0) {
      throw new Error(SITE.name + "排行榜解析失败");
    }
    return { items: list, hasMore: false };
  }
  if (channel && channel.id === "today") {
    const fresh = fetchPage(function () {
      return todayPath(page);
    }, requireText("film-card"));
    const freshItems = parseCards(fresh.base, fresh.text);
    return { items: freshItems, hasMore: hasMoreCards(fresh.text, page, SITE.pageSize) };
  }
  const typeId = channel ? channel.type : "1";
  const result = fetchPage(function () {
    return listPath(typeId, page);
  }, requireText("film-card"));
  const list = parseCards(result.base, result.text);
  if (list.length === 0 && page === 1) {
    throw new Error(SITE.name + "分类下暂时没有内容");
  }
  return { items: list, hasMore: hasMoreCards(result.text, page, SITE.pageSize) };
}

function search(page, query) {
  const keyword = (query || "").trim();
  if (keyword === "" || Array.from(keyword).length > 32) {
    throw new Error(SITE.name + "搜索关键词无效");
  }
  if (!(page >= 1 && page <= 5000)) {
    throw new Error(SITE.name + "搜索页码无效");
  }
  const result = fetchPage(function () {
    return searchPath(keyword, page);
  }, requireText("film-card"));
  const items = parseCards(result.base, result.text);
  return { items: items, hasMore: hasMoreCards(result.text, page, SITE.pageSize) };
}

// ---- 详情 ----

function firstSourceId(text) {
  const match = text.match(/data-source-sid="(\d+)"/);
  return match ? match[1] : "";
}

// 取默认线路下的分集链接：<div ... data-pk-source-panel="<sid>"> … <a class="module-play-list-link" href="...">
function episodesOf(text, sourceId) {
  const episodes = [];
  let panel = text;
  if (sourceId) {
    const marker = 'data-pk-source-panel="' + sourceId + '"';
    const at = text.indexOf(marker);
    if (at >= 0) {
      const rest = text.slice(at);
      const end = rest.indexOf("data-pk-source-panel=", marker.length);
      panel = end > 0 ? rest.slice(0, end) : rest;
    }
  }
  const linkRe = /<a class="module-play-list-link" href="\/vodplay\/(\d+)-(\d+)-(\d+)\.html">([\s\S]*?)<\/a>/g;
  let match = linkRe.exec(panel);
  while (match) {
    episodes.push({
      episode: Number(match[3]),
      label: truncate(stripTags(match[4]), 24),
    });
    match = linkRe.exec(panel);
  }
  return episodes;
}

function metaValue(text, label) {
  const re = new RegExp("<dt>" + label + "<\\/dt>\\s*<dd>([\\s\\S]*?)<\\/dd>");
  const match = text.match(re);
  return match ? stripTags(match[1]) : "";
}

function detail(sourceId) {
  const id = String(sourceId || "").trim();
  if (!/^\d{1,10}$/.test(id)) {
    throw new Error(SITE.name + "剧集 ID 无效");
  }
  const result = fetchPage(function () {
    return "/voddetail/" + id + ".html";
  }, requireText("pk-detail"));
  const text = result.text;
  const titleMatch = text.match(/<h1[^>]*>([\s\S]*?)<\/h1>/);
  const title = truncate(stripTags(titleMatch ? titleMatch[1] : ""), 120) || SITE.name + " " + id;
  const posterMatch = text.match(/<img class="pk-detail-poster" src="([^"]+)"/);
  const synopsisMatch = text.match(/<div class="pk-synopsis">([\s\S]*?)<\/div>/);
  const intro = truncate(stripTags(synopsisMatch ? synopsisMatch[1] : ""), 2000);
  const metaMatch = text.match(/<div class="pk-meta">([\s\S]*?)<\/div><div class="pk-detail-actions">/);
  const tags = [];
  if (metaMatch) {
    const spans = metaMatch[1].match(/<span>([\s\S]*?)<\/span>/g) || [];
    for (const span of spans) {
      const value = stripTags(span);
      if (!value) {
        continue;
      }
      for (const piece of value.split(/[,，\/]/)) {
        const name = piece.trim();
        if (name && tags.indexOf(name) < 0 && tags.length < 6) {
          tags.push(name);
        }
      }
    }
  }
  const state = metaValue(text, "状态");
  const drama = {
    id: host.dramaId(id),
    source: host.source,
    sourceId: id,
    title: title,
    name: title,
    cover: absolute(result.base, posterMatch ? decodeEntities(posterMatch[1]) : ""),
    intro: intro,
    desc: intro,
    tags: tags,
    badge: truncate(state, 14),
  };
  const director = metaValue(text, "导演");
  if (director) {
    drama.director = director;
  }
  const actors = metaValue(text, "主演");
  if (actors) {
    drama.actors = actors;
  }
  const released = metaValue(text, "上映");
  if (released) {
    drama.releasedAt = released;
  }
  const sourceId0 = firstSourceId(text);
  const episodes = episodesOf(text, sourceId0);
  if (episodes.length === 0) {
    throw new Error(SITE.name + "该剧暂无可用播放线路（可能已下线）");
  }
  const chapters = [];
  const seen = {};
  for (const item of episodes) {
    if (seen[item.episode]) {
      continue;
    }
    seen[item.episode] = true;
    chapters.push({
      id: host.chapterId(id, String(item.episode)),
      source: host.source,
      title: item.label || "第 " + item.episode + " 集",
      currentEpisode: item.episode,
    });
  }
  chapters.sort(function (left, right) {
    return left.currentEpisode - right.currentEpisode;
  });
  drama.totalEpisode = chapters.length;
  return { drama: drama, chapters: chapters };
}

// ---- 播放 ----

function parseChapter(chapter) {
  const prefix = host.source + ":";
  const id = chapter && chapter.id ? String(chapter.id) : "";
  if (id.indexOf(prefix) !== 0) {
    return null;
  }
  const parts = id.slice(prefix.length).split(":");
  if (parts.length !== 2 || !/^\d{1,10}$/.test(parts[0]) || !/^\d{1,6}$/.test(parts[1])) {
    return null;
  }
  return { sourceId: parts[0], episode: Number(parts[1]) };
}

// 播放页把加密 token 塞在 <script id="amj-player-data"> 里
function playerToken(text) {
  const match = text.match(/<script id="amj-player-data"[^>]*>([\s\S]*?)<\/script>/);
  if (!match) {
    return "";
  }
  let payload = null;
  try {
    payload = JSON.parse(match[1]);
  } catch (failure) {
    return "";
  }
  return payload && payload.url ? String(payload.url) : "";
}

function resolveMedia(task) {
  const parsed = parseChapter(task && task.chapter);
  if (!parsed) {
    throw new Error(SITE.name + "分集信息无效，请刷新详情");
  }
  const detailPage = fetchPage(function () {
    return "/voddetail/" + parsed.sourceId + ".html";
  }, requireText("pk-detail"));
  const sourceId = firstSourceId(detailPage.text);
  if (!sourceId) {
    throw new Error(SITE.name + "找不到播放线路");
  }
  const playPath = "/vodplay/" + parsed.sourceId + "-" + sourceId + "-" + parsed.episode + ".html";
  const playPage = fetchPage(function () {
    return playPath;
  }, requireText("amj-player-data"));
  const token = playerToken(playPage.text);
  if (!token) {
    throw new Error(SITE.name + "播放信息解析失败，请换一集或换线路");
  }
  const base = playPage.base;
  const playUrl = base + playPath;
  // token 是跟入口无关的加密参数，哪个入口能回就用哪个
  const queue = [base];
  for (const candidate of hostQueue()) {
    if (queue.indexOf(candidate) < 0) {
      queue.push(candidate);
    }
  }
  const body = "token=" + encodeURIComponent(token);
  let payload = null;
  let lastError = null;
  let tried = 0;
  for (const candidate of queue) {
    if (tried >= 10) {
      break;
    }
    tried++;
    let response = null;
    try {
      response = host.fetch({
        url: candidate + "/amj-play.php",
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
          "User-Agent": SITE.userAgent,
          Referer: playUrl,
          Origin: base,
        },
        body: body,
        timeoutMs: 10000,
        acceptStatus: [400, 403, 410, 429],
      });
    } catch (failure) {
      lastError = failure;
      continue;
    }
    const status = Number(response.status || 0);
    if (status === 503 || status === 502 || status === 504) {
      continue;
    }
    let parsedPayload = null;
    try {
      parsedPayload = JSON.parse(response.body);
    } catch (failure) {
      continue;
    }
    if (parsedPayload && parsedPayload.url) {
      payload = parsedPayload;
      break;
    }
    // 解析失败但站点明确回了业务错误，就没必要再换入口
    if (parsedPayload && (parsedPayload.error || parsedPayload.message)) {
      const hint = parsedPayload.message || parsedPayload.error;
      throw new Error(SITE.name + " " + hint);
    }
  }
  if (!payload) {
    const detail = lastError && lastError.message ? "（" + lastError.message + "）" : "";
    throw new Error(SITE.name + "播放地址解析失败，站点当前不稳定，请稍后重试" + detail);
  }
  const media = {
    url: String(payload.url),
  };
  if (String(payload.type || "").toLowerCase() === "hls") {
    media.type = "hls";
  }
  host.log("解析成功 " + parsed.sourceId + "-" + parsed.episode + " → " + String(payload.type || ""));
  return host.prepareWebMedia(media, SITE.name);
}

module.exports = {
  validCategory: validCategory,
  categories: categories,
  catalogPage: catalogPage,
  search: search,
  detail: detail,
  resolveMedia: resolveMedia,
};
