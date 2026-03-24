// ─────────────────────────────────────────────────────────────────────────────
// popup.js  –  Flight Scraper & Form Filler
// Target booking page: https://radar.voyagu.com/flight-requests/*
// ─────────────────────────────────────────────────────────────────────────────

const VOYAGU_URL_PATTERN = "https://radar.voyagu.com/*";

let lastExtractedData = null;  // Holds the last scraped flight data
let voyaguTabId       = null;  // The detected Voyagu tab ID
let currentMode       = null;  // "google" | "egf" | null

// ── DOM refs ──────────────────────────────────────────────────────────────────
const extractBtn    = document.getElementById("extractBtn");
const statusEl      = document.getElementById("status");
const apolloBox     = document.getElementById("apolloOutput");
const actionButtons = document.getElementById("actionButtons");
const fillSection   = document.getElementById("fillSection");
const fillFormBtn   = document.getElementById("fillFormBtn");
const fillStatusEl  = document.getElementById("fillStatus");
const targetDot     = document.getElementById("targetDot");
const targetLabel   = document.getElementById("targetLabel");
const copyBtn       = document.getElementById("copyBtn");
const saveFileBtn   = document.getElementById("saveFile");

// ── Helpers ───────────────────────────────────────────────────────────────────
function setStatus(text, type = "info") {
  statusEl.textContent  = text;
  statusEl.className    = type;
  statusEl.style.display = text ? "block" : "none";
}

function setFillStatus(text, type = "info") {
  fillStatusEl.textContent  = text;
  fillStatusEl.className    = type;
  fillStatusEl.style.display = text ? "block" : "none";
}

// ── Site detection ────────────────────────────────────────────────────────────
function detectMode(url) {
  if (!url) return null;
  if (url.includes("google.com/travel/flights")) return "google";
  if (url.includes("secure.eglobalfares.com"))   return "egf";
  return null;
}

function updateExtractBtn(mode) {
  if (mode === "google") {
    extractBtn.textContent = "🔍 Extract from Google Flights";
    extractBtn.disabled    = false;
  } else if (mode === "egf") {
    extractBtn.textContent = "🔍 Extract from eGlobalfares";
    extractBtn.disabled    = false;
  } else {
    extractBtn.textContent = "🔍 Extract Flights from This Page";
    extractBtn.disabled    = false;
  }
}

// ── Check whether a Voyagu tab is open and update the pill UI ─────────────────
function checkVoyaguTab(callback) {
  chrome.tabs.query({ url: VOYAGU_URL_PATTERN }, (tabs) => {
    if (tabs && tabs.length > 0) {
      // Pick the most recently active Voyagu tab if there are several
      const tab = tabs.reduce((a, b) =>
        (b.lastAccessed || 0) > (a.lastAccessed || 0) ? b : a
      );

      voyaguTabId = tab.id;

      // Green dot + tab title
      targetDot.className   = "dot";                    // green
      targetLabel.textContent = `✓ ${tab.title || "Voyagu Radar"}`;

      // Enable fill button only if we also have extracted data
      fillFormBtn.disabled = (lastExtractedData === null);
    } else {
      voyaguTabId = null;

      targetDot.className   = "dot offline";            // grey
      targetLabel.textContent = "No Voyagu tab open — open radar.voyagu.com first";
      fillFormBtn.disabled  = true;
    }

    if (typeof callback === "function") callback();
  });
}

// ── Show the extracted-data section ──────────────────────────────────────────
function showExtractedUI(flightData) {
  lastExtractedData = flightData;

  if (flightData.apolloCodes && flightData.apolloCodes.length > 0) {
    apolloBox.value         = flightData.apolloCodes.join("\n");
    apolloBox.style.display = "block";
    actionButtons.style.display = "flex";

    // Show fill section and refresh the Voyagu tab status
    fillSection.style.display = "flex";
    setFillStatus("", "");
    checkVoyaguTab();

    setStatus(
      `✅ ${flightData.apolloCodes.length} segment(s) extracted!`,
      "success"
    );
  } else {
    apolloBox.style.display     = "none";
    actionButtons.style.display = "none";
    fillSection.style.display   = "none";
    setStatus("⚠️ No segments found. Expand flight details first!", "warning");
  }

  // Persist to session storage so data survives popup close/reopen
  chrome.runtime.sendMessage({ action: "saveFlightData", flightData });
}

