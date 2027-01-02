# 刷新一条 ASN 记录的 Prefix（路由状态同步）

本切片交付 Epic 4 的全部 Story（FR10–FR13）：`POST /api/manage/asns/<asnId>/prefix-sync`、零活跃候选的三条接口（`GET …/prefix-sync/candidates`、`POST …/candidates/<candidateId>/confirm`、`POST …/candidates/<candidateId>/cancel`）与 `/manage/asns/<asnId>` 页面上的 **Refresh from registry**。一次请求只处理一条属于调用者的 UserASN 记录：读 `announced-prefixes`，把 48 小时内仍被宣告的网络**插入**为活跃，把已经存在的行**只提升** `last_seen_at` 并把 `route_active` 置为 `true`，把本记录里**仍活跃但这次没有被宣告**的行置为 `route_active = false`；任何人工标注、任何位置列都不改动，也不删除、不重建、不发布。**前缀只来自注册表**：除历史迁移导入外，这是前缀进入记录的唯一途径，没有手动添加接口（见[前缀查看与搜索](user-prefixes.md)）。重新出现的网络会**复用原行**（连同 `id` 与标注），不会产生第二行。

只要这次宣告集合**非空**，缺省即失活是安全的：它只说明“这些网络现在没有被宣告”。**空结果不是证据**——那既可能是 ASN 真的停止路由，也可能是上游丢数据，所以零活跃结果**一行都不写**，而是记录一个**待确认候选**（snapshot + 修订 + 摘要 + 10 分钟 TTL），由所有者在页面上确认或取消；确认只失活该快照里仍然活跃的行，过期或记录已变化一律拒绝并要求重新刷新。

## 前置条件

- 已按 [PostgreSQL 基础层](postgresql-foundation.md) 迁移数据库。`prefixes` 的 `UNIQUE(user_asn_id, canonical_cidr)`、`route_active`、`last_seen_at` 与 `prefixes_route_idx` 沿用既有 schema；零活跃候选使用 `drizzle/0011_*.sql` 新增的 `prefix_sync_candidates`（不含数据，`npm run pg:generate` 应无进一步变化）。
- 与[数据库会话](postgresql-sessions.md)相同的连接配置（`PG_DATABASE_URL`）与 `IDENTITY_ORIGIN`（写路径的 `Origin` 精确校验）。同步不需要 `SESSION_SECRET`。
- 上游参数（可选，缺省即旧版行为）：`RIPE_ANNOUNCED_PREFIXES_URL`（默认 `https://stat.ripe.net/data/announced-prefixes/data.json`）、`RIPE_TIMEOUT_MS`（默认 `15000`，100..120000，单次尝试上限）、`RIPE_MAX_RETRY`（默认 `3`，1..5）、`RIPE_SOURCE_APP`（每个请求带的 `sourceapp`，默认 `geofeed-maintain`，1–64 个字母、数字、`-` 或 `_`；设了但为空等于默认）。任何一个非法时接口在构造上游客户端时失败，返回脱敏 `503`，不会发起请求。
- 请求必须携带 `full` 会话 Cookie `geofeed_pg_session`：`email_pending`、`password_verified`、已撤销、`auth_version` 变化、停用或软删账号都不能触发同步。其中仍然有效、只是还没完成两步验证的会话（`email_pending`、`password_verified`）照旧被拒（`403`），不记入任何同步次数（见“同步限流”）。

## 数据来源与 48 小时窗口

来源是 RIPE Stat 的 `announced-prefixes`，请求形状与旧版 `refreshasnprefix` 一致：`?resource=AS<as_number>`，**不带** `min_peers_seeing`（旧版刷新要的是所有观测），只多一个 RIPEstat 要求的 `sourceapp`。响应按旧版规则解读（`src/modules/catalog/domain/prefix-sync.ts`）：

- 只取 `data.prefixes[]` 中每条记录的**最后一个** timeline；`timelines` 缺失或为空表示从未被观测到宣告，直接丢弃（旧版同样丢弃，而不是当成错误）。
- 该 timeline 的 `endtime` 必须在 `now - 48h` 之后（含边界，`syncWindowMs = 48 * 60 * 60 * 1000`）。
- 与旧版有两处**有意差异**（其余解读完全一致）：① RIPE 的时间是 UTC 但不带时区标记，没有 `Z`/`±HH:MM` 的时间按 UTC 解析，而不是按进程本地时区（旧版 `new Date()` 会按本地时区读；48 小时窗口下时区偏移本不该影响判定）；② timeline 没有 `endtime`（登记为“仍在宣告”）时**保留**该条并用**本次同步的时间**作为 `last_seen_at`，因为“注册表说它此刻还在”是最新的事实——旧版对缺失/不可解析的 `endtime` 一律按过期丢弃。
- 每条记录的网络先经过 CIDR 校验，再判断是否落在窗口内：因此非法 CIDR 无论是否在窗口内都让整次同步失败，不会被“反正要丢弃”悄悄放过。结构不合法（`data` 不是对象、`prefixes` 不是数组、条目不是对象、`prefix` 不是字符串、`endtime` 存在但无法解析）同样让**整次同步失败**：不能把无法解析的答案当成“这个 ASN 什么都不宣告”，那和真实失活长得一模一样（见 Story 4.4）。

## 一次同步写入什么

宣告非空时，前缀行只有三条写语句，都在同一个事务里，且只触碰该记录的行（同一事务还会取消该记录任何 pending 候选，见“零活跃候选”一节）：

| 情况                     | 写入                                                                                                |
| ------------------------ | --------------------------------------------------------------------------------------------------- |
| 记录里没有这个网络       | `INSERT … (canonical_cidr, route_active = true, last_seen_at = 宣告时间)`，`ON CONFLICT DO NOTHING` |
| 已有该网络               | `route_active = true`，`last_seen_at = greatest(旧值, 宣告时间)`（只升不降）                        |
| 已有、仍活跃、这次未宣告 | `route_active = false`，其余列完全不写（见下一节）                                                  |

