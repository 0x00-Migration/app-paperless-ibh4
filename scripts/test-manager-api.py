#!/usr/bin/env python3
"""总管工作台 / actions 后端接口的端到端测试（linux/amd64 安装包）。

启动打包后的 Bun 后端，等待就绪，然后通过应用自身的 manager 接口完成：
预检 -> 按路径导入 -> 搜索 -> 元数据 -> 规则创建/预演/回填 -> 元数据预设 -> 标签健康。
不依赖浏览器会话，也不依赖管理员密码。
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import socket
import subprocess
import sys
import time
import urllib.parse
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PKG = ROOT / ".acde"
TEST_DATA = ROOT / "test-data"


class UnixHTTPConnection(__import__("http.client").client.HTTPConnection):
    def __init__(self, sock_path: str, timeout: float = 300):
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

    def json(self, method: str, path: str, payload: dict | None = None) -> tuple[int, dict]:
        import http.client

        body = None
        headers = {"Host": "acde.local", "Accept": "application/json"}
        if payload is not None:
            body = json.dumps(payload).encode()
            headers["Content-Type"] = "application/json"
        conn = UnixHTTPConnection(self.sock)
        conn.request(method, path, body=body, headers=headers)
        resp = conn.getresponse()
        data = resp.read()
        conn.close()
        try:
            parsed = json.loads(data)
        except Exception:
            parsed = {"raw": data.decode("utf-8", "replace")}
        return resp.status, parsed


def wait_ready(sock: str, timeout: float = 1800) -> None:
    started = time.time()
    last = ""
    while time.time() - started < timeout:
        try:
            status, info = Client(sock).json("GET", "/__paperless/status")
            if status == 200:
                last = f"{info.get('phase')}: {info.get('message')}"
                if info.get("phase") == "ready":
                    return
                if info.get("phase") in ("error", "degraded"):
                    raise SystemExit(f"后端启动失败：{info.get('error') or info.get('message')}")
        except (FileNotFoundError, ConnectionRefusedError, socket.error):
            pass
        time.sleep(1)
    raise SystemExit(f"等待后端就绪超时（{last}）")


def check(condition: bool, message: str) -> None:
    if not condition:
        raise SystemExit("FAIL: " + message)
    print("PASS: " + message)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--data", default="/tmp/paperless-manager-test")
    parser.add_argument("--keep", action="store_true")
    parser.add_argument("--bun", default=os.environ.get("BUN", "/usr/local/bin/bun"))
    args = parser.parse_args()

    data = Path(args.data)
    if data.exists():
        shutil.rmtree(data)
    data.mkdir(parents=True)
    sockdir = Path("/tmp") / f"paperless-manager-{os.getpid()}"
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
    log_path = data / "backend.log"
    backend_log = open(log_path, "wb")
    backend = subprocess.Popen(
        [args.bun, "--preload", str(PKG / "backend" / "acde-listen.js"), str(PKG / "backend" / "server.js")],
        cwd=str(data),
        env=env,
        stdout=backend_log,
        stderr=subprocess.STDOUT,
    )
    client = Client(sock)
    try:
        t0 = time.time()
        wait_ready(sock)
        print(f"后端就绪，用时 {time.time() - t0:.1f} 秒")

        scan = str(TEST_DATA / "scan-001.pdf")
        status, pre = client.json("POST", "/__paperless/manager/preflight", {"path": scan})
        check(status == 200, f"预检返回 200（{status}）")
        check(pre.get("hasTextLayer") is False, "scan-001.pdf 无文字层")
        check(pre.get("pages") == 1, f"页数为 1（{pre.get('pages')}）")

        status, imported = client.json(
            "POST",
            "/__paperless/manager/import",
            {
                "path": scan,
                "title": "manager-scan-001.pdf",
                "tags": ["总管导入"],
                "correspondent": "总管通讯方",
                "documentType": "总管类型",
                "wait": True,
            },
        )
        check(status == 200, f"导入返回 200（{status}）")
        check(imported.get("status") == "success", f"OCR 任务成功（{imported.get('status')}）")
        doc = imported.get("document") or {}
        doc_id = doc.get("id")
        check(bool(doc_id), f"返回文档 ID（{doc_id}）")
        check("总管导入" in (doc.get("tags") or []), "导入时写入标签")

        status, found = client.json("POST", "/__paperless/manager/search", {"query": "LANTERN", "limit": 5})
        check(status == 200 and found.get("count", 0) >= 1, "搜索 LANTERN 命中")
        hit_ids = [d.get("id") for d in found.get("documents", [])]
        check(doc_id in hit_ids, "命中结果包含刚导入的文档")

        status, meta = client.json(
            "POST",
            "/__paperless/manager/metadata",
            {"documentId": doc_id, "tags": ["总管导入", "验收标签"], "correspondent": "验收通讯方", "documentType": "验收类型"},
        )
        check(status == 200, f"元数据更新返回 200（{status}）")
        updated = meta.get("document") or {}
        check("验收标签" in (updated.get("tags") or []), "标签更新生效")
        check(updated.get("correspondent") == "验收通讯方", "通讯方更新生效")
        check(updated.get("documentType") == "验收类型", "文档类型更新生效")

        status, rule = client.json(
            "POST",
            "/__paperless/manager/rule/create",
            {"tagName": "总管规则", "match": "LANTERN", "algorithm": 1, "isInsensitive": True},
        )
        check(status == 200 and (rule.get("tag") or {}).get("id"), "创建规则标签")

        status, preview = client.json(
            "POST",
            "/__paperless/manager/rule/preview",
            {"match": "LANTERN", "algorithm": 1, "isInsensitive": True, "limit": 20},
        )
        check(status == 200 and preview.get("hit_count", 0) >= 1, "规则预演命中")
        check(preview.get("mutated") is False, "预演只读")

        status, dry = client.json(
            "POST",
            "/__paperless/manager/rule/apply",
            {"tagName": "总管规则", "match": "LANTERN", "algorithm": 1, "dryRun": True},
        )
        check(status == 200 and dry.get("hit_count", 0) >= 1, "回填预演命中")

        status, applied = client.json(
            "POST",
            "/__paperless/manager/rule/apply",
            {"tagName": "总管规则", "match": "LANTERN", "algorithm": 1, "dryRun": False},
        )
        check(status == 200 and applied.get("hit_count", 0) >= 1, "回填执行")
        status, doc2 = client.json("GET", f"/__paperless/manager/document?id={doc_id}")
        check(status == 200 and "总管规则" in ((doc2.get("document") or {}).get("tags") or []), "回填后文档带有规则标签")

        status, saved = client.json(
            "POST",
            "/__paperless/manager/presets",
            {"name": "验收预设", "tags": ["预设标签"], "correspondent": "预设通讯方", "documentType": "预设类型"},
        )
        check(status == 200 and any(p.get("name") == "验收预设" for p in saved.get("presets", [])), "保存元数据预设")
        status, applied_preset = client.json(
            "POST",
            "/__paperless/manager/presets/apply",
            {"name": "验收预设", "documentIds": [doc_id]},
        )
        check(status == 200 and applied_preset.get("applied") == 1, "应用元数据预设")
        status, doc3 = client.json("GET", f"/__paperless/manager/document?id={doc_id}")
        doc3_data = doc3.get("document") or {}
        check("预设标签" in (doc3_data.get("tags") or []), "预设标签生效")
        check(doc3_data.get("correspondent") == "预设通讯方", "预设通讯方生效")

        status, health = client.json("GET", "/__paperless/manager/health")
        check(status == 200 and any(t.get("name") == "总管规则" for t in health.get("tags", [])), "标签健康报告包含规则标签")

        print("MANAGER_API_PASS")
        return 0
    finally:
        backend.terminate()
        try:
            backend.wait(timeout=20)
        except subprocess.TimeoutExpired:
            backend.kill()
        backend_log.close()
        shutil.rmtree(sockdir, ignore_errors=True)
        if not args.keep:
            shutil.rmtree(data, ignore_errors=True)
        else:
            print(f"保留数据目录：{data}")


if __name__ == "__main__":
    sys.exit(main())
