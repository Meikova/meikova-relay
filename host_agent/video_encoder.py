"""
Adaptive Low-Latency Inter-Frame Video Encoder (H.264 / VP8) for Meikova Relay.

Outputs compact MKV1 binary packets designed for zero-delay WebCodecs
VideoDecoder playback in Chrome, Edge, WebView2 desktop client, and mobile browsers:
  Header (>4sBBHHI, 14 bytes):
    - magic    (4s): b"MKV1"
    - codec_id (B):  1 = H.264 Annex B (avc1), 2 = VP8 (vp8)
    - flags    (B):  bit 0 (0x01) = Keyframe (IDR / Intra)
    - width    (H):  even frame width
    - height   (H):  even frame height
    - seq      (I):  monotonically increasing sequence number
  Payload:
    - Raw compressed frame bitstream (Annex B SPS/PPS+NALs for H.264, or VP8 chunk).

Automatically probes zero-delay hardware/SIMD encoders (NVENC/AMF/QSV/VideoToolbox/
VAAPI -> libx264 ultrafast zerolatency -> libvpx realtime) and degrades cleanly to None
when PyAV is unavailable so ScreenCapture seamlessly uses TurboJPEG / MKD1.
"""

from __future__ import annotations

import logging
import struct
import sys
import threading
import time
from fractions import Fraction
from typing import Dict, List, Optional, Tuple

try:
    import av
except ImportError:
    av = None

try:
    import cv2
except ImportError:
    cv2 = None

try:
    import numpy as np
except ImportError:
    np = None

logger = logging.getLogger("MeikovaVideoEncoder")

VIDEO_MAGIC = b"MKV1"
CODEC_H264 = 1
CODEC_VP8 = 2
CODEC_HEVC = 3
FLAG_KEYFRAME = 0x01
HEADER_STRUCT = struct.Struct(">4sBBHHI")


def _avcc_extradata_to_annexb(extra: bytes) -> bytes:
    """Converts AVCDecoderConfigurationRecord (AVCC) extradata into Annex B start-code NALs if needed."""
    if not extra:
        return b""
    if extra.startswith(b"\x00\x00\x00\x01") or extra.startswith(b"\x00\x00\x01"):
        return extra
    # AVCC version 1 starts with 0x01
    if len(extra) < 7 or extra[0] != 1:
        return b""
    out = bytearray()
    try:
        offset = 5
        num_sps = extra[offset] & 0x1F
        offset += 1
        for _ in range(num_sps):
            if offset + 2 > len(extra):
                break
            sps_len = struct.unpack_from(">H", extra, offset)[0]
            offset += 2
            if offset + sps_len > len(extra):
                break
            out.extend(b"\x00\x00\x00\x01")
            out.extend(extra[offset : offset + sps_len])
            offset += sps_len
        if offset < len(extra):
            num_pps = extra[offset]
            offset += 1
            for _ in range(num_pps):
                if offset + 2 > len(extra):
                    break
                pps_len = struct.unpack_from(">H", extra, offset)[0]
                offset += 2
                if offset + pps_len > len(extra):
                    break
                out.extend(b"\x00\x00\x00\x01")
                out.extend(extra[offset : offset + pps_len])
                offset += pps_len
        return bytes(out)
    except Exception:
        return b""


def _nal_stream_to_annexb(payload: bytes) -> bytes:
    """Ensures an H.264 packet payload uses Annex B 4-byte start codes instead of 4-byte AVCC length prefixes."""
    if not payload or len(payload) < 5:
        return payload
    if payload.startswith(b"\x00\x00\x00\x01") or payload.startswith(b"\x00\x00\x01"):
        return payload
    # Check whether payload uses 4-byte AVCC big-endian length prefixes
    offset = 0
    total = len(payload)
    out = bytearray()
    valid = True
    while offset + 4 <= total:
        nal_len = struct.unpack_from(">I", payload, offset)[0]
        offset += 4
        if nal_len <= 0 or offset + nal_len > total:
            valid = False
            break
        out.extend(b"\x00\x00\x00\x01")
        out.extend(payload[offset : offset + nal_len])
        offset += nal_len
    if valid and offset == total and len(out) > 4:
        return bytes(out)
    return payload


