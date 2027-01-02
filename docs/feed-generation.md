# 点击生成与 60 秒期限

本切片交付“点击 Generate”之后发生的全部服务端工作（FR25）：一个持久化的生成任务、服务端时间锚点、含排队在内的 60 秒期限、一次性 worker 生成不可变版本文件，以及一个可轮询的单任务接口。自 3.3 起，同一次完成事务还会把成功版本发布出去：任务在期限内成功且授权未变时，新版本成为 `successful` 并成为该记录的当前指针，公开链接随即提供新内容；失败、超时或被撤销的结果不改变公开内容，链接继续提供上一成功版本（见下文“发布”）。自 3.4 起，同一个事务还执行五版保留，并新增 owner 作用域的版本列表与“只换指针”的恢复接口（见下文“版本列表与恢复”）。

## 前置条件

- 已按 [PostgreSQL 基础层](postgresql-foundation.md) 迁移数据库；`drizzle/0010_*.sql` 新增 `feed_jobs`，不含数据。
- Web 侧需要与[数据库会话](postgresql-sessions.md)相同的配置：PostgreSQL 连接、`IDENTITY_ORIGIN`、`SESSION_SECRET`（锚点签名用同一个服务端密钥）。缺任一项时接口返回脱敏 `503`。另外两项可选：`FEED_STORAGE_DIR`（或 `DATA_DIR`）要与 worker 的相同，`FEED_STORAGE_MIN_FREE_MB` 改磁盘空间下限（见下文“磁盘空间下限”）。
- worker 侧需要 `PG_DATABASE_URL`、`FEED_STORAGE_DIR`（或 `DATA_DIR`，默认 `<DATA_DIR>/feeds`），以及可选的 `RIPE_TIMEOUT_MS`（默认 `15000`，100..120000）、`RIPE_MAX_RETRY`（默认 `3`，1..5）、`RIPE_SOURCE_APP`（每个 RIPEstat 请求带的 `sourceapp`，默认 `geofeed-maintain`，1–64 个字母、数字、`-` 或 `_`）与 `FEED_JOB_LEASE_MS`（租约长度，默认 `12000`，1000..60000）。worker 不读 `@/server/config`，所以不需要 `SESSION_SECRET`。

## 路由

| 方法与路径                                                        | 作用                                                                                              |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `GET /api/manage/asns/<asnId>/feed-jobs/anchor`                   | 服务器时间锚点：服务器时间、TTL、点击预算                                                         |
| `GET /api/manage/asns/<asnId>/feed-jobs`                          | 该记录仍在进行（排队或运行、未过期限）的任务，没有则 `null`，附数据库时间；页面刷新后靠它接着跟进 |
| `POST /api/manage/asns/<asnId>/feed-jobs`                         | 一次生成点击；同幂等键返回原任务，不新建、不延长期限                                              |
| `GET /api/manage/asns/<asnId>/feed-jobs/<jobId>`                  | 轮询一个任务的状态、期限与失败码                                                                  |
| `GET /api/manage/asns/<asnId>/feed-versions`                      | 该记录保留的版本列表：当前版 + 最多 4 个较新成功版                                                |
| `POST /api/manage/asns/<asnId>/feed-versions/<versionId>/restore` | 恢复一个保留版本：只移动公开指针                                                                  |

所有路由都要求 `full` 会话并且记录属于调用者：他人的或未知的 `asnId`、`jobId`、`versionId` 一律 `404 {"code":"not_found"}`，且未知、他人、跨记录、已被淘汰四种情况共用同一个字节级相同的响应体。所有响应（含失败）都带 `Cache-Control: no-store`。写请求的顺序是 `Origin` → Cookie → 正文：跨站 `Origin` 在读取正文前返回 `403`，超过 8 KB 的正文返回 `413`，两者都不会产生任何写入。恢复的正文必须是空对象 `{}`：版本只由路径指定，不接受第二个来源。

| 状态                     | 场景                                                                                     |
| ------------------------ | ---------------------------------------------------------------------------------------- |
| 200 / 202                | 锚点、版本列表与轮询 `200`；一次点击被接受 `202`；恢复成功 `200`                         |
| 400 `invalid_request`    | 路径或正文不合法（未知字段、非 uuid、幂等键形状不符、恢复正文非空）                      |
| 401 `unauthenticated`    | 缺少或无效 Cookie                                                                        |
| 403 `origin_not_allowed` | 写路径的 `Origin` 缺失或不匹配（与权限 `403` 用不同 `code` 区分）                        |
| 403 `forbidden`          | 会话不是 `full`（需先完成两步验证）或已被撤销                                            |
| 404 `not_found`          | 他人的或未知的记录/任务/版本、已淘汰的版本、被下架或软删的记录：同一个字节级相同的响应体 |
| 409 `stale_anchor`       | 锚点超过 15 秒或来自未来                                                                 |
| 413 `body_too_large`     | 正文超过 8 KB，在读取正文前拒绝                                                          |
| 429 `rate_limited`       | 本账号 15 分钟内第 61 个及以后的新任务，或第 601 个及以后的请求（见下文“点击限流”），`Retry-After` 为到重试能过为止的秒数 |
| 503 `storage_low`        | 存版本文件的磁盘剩余空间低于下限，而这次点击会新建任务（见下文“磁盘空间下限”）           |
| 503 `unavailable`        | 配置缺失、数据库不可用等基础设施故障：脱敏响应体，不回显 SQL、路径或版本 ID              |

## 点击限流

新任务按**本账号**限 60 个 / 15 分钟，每个已登录的生成请求另按**本账号**限 600 个 / 15 分钟（固定窗口，从窗口内第一次记账起算），都与 prefix 同步的桶分开计数（60 为 2026-11-21、600 为 2026-11-25 所有者的决定，AD-14/CAP-7）。没有全站上限（2026-11-25 所有者的决定，取消 2026-11-22 的全站 300 个）：它让两三个新账号就能把所有人锁在外面；打到 RIPEstat 的量由另一次构建的并发限制负责。计数用身份层同一张 `identity_rate_counters` 和同一条原子 upsert（`src/infra/db/rate-limit.ts` 的 `countBuckets`，`PostgresCredentials.throttle` 也走它），桶名 `publish:account:<sha256(user_id)>`（新任务）与 `publish:requests:account:<sha256(user_id)>`（请求），额度在 `taskLimits` / `taskRequestLimits`。不设来源桶，只有身份接口按 IP 计。

