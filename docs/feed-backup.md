# 同机备份、版本回收与恢复演练

本文件对应 FR24 / AD-16：备份先取得 GC 屏障，从同一份导出快照生成 `pg_dump` 与它引用的不可变版本文件，写出带哈希的 manifest，逐字节校验后才把目录改名发布；版本回收（GC）是唯一会删除版本文件的东西，且在屏障被占用时什么都不删，同时收拾“没有任何行引用”的版本目录（worker 在写文件与提交之间被杀留下的孤儿）；恢复演练把备份还原到同机的临时数据库，验证账号登录、MFA 材料、会话与 Passkey 数量、归属隔离（含 Prefix 与它记录的归属交叉核对）、下架状态、公开指针以及还原角色自己的读写，并记录实测耗时与可恢复时间点。

三条命令在标准错误上打印的操作员摘要都由同一个[脱敏层](../src/infra/logging/redact.ts)生成：字段来自各命令自己的白名单，自由文本按已知的密钥形状（argon2 哈希、会话 token、TOTP 种子、恢复码、连接串里的 `user:secret@`、`password=`/`token:` 之类的键值对）替换成 `[redacted]`。因此把 `DRILL_PASSWORD`、连接串或任何故障文本带进来，输出的都只是标记。

它替代的是 SQLite 时代的 `scripts/backup.mjs`（2026-11-21 随旧栈删除；`VACUUM INTO` + 盲拷 `DATA_DIR/geofeed` + 按 mtime 清理）：那个脚本既没有备 PostgreSQL，也没有备真正在提供 Feed 的 `FEED_STORAGE_DIR` 树，而且没有任何东西阻止一次备份与一次删除互相踩到。

## 前置条件

| 项                            | 要求                                                                                                              |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `pg_dump` / `pg_restore`      | 与服务器同主版本（本项目 PostgreSQL 17），在 PATH 上；缺失时报 `dump_failed`（演练为 `restore_failed`）并提示安装 |
| `PG_DATABASE_URL`             | 必填，与迁移命令同一套解析规则（只允许 `sslmode=disable` 或 `verify-full`，不接受 host/dbname 等覆盖参数）        |
| 备份角色权限                  | 读取所有表的权限；**演练另需 `CREATEDB`**（它要创建并删除自己的临时数据库）                                       |
| `FEED_STORAGE_DIR`            | 版本文件根目录，默认 `<DATA_DIR>/feeds`，与读取路径同源（`src/infra/feed-store/root.ts`）                         |
| `BACKUP_DIR`                  | 备份落点，默认 `./backups`；建议独立卷，不要与 `DATA_DIR` 同一块盘                                                |
| `IDENTITY_MFA_KEY_ID`/`_KEYS` | 演练验证 TOTP 密文能否解密时必须；**不在备份里**，需要单独保管（见「记录下来的限制」）                            |

命令不会自动加载 `.env*`，所有值都必须显式出现在环境里。

## 屏障：一行，谁都不能同时进来

`backup_barrier` 是一张只有一行的表（`key` 主键且 CHECK 固定为 `global`），列是 `holder`（占用者的 `backup_runs.id`）、`acquired_at`、`expires_at`。

- **取得**：`UPDATE … WHERE key='global' AND (holder IS NULL OR expires_at <= clock_timestamp())`，与写入本次 `backup_runs` 行是同一条语句（`WITH acquired AS (UPDATE … RETURNING) INSERT … SELECT`）。因此「`running` 但没有屏障」在库里无法表示：没有拿到屏障就没有运行行。两次备份不可能重叠，第二次只会得到 `busy`。
- **占用**：屏障被别人拿着时第二次备份得到 `busy`；如果对方正持着这一行的锁（GC 在删除文件），取得语句会等锁，等不到同样报 `busy`，不是 `aborted`。
- **过期**：窗口是 `BACKUP_BARRIER_SECONDS`（默认 3600，允许 60–86400），由数据库时钟计算。进程被杀时屏障自己过期，下一次备份可以直接接管，不需要任何人先清理上一次的运行行；被中断的那次运行会永远停在 `running`，这正是它能被看见的方式。
- **释放**：只在 `holder` 仍是自己时清空，所以一次被接管的运行不会放掉新持有者的屏障。
- **删除侧**：GC 在**自己的事务里** `SELECT … FOR UPDATE` 同一行并读 `holder IS NOT NULL AND expires_at > now()`。这不只是检查，也是排队：备份的取得语句需要同一把行锁，所以 GC 的「没有活跃备份」和它的删除是一个相对备份取得而言不可分割的步骤——快照不会漏掉一个刚被删掉的文件，删除也不会落到一次正在进行的备份引用的文件上。

