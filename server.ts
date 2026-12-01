/**
 * Paperless 文档归档 —— Dopame/acde 应用后端（薄 Bun 层）
 *
 * 职责：
 *  1. 首次启动把随包的 linux/amd64 运行时（上游 Paperless-ngx 3.5.1 镜像 rootfs）解到应用数据目录；
 *  2. 以子进程方式拉起 Redis（Unix socket）、Django/granian（127.0.0.1 动态端口）、Celery worker；
 *  3. 同源反向代理：页面 → 本后端（acde 私有 Unix socket）→ Django；
 *  4. WebSocket 代理（Paperless 的任务状态通道 /ws/）；
 *  5. 首次启动引导创建管理员（不内置任何固定密码）。
 *
 * 所有数据写入 ACDE_APP_DATA，重启不重置。
 */

import { spawn, type ChildProcess } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { dirname, join } from "node:path"

// ---------- 基础路径 ----------

const APP_ROOT = (import.meta as any).dir ? dirname((import.meta as any).dir) : dirname(import.meta.dirname || ".")
const WEB_DIR = join(APP_ROOT, "web")
const ARCHIVE = join(WEB_DIR, "runtime", "rootfs.tar.gz")

const DATA = process.env.ACDE_APP_DATA || process.cwd()
const RT = join(DATA, "runtime", "rootfs")
const LOG_DIR = join(DATA, "logs")
const RUN_DIR = join(DATA, "run")
const TMP_DIR = join(DATA, "tmp")

const DIRS = {
  data: join(DATA, "data"),
  media: join(DATA, "media"),
  consume: join(DATA, "consume"),
  export: join(DATA, "export"),
  redis: join(DATA, "redis"),
  home: join(DATA, "home"),
}

type Phase = "starting" | "runtime" | "migrate" | "services" | "ready" | "degraded" | "error"

interface State {
  phase: Phase
  message: string
  error: string
  startedAt: number
  readyAt: number
  timings: Record<string, number>
  djangoPort: number
  needsSetup: boolean
}

const state: State = {
  phase: "starting",
  message: "准备中",
  error: "",
  startedAt: Date.now(),
  readyAt: 0,
  timings: {},
  djangoPort: 0,
  needsSetup: true,
}

const logs: string[] = []

function log(line: string) {
  const text = `[${new Date().toISOString()}] ${line}`
  logs.push(text)
  if (logs.length > 400) logs.splice(0, logs.length - 400)
  try {
    appendFileSync(join(LOG_DIR, "paperless.log"), text + "\n")
  } catch {
    /* 日志目录尚未建立时忽略 */
  }
}

function mark(name: string) {
  state.timings[name] = Date.now() - state.startedAt
  log(`阶段 ${name} 完成（${state.timings[name]} ms）`)
}

// ---------- 子进程管理 ----------

interface Service {
  name: string
  child: ChildProcess | null
  args: string[]
  env: Record<string, string>
  cwd: string
  restarts: number
  lastStart: number
  optional?: boolean
}

const services: Record<string, Service> = {}

function startService(svc: Service) {
  if (svc.child && svc.child.exitCode === null) return
  const now = Date.now()
  if (now - svc.lastStart < 1500) svc.restarts++
  else svc.restarts = 0
  svc.lastStart = now
  log(`启动 ${svc.name}: ${svc.args.slice(0, 6).join(" ")}`)
  const child = spawn(svc.args[0], svc.args.slice(1), {
    cwd: svc.cwd,
    env: { ...process.env, ...svc.env },
    stdio: ["ignore", "pipe", "pipe"],
  })
  svc.child = child
  const prefix = `[${svc.name}] `
  const pipe = (chunk: Buffer) => {
    for (const line of chunk.toString().split("\n")) {
      if (line.trim()) log(prefix + line)
    }
  }
  child.stdout?.on("data", pipe)
  child.stderr?.on("data", pipe)
  child.on("exit", (code, signal) => {
    log(`${svc.name} 退出 code=${code} signal=${signal}`)
    svc.child = null
    if (state.phase === "ready" || state.phase === "services" || state.phase === "degraded") {
      if (svc.optional) return
      if (svc.restarts >= 5) {
        state.phase = "degraded"
        state.message = `${svc.name} 反复退出，已停止自动重启`
        return
      }
      setTimeout(() => {
        if (state.phase !== "error") startService(svc)
      }, 2000)
    }
  })
}

