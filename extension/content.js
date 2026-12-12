// ISOLATED world: add a "Transcribe" control under each voice message and show the result.
const ORIGIN = window.location.origin;
const MAX_URLS = 500;
const MAX_BOXES = 200;
const MAX_CACHED_TRANSCRIPTS = 200;

const isAlive = () => { try { return !!(chrome.runtime && chrome.runtime.id); } catch (_) { return false; } };
const t = (key, ...subs) => {
  try { return chrome.i18n.getMessage(key, subs.map(String)) || key; } catch (_) { return key; }
};
const audioUrls = new Map(); // attachment_fbid -> CDN url (sent by hook.js)
const pendingJobs = new Map(); // job id -> { resolve, reject, onProgress }
const langNames = (() => {
  try { return new Intl.DisplayNames([chrome.i18n.getUILanguage()], { type: "language" }); } catch (_) { return null; }
})();
const langName = (code) => {
  if (!code) return "";
  try { return langNames ? langNames.of(code === "jw" ? "jv" : code) : code; } catch (_) { return code; }
};

function rememberUrl(id, url) {
  if (audioUrls.has(id)) audioUrls.delete(id);
  else if (audioUrls.size >= MAX_URLS) audioUrls.delete(audioUrls.keys().next().value);
  audioUrls.set(id, url);
}

const resolvers = new Map(); // bubble key -> resolve(url)
window.addEventListener("message", (e) => {
  if (e.source !== window || e.origin !== ORIGIN || !e.data) return;
  if (e.data.__igvt === "audio") rememberUrl(e.data.id, e.data.url);
  if (e.data.__igvt === "resolved" && resolvers.has(e.data.key)) resolvers.get(e.data.key)(e.data.url);
});

// Ask hook.js (page world) for the audio URL of the bubble whose <svg> carries data-igvt-key=key. It reads
// it from the bubble's React data, which also covers voice messages received live (their attachment id is
// still "null" in the page). Falls back to the URL seen in Instagram's API responses.
function audioUrl(key, fbid) {
  return new Promise((resolve) => {
    const done = (url) => { resolvers.delete(key); clearTimeout(timer); resolve(url || audioUrls.get(fbid) || null); };
    const timer = setTimeout(() => done(null), 1000);
    resolvers.set(key, done);
    window.postMessage({ __igvt: "resolve", key, id: fbid }, ORIGIN);
  });
}

// Local transcript cache persisted in chrome.storage.local (keyed by attachment_fbid).
let transcriptCache = {};
if (isAlive()) {
  chrome.storage.local.get("transcripts").then(({ transcripts }) => {
    if (transcripts && typeof transcripts === "object") transcriptCache = transcripts;
  }).catch(() => {});

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.transcripts) {
      transcriptCache = changes.transcripts.newValue || {};
    }
  });

  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || typeof msg.type !== "string") return;
    const job = pendingJobs.get(msg.id);
    if (!job) return;
    if (msg.type === "ig:progress") {
      if (job.onProgress) job.onProgress(msg);
    } else if (msg.type === "ig:result") {
      pendingJobs.delete(msg.id);
      job.resolve({ text: msg.text, language: msg.language });
    } else if (msg.type === "ig:error") {
      pendingJobs.delete(msg.id);
      job.reject(new Error(msg.error || "?"));
    }
  });
}

async function saveTranscript(fbid, entries) {
  if (!isId(fbid) || !isAlive()) return;
  try {
    const { transcripts = {} } = await chrome.storage.local.get("transcripts");
    transcripts[fbid] = { entries, ts: Date.now() };
    const keys = Object.keys(transcripts);
    if (keys.length > MAX_CACHED_TRANSCRIPTS) {
      keys.sort((a, b) => (transcripts[a].ts || 0) - (transcripts[b].ts || 0));
      for (let i = 0; i < keys.length - MAX_CACHED_TRANSCRIPTS; i++) delete transcripts[keys[i]];
    }
    transcriptCache = transcripts;
    await chrome.storage.local.set({ transcripts });
  } catch (_) {}
}

function progressText(p) {
  switch (p.phase) {
    case "queued": return t("progressQueued", p.ahead);
    case "prepare": return t("progressPrepare");
    case "load": return p.pct == null ? t("progressLoad", t(`model_${p.model}`)) : t("progressLoadPct", t(`model_${p.model}`), Math.round(p.pct));
    case "detect": return t("progressDetect");
    case "transcribe": return t("progressTranscribe", Math.round(p.pct));
    default: return t("progressWaiting");
  }
}

