"""Backend command line.

    mn detect <image>... [--detector ctd] [--preset quality] [--show]   detection + reading order only
    mn ocr <image>... [--ocr-a nar_small] [--ocr-b hayai] [--show]      detection + OCR A, B, C, no translation
    mn translate <image>... [--model id] [--show-prompt]                the full pipeline, through the LLM server
    mn serve                                                            run the backend server
    mn submit <image>... [--force]                                      test client for the running server
    mn download [--all | <model>...]                                    pre-download pinned models
"""

from __future__ import annotations

import argparse
import sys
import time
from pathlib import Path

from . import settings
from .config import Config, builtin_presets, load_config
from .db import Database
from .models import DETECTORS, NO_DETECTOR, OCR_READERS, ModelManager, needed_models
from .models.download import download, load_manifest
from .llm import LLMClient, LLMError, render_system_prompt, render_user_message
from .pipeline import Box, Pipeline, crop, decode_image, llm_inputs, order_boxes


IMAGE_SUFFIXES = {".jpg", ".jpeg", ".png", ".webp", ".bmp", ".gif"}
OCR_MODELS = OCR_READERS


def _database(config: Config) -> Database:
    """The backend's database: the command line uses the settings the settings page stored there."""
    return Database(config.data_dir / "manga_notes.db")


def _models(config: Config) -> ModelManager:
    """Models like the backend loads them, with its offline setting. Missing models are never downloaded here
    (mn download does that)."""
    models = ModelManager(config)
    models.offline = settings.stored(_database(config))["offline"]
    return models


def expand_images(paths: list[str]) -> list[Path]:
    """Files as given; folders expand to the images directly inside them, sorted by name."""
    out: list[Path] = []
    for p in map(Path, paths):
        if p.is_dir():
            out += sorted(f for f in p.iterdir() if f.suffix.lower() in IMAGE_SUFFIXES)
        else:
            out.append(p)
    return out


def cmd_detect(args: argparse.Namespace) -> int:
    images = expand_images(args.images)
    if not images:
        print("No images found.")
        return 1
    config = load_config()
    preset = builtin_presets()[args.preset]
    if args.detector:
        preset = preset.model_copy(update={"detector": args.detector})
    if args.order:
        preset = preset.model_copy(update={"reading_order": args.order})
    if preset.detector == NO_DETECTOR:
        print(f"The {args.preset} preset uses no detector; pick one with --detector.")
        return 1
    models = _models(config)

    t = time.perf_counter()
    detector = models.get(preset.detector)
    print(f"Loaded {preset.detector} on {models.device} in {time.perf_counter() - t:.2f} s")
    if preset.reading_order == "magi" and preset.detector != "magi":
        t = time.perf_counter()
        models.get("magi")
        print(f"Loaded magi (reading order) in {time.perf_counter() - t:.2f} s")

    for image_path in images:
        data = image_path.read_bytes()
        t0 = time.perf_counter()
        image = decode_image(data)
        t1 = time.perf_counter()
        boxes = detector.detect(image, preset)
        t2 = time.perf_counter()
        boxes = order_boxes(models, image, boxes, preset)
        t3 = time.perf_counter()

        h, w = image.shape[:2]
        print(f"\n{Path(image_path).name}  {w} x {h}  {len(boxes)} blocks")
        print(f"  decode {t1 - t0:.3f} s   detect {t2 - t1:.3f} s   order {t3 - t2:.4f} s")
        for i, b in enumerate(boxes, 1):
            bw, bh = b.x2 - b.x1, b.y2 - b.y1
            direction = "vertical" if b.vertical else "horizontal"
            extra = "".join(
                [f"  speaker {b.speaker}" if b.speaker is not None else "", f"  {b.label}" if b.label else ""]
            )
            print(
                f"  [{i:>2}] x {b.x1:>5.0f}-{b.x2:<5.0f} y {b.y1:>5.0f}-{b.y2:<5.0f}  {bw:>4.0f} x {bh:<4.0f}"
                f"  {direction:<10}{extra}"
            )
        if args.show:
            show_boxes(image, boxes, f"{Path(image_path).name}: {len(boxes)} blocks (close window to continue)")
    return 0