function stopAll() {
  for (const svc of Object.values(services)) {
    const child = svc.child
    if (!child || child.exitCode !== null) continue
    try {
      child.kill("SIGTERM")
    } catch {
      /* ignore */
    }
  }
  setTimeout(() => {
    for (const svc of Object.values(services)) {
      const child = svc.child
      if (child && child.exitCode === null) {
        try {
          child.kill("SIGKILL")
        } catch {
          /* ignore */
        }
      }
    }
  }, 3000).unref?.()
}

// ---------- 运行时环境 ----------

function detect(sub: string): string | null {
  const base = join(RT, sub)
  if (!existsSync(base)) return null
  const versions = readdirSync(base).filter((v) => existsSync(join(base, v)))
  versions.sort()
  return versions.length ? join(base, versions[versions.length - 1]) : null
}

function pythonBin(): string {
  const bin = join(RT, "usr/local/bin")
  if (!existsSync(bin)) return ""
  const cands = readdirSync(bin)
    .filter((n) => /^python3\.\d+$/.test(n))
    .sort((a, b) => Number(a.split(".")[1]) - Number(b.split(".")[1]))
  return cands.length ? join(bin, cands[cands.length - 1]) : ""
}

function secretKey(): string {
  const file = join(DATA, "secret_key")
  if (existsSync(file)) return readFileSync(file, "utf8").trim()
  const bytes = new Uint8Array(48)
  crypto.getRandomValues(bytes)
  const key = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
  writeFileSync(file, key + "\n", { mode: 0o600 })
  return key
}

function baseEnv(): Record<string, string> {
  const py = pythonBin()
  const tessdata = detect("usr/share/tesseract-ocr")
  const gs = detect("usr/share/ghostscript")
  const libPath = [
    join(RT, "usr/local/lib"),
    join(RT, "usr/lib/x86_64-linux-gnu"),
    join(RT, "lib/x86_64-linux-gnu"),
    join(RT, "lib"),
  ].join(":")
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    HOME: DIRS.home,
    TMPDIR: TMP_DIR,
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    PATH: `${join(RT, "usr/local/bin")}:${join(RT, "usr/bin")}:${join(RT, "bin")}:/usr/local/bin:/usr/bin:/bin`,
    LD_LIBRARY_PATH: libPath,
    PYTHONHOME: join(RT, "usr/local"),
    PYTHONPATH: join(RT, "usr/src/paperless/src"),
    PYTHONUNBUFFERED: "1",
    PYTHONDONTWRITEBYTECODE: "1",
    PAPERLESS_REDIS: `unix://${join(RUN_DIR, "redis.sock")}`,
    PAPERLESS_DATA_DIR: DIRS.data,
    PAPERLESS_MEDIA_ROOT: DIRS.media,
    PAPERLESS_CONSUMPTION_DIR: DIRS.consume,
    PAPERLESS_EXPORT_DIR: DIRS.export,
    PAPERLESS_STATICDIR: join(RT, "usr/src/paperless/static"),
    PAPERLESS_SCRATCH_DIR: TMP_DIR,
    PAPERLESS_SECRET_KEY: secretKey(),
    PAPERLESS_ALLOWED_HOSTS: "acde.local,localhost,127.0.0.1",
    PAPERLESS_CSRF_TRUSTED_ORIGINS: "http://acde.local",
    PAPERLESS_TIME_ZONE: process.env.PAPERLESS_TIME_ZONE || "Asia/Shanghai",
    PAPERLESS_OCR_LANGUAGE: process.env.PAPERLESS_OCR_LANGUAGE || "eng",
    PAPERLESS_TASK_WORKERS: "1",
    PAPERLESS_THREADS_PER_WORKER: "1",
    PAPERLESS_AI_ENABLED: "false",
    PAPERLESS_DBENGINE: "sqlite",
    FONTCONFIG_PATH: join(RT, "etc/fonts"),
    MAGIC: join(RT, "usr/share/misc/magic.mgc"),
  }
  if (tessdata) env.TESSDATA_PREFIX = join(tessdata, "tessdata")
  if (gs) {
    env.GS_LIB = [
      `${gs}/Resource/Init`,
      `${gs}/lib`,
      `${gs}/Resource/Font`,
      `${gs}/fonts`,
      `${RT}/usr/share/fonts`,
    ].join(":")
  }
  delete env.PAPERLESS_DBHOST
  delete env.PAPERLESS_DBPORT
  delete env.PAPERLESS_DBUSER
  delete env.PAPERLESS_DBPASS
  return env
}

