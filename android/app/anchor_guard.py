"""Android private adapter. One permanent launcher thread per Python service."""
from __future__ import annotations

import json
import os
from pathlib import Path
import queue
import re
import signal
import subprocess
import sys
import threading
import time
from concurrent.futures import Future

LIMIT = 8 * 1024 * 1024
_workers = {}
_commands = queue.SimpleQueue()
_mutex = threading.Lock()
_thread = None


def _exec(parent, script):
    # Linux delivers PDEATHSIG when the specific thread that spawned us exits.
    # Use a fresh interpreter before exec, never preexec_fn in a threaded app.
    import ctypes
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(1, signal.SIGKILL, 0, 0, 0) != 0 or os.getppid() != parent:
        raise SystemExit("无法绑定守护线程")
    os.execv("/bin/sh", ["sh", script])


def _launch(home, node, cfg):
    env = dict(os.environ, ANCHOR_HOME=str(home), ANCHOR_NODE=str(node),
               ANCHOR_APP_DIR=str(cfg["appDir"]), ANCHOR_UIN=str(cfg.get("uin") or ""),
               PATH=str(node.parent) + os.pathsep + os.environ.get("PATH", ""))
    env.setdefault("ANCHOR_NO_OPEN_QR", "1")
    env.setdefault("ANCHOR_DIAG", "0")
    return subprocess.Popen(
        [sys.executable, "-I", "-S", "-B", str(Path(__file__).resolve()),
         str(os.getpid()), str(home/"standalone.sh")],
        cwd=home, env=env, start_new_session=True, stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT)


def _alive(path):
    try:
        pid = int(path.read_text().strip())
        if pid <= 1:
            return False
        os.kill(pid, 0)
        return True
    except PermissionError:
        return True
    except (OSError, ValueError, OverflowError):
        return False


def _append(home, block):
    path = home/"anchor.log"
    try:
        if path.exists() and path.stat().st_size + len(block) > LIMIT:
            for n in (2, 1, 0):
                source = home/f"anchor.log.{n}" if n else path
                if source.exists():
                    source.replace(home/f"anchor.log.{n+1}")
        with path.open("ab") as out:
            out.write(block)
    except OSError:
        pass  # Continue draining even on a full filesystem.


def _drain(home, stream):
    with stream:
        while block := stream.read1(65536):
            _append(home, block)


class Worker:
    def __init__(self, home, node):
        self.home, self.node = home, node
        self.proc = self.reader = None
        self.crashes = self.retry = self.since = 0
        self.error = ""
        self.lock = (home/".guard.lock").open("a+b")
        try:
            import fcntl
            fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BaseException:
            self.lock.close()
            raise

    def spawn(self):
        h = self.home
        if not all(p.is_file() for p in (self.node, h/"standalone.sh", h/"standalone.cjs", h/"qqshim.so")):
            raise RuntimeError("fishauto协议端运行文件不完整")
        if _alive(h/"serve.pid") or _alive(h/"anchor.lock"):
            raise RuntimeError("已有协议实例，未重复启动")
        cfg = json.loads((h/"config.json").read_text("utf-8-sig"))
        if not cfg.get("appDir") or str(cfg.get("uin") or h.name) != h.name:
            raise RuntimeError("账号或 QQ 目录配置无效")
        proc = _launch(h, self.node, cfg)
        reader = threading.Thread(target=_drain, args=(h, proc.stdout), daemon=True)
        try:
            reader.start()
        except BaseException:
            proc.kill()
            proc.wait()
            proc.stdout.close()
            raise
        self.proc, self.reader = proc, reader
        self.since, self.retry, self.error = time.monotonic(), 0, ""

    def reap(self):
        self.reader.join(.4)
        path = self.home/"anchor.lock"
        try:
            if path.read_bytes().strip() == str(self.proc.pid).encode():
                path.unlink()
        except OSError:
            pass
        self.proc = None

    def failed(self, error):
        self.crashes += 1
        delay = min(60, 2 ** min(self.crashes - 1, 6))
        self.retry = time.monotonic() + delay
        self.error = error
        _append(self.home, f"[guard] {error}，{delay}s 后重试\n".encode())

    def tick(self):
        now = time.monotonic()
        if self.proc:
            if now - self.since >= 60:
                self.crashes = 0
            code = self.proc.poll()
            if code is not None:
                self.reap()
                self.failed(f"协议退出 ({code})")
        elif now >= self.retry:
            self.spawn()

    def stop(self):
        if self.proc:
            if self.proc.poll() is None:
                self.proc.terminate()
                try:
                    self.proc.wait(3)
                except subprocess.TimeoutExpired:
                    self.proc.kill()
                    self.proc.wait(3)
            self.reap()
        self.lock.close()

    def info(self):
        proc = self.proc
        return dict(guard=os.getpid(), pid=proc.pid if proc else 0,
                    crashes=self.crashes, error=self.error,
                    retry_at=time.time()+max(0, self.retry-time.monotonic()) if self.retry else 0)


def _apply(home, node, start):
    worker = _workers.get(home)
    if not start:
        if worker:
            worker.stop()
            del _workers[home]
        return {"stopped": True, "output": "shared"}
    if not worker:
        worker = Worker(home, node)
        try:
            worker.spawn()
        except BaseException:
            worker.stop()
            raise
        _workers[home] = worker
    if not worker.proc:
        raise RuntimeError("协议正在等待重试")
    return {"started": True, "output": "shared", "pid": worker.proc.pid}


def _loop():
    while True:
        try:
            future, args = _commands.get(timeout=.6)
        except queue.Empty:
            pass
        else:
            if future.set_running_or_notify_cancel():
                try:
                    future.set_result(_apply(*args))
                except Exception as exc:
                    future.set_exception(exc)
        for worker in list(_workers.values()):
            try:
                worker.tick()
            except Exception as exc:
                worker.failed(type(exc).__name__)


def status(home):
    worker = _workers.get(home)
    return worker.info() if worker else {}


def request(home, node, start, timeout):
    global _thread
    if not re.fullmatch("[0-9]{5,20}", home.name) or home.is_symlink() or home.resolve().parent != home.parent.resolve():
        raise ValueError("无效的账号目录")
    future = Future()
    with _mutex:
        if not _thread or not _thread.is_alive():
            _thread = threading.Thread(target=_loop, name="android-anchor-guard", daemon=True)
            _thread.start()
        _commands.put((future, (home, node, start)))
    try:
        return future.result(timeout)
    except TimeoutError:
        if future.cancel():
            raise
        return future.result()


if __name__ == "__main__":
    _exec(int(sys.argv[1]), sys.argv[2])
