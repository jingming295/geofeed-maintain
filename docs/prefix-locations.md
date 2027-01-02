# Prefix 位置标注（国家/行政区/城市/邮编）

本切片交付 `PUT /api/manage/asns/[asnId]/prefixes/[prefixId]/location` 与 `/manage/asns/[asnId]` 页面内的行内位置编辑器，补齐 FR14 的另一半：一条自己名下的 Prefix 可以携带国家、行政区、城市与邮编，供 Epic 3 生成公开 Feed；替换或清空位置不会改动 Prefix 本身、它的路由状态，也不会碰到其他账号的私有字典。

## 前置条件

- 按 [PostgreSQL 基础层](postgresql-foundation.md) 迁移数据库；本切片不新增迁移。`prefixes` 的 `country_code`、`subdivision_code`（生成列 `subdivision_key`）、`city_id`（生成列 `city_key`）、`zipcode_id`、`prefixes_location_country` CHECK 与四个 owner 复合外键均已存在（`npm run pg:generate` 应无变化）。
- 公开字典需先执行一次 `npm run locations:seed`；未播种时任何位置写入都会因国家不存在返回 400。
- 需要 `PG_DATABASE_URL` 与 `IDENTITY_ORIGIN`，与[用户 Prefix 查看与搜索](user-prefixes.md)相同。
- 请求必须携带 `full` 会话 Cookie `geofeed_pg_session`。受限、已撤销、`auth_version` 变化、停用或软删账号都无法写入。
- 逐行编辑时从[个人字典](user-locations.md)选择城市和邮编。导入 geofeed 时，确认保存才会补齐勾选行需要的条目。

## 从文件或粘贴的 geofeed 导入

在 My ASNs 打开自己的 AS，点 **Import geofeed**。可以粘贴一行或多行，也可以选 UTF-8 文件。连续选文件时，只采用最后一次选择的结果。读取期间不能预览，读成功才替换文本框里的原文。文件过大、编码不对、读取失败或超过 30 秒时，原文仍可编辑，修正文件后可以直接重选同一路径。

每次原文最多 1 MiB 和 10,000 条数据。去掉注释和行首尾空白后，每条数据最多 4,096 个 UTF-16 编码单元，超过时只跳过这一行。点 **Preview** 看原文行号和新旧位置。每页 50 行，切换预览页保留勾选。初始全不选，可以用空格键逐行选择，也可以一次选择所有页的可用行。

```csv
# network,country,region,city,postal code
192.0.2.0/24,US,US-CA,Oakland,94607
2001:db8::/48,JP,,,
```

