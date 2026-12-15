"""
WebRTC P2P Direct DataChannel Bridge for Meikova Relay Host Agent.

Uses WebSocket signaling (webrtc_offer / webrtc_answer / webrtc_ice) over the
authenticated Relay room to establish a direct peer-to-peer UDP SCTP link whenever
peers share a LAN or traverse NAT via STUN:
  - rtc_media (ordered=False, maxRetransmits=0): zero-HOL-blocking transport for MKV1 motion P-frames
  - rtc_ctrl  (ordered=True): low-latency control inputs, frame_ack, reliable small MKD1,
    and MKC1-chunked full 4:4:4 / IDR keyframes (>44KB safely below 64KB SCTP limit).

Cleanly falls back to WebSocket Relay whenever aiortc is unavailable or strict NAT blocks UDP.
"""

from __future__ import annotations

import asyncio
import fractions
import json
import logging
import struct
import time
from typing import Any, Awaitable, Callable, Dict, List, Optional, Tuple

try:
    import av
except ImportError:
    av = None

try:
    from aiortc import (
        MediaStreamTrack,
        RTCConfiguration,
        RTCIceServer,
        RTCPeerConnection,
        RTCSessionDescription,
    )
    from aiortc.sdp import candidate_from_sdp
    AIORTC_AVAILABLE = True
except ImportError:
    MediaStreamTrack = object
    RTCConfiguration = None
    RTCIceServer = None
    RTCPeerConnection = None
    RTCSessionDescription = None
    candidate_from_sdp = None
    AIORTC_AVAILABLE = False

logger = logging.getLogger("MeikovaWebRTC")

FRAGMENT_MAGIC = b"MKC1"
FRAGMENT_HEADER = struct.Struct(">4sIHHI")  # magic, frame_id, chunk_idx, total_chunks, total_len
MAX_SCTP_CHUNK_SIZE = 44000
MAX_DC_BUFFERED_BYTES = 192 * 1024