- `canonical_cidr`、`id`、`user_id`、`user_asn_id`、四个位置列（`country_code`/`subdivision_code`/`city_id`/`zipcode_id`）、`created_at` 与 `updated_at` 都不被改写；仅有的例外是 `last_seen_at` 与 `route_active` 两列。
- 等价写法不会产生第二行：注册表的文本在事务内用一条语句（`unnest(...)::cidr::text`）交 PostgreSQL 规范化，再与 `canonical_cidr::text` 按值比较，因此宣告 `2001:DB8:0000::/48` 会刷新 `2001:db8::/48` 那一行而不是新增一行。
- 只有**填了位置**（有国家或地区）的网络不见了或回来了，`user_asns` 的 `revision` 与 `input_revision` 才在**同一事务**里各加一（一次同步一次，而不是每行一次；`planPrefixSync` 的 `inputMoved`）：公开文件里只有它们，AD-7 要求一个在此之前入队的生成任务在提交时看到修订已变，那次发布以 `stale` 结束。只是「最后见到」新了、多了或少了没填位置的网络，两个计数都**不**动：这些不进公开文件，不该取消一个正在运行的生成，也不该让记录变成草稿。
- 全部写入在一个 `authorizedWrite` 事务里；上游失败、响应不可解析、超时或数据库错误都会整体回滚，记录保持同步前的样子。

## 失活与复现

失活是**状态翻转**，不是删除：

- 触发条件：本次窗口内至少宣告了**一个**网络，而某条**活跃**行不在这个集合里。已经失活的行不会再被写一次。
- 只改 `route_active`：`last_seen_at` 保留最后一次被看到的时间，`id`、`canonical_cidr` 与四个位置列一个字节都不动。因此“最后可见时间”在失活后依然有意义，标注也不会丢。
- 关于 Story 4.2 的验收措辞：AC 写的是“只更新活跃状态与最后可见时间”，这里按已批准的决定理解为“允许变动的只有这两列”，而失活实际上**只**写 `route_active`——`last_seen_at` 仍是注册表最后一次看到该网络的时间，不会被刷成同步时刻（否则“最后可见”就失去意义，失活也会伪装成新鲜数据）。它不是漏项，是这条 Story 的核心取舍：状态可以翻，见闻时间不能造假。
- 复现即复活：网络重新出现时走已有的“已有该网络”分支——同一行被置回 `route_active = true`，`last_seen_at` 取较新的见闻，`UNIQUE(user_asn_id, canonical_cidr)` 保证不会多出第二行。
- 为什么失活必须在同一个事务里：4.1 已经持有记录行锁并算出了宣告集合；另起一次遍历或后台任务需要自己的锁，可能把“失活”与“复活”交错成两行。
- **零活跃例外**：宣告集合为空（上游返回空数组，或全部 timeline 都在 48 小时窗口之外）时既不新增也不失活任何行，而是记录/替换一个待确认候选（见下一节）。纯层 `planPrefixSync` 仍然拒绝在空集合上失活；候选的摘要、TTL 与确认请求解析写在同文件。
- 公开 Feed 只取 `route_active AND country_code IS NOT NULL`，所以失活的行从**下一次**发布起消失，而它的标注仍在数据库里、仍出现在管理列表中。同步本身不发布（4.1 已确立）。

## 零活跃候选（确认与取消）

零活跃是唯一“不做决定”的结果：同步把它变成一个**候选**，由所有者决定。

- **同步只写候选**：宣告集合为空时，同步在同一事务里（记录行锁已持有）先取消该记录原有的 pending 候选，再插入一条新的：`record_revision` = 该记录当前 `revision`，`input_digest` = 宣告集合的 SHA-256，`affected_prefix_ids` = **此刻仍活跃的行的 id 快照**，`expires_at = clock_timestamp() + 10 分钟`。`prefixes` 一行都不写，`revision` 也不递增。
- **快照而不是规则**：确认只按 id 失活这份快照，所以同步之后新增的 Prefix 永远不会被这次确认碰到；`affected` 计数也直接来自快照，是诚实的“会失活几条”。
- **摘要证明的是同一个上游答案**：`input_digest` 覆盖排序去重后的宣告网络文本（零活跃时就是空文本的 SHA-256）。确认必须回传同步给出的值，客户端无法凭空构造另一个候选的确认。
- **每个记录至多一个 pending 候选**：部分唯一索引 `(user_asn_id) WHERE state='pending'` 保证这一点。第二次零活跃同步把旧的置为 `cancelled`（`finished_at` 写入）再插入新的，因为旧候选可能描述更早的输入与更早的修订。
- **确认**：在记录行锁与同一条 advisory lock 下要求候选仍为 `pending`、未过期（用数据库时钟比较 `expires_at`）、`record_revision` 仍等于记录当前修订，且请求体回传的 `recordRevision`/`inputDigest` 与快照一致；全部通过后只把快照里**仍活跃**的行置 `route_active = false`（`id`、`canonical_cidr`、`last_seen_at`、四个位置列与 `created_at`/`updated_at` 都不写），把候选置 `confirmed`，并在真的翻转了至少一行时把 `revision` **恰好递增一次**。
- **拒绝**：候选过期 → `409 candidate_expired`；记录修订已变（比如改过位置或恢复过旧版本）或摘要不符 → `409 stale_candidate`；候选不属于该记录、未知、已确认或已取消 → 与其他归属失败相同的 `404 not_found`。三种情况都**零写入**，候选保持原状（已过期的仍是 pending，可以取消）。
- **取消**：只把候选置 `cancelled` 并写 `finished_at`，`prefixes` 一行不动，`revision` 也不动；已过期的 pending 候选同样可以取消。
- **非空同步取消候选**：宣告集合非空时同步按 4.2 正常写入，并把该记录任何 pending 候选置为 `cancelled`——记录显然仍在宣告，旧候选不再成立。
- **上游失败不产生候选**：超时、非 2xx 与不可解析响应仍是 `503 upstream_unavailable`，既不改行也不建候选。
- 确认**不发布**：公开链接继续提供上一已发布版本，直到显式生成。

## 刷新预览用的注册表答案

`/app` 的待发布预览不联网，它读 `prefix_overviews`（`drizzle/0017_*.sql`，每个前缀一行 RIPE `prefix-overview` 的最新答案，没有属主）来排除别的 AS 宣告的更具体子前缀（如 `/24`）。这张表由两处写入：发布任务保存它查到的每个答案；同步成功（`kind = synced`）后再查一遍该记录**活跃、已标注且宽于 `/24`（`mask < 24`）**的自有 IPv4 前缀，以及它们需要核对的**更具体子前缀**（与 Feed 生成共用 `foreignRelatedCandidates` 过滤，只查严格落在自有前缀内部、不长于 `/24`、且不在自有子前缀范围内的相关前缀）。自有 `/24` 及更细地址段不会产生更细的 `/24` 排除项，因此**绝不占查询预算、不单独查询也不落库**（但完整的自有 IPv4 列表仍用于过滤自有 `/24` 子段，使展开结果与发布逐行一致）；答案里更宽的父前缀与 `/25`–`/32` 子前缀同样**不单独查询、不单独建行**，自有宽前缀那一行照样存下注册表给的原始 `related_prefixes` 数组（含这些条目）。请求最多 4 个同时提出、总预算 20 秒、每个只试一次，队列按 O(1) 指针与优先栈线性调度、去重输入，并在取消信号触发或单次查询同步抛错时安全收尾。这些请求与所有同步共用应用进程的 3 个 RIPEstat 名额，并排在等着的 announced-prefixes 后面（见“同步限流”末尾），所以同步的响应平时多等几秒，繁忙时可能等满这 20 秒；没轮到的前缀保留较旧的答案，下次同步接着问，发布时全部问一遍。

