#!/usr/bin/env python3
"""fishauto协议端实例运维命令（给 stop.bat / doctor.bat / 排障用）。

  python app/anchor_cli.py stop-all
  python app/anchor_cli.py status
  python app/anchor_cli.py doctor
  python app/anchor_cli.py force-qr <uin>
"""
from __future__ import annotations

import json
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app import anchor  # noqa: E402


def entries() -> list[dict]:
    try:
        data = json.loads((ROOT / "config" / "standalone.json").read_text(encoding="utf-8-sig"))
        return [e for e in (data.get("onebot") or []) if isinstance(e, dict)]
    except Exception:  # noqa: BLE001
        return []


def cmd_stop_all() -> int:
    homes = [p for p in anchor.HOMES_DIR.iterdir() if (p / "config.json").is_file()] \
        if anchor.HOMES_DIR.is_dir() else []
    if not homes:
        print("  · 没有已安装的fishauto协议端实例")
        return 0
    bad = 0
    for home in homes:
        try:
            anchor.stop(home.name)
            print(f"  ✓ {home.name} 已停")
        except Exception as exc:  # noqa: BLE001
            bad += 1
            print(f"  ✗ {home.name}: {exc}")
    return 1 if bad else 0


def cmd_status() -> int:
    for e in entries():
        uin = str(e.get("uin"))
        if str(e.get("protocol") or "external") != "anchor":
            print(f"  {uin}: external（外置）")
            continue
        port = int(e.get("anchor_http_port") or 3000)
        st = anchor.login_state(uin, port)
        print(f"  {uin}: {st.get('state')} · http {port} · "
              f"{'运行中' if st.get('signals', {}).get('running') else '未运行'}")
    return 0


def cmd_doctor() -> int:
    ok, why = anchor.runtime_ok()
    print(("  ✓ " if ok else "  ✗ ") + ("fishauto协议端运行时齐全" if ok else why))
    app = anchor.detect_qq()
    if app:
        print(f"  ✓ QQ：{app}（{anchor.qq_version(app)}）")
    else:
        print("  ✗ 没找到 QQ 的 resources.app（需要官方 QQ NT）")
    print(f"  · 实例目录：{anchor.HOMES_DIR}")
    if anchor.HOMES_DIR.is_dir():
        for home in sorted(anchor.HOMES_DIR.iterdir()):
            cfg_p = home / "config.json"
            if not cfg_p.is_file():
                continue
            cfg = anchor.read_config(home.name)
            print(f"    - {home.name}: http {cfg.get('httpPort')} ws {cfg.get('wsPort')} "
                  f"{'运行中' if anchor.running(home.name) else '未运行'} "
                  f"{'有密码' if cfg.get('passwordMd5') else '扫码登录'}")
    try:
        ver = json.loads((ROOT / "anchor-runtime" / "anchor" / "version.json")
                         .read_text(encoding="utf-8")).get("version")
        print(f"  · fishauto协议端本体版本：{ver}")
    except Exception:  # noqa: BLE001
        pass
    print(f"  · 时间：{time.strftime('%Y-%m-%d %H:%M:%S')}")
    return 0 if ok and app else 1


def cmd_force_qr(uin: str) -> int:
    anchor.set_uin(uin, "")
    anchor.restart(uin)
    print(f"  ✓ {uin} 已清空 uin 并重启，二维码在 {anchor.home_dir(uin) / '扫码.png'}")
    return 0


def main() -> int:
    args = sys.argv[1:]
    if not args:
        print(__doc__)
        return 2
    cmd = args[0]
    if cmd == "stop-all":
        return cmd_stop_all()
    if cmd == "status":
        return cmd_status()
    if cmd == "doctor":
        return cmd_doctor()
    if cmd == "force-qr" and len(args) >= 2:
        return cmd_force_qr(args[1])
    print(__doc__)
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
