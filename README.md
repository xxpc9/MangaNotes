<p align="center"><img src="extension/icons/icon-128.png" width="96" height="96" alt="Manga Notes icon"></p>

# Manga Notes

> **Beta.** Things work, but expect rough edges, and settings may change between versions.

Translate manga, manhwa, manhua and other comics, and the text in images, right in your browser. The translation
appears as notes over the speech bubbles, and the page itself is never changed.

<p align="center"><img src="docs/images/2.PNG" width="800" alt="A two-page manga spread in an online reader, with a box around each text block; one note is open, showing the English translation, the original Japanese, and Copy, Copy original, Edit and Delete buttons"></p>
<p align="center"><sub>Sample pages: <i>Give My Regards to Black Jack</i> (ブラックジャックによろしく) by Shuho Sato, free for secondary use.</sub></p>

## Why Manga Notes

- **The page stays untouched.** Notes sit over the text instead of erasing it and drawing new lettering, so you
  always see the original art and can compare the translation with the original at a glance.
- **Works on any site.** Ordinary images, online readers that draw their pages on a canvas, pages that exist only in
  your browser's memory. There's no list of supported sites and no code written for particular websites, so a site
  it has never seen usually just works.
- **Private by design.** Everything runs on your own computer. Images are read in memory and never saved, and the
  translation comes from an LLM server you choose: by default one on this computer, so nothing leaves it.
- **Accurate.** Several text readers (OCR) read each speech bubble, and the LLM checks their readings against each
  other while it translates the whole page at once, so context carries from one bubble to the next. You can give each
  language your own notes: how to write names, honorifics, tone.
- **Remembers.** Translated pages show their notes again on your next visit, and when you turn back to a page in an
  online reader.

## How it works

Manga Notes has three parts, all on your computer:

- a **browser extension** for Firefox and Chrome, which finds the pictures on the page and shows the notes;
- a **backend** (a small Python server on `127.0.0.1`), which finds the text, reads it and asks an LLM to translate it;
- an **LLM server of your choice** that speaks the OpenAI-compatible API, such as LM Studio, Ollama, koboldcpp or
  llama.cpp.

## Features

<img src="docs/images/1.PNG" align="right" width="260" alt="The toolbar popup: status, recent jobs with their note counts, and the display settings">

- **Many ways in**: right-click an image; the hover button on images and canvas pages; the popup's ▣ Canvas button
  for online readers; and optional keyboard shortcuts, handy in fullscreen and on sites that block right-clicks.
- **One page or all of them**: translate a single page or every page in view. Jobs queue up, and the toolbar popup
  shows the queue: run a job next, remove it, or pause.
- **Notes your way**: shown on hover, all the time or not at all, with position, size and opacity settings; on
  two-page spreads, each page on its own. Copy a translation or its original, correct the original text and translate
  it again, or delete a note.
- **Snipping tool** for a region of an image or of the screen, including ordinary text such as a screenshot of a
  post, a sign or a web page (the Text preset reads it line by line).
- **Any language pair**: the source language is detected by default; you pick the target per job.
- **Presets** for quality against speed and memory: Quality, Balanced, Light (low-VRAM machines and CPU) and Text.
  Duplicate one to make your own.

<br clear="right">

<p align="center"><img src="docs/images/3.PNG" width="800" alt="The snipping tool: a selected region of an English web page, and a card beside it with the Japanese translation"></p>
<p align="center"><sub>The snipping tool translating English into Japanese. Sample text: <a href="https://semver.org/">Semantic Versioning 2.0.0</a>, originally by Tom Preston-Werner, <a href="https://creativecommons.org/licenses/by/3.0/">CC BY 3.0</a>.</sub></p>

## Privacy

- **Images stay in memory.** Image bytes are never written to disk: no copies, crops or thumbnails are saved. The
  database keeps only the text, the notes' positions, the pictures' addresses, and a fingerprint and size of each
  picture so it can be recognised again.
- **Nothing leaves your computer by default.** The backend listens on `127.0.0.1`, and the default LLM server address
  is on this computer too. If you point Manga Notes at an LLM server on another machine, the settings page and the
  toolbar popup say so.
- The extension talks only to your backend, and the backend needs a token that only you have.
- Models are downloaded from Hugging Face only when you press Download (or turn on "Download models without asking").
  Each model is pinned to an exact version, and its files are checked against SHA-256 hashes.

The [privacy policy](PRIVACY.md) has the details: what's stored where, and when data leaves your computer.

## Requirements

- **Windows 10 or 11, Linux (x86-64 or ARM64) or macOS on Apple silicon.**
- **A GPU is optional.** Manga Notes uses NVIDIA GPUs (CUDA) on Windows and Linux, AMD GPUs (ROCm) on Linux and
  Apple silicon GPUs (MPS) on macOS; otherwise everything runs on the CPU (use the Light preset there). On Windows,
  AMD and Intel GPUs aren't used yet, so Manga Notes runs on the CPU. GPUs older than PyTorch supports (before RTX 20 /
  GTX 16) run on the CPU too.