- **先问最久没有答案的，并对持续失败做进程内短期降权**（`oldestFirst` + `OverviewFailureTracker`）：队列是宽于 `/24` 的自有前缀，加上已存答案里已经知道的相关子前缀。每个前缀按 `Math.max(fetched_at, failedAt)` 升序排——从未成功且近期未失败的在前（其中相关子前缀先于自有宽前缀），其次按答案从旧到新。单次查询失败或超时（以及整轮零成功卡死被 20 秒总预算截断）的前缀会在进程内存里记一条 15 分钟有效期的失败时间（上限 10,000 条、满后清空、成功即清除、重启清零，且取 `Math.max(Date.now(), lastMaxFetchedAt + 1)` 免疫单机小幅时钟漂移），把持续超时的宽网段排到尚未查到或更早查过的健康宽网段之后，避免少数超时前缀永远占满 20 秒预算；已有健康前缀成功后再被 20 秒总预算截断的在途前缀与刚发现相关子段不降权，下次同步仍从断点优先续查；恢复正常后仍会被重新轮到。新答案带出的相关子前缀按发现顺序压入优先栈，一有空位就问，外部相关子段本身不触发二跳查询。
- 待发布预览读取 `prefix_overviews` 时同样套用该过滤条件：只读取并应用更具体子前缀的他 AS 排除。库里旧版本残留的更宽父前缀行、`/25`–`/32` 行，以及数组里非法、带空白或主机位非零的条目，计算预览时直接忽略，不报错，无需等待再次同步。
- 这一步在同步写事务提交之后、但仍在同一条记录的单飞咨询锁内执行；失败或超时只会留下旧答案（实时响应里有不可用的 `related_prefixes` 条目也算失败），**不影响同步结果**。零活跃同步返回候选后跳过此步与草稿判定并立即释锁。
- 答案可能过期，也可能还没有（新标注的前缀在下次同步或发布前按完整展开预览），所以卡片写的是 "preview"。**真实发布仍然自己查 RIPE**，这张表不会影响发布内容。

## 同步以后是不是草稿

同步以后，再发布一次会改动公开文件（按现在的内容重新算出的文件和线上那份比，至少有一行要加上、去掉或换掉；一行都不剩也算，只有行的先后变了不算），记录就是草稿；不会改动，就不是（票 26、票 28）。

草稿的标记只看两个计数（`src/infra/db/overview.ts`）：已发布的记录，线上版本的 `input_revision` 不等于记录的 `input_revision` 就是草稿。计数看不出算出来的文件其实一样，也听不到别的网络开始或不再宣告我们的一部分地址。所以把行存好、问完注册表以后，在**同一条记录的单飞咨询锁内**，`src/infra/db/draft-mark.ts` 的 `settle(asnId)` 直接比文件，再让标记跟上结果：用发布那套算法算出现在的行（`nextFeedLines`，「别的网络」用上一节那张表里的答案），与线上版本的文件逐行比（`diffLines`）。算和比都与待发布卡共用一份代码（`src/infra/db/pending-diff.ts`），两边说的不会不一样。

- **一样**：如果已经是干净状态（`version_input_revision === input_revision`）则零写入；否则在记录行锁内先给 `user_asns.input_revision` 递增一个唯一的新号（**不递增 `revision`**，不影响同期在途的发布任务），再把这个新号写入当前线上版本的 `feed_versions.input_revision`，不是草稿。这样同步清草稿不会让两个内容不同的历史版本共享同一个 `input_revision`。上一次同步留下的、位置改了又改回去的，只要再发布一次也不会改动公开文件，按一次同步就没有了。
- **不一样**：是草稿。已经是草稿时什么都不写，正在发布那处改动的任务照常完成；还不是时（比如变的只是别的网络在宣告什么），记录的 `revision` 与 `input_revision` 各加一。
- **比不出来**：按不一样办，同步照常算成功，日志写一行 `draft-mark` 的 `compare_failed`，只含稳定业务错误码、不带前缀、邮箱或账号标识：
  - 线上文件读不到：`file_missing`；
  - 算不出新文件：`max_lines_exceeded`（超过 200,000 行）、`prefix_too_broad`（过宽前缀）、`invalid_prefix` 或 `record_not_found`（记录已软删）；
  - **已发现但尚未查清归属的候选子段**：宽网段应答里存在符合过滤条件的候选子段，但在 `prefix_overviews` 中无该子段的任何记录（含因 20 秒预算耗尽、查询失败或上一轮遗留仍无缓存的情形），记 `unresolved_related_prefix`；后续同步查清归属且确实无变化后草稿标记正常消失。（已有历史缓存但本轮未刷新的宽网段仍沿用旧缓存，不算比不出来。）
  多提醒一次只是多按一下，漏掉就没有人知道公开文件是旧的。
