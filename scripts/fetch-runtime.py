#!/usr/bin/env python3
"""抓取固定版本的 Paperless-ngx linux/amd64 运行时。

流程：
1. 按 digest 从 GHCR 拉取 paperless-ngx 官方镜像（amd64）的所有层；
2. 解包成 rootfs（处理 OCI whiteout）；
3. 从 Debian trixie 仓库补齐 redis-server 及其依赖（镜像本身不含 Redis）；
4. 生成 public/runtime/rootfs.tar.gz（确定性打包，保留可执行位）。

只依赖 Python 标准库；zstd 压缩的 .deb 需要 `pip install zstandard`。
"""

from __future__ import annotations

import gzip
import hashlib
import json
import lzma
import os
import re
import shutil
import stat
import sys
import tarfile
import urllib.request
from pathlib import Path

# ---- 固定版本 -------------------------------------------------------------
IMAGE_REPO = "paperless-ngx/paperless-ngx"
IMAGE_TAG = "3.5.1"
# linux/amd64 镜像清单的 digest（钉死，保证可复现）
AMD64_MANIFEST = "sha256:f477d12a1ff8740d9a32bccc50814cd7740bf00d5e2694c294ae0334bb956539"
GHCR = "https://ghcr.io"
DEBIAN = "http://deb.debian.org/debian"
DEBIAN_SUITE = "trixie"

ROOT = Path(__file__).resolve().parent.parent
CACHE = ROOT / ".cache" / "runtime"
BLOBS = CACHE / "blobs"
ROOTFS = CACHE / "rootfs"
OUT = ROOT / "public" / "runtime"


def log(msg: str) -> None:
    print(f"[runtime] {msg}", flush=True)


def http(url: str, headers: dict[str, str] | None = None) -> urllib.request.addinfourl:
    req = urllib.request.Request(url, headers=headers or {})
    return urllib.request.urlopen(req, timeout=300)


def ghcr_token() -> str:
    url = f"{GHCR}/token?scope=repository:{IMAGE_REPO}:pull&service=ghcr.io"
    with http(url) as r:
        return json.load(r)["token"]


def fetch_json(path: str, token: str, accept: str) -> dict:
    with http(f"{GHCR}{path}", {"Authorization": f"Bearer {token}", "Accept": accept}) as r:
        return json.load(r)


def download_blob(digest: str, token: str, attempts: int = 12) -> Path:
    """带断点续传的下载：网络中断后从 .part 继续，最后校验 sha256。"""
    import time

    BLOBS.mkdir(parents=True, exist_ok=True)
    dest = BLOBS / digest.replace(":", "_")
    if dest.exists() and dest.stat().st_size > 0 and sha256(dest) == digest:
        return dest
    tmp = dest.with_suffix(".part")
    for attempt in range(1, attempts + 1):
        have = tmp.stat().st_size if tmp.exists() else 0
        headers = {"Authorization": f"Bearer {token}"}
        if have:
            headers["Range"] = f"bytes={have}-"
        try:
            log(f"下载 {digest[:19]} …（第 {attempt} 次，已有 {have // 1048576} MB）")
            with http(f"{GHCR}/v2/{IMAGE_REPO}/blobs/{digest}", headers) as r:
                partial = getattr(r, "status", 200) == 206
                if have and not partial:
                    have = 0
                with open(tmp, "ab" if have else "wb") as f:
                    shutil.copyfileobj(r, f, 1 << 20)
            if sha256(tmp) != digest:
                raise IOError("校验和不匹配")
            tmp.rename(dest)
            return dest
        except Exception as exc:
            log(f"下载中断：{exc}")
            if attempt == attempts:
                raise SystemExit(f"layer 下载失败：{digest}") from exc
            time.sleep(min(30, 3 * attempt))
    return dest


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return "sha256:" + h.hexdigest()


def _target(root: Path, name: str) -> Path | None:
    """把 tar 内路径映射到 rootfs 内，拒绝越界。

    只做词法归一化，不 resolve()：镜像里的时区库等存在符号链接环，
    跟随链接会抛 ELOOP。
    """
    name = name.lstrip("./")
    if not name or name == ".":
        return None
    base = os.path.abspath(root)
    p = os.path.normpath(os.path.join(base, name))
    if p != base and not p.startswith(base + os.sep):
        raise SystemExit(f"非法的归档路径：{name}")
    return Path(p)


