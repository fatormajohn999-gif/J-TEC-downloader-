import os
import re
import json
import time
import math
import hmac
import struct
import base64
import hashlib
import tempfile
from typing import Optional, List, Dict, Any, Tuple
from fastapi import APIRouter, Request, Response, HTTPException, status, Header
from pydantic import BaseModel

ALLOWED_OWNER_EMAIL = "fatormajohn999@gmail.com"
SESSION_TTL_MS = 72 * 60 * 60 * 1000  # 72 hours
PENDING_AUTH_TTL_MS = 5 * 60 * 1000   # 5 minutes
DEV_SESSION_COOKIE_NAME = "omnidrop_dev_session"
TOTP_PERIOD_SECONDS = 30
TOTP_DIGITS = 6
TOTP_WINDOW = 1
RECOVERY_CODE_COUNT = 8

BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
RECOVERY_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
EMAIL_REGEX = re.compile(r"^[^\s@]+@[^\s@]+\.[^\s@]+$")

try:
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
except ImportError:
    AESGCM = None

try:
    import qrcode
    import io
except ImportError:
    qrcode = None


def normalize_email(raw: str) -> str:
    return raw.strip().lower()


def parse_encryption_key(raw_key: str) -> Optional[bytes]:
    trimmed = raw_key.strip()
    if not trimmed:
        return None
    if re.match(r"^[0-9a-fA-F]{64}$", trimmed):
        buf = bytes.fromhex(trimmed)
        return buf if len(buf) == 32 else None
    try:
        buf = base64.b64decode(trimmed)
        return buf if len(buf) == 32 else None
    except Exception:
        return None


def verify_password_scrypt(password: str, stored_hash: str) -> bool:
    try:
        parts = stored_hash.split("$")
        if len(parts) != 3 or parts[0] != "scrypt":
            return False
        salt = bytes.fromhex(parts[1])
        expected = bytes.fromhex(parts[2])
        derived = hashlib.scrypt(
            password.encode("utf-8"),
            salt=salt,
            n=16384,
            r=8,
            p=1,
            maxmem=0,
            dklen=64
        )
        return hmac.compare_digest(derived, expected)
    except Exception:
        return False


def encrypt_totp_secret(secret_base32: str, key: bytes) -> str:
    if not AESGCM:
        raise RuntimeError("The 'cryptography' package is required for AES-GCM TOTP encryption.")
    if len(key) != 32:
        raise ValueError("DEV_TOTP_ENCRYPTION_KEY must be exactly 32 bytes.")
    iv = os.urandom(12)
    aesgcm = AESGCM(key)
    combined = aesgcm.encrypt(iv, secret_base32.encode("utf-8"), None)
    ciphertext = combined[:-16]
    auth_tag = combined[-16:]
    return f"v1:{iv.hex()}:{auth_tag.hex()}:{ciphertext.hex()}"


def decrypt_totp_secret(payload: str, key: bytes) -> str:
    if not AESGCM:
        raise RuntimeError("The 'cryptography' package is required for AES-GCM TOTP decryption.")
    if len(key) != 32:
        raise ValueError("DEV_TOTP_ENCRYPTION_KEY must be exactly 32 bytes.")
    parts = payload.strip().split(":")
    if len(parts) != 4 or parts[0] != "v1":
        raise ValueError("Invalid encrypted TOTP payload format.")
    iv = bytes.fromhex(parts[1])
    auth_tag = bytes.fromhex(parts[2])
    ciphertext = bytes.fromhex(parts[3])
    if len(iv) != 12 or len(auth_tag) != 16 or len(ciphertext) == 0:
        raise ValueError("Invalid encrypted TOTP payload parameters.")
    aesgcm = AESGCM(key)
    combined = ciphertext + auth_tag
    plaintext = aesgcm.decrypt(iv, combined, None).decode("utf-8")
    return plaintext


def generate_base32_secret(byte_length: int = 20) -> str:
    raw = os.urandom(byte_length)
    bits = 0
    value = 0
    output = []
    for b in raw:
        value = (value << 8) | b
        bits += 8
        while bits >= 5:
            output.append(BASE32_ALPHABET[(value >> (bits - 5)) & 31])
            bits -= 5
    if bits > 0:
        output.append(BASE32_ALPHABET[(value << (5 - bits)) & 31])
    return "".join(output)


def decode_base32(input_str: str) -> bytes:
    clean = re.sub(r"[\s=-]+", "", input_str.upper())
    if not clean:
        raise ValueError("Empty Base32 secret")
    missing = (8 - len(clean) % 8) % 8
    clean += "=" * missing
    return base64.b32decode(clean)


