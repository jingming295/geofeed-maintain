# 用户自建城市与邮编，以及公开国家/行政区字典

本切片交付 `/manage/locations` 页面、`/api/manage/cities`、`/api/manage/zipcodes`，以及公开只读字典 `/api/locations/countries`、`/api/locations/subdivisions`，锁定 FR14：用户自建的城市与邮编只属于创建者，所有者面永不把它们列进其他账号的选项中；能触及它们的主体只有两个——**所有者本人**，以及**在管理员面按审计代改的平台管理员**（见 [管理员用户目录与代改标注](admin-resources.md)）；国家与行政区是共享只读参考数据。

## 前置条件

- 按 [PostgreSQL 基础层](postgresql-foundation.md) 迁移数据库；`countries`、`subdivisions`、`cities`、`zipcodes` 的既有约束（owner 复合唯一键与外键、`subdivision_key`/`city_key` 生成列）沿用既有 schema。迁移 `0024` 加了两个去重唯一索引 `cities_name_unique`、`zipcodes_code_unique`（见下方「不重复」）；之后 `npm run pg:generate` 应无变化。
- **公开字典需要先播种，再同步一次**：`npm run locations:seed` 读取仓库内 `seed/locations.json`（250 个国家、3535 个行政区，geonames 快照），以 `ON CONFLICT DO NOTHING` 幂等写入，在未同步过的库上重复执行为 0 行；一旦 `location_dictionary_syncs` 已有同步记录，`locations:seed` 会拒绝再次运行，防止把快照里的非 ISO 代码按有效态插回。未播种时国家/行政区接口返回空列表，添加城市或邮编会因国家不存在返回 400。播种之后由平台管理员在 `/admin/dictionary` 把字典同步到 ISO 3166 的最新正式版（见 [字典跟随 ISO 3166](admin-dictionary.md)）：快照缺 SG、TW、IL、MC、PS、MG 等国家的全部地区代码，同步会补上 ISO 的顶级代码并把 25 个国家名改成 ISO 的写法；快照里还有 80 个地区代码 ISO 任何一层都不列出（如 `HK-NKT`），同步把它们标为作废。
- 运行时需要 `PG_DATABASE_URL` 与 `IDENTITY_ORIGIN`，与[用户自有 ASN 管理](user-asns.md)相同；种子命令与其他 PG 命令一样不加载根目录 `.env*`，只读显式环境变量。
- 管理接口必须携带 `full` 会话 Cookie `geofeed_pg_session`。`email_pending`、`password_verified`、已撤销、`auth_version` 变更、停用或软删账号都无法读写；公开字典始终无需会话。

## 规范化与层级规则

