# 旧库迁移预检

`npm run migration:preflight` 只做一件事：在**任何写入之前**，把旧 SQLite 副本里的冲突全部列出来（FR21 / Story 6.1）。它输出一份确定的 JSON 报告，按旧实体 id 追溯到具体行，供人工决定怎么处理。它不导入、不修复、不去重、不挑赢家，也不连接 PostgreSQL。真正写入的下一步是 [`npm run migration:import`](migration-import.md)：它读同一份副本、遵守这里报出的每一种冲突，并把结果写进报告。

## 命令

```bash
# 只打印到标准输出
LEGACY_SQLITE_PATH=/srv/backup/db-pre-next.sqlite npm run migration:preflight

# 同时落盘（目录必须已存在；脚本不创建任何目录）
LEGACY_SQLITE_PATH=/srv/backup/db-pre-next.sqlite \
  MIGRATION_REPORT_PATH=/srv/backup/preflight.json \
  npm run migration:preflight > /dev/null
```

副本路径按以下顺序解析，与旧应用、`src/server/config.ts` 使用同一套规则：

| 顺序 | 变量 / 规则                                   |
| ---- | --------------------------------------------- |
| 1    | `LEGACY_SQLITE_PATH`（显式指定的副本，推荐）  |
| 2    | `DATABASE_PATH`                               |
| 3    | `<DATA_DIR>/database/database.sqlite`（默认） |

空字符串与只有空白的值视为未设置。`MIGRATION_REPORT_PATH` 与副本**是同一个文件**时命令拒绝执行——同一个路径、符号链接或硬链接都算，判定按文件的真实目标与 inode，而不是比较字符串。这是唯一可能写坏副本的路径，因此直接失败。报告的字节与标准输出完全一致；创建文件时权限为 `0600`。

## 它拒绝做的事

- **不写副本。** 用 `node:sqlite` 的 `DatabaseSync(..., { readOnly: true })` 打开，只发 `SELECT`；没有 `sync()`、没有迁移、没有临时表、不执行任何写入型 `PRAGMA`。因此副本本身、以及它实际读到数据的 `-wal`/`-journal` 旁文件，其字节与 mtime 在运行前后完全相同。之所以不复用 `src/server/db/SQInit.ts`：它带 `sync()`，会写。
- **不碰 PostgreSQL。** 不读取 `PG_DATABASE_URL`，不建立连接，不检查目标库，也不判断目标库里已有什么。目标库是否可写与本次报告无关。
- **不导入、不修复。** 不合并重复、不重算密码哈希、不改正层级、不删除失活行；报告中不会出现“建议保留哪一个”。
- **不输出凭据。** 报告只出现旧实体 id、旧表名、AS 号、CIDR 与字段名；不出现密码哈希、token、连接串或账号邮箱。
- **不带时间与随机值。** 报告体里没有时间戳、运行 id 或主机名。

## 报告形状

```json
{
  "schemaVersion": 1,
  "source": {
    "path": "/srv/backup/db-pre-next.sqlite",
    "sha256": "…副本及其数据旁文件的 SHA-256…",
    "sidecars": ["-wal"]
  },
  "counts": {
    "duplicateEmail": 1,
    "duplicateAsNumber": 1,
    "badAsNumber": 3,
    "badPrefix": 6,
    "orphanPrefix": 5,
    "unknownCredential": 1,
    "suspiciousAnnotation": 4
  },
  "findings": [
    {
      "kind": "suspiciousAnnotation",
      "table": "Prefixes",
      "id": "3",
      "field": "city",
      "reason": "missing_country"
    }
  ]
}
```

- `counts` 永远包含全部七种冲突，干净副本里每个都是 `0`；`counts[kind]` 等于 `findings` 里该 kind 的条数。
- `findings` 每条都有 `kind`、`table`（旧表名）与 `id`（旧主键，按旧库的整数原样输出为字符串）。
- `source.path` 是报告里唯一的路径；`source.sha256` 覆盖副本**和它实际读到数据的所有旁文件**（`-wal`、`-journal`，按后缀、长度与字节的固定顺序一起摘要），`source.sidecars` 列出这次真的存在并计入的旁文件后缀，所以同一个摘要不会对应两份不同的数据库。`-shm` 不计入：它只是读方的共享内存索引，SQLite 一打开副本就会改写它。

