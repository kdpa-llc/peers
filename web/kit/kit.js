/* Peers space kit script (ADR 0011). Served to app frames at _peers/kit.js. */
(function () {
  "use strict";

  window.peersKit = { version: 1 };

  var commenting = false;
  var tool = "read";
  var picked = null;
  var readySent = false;

  function post(type, fields) {
    parent.postMessage(Object.assign({ peers: 1, type: type }, fields || {}), "*");
  }

  function elemOf(node) {
    if (!node) return null;
    if (node.nodeType === 1) return node;
    return node.parentElement || null;
  }

  function cardInfo(el) {
    var id = (el.getAttribute("data-card") || "").trim();
    var rawTitle = el.getAttribute("data-title");
    if (!rawTitle || !rawTitle.trim()) {
      var h2 = el.querySelector("h2");
      rawTitle = h2 ? h2.textContent || "" : "";
    }
    var title = rawTitle.trim().slice(0, 120);
    var rawFrom = el.getAttribute("data-from") || "";
    var parts = rawFrom.split(";");
    var from = [];
    for (var i = 0; i < parts.length && from.length < 20; i++) {
      var item = parts[i].trim();
      if (item) from.push(item);
    }
    return { id: id, title: title, from: from };
  }

  function collectCards() {
    var els = document.querySelectorAll("[data-card]");
    var cards = [];
    for (var i = 0; i < els.length && cards.length < 60; i++) {
      cards.push(cardInfo(els[i]));
    }
    return cards;
  }

  function readStatus() {
    var meta = document.querySelector('meta[name="peers-status"]');
    return meta ? (meta.getAttribute("content") || "").trim() : "";
  }

  function prepareFromLabels() {
    var els = document.querySelectorAll("[data-card] .pk-from");
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (el.tagName !== "BUTTON") {
        if (!el.hasAttribute("role")) el.setAttribute("role", "button");
        if (!el.hasAttribute("tabindex")) el.setAttribute("tabindex", "0");
      }
    }
  }

  function setPicked(cardEl) {
    if (picked === cardEl) return;
    if (picked) picked.classList.remove("pk-picked");
    picked = cardEl || null;
    if (picked) picked.classList.add("pk-picked");
  }

  function setTrailCard(id) {
    var targetId = typeof id === "string" ? id.trim() : "";
    var target = null;
    var cards = document.querySelectorAll("[data-card]");
    for (var i = 0; i < cards.length; i++) {
      var card = cards[i];
      var match = Boolean(targetId) && (card.getAttribute("data-card") || "").trim() === targetId;
      card.classList.toggle("pk-picked", match);
      if (match && !target) target = card;
    }
    picked = target;
  }

  function setCommenting(next) {
    if (next !== tool) cancelStroke();
    tool = next;
    commenting = tool !== "read";
    document.documentElement.classList.toggle("pk-commenting", commenting);
    if (commenting) document.documentElement.dataset.pkTool = tool;
    else delete document.documentElement.dataset.pkTool;
    if (tool !== "point") {
      setPicked(null);
      var stale = document.querySelectorAll(".pk-picked");
      for (var i = 0; i < stale.length; i++) stale[i].classList.remove("pk-picked");
    }
  }

  var cardId = /^[a-z0-9-]{1,60}$/;
  var pinState = /^(failed|unresolved|draft|working|sent|declined|answered|applied|done)$/;
  var pinCards = new WeakMap();
  var cardFlashes = new WeakMap();

  function findCard(id) {
    if (typeof id !== "string" || !cardId.test(id)) return null;
    var cards = document.querySelectorAll("[data-card]");
    for (var i = 0; i < cards.length; i++) {
      if ((cards[i].getAttribute("data-card") || "").trim() === id) return cards[i];
    }
    return null;
  }

  function setPins(list, withStates) {
    var states = Object.create(null);
    for (var i = 0; i < list.length; i++) {
      var item = list[i];
      if (!item || typeof item.card !== "string" || !cardId.test(item.card)
        || !Number.isSafeInteger(item.count) || item.count < 1) continue;
      if (withStates && (typeof item.state !== "string" || !pinState.test(item.state)
        || typeof item.label !== "string" || !item.label || item.label.length > 300)) continue;
      states[item.card] = item;
    }
    var cards = document.querySelectorAll("[data-card]");
    for (var j = 0; j < cards.length; j++) {
      var card = cards[j];
      var id = (card.getAttribute("data-card") || "").trim();
      var old = card.querySelector(":scope > .pk-pin");
      var data = states[id];
      if (!data) {
        if (old) old.remove();
        continue;
      }
      if (old && old.tagName !== (withStates ? "BUTTON" : "SPAN")) {
        old.remove();
        old = null;
      }
      var pin = old || document.createElement(withStates ? "button" : "span");
      var mark = withStates
        ? (data.count > 1 ? String(data.count)
          : /^(applied|done)$/.test(data.state) ? "✓" : /^(failed|unresolved)$/.test(data.state) ? "!" : "")
        : String(data.count);
      pin.className = "pk-pin" + (withStates ? " pk-pin-control " + data.state : "");
      if (withStates) {
        pin.type = "button";
        pin.setAttribute("aria-label", data.label);
        var face = pin.firstElementChild || document.createElement("span");
        face.className = "pk-pin-mark";
        face.setAttribute("aria-hidden", "true");
        if (face.textContent !== mark) face.textContent = mark;
        if (!face.parentElement) pin.appendChild(face);
        pinCards.set(pin, card);
      } else {
        if (pin.textContent !== mark) pin.textContent = mark;
      }
      if (!old) card.appendChild(pin);
    }
  }

  function showCommentCard(id) {
    var card = findCard(id);
    if (!card) return;
    card.scrollIntoView({ block: "center", inline: "nearest" });
    var previous = cardFlashes.get(card);
    if (previous) previous.cancel();
    var flash = card.animate([{ outline: "3px solid var(--accent)" }, { outline: "3px solid transparent" }], {
      duration: matchMedia("(prefers-reduced-motion: reduce)").matches ? 120 : 850,
    });
    cardFlashes.set(card, flash);
    flash.onfinish = function () { if (cardFlashes.get(card) === flash) cardFlashes.delete(card); };
  }

  function setDockInset(px) {
    var n = typeof px === "number" && isFinite(px) && px > 0 ? Math.min(400, Math.round(px)) : 0;
    if (n > 0) document.documentElement.style.setProperty("--pk-dock-inset", n + "px");
    else document.documentElement.style.removeProperty("--pk-dock-inset");
  }

  var breaks = new Set("address article aside blockquote br caption dd details div dl dt fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hr li main nav ol p pre section summary table tbody td text tfoot th thead tr ul".split(" "));
  var skipText = "head,script,style,noscript,textarea,title,template,desc,metadata,[hidden],.pk-pin";
  var hiddenStyle = /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)|content-visibility\s*:\s*hidden)\s*(?:!important\s*)?(?:;|$)/i;

  // Keep these boundaries in step with src/vault/space-card-text.ts. Retain offsets into
  // the live text nodes to distinguish equal words picked at two places in one card.
  function projectCard(card) {
    var text = "";
    var nodes = [];
    function walk(el) {
      if (el.nodeType === Node.TEXT_NODE) {
        nodes.push({ node: el, offset: text.length });
        text += el.data;
      } else if (el.nodeType === Node.ELEMENT_NODE && !el.matches(skipText)
        && !hiddenStyle.test(el.getAttribute("style") || "")) {
        var boundary = breaks.has(el.localName);
        if (boundary) text += " ";
        for (var child of el.childNodes) walk(child);
        if (boundary) text += " ";
      }
    }
    walk(card);
    return { text: text, nodes: nodes };
  }

  function compact(text) { return text.replace(/\s+/g, " ").trim(); }

  function quoteAt(text, start, end) {
    var exact = compact(text.slice(start, end));
    if (!exact) return;
    return { exact: exact.slice(0, 4000), prefix: compact(text.slice(0, start)).slice(-200),
      suffix: compact(text.slice(end)).slice(0, 200) };
  }

  function rectOf(r) {
    return { x: r.left, y: r.top, w: Math.max(1, r.width), h: Math.max(1, r.height) };
  }

  var selection = "";
  var selectionTimer;
  var pointTimer;
  var gesture;

  function atEdgeOf(node, offset, ancestor, atEnd) {
    var edge = atEnd ? (node.nodeType === Node.TEXT_NODE ? node.length : node.childNodes.length) : 0;
    if (offset !== edge) return false;
    for (; node !== ancestor; node = node.parentNode) {
      if (atEnd ? node.nextSibling : node.previousSibling) return false;
    }
    return true;
  }

  function reportSelection() {
    if ((tool !== "read" && tool !== "point") || gesture?.down) return;
    var sel = window.getSelection();
    var range = sel && !sel.isCollapsed && sel.rangeCount === 1 && sel.getRangeAt(0);
    var card = range && elemOf(range.startContainer)?.closest("[data-card]");
    if (card && card === elemOf(range.endContainer)?.closest("[data-card]")) {
      var id = cardInfo(card).id;
      var skippedStart = elemOf(range.startContainer)?.closest(skipText);
      var skippedEnd = elemOf(range.endContainer)?.closest(skipText);
      // Native paragraph selection can end at the start of the pin that follows it.
      // Measure only through the adjacent visible text and leave the live selection alone.
      if (cardId.test(id)
        && (!skippedStart || atEdgeOf(range.startContainer, range.startOffset, skippedStart, true))
        && (!skippedEnd || atEdgeOf(range.endContainer, range.endOffset, skippedEnd, false))) {
        var projected = projectCard(card);
        var visibleRange = skippedStart || skippedEnd ? range.cloneRange() : range;
        var start;
        var end;
        var lastNode;
        for (var piece of projected.nodes) {
          if (!range.intersectsNode(piece.node)) continue;
          var lo = piece.node === range.startContainer ? range.startOffset : 0;
          var hi = piece.node === range.endContainer ? range.endOffset : piece.node.length;
          if (lo >= hi) continue;
          if (skippedStart && start === undefined) visibleRange.setStart(piece.node, lo);
          start ??= piece.offset + lo;
          end = piece.offset + hi;
          lastNode = piece.node;
        }
        if (skippedEnd && lastNode) visibleRange.setEnd(lastNode, lastNode.length);
        var quote = start === undefined ? undefined : quoteAt(projected.text, start, end);
        var rect = visibleRange.getBoundingClientRect();
        if (quote && rect.width > 0 && rect.height > 0) {
          var key = JSON.stringify([id, quote]);
          if (key !== selection) post("comment-selection", { target: { card: id, quote: quote }, rect: rectOf(rect) });
          selection = key;
          return;
        }
      }
    }
    if (selection) {
      selection = "";
      post("comment-selection-clear");
    }
  }

  function queueSelection() {
    clearTimeout(selectionTimer);
    selectionTimer = setTimeout(reportSelection, 70);
  }

  document.addEventListener("selectionchange", queueSelection);
  document.addEventListener("pointerdown", function (e) {
    if (!e.isPrimary) return;
    clearTimeout(pointTimer);
    gesture = { id: e.pointerId, x: e.clientX, y: e.clientY, down: true, moved: false, touch: e.pointerType === "touch" };
  }, true);
  document.addEventListener("pointermove", function (e) {
    if (gesture?.id === e.pointerId && Math.hypot(e.clientX - gesture.x, e.clientY - gesture.y) > 6) gesture.moved = true;
    if (tool === "point" && e.pointerType !== "touch" && !e.buttons && matchMedia("(any-pointer: fine)").matches) {
      setPicked(elemOf(e.target)?.closest("[data-card]"));
    }
  });
  function endGesture(e) {
    if (gesture?.id !== e.pointerId) return;
    gesture.down = false;
    if (e.type === "pointercancel") gesture.moved = true;
    queueSelection();
  }
  document.addEventListener("pointerup", endGesture, true);
  document.addEventListener("pointercancel", endGesture, true);

  function stopClick(e) {
    e.preventDefault();
    e.stopImmediatePropagation();
  }

  // Point leaves native selection and touch scrolling in the frame.
  document.addEventListener("click", function (e) {
    var el = elemOf(e.target);
    var pin = el?.closest(".pk-pin-control");
    var pinnedCard = pin && pinCards.get(pin);
    if (commenting || pinnedCard) stopClick(e);
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || (e.detail && gesture?.moved)) return;
    if (window.getSelection()?.toString().trim()) return;
    if (pinnedCard && !commenting) {
      post("pin-tap", { card: cardInfo(pinnedCard).id, rect: rectOf(pinnedCard.getBoundingClientRect()) });
      return;
    }
    if (!commenting) {
      post("comment-outside");
      return;
    }
    if (tool !== "point") return;
    var card = el?.closest("[data-card]");
    if (!card) { post("comment-outside"); return; }
    if (e.detail > 1) return;
    function pick() {
      if (tool !== "point" || !card.isConnected || window.getSelection()?.toString().trim()) return;
      var info = cardInfo(card);
      post("comment", { card: { id: info.id, title: info.title }, rect: rectOf(card.getBoundingClientRect()) });
    }
    // Give a multi-click in text time to become a native selection.
    if (gesture?.touch || e.detail === 0) pick();
    else pointTimer = setTimeout(pick, 350);
  }, true);
  document.addEventListener("auxclick", function (e) {
    if (commenting || elemOf(e.target)?.closest(".pk-pin-control")) stopClick(e);
  }, true);
  document.documentElement.addEventListener("pointerleave", function () {
    if (tool === "point") setPicked(null);
  });

  var inkLayer;
  var stroke;
  var repaint;
  var marks = new Map();
  var inkObserver;

  function svg(tag, attrs) {
    var node = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (var [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
    return node;
  }

  function xy(x, y) { return { x: x, y: y }; }

  function surface(card) {
    if (card) return card.getBoundingClientRect();
    var root = document.scrollingElement;
    return { left: -window.scrollX, top: -window.scrollY, width: root.scrollWidth,
      height: Math.max(1, root.scrollHeight - (sheetRoom?.offsetHeight || 0)) };
  }

  function cardAt(point, nearest) {
    for (var el of document.elementsFromPoint(point.x, point.y)) {
      if (inkLayer.contains(el)) continue;
      var card = el.closest("[data-card]");
      if (card && cardId.test(cardInfo(card).id)) return card;
    }
    if (!nearest) return null;
    var best = null;
    var distance = Infinity;
    for (var el of document.querySelectorAll("[data-card]")) {
      if (!cardId.test(cardInfo(el).id)) continue;
      var box = el.getBoundingClientRect();
      if (!box.width || !box.height) continue;
      var dx = Math.max(box.left - point.x, 0, point.x - box.right);
      var dy = Math.max(box.top - point.y, 0, point.y - box.bottom);
      var d = Math.hypot(dx, dy);
      if (d < distance) { best = el; distance = d; }
    }
    return best;
  }

  function bounds(points) {
    var left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    for (var p of points) {
      left = Math.min(left, p.x);
      top = Math.min(top, p.y);
      right = Math.max(right, p.x);
      bottom = Math.max(bottom, p.y);
    }
    return { left: left, top: top, width: right - left, height: bottom - top };
  }

  function inkTarget(card, box, pad) {
    if (!card) return {};
    var target = { card: cardInfo(card).id };
    var projected = projectCard(card);
    var start;
    var end;
    var range = document.createRange();
    for (var piece of projected.nodes) {
      range.selectNodeContents(piece.node);
      var overlaps = function (r) {
        return r.width > 0 && r.height > 0
          && r.right >= box.left - pad && r.left <= box.left + box.width + pad
          && r.bottom >= box.top - pad && r.top <= box.top + box.height + pad;
      };
      if (!overlaps(range.getBoundingClientRect())) continue;
      for (var hit of piece.node.data.matchAll(/\S+/g)) {
        range.setStart(piece.node, hit.index);
        range.setEnd(piece.node, hit.index + hit[0].length);
        if (![...range.getClientRects()].some(overlaps)) continue;
        start ??= piece.offset + hit.index;
        end = piece.offset + hit.index + hit[0].length;
      }
    }
    if (start !== undefined) target.quote = quoteAt(projected.text, start, end);
    return target;
  }

  function position(point) { return point.x.toFixed(2) + " " + point.y.toFixed(2); }

  function arrowHead(start, end) {
    var angle = Math.atan2(end.y - start.y, end.x - start.x);
    var size = Math.min(13, Math.hypot(end.x - start.x, end.y - start.y) * 0.65);
    var wing = function (theta) { return xy(end.x - size * Math.cos(theta), end.y - size * Math.sin(theta)); };
    return "M" + position(end) + " L" + position(wing(angle + 0.43)) + " L" + position(wing(angle - 0.43)) + " Z";
  }

  function pathsFor(points, arrow) {
    var end = points[points.length - 1];
    if (arrow) return ["M" + position(points[0]) + " L" + position(end), arrowHead(points[0], end)];
    return [points.map(function (point, i) { return (i ? "L" : "M") + position(point); }).join(" ")];
  }

  function paintPaths(group, paths, arrow, erasable) {
    var layers = erasable ? paths.concat(paths) : paths;
    while (group.children.length > layers.length) group.lastElementChild.remove();
    layers.forEach(function (path, i) {
      var el = group.children[i] || group.appendChild(svg("path", {}));
      el.classList.toggle("pk-arrowhead", arrow && i === 1);
      el.classList.toggle("pk-erase-hit", i >= paths.length);
      el.setAttribute("d", path);
      el.setAttribute("vector-effect", "non-scaling-stroke");
    });
  }

  function paintMarks() {
    repaint = 0;
    for (var [key, mark] of marks) {
      var card = findCard(mark.card);
      var box = surface(card);
      var frame = mark.ink.frame;
      var sx = box.width / frame.width;
      var sy = box.height / frame.height;
      var dest = frame.tip && findCard(mark.to);
      var shaft = dest && /^M(-?[\d.]+) (-?[\d.]+) L/.exec(mark.ink.paths[0]);
      if (shaft) {
        var destBox = dest.getBoundingClientRect();
        var from = xy(box.left + Number(shaft[1]) * sx, box.top + Number(shaft[2]) * sy);
        var tip = xy(destBox.left + destBox.width * frame.tip[0], destBox.top + destBox.height * frame.tip[1]);
        paintPaths(mark.group, pathsFor([from, tip], true), true, mark.erasable);
        mark.group.removeAttribute("transform");
      } else {
        paintPaths(mark.group, mark.ink.paths, mark.tool === "arrow", mark.erasable);
        mark.group.setAttribute("transform", "translate(" + box.left + " " + box.top + ") scale(" + sx + " " + sy + ")");
      }
      mark.group.style.visibility = mark.card && (!card || !box.width || !box.height) ? "hidden" : "";
    }
  }

  function scheduleInk() {
    if (marks.size && !repaint) repaint = requestAnimationFrame(paintMarks);
  }

  function setInk(list) {
    var keep = new Set();
    for (var mark of list) {
      if (typeof mark?.key !== "string" || !mark.ink?.paths?.length || !mark.ink.frame?.width || !mark.ink.frame?.height) continue;
      var saved = marks.get(mark.key);
      mark.group = saved?.group || inkLayer.appendChild(svg("g", { "data-key": mark.key, class: "pk-mark" }));
      mark.group.classList.toggle("pk-erasable", mark.erasable === true);
      marks.set(mark.key, mark);
      keep.add(mark.key);
      var card = findCard(mark.card);
      var to = findCard(mark.to);
      if (card) inkObserver.observe(card);
      if (to) inkObserver.observe(to);
    }
    for (var [key, mark] of marks) if (!keep.has(key)) { mark.group.remove(); marks.delete(key); }
    scheduleInk();
  }

  function cancelStroke() {
    if (!stroke) return;
    stroke.group?.remove();
    if (inkLayer.hasPointerCapture(stroke.id)) inkLayer.releasePointerCapture(stroke.id);
    stroke = undefined;
  }

  function eraseAt(point) {
    var group = document.elementFromPoint(point.x, point.y)?.closest(".pk-erasable");
    if (!group || stroke.erased.has(group.dataset.key)) return;
    stroke.erased.add(group.dataset.key);
    post("comment-erase", { key: group.dataset.key });
  }

  function startStroke(e) {
    if (!e.isPrimary || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || stroke) return;
    if (tool !== "pen" && tool !== "arrow" && tool !== "eraser") return;
    e.preventDefault();
    window.focus();
    window.getSelection()?.removeAllRanges();
    post("comment-outside");
    var start = xy(e.clientX, e.clientY);
    inkLayer.setPointerCapture(e.pointerId);
    stroke = { id: e.pointerId, tool: tool, points: [start], card: tool === "eraser" ? null : cardAt(start, true) };
    if (tool === "eraser") {
      stroke.erased = new Set();
      eraseAt(start);
    } else {
      stroke.group = inkLayer.appendChild(svg("g", { class: "pk-mark pk-drawing" }));
    }
  }

  function moveStroke(e) {
    if (stroke?.id !== e.pointerId) return;
    var points = stroke.points;
    var last = points[points.length - 1];
    var point = xy(e.clientX, e.clientY);
    var distance = Math.hypot(point.x - last.x, point.y - last.y);
    if (stroke.tool === "eraser") {
      var samples = Math.min(160, Math.max(1, Math.ceil(distance / 6)));
      for (var i = 1; i <= samples; i++) eraseAt(xy(last.x + (point.x - last.x) * i / samples, last.y + (point.y - last.y) * i / samples));
      points[0] = point;
    } else if (distance > 0.8) {
      if (stroke.tool === "arrow" || points.length >= 850) points[points.length === 1 ? 1 : points.length - 1] = point;
      else points.push(point);
      paintPaths(stroke.group, pathsFor(points, stroke.tool === "arrow"), stroke.tool === "arrow");
    }
  }

  function finishStroke(e) {
    if (stroke?.id !== e.pointerId) return;
    moveStroke(e);
    var mark = stroke;
    cancelStroke();
    var points = mark.points;
    var box = bounds(points);
    if (mark.tool === "eraser" || Math.hypot(box.width, box.height) < 3) return;
    var frame = surface(mark.card);
    if (frame.width <= 0 || frame.height <= 0) return;
    var arrow = mark.tool === "arrow";
    var end = points[points.length - 1];
    var to = arrow ? cardAt(end, false) : null;
    var inkFrame = { width: frame.width, height: frame.height };
    if (to) {
      var tip = surface(to);
      var fraction = function (at, start, size) { return Math.max(0, Math.min(1, (at - start) / size)); };
      inkFrame.tip = [fraction(end.x, tip.left, tip.width), fraction(end.y, tip.top, tip.height)];
    }
    post("comment-drawing", {
      tool: mark.tool, rect: rectOf(box),
      target: inkTarget(mark.card, arrow ? bounds([points[0]]) : box, arrow ? 4 : 3),
      ...(to ? { to: inkTarget(to, bounds([end]), 4) } : {}),
      ink: { paths: pathsFor(points.map(function (p) { return xy(p.x - frame.left, p.y - frame.top); }), arrow), frame: inkFrame },
    });
  }

  function showMark(mark) {
    var rect = mark?.group.getBoundingClientRect();
    if (!rect || (!rect.width && !rect.height)) return null;
    window.scrollBy({ top: rect.top + rect.height / 2 - window.innerHeight / 2, behavior: "instant" });
    paintMarks();
    mark.group.classList.add("pk-ink-flash");
    setTimeout(function () { mark.group.classList.remove("pk-ink-flash"); }, 400);
    return mark.group.getBoundingClientRect();
  }

  var sheetPlace;
  var sheetRoom;

  function setSheetInset(id, rect, top) {
    if (!Number.isSafeInteger(id) || (top !== null && !Number.isFinite(top))) return;
    if (top === null) {
      if (sheetPlace?.id !== id) return;
      // Closing the parent input can move WebKit's frame before it paints a scroll event.
      var restore = sheetPlace.scroll - sheetPlace.lift;
      sheetRoom?.remove();
      sheetRoom = undefined;
      sheetPlace = undefined;
      window.scrollTo({ top: restore, behavior: "instant" });
      return;
    }
    if (!rect || !Number.isFinite(rect.y) || !Number.isFinite(rect.h) || rect.h <= 0) return;
    if (sheetPlace?.id !== id) sheetPlace = { id: id, y: rect.y + window.scrollY, height: rect.h, lift: 0 };
    if (sheetPlace.top === top) return;
    sheetPlace.top = top;
    var base = window.scrollY - sheetPlace.lift;
    var lift = Math.max(0, Math.min(sheetPlace.y + sheetPlace.height - base - top + 12, sheetPlace.y - base - 8));
    var root = document.scrollingElement;
    var room = Math.ceil(base + lift + root.clientHeight - root.scrollHeight + (sheetRoom?.offsetHeight || 0));
    if (room > 0 && lift > 0) {
      if (!sheetRoom) {
        sheetRoom = document.createElement("div");
        sheetRoom.className = "pk-sheet-room";
        sheetRoom.setAttribute("aria-hidden", "true");
        document.body.appendChild(sheetRoom);
      }
      sheetRoom.style.height = room + "px";
    } else {
      sheetRoom?.remove();
      sheetRoom = undefined;
    }
    window.scrollTo({ top: base + lift, behavior: "instant" });
    sheetPlace.scroll = window.scrollY;
    sheetPlace.lift = window.scrollY - base;
  }

  function mountInk() {
    inkLayer = svg("svg", { class: "pk-ink", "aria-hidden": "true" });
    document.documentElement.appendChild(inkLayer);
    inkLayer.addEventListener("pointerdown", startStroke);
    inkLayer.addEventListener("pointermove", moveStroke);
    inkLayer.addEventListener("pointerup", finishStroke);
    inkLayer.addEventListener("pointercancel", cancelStroke);
    window.addEventListener("scroll", function (event) {
      if (sheetPlace && (event.target === document || event.target === window)) sheetPlace.scroll = window.scrollY;
      scheduleInk();
    }, true);
    window.addEventListener("resize", scheduleInk);
    inkObserver = new ResizeObserver(scheduleInk);
    inkObserver.observe(document.body);
    new MutationObserver(function (records) {
      if (records.some(function (record) { return !inkLayer.contains(record.target); })) scheduleInk();
    }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["class", "style", "hidden"] });
  }

  function onReady() {
    if (readySent) return;
    readySent = true;
    prepareFromLabels();
    mountInk();
    post("space-ready", { cards: collectCards(), status: readStatus(), pinStates: true, spaceTools: true });
  }

  document.addEventListener("click", function (e) {
    if (commenting) return;
    var el = elemOf(e.target);
    if (!el) return;
    var fromEl = el.closest(".pk-from");
    if (fromEl) {
      var cardEl = fromEl.closest("[data-card]");
      if (cardEl) {
        e.preventDefault();
        post("trail", { card: cardInfo(cardEl) });
        return;
      }
    }
    var askEl = el.closest("[data-ask]");
    if (askEl) {
      var text = askEl.getAttribute("data-ask");
      if (text && window.peers && typeof window.peers.ask === "function") {
        e.preventDefault();
        window.peers.ask(text);
        return;
      }
    }
    var openEl = el.closest("[data-open-page]");
    if (openEl) {
      var pagePath = openEl.getAttribute("data-open-page");
      if (pagePath && window.peers && typeof window.peers.open === "function") {
        e.preventDefault();
        var line = openEl.getAttribute("data-open-line");
        var hash = openEl.getAttribute("data-open-hash");
        if (line && /^[1-9][0-9]*$/.test(line) && hash) {
          var locationHint = { line: Number(line), hash: hash };
          if (openEl.hasAttribute("data-open-task") && typeof window.peers.openTask === "function") {
            window.peers.openTask(pagePath, locationHint);
          } else {
            window.peers.open(pagePath, locationHint);
          }
        } else {
          window.peers.open(pagePath);
        }
        return;
      }
    }
    var tabEl = el.closest("[data-oui-tab]");
    if (tabEl) {
      var tabsWrap = tabEl.closest(".oui-tabs");
      if (tabsWrap) {
        e.preventDefault();
        var idx = tabEl.getAttribute("data-oui-tab");
        var tabBtns = tabsWrap.querySelectorAll(":scope > .oui-tab-list > [data-oui-tab]");
        for (var ti = 0; ti < tabBtns.length; ti++) {
          var active = tabBtns[ti].getAttribute("data-oui-tab") === idx;
          tabBtns[ti].classList.toggle("is-active", active);
          tabBtns[ti].setAttribute("aria-selected", active ? "true" : "false");
        }
        var tabPanels = tabsWrap.querySelectorAll(":scope > [data-oui-panel]");
        for (var pi = 0; pi < tabPanels.length; pi++) {
          var show = tabPanels[pi].getAttribute("data-oui-panel") === idx;
          tabPanels[pi].classList.toggle("hidden", !show);
        }
      }
    }
  });

  document.addEventListener("keydown", function (e) {
    if (!e.isTrusted || e.defaultPrevented || e.isComposing || elemOf(e.target)?.closest("input,textarea,select,[contenteditable]")) return;
    var key = e.key.toLowerCase();
    var command;
    if ((e.metaKey || e.ctrlKey) && key === "enter") command = "send";
    else if (!e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
      command = { c: "point", p: "pen", a: "arrow", e: "eraser", v: "stop", escape: "cancel" }[key];
      if (key === "tab" && selection && !window.getSelection()?.isCollapsed) command = "tab";
    }
    if (command) {
      e.preventDefault();
      if (command === "cancel") cancelStroke();
      post("comment-key", { command: command });
      return;
    }
    if (!commenting && (e.key === "Enter" || e.key === " ")) {
      var el = elemOf(e.target);
      var fromEl = el ? el.closest(".pk-from") : null;
      if (fromEl && fromEl.tagName !== "BUTTON") {
        var cardEl = fromEl.closest("[data-card]");
        if (cardEl) {
          e.preventDefault();
          post("trail", { card: cardInfo(cardEl) });
        }
      }
    }
  });

  window.addEventListener("message", function (e) {
    var d = e.data;
    if (e.source !== parent || !d || d.peers !== 1) return;
    if (d.type === "comment-mode") {
      setCommenting(d.on && ["point", "pen", "arrow", "eraser"].includes(d.tool) ? d.tool : d.on ? "point" : "read");
    } else if (d.type === "pins" && Array.isArray(d.pins) && d.pins.length <= 60) {
      setPins(d.pins, d.pinStates === true);
    } else if (d.type === "comment-ink" && Array.isArray(d.marks)) {
      setInk(d.marks);
    } else if (d.type === "comment-sheet-inset") {
      setSheetInset(d.id, d.rect, d.top);
    } else if (d.type === "show-comment-card") {
      var mark = marks.get(d.key);
      var rect = showMark(mark);
      var target = findCard(d.card);
      if (!rect && target) {
        showCommentCard(d.card);
        rect = target.getBoundingClientRect();
      }
      if (typeof d.request === "number") {
        post("comment-card-rect", { request: d.request, rect: rect && rectOf(rect) });
      }
    } else if (d.type === "hold-comment-card" && typeof d.top === "number" && isFinite(d.top)) {
      var card = findCard(d.card);
      if (card) window.scrollBy(0, card.getBoundingClientRect().top - d.top);
    } else if (d.type === "trail-card") {
      setTrailCard(typeof d.id === "string" ? d.id : null);
    } else if (d.type === "dock-inset") {
      setDockInset(d.px);
    }
  });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", onReady, { once: true });
    window.addEventListener("load", onReady, { once: true });
  } else {
    onReady();
  }
})();
