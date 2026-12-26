# 爱美剧 站源模块

guoapp（小果影视）的第三方站源模块，把 [爱美剧](https://amj1.com) 接进 App：频道浏览、分页、搜索、详情、播放。

## 安装

在 App 的「模块」页里从文件安装 `aimeiju-1.0.0.zip`，或填 zip 的在线地址。装完不用重启。

## 频道

按网页顶部导航原样搬过来，一个不多一个不少：

| 模块频道 | 名称 | 对应页面 |
| --- | --- | --- |
| `movie` | 电影 | `/vodshow/1-----------.html` |
| `tv` | 连续剧 | `/vodshow/2-----------.html` |
| `short` | 短剧 | `/vodshow/126-----------.html` |
| `anime` | 动漫 | `/vodshow/4-----------.html` |
| `variety` | 综艺 | `/vodshow/3-----------.html` |
| `today` | 今日更新 | `/label/today.html` |
| `rank` | 排行榜 | `/label/rank.html` |

网页导航里的「福利」没有收：该分类在网页端 302 跳转，直接抓是 404，它是 App 内才开的分类，模块抓不到内容，列出来只会是个空壳。

## 接口

站点是 MacCMS（mxone 皮肤），但**标准采集接口用不了**：

- `/api.php/provide/vod/`（`ac=list`、`ac=detail`、`ac=detail&t=` 全试过）一律返回 `503 upstream connect error`，被边缘网关单独挡掉。
- 所以列表、详情、搜索全部走 HTML 解析；播放地址走站内自己的解析接口。

| 用途 | 请求 |
| --- | --- |
| 分类第 1 页 | `GET /vodshow/<type>-----------.html` |
| 分类第 N 页 | `GET /vodshow/<type>--------<N>---.html` |
| 今日更新第 1 页 | `GET /label/today.html` |
| 今日更新第 N 页 | `GET /label/today/page/<N>.html` |
| 排行榜 | `GET /label/rank.html`（5 个榜单同页） |
| 搜索第 1 页 | `GET /vodsearch/<关键词>-------------.html` |
| 搜索第 N 页 | `GET /vodsearch/<关键词>----------<N>---.html` |
| 详情 | `GET /voddetail/<id>.html` |
| 播放页 | `GET /vodplay/<id>-<sid>-<nid>.html` |
| 换播放地址 | `POST /amj-play.php`，body `token=<加密串>` → `{"url":"...","type":"mp4"}` |

`<type>` 是 MacCMS 分类号（1 电影、2 连续剧、126 短剧、4 动漫、3 综艺）。

## 三个坑

**1. 播放地址是服务端才解得开的密文。**
播放页把播放参数塞在 `<script id="amj-player-data">` 里，形如
`{"url":"xd0ohj...","encrypt":4,...}`。这个 `encrypt: 4` 前端自己也解不了——
`artplayer-runtime` 里的 `decode()` 遇到 `encryption > 2` 直接抛「暂不支持此地址加密方式」。
真正干活的是一条旁路：`artplayer-bridge` 发现 `encrypt === 4` 就 `POST /amj-play.php`，
把 token 交给服务端换回明文，拿到后放进 `window.AmjResolvedMedia`，播放器再读它。
所以模块只做这一条路，别想着在前端解密。

**2. 域名是数百个入口共用一个后端，随时整批 503。**
`amj1.com` ~ `amj100.com` 都指向同一批 IP（如 `162.209.175.254`、`91.110.157.252`），
同一个站在不同编号下时通时断。实测一轮扫下来大约四成编号能开，十几秒后可能全挂、再过一会儿又恢复。
所以模块里：

- `hosts` 列全 1~100 号，`hostQueue()` 按「上次成功的 → 预热名单 → 其余打乱」排队；
- 每个页面最多换 7 个入口，连续 3 个死节点就判定「整体断」，退避 0.8~3 秒再来，最多 6 轮；
- 失败入口进 60 秒黑名单，不会被反复排在队首；
- 偶发 200 但只有 17k/24k 字节的是域名停靠页（标题「彩霸王」「AMJ Surveys」），按内容特征直接丢弃。

**3. 详情页线路特别多，只取第一条。**
一部剧常有 20~28 条线路（AMJ-B1080P、AMJ-专享1080P、极速蓝光…），
详情页 HTML 里把所有线路的所有集都平铺出来了（一部 13 集的剧能有 276 个 `/vodplay/` 链接）。
模块按第一个 `data-source-sid` 对应的 `data-pk-source-panel` 取集，去重后按集号升序。

## 实现要点

- 分集 id 是 `aimeiju:<剧 id>:<集号>`，模块升级不会让用户的追剧记录失效。
- 播放返回的是字节 TOS 直链 mp4（不是 m3u8），`type` 多为 `mp4`，交给 `host.prepareWebMedia` 后由播放代理透传 Range。
- 封面原样取站点给的图床（`pic3.yzzyimg.online`、`p.bfp261211.com`、`pic.youkupic.com` 等），不做替换。
- 排行榜一页并列电影/连续剧/短剧/动漫/综艺 5 个榜单，合并去重后一次返回，不分页。

## 自测

```bash
node tools/test-live.js          # 默认拿电影第 1 页首条做详情+播放
node tools/test-live.js 908352   # 指定剧 id
```

会真联网。站点整段 503 时，与源站强相关的步骤（页面旁证、播放解析）记为跳过而不是失败。

## 许可

GPL-3.0，见 `LICENSE`。