## 冲突类型

| kind                   | 旧表       | 一条代表什么                                                    | 额外字段                       | 对应 PostgreSQL 的拒绝                                |
| ---------------------- | ---------- | --------------------------------------------------------------- | ------------------------------ | ----------------------------------------------------- |
| `duplicateEmail`       | `Users`    | 一组规范化后相同的邮箱（2 个及以上账号）                        | `relatedIds`                   | `users_email_unique` + `users_email_normalized`       |
| `duplicateAsNumber`    | `ASNs`     | 同一账号下规范化后相同的 AS 号（含软删行）                      | `relatedIds`、`asNumber`       | `user_asns_owner_asn_unique`                          |
| `badAsNumber`          | `ASNs`     | 一行无法被目标列接受的号                                        | `asNumber`（旧库原文）         | `user_asns_range`（`1..4294967295`，bigint）          |
| `badPrefix`            | `Prefixes` | 一行无法被目标列接受的 CIDR，或被同一记录中的另一行规范化后撞上 | `prefix`（旧库原文）、`reason` | 原生 `cidr` 类型、`prefixes_asn_cidr_unique`          |
| `orphanPrefix`         | `Prefixes` | 一行的记录或所有者不会成为可导入的行                            | `reason`                       | `prefixes_owner_asn_fk`，以及导入后无人可读的孤儿前缀 |
| `unknownCredential`    | `Users`    | 一行密码哈希既不是旧方案也不是 Argon2id                         | —                              | `users_credential_scheme` 只接受三种已登记方案        |
| `suspiciousAnnotation` | `Prefixes` | 一行标注里的一个字段                                            | `field`、`reason`              | `prefixes_location_country`、位置列的复合外键         |

### 取值说明

- **邮箱**：先去掉首尾空格（只有空格，与 `btrim` 一致），再只把 ASCII 大写折成小写，与 `users_email_normalized` 的 `lower(btrim(email))` 对应；制表符等其它空白不会被折叠，那种地址在目标库里是格式非法而不是重复，因此也不会被并进重复组。软删/停用账号仍然占着地址，因此照样参与比较。`id` 取组内最小 id，`relatedIds` 是其余成员。
- **AS 号**：旧列是 TEXT，报告只接受纯数字，再按共享常量 `asNumberMin`/`asNumberMax` 判范围；`" 64500"`、`"1e3"`、`"0x40"` 不会被强制转换，直接算不可导入。同一账号（`user_id`）内规范化后相同的号为一组，`id` 取组内最小 id，`asNumber` 是规范化后的十进制值。
- **CIDR**：用 `src/modules/catalog/domain/prefix.ts` 的同一套解析（`parseCidr` / `cidrKey`）。`reason=invalid_cidr` 表示**导入器会拒绝**的输入——共享解析器有意比 `cidr` 列更严格（例如拒绝带前导零的掩码），所以它是列可接受范围的子集，而不是它的镜像。`reason=duplicate_cidr` 表示同一 `asn_id` 下两行或多行规范化后相等——`2001:DB8:0:0::/32` 与 `2001:db8::/32` 也算，且组内**每一行**都会各自出现一条，由人工决定保留哪一行。软删（`is_deleted`）或停用（`is_active=0`）的行不会被导入，因此不参与这个分组，也不做标注检查；它自己的 CIDR 是否合法、以及它挂在哪个记录上，仍各按原规则报告。
- **孤儿前缀**：`reason` 按优先级取第一个成立的：`asn_missing`（`asn_id` 不存在）、`asn_deleted`（记录软删）、`asn_inactive`（记录停用）、`user_missing`（记录的所有者不存在）、`user_inactive`（所有者停用）。前缀行自身的 `is_deleted`/`is_active` 不算孤儿——那种行只是不导入，但仍会按上面的规则检查它挂靠的记录/所有者是否还在。
- **`user_inactive` 只报告、不阻断导入。** 旧库里 `is_active = 0` 的账号会被导入为 `status = 'disabled'`，它的 AS 记录与 Prefix 一起导入（账号能登录之前不能使用，但数据不丢）。所以这条原因说明的是「这个所有者暂时不能登录」，而不是「它的前缀不会过来」；导入时它不会被当成冲突。
- **凭据**：`legacy_double_sha256`（64 位小写十六进制，旧双 SHA-256 方案）、`argon2id`（`$argon2id$` 开头；`argon2id_sha256` 与它不可区分，校验方式相同），其余都是 `unknown` 并逐个列出该账号 id，供人工处理。报告不重复哈希本身。
- **可疑标注**：只报 PostgreSQL 会拒绝的两类——子级引用（`subdivision`/`city`/`zipcode`）没有国家，或引用了缺失/软删的字典行（`country`/`subdivision`/`city`/`zipcode`）。`reason` 为 `missing_country`、`missing_dictionary_row`、`deleted_dictionary_row`。除此之外的层级不一致、以及完全没有国家的干净前缀，都不算问题。
- 一行可以同时出现在多个 kind 下（例如既是孤儿、CIDR 又不合法），各类之间互不短接，避免“修好一个才发现还有一个”。

