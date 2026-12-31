---
name: Geofeed Ledger
description: Operator's ledger for RFC 8805 geofeed publication — warm paper, mono data, one sentence of state.
colors:
  canvas: "#f5f4f0"
  surface: "#ffffff"
  surface-sunken: "#fbfbf9"
  ink: "#1c1c1a"
  ink-secondary: "#6b6a63"
  ink-tertiary: "#9a998f"
  hairline: "rgba(0,0,0,0.08)"
  hairline-soft: "rgba(0,0,0,0.06)"
  hover-wash: "rgba(0,0,0,0.04)"
  toggle-track: "rgba(0,0,0,0.04)"
  plus-wash: "rgba(240,199,154,0.18)"
  minus-wash: "rgba(0,0,0,0.025)"
  accent: "#0a64d6"
  accent-hover: "#0858c0"
  accent-pressed: "#074ea8"
  accent-soft: "rgba(10,100,214,0.10)"
  draft: "#d9822b"
  draft-ink: "#b4552a"
  draft-wash: "#f0c79a"
  success: "#2f8a4b"
  country-1: "#2b2b28"
  country-2: "#8a8981"
  country-3: "#c9c7bd"
  block-edge: "rgba(28,28,26,0.55)"
  destructive: "#d92c20"
  # 注:hairline/hover-wash/toggle-track/plus-wash/minus-wash/accent-soft/block-edge 为刻意的透明色,
  # 以 rgba 表示 alpha 通道;消费端按"hex + alpha"惯例解析。
typography:
  sentence:
    fontFamily: system
    fontSize: 30px
    fontWeight: "500"
    lineHeight: "1.3"
    letterSpacing: -0.022em
  sentence-mobile:
    fontFamily: system
    fontSize: 27px
    fontWeight: "500"
    lineHeight: "1.3"
  section-label:
    fontFamily: system
    fontSize: 13px
    fontWeight: "600"
    lineHeight: "1.4"
  body:
    fontFamily: system
    fontSize: 13px
    fontWeight: "400"
    lineHeight: "1.5"
  body-strong:
    fontFamily: system
    fontSize: 14px
    fontWeight: "600"
    lineHeight: "1.4"
  secondary:
    fontFamily: system
    fontSize: 12.5px
    fontWeight: "400"
    lineHeight: "1.5"
  caption:
    fontFamily: system
    fontSize: 11.5px
    fontWeight: "400"
    lineHeight: "1.4"
  micro:
    fontFamily: system
    fontSize: 11px
    fontWeight: "400"
    lineHeight: "1.4"
  count:
    fontFamily: system
    fontSize: 20px
    fontWeight: "600"
    lineHeight: "1"
    fontVariantNumeric: tabular-nums
    letterSpacing: -0.02em
  data:
    fontFamily: mono
    fontSize: 12px
    fontWeight: "400"
    lineHeight: "1.75"
  data-strong:
    fontFamily: mono
    fontSize: 13px
    fontWeight: "600"
    lineHeight: "1.4"
  micro-mono:
    fontFamily: mono
    fontSize: 11.5px
    fontWeight: "400"
    lineHeight: "1.4"
  # 公开页(epic 11)
  public-hero:
    fontFamily: system
    fontSize: 53px
    fontWeight: "500"
    lineHeight: "1.1"
    letterSpacing: -0.042em
  public-hero-zh:
    fontFamily: system
    fontSize: 60px
    fontWeight: "500"
    lineHeight: "1.2"
    letterSpacing: -0.02em
  public-hero-mobile:
    fontFamily: system
    fontSize: 40px
    fontWeight: "500"
    lineHeight: "1.08"
    letterSpacing: -0.042em
  public-hero-mobile-zh:
    fontFamily: system
    fontSize: 44px
    fontWeight: "500"
    lineHeight: "1.22"
    letterSpacing: -0.02em
  public-closing:
    fontFamily: system
    fontSize: 54px
    fontWeight: "500"
    lineHeight: "1.08"
    letterSpacing: -0.04em
  public-closing-mobile:
    fontFamily: system
    fontSize: 38px
    fontWeight: "500"
    lineHeight: "1.08"
  public-section:
    fontFamily: system
    fontSize: 34px
    fontWeight: "500"
    lineHeight: "1.2"
    letterSpacing: -0.032em
  public-section-mobile:
    fontFamily: system
    fontSize: 27px
    fontWeight: "500"
    lineHeight: "1.2"
  public-row:
    fontFamily: system
    fontSize: 21px
    fontWeight: "500"
    lineHeight: "1.4"
  public-lead:
    fontFamily: system
    fontSize: 18px
    fontWeight: "400"
    lineHeight: "1.62"
  public-body:
    fontFamily: system
    fontSize: 16px
    fontWeight: "400"
    lineHeight: "1.6"
  public-note:
    fontFamily: system
    fontSize: 14px
    fontWeight: "400"
    lineHeight: "1.5"
  public-data:
    fontFamily: mono
    fontSize: 12.5px
    fontWeight: "400"
    lineHeight: "1.5"
  article-title:
    fontFamily: system
    fontSize: 48px
    fontWeight: "500"
    lineHeight: "1.08"
    letterSpacing: -0.04em
  article-title-zh:
    fontFamily: system
    fontSize: 46px
    fontWeight: "500"
    lineHeight: "1.22"
    letterSpacing: -0.02em
  article-title-mobile:
    fontFamily: system
    fontSize: 34px
    fontWeight: "500"
    lineHeight: "1.2"
  article-lead:
    fontFamily: system
    fontSize: 21px
    fontWeight: "400"
    lineHeight: "1.6"
  article-lead-mobile:
    fontFamily: system
    fontSize: 18.5px
    fontWeight: "400"
    lineHeight: "1.6"
  article-section:
    fontFamily: system
    fontSize: 27px
    fontWeight: "500"
    lineHeight: "1.3"
    letterSpacing: -0.025em
  article-section-zh:
    fontFamily: system
    fontSize: 26px
    fontWeight: "500"
    lineHeight: "1.3"
    letterSpacing: -0.005em
  article-section-mobile:
    fontFamily: system
    fontSize: 23px
    fontWeight: "500"
    lineHeight: "1.3"
  article-body:
    fontFamily: system
    fontSize: 17px
    fontWeight: "400"
    lineHeight: "1.72"
  article-body-mobile:
    fontFamily: system
    fontSize: 16px
    fontWeight: "400"
    lineHeight: "1.72"
  shop:
    fontFamily: serif
    fontSize: 25px
    fontWeight: "400"
    lineHeight: "1.3"
rounded:
  xl: 12px
  lg: 8px
  md: 6px
  sm: 4px
  block: 1.5px
  block-dense: 2px
  full: 9999px
spacing:
  unit: 4px
  gutter-mobile: 20px
  gutter-desktop: 48px
  section-gap: 48px
  row-padding-y: 24px
  sidebar-open: 216px
  sidebar-collapsed: 60px
  content-max-open: 1080px
  content-max-collapsed: 1240px
  hairline: 1px
  # 公开页(epic 11)
  public-gap: 92px
  public-gap-mobile: 58px
  public-strip: 58px
  public-strip-mobile: 46px
  public-button: 44px
  public-button-mobile: 48px
  article-width: 680px
  article-aside: 236px
---

# Geofeed Ledger — 全应用视觉契约

> - **适用范围:** 全应用所有页面——identity(登录/两步验证)、`/app` 外壳与 Overview、`/manage/*`、`/admin/*`。不登录也能看的公开页(epic 11)用同一套颜色与部件,多出来的字号、版式与部件写在 Components 末尾的「公开页」。外壳内每一页都用同一页头(`components/app/page-header.tsx`):一句话标题,页面本身不放进卡片,白卡只给表单等动作区。token 已落地于 `src/app/globals.css`(`:root` 为浅色取色唯一入口,映射见文末)。
> - **深色模式:** 默认跟随系统,可在侧栏的 Theme 选 Light、Dark 或 System(见 Components·Theme;选择记在这台浏览器)。`globals.css` 的 `.dark` 已补齐 Ledger 全部 token:暖墨纸面,国家三档灰反转(排名第一的国家对底对比最强),焦点环为实色;`color-scheme` 随页面,深色页面上的滚动条等浏览器自带的部分也是深色。组件内少量写死的 `rgba(0,0,0,…)` 投影未做深色版本。

## Brand & Style

**The feed is the product.** Geofeed Ledger 把一个运维工具做成一本操作员的笔记簿:一页纸,一句话状态,地址空间按真实形状绘制,待发布的改动以它将要发布的 RFC 8805 行呈现,末尾一份朴素的日志。风格是**暖纸编辑风(Editorial Paper)**:安静、纪实、以数字和等宽文本为主角,几乎单色,只在"行动"与"变更"两处着色。

姿态上它是**反仪表盘**的:没有 KPI 卡片、没有头像渐变、没有每行一个图标的活动流、没有桌面窗口装饰。信息密度来自排版层级与发丝线,不来自框和阴影。

公开页是这本笔记簿翻到给外人看的那一页:字大一些,空一些,一次只讲一件事。没有插画、渐变、图标墙、客户商标和数字卡;唯一的"图"是地址条,因为它就是产品本身。

本文件是全应用的视觉契约。

## Colors

**纸与墨**是一切的基础。canvas `#f5f4f0` 是暖米色的纸面,surface 白是内容条目,发丝线 `hairline` 永远 1px。墨分三级:`ink` 承载信息,`ink-secondary` 承载说明(状态文案一律 `ink-secondary` 起,不得用 `ink-tertiary`),`ink-tertiary` 只用于装饰性文字与占位。

**蓝只出现在行动与焦点上**:`accent` 用于主按钮、链接、**焦点指示**、日志中的 publish 动词。一个页面上的蓝应当一眼数得过来。

**橙只表示变更语义**:`draft` 是待发布块与新增行(`+`)的底色/斜纹;`draft-ink` 是它的可读文字色,也用作 draft 标记点的颜色(标记点旁必须配文字,见 Components·Legend/Operator log 侧栏行);`draft-wash` 只以 `plus-wash` 低透明度作行底。删除行用删除线加 `minus-wash` 底,不引入红——变更的对错未定,只有"将发生"。

**国家三档灰是数据墨,不是装饰**:`country-1/2/3` 按前缀数排名分配(超出按 Top3 + Other 折叠,Other 用第三档)。第三档明度低,每个前缀块都带 1px `block-edge` 描边,保证块边界对底 ≥3:1(深色下它是 0.38 的透明度:原来的 0.35 压在 `surface` 上只有 2.95:1,2026-12-24 随公开页提高,现在压在 `surface` 上约 3.2:1,压在纸面上约 3.3:1)。

**公开页一个颜色都不加**,分工照旧:蓝只给能按的东西和链接,演示里同一时间只有一个蓝按钮,就是下一步该按的那个,页头的 Create account 用安静按钮,不和开头那个抢;橙只给正在改的那一段地址——外框、斜纹、连到第 1 步的线、文件里和登记机构里新加的一行;白只给演示条、一行一行的数据(两张表、文章里的例子行)和文章里的注册框,其余都在纸面上;发丝线只给成对的资料和一大段一大段的东西(六行说明、文章列表、文章里的对照表),一串链接(目录、依据)不画线,靠间距分开(所有者 2026-12-23 的决定:画了线,线比字还抢眼)。

`destructive` 沿用现有全局 token,供管理端破坏性操作;Ledger 页面自身不使用红。[ASSUMPTION: Ledger 设计稿未定义破坏色,而应用其他页面已在用红,沿用根 token 以免两套红]

**对比度目标(可验收)**:正文文字 ≥4.5:1(`ink`/canvas ≈15:1,`ink-secondary`/白 ≈5.4:1);按钮白字对 `accent` ≈5.5:1;`draft-ink` 对白 ≈4.9:1;焦点指示与图形边界(前缀块描边、地址条下划线)对相邻底色 ≥3:1。全站 WCAG 2.2 AA。公开页量过的(浅色 / 深色):说明文字压在纸面 4.9 / 7.2,压在白卡 5.4 / 6.4;链接压在纸面 5.0 / 5.7;主按钮上的字 5.5 / 5.7;`plus-wash` 上的 `+` 4.5 / 6.2。

## Typography

不引入 webfont。正文走系统栈(macOS SF / Windows Segoe UI / Android Roboto,已在 `globals.css`),数据走 `SF Mono / Consolas` 等宽栈。**等宽是这个设计的第二字体,也是数据的声音**:CIDR、CSV 行、版本号、时间戳、`.csv` 文件名一律 `mono`,等宽数字配 `tabular-nums`。

页面标题不是"Overview"三个字,而是**那句话**(`sentence`,30px medium,紧字距;手机上 27px;md 起页面内容宽不足 560px 时——开着侧栏、窗口窄于约 890px——也用 27px,句子里的分句照常折行,好让记录页的句子留在刊头的两行里(2026-11-20 所有者的决定)。按页面内容宽而不是句子那一列判断,所以同一窗口下每页的句子同一字号,页头右侧的控件不影响它。已知限度:一个 10 位的 ASN 在 768px 开着侧栏时仍会占到第三行,刊头随之变高)。区块标题退到 `section-label`(13px semibold),与正文几乎同大——层级靠字重和留白,不靠字号跳跃。数字特大号只用于每个网络行右侧的前缀计数(`count`,20px tabular)。

公开页的字大一些(`public-*`、`article-*`)。大标题英文 53px、中文 60px:方块字比同号的英文显小,这样两种都正好两行。英文大标题在 1024 到 1176px 之间随窗口缩小,不变成三行;手机上 40px 与 44px,中文在窄屏上再缩一点,仍是两行。落地页上中文的大小标题要折行时只在 "，" 后面折,不把词拆开。文章的题目英文 48px、中文 46px,手机上都是 34px;先说结论的那一段 21px(手机 18.5px),正文 17px(手机 16px),行高 1.72。等宽字照旧只给数据:地址段、文件、版本号、登记机构里的那几行;中文页上等宽字里的汉字用黑体,不落到宋体。**网店窗口用衬线字**(`shop`),因为那是别人的网站,不是我们的——全站只有这一处用衬线。

## Layout & Spacing

单列文档流,`content-max-open 1080px`,侧栏折叠时放宽到 1240px。**刊头定高**(`masthead`,`md` 起 106px,容纳两行句子加一行说明):任何页面的句子都在同一高度开始,内容都从同一条线开始,切换页面时不会因文案长短而跳动;说明文字保持一行(超长截断,全文在 title),面包屑放在句子上方的留白里。区块之间 48px,页边距桌面 48px / 移动 20px。网络行在 `lg` 起是 `180px | 1fr | 96px` 的三列网格:名字(含行内同步入口)、地址条、数字;`md` 段名字与数字同行,地址条独占下一行(开着侧栏时三列会把地址条压到 200px 以下)。