- **每个请求先记一次请求**（2026-11-25，`TaskLimiter.admit`）：Origin 与 Cookie 通过之后、读正文之前，自成一条语句提交，不管这次点击最后得到什么（新任务、重放、加入在途任务、`400`、`404`、`409`、`503 storage_low`）；被拒的一次也算。它只用来兜住不开始新工作的点击。
- **只在真的开始新工作时记新任务**（2026-11-22 所有者的决定）：在入队事务里、即将插入 `feed_jobs` 新行的那一刻记本账号的 publish 桶（`FeedJobStore.enqueue` 的 `beforeInsert`，`TaskLimiter.charge`）。所以同幂等键的重放（返回原任务）、在途任务的加入（记录已有 queued/running 任务时的新点击），以及一切被拒的点击（`400`、`404`、`409`、`503 storage_low`）都不记。Overview 待发布卡在 `409 stale_anchor` 后会用同一个幂等键、新锚点重提一次：被拒的那次不记，重提插入任务时记一次，所以这样一次点击总共只记一个新任务（两个请求）。同账号的并发点击在授权事务锁住的 users 行上排队，所以"先查已有任务再记账"看得到彼此。
- **被拒的新任务哪里都不记**：`charge` 总在入队事务里，超限（或之后任何失败）回滚时一并撤销。计数先于插入，并发点击也不会越过上限。
- 新任务只对 `full` 会话记账：未撤销、未过期、`auth_version` 为当前，且已完成两步验证（2026-11-22 所有者的决定：只拿到密码的人不能把所有者一直顶在上限）。还没完成两步验证的活会话（`email_pending`、`password_verified`）的请求记在它自己的桶（`publish:requests:session:<token 摘要>`，同样 600 个），不碰账号的任何桶，未超限时由入队事务答 `403 forbidden`、不建任务；它们的第二步由身份层两步验证接口自己的计数限制。缺少、撤销、过期或版本已变的 Cookie 在读正文前答 `401`，不碰任何计数。
- 超限（两种都是）：`429 {"code":"rate_limited","message":"Too many publishes. Try again in N minutes."}`；`Retry-After` 是到重试能过为止的秒数（这次碰到的、已到上限的桶里剩余最长的，至少 1），`N` 为 `Retry-After / 60` 向上取整，1 写作 "1 minute"；`no-store`；不建任务、不写版本、不调 RIPE。My ASNs 的 Publish 与 Overview 待发布卡的 Publish 按状态码、`code` 与 `Retry-After` 自己拼这句显示为状态行，不读服务端文案：`rate_limited` 是上面那句，其他 429（没有正文、代理给的、旧版本的 `site_busy`）写 "Publishing is busy right now. Try again in N minutes."；没有可用的 `Retry-After` 时 N 写 15。
- 不限流：锚点、在途任务、轮询、版本列表、恢复。它们不建版本、不调上游。旧 SQLite 的 `/api/asn/rebuildfeed` 已于 2026-11-21 下线。

## 磁盘空间下限

存版本文件的磁盘（`FEED_STORAGE_DIR` 所在的文件系统）剩余空间低于下限时，不开始新的发布：版本文件是这个系统里唯一能被人靠不停点击写满磁盘的东西（红队 E6-F5）。2026-12-30 起下限跟着磁盘的大小走；此前固定是 2 GiB，总共只有 1 GiB 的磁盘一次都发布不了。检查在 `src/infra/feed-store/watermark.ts` 的 `storageShortage`。

- **默认的下限**：磁盘总量的四分之一，最多 2 GiB。1 GiB 的磁盘是 256 MiB，4 GiB 的是 1 GiB，8 GiB 及以上的是 2 GiB。总量与剩余就是 `df` 显示的 Size 与 Avail，剩余刚好等于下限时还能发布。
- **自己定下限**：`FEED_STORAGE_MIN_FREE_MB`，单位 MiB，可以带小数，写多少就是多少（比磁盘还大时每次都拒绝）；`0` 关掉这项检查。空着、只有空格、负数或不是数字，都当作没有设。只有 Web 应用读它，改了要重启 Web 应用。
- **只拒绝会新建任务的点击**：判断与记新任务在同一处（入队事务里、即将插入 `feed_jobs` 新行的那一刻），先看磁盘再记账。同幂等键的重放、加入在途任务的点击照常 `202`，其他的拒绝照旧。已经在排队或运行的任务照常做完，恢复不受限制，`/api/health` 也不看它。剩余空间在事务开始之前就量好：网络盘上的 `statfs` 可能卡住，放在事务里会一直占着账号的行锁。
- **应答**：`503 {"code":"storage_low","message":"This site is low on storage space, so nothing was published. Public content is unchanged. Contact the administrator."}`，`no-store`，不说还剩多少，也不说是哪个目录。不建任务，不记新任务（请求照记一次）。腾出空间以后不用重启，下一次点击就能发布。
- **读不出剩余空间时放行**（目录还没建、没有权限）：真有问题，由写文件的那一步报出来，任务记 `generation_failed`。

每拒绝一次，Web 应用的日志多一行，搜 `storage_low` 就能找到：

```json
{
  "at": "2026-12-30T08:00:00.000Z",
  "scope": "feed-jobs",
  "event": "storage_low",
  "freeMiB": 255,
  "floorMiB": 256,
  "totalMiB": 1024,
  "directory": "/data/feeds",
  "setting": "FEED_STORAGE_MIN_FREE_MB"
}
```

剩余、下限、总量就是这次判断用的那三个数，单位 MiB，写成整数：剩余与总量舍去小数，下限进一，所以 `freeMiB` 总是小于 `floorMiB`。`directory` 是量的那个目录，`setting` 是改下限的设置。这一行从不写账号、邮箱或 AS 号。

看到页面上那句话或日志里这一行，有四种办法：

1. 换一块更大的磁盘，或把现在这块扩大；
2. 运行一次版本回收，删掉被淘汰满一小时（宽限期的默认值）的版本文件和没有任何版本行引用的目录：在源码目录里是 `npm run feed:gc`；镜像与打包好的构建里没有这条命令，是 `node worker/feed-gc.mjs`（见[同机备份、版本回收与恢复演练](feed-backup.md)）；
3. 删掉或移走同一块磁盘上的其他文件，例如旧的备份；
4. 把 `FEED_STORAGE_MIN_FREE_MB` 设得低一些。要留余地：磁盘真的写满时，发布以 `generation_failed` 失败，同一块磁盘上的数据库也写不进去。

## 期限与锚点

期限只由服务端决定：

