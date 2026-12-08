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
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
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
  startedAt: number
  optional?: boolean
}

const services: Record<string, Service> = {}
let stopping = false

function startService(svc: Service) {
  if (svc.child && svc.child.exitCode === null) return
  svc.startedAt = Date.now()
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
    // 跑满 60 秒才算“稳定运行”，否则累计连续崩溃次数
    svc.restarts = Date.now() - svc.startedAt > 60000 ? 0 : svc.restarts + 1
    if (stopping) return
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
}

function aliveChildren(): ChildProcess[] {
  return Object.values(services)
    .map((svc) => svc.child)
    .filter((c): c is ChildProcess => !!c && c.exitCode === null)
}

/** 关窗/退出时按序收尾：等子进程退出，避免下次启动抢占 Redis socket。 */
async function shutdown(code = 0) {
  stopAll()
  const deadline = Date.now() + 6000
  while (aliveChildren().length && Date.now() < deadline) await sleep(150)
  for (const child of aliveChildren()) {
    try {
      child.kill("SIGKILL")
    } catch {
      /* ignore */
    }
  }
  try {
    rmSync(join(RUN_DIR, "redis.sock"), { force: true })
  } catch {
    /* ignore */
  }
  await sleep(100)
  process.exit(code)
}

// ---------- 运行时环境 ----------

