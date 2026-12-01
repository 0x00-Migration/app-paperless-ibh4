# Paperless 文档归档（Paperless-ngx 迁移）

Star Hunter 比赛作品 · 参赛账号 `ibh4` · 应用 ID `paperless` · 目标系统 Linux x86_64 Dopame OS。

把 Paperless-ngx 打包成可在 Dopame OS 上直接安装、离线运行的桌面应用：扫描 PDF 上传后由
Tesseract 做 OCR，进入全文索引，可用正文关键词搜索，并按匹配规则自动打标签。

## 1. 上游版本与许可

| 项目 | 内容 |
| --- | --- |
| 上游 | [paperless-ngx](https://github.com/paperless-ngx/paperless-ngx) **v3.5.1**（2026-11-18） |
| 许可 | GNU GPL v3.0 only，完整文本见 [LICENSE](./LICENSE) |
| 运行时来源 | `ghcr.io/paperless-ngx/paperless-ngx:3.5.1`（linux/amd64） |
| 镜像清单 | `sha256:f477d12a1ff8740d9a32bccc50814cd7740bf00d5e2694c294ae0334bb956539` |
| 前端 | 直接复用上游 Angular 构建产物（`src/documents/static/frontend/`），未改界面 |

第三方组件（Tesseract、Ghostscript、unpaper、qpdf、Redis、Debian 系统库等）遵循各自许可证，
详见 [NOTICE](./NOTICE) 与运行时内的 `/usr/share/doc/*/copyright`。

## 2. 补丁说明

**没有修改上游 Python/Django 源码、数据模型、消费任务或搜索流程。** 本仓库只新增：

- `server.ts`：薄 Bun 后端。负责解包运行时、拉起子进程、同源反向代理（HTTP + WebSocket）、
  首次启动创建管理员。
- `scripts/fetch-runtime.py`：可重跑的构建脚本，按 digest 拉取上游镜像层、解包 rootfs、
  补齐 Redis，并做 x86_64 架构检查后确定性打包。
- `acde.config.jsonc`：Dopame 应用清单（`entry` 为 `/`，页面由后端渲染）。

排障补丁全部通过环境变量完成（例如静态目录、Tesseract 数据目录、Ghostscript `GS_LIB`、
`LD_LIBRARY_PATH`、`PYTHONHOME`），没有就地改文件。

## 3. 随包服务与通信方式

```
窗口页面 (http://acde.local)
   │  同源 fetch / WebSocket
   ▼
Bun 后端（acde 私有 Unix socket，由平台分配）
   ├── HTTP/WS 反向代理 → granian (Django ASGI)  127.0.0.1:<动态端口>
   ├── Celery worker（单并发，OCR 一次一份）     Redis broker
   └── Redis 7（应用私有 Unix socket：<数据目录>/run/redis.sock）
```

- 数据库：SQLite（`<数据目录>/data/db.sqlite3`），迁移由上游 `manage.py migrate` 完成。
- 全文索引：上游 Tantivy 索引，位于 `<数据目录>/data/index`。
- 媒体、消费目录、导出目录：`<数据目录>/{media,consume,export}`。
- 配置与密钥：`<数据目录>/secret_key`（首次启动随机生成，权限 600）。
- 评审机不需要安装 Python、Redis、Tesseract、Ghostscript 或任何 OCR 工具，全部随包。

## 4. 现场安装服务

**没有**现场安装服务。应用为纯本地安装包：首次打开时自解包运行时（约 1–2 分钟），
之后不再依赖网络。OCR 完全离线（Tesseract `eng` 语言包随包）。

## 5. 首次启动

1. 首次打开会显示进度页（解包 → 数据库迁移 → 建索引 → 启动服务）。
2. 就绪后进入“创建管理员账号”页面：设置用户名、密码（≥8 位）、可选邮箱。
   密码只写入应用数据目录，**仓库中不含任何固定管理员密码**。
3. 创建完成后跳转到 Paperless 登录页，用刚创建的账号登录。

首次启动用时：见第 9 节实测记录。

## 6. 四项核心验收步骤

测试材料在 [`test-data/`](./test-data/)（均为自造、可公开提交的扫描件，不含真实证件/发票/病历）。

### 6.1 管理员登录
空数据目录启动 → 创建管理员 → 登录 → 右上角退出 → 重新登录成功。

### 6.2 扫描 PDF 的 OCR 与全文搜索
1. 上传 `test-data/scan-01-marker.pdf`（纯图片页，无文字层；页面印有唯一测试词）。
2. 等待任务完成后，在搜索框输入该唯一词。
3. 能检索并打开该文档。文档文件名、标题、标签均不含该词，证明命中来自 OCR 正文。

### 6.3 文档元数据
给文档添加标签、通讯方、文档类型 → 保存 → 刷新 → 关闭并重开应用 → 三个字段仍正确。

### 6.4 规则自动打标签
1. 在“管理 → 匹配规则”新建规则（例如“正文或标题包含 `INVOICE-ARCHIVE` → 标签 `归档-自动`”）。
2. 导入 `test-data/scan-02-match.pdf`（符合规则），验证自动贴上目标标签。
3. 导入 `test-data/scan-03-nomatch.pdf`（不符合规则），验证未被误贴标签。

## 7. 新功能（相对上游 v3.5.1）

（见第 10 节“加分项”实测结论；只在确有差异且可验证时才列入。）

## 8. AI 工具

开发过程使用 Trae（模型 DeepSeek-V4.1-Flash）作为编码代理：环境排查、脚本编写、
Dopame/acdev 集成、端到端验证与文档整理。上游 Paperless-ngx 源码未由 AI 修改。

## 9. 实测记录

| 项目 | 结果 |
| --- | --- |
| macOS 调试（acdev dev） | 待记录 |
| linux/amd64 集成（Dopame 虚拟机） | 待记录 |
| Dopame 实际窗口测试 | 待记录 |
| 首次启动用时（含解包） | 待记录 |
| 单页 OCR 耗时 | 待记录 |
| 安装包大小 | 待记录 |

## 10. 构建与复现

前置：Bun ≥ 1.4、acdev 0.1.3、Python 3.10+（仅构建期使用）。

```sh
curl -fsSL https://pkgs.dopame.ai/acdev/install.sh | sh
bun install --frozen-lockfile

# 1) 抓取并打包 linux/amd64 运行时（约 780 MB 下载；结果写入 public/runtime/）
python3 scripts/fetch-runtime.py

# 2) 校验与打包
acdev check --platform linux
acdev build            # 产物在 .acde/
```

## 11. 已知限制与未验证事项

- 目标机需具备 Bun/Node 运行时以启动应用后端（Dopame OS 自带）。
- OCR 语言默认仅 `eng`；其他语言可在 `PAPERLESS_OCR_LANGUAGE` 中指定，但需对应语言包。
- 未做多用户/多租户、邮件收取、AI 向量检索等上游可选功能的验收。
- 其余未实测项在第 9 节逐条标注。