- **不比或跳过的**：从没发布过的，有填了位置的活跃网络就是草稿；从旧系统搬来、搬来以后还没真正发布过的（没有一个版本有 `input_revision`），一直是草稿，发布一次才不是（见 [ADR](decisions/adr-migration-records-pending-until-provenance.md)）；同步入库后、草稿判定前被管理员下架（`moderation_block`）或所有者账号被停用/软删的记录（`recordAuthority` 不通过），草稿判定安全退出不抛错，零写入、不改修订号或任何版本行。
- **先锁记录行，再复核快照与他网缓存**：写标记的事务设置短事务本地 `lock_timeout`（默认 500 毫秒），既能让毫秒级并发保存/恢复正常等待完成，又在遇到长持行锁时迅速放弃、记脱敏 `settle_failed`（如 `55P03`）并保守答为草稿，绝不长时间占满主连接池；若回滚也失败则销毁该连接不回池。拿到行锁后用独立语句重读记录的 `input_revision`、线上版本与 `latest_version`，并重算 `prefix_overviews` 的规范化内容指纹（覆盖宽网段的过滤后相关子段列表与各子段是否存在及其来源 AS，不依赖 `fetched_at`）。比的这段时间里有人改了位置、恢复了旧版本、发布完了，或共享表 `prefix_overviews` 的相关子段/来源 AS 发生了变化，就重新比，最多三次；第三次仍在变时必记 `compare_failed`（`retries_exhausted`）：若此时另一标签页刚发布出与当前标注一致的新版本（或无缓存变动的 `completeUnchanged`），则不改修订、不打回假草稿、不作废针对该最新修订刚排队的发布任务并响应 `draft: false`；若源于并发标注改动或缓存持续变动，则保守留/标为草稿。
- 只动记录的两个计数与线上版本的 `input_revision`，从不动公开链接、文件和版本列表。
- 填了位置的网络不见了或回来了，存行的那个事务里已经加过一，所以还没比完网站就重启，记录也是草稿。
- **发布侧仍适用的限度**（均由下一次同步发现）：别的网络恰好在一次发布问完以后、完成以前的几秒里变了；别的网络变了以后没有同步就直接再发布，又恢复到前一个版本；恢复旧版本以后别的网络变了回去，由一次**发布**（`completeUnchanged`）比出来一样、让它追上了记录的当前 `input_revision`，又恢复到较新的版本（后两种都是发布侧让两个版本记着同一个 `input_revision`，标记看不出来；同步清草稿路径已通过分配新 `input_revision` 消除此同号限度）。

## 不做的事

- 不在零活跃结果上直接改行：宣告集合为空时一行都不写（既不新增也不失活），现有行保持原状态与标注。所有者确认后才会失活快照里的行；取消、过期或记录已变化则什么都不发生。上游重新宣告某个网络时，下一次非空同步会按 4.2 把既有行置回活跃。
- 不删除、不重建任何行；不恢复软删记录；不把失活理解成“标注作废”——标注一直保留，复现时继续使用。
- 不写 `feed_pointers`、不生成版本、不发布：公开链接继续提供上一已发布版本（从未发布过则仍是 404），需要手动生成。`tests/postgres/no-auto-publish.test.ts` 的仓库级守卫仍然只放行一个指针写模块与三个调用者（完成事务、恢复与迁移导入）。
- 不接受请求体里的任何目标记录：同步与取消的正文必须是空对象 `{}`，确认的正文只能是 `recordRevision` 与 `inputDigest`。
- 不读写旧 SQLite（旧 `/api/asn/refreshasnprefix` 已随 SQLite 栈于 2026-11-21 下线）。

## 接口

### `POST /api/manage/asns/[asnId]/prefix-sync`

- 顺序固定为 `Origin` → Cookie → 正文 → 路径：跨站 `Origin` 在读取正文前返回 `403 origin_not_allowed`；缺少/重复/无效 Cookie 返回 `401`；`Content-Type` 必须是 `application/json`（否则 `400`），正文上限 8 KiB（声明或实际超限均为 `413`）。因此匿名且 Origin 不符的请求得到 `403` 而非 `401`。
- 正文必须是空对象 `{}`：任何字段、`[]`、`null` 都是 `400 invalid_request`，且不会发起上游请求。
- `asnId` 是本人 `GET /api/manage/asns` 列表中的记录 `id`，必须是严格小写 UUID，且会与正文（必须为空）以外的任何来源无关。
- 成功：`200 {"code":0,"message":"Prefixes refreshed.","data":{"sync":{"added":<n>,"refreshed":<n>,"deactivated":<n>,"unchanged":<n>,"draft":<true|false>}}}`。四个数字分别是本次新增、被提升（路由状态或 `last_seen_at` 变化）、被置为失活与已经是最新状态的行数。`added + refreshed + unchanged` 等于本次窗口内被宣告的**不同网络**数；`deactivated` 是这次消失的行数，与前三者互斥。`draft` 是同步以后这条记录是不是草稿（见“同步以后是不是草稿”），与概览的标记相同。
- 所有响应（含失败）都带 `Cache-Control: no-store`。
- 零活跃时成功响应的 `data.sync` 变成候选：`200 {"code":0,"message":"Nothing announced. Confirm to deactivate.","data":{"sync":{"candidate":{"id","affected","recordRevision","inputDigest","expiresAt"}}}}`。**没有** `added/refreshed/deactivated/unchanged`，`prefixes` 一行未改，`revision` 未变。

| 状态                       | 场景                                                                                                           |
| -------------------------- | -------------------------------------------------------------------------------------------------------------- |
| 200                        | 同步成功（含“零变更”与“零活跃，已记录候选”）                                                                   |
| 400 `invalid_request`      | 路径不是小写 UUID；非 JSON；正文非空；多余字段                                                                 |
| 401 `unauthenticated`      | 无 Cookie、Cookie 无效、会话已撤销、`auth_version` 变化、账号停用/软删（写路径在 Origin 通过后才检查）         |
| 403 `origin_not_allowed`   | `Origin` 缺失或不匹配（与权限 `403` 用不同 `code` 区分）                                                       |
| 403 `forbidden`            | 会话目的不是 `full`（需先完成两步验证）                                                                        |
| 404 `not_found`            | `asnId` 未知、属于他人、已软删、被 `moderation_block` 下架：同一个响应体，且**不发起上游请求**、也不去碰单飞锁 |
| 409 `sync_in_progress`     | 同一条记录正在同步或被别的写入方锁住（不排队）；或等进行中的字典应用超过 `lock_timeout`（10 秒）。都不写入     |
| 413 `body_too_large`       | 已认证后：请求体超过 8 KiB                                                                                     |
| 429 `rate_limited`         | 本账号 15 分钟内第 61 次及以后调用注册表的同步，或第 601 个及以后的请求（见下文“同步限流”），`Retry-After` 为到重试能过为止的秒数，**不发起上游请求** |
| 503 `upstream_unavailable` | 注册表超时、非 2xx、响应不可解析（含非 JSON 正文）：脱敏文案，记录完全不变，可重试                             |
| 503 `unavailable`          | 配置缺失、数据库不可用等基础设施故障：响应脱敏，不回显 SQL、URL 或凭据                                         |

账号停用或软删只会出现在 `401`：调用者就是记录的所有者，身份层在解析路径之前就拒绝了这种会话，因此它们走不到 `404`。`404` 的四个来源都与账号状态无关——记录不属于你、不存在、已软删、被下架。

#### 同步限流

