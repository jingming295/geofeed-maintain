# 用户自有 ASN 下的 Prefix 查看与搜索

本切片交付 `/manage/asns/[asnId]` 页面和 `/api/manage/asns/[asnId]/prefixes` 接口：已通过强制两步验证的账号可以分页查看、实时搜索自己 UserASN 记录下的前缀。**前缀只来自注册表**：来源只有 [Refresh from registry](prefix-sync.md) 与历史迁移导入，任何用户都无法手动添加。旧 `/dashboard`、`/api/asn/*` 与 SQLite 完全未改动。

## 前置条件

- 已按 [PostgreSQL 基础层](postgresql-foundation.md) 迁移数据库；本切片不新增迁移，`prefixes` 的 `UNIQUE(user_asn_id, canonical_cidr)`、owner FK 与分页索引沿用既有 schema（`npm run pg:generate` 应无变化）。
- 运行时需要 `PG_DATABASE_URL` 与 `IDENTITY_ORIGIN`，与[用户自有 ASN 管理](user-asns.md)相同。
- 请求必须携带 `full` 会话 Cookie `geofeed_pg_session`。`email_pending`、`password_verified`、已撤销、`auth_version` 变更、停用或软删账号都无法读取。

## CIDR 规则

注册表答案与迁移导入里的 CIDR、分页游标里的 CIDR，都由同一个纯域函数（`parseCidr`）校验，规则与 PostgreSQL `cidr` 语义一致：

- 必须显式携带 `/len`：裸地址（如 `192.0.2.0`）不合法。
- IPv4 为点分四组、无前导零（`010.0.0.0/8` 非法），掩码 0–32。
- IPv6 支持完整写法、`::` 压缩与内嵌 IPv4 尾部（如 `::ffff:192.0.2.0/120`），十六进制大小写均可，掩码 0–128；`::` 至多出现一次且两侧显式组数合计不超过 7。
- 掩码右侧的主机位必须为零：`192.0.2.1/24`、`2001:db8::1/48` 不合法。
- 规范化只由数据库完成：列表返回 `canonical_cidr::text`（如 `2001:0db8:0000::/48` 读回 `2001:db8::/48`）。

## 接口

### `GET /api/manage/asns/[asnId]/prefixes?limit=&after=&q=&sort=`

