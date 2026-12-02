#!/usr/bin/env python3
"""linux/amd64 端到端验收。

在真实 Linux x86_64 上：解包运行时 → 启动 Bun 后端 → 创建管理员 → 登录 →
上传图片型扫描 PDF → 等待 OCR → 搜索唯一词 → 改元数据 → 建匹配规则 → 再导入。

用法：python3 scripts/e2e-linux.py [--package .acde] [--data DIR] [--keep]
"""

from __future__ import annotations

import argparse
import http.client
import json
import os
import platform
import re
import shutil
import socket
import subprocess
import sys
import time
import urllib.parse
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MARKER = "ZORBLAX-7731"
MARKER_EN = "LANTERN"
MARKER_ZH = "归档编号"
RULE_WORD = "INVOICE-ARCHIVE"
NOMATCH_WORD = "MEMO-9915"


def log(msg: str) -> None:
    print(f"[e2e] {msg}", flush=True)


class UnixHTTPConnection(http.client.HTTPConnection):
    def __init__(self, sock_path: str, timeout: float = 180):
        super().__init__("localhost", timeout=timeout)
        self.sock_path = sock_path

    def connect(self) -> None:
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(self.timeout)
        s.connect(self.sock_path)
        self.sock = s


class Client:
    def __init__(self, sock: str):
        self.sock = sock
        self.cookies: dict[str, str] = {}

    def request(self, method: str, path: str, body: bytes | None = None, headers: dict | None = None):
        hdrs = dict(headers or {})
        hdrs.setdefault("Host", "acde.local")
        if self.cookies:
            hdrs["Cookie"] = "; ".join(f"{k}={v}" for k, v in self.cookies.items())
        conn = UnixHTTPConnection(self.sock)
        conn.request(method, path, body=body, headers=hdrs)
        resp = conn.getresponse()
        data = resp.read()
        for key, value in resp.getheaders():
            if key.lower() == "set-cookie":
                pair = value.split(";", 1)[0]
                name, _, val = pair.partition("=")
                self.cookies[name.strip()] = val.strip()
        status = resp.status
        headers_out = {k.lower(): v for k, v in resp.getheaders()}
        conn.close()
        return status, headers_out, data

    @property
    def csrf(self) -> str:
        return self.cookies.get("csrftoken", "")


def wait_ready(sock: str, timeout: float = 1800) -> dict:
    started = time.time()
    last = ""
    while time.time() - started < timeout:
        try:
            status, _, data = Client(sock).request("GET", "/__paperless/status")
            if status == 200:
                info = json.loads(data)
                last = f"{info.get('phase')}: {info.get('message')}"
                if info.get("phase") == "ready":
                    return info
                if info.get("phase") in ("error", "degraded"):
                    raise SystemExit(
                        f"后端启动失败（{info.get('phase')}）：{info.get('error') or info.get('message')}\n"
                        + "\n".join(info.get("logs", [])[-20:]),
                    )
        except (FileNotFoundError, ConnectionRefusedError, socket.error):
            pass
        time.sleep(1)
    raise SystemExit(f"等待后端就绪超时（最后状态 {last}）")


def form(client: Client, path: str, fields: dict) -> tuple[int, dict, bytes]:
    body = urllib.parse.urlencode(fields).encode()
    return client.request(
        "POST",
        path,
        body,
        {"Content-Type": "application/x-www-form-urlencoded", "Referer": "http://acde.local/"},
    )


def multipart(fields: dict, files: dict) -> tuple[bytes, str]:
    boundary = "----paperless" + uuid.uuid4().hex
    chunks: list[bytes] = []
    for key, value in fields.items():
        chunks.append(
            f'--{boundary}\r\nContent-Disposition: form-data; name="{key}"\r\n\r\n{value}\r\n'.encode()
        )
    for key, (filename, content, ctype) in files.items():
        chunks.append(
            f'--{boundary}\r\nContent-Disposition: form-data; name="{key}"; filename="{filename}"\r\n'
            f"Content-Type: {ctype}\r\n\r\n".encode()
            + content
            + b"\r\n"
        )
    chunks.append(f"--{boundary}--\r\n".encode())
    return b"".join(chunks), f"multipart/form-data; boundary={boundary}"