分隔一律用发丝线,**不用卡片堆页面**:地址空间区是表,待发布块和日志才升起为白色卡片。待发布块与日志在 `lg`(Tailwind 默认 1024px)起并排 `1.35fr | 1fr`。

侧栏两档:216px / 60px。折叠只隐藏每行 36px 图标列右侧的文字,图标列位置不动——没有东西跳动或消失。

公开页没有外壳和刊头。正文最宽 1080px,页边 48px(手机 20px),和应用一样;段与段之间 92px(手机 58px)。演示条与结尾的空地址条**顶到窗口两边**,两头各有半格露在外面,看得出这一行还没完;最外层用 `overflow: clip`,不用 `hidden`(`hidden` 会让文章目录停不住)。三档宽度:1024px 起开头两栏、演示三步并排;768 到 1023px 开头一列、三步上下叠、四个地方排一行、两张表与文章列表仍是两栏、文章的目录收成一行,页边照旧 48px;768px 以下全是一列,页边 20px,按钮高 48px,能按的都至少 44px 高。320px 起无横向滚动。文章正文宽 680px,左边 236px 的空白放目录。

## Elevation & Depth

**平面纸张。**卡片 = surface 白 + 1px ring(`hairline`)+ 一层几乎不可见的投影(`0 1px 2px rgba(0,0,0,0.04)`);悬停只把底色加深为 `hover-wash`。真正的投影只给浮层:检查卡与 toast 用 `0 12px 32px -12px rgba(0,0,0,0.28)`。**没有玻璃、没有 backdrop-blur、没有半透明侧栏**——这是对 macOS 材质的明确放弃。

## Shapes

圆角克制而小:卡片与浮台 `xl 12px`,按钮 `lg 8px`,小按钮与图标钮 `md 6px`,地址条外框 `sm 4px`;前缀块是 Ledger 特有刻度——稀疏 `block 1.5px`、稠密游程 `block-dense 2px`,几乎是方的:**块是数据,不是糖**。状态点、feed 标记点用 `full`。公开页的按钮、表与网店的窗口是 `lg`,文章里的注册框是 `xl`,地址块是 `block-dense` 2px。

## Components

组件中文名 = 英文名,首次出现后两文件统一用英文名:地址条 = Address strip,检查卡 = Inspector card,待发布块 = Pending diff card,日志 = Operator log。

