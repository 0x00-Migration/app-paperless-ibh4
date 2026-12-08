#!/usr/bin/env python3
"""构建 Paperless-ngx 的 linux/amd64 运行时（必须在 Linux x86_64 上运行）。

流程：
1. 按 digest 从 GHCR 拉取 paperless-ngx 官方镜像（amd64）的所有层；
2. 解包成 rootfs（处理 OCI whiteout、符号链接与硬链接）；
3. 装入与 rootfs 同一 Debian 版本（trixie）的 Redis 包（钉死版本与 SHA-256），保证 glibc 一致；
4. 用 file(1) 断言关键程序的架构与语言包；
5. 确定性打包为 public/runtime/rootfs.tar.gz（保留可执行位）。

只依赖 Python 标准库 + gcc/make/tar/file。
"""

from __future__ import annotations

import gzip
import hashlib
import json
import os
import platform
import shutil
import stat
import subprocess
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

REDIS_VERSION = "8.0.2"
# 镜像 rootfs 是 Debian 13（trixie, glibc 2.41）。在构建机上编译的 redis 会链接构建机的 glibc，
# 构建机 glibc 比 2.41 新时（如 2.43/2.44）在 rootfs 里启动不了；所以直接用 trixie 自己的包。
# redis-server 在 Debian 里是指向 redis-check-rdb 的链接（同一个程序按 argv[0] 选模式），在 redis-tools 包里。
DEBIAN_MIRRORS = (
    "https://deb.debian.org/debian",
    "https://snapshot.debian.org/archive/debian/20261208T000000Z",
)
REDIS_DEBS = (  # (pool 路径, SHA-256, 要装进 rootfs 的文件)
    ("pool/main/r/redis/redis-tools_8.0.2-3+deb13u3_amd64.deb",
     "ca91969383b5e9ea7f278dde513e2bc444914961e19e7d94cda7745a95f6686a",
     {"usr/bin/redis-check-rdb": "usr/bin/redis-server"}),
    ("pool/main/j/jemalloc/libjemalloc2_5.3.0-3_amd64.deb",
     "e7d64919e620e8ea46960104efe1e9c977d751e5b610a5d89b0b51aeae9530d7",
     {"usr/lib/x86_64-linux-gnu/libjemalloc.so.2": "usr/lib/x86_64-linux-gnu/libjemalloc.so.2"}),
    ("pool/main/libl/liblzf/liblzf1_3.6-4+b3_amd64.deb",
     "1f7677f1098f9f643806d64a2ed54d14bcd5954e71b63c2aa1e9bb7bcd84d783",
     {"usr/lib/x86_64-linux-gnu/liblzf.so.1.5": "usr/lib/x86_64-linux-gnu/liblzf.so.1"}),
)

# 中文 OCR 语言包：上游镜像只带 eng/deu/fra/spa/ita/osd，额外补 chi_sim。
# 固定 tessdata_fast 的 commit 与文件 SHA-256，保证离线安装后中文 OCR 可复现。
CHI_SIM_COMMIT = "87416418657359cb625c412a48b6e1d6d41c29bd"
CHI_SIM_URL = (
    f"https://cdn.jsdelivr.net/gh/tesseract-ocr/tessdata_fast@{CHI_SIM_COMMIT}/chi_sim.traineddata"
)
CHI_SIM_SHA256 = "a5fcb6f0db1e1d6d8522f39db4e848f05984669172e584e8d76b6b3141e1f730"

ROOT = Path(__file__).resolve().parent.parent
CACHE = ROOT / ".cache" / "runtime"
BLOBS = CACHE / "blobs"
ROOTFS = CACHE / "rootfs"
OUT = ROOT / "public" / "runtime"


def log(msg: str) -> None:
    print(f"[runtime] {msg}", flush=True)


def http(url: str, headers: dict[str, str] | None = None) -> urllib.request.addinfourl:
    merged = {"User-Agent": "paperless-runtime/1.0 (+https://github.com/0x00-Migration)"}
    merged.update(headers or {})
    req = urllib.request.Request(url, headers=merged)
    return urllib.request.urlopen(req, timeout=300)


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return "sha256:" + h.hexdigest()