- 入队时用**一条 SQL** 取一次 `clock_timestamp()` 作为 `received_at`，并写入 `deadline_at = received_at + 60 秒`；因此排队时间天然计入预算，客户端无法提供或延长期限。
- 锚点是 `<签发毫秒>.<HMAC>`，用 `SESSION_SECRET` 签名。浏览器**不要求自己的时钟准确**：取锚点时用这次往返的中点估出服务器比本机快或慢多少，之后锚点是否过期、轮询何时到 `deadlineAt`，都按估出的服务器时间判断，所以设备时钟偏几秒、甚至服务器自己没对时，都不会挡住发布。服务端拒绝签发超过 15 秒（`feedAnchorTtlMs`）的锚点，避免一个久置的标签页启动一个“出生即过期”的任务。锚点从不授权任何东西：即使被伪造，期限仍然从服务端的接收时间算起。
- 幂等键与记录绑定：同一 `(user_asn_id, idempotency_key)` 永远返回同一行、同一 `deadlineAt`，不产生第二条；同一个键换一条 ASN 属于客户端错误，返回 `400 {"code":"invalid_request"}`。
- 每条记录同时只有一个非终态任务（AD-10）：一个**不同**的幂等键在该记录已有 `queued`/`running` 任务时会加入那个任务，返回它的 id 与原期限，而不是再起一次生成（`feed_jobs_active_unique` 部分唯一索引）。该任务结束后，新的点击才会创建新任务。
- 读接口按数据库时钟执行“读即清扫”：`queued`/`running` 的任务一旦越过 `deadline_at`，本次读取就把它置为 `failed`/`deadline_exceeded` 并返回该终态，因此轮询不需要等 worker 运行，界面也不会无限显示 running。
- 入队同样按数据库时钟清理：本记录已越过 `deadline_at` 的 `queued`/`running` 任务先被置为 `failed`/`deadline_exceeded`，而在飞任务的查找只接受 `deadline_at` 尚未过去的行。因此再次点击不会加入一个注定失败的任务，也就不会让用户重复经历一次必然超时的等待。
- 状态判断只用数据库时钟：`enqueue` 与 `read` 在返回任务行的同一个事务里各取一次 `clock_timestamp()`，界面拿它判断“是否已过期”。若用 Web 进程自己的时钟，几秒偏移就足以让页面说“未发布”而 worker 随后照样发布。
- 入队时同时记下**请求者的 `auth_version`、记录所有者的 `auth_version` 与记录的 `revision`**；提交时在锁内复核，任一发生变化、账号被停用/软删、记录被软删或记录被 `moderation_block` 下架，本次产出既不登记为版本，也不改变公开指针（AD-7）。入队本身也用同一个记录权限谓词（`src/infra/db/feed-access.ts` 的 `recordAuthority`，公开读取、恢复与完成事务都用它）：被下架或账号已停用的记录在点击时就得到 `404`，而不是先花掉一分钟上游预算再在提交时被拒绝。管理员的独立下架与解除（`POST /api/admin/users/[userId]/asns/[asnId]/block` 与 `…/unblock`）在同一事务里翻转 `moderation_block` 并**递增同一条记录的 `revision`**，所以在 block 之前入队的任务提交时看到修订已变，只会 `stale` 失败——即使管理员在它完成前就解除了下架，那一版也永远不会被登记或上指针。

## 任务状态与失败码

`feed_jobs.state ∈ queued | running | succeeded | failed`。失败码有四个，均来自服务端判断：

| 失败码                 | 含义                                                                                       |
| ---------------------- | ------------------------------------------------------------------------------------------ |
| `upstream_unavailable` | 上游注册表读不到：连接被拒、不可达、非 2xx，或单次请求超时。worker 换机器/等一会儿重试即可 |
| `deadline_exceeded`    | 60 秒内没有完成（含排队、RIPE、校验、写文件与提交等待）；不产生版本行                      |
| `generation_failed`    | 生成本身失败：响应不可解析、前缀过宽、超过行上限、空结果、读源或写文件失败                 |
| `stale`                | 提交被拒：生成期间记录或账号变了（记录修订、任一方 `auth_version`、账号停用、下架）；Feed 本身没问题，再发布一次即可带上改动 |

四者的分界：任务自己的 60 秒预算被中止 → `deadline_exceeded`；适配器把**传输层**故障（连接被拒/不可达、非 2xx、单次请求超时）抛成 `UpstreamUnavailable` → `upstream_unavailable`；完成事务答 `stale`（见下文“发布”）→ `stale`，答 `lost` 仍记 `deadline_exceeded`；其余（响应到达但不可解析、前缀过宽、行数超限、空结果、读源、写文件）→ `generation_failed`。`fail()` 里期限优先：提交被拒为 `stale`、但在记失败之前期限已过的任务，记的是 `deadline_exceeded`。`stale` 由迁移 `0025` 加进 `feed_jobs_failure_code` 约束（2026-11-25 所有者的决定，此前它记为 `generation_failed`，所有者看到的是 "Publishing failed"）；两处发布界面按 `failureCode` 给它自己的一句——待发布卡 "This record changed while publishing, so nothing was published. Public content is unchanged. Publish again to include the change."，My ASNs "This record changed while publishing, so nothing was published, and the current feed is unchanged. Publish again to include the change."；不认识的码（新旧版本混跑时）照旧显示 "Publishing stopped"。`src/infra/ripe/prefix-overview.ts` 负责这个标注，`generate.ts` 只读它，不会把每个 throw 都当成上游故障。因此“RIPE 挂了”和“这份 Feed 生成不出来”在任务行上就是两个不同的码，而 `jobStateFor` / 读接口的“读即清扫”仍然只把越过期限的任务判成 `deadline_exceeded`。

数据库约束把状态与字段绑死：`running ⇔ lease_until IS NOT NULL`、`failed ⇔ failure_code IS NOT NULL`、终态 ⇔ `finished_at IS NOT NULL`、`succeeded ⇔ version_id IS NOT NULL`（其余状态不得有版本），且 `deadline_at > received_at`。三条版本/署名列为正数：`requester_auth_version`、`owner_auth_version`、`record_revision`。

## Worker

```bash
PG_DATABASE_URL=... FEED_STORAGE_DIR=/srv/geofeed/feeds npm run feed:worker
```

生产环境建议通过进程管理器常驻运行 `scripts/feed-worker.ts --loop`（可使用 `npm run build:worker` 将 worker 打包为 `.next/standalone/worker/feed-worker.mjs` 与应用同构建运行）；本地开发可直接用 `npm run feed:worker`。`--loop` 模式每 1.5 秒发起一次同样的单任务运行，最多 3 个并行（`FEED_WORKER_TICK_MS`、`FEED_WORKER_CONCURRENCY`），收到 SIGTERM 后等进行中的任务结束再退出。`--loop` 模式还顺带做一件与发布无关的事：启动时和每小时一次，抹掉满 30 天的没验证和被管理员删除的账号；它有自己的连接和循环，不占发布的名额，日志是另一个 `scope`（[account-cleanup.md](account-cleanup.md)）。

