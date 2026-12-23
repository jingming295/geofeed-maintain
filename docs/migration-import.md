# 旧库迁移导入

`npm run migration:import` 把[预检](migration-preflight.md)看过的那份只读副本真正导入 PostgreSQL（FR21 / FR23 / Story 6.2），连同旧系统**已经发布过的 Feed** 一起导入（FR22 / Story 6.3）。它只读副本、只写目标库，一个旧账号一个事务，绝不覆盖或合并目标库里已有的账号。

第一次运行之后，同一份副本再跑一次是**对账**而不是跳过：已经导入过的账号会被重新读取，冻结之后才出现的 AS 记录、Prefix 与已发布文件被补上，目标库里已经有且完全一致的行被认领（只写映射行，不复制），不一致的行记进 `differences` 并**原样保留**。同一份没有变化过的副本第二次运行仍然零新增、零差异。切流前的最终增量导入与门禁见 [`cutover.md`](cutover.md)。

## 前置条件

1. 目标库已经跑过显式迁移（`npm run pg:migrate`），并且公开字典已播种（`npm run locations:seed`）。
2. 已经用同一份副本跑过 `npm run migration:preflight`，并看过报告。导入不会重新征询你的决定：预检能报出来的冲突一律跳过并写进本次报告。
3. `DATA_DIR` 指向旧系统**正在发布**的那棵 `geofeed/` 树（或把那份文件按同样布局拷到 `DATA_DIR/geofeed/` 下）；`FEED_STORAGE_DIR` 是新版本的落点，默认 `<DATA_DIR>/feeds`，生产应与 `DATA_DIR/geofeed` 分开。目录不存在不会让运行失败：没有文件的记录报 `missing`，仍然写入别名。

目标库缺表 → 直接失败（提示 `npm run pg:migrate`）；`countries`/`subdivisions` 为空 → 在**任何写入之前**失败（提示 `npm run locations:seed`）。这是刻意的：字典为空时每个带标注的 Prefix 都会被拒绝，导入会“成功”得毫无意义。

## 命令

```bash
# 报告只打印到标准输出
LEGACY_SQLITE_PATH=/srv/backup/db-pre-next.sqlite \
  PG_DATABASE_URL='postgresql://…' \
  npm run migration:import

# 同时落盘（目录必须已存在；脚本不创建任何目录）
LEGACY_SQLITE_PATH=/srv/backup/db-pre-next.sqlite \
  PG_DATABASE_URL='postgresql://…' \
  MIGRATION_REPORT_PATH=/srv/backup/import.json \
  npm run migration:import > /dev/null
```

副本路径与预检完全同一套规则（`LEGACY_SQLITE_PATH` → `DATABASE_PATH` → `<DATA_DIR>/database/database.sqlite`），因为两个命令用的是同一个函数。`PG_DATABASE_URL` 必填，缺失时只输出变量名、不输出连接串。`MIGRATION_REPORT_PATH` 与副本是同一个文件（含符号链接、硬链接）时不会写报告文件：与预检不同，这时导入**已经执行并提交**，所以报告仍然打印到 stdout，只有退出码非 0（见下方退出码表）。运行前的阻断只有五种——副本读不了、连接不可用、目标缺表、字典为空、另一个导入正在运行——都发生在第一行写入之前。

## 它写入什么

