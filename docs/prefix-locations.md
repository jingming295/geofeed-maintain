# Prefix 位置标注（国家/行政区/城市/邮编）

本切片交付 `PUT /api/manage/asns/[asnId]/prefixes/[prefixId]/location` 与 `/manage/asns/[asnId]` 页面内的行内位置编辑器，补齐 FR14 的另一半：一条自己名下的 Prefix 可以携带国家、行政区、城市与邮编，供 Epic 3 生成公开 Feed；替换或清空位置不会改动 Prefix 本身、它的路由状态，也不会碰到其他账号的私有字典。

## 前置条件

- 按 [PostgreSQL 基础层](postgresql-foundation.md) 迁移数据库；本切片不新增迁移。`prefixes` 的 `country_code`、`subdivision_code`（生成列 `subdivision_key`）、`city_id`（生成列 `city_key`）、`zipcode_id`、`prefixes_location_country` CHECK 与四个 owner 复合外键均已存在（`npm run pg:generate` 应无变化）。
- 公开字典需先执行一次 `npm run locations:seed`；未播种时任何位置写入都会因国家不存在返回 400。
- 需要 `PG_DATABASE_URL` 与 `IDENTITY_ORIGIN`，与[用户 Prefix 查看与搜索](user-prefixes.md)相同。
- 请求必须携带 `full` 会话 Cookie `geofeed_pg_session`。受限、已撤销、`auth_version` 变化、停用或软删账号都无法写入。
- 城市与邮编必须先通过[用户自建城市与邮编](user-locations.md)建立；本切片不创建、不修改、不删除字典条目，也不提供全局共享城市/邮编。

## 接口

### `PUT /api/manage/asns/[asnId]/prefixes/[prefixId]/location`

- 写路径顺序：先要求 `Origin` 与配置的 `IDENTITY_ORIGIN` **精确**一致（缺失或不一致为 `403 origin_not_allowed`，不写入），再检查 Cookie（缺失为 `401`），最后解析正文。匿名且 Origin 不符的写请求得到 `403` 而非 `401`。
- `Content-Type` 必须是 `application/json`；正文上限 8 KiB（声明或实际超限均为 `413`）。
- 正文是**完整的目标位置**，不是字段补丁。只接受四个字段，全部可选：

| 字段              | 规则                                                           |
| ----------------- | -------------------------------------------------------------- |
| `countryCode`     | 两个 ASCII 字母，去空白后转大写，必须存在于公开字典            |
| `subdivisionCode` | 去空白、非空、按原样匹配（geonames admin1 代码），须属于该国家 |
| `cityId`          | 严格小写 UUID，必须是当前账号的城市                            |
| `zipcodeId`       | 严格小写 UUID，必须是当前账号的邮编                            |