- **Disk space**: about 4 GB for Python and its packages (PyTorch with GPU support), plus the models you download
  (from under 100 MB to about 4 GB each; the Quality preset needs about 7 GB of models).
- **An LLM server** with the OpenAI-compatible API, running a model that can translate your languages.
- **Firefox 128 or later, or Chrome 121 or later.**

## Install

Everything installs inside the project folder: Python, packages, caches and temporary files. Nothing is installed
system-wide, and no system settings or environment variables are changed. To uninstall, delete the folder.

On Windows you can also **double-click** the `.bat` files instead of typing the commands below; the window stays open
at the end so you can read the result. If you downloaded the project as a zip, Windows may say "Windows protected
your PC": press **More info → Run anyway**. On Linux and macOS, run the `.sh` files from a terminal as shown.

### 1. Get Manga Notes

From the [Releases](../../releases) page, download the latest **Source code (zip)** and extract it anywhere you like
(or clone the repository). Download the extension zip for your browser from the same release as well:
`manga-notes-<version>-firefox.zip` or `manga-notes-<version>-chrome.zip`.

### 2. Backend

Windows:

```
cd backend
setup.bat
```

Linux and macOS:

```
cd backend
bash setup.sh
```

The setup script downloads [uv](https://github.com/astral-sh/uv) (checksum-verified), installs Python 3.14 into
`backend/.python/`, creates `backend/.venv/` and installs the packages, including the right PyTorch build for your
GPU. If a package has no build for Python 3.14 yet, the script tells you how to use 3.13 instead.

### 3. Extension

The extension isn't in the browser stores yet. Install it from the release zip (no Node.js needed), or build it from
source.

**From the release zip:**

- **Firefox:** open `about:debugging#/runtime/this-firefox`, press **Load Temporary Add-on…** and pick the Firefox zip
  as it is. Firefox removes temporary add-ons when it closes, so load it again after a restart.
- **Chrome:** extract the Chrome zip to a folder you'll keep, open `chrome://extensions`, turn on **Developer mode**,
  press **Load unpacked** and pick that folder.

**Or build it from source.** This needs [Node.js](https://nodejs.org/) 26 or later, as a portable copy inside the
project:

- **Windows:** download the Node.js zip for Windows and extract it so that `extension\tools\node\node.exe` exists.
- **Linux and macOS:** download the Node.js binary tarball and extract it so that `extension/tools/node/bin/node`
  exists.

Then:

```
cd extension
setup.bat        (Linux and macOS: bash setup.sh)
build.bat        (Linux and macOS: bash build.sh)
```

This creates `extension/dist/firefox/` and `extension/dist/chrome/`. Load the one for your browser:

- **Firefox:** open `about:debugging#/runtime/this-firefox`, press **Load Temporary Add-on…** and pick
  `extension/dist/firefox/manifest.json`. Firefox removes temporary add-ons when it closes, so load it again after a
  restart.
- **Chrome:** open `chrome://extensions`, turn on **Developer mode**, press **Load unpacked** and pick the
  `extension/dist/chrome/` folder.

### Updating

1. Download the new release's **Source code (zip)**, extract it, and copy what's inside its folder over your Manga
   Notes folder, replacing files when asked. Your notes (`backend/data`), models (`backend/models`) and setup
   (`backend/.venv`) stay as they are. Run the backend's setup again only if the release notes say so.
2. Load the new extension zip the same way as before. In Chrome, extract it over the folder you loaded and press the
   reload button on Manga Notes in `chrome://extensions`.
3. Restart the backend, and refresh the tabs you had open.

## First run

1. **Start your LLM server** and load a model.
2. **Start the backend**: `backend\start_backend.bat` on Windows, `bash backend/start_backend.sh` on Linux and macOS.
   Keep the window open; close it to stop the backend. The first start creates `backend/data/token.txt`.
3. **Open the extension's settings** (from the toolbar popup or the browser's add-ons page):
   - **Backend:** paste the contents of `backend/data/token.txt` and press **Save and test**.
   - **LLM server:** enter its address (or press LM Studio, Ollama, koboldcpp or llama.cpp to fill it in) and press
     **Save and test**.
   - **Models:** press **Download what my choices need**. It shows what will be downloaded and how big it is before
     anything starts.
4. **Translate a page:** right-click a manga image → **Translate now**. In an online reader that draws its pages on a
   canvas (and often blocks right-clicks), press **▣ Canvas** in the toolbar popup instead, or turn on the hover
   button (settings → Display) and use its Translate chip.

**The first translation after the backend starts is slower.** The backend loads its models into memory only when a
job first needs them, which can take up to a minute or so depending on the preset and your disk. Your LLM server may
also need to load its model. After that the models stay loaded, and later pages are much faster (unless you turn on
"Free the GPU memory before each translation" in settings → Models, which reloads them for every page). The same
happens when you switch to a preset that uses other models.

**If notes look wrong, refresh the page.** Notes in the wrong place, notes from another page, a badge or hover
button that doesn't go away: reload the page (F5). Nothing is lost: translated pages are saved, and their notes
come back after the reload (with **Auto-show saved notes** on, the default). Refresh open tabs after you update or
reload the extension too: a tab that was open before keeps the old version until it's reloaded.

**Online readers: wait for "Fetching image" before turning the page.** Some readers draw their pages in a way Chrome
lets Manga Notes see only through a screenshot. Then "Fetching image" is the moment the page is captured, which can
take up to a second. If the page was turned during it and the screenshot caught it half-turned, Manga Notes doesn't
translate it and asks you to translate the page again once it's shown. Once the badge shows Queued or Running, the
page has been read: turn pages, queue the next ones and come back as you like. Firefox can usually read these pages
directly, so there the moment is too short to notice. Canvas pages translated in one browser may not be found in the
other, since each reads them differently.

## Settings

Almost everything is set in the extension's settings page and saved by the extension or the backend. A few things
for tinkerers:

- **Presets** choose the text detector, up to three OCR readers and the LLM model; a preset can also send the page
  image to an LLM that accepts images (off by default).
- **LLM profiles** hold sampling settings per model family, in `backend/llm_profiles.toml`; a preset picks one.
- The text detectors are trained on comics. For ordinary text, the snipping tool with the Text preset works better.
- **Advanced → Diagnostics** helps when a site misbehaves: the Canvas test, and a log in the browser console of what
  Manga Notes sees on online readers. Off by default.

For advanced setups, the backend also reads an optional `backend/config.toml`, which you write yourself. It can
change the backend's address and port, the extension ids it accepts, the models and data folders, the device
(`device = "cpu"`) and the LLM timeout. Without it, the defaults are used. The backend listens only on this computer
(`127.0.0.1`) by default; if you change its address so other devices can reach it, the token and your pages travel
over plain HTTP on that network, so do that only on a network you trust.

## Command line

`mn` runs the pipeline without the browser, which is useful for testing. From the `backend` folder, run it as
`mn.bat` on Windows or `bash mn.sh` on Linux and macOS:

```
mn detect page.png         find the text blocks and print them in reading order
mn ocr page.png            find and read the text, without translating
mn translate page.png      the whole pipeline, printed to the console
mn download hayai ctbd     download models by name (--all: every model)
mn serve                   run the backend (what start_backend does)
```

`translate` uses the LLM server set in the settings page. Run `mn <command> --help` for the options.

## Licences

Manga Notes is released under the [GNU General Public License v3.0](LICENSE).

The text detector code in `backend/app/vendor/ctd/` comes from
[comic-text-detector](https://github.com/dmMaze/comic-text-detector) and
[BallonsTranslator](https://github.com/dmMaze/BallonsTranslator) (GPL-3.0); see its README there.

The models aren't part of this repository: you download them from Hugging Face, and each has its own licence.
**Two of them are for non-commercial use only.**

| Model | Used for | Licence |
|---|---|---|
| [comic-text-and-bubble-detector](https://huggingface.co/ogkalu/comic-text-and-bubble-detector) | text detection | Apache-2.0 |
| [comic-text-detector](https://huggingface.co/dreMaz/mit_models) | text detection | GPL-3.0 |
| [Magi v2](https://huggingface.co/ragavsachdeva/magiv2) | text detection and reading order | **Personal, research, non-commercial and not-for-profit use** |
| [Hayai OCR](https://huggingface.co/JustANormalTinkerer/hayai-ocr-v2.5-nova) (with [SigLIP2](https://huggingface.co/google/siglip2-base-patch16-naflex) config files) | OCR | Apache-2.0 |
| [Qwen3-VL-2B-Instruct](https://huggingface.co/Qwen/Qwen3-VL-2B-Instruct) | OCR | Apache-2.0 |
| [PaddleOCR-VL for Manga](https://huggingface.co/jzhang533/PaddleOCR-VL-For-Manga) | OCR | Apache-2.0 |
| [PaddleOCR-VL 1.6](https://huggingface.co/PaddlePaddle/PaddleOCR-VL-1.6) | OCR | Apache-2.0 |
| [MinerU 2.5 Pro](https://huggingface.co/opendatalab/MinerU2.5-Pro-2605-1.2B) | OCR | Apache-2.0 |
| [manga-ocr-nar-small](https://huggingface.co/muscgab/manga-ocr-nar-small) | OCR | Code Apache-2.0; **weights CC BY-NC-SA 4.0 (non-commercial)** |
| PP-OCRv6 [detection](https://huggingface.co/PaddlePaddle/PP-OCRv6_medium_det_onnx) and [recognition](https://huggingface.co/PaddlePaddle/PP-OCRv6_medium_rec_onnx) | OCR of ordinary text | Apache-2.0 |

The settings page shows each model's source, and which presets use it, before you download it. The built-in
presets don't use the two non-commercial models.