def ghcr_token() -> str:
    with http(f"{GHCR}/token?scope=repository:{IMAGE_REPO}:pull&service=ghcr.io") as r:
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


def _target(root: Path, name: str) -> Path | None:
    """把归档内路径映射到 rootfs 内，只做词法归一化（镜像里有符号链接环）。"""
    name = name.lstrip("./")
    if not name or name == ".":
        return None
    base = os.path.abspath(root)
    p = os.path.normpath(os.path.join(base, name))
    if p != base and not p.startswith(base + os.sep):
        raise SystemExit(f"非法的归档路径：{name}")
    return Path(p)


def rm_path(p: Path) -> None:
    try:
        st = p.lstat()
    except FileNotFoundError:
        return
    if stat.S_ISDIR(st.st_mode):
        shutil.rmtree(p, ignore_errors=True)
    else:
        p.unlink(missing_ok=True)


def extract_layer(blob: Path, root: Path) -> None:
    with tarfile.open(blob, "r:*") as tar:
        members = tar.getmembers()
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
            elif m.issym():
                dest.parent.mkdir(parents=True, exist_ok=True)
                rm_path(dest)
                try:
                    os.symlink(m.linkname, dest)
                except FileExistsError:
                    pass
            elif m.islnk():
                dest.parent.mkdir(parents=True, exist_ok=True)
                rm_path(dest)
                try:
                    os.link(_target(root, m.linkname), dest)
                except (FileNotFoundError, FileExistsError):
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
    log(f"已解包 {blob.name[:23]}")


# ---- Redis：固定源码编译 --------------------------------------------------

def deb_data(deb: Path) -> tarfile.TarFile:
    """.deb 是 ar 归档：返回其中 data.tar.xz 的 TarFile。"""
    import io
    raw = deb.read_bytes()
    if not raw.startswith(b"!<arch>\n"):
        raise SystemExit(f"{deb.name} 不是 .deb")
    pos = 8
    while pos + 60 <= len(raw):
        name = raw[pos:pos + 16].decode().strip().rstrip("/")
        size = int(raw[pos + 48:pos + 58].decode().strip())
        body = raw[pos + 60:pos + 60 + size]
        if name == "data.tar.xz":
            return tarfile.open(fileobj=io.BytesIO(body), mode="r:xz")
        pos += 60 + size + (size & 1)
    raise SystemExit(f"{deb.name} 里没有 data.tar.xz")


def build_redis(root: Path) -> dict:
    for pool, digest, files in REDIS_DEBS:
        deb = CACHE / Path(pool).name
        if not deb.exists() or sha256(deb) != f"sha256:{digest}":
            log(f"下载 {deb.name} …")
            for mirror in DEBIAN_MIRRORS:
                try:
                    with http(f"{mirror}/{pool.replace('+', '%2B')}") as r, open(deb, "wb") as f:
                        shutil.copyfileobj(r, f, 1 << 20)
                except OSError as e:
                    log(f"{mirror}: {e}")
                    continue
                if sha256(deb) == f"sha256:{digest}":
                    break
            else:
                deb.unlink(missing_ok=True)
                raise SystemExit(f"{deb.name} 下载或校验失败")
        with deb_data(deb) as tar:
            for src, dst in files.items():
                member = tar.getmember(f"./{src}")
                dest = root / dst
                if dest.exists() or dest.is_symlink():
                    rm_path(dest)
                dest.parent.mkdir(parents=True, exist_ok=True)
                with tar.extractfile(member) as fin, open(dest, "wb") as fout:
                    shutil.copyfileobj(fin, fout)
                os.chmod(dest, 0o755 if dst.startswith("usr/bin/") else 0o644)
    # 不在构建机上运行它：它链接的是 rootfs 的 glibc 和 libjemalloc
    ver = f"Redis server v={REDIS_VERSION} (Debian 8.0.2-3+deb13u3)"
    log(f"redis: {ver}")
    return {"version": ver, "debs": [{"pool": p, "sha256": d} for p, d, _ in REDIS_DEBS]}


