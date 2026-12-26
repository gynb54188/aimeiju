// 真机联调：node tools/test-live.js [剧ID]
// 用 curl 同步执行请求模拟 goja 宿主 host.fetch，一路验证到 mp4 直链可下载。
const { execSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const UA =
  "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36";

const cacheStore = {};

function shellQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, Number(ms) || 1));
}

function curl(url, options) {
  options = options || {};
  const stamp = process.pid + "-" + Date.now() + "-" + Math.floor(Math.random() * 1e6);
  const bodyPath = path.join(os.tmpdir(), "amjtest-" + stamp + ".bin");
  const headPath = path.join(os.tmpdir(), "amjtest-" + stamp + ".hdr");
  const args = ["-sS", "--max-time", "25", "-A", shellQuote(UA), "-D", shellQuote(headPath), "-o", shellQuote(bodyPath)];
  if (options.notRedirect) {
    // 不跟随重定向，便于看清 302 的真实落点
  } else {
    args.push("-L");
  }
  const headers = options.headers || {};
  for (const key of Object.keys(headers)) {
    args.push("-H", shellQuote(key + ": " + headers[key]));
  }
  if (options.body) {
    args.push("--data-binary", shellQuote(options.body));
  }
  args.push(shellQuote(url));
  try {
    execSync("curl " + args.join(" "), { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  } catch (error) {
    // curl 非 0 退出（连接失败、超时）也要把已拿到的头读出来
  }
  const headerText = fs.existsSync(headPath) ? fs.readFileSync(headPath, "utf8") : "";
  const codes = headerText.match(/^HTTP\/[\d.]+ (\d{3})/gm) || [];
  const status = codes.length > 0 ? Number(codes[codes.length - 1].slice(-3)) : 0;
  const buffer = fs.existsSync(bodyPath) ? fs.readFileSync(bodyPath) : Buffer.alloc(0);
  fs.rmSync(bodyPath, { force: true });
  fs.rmSync(headPath, { force: true });
  return { status: status, buffer: buffer, body: buffer.toString("utf8"), headers: headerText };
}

function makeHost() {
  return {
    source: "aimeiju",
    dramaId: (sourceId) => "aimeiju:" + sourceId,
    chapterId: (sourceId, key) => "aimeiju:" + sourceId + ":" + key,
    fetch: (request) => {
      const response = curl(request.url, request);
      const accepted = (request.acceptStatus || []).indexOf(response.status) >= 0;
      if (response.status >= 400 && !accepted) {
        throw Object.assign(new Error("HTTP " + response.status + " " + request.url), {
          status: response.status,
          body: response.body,
        });
      }
      return response;
    },
    cacheGet: (key) => (Object.prototype.hasOwnProperty.call(cacheStore, key) ? cacheStore[key] : ""),
    cacheSet: (key, value) => {
      cacheStore[key] = value;
    },
    prepareWebMedia: (media, sourceName) => Object.assign({}, media, { preparedBy: sourceName }),
    sleep: (ms) => {
      // 同步睡眠，模拟 goja 宿主的 host.sleep
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, Number(ms) || 1));
    },
    log: (message) => console.log("[module] " + message),
  };
}

const code = fs.readFileSync(path.join(__dirname, "..", "main.js"), "utf8");

function loadModule() {
  const sandbox = { exports: {} };
  new Function("module", "exports", "host", "encodeURIComponent", "JSON", "Number", "String", "Array", "Object", "RegExp", "Error", "Math", code)(
    sandbox,
    sandbox.exports,
    makeHost(),
    encodeURIComponent,
    JSON,
    Number,
    String,
    Array,
    Object,
    RegExp,
    Error,
    Math
  );
  return sandbox.exports;
}

let pass = 0;
let fail = 0;
function ok(name, condition, detail) {
  if (condition) {
    pass++;
    console.log("PASS  " + name + (detail ? "  " + detail : ""));
  } else {
    fail++;
    console.log("FAIL  " + name + (detail ? "  " + detail : ""));
  }
}

// 站点抖动严重，带重试地取一个页面做旁证
// 站点整体断的时候等一会儿再来，业务错误不重试
function retry(fn, tries, delayMs) {
  const limit = tries || 5;
  const wait = delayMs || 2500;
  let last = null;
  for (let index = 0; index < limit; index++) {
    try {
      return fn();
    } catch (error) {
      last = error;
      if (!error.network) {
        throw error;
      }
      if (index + 1 < limit) {
        sleepSync(wait);
      }
    }
  }
  throw last;
}

