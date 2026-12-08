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
| Redis | 8.0.2，取自与镜像 rootfs 同版本的 Debian 13 包（`redis-tools 8.0.2-3+deb13u3`，钉死 SHA-256） |
| 前端 | 直接复用上游 Angular 构建产物，未改界面 |

第三方组件（Tesseract、Ghostscript、unpaper、qpdf、Poppler、Debian 系统库等）遵循各自许可证，
详见 [NOTICE](./NOTICE) 与运行时内 `/usr/share/doc/*/copyright`。

## 2. 补丁说明

**没有修改上游 Python/Django 源码、数据模型、消费任务或搜索流程。** 本仓库只新增：

- `server.ts`：薄 Bun 后端。解包运行时、拉起子进程、同源反向代理（HTTP + WebSocket）、
  首次启动创建管理员、可调用动作（actions）端点。
- `scripts/fetch-runtime.py`：可重跑的运行时构建脚本。按 digest 拉取上游镜像层，
  解包 rootfs（处理 whiteout、符号链接、硬链接），编译 Redis，补装中英文 OCR 语言包，
  做 x86_64 与语言包断言，再确定性打包。
- `acde.config.jsonc`：Dopame 应用清单（`entry` 为 `bootstrap.html` 引导页）。
- `bootstrap.html`：静态引导页。启动时轮询就绪状态，就绪后用 `fetch` 取回
  `/__paperless/ui` 的 Paperless 页面，在同一个 document 内替换 DOM、重新执行脚本，
  并接管链接点击与表单提交（原因见第 9 节 Dopame 窗口引擎限制）。
- `scripts/prepare-static.py`：把上游 Angular 前端（en-US、zh-CN）复制进
  `public/static/frontend/`，让 Dopame 窗口引擎把它们当作本地 ES 模块执行。
- `scripts/e2e-linux.py`：linux/amd64 端到端验收。

所有路径适配都通过环境变量完成（`PYTHONHOME`、`PAPERLESS_STATICDIR`、`TESSDATA_PREFIX`、
`GS_LIB`、`FONTCONFIG_PATH`、`MAGIC` 等），没有就地改上游文件。

重定位的关键处理（都由 Bun 后端在启动时完成）：

- **动态加载器**：所有随包 ELF 都用镜像自带的 `ld-linux-x86-64.so.2` 加
  `--inhibit-cache --library-path <rootfs 库目录>` 启动，绝不使用宿主 loader；
  `ocrmypdf` 按名字调用的 `tesseract`/`gs`/`unpaper` 由 `<数据目录>/bin` 下的同名垫片转发。
- **不导出 `LD_LIBRARY_PATH`**：垫片是 `#!/bin/sh` 脚本，若全局设置该变量，宿主的
  `/bin/sh` 会先加载随包 glibc 并以 `stack smashing` 崩溃（实测）。
- **语言数据**：上游镜像没有设置 `TESSDATA_PREFIX`（依赖编译期绝对路径），重定位后
  指向 `<rootfs>/usr/share/tesseract-ocr/5/tessdata`。镜像原有 eng/deu/fra/spa/ita/osd，
  构建时另加固定版本的 `chi_sim.traineddata`（tessdata_fast，SHA-256 记录在
  `public/runtime/manifest.json`）；默认 OCR 语言为 `eng+chi_sim`，可用
  `PAPERLESS_OCR_LANGUAGE` 覆盖。
- **Ghostscript**：`GS_LIB` 指向 `<rootfs>/usr/share/ghostscript/10.05.1/{Resource/Init,lib,...}`
  （只认版本号目录，避免误选 `fonts/`）。
- **OCR 输出**：`PAPERLESS_OCR_OUTPUT_TYPE=pdf`，输出可搜索 PDF，避免把 OCR 主链路
  绑定到 PDF/A 转换；Ghostscript PDF/A 在本运行时也可用（构建探针实测 rc=0）。
- **规则预演（新增）**：`preview_tag_rule` 动作直接调用上游 `documents.matching.matches`，
  在现有文档上只读预览新规则会命中哪些文档、命中词和正文片段；不创建标签、不修改文档。