`backup_runs` 记录每次运行：`state`（`running`/`succeeded`/`failed`）、`failure_code`、屏障窗口、`started_at`/`finished_at`、发布目录名、dump 的 SHA-256 与字节数、manifest 摘要、版本数/文件数/总字节数。CHECK 约束让「结束但没有状态」「失败但没有原因」「成功但没有目录或 dump」都不可能出现。

## 备份：`npm run backup:pg`

```bash
PG_DATABASE_URL='postgresql://…' \
  FEED_STORAGE_DIR=/srv/feeds \
  BACKUP_DIR=/srv/backups \
  npm run --silent backup:pg > /srv/backups/last-run.json
```

顺序是不可换的：

1. 取得屏障并写运行行（拿不到 → `busy`，不写任何行、不读任何东西）。
2. 开一个 `REPEATABLE READ READ ONLY` 事务并 `pg_export_snapshot()`，随后的 `pg_dump -Fc --snapshot <id>` 到 `<BACKUP_DIR>/.staging-<runId>/database.dump` 用的就是这份快照（导出事务在 dump 期间保持打开，这一段的 `idle_in_transaction_session_timeout` 被临时取消）。所以 dump 与第 4 步的计数是同一个一致的时间点，不需要停写；**保护它引用到的文件是屏障的工作**。
3. 在同一份导出快照里列出 `successful` 的版本，以及任何被指针指名的版本，dump 完成后逐个用 `readFeedVersion` 读原始字节，写进 `.staging-<runId>/feed/<version id>/geofeed.csv`。清单和 dump 是同一个瞬间：dump 期间有账号被彻底抹掉时（[用户自己删除](account-delete.md)，或[满 30 天自动抹掉](account-cleanup.md)），版本行会从库里消失，但这份备份仍带着 dump 指名的每一个文件（屏障在，GC 不会删）。`deleting` 与 `staged` 不备：前者已经是垃圾，后者是别的事务里的预约，没有字节。读到空文件或与行里的 `content_sha256` 不符 → `corrupt`，整次运行失败（不会把一份已经损坏的存储当成备份）。
4. 写 `manifest.json`：`schemaVersion`（当前为 2）、`runId`、`createdAt`（dump 完成的时刻，也就是可恢复时间点）、来源库名（只有库名，不含主机、角色或 URL）、屏障窗口、dump 与每个文件的 `{path, sha256, bytes}`（每个产物的 sha256 + 整体 `digest`，按 `path\0length\0digest` 顺序算出）、计数、**下架状态的四个计数**（`deletedUsers`/`disabledUsers`/`deletedRecords`/`blockedRecords`）与**身份材料的两个计数**（`identity.sessions`/`identity.passkeys`）。六个计数都读自同一份导出快照，所以它们和第 2 步的 dump 是同一个瞬间——在两者之间登录、登出或下架都既不在计数里也不在 dump 里，不会让一份健康的备份在演练里失败。`identity` 不在摘要里：它是“这份备份应该包含什么”的记录，和四个下架计数一样，只有演练的比对能发现丢失。
5. 从磁盘重新读每个产物并比对 size/sha256 与整体 `digest`——任何一项不符 → `corrupt`。
6. 再确认屏障仍是自己且未过期（否则 → `expired`，什么都不发布），然后把 `.staging-<runId>` 改名成 `<BACKUP_DIR>/<UTC 时间戳>-<runId 前 8 位>`。
7. 用带条件的 `UPDATE` 把运行标成 `succeeded`（`WHERE state='running' AND EXISTS(屏障是自己的且未过期)`）。这一步返回 0 行说明屏障在最后一刻失效：删掉刚发布的目录并记 `failed`/`expired`——字节再好，没有被屏障保护的备份不算成功。
8. 释放屏障。

因为工作目录是每次运行独有的 `.staging-<runId>`，而且只有在校验通过后才改名，所以「失败不覆盖上一份」不需要任何清理逻辑：失败只会删掉自己的暂存目录。

产物布局：

```
<srv>/backups/20261027T031500Z-1a2b3c4d/
├── database.dump                     # pg_dump -Fc，0600
├── manifest.json                     # 哈希清单，0600
└── feed/<version id>/geofeed.csv     # 只含被引用的成功版本
```