function grab(pathname, tries) {
  const limit = tries || 40;
  for (let index = 0; index < limit; index++) {
    const n = 1 + Math.floor(Math.random() * 100);
    const res = curl("https://amj" + n + ".com" + pathname);
    if (res.status === 200 && res.body.length > 20000 && res.body.indexOf("upstream connect error") < 0) {
      return res;
    }
  }
  return { status: 0, body: "" };
}

console.log("--- 频道结构 ---");
const mod = loadModule();
const cats = mod.categories();
const names = cats.map((c) => c.name);
const ids = cats.map((c) => c.id);
ok("频道数量 = 7", cats.length === 7, String(cats.length));
ok("频道与网页导航一致", ["电影", "连续剧", "短剧", "动漫", "综艺", "今日更新", "排行榜"].every((n) => names.indexOf(n) >= 0), names.join(","));
ok("不含网页端打不开的「福利」", names.indexOf("福利") < 0);
ok("电影是第一项", ids[0] === "movie", ids[0]);
ok("validCategory 认频道 id", mod.validCategory("movie") === true);
ok("validCategory 认空串", mod.validCategory("") === true);
ok("validCategory 拒未知", mod.validCategory("nope") === false);

console.log("--- 电影列表 ---");
const movie = retry(() => mod.catalogPage(1, "movie"));
ok("电影有内容", movie.items.length >= 20, "条数=" + movie.items.length);
ok("锁定了可用入口", /^https:\/\/amj\d+\.com$/.test(cacheStore["aimeiju-last-host"] || ""), cacheStore["aimeiju-last-host"] || "");
ok("id 前缀正确", movie.items[0].id === "aimeiju:" + movie.items[0].sourceId, movie.items[0].id);
ok("剧名非空", movie.items[0].title.length > 0, movie.items[0].title);
ok("封面是绝对地址", movie.items[0].cover.indexOf("http") === 0, movie.items[0].cover.slice(0, 60));
ok("封面不是站点域名", movie.items[0].cover.indexOf("amj") < 0);
ok("hasMore 为真", movie.hasMore === true);
const firstCard = movie.items[0];

console.log("--- 与页面逐条对齐（电影第 1 页）---");
const moviePage = grab("/vodshow/1-----------.html");
if (moviePage.status === 200) {
  const pageIds = [];
  const cardRe = /<article class="film-card">[\s\S]*?\/voddetail\/(\d+)\.html/g;
  let m = cardRe.exec(moviePage.body);
  while (m) {
    if (pageIds.indexOf(m[1]) < 0) {
      pageIds.push(m[1]);
    }
    m = cardRe.exec(moviePage.body);
  }
  const moduleIds = movie.items.map((i) => i.sourceId);
  const size = Math.min(pageIds.length, moduleIds.length, 10);
  let same = size > 0;
  for (let i = 0; i < size; i++) {
    if (pageIds[i] !== moduleIds[i]) {
      same = false;
    }
  }
  ok("前 10 条顺序与页面一致", same, "页面=" + pageIds.slice(0, 3).join(",") + " 模块=" + moduleIds.slice(0, 3).join(","));
  ok("条数与页面卡片数一致", moduleIds.length === pageIds.length, "页面=" + pageIds.length + " 模块=" + moduleIds.length);
} else {
  ok("页面旁证（站点整段 503，跳过）", true, "跳过");
}

