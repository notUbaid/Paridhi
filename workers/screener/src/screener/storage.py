"""Pure-Python S3/R2/MinIO storage client (AWS SigV4, zero boto3 bloat) + LocalFS backend."""

from __future__ import annotations

import hashlib
import hmac
from datetime import datetime, timezone
from pathlib import Path
from typing import Protocol
from urllib.parse import quote, urlparse

import httpx


class FrameStorage(Protocol):
    def get(self, key: str) -> bytes | None: ...
    def put(self, key: str, data: bytes, content_type: str = "image/jpeg") -> str: ...


def _hmac_sha256(key: bytes, msg: str) -> bytes:
    return hmac.new(key, msg.encode("utf-8"), hashlib.sha256).digest()


def _sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


class S3FrameStorage:
    """Compatible with Cloudflare R2, MinIO, and AWS S3."""

    def __init__(
        self,
        endpoint: str,
        bucket: str,
        access_key_id: str,
        secret_access_key: str,
        region: str = "auto",
        force_path_style: bool = True,
        http_client: httpx.Client | None = None,
    ):
        self.parsed = urlparse(endpoint.rstrip("/"))
        self.bucket = bucket
        self.access_key_id = access_key_id
        self.secret_access_key = secret_access_key
        self.region = region
        self.force_path_style = force_path_style
        self.client = http_client or httpx.Client(timeout=15.0)

    def _target(self, key: str) -> tuple[str, str, str]:
        enc_key = "/".join(quote(p, safe="-_.~") for p in key.lstrip("/").split("/"))
        base = self.parsed.path.rstrip("/")
        if self.force_path_style:
            host = self.parsed.netloc
            path = f"{base}/{quote(self.bucket, safe='-_.~')}/{enc_key}"
        else:
            host = f"{self.bucket}.{self.parsed.netloc}"
            path = f"{base}/{enc_key}"
        return host, path, f"{self.parsed.scheme}://{host}{path}"

    def _sign_headers(self, method: str, host: str, path: str, body: bytes, extra: dict[str, str]) -> dict[str, str]:
        now = datetime.now(timezone.utc)
        amz_date = now.strftime("%Y%m%dT%H%M%SZ")
        date_stamp = amz_date[:8]
        payload_hash = _sha256_hex(body)
        headers = {
            "host": host,
            "x-amz-date": amz_date,
            "x-amz-content-sha256": payload_hash,
            **{k.lower(): v for k, v in extra.items()},
        }
        sorted_k = sorted(headers.keys())
        canon_headers = "".join(f"{k}:{headers[k].strip()}\n" for k in sorted_k)
        signed_headers = ";".join(sorted_k)
        canon_req = "\n".join([method, path, "", canon_headers, signed_headers, payload_hash])
        scope = f"{date_stamp}/{self.region}/s3/aws4_request"
        sts = "\n".join(["AWS4-HMAC-SHA256", amz_date, scope, _sha256_hex(canon_req.encode("utf-8"))])
        k_date = _hmac_sha256(f"AWS4{self.secret_access_key}".encode("utf-8"), date_stamp)
        k_reg = _hmac_sha256(k_date, self.region)
        k_svc = _hmac_sha256(k_reg, "s3")
        k_sign = _hmac_sha256(k_svc, "aws4_request")
        sig = hmac.new(k_sign, sts.encode("utf-8"), hashlib.sha256).hexdigest()
        headers["authorization"] = (
            f"AWS4-HMAC-SHA256 Credential={self.access_key_id}/{scope}, "
            f"SignedHeaders={signed_headers}, Signature={sig}"
        )
        headers.pop("host", None)
        return headers

    def get(self, key: str) -> bytes | None:
        host, path, url = self._target(key)
        res = self.client.get(url, headers=self._sign_headers("GET", host, path, b"", {}))
        if res.status_code == 404:
            return None
        res.raise_for_status()
        return res.content

    def put(self, key: str, data: bytes, content_type: str = "image/jpeg") -> str:
        host, path, url = self._target(key)
        digest = _sha256_hex(data)
        headers = self._sign_headers("PUT", host, path, data, {"content-type": content_type, "x-amz-meta-sha256": digest})
        res = self.client.put(url, headers=headers, content=data)
        res.raise_for_status()
        return digest


class LocalDirStorage:
    """Simple local filesystem store for dev/testing without MinIO."""

    def __init__(self, root_dir: str | Path):
        self.root = Path(root_dir).resolve()
        self.root.mkdir(parents=True, exist_ok=True)

    def _resolve(self, key: str) -> Path:
        target = (self.root / key.lstrip("/")).resolve()
        if not str(target).startswith(str(self.root)):
            raise ValueError(f"Path traversal blocked: {key}")
        return target

    def get(self, key: str) -> bytes | None:
        p = self._resolve(key)
        return p.read_bytes() if p.is_file() else None

    def put(self, key: str, data: bytes, content_type: str = "image/jpeg") -> str:
        _ = content_type
        p = self._resolve(key)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)
        return _sha256_hex(data)