- 省略或传 `null` 都表示「无该值」，因此把刚读到的记录原样回传是合法的；`{}` 表示清空全部四个字段。
- 只带 `subdivisionCode`/`cityId`/`zipcodeId` 而没有 `countryCode` 一律 400，与数据库 `prefixes_location_country` CHECK 一致——否则 `23514` 会被脱敏成 503。
- 多余字段（如 `id`、`userId`）返回 400，写入前失败。
- 层级在写入前于同一授权事务内校验：国家存在 → 行政区属于该国家 → 城市属于当前账号且其国家/行政区与提交值一致 → 邮编属于当前账号且其国家/行政区/城市与提交值一致。城市的行政区为空时，提交值也必须不带行政区；同理，没有城市的邮编只能配没有城市的位置，反之亦然（这正是 `prefixes_zipcode_fk` 比较生成列 `city_key` 的规则）。
- **作废的代码**（epic 10 故事 3）：ISO 3166 同步作废的国家或地区、地区（`retired_at`）只在它就是这条前缀已存的值时被接受。已存值在锁住 Prefix 行（`FOR UPDATE`）时一并读出：国家或地区与已存的相同即可保留它（再配它名下任一有效地区，或不配地区），地区要连同国家与已存的都相同才可保留。所以只换城市或邮编、保留原来的作废地区的保存照常成功（城市与邮编须是作废之前建的、层级一致的本人条目）；新选一个作废代码——换到别的作废代码、离开之后再选回来、过期的标签页或手写请求——一律 `400 invalid_request`，文案是自己的一句 "That country or region or subdivision is retired: ISO 3166 no longer lists it. Reload and choose a current one."，不写入、不递增修订。清空（`{}`）与改成有效代码永远可以。未知代码仍是层级那句 400。
- 成功：`200 {"code":0,"message":"Prefix location saved.","data":{"prefix":{"id","cidr","countryCode","subdivisionCode","subdivisionRetired","cityId","zipcodeId"}}}`。`cidr` 仍为数据库规范化文本，四个位置字段在未设置时为 `null`。`subdivisionRetired` 说明写入后的地区是否已作废（没有地区时为 `false`），页面就地替换该行时标记随之保留或消失；国家或地区的状态从公开国家列表读。
- 未知或属于他人的 `asnId`、`prefixId`、`cityId`、`zipcodeId` 一律 `404 not_found`，同类之间的响应逐字节相同，不泄露归属。目标（ASN 与 Prefix）先于字典解析，所以未知/他人的 Prefix 始终是 404，不会因为正文里的位置非法而变成 400。
- `subdivision_key` 与 `city_key` 是生成列，由数据库按新值自动重算，应用从不写它们。

### 状态码

| 状态                     | 场景                                                                                                                                                                                                                                                          |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 200                      | 位置写入或清空成功                                                                                                                                                                                                                                            |
| 400                      | 已认证后：非 JSON、路径 `asnId`/`prefixId` 不是严格小写 UUID、多余字段、字段形状非法、缺 `countryCode`、国家/行政区不存在或层级不匹配；新选了不是该前缀已存值的作废国家或地区、地区（正文带 `reason: "retired_code"` 与一句作废文案；其他 400 没有 `reason`） |
| 401                      | 无 Cookie、Cookie 无效、会话已撤销、`auth_version` 变化、账号停用/软删（写路径在 Origin 通过后才检查 Cookie）                                                                                                                                                 |
| 403 `origin_not_allowed` | `Origin` 缺失或不匹配（与权限 403 用不同 `code` 区分）                                                                                                                                                                                                        |
| 403 `forbidden`          | 会话目的不足以进行私有写入                                                                                                                                                                                                                                    |
| 404 `not_found`          | `asnId`、`prefixId`、`cityId` 或 `zipcodeId` 未知或属于他人（同类之间不可区分）                                                                                                                                                                               |
| 413                      | 已认证后：正文超过 8 KiB                                                                                                                                                                                                                                      |
| 503                      | 配置缺失、数据库不可用等基础设施故障；响应脱敏，不含 SQL 或凭据                                                                                                                                                                                               |

所有响应（含错误）都带 `Cache-Control: no-store`。顺序是：先检查 `Origin`（仅写路径），再检查 Cookie 是否存在，然后解析正文与路径的形状，最后才在授权事务内校验 token。因此完全匿名的调用在解析任何内容之前就得到 `401`，而无效 Cookie 配上畸形路径或非法正文得到 `400`——形状错误先于身份校验，认证并不意味着先于路径与正文校验。

### `POST /api/manage/asns/[asnId]/prefixes/retired-subdivision`

记录页的 Replace…（审查发现 A13，所有者 2026-11-19 的决定）：一次把这条记录在某个作废地区上的前缀移到同一国家或地区的有效地区，或去掉地区，它们用的私有城市与邮编一起搬（所有者 2026-12-09 的决定）。同步作废地区之后，所有者不必再逐条编辑——线上那条记录有 9 条前缀在 `HK-NKT` 上；公司线上 AS138997 的 42 条 `HK-NKT` 前缀都用登记在 `HK-NKT` 下的私有城市 "Ha Kwai Chung"，私有城市又不能编辑，所以城市必须跟着搬。

