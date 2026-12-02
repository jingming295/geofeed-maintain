# 切流手册：冻结、最终导入、门禁与回滚

Story 7.3 / FR26 的可执行方案。它把「冻结旧系统 → 最终增量导入 → 门禁 → 切换读写 → 观察 → 回滚」写成有责任人和授权要求的步骤，并说明哪些步骤由本仓库的命令完成、哪些必须由人执行。

**本仓库提供的是准备与证据，不是切流本身。** `migration:import` 会把冻结副本真正写进目标库，`cutover:check` 会给出阻断清单与检查结果；**冻结、切换、回滚都是对外操作，每一步执行前都必须单独获得授权**（见下方授权表）。命令本身不会冻结任何进程、不会改 nginx、不会切换流量，也不保存任何授权记录。

> 注意：切流后不应直接把反向代理切回旧服务，那样会丢掉切换之后新系统写入的数据；正确回滚顺序见 §8。

## 1. 角色与授权

| 角色       | 由谁担任                     | 职责                                                            |
| ---------- | ---------------------------- | --------------------------------------------------------------- |
| 变更决策人 | 项目负责人（一人）           | 批准冻结、切换与回滚；决定观察窗口与旧系统保留期                |
| 执行人     | 运维（一人）                 | 按本手册执行命令与流量变更，逐条记录时间与结果                  |
| 数据复核人 | 另一位工程师（不得是执行人） | 独立复核 `cutover:check` 报告、抽样公开链接、确认回滚时增量清单 |

| 步骤                        | 需要单独授权 | 授权人     | 执行人 | 记录                                       |
| --------------------------- | ------------ | ---------- | ------ | ------------------------------------------ |
| §3 冻结旧系统               | 是           | 变更决策人 | 运维   | 冻结开始/结束时间、已停止的进程与 cron     |
| §4 最终增量导入             | 是（随冻结） | 变更决策人 | 运维   | 导入报告（JSON）与 `migration_runs.runId`  |
| §5 门禁 `cutover:check`     | 否           | —          | 运维   | 门禁报告（JSON），退出码为 0 才算通过      |
| §6 切换读写                 | 是           | 变更决策人 | 运维   | 切换时间、验证清单结果、复核人签字         |
| §7 观察与旧系统保留         | 否           | —          | 运维   | 观察期异常记录                             |
| §8 回滚                     | 是           | 变更决策人 | 运维   | 回滚原因、冻结新系统的时间、增量清单与去向 |
| 缩短旧系统保留期 / 销毁旧库 | 是           | 变更决策人 | 运维   | 销毁清单与执行时间                         |

**授权不是口令。** 本仓库不存授权凭据：批准以工单/聊天记录为准，执行人在报告旁附上该记录。没有授权记录时，门禁通过也不构成切换许可。

## 2. 前置条件（全部满足才进入 §3）

- [ ] Epic 1–6 的验收全部通过；`npm run test:pg` 全绿。
- [ ] 最近一次压测报告与故障注入报告已归档（见 [`load-test.md`](load-test.md)、[`feed-generation.md`](feed-generation.md)）。
- [ ] 目标库已 `npm run pg:migrate`，`npm run locations:seed` 已执行，`IDENTITY_MFA_KEY_ID`/`IDENTITY_MFA_KEYS` 与生产一致。
- [ ] `npm run backup:pg` 成功，`npm run backup:drill` 通过；记住备份目录与 `pointInTime`。
- [ ] 旧 Express 只读副本已产出（`LEGACY_SQLITE_PATH` 指向它），并跑过 `npm run migration:preflight`：**报告里的每一条冲突都要么在副本里修好、要么由决策人书面接受其阻断**（门禁不会替人接受）。
- [ ] 已确认 `CUTOVER_EMAIL` 是切换后要登录的账号之一，且 `CUTOVER_BASE_URL` 指向**即将对外提供服务**的地址（不是旧系统）。
- [ ] 已确认观察窗口（默认 7 天）与旧系统保留期（默认 7 天，见 §7）。