const DJANGO_CWD = join(RT, "usr/src/paperless/src")

function pyArgs(env: Record<string, string>, args: string[]): string[] {
  return [pythonBin(), ...args]
}

async function runOnce(name: string, args: string[], timeoutMs = 600000): Promise<{ code: number; output: string }> {
  const env = baseEnv()
  log(`执行 ${name}: ${args.join(" ")}`)
  return await new Promise((resolve) => {
    const child = spawn(pythonBin(), args, { cwd: DJANGO_CWD, env })
    let out = ""
    const onData = (b: Buffer) => {
      const text = b.toString()
      out += text
      for (const line of text.split("\n")) if (line.trim()) log(`[${name}] ${line}`)
    }
    child.stdout?.on("data", onData)
    child.stderr?.on("data", onData)
    const timer = setTimeout(() => {
      child.kill("SIGKILL")
    }, timeoutMs)
    child.on("exit", (code) => {
      clearTimeout(timer)
      resolve({ code: code ?? -1, output: out })
    })
  })
}

// ---------- 端口 ----------

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address()
      const port = typeof addr === "object" && addr ? addr.port : 0
      srv.close(() => resolve(port))
    })
  })
}

// ---------- 运行时解包 ----------

async function ensureRuntime() {
  if (pythonBin() && existsSync(join(RT, "usr/src/paperless/src/manage.py"))) return
  if (!existsSync(ARCHIVE)) {
    throw new Error(
      `缺少运行时包：${ARCHIVE}。请先在项目目录运行 scripts/fetch-runtime.py 重新构建。`,
    )
  }
  state.phase = "runtime"
  state.message = "首次启动：解包 Linux 运行时（约 1-2 分钟）"
  log("解包运行时 …")
  const tmpDir = join(DATA, "runtime", "rootfs.tmp")
  rmSync(tmpDir, { recursive: true, force: true })
  mkdirSync(tmpDir, { recursive: true })
  const code = await new Promise<number>((resolve) => {
    const child = spawn("tar", ["-xzf", ARCHIVE, "-C", tmpDir, "--no-same-owner"], { stdio: "ignore" })
    child.on("exit", (c) => resolve(c ?? -1))
  })
  if (code !== 0) throw new Error(`解包运行时失败（tar 退出码 ${code}）`)
  rmSync(RT, { recursive: true, force: true })
  renameSync(tmpDir, RT)
  mark("runtime")
}

// ---------- 启动流程 ----------

let bootPromise: Promise<void> | null = null