function errorText(message) {
  if (message === "ERR_AUDIO_MISSING" || message === "ERR_AUDIO_URL") return t("errAudioMissing");
  if (message === "ERR_AUDIO_EMPTY") return t("errAudioEmpty");
  if (message === "ERR_CANCELLED") return t("errCancelled");
  if (message === "ERR_EXT_RELOADED") return t("errExtReloaded");
  const http = /^ERR_AUDIO_HTTP:(\d+)$/.exec(message);
  if (http) return t("errAudioHttp", http[1]);
  return t("errGeneric", message);
}

function transcribe(id, url, model, onProgress) {
  if (!isAlive()) return Promise.reject(new Error("ERR_EXT_RELOADED"));
  return new Promise((resolve, reject) => {
    pendingJobs.set(id, { resolve, reject, onProgress });
    try {
      chrome.runtime.sendMessage({ type: "ig:transcribe", id, url, model }, (res) => {
        if (chrome.runtime.lastError) {
          pendingJobs.delete(id);
          return reject(new Error(chrome.runtime.lastError.message));
        }
        if (!res || res.error) {
          pendingJobs.delete(id);
          return reject(new Error((res && res.error) || "?"));
        }
      });
    } catch (_) {
      pendingJobs.delete(id);
      reject(new Error("ERR_EXT_RELOADED"));
    }
  });
}

function cancelJob(id) {
  if (!isAlive()) return;
  try { chrome.runtime.sendMessage({ type: "ig:cancel", id }).catch(() => {}); } catch (_) {}
}

const css = (el, style) => { el.style.cssText = style; return el; };
const div = (style) => css(document.createElement("div"), style);

// Small stroked icon (24x24 path, drawn in the text colour).
function icon(d, size = 14) {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", size);
  svg.setAttribute("height", size);
  svg.setAttribute("aria-hidden", "true");
  svg.style.cssText = "flex:none;fill:none;stroke:currentColor;stroke-width:2.2;stroke-linecap:round;stroke-linejoin:round;";
  const path = document.createElementNS(NS, "path");
  path.setAttribute("d", d);
  svg.appendChild(path);
  return svg;
}
const ICON_TRANSCRIBE = "M3 10v4M6.5 7v10M10 9.5v5M14 8h7M14 12h5M14 16h6"; // waveform turning into lines of text
const ICON_COPY = "M9 9h10v11H9zM5 15H4V4h11v1";
const ICON_DONE = "M5 12.5l4.5 4.5L19 7.5";
const ICON_RETRY = "M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5";
const ICON_CANCEL = "M6 6l12 12M18 6L6 18";

function actionLink(iconPath, text, onClick) {
  const b = document.createElement("button");
  b.type = "button";
  css(b, "all:unset;cursor:pointer;display:inline-flex;align-items:center;gap:4px;margin-left:10px;font-weight:600;");
  const label = document.createTextNode(text);
  b.append(icon(iconPath, 12), label);
  b.onmouseenter = () => (b.style.textDecoration = "underline");
  b.onmouseleave = () => (b.style.textDecoration = "none");
  b.addEventListener("click", (ev) => { ev.stopPropagation(); onClick(b, label); });
  return b;
}

// "Copy" link shown next to a finished transcript.
function copyButton(text) {
  let resetTimer = null;
  return actionLink(ICON_COPY, t("btnCopy"), async (b, label) => {
    try { await navigator.clipboard.writeText(text); } catch (_) { return; }
    clearTimeout(resetTimer);
    b.firstChild.replaceWith(icon(ICON_DONE, 12));
    label.textContent = t("copied");
    resetTimer = setTimeout(() => {
      b.firstChild.replaceWith(icon(ICON_COPY, 12));
      label.textContent = t("btnCopy");
    }, 1500);
  });
}