一次运行只领取并处理**一个**任务（与 `mail:worker` 的批量不同：每个点击有自己的期限，排队到别的记录后面没有意义）。领取先取**剩余预算最多**的任务（`ORDER BY deadline_at DESC, id`，2026-11-25 所有者的决定，此前按 `received_at` 先到先得）：每个任务都从接收起算同样的 60 秒，积压时最老的那个最可能反正赶不上期限，先做它只会把名额花在一个大概率的失败上，并让排在后面的新任务也一起过期。租约已过期、等待接管的 `running` 任务照样可被领取，按它自己的期限排在同一个顺序里。部分索引 `feed_jobs_deadline_active_idx`（`deadline_at`，只含 `queued`/`running`，迁移 `0025`）服务这次扫描与 worker 的全表清扫：这两处的期限比较用 `statement_timestamp()`（同一语句内稳定，能作索引条件；易变的 `clock_timestamp()` 不能），租约判断与 `UPDATE` 仍读 `clock_timestamp()`。入队与轮询里的过期判断按记录（轮询再加任务 id）找到那几行，不走这个索引。领取是一条短事务里的 `FOR UPDATE SKIP LOCKED`，同时把 `attempts` 加一，并给这次领取一个**短租约**（`FEED_JOB_LEASE_MS`，默认 60 秒预算的五分之一，即 12 秒；由 `LEAST(now + 租约, deadline_at)` 算，永不越过期限）。`attempts` 既是重试计数也是 fence，只有当前那次 attempt 能在租约有效且未过期时提交：

1. 先清扫所有越过期限的任务，被领取的任务必须仍在期限内；
2. 读取该记录**活跃且有国家**的前缀（`route_active` 且 `country_code IS NOT NULL`），连同行政区代码、城市与邮编名称，以及国家或地区、地区是否已被字典作废；字典里已作废的代码不打印（epic 10 故事 2，见 [字典跟随 ISO 3166](admin-dictionary.md)）：作废的地区写空、国家与城市邮编照常（`cidr,HK,,city,postal`）；作废的国家或地区位置四列全空（`cidr,,,,`），不论地区是否作废，城市与邮编也不打印——RFC 8805 明确的「不要定位」就是位置各列全空（审查发现 A4，所有者 2026-11-19 的决定，取代故事 2 R4 的「作废的国家连同地区写空」）。规则只写在一处：`src/modules/publication/domain/feed.ts` 的 `printedLocation`（连同唯一的 `clean`）。`src/infra/db/feed-source.ts`（worker 与待发布块共用这一个读取）只读存着的代码、名称与两个作废标记，交给它打印；Overview 检查卡那一行（`src/infra/db/strip-prefix.ts` 的 `stripPrefixViewOf`）也经它打印。任一方不再经过它、或自己写一条 CASE，`tests/client/printed-location.test.ts` 就失败。前缀本身保留原来的代码，恢复后照常打印；
3. IPv4 按旧算法展开为 `/24`（`/8` 为下限），IPv6 原样输出（含嵌套父子前缀共存，由 RFC 8805 最长前缀匹配决定优先级），输出五列 `prefix,country,region,city,postal`、CRLF、确定顺序；
4. 把 CSV 写成 `FEED_STORAGE_DIR/<version id>/geofeed.csv`：先写临时文件、`fsync` 文件、原子改名，再 `fsync` 目录；
5. 在一个事务内按 users → 记录 → 任务加锁、复核 fence/租约/期限与入队时记下的版本/修订，把版本置为 `successful`、把 `feed_pointers` 指向它、写一条 `publish_feed` 审计，并把任务置为 `succeeded`（见下节）。

运行期间 worker 每 **租约的四分之一**（默认 3 秒）用 `renew` 续租，续租只由持有该任务的那次 attempt 发起、只延长到 `deadline_at` 为止：被 `kill -9` 的 worker 不再续租，它的任务在租约到期后（默认约 12 秒，远早于 60 秒期限）就能被下一个 worker 重新领取。重新领取会再 `attempts + 1`，所以两次 attempt 里只有最后一次能提交——被抢的任务**最多发布一次**，前一次的结果在提交时只会得到 `lost`。续租返回空（说明任务已被别人接管、已结束或租约已过期）时，worker 立刻中止本次运行，不会去写一个注定被拒绝的版本。

任何一步发现期限已过或 fence 已失效，都不写版本行、也不动指针；已写出的文件会被删除，因此失败的任务不会留下可被误认作版本的产物。期限仍是任务的唯一终点：租约只决定“谁还在做”，期限决定“还做不做”。若提交本身在返回途中失败，worker 会先重读任务，只有确认该版本没有被记录时才删除文件。

## 发布

公开内容只在 `FeedJobQueue.complete` 的**完成事务**里改变。该事务按 AD-7 的顺序加锁：先按 UUID 排序锁住记录所有者与请求者的 `users` 行（`FOR KEY SHARE`），再锁记录行，最后锁任务行。`users` 行必须最先锁：发布审计行的外键要在那里取 `FOR KEY SHARE`，而每个授权事务都先以 `FOR UPDATE` 持有它再取记录行，所以锁完记录再去等 `users` 行会与所有者的一次保存互相死锁。锁齐之后用数据库时钟复核四项条件：

1. **期限**：`deadline_at` 尚未过去；
2. **租约与 fence**：本次 attempt 的 `attempts` 仍是任务的当前值，`lease_until` 未过期（worker 运行期间会续租，见上节）；
3. **授权**：请求者与记录所有者的 `auth_version` 都仍等于入队时记下的值，两个账号都 `active` 且未软删，记录本身未软删且未被 `moderation_block` 下架；
4. **记录修订**：记录的 `revision` 仍是入队时的那一个。

四项全部成立时，**同一个事务**内插入 `feed_versions` 行并置为 `successful`、用比较交换更新该记录的 `feed_pointers`（首次发布插入指针行，之后 `UPDATE … WHERE user_asn_id = $1 AND version_id = $old`，行数不符即回滚）、把超出保留集合的旧版本标为 `deleting`、写一条 `publish_feed` 审计，最后把任务置为 `succeeded`。四项只要有一项不成立就整体回滚：不写版本行、不写审计、`feed_pointers` 保持原样（`lost` 表示期限/租约/fence 已失效，`stale` 表示授权、下架状态或记录修订已变），worker 随后删除已写出的文件。因此：