一次真正要调注册表的同步向**本账号**的 sync 桶记一次：60 次 / 15 分钟；每个已登录的同步请求另向**本账号**的请求桶记一次：600 次 / 15 分钟（固定窗口），都与发布的桶分开计数（60 为 2026-11-21、600 为 2026-11-25 所有者的决定，AD-14/CAP-7）。没有全站上限（2026-11-25 所有者的决定，取消 2026-11-22 的全站 120 次）：它让两个新账号就能把所有人锁在同步外。计数与身份层共用 `identity_rate_counters` 与同一条原子 upsert（`src/infra/db/rate-limit.ts`），桶名 `sync:account:<sha256(user_id)>`（调注册表）与 `sync:requests:account:<sha256(user_id)>`（请求），额度在 `taskLimits` / `taskRequestLimits`；不设来源桶，只有身份接口按 IP 计。

- **每个请求先记一次请求**（2026-11-25，`TaskLimiter.admit`）：Origin 与 Cookie 通过之后、读正文之前，自成一条语句提交，不管这次同步最后得到什么（包括 `400`、`404`、`409`）；被拒的一次也算。
- **只在即将调注册表时记同步**（2026-11-22 所有者的决定）：所有权已确认、单飞锁已拿到之后，紧挨着 announced-prefixes 调用之前（`PrefixSyncStore.sync` 的 `beforeUpstream`，`TaskLimiter.charge`，在单飞锁那条连接上自成一个事务，不另占连接）。所以 `400`，以及在调注册表之前得出的 `404`、`409 sync_in_progress` 都不记；记账之后，这次同步无论结果如何都算一次：注册表失败（`503 upstream_unavailable`），包括 30 秒预算全花在等 RIPEstat 名额上、请求根本没发出的那次，或调用之后写入时得出的 `404`、`409`（记录行 `NOWAIT` 锁被占、等字典锁超过 `lock_timeout`、记录在此期间被下架）都一样。
- **被拒的同步哪里都不记**：`charge` 总在那个事务里，超限时一并回滚。计数先于调用，并发点击不会越过上限。
- 同步只对 `full` 会话记账（未撤销、未过期、`auth_version` 为当前，且已完成两步验证）；死 Cookie 在读正文前答 `401`，不碰任何计数。还没完成两步验证的活会话（`email_pending`、`password_verified`）的请求记在它自己的桶（`sync:requests:session:<token 摘要>`，同样 600 次），不碰账号的任何桶，未超限时由所有权读取答 `403 forbidden`、不调 RIPE（2026-11-22 所有者的决定：只拿到密码的人不能把所有者一直顶在上限；它们的第二步由两步验证接口自己的计数限制）。
- 超限（两种都是）：`429 {"code":"rate_limited","message":"Too many syncs. Try again in N minutes."}`；`Retry-After` 是到重试能过为止的秒数（这次碰到的、已到上限的桶里剩余最长的，至少 1），`N` 为 `Retry-After / 60` 向上取整，1 写作 "1 minute"；`no-store`，记录与注册表都不碰。Overview 网络行的同步入口与记录页的 Refresh 按状态码、`code` 与 `Retry-After` 自己拼这句显示为状态行，不读服务端文案：`rate_limited` 是上面那句，其他 429（没有正文、代理给的、旧版本的 `site_busy`）写 "Syncing is busy right now. Try again in N minutes."；没有可用的 `Retry-After` 时 N 写 15。
- 对 RIPEstat 在途请求数的限制不按账号，也不产生 429：应用进程的全部 RIPEstat 请求（同步的 announced-prefixes 与随后刷新预览的 prefix-overview）共用一个闸（`src/infra/ripe/gate.ts`，同时最多 3 个；worker 另有 5 个，加起来不超过 RIPEstat 每个 IP 的 8 个），其余排队，announced-prefixes 排在等着的 prefix-overview 前面。`RIPE_TIMEOUT_MS` 从拿到名额时起算，重试前的停顿不占名额；同步的 30 秒预算照旧从头算，排队中到点就是 `503 upstream_unavailable`，不发请求。
- 候选读取、确认与取消不限流：它们不调上游。旧 SQLite 的 `/api/asn/refreshasnprefix` 已于 2026-11-21 下线。

### `GET /api/manage/asns/[asnId]/prefix-sync/candidates`

- 只要求 Cookie（读路径无 `Origin`）：`401` 先于路径解析，匿名调用者得不到校验预言。
- 成功：`200 {"code":0,"message":"Prefix sync candidate","data":{"candidate":<候选对象或 null>}}`。候选对象是 `{"id","affected","recordRevision","inputDigest","expiresAt"}`；`expiresAt` 是数据库写入的 ISO 8601 UTC 时间。**已过期但仍是 pending 的候选照样返回**，页面才能解释“为什么现在确认会被拒绝”，并仍然允许取消。
- `asnId` 未知、属于他人、已软删或被 `moderation_block` 下架 → `404 not_found`（与同步相同的响应体）。读取用的是确认/取消复核的同一个 `recordAuthority`，所以被下架的记录不会出现一个“怎么点都会 404”的横幅。

### `POST /api/manage/asns/[asnId]/prefix-sync/candidates/[candidateId]/confirm`

- 顺序与刷新一致：`Origin` → Cookie → 正文 → 路径；正文上限 8 KiB。
- 正文严格为 `{"recordRevision":<正整数>,"inputDigest":"<64 位小写十六进制>"}`：`recordRevision` 与 `inputDigest` 必须正好来自上一次同步的响应；缺字段、多字段、类型不符、摘要不是 64 位小写十六进制都是 `400 invalid_request`（在读取候选之前失败）。
- `candidateId` 必须是严格小写 UUID。
- 成功：`200 {"code":0,"message":"Candidate confirmed.","data":{"confirmed":{"id":<candidateId>,"deactivated":<n>}}}`，`n` 是本次真正从活跃翻成失活的行数（快照里已经失活的行不计），`revision` 在 `n > 0` 时恰好 +1。
- `409 candidate_expired`：候选已过期（数据库时钟）；`409 stale_candidate`：记录 `revision` 已变（比如改过位置或恢复过旧版本），或正文的 `recordRevision`/`inputDigest` 与快照不符。两者都零写入，候选保持 `pending`。
- `404 not_found`：记录未知/他人/软删/下架，或候选未知、属于另一条记录、已确认、已取消——同一个响应体。
- `409 sync_in_progress`：同一记录正被同步/确认/其他写入方锁住（不排队），或等进行中的字典应用超过 `lock_timeout`（10 秒）；都不写入。