def _has_sps_pps_nal(annexb: bytes) -> bool:
    """Checks whether Annex B bitstream contains an inline SPS (type 7) NAL unit."""
    idx = annexb.find(b"\x00\x00\x01")
    while idx != -1 and idx + 3 < len(annexb):
        nal_hdr = annexb[idx + 3]
        if (nal_hdr & 0x1F) == 7:
            return True
        idx = annexb.find(b"\x00\x00\x01", idx + 3)
    return False


def _extract_sps_pps_annexb(annexb: bytes) -> bytes:
    """Extracts inline SPS (type 7) and PPS (type 8) NAL units from an Annex B keyframe."""
    if not annexb:
        return b""
    out = bytearray()
    starts: List[Tuple[int, int]] = []
    i = 0
    n = len(annexb)
    while i < n - 3:
        if annexb[i : i + 4] == b"\x00\x00\x00\x01":
            starts.append((i, 4))
            i += 4
        elif annexb[i : i + 3] == b"\x00\x00\x01":
            starts.append((i, 3))
            i += 3
        else:
            i += 1
    for idx, (pos, sc_len) in enumerate(starts):
        nal_start = pos + sc_len
        nal_end = starts[idx + 1][0] if idx + 1 < len(starts) else n
        if nal_start < nal_end and (annexb[nal_start] & 0x1F) in (7, 8):
            out.extend(b"\x00\x00\x00\x01")
            out.extend(annexb[nal_start:nal_end])
    return bytes(out)


