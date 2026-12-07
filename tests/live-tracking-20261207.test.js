// Live tracking: driver GPS reporting from the web app and the rider's live map.
// Run: node --test tests/*.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ROOT = path.join(__dirname, "..");
const read = f => fs.readFileSync(path.join(ROOT, f), "utf8");
const GPS = require("../driver-gps.js");
const MAP = require("../track-map.js");

// A fake browser: geolocation you can drive by hand, a fetch that records calls, a clock you control.
function rig({ fetchStatus = 200, wake = true } = {}) {
  const calls = [], timers = [], status = [];
  let t = 1_000_000, watchCb = null, watchErr = null, cleared = false, wakeReleased = 0, wakeRequested = 0;
  const geo = { watchPosition: (ok, err) => { watchCb = ok; watchErr = err; return 7; }, clearWatch: () => { cleared = true; } };
  const env = {
    navigator: { geolocation: geo, wakeLock: wake ? { request: async () => { wakeRequested++; return { release: () => { wakeReleased++; }, addEventListener() {} }; } } : undefined },
    document: { visibilityState: "visible", addEventListener() {} },
  };
  let fs_ = fetchStatus;
  const g = GPS.create({
    env, geo, apiBase: "https://api.test", getToken: () => "tok_abc",
    now: () => t, onStatus: s => status.push(s),
    setInterval: fn => { timers.push(fn); return timers.length; }, clearInterval: () => {},
    fetch: async (url, init) => { calls.push({ url, init, body: JSON.parse(init.body) }); if (fs_ === "throw") throw new Error("net"); return { ok: fs_ >= 200 && fs_ < 300, status: fs_ }; },
  });
  const fix = (lat, lng, extra = {}) => watchCb({ coords: { latitude: lat, longitude: lng, accuracy: 12, speed: 8.5, heading: 90, ...extra } });
  return { g, calls, status, fix, tick: async () => { timers[timers.length - 1](); await new Promise(r => setImmediate(r)); }, advance: ms => { t += ms; }, setFetch: v => { fs_ = v; }, get cleared() { return cleared; }, get wake() { return { wakeRequested, wakeReleased }; }, err: c => watchErr({ code: c }) };
}
const flush = () => new Promise(r => setImmediate(r));

test("payload: speed becomes km/h, junk values are left out, coordinates are kept", () => {
  assert.deepEqual(GPS.toPayload({ lat: 6.5, lng: 3.4, accuracy: 11.6, speed: 10, heading: 181.4 }), { lat: 6.5, lng: 3.4, accuracy: 12, speed: 36, heading: 181 });
  assert.deepEqual(GPS.toPayload({ lat: 6.5, lng: 3.4, accuracy: NaN, speed: null, heading: -1 }), { lat: 6.5, lng: 3.4 });
  assert.equal(GPS.validFix({ lat: 91, lng: 0 }), false);
  assert.equal(GPS.validFix({ lat: 6.5, lng: 3.4 }), true);
});

test("a trip reports every 8 seconds and idle every 20, matching the rider's poll and the native app", () => {
  assert.equal(GPS.intervalFor("trip"), 8000); assert.equal(GPS.intervalFor("idle"), 20000); assert.equal(GPS.intervalFor("off"), 0);
});

test("off mode reads no GPS and sends nothing", async () => {
  const r = rig(); r.g.setMode("off");
  assert.equal(r.calls.length, 0); assert.equal(r.g.getStatus().status, "off");
});

test("going online starts the GPS, and the first good fix is sent at once with the driver's token", async () => {
  const r = rig(); r.g.setMode("idle");
  assert.equal(r.g.getStatus().status, "starting");
  r.fix(6.4281, 3.4219); await flush();
  assert.equal(r.calls.length, 1);
  assert.equal(r.calls[0].url, "https://api.test/api/drivers/location");
  assert.equal(r.calls[0].init.method, "PATCH");
  assert.equal(r.calls[0].init.headers.Authorization, "Bearer tok_abc");
  assert.deepEqual(r.calls[0].body, { lat: 6.4281, lng: 3.4219, accuracy: 12, speed: 30.6, heading: 90 });
  assert.equal(r.g.getStatus().status, "sharing");
});

test("a weak fix (cell-tower guess) is never sent as the car's position", async () => {
  const r = rig(); r.g.setMode("trip");
  r.fix(6.4, 3.4, { accuracy: 900 }); await flush();
  assert.equal(r.calls.length, 0); assert.equal(r.g.getStatus().status, "weak");
  r.fix(6.4, 3.4, { accuracy: 20 }); await flush();
  assert.equal(r.calls.length, 1); assert.equal(r.g.getStatus().status, "sharing");
});