- 写路径顺序与上面的 `PUT` 相同：`Origin` 精确一致（否则 `403 origin_not_allowed`）→ Cookie 存在（否则 `401`）→ `application/json` 正文、8 KiB 上限（`413`）→ 路径 `asnId` 是严格小写 UUID（否则 `400`）。
- 正文恰好三个字段，都必须出现：

| 字段          | 规则                                                                                             |
| ------------- | ------------------------------------------------------------------------------------------------ |
| `countryCode` | 两个 ASCII 字母，去空白后转大写                                                                  |
| `from`        | 去空白、非空的地区代码：要移走的作废地区                                                         |
| `to`          | 去空白、非空的地区代码，或显式的 `null`（不带地区）；省略不算 `null`，与 `from` 相同直接 `400` |

- 在同一授权事务里：先以共享模式拿字典锁（锁住 users 行之后、记录之前，`src/infra/db/dictionary-lock.ts`），再按 `(user_id = 当前账号, id = asnId, deleted_at IS NULL)` 锁住记录（`FOR UPDATE`）。记录不在、属于他人或已软删是 `404`，正文与前缀列表的 `404` 逐字节相同，且先于正文里的代码判断。然后由 `resolveRetiredMove`（`src/infra/db/locations.ts`）判字典：`from` 不存在 → `400`；`from` 存在但未作废（检查之后被同步恢复，或从没作废）→ `409`，正文是自己的一句 "That subdivision is no longer retired. Reload to see the list."；国家或地区本身已作废 → 作废那句 `400`（移动要在这个国家或地区里新写城市与邮编，从不写作废代码；页面不为作废的国家或地区提供 Replace…，只有过期的标签页或手写请求会遇到）；`to` 不是该国家或地区的地区（别国的、未知的）→ `400`；`to` 已作废 → 作废那句 `400`（带 `reason: "retired_code"`，与上面的保存规则同一个拒绝）。
- 移动的是这条记录里 `country_code = countryCode`、`subdivision_code = from` 的全部前缀，不论在不在路由，连同它们用的城市与邮编（`src/infra/db/prefixes.ts` 的 `moveOffRetiredSubdivision`）。复合外键（`prefixes_city_fk`、`prefixes_zipcode_fk`、`zipcodes_city_fk`，立即检查、不可延迟）让前缀的地区与它的城市、邮编一致，所以有人用的城市不能原地改地区；移动因此是「找到或新建目标行，改指向，再删掉没人用的旧行」，合并与已删记录的情形走的是同一条路。在同一事务里依次：
  1. 读出这条记录在这个代码上的前缀（不加行锁：users 行已让这个所有者的写入排队，行锁在第 2 步记录之后才拿）；一条都没有就什么都不写（答复全是 `0`）。
  2. 它们用的城市 C、邮编 Z0；所有者其他未删记录里 `city_id` 属于 C 或 `zipcode_id` 属于 Z0 的前缀也要搬（前缀的地区必须与它的城市一致）：先按 id 锁这些记录（`FOR UPDATE`），再用一条语句把所有要搬的前缀（本记录在这个代码上的与这些记录的）按 id `FOR UPDATE` 锁住，之后只用锁到的这些行。要搬的邮编 Z = Z0 ∪ 这些前缀的邮编 ∪ 所有者登记在 C 下的全部邮编（没人用的也算，所有者 2026-12-10 的决定：城市整个搬走，Locations 上不会出现两个）。外键保证它们都在 `(countryCode, from)` 上，Z 里每个邮编的城市都在 C 里或没有城市。
  3. 锁住 C 与 Z（`FOR UPDATE`）。每个城市按唯一索引 `cities_name_unique` 自己的键 `(user, country, coalesce(to,''), lower(name))` 找目标里的同名城市：有就合并过去，没有就在目标里新建一条，照原来的写法；每个邮编同理，按 `zipcodes_code_unique` 的键、用它的城市对应的新行。新行只写在校验过的目标里（有效地区或不带地区），从不写作废代码。`authorizedWrite` 锁着 users 行，这个所有者的所有写入都排在它后面，所以先查再插不会撞车。
  4. 一条 `UPDATE prefixes … FROM unnest(ids, city, zip)` 改所有要搬的前缀的 `subdivision_code`、`city_id`、`zipcode_id` 与 `updated_at`；`canonical_cidr`、`route_active`、`last_seen_at` 不变。
  5. 删掉没有前缀再用的旧邮编，再删掉既没有前缀也没有邮编再用的旧城市（`removeEntry`，连同 `legacy_id_map` 行）；已删记录的前缀还用着时旧行留着，那条前缀也不动。删了东西时写一条审计 `replace_delete_locations`，元数据只有 id：`{asnId, cityIds, zipcodeIds}`（硬删除在别处也有审计）。
  6. 每条被改到的记录递增一次（`revision` 与 `input_revision` 各加一，与一次位置编辑相同），没改到的不动；改动等在各自的草稿里，不发布。