标准输出是 JSON 报告（`state`、`failure`、`message`、`directory`、`dump`、`manifest`、`counts`、`barrier`、起止时间与耗时），stderr 是一行摘要（`npm run` 自己会往 stdout 打两行横幅，所以把报告重定向进文件时用 `npm run --silent`，或直接 `npx tsx scripts/backup-pg.ts`）；**只有发布成功才退出 0**，`busy`/`dump_failed`/`corrupt`/`aborted`/`expired` 都是非 0，并说明上一份备份没有被触碰。

### 保留期：`BACKUP_KEEP`

发布成功之后（第 7 步标成 `succeeded` 之后），脚本只留 `BACKUP_DIR` 里**最新的 `BACKUP_KEEP` 份**已发布备份（默认 14，`0` 为从不清理；`src/infra/backup/prune.ts`）：

- 只有这条命令自己发布的目录才是候选：名字是 `<UTC 时间戳>-<8 位十六进制>`（如 `20261027T031500Z-1a2b3c4d`）、是真目录（不是符号链接），而且里面有 `manifest.json`。`.staging-*`、`last-run.json` 之类的文件、没有 manifest 的目录、名字对不上的目录一概不碰。
- 新旧按名字里的 UTC 时间戳排；这次刚发布的那份占一个名额、**永远不删**，即使时钟回拨让它的时间戳最旧。
- 只在发布成功之后运行：任何失败（`busy`/`dump_failed`/`corrupt`/`aborted`/`expired`）都一份不删。
- `BACKUP_KEEP` 在备份开始之前读：不是 0–10000 的整数时是配置错误，不取屏障、不备份，退出非 0。
- 报告多一个 `prune` 字段（`keep`、`deleted` 删掉的目录名（旧的在前）、`kept` 留下的份数（含这次的；`BACKUP_KEEP=0` 时也是实际份数；目录列不出来时为 `null`），删除失败或列不出来时 `error`），stderr 那一行带 `prune: {keep, deleted, kept}`；删除中途失败就停在那一份，之后的不再删，报告写明，退出码非 0（备份本身已经成功，可以照常用）。

例：已有 16 份、`BACKUP_KEEP=14`，这次成功后共 17 份，删掉最旧的 3 份。

`backup_runs` 里被清理的那几次运行的行保留不动（它们记录的是“当时备份过”），只是目录没了，演练只能对还在的目录做。被 `kill -9` 的运行可能留下 `.staging-<runId>`，它不在发布树里、不会被误当成备份，也不会被清理，可以人工删除。

定时调度备份时（如通过 cron 或 systemd timer 运行 `npm run backup:pg` 或 `npm run build:worker` 打包出的 `worker/backup-pg.mjs`），建议与版本回收错开时间。如果备份与 GC 同时触发、备份碰到 GC 正占着屏障而报 `busy`，脚本只对 `busy` 自动重试，最多 3 次、间隔 5 分钟（stderr 每次一行 `retrying`），其他失败不重试。

## 版本回收：`npm run feed:gc`

发布时的保留规则（当前版 + 最新 4 个成功版）只把多余版本标成 `deleting`，从不删除文件；删除文件是这条命令唯一的职责。

```bash
PG_DATABASE_URL='postgresql://…' \
  FEED_STORAGE_DIR=/srv/feeds \
  FEED_GC_GRACE_SECONDS=3600 \
  FEED_GC_LEASE_SECONDS=900 \
  npm run feed:gc
```

规则：

