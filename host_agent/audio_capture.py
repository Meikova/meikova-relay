import sys
import time
import array
import struct
import logging
import threading
from typing import Callable, Optional, Tuple

try:
    import numpy as _np
except Exception:
    _np = None

logger = logging.getLogger("MeikovaAudio")

# Canonical audio output format matching Opus/WebCodecs native clock (48kHz stereo, 20ms = 960 frames)
TARGET_SAMPLE_RATE = 48000
TARGET_CHANNELS = 2
FRAME_DURATION_MS = 20
FRAME_SAMPLES_20MS = (TARGET_SAMPLE_RATE * FRAME_DURATION_MS) // 1000  # 960
FRAME_BYTES_20MS = FRAME_SAMPLES_20MS * TARGET_CHANNELS * 2            # 3840 bytes (PCM16 stereo)

# Active WASAPI polling (4ms << 10ms WASAPI packet period) prevents 50ms burst/overflow stuttering
WASAPI_ACTIVE_SLEEP_SEC = 0.004
WASAPI_IDLE_SLEEP_SEC = 0.020
SILENCE_HANGOVER_SEC = 0.60

# WAVEFORMATEXTENSIBLE SubFormat GUIDs (little-endian bytes)
_GUID_IEEE_FLOAT = bytes.fromhex("0300000000001000800000aa00389b71")
_GUID_PCM = bytes.fromhex("0100000000001000800000aa00389b71")


def _detect_wasapi_is_float(w_format_tag: int, bits_per_sample: int, subformat_bytes: bytes = b"") -> bool:
    """Determines whether a WASAPI mix format payload is IEEE 754 float32 or integer PCM."""
    if w_format_tag == 3:  # WAVE_FORMAT_IEEE_FLOAT
        return True
    if w_format_tag == 1:  # WAVE_FORMAT_PCM
        return False
    if w_format_tag == 0xFFFE and len(subformat_bytes) >= 16:  # WAVE_FORMAT_EXTENSIBLE
        if subformat_bytes[:16] == _GUID_IEEE_FLOAT:
            return True
        if subformat_bytes[:16] == _GUID_PCM:
            return False
    return bits_per_sample == 32


