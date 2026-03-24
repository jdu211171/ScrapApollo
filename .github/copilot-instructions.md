# ScrapApollo — Copilot Instructions

## What This Extension Does

A Chrome extension (Manifest V3) that:
1. **Scrapes** Google Flights (`google.com/travel/flights/*`) to extract flight segments and builds Apollo/Sabre GDS booking codes.
2. **Auto-fills** the Voyagu Radar booking form (`radar.voyagu.com/flight-requests/*`) — an Angular application using custom `dropdown-v2` components — with the scraped data.

## Architecture

| File | Role |
|------|------|
| `manifest.json` | MV3 manifest — declares service worker, content script, permissions |
| `background.js` | Service worker: message broker + `fillBookingForm()` injected into Voyagu tab |
| `popup.js` | Popup UI logic + `scrapeGoogleFlights()` injected into the active Google Flights tab |
| `popup.html` | Popup UI (all CSS inline; no external frameworks) |
| `content_fill.js` | Content script registered on all pages; alternative `directFill` message path |
| `FlightScraper/` | Contains `manifest.json`, `popup.html`, `popup.js` — an older/parallel version |

### Message Flow

```
popup.js
  │── chrome.scripting.executeScript(scrapeGoogleFlights) → Google Flights tab
  │        └─ returns { apolloCodes[], totalLowestPrice, paxCount, brandedFares[] }
  │
  └── chrome.runtime.sendMessage({ action: "fillForm", targetTabId, flightData })
           └─ background.js → chrome.scripting.executeScript(fillBookingForm) → Voyagu tab
```

Data persists across popup close/reopen via `chrome.storage.session` (`lastFlightData` key).

## Apollo Code Format

Generated codes follow GDS segment entry syntax:
```
{seg#} {airline} {flightNum}{cabinClass} {DDMMM} {dayLetter} {orig}{dest}*SS{pax} {depTime} {arrTime} /DC{airline} /E
```
- Day-of-week letters: `S`un, `M`on, `T`ue, `W`ed, `Q`(Thu), `F`ri, `J`(Sat)
- Cabin class: `Y` Economy, `W` Premium Economy, `C` Business, `F` First
- Time format: `HHMMa/p` (e.g., `1030A`, `415P`)

## Angular Form Interaction Patterns

The Voyagu Radar form is an **Angular + Formly** app with `dropdown-v2` custom components. Two critical utilities handle all form interaction:

### `setNgValue(el, value)`
Use for `<input>` and `<textarea>` fields. Must use the native property descriptor setter + dispatch `input`, `change`, and `keyup` events for Angular zone detection. Plain `el.value = x` does not work.

### `pickDropdownOption(dataId, optionText)` / `realClick(el)`
Angular dropdowns require the full pointer event sequence (pointerover → mouseover → pointerdown → mousedown → pointerup → mouseup → click). Plain `.click()` is insufficient.

The function tries four strategies in order:
1. **`dropdown-item-v2` direct query** — preferred; works when items render inside the component
2. **Visibility diff** — snapshots visible elements before/after opening; new visible matches are options
3. **`elementsFromPoint` probe scan** — pixel-row scan below trigger for visible text match
4. **CDK overlay portal** — `.cdk-overlay-container` fallback
5. **Full-page scan** — last resort

Always prefer `dropdown-item-v2` and `[class*="cursor-pointer"]` ancestors when climbing the DOM for click targets — avoid clicking `[data-id]` elements which match containers too.

### Form Fields Targeted
| Field | Selector | Value |
|-------|----------|-------|
| Itinerary (PNR codes) | `textarea[data-id="sabrePnrCode"]` | All Apollo codes joined by `\n` |
| Fare Type | `dropdown-v2[data-id="fareType"]` | `"Published"` |
| Amount | `input[data-id="amount"]` | Numeric price string |
| Pay with Client CC | `dropdown-v2[data-id="is-direct"]` | `"True"` |

## Key Conventions

- **Dual fill paths**: `background.js:fillBookingForm` is the primary path (via service worker → `executeScript`). `content_fill.js:fillEGFForm` is a content-script alternative triggered by `{ action: "directFill" }` message. Both must stay in sync if form logic changes.
- **Guard against double-init**: `content_fill.js` uses `window.__apolloFillerReady` flag.
- **Sleep timings**: `450–550ms` after opening a dropdown before scanning; `200–300ms` after clicking an option. Don't reduce these without testing against the live Angular app.
- **Google Flights DOM selectors**: scraper relies on `jsname` attributes (`lVbzR` for leg wrappers, `bN97Pc` for hidden time divs) and class names (`Xsgmwe.sI2Nye` for flight numbers, `ZHa2lc`/`FY5t7d` for airports). These break when Google updates its DOM.
- **No build step**: plain JavaScript files loaded directly by Chrome. No bundler, no npm.
- **Status feedback pattern**: both `popup.js` and `content_fill.js` report results as `{ filled: [], skipped: [], errors: [] }`. The toast/status UI consumes this structure.
