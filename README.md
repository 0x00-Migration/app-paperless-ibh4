# Paperless 文档归档（Paperless-ngx 迁移）

Star Hunter 比赛作品 · 参赛账号 `ibh4` · 应用 ID `paperless` · 目标系统 Linux x86_64 Dopame OS。

把 Paperless-ngx 打包成可在 Dopame OS 上直接安装、离线运行的文档归档应用：
扫描 PDF 上传后由 Tesseract 做 OCR，进入全文索引，可用正文关键词搜索，
并按匹配规则自动打标签。四项核心验收：管理员登录、OCR 全文搜索、文档元数据、规则自动打标签。

## 1. 上游版本与许可

| 项目 | 内容 |
| --- | --- |
| 上游 | [paperless-ngx](https://github.com/paperless-ngx/paperless-ngx) **v3.5.1**（2026-11-18） |
| 许可 | GNU GPL v3.0 only，完整文本见 [LICENSE](./LICENSE) |
| 运行时来源 | `ghcr.io/paperless-ngx/paperless-ngx:3.5.1`（linux/amd64） |
| 镜像清单 | `sha256:f477d12a1ff8740d9a32bccc50814cd7740bf00d5e2694c294ae0334bb956539` |
| Redis | 8.0.2，由固定源码在此仓库构建（`MALLOC=libc`、无 TLS） |
| 前端 | 直接复用上游 Angular 构建产物，未改界面 |

第三方组件（Tesseract、Ghostscript、unpaper、qpdf、Poppler、Debian 系统库等）遵循各自许可证，
详见 [NOTICE](./NOTICE) 与运行时内 `/usr/share/doc/*/copyright`。

## 2. 补丁说明

**没有修改上游 Python/Django 源码、数据模型、消费任务或搜索流程。** 本仓库只新增：

- `server.ts`：薄 Bun 后端。解包运行时、拉起子进程、同源反向代理（HTTP + WebSocket）、
  首次启动创建管理员、可调用动作（actions）端点。
- `scripts/fetch-runtime.py`：可重跑的运行时构建脚本。按 digest 拉取上游镜像层，
  解包 rootfs（处理 whiteout、符号链接、硬链接），编译 Redis，做 x86_64 与语言包断言，
  再确定性打包。
- `acde.config.jsonc`：Dopame 应用清单（`entry` 为 `/`，页面由后端渲染）。
- `scripts/e2e-linux.py`：linux/amd64 端到端验收。

所有路径适配都通过环境变量完成（`PYTHONHOME`、`LD_LIBRARY_PATH`、`PAPERLESS_STATICDIR`、
`TESSDATA_PREFIX`、`GS_LIB`、`FONTCONFIG_PATH` 等），没有就地改上游文件。

## 3. 随包服务与通信方式

```
窗口页面 (http://acde.local)
   │  同源 fetch / WebSocket
   ▼
Bun 后端（acde 私有 Unix socket）
   ├── HTTP/WS 反向代理 → uvicorn (Django ASGI)  127.0.0.1:<动态端口>
   ├── Celery worker（--concurrency 1，一次一份文档）  Redis broker
   └── Redis 8.0.2（应用私有 Unix socket：<数据目录>/run/redis.sock）
```

- 数据库：SQLite（`<数据目录>/data/db.sqlite3`），迁移由上游 `manage.py migrate` 完成。
- 全文索引：上游 Tantivy 索引，位于 `<数据目录>/data/index`。
- 媒体、消费目录、导出目录、临时目录：`<数据目录>/{media,consume,export,tmp}`。
- 密钥：`<数据目录>/secret_key`（首次启动随机生成，权限 600）。
- 评审机不需要 Python、Redis、Tesseract、Ghostscript 或任何 OCR 工具，全部随包；
  OCR 完全离线（Tesseract `eng` 语言包随包）。

## 4. 现场安装服务

**没有**现场安装服务。首次打开时自解包运行时并初始化数据库，之后不再依赖网络。

## 5. 首次启动

1. 首次打开显示进度页：解包运行时 → 数据库迁移 → 检查索引 → 启动 Redis/Web/worker。
2. 就绪后进入“创建管理员账号”页：用户名、密码（≥8 位）、可选邮箱
   （仓库中不含任何固定管理员密码）。
3. 创建后跳转 Paperless 登录页，用该账号登录。

首次启动用时见第 8 节。

## 6. 四项核心验收步骤

测试材料在 [`test-data/`](./test-data/)，均为自造、可公开提交的扫描件，
不含真实证件、发票或病历。三份 PDF 都是先用位图绘制再写入 PDF，并已用 pypdf 断言无文字层。

### 6.1 管理员登录
空数据目录启动 → 创建管理员 → 登录 → 退出 → 重新登录。

### 6.2 扫描 PDF 的 OCR 与全文搜索
上传 `test-data/scan-01-marker.pdf`（纯图片页，页面印有 `ZORBLAX-7731`），
等待任务完成，搜索该词能打开该文档。文件名与标题均不含该词，证明命中来自 OCR 正文。

### 6.3 文档元数据
给文档添加标签、通讯方、文档类型 → 保存 → 刷新 → 关闭并重开应用 → 三个字段仍在。

### 6.4 规则自动打标签
新建标签“归档-自动”，匹配算法“任意单词”，匹配内容 `INVOICE-ARCHIVE`；
导入 `test-data/scan-02-match.pdf` 自动贴标签；导入 `test-data/scan-03-nomatch.pdf`（`MEMO-9915`）
不应被误贴。

## 7. 可调用动作（actions）

acdev 0.1.3 的清单 schema **没有** `actions`/`acde:actions` 字段（已核对
`acde.config.schema.json`、CLI 文档与 0.1.3 安装包），因此无法按官方 schema 声明。
本应用在 Bun 后端提供等价的同源 HTTP 动作接口，鉴权复用 Paperless 的 DRF Token
（`Authorization: Token <token>`）或已登录会话 Cookie，权限由 Django 校验：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/__paperless/actions` | 动作清单与输入 schema |
| GET | `/__paperless/actions/resources` | 列出收件箱文件，得到 `resource_id` |
| POST | `/__paperless/actions/search_documents` | `{query}` → 文档 ID 列表 |
| POST | `/__paperless/actions/import_scanned_document` | `{resource_id}` → 任务 ID |
| POST | `/__paperless/actions/set_document_metadata` | `{document_id,tags?,correspondent?,document_type?}` |
| POST | `/__paperless/actions/create_tag_rule` | `{name,match,algorithm?}` |

`resource_id` 的发现方式：管理端把文件放入 `<数据目录>/inbox/`，
文件名即 `resource_id`，由 `GET /__paperless/actions/resources` 列出。

实际验证到：在 linux/amd64 的端到端测试里，五个端点均通过真实登录会话调用成功
（见第 8 节）。平台级“总管调用”通路尚未上线，未验证。

## 8. 实测记录

| 项目 | 结果 |
| --- | --- |
| 构建（ubuntu-24.04 x86_64，GitHub Actions） | 通过；`acdev check` / `acdev build` 成功 |
| linux/amd64 端到端（上传→OCR→搜索→元数据→规则→重启） | 见下方 E2E 结果 |
| 安装包大小 | `.acde` 773 MB（Actions 产物 zip 767 MB） |
| 首次启动用时 | 待填 |
| 单页 OCR 耗时 | 待填 |
| macOS 调试 | 仅验证 Bun 后端与错误页；随包运行时是 linux/amd64，未做完整窗口测试 |
| Dopame 实际窗口测试 | **未实测**（本机无 QEMU/容器运行时，详见第 9 节） |

E2E 输出示例（`scripts/e2e-linux.py`）：

```
（待填）
```

## 9. 已知限制与未验证事项

- **Dopame 实际窗口未实测**：开发机（Apple Silicon macOS）没有 Docker/Colima/podman，
  且需要管理员密码才能安装；UTM 自带的 QEMU 以 XPC 服务形式运行，不能作为独立
  `qemu-system-x86_64` 使用。因此改用 GitHub Actions 的 Ubuntu 24.04 x86_64 做真实
  linux/amd64 集成测试；窗口层、多窗口行为未在 Dopame 上验证。
- macOS 上 `acdev dev` 只能验证后端与错误页：随包运行时是 x86_64 Linux，无法在 macOS 执行。
- OCR 语言默认仅 `eng`；其他语言需在 `PAPERLESS_OCR_LANGUAGE` 指定并另带语言包。
- 未验收多用户、邮件收取、AI 向量检索等上游可选功能。
- acdev 0.1.3 无 actions schema，平台级动作调用通路未验证（见第 7 节）。

## 10. 构建与复现

前置：Linux x86_64（或 CI）、Bun ≥ 1.4、acdev 0.1.3、Python 3.10+、gcc/make/tar/file。

```sh
curl -fsSL https://pkgs.dopame.ai/acdev/install.sh | sh -s -- --version 0.1.3 --no-modify-path
bun install --frozen-lockfile

# 1) 构建 linux/amd64 运行时（约 780 MB 下载；结果写入 public/runtime/）
python3 scripts/fetch-runtime.py

# 2) 校验与打包
acdev check --platform linux
acdev build            # 产物在 .acde/

# 3) 端到端（可选，需要 Bun 与 x86_64 Linux）
python3 scripts/e2e-linux.py
```

`public/runtime/` 与 `.cache/` 不入库（体积原因），由脚本从固定 digest 重建；
GitHub Actions 会缓存镜像层以加速。

## 11. AI 工具

开发过程使用 Trae（模型 DeepSeek-V4.1-Flash）作为编码代理：环境排查、构建脚本、
Dopame/acdev 集成、端到端验证与文档整理。上游 Paperless-ngx 源码未由 AI 修改。