function detect(sub: string): string | null {
  const base = join(RT, sub)
  if (!existsSync(base)) return null
  // 只认版本号目录，避免把 ghostscript 的 fonts/ 之类子目录当成版本
  const versions = readdirSync(base).filter((v) => /^\d/.test(v) && existsSync(join(base, v)))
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

function libPath(): string {
  return [
    join(RT, "usr/lib/x86_64-linux-gnu"),
    join(RT, "lib/x86_64-linux-gnu"),
    join(RT, "lib"),
    join(RT, "usr/local/lib"),
  ].join(":")
}

/**
 * 随包的动态加载器。
 *
 * 关键：直接执行 ELF 时，内核用的是宿主机的 /lib64/ld-linux（PT_INTERP），
 * 与我们通过 LD_LIBRARY_PATH 提供的 glibc 版本不一致，会崩溃。
 * 因此所有原生程序都显式用随包加载器启动。
 */
function loaderPath(): string {
  const candidates = [
    join(RT, "usr/lib64/ld-linux-x86-64.so.2"),
    join(RT, "lib/x86_64-linux-gnu/ld-linux-x86-64.so.2"),
    join(RT, "lib64/ld-linux-x86-64.so.2"),
    join(RT, "lib/ld-linux-x86-64.so.2"),
  ]
  return candidates.find((p) => existsSync(p)) || ""
}

/** 用随包加载器运行某个 ELF。 */
function wrap(bin: string, args: string[]): string[] {
  const ldso = loaderPath()
  if (!ldso) return [bin, ...args]
  // --inhibit-cache：不读宿主 /etc/ld.so.cache，避免宿主库混进随包运行时
  return [ldso, "--inhibit-cache", "--library-path", libPath(), bin, ...args]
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

/** Tesseract 5 的 TESSDATA_PREFIX 要指向 tessdata 目录本身。 */
function tessdataDir(): string {
  const plain = join(RT, "usr/share/tessdata")
  if (existsSync(plain)) return plain
  const base = join(RT, "usr/share/tesseract-ocr")
  if (!existsSync(base)) return ""
  for (const v of readdirSync(base).sort().reverse()) {
    const cand = join(base, v, "tessdata")
    if (existsSync(cand)) return cand
  }
  return ""
}

function baseEnv(): Record<string, string> {
  const py = pythonBin()
  const tessdata = tessdataDir()
  const gs = detect("usr/share/ghostscript")
  // 系统库放前面：Debian 的 redis/gs/tesseract 必须用镜像自带的 libssl 等；
  // 随包 Python 的扩展通过其自身 RPATH 找 usr/local/lib，不依赖这里的顺序。
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    HOME: DIRS.home,
    TMPDIR: TMP_DIR,
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    // 随包 glibc 按编译期路径 /usr/lib/locale 找 C.UTF-8，宿主没有这个目录（如 NixOS）时 setlocale 失败
    LOCPATH: join(RT, "usr/lib/locale"),
    PATH: `${join(DATA, "bin")}:${join(RT, "usr/local/bin")}:${join(RT, "usr/bin")}:${join(RT, "bin")}:/usr/local/bin:/usr/bin:/bin`,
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
    PAPERLESS_OCR_LANGUAGE: process.env.PAPERLESS_OCR_LANGUAGE || "eng+chi_sim",
    // 重定位后的 Ghostscript 找不到编译期资源路径，PDF/A 转换不可用；
    // 输出可搜索 PDF（仍是归档文件），OCR/索引不受影响。
    PAPERLESS_OCR_OUTPUT_TYPE: process.env.PAPERLESS_OCR_OUTPUT_TYPE || "pdf",
    PAPERLESS_TASK_WORKERS: "1",
    PAPERLESS_THREADS_PER_WORKER: "1",
    PAPERLESS_AI_ENABLED: "false",
    PAPERLESS_DBENGINE: "sqlite",
    FONTCONFIG_PATH: join(RT, "etc/fonts"),
    MAGIC: join(RT, "usr/share/misc/magic.mgc"),
  }
  if (tessdata) env.TESSDATA_PREFIX = tessdata
  if (gs) {
    env.GS_LIB = [
      `${gs}/Resource/Init`,
      `${gs}/lib`,
      `${gs}/Resource/Font`,
      `${gs}/fonts`,
      `${RT}/usr/share/fonts`,
    ].join(":")
  }
  // 不能全局导出 LD_LIBRARY_PATH：垫片是 #!/bin/sh 脚本，宿主的 /bin/sh 会先
  // 加载随包 glibc 而崩溃。随包库只通过加载器的 --library-path 传入。
  delete env.LD_LIBRARY_PATH
  delete env.PAPERLESS_DBHOST
  delete env.PAPERLESS_DBPORT
  delete env.PAPERLESS_DBUSER
  delete env.PAPERLESS_DBPASS
  return env
}

const DJANGO_CWD = join(RT, "usr/src/paperless/src")

/**
 * 在数据目录生成 PATH 垫片：ocrmypdf 会按名字调用 gs/tesseract/unpaper 等，
 * 这些程序同样必须经随包加载器启动。
 */
function installShims() {
  const ldso = loaderPath()
  if (!ldso) return
  const dir = join(DATA, "bin")
  mkdirSync(dir, { recursive: true })
  const libs = libPath()
  for (const sub of ["usr/local/bin", "usr/bin"]) {
    const srcDir = join(RT, sub)
    if (!existsSync(srcDir)) continue
    for (const name of readdirSync(srcDir)) {
      const target = join(srcDir, name)
      let isElf = false
      try {
        const fd = openSync(target, "r")
        const buf = Buffer.alloc(4)
        readSync(fd, buf, 0, 4, 0)
        closeSync(fd)
        isElf = buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46
      } catch {
        continue
      }
      if (!isElf) continue
      const script =
        `#!/bin/sh\nunset LD_LIBRARY_PATH\nexec "${ldso}" --inhibit-cache --library-path "${libs}" "${target}" "$@"\n`
      writeFileSync(join(dir, name), script, { mode: 0o755 })
    }
  }
  log("已生成原生工具垫片")
}

async function runOnce(
  name: string,
  args: string[],
  timeoutMs = 600000,
  extraEnv: Record<string, string> = {},
): Promise<{ code: number; output: string }> {
  const env = { ...baseEnv(), ...extraEnv }
  log(`执行 ${name}: ${args.join(" ")}`)
  return await new Promise((resolve) => {
    const cmd = wrap(pythonBin(), args)
    const child = spawn(cmd[0], cmd.slice(1), { cwd: DJANGO_CWD, env })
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

function canBind(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = createServer()
    srv.once("error", () => resolve(false))
    srv.listen(port, "127.0.0.1", () => srv.close(() => resolve(true)))
  })
}

async function freePort(): Promise<number> {
  // 某些运行时下 listen(0) 之后取不到实际端口，这里直接用随机端口探测。
  for (let i = 0; i < 60; i++) {
    const port = 20000 + Math.floor(Math.random() * 30000)
    if (await canBind(port)) return port
  }
  throw new Error("找不到可用端口")
}

// ---------- 运行时解包 ----------

// 运行时清单（fetch-runtime.py 写的 manifest.json）随解包存一份；升级后清单变了就重新解包，
// 否则已经装过的用户会一直用旧 rootfs
const MANIFEST = join(WEB_DIR, "runtime", "manifest.json")
const STAMP = join(DATA, "runtime", "manifest.json")
const readOr = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "")

async function ensureRuntime() {
  const want = readOr(MANIFEST)
  if (pythonBin() && existsSync(join(RT, "usr/src/paperless/src/manage.py")) && readOr(STAMP) === want) return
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
  writeFileSync(STAMP, want)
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
    mkdirSync(join(DATA, "inbox"), { recursive: true })
    for (const sub of ["index", "documents/originals", "documents/thumbnails"]) {
      mkdirSync(join(DIRS.data, sub), { recursive: true })
    }
    log(`应用数据目录：${DATA}`)

    await ensureRuntime()
    installShims()

    // 自检：确认 tesseract 能在重定位后的数据目录里找到语言包
    const tessProbe = await capture(wrap(join(RT, "usr/bin/tesseract"), ["--list-langs"]), 20000)
    log(`tesseract --list-langs: ${tessProbe.trim().replace(/\n/g, " | ")}`)

    // 1) Redis（私有 Unix socket）
    state.phase = "services"
    state.message = "启动 Redis"
    const redisBin = join(RT, "usr/bin/redis-server")
    if (!existsSync(redisBin)) throw new Error("运行时缺少 redis-server")
    services.redis = {
      name: "redis",
      child: null,
      args: wrap(redisBin, [
        "--port", "0",
        "--unixsocket", join(RUN_DIR, "redis.sock"),
        "--unixsocketperm", "700",
        "--dir", DIRS.redis,
        "--save", "",
        "--appendonly", "no",
      ]),
      env: baseEnv(),
      cwd: DIRS.redis,
      restarts: 0,
      startedAt: 0,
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
    log(`文档服务端口：${state.djangoPort}`)
    services.web = {
      name: "web",
      child: null,
      // 直接让随包 Python 执行 console script，绕开镜像里 /usr/local/bin/python 的绝对 shebang
      // uvicorn 单进程运行，不会像 granian 那样再 exec worker，
      // 因此不会绕开随包动态加载器。
      args: wrap(pythonBin(), [
        "-m", "uvicorn", "paperless.asgi:application",
        "--host", "127.0.0.1", "--port", String(state.djangoPort),
        "--no-access-log", "--no-server-header",
      ]),
      env: { ...env, PAPERLESS_BIND_ADDR: "127.0.0.1" },
      cwd: DJANGO_CWD,
      restarts: 0,
      startedAt: 0,
    }
    startService(services.web)
    await waitForHttp(`http://127.0.0.1:${state.djangoPort}/accounts/login/`, 180000)
    mark("web")

    // 6) Celery worker（单并发，OCR 一次一份）
    state.message = "启动任务 worker"
    services.worker = {
      name: "worker",
      child: null,
      args: wrap(pythonBin(), [
        join(RT, "usr/local/bin/celery"), "-A", "paperless", "worker",
        "--loglevel", "INFO", "--concurrency", "1",
        "--without-mingle", "--without-gossip",
      ]),
      env,
      cwd: DJANGO_CWD,
      restarts: 0,
      startedAt: 0,
    }
    startService(services.worker)
    await waitForWorkerReady()
    mark("worker")

    // 7) 可选：目录消费者
    if (process.env.PAPERLESS_CONSUMER === "1") {
      services.consumer = {
        name: "consumer",
        child: null,
        args: wrap(pythonBin(), ["manage.py", "document_consumer", "--skip-checks"]),
        env,
        cwd: DJANGO_CWD,
        restarts: 0,
        startedAt: 0,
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

function capture(cmd: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve) => {
    let out = ""
    const child = spawn(cmd[0], cmd.slice(1), { cwd: DJANGO_CWD, env: baseEnv() })
    child.stdout?.on("data", (b) => (out += b.toString()))
    child.stderr?.on("data", (b) => (out += b.toString()))
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs)
    child.on("exit", () => {
      clearTimeout(timer)
      resolve(out)
    })
  })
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

/** Celery worker 打印 “celery@… ready.” 才算真正连上 broker，能消费 OCR 任务。 */
async function waitForWorkerReady(timeoutMs = 120000): Promise<void> {
  const started = Date.now()
  for (;;) {
    if (logs.some((line) => line.includes("[worker]") && line.includes("ready."))) return
    if (state.phase === "error") throw new Error(state.error || "启动失败")
    if (Date.now() - started > timeoutMs) {
      throw new Error("任务 worker 未就绪，OCR 任务不会被执行（详见日志）")
    }
    await sleep(300)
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
    `<h1>Paperless 文档归档</h1><p id="boot-msg">${escapeHtml(state.message)}</p>
     <div class="bar"><i></i></div>
     <p class="muted">首次启动需要解包运行时并初始化数据库，请稍候…</p>
     <pre id="boot-log">${escapeHtml(logs.slice(-8).join("\n"))}</pre>
     <script>
     (function () {
       var msg = document.getElementById('boot-msg');
       var log = document.getElementById('boot-log');
       function tick() {
         fetch('/__paperless/status', { cache: 'no-store' })
           .then(function (r) { return r.json() })
           .then(function (s) {
             if (s.phase === 'ready') { location.href = '/'; return }
             if (s.phase === 'error') { location.reload(); return }
             if (msg) msg.textContent = s.message || '';
             if (log && s.logs) log.textContent = s.logs.slice(-8).join('\\n');
             setTimeout(tick, 1500);
           })
           .catch(function () { setTimeout(tick, 2000) });
       }
       setTimeout(tick, 1200);
     })();
     </script>`,
  )
}

function setupPage(error = ""): Response {
  return page(
    "创建管理员",
    `<h1>创建管理员账号</h1>
     <p>这是首次启动。请设置本机管理员账号，之后用该账号登录 Paperless。</p>
     ${error ? `<p style="color:#c62828">${escapeHtml(error)}</p>` : ""}
     <form method="POST" action="/__paperless/setup">
       <label for="setup-username">用户名</label><input id="setup-username" name="username" required autocomplete="username" value="admin">
       <label for="setup-password">密码（至少 8 位）</label><input id="setup-password" name="password" type="password" required minlength="8" autocomplete="new-password">
       <label for="setup-password2">确认密码</label><input id="setup-password2" name="password2" type="password" required minlength="8" autocomplete="new-password">
       <label for="setup-email">邮箱（可选）</label><input id="setup-email" name="email" type="email" autocomplete="email" placeholder="root@localhost">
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
    const cmd = wrap(pythonBin(), ["manage.py", "manage_superuser", "--skip-checks"])
    const child = spawn(cmd[0], cmd.slice(1), {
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
    // set-cookie 必须逐条追加；合并成一个头会让浏览器只保留最后一个 cookie
    const cookies: string[] =
      typeof (res.headers as any).getSetCookie === "function" ? (res.headers as any).getSetCookie() : []
    for (const [key, value] of res.headers) {
      const lower = key.toLowerCase()
      if (lower === "set-cookie" || HOP_BY_HOP.has(lower)) continue
      if (lower === "location") {
        out.set(key, value.replace(`http://127.0.0.1:${state.djangoPort}`, "").replace(`http://acde.local`, "") || "/")
      } else {
        out.set(key, value)
      }
    }
    for (const cookie of cookies) out.append("set-cookie", cookie)
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: out })
  } catch (err) {
    log(`代理失败 ${url.pathname}: ${(err as Error).message}`)
    return new Response("后端服务不可用", { status: 502, headers: { "content-type": "text/plain; charset=utf-8" } })
  }
}