- 只碰这个所有者自己的行：公开字典、其他账号的城市、邮编与前缀、已删记录的前缀都不动；只用这个作废代码、没有被搬的前缀用到的城市与邮编也不动（仍在 Locations 上标 retired，所有者可自行删除）。
- 锁顺序与一次位置保存相同：users → 字典锁（共享）→ 这条记录 `FOR UPDATE`（不在就 `404`，先于代码判断）→ `resolveRetiredMove` → 其他未删记录按 id `FOR UPDATE` → 所有要搬的前缀一次按 id `FOR UPDATE` → 城市与邮编 `FOR UPDATE`。任何拒绝都在第一次写入之前，什么都不写；之后任何失败（数据库故障、等锁超时）把前缀、城市、邮编与每条记录的计数一起回滚，状态码与文案同今天。
- 成功：`200 {"code":0,"message":"Prefixes moved.","data":{"moved":42,"kept":0,"cities":1,"zipcodes":0,"elsewhere":0,"elsewhereRecords":0,"merged":[]}}`。`moved` 是移走的前缀总数（含其他记录里的），`elsewhere` 是其中在其他记录里的条数，`elsewhereRecords` 是这些记录的条数，`cities`、`zipcodes` 是一起搬的城市与邮编数，`merged` 是被目标里同名城市或同号邮编合并掉的旧条目原来的写法（城市在前、邮编在后，各自按名字排序）。`kept` 现在总是 `0`（城市与邮编随前缀一起搬，不再有留下的），留在答复里是为了部署之前打开的页面照样读得懂。代码上已经没有前缀时全是 `0`、`merged` 为空。
- 字典应用持有排他锁时，这次移动排队等它提交后再跑（届时 `from` 若已恢复就是 `409`，`to` 若已作废就是作废那句 `400`）；等锁超过连接的 `lock_timeout`（10 秒）是脱敏的 `503`，什么都不写。

| 状态                     | 场景                                                                                                                       |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| 200                      | 已移动（`moved` 可以是 `0`）                                                                                               |
| 400                      | 已认证后：非 JSON、路径 `asnId` 非法、字段缺失或多余、形状非法、`to` 等于 `from`、`from` 不存在、`to` 不属于该国家或地区；国家或地区已作废或 `to` 已作废（带 `reason: "retired_code"`） |
| 401 / 403                | 与上面的 `PUT` 相同（Cookie、会话目的、`origin_not_allowed`）                                                               |
| 404 `not_found`          | 记录未知、属于他人或已软删（逐字节相同）                                                                                   |
| 409 `conflict`           | `from` 不是作废地区（已恢复或从没作废）                                                                                    |
| 413                      | 正文超过 8 KiB                                                                                                             |
| 503                      | 等字典锁超时等基础设施故障；响应脱敏                                                                                       |