- **国家代码**：去首尾空白后必须是**两个 ASCII 字母**（先校验原始字符再转大写，`ß`、`ﬁ` 这类会展开成两个字母的 Unicode 字符被拒绝），且存在于 `countries`。`us`、`Us` 都写成 `US`；`USA`、`U`、`12`、空串返回 400。
- **行政区代码**：去空白、非空、**按原样存储**，大小写敏感。seed 使用 geonames admin1 代码（美国的 `CA`、`NY`，安道尔的 `07`），因此不强加 ISO-3166-2 连字符形式；`ca` 与 `CA` 是两个不同的代码，前者不存在即 400。同步新增的地区同样只存 `XX-` 之后的部分（`SG-01` 存为国家 `SG`、代码 `01`）；同步从不改代码、不删行，也不给已有地区改名。
- **作废的代码**：ISO 3166 任何一层都不再列出的国家与地区，同步只把字典行标为作废（`retired_at`），之后的正式版重新列出时恢复（见 [字典跟随 ISO 3166](admin-dictionary.md)）。已经用了它的前缀、城市、邮编保持原样，同步不改任何人选好的位置，也不用新代码替换它。所有者用记录页的 Replace… 把一条记录在某个作废地区上的前缀移走时，这些前缀用的私有城市与邮编一起搬（所有者 2026-12-09 的决定）：搬动的城市带上登记在它名下的全部邮编（没人用的也算；只被已删记录的前缀用着的邮编除外，它和那条前缀一起留在旧城市下，不复制，所有者 2026-12-10 的决定）；目标地区里已有同名城市（或同一城市下的同号邮编，按下文「不重复」的同一个键）时合并过去，否则在目标里新建一条，照原来的写法；所有者其他未删记录里用这些城市或邮编的前缀一起搬；旧的城市与邮编没人再用就删掉（连同 `legacy_id_map` 行，写一条只含 id 的 `replace_delete_locations` 审计），已删记录的前缀还用着时留着。只用作废代码、没有被搬的前缀用到的城市与邮编不动，仍标 retired，所有者可以自己删（见 [Prefix 位置标注](prefix-locations.md)）。生成 feed 时作废的地区写空、国家与城市名邮编照常，作废的国家或地区位置四列全空，城市名与邮编也不打印（见 [字典跟随 ISO 3166](admin-dictionary.md)）；用到它的记录随同步出现待发布改动，由所有者自己发布。
- **作废代码只能留，不能新选**（epic 10 故事 3）：两个公开字典仍列出作废的条目并带 `retired: true`，以便已存的代码还能叫出名字；城市、邮编与前缀的读取带 `subdivisionRetired`，页面在代码出现的地方标 "retired"。写入时服务端（`resolveLocation`）只在作废代码就是这一行已存的值时接受它：前缀可以保留它（例如只换城市），新建的城市与邮编没有已存的值，所以不能用作废的国家或地区，也不能用作废的地区——即使所选城市是作废之前建的；Replace… 新建的城市与邮编同样只写在校验过的目标里（有效地区或不带地区）。拒绝是 `400 invalid_request`，文案是自己的一句 "That country or region or subdivision is retired: ISO 3166 no longer lists it. Reload and choose a current one."，不写任何行。未知代码仍是层级那句 400。新建城市与邮编不改变任何 feed 行，因此不拿字典锁；所有改变前缀位置的写入（所有者标注、Replace…、管理员代改等）都在写事务内持有共享字典锁（`src/infra/db/dictionary-lock.ts`），与字典应用排他锁串行。
- **城市名与邮编**：先规范化，再查非空与最长 120 字符（2026-11-22）。规范化（`normalizeLocationText`）先去掉不可见字符（2026-11-25：Unicode `Default_Ignorable_Code_Point`，如零宽空格 U+200B、软连字符 U+00AD、U+2060、BOM U+FEFF、双向控制符、变体选择符；连接符 ZWJ/ZWNJ（U+200D/U+200C）在可见字符之间是拼写的一部分，留在名字里，在首尾或紧挨空白时去掉），再做 Unicode NFC（不做 NFKC，全角字符照输入存）、把每一段空白（Unicode 空白，含全角空格、不换行空格、制表符）折成一个 ASCII 空格、去掉首尾空白；只有空白或不可见字符（连接符也算）的值规范化后为空，返回 400，长度按规范化后的文本算。存的就是规范化后的写法，所以零宽空格、分解形式的重音（NFD）或多出来的内部空格不会变成第二条看起来一样的条目，feed 也不会打印奇怪的空格。所有新建城市或邮编的写入都走它：应用的添加和旧库导入（`parseCityInput`/`parseZipcodeInput`）。大小写不动，大小写交给唯一索引忽略。没有迁移，也没有 CHECK 约束（Node 与 PostgreSQL 的 Unicode 版本可能不同）；写这条时线上 1 个城市、0 个邮编，规范化都不会改变它们。数据库列本身不设长度上限，长度守卫只是为了挡住异常输入。
- **层级**：行政区必须属于所选国家；邮编引用的城市必须是本人城市，且该城市存储的国家/行政区与提交值完全一致。不匹配返回 400，且不写入任何行。
- 邮编只需要国家；行政区与城市都是可选的。可选组合为「国家」「国家 + 行政区」「国家 + 行政区 + 城市」——提供城市时其国家/行政区必须与提交值完全一致，所以「国家 + 城市」省略行政区只在城市本身没有行政区时成立（这也是页面按已选行政区过滤城市列表的原因）。
- **不重复**（所有者 2026-11-21 的决定）：一个账号在同一处只能有一个同名城市、一个同号邮编，忽略大小写（名称与号码已先规范化，见上一条）。城市按 (账号, 国家或地区, 行政区, `lower(name)`) 唯一，邮编按 (账号, 国家或地区, 行政区, 城市, `lower(code)`) 唯一；没有行政区或没有城市也算一处（`subdivision_key`/`city_key`）。存着 "Hong Kong" 时 "hong kong" 被拒，存着 "SW1A 1AA" 时 "sw1a 1aa" 被拒；换一个行政区或城市、或者另一个账号，就是另一条。由数据库决定：插入撞上唯一索引，违反就是 409，没有先查再插。