- 在**持有屏障行锁的事务里**判断：`holder` 非空且未过期 → 一个文件都不删，报告 `state: "skipped"`、`reason: "backup_live"`，退出码 **75**（`EX_TEMPFAIL`，“等一下再来”）。这不是失败，下面两种排程都在 5 分钟后再跑一次，直到轮到它。
- 两个窗口都有下限 **60 秒**（与 `BACKUP_BARRIER_SECONDS` 的最小值同一量级）：`0` 会正好删掉这两个窗口存在的理由——读取方可能正在打开的最新淘汰版本，和别的事务可能正要发布的预约。
- `state = 'deleting'` 且 `deleting_at <= now() - FEED_GC_GRACE_SECONDS`（默认 3600 秒）。宽限期从**被标成 deleting 的时刻**算，而不是从版本创建时间算：一个刚发布就被淘汰的版本正是读取方可能正在打开的那一个，必须由它来等。
- `state = 'staged'` 且 `created_at <= now() - FEED_GC_LEASE_SECONDS`（默认 900 秒）。`staged` 是发布事务里的预约，正常情况下外部根本看不到；可见且过了租约，说明写它的那个事务已经死了。
- 任何状态的行只要被 `feed_pointers` 指名，就永远不是候选；`successful` 也永远不是候选（因此停用账号恢复所需的版本不会被回收）。
- **没有任何行引用的版本目录**（`<FEED_STORAGE_DIR>/<version id>/`，名字必须像版本 id）：只有当 `feed_versions` 里没有一行用这个 id、且目录自身的修改时间早于 `now() - FEED_GC_GRACE_SECONDS` 时才删除。这正是“worker 在写文件与提交之间被杀”留下的那种孤儿——行驱动的扫描看不到它，别的事务也可能正要写它，所以宽限期与“没有行”两个条件缺一不可。owner 硬删除一条记录、用户[彻底删除自己的账号](account-delete.md)、或被管理员删除的账号[满 30 天自动抹掉](account-cleanup.md)之后，版本行没了，目录也这样回收。两个窗口的时钟都取自数据库（`clock_timestamp()`），与行驱动部分同源。
- 只删 `<FEED_STORAGE_DIR>/<version id>/` 这一份文件，**不删行**：`feed_versions` 仍是「这条版本曾经存在」的记录，演练据此比对指针与字节。
- 幂等：文件已经不在的候选只计入 `alreadyGone`，不会每次都被报成「刚删除」；孤儿目录单独计入报告的 `orphans.deleted`（被行指名或仍在宽限期内的计入 `orphans.kept`）。

生产环境可通过定时器定期运行 `npm run feed:gc`（或 `npm run build:worker` 打包出的 `worker/feed-gc.mjs`）。备份期间 GC 会自动跳过；建议把备份与版本回收的计划时间错开。排程按退出码决定下一步：`0` 是做完了，`75` 是撞上备份，其他是出错（数据库或存储）。备份放开屏障（或屏障过期）后，下一次重试就把该删的文件删掉。

- **systemd**：计时器每天启动一次单元 `geofeed-feed-gc.service`。单元里的循环遇到 `75` 就等 5 分钟再跑，这期间单元停在 `activating`，不算失败，也不发告警；每一次限 30 分钟。其他退出码结束循环：出错时单元记为失败，等第二天。
- **Docker Compose** 的 `feed-gc` 服务：启动就跑一次，成功后每 24 小时一次；撞上备份或出错（比如数据库还没就绪）都是 5 分钟后重试。先跑再等，所以容器天天重启也轮得到它。

手动 `npm run feed:gc` 撞上备份时同样以 `75` 结束，npm 会把它当作脚本失败；等备份结束再跑一次就行。

## 恢复演练：`npm run backup:drill`

```bash
PG_DATABASE_URL='postgresql://…' \
  IDENTITY_MFA_KEY_ID=… IDENTITY_MFA_KEYS='{"…":"…"}' \
  DRILL_EMAIL=owner@example.com DRILL_PASSWORD='…' \
  npm run backup:drill -- /srv/backups/20261027T031500Z-1a2b3c4d
```

目录取自第一个参数（或 `BACKUP_DRILL_DIR`）。它按顺序做这些事，任何一步失败都先清理再报告：