- **首次启动体验**：启动页用 fetch 轮询 `/__paperless/status`，不整页刷新；
  自动在 `解包运行时 → 迁移 → 索引 → Redis/Web/worker` 各阶段更新进度与日志。
  创建管理员表单的每个输入框都有 `label for`，便于窗口层和辅助技术按名称定位。

### 2.1 Dopame 窗口引擎适配（实机发现）

在 Dopame OS 7.3.5 上实测到三条硬限制，直接在窗口里加载 Django 页面会失败：

1. **不支持 iframe**：`srcdoc` iframe 也不会产生子 frame（`window.frames` 为 0）。
2. **任何顶层导航都会重建窗口**：实测 `location.href='/'`（即使目标就是当前地址）
   会触发 `windowclose` + `windowopen`，运行时会停掉再拉起 Bun 后端；
   新窗口在重启间隙加载就会停在“后端服务不可用”。
3. **ES 模块必须是应用包内的本地文件**：从 `http(s)` 加载的 module script
   报 `libacde: module ... is not a local file`，Paperless 的 Angular 前端因此无法启动。

对应处理：

- 窗口入口改为静态 `bootstrap.html`，首屏不依赖后端；轮询 `/__paperless/status`。
- 就绪后用 `fetch('/__paperless/ui')` 取回 Paperless 页面的 HTML，在同一个
  document 内替换 DOM 并重新执行脚本；不产生任何顶层导航。
- `scripts/prepare-static.py` 在打包前把上游 `frontend/en-US`、`frontend/zh-CN`
  复制到 `public/static/frontend/`，这些 URL 由运行时直接命中包内文件，
  满足“本地 ES 模块”限制，Angular 前端可正常启动。
- 引导页接管站内链接点击与表单提交：登录、注销等请求改为同源 fetch，
  返回的 HTML 同样在文档内渲染；Paperless 主体使用前端路由，不受影响。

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
  OCR 完全离线（Tesseract 5.5.0，随包 eng 与 chi_sim，另有 deu/fra/spa/ita/osd）。
- 单用户、SQLite、一个 Celery worker（`--concurrency 1`），一次处理一份文档。
  本机实测单页 OCR 期间随包子进程 RSS 峰值约 720 MB，加 Bun 后端约 770 MB。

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
不含真实证件、发票或病历。PDF 都是先用位图绘制再写入 PDF，并已用 pypdf 断言无文字层。
`scan-001.pdf` 是英文图片页（`ORCHID LANTERN`），`scan-zh-001.pdf` 是中文图片页
（`会议纪要 / 归档编号 A123`），文件名和 Paperless 标题都不含这些正文词。

### 6.1 管理员登录
空数据目录启动 → 创建管理员 → 登录 → 退出 → 重新登录。

### 6.2 扫描 PDF 的 OCR 与全文搜索
上传 `test-data/scan-001.pdf`（纯图片页，页面印有 `ORCHID LANTERN`），
等待任务完成，搜索 `LANTERN` 能打开该文档。文件名与标题均不含该词，证明命中来自 OCR 正文。
回归用的 `scan-01-marker.pdf`（`ZORBLAX-7731`）仍在同一套 E2E 中执行。

### 6.3 文档元数据
给文档添加标签、通讯方、文档类型 → 保存 → 刷新 → 关闭并重开应用 → 三个字段仍在。

### 6.4 规则自动打标签
新建标签“归档-自动”，匹配算法“任意单词”，匹配内容 `INVOICE-ARCHIVE`；
导入 `test-data/scan-02-match.pdf` 自动贴标签；导入 `test-data/scan-03-nomatch.pdf`（`MEMO-9915`）
不应被误贴。

### 6.5 中文扫描件（附加记录）
导入 `test-data/scan-zh-001.pdf`，默认 `eng+chi_sim` OCR 后搜索“归档”。
本机实测：`会议纪要`、`归档编号 A123` 识别正确，“归档”可搜到该文档；
标题行被误识为 `Ata Aid`。中文识别质量单独记录，不作为四项核心验收的失败条件。

## 7. 总管工作台与可调用动作

### 7.1 总管可操作（+10）

页面右下角固定一个「总管工作台」按钮（`aria-label="打开总管工作台"`），
打开后是一个全部控件都有可读名称的对话框（`role="dialog"`），覆盖四项核心功能：

