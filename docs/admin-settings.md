# 平台管理员：Settings 页（发信设置与公开页开关）

`/admin/settings` 上有两节，都管整个网站，只有平台管理员看得到：**Email** 是网站的发信设置，本文大部分在讲它；**Public pages** 是公开页的开关，见[公开页开关](#公开页开关)。两节各读各的，一节读不到时只有它自己写 "Couldn't load the settings. Reload to try again."，另一节照常能用。

网站经哪个 SMTP 网关发邮件，由平台管理员在 `/admin/settings` 填写：先发一封测试邮件试通，再输自己的登录密码保存。设置存在数据库里，SMTP 密码是密文。邮箱验证、找回密码和两步验证重置通知这三种邮件都用它，从邮件 worker 的下一批起生效（最多约 30 秒），不用重启任何程序。

服务器环境变量里的 `IDENTITY_SMTP_*` 不再用于网站的邮件，Settings 没填时也不拿它们顶替。它们还留着，只为两件事：服务器故障告警（`scripts/ops-alert.ts`），以及换回上一个版本——上一个版本缺了它们，连登录都会 503。

页面的样子、英文文案、焦点与动效见 `DESIGN.md` 的 Components · Settings page；队列与重试见 [注册与密码生命周期](identity-password.md#邮件队列与重试)。

## 上线时要做的事

1. **先迁移，再部署。** `drizzle/0027_special_smiling_tiger.sql` 新建空表 `email_settings`，并让邮箱的验证来源多一种 `bootstrap`（见 [初始化首个管理员](bootstrap-admin.md)）。已有的行一行都不改，上一个版本在它之后照常登录、照常发信。
2. **部署后马上填 Settings。** 填好之前邮件都在队列里等，不消耗重试次数，但有效期照走：验证邮件 24 小时，找回密码 30 分钟。过期的不再发，用户要重新申请。
3. **邮件 worker 必须在跑**（每 30 秒一次的计时器，或 Docker 里的 `mail-worker`）。只有网页、没有 worker 的网站，测试邮件能成功，队列里的邮件却永远发不出去。
4. 首个管理员是旧版本创建的、而且还没验证邮箱的，要在升级之前先验证，原因见 [初始化首个管理员](bootstrap-admin.md#从旧版本升级)。

没有新的环境变量。网页与 worker 需要的仍是 `PG_DATABASE_URL`、`IDENTITY_MAIL_KEY_ID`、`IDENTITY_MAIL_KEYS`，网页另要 `IDENTITY_ORIGIN`；两边的邮件密钥必须相同。

## 每一项填什么

网页和服务端用同一个函数检查（`src/modules/settings/domain/email.ts`），从上往下查，只报第一个不合格的。首尾空格都去掉，SMTP 密码除外。

| 项目          | 规则                                                                                    |
| ------------- | --------------------------------------------------------------------------------------- |
| SMTP server   | 服务器名或 IPv4 地址，不带 `https://`、端口或空格；存成小写                             |
| Encryption    | `TLS`（一开始就加密）或 `STARTTLS`（连上后必须升级成加密，升级不了就不发）              |
| Port          | 1–65535 的整数；TLS 不能配 587，STARTTLS 不能配 465（那是对方的常用端口，配反了连不上） |
| Username      | 必填，最长 320 个字符                                                                   |
| SMTP password | 原样保存，最长 1024 个字符；服务器名没变时可以留空，表示沿用已保存的                    |
| From          | 一个完整的邮箱地址，规则同注册邮箱；没有显示名称                                        |

不支持的：不加密的网关、不用登录的网关、关闭证书检查、发件人显示名称。证书不对就是发不出去。

## SMTP 密码怎么保管

网站的每一封找回密码邮件都经过这个网关，能改网关就能截走别人的重置链接，所以这里比别的设置严一些：

- **存的是密文**：AES-256-GCM，用网站现有的邮件加密密钥，每次保存都用当前 active 的那一个。
- **只发给它原来的服务器**：服务器名参与加密（AAD 是 `geofeed:smtp-password:v1:<服务器名>`）。换了服务器名就必须重填密码，测试和保存都一样；由服务端和当时数据库里的那一行比，另一位管理员刚换过网关也拦得住。直接改数据库里的服务器名，密码就解不开，也发不到别处。
- **不出现在别的地方**：页面、接口应答、日志和审计里都没有它，页面只显示 `Set`。
- **数据库备份里有它的密文**：恢复到别处时，那边没有同一套邮件密钥就解不开，邮件等着；有同一套密钥又跑着邮件 worker，排队的邮件会真的从这个网关发出去，所以拿备份做演练时不要启动邮件 worker。
- **保存要再输一次登录密码**：每次尝试都计数，对错都算。次数同账号页改密码：每账号 10 次、每账号加来源 5 次，15 分钟一个窗口，用的是自己的 `email-settings` 桶，不占改密码的次数。

**解不开时**（它用的那个邮件密钥已经删掉，或这一行被手工改过）：页面按「还没设置」处理，只是除密码外都已经填好；worker 也按没有设置处理，邮件等着。重填 SMTP 密码并保存就恢复。所以**轮换邮件加密密钥时，删掉旧密钥之前先在 Settings 重填一次 SMTP 密码**，步骤见 [注册与密码生命周期](identity-password.md#轮换邮件加密密钥)。

## 接口

两个接口都是 `POST`，正文是 JSON（上限 8 KiB），多一个键就整个拒绝；所有应答带 `Cache-Control: no-store`。检查顺序：`Origin` 与 `IDENTITY_ORIGIN` 完全一致 → 有会话 Cookie → 正文 → 完整会话的平台管理员。能力在数据库事务里重新判定，不看 Cookie 里的任何声明。

### `POST /api/admin/settings/email`（保存）

正文：`host`、`port`、`mode`（`tls` 或 `starttls`）、`username`、`password`（空串表示沿用已保存的）、`from`、`currentPassword`。

之后的顺序是：计一次数 → 检查每一项 → 校验登录密码（Argon2，在所有锁之外）→ 一个写事务。写事务里锁住设置行，再核对一次登录凭据没有变、留空的密码仍属于这个服务器名，然后写入设置和一行审计，要么都写，要么都不写。两位管理员同时改时，后保存的为准。

成功应答是 `{"code":0,"message":"Email settings saved.","data":{"settings":{…}}}`，`settings` 里是 `host`、`port`、`mode`、`username`、`from`、`passwordReadable`（`true`）、`changedAt`、`changedBy`，没有密码。

### `POST /api/admin/settings/email/test`（发测试邮件）

正文同上，只是把 `currentPassword` 换成收件人 `to`。用的就是正文里的内容，不管保存过没有；已保存的设置和队列都不受影响。

之后的顺序是：检查每一项与收件人 → 计一次数 → 连网关。所以只有真的要连网关的才占次数：每个管理员 15 分钟 10 次（`email-test` 桶），成不成都算。网关最多等 30 秒，期间不占数据库连接；页面最多等 35 秒。

发没发成都是 `200`，`data.result` 说明是哪一类，从不带网关的原话：

| `result`      | 意思                                                                 |
| ------------- | -------------------------------------------------------------------- |
| `accepted`    | 网关接受了；送没送到要看收件箱                                       |
| `unreachable` | 连不上：找不到服务器名、没有应答、超时、断线                         |
| `encryption`  | 加密连接失败：证书不对、协议不对、网关不支持 STARTTLS                |
| `login`       | 用户名或密码不对                                                     |
| `sender`      | 发件邮箱被拒                                                         |
| `recipient`   | 收件邮箱被拒                                                         |
| `rejected`    | 其他原因没有接受                                                     |
| `unknown`     | 邮件内容发出去之后断了线，不知道对方收没收下，所以不说「没有发出去」 |

测试邮件是三行英文纯文本，标题 `Test email from Geofeed Maintain`，写明是哪个网站的管理员发的、收件人什么都不用做、什么时候发的（UTC）。

### 两个接口共有的失败应答

| 状态码 | 什么时候                                                                                                                                                                                                                                        |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `400`  | 某一项不合格：带 `field`（哪一项）与 `reason`（`invalid`、`missing`、`tls_587`、`starttls_465`、`new_server`）；`new_server` 另带 `savedHost`，即存着的密码属于哪个服务器。正文不是 JSON 或多了键时没有 `field`。什么都没写，也没有连任何服务器 |
| `401`  | 没有会话、会话已失效，或保存时登录密码不对                                                                                                                                                                                                      |
| `403`  | `Origin` 不对，或不是平台管理员；`trusted-ingress` 下保存时缺少可信 IP 头也是它                                                                                                                                                                 |
| `413`  | 正文太大                                                                                                                                                                                                                                        |
| `429`  | 次数用完，`Retry-After` 是剩余秒数                                                                                                                                                                                                              |
| `503`  | 网站自己出错；日志里有一行 `[email settings] request failed (<类别>)`，只有类别                                                                                                                                                                 |

## 邮件为什么还没发出去

worker 每批都重新读一次设置。设置没填好时它不发信、不消耗重试次数，过期数据照常清理，正常结束（退出码 0），并在那一行 JSON 里用 `waiting` 说明在等什么：

| `waiting`                                                  | 怎么办                                                     |
| ---------------------------------------------------------- | ---------------------------------------------------------- |
| `not_set_up`                                               | 到 Settings 填发信设置                                     |
| `password_unreadable`                                      | 到 Settings 重填 SMTP 密码                                 |
| `unreachable`、`encryption`、`login`、`sender`、`rejected` | 网关这一头有问题，含义同上表；到 Settings 改对，或等它恢复 |

改对之后，等着的邮件从下一批开始发。只跟某一封有关的问题（收件邮箱被拒、网关没有接受这一封）照旧：那一封最多试 5 次，别的不受影响。

## 公开页开关

Email 下面的 Public pages 决定不登录的人看不看得到公开页，也就是落地页和说明文章（epic 11）。没碰过就是 Off；拨到 On，下一个访客就看得到；再拨回 Off，下一个打开首页的人又去登录页，文章变回「找不到」。开着关着各是什么样，见 [公开页](public-pages.md)。

- 点了马上存，不用输登录密码，也没有次数限制。
- 存在 `public_pages_settings` 里，最多一行，没有行就是关着。这张空表由迁移 `drizzle/0029_sticky_stone_men.sql` 新建，先迁移，再部署；别的表一行都不改，上一个版本在它之后照常运行。
- 管理员自己登录着，打开首页会直接进应用，所以要用无痕窗口看落地页。

### `POST /api/admin/settings/public-pages`

正文只有 `{"enabled": true}` 或 `{"enabled": false}`：写的是想要的状态，不是「翻一下」，重复点同一边没有坏处。上限、检查顺序和 `Cache-Control: no-store` 同上面两个接口。

开关和一行审计在同一个事务里写，要么都写，要么都不写。成功应答是 `{"code":0,"message":"Public pages saved.","data":{"enabled":true}}`，页面照应答里的显示。两位管理员同时拨时，后提交的为准，各留一行审计。

失败应答：正文不对 `400`，没有会话或会话已失效 `401`，`Origin` 不对或不是平台管理员 `403`，正文太大 `413`，网站自己出错 `503`（日志里有一行 `[public pages settings] request failed (<类别>)`）。这些都什么也没写，页面把滑块退回去，写 "Couldn’t change it. Nothing changed."。应答丢了或读不懂时可能已经改了，所以写 "Couldn’t tell whether it changed. Reload to check."。

## 审计

每次保存写一行 `identity_audit_events`：`action = 'save_email_settings'`，操作者与目标都是这位管理员，`metadata.changed` 用文字写改了哪几项（如 `server, username, SMTP password`），不写值。测试邮件不写审计。

每拨一次公开页开关也写一行：`action = 'set_public_pages'`，操作者与目标都是这位管理员，`metadata` 是 `{"after": "on"}` 或 `{"after": "off"}`。

## 验证

- `npm run test:mail`：真的连本机的 TLS 与 STARTTLS 网关，逐个走完每一类失败、证书拒绝、禁止明文降级和 30 秒上限（整套约 40 秒）。
- `npm run test:pg` 里的 `tests/postgres/email-settings.test.ts`：保存、测试、限次、并发、密钥轮换、审计、脱敏，以及 worker 在每种设置下的行为；另有首个管理员的 `bootstrap-admin.test.ts`。
- `npm run test:client` 里的 `tests/client/email-settings.test.ts`：每一句文案、共用的检查，以及怎么读服务端的应答。
- `tests/browser/admin-settings.ts`（手动跑，开头写着怎么跑）：构建好的网站加构建好的邮件 worker 与两个本机网关，1280、640、390 与 320px、浅色与深色，走过每一种状态，并只用键盘走完一遍修改、测试与保存。

公开页开关的检查见 [公开页](public-pages.md#验证)。

所有测试都只连本机的网关，没有向外部发过邮件；真实邮件服务商要在上线后用 Settings 的测试邮件验证。
