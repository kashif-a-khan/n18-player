/*!
 * Network18 Outstream Player (config-driven)
 *
 * One script for every Network18 property. All settings come from the Player CMS,
 * which serves the live (published) config at https://<cms-host>/config.json:
 *
 *   script tag:  async src="https://<cms-host>/player/n18-outstream.js"
 *                data-config="https://<cms-host>/config.json"
 *   (no closing-script-tag text in this file, so it can also be pasted inline)
 *
 * Alternatives: set window.N18_PLAYER_CONFIG = { ...config object... } or
 * window.N18_PLAYER_CONFIG_URL = "https://..." before loading the script.
 *
 * Testing helpers (URL parameters):
 *   ?n18_debug=1            log every step to the console
 *   ?n18_device=mobile      force the mobile (or desktop) settings
 *   ?n18_site=<site id>     force a site's settings (even if switched off)
 *   ?n18_hb=0               switch header bidding (Prebid) off for this page view
 *
 * Header bidding: when a device has Prebid on, the player asks the configured bidders
 * for a video bid before the first GAM tag of each ad break, then sends the winning
 * bid to GAM as hb_* key-values in cust_params. GAM line items targeted on hb_pb
 * serve a VAST redirect to the Prebid Cache (hb_uuid / hb_cache_id), so bids compete
 * with direct and AdX demand inside GAM.
 */