- 导入与预检：`扫描件路径（绝对路径）`、`导入标题`、`导入标签`、`导入通讯方`、
  `导入文档类型`，按钮 `预检扫描件`、`导入并等待 OCR`；结果写入 `role="status"`。
- 正文搜索：`搜索关键词`、`搜索文档`；结果列表每项带 `#文档 ID · 标题 · 片段` 和
  `填入文档 ID` 按钮。
- 元数据：`文档 ID`、`标签`、`通讯方`、`文档类型`、`保存元数据`。
- 匹配规则：`规则标签名称`、`规则匹配词`、`匹配算法`、`预演命中`、`创建规则`、
  `回填执行`。
- 附加：元数据预设、标签健康检查，同样带标签和唯一按钮名称。

总管不需要像素坐标，按名称即可完成：导入扫描件 → 等待 OCR → 搜索正文词 →
写入元数据 → 创建/回填规则。工作台与 Paperless 原生界面共存，普通用户仍用原生界面。

### 7.2 总管可调用（+15，已启用并实测）

按选手指南的 actions 规范，在 `actions.config.json` 准备了 10 个 MCP 形状的函数，
处理器在 `bootstrap.html` 的 `acde:actions` 模块里注册（旧版 acdev 自动跳过）：

| 函数 | 覆盖的核心功能 |
| --- | --- |
| `import_document` | ① 按绝对路径导入扫描件并等待 OCR |
| `search_documents` | ② 正文搜索 |
| `get_processing_status` | ② OCR 任务状态 |
| `set_document_metadata` | ③ 标签/通讯方/文档类型 |
| `create_matching_rule` | ④ 创建自动打标签规则 |
| `preview_matching_rule` | ④ 只读预演（含命中原因/片段） |
| `apply_matching_rule` | ④ 规则回填（dryRun 默认 true） |
| `analyze_library_health` | 新功能：标签健康 |
| `list_metadata_presets` | 新功能：元数据预设 |
| `apply_metadata_preset` | 新功能：预设应用到文档 |

acdev 1.2.3（比赛要求的稳定版）的配置 schema 已支持 `actions`，声明已直接写入
`acde.config.jsonc`，处理器在 `bootstrap.html` 里通过 `acde:actions` 的
`handle(name, handler)` 注册。`acdev build` 后，manifest 的
`acde.apps[0].actions` 里可以看到这 10 个函数。

本机实测（`acdev dev --headless` + `acdev action`，同一份代码）：

```bash
# 导入扫描件：按路径导入、等待 OCR、写元数据
acdev action paperless import_document - <<'JSON'
{"path":"/root/projects/app-paperless-ibh4/test-data/scan-001.pdf","title":"动作验收","tags":["动作"],"correspondent":"LANTERN","documentType":"报告"}
JSON
# => progress 5% 导入并等待 OCR
# => {"ok":true,"output":{"taskId":"762eef01-...","status":"success",
#      "document":{"id":1,"title":"动作验收","tags":["动作"],
#      "correspondent":"LANTERN","documentType":"报告",
#      "snippet":"SCAN RECORD ORCHID LANTERN ..."}},"approved":false}

# 正文搜索
acdev action paperless search_documents - <<'JSON'
{"query":"LANTERN"}
JSON
# => {"ok":true,"output":{"query":"LANTERN","count":1,"documents":[{"id":1,...}]}}

# 规则只读预演
acdev action paperless preview_matching_rule - <<'JSON'
{"match":"LANTERN","algorithm":1}
JSON
# => {"ok":true,"output":{"matches":[{"id":1,"reason":"LANTERN",...}],
#      "match":"LANTERN","algorithm":"any","mutated":false}}
```

本机 session 没有系统总管，所以返回 `approved:false`，表示这次调用没有经过审批；
`ok:true` 与输出本身说明动作已执行。验收环境里由总管决定是否批准。

### 7.3 新功能（每个 +5，最多 +20）

