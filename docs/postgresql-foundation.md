# PostgreSQL 基础层

本阶段提供独立的 PostgreSQL/Drizzle schema、审核后执行的 SQL migrations 和真实数据库约束测试。现有页面、API、登录、cron 和 SQLite 路径继续使用原实现。这里没有接入多用户 API、会话撤销、MFA、任务队列、Feed 发布或 SQLite 导入；外键测试只证明数据库关系约束，不能作为应用授权验收。

依赖固定为 `drizzle-orm 0.45.4`、`drizzle-kit 0.31.11`、`pg 8.23.1`。开发容器固定 `postgres:17.11`。Node.js 24 支持下面的 `--env-file` 和 `--import tsx` 命令。

## 启动独立开发数据库

安装 Docker Engine + Compose plugin（Linux）或 Docker Desktop（Windows），然后在仓库根目录运行。此文件只包含 PostgreSQL 服务，使用独立 volume 和 loopback 端口。

Linux：

```bash
cp .env.postgres.example .env.postgres.dev
# 编辑 .env.postgres.dev，填写 POSTGRES_PASSWORD 和两个 URL
chmod 600 .env.postgres.dev
docker compose --env-file .env.postgres.dev -f docker-compose.pg.yml up -d --wait
```

PowerShell：

```powershell
Copy-Item .env.postgres.example .env.postgres.dev
notepad .env.postgres.dev
docker compose --env-file .env.postgres.dev -f docker-compose.pg.yml up -d --wait
```

`POSTGRES_PASSWORD` 必填，无内置密码；`POSTGRES_USER` 是专用开发角色，`POSTGRES_DB` 默认 `geofeed_dev`，`POSTGRES_PORT` 默认 `55432`。初始化变量只影响空 volume，修改文件不会修改已有数据库密码。此角色由官方镜像创建，仅用于隔离开发环境。

明确创建测试数据库（两种 shell 均可执行；如果更改了角色名，请替换 `geofeed_dev`）：

```bash
docker compose --env-file .env.postgres.dev -f docker-compose.pg.yml exec postgres createdb -U geofeed_dev geofeed_test_local
```

填写 `PG_DATABASE_URL` 指向 `geofeed_dev`，`PG_TEST_DATABASE_URL` 指向 `geofeed_test_local`；URL 格式为 `postgresql://USER:URL_ENCODED_PASSWORD@127.0.0.1:55432/DATABASE`，密码中特殊字符需要百分号编码。保留凭据在本地忽略的文件中。请勿把示例中的格式占位词当作密码。只允许一个 `sslmode=disable` 或 `sslmode=verify-full` 查询参数；重复参数也被拒绝。不接受 host、dbname、options 等覆盖参数。省略端口固定使用 5432，省略 sslmode 固定禁用 TLS（本机开发）；远端 TLS 请显式设置 verify-full。未填写密码时不回退到 PGPASSWORD 或 .pgpass。

## 显式生成与迁移

生成 SQL 不需要任何 URL，不连接数据库，也不读取根目录 `.env*`：

```bash
npm ci
npm run pg:generate
```

审核并提交 `src/infra/db/schema.ts`、`drizzle/*.sql`、`drizzle/meta/*`。生成后相同 schema 再次执行应显示 `No schema changes`。禁止通过 `drizzle-kit push` 或应用启动自动改表。迁移 runner 会校验已应用记录的 hash/顺序，修改已应用 SQL 将失败，应新增 migration。

使用明确指定的文件运行迁移（Linux/PowerShell 相同）：

```bash
node --env-file=.env.postgres.dev --import tsx scripts/pg-migrate.ts
# 再运行一次验证幂等性
node --env-file=.env.postgres.dev --import tsx scripts/pg-migrate.ts
```

如果已显式导出变量，也可使用 npm 脚本：

```bash
# Linux：通过自己的秘密管理方式设置 PG_DATABASE_URL 后运行
npm run pg:migrate
```

```powershell
# PowerShell：通过自己的秘密管理方式设置 $env:PG_DATABASE_URL 后运行
npm run pg:migrate
```

迁移只读取 `PG_DATABASE_URL`，测试只读取 `PG_TEST_DATABASE_URL`。不会自动加载 Next 的 `.env`、`.env.local` 或标准 `PGHOST/PGDATABASE` 作为回退。Node `--env-file` 是显式加载，已经导出的同名变量优先；运行前确认 shell 中没有指向其他库的同名变量。迁移命令会写入所指定数据库，请只对预期目标明确执行。

生产迁移目标是 `public` schema，journal 为 `public.__drizzle_migrations`。runner 保留同一个连接，在事务中取得数据库/schema advisory lock，然后执行 SQL 和 journal 写入；错误回滚整个批次。连接等待上限 5 秒、单条语句 30 秒、锁等待 10 秒；迁移需在此预算内完成，后续大表迁移应单独规划。完成或失败都会释放连接并关闭 pool。输出隐藏驱动异常中的 SQL、URL、用户名和密码。导入模块不会连接数据库。

## 播种公开国家/行政区字典

迁移只建表，不写入 `countries`/`subdivisions` 的内容。依赖位置数据的页面（`/manage/locations`、Prefix 位置标注、管理员代改）必须先播种一次：

```bash
npm run locations:seed
```

