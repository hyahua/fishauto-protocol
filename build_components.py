"""Build signed, script-only protocol releases for the desktop and mobile clients."""
import argparse
import hashlib
import json
from pathlib import Path
import sys
import zipfile

from release_files import ROOT, audit, files


def build(local, out, revision):
    if out.is_relative_to(ROOT) or not 1 <= revision <= 999999999:
        raise ValueError("Invalid output or revision")
    sys.path[:0] = [str(local), str(local / "FishMeow")]
    from local_sign import signing_key, signature
    from app.cloud_update import verify_signature
    from app.private_update import spec_for, unpack

    out.mkdir(parents=True, exist_ok=True)
    key = signing_key(local / "secrets/hotfix-private.pem")
    tag = f"protocol-v{revision}"
    manifest = {"schema": 1, "kind": "protocol", "tag": tag, "min_core": "6.3.0",
                "repository": "hyahua/fishauto-protocol", "assets": {}}
    for platform, folder in (("pc", "windows"), ("android", "android")):
        payload = {}
        for source in ("common", folder):
            for name, data in files(ROOT / source / "anchor", {".js", ".cjs", ".mjs", ".json", ".sh", ".wasm"}):
                audit(name, data)
                payload[name] = data
        name = f"{tag}-{platform}.zip"
        with zipfile.ZipFile(out / name, "w", zipfile.ZIP_DEFLATED) as z:
            for path, data in sorted(payload.items()):
                info = zipfile.ZipInfo(path)
                info.compress_type = zipfile.ZIP_DEFLATED
                info.external_attr = 0o100644 << 16
                z.writestr(info, data)
        body = (out / name).read_bytes()
        manifest["assets"][platform] = dict(name=name, sha256=hashlib.sha256(body).hexdigest(), size=len(body))
    raw = json.dumps(manifest, indent=2).encode()
    sig = signature(key, raw)
    verify_signature(raw, sig)
    (out / "component.json").write_bytes(raw)
    (out / "component.sig").write_bytes(sig)
    for platform, spec in manifest["assets"].items():
        if platform == "pc":
            spec = spec_for(raw, sig, tag, platform, manifest["min_core"])
        rows = unpack((out / spec["name"]).read_bytes(), spec)
        print(platform, len(rows), spec["size"], spec["sha256"])


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--local", required=True, type=Path)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--revision", required=True, type=int)
    options = parser.parse_args()
    build(options.local.resolve(), options.out.resolve(), options.revision)