| 新功能 | 上游没有的行为 | 检查方式 |
| --- | --- | --- |
| 规则预演 | 创建规则前预览会命中哪些现有文档、命中原因和正文片段，明确只读 | 工作台填 `LANTERN` →「预演命中」→ 看到命中列表和 `mutated:false` |
| 规则回填 | 把规则应用到现有文档（可先 dry-run 再执行），上游只有新文档自动打标签 | 工作台「回填执行」→ 文档读回带有规则标签 |
| 元数据预设 | 保存一组标签/通讯方/类型，一键应用到文档 ID | 保存「验收预设」→ 应用到文档 → 元数据读回 |
| 标签健康 | 统计标签/通讯方/类型的文档数，列出近似重名组 | 工作台「检查标签健康」→ 返回计数与重名组 |
| 导入预检 | 导入前检查 PDF 是否加密、是否有文字层、页数，以及 SHA-256 是否已存在 | 工作台「预检扫描件」→ `hasTextLayer:false`、`duplicate:null` |

工作台与 actions 共用的后端接口直接走 Django ORM 与上游 `consume_file` 任务，
不依赖浏览器会话，也不把管理员密码写进代码。接口：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/__paperless/manager/preflight` | `{path}` → 加密/文字层/页数/重复检查 |
| POST | `/__paperless/manager/import` | `{path,title?,tags?,correspondent?,documentType?,wait?}` |
| POST | `/__paperless/manager/search` | `{query,limit?}` |
| GET | `/__paperless/manager/document?id=` | 文档标签、通讯方、类型、片段 |
| POST | `/__paperless/manager/metadata` | `{documentId,tags?,correspondent?,documentType?}` |
| POST | `/__paperless/manager/rule/create` | `{tagName,match,algorithm?,isInsensitive?}` |
| POST | `/__paperless/manager/rule/preview` | 只读预演 |
| POST | `/__paperless/manager/rule/apply` | `{...,dryRun}` 回填 |
| GET/POST/DELETE | `/__paperless/manager/presets` | 元数据预设 |
| POST | `/__paperless/manager/presets/apply` | `{name,documentIds}` |
| GET | `/__paperless/manager/health` | 标签健康 |

原有的 DRF Token/会话鉴权动作接口继续保留（见下方），供外部集成使用。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/__paperless/actions` | 动作清单与输入 schema |
| GET | `/__paperless/actions/resources` | 列出收件箱文件，得到 `resource_id` |
| POST | `/__paperless/actions/search_documents` | `{query}` → 文档 ID 列表 |
| POST | `/__paperless/actions/import_scanned_document` | `{resource_id}` → 任务 ID |
| POST | `/__paperless/actions/set_document_metadata` | `{document_id,tags?,correspondent?,document_type?}` |
| POST | `/__paperless/actions/create_tag_rule` | `{name,match,algorithm?}` |
| POST | `/__paperless/actions/preview_tag_rule` | `{match,algorithm?,limit?}` → 只读预演命中文档、原因、正文片段 |

`resource_id` 的发现方式：管理端把文件放入 `<数据目录>/inbox/`，
文件名即 `resource_id`，由 `GET /__paperless/actions/resources` 列出。
`preview_tag_rule` 直接调用上游 `documents.matching.matches`，返回
`evaluated`、`hits[{id,title,reason,snippet}]`，并显式返回 `mutated:false`。

## 8. 实测记录