test("the same fix is not re-sent on every tick, but a recent one is resent as a heartbeat, an old one is not", async () => {
  const r = rig(); r.g.setMode("trip");
  r.fix(6.4, 3.4); await flush(); assert.equal(r.calls.length, 1);
  await r.tick(); assert.equal(r.calls.length, 1, "no spam right after a send");
  r.advance(9000); await r.tick(); assert.equal(r.calls.length, 2, "heartbeat so the rider sees the update time move");
  r.advance(120000); await r.tick(); assert.equal(r.calls.length, 2, "a 2 minute old fix is never presented as fresh");
  assert.equal(r.g.getStatus().status, "weak");
});

test("a denied permission stops the GPS and tells the driver what to do", () => {
  const r = rig(); r.g.setMode("idle"); r.err(1);
  assert.equal(r.g.getStatus().status, "denied");
  assert.match(r.g.getStatus().message, /Allow Location/);
  assert.equal(r.cleared, true);
});

test("an expired session (401) stops everything and hands control back to sign-in", async () => {
  let lost = 0;
  const r = rig({ fetchStatus: 401 });
  const g2 = GPS.create({ env: { navigator: { geolocation: { watchPosition: ok => { r.cb = ok; return 1; }, clearWatch() {} } }, document: {} }, getToken: () => "t", apiBase: "", now: () => 5, setInterval: () => 1, clearInterval() {}, fetch: async () => ({ ok: false, status: 401 }), onAuthLost: () => lost++ });
  g2.setMode("trip"); r.cb({ coords: { latitude: 6.4, longitude: 3.4, accuracy: 5 } }); await flush();
  assert.equal(lost, 1); assert.equal(g2.getMode(), "off");
});

test("network trouble is reported only after two failures and recovers on its own", async () => {
  const r = rig({ fetchStatus: "throw" }); r.g.setMode("trip");
  r.fix(6.4, 3.4); await flush();
  assert.notEqual(r.g.getStatus().status, "offline", "one blip is not an outage");
  r.advance(1000); r.fix(6.4001, 3.4); await flush();
  assert.equal(r.g.getStatus().status, "offline");
  r.setFetch(200); r.advance(1000); r.fix(6.4002, 3.4); await r.tick();
  assert.equal(r.g.getStatus().status, "sharing");
});

test("a trip keeps the screen awake, and going offline releases both the screen lock and the GPS", async () => {
  const r = rig(); r.g.setMode("trip"); await flush();
  assert.equal(r.wake.wakeRequested, 1);
  r.g.setMode("off"); await flush();
  assert.equal(r.wake.wakeReleased, 1); assert.equal(r.cleared, true);
});

test("a browser with no geolocation says so instead of pretending to share", () => {
  const g = GPS.create({ env: { navigator: {}, document: {} }, geo: null, getToken: () => "t", now: () => 1, setInterval: () => 1, clearInterval() {}, fetch: async () => ({ ok: true }) });
  g.setMode("idle"); assert.equal(g.getStatus().status, "unsupported");
});

// ───────────── rider map ─────────────
test("distance and bearing are right on a known Lagos pair", () => {
  const a = { lat: 6.4281, lng: 3.4219 }, b = { lat: 6.5244, lng: 3.3792 }; // Victoria Island to Yaba, about 11.5 km
  const d = MAP.distanceM(a, b); assert.ok(d > 11000 && d < 12500, String(d));
  const brg = MAP.bearing(a, { lat: a.lat + 0.01, lng: a.lng }); assert.ok(Math.abs(brg - 0) < 1 || Math.abs(brg - 360) < 1);
  assert.ok(Math.abs(MAP.bearing(a, { lat: a.lat, lng: a.lng + 0.01 }) - 90) < 1);
});

test("the car turns the short way round", () => {
  assert.equal(MAP.turnBy(350, 10), 20); assert.equal(MAP.turnBy(10, 350), -20); assert.equal(MAP.turnBy(90, 90), 0);
});

test("a zeroed or missing coordinate is not a place", () => {
  assert.equal(MAP.point(0, 0), null); assert.equal(MAP.point(null, 3), null); assert.equal(MAP.point("x", 3), null); assert.equal(MAP.point(95, 3), null);
  assert.deepEqual(MAP.point("6.5", "3.4"), { lat: 6.5, lng: 3.4 });
});

test("the map heads for the pickup before the trip starts and for the destination during it", () => {
  const ride = { pickup_lat: 6.5, pickup_lng: 3.3, destination_lat: 6.4, destination_lng: 3.5 };
  assert.equal(MAP.target({ ...ride, ride_status: "accepted" }).kind, "pickup");
  assert.equal(MAP.target({ ...ride, ride_status: "in_progress" }).kind, "destination");
  assert.equal(MAP.target({ ...ride, ride_status: "pending" }), null);
  assert.equal(MAP.target({ ...ride, ride_status: "completed" }), null);
});