def extract_layer(blob: Path, root: Path) -> None:
    """解包一层，处理 OCI whiteout。"""
    with tarfile.open(blob, "r:*") as tar:
        members = tar.getmembers()
        # 先处理 whiteout（删除），再解包常规文件
        for m in members:
            base = os.path.basename(m.name)
            if base == ".wh..wh..opq":
                d = _target(root, os.path.dirname(m.name))
                if d and d.is_dir():
                    for child in d.iterdir():
                        rm_path(child)
            elif base.startswith(".wh."):
                victim = _target(root, os.path.join(os.path.dirname(m.name), base[4:]))
                if victim:
                    rm_path(victim)
        for m in members:
            base = os.path.basename(m.name)
            if base.startswith(".wh."):
                continue
            dest = _target(root, m.name)
            if dest is None:
                continue
            if m.isdir():
                dest.mkdir(parents=True, exist_ok=True)
            elif m.issym() or m.islnk():
                dest.parent.mkdir(parents=True, exist_ok=True)
                rm_path(dest)
                try:
                    if m.issym():
                        os.symlink(m.linkname, dest)
                    else:
                        os.link(_target(root, m.linkname), dest)
                except FileExistsError:
                    pass
            elif m.isfile():
                dest.parent.mkdir(parents=True, exist_ok=True)
                rm_path(dest)
                src = tar.extractfile(m)
                if src is None:
                    continue
                with open(dest, "wb") as out:
                    shutil.copyfileobj(src, out, 1 << 20)
                os.chmod(dest, m.mode & 0o777)
            # 设备节点等直接跳过
    log(f"已解包 {blob.name[:23]}")


def rm_path(p: Path) -> None:
    try:
        st = p.lstat()
    except FileNotFoundError:
        return
    if stat.S_ISDIR(st.st_mode):
        shutil.rmtree(p, ignore_errors=True)
    else:
        p.unlink(missing_ok=True)


# ---- Debian 依赖补齐 ------------------------------------------------------

def installed_packages(root: Path) -> set[str]:
    status = root / "var/lib/dpkg/status"
    names: set[str] = set()
    if not status.exists():
        return names
    for block in status.read_text(errors="ignore").split("\n\n"):
        m = re.search(r"^Package:\s*(\S+)$", block, re.M)
        st = re.search(r"^Status:\s*(.+)$", block, re.M)
        if m and st and "installed" in st.group(1):
            names.add(m.group(1))
    return names


def debian_index() -> dict[str, dict[str, str]]:
    cache = CACHE / f"Packages-{DEBIAN_SUITE}-amd64.xz"
    if not cache.exists():
        log("下载 Debian Packages 索引 …")
        with http(f"{DEBIAN}/dists/{DEBIAN_SUITE}/main/binary-amd64/Packages.xz") as r, open(cache, "wb") as f:
            shutil.copyfileobj(r, f, 1 << 20)
    text = lzma.decompress(cache.read_bytes()).decode(errors="ignore")
    pkgs: dict[str, dict[str, str]] = {}
    for block in text.split("\n\n"):
        fields: dict[str, str] = {}
        key = None
        for line in block.splitlines():
            if line.startswith(" ") and key:
                fields[key] += " " + line.strip()
            elif ":" in line:
                key, _, val = line.partition(":")
                fields[key.strip()] = val.strip()
        if "Package" in fields and "Filename" in fields:
            pkgs[fields["Package"]] = fields
    return pkgs


def dep_names(fields: dict[str, str]) -> list[str]:
    out: list[str] = []
    for key in ("Pre-Depends", "Depends"):
        raw = fields.get(key, "")
        for item in raw.split(","):
            item = item.strip()
            if not item:
                continue
            # 只取第一个候选，去掉版本约束与架构限定
            name = item.split("|")[0].strip().split(" ")[0].split(":")[0]
            if name:
                out.append(name)
    return out