## 归属与授权规则

- 归属只来自会话 token：写入经 `authorizedWrite`，在同一事务内先以共享模式拿字典锁（`src/infra/db/dictionary-lock.ts`），再按 `(user_id = 当前账号, id = asnId, deleted_at IS NULL)` 解析并锁住 UserASN（写路径 `FOR UPDATE`，只读列表仍 `FOR SHARE`），再按 `(user_id, user_asn_id, id = prefixId)` 解析 Prefix（`FOR UPDATE`），并在提交前复核账号状态与 `auth_version`。锁顺序是 users → 字典锁（共享）→ 记录 → Prefix。字典应用正在进行时保存会等它提交（见[国家/地区字典](admin-dictionary.md)的「已知边界」），等锁超过连接的 `lock_timeout`（10 秒）是脱敏的 `503`，什么都不写。请求体与路径中不存在任何可指定其他账号的字段。
- 字典校验与字典写入共用同一个 `resolveLocation`（`src/infra/db/locations.ts`），所以「层级是否匹配」只有一处定义，城市/邮编创建接口与前缀标注不会各自漂移。
- 一次 `UPDATE` 只写 `country_code`、`subdivision_code`、`city_id`、`zipcode_id` 四列与 `prefixes.updated_at`；`canonical_cidr`、`route_active`、`last_seen_at`、`user_asn_id` 与 `created_at` 不变。清空即把四列置 `null`，Prefix 行与路由状态保留。写入会递增 `user_asns.revision`（记录作为生成输入的版本号），但 `public_id`、状态与 `updated_at` 不变。
- owner 复合外键（`prefixes_city_fk`、`prefixes_zipcode_fk`）是应用层拒绝之外的第二道锁；应用先校验是为了让这类错误返回 400/404 而不是外键的 503。

## 不发布

本接口只写 Prefix 行与该记录的 `revision`，绝不触发发布：不生成 CSV、不创建版本、不移动公开指针，也不改变任何 `user_asns` 状态。保存位置后公开 Feed 保持原样，直到有人显式发布（Epic 3）。

位置写入会把 `prefixes.updated_at` 推进到 `clock_timestamp()`，因此 Epic 3 可以用 `updated_at` 选出「自上次发布以来位置有变更」的行；此前「注解不写 `updated_at`，不能作为变更信号」的限制已不成立。递增的 `user_asns.revision` 则是生成任务的输入版本：点击生成后再改标注，那个任务在完成时会因修订不符而被拒绝（见 [点击生成与 60 秒期限](feed-generation.md)）。

## 页面

`/manage/asns/[asnId]` 的 Prefix 表格新增「Location」列与「Edit」/「Clear」按钮：