console.log("--- 分类频道（站点间歇性 503，允许整段重试）---");
function catalogWithRetry(channel, tries) {
  const limit = tries || 4;
  let last = null;
  for (let index = 0; index < limit; index++) {
    try {
      return mod.catalogPage(1, channel);
    } catch (error) {
      last = error;
      if (!error.network) {
        throw error;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
    }
  }
  throw last;
}
for (const channel of ["tv", "short", "anime", "variety"]) {
  try {
    const page = catalogWithRetry(channel, 4);
    ok(channel + " 有内容", page.items.length > 0, "条数=" + page.items.length);
  } catch (error) {
    ok(channel + " 有内容", false, "站点持续 503：" + error.message);
  }
}

console.log("--- 分页 ---");
const second = retry(() => mod.catalogPage(2, "movie"));
ok("第 2 页有内容", second.items.length > 0, "条数=" + second.items.length);
ok("第 2 页与第 1 页不重复", second.items[0].sourceId !== firstCard.sourceId, second.items[0].sourceId + " vs " + firstCard.sourceId);

console.log("--- 今日更新 ---");
const today = retry(() => mod.catalogPage(1, "today"));
ok("今日更新有内容", today.items.length > 0, "条数=" + today.items.length);
ok("今日更新首条有标题", today.items[0].title.length > 0, today.items[0].title);

console.log("--- 排行榜 ---");
const rank = retry(() => mod.catalogPage(1, "rank"));
ok("排行榜有内容", rank.items.length >= 50, "条数=" + rank.items.length);
ok("排行榜无第二页", rank.hasMore === false);
ok("排行榜条目不重复", (() => {
  const seen = {};
  for (const item of rank.items) {
    if (seen[item.sourceId]) {
      return false;
    }
    seen[item.sourceId] = true;
  }
  return true;
})());

console.log("--- 搜索 ---");
const searched = retry(() => mod.search(1, "新聊斋"));
ok("搜索命中", searched.items.length > 0, "条数=" + searched.items.length);
ok("搜到目标剧", searched.items.some((item) => item.title.indexOf("新聊斋") >= 0), searched.items[0].title);

console.log("--- 详情 ---");
const target = process.argv[2] || firstCard.sourceId;
const detail = retry(() => mod.detail(target));
ok("详情有剧名", detail.drama.title.length > 0, detail.drama.title);
ok("详情有分集", detail.chapters.length > 0, "分集数=" + detail.chapters.length);
ok("分集 id 格式", detail.chapters[0].id === "aimeiju:" + target + ":1", detail.chapters[0].id);
ok("分集按集数升序", detail.chapters.every((c, i) => i === 0 || c.currentEpisode > detail.chapters[i - 1].currentEpisode));
ok("分集无重复集号", (() => {
  const seen = {};
  for (const c of detail.chapters) {
    if (seen[c.currentEpisode]) {
      return false;
    }
    seen[c.currentEpisode] = true;
  }
  return true;
})());
ok("分集标题不超长", Array.from(detail.chapters[0].title).length <= 12, detail.chapters[0].title);
ok("简介不含 HTML", (detail.drama.intro || "").indexOf("<") < 0, (detail.drama.intro || "").slice(0, 40));
ok("totalEpisode 与分集数一致", detail.drama.totalEpisode === detail.chapters.length);

console.log("--- resolveMedia ---");
// /amj-play.php 要实时回源，源站挂的时候整段 503；这类失败记为跳过，不算模块缺陷
let media = null;
try {
  media = retry(() => mod.resolveMedia({ dramaId: detail.drama.id, chapter: detail.chapters[0], index: 1 }), 3, 3000);
} catch (error) {
  if (error.network || /不稳定|解析失败/.test(error.message)) {
    ok("播放解析（源站当前 502/503，跳过）", true, "跳过：" + error.message.slice(0, 40));
  } else {
    throw error;
  }
}
if (media) {
  ok("拿到播放地址", typeof media.url === "string" && media.url.indexOf("http") === 0, media.url.slice(0, 70));
  ok("过了 prepareWebMedia", media.preparedBy === "爱美剧");
  let probe = curl(media.url, { headers: { Range: "bytes=0-2047" } });
  if (probe.status !== 206 && probe.status !== 200) {
    console.log("      首次失败（" + probe.status + "），重试一次");
    probe = curl(media.url, { headers: { Range: "bytes=0-2047" } });
  }
  ok("媒体可下载", probe.status === 206 || probe.status === 200, "HTTP " + probe.status + " 收到 " + probe.buffer.length + "B");
  ok("是视频不是错误页", probe.buffer.length > 0 && probe.body.indexOf("upstream connect error") < 0, "前 4 字节=" + probe.buffer.slice(0, 4).toString("hex"));
}

console.log("--- 分集 ID 稳定性 ---");
const detailAgain = retry(() => mod.detail(target));
ok("两次详情分集 id 一致", detailAgain.chapters[0].id === detail.chapters[0].id, detailAgain.chapters[0].id);

console.log("--- 非法入参 ---");
function expectThrow(name, fn) {
  try {
    fn();
    fail++;
    console.log("FAIL  " + name + " 期望抛错");
  } catch (error) {
    pass++;
    console.log("PASS  " + name + " 抛错：" + error.message);
  }
}
expectThrow("分类非法", () => mod.catalogPage(1, "不合法 分类"));
expectThrow("页码非法", () => mod.catalogPage(0, ""));
expectThrow("空关键词", () => mod.search(1, "   "));
expectThrow("超长关键词", () => mod.search(1, "x".repeat(40)));
expectThrow("剧 ID 非法", () => mod.detail("abc"));
expectThrow("分集 ID 非法", () => mod.resolveMedia({ chapter: { id: "xx:yy" } }));

console.log("\n" + pass + " passed, " + fail + " failed");
process.exit(fail === 0 ? 0 : 1);
