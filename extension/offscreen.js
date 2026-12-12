// Offscreen document: runs Whisper locally (transformers.js + ONNX Runtime Web).
// Only chrome.runtime is available here, so progress and results are sent as structured data to background.js.
import { MODELS, DEFAULT_MODEL } from "./models.js";

const SAMPLE_RATE = 16000;
const CHUNK_S = 30;
const STRIDE_S = 5;
const TOKENS_PER_S = 3.5; // rough speech rate, used to interpolate progress between timestamp tokens
const AUDIO_HOSTS = /^https:\/\/([a-z0-9-]+\.)*(fbsbx\.com|fbcdn\.net|cdninstagram\.com)\//i;
const IDLE_UNLOAD_MS = 5 * 60 * 1000; // free model RAM/VRAM after 5 minutes of inactivity
const KEEPALIVE_MS = 20 * 1000;
const DECODED_CACHE_MAX = 3;

let job = null; // { id, tabId, cancelled } of the transcription in progress
const report = (phase, extra = {}) =>
  job && !job.cancelled && chrome.runtime.sendMessage({ type: "off:progress", id: job.id, tabId: job.tabId, phase, ...extra }).catch(() => {});

let lib = null;
async function loadLib() {
  if (lib) return lib;
  lib = await import("./vendor/transformers.min.js");
  lib.env.allowLocalModels = false;
  lib.env.useWasmCache = false; // the runtime ships with the extension; the Cache API rejects chrome-extension:// URLs
  lib.env.backends.onnx.wasm.wasmPaths = {
    mjs: chrome.runtime.getURL("vendor/ort-wasm-simd-threaded.asyncify.mjs"),
    wasm: chrome.runtime.getURL("vendor/ort-wasm-simd-threaded.asyncify.wasm"),
  };
  if (self.crossOriginIsolated) lib.env.backends.onnx.wasm.numThreads = Math.min(4, navigator.hardwareConcurrency || 1);
  return lib;
}

async function hasWebGPU() {
  try { return !!(navigator.gpu && (await navigator.gpu.requestAdapter())); } catch (_) { return false; }
}

// One model in memory at a time, using the model's WebGPU setup when the GPU is usable (see models.js).
let loaded = { key: null, promise: null };
async function disposeLoaded(onlyKey = null) {
  if (!loaded.promise || (onlyKey && loaded.key !== onlyKey)) return;
  const prev = loaded.promise;
  loaded = { key: null, promise: null };
  try { await (await prev).dispose(); } catch (_) {}
}

function getAsr(key, onProgress) {
  if (loaded.key === key && loaded.promise) return loaded.promise;
  const previous = loaded.promise;
  const cfg = MODELS[key];
  const promise = (async () => {
    if (previous) { try { await (await previous).dispose(); } catch (_) {} }
    const { pipeline } = await loadLib();
    const files = {};
    const opts = {
      dtype: cfg.dtype,
      progress_callback: (p) => {
        if (p.status !== "progress" || !p.total) return;
        files[p.file] = { loaded: p.loaded, total: p.total };
        const all = Object.values(files);
        const pct = (100 * all.reduce((a, f) => a + f.loaded, 0)) / all.reduce((a, f) => a + f.total, 0);
        if (onProgress) onProgress(pct);
        report("load", { model: key, pct });
      },
    };
    if (cfg.gpu && (await hasWebGPU())) {
      try {
        return await pipeline("automatic-speech-recognition", cfg.id, { ...opts, ...cfg.gpu });
      } catch (e) {
        console.warn("WebGPU setup failed, using CPU only:", e);
      }
    }
    return pipeline("automatic-speech-recognition", cfg.id, opts);
  })();
  loaded = { key, promise };
  promise.catch(() => { if (loaded.promise === promise) loaded = { key: null, promise: null }; });
  return promise;
}

// Short-lived cache of decoded PCM samples so compare mode does not fetch & decode the same audio twice.
const decodedCache = new Map();
function downmixMono(audioBuf) {
  if (audioBuf.numberOfChannels <= 1) return audioBuf.getChannelData(0);
  const len = audioBuf.length;
  const n = audioBuf.numberOfChannels;
  const out = new Float32Array(len);
  for (let c = 0; c < n; c++) {
    const ch = audioBuf.getChannelData(c);
    for (let i = 0; i < len; i++) out[i] += ch[i];
  }
  const scale = 1 / n;
  for (let i = 0; i < len; i++) out[i] *= scale;
  return out;
}