- 生成失败、超过期限、被别的 attempt 抢占或授权/修订发生变化的任务，**不会**改变公开内容；公开链接继续提供上一成功版本。
- 首次发布创建 `feed_pointers` 行，之后的成功替换指针；旧版本的行与不可变文件从不被改写，3.4 的恢复只需把指针换回去。
- **字节相同不开新版本**（红队 E6-F5）：生成出的字节与当前版的 `content_sha256` 相同时，`completeUnchanged` 在同样的锁与四项复核下（另在锁内重读指针的摘要，变了就 `stale`）把任务置为 `succeeded`、`version_id` 指向当前版，不写版本行、不动指针、不标 `deleting`、不写审计，只让当前版的 `input_revision` 追上记录的，草稿标记因此消失（`tests/postgres/feed-dedup-watermark.test.ts`）。标注改过、打印出的文件却一行没变的记录（把作废的地区换成 No subdivision——作废的地区本来就打印为空；改了又改回去；迁移导入后还没真正发布过的）可以靠这一步离开草稿；除了迁移导入后还没真正发布过的，按一次 Sync 也会离开（同步以后会比文件，见 [同步以后是不是草稿](prefix-sync.md#同步以后是不是草稿)）。Overview 的待发布卡在这种情况下照样给出 Publish（不带版本号），状态条写 "Publishing changes no lines — the live version already matches your annotations."，成功后 toast 说文件没变、公开链接仍是当前版，不带 Restore（2026-12-10 所有者的报告：此前卡片藏起了按钮，句子却一直说 "One draft is waiting."；判断在 `pending-diff-card.tsx` 的 `publishOffer` 与 `pending-diff-actions.tsx` 的 `publishedNotice`，`tests/client/pending-diff-seam.test.ts`）。
- **保留五个成功版本**：每条记录只保留指针指向的那一版加上最新的 4 个其他成功版（FR18）。超出集合的版本在这个事务里被标成 `deleting`——只标记，不删行也不删文件（物理 GC 与备份屏障属 Epic 6），所以正在读取旧字节的请求不会变成 404，而 `deleting` 版本从此既不在列表里也不能被恢复。
- **审计**：完成事务的每次发布与所有者的每次恢复（指针确实移动时）各恰好一条 `identity_audit_events`，与指针移动同一事务提交，审计写不进去就整体回滚（什么都没发布，任务也没有成功）。发布是 `action = publish_feed`，actor 为任务的请求者、target 为记录所有者，`metadata = {asnId, asNumber, versionId, version, previousVersionId, jobId}`，首次发布的 `previousVersionId` 为 `null`。失败、`lost`、`stale` 的任务不写；迁移导入也不写（它发布的是旧系统已经发布过的内容）。审计不引用记录，所以记录被硬删除后仍可读。Operator log 不读这些行，显示不变。
- 记录的 `revision` 由所有 feed 输入写入递增：所有者标注、管理员代改标注，以及同步时填了位置的前缀不见了或回来了，都在同一事务里 `revision = revision + 1`（同步的其他写入不进公开文件，不递增）；同步随后比出公开文件会变、而记录还不是草稿时也递增一次。手动恢复在指针确实移动时也一样，管理员的单条下架与解除（block/unblock）同样在改变状态的那次写里递增。平台管理员应用 ISO 3166 字典同步时，作废或恢复的代码只要被一条未软删记录的在路由前缀用到，该记录也在同步的事务里递增（`revision` 与 `input_revision` 各加一，与位置修改相同）。因此“生成期间记录被改写”是真实可达的状态，而不是一个永不触发的比较，而下架不需要第二个 fence：修订比较就是它。
- 指针有三个写路径：完成事务、owner 的恢复与迁移导入（后者只发布旧系统**已经发布过**的文件，见 `docs/migration-import.md`）。发布不生成 CSV、不访问网络；3.3 在完成事务里加了两条语句（置版本 `successful`、切换指针），3.4 又加了第三条（把超出保留集合的版本标为 `deleting`），审计又加了锁 `users` 行与写 `publish_feed` 审计两条。恢复在自己的事务里锁同一条记录行、用同一个比较交换换指针，并在指针移动时递增 `revision`、写一条 `restore_feed` 审计，所以在恢复之前入队的生成任务提交时只会 `stale` 失败；恢复当前版本时不移动指针、也不递增，因此在途任务照常提交。

## 保存与同步从不发布

发布是唯一改变公开内容的动作，其他写入一律只改输入（FR16/FR19）：

- 所有者标注、管理员代改标注都只更新 `prefixes`（管理员写入另加一条审计行）并在同一事务里把 `revision` 加一；版本行数量、`feed_pointers` 与公开链接提供的字节在写入前后完全一致。
- 同步也只写 `prefixes`（新前缀、路由状态、最后见到），填了位置的前缀不见了或回来了才在同一事务里递增；随后按比出来的结果定草稿标记（见 [同步以后是不是草稿](prefix-sync.md#同步以后是不是草稿)）。公开链接、文件和版本列表都不因为同步而变。
- 平台管理员应用 ISO 3166 字典同步（`/admin/dictionary`，见 [字典跟随 ISO 3166](admin-dictionary.md)）同样只改输入：新增与改名不改变任何 feed 字节，也不碰任何记录；作废与恢复只改字典行的状态，前缀、城市、邮编保留原来的代码，打印这些代码的记录 `revision` 与 `input_revision` 各加一，于是所有者看到待发布改动（例如 `−…,HK,HK-NKT,…` / `+…,HK,,…`），新的行只在所有者发布后才公开；已发布的版本、`feed_pointers` 与公开链接不变，同步时正在运行的发布以 `stale` 结束。
- 保存成功后的界面文案会说明“公开链接仍提供上一已发布版本（从未发布过则仍是 404），直到点击生成”；`/manage/asns/<asnId>` 与 `/admin/users` 都有这句。
- 有内容但从未发布过的记录仍然是与未知 ID 相同的 `404`，不会因为存在标注就临时拼出 CSV。
- 仓库级守卫 `tests/postgres/no-auto-publish.test.ts` 扫描 `src/`、`scripts/` 与 `drizzle/`（含迁移 SQL），要求 `feed_pointers` 的写语句只出现在 `src/infra/db/feed-access.ts` 的 `switchFeedPointer` 里，并且只有 `feed-jobs.ts`（完成事务）、`feed-history.ts`（owner 恢复）与 `migration/feeds.ts`（迁移导入）导入它；第四个写点或第四个调用者都会让测试在引入时就失败并指出文件。守卫在扫描前剥掉注释、识别 `COPY`，并在导入级别禁止其他文件持有 drizzle 的 `feedPointers` 符号，所以别名导入也绕不过去。前缀同步同样受约束：只写 `prefixes`、零活跃候选、记录的两个计数与线上版本的 `input_revision`（草稿标记），不得触碰指针。

## 数据模型

- `feed_jobs`：`id`、`user_asn_id`（级联删除）、`requested_by`、`idempotency_key`、`state`、`requester_auth_version`、`owner_auth_version`、`record_revision`、`received_at`、`deadline_at`、`started_at`、`finished_at`、`lease_until`、`attempts`、`failure_code`、`version_id`；`UNIQUE(user_asn_id, idempotency_key)`、部分唯一索引 `UNIQUE(user_asn_id) WHERE state IN ('queued','running')`；复合外键 `(user_asn_id, version_id) → feed_versions(user_asn_id, id)`，任务永远不能指向别的记录的版本。
- `feed_versions` / `feed_pointers` 沿用 3.1 的表结构：本切片在完成事务里写入 `successful` 版本（同时把记录此刻的 `user_asns.input_revision` 记进 `feed_versions.input_revision`，供 draft 标记判断已发布版本是否还对应当前标注；以后一次字节相同的发布 `completeUnchanged` 会让它追上记录的，而同步比出没有变化时会先给记录分配一个新的 `input_revision` 再写入当前版，避免同步清草稿造成不同内容版本同号）、维护指针，并把超出五版保留集合的版本标为 `deleting`。`deleting` 只是 GC 的预备标记（Epic 6 才真正删文件与屏障备份），本切片既不删行也不删文件。

## 版本列表与恢复

`PostgresFeedHistory`（`src/infra/db/feed-history.ts`）实现两个 owner 作用域操作，与任务存储分开：

- `list(token, asnId)`：一次查询取该记录 `successful` 版本，按“当前版优先、其次 `version` 倒序”取前 5 个，再按 `version` 倒序返回，并把指针命中的那一行标为 `current`。`deleting` 与 `staged` 永不出现；记录不属于调用者或已软删时 `404 not_found`（与任务的 `assertOwned` 一致）。
- `restore(token, asnId, versionId)`：`authorizedWrite` 内先 `SELECT … FROM user_asns … FOR UPDATE` 锁记录（与完成事务同一把锁，所以恢复与发布串行，后提交者决定指针），并用与公开读取相同的谓词复核记录未软删、未被 `moderation_block` 下架、账号 `active` 且未软删；随后要求该版本属于本记录、仍是 `successful`、`byte_size > 0`，且落在与列表相同的保留集合里（当前版 + 最新 4 个），再用 `switchFeedPointer` 做与发布相同的比较交换（没有指针行就没有可回退的目标，恢复从不新建指针行）。指针确实移动时，同一事务里 `revision = revision + 1`——AD-7 把手动恢复也算一次修订写，因此在恢复之前入队的生成任务提交时看到修订已变，只会 `stale` 失败，而不会把指针换回去；同一事务还写一条 `restore_feed` 审计（actor 与 target 都是所有者，`metadata = {asnId, asNumber, versionId, version, previousVersionId}`），写不进去就回滚并回答 `503`，指针与修订不变。恢复的版本已经是当前版时不换指针、不递增 `revision`、也不写审计：那次点击没有改变任何可见内容，递增只会白白取消一个正在运行的生成。被拒绝的恢复同样不写审计。它不重新生成、不写版本行、不碰 Prefix 与标注，所以恢复历史 CSV 不会回退标注。被淘汰的版本、`successful` 但在保留集合之外的版本、`successful` 但零字节的产物、他人的版本、随机 uuid 以及被下架/软删的记录都返回同一个 `404 not_found`，指针与修订都不动——指向一个公开门禁会拒绝的版本，只会让“恢复成功”变成链接上的 404。

## 并发读 RIPE

生成前先把这次要用的 RIPE 答案一次读好，最多 6 个同时进行：先读记录自己的 IPv4 前缀，再读它们各自要核对的**更具体子前缀**（与拆分共用同一个过滤条件 `foreignRelatedCandidates`：只查询并检查严格落在当前前缀内部、不长于 `/24`、且不在本记录自有子前缀范围内的相关前缀，用于排除他 AS 宣告的子网；更宽的父前缀、`/25`–`/32` 子前缀（输出按 `/24` 展开，它们改变不了任何一行，查了只会给发布多一个失败点）以及等价、无关、IPv6 条目一律忽略，既不参与他 AS 排除也不发起额外查询）。拆分本身仍按原来的顺序进行，只从缓存取答案，所以产出与逐个读取完全相同，只是网络等待重叠了。42 个答案逐个读要十几到三十多秒（RIPE 单次 0.5～10 秒不等），并发后通常几秒。

实时读到的 `related_prefixes` 必须整份可用：任何一个元素不是按原样写出的网络（解析不了、前后带空白、掩码右侧有非零主机位，例如 `198.51.100.1/24` 或 `2001:db8::1/32`），这份响应就不可信，发布记 `generation_failed`、不产生版本，也不重试。库里已缓存的旧答案则从宽：待发布预览遇到这类条目只是忽略，不报错。

RIPEstat 每个 IP 最多允许 8 个并发请求，并要求带 `sourceapp` 标识。每个进程的全部 RIPEstat 请求都经过同一个闸（`src/infra/ripe/gate.ts`）：worker 同时最多 5 个，应用（同步）最多 3 个，加起来 8 个（2026-11-25 所有者的决定：固定划分，不跨进程共享名额）。上面的 6 个是单个任务最多同时提出的请求数，`FEED_WORKER_CONCURRENCY`（默认 3）个任务合起来在途的仍不超过 5 个，其余按先来后到排队。一个名额只管一次尝试：从发请求到读完正文（或失败），随后一定归还；重试前的停顿不占名额，重试重新排队。`RIPE_TIMEOUT_MS` 从拿到名额时起算；任务自己的预算照旧从头算，排队中到点就立刻以 `deadline_exceeded` 结束，不再发请求。重试次数、失败码与产出都不变。

## 页面

`/manage/asns` 每行的公开链接旁新增 **Generate**：锚点在页面加载时就为每行取好，并且只在页面可见时刷新（一个隐藏的标签页里锚点仍会每 15 秒过期，后台持续重取等于每分钟每行 4 次签名校验）；点击时再按估出的服务器时间复核 TTL，缺少锚点或锚点已过期时**由点击自己取一个**，随后提交并每 1.5 秒轮询一次，最多轮询到服务端给出的 `deadlineAt`；到点即停止并显示超时文案，`deadline_exceeded` 与生成失败使用不同文案。成功后显示“已发布”，并重新探测该行的公开链接，把状态从 “Not published yet” 更新为 “Published”；失败文案明确说明公开内容未改变。同一标签页同一时间只允许一次生成。

没有被接受的点击在这一页与 Overview 的待发布卡上说同一句话：两处都用 `src/modules/catalog/messages.ts` 的 `publishRefusedMessage`，按状态码与 `code` 选，不读服务端文案。`503 storage_low` 是 "This site is low on storage space, so nothing was published. Public content is unchanged. Contact the administrator."（怎么解决见上文“磁盘空间下限”），其他 `503` 与 `500` 仍是 "The publish request was not accepted. Try again."。

同一行的 **Versions** 链到 `/manage/asns/<asnId>/versions`：表格列出保留的版本（版本号、UTC 创建时间、行数、当前版标记），每行一个 **Restore**，当前版没有按钮。恢复成功后重新读取列表，文案明确“公开链接现在提供这一版的字节，标注未改变”；失败时 404 只说这一版不可用，`401`/`403` 与列表页共用 `messages.statusMessage`：`origin_not_allowed` 指向站点配置，`forbidden` 指向“先完成两步验证”，其余 403/401 才提示重新登录，不区分被淘汰、他人与被下架。

## 验证

```bash
npm run test:client   # tests/client/printed-location.test.ts、publish-failure-copy.test.ts、rate-limited.test.ts
PG_TEST_DATABASE_URL=postgresql://USER:PASSWORD@127.0.0.1:55432/geofeed_test_local npm run test:pg
```

- `tests/postgres/feed-jobs.test.ts`：锚点字段与 TTL、无会话/他人记录的 401/404、`deadline_at = received_at + 60 秒` 的精确断言、重复点击返回原行且期限不变、不同键在已有任务时加入该任务（单飞）、跨 ASN 复用键 400、过期与伪造锚点 409、跨站 403 与超长正文 413 且零行、被 `moderation_block` 下架的记录在入队时就是 404、过期任务不会被再次点击加入、返回的状态用数据库时钟判断、入队时记录的版本/修订与提交时的复核（记录软删、账号停用、修订变化、`auth_version` 变化都不产生版本）、以及轮询（本人/他人/未知/跨记录同一 404、读即清扫、迟到任务永不被领取、积压时先领剩余预算最多的任务（t、t+5 s、t+10 s 收到的三个任务按 t+10 s、t+5 s、t 被领取）、租约已过期的 `running` 任务排在期限更晚的排队任务之后且之后仍能被重新领取（`attempts` 为 2）、`EXPLAIN` 显示领取的候选扫描走 `feed_jobs_deadline_active_idx` 且 `deadline_at > statement_timestamp()` 是索引条件、租约抢占与 fence、成功后版本为 `successful` 且指针指向它、首次发布创建指针行、第二次成功移动指针而旧行与旧文件保留、期限/失去 fence/修订变化/账号停用/记录被下架五种拒绝下指针与公开字节逐字节不变（后三种 `stale` 的任务记为 `stale`）、超期任务不产生版本且已发布版本照常可读、撤权后 401），以及发布审计（首次与再次发布各一条 `publish_feed`、行的 actor/target/`metadata` 形状、请求者不是所有者时 actor 为请求者、被拒的完成不写行；注入 CHECK 让审计写失败时完成抛错、指针/版本/修订不变且任务仍为 `running`；所有者的保存先持有 users 行再取记录行时，完成在 users 行上等待、两者都完成且无 40P01），“保存不发布”（已发布记录上依次做所有者标注、管理员代改标注后指针/版本数/公开字节不变且修订确实递增）与“有标注无发布仍是同一个 404”。
- `tests/postgres/feed-generate.test.ts`：CRLF 与逐字节 CSV、`/24` 展开、更具体标注优先、`/25` 例外、他 AS 的更具体子前缀（如 `/24`）被排除、他 AS 宣告的更宽父前缀（含覆盖自有 `/22` 的 `/21` 与覆盖自有 `/24` 的 `/23`、与他 AS 子前缀并存、与自有子前缀并存及等价/无关/IPv6/非法条目）被忽略且不发起上游查询、他 AS 的 `/23` 排除它覆盖的两个 `/24`、自有子前缀不误判、落在自有子前缀内的 `/24` 不为父前缀查询、`/25`–`/32` 相关前缀不查询（查了就抛错的夹具下仍能发布，同一份答案里他 AS 的 `/24` 照样排除）、即使换算后落在自有前缀内的畸形 IPv4（超过 255 回绕、空段、前导零、前导空白）也忽略、主机位非零的 CIDR 不算网络且 IPv6 前缀没有要查的相关前缀、经本地 HTTP 服务走真实适配器的实时响应（非法、带空白或主机位非零的 `related_prefixes` 让发布记 `generation_failed`，合法的父前缀、兄弟前缀、IPv6 与 `/25` 条目照常发布）、IPv6 父子前缀原样共存、逗号换行与孤立 `\r` 清洗、过宽前缀与 20 万行上限、空结果失败、`related_prefixes` 缺失按空集而结构错误或任一条目不可用仍失败，以及 worker 的完整路径（写文件 + `successful` 版本 + 指针 + 任务成功，含他 AS 更宽父前缀下的实发布）、注册表不可达记为 `upstream_unavailable`、生成本身失败记为 `generation_failed`、期限中途到点、预算已耗尽、fence 失效被丢弃、短租约在运行期间被续租（1 秒租约跑 2.5 秒仍能提交，且租约始终早于期限结束），以及“点击后被标注”的完整拒绝路径（`setLocation` 递增 `revision` → 完成事务返回 `stale` → 任务记为 `stale`、无版本、无文件、无指针），运行中账号 `auth_version` 变化（改密码）同样以 `stale` 结束且之后再发布一次照常成功，提交被拒为 `stale` 而记失败之前期限已过时记为 `deadline_exceeded`，还有字典里作废的代码（worker 写出的字节里作废的地区为空，作废的国家或地区四列全空、城市与邮编也不打印，前缀保留代码，恢复后照常打印），以及没有作废时 worker 写出的字节与规则移进 `printedLocation` 之前逐字节相同（只有国家、带地区、带城市与邮编且其中有逗号与换行、宽前缀绕开自己的子前缀展开、IPv6 父子前缀原样共存、不在路由与未标注的行不打印）。字典同步递增修订让在途发布 `stale` 的路径在 `tests/postgres/dictionary.test.ts` 里走。
- `tests/postgres/pending-diff.test.ts`（同步后的刷新与待发布预览）：缓存里非法、带空白与主机位非零的条目被忽略且对应的缓存行不读；刷新跳过自有 `/24` 及更细段（仅查宽于 `/24` 的自有段及过滤后的相关子段，仍保留完整自有段排除自有 `/24` 子段），不为 `/25`–`/32` 相关前缀或外部子段二跳发查询、不落库，旧版本残留的这类缓存行预览不读也不采信；落在自有子前缀内的 `/24`，刷新与预览读库都不为父前缀查询、落库或读取；刷新按最久未查优先并对持续失败的宽网段做进程内短期降权（防饿死、恢复后重查），新带出的相关前缀按发现顺序优先处理，且在同步 abort、同步 throw、重复输入与 5,000 宽网段规模下线性安全收尾。另有生成器自己的两条：1,000 个前缀算一次文件不到 1 秒 CPU，行逐一核对；比的前缀多过它记得住的数目时结果不变。
- `tests/postgres/sync-draft.test.ts`：同步以后记录是不是草稿，每种情形都再真的发布一次来核对；同步碰上正在进行的发布时，发布成功还是以 `stale` 结束（见 [刷新一条 ASN 记录的 Prefix](prefix-sync.md) 的「验证」）。
- `tests/postgres/storage-floor.test.ts`（磁盘空间下限；每一条都从点击接口走，磁盘的大小是假装的，另有一条让真的 `statfs` 与 `df` 对照）：1 GiB 几乎全空、没有设置时接受，worker 发布，公开链接提供新内容；剩 255 MiB 时的完整应答与 `no-store`、每次恰好一行的完整日志、不建任务、不记新任务而请求照记，新任务的额度用完时答的仍是磁盘；总量 1、4、8、100 GiB 的默认下限，剩余刚好等于下限时接受、少一个块就拒绝；设置写 `256`、`512`、`0.5` 与比磁盘还大的数；`0` 时剩 0 字节也接受，而且不去量；空、空格、`-1`、`abc`、`Infinity` 当作没有设；在途任务的加入与重放照常 `202`、不写日志，worker 照样做完它；`400`、`401`、`403`、`404`、`409` 与空间够时逐字节相同、不写日志；腾出空间后同一个进程里下一次点击就接受；按 `df` 的单位算（`bsize` 与 `frsize` 不同，或者没有 `frsize`）；`statfs` 还没回答时账号的行没有被锁；目录不存在时接受，写不进去的目录由 worker 记 `generation_failed`。
- `tests/client/rate-limited.test.ts`：没有被接受的点击在两处发布界面的那句话——两种 `429`、`409`、`503 storage_low`，其他 `503` 与 `500` 仍是原来那句。浏览器脚本 `tests/browser/focus-kept.ts` 在两处页面上各看一遍。
- `tests/client/publish-failure-copy.test.ts`：两处发布界面（待发布卡的 `publish-job.ts`、My ASNs 的 `asn-manager.tsx`）按 `failureCode` 给四个失败码各自的一句，`stale` 是所有者定的那句，不认识或缺失的码显示 "Publishing stopped"。
- `tests/client/printed-location.test.ts`：`printedLocation` 的每一种情况（都有效、作废的地区、作废的国家或地区不论地区与城市邮编、每列清洗），以及守卫：`feed-source.ts` 与 `strip-prefix.ts` 都导入并调用它，都没有自己的 CASE、作废标记判断、手拼的地区或 `clean`。
- `tests/postgres/fault-injection.test.ts`：故障注入矩阵逐行——上游拒绝（`upstream_unavailable`，指针与字节逐字节不变）、上游挂起（`deadline_exceeded`，无版本、无残留目录）、生成本身失败（`generation_failed`，注册表一次都没被问）、数据库把记录行锁到期限之后（提交被拒、指针不动）、worker 被杀后租约到期被重新领取且只发布一次、被接管后迟到的提交被 fence 拒绝、无行引用的版本目录过了宽限期被 GC 删除而有行引用的一律保留、备份持屏障时孤儿清扫一个文件都不删、恢复演练在会话/Passkey 计数或 Prefix 归属与 manifest 不符时以 `mismatch` 失败且源库零写入，以及注入带密码/token/种子/恢复码的故障后日志行与 `identity_audit_events.metadata` 里只剩脱敏标记。
- `tests/postgres/feed-history.test.ts`：连续六次发布后只保留五版且更旧的被标 `deleting`、被淘汰版本的行与文件仍逐字节存在、列表中当前版排在首位且只有一个 `current`、既有成功版超过 5 个时列表仍是“当前 + 最新 4 个”（含指针指向最老版本的种子状态）、恢复只换指针并让公开链接重新提供该版字节且 Prefix/标注逐字段不变而 `revision` 恰好加一、恢复当前版是幂等成功且不递增 `revision`、零字节版本不进入恢复、恢复集合之外的 `successful` 版本（六版记录的 v2）与列表一致地返回 404、恢复会让在途任务 `stale` 而不改指针、被淘汰/他人/未知/被下架/软删记录共用同一个 404 且指针不动、恢复在他人记录锁上等待（证明与发布串行）、恢复与发布并发后指针仍只有一个且内容一致（两种合法交错都接受）、跨站 403 与超长正文 413 在写入前拒绝、非空正文与匿名 401 都不移动指针，以及恢复审计（一次恢复恰好一条 `restore_feed`，行的形状含 `previousVersionId`；重复恢复当前版、未知版本与他人的点击都不写；注入 CHECK 让审计写失败时回答 503、指针与修订不变）。

## 边界

- 发布只在上面那个完成事务里发生；保留与恢复只操作版本状态与指针，不删文件：`deleting` 版本的文件由版本回收在宽限期后删除。失败任务留下的文件由 worker 自行清理，但那是尽力而为：清理本身失败、或进程在“写文件”与“提交”之间崩溃时，目录里会留下一个没有任何版本行引用的文件。这种孤儿永远不会被公开链接读取（读取只按指针里的版本 ID 定位），版本回收（`npm run feed:gc`，建议通过定时任务定期运行）的目录扫描会在宽限期后删掉它（见[同机备份、版本回收与恢复演练](feed-backup.md)），绝不会删除任何被 `feed_versions` 行引用的目录。
- 本切片不实现前缀同步（Epic 4），也不允许它将来顺手发布：`tests/postgres/no-auto-publish.test.ts` 只放行一个指针写模块与三个调用者，第四个写点或第四个调用者会让测试在引入时就失败。
- 不写 `DATA_DIR/geofeed`；旧 SQLite 生成器与 `/api/asn/rebuildfeed` 已于 2026-11-21 下线。
- 任务触发的额度见上文“点击限流”（新任务本账号 60 个、请求本账号 600 个 / 15 分钟）；此外每次点击仍受磁盘空间下限、60 秒期限与“一次最多一个可领取任务”约束。