DEFAULT_ICE_SERVERS = [
    {"urls": ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"]},
    {"urls": ["stun:stun.cloudflare.com:3478"]},
]


def _normalize_candidate_line(candidate_str: str) -> str:
    raw = str(candidate_str or "").strip()
    if raw.startswith("candidate:"):
        return raw[len("candidate:") :]
    return raw


class RelayVideoStreamTrack(MediaStreamTrack):
    """Native WebRTC RTP video track pulling BGRA frames zero-copy from ScreenCapture
    so browsers decode via hardware <video> compositor with built-in GCC, NACK & PLI."""

    kind = "video"

    def __init__(self, frame_provider: Callable[[], Tuple[Any, Any]], target_fps: int = 60):
        super().__init__()
        self._frame_provider = frame_provider
        self._interval = 1.0 / float(max(15, min(120, int(target_fps or 60))))
        self._start_ts: Optional[float] = None
        self._pts = 0

    async def recv(self):
        if self._start_ts is None:
            self._start_ts = time.perf_counter()
        else:
            self._pts += 1
            wait_s = (self._start_ts + self._pts * self._interval) - time.perf_counter()
            if wait_s > 0.001:
                await asyncio.sleep(wait_s)
        arr, dims = self._frame_provider()
        if arr is not None and av is not None:
            try:
                h, w = int(arr.shape[0]), int(arr.shape[1])
                w_e, h_e = max(16, w & ~1), max(16, h & ~1)
                frame = av.VideoFrame.from_ndarray(arr[:h_e, :w_e], format="bgra").reformat(format="yuv420p")
                frame.pts = int(self._pts * (90000 * self._interval))
                frame.time_base = fractions.Fraction(1, 90000)
                return frame
            except Exception:
                pass
        # Fallback tiny black frame until ScreenCapture produces first frame
        frame = av.VideoFrame(64, 64, "yuv420p")
        frame.pts = int(self._pts * (90000 * self._interval))
        frame.time_base = fractions.Fraction(1, 90000)
        return frame


class _PeerSession:
    """Tracks one client's WebRTC PeerConnection and isolated 3-plane DataChannels:
      - media_dc (rtc_media, ordered=False, maxRetransmits=0): zero-HOL video P-frames
      - rel_media_dc (rtc_media_rel, ordered=True): MKC1-chunked keyframes/4:4:4 frames (never blocks input!)
      - ctrl_dc (rtc_ctrl, ordered=True): lightweight JSON + MKI1 12-byte binary input & frame_ack ONLY
    """

    def __init__(self, session_id: str, pc: Any, media_dc: Any, ctrl_dc: Any, rel_media_dc: Any = None):
        self.session_id = session_id
        self.pc = pc
        self.media_dc = media_dc
        self.rel_media_dc = rel_media_dc
        self.ctrl_dc = ctrl_dc
        self.frame_seq = 0
        self.closed = False
        self.ice_restart_attempted = False
        self.rtp_track: Optional[Any] = None

    @property
    def media_ready(self) -> bool:
        return (
            not self.closed
            and self.media_dc is not None
            and getattr(self.media_dc, "readyState", "") == "open"
        )

    @property
    def rel_media_ready(self) -> bool:
        return (
            not self.closed
            and self.rel_media_dc is not None
            and getattr(self.rel_media_dc, "readyState", "") == "open"
        )

    @property
    def ctrl_ready(self) -> bool:
        return (
            not self.closed
            and self.ctrl_dc is not None
            and getattr(self.ctrl_dc, "readyState", "") == "open"
        )


class WebRTCP2PManager:
    """Manages Host-side WebRTC P2P connections with Trickle ICE, TURN, Native RTP track & 3-plane DataChannels."""

    def __init__(
        self,
        send_signal_cb: Callable[[Dict[str, Any]], Awaitable[None]],
        on_ctrl_message_cb: Callable[[str], Awaitable[None]],
        on_state_change_cb: Optional[Callable[[str, str], Awaitable[None]]] = None,
        ice_servers: Optional[List[Dict[str, Any]]] = None,
        on_binary_input_cb: Optional[Callable[[bytes], Awaitable[None]]] = None,
        frame_provider: Optional[Callable[[], Tuple[Any, Any]]] = None,
    ):
        self._send_signal_cb = send_signal_cb
        self._on_ctrl_message_cb = on_ctrl_message_cb
        self._on_state_change_cb = on_state_change_cb
        self._on_binary_input_cb = on_binary_input_cb
        self._frame_provider = frame_provider
        self._ice_servers = ice_servers or DEFAULT_ICE_SERVERS
        self._peers: Dict[str, _PeerSession] = {}
        self._ice_restart_used: set = set()
        self._lock = asyncio.Lock()

    def set_ice_servers(self, ice_servers: List[Dict[str, Any]]):
        if ice_servers and isinstance(ice_servers, list):
            self._ice_servers = ice_servers

    @property
    def available(self) -> bool:
        return AIORTC_AVAILABLE

    @property
    def has_ready_media_peer(self) -> bool:
        return any(p.media_ready or p.rel_media_ready for p in self._peers.values())

    def get_active_transport_mode(self) -> str:
        if any(p.rtp_track is not None and getattr(p.pc, "connectionState", "") == "connected" for p in self._peers.values()):
            return "p2p_rtp"
        if any(p.media_ready for p in self._peers.values()):
            return "p2p_direct"
        return "relay_ws"

    def _build_rtc_config(self):
        servers = []
        for entry in self._ice_servers:
            if not isinstance(entry, dict):
                continue
            urls = entry.get("urls")
            if not urls:
                continue
            kwargs: Dict[str, Any] = {"urls": urls}
            if entry.get("username"):
                kwargs["username"] = str(entry["username"])
            if entry.get("credential"):
                kwargs["credential"] = str(entry["credential"])
            if entry.get("credentialType"):
                kwargs["credentialType"] = str(entry["credentialType"])
            servers.append(RTCIceServer(**kwargs))
        return RTCConfiguration(iceServers=servers)

    async def initiate_peer(
        self,
        session_id: str = "default",
        enable_rtp_video: bool = False,
        target_fps: int = 60,
    ) -> bool:
        """Creates an RTCPeerConnection, opens isolated 3-plane DataChannels (+ optional Native RTP video track), and emits webrtc_offer."""
        if not AIORTC_AVAILABLE:
            return False

        sid = str(session_id or "default")
        async with self._lock:
            await self._close_peer_locked(sid)

            peer = None
            try:
                pc = RTCPeerConnection(self._build_rtc_config())
                media_dc = pc.createDataChannel("rtc_media", ordered=False, maxRetransmits=0)
                rel_media_dc = pc.createDataChannel("rtc_media_rel", ordered=True)
                ctrl_dc = pc.createDataChannel("rtc_ctrl", ordered=True)
                peer = _PeerSession(sid, pc, media_dc, ctrl_dc, rel_media_dc=rel_media_dc)
                if enable_rtp_video and self._frame_provider is not None and av is not None:
                    track = RelayVideoStreamTrack(self._frame_provider, target_fps=target_fps)
                    peer.rtp_track = track
                    pc.addTrack(track)
                self._wire_peer_callbacks(peer)

                offer = await pc.createOffer()
                await pc.setLocalDescription(offer)

                # Publish peer ONLY after localDescription is ready so handle_answer/handle_remote_ice never race
                self._peers[sid] = peer

                if self._send_signal_cb is not None and pc.localDescription is not None:
                    await self._send_signal_cb({
                        "type": "webrtc_offer",
                        "targetSessionId": sid,
                        "sdp": pc.localDescription.sdp,
                        "sdpType": pc.localDescription.type,
                        "iceServers": self._ice_servers,
                        "rtpVideo": bool(peer.rtp_track is not None),
                    })
                return True
            except Exception as err:
                logger.warning("Failed initializing WebRTC P2P offer for session %s: %s", sid, err)
                if peer is not None:
                    peer.closed = True
                    try:
                        await peer.pc.close()
                    except Exception:
                        pass
                await self._close_peer_locked(sid, expected_peer=peer)
                return False

    def _wire_peer_callbacks(self, peer: _PeerSession):
        pc = peer.pc

        async def _notify_state(state: str):
            if self._on_state_change_cb is not None:
                try:
                    await self._on_state_change_cb(peer.session_id, state)
                except Exception:
                    pass

        @pc.on("icecandidate")
        async def on_icecandidate(candidate):
            if candidate is not None and self._send_signal_cb is not None:
                try:
                    cand_sdp = candidate.to_sdp() if hasattr(candidate, "to_sdp") else str(candidate)
                    await self._send_signal_cb({
                        "type": "webrtc_ice",
                        "targetSessionId": peer.session_id,
                        "candidate": {
                            "candidate": f"candidate:{cand_sdp}" if not cand_sdp.startswith("candidate:") else cand_sdp,
                            "sdpMid": getattr(candidate, "sdpMid", None),
                            "sdpMLineIndex": getattr(candidate, "sdpMLineIndex", 0),
                        },
                    })
                except Exception as err:
                    logger.debug("Trickle ICE emit failed (%s): %s", peer.session_id, err)

        @pc.on("connectionstatechange")
        async def on_connectionstatechange():
            if peer.closed or self._peers.get(peer.session_id) is not peer:
                return
            st = str(getattr(pc, "connectionState", "unknown"))
            logger.info("WebRTC P2P peer %s connectionState -> %s", peer.session_id, st)
            if st == "connected":
                self._ice_restart_used.discard(peer.session_id)
            await _notify_state(st)
            if st == "failed" and peer.session_id not in self._ice_restart_used and not peer.closed:
                self._ice_restart_used.add(peer.session_id)
                peer.ice_restart_attempted = True
                logger.info("Attempting ICE restart for peer %s", peer.session_id)
                try:
                    await self.initiate_peer(
                        peer.session_id,
                        enable_rtp_video=bool(peer.rtp_track is not None),
                    )
                    return
                except Exception:
                    pass
            if st in ("failed", "closed"):
                await self.close_peer(peer.session_id, expected_peer=peer)

        @peer.media_dc.on("open")
        async def on_media_open():
            logger.info("WebRTC rtc_media DataChannel OPEN for session %s", peer.session_id)
            await _notify_state("p2p_open")

        if peer.rel_media_dc is not None:
            @peer.rel_media_dc.on("open")
            async def on_rel_media_open():
                logger.info("WebRTC rtc_media_rel DataChannel OPEN for session %s", peer.session_id)

        @peer.ctrl_dc.on("open")
        async def on_ctrl_open():
            logger.info("WebRTC rtc_ctrl DataChannel OPEN for session %s", peer.session_id)
            await _notify_state("ctrl_open")

        def _attach_msg_handler(dc):
            @dc.on("message")
            async def on_message(msg):
                if isinstance(msg, (bytes, bytearray)):
                    if self._on_binary_input_cb is not None:
                        try:
                            await self._on_binary_input_cb(bytes(msg))
                        except Exception as err:
                            logger.debug("WebRTC binary input dispatch error: %s", err)
                    return
                if isinstance(msg, str) and self._on_ctrl_message_cb is not None:
                    try:
                        await self._on_ctrl_message_cb(msg)
                    except Exception as err:
                        logger.debug("WebRTC ctrl dispatch error: %s", err)

        _attach_msg_handler(peer.ctrl_dc)
        _attach_msg_handler(peer.media_dc)
        if peer.rel_media_dc is not None:
            _attach_msg_handler(peer.rel_media_dc)

    async def handle_answer(self, session_id: str, sdp: str, sdp_type: str = "answer") -> bool:
        if not AIORTC_AVAILABLE or not sdp:
            return False
        sid = str(session_id or "default")
        peer = self._peers.get(sid) or (next(iter(self._peers.values()), None) if sid == "default" else None)
        if peer is None or peer.closed:
            return False
        try:
            desc = RTCSessionDescription(sdp=str(sdp), type=str(sdp_type or "answer"))
            await peer.pc.setRemoteDescription(desc)
            logger.info("Applied WebRTC remote answer for session %s", peer.session_id)
            return True
        except Exception as err:
            logger.warning("Failed applying WebRTC answer (%s): %s", sid, err)
            return False

    async def handle_remote_ice(self, session_id: str, candidate: Any) -> bool:
        if not AIORTC_AVAILABLE or not candidate:
            return False
        sid = str(session_id or "default")
        peer = self._peers.get(sid) or (next(iter(self._peers.values()), None) if sid == "default" else None)
        if peer is None or peer.closed:
            return False
        try:
            if isinstance(candidate, dict):
                cand_line = candidate.get("candidate", "")
                sdp_mid = candidate.get("sdpMid")
                sdp_mline_idx = candidate.get("sdpMLineIndex")
            else:
                cand_line = str(candidate)
                sdp_mid = None
                sdp_mline_idx = 0
            clean_line = _normalize_candidate_line(cand_line)
            if not clean_line:
                return True  # end-of-candidates signal
            cand = candidate_from_sdp(clean_line)
            cand.sdpMid = sdp_mid
            cand.sdpMLineIndex = int(sdp_mline_idx or 0)
            await peer.pc.addIceCandidate(cand)
            return True
        except Exception as err:
            logger.debug("Ignoring invalid ICE candidate (%s): %s", sid, err)
            return False

    def send_frame_to_peers(self, frame_bytes: bytes, reliable: bool = False) -> bool:
        """Attempts to broadcast an encoded frame via open WebRTC P2P DataChannels.
        Returns True ONLY if ALL active peers (at least 1) accepted the frame cleanly via P2P.
        Falls back to False so Relay WebSocket delivers frames seamlessly if any peer isn't P2P-ready."""
        if not frame_bytes or not self._peers:
            return False

        peers = [p for p in list(self._peers.values()) if not p.closed]
        if not peers:
            return False

        total_len = len(frame_bytes)
        all_sent = True

        for peer in peers:
            # Never send video/keyframe/JPEG payloads onto rtc_ctrl (which carries mouse/keyboard/ACK)!
            # Never fall back reliable/chunked/MKV1 payloads to unordered rtc_media (prevents GOP & MKC1 corruption!)
            use_reliable = bool(reliable or total_len > MAX_SCTP_CHUNK_SIZE)
            if use_reliable:
                dc = peer.rel_media_dc
                ready = peer.rel_media_ready
            else:
                dc = peer.media_dc
                ready = peer.media_ready
            if not ready or dc is None:
                all_sent = False
                continue

            cur_buf = int(getattr(dc, "bufferedAmount", 0) or 0)
            if cur_buf > 0 and (cur_buf + total_len) > MAX_DC_BUFFERED_BYTES:
                all_sent = False
                continue

            try:
                if total_len <= MAX_SCTP_CHUNK_SIZE:
                    dc.send(frame_bytes)
                else:
                    peer.frame_seq = (peer.frame_seq + 1) & 0xFFFFFFFF
                    fid = peer.frame_seq
                    total_chunks = (total_len + MAX_SCTP_CHUNK_SIZE - 1) // MAX_SCTP_CHUNK_SIZE
                    if total_chunks > 65535:
                        all_sent = False
                        continue
                    for idx in range(total_chunks):
                        start = idx * MAX_SCTP_CHUNK_SIZE
                        chunk = frame_bytes[start : start + MAX_SCTP_CHUNK_SIZE]
                        pkt = FRAGMENT_HEADER.pack(FRAGMENT_MAGIC, fid, idx, total_chunks, total_len) + chunk
                        dc.send(pkt)
            except Exception as err:
                logger.debug("WebRTC DataChannel send failed (%s): %s", peer.session_id, err)
                all_sent = False

        return all_sent

    def send_json_to_peers(self, obj: Dict[str, Any]) -> bool:
        """Sends lightweight control/cursor JSON over reliable rtc_ctrl P2P channel when available."""
        if not self._peers:
            return False
        payload = json.dumps(obj)
        peers = [p for p in list(self._peers.values()) if not p.closed]
        if not peers:
            return False
        sent_all = True
        for peer in peers:
            if not peer.ctrl_ready:
                sent_all = False
                continue
            try:
                peer.ctrl_dc.send(payload)
            except Exception:
                sent_all = False
        return sent_all

    async def close_peer(self, session_id: str, expected_peer: Optional[_PeerSession] = None):
        sid = str(session_id or "default")
        async with self._lock:
            await self._close_peer_locked(sid, expected_peer=expected_peer)

    async def _close_peer_locked(self, sid: str, expected_peer: Optional[_PeerSession] = None):
        current = self._peers.get(sid)
        if current is None:
            return
        if expected_peer is not None and current is not expected_peer:
            return
        peer = self._peers.pop(sid, None)
        if peer is None:
            return
        peer.closed = True
        if expected_peer is None:
            self._ice_restart_used.discard(sid)
        try:
            await peer.pc.close()
        except Exception:
            pass

    async def close_all(self):
        async with self._lock:
            self._ice_restart_used.clear()
            for sid in list(self._peers.keys()):
                await self._close_peer_locked(sid)