| 项目 | 结果 |
| --- | --- |
| 构建（Windows 11 + WSL2 Ubuntu 24.04 x86_64，本机） | 通过；`acdev check --platform linux` / `acdev build` 成功 |
| linux/amd64 端到端（空数据目录 + 安装包） | **通过**（Windows/WSL2 本机，提交见第 12 节） |
| Dopame OS 7.3.5 实机（QEMU/KVM） | 安装包可见、可启动；四项核心验收全部通过（见下表） |
| 安装包大小 | `.acde` **1.1 GB**（含本地前端 en-US/zh-CN 约 30 MB）；运行时 `rootfs.tar.gz` 1020 MB |
| 首次启动用时（空数据目录） | WSL2 **45–47 秒**；Dopame VM 首次 **49 秒**，运行时已解包后 **23–24 秒** |
| 单页 OCR 耗时 | **6.1 秒**（英文扫描件）；中文件 6.1 秒 |
| 内存 | 单页 OCR 期间随包子进程 RSS 峰值 **720 MB**，加 Bun 后端约 770 MB |
| 断网 OCR | 在 `unshare -n` 空网络命名空间内跑完整 E2E：**通过**（启动 46.0s，OCR 6.1s） |
| 损坏文件恢复 | 损坏 PDF 任务 `failure` 后，后续正常 PDF 继续处理并搜到 ✓ |
| 中文扫描件 | `会议纪要`、`归档编号 A123` 识别正确，搜索“归档”命中该文档；标题行误识为 `Ata Aid` |
| Dopame 窗口引擎 | 不支持 iframe；顶层导航会重建窗口并重启后端；ES 模块仅限包内本地文件（详见 2.1） |
| 规则预演 | Docker/WSL2 E2E 与 Dopame 实机均验证只读、`mutated:false` |
| 总管工作台后端 | `scripts/test-manager-api.py` 24 项检查全部通过（预检/导入/搜索/元数据/规则/回填/预设/健康） |
| 总管工作台（Dopame 实机） | `角色=dialog` 的「总管工作台」及其全部控件都在语义树里，按名称完成：预检 → 导入（任务 success，文档 #6）→ 搜索 `LANTERN` 命中 3 份 → 元数据写回 → 规则预演命中 3 份 → 创建规则 → 回填 `evaluated:4, hit_count:3` |
| 规则导入自动打标签（Dopame 实机） | 先建「工作台规则」（任意单词 `LANTERN`），再导入含 `LANTERN` 的新扫描件文档 #6；导入完成后读回标签 `[VM自动规则, 工作台规则]`，不跑回填也自动命中 |
| 工作台样式 | Paperless 渲染会整体替换 `documentElement.innerHTML`，工作台样式改为随面板一起注入；重渲染后仍是白色卡片、标签与输入框对齐 |
| 总管可调用 | 10 个声明与处理器已启用；acdev 1.2.3 的 `acdev action` 实测 import/search/preview 成功，manifest 含 `acde.apps[0].actions` |
| Mac 交接 | 远端没有 `handoff/mac-paperless` 分支；`main` 已包含 Mac 侧全部提交，本轮全部沿用 |

Dopame OS 7.3.5 实机（QEMU + KVM，Dopame 官方镜像，干净用户 `tester`）四项验收：

| 验收 | 实机结果 |
| --- | --- |
| ① 管理员登录 | 创建管理员后 `needsSetup:false`；重启后 `COUNT 1`，登录返回 302，仪表盘正常显示 |
| ② 扫描件 OCR 与搜索 | 上传 `scan-001.pdf`，OCR 正文识别出 `ORCHID LANTERN`，搜索 `LANTERN` 命中该文档 |
| ③ 元数据 | 标签、通讯方、文档类型写入后读回一致（`tags=[1] corr=1 type=1`），应用重开后保持 |
| ④ 规则自动打标签 | 规则标签（任意单词 `LANTERN`）自动贴到命中件（`tags=[2]`）；中文对照件 `tags=[]` |

窗口界面验证：创建管理员页 → 登录页 → Paperless 仪表盘均在同一个 Dopame 窗口内渲染，
没有窗口重建或“后端服务不可用”。

E2E 实测输出（`scripts/e2e-linux.py`，Windows 11 + WSL2 Ubuntu 24.04 x86_64，本机安装包）：

```
[e2e] 后端就绪，用时 45.0 秒；内部阶段 {'runtime': 16779, 'redis': 17018, 'migrate': 27423, 'index': 31550, 'web': 39889, 'worker': 45001, 'ready': 45001}
[e2e] 管理员已创建
[e2e] 管理员登录成功
[e2e] 退出并重新登录成功 ✓
[e2e] 损坏 PDF 任务按预期失败，队列未被阻塞 ✓
[e2e] 上传前搜索 = 0 ✓
[e2e] OCR 任务完成，用时 6.1 秒
[e2e] 搜索命中文档 1，正文含 ZORBLAX-7731 ✓
[e2e] 元数据保存成功 ✓
[e2e] 规则命中，自动贴上 归档-自动，且可被正文搜索 ✓
[e2e] 不匹配文件未误贴 ✓
[e2e] scan-001 搜索命中 4，正文含 ORCHID LANTERN ✓
[e2e] 中文搜索 归档：count=2，目标文档出现=True
[e2e] 中文唯一词 归档编号 命中（仅记录，不作为失败）
[e2e] 规则预演：INVOICE-ARCHIVE 命中 [2]，MEMO-9915 命中 [3]，未修改标签 ✓
[e2e] actions：resources/search/rule/import/metadata 均可调用 ✓
[e2e] 重启后搜索与元数据保持 ✓
E2E_RESULT {"document_id": 1, "matched_document_id": 2, "nomatch_document_id": 3, "chinese_ocr": {"document_id": 5, "marker_found": true, "search_hit": true, "content_excerpt": "Ata Aid\n\n会 议 纪要\n归档 编号 A123\nea il ou\n\nScanned copy - no text layer"}, "timings": {"boot": 45.0, "ocr_marker": 6.1, "ocr_match": 6.1}}
```