async function boot() {
  try {
    mkdirSync(LOG_DIR, { recursive: true })
    mkdirSync(RUN_DIR, { recursive: true })
    mkdirSync(TMP_DIR, { recursive: true })
    for (const dir of Object.values(DIRS)) mkdirSync(dir, { recursive: true })
    for (const sub of ["index", "documents/originals", "documents/thumbnails"]) {
      mkdirSync(join(DIRS.data, sub), { recursive: true })
    }
    log(`应用数据目录：${DATA}`)

    await ensureRuntime()

    // 1) Redis（私有 Unix socket）
    state.phase = "services"
    state.message = "启动 Redis"
    const redisBin = join(RT, "usr/bin/redis-server")
    if (!existsSync(redisBin)) throw new Error("运行时缺少 redis-server")
    services.redis = {
      name: "redis",
      child: null,
      args: [
        redisBin,
        "--port", "0",
        "--unixsocket", join(RUN_DIR, "redis.sock"),
        "--unixsocketperm", "700",
        "--dir", DIRS.redis,
        "--save", "",
        "--appendonly", "no",
      ],
      env: {},
      cwd: DIRS.redis,
      restarts: 0,
      lastStart: 0,
    }
    startService(services.redis)
    await waitForPath(join(RUN_DIR, "redis.sock"), 30000)
    mark("redis")

    // 2) 数据库迁移
    state.phase = "migrate"
    state.message = "初始化数据库"
    const env = baseEnv()
    const migrate = await runOnce("migrate", ["manage.py", "migrate", "--no-input", "--skip-checks"])
    if (migrate.code !== 0) throw new Error("数据库迁移失败，详见日志")
    mark("migrate")

    // 3) 搜索索引
    state.message = "检查搜索索引"
    const reindex = await runOnce("index", ["manage.py", "document_index", "reindex", "--if-needed", "--no-progress-bar"])
    if (reindex.code !== 0) log("索引检查返回非零，继续启动")
    mark("index")

    // 4) 是否已有管理员
    const check = await runOnce("superuser", [
      "manage.py", "shell", "-c",
      "from django.contrib.auth.models import User; print('COUNT', User.objects.filter(is_superuser=True).count())",
    ], 120000)
    const match = /COUNT (\d+)/.exec(check.output)
    state.needsSetup = !match || Number(match[1]) === 0
    log(`管理员已存在：${!state.needsSetup}`)

    // 5) Django Web（127.0.0.1 动态端口）
    state.message = "启动文档服务"
    state.djangoPort = await freePort()
    services.web = {
      name: "web",
      child: null,
      // 直接让随包 Python 执行 console script，绕开镜像里 /usr/local/bin/python 的绝对 shebang
      args: [
        pythonBin(), join(RT, "usr/local/bin/granian"),
        "--interface", "asginl", "--ws", "--loop", "uvloop",
        "--host", "127.0.0.1", "--port", String(state.djangoPort),
        "paperless.asgi:application",
      ],
      env: { ...env, PAPERLESS_BIND_ADDR: "127.0.0.1" },
      cwd: DJANGO_CWD,
      restarts: 0,
      lastStart: 0,
    }
    startService(services.web)
    await waitForHttp(`http://127.0.0.1:${state.djangoPort}/accounts/login/`, 180000)
    mark("web")

    // 6) Celery worker（单并发，OCR 一次一份）
    state.message = "启动任务 worker"
    services.worker = {
      name: "worker",
      child: null,
      args: [
        pythonBin(), join(RT, "usr/local/bin/celery"), "-A", "paperless", "worker",
        "--loglevel", "INFO", "--concurrency", "1",
        "--without-mingle", "--without-gossip", "--without-beat",
      ],
      env,
      cwd: DJANGO_CWD,
      restarts: 0,
      lastStart: 0,
    }
    startService(services.worker)
    mark("worker")

    // 7) 可选：目录消费者
    if (process.env.PAPERLESS_CONSUMER === "1") {
      services.consumer = {
        name: "consumer",
        child: null,
        args: [pythonBin(), "manage.py", "document_consumer", "--skip-checks"],
        env,
        cwd: DJANGO_CWD,
        restarts: 0,
        lastStart: 0,
        optional: true,
      }
      startService(services.consumer)
    }

    state.phase = "ready"
    state.readyAt = Date.now()
    state.message = "就绪"
    mark("ready")
    log(`启动完成，用时 ${Math.round((state.readyAt - state.startedAt) / 1000)} 秒`)
  } catch (err) {
    state.phase = "error"
    state.error = (err as Error).message || String(err)
    state.message = "启动失败"
    log(`启动失败：${state.error}`)
  }
}

function waitForPath(path: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const tick = () => {
      if (existsSync(path)) return resolve()
      if (Date.now() - started > timeoutMs) return reject(new Error(`等待 ${path} 超时`))
      setTimeout(tick, 200)
    }
    tick()
  })
}

