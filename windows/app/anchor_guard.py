"""Private PC adapter. One independent Windows process per homes directory.

Only numeric account markers are accepted. There is no socket or command interpreter.
The launcher and each managed account own separate locks. No PID from disk is killed.
"""
from __future__ import annotations

import ctypes
import json
import msvcrt
import os
from pathlib import Path
import re
import subprocess
import sys
import threading
import time
from contextlib import contextmanager

ROOT = Path(__file__).resolve().parents[1]
NODE = ROOT / "anchor-runtime" / "node.exe"
CONTROL = ".fish-guard"
LIMIT = 8 * 1024 * 1024
K = ctypes.WinDLL("kernel32", use_last_error=True)
HANDLE = ctypes.c_void_p
K.OpenProcess.restype = K.CreateJobObjectW.restype = HANDLE


def _check(uid):
    if not re.fullmatch(r"[0-9]{5,20}", str(uid)):
        raise ValueError("无效账号")
    return str(uid)


def _json(path):
    try:
        return json.loads(path.read_bytes())
    except (OSError, ValueError):
        return {}


def _put(path, data):
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data), encoding="ascii")
    for attempt in range(10):
        try:
            tmp.replace(path)
            return
        except PermissionError:
            if attempt == 9:
                raise
            time.sleep(.02)


@contextmanager
def _lock(path, wait=0):
    path.parent.mkdir(parents=True, exist_ok=True)
    until = time.monotonic() + wait
    with path.open("a+b") as f:
        while True:
            f.seek(0)
            try:
                msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
                break
            except OSError:
                if time.monotonic() >= until:
                    yield False
                    return
                time.sleep(.05)
        try:
            yield True
        finally:
            f.seek(0)
            msvcrt.locking(f.fileno(), msvcrt.LK_UNLCK, 1)


def _active(folder):
    if not (folder / "owner.lock").exists():
        return False
    with _lock(folder / "owner.lock") as free:
        return not free


def _memory(pid):
    if not pid:
        return {}
    h = HANDLE(K.OpenProcess(0x410, False, pid))
    if not h:
        return {}
    try:
        # PROCESS_MEMORY_COUNTERS_EX on 64-bit Windows.
        buf = (ctypes.c_size_t * 10)()
        if ctypes.sizeof(HANDLE) == 8 and K.K32GetProcessMemoryInfo(h, ctypes.byref(buf), ctypes.sizeof(buf)):
            return {"ws_mb": round(buf[2]/1048576, 1), "commit_mb": round(buf[9]/1048576, 1)}
        return {}
    finally:
        K.CloseHandle(h)


def _clear_child_lock(home, pid):
    lock = home/"anchor.lock"
    try:
        if lock.read_text(encoding="ascii").strip() == str(pid):
            lock.unlink()
    except OSError:
        pass


def _alive_file(path):
    try:
        pid = int(path.read_text(encoding="ascii").strip())
    except (OSError, ValueError):
        return False
    if not 0 < pid < 2**32:
        return False
    h = HANDLE(K.OpenProcess(0x100000, False, pid))
    if not h:
        return ctypes.get_last_error() == 5
    try:
        return K.WaitForSingleObject(h, 0) == 258
    finally:
        K.CloseHandle(h)


def managed(homes, uid):
    folder = homes / CONTROL
    return (folder / f"{uid}.want").exists() or (folder / f"{uid}.json").exists()


def status(homes, uid, memory=False):
    folder = homes / CONTROL
    if not (folder / f"{uid}.want").is_file() or not _active(folder):
        return {}
    data = _json(folder / f"{uid}.json")
    if not data or data.get("guard") != _json(folder / "owner.json").get("pid"):
        return {}
    if data and memory:
        data["child_memory"] = _memory(data.get("pid"))
        data["guard_memory"] = _memory(data["guard"])
    return data


def wake(homes):
    folder = homes / CONTROL
    with _lock(folder / "launch.lock", 8) as acquired:
        if not acquired:
            raise TimeoutError("守护程序启动锁超时")
        if _active(folder):
            return
        proc = subprocess.Popen(
            [sys.executable, "-I", "-S", "-B", str(Path(__file__).resolve()), str(homes.resolve())],
            cwd=ROOT, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            creationflags=subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP,
        )
        end = time.monotonic() + 6
        while time.monotonic() < end:
            if _active(folder) and _json(folder/"owner.json").get("pid") == proc.pid:
                return
            if proc.poll() is not None:
                break
            time.sleep(.05)
        raise RuntimeError("共享守护程序未就绪，请检查 .fish-guard/error.log")