### `POST /api/manage/asns/[asnId]/prefix-sync/candidates/[candidateId]/cancel`

- 与确认相同的 `Origin` → Cookie → 正文 → 路径顺序；正文必须是空对象 `{}`。
- 成功：`200 {"code":0,"message":"Candidate cancelled.","data":{"cancelled":{"id":<candidateId>}}}`。只写候选的 `state`/`finished_at`，`prefixes` 与 `revision` 完全不变；已过期的 pending 候选也可以取消。
- 未知、他人的、已确认或已取消的候选 → `404 not_found`；记录层面的 `404`/`401`/`403`/`409` 与同步一致。

候选的三条接口都带 `Cache-Control: no-store`，并且都只能通过 Cookie 指向自己的记录：路径里的 `asnId` 与 `candidateId` 都必须同时属于调用者，`candidateId` 还必须属于该 `asnId`。

## 并发与单飞

- 一次同步的整体互斥由 PostgreSQL 的**会话级 advisory lock** 保证（键为 `geofeed:prefix-sync:<asnId>`，由 `hashtextextended` 取 64 位），覆盖整轮非空同步——包括 `announced-prefixes` 查询、前缀写事务、随后的他网宣告刷新（最多 20 秒）与草稿判定。第二次同步（或同记录的候选确认/取消）在自己的连接上 `pg_try_advisory_lock` 失败，立即返回 `409 sync_in_progress`，不消耗调注册表同步配额、不发起上游查询，也不等第一次跑完；零活跃同步返回候选后跳过刷新与草稿判定并立即释锁以便确认或取消。前提是拿得到锁连接——锁连接池满时，它与下面的确认、取消一样先等连接，5 秒仍拿不到就是 `503 unavailable` 而不是 `409`（见本节末条）。
- 锁在**归属判定之后**才拿：先做一次授权读取（他人的、未知的、软删的、被下架的记录在这里就得到与其他归属失败完全相同的 `404`），只有确实属于自己的记录才去拿锁。因此外部请求既不会看到 `409`，也无法用一次 404 请求短暂挡住所有者自己的刷新。
- 为什么不是只靠记录行锁：`authorizedWrite` 在拿到记录行之前先对 `users` 行取 `FOR UPDATE`，而同一条记录的两次同步必然来自同一个账号，所以第二次会在 `users` 行上排队，永远见不到“记录行被占用”这件事。advisory lock 在进入任何事务之前拿，才可能立即得到 409；它也不需要新表。
- 记录行锁仍然存在：写入事务里 `SELECT … FROM user_asns … FOR UPDATE OF a NOWAIT`，与发布完成事务、恢复、标注写入共用同一把锁。遇到别人正持有它（例如 worker 正在提交一次发布）时同样返回 `409` 而不是等待。
- 确认与取消复用同一把 advisory lock（键仍按记录划分），所以一次同步、一次确认、一次取消在该记录上互斥：后到者立即 `409 sync_in_progress` 而不是排队；确认随后在记录行锁下复核候选仍是 `pending`、修订与摘要都没变，因此“同步刚替换了候选”不会被一次过期的确认穿过去。
- 锁键按记录划分，因此两个账号同步各自的记录互不阻塞；advisory lock 的连接在 `finally` 里释放，解锁失败时该连接被销毁而不是放回连接池（否则同一 session 的重入获取会假装成功）。
- 锁连接来自自己的小连接池（上限 8，`src/server/identity/runtime.ts`，2026-11-25 起），一次在飞的同步从头到尾（含等 RIPEstat 与随后的他网宣告刷新、草稿判定，最长约 50 秒）只占它一条；归属读取、授权写事务与草稿判定的写标记（后者另带 500 毫秒本地 `lock_timeout`）仍用应用的连接池（上限 4），但都是短事务，等注册表时一条也不占，所以多次同步同时在飞不会拖住页面。确认与取消用同一个锁连接池，只占很短时间。8 条都在用时，再来的一次同步、确认或取消最多等 5 秒（`connectionTimeoutMillis`），拿不到连接就以脱敏 `503 unavailable` 失败，什么都不写；不用锁连接池的路由（包括候选读取）不受影响。两个池都在第一次用到时才连接，空闲 5 秒即断开。

## 事务边界与上游预算

- 流程是三步：① 在 `authorizedRead` 里确认归属并取出该记录的 `as_number`（他人的、未知的、软删的、被下架的记录到此为止，不花上游预算）；② 在**任何事务之外**调用上游，整体受 `upstreamBudgetMs = 30_000` 的 `AbortSignal` 约束（每次尝试另有 `RIPE_TIMEOUT_MS`，两者用 `AbortSignal.any` 叠加）；③ 在一个 `authorizedWrite` 事务里锁记录、算差异、写入、（填了位置的网络不见了或回来了时）递增修订、提交。非空同步提交以后、应答与释放单飞咨询锁之前还有两步，都在写事务之外，也都不会让同步失败：问别的网络（“刷新预览用的注册表答案”），再比文件、定草稿标记（“同步以后是不是草稿”）；即使这两步发生异常或超时，单飞锁也必在 `finally` 中释放（解锁失败则销毁锁连接）。零活跃同步跳过这两步并立即释锁。
- 因此上游调用期间不持有任何行锁，30 秒的慢响应也不会阻塞同一账号的其他读写；②③ 之间的记录变化由 ③ 的锁内复核处理（记录被软删/下架 → `404`，账号被撤权 → 事务内复核失败 → `401`）。
- 确认与取消没有上游步骤：先做与同步相同的归属读取（他人/未知/软删/下架 → 同一个 `404`，且不碰单飞锁），再拿 advisory lock、在 `authorizedWrite` 里锁记录，然后才读候选、校验、写入。候选的 TTL 用数据库的 `clock_timestamp()` 判定，进程时钟不参与。
- 上游失败只发生在 ②，②失败意味着 ③ 从未开始，所以“失败不改动现状”不是尽力而为，而是结构上成立。

## 失败与原子性

“失败不改动现状”是**顺序**的结论，不是额外的补偿代码：上游调用在任何事务之外、任何写之前发生，解析（含每条 CIDR 的校验）也在写入前抛错，因此注册表不可达、超时、不可解析与非法 CIDR 都在写事务开始前结束；写事务本身由 `authorizedWrite` 包在 `BEGIN … COMMIT` 里，任何语句失败都会 `ROLLBACK`，连同一事务里的 `revision` 递增与候选变更一起撤销。