class AdaptiveVideoEncoder:
    """
    Thread-safe zero-delay H.264 / VP8 bitstream encoder backed by PyAV (FFmpeg).
    Uses YUV420p encoding for fast 60-120 FPS motion deltas; ScreenCapture pairs this
    with automatic 4:4:4 static refinement frames so stationary text stays lossless-crisp.
    """

    def __init__(
        self,
        prefer_h264: bool = True,
        prefer_vp8: bool = True,
        bitrate_kbps: int = 5000,
        prefer_hevc: bool = False,
        target_fps: int = 60,
        qmin: int = 14,
        qmax: int = 30,
    ):
        self.prefer_h264 = bool(prefer_h264)
        self.prefer_vp8 = bool(prefer_vp8)
        self.prefer_hevc = bool(prefer_hevc)
        self.bitrate_kbps = max(500, min(30000, int(bitrate_kbps or 5000)))
        self.target_fps = max(15, min(240, int(target_fps or 60)))
        self.qmin = max(6, min(36, int(qmin or 14)))
        self.qmax = max(self.qmin + 4, min(46, int(qmax or 30)))
        self._lock = threading.Lock()
        self._ctx = None
        self._codec_name: str = ""
        self._codec_id: int = 0
        self._pix_fmt: str = "yuv420p"
        self._width: int = 0
        self._height: int = 0
        self._seq: int = 0
        self._force_keyframe: bool = True
        self._annexb_header: bytes = b""
        self._disabled_codecs: Dict[str, float] = {}
        self._last_bitrate_reopen_ts: float = 0.0
        self._active_bitrate_kbps: int = self.bitrate_kbps
        self._closed: bool = False
        self._probed_codecs: set = set()
        self._reusable_frame = None
        self._reusable_frame_key = None
        self._reusable_planes = None

    @property
    def available(self) -> bool:
        return av is not None and np is not None and (self.prefer_h264 or self.prefer_vp8 or self.prefer_hevc)

    @property
    def codec_name(self) -> str:
        if self._codec_name:
            return self._codec_name
        if not self.available:
            return ""
        specs = self._candidate_specs()
        return specs[0][1] if specs else ""

    @property
    def codec_id(self) -> int:
        return self._codec_id

    def request_keyframe(self):
        with self._lock:
            self._force_keyframe = True

    def set_encoding_profile(self, bitrate_kbps: int, target_fps: int = 60, qmin: int = 14, qmax: int = 30):
        """Updates bitrate, dynamic time_base FPS, and preset quantizer bounds."""
        new_fps = max(15, min(240, int(target_fps or 60)))
        new_qmin = max(6, min(36, int(qmin or 14)))
        new_qmax = max(new_qmin + 4, min(46, int(qmax or 30)))
        with self._lock:
            changed = (abs(new_fps - self.target_fps) >= 15) or (new_qmin != self.qmin) or (new_qmax != self.qmax)
            self.target_fps = new_fps
            self.qmin = new_qmin
            self.qmax = new_qmax
            if changed and self._ctx is not None:
                self._close_ctx_locked()
                self._force_keyframe = True
        self.set_bitrate_kbps(bitrate_kbps)

    def set_bitrate_kbps(self, bitrate_kbps: int):
        target = max(500, min(30000, int(bitrate_kbps or 5000)))
        with self._lock:
            self.bitrate_kbps = target
            if self._ctx is None:
                return
            try:
                self._ctx.bit_rate = target * 1000
            except Exception:
                pass
            now = time.perf_counter()
            active = max(500, int(self._active_bitrate_kbps or self.bitrate_kbps))
            # Avoid tearing down & re-probing the live H.264 context during gradual slow-start ramp-up.
            # Reopen on cumulative congestion drops (>=25%) or major upward jumps (>=75% / +2500kbps).
            is_drop = target < active
            should_reopen = (
                ((active - target) >= max(450, int(active * 0.25)) and (now - self._last_bitrate_reopen_ts) >= 2.5)
                if is_drop
                else ((target - active) >= max(2500, int(active * 0.75)) and (now - self._last_bitrate_reopen_ts) >= 5.0)
            )
            if should_reopen:
                self._last_bitrate_reopen_ts = now
                self._close_ctx_locked()
                self._force_keyframe = True

    def reset(self):
        with self._lock:
            self._close_ctx_locked()
            self._force_keyframe = True

    def close(self):
        with self._lock:
            self._closed = True
            self._close_ctx_locked()
            self._force_keyframe = True

    def _close_ctx_locked(self):
        if self._ctx is not None:
            try:
                self._ctx.encode(None)
            except Exception:
                pass
        # PyAV VideoCodecContext releases resources on GC/destruction (no public .close() method)
        self._ctx = None
        self._width = 0
        self._height = 0
        self._annexb_header = b""
        self._reusable_frame = None
        self._reusable_frame_key = None
        self._reusable_planes = None

    def _candidate_specs(self) -> List[Tuple[int, str, str, Dict[str, str]]]:
        avail = getattr(av, "codecs_available", set()) if av is not None else set()
        specs: List[Tuple[int, str, str, Dict[str, str]]] = []
        maxrate_k = f"{int(self.bitrate_kbps * 1.25)}k"
        bufsize_k = f"{max(1500, int(self.bitrate_kbps // 2))}k"
        # Always prioritize H.264 first: universal 0.5ms GPU WebCodecs decoding across Chrome/Edge/Safari/WebView2.
        if self.prefer_h264:
            if sys.platform == "win32":
                if "h264_nvenc" in avail:
                    specs.append((CODEC_H264, "h264_nvenc", "yuv420p", {
                        "preset": "p2",
                        "tune": "ull",
                        "zerolatency": "1",
                        "delay": "0",
                        "forced-idr": "1",
                        "repeat-headers": "1",
                        "rc": "vbr",
                        "cq": "23",
                        "bf": "0",
                        "2pass": "0",
                        "strict_gop": "1",
                        "profile": "high",
                        "maxrate": maxrate_k,
                        "bufsize": bufsize_k,
                    }))
                if "h264_qsv" in avail:
                    specs.append((CODEC_H264, "h264_qsv", "nv12", {
                        "preset": "veryfast",
                        "look_ahead": "0",
                        "profile": "high",
                        "maxrate": maxrate_k,
                        "bufsize": bufsize_k,
                    }))
                if "h264_amf" in avail:
                    specs.append((CODEC_H264, "h264_amf", "yuv420p", {
                        "usage": "ultralowlatency",
                        "rc": "vbr_latency",
                        "profile": "high",
                        "header_insertion_mode": "idr",
                        "maxrate": maxrate_k,
                        "bufsize": bufsize_k,
                    }))
                if "h264_mf" in avail:
                    specs.append((CODEC_H264, "h264_mf", "nv12", {
                        "rate_control": "cbr",
                        "scenario": "low_latency",
                    }))
            elif sys.platform == "darwin":
                if "h264_videotoolbox" in avail:
                    specs.append((CODEC_H264, "h264_videotoolbox", "yuv420p", {
                        "realtime": "1",
                        "allow_sw": "0",
                        "profile": "high",
                    }))
            else:
                if "h264_nvenc" in avail:
                    specs.append((CODEC_H264, "h264_nvenc", "yuv420p", {
                        "preset": "p2", "tune": "ull", "zerolatency": "1", "delay": "0",
                        "forced-idr": "1", "repeat-headers": "1", "rc": "vbr", "cq": "23",
                        "bf": "0", "profile": "high", "maxrate": maxrate_k, "bufsize": bufsize_k,
                    }))
                if "h264_qsv" in avail:
                    specs.append((CODEC_H264, "h264_qsv", "nv12", {
                        "preset": "veryfast", "look_ahead": "0", "profile": "high",
                        "maxrate": maxrate_k, "bufsize": bufsize_k,
                    }))
                if "h264_vaapi" in avail:
                    specs.append((CODEC_H264, "h264_vaapi", "nv12", {
                        "rc_mode": "VBR",
                    }))
            if "libx264" in avail:
                # Ultrafast zero-latency CABAC on >=1080p for 60+ FPS CPU fallback, superfast on smaller screens
                x264_preset = "ultrafast" if (self._width * self._height >= 1920 * 1080) else "superfast"
                specs.append((CODEC_H264, "libx264", "yuv420p", {
                    "preset": x264_preset,
                    "tune": "zerolatency",
                    "profile": "high",
                    "rc-lookahead": "0",
                    "qpmax": str(self.qmax),
                    "maxrate": maxrate_k,
                    "bufsize": bufsize_k,
                }))
        if self.prefer_hevc:
            if sys.platform == "win32":
                if "hevc_nvenc" in avail:
                    specs.append((CODEC_HEVC, "hevc_nvenc", "yuv420p", {
                        "preset": "p1", "tune": "ull", "zerolatency": "1", "delay": "0", "rc": "cbr",
                    }))
                if "hevc_qsv" in avail:
                    specs.append((CODEC_HEVC, "hevc_qsv", "nv12", {
                        "preset": "veryfast", "look_ahead": "0",
                    }))
                if "hevc_amf" in avail:
                    specs.append((CODEC_HEVC, "hevc_amf", "yuv420p", {
                        "usage": "ultralowlatency", "rc": "cbr",
                    }))
            elif sys.platform == "darwin" and "hevc_videotoolbox" in avail:
                specs.append((CODEC_HEVC, "hevc_videotoolbox", "yuv420p", {
                    "realtime": "1", "allow_sw": "0",
                }))
        if self.prefer_vp8 and "libvpx" in avail:
            specs.append((CODEC_VP8, "libvpx", "yuv420p", {
                "deadline": "realtime",
                "cpu-used": "8",
                "lag-in-frames": "0",
                "error-resilient": "1",
            }))
        return specs

    def _open_ctx_locked(self, w: int, h: int) -> bool:
        if not self.available:
            return False
        w_even = max(16, int(w) & ~1)
        h_even = max(16, int(h) & ~1)
        self._close_ctx_locked()
        # Temporarily store target dims so _candidate_specs() chooses resolution-aware CPU preset
        self._width = w_even
        self._height = h_even
        now = time.perf_counter()

        for codec_id, cname, pix_fmt, opts in self._candidate_specs():
            disabled_until = self._disabled_codecs.get(cname, 0.0)
            if disabled_until > now:
                continue
            try:
                ctx = av.CodecContext.create(cname, "w")
                ctx.width = w_even
                ctx.height = h_even
                ctx.pix_fmt = pix_fmt
                ctx.bit_rate = self.bitrate_kbps * 1000
                # Set qmin/qmax cleanly (note: VBV maxrate/bufsize are set via ctx.options since PyAV has no rc_max_rate attr)
                for _attr, _val in (("qmax", self.qmax), ("qmin", self.qmin)):
                    try:
                        setattr(ctx, _attr, _val)
                    except Exception:
                        pass
                ctx.gop_size = max(60, self.target_fps * 2)
                ctx.max_b_frames = 0
                ctx.time_base = Fraction(1, max(30, min(240, self.target_fps)))
                if cname in ("libx264", "libvpx"):
                    try:
                        ctx.thread_count = 4
                    except Exception:
                        pass
                ctx.options = dict(opts)
                ctx.open()

                # Zero-delay probe once per (codec, pix_fmt) so reopens never stall allocating 14MB test frames.
                probe_key = (cname, pix_fmt)
                payload = b""
                if probe_key not in self._probed_codecs:
                    probe_arr = np.zeros((h_even, w_even, 4), dtype=np.uint8)
                    probe_frame = self._bgra_to_yuv_frame(probe_arr, w_even, h_even, pix_fmt=pix_fmt)
                    probe_frame.pict_type = av.video.frame.PictureType.I
                    pkts = ctx.encode(probe_frame)
                    payload = b"".join(bytes(p) for p in pkts)
                    if not payload:
                        ctx = None
                        self._disabled_codecs[cname] = now + 30.0
                        logger.info("Skipping video encoder %s due to zero-output buffering delay", cname)
                        continue
                    self._probed_codecs.add(probe_key)

                self._ctx = ctx
                self._active_bitrate_kbps = self.bitrate_kbps
                self._last_bitrate_reopen_ts = now
                self._codec_name = cname
                self._codec_id = codec_id
                self._pix_fmt = pix_fmt
                self._width = w_even
                self._height = h_even
                extra_hdr = _avcc_extradata_to_annexb(bytes(ctx.extradata)) if ctx.extradata else b""
                if not extra_hdr and codec_id == CODEC_H264 and payload:
                    extra_hdr = _extract_sps_pps_annexb(_nal_stream_to_annexb(payload))
                self._annexb_header = extra_hdr
                self._force_keyframe = True
                logger.info("Initialized MKV1 video encoder: %s (%s %dx%d @ %d kbps)", cname, pix_fmt, w_even, h_even, self.bitrate_kbps)
                return True
            except Exception as err:
                self._disabled_codecs[cname] = now + 30.0
                logger.debug("Probe failed for encoder %s: %s", cname, err)
                continue
        self._width = 0
        self._height = 0
        return False

    def _fill_yuv_frame_locked(self, bgra_arr, w: int, h: int, pix_fmt: str = "yuv420p"):
        """Reuses a pre-allocated av.VideoFrame + cached numpy plane views to avoid 5.5MB allocation churn per frame."""
        if cv2 is not None and pix_fmt == "yuv420p":
            key = (w, h, pix_fmt)
            if self._reusable_frame is None or self._reusable_frame_key != key:
                frame = av.VideoFrame(w, h, "yuv420p")
                p0 = np.frombuffer(frame.planes[0], dtype=np.uint8).reshape(frame.planes[0].height, frame.planes[0].line_size)
                p1 = np.frombuffer(frame.planes[1], dtype=np.uint8).reshape(frame.planes[1].height, frame.planes[1].line_size)
                p2 = np.frombuffer(frame.planes[2], dtype=np.uint8).reshape(frame.planes[2].height, frame.planes[2].line_size)
                self._reusable_frame = frame
                self._reusable_frame_key = key
                self._reusable_planes = (p0, p1, p2)
            i420 = cv2.cvtColor(bgra_arr[:h, :w], cv2.COLOR_BGRA2YUV_I420)
            uv_h = h // 2
            uv_w = w // 2
            u_size = uv_w * uv_h
            uv_plane = i420[h:, :].reshape(-1)
            p0, p1, p2 = self._reusable_planes
            p0[:h, :w] = i420[:h, :w]
            p1[:uv_h, :uv_w] = uv_plane[:u_size].reshape(uv_h, uv_w)
            p2[:uv_h, :uv_w] = uv_plane[u_size : u_size * 2].reshape(uv_h, uv_w)
            return self._reusable_frame
        return self._bgra_to_yuv_frame(bgra_arr, w, h, pix_fmt=pix_fmt)

    @staticmethod
    def _bgra_to_yuv_frame(bgra_arr, w: int, h: int, pix_fmt: str = "yuv420p"):
        """Converts BGRA (H, W, 4) array to YUV420p or NV12 av.VideoFrame via fast SIMD OpenCV or libswscale."""
        if cv2 is not None and pix_fmt in ("yuv420p", "nv12"):
            i420 = cv2.cvtColor(bgra_arr[:h, :w], cv2.COLOR_BGRA2YUV_I420)
            uv_h = h // 2
            uv_w = w // 2
            flat_y = i420[:h, :w]
            uv_plane = i420[h:, :].reshape(-1)
            u_size = uv_w * uv_h
            u_plane = uv_plane[:u_size].reshape(uv_h, uv_w)
            v_plane = uv_plane[u_size : u_size * 2].reshape(uv_h, uv_w)

            if pix_fmt == "nv12":
                frame = av.VideoFrame(w, h, "nv12")
                p_y = frame.planes[0]
                dst_y = np.frombuffer(p_y, dtype=np.uint8).reshape(p_y.height, p_y.line_size)
                dst_y[:h, :w] = flat_y
                p_uv = frame.planes[1]
                dst_uv = np.frombuffer(p_uv, dtype=np.uint8).reshape(p_uv.height, p_uv.line_size)
                uv_interleaved = np.empty((uv_h, uv_w * 2), dtype=np.uint8)
                uv_interleaved[:, 0::2] = u_plane
                uv_interleaved[:, 1::2] = v_plane
                dst_uv[:uv_h, : uv_w * 2] = uv_interleaved
                return frame

            frame = av.VideoFrame(w, h, "yuv420p")
            for plane_idx, src_2d in enumerate((flat_y, u_plane, v_plane)):
                p = frame.planes[plane_idx]
                dst = np.frombuffer(p, dtype=np.uint8).reshape(p.height, p.line_size)
                dst[: src_2d.shape[0], : src_2d.shape[1]] = src_2d
            return frame

        frame = av.VideoFrame.from_ndarray(bgra_arr[:h, :w], format="bgra")
        return frame.reformat(format=pix_fmt)

    def encode_bgra(
        self,
        bgra_arr,
        width: int,
        height: int,
        force_keyframe: bool = False,
    ) -> Optional[bytes]:
        """Encodes one BGRA numpy frame into an MKV1 packet, or returns None if unavailable/error."""
        if not self.available or bgra_arr is None:
            return None

        w_even = max(16, int(width) & ~1)
        h_even = max(16, int(height) & ~1)
        if bgra_arr.shape[0] < h_even or bgra_arr.shape[1] < w_even:
            return None

        with self._lock:
            if self._closed:
                return None
            if self._ctx is None or self._width != w_even or self._height != h_even:
                if not self._open_ctx_locked(w_even, h_even):
                    return None

            try:
                yuv_frame = self._fill_yuv_frame_locked(bgra_arr, w_even, h_even, pix_fmt=self._pix_fmt)
                self._seq = (self._seq + 1) & 0xFFFFFFFF
                yuv_frame.pts = self._seq
                want_kf = bool(force_keyframe or self._force_keyframe)
                if want_kf:
                    yuv_frame.pict_type = av.video.frame.PictureType.I
                else:
                    yuv_frame.pict_type = av.video.frame.PictureType.NONE

                packets = self._ctx.encode(yuv_frame)
                if not packets:
                    return None

                is_kf = any(bool(getattr(p, "is_keyframe", False)) for p in packets)
                raw_payload = b"".join(bytes(p) for p in packets)
                if not raw_payload:
                    return None
                if want_kf:
                    self._force_keyframe = False

                if self._codec_id == CODEC_H264:
                    raw_payload = _nal_stream_to_annexb(raw_payload)
                    if (is_kf or want_kf) and self._annexb_header and not _has_sps_pps_nal(raw_payload):
                        raw_payload = self._annexb_header + raw_payload
                    if _has_sps_pps_nal(raw_payload):
                        is_kf = True
                elif self._codec_id == CODEC_HEVC:
                    raw_payload = _nal_stream_to_annexb(raw_payload)

                flags = FLAG_KEYFRAME if is_kf else 0
                header = HEADER_STRUCT.pack(
                    VIDEO_MAGIC,
                    self._codec_id,
                    flags,
                    w_even,
                    h_even,
                    self._seq,
                )
                return header + raw_payload
            except Exception as err:
                logger.warning("MKV1 encode failed (%s), resetting video context: %s", self._codec_name, err)
                self._close_ctx_locked()
                return None