## 接口

### `GET /api/locations/countries`

- 公开、无需 Cookie、无 `Origin` 要求；只读，不存在任何国家写接口。
- 成功：`200 {"code":0,"message":"Countries","data":{"countries":[{"code","name","retired"}]}}`，按 `code` 升序。作废的国家或地区仍在列表里，`retired` 为 `true`（故事 3）。

### `GET /api/locations/subdivisions?country=XX`

- 公开、无需 Cookie；`country` 必填，只能出现一次，国家代码按上面的规则规范化（`?country=us` 等价于 `US`）。
- 成功：`200 {"code":0,"message":"Subdivisions","data":{"subdivisions":[{"code","name","retired"}]}}`，按 `code` 升序。作废的地区同样仍在，`retired` 为 `true`；作废国家名下的地区各自带自己的状态。
- 未知国家返回 `200` 与空数组，不是 404：字典本身公开，未知代码与「该国没有行政区」无法也不需要区分。缺少 `country`、重复参数或任何其他查询参数返回 400。
- 两个公开字典都是 `no-store`：管理员应用一次同步之后，选择器下一次读取就列出新代码（例如 `?country=SG` 出现 `01`–`05`），不需要失效任何缓存。
- 两个字典保留每一个条目，作废的也在，所以任何已存的代码都能叫出名字；选择器按 `retired` 只列有效代码，再加上表单里已存、仍选中的那个作废值（见下文「页面」与 [Prefix 位置标注](prefix-locations.md)）。

### `GET /api/manage/cities`

- 不要求 `Origin`；Cookie 是唯一身份来源。Cookie 存在性先于任何参数解析，匿名调用返回 401。
- 只返回当前账号的城市，按 `(name, id)` 稳定排序。
- 成功：`200 {"code":0,"message":"Your cities","data":{"cities":[{"id","name","countryCode","subdivisionCode","subdivisionRetired"}]}}`，`subdivisionCode` 未填时为 `null`。`subdivisionRetired` 说明存着的地区已被同步作废（没有地区时为 `false`）；国家或地区的状态从公开国家列表读。

### `POST /api/manage/cities`

- 写路径顺序：先要求 `Origin` 与 `IDENTITY_ORIGIN` **精确**一致（缺失或不一致为 `403 origin_not_allowed`，不写入），再检查 Cookie（缺失为 `401`），最后解析正文。
- `Content-Type` 必须是 `application/json`；正文上限 8 KiB（声明或实际超限均为 `413`）。
- 正文只接受 `name`、`countryCode`、可选 `subdivisionCode`。缺失、多余字段（如 `userId`、`id`）或类型不符返回 400；显式传 `subdivisionCode: null` 或空串同样是 400，省略该字段才表示「不分行政区」。
- 国家或地区、地区任一已作废时返回 `400 {"code":"invalid_request","reason":"retired_code","message":"<上面那句作废文案>"}`，不写入：新城市没有已存的值可以保留。只有这一种拒绝带 `reason`，页面按它而不是按文案选句子。
- 成功：`201 {"code":0,"message":"City added.","data":{"city":{"id","name","countryCode","subdivisionCode","subdivisionRetired"}}}`（新城市的 `subdivisionRetired` 总是 `false`）。
- 同一处已有同名城市（规范化后忽略大小写）时返回 `409 {"code":"duplicate_city","message":"That city is already in your list as “Hong Kong”. Nothing changed.","existing":"Hong Kong"}`，不写入。`existing` 是撞上的那一条**存着的**写法（2026-11-22）：大小写被忽略，所以它可能和提交的不一样。只认 `cities_name_unique` 的唯一违反；其他 `23505` 照旧是脱敏的 503。两个相同的添加同时到达时，恰好一个 201、一个 409。

