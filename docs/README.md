# Geofeed Maintain · 文档索引

本目录包含 Geofeed Maintain 各核心模块的设计与行为说明。

## 基础与身份认证

- [PostgreSQL 基础层](postgresql-foundation.md) — 数据库配置、Schema 与显式迁移
- [数据库会话与授权](postgresql-sessions.md) — 会话生命周期、权限与撤权
- [注册与密码生命周期](identity-password.md) — 账号注册、邮箱验证、密码重置与限流
- [两步验证（TOTP 与恢复码）](identity-mfa.md) — 身份验证器绑定与恢复码
- [Passkey（WebAuthn）](identity-passkey.md) — Passkey 注册与登录
- [用户彻底删除自己的账号](account-delete.md) — 账号页自助删除：抹掉什么、留下什么、公开链接与文件何时消失
- [没验证的和被删除的账号自动抹掉](account-cleanup.md) — 满 30 天由发布 worker 抹掉：谁到期、日志怎么看、删错了怎么救回来
- [实时撤权与门禁](revocation-enforcement.md) — 角色变更、停用与会话失效
- [初始化首个管理员](bootstrap-admin.md) — 首次启动引导管理员账号（不用验证邮箱，登录后先填发信设置）

## 资源管理与 Feed 发布

- [用户 ASN 管理](user-asns.md) — ASN 记录维护
- [用户自建城市与邮编](user-locations.md) — 自定义地理字典条目
- [Prefix 管理](user-prefixes.md) — 前缀增删与维护
- [Prefix 位置标注](prefix-locations.md) — 国家、地区、城市与邮编标注
- [Prefix 路由同步](prefix-sync.md) — RIPEstat 路由前缀同步
- [Feed 生成与版本管理](feed-generation.md) — 异步发布任务、版本保留与回滚
- [公开 Feed 读取](public-feed.md) — RFC 8805 CSV 公开读取与可见性门禁

## 平台管理与工具

- [管理员用户目录与代改标注](admin-resources.md) — 用户与资源检索及审计
- [管理员停用账号与下架](admin-disable.md) — 账号停用、软删除（保留 30 天）与单条记录下架
- [管理员 MFA 重置](admin-mfa-reset.md) — 人工核验后重置两步验证
- [ISO 3166 地理字典同步](admin-dictionary.md) — 跟随 Debian iso-codes 正式版同步国家与地区
- [Settings 页](admin-settings.md) — 在网页上填写、测试并保存网站的发信设置（SMTP），打开或关掉公开页
- [公开页（落地页、说明文章、隐私说明与使用条款）](public-pages.md) — 不登录也能看的 `/`、`/guides/…`、`/privacy`、`/terms` 与别的语言：开着和关着各是什么样，怎么改字、改一篇文章、重新核对来源、加一页、重画预览图；**换了公司、国家或期限改哪里，数据库加了一列要做什么**
- [备份、版本回收与恢复演练](feed-backup.md) — 屏障备份、过期版本清理与恢复校验
- [负载测试说明](load-test.md) — 本地压测脚本说明
- [旧库迁移预检](migration-preflight.md) / [导入](migration-import.md) / [切流检查](cutover.md) — 从旧版 SQLite 迁移的只读预检与导入工具

## 架构决策记录（ADR）

设计取舍见 [`decisions/`](./decisions/) 目录。
