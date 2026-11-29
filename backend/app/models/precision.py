"""The number format models are loaded in, chosen from the hardware alone (never from the model or its name).

- NVIDIA or AMD GPU with native bf16 (NVIDIA Ampere / RTX 30 and newer): bf16.
- Older GPU: fp16 (half the memory of fp32). torch's default bf16 check also counts emulated bf16, which runs slowly
  on those cards, so only native support counts here.
- Apple GPU (MPS): bf16 where this Mac's Metal supports it (tried once), else fp16.
- CPU: fp32 (bf16 on CPU is slow on most processors).

Hayai computes in fp16 on any GPU by its own code; it is loaded in fp16 there so it doesn't keep an fp32 copy too.
"""

from __future__ import annotations

from functools import cache


@cache
def mps_bf16() -> bool:
    """Does this Mac's GPU take bf16? (Newer macOS versions do; older ones raise.) Tried once, by making a tensor."""
    import torch

    try:
        (torch.ones(2, dtype=torch.bfloat16, device="mps") * 2).cpu()
        return True
    except Exception:
        return False


def compute_dtype(device: str):
    import torch

    if device == "cuda":
        return torch.bfloat16 if torch.cuda.is_bf16_supported(including_emulation=False) else torch.float16
    if device == "mps":
        return torch.bfloat16 if mps_bf16() else torch.float16
    return torch.float32


def fp16_on_gpu(device: str):
    """fp16 on a GPU; None (the checkpoint's own fp32) on CPU, where the model's code picks its compute format."""
    import torch

    return torch.float16 if device in ("cuda", "mps") else None