test("route geometry is accepted as an array or JSON text, and junk is refused", () => {
  assert.equal(MAP.parseRoute([{ lat: 6.4, lng: 3.4 }, { lat: 6.5, lng: 3.5 }]).length, 2);
  assert.equal(MAP.parseRoute(JSON.stringify([[6.4, 3.4], [6.5, 3.5]])).length, 2);
  assert.equal(MAP.parseRoute("not json"), null); assert.equal(MAP.parseRoute([{ lat: 6.4, lng: 3.4 }]), null); assert.equal(MAP.parseRoute(null), null);
});

test("the sentence under the map is honest about the age of the position", () => {
  const now = Date.parse("2026-12-07T10:00:00Z");
  const base = { ride_status: "accepted", pickup_lat: 6.5, pickup_lng: 3.4, current_lat: 6.5, current_lng: 3.41 };
  const live = MAP.describe({ ...base, location_updated_at: new Date(now - 4000).toISOString() }, now);
  assert.equal(live.tone, "live"); assert.match(live.text, /from pickup/);
  const stale = MAP.describe({ ...base, location_updated_at: new Date(now - 90000).toISOString() }, now);
  assert.equal(stale.tone, "stale"); assert.match(stale.text, /Last seen/);
  const lost = MAP.describe({ ...base, location_updated_at: new Date(now - 400000).toISOString() }, now);
  assert.equal(lost.tone, "lost"); assert.match(lost.text, /No GPS signal/);
  assert.equal(MAP.describe({ ride_status: "accepted", pickup_lat: 6.5, pickup_lng: 3.4 }, now).tone, "wait", "no position yet is said plainly");
  assert.equal(MAP.describe({ ride_status: "pending" }, now).tone, "wait");
  assert.equal(MAP.describe({ ride_status: "completed" }, now).tone, "done");
});

// ───────────── wiring ─────────────
test("the driver app loads the GPS module before driver.js and exposes the status box and install card", () => {
  const html = read("driver.html");
  assert.ok(html.indexOf("driver-gps.js") > -1 && html.indexOf("driver-gps.js") < html.indexOf("driver.js?"));
  for (const id of ["gpsStatus", "gpsStatusText", "gpsKeepOpen", "installCard", "installBtn"]) assert.match(html, new RegExp('id="' + id + '"'));
  assert.match(html, /live-track\.css/);
});

test("driver.js switches GPS by state: trip when there is a ride, idle when online, off otherwise and on sign-out", () => {
  const js = read("driver.js");
  assert.match(js, /state\.activeRide \? "trip" : online \? "idle" : "off"/);
  assert.match(js, /function renderActiveRide\(\) \{\n\s*var box = document\.getElementById\("activeRideBox"\);\n\s*syncGps\(\);/);
  assert.equal((js.match(/gps\.setMode\("off"\)/g) || []).length >= 3, true, "session end, logout and pending logout all stop the GPS");
  assert.match(js, /onAuthLost: function \(\) \{ sessionEnded\(\); \}/);
});

test("track.html draws through track-map.js in both the signed-in and shared views, and is installable", () => {
  const html = read("track.html");
  assert.ok(html.indexOf("track-map.js") > -1 && html.indexOf("track-map.js") < html.indexOf("function updateRideMap"));
  assert.equal((html.match(/updateRideMap\(ride\);/g) || []).length, 2, "the shared link and the rider's own page both use it");
  assert.match(html, /pwa-register\.js/); assert.match(html, /id="rideMapRecenter"/); assert.match(html, /id="rideMapState"/);
  assert.ok(!/new google\.maps\.Marker/.test(html), "the old dot marker is gone");
});

test("service worker: the driver app opens offline, but the track page (a share link is a secret) is never cached", () => {
  const sw = read("sw.js");
  const m = sw.match(/const SENSITIVE_PAGES = (\/.*\/i);/); assert.ok(m);
  const re = eval(m[1]);
  assert.equal(re.test("/driver.html"), false); assert.equal(re.test("/driver"), false);
  for (const p of ["/track.html", "/track", "/account", "/login", "/reset-password", "/verify-email", "/scan"]) assert.equal(re.test(p), true, p);
  assert.match(sw, /const VERSION = "2026-12-07/);
});

test("no em dash in the new files, and the driver manifest is still installable", () => {
  for (const f of ["driver-gps.js", "track-map.js", "driver-install.js", "live-track.css"]) assert.ok(!read(f).includes("—"), f);
  const man = JSON.parse(read("manifest-driver.json"));
  assert.equal(man.display, "standalone"); assert.ok(man.icons.some(i => i.purpose === "maskable"));
  assert.equal(man.start_url, "/driver.html");
});