def api(client: Client, method: str, path: str, payload: dict | None = None, files: dict | None = None):
    headers = {"Referer": "http://acde.local/", "Accept": "application/json"}
    if method in ("POST", "PATCH", "PUT", "DELETE"):
        headers["X-CSRFToken"] = client.csrf
    if files is not None:
        body, ctype = multipart(payload or {}, files)
        headers["Content-Type"] = ctype
    elif payload is not None:
        body = json.dumps(payload).encode()
        headers["Content-Type"] = "application/json"
    else:
        body = None
    status, _, data = client.request(method, path, body, headers)
    try:
        parsed = json.loads(data) if data else None
    except json.JSONDecodeError:
        parsed = data.decode(errors="replace")[:400]
    return status, parsed


def upload(client: Client, pdf: Path) -> str:
    return upload_bytes(client, pdf.name, pdf.read_bytes())


def upload_bytes(client: Client, filename: str, content: bytes) -> str:
    status, task_id = api(
        client,
        "POST",
        "/api/documents/post_document/",
        {},
        {"document": (filename, content, "application/pdf")},
    )
    if status not in (200, 201):
        raise SystemExit(f"上传失败 {status}: {task_id}")
    return str(task_id).strip('"')


def wait_failure(client: Client, task_id: str, timeout: float = 180) -> dict:
    """等一个预期失败的任务进入 failure/revoked；成功则报错。"""
    started = time.time()
    last_state = ""
    while time.time() - started < timeout:
        status, data = api(client, "GET", f"/api/tasks/?task_id={urllib.parse.quote(task_id)}")
        results = (data or {}).get("results", []) if isinstance(data, dict) else []
        if results:
            item = results[0]
            state = str(item.get("status") or "").lower()
            if state != last_state:
                log(f"任务 {task_id[:8]} 状态 {state or '?'}（预期失败）")
                last_state = state
            if state in ("failure", "revoked"):
                return item
            if state == "success":
                raise SystemExit(f"损坏文件不应处理成功：{task_id}")
        time.sleep(1)
    raise SystemExit(f"等待任务失败超时（最后状态 {last_state or '无记录'}）")


def wait_search(client: Client, query: str, timeout: float = 120) -> dict:
    """搜索可能需要一点索引提交时间，重试到命中或超时。"""
    started = time.time()
    last = 0
    while time.time() - started < timeout:
        got = search(client, query)
        last = got.get("count", 0)
        if last >= 1:
            return got
        time.sleep(2)
    raise SystemExit(f"搜索 {query} 超时，最后 count={last}")


def wait_doc_in_search(client: Client, query: str, doc_id: int, timeout: float = 120) -> dict:
    """等到目标文档出现在搜索结果里（查询可能同时命中其他文档）。"""
    started = time.time()
    last_ids: list[int] = []
    while time.time() - started < timeout:
        got = search(client, query)
        last_ids = [d["id"] for d in got.get("results", [])]
        if doc_id in last_ids:
            return got
        time.sleep(2)
    raise SystemExit(f"搜索 {query} 未返回文档 {doc_id}，最后结果 {last_ids}")


def wait_task(client: Client, task_id: str, timeout: float = 900, label: str = "") -> dict:
    """轮询 /api/tasks/?task_id= 直到终态。

    注意：Paperless v3 的 status 是 "pending"/"started"/"success"/"failure"/"revoked"（小写）。
    """
    started = time.time()
    last_state = ""
    while time.time() - started < timeout:
        status, data = api(client, "GET", f"/api/tasks/?task_id={urllib.parse.quote(task_id)}")
        results = (data or {}).get("results", []) if isinstance(data, dict) else []
        if results:
            item = results[0]
            state = str(item.get("status") or "").lower()
            if state != last_state:
                suffix = f"（{label}）" if label else ""
                log(f"任务 {task_id[:8]} 状态 {state or '?'}{suffix}")
                last_state = state
            if state == "success":
                return item
            if state in ("failure", "revoked"):
                detail = item.get("result_data") or item.get("result") or item
                raise SystemExit(
                    f"任务失败（{state}）：{json.dumps(detail, ensure_ascii=False)[:1500]}",
                )
        time.sleep(2)
    status, data = api(client, "GET", f"/api/tasks/?task_id={urllib.parse.quote(task_id)}")
    log(f"超时诊断 task_id={task_id} HTTP {status}：{json.dumps(data, ensure_ascii=False)[:1500]}")
    status, all_tasks = api(client, "GET", "/api/tasks/")
    log(f"超时诊断 全部任务 HTTP {status}：{json.dumps(all_tasks, ensure_ascii=False)[:1500]}")
    raise SystemExit(f"等待任务 {task_id} 超时（最后状态 {last_state or '无记录'}）")