- **Shared components**(`components/ui/`,票 7、票 8):Button、Input、Textarea、Label、Checkbox、Segmented control、Dialog 与 Select 的行为来自 shadcn 的 UI SDK(`@ui-sdk/react` 与 `@ui-sdk/core`,两个包锁在同一个确切版本,一起升),外观是这里自己的类;换底座时外观一个像素都不打算变。Radix、cmdk、sonner 与 next-themes 已移除,不要再引入。要新组件时,从 `shadcn-ui/ui` 仓库的 `apps/v4/registry/bases/ui-sdk/ui/` 取 UI SDK 版的写法,再换上 Ledger 的 token;不跑 `shadcn init`,也不用 `shadcn add`(`components.json` 的 new-york 给的是 Radix 版)。`globals.css` 第一行必须是 `@ui-sdk/core/layer.css`:它把 `ui-sdk` 层排在最前,别的样式才都盖得过它,脚本到达之前的样子也靠它。**最低浏览器**:Chrome 与 Edge 114、Safari 17(浮层用 `popover` 属性)、Firefox 128(Tailwind v4)。**页面不手写控件**(票 8):按钮、输入框、多行文本框、复选框和几项里选一项的开关都从 `components/ui/` 取;在别处写 `<button>`、`<input>`、`<textarea>` 或 `role="radio"` 这类角色,`npm run lint` 会报错并写出该用哪个组件。只在一处用的外观(侧栏的行、可排序表头、句子的空白、箭头与链接)写 `variant="bare"`:行为是共用的,样子就是那一处自己的类,焦点指示也由它带。仍然手写的只有六处,原因写在各自的代码里:地址条本身、Page turn、行内面板的展开与收起(`unfold.tsx`)、Toast 的外框与计时、Operator log 里折起较早记录的 `<details>`、文章在窄于 1024px 时的目录 `<details>`(不运行脚本也要展得开);它们里面的按钮照样是共用的 Button。去别的页面用链接,不用按钮。浏览器脚本 `tests/browser/shared-components.ts` 在 Chromium、Firefox 与 WebKit 下把每一种共用控件都操作过一遍。
- **Changing words**(会变的字,`components/ui/words.tsx`;票 16):访客用浏览器自带的翻译时,浏览器把页面上的每一段字拿走,换成它自己的元素,而 React 手里还是原来那一段。这时在那段字前面加一个图标,或者把它去掉,整页就变成 "This page couldn’t load";只改它的字,屏幕上还是旧的。所以**会变的字,和旁边有东西来来去去的字,各自独占一个元素;一句话分成几段、有一段会变的,变的时候整句重画**。**可能接连变两次的字,只有一段也要重画**(状态行、"Loading…" 一类的说明、选择器里选中的那一项、指着的那一块的读数):第一次的译文还在路上,字又变了,Chrome 会把第一次的字放回来,从此不再改;连元素一起换掉就没有这个问题。怎么写,从最省的开始:中间没有元素的句子拼成一个字符串(已经在线上的整个放进 `Words`,各段照旧:拼成一个,Chrome 会把字挪开零点几个像素,折行的地方也可能变);图标、色点或弹性行里别的东西旁边的字放进一个 `<span>`;图标和字一起换的写成两个表达式,不写成一个 fragment;可能接连变两次的字,和中间夹着元素的句子(等宽的数字、"retired"、链接),整个放进 `Words`,里面的组件只收字符串和数字,按钮与输入框放在它外面,重画才不会丢掉焦点;分成几段的句子,`Words` 就是那一段本身(`as="p"`),或者自成一块(`block`;弹性行里的一项;表格的格子里用 `cellWords`,这样复制一行时各格之间还是制表符),不做段落里的行内元素,因为 Chrome 把一句话换过词序以后,可能不再看那一段里后来写的字。共用的 Button 自己会给它的字一个元素,字一变就重画,`variant="bare"` 也会,照常写就行。只念不显示、又会变的字用 `heard-only`,不用 `sr-only`:裁得看不见的格子里新写的字,Chrome 不翻译。和别的内容并排的 `children` 用 `Blocks` 作类型,散着的字编译不过。**有名字的区域**:一个元素自己的 `aria-label` 或 `title` 翻译过以后,Chrome 就不再看它里面,后来写进去的字一直是英文。所以里面的字会变、会增减的区域,用 `aria-labelledby` 指向一个 `Name`(看不见,在原地也不念,页内查找和复制都碰不到,照样翻译;不改用 `visibility: hidden`,因为开着读屏时,比页面晚到的名字 Safari 就念不出来了);`title` 和里面的字总是一起变的,用 `key` 连元素一起换掉,按钮要留住焦点,就把 `title` 写在铺满它的里层元素上(记录页的 Refresh)。**属性里的字**(名字、悬停提示、占位字、图片的说明)只在元素刚来、同时又有字一起来的时候翻译:后来改了、加了的,和独自冒出来的图标按钮与图片,都停在英文。所以只有图标、名字或提示会变的按钮,和独自冒出来的按钮,用 `IconButton`(`components/ui/button.tsx`;只有一个按钮时的 Theme、展开侧栏、Show password 与 Hide password、登录那句话的箭头、复制链接、行内同步):名字和提示是按钮里看不见的字,由 `aria-labelledby` 与 `aria-describedby` 指过去,悬停提示在铺满按钮的一层上,一变就换掉这一层,按钮不动;会换占位字的输入框以占位字为 `key`,旁边放一个说同样话的 `Name`,让字和它一起来(Settings 的 SMTP password),晚到的图片也一样(两步验证的二维码)。侧栏各行的名字和提示从一开始就在页面上,收起时只是让提示指得到。**重画会丢掉焦点的**(句子里的链接、换了占位字的输入框)用 `useKeptFocus`(`components/app/kept-focus.ts`):它正有焦点时被换掉,焦点就交给同一页上顶替它的那一个。UI SDK 自己写上去的也算:Select 的列表用 `aria-labelledby` 指向那一栏的标签,它自己念的 "4 results" 在 `globals.css` 里换成 `heard-only` 的藏法。**类名**里不写 `translate-`:改动的元素类名里有这个词,Chrome 会把那一批改动全部丢掉;挪位置用 `globals.css` 里的 `shift-*`。地址条标尺上的名字一直在页面上,悬停只改它的样子,不改字。不翻译的页面上这些都看不出、也听不出:像素、读屏听到的每个字、焦点和按键都不变。不做别的语言,不写 `translate="no"`,也不提示访客。把关的有三处:`npm run test:client` 里的 `changing-words.test.ts` 写出错在哪个文件、哪一行、该怎么改(它看不出哪些字会接连变两次,只认得状态行;名字、提示和占位字,只认得当场写着两种说法的);`npm run lint` 不许类名里有 `translate-`;浏览器脚本 `tests/browser/translated-pages.ts` 在翻译过的和没翻译的两个页面上同时做每一页的动作,逐句比对。别的浏览器脚本加上 `tests/browser/translated.cjs`,就在翻译过的页面上再跑一遍。
- **Button**(`components/ui/button.tsx`):主按钮 accent 实底白字(`lg`,高 32px,悬停 `accent-hover`,按下 `accent-pressed`);安静按钮白底或透明底,悬停 `hover-wash`;图标钮同尺寸 `md`。**焦点指示 = 实色 `accent` 环(按钮 3px;输入框、多行文本框与 Select 用 1px 边框加 1px 外环共 2px,外加 3px `accent-soft` 光晕;契约允许 2–3px)**;实色环是唯一合格指示,光晕只是装饰。链接也戴这个环(2px,离字 2px;下划线低的链接把环放低一点,不让两条线叠在一起),全站没有一处用浏览器自带的框(2026-12-24 所有者的决定):漏写的链接 `npm run lint` 会报错;浏览器脚本 `tests/browser/shared-components.ts` 用 Tab 从头到尾走完每一个页面,停到的每一处都要戴着环,新页面没加进它的清单也算失败。等应答时焦点不丢,见 Focus while waiting。
- **Focus while waiting**(等应答时和做完以后的焦点;Button 与 Input,`components/ui/held-focus.ts`;票 18):浏览器自带的 `disabled` 当场把焦点拿走,做完也不还。所以用键盘按的按钮和光标所在的输入框,等应答时不写 `disabled`,改写 `aria-disabled`(输入框再加 `readonly`):焦点和焦点环一直都在,整个不变淡,靠转圈和字说在忙(待发布块的 Publish 照旧变灰,环不变);再按没反应,输入框里的字改不了;做完照常能用;等的时候已经用 Tab 挪开的,不拉回来。用鼠标或手指按的,和没有焦点的,一切照旧:写 `disabled`,变淡或变灰,不在 Tab 的顺序里;手机和平板上的输入框也照旧,提交以后屏幕键盘才会收起。所以下文各页说等待时「变灰」的,都不算戴着焦点环的那一个。搜索框从不停用:等的时候照样能改字、能再搜,后一次作数。按住 Enter 不放只算一下,焦点中途到了别的按钮或链接上也不会按到它。**按完就消失、或者原地变成另一件事的按钮,写明把焦点交给谁**(Button 的 `heir`;变成另一件事的再写 `task`,就是现在按下去做的那件事):那一个戴着焦点环接住,页面不滚动;它自己正忙时也接住,按了没反应。挑离得最近、再按一下也不会发布、恢复、清空或删除什么的那一个:Overview 一行里的 Confirm 与 Cancel 给这一行的同步按钮;待发布块的 Publish 与 Restore 给底下复制公开链接的按钮,没有那一行时给卡片;记录页的 Confirm deactivation、Cancel 与 Try again 给 Refresh from registry;前缀的 Save location、Cancel 与 Clear 给这一行的 Edit;读到最后一页的 Load more 给新读到的第一行(记录页是 Edit,用户目录是 Inspect),一行也没多时给最后一行;版本页的 Restore 给上面的标签 Versions;提示条里的按钮给进提示条之前的那个控件,它不在了就给导航里的当前页。账号页、字典页、Settings、Replace… 与对话框有自己写明的去处。类名里 `disabled:` 只管没有焦点的,`data-disabled:` 两种都管。浏览器脚本 `tests/browser/focus-kept.ts` 在 Chromium、Firefox 与 WebKit 下把这些按钮和输入框都按过一遍。
- **Checkbox**(`components/ui/checkbox.tsx`):全站只有这一种样子(票 8),不用浏览器自带的:16px 方框,4px 圆角,1px `ink-secondary` 边框(未勾时对它所在的底 ≥3:1,sunken 底也算),勾上是 `accent` 实底,勾与主按钮的字同色;焦点环同 Button;点标签也能勾。用在字典页应用前的 "I've checked the list."、登录时设置两步验证的 "I saved these codes" 和 `/identity/mfa` 的 "I saved my recovery codes"。
- **Segmented control**(几项里选一项的开关,`components/ui/segmented-control.tsx`;票 8):Strip order、Theme 的三个按钮、Settings 页的 Encryption 与 Public pages 的 On | Off 是同一个组件。`toggle-track` 底的小轨道(`md` 圆角,2px 内边距),选中项底下是一块白底 + 1px ring 的滑块(`shadow-control`),每一项都和最宽的那项同宽。滑块的位置写在服务端发来的页面里,脚本到达之前就在选中项底下。语义是 `radiogroup`:Tab 停在选中项上,方向键移到前后一个并选中,首尾相接;Enter 与 Space 选中焦点所在的那个,在表单里也不提交表单;再选一次已选中的不算改动。选项少、一行放得下时用它,多了用 Select。
- **Nav item**(侧栏):高 32px,`md`;当前页 = 白底 + 1px ring + 500 字重,这块白底是一个滑块,点击时立刻滑到新行(120ms,只动 transform);其余悬停 `hover-wash`。页面切换见 Page turn。计数右对齐 `micro-mono tabular`。
- **Page turn**(页面切换,`components/app/page-turn.tsx`):侧栏是账本目录,**滑块往下、纸往上**,反之亦然。旧页 40ms 退场、新页 90ms 进场(晚 20ms,避免重影),位移 6px(切换要跟手,不在 120/160/200ms 的刻度上;另一处不在刻度上的是 Theme 的 240ms),只动 opacity/transform,外壳不参与。外壳内任何链接一点击,旧页立刻沉到 60% 透明度直到新页到达;悬停或聚焦链接时就开始预取(`IntentLink`,最长 30s 有效,写操作的 `router.refresh()` 会清掉)。Overview 最多等数据 250ms,就绪则整页一次进场;更慢才翻到 "Loading overview…",内容到达时再上浮(120ms,它自己的 CSS 动画 `ledger-arrive`;不用视图过渡,因为直接打开时那会拍下整页,上浮的时候 Chrome、Edge 与 Safari 不让点击落到页面上。看得见就点得到,从第一帧起;票 18)。这只管第一次到达:已经打开的 Overview 在同步、发布、恢复之后刷新,或用箭头换到另一份草稿时,不管数据来得快慢,原来的内容都留着、照样能用,新的到齐了原地换上(`components/app/overview-arrival.tsx`;票 17)。刷新以后,结果句、没回答的问题、焦点、页面位置和展开的日志都在。换草稿以后,焦点还在那个箭头上,展开的日志和各行的结果句也在,只有旧卡自己的结果句随它一起换掉,页面照链接停到新的那张卡上(`#pending`)。从按下箭头算起,过了 250ms 新的还没到,旧的那张白卡就沉到 60%(80ms),到了再恢复;标题行和箭头不变淡,焦点环也就不淡。这 250ms 是等待,不是动效,`prefers-reduced-motion` 下照样等,然后一步变淡。浏览器脚本 `tests/browser/overview-refresh.ts` 在 Chromium、Firefox 与 WebKit 下把快慢两种都走过一遍,上浮时的点击也在里面。Locations 与 My ASNs 由服务端带数据渲染,不会先 0 后 N;其余客户端取数的列表随后 120ms 淡入,加载提示延迟 240ms 才显示。没有方向信息的跳转走无方向的翻页;不产生 view transition 的场景(首屏、后退键、不支持的浏览器)退回 `ledger-rise`。**同页标签不翻页**:同一条 ASN 记录的 Prefixes/Versions 共用一张纸(`sheetKey`),页头不动,下划线一点就移,等待时只有标签下的内容变淡。
- **Select**(`components/ui/select-field.tsx`):不用浏览器原生下拉。触发器高 32px、`lg`,白底;列表是白色浮层(`xl`,popover 投影),只淡入不放大,行高 32px、`md`,悬停 `hover-wash`,选中配 `accent` 勾;超过 8 项带搜索。列表打开时停在当前值上,再选一次已选中的那一行(点击或回车)只收起列表,不算改动——级联里改动会清空下面的级别。值只在打开的列表里选中一行时改变:在收起的触发器上打字什么也不做。搜索按代码或名字找(`HK` 与 `hong` 都行,重音可省),回车选中高亮的那一行;没有匹配时写 "No matches.",回车不收起列表、不提交表单。列表不挡页面:打开时页面照常滚动,按列表以外的地方收起它,按到的按钮照样生效;Tab 收起列表并走到下一个控件;在搜索框里 Home/End 移动文字光标,PageUp/PageDown 跳到第一行/最后一行。
- **Dialog**(`components/ui/dialog.tsx`):居中,黑 50% 遮罩,200ms 淡入并从 95% 放大,收起相反。Esc、按遮罩、关闭钮与 Cancel 都能收起,焦点回到打开它的按钮;那个按钮随它的行一起消失时,焦点去最近的一个(删掉最后一个城市或邮编时是表单的输入框),页面不滚动。请求进行中(`dismissible={false}`)什么都收不起它,也不会提交第二次;失败时它留着,填过的内容也在。
- **Sortable header**(可排序表头,记录页前缀列表的 Network 与 Location;`components/catalog/prefix-manager.tsx`):表头文字本身是一个安静的按钮,字号与颜色同表头(11.5px `ink-secondary`,悬停转 `ink`),焦点指示同 Button(3px 实色 `accent` 环)。当前排序列旁是 lucide ArrowUp / ArrowDown(`ink-secondary`),另一列是 ArrowUpDown(`ink-tertiary`,装饰);方向由 `th` 的 `aria-sort` 说给屏幕阅读器,箭头 `aria-hidden`。点同一列反转方向,点另一列从升序开始;排序由服务端对整条记录完成,换排序与搜索同一体验(保留当前行、不闪 Loading),记在网址 `?sort=` 里(默认网络升序时不写)。State、Last seen 不可排序;390px 无横向滚动。
- **Data table**(数据表,`components/ui/table.tsx`;2026-12-09 所有者的决定,全应用的表:记录页的前缀表与版本表、Locations 的城市与邮编表、管理员的用户与资源表):**列宽固定,不随屏幕上的行变化**——换排序、搜索、Load more、展开或收起编辑行、读取完成时,表头与每一列的左边缘都不动。做法是固定表格布局:每一列定宽,只有一列(通常是 Location 或名字列)吃剩下的宽度。网络列(CIDR,mono)固定约 20 个等宽字符,放得下 `2404:c140:2300::/40` 这类常见 IPv6;更长的在 `:` 或 `/` 后折行,不撑宽列。吃剩余宽度的列放不下时折行,不撑宽表格;动作列按它的按钮定宽、右对齐。手机隐藏的列隐藏后,其余列照样定宽;390px 无横向滚动。表放不下时按表自己的宽度(容器查询,不是窗口,也从不看内容)让一步,信息一样不少,屏幕阅读器也照样读得到(所有者 2026-12-09 的决定)。这些规则看的是表宽,所以手机和开着侧栏时的半宽栏都会用到:表宽不足 24rem 时,有两个按钮的动作列改为上下叠放,城市与邮编表的 Country or region 列收窄、表头折成两行(行高不变);邮编表宽不足 27rem(手机,或开着侧栏时的半宽栏)时 Subdivision 接在 Country or region 后面(`Hong Kong · NKT retired`);版本表宽不足 34rem 时行数接在版本号下面(`81 lines`,Lines 列隐藏),状态 "Serving now" 移到当前版本那一行本就空着的动作格里,Created 吃剩余宽度、时间折到日期下面(日期本身不断开)。定宽按最宽的内容留余量:版本号到 `v10000`、行数到 feed 上限 `200,000`、正文字体比 Liberation Sans 宽 8%(特意多留:Segoe UI 与它差不多宽,SF 最多宽 4%),等宽字体按最宽的 DejaVu Sans Mono 量。"不横向滚动"只有一个例外:md 起开着侧栏、窗口窄于约 820–945px(各表不同)时,前缀表与管理员的表有一个最小宽度,在自己的框里横向滚动,而不是把吃剩余宽度的列挤没;页面本身仍不横向滚动,列宽也不随行变化。
- **Page message**(`floatLine`):页面级状态文字浮在内容上方的间隙里,出现时不推动下方内容。用户目录(`/admin/users`)的结果句最长:窗口 1280px 起最宽 760px,折成两行;不足 1280px 时搜索框可能折到句子下面,间隙只容一行,多出来的几行把表往下推,不盖住搜索框。
- **Row action**(行内同步入口):图标钮(`md`,lucide RefreshCw),位于网络行名字列下方、计数字左侧任一固定位置;进行中图标旋转并配文字状态;视觉继承 Button 图标钮规则。同步只在真的要调注册表时记一次,按账号限 60 次 / 15 分钟(请求另按账号限 600 次,没有全站上限),超限时状态行(`ink-secondary`,不用红)写 "Too many syncs. Try again in N minutes."(只认 `rate_limited`;其他 429,如代理给的,写 "Syncing is busy right now. Try again in N minutes.");N 取应答 `Retry-After` 秒数除以 60 向上取整,1 写作 "1 minute",读不到时写 15;记录页的 Refresh 同一句。同步以后,再发布一次一行也不会改动公开文件,记录就不是草稿:侧栏、句子和待发布卡都不说有东西在等(票 26)。这里的状态行只说数目;记录页的结果句也只说数目,同步以后是草稿时才在后面接 "The public link keeps its last published version — and still answers 404 if nothing was ever published — until you publish."。
- **Address strip**:高 32px 的块行(间隙 3px,每块 1px `block-edge` 描边;超过 48 块时块间改为细纹、描边上移到游程,否则描边会吃掉块的底色)+ 城市标尺(每游程一刻度,占比 ≥8% 且放得下、或命中时显名);稠密段用 3px 细条纹纹理;悬停命中城市,其余 20% 透明度;擦洗线 2px 无过渡,下划线 120ms 过渡。feed 行是展开后的 `/24`、块是标注的前缀,所以 draft 标记落在**覆盖该行的最具体前缀**上(行的位置就由它决定),不标记已被子前缀接管的父前缀;稠密段不画块,也没有标记。图例见 Legend。
- **Legend**(国家图例,Address space 头部右侧):色样方块 + 国家名 + 计数,纯文字可读,`micro`/`micro-mono`;Other 行显式标注 "Other"。不用色块-only。ISO 3166 已作废的国家或地区在名字后面标 "retired"(Retired mark,读作 "Andorra retired 12");折进 Other 的不单独标。只有页面上确实有块带 draft 标记时才显示 Draft 行。
- **Strip order**(地址条排序,`components/app/strip-order.tsx`;2026-12-10 所有者选定):Address space 区块标题右边、图例左边一组两项的 Segmented control——Address(默认,按地址先后,即原来的画法)与 Location(按位置聚在一起)。文案用 Location 而不是 Country:这一级在界面上叫 country or region,记录页同样的排序也叫 Location。外观:`toggle-track` 底的小轨道(`md` 圆角,2px 内边距),两项各高 22px、12px 字、`ink-secondary`;选中项是白底 + 1px ring(`shadow-control`,与侧栏滑块同一外观)+ 500 字重 + `ink`,这块白底是滑块,点击时立刻滑过去(120ms,只动 transform;RM 下瞬时)。轨道在浅色下就是 `hover-wash`;深色下是嵌进纸面的一道槽,纸面上叠 40% 黑(约 `#100f0e`),对纸面约 1.09:1,与浅色相同。滑块两种模式都用 surface 色(`bg-card`),比轨道亮,看起来是凸起的一块:对轨道深色约 1.22:1,浅色约 1.20:1(Sally 2026-12-11 的决定;深色下 `shadow-control` 看不见,只靠明度差)。语义是 `radiogroup`("Order the strips by"),Tab 停在选中项上,方向键在两项之间移动并选中,焦点指示同 Button。Location:每条地址条按国家或地区聚在一起,国家或地区的先后与图例相同(全页前缀数从多到少,同数按代码);里面按地点聚在一起(城市;只标到国家或地区的前缀以国家或地区命名),地点按这条记录的前缀数从多到少、同数按名字;每个地点内部仍是地址先后。同一地点只画一段,标尺上只有一个刻度;国家或地区之间的间隙是 6px(其余 3px),因为第三档灰会重复(Germany 与 Other 同色)。其余一律照旧:悬停整座城市高亮、检查卡、键盘(方向键沿着画出来的顺序走,Shift 在地点之间跳)、draft 标记跟着块走、稠密记录每个地点一段(读数 "#k of N in City" 按地点内的地址先后数)、图例与屏幕阅读器的摘要。切换时开关和各条地址条同时按新顺序重画(各段照首次载入那样淡入),从不一条一条地换;已固定的检查卡收起,焦点在卡片里时回到这条地址条(和按 Esc 一样),在别处时不动。选择记在这台浏览器(Cookie `ledger-strip-order`,一年;选回 Address 时删掉;https 上带 Secure,与登录 Cookie 一致,http 的本机上不带),服务端按它渲染,所以打开页面就是上次选的顺序,不会先画地址先后再跳;换浏览器或设备从 Address 开始。每个标签页在内存里只记一个顺序,开关与每一条地址条都画它,所以两者始终一致;悬停、擦洗、方向键都不读 Cookie。这个顺序只在三种时候变:这个标签页自己切换;另一个标签页切换后发来通知——通知里带着顺序,不必等读到新的 Cookie,这个标签页一直在屏幕上(比如两个窗口并排)、不回到前台也立即跟着换;标签页回到前台时重读 Cookie——Cookie 在开关以外被删、过期或被改掉时,最晚这时跟上。一个标签页只开一个标签页之间的通知频道,自己发的通知自己不再处理一遍。每次打开 Overview,以及一直开着的 Overview 标签页每次回到前台时,Cookie 记着 Location 就从这一刻起再续一年,开关没出现时也一样(所有者 2026-12-10 的决定):Safari 和 iPhone、iPad 上的浏览器把脚本写的 Cookie 最多只留 7 天,续期让一周之内回来过的人一直留着这个选择;Address 没有 Cookie,什么也不写。只在两种顺序至少把页面上一条地址条画得不一样时出现:这条地址条跨两个以上国家或地区,或者它有地点分成了几段、地点的先后与 Location 不同(只有一个国家或地区、城市却交错的地址条也算);否则两种顺序画出来一样。记住的选择在它再出现时照样生效。390px 时标题与开关同一行、图例折到下一行,无横向滚动。不受影响的:待发布块的预览与发布出去的 CSV(文件本身的顺序,即地址先后)、记录页的前缀表(它有自己的 Network / Location 表头排序)。
- **Inspector card**:320px 白卡(`xl`,popover 投影),前缀 `data-strong`、城市/国家 `secondary`、完整 feed 行放在 canvas 底的 mono 条里。标题写这条前缀存着的位置 "City, Country"(没有城市时只写国家或地区),mono 条写 feed 实际打印的那一行:国家或地区已作废时标题照写存着的城市、名字后面标 "retired"(Retired mark:"Andorra la Vella, Andorra retired"),而那一行只剩前缀(`198.51.100.0/24,,,,`);固定后出现 Copy line / Edit location,点击条带与卡片以外的任何地方或按 Esc 收起,120ms 淡出;稀疏记录(≤160 前缀)的卡片内容随页面下发,点击立即完整出现,不发请求;稠密记录首次固定某前缀时才读取并记住,卡片等数据就绪才整体出现,不闪 Loading、不长大,读取超过 300ms 才先开卡(按钮占位不变高)。卡片内的链接只在悬停或聚焦时预取。白色 45° 小三角指向命中的块。
- **Pending diff card**:白卡;列名说明只是 UI 注释(真实 CSV 无表头行);`+` 行 `plus-wash` 底,`−` 行删除线加 `minus-wash` 底;底部状态条(`success` 勾或变更计数)与动作区(sunken 底);动作区按钮视觉继承 Button;发布中主按钮变灰不可点(转圈 + “Publishing…”,不显示时长),发布成功以后也留着灰的,到卡片换上新数据为止——那之前再按是把刚发布的又发一次;标注改过、算出的文件却与线上逐行相同时(比如把作废的地区换成 No subdivision——作废的地区本来就打印为空;或改了又改回去),草稿照样在等:标题仍是 Waiting to publish,版本只写当前版,行区列出线上文件的前几行,状态条是 `success` 勾加 "Publishing changes no lines — the live version already matches your annotations.",主按钮写 Publish(不带版本号)照常可点——字节相同的发布不开新版本,只把当前版记为对应这次标注,草稿标记随之消失(按一次 Sync 也会消失,票 26;从旧系统搬来、还没真正发布过的除外);toast 写 "Published as138997.csv v4" 与 "The file didn't change, so your public link still serves v4.",不带 Restore(没有可撤销的;2026-12-10 所有者的报告:句子说 "One draft is waiting.",卡片却没有可点的地方);页面载入时两个按钮先变灰,问过服务器这条记录有没有发布在进行后才决定可点或转圈。发布只在真的建新任务时记一次(重放、加入在途任务与被拒的点击都不算),按账号限 60 次 / 15 分钟(请求另按账号限 600 次,没有全站上限;都与同步分开计数),超限时状态行写 "Too many publishes. Try again in N minutes."(只认 `rate_limited`;其他 429 写 "Publishing is busy right now. Try again in N minutes."),N 的取法同 Row action,不建任务;My ASNs 的 Publish 同一句。网站的磁盘空间不够、开始不了新的发布时(503 `storage_low`),两处的状态行都写 "This site is low on storage space, so nothing was published. Public content is unchanged. Contact the administrator.",不建任务、不计次数;其他 503 照旧写 "The publish request was not accepted. Try again."。
- **Operator log**:无框三列 `44px | 64px | 1fr`(mono):时间、动词(publish 用 accent)、对象+附注;新条目蓝晕闪一次并上浮进场(reduced-motion 下改为持久标记)。
- **Toast**:顶部居中白卡(`xl`,popover 投影),`success` 勾 + 标题 + 附注 + 可选 Restore 动作;含手动关闭;计时规则见 EXPERIENCE·Toast,按过里面的按钮以后焦点去哪见 Focus while waiting。
- **Sidebar footer**:圆形白底首字母章(mono)+ 邮箱/角色(整块是通往账号页 `/account` 的链接;手机上是页头的首字母章)+ 登出图标钮;折叠态保留 aria-label(行为见 EXPERIENCE)。在 `/account` 时这一行就是当前页(`aria-current="page"`):它不在 Nav item 的滑块上,有自己的当前态——展开时整行白底 + 1px ring(`bg-card shadow-control`,与滑块同一外观),邮箱照常 500 字重;折叠时这块白底只框住首字母章(行不再缩到比章还窄);首字母由 `ink-secondary` 转为 `ink`。点击时与滑块一样立即显示为当前,两种状态之间不改变任何尺寸。手机页头在 `/account` 时的页名为 "Account"。
- **Theme**(外观开关,`components/app/theme-switch.tsx`;票 6。2026-12-16 所有者决定不要弹出菜单,改成直接点的按钮,切换要有动画):Light、Dark、System 三选一,默认 System——跟随设备,没选过的浏览器看到的与这个开关出现之前完全一样。**位置**:侧栏最下面、账号那一行的分隔线上方一行,离分隔线 8px,离上面的内容至少 16px(侧栏比窗口高、要滚动时也是,行高照旧),与 Nav item 同高同宽。它不是页面,不在导航里,导航的滑块从不停在它上面。**三个按钮**(侧栏展开时;Segmented control):左边 12px `ink-secondary` 的 "Theme",从图标列开始;右边是 Light、Dark、System 三个图标钮(lucide Sun、Moon、Monitor,14px),各 28×24px,靠行的右边。外观同 Strip order 的开关:`toggle-track` 底的小轨道(`md` 圆角,2px 内边距),选中的那个是白底 + 1px ring 的滑块(`shadow-control`)加 `ink`,其余 `ink-secondary`、悬停转 `ink`;悬停提示与屏幕阅读器读到的名字就是 Light、Dark、System。**一个按钮**(放不下三个的地方;共用的 Button):侧栏收起时,图标列里只剩一个 16px 的图标,就是当前选择,整行的悬停底同 Nav item;手机上是顶栏头像左边的一个图标钮(与 Sign out 同样的图标钮),顶栏原有的页名、头像与 Sign out 照旧,390px 不折行。两处的名字与悬停提示都写当前值("Theme: Dark")。点一下换到下一个:从 System 先到设备没有的那一种,第一下总看得出变化;再到设备自己的那一种;再回到 System(浅色设备上是 Dark → Light → System)。**键盘**:三个按钮是一个 `radiogroup`(名字 "Theme"),Tab 停在选中的那个上,方向键移到前后一个并选中,首尾相接;一个按钮时 Enter 或 Space 换到下一个;焦点指示同 Button。按住不放只算一下,整页不会来回闪。焦点在这里时按 `[` 折叠或展开侧栏,焦点跟到接替它的那个按钮上。没有切换外观的快捷键。**生效**:选了立刻生效,不刷新、不离开当前页。整页从旧颜色淡到新颜色(240ms,`ease-in-out`),滑块同时滑过去(240ms,`cubic-bezier(0.2,0,0,1)`,只动 transform);只有一个按钮时旧图标先落下去(80ms),新图标再升起来(160ms)。淡的是颜色 token 本身:head 脚本把 `.dark` 里的每个颜色登记成颜色(`CSS.registerProperty`),让它们在 `<html>` 上从屏幕上此刻的值走到新值;页面上的一切都从 token 取色,所以处处同步。页面一直是活的,这期间照样能点、能翻页,走到一半再点一下,就从当时的颜色接着走。`html[data-theme-fade]` 只在这段时间里有,它关掉其他所有过渡,免得自己带颜色过渡的元素慢半拍(自动填充的输入框除外,见 `globals.css`)。`prefers-reduced-motion` 下与后台的标签页里一切立刻换好,滑块和图标也不动;设备或其他标签页带来的切换同样淡过去。**记忆**:选择记在这台浏览器的 localStorage `ledger:theme`(`light` 或 `dark`;System 就是没有这个键,别的值都按 System 读);不按账号同步,服务端从不读它,换浏览器或设备从 System 开始。存不下时(浏览器拒绝网站存储)不报错,这个标签页照样换,下次打开回到 System。Safari 与 iPhone、iPad 上的浏览器会清掉一周以上没来过的网站用脚本存下的数据,隔一周以上再来可能回到 System(所有者 2026-12-11 接受;地址条排序也是这样)。**第一眼就对**:根布局(每种语言一个,共用 `components/app/document.tsx`)在 `<head>` 内联的脚本(`lib/client/theme.ts` 的 `themeScript`)在第一次绘制之前读出选择,给 `<html>` 写上 `.dark` 与 `data-theme`(`light` 或 `dark`;System 时没有),每个页面都一样,身份页也是。有两种页面是 React 在浏览器里整页画出来的:直接打开以 `notFound()` 收场的页面(不认识的记录、非管理员打开 `/admin/users`),Next 发来的是没有这段脚本的空文档;浏览器扩展或翻译工具在 React 接手之前改过的页面,React 会整页重画,顺带清掉 `<html>` 上的标记。这两种都由根布局里的 `ThemeBoot`(`components/app/theme-boot.tsx`)在绘制之前再调用同一个函数,照样是选好的样子(监听每个文档只装一次,再调用只把选择重新写上)。它是 `.dark`、`data-theme` 与存下的键唯一的写入者:React 只发事件请它换,并读 `html[data-theme]`。滑块停在哪个按钮下、哪个图标用 `ink`、只有一个按钮时露出哪个图标,都由 `globals.css` 按 `html[data-theme]` 定,所以选了 Dark 的人第一眼滑块就在 Moon 下,不先画 System 再跳。System 跟着设备实时换深浅,Light 与 Dark 不理会设备。**其他标签页**:另一个标签页写了、删了这个键或清空了存储(`storage` 事件),这个标签页——外壳里的页面或身份页——不刷新就跟着换,开关随之更新。**浏览器自带的部分**:`color-scheme` 随页面(`:root` 为 `light`,`.dark` 为 `dark`),深色页面上的滚动条等也是深色。身份页(登录、注册、找回、两步验证)与公开页没有开关,只按所选外观显示;只有这三种外观。浏览器脚本 `tests/browser/theme-switch.ts` 在 1280px(侧栏展开与收起)与 390px 下走过一遍,`tests/client/theme.test.ts` 在 `node:vm` 里跑 head 脚本本身。
- **Account page**(账号页 `/account`,外壳内;草稿 B,2026-11-13 用户选定):句子 "Your account.",说明 "Who you are here, and how you sign in."。下面四张白卡(平台管理员没有最后一张),宽不超过句子的 760px:**Profile**(34px 首字母章 + 邮箱 + "角色 · verified · since 4 Nov 2026",日期 UTC)、**Security**(`label | value | action` 发丝线分行:Password · Set + Change;Passkey 或 Authenticator app · `success` 状态点 + On,否则 Off(passkey 账号这一行带 Replace);Recovery codes · mono 剩余数 + "of 10 left" + Regenerate;卡底 sunken 行 Two-step · 说明 + Reset;Regenerate 与 Reset 只在第二因素为 On 时出现)、**Sessions** 与 **Delete account**(都见下)。Profile 卡只展示信息,是"白卡只给表单等动作区"的已接受例外(2026-11-13);Reset 与 Delete 是破坏性操作,和其他破坏性操作一样用 `destructive` 字色(安静按钮外形)。所有值来自服务端一次本人读取;读取失败只显示 "Couldn't load your account. Reload to try again.",不显示任何值。**Change**(9.4,Password 行,安静小按钮,展开时 `aria-expanded` 并保持 `hover-wash` 底):在行下原地展开表单,从值列下方开始(手机占整行),展开与收起有动效(见下文外壳)——Current password 与 New password 两个输入框(`autocomplete` 分别为 `current-password`、`new-password`)、一句说明("Use 12–128 characters. Other sessions will be signed out; this browser stays signed in.")、主按钮 Change password 与 Cancel;新密码先在浏览器按 12–128 个字符(按 code point 计,与找回密码表单同一检查;含孤立代理字符的也算不合格,同样提示长度那句)查一遍,不合格不提交;不要求第二因素。进行中输入框与按钮变灰,主按钮转圈 "Changing…"。成功后本浏览器换到新 Cookie(过期时间不变)继续登录,其他会话全部结束。结果是行下一条 `ink-secondary` 状态文字(`role="status"`,页面刷新后仍在):"Password changed. Other sessions were signed out."(没有其他会话时 "Password changed.";只认服务端成功,随后表单收起、页面刷新,Sessions 卡只剩本浏览器);"Your current password didn't match. Nothing changed."(401,随后页面刷新,本浏览器的会话已失效时回到登录);"Use 12–128 characters for your new password."(400 或浏览器检查);"Too many attempts. Try again in N minutes."(N 的取法同 Row action;登录、注册、找回、重发验证邮件与两步验证页的限流同一句);应答丢失或读不懂(可能已经改了)时说 "Couldn't tell whether your password changed. If you're asked to sign in, try the new one.";其余失败统一 "Couldn't change your password. Nothing changed."。**Replace**(9.2,只对 passkey 账号显示,安静小按钮,展开时 `aria-expanded` 并保持 `hover-wash` 底):在行下原地展开表单,从值列下方开始(手机占整行),展开与收起有动效(见下文外壳)——Current password 输入框、一句说明("Your device confirms your current passkey, then creates the new one. Without the current one, sign in with a recovery code and replace within 10 minutes.",恢复码不在本页输入)、主按钮 Continue 与 Cancel;一次提交走完两次设备提示(先确认当前 passkey,恢复码登录后 10 分钟内跳过这一次;再创建新的),进行中按钮变灰转圈 "Replacing…",状态行随步骤说 "Confirm with your current passkey…"、"Create the new passkey on your device…";第二次提示被关闭、被浏览器拒绝,保存失败或保存被限流时,说明改为 "Confirmed. Your device can now create the new passkey.",主按钮变成 Create new passkey,5 分钟内不必再证明。结果是行下一条 `ink-secondary` 状态文字(`role="status"`):"Passkey replaced."(只认服务端成功,随后表单收起、页面刷新)、"The passkey prompt was closed. Nothing changed."、"Too many attempts. Try again in N minutes.";保存的应答丢失或读不懂(可能已经换了)时说 "Couldn't tell whether your passkey was replaced. Sign in again to check.";其余失败统一 "Couldn't replace your passkey. Nothing changed."。**Regenerate**(9.5,Recovery codes 行,安静小按钮,展开时 `aria-expanded` 并保持 `hover-wash` 底)与 **Reset**(9.5,Two-step 行,`destructive` 字色的安静小按钮,同样的展开态)在行下原地展开表单,从值列下方开始(手机占整行),展开与收起有动效(见下文外壳),证明就是原有接口要求的那一份:Current password 输入框;认证器账号另有 Authenticator code 输入框(不必填:恢复码登录后 10 分钟内只凭密码就够一次,这由服务端在开始时告知),passkey 账号在提交后弹一次设备提示确认当前 passkey(同样的 10 分钟内不弹),状态行说 "Confirm with your passkey…";恢复码不在本页输入,两张表单的说明都以 "Without your passkey, sign in with a recovery code; your password is then enough once, within 10 minutes."(认证器账号为 "your authenticator")结尾——恢复证据只能用一次,用掉即失效。Regenerate 的说明前半句是 "Your current codes stop working, and 10 new ones are shown once.",主按钮 Regenerate codes(进行中转圈 "Regenerating…")与 Cancel;只有服务端给回恰好 10 个格式正确、互不相同的码才算成功:表单换成恢复码面板——状态行 "Save these 10 codes now. They won't be shown again, and your old codes no longer work." 在上,下面是 `surface-sunken` 底的 mono 码表(放得下两个码时两列,手机一列;一个码从不折行,窄到放不下一个码时码表自己横向滚动)、主按钮 Copy codes(写入剪贴板成功才显示 1.2s 的 "Copied")与 Done——码只在这个面板里,Done 或刷新后不再出现;面板收起(Done 或再点 Regenerate)、折完之后页面才刷新,行上计数随之变为 10(码还在屏幕上时刷新,读取一旦失败整页换成失败行,码就丢了)。Reset 的说明前半句是 "Reset removes your passkey and recovery codes and signs out every session, this one too. Then sign in and set up a new one."(认证器账号为 "your authenticator app"),主按钮为 `destructive` 实底的 Reset two-step verification(进行中转圈 "Resetting…")与 Cancel;只认服务端的 `reset: true`,随后浏览器去登录页(按钮一直转圈到离开),再次登录即进入首次绑定。两者进行中输入框与按钮变灰;结果是行下一条 `ink-secondary` 状态文字(`role="status"`):"The passkey prompt was closed. Nothing changed."、"Your password or second factor didn't match. Nothing changed."(只给完成请求的 401)、"Too many attempts. Try again in N minutes."、没有恢复证据又没填码时 "Enter the 6-digit code from your authenticator app.";其余失败——包括完成请求之前开始那一步的拒绝(如会话已结束的 401)——为 "Couldn't regenerate your recovery codes. Nothing changed." 或 "Couldn't reset two-step verification. Nothing changed.";任何 401 之后页面都会刷新,本浏览器的会话已失效时回到登录;完成请求的应答丢失、读不懂或不合格(可能已经生效)时,Regenerate 说 "Couldn't confirm the new codes. Regenerate again to get a set you can save.",Reset 说 "Couldn't tell whether two-step verification was reset. Reload to check."。失败后焦点回到要改的输入框。Change、Replace、Regenerate、Reset 与下面的 Delete(票 10)共用一个行内表单外壳 `components/app/row-form.tsx`(9.6,只是代码共用,上面描述的外观与行为不变):行上的安静小按钮(`aria-expanded`、`aria-controls`,展开时保持 `hover-wash` 底)、行下从值列开始(手机占整行)、展开与收起都有动效的面板、一直挂着的 `role="status"` 状态行、每张表单同一时刻只提交一次(按表单计,不同行的表单之间不互斥)、展开时光标进第一个输入框,以及提交结束后焦点回到下一步(要改的输入框或新恢复码面板;Replace 回到表单本身,注册阶段时是 Create new passkey;表单收起后回到行上的按钮);字段、文案、接口与结果处理仍归各自的表单。面板的展开与收起(`components/app/unfold.tsx`;2026-11-16 用户选定高度加淡入淡出,是与侧栏宽度并列的第二个 layout 动画豁免,Settings 页的 Email 卡也用它):展开时从零高度长出并淡入(200ms),收起时(Cancel、再点行上按钮、成功或 Done)折回并淡出(160ms),都用 `cubic-bezier(0.2,0,0,1)`,下方的行与卡片随之滑动而不跳动;`aria-expanded` 与 `hover-wash` 点击即变,不等动效;收起中的面板已算收起,`inert`(不能聚焦、输入或提交,对辅助技术隐藏),停在收起那一刻的样子,折完才离开 DOM;动效中再点行上按钮就从当前位置折回来,始终只有一份;只在动效中纵向裁切,展开后焦点环完整、码表照常自己横向滚动;`prefers-reduced-motion` 下两端都瞬时到位;状态行一直挂着;状态文字出现时不做动效,行收起时(Cancel、Done、再点行上按钮)它随面板在同一 160ms、同一曲线里折回并淡出,折完才清空,下方内容不会先跳一下(所有者 2026-11-21 的决定)。恢复码面板用同一个动效:表单收起的同时码表展开,收起时码一直可读到折完。Replace 的第一段(begin、没有恢复证据时确认当前 passkey、证明请求)与 Regenerate、Reset、Delete 走同一个 `components/app/two-step-proof.ts`,第二段与文案仍是它自己的。浏览器脚本 `tests/browser/passkey.cjs` 在 1280px 与 390px 下走过五张表单的成功与失败(覆盖范围见 `docs/identity-passkey.md`)。**Sessions**(9.3):区块标题 Sessions,同一行右侧 `ink-secondary` 的 "N active"(数字 mono);卡内每行是一个仍有效的登录会话(本账号、完整会话、未撤销、未过期、`auth_version` 为当前),新的在上,`device | since | action` 发丝线分行:设备是登录时记下的粗粒度 "Browser · OS"(如 "Chrome · Windows",认不出或 9.3 之前签发的会话写 "Unknown device");"since 13 Nov 09:12 UTC" 用 mono `ink-secondary`;当前这个浏览器的 action 列写 "This browser"(`ink-secondary`,本卡不登出它,侧栏的登出做这件事),其余每行一个安静小按钮 Sign out。停在两步验证那一步的登录(本账号、`password_verified`、未撤销、未过期、`auth_version` 为当前,来自同一次本人读取)不逐行列出,只计数。还有其他完整会话或有等待中的登录时卡底 sunken 行:有等待中的登录时先一行 `ink-secondary` 的 "1 sign-in waiting for two-step" / "N sign-ins waiting for two-step"(数字 mono),再 "This browser stays signed in." + 安静小按钮 Sign out all other sessions(连同停在两步验证那一步的登录一起结束)。进行中所有按钮变灰,点的那个转圈 "Signing out…"。结果是卡下一条 `ink-secondary` 状态文字(`role="status"`,页面刷新后仍在):"Session signed out."、"That session had already ended."、"Other sessions signed out."、"No other session was signed in."(都只认服务端的应答,随后页面刷新,列表重新来自服务端);服务端拒绝时 "Couldn't sign out. Nothing changed."(本浏览器的会话已失效时刷新后回到登录);应答丢失或读不懂时 "Couldn't confirm the sign-out. Reload to check."。卡宽不足 512px 时时间移到设备名下方。**Delete account**(票 10,2026-12-23 所有者选定放在页面最下面、Sessions 后面单独一张卡;平台管理员没有这张卡,接口也拒绝):区块标题 Delete account;卡里一行 `label | value | action`:Account · `ink-secondary` 的 "Erases everything in it, and can't be undone" · 安静小按钮 Delete(`destructive` 字色,展开时 `aria-expanded` 并保持 `hover-wash` 底)。点开只展开表单,什么都不发:先是说明 "This erases your account, ASN records, prefixes, cities, zipcodes and version history. Your public links stop working at once. It can't be undone.",再是 Reset 要的那份证明(Current password 输入框;认证器账号另有 Authenticator code,passkey 账号在提交后弹一次设备提示;恢复码登录后 10 分钟内只凭密码就够一次),输入框下面是与 Reset 同一句的恢复码说明,最后是 `destructive` 实底的 Delete account(进行中转圈 "Deleting…")与 Cancel。这张卡在页面最底部,所以表单展开时页面逐帧跟着往下滚,直到说明、输入框、按钮和一条状态文字的位置都露出来;窗口比卡片矮时停在卡片顶端;RM 下一步到位。只认服务端的 `deleted: true`:浏览器随后整页打开登录页(不走前端路由,标签页里不留这个账号的任何东西,按 Back 也看不到;按钮一直转圈到离开),登录页说一次 "Your account was deleted."(见账号页框架)。只删这一页显示的那个账号:浏览器可能已经在另一个标签页换了账号,所以 `begin` 应答之后先问一次 `GET /api/identity/session`,不是这一页的账号就什么都不再发,去登录页,两个账号都还在。没有删成时页面再问一次才说话:会话已经没了——上一次按其实已经删掉、另一个标签页删的、在别处被登出,或者换了账号——就去登录页,不说那一句;会话还在才说原因:"The passkey prompt was closed. Nothing changed."、"Your password or second factor didn't match. Nothing changed."、"Too many attempts. Try again in N minutes."、"Enter the 6-digit code from your authenticator app.",其余失败为 "Couldn't delete your account. Nothing changed.";会话读不到时只说应答本身能证明的:完成请求的 401 按无法确定处理,第一步就没成或设备提示被关掉时说 "Couldn't start. Try again."。完成请求的应答丢失、读不懂,或服务端自己也不知道结果时说 "Couldn't tell whether your account was deleted. Sign in again to check."——页面从不在不知道时说 "Nothing changed"。页面本身不写任何东西:Change、Replace、Regenerate、Reset、Delete 与 Sessions 的两个登出是调用身份接口的客户端动作(Change 为 `POST /api/identity/change-password`,见 `docs/identity-password.md`;Regenerate 与 Reset 为第二因素所属服务的 `POST /api/identity/{passkey|mfa}/begin` 再接 `.../regenerate`、`.../reset`,接口不变,见 `docs/identity-mfa.md`;Delete 同样先 `begin` 再接 `.../delete`,见 `docs/account-delete.md`;两个登出为 `POST /api/identity/sessions/revoke`、`/revoke-others`,见 `docs/postgresql-sessions.md`)。已完成两步验证的会话打开 `/identity/mfa` 会来到本页,那里的管理界面已删除。手机宽度 label 列收窄,390px 无横向滚动(展开的 Change、Replace、Regenerate、Reset、Delete 表单、恢复码面板与 Sessions 卡也一样,展开与收起的过程中也是)。
- **Dictionary page**(字典页 `/admin/dictionary`,外壳内,只给平台管理员;epic 10 故事 1、2):侧栏在 Administration 下多一行 Dictionary(lucide `Globe`),非管理员看不到这一行,直接打开页面得到 404,未登录去登录页。句子说字典跟的是哪个 iso-codes 正式版:"The dictionary follows iso-codes 4.20.1.",说明 "Last synced 17 Nov 2026 08:12 UTC by a@b.example."(时间 UTC,操作人是应用那次同步的平台管理员邮箱);从没同步过时句子是 "The dictionary has never been synced.",说明 "It still holds the bundled GeoNames snapshot.";版本读不到时句子是 "The dictionary.",说明 "Couldn't load which release it follows. Reload to try again."。句子下面一张白卡,宽不超过 760px:一句说明("Compares the newest iso-codes release with the dictionary. Nothing changes until you apply.")与安静按钮 Check for updates(进行中转圈 "Checking…")。有变化时卡里展开预览:mono 小标题 "iso-codes 4.20.1"(检查完焦点落在这里)、一行计数("1 country or region renamed · 284 subdivisions added · 80 subdivisions retired · 1 record of 1 owner will get a pending change",按分组的顺序只列非零项,数字随英文复数;末尾一项是这次应用会让多少条记录出现待发布改动、它们属于几位所有者,复数 "3 records of 2 owners will get a pending change",一条都没有时 "no record will get a pending change"——数的是未删的记录里仍在路由、用到要作废或恢复的代码的前缀所在的记录,与应用递增修订的条件是同一个);下面的变更表按类分组(Countries or regions added、Countries or regions renamed、Subdivisions added、Countries or regions retired、Countries or regions restored、Subdivisions retired、Subdivisions restored,每组一行 `ink-secondary` 小标签带 mono 数量),组内按代码排序,全部 mono 12px:新增是 `+ SG-01  Central Singapore`,整行 `plus-wash` 底,`+` 用 `draft-ink`;改名是 `CI  Ivory Coast → Côte d'Ivoire`,旧名删除线加 `minus-wash` 底,箭头 `ink-tertiary`(屏幕阅读器读作 "renamed from … to …");作废是 `− HK-NKT  Kwai Tsing District  used by 10 prefixes (9 routed)`,名字删除线加 `minus-wash` 底,`−` 与名字后面的用量都用 `ink-secondary`;用量是引用这个代码的前缀、城市、邮编行数(每一行都算,不论路由状态、不论记录是否已删除,与数据库里的直接计数一致;国家算它名下的全部行),只列非零的种类("used by 10 prefixes (9 routed), 1 city"),都为 0 时是 "unused",屏幕阅读器在名字与用量之间听到一个逗号;前缀数后面括号里是其中 feed 会打印的:仍在路由、记录未删(也就是应用会递增的那些),一个都没有时照写 "(0 routed)";恢复是 `+ GT-AV  Alta Verapaz`,与新增同样式;作废与恢复的行用字典里现有的名字(同步从不改地区名);ISO 给要恢复的地区另起了名字时,名字后面是 `ink-secondary` 的 "ISO: …"(`+ HK-NKT  Kwai Tsing District  ISO: Kwai Tsing`,只给人看,存的名字不变,屏幕阅读器在两个名字之间听到一个逗号);恢复的国家或地区没有这一项,ISO 的名字在改名那一组;变更表超过 24rem 自己纵向滚动(可聚焦,焦点环同 Button),长名字折行而不撑宽卡片;卡底 sunken 动作区右对齐:主按钮 "Apply iso-codes 4.20.1"(进行中转圈 "Applying…")与安静按钮 Cancel。应用会作废国家或地区,或作废超过字典有效地区 5% 时(所有者 2026-11-19 的决定;4.20.1 作废约 3,800 个中的 80 个,约 2%,不需要),按钮上方先是一行 `ink-secondary` 的提示——作废国家或地区时 "This release retires a country or region, which is rare. Check the list before you apply.",否则 "This release retires more than 5% of the subdivisions, which is rare. Check the list before you apply."——和一个复选框 "I've checked the list."(见 Checkbox),勾上之前 Apply 不可点,每次新的预览都从未勾开始。进行中所有按钮与复选框变灰。结果是卡下一条 `ink-secondary` 状态文字(`role="status"`,页面刷新后仍在),只认服务端的应答:"Dictionary updated to iso-codes 4.20.1. 1 record now has a pending change."(复数 "2 records now have a pending change.",没有记录被递增时只有第一句;随后预览收起、页面刷新,句子与说明换成新版本和操作人);再检查一次没有变化时 "Already up to date.";"Couldn't reach iso-codes. Nothing changed."(上游超时、连不上或非 200)、"The iso-codes release didn't pass validation. Nothing changed."、"Already up to date. Nothing changed."(应用时差异为空)、"The dictionary changed since you checked. Check again."(检查之后字典变了,要应用的版本比当前跟的旧,或卡片带回的七个计数与锁内重算的差异不符;这两句与上一句都会收起预览并刷新页面);应用的应答丢失或读不懂(可能已经写了)时说 "Couldn't tell whether the update was applied. Reload to check.";其余失败为 "Couldn't check for updates. Nothing changed." 或 "Couldn't update the dictionary. Nothing changed.";401 后页面刷新回到登录。Cancel 收起预览,焦点回到 Check for updates;应用失败而预览还在时焦点回到 Apply。应用的作废与恢复只改字典行的状态:前缀、城市、邮编保留原来的代码,已发布的版本与公开链接不变;仍在路由、用到这些代码的前缀所在的记录随之出现待发布改动(作废的地区写空;作废的国家或地区位置四列全空,城市与邮编也不打印),由所有者自己发布。页面本身不写任何东西:Check 与 Apply 是 `POST /api/admin/dictionary/check`、`/apply` 的客户端动作(见 `docs/admin-dictionary.md`);Apply 带回版本、摘要和卡片显示的七个计数,勾过确认时再带上它,改版之前打开的标签页只带版本与摘要,得到 400,页面说 "Couldn't update the dictionary. Nothing changed."。390px 无横向滚动(展开的预览也一样);浏览器脚本 `tests/browser/dictionary.cjs` 在 1280px 与 390px 下走过一遍。
- **Settings page**(设置页 `/admin/settings`,外壳内,只给平台管理员;票 9,2026-12-16 所有者选定"先看后改"):侧栏与手机导航在 Dictionary 后面多一行 Settings(lucide `Settings`),非管理员看不到这一行,直接打开页面得到 404,未登录去登录页。一个设置一节,一节一张白卡,节与节相隔 48px;第一节是 **Email**:网站的身份邮件经哪个 SMTP 网关发出;第二节是 **Public pages**,见本条末尾。句子 "Site settings.",说明 "They apply to everyone who uses this site.";网站还发不了邮件时(从没保存过,或换过邮件加密密钥、存着的 SMTP 密码解不开)句子是 "This site can't send email yet.",说明 "Sign-up and password reset emails wait until you set it up."。只有这一页说这件事,侧栏、手机导航、Overview 和别的页面都不提醒(所有者 2026-12-16 的决定)。两节各读各的:读不出来的那一节在自己的标题下面写 "Couldn't load the settings. Reload to try again.",不画卡片,绝不说成还没设置或 Off,另一节照常能用;Email 读不出来时句子是 "Site settings."。**一张卡,三个样子**:宽不超过 760px,`label | value` 发丝线分行同账号页的 Security 卡,依次是 SMTP server、Encryption、Username、SMTP password、From、Test,每行至少 52px(正好放一个输入框),三个样子里行的位置与顺序不变。(1)平时:值是文字,服务器、端口与邮箱用 mono;加密与端口算一项("STARTTLS, port 587");SMTP password 只写 `ink-secondary` 的 "Set",存着的密码从不回到页面;卡底 sunken 行左边 "Changed 2 Dec 2026 09:41 UTC by a@b.example."(查不到操作人时没有 "by …"),右边安静按钮 Edit(读作 "Edit email settings")。(2)正在改(按 Edit;还发不了邮件时一打开就是它,加密已选 TLS、端口已填 465,没有 Cancel):文字原地换成输入框(最宽 23rem),输入框向左多出 11px,所以字一个像素也不动。Encryption 是 TLS 与 STARTTLS 两段的 Segmented control(`radiogroup` "Encryption",滑块与键盘同 Strip order,每段高 28px)加 Port 输入框,下面一句说明("Encrypted from the start, usually port 465." 或 "Encrypted right after connecting, usually port 587.");换一种加密时,端口是 465、587 或空着就跟着换成常用的那个,别的端口不动。SMTP password 留空即沿用存着的那个(占位 "Leave blank to keep the saved one");换了服务器就必须重填(占位 "The new server's password"),因为存着的密码只发给它原来的服务器。卡底 "The old settings stay in use until you save."(还发不了邮件时 "Saving asks for your sign-in password."),右边主按钮 Save… 与安静按钮 Cancel(丢掉这次改的,不再问)。(3)保存前(按 Save…,每一项都合格):值又是文字。改了的写成旧值 → 新值,照字典页改名那一行:旧值删除线加 `minus-wash` 底,箭头 `ink-tertiary`(屏幕阅读器读作 "from … to …"),新值 `ink`,放不下时整个折到下一行;没改的用 `ink-secondary`;第一次设置没有旧值。不用橙色,橙色只给待发布的改动。SMTP password 写 "Replaced with the one you typed"(第一次设置时 "The one you typed")或 "Set",它的输入框此时不在页面上,两个密码框从不同时出现。Test 一行写这些设置测过没有("A test with these settings was accepted." 带 `success` 勾、"The last test with these settings failed." 或 "Not tested with these settings."),只提醒,不拦着保存。卡底换成 Your sign-in password 输入框、主按钮 Save settings 与安静按钮 Back(填过的都在,SMTP 密码也在),下面一句 "Sign-up and password reset emails will go out through smtp.example.com."。**每个输入框下面只有一句话**:平时是说明,没有说明就不占地方;填错时换成问题,一改就换回。填错不用红:输入框带 `aria-invalid`、边框 `ink`(有焦点时照常是蓝色焦点环),那句话也是 `ink`,内容选中,可以直接重打。按 Save… 或 Send test email 时浏览器先从上往下查,只写第一个不合格的;服务端用同一个函数再查一遍,保存时退回某一项,卡片就回到正在改的样子。什么都没改时卡下写 "You haven't changed anything."。**Test**:收件人输入框(读作 "Send a test to",先填好管理员自己的邮箱,可以改成任何人)与安静按钮 Send test email。平时测存着的设置("Uses the settings above."),正在改时测填着的内容("Uses what is filled in above. Nothing is saved.")。进行中卡里的输入框、开关与按钮都变灰(卡片 `aria-busy`),按钮转圈 "Sending…",那句话是 "Contacting smtp.example.com. This can take up to 30 seconds.",页面最多等 35 秒。结果换在同一句的位置:发生了什么用 `ink`,该查哪里用 `ink-secondary`,从不显示网关的原话。网关接受了是 `success` 勾加 "smtp.example.com accepted it. Check that it arrived at a@b.example.";没成的分六类说(连不上、加密连接失败、用户名或密码不对、发件邮箱被拒、收件邮箱被拒、其他原因没有接受),如 "Couldn't reach smtp.example.com on port 465. Nothing was sent. Check the server and port.",都不用红;应答丢失、读不懂、超过 35 秒或内容发出之后断了线,说 "Couldn't tell whether the test was sent. Check a@b.example, or try again.",绝不说没发;网站自己出错说 "Couldn't send the test. Nothing was sent. Try again."。每个管理员 15 分钟最多 10 次,满了按钮照常能按,写 "Too many test emails. Try again in N minutes."(N 的取法同 Row action)。改了任何一项设置,上一次的结果就不算数;只改收件人时,那句话换回说明,"测过没有"不变。**保存**:进行中 Save settings 转圈 "Saving…"。登录密码不对("Your sign-in password didn't match. Nothing changed.")、次数用完("Too many attempts. Try again in N minutes.",限次同账号页的 Change)、出错("Couldn't save the settings. Nothing changed.")与结果不明("Couldn't tell whether the settings were saved. Reload to check.")都写在登录密码下面,卡停在保存前;只有第一种算填错。成功后回到平时,卡下 48px 的空隙里写 `success` 勾加 "Saved. New emails go out through smtp.example.com."(第一次保存后再加 "Any that were waiting follow within a minute."),所以它出现时不推动以后接在下面的卡;再按 Edit 时消失。任何 400、401 与 403 之后页面都刷新:会话已失效就回到登录,已不是管理员就是 404,另一位管理员刚改过就显示最新的设置。**焦点与键盘**:Edit 与 Back 之后在 SMTP server,Save… 之后在登录密码,Cancel 与保存成功之后在 Edit,测试有了结果之后在 Send test email,从不落到 `body`。Enter 在收件人里是 Send test email,在登录密码里是 Save settings,在其他输入框里是 Save…。**动效**:文字与输入框互换是瞬时的,提示与结果出现时也不做动效;只有多出来或收起的高度用 `components/app/unfold.tsx`(展开 200ms、收起 160ms,RM 下瞬时):Encryption 与 Test 的那句说明,手机上折成两行的控件比一行文字多出的高度,卡底的登录密码比平时的卡底多出的高度;后两样从原来的高度直接滑到新的高度(`over`),下面的行跟着滑,不跳。一打开页面就有的表单不播。**窄屏**:名字列 9rem;窗口不足 640px 时 6.5rem,登录密码的名字从输入框左边移到上面;不足 360px 时没有这一列,名字都在值的上面。开关与 Port、收件人与 Send test email、登录密码与它的两个按钮放不下就折行,服务器名和邮箱再长也折行、不截断,320px 起无横向滚动。文案都在 `components/app/email-settings-view.ts`,加密、限次与接口见 `docs/admin-settings.md`。浏览器脚本 `tests/browser/admin-settings.ts` 在 1280、640、390 与 320px、浅色与深色下走过一遍。**Public pages**(epic 11 票 1,`components/app/public-pages-settings.tsx`):一张白卡一行字,左边 13px `ink` 的 "Show the home page, guides, privacy notice and terms to everyone." 加一句 12.5px `ink-secondary` 的说明,右边 Segmented control On | Off(名字 "Public pages",每段高 28px,同 Encryption);点了马上生效,不要登录密码,没碰过就是 Off。说明写现在是什么样:Off 时 "Visitors to the home page go straight to sign in.";On 时 "Anyone can read them, and search engines can list them. You’re signed in, so the home page sends you to the app; use a private window to see it."——管理员自己登录着看不到落地页,免得以为没打开。滑块点了立刻过去,说明等服务端说存好了才换;正在存时再点不算,控件不变灰,焦点不掉。没存上时滑块退回,卡下一条 `ink-secondary` 状态文字(`role="status"`)写 "Couldn’t change it. Nothing changed.";应答丢失或读不懂时滑块也退回最后一次确定的样子,写 "Couldn’t tell whether it changed. Reload to check.",从不说 "Nothing changed";400、401 与 403 之后页面照 Email 的规矩刷新。电脑上说明总留两行的高度,换的时候卡片不变高;手机上说明多折几行,卡片跟着变高,它下面没有别的东西,不推动什么;开关一直在右边,只有不足 360px 的手机上才折到说明下面。接口见 `docs/admin-settings.md`,页面见 `docs/public-pages.md`。
- **Retired mark**(作废标记,epic 10 故事 3):ISO 3166 不再列出、被同步标为作废的国家或地区与地区(`retired_at`),在它出现的地方原地标出,既不藏起来也不替换。标记是紧跟在它所修饰的代码后面的单词 "retired",`ink-secondary` 12px,正文字体(在 mono 列里也一样),不用红——作废是要改的状态,不是错误;它就是正文里的文字,屏幕阅读器原地读到 "NKT retired"。前缀列表(所有者的与管理员的)位置一行写 `Hong Kong · NKT retired · Kowloon`(不在路由的前缀也标);城市与邮编表的 Subdivision 列写 `NKT retired`(邮编表宽不足 27rem 时没有这一列,标记随地区接在国家或地区后面:`Hong Kong · NKT retired`,见 Data table);作废的国家或地区同样在名字后面标(`Netherlands Antilles retired`),它的状态取自公开国家列表。**选择器**(前缀编辑器、管理员代改、城市与邮编表单)只列有效的国家或地区与地区;已经存着的作废值留在列表里、保持选中,好让表单显示存的是什么:`Kwai Tsing District (NKT) · retired`——触发器与列表行都把标记画成选项文字后面单独的一个元素(`SelectOption.mark`;`·` 只是视觉分隔,屏幕阅读器听不到),同样 `ink-secondary` 12px,不收缩:选项文字放不下时只截断文字,标记始终看得见;用户一选别的值,它就离开列表,不能再选回来。再选一次已选中的国家或地区、地区或城市只收起列表(见 Select),下面的级别不清空,所以存着的作废地区不会被顺手清掉。**Overview** 每条记录的地址条下,与 "1 prefix has no location" 同一行、以 `·` 隔开写 "9 prefixes use a retired code"(单数 "1 prefix uses a retired code"),同样 `ink-secondary` 12px。作废的国家或地区在 Overview 上出现的每一处都标 "retired"(看得见的地方用同一个 `RetiredMark`):国家图例里的名字;地址条标尺上以国家或地区命名的游程名与它的悬停提示(标记随名字一起放得下才显示,放不下就和名字一起藏起);检查卡的标题、稠密段读数里以国家或地区命名的位置,以及右上角的国家代码章(`HK retired`);还有屏幕阅读器听到的文字:地址条分组标签里的摘要("10 prefixes · Hong Kong retired 9 · Kwai Chung 1")与逐块播报("198.18.1.0/24, Kwai Chung, HK retired")。以城市命名的位置不标,城市不是作废的代码。检查卡标题照写存着的城市,下面那行 feed 只剩前缀(见 Legend、Inspector card)。记录页上同一句不进句子(所有者 2026-11-19 的决定:与 "N have no location." 和待发布那一句并列时,md–lg 开着侧栏会把定高的刊头挤到第三行),而是前缀列表顶上、带 "retired" 标记的那些行之上的一行,文案与样式同 Overview,只在数大于 0 时出现;句子只留 "N have no location." 与待发布那一句。这个数与前缀计数同一口径(仍在路由、带国家的前缀),国家或地区作废、地区作废都算,一条前缀只算一次;改选或清空后减一,到 0 时提示消失。两处的文案都在 `components/app/record-hints.ts`。**Replace…**(审查发现 A13,所有者 2026-11-19 的决定):列表顶上那一行计数后面跟一个安静小按钮 Replace…(`aria-expanded`,展开时保持 `hover-wash` 底),只在列表已读到的行用到作废地区时出现;作废的国家或地区不在其列,那些前缀照旧逐条编辑。计数只数在路由的前缀,Replace… 却跟着列表里带标记的行(不在路由的也算),所以计数为 0 或没读到时,按钮单独占这一行。点开后这一行下面出现一张白卡(与前缀编辑器一样没有展开动效;打开它会收起正在编辑的那一行,反之亦然):先一句 `ink-secondary` 的说明 "Every prefix on the retired subdivision moves, routed or not, with the cities and zipcodes it uses. Prefixes in your other records on those cities and zipcodes move too."(所有者 2026-12-10 的决定),然后记录用到的每个作废地区一张小表单——标签照列表的写法(`Hong Kong · NKT retired`),下面是同一国家或地区的地区选择器,列出 "No subdivision" 与有效地区,打开时停在那个作废代码上并带标记(`Kwai Tsing District (NKT) · retired`),所以不选就什么都不变;旁边主按钮 Save,选了别的值才可点,进行中转圈 "Saving…";这个国家或地区的地区读不到时选择器与 Save 变灰,下面一句 `ink-secondary` 的 "Couldn't load the subdivisions of this country or region. Close and reopen Replace… to try again."(重开白卡会再读一次);卡里的选择器与按钮、列表的 Edit 与 Clear、刷新与 Load more 都变灰;只有一个作废地区时 Cancel 跟在 Save 后面,多个时在卡底。一次 Save 把这条记录在这个代码上的全部前缀——不论在不在路由——移到所选地区(No subdivision 即去掉地区、保留国家或地区),它们用的私有城市与邮编一起搬(所有者 2026-12-09 的决定;公司线上那条记录的 42 条前缀都在登记于 `HK-NKT` 的城市 "Ha Kwai Chung" 上,而私有城市不能编辑):搬动的城市带上所有者登记在它名下的全部邮编(没人用的也算,所有者 2026-12-10 的决定;只被已删记录的前缀用着的邮编除外,它和那条前缀一起留在旧城市下,不复制也不计数,同日的决定),所以 Locations 上不会出现两个;目标地区里已有同名城市(或同一城市下的同号邮编)时合并过去,否则新建一条,照原来的写法;所有者其他未删记录里用这些城市或邮编的前缀也一起搬(前缀的地区必须与它的城市一致);旧的城市与邮编没人再用就删掉,已删记录的前缀还用着时留着。只用作废代码、没有被搬的前缀用到的城市与邮编不动(仍在 Locations 上标 retired,所有者可自行删除)。每条被改到的记录像一次位置编辑那样各递增一次,没改到的不动(一个都没动时不递增),改动等在草稿里,由所有者发布(换成 No subdivision 时文件往往一行不变,待发布卡照样给出 Publish,见 Pending diff card);全有或全无。结果是列表上方一条 `ink-secondary` 状态文字(`role="status"`,不用红,计数那一行消失后它仍在),只认服务端的应答:"Moved 9 prefixes to Kwai Tsing (KI)."、"Removed the subdivision from 9 prefixes.";搬了城市或邮编时列在前缀后面:"Removed the subdivision from 42 prefixes and 1 city."、"Moved 42 prefixes, 1 city and 1 zipcode to Kwai Tsing (KI)."(只有邮编时 "42 prefixes and 1 zipcode");其中有前缀在其他记录里时再跟一句 "3 of the prefixes are in other records, which now have a pending change too."(一条时 "1 of the prefixes is in another record, which now has a pending change too.",多条都在同一条记录里时 "3 of the prefixes are in another record, which now has a pending change too.");有合并时最后一句 "Ha Kwai Chung was merged into the existing one."(两三个时 "A and B" / "A, B and C were merged into the existing ones.",更多时 "A, B, C and 2 more were merged into the existing ones.";城市在前、邮编在后,各自按显示的文字排序,写的是被合并那一条原来的写法;带城市的邮编写成 `999077 (Kwai Chung)`,括号里是它原来所在城市的写法,同号的邮编因此分得清,不带城市的只写号码,所有者 2026-12-10 的决定:"Kwai Chung, 999077 and 999077 (Kwai Chung) were merged into the existing ones.");代码上已经没有前缀时 "No prefix is on that subdivision any more. Nothing changed.";成功后白卡收起,页面刷新,列表从第一页重读,计数随之变小或消失。行总是和它们城市、邮编的名字在同一次更新里出现,一瞬也不缺(所有者 2026-12-10 定下的修复):列表的任何一次读取(Replace… 自己的、取代它的那次搜索,之后的搜索、排序、Load more 与 Refresh)读回的行用到这个标签页没有的城市或邮编时(另一个标签页搬过,搬过的条目是新 id),或者 Replace… 搬了城市或邮编、或一条前缀也没搬之后,先重读所有者的城市与邮编,再把行与名字一起换上;名字读不到时这次读取算失败,屏幕上的行保持原样。服务端确认搬完之后,不论哪一步出错(重读城市与邮编、重读列表、读回的页读不懂,或别的异常),状态行都是结果句后面跟 "The list could not be reloaded; reload the page to see it.",屏幕上的行保持原样;Replace… 的读取被一次搜索取代、那次搜索又失败时,列表显示它自己的失败那句,结果句不变;进行中离开页面就不再读城市、邮编或列表。搬完之后焦点回到 Replace…(带标记的行还在时),否则落在结果句上。搜索或清空让屏幕上没有带标记的行时白卡收起,标记的行回来时不会自己再打开。失败时白卡留着:所选地区刚被作废时是下文作废那句,那个地区已不再作废(`409`)时 "That subdivision is no longer retired. Reload to see the list.",其余 `400` 与服务端的 `503` 为 "Couldn't move the prefixes. Nothing changed.",应答丢失或读不懂(数字前后矛盾也算,比如 `moved` 为 0 却搬了城市)时 "Couldn't tell whether the prefixes moved. Reload to check.",会话、来源与记录不在时与其他记录接口同一句。接口是 `POST /api/manage/asns/{asnId}/prefixes/retired-subdivision`(见 `docs/prefix-locations.md`),它从不新写入作废代码:目标必须是有效地区或不带地区,新建的城市与邮编也只写在这个目标里。**保存规则**:服务端只在作废代码就是这条前缀已存的值时接受它——换城市时保留原来的作废地区可以,新选不行;新建城市与邮编不能用作废代码。拒绝是 400,正文在 `code` 之外带 `reason: "retired_code"` 和自己的一句 "That country or region or subdivision is retired: ISO 3166 no longer lists it. Reload and choose a current one."(过期的标签页或手写请求才会遇到);别的 400 都没有 `reason`。页面按 `reason` 显示这一句(不比对文案,所以哪一边改了措辞都不会认错),其余 400 显示层级那句;城市与邮编表单把它浮在表格上方的间隙里,所以这句在 390px 下不超过两行。浏览器脚本 `tests/browser/retired-codes.cjs` 在 1280px、开着侧栏的 1024px 与 390px 下走过一遍(在开着侧栏的 1024px(lg)核对刊头仍是 106px),并在 1280px 与 390px 下走过 Replace… 的替换与清空(第一条前缀留着登记在 `HK-NKT` 的城市与邮编,一起搬走)。
- **账号页框架**(登录、注册、找回、两步验证):暖纸底,左上 Mark + `geofeed/maintain`,桌面居中对齐(`2xl` 起句子放大到 46px),手机靠左。**表单就是一句话**:"Sign in as ___ with ___ →",空白是下划线输入框(38px,移动 27px,随输入变长,带屏幕阅读器标签;密码那一格只长到箭头还放得下,再长就在格子里滚动,320px 起无横向滚动),末尾蓝色箭头提交,等应答时光标留在空白里、字改不了(见 Focus while waiting);文字部分用 `ink-secondary`,错误用 `destructive` 小字放句下。用户删除自己的账号后到登录页时,句下同一个位置有一行 13px `ink` 的 "Your account was deleted."(`role="status"`,票 10),只说一次:网址里的 `?deleted=1` 一打开就去掉,刷新后不再出现,提交或换到别的句子时消失,登录出错时换成错误那句。**注册那句的最下面**多一行(epic 11),填邮箱之前就看得到:"By creating an account you accept the Terms of use. The Privacy notice says what we store and why."。只有 Settings 的 Public pages 打开时才有,直接打开注册页和从登录换过来都一样,表单提交以后也还在;登录、找回密码、重发验证、改新密码、验证邮箱与两步验证都没有。13px `ink-secondary`,行高 1.6,在 Back to sign in 那一行下面 14px(手机 22px),768px 起跟着居中;两个链接是 `ink` 加细下划线(悬停时下划线转 `ink`),焦点环同 Button,从不折成两行,都在新标签页打开,已经填的还在,读屏时每个后面接着听到 "(opens in a new tab)"。手机上每个能按的范围至少高 44px,字和行都不动,两个的范围从不碰到。两步验证是登录的下一句:"Confirm it’s you with passkey →",方式已经填在空白里(依次取 passkey、认证器、恢复码;未绑定时是 "Finish signing in by setting up a passkey →"),其他方式和 Back to sign in 是句下的小链接;进入这一步就自动开始第一种方式(passkey 直接弹出设备提示,浏览器拒绝或取消时不报错,箭头留着重试;只有认证器时直接进入输码那句),设置新 passkey 不自动开始。句下的 Copy setup link、恢复码旁的 Copy 与整行宽的 Continue 焦点指示同 Button(票 8)。`/identity/mfa` 上的设置链接放在全应用唯一的多行文本框里(`components/ui/textarea.tsx`),焦点指示同输入框(2026-12-24 所有者的决定)。不用大标题和白卡列表。实现见 `components/identity/sentence.tsx`。没有品牌大图、渐变和点阵。
- **Mark**:20px 的地址空间隐喻图——一块深灰、一块中灰、一块浅灰、一块蓝(斜分)。