命令读取仓库内 `seed/locations.json`（geonames 快照），以 `ON CONFLICT DO NOTHING` 幂等写入，重复执行插入 0 行；和其他 PG 命令一样只读显式环境变量，不加载根目录 `.env*`。播种前后表结构不变，`npm run pg:generate` 仍应显示 `No schema changes`。

**播种之后同步一次。** 快照从未跟随过 ISO 3166：缺 SG、TW、IL、MC、PS、MG 等国家的全部地区代码，25 个国家名与 ISO 不同。新环境的顺序是「`npm run pg:migrate` → `npm run locations:seed` → 平台管理员在 `/admin/dictionary` 点 Check for updates 并 Apply」，之后页面显示字典跟的 iso-codes 版本（见 [字典跟随 ISO 3166](admin-dictionary.md)）。同步需要服务器能出站访问 `ISO_CODES_URL`（默认 `https://salsa.debian.org`）；它新增、改名，并把 ISO 任何一层都不再列出的代码标为作废（之后的正式版重新列出时恢复），从不删除行、不改代码，也从不发布。迁移 `0021` 新建 `location_dictionary_syncs`，`0022` 加作废列与计数，`0023` 让同步行记下作废与恢复了哪些代码、递增了哪些记录，部署读写它们的代码之前必须先迁移。

**跳过这一步的症状：** `GET /api/locations/countries` 与 `GET /api/locations/subdivisions` 返回 `200` 和空数组（不是错误），而任何带 `countryCode` 的位置写入——建城市/邮编、标注或代改 Prefix 位置——都会因国家不存在返回 `400 invalid_request`。看到「字典是空的、写入全是 400」时先确认是否漏了这条命令，不要先怀疑约束或连接。

## 真实 PostgreSQL 测试

```bash
# Linux/PowerShell，相同命令
node --env-file=.env.postgres.dev --import tsx --test tests/postgres/foundation.test.ts
# 或已经显式设置 PG_TEST_DATABASE_URL 时
npm run test:pg
```

测试 URL 的数据库名必须匹配 `geofeed_test_[a-z0-9_]+`。缺参或非测试库名会在创建 pool/写入前失败，既不跳过也不回退到迁移库。不要用库名检查替代隔离环境；测试角色应仅具有专用测试库权限。

每次运行创建随机 `geofeed_run_*` schema，在保留连接上设置 `search_path` 并把 journal 放入该 schema。仅在成功创建该 schema 后才会在 finally 中删除它；不会删除数据库、清空 public 或删除已有 schema。测试迁移仅替换生成 SQL 中 `"public".` 的外键 schema 标识，其他 SQL 与审核产物一致。强制杀死测试进程可能留下自己的临时 schema，需要按运行记录人工检查后清理。

测试覆盖：重复/并发迁移、失败迁移回滚、规范邮箱与凭据标记、同号 ASN 分用户独立及软删唯一、ASN 上限、原生 IPv6 CIDR 去重、跨 owner 外键、地理层级和 NULL 绕过、标注事务回滚、撤路/恢复保留标注、配置拒绝和 CLI 超时脱敏。每次输出实际 `server_version`。

2026-10-23 本机验证使用临时非 root、loopback PostgreSQL **17.10** 二进制实例，15/15 测试通过（含环境变量优先级、重复SSL参数及已建立连接中断验证）。主机没有 Docker，尚未实跑 Compose 的 **17.11** 镜像；Windows 命令已提供，尚未在 Windows 执行。不能将这些结果视作 17.11 容器或 Windows 实测。

## Schema 约定

- UUID 为内部身份；UserASN 公开 ID 默认 `f_` + 随机 UUID，状态变化保留其值。未来应用命令不得重写公开 ID。
- `user_asns(user_id, as_number)` 的唯一约束包含软删行；ASN 为 bigint 且限制 `1..4294967295`，Drizzle 安全映射成 JS number。SQL 输入使用参数绑定：PG 对显式 numeric→bigint cast 的舍入语义不属于输入验证。
- `prefixes(user_asn_id, canonical_cidr)` 唯一，使用原生 CIDR 类型；非网络地址须在调用边界处理，数据库拒绝带 host bits 的 CIDR。
- 公共国家/行政区由仓库种子播种，再由平台管理员同步到 Debian iso-codes 的正式版维护（`location_dictionary_syncs` 记录每次同步的版本、操作人与时间，以及作废与恢复了哪些代码、给哪些记录递增了修订）；迁移本身不预置真实数据。城市/邮编带 owner。country 可单独使用，subdivision/city/zipcode 可空；引用存在时所有已存层级必须严格一致。生成比较键把 NULL 转成保留值，阻止复合 FK 因 NULL 跳过层级核对。
- 时间字段为 `timestamptz`，连接时区 UTC；应用更新负责显式写 `updated_at` 和递增 revision/auth_version，数据库不推断业务变更。
- 用户的 `pending/active/disabled`、角色、验证来源、软删除，与 UserASN 的状态/软删除/moderation block 分开。凭据标记为 `argon2id`、`legacy_double_sha256`、`argon2id_sha256`；这里只定义格式，不实现登录/导入。
- FK 使用 NO ACTION，无硬删除级联；本阶段没有 RLS 或应用授权服务，任何用户可见接口都必须完成身份及 owner 授权后才能接入。

停止开发数据库但保留 volume：

```bash
docker compose --env-file .env.postgres.dev -f docker-compose.pg.yml down
```
