// ==UserScript==
// @name         ninja-build-pricer
// @namespace    ninja.build.pricer
// @version      1.8.2
// @author       Rando
// @description  Prices a whole poe.ninja build via the official trade site: collect one trade query per item, run them rate-limit friendly, show totals.
// @homepageURL  https://github.com/Randosaurus/ninja-build-pricer
// @supportURL   https://github.com/Randosaurus/ninja-build-pricer/issues
// @downloadURL  https://github.com/Randosaurus/ninja-build-pricer/raw/main/ninja-build-pricer.user.js
// @updateURL    https://github.com/Randosaurus/ninja-build-pricer/raw/main/ninja-build-pricer.user.js
// @match        https://poe.ninja/poe1/builds/*
// @match        https://poe.ninja/poe2/builds/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @connect      www.pathofexile.com
// ==/UserScript==

(() => {
'use strict';

// ── constants ───────────────────────────────────────────────────────
// PoE 1 and PoE 2 differ in a few places: the trade site, ninja's economy and the small currency.
// Prices are handled in the game's small unit (chaos in PoE 1, exalted in PoE 2) and shown in div from
// one divine upwards.
const GAME = location.pathname.startsWith('/poe2/') ? 'poe2' : 'poe1';
const GAMES = {
    poe1: {
        ninja: 'https://poe.ninja/poe1/api/economy',
        tradeLinkPrefix: 'https://www.pathofexile.com/trade/search/',
        tradeApi: 'https://www.pathofexile.com/api/trade',
        searchPath: (league) => `/search/${encodeURIComponent(league)}`,
        fetchQuery: (id) => `?query=${id}`,
        unit: 'chaos',
        unitShort: 'c',
    },
    poe2: {
        ninja: 'https://poe.ninja/poe2/api/economy',
        tradeLinkPrefix: 'https://www.pathofexile.com/trade2/search/',
        tradeApi: 'https://www.pathofexile.com/api/trade2',
        searchPath: (league) => `/search/poe2/${encodeURIComponent(league)}`,
        fetchQuery: (id) => `?query=${id}&realm=poe2`,
        unit: 'exalted',
        unitShort: 'ex',
    },
};
const CFG = GAMES[GAME];
const TRADE_LINK_PREFIX = CFG.tradeLinkPrefix;
const TRADE_API = CFG.tradeApi;
const RATES_URL = `${CFG.ninja}/exchange/current/overview`;
const GEMS_URL = `${CFG.ninja}/stash/current/item/overview`; // PoE 1 only: skill gems. PoE 2 prices lineage supports from the exchange overview
const LEAGUES_URL = `${CFG.ninja}/leagues`;
const RATES_MAX_AGE_MS = 30 * 60 * 1000;
const RESULT_MAX_AGE_MS = 30 * 60 * 1000; // skip re-pricing a slot whose result is still this fresh
const MIN_GAP_MS = 3000;       // minimum spacing between any two trade requests
const PRICE_SAMPLE = 10;       // the fetch endpoint returns at most 10 listings per call
const LONG_WINDOW_S = 21600;   // 6h window: never worth waiting out, abort the run instead
const MAX_WAIT_S = 180;        // longest single wait before a request

// ── state ───────────────────────────────────────────────────────────
let slots = [];                // [{ index, label, league, query, result }]
let gems = [];                 // [{ name, level, quality, corrupted, result }] read from the page's Skills list
// The four categories of the panel, in the order they are shown (Gems last, its rows have no remove button). A ticked category is collected
// and priced; an unticked one is skipped by both. Jewels (key "tree") = every jewel: base, cluster,
// abyss and everything under "Other" (timeless jewels), Flasks = flasks and tinctures, Gear = everything
// else in the equipment (a trinket is never collected).
//
// Builds with an Animated Guardian or a Mercenary show what they wear in a foldable block below the character's
// equipment ("Animated Guardian: ...", "Mercenary: ..."). Each has its own category, with its own box in the panel
// that only exists while the page has that block. The items are only on the page while the block is unfolded, so
// collecting unfolds it by itself. Their slot numbers start at `base`, the character's at 0, so a number never
// depends on which block happens to be open. The Wickerman block (Path of Exile 1, current league) is left out
// completely: its items are never collected, whether open or not.
const EXTRAS = [
    { key: 'guardian', title: 'Animated Guardian', toggleText: 'Animated Guardian:', base: 1000 },
    { key: 'mercenary', title: 'Mercenary', toggleText: 'Mercenary:', base: 2000 },
];
const IGNORED_BLOCKS = ['Wickerman:'];
const CATEGORIES = [['gear', 'Gear'], ['tree', 'Jewels'], ['flasks', 'Flasks'],
    ...EXTRAS.map((e) => [e.key, e.title]), ['gems', 'Gems']];
let filter = { gear: true, tree: true, gems: true, flasks: true, guardian: true, mercenary: true };
let cats = {};                 // slot index -> category, known once the slot's window was opened
let gemsOff = [];              // gem keys (name, level, quality, corrupted) the user unticked in the list
const folds = { gear: true, tree: true, gems: false, flasks: true, guardian: true, mercenary: true }; // which groups of the table are unfolded (not saved)
let sortBy = 'median';         // 'median' or 'lowest': which column each group's rows are sorted by (not saved)
let rates = {};                // currency code -> value in chaos, from poe.ninja's economy
let ratesAt = 0;               // when `rates` were fetched (ms)
let collecting = false;
let revisit = new Set();       // skipped or removed slots that this run goes through again; they stay skipped until added
let collectMode = null;        // 'manual' (COLLECT 1 BY 1: the user picks the mods), 'all' (COLLECT ALL: ninja's default mods),
                                // or 'edit' (re-picking one already-collected slot from the results table)
let collectIndex = -1;         // slot button whose item window is being worked on
let skipped = [];              // slot indices the user skipped; with the saved queries they count as done
let awaitingDialog = false;    // true from clicking a slot button until its item window is marked
let awaitingSince = 0;         // when the slot button was clicked (ms)
let openedByUser = false;      // whether that click was the user's own
let running = false;
let stopRequested = false;

const storeKey = () => `nbp:${location.pathname}`;
const ratesKey = (league) => `nbp:rates:${GAME}:${league}`;

function readJson(key) {
    try {
        return JSON.parse(GM_getValue(key, 'null'));
    } catch (e) {
        return null;
    }
}

function loadState() {
    const saved = readJson(storeKey());
    slots = saved && Array.isArray(saved.slots) ? saved.slots : [];
    skipped = saved && Array.isArray(saved.skipped) ? saved.skipped : [];
    gems = saved && Array.isArray(saved.gems) ? saved.gems : [];
    cats = (saved && saved.cats) || {};
    gemsOff = (saved && saved.gemsOff) || [];
    if (saved && saved.skipped === undefined && saved.resumeIndex) {
        // Older saves only knew a resume position: what lies before it without a query was skipped.
        for (let i = 0; i < saved.resumeIndex; i++) {
            if (!slots.some((s) => s.index === i)) skipped.push(i);
        }
    }
    // Only for displaying old results; refreshRates() renews them when they are stale.
    const savedRates = slots.length && readJson(ratesKey(slots[0].league));
    rates = savedRates ? savedRates.rates : {};
    ratesAt = savedRates ? savedRates.at : 0;
}

function saveState() {
    GM_setValue(storeKey(), JSON.stringify({ savedAt: Date.now(), skipped, gems, gemsOff, cats, slots }));
}

// ── UI ──────────────────────────────────────────────────────────────
function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    const { style, ...rest } = props;
    Object.assign(node, rest);
    if (style) node.style.cssText = style;
    for (const child of children) node.append(child);
    return node;
}

const BTN = 'border:none; padding:10px 14px; border-radius:6px; font:bold 16px sans-serif; cursor:pointer; color:#fff;';

const ui = {};

// The checkboxes are drawn by the script itself: browsers restyle native ones in their own way (Opera in
// particular), which ignored the dark scheme and the accent colour. Dark box, green when ticked.
const CHECKBOX_CSS = `
#nbp-panel input[type="checkbox"] {
    -webkit-appearance: none; appearance: none;
    box-sizing: border-box; flex: none; padding: 0;
    width: 18px; height: 18px; cursor: pointer;
    background: #0f1015; border: 2px solid #6b7280; border-radius: 4px;
    display: inline-grid; place-content: center;
}
#nbp-panel input[type="checkbox"]:hover { border-color: #9ca3af; }
#nbp-panel input[type="checkbox"]:checked { background: #10b981; border-color: #10b981; }
#nbp-panel input[type="checkbox"]:checked::after {
    content: ''; width: 5px; height: 10px;
    border: solid #fff; border-width: 0 2px 2px 0;
    transform: translate(0, -1px) rotate(45deg);
}
#nbp-panel input[type="checkbox"]:indeterminate { background: #10b981; border-color: #10b981; }
#nbp-panel input[type="checkbox"]:indeterminate::after { content: ''; width: 8px; height: 2px; background: #fff; }
#nbp-panel input[type="checkbox"]:disabled { opacity: .45; cursor: not-allowed; }
`;

function buildUi() {
    document.head.append(el('style', { id: 'nbp-style', textContent: CHECKBOX_CSS }));
    ui.toggle = el('button', {
        textContent: '💰 Build Pricer',
        title: 'Click to open or close, drag to move',
        style: 'position:fixed; top:45px; right:10px; z-index:999999; background:#181a24; color:#f59e0b; ' +
               'border:1px solid #374151; padding:8px 14px; border-radius:6px; font:bold 16px sans-serif; ' +
               'cursor:pointer; box-shadow:0 4px 12px rgba(0,0,0,.5); touch-action:none;',
    });
    ui.status = el('span', {
        textContent: 'IDLE',
        // Centred with flex and a fixed line height, so ninja's page styles cannot shift the text. Capital
        // letters have no descenders and look too high when centred exactly, hence one pixel more on top.
        style: 'background:#374151; color:#9ca3af; display:inline-flex; align-items:center; justify-content:center; ' +
               'box-sizing:border-box; height:24px; padding:2px 12px 0; line-height:1; border-radius:14px; ' +
               'font-size:14px; font-weight:bold;',
    });
    ui.collect = el('button', { textContent: 'COLLECT 1 BY 1', style: `${BTN} background:#10b981; flex:1;` });
    ui.collectAll = el('button', { textContent: 'COLLECT ALL', style: `${BTN} background:#0d9488; flex:1;` });
    ui.skip = el('button', { textContent: 'SKIP', style: `${BTN} background:#6b7280; flex:1; display:none;` });
    ui.run = el('button', { textContent: 'GET PRICES', style: `${BTN} background:#3b82f6; flex:1;` });
    ui.stop = el('button', { textContent: 'STOP', style: `${BTN} background:#ef4444; flex:1; display:none;` });
    ui.clear = el('button', { textContent: 'CLEAR', style: `${BTN} background:#374151;` });

    ui.boxes = {};
    ui.filterRow = el('div', { style: 'display:flex; gap:22px; align-items:center; font-size:16px;' });
    const categoryBox = (key, title) => {
        const box = el('input', { type: 'checkbox', checked: filter[key] });
        box.style.cssText = 'width:18px; height:18px; cursor:pointer;';
        box.onchange = () => {
            filter[key] = box.checked;
            GM_setValue('nbp:filter', JSON.stringify(filter));
            renderTable();
        };
        ui.boxes[key] = box;
        return el('label', { style: 'display:flex; gap:6px; align-items:center; cursor:pointer;' }, box, title);
    };
    for (const [key, title] of CATEGORIES) {
        if (!EXTRAS.some((e) => e.key === key)) ui.filterRow.append(categoryBox(key, title));
    }
    // A second row for the Guardian / Mercenary boxes, only there while the build has them (see syncExtras).
    // Its own row, so the panel does not need to be wider for them.
    ui.extraRow = el('div', { style: 'display:none; gap:10px 22px; flex-wrap:wrap; align-items:center; font-size:16px;' });
    ui.extraBoxes = Object.fromEntries(EXTRAS.map((e) => [e.key, categoryBox(e.key, e.title)]));

    ui.filterBlock = el('div', { style: 'display:flex; flex-direction:column; gap:13px;' },
        el('div', { textContent: 'What to collect/price:', style: 'color:#9ca3af; font-size:14px; font-weight:bold;' }),
        ui.filterRow, ui.extraRow);
    ui.rateLine = el('div', { style: 'color:#9ca3af; font-size:14px;' });
    ui.gemNote = el('div', {
        textContent: 'Gem prices come from poe.ninja and are not checked live against the trade API.',
        style: 'color:#6b7280; font-size:13px; display:none;',
    });
    ui.exportBtn = el('button', {
        textContent: 'EXPORT',
        title: 'Save the list with all prices as a .txt file',
        style: 'background:#374151; color:#e1e7ec; border:none; padding:5px 12px; border-radius:5px; ' +
               'font:bold 13px sans-serif; cursor:pointer; flex:none;',
    });
    ui.rateBlock = el('div', { style: 'display:flex; flex-direction:column; gap:18px;' },
        el('div', { style: 'display:flex; align-items:center; justify-content:space-between; gap:12px;' }, ui.rateLine, ui.exportBtn),
        ui.gemNote);
    ui.table = el('div', { style: 'overflow-y:auto; flex:1; min-height:140px; background:#090a0f; border:1px solid #1f2937; border-radius:6px;' });
    // A bar between the list and the log: drag it to give one of them more room.
    ui.splitter = el('div', {
        style: 'flex:none; height:12px; margin:-12px 0; cursor:ns-resize; display:flex; align-items:center; justify-content:center;',
    }, el('div', { style: 'width:56px; height:4px; border-radius:2px; background:#374151;' }));
    ui.log = el('div', { style: 'flex:none; height:120px; overflow-y:auto; background:#090a0f; border:1px solid #1f2937; border-radius:6px; padding:8px; font:14px monospace;' });

    ui.panel = el('div', {
        id: 'nbp-panel',
        style: 'position:fixed; top:90px; right:10px; z-index:999999; width:600px; height:680px; min-width:420px; ' +
               'background:#0f1015; border:1px solid #2a2e3d; border-radius:8px; color:#e1e7ec; font:16px sans-serif; ' +
               'box-shadow:0 10px 30px rgba(0,0,0,.8); overflow:hidden; display:none; flex-direction:column; ' +
               'color-scheme:dark;', // dark scrollbars
    },
        el('div', { style: 'background:#181a24; padding:12px 16px; border-bottom:1px solid #2a2e3d; display:flex; justify-content:space-between; align-items:center;' },
            el('span', { textContent: '💰 Ninja Build Pricer v1.8.2', style: 'font-weight:bold; color:#f59e0b; font-size:18px;' }),
            ui.status),
        el('div', { style: 'padding:14px; display:flex; flex-direction:column; gap:18px; flex:1; overflow:hidden;' },
            el('div', { style: 'display:flex; gap:8px;' }, ui.collect, ui.collectAll, ui.skip, ui.run, ui.stop, ui.clear),
            ui.filterBlock,
            // a line between what the user sets (buttons, boxes) and what the tool reports (rates, list)
            el('div', { style: 'flex:none; height:1px; background:#2a2e3d;' }),
            ui.rateBlock,
            ui.table,
            ui.splitter,
            ui.log));

    ui.grip = el('div', {
        style: 'position:absolute; left:0; bottom:0; width:22px; height:22px; cursor:nesw-resize; z-index:2; ' +
               'background:linear-gradient(45deg, #6b7280 50%, transparent 50%);',
    });
    ui.panel.append(ui.grip);
    document.body.append(ui.toggle, ui.panel);
    toggleSpot = placeToggle(readJson('nbp:togglePos') || TOGGLE_DEFAULT);
    window.addEventListener('resize', () => { toggleSpot = placeToggle(toggleSpot); });
    ui.toggle.onpointerdown = startToggleDrag;
    restorePanelSize();
    ui.grip.onpointerdown = startResize;
    ui.splitter.onpointerdown = startLogResize;
    restoreLogHeight();
    ui.toggle.onclick = () => {
        if (toggleDragged) return; // the click that ends a drag is not a click
        ui.panel.style.display = ui.panel.style.display === 'none' ? 'flex' : 'none';
    };
    ui.collect.onclick = () => (collecting ? finishCollect() : startCollect('manual'));
    ui.collectAll.onclick = () => (collecting ? finishCollect() : startCollect('all'));
    ui.skip.onclick = skipSlot;
    ui.exportBtn.onclick = exportList;
    ui.run.onclick = runAll;
    ui.stop.onclick = () => { stopRequested = true; log('Stop requested, finishing the current request...', 'warn'); };
    ui.clear.onclick = () => {
        if (running) return;
        if (collecting) finishCollect(true);
        slots = [];
        skipped = [];
        gems = [];
        gemsOff = [];
        cats = {};
        saveState();
        renderTable();
        log('Cleared saved queries for this build.', 'warn');
    };
}

// The panel sits at the right edge of the screen, so it is resized from its bottom left corner:
// dragging left makes it wider, dragging down makes it taller.
const PANEL_MIN = { width: 420, height: 300 };
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

function restorePanelSize() {
    const size = readJson('nbp:size');
    if (!size) return;
    ui.panel.style.width = `${clamp(size.width, PANEL_MIN.width, window.innerWidth - 20)}px`;
    ui.panel.style.height = `${clamp(size.height, PANEL_MIN.height, window.innerHeight - 100)}px`;
}

// The open button can be dragged anywhere and remembers its spot, as distances from the window's
// top and right edge. It is kept inside the window, also when the window gets smaller.
const TOGGLE_DEFAULT = { right: 10, top: 45 };
let toggleSpot = { ...TOGGLE_DEFAULT };
let toggleDragged = false;

function placeToggle(spot) {
    const right = clamp(spot.right, 0, Math.max(0, window.innerWidth - ui.toggle.offsetWidth));
    const top = clamp(spot.top, 0, Math.max(0, window.innerHeight - ui.toggle.offsetHeight));
    ui.toggle.style.right = `${right}px`;
    ui.toggle.style.top = `${top}px`;
    return { right, top };
}

function startToggleDrag(event) {
    const start = { x: event.clientX, y: event.clientY, spot: { ...toggleSpot } };
    let moved = false;
    ui.toggle.setPointerCapture(event.pointerId);
    const move = (e) => {
        const dx = e.clientX - start.x;
        const dy = e.clientY - start.y;
        if (!moved && Math.hypot(dx, dy) < 5) return; // a small wobble is still a click
        moved = true;
        toggleSpot = placeToggle({ right: start.spot.right - dx, top: start.spot.top + dy });
    };
    const stop = () => {
        ui.toggle.removeEventListener('pointermove', move);
        ui.toggle.removeEventListener('pointerup', stop);
        if (!moved) return;
        GM_setValue('nbp:togglePos', JSON.stringify(toggleSpot));
        toggleDragged = true;
        setTimeout(() => { toggleDragged = false; }, 50);
    };
    ui.toggle.addEventListener('pointermove', move);
    ui.toggle.addEventListener('pointerup', stop);
}

const LOG_MIN = 60;

function restoreLogHeight() {
    const height = readJson('nbp:logHeight');
    // The panel is still display:none at this point (offsetHeight would read 0); its inline
    // style height is set either way, by restorePanelSize() just before this or the default.
    const panelHeight = parseFloat(ui.panel.style.height) || ui.panel.offsetHeight;
    if (height) ui.log.style.height = `${clamp(height, LOG_MIN, Math.max(LOG_MIN, panelHeight - 260))}px`;
}

function startLogResize(event) {
    event.preventDefault();
    ui.splitter.setPointerCapture(event.pointerId);
    const start = { y: event.clientY, height: ui.log.offsetHeight };
    const move = (e) => {
        // dragging up gives the log more room, dragging down gives the list more
        ui.log.style.height = `${clamp(start.height + start.y - e.clientY, LOG_MIN, Math.max(LOG_MIN, ui.panel.offsetHeight - 260))}px`;
    };
    const stop = () => {
        ui.splitter.removeEventListener('pointermove', move);
        ui.splitter.removeEventListener('pointerup', stop);
        GM_setValue('nbp:logHeight', JSON.stringify(ui.log.offsetHeight));
    };
    ui.splitter.addEventListener('pointermove', move);
    ui.splitter.addEventListener('pointerup', stop);
}

function startResize(event) {
    event.preventDefault();
    ui.grip.setPointerCapture(event.pointerId);
    const start = { x: event.clientX, y: event.clientY, width: ui.panel.offsetWidth, height: ui.panel.offsetHeight };
    const move = (e) => {
        ui.panel.style.width = `${clamp(start.width + start.x - e.clientX, PANEL_MIN.width, window.innerWidth - 20)}px`;
        ui.panel.style.height = `${clamp(start.height + e.clientY - start.y, PANEL_MIN.height, window.innerHeight - 100)}px`;
    };
    const stop = () => {
        ui.grip.removeEventListener('pointermove', move);
        ui.grip.removeEventListener('pointerup', stop);
        GM_setValue('nbp:size', JSON.stringify({ width: ui.panel.offsetWidth, height: ui.panel.offsetHeight }));
    };
    ui.grip.addEventListener('pointermove', move);
    ui.grip.addEventListener('pointerup', stop);
}

function renderRateLine() {
    if (!rates.divine) {
        ui.rateLine.textContent = 'Rates: not loaded yet';
        return;
    }
    ui.rateLine.textContent = `1 div = ${Math.round(rates.divine).toLocaleString('en-US')} ${CFG.unit} (last fetched ${fmtDateTime(ratesAt)})`;
}

function fmtDateTime(ms) {
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function log(message, level = 'info') {
    const colors = { info: '#10b981', warn: '#f59e0b', error: '#ef4444' };
    const time = new Date().toTimeString().slice(0, 8);
    console.log(`[ninja-build-pricer] ${message}`);
    if (!ui.log) return;
    const line = el('div', { textContent: `[${time}] ${message}`, style: `color:${colors[level]};` });
    ui.log.append(line);
    ui.log.scrollTop = ui.log.scrollHeight;
}

function setStatus(text, background = '#374151', color = '#9ca3af') {
    ui.status.textContent = text;
    ui.status.style.background = background;
    ui.status.style.color = color;
}

function syncButtons() {
    const manual = collecting && collectMode === 'manual';
    const all = collecting && collectMode === 'all';
    ui.collect.textContent = manual ? 'FINISH' : 'COLLECT 1 BY 1';
    ui.collectAll.textContent = all ? 'FINISH' : 'COLLECT ALL';
    // while collecting, only the button of the running mode stays, as its own FINISH
    ui.collect.style.display = all ? 'none' : '';
    ui.collectAll.style.display = manual ? 'none' : '';
    ui.skip.style.display = manual ? '' : 'none';
    ui.stop.style.display = running ? '' : 'none';
    ui.run.style.display = running ? 'none' : '';
    setEnabled(ui.collect, !running);
    setEnabled(ui.collectAll, !running);
    setEnabled(ui.run, !collecting);
    setEnabled(ui.clear, !running);
    for (const box of Object.values(ui.boxes)) box.disabled = running;
}

function setEnabled(button, enabled) {
    button.disabled = !enabled;
    button.style.opacity = enabled ? '1' : '0.4';
    button.style.cursor = enabled ? 'pointer' : 'not-allowed';
}

// Divine from one divine's worth of chaos upwards (mirrors included), chaos below that.
function fmtPrice(units) {
    if (units == null) return '-';
    if (rates.divine && units >= rates.divine) {
        return `${(units / rates.divine).toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} div`;
    }
    if (units < 1) return `<1 ${CFG.unitShort}`;
    return `${Math.round(units).toLocaleString('en-US')} ${CFG.unitShort}`;
}

// A list entry counts (for pricing and the sums) while its box is ticked. Items carry the flag
// themselves; gems are read again on every run, so theirs is kept by the gem's state instead.
const slotOn = (slot) => slot.on !== false;
const gemKey = (g) => `${g.name}|${g.level}|${g.quality}|${g.corrupted ? 1 : 0}`;
const gemOn = (g) => !gemsOff.includes(gemKey(g));
const gemsSum = () => gems.filter(gemOn).reduce((sum, g) => sum + ((g.result && g.result.chaos) || 0), 0);
const gemsPriced = () => gems.filter((g) => gemOn(g) && g.result && g.result.chaos);

// Old saves have no category on their slots; guess it from the item name and base type.
function inferCategory(text) {
    if (/flask|tincture/i.test(text)) return 'flasks';
    if (/jewel/i.test(text)) return 'tree';
    return 'gear';
}
const slotCategory = (slot) => slot.category
    || inferCategory(`${slot.label} ${JSON.stringify((slot.query && slot.query.query && slot.query.query.type) || '')}`);

// Removing an entry also marks its slot as skipped, so COLLECT ALL does not bring it back.
// Opening the slot by hand (COLLECT 1 BY 1) or CLEAR gets it back.
function removeSlot(slot) {
    if (running) return;
    slots = slots.filter((s) => s !== slot);
    if (!skipped.includes(slot.index)) skipped.push(slot.index);
    saveState();
    renderTable();
    log(`Removed from the list: ${slot.label}`, 'warn');
}

function renderTable() {
    ui.table.textContent = '';
    ui.gemNote.style.display = filter.gems ? '' : 'none'; // shown whenever the Gems box is ticked
    if (!slots.length && !gems.length) {
        const gemsOnly = filter.gems && !filter.gear && !filter.tree && !filter.flasks;
        ui.table.append(el('div', {
            textContent: gemsOnly
                ? 'Only Gems is ticked. Press GET PRICES to list their prices.'
                : 'No queries yet.\nCOLLECT 1 BY 1: pick the mods per item and click "Add to list".\nCOLLECT ALL: take the default mods for every item.',
            style: 'padding:12px; color:#6b7280; white-space:pre-line;',
        }));
        return;
    }
    const shown = slots.filter((s) => filter[slotCategory(s)]);
    const shownOn = shown.filter(slotOn);
    const gemTotal = filter.gems ? gemsSum() : 0;
    const pricedOf = (list) => list.filter((s) => s.result && s.result.median != null);
    const sumOf = (list, key) => list.reduce((sum, s) => sum + (s.result[key] || 0), 0);
    const totalMedian = sumOf(pricedOf(shownOn), 'median') + gemTotal;
    const totalLowest = sumOf(pricedOf(shownOn), 'lowest') + gemTotal;
    const shareOf = (value) => (totalMedian ? `${Math.round((value / totalMedian) * 100)}%` : '-');

    const cell = (text, extra = '') => el('td', { textContent: text, style: `padding:6px 8px; ${extra}` });
    const tick = (checked, onChange) => {
        const box = el('input', { type: 'checkbox', checked });
        box.style.cssText = 'width:17px; height:17px; margin:0 8px 0 0; cursor:pointer; flex:none;';
        box.disabled = running;
        box.onchange = () => onChange(box.checked);
        return box;
    };
    // The item name opens the trade search in a new tab (ninja's own link, rebuilt from the saved query).
    const nameCell = (slot) => el('td', { style: 'padding:6px 8px 6px 20px;' }, el('div', { style: 'display:flex; align-items:center;' },
        tick(slotOn(slot), (on) => { slot.on = on; saveState(); renderTable(); }),
        el('a', {
            textContent: slot.label,
            href: `${TRADE_LINK_PREFIX}${encodeURIComponent(slot.league)}?q=${encodeURIComponent(JSON.stringify(slot.query))}`,
            target: '_blank',
            rel: 'noopener',
            style: 'color:inherit; text-decoration:underline dotted;',
        })));
    const removeCell = (slot) => {
        const edit = el('span', { textContent: '✎', title: 'Edit', style: 'cursor:pointer; color:#9ca3af; padding:2px 6px; border-radius:4px;' });
        edit.onmouseenter = () => { edit.style.color = '#3b82f6'; };
        edit.onmouseleave = () => { edit.style.color = '#9ca3af'; };
        edit.onclick = () => editSlot(slot);
        const x = el('span', { textContent: '✕', title: 'Remove', style: 'cursor:pointer; color:#9ca3af; padding:2px 6px; border-radius:4px;' });
        x.onmouseenter = () => { x.style.color = '#ef4444'; };
        x.onmouseleave = () => { x.style.color = '#9ca3af'; };
        x.onclick = () => removeSlot(slot);
        return el('td', { style: `padding:6px 4px; text-align:center; ${running || collecting ? 'pointer-events:none; opacity:.4;' : ''}` }, edit, x);
    };
    const table = el('table', { style: 'width:100%; border-collapse:collapse; font-size:15px;' });
    // Median/Lowest headers pick which column each group's rows below are sorted by.
    const sortHeader = (key, label) => {
        const th = el('th', {
            textContent: sortBy === key ? `${label} ▾` : label,
            style: `padding:6px 8px; cursor:pointer; user-select:none; white-space:nowrap; ${sortBy === key ? 'color:#e1e7ec;' : ''}`,
        });
        th.onclick = () => { sortBy = key; renderTable(); };
        return th;
    };
    table.append(el('tr', { style: 'color:#9ca3af; text-align:left;' },
        el('th', { textContent: 'Item', style: 'padding:6px 8px;' }),
        sortHeader('median', 'Median'), sortHeader('lowest', 'Lowest'),
        ...['Listings', 'Share', ''].map((t) => el('th', { textContent: t, style: 'padding:6px 8px;' }))));

    // A group's header row: click to fold. Its box ticks or unticks every entry of the group at once (a dash when
    // only some are ticked). Returns whether the group is unfolded.
    const groupHeader = (cat, title, median, lowest, count, share, master) => {
        const open = folds[cat];
        const box = tick(master.all, () => master.toggle());
        box.indeterminate = !master.all && master.some;
        box.addEventListener('click', (event) => event.stopPropagation()); // not a click on the header: do not fold
        const first = el('td', { style: 'padding:6px 8px;' }, el('div', { style: 'display:flex; align-items:center;' },
            box, `${open ? '▾' : '▸'} ${title}`));
        const head = el('tr', { style: 'border-top:1px solid #374151; background:#131722; font-weight:bold; cursor:pointer; user-select:none;' },
            first, cell(median, 'white-space:nowrap;'), cell(lowest, 'white-space:nowrap;'),
            cell(count), cell(share), cell(''));
        head.onclick = () => { folds[cat] = !folds[cat]; renderTable(); };
        table.append(head);
        return open;
    };

    for (const [cat, title] of CATEGORIES) {
        if (!filter[cat]) continue;
        if (cat === 'gems') {
            if (gems.length) appendGems(groupHeader, cell, tick, shareOf, table);
            continue;
        }
        const list = shown.filter((s) => slotCategory(s) === cat);
        if (!list.length) continue;
        const onList = list.filter(slotOn);
        const priced = pricedOf(onList);
        const median = sumOf(priced, 'median');
        const open = groupHeader(cat, `${title} (${list.length})`,
            priced.length ? fmtPrice(median) : '-', priced.length ? fmtPrice(sumOf(priced, 'lowest')) : '-',
            `${priced.length}/${onList.length}`, priced.length ? shareOf(median) : '-', {
                all: onList.length === list.length,
                some: onList.length > 0,
                toggle: () => {
                    const on = onList.length !== list.length; // not all ticked: tick all, otherwise untick all
                    for (const slot of list) slot.on = on;
                    saveState();
                    renderTable();
                },
            });
        if (!open) continue;
        const sorted = [...list].sort((a, b) => ((b.result && b.result[sortBy]) || -1) - ((a.result && a.result[sortBy]) || -1));
        for (const slot of sorted) {
            const r = slot.result;
            const on = slotOn(slot);
            let medianText = '-';
            let lowest = '-';
            let count = '-';
            let share = '-';
            let color = '#e1e7ec';
            // The table only says "rate limit" (red) or "no results" (orange); the reason of an error is in the log.
            if (r && r.error) {
                const limited = /rate limit|HTTP 429/i.test(r.error);
                medianText = limited ? 'rate limit' : 'no results';
                color = limited ? '#ef4444' : '#f59e0b';
            }
            else if (r && r.median == null) { medianText = 'no results'; count = '0'; color = '#f59e0b'; }
            else if (r) {
                medianText = fmtPrice(r.median);
                lowest = fmtPrice(r.lowest);
                count = `${r.used}/${r.total}`;
                share = on ? shareOf(r.median) : '-';
            }
            table.append(el('tr', { style: `color:${on ? color : '#6b7280'}; opacity:${on ? 1 : 0.6}; border-top:1px solid #1f2937;` },
                nameCell(slot), cell(medianText, 'white-space:nowrap;'), cell(lowest, 'white-space:nowrap;'), cell(count), cell(share),
                removeCell(slot)));
        }
    }
    const pricedShown = pricedOf(shownOn);
    if (pricedShown.length || (filter.gems && gemsPriced().length)) {
        table.append(el('tr', { style: 'color:#f59e0b; font-weight:bold; border-top:2px solid #374151;' },
            cell(shownOn.length ? `Total (${pricedShown.length}/${shownOn.length} items priced)` : 'Total'),
            cell(fmtPrice(totalMedian), 'white-space:nowrap;'),
            cell(fmtPrice(totalLowest), 'white-space:nowrap;'),
            cell(''), cell(''), cell('')));
    }
    ui.table.append(table);
}

// The gems of the build as one group that unfolds into the single gems.
function appendGems(groupHeader, cell, tick, shareOf, table) {
    const total = gemsSum();
    const known = gemsPriced().length;
    const onCount = gems.filter(gemOn).length;
    const open = groupHeader('gems', `Gems (${gems.length})`, known ? fmtPrice(total) : '-', '-',
        known ? `${known}/${onCount}` : '-', known ? shareOf(total) : '-', {
            all: onCount === gems.length,
            some: onCount > 0,
            toggle: () => {
                gemsOff = onCount === gems.length ? [...new Set(gems.map(gemKey))] : [];
                saveState();
                renderTable();
            },
        });
    if (!open) return;
    const sorted = [...gems].sort((a, b) => ((b.result && b.result.chaos) || -1) - ((a.result && a.result.chaos) || -1));
    for (const gem of sorted) {
        const r = gem.result;
        const on = gemOn(gem);
        const state = `${gem.level}/${gem.quality}${gem.corrupted ? 'c' : ''}`;
        const name = GAME === 'poe2' ? ((r && r.name) || gem.name) : `${(r && r.name) || gem.name} ${state}`;
        const color = r && r.chaos ? '#cbd5e1' : '#f59e0b';
        const toggle = (checked) => {
            const key = gemKey(gem);
            gemsOff = checked ? gemsOff.filter((k) => k !== key) : [...gemsOff, key];
            saveState();
            renderTable();
        };
        table.append(el('tr', { style: `color:${on ? color : '#6b7280'}; opacity:${on ? 1 : 0.6}; font-size:14px;` },
            el('td', { style: 'padding:6px 8px 6px 28px;' }, el('div', { style: 'display:flex; align-items:center;' },
                tick(on, toggle),
                `${name}${r && r.chaos && !r.exact ? ' ≈' : ''}`)),
            cell(r && r.chaos ? fmtPrice(r.chaos) : 'no price', 'white-space:nowrap;'),
            cell('-'),
            cell(r && r.chaos && r.count != null ? String(r.count) : '-'),
            cell(r && r.chaos && on ? shareOf(r.chaos) : '-'),
            cell('')));
    }
}

// ── export ──────────────────────────────────────────────────────────
// The list with all prices as a plain text file: a backup, in case CLEAR or a wiped browser store takes the
// saved results away. It has the same groups, order and sums as the list in the panel; a category whose box is
// unticked is still in the file, but marked and left out of the total.
function exportText() {
    const sumOf = (list, key) => list.reduce((sum, s) => sum + ((s.result && s.result[key]) || 0), 0);
    const pricedOf = (list) => list.filter((s) => s.result && s.result.median != null);
    const shownOn = slots.filter((s) => filter[slotCategory(s)] && slotOn(s));
    const pricedShown = pricedOf(shownOn);
    const gemTotal = filter.gems ? gemsSum() : 0;
    const totalMedian = sumOf(pricedShown, 'median') + gemTotal;
    const totalLowest = sumOf(pricedShown, 'lowest') + gemTotal;
    const shareOf = (value) => (totalMedian ? `${Math.round((value / totalMedian) * 100)}%` : '-');

    const rows = []; // { head, name, median, lowest, count, share }
    const add = (head, name, median, lowest, count, share) => rows.push({ head, name, median, lowest, count, share });
    for (const [cat, title] of CATEGORIES) {
        const note = filter[cat] ? '' : ' - not counted';
        if (cat === 'gems') {
            if (!gems.length) continue;
            const known = gemsPriced().length;
            add(true, `${title} (${gems.length})${note}`, known ? fmtPrice(gemsSum()) : '-', '-',
                known ? `${known}/${gems.filter(gemOn).length}` : '-', known && filter.gems ? shareOf(gemsSum()) : '-');
            const sorted = [...gems].sort((a, b) => ((b.result && b.result.chaos) || -1) - ((a.result && a.result.chaos) || -1));
            for (const gem of sorted) {
                const r = gem.result;
                const state = `${gem.level}/${gem.quality}${gem.corrupted ? 'c' : ''}`;
                const name = GAME === 'poe2' ? ((r && r.name) || gem.name) : `${(r && r.name) || gem.name} ${state}`;
                add(false, `${gemOn(gem) ? '[x]' : '[ ]'} ${name}${r && r.chaos && !r.exact ? ' ~' : ''}`,
                    r && r.chaos ? fmtPrice(r.chaos) : 'no price', '-', r && r.chaos && r.count != null ? String(r.count) : '-',
                    r && r.chaos && gemOn(gem) && filter.gems ? shareOf(r.chaos) : '-');
            }
            continue;
        }
        const list = slots.filter((s) => slotCategory(s) === cat);
        if (!list.length) continue;
        const priced = pricedOf(list.filter(slotOn));
        add(true, `${title} (${list.length})${note}`, priced.length ? fmtPrice(sumOf(priced, 'median')) : '-',
            priced.length ? fmtPrice(sumOf(priced, 'lowest')) : '-', `${priced.length}/${list.filter(slotOn).length}`,
            priced.length && filter[cat] ? shareOf(sumOf(priced, 'median')) : '-');
        const sorted = [...list].sort((a, b) => ((b.result && b.result[sortBy]) || -1) - ((a.result && a.result[sortBy]) || -1));
        for (const slot of sorted) {
            const r = slot.result;
            const name = `${slotOn(slot) ? '[x]' : '[ ]'} ${slot.label}`;
            if (!r) add(false, name, '-', '-', '-', '-');
            else if (r.error) add(false, name, /rate limit|HTTP 429/i.test(r.error) ? 'rate limit' : 'no results', '-', '-', '-');
            else if (r.median == null) add(false, name, 'no results', '-', '0', '-');
            else add(false, name, fmtPrice(r.median), fmtPrice(r.lowest), `${r.used}/${r.total}`,
                slotOn(slot) && filter[cat] ? shareOf(r.median) : '-');
        }
    }

    const nameW = Math.max(4, ...rows.map((r) => r.name.length + (r.head ? 0 : 2)));
    const line = (name, median, lowest, count, share) =>
        `${name.padEnd(nameW)}  ${median.padStart(10)}  ${lowest.padStart(10)}  ${count.padStart(9)}  ${share.padStart(5)}`;
    const times = [...slots, ...gems].map((x) => x.result && x.result.at).filter(Boolean);
    const out = [
        'Ninja Build Pricer - export',
        `Build:     ${location.href.split('#')[0]}`,
        `League:    ${(slots[0] && slots[0].league) || leagueCache.league || 'unknown'}`,
        `Exported:  ${fmtDateTime(Date.now())}`,
        times.length ? `Priced:    ${fmtDateTime(Math.min(...times))} - ${fmtDateTime(Math.max(...times))}` : 'Priced:    not yet',
        rates.divine ? `Rates:     1 div = ${Math.round(rates.divine).toLocaleString('en-US')} ${CFG.unit} (fetched ${fmtDateTime(ratesAt)})` : 'Rates:     not loaded',
        '',
        'Median = median of the cheapest listings (up to 10), Lowest = the cheapest listing.',
        '[x] = counted in the totals, [ ] = not counted.',
        ...(gems.length ? ['Gem prices come from poe.ninja and are not checked live against the trade API.'] : []),
        '',
        line('Item', 'Median', 'Lowest', 'Listings', 'Share'),
        '-'.repeat(nameW + 2 + 10 + 2 + 10 + 2 + 9 + 2 + 5),
    ];
    for (const row of rows) out.push(line(row.head ? row.name : `  ${row.name}`, row.median, row.lowest, row.count, row.share));
    if (pricedShown.length || (filter.gems && gemsPriced().length)) {
        out.push('-'.repeat(nameW + 2 + 10 + 2 + 10 + 2 + 9 + 2 + 5));
        out.push(line(shownOn.length ? `Total (${pricedShown.length}/${shownOn.length} items priced)` : 'Total',
            fmtPrice(totalMedian), fmtPrice(totalLowest), '', ''));
    }
    return out.join('\r\n') + '\r\n';
}

function exportList() {
    if (!slots.length && !gems.length) {
        log('Nothing to export yet.', 'warn');
        return;
    }
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`;
    // Build pages look like /poe1/builds/<league>/character/<account>/<character>: the name is game, account, character.
    const parts = location.pathname.split('/').filter(Boolean).map((p) => {
        try { return decodeURIComponent(p); } catch (e) { return p; }
    });
    const at = parts.indexOf('character');
    const who = (at >= 0 ? parts.slice(at + 1) : parts.slice(2)).slice(0, 2);
    const fileName = [`build-price`, GAME, ...who, stamp]
        .map((p) => p.replace(/[^\p{L}\p{N}._-]+/gu, '_')).join('_') + '.txt';
    // The byte order mark lets older Windows editors read the file as UTF-8 (item names have letters like ö).
    const url = URL.createObjectURL(new Blob(['﻿', exportText()], { type: 'text/plain;charset=utf-8' }));
    const link = el('a', { href: url, download: fileName, style: 'display:none;' });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    log(`Exported the list to ${fileName} (see your downloads folder).`);
}

// ── collecting: intercept ninja's "Search on Trade" links ───────────
// An item's link is ninja's own <a href=".../trade/search/...">, or, while collecting, the
// same element with its href moved to data-nbp-href (see hideHref).
const TRADE_LINK = `a[href^="${TRADE_LINK_PREFIX}"], a[data-nbp-href]`;
// ninja's item window is a native <dialog>; it used to be an element with role="dialog".
const ITEM_WINDOW = 'dialog, [role="dialog"]';
const MARKED_WINDOW = 'dialog[data-nbp-slot], [role="dialog"][data-nbp-slot]'; // the one of the current slot
const AWAIT_DIALOG_MS = 5000;  // how long a clicked slot button may take to show its window
const TRINKET_BASE = /thief.s trinket/i; // the only base type of the Trinket item class

const hrefOf = (link) => link.getAttribute('href') || link.dataset.nbpHref || '';

// ── the Guardian / Mercenary blocks ─────────────────────────────────
// A block is a wrapper with a toggle button ("Animated Guardian: item, item, ..." with aria-expanded) and,
// while unfolded, the grid of its items under it.
const findToggle = (toggleText) => [...document.querySelectorAll('button[aria-expanded]')]
    .find((b) => b.textContent.trim().startsWith(toggleText) && !b.closest('#nbp-panel')) || null;
const blockOf = (extra) => {
    const toggle = findToggle(extra.toggleText);
    return toggle && toggle.parentElement;
};
// Every block of the page, the ignored ones too: what is inside belongs to none of the character's slots.
const allBlocks = () => [
    ...EXTRAS.map((extra) => ({ extra, node: blockOf(extra) })),
    ...IGNORED_BLOCKS.map((text) => {
        const toggle = findToggle(text);
        return { extra: null, node: toggle && toggle.parentElement };
    }),
].filter((b) => b.node);
const extraOfButton = (button) => {
    const block = allBlocks().find((b) => b.extra && b.node.contains(button));
    return block ? block.extra : null;
};
const extraOfIndex = (index) => EXTRAS.find((e) => index >= e.base && index < e.base + 1000) || null;
// Whether a block's category exists for this build: its block is on the page, or items of it are saved.
const extraPresent = (extra) => !!blockOf(extra) || slots.some((s) => s.category === extra.key);
const inBlock = (node) => allBlocks().some((b) => b.node.contains(node));

// Slot number -> "Search on Trade" button. The character's slots are 0, 1, 2, ... in page order; the items of a
// block are base + position inside the block, and only there while that block is unfolded. So the list has
// gaps: use forEach / indexOf / [index], not length. Items of the Wickerman are left out.
function slotButtons() {
    const list = [];
    const blocks = allBlocks();
    const inBlocks = [];
    let own = 0;
    for (const button of document.querySelectorAll('button[title="Search on Trade"]')) {
        if (button.closest(ITEM_WINDOW)) continue;
        const block = blocks.find((b) => b.node.contains(button));
        if (!block) list[own++] = button;
        else if (block.extra) inBlocks.push([block.extra, button]);
    }
    const counts = {};
    for (const [extra, button] of inBlocks) {
        counts[extra.key] = (counts[extra.key] || 0) + 1;
        list[extra.base + counts[extra.key] - 1] = button;
    }
    return list;
}
const countButtons = () => slotButtons().filter(Boolean).length;

// Unfolds a block (when it is folded) and waits until its buttons are on the page. What this
// function unfolded is folded again by foldOpenedBlocks when collecting ends.
const openedBlocks = new Set();
async function openBlock(extra) {
    const toggle = findToggle(extra.toggleText);
    if (!toggle) return false;
    const hasButtons = () => slotButtons().some((_, index) => extraOfIndex(index) === extra);
    if (toggle.getAttribute('aria-expanded') !== 'true') {
        toggle.click();
        openedBlocks.add(extra.key);
        for (let i = 0; i < 25 && !hasButtons(); i++) await sleep(100);
    }
    return hasButtons();
}

function foldOpenedBlocks() {
    if (collecting || starting) return; // the next run needs them open; its end folds them
    for (const key of openedBlocks) {
        const extra = EXTRAS.find((e) => e.key === key);
        const toggle = extra && findToggle(extra.toggleText);
        if (toggle && toggle.getAttribute('aria-expanded') === 'true') toggle.click();
    }
    openedBlocks.clear();
}

// The second row of boxes: one per block the page has right now. Checked every 300 ms, because ninja draws
// the page a little at a time and the user can open another build without a reload.
let extraSignature = '';
function syncExtras() {
    const present = EXTRAS.filter(extraPresent);
    const signature = present.map((e) => e.key).join(',');
    if (signature === extraSignature) return;
    extraSignature = signature;
    ui.extraRow.textContent = '';
    for (const extra of present) ui.extraRow.append(ui.extraBoxes[extra.key]);
    ui.extraRow.style.display = present.length ? 'flex' : 'none';
}

// A slot is done once its query is saved or the user skipped it.
const isHandled = (index) => (skipped.includes(index) && !revisit.has(index)) || slots.some((s) => s.index === index);

// The equipment is a CSS grid whose cells have names (grid-area: Belt, Boots, BodyArmour, Ring, Ring2,
// Helm, Amulet, Weapon, Offhand, ...); the five flasks share one cell called Flasks. So the category of
// an equipment slot is known before its window is opened. Jewels have their own sections on the page
// ("Base Jewels", "Cluster Jewels", ...). Only a slot without such a hint needs its window opened, and is
// then told apart by the item's base type (see categoryOfDialog).
function slotArea(button) {
    for (let node = button.parentElement; node && node !== document.body; node = node.parentElement) {
        const area = node.style && node.style.gridArea;
        if (area && area !== 'auto') return area.split('/')[0].trim();
    }
    return '';
}
function sectionHeading(button) {
    let node = button;
    for (let i = 0; i < 14 && node.parentElement; i++) {
        node = node.parentElement;
        const head = [...node.children].find((c) => /^(equipment|other|(\w+ )?jewels?)$/i.test(c.textContent.trim()));
        if (head) return head.textContent.trim();
    }
    return '';
}
function preCategory(button) {
    if (!button) return null;
    // Everything a Guardian or Mercenary wears is that block's category, its abyss jewels included.
    const extra = extraOfButton(button);
    if (extra) return extra.key;
    if (/jewel|^other$/i.test(sectionHeading(button))) return 'tree';
    const area = slotArea(button);
    if (/flask/i.test(area)) return 'flasks'; // PoE 1: Flasks, PoE 2: LifeFlask and ManaFlask
    return area ? 'gear' : null;
}

function categoryOfDialog(dialog, link) {
    const heading = dialog.querySelector('h1, h2, h3, h4');
    let text = (heading && heading.textContent) || '';
    try {
        text += ` ${JSON.stringify(parseLink(link).query.query.type || '')}`;
    } catch (e) {
        // the heading alone has to do
    }
    return inferCategory(text);
}

// A slot of an unticked category is neither opened nor counted as skipped: ticking the box later collects it.
const isFilteredOut = (index, button) => {
    if (cats[index] === 'trinket') return true; // recognised once, never opened again
    if (button && /trinket/i.test(slotArea(button))) return true; // never collected
    const cat = cats[index] || preCategory(button);
    return !!cat && !filter[cat];
};
// Slots are collected by category in the order of the panel (gear, jewels, flasks, Guardian, Mercenary), inside a category
// in the order of the page; the page itself lists the flasks before the jewels.
const COLLECT_ORDER = { gear: 0, tree: 1, flasks: 2, guardian: 3, mercenary: 4 };
const nextUnhandled = () => {
    let best = -1;
    let bestRank = Infinity;
    slotButtons().forEach((button, index) => {
        if (isHandled(index) || isFilteredOut(index, button)) return;
        const rank = COLLECT_ORDER[cats[index] || preCategory(button)] ?? 0; // unknown: open it as gear first
        if (rank < bestRank) {
            best = index;
            bestRank = rank;
        }
    });
    return best;
};

// The window opened for the current slot. It carries a marker, so other windows
// (a gem's, the consent dialog) are never mistaken for it. Before the marker is set,
// or when collecting is over, the first window with a trade link is used.
const itemDialog = () => {
    const marked = document.querySelector(MARKED_WINDOW);
    if (marked) return marked;
    const link = document.querySelector(TRADE_LINK);
    return link && link.closest(ITEM_WINDOW);
};

function closeModal() {
    const dialog = itemDialog();
    const closeBtn = dialog && [...dialog.querySelectorAll('button')]
        .find((b) => /^close$/i.test((b.getAttribute('aria-label') || b.title || b.textContent).trim()));
    if (closeBtn) closeBtn.click();
}

// Closes the current slot's window and marks the gap until the next one opens (or the run
// ends) as expected, so the "window vanished" recovery in ensureOverlayBar does not mistake
// this deliberate close for the user closing it some other way.
function closeAndAwait() {
    closeModal();
    awaitingDialog = true;
    awaitingSince = Date.now();
}

function modalLabel(link, index) {
    const dialog = link.closest(ITEM_WINDOW) || link.closest('div');
    const heading = dialog && dialog.querySelector('h1, h2, h3, h4');
    const text = ((heading && heading.textContent) || '').trim().replace(/\s+/g, ' ');
    return text ? text.slice(0, 60) : `Slot ${index + 1}`;
}

// The item's own link is the first one with a text. The gems socketed in the item
// have links in the same window, but those only show an icon.
function itemLink(dialog) {
    const links = [...dialog.querySelectorAll(TRADE_LINK)];
    return links.find((l) => l.textContent.trim()) || links[0] || null;
}

function parseLink(link) {
    const url = new URL(hrefOf(link));
    return { url, query: JSON.parse(url.searchParams.get('q')) };
}

function isTrinket(dialog, link) {
    const heading = dialog.querySelector('h1, h2, h3, h4');
    if (TRINKET_BASE.test((heading && heading.textContent) || '')) return true;
    try {
        return TRINKET_BASE.test(JSON.stringify(parseLink(link).query.query.type || ''));
    } catch (e) {
        return false;
    }
}

// Ninja sets the href again whenever the picked mods change, so a watcher takes it off
// again straight away. Without an href the browser shows no link address on hover.
const hrefWatchers = new WeakMap();

function stripHref(link) {
    const href = link.getAttribute('href');
    if (href) {
        link.dataset.nbpHref = href;
        link.removeAttribute('href');
    }
}

function hideHref(link) {
    stripHref(link);
    link.style.cursor = 'pointer';
    if (hrefWatchers.has(link)) return;
    const watcher = new MutationObserver(() => stripHref(link));
    watcher.observe(link, { attributes: true, attributeFilter: ['href'] });
    hrefWatchers.set(link, watcher);
}

const ADD_LABEL = 'Add to list ';
const LINK_FONT_SIZE = '14px';

function relabelLink(link) {
    const text = link.firstChild;
    if (text && text.nodeType === Node.TEXT_NODE && text.nodeValue !== ADD_LABEL) {
        link.dataset.nbpOrig = text.nodeValue;
        text.nodeValue = ADD_LABEL;
    }
    link.style.fontSize = LINK_FONT_SIZE;
    // It only adds to our list now, so drop the "opens a link" look: no arrow, no underline, no address.
    const arrow = link.querySelector('svg');
    if (arrow) arrow.style.display = 'none';
    link.style.setProperty('text-decoration', 'none', 'important');
    // The hotkey shows as a small tooltip on hover instead of in the label.
    if (link.dataset.nbpTitle === undefined) link.dataset.nbpTitle = link.getAttribute('title') || '';
    link.title = 'Hotkey: Num +';
    hideHref(link);
}

function restoreLinks() {
    for (const link of document.querySelectorAll('a[data-nbp-orig], a[data-nbp-href]')) {
        const watcher = hrefWatchers.get(link);
        if (watcher) {
            watcher.disconnect();
            hrefWatchers.delete(link);
        }
        if (link.dataset.nbpHref && !link.hasAttribute('href')) link.setAttribute('href', link.dataset.nbpHref);
        delete link.dataset.nbpHref;
        const text = link.firstChild;
        if (link.dataset.nbpOrig !== undefined && text && text.nodeType === Node.TEXT_NODE) text.nodeValue = link.dataset.nbpOrig;
        delete link.dataset.nbpOrig;
        if (link.dataset.nbpTitle !== undefined) {
            if (link.dataset.nbpTitle) link.title = link.dataset.nbpTitle;
            else link.removeAttribute('title');
            delete link.dataset.nbpTitle;
        }
        link.style.fontSize = '';
        link.style.cursor = '';
        link.style.removeProperty('text-decoration');
        const arrow = link.querySelector('svg');
        if (arrow) arrow.style.display = '';
    }
}

// Runs every 300 ms while the page is open. While collecting it
//  - marks the window that opened for the current slot,
//  - skips the slot when the item is a trinket,
//  - renames ninja's "Search on Trade" pill to "Add to list" (no arrow, no address), and
//  - puts Skip / Finish next to it, built with ninja's own button style (same look and hover).
// They live inside the item window: a click outside it would only close the window.
function ensureOverlayBar() {
    syncExtras();
    if (!collecting) restoreLinks();
    const existing = document.getElementById('nbp-overlay-bar');
    if (collecting && awaitingDialog) {
        if (Date.now() - awaitingSince > AWAIT_DIALOG_MS) {
            awaitingDialog = false;
            if (collectMode === 'all' && !openedByUser) {
                // nobody is there to click on: do not wait for a window that never came
                log(`Slot ${collectIndex + 1} did not open, skipping it.`, 'warn');
                skipSlot();
            }
        } else {
            const fresh = [...document.querySelectorAll(TRADE_LINK)]
                .map((link) => link.closest(ITEM_WINDOW))
                .find((dialog) => dialog && !dialog.hasAttribute('data-nbp-slot'));
            if (fresh) {
                fresh.setAttribute('data-nbp-slot', String(collectIndex));
                fresh.setAttribute('data-nbp-user', openedByUser ? '1' : '0');
                awaitingDialog = false;
            }
        }
    }
    const dialog = collecting ? document.querySelector(MARKED_WINDOW) : null;
    const link = dialog && itemLink(dialog);
    if (!link) {
        if (existing) existing.remove();
        // The tracked window is gone without going through Skip/Add to list/Finish (closed some
        // other way, e.g. ninja's own close button) - do not stay stuck in COLLECTING forever.
        if (collecting && !awaitingDialog) finishCollect(true);
        return;
    }
    if (!dialog.dataset.nbpChecked) {
        dialog.dataset.nbpChecked = '1';
        if (isTrinket(dialog, link)) {
            log('Skipped a trinket.', 'warn');
            cats[collectIndex] = 'trinket';
            skipSlot();
            return;
        }
        const category = preCategory(slotButtons()[collectIndex]) || categoryOfDialog(dialog, link);
        cats[collectIndex] = category;
        saveState();
        // A window the user opened by hand is always shown, even for an unticked category.
        if (!filter[category] && dialog.getAttribute('data-nbp-user') !== '1') {
            closeAndAwait();
            setTimeout(nextSlot, 300);
            return;
        }
        // COLLECT ALL: no picking, the query is taken as ninja built it (its default mods).
        if (collectMode === 'all' && dialog.getAttribute('data-nbp-user') !== '1') {
            if (saveSlot(dialog, link)) {
                closeAndAwait();
                setTimeout(nextSlot, 300);
            } else {
                skipSlot();
            }
            return;
        }
    }
    relabelLink(link);
    if (existing && link.parentElement.contains(existing)) return;
    if (existing) existing.remove();

    const pill = (text, onClick, hint = '') => {
        const button = el('button', { className: 'button', textContent: text, onclick: onClick, title: hint });
        button.dataset.variant = link.dataset.variant || 'round';
        button.dataset.size = link.dataset.size || 'small';
        button.style.fontSize = LINK_FONT_SIZE;
        return button;
    };
    // display:contents lets the pills sit in ninja's flex row like direct children.
    link.after(el('span', { id: 'nbp-overlay-bar', style: 'display:contents;' },
        pill('Skip', skipSlot, 'Hotkey: Num −'), pill('Finish', () => finishCollect())));
}

// The user opens an item window by hand while collecting: treat it like one the script
// opened, so it gets the same "Add to list" / Skip / Finish treatment. Programmatic clicks
// from nextSlot() are not trusted events and are ignored here.
function onSlotButtonClick(event) {
    if (!collecting || !event.isTrusted) return;
    const button = event.target.closest && event.target.closest('button[title="Search on Trade"]');
    if (!button || button.closest(`${ITEM_WINDOW}, #nbp-panel`)) return;
    const index = slotButtons().indexOf(button);
    if (index < 0) return;
    collectIndex = index;
    awaitingDialog = true;
    awaitingSince = Date.now();
    openedByUser = true;
}

function onLinkClick(event) {
    if (!collecting) return;
    const link = event.target.closest && event.target.closest(TRADE_LINK);
    if (!link || link.closest('#nbp-panel')) return;
    // Only the window opened for the current slot counts; gem windows etc. keep their normal behaviour.
    const dialog = link.closest(ITEM_WINDOW);
    if (!dialog || dialog.getAttribute('data-nbp-slot') !== String(collectIndex)) return;
    if (link !== itemLink(dialog)) return;
    event.preventDefault();
    event.stopPropagation();
    if (!saveSlot(dialog, link)) return;
    closeAndAwait();
    setTimeout(advanceCollect, 400);
}

// Stores the query behind the item's trade link for the current slot. Returns false when it cannot be read.
function saveSlot(dialog, link) {
    let url;
    let query;
    try {
        ({ url, query } = parseLink(link));
    } catch (e) {
        log(`Could not read the query from the link: ${e.message}`, 'error');
        return false;
    }
    const parts = decodeURIComponent(url.pathname.slice(new URL(TRADE_LINK_PREFIX).pathname.length)).split('/');
    const league = parts[0] === 'poe2' ? parts[1] : parts[0];
    const label = modalLabel(link, collectIndex);
    slots = slots.filter((s) => s.index !== collectIndex);
    slots.push({ index: collectIndex, label, league, query, category: cats[collectIndex] || categoryOfDialog(dialog, link), result: null });
    slots.sort((a, b) => a.index - b.index);
    skipped = skipped.filter((i) => i !== collectIndex);
    revisit.delete(collectIndex);
    saveState();
    renderTable();
    log(`Saved query ${slots.length}: ${label}`);
    if (!rates.divine) refreshRates(league);
    return true;
}

// Numpad + / Numpad − while collecting 1 by 1: add the open item window with the mods as they
// are, or skip the slot, without touching the mouse. The keys of the number row do not count,
// and nothing happens while a text or number field has the focus, where + and − are typing.
function onHotkey(event) {
    if (!collecting || collectMode !== 'manual' || event.repeat) return;
    if (event.code !== 'NumpadAdd' && event.code !== 'NumpadSubtract') return;
    const target = event.target;
    if (target && target.closest && target.closest('input, textarea, select, [contenteditable="true"]')) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.code === 'NumpadSubtract') {
        skipSlot();
        return;
    }
    const dialog = document.querySelector(MARKED_WINDOW);
    const link = dialog && itemLink(dialog);
    if (!link || dialog.getAttribute('data-nbp-slot') !== String(collectIndex)) return;
    if (!saveSlot(dialog, link)) return;
    closeAndAwait();
    setTimeout(advanceCollect, 400);
}

function restorableSlots() {
    const buttons = slotButtons();
    return skipped.filter((index) => {
        if (!buttons[index] || slots.some((s) => s.index === index) || cats[index] === 'trinket') return false;
        const cat = cats[index] || preCategory(buttons[index]);
        return !cat || filter[cat];
    });
}

let starting = false; // while the blocks are being unfolded, a second click must not start a second run

async function startCollect(mode = 'manual') {
    if (starting || collecting || running) return;
    const extraKeys = EXTRAS.filter(extraPresent).map((e) => e.key);
    if (!['gear', 'tree', 'flasks', ...extraKeys].some((key) => filter[key])) {
        log(filter.gems ? 'Gems need no collecting. Press GET PRICES.' : 'Tick at least one category first.', 'warn');
        return;
    }
    // The items of a Guardian or Mercenary are only on the page while its block is unfolded.
    starting = true;
    try {
        for (const extra of EXTRAS) {
            if (filter[extra.key] && blockOf(extra)) await openBlock(extra);
        }
    } finally {
        starting = false;
    }
    const total = countButtons();
    if (!total) {
        log('No item slots found on this page.', 'error');
        foldOpenedBlocks();
        return;
    }
    revisit = new Set();
    if (nextUnhandled() < 0) {
        // Nothing left to open. Skipped or removed slots can be gone through again: COLLECT ALL asks first,
        // 1 BY 1 just does it. They stay skipped until they are added.
        const back = restorableSlots();
        const many = back.length > 1;
        const ask = mode === 'all';
        if (back.length && (!ask || confirm(`${back.length} slot${many ? 's were' : ' was'} skipped or removed. Add ${many ? 'them' : 'it'} with the default mods too?`))) {
            revisit = new Set(back);
        } else {
            // Nothing to add at all: say so. A "no" to the question needs no message.
            if (!back.length) log('All slots of the ticked categories added. Tick another category or press CLEAR to start over.', 'warn');
            foldOpenedBlocks();
            return;
        }
    }
    const done = slots.length + skipped.length - revisit.size;
    collecting = true;
    collectMode = mode;
    collectIndex = -1;
    setStatus('COLLECTING', '#10b981', '#fff');
    syncButtons();
    renderTable();
    if (mode === 'all') {
        log(`Collecting every open slot with default mods${done ? ` (${done} of ${total} already done)` : ''}...`);
    } else {
        log(done
            ? `Continuing with the open slots (${done} of ${total} done).`
            : 'Collecting: pick the mods, then click "Add to list" or "Skip". Hotkeys: Numpad + / Numpad -');
    }
    nextSlot();
}

function skipSlot() {
    if (!collecting || collectIndex < 0) return;
    revisit.delete(collectIndex);
    // Skipping an edit abandons it and keeps the slot's existing query, it is not a fresh skip.
    if (!slots.some((s) => s.index === collectIndex) && !skipped.includes(collectIndex)) skipped.push(collectIndex);
    saveState();
    closeAndAwait();
    setTimeout(advanceCollect, 300);
}

// ninja may reuse the same dialog DOM node for the next item instead of creating a fresh one
// (seen when closing and reopening in quick succession, e.g. repeated edits). Its old
// data-nbp-* tracking would then wrongly look like it still belongs to the previous slot, so
// onLinkClick's check fails, our own preventDefault never runs, and ninja's link opens the
// real trade site untouched - burning real rate-limit budget outside our own tracking.
function forgetTrackedDialog() {
    const dialog = document.querySelector(MARKED_WINDOW);
    if (!dialog) return;
    dialog.removeAttribute('data-nbp-slot');
    dialog.removeAttribute('data-nbp-user');
    delete dialog.dataset.nbpChecked;
}

// Always continues with the lowest slot that is not done yet, so slots the user
// already handled by hand are never opened a second time.
function nextSlot() {
    if (!collecting) return;
    const index = nextUnhandled();
    if (index < 0) return finishCollect();
    collectIndex = index;
    awaitingDialog = true;
    awaitingSince = Date.now();
    openedByUser = false;
    forgetTrackedDialog();
    const button = slotButtons()[index];
    if (!button) {
        // e.g. the user folded a block while collecting
        log(`Slot ${index + 1} is not on the page any more, stopping.`, 'warn');
        return finishCollect(true);
    }
    button.click();
}

// After saving or skipping: an edit (re-picking one already-collected slot) is done right
// away, a normal collect run keeps going through the rest of the slots.
function advanceCollect() {
    if (collectMode === 'edit') { finishCollect(true); return; }
    nextSlot();
}

// Re-opens one already-collected slot's item window so its mods can be picked again;
// saving overwrites the slot, GET PRICES then only re-prices this one (see saveSlot/skip-fresh).
async function editSlot(slot) {
    if (collecting || running || starting) return;
    // An item of a Guardian or Mercenary is only on the page while its block is unfolded.
    const extra = extraOfIndex(slot.index);
    if (extra && !slotButtons()[slot.index]) {
        starting = true;
        try {
            await openBlock(extra);
        } finally {
            starting = false;
        }
    }
    if (!slotButtons()[slot.index]) {
        log(`Could not find the slot of ${slot.label} on the page.`, 'error');
        foldOpenedBlocks();
        return;
    }
    collecting = true;
    collectMode = 'edit';
    collectIndex = slot.index;
    awaitingDialog = true;
    awaitingSince = Date.now();
    openedByUser = false;
    setStatus('COLLECTING', '#10b981', '#fff');
    syncButtons();
    renderTable();
    log(`Editing: ${slot.label}. Pick the mods, then click "Add to list" or "Skip".`);
    forgetTrackedDialog();
    slotButtons()[slot.index].click();
}

// `silent` is for CLEAR, which prints its own message.
function finishCollect(silent = false) {
    if (!collecting) return;
    collecting = false;
    revisit = new Set();
    collectMode = null;
    awaitingDialog = false;
    closeModal();
    setTimeout(foldOpenedBlocks, 400); // after the window is closed; folds only what this script unfolded
    ensureOverlayBar();
    setStatus('IDLE');
    syncButtons();
    renderTable(); // the table was last drawn mid-collect: redraw it so rows stop looking/being disabled
    if (!silent) log(`Collected ${slots.length} queries. Press GET PRICES to run them.`);
}

// ── the league of the page ──────────────────────────────────────────
// The build page shows it in its header ("Allflame League"). That is the league prices and
// rates are looked up in, whether or not any item was collected. The name is checked against
// poe.ninja's own league list to get its exact spelling.
let leagueIds = null;
const leagueCache = { path: '', league: null };

async function pageLeague() {
    if (leagueCache.path === location.pathname && leagueCache.league) return leagueCache.league;
    const node = [...document.querySelectorAll('*')].find((e) => e.children.length === 0
        && /^.{1,40}\sLeague$/i.test(e.textContent.trim()) && !e.closest('#nbp-panel'));
    if (!node) return null;
    const name = node.textContent.trim().replace(/\s+League$/i, '');
    let league = name;
    try {
        if (!leagueIds) {
            const res = await fetch(LEAGUES_URL);
            leagueIds = (await res.json()).map((l) => l.id);
        }
        league = leagueIds.find((id) => id.toLowerCase() === name.toLowerCase()) || name;
    } catch (e) {
        // the name from the page has to do
    }
    leagueCache.path = location.pathname;
    leagueCache.league = league;
    return league;
}

// The header may not be drawn yet when the page has just opened, so try a few times.
async function loadRatesForPage(retries = 6) {
    const league = await pageLeague();
    if (league) return refreshRates(league);
    if (retries > 0) setTimeout(() => loadRatesForPage(retries - 1), 1500);
    return false;
}

// ── currency rates (poe.ninja economy) ──────────────────────────────
// poe.ninja's currency rows use the same short codes as the trade site's listings
// (chaos, divine, mirror, ...), so no mapping table is needed.
async function refreshRates(league) {
    const saved = readJson(ratesKey(league));
    if (saved && Date.now() - saved.at < RATES_MAX_AGE_MS) {
        rates = saved.rates;
        ratesAt = saved.at;
        renderRateLine();
        return true;
    }
    try {
        const res = await fetch(`${RATES_URL}?league=${encodeURIComponent(league)}&type=Currency`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const payload = await res.json();
        const raw = {};
        for (const row of payload.lines || []) {
            if (row.id && row.primaryValue > 0) raw[String(row.id).toLowerCase()] = row.primaryValue;
        }
        // PoE 1 values are given in chaos already; PoE 2 values are in divine, so they are divided by the
        // exalted value to get everything into the small unit.
        const base = GAME === 'poe2' ? raw.exalted : 1;
        if (!(base > 0)) throw new Error(`no ${CFG.unit} rate in the answer`);
        const table = { [CFG.unit]: 1 };
        for (const [id, value] of Object.entries(raw)) table[id] = value / base;
        if (!(table.divine > 0)) throw new Error('no divine rate in the answer');
        rates = table;
        ratesAt = Date.now();
        GM_setValue(ratesKey(league), JSON.stringify({ at: ratesAt, rates }));
        renderRateLine();
        log(`Rates loaded: 1 div = ${Math.round(table.divine)} ${CFG.unit}.`);
        return true;
    } catch (e) {
        if (saved) {
            rates = saved.rates;
            ratesAt = saved.at;
            renderRateLine();
            log(`Could not refresh rates (${e.message}), using older ones.`, 'warn');
            return true;
        }
        log(`Could not load currency rates: ${e.message}`, 'error');
        return false;
    }
}

// ── trade requests: spacing and rate-limit budget ───────────────────
// Logic follows the Trend Catcher's demand.py: read the limit headers, keep our own
// send history per endpoint, wait until every window has room, and back off on 429.
const budget = {};     // bucket -> { windows, blockedUntil, sent }
const limitsLogged = new Set(); // buckets whose limit headers were already logged in this run
let lastSentAt = 0;

const bucketOf = (url) => (url.includes('/search/') ? 'search' : 'fetch');
const budgetOf = (bucket) => (budget[bucket] ||= { windows: [], blockedUntil: 0, sent: [] });

// Pairs "max:period:penalty" with "used:period:restricted" by period, not by position.
function parseRateRules(limits, state) {
    const triples = (text) => (text || '').split(',')
        .map((chunk) => chunk.split(':').map(Number))
        .filter((p) => p.length >= 3 && p.every((n) => Number.isFinite(n)));
    const caps = new Map(triples(limits).map(([max, period]) => [period, max]));
    return triples(state)
        .filter(([, period]) => caps.get(period) > 0)
        .map(([used, period, restricted]) => ({ used, cap: caps.get(period), period, restricted }));
}

function noteResponse(url, res) {
    const entry = budgetOf(bucketOf(url));
    const now = Date.now();
    // A restriction is kept as the moment it ends, not as the seconds the server named: those seconds are only
    // true at the time of the answer, and waiting for them again and again would never end.
    const windows = [
        ...parseRateRules(res.headers['x-rate-limit-ip'], res.headers['x-rate-limit-ip-state']),
        ...parseRateRules(res.headers['x-rate-limit-account'], res.headers['x-rate-limit-account-state']),
    ].map((w) => ({ ...w, restrictedUntil: w.restricted > 0 ? now + w.restricted * 1000 : 0 }));
    if (windows.length) entry.windows = windows;
    // Which windows exist and how full the server counts them is only visible in these headers, so they go to
    // the log: once per run and request kind (the first answer), and with every 429.
    const shown = ['retry-after', 'x-rate-limit-ip', 'x-rate-limit-ip-state', 'x-rate-limit-account', 'x-rate-limit-account-state']
        .filter((name) => res.headers[name]).map((name) => `${name}=${res.headers[name]}`).join(' ') || 'no limit headers';
    if (res.status === 429) {
        log(`Rate limit answer (${bucketOf(url)}): ${shown}`, 'warn');
    } else if (!limitsLogged.has(bucketOf(url))) {
        limitsLogged.add(bucketOf(url));
        log(`Limits (${bucketOf(url)}): ${shown}`);
    }
    // The server's `used` count also covers requests we didn't send ourselves (the Trend Catcher on the same
    // IP, another tab, a search on the trade site). Those go into our history too, so budgetWait sees them -
    // but only into the window where the server really counts them. Going from the shortest window to the
    // longest: what the server counts in a window beyond our own sends and the fills already made for shorter
    // windows is new, and happened somewhere in that window but not in the next shorter one (else that one
    // would count it). It is placed right at the edge of that shorter window: as old as possible for the
    // longer window to count it, so it also leaves the shorter windows at once. Placing every gap "now"
    // would make all shorter windows look full as well, and the run would wait for nothing.
    const byPeriod = [...windows].sort((a, b) => a.period - b.period);
    const fills = []; // measured against the history as it is now, added only afterwards
    let filled = 0;
    for (const w of byPeriod) {
        const own = entry.sent.filter((t) => now - t < w.period * 1000).length;
        const need = w.used - own - filled;
        if (need <= 0) continue;
        const shorter = byPeriod.filter((x) => x.period < w.period).map((x) => x.period);
        fills.push(...Array(need).fill(now - Math.max(0, ...shorter) * 1000));
        filled += need;
    }
    entry.sent.push(...fills);
    if (res.status === 429) {
        const retry = Number(res.headers['retry-after']);
        entry.blockedUntil = Date.now() + (Number.isFinite(retry) ? retry : 60) * 1000;
    }
}

// Seconds to wait until our own oldest send in the window ages out.
function windowWait(recent, threshold, period, now) {
    if (recent.length < threshold) return 0;
    const index = Math.min(Math.max(0, recent.length - threshold), recent.length - 1);
    return Math.max(0, (recent[index] + period * 1000 - now) / 1000);
}

// Returns { wait, long, reason } in seconds; `long` covers the 6h window and `reason` names
// the window that causes the longest wait, e.g. "search: 7 of 8 in 10s".
function budgetWait(bucket) {
    const entry = budgetOf(bucket);
    const now = Date.now();
    let wait = Math.max(0, (entry.blockedUntil - now) / 1000);
    let long = 0;
    let reason = wait > 0 ? `${bucket}: blocked after a 429` : '';
    let worst = wait;
    const consider = (seconds, text) => {
        if (seconds > worst) {
            worst = seconds;
            reason = text;
        }
    };
    for (const w of entry.windows) {
        if (w.restrictedUntil > now) {
            const left = (w.restrictedUntil - now) / 1000;
            wait = Math.max(wait, left);
            consider(left, `${bucket}: the server restricts the ${w.period}s window`);
            continue;
        }
        const recent = entry.sent.filter((t) => now - t < w.period * 1000).sort((a, b) => a - b);
        // A user-triggered run may use the window up to its edge, never past it.
        const need = windowWait(recent, w.cap - 1, w.period, now);
        if (w.period >= LONG_WINDOW_S) long = Math.max(long, need);
        else wait = Math.max(wait, need);
        consider(need, `${bucket}: ${recent.length} of ${w.cap} in ${w.period}s`);
    }
    return { wait, long, reason };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function gmRequest(options) {
    return new Promise((resolve, reject) => {
        GM_xmlhttpRequest({
            ...options,
            timeout: 20000,
            onload: (res) => {
                const headers = {};
                for (const line of (res.responseHeaders || '').split(/\r?\n/)) {
                    const at = line.indexOf(':');
                    if (at > 0) headers[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim();
                }
                resolve({ status: res.status, headers, text: res.responseText });
            },
            onerror: () => reject(new Error('network error')),
            ontimeout: () => reject(new Error('timeout')),
        });
    });
}

// One trade request: waits for the budget, keeps the minimum gap, records the answer.
async function tradeRequest(options) {
    const bucket = bucketOf(options.url);
    for (;;) {
        const { wait, long, reason } = budgetWait(bucket);
        const delay = Math.max(wait, long);
        if (delay > MAX_WAIT_S || long > 0) {
            throw new Error(`rate limit reached, try again in ${Math.round(delay)}s`);
        }
        const gap = Math.max(0, lastSentAt + MIN_GAP_MS - Date.now());
        const pause = Math.max(delay * 1000, gap);
        if (pause <= 0) break;
        if (delay > 0) log(`Trade budget low (${reason}), waiting ${Math.ceil(delay)}s.`, 'warn');
        await sleep(pause);
        if (stopRequested) throw new Error('stopped');
    }
    lastSentAt = Date.now();
    budgetOf(bucket).sent.push(lastSentAt);
    const res = await gmRequest(options);
    noteResponse(options.url, res);
    return res;
}

function errorText(res) {
    try {
        const body = JSON.parse(res.text);
        return (body.error && body.error.message) || `HTTP ${res.status}`;
    } catch (e) {
        return `HTTP ${res.status}`;
    }
}

// ── pricing ─────────────────────────────────────────────────────────
function listingChaos(entry) {
    const price = (entry && entry.listing && entry.listing.price) || {};
    const rate = rates[String(price.currency || '').toLowerCase()];
    if (!(price.amount > 0) || !(rate > 0)) return null;
    return price.amount * rate;
}

// Median of the cheapest PRICE_SAMPLE prices, so a single price fixer cannot drag the total down.
// `lowest` is the single cheapest listing, the absolute floor.
function cheapestMedian(values) {
    const usable = values.filter((v) => v != null && v > 0).sort((a, b) => a - b).slice(0, PRICE_SAMPLE);
    if (!usable.length) return { median: null, lowest: null, used: 0 };
    const mid = Math.floor(usable.length / 2);
    const median = usable.length % 2 ? usable[mid] : (usable[mid - 1] + usable[mid]) / 2;
    return { median, lowest: usable[0], used: usable.length };
}

// Takes a stat out of the saved query of a slot. Returns whether it was in there.
function dropStat(slot, id) {
    const groups = (slot.query.query && slot.query.query.stats) || [];
    let removed = false;
    for (const group of groups) {
        const kept = (group.filters || []).filter((f) => f.id !== id);
        if (kept.length !== (group.filters || []).length) removed = true;
        group.filters = kept;
    }
    slot.query.query.stats = groups.filter((group) => group.filters.length);
    return removed;
}

// ninja sometimes puts a stat into its search that the trade site does not know (PoE 2: the pseudo stat for
// rarity). The trade site then refuses the whole search and names the stat. Such a stat is removed from the
// saved query for good and the search is sent again, so this costs one extra request only once.
async function searchSlot(slot) {
    for (let attempt = 0; attempt < 4; attempt++) {
        const search = await tradeRequest({
            method: 'POST',
            url: `${TRADE_API}${CFG.searchPath(slot.league)}`,
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            data: JSON.stringify({ query: slot.query.query, sort: slot.query.sort || { price: 'asc' } }),
        });
        if (search.status === 200) return { search };
        const message = errorText(search);
        const unknown = /Unknown stat provided: (\S+)/.exec(message);
        if (!unknown || !dropStat(slot, unknown[1])) return { error: message };
        saveState();
        log(`${slot.label}: removed the unknown stat ${unknown[1]}`, 'warn');
    }
    return { error: 'the search kept containing unknown stats' };
}

async function priceSlot(slot) {
    const { search, error } = await searchSlot(slot);
    if (error) return { error };
    const found = JSON.parse(search.text);
    const ids = (found.result || []).slice(0, PRICE_SAMPLE);
    if (!ids.length) {
        // No fetch call follows, so the next item's search would otherwise land MIN_GAP_MS after
        // this one instead of the usual 2x (search+fetch both spaced by it) - pace it the same on
        // purpose, rather than let the account's tight window force the wait instead.
        await sleep(MIN_GAP_MS);
        return { median: null, lowest: null, used: 0, total: found.total || 0 };
    }

    const fetched = await tradeRequest({
        method: 'GET',
        url: `${TRADE_API}/fetch/${ids.join(',')}${CFG.fetchQuery(found.id)}`,
        headers: { Accept: 'application/json' },
    });
    if (fetched.status !== 200) return { error: errorText(fetched) };
    const entries = JSON.parse(fetched.text).result || [];
    return { ...cheapestMedian(entries.map(listingChaos)), total: found.total || ids.length };
}

// Every gem of the build is listed in the "Skills" section of the page: name (also the
// alternate-quality name, e.g. "Scorching Ray of Immolation"), level and quality. Gems that
// an item only grants through a mod are marked "(item provided)" and have no icon; they
// are not real gems and are left out. Whether a gem is corrupted is not in that list, only
// in its hover tooltip, so every row is hovered once (simulated) and the tooltip read.
const GEM_LEVEL = /^\d+( \/ \d+)?$/;

function gemRows() {
    return [...document.querySelectorAll('span')]
        .filter((s) => s.children.length === 0 && GEM_LEVEL.test(s.textContent.trim()))
        .map((s) => s.parentElement && s.parentElement.parentElement)
        .filter((row) => row && row.children.length === 3 && row.querySelector('img')
            && !/item provided/i.test(row.textContent) && !row.closest(`#nbp-panel, ${ITEM_WINDOW}`)
            // the skills a Mercenary comes with are part of it and need no buying
            && !inBlock(row));
}

// Only events on the page's elements; the real mouse pointer and the scroll position are not touched.
// No `view` option: inside Tampermonkey's sandbox `window` is a proxy that MouseEvent rejects.
const fireMouse = (node, types) => types.forEach((type) => node.dispatchEvent(
    new MouseEvent(type, { bubbles: true, cancelable: true })));

// The level and quality in the Skills list include bonuses from other items (global modifiers) and from the
// socket colour. The tooltip splits them up: "21 Levels from Gem", "+7 Levels from Global Modifiers",
// "20% Quality from Gem", "+10% Quality from Socket Colour". Only the gem's own level and quality count for
// its price. Without such lines there are no bonuses and "Level:" / "Quality:" are the gem's own values.
// A value that is not in the text is null.
function gemOwnState(text) {
    const number = (pattern) => {
        const match = pattern.exec(text);
        return match ? Number(match[1]) : null;
    };
    let level = number(/(\d+)\s+Levels?\s+from\s+Gem/i);
    if (level === null) level = number(/\bLevel:\s*(\d+)/i);
    let quality = number(/(\d+)%\s*Quality\s+from\s+Gem/i);
    if (quality === null) {
        // Quality only from bonuses (e.g. the socket colour): take those lines off the total.
        quality = number(/\bQuality:\s*(\d+)/i);
        if (quality !== null) for (const bonus of text.matchAll(/\+(\d+)%\s*Quality\s+from\s/gi)) quality -= Number(bonus[1]);
    }
    return { level, quality: quality === null ? null : Math.max(0, quality) };
}

// { corrupted, level, quality } read from the gem's tooltip, or null when no tooltip showed up
async function gemTooltip(row, name, tries = 10) {
    fireMouse(row, ['pointerover', 'mouseover', 'mouseenter', 'pointerenter', 'mousemove']);
    let info = null;
    for (let i = 0; i < tries && info === null; i++) {
        await sleep(80);
        const tip = [...document.querySelectorAll('div')]
            // Size limits only keep the search away from big page containers. A Vaal gem's tooltip holds two
            // skill descriptions and is close to 900 characters; the smallest match wins anyway.
            .filter((d) => d !== row && !row.contains(d) && !d.contains(row) && d.children.length < 150
                && d.textContent.length < 4000 && /Level:\s*\d+/.test(d.textContent) && d.textContent.includes(name))
            .sort((a, b) => a.textContent.length - b.textContent.length)[0];
        if (tip) {
            info = {
                corrupted: tip.innerText.split('\n').some((line) => line.trim() === 'Corrupted'),
                ...gemOwnState(tip.innerText),
            };
        }
    }
    fireMouse(row, ['mouseout', 'mouseleave', 'pointerout', 'pointerleave']);
    await sleep(60);
    return info;
}

// PoE 2: every gem of the build is in the "Skills" section as an image whose alt text is its name. Only the
// lineage support gems are worth pricing; they are picked out once ninja's list of them is loaded.
let skillNames = [];

function skillsRoot() {
    const head = [...document.querySelectorAll('*')].find((e) => e.children.length === 0
        && e.textContent.trim() === 'Skills' && !e.closest('#nbp-panel'));
    let node = head;
    for (let i = 0; node && i < 8; i++, node = node.parentElement) {
        if (node.tagName === 'SECTION') return node;
    }
    return head && head.parentElement;
}

function readSkillNames() {
    const root = skillsRoot();
    skillNames = root ? [...root.querySelectorAll('img[alt]')].map((img) => img.alt.trim()).filter(Boolean) : [];
    if (!skillNames.length) log('No gems found in the Skills list of this page.', 'warn');
}

async function priceLineageSupports(league) {
    if (!skillNames.length) return;
    let payload;
    try {
        const res = await fetch(`${RATES_URL}?league=${encodeURIComponent(league)}&type=LineageSupportGems`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        payload = await res.json();
    } catch (e) {
        log(`Could not load gem prices: ${e.message}`, 'error');
        return;
    }
    // ninja gives values in divine; rates.divine is how many small units (exalted) one divine is worth
    const valueById = new Map((payload.lines || []).map((line) => [line.id, line.primaryValue]));
    const unitsByName = new Map();
    for (const item of payload.items || []) {
        const value = valueById.get(item.id);
        if (value > 0) unitsByName.set(item.name, value * rates.divine);
    }
    gems = skillNames.filter((name) => unitsByName.has(name)).map((name) => ({
        name, level: 0, quality: 0, corrupted: false,
        result: { chaos: unitsByName.get(name), count: null, name, exact: true, at: Date.now() },
    }));
    saveState();
    renderTable();
    log(gems.length
        ? `Lineage supports priced: ${gems.length}, ${fmtPrice(gemsSum())} in total.`
        : 'No lineage support gems found in the Skills list.');
}

async function readGems() {
    if (GAME === 'poe2') return readSkillNames();
    const rows = gemRows();
    if (!rows.length) {
        log('No gems found in the Skills list of this page.', 'warn');
        return;
    }
    log(`Reading ${rows.length} gems from the Skills list...`);
    const found = [];
    const guessed = [];
    for (const row of rows) {
        if (stopRequested) return;
        // ninja adds notes in brackets to some rows, e.g. "Cast when Damage Taken Support (trigger)".
        const name = row.children[1].textContent.replace(/\s*\([^)]*\)\s*$/, '').trim();
        // The numbers of the list include bonuses; the tooltip tells the gem's own level and quality (see gemOwnState).
        let [level, quality = 0] = row.children[2].textContent.trim().split('/').map(Number);
        let info = await gemTooltip(row, name);
        if (!info) info = await gemTooltip(row, name, 30); // one more try, waiting longer
        let corrupted;
        if (info) {
            corrupted = info.corrupted;
            if (info.level !== null) level = info.level;
            if (info.quality !== null) quality = info.quality;
        } else {
            // Still no tooltip: only gems above the normal maximum are certainly corrupted.
            corrupted = level > 20 || quality > 20;
            guessed.push(`${name} ${level}/${quality}`);
            console.warn('[ninja-build-pricer] no tooltip found for the gem row:', row.textContent.trim());
        }
        found.push({ name, level, quality, corrupted, result: null });
    }
    gems = found;
    saveState();
    renderTable();
    if (guessed.length) {
        log(`${guessed.length} gem${guessed.length > 1 ? 's' : ''} showed no tooltip, corrupted state guessed: ${guessed.join(', ')}`, 'warn');
    }
}

// One call returns every gem poe.ninja tracks. A gem is matched exactly when ninja has a row
// with that name, level, quality and corrupted flag; otherwise the closest state is used
// (level counts most, then quality; corrupted only as a last resort).
function matchGem(gem, rows) {
    let best = null;
    let bestScore = Infinity;
    for (const row of rows) {
        const score = Math.abs((row.gemLevel || 0) - gem.level) * 10
            + Math.abs((row.gemQuality || 0) - gem.quality)
            + (!!row.corrupted !== gem.corrupted ? 1000 : 0);
        if (score < bestScore || (score === bestScore && row.listingCount > best.listingCount)) {
            best = row;
            bestScore = score;
        }
    }
    if (!best) return { error: 'not on poe.ninja' };
    return { chaos: best.chaosValue, count: best.listingCount, name: best.name, exact: bestScore === 0, at: Date.now() };
}

async function priceGems(league) {
    if (GAME === 'poe2') return priceLineageSupports(league);
    if (!gems.length) return;
    let lines;
    try {
        const res = await fetch(`${GEMS_URL}?league=${encodeURIComponent(league)}&type=SkillGem`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        lines = (await res.json()).lines || [];
    } catch (e) {
        log(`Could not load gem prices: ${e.message}`, 'error');
        return;
    }
    const byName = new Map();
    for (const row of lines) {
        if (!(row.chaosValue > 0)) continue;
        if (!byName.has(row.name)) byName.set(row.name, []);
        byName.get(row.name).push(row);
    }
    for (const gem of gems) gem.result = matchGem(gem, byName.get(gem.name) || []);
    saveState();
    renderTable();
    log(`Gems priced: ${gems.filter((g) => g.result && g.result.chaos).length} of ${gems.length} found on poe.ninja, ${fmtPrice(gemsSum())} in total.`);
}

async function runAll() {
    if (running || collecting) return;
    // ticked categories and ticked entries only, category by category in the order of the panel
    const items = slots.filter((s) => filter[slotCategory(s)] && slotOn(s))
        .sort((a, b) => ((COLLECT_ORDER[slotCategory(a)] ?? 0) - (COLLECT_ORDER[slotCategory(b)] ?? 0)) || a.index - b.index);
    if (!items.length && !filter.gems) {
        log(slots.length ? 'Nothing to price: no ticked item in the list.' : 'Nothing to price. Collect queries first.', 'warn');
        return;
    }
    const league = (await pageLeague()) || (slots[0] && slots[0].league);
    if (!league) { log('Could not find the league of this page.', 'error'); return; }
    if (!(await refreshRates(league))) return;
    running = true;
    stopRequested = false;
    limitsLogged.clear();
    setStatus('RUNNING', '#3b82f6', '#fff');
    syncButtons();
    renderTable();
    log(`Pricing ${[items.length ? `${items.length} items (about ${items.length * 2} requests)` : '', filter.gems ? (GAME === 'poe2' ? 'the lineage supports' : 'the gems') : ''].filter(Boolean).join(' and ')}.`);
    try {
        if (filter.gems) {
            await readGems();
            await priceGems(league);
        }
        for (const slot of items) {
            if (stopRequested) break;
            if (slot.result && !slot.result.error && slot.result.at && Date.now() - slot.result.at < RESULT_MAX_AGE_MS) {
                log(`${slot.label}: skipped (priced ${Math.round((Date.now() - slot.result.at) / 60000)} min ago)`);
                continue;
            }
            try {
                slot.result = await priceSlot(slot);
                slot.result.at = Date.now();
                const r = slot.result;
                log(`${slot.label}: ${r.error ? `the trade site answered with an error: ${r.error}` : (r.median == null ? 'no results' : `${fmtPrice(r.median)} (lowest ${fmtPrice(r.lowest)})`)}`,
                    r.error ? 'error' : 'info');
            } catch (e) {
                if (e.message === 'stopped') break;
                slot.result = { error: e.message };
                log(`${slot.label}: ${e.message}`, 'error');
                if (e.message.startsWith('rate limit')) break;
            }
            saveState();
            renderTable();
        }
    } catch (e) {
        log(`Run failed: ${e.message}`, 'error');
        console.error('[ninja-build-pricer]', e);
    } finally {
        running = false;
        setStatus('IDLE');
        syncButtons();
        renderTable();
        log(stopRequested ? 'Stopped.' : 'Run finished.');
    }
}

// ── boot ────────────────────────────────────────────────────────────
function init() {
    filter = { ...filter, ...readJson('nbp:filter') };
    buildUi();
    loadState();
    renderTable();
    renderRateLine();
    syncButtons();
    loadRatesForPage();
    document.addEventListener('click', onSlotButtonClick, true);
    document.addEventListener('click', onLinkClick, true);
    document.addEventListener('keydown', onHotkey, true);
    setInterval(ensureOverlayBar, 300);

    // ninja is a single page app: reload the saved queries when the build changes.
    let lastPath = location.pathname;
    setInterval(() => {
        if (location.pathname === lastPath) return;
        lastPath = location.pathname;
        if (running || collecting) return;
        loadState();
        renderTable();
        renderRateLine();
        loadRatesForPage();
    }, 1000);
    log('Ready.');
}

init();
})();
