/**
 * Ask for the first state while the client script is still on its way (ADR 0069).
 * web/lib/api.ts takes this answer once, only if it is the request it was about to make.
 * The rule for `home` follows routeFromHash() in web/state.ts.
 */
(function () {
  if (typeof fetch !== "function" || typeof AbortController !== "function") return;
  // The client got here first and has asked for itself.
  if (document.documentElement.dataset.peersBootStage) return;
  var hash = location.hash.replace(/^#\/?/, "");
  try { hash = decodeURIComponent(hash); } catch { /* Home, or the client asks again */ }
  var elsewhere = /^(?:(?:p|sources|bot)\/|(?:settings|needs|needs\/updates|tasks)$|tasks\?)/.test(hash);
  var path = elsewhere ? "/api/state" : "/api/state?home=1";
  var ctrl = new AbortController();
  var response = fetch(path, { credentials: "same-origin", signal: ctrl.signal });
  // The client handles a failure when it takes the answer. Until then it is not an error.
  response.catch(function () {});
  window.peersEarlyState = { path: path, response: response, abort: function () { ctrl.abort(); } };
})();