// One result block: optional title, text, progress bar, muted footer.
// Once its job starts (not while queued), the footer counts the elapsed seconds. A remaining-time estimate
// is never reliable here: speed depends on the hardware, the speech and Whisper's windows.
// When done, the footer shows: language · total time + Copy / Re-transcribe.
function makeSection(title, { onCancel, onRetranscribe } = {}) {
  const el = div("margin-top:8px;");
  const head = div("font-size:11px;font-weight:700;letter-spacing:.05em;text-transform:uppercase;opacity:.6;margin-bottom:2px;");
  head.textContent = title || "";
  head.hidden = !title;
  const out = div("white-space:pre-wrap;word-break:break-word;user-select:text;");
  const track = div("display:none;height:3px;border-radius:2px;margin-top:6px;background:rgba(128,128,128,.25);overflow:hidden;");
  const fill = div("height:100%;width:0;border-radius:2px;background:currentColor;opacity:.8;transition:width .3s ease;");
  const foot = div("font-size:11px;opacity:.55;margin-top:4px;display:flex;align-items:center;flex-wrap:wrap;");
  const footText = document.createElement("span");
  foot.appendChild(footText);
  foot.hidden = true;
  track.appendChild(fill);
  el.append(head, out, track, foot);

  let sweep = null;
  let clock = null, t0 = null;
  let cancelBtn = null;
  const elapsed = () => Math.round((Date.now() - (t0 || Date.now())) / 1000);
  const tick = () => {
    try { footText.textContent = "⏱ " + t("seconds", elapsed()); } catch (_) { clearInterval(clock); } // extension reloaded
  };
  const stopSweep = () => { if (sweep) { sweep.cancel(); sweep = null; fill.style.marginLeft = "0"; } };

  const ensureCancelBtn = () => {
    if (!onCancel || cancelBtn) return;
    cancelBtn = actionLink(ICON_CANCEL, t("btnCancel"), () => {
      cancelBtn.disabled = true;
      onCancel();
    });
    foot.appendChild(cancelBtn);
  };

  return {
    el,
    elapsed,
    progress(text, pct, running) {
      out.style.opacity = "0.65";
      out.style.fontSize = "13px";
      out.textContent = text;
      track.style.display = "block";
      foot.hidden = false;
      if (running && !clock) { t0 = Date.now(); clock = setInterval(tick, 1000); }
      if (clock) tick();
      ensureCancelBtn();
      if (pct == null) {
        if (sweep) return;
        fill.style.transition = "none";
        fill.style.width = "30%";
        sweep = fill.animate([{ marginLeft: "-30%" }, { marginLeft: "100%" }], { duration: 1200, iterations: Infinity });
      } else {
        stopSweep();
        fill.style.transition = "width .3s ease";
        fill.style.width = Math.max(0, Math.min(100, pct)) + "%";
      }
    },
    finish(text, meta, isError, copyable, showRetranscribe = false) {
      stopSweep();
      clearInterval(clock);
      clock = null;
      track.style.display = "none";
      out.style.opacity = isError ? "0.75" : "1";
      out.style.fontSize = isError ? "13px" : "";
      out.textContent = text;
      foot.replaceChildren(footText);
      cancelBtn = null;
      footText.textContent = meta || "";
      if (copyable) foot.appendChild(copyButton(text));
      if (showRetranscribe && onRetranscribe) {
        foot.appendChild(actionLink(ICON_RETRY, t("btnRetranscribe"), onRetranscribe));
      }
      foot.hidden = !meta && !copyable && !showRetranscribe;
    },
  };
}

let bubbleCount = 0;
// Instagram unmounts and re-creates message rows (scrolling, replying, jumping to the latest message).
// Keep active/completed controls by attachment id (LRU-capped), so a transcription in progress or done survives it.
const boxes = new Map(); // attachment_fbid -> our control
const isId = (id) => /^\d+$/.test(id);

function rememberBox(fbid, box) {
  if (!isId(fbid)) return;
  if (boxes.has(fbid)) boxes.delete(fbid);
  else if (boxes.size >= MAX_BOXES) {
    // Prefer evicting a detached box before an on-screen one.
    let victim = boxes.keys().next().value;
    for (const [k, el] of boxes) { if (!el.isConnected) { victim = k; break; } }
    boxes.delete(victim);
  }
  boxes.set(fbid, box);
}