### `GET /api/manage/zipcodes?cityId=<uuid>`

- 不要求 `Origin`；Cookie 是唯一身份来源。按 `(code, id)` 稳定排序。
- `cityId` 可选，只能把结果收窄到本人的某个城市；传入他人或未知的城市 ID 返回 `200` 与空数组，不构成归属预言。格式不合法、重复参数或任何其他查询参数返回 400。
- 成功：`200 {"code":0,"message":"Your zipcodes","data":{"zipcodes":[{"id","code","countryCode","subdivisionCode","subdivisionRetired","cityId"}]}}`，`subdivisionRetired` 与城市相同。

### `POST /api/manage/zipcodes`

- 与城市写路径相同的顺序与限制。
- 正文只接受 `code`、`countryCode`、可选 `subdivisionCode`、可选 `cityId`（严格小写 UUID）。多余字段返回 400。
- 与城市相同，作废的国家或地区、地区一律 `400`，带 `reason: "retired_code"` 与作废文案，所选城市是作废之前建的也一样。
- 成功：`201 {"code":0,"message":"Zipcode added.","data":{"zipcode":{"id","code","countryCode","subdivisionCode","subdivisionRetired","cityId"}}}`；存储的国家/行政区与所选城市一致。
- 未知或属于他人的 `cityId` 返回 `404 not_found`，两者响应逐字节相同，不写入任何行，也不泄露城市的归属或是否存在。
- 同一处（国家或地区、行政区、城市都相同）已有同号邮编（规范化后忽略大小写）时返回 `409 {"code":"duplicate_zipcode","message":"That zipcode is already in your list as “ab1 2cd”. Nothing changed.","existing":"ab1 2cd"}`，不写入；规则与城市相同，看的是 `zipcodes_code_unique`。

### `POST /api/manage/cities/[id]/delete`、`POST /api/manage/zipcodes/[id]/delete`

- 硬删除本人的一条城市或邮编，无恢复、撤销或宽限期；只有所有者能删，管理员不代删。
- 校验顺序：`Origin` 精确匹配 → Cookie → 正文 → 路径。正文必须是 `application/json` 的空对象 `{}`，上限 8 KiB；路径 id 必须是严格小写 UUID，否则 400。归属只来自会话，请求里没有可指定账号的字段。
- 成功：`200 {"code":0,"message":"City deleted.","data":{"cityId"}}`，邮编为 `{"code":0,"message":"Zipcode deleted.","data":{"zipcodeId"}}`。条目与它的 `legacy_id_map` 行在同一事务内删除，并恰好写一条审计（`hard_delete_city`/`hard_delete_zipcode`），元数据只含 `cityId`/`zipcodeId`，不含名称或邮编值。
- 未知、属于他人或已删除的 id 返回同一个 `404 not_found`，零写入零审计。
- 仍被引用时返回 `409 conflict`，文案带引用数量，零写入零审计：城市统计 prefix 与邮编，邮编统计 prefix。引用绝不会被清空，因为那会静默改变下一次发布的内容。统计包含账号下所有 prefix 行，也包括已软删 ASN 下的行，因为外键同样约束它们；这些行所有者看不到也改不了，所以此时文案会单独说明数量并让用户联系管理员。
- 已发布的版本文件与公开链接不受影响。
- 并发：删除先对条目行加 `FOR UPDATE`，它与 `resolveLocation` 的 `FOR SHARE`、外键的 `FOR KEY SHARE` 互斥。设置位置的事务先提交，删除就会统计到它并返回 409；删除先提交，对方查不到条目并返回 404。两边都不会留下悬空引用，也不会把外键错误变成 503。

### 状态码