- 位置以 `国家 · 行政区 · 城市 · 邮编` 单行展示，未标注时显示 `No location`。作废的代码原地标 "retired"（`Hong Kong · NKT retired · Kowloon`，`ink-secondary` 12px；作废的国家或地区在名字后同样标），不在路由的前缀也标（见 `DESIGN.md`「Components · Retired mark」）。
- 「Edit」展开该行的行内表单：国家 → 行政区（随国家加载）→ 本人城市 → 本人邮编。改变上层会清空下层；城市与邮编选项已按所选国家/行政区/城市过滤，因此界面不可能提交不匹配的组合。选择「No country or region」即清空。
- 国家或地区与行政区选择器只列有效代码；这条前缀已存的作废值留在列表里并保持选中，选项文字带标记（`Kwai Tsing District (NKT) · retired`），所以表单显示的就是存着的值，保存它（例如只换城市）照常成功。一旦选了别的值，作废的那个就离开列表、不能再选回来。再选一次已选中的国家或地区、行政区或城市（点击或回车）只收起列表，下层不清空，所以存着的作废地区不会被顺手清掉。保存被拒时页面按正文的 `reason: "retired_code"` 在状态行显示作废那句文案，不比对文案本身；其余 400 显示层级那句。
- 记录页的前缀列表顶上、带标记的行之上一行写 "9 prefixes use a retired code"（单数 "1 prefix uses a retired code"，`ink-secondary` 12px），Overview 该记录的地址条下写同样一句：数的是仍在路由、带国家、国家或地区或地区已作废的前缀，改选或清空后减一，到 0 消失。这个数不进记录页的句子（所有者 2026-11-19 的决定）：句子只说 "N have no location." 与待发布那一句，所以开着侧栏的 1024px（lg）及更宽时 106px 的刊头保持两行。更窄的 md 宽度开着侧栏时，长句子仍可能要第三行，与这次改动之前一样。两处文案都在 `src/components/app/record-hints.ts`。
- 「Clear」直接提交 `{}` 清空位置。
- 列表顶上那一行作废计数后面是 Replace…（只在已读到的行用到作废地区时出现，不在路由的行也算；作废的国家或地区不在其列，那些前缀照旧逐条编辑）。计数只数在路由的前缀，所以计数为 0 或没读到、而列表里还有带标记的行时，按钮单独占这一行。它在这一行下面打开一张白卡：记录用到的每个作废地区一行，标签照列表的写法（`Hong Kong · NKT retired`），选择器列出 "No subdivision" 与同一国家或地区的有效地区，打开时停在那个作废代码上，选了别的才能 Save；只有一个作废地区时 Cancel 在 Save 旁边。白卡上的说明是 "Every prefix on the retired subdivision moves, routed or not, with the cities and zipcodes it uses. Prefixes in your other records on those cities and zipcodes move too."。Save 调用上面的 `POST …/retired-subdivision`，结果在列表上方的状态行（`ink-secondary`）：如 "Moved 9 prefixes to Kwai Tsing (KI)."、"Removed the subdivision from 42 prefixes and 1 city."、"Moved 42 prefixes, 1 city and 1 zipcode to Kwai Tsing (KI)."，有前缀在其他记录里时跟一句 "3 of the prefixes are in other records, which now have a pending change too."，有合并时再跟 "Ha Kwai Chung was merged into the existing one."（文案在 `src/modules/catalog/messages.ts` 的 `retiredMoveResultMessage`）；随后白卡收起、页面刷新、列表从第一页重读，计数变小或消失。搬了城市或邮编时，页面先重读所有者的城市与邮编（搬过的条目是新 id），再重读列表，行与它们的名字一起出现；城市与邮编没能重读时列表也不重读，结果句后面跟列表没能重读那句。`409` 说 "That subdivision is no longer retired. Reload to see the list."，其余 `400` 与 `503` 说 "Couldn't move the prefixes. Nothing changed."，应答丢失时说 "Couldn't tell whether the prefixes moved. Reload to check."；地区读不到时选择器与 Save 变灰，说 "Couldn't load the subdivisions of this country or region. Close and reopen Replace… to try again."；移动之后列表没能重读时结果句后面跟 "The list could not be reloaded; reload the page to see it."（完整文案见 `DESIGN.md`「Components · Retired mark」）。成功之后焦点回到 Replace…（带标记的行还在时），否则落在结果句上；失败时焦点回到触发该次提交的 Save 按钮；Cancel 或单行位置编辑清理该状态文案；提交期间禁用搜索框；搜索或清空让屏幕上没有带标记的行时白卡收起，不会自己再打开。分组只能来自页面已读到的行：用到作废地区的前缀全在后面的页上时，要先 Load more 才会出现 Replace…；移动本身总是这条记录在这个代码上的全部前缀。
- 级联字段由 `src/components/catalog/location-fields.tsx` 提供，`/manage/locations` 页面使用同一个组件，两处选项与重置行为完全一致。
- 行政区列表加载中或加载失败时，行政区选择器禁用并保留已存代码（不误显示为「No subdivision」），失败提示以次要文字显示在下方；字典加载失败时编辑按钮禁用并提示重新加载，Prefix 列表本身仍可用。