function mount(svg, mountedId) {
  const playerRow = svg.parentElement;
  const holder = playerRow && playerRow.parentElement;
  if (!holder || holder.dataset.igvt) return; // already has our control (the waveform was re-rendered)
  holder.dataset.igvt = "1";

  // Hide Instagram's own transcription control (it fails with "Unable to transcribe"); it sits right after the player.
  const native = playerRow.nextElementSibling;
  if (native && native.getAttribute("role") === "button") native.style.display = "none";

  // Bring back the control of a message whose row was re-created (not of a copy still on screen).
  const kept = boxes.get(mountedId);
  if (kept && !kept.isConnected) { holder.appendChild(kept); return; }

  const box = div("margin:2px 12px 10px;font-size:14px;line-height:1.4;color:inherit;max-width:320px;");
  const btn = document.createElement("button");
  btn.type = "button";
  btn.textContent = t("btnTranscribe");
  css(btn, "all:unset;cursor:pointer;display:inline-flex;align-items:center;gap:6px;padding:3px 10px;border-radius:999px;" +
    "font-size:12px;font-weight:600;color:inherit;background:rgba(128,128,128,.18);");
  btn.prepend(icon(ICON_TRANSCRIBE));
  btn.onmouseenter = () => (btn.style.background = "rgba(128,128,128,.3)");
  btn.onmouseleave = () => (btn.style.background = "rgba(128,128,128,.18)");
  const results = div("");
  box.append(btn, results);
  holder.appendChild(box);

  let busy = false;
  async function startTranscription() {
    if (busy) return;
    busy = true;
    btn.style.display = "none";
    results.textContent = "";

    try {
      // Instagram may have re-rendered the waveform since mounting (e.g. once a live message gets its id).
      const cp = holder.querySelector('clipPath[id^="waveform-clip-path-"]');
      const current = (cp && cp.closest("svg")) || svg;
      const fbid = cp ? cp.id.slice("waveform-clip-path-".length) : mountedId;
      rememberBox(fbid, box);

      const key = "b" + ++bubbleCount;
      current.dataset.igvtKey = key;
      const url = await audioUrl(key, fbid);

      if (!isAlive()) throw new Error("ERR_EXT_RELOADED");
      const { compare } = await chrome.storage.local.get("compare");
      const models = compare ? ["fast", "accurate"] : [undefined]; // undefined = model chosen in the popup

      let cancelled = false;
      const activeIds = [];
      const cancelAll = () => {
        if (cancelled) return;
        cancelled = true;
        for (const id of activeIds) cancelJob(id);
      };

      const sections = models.map((m) => {
        const s = makeSection(m ? t(`model_${m}`) : "", {
          onCancel: cancelAll,
          onRetranscribe: () => startTranscription(),
        });
        s.progress(t("progressWaiting"), null);
        results.appendChild(s.el);
        return s;
      });

      let failed = false;
      const completed = [];
      for (let i = 0; i < models.length; i++) {
        if (cancelled) break;
        const id = `${key}#${models[i] || "default"}`;
        activeIds.push(id);
        const s = sections[i];
        try {
          if (!url) throw new Error("ERR_AUDIO_MISSING");
          const res = await transcribe(id, url, models[i], (p) => s.progress(progressText(p), p.pct, p.phase !== "queued"));
          const sec = s.elapsed();
          completed.push({ model: models[i] || null, text: res.text, language: res.language, elapsed: sec });
          s.finish(
            res.text || t("noSpeech"),
            `${langName(res.language)} · ${t("seconds", sec)}`,
            false,
            !!res.text,
            i === models.length - 1,
          );
        } catch (err) {
          if (err.message === "ERR_CANCELLED" || cancelled) {
            cancelled = true;
            break;
          }
          s.finish(errorText(err.message), "", true);
          failed = true;
        }
      }

      if (cancelled) {
        results.textContent = "";
        btn.lastChild.textContent = t("btnTranscribe");
        btn.style.display = "inline-flex";
      } else if (failed) {
        btn.lastChild.textContent = t("btnRetry");
        btn.style.display = "inline-flex";
      } else if (completed.length) {
        saveTranscript(fbid, completed);
      }
    } catch (err) {
      const s = makeSection("");
      s.finish(errorText(err.message), "", true);
      results.replaceChildren(s.el);
      btn.lastChild.textContent = t("btnRetry");
      btn.style.display = "inline-flex";
    } finally {
      busy = false;
    }
  }

  btn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    startTranscription();
  });

  // Restore saved transcript immediately if this voice message was previously transcribed.
  const cached = isId(mountedId) && transcriptCache[mountedId];
  if (cached && Array.isArray(cached.entries) && cached.entries.length) {
    rememberBox(mountedId, box);
    btn.style.display = "none";
    cached.entries.forEach((entry, i) => {
      const s = makeSection(entry.model ? t(`model_${entry.model}`) : "", {
        onRetranscribe: () => startTranscription(),
      });
      s.finish(
        entry.text || t("noSpeech"),
        `${langName(entry.language)} · ${t("seconds", entry.elapsed ?? 0)}`,
        false,
        !!entry.text,
        i === cached.entries.length - 1,
      );
      results.appendChild(s.el);
    });
  }
}

function scan() {
  if (!isAlive()) { observer.disconnect(); return; }
  if (!location.pathname.startsWith("/direct")) return;
  document.querySelectorAll('clipPath[id^="waveform-clip-path-"]').forEach((cp) => {
    const svg = cp.closest("svg");
    if (!svg || svg.dataset.igvt) return;
    svg.dataset.igvt = "1";
    mount(svg, cp.id.slice("waveform-clip-path-".length));
  });
}

let timer = null;
const observer = new MutationObserver((mutations) => {
  if (!location.pathname.startsWith("/direct")) return;
  if (!mutations.some((m) => m.addedNodes.length > 0)) return;
  clearTimeout(timer);
  timer = setTimeout(scan, 300);
});
observer.observe(document, { childList: true, subtree: true });
document.addEventListener("DOMContentLoaded", scan);