| 状态                     | 场景                                                                                                                                                                                                                                                                       |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 200                      | 字典或本人列表成功；城市/邮编删除成功                                                                                                                                                                                                                                      |
| 201                      | 城市/邮编添加成功                                                                                                                                                                                                                                                          |
| 400                      | 已认证后：非 JSON、字段非法/多余、国家代码非法或不存在、行政区不属于该国家、城市与所填国家/行政区不一致、坏查询参数、删除的正文不是 `{}`、删除的路径 id 非法；新建条目用了作废的国家或地区、地区（正文带 `reason: "retired_code"` 与一句作废文案；其他 400 没有 `reason`） |
| 401                      | 无 Cookie、Cookie 无效、会话已撤销、`auth_version` 变化、账号停用/软删（写路径在 Origin 通过后才检查 Cookie）                                                                                                                                                              |
| 403 `origin_not_allowed` | `Origin` 缺失或不匹配（与权限 403 用不同 `code` 区分）                                                                                                                                                                                                                     |
| 403 `forbidden`          | 会话目的不足以进行私有读写                                                                                                                                                                                                                                                 |
| 404 `not_found`          | `cityId` 或被删除的 id 未知、属于他人（不可区分）                                                                                                                                                                                                                          |
| 409 `conflict`           | 被删除的条目仍被 prefix 或邮编引用，文案带引用数量                                                                                                                                                                                                                         |
| 409 `duplicate_city`     | 添加的城市在同一处已有同名的一条（规范化后忽略大小写），零写入；`existing` 是那一条存着的写法                                                                                                                                                                              |
| 409 `duplicate_zipcode`  | 添加的邮编在同一处已有同号的一条（规范化后忽略大小写），零写入；`existing` 是那一条存着的写法                                                                                                                                                                              |
| 413                      | 已认证后：正文超过 8 KiB                                                                                                                                                                                                                                                   |
| 503                      | 配置缺失、数据库不可用等基础设施故障；响应脱敏，不含 SQL 或凭据                                                                                                                                                                                                            |

本切片的所有响应（含错误、含公开字典）都带 `Cache-Control: no-store`。

## 归属与授权规则

- 归属只来自会话 token：写入经 `authorizedWrite`、读取经 `authorizedRead`，两者在同一事务内以 token 解析账号与会话，并在提交前复核账号状态、`auth_version` 与数据库时间。请求体与查询串中不存在可指定其他账号的字段。
- 字典只有两个主体：**所有者本人**读写自己的条目；**平台管理员**在 `/api/admin/users/[userId]/resources` 里检视目标账号的字典，并只能以目标账号的条目代改位置，每次代改与一条审计同行提交（见 [管理员用户目录与代改标注](admin-resources.md)）。所有者面（本页与 `/api/manage/*`）永不把他人条目列为可选项。
- 邮编解析城市时使用 `(user_id = 当前账号, id = cityId)` 并加 `FOR SHARE`：他人的城市查不到，直接返回 404；owner 复合外键（`zipcodes_city_fk`）是应用层拒绝之外的第二道锁。`cities`/`zipcodes` 目前没有软删除列，因此这里没有 ASN 那样的 `deleted_at IS NULL` 条件。
- 层级在写入前由应用校验，而不是等数据库抛 `23503`：外键错误会被统一脱敏成 503，而验收要求的是 400/404。
- 公开字典通过连接池直接读取，不带会话：它们是没有用户行的参考数据，要求会话会让「任意用户读取」不成立；owner 数据永不经过这条路径。
- 公开字典（国家与行政区）不可由用户编辑或删除；只有平台管理员能把它同步到 ISO 3166 的正式版（新增国家与顶级地区、给国家改名、把 ISO 不再列出的代码标为作废或在重新列出时恢复，从不删除，见 [字典跟随 ISO 3166](admin-dictionary.md)）。个人字典不提供编辑（Replace… 搬城市与邮编是新建或合并再删旧的，不是编辑接口），也不提供分页——规模自限，列表固定排序后一次性返回。管理员面的跨用户读取与代改属于 [管理员用户目录与代改标注](admin-resources.md)，不在本切片的接口内。
- 重复由唯一索引拒绝，不在应用层先查（先查再插是 TOCTOU，并发时挡不住）：`addCity`/`addZipcode` 把插入撞上 `cities_name_unique`/`zipcodes_code_unique` 的 `23505` 换成 `duplicate_city`/`duplicate_zipcode`，其他唯一违反原样抛出。插入包在 `SAVEPOINT` 里：撞上预期的违反时回滚到保存点，再按索引自己的列（`lower(...) = lower($n)`）读出那一条存着的写法，放进 409 的 `existing`；READ COMMITTED 下这次读看得到违反等待的那一行，万一读不到或这次读出错，409 照发，只是不带 `existing`，事务照常回滚。页面也不做重复检查，只显示服务端的 409。
- 迁移 `0024` 建索引之前先数一遍会被拒的重复组，有就 `RAISE EXCEPTION`（"Duplicate locations: N city group(s) and M zipcode group(s) are identical ignoring case. Merge them by hand, then migrate again."，`npm run pg:migrate` 原样打印成 "Migration refused: …"；只有以 `migrationRefusalPrefixes` 里已审过的前缀开头的 P0001 才原样打印，其余 P0001 照旧是脱敏文案，以后新增的拒绝式迁移要把自己的前缀加进去），一个索引都不建，部署停在迁移这一步、线上不动；重复由人工合并后再迁移。写这条迁移时生产只有 1 个城市、0 个邮编，没有重复。部署期间旧版本照常读写，只是它添加相同条目时得到的是通用 503。
- 旧库导入（`npm run migration:import`）先用同一个 `normalizeLocationText` 规范化旧名称与旧号码，再把同一账号下忽略大小写相同的旧城市、旧邮编映射到同一行（`ON CONFLICT … DO NOTHING` 再按同一键读回），两个旧 id 的 `legacy_id_map` 都指向它，先导入的写法胜出，导入不会因旧数据里的重复失败；报告的 `created` 只数真正插入的行。复核时城市名与邮编同样先规范化、再忽略大小写比较，所以用另一种写法标注的前缀不算差异。
- 城市与邮编没有修改接口；可以添加、查看，以及由所有者硬删除未被引用的条目。