def recover(homes):
    folder = homes / CONTROL
    if folder.is_dir() and any(folder.glob("*.want")) and not _active(folder):
        wake(homes)


def request(homes, uid, start, timeout):
    uid = _check(uid)
    folder = homes / CONTROL
    marker = folder / f"{uid}.want"
    current = folder / f"{uid}.json"
    with _lock(folder / f"{uid}.lock", timeout) as acquired:
        if not acquired:
            raise TimeoutError("同账号起停操作超时")
        if not start:
            marker.unlink(missing_ok=True)
            end = time.monotonic() + timeout
            while current.exists() and _active(folder):
                if time.monotonic() >= end:
                    raise TimeoutError("等待协议进程停止超时")
                time.sleep(.08)
            if not _active(folder):
                pid = _json(current).get("pid")
                if pid and _alive_file(homes/uid/"anchor.lock"):
                    raise RuntimeError("守护已退出，协议进程尚未确认停止")
            current.unlink(missing_ok=True)
            return {"stopped": True, "output": "shared"}
        new = not marker.exists()
        if (homes/uid).resolve().parent != homes.resolve():
            raise RuntimeError("账号目录必须直接位于实例根目录下")
        if new and (_alive_file(homes/uid/"serve.pid") or _alive_file(homes/uid/"anchor.lock")):
            raise RuntimeError("已有协议实例，禁止重复拉起")
        if new:
            current.unlink(missing_ok=True)
        marker.touch()
        try:
            end = time.monotonic() + timeout
            while time.monotonic() < end:
                wake(homes)
                info = status(homes, uid)
                if info.get("error"):
                    raise RuntimeError(info["error"])
                if info.get("pid"):
                    return {"started": True, "pid": info["pid"], "output": "shared"}
                time.sleep(.1)
            raise TimeoutError("等待协议进程启动超时")
        except BaseException:
            if new:
                marker.unlink(missing_ok=True)
            raise


def _job():
    # Keep the supervisor outside the application lifecycle. Its own child tree
    # cannot remain orphaned if the supervisor itself terminates unexpectedly.
    if ctypes.sizeof(HANDLE) != 8:
        raise RuntimeError("需要 64 位 Windows Python")
    job = HANDLE(K.CreateJobObjectW(None, None))
    info = (ctypes.c_byte * 144)()
    ctypes.c_uint32.from_buffer(info, 16).value = 0x2000
    if not job or not K.SetInformationJobObject(job, 9, ctypes.byref(info), len(info)):
        raise ctypes.WinError(ctypes.get_last_error())
    if not K.AssignProcessToJobObject(job, HANDLE(-1)):
        raise ctypes.WinError(ctypes.get_last_error())
    return job


def _append(home, block):
    path = home / "anchor.log"
    try:
        if path.exists() and path.stat().st_size + len(block) > LIMIT:
            for n in (2, 1, 0):
                source = home / ("anchor.log." + str(n)) if n else path
                if source.exists():
                    source.replace(home / ("anchor.log." + str(n+1)))
    except OSError:
        pass
    try:
        with path.open("ab") as stream:
            stream.write(block)
    except OSError:
        pass  # Always drain the pipe, including while the disk is full.


def _drain(home, pipe):
    with pipe:
        while True:
            block = pipe.read1(65536)
            if not block:
                return
            _append(home, block)