- 不要求 `Origin`；Cookie 是唯一身份来源。`asnId` 是本人 `GET /api/manage/asns` 列表中的记录 `id`。
- 只返回该 UserASN 名下、属于当前会话账号的行；不带 `sort` 时按 `(canonical_cidr, id)` 网络序稳定排序，应答与游标和加入 `sort` 之前逐字节相同。
- `sort` 是整条记录的排序（服务端完成，不是只排已加载的行），取值只有四个：`network`（缺省，网络序升序）、`-network`（`canonical_cidr DESC, id DESC`）、`location`、`-location`。位置序按国家或地区的**名字**排（ICU 根排序 `"und-x-icu"`：不分大小写、`Åland Islands` 排在 A 里；数据库本身是 `C.UTF-8`），同名再按两位代码；作废的国家或地区照它存着的名字排；同一国家或地区内一律网络序升序（再按 `id`），不细分到地区或城市。`location` 时没有位置的行在最前，`-location` 只把国家或地区的顺序反过来、没有位置的行到最后。未知值、空值、重复的 `sort` 均 400，在打开事务前拒绝。
- `limit` 缺省 50，夹取到 `[1, 200]`；`after` 为同一排序上一页返回的 `nextAfter` 游标：网络序（`network`、`-network`）格式严格为 `<合法 CIDR>,<记录 UUID>`，位置序（`location`、`-location`）为 `<国家或地区两位代码，没有位置时为空>,<合法 CIDR>,<记录 UUID>`（带代码而不是名字：名字里可能有逗号）。拿着另一种排序的游标即 400，同样在打开事务前拒绝。游标中的 CIDR 允许等价写法（PostgreSQL 在比较时归一化），不合法即 400。未知查询参数、重复参数均 400。
- `q` 是搜索文本，不是 CIDR：去掉首尾空白后，在该记录的全部行里按 `canonical_cidr::text` 做大小写不敏感的子串匹配，不匹配位置文字，也不是只过滤已加载的行。`%`、`_`、`\` 按字面匹配；空白 `q` 等于没有 `q`；去空白后超过 64 个字符（`cidrMaxLength`）、含 NUL 或重复均 400，且在打开事务前拒绝。`q` 只收窄本人记录的行：未知或他人记录仍是同一个 404；无匹配是 `200` 空数组。`after`、`q` 与 `sort` 可同用，键集不变，翻页时带上同一个 `q` 与 `sort`。
- 成功：`200 {"code":0,"message":"Prefixes","data":{"prefixes":[{"id","cidr","countryCode","subdivisionCode","subdivisionRetired","cityId","zipcodeId","routeActive","lastSeenAt"}],"nextAfter":<string|null>}}`。`nextAfter` 为 `null` 表示没有下一页；四个位置字段未设置时为 `null`，`subdivisionRetired` 说明存着的地区已被 ISO 3166 同步作废（epic 10 故事 3，没有地区时为 `false`，见 [Prefix 位置标注](prefix-locations.md)）。`routeActive` 由 [刷新 Prefix 路由状态](prefix-sync.md) 写入，`lastSeenAt` 是注册表最后一次看到该网络的时间（ISO 8601 UTC，从未宣告过则为 `null`）：**两种状态都会列出**，失活的行只是不再进入下一次发布。

### `POST /api/manage/asns/[asnId]/prefixes`（已移除）

路由不再导出 `POST`，Next 对任何会话都回 `405`，零写入、`revision` 不变。

### 状态码

| 状态            | 场景                                                                                      |
| --------------- | ----------------------------------------------------------------------------------------- |
| 200             | 列表成功                                                                                  |
| 400             | 已认证后：`asnId`/`limit`/`after`/`q`/`sort` 非法、游标属于另一种排序、未知或重复查询参数 |
| 401             | 无 Cookie、Cookie 无效、会话已撤销、`auth_version` 变化、账号停用/软删                    |
| 403 `forbidden` | 会话目的不足以进行私有读取                                                                |
| 405             | 除 `GET` 外的任何方法，包括已移除的 `POST`                                                |
| 404 `not_found` | `asnId` 未知或属于他人（两者不可区分）                                                    |
| 503             | 配置缺失、数据库不可用等基础设施故障；响应脱敏，不含 SQL 或凭据                           |

本接口自身返回的所有响应都带 `Cache-Control: no-store`，包括错误响应。缺少 Cookie 时先返回 401；Cookie 存在但其有效性在授权事务内判定。列表的 Cookie 存在性检查先于路径与查询参数解析，匿名调用者得不到任何校验预言。

## 归属与授权规则

- 归属只来自会话 token：读取经 `authorizedRead`，在同一事务内以 `(user_id = actor, id = asnId, deleted_at IS NULL)` 解析目标 UserASN，并在提交前复核账号状态与 `auth_version`。查询串中不存在任何可指定其他账号或绕过归属的字段。
- 软删除的 UserASN 视同不存在（404）；`prefixes` 行本身当前没有软删除列。
- `status='inactive'` 是记录级路由状态，不阻止查看前缀；前缀行的活跃状态（`route_active`）由 [刷新 Prefix 路由状态](prefix-sync.md) 写入：同步会把注册表不再宣告的行标为失活，标注与最后可见时间（`last_seen_at` 保持不变，不刷新为同步时刻）都保留，重新宣告时复用同一行。宣告集合为**空**时同步不改任何行，而是留下一个 10 分钟有效的待确认候选；确认只失活该快照里的行，过期或记录已变化必须重新刷新。
- 位置标注（国家/行政区/城市/邮编）由 [Prefix 位置标注](prefix-locations.md) 的 `PUT …/prefixes/[prefixId]/location` 提供；路由状态由 [刷新 Prefix 路由状态](prefix-sync.md) 的 `POST …/prefix-sync` 与候选接口提供。本接口只负责查看与搜索，不提供前缀的添加、编辑、删除、失活与发布。

## 分页契约

- 采用 `(canonical_cidr, id)` 键集分页而非 OFFSET：键唯一且全序，翻页间注册表刷新插入新行也不会漂移或重复；排序是 PostgreSQL `cidr` 类型的网络序（IPv4 段排在任何 IPv6 段之前，`9.0.0.0/8` 排在 `10.0.0.0/8` 之前），不是文本序。`-network` 是同一键的镜像。
- 位置序的键是 `(有没有位置, 国家或地区名 COLLATE "und-x-icu", 代码)` 加 `(canonical_cidr, id)`：方向混合（国家或地区可倒序、国家内的网络序不倒），所以键集拆成两段比较——位置段按方向比 `>` 或 `<`，相等时网络段比 `>`。游标里的代码在下一页请求时现查名字，所以两页之间 ISO 同步改了名，行会像注册表插入新行一样换位置，但不会重复。没有新增索引：每页扫描一条记录的全部行，按目前的记录规模足够。
- 服务端以 `limit+1` 探测下一页是否存在；客户端拿着 `nextAfter` 请求下一页，直至其为 `null`。单页最多 200 行，浏览器永不整表拉取。
- 游标中的 CIDR 同样经过域校验，非法游标返回 400，不消耗数据。

## 页面

`/manage/asns/[id]` 由服务端 `requirePageIdentity("private_read")` 门禁，未通过时重定向到 `/identity/login`；`params` 在 Next 16 中是 Promise，页面 `await` 后把 `asnId` 传给客户端组件。页面判断只是入口检查，实际读写仍由接口在授权事务内复核。客户端组件提供搜索框与"Load more"分页表格，显示无匹配、404 与登录失效文案；`/manage/asns` 列表每行新增指向该页面的链接。页面没有任何添加入口；记录没有前缀且未搜索时，提示指向 **Refresh from registry**。

搜索框在输入暂停约 150ms 后请求 `q`，不需要提交：输入一变，在途的旧响应就作废，绝不会覆盖新结果；请求期间保留当前行、不显示 Loading，输入框从不禁用、始终保持焦点，提示浮在间隙里不撑开布局；页面已滚动时，搜索期间列表区至少撑到视口底部，结果变少也不会把滚动位置和工具栏拉回去。清空输入恢复完整列表；Load more 续用当前行对应的搜索词与排序。`?prefix=<cidr>` 深链接的定位只在没有搜索词时运行，开始搜索或换排序即结束定位；它在任何排序下都能找到目标行，读完后只从网址里去掉 `prefix`，其他参数（如 `sort`）保留。正在编辑位置的行被搜索移出列表时不写入任何内容，回到列表后编辑器与未保存的草稿仍在，只有点击保存才会写入。

Network 与 Location 两个表头是排序按钮（State、Last seen 不可排序）：点同一列反转方向，点另一列从升序开始；当前列的 `th` 带 `aria-sort`（`ascending` / `descending`），旁边是方向箭头。换排序与搜索同一体验：从第一页重读整条记录，保留当前行直到新结果到达、不显示 Loading，页面已滚动时列表区同样至少撑到视口底部，旧响应作废后绝不覆盖新结果，焦点留在表头上。正在编辑位置的行被换排序移出当前页时不写入任何内容，回到列表后编辑器与未保存的草稿仍在。排序记在网址的 `?sort=` 里（`history.replaceState`，不新增历史记录）；回到默认网络升序时去掉该参数；页面由服务端读 `searchParams` 打开，挂载时再以网址为准，所以刷新、后退/前进与分享的链接都以同一排序打开；网址里读不懂的值（未知、空、重复）按默认网络升序显示，不报错。

表格的 State / Last seen 两列（`Active` 与 `Inactive`、注册表最后可见时间 UTC）与「Location」列见 [刷新 Prefix 路由状态](prefix-sync.md) 与 [Prefix 位置标注](prefix-locations.md)；工具栏上的 **Refresh from registry** 与零活跃时的确认横幅（条数、倒计时、确认/取消）同样见 [刷新 Prefix 路由状态](prefix-sync.md)。

列宽固定（DESIGN.md · Data table，`table-fixed`）：换排序、搜索、Load more、展开或收起编辑行时，表头与每一列的左边缘都不动。Network 约 20 个等宽字符宽，`2404:c140:2300::/40` 一行放得下，更长的网络只在 `:` 或 `/` 后折行（`components/ui/table.tsx` 的 `Cidr` 在这些位置插 `<wbr>`，文字与复制出来的内容不变）；Location 吃剩余宽度、放不下就折行。表宽不足 24rem（手机）时 Edit 与 Clear 上下叠放；md 起表格能用的宽度不足 632px（768px 开着侧栏）时，表格保持 632px，在自己的框里横向滚动，不把 Location 挤没。管理员的前缀表同样如此。

## 验证

```bash
PG_TEST_DATABASE_URL=postgresql://USER:PASSWORD@127.0.0.1:55432/geofeed_test_local npm run test:pg
```

`tests/postgres/prefixes.test.ts` 每次创建随机 schema，直接播种账号、ASN、前缀与完整会话，覆盖：域解析语料库（每条被接受的 CIDR 同时用真实 PostgreSQL 反证列级接受）、路由只导出 `GET` 且不存在添加路径、canonical 读回、搜索矩阵（第一页之外的命中、子串、IPv6 大小写、分页、字面通配符、空白、超长/重复/NUL 在开事务前 400、无匹配、搜索不写入）、排序矩阵（四种排序的整表顺序、带重音与小写的国家名、同名国家按代码、作废国家照名排、没有位置的行升序在前降序在后、每页 2 行走到底无重复无遗漏、搜索加排序、不带 `sort` 与 `sort=network` 逐字节相同、坏 `sort` 与错配游标在开事务前 400）、他人/未知/畸形 `asnId` 不泄露归属、双账号同号 ASN 隔离、305 行键集翻页（页长、无重复、无遗漏、夹取、坏游标、精确边界）、受限/撤销/版本变化/匿名/停用会话、503 脱敏，以及所有响应的 `no-store`。

## 兼容边界

- 旧 `/dashboard`、`/api/asn/*` 与 SQLite 完全未改动，不读取 PostgreSQL 的 `prefixes`。
- 路由状态同步与零活跃确认见 [刷新 Prefix 路由状态](prefix-sync.md)；公开 Feed 生成见 Epic 3，位置标注见 [Prefix 位置标注](prefix-locations.md)。

`tests/browser/prefix-search.ts` 用真实服务与浏览器覆盖手动添加的 405 零写入、搜索框行为与表头排序（点击、Enter、Space、`aria-sort`、网址、刷新、后退、Load more、搜索、深链接、`?sort=junk`、390px 无横向滚动），用法见文件头。它启动 `.next/standalone/server.js`：先 `npm run build`，再把 `.next/static` 拷到 `.next/standalone/.next/static`；`PG_TEST_DATABASE_URL` 要指向 public schema 已迁移的 `geofeed_test_*` 库（`geofeed_test_local` 的 public 是空的，可另建一个库再用 `scripts/pg-migrate.ts` 迁移）。

`tests/browser/table-columns.ts` 用同一套方式（同样要先构建、拷 static、public schema 已迁移的 `geofeed_test_*` 库）覆盖全应用数据表的固定列宽：1280px 与开着侧栏的 1024px 下，记录页前缀表在四种排序（含 IPv6 与一条 /80）、搜索与清空、Load more、编辑行展开与收起之后，版本表在还原进行中，城市与邮编表读到更长的行之后，管理员的用户表在搜索、Load more、清空之后与资源表在编辑行展开收起之后，每个表头的左边缘与宽度逐像素不变；/80 只在 `:` 或 `/` 后折行、`2404:c140:2300::/40` 不折行；每个宽度（390px 时编辑行展开）下页面与表格都不横向滚动、单元格内容不出内容框（右对齐的格子向左溢出也算）、`retired` 标记不被裁掉，正文字体加宽 8% 后同样如此；版本表在每个宽度下放得下 `v10000` 与 `200,000` 行（窄表里行数在版本号下面）。