| 目标表                | 每行来自                                              | 关键取值                                                                                                                                                                                                                                                                                          |
| --------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `users`               | 每个可导入的旧账号                                    | 邮箱规范化；`email_verified_at` 非空且 `verification_source = 'migration'`；`role = 'user'`；无 MFA/Passkey/会话                                                                                                                                                                                  |
| `user_asns`           | 该账号的可导入 AS 记录                                | AS 号按目标 `bigint` 范围校验；`revision = 1`，公开 ID 由数据库生成                                                                                                                                                                                                                               |
| `cities`/`zipcodes`   | 被该账号 Prefix 引用到的旧字典行（每个账号各自一份）  | 国家/行政区由旧字典解析；城市名、邮编按目录域校验；**绝不复用别的账号的那一份**；城市名与邮编先按 `normalizeLocationText` 规范化（去掉不可见字符、NFC、空白折成一个空格、去首尾），同一账号下规范化后忽略大小写相同的旧城市、旧邮编（同一处）落成一行，旧 id 都映射到它，先导入的写法胜出，`created` 只数插入的行 |
| `prefixes`            | 该账号的可导入 Prefix                                 | CIDR 交给 `cidr` 列规范化，路由状态默认活跃，`last_seen_at` 为空；位置四列要么全空、要么与私有字典一致                                                                                                                                                                                            |
| `feed_versions`       | `<DATA_DIR>/geofeed/<asn>/geofeed.csv` 的**原始字节** | 一条 `successful` 版本，`version = 1`，`content_sha256` 与 `byte_size` 就是那份文件；随后成为该记录的指针                                                                                                                                                                                         |
| `legacy_feed_aliases` | 每个导入的号一行（同号只有先写下的记录拿到）          | `as_number` 主键 + `user_asn_id`（本次创建的记录）+ `run_id`；写入后不再改变，旧数字地址从此固定指向这条记录                                                                                                                                                                                      |
| `migration_runs`      | 每次运行一行                                          | 副本 SHA-256、`running`/`succeeded`/`failed`、计数、开始与结束时间                                                                                                                                                                                                                                |
| `legacy_id_map`       | 本次创建的每一个实体一行                              | `(legacy_table, legacy_id, user_id)` 唯一，`target_id` 来自本次 `INSERT … RETURNING`（`Feeds` 行以旧记录 id 为键、指向该版本）；唯一的例外是规范化后忽略大小写相同的旧城市、旧邮编，它们落成同一行，后来者的 `target_id` 来自插入让开后的那次 `SELECT`，几条映射行指向同一目标                    |

凭据按副本里的哈希原样保存并标注方案：64 位十六进制是 `legacy_double_sha256`，`$argon2id$` 开头是 `argon2id_sha256`（旧后端写的是 `Argon2(sha256(明文))`，正是这个方案的校验方式；标成 `argon2id` 会让这些密码第一次登录就失败）。两种哈希都不重算、不升级；密码升级留给下一次成功登录。其它形状记为 `unknown`，该账号被跳过并报 `credential`。

旧库里 `is_active = 0` 的账号导入为 `status = 'disabled'`，**连同它的 AS 记录与 Prefix 一起导入**：数据保留、账号不能登录，也不会因为一次导入把一次撤权撤销掉（预检仍会把它的 Prefix 报成 `user_inactive`，那只是提示所有者暂时不能登录）。导入的账号永远不会是 `platform_admin`，也永远没有第二因素——首次登录仍然必须完成 MFA。

## 它导入哪些 Feed

旧系统把每个 AS 号发布成 `<DATA_DIR>/geofeed/<asn>/geofeed.csv`（`DATA_DIR` 与副本路径同源；`FEED_STORAGE_DIR` 是新版本的落点，默认 `<DATA_DIR>/feeds`），所以 Feed 不是副本里的行，而是文件系统里的一份文件。导入在每个账号的 Prefix 之后逐个处理该账号的每一条已导入记录：

- **文件存在且非空** → 原始字节写成一条 `successful` 版本（`content_sha256`、`byte_size`、`line_count` 都描述这份字节），在同一事务里把该记录的指针指向它，保留规则（当前 + 最新 4 个）照常执行。字节不重排、不补换行、不改编码。
- **文件不存在** → 不写版本，报告 `missing`；**文件为空或读不了** → 不写版本，报告 `invalid`。两种情况**仍然写入别名**：这个号从此属于迁移记录，旧地址返回旧读取器的固定 `404`，而不是继续提供一份空文件或一份没人能保证的文件。
- **同一个号被两条旧记录认领**（不同账号也可能）→ 两条记录都会尝试，但号是唯一的：只有**先写下的那条**能拿到 `legacy_feed_aliases`，另一条报 `conflict` 且不写版本。账号与其记录按旧 id 顺序重放，所以通常是旧 id 较小的那条拿到；关键是**先真正导入的那条**赢，因此低级记录所属的账号在目标库里已存在（`exists`）而被跳过时，另一个认领者照样能写下别名，号不会因此继续读旧文件。地址永远不会跟着后来出现的同号记录走（FR22）。
- **一个文件一个单元**：版本、指针、保留、映射行与别名在一个 SAVEPOINT 里一起提交；某个文件失败只报它自己（`failed`），账号与它的其他 Feed 照常落地。已经写出的版本文件会随回滚被删除，不留孤儿目录。
- **对账时按摘要比较**：号码已有别名、且别名就指向这条记录时，先把文件摘要与指针版本的 `content_sha256` 比较——相同就什么都不做（`unchanged`），不同就写成一条新的 `successful` 版本并移动指针（`republished`），别名不动；文件不见了而目标仍在提供版本，记一条 `missing_feed` 差异。别名指向别的记录时仍报 `conflict`（号码的固定归属不因后续运行改变）。