## 3. 冻结旧系统（需授权）

目标：旧 Express 不再产生任何写入，只保留只读访问，让副本与旧系统在冻结时刻一致。

1. 记录冻结开始时间（UTC）。
2. 停止旧 Express 的**全部写入入口**：管理页面与写接口（或整个应用进程），以及所有定时任务（cron / 内置 scheduler）。旧系统只剩只读能力。
3. 停掉之后取一份新的只读副本（旧系统的 `VACUUM INTO` / 备份命令），把它作为本次切流的**冻结副本**。
4. 再次运行 `npm run migration:preflight`，确认冻结副本的冲突清单与 §2 复核过的一致。

冻结期间旧系统**不再接受写入，但公开 CSV 仍在服务**：这段时间的第三方设备读的是旧系统的最后状态。

> 冻结窗口越短越好。冻结之后、切换之前的任何人工改动都只能改在新系统里，否则它不会出现在冻结副本中，门禁会以 `missing_*` 或 `stale_feed` 阻断。

## 4. 最终增量导入（需授权）

```bash
LEGACY_SQLITE_PATH=/srv/backup/db-frozen.sqlite \
  DATA_DIR=/srv/legacy/data \
  FEED_STORAGE_DIR=/srv/geofeed/feeds \
  PG_DATABASE_URL='postgresql://…' \
  MIGRATION_REPORT_PATH=/srv/cutover/import.json \
  npm run --silent migration:import > /srv/cutover/import.stdout.json
```

- 已经导入过的账号**不再被跳过**：本次运行会重新读它，补上冻结之后出现的 AS 记录、Prefix 与已发布文件；目标库里已经有且完全一致的行被**认领**（写映射行，不复制），不一致的行只记进 `differences`、**绝不覆盖**。
- `differences` 的三种 kind：`annotation`（同一 Prefix、位置不同；城市名与邮编先规范化（去掉不可见字符、NFC、空白折成一个空格、去首尾）再忽略大小写比较）、`missing_feed`（目标还在提供版本，冻结副本里已没有这份文件）、`conflict`（映射行指向已消失/已软删/号码已变的记录，或账号状态两边不一致）。
- 同一份副本再跑一次不会新增任何行、也不会新增版本；`differences` 会重复报告同样的行，因为那是仍未解决的分歧，不是新的变化。
- 报告与退出码见 [`migration-import.md`](migration-import.md)。**跳过（`skipped`）不会改变退出码**，所以退出码 0 不等于门禁会通过：以 §5 为准。

把 `import.json` 与 `migration_runs` 里对应行的 `id` 一起归档；门禁会核对「这份副本摘要最近一次导入运行」是不是 `succeeded`。

## 5. 门禁 `npm run cutover:check`

```bash
LEGACY_SQLITE_PATH=/srv/backup/db-frozen.sqlite \
  DATA_DIR=/srv/legacy/data \
  FEED_STORAGE_DIR=/srv/geofeed/feeds \
  PG_DATABASE_URL='postgresql://…' \
  CUTOVER_EMAIL='ops@example.com' \
  CUTOVER_PASSWORD='…' \
  CUTOVER_BASE_URL='https://geofeed.example.com' \
  IDENTITY_MFA_KEY_ID=… IDENTITY_MFA_KEYS=… \
  CUTOVER_REPORT_PATH=/srv/cutover/check.json \
  npm run --silent cutover:check > /srv/cutover/check.stdout.json
```

它做两件事，报告把两者分开写：