// ── On popup open: restore last scrape + detect site + check for Voyagu tab ───
window.addEventListener("DOMContentLoaded", () => {
  // Detect which site the active tab is on and update the extract button
  chrome.tabs.query({ active: true, currentWindow: true }, ([tab]) => {
    currentMode = detectMode(tab && tab.url);
    updateExtractBtn(currentMode);
    if (!currentMode) {
      setStatus("⚠️ Navigate to Google Flights or eGlobalfares to extract.", "warning");
    }
  });
  chrome.runtime.sendMessage({ action: "loadFlightData" }, (response) => {
    if (response && response.flightData) {
      // Silently restore — don't re-show "extracted!" status, just show data
      lastExtractedData = response.flightData;

      const codes = response.flightData.apolloCodes;
      if (codes && codes.length > 0) {
        apolloBox.value         = codes.join("\n");
        apolloBox.style.display = "block";
        actionButtons.style.display = "flex";
        fillSection.style.display   = "flex";
        setStatus("🔄 Previous extraction restored. Re-extract to refresh.", "info");
      }
    }

    // Always check for the Voyagu tab on open
    checkVoyaguTab();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 1. EXTRACT FLIGHTS  (auto-routes to correct scraper based on active tab)
// ─────────────────────────────────────────────────────────────────────────────
extractBtn.addEventListener("click", async () => {
  setStatus("Extracting…", "info");
  apolloBox.style.display     = "none";
  actionButtons.style.display = "none";
  fillSection.style.display   = "none";
  setFillStatus("", "");

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const mode  = detectMode(tab && tab.url);

    if (!mode) {
      setStatus("⚠️ Navigate to Google Flights or eGlobalfares first.", "warning");
      return;
    }

    const funcToInject = mode === "google" ? scrapeGoogleFlights : scrapeEGF;

    chrome.scripting.executeScript(
      { target: { tabId: tab.id }, func: funcToInject },
      (results) => {
        if (chrome.runtime.lastError) {
          setStatus("Error: " + chrome.runtime.lastError.message, "error");
          return;
        }

        const res = results && results[0] && results[0].result;
        if (res) {
          showExtractedUI(res);
        } else {
          setStatus("No flight data found on this page.", "error");
        }
      }
    );
  } catch (err) {
    setStatus("Error: " + err.message, "error");
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. FILL VOYAGU FORM — auto-targets radar.voyagu.com tab
// ─────────────────────────────────────────────────────────────────────────────
fillFormBtn.addEventListener("click", () => {
  if (!lastExtractedData) {
    setFillStatus("No flight data extracted yet.", "warning");
    return;
  }

  // Re-check in case the tab was opened after the popup
  checkVoyaguTab(() => {
    if (voyaguTabId === null) {
      setFillStatus(
        "⚠️ No Voyagu tab found. Open radar.voyagu.com/flight-requests first.",
        "warning"
      );
      return;
    }

    fillFormBtn.disabled = true;
    setFillStatus("Filling form…", "info");

    chrome.runtime.sendMessage(
      {
        action: "fillForm",
        targetTabId: voyaguTabId,
        flightData: lastExtractedData,
      },
      (response) => {
        fillFormBtn.disabled = false;

        if (chrome.runtime.lastError) {
          setFillStatus("Error: " + chrome.runtime.lastError.message, "error");
          return;
        }

        if (response && response.success) {
          const r = response.result;
          if (r && r.filled && r.filled.length > 0) {
            setFillStatus(
              "✅ Filled: " + r.filled.join("  •  "),
              "success"
            );
          } else {
            const skipped = (r && r.skipped) ? r.skipped.join(", ") : "unknown";
            setFillStatus(
              "⚠️ No fields matched on the page. Is the 'New Option' modal open?\n" +
              "Skipped: " + skipped,
              "warning"
            );
          }
        } else {
          setFillStatus(
            "❌ Fill failed: " + (response ? response.error : "No response"),
            "error"
          );
        }
      }
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. COPY APOLLO CODES
// ─────────────────────────────────────────────────────────────────────────────
copyBtn.addEventListener("click", () => {
  if (!apolloBox.value) return;
  navigator.clipboard.writeText(apolloBox.value).then(() => {
    setStatus("📋 Copied to clipboard!", "success");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. DOWNLOAD JSON
// ─────────────────────────────────────────────────────────────────────────────
saveFileBtn.addEventListener("click", () => {
  if (!lastExtractedData) return;

  const blob = new Blob([JSON.stringify(lastExtractedData, null, 2)], {
    type: "application/json",
  });
  const url  = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href     = url;
  link.download = "google_flights_scraped.json";
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
});

// ─────────────────────────────────────────────────────────────────────────────
// SCRAPER — injected into the Google Flights page
// ─────────────────────────────────────────────────────────────────────────────
function scrapeGoogleFlights() {
  const extractedData = {
    totalLowestPrice: "Unknown",
    paxCount: 1,
    brandedFares: [],
    apolloCodes: [],
  };

  try {
    // 1. Lowest price
    const priceHeader = document.querySelector(".QORQHb span[aria-label]");
    if (priceHeader) extractedData.totalLowestPrice = priceHeader.innerText.trim();

    // 2. Passenger count
    let paxCount = "1";
    const paxElement = document.querySelector('span[jsname="xAX4ff"]');
    if (paxElement) {
      const match = paxElement.innerText.match(/(\d+)/);
      if (match) paxCount = match[1];
    }
    extractedData.paxCount = parseInt(paxCount, 10) || 1;

    // 3. Branded fares
    const fareCards = document.querySelectorAll(".SClxY.iBvoac");
    fareCards.forEach((card) => {
      const tierName = card.querySelector("h3");
      const price    = card.querySelector(".tZe0ff");
      if (tierName && price) {
        extractedData.brandedFares.push({
          tier:  tierName.innerText.trim(),
          price: price.innerText.trim(),
        });
      }
    });

    // 4. Build Apollo codes
    let segCount = 1;
    const legWrappers = document.querySelectorAll('div[jsname="lVbzR"]');

    legWrappers.forEach((leg) => {
      const flightEl = leg.querySelector(".Xsgmwe.sI2Nye");
      if (!flightEl) return;

      const flightText = flightEl.innerText.replace(/\u00A0/g, " ").trim().split(" ");
      const airline    = flightText[0] || "XX";
      const fltNum     = flightText[1] || "000";

      // Cabin class
      let cabinClass = "Y";
      let cabinText  = "";
      const cabinEl  = leg.querySelector('span[jsname="Pvlywd"]');
      if (cabinEl) {
        cabinText = cabinEl.innerText.toLowerCase();
      } else {
        const globalCabinEl = document.querySelector('span[jsname="q4biA"]');
        if (globalCabinEl) cabinText = globalCabinEl.innerText.toLowerCase();
      }
      if      (cabinText.includes("first"))    cabinClass = "F";
      else if (cabinText.includes("business")) cabinClass = "C";
      else if (cabinText.includes("premium"))  cabinClass = "W";

      // Airports
      const origEl = leg.querySelector('.ZHa2lc span[dir="ltr"]');
      const destEl = leg.querySelector('.FY5t7d span[dir="ltr"]');
      const orig   = origEl ? origEl.innerText.replace(/[\(\)]/g, "") : "XXX";
      const dest   = destEl ? destEl.innerText.replace(/[\(\)]/g, "") : "XXX";

      // Times
      const timeHiddenDivs = leg.querySelectorAll('div[jsname="bN97Pc"] span.eoY5cb');
      const depString = timeHiddenDivs[0] ? timeHiddenDivs[0].innerText.replace(/\u00A0/g, " ") : "";
      const arrString = timeHiddenDivs[1] ? timeHiddenDivs[1].innerText.replace(/\u00A0/g, " ") : "";
      if (!depString) return;

      // Parse departure
      let fmtDepTime = "0000", fmtDate = "DDMMM", dayLetter = "X";
      const depMatch = depString.match(/(.*?)\s+on\s+([A-Za-z]+),\s+([A-Za-z]+)\s+(\d+)/);
      if (depMatch) {
        fmtDepTime      = depMatch[1].replace(":", "").replace(" AM", "A").replace(" PM", "P").replace(" ", "");
        const dayOfWeek = depMatch[2].substring(0, 3);
        const month     = depMatch[3].substring(0, 3).toUpperCase();
        const day       = depMatch[4].padStart(2, "0");
        fmtDate         = `${day}${month}`;
        const dayMap    = { Sun: "S", Mon: "M", Tue: "T", Wed: "W", Thu: "Q", Fri: "F", Sat: "J" };
        dayLetter       = dayMap[dayOfWeek] || "X";
      }

      // Parse arrival
      let fmtArrTime = "0000", arrDateAppend = "";
      const arrMatch = arrString.match(/(.*?)\s+on\s+([A-Za-z]+),\s+([A-Za-z]+)\s+(\d+)/);
      if (arrMatch) {
        fmtArrTime = arrMatch[1].replace(":", "").replace(" AM", "A").replace(" PM", "P").replace(" ", "");
        if (depMatch && (arrMatch[3] !== depMatch[3] || arrMatch[4] !== depMatch[4])) {
          const aMonth     = arrMatch[3].substring(0, 3).toUpperCase();
          const aDay       = arrMatch[4].padStart(2, "0");
          const aDayOfWeek = arrMatch[2].substring(0, 3);
          const dayMap     = { Sun: "S", Mon: "M", Tue: "T", Wed: "W", Thu: "Q", Fri: "F", Sat: "J" };
          arrDateAppend    = ` ${aDay}${aMonth} ${dayMap[aDayOfWeek] || "X"}`;
        }
      }

      const apolloString =
        `${segCount} ${airline} ${fltNum}${cabinClass} ${fmtDate} ${dayLetter} ${orig}${dest}*SS${paxCount} ${fmtDepTime} ${fmtArrTime}${arrDateAppend} /DC${airline} /E`;

      extractedData.apolloCodes.push(apolloString);
      segCount++;
    });

  } catch (error) {
    console.error("Scraping error:", error);
  }

  return extractedData;
}

// ─────────────────────────────────────────────────────────────────────────────
// EGF SCRAPER — injected into secure.eglobalfares.com booking detail page
//
// Target page: _booking.aspx (the flight detail/review page before payment)
// Segment rows: <tr class="grid_cell_navigation" height="25">
//
// Cell layout (relative to the route <td.grid_cell_navigation> anchor):
//   sibling[0] = booking class (e.g. "N", "L", "C") — used directly in Apollo
//   sibling[1] = date MM/DD/YYYY
//   sibling[2] = depart time (e.g. "1:20pm")
//   sibling[3] = arrive time (e.g. "6:56pm")
//   sibling[4] = flight number (e.g. "KL6298")
//   sibling[5] = equipment
//   sibling[6] = stops
//   sibling[7] = duration HH.MM  ← used to detect next-day arrivals
//
// Price: input[name="hidAdultAmt"] (base) + document.getElementById("AdultTax") (tax, JS-set)
// ─────────────────────────────────────────────────────────────────────────────
function scrapeEGF() {
  const extractedData = {
    totalLowestPrice: "Unknown",
    paxCount: 1,
    brandedFares: [],
    apolloCodes: [],
  };

  const MONTHS  = ["JAN","FEB","MAR","APR","MAY","JUN","JUL","AUG","SEP","OCT","NOV","DEC"];
  const DAY_MAP = { 0:"S", 1:"M", 2:"T", 3:"W", 4:"Q", 5:"F", 6:"J" };

  // ── Format EGF time "10:30am" → "1030A",  "6:15pm" → "615P" ──────────────
  function fmtEGFTime(timeStr) {
    const m = (timeStr || "").match(/(\d{1,2}):(\d{2})\s*([ap]m)/i);
    if (!m) return "0000";
    return `${m[1]}${m[2]}${m[3].toUpperCase().startsWith("A") ? "A" : "P"}`;
  }

  // ── Parse "MM/DD/YYYY" → { fmtDate "DDMMM", dayLetter, date } ─────────────
  function parseEGFDate(dateStr) {
    const p = (dateStr || "").split("/");
    if (p.length < 3) return null;
    const d = new Date(parseInt(p[2], 10), parseInt(p[0], 10) - 1, parseInt(p[1], 10));
    return {
      date:      d,
      fmtDate:   `${String(d.getDate()).padStart(2, "0")}${MONTHS[d.getMonth()]}`,
      dayLetter: DAY_MAP[d.getDay()] || "X",
    };
  }

  // ── Convert time string "H:MMpm" to minutes since midnight ───────────────
  function timeToMins(timeStr) {
    const m = (timeStr || "").match(/(\d{1,2}):(\d{2})\s*([ap]m)/i);
    if (!m) return 0;
    let h = parseInt(m[1], 10);
    const mins = parseInt(m[2], 10);
    const pm = m[3].toLowerCase() === "pm";
    if (pm && h !== 12) h += 12;
    if (!pm && h === 12) h = 0;
    return h * 60 + mins;
  }

  // ── Parse duration "HH.MM" → total minutes ────────────────────────────────
  // EGF uses "08.45" to mean 8 hours 45 minutes (not decimal hours)
  function durationToMins(durStr) {
    const m = (durStr || "").match(/(\d+)\.(\d{2})/);
    if (!m) return 0;
    return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
  }

  try {
    // ── Price: hidAdultAmt (base fare) + AdultTax (JS-populated tax field) ──
    const fareEl = document.querySelector('input[name="hidAdultAmt"]');
    // hidTrueTax is the correct hidden input on the booking page.
    // AdultTax is a fallback for older page variants (it may not exist).
    const taxEl  = document.querySelector('input[name="hidTrueTax"]') ||
                   document.getElementById("AdultTax");
    if (fareEl) {
      const fare = parseFloat(fareEl.value) || 0;
      const tax  = taxEl ? (parseFloat(taxEl.value) || 0) : 0;
      extractedData.totalLowestPrice = `$${(fare + tax).toFixed(2)}`;
    }

    // ── Pax count: EGF doesn't expose adult count on the booking page
    //    clearly; default to 1. The user can adjust the Apollo code manually
    //    if booking for more than 1 passenger.
    const pax = extractedData.paxCount;

    // ── Segment rows ──────────────────────────────────────────────────────
    // Each segment is a <tr class="grid_cell_navigation" height="25">.
    // The route cell is the td.grid_cell_navigation that contains <a> links
    // with airport info. Siblings after it hold the flight data.
    let segCount = 1;

    document.querySelectorAll('tr.grid_cell_navigation[height="25"]').forEach((row) => {
      try {
        // Find the route cell: first td.grid_cell_navigation with <a> children
        const routeCell = Array.from(row.querySelectorAll("td.grid_cell_navigation"))
          .find(td => td.querySelector("a"));
        if (!routeCell) return;

        // Extract IATA codes from "(SLC)" / "(ATL)" parenthesised patterns
        const iata = [...routeCell.innerText.matchAll(/\(([A-Z]{3})\)/g)].map(m => m[1]);
        if (iata.length < 2) return;
        const orig = iata[0];
        const dest = iata[iata.length - 1];

        // Collect sibling tds after the route cell
        const sibs = [];
        let s = routeCell.nextElementSibling;
        while (s) { sibs.push(s.innerText.trim()); s = s.nextElementSibling; }

        // sibs: [0]=bookingClass, [1]=date, [2]=depart, [3]=arrive, [4]=flight, [5]=equip, [6]=stops, [7]=duration
        if (sibs.length < 5) return;

        const cabinClass = sibs[0] || "Y";      // e.g. "N", "L", "C"
        const dateStr    = sibs[1];              // "05/01/2026"
        const depStr     = sibs[2];              // "1:20pm"
        const arrStr     = sibs[3];              // "6:56pm"
        const flightNum  = sibs[4];              // "KL6298"
        const durStr     = sibs[7] || "";        // "08.45"

        if (!dateStr || !depStr || !flightNum) return;

        const dep = parseEGFDate(dateStr);
        if (!dep) return;

        const airline    = flightNum.replace(/\d+.*/, "").trim() || "XX";
        const fltNumber  = flightNum.replace(/^[A-Z0-9]{2}/, "").trim();

        const fmtDepTime = fmtEGFTime(depStr);
        const fmtArrTime = fmtEGFTime(arrStr);

        // Detect next-day arrival: depMins + durationMins >= 24*60
        let arrDateAppend = "";
        const depMins = timeToMins(depStr);
        const durMins = durationToMins(durStr);
        if (durMins > 0 && depMins + durMins >= 1440) {
          // Arrival is on the next calendar day
          const arrDate = new Date(dep.date);
          arrDate.setDate(arrDate.getDate() + 1);
          const arrFmt = `${String(arrDate.getDate()).padStart(2, "0")}${MONTHS[arrDate.getMonth()]}`;
          const arrDay = DAY_MAP[arrDate.getDay()] || "X";
          arrDateAppend = ` ${arrFmt} ${arrDay}`;
        }

        extractedData.apolloCodes.push(
          `${segCount} ${airline} ${fltNumber}${cabinClass} ${dep.fmtDate} ${dep.dayLetter} ${orig}${dest}*SS${pax} ${fmtDepTime} ${fmtArrTime}${arrDateAppend} /DC${airline} /E`
        );
        segCount++;
      } catch (segErr) {
        console.error("EGF segment error:", segErr);
      }
    });

  } catch (error) {
    console.error("EGF scraping error:", error);
  }

  return extractedData;
}