// ---------- 可调用动作（actions） ----------
//
// acdev 0.1.3 的清单 schema 还没有 actions 字段，这里用同源 HTTP 端点提供等价能力，
// 鉴权沿用 Paperless 的 DRF Token（Authorization: Token <token>），权限由 Django 校验。

const MATCHING_ALGORITHMS: Record<string, number> = {
  none: 0, any: 1, all: 2, exact: 3, regex: 4, fuzzy: 5, auto: 6,
}

const INBOX = join(DATA, "inbox")

// 规则预演：直接调用上游 documents.matching.matches，确保与真实自动打标签一致；
// 只读，不创建标签、不修改任何文档。
const PREVIEW_PY = String.raw`
import json, os, re
from documents.matching import matches, _split_match
from documents.models import Document, Tag
from documents.regex import safe_regex_search

algo = int(os.environ["PREVIEW_ALGO"])
pattern = os.environ["PREVIEW_MATCH"]
insensitive = os.environ.get("PREVIEW_INSENSITIVE", "1") == "1"
limit = int(os.environ.get("PREVIEW_LIMIT", "50"))
tag = Tag(name=os.environ.get("PREVIEW_NAME") or "preview", matching_algorithm=algo,
          match=pattern, is_insensitive=insensitive)
flags = re.IGNORECASE if insensitive else 0
terms = _split_match(tag)
hits = []
evaluated = 0
for doc in Document.objects.all().order_by("-created")[:1000]:
    evaluated += 1
    if not matches(tag, doc):
        continue
    content = doc.get_effective_content() or ""
    reason = ""
    snippet = ""
    try:
        if algo == 1:
            for term in terms:
                m = re.search(rf"\b{term}\b", content, flags=flags)
                if m:
                    reason = m.group(0)
                    break
        elif algo == 2:
            reason = pattern
        elif algo == 3:
            m = re.search(rf"\b{re.escape(pattern)}\b", content, flags=flags)
            if m:
                reason = m.group(0)
        elif algo == 4:
            m = safe_regex_search(pattern, content, flags=flags)
            if m:
                reason = m.group(0)
        elif algo == 5:
            reason = pattern
    except Exception:
        reason = pattern
    if reason:
        idx = content.lower().find(reason.lower())
        if idx < 0:
            idx = 0
        snippet = content[max(0, idx - 60): idx + len(reason) + 60]
    hits.append({
        "id": doc.id,
        "title": doc.title,
        "created": doc.created.isoformat() if doc.created else None,
        "reason": reason or pattern,
        "snippet": re.sub(r"\s+", " ", snippet).strip(),
        "tags": [t.id for t in doc.tags.all()],
    })
    if len(hits) >= limit:
        break
print("PREVIEW_JSON " + json.dumps({
    "evaluated": evaluated,
    "hit_count": len(hits),
    "truncated": len(hits) >= limit,
    "hits": hits,
}, ensure_ascii=False))
`

