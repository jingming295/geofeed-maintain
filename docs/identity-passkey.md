# Passkey 作为密码后的第二因素

`/identity/mfa` 根据服务端返回的可用操作为受限会话提供 TOTP 或 Passkey 首次绑定与两步验证；已完成两步验证的会话打开它会到账号页 `/account`，重新生成恢复码与重置两步验证在那里原地进行（见下文「在账号页重新生成恢复码与重置」），原管理界面已删除。所有用户先验证密码；已有任一因素时不能用密码添加或替换另一因素。已有的 passkey 只能在账号页 `/account` 原地更换（见下文「在账号页更换 passkey」），需要完整会话、当前密码和当前 passkey（或恢复码登录后的恢复证据）。不提供第二个 passkey、passkey 与认证器互换、无密码登录、记住设备、人工恢复或 bootstrap。

## 配置与迁移

配置 `PG_DATABASE_URL`、`IDENTITY_ORIGIN`、`IDENTITY_PASSKEY_RP_ID`，以及共用 MFA 服务所需的 `IDENTITY_MFA_KEY_ID` / `IDENTITY_MFA_KEYS`。Passkey 公钥本身无需加密密钥，MFA 密钥仍供 TOTP 路径使用。配置按请求延迟读取，生产构建不连接数据库。

`IDENTITY_ORIGIN` 是唯一精确 Origin（不带尾部 `/`），生产必须 HTTPS。RP ID 是不含协议/路径/端口的 DNS 主机名，必须等于 Origin 主机或其父域；建议使用精确主机，浏览器也会拒绝公共后缀。隔离本地测试可使用 `localhost`，HTTP 仅在非生产 localhost 允许。更改 RP ID/Origin 会使现有未完成仪式失败；RP ID 更改可能使原凭据无法使用，应提前规划恢复。

在目标数据库备份并停止旧版本身份写入后，显式运行 `npm run pg:migrate`。新增 `0005_clever_redwing.sql` 将每个原 TOTP UUID、enabled 状态及 recovery set version 复制到 `mfa_accounts`，保留原密文和所有恢复码摘要（包括待绑定数据），再将挑战/恢复码的复合 owner FK 指向账号 MFA 行。`0006_reflective_zodiak.sql` 增加挑战类型约束。`0019_handy_silhouette.sql` 把 `mfa_challenges_purpose` 约束换成多两个用途 `replace`、`replace_finish` 的版本（更换 passkey 用，不改数据）；必须先迁移再部署新代码，旧代码在新约束下照常运行。`0028_robust_loners.sql` 再多一个用途 `delete`（用户删除自己的账号用，见 [account-delete.md](account-delete.md)），同样先迁移再部署。原已应用 SQL 未改动。迁移事务失败会回滚；升级后不能直接运行旧版本 MFA 写入代码，回退须先停止写入并恢复升级前备份或执行另行审核的反向迁移。此任务只在隔离测试库应用迁移，没有生产迁移或路由切流。

## 行为与保护

- 注册采用 `@simplewebauthn/server` **14.0.3**、浏览器采用 `@simplewebauthn/browser` **14.0.0**。UV 必需；服务端验证挑战、精确 Origin、RP ID、签名、credential 所有者和可选 userHandle。只保存 credential ID、公钥、计数器与备份属性，私钥保留在认证器。
- 注册与登录挑战绑定用户、session、purpose、auth_version、RP/Origin 和最长五分钟期限。PG 用户锁串行化 TOTP/Passkey 首次绑定和完成；单次消费、审计、凭据更新与 full session 旋转同事务，最后写入之后再次检查授权/期限。
- 无计数器认证器合法的 `0 → 0` 被接受；非零计数器必须递增，备份资格必须保持一致，备份状态随已验证断言更新。
- Passkey 注册提交成功后才返回十个恢复码，只展示一次；丢失响应不会重新展示或悄悄生成替代集合。恢复码归账号所有，Passkey-only 账号无需 TOTP 行即可恢复。
- 重生成或重置需 full session、当前密码及现有因素。Passkey 管理使用用途专属挑战。密码 hash/scheme/version 在锁内及最终阶段复核。恢复码登录提供十分钟、一次使用的管理证据，仍必须确认当前密码；过期后需要新因素证据。
- 重置删除所有因素、挑战、恢复码并撤销所有会话，递增 auth_version；密码找回保留原 MFA。失败审计或最终期限失败回滚全部操作。
- API 共用 exact Origin、HttpOnly/SameSite=Lax Cookie（HTTPS Secure）、8 KiB JSON 上限、no-store、脱敏失败与数据库 MFA 限流。浏览器禁止重复提交，取消可重试；只有服务端成功响应才显示完成。