## 验证

```bash
PG_TEST_DATABASE_URL=postgresql://USER:PASSWORD@127.0.0.1:55432/geofeed_test_local npm run test:pg
```

`tests/postgres/prefix-locations.test.ts` 的故事 3 用例：列表只给存着作废地区的前缀带 `subdivisionRetired: true`；保留已存的作废地区（单独、或同时换城市与邮编）与已存的作废国家或地区（带原地区、带它名下另一个有效地区、或不带地区）都是 200 并递增修订；新选作废代码（没有位置的前缀、换到另一个作废代码、离开之后再选回来）一律 400、正文是 `{code: "invalid_request", reason: "retired_code", message: 作废那句}`、零写入、修订不动；清空照常，未知代码仍是层级那句且没有 `reason`。`tests/postgres/overview.test.ts` 覆盖 Overview 的计数（只算仍在路由的前缀；国家或地区与地区都作废的前缀只算一次；所有者改选或清空后逐一递减，到 0 为止）。`tests/client/record-hints.test.ts` 钉住 Overview 那一行、记录页句子里的 "have no location" 与列表顶上的作废计数的文案；`tests/client/location-view.test.ts` 钉住页面只按 `reason` 选作废那句。`tests/browser/retired-codes.cjs` 在 1280px、开着侧栏的 1024px 与 390px 下走过标记、编辑器、重选已选中的国家或地区、行政区（点击与回车）和城市都不清空下层、改选、清空、保留、提示与列表顶上的计数；记录有 12 条没有位置、9 条用作废代码且有待发布改动时，在开着侧栏的 1024px（lg）核对刊头仍是 106px（把作废那句放回句子，刊头就变成三行，这一项随之失败）。

