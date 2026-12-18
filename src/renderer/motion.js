/* LUMA Motion — canonical source; run node scripts/sync-motion.mjs. CEP 11 compatible. */
(function (global) {
  "use strict";
  var media = global.matchMedia("(prefers-reduced-motion: reduce)");
  var states = new WeakMap(), active = new Set();
  var tokens = { fade: 120, enter: 220, stiffness: 420, damping: 40, distance: 6, press: 0.97, stagger: 18 };
  function reduced() { return media.matches; }
  function paint(el, s) {
    el.style.opacity = String(s.x);
    el.style.transform = (reduced() || s.opacityOnly) ? s.transform : (s.transform && s.transform !== "none" ? s.transform + " " : "") + "translateY(" + ((1 - s.x) * tokens.distance) + "px)";
  }
  function to(el, target, options) {
    options = options || {};
    el.setAttribute("data-motion-managed", "");
    var s = states.get(el);
    if (!s) { s = { x: options.from == null ? 1 : options.from, v: 0, frame: 0, opacity: el.style.opacity, transform: el.style.transform }; states.set(el, s); }
    s.target = target; s.opacityOnly = !!options.opacityOnly;
    s.tween = options.tween;
    s.deadline = performance.now() + 1000;
    if (s.frame) { s.restart = true; return s.finished; }
    s.tween = options.tween;
    var guard;
    var start = performance.now(), last = start, initial = s.x; s.deadline = start + 1000;
    active.add(el);
    s.finished = new Promise(function (resolve) {
      function tick(now) {
        if (s.restart) { start = now; initial = s.x; s.restart = false; }
        var dt = Math.min((now - last) / 1000, 0.032); last = now;
        if (!el.isConnected) { finish(); return; }
        if (reduced() || s.tween) {
          var t = Math.min(1, (now - start) / (reduced() ? 80 : tokens.fade));
          s.x = initial + (s.target - initial) * (1 - Math.pow(1 - t, 3));
          if (t === 1) { finish(); return; }
        } else {
          // Substeps keep the spring stable at low frame rates without layout reads.
          var steps = 4, h = dt / steps;
          for (var i = 0; i < steps; i++) { s.v += (tokens.stiffness * (s.target - s.x) - tokens.damping * s.v) * h; s.x += s.v * h; }
          if (Math.abs(s.x - s.target) < 0.005 && Math.abs(s.v) < 0.05) { finish(); return; }
        }
        paint(el, s); s.frame = requestAnimationFrame(tick);
      }
      function finish() {
        clearTimeout(guard); cancelAnimationFrame(s.frame);
        s.x = s.target; s.v = 0; s.frame = 0; active.delete(el);
        el.style.opacity = s.target === 1 ? s.opacity : "0"; el.style.transform = s.transform; resolve();
      }
      s.finish = finish;
      paint(el, s); s.frame = requestAnimationFrame(tick); guard = setTimeout(function timeout() { if (performance.now() < s.deadline) guard = setTimeout(timeout, s.deadline - performance.now()); else finish(); }, 1000);
    });
    return s.finished;
  }
  function enter(el) { var s = states.get(el); if (s && !s.frame) s.x = 0; return to(el, 1, { from: 0 }); }
  function leave(el) { return to(el, 0, { tween: true }); }
  var vectors = new WeakMap(), vectorTasks = new Set(), numberRecords = new WeakMap(), numberTasks = new Set();
  // Coordinate spring for indicators, knobs and FLIP. Reads happen at call sites only.
  function move(el, target, from, options) {
    el.setAttribute("data-motion-moving", "");
    var v = vectors.get(el);
    if (!v) { v = { base: el.style.transform, value: Object.assign({ x: 0, y: 0, sx: 1, sy: 1 }, from), speed: { x: 0, y: 0, sx: 0, sy: 0 } }; vectors.set(el, v); }
    v.retain = !!(options && options.retain);
    v.target = Object.assign({}, v.value, target); v.deadline = performance.now() + 1000;
    if (v.frame) return v.promise;
    var last = performance.now(), guard;
    function paintVector() { el.style.transform = "translate(" + v.value.x + "px," + v.value.y + "px) scale(" + v.value.sx + "," + v.value.sy + ")"; }
    v.promise = new Promise(function (resolve) {
      function finish() { cancelAnimationFrame(v.frame); clearTimeout(guard); v.frame = 0; v.value = Object.assign({}, v.target); Object.keys(v.speed).forEach(function (key) { v.speed[key] = 0; }); paintVector(); if (!v.retain && v.value.x === 0 && v.value.y === 0 && v.value.sx === 1 && v.value.sy === 1) el.style.transform = v.base; el.removeAttribute("data-motion-moving"); vectorTasks.delete(v.promise); resolve(); }
      function tick(now) {
        if (!el.isConnected || reduced() || now >= v.deadline) { finish(); return; }
        var h = Math.min((now - last) / 1000, .032) / 4, done = true; last = now;
        Object.keys(v.value).forEach(function (key) { for (var i = 0; i < 4; i++) { v.speed[key] += (tokens.stiffness * (v.target[key] - v.value[key]) - tokens.damping * v.speed[key]) * h; v.value[key] += v.speed[key] * h; } if (Math.abs(v.value[key] - v.target[key]) > .005 || Math.abs(v.speed[key]) > .05) done = false; });
        if (done) { finish(); return; } paintVector(); v.frame = requestAnimationFrame(tick);
      }
      if (reduced()) v.value = Object.assign({}, v.target);
      paintVector(); v.frame = requestAnimationFrame(tick); guard = setTimeout(function timeout() { if (performance.now() < v.deadline) guard = setTimeout(timeout, v.deadline - performance.now()); else finish(); }, 1000);
    }); vectorTasks.add(v.promise); return v.promise;
  }
  function capture(container) { var rects = {}; Array.prototype.forEach.call(container.querySelectorAll("[data-motion-key]"), function (el) { rects[el.dataset.motionKey] = el.getBoundingClientRect(); }); return rects; }
  function flip(container, before) {
    var reads = Array.prototype.map.call(container.querySelectorAll("[data-motion-key]"), function (el) { return { el: el, rect: el.getBoundingClientRect(), old: before[el.dataset.motionKey] }; });
    reads.forEach(function (r) { if (r.old && (Math.abs(r.old.left - r.rect.left) > .5 || Math.abs(r.old.top - r.rect.top) > .5)) { var existing = vectors.get(r.el); if (existing) { existing.value.x += r.old.left - r.rect.left; existing.value.y += r.old.top - r.rect.top; } move(r.el, { x: 0, y: 0 }, { x: r.old.left - r.rect.left, y: r.old.top - r.rect.top }); } });
  }
  function indicator(bar, button) {
    if (!button) return;
    var marker = bar.querySelector(".motion-indicator"), first = !marker;
    if (first && global.ResizeObserver) { new ResizeObserver(function () { var selected = bar.querySelector("[aria-selected=true],.active"); if (selected) indicator(bar, selected); }).observe(bar); }
    if (!marker) { marker = document.createElement("span"); marker.className = "motion-indicator"; marker.setAttribute("aria-hidden", "true"); bar.appendChild(marker); }
    var a = bar.getBoundingClientRect(), b = button.getBoundingClientRect();
    var target = { x: b.left - a.left + bar.scrollLeft, y: b.top - a.top + bar.scrollTop + b.height - 2, sx: b.width };
    return move(marker, target, first || reduced() ? target : undefined, { retain: true });
  }
  function number(el, value) {
    if (el.textContent === String(value)) return;
    var old = numberRecords.get(el), current = states.get(el);
    if (old) { clearTimeout(old.timer); numberTasks.delete(old.promise); old.resolve(); }
    if (current && current.frame) { current.target = 1; current.finish(); }
    el.textContent = String(value); el.style.fontVariantNumeric = "tabular-nums";
    var record = {};
    record.promise = new Promise(function (resolve) { record.resolve = resolve; });
    numberRecords.set(el, record); numberTasks.add(record.promise);
    record.timer = setTimeout(function () {
      var state = states.get(el); if (state && !state.frame) state.x = .88;
      to(el, 1, { from: .88, tween: true, opacityOnly: true }).then(function () { numberTasks.delete(record.promise); record.resolve(); });
    }, 140);
    return record.promise;
  }
  function decorate(root) {
    var inputs = [];
    if (root.matches && root.matches("input[type=checkbox]")) inputs.push(root);
    if (root.querySelectorAll) inputs = inputs.concat(Array.prototype.slice.call(root.querySelectorAll("input[type=checkbox]")));
    inputs.forEach(function (input) {
      if (input.dataset.motionToggle || input.closest(".motion-toggle, .chip, .agree")) return;
      input.dataset.motionToggle = "true";
      var wrap = document.createElement("span"), track = document.createElement("span"), knob = document.createElement("span");
      wrap.className = "motion-toggle"; track.className = "motion-track"; knob.className = "motion-knob"; track.setAttribute("aria-hidden", "true");
      input.parentNode.insertBefore(wrap, input); wrap.appendChild(input); wrap.appendChild(track); track.appendChild(knob);
      knob.style.transform = "translateX(" + (input.checked ? 12 : 0) + "px)";
      input.addEventListener("change", function () { move(knob, { x: input.checked ? 12 : 0 }, { x: input.checked ? 0 : 12 }, { retain: true }); });
    });
  }
  function snapshotExit(el) {
    if (!el || !el.isConnected) return Promise.resolve();
    var rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height) return Promise.resolve();
    var computed = global.getComputedStyle(el);
    var properties = ["padding", "background", "border", "border-radius", "box-shadow", "display", "flex-direction", "gap", "align-items", "justify-content", "color", "font", "opacity"];
    var appearance = properties.map(function (name) { return computed.getPropertyValue(name); });
    var ghost = el.cloneNode(true);
    properties.forEach(function (name, i) { if (appearance[i]) ghost.style.setProperty(name, appearance[i]); }); ghost.classList.remove("modal"); ghost.classList.add("motion-exit"); ghost.removeAttribute("id"); ghost.removeAttribute("data-motion"); ghost.setAttribute("aria-hidden", "true");
    Array.prototype.forEach.call(ghost.querySelectorAll("[id],[data-motion]"), function (n) { n.removeAttribute("id"); n.removeAttribute("data-motion"); });
    var originals = el.querySelectorAll("canvas"), copies = ghost.querySelectorAll("canvas"); Array.prototype.forEach.call(copies, function (canvas, i) { canvas.getContext("2d").drawImage(originals[i], 0, 0); });
    ghost.tabIndex = -1; Array.prototype.forEach.call(ghost.querySelectorAll("button,input,select,textarea,a,[tabindex]"), function (n) { n.tabIndex = -1; if ("disabled" in n) n.disabled = true; });
    ghost.style.cssText += ";position:fixed;pointer-events:none;margin:0;z-index:9999;box-sizing:border-box;left:" + rect.left + "px;top:" + rect.top + "px;width:" + rect.width + "px;height:" + rect.height + "px";
    // The rectangle already includes the current entrance transform: do not apply it twice.
    ghost.style.transform = "";
    var alpha = parseFloat(appearance[properties.indexOf("opacity")]);
    document.body.appendChild(ghost); return to(ghost, 0, { from: isNaN(alpha) ? 1 : alpha, tween: true, opacityOnly: true }).then(function () { ghost.remove(); });
  }
  function settled() { return Promise.all(Array.from(active).map(function (el) { return states.get(el).finished; }).concat(Array.from(vectorTasks), Array.from(numberTasks))); }
  global.LumaMotion = { tokens: tokens, move: move, capture: capture, flip: flip, indicator: indicator, number: number, to: to, enter: enter, leave: leave, settled: settled, snapshotExit: snapshotExit, reduced: reduced };
  function boot() {
    Array.prototype.forEach.call(document.querySelectorAll("dialog[data-motion]"), function (dialog) {
      var close = dialog.close; dialog.close = function (value) { if (dialog.open) snapshotExit(dialog); return close.call(dialog, value); };
      dialog.addEventListener("cancel", function () { snapshotExit(dialog); });
      dialog.addEventListener("submit", function (e) { if (e.target.method === "dialog") snapshotExit(dialog); });
    });
    decorate(document.body);
    var selector = "[data-motion=enter]";
    function reveal(el) { if (el.matches(selector) && !el.hidden && (!el.matches("dialog") || el.open)) enter(el); }
    new MutationObserver(function (records) {
      records.forEach(function (r) {
        if (r.type === "attributes") reveal(r.target);
        else Array.prototype.forEach.call(r.addedNodes, function (node) {
          if (node.nodeType !== 1) return;
          decorate(node);
          reveal(node); Array.prototype.forEach.call(node.querySelectorAll(selector), reveal);
        });
      });
    }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["hidden", "open"] });
    document.addEventListener("toggle", function (e) { if (e.target.tagName === "DETAILS" && e.target.open) Array.prototype.forEach.call(e.target.children, function (el) { if (el.tagName !== "SUMMARY") enter(el); }); }, true);
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot); else boot();
})(window);