# ---- ASGI 服务器：uvicorn（纯 Python，单进程，避免 granian 的 worker 再 exec） ----

ASGI_PACKAGES = {
    "uvicorn": "0.35.0",
    "h11": "0.16.0",
    "click": "8.2.1",
    "websockets": "15.0.1",
}


def install_asgi_server(root: Path) -> dict:
    import io
    import zipfile

    sites = list(root.glob("usr/local/lib/python3.*/site-packages"))
    if not sites:
        raise SystemExit("找不到 site-packages")
    site = sites[0]
    wheels_dir = CACHE / "wheels"
    wheels_dir.mkdir(parents=True, exist_ok=True)
    installed = {}
    for pkg, ver in ASGI_PACKAGES.items():
        meta = json.load(http(f"https://pypi.org/pypi/{pkg}/{ver}/json"))
        files = meta["urls"]
        wheel = next((f for f in files if f["filename"].endswith("-py3-none-any.whl")), None)
        if wheel is None:
            wheel = next((f for f in files if f["filename"].endswith(".whl")), None)
        if wheel is None:
            raise SystemExit(f"{pkg} {ver} 没有 wheel")
        dest = wheels_dir / wheel["filename"]
        if not dest.exists() or sha256(dest) != f"sha256:{wheel['digests']['sha256']}":
            log(f"下载 {pkg} {ver} …")
            with http(wheel["url"]) as r, open(dest, "wb") as f:
                shutil.copyfileobj(r, f, 1 << 20)
            if sha256(dest) != f"sha256:{wheel['digests']['sha256']}":
                dest.unlink(missing_ok=True)
                raise SystemExit(f"{pkg} wheel 校验失败")
        with zipfile.ZipFile(dest) as zf:
            zf.extractall(site)
        installed[pkg] = ver
    log(f"ASGI: uvicorn {installed.get('uvicorn')}")
    return installed


def install_chi_sim(root: Path) -> dict:
    """把 chi_sim.traineddata 放进镜像的 tessdata 目录。"""
    dirs = sorted(root.glob("usr/share/tesseract-ocr/*/tessdata"))
    plain = root / "usr/share/tessdata"
    if plain.is_dir():
        dirs.append(plain)
    if not dirs:
        raise SystemExit("找不到 tessdata 目录，无法安装 chi_sim")
    cached = CACHE / "wheels" / "chi_sim.traineddata"
    cached.parent.mkdir(parents=True, exist_ok=True)
    if not cached.exists() or sha256(cached) != f"sha256:{CHI_SIM_SHA256}":
        log("下载 chi_sim 语言包 …")
        with http(CHI_SIM_URL) as r, open(cached, "wb") as f:
            shutil.copyfileobj(r, f, 1 << 20)
        if sha256(cached) != f"sha256:{CHI_SIM_SHA256}":
            cached.unlink(missing_ok=True)
            raise SystemExit("chi_sim 语言包校验失败")
    for tessdata in dirs:
        dest = tessdata / "chi_sim.traineddata"
        shutil.copyfile(cached, dest)
        os.chmod(dest, 0o644)
    log(f"语言包：chi_sim → {dirs[0]}")
    return {"chi_sim": {"sha256": CHI_SIM_SHA256, "commit": CHI_SIM_COMMIT}}


# ---- 校验与打包 -----------------------------------------------------------