1. **比对冻结副本与目标库**：账号按规范化邮箱、AS 记录按号码、Prefix 按规范 CIDR、已发布 Feed 按字节摘要。副本有而目标没有或不同 → 阻断；目标有而副本没有 → 仅告知，**永远不删**。
2. **跑上线检查**：数据库侧是登录（`CUTOVER_EMAIL`/`CUTOVER_PASSWORD`）、MFA 密钥集、双账号隔离、下架一致性；HTTP 侧是两种公开地址形态（`f_` 链接与旧数字地址）、两种 404 形态（未发布的 `f_` 记录、没有别名也没有旧文件的数字地址）、被下架记录的 404。每一项都写明「proved」——它到底证明了什么。`none`/`skipped` **不算通过**。

   隔离检查会逐个比对**已导入账号在目标库里实际持有的记录数与 Prefix 数**是否少于副本对它的期望，并要求至少有两个可用账号、且至少有一个号码被两个账号各自持有；下架检查在目标库没有任何指针时报告 `none`，而不是把「零个指针都不矛盾」当作通过。

### 什么会阻断

| kind                                                    | 含义                                                                                                                                                                                                      |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `conflict`                                              | 冻结副本里预检/计划拒绝的行：重复邮箱、同账号重复 AS 号、装不下的 AS 号或 CIDR、可疑标注、孤儿 Prefix                                                                                                     |
| `missing_account` / `missing_record` / `missing_prefix` | 冻结副本有这一行，目标库没有                                                                                                                                                                              |
| `annotation`                                            | 同一 Prefix 存在，但位置（国家/行政区/城市/邮编）与副本不同（城市名与邮编先规范化再忽略大小写比较）                                                                                                       |
| `stale_feed`                                            | 副本有已发布文件，但目标没有版本，或目标版本的摘要与文件不同                                                                                                                                              |
| `missing_feed`                                          | 目标仍在提供某个版本，而冻结副本里已经没有可读的文件                                                                                                                                                      |
| `alias`                                                 | 号码没有固定别名，或别名指向一条副本没有的记录（旧地址会读错）                                                                                                                                            |
| `import_run`                                            | 这份副本摘要从未被导入，或最近一次导入为 `failed`                                                                                                                                                         |
| 检查项                                                  | 登录失败、MFA 密文解不开、某个账号持有的记录/Prefix 少于副本、隔离无法证明（少于两个可用账号，或没有任何号码被两个账号共同持有）、下架不一致、任一 HTTP 断言失败、HTTP 检查因缺 `CUTOVER_BASE_URL` 未执行 |

仅告知（`blocking: false`）：`extra_account`、`extra_record`、`extra_prefix` —— 目标库里有、冻结副本里没有的行。它们是切换前后在新系统里真实产生的数据，不构成差异，也不会被删除。

### 报告字段

```json
{
  "schemaVersion": 1,
  "state": "succeeded",
  "source": { "path": "…", "sha256": "…副本摘要…", "sidecars": ["-wal"] },
  "checkedAt": "2026-10-27T12:00:00.000Z",
  "durationMs": 812,
  "importRun": { "id": "…", "state": "succeeded", "finishedAt": "…" },
  "counts": { "blocking": 0, "informational": 0, "byKind": { "…": 0 } },
  "differences": [],
  "checks": {
    "database": {
      "login": {
        "state": "verified",
        "blocking": false,
        "proved": "…",
        "email": "…",
        "accountStatus": "active"
      },
      "mfa": {
        "state": "verified",
        "blocking": false,
        "proved": "…",
        "enrolled": true,
        "factors": 1,
        "credentials": 1,
        "decrypted": 1
      },
      "isolation": {
        "state": "verified",
        "blocking": false,
        "proved": "…",
        "accounts": 3,
        "compared": 3,
        "sharedNumbers": 1,
        "mismatchedAccounts": 0
      },
      "takedown": {
        "state": "verified",
        "blocking": false,
        "proved": "…",
        "pointers": 2,
        "served": 1,
        "withheld": 1,
        "inconsistent": 0
      }
    },
    "http": {
      "baseUrl": "https://geofeed.example.com",
      "public": {
        "state": "verified",
        "blocking": false,
        "proved": "…",
        "url": "…",
        "status": 200
      },
      "legacy": {
        "state": "verified",
        "blocking": false,
        "proved": "…",
        "url": "…",
        "status": 200
      },
      "missing": {
        "state": "verified",
        "blocking": false,
        "proved": "…",
        "url": "…",
        "status": 404
      },
      "legacyMissing": {
        "state": "verified",
        "blocking": false,
        "proved": "…",
        "url": "…",
        "status": 404
      },
      "withheld": {
        "state": "verified",
        "blocking": false,
        "proved": "…",
        "url": "…",
        "status": 404
      }
    }
  },
  "notes": ["…"]
}
```