// 总管工作台/actions 的统一 Python 入口：直接走 Django ORM 与上游任务，
// 不依赖浏览器会话，也不把管理员密码写进代码。
const MANAGER_PY = String.raw`
import hashlib, json, os, re, shutil, tempfile, time
from pathlib import Path
from django.conf import settings
from django.db.models import Count, Q
from documents.data_models import ConsumableDocument, DocumentMetadataOverrides, DocumentSource
from documents.matching import matches
from documents.models import Correspondent, Document, DocumentType, PaperlessTask, Tag
from documents.tasks import consume_file

op = os.environ.get("MANAGER_OP", "")
args = json.loads(os.environ.get("MANAGER_ARGS") or "{}")

def emit(obj):
    print("MANAGER_JSON " + json.dumps(obj, ensure_ascii=False, default=str))

def get_or_create(model, name):
    name = (name or "").strip()
    if not name:
        return None
    obj = model.objects.filter(name__iexact=name).first()
    return obj if obj else model.objects.create(name=name)

def tags_for(names):
    out = []
    for name in names or []:
        tag = get_or_create(Tag, name)
        if tag:
            out.append(tag)
    return out

def brief(doc, content_chars=240):
    content = doc.get_effective_content() or ""
    return {
        "id": doc.id,
        "title": doc.title,
        "created": doc.created.isoformat() if doc.created else None,
        "tags": [t.name for t in doc.tags.all()],
        "correspondent": doc.correspondent.name if doc.correspondent else None,
        "documentType": doc.document_type.name if doc.document_type else None,
        "snippet": re.sub(r"\s+", " ", content)[:content_chars],
    }

if op == "import":
    src = Path(os.path.expanduser(str(args.get("path") or ""))).resolve()
    if not src.is_file():
        emit({"error": "找不到文件：%s" % src})
    else:
        settings.SCRATCH_DIR.mkdir(parents=True, exist_ok=True)
        tmpdir = Path(tempfile.mkdtemp(dir=settings.SCRATCH_DIR))
        dst = tmpdir / src.name
        shutil.copy2(src, dst)
        tag_list = tags_for(args.get("tags"))
        corr = get_or_create(Correspondent, args.get("correspondent"))
        dtype = get_or_create(DocumentType, args.get("documentType"))
        overrides = DocumentMetadataOverrides(
            title=(args.get("title") or None),
            tag_ids=[t.id for t in tag_list] or None,
            correspondent_id=corr.id if corr else None,
            document_type_id=dtype.id if dtype else None,
        )
        input_doc = ConsumableDocument(source=DocumentSource.ApiUpload, original_file=dst)
        task = consume_file.apply_async(
            kwargs={"input_doc": input_doc, "overrides": overrides},
            headers={"trigger_source": PaperlessTask.TriggerSource.API_UPLOAD},
        )
        task_id = task.id
        status = "pending"
        document_id = None
        wait = args.get("wait", True)
        deadline = time.time() + float(args.get("timeoutSeconds") or 180)
        while wait:
            row = PaperlessTask.objects.filter(task_id=task_id).first()
            if row:
                status = row.status
                if row.result_data:
                    document_id = row.result_data.get("document_id") or row.result_data.get("duplicate_of")
                if status in ("success", "failure", "revoked"):
                    break
            if time.time() > deadline:
                status = "timeout"
                break
            time.sleep(0.7)
        doc = Document.objects.filter(id=document_id).first() if document_id else None
        emit({"taskId": task_id, "status": status, "document": brief(doc, 400) if doc else None})
elif op == "task":
    row = PaperlessTask.objects.filter(task_id=str(args.get("taskId") or "")).first()
    if not row:
        emit({"error": "找不到任务"})
    else:
        emit({"taskId": row.task_id, "status": row.status, "result": row.result_data})
elif op == "preflight":
    p = Path(os.path.expanduser(str(args.get("path") or ""))).resolve()
    if not p.is_file():
        emit({"error": "找不到文件：%s" % p})
    else:
        info = {
            "path": str(p),
            "size": p.stat().st_size,
            "sha256": hashlib.sha256(p.read_bytes()).hexdigest(),
            "pages": None,
            "encrypted": False,
            "textChars": 0,
            "hasTextLayer": False,
            "duplicate": None,
            "pdfError": None,
            "textError": None,
        }
        dup = Document.objects.filter(checksum=info["sha256"]).first()
        if dup:
            info["duplicate"] = brief(dup)
        try:
            import pikepdf
            with pikepdf.open(str(p)) as pdf:
                info["pages"] = len(pdf.pages)
        except Exception as e:
            info["pdfError"] = str(e)[:200]
            if "password" in str(e).lower() or "encrypted" in str(e).lower():
                info["encrypted"] = True
        try:
            import pypdfium2 as pdfium
            pdf = pdfium.PdfDocument(str(p))
            total = 0
            for i in range(min(len(pdf), 5)):
                page = pdf[i]
                total += len((page.get_textpage().get_text_range() or "").strip())
            pdf.close()
            info["textChars"] = total
            info["hasTextLayer"] = total >= 20
        except Exception as e:
            info["textError"] = str(e)[:200]
        emit(info)
elif op == "search":
    query = str(args.get("query") or "").strip()
    limit = min(50, max(1, int(args.get("limit") or 10)))
    qs = Document.objects.filter(deleted_at__isnull=True)
    if query:
        qs = qs.filter(Q(title__icontains=query) | Q(content__icontains=query) | Q(original_filename__icontains=query))
    docs = list(qs.order_by("-created")[:limit])
    emit({"query": query, "count": qs.count(), "documents": [brief(d) for d in docs]})
elif op == "document":
    doc = Document.objects.filter(id=int(args.get("id") or 0)).first()
    emit({"document": brief(doc, 2000) if doc else None})
elif op == "metadata":
    doc = Document.objects.filter(id=int(args.get("id") or 0)).first()
    if not doc:
        emit({"error": "找不到文档"})
    else:
        if "tags" in args:
            doc.tags.set(tags_for(args.get("tags")))
        if "correspondent" in args:
            doc.correspondent = get_or_create(Correspondent, args.get("correspondent"))
        if "documentType" in args:
            doc.document_type = get_or_create(DocumentType, args.get("documentType"))
        doc.save()
        emit({"document": brief(doc)})
elif op == "rule_create":
    name = str(args.get("tagName") or "").strip()
    if not name:
        emit({"error": "tagName 必填"})
    else:
        tag = get_or_create(Tag, name)
        tag.matching_algorithm = int(args.get("algorithm") or 1)
        tag.match = str(args.get("match") or "")
        tag.is_insensitive = bool(args.get("isInsensitive", True))
        tag.save()
        emit({"tag": {"id": tag.id, "name": tag.name, "matching_algorithm": tag.matching_algorithm, "match": tag.match}})
elif op == "rule_apply":
    algo = int(args.get("algorithm") or 1)
    pattern = str(args.get("match") or "")
    rule = Tag(name=str(args.get("tagName") or "规则"), matching_algorithm=algo, match=pattern, is_insensitive=bool(args.get("isInsensitive", True)))
    dry = bool(args.get("dryRun", True))
    limit = min(2000, max(1, int(args.get("limit") or 2000)))
    hit_ids = []
    evaluated = 0
    for doc in Document.objects.filter(deleted_at__isnull=True).order_by("-created")[:limit]:
        evaluated += 1
        if not matches(rule, doc):
            continue
        hit_ids.append(doc.id)
        if not dry:
            doc.tags.add(get_or_create(Tag, rule.name))
            if args.get("correspondent"):
                doc.correspondent = get_or_create(Correspondent, args.get("correspondent"))
            if args.get("documentType"):
                doc.document_type = get_or_create(DocumentType, args.get("documentType"))
            doc.save()
    emit({"dryRun": dry, "evaluated": evaluated, "hit_count": len(hit_ids), "document_ids": hit_ids[:200]})
elif op == "preset_apply":
    ids = [int(x) for x in (args.get("documentIds") or [])]
    docs = list(Document.objects.filter(id__in=ids))
    tags = tags_for(args.get("tags")) if "tags" in args else None
    corr = get_or_create(Correspondent, args.get("correspondent")) if "correspondent" in args else None
    dtype = get_or_create(DocumentType, args.get("documentType")) if "documentType" in args else None
    for doc in docs:
        if tags is not None:
            for tag in tags:
                doc.tags.add(tag)
        if "correspondent" in args:
            doc.correspondent = corr
        if "documentType" in args:
            doc.document_type = dtype
        doc.save()
    emit({"applied": len(docs), "documents": [brief(d) for d in docs]})
elif op == "health":
    def rows(model):
        return list(model.objects.annotate(document_count=Count("documents")).values("id", "name", "document_count").order_by("-document_count"))
    def norm(name):
        return re.sub(r"[\s_\-]+", "", name.lower())
    out = {"tags": rows(Tag), "correspondents": rows(Correspondent), "documentTypes": rows(DocumentType), "duplicateGroups": []}
    for label, model in (("tags", Tag), ("correspondents", Correspondent), ("documentTypes", DocumentType)):
        groups = {}
        for item in model.objects.values("id", "name"):
            groups.setdefault(norm(item["name"]), []).append(item["name"])
        for names in groups.values():
            if len(names) > 1:
                out["duplicateGroups"].append({"kind": label, "names": names})
    emit(out)
else:
    emit({"error": "未知操作 %s" % op})
`