def probe_runtime(data: Path) -> None:
    """打印随包原生程序的加载细节，便于定位重定位后的动态链接问题。"""
    rt = data / "runtime" / "rootfs"
    ldso = next(
        (
            p
            for p in (
                rt / "usr/lib64/ld-linux-x86-64.so.2",
                rt / "lib/x86_64-linux-gnu/ld-linux-x86-64.so.2",
                rt / "lib64/ld-linux-x86-64.so.2",
                rt / "lib/ld-linux-x86-64.so.2",
            )
            if p.exists()
        ),
        None,
    )
    libs = ":".join(
        str(rt / d) for d in ("usr/lib/x86_64-linux-gnu", "lib/x86_64-linux-gnu", "lib", "usr/local/lib")
    )
    log(f"运行时探针：ldso={ldso}")
    shim = data / "bin" / "unpaper"
    if shim.exists():
        log(f"运行时探针：shim 内容 {shim.read_text(errors='replace').strip()[:300]}")
    for name, path in (
        ("unpaper", rt / "usr/bin/unpaper"),
        ("tesseract", rt / "usr/bin/tesseract"),
        ("gs", rt / "usr/bin/gs"),
    ):
        if not path.exists():
            log(f"运行时探针：缺少 {name}")
            continue
        info = subprocess.run(["file", "-L", "-b", str(path)], capture_output=True, text=True)
        log(f"运行时探针：{name} {info.stdout.strip()}")
        if ldso:
            listed = subprocess.run(
                [str(ldso), "--library-path", libs, "--list", str(path)],
                capture_output=True,
                text=True,
            )
            for line in (listed.stdout + listed.stderr).splitlines()[:16]:
                log(f"运行时探针 {name} --list| {line}")
            run = subprocess.run(
                [str(ldso), "--library-path", libs, str(path), "--version"],
                capture_output=True,
                text=True,
            )
            log(
                f"运行时探针 {name} --version rc={run.returncode} "
                f"{(run.stdout + run.stderr).strip()[:400]}",
            )
            if name == "unpaper":
                inhibited = subprocess.run(
                    [str(ldso), "--inhibit-cache", "--library-path", libs, str(path), "--version"],
                    capture_output=True,
                    text=True,
                )
                log(
                    f"运行时探针 unpaper --inhibit-cache rc={inhibited.returncode} "
                    f"{(inhibited.stdout + inhibited.stderr).strip()[:400]}",
                )
                shim_run = subprocess.run(
                    [str(shim), "--version"],
                    capture_output=True,
                    text=True,
                    env={
                        **os.environ,
                        "PATH": f"{data / 'bin'}:{rt / 'usr/local/bin'}:{rt / 'usr/bin'}:/usr/local/bin:/usr/bin:/bin",
                    },
                )
                log(
                    f"运行时探针 shim unpaper --version rc={shim_run.returncode} "
                    f"{(shim_run.stdout + shim_run.stderr).strip()[:400]}",
                )


def probe_tessdata(data: Path, rt: Path) -> None:
    base = rt / "usr/share/tesseract-ocr"
    if not base.exists():
        log("语言包探针：找不到 tesseract-ocr 目录")
        return
    shim_ts = data / "bin" / "tesseract"
    for td in sorted(base.glob("*/tessdata")):
        trained = list(td.glob("*.traineddata"))
        log(f"语言包探针：{td} 含 {[p.name for p in trained][:6]}")
        for label, prefix in (("parent", td.parent), ("tessdata", td)):
            run = subprocess.run(
                [str(shim_ts), "--list-langs"],
                capture_output=True,
                text=True,
                env={**os.environ, "TESSDATA_PREFIX": str(prefix)},
            )
            log(
                f"语言包探针 TESSDATA_PREFIX={label} rc={run.returncode} "
                f"{(run.stdout + run.stderr).strip()[:300]}",
            )


