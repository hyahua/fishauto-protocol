"""fishauto协议端（Anchor）实例管理：一个 QQ 号 = 一个 ANCHOR_HOME = 一个 node 子进程。

这里只做「安装 / 写配置 / 起停 / 看状态 / 取二维码」，不碰钓鱼逻辑。
fishauto协议端本体在 <包根>/anchor-runtime/anchor/，node.exe 与 QQNT.dll 在 <包根>/anchor-runtime/，
每个实例的私有文件在 <包根>/anchor-homes/<uin>/。

关键约束（见 docs/fishauto协议端-嵌入式说明.md）：
  · node.exe 必须和 QQNT.dll 同目录 —— 所以统一用 anchor-runtime/node.exe 启动，
    不往每个 home 复制 80MB
  · 密码只写 passwordMd5（32 位小写 hex），明文不落盘、不进日志
  · login.qr 必须显式 true —— 否则密码触发短信/设备验证时不会出二维码
  · 判断在线不能只看 get_login_info（那是快照，被踢后仍返回旧号），
    要结合端口是否可请求、hub 是否连上、日志与二维码时间
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

from .logutil import logger

# 自重启后的主程序通常是 DETACHED_PROCESS（没有控制台）。此时任何
# tasklist/taskkill/node.exe 子进程默认都会弹一个 cmd 窗口；统一加
# CREATE_NO_WINDOW，避免看护循环每 15 秒闪一次黑框。
NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0

ROOT = Path(__file__).resolve().parents[1]
RUNTIME_DIR = ROOT / "anchor-runtime"
ANCHOR_SRC = RUNTIME_DIR / "anchor"
NODE_EXE = RUNTIME_DIR / "node.exe"
QQNT_DLL = RUNTIME_DIR / "QQNT.dll"
SETUP_MJS = RUNTIME_DIR / "setup.mjs"

HOMES_DIR = Path(os.environ.get("FISH_MEOW_ANCHOR_HOMES") or (ROOT / "anchor-homes"))

# 写进 home 的运行时文件（不复制 node.exe / QQNT.dll，统一用 RUNTIME_DIR 那份）
_COPY_DIRS = ("filters", "vendor", "plugins")
_SKIP_TOP = {"config.json", "config.example.json", "anchor.log", "anchor.log.1",
             "anchor.log.2", "anchor.log.3", "anchor.lock", "serve.pid", "crash-js.log",
             "扫码.png", "需要人工.txt", "beacon_report.log", "dl.json"}


def md5_hex(password: str) -> str:
    return hashlib.md5(str(password).encode("utf-8")).hexdigest()


def home_dir(uin: str) -> Path:
    return HOMES_DIR / str(uin)


def config_path(uin: str) -> Path:
    return home_dir(uin) / "config.json"


# ---------------------------------------------------------------- 运行时/QQ

def runtime_ok() -> tuple[bool, str]:
    missing = [str(p) for p in (NODE_EXE, QQNT_DLL, ANCHOR_SRC / "lib.cjs") if not p.exists()]
    if missing:
        return False, "缺少fishauto协议端运行时：" + "、".join(missing)
    return True, ""


def _app_from_root(root: Path) -> Path | None:
    for cand in (root / "resources" / "app", root):
        if (cand / "wrapper.node").is_file():
            return cand
    versions = root / "versions"
    if versions.is_dir():
        for v in sorted(versions.iterdir(), reverse=True):
            cand = v / "resources" / "app"
            if (cand / "wrapper.node").is_file():
                return cand
    return None


def detect_qq(explicit: str = "") -> Path | None:
    """找 QQ 的 resources/app。显式路径优先且不做兜底；没给才扫常见位置。"""
    if explicit:
        root = Path(explicit)
        return _app_from_root(root) if root.is_dir() else None
    roots: list[Path] = []
    local = os.environ.get("LOCALAPPDATA", "")
    for raw in (
        r"C:\Program Files\Tencent\QQNT",
        r"C:\Program Files (x86)\Tencent\QQNT",
        os.path.join(local, "Programs", "QQNT") if local else "",
        os.path.join(local, "Tencent", "QQNT") if local else "",
    ):
        if raw:
            roots.append(Path(raw))
    for root in roots:
        if root.is_dir():
            app = _app_from_root(root)
            if app:
                return app
    return None


def qq_version(app_dir: Path) -> str:
    try:
        return str(json.loads((app_dir / "package.json").read_text(encoding="utf-8-sig")).get("version") or "")
    except Exception:  # noqa: BLE001
        return ""


# ---------------------------------------------------------------- 配置

def read_config(uin: str) -> dict:
    try:
        return json.loads(config_path(uin).read_text(encoding="utf-8")) or {}
    except Exception:  # noqa: BLE001
        return {}


def _write_json(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    tmp.replace(path)


def write_config(
    uin: str,
    *,
    app_dir: str | Path,
    http_port: int,
    ws_port: int,
    hub_url: str,
    hub_token: str,
    login_mode: str = "qr",
    password_md5: str | None = None,
    qr_fallback: bool = True,
    data_path: str = "",
    host: str = "127.0.0.1",
    forward_groups: list[str] | None = None,
    image_groups: list[str] | None = None,
    game_bot_uin: str = "",
    sentence_map: str = "",
) -> dict:
    """写/合并 home/config.json。密码只以 md5 形式落盘。"""
    cfg = read_config(uin)
    if password_md5:
        if not re.fullmatch(r"[a-f0-9]{32}", password_md5):
            raise ValueError("password_md5 必须是 32 位小写 hex")
        cfg["passwordMd5"] = password_md5
        cfg.pop("password", None)          # 老写法一并清掉
    elif login_mode == "qr":
        cfg.pop("passwordMd5", None)
        cfg.pop("password", None)

    headers = {"Authorization": f"Bearer {hub_token}"} if hub_token else {}
    cfg.update({
        "uin": str(uin),
        "mode": "protocol",
        "appDir": str(app_dir),
        "httpPort": int(http_port),
        "wsPort": int(ws_port),
        "host": host,
        # 密码模式**不自动出二维码**：密码错了/超时就报错，不拿扫码兜底。
        # 需要验证（短信/新设备/风控）时日志里会给出链接，UI 显示并可手动切扫码。
        "login": {"qr": login_mode != "password"},
        "rateLimit": {"enabled": False, "perGroupPerMin": 60,
                      "hardPerGroupPerMin": 600, "alert": True},
        "contentGuard": {"mode": "off"},
        "reverseWs": {
            "enabled": True,
            "urls": [{"url": hub_url, "role": "Universal"}],
            "headers": headers,
            "reconnectMs": 5000,
        },
    })
    if data_path:
        cfg["dataPath"] = str(data_path)
    if forward_groups is not None:
        cfg["forwardGroups"] = [str(g) for g in forward_groups if str(g or "").strip()]
    if image_groups is not None:
        cfg["imageGroups"] = [str(g) for g in image_groups if str(g or "").strip()]
    if game_bot_uin:
        cfg["gameBotUin"] = str(game_bot_uin)
    cfg["commandAliases"] = _aliases(sentence_map)
    _write_json(config_path(uin), cfg)
    return cfg


def _aliases(raw):
    if not raw:
        return []
    from .commands import parse_sentence_map
    return list(parse_sentence_map(raw))


def refresh_groups(uin: str, group_a: str, group_b: str, bot: str, images: bool, sentence_map: str = "") -> None:
    """保留查询群的 OCR 图片，仅按需开启钓鱼群图片。"""
    cfg = read_config(uin)
    groups = list(dict.fromkeys(g for g in (group_a, group_b) if g))
    cfg["forwardGroups"] = groups
    cfg["imageGroups"] = groups if images else ([group_a] if group_a else [])
    cfg["gameBotUin"] = bot
    cfg["commandAliases"] = _aliases(sentence_map)
    _write_json(config_path(uin), cfg)


def set_uin(uin: str, value: str) -> None:
    cfg = read_config(uin)
    cfg["uin"] = str(value)
    _write_json(config_path(uin), cfg)


# ---------------------------------------------------------------- 安装

def _same_content(src: Path, dst: Path) -> bool:
    """按内容判断要不要覆盖 home 里的运行时文件。

    旧逻辑只比 mtime，但打包/解压后源文件和 home 文件都可能是 1980-01-01，
    补丁永远铺不进去。fishauto协议端的 JS/DLL 都不大，直接比 sha256 最稳。
    """
    try:
        if not dst.is_file():
            return False
        if src.stat().st_size != dst.stat().st_size:
            return False
        return hashlib.sha256(src.read_bytes()).digest() == hashlib.sha256(dst.read_bytes()).digest()
    except OSError:
        return False


def _install_one(uin: str, src: Path, dst: Path, *, force: bool = False) -> bool:
    """内容不同才复制；运行中的fishauto协议端可能占用文件，失败只告警不阻塞启动。"""
    if not force and _same_content(src, dst):
        return False
    try:
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src, dst)
        return True
    except OSError as exc:
        logger.warning(
            f"[anchor] {uin} 更新 {src.name} 失败（运行中的fishauto协议端可能占用）：{exc}"
        )
        return False


def install_home(uin: str, *, force: bool = False) -> dict:
    """把 anchor-runtime/anchor 里的运行时文件铺进 home（不覆盖 config.json）。"""
    ok, why = runtime_ok()
    if not ok:
        raise RuntimeError(why)
    home = home_dir(uin)
    home.mkdir(parents=True, exist_ok=True)
    copied = 0

    for src in ANCHOR_SRC.iterdir():
        if src.name in _SKIP_TOP or src.is_dir():
            continue
        if src.suffix.lower() not in (".cjs", ".mjs", ".js", ".json", ".sh"):
            continue
        dst = home / src.name
        if _install_one(uin, src, dst, force=force):
            copied += 1

    for sub in _COPY_DIRS:
        src_dir = ANCHOR_SRC / sub
        if not src_dir.is_dir():
            continue
        dst_dir = home / sub
        dst_dir.mkdir(parents=True, exist_ok=True)
        for src in src_dir.rglob("*"):
            if not src.is_file():
                continue
            rel = src.relative_to(src_dir)
            dst = dst_dir / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            if _install_one(uin, src, dst, force=force):
                copied += 1

    # QQNT.dll 是 wrapper.node 的垫片。node.exe 由 anchor-runtime 共用，
    # 但垫片每个 home 各放一份（47KB）——实测少了它在指定 cwd 下 dlopen 会报
    # "The specified module could not be found"。
    for extra in (QQNT_DLL, ANCHOR_SRC / "config.example.json"):
        if extra.is_file():
            dst = home / extra.name
            if _install_one(uin, extra, dst, force=force):
                copied += 1

    logger.info(f"[anchor] uin={uin} home 已铺：{home}（更新 {copied} 个文件）")
    return {"home": str(home), "copied": copied}


def remove_home(uin: str, *, purge: bool = False) -> dict:
    stop(uin)
    if purge:
        shutil.rmtree(home_dir(uin), ignore_errors=True)
    return {"home": str(home_dir(uin)), "purged": purge}


# ---------------------------------------------------------------- 进程

def _pid_alive(pid: int) -> bool:
    try:
        out = subprocess.run(
            ["tasklist", "/FI", f"PID eq {pid}", "/NH"],
            capture_output=True, text=True, encoding="utf-8", errors="replace",
            timeout=10, creationflags=NO_WINDOW,
        ).stdout
        return str(pid) in out
    except Exception:  # noqa: BLE001
        return False


def _read_pid(path: Path) -> int:
    try:
        return int(path.read_text(encoding="utf-8").strip())
    except Exception:  # noqa: BLE001
        return 0


def _kill_tree(pid: int, why: str = "") -> None:
    if pid <= 0:
        return
    try:
        subprocess.run(
            ["taskkill", "/PID", str(pid), "/T", "/F"],
            capture_output=True, timeout=15, creationflags=NO_WINDOW,
        )
        logger.warning(f"[anchor] 已强制结束进程树 pid={pid} {why}")
    except Exception as exc:  # noqa: BLE001
        logger.warning(f"[anchor] 结束 pid={pid} 失败: {exc}")


def start(uin: str, *, timeout: float = 25.0) -> dict:
    """新实例交给独立共享守护，已运行的旧版实例保持原状。"""
    ok, why = runtime_ok()
    if not ok:
        raise RuntimeError(why)
    home = home_dir(uin)
    if os.name == "nt":
        from . import anchor_guard
        uid = anchor_guard._check(uin)
        if anchor_guard.managed(HOMES_DIR, uid):
            return anchor_guard.request(HOMES_DIR, uid, True, timeout)
        if anchor_guard._alive_file(home / "serve.pid"):
            return {"started": True, "pid": _read_pid(home/"serve.pid"), "output": "legacy"}
        if (os.getenv("FISH_ANCHOR_GUARD", "shared") != "legacy"
                and not (home/"legacy-guard.flag").exists()):
            return anchor_guard.request(HOMES_DIR, uid, True, timeout)
    serve = home / "serve.mjs"
    if not serve.is_file():
        raise RuntimeError(f"{uin} 还没安装（缺 {serve}），先 install_home")
    cfg = read_config(uin)
    if not cfg.get("appDir"):
        raise RuntimeError(f"{uin} 的 config.json 里没有 appDir")

    env = {**os.environ, "ANCHOR_HOME": str(home)}
    env.setdefault("ANCHOR_DIAG", "0")
    # 控制台已经内嵌二维码；禁止fishauto协议端自己拉起系统图片查看器
    env.setdefault("ANCHOR_NO_OPEN_QR", "1")
    proc = subprocess.run(
        [str(NODE_EXE), str(serve), "--daemon"],
        cwd=str(home), env=env, capture_output=True, text=True,
        encoding="utf-8", errors="replace", timeout=timeout,
        creationflags=NO_WINDOW,
    )
    out = ((proc.stdout or "") + (proc.stderr or "")).strip()
    if proc.returncode != 0:
        raise RuntimeError(f"fishauto协议端启动失败（exit {proc.returncode}）：{out[-500:]}")

    pidfile = home / "serve.pid"
    deadline = time.time() + timeout
    while time.time() < deadline:
        if pidfile.is_file() and _pid_alive(_read_pid(pidfile)):
            logger.info(f"[anchor] uin={uin} 已起（pid {_read_pid(pidfile)}）")
            return {"started": True, "pid": _read_pid(pidfile), "output": out[-300:]}
        time.sleep(0.5)
    raise RuntimeError(f"fishauto协议端启动了但没等到 serve.pid：{out[-300:]}")


def stop(uin: str, *, timeout: float = 20.0) -> dict:
    home = home_dir(uin)
    serve = home / "serve.mjs"
    if os.name == "nt":
        from . import anchor_guard
        uid = anchor_guard._check(uin)
        if anchor_guard.managed(HOMES_DIR, uid):
            return anchor_guard.request(HOMES_DIR, uid, False, timeout)
        if not (home/"serve.pid").exists() and not anchor_guard._alive_file(home/"anchor.lock"):
            return {"stopped": True, "output": "idle"}
    pidfile = home / "serve.pid"
    pid = _read_pid(pidfile)
    out = ""
    if serve.is_file() and pid and _pid_alive(pid):
        env = {**os.environ, "ANCHOR_HOME": str(home)}
        try:
            proc = subprocess.run(
                [str(NODE_EXE), str(serve), "--stop"],
                cwd=str(home), env=env, capture_output=True, text=True,
                encoding="utf-8", errors="replace", timeout=timeout,
                creationflags=NO_WINDOW,
            )
            out = ((proc.stdout or "") + (proc.stderr or "")).strip()
        except Exception as exc:  # noqa: BLE001
            out = f"--stop 失败: {exc}"

    # --stop 在 Windows 上可能留孤儿（TerminateProcess 不走 JS 收尾）
    deadline = time.time() + 6
    while time.time() < deadline and pid and _pid_alive(pid):
        time.sleep(0.5)
    if pid and _pid_alive(pid):
        _kill_tree(pid, "（serve --stop 未退出）")

    lock = home / "anchor.lock"
    lpid = _read_pid(lock)
    if lpid and lpid != pid and _pid_alive(lpid):
        _kill_tree(lpid, "（anchor.lock 残留）")

    for f in (pidfile,):
        try:
            f.unlink()
        except OSError:
            pass
    logger.info(f"[anchor] uin={uin} 已停")
    return {"stopped": True, "output": out[-300:]}


def request_qr_once(uin: str) -> None:
    """准备单次扫码，不清空目标账号，也不更改后续的自动登录方式。"""
    home = home_dir(uin)
    if not _same_content(ANCHOR_SRC / "lib.cjs", home / "lib.cjs"):
        raise RuntimeError("扫码组件更新失败，请停止账号实例后重试")
    if str(read_config(uin).get("uin") or "") != str(uin):
        set_uin(uin, uin)
    (home / "扫码.png").unlink(missing_ok=True)
    _write_json(home / ".fish-qr-once.json", {
        "account": str(uin), "until": int(time.time() * 1000) + 120000,
    })


def restart(uin: str, *, install: bool = False, direct_qr: bool = False, **kw) -> dict:
    """先停、再（可选）把最新运行时铺进 home、最后起；用于加载新 standalone.cjs。"""
    stop(uin)
    time.sleep(1.0)
    if install:
        install_home(uin, force=True)
    if direct_qr:
        request_qr_once(uin)
    else:
        (home_dir(uin) / ".fish-qr-once.json").unlink(missing_ok=True)
    return start(uin, **kw)


def recover_guard():
    if os.name == "nt":
        from . import anchor_guard
        anchor_guard.recover(HOMES_DIR)


def guard_info(uin: str) -> dict:
    if os.name == "nt":
        from . import anchor_guard
        if anchor_guard.managed(HOMES_DIR, uin):
            return anchor_guard.status(HOMES_DIR, uin, memory=True)
    return {}


def running(uin: str) -> bool:
    if os.name == "nt":
        from . import anchor_guard
        if anchor_guard.managed(HOMES_DIR, uin):
            info = anchor_guard.status(HOMES_DIR, uin)
            return bool(info and not info.get("error"))
        return anchor_guard._alive_file(home_dir(uin)/"serve.pid")
    pid = _read_pid(home_dir(uin) / "serve.pid")
    return bool(pid and _pid_alive(pid))


# ---------------------------------------------------------------- 状态

def port_open(port: int, host: str = "127.0.0.1", timeout: float = 1.5) -> bool:
    try:
        with socket.create_connection((host, int(port)), timeout=timeout):
            return True
    except OSError:
        return False


def http_json(port: int, path: str, *, timeout: float = 2.0) -> dict | None:
    import urllib.request

    try:
        req = urllib.request.Request(f"http://127.0.0.1:{port}{path}",
                                     data=b"{}", method="POST",
                                     headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except Exception:  # noqa: BLE001
        return None


def tail_log(uin: str, n: int = 80) -> list[str]:
    log = home_dir(uin) / "anchor.log"
    if not log.is_file():
        return []
    try:
        size = log.stat().st_size
        with log.open("rb") as fh:
            fh.seek(max(0, size - 160 * 1024))
            text = fh.read().decode("utf-8", errors="replace")
        return text.splitlines()[-n:]
    except Exception:  # noqa: BLE001
        return []


_QR_RE = re.compile(r"二维码链接：(\S+)")


def qr_file(uin: str) -> Path | None:
    p = home_dir(uin) / "扫码.png"
    return p if p.is_file() else None


def qr_link(uin: str) -> str:
    for line in reversed(tail_log(uin, 200)):
        m = _QR_RE.search(line)
        if m:
            return m.group(1)
    return ""


def login_state(uin: str, http_port: int, hub_connected: bool = False) -> dict:
    """组合判断登录状态。

    返回 state: online / waiting_qr / starting / failed / stopped
    注意：get_login_info 只是快照，被踢后仍会返回旧号；这里只把它当
    「OneBot 层已起来」的证据，真正的在线还要靠 hub 连接和日志。
    """
    sig: dict[str, Any] = {"running": running(uin), "port": port_open(http_port),
                           "hub_connected": bool(hub_connected)}
    guard = guard_info(uin)
    if guard:
        sig["guard"] = guard
    if not sig["running"] and not sig["port"]:
        return {"state": "stopped", "signals": sig, "qr": None, "tail": []}

    info = http_json(http_port, "/get_login_info") if sig["port"] else None
    data = (info or {}).get("data") or {}
    user_id = str(data.get("user_id") or "")
    sig["login_info"] = user_id
    if sig["port"] and user_id:
        # 端口在应、OneBot 已起；hub 也连上就是确定在线
        state = "online" if hub_connected else "online_no_hub"
        return {"state": state, "user_id": user_id, "nickname": data.get("nickname") or "",
                "signals": sig, "qr": None, "tail": tail_log(uin, 20)}

    lines = tail_log(uin, 200)
    joined = "\n".join(lines)
    # 日志跨进程追加，只消费本轮的结果。守护启动和真正登录之间也需隔离旧错误。
    start = max(joined.rfind(tag) for tag in ("] 启动协议", "==== 独立进程模式启动", "==== 真登录开始"))
    if start >= 0:
        joined = joined[start:]
    qr = None
    qf = qr_file(uin)
    if qf is not None:
        try:
            stat = qf.stat()
            age = time.time() - stat.st_mtime
        except OSError:
            age = 181
        if age <= 180 and stat.st_size and (start < 0 or "二维码图已存" in joined):
            qr = {"path": str(qf), "age": int(age), "rev": str(stat.st_mtime_ns), "link": next((m.group(1) for m in reversed(list(_QR_RE.finditer(joined)))), "")}
            sig["qr_age"] = int(age)

    # 这次登录尝试之后的部分（避免把上一次的失败一直算进来）
    last_start = joined.rfind("==== 真登录开始")
    attempt = joined[last_start:] if last_start >= 0 else joined
    last_ok = attempt.rfind("==== 登录成功")
    after_ok = attempt[last_ok:] if last_ok >= 0 else ""

    verify: dict[str, str] | None = None
    m = re.search(r"密码要短信验证：(\S*)", after_ok or attempt)
    if m and last_ok < 0:
        url = m.group(1).strip()
        verify = {"kind": "sms", "url": url if url.startswith("http") else "",
                  "text": "密码正确，但 QQ 要求手机短信验证"}
    if verify is None and last_ok < 0:
        m = re.search(r"新设备/异常设备要验证：(\S*)", attempt)
        if m:
            url = m.group(1).strip()
            verify = {"kind": "device", "url": url if url.startswith("http") else "",
                      "text": "密码正确，但 QQ 要求新设备/异常设备验证"}
    if verify is None and last_ok < 0 and "这个号被风控了" in attempt:
        verify = {"kind": "risk", "url": "",
                  "text": "这个号被风控了（150022030），密码这条路暂时走不通"}

    failed_markers = ("30 分钟没等到", "40 秒内没等到登录成功", "不出二维码",
                      "需要人工", "doLogin 返回 {\"attempted\":true,\"ok\":false",
                      "独立进程：没登上", "密码登录抛了")
    # 明确区分手机确认、二维码作废、登录成功尚未反连等阶段。
    markers = {
        "waiting_qr": ("二维码图已存", "二维码链接："),
        "scanned": ("已扫码，等确认", "正在等手机确认"),
        "qr_retry": ("扫码会话失败", "轮的码没用了", "请求二维码失败", "存二维码图失败"),
        "duplicate_wait": ("等号：第", "号好像在别处登着"),
        "connecting": ("==== 登录成功", "扫码登录成功"),
        "account_mismatch": ("扫码账号不匹配",),
        "failed": failed_markers,
    }
    pos, state = max((joined.rfind(word), stage) for stage, words in markers.items() for word in words)
    if "扫码账号不匹配" in joined:
        state = "account_mismatch"
    elif verify is not None:
        state = "need_verify"
    elif pos < 0:
        state = "waiting_qr" if qr else "starting"
    if state != "waiting_qr":
        qr = None
    if state == "starting" and guard.get("crashes"):
        state = "retrying"

    out = {"state": state, "user_id": user_id, "signals": sig, "qr": qr,
           "tail": lines[-25:]}
    if verify:
        out["verify"] = verify
    return out


# ---------------------------------------------------------------- 端口分配

def _port_free(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        try:
            s.bind(("127.0.0.1", port))
            return True
        except OSError:
            return False


def alloc_ports(used: set[int]) -> tuple[int, int]:
    """给fishauto协议端分配一对 http/ws 端口：3000、3001、3010、3011…，跳过 3002。"""
    port = 3000
    while port < 3300:
        http_port, ws_port = port, port + 1
        port += 10
        if http_port in used or ws_port in used or 3002 in (http_port, ws_port):
            continue
        if _port_free(http_port) and _port_free(ws_port):
            return http_port, ws_port
    raise RuntimeError("找不到空闲端口给fishauto协议端（3000-3299 都占着）")


# ---------------------------------------------------------------- 导入已有实例

def scan_homes(extra: list[str] | None = None) -> list[dict]:
    """列出可接管的fishauto协议端实例（包内 anchor-homes、~/.anchor、用户指定目录）。"""
    roots: list[Path] = [HOMES_DIR, Path.home() / ".anchor"]
    for raw in extra or []:
        if raw:
            roots.append(Path(raw))
    out: list[dict] = []
    seen: set[str] = set()
    for root in roots:
        if not root.is_dir():
            continue
        for cfg in root.glob("*/config.json"):
            uin = cfg.parent.name
            if not uin.isdigit() or uin in seen:
                continue
            data = read_config(uin) if cfg.parent.parent == HOMES_DIR else {}
            if not data:
                try:
                    data = json.loads(cfg.read_text(encoding="utf-8"))
                except Exception:  # noqa: BLE001
                    data = {}
            seen.add(uin)
            out.append({
                "uin": uin,
                "home": str(cfg.parent),
                "managed": cfg.parent.parent == HOMES_DIR,
                "httpPort": data.get("httpPort"),
                "wsPort": data.get("wsPort"),
                "has_password": bool(data.get("passwordMd5") or data.get("password")),
                "appDir": data.get("appDir") or "",
            })
    return out


def adopt_home(uin: str, src: str, *, dest: str | None = None) -> dict:
    """把一个外部 ANCHOR_HOME 搬进包内 anchor-homes（登录态一起带走）。"""
    src_dir = Path(src)
    if not (src_dir / "config.json").is_file():
        raise RuntimeError(f"{src} 不是fishauto协议端实例目录（没有 config.json）")
    dst = Path(dest) if dest else home_dir(uin)
    if dst.exists() and any(dst.iterdir()):
        raise RuntimeError(f"目标目录已存在且非空：{dst}")
    if dst.resolve() == src_dir.resolve():
        return {"moved": False, "home": str(dst)}
    shutil.copytree(src_dir, dst)
    # 外部实例可能带着自己的 node.exe（80MB），包内统一用 anchor-runtime 那份
    for junk in ("node.exe", "QQNT.dll"):
        try:
            (dst / junk).unlink()
        except OSError:
            pass
    return {"moved": True, "home": str(dst)}