async function runManager(op: string, args: Record<string, unknown>, timeoutMs = 240000): Promise<any> {
  const res = await runOnce("manager", ["manage.py", "shell", "-c", MANAGER_PY], timeoutMs, {
    MANAGER_OP: op,
    MANAGER_ARGS: JSON.stringify(args ?? {}),
  })
  const line = res.output.split("\n").reverse().find((l) => l.startsWith("MANAGER_JSON "))
  if (res.code !== 0 || !line) {
    throw new Error(`管理器操作 ${op} 失败：${res.output.slice(-800)}`)
  }
  return JSON.parse(line.slice("MANAGER_JSON ".length))
}

const ACTION_SCHEMA = {
  actions: [
    {
      name: "search_documents",
      description: "按正文/标题关键词搜索文档，返回可打开文档的 ID",
      input: { query: "string", page_size: "number?" },
    },
    {
      name: "import_scanned_document",
      description: "导入应用收件箱中已选取的扫描件（resource_id 由 resources 端点发现）",
      input: { resource_id: "string" },
    },
    {
      name: "set_document_metadata",
      description: "修改文档的标签/通讯方/文档类型",
      input: { document_id: "number", tags: "number[]?", correspondent: "number?", document_type: "number?" },
    },
    {
      name: "create_tag_rule",
      description: "创建标签匹配规则（含正文/名称匹配算法）",
      input: { name: "string", match: "string", algorithm: "any|all|exact|regex|fuzzy?", is_insensitive: "boolean?" },
    },
    {
      name: "preview_tag_rule",
      description: "只读预演：返回现有文档中会被该规则命中哪些、命中原因和正文片段；不创建标签、不修改文档",
      input: { match: "string", algorithm: "any|all|exact|regex|fuzzy?", is_insensitive: "boolean?", limit: "number?" },
    },
  ],
  auth: "Authorization: Token <Paperless API token>",
  resources: "GET /__paperless/actions/resources 列出收件箱文件与可用的 resource_id",
}

