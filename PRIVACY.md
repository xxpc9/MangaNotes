# Privacy

Manga Notes runs on your own computer. It has no accounts, no analytics or telemetry, no ads and no server of its
own: **nothing is ever sent to the developer.**

Manga Notes has two parts: a browser extension, and a backend program that you install and run yourself. The
extension talks only to the backend, which by default accepts connections from this computer only (`127.0.0.1`) and
asks for an access token on every request.

## What the extension sends to the backend

When you translate an image (Translate now, Translate all, the hover button, the snipping tool, or ▣ Canvas):

- It gets the picture: it downloads the image again from the site it's on, the same way the page loads it (with that
  site's cookies), or, for pages drawn on a canvas and for snips, it takes a screenshot of the visible tab.
- It sends the picture, the image's address, and the page's address and title to the backend.

With **Auto-show saved notes** on (the default), it also sends the addresses of the images on the pages you open (for
pages drawn on a canvas, a fingerprint of the picture) to the backend, to find notes you saved before.

## What the extension keeps in the browser

- Your settings, including the backend's address and token, your language list and per-site choices, in the
  extension's local storage. They aren't synced through your browser account.
- Jobs in progress: the image's and page's address and the page's title, so they can be followed after the browser
  restarts. They're removed when the job ends.
- Small thumbnails of recent jobs for the toolbar popup, in session storage. They're kept in memory and are gone when
  the browser closes.
- Images you right-click while the backend is offline: only the image's address, for up to 10 minutes, so the job
  can start once the backend is back.

## What the backend keeps

Pictures are kept in memory only, for as long as a job needs them. They're **never written to disk**: no images,
crops or thumbnails are saved.

In its database (`backend/data/manga_notes.db`), the backend keeps:

- for each translated image: a fingerprint (SHA-256), its size, its addresses and the address of the page it was on;
- the text it found, the translations, where each note sits on the image, your edits, and which models and settings
  made them;
- a job history: the image's and page's address, the page's title, the state, the times and any error;
- the settings and presets you make in the extension's settings page.

Its access token is in `backend/data/token.txt`. Text from screenshot snips (snips of anything that isn't an image)
is shown once and not saved.

## When data leaves your computer

Only in these cases, each set up by you:

- **Your LLM server.** To translate, the backend sends the text it found, the languages, and for context the page's
  other notes, to the LLM server set in the extension's settings (LLM server). The default address is on this
  computer (`127.0.0.1`). If you set an address on another computer or an online service, that text goes there, and
  that service's own privacy policy applies; the settings page says when an address isn't on this computer. A preset
  can also send the page image to an LLM that accepts images; that option is off by default.
- **Model downloads.** The text detectors and OCR models are downloaded from Hugging Face, only when you confirm a
  download or turn on automatic downloads. Hugging Face sees an ordinary download request (such as your IP address and
  the downloading library's version); no page data is sent.
- **The backend's address.** If you change it so other devices can reach the backend, the pictures, notes and token
  travel over plain HTTP on that network.
- **Installing.** The setup scripts download uv, Python and the needed packages from their official sources. That's a
  one-time install and sends no page data.
- **Links.** The install guide and other links open only when you click them.

## Deleting your data

- Delete single notes on the page, or clear everything, or one site's notes, in the extension's settings
  (Advanced).
- To remove Manga Notes completely, remove the extension (its browser storage goes with it) and delete the Manga
  Notes folder, which holds the backend, its database and the downloaded models.

## Changes

Any change to this policy shows up in this file's history on GitHub. Last updated: 2026-12-03.