def extract_deb(path: Path, root: Path) -> list[str]:
    """解包 .deb（ar + data.tar.*），仅补齐缺失文件，返回写入的文件列表。"""
    data = path.read_bytes()
    if not data.startswith(b"!<arch>\n"):
        raise SystemExit(f"不是 ar 归档：{path}")
    pos = 8
    payload: bytes | None = None
    while pos + 60 <= len(data):
        header = data[pos : pos + 60]
        name = header[:16].decode(errors="ignore").strip().rstrip("/")
        size = int(header[48:58].decode(errors="ignore").strip())
        pos += 60
        chunk = data[pos : pos + size]
        pos += size + (size % 2)
        if name.startswith("data.tar"):
            payload = chunk
            break
    if payload is None:
        raise SystemExit(f"deb 内没有 data.tar：{path}")

    import io

    if payload[:4] == b"\x28\xb5\x2f\xfd":  # zstd
        try:
            import zstandard  # type: ignore
        except ImportError:
            raise SystemExit("需要 zstd 支持：pip install zstandard") from None
        raw = zstandard.ZstdDecompressor().decompress(payload, max_output_size=1 << 31)
        stream: io.BytesIO = io.BytesIO(raw)
    else:
        stream = io.BytesIO(payload)

    written: list[str] = []
    with tarfile.open(fileobj=stream, mode="r:*") as tar:
        members = tar.getmembers()
        # 普通文件
        for m in members:
            if not m.isfile():
                continue
            name = m.name.lstrip("./")
            if name in ("", ".", "./"):
                continue
            dest = root / name
            if dest.exists():
                continue  # 已安装的库不覆盖
            dest.parent.mkdir(parents=True, exist_ok=True)
            src = tar.extractfile(m)
            if src is None:
                continue
            with open(dest, "wb") as f:
                shutil.copyfileobj(src, f)
            os.chmod(dest, m.mode & 0o777)
            written.append(name)
        # 符号链接与硬链接（Redis 的 redis-server 就是硬链接，不能漏）
        for m in members:
            name = m.name.lstrip("./")
            if name in ("", ".", "./"):
                continue
            dest = root / name
            if dest.exists() or os.path.islink(dest):
                continue
            if m.issym():
                dest.parent.mkdir(parents=True, exist_ok=True)
                os.symlink(m.linkname, dest)
                written.append(name)
            elif m.islnk():
                src = root / m.linkname.lstrip("./")
                if not src.exists():
                    continue
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(src, dest)  # 用复制代替硬链接，避免跨设备/权限问题
                os.chmod(dest, m.mode & 0o777)
                written.append(name)
    return written


def add_redis(root: Path, pkgs: dict[str, dict[str, str]]) -> dict:
    installed = installed_packages(root)
    need: list[str] = []
    seen: set[str] = set()

    def walk(name: str) -> None:
        if name in seen or name in installed:
            return
        seen.add(name)
        fields = pkgs.get(name)
        if not fields:
            log(f"警告：Debian 索引里没有 {name}，跳过")
            return
        need.append(name)
        for dep in dep_names(fields):
            walk(dep)

    walk("redis-server")
    debdir = CACHE / "debs"
    debdir.mkdir(parents=True, exist_ok=True)
    files: list[str] = []
    for name in need:
        fields = pkgs[name]
        url = f"{DEBIAN}/{fields['Filename']}"
        dest = debdir / os.path.basename(fields["Filename"])
        if not dest.exists():
            log(f"下载 {name} {fields.get('Version', '')}")
            with http(url) as r, open(dest, "wb") as f:
                shutil.copyfileobj(r, f)
        files += extract_deb(dest, root)
    log(f"Redis 补齐包：{', '.join(need)}")
    return {"packages": need, "files": len(files)}


# ---- 打包 ----------------------------------------------------------------

def pack(root: Path, out: Path) -> None:
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_suffix(".tar.gz.part")
    log("打包 rootfs.tar.gz（数分钟）…")
    with open(tmp, "wb") as raw, gzip.GzipFile(fileobj=raw, mode="wb", compresslevel=6, mtime=0) as gz:
        with tarfile.open(fileobj=gz, mode="w", format=tarfile.PAX_FORMAT) as tar:
            for dirpath, dirnames, filenames in os.walk(root):
                dirnames.sort()
                filenames.sort()
                rel_dir = os.path.relpath(dirpath, root)
                if rel_dir == ".":
                    rel_dir = ""
                entries = [rel_dir + "/" if rel_dir else ""] if rel_dir else []
                for name in entries + [os.path.join(rel_dir, n) for n in filenames]:
                    if not name:
                        continue
                    full = root / name
                    arc = name.rstrip("/")
                    info = tar.gettarinfo(str(full), arcname=arc)
                    info.uid = info.gid = 0
                    info.uname = info.gname = "root"
                    info.mtime = 1700000000
                    if info.isreg():
                        with open(full, "rb") as f:
                            tar.addfile(info, f)
                    else:
                        tar.addfile(info)
    tmp.rename(out)
    log(f"打包完成：{out} ({out.stat().st_size / 1048576:.0f} MB)")