def _preset_from_args(config, args: argparse.Namespace):
    """The chosen built-in preset, then any command-line overrides."""
    preset = builtin_presets()[args.preset]
    overrides = {
        "detector": args.detector,
        "reading_order": args.order,
        "ocr_a": args.ocr_a,
        "ocr_b": args.ocr_b,
        "ocr_c": args.ocr_c,
        "ocr_c_mode": args.ocr_c_mode,
        "crop_padding": args.padding,
    }
    preset = preset.model_copy(update={k: v for k, v in overrides.items() if v is not None})
    for slot in ("ocr_b", "ocr_c"):
        if getattr(preset, slot) == "none":
            preset = preset.model_copy(update={slot: None})
    return preset


def _load_models(models: ModelManager, preset) -> None:
    """Loads every model the preset uses up front, so page timings don't include load time."""
    names = needed_models(preset)
    print(f"OCR A {preset.ocr_a}, B {preset.ocr_b}, C {preset.ocr_c} ({preset.ocr_c_mode})")
    for name in names:
        t = time.perf_counter()
        models.get(name)
        print(f"Loaded {name} on {models.device} in {time.perf_counter() - t:.2f} s")


def _print_page_header(image_path: Path, result) -> None:
    steps = "   ".join(f"{k} {v:.3f} s" for k, v in result.timings.items())
    print(f"\n{image_path.name}  {result.width} x {result.height}  {len(result.blocks)} blocks")
    print(f"  {steps}")


def _print_readings(r, preset) -> None:
    flags = "".join([" (at limit)" if r.at_limit else "", f"  speaker {r.speaker}" if r.speaker else ""])
    print(f"  [{r.idx:>2}] A: {r.ocr_a}{flags}")
    if preset.ocr_b:
        print(f"       B{'=' if r.agree else '≠'} {r.ocr_b}")
    if r.ocr_c is not None:
        print(f"       C: {r.ocr_c}")


def cmd_translate(args: argparse.Namespace) -> int:
    images = expand_images(args.images)
    if not images:
        print("No images found.")
        return 1
    config = load_config()
    preset = _preset_from_args(config, args)
    updates = {
        "llm_model": args.model,
        "structured_output": False if args.no_structured else None,
        "temperature": args.temperature,
        "llm_profile": args.profile,
        "llm_profile_auto": True if args.auto_profile else False if args.profile else None,
    }
    preset = preset.model_copy(update={k: v for k, v in updates.items() if v is not None})

    base_url, api_key = settings.llm_endpoint(_database(config))  # the server the settings page set
    llm = LLMClient(base_url, api_key, config.llm.timeout_s)
    try:
        available = llm.list_models()
        model = llm.resolve_model(preset)
        s = llm.sampling(preset, model)
    except LLMError as e:
        print(f"LLM: {e}")
        return 1
    print(f"LLM server {base_url} lists: {', '.join(available) or '(none)'}")
    print(f"Using model {model}  (pick another with --model)")
    print(f"Profile {s['profile_name']} ({s['profile_reason']}); starts with its thinking-off values")
    print(
        f"temperature {s['temperature']}  top_p {s['top_p']}  max_tokens {preset.max_tokens}  "
        f"structured output {preset.structured_output}  extra fields {s['extra']}"
    )
    if args.show_prompt:
        print("\n--- system prompt ---\n" + render_system_prompt(preset) + "--- end ---")

    models = _models(config)
    _load_models(models, preset)
    pipeline = Pipeline(config, models, llm)
    for image_path in images:
        result = pipeline.run(image_path.read_bytes(), preset, translate=True)
        _print_page_header(image_path, result)
        if args.show_prompt:
            print("--- user message ---\n" + render_user_message(llm_inputs(result)) + "\n--- end ---")
        for r in result.blocks:
            _print_readings(r, preset)
            if r.translation is not None:
                print(f"       source       {r.source}")
                print(f"       translation  {r.translation}")
            elif not result.error:
                print("       (left out of the LLM's reply)")
        if result.error:
            print(f"  LLM error: {result.error}")
        if args.show_reply:
            if result.llm_reasoning:
                tail = result.llm_reasoning[-1500:]
                print(f"--- reasoning ({len(result.llm_reasoning)} chars; last 1500) ---\n{tail}\n--- end ---")
            print(f"--- reply ---\n{result.llm_reply}\n--- end ---")
        s = result.llm_stats
        if s:
            print(
                f"  LLM {s['seconds']:.1f} s   tokens: prompt {s['prompt_tokens']}, completion {s['completion_tokens']}, "
                f"reasoning {s['reasoning_tokens']}   reasoning {s['reasoning']}   finish {s['finish_reason']}   "
                f"structured {s['structured']}"
            )
            mode = "thinking" if s["mode"] == "think" else "thinking-off"
            print(f"  profile {s['profile_name']}, {mode} values (temperature {s['temperature']})")
            if s.get("switched_to_think"):
                print("  the reply contained reasoning: the next requests use the profile's thinking values")
            if "retry" in s:
                rt = s["retry"]
                detail = f"error: {rt['error']}" if "error" in rt else f"{rt['seconds']:.1f} s"
                print(f"  retried {rt['blocks']} left-out blocks: {rt['recovered']} recovered ({detail})")
    return 0