Replace…（A13）：`tests/postgres/prefix-locations.test.ts` 逐行走完计划的矩阵——正文解析（三个字段都要、`to` 省略或等于 `from` 都是 400）；没有城市与邮编的前缀（9 条在 `HK-NKT` 上、6 条在路由 3 条不在，全部移到 `HK-KI`，记录两个计数各加一，只有这 9 行的地区与 `updated_at` 变，另一条记录与另一个账号的 `HK-NKT` 不动，列表不再标记；再存一次全是 `0` 且不递增）；清空（`to: null`）；带城市清空（42 条都在登记于 `HK-NKT` 的 "Ha Kwai Chung" 上：前缀与城市都不再带地区，城市是照原写法的新行，旧行与它的 `legacy_id_map` 行删掉，写一条只含 id 的 `replace_delete_locations` 审计；再存一次什么都不写）；城市与邮编移到 `HK-KI`（带城市与邮编的、只带无城市邮编的、什么都不带的前缀各一条，城市与两个邮编都换到 `KI`）；其他记录（另外两条记录里用这个城市或无城市邮编的 4 条前缀一起搬，这三条记录各加一次，第四条记录与另一个账号的同名城市不动）；合并（目标里已有 "ha kwai chung" 与它名下的 "999077"、"TSING YI"：前缀改指已有的行，旧行删掉，不新建，`merged` 是 `["Ha Kwai Chung", "Tsing Yi", "999077"]`）；已删记录还用着旧城市与邮编（活的前缀搬走，旧行与已删记录的前缀原样留着，不写审计）；城市名下没人用的邮编随城市一起搬，同一代码上不归这次搬的城市与邮编不动；完成之前的故障（另一条记录递增时撞上注入的 CHECK）脱敏 `503`，前缀、城市、邮编、每条记录的计数与审计都没变，去掉故障后同一次保存照常完成；作废的目标与作废的国家或地区（作废那句与 `reason`）；别国的、未知的与相同的目标、未知的 `from` 与国家（400，没有 `reason`）；检查之后恢复（409，自己那句）与从没作废的代码；他人的、已删的与未知的记录（404，与前缀列表的 404 逐字节相同，且先于代码判断）；字典应用持锁时排队、释放后照常移动；等锁超时（约 10 秒）脱敏的 `503` 且什么都不写；Origin、Cookie、受限会话、正文类型与大小；基础设施故障脱敏。每个拒绝的记录都带一条用城市与邮编的前缀和另一条用这个城市的记录，并核对所有者的全部前缀、城市、邮编、每条记录的两个计数、`legacy_id_map` 与审计都没变。`tests/postgres/pending-diff.test.ts` 核对验收：作废时发布过的记录（9 行打印空地区）移到 `HK-KI` 之后，Overview 的作废计数为 0、出现 draft，待发布块恰好 9 行 `−`（`HK,,,`）与 9 行 `+`（`HK,HK-KI,,`）；带城市与邮编的前缀移到 `HK-KI` 之后这条记录与另一条用同一城市的记录都打印 `HK,HK-KI,Ha Kwai Chung,999077`。`tests/client/retired-move.test.ts` 钉住分组（按代码去重、作废国家或地区不在其列）、每一行矩阵的结果句与各个拒绝的文案。`tests/browser/retired-codes.cjs` 在 1280px 与 390px 下走过 Replace…：按钮与 Cancel、只有一个选择器且停在 `HK-NKT` 上、选了才能 Save；第一条前缀用着登记在 `HK-NKT` 的城市 Kwai Chung 与邮编 999077，替换成 Kwai Tsing (KI)、再从头清空，各一次移动全部 10 条连同城市与邮编（不在路由的那条也算；从数据库读回这 10 条存的地区，替换后是 `KI`、清空后为空，城市与邮编是目标里的新行，旧行没了），结果句列出前缀、城市与邮编，为 `ink-secondary`、标记的行都没了时焦点落在它上面，计数、那一行与所有标记消失，第一条前缀仍显示 Kwai Chung 与 999077，Locations 两张表各列一次、不带标记，Overview 的提示不再有作废那一项，替换之后待发布块打印 `HK,HK-KI,Kwai Chung,999077`。清空看不出待发布块的差别（作废的地区本来就打印成空），所以那一步只核对存的代码。`tests/postgres/fault-injection.test.ts` 核对审计元数据只在 `cityIds`、`zipcodeIds` 下接受列表，且只接受字符串。

`tests/postgres/prefix-locations.test.ts` 每次创建随机 schema，覆盖：位置正文的字段白名单与 `null`/省略语义、缺国家的 400（与 CHECK 对齐）、完整/部分/清空写入、替换后旧值消失且 `cidr`、`route_active`、`last_seen_at`、`created_at`、归属与生成列符合预期、他人城市与邮编的 404 逐字节相同且零写入、层级不匹配 400（国家/行政区/城市/邮编各自）、未知或他人的 ASN 与 Prefix 404 逐字节相同、软删 ASN 404、列表携带位置且双账号隔离、受限/撤销/版本变化/停用/软删/畸形 Cookie/匿名会话、Origin 缺失或不匹配、超大与错误类型正文、503 脱敏，以及所有响应的 `no-store`。

## 兼容边界

- 前缀的路由状态同步与零活跃确认见 [刷新一条 ASN 记录的 Prefix](prefix-sync.md)，Feed 发布与历史版本见 [点击生成与 60 秒期限](feed-generation.md)，平台管理员跨账号检视与代改见 [管理员用户目录与代改标注](admin-resources.md)。
- 本界面不直接在行内编辑或删除城市与邮编，城市与邮编管理仍在 [用户自建城市与邮编](user-locations.md)。
