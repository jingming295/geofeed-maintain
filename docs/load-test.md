# 容量压测：分档数据与可复现证据

本切片交付 `npm run load:test`：把一份**具名档位**的数据种进一个临时 schema，用真实的读接口与生成队列跑一遍，并输出一份带着「数据量、机器、范围」的报告（FR26/NFR1）。报告的目的是记录**这台机器在这个数据量下实际发生了什么**，不是给出一个可以外推的容量承诺。

## 前置条件

- 一个专用的 PostgreSQL 测试库，库名必须以 `geofeed_test_` 开头：`PG_TEST_DATABASE_URL=postgresql://…/geofeed_test_foundation`。缺失或库名不符时，命令在**任何写入之前**以非 0 退出，且不回显 URL、用户名或口令。
- 需要 `drizzle/` 下的迁移可用（脚本自建临时 schema 并在其中执行迁移）。
- 不需要 `DATA_DIR`、`FEED_STORAGE_DIR`、`SESSION_SECRET`、SMTP 或 RIPE 的任何凭据：版本文件写进 `mkdtemp` 出来的临时目录，上游是本地 stub，会话由脚本在临时 schema 内直接签发。

## 运行

```bash
# 典型档
PG_TEST_DATABASE_URL=postgresql://…/geofeed_test_foundation npm run load:test

# 上界档（本机可种下的最大档位，见下文）
PG_TEST_DATABASE_URL=… LOAD_PROFILE=upper npm run load:test

# 保留 JSON 报告；标准输出仍会打印同一份 JSON，人读摘要走标准错误
PG_TEST_DATABASE_URL=… LOAD_PROFILE=typical LOAD_REPORT_PATH=/tmp/load-typical.json npm run load:test
```

> `npm run` 会往标准输出打自己的两行横幅，所以要让文件里只有 JSON，请用 `LOAD_REPORT_PATH`，或直接 `npx tsx scripts/load-test.ts > report.json`。

| 变量                   | 默认      | 含义                                                                                     |
| ---------------------- | --------- | ---------------------------------------------------------------------------------------- |
| `PG_TEST_DATABASE_URL` | 必填      | 必须在 `geofeed_test_*` 库；否则在任何写入前失败，消息脱敏                               |
| `LOAD_PROFILE`         | `typical` | `typical` 或 `upper`；未知值直接失败，不开始运行                                         |
| `LOAD_REPORT_PATH`     | 未设置    | 报告 JSON 的落盘路径（`0600`）；写失败时标准输出仍给出 JSON，退出码为 1                  |
| `LOAD_STUB_DELAY_MS`   | `0`       | 本地上游 stub 的固定延迟（0..120000）。设为接近 60000 即为「慢上游」场景，超时会计入任务 |

退出码：0 表示跑完并清理干净；1 表示配置、数据库或清理失败（此时消息里会点名需要人工删除的 schema 或目录）。

`LOAD_STUB_DELAY_MS=59000` 跑 `typical` 已实测：20 个任务全部 `deadline_exceeded`、`publishedVersions` 为 0（没有任何版本行），整轮约 60 秒——即「超时只留下失败记录，不发布」。这一档不写进 §17.2.1 的容量记录，因为它测的是期限而不是容量。

## 两个档位

档位在 `src/infra/loadtest/profiles.ts` 里写成明确的计数，不从机器规格推导：

| 档位      | 账号 | 每账号 ASN | 每记录 Prefix | 生成账号记录 | 每记录可发布 Prefix | Prefix 合计 |
| --------- | ---- | ---------- | ------------- | ------------ | ------------------- | ----------- |
| `typical` | 20   | 10         | 200           | 20           | 40                  | 40,800      |
| `upper`   | 100  | 20         | 500           | 20           | 100                 | 1,002,000   |

- 只有**生成账号**的 20 条记录带国家标注（每档 40 / 100 条），其余 Prefix 不加标注。一次生成会对每条被标注的 Prefix 向上游问一次 `prefix-overview`（`expand()` 对每个源行都要问，/24 只是意味着不必再展开成更多行），所以任务段测到的是「排队 + 每条标注 Prefix 的一次 stub 请求 + 读数据源 + 写文件 + 提交」。标注条数因此写进档位：条数越多，任务段越是在测上游往返而不是队列与提交；不限量地标注会让 20 个任务全部撞上 60 秒预算。读接口分页不受影响——有没有国家标注都要走同一批行。
- 合成 Prefix 全部取自 RFC 2544 的 `198.18.0.0/15`（`198.18.0.0/24` … `198.19.255.0/24`，共 512 个 /24），所以单条记录最多 512 个 Prefix；超过时档位校验直接拒绝，而不是悄悄少种。
- `upper` 是「本机能在几分钟内种下并跑完」的最大档（`typical` 约 2.5 s、`upper` 约 30 s 一轮），不是文档里的设计上界。上界见下一节。

## 与设计上界的差距

产品规则记录的设计目标是 **≈1000 用户 × 每人 20 个 ASN × 每记录 5000 个 Prefix（≈1 亿条 Prefix 行）与约 20 个同时任务**。本机无法种下 1 亿行，因此：

