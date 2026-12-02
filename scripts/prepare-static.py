#!/usr/bin/env python3
"""把 Paperless 前端的 ES 模块从运行时复制到 public/static/frontend。

Dopame OS 的窗口引擎只允许执行应用包内的本地 ES 模块：
从 http(s) 地址加载的 module script 会报
"libacde: module ... is not a local file"。
Paperless 的 Angular 前端由 Django 以 /static/frontend/<locale>/main.js
提供，这些路径在打包后由运行时直接命中应用包内的文件，
因此需要在构建前把前端文件放进 public/。

优先从 .cache/runtime/rootfs 复制；缓存只有 rootfs.tar.gz 时
直接从压缩包中取出对应目录。
"""

from __future__ import annotations

import shutil
import sys
import tarfile
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / ".cache" / "runtime" / "rootfs" / "usr" / "src" / "paperless" / "static" / "frontend"
TAR = ROOT / "public" / "runtime" / "rootfs.tar.gz"
DST = ROOT / "public" / "static" / "frontend"
PREFIX = "usr/src/paperless/static/frontend"
LOCALES = ("en-US", "zh-CN")


def copy_from_dir(locale: str) -> None:
    src = SRC / locale
    dst = DST / locale
    if dst.exists():
        shutil.rmtree(dst)
    shutil.copytree(src, dst)


def copy_from_tar(locale: str) -> None:
    prefix = f"{PREFIX}/{locale}/"
    with tempfile.TemporaryDirectory() as tmp:
        with tarfile.open(TAR, "r:gz") as tf:
            members = [m for m in tf.getmembers() if m.name.startswith(prefix)]
            if not members:
                raise FileNotFoundError(f"{TAR} 中没有 {prefix}")
            tf.extractall(tmp, members=members, filter="data")
        src = Path(tmp) / prefix
        dst = DST / locale
        if dst.exists():
            shutil.rmtree(dst)
        shutil.copytree(src, dst)


def main() -> int:
    DST.mkdir(parents=True, exist_ok=True)
    for locale in LOCALES:
        if (SRC / locale).is_dir():
            copy_from_dir(locale)
        elif TAR.is_file():
            copy_from_tar(locale)
        else:
            print(f"缺少前端来源：{SRC / locale} 或 {TAR}", file=sys.stderr)
            return 1
        print(f"已准备前端模块：{locale}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