def sanitize_static(root: Path) -> int:
    """静态目录里的符号链接可能指向镜像内的绝对路径（如 /usr/src/...），
    在重定位后的 rootfs 里会悬空，导致 whitenoise 扫描时 FileNotFoundError。
    这里把文件链接实体化成副本、目录链接改成相对链接，悬空链接直接删除。
    """
    static_dir = root / "usr/src/paperless/static"
    if not static_dir.exists():
        return 0
    fixed = 0
    for dirpath, dirnames, filenames in os.walk(static_dir, topdown=False):
        for name in dirnames + filenames:
            p = Path(dirpath) / name
            if not p.is_symlink():
                continue
            target = os.readlink(p)
            if target.startswith("/"):
                cand = root / target.lstrip("/")
            else:
                cand = Path(os.path.normpath(os.path.join(dirpath, target)))
            if not cand.exists():
                p.unlink(missing_ok=True)
                fixed += 1
                continue
            if cand.is_dir():
                rel = os.path.relpath(cand, p.parent)
                p.unlink()
                os.symlink(rel, p)
            else:
                tmp = p.with_name(p.name + ".materialize")
                shutil.copy2(cand, tmp)
                p.unlink()
                tmp.rename(p)
            fixed += 1
    if fixed:
        log(f"静态目录链接处理：{fixed} 个")
    return fixed


def verify_arch(root: Path) -> None:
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
        # -L：跟随符号链接（镜像里 redis-server 等可能是指向真实二进制的链接）
        out = subprocess.run(["file", "-L", "-b", str(p)], capture_output=True, text=True).stdout.strip()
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
    chi = list(root.glob("usr/share/tesseract-ocr/*/tessdata/chi_sim.traineddata"))
    if not chi:
        bad.append("tessdata/chi_sim.traineddata")
        log("FAIL 缺少中文 OCR 语言包")
    else:
        log(f"ok   语言包 {chi[0].relative_to(root)}")
    if bad:
        raise SystemExit("运行时检查失败：" + ", ".join(bad))


def pack(root: Path, out: Path) -> None:
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_suffix(".tar.gz.part")
    log("打包 rootfs.tar.gz（数分钟）…")
    with open(tmp, "wb") as raw, gzip.GzipFile(fileobj=raw, mode="wb", compresslevel=6, mtime=0) as gz:
        with tarfile.open(fileobj=gz, mode="w", format=tarfile.PAX_FORMAT) as tar:
            for dirpath, dirnames, filenames in os.walk(root):
                rel_dir = os.path.relpath(dirpath, root)
                if rel_dir == ".":
                    rel_dir = ""
                # 指向目录的符号链接（如 /lib64、/usr/lib64）不会进入遍历，必须单独打包
                dir_links = sorted(d for d in dirnames if os.path.islink(os.path.join(dirpath, d)))
                dirnames[:] = sorted(d for d in dirnames if d not in dir_links)
                names = [os.path.join(rel_dir, d) if rel_dir else d for d in dir_links]
                names += [os.path.join(rel_dir, n) if rel_dir else n for n in sorted(filenames)]
                if rel_dir:
                    names.insert(0, rel_dir)
                for name in names:
                    full = root / name
                    info = tar.gettarinfo(str(full), arcname=name)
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


def main() -> None:
    if platform.system() != "Linux" or platform.machine() not in ("x86_64", "AMD64"):
        raise SystemExit(
            f"必须在 linux/x86_64 上构建运行时（当前 {platform.system()}/{platform.machine()}）；"
            "请用 CI 或 Linux 机器/容器运行。"
        )
    if ROOTFS.exists():
        shutil.rmtree(ROOTFS)
    ROOTFS.mkdir(parents=True)

    token = ghcr_token()
    manifest = fetch_json(
        f"/v2/{IMAGE_REPO}/manifests/{AMD64_MANIFEST}", token, "application/vnd.oci.image.manifest.v1+json"
    )
    layers = manifest["layers"]
    log(f"镜像 {IMAGE_TAG} amd64：{len(layers)} 层")
    for layer in layers:
        extract_layer(download_blob(layer["digest"], token), ROOTFS)

    redis_info = build_redis(ROOTFS)
    asgi_info = install_asgi_server(ROOTFS)
    tess_info = install_chi_sim(ROOTFS)
    sanitize_static(ROOTFS)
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
        "asgi": asgi_info,
        "tessdata": tess_info,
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