- **20 个并发生成**是真实执行的（每档都是 20 条记录、20 个不同幂等键、20 个 worker 池并发领取）。
- **数据量**只到 1,002,000 行（约为设计 Prefix 体量的 1.002%），报告里 `targets.notReached` 的 `design-scale` 条目会写出已种量占设计量的百分比，并明确「高于已种量的一切都未测量」。
- 报告不会把 `upper` 档写成「达到设计容量」。想覆盖更大的量，只能换一台能种下的机器再跑一次，而不是改报告文字。

## 报告里有什么

| 字段          | 内容                                                                                                                             |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `profile`     | 本次运行的档位定义（账号、每账号 ASN、每记录 Prefix、每记录可发布 Prefix）                                                       |
| `dataset`     | 种完后从表里 `count(*)` 出来的实际量：账号、ASN 记录、Prefix、带标注的 Prefix、生成账号的记录数                                  |
| `environment` | node 版本、平台、CPU 型号与核数、总内存、`current_database()`、PostgreSQL 版本、部署会用的存储根、worker 模型、stub 延迟与请求数 |
| `scratch`     | 本次的临时 schema 名与临时 Feed 目录，以及两者是否已删除                                                                         |
| `scope`       | 一句话说明所有计时都是 in-process（同机、进程内），并列出**未测量**的项                                                          |
| `reads`       | 每个接口的 P50/P95、每条响应的条数、状态码数组；没有页大小的接口单列在 `unpaginated`                                             |
| `jobs`        | 20 次生成的成功率、超时比例、失败码分布、排队与点击到发布的分布、worker 抛错数、实际写下的版本行数                               |
| `bottleneck`  | P95 最慢的读接口、返回行数最多的无分页响应、排队占点击到发布 P50 的比例                                                          |
| `targets`     | `reached` 与 `notReached` 分开：只有本次真的测到的目标才会出现在 `reached`                                                       |
| `durationMs`  | 整轮耗时（含建表、种数据、测量与清理）                                                                                           |

测量口径：

- **百分位是数出来的**：最近秩（nearest rank）取已记录样本，不做插值、不做模型估计。`min ≤ p50 ≤ p95 ≤ max` 恒成立。
- **每条响应都记条数**：分页接口每条样本都带它实际返回的行数，所以「悄悄返回全量」会在报告里露出（`ignoresPageSize`，并进入 `notReached`）。
- **任务段的时间来自 `feed_jobs`**：排队 = `started_at − received_at`，点击到发布 = `finished_at − received_at`，超时比例 = `failure_code = 'deadline_exceeded'` 的条数 ÷ 20。这些是数据库自己的时间戳，不是脚本的秒表。
- **没有页大小的接口**（`GET /api/manage/asns`、`GET /api/admin/users/<id>/resources`、`GET /api/manage/asns/<id>/feed-versions`）按其真实行为记录：报告列出它们每次返回多少行，并标记为 unbounded；`feed-versions` 另有五版保留上限作为天然边界。

## 数字不包含什么

- **HTTP/TLS/浏览器/网络往返**：所有调用都是进程内直接调用接口处理函数，与数据库同机。这里的 P95 不是端到端延迟，也不该被写成端到端延迟。
- **真实 RIPE 延迟**：上游是本地 stub，所以任务段测的是「排队 + 每条标注 Prefix 的一次 stub 请求 + 读数据源 + 写文件 + 提交」；stub 回答的是一张固定的小 JSON，没有外网 RTT、重试退避或与真实 prefix-overview 同规模的响应体。用 `LOAD_STUB_DELAY_MS` 可以把上游变慢，但那是受控的固定延迟，不是外网波动。
- **密码与 MFA 交换**：会话由脚本在临时 schema 内直接签发（与既有测试夹具同一条路径），认证路径由身份相关套件覆盖。
- **多会话并发**：读样本是一次一条串行采样，不是多用户同时点击。
- **高于已种数据量的一切**：见上一节。

## 清理与失败

- 每次运行都在一个新的 `loadtest_<档位>_<uuid>` schema 里进行，结束（含异常）时 `DROP SCHEMA … CASCADE` 并删除临时 Feed 目录。删除后会再查一次 `pg_namespace` 与 `stat` 复核；复核不过就以非 0 退出并点名要人工删除的对象——脚本不会留下 schema 或行。
- 只写 `geofeed_test_*` 库：`readPostgresConfig(…, "test")` 在连接前就拒绝其它库名。

## 相关文件

- `src/infra/loadtest/profiles.ts` — 档位定义与批量种数据（`generate_series`/`unnest`）
- `src/infra/loadtest/measure.ts` — 样本收集、最近秩百分位、资源事实
- `src/infra/loadtest/run.ts` — 读接口测量、二十个并发生成、报告组装
- `scripts/load-test.ts` — `npm run load:test`
- `tests/postgres/load-test.test.ts` — 小档位端到端：报告字段、百分位单调、分页条数、二十任务段、清理与拒绝路径