## 在账号页更换 passkey

账号页 Security 卡的 Passkey 行有 Replace（只对 passkey 账号显示；认证器账号仍用 Reset 换因素）。点开后是行内的密码表单，一次提交原地走完两段：

1. **证明**：`POST /api/identity/passkey/begin` `{purpose:"replace"}` 返回已存 passkey 的认证 options（`allowCredentials` 只有它）和 `recoveryEvidence`。随后 `POST /api/identity/passkey/replace` `{challenge,password,response?}`：证据规则与重生成/重置完全相同——密码 Argon2 在锁外校验、锁内复核 hash/scheme/auth_version、最多 5 分钟；再加已存 passkey 的断言，或者会话的恢复证据（恢复码登录后 10 分钟内，一次性，在这一步用掉，此时浏览器不弹当前 passkey 的提示）。账号页不提供恢复码输入框，也没有新的恢复接口：没有当前 passkey 时，先用恢复码登录，再在 10 分钟内更换，表单上写明了这一点。
2. **注册**：只有证明成功才会产生注册阶段。上一步消费掉证明挑战，返回 `{action:"replace_finish",challenge,expiresAt,factorKind:"passkey",options}`：options 与首次绑定完全相同（同一 user handle、没有 `excludeCredentials`），挑战绑定同一用户、session 与 auth_version，最长 5 分钟、只能用一次；同一 session 再次证明会让旧的注册阶段失效。`POST /api/identity/passkey/replace-finish` `{challenge,response}` 校验注册（Origin、RP ID、UV 与首次绑定相同），然后在一个事务里删除旧凭据、写入新凭据、消费注册挑战、写审计 `mfa_replace` 并做最终授权与期限复核。任何失败整体回滚，旧 passkey 继续可用。

恢复码、会话（不撤销、不旋转、不发 Cookie）与 auth_version 都不变；之后登录只接受新 passkey。身份接口防护照旧：精确 Origin、8 KiB JSON、允许字段（`replace` 只收 challenge/password/response，`replace-finish` 只收 challenge/response，其余 400）、no-store、脱敏失败，`replace` 与 `replace-finish` 计入共享的 `mfa` 限流桶，`begin` 计入单独的 `mfa_begin` 桶（见 [identity-mfa.md](identity-mfa.md)）。错误证明、过期/已用/别的 session 的注册阶段、认证器账号或受限会话都是 401；保存失败 503；限流 429（`Retry-After` 为窗口剩余秒数）。TOTP 路由 `/api/identity/mfa/*` 不接受 `replace`（400）。

账号页文案：成功 "Passkey replaced."（只认服务端成功响应）；任一设备提示被关闭或被浏览器拒绝 "The passkey prompt was closed. Nothing changed."；限流 "Too many attempts. Try again in N minutes."（`N` 为 `Retry-After` / 60 向上取整，读不到时 15）；其他失败统一一句 "Couldn't replace your passkey. Nothing changed."，不说明是哪项检查失败。成功后页面 `router.refresh()`。

**设备覆盖风险**：注册 options 与首次绑定相同，所以同一设备可以替换它自己的 passkey；按 WebAuthn，设备为同一 RP 与 user handle 创建新凭据时会覆盖旧凭据。因此最终保存失败（503）时，那台设备上可能已经没有能用的 passkey，而服务端仍只认旧凭据。注册阶段在 5 分钟内仍有效，账号页会提供 "Create new passkey" 再试一次（设备提示被关闭、浏览器只允许点击直接弹出提示、或保存被限流（429，阶段没有动）时同样如此，恢复证据此时已用掉，不必再证明）；阶段过期后，用恢复码登录并重新更换即可。保存请求的响应丢失时页面无法确定是否已更换，会提示重新登录确认。

## 在账号页重新生成恢复码与重置

账号页 Security 卡的 Recovery codes 行有 Regenerate，卡底 Two-step 行有 Reset（第二因素开启时才出现）。两者都在行下展开原地表单，提交后走原有的管理接口，接口、证据规则、限流桶和文案都不变：

1. `POST /api/identity/passkey/begin` `{purpose:"regenerate"|"reset"}` 返回已存 passkey 的认证 options 和 `recoveryEvidence`。
2. 没有恢复证据时，浏览器弹一次设备提示确认当前 passkey（状态行 "Confirm with your passkey…"）；恢复码登录后 10 分钟内不弹，证据在完成时用掉。提示被关闭或被浏览器拒绝时 "The passkey prompt was closed. Nothing changed."，不发完成请求。
3. `POST /api/identity/passkey/regenerate` 或 `/reset` `{challenge,password,response?}`：有恢复证据时不带 `response`。账号页不提供恢复码输入框，没有当前 passkey 时先用恢复码登录（表单说明写明这一点）。

