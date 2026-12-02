"use strict";
// Cost cut, 2 Dec 2026: Google bills every map it creates. book.html now creates
// its route map only when the first pin arrives, not when step 4 opens. PArAsYtE
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const src = fs.readFileSync(path.join(__dirname, "..", "booking.js"), "utf8");
function cut(name) {
  const start = src.indexOf("  function " + name + "(");
  assert.ok(start >= 0, name);
  let i = src.indexOf("{", start), depth = 0;
  for (; i < src.length; i++) { if (src[i] === "{") depth++; else if (src[i] === "}" && --depth === 0) break; }
  return src.slice(start, i + 1);
}

function harness() {
  let created = 0;
  const el = {};
  const ctx = {
    LAGOS_CENTER: { lat: 6.5, lng: 3.4 }, googleMapInstance: null, googleMapMarker: null,
    document: { getElementById: (id) => (id === "routeMap" ? el : { hidden: true }) },
    window: {},
  };
  ctx.window.google = ctx.google = { maps: {
    Map: function () { created++; this.panTo = () => {}; this.setZoom = () => {}; this.setCenter = () => {}; },
    Marker: function () { this.setPosition = () => {}; this.setTitle = () => {}; },
    event: { trigger() {} },
  } };
  vm.createContext(ctx);
  vm.runInContext(["initRouteMap", "createRouteMap", "updateMapMarker"].map(cut).join("\n"), ctx);
  return { ctx, created: () => created };
}

test("opening the address step does not create a billable map", () => {
  const h = harness();
  vm.runInContext("initRouteMap()", h.ctx);
  assert.strictEqual(h.created(), 0);
});

test("the first pin creates the map once; later pins reuse it", () => {
  const h = harness();
  vm.runInContext("initRouteMap(); updateMapMarker({lat:6.6,lng:3.3},'Pickup'); updateMapMarker({lat:6.7,lng:3.4},'Drop'); initRouteMap();", h.ctx);
  assert.strictEqual(h.created(), 1);
});

test("book.html loads the new booking.js", () => {
  assert.match(fs.readFileSync(path.join(__dirname, "..", "book.html"), "utf8"), /booking\.js\?v=41/);
});
