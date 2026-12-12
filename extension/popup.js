import { MODELS, DEFAULT_MODEL, LANGUAGES, DEFAULT_LANGUAGE, isNewer } from "./models.js";

const t = (key, ...subs) => chrome.i18n.getMessage(key, subs.map(String)) || key;
const $ = (id) => document.getElementById(id);
const note = $("note");

document.documentElement.lang = chrome.i18n.getUILanguage();
document.documentElement.dir = chrome.i18n.getMessage("@@bidi_dir");
document.querySelectorAll("[data-i18n]").forEach((el) => (el.textContent = t(el.dataset.i18n)));
$("version").textContent = "v" + chrome.runtime.getManifest().version;

const fmt = (bytes) => (bytes >= 1e9 ? (bytes / 1e9).toFixed(1) + " GB" : Math.round(bytes / 1e6) + " MB");

// Model files live in the Cache API of this extension's origin (transformers.js stores them there).
async function cacheEntries(modelId) {
  const found = [];
  for (const name of await caches.keys()) {
    const cache = await caches.open(name);
    for (const req of await cache.keys()) {
      if (req.url.includes(`/${modelId}/resolve/`)) found.push({ cache, req });
    }
  }
  return found;
}

// Read size from Content-Length headers only (avoid loading 700 MB blobs into popup RAM).
async function cachedBytes(entries, fallbackBytes) {
  let total = 0;
  for (const { cache, req } of entries) {
    const res = await cache.match(req);
    if (!res) continue;
    total += Number(res.headers.get("content-length")) || 0;
  }
  return total || fallbackBytes;
}

let renderSeq = 0;
async function renderModels(selectedOverride) {
  const seq = ++renderSeq;
  const modelKey = selectedOverride ?? (await chrome.storage.local.get("model")).model;
  const selected = MODELS[modelKey] ? modelKey : DEFAULT_MODEL;
  const cards = [];

  for (const [key, m] of Object.entries(MODELS)) {
    const entries = await cacheEntries(m.id);
    const bytes = entries.length ? await cachedBytes(entries, m.sizeMB * 1e6) : 0;
    if (seq !== renderSeq) return; // superseded by a newer render

    const card = document.createElement("label");
    card.className = "card" + (key === selected ? " on" : "");

    const radio = document.createElement("input");
    radio.type = "radio";
    radio.name = "model";
    radio.checked = key === selected;
    radio.addEventListener("change", async () => {
      await chrome.storage.local.set({ model: key });
      note.textContent = t("noteSaved");
      renderModels(key);
    });

    const name = Object.assign(document.createElement("div"), { className: "name", textContent: t(`model_${key}`) });
    const desc = Object.assign(document.createElement("div"), { className: "desc", textContent: t(`model_${key}_desc`) });

    const status = document.createElement("div");
    status.className = "status" + (entries.length ? " ok" : "");
    const text = document.createElement("span");
    text.textContent = entries.length
      ? t("statusDownloaded", fmt(bytes))
      : t("statusNotDownloaded", fmt(m.sizeMB * 1e6));
    status.append(text);

    if (entries.length) {
      const del = Object.assign(document.createElement("button"), {
        type: "button",
        className: "btn-danger",
        textContent: t("btnDelete"),
      });
      del.addEventListener("click", async (ev) => {
        ev.preventDefault();
        if (!confirm(t("confirmDelete", t(`model_${key}`)))) return;
        for (const { cache, req } of entries) await cache.delete(req);
        chrome.runtime.sendMessage({ type: "popup:clearModel", model: key }).catch(() => {});
        note.textContent = t("noteDeleted", t(`model_${key}`));
        renderModels(selected);
      });
      status.append(del);
    }

    card.append(radio, name, desc, status);
    cards.push(card);
  }
  if (seq === renderSeq) $("models").replaceChildren(...cards);
}

function renderLanguage(savedLanguage) {
  const select = $("language");
  const names = new Intl.DisplayNames([chrome.i18n.getUILanguage()], { type: "language" });
  const nameOf = (code) => { try { return names.of(code === "jw" ? "jv" : code); } catch (_) { return code; } };
  const options = LANGUAGES.map((code) => [code, nameOf(code)]).sort((a, b) => a[1].localeCompare(b[1]));
  select.replaceChildren(
    new Option(t("languageAuto"), "auto"),
    ...options.map(([code, name]) => new Option(name.charAt(0).toLocaleUpperCase() + name.slice(1), code)),
  );
  select.value = savedLanguage || DEFAULT_LANGUAGE;
  select.addEventListener("change", async () => {
    await chrome.storage.local.set({ language: select.value });
    note.textContent = t("noteSaved");
  });
}

function renderCompare(savedCompare) {
  const box = $("compare");
  box.checked = !!savedCompare;
  box.addEventListener("change", async () => {
    await chrome.storage.local.set({ compare: box.checked });
    note.textContent = t("noteSaved");
  });
}

function renderHistory(transcripts) {
  const count = transcripts && typeof transcripts === "object" ? Object.keys(transcripts).length : 0;
  $("historyCount").textContent = t("historyCount", count);
  $("clearHistory").hidden = count === 0;
}

function renderUpdateState(updateCheck, latestVersion) {
  const box = $("updateCheck");
  box.checked = updateCheck !== false;
  const available = box.checked && !!latestVersion && isNewer(latestVersion, chrome.runtime.getManifest().version);
  $("update").hidden = !available;
  if (available) $("updateText").textContent = t("updateAvailable", latestVersion);
}

async function renderAccel() {
  const el = $("accel");
  let gpu = false;
  try { gpu = !!(navigator.gpu && (await navigator.gpu.requestAdapter())); } catch (_) {}
  el.textContent = gpu ? "WebGPU" : "CPU";
  el.classList.toggle("gpu", gpu);
  el.hidden = false;
}

async function init() {
  const prefs = await chrome.storage.local.get(["model", "language", "compare", "updateCheck", "latestVersion", "transcripts"]);
  renderModels(prefs.model);
  renderLanguage(prefs.language);
  renderCompare(prefs.compare);
  renderHistory(prefs.transcripts);
  renderUpdateState(prefs.updateCheck, prefs.latestVersion);
  renderAccel();

  $("clearHistory").addEventListener("click", async () => {
    await chrome.storage.local.remove("transcripts");
    renderHistory(null);
    note.textContent = t("noteHistoryCleared");
  });

  $("updateCheck").addEventListener("change", async () => {
    await chrome.storage.local.set({ updateCheck: $("updateCheck").checked });
    note.textContent = t("noteSaved");
  });

  chrome.storage.onChanged.addListener(async (c, area) => {
    if (area !== "local") return;
    if (c.latestVersion || c.updateCheck) {
      const s = await chrome.storage.local.get(["updateCheck", "latestVersion"]);
      renderUpdateState(s.updateCheck, s.latestVersion);
    }
    if (c.transcripts) renderHistory(c.transcripts.newValue);
  });
}

init();