只认服务端的成功：重新生成只有拿到恰好 10 个格式正确、互不相同的码才在行下面板显示一次（Copy codes、Done；面板折完收起后页面才刷新计数）；重置只有 `reset: true` 才把浏览器送到登录页，再次登录即进入首次绑定。认证器账号的同一对表单多一个 Authenticator code 输入框，走 `/api/identity/mfa/*`，见 [identity-mfa.md](identity-mfa.md) 操作 5–6（那里也列出所有失败文案）。

账号页的五张行内表单（Security 卡 Password 行的 Change 见 [identity-password.md](identity-password.md)，以及上面的 Replace、Regenerate、Reset；页面最下面一张卡的 Delete 见 [account-delete.md](account-delete.md)）共用 `src/components/app/row-form.tsx` 的外壳：行上的切换按钮、行下的面板（展开与收起的动效在 `src/components/app/unfold.tsx`，规则见 DESIGN.md「Account page」）、一直挂着的状态行、同一时刻只提交一次，以及展开时与提交后的焦点。Replace 的证明段（begin、没有恢复证据时确认当前 passkey、`/replace` 请求）也和重新生成、重置、删除账号一样走 `src/components/app/two-step-proof.ts` 的 `prove()`；注册段与文案仍在 `replace-passkey.tsx`。这是 9.6 的代码整理，接口、证据规则、文案和页面表现都没有变。

## API 与验证

Passkey POST `/api/identity/passkey/begin` 接收 `purpose: authenticate | regenerate | reset | replace | delete`；返回 `action`、opaque `challenge`、`expiresAt` 与 WebAuthn `options`。`/setup`、`/login`、`/regenerate`、`/reset` 接收 `{challenge,response,password?}`；管理必须 password。`/replace` 接收 `{challenge,password,response?}` 并返回注册阶段，`/replace-finish` 接收 `{challenge,response}`，见上节。`/delete` 接收 `{challenge,password,response?}`，抹掉账号并清 Cookie，见 [account-delete.md](account-delete.md)。恢复码路径继续使用 `/api/identity/mfa/*`。`POST /api/identity/mfa/actions` 返回当前 session 的可用操作，不返回私密凭据。

执行 `PG_TEST_DATABASE_URL=... npm run test:pg` 验证真实 PG 与实际 P-256 签名、失败回滚、迁移保留和 TOTP 回归（更换 passkey 的每一行矩阵在 `tests/postgres/passkey-replace.test.ts`）；邮件回归 `npm run test:mail`。浏览器脚本需先 `npm run build`，随后执行：

```sh
PG_TEST_DATABASE_URL=postgresql://USER@127.0.0.1:PORT/geofeed_test_NAME \
PLAYWRIGHT_MODULE=/absolute/path/to/playwright \
CHROMIUM_EXECUTABLE=/absolute/path/to/chrome \
node tests/browser/passkey.cjs
```