- 按[本站的五列格式](https://www.rfc-editor.org/rfc/rfc8805.html#section-2.1)留齐四个逗号。支持 CRLF、LF 和 CR。空行与 `#` 到行尾的注释不参与导入。国家或地区和行政区代码忽略大小写，`US-CA` 对应美国的 `CA`。邮编按文本保留开头的零。
- 第五列之后的内容会在该行预览下方列出并标明忽略。比如 `192.0.2.0/24,US,US-NY,New,York,10001` 会把 `New` 当城市、`York` 当邮编，忽略 `10001`。要导入纽约市，请先把 `New,York` 改成 `New York` 再预览。
- 按网络地址和前缀长度精确匹配这条 AS 记录的全部前缀，包括失活的前缀。搜索和分页不影响匹配。单个 IP 对应 `/32` 或 `/128`。即使发布时把一个 `/23` 展开成两个 `/24`，拿这两行来导入也匹配不到原来的 `/23`。
- 划线表示将替换的值。行政区带国家或地区代码，便于分辨 `US-WA` 和 `AU-WA`。**Empty** 表示留空，**“Empty”** 表示实际文本 `Empty`。原文自带一对弯引号时，预览会再加一层，例如 `“Empty”` 显示为 **““Empty””**。示例中的日本行会清空选中前缀原有的行政区、城市与邮编。四个位置字段全空时跳过，保留原位置。若要移除整个位置，在原表点 Clear。
- 无法识别、重复、未匹配、位置全空或已有相同位置的行都不能勾选，原因在该行下方。网络相同的行全部算重复，包括等价的 IPv6 写法。其他行可以先保存。
- **Edit input** 回到原文重新预览。**Cancel** 放弃本次选择。**Import selected** 只保存勾选的变更，城市和邮编按[原有层级与去重规则](user-locations.md#规范化与层级规则)复用。已保存的拼写优先，同一批新条目在多行大小写不同时，预览统一显示第一条可用行的写法。不能新选作废代码，也不能在作废代码下新建条目。
- 导入不添加前缀，不改路由状态和最后可见时间。若正在编辑的前缀也被勾选，导入成功后会关闭它的编辑器，重新打开即可看到新位置。其他前缀的未保存编辑会保留，可以继续编辑或取消。保存为草稿后，仍要手动发布才会改变公开文件。另一个窗口已保存改动时，旧预览会被拒绝，请重新预览、勾选。
- 原位置或保留的位置中有作废代码时，代码旁显示 `retired`。若上次注册表刷新正等你确认停用地址段，保存导入会使那次确认过期并撤下提示。要停用请重新刷新。
- 支持用双引号包住字段，字段内的双引号写两次。本站发布时会移除城市或邮编里的逗号、原样写出引号与井号，也会省略作废的行政区。原样导入同一前缀当前会输出的完整一行时，按位置未变处理，保留所有原值。失活前缀和会拆成多个 `/24` 的 IPv4 前缀不会输出自身的完整行，仍按普通输入处理。其他输入仍按注释和留空规则处理。

## 接口

### `POST /api/manage/asns/[asnId]/prefixes/import`

两次请求都检查精确 Origin、会话 Cookie、UTF-8 JSON 和本人未删除的记录，响应均带 `Cache-Control: no-store`。原文只在请求期间处理。JSON 请求体上限 3 MiB，给转义和行号留空间，其他接口的上限不变。

1. 预览传 `{text}`，成功返回 `data: {previewId, rows}`。每行有 `line` 和 `cidr`，可选行有 `current`（未标注为 `null`）与 `next`，各含 `country, subdivision, city, zipcode`。多出的列在 `ignored` 中。跳过的行返回 `issue`，包括超长的 `line_too_long`。空列表表示没有数据行。预览没有写入。行号必须严格递增，允许跳过空行和注释。结果超过 10,000 行或同一行同时标为跳过与可选时，页面会退回原文，提示重新预览。
2. 确认传 `{text, previewId, lines}`，沿用同一份原文。行号从 1 开始，空白和注释也占行号。预览与确认都会先解析整份原文，超限时无需等待数据库锁。确认的授权事务依次锁用户、共享字典和 AS 记录，在锁内重新比对位置，按记录 ID、修订、原文和预览结果核对 `previewId`。选中行必须非空、互不重复、全部可用。一次事务补建个人字典条目、更新前缀位置和时间，整条记录的 `revision` 与 `input_revision` 各增加一次，成功返回 `data: {imported}`。任何一步失败都回滚。

无效请求或选择、原文超过 1 MiB 或 10,000 条数据返回 400。即使原文未超限，JSON 转义或附上行号后也可能超过 3 MiB，返回 413，可以删减注释或分批导入。登录失效返回 401，来源或权限不符返回 403，他人、已删除和未知记录均为 404，预览过期返回 409。

预览和确认各等 60 秒。确认遇到 5xx、超时、连接中断，或返回数量与选择不一致时，页面保留原文并清除选择，请刷新核对结果。保存已确认后，列表和字典重读共等 30 秒。重读失败仍显示已保存的条数，刷新页面即可核对，无需重复导入。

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
  2. 它们用的城市 C、邮编 Z0；所有者其他未删记录里 `city_id` 属于 C 或 `zipcode_id` 属于 Z0 的前缀也要搬（前缀的地区必须与它的城市一致）：先按 id 锁这些记录（`FOR UPDATE`），再用一条语句把所有要搬的前缀（本记录在这个代码上的与这些记录的）按 id `FOR UPDATE` 锁住，之后只用锁到的这些行。要搬的邮编 Z = Z0 ∪ 这些前缀的邮编 ∪ 所有者登记在 C 下、没有任何前缀在用的邮编（没人用的也算，所有者 2026-12-10 的决定：城市整个搬走，Locations 上不会出现两个）。C 下只被已删记录的前缀用着的邮编不在 Z 里：它和那条前缀一起留在旧城市下，不复制，也不计入 `zipcodes`（同日的决定）。外键保证它们都在 `(countryCode, from)` 上，Z 里每个邮编的城市都在 C 里或没有城市。锁住之后，这条记录在这个代码上的前缀一条都不在了（第 1 步与加锁之间被改走）就什么都不写、任何记录都不递增，答复全是 `0`：其他记录里用这些城市或邮编的前缀不会单独搬。
  3. 锁住 C 与 Z（`FOR UPDATE`）。每个城市按唯一索引 `cities_name_unique` 自己的键 `(user, country, coalesce(to,''), lower(name))` 找目标里的同名城市：有就合并过去，没有就在目标里新建一条，照原来的写法；每个邮编同理，按 `zipcodes_code_unique` 的键、用它的城市对应的新行。新行只写在校验过的目标里（有效地区或不带地区），从不写作废代码。`authorizedWrite` 锁着 users 行，这个所有者的所有写入都排在它后面，所以先查再插不会撞车。
  4. 一条 `UPDATE prefixes … FROM unnest(ids, city, zip)` 改所有要搬的前缀的 `subdivision_code`、`city_id`、`zipcode_id` 与 `updated_at`；`canonical_cidr`、`route_active`、`last_seen_at` 不变。改到的行数必须等于第 2 步锁住的条数，否则抛错，整个事务回滚成脱敏的 `503`。这一条与第 2 步锁住之后的复核，都是把 users 行锁已经保证的事写进代码：账号行锁之下两者都不会发生。
  5. 删掉没有前缀再用的旧邮编，再删掉既没有前缀也没有邮编再用的旧城市（`removeEntry`，连同 `legacy_id_map` 行）；已删记录的前缀还用着时旧行留着，那条前缀也不动。删了东西时写一条审计 `replace_delete_locations`，元数据只有 id：`{asnId, cityIds, zipcodeIds}`（硬删除在别处也有审计）。
  6. 每条被改到的记录递增一次（`revision` 与 `input_revision` 各加一，与一次位置编辑相同），没改到的不动；改动等在各自的草稿里，不发布。换成 No subdivision 时打印出的文件往往一行不变（作废的地区本来就打印为空），草稿照样在等：待发布卡照样给出 Publish，发布不开新版本、只清掉草稿标记（见 [点击生成](feed-generation.md) 的“字节相同不开新版本”）。
- 只碰这个所有者自己的行：公开字典、其他账号的城市、邮编与前缀、已删记录的前缀都不动；只用这个作废代码、没有被搬的前缀用到的城市与邮编也不动（仍在 Locations 上标 retired，所有者可自行删除）。
- 锁顺序与一次位置保存相同：users → 字典锁（共享）→ 这条记录 `FOR UPDATE`（不在就 `404`，先于代码判断）→ `resolveRetiredMove` → 其他未删记录按 id `FOR UPDATE` → 所有要搬的前缀一次按 id `FOR UPDATE` → 城市与邮编 `FOR UPDATE`。任何拒绝都在第一次写入之前，什么都不写；之后任何失败（数据库故障、等锁超时）把前缀、城市、邮编与每条记录的计数一起回滚，状态码与文案同今天。
- 成功：`200 {"code":0,"message":"Prefixes moved.","data":{"moved":42,"kept":0,"cities":1,"zipcodes":0,"elsewhere":0,"elsewhereRecords":0,"merged":[]}}`。`moved` 是移走的前缀总数（含其他记录里的），`elsewhere` 是其中在其他记录里的条数，`elsewhereRecords` 是这些记录的条数，`cities`、`zipcodes` 是一起搬的城市与邮编数，`merged` 是被目标里同名城市或同号邮编合并掉的旧条目原来的写法：城市写名字；带城市的邮编写成 `999077 (Kwai Chung)`，括号里是它原来所在城市存着的写法，同号的邮编因此分得清；不带城市的邮编只写号码（所有者 2026-12-10 的决定）。城市在前、邮编在后，各自按显示的文字排序。`kept` 现在总是 `0`（城市与邮编随前缀一起搬，不再有留下的），留在答复里是为了部署之前打开的页面照样读得懂（它们把 `merged` 的字符串原样放进句子，所以也照样显示新写法）。代码上已经没有前缀时（包括锁住时刚被改走）全是 `0`、`merged` 为空。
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
- 列表顶上那一行作废计数后面是 Replace…（只在已读到的行用到作废地区时出现，不在路由的行也算；作废的国家或地区不在其列，那些前缀照旧逐条编辑）。计数只数在路由的前缀，所以计数为 0 或没读到、而列表里还有带标记的行时，按钮单独占这一行。它在这一行下面打开一张白卡：记录用到的每个作废地区一行，标签照列表的写法（`Hong Kong · NKT retired`），选择器列出 "No subdivision" 与同一国家或地区的有效地区，打开时停在那个作废代码上，选了别的才能 Save；只有一个作废地区时 Cancel 在 Save 旁边。白卡上的说明是 "Every prefix on the retired subdivision moves, routed or not, with the cities and zipcodes it uses. Prefixes in your other records on those cities and zipcodes move too."。Save 调用上面的 `POST …/retired-subdivision`，结果在列表上方的状态行（`ink-secondary`）：如 "Moved 9 prefixes to Kwai Tsing (KI)."、"Removed the subdivision from 42 prefixes and 1 city."、"Moved 42 prefixes, 1 city and 1 zipcode to Kwai Tsing (KI)."，有前缀在其他记录里时跟一句 "3 of the prefixes are in other records, which now have a pending change too."，有合并时再跟 "Ha Kwai Chung was merged into the existing one."（文案在 `src/modules/catalog/messages.ts` 的 `retiredMoveResultMessage`）；随后白卡收起、页面刷新、列表从第一页重读，计数变小或消失。行总是和它们城市、邮编的名字在同一次更新里换上（`prefix-manager.tsx` 的 `namesFor`，工单 4）：列表的每一次读取——Replace… 自己的、取代它的那次搜索，之后的搜索、排序、Load more、Refresh from registry 与按链接定位某条前缀时的逐页读取——在把行放上屏幕之前，先看这些行用到的城市与邮编 id 是否都在页面的两张列表里（`location-view.ts` 的 `entriesMissing`）。缺了（另一个标签页搬过，搬过的条目是新 id），或者 Replace… 的答复搬了城市或邮编、或一条前缀也没搬（`moved` 为 `0`，多半是别的标签页先搬了）之后，先重读 `GET /api/manage/cities` 与 `GET /api/manage/zipcodes`，再把行与两张列表一起换上。第一页换掉全部行，新列表整个替换旧的；Load more 与定位只追加，旧列表里有、新列表里没有的条目留着，屏幕上已有的行可能还用着它们（`keptEntries`）。城市或邮编读不到时这次读取算失败，屏幕上的行保持原样：第一页的读取显示它自己的失败那句，Load more 照读不到一页那样报，定位安静地停下。两张列表还没读到时不做这一步（表格本来就等它们）。`409` 说 "That subdivision is no longer retired. Reload to see the list."，其余 `400` 与 `503` 说 "Couldn't move the prefixes. Nothing changed."，应答丢失或读不懂时说 "Couldn't tell whether the prefixes moved. Reload to check."（只在应答读懂之前；字段不对或数字前后矛盾都算读不懂：`elsewhere` 不小于 `moved`（两者都为 `0` 除外）、`elsewhere` 与 `elsewhereRecords` 一个为 `0` 一个不为 `0`、`elsewhereRecords` 大于 `elsewhere`、`moved` 为 `0` 却有城市、邮编或合并项、合并项多于城市数加邮编数，见 `prefix-manager.tsx` 的 `retiredMoved`）；地区读不到时选择器与 Save 变灰，说 "Couldn't load the subdivisions of this country or region. Close and reopen Replace… to try again."；服务端确认搬完之后，不论哪一步出错（重读城市与邮编、重读列表、读回的页读不懂，或别的异常），状态行都是结果句后面跟 "The list could not be reloaded; reload the page to see it."，屏幕上的行保持原样；Replace… 的读取被一次搜索取代、那次搜索又失败时，列表显示它自己的失败那句，结果句不变；进行中离开页面，之后不再读城市、邮编或列表（完整文案见 `DESIGN.md`「Components · Retired mark」）。成功之后焦点回到 Replace…（带标记的行还在时），否则落在结果句上；失败时焦点回到触发该次提交的 Save 按钮；Cancel 或单行位置编辑清理该状态文案；提交期间禁用搜索框；搜索或清空让屏幕上没有带标记的行时白卡收起，不会自己再打开。分组只能来自页面已读到的行：用到作废地区的前缀全在后面的页上时，要先 Load more 才会出现 Replace…；移动本身总是这条记录在这个代码上的全部前缀。
- 级联字段由 `src/components/catalog/location-fields.tsx` 提供，`/manage/locations` 页面使用同一个组件，两处选项与重置行为完全一致。
- 行政区列表加载中或加载失败时，行政区选择器禁用并保留已存代码（不误显示为「No subdivision」），失败提示以次要文字显示在下方；字典加载失败时编辑按钮禁用并提示重新加载，Prefix 列表本身仍可用。

## 验证

导入的解析用例在 `tests/client/geofeed-import.test.ts`，归属、字典、锁等待、事务回滚和真实发布流程在 `tests/postgres/geofeed-import.test.ts`。构建后运行 `npx tsx tests/browser/geofeed-import.ts`，用与 `tests/browser/focus-kept.ts` 相同的测试库和浏览器环境，检查两种输入、窄屏深色、键盘、跨页、刷新、取消和双窗口编辑。加 `--resources` 可单独验证浏览器启动失败、清理异常和测试库配置脱敏。

```bash
PG_TEST_DATABASE_URL=postgresql://USER:PASSWORD@127.0.0.1:55432/geofeed_test_local npm run test:pg
```

`tests/postgres/prefix-locations.test.ts` 的故事 3 用例：列表只给存着作废地区的前缀带 `subdivisionRetired: true`；保留已存的作废地区（单独、或同时换城市与邮编）与已存的作废国家或地区（带原地区、带它名下另一个有效地区、或不带地区）都是 200 并递增修订；新选作废代码（没有位置的前缀、换到另一个作废代码、离开之后再选回来）一律 400、正文是 `{code: "invalid_request", reason: "retired_code", message: 作废那句}`、零写入、修订不动；清空照常，未知代码仍是层级那句且没有 `reason`。`tests/postgres/overview.test.ts` 覆盖 Overview 的计数（只算仍在路由的前缀；国家或地区与地区都作废的前缀只算一次；所有者改选或清空后逐一递减，到 0 为止）。`tests/client/record-hints.test.ts` 钉住 Overview 那一行、记录页句子里的 "have no location" 与列表顶上的作废计数的文案；`tests/client/location-view.test.ts` 钉住页面只按 `reason` 选作废那句。`tests/browser/retired-codes.cjs` 在 1280px、开着侧栏的 1024px 与 390px 下走过标记、编辑器、重选已选中的国家或地区、行政区（点击与回车）和城市都不清空下层、改选、清空、保留、提示与列表顶上的计数；记录有 12 条没有位置、9 条用作废代码且有待发布改动时，在开着侧栏的 1024px（lg）核对刊头仍是 106px（把作废那句放回句子，刊头就变成三行，这一项随之失败）。

Replace…（A13）：`tests/postgres/prefix-locations.test.ts` 逐行走完计划的矩阵——正文解析（三个字段都要、`to` 省略或等于 `from` 都是 400）；没有城市与邮编的前缀（9 条在 `HK-NKT` 上、6 条在路由 3 条不在，全部移到 `HK-KI`，记录两个计数各加一，只有这 9 行的地区与 `updated_at` 变，另一条记录与另一个账号的 `HK-NKT` 不动，列表不再标记；再存一次全是 `0` 且不递增）；清空（`to: null`）；带城市清空（42 条都在登记于 `HK-NKT` 的 "Ha Kwai Chung" 上：前缀与城市都不再带地区，城市是照原写法的新行，旧行与它的 `legacy_id_map` 行删掉，写一条只含 id 的 `replace_delete_locations` 审计；再存一次什么都不写）；城市与邮编移到 `HK-KI`（带城市与邮编的、只带无城市邮编的、什么都不带的前缀各一条，城市与两个邮编都换到 `KI`）；其他记录（另外两条记录里用这个城市或无城市邮编的 4 条前缀一起搬，这三条记录各加一次，第四条记录与另一个账号的同名城市不动）；合并（目标里已有 "ha kwai chung" 与它名下的 "999077"、"TSING YI"：前缀改指已有的行，旧行删掉，不新建，`merged` 是 `["Ha Kwai Chung", "Tsing Yi", "999077 (Ha Kwai Chung)"]`）；已删记录还用着旧城市与邮编（活的前缀搬走，旧行与已删记录的前缀原样留着，不写审计）；城市名下没人用的邮编随城市一起搬，同一代码上不归这次搬的城市与邮编不动；工单 4 补上的：城市名下只被已删记录的前缀用着的邮编留在旧城市下，不复制、不计数（审计只记删掉的条目）；同号邮编合并时 `merged` 带城市（`["Kwai Chung", "999077", "999077 (Kwai Chung)"]`，结果句照此）；清空地区时与 `(HK, 无地区)` 下已有的同名城市、同号邮编合并；无城市的与大小写不同的邮编合并；只搬一个无城市邮编（旧邮编连同它的 `Zipcodes` `legacy_id_map` 行删掉，审计只有 `zipcodeIds`）；另一个连接锁住这条记录的前缀、在读与锁之间把它们改走时答复全是 `0`，前缀、城市、邮编不变，任何记录都不递增；注入的 `BEFORE UPDATE` 触发器跳过一条前缀时脱敏 `503`，全部不变，去掉触发器后同一次保存照常完成；完成之前的故障（另一条记录递增时撞上注入的 CHECK）脱敏 `503`，前缀、城市、邮编、每条记录的计数与审计都没变，去掉故障后同一次保存照常完成；作废的目标与作废的国家或地区（作废那句与 `reason`）；别国的、未知的与相同的目标、未知的 `from` 与国家（400，没有 `reason`）；检查之后恢复（409，自己那句）与从没作废的代码；他人的、已删的与未知的记录（404，与前缀列表的 404 逐字节相同，且先于代码判断）；字典应用持锁时排队、释放后照常移动；等锁超时（约 10 秒）脱敏的 `503` 且什么都不写；Origin、Cookie、受限会话、正文类型与大小；基础设施故障脱敏。每个拒绝的记录都带一条用城市与邮编的前缀和另一条用这个城市的记录，并核对所有者的全部前缀、城市、邮编、每条记录的两个计数、`legacy_id_map` 与审计都没变。`tests/postgres/pending-diff.test.ts` 核对验收：作废时发布过的记录（9 行打印空地区）移到 `HK-KI` 之后，Overview 的作废计数为 0、出现 draft，待发布块恰好 9 行 `−`（`HK,,,`）与 9 行 `+`（`HK,HK-KI,,`）；带城市与邮编的前缀移到 `HK-KI` 之后这条记录与另一条用同一城市的记录都打印 `HK,HK-KI,Ha Kwai Chung,999077`。`tests/client/retired-move.test.ts` 钉住分组（按代码去重、作废国家或地区不在其列）、每一行矩阵的结果句与各个拒绝的文案；工单 4 加上答复解析（读得懂的答复，包括部署前的标签页读到的旧写法；五种前后矛盾与坏字段都读不懂）、带城市的合并句（超过三项仍是 "A, B, C and 2 more"）与 `entriesMissing`、`keptEntries`。`tests/browser/retired-codes.cjs` 在 1280px 与 390px 下走过 Replace…：按钮与 Cancel、只有一个选择器且停在 `HK-NKT` 上、选了才能 Save；第一条前缀用着登记在 `HK-NKT` 的城市 Kwai Chung 与邮编 999077，替换成 Kwai Tsing (KI)、再从头清空，各一次移动全部 10 条连同城市与邮编（不在路由的那条也算；从数据库读回这 10 条存的地区，替换后是 `KI`、清空后为空，城市与邮编是目标里的新行，旧行没了），结果句列出前缀、城市与邮编，为 `ink-secondary`、标记的行都没了时焦点落在它上面，计数、那一行与所有标记消失，第一条前缀仍显示 Kwai Chung 与 999077，Locations 两张表各列一次、不带标记，Overview 的提示不再有作废那一项，替换之后待发布块打印 `HK,HK-KI,Kwai Chung,999077`。清空看不出待发布块的差别（作废的地区本来就打印成空），所以那一步只核对存的代码。Locations 两张表核对的是看得见的那几格：390px 下邮编表隐藏 Subdivision 列，地区接在国家或地区那一格里。工单 4 之后，同一脚本还在 1280px 下走过：另一个标签页先搬完之后，五个早已打开的标签页里 Save（"No prefix is on that subdivision any more. Nothing changed."）、搜索、排序、Load more（每页 20 行、网络倒序，第一条前缀在第二页；第一页上的 198.18.10.0/24 用同一个城市与邮编，Load more 之后仍显示画它时的名字，也就是旧条目留着）与 Refresh from registry（脚本直接答复页面自己的 `POST /api/manage/asns/{id}/prefix-sync`，给一个现成的结果，所以并没有真的刷新，也不问注册表；测的是刷新之后的那次列表读取）读回的第一条前缀都带着城市与邮编，从第一次画出来起就带着；Save 前 150ms 内敲下的搜索取代 Replace… 自己的读取（页面时钟暂停，Replace… 的读取扣住），落地时行与名字一起出现，那次搜索答 500 时行保持原样、列表说它自己的失败、结果句不变；搬完之后重读列表 500、重读城市 500、重读邮编 500、读回 `prefixes: [null]` 或重读中抛错，状态行都是结果句加列表没能重读那句，行保持原样，从不出现 "Couldn't tell"；POST 扣住时离开记录页，放行之后不再读城市、邮编或列表；390px 下长城市名连同它的邮编合并，结果句写出 `999077 (那个长名字)`，页面不横向滚动。`tests/postgres/fault-injection.test.ts` 核对审计元数据只在 `cityIds`、`zipcodeIds` 下接受列表，且只接受每一项都是小写 UUID 的稠密列表：不是列表（一个 id 字符串、类数组对象）、有空洞或 `undefined`、有非 id 项（`null`、数字、对象、不是 UUID 的字符串、大写或带空白的 id）都拒，报错 `Audit metadata key "<key>" must hold a list of ids.`，经 `authorizedWrite` 的写入整体回滚（修订与审计都不变）；其他键放列表照旧是 `may not hold a list.`。

`tests/postgres/prefix-locations.test.ts` 每次创建随机 schema，覆盖：位置正文的字段白名单与 `null`/省略语义、缺国家的 400（与 CHECK 对齐）、完整/部分/清空写入、替换后旧值消失且 `cidr`、`route_active`、`last_seen_at`、`created_at`、归属与生成列符合预期、他人城市与邮编的 404 逐字节相同且零写入、层级不匹配 400（国家/行政区/城市/邮编各自）、未知或他人的 ASN 与 Prefix 404 逐字节相同、软删 ASN 404、列表携带位置且双账号隔离、受限/撤销/版本变化/停用/软删/畸形 Cookie/匿名会话、Origin 缺失或不匹配、超大与错误类型正文、503 脱敏，以及所有响应的 `no-store`。

## 兼容边界

- 前缀的路由状态同步与零活跃确认见 [刷新一条 ASN 记录的 Prefix](prefix-sync.md)，Feed 发布与历史版本见 [点击生成与 60 秒期限](feed-generation.md)，平台管理员跨账号检视与代改见 [管理员用户目录与代改标注](admin-resources.md)。
- 本界面不直接在行内编辑或删除城市与邮编，城市与邮编管理仍在 [用户自建城市与邮编](user-locations.md)。