- `state` 为 `succeeded` 当且仅当没有阻断的 difference、也没有阻断的检查；否则 `failed`。
- `source.sha256` 与 `import.json` 的 `source.sha256` 必须相同：门禁比对的正是被导入的那份冻结副本。
- `mfa` 在目标库还没有任何 TOTP 因素时是 `none`（没有可解密的密文，不是通过也不是失败）；`isolation` 少于两个可用账号、或没有任何号码被两个账号共同持有时同样是 `none` 并阻断；`takedown` 在目标库没有任何指针时是 `none`（不是通过，但也没有可矛盾的对象，不阻断）。
- HTTP 侧的 `none` 表示库中没有可用来验证该形态的记录（例如每个记录都已发布、没有被下架记录、探测范围内每个数字地址都有旧文件）。**这种「无物可证」不会阻断，但也不算通过**，报告里看得到。
- 两种 404 形态各自断言自己的头：`f_` 未命中是 `no-store`，旧数字地址的 404 不带任何缓存头。

### 退出码

| 情况                                      | 退出码 | 输出                                                  |
| ----------------------------------------- | ------ | ----------------------------------------------------- |
| 通过（无阻断 difference、无阻断检查）     | `0`    | stdout 是完整报告；stderr 是一行 `scope=cutover` 摘要 |
| 有任一阻断 difference 或阻断检查          | `1`    | 同上；报告 `state = "failed"`                         |
| 副本读不了、`PG_DATABASE_URL` 缺失/不可用 | `1`    | stdout 为空，stderr 一行脱敏说明                      |
| `CUTOVER_BASE_URL` 不是 http(s)           | `1`    | stdout 为空，比较前就失败                             |
| `CUTOVER_REPORT_PATH` 写不了              | `1`    | 报告仍打印到 stdout，只由退出码报告路径问题           |

**只有退出码 0 的报告可以作为切换依据。** 把 `check.json`、`check.stdout.json`、`import.json` 与复核人签字一起归档。

## 6. 切换读写（需授权）

1. 决策人批准；执行人记录切换开始时间（UTC）。
2. 把流量切到新系统（反向代理 / DNS / 负载均衡按部署方式）。旧系统保持冻结只读，**不再接受任何写入**。
3. 逐条执行上线验证清单：
   - [ ] 用真实账号登录：密码后仍要求第二因素（迁移用户首次登录需完成 MFA 绑定）
   - [ ] 两个账号各自管理同号 ASN，互相看不到对方记录
   - [ ] `f_` 公开链接与新发布的版本一致，响应头为 `application/geofeed+csv` + `no-cache, must-revalidate`
   - [ ] 旧数字地址仍指向迁移记录，且与记录指针一致
   - [ ] 下架一条记录后它的两种公开地址都立即 404；解除后恢复原版本
   - [ ] `npm run backup:pg` 成功，`npm run backup:drill` 通过
   - [ ] `npm run feed:worker`、`npm run mail:worker`、`npm run feed:gc` 的定时任务已在新系统上生效
4. 复核人独立抽样 2–3 个账号与公开链接，签字确认。

## 7. 观察与旧系统保留