def probe_gs(data: Path, rt: Path) -> None:
    gsbase = rt / "usr/share/ghostscript"
    gsdir = None
    if gsbase.exists():
        vers = sorted(p for p in gsbase.iterdir() if p.is_dir() and p.name[:1].isdigit())
        gsdir = vers[-1] if vers else None
        log(f"gs 探针：版本目录 {[p.name for p in vers]}，选中 {gsdir}")
    env = {**os.environ}
    if gsdir:
        env["GS_LIB"] = (
            f"{gsdir}/Resource/Init:{gsdir}/lib:{gsdir}/Resource/Font:{gsdir}/fonts:{rt}/usr/share/fonts"
        )
        for rel in ("Resource/Init/gs_init.ps", "Resource/Init", "lib", "Resource/Font", "fonts"):
            log(f"gs 探针：{rel} exists={(gsdir / rel).exists()}")
    binp = data / "bin" / "gs"
    nd = subprocess.run(
        [str(binp), "-dNODISPLAY", "-dBATCH", "-dNOPAUSE", "-c", "quit"],
        capture_output=True,
        text=True,
        env=env,
    )
    log(f"gs 探针 NODISPLAY rc={nd.returncode} {(nd.stdout + nd.stderr).strip()[:800]}")
    icc = sorted((rt / "usr/local/lib").glob("python3.*/site-packages/ocrmypdf/data/sRGB.icc"))
    cmd = [
        str(binp), "-dBATCH", "-dNOPAUSE", "-dSAFER", "-sDEVICE=pdfwrite",
        "-sColorConversionStrategy=RGB", "-dPDFA=2", "-dPDFACompatibilityPolicy=1",
        "-sOutputFile=/tmp/gs-probe.pdf",
    ]
    if icc:
        cmd.append(f"-sOutputICCProfile={icc[0]}")
    cmd.append(str(ROOT / "test-data" / "scan-01-marker.pdf"))
    pa = subprocess.run(cmd, capture_output=True, text=True, env=env)
    log(f"gs 探针 PDFA rc={pa.returncode} {(pa.stdout + pa.stderr).strip()[-1500:]}")


def dump_logs(data: Path) -> None:
    """把运行日志复制到仓库内目录（CI artifact 只允许工作区内路径），并打印末尾。"""
    out = ROOT / ".e2e-logs"
    out.mkdir(exist_ok=True)
    for rel in ("backend.log", "logs/paperless.log", "logs/celery.log", "logs/mail.log"):
        src = data / rel
        if not src.exists():
            continue
        shutil.copyfile(src, out / src.name)
        lines = src.read_text("utf-8", errors="replace").splitlines()
        tail = lines[-300:]
        log(f"--- {rel} 末尾 {len(tail)} 行 ---")
        for line in tail:
            print("  " + line, flush=True)


