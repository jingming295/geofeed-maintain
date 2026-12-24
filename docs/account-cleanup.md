# 没验证的和被删除的账号，30 天后自动抹掉

两种账号满 30 天就彻底抹掉（backlog 票 11）：注册后一直没验证邮箱的，和被管理员删除的。抹得和用户[彻底删除自己的账号](account-delete.md#一次抹干净)一样干净，用的是同一个函数；之后同一个邮箱可以重新注册，得到一个全新的账号。不发邮件，没有提前抹掉的按钮，30 天也没有设置可以改。

做这件事的是发布 worker 的常驻模式（`scripts/feed-worker.ts --loop`）。它本来就一直在跑，所以不用另装计时器或容器，也没有新的环境变量和迁移。不带 `--loop` 的单次运行不清理。代码在 `src/infra/db/account-cleanup.ts`。

## 谁到期

30 天就是 720 小时，按数据库的时钟算。

| 账号             | 从什么时候算 | 说明                                                                                                                                   |
| ---------------- | ------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| 被管理员删除的   | 删除那一刻   | 只看删除的时间。删除之前是正常、停用还是没验证，注册了多久，手上有没有验证链接，都一样                                                 |
| 一直没验证邮箱的 | 注册那一刻   | 手上还有能用的验证链接时先留着；链接 24 小时过期，过期后的下一次清理才抹。停用着的不抹。一直重新要链接，就一直留着（要链接有次数限制） |

这些从不自动抹掉：

- 平台管理员。旧版本装的网站，首个管理员可能一直没验证过邮箱（见 [bootstrap-admin.md](bootstrap-admin.md#从旧版本升级)），而网站没有办法再设一个管理员。
- 验证过的账号，多久没登录都一样。点开验证链接算验证过邮箱，用找回密码改好新密码也算（见 [identity-password.md](identity-password.md)）。
- 停用了、但没有被删除的账号，验证过没有都一样。
- 管理员单独删除的一条 ASN 记录：它等整个账号抹掉时才一起消失。

解除停用一个注册早过 30 天、从没验证过的账号，它马上就算到期，下一次清理就会抹掉它，除非本人赶在那之前重新要了一个验证链接，或用找回密码改好了密码。这不是故障：里面没有任何 ASN，重新注册就行。

## 什么时候跑，多久消失

worker 一启动就跑一次，之后每小时一次。想马上跑一次，重启它就行。

- **账号的资料**：到期后一小时之内从数据库里消失。天天更新或重启网站也不会拖延，因为每次启动都先跑一次。
- **公开网址**：管理员删除的那一刻，`f_` 链接和旧数字网址就已经打不开；抹掉之后照旧是 `404`。
- **发布过的文件**：再过两天之内，由每天一次的版本回收删掉（见 [feed-backup.md](feed-backup.md)）。清理自己不碰文件。

对外的说法因此是：资料最多留约 31 天，发布过的文件最多约 33 天。

这个说法不包括手上还有能用的验证链接的账号：没验证的账号有这样的链接时不抹，所以只要一直有人重新要链接，它就一直留着。链接 24 小时有效，一天要一次就够，知道邮箱的人都能要，次数限制挡不住这么低的频率。对外承诺期限的地方（例如隐私说明）要带上这个例外。

## 一次清理做什么

1. 问数据库现在几点。整次清理都按这一个时刻判断。
2. 列出到期的账号，等得最久的在前。
3. 一个账号一个事务：锁住 users 那一行，再问一次它是不是还到期、原因是不是还和列出来时一样。是，才抹掉，并写一行 `delete_account` 操作记录，内容只有 `{"by":"cleanup"}`，看不出是谁。轮到它之前刚点了验证链接、改好了密码、要了新链接、被停用、被删除，或被人工救回来的，都原样留着，下一次再判断。
4. 最后再问一次，列出来的账号里还有几个照旧到期，写进日志。

- **出错**只影响那一个账号：它整个回滚，资料一样不少，下一次再试；其他账号照样抹掉。
- **两次撞在一起**时，每个账号只抹一次，也只多一行操作记录。
- **停止**（SIGTERM）时做完手上这个账号就停，没轮到的由新进程一启动就接着做。发布任务都结束之后，最多再等它 5 秒：卡在锁上，或某条语句很慢，就不等了，进程直接结束，免得接手发布的新进程迟迟起不来。没提交的由 PostgreSQL 回滚，手上这个账号资料一样不少，新进程一启动就再试；这样结束的一次清理，自己不写日志。
- **不挡别的事**：它有自己的一个数据库连接和自己的循环，出错、跑得慢或卡住都不影响发布；邮件由另一个 worker 发。数据库连不上时这一次就到此为止，一小时后再试。
- **一次到期很多也一次做完**：每个账号约 5 毫秒，19,200 个（注册上限一天的量）约 2 分钟（PostgreSQL 17，本机实测）。这期间只锁着正在抹的那个账号，别人照常登录、保存和发布。

## 日志

每次清理在发布 worker 的日志里写一行，一个都没有时也写；只有停止时没等到它做完的那一次不写。里面只有数目和错误代码，没有邮箱，也没有账号编号：

```json
{
  "at": "2026-12-23T08:14:06.784Z",
  "scope": "account-cleanup",
  "event": "finished",
  "erased": 3,
  "failed": 1,
  "overdue": 1,
  "errors": { "55P03": 1 },
  "durationMs": 10046
}
```

| 字段         | 意思                                                                                                                |
| ------------ | ------------------------------------------------------------------------------------------------------------------- |
| `event`      | `finished`：做完了。`stopped`：worker 要停，还有没轮到的。`failed`：数据库没有答复，这一次到此为止                  |
| `erased`     | 抹掉几个                                                                                                            |
| `failed`     | 出错、没抹成的几个，资料还是完整的，下一次再试                                                                      |
| `overdue`    | 这次开始时就已经到期、结束时还在的几个；`event` 是 `failed` 时为 `null`，因为问不到数据库                           |
| `errors`     | 每种错误代码出现几次：SQLSTATE、网络错误代码、下面的几个词，或错误的类名。上面的 `55P03` 是等一个锁等了 10 秒没等到 |
| `durationMs` | 用了多少毫秒                                                                                                        |

数据库或驱动没给代码的几种情况，用这几个词（[删除自己账号的日志](account-delete.md#日志)里也是它们）：

- `connect_timeout`：5 秒里没连上数据库。
- `connection_lost`：连接中途断了。
- `commit_rolled_back`：提交时数据库回答的是 `ROLLBACK`，什么都没抹掉。
- `account_gone`：删账号那一行时一行也没删到（比如被数据库里的触发器拦下），这个账号整个回滚。

用 Docker 跑的网站这样看：`docker logs geofeed-feed-worker 2>&1 | grep account-cleanup`。

- 每次启动和每小时都该有一行。没有，就是 worker 没在跑，或者还在做上一次。
- 偶尔一次 `failed` 或 `overdue` 不是 0 不用管，下一次会再试。**连着几次都不是 0，才是有账号抹不掉**，原因看 `errors`。
- 每次都是 `23503`，是别的表里还有一行指着这个账号。已知的只有一种：以前当过平台管理员、后来在数据库里改回普通用户的人，字典同步（`location_dictionary_syncs.synced_by`）或发信设置（`email_settings.changed_by`）还记着他。处理办法见[以前当过管理员的账号抹不掉](#以前当过管理员的账号抹不掉)。
- `failed` 不是 0 而 `overdue` 是 0，看 `errors`：`55P03` 是账号还在，只是不再到期——占着锁的那一方刚好改了它，比如本人点了验证链接或改好了密码、它被停用，或被人工救回来；别的代码（多半是 `connection_lost`）是提交时没等到数据库的回答，其实已经抹掉了。

## 现在有谁到期

只读，和 worker 用的是同一个条件：

```sql
SELECT u.id, u.email, u.created_at, u.deleted_at
  FROM users u
 WHERE u.role <> 'platform_admin' AND (
   u.deleted_at <= now() - interval '720 hours'
   OR (u.deleted_at IS NULL AND u.email_verified_at IS NULL AND u.status <> 'disabled'
       AND u.created_at <= now() - interval '720 hours'
       AND NOT EXISTS (SELECT 1 FROM identity_tokens t WHERE t.user_id = u.id
         AND t.purpose = 'verify_email' AND t.consumed_at IS NULL
         AND t.expires_at > now() AND t.auth_version = u.auth_version)))
 ORDER BY coalesce(u.deleted_at, u.created_at);
```

要看七天之内会到期的（已经到期的也在里面），把两处 `720 hours` 都换成 `552 hours`，再去掉 `AND NOT EXISTS (…)` 那一段：链接 24 小时就过期，现在手上有链接的账号，七天之内也可能到期。

## 以前当过管理员的账号抹不掉

日志里每次都有 `23503`，上面的查询也一直查得出同一个账号，多半是它以前当过平台管理员、后来在数据库里改回了普通用户，字典同步或发信设置还记着是它做的。这两列不能为空，要交给现在的某个管理员，之后「字典」和「设置」页面显示的就是这个人。本人在账号页删自己的账号也会因为同一个原因失败，处理办法一样。把 `former@example.com` 换成抹不掉的账号，`admin@example.com` 换成现在的管理员：

```sql
UPDATE location_dictionary_syncs
   SET synced_by = (SELECT id FROM users WHERE email = 'admin@example.com' AND role = 'platform_admin')
 WHERE synced_by = (SELECT id FROM users WHERE email = 'former@example.com');
UPDATE email_settings
   SET changed_by = (SELECT id FROM users WHERE email = 'admin@example.com' AND role = 'platform_admin')
 WHERE changed_by = (SELECT id FROM users WHERE email = 'former@example.com');
```

- 管理员的邮箱写错了：报错说这一列不能为空，什么都不改。
- 抹不掉的账号邮箱写错了：两条都改 0 行。
- 改对之后，下一次清理就抹掉它。

## 删错了，怎么救回来

网页和接口都不能恢复。留 30 天，就是为了删错时还来得及在数据库里人工救回来；过了就只剩备份。

```sql
UPDATE users SET deleted_at = NULL, updated_at = clock_timestamp()
 WHERE email = 'somebody@example.com' AND deleted_at IS NOT NULL
RETURNING id, status, email_verified_at;
```

- 返回一行，`email_verified_at` 有时间：救回来了，资料一样不少，不用做别的。公开网址马上又能打开，内容是删除之前那一版；本人要重新登录。`status` 是 `disabled` 的，删除之前就停用着，现在还是停用，要用就去管理页面点 Enable account。
- 返回一行，`email_verified_at` 是空的：从没验证过，里面没有任何 ASN。
  - `status` 是 `pending`：它又从注册那一刻算起，注册早过 30 天的话，下一次清理就抹掉它，本人重新注册就行；要留住它，就让本人马上在登录页重新要一个验证链接（链接有效期内不抹，点开才算验证过），或者用找回密码改好新密码（只发起不算）。
  - `status` 是 `disabled`：删除之前就停用着，现在还是停用，所以会一直留着，也要不到验证链接。点了 Enable account 之后，就和 `pending` 的一样。
- 一行都没有：已经抹掉了，或者邮箱写错了（库里存的都是小写）。清理正好轮到它时，这条语句会等清理做完再回答。

## 从还没有这项清理的版本升级

新版本的发布 worker 一启动就按上面的规则抹掉所有到期的账号，没有宽限期。旧版本删除账号时的确认框说的是什么都不抹掉，当时删掉的账号，删了满 30 天的也在这一批里。升级前照下面做：

1. 旧版本还在跑的时候，运行[现在有谁到期](#现在有谁到期)的查询。查出来的账号，新版本一启动就会被抹掉；那一节末尾的七天版本能把快到期的一起查出来。
2. 备份数据库和发布过的文件（[feed-backup.md](feed-backup.md)）。这份备份里还是处理之前的样子：用它恢复之后，要留的账号得在新版本的 worker 启动之前处理好，不然照样被抹掉。
3. 要留的账号，在旧版本上先处理好：
   - 被删除的：用[删错了，怎么救回来](#删错了怎么救回来)里的语句救回来；`email_verified_at` 是空的，再按下一条处理。
   - 从没验证过的：让本人在登录页重新要一封验证邮件并点开链接。旧版本上改好密码**不算**验证。
   - 本人做不了的，让管理员先停用它：停用的账号不抹。
4. 逐个核对要留的账号。光是上面的查询里没有它还不够：手上有验证链接的、还没满 30 天的账号，那个查询本来就不列。

   ```sql
   SELECT email, status, email_verified_at, deleted_at
     FROM users
    WHERE email IN ('somebody@example.com');
   ```

   每个要留的账号都查得出一行，`deleted_at` 是空的，并且 `email_verified_at` 有时间，或 `status` 是 `disabled`，才升级。

## 验证

```bash
PG_TEST_DATABASE_URL=postgresql://USER:PASSWORD@127.0.0.1:55432/geofeed_test_local \
  npx tsx --test tests/postgres/account-cleanup.test.ts tests/postgres/erase-account.test.ts
```

- `tests/postgres/account-cleanup.test.ts`：谁到期、谁留着，留着的连同全部资料逐字节比对；正好 720 小时，差一微秒也不抹；点链接、要新链接、停用、删除、人工救回和清理抢同一把锁；找回密码改好后账号留下；两次清理撞在一起；三个账号里第二个的每一条语句和提交依次出错；连不上数据库、连接超时、断线、提交被回滚、账号那一行删不掉，各有各的代码；中途停止；1,000 个账号加一个有 100,000 条前缀的账号，期间另一个人照常登录、保存和发布；以前当过管理员的账号照本页的语句处理后被抹掉（测试直接读上面那段 SQL）。最后在单独的数据库里真的启动 worker：清理卡在锁上、出错、被停掉时，发布都照常完成；停下 worker 时，两次清理之间马上退出，超过 5 秒的发布做完才退出。这一项要求测试角色有 `CREATEDB` 权限。
- `tests/postgres/erase-account.test.ts`：抹掉一个什么都有的账号，用户自己删除和自动清理各走一遍，对照整个 schema。
- `tests/postgres/credentials.test.ts`：找回密码算验证过邮箱，已经验证过的时间和来源不变，没改成的什么都不变。
- `tests/postgres/fault-injection.test.ts`：日志里没有邮箱、账号编号和密码；驱动的几种报错归到对应的词；连不上数据库时清理写一行 `failed`，发布照样一直在问有没有任务。
- `tests/postgres/admin-delete.test.ts` 与 `tests/browser/shared-components.ts`：接口的应答，确认框和结果的文案（1280px 与 390px）。

## 已知边界

- 备份和旧系统留下的数据库副本不清理，和用户自己删除账号一样（[account-delete.md](account-delete.md#已知边界)）。用旧备份恢复网站时，备份那一刻已经被删除或没验证的账号不用管，worker 一启动就按同样的规则再抹一次；备份之后才被删除的，会变回没删除的账号。