- 观察窗口默认 **7 天**，由决策人确认；期间新系统承接全部读写，旧系统冻结只读。
- 旧系统保留期默认 **7 天**，从切换完成起算。保留内容：旧镜像 / `dist` / `frontend/dist`、旧数据目录（含 SQLite 与 `geofeed/` 树）、nginx upstream 配置备份、冻结副本及其报告。
- 保留期内**不得**删除旧库、旧 geofeed 树或旧镜像；缩短保留期或销毁旧库需要决策人单独授权，并留下销毁清单与时间。
- 观察期内新系统的备份与演练按 [`feed-backup.md`](feed-backup.md) 执行；旧系统的 `scripts/backup.mjs` 已随 SQLite 栈于 2026-11-21 删除。

## 8. 回滚（需授权）

**绝不直接切回旧库。** 切换之后新系统已经写入数据（账号、AS 记录、Prefix、标注册、版本与指针），把流量切回旧系统等于把这些写入丢掉。正确顺序：

1. 决策人批准回滚并记录原因。
2. **先冻结新系统**：停止所有写入入口（Web 写路径、`feed:worker`、`mail:worker`）与定时任务；只读公开链接可以继续服务，也可以同时切到维护页。
3. **导出新系统增量**（冻结之后写入的全部内容），至少包括：`users`（含新增与状态变化）、`user_asns`、`prefixes`、`cities`/`zipcodes`、`feed_pointers` 与对应 `feed_versions` 的文件。用 `npm run backup:pg` 产出一份带 manifest 的备份，另附一张按账号汇总的增量清单。
4. 由决策人决定增量去向：
   - **修复后继续用新系统**（首选）：在新系统上修好问题，重新执行 §5 门禁与 §6 清单，不切回旧库。
   - **确实要回到旧系统**：把上面导出的增量逐条人工搬运回旧库（旧库结构不会自动接受新结构，必须有人核对），搬运完成并复核后，才允许把流量切回旧系统；旧系统的定时任务与写入入口在搬运完成后再打开。
5. 无论选哪条路，都要记录：回滚原因、冻结新系统的时间、增量清单、增量去向、切回时间与复核人。
6. 回滚之后新系统保持冻结，等待下一次决策；不得把它当作可以随时再切回来的副本。

> 判断标准很简单：**能不能说清楚「切换之后新系统写了什么、这些写入去了哪里」**。说不清就不允许切回。

## 9. 它不做什么

- 不冻结、不启动、不停止任何进程，不改 nginx / DNS / 负载均衡。
- 不保存授权记录，也不替任何人做「可以切流」的决定。
- 不删除目标库里的任何行，不改写任何不一致的行（只报告）。
- 不重新生成 CSV、不改写旧文件、不移动旧 geofeed 树。
- 不把 HTTP 检查当作容量证明，也不给 RPO/RTO 承诺（见 [`feed-backup.md`](feed-backup.md)）。

## 10. 验证

`tests/postgres/cutover.test.ts` 在真实 PostgreSQL 与本地 HTTP 服务上逐行跑本手册的矩阵：干净副本全绿；冻结后新增记录/Prefix、改动标注、改动 Feed 时门禁阻断，最终导入认领、追加、重发版本并记录差异（新增的 Prefix 标在目标字典已作废的 `US-CA` 上，对账照样以 `US`/`CA` 建出它并计入 `created.prefixes`）；删除映射行后重新导入只认领不复制；副本文件丢失时报告并阻断；目标多出的账号/记录/Prefix 只告知且不删除；错误密码、不可达地址与缺失 `CUTOVER_BASE_URL` 都阻断；修好之后重新通过；CLI 退出码、报告落盘与脱敏输出；副本字节与 mtime 全程不变。

`tests/postgres/migration-import.test.ts` 额外钉住「同一份冻结副本第二次运行零新增、版本数不变、跳过清单逐条相同、`differences` 为空」。

```bash
PG_TEST_DATABASE_URL=postgresql://…/geofeed_test_xxx npm run test:pg
```
