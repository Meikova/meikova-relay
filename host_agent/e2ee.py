"""
Meikova Relay Enterprise - Zero-Knowledge End-to-End Encryption (E2EE v1).

Provides Perfect Forward Secrecy (ECDH P-256), Room-PIN-bound HKDF-SHA256 key
derivation, directional AES-256-GCM authenticated encryption, 64-packet sliding
anti-replay window, Short Authentication String (SAS) MITM verification, and
WebRTC DTLS SDP fingerprint HMAC binding.

Wire format for encrypted binary packets (MKE1):
  Bytes  0..3 : Magic b"MKE1"
  Bytes  4..5 : Routing flags (uint16 BE: 0x01=keyframe, 0x02=audio, 0x04=delta, 0x08=input)
  Bytes  6..7 : Protocol version (uint16 BE: 0x0001)
  Bytes  8..15: Monotonic sequence number (uint64 BE)
  Bytes 16..  : AES-256-GCM(key, nonce=dir4||seq8, plaintext, aad=header[0..16])
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import re
import struct
import threading
from typing import Any, Dict, Optional, Tuple

try:
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    from cryptography.hazmat.primitives.kdf.hkdf import HKDF
    CRYPTO_AVAILABLE = True
except ImportError:
    ec = None
    AESGCM = None
    HKDF = None
    hashes = None
    serialization = None
    CRYPTO_AVAILABLE = False

MKE1_MAGIC = b"MKE1"
MKE1_VERSION = 1
MKE1_HEADER = struct.Struct(">4sHHQ")  # magic(4), flags(2), version(2), seq(8) = 16 bytes

FLAG_KEYFRAME = 0x01
FLAG_AUDIO = 0x02
FLAG_DELTA = 0x04
FLAG_INPUT = 0x08

_DIR_H2C = b"H2C\x00"
_DIR_C2H = b"C2H\x00"

# Sensitive JSON message types always wrapped in E2EE when session is active
E2EE_SENSITIVE_H2C_TYPES = frozenset({
    "clipboard_sync",
    "clipboard_image",
    "terminal_output",
    "file_list_response",
    "file_download_chunk",
    "chat_message",
    "unlock_workstation_response",
    "tunnel_data",
})

_SDP_FP_RE = re.compile(r"^a=fingerprint:(\S+\s+\S+)", re.MULTILINE | re.IGNORECASE)


def extract_sdp_fingerprint(sdp: str) -> str:
    """Extracts normalized primary DTLS fingerprint line from an SDP offer/answer."""
    if not sdp:
        return ""
    m = _SDP_FP_RE.search(str(sdp))
    return m.group(1).strip().lower() if m else ""


def classify_outbound_frame_flags(frame_bytes: bytes) -> int:
    """Classifies routing flags for Relay fast-path without exposing plaintext payload."""
    n = len(frame_bytes)
    if n >= 8 and frame_bytes[:4] == b"MKA1":
        return FLAG_AUDIO
    if n >= 10 and frame_bytes[:4] == b"MKD1":
        return FLAG_DELTA
    if n >= 14 and frame_bytes[:4] == b"MKV1":
        return FLAG_KEYFRAME if (frame_bytes[5] & 0x01) else FLAG_DELTA
    if n == 4 and frame_bytes == b"MKR0":
        return FLAG_DELTA
    # Full JPEG / keyframe
    return FLAG_KEYFRAME


class _ReplayWindow:
    """64-packet sliding anti-replay window (rejects duplicates and stale replayed counters)."""

    def __init__(self):
        self._highest = 0
        self._bitmap = 0

    def accept(self, seq: int) -> bool:
        if seq <= 0:
            return False
        if seq > self._highest:
            shift = seq - self._highest
            if shift >= 64:
                self._bitmap = 1
            else:
                self._bitmap = ((self._bitmap << shift) | 1) & ((1 << 64) - 1)
            self._highest = seq
            return True
        delta = self._highest - seq
        if delta >= 64:
            return False
        mask = 1 << delta
        if self._bitmap & mask:
            return False
        self._bitmap |= mask
        return True


class E2EESession:
    """Per-session Host-side E2EE state (ECDH P-256 + PIN-bound HKDF-SHA256 + AES-256-GCM)."""

    def __init__(self, key_h2c: bytes, key_c2h: bytes, sas_code: str, host_pub_b64: str, host_salt_b64: str):
        self._key_h2c_raw = key_h2c
        self._key_c2h_raw = key_c2h
        self._aes_h2c = AESGCM(key_h2c)
        self._aes_c2h = AESGCM(key_c2h)
        self.sas_code = sas_code
        self.host_pub_b64 = host_pub_b64
        self.host_salt_b64 = host_salt_b64
        self._tx_seq = 0
        self._tx_lock = threading.Lock()
        self._rx_bin_window = _ReplayWindow()
        self._rx_json_window = _ReplayWindow()
        self._rx_lock = threading.Lock()

    @classmethod
    def negotiate_from_client(
        cls,
        client_pub_b64: str,
        client_salt_b64: str,
        room_id: str,
        pin: str,
    ) -> "E2EESession":
        if not CRYPTO_AVAILABLE:
            raise RuntimeError("cryptography library is not available")
        client_pub_raw = base64.b64decode(client_pub_b64)
        client_salt = base64.b64decode(client_salt_b64)
        if len(client_pub_raw) != 65 or client_pub_raw[0] != 0x04:
            raise ValueError("Invalid client ECDH P-256 public key")
        if len(client_salt) < 12 or len(client_salt) > 64:
            raise ValueError("Invalid client E2EE salt length")

        client_pub = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), client_pub_raw)
        host_priv = ec.generate_private_key(ec.SECP256R1())
        host_pub_raw = host_priv.public_key().public_bytes(
            serialization.Encoding.X962,
            serialization.PublicFormat.UncompressedPoint,
        )
        host_salt = os.urandom(16)
        shared_secret = host_priv.exchange(ec.ECDH(), client_pub)

        # Bind derived keys to room_id + pin so unauthorized peers cannot derive valid session keys
        pin_binding = hashlib.sha256(f"meikova-e2ee-pin-v1:{room_id}:{pin}".encode("utf-8")).digest()
        ikm = shared_secret + pin_binding
        combined_salt = host_salt + client_salt

        key_h2c = HKDF(
            algorithm=hashes.SHA256(),
            length=32,
            salt=combined_salt,
            info=b"meikova-e2ee-v1-h2c",
        ).derive(ikm)
        key_c2h = HKDF(
            algorithm=hashes.SHA256(),
            length=32,
            salt=combined_salt,
            info=b"meikova-e2ee-v1-c2h",
        ).derive(ikm)
        sas_raw = HKDF(
            algorithm=hashes.SHA256(),
            length=4,
            salt=combined_salt,
            info=b"meikova-e2ee-v1-sas",
        ).derive(ikm)
        sas_hex = sas_raw.hex().upper()
        sas_code = f"{sas_hex[:4]}-{sas_hex[4:8]}"

        return cls(
            key_h2c=key_h2c,
            key_c2h=key_c2h,
            sas_code=sas_code,
            host_pub_b64=base64.b64encode(host_pub_raw).decode("ascii"),
            host_salt_b64=base64.b64encode(host_salt).decode("ascii"),
        )

    def _next_tx_seq(self) -> int:
        with self._tx_lock:
            self._tx_seq += 1
            return self._tx_seq

    def encrypt_binary(self, plaintext: bytes, flags: Optional[int] = None) -> bytes:
        """Encrypts an outbound Host -> Client binary frame into MKE1 format."""
        pkt_flags = classify_outbound_frame_flags(plaintext) if flags is None else int(flags)
        seq = self._next_tx_seq()
        header = MKE1_HEADER.pack(MKE1_MAGIC, pkt_flags & 0xFFFF, MKE1_VERSION, seq)
        nonce = _DIR_H2C + struct.pack(">Q", seq)
        ct = self._aes_h2c.encrypt(nonce, plaintext, header)
        return header + ct

    def decrypt_binary(self, packet: bytes) -> bytes:
        """Decrypts and authenticates an inbound Client -> Host MKE1 binary packet (e.g. MKI1 input)."""
        if len(packet) < MKE1_HEADER.size + 16 or packet[:4] != MKE1_MAGIC:
            raise ValueError("Invalid MKE1 packet")
        _, _, version, seq = MKE1_HEADER.unpack_from(packet, 0)
        if version != MKE1_VERSION:
            raise ValueError(f"Unsupported MKE1 version: {version}")
        header = packet[:MKE1_HEADER.size]
        nonce = _DIR_C2H + struct.pack(">Q", seq)
        plaintext = self._aes_c2h.decrypt(nonce, packet[MKE1_HEADER.size:], header)
        with self._rx_lock:
            if not self._rx_bin_window.accept(seq):
                raise ValueError(f"Replayed MKE1 binary packet seq={seq}")
        return plaintext

    def encrypt_json(self, obj: Dict[str, Any]) -> Dict[str, Any]:
        """Wraps an outbound Host -> Client JSON dict in an authenticated e2ee_msg envelope."""
        seq = self._next_tx_seq()
        nonce = _DIR_H2C + struct.pack(">Q", seq)
        aad = f"meikova-e2ee-json-v1:{seq}".encode("utf-8")
        raw = json.dumps(obj, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        ct = self._aes_h2c.encrypt(nonce, raw, aad)
        return {
            "type": "e2ee_msg",
            "seq": seq,
            "ct": base64.b64encode(ct).decode("ascii"),
        }

    def decrypt_json(self, envelope: Dict[str, Any]) -> Dict[str, Any]:
        """Decrypts and authenticates an inbound Client -> Host e2ee_msg envelope."""
        seq = int(envelope.get("seq") or 0)
        ct_b64 = envelope.get("ct")
        if seq <= 0 or not isinstance(ct_b64, str):
            raise ValueError("Malformed e2ee_msg envelope")
        nonce = _DIR_C2H + struct.pack(">Q", seq)
        aad = f"meikova-e2ee-json-v1:{seq}".encode("utf-8")
        ct = base64.b64decode(ct_b64)
        pt = self._aes_c2h.decrypt(nonce, ct, aad)
        with self._rx_lock:
            if not self._rx_json_window.accept(seq):
                raise ValueError(f"Replayed e2ee_msg seq={seq}")
        return json.loads(pt.decode("utf-8"))

    def sign_sdp_fingerprint(self, sdp: str, direction: str = "h2c") -> str:
        """Computes HMAC-SHA256 tag binding a WebRTC SDP DTLS fingerprint to the E2EE session."""
        fp = extract_sdp_fingerprint(sdp)
        if not fp:
            return ""
        key = self._key_h2c_raw if direction == "h2c" else self._key_c2h_raw
        return hmac.new(key, f"meikova-webrtc-fp-v1:{fp}".encode("utf-8"), hashlib.sha256).hexdigest()

    def verify_sdp_fingerprint(self, sdp: str, tag_hex: str, direction: str = "c2h") -> bool:
        """Verifies peer's WebRTC SDP DTLS fingerprint MAC to defeat Relay SDP-substitution MITM."""
        if not tag_hex or not isinstance(tag_hex, str):
            return False
        expected = self.sign_sdp_fingerprint(sdp, direction=direction)
        if not expected:
            return False
        return hmac.compare_digest(expected, tag_hex.strip().lower())
