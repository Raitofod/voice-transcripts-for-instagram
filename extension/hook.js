// MAIN world: read Instagram's own GraphQL responses and extract voice-message audio URLs.
(() => {
  const ORIGIN = window.location.origin;
  const AUDIO_CDN = /^https:\/\/([a-z0-9-]+\.)*(fbsbx\.com|fbcdn\.net|cdninstagram\.com)\//i;
  const MAX_FOUND = 500;
  const found = new Map(); // attachment_fbid -> url

  function remember(id, url) {
    if (found.get(id) === url) return;
    if (found.has(id)) found.delete(id);
    else if (found.size >= MAX_FOUND) found.delete(found.keys().next().value);
    found.set(id, url);
    window.postMessage({ __igvt: "audio", id, url }, ORIGIN);
  }

  function walk(node) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (node.attachment_fbid && node.attachment_cdn_url) {
      remember(String(node.attachment_fbid), node.attachment_cdn_url);
    }
    for (const k of Object.keys(node)) walk(node[k]);
  }

  function scan(text) {
    if (typeof text !== "string" || !text.includes("attachment_cdn_url")) return;
    try { walk(JSON.parse(text)); return; } catch (_) {}
    for (const line of text.split("\n")) {
      if (line.includes("attachment_cdn_url")) { try { walk(JSON.parse(line)); } catch (_) {} }
    }
  }

  // Voice messages that arrive in real time (over Instagram's websocket) never go through fetch/XHR.
  // Their data is still in the React tree: the bubble's Relay snapshot holds audio_attachments[] with
  // attachment_cdn_url (+ attachment_fbid, which is still null for a message that just arrived).
  // Walk up from the bubble's waveform <svg> (tagged by content.js) and take the nearest match.
  function findInReact(svgKey, id) {
    const svg = document.querySelector(`svg[data-igvt-key="${CSS.escape(svgKey)}"]`);
    if (!svg) return null;
    const key = Object.keys(svg).find((k) => k.startsWith("__reactFiber$"));
    if (key) {
      const anyId = !/^\d+$/.test(id);
      const seen = new WeakSet();
      const search = (node, depth) => {
        if (!node || typeof node !== "object" || depth > 8 || seen.has(node)) return null;
        seen.add(node);
        if (typeof node.attachment_cdn_url === "string" && (anyId || String(node.attachment_fbid) === id)) return node.attachment_cdn_url;
        for (const k in node) {
          if (k === "children" || k === "_owner" || k.startsWith("__react")) continue;
          let v;
          try { v = node[k]; } catch (_) { continue; }
          if (v && typeof v === "object" && !(v instanceof Node)) {
            const hit = search(v, depth + 1);
            if (hit) return hit;
          }
        }
        return null;
      };
      for (let f = svg[key], level = 0; f && level < 40; f = f.return, level++) {
        const hit = search(f.memoizedState, 0) || search(f.memoizedProps, 0);
        if (hit) return hit;
      }
    }
    // Fallback: if the user played the message, an <audio> element may exist inside the same message row.
    const row = svg.closest('[role="row"]') || (svg.parentElement && svg.parentElement.parentElement);
    const audio = row && row.querySelector("audio[src]");
    if (audio && AUDIO_CDN.test(audio.src)) return audio.src;
    return null;
  }

  window.addEventListener("message", (e) => {
    if (e.source !== window || e.origin !== ORIGIN || !e.data || e.data.__igvt !== "resolve") return;
    const { key, id } = e.data;
    let url = null;
    try { url = findInReact(String(key), String(id)); } catch (_) {}
    window.postMessage({ __igvt: "resolved", key, url: url || found.get(String(id)) || null }, ORIGIN);
  });

  // Only API responses can carry thread data; skip media, scripts and streams.
  const isApi = (url) => /\/(api|graphql)\b/.test(String(url || ""));
  const isTextLike = (ct) => !ct || /json|text|javascript/i.test(ct);

  const origFetch = window.fetch;
  window.fetch = async function () {
    const res = await origFetch.apply(this, arguments);
    try {
      if (res.ok && isApi(res.url) && isTextLike(res.headers.get("content-type"))) {
        res.clone().text().then(scan).catch(() => {});
      }
    } catch (_) {}
    return res;
  };

  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function () {
    this.addEventListener("load", () => {
      try {
        if (this.status >= 200 && this.status < 300 && isApi(this.responseURL) && (this.responseType === "" || this.responseType === "text")) {
          scan(this.responseText);
        }
      } catch (_) {}
    }, { once: true });
    return origSend.apply(this, arguments);
  };
})();