def generate_totp_code_for_step(secret_base32: str, step: int) -> str:
    key = decode_base32(secret_base32)
    counter_bytes = struct.pack(">Q", step)
    h = hmac.new(key, counter_bytes, hashlib.sha1).digest()
    offset = h[-1] & 0x0F
    binary = (
        ((h[offset] & 0x7F) << 24)
        | ((h[offset + 1] & 0xFF) << 16)
        | ((h[offset + 2] & 0xFF) << 8)
        | (h[offset + 3] & 0xFF)
    )
    otp = binary % (10 ** TOTP_DIGITS)
    return f"{otp:0{TOTP_DIGITS}d}"


def verify_totp_code(
    secret_base32: str, code_input: str, now_ms: int, last_accepted_step: int = -1
) -> Tuple[bool, int, bool]:
    clean_code = re.sub(r"\s+", "", code_input)
    if not re.match(r"^\d{6}$", clean_code):
        return False, -1, False
    current_step = int(now_ms // 1000 // TOTP_PERIOD_SECONDS)
    matched_step = -1
    for offset in range(-TOTP_WINDOW, TOTP_WINDOW + 1):
        step = current_step + offset
        if step < 0:
            continue
        expected = generate_totp_code_for_step(secret_base32, step)
        if hmac.compare_digest(clean_code, expected):
            matched_step = step
            break
    if matched_step == -1:
        return False, -1, False
    if matched_step <= last_accepted_step:
        return False, matched_step, True  # Replayed
    return True, matched_step, False


def generate_random_recovery_code_string() -> str:
    raw_bytes = os.urandom(12)
    raw = "".join(RECOVERY_ALPHABET[b % len(RECOVERY_ALPHABET)] for b in raw_bytes)
    return f"{raw[:4]}-{raw[4:8]}-{raw[8:12]}"


def normalize_recovery_code_input(raw: str) -> str:
    return re.sub(r"[^A-Z0-9]", "", raw.upper())


def hash_recovery_code(normalized_code: str) -> Dict[str, Any]:
    salt = os.urandom(16)
    derived = hashlib.scrypt(
        normalized_code.encode("utf-8"),
        salt=salt,
        n=16384,
        r=8,
        p=1,
        maxmem=0,
        dklen=32
    )
    return {
        "id": os.urandom(16).hex(),
        "salt": salt.hex(),
        "hash": derived.hex(),
        "usedAt": None,
    }


def verify_recovery_code(normalized_input: str, record: Dict[str, Any]) -> bool:
    if record.get("usedAt") is not None:
        return False
    try:
        salt = bytes.fromhex(record["salt"])
        expected = bytes.fromhex(record["hash"])
        derived = hashlib.scrypt(
            normalized_input.encode("utf-8"),
            salt=salt,
            n=16384,
            r=8,
            p=1,
            maxmem=0,
            dklen=32
        )
        return hmac.compare_digest(derived, expected)
    except Exception:
        return False


def base64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode("ascii").rstrip("=")


def base64url_decode(s: str) -> bytes:
    padding = (4 - len(s) % 4) % 4
    return base64.urlsafe_b64decode(s + ("=" * padding))


class DevAuthConfig:
    def __init__(self):
        self.owner_email: Optional[str] = None
        self.password_hash: Optional[str] = None
        self.totp_encryption_key: Optional[bytes] = None
        self.env_totp_encrypted: Optional[str] = None
        self.session_secret: Optional[str] = None
        self.state_dir: str = ""
        self.has_custom_state_dir: bool = False
        self.ready: bool = False
        self.errors: List[str] = []
        self.reload()

    def reload(self):
        self.errors = []
        raw_email = (os.getenv("DEV_OWNER_EMAIL") or "").strip()
        normalized_email = normalize_email(raw_email)
        if not raw_email:
            self.errors.append("DEV_OWNER_EMAIL is missing.")
        elif not EMAIL_REGEX.match(normalized_email):
            self.errors.append("DEV_OWNER_EMAIL is not a valid email address.")
        elif normalized_email != ALLOWED_OWNER_EMAIL:
            self.errors.append(f"DEV_OWNER_EMAIL must be {ALLOWED_OWNER_EMAIL}.")
        else:
            self.owner_email = normalized_email

        raw_pwd = (os.getenv("DEV_OWNER_PASSWORD_HASH") or "").strip()
        if not raw_pwd:
            self.errors.append("DEV_OWNER_PASSWORD_HASH is missing.")
        else:
            parts = raw_pwd.split("$")
            if len(parts) != 3 or parts[0] != "scrypt" or len(parts[1]) < 32 or len(parts[2]) != 128:
                self.errors.append("DEV_OWNER_PASSWORD_HASH must be in scrypt$<saltHex>$<hashHex> format.")
            else:
                self.password_hash = raw_pwd

        raw_enc = (os.getenv("DEV_TOTP_ENCRYPTION_KEY") or "").strip()
        if not raw_enc:
            self.errors.append("DEV_TOTP_ENCRYPTION_KEY is missing.")
        else:
            parsed_enc = parse_encryption_key(raw_enc)
            if not parsed_enc:
                self.errors.append("DEV_TOTP_ENCRYPTION_KEY must decode to exactly 32 bytes.")
            else:
                self.totp_encryption_key = parsed_enc

        raw_sess = (os.getenv("DEV_SESSION_SECRET") or "").strip()
        if not raw_sess:
            self.errors.append("DEV_SESSION_SECRET is missing.")
        elif len(raw_sess.encode("utf-8")) < 32:
            self.errors.append("DEV_SESSION_SECRET must be at least 32 bytes long.")
        else:
            self.session_secret = raw_sess

        raw_env_totp = (os.getenv("DEV_TOTP_SECRET_ENCRYPTED") or "").strip()
        if raw_env_totp:
            if not self.totp_encryption_key:
                self.errors.append("DEV_TOTP_SECRET_ENCRYPTED cannot be verified without DEV_TOTP_ENCRYPTION_KEY.")
            elif AESGCM:
                try:
                    plain = decrypt_totp_secret(raw_env_totp, self.totp_encryption_key)
                    decode_base32(plain)
                    if len(plain) < 16:
                        self.errors.append("DEV_TOTP_SECRET_ENCRYPTED decoded to an invalid short secret.")
                    else:
                        self.env_totp_encrypted = raw_env_totp
                except Exception:
                    self.errors.append("DEV_TOTP_SECRET_ENCRYPTED failed decryption or Base32 validation.")

        custom_dir = (os.getenv("DEV_AUTH_STATE_DIR") or os.getenv("DEV_STATE_DIR") or "").strip()
        self.has_custom_state_dir = bool(custom_dir)
        self.state_dir = os.path.abspath(custom_dir if custom_dir else ".omnidrop-dev-state")
        self.ready = len(self.errors) == 0


cfg = DevAuthConfig()


class DevStateManager:
    def __init__(self, state_dir: str):
        self.state_dir = state_dir
        self.state_file = os.path.join(self.state_dir, "dev-auth-state.json")
        self._cache = self._load()

    def _empty(self) -> Dict[str, Any]:
        return {
            "totpSecretEncrypted": None,
            "enrolledAt": None,
            "lastAcceptedTotpStep": -1,
            "recoveryCodes": [],
            "revokedBeforeAt": 0,
            "sessions": [],
        }

    def _load(self) -> Dict[str, Any]:
        state = self._empty()
        if os.path.exists(self.state_file):
            try:
                with open(self.state_file, "r", encoding="utf-8") as f:
                    data = json.load(f)
                    if isinstance(data, dict):
                        state["totpSecretEncrypted"] = data.get("totpSecretEncrypted")
                        state["enrolledAt"] = data.get("enrolledAt")
                        state["lastAcceptedTotpStep"] = data.get("lastAcceptedTotpStep", -1)
                        state["recoveryCodes"] = data.get("recoveryCodes", [])
                        state["revokedBeforeAt"] = data.get("revokedBeforeAt", 0)
                        state["sessions"] = data.get("sessions", [])
            except Exception:
                pass

        if cfg.env_totp_encrypted and not state["totpSecretEncrypted"]:
            state["totpSecretEncrypted"] = cfg.env_totp_encrypted
            if not state["enrolledAt"]:
                state["enrolledAt"] = 1
        return state

    def get(self) -> Dict[str, Any]:
        return self._cache

    def save(self, next_state: Dict[str, Any]):
        now = int(time.time() * 1000)
        prune_cutoff = now - 7 * 24 * 3600 * 1000
        next_state["sessions"] = [
            s for s in next_state.get("sessions", []) if s.get("expiresAt", 0) > prune_cutoff
        ][-50:]
        self._cache = next_state
        try:
            os.makedirs(self.state_dir, exist_ok=True)
            tmp = f"{self.state_file}.{os.urandom(6).hex()}.tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(next_state, f, indent=2)
            os.replace(tmp, self.state_file)
        except Exception as e:
            print(f"[OmniDrop DevAuth] Warning: Unable to save state: {e}")


state_mgr = DevStateManager(cfg.state_dir)

# Volatile in-memory challenge & rate limit tracking
pending_challenges: Dict[str, Dict[str, Any]] = {}
rate_limits: Dict[str, Dict[str, Any]] = {}


def check_rate_limit(key: str) -> Tuple[bool, int]:
    now = int(time.time() * 1000)
    b = rate_limits.get(key)
    if not b:
        return True, 0
    if b["lockedUntil"] > now:
        return False, max(1, math.ceil((b["lockedUntil"] - now) / 1000))
    if now - b["firstFailureAt"] > 15 * 60 * 1000:
        rate_limits.pop(key, None)
        return True, 0
    return True, 0


def record_auth_failure(key: str, max_failures: int = 5):
    now = int(time.time() * 1000)
    b = rate_limits.get(key)
    if not b or now - b["firstFailureAt"] > 15 * 60 * 1000:
        rate_limits[key] = {"failures": 1, "firstFailureAt": now, "lockedUntil": 0}
        return
    b["failures"] += 1
    if b["failures"] >= max_failures:
        exp = min(4, b["failures"] - max_failures)
        lockout = min(15 * 60 * 1000, 60 * 1000 * (2 ** exp))
        b["lockedUntil"] = now + lockout
    rate_limits[key] = b


def clear_rate_limit(key: str):
    rate_limits.pop(key, None)


def sign_token(payload: Dict[str, Any]) -> str:
    if not cfg.session_secret:
        raise ValueError("DEV_SESSION_SECRET not configured")
    payload_raw = json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8")
    payload_b64 = base64url_encode(payload_raw)
    sig_raw = hmac.new(cfg.session_secret.encode("utf-8"), payload_b64.encode("ascii"), hashlib.sha256).digest()
    sig_b64 = base64url_encode(sig_raw)
    return f"{payload_b64}.{sig_b64}"


def verify_signed_token(token: str) -> Optional[Dict[str, Any]]:
    if not token or "." not in token or not cfg.session_secret:
        return None
    try:
        payload_b64, sig_b64 = token.split(".", 1)
        expected_sig = base64url_encode(
            hmac.new(cfg.session_secret.encode("utf-8"), payload_b64.encode("ascii"), hashlib.sha256).digest()
        )
        if not hmac.compare_digest(sig_b64, expected_sig):
            return None
        return json.loads(base64url_decode(payload_b64).decode("utf-8"))
    except Exception:
        return None


def get_persistence_mode() -> str:
    if cfg.has_custom_state_dir:
        return "persistent_disk"
    if cfg.env_totp_encrypted:
        return "env_totp_hybrid"
    return "ephemeral"


def is_enrolled() -> bool:
    st = state_mgr.get()
    return bool(st.get("totpSecretEncrypted") or cfg.env_totp_encrypted)


def get_active_encrypted_totp() -> Optional[str]:
    st = state_mgr.get()
    return st.get("totpSecretEncrypted") or cfg.env_totp_encrypted


def build_session_payload(session: Dict[str, Any]) -> Dict[str, Any]:
    now = int(time.time() * 1000)
    st = state_mgr.get()
    active_recovery = len([c for c in st.get("recoveryCodes", []) if c.get("usedAt") is None])
    total_recovery = len(st.get("recoveryCodes", []))
    active_sessions = len([
        s for s in st.get("sessions", [])
        if s.get("revokedAt") is None and s.get("expiresAt", 0) > now and s.get("issuedAt", 0) > st.get("revokedBeforeAt", 0)
    ])
    return {
        "authenticated": True,
        "session": {
            "id": session["id"],
            "email": session["email"],
            "issuedAt": session["issuedAt"],
            "expiresAt": session["expiresAt"],
            "remainingSeconds": max(0, int((session["expiresAt"] - now) // 1000)),
            "clientType": session.get("clientType", "web"),
            "userAgentHint": session.get("userAgentHint", ""),
        },
        "security": {
            "totpEnrolled": is_enrolled(),
            "persistenceMode": get_persistence_mode(),
            "remainingRecoveryCodes": active_recovery,
            "totalRecoveryCodes": total_recovery,
            "sessionTtlHours": 72,
            "rateLimitEnabled": True,
            "activeSessionsCount": active_sessions,
        },
    }


def authenticate_request(request: Request) -> Tuple[bool, Optional[Dict[str, Any]]]:
    auth_header = request.headers.get("authorization", "")
    bearer_token = None
    if auth_header.lower().startswith("bearer "):
        bearer_token = auth_header[7:].strip()

    cookie_token = request.cookies.get(DEV_SESSION_COOKIE_NAME)
    token = bearer_token or cookie_token
    if not token:
        return False, None

    decoded = verify_signed_token(token)
    if not decoded or decoded.get("kind") != "dev_session" or not decoded.get("sid"):
        return False, None

    now = int(time.time() * 1000)
    st = state_mgr.get()
    sid = decoded["sid"]

    session = next((s for s in st.get("sessions", []) if s.get("id") == sid), None)
    if not session:
        return False, None
    if session.get("revokedAt") is not None or session.get("expiresAt", 0) <= now:
        return False, None
    if session.get("issuedAt", 0) <= st.get("revokedBeforeAt", 0):
        return False, None

    return True, session


def issue_session(request: Request, client_platform: Optional[str]) -> Tuple[str, Dict[str, Any]]:
    now = int(time.time() * 1000)
    sid = os.urandom(16).hex()
    client_type = "android" if client_platform == "android" else "web"
    ua = (request.headers.get("user-agent") or "")[:100]

    session = {
        "id": sid,
        "email": cfg.owner_email or ALLOWED_OWNER_EMAIL,
        "clientType": client_type,
        "issuedAt": now,
        "expiresAt": now + SESSION_TTL_MS,
        "revokedAt": None,
        "userAgentHint": ua,
    }

    token = sign_token({
        "kind": "dev_session",
        "sid": sid,
        "sub": session["email"],
        "exp": session["expiresAt"],
        "plt": client_type,
    })

    st = state_mgr.get()
    sessions = st.get("sessions", [])
    sessions.append(session)
    st["sessions"] = sessions
    state_mgr.save(st)

    return token, session


def set_session_cookie(response: Response, token: str, is_https: bool = True):
    response.set_cookie(
        key=DEV_SESSION_COOKIE_NAME,
        value=token,
        max_age=72 * 3600,
        httponly=True,
        secure=is_https,
        samesite="lax",
        path="/",
    )


def clear_session_cookie(response: Response):
    response.delete_cookie(
        key=DEV_SESSION_COOKIE_NAME,
        path="/",
    )
    response.delete_cookie(
        key=DEV_SESSION_COOKIE_NAME,
        path="/api/dev",
    )


# ---------------------------------------------------------------------------
# FastAPI Router
# ---------------------------------------------------------------------------
dev_auth_router = APIRouter(tags=["Developer Authentication"])


class LoginRequest(BaseModel):
    email: str
    password: str


class EnrollTotpRequest(BaseModel):
    pendingToken: str
    code: str
    clientPlatform: Optional[str] = "web"


class VerifyTotpRequest(BaseModel):
    pendingToken: str
    code: str
    clientPlatform: Optional[str] = "web"


class RecoveryRequest(BaseModel):
    pendingToken: str
    recoveryCode: str
    clientPlatform: Optional[str] = "web"


class RegenerateCodesRequest(BaseModel):
    code: str


@dev_auth_router.get("/status")
async def dev_auth_status(request: Request):
    if not cfg.ready:
        return {
            "ready": False,
            "enrolled": False,
            "authenticated": False,
            "persistenceMode": get_persistence_mode(),
        }
    auth_ok, _ = authenticate_request(request)
    return {
        "ready": True,
        "enrolled": is_enrolled(),
        "authenticated": auth_ok,
        "ownerEmailHint": ALLOWED_OWNER_EMAIL,
        "persistenceMode": get_persistence_mode(),
    }


@dev_auth_router.post("/login")
async def dev_auth_login(payload: LoginRequest, request: Request):
    if not cfg.ready:
        raise HTTPException(status_code=503, detail="Developer authentication is not configured.")

    client_ip = request.client.host if request.client else "unknown"
    key = f"login:{client_ip}"
    allowed, retry_after = check_rate_limit(key)
    if not allowed:
        return Response(
            content=json.dumps({"error": f"Too many login attempts. Try again in {retry_after}s."}),
            status_code=429,
            media_type="application/json",
            headers={"Retry-After": str(retry_after)},
        )

    clean_email = normalize_email(payload.email)
    password = payload.password
    if not clean_email or not password:
        record_auth_failure(key)
        raise HTTPException(status_code=400, detail="Email and password are required.")

    expected_email = cfg.owner_email or ALLOWED_OWNER_EMAIL
    email_ok = hmac.compare_digest(clean_email, expected_email)
    pwd_ok = bool(cfg.password_hash) and verify_password_scrypt(password, cfg.password_hash)

    if not email_ok or not pwd_ok:
        record_auth_failure(key)
        raise HTTPException(status_code=401, detail="Invalid owner credentials.")

    clear_rate_limit(key)
    now = int(time.time() * 1000)
    pid = os.urandom(16).hex()
    expires_at = now + PENDING_AUTH_TTL_MS

    enrolled = is_enrolled()
    if not enrolled:
        secret_b32 = generate_base32_secret(20)
        otpauth = (
            f"otpauth://totp/OmniDrop:{expected_email}"
            f"?secret={secret_b32}&issuer=OmniDrop&algorithm=SHA1&digits={TOTP_DIGITS}&period={TOTP_PERIOD_SECONDS}"
        )

        qr_data_url = ""
        if qrcode:
            try:
                qr = qrcode.QRCode(version=1, box_size=8, border=2)
                qr.add_data(otpauth)
                qr.make(fit=True)
                img = qr.make_image(fill_color="black", back_color="white")
                buf = io.BytesIO()
                img.save(buf, format="PNG")
                qr_data_url = "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")
            except Exception:
                qr_data_url = ""

        pending_challenges[pid] = {
            "id": pid,
            "email": expected_email,
            "mode": "enroll_totp",
            "pendingSecretBase32": secret_b32,
            "createdAt": now,
            "expiresAt": expires_at,
            "consumed": False,
        }
        pending_token = sign_token({"kind": "pending_2fa", "pid": pid, "exp": expires_at})
        return {
            "step": "enroll_totp",
            "pendingToken": pending_token,
            "expiresAt": expires_at,
            "manualKey": secret_b32,
            "otpauthUrl": otpauth,
            "qrDataUrl": qr_data_url,
        }

    pending_challenges[pid] = {
        "id": pid,
        "email": expected_email,
        "mode": "verify_totp",
        "pendingSecretBase32": None,
        "createdAt": now,
        "expiresAt": expires_at,
        "consumed": False,
    }
    pending_token = sign_token({"kind": "pending_2fa", "pid": pid, "exp": expires_at})
    st = state_mgr.get()
    has_recovery = any(c.get("usedAt") is None for c in st.get("recoveryCodes", []))
    return {
        "step": "verify_totp",
        "pendingToken": pending_token,
        "expiresAt": expires_at,
        "hasRecoveryCodes": has_recovery,
    }


@dev_auth_router.post("/totp/enroll")
async def dev_auth_totp_enroll(payload: EnrollTotpRequest, request: Request, response: Response):
    if not cfg.ready:
        raise HTTPException(status_code=503, detail="Developer authentication is not configured.")

    client_ip = request.client.host if request.client else "unknown"
    key = f"totp_enroll:{client_ip}"
    allowed, retry_after = check_rate_limit(key)
    if not allowed:
        return Response(
            content=json.dumps({"error": f"Too many verification attempts. Try again in {retry_after}s."}),
            status_code=429,
            media_type="application/json",
            headers={"Retry-After": str(retry_after)},
        )

    if is_enrolled():
        raise HTTPException(status_code=409, detail="Authenticator TOTP is already enrolled.")

    decoded = verify_signed_token(payload.pendingToken)
    pid = decoded.get("pid") if decoded else None
    challenge = pending_challenges.get(pid) if pid else None
    now = int(time.time() * 1000)

    if (
        not challenge
        or challenge.get("consumed")
        or challenge.get("expiresAt", 0) <= now
        or challenge.get("mode") != "enroll_totp"
        or not challenge.get("pendingSecretBase32")
    ):
        record_auth_failure(key)
        raise HTTPException(status_code=401, detail="Enrollment session expired. Sign in again.")

    valid, step, _ = verify_totp_code(challenge["pendingSecretBase32"], payload.code, now, -1)
    if not valid:
        record_auth_failure(key)
        raise HTTPException(
            status_code=401,
            detail="Invalid 6-digit authenticator code. Confirm your device clock and try again.",
        )

    clear_rate_limit(key)
    challenge["consumed"] = True
    pending_challenges.pop(pid, None)

    encrypted = encrypt_totp_secret(challenge["pendingSecretBase32"], cfg.totp_encryption_key)
    plain_codes = []
    hashed_codes = []
    for _ in range(RECOVERY_CODE_COUNT):
        code_str = generate_random_recovery_code_string()
        plain_codes.append(code_str)
        hashed_codes.append(hash_recovery_code(normalize_recovery_code_input(code_str)))

    st = state_mgr.get()
    st["totpSecretEncrypted"] = encrypted
    st["enrolledAt"] = now
    st["lastAcceptedTotpStep"] = step
    st["recoveryCodes"] = hashed_codes
    state_mgr.save(st)

    token, session = issue_session(request, payload.clientPlatform)
    if session["clientType"] == "web":
        set_session_cookie(response, token)

    data = build_session_payload(session)
    if session["clientType"] == "android":
        data["token"] = token
    data["recoveryCodes"] = plain_codes
    data["encryptedTotpBackup"] = encrypted
    return data


@dev_auth_router.post("/totp/verify")
async def dev_auth_totp_verify(payload: VerifyTotpRequest, request: Request, response: Response):
    if not cfg.ready:
        raise HTTPException(status_code=503, detail="Developer authentication is not configured.")

    client_ip = request.client.host if request.client else "unknown"
    key = f"totp_verify:{client_ip}"
    allowed, retry_after = check_rate_limit(key)
    if not allowed:
        return Response(
            content=json.dumps({"error": f"Too many verification attempts. Try again in {retry_after}s."}),
            status_code=429,
            media_type="application/json",
            headers={"Retry-After": str(retry_after)},
        )

    decoded = verify_signed_token(payload.pendingToken)
    pid = decoded.get("pid") if decoded else None
    challenge = pending_challenges.get(pid) if pid else None
    now = int(time.time() * 1000)

    if (
        not challenge
        or challenge.get("consumed")
        or challenge.get("expiresAt", 0) <= now
        or challenge.get("mode") != "verify_totp"
    ):
        record_auth_failure(key)
        raise HTTPException(status_code=401, detail="Verification challenge expired. Sign in again.")

    encrypted = get_active_encrypted_totp()
    if not encrypted or not cfg.totp_encryption_key:
        raise HTTPException(status_code=503, detail="TOTP secret is not configured.")

    try:
        secret_b32 = decrypt_totp_secret(encrypted, cfg.totp_encryption_key)
    except Exception:
        raise HTTPException(status_code=503, detail="Failed to decrypt stored TOTP configuration.")

    st = state_mgr.get()
    valid, step, replayed = verify_totp_code(secret_b32, payload.code, now, st.get("lastAcceptedTotpStep", -1))
    if not valid:
        record_auth_failure(key)
        if replayed:
            raise HTTPException(
                status_code=401,
                detail="This authenticator code was already used. Wait for the next 30-second code.",
            )
        raise HTTPException(status_code=401, detail="Invalid 6-digit authenticator code.")

    clear_rate_limit(key)
    challenge["consumed"] = True
    pending_challenges.pop(pid, None)

    st["lastAcceptedTotpStep"] = step
    state_mgr.save(st)

    token, session = issue_session(request, payload.clientPlatform)
    if session["clientType"] == "web":
        set_session_cookie(response, token)

    data = build_session_payload(session)
    if session["clientType"] == "android":
        data["token"] = token
    return data


@dev_auth_router.post("/recovery")
async def dev_auth_recovery(payload: RecoveryRequest, request: Request, response: Response):
    if not cfg.ready:
        raise HTTPException(status_code=503, detail="Developer authentication is not configured.")

    client_ip = request.client.host if request.client else "unknown"
    key = f"recovery:{client_ip}"
    allowed, retry_after = check_rate_limit(key)
    if not allowed:
        return Response(
            content=json.dumps({"error": f"Too many recovery attempts. Try again in {retry_after}s."}),
            status_code=429,
            media_type="application/json",
            headers={"Retry-After": str(retry_after)},
        )

    decoded = verify_signed_token(payload.pendingToken)
    pid = decoded.get("pid") if decoded else None
    challenge = pending_challenges.get(pid) if pid else None
    now = int(time.time() * 1000)

    if (
        not challenge
        or challenge.get("consumed")
        or challenge.get("expiresAt", 0) <= now
        or challenge.get("mode") != "verify_totp"
    ):
        record_auth_failure(key)
        raise HTTPException(status_code=401, detail="Verification challenge expired. Sign in again.")

    normalized = normalize_recovery_code_input(payload.recoveryCode)
    if len(normalized) < 8:
        record_auth_failure(key)
        raise HTTPException(status_code=400, detail="Invalid recovery code format.")

    st = state_mgr.get()
    matched_idx = -1
    for idx, rec in enumerate(st.get("recoveryCodes", [])):
        if verify_recovery_code(normalized, rec):
            matched_idx = idx
            break

    if matched_idx == -1:
        record_auth_failure(key)
        raise HTTPException(status_code=401, detail="Invalid or already used recovery code.")

    clear_rate_limit(key)
    challenge["consumed"] = True
    pending_challenges.pop(pid, None)

    st["recoveryCodes"][matched_idx]["usedAt"] = now
    state_mgr.save(st)

    token, session = issue_session(request, payload.clientPlatform)
    if session["clientType"] == "web":
        set_session_cookie(response, token)

    data = build_session_payload(session)
    if session["clientType"] == "android":
        data["token"] = token
    return data


@dev_auth_router.get("/session")
@dev_auth_router.get("/verify")
async def dev_auth_session(request: Request):
    auth_ok, session = authenticate_request(request)
    if not auth_ok or not session:
        raise HTTPException(status_code=401, detail="Unauthorized")
    return build_session_payload(session)


@dev_auth_router.post("/logout")
async def dev_auth_logout(request: Request, response: Response):
    auth_ok, session = authenticate_request(request)
    if auth_ok and session:
        now = int(time.time() * 1000)
        st = state_mgr.get()
        for s in st.get("sessions", []):
            if s.get("id") == session["id"]:
                s["revokedAt"] = now
        state_mgr.save(st)
    clear_session_cookie(response)
    return {"ok": True}


@dev_auth_router.get("/sessions")
async def dev_auth_list_sessions(request: Request):
    auth_ok, session = authenticate_request(request)
    if not auth_ok or not session:
        raise HTTPException(status_code=401, detail="Unauthorized")

    now = int(time.time() * 1000)
    st = state_mgr.get()
    out = []
    for s in st.get("sessions", []):
        if s.get("revokedAt") is None and s.get("expiresAt", 0) > now and s.get("issuedAt", 0) > st.get("revokedBeforeAt", 0):
            out.append({
                "id": s["id"],
                "email": s["email"],
                "clientType": s.get("clientType", "web"),
                "issuedAt": s["issuedAt"],
                "expiresAt": s["expiresAt"],
                "remainingSeconds": max(0, int((s["expiresAt"] - now) // 1000)),
                "userAgentHint": s.get("userAgentHint", ""),
                "isCurrent": s["id"] == session["id"],
            })
    out.sort(key=lambda x: x["issuedAt"], reverse=True)
    return {"sessions": out}


@dev_auth_router.post("/sessions/revoke-all")
async def dev_auth_revoke_all(request: Request, response: Response):
    auth_ok, session = authenticate_request(request)
    if not auth_ok or not session:
        raise HTTPException(status_code=401, detail="Unauthorized")

    now = int(time.time() * 1000)
    st = state_mgr.get()
    revoked_count = 0
    for s in st.get("sessions", []):
        if s.get("revokedAt") is None and s.get("expiresAt", 0) > now:
            revoked_count += 1
            s["revokedAt"] = now
    st["revokedBeforeAt"] = now
    state_mgr.save(st)
    clear_session_cookie(response)
    return {"ok": True, "revokedCount": revoked_count}


@dev_auth_router.post("/recovery-codes/regenerate")
async def dev_auth_regenerate_recovery_codes(payload: RegenerateCodesRequest, request: Request):
    auth_ok, session = authenticate_request(request)
    if not auth_ok or not session:
        raise HTTPException(status_code=401, detail="Unauthorized")

    encrypted = get_active_encrypted_totp()
    if not encrypted or not cfg.totp_encryption_key:
        raise HTTPException(status_code=400, detail="Authenticator TOTP must be enrolled first.")

    try:
        secret_b32 = decrypt_totp_secret(encrypted, cfg.totp_encryption_key)
    except Exception:
        raise HTTPException(status_code=503, detail="Failed to decrypt stored TOTP configuration.")

    now = int(time.time() * 1000)
    st = state_mgr.get()
    valid, step, replayed = verify_totp_code(secret_b32, payload.code, now, st.get("lastAcceptedTotpStep", -1))
    if not valid:
        if replayed:
            raise HTTPException(
                status_code=401,
                detail="This authenticator code was already used. Wait for the next 30-second code.",
            )
        raise HTTPException(
            status_code=401,
            detail="Enter a valid current 6-digit authenticator code to regenerate recovery codes.",
        )

    plain_codes = []
    hashed_codes = []
    for _ in range(RECOVERY_CODE_COUNT):
        code_str = generate_random_recovery_code_string()
        plain_codes.append(code_str)
        hashed_codes.append(hash_recovery_code(normalize_recovery_code_input(code_str)))

    st["lastAcceptedTotpStep"] = step
    st["recoveryCodes"] = hashed_codes
    state_mgr.save(st)

    return {
        "ok": True,
        "recoveryCodes": plain_codes,
        "remainingRecoveryCodes": len(plain_codes),
    }


@dev_auth_router.get("/diagnostics")
async def dev_auth_diagnostics(request: Request):
    auth_ok, session = authenticate_request(request)
    if not auth_ok or not session:
        raise HTTPException(status_code=401, detail="Unauthorized")

    now = int(time.time() * 1000)
    st = state_mgr.get()
    active_sessions = len([
        s for s in st.get("sessions", [])
        if s.get("revokedAt") is None and s.get("expiresAt", 0) > now and s.get("issuedAt", 0) > st.get("revokedBeforeAt", 0)
    ])

    return {
        **build_session_payload(session),
        "server": {
            "nodeVersion": "FastAPI (Python 3)",
            "platform": os.name,
            "uptimeSeconds": 0,
            "environment": os.getenv("ENVIRONMENT", "production"),
            "ytdlpReady": True,
            "apiKeyProtectionEnabled": bool((os.getenv("APP_API_KEY") or "").strip()),
            "envHealth": {
                "ownerEmailConfigured": bool(cfg.owner_email),
                "passwordHashConfigured": bool(cfg.password_hash),
                "totpEncryptionKeyConfigured": bool(cfg.totp_encryption_key),
                "sessionSecretConfigured": bool(cfg.session_secret),
                "envTotpSeeded": bool(cfg.env_totp_encrypted),
                "persistentStateDirConfigured": cfg.has_custom_state_dir,
            },
            "activeSessionsCount": active_sessions,
            "enrolledAt": st.get("enrolledAt"),
        },
    }