async function decode(url) {
  if (decodedCache.has(url)) {
    const cached = decodedCache.get(url);
    decodedCache.delete(url);
    decodedCache.set(url, cached);
    return cached;
  }
  if (!AUDIO_HOSTS.test(url)) throw new Error("ERR_AUDIO_URL");
  const res = await fetch(url);
  if (!res.ok) throw new Error(`ERR_AUDIO_HTTP:${res.status}`);
  const ctx = new OfflineAudioContext(1, 1, SAMPLE_RATE); // decodeAudioData resamples to the context rate
  const audioBuf = await ctx.decodeAudioData(await res.arrayBuffer());
  if (!audioBuf.length) throw new Error("ERR_AUDIO_EMPTY");
  const samples = downmixMono(audioBuf);
  if (decodedCache.size >= DECODED_CACHE_MAX) decodedCache.delete(decodedCache.keys().next().value);
  decodedCache.set(url, samples);
  return samples;
}

function disposeTensor(t) {
  try { if (t && typeof t.dispose === "function") t.dispose(); } catch (_) {}
}

// transformers.js has no language detection for Whisper (it silently falls back to English), so do it the
// way Whisper does: one decoder step after <|startoftranscript|> on the first 30 s, best language token wins.
// Returns the encoder output too, so a single-window message is not encoded twice.
async function detectLanguage(asr, samples, keepEncoderOutput) {
  const { Tensor } = await loadLib();
  const model = asr.model;
  const gen = model.generation_config;
  let input_features, encoder_outputs, decoder_input_ids, logits;
  try {
    ({ input_features } = await asr.processor(samples.subarray(0, CHUNK_S * SAMPLE_RATE)));
    ({ encoder_outputs } = await model._prepare_encoder_decoder_kwargs_for_generation({
      inputs_tensor: input_features, model_inputs: { input_features }, model_input_name: "input_features", generation_config: gen,
    }));
    decoder_input_ids = new Tensor("int64", BigInt64Array.of(BigInt(gen.decoder_start_token_id)), [1, 1]);
    ({ logits } = await model({ encoder_outputs, decoder_input_ids }));
    let language = "en", bestScore = -Infinity;
    for (const [token, id] of Object.entries(gen.lang_to_id)) {
      if (logits.data[id] > bestScore) { bestScore = logits.data[id]; language = token.slice(2, -2); }
    }
    return { language, encoder_outputs: keepEncoderOutput ? encoder_outputs : null };
  } finally {
    disposeTensor(input_features);
    disposeTensor(decoder_input_ids);
    disposeTensor(logits);
    if (!keepEncoderOutput) disposeTensor(encoder_outputs);
  }
}

// Make the pipeline's next encoder pass return an encoder output computed earlier
// (generate() ignores an `encoder_outputs` argument, so hook the step that computes it).
function reuseEncoderOnce(model, encoder_outputs) {
  const prop = "_prepare_encoder_decoder_kwargs_for_generation";
  if (!encoder_outputs || typeof model[prop] !== "function") {
    disposeTensor(encoder_outputs);
    return () => {};
  }
  const hadOwn = Object.prototype.hasOwnProperty.call(model, prop);
  const orig = model[prop];
  let consumed = false;
  const restore = () => {
    if (hadOwn) model[prop] = orig;
    else delete model[prop];
    if (!consumed) disposeTensor(encoder_outputs);
  };
  model[prop] = async ({ model_inputs }) => {
    consumed = true;
    restore();
    return { ...model_inputs, encoder_outputs };
  };
  return restore;
}

// Progress = audio position reached. Whisper only emits <|t.tt|> timestamp tokens at segment boundaries,
// so between them we estimate from the number of tokens generated.
function progressStreamer(tsBegin, durationS) {
  const safeDuration = Math.max(0.1, durationS);
  const hop = CHUNK_S - 2 * STRIDE_S;
  let chunk = 0, steps = 0, tsPos = 0, lastPct = 0;
  return {
    put(value) {
      if (job && job.cancelled) return;
      const ids = Array.isArray(value[0]) ? value[0] : value;
      steps++;
      for (const t of ids) if (Number(t) >= tsBegin) tsPos = Math.min((Number(t) - tsBegin) * 0.02, CHUNK_S);
      const chunkLen = Math.min(CHUNK_S, safeDuration - chunk * hop);
      const pos = chunk * hop + Math.max(tsPos, Math.min(0.95 * chunkLen, steps / TOKENS_PER_S));
      const pct = Math.min(99, Math.max(lastPct, (100 * pos) / safeDuration));
      if (pct - lastPct < 1 && lastPct > 0) return;
      lastPct = pct;
      report("transcribe", { pct });
    },
    end() { chunk++; steps = 0; tsPos = 0; },
  };
}

function checkCancelled() {
  if (job && job.cancelled) throw new Error("ERR_CANCELLED");
}