def convert_raw_to_stereo_pcm16(
    raw_bytes: bytes,
    channels: int,
    bits_per_sample: int,
    is_float: bool = True,
) -> Tuple[bytes, float]:
    """Converts WASAPI captured PCM/float bytes into interleaved stereo int16 PCM and returns (pcm16_bytes, peak_abs).
    Vectorized with NumPy (releases GIL, ~0.02ms/chunk) with safe pure-Python fallback."""
    if not raw_bytes or channels <= 0:
        return b"", 0.0

    if _np is not None:
        if is_float and bits_per_sample == 32:
            usable = len(raw_bytes) - (len(raw_bytes) % (4 * channels))
            if usable <= 0:
                return b"", 0.0
            arr = _np.frombuffer(raw_bytes, dtype=_np.float32, count=usable // 4).reshape(-1, channels)
            # Guard against NaN/Inf from buggy audio drivers
            if not _np.isfinite(arr).all():
                arr = _np.nan_to_num(arr, nan=0.0, posinf=1.0, neginf=-1.0)
            peak = float(_np.max(_np.abs(arr))) if arr.size else 0.0
            if channels == 1:
                stereo = _np.repeat(arr, 2, axis=1)
            elif channels == 2:
                stereo = arr
            else:
                # Downmix surround (5.1/7.1) safely: front L/R + center mix
                left = arr[:, 0]
                right = arr[:, 1]
                if channels >= 3:
                    center = arr[:, 2] * 0.7071
                    left = left + center
                    right = right + center
                stereo = _np.column_stack((left, right))
            pcm16 = (_np.clip(stereo, -1.0, 1.0) * 32767.0).astype(_np.int16)
            return pcm16.tobytes(), peak

        if bits_per_sample == 16:
            usable = len(raw_bytes) - (len(raw_bytes) % (2 * channels))
            if usable <= 0:
                return b"", 0.0
            arr = _np.frombuffer(raw_bytes, dtype=_np.int16, count=usable // 2).reshape(-1, channels)
            peak = float(_np.max(_np.abs(arr))) / 32768.0 if arr.size else 0.0
            if channels == 1:
                stereo = _np.repeat(arr, 2, axis=1)
            elif channels == 2:
                stereo = arr
            else:
                stereo = arr[:, :2]
            return _np.ascontiguousarray(stereo, dtype=_np.int16).tobytes(), peak

        if bits_per_sample == 32 and not is_float:
            usable = len(raw_bytes) - (len(raw_bytes) % (4 * channels))
            if usable <= 0:
                return b"", 0.0
            arr = (_np.frombuffer(raw_bytes, dtype=_np.int32, count=usable // 4).reshape(-1, channels) >> 16).astype(_np.int16)
            peak = float(_np.max(_np.abs(arr))) / 32768.0 if arr.size else 0.0
            if channels == 1:
                stereo = _np.repeat(arr, 2, axis=1)
            elif channels == 2:
                stereo = arr
            else:
                stereo = arr[:, :2]
            return _np.ascontiguousarray(stereo, dtype=_np.int16).tobytes(), peak

    # Pure-Python fallback (minimal headless envs without NumPy)
    if is_float and bits_per_sample == 32:
        in_array = array.array('f')
        usable = len(raw_bytes) - (len(raw_bytes) % (4 * channels))
        in_array.frombytes(raw_bytes[:usable])
        if not in_array:
            return b"", 0.0
        peak = max((abs(x) for x in in_array[::max(1, channels * 2)]), default=0.0)
        if channels == 2:
            pcm16 = array.array('h', (int(max(-1.0, min(1.0, x)) * 32767) for x in in_array))
            return pcm16.tobytes(), float(peak)
        out = array.array('h')
        for idx in range(0, len(in_array), channels):
            l = int(max(-1.0, min(1.0, in_array[idx])) * 32767)
            r = int(max(-1.0, min(1.0, in_array[idx + 1])) * 32767) if channels > 1 else l
            out.append(l)
            out.append(r)
        return out.tobytes(), float(peak)

    if bits_per_sample == 16:
        in_array = array.array('h')
        usable = len(raw_bytes) - (len(raw_bytes) % (2 * channels))
        in_array.frombytes(raw_bytes[:usable])
        if not in_array:
            return b"", 0.0
        peak = max((abs(x) for x in in_array[::max(1, channels * 2)]), default=0) / 32768.0
        if channels == 2:
            return raw_bytes[:usable], float(peak)
        out = array.array('h')
        for idx in range(0, len(in_array), channels):
            l = in_array[idx]
            r = in_array[idx + 1] if channels > 1 else l
            out.append(l)
            out.append(r)
        return out.tobytes(), float(peak)

    return b"", 0.0


class _StereoPCMResampler:
    """Stateful stereo int16 PCM resampler to 48000 Hz using PyAV libswresample (or NumPy linear fallback)."""

    def __init__(self, src_rate: int, dst_rate: int = TARGET_SAMPLE_RATE):
        self.src_rate = int(src_rate)
        self.dst_rate = int(dst_rate)
        self._av = None
        self._resampler = None
        if self.src_rate != self.dst_rate:
            try:
                import av as _av
                self._av = _av
                self._resampler = _av.AudioResampler(format="s16", layout="stereo", rate=self.dst_rate)
            except Exception:
                self._av = None
                self._resampler = None

    def process(self, pcm16_stereo: bytes) -> bytes:
        if not pcm16_stereo or self.src_rate == self.dst_rate:
            return pcm16_stereo
        if self._resampler is not None and self._av is not None and _np is not None:
            try:
                n_frames = len(pcm16_stereo) // 4
                if n_frames <= 0:
                    return b""
                arr = _np.frombuffer(pcm16_stereo[: n_frames * 4], dtype=_np.int16).reshape(1, n_frames * 2)
                af = self._av.AudioFrame.from_ndarray(arr, format="s16", layout="stereo")
                af.sample_rate = self.src_rate
                out_frames = self._resampler.resample(af)
                if not out_frames:
                    return b""
                return b"".join(f.to_ndarray().tobytes() for f in out_frames)
            except Exception:
                pass
        # NumPy linear interpolation fallback
        if _np is not None:
            n_in = len(pcm16_stereo) // 4
            if n_in <= 1:
                return pcm16_stereo
            arr = _np.frombuffer(pcm16_stereo[: n_in * 4], dtype=_np.int16).reshape(n_in, 2).astype(_np.float32)
            n_out = max(1, int(round(n_in * self.dst_rate / self.src_rate)))
            x_old = _np.linspace(0.0, 1.0, n_in, endpoint=False)
            x_new = _np.linspace(0.0, 1.0, n_out, endpoint=False)
            out_l = _np.interp(x_new, x_old, arr[:, 0])
            out_r = _np.interp(x_new, x_old, arr[:, 1])
            out = _np.column_stack((out_l, out_r)).clip(-32768.0, 32767.0).astype(_np.int16)
            return out.tobytes()
        return pcm16_stereo


class AudioCapture:
    """Captures system audio playback loopback via native Windows WASAPI."""

    def __init__(self, on_chunk: Optional[Callable[[bytes, int, int], None]] = None, on_status: Optional[Callable[[dict], None]] = None, sample_rate: int = 48000, channels: int = 2):
        self.on_chunk = on_chunk
        self.on_status = on_status
        self.sample_rate = sample_rate
        self.channels = channels
        self.running = False
        self.thread: Optional[threading.Thread] = None
        self.is_wasapi_available = (sys.platform == "win32")
        self.has_active_device = True

    def start(self):
        if self.running:
            return
        self.running = True
        self.thread = threading.Thread(target=self._capture_thread_main, daemon=True, name="MeikovaAudioCapture")
        self.thread.start()
        logger.info("[AudioCapture] Started loopback capture thread.")

    def stop(self):
        if not self.running:
            return
        self.running = False
        if self.thread and self.thread.is_alive():
            self.thread.join(timeout=0.08)
        self.thread = None
        logger.info("[AudioCapture] Stopped loopback capture.")

    def _capture_thread_main(self):
        if not self.is_wasapi_available:
            if self._try_sounddevice_loop():
                return
            self._mock_loop()
            return

        try:
            self._wasapi_loop()
        except Exception as e:
            logger.warning(f"[AudioCapture] WASAPI loopback unavailable or failed: {e}. Trying sounddevice/mock fallback.")
            if not self._try_sounddevice_loop():
                self._mock_loop()

    def _try_sounddevice_loop(self) -> bool:
        """Cross-platform audio capture via sounddevice for macOS/Linux (falls back cleanly when headless/no device)."""
        try:
            import sounddevice as sd
        except Exception as err:
            # Note: missing libportaudio2 on Linux raises OSError('PortAudio library not found'), not ImportError
            logger.debug("[AudioCapture] sounddevice import unavailable: %s", err)
            return False
        chunk_frames = int(self.sample_rate * 0.02)  # 20ms low-latency frame
        try:
            with sd.RawInputStream(
                samplerate=self.sample_rate,
                channels=self.channels,
                dtype="int16",
                blocksize=chunk_frames,
            ) as stream:
                logger.info("[AudioCapture] Running sounddevice capture (%dHz, %dch).", self.sample_rate, self.channels)
                while self.running:
                    data, _ = stream.read(chunk_frames)
                    if data and self.on_chunk:
                        self.on_chunk(bytes(data), self.sample_rate, self.channels)
            return True
        except Exception as err:
            logger.debug("[AudioCapture] sounddevice unavailable: %s", err)
            return False

    def _wasapi_loop(self):
        import ctypes
        from ctypes import wintypes

        ole32 = ctypes.windll.ole32
        ole32.CoInitialize(None)

        class GUID(ctypes.Structure):
            _fields_ = [
                ('Data1', wintypes.DWORD),
                ('Data2', wintypes.WORD),
                ('Data3', wintypes.WORD),
                ('Data4', wintypes.BYTE * 8)
            ]

        def str_to_guid(s: str) -> GUID:
            import uuid
            b = uuid.UUID(s).bytes_le
            g = GUID()
            g.Data1 = int.from_bytes(b[0:4], 'little')
            g.Data2 = int.from_bytes(b[4:6], 'little')
            g.Data3 = int.from_bytes(b[6:8], 'little')
            for i in range(8):
                g.Data4[i] = b[8 + i]
            return g

        clsid_enum = str_to_guid('BCDE0395-E52F-467C-8E3D-C4579291692E')
        iid_enum = str_to_guid('A95664D2-9614-4F35-A746-DE8DB63617E6')
        iid_client = str_to_guid('1CB9AD4C-DBFA-4C32-B178-C2F568A703B2')
        iid_capture = str_to_guid('C8ADBD64-E71E-48A0-A4DE-185C395CD317')

        p_enum = ctypes.c_void_p()
        hr = ole32.CoCreateInstance(ctypes.byref(clsid_enum), None, 1, ctypes.byref(iid_enum), ctypes.byref(p_enum))
        if hr != 0:
            ole32.CoUninitialize()
            raise RuntimeError(f"CoCreateInstance failed with hr={hex(hr & 0xffffffff)}")

        def v_call(ptr, idx, argtypes, *args):
            vt = ctypes.cast(ptr, ctypes.POINTER(ctypes.POINTER(ctypes.c_void_p)))
            fn = ctypes.WINFUNCTYPE(ctypes.HRESULT, ctypes.c_void_p, *argtypes)(vt[0][idx])
            return fn(ptr, *args)

        p_device = ctypes.c_void_p()
        # 1. Try GetDefaultAudioEndpoint (eRender=0, eConsole=0)
        hr = v_call(p_enum, 4, [ctypes.c_int, ctypes.c_int, ctypes.POINTER(ctypes.c_void_p)], 0, 0, ctypes.byref(p_device))
        if hr != 0 or not p_device.value:
            # 2. Fallback: Enumerate any active render endpoint (Virtual Audio Cable, HDMI, etc.)
            p_col = ctypes.c_void_p()
            hr_enum = v_call(p_enum, 3, [ctypes.c_int, ctypes.c_uint, ctypes.POINTER(ctypes.c_void_p)], 0, 1, ctypes.byref(p_col))
            if hr_enum == 0 and p_col.value:
                count = wintypes.UINT()
                v_call(p_col, 3, [ctypes.POINTER(wintypes.UINT)], ctypes.byref(count))
                if count.value > 0:
                    v_call(p_col, 4, [wintypes.UINT, ctypes.POINTER(ctypes.c_void_p)], 0, ctypes.byref(p_device))
                    logger.info(f"[AudioCapture] GetDefaultAudioEndpoint unavailable, using active fallback render device ({count.value} available).")

        if not p_device.value:
            self.has_active_device = False
            ole32.CoUninitialize()
            if self.on_status:
                self.on_status({"has_device": False, "status": "no_render_device"})
            raise RuntimeError("No active audio playback device found (headless host). Virtual Audio Device required.")

        self.has_active_device = True
        if self.on_status:
            self.on_status({"has_device": True, "status": "active"})

        p_client = ctypes.c_void_p()
        hr = v_call(p_device, 3, [ctypes.POINTER(GUID), ctypes.c_uint, ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)], ctypes.byref(iid_client), 23, None, ctypes.byref(p_client))
        if hr != 0:
            ole32.CoUninitialize()
            raise RuntimeError(f"Activate IAudioClient failed: {hex(hr & 0xffffffff)}")

        pwfx = ctypes.c_void_p()
        v_call(p_client, 8, [ctypes.POINTER(ctypes.c_void_p)], ctypes.byref(pwfx))

        wfx_bytes = ctypes.string_at(pwfx, 18)
        wFormatTag, nChannels, nSamplesPerSec, nAvgBytesPerSec, nBlockAlign, wBitsPerSample, cbSize = struct.unpack('<HHIIHHH', wfx_bytes[:18])
        subformat_bytes = b""
        if wFormatTag == 0xFFFE and cbSize >= 22:
            try:
                ext_bytes = ctypes.string_at(pwfx, 40)
                subformat_bytes = ext_bytes[24:40]
            except Exception:
                subformat_bytes = b""
        is_float_fmt = _detect_wasapi_is_float(wFormatTag, wBitsPerSample, subformat_bytes)

        # Normalize captured output to canonical 48kHz stereo PCM16 (exact match for Opus & WebCodecs)
        self.sample_rate = TARGET_SAMPLE_RATE
        self.channels = TARGET_CHANNELS
        resampler = _StereoPCMResampler(nSamplesPerSec, TARGET_SAMPLE_RATE)

        # AUDCLNT_SHAREMODE_SHARED=0, AUDCLNT_STREAMFLAGS_LOOPBACK=0x00020000
        # 200ms ring buffer (2,000,000 in 100ns units) gives generous OS-scheduler headroom with 0ms added latency
        hr = v_call(p_client, 3, [ctypes.c_int, ctypes.c_uint, ctypes.c_int64, ctypes.c_int64, ctypes.c_void_p, ctypes.c_void_p], 0, 0x00020000, 2000000, 0, pwfx, None)
        if hr != 0:
            ole32.CoUninitialize()
            raise RuntimeError(f"IAudioClient::Initialize loopback failed: {hex(hr & 0xffffffff)}")

        p_capture = ctypes.c_void_p()
        hr = v_call(p_client, 14, [ctypes.POINTER(GUID), ctypes.POINTER(ctypes.c_void_p)], ctypes.byref(iid_capture), ctypes.byref(p_capture))
        if hr != 0:
            ole32.CoUninitialize()
            raise RuntimeError(f"IAudioClient::GetService capture failed: {hex(hr & 0xffffffff)}")

        # Start capture
        v_call(p_client, 10, [])
        logger.info(
            f"[AudioCapture] WASAPI loopback active: native {nChannels}ch @ {nSamplesPerSec}Hz "
            f"({wBitsPerSample}-bit {'float' if is_float_fmt else 'pcm'}) -> normalized {TARGET_CHANNELS}ch @ {TARGET_SAMPLE_RATE}Hz (20ms frames)"
        )

        p_data = ctypes.c_void_p()
        num_frames = wintypes.UINT()
        flags = wintypes.DWORD()
        pos = ctypes.c_uint64()
        qpc = ctypes.c_uint64()

        pcm_accum = bytearray()
        last_sound_time = 0.0
        last_chunk_time = 0.0
        silent_20ms = b'\x00' * FRAME_BYTES_20MS

        try:
            while self.running:
                drained_any = False
                # Drain ALL immediately available WASAPI packets back-to-back without sleeping in between
                while self.running:
                    packet_size = wintypes.UINT()
                    hr = v_call(p_capture, 5, [ctypes.POINTER(wintypes.UINT)], ctypes.byref(packet_size))
                    if hr != 0 or packet_size.value == 0:
                        break
                    drained_any = True
                    hr = v_call(
                        p_capture, 3,
                        [ctypes.POINTER(ctypes.c_void_p), ctypes.POINTER(wintypes.UINT), ctypes.POINTER(wintypes.DWORD), ctypes.POINTER(ctypes.c_uint64), ctypes.POINTER(ctypes.c_uint64)],
                        ctypes.byref(p_data), ctypes.byref(num_frames), ctypes.byref(flags), ctypes.byref(pos), ctypes.byref(qpc)
                    )
                    if hr != 0:
                        break
                    frames_got = int(num_frames.value)
                    if frames_got > 0:
                        now = time.monotonic()
                        flag_silent = bool(flags.value & 2) or (not p_data.value)
                        pcm48 = b""
                        has_audio = False

                        if not flag_silent:
                            raw_bytes = ctypes.string_at(p_data.value, frames_got * nBlockAlign)
                            pcm_stereo, peak = convert_raw_to_stereo_pcm16(raw_bytes, nChannels, wBitsPerSample, is_float_fmt)
                            if peak > 0.0003:
                                has_audio = True
                                last_sound_time = now
                            if pcm_stereo and (has_audio or (now - last_sound_time) <= SILENCE_HANGOVER_SEC):
                                pcm48 = resampler.process(pcm_stereo)
                        elif (now - last_sound_time) <= SILENCE_HANGOVER_SEC:
                            # Keep continuous zero-filled stream during 600ms silence hangover so speech pauses never chop
                            out_frames = max(1, int(round(frames_got * TARGET_SAMPLE_RATE / max(1, nSamplesPerSec))))
                            pcm48 = b'\x00' * (out_frames * TARGET_CHANNELS * 2)

                        if pcm48:
                            pcm_accum.extend(pcm48)
                            # Emit exact 20ms (960-sample = 3840-byte) frames 1-to-1 with libopus native frame size
                            while len(pcm_accum) >= FRAME_BYTES_20MS:
                                frame_bytes = bytes(pcm_accum[:FRAME_BYTES_20MS])
                                del pcm_accum[:FRAME_BYTES_20MS]
                                if self.on_chunk:
                                    self.on_chunk(frame_bytes, TARGET_SAMPLE_RATE, TARGET_CHANNELS)
                                last_chunk_time = now
                        elif (now - last_sound_time) > SILENCE_HANGOVER_SEC and pcm_accum:
                            # Flush remaining tail padded cleanly with zeros once hangover expires
                            if len(pcm_accum) < FRAME_BYTES_20MS:
                                pcm_accum.extend(b'\x00' * (FRAME_BYTES_20MS - len(pcm_accum)))
                            frame_bytes = bytes(pcm_accum[:FRAME_BYTES_20MS])
                            pcm_accum.clear()
                            if self.on_chunk:
                                self.on_chunk(frame_bytes, TARGET_SAMPLE_RATE, TARGET_CHANNELS)
                            last_chunk_time = now

                    v_call(p_capture, 4, [wintypes.UINT], num_frames.value)

                now = time.monotonic()
                if now - last_chunk_time >= 1.0:
                    # Lightweight 20ms keepalive when mixer is silent or idle (confirms live pipeline)
                    if self.on_chunk:
                        self.on_chunk(silent_20ms, TARGET_SAMPLE_RATE, TARGET_CHANNELS)
                    last_chunk_time = now
                # 4ms active poll (<< 10ms WASAPI packet period) guarantees smooth steady capture with zero burstiness;
                # drops to 20ms sleep only after >1s of full silence.
                if (now - last_sound_time) <= 1.0:
                    time.sleep(WASAPI_ACTIVE_SLEEP_SEC)
                else:
                    time.sleep(WASAPI_IDLE_SLEEP_SEC)
        finally:
            try:
                v_call(p_client, 11, []) # Stop
            except Exception:
                pass
            for ptr in (p_capture, p_client, p_device, p_enum):
                try:
                    if ptr and getattr(ptr, "value", None):
                        v_call(ptr, 2, [])  # IUnknown::Release
                except Exception:
                    pass
            try:
                if 'pwfx' in locals() and pwfx and getattr(pwfx, "value", None):
                    ole32.CoTaskMemFree(pwfx)
            except Exception:
                pass
            ole32.CoUninitialize()

    def _mock_loop(self):
        """Generates silent PCM chunks for automated test suites or unsupported platforms."""
        logger.info("[AudioCapture] Running in mock/fallback mode.")
        chunk_frames = int(self.sample_rate * 0.04) # 40ms
        silent_chunk = b'\x00' * (chunk_frames * self.channels * 2)
        while self.running:
            if self.on_chunk:
                self.on_chunk(silent_chunk, self.sample_rate, self.channels)
            time.sleep(0.04)