def search(client: Client, query: str) -> dict:
    status, data = api(client, "GET", "/api/documents/?query=" + urllib.parse.quote(query))
    if status != 200:
        raise SystemExit(f"搜索失败 {status}: {data}")
    return data


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--package", default=".acde")
    parser.add_argument("--data", default="/tmp/paperless-e2e")
    parser.add_argument("--ocr-language", default=None, help="覆盖 PAPERLESS_OCR_LANGUAGE，例如 eng+chi_sim")
    parser.add_argument("--keep", action="store_true")
    args = parser.parse_args()

    if platform.system() != "Linux" or platform.machine() not in ("x86_64", "AMD64"):
        raise SystemExit(f"此脚本必须在 linux/amd64 上运行（当前 {platform.system()}/{platform.machine()}）")

    pkg = (ROOT / args.package).resolve()
    if not (pkg / "web" / "runtime" / "rootfs.tar.gz").exists():
        raise SystemExit(f"缺少运行时：{pkg}/web/runtime/rootfs.tar.gz")
    bun = shutil.which("bun")
    if not bun:
        raise SystemExit("需要 Bun（PATH 中找不到 bun）")

    data = Path(args.data).resolve()
    if data.exists():
        shutil.rmtree(data)
    data.mkdir(parents=True)
    sockdir = Path("/tmp") / f"paperless-sock-{os.getpid()}"
    sockdir.mkdir(parents=True)
    sock = str(sockdir / "3000.sock")

    env = {
        **os.environ,
        "ACDE_APP_ID": "paperless",
        "ACDE_APP_DATA": str(data),
        "ACDE_APP_SOCKETS": str(sockdir),
        "PORT": "3000",
        "NODE_ENV": "production",
    }
    if args.ocr_language:
        env["PAPERLESS_OCR_LANGUAGE"] = args.ocr_language

    backend_log = open(data / "backend.log", "wb")
    backend = subprocess.Popen(
        [bun, "--preload", str(pkg / "backend" / "acde-listen.js"), str(pkg / "backend" / "server.js")],
        cwd=str(data),
        env=env,
        stdout=backend_log,
        stderr=subprocess.STDOUT,
    )

    results: dict = {}
    timings: dict = {}
    try:
        t0 = time.time()
        info = wait_ready(sock)
        timings["boot"] = round(time.time() - t0, 1)
        log(f"后端就绪，用时 {timings['boot']} 秒；内部阶段 {info.get('timings')}")
        probe_runtime(data)
        probe_tessdata(data, data / "runtime" / "rootfs")
        probe_gs(data, data / "runtime" / "rootfs")

        client = Client(sock)

        # 1) 首次启动创建管理员
        password = "e2e-" + uuid.uuid4().hex[:12]
        status, headers, _body = form(
            client,
            "/__paperless/setup",
            {"username": "admin", "password": password, "password2": password, "email": "admin@example.com"},
        )
        if status not in (302, 303):
            import re as _re
            text = _body.decode("utf-8", "replace")
            m = _re.search(r"color:#c62828\">(.*?)</p>", text, _re.S)
            raise SystemExit(f"创建管理员失败：HTTP {status}：{m.group(1) if m else text[:400]}")
        log("管理员已创建")

        # 2) 登录（独立于创建流程，验证真实登录）
        client.request("GET", "/accounts/login/")
        status, headers, body = form(
            client,
            "/accounts/login/",
            {"login": "admin", "password": password, "csrfmiddlewaretoken": client.csrf, "next": "/dashboard"},
        )
        if status not in (302, 303) or "/accounts/login" in headers.get("location", ""):
            raise SystemExit(f"登录失败：HTTP {status} -> {headers.get('location')} {body[:200]!r}")
        log("管理员登录成功")

        # 2b) 退出并重新登录
        api(client, "POST", "/accounts/logout/")
        status, _ = api(client, "GET", "/api/documents/")
        if status not in (401, 403):
            raise SystemExit(f"退出后仍可访问 API：HTTP {status}")
        client.request("GET", "/accounts/login/")
        status, headers, body = form(
            client,
            "/accounts/login/",
            {"login": "admin", "password": password, "csrfmiddlewaretoken": client.csrf, "next": "/dashboard"},
        )
        if status not in (302, 303) or "/accounts/login" in headers.get("location", ""):
            raise SystemExit(f"退出后重新登录失败：HTTP {status} -> {headers.get('location')}")
        log("退出并重新登录成功 ✓")

        # 2c) 损坏文件应失败，之后队列仍能处理正常文件
        bad = b"%PDF-1.4\n% this is deliberately not a valid scan\n"
        task = upload_bytes(client, "scan-bad.pdf", bad)
        wait_failure(client, task)
        log("损坏 PDF 任务按预期失败，队列未被阻塞 ✓")

        # 3) 上传前搜索唯一词，应为 0
        before = search(client, MARKER)
        if before.get("count", 0) != 0:
            raise SystemExit(f"上传前不应搜到 {MARKER}，实际 {before.get('count')}")
        log("上传前搜索 = 0 ✓")

        # 4) 上传扫描件 → 等 OCR
        pdf = ROOT / "test-data" / "scan-01-marker.pdf"
        t1 = time.time()
        task = upload(client, pdf)
        log(f"已上传，任务 {task}")
        wait_task(client, task, label="scan-01-marker")
        timings["ocr_marker"] = round(time.time() - t1, 1)
        log(f"OCR 任务完成，用时 {timings['ocr_marker']} 秒")

        # 5) 搜索命中，且文件名/标题不含唯一词
        hits = wait_search(client, MARKER)
        doc = hits["results"][0]
        doc_id = doc["id"]
        if MARKER.lower() in (doc.get("title") or "").lower() or MARKER.lower() in (
            doc.get("original_file_name") or ""
        ).lower():
            raise SystemExit("文件名或标题包含测试词，不能证明命中来自 OCR 正文")
        status, detail = api(client, "GET", f"/api/documents/{doc_id}/")
        if status != 200 or MARKER.lower() not in (detail.get("content") or "").lower():
            raise SystemExit("文档正文里没有 OCR 出的测试词")
        log(f"搜索命中文档 {doc_id}，正文含 {MARKER} ✓")

        # 6) 元数据：标签、通讯方、文档类型
        status, tag = api(client, "POST", "/api/tags/", {"name": "验收标签", "matching_algorithm": 0})
        status2, corr = api(client, "POST", "/api/correspondents/", {"name": "验收通讯方", "matching_algorithm": 0})
        status3, dtype = api(client, "POST", "/api/document_types/", {"name": "验收类型", "matching_algorithm": 0})
        for st, obj in ((status, tag), (status2, corr), (status3, dtype)):
            if st not in (200, 201):
                raise SystemExit(f"创建元数据失败：{st} {obj}")
        status, _ = api(
            client,
            "PATCH",
            f"/api/documents/{doc_id}/",
            {"tags": [tag["id"]], "correspondent": corr["id"], "document_type": dtype["id"]},
        )
        if status != 200:
            raise SystemExit(f"更新元数据失败：{status}")
        _, detail = api(client, "GET", f"/api/documents/{doc_id}/")
        assert detail["tags"] == [tag["id"]], detail["tags"]
        assert detail["correspondent"] == corr["id"]
        assert detail["document_type"] == dtype["id"]
        log("元数据保存成功 ✓")

        # 7) 匹配规则 → 新导入自动打标签
        status, rule_tag = api(
            client,
            "POST",
            "/api/tags/",
            {"name": "归档-自动", "matching_algorithm": 1, "match": RULE_WORD, "is_insensitive": True},
        )
        if status not in (200, 201):
            raise SystemExit(f"创建规则失败：{status} {rule_tag}")
        log(f"规则已创建：正文含 {RULE_WORD} → 标签 归档-自动")
        t2 = time.time()
        task = upload(client, ROOT / "test-data" / "scan-02-match.pdf")
        task_item = wait_task(client, task, label="scan-02-match")
        timings["ocr_match"] = round(time.time() - t2, 1)
        related = (task_item or {}).get("related_document_ids") or []
        log(f"scan-02 关联文档：{related}")
        if related:
            matched_id = related[0]
        else:
            hit = wait_search(client, "QUIBBERT-4820")
            matched_id = hit["results"][0]["id"]
        _, matched_doc = api(client, "GET", f"/api/documents/{matched_id}/")
        if rule_tag["id"] not in matched_doc["tags"]:
            raise SystemExit(f"规则未自动打标签：{matched_doc['tags']}")
        if RULE_WORD.lower() not in (matched_doc.get("content") or "").lower():
            raise SystemExit("OCR 正文中没有规则词，无法解释命中")
        wait_doc_in_search(client, RULE_WORD, matched_id)
        log("规则命中，自动贴上 归档-自动，且可被正文搜索 ✓")

        # 8) 不匹配文件不应被误贴
        task = upload(client, ROOT / "test-data" / "scan-03-nomatch.pdf")
        task_item = wait_task(client, task, label="scan-03-nomatch")
        related = (task_item or {}).get("related_document_ids") or []
        log(f"scan-03 关联文档：{related}")
        if related:
            miss_id = related[0]
        else:
            miss = wait_search(client, NOMATCH_WORD)
            miss_id = miss["results"][0]["id"]
        _, miss_doc = api(client, "GET", f"/api/documents/{miss_id}/")
        if rule_tag["id"] in miss_doc["tags"]:
            raise SystemExit("不匹配文件被误贴标签")
        if NOMATCH_WORD.lower() not in (miss_doc.get("content") or "").lower():
            raise SystemExit("OCR 正文中没有第三份文件的词")
        log("不匹配文件未误贴 ✓")

        # 8.2) 第二份英文图片型扫描件：页面印 ORCHID LANTERN，文件名/标题不含该词
        task = upload(client, ROOT / "test-data" / "scan-001.pdf")
        task_item = wait_task(client, task, label="scan-001-orchid")
        related = (task_item or {}).get("related_document_ids") or []
        if related:
            orchid_id = related[0]
        else:
            hit = wait_search(client, MARKER_EN)
            orchid_id = hit["results"][0]["id"]
        status, orchid_doc = api(client, "GET", f"/api/documents/{orchid_id}/")
        if status != 200 or MARKER_EN.lower() not in (orchid_doc.get("content") or "").lower():
            raise SystemExit(f"scan-001 正文没有 {MARKER_EN}：{status} {(orchid_doc or {}).get('content', '')[:200]!r}")
        if MARKER_EN.lower() in (orchid_doc.get("title") or "").lower() or MARKER_EN.lower() in (
            orchid_doc.get("original_file_name") or ""
        ).lower():
            raise SystemExit("scan-001 的标题或文件名包含测试词，不能证明命中来自 OCR 正文")
        wait_doc_in_search(client, MARKER_EN, orchid_id)
        log(f"scan-001 搜索命中 {orchid_id}，正文含 ORCHID {MARKER_EN} ✓")

        # 8.3) 中文图片型扫描件：仅记录实际 OCR 效果（需要 chi_sim 语言包）
        zh_result: dict = {}
        task = upload(client, ROOT / "test-data" / "scan-zh-001.pdf")
        task_item = wait_task(client, task, label="scan-zh-001")
        related = (task_item or {}).get("related_document_ids") or []
        if related:
            zh_id = related[0]
        else:
            _, listing = api(client, "GET", "/api/documents/?ordering=-id&page_size=1")
            zh_id = (listing or {}).get("results", [{}])[0].get("id")
        if zh_id:
            status, zh_doc = api(client, "GET", f"/api/documents/{zh_id}/")
            content = (zh_doc or {}).get("content") or ""
            flat = re.sub(r"\s+", "", content)
            found = MARKER_ZH in flat
            search_ok = False
            try:
                got = search(client, "归档")
                search_ok = any(d["id"] == zh_id for d in got.get("results", []))
                log(f"中文搜索 归档：count={got.get('count', 0)}，目标文档出现={search_ok}")
            except SystemExit as exc:
                log(f"中文搜索 归档 未成功：{exc}")
            log(f"中文 OCR 正文（{len(content)} 字）：{content[:200]}")
            log(f"中文唯一词 {MARKER_ZH} {'命中' if found else '未命中'}（仅记录，不作为失败）")
            zh_result = {
                "document_id": zh_id,
                "marker_found": found,
                "search_hit": search_ok,
                "content_excerpt": content[:400],
            }
        else:
            log("中文 OCR 未返回关联文档（仅记录）")

        # 8.5) 可调用动作（actions）：资源发现 → 搜索 → 建规则 → 导入 → 改元数据
        inbox = data / "inbox"
        inbox.mkdir(exist_ok=True)
        # 追加注释以改变校验和：Paperless 会拒绝重复文档，动作导入需要一份“新”文件
        base_pdf = (ROOT / "test-data" / "scan-01-marker.pdf").read_bytes()
        (inbox / "resource-001.pdf").write_bytes(base_pdf + b"\n% action import variant\n")

        def action(name: str, payload: dict):
            status, _, raw = client.request(
                "POST",
                f"/__paperless/actions/{name}",
                json.dumps(payload).encode(),
                {"Content-Type": "application/json", "X-CSRFToken": client.csrf, "Referer": "http://acde.local/"},
            )
            return status, (json.loads(raw) if raw else None)

        status, _, raw = client.request("GET", "/__paperless/actions/resources")
        resources = json.loads(raw).get("resources", [])
        if not any(r["resource_id"] == "resource-001.pdf" for r in resources):
            raise SystemExit("动作 resources 未发现收件箱文件")
        status, found = action("search_documents", {"query": MARKER})
        if status != 200 or found.get("count", 0) < 1:
            raise SystemExit(f"动作 search_documents 失败：{status} {found}")
        status, created = action("create_tag_rule", {"name": "动作规则", "match": "MEMO-9915", "algorithm": "any"})
        if status not in (200, 201):
            raise SystemExit(f"动作 create_tag_rule 失败：{status} {created}")
        status, preview = action("preview_tag_rule", {"match": RULE_WORD, "algorithm": "any"})
        preview_ids = [hit["id"] for hit in (preview or {}).get("hits", [])]
        if status != 200 or matched_id not in preview_ids or (preview or {}).get("mutated") is not False:
            raise SystemExit(f"动作 preview_tag_rule 失败：{status} {preview}")
        _, after_preview = api(client, "GET", f"/api/documents/{matched_id}/")
        if after_preview["tags"] != matched_doc["tags"]:
            raise SystemExit("规则预演修改了文档标签")
        status, preview_miss = action("preview_tag_rule", {"match": NOMATCH_WORD, "algorithm": "any"})
        preview_miss_ids = [hit["id"] for hit in (preview_miss or {}).get("hits", [])]
        if status != 200 or matched_id in preview_miss_ids or miss_id not in preview_miss_ids:
            raise SystemExit(f"动作 preview_tag_rule 只读命中范围不正确：{status} {preview_miss}")
        log(f"规则预演：{RULE_WORD} 命中 {preview_ids}，{NOMATCH_WORD} 命中 {preview_miss_ids}，未修改标签 ✓")
        status, imported = action("import_scanned_document", {"resource_id": "resource-001.pdf"})
        if status not in (200, 201) or not imported.get("accepted"):
            raise SystemExit(f"动作 import_scanned_document 失败：{status} {imported}")
        wait_task(client, imported["task_id"], label="action-import")
        status, patched = action("set_document_metadata", {"document_id": doc_id, "tags": [tag["id"], rule_tag["id"]]})
        if status != 200:
            raise SystemExit(f"动作 set_document_metadata 失败：{status} {patched}")
        log("actions：resources/search/rule/import/metadata 均可调用 ✓")

        results = {
            "document_id": doc_id,
            "matched_document_id": matched_id,
            "nomatch_document_id": miss_id,
            "chinese_ocr": zh_result,
            "timings": timings,
        }

        # 9) 重启保持：停后端，用同一数据目录再启动，搜索与元数据仍在
        backend.terminate()
        backend.wait(timeout=60)
        backend = subprocess.Popen(
            [bun, "--preload", str(pkg / "backend" / "acde-listen.js"), str(pkg / "backend" / "server.js")],
            cwd=str(data),
            env=env,
            stdout=backend_log,
            stderr=subprocess.STDOUT,
        )
        wait_ready(sock, timeout=900)
        client = Client(sock)
        client.request("GET", "/accounts/login/")
        status, headers, body = form(
            client,
            "/accounts/login/",
            {"login": "admin", "password": password, "csrfmiddlewaretoken": client.csrf, "next": "/dashboard"},
        )
        if status not in (302, 303):
            raise SystemExit("重启后登录失败")
        after = search(client, MARKER)
        if after.get("count", 0) < 1:
            raise SystemExit("重启后搜索不到文档")
        _, detail = api(client, "GET", f"/api/documents/{doc_id}/")
        if tag["id"] not in detail["tags"] or detail["correspondent"] != corr["id"]:
            raise SystemExit("重启后元数据丢失")
        log("重启后搜索与元数据保持 ✓")

        print("E2E_RESULT " + json.dumps(results, ensure_ascii=False))
        return 0
    finally:
        try:
            backend.terminate()
            backend.wait(timeout=60)
        except Exception:
            backend.kill()
        backend_log.close()
        dump_logs(data)
        if not args.keep:
            shutil.rmtree(data, ignore_errors=True)
            shutil.rmtree(sockdir, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