def verify_arch(root: Path) -> None:
    """用 file(1) 检查关键可执行文件确实是 x86_64 ELF，避免混入 arm64 产物。"""
    import subprocess

    keys = [
        ("usr/local/bin/python3.14", True),
        ("usr/bin/redis-server", True),
        ("usr/bin/gs", True),
        ("usr/bin/tesseract", True),
        ("usr/bin/unpaper", False),
        ("usr/bin/qpdf", False),
        ("usr/bin/pdftoppm", False),
    ]
    bad: list[str] = []
    for rel, required in keys:
        p = root / rel
        if not p.exists():
            if required:
                bad.append(rel)
                log(f"FAIL 缺少必需组件 {rel}")
            else:
                log(f"提示：缺少 {rel}")
            continue
        try:
            # -L：跟随符号链接（redis-server 是指向 redis-check-rdb 的链接）
            out = subprocess.run(["file", "-L", "-b", str(p)], capture_output=True, text=True).stdout.strip()
        except FileNotFoundError:
            log("没有 file(1)，跳过架构检查")
            return
        ok = "ELF 64-bit" in out and ("x86-64" in out or "x86_64" in out)
        log(f"{'ok  ' if ok else 'FAIL'} {rel}: {out}")
        if not ok:
            bad.append(rel)
    eng = list(root.glob("usr/share/tesseract-ocr/*/tessdata/eng.traineddata"))
    if not eng:
        bad.append("tessdata/eng.traineddata")
        log("FAIL 缺少英文 OCR 语言包")
    else:
        log(f"ok   语言包 {eng[0].relative_to(root)}")
    if bad:
        raise SystemExit("运行时检查失败：" + ", ".join(bad))


def main() -> None:
    if ROOTFS.exists():
        shutil.rmtree(ROOTFS)
    ROOTFS.mkdir(parents=True)
    token = ghcr_token()
    manifest = fetch_json(
        f"/v2/{IMAGE_REPO}/manifests/{AMD64_MANIFEST}", token, "application/vnd.oci.image.manifest.v1+json"
    )
    if manifest.get("mediaType") not in (
        "application/vnd.oci.image.manifest.v1+json",
        "application/vnd.docker.distribution.manifest.v2+json",
    ):
        raise SystemExit(f"意外的清单类型：{manifest.get('mediaType')}")
    layers = manifest["layers"]
    log(f"镜像 {IMAGE_TAG} amd64：{len(layers)} 层")
    for layer in layers:
        extract_layer(download_blob(layer["digest"], token), ROOTFS)

    try:
        pkgs = debian_index()
        redis_info = add_redis(ROOTFS, pkgs)
    except Exception as exc:  # 网络问题不阻断整体，但明确记录
        log(f"Redis 补齐失败：{exc}")
        redis_info = {"error": str(exc)}

    verify_arch(ROOTFS)

    py = ROOTFS / "usr/local/bin/python3.14"
    if not py.exists():
        cands = sorted((ROOTFS / "usr/local/bin").glob("python3.*"))
        if cands:
            py = cands[-1]
    info = {
        "image": f"ghcr.io/{IMAGE_REPO}:{IMAGE_TAG}",
        "manifest": AMD64_MANIFEST,
        "layers": [{"digest": l["digest"], "size": l["size"]} for l in layers],
        "python": str(py.relative_to(ROOTFS)) if py.exists() else None,
        "redis": redis_info,
        "rootfsBytes": sum(
            f.lstat().st_size for f in ROOTFS.rglob("*") if not f.is_symlink() and f.is_file()
        ),
    }
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / "manifest.json").write_text(json.dumps(info, indent=2) + "\n")
    pack(ROOTFS, OUT / "rootfs.tar.gz")
    log(f"完成：python={info['python']} rootfs={info['rootfsBytes'] / 1048576:.0f} MB")


if __name__ == "__main__":
    sys.exit(main())