async function run({ url, model, language }) {
  const key = MODELS[model] ? model : DEFAULT_MODEL;
  report("prepare");
  let sawLoadPct = false;
  // Overlap audio download+decode with model loading/initialization.
  const decodeP = decode(url);
  const asrP = getAsr(key, () => { sawLoadPct = true; });
  const samples = await decodeP;
  checkCancelled();
  if (!sawLoadPct) report("load", { model: key, pct: null });
  const asr = await asrP;
  checkCancelled();

  let lang = language;
  // A language the model does not know (Cantonese exists in large-v3 only) falls back to detection.
  if (lang && lang !== "auto" && !(`<|${lang}|>` in asr.model.generation_config.lang_to_id)) lang = "auto";
  let restore = () => {};
  if (!lang || lang === "auto") {
    report("detect");
    const singleWindow = samples.length <= CHUNK_S * SAMPLE_RATE;
    const detected = await detectLanguage(asr, samples, singleWindow);
    lang = detected.language;
    if (singleWindow && detected.encoder_outputs) restore = reuseEncoderOnce(asr.model, detected.encoder_outputs);
  }
  checkCancelled();

  report("transcribe", { pct: 0 });
  try {
    const out = await asr(samples, {
      language: lang,
      task: "transcribe",
      chunk_length_s: CHUNK_S,
      stride_length_s: STRIDE_S,
      return_timestamps: true,
      streamer: progressStreamer(asr.tokenizer.convert_tokens_to_ids("<|0.00|>"), samples.length / SAMPLE_RATE),
    });
    checkCancelled();
    return { text: out.text.trim(), language: lang };
  } finally {
    restore();
  }
}

// Idle unload: free Whisper model weights and close the offscreen document after inactivity.
let idleTimer = null;
function clearIdleTimer() {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
}
function scheduleIdleUnload() {
  clearIdleTimer();
  if (job || waiting.length) return;
  idleTimer = setTimeout(async () => {
    if (job || waiting.length) return;
    decodedCache.clear();
    await disposeLoaded();
    window.close();
  }, IDLE_UNLOAD_MS);
}

// One transcription at a time. Jobs waiting their turn are told how many are ahead of them.
let queue = Promise.resolve();
const waiting = [];
const reportQueue = () => waiting.forEach((j, i) => {
  const ahead = i + (job ? 1 : 0);
  if (ahead) chrome.runtime.sendMessage({ type: "off:progress", id: j.id, tabId: j.tabId, phase: "queued", ahead }).catch(() => {});
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg.type !== "string") return;

  if (msg.type === "off:cancel") {
    const idx = waiting.findIndex((j) => j.id === msg.id);
    if (idx !== -1) {
      const [removed] = waiting.splice(idx, 1);
      removed.cancelled = true;
      reportQueue();
      chrome.runtime.sendMessage({ type: "off:error", id: removed.id, tabId: removed.tabId, error: "ERR_CANCELLED" }).catch(() => {});
      scheduleIdleUnload();
    } else if (job && job.id === msg.id) {
      job.cancelled = true;
    }
    return;
  }

  if (msg.type === "off:cancelTab") {
    for (let i = waiting.length - 1; i >= 0; i--) {
      if (waiting[i].tabId === msg.tabId) {
        waiting[i].cancelled = true;
        waiting.splice(i, 1);
      }
    }
    if (job && job.tabId === msg.tabId) job.cancelled = true;
    reportQueue();
    scheduleIdleUnload();
    return;
  }

  if (msg.type === "off:clearModel") {
    if (!job && waiting.length === 0) disposeLoaded(msg.model);
    return;
  }

  if (msg.type !== "off:transcribe") return;
  clearIdleTimer();
  const me = { id: msg.id, tabId: msg.tabId, cancelled: false };
  waiting.push(me);
  reportQueue();
  sendResponse({ ok: true });

  queue = queue.then(async () => {
    const idx = waiting.indexOf(me);
    if (idx !== -1) waiting.splice(idx, 1);
    if (me.cancelled) return;
    job = me;
    reportQueue();
    const keepalive = setInterval(() => {
      chrome.runtime.sendMessage({ type: "off:keepalive" }).catch(() => {});
    }, KEEPALIVE_MS);
    try {
      const res = await run(msg);
      if (!me.cancelled) {
        chrome.runtime.sendMessage({ type: "off:result", id: me.id, tabId: me.tabId, ...res }).catch(() => {});
      }
    } catch (e) {
      const err = String((e && e.message) || e);
      if (!me.cancelled || err === "ERR_CANCELLED") {
        chrome.runtime.sendMessage({ type: "off:error", id: me.id, tabId: me.tabId, error: err }).catch(() => {});
      }
    } finally {
      clearInterval(keepalive);
      job = null;
      scheduleIdleUnload();
    }
  });
});
