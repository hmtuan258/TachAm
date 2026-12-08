# Persistent PyTorch CUDA inference worker for Demucs DnR.
# Communicates over stdin/stdout with length-prefixed binary frames so JS handles
# audio decoding, STFT/iSTFT, overlap-add, caching, and export identically.
import os
import struct
import sys
import numpy as np
import torch  # Loads CUDA/cuDNN DLLs and verifies NVIDIA GPU

# Register torch's bundled CUDA DLL directories on Windows before importing onnxruntime
torch_lib_dir = os.path.join(os.path.dirname(torch.__file__), "lib")
if os.path.isdir(torch_lib_dir):
    os.environ["PATH"] = torch_lib_dir + os.pathsep + os.environ.get("PATH", "")
    if hasattr(os, "add_dll_directory"):
        os.add_dll_directory(torch_lib_dir)

import onnxruntime as ort  # noqa: E402


def read_exact(stream, n):
    buf = bytearray()
    while len(buf) < n:
        chunk = stream.read(n - len(buf))
        if not chunk:
            return None
        buf.extend(chunk)
    return bytes(buf)


def main():
    if len(sys.argv) < 2:
        sys.stderr.write("Missing model path\n")
        sys.exit(2)

    model_path = sys.argv[1]
    if not torch.cuda.is_available():
        sys.stderr.write("PyTorch CUDA is not available on this machine.\n")
        sys.exit(3)

    # The default arena grows by powers of two and fills the whole card (6 GB on a GTX 1660 Ti);
    # Windows then pages VRAM to system RAM and each segment takes ~3.5 s instead of ~0.3 s.
    # Grow only as needed, cap below the card size, and skip the exhaustive cuDNN search.
    _, total_vram = torch.cuda.mem_get_info()
    mem_limit = max(2 << 30, total_vram - int(2.5 * (1 << 30)))
    providers = [("CUDAExecutionProvider", {
        "arena_extend_strategy": "kSameAsRequested",
        "gpu_mem_limit": mem_limit,
        "cudnn_conv_algo_search": "HEURISTIC",
    })]
    session = ort.InferenceSession(model_path, providers=providers)
    active_providers = session.get_providers()
    if "CUDAExecutionProvider" not in active_providers:
        sys.stderr.write(f"CUDAExecutionProvider failed to initialize (active: {active_providers}).\n")
        sys.exit(4)
    active_provider = active_providers[0]
    gpu_name = torch.cuda.get_device_name(0)

    # Handshake line on stdout
    sys.stdout.buffer.write(f"READY|{active_provider}|{gpu_name}\n".encode("utf-8"))
    sys.stdout.buffer.flush()

    stdin = sys.stdin.buffer
    stdout = sys.stdout.buffer

    while True:
        hdr = read_exact(stdin, 8)
        if hdr is None:
            break
        mix_bytes, mag_bytes = struct.unpack("<II", hdr)
        if mix_bytes == 0 and mag_bytes == 0:
            break

        mix_raw = read_exact(stdin, mix_bytes)
        mag_raw = read_exact(stdin, mag_bytes)
        if mix_raw is None or mag_raw is None:
            break

        mix = np.frombuffer(mix_raw, dtype=np.float32).reshape(1, 2, 382788)
        mag = np.frombuffer(mag_raw, dtype=np.float32).reshape(1, 4, 2048, 374)

        spec_out, time_out = session.run(["spec_out", "time_out"], {"mix": mix, "mag": mag})
        spec_bytes = np.ascontiguousarray(spec_out, dtype=np.float32).tobytes()
        time_bytes = np.ascontiguousarray(time_out, dtype=np.float32).tobytes()

        stdout.write(struct.pack("<II", len(spec_bytes), len(time_bytes)))
        stdout.write(spec_bytes)
        stdout.write(time_bytes)
        stdout.flush()


if __name__ == "__main__":
    main()
