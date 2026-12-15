const idPattern = /^[a-f0-9-]{36}$/;

export function entryIdFromRoute(value) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value, "http://pond.local");
    const id = url.searchParams.get("entry") ?? /\/entry\/([a-f0-9-]{36})\/?$/.exec(url.pathname)?.[1];
    return idPattern.test(id ?? "") ? id : null;
  } catch { return null; }
}

export function watchEntryLinks(onEntry) {
  let lastId;
  const receive = route => {
    const id = entryIdFromRoute(route);
    if (id && id !== lastId) onEntry(id);
    lastId = id;
  };
  receive(window.location.href);
  const fromParent = event => {
    if (event.source !== window.parent || event.origin !== window.location.origin || event.data?.type !== "home-assistant/properties") return;
    receive(event.data.route?.path);
  };
  window.addEventListener("message", fromParent);
  if (window.parent !== window) {
    try { receive(window.parent.location.href); } catch { /* Wait for the authenticated HA route message. */ }
    window.parent.postMessage({ type: "home-assistant/subscribe-properties" }, window.location.origin);
  }
  return {
    clear() {
      lastId = null;
      const local = new URL(window.location.href);
      if (local.searchParams.has("entry")) {
        local.searchParams.delete("entry");
        history.replaceState(null, "", local);
      }
      if (window.parent !== window) {
        try {
          const parent = new URL(window.parent.location.href);
          const base = parent.pathname.replace(/\/entry\/[a-f0-9-]{36}\/?$/, "");
          if (base !== parent.pathname) window.parent.postMessage({ type: "home-assistant/navigate", path: base, options: { replace: true } }, window.location.origin);
        } catch { /* The report can still be closed when embedded across origins. */ }
      }
    }
  };
}
