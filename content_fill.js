// content_fill.js
// Declared in manifest.json so the extension has scripting access on all pages.
// Listens for a "directFill" message from the popup as a fast-path alternative
// to the background-worker route. Uses the exact same EGF Angular form selectors
// and async dropdown strategy as background.js → fillBookingForm.

(function () {
  // Avoid double-initialising if injected more than once
  if (window.__apolloFillerReady) return;
  window.__apolloFillerReady = true;

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message.action !== "directFill") return false;

    const { flightData } = message;
    if (!flightData) {
      sendResponse({ success: false, error: "No flight data provided." });
      return true;
    }

    // Run async and respond when done
    fillEGFForm(flightData)
      .then((results) => sendResponse({ success: true, results }))
      .catch((err)  => sendResponse({ success: false, error: err.message }));

    return true; // keep message channel open for async response
  });

  // ─────────────────────────────────────────────────────────────────────────
  // fillEGFForm — mirrors background.js fillBookingForm exactly.
  //
  // Target fields (EGF "New Option" modal — Angular Formly form):
  //   1. textarea[data-id="sabrePnrCode"]   → all Apollo segment codes
  //   2. dropdown-v2[data-id="fareType"]    → select "Published"
  //   3. input[data-id="amount"]            → ticket price (numeric string)
  //   4. dropdown-v2[data-id="is-direct"]   → select "True"
  // ─────────────────────────────────────────────────────────────────────────
  async function fillEGFForm(flightData) {
    const results = { filled: [], skipped: [], errors: [] };

    // ── Utility: promise-based sleep ───────────────────────────────────────
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    // ── Utility: Angular-compatible value setter ───────────────────────────
    // Fires synthetic input/change events so Angular's (ngModel) and Formly
    // bindings detect the programmatic change.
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

    // ── Utility: open a dropdown-v2 and click a named option ──────────────
    //
    // The EGF app uses custom Angular dropdown-v2 components identified by
    // data-id attributes. Options may render:
    //   • Inline inside the component (strategy 2)
    //   • In an Angular CDK overlay portal (strategy 1 / 3)
    //
    // Strategy 1 — snapshot span.text nodes before clicking; newly added
    //              ones after the click are the option labels.
    // Strategy 2 — search inside the dropdown-v2 element for list items.
    // Strategy 3 — search .cdk-overlay-container (Angular CDK portal).
    // Strategy 4 — broad scan of all visible <li> / [role="option"] elements.
    async function pickDropdownOption(dataId, optionText) {
      const dropdown = document.querySelector(`dropdown-v2[data-id="${dataId}"]`);
      if (!dropdown) {
        return { ok: false, reason: `No <dropdown-v2 data-id="${dataId}"> found` };
      }

      const trigger = dropdown.querySelector(".wrapper");
      if (!trigger) {
        return { ok: false, reason: `No .wrapper trigger inside data-id="${dataId}"` };
      }

      // Snapshot every span.text currently in the document before opening
      const spansBefore = new Set(document.querySelectorAll("span.text"));

      // Open the dropdown
      trigger.click();
      await sleep(450);

      const lowerTarget = optionText.toLowerCase().trim();

      // ── Strategy 1: newly injected span.text nodes (overlay / portal) ────
      const allSpansAfter = document.querySelectorAll("span.text");
      for (const span of allSpansAfter) {
        if (spansBefore.has(span)) continue; // was already in the DOM
        if (span.textContent.trim().toLowerCase() !== lowerTarget) continue;

        const clickable =
          span.closest(
            "li, [role='option'], [class*='item'], [class*='option'], [class*='list-item']"
          ) ||
          span.parentElement?.parentElement ||
          span.parentElement;

        clickable.click();
        await sleep(200);
        return { ok: true, via: "new-span-text" };
      }

      // ── Strategy 2: options rendered inline inside the dropdown-v2 ────────
      const inlineItems = dropdown.querySelectorAll(
        "li, [role='option'], [class*='item'], [class*='option']"
      );
      for (const item of inlineItems) {
        if (item.textContent.trim().toLowerCase() === lowerTarget) {
          item.click();
          await sleep(200);
          return { ok: true, via: "inline-item" };
        }
      }

      // ── Strategy 3: Angular CDK overlay portal ────────────────────────────
      const cdkOverlay = document.querySelector(".cdk-overlay-container");
      if (cdkOverlay) {
        const overlayItems = cdkOverlay.querySelectorAll(
          "li, [role='option'], span.text, [class*='item'], [class*='option']"
        );
        for (const item of overlayItems) {
          if (item.textContent.trim().toLowerCase() === lowerTarget) {
            const clickTarget =
              item.tagName === "LI" || item.getAttribute("role") === "option"
                ? item
                : item.closest("li, [role='option']") || item.parentElement;
            clickTarget.click();
            await sleep(200);
            return { ok: true, via: "cdk-overlay" };
          }
        }
      }

      // ── Strategy 4: broad scan of all visible <li> / [role="option"] ──────
      const allOptions = document.querySelectorAll("li, [role='option']");
      for (const el of allOptions) {
        if (el.textContent.trim().toLowerCase() !== lowerTarget) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          el.click();
          await sleep(200);
          return { ok: true, via: "broad-scan" };
        }
      }

      // Nothing found — dismiss the open dropdown by clicking elsewhere
      document.body.click();
      await sleep(150);
      return {
        ok: false,
        reason: `Option "${optionText}" not found in any strategy`,
      };
    }

    // ── Utility: extract a clean numeric price string from scraped data ────
    // Handles: "$1,234", "From $1,234", "$1,234.56", "1234", etc.
    function extractPrice(data) {
      const candidates = [
        data.totalLowestPrice,
        ...(data.brandedFares || []).map((f) => f.price),
      ].filter(Boolean);

      for (const raw of candidates) {
        const cleaned = raw.replace(/[^0-9.]/g, "");
        if (cleaned && !isNaN(parseFloat(cleaned))) {
          return cleaned;
        }
      }
      return "";
    }

    // ══════════════════════════════════════════════════════════════════════════
    // STEP 1 — Itinerary: paste Apollo/Sabre codes into the textarea
    // ══════════════════════════════════════════════════════════════════════════
    try {
      const textarea = document.querySelector('textarea[data-id="sabrePnrCode"]');
      if (textarea) {
        const codes = (flightData.apolloCodes || []).join("\n");
        setNgValue(textarea, codes);
        results.filled.push("Itinerary");
      } else {
        results.skipped.push("Itinerary (textarea[data-id=sabrePnrCode] not found)");
      }
    } catch (e) {
      results.errors.push({ field: "Itinerary", error: e.message });
    }

    await sleep(300);

    // ══════════════════════════════════════════════════════════════════════════
    // STEP 2 — Fare Type: dropdown-v2[data-id="fareType"] → "Published"
    // ══════════════════════════════════════════════════════════════════════════
    try {
      const r = await pickDropdownOption("fareType", "Published");
      if (r.ok) {
        results.filled.push("Fare Type → Published");
      } else {
        results.skipped.push(`Fare Type (${r.reason})`);
      }
    } catch (e) {
      results.errors.push({ field: "Fare Type", error: e.message });
    }

    await sleep(300);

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
          results.skipped.push("Amount (input[data-id=amount] not found)");
        }
      } else {
        results.skipped.push("Amount (no price in scraped data)");
      }
    } catch (e) {
      results.errors.push({ field: "Amount", error: e.message });
    }

    await sleep(300);

    // ══════════════════════════════════════════════════════════════════════════
    // STEP 4 — Pay with Client CC: dropdown-v2[data-id="is-direct"] → "True"
    // ══════════════════════════════════════════════════════════════════════════
    try {
      const r = await pickDropdownOption("is-direct", "True");
      if (r.ok) {
        results.filled.push("Pay with Client CC → True");
      } else {
        results.skipped.push(`Pay with Client CC (${r.reason})`);
      }
    } catch (e) {
      results.errors.push({ field: "Pay with Client CC", error: e.message });
    }

    // ══════════════════════════════════════════════════════════════════════════
    // VISUAL TOAST — displayed on the booking page for ~6 seconds
    // ══════════════════════════════════════════════════════════════════════════
    const existingToast = document.getElementById("__apollo_fill_toast__");
    if (existingToast) existingToast.remove();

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
      "max-width: 360px",
      "pointer-events: none",
      "transition: opacity 0.4s",
    ].join("; ");

    const hasFilled  = results.filled.length  > 0;
    const hasSkipped = results.skipped.length > 0;
    const hasErrors  = results.errors.length  > 0;

    if (hasFilled) {
      toast.style.background = "#1a73e8";
      toast.style.color      = "#ffffff";
      toast.innerHTML =
        `<strong style="font-size:14px">✈️ Apollo Filler</strong><br>` +
        results.filled.map((f) => `✅ ${f}`).join("<br>") +
        (hasSkipped
          ? `<br><span style="opacity:.8;font-size:11px">⚠️ Skipped: ${results.skipped
              .map((s) => s.split("(")[0].trim())
              .join(", ")}</span>`
          : "") +
        (hasErrors
          ? `<br><span style="opacity:.8;font-size:11px">❌ Errors: ${results.errors
              .map((e) => e.field)
              .join(", ")}</span>`
          : "");
    } else {
      toast.style.background = "#c0392b";
      toast.style.color      = "#ffffff";
      toast.innerHTML =
        `<strong style="font-size:14px">⚠️ Apollo Filler</strong><br>` +
        `No fields could be filled on this page.<br>` +
        (hasSkipped
          ? `<span style="opacity:.85;font-size:11px">${results.skipped.join(
              "<br>"
            )}</span>`
          : "");
    }

    document.body.appendChild(toast);
    setTimeout(() => {
      toast.style.opacity = "0";
      setTimeout(() => toast.remove(), 500);
    }, 6000);

    return results;
  }
})();