"""账号登录相关 API：状态、二维码、重启、改密码、强制扫码、导入已有实例。"""
from __future__ import annotations

import asyncio
import json
from typing import Any

from aiohttp import web

from .. import anchor as anchor_mod
from ..logutil import logger
from .accounts_api import _load_onebot_entries
from .common import _check_token

_FORCE_QR_TASKS: dict[str, asyncio.Task] = {}


def _entry(uin: str) -> dict[str, Any] | None:
    return next((e for e in _load_onebot_entries() if str(e.get("uin")) == uin), None)


def _hub_connected(plugin, uin: str) -> bool:
    hub = getattr(plugin, "hubs", {}).get(uin)
    try:
        return bool(hub and hub.status().get("connected"))
    except Exception:  # noqa: BLE001
        return False


def _state(plugin, entry: dict[str, Any]) -> dict[str, Any]:
    uin = str(entry.get("uin"))
    if str(entry.get("protocol") or "external").lower() != "anchor":
        return {"state": "online" if _hub_connected(plugin, uin) else "offline",
                "protocol": "external",
                "signals": {"hub_connected": _hub_connected(plugin, uin)},
                "qr": None, "tail": []}
    http_port = int(entry.get("anchor_http_port") or 3000)
    st = anchor_mod.login_state(uin, http_port, _hub_connected(plugin, uin))
    st["protocol"] = "anchor"
    st["uin"] = uin
    st["http_port"] = http_port
    st["managed"] = True
    # 看护停掉实例后，验证信息还留在内存里，继续显示给用户
    saved = (getattr(plugin, "anchor_states", {}) or {}).get(uin) or {}
    if st.get("state") in ("stopped", "failed") and saved.get("verify"):
        st["state"] = "need_verify"
        st["verify"] = saved["verify"]
        st["note"] = "实例已停：处理完验证后点「重启实例」重试，或点「改为扫码登录」"
    return st


async def handle_login(request: web.Request) -> web.Response:
    plugin = request.app["plugin"]
    if not _check_token(plugin, request):
        return web.json_response({"ok": False, "error": "token 不正确"}, status=403)
    uin = str(request.match_info.get("uin") or "")
    entry = _entry(uin)
    if entry is None:
        return web.json_response({"ok": False, "error": f"账号 {uin} 不存在"}, status=404)
    st = await asyncio.to_thread(_state, plugin, entry)
    return web.json_response({"ok": True, **st})


async def handle_qr(request: web.Request) -> web.StreamResponse:
    plugin = request.app["plugin"]
    if not _check_token(plugin, request):
        return web.Response(status=403, text="token 不正确")
    uin = str(request.match_info.get("uin") or "")
    if not uin.isdigit():
        return web.Response(status=400, text="uin 不合法")
    p = anchor_mod.qr_file(uin)
    if p is None:
        return web.Response(status=404, text="还没有二维码")
    resp = web.Response(body=p.read_bytes(), content_type="image/png")
    resp.headers["Cache-Control"] = "no-store, max-age=0"
    return resp


async def handle_restart(request: web.Request) -> web.Response:
    plugin = request.app["plugin"]
    if not _check_token(plugin, request):
        return web.json_response({"ok": False, "error": "token 不正确"}, status=403)
    uin = str(request.match_info.get("uin") or "")
    entry = _entry(uin)
    if entry is None:
        return web.json_response({"ok": False, "error": f"账号 {uin} 不存在"}, status=404)
    if str(entry.get("protocol") or "").lower() != "anchor":
        return web.json_response({"ok": False, "error": "只有fishauto协议端账号支持重启"}, status=400)
    (getattr(plugin, "anchor_states", {}) or {}).pop(uin, None)
    try:
        # 先停、铺最新运行时（内容比较）、再起；确保禁止自动弹二维码的新
        # standalone.cjs 生效（运行中的fishauto协议端可能锁文件，不能先铺再停）。
        await asyncio.to_thread(anchor_mod.restart, uin, install=True)
    except Exception as exc:  # noqa: BLE001
        logger.error(f"[webui] uin={uin} 重启fishauto协议端失败: {exc}")
        return web.json_response({"ok": False, "error": str(exc)}, status=500)
    st = await asyncio.to_thread(_state, plugin, entry)
    return web.json_response({"ok": True, **st})


async def handle_password(request: web.Request) -> web.Response:
    plugin = request.app["plugin"]
    if not _check_token(plugin, request):
        return web.json_response({"ok": False, "error": "token 不正确"}, status=403)
    uin = str(request.match_info.get("uin") or "")
    entry = _entry(uin)
    if entry is None:
        return web.json_response({"ok": False, "error": f"账号 {uin} 不存在"}, status=404)
    if str(entry.get("protocol") or "").lower() != "anchor":
        return web.json_response({"ok": False, "error": "只有fishauto协议端账号支持改密码"}, status=400)
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001
        body = {}
    body = body if isinstance(body, dict) else {}
    password = str(body.get("password") or "")
    mode = str(body.get("login_mode") or "password").lower()
    if mode not in ("qr", "password"):
        return web.json_response({"ok": False, "error": "login_mode 只能是 qr / password"}, status=400)
    if mode == "password" and not password:
        return web.json_response({"ok": False, "error": "改密码要填新密码"}, status=400)

    cfg = anchor_mod.read_config(uin)
    app_dir = cfg.get("appDir") or anchor_mod.detect_qq()
    if not app_dir:
        return web.json_response({"ok": False, "error": "找不到 QQ 目录"}, status=400)
    (getattr(plugin, "anchor_states", {}) or {}).pop(uin, None)
    try:
        await asyncio.to_thread(
            anchor_mod.write_config, uin,
            app_dir=app_dir,
            http_port=int(entry.get("anchor_http_port") or 3000),
            ws_port=int(entry.get("anchor_ws_port") or 3001),
            hub_url=f"ws://{entry.get('host')}:{entry.get('port')}{entry.get('path')}",
            hub_token=str(entry.get("token") or ""),
            login_mode=mode,
            password_md5=anchor_mod.md5_hex(password) if password else None,
            qr_fallback=bool(body.get("qr_fallback", entry.get("qr_fallback", True))),
            data_path=str(entry.get("data_path") or ""),
        )
        await asyncio.to_thread(anchor_mod.restart, uin)
    except Exception as exc:  # noqa: BLE001
        logger.error(f"[webui] uin={uin} 改密码/重启失败: {exc}")
        return web.json_response({"ok": False, "error": str(exc)}, status=500)

    # 只改条目里的 login_mode，不落密码
    entries = _load_onebot_entries()
    for e in entries:
        if str(e.get("uin")) == uin:
            e["login_mode"] = mode
    from .accounts_api import _save_onebot_entries

    _save_onebot_entries(entries)
    st = await asyncio.to_thread(_state, plugin, entry)
    return web.json_response({"ok": True, **st})