interface ActionAuth {
  token?: string
  cookie?: string
  csrf?: string
}

function authHeaders(auth: ActionAuth): Record<string, string> {
  const headers: Record<string, string> = { host: "acde.local", accept: "application/json" }
  if (auth.token) headers.authorization = auth.token
  if (auth.cookie) headers.cookie = auth.cookie
  if (auth.csrf) headers["x-csrftoken"] = auth.csrf
  return headers
}

async function djangoApi(auth: ActionAuth, method: string, path: string, payload?: unknown): Promise<{ status: number; body: any }> {
  const headers = authHeaders(auth)
  let body: BodyInit | undefined
  if (payload !== undefined) {
    headers["content-type"] = "application/json"
    body = JSON.stringify(payload)
  }
  const res = await fetch(`http://127.0.0.1:${state.djangoPort}${path}`, { method, headers, body })
  const text = await res.text()
  let parsed: any = text
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    /* 保留文本 */
  }
  return { status: res.status, body: parsed }
}

async function uploadToDjango(auth: ActionAuth, filename: string, content: Uint8Array): Promise<{ status: number; body: any }> {
  const form = new FormData()
  form.append("document", new Blob([content], { type: "application/pdf" }), filename)
  form.append("from_webui", "false")
  const headers = authHeaders(auth)
  delete headers.accept
  const res = await fetch(`http://127.0.0.1:${state.djangoPort}/api/documents/post_document/`, {
    method: "POST",
    headers,
    body: form,
  })
  const text = await res.text()
  let parsed: any = text
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    /* 保留文本 */
  }
  return { status: res.status, body: parsed }
}