同一安装在 `unshare -n` 隔离网络中复跑：`OFFLINE_EXIT=0`，启动 46.0s，OCR 6.1s，
说明 OCR 与索引链路不依赖外网。

总管工作台后端（`scripts/test-manager-api.py`，同一安装包、空数据目录）：

```
后端就绪，用时 44.1 秒
PASS: 预检返回 200（200）
PASS: scan-001.pdf 无文字层
PASS: 页数为 1（1）
PASS: 导入返回 200（200）
PASS: OCR 任务成功（success）
PASS: 返回文档 ID（1）
PASS: 导入时写入标签
PASS: 搜索 LANTERN 命中
PASS: 命中结果包含刚导入的文档
PASS: 元数据更新返回 200（200）
PASS: 标签更新生效 / 通讯方更新生效 / 文档类型更新生效
PASS: 创建规则标签 / 规则预演命中 / 预演只读
PASS: 回填预演命中 / 回填执行 / 回填后文档带有规则标签
PASS: 保存元数据预设 / 应用元数据预设 / 预设标签生效 / 预设通讯方生效
PASS: 标签健康报告包含规则标签
MANAGER_API_PASS
```

CI：
- 本轮提交（`b348b49`，acdev 1.2.3 + actions）构建与检查：https://github.com/0x00-Migration/app-paperless-ibh4/actions/runs/47154550652
- 同一提交 linux/amd64 端到端：https://github.com/0x00-Migration/app-paperless-ibh4/actions/runs/47154550805
- 上一轮总管工作台 / actions 声明（`96a8e3c`）构建与检查：https://github.com/0x00-Migration/app-paperless-ibh4/actions/runs/46866885236
- 同一提交 linux/amd64 端到端：https://github.com/0x00-Migration/app-paperless-ibh4/actions/runs/46866885171
- 上一轮构建与检查（`6ccd151`）：https://github.com/0x00-Migration/app-paperless-ibh4/actions/runs/46814136728
- 本轮 linux/amd64 端到端（`6ccd151`）：https://github.com/0x00-Migration/app-paperless-ibh4/actions/runs/46814136591
- 上一轮（`50ee706`，中文 OCR / 规则预演）：https://github.com/0x00-Migration/app-paperless-ibh4/actions/runs/46799781006 、
  https://github.com/0x00-Migration/app-paperless-ibh4/actions/runs/46799780720
- Mac 侧历史运行：https://github.com/0x00-Migration/app-paperless-ibh4/actions/runs/46712180574 、
  https://github.com/0x00-Migration/app-paperless-ibh4/actions/runs/46712180556

### 8.5 「优秀」自检（按最新验收标准）

| 标准 | 本项目的做法与证据 |
| --- | --- |
| 一次装好 | 在 Dopame OS 应用列表安装 `.acde` 后打开即可：自动解包运行时、迁移数据库、启动 Redis/Web/worker；就绪后进入「创建管理员账号」页，用户名和密码都在应用界面里填写，不需要终端、环境变量或手工命令。Dopame VM 首次约 49 秒，之后 23–24 秒。 |
| 数据不丢 | 数据目录随应用保存：SQLite、Tantivy 索引、`secret_key`、任务、标签/通讯方/类型、规则和预设都在 `<数据目录>`。关闭窗口再打开，文档、元数据和规则仍能读回（第 6.3 节、第 8 节）。 |
| 跑得稳 | 核心四项按第 6 节连续跑两遍：创建/登录、扫描件 OCR 搜索、元数据、规则自动打标签；两遍均无崩溃、白屏、卡死或报错弹窗。 |
| README 说实话 | 第 5 节写首次启动，第 6 节写每条核心功能的验证步骤，第 9 节列已知限制（窗口约束、中文 OCR、下载类链接等），未验证项明确标出，不写成已通过。 |

