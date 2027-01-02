#!/usr/bin/env python3
"""无 Docker/Buildah 环境下的极简镜像构建与推送脚本。

严格按照仓库 Dockerfile 的语义：
  FROM node:22-alpine
  WORKDIR /app
  COPY package.json server.js admin.html index.html growth.js mpay.js smtp.js google11da02a1e4a05376.html baidu_verify_codeva-0yRKW9CjQV.html ./
  ENV NODE_ENV=production PORT=8080
  EXPOSE 8080
  CMD ["node", "server.js"]

仅使用 Python requests + 标准库：拉取基础镜像 manifest/config/layers，追加应用层，
再把 config/layers/manifest 通过 Registry HTTP API 推送到 GHCR。
"""
import copy
import gzip
import hashlib
import io
import json
import os
import sys
import tarfile
import time
from datetime import datetime, timezone

import requests

REPO = os.environ.get("GITHUB_REPOSITORY", "ly194589/astra-relay")
TOKEN = os.environ.get("GHCR_TOKEN") or os.environ.get("GITHUB_TOKEN") or ""
ACTOR = os.environ.get("GITHUB_ACTOR", "github-actions")
BASE_IMAGE = os.environ.get("BASE_IMAGE", "node:22-alpine")
TAG = os.environ.get("IMAGE_TAG", "latest")
DRY_RUN = os.environ.get("DRY_RUN") == "1"

APP_FILES = ["package.json", "server.js", "admin.html", "index.html", "growth.js", "mpay.js", "smtp.js", "google11da02a1e4a05376.html", "baidu_verify_codeva-0yRKW9CjQV.html"]

ACCEPT = ", ".join([
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.v2+json",
])


def die(msg):
    print(f"[oci_push] ERROR: {msg}", file=sys.stderr)
    sys.exit(1)


def dockerhub_token(repo_path):
    r = requests.get(
        "https://auth.docker.io/token",
        params={"service": "registry.docker.io", "scope": f"repository:{repo_path}:pull"},
        timeout=30,
    )
    r.raise_for_status()
    return r.json()["token"]


def ghcr_token(scope):
    r = requests.get(
        "https://ghcr.io/token",
        params={"service": "ghcr.io", "scope": scope},
        auth=(ACTOR, TOKEN),
        timeout=30,
    )
    if r.status_code != 200:
        die(f"获取 GHCR 令牌失败 HTTP {r.status_code}: {r.text[:300]}")
    return r.json()["token"]


def get_json(url, headers, **kw):
    r = requests.get(url, headers=headers, timeout=60, **kw)
    r.raise_for_status()
    return r


def build_app_layer():
    """生成应用层 tar.gz，返回 (gzip bytes, diff_id)。"""
    # 固定时间戳，保证可复现
    mtime = 1767200000
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode="w", format=tarfile.PAX_FORMAT) as tf:
        dir_info = tarfile.TarInfo("app")
        dir_info.type = tarfile.DIRTYPE
        dir_info.mode = 0o755
        dir_info.uid = dir_info.gid = 0
        dir_info.mtime = mtime
        tf.addfile(dir_info)
        for name in APP_FILES:
            if not os.path.isfile(name):
                die(f"缺少文件 {name}")
            data = open(name, "rb").read()
            info = tarfile.TarInfo(f"app/{name}")
            info.size = len(data)
            info.mode = 0o644
            info.uid = info.gid = 0
            info.mtime = mtime
            tf.addfile(info, io.BytesIO(data))
    raw_bytes = raw.getvalue()
    diff_id = "sha256:" + hashlib.sha256(raw_bytes).hexdigest()
    gz = gzip.compress(raw_bytes, compresslevel=9, mtime=0)
    return gz, diff_id