async function handleAction(req: Request, url: URL): Promise<Response> {
  const auth: ActionAuth = {
    token: req.headers.get("authorization") || undefined,
    cookie: req.headers.get("cookie") || undefined,
    csrf: req.headers.get("x-csrftoken") || undefined,
  }
  if (!auth.token && !auth.cookie) {
    return Response.json({ error: "需要 Authorization: Token <token>，或已登录的会话 Cookie" }, { status: 401 })
  }
  if (url.pathname === "/__paperless/actions" || url.pathname === "/__paperless/actions/") {
    return Response.json(ACTION_SCHEMA)
  }
  if (url.pathname === "/__paperless/actions/resources") {
    mkdirSync(INBOX, { recursive: true })
    const resources = readdirSync(INBOX)
      .filter((name) => !name.startsWith("."))
      .map((name) => {
        let size = 0
        try {
          size = statSync(join(INBOX, name)).size
        } catch {
          /* 已被移除 */
        }
        return { resource_id: name, name, size }
      })
    return Response.json({ directory: INBOX, resources })
  }

  const name = url.pathname.replace("/__paperless/actions/", "").replace(/\/$/, "")
  let payload: any = {}
  if (req.method === "POST") {
    try {
      payload = await req.json()
    } catch {
      return Response.json({ error: "请求体必须是 JSON" }, { status: 400 })
    }
  }

  if (name === "search_documents") {
    const query = String(payload.query || "")
    const size = Number(payload.page_size || 25)
    const res = await djangoApi(auth, "GET", `/api/documents/?query=${encodeURIComponent(query)}&page_size=${size}`)
    if (res.status !== 200) return Response.json(res.body, { status: res.status })
    return Response.json({
      count: res.body?.count ?? 0,
      documents: (res.body?.results ?? []).map((d: any) => ({
        id: d.id,
        title: d.title,
        created: d.created,
        correspondent: d.correspondent,
        document_type: d.document_type,
        tags: d.tags,
      })),
    })
  }

  if (name === "import_scanned_document") {
    const id = String(payload.resource_id || "")
    if (!id || id.includes("/") || id.includes("..")) {
      return Response.json({ error: "resource_id 不合法" }, { status: 400 })
    }
    const path = join(INBOX, id)
    if (!existsSync(path)) return Response.json({ error: `收件箱中没有 ${id}` }, { status: 404 })
    const content = readFileSync(path)
    const res = await uploadToDjango(auth, id, new Uint8Array(content))
    return Response.json({ resource_id: id, task_id: res.body, accepted: res.status === 200 || res.status === 201 }, {
      status: res.status,
    })
  }

  if (name === "set_document_metadata") {
    const documentId = Number(payload.document_id)
    if (!documentId) return Response.json({ error: "document_id 必填" }, { status: 400 })
    const body: Record<string, unknown> = {}
    for (const key of ["tags", "correspondent", "document_type", "title"] as const) {
      if (payload[key] !== undefined) body[key] = payload[key]
    }
    if (!Object.keys(body).length) return Response.json({ error: "没有要修改的字段" }, { status: 400 })
    const res = await djangoApi(auth, "PATCH", `/api/documents/${documentId}/`, body)
    return Response.json(res.body, { status: res.status })
  }

  if (name === "create_tag_rule") {
    const tagName = String(payload.name || "").trim()
    const match = String(payload.match || "").trim()
    if (!tagName) return Response.json({ error: "name 必填" }, { status: 400 })
    const algorithm = MATCHING_ALGORITHMS[String(payload.algorithm || "any")] ?? 1
    const res = await djangoApi(auth, "POST", "/api/tags/", {
      name: tagName,
      matching_algorithm: algorithm,
      match,
      is_insensitive: payload.is_insensitive !== false,
    })
    return Response.json(res.body, { status: res.status })
  }

  if (name === "preview_tag_rule") {
    return await previewTagRule(payload)
  }

  return Response.json({ error: `未知动作 ${name}` }, { status: 404 })
}

async function previewTagRule(payload: any): Promise<Response> {
  const match = String(payload.match || "").trim()
  if (!match) return Response.json({ error: "match 必填" }, { status: 400 })
  const algorithm = String(payload.algorithm || "any")
  const algo = MATCHING_ALGORITHMS[algorithm]
  if (algo === undefined || algo === 0 || algo === 6) {
    return Response.json({ error: "预演支持 any/all/exact/regex/fuzzy" }, { status: 400 })
  }
  const limit = Math.min(200, Math.max(1, Number(payload.limit || 50)))
  const res = await runOnce(
    "preview",
    ["manage.py", "shell", "-c", PREVIEW_PY],
    180000,
    {
      PREVIEW_MATCH: match,
      PREVIEW_ALGO: String(algo),
      PREVIEW_INSENSITIVE: payload.is_insensitive === false ? "0" : "1",
      PREVIEW_LIMIT: String(limit),
      PREVIEW_NAME: String(payload.name || "预览规则"),
    },
  )
  const line = res.output.split("\n").reverse().find((l) => l.startsWith("PREVIEW_JSON "))
  if (res.code !== 0 || !line) {
    return Response.json({ error: "规则预演失败", detail: res.output.slice(-1200) }, { status: 500 })
  }
  let result: any
  try {
    result = JSON.parse(line.slice("PREVIEW_JSON ".length))
  } catch {
    return Response.json({ error: "规则预演输出无法解析" }, { status: 500 })
  }
  return Response.json({ ...result, match, algorithm, is_insensitive: payload.is_insensitive !== false, mutated: false })
}

// ---------- 总管工作台（无会话依赖，供页面与 acde:actions 调用） ----------

function presetsFile(): string {
  return join(DATA, "presets.json")
}

function readPresets(): any[] {
  try {
    const data = JSON.parse(readFileSync(presetsFile(), "utf8"))
    return Array.isArray(data) ? data : []
  } catch {
    return []
  }
}

function writePresets(list: any[]): void {
  writeFileSync(presetsFile(), JSON.stringify(list, null, 2))
}

