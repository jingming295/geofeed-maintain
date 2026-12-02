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

### `GET /api/manage/asns/[asnId]/prefixes?limit=&after=&q=`

- 不要求 `Origin`；Cookie 是唯一身份来源。`asnId` 是本人 `GET /api/manage/asns` 列表中的记录 `id`。
- 只返回该 UserASN 名下、属于当前会话账号的行，按 `(canonical_cidr, id)` 网络序稳定排序。
- `limit` 缺省 50，夹取到 `[1, 200]`；`after` 为上一页返回的 `nextAfter` 游标，格式严格为 `<合法 CIDR>,<记录 UUID>`。游标中的 CIDR 允许等价写法（PostgreSQL 在比较时归一化），不合法即 400。未知查询参数、重复参数均 400。
- `q` 是搜索文本，不是 CIDR：去掉首尾空白后，在该记录的全部行里按 `canonical_cidr::text` 做大小写不敏感的子串匹配，不匹配位置文字，也不是只过滤已加载的行。`%`、`_`、`\` 按字面匹配；空白 `q` 等于没有 `q`；去空白后超过 64 个字符（`cidrMaxLength`）、含 NUL 或重复均 400，且在打开事务前拒绝。`q` 只收窄本人记录的行：未知或他人记录仍是同一个 404；无匹配是 `200` 空数组。`after` 与 `q` 可同用，排序与键集不变，翻页时带上同一个 `q`。
- 成功：`200 {"code":0,"message":"Prefixes","data":{"prefixes":[{"id","cidr","countryCode","subdivisionCode","subdivisionRetired","cityId","zipcodeId","routeActive","lastSeenAt"}],"nextAfter":<string|null>}}`。`nextAfter` 为 `null` 表示没有下一页；四个位置字段未设置时为 `null`，`subdivisionRetired` 说明存着的地区已被 ISO 3166 同步作废（epic 10 故事 3，没有地区时为 `false`，见 [Prefix 位置标注](prefix-locations.md)）。`routeActive` 由 [刷新 Prefix 路由状态](prefix-sync.md) 写入，`lastSeenAt` 是注册表最后一次看到该网络的时间（ISO 8601 UTC，从未宣告过则为 `null`）：**两种状态都会列出**，失活的行只是不再进入下一次发布。

### `POST /api/manage/asns/[asnId]/prefixes`（已移除）

路由不再导出 `POST`，Next 对任何会话都回 `405`，零写入、`revision` 不变。

### 状态码

| 状态            | 场景                                                                   |
| --------------- | ---------------------------------------------------------------------- |
| 200             | 列表成功                                                               |
| 400             | 已认证后：`asnId`/`limit`/`after`/`q` 非法、未知或重复查询参数         |
| 401             | 无 Cookie、Cookie 无效、会话已撤销、`auth_version` 变化、账号停用/软删 |
| 403 `forbidden` | 会话目的不足以进行私有读取                                             |
| 405             | 除 `GET` 外的任何方法，包括已移除的 `POST`                             |
| 404 `not_found` | `asnId` 未知或属于他人（两者不可区分）                                 |
| 503             | 配置缺失、数据库不可用等基础设施故障；响应脱敏，不含 SQL 或凭据        |

本接口自身返回的所有响应都带 `Cache-Control: no-store`，包括错误响应。缺少 Cookie 时先返回 401；Cookie 存在但其有效性在授权事务内判定。列表的 Cookie 存在性检查先于路径与查询参数解析，匿名调用者得不到任何校验预言。

## 归属与授权规则

- 归属只来自会话 token：读取经 `authorizedRead`，在同一事务内以 `(user_id = actor, id = asnId, deleted_at IS NULL)` 解析目标 UserASN，并在提交前复核账号状态与 `auth_version`。查询串中不存在任何可指定其他账号或绕过归属的字段。
- 软删除的 UserASN 视同不存在（404）；`prefixes` 行本身当前没有软删除列。
- `status='inactive'` 是记录级路由状态，不阻止查看前缀；前缀行的活跃状态（`route_active`）由 [刷新 Prefix 路由状态](prefix-sync.md) 写入：同步会把注册表不再宣告的行标为失活，标注与最后可见时间（`last_seen_at` 保持不变，不刷新为同步时刻）都保留，重新宣告时复用同一行。宣告集合为**空**时同步不改任何行，而是留下一个 10 分钟有效的待确认候选；确认只失活该快照里的行，过期或记录已变化必须重新刷新。
- 位置标注（国家/行政区/城市/邮编）由 [Prefix 位置标注](prefix-locations.md) 的 `PUT …/prefixes/[prefixId]/location` 提供；路由状态由 [刷新 Prefix 路由状态](prefix-sync.md) 的 `POST …/prefix-sync` 与候选接口提供。本接口只负责查看与搜索，不提供前缀的添加、编辑、删除、失活与发布。

## 分页契约

- 采用 `(canonical_cidr, id)` 键集分页而非 OFFSET：键唯一且全序，翻页间注册表刷新插入新行也不会漂移或重复；排序是 PostgreSQL `cidr` 类型的网络序（IPv4 段排在任何 IPv6 段之前，`9.0.0.0/8` 排在 `10.0.0.0/8` 之前），不是文本序。
- 服务端以 `limit+1` 探测下一页是否存在；客户端拿着 `nextAfter` 请求下一页，直至其为 `null`。单页最多 200 行，浏览器永不整表拉取。
- 游标中的 CIDR 同样经过域校验，非法游标返回 400，不消耗数据。

## 页面

`/manage/asns/[id]` 由服务端 `requirePageIdentity("private_read")` 门禁，未通过时重定向到 `/identity/login`；`params` 在 Next 16 中是 Promise，页面 `await` 后把 `asnId` 传给客户端组件。页面判断只是入口检查，实际读写仍由接口在授权事务内复核。客户端组件提供搜索框与"Load more"分页表格，显示无匹配、404 与登录失效文案；`/manage/asns` 列表每行新增指向该页面的链接。页面没有任何添加入口；记录没有前缀且未搜索时，提示指向 **Refresh from registry**。

搜索框在输入暂停约 150ms 后请求 `q`，不需要提交：输入一变，在途的旧响应就作废，绝不会覆盖新结果；请求期间保留当前行、不显示 Loading，输入框从不禁用、始终保持焦点，提示浮在间隙里不撑开布局；页面已滚动时，搜索期间列表区至少撑到视口底部，结果变少也不会把滚动位置和工具栏拉回去。清空输入恢复完整列表；Load more 续用当前行对应的搜索词。`?prefix=<cidr>` 深链接的定位只在没有搜索词时运行，开始搜索即结束定位。正在编辑位置的行被搜索移出列表时不写入任何内容，回到列表后编辑器与未保存的草稿仍在，只有点击保存才会写入。

表格的 State / Last seen 两列（`Active` 与 `Inactive`、注册表最后可见时间 UTC）与「Location」列见 [刷新 Prefix 路由状态](prefix-sync.md) 与 [Prefix 位置标注](prefix-locations.md)；工具栏上的 **Refresh from registry** 与零活跃时的确认横幅（条数、倒计时、确认/取消）同样见 [刷新 Prefix 路由状态](prefix-sync.md)。

## 验证

```bash
PG_TEST_DATABASE_URL=postgresql://USER:PASSWORD@127.0.0.1:55432/geofeed_test_local npm run test:pg
```

`tests/postgres/prefixes.test.ts` 每次创建随机 schema，直接播种账号、ASN、前缀与完整会话，覆盖：域解析语料库（每条被接受的 CIDR 同时用真实 PostgreSQL 反证列级接受）、路由只导出 `GET` 且不存在添加路径、canonical 读回、搜索矩阵（第一页之外的命中、子串、IPv6 大小写、分页、字面通配符、空白、超长/重复/NUL 在开事务前 400、无匹配、搜索不写入）、他人/未知/畸形 `asnId` 不泄露归属、双账号同号 ASN 隔离、305 行键集翻页（页长、无重复、无遗漏、夹取、坏游标、精确边界）、受限/撤销/版本变化/匿名/停用会话、503 脱敏，以及所有响应的 `no-store`。

## 兼容边界

- 旧 `/dashboard`、`/api/asn/*` 与 SQLite 完全未改动，不读取 PostgreSQL 的 `prefixes`。
- 路由状态同步与零活跃确认见 [刷新 Prefix 路由状态](prefix-sync.md)；公开 Feed 生成见 Epic 3，位置标注见 [Prefix 位置标注](prefix-locations.md)。

`tests/browser/prefix-search.ts` 用真实服务与浏览器覆盖手动添加的 405 零写入与搜索框行为，用法见文件头（需先 `npm run build`）。