旧文件始终留在原地：导入既不移动也不删除它，只是从此以后该号的数字地址由记录的指针回答（见 [公开 Feed](public-feed.md#迁移后的数字地址别名优先)）。迁移账号之后自己再发布的版本会立刻出现在旧地址上；导入不会替它发布任何新内容。

## 它拒绝做的事

- **不写副本。** 与预检同一个只读读取器（`node:sqlite` 的只读连接 + 只有 `SELECT`）；运行前后副本及其 `-wal`/`-journal` 的字节与 mtime 不变。
- **不重写 Feed。** 发布的是文件里已有的字节，不重新生成、不重新格式化、不合成 CSV，也不删除或移动旧文件；没有文件就什么都不发布（只写别名）。
- **不覆盖、不合并。** 目标库里已有同邮箱账号时跳过该旧账号并报 `exists`，那行的任何列都不改；它名下的 AS 记录与 Prefix 也逐条报 `orphan`，不会悄悄消失。**对账只做加法与关联**：补上缺少的行、给已经匹配上的目标行写映射、把不同意的行记成差异；账号状态、标注、版本指针与记录本身都不会被旧库的值改写。同一邮箱在副本里出现多个账号时整组跳过并报 `conflict`，不挑赢家。已经被更早一次运行写下的别名永远不会被后来的同号记录夺走。
- **不导入退役数据。** 软删或停用的旧 AS 记录与 Prefix 不导入，只计数（`counts.retired`）。挂在退役记录、缺失记录、已跳过账号下的 Prefix 报 `orphan`。
- **不复活已退役的号。** 目标库里 `retired_as_numbers` 有的 AS 号（owner 在新系统上硬删除过最后一条记录）是终态：导入不会为它建记录、建别名或发布版本，改报 `ASNs:<旧 id>:retired`，它名下的 Prefix 报 `orphan`，文件也不读。墓碑比迁移更强——否则重跑一次旧数据导入就会把用户刚删掉的号带回旧数字地址。导入既不写也不删墓碑。
- **不发明标注。** 位置四列原样搬运；层级不一致、引用了缺失/软删字典行、CIDR 不合法、AS 号超出范围的一律跳过并报 `invalid`，不会为了“能导入”而改名、换层或丢弃标注。目标字典里已被 ISO 3166 同步作废的国家或地区、地区（epic 10 故事 3）不算不合法：旧标注就是这一行存着的值，首次导入与对账新增的 Prefix 都原样带过来、不报 `skipped`，之后由所有者在页面上改选。
- **不共享私有字典。** 旧字典是全局的，目标字典是按账号的：同一旧城市被两个账号引用就是两行、两条映射，不做“公共城市”。
- **不并发。** 一次运行在库级 advisory lock 下进行（键含数据库与 schema）；第二个并发运行在写入任何行之前就被拒绝。

## 一个账号一个事务

每个旧账号在**一个**事务里完成：账号 → 它的 AS 记录 → 它引用的私有城市/邮编 → 它的 Prefix → 它的 Feed → 映射行。任何一步失败，这个账号整组回滚并按 `failed` 记录，其它账号照常导入。

单个 Prefix 另有 SAVEPOINT：被拒绝的 Prefix 连同它刚刚创建、随后被回滚的字典副本一起丢弃，所以账号里不会留下“没人引用的城市”。计数也跟随提交结果：被回滚的副本不会出现在 `counts.created` 里。

单个 Feed 也有自己的 SAVEPOINT：版本行、指针、保留标记、映射行与别名一起回滚，写出的版本文件同时删除。**这条失败只记在该 Feed 上**（`Feeds:<旧记录 id>:failed`），账号本身、它的其他记录与其他 Feed 都已经落地，所以本次运行的 `state` 是 `failed`，但数据不会因为一个文件而整组消失。

重复执行时，账号通过 `Users` 映射行被认出并**重新对账**：已在映射里的记录、Prefix 与 Feed 计入 `counts.existing`；目标库里已有同一 `(账号, 号码)` 记录或同一 `(记录, 规范 CIDR)` Prefix 但没有映射行的，认领它（写映射行）并计入 `counts.adopted`；两边都不存在的才新建，计入 `counts.created`。所以“已经导入的账号”永远是一个整体，不存在“导入了半个账号”需要第二次运行去补，也不会出现同一个号码或同一条 Prefix 的第二个副本。

**第一轮失败的 Feed 会在下一轮重新读取**：它随账号一起回滚、没有留下别名，下一轮会像第一次那样尝试它；如果它当时写下了别名但文件为空/缺失，下一轮会以 `missing`/`invalid` 重新报告，而不会产生第六条版本。

## 报告形状

```json
{
  "schemaVersion": 4,
  "source": {
    "path": "/srv/backup/db-pre-next.sqlite",
    "sha256": "…副本及其数据旁文件的 SHA-256…",
    "sidecars": ["-wal"]
  },
  "runId": "0f9c…",
  "state": "succeeded",
  "counts": {
    "created": {
      "users": 5,
      "asns": 5,
      "prefixes": 3,
      "cities": 2,
      "zipcodes": 2,
      "feeds": 2
    },
    "existing": {
      "users": 0,
      "asns": 0,
      "prefixes": 0,
      "cities": 0,
      "zipcodes": 0,
      "feeds": 0
    },
    "adopted": { "asns": 0, "prefixes": 0 },
    "retired": { "asns": 2, "prefixes": 2 },
    "feeds": {
      "aliases": 4,
      "missing": 1,
      "invalid": 1,
      "unchanged": 0,
      "republished": 0
    },
    "skipped": 2
  },
  "skipped": [
    { "table": "Users", "id": "5", "reason": "credential" },
    { "table": "Prefixes", "id": "13", "reason": "orphan" },
    { "table": "Feeds", "id": "10", "reason": "missing" }
  ],
  "differences": [{ "table": "Prefixes", "id": "7", "kind": "annotation" }]
}
```

- `counts.created` 是本次真正插入的行；`counts.existing` 是通过映射行认出、本次没有新建的行（对账时按写入之前的状态统计）。**同一份没有变化过的副本第二次运行，这些实体表的 `created` 全为 0**（每次运行仍会多写一行 `migration_runs`）。
- `counts.adopted` 是对账时**认领**的行数：目标库里已有同一 `(账号, AS 号)` 记录或同一 `(记录, 规范 CIDR)` Prefix，运行时只补写映射行。认领的行不会出现在 `created` 里，也不会产生第二个副本。
- `counts.created.feeds` 是本次写下的 Feed 版本数；`counts.existing.feeds` 是更早一次运行写下的 Feed 版本数（通过 `legacy_id_map` 的 `Feeds` 行认出）。**Feed 的“已有”是按版本算的：别名的存在与否写在 `legacy_feed_aliases.run_id` 上，不会重复写。**
- `counts.feeds` 单独描述旧文件：`aliases` 是本次**新写下**的 AS 号映射数——每个导入的 AS 记录各尝试一次，但同一个号只有先写下的那一条成功（其余报 `conflict`），所以两个账号认领同一个号时别名比记录少一条；`missing`/`invalid` 是没有文件与文件为空/读不了的数量；`unchanged` 是别名已指向该记录、文件摘要与指针版本一致（本次什么都不做）；`republished` 是文件已变化、被写成新版本并移动指针。别名数因此不等于记录数，也不等于 `missing + invalid`：一个号可能既没有文件、又照样被别名。
- `counts.retired` 是副本里退役（软删/停用）而没有导入的旧 AS 记录与 Prefix 数；它们不是冲突，所以不进 `skipped`。
- `skipped` 里的 `retired` 原因与上面那个计数不是同一件事：它指**目标库**已把这个号永久退役（`retired_as_numbers` 命中，owner 硬删除过最后一条记录），因此副本里那一行连同它的版本与别名都不带过来。它同样不是冲突：切流门禁把命中墓碑的号当作预期结果跳过，不产生阻断差异。
- `counts.skipped` 等于 `skipped` 的条数；`skipped` 按（旧表、旧 id、原因）排序，`id` 是旧库主键，`SELECT * FROM … WHERE id = …` 即可定位。对账会重新读每一行，所以同一份副本的两次报告里 `skipped` 逐条相同。
- `differences` 是对账发现、**没有修**的分歧，按（旧表、旧 id、kind）排序：

  | kind           | 含义                                                                                 |
  | -------------- | ------------------------------------------------------------------------------------ |
  | `annotation`   | 同一个 Prefix 两边都有，位置（国家/行政区/城市/邮编）不同；目标行一字未改            |
  | `missing_feed` | 别名指向这条记录、冻结副本里已没有这份文件，而目标仍在提供版本                       |
  | `conflict`     | 映射行指向已消失/已软删/号码已变的记录、号码的别名指向别的记录、或账号状态两边不一致 |

  同一份冻结副本再跑一次会重复报告同样的 `differences`：那是仍未解决的分歧，不是新的变化。切流门禁把它们全部当作阻断（见 [`cutover.md`](cutover.md)）。**已退役的号例外**：`retired_as_numbers` 命中的号不参与比对，因为它的记录和别名本来就该消失，旧数字地址也已固定 `404`——这是合法的删除结果，不是缺口。

- `state` 为 `succeeded`（跑完，含正常跳过）或 `failed`（至少一个账号的事务回滚了，或运行中途终止）；`migration_runs` 里的同一行记录同样的值与计数。
- 报告里没有密码哈希、连接串或驱动信息。

### 跳过原因

| reason       | 含义                                                                                                                  | 对应预检                                           |
| ------------ | --------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `exists`     | 目标库已有该邮箱的账号，原行保持不变                                                                                  | —（只有导入时才知道）                              |
| `conflict`   | 副本里同一邮箱多个账号，或同一账号下同一 AS 号多条记录                                                                | `duplicateEmail`、`duplicateAsNumber`              |
| `credential` | 密码哈希不是已知方案                                                                                                  | `unknownCredential`                                |
| `orphan`     | 记录缺失/软删/停用；或所属账号在目标库里已存在（`exists`）而没有导入——其名下每个记录与 Prefix 各一条                  | `orphanPrefix`（`user_inactive` 除外，见上）       |
| `invalid`    | 目标列装不下的 AS 号或 CIDR、可疑标注、账号邮箱无法规范化、层级不一致；或 Feed 文件为空/读不了                        | `badAsNumber`、`badPrefix`、`suspiciousAnnotation` |
| `missing`    | 记录对应的旧 Feed 文件不在 `<DATA_DIR>/geofeed/<asn>/` 里（别名仍会写入；目标仍在提供版本时另记 `missing_feed` 差异） | —（只有导入时才知道）                              |
| `failed`     | 该账号的事务失败并整体回滚（只报账号自己的旧 id）；或一个 Feed 的单元失败（`table: "Feeds"`）                         | —                                                  |

`table: "Feeds"` 的行用**旧 `ASNs.id`** 当 id，因为旧库里没有 Feed 表；同一个号被两条旧记录认领时，失败那条报 `conflict`、赢家照常导入。

## 幂等与重复运行

- 同一份副本跑第二次：每个 `users`/`user_asns`/`prefixes`/`cities`/`zipcodes`/`legacy_id_map`/`legacy_feed_aliases`/`feed_versions`/`feed_pointers` 的行数不变，`migration_runs` 多一行。**不会出现第 6 个版本，也不会出现第二条别名。**
- 预检能决定的每一行（重复、未知凭据、孤儿、不合法）在两次报告里名字与原因都相同。运行中才决定的那几行（被数据库拒绝的 Prefix，以及 Feed 的 `conflict`/`missing`/`invalid`/`failed`）在对账时会被**重新经历一次**，所以它们同样逐条出现在第二份报告里；两次报告的 `skipped` 相同、`differences` 是当时仍未解决的分歧。
- **会带回彻底抹掉的账号。** 用户在新系统上[彻底删除自己的账号](account-delete.md)、或被管理员删除后[满 30 天自动抹掉](account-cleanup.md)之后，目标库里不再有他的邮箱、映射行和退役标记，所以副本里还有这个人时，再导入一次会把他当成从没导入过的账号整个带回来。切流之后不要再导入旧副本。
- 中途失败的账号没有映射行，下一次运行会重新尝试它——因为它在第一次是整个回滚的，不存在需要修补的半成品。已经写下的别名与版本也在同一次回滚里消失，所以重试不会撞上自己。

## 退出码

| 情况                                                   | 退出码 | 输出                                                       |
| ------------------------------------------------------ | ------ | ---------------------------------------------------------- |
| 跑完，无论跳过多少行                                   | `0`    | stdout 是完整报告；stderr 是 `[migration]` 汇总行          |
| 副本不存在、不是 SQLite 文件或打不开                   | `1`    | stdout 为空，stderr 只有一句脱敏说明（点名传入的路径）     |
| `PG_DATABASE_URL` 缺失或不可用、目标库缺表             | `1`    | stdout 为空；提示变量名或 `npm run pg:migrate`             |
| 目标字典为空                                           | `1`    | stdout 为空；提示 `npm run locations:seed`，零写入         |
| 另一个导入正在运行                                     | `1`    | stdout 为空；提示已有运行，零写入                          |
| `MIGRATION_REPORT_PATH` 指向副本本身（含链接）或写不了 | `1`    | 导入**已经提交**：stderr 说明路径问题，报告仍打印到 stdout |

最后一行与预检不同，是刻意的：导入不可回退，把报告藏起来只会让操作者看不到已经落地了什么。

## 验证

`tests/postgres/migration-import.test.ts` 在临时目录里建一份覆盖全部矩阵行的真实副本（WAL 模式 + `-wal` 旁文件）和一棵 `DATA_DIR/geofeed`（两份真 CSV、一份空文件、一个没有文件的记录），在一个真实数据库的独立 schema 里播种字典后运行真实 CLI 与库函数，并断言：新导入的账号已验证、来源 `migration`、`role = 'user'`、无 MFA/Passkey/会话，两种旧凭据都能用原密码校验通过；AS 记录与 Prefix 归属正确、裸 Prefix 保持全空；播种的字典里 `US-CA` 已作废，两个账号里标在 `US`/`CA` 上的 Prefix 照样以 `US`/`CA` 导入、不在 `skipped` 里；同一旧城市被两个账号引用时得到两份各自归属的副本（带层级与邮编，互不共享），被拒绝的 Prefix 不留下孤立字典行；每个创建行都有映射行、指向本次创建且属于同一账号的行，`migration_runs` 与报告一致；同一副本第二次运行零新增、所有行数不变（含别名、版本与指针）、`skipped` 与第一次逐条相同、`differences` 为空；切流矩阵（新增记录/Prefix、改动标注、改动 Feed、丢失文件、认领与额外行）由 `tests/postgres/cutover.test.ts` 覆盖，见 [`cutover.md`](cutover.md)；已存在账号逐列不变并报 `exists`、它名下的记录与 Prefix 逐条报 `orphan`；旧库停用的账号连同它的一条 Prefix 一起导入；重复邮箱、未知凭据、退役行与孤儿按上表跳过；一个账号（用一个在指定 CIDR 上抛 `23514` 的触发器模拟）失败时整体回滚、其它账号照常导入、运行状态为 `failed`；运行中途被目标拒绝（非 22/23 类错误）时整次中止，`migration_runs` 仍收尾为 `failed` 并带上已收集的跳过数；字典为空、并发运行、副本不可读、缺 `PG_DATABASE_URL`、目标未迁移都脱敏且非 0；报告文件与 stdout 逐字节相同；副本与 `-wal` 的字节与 mtime 全程未变。

Feed 部分额外断言（同一 fixture + 真实 `PostgresPublication` 与旧读取器）：文件字节与 `content_sha256`/`byte_size`/`line_count` 一致、状态 `successful`、成为指针、`legacy_feed_aliases` 指向该记录；数字地址给的就是这份原始字节（头部冻结）；另一账号随后添加同号记录后地址仍指向迁移记录；旧文件被改写成别的字节后地址仍给指针的版本；迁移账号自己发布的新版本立刻出现在旧地址上；记录被 `moderation_block` 后是旧读取器的固定 404、解除后回到指针那一版；别名指向的记录停用（`64520`）或没有版本（`64560`）都是 404，而没有任何别名的号（`64999`）仍按文件回答；同一号被两条旧记录认领时只有先写下的那条导入 Feed，另一条报 `Feeds:<旧 id>:conflict`，且低级认领者所属账号已存在（`exists`）时另一个认领者照样写下别名；一个触发器拒绝某条记录的版本行时，该 Feed 报 `Feeds:<旧 id>:failed`、账号与它的另一个 Feed 照常落地、该号不留别名、写出的版本文件被删除（存储目录只多出一个版本）；CLI 的 stderr 汇总包含 `legacy feeds: … version(s) …`。

```bash
PG_TEST_DATABASE_URL=postgresql://…/geofeed_test_xxx npm run test:pg
```