### 公开页

不登录也能看的页面(epic 11):落地页 `/`(英文)与 `/zh`(简体中文),上面有一段能按的演示;四篇说明文章 `/guides/…` 与 `/zh/guides/…`;隐私说明 `/privacy`、`/zh/privacy` 与马来文的 `/ms/privacy`;使用条款 `/terms` 与 `/zh/terms`。怎么加一页、怎么改一篇见 `docs/public-pages.md`。

- **Public pages**(`components/public/`,页面上的字全在 `src/content/`):只有 Settings 的 Public pages 打开时才有;关着或读不到开关时 `/` 去登录页,其余是平常的 "Page not found."。不登录、没有 Cookie、不运行脚本也读得到全部正文,只有演示要脚本。页面不看访客有没有登录,只有 `/` 例外:登录好的人直接进 `/app`,差两步验证的先去补完。从不按语言跳转,也不记住选了哪种。落地页的顺序:开头(左边大标题,下面主按钮与 Sign in;右边一段话,下面一行小字;1.28 : 1)→ 演示条 → 一行小字 → 多两步(两栏,各一句话加一张表,两张表底边对齐)→ 先说清楚(六行)→ 说明文章(四篇,见 Guide list)→ 结尾(空地址条、大标题、两个按钮、一行小字)→ 页脚。多两步的第二步与先说清楚的最后一行,句子末尾各有一个链接,去讲它的那一篇("How to do it at each registry"、"How long it takes")。按钮就是共用的 Button,大一号:高 44px、16px 字,右边 lucide ArrowRight 18px(手机高 48px);旁边的 Sign in 是带下划线的蓝字链接。页面里的链接一律是写着完整网址的 `<a>`,只有去本页某一节的写 `#…`。
- **Skip link**:每个公开页第一个能聚焦的东西,"Skip to content" / 「跳到正文」,去正文;平时看不见,聚焦时是左上角一块白底加 1px ring 的 `lg`,14px,焦点环同 Button。
- **Public header**:离窗口上边 24px(手机 14px),下面没有线,不跟着滚动。左边 Mark 和 `geofeed/maintain`(15px semibold,`/maintain` 用 `ink-tertiary`),去这种语言的落地页;右边 15px `ink-secondary` 的链接,悬停变 `ink`:Guides / 「说明文章」(去落地页的那一段)、别的语言(写它自己的名字:English、中文,点了去同一页的那一版)、Sign in(去 `/app`,没登录的人由它转到登录页)、Create account(安静按钮,高 34px、14px 字)。手机上只留别的语言与 Sign in,每个高 44px。**页头页脚只列每一页都有的语言**(从 `public-pages.ts` 的清单算出来);只有几页才有的,写在那一页的日期下面(见 Legal pages)。**马来文的隐私说明**页头页脚也是马来文,English 与中文两个都有;它上面去本站别的页的链接,到的都是英文页,字是马来文,带着 `hreflang`。手机上它的页头比屏幕宽(网站名、两种语言、Sign in),所以只有这一页把链接放到网站名下面一行,和页边对齐;别的页一点不动。
- **Public footer**:上面一条发丝线,14px `ink-secondary`,链接带细下划线。电脑三栏 `236px | 1fr | 自动`:Mark 与网站名;三句话——由谁负责、公开的问题去 GitHub Issues、私人的事与安全漏洞写邮件(邮箱点了就能写信,全站只由 `MailAddress` 一处写出);一列链接,依次是隐私说明、使用条款、源代码(MIT)、别的语言。768 到 1023px 时网站名自己一行,下面是三句话与链接两栏;手机一列,链接排成两列,每个高 44px;三句话里的链接能按的范围也至少高 44px(字的位置不动),句子之间空 24px。站外的链接在同一个标签页打开。
- **Demo band**(演示条,`components/public/demo.tsx`):白底横贯窗口,上下各一条发丝线。从上到下:AS 号(mono 20px)与一句说明,右边是图例(11px 色样、名字、mono 计数);地址条;刻度;三步。只给屏幕阅读器的标题是 "Try it" / 「试一试」。不运行脚本时停在"还没选":四个地方是普通文字,两个按钮的位置各写一句话,第 1 步亮着;脚本到了才在同样的格子里换成能按的,位置和高度不变。人按一下才走一步,不会自己播放:还没选 → 选了 → 正在发布(0.9 秒)→ 已发布 → 正在跳过(0.9 秒)→ 网店读到了 → 再来一次,回到还没选。全在这一页的内存里:不发请求,什么也不存,刷新就从头来。每个状态亮哪一步、文件和网店写什么、能按什么,都在 `demo-state.ts`。整条的高度和它下面的东西,换到哪一步都不动。图例的数字发布以后才变:Other 少一个,新国家多一个(Singapore 本来就算在 Other 里,不变)。**两个按钮**(Publish 在文件下面,Skip a week 在网店下面)就是共用的 Button,和开头那个主按钮一样大;都至少宽 152px,放得下最长的字加图标,换字时不变宽。蓝的最多一个,就是下一步该按的那个:选了以后是 Publish,发布以后是 Skip a week;别的时候是安静样子(`outline`),还不能按的淡到一半。字跟着走:Publish → 转圈的 Publishing → 带勾的 Published;Skip a week → 网店读到以后是 Start over,同一个按钮。正在发布、正在跳过时没有蓝的:按下的那个也是安静样子,字和转圈用 `ink-secondary`,但不淡,所以焦点环也不淡;再按没反应,焦点也不掉。**焦点**:发布完移到 Skip a week,焦点已经在演示外面时不抢;Start over 以后回到第一个地方,那一步的标题和问题一起滚到看得见。按住不放和双击的第二下都不算。**念给屏幕阅读器的**只有一处看不见的 `role="status"`:选了、正在发布、已发布、网店读到了各念一句,晚 0.1 秒,跳过和再来一次不念。**动效**只动透明度与位移,160 或 200ms,`cubic-bezier(0.2,0,0,1)`:地址条上的几层淡入淡出,那条粗线横着擦到下一步,文件里的新行淡入,网店里的字从下面 10px 升上来;RM 下全部一步到位,跳过一周也不用等。
- **Public address strip**(公开页上的地址条):28 格,每格一段地址,高 58px(手机 46px),段间 4px、格间 2px(手机 3px、1px),国家三档灰加 1px `block-edge` 描边。会动的是第 8 格,1024px 起窗口多宽它都落在第 1 步的正上方(每格按 28 份分窗口的宽度;宽过约 2100px 后,它左边的七格跟着窗口的一半变宽,其余的分剩下的),一条 2px 的 `draft-ink` 线从它垂下来,长 46px(手机 42px),正好碰到第 1 步的顶边。没选时它的描边是 `draft-ink`,外面再加 2px 外框;选了,外框换成橙色斜纹(135°,`draft` 与 `draft-wash` 各 4px),线还在;发布以后它就是新国家的灰、平常的描边,斜纹与线淡掉。外框、斜纹和线是盖在这一格上的三层,只有它们淡入淡出(200ms),底下的灰当场就换。刻度 12px `ink-secondary`,只写占 5 格以上的城市名,放不下就不写。结尾那一条是空的:只有描边,没有底色、橙色和刻度。它与刻度对屏幕阅读器隐藏,它们讲的事图例和文字里都有。
- **Steps**(三步):宽 1 : 1.26 : 1,发丝线分开;窄于 1024px 时上下叠。标题 17px semibold 前面是 mono 的号码;轮到的那一步顶上一条 3px 的 `ink` 粗线,标题 `ink`,没轮到的标题 `ink-secondary`。换步时粗线在旧的一步往右收、在新的一步从左长出来(200ms),标题的颜色当场就换。标题下面的一句话说现在怎么样;发布以后的 "v4 is live…" 和网店读到以后的 "The shop read it…" 前面有一个 16px 的 `success` 勾,窗口不足 360px 时不画。并排时每一步的句子都占两行高,下面的地点、文件和网店因此从同一高度开始;上下叠时第 2、3 步在手机上留两行(中文一行),768 到 1023px 一行,换句子时下面不动;占着按钮位置的那句话最多两行。字再宽 5% 也要放得下(公开页量过:Segoe UI、Roboto 与 Liberation Sans 差不多宽,SF 最多宽 4%);夹在句子里的地址段自己的行高是 1,换一种字体也不把那一行撑高。
- **Place**(四个地方):`lg`、间距 8px,城市 500 字重,国家 `ink-secondary`,同名时只写一次。1024px 起一列四个,高 48px,城市在左、国家在右(14px);窄于 1024px 时高 60px,国家在城市下面(13px),768px 起排成一行,手机上 2×2。没有脚本时是普通文字:没有边框和底,看不出能按。有了脚本,每个是一个按钮,字一个像素也不动:外面 1px 描边(同网店窗口),悬停 `hover-wash`;选中的再往里加 1px,成了 2px `draft-ink` 边加 `plus-wash` 底,发布以后换成 2px `ink` 边、没有底。`aria-pressed` 说选没选中,四个合起来的名字就是上面那句问题。从按下 Publish 到 Start over 都不能按,没选中的淡到一半,戴着焦点环的那个不淡,免得环也淡了;正在发布时用 `aria-disabled`,焦点不掉。焦点环同链接(2px,离边 2px)。
- **Sheet**(表):`lg`,1px 发丝线;36px 的 sunken 表头写它是什么,下面是等宽的数据行(12.5px)。`+` 行 `plus-wash` 底,`−` 行删除线加 `minus-wash` 底,同 Pending diff card;会改的那一行前面是 `draft-ink` 的 `›`。放不下时表自己横向滚动,页面不滚动。演示里的公开文件一直是五行高 160px:还没选时会改的那一行带 `›`,表头右边是 `v3`;选了是旧行 `−`、新行 `+` 上下挨着,表头是 `v3 → v4`;发布以后是新的那一行,前面没有记号,表头是 `v4`。会改的那一行(没有记号时也一样)用 `ink`,别的行 `ink-secondary`。最长的一行(Kuala Lumpur)在 320px 也放得下,数据行右边因此只留 2px。
- **Shop window**(网店窗口):高 160px、`lg`,上沿左边是网址、右边是语言和货币;里面一件商品、一个价钱(25px 衬线)、一句送到哪里。商品和价钱同一个字号,两个加起来放不下时一起缩小,不截断、不折行。网店读到以后换成客户那里的语言、货币和送货的话。里面没有能按的东西,字标着它自己的语言,也不像哪个真的品牌。
- **Seven squares**(七格):"Skip a week" 右边 16px,一天一格,9×18px,间距 3px,`block-edge` 描边;还没发布时和按不了的按钮一样淡,跳过时从左到右一格一格填满 `country-1`(每格晚 120ms,各淡入 160ms),网店读到以后留着满的,再来一次就空了。对屏幕阅读器隐藏。
- **Rows**(六行说明):左边一句话(21px,中文 20px),右边解释(16px `ink-secondary`),1 : 1.3,发丝线分行;手机上解释在那一句下面。没有图标。
- **Text link**(句子里的链接,`components/public/text-link.tsx`):带下划线的蓝字,同应用里的 `inlineLink`,焦点环也同。手机上能按的范围至少高 44px,字和行都不动;两个链接不能挤在同一个 44px 里,所以一段、一条、一格里最多一个链接;前后两段各有一个时,手机上两段之间空 20px(别的段落 14px),因为 16px 的字加上能按的范围,有的字体高 47px;无序列表(`Points`,`article-parts.tsx`)里前后两条各有一个链接时同理,手机上后一条再加 10px 上边距,合计空 21px(平常 11px)。
- **Guide list**(文章列表,`components/public/guides.tsx`):整行是一个链接:题目(19px 500 字重,手机 18px)、下面一句说明(15px `ink-secondary`)、右边一个 20px 的 `ink-tertiary` 箭头(lucide ArrowRight),发丝线分行;悬停时题目和箭头变 `accent`,箭头往右 3px(120ms)。落地页上四篇都在,768px 起 2×2,手机一列;每篇文章末尾的 Keep reading 是另外三篇,一列。题目就是那一篇的大标题,有哪几篇、什么顺序照 `public-pages.ts` 的清单。
- **Article**(文章的版式,`components/public/article.tsx`):题目 → 先说结论的一段 → 日期(14px `ink-secondary`)→ 一节一节的正文 → Sources → Keep reading(17px semibold 的小标题)。隐私说明和使用条款也用它,不一样的地方见 Legal pages。1024px 起两栏,`236px | 680px`,中间空 64px,左栏是 "All guides"(14px `ink-secondary`,前面一个 16px 的 ArrowLeft,回到落地页的那一段)和 Contents;窄于 1024px 是一列,"All guides" 在题目上面,Contents 在日期下面。小标题 27px、中文 26px,手机 23px,上面空 56px(手机 44px)。正文只有六样东西:段落;列表,前面一个 `ink-secondary` 的 "–";步骤,前面是 mono 的号码;对照表,左边 500 字重、右边 16px `ink-secondary`,1 : 1.9,发丝线分行,手机上下叠;例子行,就是没有表头的 Sheet,白底,13.5px(手机 12.5px),`+` 与 `−` 同 Sheet;Sign-up box。夹在句子里的数据用 mono。长的数据放不下时只在逗号、斜杠后面或网址前面折,不横向滚动。例子行和注册框后面接着的正文空 24px,别的段落之间 14px。中文的题目和小标题只在空格和标点处折行,不把词拆开。
- **Contents**(目录,`components/public/contents.tsx`):文章里的小标题,一行一个链接,点了去那一节。1024px 起在左栏,没有线:14px `ink-secondary`,行高 35px,行间 1px,悬停变 `ink`;正在读的那一节字是 `ink`,底下垫一块 `hover-wash`(`lg`,没有描边,向两边各多出 12px),标题折成两行时跟着变高。**跟着人走**:左栏停在离窗口上边 32px 的地方,到正文结束才跟着走;窗口矮于 620px 放不下最长的目录,就不停住。小标题进到窗口最上面三分之一算读到(还没到第一节时算第一节),最后一屏里这条线从三分之一移到窗口底,所以最后几节也轮得到;浅色块滑过去 200ms,`cubic-bezier(0.2,0,0,1)`,只动 transform,高矮当场就换。点一节,浅色块马上过去,页面滚到小标题离窗口上边 32px 的地方,它留在那一节,直到访客自己再滚动;直接打开带 `#…` 的网址也一样。双击的第二下不算:在页面最上面点的时候,目录会跟着往上挪一点,指针下面已经是另一条。点了以后网址带上那一节,后退键回到原来的地方;只是滚动时网址不变。读到的那一节带 `aria-current="location"`,不念出来。RM 下全部一步到位;不运行脚本时照样能点、照样停住,只是没有浅色块。窄于 1024px 时是日期下面一块 `hover-wash` 的 `xl` 圆角框,高 48px,写着 "In this guide" / 「这篇讲什么」(隐私说明和使用条款是 "On this page" / 「这一页有什么」),右边一个 18px 的 ChevronDown,点开后一行 44px,没有线,没有浅色块,也不停住。
- **Sources**(依据):文章的最后一节,目录里也有它。一行一条,整行是一个链接,没有线:名字 500 字重带细下划线(悬停变 `accent`),后面的说明 `ink-secondary`,15px;手机上每条至少高 44px。
- **Sign-up box**(文章里的注册框):白卡(`xl`),左边一句话(16px),右边主按钮 Create account,和落地页的一样大;放不下时按钮折到下面,手机上占满一行。每篇只有一个,在正文里,不在第一节,也不跟着滚。
- **Legal pages**(隐私说明和使用条款,`components/public/legal.tsx`):版式、正文用的几样东西和目录都同 Article,没有 Sign-up box、Sources 与 Keep reading。回去的链接是 "Home" / 「首页」,到落地页;目录叫 "On this page" / 「这一页有什么」。日期那一行写从哪一天起生效,中文版和马来文版在后面接着写:和英文版有出入时,以英文版为准。只有几页才有的语言写在日期下面,自己占一行(现在只有英文和中文的隐私说明有,写 Bahasa Melayu):样子同 Text link,手机上能按的范围也至少高 44px。对照表左边是 Cookie 的名字时用 mono。正文里的邮箱照样由 `MailAddress` 写出,样子同 Text link。**还不知道的事**在原来的位置写 "To be added" / 「待填」(`components/public/fact.tsx`):`ink-secondary`,底下一条 1px 虚线,所以不靠颜色也认得出,从不折成两行;知道以后,同一个地方就是那件事,和周围的字一样,没有虚线。还缺哪几件只记在 `src/content/site-facts.ts`,每种语言同时有,同时没有。
- **Share preview**(分享时的预览图,`public/preview/{en,zh}.png`):1200×630,暖纸底,左上 Mark 和网站名,中间大标题,底下一条地址条;英文和中文各一张,由 `scripts/draw-previews.mjs` 画;马来文那一页用英文那张。

