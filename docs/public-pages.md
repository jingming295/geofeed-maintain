# 公开页（落地页）

不登录也能看的页面（epic 11）。现在有一页，两种语言：英文的 `/` 和简体中文的 `/zh`，让陌生人看懂这个网站做什么、给谁用，再去注册或登录。

平时是关着的。平台管理员在 [Settings 页](admin-settings.md#公开页开关) 把 Public pages 拨到 On 才有；每个网站各有各的开关，重启和更新都不影响它。

样子、版式和文案的规矩见 `DESIGN.md` 的「公开页」。

## 开着和关着

| 网址                                 | 关着（没碰过也是关着）                                                               | 开着                                                 |
| ------------------------------------ | ------------------------------------------------------------------------------------ | ---------------------------------------------------- |
| `/`                                  | 登录好的去 `/app`，差两步验证的去补完，没登录的去登录页                              | 前两种人照旧；没登录的看到英文落地页                 |
| `/zh`                                | `404`，网站平常的「找不到」页                                                        | 简体中文落地页，登录了也照常看                       |
| `/robots.txt`                        | `404`                                                                                | 什么都不挡，写着网站地图在哪里                       |
| `/sitemap.xml`                       | `404`                                                                                | 每个公开页一条网址                                   |
| `/preview/en.png`、`/preview/zh.png` | 分享用的预览图，一直打得开。上面只有网站名和落地页的大标题，关着时没有地方链接到它们 | 同左                                                 |
| 其他网址，包括公开 feed              | 不受开关影响                                                                         | 不受开关影响；登录、注册和登录后的页面照旧写着不收录 |

- **拨了马上生效**：每个请求都重新读开关，不缓存。`/robots.txt` 和 `/sitemap.xml` 开着关着都带 `Cache-Control: no-store`，页面用动态页的默认值（`private, no-cache, no-store`），所以前面的代理也不会留着旧的。不要在代理上给这些网址加缓存。
- **读不到开关就当关着**：访客看到的和关着时一样。日志里每个请求一行 `{"scope":"public","event":"switch_unreadable","error":"<类别>"}`，只有错误类别。Settings 上写的是 "Couldn't load the settings. Reload to try again."，从不说成 Off。
- **从不看浏览器的语言**，不自动跳转，也不记住选了哪种。公开页不发 Cookie，浏览器里也不存任何东西。
- 关着时 `/zh` 的「找不到」页是浏览器画出来的，和应用里不存在的记录一样：`curl` 看到 `404`、`noindex` 和一份空文档，这是正常的。

## 网址都写官方地址

页面里通向本站的链接、官方网址、各语言的网址、网站地图、robots.txt 和预览图，写的都是 `IDENTITY_ORIGIN`，不看请求从哪个域名来。换域名只改这个环境变量再重启，代码和文字都不用动。

从别的域名打开也看得到页面，但点任何一个链接都会到官方地址：注册和登录只认官方来源，停在别的域名上会被拒绝。

## 代码在哪里

| 文件                                          | 做什么                                                                                                                                                                                |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/content/public-pages.ts`                 | **页面清单**：每一页在每种语言里的网址、标题、简介和大标题。网站地图、语言对应、页头页脚的语言链接都从它算出来。只登记已经做好的页                                                    |
| `src/content/`                                | 页面上的每一个字，每种语言一个文件（`home.en.tsx`、`home.zh.tsx`；页头页脚是 `frame.*`）。`words.ts` 是类型，少写一句就编译不过；`demo.ts` 是演示的数据，见下面的[演示](#演示)        |
| `src/content/site-facts.ts`                   | 谁负责、去哪里提问、邮箱、源代码网址                                                                                                                                                  |
| `src/server/public-site.ts`                   | `loadPublicSite()`：公开页这边只有它读开关，同时给出官方地址；`publicMetadata()`：标题、简介、语言对应和分享数据                                                                      |
| `src/components/public/`                      | 页头页脚（`PublicFrame`）和落地页的部件，都在服务端画好，不运行脚本也读得到全部。只有演示（`demo.tsx`、`demo-state.ts`）自己带脚本                                                    |
| `src/app/(en)/`、`src/app/(zh)/`              | 每种语言一个根布局，`<html lang>` 写在那里。登录页和应用同在 `(en)/` 里，登录后进 `/app` 才不用重新打开整页。`(app)/not-found.tsx` 不能删：没有它，应用里的「找不到」会连侧栏一起盖掉 |
| `src/app/robots.txt/`、`src/app/sitemap.xml/` | 每个请求现算                                                                                                                                                                          |
| `src/infra/db/public-pages-settings.ts`       | 开关那一行的读和写，见 [Settings 页](admin-settings.md#公开页开关)                                                                                                                    |

## 演示

落地页中间那一条：一段地址搬走了，访客说它现在在哪里，发布，跳过一周，看见网店换成客户的语言和货币，再来一次。样子、按钮、焦点和动效的规矩见 `DESIGN.md` 的「Demo band」。

- **不碰服务器**：都在这一页的内存里。不发请求，不写 Cookie，浏览器里什么也不存，刷新就从头来。网络、文件和网店都是虚构的。
- **不运行脚本**时停在「还没选」，就是服务端发来的样子：四个地方是普通文字，两个按钮的位置各是一句话。脚本到了，在同样大小的格子里换成按钮，别的都不动。
- **六个状态**在 `demo-state.ts`，不碰浏览器：`walk()` 说在哪个状态按哪个、去哪里，按得不是时候就留在原地；`scene()` 说每个状态显示什么、念什么、能按什么。`demo.tsx` 只管画出来、计时（发布和跳过一周各 0.9 秒）、挪焦点和动效。
- **会变的字，和旁边会多出图标的字，各自单独放在一个元素里**，访客用浏览器自带的翻译时才照样能走完。全站都是这条规矩，为什么、怎么写见 `DESIGN.md` 的「Changing words」。
- **字**在 `home.en.tsx` 和 `home.zh.tsx` 的 `demo` 里。带 `{…}` 的由脚本填：`{block}` 是那段地址，`{place}`、`{language}`、`{currency}` 来自同一个文件的 `said`，`{country}` 来自 `countries`。同一句在两种语言里要有同样的括号。这些句子所有者一句一句看过，要改先问所有者。
- **数据**在 `demo.ts`，每种语言都一样：AS 号、地址条的 28 格、公开文件的五行、四个地方在文件里怎么写，和网店在每个地方说的话。
- **换一个地方**：改 `demo.ts` 的 `places`、两种语言的 `cities`、`countries` 和 `said`，再改 `tests/client/public-demo.test.ts` 开头的表。图例只写德国、马来西亚和巴西，别的国家都算在「其他」里。名字比 `Kuala Lumpur` 长，文件那一行在 320px 的手机上就放不下，下面的浏览器脚本会报出来。

## 改字

只改 `src/content/`，两种语言一起改，说的要是同一件事。

- 每一句都要做得到；讲标准、登记机构和别的网站的，要有官方来源。没有价格、用户数、客户和评价。
- 例子只用专门留给举例的：AS 号 64496–64511，地址段 `192.0.2.0/24`、`198.51.100.0/24`、`203.0.113.0/24` 和 `2001:db8::/32` 里的，域名用 `.example`。
- 改了落地页的大标题，要重画预览图，见下面。

`site-facts.ts` 里还不知道的一项写 `null`，并把它的名字加进 `tests/client/public-pages.test.ts` 的名单；换一个人来运行这个网站，只改这一个文件。邮箱只由 `MailAddress` 写出来，两边的 `<!--email_off-->` 注释不能少：没有它们，Cloudflare 会把邮箱换成一段要运行脚本才看得到的东西。

## 加一页

1. 在 `src/content/public-pages.ts` 的 `publicPages` 里加一条。英文版必须有，别的语言有才写；网址是 `/名字` 和 `/zh/名字`。
2. 字写在 `src/content/` 里，每种语言一个文件。同一页各语言的小标题 `id` 要一样，`##` 级的都要有 `id`。
3. 页面文件：英文放 `src/app/(en)/名字/page.tsx`，中文放 `src/app/(zh)/zh/名字/page.tsx`，照 `(zh)/zh/page.tsx` 写，三样都要有：
   - `export const generateMetadata = () => publicMetadata("名字", "zh");`
   - `const site = await loadPublicSite();`，再 `if (!site.open) notFound();`
   - 内容放在 `<PublicFrame id="名字" language="zh" origin={site.origin}>` 里。
4. 本站的链接用普通的 `<a>`，网址用 `siteUrl(origin, …)` 写全；只有本页的 `#小标题` 写相对的。
5. 公开页不碰 `cookies()`（只有 `/` 例外），不用 `<Link>`、`loading.tsx`、`<Suspense>`、`revalidate`、`use cache` 和 `generateStaticParams`：它们会让页面定死、晚到，或停在别的域名上。
6. 检查里也要加上这一页：`tests/client/public-pages.test.ts` 的 `drawn`（少了编译不过），`tests/browser/shared-components.ts` 的页面名单（少了会报 NOT OK），以及 `tests/browser/public-pages.ts` 的 `everyWord`（少了编译不过）和它自己的版式；关着时找不到、打开后的第一份 HTML、换一个域名，那里会照清单自己查。

加一种语言，除了上面这些，还要在 `publicLanguages` 和 `languages` 里登记，加一个根布局和 `not-found.tsx`（照 `src/app/(zh)/`），写一份 `frame.*`。

## 分享用的预览图

`public/preview/en.png` 和 `zh.png`，1200×630。它们是画好存进仓库的文件，因为公司的镜像里没有字体。大标题、标志、颜色和地址条都从网站自己的文件里读，所以改了其中任何一样，就重画一次：

```bash
PLAYWRIGHT_MODULE=/usr/local/lib/node_modules/playwright \
CHROMIUM_EXECUTABLE=/path/to/chrome \
npx tsx scripts/draw-previews.mjs <放字体的文件夹>
```

文件夹里要有 `Inter.ttf` 和 `NotoSansSC.ttf`，都是开源字体，来自 [google/fonts](https://github.com/google/fonts)，具体是哪两个文件写在脚本开头。字体不进仓库。

## 上线与退回

迁移 `0029_sticky_stone_men.sql` 只新建一张空表，先迁移，再部署。上线以后开关是 Off，原来的每个网址照旧。看得出的变化只有两处：Settings 多了 Public pages 一节，深色下地址块的描边清楚了一点。

退回上一个版本时，那一行开关留着没人读，首页照旧去登录页；再换回来，开关还在原来的位置。没有新的环境变量。

## 验证

- `npm run test:client` 里的 `tests/client/public-pages.test.ts`：清单正好等于页面文件，各语言的小标题一样，链接都写全、只用给定的官方地址，邮箱只写在保护它的注释里，例子只用留给举例的号码，不运行脚本时演示里没有能按的，预览图在，Settings 的每一句话。
- `npm run test:client` 里的 `tests/client/public-demo.test.ts`：演示的六个状态乘四个地方乘两种语言，每一步去哪里、显示什么、念什么、能按什么，照两张表对一遍；按得不是时候什么都不变；没有没填的括号；例子只用留给举例的号码。
- `npm run test:pg` 里的 `tests/postgres/public-pages.test.ts`：开关的读写、谁能拨、错的正文、出错时什么都没写、两位管理员同时拨。
- `tests/browser/public-pages.ts`（手动跑，开头写着怎么跑；Chromium、Firefox 和 WebKit）：关着、开着、读不到各走一遍；第一份 HTML 里有全部的字和自己的标题；每个链接点一遍；不运行脚本、只用键盘、屏幕阅读器；320 到 3840px，浅色与深色，两种语言，再按 Windows 和 Mac 的字量一遍（字宽 5%，在行里高低也不同）；演示的每个地方从头走到尾：看到的、念出来的、焦点在哪里，按住不放、双击和按得不是时候，减少动态效果，脚本晚到时什么都不动，网页被浏览器翻译过也走得完，每个状态整条的高度和下面的东西都不动、没有字被截断、能按的都至少 44px 高，没有请求、Cookie 和存下的东西，刷新后从头来；重启以后，和换一个官方地址以后。