| 失败类别                             | 响应                       | “什么都没变”的保证                                                                                               |
| ------------------------------------ | -------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| 注册表不可达、非 2xx（重试耗尽）     | `503 upstream_unavailable` | 未进入写事务：行、`last_seen_at`、标注、`revision`、候选全部不变，且不创建候选                                   |
| 上游超时（30 秒预算耗尽）            | `503 upstream_unavailable` | 同上；预算包括排队等 RIPEstat 名额的时间，耗尽即结束、不再排队，请求可能根本没发出                               |
| 响应结构不合法或非 JSON              | `503 upstream_unavailable` | 同上；不会被当成“零活跃”，也不会被当成空结果                                                                     |
| 任意条目的 CIDR 非法（窗口内外都算） | `503 upstream_unavailable` | 整份答案作废，同一答案里的合法条目也不会被半写                                                                   |
| 写事务内的数据库错误（约束、连接等） | `503 unavailable`          | 整个事务回滚：行、标注、`last_seen_at`、`revision` 与同步前逐字节相同，本次事务里对 pending 候选的取消也一并回滚 |
| 记录行锁被占用，或等字典应用超时     | `409 sync_in_progress`     | 零写入                                                                                                           |
| 记录不属于本人、未知、软删、被下架   | `404 not_found`            | 零写入，且**不发起上游请求**、不碰单飞锁                                                                         |
| 会话失效、权限不足、`Origin` 不符    | `401` / `403`              | 零写入，且不发起上游请求                                                                                         |
| 路径或正文不合法                     | `400` / `413`              | 零写入，且不发起上游请求                                                                                         |

- **失败不发布**：任何失败都不写 `feed_pointers`、不产生版本；已发布记录继续按原字节提供服务（从未发布过仍是 `404`）。
- **失败不创建候选**：只有“零活跃”这一种成功结果会记录候选；上游失败与畸形答案既不新建候选，也不把“读不到”解释成“什么都不宣告”。
- **失败不动已有的 pending 候选**：上一次成功答案留下的候选携带那次答案的 `record_revision` 与 `input_digest`；刷新失败对那次答案没有任何结论，所以候选保持 `pending`、仍可确认，也仍按 4.3 的规则在过期或记录变化后才被拒绝。一次**成功**的非空刷新才会取消它（记录显然仍在宣告）。
- **重试就是同一个动作**：页面在失败文案之后保留 `Try again`，重新发起同一条记录的刷新；不存在“重试顺带发布”的路径。

## 页面

`/manage/asns/<asnId>` 的 Prefix 页在工具栏上提供 **Refresh from registry**，它也是空记录提示所指向的入口：

- 点击后按钮进入 busy（`Refreshing…`，行内 spinner），与翻页、保存标注互斥，同一页面不会同时跑两个流程；
- 成功时显示 `Registry refresh: N added, N refreshed, N deactivated, N unchanged.`，同步以后记录是草稿时才在后面接上“公开链接仍提供上一已发布版本，直到你点击生成”的提醒（应答里没有 `draft` 时按是草稿说），然后从第一页重新拉取列表（新行落在数据库的网络序位置上，不在本地拼接）；
- 列表为每行增加 **State**（`Active` / `Inactive`）与 **Last seen**（注册表最后一次看到它的时间，UTC，未宣告过则为 `Never`）：失活的行仍可查看与编辑标注，只是不会进入下一次发布；
- `409` 显示“这条 ASN 正在被别的操作改动，稍后重试”，`503 upstream_unavailable` 显示“注册表读不到，本次没有改动任何内容”，`503 unavailable` 与接口响应共用同一条文案（“刷新没能执行、什么都没改”），`404`/`401`/`403` 与列表共用 `messages.statusMessage` 的文案（分别是“记录不可用”“请重新登录”“需先完成两步验证”）；
- 失败与成功在页面上是两种样子：失败文案用错误色显示，紧跟 **Try again** 按钮与“Nothing on this record changed.”，因此一次失败的刷新不会被读成一次完成的刷新；重试就是重新发起同一个同步请求（不发布、不改标注）；
- 成功的同步与“重读列表”是两个事实：同步已经提交、只是列表重新拉取失败时，结果行与成功摘要都保留，只追加“列表未能重新加载”；`200` 但正文无法解析时既不说成功也不说“什么都没改”，而是提示刷新已执行、重新加载页面查看当前记录；
- 任何一次成功改动该记录的操作（新增 Prefix、失败后的成功同步、确认或取消候选、保存/清除标注）都会清掉上一次刷新失败的红字，避免旧结论留在页面上；
- 列表刷新失败时保留结果行并追加“列表未能重新加载，请刷新页面”。

零活跃时同一位置出现**候选横幅**：说明“注册表没有宣告任何网络、当前什么都没改”，显示会失活的条数、剩余时间（每秒刷新，到点后按钮禁用并提示已过期），并提供 **Confirm deactivation** 与 **Cancel**。横幅在页面加载时从 `GET …/candidates` 读取（刷新页面后仍然可见），每次同步用响应里的候选替换它；非空同步、确认、取消都会让它消失。确认成功显示失活条数并提示仍需手动生成；`409 candidate_expired`/`stale_candidate` 会丢弃横幅并提示重新刷新，`409 sync_in_progress` 提示稍后重试。

## 验证

```bash
PG_TEST_DATABASE_URL=postgresql://USER:PASSWORD@127.0.0.1:55432/geofeed_test_local npm run test:pg
```

`tests/postgres/prefix-sync.test.ts` 每次创建随机 schema 并播种账号、ASN、标注与完整会话，用真实的领域解析器与真实的 PostgreSQL 覆盖：

