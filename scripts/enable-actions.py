#!/usr/bin/env python3
"""把 actions.config.json 合并进 acde.config.jsonc（仅在 acdev 支持 actions 后运行）。

新版 acdev 发布前，0.1.3 的配置 schema 没有 actions 字段且
additionalProperties=false，直接写会构建失败。因此声明单独保存，
等官方发布后用本脚本合并，并自动跑 acdev check 验证；失败会回滚。
"""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CONFIG = ROOT / "acde.config.jsonc"
ACTIONS = ROOT / "actions.config.json"


def main() -> int:
    actions = json.loads(ACTIONS.read_text(encoding="utf-8"))
    text = CONFIG.read_text(encoding="utf-8")
    if '"actions"' in text:
        print("acde.config.jsonc 已经包含 actions，无需合并")
        return 0
    brace = text.find("{")
    if brace < 0:
        print("acde.config.jsonc 缺少根对象", file=sys.stderr)
        return 1
    block = "\n  \"actions\": " + json.dumps(actions, ensure_ascii=False, indent=2) + ",\n"
    merged = text[: brace + 1] + block + text[brace + 1 :]
    backup = CONFIG.with_suffix(".jsonc.bak")
    shutil.copy2(CONFIG, backup)
    CONFIG.write_text(merged, encoding="utf-8")
    print("已写入 actions 声明，运行 acdev check …")
    result = subprocess.run(
        ["acdev", "check", "--platform", "linux"],
        cwd=str(ROOT),
        text=True,
        capture_output=True,
    )
    sys.stdout.write(result.stdout)
    sys.stderr.write(result.stderr)
    if result.returncode != 0:
        shutil.copy2(backup, CONFIG)
        backup.unlink()
        print("acdev check 未通过，已回滚 acde.config.jsonc（当前 acdev 可能还不支持 actions）", file=sys.stderr)
        return 1
    backup.unlink()
    print("actions 已启用并通过 acdev check")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