class Worker:
    def __init__(self, homes, uid):
        self.home = homes / uid
        self.status = homes / CONTROL / (uid+".json")
        self.proc = self.reader = None
        self.crashes = self.due = self.next_try = 0
        self.last = None

    def publish(self, error=""):
        data = dict(guard=os.getpid(), pid=self.proc.pid if self.proc else 0,
                    crashes=self.crashes, retry_at=round(self.due, 2), error=error)
        if data != self.last:
            _put(self.status, data)
            self.last = data

    def log(self, text):
        _append(self.home, f"[guard {time.strftime('%H:%M:%S')}] {text}\n".encode())

    def failed(self):
        self.crashes += 1
        delay = min(60, 2**min(self.crashes-1, 6))
        self.due = time.time() + delay
        self.next_try = time.monotonic() + delay
        self.log(f"协议退出，{delay}s 后重试")

    def tick(self):
        if self.proc:
            if self.proc.poll() is None:
                if self.crashes and time.monotonic() - self.since >= 60:
                    self.crashes = 0
                self.publish()
                return
            self.reader.join(.5)
            _clear_child_lock(self.home, self.proc.pid)
            self.proc = None
            if time.monotonic()-self.since >= 60:
                self.crashes = 0
            self.failed()
        if time.monotonic() < self.next_try:
            self.publish()
            return
        h = self.home
        entry = h / "standalone.cjs"
        if h.resolve().parent != h.parent.resolve() or not entry.is_file() or not NODE.is_file():
            self.publish("fishauto协议端实例路径或运行时无效")
            return
        if _alive_file(h/"serve.pid") or _alive_file(h/"anchor.lock"):
            self.publish("已存在运行中的协议，未重复启动")
            return
        cfg = _json(h/"config.json")
        if not cfg.get("appDir"):
            self.publish("实例配置缺少 appDir")
            return
        env = dict(os.environ, ANCHOR_HOME=str(h), ANCHOR_UIN=str(cfg.get("uin") or ""))
        env.setdefault("ANCHOR_NO_OPEN_QR", "1")
        env.setdefault("ANCHOR_DIAG", "0")
        self.log("启动协议")
        try:
            proc = subprocess.Popen([str(NODE), str(entry)], cwd=h, env=env,
                                    creationflags=subprocess.CREATE_NO_WINDOW,
                                    stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                    stderr=subprocess.STDOUT)
        except OSError:
            self.failed()
            self.publish("启动协议进程失败")
            return
        reader = threading.Thread(target=_drain, args=(h,proc.stdout), daemon=True)
        try:
            reader.start()
        except Exception:
            proc.kill()
            proc.wait()
            raise
        self.proc, self.reader, self.since = proc, reader, time.monotonic()
        self.due = self.next_try = 0
        self.publish()

    def stop(self):
        if self.proc:
            if self.proc.poll() is None:
                self.proc.terminate()
            self.proc.wait(timeout=3)
            self.reader.join(.5)
            _clear_child_lock(self.home, self.proc.pid)
            self.proc = None
        self.status.unlink(missing_ok=True)


def serve(homes):
    folder = homes / CONTROL
    with _lock(folder / "owner.lock") as owner:
        if not owner:
            return
        job = _job()
        workers = {}
        last = time.monotonic()
        for stale in folder.glob("*.json"):
            if stale.stem.isdigit():
                stale.unlink(missing_ok=True)
        _put(folder/"owner.json", dict(pid=os.getpid()))
        while True:
            wanted = {p.stem for p in folder.glob("*.want") if re.fullmatch("[0-9]{5,20}",p.stem)}
            if wanted:
                last = time.monotonic()
            for uid in sorted(wanted | workers.keys()):
                try:
                    if uid not in wanted:
                        workers[uid].stop()
                        del workers[uid]
                        continue
                    if uid not in workers:
                        workers[uid] = Worker(homes, uid)
                    worker = workers[uid]
                    if worker.last is None:
                        worker.publish()
                    if (folder / (uid+".want")).is_file():
                        worker.tick()
                except Exception as exc:
                    log_error(folder, exc)
            if not workers and time.monotonic()-last > 4:
                break
            time.sleep(.35)
        (folder/"owner.json").unlink(missing_ok=True)


def log_error(folder, exc):
    try:
        p = folder/"error.log"
        if p.exists() and p.stat().st_size > 131072:
            p.replace(folder/"error.old")
        with p.open("a",encoding="utf8") as f:
            f.write(f"{time.ctime()} {type(exc).__name__} {getattr(exc,'winerror',None)}\n")
    except OSError:
        pass


if __name__ == "__main__":
    root = Path(sys.argv[1]).resolve()
    try:
        serve(root)
    except Exception as exc:
        log_error(root / CONTROL, exc)
        raise

