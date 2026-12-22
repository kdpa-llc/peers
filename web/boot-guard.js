(function () {
  function peersRoot() {
    var marked = document.querySelector('[data-peers-root="1"]');
    if (marked) return marked;
    var loader = document.querySelector(".boot-loading");
    if (loader && loader.parentElement) return loader.parentElement;
    return document.getElementById("root");
  }
  function isBooted() {
    var root = peersRoot();
    if (root && root.querySelector(".boot-loading")) return false;
    return document.documentElement.dataset.peersBooted === "1";
  }
  function bootStage() {
    return document.documentElement.dataset.peersBootStage || "";
  }
  if (isBooted()) return;

  var shown = false;
  var earlyTimer;
  var timer;
  var lastError = "";

  function stopTimers() {
    clearTimeout(earlyTimer);
    clearTimeout(timer);
  }

  function cleanText(raw, fallback) {
    var text = raw ? String(raw).replace(/\s+/g, " ").trim().slice(0, 180) : "";
    return text || (fallback || "");
  }

  function captureError(raw) {
    if (isBooted()) return;
    var text = cleanText(raw, "");
    if (text) lastError = text;
  }

  function clearShellCaches(unregister) {
    var tasks = [];
    if ("caches" in window) {
      tasks.push(
        caches.keys().then(function (keys) {
          return Promise.all(
            keys
              .filter(function (k) { return k.indexOf("peers-shell-") === 0; })
              .map(function (k) { return caches.delete(k); })
          );
        }).catch(function () {})
      );
    }
    if ("serviceWorker" in navigator) {
      tasks.push(
        navigator.serviceWorker.getRegistrations().then(function (regs) {
          return Promise.all(regs.map(function (r) {
            return (unregister ? r.unregister() : r.update()).catch(function () {});
          }));
        }).catch(function () {})
      );
    }
    return Promise.all(tasks);
  }

  function showBootError(detail) {
    if (isBooted() || shown) return;
    var root = peersRoot();
    if (!root || !root.querySelector(".boot-loading")) return;
    shown = true;
    stopTimers();

    var wrap = document.createElement("div");
    wrap.className = "boot-error";
    var card = document.createElement("div");
    card.className = "card boot-error-card";
    card.setAttribute("role", "alert");

    var h1 = document.createElement("h1");
    h1.textContent = "Peers didn't finish loading";

    var p = document.createElement("p");
    p.textContent = detail || "Check your connection or reload to try again.";

    var st = bootStage() || "script";
    var sw = ("serviceWorker" in navigator && navigator.serviceWorker.controller) ? "active" : "none";
    var errText = cleanText(document.documentElement.dataset.peersBootError || lastError, "");
    var diag = document.createElement("p");
    diag.className = "boot-error-detail";
    diag.textContent = "Stage: " + st + " · SW: " + sw + (errText ? " · " + errText : "");

    var actions = document.createElement("div");
    actions.className = "boot-error-actions";

    var btn = document.createElement("button");
    btn.className = "btn primary wide";
    btn.type = "button";
    btn.textContent = "Reload";
    btn.addEventListener("click", function () {
      btn.disabled = true;
      btn.textContent = "Reloading…";
      var reloaded = false;
      var finish = function () {
        if (reloaded) return;
        reloaded = true;
        location.reload();
      };
      setTimeout(finish, 800);
      clearShellCaches(true).finally(finish);
    });

    actions.appendChild(btn);
    if (document.querySelector('script[src="/web/rooms/client.js"]')) {
      // The modular route works independently if the installed bundle failed.
      // Keep the destination, never replay a pairing query or clear vault data.
      var original = document.createElement("button");
      original.type = "button";
      original.className = "btn wide";
      original.textContent = "Open original Peers";
      original.addEventListener("click", function () {
        location.replace("/?rooms=off" + location.hash);
      });
      actions.appendChild(original);
    }
    card.appendChild(h1);
    card.appendChild(p);
    card.appendChild(diag);
    card.appendChild(actions);
    wrap.appendChild(card);

    while (root.firstChild) root.removeChild(root.firstChild);
    root.appendChild(wrap);
  }

  function onFailure(detail) {
    if (isBooted() || shown) return;
    stopTimers();
    var recovered = true;
    try {
      recovered = sessionStorage.getItem("peers.swRecover") === "1";
    } catch {
      recovered = true;
    }
    var hasController = "serviceWorker" in navigator && Boolean(navigator.serviceWorker.controller);
    if (hasController && !recovered) {
      try {
        sessionStorage.setItem("peers.swRecover", "1");
      } catch {
        showBootError(detail);
        return;
      }
      var reloaded = false;
      var finish = function () {
        if (reloaded) return;
        reloaded = true;
        location.reload();
      };
      setTimeout(finish, 800);
      clearShellCaches(true).finally(finish);
      return;
    }
    showBootError(detail);
  }

  var appScript = document.querySelector('script[type="module"][src="/web/app.ts"], script[type="module"][src="/web/rooms/client.js"]');
  if (appScript) {
    appScript.addEventListener("error", function () {
      captureError("Failed to load " + appScript.getAttribute("src"));
      onFailure("A script failed to load. Reload to try again.");
    });
  }

  window.addEventListener("error", function (e) {
    if (isBooted()) return;
    var sameOrigin = !e || !e.filename || e.filename.indexOf(location.origin) === 0;
    if (!sameOrigin) return;
    captureError((e && (e.message || (e.error && e.error.message))) || "Script error");
    if (!bootStage()) {
      setTimeout(function () {
        if (!isBooted() && !bootStage()) onFailure("Peers couldn't start. Reload to try again.");
      }, 150);
    }
  });

  window.addEventListener("unhandledrejection", function (e) {
    if (isBooted()) return;
    var reason = e && e.reason;
    var msg = reason instanceof Error ? reason.message : typeof reason === "string" ? reason : (reason ? String(reason) : "");
    captureError(msg || "Unhandled rejection");
  });

  earlyTimer = setTimeout(function () {
    var root = peersRoot();
    if (!isBooted() && !bootStage() && root && root.querySelector(".boot-loading")) {
      onFailure("Peers didn't start in time. Reload to try again.");
    }
  }, 8000);

  timer = setTimeout(function () {
    var root = peersRoot();
    if (!isBooted() && root && root.querySelector(".boot-loading")) {
      onFailure("This is taking longer than expected. Reload to try again.");
    }
  }, 12000);
})();
