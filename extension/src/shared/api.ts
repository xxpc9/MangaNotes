// Shapes of the backend's JSON replies (backend/app/server.py, jobs.py, db.py).

export interface Status {
  version: string;
  device: string | null;
  device_checking?: boolean; // right after the backend starts: it's still checking for a GPU (device is null)
  cpu_reason?: string | null; // why models run on the CPU (no NVIDIA GPU, or one older than PyTorch supports)
  cpu_fallbacks?: Record<string, string>; // models moved to the CPU this run because their GPU code failed: name -> why
  gpu: { name: string; vram_used_mb: number; vram_total_mb: number } | null;
  models_loaded: string[];
  // remote: the LLM server isn't on this machine (the user set one up): page text leaves the computer
  llm: { base_url: string; remote?: boolean; reachable?: boolean; models?: string[]; error?: string; thinking?: Record<string, boolean> };
  queue: { queued: number; running: string | null; paused: boolean };
}

/** GET /settings: options → Models' switches, kept in the backend's database. */
export interface BackendModelSettings {
  auto_download: boolean; // jobs download missing models themselves, without asking
  offline: boolean; // never download
  unload_before_translate: boolean; // free GPU memory before each LLM call
}

/** GET /settings → llm: the LLM server the backend uses (the settings page's, else the default). The key is never sent. */
export interface LlmServerInfo {
  base_url: string;
  default_base_url: string; // the backend's default, a local server
  from_settings: boolean; // the settings page changed the address or key
  api_key_set: boolean;
  remote: boolean; // not on this machine
}

export type JobState = "queued" | "running" | "done" | "failed" | "cancelled" | "interrupted";

export interface Job {
  id: string;
  kind: string;
  state: JobState;
  stage: string; // queued, decoding, downloading, detecting, ocr, translating, then the final state
  detail?: string | null; // with stage "downloading": "Hayai · 45%"
  error: string | null;
  image_id: number | null;
  image_url: string | null;
  page_url: string | null;
  page_title?: string | null;
  preset?: string;
  created?: number; // seconds since the epoch (backend clock; compare with JobsSnapshot.now)
  updated?: number;
  started?: number | null;
  finished?: number | null;
  notes?: number | null; // blocks in the stored result, once done
  crop?: [number, number, number, number] | null; // kind "snip"
  snip?: { blocks: SnipBlock[] } | null; // kind "snip_screen", once done (temporary: never saved)
  result?: Result; // GET /jobs/{id} adds it once the job is done
}

/** A screenshot snip's note: text only; box as fractions of the snipped region. */
export interface SnipBlock {
  idx: number;
  box: [number, number, number, number];
  vertical: boolean;
  source: string | null;
  translation: string | null;
  ocr_a: string | null;
  ocr_b: string | null;
  ocr_c: string | null;
  failed: boolean;
}

/** GET /presets */
export interface PresetInfo {
  key: string;
  name: string;
  llm_model: string | null;
  detector: string;
  ocr_a: string;
  ocr_b: string | null;
  ocr_c: string | null;
  ocr_c_mode: "always" | "on_disagreement" | "off";
  builtin: boolean; // built-in presets are read-only (duplicate to change)
  base: string | null; // the user's presets: the built-in they're based on
  fields: Record<string, unknown>; // the user's presets: what they change over the base
  values: Record<string, unknown>; // every field, resolved
}

/** GET /presets: the models usable in each slot. */
export interface ModelChoices {
  detectors: string[];
  ocr: string[];
}

/** GET /models: a detector or OCR model (the LLM isn't one of them: it's the user's own). */
export interface ModelInfo {
  name: string;
  title: string;
  description: string;
  source: string; // huggingface.co/<repo>
  required_by: string[]; // models that need this one
  role: "detector" | "ocr" | "support";
  status: "downloaded" | "missing" | "partial";
  size_bytes: number;
  missing_bytes: number;
  requires: string[];
  license: string | null;
  used_by: string[]; // preset keys
  download: { fraction: number; error: string | null; done: boolean } | null; // a Download button's progress
}

/** GET /storage */
export interface StorageInfo {
  db_bytes: number;
  images: number;
  results: number;
  notes: number;
  jobs: number;
  snips: number;
}

/** GET /storage/sites: what Clear notes for that site removes. */
export interface SiteStorage {
  site: string;
  images: number; // seen only on this site: deleted
  shared: number; // also seen on another site: kept, only this site's addresses go
  notes: number;
  jobs: number;
  snips: number;
}

export interface Block {
  id: number;
  idx: number;
  box: [number, number, number, number]; // x1, y1, x2, y2 as fractions of the image
  vertical: boolean;
  label: string | null;
  speaker: string | null;
  ocr_a: string | null;
  ocr_b: string | null;
  ocr_c: string | null;
  source: string | null;
  translation: string | null;
  failed: boolean;
  edited: boolean;
  deleted: boolean;
}

export interface Result {
  image_id: number;
  result_id: number;
  width: number;
  height: number;
  llm_model: string | null;
  source_language?: string | null; // as chosen for the job ("auto"); null for results saved before languages were recorded
  target_language?: string | null;
  blocks: Block[];
}

/** POST /jobs: a cached result at once, or the queued job. */
export type SubmitReply = { cached: true; result: Result } | { cached: false; job: Job };

export interface JobsSnapshot {
  now: number;
  paused: boolean;
  running: Job | null;
  queued: Job[];
  recent: Job[];
}

/** WS /events messages. */
export type BackendEvent =
  | { type: "hello"; version: string; paused: boolean }
  | { type: "heartbeat" }
  | { type: "job"; job: Job }
  | { type: "order"; running: string | null; queued: string[] }
  | { type: "queue"; paused: boolean };