## Do's and Don'ts

**Do**:

- 数据用 mono 与 tabular-nums;时间统一 UTC。
- 国家这一级在界面上叫 country or region,复数 countries or regions(Country or region、No country or region、Countries or regions added):列表是 ISO 3166-1,里面有香港、澳门、台湾、波多黎各等不是国家的地区;下一级照旧叫 Subdivision。
- 用发丝线和留白分区;让那句话当标题。
- 公开页:开头先说客户吃的亏,再说我们是什么;做不到的和做得到的写得一样大;例子只用专门留给举例的 AS 号、地址段和域名。
- 悬停即高亮整座城市;键盘等价见 EXPERIENCE。
- 变更只穿橙色;状态文字用 `ink-secondary` 起。
- 会变的字独占一个元素,分成几段的句子整句重画,浏览器翻译过的页面才照样能用(见 Components·Changing words)。
- 焦点指示 = 实色 `accent` 环;前缀块带 `block-edge` 描边。
- 动画只动 opacity/transform(120/160/200ms,`cubic-bezier(0.2,0,0,1)`),`prefers-reduced-motion` 全部归零(换草稿时卡片变淡前的 250ms 是等待,照样等,见 Components·Page turn)。会动颜色的只有一处:换外观时整页 240ms 淡过去(见 Components·Theme)。
- layout 动画只有两处豁免:侧栏宽度过渡(200ms),以及账号页行内面板与 Settings 页 Email 卡里的展开/收起(高度加淡入淡出,展开 200ms、收起 160ms,`components/app/unfold.tsx`;账号页收起时状态行随面板一起折回,在 `row-form.tsx`);RM 下都归零为瞬时切换。

