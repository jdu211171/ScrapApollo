// background.js — Service worker for cross-tab message routing
// ─────────────────────────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {

  // --- FILL FORM in a specific tab ---
  if (message.action === "fillForm") {
    const { targetTabId, flightData } = message;

    chrome.scripting.executeScript(
      {
        target: { tabId: targetTabId },
        func: fillBookingForm,
        args: [flightData],
      },
      (results) => {
        if (chrome.runtime.lastError) {
          sendResponse({ success: false, error: chrome.runtime.lastError.message });
        } else {
          const result = results && results[0] && results[0].result;
          sendResponse({ success: true, result });
        }
      }
    );
    return true; // keep channel open for async response
  }

  // --- SAVE scraped data to session storage ---
  if (message.action === "saveFlightData") {
    chrome.storage.session.set({ lastFlightData: message.flightData }, () => {
      sendResponse({ success: true });
    });
    return true;
  }

  // --- LOAD last scraped data ---
  if (message.action === "loadFlightData") {
    chrome.storage.session.get("lastFlightData", (data) => {
      sendResponse({ flightData: data.lastFlightData || null });
    });
    return true;
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// fillBookingForm — injected into the Voyagu booking tab via executeScript.
//
// Target fields (identified by data-id attributes in the Angular form):
//   1. textarea[data-id="sabrePnrCode"]   → paste all Apollo segment codes
//   2. dropdown-v2[data-id="fareType"]    → select "Published"
//   3. input[data-id="amount"]            → ticket price (numeric)
//   4. dropdown-v2[data-id="is-direct"]   → select "True"
//
// Root cause of previous failures:
//   • Angular pre-renders ALL option elements hidden in the DOM. Snapshotting
//     DOM *presence* meant every option was in "before" and got skipped.
//   • Calling plain .click() on an inner span/div was not being processed by
//     Angular's event system — the component's (click) handler lives on the
//     outer cursor-pointer wrapper, and Angular zone detection needs real
//     PointerEvent + MouseEvent sequences to fire reliably.
//
// Fix:
//   • Snapshot *visibility* (getBoundingClientRect) instead of DOM presence.
//   • Use realClick() which dispatches the full pointerdown → mousedown →
//     pointerup → mouseup → click sequence with clientX/Y coordinates.
//   • Use document.elementFromPoint() to get the ACTUAL topmost interactive
//     element at the option's visual position, not a child text node.
//   • Final fallback: elementsFromPoint probe scan below the trigger.
// ─────────────────────────────────────────────────────────────────────────────
async function fillBookingForm(flightData) {

  const results = { filled: [], skipped: [], errors: [] };

  // ── sleep ─────────────────────────────────────────────────────────────────
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ── realClick ─────────────────────────────────────────────────────────────
  // Dispatches the full browser pointer/mouse event sequence that Angular's
  // zone.js and component (click) listeners expect.
  // Using only .click() on inner nodes often fails because the component's
  // HostListener / template (click) binding sits on the outer wrapper element,
  // and some Angular builds stop propagation or rely on pointer events.
  function realClick(el) {
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const cx = rect.width  > 0 ? rect.left + rect.width  / 2 : 0;
    const cy = rect.height > 0 ? rect.top  + rect.height / 2 : 0;
    const base = {
      bubbles: true, cancelable: true, view: window,
      clientX: cx, clientY: cy,
      screenX: cx, screenY: cy,
    };
    el.dispatchEvent(new PointerEvent("pointerover",  { ...base, pointerId: 1 }));
    el.dispatchEvent(new MouseEvent ("mouseover",     base));
    el.dispatchEvent(new PointerEvent("pointerdown",  { ...base, pointerId: 1 }));
    el.dispatchEvent(new MouseEvent ("mousedown",     base));
    el.dispatchEvent(new PointerEvent("pointerup",    { ...base, pointerId: 1 }));
    el.dispatchEvent(new MouseEvent ("mouseup",       base));
    el.dispatchEvent(new MouseEvent ("click",         base));
  }

  // ── Angular-compatible input/textarea value setter ────────────────────────
  // Uses the native property descriptor so Angular / Formly detects the change.
  function setNgValue(el, value) {
    el.focus();
    const proto =
      el.tagName === "TEXTAREA"
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
    if (descriptor && descriptor.set) {
      descriptor.set.call(el, value);
    } else {
      el.value = value;
    }
    el.dispatchEvent(new Event("input",  { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    el.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, key: "End" }));
    el.blur();
  }

  // ── pickDropdownOption ────────────────────────────────────────────────────
  //
  // Opens dropdown-v2[data-id=X] and selects the option matching optionText.
  //
  // Strategy order:
  //   1. VISIBILITY DIFF — build a Set of every *visible* span.text + every
  //      visible [class*="cursor-pointer"] element BEFORE clicking. After
  //      clicking, any matching element not in that set just became visible
  //      (Angular toggled it from hidden to shown). Use elementFromPoint at
  //      its centre to get the real topmost interactive element, then realClick.
  //   2. elementsFromPoint PROBE — scan pixel rows below the trigger looking
  //      for a visible element whose textContent exactly matches. realClick it.
  //   3. CDK OVERLAY — search .cdk-overlay-container for a visible match.
  //   4. FULL-PAGE SCAN — last resort: any visible span.text / li / [role=option]
  //      on the page that matches and is not inside the trigger.
  //
  async function pickDropdownOption(dataId, optionText) {
    const dropdown = document.querySelector(`dropdown-v2[data-id="${dataId}"]`);
    if (!dropdown) {
      return { ok: false, reason: `No <dropdown-v2 data-id="${dataId}"> in DOM` };
    }

    const trigger = dropdown.querySelector(".wrapper");
    if (!trigger) {
      return { ok: false, reason: `No .wrapper trigger in dropdown[data-id="${dataId}"]` };
    }

    const lowerTarget = optionText.toLowerCase().trim();

    // Build a Set of elements that are VISIBLE right now.
    // We track both span.text (option labels) and cursor-pointer wrappers
    // (option containers) because Angular may toggle either.
    function snapshotVisible() {
      const s = new Set();
      const sel = 'span.text, [class*="cursor-pointer"]';
      for (const el of document.querySelectorAll(sel)) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) s.add(el);
      }
      return s;
    }

    const visibleBefore   = snapshotVisible();
    const dropRect        = dropdown.getBoundingClientRect();
    const triggerRect     = trigger.getBoundingClientRect();

    // Open the dropdown with a real click
    realClick(trigger);

    // ══════════════════════════════════════════════════════════════════════
    // STRATEGY 0 — direct dropdown-item-v2 query with polling wait
    //
    // Poll every 200ms (up to 2500ms) for dropdown-item-v2 elements to
    // appear. Angular sometimes takes 600–1500ms to render the list on the
    // first open or after a prior selection resets the component.
    // ══════════════════════════════════════════════════════════════════════
    {
      const POLL_INTERVAL = 200;
      const POLL_TIMEOUT  = 2500;
      let   elapsed       = 0;
      let   matched       = null;

      while (elapsed < POLL_TIMEOUT) {
        await sleep(POLL_INTERVAL);
        elapsed += POLL_INTERVAL;

        const items = dropdown.querySelectorAll("dropdown-item-v2");
        if (!items.length) continue; // list not rendered yet

        for (const item of items) {
          if (item.textContent.trim().toLowerCase() === lowerTarget) {
            matched = item;
            break;
          }
        }
        if (matched) break; // found it — stop polling
      }

      if (matched) {
        realClick(matched);
        await sleep(250);
        return { ok: true, via: "dropdown-item-v2-direct" };
      }
      // Items appeared but target wasn't among them (or timed out) — fall through
    }

    // ══════════════════════════════════════════════════════════════════════
    // STRATEGY 1 — visibility diff
    // ══════════════════════════════════════════════════════════════════════
    const sel1 = 'span.text, [class*="cursor-pointer"]';
    for (const el of document.querySelectorAll(sel1)) {
      // Was this element already visible before we opened the dropdown?
      if (visibleBefore.has(el)) continue;

      // Does its text match our target?
      if (el.textContent.trim().toLowerCase() !== lowerTarget) continue;

      // Is it actually visible now?
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;

      // Use elementFromPoint to get the actual topmost interactive element
      // at this position (avoids clicking an inner text node that has no handler).
      const cx = r.left + r.width  / 2;
      const cy = r.top  + r.height / 2;
      const topEl = document.elementFromPoint(cx, cy) || el;

      // Walk up from topEl to find the nearest clickable ancestor.
      // IMPORTANT: prefer dropdown-item-v2 and cursor-pointer over generic
      // [data-id] — the latter also matches container divs like dd-items
      // and the dropdown-v2 itself, which have no selection click handler.
      const clickTarget =
        topEl.closest("dropdown-item-v2") ||
        topEl.closest('[class*="cursor-pointer"]') ||
        topEl;

      realClick(clickTarget);
      await sleep(250);
      return { ok: true, via: "visibility-diff" };
    }

    // ══════════════════════════════════════════════════════════════════════
    // STRATEGY 2 — elementsFromPoint probe scan below the trigger
    // Scans pixel rows below the trigger opening looking for a visible
    // element whose textContent exactly matches our target.
    // ══════════════════════════════════════════════════════════════════════
    {
      const probeCx    = triggerRect.left + triggerRect.width / 2;
      const probeStart = triggerRect.bottom + 4;
      const probeEnd   = triggerRect.bottom + 380;

      for (let cy = probeStart; cy <= probeEnd; cy += 5) {
        const stack = document.elementsFromPoint(probeCx, cy);
        for (const el of stack) {
          // Skip the trigger itself and anything inside it
          if (el === trigger || trigger.contains(el)) continue;
          if (el === dropdown || el === document.body || el === document.documentElement) continue;

          const text = el.textContent.trim().toLowerCase();
          if (text !== lowerTarget) continue;

          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) continue;

          // Found a matching visible element at this scan position.
          // Walk up to the nearest clickable ancestor — prefer dropdown-item-v2
          // and cursor-pointer to avoid hitting container data-id elements.
          const clickTarget =
            el.closest("dropdown-item-v2") ||
            el.closest('[class*="cursor-pointer"]') ||
            el;

          realClick(clickTarget);
          await sleep(250);
          return { ok: true, via: "probe-scan" };
        }
      }
    }

    // ══════════════════════════════════════════════════════════════════════
    // STRATEGY 3 — Angular CDK overlay portal
    // ══════════════════════════════════════════════════════════════════════
    const cdk = document.querySelector(".cdk-overlay-container");
    if (cdk) {
      for (const el of cdk.querySelectorAll("*")) {
        if (el.textContent.trim().toLowerCase() !== lowerTarget) continue;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        const clickTarget =
          el.closest("dropdown-item-v2") ||
          el.closest('[class*="cursor-pointer"]') ||
          el;
        realClick(clickTarget);
        await sleep(250);
        return { ok: true, via: "cdk-overlay" };
      }
    }

    // ══════════════════════════════════════════════════════════════════════
    // STRATEGY 4 — full-page visible scan (last resort)
    // ══════════════════════════════════════════════════════════════════════
    for (const el of document.querySelectorAll('span.text, li, [role="option"]')) {
      if (el.textContent.trim().toLowerCase() !== lowerTarget) continue;
      if (trigger.contains(el) || el === trigger) continue;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      const clickTarget =
        el.closest("dropdown-item-v2") ||
        el.closest('[class*="cursor-pointer"]') ||
        el;
      realClick(clickTarget);
      await sleep(250);
      return { ok: true, via: "full-page-scan" };
    }

    // Nothing worked — close the open dropdown and report failure
    realClick(trigger);
    await sleep(150);
    return {
      ok: false,
      reason: `"${optionText}" — no visible option found for data-id="${dataId}"`,
    };
  }

  // ── extractPrice ──────────────────────────────────────────────────────────
  // Returns a clean numeric string from scraped price data.
  // Handles: "$1,234", "From $1,234", "$1,234.56", "1234", etc.
  function extractPrice(data) {
    const candidates = [
      data.totalLowestPrice,
      ...(data.brandedFares || []).map((f) => f.price),
    ].filter(Boolean);

    for (const raw of candidates) {
      const cleaned = raw.replace(/[^0-9.]/g, "");
      if (cleaned && !isNaN(parseFloat(cleaned))) return cleaned;
    }
    return "";
  }

  // ══════════════════════════════════════════════════════════════════════════
  // STEP 1 — Itinerary: paste Apollo codes into the Sabre/PNR textarea
  // ══════════════════════════════════════════════════════════════════════════
  try {
    const textarea = document.querySelector('textarea[data-id="sabrePnrCode"]');
    if (textarea) {
      setNgValue(textarea, (flightData.apolloCodes || []).join("\n"));
      results.filled.push("Itinerary");
    } else {
      results.skipped.push("Itinerary — textarea[data-id=sabrePnrCode] not found");
    }
  } catch (e) {
    results.errors.push({ field: "Itinerary", error: e.message });
  }

  await sleep(300);

  // ══════════════════════════════════════════════════════════════════════════
  // STEP 2 — Fare Type: open dropdown → select "Published"
  // ══════════════════════════════════════════════════════════════════════════
  try {
    const r = await pickDropdownOption("fareType", "Published");
    if (r.ok) {
      results.filled.push(`Fare Type → Published (via ${r.via})`);
    } else {
      results.skipped.push(`Fare Type — ${r.reason}`);
    }
  } catch (e) {
    results.errors.push({ field: "Fare Type", error: e.message });
  }

  await sleep(400);

  // ══════════════════════════════════════════════════════════════════════════
  // STEP 3 — Amount: fill input[data-id="amount"] with the ticket price
  // ══════════════════════════════════════════════════════════════════════════
  try {
    const price = extractPrice(flightData);
    if (price) {
      const amountEl = document.querySelector('input[data-id="amount"]');
      if (amountEl) {
        setNgValue(amountEl, price);
        results.filled.push(`Amount → ${price}`);
      } else {
        results.skipped.push("Amount — input[data-id=amount] not found");
      }
    } else {
      results.skipped.push("Amount — no price in scraped data");
    }
  } catch (e) {
    results.errors.push({ field: "Amount", error: e.message });
  }

  await sleep(300);

  // ══════════════════════════════════════════════════════════════════════════
  // STEP 4 — Pay with Client CC: open dropdown → select "True"
  // ══════════════════════════════════════════════════════════════════════════
  try {
    const r = await pickDropdownOption("is-direct", "True");
    if (r.ok) {
      results.filled.push(`Pay with Client CC → True (via ${r.via})`);
    } else {
      results.skipped.push(`Pay with Client CC — ${r.reason}`);
    }
  } catch (e) {
    results.errors.push({ field: "Pay with Client CC", error: e.message });
  }

  // ══════════════════════════════════════════════════════════════════════════
  // VISUAL TOAST — shown on the Voyagu page for ~6 seconds
  // ══════════════════════════════════════════════════════════════════════════
  const old = document.getElementById("__apollo_fill_toast__");
  if (old) old.remove();

  const toast = document.createElement("div");
  toast.id = "__apollo_fill_toast__";
  toast.style.cssText = [
    "position: fixed",
    "top: 16px",
    "right: 16px",
    "z-index: 2147483647",
    "padding: 14px 18px",
    "border-radius: 10px",
    "font: 13px/1.5 'Segoe UI', sans-serif",
    "box-shadow: 0 6px 24px rgba(0,0,0,0.25)",
    "max-width: 380px",
    "pointer-events: none",
    "transition: opacity 0.4s",
  ].join("; ");

  const hasFilled  = results.filled.length  > 0;
  const hasSkipped = results.skipped.length > 0;
  const hasErrors  = results.errors.length  > 0;

  if (hasFilled) {
    toast.style.background = "#1a73e8";
    toast.style.color      = "#fff";
    toast.innerHTML =
      `<strong style="font-size:14px">✈️ Apollo Filler</strong><br>` +
      results.filled.map((f) => `✅ ${f}`).join("<br>") +
      (hasSkipped
        ? `<br><span style="opacity:.8;font-size:11px">⚠️ Skipped: ${results.skipped
            .map((s) => s.split("—")[0].trim())
            .join(", ")}</span>`
        : "") +
      (hasErrors
        ? `<br><span style="opacity:.8;font-size:11px">❌ Errors: ${results.errors
            .map((e) => e.field)
            .join(", ")}</span>`
        : "");
  } else {
    toast.style.background = "#c0392b";
    toast.style.color      = "#fff";
    toast.innerHTML =
      `<strong style="font-size:14px">⚠️ Apollo Filler</strong><br>` +
      `No fields could be filled.<br>` +
      (hasSkipped
        ? `<span style="opacity:.85;font-size:11px">${results.skipped.join("<br>")}</span>`
        : "");
  }

  document.body.appendChild(toast);
  setTimeout(() => {
    toast.style.opacity = "0";
    setTimeout(() => toast.remove(), 500);
  }, 6000);

  return results;
}