脚本在随机 schema、回环 HTTPS 和 CDP 虚拟认证器上验证：受限会话在 `/identity/mfa` 的 passkey 与认证器首次绑定、passkey 登录、取消、可用操作读取失败（状态行改说 "Unable to load verification options…"，不再停在 "Checking your verification options…"）、无效服务器响应和恢复码登录；完整会话打开 `/identity/mfa` 落到 `/account`；账号页的五张表单：
- **Change**：1280px 下展开后焦点在 Current password；浏览器的长度检查不发请求，焦点到 New password；错误的当前密码（401）后焦点回到 Current password；429、400、503 与中断的请求各显示自己的文案（这几步不查焦点）；以上都不改密码。390px 下再做一次长度检查，然后真正修改（等待中按钮变灰 "Changing…"）：说 "Password changed. Other sessions were signed out."，表单收起，焦点回到行上的 Change，Sessions 只剩 1 个，另一个浏览器的下一次页面加载回到登录。回到 1280px，没有其他会话时再改一次只说 "Password changed."，焦点回到 Change；之后只有最新的密码能登录。
- **Replace**：1280px 下展开后焦点在 Current password；当前 passkey 的提示被关闭、密码错误后各说没有改变，焦点回到 Current password；begin 限流（429）说 "Too many attempts…"（不查焦点）；这三步都不换 passkey。两次设备提示依次显示 "Confirm with your current passkey…"（按钮变灰 "Replacing…"）与 "Create the new passkey on your device…"，然后说 "Passkey replaced."，焦点回到行上的 Replace，新 passkey 能登录。390px 下新 passkey 的提示被关闭时保留注册阶段：说明改为 "Confirmed. Your device can now create the new passkey."，焦点在 Create new passkey，passkey 不变；用它重试而保存的应答丢失（替换其实已生效）时说无法确定，重新要求密码，焦点回到 Current password；再走一次两次提示后说 "Passkey replaced."，焦点回到 Replace，新 passkey 能登录。
- **Regenerate**：passkey 账号在 1280px 下遇到五种丢失或不合格的应答、限流、关闭提示与错误密码，都不出码、计数不变（这几步不查焦点）；390px 下关闭提示后焦点回到 Current password，真正重新生成时（等待中按钮变灰 "Regenerating…"）码表出现并取得焦点，10 个码格式正确、互不相同，手机一列、1280px 两列，Copy codes 写入剪贴板，Done 后计数变为 10，刷新后码不再出现，旧码不能登录、新码可以。认证器账号的表单在 390px 下检查后，于 1280px 凭恢复证据重新生成（请求只带 challenge 与 password；不查焦点）。
- **Reset**：passkey 账号在 390px 下（恢复码登录后）先遇到不合格的成功应答（`{code:0,data:{}}`），说 "Couldn't tell whether two-step verification was reset. Reload to check."，页面不离开，passkey 仍在（不查焦点）；随后只凭密码重置（请求只带 challenge 与 password，不弹提示）：本浏览器到登录页，passkey 与恢复码删除，所有会话结束，另一个浏览器随即回到登录，再次登录进入首次绑定。认证器账号的表单在 390px 下检查后，于 1280px 缺动态码时焦点到 Authenticator code，动态码错误时焦点回到 Current password，再凭动态码重置（等待中按钮变灰 "Resetting…"）。
- **Delete**（票 10）：平台管理员的账号页没有这张卡。1280px 下从 Overview 走到账号页，展开后焦点在 Current password，整张表单都在窗口里；填了密码再点 Cancel，没有发出任何写请求，焦点回到行上的 Delete。密码错误、关闭提示、抹除的最后一条语句出错，各说没有改变，账号、passkey 与记录都在；另一个 passkey 账号在 390px 下同样走一遍再删成。等待设备提示时按钮变灰 "Deleting…"；passkey 账号删成后到登录页，句下说 "Your account was deleted."，网址里没有 `?deleted=1`，Cookie 已清；用删掉的账号登录说 "Email or password is incorrect."，按 Back 也看不到原来的页面。认证器账号没填动态码时焦点到 Authenticator code，填错时说不匹配；应答丢失（其实已经删掉）时说无法确定，之后在原页再按一次、在另一个标签页按一次都到登录页，不说 "Nothing changed"。一个标签页留在旧账号的表单上，浏览器随后用恢复码登录了密码相同的另一个账号：在旧标签页按 Delete account 到登录页，没有发出 `/delete`，两个账号都在。390px 下凭恢复证据删除（请求只带 challenge 与 password）：登录页说一次，刷新后不再出现，另一个浏览器下一次打开页面回到登录。
- **展开与收起**（`unfold.tsx`，在页面里逐帧跟踪）：Change 的表单在 390px 与 1280px 下约 80ms 时只展开了一部分、仍在淡入，300ms 内完全展开、不裁切、光标在 Current password；点 Cancel 的当帧 `aria-expanded="false"`、收起中的表单 `inert`、焦点在行上的 Change，300ms 内离开 DOM；表单下的状态行有文字时（长度检查那句），它随表单一起折回淡出，文字留到折完才清空，不会一帧掉成零高度。减少动效（`prefers-reduced-motion`）时两端都在第一帧到位。收起途中再点 Change 会折回来，始终只有一份表单，上面 Change 的各项检查就在这份表单上进行。Regenerate 成功时表单收起（`inert`）的同时码表展开，10 个码从码表出现那一刻起就在码表里，每帧都不变；Done 后码表折起，焦点回到行上的 Regenerate，10 个码每一帧都原样留在码表里，直到它折完离开 DOM，码表上方那句 "Save these 10 codes now…" 随码表一起折回，随后该行显示 "10 of 10 left"。这些过程中页面都不横向滚动。

焦点只在上面写明的地方检查；账号页表单的 Cancel 只在 Change 与 Delete 上点。五张表单的成功与失败在 1280px 与 390px 下都走过；展开的表单与恢复码面板在 390px 无横向滚动。结束关闭服务、浏览器并删除自身测试 schema。临时 TLS/SQLite 夹具留在 `/tmp/opencode/passkey-browser-*`。无外部邮件或设备。Linux PG 17.10、Chromium 虚拟认证器结果不能代表真实硬件、安全密钥、系统同步 Passkey、Windows 或正式域名兼容性；这些部署前仍需实机验证。