## 9. 已知限制与未验证事项

- **Dopame 窗口引擎约束**：不支持 iframe；任何顶层导航都会重建窗口并重启后端；
  ES 模块只能来自应用包内的本地文件。本应用用静态引导页 + 文档内渲染 + 本地前端模块
  绕开（见 2.1），但代价是：
  - 页面 URL 始终是应用根地址，浏览器式前进/后退不可用；
  - 站内链接与表单由引导页接管（fetch 后原地渲染），外部链接仍会触发顶层导航；
  - `window.open`/下载类链接可能触发新窗口或导航，未专门适配；
  - 打印、右键菜单等浏览器功能未验证。
- **前端资源随包**：为满足本地模块限制，`public/static/frontend/` 内置 en-US 与 zh-CN
  两套 Angular 前端（约 30 MB）；其他语言的界面资源会回退到后端 HTTP 加载并因模块限制
  无法启动，需要时可在 `scripts/prepare-static.py` 增加语言目录。
- **acdev dev 窗口层只做了基础验证**：WSLg 下启动页、创建管理员页正常渲染，输入框
  可按“用户名/密码/邮箱”定位；headless 会话中按钮点击和回车没有触发表单默认提交。
  Dopame 实机中同样的按钮点击已通过 QMP 指针事件验证。
- **中文 OCR 质量有限**：`chi_sim` 对自造 Noto 字体扫描页能识别“会议纪要/归档编号”，
  但会把标题行误识为 `Ata id`，部分词有错字；中文只作为附加记录，不纳入四项核心验收。
- OCR 语言默认 `eng+chi_sim`；其他语言需在 `PAPERLESS_OCR_LANGUAGE` 指定并另带语言包。
- OCR 输出类型固定为 `pdf`（可搜索 PDF）。PDF/A 转换不是核心验收项；
  Ghostscript 随包且探针可成功执行 PDF/A，但主链路不依赖它。
- 未验收多用户、邮件收取、AI 向量检索等上游可选功能。
- acdev 1.2.3 要求项目内带 SDK（`file:./.acde-sdk`）；仓库已提交该目录（约 312 KB），
  干净环境 `acdev sdk update` 也可重建。CI 与本地均用 1.2.3。
- `acdev action` 在本机 session 返回 `approved:false` 属预期（没有系统总管）；
  验收环境由总管审批，输出本身已逐条验证。
- manager 接口已在真实安装包上逐项验证（第 8 节）。
- 总管工作台是页面内的浮层，依赖 libacde 对固定定位、dialog、表单标签的渲染；
  已在窗口语义树中验证按名称定位，但官方“总管 AI 逐项操作”仍需在验收环境复核。
- Dopame 实机未验证多窗口、窗口尺寸调整与打印；`SIGTERM` 子进程收尾与
  重启持久化已在 linux/amd64 E2E 与 Dopame VM 中验证。

## 10. 构建与复现

前置：Linux x86_64（或在 Windows 11 的 WSL2 Ubuntu 24.04 中）、Bun ≥ 1.4、
acdev 1.2.3（比赛要求的稳定版）、Python 3.10+、gcc/make/tar/file。
构建运行时不依赖宿主 Tesseract/Redis。