def cmd_serve(args: argparse.Namespace) -> int:
    import uvicorn

    from .server import create_app

    config = load_config()
    app = create_app(config)
    print(f"Manga Notes backend on http://{config.server.host}:{config.server.port}")
    print(f"Token: {config.data_dir / 'token.txt'} (the extension needs it)")
    uvicorn.run(app, host=config.server.host, port=config.server.port, log_level="warning")
    return 0


def cmd_submit(args: argparse.Namespace) -> int:
    """Test client for the running server: submits images like the extension would and waits for them."""
    import json

    import requests

    images = expand_images(args.images)
    if not images:
        print("No images found.")
        return 1
    config = load_config()
    token_path = config.data_dir / "token.txt"
    if not token_path.exists():
        print(f"No token at {token_path}: start the server first (mn serve).")
        return 1
    base = f"http://{config.server.host}:{config.server.port}"
    s = requests.Session()
    s.trust_env = False  # a system proxy makes localhost calls hang
    s.headers["Authorization"] = f"Bearer {token_path.read_text(encoding='utf-8').strip()}"

    def post(path: Path, force: bool):
        meta = {"image_url": f"{args.url_prefix}{path.name}", "page_url": f"{args.url_prefix}page",
                "page_title": "mn submit", "preset": args.preset, "force": force}
        t = time.perf_counter()
        try:
            r = s.post(f"{base}/jobs", files={"image": (path.name, path.read_bytes())}, data={"meta": json.dumps(meta)})
        except requests.ConnectionError:
            raise SystemExit(f"Backend not reachable at {base}: start it with mn serve.")
        if r.status_code != 200:
            raise SystemExit(f"{path.name}: HTTP {r.status_code} {r.text[:300]}")
        return r.json(), (time.perf_counter() - t) * 1000

    order: list[str] = []
    names: dict[str, str] = {}
    for path in images:
        body, ms = post(path, args.force)
        if body["cached"]:
            print(f"{path.name}: cached result in {ms:.0f} ms ({len(body['result']['blocks'])} blocks)")
        else:
            order.append(body["job"]["id"])
            names[body["job"]["id"]] = path.name
            print(f"{path.name}: queued as job {body['job']['id']}")

    finished: list[str] = []
    while len(finished) < len(order):
        time.sleep(0.5)
        for job_id in order:
            if job_id in finished:
                continue
            try:
                job = s.get(f"{base}/jobs/{job_id}").json()
            except requests.ConnectionError:
                left = len(order) - len(finished)
                raise SystemExit(f"Backend stopped while {left} job(s) were unfinished; the next start marks them interrupted.")
            if job["state"] in ("done", "failed", "cancelled"):
                finished.append(job_id)
                steps = "  ".join(f"{k} {v:.2f}s" for k, v in (job.get("timings") or {}).items())
                blocks = len(job["result"]["blocks"]) if job.get("result") else 0
                extra = f"  {job['error']}" if job.get("error") else ""
                print(f"[{len(finished):>2}] {job['state']:<9} {names.get(job_id, job_id)}  {blocks} blocks  {steps}{extra}")
    if order:
        print("Finished in submission order: " + ("yes" if finished == order else "NO"))
        body, ms = post(images[0], False)
        print(f"Resubmitting {images[0].name}: cached={body['cached']} in {ms:.0f} ms")
    return 0