- 领域规则：48 小时窗口（含边界、未来几秒、缺失/不可读时间）、无时区时间按 UTC、最后一条 timeline 生效、空 timeline 丢弃、时间线无 `endtime` 用同步时刻、结构或 CIDR 不合法即整体拒绝；差异计划的新增/提升/失活/不变、“重复宣告取最新”、失活只挑活跃行，以及零活跃时一行都不动；候选摘要对顺序与重复宣告稳定、`candidateTtlMs = 10 分钟`、到期边界（同一时刻即过期）与确认请求的严格解析（缺字段、多字段、越界修订、非 64 位小写摘要全部 400）。
- 矩阵逐行：空记录 → 两条活跃行且 `last_seen_at` 来自 timeline、都还没填位置所以修订不变；已存在带标注的行 → `id`/`canonical_cidr`/位置逐字段不变而 `last_seen_at` 前进、其余列逐字节相同；消失的活跃行 → 只有 `route_active` 变 `false`，`id`、`last_seen_at` 与标注逐字段不变；只有失活（填了位置的）而没有新增/提升时 → `revision` 仍恰好 +1；重新宣告 → 同一行回到活跃且 `last_seen_at` 前进，行数不变、无第二行；同号 ASN 的另一账号逐字节不变（对方活跃行不会被我方同步失活）；已发布记录 → 指针行、版本数与公开字节完全不变；失活后真实生成一次 → CSV 不含该行而库里标注仍在；发布已读到行之后，填了位置的行再失活 → 这次发布以 `stale` 结束，按旧内容生成的文件不公开；列表 → 两种状态都返回并带 `routeActive`/`lastSeenAt`；同一记录并发 → 第二个 `409` 而第一个提交；两个账号并发 → 都成功且互不阻塞（用双向屏障证明两次上游调用同时在飞）；五次同步同时在飞 → 都成功，期间应用连接池一条都没被占用、页面照常应答；锁连接池满 → 多出来的那次约 5 秒后 `503 unavailable`、零写入，其余路由不受影响；上游失败与畸形响应 → `503 upstream_unavailable`、零写入、修订不变、**零候选**；他人/未知/软删/下架记录 → 同一个 `404` 且零上游调用。
- 零活跃与候选逐行：空宣告与全部过窗 → `200` + 候选（`affected` 等于当前活跃行数、`recordRevision` 等于当前修订、`inputDigest` 等于空文本摘要、TTL 约 10 分钟），`prefixes` 与 `revision` 完全不变，快照正好是活跃行的 id；第二次零活跃同步把旧候选置 `cancelled` 并留下恰好一个 `pending`；确认 → 只失活快照内的行（已失活的不算），所有标注/位置/`last_seen_at`/`id` 逐字段不变，`revision` 恰好 +1，候选变 `confirmed`、`GET` 返回 `null`、再确认 `404`；过期 → `409 candidate_expired` 且零写入、候选仍 `pending`；记录的修订在同步后变了 → `409 stale_candidate`（即使回传“当前”修订也拒绝）；摘要不符 → `409 stale_candidate`；取消 → 行与修订不变、候选 `cancelled`、再确认/再取消 `404`；非空同步取消 pending 候选；确认后公开链接、指针行、版本数与字节完全不变；他人/未知记录、未知候选、另一记录的候选、已确认/已取消候选 → 同一个 `404`，两条记录都零变化；候选接口的 `Origin`→Cookie→正文顺序、400/401/403/409 状态码与 `no-store` 均逐项验证。
- 失败原子性（Story 4.4）：同一份答案里“合法条目 + 非法 CIDR”（分别在窗口内与窗口外）都让整次同步 `503 upstream_unavailable`，两轮均零写入、零候选、`revision` 不变；在写事务内注入约束错误（`ALTER TABLE prefixes ADD CONSTRAINT … NOT VALID`）→ `503 unavailable` 且响应脱敏，行/标注/`last_seen_at`/`revision` 与 pending 候选逐字节相同（事务里已经执行的“取消候选”也随回滚消失），随后该候选仍可确认；注册表失败与畸形答案各一次之后再确认同一候选 → 仍按上一次成功答案失活；已发布记录在三种失败（不可达、非法 CIDR、写事务约束错误）之后 → 指针行、版本数与公开字节完全不变。
- 等价 IPv6 写法刷新既有行、没有新见闻或只有更新的见闻的同步不递增 `revision`、`Origin`/Cookie/空正文/超长正文/非 JSON 的顺序与状态码、所有响应 `no-store`、基础设施故障脱敏。
- `tests/postgres/sync-draft.test.ts`（同步以后是不是草稿）：除了注册表都是真的——同步接口与存储、发布 worker 的流程、概览的标记、待发布卡。票 26 那张表的 15 行各一条，每条最后真的发布一次，改动的行必须正好是表里写的；另有别的记录的同步或没成的发布先查到答案、一次问不完的宽网段记录、空草稿、搬来的记录、本来在等的四种、同步途中在别处改位置或恢复、发布进行中的同步、比不出来、还没比就重启，以及票 28 的全部并发/边界回归（单飞锁覆盖刷新与对账不扣配额、对比期他网缓存变更复核、跳过自有 `/24`+、持续超时宽网段不饿死健康段、未查清归属子段保守标草稿、重试耗尽记日志与新发布保护、下架/停用/软删安全跳过、主池 500ms 快弃锁与回滚失败销毁连接、同步清草稿不撞号、业务错误码日志、V1–V3 与 V6）。提问先后、失败降权、队列健壮性（同步 abort/throw、去重、5,000 宽网段线性调度）及 V4–V5 在 `tests/postgres/pending-diff.test.ts`，单飞锁覆盖与解锁销毁及 E7 在 `tests/postgres/prefix-sync.test.ts`，记录页那句话在 `tests/client/refresh-summary.test.ts`，页面在 `tests/browser/overview-refresh.ts`。
- `RIPE announced-prefixes adapter` 子测试用一个本地 HTTP 服务验证：请求形状（`resource=AS<number>`、`sourceapp`、不带 `min_peers_seeing`、`Accept: application/json`）、非 2xx 的有界重试后统一 `upstream_unavailable`、畸形正文**不重试**、调用方预算到点即失败，以及 `RIPE_ANNOUNCED_PREFIXES_URL`/`RIPE_TIMEOUT_MS`/`RIPE_MAX_RETRY` 的缺省、覆盖与非法值。闸与 `RIPE_SOURCE_APP` 在 `tests/client/ripe-gate.test.ts`（在途上限、优先、排队中到点、失败归还、超时起算点）。

## 兼容边界

- `route_active`/`last_seen_at` 从本切片起由同步写入；管理列表同时展示活跃与失活，并给出最后可见时间。公开 Feed 只取 `route_active = true AND country_code IS NOT NULL`，所以失活的行从**下一次**发布起消失，而标注仍留在库里、仍可编辑。
- 零活跃不再静默：同步只记录候选，确认才失活快照里的行。过期或记录已变化的候选必须重新刷新；确认本身仍不发布。
- 旧的 `/dashboard`、`/api/asn/*`、`src/server/services/prefix-sync.ts` 与 SQLite 栈（硬删除 + 无事务的旧刷新）已于 2026-11-21 下线，新接口从不调用它们。
- 不引入新依赖；新增一张表 `prefix_sync_candidates` 与一个迁移 `drizzle/0011_*.sql`，没有数据回填。