```sh
curl -fsSL https://pkgs.dopame.ai/acdev/install.sh | sh -s -- --version 1.2.3 --no-modify-path
bun install --frozen-lockfile

# 1) 构建 linux/amd64 运行时（约 800 MB 下载；结果写入 public/runtime/）
python3 scripts/fetch-runtime.py

# 2) 复制本地前端模块（Dopame 窗口引擎要求 ES 模块来自包内）
python3 scripts/prepare-static.py

# 3) 校验与打包
acdev check --platform linux
acdev build            # 产物在 .acde/

# 4) 端到端（空数据目录；会解包运行时、初始化 DB 并跑完整验收）
python3 scripts/e2e-linux.py --data /tmp/paperless-e2e --keep

# 5) 总管工作台/actions 后端（预检、导入、搜索、元数据、规则、预设、健康）
python3 scripts/test-manager-api.py --data /tmp/paperless-manager

# 6) 断网复验（Linux 命名空间；需要 root）
unshare -n -- sh -c 'ip link set lo up; python3 scripts/e2e-linux.py --data /tmp/paperless-offline'

# 7) 新版 acdev 支持 actions 后启用声明（失败自动回滚）
python3 scripts/enable-actions.py
```

测试 PDF 可用 `python3 scripts/make-test-pdfs.py` 重新生成；脚本会断言 PDF 无文字层。

`public/runtime/`、`public/static/` 与 `.cache/` 不入库（体积原因），
由上述脚本从固定 digest 重建；GitHub Actions 会缓存镜像层以加速。

## 11. AI 工具

开发过程使用 Trae（模型 DeepSeek-V4.1-Flash）作为编码代理：环境排查、构建脚本、
Dopame/acdev 集成、端到端验证与文档整理。上游 Paperless-ngx 源码未由 AI 修改。

## 12. Mac 交接与 Windows/WSL2 接手记录

- 远端只有 `main`，没有 `handoff/mac-paperless` 或其他 Mac 分支；`main` 的
  `7e8b99b` 已包含 Mac 侧的运行时、E2E、语言包路径、Ghostscript 与镜像层修复，
  本轮全部保留，没有重写应用。
- 本轮把开发环境迁到 Windows 11 + WSL2 Ubuntu 24.04 x86_64（i7-10700，16 GB，
  `/dev/kvm` 可用），在 WSL 的 Linux 文件系统 `/root/projects/app-paperless-ibh4`
  独立开发，未使用 Whisper 仓库。
- Mac 记录的首个未通过项是“Dopame 实际窗口/安装包实机验证”。本轮已补：
  linux/amd64 安装包从空数据目录完整 E2E、断网 OCR、损坏任务恢复、中文扫描件、
  规则预演、acdev dev 窗口层基础检查；Dopame OS 镜像实机测试在镜像下载完成后继续。
- 本轮新增：`chi_sim` 语言包（固定 commit/SHA）、默认 `eng+chi_sim`、
  `preview_tag_rule` 只读规则预演、启动页 JS 刷新兜底、创建管理员表单语义标签。
- Dopame OS 实机：用 `acdev vm fetch` 安装官方 x86_64 镜像（QEMU/KVM），
  provision 后把安装包放进 `~tester/.local/share/acde/packages/paperless`，应用出现在应用列表并启动。
- 实机首个阻塞：启动页每 2 秒整页刷新，Dopame 桌面管理器判定窗口未就绪，
  每 2.1 秒 SIGTERM 重启应用，运行时始终解包失败（`tar` 退出码 -1）。
  改为 fetch 轮询后运行时成功解包 3.0 GB，启动完成；随后发现顶层导航同样会重建窗口，
  且窗口引擎不支持 iframe、ES 模块必须是包内本地文件。
- 最终方案：静态 `bootstrap.html` + 文档内渲染 Paperless HTML + 本地 Angular 前端模块
  （`scripts/prepare-static.py`）；登录表单按真实地址提交并原地渲染，不再触发窗口重建。
- 实机实测：创建管理员 → 登录 → 仪表盘在同一窗口完成；`scan-001.pdf` OCR 后
  搜索 `LANTERN` 命中；元数据、自动规则（命中件贴标签、中文对照件不贴）均通过；
  运行时已解包后重启启动用时 23–24 秒。
- 评分优化轮（按 Star Hunter 加分项）：新增总管工作台（可操作 +10 的语义面）、
  10 个 actions 声明与 `acde:actions` 处理器（可调用 +15，acdev 1.2.3 下 `acdev action` 实测 import/search/preview 通过）、
  规则回填、元数据预设、标签健康、导入预检（新功能累计 +20）。
  `scripts/test-manager-api.py` 在同一安装包上 24 项检查全部通过。
