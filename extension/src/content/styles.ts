// Styles inside the layer's closed Shadow DOM; the site's CSS can't reach them. The layer's root carries the display
// settings: --mn-scale (note size), --mn-note-opacity + see-through (note opacity), mode-always / mode-off (notes
// display), no-src (hide the original text) and dark (the theme setting, or the system's when it follows the system).
export const LAYER_CSS = `
.group { position: absolute; left: 0; top: 0; pointer-events: none; }
.box {
  position: absolute; box-sizing: border-box; border-radius: 3px;
  border: 1.5px solid transparent; transition: border-color .12s, background-color .12s;
}
.group.outlined .box, .mode-always .box { border-color: rgba(255, 255, 255, .9); box-shadow: 0 0 0 1px rgba(0, 0, 0, .45); }
.group.outlined .box.failed, .mode-always .box.failed { border-style: dashed; }
.box.active { border-color: #ffc83d !important; background: rgba(255, 200, 61, .14); }
.mode-off .group { display: none !important; }

.flash {
  position: absolute; left: 0; top: 0; box-sizing: border-box; pointer-events: none; border-radius: 4px;
  border: 3px solid #ffc83d; box-shadow: 0 0 0 2px rgba(0, 0, 0, .35); animation: mn-flash 1.4s ease-out forwards;
}
@keyframes mn-flash { 0%, 60% { opacity: 1; } 100% { opacity: 0; } }

.badge {
  position: absolute; left: 0; top: 0; pointer-events: none; white-space: nowrap;
  font: 600 12px/1 system-ui, "Segoe UI", sans-serif; color: #fff;
  background: rgba(24, 24, 28, .86); border-radius: 999px; padding: 5px 9px;
  box-shadow: 0 1px 4px rgba(0, 0, 0, .35); transition: opacity .6s;
}
.badge.done { background: rgba(31, 138, 76, .92); }
.badge.waiting { background: rgba(120, 120, 128, .92); }
.badge.failed { background: rgba(192, 57, 43, .95); pointer-events: auto; cursor: default; max-width: 320px; white-space: normal; line-height: 1.35; }
.badge.fading { opacity: 0; }
.badge button {
  all: unset; margin-inline-start: 8px; padding: 2px 8px; border-radius: 999px; cursor: pointer;
  background: rgba(255, 255, 255, .22); font: inherit;
}
.badge button:hover { background: rgba(255, 255, 255, .36); }

.popup {
  --s: var(--mn-scale, 1);
  /* Note opacity fades the background (and its shadow) only; the text stays solid. Solid again while the pointer is
     on the note (to use its buttons) and while editing. */
  --a: var(--mn-note-opacity, 1);
  --bg: 255, 253, 246;
  position: absolute; left: 0; top: 0; box-sizing: border-box; pointer-events: auto;
  width: max-content; min-width: calc(160px * var(--s)); max-width: min(calc(360px * var(--s)), calc(100vw - 8px));
  background: rgba(var(--bg), var(--a)); color: #1d1d1f; border: 1px solid rgba(0, 0, 0, .18); border-radius: 8px;
  box-shadow: 0 6px 24px rgba(0, 0, 0, calc(.28 * var(--a))); font: calc(15px * var(--s))/1.45 system-ui, "Segoe UI", sans-serif;
  overflow-wrap: anywhere; transition: background-color .15s, box-shadow .15s;
}
.popup:hover, .popup.editing { --a: 1; }
/* see-through notes: a soft halo in the background's colour keeps the text readable over the art */
.see-through .popup:not(:hover):not(.editing) { text-shadow: 0 0 2px rgb(var(--bg)), 0 0 4px rgb(var(--bg)), 0 0 6px rgb(var(--bg)); }
.popup .tr { padding: calc(10px * var(--s)) calc(12px * var(--s)) calc(8px * var(--s)); font-size: calc(16px * var(--s)); white-space: pre-wrap; }
.popup .tr.missing { color: #8a8a90; font-style: italic; }
.popup .src { padding: 0 calc(12px * var(--s)) calc(8px * var(--s)); color: #55555b; font-size: calc(13px * var(--s)); white-space: pre-wrap; }
.no-src .popup .src { display: none; }
.popup .src mark { background: #ffe58a; color: inherit; border-radius: 2px; }
.popup details { padding: 0 calc(12px * var(--s)) calc(8px * var(--s)); font-size: calc(12px * var(--s)); color: #55555b; }
.popup summary { cursor: pointer; user-select: none; }
.popup .reading { white-space: pre-wrap; margin-top: 3px; }
.popup .reading b { display: inline-block; width: 1.4em; }
/* translated and original text: each paragraph runs in its own direction (an Arabic translation right to left) */
.popup .tr, .popup .src, .popup .reading, .popup .was, .snip-item .tr, .snip-item .src { unicode-bidi: plaintext; }
.popup .lang { padding: 0 calc(12px * var(--s)) calc(6px * var(--s)); font-size: calc(11px * var(--s)); color: #8a8a90; }
.popup footer { display: flex; flex-wrap: wrap; gap: 4px; padding: 4px 6px; border-top: 1px solid rgba(0, 0, 0, .08); }
.popup footer button {
  all: unset; cursor: pointer; padding: 3px 8px; border-radius: 5px; font: calc(13px * var(--s)) system-ui, "Segoe UI", sans-serif; color: #3b3b40;
}
.popup footer button:hover { background: rgba(0, 0, 0, .07); }
.popup footer button.primary { background: #3b6fd8; color: #fff; }
.popup footer button.primary:hover { background: #315fbe; }
.popup footer button:disabled { opacity: .5; cursor: default; }
.popup.editing { width: min(calc(360px * var(--s)), calc(100vw - 8px)); }
.popup .field { padding: 10px 12px 4px; font-size: calc(12px * var(--s)); color: #55555b; }
.popup textarea {
  display: block; box-sizing: border-box; width: calc(100% - 24px); margin: 0 12px; padding: 6px 8px; resize: vertical;
  font: calc(15px * var(--s))/1.45 system-ui, "Segoe UI", sans-serif; color: inherit; background: rgba(0, 0, 0, .04);
  border: 1px solid rgba(0, 0, 0, .2); border-radius: 5px;
}
.popup .was { padding: 4px 12px 8px; font-size: calc(12px * var(--s)); color: #8a8a90; white-space: pre-wrap; }
.popup .error { padding: 0 12px 8px; font-size: calc(12px * var(--s)); color: #c0392b; }
.popup .error[hidden] { display: none; }
.toast { pointer-events: auto; cursor: default; }

.chip { display: flex; padding: 0; overflow: hidden; pointer-events: auto; height: 26px; align-items: stretch; }
.chip.hover-only:not(.hovered) { visibility: hidden; }
.chip button {
  all: unset; display: flex; align-items: center; padding: 0 10px; cursor: pointer; font: 600 12px/1 system-ui, "Segoe UI", sans-serif;
  color: inherit; background: transparent; margin: 0; border-radius: 0;
}
.chip button:disabled { cursor: default; }
.chip button:not(:disabled):hover { background: rgba(255, 255, 255, .16); }
.chip .more { padding: 0 8px; border-inline-start: 1px solid rgba(255, 255, 255, .25); }
.chip.tone-go { background: rgba(59, 111, 216, .95); }
.chip.tone-ok { background: rgba(31, 138, 76, .92); }
.chip.tone-err { background: rgba(192, 57, 43, .95); }
.chip.tone-muted { background: rgba(90, 90, 98, .92); }
.chip-menu { width: auto; min-width: 200px; padding: 4px; display: flex; flex-direction: column; }
.chip-menu button { border: 0; text-align: start; padding: 7px 10px; }
.snip-overlay { position: absolute; inset: 0; pointer-events: auto; cursor: crosshair; background: rgba(0, 0, 0, .28); touch-action: none; }
.snip-box {
  position: absolute; left: 0; top: 0; box-sizing: border-box; border: 2px solid #ffc83d;
  background: rgba(255, 255, 255, .06); box-shadow: 0 0 0 1px rgba(0, 0, 0, .5);
}
/* where a snip card's text came from, while the pointer is on the card */
.snip-outline {
  position: absolute; left: 0; top: 0; box-sizing: border-box; pointer-events: none; border-radius: 4px;
  border: 3px solid #ffc83d; box-shadow: 0 0 0 2px rgba(0, 0, 0, .35); background: rgba(255, 200, 61, .08);
}
.snip-hint {
  position: absolute; left: 50%; top: 16px; transform: translateX(-50%); padding: 7px 14px; border-radius: 999px;
  background: rgba(24, 24, 28, .9); color: #fff; font: 600 13px system-ui, "Segoe UI", sans-serif; pointer-events: none;
}
.snip-card {
  --s: var(--mn-scale, 1);
  /* Note opacity, as on the note popup: background only, solid while the pointer is on it or it's dragged */
  --a: var(--mn-note-opacity, 1);
  --bg: 255, 253, 246;
  position: absolute; left: 0; top: 0; box-sizing: border-box; pointer-events: auto;
  width: min(calc(340px * var(--s)), calc(100vw - 8px)); max-height: calc(100vh - 8px); overflow: auto;
  background: rgba(var(--bg), var(--a)); color: #1d1d1f; border: 1px solid rgba(0, 0, 0, .18); border-radius: 8px;
  box-shadow: 0 6px 24px rgba(0, 0, 0, calc(.28 * var(--a))); font: calc(15px * var(--s))/1.45 system-ui, "Segoe UI", sans-serif;
  overflow-wrap: anywhere; transition: background-color .15s, box-shadow .15s;
}
.snip-card:hover, .snip-card.dragging { --a: 1; }
.see-through .snip-card:not(:hover):not(.dragging) { text-shadow: 0 0 2px rgb(var(--bg)), 0 0 4px rgb(var(--bg)), 0 0 6px rgb(var(--bg)); }
.snip-card.pinned { border: 1px solid #ffc83d; }
/* the header stays at the top while the card's text scrolls, so ✕, Pin and the drag handle are always there */
.snip-card header {
  position: sticky; top: 0; z-index: 1; display: flex; align-items: center; gap: 4px; padding: 6px 8px; padding-inline-start: 12px;
  font: 600 12px system-ui, "Segoe UI", sans-serif; color: #55555b; border-bottom: 1px solid rgba(0, 0, 0, .08);
  background: rgba(var(--bg), var(--a)); cursor: move; user-select: none; touch-action: none;
}
.snip-card.dragging header { cursor: grabbing; }
.snip-card header .title { flex: 1; }
.snip-card.pinned header .pin { background: rgba(255, 200, 61, .3); }
.snip-card button {
  all: unset; cursor: pointer; padding: 2px 8px; border-radius: 5px; font: calc(12px * var(--s)) system-ui, "Segoe UI", sans-serif; color: #3b3b40;
}
.snip-card button:hover { background: rgba(0, 0, 0, .07); }
.snip-card button:disabled { opacity: .4; cursor: default; }
.snip-status { margin: 0; padding: 10px 12px; color: #55555b; font-size: calc(13px * var(--s)); }
.snip-status.bad { color: #c0392b; }
.snip-item { padding: 8px 12px; border-bottom: 1px solid rgba(0, 0, 0, .06); }
.snip-item:last-child { border-bottom: 0; }
.snip-item .tr { font-size: calc(16px * var(--s)); white-space: pre-wrap; }
.snip-item .src { color: #55555b; font-size: calc(13px * var(--s)); white-space: pre-wrap; margin-top: 2px; }
.snip-actions { display: flex; flex-wrap: wrap; gap: 4px; margin: 4px -8px 0; }
.dialog {
  position: absolute; left: 0; top: 0; box-sizing: border-box; pointer-events: auto; padding: 12px 14px;
  width: min(360px, calc(100vw - 8px)); max-height: calc(100vh - 8px); overflow: auto;
  background: #fffdf6; color: #1d1d1f; border: 1px solid rgba(0, 0, 0, .18); border-radius: 8px;
  box-shadow: 0 6px 24px rgba(0, 0, 0, .28); font: 14px/1.45 system-ui, "Segoe UI", sans-serif;
}
.dialog .title { font-weight: 600; font-size: 15px; }
.dialog p { margin: 6px 0 0; color: #55555b; font-size: 13px; }
.dialog .actions { display: flex; flex-wrap: wrap; gap: 6px; justify-content: flex-end; margin-top: 12px; }
.dialog button {
  all: unset; cursor: pointer; padding: 5px 12px; border-radius: 6px; font: 13px system-ui, "Segoe UI", sans-serif;
  border: 1px solid rgba(0, 0, 0, .18); color: #1d1d1f;
}
.dialog button:hover { background: rgba(0, 0, 0, .06); }
.dialog button.primary { background: #3b6fd8; border-color: #3b6fd8; color: #fff; }
.dialog button.primary:hover { background: #315fbe; }
.job-panel .head { display: flex; gap: 10px; align-items: center; margin-bottom: 10px; }
.job-panel .thumb { width: 48px; height: 48px; object-fit: cover; object-position: top; border-radius: 4px; border: 1px solid rgba(0, 0, 0, .15); }
.job-panel .meta { min-width: 0; }
.job-panel .name { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.job-panel .sub { color: #55555b; font-size: 12px; }
.job-panel .grid { display: grid; grid-template-columns: max-content 1fr; gap: 6px 10px; align-items: center; font-size: 13px; }
.job-panel select {
  min-width: 0; width: 100%; padding: 3px 6px; font: 13px system-ui, "Segoe UI", sans-serif; color: inherit;
  background: rgba(0, 0, 0, .04); border: 1px solid rgba(0, 0, 0, .2); border-radius: 5px;
}
.job-panel .remember { display: block; margin-top: 10px; font-size: 13px; }
.dark .dialog { background: #26262b; color: #ececf0; border-color: rgba(255, 255, 255, .14); }
.dark .dialog p, .dark .job-panel .sub { color: #a8a8b0; }
.dark .dialog button { color: #ececf0; border-color: rgba(255, 255, 255, .2); }
.dark .dialog button:hover { background: rgba(255, 255, 255, .1); }
.dark .dialog button.primary { background: #4a7be0; border-color: #4a7be0; }
.dark .job-panel select { background: #1c1c1f; border-color: rgba(255, 255, 255, .2); }

.dark .snip-card { --bg: 38, 38, 43; color: #ececf0; border-color: rgba(255, 255, 255, .14); }
.dark .snip-card.pinned { border-color: #ffc83d; }
.dark .snip-card header, .dark .snip-status, .dark .snip-item .src { color: #a8a8b0; }
.dark .snip-card header, .dark .snip-item { border-color: rgba(255, 255, 255, .1); }
.dark .snip-card button { color: #d8d8de; }
.dark .snip-card button:hover { background: rgba(255, 255, 255, .1); }

.dark .popup { --bg: 38, 38, 43; color: #ececf0; border-color: rgba(255, 255, 255, .14); }
.dark .popup .src, .dark .popup details { color: #a8a8b0; }
.dark .popup .src mark { background: #6b5a14; }
.dark .popup footer { border-top-color: rgba(255, 255, 255, .1); }
.dark .popup footer button { color: #d8d8de; }
.dark .popup footer button:hover { background: rgba(255, 255, 255, .1); }
.dark .popup footer button.primary { background: #4a7be0; color: #fff; }
.dark .popup .field { color: #a8a8b0; }
.dark .popup textarea { background: rgba(255, 255, 255, .06); border-color: rgba(255, 255, 255, .2); }
`;