async function waitForHttp(url: string, timeoutMs: number): Promise<void> {
  const started = Date.now()
  for (;;) {
    try {
      const res = await fetch(url, { redirect: "manual" })
      if (res.status < 500) return
    } catch {
      /* 未就绪 */
    }
    if (Date.now() - started > timeoutMs) throw new Error(`等待 ${url} 超时`)
    await sleep(500)
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// ---------- 页面 ----------

function page(title: string, body: string, refresh = 0): Response {
  const meta = refresh ? `<meta http-equiv="refresh" content="${refresh}">` : ""
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">${meta}
<title>${title}</title>
<style>
:root{color-scheme:light}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f6f5fa;color:#1f1d26;font:15px/1.6 system-ui,-apple-system,"PingFang SC",sans-serif}
.card{background:#fff;border-radius:16px;box-shadow:0 8px 40px rgba(31,29,38,.09);padding:36px 40px;max-width:560px;width:calc(100% - 64px)}
h1{font-size:22px;margin:0 0 6px}
p{margin:8px 0;color:#57546a}
.muted{color:#8b8799;font-size:13px}
pre{background:#f3f2f8;border-radius:10px;padding:12px;font-size:12px;max-height:220px;overflow:auto;white-space:pre-wrap}
label{display:block;margin:14px 0 4px;font-size:13px;color:#57546a}
input{width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #dcdae6;border-radius:9px;font:inherit}
button{margin-top:20px;width:100%;padding:11px;border:0;border-radius:10px;background:#4b45c6;color:#fff;font:600 15px system-ui;cursor:pointer}
.bar{height:4px;border-radius:2px;background:#e9e7f2;overflow:hidden;margin-top:18px}
.bar i{display:block;height:100%;width:38%;background:#4b45c6;animation:s 1.4s ease-in-out infinite}
@keyframes s{0%{margin-left:-38%}100%{margin-left:100%}}
</style></head><body><div class="card">${body}</div></body></html>`
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } })
}

function statusPage(): Response {
  if (state.phase === "error") {
    return page("启动失败", `<h1>Paperless 启动失败</h1><p>${escapeHtml(state.error)}</p>
      <p class="muted">日志文件：${escapeHtml(join(LOG_DIR, "paperless.log"))}</p>
      <pre>${escapeHtml(logs.slice(-25).join("\n"))}</pre>
      <p class="muted"><a href="/__paperless/status">查看状态 JSON</a></p>`)
  }
  return page(
    "正在启动",
    `<h1>Paperless 文档归档</h1><p>${escapeHtml(state.message)}</p>
     <div class="bar"><i></i></div>
     <p class="muted">首次启动需要解包运行时并初始化数据库，请稍候…</p>
     <pre>${escapeHtml(logs.slice(-8).join("\n"))}</pre>`,
    2,
  )
}

function setupPage(error = ""): Response {
  return page(
    "创建管理员",
    `<h1>创建管理员账号</h1>
     <p>这是首次启动。请设置本机管理员账号，之后用该账号登录 Paperless。</p>
     ${error ? `<p style="color:#c62828">${escapeHtml(error)}</p>` : ""}
     <form method="POST" action="/__paperless/setup">
       <label>用户名</label><input name="username" required autocomplete="username" value="admin">
       <label>密码（至少 8 位）</label><input name="password" type="password" required minlength="8" autocomplete="new-password">
       <label>确认密码</label><input name="password2" type="password" required minlength="8" autocomplete="new-password">
       <label>邮箱（可选）</label><input name="email" type="email" autocomplete="email" placeholder="root@localhost">
       <button type="submit">创建并继续</button>
     </form>
     <p class="muted">账号写入应用数据目录，不会写入代码仓库。</p>`,
  )
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" } as any)[c])
}

async function createAdmin(form: FormData): Promise<string> {
  const username = String(form.get("username") || "").trim()
  const password = String(form.get("password") || "")
  const password2 = String(form.get("password2") || "")
  const email = String(form.get("email") || "").trim() || "root@localhost"
  if (!/^[\w.@+-]{1,150}$/.test(username)) return "用户名不合法"
  if (password.length < 8) return "密码至少 8 位"
  if (password !== password2) return "两次输入的密码不一致"
  const env = baseEnv()
  const res = await new Promise<{ code: number; output: string }>((resolve) => {
    const child = spawn(pythonBin(), ["manage.py", "manage_superuser"], {
      cwd: DJANGO_CWD,
      env: {
        ...env,
        PAPERLESS_ADMIN_USER: username,
        PAPERLESS_ADMIN_PASSWORD: password,
        PAPERLESS_ADMIN_MAIL: email,
      },
    })
    let out = ""
    child.stdout?.on("data", (b) => (out += b.toString()))
    child.stderr?.on("data", (b) => (out += b.toString()))
    child.on("exit", (code) => resolve({ code: code ?? -1, output: out }))
  })
  log(`创建管理员：${username}（退出码 ${res.code}）`)
  if (res.code !== 0 || /ERROR|Traceback/.test(res.output)) {
    return "创建失败：" + (res.output.split("\n").filter(Boolean).slice(-2).join(" ") || `退出码 ${res.code}`)
  }
  state.needsSetup = false
  return ""
}

// ---------- 反向代理 ----------

const HOP_BY_HOP = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade",
])

async function proxy(req: Request, url: URL): Promise<Response> {
  const target = `http://127.0.0.1:${state.djangoPort}${url.pathname}${url.search}`
  const headers = new Headers()
  for (const [key, value] of req.headers) {
    const lower = key.toLowerCase()
    if (HOP_BY_HOP.has(lower) || lower === "accept-encoding") continue
    headers.set(key, value)
  }
  const init: RequestInit & { duplex?: string } = {
    method: req.method,
    headers,
    redirect: "manual",
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    init.body = req.body
    init.duplex = "half"
  }
  try {
    const res = await fetch(target, init)
    const out = new Headers()
    for (const [key, value] of res.headers) {
      if (HOP_BY_HOP.has(key.toLowerCase())) continue
      if (key.toLowerCase() === "location") {
        out.set(key, value.replace(`http://127.0.0.1:${state.djangoPort}`, "").replace(`http://acde.local`, "") || "/")
      } else {
        out.set(key, value)
      }
    }
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: out })
  } catch (err) {
    log(`代理失败 ${url.pathname}: ${(err as Error).message}`)
    return new Response("后端服务不可用", { status: 502, headers: { "content-type": "text/plain; charset=utf-8" } })
  }
}

// ---------- 请求入口 ----------

async function handle(req: Request, server?: any): Promise<Response | undefined> {
  const url = new URL(req.url)

  if (url.pathname === "/__paperless/status") {
    return Response.json({
      phase: state.phase,
      message: state.message,
      error: state.error,
      needsSetup: state.needsSetup,
      djangoPort: state.djangoPort,
      uptimeMs: Date.now() - state.startedAt,
      timings: state.timings,
      services: Object.fromEntries(
        Object.entries(services).map(([k, v]) => [k, v.child && v.child.exitCode === null ? "running" : "stopped"]),
      ),
      logs: logs.slice(-60),
    })
  }

  if (url.pathname === "/__paperless/setup") {
    if (state.phase !== "ready") return statusPage()
    if (req.method === "POST") {
      const form = await req.formData()
      const error = await createAdmin(form)
      if (error) return setupPage(error)
      return new Response(null, { status: 303, headers: { location: "/accounts/login/?next=/" } })
    }
    return state.needsSetup ? setupPage() : new Response(null, { status: 303, headers: { location: "/" } })
  }

  if (state.phase !== "ready" && state.phase !== "degraded") return statusPage()

  if (state.needsSetup && url.pathname !== "/accounts/login/" && url.pathname !== "/accounts/login") {
    return setupPage()
  }

  // WebSocket 升级（Paperless 任务状态）
  if (url.pathname.startsWith("/ws/") && server && typeof server.upgrade === "function") {
    if (server.upgrade(req, { data: { path: url.pathname + url.search, cookie: req.headers.get("cookie") || "" } })) {
      return undefined
    }
    return new Response("WebSocket 升级失败", { status: 400 })
  }

  return await proxy(req, url)
}

// ---------- 启动入口 ----------

export default {
  port: Number(process.env.PORT || 3000),
  async fetch(req: Request, server: any) {
    return await handle(req, server)
  },
  websocket: {
    open(ws: any) {
      const data = ws.data as { path: string; cookie: string }
      const upstream = new WebSocket(`ws://127.0.0.1:${state.djangoPort}${data.path}`, {
        headers: data.cookie ? { cookie: data.cookie } : {},
      } as any)
      ;(ws.data as any).upstream = upstream
      upstream.addEventListener("open", () => log(`WS 已连接 ${data.path}`))
      upstream.addEventListener("message", (ev: MessageEvent) => {
        try {
          ws.send(ev.data)
        } catch {
          /* 已关闭 */
        }
      })
      upstream.addEventListener("close", (ev: CloseEvent) => {
        try {
          ws.close(ev.code, ev.reason)
        } catch {
          /* 已关闭 */
        }
      })
      upstream.addEventListener("error", () => {
        try {
          ws.close(1011, "upstream error")
        } catch {
          /* 已关闭 */
        }
      })
    },
    message(ws: any, message: string | Uint8Array) {
      const upstream: WebSocket | undefined = (ws.data as any).upstream
      if (upstream && upstream.readyState === WebSocket.OPEN) upstream.send(message)
    },
    close(ws: any, code: number, reason: string) {
      const upstream: WebSocket | undefined = (ws.data as any).upstream
      if (upstream && upstream.readyState <= WebSocket.OPEN) {
        try {
          upstream.close(code, reason)
        } catch {
          /* ignore */
        }
      }
    },
  },
}

// acdev 运行时会把默认导出交给 Bun.serve（含 websocket）；Node 下由预加载接到 http 服务器。
bootPromise = boot()

process.on("SIGTERM", () => {
  log("收到 SIGTERM，停止子进程")
  stopAll()
  setTimeout(() => process.exit(0), 500)
})
process.on("SIGINT", () => {
  stopAll()
  setTimeout(() => process.exit(0), 500)
})