def cmd_ocr(args: argparse.Namespace) -> int:
    images = expand_images(args.images)
    if not images:
        print("No images found.")
        return 1
    config = load_config()
    preset = _preset_from_args(config, args)
    models = _models(config)
    pipeline = Pipeline(config, models)
    _load_models(models, preset)

    for image_path in images:
        data = image_path.read_bytes()
        result = pipeline.run(data, preset, translate=False)
        _print_page_header(image_path, result)
        for r in result.blocks:
            _print_readings(r, preset)
        if args.show and result.blocks:
            image = decode_image(data)
            h, w = image.shape[:2]
            crops = [
                crop(image, Box(r.box[0] * w, r.box[1] * h, r.box[2] * w, r.box[3] * h), preset.crop_padding)
                for r in result.blocks
            ]
            show_crops(crops, result.blocks, preset, f"{image_path.name}: crops as OCR sees them (close to continue)")
    return 0


def show_crops(crops, blocks, preset, title: str) -> None:
    """Each crop exactly as the OCR models received it, with both readings. In memory only; nothing is saved."""
    import tkinter as tk

    from PIL import Image, ImageTk

    root = tk.Tk()
    root.title(title)
    canvas = tk.Canvas(root, width=min(1100, root.winfo_screenwidth() - 80), height=root.winfo_screenheight() - 160)
    bar = tk.Scrollbar(root, orient="vertical", command=canvas.yview)
    frame = tk.Frame(canvas)
    frame.bind("<Configure>", lambda e: canvas.configure(scrollregion=canvas.bbox("all")))
    canvas.create_window((0, 0), window=frame, anchor="nw")
    canvas.configure(yscrollcommand=bar.set)
    canvas.pack(side="left", fill="both", expand=True)
    bar.pack(side="right", fill="y")
    canvas.bind_all("<MouseWheel>", lambda e: canvas.yview_scroll(int(-e.delta / 120), "units"))

    photos = []  # keep references, or tkinter drops the images
    font = ("Yu Gothic UI", 13)
    for row, (c, r) in enumerate(zip(crops, blocks)):
        img = Image.fromarray(c).convert("RGB")
        scale = min(2.0, 360 / max(img.size))  # small crops are enlarged so the glyph edges are visible
        img = img.resize((max(1, round(img.width * scale)), max(1, round(img.height * scale))), Image.Resampling.LANCZOS)
        photo = ImageTk.PhotoImage(img)
        photos.append(photo)
        tk.Label(frame, text=f"[{r.idx}]", font=font).grid(row=row, column=0, sticky="n", padx=6, pady=6)
        tk.Label(frame, image=photo, borderwidth=1, relief="solid").grid(row=row, column=1, sticky="nw", padx=6, pady=6)
        text = f"A: {r.ocr_a}" + (" (at limit)" if r.at_limit else "")
        if preset.ocr_b:
            text += f"\n\nB{'=' if r.agree else '≠'} {r.ocr_b}"
        if r.ocr_c is not None:
            text += f"\n\nC: {r.ocr_c}"
        tk.Label(frame, text=text, font=font, justify="left", anchor="nw", wraplength=520,
                 fg="black" if r.agree else "#b00020").grid(row=row, column=2, sticky="nw", padx=6, pady=6)
    root.mainloop()