## 页面

`/manage/locations` 由服务端 `requirePageIdentity("private_read")` 门禁，未通过时重定向到 `/identity/login`；页面判断只是入口检查，实际读写仍由接口在授权事务内复核。国家、城市与邮编列表由服务端随页面带来，读取失败时才由客户端拉取，所以页面不会先显示 0 再改写。客户端组件提供「选择国家 → 行政区 → 城市」的级联表单：

- 城市表单：国家（必选）、行政区（可选，随国家加载）、城市名。
- 邮编表单：国家（必选）、行政区（可选）、本人城市（可选，只列出与所选国家/行政区一致的本人城市）、邮编。
- 两个表单的国家或地区与行政区选择器只列有效代码（故事 3）：新条目没有已存的值，作废的一个都不出现。过期标签页里选到刚被作废的代码时，提交得到作废那句文案（浮在表格上方，390px 下不超过两行），不写入。
- 两个表格分别列出本人城市与邮编，列宽固定（`DESIGN.md`「Components · Data table」）；作废的代码原地标出：Subdivision 列写 `NKT retired`（邮编表宽不足 27rem 时没有 Subdivision 列，地区接在国家或地区后面：`Hong Kong · NKT retired`），Country or region 列在作废的名字后同样标 "retired"（`ink-secondary` 12px，见 `DESIGN.md`「Components · Retired mark」）。状态文案区分 400 层级/输入错误、作废代码、409 已在列表里（"That city is already in your list as “Hong Kong”. Nothing changed." / "That zipcode is already in your list as “ab1 2cd”. Nothing changed."，按 `code` 选句，`existing` 只是填进句子的数据；没有它、或它不是不超过 120 字符的非空字符串（例如更早的服务端）时是原来那句 "That city is already in your list. Nothing changed." / "That zipcode is already in your list. Nothing changed."；与其他拒绝一样浮在表格上方的间隙里，列表不变）、404、401/403 登录失效与 503 不可用。
- 每行有可用键盘到达的 Delete，确认弹窗说明不可恢复。页面服务端读取时已带上每个条目的 prefix 引用数（`locations.usage`，只是提示，删除时仍在锁内重新统计），所以仍被使用的条目一打开弹窗就说明原因，删除按钮变灰，不发请求。成功后该行从列表和选择框消失，标题计数更新，无需刷新；失败时该行保留，弹窗显示服务端文案（如引用数量）。
- 左侧导航的「Locations」提供前往 `/manage/locations` 的入口。