**Don't**:

- KPI 指标卡、头像渐变、每行一个图标的活动流、桌面窗口 chrome、玻璃模糊材质、页面家具投影、装饰性插画。
- 不要用 `ink-tertiary` 承载必须读懂的文字;不要用红表达"待发布"。
- 不要做装饰性宽高动画(上面两处豁免除外:侧栏宽度,账号页行内面板与 Settings 页的 Email 卡)。
- 不要把全部前缀拉到浏览器(地址条按游程聚合)。
- 公开页:不要客户商标、用户数、评价、价格和倒计时;不要给一串链接画格子;不要把演示做成会自己播放的动画;不要让网店看起来像真的品牌。

## Token 映射（到 `src/app/globals.css`）

| 本文件 frontmatter                  | CSS 变量                                            | 说明                                                                                                      |
| ----------------------------------- | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| canvas                              | `--background` / `--sidebar`                        | 页面底、侧栏底（实色，放弃玻璃材质）                                                                      |
| surface                             | `--card` / `--popover` / `--secondary`              | 内容面                                                                                                    |
| surface-sunken                      | `--muted`                                           | grouped 底、代码块                                                                                        |
| ink                                 | `--foreground`                                      | 正文                                                                                                      |
| ink-secondary                       | `--muted-foreground`                                | 状态文案起点                                                                                              |
| ink-tertiary                        | `--ink-tertiary`                                    | 装饰文字与占位                                                                                            |
| hairline                            | `--border` / `--input`                              | 1px 发丝线（分隔与输入边框同源）                                                                          |
| hairline-soft                       | `--sidebar-border`                                  | 侧栏分隔                                                                                                  |
| accent                              | `--primary` / `--ring` / `--sidebar-primary`        | 主操作、焦点指示（`--ring` 为实色，唯一合格焦点指示）                                                     |
| accent-hover                        | `--primary-hover`                                   | 悬停类（`hover:bg-primary-hover`）                                                                        |
| accent-pressed                      | `--primary-pressed`                                 | 按下态                                                                                                    |
| accent-soft                         | `--accent-soft`（Ledger 专用）                      | 焦点光晕、选中淡底                                                                                        |
| hover-wash                          | `--accent`（语义位）/ `--hover-wash`（Ledger 专用） | 悬停/选中底                                                                                               |
| toggle-track                        | `--toggle-track`（Ledger 专用）                     | Segmented control 的轨道（浅色同 hover-wash，深色是比纸面暗的槽 `rgba(0,0,0,0.4)`）                       |
| success                             | `--success`                                         | 状态勾、成功文案                                                                                          |
| destructive                         | `--destructive`                                     | 破坏性操作（沿用）                                                                                        |
| draft / draft-ink / draft-wash      | `--draft` / `--draft-ink` / `--draft-wash`          | Ledger 专用，不进语义位                                                                                   |
| plus-wash / minus-wash / block-edge | `--plus-wash` / `--minus-wash` / `--block-edge`     | Ledger 专用                                                                                               |
| country-1/2/3                       | `--geo-1` / `--geo-2` / `--geo-3`                   | 国家三档灰（Ledger 专用）                                                                                 |
| rounded.block / block-dense         | `--radius-block` / `--radius-block-dense`           | 前缀块刻度（`rounded-block` 等）                                                                          |
| typography.*                        | —（不进 CSS 变量）                                  | typography.* 为组件内显式字号刻度；body 基准 15px（`globals.css`）沿用，Overview 落地时按脊柱逐项显式标注 |

> 深色模式：`.dark` 块为上表每个 token 都定义了深色值；`--geo-*` 是反转的，改动时保持"第一档对底对比最强"。`:root` 与 `.dark` 还各写了 `color-scheme`（`light` / `dark`），滚动条等浏览器自带的部分随页面变深浅；写 `.dark` 的是 head 脚本（见 Components·Theme）。换外观时淡过去的就是 `.dark` 里的每个颜色：新加的颜色 token 两块里都要写。