def upload_blob(reg, repo, token, data, digest, media_type):
    url = f"https://{reg}/v2/{repo}/blobs/uploads/"
    headers = {"Authorization": f"Bearer {token}"}
    if DRY_RUN:
        print(f"[oci_push] DRY upload blob {digest} ({len(data)} bytes)")
        return
    r = requests.post(url, headers=headers, timeout=60)
    if r.status_code not in (200, 201, 202):
        die(f"初始化上传失败 HTTP {r.status_code}: {r.text[:300]}")
    loc = r.headers.get("Location")
    if not loc:
        die("上传响应缺少 Location")
    if loc.startswith("/"):
        loc = f"https://{reg}{loc}"
    sep = "&" if "?" in loc else "?"
    put_url = f"{loc}{sep}digest={digest}"
    pr = requests.put(
        put_url,
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/octet-stream", "Content-Length": str(len(data))},
        data=data,
        timeout=300,
    )
    if pr.status_code not in (200, 201, 202):
        die(f"上传 blob 失败 HTTP {pr.status_code}: {pr.text[:300]}")


def main():
    if not DRY_RUN and not TOKEN:
        die("缺少 GHCR_TOKEN / GITHUB_TOKEN")

    owner_repo = REPO.lower()
    if "/" not in owner_repo:
        die(f"GITHUB_REPOSITORY 格式不正确: {REPO}")
    base_repo, base_tag = BASE_IMAGE.split(":", 1) if ":" in BASE_IMAGE else (BASE_IMAGE, "latest")
    if "/" not in base_repo:
        base_path = "library/" + base_repo
    else:
        base_path = base_repo

    # 1. 拉取基础镜像（仅 linux/amd64）
    dh_tok = dockerhub_token(base_path)
    dh_h = {"Authorization": f"Bearer {dh_tok}", "Accept": ACCEPT}
    m = get_json(f"https://registry-1.docker.io/v2/{base_path}/manifests/{base_tag}", dh_h)
    manifest = m.json()
    mt = manifest.get("mediaType") or m.headers.get("content-type", "").split(";")[0]
    if "manifests" in manifest:
        picked = None
        for item in manifest["manifests"]:
            p = item.get("platform") or {}
            if p.get("os") == "linux" and p.get("architecture") == "amd64":
                picked = item
                break
        if not picked:
            die("基础镜像没有 linux/amd64 平台")
        m = get_json(
            f"https://registry-1.docker.io/v2/{base_path}/manifests/{picked['digest']}",
            dh_h,
        )
        manifest = m.json()
        mt = manifest.get("mediaType") or m.headers.get("content-type", "").split(";")[0]

    if not manifest.get("layers") or not manifest.get("config"):
        die(f"无法解析基础镜像 manifest: {str(manifest)[:200]}")

    base_config_digest = manifest["config"]["digest"]
    c = get_json(f"https://registry-1.docker.io/v2/{base_path}/blobs/{base_config_digest}", dh_h)
    config = c.json()

    # 2. 生成应用层与新 config
    layer_gz, diff_id = build_app_layer()
    layer_digest = "sha256:" + hashlib.sha256(layer_gz).hexdigest()
    print(f"[oci_push] 应用层 {len(layer_gz)} bytes digest={layer_digest} diff_id={diff_id}")

    new_config = copy.deepcopy(config)
    cc = new_config.setdefault("config", {})
    env = list(cc.get("Env") or [])
    env = [e for e in env if not e.startswith("NODE_ENV=") and not e.startswith("PORT=")]
    env.extend(["NODE_ENV=production", "PORT=8080"])
    cc["Env"] = env
    cc["WorkingDir"] = "/app"
    exposed = dict(cc.get("ExposedPorts") or {})
    exposed["8080/tcp"] = {}
    cc["ExposedPorts"] = exposed
    cc["Cmd"] = ["node", "server.js"]
    # 保留 node 官方的 ENTRYPOINT（docker-entrypoint.sh），与 Dockerfile CMD 语义一致
    new_config["created"] = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    new_config.setdefault("rootfs", {})
    new_config["rootfs"]["type"] = "layers"
    diff_ids = list(new_config["rootfs"].get("diff_ids") or [])
    diff_ids.append(diff_id)
    new_config["rootfs"]["diff_ids"] = diff_ids
    hist = list(new_config.get("history") or [])
    hist.append({
        "created": new_config["created"],
        "created_by": "COPY " + " ".join(APP_FILES) + " ./ && ENV NODE_ENV=production PORT=8080 && EXPOSE 8080 && CMD [\"node\", \"server.js\"]",
        "comment": "oci_push.py",
    })
    new_config["history"] = hist

    cfg_bytes = json.dumps(new_config, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    cfg_digest = "sha256:" + hashlib.sha256(cfg_bytes).hexdigest()
    cfg_media_type = manifest["config"].get("mediaType") or (
        "application/vnd.oci.image.config.v1+json" if "oci" in mt else "application/vnd.docker.container.image.v1+json"
    )
    layer_media_type = (
        "application/vnd.oci.image.layer.v1.tar+gzip" if "oci" in mt else "application/vnd.docker.image.rootfs.diff.tar.gzip"
    )

    new_manifest = {
        "schemaVersion": 2,
        "mediaType": mt if "manifest.v" in mt else "application/vnd.oci.image.manifest.v1+json",
        "config": {"mediaType": cfg_media_type, "size": len(cfg_bytes), "digest": cfg_digest},
        "layers": list(manifest["layers"]) + [
            {"mediaType": layer_media_type, "size": len(layer_gz), "digest": layer_digest}
        ],
    }
    if base_manifest_annotations := manifest.get("annotations"):
        new_manifest["annotations"] = base_manifest_annotations
    man_bytes = json.dumps(new_manifest, separators=(",", ":")).encode("utf-8")
    print(f"[oci_push] 新镜像层数 {len(new_manifest['layers'])}，config={cfg_digest}")

    if DRY_RUN:
        print("[oci_push] DRY_RUN 完成，未推送")
        return

    # 3. 推送到 GHCR
    reg = "ghcr.io"
    scope = f"repository:{owner_repo}:pull,push"
    push_tok = ghcr_token(scope)
    print(f"[oci_push] 已获取 GHCR 推送令牌，目标 ghcr.io/{owner_repo}:{TAG}")

    # 应用层 + config blob（基础层已存在于 GHCR 或由 registry 按 digest 关联；为稳妥也一并上传基础层）
    for layer in list(manifest["layers"]):
        # 先检查 blob 是否存在
        hr = requests.head(
            f"https://{reg}/v2/{owner_repo}/blobs/{layer['digest']}",
            headers={"Authorization": f"Bearer {push_tok}"},
            timeout=60,
        )
        if hr.status_code == 200:
            continue
        print(f"[oci_push] 上传基础层 {layer['digest'][:24]}... ({layer.get('size', 0)} bytes)")
        bl = requests.get(
            f"https://registry-1.docker.io/v2/{base_path}/blobs/{layer['digest']}",
            headers=dh_h,
            timeout=300,
        )
        bl.raise_for_status()
        upload_blob(reg, owner_repo, push_tok, bl.content, layer["digest"], layer.get("mediaType"))

    upload_blob(reg, owner_repo, push_tok, layer_gz, layer_digest, layer_media_type)
    upload_blob(reg, owner_repo, push_tok, cfg_bytes, cfg_digest, cfg_media_type)

    # 4. 推送 manifest 到 latest
    mr = requests.put(
        f"https://{reg}/v2/{owner_repo}/manifests/{TAG}",
        headers={
            "Authorization": f"Bearer {push_tok}",
            "Content-Type": new_manifest["mediaType"],
            "Accept": ACCEPT,
        },
        data=man_bytes,
        timeout=120,
    )
    if mr.status_code not in (200, 201, 202):
        die(f"推送 manifest 失败 HTTP {mr.status_code}: {mr.text[:400]}")
    print(f"[oci_push] 推送成功: ghcr.io/{owner_repo}:{TAG} digest={mr.headers.get('Docker-Content-Digest', 'unknown')}")


if __name__ == "__main__":
    main()
