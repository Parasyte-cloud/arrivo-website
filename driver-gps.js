// Live location for the web driver app (PWA).
//
// The native ArrivoDriver app already reports the driver's position to
// PATCH /api/drivers/location. The web driver app did not, so a trip run from
// driver.html showed no moving car to the rider. This file closes that gap.
//
// What it does
//   - mode "trip": the driver holds an accepted or running trip. Position goes up every 8 s
//     (the rider's page polls every 8 s) and the screen is kept awake.
//   - mode "idle": the driver is online with no trip. Position goes up every 20 s, so dispatch
//     knows who is close. Same cadence as the native app.
//   - mode "off": offline or signed out. Nothing is read, nothing is sent, the GPS is released.
//
// What a browser cannot do
//   A web page cannot read the GPS once the phone is locked or the app is in the background.
//   So the driver app tells the driver to keep the screen on during a trip, and asks the
//   browser for a screen wake lock so the screen does not dim on its own.
//   The native app can report in the background. This one is honest about the difference.
//
// Privacy: the position is sent only to api.ridearrivo.com with the driver's own token,
// only while online, and stops the moment the driver goes offline, signs out or loses the session.
(function (root) {
  "use strict";

  var TRIP_MS = 8000;
  var IDLE_MS = 20000;
  var HEARTBEAT_MAX_FIX_AGE_MS = 90000; // a still phone may not get new fixes; resend a recent one, never an old one
  var MIN_ACCURACY_M = 150;             // a worse fix is a cell-tower guess, not a car position

  function intervalFor(mode) { return mode === "trip" ? TRIP_MS : mode === "idle" ? IDLE_MS : 0; }

  // Position -> the body the server expects. Speed arrives in m/s and the server reads km/h.
  // Anything that is not a finite number is left out so the server stores null, not NaN.
  function toPayload(fix) {
    var out = { lat: fix.lat, lng: fix.lng };
    if (Number.isFinite(fix.accuracy) && fix.accuracy >= 0) out.accuracy = Math.round(fix.accuracy);
    if (Number.isFinite(fix.speed) && fix.speed >= 0) out.speed = Math.round(fix.speed * 3.6 * 10) / 10;
    if (Number.isFinite(fix.heading) && fix.heading >= 0 && fix.heading <= 360) out.heading = Math.round(fix.heading);
    return out;
  }

  function validFix(fix) {
    return !!fix && typeof fix.lat === "number" && typeof fix.lng === "number" &&
      Number.isFinite(fix.lat) && Number.isFinite(fix.lng) && Math.abs(fix.lat) <= 90 && Math.abs(fix.lng) <= 180;
  }

  function fromGeolocation(pos, now) {
    var c = (pos && pos.coords) || {};
    return { lat: c.latitude, lng: c.longitude, accuracy: c.accuracy, speed: c.speed, heading: c.heading, ts: now };
  }

  // Words for the driver. One place so the screen, the tests and support all say the same thing.
  var MESSAGES = {
    off: "",
    starting: "Finding your GPS position…",
    sharing: "Sharing your live location with the rider.",
    weak: "GPS signal is weak. Move to an open area or check Location is on.",
    offline: "Can't reach RideArrivo. Retrying, your location is not reaching the rider.",
    denied: "Location is blocked. Riders cannot see you. Allow Location for this site in your browser settings, then reopen the app.",
    unsupported: "This browser cannot share location. Use Chrome or Safari, or the ArrivoDriver app.",
    ended: "Your session ended. Please sign in again.",
    rejected: "RideArrivo could not accept your location. Complete your driver profile first."
  };

  // env is injectable so the same code runs in the browser and in tests.
  function create(opts) {
    opts = opts || {};
    var env = opts.env || root;
    var nav = env.navigator || {};
    var geo = opts.geo || nav.geolocation;
    var doc = env.document;
    var now = opts.now || function () { return Date.now(); };
    var setTimer = opts.setInterval || env.setInterval.bind(env);
    var clearTimer = opts.clearInterval || env.clearInterval.bind(env);
    var doFetch = opts.fetch || (env.fetch && env.fetch.bind(env));
    var apiBase = opts.apiBase || "";

    var mode = "off", status = "off", detail = "";
    var watchId = null, timer = null, wakeLock = null, inFlight = false;
    var lastFix = null, lastSentTs = 0, lastSentAt = 0, failures = 0;
    var listeners = [];

    function emit(next) {
      if (next === status) return;
      status = next; detail = MESSAGES[next] || "";
      if (opts.onStatus) { try { opts.onStatus(status, detail); } catch (e) { /* a broken screen must not stop tracking */ } }
      listeners.forEach(function (fn) { try { fn(status, detail); } catch (e) { /* same */ } });
    }

    function releaseWakeLock() {
      if (wakeLock && wakeLock.release) { try { wakeLock.release(); } catch (e) { /* already released */ } }
      wakeLock = null;
    }
    function acquireWakeLock() {
      if (mode !== "trip" || wakeLock || !nav.wakeLock || !nav.wakeLock.request) return;
      if (doc && doc.visibilityState && doc.visibilityState !== "visible") return; // the browser refuses while hidden
      nav.wakeLock.request("screen").then(function (lock) {
        if (mode !== "trip") { try { lock.release(); } catch (e) { /* ignore */ } return; }
        wakeLock = lock;
        if (lock.addEventListener) lock.addEventListener("release", function () { if (wakeLock === lock) wakeLock = null; });
      }).catch(function () { /* low battery or not allowed: the driver is still told to keep the screen on */ });
    }

    function onPosition(pos) {
      var fix = fromGeolocation(pos, now());
      if (!validFix(fix)) return;
      lastFix = fix;
      if (Number.isFinite(fix.accuracy) && fix.accuracy > MIN_ACCURACY_M) { emit("weak"); return; }
      if (status === "starting" || status === "weak") tick(); // first good fix goes up straight away
    }
    function onGeoError(err) {
      var code = err && err.code;
      if (code === 1) { stopWatch(); emit("denied"); return; }
      // 2 = position unavailable, 3 = timeout. Keep trying; say so only if nothing has ever worked.
      if (!lastFix || now() - lastFix.ts > HEARTBEAT_MAX_FIX_AGE_MS) emit("weak");
    }

    function startWatch() {
      if (watchId !== null) return;
      if (!geo || !geo.watchPosition) { emit("unsupported"); return; }
      emit("starting");
      watchId = geo.watchPosition(onPosition, onGeoError, { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 });
    }
    function stopWatch() {
      if (watchId !== null && geo && geo.clearWatch) { try { geo.clearWatch(watchId); } catch (e) { /* ignore */ } }
      watchId = null;
    }

    function tick() {
      if (mode === "off" || inFlight || !lastFix) return;
      var t = now();
      var fresh = lastFix.ts > lastSentTs;
      var heartbeat = !fresh && t - lastFix.ts <= HEARTBEAT_MAX_FIX_AGE_MS && t - lastSentAt >= intervalFor(mode);
      if (!fresh && !heartbeat) {
        if (t - lastFix.ts > HEARTBEAT_MAX_FIX_AGE_MS && status === "sharing") emit("weak");
        return;
      }
      if (Number.isFinite(lastFix.accuracy) && lastFix.accuracy > MIN_ACCURACY_M) return;
      var token = opts.getToken && opts.getToken();
      if (!token || !doFetch) return;
      var sending = lastFix;
      inFlight = true;
      doFetch(apiBase + "/api/drivers/location", {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
        body: JSON.stringify(toPayload(sending))
      }).then(function (res) {
        inFlight = false;
        if (mode === "off") return;
        if (res.ok) { failures = 0; lastSentTs = sending.ts; lastSentAt = now(); emit("sharing"); return; }
        if (res.status === 401) { setMode("off"); emit("ended"); if (opts.onAuthLost) opts.onAuthLost(); return; }
        if (res.status === 403 || res.status === 404) { setMode("off"); emit("rejected"); return; }
        failures++; if (failures >= 2) emit("offline");
      }).catch(function () {
        inFlight = false;
        failures++; if (failures >= 2 && mode !== "off") emit("offline");
      });
    }

    function onVisibility() {
      if (!doc || doc.visibilityState !== "visible" || mode === "off") return;
      acquireWakeLock();
      tick();
    }
    var visibilityBound = false;
    function bindVisibility() {
      if (visibilityBound || !doc || !doc.addEventListener) return;
      doc.addEventListener("visibilitychange", onVisibility);
      visibilityBound = true;
    }

    function setMode(next) {
      if (next !== "off" && next !== "idle" && next !== "trip") next = "off";
      if (next === mode) return;
      var wasOff = mode === "off";
      mode = next;
      if (timer) { clearTimer(timer); timer = null; }
      if (mode === "off") {
        stopWatch(); releaseWakeLock();
        lastFix = null; lastSentTs = 0; lastSentAt = 0; failures = 0; inFlight = false;
        status = "off"; detail = "";
        if (opts.onStatus) { try { opts.onStatus("off", ""); } catch (e) { /* ignore */ } }
        return;
      }
      bindVisibility();
      if (wasOff) startWatch();
      timer = setTimer(tick, intervalFor(mode));
      if (mode === "trip") acquireWakeLock(); else releaseWakeLock();
      tick();
    }

    return {
      setMode: setMode,
      getMode: function () { return mode; },
      getStatus: function () { return { status: status, message: detail }; },
      onStatus: function (fn) { listeners.push(fn); }
    };
  }

  var api = { create: create, toPayload: toPayload, validFix: validFix, intervalFor: intervalFor, MESSAGES: MESSAGES, TRIP_MS: TRIP_MS, IDLE_MS: IDLE_MS, MIN_ACCURACY_M: MIN_ACCURACY_M };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.ArrivoGps = api;
})(typeof window !== "undefined" ? window : globalThis);
