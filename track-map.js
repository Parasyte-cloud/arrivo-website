// Live trip map for track.html (rider's own page and the shared link).
//
// Before: one teal dot, jumping every 8 seconds, no pickup, no destination, no route.
// Now, like ArrivoExpress: pickup (A) and destination (B) pins, the route, a car that glides
// between GPS fixes and turns the way it is heading, a camera that follows it, and plain words
// about how fresh the position is. It never invents a position: no GPS fix means the map says so.
//
// Data used (all already returned by the API, nothing new on the server):
//   ride.pickup_lat / pickup_lng, destination_lat / destination_lng
//   ride.current_lat / current_lng / location_updated_at   (the driver)
//   ride.ride_status                                      (pending, accepted, in_progress, completed, cancelled)
//   ride.route_geometry                                   (rider's own view only: [{lat,lng}, ...] when the server drew one)
(function (root) {
  "use strict";

  var EARTH_M = 6371000;
  var STALE_MS = 60000;      // older than this: "last seen" and a dimmed car
  var LOST_MS = 180000;      // older than this: the driver's GPS is probably off
  var MIN_MOVE_M = 6;        // below this a "move" is GPS jitter and must not spin the car
  var GLIDE_MAX_MS = 7000;   // a glide never lasts longer than one poll

  function num(v) { if (v === null || v === undefined || v === "") return null; var n = Number(v); return isFinite(n) ? n : null; }
  function point(lat, lng) {
    lat = num(lat); lng = num(lng);
    if (lat === null || lng === null || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
    if (lat === 0 && lng === 0) return null; // a zeroed column, not the Gulf of Guinea
    return { lat: lat, lng: lng };
  }
  var rad = function (d) { return d * Math.PI / 180; };

  function distanceM(a, b) {
    var dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
    var h = Math.sin(dLat / 2) * Math.sin(dLat / 2) + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 2 * EARTH_M * Math.asin(Math.min(1, Math.sqrt(h)));
  }
  // Compass bearing 0..360 from a to b.
  function bearing(a, b) {
    var y = Math.sin(rad(b.lng - a.lng)) * Math.cos(rad(b.lat));
    var x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lng - a.lng));
    return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
  }
  // Turn the short way round (350 -> 10 is +20, not -340).
  function turnBy(from, to) { return ((to - from + 540) % 360) - 180; }
  function easeInOut(t) { t = Math.max(0, Math.min(1, t)); return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2; }
  function lerp(a, b, t) { return a + (b - a) * t; }

  // Which end of the trip the driver is heading to right now.
  function target(ride) {
    var st = String((ride && ride.ride_status) || "");
    var pickup = point(ride && ride.pickup_lat, ride && ride.pickup_lng);
    var dest = point(ride && ride.destination_lat, ride && ride.destination_lng);
    if (st === "in_progress") return dest ? { kind: "destination", at: dest } : null;
    if (st === "accepted") return pickup ? { kind: "pickup", at: pickup } : null;
    return null;
  }
  function isLive(ride) { var st = String((ride && ride.ride_status) || ""); return st === "accepted" || st === "in_progress"; }

  // route_geometry arrives as an array or as JSON text. Accept only a usable line.
  function parseRoute(raw) {
    var arr = raw;
    if (typeof raw === "string") { try { arr = JSON.parse(raw); } catch (e) { return null; } }
    if (!Array.isArray(arr) || arr.length < 2) return null;
    var out = [];
    for (var i = 0; i < arr.length; i++) {
      var p = point(arr[i] && (arr[i].lat !== undefined ? arr[i].lat : arr[i][0]), arr[i] && (arr[i].lng !== undefined ? arr[i].lng : arr[i][1]));
      if (p) out.push(p);
    }
    return out.length >= 2 ? out : null;
  }

  function kmText(m) { return m < 950 ? "about " + Math.max(50, Math.round(m / 50) * 50) + " m" : "about " + (Math.round(m / 100) / 10) + " km"; }
  function agoText(ms) {
    var s = Math.max(0, Math.round(ms / 1000));
    if (s < 10) return "just now";
    if (s < 60) return s + " seconds ago";
    var m = Math.round(s / 60);
    if (m < 60) return m + (m === 1 ? " minute ago" : " minutes ago");
    return "over an hour ago";
  }
  // The one sentence under the map. Honest about age; never claims a position it does not have.
  function describe(ride, now) {
    var st = String((ride && ride.ride_status) || "");
    if (st === "completed") return { tone: "done", text: "Trip finished." };
    if (st === "cancelled") return { tone: "done", text: "Trip cancelled." };
    if (!isLive(ride)) return { tone: "wait", text: "Your driver's live location appears here once a driver accepts." };
    var pos = point(ride.current_lat, ride.current_lng);
    var tgt = target(ride);
    if (!pos) return { tone: "wait", text: "Waiting for your driver's location. They may still be starting the app." };
    var updated = ride.location_updated_at ? Date.parse(ride.location_updated_at) : NaN;
    var age = isFinite(updated) ? now - updated : null;
    var where = tgt ? kmText(distanceM(pos, tgt.at)) + (tgt.kind === "pickup" ? " from pickup" : " from the destination") : "";
    if (age !== null && age > LOST_MS) return { tone: "lost", text: "No GPS signal from your driver since " + agoText(age) + ". The car shows where they were last seen." };
    if (age !== null && age > STALE_MS) return { tone: "stale", text: "Last seen " + agoText(age) + (where ? ", " + where : "") + ". Their GPS signal may be weak." };
    return { tone: "live", text: (where ? "Driver is " + where + "." : "Driver is on the way.") };
  }

  // ───────────────────────── Google Maps layer ─────────────────────────
  var CAR_PATH = "M0,-11 C4,-11 6,-7 6,-2 L6,8 C6,10 4,11 0,11 C-4,11 -6,10 -6,8 L-6,-2 C-6,-7 -4,-11 0,-11 Z";

  function create(opts) {
    var g = root.google && root.google.maps;
    var map = null, car = null, pickupPin = null, destPin = null, routeLine = null, routeCasing = null, approach = null;
    var carPos = null, carHeading = 0, glide = null, follow = true, programmatic = false, routeKey = "";
    var wrap = opts.wrapEl, mapEl = opts.mapEl, stateEl = opts.stateEl, recenterEl = opts.recenterEl;
    var raf = root.requestAnimationFrame ? root.requestAnimationFrame.bind(root) : function (fn) { return setTimeout(function () { fn(Date.now()); }, 16); };
    var nowFn = opts.now || function () { return Date.now(); };

    function ready() { return !!(root.google && root.google.maps); }
    function pinIcon(letter, fill) {
      var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="34" height="42" viewBox="0 0 34 42"><path d="M17 1C8.7 1 2 7.5 2 15.6 2 26 17 41 17 41s15-15 15-25.4C32 7.5 25.3 1 17 1z" fill="' + fill + '" stroke="#fff" stroke-width="2"/><text x="17" y="21" text-anchor="middle" font-family="Arial,sans-serif" font-size="14" font-weight="700" fill="#fff">' + letter + '</text></svg>';
      return { url: "data:image/svg+xml;charset=UTF-8," + encodeURIComponent(svg), scaledSize: new g.Size(34, 42), anchor: new g.Point(17, 40) };
    }
    function carIcon(heading, dim) {
      return { path: CAR_PATH, scale: 1.25, rotation: heading, fillColor: dim ? "#8A8FA3" : "#12123B", fillOpacity: 1, strokeColor: "#FFFFFF", strokeWeight: 2, anchor: new g.Point(0, 0) };
    }
    function init(center) {
      g = root.google.maps;
      map = new g.Map(mapEl, { center: center, zoom: 15, disableDefaultUI: true, zoomControl: true, gestureHandling: "greedy", clickableIcons: false });
      // A drag or pinch means the rider wants to look around: stop following until they press Recenter.
      map.addListener("dragstart", function () { setFollow(false); });
      map.addListener("zoom_changed", function () { if (!programmatic) setFollow(false); });
    }
    function setFollow(on) { follow = on; if (recenterEl) recenterEl.hidden = on; }
    function fit(points) {
      if (!map || !points.length) return;
      programmatic = true;
      if (points.length === 1) { map.setCenter(points[0]); map.setZoom(16); }
      else { var b = new g.LatLngBounds(); points.forEach(function (p) { b.extend(p); }); map.fitBounds(b, 56); }
      setTimeout(function () { programmatic = false; }, 600);
    }

    function drawRoute(ride) {
      var pickup = point(ride.pickup_lat, ride.pickup_lng), dest = point(ride.destination_lat, ride.destination_lng);
      if (!pickup && !dest) return;
      var path = parseRoute(ride.route_geometry);
      var key = (path ? "g" + path.length : "s") + [pickup && pickup.lat, pickup && pickup.lng, dest && dest.lat, dest && dest.lng].join(",");
      if (key === routeKey) return;
      routeKey = key;
      if (pickupPin) pickupPin.setMap(null); if (destPin) destPin.setMap(null);
      if (routeLine) routeLine.setMap(null); if (routeCasing) routeCasing.setMap(null);
      pickupPin = pickup ? new g.Marker({ map: map, position: pickup, icon: pinIcon("A", "#0E7C7B"), title: "Pickup", zIndex: 5 }) : null;
      destPin = dest ? new g.Marker({ map: map, position: dest, icon: pinIcon("B", "#12123B"), title: "Destination", zIndex: 5 }) : null;
      var line = path || (pickup && dest ? [pickup, dest] : null);
      if (!line) return;
      // Real road geometry is a solid line. A straight line between A and B is only a hint, so it is dashed.
      var solid = !!path;
      routeCasing = new g.Polyline({ map: map, path: line, strokeColor: "#FFFFFF", strokeOpacity: solid ? 0.95 : 0, strokeWeight: 8, zIndex: 1 });
      routeLine = new g.Polyline({ map: map, path: line, zIndex: 2, strokeColor: "#12123B", strokeOpacity: solid ? 0.9 : 0, strokeWeight: 4,
        icons: solid ? [] : [{ icon: { path: "M 0,-1 0,1", strokeOpacity: 0.75, strokeColor: "#12123B", scale: 3 }, offset: "0", repeat: "14px" }] });
      if (!solid && !(root.__arrivoNoDirections)) tryRoadRoute(pickup, dest, key);
    }
    // Ask Google for the real road once. If the key is not allowed to (Directions API off) or it fails,
    // the dashed line stays. Nothing breaks and the failure is remembered so it is not retried every poll.
    function tryRoadRoute(pickup, dest, key) {
      if (!pickup || !dest || !g.DirectionsService) return;
      var svc = new g.DirectionsService();
      svc.route({ origin: pickup, destination: dest, travelMode: "DRIVING" }, function (res, status) {
        if (status !== "OK" || !res || !res.routes || !res.routes[0] || routeKey !== key) { if (status !== "OK") root.__arrivoNoDirections = true; return; }
        var path = res.routes[0].overview_path.map(function (p) { return { lat: p.lat(), lng: p.lng() }; });
        if (routeLine) routeLine.setOptions({ path: path, strokeOpacity: 0.9, icons: [] });
        if (routeCasing) routeCasing.setOptions({ path: path, strokeOpacity: 0.95 });
      });
    }

    function glideTo(next, headingTo, ms) {
      if (!car) return;
      var from = carPos || next, fromHeading = carHeading, start = null, dur = Math.max(400, Math.min(GLIDE_MAX_MS, ms));
      var token = {}; glide = token;
      function step(ts) {
        if (glide !== token) return;
        if (start === null) start = ts;
        var k = easeInOut((ts - start) / dur);
        var p = { lat: lerp(from.lat, next.lat, k), lng: lerp(from.lng, next.lng, k) };
        carHeading = (fromHeading + turnBy(fromHeading, headingTo) * k + 360) % 360;
        car.setPosition(p);
        var ic = car.getIcon(); ic.rotation = carHeading; car.setIcon(ic);
        if (follow && map) map.setCenter(p);
        if (k < 1) raf(step); else { carPos = next; }
      }
      raf(step);
    }

    function update(ride, info) {
      if (!ride) return;
      info = info || {};
      var pickup = point(ride.pickup_lat, ride.pickup_lng), dest = point(ride.destination_lat, ride.destination_lng);
      var pos = isLive(ride) ? point(ride.current_lat, ride.current_lng) : null;
      var d = describe(ride, nowFn());
      if (stateEl) { stateEl.textContent = d.text; stateEl.setAttribute("data-tone", d.tone); }
      // Show the map when there is anything honest to draw: a driver position, or at least the trip's ends.
      if (!pos && !pickup && !dest) return;
      if (wrap) wrap.hidden = false;
      if (!ready()) { pending = { ride: ride, info: info }; return; }
      var first = !map;
      if (first) init(pos || pickup || dest);
      else if (g.event) g.event.trigger(map, "resize");
      drawRoute(ride);

      var tgt = target(ride);
      if (pos) {
        var stale = describe(ride, nowFn()).tone === "stale" || describe(ride, nowFn()).tone === "lost";
        if (!car) {
          car = new g.Marker({ map: map, position: pos, icon: carIcon(carHeading, stale), zIndex: 10, title: "Your driver" });
          carPos = pos;
          fit([pos].concat(tgt ? [tgt.at] : []));
        } else {
          var ic = car.getIcon(); ic.fillColor = stale ? "#8A8FA3" : "#12123B"; car.setIcon(ic);
          var moved = carPos ? distanceM(carPos, pos) : 0;
          if (moved >= MIN_MOVE_M) { glideTo(pos, bearing(carPos, pos), info.sinceLastMs || 6000); }
        }
        if (tgt) {
          var pts = [pos, tgt.at];
          if (approach) approach.setPath(pts);
          else approach = new g.Polyline({ map: map, path: pts, strokeOpacity: 0, zIndex: 3, icons: [{ icon: { path: "M 0,-1 0,1", strokeOpacity: 0.7, strokeColor: "#0E7C7B", scale: 3 }, offset: "0", repeat: "12px" }] });
        } else if (approach) { approach.setMap(null); approach = null; }
      } else {
        if (car) { car.setMap(null); car = null; carPos = null; }
        if (approach) { approach.setMap(null); approach = null; }
        if (first) fit([pickup, dest].filter(Boolean));
      }
    }
    var pending = null;
    function mapsReady() { if (pending) { var p = pending; pending = null; update(p.ride, p.info); } }
    function recenter() {
      setFollow(true);
      var tgt = lastRideTarget();
      fit([carPos].concat(tgt ? [tgt] : []).filter(Boolean));
    }
    var lastRide = null;
    function lastRideTarget() { var t = lastRide && target(lastRide); return t ? t.at : null; }
    if (recenterEl) recenterEl.addEventListener("click", recenter);

    var lastAt = 0;
    return {
      update: function (ride) {
        var t = nowFn(); var since = lastAt ? t - lastAt : 6000; lastAt = t; lastRide = ride;
        update(ride, { sinceLastMs: since });
      },
      mapsReady: mapsReady
    };
  }

  var api = { create: create, point: point, distanceM: distanceM, bearing: bearing, turnBy: turnBy, easeInOut: easeInOut, parseRoute: parseRoute, target: target, describe: describe, agoText: agoText, kmText: kmText, isLive: isLive, STALE_MS: STALE_MS, LOST_MS: LOST_MS };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.TrackMap = api;
})(typeof window !== "undefined" ? window : globalThis);