## 验证

```bash
PG_TEST_DATABASE_URL=postgresql://USER:PASSWORD@127.0.0.1:55432/geofeed_test_local npm run test:pg
```

`tests/postgres/locations.test.ts` 每次创建随机 schema，只播种测试需要的国家/行政区，覆盖：域解析语料库（国家规范化、行政区逐字存储、城市/邮编字段白名单与长度上限、列表过滤参数）、匿名读取公开字典（排序、形状、未知国家空列表、坏查询参数、无公开写接口）、城市归属与跨账号列表隔离、错误层级/未知国家/未知行政区 400 且零写入、本人城市与所填国家/行政区一致时邮编落库、只有国家或只有行政区的邮编、同号邮编在另一处照常 201、他人城市与未知 UUID 的 404 响应逐字节相同且零写入、`cityId` 过滤只返回本人行、受限/撤销/版本变化/停用/软删会话、Origin 缺失或不匹配、超大与错误类型正文、503 脱敏、所有响应 `no-store`，以及完整字典种子二次执行为 0 行且计数不变。

同一文件的故事 3 用例：作废的国家与地区仍在两个公开字典里并带 `retired`、本人城市与邮编列表带 `subdivisionRetired`、新建城市与邮编用作废的国家或地区或地区（包括作废之前建的城市）一律 400、带 `reason: "retired_code"` 且文案是作废那句、零写入，未知代码仍是层级那句且没有 `reason`，有效代码照常 201。`tests/client/location-view.test.ts` 覆盖选择器的选项与列表标记规则，以及页面只按 `reason` 显示作废那句；浏览器脚本 `tests/browser/retired-codes.cjs`（生产构建、隔离 schema）在 1280px、开着侧栏的 1024px 与 390px 下走过表格标记、只列有效代码的表单与过期标签页的拒绝。

同一文件的不重复用例：同一处的同名城市（忽略大小写与首尾空白，包括两边都没有行政区）与同号邮编（包括两边都没有城市）返回各自的 409 与文案、零写入、已存的写法不变；换行政区、换国家或地区、换城市或换账号照常 201；两个相同的添加并发时恰好一个 201、一个 409，输的那个的 `existing` 是赢的那条；规范化用例（2026-11-22）：NFD 的 "Montréal" 撞上 NFC 那条、409 带 `existing`，内部多空格与全角空格折成一个，只有空白为 400，长度按规范化后算，邮编 "AB1 2CD" 撞上 "ab1 2cd"；不可见字符用例（2026-11-25）：带零宽空格、软连字符、BOM 或双向控制符的 "Hong Kong" 撞上已存的那条，只有不可见字符为 400，名字里的 ZWNJ 保留；读已存写法出错时仍是不带 `existing` 的 409；迁移 `0024` 遇到已有的重复时拒绝、说出两表的组数、不建索引，人工合并后再跑通过且行不变。`tests/postgres/migration-import.test.ts` 覆盖导入把忽略大小写相同的旧城市与旧邮编落成一行、旧 id 都映射到它、重跑不增不报差异，以及只差规范化的旧写法（"Kowloon " 与 "kowloon"、NFD 加双空格与 NFC）同样落成一行；`tests/client/location-view.test.ts` 覆盖 `normalizeLocationText` 与页面按 `code` 显示两句 409 文案，带与不带 `existing`。

`tests/postgres/location-delete.test.ts` 覆盖删除：成功删除与 `legacy_id_map` 清理、审计只含 id、他人/未知/重复 id 的同一 404、非法 id、Origin/Cookie/受限会话/正文的校验与顺序、被引用时带数量的 409 且零写入、已发布版本不变，以及删除与设置 prefix 位置的并发。

## 兼容边界

- 个人城市与邮编字典始终隔离在各自账号下，不引入无主的全局城市或跨账号共享条目。
- Prefix 位置标注、Feed 发布与管理员代改分别见 [Prefix 位置标注](prefix-locations.md)、[点击生成与 60 秒期限](feed-generation.md) 与 [管理员用户目录与代改标注](admin-resources.md)。