| 步骤 | 检查                                                                                                                                                                                                                                          | 失败码                                            |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| 1    | `manifest.json` 可读、形状正确（当前 `schemaVersion` 为 2，旧版清单按 `unreadable` 拒绝并提示重做一份备份），每个产物 size 与 sha256 与清单一致，整体 `digest` 一致                                                                           | `unreadable`                                      |
| 2    | 在 `PG_DATABASE_URL` 指向的同一台服务器上 `CREATE DATABASE geofeed_drill_<随机>`，再 `pg_restore --no-owner --no-privileges --single-transaction`；若要创建的临时库名等于 `PG_DATABASE_URL` 的库名，直接以 `invalid_input` 拒绝，什么都不创建 | `scratch_failed`/`restore_failed`/`invalid_input` |
| 3    | 版本文件按与线上相同的写入路径还原到一处临时目录（演练结束删除）                                                                                                                                                                              | —                                                 |
| 4    | `DRILL_EMAIL`/`DRILL_PASSWORD` 能在还原库里按真实哈希校验通过；两者缺省时这一步报 `skipped` 并在 `notes` 里说明，其余检查照常运行                                                                                                             | `login_failed`                                    |
| 5    | 每一条 `mfa_credentials` 的 TOTP 密文都能用 `IDENTITY_MFA_KEY_ID`/`_KEYS` 解密（AAD 绑定账号与因素）                                                                                                                                          | `mfa_unavailable`                                 |
| 6    | 身份材料：还原库的 `sessions` 与 `passkey_credentials` 行数与 manifest 的 `identity` 计数一致（丢一张会话表或一条注册密钥都会被看见）                                                                                                         | `mismatch`                                        |
| 7    | 归属隔离：没有记录、Prefix、版本、指针、私有城市/邮编失去所有者，且没有一条 Prefix 的 `user_id` 不是它记录的 `user_id`                                                                                                                        | `mismatch`                                        |
| 8    | 下架状态：`recordAuthority` 谓词统计出「可服务/已下架」，没有任何指针指向读取门禁会拒绝的版本，且四个计数（删号、停用、删记录、单独下架）与 manifest 记录的一致                                                                               | `mismatch`                                        |
| 9    | 每个指针的字节都在、且同时等于 manifest 的 sha256、版本行的 `content_sha256` 与 `byte_size`                                                                                                                                                   | `mismatch`                                        |
| 10   | 还原用的角色能在还原库里读、也能写：`--no-owner` 还原后库属于这个角色，检查会真的 `UPDATE` 一张还原出来的表（在回滚掉的事务里，行不变）；只建临时表不算数——任何有 TEMP 权限的角色都能建，证明不了这份副本可写。写不了 = 恢复出来的系统能读、不能登录也不能发布 | `access_failed` |

| 11 | 清理：DROP 临时数据库并删除还原出的文件；任一步失败都算这次演练失败 | `cleanup_failed` |

最后无论成功还是失败都会 **DROP 临时数据库**（`WITH (FORCE)`）并删除临时文件；报告里的 `restore.dropped`/`storageRemoved` 记录这件事，任何一个没做到就退出非 0。它**不写任何生产库**，也从不覆盖任何现有数据库——但它确实会**连到 `PG_DATABASE_URL` 指向的同一台服务器**，并创建一个 `geofeed_drill_<随机>` 临时数据库再删掉，所以那个角色需要 `CREATEDB`（缺权限报 `scratch_failed`）。若要创建的临时库名恰好等于源库名，演练在创建任何东西之前就以 `invalid_input` 拒绝：这是它唯一允许写入生产库的路径，不允许有任何概率。

报告字段：

```json
{
  "schemaVersion": 1,
  "state": "succeeded",
  "failure": null,
  "backup": {
    "directory": "…",
    "runId": "…",
    "pointInTime": "2026-10-27T03:15:00.000Z",
    "dumpSha256": "…",
    "versions": 2
  },
  "restore": {
    "database": "geofeed_drill_…",
    "dropped": true,
    "files": 2,
    "storageRemoved": true,
    "durationMs": 412
  },
  "checks": {
    "manifest": { "state": "verified", "files": 3, "bytes": 1234 },
    "login": {
      "state": "verified",
      "email": "owner@example.com",
      "accountStatus": "active"
    },
    "mfa": { "state": "verified", "credentials": 1, "decrypted": 1 },
    "identity": {
      "state": "verified",
      "sessions": 3,
      "passkeys": 1,
      "differs": []
    },
    "ownership": {
      "users": 2,
      "records": 2,
      "orphans": 0,
      "ownerMismatch": 0
    },
    "takedown": {
      "pointers": 2,
      "served": 2,
      "withheld": 0,
      "inconsistent": 0,
      "deletedUsers": 0,
      "disabledUsers": 0,
      "deletedRecords": 0,
      "blockedRecords": 0,
      "differs": []
    },
    "pointer": { "pointers": 2, "verified": 2, "missing": 0, "mismatched": 0 },
    "access": { "state": "verified", "read": true, "write": true }
  },
  "startedAt": "…",
  "finishedAt": "…",
  "durationMs": 486,
  "notes": ["…"]
}
```

`durationMs` 是**这次演练自己测到的耗时**，`backup.pointInTime` 是 dump 的时间戳（可与 `createdAt` 相同，来自 manifest）。报告只写这两件事，`notes` 明确写着这两点都不是 RPO/RTO 承诺。

