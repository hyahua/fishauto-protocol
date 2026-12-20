from pathlib import Path
from types import SimpleNamespace
import argparse
import hashlib
import json
import re
import sys
import zipfile

ROOT = Path(__file__).resolve().parent
BLOCK = {"secrets", "logs", "data", "config", "anchor-homes", "runtime", "custom", ".git", "node_modules"}
DENY = re.compile(rb"(?i)-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|github_pat_[0-9a-z_]{30,}|gh[pousr]_[a-z0-9]{25,}|AKIA[0-9A-Z]{16}|https?://[^/\s:]+:[^/\s@]+@|(?:password|passwordMd5|token|authorization|secret|apikey)[\"']?\s*[:=]\s*[\"'][\w+/=-]{6,}[\"']")


def audit(name, data):
    p = Path(name)
    if (p.is_absolute() or ".." in name or BLOCK.intersection(p.parts)
            or p.name in {"config.json", "standalone.json", "plugin.json", "state.json", "accounts.json"}
            or p.suffix.lower() in {".db", ".pem", ".key", ".zip", ".log", ".pyc", ".exe", ".dll", ".p12", ".keystore"}
            or DENY.search(data)):
        raise ValueError(f"Unexpected private content in {name}")
    if p.suffix == ".py":
        compile(data, name, "exec")


def files(path, allowed):
    for f in sorted(path.rglob("*")):
        if not f.is_file() or "__pycache__" in f.parts or "custom" in f.parts:
            continue
        if f.is_symlink() or not f.resolve().is_relative_to(path.resolve()):
            raise ValueError("Unexpected link")
        rel = f.relative_to(path).as_posix()
        if f.suffix in allowed or f.name == "LICENSE":
            yield rel, f.read_bytes()
