# Geofeed Maintain

用于维护 ASN 路由前缀的地理位置标注，并生成、发布符合 [RFC 8805](https://www.rfc-editor.org/rfc/rfc8805) 规范的 Geofeed CSV 的自托管 Web 应用。

在线站点：[https://geofeed.mcyuans.com](https://geofeed.mcyuans.com)

## 核心能力

- **多用户身份与安全**：邮箱注册验证、Argon2id 密码存储、数据库会话管理、TOTP 身份验证器、恢复码、WebAuthn Passkey，以及基于 PostgreSQL 的原子限流。
- **ASN 与 Prefix 管理**：从 RIPEstat 同步 ASN 的路由前缀，按国家、行政区（ISO 3166-1 / 3166-2）、自定义城市与邮编标注地理位置，支持批量编辑与草稿差异预览。
- **异步发布与版本管理**：独立的发布 Worker 将标注渲染为不可变 RFC 8805 CSV 版本文件（含 IPv4 `/24` 展开与冲突检查），保留最近 5 个版本并支持一键回滚。
- **公开读取门禁**：通过 `/geofeed/<public_id>/geofeed.csv` 提供公开 CSV 访问，每次请求实时核验可见性门禁，支持管理员实时下架。
- **平台管理**：用户与资源目录检视、账号停用（资料一直留着）、账号删除（保留 30 天，然后自动彻底抹掉）、单条记录下架、管理员重置 MFA、ISO 3166 地理字典同步（Debian `iso-codes` 官方正式版）、在网页上填写并测试发信设置（SMTP）。
- **备份与回收工具**：提供屏障一致性 PostgreSQL + Feed 文件备份、恢复演练以及过期版本文件回收脚本。

## 技术栈

- **框架**：Next.js 16（App Router / Turbopack）、React 19、TypeScript
- **界面**：Tailwind CSS 4、shadcn/ui
- **数据与认证**：PostgreSQL + Drizzle ORM、`@node-rs/argon2`、`otplib`、`@simplewebauthn/server`、`nodemailer`

## 快速开始

### 环境要求

- Node.js 22+（推荐 24+）
- PostgreSQL 16+（或使用自带的 `docker-compose.pg.yml` 启动本地开发数据库）

### 本地开发

1. 安装依赖：

   ```bash
   npm install
   ```

2. 参考 [`.env.postgres.example`](.env.postgres.example) 和 [`.env.example`](.env.example) 准备环境变量（切勿将真实密钥提交到代码仓库），启动 PostgreSQL：

   ```bash
   # 如使用 Docker 启动本地开发库（需先按 .env.postgres.example 准备 .env.postgres.dev）
   docker compose -f docker-compose.pg.yml --env-file .env.postgres.dev up -d
   ```

3. 执行数据库迁移、播种地理字典并创建首个平台管理员：

   ```bash
   npm run pg:migrate
   npm run locations:seed
   npm run admin:bootstrap
   ```

4. 启动开发服务器与后台 Worker：

   ```bash
   npm run dev
   npm run feed:worker   # 处理异步 Feed 发布任务（常驻模式可加 -- --loop，还会每小时清理到期的账号）
   npm run mail:worker   # 发送队列中的验证与重置邮件
   ```

5. 用首个管理员的邮箱和密码登录（不用验证邮箱），绑定两步验证，再打开 **Settings** 填写发信设置（SMTP），发一封测试邮件试通后保存。填好之前，注册验证和找回密码的邮件都在队列里等。详见 [`docs/admin-settings.md`](docs/admin-settings.md)。

应用默认运行在 `http://127.0.0.1:3000`。

## 常用命令

```bash
npm run dev              # 本地开发服务器
npm run build            # 生产构建（Next.js standalone）
npm run build:worker     # 打包独立 Worker/脚本到 .next/standalone/worker/*.mjs
npm run start            # 启动 standalone 生产服务器
npm run lint             # ESLint 检查

npm run pg:generate      # 根据 schema 生成 Drizzle 迁移
npm run pg:migrate       # 执行数据库迁移
npm run locations:seed   # 播种国家/地区基础字典
npm run admin:bootstrap  # 初始化首个平台管理员（一次性）

npm run feed:worker      # 执行 Feed 发布任务（支持 -- --loop 常驻，还会每小时清理到期的账号）
npm run mail:worker      # 发送一批队列邮件并清理过期限流计数
npm run feed:gc          # 回收已淘汰版本文件与孤儿目录
npm run backup:pg        # 带屏障一致性备份 PostgreSQL 与 Feed 文件
npm run backup:drill     # 备份恢复演练与完整性校验

npm run test:client      # 客户端与纯领域单元测试
npm run test:mail        # 本地回环 TLS/STARTTLS 邮件测试
npm run test:pg          # PostgreSQL 集成测试（需配置 PG_TEST_DATABASE_URL 指向 geofeed_test_* 库）
```

## 目录结构

```text
src/
├── app/                 # Next.js App Router 页面与 API 路由
│   ├── api/             # identity、manage、admin、locations、health
│   └── geofeed/         # 公开 RFC 8805 CSV 读取路由
├── components/          # 页面外壳、资源管理、身份认证与 UI 组件
├── lib/                 # 通用客户端工具
├── modules/             # 与框架无关的领域规则
├── infra/               # PostgreSQL、文件存储、RIPEstat、SMTP 与备份适配器
├── server/              # 服务端运行时装配与 HTTP 处理
└── types/
drizzle/                 # PostgreSQL 迁移文件
scripts/                 # Worker、迁移、播种、备份与演练 CLI 脚本
seed/                    # 基础国家与行政区字典种子
tests/                   # 单元测试与 PostgreSQL 集成测试
docs/                    # 各功能模块设计文档与 ADR
```

## 部署注意事项

- **单实例 + 共享存储目录**：已发布的版本文件保存在 `FEED_STORAGE_DIR`（默认 `<DATA_DIR>/feeds`），Web 应用、发布 Worker 与版本回收进程必须读写同一个持久目录；不支持 Serverless 环境。
- **反向代理**：公开 Feed 路由 `/geofeed/*/geofeed.csv` 应始终反代至应用，不要让 Web 服务器直接以静态目录方式暴露存储路径，以确保可见性门禁与即时下架生效。

## 文档

详细的功能设计、安全约束与架构决策见 [`docs/README.md`](docs/README.md)，界面设计规范见 [`DESIGN.md`](DESIGN.md)。

## License

本项目基于 [MIT License](LICENSE) 开源。