`BACKUP_DRILL_REPORT_PATH` 设置时把同样的字节以 `0600` 落盘（与迁移报告同一习惯）；写不了时字节仍打印到 stdout，只有退出码非 0。`state !== "succeeded"` 时退出码为 1。

## 环境变量

| 变量                                      | 默认               | 用于    | 说明                                                 |
| ----------------------------------------- | ------------------ | ------- | ---------------------------------------------------- |
| `PG_DATABASE_URL`                         | 必填               | 三者    | 与迁移命令同一解析规则；缺失只报变量名，不打印连接串 |
| `BACKUP_DIR`                              | `./backups`        | 备份    | 发布目录的父目录（建议配置为绝对路径并限制目录权限） |
| `BACKUP_BARRIER_SECONDS`                  | `3600`             | 备份    | 屏障窗口，60–86400；一次备份的全部时间都要落在窗口内 |
| `BACKUP_KEEP`                             | `14`               | 备份    | 成功后留最新几份已发布的备份；`0` 为从不清理，0–10000 |
| `FEED_STORAGE_DIR`                        | `<DATA_DIR>/feeds` | 备份/GC | 版本文件根目录，与线上读取同源                       |
| `FEED_GC_GRACE_SECONDS`                   | `3600`             | GC      | `deleting` 与“无行引用的目录”的宽限期（60–2592000）  |
| `FEED_GC_LEASE_SECONDS`                   | `900`              | GC      | `staged` 租约（60–2592000），从 `created_at` 起算    |
| `DRILL_EMAIL`/`DRILL_PASSWORD`            | 无                 | 演练    | 缺省即跳过登录检查（报告写明），其余检查照常         |
| `IDENTITY_MFA_KEY_ID`/`IDENTITY_MFA_KEYS` | 无                 | 演练    | 有 TOTP 材料时必须；缺失记 `mfa_unavailable`         |
| `BACKUP_DRILL_DIR`                        | 无                 | 演练    | 备份目录（第一个参数优先）                           |
| `BACKUP_DRILL_REPORT_PATH`                | 无                 | 演练    | 报告落盘路径                                         |

## 记录下来的限制

- **同机，不是异机灾备**（SPEC / NFR6）：主机、盘或整机丢失时这份备份一起丢失，不做整机/整盘恢复承诺。
- **不承诺 RPO/RTO**：只有演练实测的耗时和 dump 的时间点，二者都不是承诺。周期由部署时装的计时器决定，没装的网站就没有备份；保留期是 `BACKUP_KEEP`（默认 14 份）。
- **彻底抹掉的账号在备份里还有**：每天一份、留 14 份时最多再留约 14 天。用旧备份恢复网站会把之后删掉的账号带回来，而操作记录里看不出是谁，没有办法自动挑出来再删（[account-delete.md](account-delete.md#已知边界)）。只有备份那一刻已经被管理员删除、或一直没验证的，恢复之后会按 30 天的规则再自动抹一次（[account-cleanup.md](account-cleanup.md)）。
- **密钥不在备份里**：TOTP 密文由 `IDENTITY_MFA_KEY_ID`/`IDENTITY_MFA_KEYS` 保护，恢复需要同一套密钥；备份只证明「用这套密钥能解开」，不能代替密钥本身的保管。
- **真正把备份恢复成生产库仍是人工步骤**，而且 AD-16 要求的隔离恢复模式（撤销会话/挑战/恢复码、让 running 任务与待发邮件过期、核对有效因素后进入重绑待核验）本仓库尚未提供命令。演练只证明材料是可恢复的，不证明这些运维动作已经做完。
- **dump 里包含备份管理表本身**，其中包括**正在进行的那次备份持有的屏障行**。恢复后 GC 会一直跳过、备份会报 `busy`，直到那个窗口过期（最多 `BACKUP_BARRIER_SECONDS`）。真的把备份恢复成生产库时，请把这一步算进恢复动作：

  ```sql
  UPDATE backup_barrier SET holder = NULL, acquired_at = NULL, expires_at = NULL WHERE key = 'global';
  UPDATE backup_runs SET state = 'failed', failure_code = 'aborted', finished_at = clock_timestamp()
   WHERE state = 'running';
  ```

  演练不替你做这件事（它只读，且临时库马上被删掉），也不会替你把屏障留在生产库里。

- 备份不包含 `pg_dump` 之外的数据库对象（例如未来新增的扩展），也不复制 `DATA_DIR/geofeed` 这棵旧 Express 目录：它由迁移导入负责，不是新系统的读取来源。
