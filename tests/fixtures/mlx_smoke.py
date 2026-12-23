"""Opt-in, disposable Apple Silicon test. No listener, model cache or artifact."""

import hashlib
import json
import os
from pathlib import Path
import platform
import subprocess
import sys
from tempfile import TemporaryDirectory

REVISION = "6b16732e5af5cd9bd600186ad59fa618867ef7a4"
URL = f"https://huggingface.co/mlx-community/Qwen2.5-Coder-0.5B-Instruct-4bit/resolve/{REVISION}"
# SHA-256 for the LFS object, Git blob identifiers for the remaining files.
FILES = {
    "model.safetensors": "162e6341bc937d1880cc7f76fbb80831f4fb30684345c59a7b055a5c716d25bd",
    "model.safetensors.index.json": "8831428421e282132532f717fcaba43f8c7f5445",
    "config.json": "62e9eb9c51bfcfbbaa6c4138444c18acea984ec9",
    "tokenizer.json": "d24314ef7f0afd1b678c2e24c767e19f24f86b0e",
    "tokenizer_config.json": "8adf747ccaf85ff9587338cee6ed6be027b98210",
    "special_tokens_map.json": "ac23c0aaa2434523c494330aeb79c58395378103",
    "added_tokens.json": "482ced4679301bf287ebb310bdd1790eb4514232",
    "merges.txt": "31349551d90c7606f325fe0f11bbb8bd5fa0d7c7",
    "vocab.json": "4783fe10ac3adce15ac8f358ef5462739852c569",
}


def check_file(path, expected):
    with path.open("rb") as source:
        if len(expected) == 64:
            digest = hashlib.file_digest(source, "sha256")
        else:
            digest = hashlib.sha1(f"blob {path.stat().st_size}\0".encode())
            digest.update(source.read())
    if digest.hexdigest() != expected:
        raise ValueError(f"Unexpected model file: {path.name}")


def smoke(directory):
    for name, digest in FILES.items():
        path = directory / name
        subprocess.run([
            "curl", "--fail", "--silent", "--show-error", "--location",
            "--proto", "=https", "--retry", "2", "--max-time", "150",
            "--max-filesize", "278064920", "-o", str(path), f"{URL}/{name}",
        ], check=True)
        check_file(path, digest)
    # Limit the opt-in to the child test. No model selection or network fetch
    # during inference, even if a tokenizer file is missing.
    env = dict(os.environ, KERNIVIO_MLX_SMOKE="1", KERNIVIO_MLX_DIR=str(directory),
               KERNIVIO_MLX_PYTHON=sys.executable, HF_HUB_OFFLINE="1",
               HF_HUB_DISABLE_TELEMETRY="1", TOKENIZERS_PARALLELISM="false")
    subprocess.run(["pnpm", "exec", "vitest", "run", "tests/native.test.ts",
                    "-t", "live MLX-LM"], env=env, check=True)


def infer(directory):
    import mlx.core as mx
    mx.set_default_device(mx.cpu)
    from mlx_lm import load, stream_generate

    for name, digest in FILES.items():
        check_file(directory / name, digest)
    model, tokenizer = load(str(directory), trust_remote_code=False,
                            tokenizer_config={"trust_remote_code": False})
    messages = json.load(sys.stdin)
    prompt = tokenizer.apply_chat_template(messages, tokenize=False, add_generation_prompt=True)
    output = list(stream_generate(model, tokenizer, prompt=prompt, max_tokens=32))
    json.dump({"text": "".join(part.text for part in output),
               "reason": output[-1].finish_reason}, sys.stdout)


if __name__ == "__main__":
    if sys.platform != "darwin" or platform.machine() != "arm64":
        raise SystemExit("Requires native Apple Silicon Python")
    if sys.argv[1:] == ["--download-and-test"]:
        with TemporaryDirectory(prefix="kernivio-mlx-") as folder:
            smoke(Path(folder))
    elif sys.argv[1:] == ["--infer"] and os.environ.get("HF_HUB_OFFLINE") == "1":
        infer(Path(os.environ["KERNIVIO_MLX_DIR"]))
    else:
        raise SystemExit("Model download requires explicit opt-in")