def show_boxes(image, boxes: list[Box], title: str) -> None:
    """Numbered boxes drawn on the page in a window. Everything stays in memory; nothing is saved."""
    import tkinter as tk

    from PIL import Image, ImageDraw, ImageFont, ImageTk

    img = Image.fromarray(image).convert("RGB")
    draw = ImageDraw.Draw(img)
    line = max(2, img.width // 400)
    font = ImageFont.load_default(size=max(16, img.width // 45))
    for i, b in enumerate(boxes, 1):
        draw.rectangle([b.x1, b.y1, b.x2, b.y2], outline=(230, 40, 40), width=line)
        label = str(i)
        left, top, right, bottom = draw.textbbox((b.x1, b.y1), label, font=font)
        draw.rectangle([left - 2, top - 2, right + 2, bottom + 2], fill=(230, 40, 40))
        draw.text((b.x1, b.y1), label, fill=(255, 255, 255), font=font)

    root = tk.Tk()
    root.title(title)
    scale = min(1.0, (root.winfo_screenheight() - 120) / img.height, (root.winfo_screenwidth() - 80) / img.width)
    if scale < 1:
        img = img.resize((round(img.width * scale), round(img.height * scale)), Image.Resampling.LANCZOS)
    photo = ImageTk.PhotoImage(img)
    tk.Label(root, image=photo).pack()
    root.mainloop()


def cmd_download(args: argparse.Namespace) -> int:
    config = load_config()
    names = list(load_manifest()) if args.all else args.models
    if not names:
        print("Name the models to download, or use --all. Known: " + ", ".join(load_manifest()))
        return 1
    for name in names:
        path = download(name, config.models_dir)
        print(f"{name}: ready in {path}")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="mn", description="Manga Notes backend command line")
    sub = parser.add_subparsers(dest="command", required=True)

    p = sub.add_parser("detect", help="detect text blocks and print them in reading order")
    p.add_argument("images", nargs="+", help="image files or folders of images")
    p.add_argument("--preset", default="quality", choices=["quality", "balanced", "light", "text"])
    p.add_argument("--detector", choices=[d for d in DETECTORS if d != NO_DETECTOR])
    p.add_argument("--order", choices=["rows", "magi"], help="reading order for ctd/ctbd boxes (magi orders its own)")
    p.add_argument("--show", action="store_true", help="show the numbered boxes in a window (nothing is saved)")
    p.set_defaults(func=cmd_detect)

    def pipeline_args(p: argparse.ArgumentParser) -> None:
        p.add_argument("images", nargs="+", help="image files or folders of images")
        p.add_argument("--preset", default="quality", choices=["quality", "balanced", "light", "text"])
        p.add_argument("--detector", choices=DETECTORS, help="none: the whole image is one block")
        p.add_argument("--order", choices=["rows", "magi"])
        p.add_argument("--ocr-a", choices=OCR_MODELS)
        p.add_argument("--ocr-b", choices=OCR_MODELS + ["none"])
        p.add_argument("--ocr-c", choices=OCR_MODELS + ["none"], help="third reader (preset default paddleocr_vl_manga)")
        p.add_argument("--ocr-c-mode", choices=["always", "on_disagreement", "off"],
                       help="when OCR C reads a block (preset default on_disagreement)")
        p.add_argument("--padding", type=int, help="crop padding in pixels (preset default 4)")

    p = sub.add_parser("ocr", help="detect, order and read text blocks (OCR A, B, C side by side), no translation")
    pipeline_args(p)
    p.add_argument("--show", action="store_true", help="show each crop with its readings (nothing is saved)")
    p.set_defaults(func=cmd_ocr)

    p = sub.add_parser("translate", help="the full pipeline: detect, read, and translate each page with the LLM")
    pipeline_args(p)
    p.add_argument("--model", help="LLM model id (default: the preset's, else the first the server lists)")
    p.add_argument("--no-structured", action="store_true", help="don't send response_format (JSON schema)")
    p.add_argument("--temperature", type=float, help="LLM temperature for this run (default: from the profile)")
    p.add_argument("--profile", help="LLM profile from llm_profiles.toml (generic, gemma4, qwen3_6, ...)")
    p.add_argument("--auto-profile", action="store_true", help="pick the LLM profile from the model id")
    p.add_argument("--show-prompt", action="store_true", help="print the system prompt and each page's user message")
    p.add_argument("--show-reply", action="store_true", help="print each page's raw reply and the end of the reasoning")
    p.set_defaults(func=cmd_translate)

    p = sub.add_parser("serve", help="run the backend server (FastAPI on 127.0.0.1:47800, or config.toml's address)")
    p.set_defaults(func=cmd_serve)

    p = sub.add_parser("submit", help="test client: submit images to the running server and wait for them")
    p.add_argument("images", nargs="+", help="image files or folders of images")
    p.add_argument("--preset", default="quality", choices=["quality", "balanced", "light", "text"])
    p.add_argument("--force", action="store_true", help="run even if the image already has a result")
    p.add_argument("--url-prefix", default="test://", help="fake image URLs are this prefix + the file name")
    p.set_defaults(func=cmd_submit)

    p = sub.add_parser("download", help="download pinned models into backend/models")
    p.add_argument("models", nargs="*")
    p.add_argument("--all", action="store_true")
    p.set_defaults(func=cmd_download)

    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