(function () {
  "use strict";
  if (window.__N18_OUTSTREAM_LOADED__) return;
  window.__N18_OUTSTREAM_LOADED__ = true;

  const doc = document;
  const SCRIPT_EL = doc.currentScript;
  const qs = location.search;
  const DEBUG = /[?&]n18_debug=1/.test(qs) || window.__N18_DEBUG__ === true;
  const log = (...a) => { if (DEBUG) console.log("[N18 Player]", ...a); };
  const warn = (...a) => console.warn("[N18 Player]", ...a);

  const forcedDevice = (qs.match(/[?&]n18_device=(mobile|desktop)/) || [])[1];
  const isMobile = forcedDevice ? forcedDevice === "mobile" : /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent);
  const DEVICE = isMobile ? "mobile" : "desktop";

  // ------------------------------------------------------------------ defaults
  function deviceDefaults(device) {
    const m = device === "mobile";
    return {
      enabled: true,
      position: { selectors: [], placement: "after", fallbackParagraph: 0 },   // legacy configs only; normally the embed slot decides
      width: m ? 370 : 670,
      height: m ? 208 : 377,
      sticky: { enabled: false, vertical: m ? "top" : "bottom", horizontal: m ? "center" : "right", offsetX: 12, offsetY: m ? 50 : 12, scale: m ? 1 : 0.5 },
      thumbnail: "",
      band: {
        type: "none",               // "none" | "lband" (left + bottom) | "jband" (right + bottom) | "aston"
        demoCreatives: true,
        alwaysOn: false,            // true: stays on after it first shows (no duration / repeats)
        refreshEveryS: 0,           // always-on band: fetch new creatives every N s of play while it is showing (0 = never; at least 30)
        startAfterS: 8,
        durationS: 15,
        repeatEveryS: 60,           // 0 = show once
        maxRepeats: null,           // null = unlimited, 0 = no repeats
        // L / J band: mode "split" = side + bottom creatives; "single" = one creative the size of the player, behind the shrunk video
        lband: { scale: 0.785, mode: "split", sideAdUnit: "", sideSize: m ? [80, 208] : [144, 377], bottomAdUnit: "", bottomSize: m ? [290, 45] : [526, 81],
                 // fullDesign: the creative's real size - requested from GAM and scaled onto the player;
                 // full1x1: also request 1x1, for creatives booked as 1x1 with "Allow creative size to differ"
                 fullAdUnit: "", fullDesign: [670, 376], full1x1: true,
                 fullDirectOnly: true,        // single creative: ignore programmatic fills (a normal display ad would sit behind the video)
                 fullscreenOnly: false,       // true: L / J band only while the player is full screen
                 astonWhenSmall: false },     // with fullscreenOnly: show the Aston band when the player is not full screen
        // size: the creative's real size (mWeb standard 360x50); it is scaled to the player's width
        // position: "below" = a strip just below the player (pushes the article down), "over" = over the bottom of the video
        aston: { heightPct: m ? 25 : 20, adUnit: "", size: m ? [360, 50] : [512, 58], position: "below" }
      },
      preroll: { tags: [] },
      midroll: { enabled: false, firstAfterS: 60, repeatEveryS: 120, maxRepeats: null, tags: [] },
      postroll: { tags: [] },                         // played when an on-demand video ends (live streams never end)
      prebid: { enabled: false, timeoutMs: 1000, pre: true, mid: true, post: false, minDuration: 5, maxDuration: 30, bids: [] },
      controls: { fullscreen: true, pip: true, pipMode: "float" }   // pop-out button (only when sticky is off): "float" = the floating player, "browser" = picture-in-picture
    };
  }

  function isObj(v) { return v && typeof v === "object" && !Array.isArray(v); }
  function merge(base, over) {
    if (!isObj(base) || !isObj(over)) return over === undefined ? base : over;
    const out = Object.assign({}, base);
    Object.keys(over).forEach(k => {
      out[k] = isObj(base[k]) && isObj(over[k]) ? merge(base[k], over[k]) : (over[k] === undefined ? base[k] : over[k]);
    });
    return out;
  }
  const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
  const cleanList = a => (Array.isArray(a) ? a : []).map(x => String(x || "").trim()).filter(Boolean);

  // ------------------------------------------------------------------ config
  // Live config from the CMS. If the CMS can't be reached (outage, slow network), the last config
  // this browser loaded successfully is used instead, so the player keeps working.
  const CONFIG_TIMEOUT_MS = 5000;
  function getConfig() {
    if (isObj(window.N18_PLAYER_CONFIG)) return Promise.resolve(window.N18_PLAYER_CONFIG);
    const url = window.N18_PLAYER_CONFIG_URL || (SCRIPT_EL && SCRIPT_EL.getAttribute("data-config"));
    if (!url) return Promise.reject(new Error("no config URL - add data-config=\"...json\" to the script tag"));
    const cacheKey = "n18cfg:" + url;
    const readCache = () => { try { return JSON.parse(localStorage.getItem(cacheKey) || "null"); } catch (e) { return null; } };

    const ctrl = window.AbortController ? new AbortController() : null;
    const timer = setTimeout(() => { if (ctrl) ctrl.abort(); }, CONFIG_TIMEOUT_MS);
    return fetch(url, { credentials: "omit", cache: "no-cache", signal: ctrl ? ctrl.signal : undefined })   // always check for a newer copy (CDNs may tell browsers to keep it for days)
      .then(r => {
        if (!r.ok) throw new Error("config HTTP " + r.status + " (" + url + ")");
        return r.json();
      })
      .then(cfg => {
        clearTimeout(timer);
        if (!isObj(cfg) || !Array.isArray(cfg.sites)) throw new Error("config is not a player config");
        try { localStorage.setItem(cacheKey, JSON.stringify(cfg)); } catch (e) {}
        log("config v" + (cfg.rev || "?") + " loaded from " + url);
        return cfg;
      })
      .catch(err => {
        clearTimeout(timer);
        const cached = readCache();
        if (cached) { warn("CMS config unavailable (" + (err && err.message || err) + ") - using the last saved copy (v" + (cached.rev || "?") + ")"); return cached; }
        throw err;
      });
  }

  function findSite(cfg) {
    const host = location.hostname.toLowerCase().replace(/^www\./, "");
    const forced = (qs.match(/[?&]n18_site=([\w-]+)/) || [])[1];
    return (cfg.sites || []).find(s => {
      if (forced) return s.id === forced;
      if (s.enabled === false) return false;
      return cleanList(s.domains).some(d => {
        d = d.toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "");
        return d && (host === d || host.endsWith("." + d));
      });
    });
  }

  getConfig()
    .then(cfg => {
      const site = findSite(cfg);
      if (!site) { log("no site in the config matches " + location.hostname); return; }
      const C = merge(deviceDefaults(DEVICE), site[DEVICE] || {});
      if (!C.enabled) { log(site.name + ": player is switched off for " + DEVICE); return; }
      log("site:", site.name, "| device:", DEVICE, C);
      const run = () => { try { startPlayer(site, C); } catch (e) { warn("player failed to start", e); } };
      if (doc.readyState === "loading") doc.addEventListener("DOMContentLoaded", run, { once: true });
      else run();
    })
    .catch(e => warn("could not load player config:", e && e.message));

  // ==================================================================== PLAYER
  function startPlayer(site, C) {
    // ---- where and how big: set by the tech team in the embed code
    //   <div data-n18-player data-width="WIDTH" data-height="HEIGHT"></div>
    // optional: data-mobile-width / data-mobile-height (one template for both),
    //           data-title="..." (the video's headline from the page: the title in GA labels, live and content),
    //           data-device="desktop|mobile" (pages that contain one slot per device)
    const SLOT = (() => {
      const all = Array.from(doc.querySelectorAll("[data-n18-player]"));
      const mine = all.filter(el => !el.getAttribute("data-device") || el.getAttribute("data-device") === DEVICE);
      return mine.find(el => el.offsetParent !== null) || mine[0] || null;
    })();
    const sizeAttr = name => {
      if (!SLOT) return NaN;
      const v = SLOT.getAttribute(name);
      const n = parseInt(v, 10);
      if (v != null && !(n > 0)) warn(name + '="' + v + '" is not a number - replace the placeholder in the embed code');
      return n > 0 ? n : NaN;
    };
    const slotW = (isMobile && sizeAttr("data-mobile-width")) || sizeAttr("data-width");
    const slotH = (isMobile && sizeAttr("data-mobile-height")) || sizeAttr("data-height");
    // size: from the CMS when it is set to control the size (overrides the embed code), otherwise from the embed code
    const cmsSize = C.sizeFrom === "cms" && Array.isArray(C.playerSize) && num(C.playerSize[0], 0) > 0 && num(C.playerSize[1], 0) > 0 ? C.playerSize : null;
    const WIDTH = Math.max(200, cmsSize ? num(cmsSize[0], 0) : (slotW || num(C.width, isMobile ? 370 : 670)));
    const HEIGHT = Math.max(112, cmsSize ? num(cmsSize[1], 0) : (slotH || num(C.height, isMobile ? 208 : 377)));
    if (cmsSize) log("size from the CMS: " + WIDTH + "x" + HEIGHT + " (embed code numbers ignored)");
    const BTN_SIZE = isMobile ? 40 : 50;
    const BTN_LEFT_MARGIN = isMobile ? 5 : 0;

    // Video source: "live" plays the live feed (content videos are its backups); otherwise a random content video
    const LIVE_URL = site.contentMode === "live" ? String(site.liveUrl || "").trim() : "";
    const LIVE_MODE = !!LIVE_URL;

    // analytics settings (site level)
    const GA = Object.assign({ enabled: false, mode: "gtag", measurementId: "", prefix: "n18_", labelDesktop: "", labelMobile: "", progressStep: 5, progressMax: 120, progressStep2: 0, progressMax2: 14400, progressNaming: "param", watchEvery: 30 }, isObj(site.analytics) ? site.analytics : {});
    GA.events = isObj(GA.events) ? GA.events : {};
    const GA_ON = GA.enabled === true, GA_ID = String(GA.measurementId || "").trim();
    const GA_LABEL = String((DEVICE === "mobile" ? GA.labelMobile : GA.labelDesktop) || "").trim();   // event_label: separate for desktop and mobile web
    const GA_STEP = Math.max(1, Math.round(num(GA.progressStep, 5))), GA_MAX = Math.max(0, Math.round(num(GA.progressMax, 120)));
    // after GA_MAX: a slower step (0 = stop) up to GA_MAX2 (0 = no limit)
    const GA_STEP2 = Math.max(0, Math.round(num(GA.progressStep2, 30))), GA_MAX2 = Math.max(0, Math.round(num(GA.progressMax2, 14400)));
    const GA_ACTION = { play: "Play", pause: "Pause", resume: "Resume", progress: "Progress", watch: "Watch Time", complete: "Complete", exit: "Exit",
      adLoad: "Ad Load", adStart: "Ad Start", adSkip: "Ad Skip", adComplete: "Ad Complete", adError: "Ad Error" };
    const GA_WATCH = Math.max(0, Math.round(num(GA.watchEvery, 30)));   // video_watch every this many seconds of content play (0 = off)
    if (GA.events.adLoad === undefined) GA.events.adLoad = false;       // not in the standard event list
    const PLAYER_VERSION = String((window.N18_PLAYER_CONFIG && window.N18_PLAYER_CONFIG.player) || "");
    let gaReady = false, gaStarted = false, gaEnded = false, gaPaused = null, gaAdPause = false, gaLastT = null, gaWatched = 0, gaNext = GA_STEP;
    let gaReported = 0, gaExitSent = false, gaNextWatch = GA_WATCH;   // whole seconds already reported as watch_time; video_exit sent since the last play
    const CONTENT_VIDEOS = LIVE_MODE ? [LIVE_URL].concat(cleanList(site.contentVideos).filter(u => u !== LIVE_URL)) : cleanList(site.contentVideos);
    if (!CONTENT_VIDEOS.length) { warn(site.name + ": no content videos configured"); return; }
    const LIVE_BEHIND_S = 12;   // further than this behind the live edge (or paused) -> "Go live" button
    const LIVE_PROBE_MS = Math.max(5000, num(window.__N18_LIVE_PROBE_MS, 30000));   // while on a backup: how often to check the live feed

    const PREROLL_WATERFALL = cleanList(C.preroll && C.preroll.tags).slice(0, 3);
    const POSTROLL_WATERFALL = C.postroll && C.postroll.enabled === false ? [] : cleanList(C.postroll && C.postroll.tags).slice(0, 3);   // off = no postroll
    const CTRL = C.controls || {};
    const POP_FLOAT_CSS = CTRL.pipMode !== "browser" && !(C.sticky && C.sticky.enabled);   // pop-out = floating player: its button also works during ads
    const MID = C.midroll || {};
    const MIDROLL_WATERFALL = MID.enabled ? cleanList(MID.tags).slice(0, 3) : [];
    const MID_FIRST_MS = Math.max(1, num(MID.firstAfterS, 60)) * 1000;
    const MID_REPEAT_MS = Math.max(0, num(MID.repeatEveryS, 0)) * 1000;
    const MID_MAX_BREAKS = MID_REPEAT_MS > 0 ? (MID.maxRepeats === null || MID.maxRepeats === "" || MID.maxRepeats === undefined ? Infinity : 1 + Math.max(0, num(MID.maxRepeats, 0))) : 1;

    const B = C.band || {};
    const BAND_TYPE = ["lband", "jband", "aston"].includes(B.type) ? B.type : "none";
    const IS_LJ = BAND_TYPE === "lband" || BAND_TYPE === "jband";
    const JBAND = BAND_TYPE === "jband";            // mirror of the L-band: band on the right, video top-left
    const BAND_FIRST_MS = Math.max(0, num(B.startAfterS, 8)) * 1000;
    const BAND_DURATION_MS = Math.max(1, num(B.durationS, 15)) * 1000;
    const BAND_REPEAT_MS = Math.max(0, num(B.repeatEveryS, 60)) * 1000;
    const BAND_MAX_SHOWS = BAND_REPEAT_MS > 0 ? (B.maxRepeats === null || B.maxRepeats === "" || B.maxRepeats === undefined ? Infinity : 1 + Math.max(0, num(B.maxRepeats, 0))) : 1;
    const BAND_DEMO = B.demoCreatives !== false;
    const BAND_ALWAYS = B.alwaysOn === true;        // stays on after it first shows (steps aside only during ad breaks)
    const BAND_REFRESH_MS = BAND_ALWAYS && num(B.refreshEveryS, 0) > 0 ? Math.max(30, num(B.refreshEveryS, 0)) * 1000 : 0;   // GAM: no faster than every 30 s
    const BAND_RETRY_MS = 30000, BAND_ALWAYS_TRIES = 3;   // always-on band with no fill: try again, a few times
    const LB = B.lband || {};
    const LBAND_SCALE = Math.min(0.9, Math.max(0.5, num(LB.scale, 0.785)));
    const LB_MAIN_PCT = Math.round(LBAND_SCALE * 1000) / 10;
    const LB_BAND_PCT = Math.round((1 - LBAND_SCALE) * 1000) / 10;
    const LB_SINGLE = IS_LJ && LB.mode === "single";   // one L / J shaped creative instead of two
    const SIDE = JBAND ? "right" : "left", OTHER_SIDE = JBAND ? "left" : "right";
    const AS = B.aston || {};
    const ASTON_PCT = Math.min(40, Math.max(10, num(AS.heightPct, 20)));
    const LJ_FS_ONLY = IS_LJ && LB.fullscreenOnly === true;            // L / J band only while the player is full screen
    const ASTON_WHEN_SMALL = LJ_FS_ONLY && LB.astonWhenSmall === true;   // ...and the Aston band when it isn't
    const HAS_ASTON = BAND_TYPE === "aston" || ASTON_WHEN_SMALL;
    const ASTON_BELOW = HAS_ASTON && AS.position !== "over";            // default: a strip just below the player
    const BAND_TRANSITION_MS = 600;
    const EASE = "cubic-bezier(0.4, 0, 0.2, 1)";

    const ST = C.sticky || {};
    const STICKY = !!ST.enabled;
    const ST_V = ST.vertical === "top" ? "top" : "bottom";
    const ST_H = ["left", "right", "center"].includes(ST.horizontal) ? ST.horizontal : "right";
    const ST_X = num(ST.offsetX, 12), ST_Y = num(ST.offsetY, 12);
    const ST_SCALE = Math.min(1, Math.max(0.3, num(ST.scale, 0.5)));

    const PREROLL_PREFETCH_MARGIN = "400px 0px";
    const PREROLL_TIMEOUT_MS = 1800;
    const AD_LOAD_TIMEOUT_MS = 3000;
    const AD_START_TIMEOUT_MS = 5000;
    const LIVE_NET_RETRIES = 5;
    const DEFAULT_VIDEO_DURATION = 900;
    const AD_KEYWORDS = String(site.keywords || "");
    // Key Values from the CMS -> GAM cust_params (key=value&key2=v1,v2). Older configs may carry a ready string.
    const AD_CUST_PARAMS = Array.isArray(site.keyValues)
      ? site.keyValues
          .filter(r => r && String(r.key || "").trim())
          .map(r => encodeURIComponent(String(r.key).trim()) + "=" +
            String(r.value || "").split(",").map(v => encodeURIComponent(v.trim())).filter(Boolean).join(","))
          .join("&")
      : String(site.custParams || "");

    // ---- header bidding (Prebid.js): bids are collected before the first GAM tag of a break
    const PB = C.prebid || {};
    const PBL = isObj(site.prebidLib) ? site.prebidLib : {};
    const PB_BIDS = (Array.isArray(PB.bids) ? PB.bids : (() => { try { return JSON.parse(PB.bidders || "[]"); } catch (e) { return []; } })())
      .filter(b => isObj(b) && typeof b.bidder === "string" && b.bidder);
    const PB_URL = /^https:\/\//i.test(String(PBL.scriptUrl || "")) ? String(PBL.scriptUrl) : "";
    const PB_GLOBAL = /^[A-Za-z_$][\w$]*$/.test(String(PBL.global || "")) ? String(PBL.global) : "pbjs";
    const PB_ON = !!(PB.enabled && PB_BIDS.length && (PB_URL || (window[PB_GLOBAL] && window[PB_GLOBAL].requestBids))) && !/[?&]n18_hb=0/.test(qs);
    const PB_TIMEOUT_MS = Math.min(3000, Math.max(300, num(PB.timeoutMs, 1000)));
    const PB_ROLLS = { pre: PB.pre !== false, mid: PB.mid !== false, post: PB.post === true };
    const PB_MIN_DUR = Math.max(0, num(PB.minDuration, 5)), PB_MAX_DUR = Math.max(PB_MIN_DUR || 1, num(PB.maxDuration, 30));
    const isGamTag = u => /^https:\/\/(securepubads|pubads)\.g\.doubleclick\.net\//i.test(String(u || ""));
    let pbReady = null, pbAuction = 0, hbPrefetch = null;
    const hbCust = { pre: null, mid: null, post: null };      // hb_* string for the break in progress (null = not asked yet)
    const hbBusy = { pre: false, mid: false, post: false };
    let hbLast = null;                                          // last result, for N18Player.state()

    let contentIndex = LIVE_MODE ? 0 : Math.floor(Math.random() * CONTENT_VIDEOS.length);
    let contentSrc = CONTENT_VIDEOS[contentIndex];
    let contentFailures = 0;

    let prerollIndex = 0, midrollIndex = 0, postrollIndex = 0, postrollPlaying = false, contentEnded = false;
    let adsLoader = null, adsManager = null, adc = null;
    let adPlaying = false, playerKilled = false, isPreroll = PREROLL_WATERFALL.length > 0, midrollPlaying = false;
    const ANY_ADS = () => PREROLL_WATERFALL.length || MIDROLL_WATERFALL.length || POSTROLL_WATERFALL.length;
    let viewable = false, adsManagerReady = false, adsStarted = false;
    let prerollRequested = false, adTimer = null, adReqId = 0;
    let isFloating = false, cachedInlineTop = null, userDismissedFloat = false, userPaused = false;
    let hlsReady = null, imaReady = null, hlsInstance = null;

    // ---------------------------------------------------------------- DOM
    const container = doc.createElement("div");
    container.id = "mc-outstream-player";
    container.className = "n18-player n18-" + DEVICE;
    const MARGIN_BOTTOM = isMobile ? 20 : 15;
    container.style.cssText = `width:${WIDTH}px;height:${HEIGHT}px;max-width:100%;background:#000;margin:${isMobile ? "15px auto 20px auto" : "15px auto"};position:relative;z-index:88888;`;

    const placeholder = doc.createElement("div");
    placeholder.style.cssText = `width:${WIDTH}px;height:${HEIGHT}px;max-width:100%;margin:${isMobile ? "15px auto 20px auto" : "15px auto"};display:none;`;

    const styles = doc.createElement("style");
    styles.textContent = `
      #mc-outstream-player { border-radius: 10px; overflow: hidden; }
      #mc-outstream-player .mc-btn {
        display: flex; align-items: center; justify-content: center; border: none; border-radius: 50%;
        cursor: pointer; backdrop-filter: blur(6px); -webkit-backdrop-filter: blur(6px);
        background: rgba(10,10,10,0.55); border: 1px solid rgba(255,255,255,0.12);
        box-shadow: 0 2px 8px rgba(0,0,0,0.45); color: #fff; padding: 0; line-height: 1;
        transition: background .2s ease, transform .15s ease, box-shadow .2s ease, bottom ${BAND_TRANSITION_MS}ms ${EASE}, left ${BAND_TRANSITION_MS}ms ${EASE};
      }
      #mc-outstream-player .mc-btn:hover { background: rgba(30,30,30,0.85); transform: scale(1.1); }
      #mc-playpause-overlay {
        position: absolute; top: 50%; left: 50%; transform: translate(-50%,-50%) scale(.85);
        width: ${isMobile ? 52 : 64}px; height: ${isMobile ? 52 : 64}px; display: flex; align-items: center; justify-content: center;
        border-radius: 50%; backdrop-filter: blur(6px); -webkit-backdrop-filter: blur(6px); background: rgba(10,10,10,.55) !important;
        border: 1px solid rgba(255,255,255,.12) !important; box-shadow: 0 2px 8px rgba(0,0,0,.45); cursor: pointer; z-index: 1999;
        padding: 0; margin: 0; color: #fff; -webkit-appearance: none; appearance: none; outline: none;
        opacity: 0; pointer-events: none;
        transition: opacity .2s ease, transform .2s ease, left ${BAND_TRANSITION_MS}ms ${EASE}, top ${BAND_TRANSITION_MS}ms ${EASE};
      }
      #mc-playpause-overlay:hover { background: rgba(30,30,30,.85) !important; }
      #mc-playpause-overlay svg, #mc-playpause-overlay svg path, #mc-outstream-player .mc-btn svg, #mc-outstream-player .mc-btn svg path { fill: #fff !important; opacity: 1 !important; }
      #mc-outstream-player:not([data-ad-playing="true"]):hover #mc-playpause-overlay { opacity: 1; pointer-events: auto; transform: translate(-50%,-50%) scale(1); }

      #mc-stage { position: absolute; top: 0; left: 0; width: 100%; height: 100%; z-index: 1;
        transform-origin: top ${OTHER_SIDE}; transform: scale(1); transition: transform ${BAND_TRANSITION_MS}ms ${EASE}; will-change: transform; }
      #mc-band, #mc-band-top { position: absolute; top: 0; left: 0; width: 100%; height: 100%; z-index: 1500; pointer-events: none; }
      .mc-band-panel { position: absolute; overflow: hidden; background: #0b1a33; display: flex; align-items: center; justify-content: center;
        opacity: 0; pointer-events: none; transition: transform ${BAND_TRANSITION_MS}ms ${EASE}, opacity ${BAND_TRANSITION_MS}ms ${EASE}; }
      .mc-band-panel a { display: block; width: 100%; height: 100%; }
      .mc-band-panel img { display: block; width: 100%; height: 100%; object-fit: cover; user-select: none; }
      .mc-band-gpt { width: 100%; height: 100%; display: flex; align-items: center; justify-content: center; }
      .mc-band-gpt iframe { display: block; }
      .mc-band-gpt.mc-back { position: absolute; left: 0; top: 0; visibility: hidden; pointer-events: none; }   /* refresh loads here; shown only if an ad comes back */
      .mc-band-label { position: absolute; top: 4px; left: 4px; font: 600 9px/1 Arial, sans-serif; letter-spacing: .04em; color: #fff;
        background: rgba(0,0,0,.55); padding: 2px 4px; border-radius: 3px; pointer-events: none; z-index: 2; }

      /* L-band (side panel on the left) / J-band (side panel on the right): the video shrinks into the opposite top corner */
      #mc-lb-side { top: 0; ${SIDE}: 0; width: ${LB_BAND_PCT}%; height: 100%; transform: translateX(${JBAND ? "" : "-"}100%); }
      #mc-lb-bottom { ${OTHER_SIDE}: 0; bottom: 0; width: ${LB_MAIN_PCT}%; height: ${LB_BAND_PCT}%; transform: translateY(100%); }
      /* single creative: one full-size panel BEHIND the video; the shrinking video reveals its L / J shaped part */
      #mc-lb-full { top: 0; left: 0; width: 100%; height: 100%; transform: none; }
      /* the creative (e.g. 670x376) keeps its own size and is scaled onto the player, pinned to the band's corner */
      #mc-lb-full .mc-band-gpt { position: absolute; bottom: 0; ${SIDE}: 0; display: block; transform-origin: bottom ${SIDE}; }
      #mc-lb-full .mc-band-gpt iframe { display: block; }
      ${LB_SINGLE ? `#mc-band { z-index: 0; }` : ""}
      /* the shrunk video overlaps the band by ~2 px on its band sides (--lbsx/--lbsy), so no hairline of the creative shows at the joins */
      #mc-outstream-player.mc-lband-on #mc-stage { transform: scale(var(--lbsx, ${LBAND_SCALE}), var(--lbsy, ${LBAND_SCALE})); }
      #mc-outstream-player.mc-lband-on #mc-video { border-radius: 0 !important; }   /* square corners against the band */
      #mc-outstream-player.mc-lband-on .mc-lb { transform: none; opacity: 1; pointer-events: auto; }
      #mc-outstream-player.mc-lband-on #mc-ctrls { bottom: calc(${LB_BAND_PCT}% + 10px); ${JBAND ? "" : `left: calc(${LB_BAND_PCT}% + 10px);`} }
      ${JBAND ? "" : `#mc-outstream-player.mc-lband-on #mc-close { left: calc(${LB_BAND_PCT}% + ${BTN_LEFT_MARGIN + 10}px) !important; }`}
      ${JBAND ? `#mc-outstream-player.mc-lband-on #mc-live { right: calc(${LB_BAND_PCT}% + 10px); }` : ""}
      #mc-outstream-player.mc-lband-on #mc-playpause-overlay { left: ${(JBAND ? 0 : LB_BAND_PCT) + LB_MAIN_PCT / 2}%; top: ${LB_MAIN_PCT / 2}%; }
      ${LB_SINGLE ? `#mc-lb-full .mc-band-label { ${JBAND ? "left: auto; right: 4px;" : ""} }` : ""}

      /* Aston band: lower-third strip that slides up over the video */
      #mc-aston { left: 0; bottom: 0; width: 100%; height: ${ASTON_PCT}%; transform: translateY(100%); }
      #mc-outstream-player.mc-aston-on #mc-aston { transform: none; opacity: 1; pointer-events: auto; }
      #mc-outstream-player.mc-aston-on #mc-ctrls { bottom: calc(${ASTON_PCT}% + 10px); }
      #mc-outstream-player.mc-aston-on #mc-playpause-overlay { top: ${(100 - ASTON_PCT) / 2}%; }
      /* Aston band below the player: its own block under the player, opening by pushing the article down */
      #mc-aston-below { position: relative; width: ${WIDTH}px; max-width: 100%; height: 0; overflow: hidden;
        margin: -${MARGIN_BOTTOM}px auto ${MARGIN_BOTTOM}px auto; border-radius: 0 0 10px 10px; background: #0b1a33;
        transition: height ${BAND_TRANSITION_MS}ms ${EASE}; }
      #mc-aston-below #mc-aston { top: 0; bottom: auto; height: 100%; transform: translateY(-100%); }
      #mc-aston-below.mc-on { height: ${Math.round(HEIGHT * ASTON_PCT / 100)}px; }
      #mc-aston-below.mc-on #mc-aston { transform: none; opacity: 1; pointer-events: auto; }
      #mc-aston-below.mc-band-instant, #mc-aston-below.mc-band-instant #mc-aston { transition: none !important; }
      #mc-outstream-player.mc-aston-below-on { border-bottom-left-radius: 0; border-bottom-right-radius: 0; }

      #mc-ctrls { position: absolute; left: 10px; bottom: 10px; display: flex; gap: 8px; z-index: 2000; transition: bottom ${BAND_TRANSITION_MS}ms ${EASE}, left ${BAND_TRANSITION_MS}ms ${EASE}; }   /* bottom-left: the ad's Skip button sits bottom-right */
      ${isMobile ? "" : `
      /* Desktop: buttons appear on hover and fade away slowly when the pointer leaves */
      #mc-ctrls { opacity: 0; transition: opacity 1.2s ease .4s, bottom ${BAND_TRANSITION_MS}ms ${EASE}, left ${BAND_TRANSITION_MS}ms ${EASE}; }
      #mc-outstream-player:hover #mc-ctrls, #mc-ctrls:focus-within {
        opacity: 1; transition: opacity .25s ease, bottom ${BAND_TRANSITION_MS}ms ${EASE}, left ${BAND_TRANSITION_MS}ms ${EASE}; }
      /* Centre play/pause: same slow fade */
      #mc-playpause-overlay { transition: opacity 1.2s ease .4s, transform 1.2s ease .4s, left ${BAND_TRANSITION_MS}ms ${EASE}, top ${BAND_TRANSITION_MS}ms ${EASE}; }
      #mc-outstream-player:not([data-ad-playing="true"]):hover #mc-playpause-overlay, #mc-playpause-overlay:focus-visible {
        transition: opacity .25s ease, transform .25s ease, left ${BAND_TRANSITION_MS}ms ${EASE}, top ${BAND_TRANSITION_MS}ms ${EASE}; }`}
      #mc-ctrls .mc-btn { width: ${BTN_SIZE}px; height: ${BTN_SIZE}px; display: none; }
      #mc-live { position: absolute; top: 10px; right: 10px; z-index: 2000; display: none; align-items: center; gap: 6px;
        height: ${isMobile ? 26 : 30}px; padding: 0 ${isMobile ? 9 : 12}px; border: 0; border-radius: 999px; background: rgba(0,0,0,.6);
        color: #fff; font: 600 ${isMobile ? 11 : 12}px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif; letter-spacing: .04em; cursor: default; }
      #mc-live i { width: 8px; height: 8px; border-radius: 50%; background: #ff2d2d; box-shadow: 0 0 0 0 rgba(255,45,45,.6); animation: mc-live-pulse 2s infinite; }
      #mc-live.mc-behind { cursor: pointer; background: rgba(0,0,0,.75); }
      #mc-live.mc-behind i { background: #9aa0a6; box-shadow: none; animation: none; }
      #mc-live.mc-behind:hover, #mc-live.mc-behind:focus-visible { background: #c4161c; outline: none; }
      #mc-live.mc-behind:hover i, #mc-live.mc-behind:focus-visible i { background: #fff; }
      @keyframes mc-live-pulse { 0% { box-shadow: 0 0 0 0 rgba(255,45,45,.6); } 70% { box-shadow: 0 0 0 6px rgba(255,45,45,0); } 100% { box-shadow: 0 0 0 0 rgba(255,45,45,0); } }
      @media (prefers-reduced-motion: reduce) { #mc-live i { animation: none; } }
      #mc-ctrls .mc-btn.mc-show { display: flex; }
      ${POP_FLOAT_CSS ? "" : `#mc-outstream-player[data-ad-playing="true"] #mc-pip, #mc-outstream-player.mc-ended #mc-pip { display: none; }`}
      #mc-outstream-player.mc-fs { border-radius: 0; background: #000; }
      /* Paused: keep the play button showing (not during an ad) */
      #mc-outstream-player.mc-paused:not([data-ad-playing="true"]) #mc-playpause-overlay { opacity: 1; pointer-events: auto; transform: translate(-50%,-50%) scale(1); }
      #mc-outstream-player.mc-ended #mc-playpause-overlay { opacity: 1; pointer-events: auto; transform: translate(-50%,-50%) scale(1); }
      #mc-outstream-player.mc-band-instant #mc-ctrls,
      #mc-outstream-player.mc-band-instant #mc-stage, #mc-outstream-player.mc-band-instant .mc-band-panel,
      #mc-outstream-player.mc-band-instant .mc-btn, #mc-outstream-player.mc-band-instant #mc-playpause-overlay { transition: none !important; }
    `;
    doc.head.appendChild(styles);

    const thumbHTML = C.thumbnail
      ? `<img src="${escAttr(C.thumbnail)}" alt="" style="max-width:90%;max-height:90%;object-fit:contain;pointer-events:none;user-select:none;">`
      : "";
    container.innerHTML = `
      <div id="mc-thumb" style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;background:#000;border-radius:8px;z-index:2001;">${thumbHTML}</div>
      <div id="mc-stage">
        <video id="mc-video" playsinline muted style="width:100%;height:100%;background:transparent;opacity:0;border-radius:8px;display:block;"></video>
      </div>
      <div id="mc-band" aria-hidden="true">
        ${IS_LJ && LB_SINGLE ? `<div id="mc-lb-full" class="mc-band-panel mc-lb"><span class="mc-band-label">Ad</span></div>` : ""}
        ${IS_LJ && !LB_SINGLE ? `<div id="mc-lb-side" class="mc-band-panel mc-lb"><span class="mc-band-label">Ad</span></div><div id="mc-lb-bottom" class="mc-band-panel mc-lb"></div>` : ""}
      </div>
      <div id="mc-band-top">
        ${HAS_ASTON && !ASTON_BELOW ? `<div id="mc-aston" class="mc-band-panel"><span class="mc-band-label">Ad</span></div>` : ""}
      </div>
      <div id="mc-ad-layer" style="position:absolute;top:0;left:0;width:100%;height:100%;z-index:1000;"></div>
      <button id="mc-playpause-overlay" aria-label="Play / Pause">
        <svg id="mc-pp-icon" xmlns="http://www.w3.org/2000/svg" width="${isMobile ? 22 : 26}" height="${isMobile ? 22 : 26}" viewBox="0 0 24 24" fill="white"><path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/></svg>
      </button>
      <button id="mc-close" class="mc-btn" aria-label="Close player" style="position:absolute;top:10px;left:${BTN_LEFT_MARGIN + 10}px;width:${BTN_SIZE}px;height:${BTN_SIZE}px;display:none;z-index:2000;">
        <svg xmlns="http://www.w3.org/2000/svg" width="${isMobile ? 16 : 18}" height="${isMobile ? 16 : 18}" fill="white" viewBox="0 0 24 24"><path d="M18.3 5.71a1 1 0 00-1.42 0L12 10.59 7.12 5.7A1 1 0 105.7 7.12L10.59 12l-4.88 4.88a1 1 0 101.41 1.41L12 13.41l4.88 4.88a1 1 0 001.42-1.42L13.41 12l4.88-4.88a1 1 0 000-1.41z"/></svg>
      </button>
      <div id="mc-ctrls">
        <button id="mc-pip" class="mc-btn" type="button" aria-label="Picture in picture" title="Picture in picture"><svg xmlns="http://www.w3.org/2000/svg" width="${isMobile ? 17 : 20}" height="${isMobile ? 17 : 20}" fill="white" viewBox="0 0 24 24"><path d="M19 7h-8v6h8V7zm2-4H3c-1.1 0-2 .9-2 2v14c0 1.1.9 1.98 2 1.98h18c1.1 0 2-.88 2-1.98V5c0-1.1-.9-2-2-2zm0 16.01H3V4.98h18v14.03z"/></svg></button>
        <button id="mc-fs" class="mc-btn" type="button" aria-label="Full screen" title="Full screen"></button>
        <button id="mc-mute" class="mc-btn" type="button" aria-label="Toggle mute" title="Sound on / off"></button>
      </div>
      <button id="mc-live" type="button" aria-live="polite"><i></i><span>LIVE</span></button>
    `;

    function escAttr(s) { return String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }

    // ---------------------------------------------------------------- placement
    function inject() {
      if (SLOT) {
        SLOT.innerHTML = "";
        SLOT.appendChild(container);
        log("placed in the embed slot (" + WIDTH + "x" + HEIGHT + ")");
        return true;
      }
      // older configs that still carry CSS-selector positions
      const P = C.position || {};
      const defaultPlacement = ["inside", "before", "after"].includes(P.placement) ? P.placement : "after";
      for (const entry of cleanList(P.selectors)) {
        // an entry may carry its own mode: "inside: #slot", "after: .market_bx", "before: h2"
        const m = entry.match(/^(inside|after|before)\s*:\s*(.+)$/i);
        const sel = m ? m[2].trim() : entry;
        const placement = m ? m[1].toLowerCase() : defaultPlacement;
        let el = null;
        try { el = doc.querySelector(sel); } catch (e) { warn("invalid position selector: " + sel); continue; }
        if (!el) continue;
        if (placement !== "inside" && el.offsetParent === null) continue;   // present but hidden
        if (placement === "inside") { el.innerHTML = ""; el.appendChild(container); }
        else if (placement === "before") el.before(container);
        else el.after(container);
        log("placed " + placement + " " + sel);
        return true;
      }
      const n = Math.max(0, num(P.fallbackParagraph, 0));
      if (!n) { warn("no player slot on this page - add the embed code's <div data-n18-player ...> where the player should appear"); return false; }
      const h1 = doc.querySelector("h1");
      const paras = Array.from(doc.querySelectorAll("p")).filter(p => !h1 || (h1.compareDocumentPosition(p) & Node.DOCUMENT_POSITION_FOLLOWING));
      const anchor = paras[n - 1] || paras[paras.length - 1] || h1;
      if (!anchor) { doc.body.appendChild(container); return true; }
      anchor.after(container);
      log("placed after paragraph " + n + " (fallback)");
      return true;
    }
    if (!inject()) { styles.remove(); return; }
    container.after(placeholder);
    // Aston band below the player lives outside the player box (which clips), right under it
    const belowWrap = ASTON_BELOW ? doc.createElement("div") : null;
    if (belowWrap) {
      belowWrap.id = "mc-aston-below"; belowWrap.setAttribute("aria-hidden", "true");
      belowWrap.innerHTML = `<div id="mc-aston" class="mc-band-panel"><span class="mc-band-label">Ad</span></div>`;
      placeholder.after(belowWrap);
    }

    const video = container.querySelector("#mc-video");
    const adLayer = container.querySelector("#mc-ad-layer");
    const closeBtn = container.querySelector("#mc-close");
    const muteBtn = container.querySelector("#mc-mute");
    const thumbnail = container.querySelector("#mc-thumb");
    const bandRoot = container.querySelector("#mc-band");
    adLayer.style.pointerEvents = "none";

    // ---------------------------------------------------------------- sticky
    function getInlineTop() {
      if (cachedInlineTop === null) {
        const r = (isFloating ? placeholder : container).getBoundingClientRect();
        cachedInlineTop = r.top + window.scrollY;
      }
      return cachedInlineTop;
    }
    window.addEventListener("resize", () => { cachedInlineTop = null; });

    function floatPlayer() {
      isFloating = true;
      placeholder.style.display = "block";
      const s = container.style;
      s.position = "fixed"; s.margin = "0"; s.top = s.bottom = s.left = s.right = "auto";
      s[ST_V] = ST_Y + "px";
      let transform = "";
      if (ST_H === "center") { s.left = "50%"; transform = "translateX(-50%) "; }
      else s[ST_H] = ST_X + "px";
      s.transformOrigin = ST_V + " " + (ST_H === "center" ? "center" : ST_H);
      s.transform = transform + "scale(" + ST_SCALE + ")";
      closeBtn.style.display = "flex";
      placeBelowWrap();
    }

    // Aston band below the player: while the player floats, the strip floats with it, attached under the small player
    const ASTON_STRIP_H = Math.round(HEIGHT * ASTON_PCT / 100);
    function placeBelowWrap() {
      if (!belowWrap) return;
      const w = belowWrap.style, on = belowWrap.classList.contains("mc-on");
      if (!isFloating) {
        w.position = w.top = w.bottom = w.left = w.right = w.transform = w.transformOrigin = w.margin = w.zIndex = "";
        placeholder.style.height = HEIGHT + "px";
        container.style.transition = "";
        return;
      }
      const sh = on ? ASTON_STRIP_H * ST_SCALE : 0;                       // the strip's height on screen
      placeholder.style.height = (HEIGHT + (on ? ASTON_STRIP_H : 0)) + "px";   // the article keeps the space the strip had: nothing jumps
      w.position = "fixed"; w.margin = "0"; w.zIndex = "88888"; w.top = w.bottom = w.left = w.right = "auto";
      let tf = "";
      if (ST_H === "center") { w.left = "50%"; tf = "translateX(-50%) "; } else w[ST_H] = ST_X + "px";
      w.transform = tf + "scale(" + ST_SCALE + ")";
      const cs = container.style;
      cs.transition = "bottom " + BAND_TRANSITION_MS + "ms " + EASE + ", top " + BAND_TRANSITION_MS + "ms " + EASE;
      if (ST_V === "bottom") {                                            // strip at the bottom edge, the player just above it
        w.bottom = ST_Y + "px"; w.transformOrigin = "bottom " + (ST_H === "center" ? "center" : ST_H);
        cs.bottom = (ST_Y + sh) + "px";
      } else {                                                            // player at the top, the strip just under it
        w.top = (ST_Y + HEIGHT * ST_SCALE) + "px"; w.transformOrigin = "top " + (ST_H === "center" ? "center" : ST_H);
      }
    }

    function returnToInline() {
      if (!isFloating) return;
      isFloating = false;
      cachedInlineTop = null;
      placeholder.style.display = "none";
      const s = container.style;
      s.position = "relative"; s.top = s.bottom = s.left = s.right = "auto"; s.transform = "none";
      s.margin = isMobile ? "15px auto 20px auto" : "15px auto";
      closeBtn.style.display = "none";
      placeBelowWrap();
    }

    let scrollRaf = false;
    window.addEventListener("scroll", () => {
      if (!STICKY || scrollRaf) return;
      scrollRaf = true;
      requestAnimationFrame(() => {
        scrollRaf = false;
        const passed = window.scrollY > getInlineTop() + HEIGHT * 0.6;   // most of the inline player has scrolled away
        if (passed && !isFloating && !userDismissedFloat) floatPlayer();
        if (!passed && isFloating) returnToInline();
      });
    }, { passive: true });

    // ---------------------------------------------------------------- content video (HLS)
    video.preload = "metadata";
    const IS_IOS = /iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    const HAS_MSE = !!(window.MediaSource || window.ManagedMediaSource || window.WebKitMediaSource);
    const CAN_NATIVE_HLS = !!video.canPlayType("application/vnd.apple.mpegurl");
    const USE_NATIVE_HLS = CAN_NATIVE_HLS && (IS_IOS || !HAS_MSE);

    function loadScriptOnce(src, marker) {
      return new Promise((resolve, reject) => {
        const existing = doc.querySelector('script[data-n18="' + marker + '"]');
        if (existing) { existing.addEventListener("load", resolve, { once: true }); existing.addEventListener("error", reject, { once: true }); return; }
        const s = doc.createElement("script");
        s.src = src; s.async = true; s.setAttribute("data-n18", marker);
        s.onload = resolve; s.onerror = reject;
        doc.head.appendChild(s);
      });
    }
    function ensureHlsReady() {
      if (USE_NATIVE_HLS || (window.Hls && window.Hls.isSupported())) return Promise.resolve();
      return hlsReady || (hlsReady = loadScriptOnce("https://cdn.jsdelivr.net/npm/hls.js@1", "hls"));
    }
    function ensureIMAReady() {
      if (window.google && window.google.ima) return Promise.resolve();
      return imaReady || (imaReady = loadScriptOnce("https://imasdk.googleapis.com/js/sdkloader/ima3.js", "ima"));
    }

    // ---------------------------------------------------------------- header bidding (Prebid.js)
    // Uses the page's own Prebid if it already runs one under the same global name; otherwise loads the CMS URL.
    function ensurePrebid() {
      if (pbReady) return pbReady;
      const have = window[PB_GLOBAL] && typeof window[PB_GLOBAL].requestBids === "function";
      const g = window[PB_GLOBAL] = window[PB_GLOBAL] || {};
      g.que = g.que || [];
      pbReady = (have || !PB_URL ? Promise.resolve() : loadScriptOnce(PB_URL, "prebid"))
        .then(() => new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error("Prebid.js did not start")), 6000);
          window[PB_GLOBAL].que.push(() => { clearTimeout(t); resolve(window[PB_GLOBAL]); });
        }))
        .then(pb => {
          const cur = (pb.getConfig && pb.getConfig()) || {};
          const set = {};
          // video bids need a cache: keep the page's own cache if it set one
          if (PBL.cacheUrl && !(cur.cache && cur.cache.url)) set.cache = { url: String(PBL.cacheUrl) };
          if (PBL.granularity) set.mediaTypePriceGranularity = Object.assign({}, cur.mediaTypePriceGranularity, { video: String(PBL.granularity) });
          if (Object.keys(set).length) pb.setConfig(set);
          log("prebid " + (pb.version || "") + " ready (" + PB_BIDS.length + " bidders)");
          return pb;
        });
      return pbReady;
    }
    function hbWanted(kind, tag) { return PB_ON && PB_ROLLS[kind] && isGamTag(tag); }
    // resolves to "hb_pb=..&hb_bidder=..&hb_uuid=.." (or "" for no bid / error / timeout); never rejects
    function fetchBids(kind) {
      // overall cap, including loading Prebid.js the first time: the ad break never waits longer than this
      const cap = new Promise(r => setTimeout(() => r(""), PB_TIMEOUT_MS + 2500));
      return Promise.race([bidOnce(kind), cap]);
    }
    function bidOnce(kind) {
      return ensurePrebid().then(pb => new Promise(resolve => {
        const code = "n18-" + (site.id || "site") + "-" + DEVICE + "-" + kind + "-" + (++pbAuction);
        const unit = {
          code,
          mediaTypes: { video: {
            context: "instream", playerSize: [[WIDTH, HEIGHT]],
            mimes: ["video/mp4", "video/webm", "application/javascript"],
            protocols: [2, 3, 5, 6, 7, 8], api: [2], linearity: 1,
            plcmt: 2, placement: 1,                                   // accompanying content, in-player
            playbackmethod: [video.muted ? 6 : 5],                    // starts in view, sound off / on
            startdelay: kind === "pre" ? 0 : kind === "mid" ? -1 : -2,
            minduration: PB_MIN_DUR, maxduration: PB_MAX_DUR, skip: 0
          } },
          bids: PB_BIDS.map(b => ({ bidder: b.bidder, params: isObj(b.params) ? JSON.parse(JSON.stringify(b.params)) : {} }))
        };
        let done = false;
        const finish = (str, why) => { if (done) return; done = true; clearTimeout(hard); hbLast = { kind, result: why, at: Date.now() }; log("prebid " + KIND_NAME[kind] + ": " + why); resolve(str); };
        const hard = setTimeout(() => finish("", "no answer in time"), PB_TIMEOUT_MS + 700);
        try {
          pb.requestBids({
            adUnits: [unit], timeout: PB_TIMEOUT_MS,
            bidsBackHandler: () => {
              let t = {};
              try { t = pb.getAdserverTargetingForAdUnitCode(code) || {}; } catch (e) {}
              const str = Object.keys(t).filter(k => /^hb_/.test(k) && t[k] !== "" && t[k] != null)
                .map(k => encodeURIComponent(k) + "=" + encodeURIComponent(String(t[k]))).join("&");
              finish(str, t.hb_pb ? t.hb_bidder + " bid " + t.hb_pb : "no bids");
            }
          });
        } catch (e) { finish("", "error " + (e && e.message)); }
      })).catch(e => { hbLast = { kind, result: "unavailable", at: Date.now() }; warn("header bidding unavailable: " + (e && e.message || e)); return ""; });
    }
    const inBreak = kind => !playerKilled && (kind === "pre" ? isPreroll : kind === "mid" ? midrollPlaying : postrollPlaying);

    function onContentFailed(why) {
      if (adPlaying) return;
      contentFailures++;
      warn("content video failed: " + why + " (" + contentSrc + ")");
      if (LIVE_MODE && contentIndex === 0) startLiveWatch();   // live feed down: play a backup, keep checking the live feed
      if (contentFailures >= CONTENT_VIDEOS.length) { warn("all content videos failed to load - check the URLs / CORS in the CMS"); return; }
      contentIndex = (contentIndex + 1) % CONTENT_VIDEOS.length;
      contentSrc = CONTENT_VIDEOS[contentIndex];
      log("trying next content video", contentSrc);
      loadContentVideo();
      if (!isPreroll) resumeContent();
    }
    // ---- live feed recovery: while a backup plays, check the live feed and switch back when it answers
    let liveWatch = null, liveProbing = false;
    function startLiveWatch() {
      if (liveWatch || !LIVE_MODE) return;
      log("live feed down - checking it every " + Math.round(liveProbeMs / 1000) + " s while a backup plays");
      liveWatch = setInterval(probeLive, liveProbeMs);
    }
    function stopLiveWatch() { if (liveWatch) { clearInterval(liveWatch); liveWatch = null; } }
    function probeLive() {
      if (playerKilled) { stopLiveWatch(); return; }
      if (contentIndex === 0 && contentFailures < CONTENT_VIDEOS.length) { stopLiveWatch(); return; }   // already back on live
      if (liveProbing || adPlaying || isPreroll || midrollPlaying || postrollPlaying || !window.fetch) return;   // never in the middle of an ad
      liveProbing = true;
      fetch(LIVE_URL + (LIVE_URL.indexOf("?") < 0 ? "?" : "&") + "_n18=" + Date.now(), { mode: "cors", cache: "no-store", credentials: "omit" })
        .then(r => r.ok ? r.text() : Promise.reject(new Error("HTTP " + r.status)))
        .then(txt => {
          if (!/#EXTM3U/.test(txt)) throw new Error("not a playlist");
          if (!/#EXT-X-STREAM-INF/.test(txt)) return txt;   // already a media playlist
          const line = txt.split(/\r?\n/).map(l => l.trim()).find((l, i, a) => l && l[0] !== "#" && /#EXT-X-STREAM-INF/.test(a[i - 1] || ""));
          if (!line) throw new Error("no stream in the master playlist");
          const u = new URL(line, LIVE_URL).href;
          return fetch(u + (u.indexOf("?") < 0 ? "?" : "&") + "_n18=" + Date.now(), { mode: "cors", cache: "no-store", credentials: "omit" })
            .then(r => r.ok ? r.text() : Promise.reject(new Error("media playlist HTTP " + r.status)));
        })
        .then(media => {
          if (!/#EXTINF/.test(media)) throw new Error("no video segments yet");
          if (/#EXT-X-ENDLIST/.test(media)) throw new Error("the stream has ended");
          const pdt = (media.match(/#EXT-X-PROGRAM-DATE-TIME:([^\r\n]+)/g) || []).pop();   // newest segment's wall-clock time, if the packager writes it
          if (pdt) { const age = Date.now() - Date.parse(pdt.split(":").slice(1).join(":")); if (age > 120000) throw new Error("segments are " + Math.round(age / 1000) + " s old"); }
          if (adPlaying || isPreroll || midrollPlaying || postrollPlaying || playerKilled) return;   // an ad started meanwhile: next check
          backToLiveFeed();
        })
        .catch(e => log("live feed still down (" + (e && e.message || e) + ")"))
        .then(() => { liveProbing = false; });
    }
    // ---- blank live feed: the playlist answers but no picture comes (no segments yet, frozen, stalled).
    // hls.js reports no error then, so watch the clock: no progress while it should be playing -> backup.
    const LIVE_START_MS = 12000, LIVE_STALL_MS = 15000;
    let liveLastT = -1, liveStuckMs = 0, liveStarted = false, liveBackAt = 0, liveProbeMs = LIVE_PROBE_MS;
    const onLiveFeed = () => LIVE_MODE && contentIndex === 0 && contentSrc === LIVE_URL && contentFailures < CONTENT_VIDEOS.length;
    setInterval(() => {
      if (!onLiveFeed() || playerKilled || adPlaying || isPreroll || midrollPlaying || postrollPlaying || contentEnded) { liveStuckMs = 0; liveLastT = -1; return; }
      const shouldPlay = !userPaused && !doc.hidden && (viewable || inPip());
      const t = video.currentTime;
      if (!shouldPlay) { liveStuckMs = 0; liveLastT = t; return; }
      if (t !== liveLastT && !video.paused) { if (liveLastT >= 0) liveStarted = true; liveLastT = t; liveStuckMs = 0; return; }
      liveLastT = t;
      liveStuckMs += 1000;
      const limit = liveStarted ? LIVE_STALL_MS : LIVE_START_MS;
      if (liveStuckMs < limit) return;
      liveStuckMs = 0; liveLastT = -1;
      const why = liveStarted ? "no new video for " + limit / 1000 + " s" : "no picture within " + limit / 1000 + " s";
      if (liveBackAt && Date.now() - liveBackAt < 90000) liveProbeMs = Math.min(liveProbeMs * 2, 300000);   // it came back and died again: check less often
      liveStarted = false;
      if (hlsInstance) { try { hlsInstance.destroy(); } catch (e) {} hlsInstance = null; }
      onContentFailed("live feed is blank (" + why + ")");
    }, 1000);

    function backToLiveFeed() {
      stopLiveWatch();
      liveBackAt = Date.now(); liveStarted = false; liveLastT = -1; liveStuckMs = 0;
      log("live feed is back - switching from the backup");
      contentIndex = 0; contentSrc = LIVE_URL; contentFailures = 0;
      if (contentEnded) {          // the backup video had finished: leave the end screen
        contentEnded = false;
        container.classList.remove("mc-ended");
        ppOverlay.setAttribute("aria-label", "Play / Pause");
      }
      loadContentVideo();
      resumeContent();             // does nothing if the viewer paused or the player is out of view
    }

    function diagnoseUrl(url) {
      if (!window.fetch) return;
      fetch(url, { mode: "cors", cache: "no-store" })
        .then(r => warn("  -> server answered HTTP " + r.status + " for " + url))
        .catch(() => warn("  -> request blocked for " + url + " (CORS not allowed for this site, URL missing, or network error)"));
    }
    video.addEventListener("error", () => {
      if (hlsInstance) return;
      const failedUrl = contentSrc;
      onContentFailed("native playback, media error " + (video.error ? video.error.code : "?"));
      diagnoseUrl(failedUrl);
    });

    function playNative() { video.src = contentSrc; video.load(); }

    function loadContentVideo() {
      if (!/\.m3u8(\?|$)/i.test(contentSrc) || USE_NATIVE_HLS) { log("content via native playback", contentSrc); playNative(); return; }
      ensureHlsReady().then(() => {
        if (!window.Hls || !window.Hls.isSupported()) { if (CAN_NATIVE_HLS) playNative(); else warn("this browser cannot play HLS"); return; }
        if (hlsInstance) hlsInstance.destroy();
        log("content via hls.js", contentSrc);
        const hls = hlsInstance = new Hls({ enableWorker: true, lowLatencyMode: false, maxBufferLength: 30, maxMaxBufferLength: 60, startLevel: -1, abrEwmaDefaultEstimate: 500000, capLevelToPlayerSize: true,
          liveDurationInfinity: true });   // live feed: duration = Infinity, so picture-in-picture and media controls show no seek bar or timer
        let netRetries = 0, mediaRetries = 0;
        hls.on(Hls.Events.FRAG_LOADED, () => { netRetries = 0; mediaRetries = 0; });
        hls.on(Hls.Events.ERROR, (evt, data) => {
          if (!data || !data.fatal) return;
          const firstLoad = data.details === Hls.ErrorDetails.MANIFEST_LOAD_ERROR || data.details === Hls.ErrorDetails.MANIFEST_PARSING_ERROR;
          if (!firstLoad && data.type === Hls.ErrorTypes.NETWORK_ERROR && netRetries < LIVE_NET_RETRIES) {
            netRetries++;
            log("stream network error (" + data.details + "), retry " + netRetries + "/" + LIVE_NET_RETRIES);
            setTimeout(() => { if (hlsInstance === hls) hls.startLoad(); }, 1000 * netRetries);
            return;
          }
          if (data.type === Hls.ErrorTypes.MEDIA_ERROR && mediaRetries < 2) { mediaRetries++; hls.recoverMediaError(); return; }
          hlsInstance = null;
          try { hls.destroy(); } catch (e) {}
          const http = data.response && data.response.code;
          onContentFailed("hls.js " + data.type + " / " + data.details + (http === 0 ? " - request blocked (CORS or unreachable)" : http ? " - HTTP " + http : ""));
        });
        hls.loadSource(contentSrc);
        hls.attachMedia(video);
      }).catch(() => { if (CAN_NATIVE_HLS) playNative(); else warn("hls.js failed to load"); });
    }

    ensureHlsReady().catch(() => {});
    if (ANY_ADS()) ensureIMAReady().catch(() => {});
    if (isPreroll && hbWanted("pre", PREROLL_WATERFALL[0])) hbPrefetch = fetchBids("pre");   // bid while IMA loads
    loadContentVideo();
    video.loop = false;
    video.muted = true;
    video.setAttribute("muted", "");
    video.setAttribute("playsinline", "");

    // ---------------------------------------------------------------- ads (IMA)
    const getVPMute = () => (video.muted ? 1 : 0);
    const getVideoDurationForAds = () => (Number.isFinite(video.duration) && video.duration > 0 ? Math.floor(video.duration) : DEFAULT_VIDEO_DURATION);

    function clearAdTimer() { if (adTimer) { clearTimeout(adTimer); adTimer = null; } }
    // which ad break is in progress: "pre" | "mid" | "post"
    const currentKind = () => isPreroll ? "pre" : postrollPlaying ? "post" : "mid";
    const KIND_NAME = { pre: "preroll", mid: "midroll", post: "postroll" };
    function armAdTimer(ms, stage, kind) {
      clearAdTimer();
      adTimer = setTimeout(() => {
        adTimer = null;
        if (adPlaying || playerKilled) return;
        log("timeout waiting for " + KIND_NAME[kind] + " " + stage);
        tryNextVast(kind);
      }, ms);
    }
    function destroyAdsManager() {
      if (adsManager) { try { adsManager.destroy(); } catch (e) {} }
      adsManager = null; adsManagerReady = false; adsStarted = false;
    }
    function startAdsIfViewable() {
      if (!viewable || !adsManagerReady || adsStarted || playerKilled || !adsManager) return;
      const kind = currentKind();
      try {
        adsStarted = true;
        const fs = isFs();
        adsManager.init(fs ? container.clientWidth : WIDTH, fs ? container.clientHeight : HEIGHT, fs ? google.ima.ViewMode.FULLSCREEN : google.ima.ViewMode.NORMAL);
        adsManager.start();
        adVolume(adsManager);
        armAdTimer(AD_START_TIMEOUT_MS, "start", kind);
      } catch (e) {
        adsStarted = false;
        tryNextVast(kind);
      }
    }
    function requestPrerollIfNeeded() {
      if (prerollRequested || !adsLoader || !isPreroll) return;
      prerollRequested = true;
      requestAds("pre");
    }

    function requestAds(kind) {
      if (playerKilled) return;
      if (!adsLoader || !window.google || !google.ima) { if (kind !== "pre") endAdBreak("IMA not ready"); return; }
      destroyAdsManager();
      const waterfall = kind === "mid" ? MIDROLL_WATERFALL : kind === "post" ? POSTROLL_WATERFALL : PREROLL_WATERFALL;
      const index = kind === "mid" ? midrollIndex : kind === "post" ? postrollIndex : prerollIndex;
      if (!waterfall[index]) { endAdBreak("no tag at index " + index); return; }

      // header bidding: get bids once per break, before the first GAM tag; later GAM tags in the break reuse them
      if (hbWanted(kind, waterfall[index]) && hbCust[kind] === null) {
        if (hbBusy[kind]) return;
        hbBusy[kind] = true;
        const p = kind === "pre" && hbPrefetch ? hbPrefetch : fetchBids(kind);
        if (kind === "pre") hbPrefetch = null;
        p.then(str => {
          hbBusy[kind] = false;
          if (!inBreak(kind)) return;          // break ended while bidding: don't keep these bids
          hbCust[kind] = str || "";
          requestAds(kind);
        });
        return;
      }
      const hb = isGamTag(waterfall[index]) ? (hbCust[kind] || "") : "";

      const cust = [AD_CUST_PARAMS, "ptype=outstream", "device=" + DEVICE, "site=" + (site.id || ""), hb].filter(Boolean).join("&");
      const req = new google.ima.AdsRequest();
      req.adTagUrl = waterfall[index]
        + "&description_url=" + encodeURIComponent(location.href)
        + "&vid_t=" + encodeURIComponent(doc.title)
        + (AD_KEYWORDS ? "&vid_kw=" + encodeURIComponent(AD_KEYWORDS) : "")
        + "&vid_d=" + getVideoDurationForAds()
        + "&vpmute=" + getVPMute()
        + "&cust_params=" + encodeURIComponent(cust)
        + "&correlator=" + Date.now();
      req.linearAdSlotWidth = WIDTH;
      req.linearAdSlotHeight = HEIGHT;
      req.setAdWillAutoPlay(true);
      req.setAdWillPlayMuted(video.muted);

      const ctx = { id: ++adReqId, kind };
      log("requesting " + KIND_NAME[kind] + " tag #" + (index + 1));
      armAdTimer(kind === "pre" ? PREROLL_TIMEOUT_MS : AD_LOAD_TIMEOUT_MS, "load", kind);
      adsLoader.requestAds(req, ctx);
    }

    function resetAdUi() {
      clearAdTimer();
      destroyAdsManager();
      adPlaying = false;
      container.removeAttribute("data-ad-playing");
      adLayer.style.pointerEvents = "none";
    }

    // no fill / error / timeout -> next tag, or back to content
    function tryNextVast(kind) {
      resetAdUi();
      if (kind === "pre") {
        prerollIndex++; prerollRequested = false;
        if (prerollIndex < PREROLL_WATERFALL.length) requestPrerollIfNeeded();
        else endAdBreak("preroll waterfall exhausted");
      } else if (kind === "post") {
        postrollIndex++;
        if (postrollIndex < POSTROLL_WATERFALL.length) requestAds("post");
        else endAdBreak("postroll waterfall exhausted");
      } else {
        midrollIndex++;
        if (midrollIndex < MIDROLL_WATERFALL.length) requestAds("mid");
        else endAdBreak("midroll waterfall exhausted");
      }
    }

    function endAdBreak(reason) {
      log("ad break ended: " + reason);
      resetAdUi();
      hbCust.pre = hbCust.mid = hbCust.post = null;   // next break asks for fresh bids
      if (isPreroll) { isPreroll = false; prerollRequested = true; }
      if (midrollPlaying) { midrollPlaying = false; midClockMs = 0; }
      midrollIndex = 0;
      if (postrollPlaying) { postrollPlaying = false; postrollIndex = 0; showEndScreen(); return; }
      resumeContent();
    }

    // ---------------------------------------------------------------- live streams
    function seekableEnd() { try { const r = video.seekable; return r && r.length ? r.end(r.length - 1) : null; } catch (e) { return null; } }
    function liveInfo() {          // { live, edge }: is the content a live stream, and where is "now"
      const h = hlsInstance;
      if (h) {
        const lvl = h.levels && h.levels[h.currentLevel >= 0 ? h.currentLevel : 0];
        const live = !!(lvl && lvl.details && lvl.details.live);
        return { live, edge: live ? (h.liveSyncPosition || seekableEnd()) : null };
      }
      if (video.duration === Infinity) return { live: true, edge: seekableEnd() };   // Safari / iOS native HLS
      return { live: false, edge: null };
    }
    function goLive() {
      if (adPlaying || playerKilled) return;
      const L = liveInfo();
      if (!L.live) return;
      userPaused = false;
      if (L.edge) video.currentTime = L.edge;
      log("back to live");
      video.play().catch(() => { video.muted = true; video.play().catch(() => {}); });
      updateLive();
    }
    function updateLive() {
      if (!liveBtn) return;
      const L = liveInfo();
      const hide = !L.live || adPlaying || isPreroll || midrollPlaying || postrollPlaying || contentEnded || playerKilled;
      if (hide) { liveBtn.style.display = "none"; return; }
      const behind = video.paused || (L.edge != null && L.edge - video.currentTime > LIVE_BEHIND_S);
      liveBtn.style.display = "flex";
      if (behind !== liveBtn.classList.contains("mc-behind") || !liveBtn.dataset.set) {
        liveBtn.dataset.set = "1";
        liveBtn.classList.toggle("mc-behind", behind);
        liveBtn.querySelector("span").textContent = behind ? "GO LIVE" : "LIVE";
        liveBtn.setAttribute("aria-label", behind ? "Go back to the live broadcast" : "Watching live");
        liveBtn.title = behind ? "Go back to live" : "You are watching live";
        liveBtn.tabIndex = behind ? 0 : -1;
      }
    }

    function resumeContent() {
      if (playerKilled || userPaused || contentEnded || (!viewable && !inPip()) || (doc.hidden && !inPip())) return;
      if (thumbnail) thumbnail.style.display = "none";
      video.style.opacity = 1;
      try {   // live streams only: after an ad, jump back to the live edge
        const L = liveInfo();
        if (L.live && L.edge && video.currentTime < L.edge - 10) { video.currentTime = L.edge; log("jumped to live edge"); }
      } catch (e) {}
      const p = video.play();
      if (p && p.catch) p.catch(() => { video.muted = true; video.play().catch(() => {}); });
    }

    function initIMA() {
      adc = new google.ima.AdDisplayContainer(adLayer, video);
      adsLoader = new google.ima.AdsLoader(adc);
      adsLoader.addEventListener(google.ima.AdsManagerLoadedEvent.Type.ADS_MANAGER_LOADED, onAdsManagerLoaded);
      adsLoader.addEventListener(google.ima.AdErrorEvent.Type.AD_ERROR, e => {
        const ctx = e.getUserRequestContext && e.getUserRequestContext();
        if (ctx && ctx.id !== adReqId) return;
        log("ad load error", e.getError && String(e.getError()));
        track("adError", "video_ad_error", adParams(ctx ? ctx.kind : currentKind(), null, { ad_error: errText(e), ad_stage: "request" }));
        tryNextVast(ctx ? ctx.kind : currentKind());
      });
      adc.initialize();
      requestPrerollIfNeeded();
    }

    function onAdsManagerLoaded(e) {
      const ctx = e.getUserRequestContext && e.getUserRequestContext();
      const mgr = e.getAdsManager(video);
      if (playerKilled || (ctx && ctx.id !== adReqId)) { try { mgr.destroy(); } catch (x) {} return; }
      clearAdTimer();
      destroyAdsManager();
      adsManager = mgr;
      const kind = ctx ? ctx.kind : currentKind();
      let finished = false, adStarted = false;
      const finish = () => {
        if (finished || adsManager !== mgr) return;
        finished = true;
        if (adStarted) endAdBreak(KIND_NAME[kind] + " completed");
        else { log("empty VAST (no ad started) -> next tag"); tryNextVast(kind); }
      };
      adVolume(mgr);
      mgr.addEventListener(google.ima.AdErrorEvent.Type.AD_ERROR, err => {
        if (adsManager !== mgr) return;
        log("ad playback error", err.getError && String(err.getError()));
        track("adError", "video_ad_error", adParams(kind, null, { ad_error: errText(err), ad_stage: "playback" }));
        tryNextVast(kind);
      });
      mgr.addEventListener(google.ima.AdEvent.Type.CONTENT_PAUSE_REQUESTED, () => { if (adsManager === mgr){ gaAdPause = true; video.pause(); } });
      mgr.addEventListener(google.ima.AdEvent.Type.LOADED, e => { if (adsManager === mgr) { adVolume(mgr); track("adLoad", "video_ad_load", adParams(kind, e)); } });
      mgr.addEventListener(google.ima.AdEvent.Type.SKIPPED, e => { if (adsManager === mgr) track("adSkip", "video_ad_skip", adParams(kind, e)); });
      mgr.addEventListener(google.ima.AdEvent.Type.COMPLETE, e => { if (adsManager === mgr) track("adComplete", "video_ad_complete", adParams(kind, e)); });
      mgr.addEventListener(google.ima.AdEvent.Type.STARTED, e => {
        if (adsManager !== mgr) return;
        gaAdPause = true;
        adVolume(mgr);   // IMA can reset the volume when an ad starts: apply the player's mute again
        track("adStart", "video_ad_start", adParams(kind, e));
        clearAdTimer();
        adStarted = true; adPlaying = true;
        setBandVisual(false, true);
        exitPip();   // an ad plays in its own element, which picture-in-picture can't show
        container.setAttribute("data-ad-playing", "true");
        if (thumbnail) thumbnail.style.display = "none";
        muteBtn.classList.add("mc-show");
        video.pause();
        adLayer.style.pointerEvents = "auto";
        log("ad started");
      });
      mgr.addEventListener(google.ima.AdEvent.Type.CONTENT_RESUME_REQUESTED, () => setTimeout(finish, 300));
      mgr.addEventListener(google.ima.AdEvent.Type.ALL_ADS_COMPLETED, finish);
      adsManagerReady = true;
      setTimeout(startAdsIfViewable, 0);
    }

    if (ANY_ADS()) {
      requestAnimationFrame(() => {
        ensureIMAReady().then(initIMA).catch(() => { warn("IMA SDK failed to load - content only"); midrollEnabled = false; endAdBreak("IMA SDK failed to load"); });
      });
    }

    // ---------------------------------------------------------------- analytics (GA4 via gtag.js, or Google Tag Manager's dataLayer)
    // Content: video_play, video_pause / video_resume (with the reason), video_progress every N seconds of real
    // watching (up to a limit), video_complete. Ads: ad_load, ad_start, ad_skip, ad_complete, ad_error.
    function track(key, name, params) {
      if (!GA_ON || GA.events[key] === false) return;
      try {
        gaInit();
        const live = !!LIVE_URL && contentSrc === LIVE_URL;   // what is actually playing: the live feed, or a content video (or backup)
        const p = Object.assign({ event_action: GA_ACTION[key] || key },
          { n18_site: site.id, n18_device: DEVICE, video_mode: live ? "live" : "content", player_version: PLAYER_VERSION }, params || {});
        p.event_label = gaLabel(live, key, p);
        const ev = String(GA.prefix || "") + name;
        const beacon = key === "exit";   // the page is going away: send so it survives
        if (GA.mode === "datalayer") window.dataLayer.push(Object.assign({ event: ev }, p));
        else { if (GA_ID) p.send_to = GA_ID; if (beacon) p.transport_type = "beacon"; window.gtag("event", ev, p); }
        log("GA event", ev, p);
      } catch (e) { warn("analytics failed", e); }
    }
    // event_label: <Desktop|WAP> <Live|Content> | <title> | <page URL>
    //   ad events add: | <Pre Roll|Mid Roll|Post Roll> | Request <1-3: place in the waterfall> | <response code: 200 = ad returned, else the VAST/IMA error code>
    // At most 100 characters (GA4's limit): the page URL loses https:// and its query; the URL, then the title, are shortened so the rest stays whole
    function gaLabel(live, key, p) {
      const head = (DEVICE === "mobile" ? "WAP" : "Desktop") + " " + (live ? "Live" : "Content");
      let tail = "";
      if (key.indexOf("ad") === 0) {
        const brk = { preroll: "Pre Roll", midroll: "Mid Roll", postroll: "Post Roll" }[p.ad_break] || p.ad_break || "";
        const code = key === "adError" ? (String(p.ad_error || "").split(" ")[0] || "error") : "200";
        tail = "|" + brk + "|Request " + (p.ad_tag || 1) + "|" + code;
      }
      let url = String(location.host + location.pathname).replace(/\|/g, "%7C").replace(/\/$/, "");
      let title = videoTitle(live).replace(/\|/g, "/").replace(/\s+/g, " ").trim();
      const avail = 100 - head.length - tail.length - 2;                          // room for title + URL
      const cut = (t, n) => t.length <= n ? t : (n > 1 ? t.slice(0, n - 1).trim() + "\u2026" : "");
      if (title.length + url.length > avail) {
        const tKeep = Math.min(title.length, Math.max(24, avail - url.length));   // keep up to 24 characters of title where possible
        url = cut(url, Math.max(0, avail - tKeep));
        title = cut(title, Math.max(0, avail - url.length));
      }
      return (head + "|" + title + "|" + url + tail).slice(0, 100);
    }
    // The title in GA labels comes only from the page: data-title on the player's div (an unfilled template placeholder is ignored).
    // GA title: the live feed takes the page's data-title only; a content video takes its title from the CMS, else the page's data-title
    function videoTitle(live) {
      const t = SLOT ? String(SLOT.getAttribute("data-title") || "").replace(/\s+/g, " ").trim() : "";
      const pageTitle = t && !/\{\{|\{%|\$\{|^\{[\w.]+\}$/.test(t) ? t : "";   // an unfilled template placeholder doesn't count
      if (!live) {
        const list = cleanList(site.contentVideos), titles = Array.isArray(site.videoTitles) ? site.videoTitles : [];
        const cms = String(titles[list.indexOf(contentSrc)] || "").trim();
        if (cms) return cms;
      }
      return pageTitle || "No title";
    }
    // seconds watched since the last event that reported watch time (whole seconds; nothing counted twice)
    function takeWatch() { const w = Math.floor(gaWatched), d = Math.max(0, w - gaReported); gaReported = Math.max(gaReported, w); return d; }
    function gaInit() {
      if (gaReady) return; gaReady = true;
      window.dataLayer = window.dataLayer || [];
      if (GA.mode === "datalayer") return;
      if (typeof window.gtag !== "function") {   // the page has no gtag.js: add it (needs a measurement ID)
        window.gtag = function () { window.dataLayer.push(arguments); };
        if (GA_ID) {
          const sc = doc.createElement("script"); sc.async = true;
          sc.src = "https://www.googletagmanager.com/gtag/js?id=" + encodeURIComponent(GA_ID);
          doc.head.appendChild(sc);
          window.gtag("js", new Date());
        }
      }
      if (GA_ID) window.gtag("config", GA_ID, { send_page_view: false });
    }
    function videoParams() {
      return { video_url: String(contentSrc || "").slice(0, 300), video_time: Math.round(video.currentTime || 0), video_watched: Math.round(gaWatched) };
    }
    function adParams(kind, e, extra) {
      const p = { ad_break: KIND_NAME[kind] || String(kind || ""), ad_tag: 1 + (kind === "mid" ? midrollIndex : kind === "post" ? postrollIndex : prerollIndex), ad_header_bidding: !!(hbCust[kind]) };
      try {
        const ad = e && e.getAd && e.getAd();
        if (ad) Object.assign(p, { ad_id: ad.getAdId(), ad_creative_id: ad.getCreativeId(), ad_duration: Math.round(ad.getDuration() || 0), ad_skippable: !!(ad.isSkippable && ad.isSkippable()) });
      } catch (x) {}
      return Object.assign(p, extra || {});
    }
    function errText(e) { try { const x = e.getError(); return (x.getErrorCode ? x.getErrorCode() + " " : "") + String(x.getMessage ? x.getMessage() : x).slice(0, 100); } catch (x) { return "unknown"; } }

    if (GA_ON) {
      video.addEventListener("playing", () => {
        if (adPlaying) return;
        gaExitSent = false;
        if (!gaStarted || gaEnded) { track("play", "video_play", Object.assign(videoParams(), { replay: gaEnded })); gaStarted = true; gaEnded = false; }
        else if (gaPaused) track("resume", "video_resume", Object.assign(videoParams(), { pause_reason: gaPaused }));
        gaPaused = null; gaAdPause = false; gaLastT = video.currentTime;
      });
      video.addEventListener("pause", () => {
        gaLastT = null;
        if (!gaStarted || gaPaused || gaAdPause || adPlaying || video.ended || contentEnded) return;   // ad breaks and the end are reported on their own
        gaPaused = doc.hidden ? "tab_hidden" : userPaused ? "user" : !viewable ? "scrolled_away" : "other";
        track("pause", "video_pause", Object.assign(videoParams(), { pause_reason: gaPaused, watch_time: takeWatch() }));
      });
      video.addEventListener("seeking", () => { gaLastT = null; });
      video.addEventListener("timeupdate", () => {
        if (adPlaying || video.paused) { gaLastT = null; return; }
        const t = video.currentTime;
        if (gaLastT !== null) { const d = t - gaLastT; if (d > 0 && d < 2) gaWatched += d; }   // real watching only: no jumps
        gaLastT = t;
        while (gaNext > 0 && (gaNext <= GA_MAX || (GA_STEP2 > 0 && (GA_MAX2 === 0 || gaNext <= GA_MAX2))) && gaWatched >= gaNext) {
          if (GA.progressNaming === "name") track("progress", "video_" + gaNext + "s", videoParams());
          else track("progress", "video_progress", Object.assign(videoParams(), { seconds: gaNext }));
          const step = gaNext < GA_MAX ? GA_STEP : GA_STEP2;
          if (!step) { gaNext = Infinity; break; }   // no slower step: progress marks end here
          gaNext += step;
        }
        // video_watch: every GA_WATCH seconds of content play, with the seconds since the last report (sum = total watch time)
        while (GA_WATCH > 0 && gaWatched >= gaNextWatch) {
          track("watch", "video_watch", Object.assign(videoParams(), { watch_time: takeWatch() }));
          gaNextWatch += GA_WATCH;
        }
      });
      video.addEventListener("ended", () => { if (gaStarted && !gaEnded){ gaEnded = true; track("complete", "video_complete", Object.assign(videoParams(), { watch_time: takeWatch() })); } });
      // the reader hides the tab (switches app or tab) or leaves the page: report the seconds not yet counted
      const gaExit = type => {
        if (!gaStarted) return;
        const left = Math.floor(gaWatched) - gaReported;
        if (type === "hidden" && left <= 0) return;           // nothing new to report; the tab may come back
        if (type === "close" && gaExitSent && left <= 0) return;
        gaExitSent = true;
        track("exit", "video_exit", Object.assign(videoParams(), { exit_type: type, watch_time: takeWatch() }));
      };
      doc.addEventListener("visibilitychange", () => { if (doc.visibilityState === "hidden") gaExit("hidden"); });
      window.addEventListener("pagehide", () => gaExit("close"));
    }

    // ---------------------------------------------------------------- viewability / controls
    const prefetchObserver = new IntersectionObserver(entries => {
      if (!entries[0].isIntersecting) return;
      requestPrerollIfNeeded();
      prefetchObserver.disconnect();
    }, { rootMargin: PREROLL_PREFETCH_MARGIN, threshold: 0.01 });
    prefetchObserver.observe(container);

    const observer = new IntersectionObserver(entries => {
      viewable = entries[0].intersectionRatio >= 0.1;
      if (viewable && adsManagerReady) startAdsIfViewable();
      if (!adPlaying && !isPreroll && !contentEnded) {
        if (viewable) { if (!userPaused) video.play().catch(() => {}); }
        else if (!isFloating && !inPip()) video.pause();
      }
    }, { threshold: 0.1 });
    observer.observe(container);

    const ppOverlay = container.querySelector("#mc-playpause-overlay");
    const ppIcon = container.querySelector("#mc-pp-icon");
    const ICON_PAUSE = '<path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/>';
    const ICON_PLAY = '<path d="M8 5v14l11-7z"/>';
    const syncPPIcon = () => { if (!contentEnded) ppIcon.innerHTML = video.paused ? ICON_PLAY : ICON_PAUSE; container.classList.toggle("mc-paused", video.paused && !contentEnded); };
    ppOverlay.addEventListener("click", () => {
      if (adPlaying || isPreroll || playerKilled) return;
      if (contentEnded) {   // replay
        if (postrollPlaying) return;
        contentEnded = false; userPaused = false;
        container.classList.remove("mc-ended");
        ppOverlay.setAttribute("aria-label", "Play / Pause");
        video.currentTime = 0;
        video.play().catch(() => {});
        return;
      }
      if (video.paused) { userPaused = false; video.play().catch(() => {}); }
      else { userPaused = true; video.pause(); }
    });
    video.addEventListener("pause", syncPPIcon);
    video.addEventListener("playing", syncPPIcon);
    const liveBtn = container.querySelector("#mc-live");
    liveBtn.addEventListener("click", e => { e.stopPropagation(); if (liveBtn.classList.contains("mc-behind")) goLive(); });
    ["pause", "playing", "seeked", "durationchange"].forEach(ev => video.addEventListener(ev, updateLive));
    setInterval(updateLive, 1000);
    video.addEventListener("playing", () => {
      thumbnail.style.display = "none";
      video.style.opacity = 1;
      muteBtn.classList.add("mc-show");
    });

    const MUTE_ICON_OFF = `<svg xmlns="http://www.w3.org/2000/svg" width="${isMobile ? 17 : 20}" height="${isMobile ? 17 : 20}" fill="white" viewBox="0 0 24 24"><path d="M16.5 12A4.5 4.5 0 0014 7.97v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51A8.796 8.796 0 0021 12c0-4.28-3-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06a8.99 8.99 0 003.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z"/></svg>`;
    const MUTE_ICON_ON = `<svg xmlns="http://www.w3.org/2000/svg" width="${isMobile ? 17 : 20}" height="${isMobile ? 17 : 20}" fill="white" viewBox="0 0 24 24"><path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0014 7.97v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77 0-4.28-2.99-7.86-7-8.77z"/></svg>`;
    muteBtn.innerHTML = MUTE_ICON_OFF;
    // the ad follows the player's mute: 0 when muted, full volume otherwise
    function adVolume(mgr) { try { if (mgr) mgr.setVolume(video.muted ? 0 : 1); } catch (e) {} }
    muteBtn.onclick = () => {
      const m = !video.muted;
      video.muted = m;
      adVolume(adsManager);
      muteBtn.innerHTML = m ? MUTE_ICON_OFF : MUTE_ICON_ON;
    };
    // ---- full screen
    const fsBtn = container.querySelector("#mc-fs");
    const pipBtn = container.querySelector("#mc-pip");
    const ICON_FS = `<svg xmlns="http://www.w3.org/2000/svg" width="${isMobile ? 18 : 22}" height="${isMobile ? 18 : 22}" fill="white" viewBox="0 0 24 24"><path d="M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z"/></svg>`;
    const ICON_FS_EXIT = `<svg xmlns="http://www.w3.org/2000/svg" width="${isMobile ? 18 : 22}" height="${isMobile ? 18 : 22}" fill="white" viewBox="0 0 24 24"><path d="M5 16h3v3h2v-5H5v2zm3-8H5v2h5V5H8v3zm6 11h2v-3h3v-2h-5v5zm2-11V5h-2v5h5V8h-3z"/></svg>`;
    const canElFs = !!(container.requestFullscreen || container.webkitRequestFullscreen);
    const canVideoFs = typeof video.webkitEnterFullscreen === "function";   // iPhone: native video full screen
    function isFs() { return (doc.fullscreenElement || doc.webkitFullscreenElement) === container; }
    fsBtn.innerHTML = ICON_FS;
    if (CTRL.fullscreen !== false && (canElFs || canVideoFs)) fsBtn.classList.add("mc-show");
    fsBtn.onclick = () => {
      try {
        if (isFs()) (doc.exitFullscreen || doc.webkitExitFullscreen).call(doc);
        else if (canElFs) { const r = (container.requestFullscreen || container.webkitRequestFullscreen).call(container); if (r && r.catch) r.catch(() => {}); }
        else if (canVideoFs && !adPlaying) video.webkitEnterFullscreen();
      } catch (e) { warn("full screen not available: " + e.message); }
    };
    // L / J band: scale the video a little over the band edges (2 px at the player's current size)
    const LB_BLEED_PX = 2;
    function setLbScale() {
      if (!IS_LJ) return;
      const w = container.clientWidth || WIDTH, h = container.clientHeight || HEIGHT;
      container.style.setProperty("--lbsx", Math.min(1, LBAND_SCALE + LB_BLEED_PX / w).toFixed(5));
      container.style.setProperty("--lbsy", Math.min(1, LBAND_SCALE + LB_BLEED_PX / h).toFixed(5));
    }
    setLbScale();
    window.addEventListener("resize", setLbScale);
    function onFsChange() {
      setLbScale();
      const fs = isFs();
      container.classList.toggle("mc-fs", fs);
      fsBtn.innerHTML = fs ? ICON_FS_EXIT : ICON_FS;
      fsBtn.setAttribute("aria-label", fs ? "Exit full screen" : "Full screen");
      if (typeof syncBandSet === "function") try { syncBandSet(); } catch (e) {}
      if (adsManager) {
        try { adsManager.resize(fs ? container.clientWidth : WIDTH, fs ? container.clientHeight : HEIGHT, fs ? google.ima.ViewMode.FULLSCREEN : google.ima.ViewMode.NORMAL); } catch (e) {}
      }
    }
    doc.addEventListener("fullscreenchange", onFsChange);
    doc.addEventListener("webkitfullscreenchange", onFsChange);

    // ---- picture-in-picture (only when the player doesn't float itself)
    const canPip = (doc.pictureInPictureEnabled && typeof video.requestPictureInPicture === "function") ||
                   (typeof video.webkitSupportsPresentationMode === "function" && video.webkitSupportsPresentationMode("picture-in-picture"));
    const POP_FLOAT = CTRL.pipMode !== "browser";                     // pop-out button floats the player in the page (ads and bands stay)
    const PIP_ON = CTRL.pip !== false && !STICKY && (POP_FLOAT || canPip);
    let manualFloat = false;                                           // floating because the reader clicked the pop-out button
    function setPopState(on) {
      pipBtn.setAttribute("aria-pressed", on ? "true" : "false");
      pipBtn.setAttribute("aria-label", on ? "Put the player back" : "Pop out player");
      pipBtn.title = on ? "Put the player back" : "Pop out player";
    }
    if (POP_FLOAT) setPopState(false);
    function inPip() {
      return doc.pictureInPictureElement === video || video.webkitPresentationMode === "picture-in-picture";
    }
    function exitPip() {
      try {
        if (doc.pictureInPictureElement === video) doc.exitPictureInPicture().catch(() => {});
        else if (video.webkitPresentationMode === "picture-in-picture") video.webkitSetPresentationMode("inline");
      } catch (e) {}
    }
    pipBtn.onclick = () => {
      if (POP_FLOAT) {                                                 // floating player: toggle
        if (isFloating) { manualFloat = false; returnToInline(); }
        else { manualFloat = true; floatPlayer(); }
        setPopState(isFloating);
        log("pop-out: " + (isFloating ? "floating" : "back in the article"));
        return;
      }
      if (adPlaying || contentEnded) return;
      try {
        if (inPip()) exitPip();
        else if (typeof video.requestPictureInPicture === "function") video.requestPictureInPicture().catch(e => warn("picture-in-picture: " + e.message));
        else video.webkitSetPresentationMode("picture-in-picture");
      } catch (e) { warn("picture-in-picture not available: " + e.message); }
    };
    // live feed: no seek buttons in picture-in-picture / the system media controls
    function liveMediaSession() {
      const ms = navigator.mediaSession;
      if (!ms || !LIVE_MODE) return;
      if (!(contentIndex === 0 && contentSrc === LIVE_URL)) return;
      ["seekbackward", "seekforward", "seekto"].forEach(a => { try { ms.setActionHandler(a, null); } catch (e) {} });
      try { ms.setPositionState(); } catch (e) {}   // clears any position: no timer
    }
    video.addEventListener("playing", liveMediaSession);
    const syncPip = () => { const on = inPip(); pipBtn.setAttribute("aria-pressed", on ? "true" : "false"); container.classList.toggle("mc-in-pip", on); };
    video.addEventListener("enterpictureinpicture", () => { syncPip(); if (bandVisualOn) setBandVisual(false, true); log("picture-in-picture: band waits until the player is back"); });
    video.addEventListener("leavepictureinpicture", () => { syncPip(); if (!viewable && !isFloating && !adPlaying) video.pause(); });
    video.addEventListener("webkitpresentationmodechanged", syncPip);
    video.addEventListener("playing", () => { if (PIP_ON) pipBtn.classList.add("mc-show"); });

    closeBtn.onclick = () => {
      if (manualFloat) { manualFloat = false; returnToInline(); setPopState(false); return; }   // popped out: × just puts it back, still playing
      userDismissedFloat = true;
      returnToInline();
      if (!adPlaying) { userPaused = true; video.pause(); }
    };

    doc.addEventListener("visibilitychange", () => {
      if (doc.hidden) { if (!inPip()) video.pause(); }
      else if (!adPlaying && !isPreroll && !contentEnded && viewable && !userPaused) video.play().catch(() => {});
    });
    video.addEventListener("ended", () => {
      if (bandState === "on") hideBand();
      contentEnded = true;
      exitPip();
      if (POSTROLL_WATERFALL.length && adsLoader && !playerKilled) {
        log("video ended - postroll");
        postrollPlaying = true; postrollIndex = 0;
        requestAds("post");
      } else showEndScreen();
    });
    const ICON_REPLAY = '<path d="M12 5V1L7 6l5 5V7c3.31 0 6 2.69 6 6s-2.69 6-6 6-6-2.69-6-6H4c0 4.42 3.58 8 8 8s8-3.58 8-8-3.58-8-8-8z"/>';
    function showEndScreen() {
      if (adsLoader) { try { adsLoader.contentComplete(); } catch (e) {} }
      container.classList.add("mc-ended");
      ppIcon.innerHTML = ICON_REPLAY;
      ppOverlay.setAttribute("aria-label", "Replay");
      log("video ended - end screen");
    }

    // ================================================================ BANDS (L-band / J-band / Aston)
    // demo for the single-creative L / J band: full player-size artwork, brand message in the band area
    function demoFullBand() {
      const W = 1024, H = 576, bw = Math.round(W * (1 - LBAND_SCALE)), bh = Math.round(H * (1 - LBAND_SCALE));
      const sx = JBAND ? W - bw : 0, bx = JBAND ? 0 : bw, cx = sx + bw / 2;
      const name = JBAND ? "J-BAND" : "L-BAND";
      return '<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '">' +
        '<defs><linearGradient id="f" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#1d4ed8"/><stop offset="1" stop-color="#0b1a33"/></linearGradient></defs>' +
        '<rect width="' + W + '" height="' + H + '" fill="url(#f)"/>' +
        '<circle cx="' + cx + '" cy="' + Math.round(H * 0.22) + '" r="' + Math.round(bw * 0.24) + '" fill="none" stroke="#fbbf24" stroke-width="10"/>' +
        '<text x="' + cx + '" y="' + Math.round(H * 0.46) + '" fill="#fff" font-family="Arial" font-size="' + Math.round(bw * 0.15) + '" font-weight="700" text-anchor="middle">Demo</text>' +
        '<text x="' + cx + '" y="' + Math.round(H * 0.46 + bw * 0.17) + '" fill="#fff" font-family="Arial" font-size="' + Math.round(bw * 0.15) + '" font-weight="700" text-anchor="middle">Brand</text>' +
        '<rect x="' + bx + '" y="' + (H - bh) + '" width="' + (W - bw) + '" height="' + bh + '" fill="#0b1a33" opacity=".55"/>' +
        '<text x="' + (bx + 36) + '" y="' + Math.round(H - bh * 0.54) + '" fill="#fff" font-family="Arial" font-size="' + Math.round(bh * 0.24) + '" font-weight="700">Demo Brand Mutual Fund</text>' +
        '<text x="' + (bx + 36) + '" y="' + Math.round(H - bh * 0.24) + '" fill="#bfdbfe" font-family="Arial" font-size="' + Math.round(bh * 0.16) + '">' + name + ' - ONE CREATIVE (demo)</text>' +
        '<rect x="' + (bx + W - bw - 190) + '" y="' + Math.round(H - bh * 0.7) + '" width="160" height="' + Math.round(bh * 0.4) + '" rx="' + Math.round(bh * 0.2) + '" fill="#fbbf24"/>' +
        '<text x="' + (bx + W - bw - 110) + '" y="' + Math.round(H - bh * 0.43) + '" fill="#0b1a33" font-family="Arial" font-size="' + Math.round(bh * 0.18) + '" font-weight="700" text-anchor="middle">Learn more</text></svg>';
    }
    const svgURI = s => "data:image/svg+xml;charset=utf-8," + encodeURIComponent(s);
    const DUMMY = {
      side: svgURI('<svg xmlns="http://www.w3.org/2000/svg" width="256" height="576" viewBox="0 0 256 576"><defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1d4ed8"/><stop offset="1" stop-color="#0b1a33"/></linearGradient></defs><rect width="256" height="576" fill="url(#g)"/><circle cx="128" cy="150" r="62" fill="none" stroke="#fbbf24" stroke-width="10"/><path d="M98 168 L120 140 L138 156 L162 124" fill="none" stroke="#fbbf24" stroke-width="10" stroke-linecap="round" stroke-linejoin="round"/><text x="128" y="276" fill="#fff" font-family="Arial" font-size="34" font-weight="700" text-anchor="middle">Demo</text><text x="128" y="316" fill="#fff" font-family="Arial" font-size="34" font-weight="700" text-anchor="middle">Brand</text><text x="128" y="362" fill="#bfdbfe" font-family="Arial" font-size="20" text-anchor="middle">Invest smarter</text><rect x="40" y="410" width="176" height="56" rx="28" fill="#fbbf24"/><text x="128" y="446" fill="#0b1a33" font-family="Arial" font-size="22" font-weight="700" text-anchor="middle">Learn more</text><text x="128" y="540" fill="#93c5fd" font-family="Arial" font-size="16" text-anchor="middle">L-BAND SIDE (demo)</text></svg>'),
      bottom: svgURI('<svg xmlns="http://www.w3.org/2000/svg" width="768" height="144" viewBox="0 0 768 144"><rect width="768" height="144" fill="#0b1a33"/><rect width="10" height="144" fill="#fbbf24"/><text x="40" y="66" fill="#fff" font-family="Arial" font-size="38" font-weight="700">Demo Brand Mutual Fund</text><text x="40" y="106" fill="#bfdbfe" font-family="Arial" font-size="24">Start a SIP from ₹500 · L-BAND BOTTOM (demo)</text><rect x="582" y="42" width="156" height="60" rx="30" fill="#fbbf24"/><text x="660" y="81" fill="#0b1a33" font-family="Arial" font-size="24" font-weight="700" text-anchor="middle">Start now</text></svg>'),
      full: svgURI(demoFullBand()),
      aston: svgURI('<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="116" viewBox="0 0 1024 116"><defs><linearGradient id="a" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#0b1a33"/><stop offset="1" stop-color="#1d4ed8"/></linearGradient></defs><rect width="1024" height="116" fill="url(#a)"/><rect width="12" height="116" fill="#fbbf24"/><text x="44" y="56" fill="#fff" font-family="Arial" font-size="36" font-weight="700">Demo Brand Home Loans</text><text x="44" y="94" fill="#bfdbfe" font-family="Arial" font-size="24">Rates from 8.35% p.a. · ASTON BAND (demo)</text><rect x="800" y="30" width="190" height="56" rx="28" fill="#fbbf24"/><text x="895" y="67" fill="#0b1a33" font-family="Arial" font-size="24" font-weight="700" text-anchor="middle">Apply now</text></svg>')
    };
    if (JBAND) { DUMMY.side = DUMMY.side.replace("L-BAND", "J-BAND"); DUMMY.bottom = DUMMY.bottom.replace("L-BAND", "J-BAND"); }
    const DEMO_CLICK = "https://example.com/?utm_source=n18_band_demo";

    // one entry per panel: element + GAM ad unit + size
    const sz = v => Array.isArray(v) && v.length === 2 && Number(v[0]) > 0 && Number(v[1]) > 0 ? [Number(v[0]), Number(v[1])] : null;
    const FULL_DESIGN = sz(LB.fullDesign) || [670, 376];
    // two possible sets of panels: "lj" (L / J band) and "aston"; which one shows depends on full screen (see activeBandSet)
    const ljPanels = !IS_LJ ? [] : LB_SINGLE
      ? [{ key: "full", set: "lj", el: container.querySelector("#mc-lb-full"), adUnit: String(LB.fullAdUnit || "").trim(),
           sizes: LB.full1x1 === false ? [FULL_DESIGN] : [FULL_DESIGN, [1, 1]], design: FULL_DESIGN }]
      : [
          { key: "side", set: "lj", el: container.querySelector("#mc-lb-side"), adUnit: String(LB.sideAdUnit || "").trim(), sizes: [sz(LB.sideSize)].filter(Boolean), design: sz(LB.sideSize) },
          { key: "bottom", set: "lj", el: container.querySelector("#mc-lb-bottom"), adUnit: String(LB.bottomAdUnit || "").trim(), sizes: [sz(LB.bottomSize)].filter(Boolean), design: sz(LB.bottomSize) }
        ];
    const astonPanels = HAS_ASTON
      ? [{ key: "aston", set: "aston", el: (belowWrap || container).querySelector("#mc-aston"), adUnit: String(AS.adUnit || "").trim(), sizes: [sz(AS.size)].filter(Boolean), design: sz(AS.size) }]
      : [];
    const bandPanels = ljPanels.concat(astonPanels);
    const BAND_USES_GAM = bandPanels.length > 0 && !BAND_DEMO;
    // which band should show right now: L / J (always, or only in full screen), Aston, or none
    function activeBandSet() {
      if (BAND_TYPE === "aston") return "aston";
      if (!IS_LJ) return null;
      if (!LJ_FS_ONLY) return "lj";
      return isFs() ? "lj" : ASTON_WHEN_SMALL ? "aston" : null;
    }

    let bandState = "idle";   // idle | loading | on   (the timing; which band shows is bandSet)
    let bandSet = null, bandSwitching = false;
    let bandVisualOn = false, bandIdleMs = 0, bandOnMs = 0, bandShows = 0, bandAttempts = 0;
    let gptSlots = [], gptDisplayed = false, gptPending = null;

    function buildBand() {
      if (!bandPanels.length) { bandRoot.style.display = "none"; return; }
      if (BAND_DEMO) {
        bandPanels.forEach(p => {
          const a = doc.createElement("a");
          a.href = DEMO_CLICK; a.target = "_blank"; a.rel = "noopener sponsored";
          const img = doc.createElement("img");
          img.src = DUMMY[p.key]; img.alt = "Advertisement"; img.draggable = false;
          a.appendChild(img);
          p.el.appendChild(a);
        });
        return;
      }
      window.googletag = window.googletag || { cmd: [] };
      if (!window.googletag.apiReady && !doc.querySelector('script[src*="securepubads.g.doubleclick.net/tag/js/gpt.js"]')) {
        const s = doc.createElement("script");
        s.async = true; s.crossOrigin = "anonymous";
        s.src = "https://securepubads.g.doubleclick.net/tag/js/gpt.js";
        doc.head.appendChild(s);
      }
      bandPanels.forEach(p => {
        p.bufs = [];
        for (let i = 0; i < (BAND_REFRESH_MS ? 2 : 1); i++) {   // refresh on: a second slot loads behind, so an empty refresh never blanks the band
          const d = doc.createElement("div");
          d.id = "n18-band-" + p.key + (i ? "-b" : "");
          d.className = "mc-band-gpt" + (i ? " mc-back" : "");
          p.el.appendChild(d);
          p.bufs.push({ div: d, slot: null, displayed: false });
        }
        p.cur = 0;
        p.divId = p.bufs[0].div.id;
      });
      googletag.cmd.push(() => {
        const pa = googletag.pubads();
        bandPanels.forEach(p => {
          if (!p.adUnit || !p.sizes.length) { warn("band panel '" + p.key + "' has no ad unit / size in the CMS"); return; }
          p.bufs.forEach(bf => {
            const slot = googletag.defineSlot(p.adUnit, p.sizes.length === 1 ? p.sizes[0] : p.sizes, bf.div.id);
            bf.slot = slot;
            if (!slot) { warn("could not define band slot " + p.adUnit); return; }
            slot.addService(pa);
            slot.setTargeting("format", p.set === "aston" ? "aston" : BAND_TYPE).setTargeting("band_mode", p.set === "aston" ? (ASTON_BELOW ? "below" : "strip") : LB_SINGLE ? "single" : "split")
              .setTargeting("band_screen", LJ_FS_ONLY ? (p.set === "lj" ? "fullscreen" : "small") : "any").setTargeting("device", DEVICE).setTargeting("site", String(site.id || ""));
            gptSlots.push(slot);
          });
          p.slot = p.bufs[0].slot;
        });
        pa.addEventListener("slotRenderEnded", onGptRendered);
        pa.addEventListener("slotRenderEnded", e => {
          if (e.isEmpty) return;
          for (const p of bandPanels) { const bf = (p.bufs || []).find(x => x.slot === e.slot); if (bf) { fitCreative(p, e.size, bf.div); break; } }
        });
        googletag.enableServices();
      });
    }

    // Scale each band creative onto its panel, whatever size it was made at (e.g. 360x50 into a 340 px wide Aston strip,
    // 670x376 behind the whole player). Single L / J: cover, pinned to the band corner. Others: fit, centred.
    function fitCreative(p, reported, box) {
      box = box || (p.el && p.el.querySelector(".mc-band-gpt"));
      const real = sz(reported) && reported[0] > 10 && reported[1] > 10 ? sz(reported) : null;   // 1x1 = no real size reported
      const cs = real || p.design;
      if (!box || !cs) return;
      const apply = () => {
        const pw = p.el.clientWidth, ph = p.el.clientHeight;
        if (!pw || !ph) return;
        box.style.width = cs[0] + "px"; box.style.height = cs[1] + "px";
        if (p.key === "full") box.style.transform = "scale(" + Math.max(pw / cs[0], ph / cs[1]).toFixed(4) + ")";
        else {
          box.style.position = "absolute"; box.style.left = "50%"; box.style.top = "50%"; box.style.transformOrigin = "center";
          box.style.transform = "translate(-50%, -50%) scale(" + Math.min(pw / cs[0], ph / cs[1]).toFixed(4) + ")";
        }
      };
      apply();
      if (window.ResizeObserver) { if (box.__ro) box.__ro.disconnect(); box.__ro = new ResizeObserver(apply); box.__ro.observe(p.el); }
      log("band creative " + cs.join("x") + " fitted to the " + p.key + " panel (" + p.el.clientWidth + "x" + p.el.clientHeight + ")");
    }

    // asks GAM only for the slots of one set (the band being shown)
    // back = true: load into the hidden second slot of each panel (refresh), so the creative on screen stays until a new one comes back
    function requestBandAds(set, cb, back) {
      const bufs = bandPanels.filter(x => x.set === set && x.bufs).map(x => x.bufs[back ? 1 - x.cur : x.cur]).filter(bf => bf && bf.slot);
      if (!bufs.length) { log("band: GPT not available"); cb(0, []); return; }
      const slots = bufs.map(bf => bf.slot);
      const p = { left: slots.length, filled: 0, filledSlots: [], done: false, cb, slots };
      p.timer = setTimeout(() => finishGpt(p, "timeout"), 2500);
      gptPending = p;
      googletag.cmd.push(() => {
        const pa = googletag.pubads();
        const fresh = bufs.filter(bf => !bf.displayed);
        fresh.forEach(bf => { bf.displayed = true; googletag.display(bf.slot.getSlotElementId()); });
        const initialOff = pa.isInitialLoadDisabled && pa.isInitialLoadDisabled();
        const again = bufs.filter(bf => fresh.indexOf(bf) < 0).map(bf => bf.slot);
        if (initialOff && fresh.length) pa.refresh(fresh.map(bf => bf.slot));
        if (again.length) pa.refresh(again);
      });
    }
    // single L / J creative: only GAM line items (L-shaped creatives booked for it) count; AdX / open-auction backfill has no line item
    const DIRECT_ONLY = LB_SINGLE && LB.fullDirectOnly !== false;
    const fullSlot = s => bandPanels.some(x => x.key === "full" && (x.bufs || []).some(bf => bf.slot === s));
    function acceptFill(e) {
      if (e.isEmpty) return false;
      if (DIRECT_ONLY && fullSlot(e.slot) && (e.isBackfill || e.lineItemId == null)) {
        log("band: programmatic fill on the single L/J creative ignored (it would sit behind the video)");
        try { const d = doc.getElementById(e.slot.getSlotElementId()); if (d) d.style.visibility = "hidden"; } catch (x) {}
        return false;
      }
      try { const d = doc.getElementById(e.slot.getSlotElementId()); if (d) d.style.visibility = ""; } catch (x) {}
      return true;
    }
    function onGptRendered(e) {
      const p = gptPending;
      if (!p || p.done || p.slots.indexOf(e.slot) < 0) return;
      if (acceptFill(e)) { p.filled++; p.filledSlots.push(e.slot); }
      if (--p.left <= 0) finishGpt(p, "rendered");
    }
    function finishGpt(p, why) {
      if (!p || p.done) return;
      p.done = true;
      clearTimeout(p.timer);
      if (gptPending === p) gptPending = null;
      log("band GAM result: " + p.filled + " filled (" + why + ")");
      p.cb(p.filled, p.filledSlots);
    }

    function setBandVisual(on, instant) {
      if (!bandPanels.length || bandVisualOn === on || (on && !bandSet)) return;
      bandVisualOn = on;
      if (instant) { container.classList.add("mc-band-instant"); if (belowWrap) belowWrap.classList.add("mc-band-instant"); }
      if (bandSet === "lj") container.classList.toggle("mc-lband-on", on);
      else if (bandSet === "aston" && belowWrap) { belowWrap.classList.toggle("mc-on", on); container.classList.toggle("mc-aston-below-on", on); belowWrap.setAttribute("aria-hidden", on ? "false" : "true"); placeBelowWrap(); }
      else if (bandSet === "aston") container.classList.toggle("mc-aston-on", on);
      bandRoot.setAttribute("aria-hidden", on && bandSet === "lj" ? "false" : "true");
      if (instant) { void container.offsetWidth; container.classList.remove("mc-band-instant"); if (belowWrap) belowWrap.classList.remove("mc-band-instant"); }
    }
    function showBand() { bandState = "on"; bandOnMs = 0; bandShows++; setBandVisual(true); log("band shown (" + bandShows + ", " + (bandSet === "lj" ? BAND_TYPE : "aston" + (ASTON_BELOW ? " below" : "")) + ")"); }
    function hideBand(instant) { bandState = "idle"; bandIdleMs = 0; setBandVisual(false, instant); }
    function startBandCycle() {
      const set = activeBandSet();
      if (!set) return;
      bandAttempts++;
      bandSet = set;
      if (!BAND_USES_GAM) { showBand(); return; }
      bandState = "loading";
      requestBandAds(set, filled => {
        if (bandState !== "loading" || bandSet !== set) return;
        if (filled > 0) showBand();
        else { bandState = "idle"; bandIdleMs = 0; log("band skipped: no fill"); }
      });
    }
    // full screen changed while a band is on: swap to the band for the new size (or none), in the same "on" period
    function syncBandSet() {
      if (bandState !== "on" || !bandPanels.length) return;
      const want = activeBandSet();
      if (want === bandSet) return;
      setBandVisual(false, true);
      bandSet = want;
      if (!want) { log("band hidden: not shown at this size"); return; }
      if (!BAND_USES_GAM) { if (!adPlaying) setBandVisual(true); return; }
      bandSwitching = true;
      requestBandAds(want, filled => {
        bandSwitching = false;
        if (bandState === "on" && bandSet === want && filled > 0 && !adPlaying) { setBandVisual(true); log("band switched to " + want); }
      });
    }

    // always-on band: new creatives in the same slots while it stays on screen (counted only while content plays and the player is in view)
    let bandRefreshing = false, bandRefreshes = 0;
    function refreshBand() {
      const set = bandSet;
      bandRefreshing = true; bandOnMs = 0; bandRefreshes++;
      const panels = bandPanels.filter(x => x.set === set && x.bufs && x.bufs.length === 2);
      panels.forEach(x => { const bf = x.bufs[1 - x.cur]; try { bf.slot && bf.slot.setTargeting("n18_refresh", String(Math.min(bandRefreshes, 10))); } catch (e) {} });
      log("band refresh " + bandRefreshes);
      requestBandAds(set, (filled, filledSlots) => {
        bandRefreshing = false;
        let swapped = 0;
        panels.forEach(x => {
          const back = x.bufs[1 - x.cur];
          if (filledSlots.indexOf(back.slot) < 0) return;   // nothing came back for this panel: its last creative stays on screen
          x.bufs[x.cur].div.classList.add("mc-back");
          back.div.classList.remove("mc-back");
          x.cur = 1 - x.cur; x.slot = back.slot; x.divId = back.div.id;
          swapped++;
        });
        log(swapped ? "band refresh: new creative in " + swapped + " panel(s)" : "band refresh: no fill - last creative stays");
      }, true);
    }

    // ================================================================ MIDROLL SCHEDULE
    let midrollEnabled = MIDROLL_WATERFALL.length > 0;
    let midClockMs = 0, midBreaks = 0;

    function contentRunning() {
      return !playerKilled && !isPreroll && !adPlaying && !video.paused && !video.ended && ((viewable && !doc.hidden) || inPip());
    }

    let lastTick = performance.now();
    function tick() {
      const now = performance.now();
      const dt = Math.min(now - lastTick, 1000);
      lastTick = now;

      if (adPlaying) { setBandVisual(false, true); return; }
      if (!contentRunning()) return;

      // band: picture-in-picture can only show the video, so the band waits (hidden, timers paused) until the viewer is back
      if (bandPanels.length && inPip()) { if (bandVisualOn) setBandVisual(false, true); }
      else if (bandPanels.length) {
        if (bandState === "on") {
          syncBandSet();
          if (!bandVisualOn && bandSet && !bandSwitching) setBandVisual(true);
          bandOnMs += dt;
          if (!BAND_ALWAYS && bandOnMs >= BAND_DURATION_MS) hideBand();
          else if (BAND_REFRESH_MS && BAND_USES_GAM && !bandSwitching && !bandRefreshing && bandVisualOn && bandOnMs >= BAND_REFRESH_MS) refreshBand();
        } else if (bandState === "idle" && !midrollPlaying && activeBandSet() && bandAttempts < (BAND_ALWAYS ? BAND_ALWAYS_TRIES : BAND_MAX_SHOWS)) {
          bandIdleMs += dt;
          if (bandIdleMs >= (bandAttempts === 0 ? BAND_FIRST_MS : BAND_ALWAYS ? BAND_RETRY_MS : BAND_REPEAT_MS)) startBandCycle();
        }
      }

      // midroll (counts content play time; waits for a band to finish)
      if (midrollEnabled && !midrollPlaying && midBreaks < MID_MAX_BREAKS) {
        midClockMs += dt;
        const due = midBreaks === 0 ? MID_FIRST_MS : MID_REPEAT_MS;
        if (midClockMs >= due && (bandState === "idle" || (BAND_ALWAYS && bandState === "on"))) {   // an always-on band never "finishes": it hides for the break
          midBreaks++;
          midClockMs = 0;
          midrollPlaying = true;
          midrollIndex = 0;
          log("midroll break " + midBreaks + (MID_MAX_BREAKS === Infinity ? "" : "/" + MID_MAX_BREAKS));
          requestAds("mid");
        }
      }
    }

    // safety net: content should play whenever nothing else is on screen
    setInterval(() => {
      if (playerKilled || adPlaying || isPreroll || userPaused || midrollPlaying) return;
      if (contentEnded || !video.paused || video.ended) return;
      if ((!viewable || doc.hidden) && !inPip()) return;
      resumeContent();
    }, 1500);

    buildBand();
    setInterval(tick, 200);
    if (!PREROLL_WATERFALL.length) { isPreroll = false; }

    // read-only state for debugging / QA
    window.N18Player = {
      site: site.id, device: DEVICE,
      state: () => ({ isPreroll, adPlaying, midrollPlaying, postrollPlaying, ended: contentEnded, midBreaks, band: bandState, bandShows, bandAttempts, floating: isFloating, fullscreen: isFs(), pip: inPip(), paused: video.paused, src: contentSrc,
        source: LIVE_MODE ? (contentIndex === 0 && contentFailures < CONTENT_VIDEOS.length ? "live feed" : "live feed down - backup playing, rechecking every " + Math.round(LIVE_PROBE_MS / 1000) + " s") : "content videos",
        live: (() => { const L = liveInfo(); return L.live ? { edge: L.edge, behindS: L.edge != null ? Math.round(L.edge - video.currentTime) : null } : false; })(),
        headerBidding: PB_ON ? { bidders: PB_BIDS.map(b => b.bidder), timeoutMs: PB_TIMEOUT_MS, rolls: PB_ROLLS, last: hbLast } : "off" }),
      showBand: () => { if (bandPanels.length && bandState === "idle") startBandCycle(); },
      bandSet: () => bandSet,
      hideBand: () => { if (bandState === "on") hideBand(); }
    };
  }
})();