## 追溯与确定性

- `id` 就是旧库那条记录的主键（`Users.id`、`ASNs.id`、`Prefixes.id`），在旧库 `SELECT * FROM … WHERE id = …` 即可定位；`relatedIds` 同样如此。
- `findings` 按 `kind`、`table`、旧 id 升序排列，同一 id 再按 `reason`/`field` 排序；分组类条目（重复邮箱、重复 AS 号）用组内最小 id 作为自己的 `id`，所以排序结果与行在库里出现的顺序无关。
- `counts` 的键顺序固定，`findings` 里没有时间戳与随机值，因此**同一份副本重复运行输出逐字节相同**（`source.path` 取决于你传入的路径，这只影响这一处）。
- 副本用 `VACUUM INTO` 或 `.backup` 生成；如果副本处于 WAL 模式，`-wal`/`-shm` 旁文件必须一起拷走，否则只读打开会失败。`-wal`/`-journal` 的存在也会改变 `source.sha256` 与 `source.sidecars`，所以「同一份副本」以这几个文件整体为准。

## 退出码

| 情况                                             | 退出码 | 输出                                                   |
| ------------------------------------------------ | ------ | ------------------------------------------------------ |
| 读完副本，无论有多少 finding                     | `0`    | stdout 是完整报告；stderr 是 `[migration]` 汇总行      |
| 副本不存在、不是 SQLite 文件或打不开             | `1`    | stdout 为空，stderr 只有一句脱敏说明（点名传入的路径） |
| `MIGRATION_REPORT_PATH` 指向副本本身（含链接）   | `1`    | 不写任何文件、不输出报告                               |
| `MIGRATION_REPORT_PATH` 无法写入（目录不存在等） | `1`    | 不输出报告；脚本不创建目录，也不回退到只打印           |

错误信息只有固定文案，不含驱动栈、SQL 或 SQLite 原始错误；除此之外路径只可能是你指定的副本路径。

## 验证

`tests/postgres/migration-preflight.test.ts` 在临时目录里建两份 SQLite 副本——一份含全部七种冲突（另有一条软删前缀挂在已删记录上），一份干净且含软删/停用前缀行——运行真实 CLI，并断言：每种冲突的数量与 id、干净副本七类全为 0 且 `findings` 为空、重复运行逐字节相同、副本与 `-wal` 旁文件的字节与 mtime 未变、在完全没有 PostgreSQL 环境（以及把 `PG_DATABASE_URL` 指向必然拒绝连接的端口）时仍然成功、报告文件与 stdout 一致、错误路径脱敏且不留下半份报告、拒绝把报告写到副本（含符号链接与硬链接）。

```bash
npm run test:pg        # 包含该文件；本文件不需要 PostgreSQL
```

导入（`npm run migration:import`）读取同一份只读副本，跳过并报告这里报出的冲突，见 [旧库迁移导入](migration-import.md)。
