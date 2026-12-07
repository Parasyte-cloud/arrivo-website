// "Add to home screen" for the web driver app.
// Android/Chrome offers a real install button. iPhone has no install API, so the card shows the
// two taps instead. The card never shows inside the installed app, and "Not now" is remembered.
(function () {
  "use strict";
  var KEY = "arrivo_driver_install_later";
  var card = document.getElementById("installCard");
  if (!card) return;
  var standalone = (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) || window.navigator.standalone === true;
  var later = false; try { later = localStorage.getItem(KEY) === "1"; } catch (e) { /* storage blocked */ }
  if (standalone || later) return;
  var deferred = null;
  var btn = document.getElementById("installBtn"), text = document.getElementById("installText");
  var ios = /iphone|ipad|ipod/i.test(navigator.userAgent) && !window.MSStream;

  window.addEventListener("beforeinstallprompt", function (e) {
    e.preventDefault(); deferred = e;
    btn.hidden = false; card.hidden = false;
  });
  window.addEventListener("appinstalled", function () { card.hidden = true; deferred = null; });
  btn.addEventListener("click", function () {
    if (!deferred) return;
    deferred.prompt();
    deferred.userChoice.then(function () { deferred = null; card.hidden = true; }).catch(function () { /* ignore */ });
  });
  document.getElementById("installLater").addEventListener("click", function () {
    card.hidden = true; try { localStorage.setItem(KEY, "1"); } catch (e) { /* ignore */ }
  });
  if (ios) {
    text.textContent = "To install: tap the Share button in Safari, then Add to Home Screen. Keep the app open on screen during trips so riders can see you.";
    card.hidden = false;
  }
})();