async def _restore_uin_later(uin: str) -> None:
    """强制扫码时临时清空 uin；登录成功后写回，避免下次又扫码。"""
    try:
        for _ in range(300):
            await asyncio.sleep(2)
            log_text = "\n".join(anchor_mod.tail_log(uin, 300))
            if ("==== 登录成功" in log_text) or ("fishauto协议端已经接管" in log_text):
                anchor_mod.set_uin(uin, uin)
                logger.info(f"[webui] uin={uin} 已扫码登录，uin 已写回配置")
                return
    finally:
        _FORCE_QR_TASKS.pop(uin, None)


async def handle_force_qr(request: web.Request) -> web.Response:
    plugin = request.app["plugin"]
    if not _check_token(plugin, request):
        return web.json_response({"ok": False, "error": "token 不正确"}, status=403)
    uin = str(request.match_info.get("uin") or "")
    entry = _entry(uin)
    if entry is None:
        return web.json_response({"ok": False, "error": f"账号 {uin} 不存在"}, status=404)
    if str(entry.get("protocol") or "").lower() != "anchor":
        return web.json_response({"ok": False, "error": "只有fishauto协议端账号需要这套"}, status=400)
    try:
        # fishauto协议端在「号在别处在线」时会等 30 分钟且不出码；清空 uin 可立刻出码
        (getattr(plugin, "anchor_states", {}) or {}).pop(uin, None)
        anchor_mod.set_uin(uin, "")
        await asyncio.to_thread(anchor_mod.restart, uin, install=True)
    except Exception as exc:  # noqa: BLE001
        return web.json_response({"ok": False, "error": str(exc)}, status=500)
    _FORCE_QR_TASKS[uin] = asyncio.create_task(_restore_uin_later(uin))
    st = await asyncio.to_thread(_state, plugin, entry)
    return web.json_response({"ok": True, **st})


async def handle_scan(request: web.Request) -> web.Response:
    plugin = request.app["plugin"]
    if not _check_token(plugin, request):
        return web.json_response({"ok": False, "error": "token 不正确"}, status=403)
    extra = [str(request.query.get("dir") or "")]
    found = await asyncio.to_thread(anchor_mod.scan_homes, extra)
    configured = {str(e.get("uin")) for e in _load_onebot_entries()}
    for item in found:
        item["configured"] = item["uin"] in configured
    return web.json_response({"ok": True, "homes": found})


async def handle_adopt(request: web.Request) -> web.Response:
    plugin = request.app["plugin"]
    if not _check_token(plugin, request):
        return web.json_response({"ok": False, "error": "token 不正确"}, status=403)
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001
        body = {}
    body = body if isinstance(body, dict) else {}
    uin = str(body.get("uin") or "")
    src = str(body.get("src") or "")
    if not uin.isdigit() or not src:
        return web.json_response({"ok": False, "error": "要给 uin 和 src"}, status=400)
    if any(str(e.get("uin")) == uin for e in _load_onebot_entries()):
        return web.json_response({"ok": False, "error": f"账号 {uin} 已在列表里"}, status=400)
    try:
        res = await asyncio.to_thread(anchor_mod.adopt_home, uin, src)
    except Exception as exc:  # noqa: BLE001
        return web.json_response({"ok": False, "error": str(exc)}, status=500)
    # 接管后按现有 home 的端口补一条 standalone 记录
    entries = _load_onebot_entries()
    cfg = anchor_mod.read_config(uin)
    used = {int(e.get("port") or 0) for e in entries}
    port = next((p for p in range(6199, 6250) if p not in used), 6199)
    token = str(len(entries) + 1)
    entry = {
        "uin": uin,
        "protocol": "anchor",
        "login_mode": "password" if cfg.get("passwordMd5") else "qr",
        "qr_fallback": True,
        "anchor_home": f"anchor-homes/{uin}",
        "anchor_http_port": int(cfg.get("httpPort") or 3000),
        "anchor_ws_port": int(cfg.get("wsPort") or 3001),
        "host": "127.0.0.1",
        "port": port,
        "path": "/ws",
        "token": token,
        "http_url": "",
        "http_token": "",
    }
    entries.append(entry)
    from .accounts_api import _save_onebot_entries

    _save_onebot_entries(entries)
    logger.info(f"[webui] uin={uin} 已接管fishauto协议端实例：{res}")
    return web.json_response({"ok": True, "uin": uin, "entry": entry, **res,
                              "note": "已接管，重启 fish-meow 或点「重启」让实例按新端口重连"})