async function handleManager(req: Request, url: URL): Promise<Response> {
  const path = url.pathname
  try {
    if (path === "/__paperless/manager/presets") {
      if (req.method === "GET") return Response.json({ presets: readPresets() })
      if (req.method === "POST") {
        const body = await req.json()
        const name = String(body.name || "").trim()
        if (!name) return Response.json({ error: "预设名称必填" }, { status: 400 })
        const preset = {
          name,
          tags: Array.isArray(body.tags) ? body.tags.map(String) : [],
          correspondent: body.correspondent ? String(body.correspondent) : "",
          documentType: body.documentType ? String(body.documentType) : "",
        }
        const list = readPresets().filter((p) => p.name !== name)
        list.push(preset)
        writePresets(list)
        return Response.json({ presets: list })
      }
      if (req.method === "DELETE") {
        const name = url.searchParams.get("name") || ""
        const list = readPresets().filter((p) => p.name !== name)
        writePresets(list)
        return Response.json({ presets: list })
      }
      return Response.json({ error: "不支持的方法" }, { status: 405 })
    }

    if (path === "/__paperless/manager/presets/apply" && req.method === "POST") {
      const body = await req.json()
      const name = String(body.name || "")
      const preset = readPresets().find((p) => p.name === name)
      if (!preset) return Response.json({ error: `没有预设 ${name}` }, { status: 404 })
      const ids = Array.isArray(body.documentIds) ? body.documentIds.map(Number).filter((n: number) => n > 0) : []
      if (!ids.length) return Response.json({ error: "documentIds 必填" }, { status: 400 })
      return Response.json(
        await runManager("preset_apply", {
          documentIds: ids,
          tags: preset.tags,
          correspondent: preset.correspondent,
          documentType: preset.documentType,
        }),
      )
    }

    if (req.method === "GET") {
      if (path === "/__paperless/manager/document") {
        const id = Number(url.searchParams.get("id") || 0)
        if (!id) return Response.json({ error: "id 必填" }, { status: 400 })
        return Response.json(await runManager("document", { id }))
      }
      if (path === "/__paperless/manager/health") {
        return Response.json(await runManager("health", {}))
      }
      return Response.json({ error: "未知接口" }, { status: 404 })
    }

    if (req.method !== "POST") return Response.json({ error: "不支持的方法" }, { status: 405 })
    let body: any = {}
    try {
      body = await req.json()
    } catch {
      return Response.json({ error: "请求体必须是 JSON" }, { status: 400 })
    }

    if (path === "/__paperless/manager/import") {
      const filePath = String(body.path || "").trim()
      if (!filePath) return Response.json({ error: "path 必填" }, { status: 400 })
      return Response.json(
        await runManager("import", {
          path: filePath,
          title: body.title || "",
          tags: Array.isArray(body.tags) ? body.tags : [],
          correspondent: body.correspondent || "",
          documentType: body.documentType || "",
          wait: body.wait !== false,
        }),
      )
    }
    if (path === "/__paperless/manager/preflight") {
      const filePath = String(body.path || "").trim()
      if (!filePath) return Response.json({ error: "path 必填" }, { status: 400 })
      return Response.json(await runManager("preflight", { path: filePath }))
    }
    if (path === "/__paperless/manager/search") {
      return Response.json(await runManager("search", { query: String(body.query || ""), limit: Number(body.limit || 10) }))
    }
    if (path === "/__paperless/manager/metadata") {
      const id = Number(body.documentId || 0)
      if (!id) return Response.json({ error: "documentId 必填" }, { status: 400 })
      return Response.json(
        await runManager("metadata", {
          id,
          ...(Array.isArray(body.tags) ? { tags: body.tags } : {}),
          ...(body.correspondent !== undefined ? { correspondent: String(body.correspondent) } : {}),
          ...(body.documentType !== undefined ? { documentType: String(body.documentType) } : {}),
        }),
      )
    }
    if (path === "/__paperless/manager/rule/create") {
      return Response.json(
        await runManager("rule_create", {
          tagName: String(body.tagName || ""),
          match: String(body.match || ""),
          algorithm: Number(body.algorithm || 1),
          isInsensitive: body.isInsensitive !== false,
        }),
      )
    }
    if (path === "/__paperless/manager/rule/preview") {
      return await previewTagRule({
        match: body.match,
        algorithm: body.algorithm === 1 ? "any" : body.algorithm === 2 ? "all" : body.algorithm === 3 ? "exact" : body.algorithm === 4 ? "regex" : "fuzzy",
        is_insensitive: body.isInsensitive !== false,
        limit: body.limit,
      })
    }
    if (path === "/__paperless/manager/rule/apply") {
      return Response.json(
        await runManager("rule_apply", {
          tagName: String(body.tagName || "规则"),
          match: String(body.match || ""),
          algorithm: Number(body.algorithm || 1),
          isInsensitive: body.isInsensitive !== false,
          correspondent: body.correspondent || "",
          documentType: body.documentType || "",
          dryRun: body.dryRun !== false,
        }),
      )
    }
    if (path === "/__paperless/manager/task") {
      return Response.json(await runManager("task", { taskId: String(body.taskId || "") }))
    }
    return Response.json({ error: "未知接口" }, { status: 404 })
  } catch (err) {
    return Response.json({ error: String(err) }, { status: 500 })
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

  // 总管工作台与 acde:actions 的后端：直接走 Django ORM，不依赖页面会话。
  if (url.pathname.startsWith("/__paperless/manager/")) {
    return await handleManager(req, url)
  }

  // 引导页在文档内渲染 Paperless 首页：Dopame OS 的窗口不支持 iframe，
  // 任何顶层跳转又会重建窗口并重启后端，因此由页面 fetch 本端点拿到 HTML，
  // 在同一个 document 里替换内容（见 bootstrap.html）。
  if (url.pathname === "/__paperless/ui") {
    if (state.phase !== "ready" && state.phase !== "degraded") {
      return new Response("服务尚未就绪", { status: 503, headers: { "content-type": "text/plain; charset=utf-8" } })
    }
    const u = new URL(req.url)
    u.pathname = "/"
    return await proxy(req, u)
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

  if (state.phase !== "ready" && state.phase !== "degraded") {
    if (url.pathname.startsWith("/__paperless/actions")) {
      return Response.json({ error: "服务尚未就绪", phase: state.phase }, { status: 503 })
    }
    return statusPage()
  }

  if (url.pathname.startsWith("/__paperless/actions")) {
    return await handleAction(req, url)
  }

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
  stopping = true
  void shutdown(0)
})
process.on("SIGINT", () => {
  stopping = true
  void shutdown(0)
})
