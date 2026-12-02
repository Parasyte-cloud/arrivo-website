(function () {
  "use strict";

  // ── Configuration -- replace before going live ──────────────────────────
  var API_BASE_URL = "https://api.ridearrivo.com"; // same as script.js -- point at your deployed backend
  // PAYSTACK_PUBLIC_KEY now lives in paystack-config.js (loaded before this
  // file in book.html) -- shared with track.html's tip flow so the two
  // can't drift out of sync again (see that file for why).

  var SUPPORTED_LANGS = ["en", "fr", "zh", "hi", "de", "es", "pt", "ar", "tr"];
  var LANG_LABELS = { en: "EN", fr: "FR", zh: "中文", hi: "हि", de: "DE", es: "ES", pt: "PT", ar: "ع", tr: "TR" };
  var LANG_KEY = "arrivo_site_lang";

  // Anything that started as free text the person typed (name, pickup
  // address, flight number, etc.) gets run through this before it's ever
  // put into innerHTML. Without it, someone could type e.g. an <img onerror>
  // payload as their name and have it execute in their own or someone
  // else's browser (rider info is later rendered on the driver's screen).
  function escapeHtml(str) {
    var div = document.createElement("div");
    div.textContent = str == null ? "" : String(str);
    return div.innerHTML;
  }

  var state = {
    name: "", email: "", phone: "", whatsapp: "", country: "", agreedToTerms: false, dashcamConsent: false,
    token: null,
    bookingFor: "self", passengerName: "",
    emergencyContactName: "", emergencyContactPhone: "",
    flightNumber: "",
    flightDate: "",
    passengerSurname: "",
    pnr: "",
    adults: 1, children: 0,
    carryOnBags: 1, checkedBags: 1, bulky: false,
    bookingType: "one_way", durationDays: 1, multiplier: 1, fullDayCount: 1,
    scheduledPickupAt: null, linkedRideId: null,
    vehicle: "sedan", vehicleBasePrice: 8500,
    vehicleManuallyPicked: false,
    pickup: "", stops: [],
    pickupLatLng: null, dropoffLatLng: null,
    securityEscort: false, fleetSize: 0, luxury: false,
    distanceKm: null, durationMin: null,
    paymentMethod: "card", walletBalanceNaira: 0,
    userLocation: null, locationPermission: null, excludedAreaMatch: null,
  };

  // ── Uber-style rebuild: cross-step validator hooks ──────────────────────
  // The old 5-tab wizard is now 3 screens (Trip / You & Ride / Review & Pay)
  // -- each screen's single Continue button now has to run validation that
  // used to live on two separate steps. Rather than duplicating that logic,
  // each contributing init function (initStep1, initStep2) assigns its
  // validator function here once, and the screen's actual Continue handler
  // (in initStep4 for Trip, initStep3 for You & Ride) calls it first. All of
  // these init functions share this one closure, so this is just a plain
  // variable, not global state.
  var flightValidator = null; // set by initStep2 -- validates flight/schedule fields
  var contactFieldsValidator = null; // set by initStep1 -- validates contact fields
  var saveContactProfileFn = null; // set by initStep1 -- persists contact fields to the rider's profile

  // ───────────────────────── i18n (same pattern as script.js) ─────────────────────────
  function getNested(obj, path) {
    return path.split(".").reduce(function (acc, key) { return acc && acc[key]; }, obj);
  }

  function applyLanguage(lang) {
    var dict = I18N[lang] || I18N.en;
    document.documentElement.lang = lang;
    document.documentElement.dir = lang === "ar" ? "rtl" : "ltr";

    document.querySelectorAll("[data-i18n]").forEach(function (el) {
      if (lang === "ar") el.setAttribute("dir", "auto"); else if (el.getAttribute("dir") === "auto") el.removeAttribute("dir");
      var value = getNested(dict, el.getAttribute("data-i18n"));
      if (value != null) el.innerHTML = value;
    });
    document.querySelectorAll("[data-i18n-placeholder]").forEach(function (el) {
      var value = getNested(dict, el.getAttribute("data-i18n-placeholder"));
      if (value != null) el.setAttribute("placeholder", value);
    });
    document.querySelectorAll(".lang-opt").forEach(function (btn) {
      btn.classList.toggle("active", btn.getAttribute("data-lang") === lang);
    });

    var label = document.getElementById("langTriggerLabel");
    if (label) label.textContent = LANG_LABELS[lang] || lang.toUpperCase();

    localStorage.setItem(LANG_KEY, lang);
  }

  function currentLang() {
    return SUPPORTED_LANGS.indexOf(document.documentElement.lang) !== -1 ? document.documentElement.lang : "en";
  }

  function t(path) {
    return getNested(I18N[currentLang()], path) || getNested(I18N.en, path) || path;
  }

  // Same idea as t(), but for copy that needs a runtime value spliced in
  // (a passenger count, a vehicle name) -- replaces {token} placeholders in
  // the translated string. Simple on purpose: this app has no existing
  // templated-string convention, and a real i18n formatting library would
  // be overkill for a handful of strings.
  function tFormat(path, replacements) {
    var str = t(path);
    Object.keys(replacements || {}).forEach(function (key) {
      str = str.replace(new RegExp("\\{" + key + "\\}", "g"), replacements[key]);
    });
    return str;
  }

  // "dropoff" (Airport Drop-off) is priced and location-gathered exactly
  // like "one_way" (Airport Pickup) -- both are per-location trips with a
  // real pickup/destination address, unlike the flat-rate multi-day
  // charter types. Used everywhere a check used to just be
  // `bookingType === "one_way"` before Airport Drop-off existed.
  function isOneWayStyle(bookingType) {
    return bookingType === "one_way" || bookingType === "dropoff";
  }

  function closeLangMenu() {
    var dropdown = document.getElementById("langDropdown");
    var menu = document.getElementById("langMenu");
    var trigger = document.getElementById("langTrigger");
    if (!dropdown || !menu) return;
    dropdown.classList.remove("open");
    menu.hidden = true;
    if (trigger) trigger.setAttribute("aria-expanded", "false");
  }

  function initLanguage() {
    var saved = localStorage.getItem(LANG_KEY);
    var browserLang = (navigator.language || "en").slice(0, 2);
    var detected = SUPPORTED_LANGS.indexOf(browserLang) !== -1 ? browserLang : "en";
    applyLanguage(saved || detected);

    document.querySelectorAll(".lang-opt").forEach(function (btn) {
      btn.addEventListener("click", function () {
        applyLanguage(btn.getAttribute("data-lang"));
        closeLangMenu();
      });
    });

    var dropdown = document.getElementById("langDropdown");
    var trigger = document.getElementById("langTrigger");
    var menu = document.getElementById("langMenu");
    if (!dropdown || !trigger || !menu) return;

    trigger.addEventListener("click", function (e) {
      e.stopPropagation();
      closeServicesMenu();
      var isOpen = dropdown.classList.toggle("open");
      menu.hidden = !isOpen;
      trigger.setAttribute("aria-expanded", String(isOpen));
    });

    document.addEventListener("click", function (e) {
      if (!dropdown.contains(e.target)) closeLangMenu();
    });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape") closeLangMenu();
    });
  }

  // ───────────────────────── Services nav dropdown ─────────────────────
  // Same pattern as the language dropdown above, listing the four Arrivo
  // products. ArrivoBoat/ArrivoAir show as non-interactive "Coming soon"
  // rows (no href) until their subdomains are actually live.
  function closeServicesMenu() {
    var dropdown = document.getElementById("servicesDropdown");
    var menu = document.getElementById("servicesMenu");
    var trigger = document.getElementById("servicesTrigger");
    if (!dropdown || !menu) return;
    dropdown.classList.remove("open");
    menu.hidden = true;
    if (trigger) trigger.setAttribute("aria-expanded", "false");
  }

  function initServicesDropdown() {
    var dropdown = document.getElementById("servicesDropdown");
    var trigger = document.getElementById("servicesTrigger");
    var menu = document.getElementById("servicesMenu");
    if (!dropdown || !trigger || !menu) return;

    trigger.addEventListener("click", function (e) {
      e.stopPropagation();
      closeLangMenu();
      var isOpen = dropdown.classList.toggle("open");
      menu.hidden = !isOpen;
      trigger.setAttribute("aria-expanded", String(isOpen));
    });

    document.addEventListener("click", function (e) {
      if (!dropdown.contains(e.target)) closeServicesMenu();
    });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape") closeServicesMenu();
    });
  }

  // ───────────────────────── API helpers ─────────────────────────
  function api(path, options) {
    options = options || {};
    // credentials:"include" sends the shared single sign-on cookie (set by the
    // API for .ridearrivo.com). The API answers with an exact-origin CORS
    // allowlist plus Access-Control-Allow-Credentials, so this is safe; a
    // Bearer token, when present, still takes precedence server-side.
    // A hung connection used to leave "Calculating your exact fare" up and the
    // Pay button disabled forever. Abort after 30 seconds so the existing
    // {ok:false, status:0} path (retry button, error line) runs.
    var controller = typeof AbortController === "function" ? new AbortController() : null;
    var timer = controller ? setTimeout(function () { controller.abort(); }, 30000) : null;
    return fetch(API_BASE_URL + path, {
      credentials: "include",
      ...options,
      ...(controller ? { signal: controller.signal } : {}),
      headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (timer) clearTimeout(timer);
        return { ok: res.ok, status: res.status, data: data };
      });
    }).catch(function () {
      if (timer) clearTimeout(timer);
      // fetch() itself rejected -- offline, server unreachable, CORS, etc.
      // Previously uncaught here, so every caller's .then(...) simply never
      // ran on a network failure: renderReview() left loadingText visible
      // and payBtn disabled forever with no error shown, since its only
      // handling was inside the .then. Resolving the same {ok:false} shape
      // every other failure already uses means every existing caller's
      // "if (!result.ok)" branch now handles this case too, with zero
      // changes needed at each call site.
      return { ok: false, status: 0, data: { error: "Couldn't reach the server. Please check your connection and try again." } };
    });
  }

  function authHeader() {
    // A cookie-only session has no token. Never send "Bearer null": the API
    // gives a Bearer header priority over the cookie and would reject it.
    return state.token ? { Authorization: "Bearer " + state.token } : {};
  }

  // ───────────────────────── Step navigation ─────────────────────────
  function goToStep(n) {
    document.querySelectorAll(".step").forEach(function (el) {
      el.hidden = el.getAttribute("data-step") !== String(n);
    });
    document.querySelectorAll("#progress li").forEach(function (li) {
      var step = Number(li.getAttribute("data-step"));
      li.classList.toggle("active", step === n);
      li.classList.toggle("done", step < n);
    });
  }

  // ───────────────────────── Step 1: Contact ─────────────────────────
  function initStep1() {
    var contactError = document.getElementById("contactError");
    var whatsappField = arrivoBuildPhoneInput(document.getElementById("whatsappInputContainer"), {
      placeholder: t("booking.whatsapp"),
    });
    var passengerPhoneField = arrivoBuildPhoneInput(document.getElementById("passengerPhoneContainer"), {
      placeholder: t("booking.passengerWhatsapp"),
    });
    var emergencyPhoneField = arrivoBuildPhoneInput(document.getElementById("emergencyPhoneContainer"), {
      placeholder: t("booking.emergencyContactPhonePlaceholder"),
    });

    function showError(el, msg) {
      el.hidden = false;
      if (msg) el.textContent = msg;
    }
    function hideError(el) { el.hidden = true; }

    // "Who is this ride for" -- myself vs. someone else. The top WhatsApp
    // field is always the account holder's own number; when it's for
    // someone else, a separate "Passenger's WhatsApp number" field appears
    // alongside their name, so the two numbers are always visibly distinct
    // fields rather than one field being relabeled and reused.
    var forWhoToggle = document.getElementById("forWhoToggle");
    var passengerFields = document.getElementById("passengerFields");
    if (forWhoToggle) {
      forWhoToggle.querySelectorAll(".for-who-opt").forEach(function (btn) {
        btn.addEventListener("click", function () {
          state.bookingFor = btn.getAttribute("data-for");
          forWhoToggle.querySelectorAll(".for-who-opt").forEach(function (b) {
            b.classList.toggle("is-active", b === btn);
          });
          if (passengerFields) passengerFields.hidden = state.bookingFor !== "other";
        });
      });
    }

    // Prefill the read-only name/email summary from the already-authenticated
    // rider's profile -- registration happened on signup.html/login.html
    // before they ever reached this page.
    api("/api/auth/me", { headers: authHeader() }).then(function (result) {
      if (result.ok) {
        state.name = result.data.user.name;
        state.email = result.data.user.email;
        document.getElementById("profileName").textContent = state.name;
        document.getElementById("profileEmail").textContent = state.email;
        if (result.data.user.whatsapp_number) {
          // Stored as a full international number (e.g. "+2348011112222") --
          // split it back into country code + national number for the two-part input.
          var stored = result.data.user.whatsapp_number;
          var match = ARRIVO_COUNTRY_CODES
            .slice()
            .sort(function (a, b) { return b.dial.length - a.dial.length; }) // longest dial code first, so +234 doesn't get shadowed by +2
            .find(function (c) { return stored.indexOf(c.dial) === 0; });
          if (match) whatsappField.setRaw(match.dial, stored.slice(match.dial.length));
        }
        if (result.data.user.country_of_residence) document.getElementById("fCountry").value = result.data.user.country_of_residence;
        if (result.data.user.emergency_contact_name) document.getElementById("fEmergencyName").value = result.data.user.emergency_contact_name;
        if (result.data.user.emergency_contact_phone) {
          var eStored = result.data.user.emergency_contact_phone;
          var eMatch = ARRIVO_COUNTRY_CODES
            .slice()
            .sort(function (a, b) { return b.dial.length - a.dial.length; })
            .find(function (c) { return eStored.indexOf(c.dial) === 0; });
          if (eMatch) emergencyPhoneField.setRaw(eMatch.dial, eStored.slice(eMatch.dial.length));
        }
      } else if (result.status === 401 || result.status === 403) {
        // Token expired or invalid -- send them back to log in properly.
        localStorage.removeItem("arrivo_rider_token");
        window.location.href = "login.html?next=book.html";
      } else {
        // 429/5xx or other transient failure: keep the session and the trip.
        // The rider can still continue; profile prefill just didn't load.
        console.warn("[arrivo booking] profile check failed with status", result.status);
      }
    }).catch(function (err) {
      // Offline / DNS / timeout: never treat as a logout.
      console.warn("[arrivo booking] profile check unreachable:", err);
    });

    // Was the "contactContinue" click handler, back when Contact was its own
    // step with its own Continue button. Contact is now the top half of the
    // "You & Ride" screen (Step 2), whose single Continue button also has to
    // validate the luggage/vehicle fields below it -- so this only validates
    // and stores the contact fields; the actual navigation and the luggage/
    // vehicle checks live in initStep3's "rideContinue" handler, which calls
    // this first via the contactFieldsValidator hook above.
    function validateContactFields() {
      hideError(contactError);

      var phoneResult = whatsappField.getValue();
      if (!phoneResult.valid) {
        showError(contactError, phoneResult.message);
        return false;
      }
      state.whatsapp = phoneResult.full;
      state.country = document.getElementById("fCountry").value.trim();
      state.agreedToTerms = document.getElementById("fAgree").checked;
      state.dashcamConsent = document.getElementById("fDashcamConsent").checked;

      if (state.bookingFor === "other") {
        var passengerNameInput = document.getElementById("fPassengerName");
        state.passengerName = passengerNameInput ? passengerNameInput.value.trim() : "";
        if (!state.passengerName) {
          showError(contactError, t("booking.passengerNameRequired"));
          return false;
        }
        var passengerPhoneResult = passengerPhoneField.getValue();
        if (!passengerPhoneResult.valid) {
          showError(contactError, t("booking.passengerWhatsappRequired"));
          return false;
        }
        if (passengerPhoneResult.full === state.whatsapp) {
          showError(contactError, t("booking.samePassengerNumber"));
          return false;
        }
        state.passengerWhatsapp = passengerPhoneResult.full;
      } else {
        state.passengerName = "";
        state.passengerWhatsapp = state.whatsapp;
      }

      var emergencyNameInput = document.getElementById("fEmergencyName");
      state.emergencyContactName = emergencyNameInput ? emergencyNameInput.value.trim() : "";
      if (!state.emergencyContactName) {
        showError(contactError, t("booking.emergencyContactNameRequired"));
        return false;
      }
      var emergencyPhoneResult = emergencyPhoneField.getValue();
      if (!emergencyPhoneResult.valid) {
        showError(contactError, t("booking.emergencyContactPhoneRequired"));
        return false;
      }
      if (emergencyPhoneResult.full === state.whatsapp || emergencyPhoneResult.full === state.passengerWhatsapp) {
        showError(contactError, t("booking.emergencyContactSameAsRider"));
        return false;
      }
      state.emergencyContactPhone = emergencyPhoneResult.full;

      if (!state.country) {
        showError(contactError, "Please enter your country of residence.");
        return false;
      }
      if (!state.dashcamConsent) {
        showError(contactError, t("booking.dashcamConsentRequired"));
        return false;
      }
      if (!state.agreedToTerms) {
        showError(contactError, "Please agree to the privacy policy and terms of service to continue.");
        return false;
      }
      return true;
    }

    // Save WhatsApp/Country to the rider's profile for next time. Only
    // called once every field on the combined "You & Ride" screen has
    // validated -- see initStep3's rideContinue handler.
    function saveContactProfile() {
      var profilePatch = {
        countryOfResidence: state.country,
        whatsappNumber: state.whatsapp,
        emergencyContactName: state.emergencyContactName,
        emergencyContactPhone: state.emergencyContactPhone,
      };
      return api("/api/auth/me", {
        method: "PATCH",
        headers: authHeader(),
        body: JSON.stringify(profilePatch),
      });
    }

    contactFieldsValidator = validateContactFields;
    saveContactProfileFn = saveContactProfile;
  }

  // ───────────────────────── Step 2: Trip type + Flight ─────────────────────────
  // Booking type now lives here (moved from the old Luggage & Vehicle
  // step) specifically so the flight-number question can react to it:
  // one-way airport pickups need a flight number (it's the only way to
  // track ETA), but multi-day charter bookings (full_day/week/month) have
  // no single flight to track, so they skip this question entirely rather
  // than being blocked by a required field that doesn't apply to them.
  // Mirrors ON_THE_GO_ONLY_HOURS in arrivo-backend/services/bookingWindow.js.
  // Under this many hours the API refuses a standard booking and offers On the
  // Go. Was 12, lowered to 3 in Oct 2026 so same-day bookings go through.
  // Change this and the backend together.
  var MIN_STANDARD_BOOKING_HOURS = 3;

  // Mirrors arrivo-backend/services/flightInput.js, so a mistake shows here instead of at checkout.
  // A flight is tracked by number and date. A booking code (PNR) is an airline reservation record
  // that no flight status service can look up, so it has its own optional box.
  var FLIGHT_IATA = /^([A-Z][A-Z0-9]|[A-Z0-9][A-Z])(\d{1,4})([A-Z])?$/;
  var FLIGHT_ICAO = /^([A-Z]{3})(\d{1,4})([A-Z])?$/;
  function squashCode(v) { return String(v || "").toUpperCase().replace(/[\s\-._\/]+/g, ""); }
  function flightNumberProblem(v) {
    var s = squashCode(v);
    if (!s || FLIGHT_IATA.test(s) || FLIGHT_ICAO.test(s)) return null;
    if (/^[A-Z0-9]{5,8}$/.test(s) && /\d/.test(s) && /[A-Z]/.test(s)) {
      return t("booking.errFlightPnr");
    }
    return t("booking.errFlightFormat");
  }
  function flightDateProblem(v, today) {
    var s = String(v || "").trim();
    if (!s) return null;
    var m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return t("booking.errDateFormat");
    var d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    if (d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) return t("booking.errDateReal");
    return s < today ? t("booking.errDatePast") : null;
  }
  function pnrProblem(v) {
    var s = squashCode(v);
    return !s || /^[A-Z0-9]{5,8}$/.test(s) ? null : t("booking.errPnr");
  }
  function lagosTodayString() {
    return window.ArrivoLate ? window.ArrivoLate.lagosNow().date : new Date().toISOString().slice(0, 10);
  }

  function initStep2() {
    var resultBox = document.getElementById("flightResult");
    var errorBox = document.getElementById("flightError");
    var requiredErrorBox = document.getElementById("flightRequiredError");
    var flightInput = document.getElementById("fFlight");
    var flightDateInput = document.getElementById("fFlightDate");
    var surnameInput = document.getElementById("fSurname");
    var pnrInput = document.getElementById("fPnr");
    var flightFormatError = document.getElementById("flightFormatError");
    var flightDateError = document.getElementById("flightDateError");
    var pnrError = document.getElementById("pnrError");
    if (flightDateInput) { flightDateInput.min = lagosTodayString(); }
    var flightSection = document.getElementById("flightNumberSection");
    var flightLabel = document.getElementById("flightSectionLabel");
    var flightSub = document.getElementById("flightSectionSub");
    var scheduledSection = document.getElementById("scheduledPickupSection");
    var scheduledErrorBox = document.getElementById("scheduledPickupError");
    var dateInput = document.getElementById("fScheduledDate");
    var timeInput = document.getElementById("fScheduledTime");
    // Can't be a static HTML attribute since "today" changes -- set it once
    // here instead, so the date picker itself refuses a past date (immediate
    // feedback) rather than only learning it's invalid after hitting Continue.
    if (dateInput) {
      // Lagos "today", not the UTC date (wrong for the first hour after
      // midnight in Lagos) and not the device's date (wrong abroad).
      dateInput.min = window.ArrivoLate ? window.ArrivoLate.lagosNow().date : new Date().toISOString().slice(0, 10);
    }
    var bookingChips = Array.prototype.slice.call(document.querySelectorAll("#bookingTypeOptions .booking-type-chip"));
    var fullDayCountSection = document.getElementById("fullDayCountSection");
    var fullDayCountInput = document.getElementById("fFullDayCountInput");
    // Matches CHARTER_MULTIPLIER.full_day in arrivo-backend/services/fare.js
    // -- a single full day's multiplier, before any multi-day count is applied.
    var FULL_DAY_BASE_MULTIPLIER = 6;

    // No preset ceiling here -- any whole number the rider types (8, 18, 78...)
    // is accepted and the fare calculated on checkout. Only a floor of 1 and
    // a fallback to 1 for non-numeric input. The backend still enforces a
    // generous sanity-check upper bound server-side (MAX_FULL_DAY_COUNT in
    // arrivo-backend/services/fare.js) purely to reject garbage input.
    function setFullDayCount(n) {
      var normalized = Math.max(Math.round(Number(n)) || 1, 1);
      state.fullDayCount = normalized;
      state.durationDays = normalized;
      state.multiplier = FULL_DAY_BASE_MULTIPLIER * normalized;
      if (fullDayCountInput) fullDayCountInput.value = normalized;
      updatePriceLabels();
      recalculateFareEstimate();
    }

    if (fullDayCountInput) {
      fullDayCountInput.addEventListener("change", function () {
        setFullDayCount(fullDayCountInput.value);
      });
    }

    // Default the date picker to two days out at 09:00. It used to default
    // to tomorrow 09:00, which is inside the backend's 12-hour booking
    // window for anyone booking after 9pm, so the default itself was
    // unbookable.
    if (dateInput && !dateInput.value) {
      var defaultDay = new Date();
      defaultDay.setDate(defaultDay.getDate() + 2);
      dateInput.value = defaultDay.getFullYear() + "-" + String(defaultDay.getMonth() + 1).padStart(2, "0") + "-" + String(defaultDay.getDate()).padStart(2, "0");
    }
    if (timeInput && !timeInput.value) timeInput.value = "09:00";

    function updateFlightSectionVisibility() {
      var isOneWay = state.bookingType === "one_way";
      var isDropoff = state.bookingType === "dropoff";
      var isFullDay = state.bookingType === "full_day";
      flightSection.hidden = !isOneWayStyle(state.bookingType);
      scheduledSection.hidden = !isDropoff;
      fullDayCountSection.hidden = !isFullDay;
      if (!isOneWay) requiredErrorBox.hidden = true;
      if (!isDropoff) scheduledErrorBox.hidden = true;

      // Airport Pickup: flight number required (it's the only way to track
      // an arriving rider's ETA). Airport Drop-off: optional (useful for
      // delay-awareness -- timing already comes from the scheduled date/time
      // above, not from a flight-landing event).
      if (isDropoff) {
        flightLabel.textContent = t("booking.flightTitleOptional");
        flightSub.textContent = t("booking.flightSubOptional");
      } else if (isOneWay) {
        flightLabel.textContent = t("booking.flightTitle");
        flightSub.textContent = t("booking.flightSub");
      }
    }

    bookingChips.forEach(function (chip) {
      chip.addEventListener("click", function () {
        bookingChips.forEach(function (c) { c.classList.remove("selected"); });
        chip.classList.add("selected");
        state.bookingType = chip.getAttribute("data-type");
        state.durationDays = Number(chip.getAttribute("data-days"));
        state.multiplier = Number(chip.getAttribute("data-multiplier"));
        // Reset back to a single day each time "Full Day" is (re)selected --
        // same "leave it as it is" default as landing on the step fresh.
        if (state.bookingType === "full_day") setFullDayCount(1);
        updateFlightSectionVisibility();
        updatePriceLabels();
        recalculateFareEstimate(); // the live fare box (Step 2) is priced differently per booking type
      });
    });
    updateFlightSectionVisibility(); // set initial state on first load (defaults to one-way)

    // Flight number is required for one-way bookings -- it's the only way
    // we can actually track a rider's flight and know their real arrival
    // time (see arrivo-backend/routes/flights.js). Clear the "required"
    // warning as soon as they start typing again, rather than leaving it
    // stuck up after they've already fixed it.
    flightInput.addEventListener("input", function () {
      requiredErrorBox.hidden = true;
      var msg = flightNumberProblem(flightInput.value);
      flightFormatError.hidden = !msg;
      flightFormatError.textContent = msg || "";
    });
    if (flightDateInput) flightDateInput.addEventListener("input", function () { flightDateError.hidden = true; });
    if (pnrInput) pnrInput.addEventListener("input", function () { pnrError.hidden = true; });
    [dateInput, timeInput].forEach(function (el) {
      if (el) el.addEventListener("input", function () { scheduledErrorBox.hidden = true; });
    });

    document.getElementById("trackFlightBtn").addEventListener("click", function () {
      var flightNumber = flightInput.value.trim().toUpperCase();
      resultBox.hidden = true;
      errorBox.hidden = true;
      if (!flightNumber) return;
      var formatMsg = flightNumberProblem(flightNumber);
      if (formatMsg) { errorBox.hidden = false; errorBox.textContent = formatMsg; return; }

      // requireAuth on the backend route means this call needs the rider's
      // Bearer token like every other authenticated call on this page --
      // omitting headers: authHeader() here made every click on this
      // button fail with "Missing or malformed Authorization header",
      // which is exactly the confusing, booking-looking error riders were
      // screenshotting and reporting as "can't book a ride".
      api("/api/flights/status?flightNumber=" + encodeURIComponent(flightNumber) + "&arrIata=LOS" +
        (flightDateInput && flightDateInput.value && !flightDateProblem(flightDateInput.value, lagosTodayString()) ? "&date=" + encodeURIComponent(flightDateInput.value) : ""), { headers: authHeader() }).then(function (result) {
        if (result.ok) {
          resultBox.hidden = false;
          resultBox.innerHTML =
            "<strong>" + escapeHtml(result.data.airline || "") + " " + escapeHtml(result.data.flightNumber || "") + "</strong>" +
            (result.data.arrival && result.data.arrival.estimated
              ? new Date(result.data.arrival.estimated).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
              : "");
        } else {
          // Show the server's actual message (it already distinguishes
          // "not found yet" from a real lookup failure -- see
          // arrivo-backend/routes/flights.js) instead of one hardcoded
          // string for every failure. Previously this always showed the
          // static "double-check the number" copy even when the real
          // cause was a server-side error, which was misleading.
          errorBox.hidden = false;
          errorBox.textContent = (result.data && result.data.error) || t("booking.flightNotFound");
        }
      }).catch(function () {
        errorBox.hidden = false;
        errorBox.textContent = t("booking.flightNotFound");
      });
    });

    // Was the "flightContinue" click handler, back when Flight/schedule was
    // its own step. Flight/schedule fields are now the top half of the
    // "Trip" screen (Step 1), whose single Continue button also has to
    // validate the pickup/drop-off route below it -- so this only validates
    // and stores the flight/schedule fields; navigation and the route
    // validation live in initStep4's "tripContinue" handler, which calls
    // this first via the flightValidator hook above.
    function validateFlightAndSchedule() {
      if (!isOneWayStyle(state.bookingType)) {
        // Charter bookings don't have a flight to track.
        state.flightNumber = "";
        state.flightDate = "";
        state.passengerSurname = "";
        state.pnr = "";
        return true;
      }

      if (state.bookingType === "dropoff") {
        var dateVal = dateInput.value;
        // No silent default time: the rider has to choose one, otherwise a
        // booking could be made for 09:00 that they never picked.
        var timeVal = timeInput.value;
        // The rider types a Lagos wall-clock time. Build the real instant
        // explicitly so a device in another timezone sends the right one.
        var scheduled = dateVal && timeVal
          ? (window.ArrivoLate ? window.ArrivoLate.lagosInstant(dateVal, timeVal) : new Date(dateVal + "T" + timeVal + ":00+01:00"))
          : null;
        if (scheduledErrorBox.dataset.defaultText == null) scheduledErrorBox.dataset.defaultText = scheduledErrorBox.textContent;
        scheduledErrorBox.textContent = scheduledErrorBox.dataset.defaultText;
        if (!scheduled || isNaN(scheduled.getTime()) || scheduled.getTime() <= Date.now()) {
          scheduledErrorBox.hidden = false;
          return false;
        }
        // Mirrors arrivo-backend/services/bookingWindow.js ON_THE_GO_ONLY_HOURS.
        // Caught here so the rider fixes the time now, not after filling in
        // the rest of the form. Instead of a dead-end error, open the
        // dialog: change the time, or send what they filled in to Support.
        if (scheduled.getTime() - Date.now() < MIN_STANDARD_BOOKING_HOURS * 60 * 60 * 1000) {
          scheduledErrorBox.hidden = true;
          // If the dialog script did not load, do not leave Continue dead:
          // carry on, and the server (or the card path's pre-check) answers
          // the too-soon booking with its own message and the WhatsApp number.
          if (openLateRequest(scheduled, null)) return false;
        }
        scheduledErrorBox.hidden = true;
        state.scheduledPickupAt = scheduled.toISOString();
      } else {
        state.scheduledPickupAt = null;
      }

      // Flight number is required for Airport Pickup, optional for Airport
      // Drop-off (timing already comes from the scheduled date/time above).
      var flightNumber = flightInput.value.trim().toUpperCase();
      if (state.bookingType === "one_way" && !flightNumber) {
        requiredErrorBox.hidden = false;
        flightInput.focus();
        return false;
      }
      requiredErrorBox.hidden = true;

      var numberMsg = flightNumberProblem(flightNumber);
      if (numberMsg) {
        flightFormatError.hidden = false;
        flightFormatError.textContent = numberMsg;
        flightInput.focus();
        return false;
      }
      flightFormatError.hidden = true;

      var dateVal2 = flightDateInput ? flightDateInput.value.trim() : "";
      var dateMsg = !dateVal2 && state.bookingType === "one_way" ? t("booking.errDateRequired") : flightDateProblem(dateVal2, lagosTodayString());
      if (dateMsg) {
        flightDateError.hidden = false;
        flightDateError.textContent = dateMsg;
        if (flightDateInput) flightDateInput.focus();
        return false;
      }
      flightDateError.hidden = true;

      var pnrMsg = pnrProblem(pnrInput ? pnrInput.value : "");
      if (pnrMsg) {
        pnrError.hidden = false;
        pnrError.textContent = pnrMsg;
        pnrInput.focus();
        return false;
      }
      pnrError.hidden = true;

      state.flightNumber = flightNumber;
      state.flightDate = dateVal2;
      state.passengerSurname = surnameInput ? surnameInput.value.trim() : "";
      state.pnr = pnrInput ? squashCode(pnrInput.value) : "";
      return true;
    }

    flightValidator = validateFlightAndSchedule;
  }

  // ───────────────────────── Step 3: Luggage & Vehicle ─────────────────────────
  // Airline-style luggage entry: carry-on (stays with the rider, never
  // affects vehicle choice) + checked bags (the actual cargo load) + a
  // heavy/oversized flag (mirrors an airline's "excess baggage" question).
  // Heavy/oversized or a large checked-bag count is what should steer
  // someone toward the Pickup Truck -- it's a cargo vehicle, not a bigger
  // passenger vehicle, so it's recommended independently of passenger
  // count. A big passenger count with normal luggage still recommends
  // Executive (truck), same as before. Recommending is the only thing
  // this does -- the rider can always pick a different vehicle manually
  // (see selectVehicle below), same as the existing suv/truck behavior.
  function recommendVehicle(checkedBags, bulky, passengers) {
    if (bulky || checkedBags >= 5) return "pickup";
    if (passengers >= 5) return "truck";
    if (checkedBags >= 3 || passengers >= 4) return "suv";
    return "sedan";
  }

  function initStep3() {
    var checkedInput = document.getElementById("fChecked");
    var bulkyInput = document.getElementById("fBulky");
    var adultsInput = document.getElementById("fAdults");
    var childrenInput = document.getElementById("fChildren");
    var passengersError = document.getElementById("passengersError");
    var vehicleCards = Array.prototype.slice.call(document.querySelectorAll(".vehicle-card"));
    // Booking-type chips now live in Step 2 (initStep2) -- moved there so
    // the flight-number question can react to them. Nothing to bind here
    // anymore.

    // Updates each vehicle card's "× N" multi-vehicle note and disables
    // only the vehicles that would need MORE than MAX_AUTO_VEHICLE_COUNT of
    // themselves to fit the group -- a group bigger than one vehicle holds
    // no longer blocks anything, it just books more than one (see
    // computeVehicleCount above), same as both apps already do.
    function updateRecommendation() {
      var checkedBags = Number(checkedInput.value) || 0;
      var bulky = bulkyInput.checked;
      var passengers = Math.max(1, (Number(adultsInput.value) || 0) + (Number(childrenInput.value) || 0));
      var recommended = recommendVehicle(checkedBags, bulky, passengers);

      vehicleCards.forEach(function (card) {
        var vehicleType = card.getAttribute("data-vehicle");
        var isRecommended = vehicleType === recommended;
        card.classList.toggle("recommended", isRecommended);

        var neededCount = computeVehicleCount(passengers, vehicleType);
        var tooLarge = neededCount > MAX_AUTO_VEHICLE_COUNT;
        card.classList.toggle("over-capacity", tooLarge);

        var noteEl = card.querySelector(".v-multi-note");
        if (noteEl) {
          if (!tooLarge && neededCount > 1) {
            noteEl.textContent = tFormat("booking.multiVehicleCardNote", { count: neededCount });
            noteEl.hidden = false;
          } else {
            noteEl.hidden = true;
          }
        }

        if (!state.vehicleManuallyPicked && isRecommended && !tooLarge) selectVehicle(card, false);
      });

      // If the passenger count grew past what the manually-picked vehicle
      // can handle even across MAX_AUTO_VEHICLE_COUNT of it, don't leave an
      // invalid selection standing -- fall back to the auto-recommendation.
      if (state.vehicleManuallyPicked) {
        var currentCard = vehicleCards.filter(function (c) { return c.getAttribute("data-vehicle") === state.vehicle; })[0];
        var currentTooLarge = currentCard ? computeVehicleCount(passengers, state.vehicle) > MAX_AUTO_VEHICLE_COUNT : false;
        if (currentTooLarge) {
          state.vehicleManuallyPicked = false;
          var recommendedCard = vehicleCards.filter(function (c) { return c.getAttribute("data-vehicle") === recommended; })[0];
          if (recommendedCard) selectVehicle(recommendedCard, false);
        }
      }
    }

    function selectVehicle(card, manual) {
      vehicleCards.forEach(function (c) { c.classList.remove("selected"); });
      card.classList.add("selected");
      state.vehicle = card.getAttribute("data-vehicle");
      state.vehicleBasePrice = Number(card.getAttribute("data-price"));
      if (manual) state.vehicleManuallyPicked = true;
      updateLuxuryVisibility();
      // The vehicle is what the live fare estimate below is actually
      // priced on now (see recalculateFareEstimate) -- re-run it any time
      // the selection changes, not just on the route/add-on changes it
      // already listened for.
      recalculateFareEstimate();
    }

    // Luxury only applies to sedan/suv (arrivo-backend/services/fare.js's
    // LUXURY_SURCHARGE_USD has no entry for truck/pickup -- Executive is
    // already the premium tier, Pickup Truck is a cargo vehicle) -- this was
    // previously missing entirely from the website, so switching to a
    // vehicle type without a luxury tier un-checks and hides it rather than
    // silently sending a stale luxury:true the backend would just ignore.
    function updateLuxuryVisibility() {
      var row = document.getElementById("luxuryRow");
      var checkbox = document.getElementById("fLuxury");
      var hasLuxury = LUXURY_SURCHARGE_USD.hasOwnProperty(state.vehicle);
      row.hidden = !hasLuxury;
      if (!hasLuxury) {
        checkbox.checked = false;
        state.luxury = false;
      }
    }

    var carryOnInput = document.getElementById("fCarryOn");
    // Passenger count doesn't change the fare itself for one-way/dropoff
    // (that's area/vehicle-based), but it does for full_day/week/month
    // vehicleCount scaling shown in the estimate, so keep it live here too.
    checkedInput.addEventListener("input", function () { updateRecommendation(); recalculateFareEstimate(); });
    bulkyInput.addEventListener("change", function () { updateRecommendation(); recalculateFareEstimate(); });
    adultsInput.addEventListener("input", function () { updateRecommendation(); recalculateFareEstimate(); });
    childrenInput.addEventListener("input", function () { updateRecommendation(); recalculateFareEstimate(); });
    vehicleCards.forEach(function (card) {
      card.addEventListener("click", function () {
        var capacityError = document.getElementById("vehicleCapacityError");
        // over-capacity now only means "even MAX_AUTO_VEHICLE_COUNT of this
        // vehicle can't fit the group" -- anything short of that is a
        // perfectly bookable multi-vehicle trip, so it's selectable.
        if (card.classList.contains("over-capacity")) {
          capacityError.hidden = false;
          return;
        }
        capacityError.hidden = true;
        selectVehicle(card, true);
      });
    });

    updatePriceLabels();
    updateRecommendation(); // set initial state on first load
    recalculateFareEstimate();

    // Combined Continue button for the "You & Ride" screen (Step 2) --
    // was "luggageContinue" back when this was its own step; now also
    // validates the contact fields above it (see contactFieldsValidator,
    // set by initStep1) before checking passengers/vehicle capacity.
    document.getElementById("rideContinue").addEventListener("click", function () {
      if (!contactFieldsValidator()) return;

      var adults = Math.min(Math.max(Math.floor(Number(adultsInput.value)) || 0, 0), 50);
      var children = Math.min(Math.max(Math.floor(Number(childrenInput.value)) || 0, 0), 50);
      passengersError.hidden = true;
      document.getElementById("vehicleCapacityError").hidden = true;
      if (adults < 1) {
        passengersError.hidden = false;
        return;
      }
      // Only genuinely blocks when the selected vehicle would need MORE
      // than MAX_AUTO_VEHICLE_COUNT of itself to fit the whole group -- a
      // group that fits within that (even across several vehicles of the
      // same type) proceeds normally; vehicleCount is recomputed from
      // adults/children server-side at quote and booking time regardless.
      var passengers = adults + children;
      if (computeVehicleCount(passengers, state.vehicle) > MAX_AUTO_VEHICLE_COUNT) {
        document.getElementById("vehicleCapacityError").hidden = false;
        return;
      }
      state.adults = adults;
      state.children = children;
      state.carryOnBags = Number(carryOnInput.value) || 0;
      state.checkedBags = Number(checkedInput.value) || 0;
      state.bulky = bulkyInput.checked;

      saveContactProfileFn().then(function () {
        renderReview();
        goToStep(3);
      }).catch(function () {
        // Non-critical if this save fails -- don't block the booking over it.
        renderReview();
        goToStep(3);
      });
    });
    document.getElementById("backToTrip").addEventListener("click", function () { goToStep(1); });
  }

  // ───────────────────────── Google Places autocomplete + map preview ─────────────────────────
  // RideArrivo operates in Nigeria, so search results are restricted to Nigerian
  // addresses -- this also makes suggestions far more relevant than an
  // unrestricted worldwide search would be.
  var LAGOS_CENTER = { lat: 6.5244, lng: 3.3792 };
  var googleMapInstance = null;
  var googleMapMarker = null;
  var autocompleteAttachedTo = [];
  var activeAutocompleteInstances = [];

  // Referenced by name in the Google Maps <script> tag's callback= parameter,
  // so it must exist on window before that script finishes loading.
  window.initGoogleMaps = function () {
    window.__googleMapsReady = true;
    // The polling in setupPlacesForStep4 gives up after about 6 seconds. On a
    // slow connection Maps can arrive after that, so attach now and clear the
    // error.
    var errEl = document.getElementById("mapsError");
    var gaveUp = !!errEl && !errEl.hidden;
    if (errEl) errEl.hidden = true;
    // Only when the polling already gave up; otherwise it is still running.
    if (gaveUp && typeof window.__attachPlacesLate === "function") window.__attachPlacesLate();
  };

  // Google calls this when it rejects the key or the page's address. Without
  // it the address boxes keep Google's "Sorry! Something went wrong" artwork
  // and look frozen. Clear it, and say plainly that we can't price a trip until
  // addresses can be confirmed (typed text alone has no coordinates).
  window.gm_authFailure = function () {
    Array.prototype.forEach.call(document.querySelectorAll(".gm-err-autocomplete"), function (el) {
      el.classList.remove("gm-err-autocomplete");
      el.style.backgroundImage = "";
    });
    var errEl = document.getElementById("mapsError");
    if (errEl) errEl.hidden = false;
  };

  // ───────────────────────── Zone-based pricing ─────────────────────────
  // Only applies to one-way bookings. Full day/week/month bookings are
  // chauffeur-style flat-rate pricing and keep using the existing
  // vehicleBasePrice × booking-type multiplier shown on the vehicle cards.
  // Lagos Zone Classification & Pricing -- per the operations team's PRD.
  // Each area maps to a tier (green = operate freely, yellow = dynamic
  // pricing due to traffic/distance, red = don't operate) and a sedan
  // base price. Where the PRD gave a range (e.g. "₦45,000–₦50,000"), the
  // midpoint is used as the actual charged price -- a range isn't
  // something a checkout can charge directly, and picking the low or
  // high end arbitrarily would be a bigger assumption than the middle.
  // Where the PRD's "Recommended Fixed Pricing" table (which explicitly
  // supersedes the earlier range) gave a number for an area, that number
  // is used instead of the general range table.
  // How many passengers each vehicle type seats -- mirrors
  // arrivo-backend/services/fare.js's MAX_PASSENGERS exactly (same numbers
  // kept in sync manually, same as both apps' booking screens). This used
  // to be treated as a hard per-vehicle cap that dead-ended any group over
  // 5-6 people with a prompt to "add fleet accompaniment" -- but fleet
  // accompaniment is a flat escort/convoy add-on (see FLEET_PRICE below),
  // not a way to carry more passengers. The real mechanism for a big group
  // is booking multiple of the SAME vehicle (see computeVehicleCount below),
  // which the backend and both apps already do -- this brings the website in
  // line with that instead of blocking bookings it can actually fulfill.
  // Pickup Truck seats fewer passengers than SUV/Executive -- it's a cargo
  // vehicle first, so the bed isn't passenger space.
  var MAX_PASSENGERS = { sedan: 3, suv: 5, truck: 5, pickup: 3 };
  // Past this many vehicles, no driver pool can realistically staff one
  // group's trip at once -- mirrors arrivo-backend/services/fare.js's
  // MAX_AUTO_VEHICLE_COUNT exactly. Above this, the rider is asked to
  // contact RideArrivo directly, same message the backend itself would
  // give if this client-side check were somehow bypassed.
  var MAX_AUTO_VEHICLE_COUNT = 6;

  // Given a passenger count and a vehicle type, works out how many of that
  // vehicle are actually needed to fit everyone (e.g. 8 passengers in a
  // 5-seat SUV needs 2 SUVs) -- same math as the backend's computeVehicleCount
  // and the rider app's RouteScreen.js. This is purely a UI preview; the
  // backend independently re-derives the real vehicleCount from adults/
  // children at quote and booking time and never trusts a client-sent count.
  function computeVehicleCount(passengerCount, vehicleType) {
    var capacity = MAX_PASSENGERS[vehicleType] || 1;
    return Math.max(1, Math.ceil((Number(passengerCount) || 1) / capacity));
  }
  // Fleet accompaniment add-on, per vehicle type.
  var FLEET_PRICE = {
    sedan: { 2: 70000, 3: 100000 },
    suv: { 2: 70000, 3: 100000 },
    truck: { 2: 70000, 3: 100000 },
    pickup: { 2: 70000, 3: 100000 },
  };
  // Security escort is now priced at $100-equivalent, computed live by the
  // backend (services/fare.js SECURITY_ESCORT_PRICE_USD) via the real quote
  // endpoint -- there's no local naira constant for it anymore. The old
  // NGN 100,000 flat price this constant used to hold is gone; the UI shows
  // "priced at checkout" instead of a specific number for this reason.

  // Luxury surcharge -- previously missing entirely from the website (app-only
  // feature). Matches arrivo-backend/services/fare.js's LUXURY_SURCHARGE_USD
  // exactly: only sedan/suv have a tier, no truck/pickup entry. Same
  // "priced at checkout" treatment as security escort above, rather than a
  // local naira constant that could drift from the live FX rate.
  var LUXURY_SURCHARGE_USD = { sedan: 60, suv: 100 };

  var AREA_PRICING = {
    // Green zone -- operate freely (closer to airport, best roads)
    "ikeja gra": 27500, "maryland": 30000, "ogba": 30000, "magodo": 32500,
    "surulere": 32500, "yaba": 34500, "anthony": 30000, "anthony village": 30000,
    "ilupeju": 30000, "gbagada": 37500, "allen avenue": 30000, "alausa": 30000,
    "ajao estate": 30000, "victoria island": 45000, "ikoyi": 50000,
    "lekki phase 1": 45000,

    // Yellow zone -- traffic corridors, using the Recommended Fixed
    // Pricing table (supersedes the earlier general range for these)
    "iyana-ipaja": 47500, "iyana ipaja": 47500, "egbeda": 47500, "akowonjo": 47500,
    "idimu": 52500, "ipaja": 47500, "ayobo": 55000, "baruwa": 55000,
    "alimosho": 50000, "command": 57500, "abule egba": 55000,
    "ijaiye": 47500, "oko oba": 47500, "dopemu": 42500, "shasha": 50000,

    // Yellow zone -- premium/distance pricing
    "lekki": 45000, "ajah": 55000, "ikorodu": 50000, "festac": 50000,
    "satellite town": 60000,
  };

  // Red zone -- limited or no operations. Reuses the same exclusion
  // mechanism built for the generic "outskirts" blocking feature, since
  // this is exactly that feature with real data now filled in.
  var EXCLUDED_AREAS = [
    { name: "Badagry", keywords: ["badagry"] },
    { name: "Epe", keywords: ["epe"] },
    { name: "Ibeju-Lekki", keywords: ["ibeju-lekki", "ibeju lekki"] },
    { name: "Makoko", keywords: ["makoko"] },
  ];

  // Areas not explicitly listed above still need *some* price -- rather
  // than silently defaulting to the cheapest tier (which would make
  // unlisted-but-genuinely-far areas underpriced), unmatched addresses
  // fall back to this mid-range green-zone figure. Flag this to whoever
  // owns pricing if a specific area keeps hitting the fallback -- it
  // probably needs its own entry.
  var DEFAULT_AREA_PRICE = 32000;

  function findAreaPrice(address) {
    var a = (" " + (address || "").toLowerCase() + " ");
    var bestMatch = null;
    for (var key in AREA_PRICING) {
      if (a.indexOf(key) !== -1) {
        // Prefer the longest/most specific keyword match (e.g. "lekki
        // phase 1" over the more general "lekki") rather than whichever
        // happens to be checked first in object iteration order.
        if (!bestMatch || key.length > bestMatch.length) bestMatch = key;
      }
    }
    return bestMatch ? AREA_PRICING[bestMatch] : DEFAULT_AREA_PRICE;
  }

  // Vehicle tier pricing is the area's base (sedan) price plus a fixed
  // delta per tier, matching the "from ₦30,000 / ₦45,000 / ₦60,000"
  // spacing given for Standard Sedan / Premium SUV / Executive Vehicle --
  // a flat +15k / +30k rather than re-deriving a per-area number for
  // every vehicle type across 20+ areas. "pickup" (Pickup Truck) is a
  // later addition for heavy/bulky cargo -- a working vehicle, not a
  // luxury one, so it's priced between Sedan and SUV rather than at/above
  // Executive. Mirrors arrivo-backend/services/fare.js exactly -- that's
  // the real source of truth; this is just what's shown before a live
  // quote loads. "truck" is the internal id for Executive Vehicle -- kept
  // stable to avoid renaming every reference; only the *label* shown to
  // riders changed.
  var VEHICLE_TIER_DELTA = { sedan: 0, suv: 15000, truck: 30000, pickup: 10000 };

  // Night pricing (8pm–5am) and the one-fee-per-location model live
  // entirely server-side now (arrivo-backend/services/fare.js) -- the old
  // itemized excess-luggage/multi-stop/midnight-pickup fees this file used
  // to calculate here were removed from actual billing a while back, per
  // the "one fee per location, no more fees" product decision. Luggage
  // counts below only drive which vehicle gets auto-recommended, same as
  // before -- they were never sent to the backend or billed directly.

  // Roads named after a red-zone town that run through areas we DO serve:
  // Google puts "Lekki - Epe Expy" in most Ajah/Sangotedo/Ikota/VGC
  // addresses and "Lagos - Badagry Expy" along Festac / Trade Fair / Ojo.
  // Removed before matching so a road name alone never refuses a trip.
  // Same rule as arrivo-backend/services/fare.js findExcludedArea.
  var THROUGH_ROADS = /\b(?:lekki|ikorodu|ijebu)\s*-?\s*epe\b|\b(?:lagos\s*-?\s*)?badagry\s*(?:express\s*way|expy|exp|road|rd)\b/g;

  // Whole-word match, so "epe" doesn't match inside "Deeper" or "Independence".
  function containsWord(text, word) {
    var escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp("(^|[^a-z0-9])" + escaped + "($|[^a-z0-9])").test(text);
  }

  function findExcludedArea(address, latLng) {
    var a = (address || "").toLowerCase().replace(THROUGH_ROADS, " ");
    for (var i = 0; i < EXCLUDED_AREAS.length; i++) {
      var area = EXCLUDED_AREAS[i];
      if (area.keywords) {
        for (var k = 0; k < area.keywords.length; k++) {
          if (containsWord(a, area.keywords[k].toLowerCase())) return area;
        }
      }
      if (area.box && latLng) {
        var lat = typeof latLng.lat === "function" ? latLng.lat() : latLng.lat;
        var lng = typeof latLng.lng === "function" ? latLng.lng() : latLng.lng;
        if (typeof lat === "number" && typeof lng === "number" &&
            lat >= area.box.minLat && lat <= area.box.maxLat &&
            lng >= area.box.minLng && lng <= area.box.maxLng) {
          return area;
        }
      }
    }
    return null;
  }

  function zoneVehiclePrice(vehicle, zone) {
    var areaBase = zone && zone.areaPrice != null ? zone.areaPrice : DEFAULT_AREA_PRICE;
    var delta = VEHICLE_TIER_DELTA[vehicle] != null ? VEHICLE_TIER_DELTA[vehicle] : 0;
    return areaBase + delta;
  }

  function updatePriceLabels() {
    document.querySelectorAll(".vehicle-card").forEach(function (card) {
      var vehicle = card.getAttribute("data-vehicle");
      var price;
      if (isOneWayStyle(state.bookingType) && state.zone) {
        price = zoneVehiclePrice(vehicle, state.zone);
      } else {
        var base = Number(card.getAttribute("data-price"));
        price = base * state.multiplier;
      }
      card.querySelector(".v-price").textContent = "NGN " + price.toLocaleString();
    });
  }

  function applyLocationBiasTo(autocomplete) {
    if (!state.userLocation || !window.google) return;
    try {
      var circle = new google.maps.Circle({ center: state.userLocation, radius: 20000 }); // 20km, biases without hard-restricting
      autocomplete.setBounds(circle.getBounds());
    } catch (e) {
      // Biasing is a nice-to-have, never worth breaking address search over.
    }
  }

  function applyLocationBiasToAllAutocompletes() {
    activeAutocompleteInstances.forEach(applyLocationBiasTo);
  }

  // ───────────────────────── Location permission ─────────────────────────
  // Explicit, visible prompt rather than silently calling
  // getCurrentPosition() and letting the browser's own native permission
  // dialog be the only thing asking -- the requirement was that the rider
  // clearly understands what's being requested and why before it happens.
  function initLocationPermission() {
    var box = document.getElementById("locationPermissionBox");
    var declinedNote = document.getElementById("locationDeclinedNote");
    if (!box) return;

    document.getElementById("allowLocationBtn").addEventListener("click", function () {
      if (!navigator.geolocation) {
        state.locationPermission = "unavailable";
        box.hidden = true;
        declinedNote.hidden = false;
        return;
      }
      navigator.geolocation.getCurrentPosition(
        function (position) {
          state.locationPermission = "granted";
          state.userLocation = { lat: position.coords.latitude, lng: position.coords.longitude };
          box.hidden = true;
          declinedNote.hidden = true;
          applyLocationBiasToAllAutocompletes();
        },
        function () {
          // Browser prompt was shown but the rider said no at that layer --
          // same outcome as clicking "Not now" here, just via a different path.
          state.locationPermission = "declined";
          box.hidden = true;
          declinedNote.hidden = false;
        },
        { timeout: 6000 }
      );
    });

    document.getElementById("declineLocationBtn").addEventListener("click", function () {
      state.locationPermission = "declined";
      box.hidden = true;
      declinedNote.hidden = false;
    });
  }

  // ───────────────────────── Currency display ─────────────────────────
  // Payments themselves stay in Naira -- Paystack/wallet only ever charge
  // NGN here. This is display-only: for a rider who isn't currently in
  // Nigeria, show an approximate USD figure next to the fare so the price
  // means something to them. A prior review of adding real USD payment
  // processing (Stripe) found it blocked by foreign-entity requirements for
  // a Nigerian business -- the recommendation then was to keep pricing in
  // Naira and let the card network handle conversion, which this still
  // does; this just adds a clearer estimate on screen, not a new payment
  // path.
  //
  // Detection uses the browser's language/region setting, matching how the
  // apps do it via device locale (see arrivo-app/hooks/useCurrency.js) --
  // this used to depend on the geolocation permission prompt above
  // ("share your location for... the right currency"), which conflated two
  // unrelated things (address-search proximity bias vs. what currency to
  // display) and simply didn't work for anyone who declined location
  // sharing. The conversion rate is fetched live from the backend (same
  // GET /api/rides/fx-rate the apps use) instead of a hardcoded constant
  // that would silently go stale as the real exchange rate moves.
  function getRegionCode() {
    var lang = navigator.language || navigator.userLanguage || "";
    try {
      if (window.Intl && Intl.Locale) {
        var loc = new Intl.Locale(lang);
        if (loc.region) return loc.region;
        if (typeof loc.maximize === "function") {
          var maxed = loc.maximize();
          if (maxed.region) return maxed.region;
        }
      }
    } catch (e) {
      // Fall through to the manual parse below (older browsers, or a
      // language tag Intl.Locale doesn't like).
    }
    var parts = lang.split("-");
    return parts.length > 1 ? parts[parts.length - 1].toUpperCase() : null;
  }

  state.isNigeria = getRegionCode() === "NG";
  state.ngnPerUsd = null;

  function loadFxRate() {
    if (state.isNigeria) return; // no need to fetch a rate for naira-only display
    api("/api/rides/fx-rate", { headers: authHeader() }).then(function (result) {
      if (result.ok) state.ngnPerUsd = result.data.ngnPerUsd;
    }).catch(function () {
      // Best-effort -- formatNairaWithUsdEstimate below just keeps showing
      // naira if this never resolves (e.g. offline). Explicit no-op catch
      // so a network failure here doesn't surface as an unhandled
      // rejection in the console.
    });
  }

  function formatNairaWithUsdEstimate(nairaAmount) {
    if (state.isNigeria || !state.ngnPerUsd) return "NGN " + nairaAmount.toLocaleString();
    var usd = (nairaAmount / state.ngnPerUsd).toFixed(2);
    return "NGN " + nairaAmount.toLocaleString() + " (~$" + usd + ")";
  }

  // Same idea as the rider app's useCurrency.js formatRideFare -- once a ride
  // is actually booked, show the USD figure the backend locked in at that
  // exact moment (quoted_usd_amount/quoted_ngn_per_usd, snapshotted in
  // routes/rides.js) instead of a live-recomputed estimate that could have
  // drifted since. Falls back to the live estimate for older rides that
  // predate this snapshot (quotedUsdAmount null).
  function formatRideFare(fareNaira, quotedUsdAmount) {
    if (state.isNigeria) return "NGN " + Number(fareNaira).toLocaleString();
    if (quotedUsdAmount != null) {
      return "NGN " + Number(fareNaira).toLocaleString() + " (~$" + Number(quotedUsdAmount).toFixed(2) + ")";
    }
    return formatNairaWithUsdEstimate(Number(fareNaira));
  }

  // Now lives on the "You & Ride" screen (Step 2) instead of the old Pickup
  // step, so it can actually price the vehicle the rider has selected as
  // they select it, rather than a generic "choose your vehicle on the next
  // step" placeholder. Also now covers full_day/week/month charter bookings
  // (previously hidden for those entirely) -- same flat-rate math the
  // vehicle cards' own price labels already use (updatePriceLabels), just
  // surfaced here as a running total alongside the add-ons. This is still
  // only ever an estimate: the real, final fare always comes from the
  // backend's live quote at Review & Pay (see getLiveQuote below).
  function recalculateFareEstimate() {
    var box = document.getElementById("fareEstimateBox");
    var errEl = document.getElementById("fareError");
    if (!box) return;

    var vehicleLabel = state.vehicle.charAt(0).toUpperCase() + state.vehicle.slice(1);
    var luxuryApplies = state.luxury && LUXURY_SURCHARGE_USD.hasOwnProperty(state.vehicle);

    document.getElementById("fareSecurityRow").hidden = !state.securityEscort;
    var luxuryRowEstimate = document.getElementById("fareLuxuryRow");
    if (luxuryRowEstimate) luxuryRowEstimate.hidden = !luxuryApplies;
    var fleetRow = document.getElementById("fareFleetRow");
    fleetRow.hidden = !state.fleetSize;
    if (state.fleetSize) {
      document.getElementById("fareFleetLabel").textContent = "Fleet of " + state.fleetSize;
      document.getElementById("fareFleetAmount").textContent = "+NGN " + (FLEET_PRICE.sedan[state.fleetSize] || 0).toLocaleString();
    }

    if (!isOneWayStyle(state.bookingType)) {
      // Charter (full_day / full_week / full_month) -- flat rate: the
      // selected vehicle's base price × the booking type's multiplier
      // (× the rider's day count for full_day -- see setFullDayCount).
      errEl.hidden = true;
      var charterTotal = state.vehicleBasePrice * state.multiplier;
      document.getElementById("fareDistanceText").textContent = state.durationDays > 1 ? state.durationDays + " days" : "Flat rate";
      document.getElementById("fareBaseText").textContent = vehicleLabel + " NGN " + charterTotal.toLocaleString();
      document.getElementById("fareTotalText").textContent = "~" + formatNairaWithUsdEstimate(charterTotal) +
        (luxuryApplies || state.securityEscort ? " + add-ons priced at checkout" : "");
      box.hidden = false;
      return;
    }

    if (!state.stops.length && !state.dropoffLatLng) {
      box.hidden = true;
      return;
    }

    var dropoffAddress = state.stops.length ? state.stops[state.stops.length - 1] : document.getElementById("fDropoff").value;
    state.zone = { areaPrice: findAreaPrice(dropoffAddress) };
    errEl.hidden = true;

    var vehicleTotal = zoneVehiclePrice(state.vehicle, state.zone);
    document.getElementById("fareDistanceText").textContent = "Base fare for this area";
    document.getElementById("fareBaseText").textContent = vehicleLabel + " NGN " + vehicleTotal.toLocaleString();
    document.getElementById("fareTotalText").textContent = "~" + formatNairaWithUsdEstimate(vehicleTotal) +
      (luxuryApplies || state.securityEscort ? " + add-ons priced at checkout" : "");
    box.hidden = false;

    // Optional nice-to-have: real distance/duration for display only, never
    // used for pricing -- if this fails for any reason, area-based pricing
    // above already works regardless.
    if (state.pickupLatLng && state.dropoffLatLng && window.google && window.google.maps) {
      var service = new google.maps.DistanceMatrixService();
      service.getDistanceMatrix({
        origins: [state.pickupLatLng],
        destinations: [state.dropoffLatLng],
        travelMode: google.maps.TravelMode.DRIVING,
      }, function (response, status) {
        var el = status === "OK" && response.rows[0] && response.rows[0].elements[0];
        if (!el || el.status !== "OK") return;
        state.distanceKm = el.distance.value / 1000;
        state.durationMin = el.duration.value / 60;
        document.getElementById("fareDistanceText").textContent = state.distanceKm.toFixed(1) + " km, ~" + Math.round(state.durationMin) + " min";
      });
    }
  }

  var securityEscortCheckbox = document.getElementById("fSecurityEscort");
  if (securityEscortCheckbox) {
    securityEscortCheckbox.addEventListener("change", function () {
      state.securityEscort = securityEscortCheckbox.checked;
      recalculateFareEstimate();
    });
  }
  var luxuryCheckbox = document.getElementById("fLuxury");
  if (luxuryCheckbox) {
    luxuryCheckbox.addEventListener("change", function () {
      state.luxury = luxuryCheckbox.checked;
      recalculateFareEstimate();
    });
  }
  document.querySelectorAll("#fleetChips .chip").forEach(function (chip) {
    chip.addEventListener("click", function () {
      document.querySelectorAll("#fleetChips .chip").forEach(function (c) { c.classList.remove("selected"); });
      chip.classList.add("selected");
      state.fleetSize = Number(chip.getAttribute("data-fleet"));
      recalculateFareEstimate();
    });
  });

  function attachPlacesAutocomplete(inputEl) {
    if (!inputEl || autocompleteAttachedTo.indexOf(inputEl) !== -1) return;
    if (!window.google || !window.google.maps || !window.google.maps.places) return;
    autocompleteAttachedTo.push(inputEl);

    var autocomplete = new google.maps.places.Autocomplete(inputEl, {
      componentRestrictions: { country: "ng" },
      fields: ["formatted_address", "geometry", "name"],
    });
    activeAutocompleteInstances.push(autocomplete);
    if (state.userLocation) applyLocationBiasTo(autocomplete);

    autocomplete.addListener("place_changed", function () {
      var place = autocomplete.getPlace();
      // A place with no geometry means the visitor typed free text and hit
      // Enter without picking a suggestion from the dropdown -- that's still
      // a valid address to us, we just can't show it on the map preview,
      // and we can't calculate a real distance-based fare for it either.
      if (!place.geometry || !place.geometry.location) return;
      updateMapMarker(place.geometry.location, place.formatted_address || place.name || inputEl.value);

      if (inputEl.id === "fPickup") {
        state.pickupLatLng = place.geometry.location;
      } else if (inputEl.id === "fDropoff") {
        state.dropoffLatLng = place.geometry.location;
      }
      checkExcludedAreas();
      recalculateFareEstimate();
    });
  }

  function checkExcludedAreas() {
    var errEl = document.getElementById("excludedAreaError");
    if (!errEl) return;
    var pickupText = document.getElementById("fPickup") ? document.getElementById("fPickup").value : "";
    var dropoffText = document.getElementById("fDropoff") ? document.getElementById("fDropoff").value : "";
    var matched = findExcludedArea(pickupText, state.pickupLatLng) || findExcludedArea(dropoffText, state.dropoffLatLng);

    // Intermediate stops/waypoints can land in an excluded area just as
    // easily as the pickup or drop-off -- check those too instead of only
    // ever validating the two endpoints. Stop inputs don't carry their own
    // tracked lat/lng (only pickup/dropoff do), so this matches on address
    // text/keywords the same way the pickup/dropoff check falls back to
    // when it has no coordinates either.
    if (!matched) {
      var stopInputs = document.querySelectorAll(".stop-input");
      for (var i = 0; i < stopInputs.length && !matched; i++) {
        matched = findExcludedArea(stopInputs[i].value, null);
      }
    }

    state.excludedAreaMatch = matched;
    if (matched) {
      errEl.hidden = false;
      errEl.textContent = "We don't currently operate in " + matched.name + ". Please choose a different pickup or drop-off location.";
    } else {
      errEl.hidden = true;
    }
    return matched;
  }

  function initRouteMap() {
    var mapEl = document.getElementById("routeMap");
    var errEl = document.getElementById("mapsError");
    if (!mapEl) return;

    if (!window.google || !window.google.maps) {
      if (errEl) errEl.hidden = false;
      return;
    }
    if (errEl) errEl.hidden = true;

    // Google bills a map load each time a map is created (US$7 per 1,000 after the
    // first 10,000 a month), so the map is created by updateMapMarker only once
    // there is a pin to show. Until then the striped .route-map:empty
    // placeholder holds the space. Address search (Places) is billed separately
    // and is unaffected. PArAsYtE
    if (googleMapInstance) {
      // The map container is hidden (display:none) on every step except 4 --
      // Google Maps needs an explicit nudge to redraw correctly once it
      // becomes visible again, otherwise it can render blank or mis-sized.
      google.maps.event.trigger(googleMapInstance, "resize");
      googleMapInstance.setCenter(LAGOS_CENTER);
    }
  }

  function createRouteMap() {
    var mapEl = document.getElementById("routeMap");
    if (googleMapInstance || !mapEl || !window.google || !window.google.maps) return googleMapInstance;
    googleMapInstance = new google.maps.Map(mapEl, {
      center: LAGOS_CENTER,
      zoom: 11,
      disableDefaultUI: true,
      zoomControl: true,
    });
    return googleMapInstance;
  }

  function updateMapMarker(location, label) {
    if (!createRouteMap()) return;
    googleMapInstance.panTo(location);
    googleMapInstance.setZoom(15);
    if (!googleMapMarker) {
      googleMapMarker = new google.maps.Marker({ map: googleMapInstance, position: location, title: label });
    } else {
      googleMapMarker.setPosition(location);
      googleMapMarker.setTitle(label);
    }
  }

  // Homepage hero form: when the visitor typed an address and never picked a
  // suggestion, ask Places for its coordinates. Fails quietly; the rider can
  // still pick a suggestion by hand, which is what happened before this.
  function resolvePresetCoords() {
    var lookup = state.presetLookup;
    if (!lookup || !window.google || !window.google.maps || !window.google.maps.places) return;
    state.presetLookup = null;
    var service;
    try { service = new google.maps.places.PlacesService(document.createElement("div")); } catch (e) { return; }
    function find(text, apply) {
      service.findPlaceFromQuery({
        query: text,
        fields: ["geometry"],
        locationBias: { center: { lat: 6.5244, lng: 3.3792 }, radius: 50000 },
      }, function (results, status) {
        if (status !== google.maps.places.PlacesServiceStatus.OK || !results || !results[0] || !results[0].geometry) return;
        apply(results[0].geometry.location);
        checkExcludedAreas();
        recalculateFareEstimate();
      });
    }
    var pickupInput = document.getElementById("fPickup");
    var dropoffInput = document.getElementById("fDropoff");
    if (lookup.pickup && pickupInput && pickupInput.value.trim()) {
      var pText = pickupInput.value;
      find(pText, function (loc) { if (pickupInput.value === pText && !state.pickupLatLng) state.pickupLatLng = loc; });
    }
    if (lookup.dropoff && dropoffInput && dropoffInput.value.trim()) {
      var dText = dropoffInput.value;
      find(dText, function (loc) { if (dropoffInput.value === dText && !state.dropoffLatLng) state.dropoffLatLng = loc; });
    }
  }

  window.__attachPlacesLate = function () {
    if (!window.google || !window.google.maps || !window.google.maps.places) return;
    if (!document.getElementById("fPickup")) return;
    setupPlacesForStep4(0);
  };

  function setupPlacesForStep4(attempsLeft) {
    if (attempsLeft === undefined) attempsLeft = 20; // ~6 seconds total before giving up
    if (window.google && window.google.maps && window.google.maps.places) {
      attachPlacesAutocomplete(document.getElementById("fPickup"));
      attachPlacesAutocomplete(document.getElementById("fDropoff"));
      Array.prototype.slice.call(document.querySelectorAll(".stop-input")).forEach(attachPlacesAutocomplete);
      initRouteMap();
      resolvePresetCoords();
    } else if (attempsLeft > 0) {
      // The Maps script loads async and may not be ready the instant the
      // rider reaches this step -- poll briefly rather than giving up immediately.
      setTimeout(function () { setupPlacesForStep4(attempsLeft - 1); }, 300);
    } else {
      var errEl = document.getElementById("mapsError");
      if (errEl) errEl.hidden = false;
    }
  }

  // ───────────────────────── Step 4: Pickup ─────────────────────────
  function initStep4() {
    var stopsList = document.getElementById("stopsList");
    var stopCount = 0;

    document.getElementById("addStopBtn").addEventListener("click", function () {
      if (stopCount >= 2) return; // pickup + up to 2 waypoints + drop-off is plenty for this flow
      stopCount++;
      var row = document.createElement("div");
      row.className = "route-row";
      row.innerHTML =
        '<span class="route-dot route-dot-stop"></span>' +
        '<input type="text" class="field route-input stop-input" placeholder="' + t("booking.stopPlaceholder") + '">';
      stopsList.appendChild(row);
      var stopInput = row.querySelector(".stop-input");
      attachPlacesAutocomplete(stopInput);
      stopInput.addEventListener("input", function () {
        checkExcludedAreas();
        recalculateFareEstimate();
      });
    });

    document.getElementById("fPickup").addEventListener("input", function () {
      this.style.borderColor = "";
      // The visitor is typing free text again after (maybe) picking a
      // suggestion earlier -- that suggestion's coordinates no longer
      // necessarily match what's in the box, and place_changed won't fire
      // again unless they pick a new suggestion. Drop the stale
      // coordinates rather than silently keep routing/dispatch against an
      // address the field no longer shows; a fresh place_changed selection
      // (or the plain address text at submit time) replaces this normally.
      state.pickupLatLng = null;
      checkExcludedAreas();
      recalculateFareEstimate();
    });
    document.getElementById("fDropoff").addEventListener("input", function () {
      this.style.borderColor = "";
      state.dropoffLatLng = null;
      checkExcludedAreas();
      recalculateFareEstimate();
    });

    // Combined Continue button for the "Trip" screen (Step 1) -- was
    // "pickupContinue" back when Pickup was its own step after Flight; now
    // also validates the flight/schedule fields above it (see
    // flightValidator, set by initStep2) before checking the route itself.
    // This is the first screen in the flow now, so there's no Back button
    // to wire up here anymore.
    document.getElementById("tripContinue").addEventListener("click", function () {
      if (!flightValidator()) return;

      var pickup = document.getElementById("fPickup").value.trim();
      var dropoff = document.getElementById("fDropoff").value.trim();

      if (!pickup || !dropoff) {
        // Simple inline validation without a dedicated error element on this step.
        if (!pickup) document.getElementById("fPickup").style.borderColor = "var(--coral)";
        if (!dropoff) document.getElementById("fDropoff").style.borderColor = "var(--coral)";
        return;
      }

      if (checkExcludedAreas()) return; // error message already shown by checkExcludedAreas()

      var waypoints = Array.prototype.slice.call(stopsList.querySelectorAll(".stop-input"))
        .map(function (i) { return i.value.trim(); })
        .filter(Boolean);

      state.pickup = pickup;
      state.stops = waypoints.concat([dropoff]); // waypoints first, drop-off always last
      updatePriceLabels(); // zone is known now -- refresh vehicle card prices before showing them
      goToStep(2);
    });
  }

  // ───────────────────────── Step 5: Review & Pay ─────────────────────────
  // The fare charged and submitted here now ALWAYS comes from the backend's
  // live quote (POST /api/rides/quote) -- the same real, distance-based
  // formula (services/fare.js + actual Google Distance Matrix driving
  // distance) that both RideArrivo apps use. This used to be computed
  // locally from a hardcoded area-price table and never sent real
  // pickup/drop-off coordinates to the backend at all -- which meant the
  // backend's own fare re-verification (added when the apps got real
  // distance-based pricing) would reject essentially every one-way booking
  // made through this website, in some cases AFTER a card had already been
  // charged via the Paystack popup below. This rewrite fixes that by
  // fetching the real number before anything can be charged.
  //
  // One consequence worth knowing: the excess-luggage/multi-stop/midnight
  // situational fees this file used to add locally are NOT part of the
  // backend's fare formula yet, so they're no longer charged here either --
  // charging for something the backend doesn't independently verify would
  // trip the same rejection this fix is meant to solve. If those fees are
  // still wanted, they need to be added to arrivo-backend/services/fare.js
  // so they apply consistently (and get charged) on the apps too.
  function getLiveQuote() {
    var body = {
      bookingType: state.bookingType,
      vehicleType: state.vehicle,
      securityEscort: state.securityEscort,
      fleetSize: state.fleetSize,
      luxury: state.luxury,
      // Only actually changes the charged fare for 'full_day' (see
      // arrivo-backend/services/fare.js computeCharterFare) -- harmless to
      // always send it.
      durationDays: state.durationDays,
      // Previously never sent -- the backend defaulted passengerCount to 1
      // (vehicleCount 1) for every quote, so a 6+ passenger group booking 2
      // SUVs would see a 1-SUV preview fare here and only get charged the
      // real (vehicleCount-scaled) amount at POST /api/rides. Sending these
      // makes the review-step preview match what's actually charged.
      adults: state.adults,
      children: state.children,
      // Lets the backend apply the same 12-hour booking-window rule and the
      // same scheduled-time promo pricing POST /api/rides uses, so the fare
      // shown here is the fare that gets charged.
      scheduledPickupAt: state.scheduledPickupAt || null,
    };
    if (isOneWayStyle(state.bookingType)) {
      // The API prices a one-way trip from the pickup/destination TEXT
      // (a flat per-area fare, see arrivo-backend/services/fare.js). Map
      // coordinates only add a distance/duration estimate, so they are sent
      // when we have them and the quote still works from typed addresses when
      // Google suggestions are unavailable. The server stays the authority
      // on the fare either way.
      var destinationText = state.stops.length ? state.stops[state.stops.length - 1] : "";
      if (!state.pickup || !destinationText) {
        return Promise.resolve({
          ok: false,
          data: { error: "Please enter your pickup and drop-off addresses on the Trip step so we can work out your fare." },
        });
      }
      body.pickupAddress = state.pickup;
      body.destinationAddress = destinationText;
      if (state.pickupLatLng && state.dropoffLatLng) {
        body.pickupLat = typeof state.pickupLatLng.lat === "function" ? state.pickupLatLng.lat() : state.pickupLatLng.lat;
        body.pickupLng = typeof state.pickupLatLng.lng === "function" ? state.pickupLatLng.lng() : state.pickupLatLng.lng;
        body.destinationLat = typeof state.dropoffLatLng.lat === "function" ? state.dropoffLatLng.lat() : state.dropoffLatLng.lat;
        body.destinationLng = typeof state.dropoffLatLng.lng === "function" ? state.dropoffLatLng.lng() : state.dropoffLatLng.lng;
      }
    }
    // The API needs a phone on file to book. Sent here too so a rider with none
    // gets it saved even if the profile save on the contact step didn't go through.
    if (state.whatsapp) body.riderPhone = state.whatsapp;
    return api("/api/rides/quote", { method: "POST", headers: authHeader(), body: JSON.stringify(body) });
  }

  // Coordinates for the actual POST /api/rides call below -- same
  // derivation as getLiveQuote, only needed for one-way bookings.
  function getCoordsPayload() {
    if (!isOneWayStyle(state.bookingType) || !state.pickupLatLng || !state.dropoffLatLng) return {};
    return {
      pickupLat: typeof state.pickupLatLng.lat === "function" ? state.pickupLatLng.lat() : state.pickupLatLng.lat,
      pickupLng: typeof state.pickupLatLng.lng === "function" ? state.pickupLatLng.lng() : state.pickupLatLng.lng,
      destinationLat: typeof state.dropoffLatLng.lat === "function" ? state.dropoffLatLng.lat() : state.dropoffLatLng.lat,
      destinationLng: typeof state.dropoffLatLng.lng === "function" ? state.dropoffLatLng.lng() : state.dropoffLatLng.lng,
    };
  }

  // One place a booking attempt's idempotency key lives. Persisted in
  // sessionStorage (not plain state) so it survives a page reload mid
  // attempt, but reused across retries of the SAME attempt rather than a
  // fresh key per request -- the backend can then recognize a retried
  // POST /api/rides as the same attempt instead of double-booking.
  var BOOKING_IDEMPOTENCY_KEY_STORAGE = "arrivo_booking_idempotency_key";

  function makeIdempotencyKey() {
    if (window.crypto && typeof window.crypto.randomUUID === "function") return window.crypto.randomUUID();
    // Fallback for older browsers without crypto.randomUUID -- still
    // unique enough for this purpose, just not RFC4122-shaped.
    return "idem-" + Date.now() + "-" + Math.random().toString(36).slice(2);
  }

  // Used only when sessionStorage itself is unavailable (private browsing
  // mode, a locked-down browser setting, etc.) -- see getBookingIdempotencyKey
  // below. Module-scoped rather than function-scoped so it actually survives
  // across the several calls one booking attempt makes.
  var fallbackIdempotencyKey = null;

  function getBookingIdempotencyKey() {
    try {
      var existing = sessionStorage.getItem(BOOKING_IDEMPOTENCY_KEY_STORAGE);
      if (existing) return existing;
      var key = makeIdempotencyKey();
      sessionStorage.setItem(BOOKING_IDEMPOTENCY_KEY_STORAGE, key);
      return key;
    } catch (err) {
      // sessionStorage unavailable -- fall back to one key held in memory
      // for the whole attempt, not a fresh one per call. buildRidePayload
      // calls this more than once for a single card booking (pre-charge
      // validation, then again after Paystack succeeds), and without a
      // stable fallback each of those calls generated its own key -- which
      // meant a lost response and a retry never actually matched the
      // original attempt's key, silently defeating the backend's
      // idempotency check for exactly the riders this fallback exists for.
      if (!fallbackIdempotencyKey) fallbackIdempotencyKey = makeIdempotencyKey();
      return fallbackIdempotencyKey;
    }
  }

  // Call once a booking attempt actually succeeds (or the rider starts a
  // genuinely new one), so the NEXT attempt gets its own fresh key instead
  // of reusing a completed attempt's key.
  function clearBookingIdempotencyKey() {
    fallbackIdempotencyKey = null;
    try { sessionStorage.removeItem(BOOKING_IDEMPOTENCY_KEY_STORAGE); } catch (err) {}
  }

  // One place that builds the POST /api/rides body. Used by the wallet /
  // membership path, the pre-charge validation, and the post-payment
  // booking, so all three always send exactly the same thing.
  function buildRidePayload(extra) {
    return Object.assign({
      pickupAddress: state.pickup,
      idempotencyKey: getBookingIdempotencyKey(),
      stops: state.stops,
      flightNumber: state.flightNumber || null,
      flightDate: state.flightDate || undefined,
      passengerSurname: state.passengerSurname || undefined,
      pnr: state.pnr || undefined,
      vehicleType: state.vehicle,
      fareNaira: state.liveQuote ? state.liveQuote.fareNaira : null,
      distanceKm: state.liveQuote && state.liveQuote.distanceKm != null ? state.liveQuote.distanceKm : state.distanceKm,
      durationMin: state.liveQuote && state.liveQuote.durationMin != null ? state.liveQuote.durationMin : state.durationMin,
      securityEscort: state.securityEscort,
      fleetSize: state.fleetSize,
      luxury: state.luxury,
      paymentMethod: state.paymentMethod,
      bookingType: state.bookingType,
      durationDays: state.durationDays,
      agreedCancellationPolicy: true,
      agreedDashcamConsent: state.dashcamConsent,
      bookingFor: state.bookingFor,
      passengerName: state.bookingFor === "other" ? state.passengerName : null,
      passengerWhatsapp: state.passengerWhatsapp,
      adults: state.adults,
      children: state.children,
      emergencyContactName: state.emergencyContactName,
      riderPhone: state.whatsapp || undefined,
      emergencyContactPhone: state.emergencyContactPhone,
      scheduledPickupAt: state.scheduledPickupAt || null,
      linkedRideId: state.linkedRideId || null,
    }, getCoordsPayload(), extra || {});
  }

  var quoteSeq = 0;
  function renderReview() {
    var loadingText = document.getElementById("quoteLoadingText");
    var errorText = document.getElementById("quoteErrorText");
    var retryBtn = document.getElementById("quoteRetryBtn");
    var content = document.getElementById("reviewContent");
    var payBtn = document.getElementById("payBtn");

    state.liveQuote = null;
    loadingText.hidden = false;
    errorText.hidden = true;
    retryBtn.style.display = "none";
    content.hidden = true;
    payBtn.disabled = true;

    // Going back, changing the trip and continuing starts a second quote while
    // the first may still be in flight. Only the newest answer may land.
    var seq = ++quoteSeq;
    getLiveQuote().then(function (result) {
      if (seq !== quoteSeq) return;
      loadingText.hidden = true;
      if (!result.ok) {
        if (handlePhoneProblem(result.data)) { loadingText.hidden = true; return; }
        errorText.hidden = false;
        errorText.textContent = bookingErrorText(result.data) || "Couldn't calculate your fare right now. Please try again.";
        // api() now always resolves {ok:false} instead of rejecting on a
        // real network failure (see the fetch().catch in api() above), so
        // this path is reachable on a plain connectivity blip, not just a
        // real validation error -- offer a retry right here instead of
        // forcing a trip back through earlier steps.
        retryBtn.style.display = "inline-block";
        return;
      }
      state.liveQuote = result.data; // { fareNaira, distanceKm, durationMin }
      content.hidden = false;
      payBtn.disabled = false;
      renderReviewContent();
      checkWalletMinimum();
    });
  }

  document.addEventListener("DOMContentLoaded", function () {
    var retryBtn = document.getElementById("quoteRetryBtn");
    if (retryBtn) retryBtn.addEventListener("click", renderReview);
  });

  function renderReviewContent() {
    var list = document.getElementById("reviewList");
    var vehicleLabel = t("booking.vehicle" + state.vehicle.charAt(0).toUpperCase() + state.vehicle.slice(1));
    var bookingLabel = t("booking.type" + toPascalCase(state.bookingType));
    var totalFare = state.liveQuote.fareNaira;

    var rows = [
      [t("booking.reviewContact"), escapeHtml(state.name) + " · " + escapeHtml(state.email)],
    ];
    if (state.bookingFor === "other" && state.passengerName) {
      rows.push([t("booking.reviewPassenger"), escapeHtml(state.passengerName) + " · " + escapeHtml(state.passengerWhatsapp)]);
    }
    rows.push([t("booking.reviewEmergencyContact"), escapeHtml(state.emergencyContactName)]);
    // adult/adults and child/children pluralization is still hardcoded
    // English here (a pre-existing, separately-flagged i18n gap -- see
    // reviewPassengers row) -- not changed by this edit.
    var passengersText = state.adults + " adult" + (state.adults === 1 ? "" : "s") + (state.children > 0 ? ", " + state.children + " child" + (state.children === 1 ? "" : "ren") : "");
    // vehicleCount comes from the live quote (the backend's own
    // computeVehicleCount, re-derived from adults/children -- see
    // getLiveQuote above) -- not recomputed locally, so this always matches
    // what was actually priced, never a stale client-side guess.
    var vehicleCount = (state.liveQuote && state.liveQuote.vehicleCount) || 1;
    var vehicleText = escapeHtml(vehicleLabel) + (vehicleCount > 1 ? " × " + vehicleCount : "");
    var passengerCountForFare = state.adults + state.children;
    rows.push(
      [t("booking.reviewBookingType"), escapeHtml(bookingLabel)],
      [t("booking.reviewPassengers"), passengersText],
      [t("booking.reviewFlight"), escapeHtml(state.flightNumber) ? escapeHtml(state.flightNumber) + (state.flightDate ? " on " + escapeHtml(state.flightDate) : "") : "N/A"],
      [t("booking.reviewVehicle"), vehicleText],
      [t("booking.reviewPickup"), escapeHtml([state.pickup].concat(state.stops).join(" → "))]
    );
    if (vehicleCount > 1) {
      rows.push([
        t("booking.reviewMultiVehicleNote"),
        tFormat("booking.reviewMultiVehicleDetail", { count: vehicleCount, vehicle: escapeHtml(vehicleLabel), passengers: passengerCountForFare }),
      ]);
    }
    // Only Airport Drop-off collects an explicit scheduled time -- Airport
    // Pickup is flight-landing-driven instead, and charter bookings don't
    // show a review row for it at all here.
    if (state.bookingType === "dropoff" && state.scheduledPickupAt) {
      rows.push([
        t("booking.reviewScheduledPickup"),
        new Date(state.scheduledPickupAt).toLocaleString([], { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Africa/Lagos" }),
      ]);
    }
    if (state.bookingType === "full_day" && state.durationDays > 1) {
      rows.push([t("booking.reviewFullDayCount"), state.durationDays + " days"]);
    }
    // No per-item naira breakdown for escort/fleet here anymore -- the
    // backend only returns one final total, not a line-item split, and
    // showing a made-up number for "how much of the total was the escort"
    // would just be a guess. "Included" says what's true without faking precision.
    if (state.securityEscort) rows.push([t("booking.reviewSecurityEscort"), t("booking.reviewIncluded")]);
    if (state.luxury && LUXURY_SURCHARGE_USD.hasOwnProperty(state.vehicle)) rows.push(["Luxury upgrade", t("booking.reviewIncluded")]);
    if (state.fleetSize) {
      rows.push([t("booking.reviewFleetAccompaniment"), t("booking.reviewFleetOf") + " " + state.fleetSize + " · " + t("booking.reviewIncluded")]);
    }

    list.innerHTML = rows.map(function (r) {
      return "<div><dt>" + r[0] + "</dt><dd>" + r[1] + "</dd></div>";
    }).join("");

    document.getElementById("reviewFare").textContent = formatNairaWithUsdEstimate(totalFare);
    document.getElementById("payAmount").textContent = "NGN " + totalFare.toLocaleString();

    // Check the rider's wallet balance so we can tell them upfront whether
    // paying from it is actually an option for this specific fare, rather
    // than letting them pick it and only finding out it fails at checkout.
    api("/api/wallet", { headers: authHeader() }).then(function (result) {
      if (!result.ok) return;
      state.walletBalanceNaira = result.data.balanceNaira;
      var hint = document.getElementById("walletBalanceHint");
      var walletOpt = document.getElementById("walletPaymentOpt");
      var insufficientNote = document.getElementById("walletInsufficientNote");
      var sufficient = state.walletBalanceNaira >= totalFare;
      hint.textContent = "(NGN " + state.walletBalanceNaira.toLocaleString() + ")";
      walletOpt.disabled = !sufficient;
      walletOpt.style.opacity = sufficient ? "1" : "0.5";
      if (state.paymentMethod === "wallet" && !sufficient) {
        state.paymentMethod = "card";
        document.querySelectorAll("#paymentMethodToggle .for-who-opt").forEach(function (b) {
          b.classList.toggle("is-active", b.getAttribute("data-method") === "card");
        });
        insufficientNote.hidden = false;
      } else {
        // Previously only ever set to hidden=false above, never re-hidden --
        // once shown (e.g. a cheaper fare or a top-up made the balance
        // sufficient again on a later renderReview()), it stayed on screen
        // until the manual toggle-click handler happened to clear it.
        insufficientNote.hidden = true;
      }
      // This wallet-balance check and checkWalletMinimum() below both run
      // as their own independent network requests and both read/act on
      // state.paymentMethod -- without this call, a checkWalletMinimum()
      // that already resolved (showing its own top-up note) never learns
      // paymentMethod just changed to "card" above, and its stale wallet
      // top-up note can be left on screen at the same time as this one,
      // contradicting the payment method actually selected.
      checkWalletMinimum();
    });

    api("/api/memberships/mine", { headers: authHeader() }).then(function (result) {
      if (!result.ok) return;
      var membershipOpt = document.getElementById("membershipPaymentOpt");
      if (result.data.membership) {
        membershipOpt.hidden = false;
        // A membership covers the ride outright -- the obviously better
        // default the moment it's available, rather than making someone
        // notice and switch to it themselves.
        // Only the first time: a re-render after a fare change must not undo a
        // deliberate switch to card.
        if (!state.paymentChosen) {
          state.paymentMethod = "membership";
          document.querySelectorAll("#paymentMethodToggle .for-who-opt").forEach(function (b) {
            b.classList.toggle("is-active", b.getAttribute("data-method") === "membership");
          });
        }
      } else {
        membershipOpt.hidden = true;
      }
    });
  }

  // GET /api/rides/wallet-minimum reflects a narrow backend check (see
  // rides.js: MIN_WALLET_BALANCE_USD) that only matters for one specific
  // scenario -- re-confirming a rider can still cover their trip after a
  // flight-issue refund landed in their wallet before that ride restarts.
  // It was never meant to gate booking in general, since wallet is only
  // ever one optional way to pay (see the payment-method toggle above,
  // and walletInsufficientNote for the real per-fare wallet check).
  //
  // This used to disable payBtn outright whenever the balance fell short
  // of that ~$100-equivalent figure -- blocking Card and Membership too,
  // even though neither draws from the wallet at all. That's the same
  // class of bug as the api() fix above (payBtn stuck disabled with no
  // way forward): a rider with NGN 0 in their wallet paying by card for a
  // normal fare would hit a dead Pay button with nothing telling them why.
  // Now purely informational -- it never blocks Card or Membership, and
  // only ever nudges toward topping up if they'd want to pay by wallet.
  function checkWalletMinimum() {
    var note = document.getElementById("walletMinimumNote");
    api("/api/rides/wallet-minimum", { headers: authHeader() }).then(function (result) {
      if (!result.ok) return;
      if (!result.data.meetsMinimum && state.paymentMethod === "wallet") {
        note.hidden = false;
        note.innerHTML =
          "Your wallet balance is below NGN " + Math.round(result.data.minWalletBalanceNaira).toLocaleString() +
          ". Current balance: NGN " + Math.round(result.data.walletBalanceNaira).toLocaleString() +
          ". <a href=\"account.html\" style=\"color:var(--primary);text-decoration:underline;\">Top up in My Account</a>, or pay by card instead.";
      } else {
        note.hidden = true;
      }
    });
  }

  // Opens the late-booking dialog with everything the rider has filled in so
  // far. The form itself is left exactly as it is.
  function openLateRequest(when, reference) {
    if (!window.ArrivoLate) return false;
    var pickupEl = document.getElementById("fPickup");
    var dropEl = document.getElementById("fDropoff");
    var pickup = (state.pickup || (pickupEl && pickupEl.value) || "").trim();
    var drop = (state.stops && state.stops.length ? state.stops[state.stops.length - 1] : (dropEl && dropEl.value) || "").trim();
    var vehicle = state.vehicle ? state.vehicle.charAt(0).toUpperCase() + state.vehicle.slice(1) : "";
    var typeLabels = { one_way: "Airport pickup", dropoff: "Airport drop-off", full_day: "Chauffeur, full day", full_week: "Chauffeur, full week", full_month: "Chauffeur, full month" };
    var lp = window.ArrivoLate.lagosNow(when);
    var carMap = { sedan: "Standard Sedan", suv: "SUV", truck: "Van / Bus" };
    window.ArrivoLate.open({
      when: when,
      reference: reference || null,
      name: state.name, phone: state.phone || state.whatsapp,
      summary: [
        { label: "Trip", value: typeLabels[state.bookingType] || "" },
        { label: "When", value: window.ArrivoLate.formatLagos(when) },
        { label: "From", value: pickup },
        { label: "To", value: drop },
        { label: "Car", value: vehicle },
      ],
      intake: {
        rental_date: lp.date, pickup_time: lp.time + " (Lagos time)",
        pickup_address: pickup, dropoff_address: drop,
        car_preference: carMap[state.vehicle] || "No preference",
        rental_duration: (typeLabels[state.bookingType] || "Ride") + ", late request",
      },
      onAdjust: function () {
        var t = document.getElementById("fScheduledTime") || document.getElementById("fScheduledDate");
        if (t && t.focus) t.focus();
      },
      onUseEarliest: function (d) {
        var dEl = document.getElementById("fScheduledDate");
        var tEl = document.getElementById("fScheduledTime");
        var parts = window.ArrivoLate.lagosNow(d);
        if (dEl) dEl.value = parts.date;
        if (tEl) tEl.value = parts.time;
        if (tEl && tEl.focus) tEl.focus();
      },
    });
    return true;
  }

  // If the server refused because of the booking window, show the dialog
  // instead of a line of text. Returns true when it did.
  function handleWindowBlock(data, reference) {
    if (!data || !data.blockedByBookingWindow || !state.scheduledPickupAt) return false;
    var when = new Date(state.scheduledPickupAt);
    if (isNaN(when.getTime())) return false;
    return openLateRequest(when, reference || null);
  }

  // Turns a backend error body into what the rider should read. The
  // 12-hour booking-window refusal also carries the On the Go / WhatsApp
  // route, so point them at it instead of leaving a dead end.
  // The server will not quote or book without a phone number it can reach the rider
  // on (PHONE_REQUIRED), or if the one sent is not valid (PHONE_INVALID). The number is
  // asked for on step 2, so take the rider there with a plain message and the field
  // in focus. Never send them off to another page, and nothing is charged yet.
  function handlePhoneProblem(data) {
    if (!data || (data.code !== "PHONE_REQUIRED" && data.code !== "PHONE_INVALID")) return false;
    goToStep(2);
    var ce = document.getElementById("contactError");
    if (ce) {
      ce.hidden = false;
      ce.textContent = data.code === "PHONE_INVALID"
        ? (data.error || "That phone number does not look right. Please check it and try again.")
        : "Please add the WhatsApp number we can reach you on, then continue.";
    }
    var box = document.getElementById("whatsappInputContainer");
    if (box) {
      try { box.scrollIntoView({ behavior: "smooth", block: "center" }); } catch (e) {}
      var inp = box.querySelector("input[type=tel], input[type=text], input");
      if (inp) { try { inp.focus(); } catch (e) {} }
    }
    return true;
  }

  function bookingErrorText(data) {
    if (!data) return "";
    // The server refuses a reused key for a different trip. This really
    // happens: a wallet booking commits, the response is lost so the key is
    // never cleared, then the rider changes the destination. Drop the stored
    // key so the next try starts clean, and say it in plain words instead of
    // showing the raw server string.
    if (data.reason === "idempotency_key_reused_for_different_booking") {
      clearBookingIdempotencyKey();
      return t("booking.idempotencyConflict");
    }
    if (data.blockedByBookingWindow) {
      return data.error + (data.whatsappNumber ? " For a pickup sooner than that, message us on WhatsApp at " + data.whatsappNumber + " or pick a later time." : "");
    }
    return data.error || "";
  }

  function toPascalCase(snake) {
    return snake.split("_").map(function (w) { return w.charAt(0).toUpperCase() + w.slice(1); }).join("");
  }

  // Exposed separately so it can be tested independently of the real
  // Paystack popup (which needs a real key + real browser + a real card).
  function handleDirectPayment() {
    var payError = document.getElementById("payError");
    var payBtn = document.getElementById("payBtn");
    payError.hidden = true;
    // Same guard the card path uses (see the click handler below): disable
    // immediately so a fast double-click can't fire this twice, and only
    // re-enable it on a failure/error branch -- a successful booking moves
    // the rider off this step entirely, so it doesn't need re-enabling.
    payBtn.disabled = true;

    if (!state.liveQuote) {
      payBtn.disabled = false;
      payError.hidden = false;
      payError.textContent = "We couldn't confirm your fare. Please go back to the review step and try again.";
      return Promise.resolve();
    }

    var payload = buildRidePayload();

    return api("/api/rides", {
      method: "POST",
      headers: authHeader(),
      body: JSON.stringify(payload),
    }).then(function (rideResult) {
      if (!rideResult.ok) {
        payBtn.disabled = false;
        payError.hidden = false;
        if (handleWindowBlock(rideResult.data, null)) { payError.hidden = true; return; }
        if (handlePhoneProblem(rideResult.data)) { payError.hidden = true; return; }
        payError.textContent = bookingErrorText(rideResult.data) || t("booking.paymentFailed");
        return;
      }
      // Booking succeeded -- this attempt is done, so the next one (if any)
      // should get its own fresh idempotency key rather than reusing this
      // completed attempt's key.
      clearBookingIdempotencyKey();
      var createdRide = rideResult.data.ride;
      document.getElementById("confirmRef").textContent = "Ride #" + createdRide.id;
      if (createdRide.fare_naira != null) {
        document.getElementById("confirmFare").textContent = formatRideFare(createdRide.fare_naira, createdRide.quoted_usd_amount);
        document.getElementById("confirmFareBox").hidden = false;
      }
      var barcodeEl = document.getElementById("confirmBarcode");
      var barcodeBox = document.getElementById("confirmBarcodeBox");
      if (barcodeEl && barcodeBox && createdRide.barcode) {
        barcodeEl.textContent = createdRide.barcode;
        barcodeBox.hidden = false;
      }
      if (state.bookingType === "one_way") showReturnDropoffPrompt(createdRide.id);
      goToStep(4);
    }).catch(function () {
      payBtn.disabled = false;
      payError.hidden = false;
      payError.textContent = t("booking.paymentFailed");
    });
  }

  // Offered right after paying for an Airport Pickup ("one_way") -- builds a
  // link back into this same booking flow with the reversed route
  // (destination becomes pickup, original pickup/airport becomes
  // destination) and the airport pickup's own resolved coordinates
  // pre-filled, so the rider isn't forced to re-search either address for
  // the return trip. See initReturnDropoffPreset below, which reads these
  // back out of the URL on a fresh page load.
  function showReturnDropoffPrompt(rideId) {
    var promptBox = document.getElementById("returnDropoffPrompt");
    var link = document.getElementById("bookReturnDropoffLink");
    var bookAnotherLink = document.getElementById("bookAnotherLink");
    if (!promptBox || !link) return;

    var reversedPickup = state.stops.length ? state.stops[state.stops.length - 1] : "";
    var reversedDestination = state.pickup;
    var pickupLatLng = state.dropoffLatLng;
    var dropoffLatLng = state.pickupLatLng;

    var params = new URLSearchParams();
    params.set("preset", "dropoff");
    params.set("pickup", reversedPickup);
    params.set("destination", reversedDestination);
    params.set("linkedRideId", rideId);
    if (pickupLatLng) {
      params.set("pickupLat", typeof pickupLatLng.lat === "function" ? pickupLatLng.lat() : pickupLatLng.lat);
      params.set("pickupLng", typeof pickupLatLng.lng === "function" ? pickupLatLng.lng() : pickupLatLng.lng);
    }
    if (dropoffLatLng) {
      params.set("destinationLat", typeof dropoffLatLng.lat === "function" ? dropoffLatLng.lat() : dropoffLatLng.lat);
      params.set("destinationLng", typeof dropoffLatLng.lng === "function" ? dropoffLatLng.lng() : dropoffLatLng.lng);
    }
    link.href = "book.html?" + params.toString();
    promptBox.hidden = false;
    // "Add my return drop-off" becomes the prominent action here -- "Book
    // another ride" (a completely blank booking) steps back to secondary.
    if (bookAnotherLink) {
      bookAnotherLink.classList.remove("btn-primary");
      bookAnotherLink.classList.add("btn-ghost");
    }
  }

  // Reads the query params showReturnDropoffPrompt above builds, on a fresh
  // page load -- pre-fills the reversed route and selects the "dropoff"
  // booking-type chip by simulating the same click a rider would make
  // themselves (reuses that handler's existing logic exactly, rather than
  // duplicating what it sets).
  function initReturnDropoffPreset() {
    var params = new URLSearchParams(window.location.search);
    var fromHeroStore = false;
    if (!params.get("preset")) {
      // The homepage form keeps the trip in sessionStorage too, because a
      // signed-out visitor goes through the sign-in page first and the query
      // string would be lost on the way back here.
      try {
        var saved = JSON.parse(sessionStorage.getItem("arrivo_hero_quote") || "null");
        if (saved && saved.q && Date.now() - saved.t < 60 * 60 * 1000) {
          params = new URLSearchParams(saved.q);
          fromHeroStore = true;
        }
      } catch (e) { /* storage unavailable: the query string path still works */ }
    }
    var preset = params.get("preset");
    // "dropoff" comes from the return-trip prompt above; "quick" comes from
    // the homepage hero form (pickup, destination and, for a scheduled
    // drop-off, a date and time).
    if (preset !== "dropoff" && preset !== "quick") return;

    var chipType = "dropoff";
    if (preset === "quick") chipType = params.get("type") === "dropoff" ? "dropoff" : "one_way";

    var pickup = (params.get("pickup") || "").slice(0, 200);
    var destination = (params.get("destination") || "").slice(0, 200);
    var pickupLat = parseFloat(params.get("pickupLat"));
    var pickupLng = parseFloat(params.get("pickupLng"));
    var destinationLat = parseFloat(params.get("destinationLat"));
    var destinationLng = parseFloat(params.get("destinationLng"));
    var linkedRideId = preset === "dropoff" ? params.get("linkedRideId") : null;

    state.pickup = pickup;
    state.stops = [destination];
    if (!isNaN(pickupLat) && !isNaN(pickupLng)) state.pickupLatLng = { lat: pickupLat, lng: pickupLng };
    if (!isNaN(destinationLat) && !isNaN(destinationLng)) state.dropoffLatLng = { lat: destinationLat, lng: destinationLng };
    if (linkedRideId && /^[A-Za-z0-9_-]{1,64}$/.test(linkedRideId)) state.linkedRideId = linkedRideId;

    var pickupInput = document.getElementById("fPickup");
    if (pickupInput) pickupInput.value = pickup;
    var dropoffInput = document.getElementById("fDropoff");
    if (dropoffInput) dropoffInput.value = destination;

    // Typed text without a chosen suggestion has no coordinates yet. Look them
    // up once Google Maps is ready (see resolvePresetCoords) so the fare can
    // still be worked out without the rider re-picking both addresses.
    if (preset === "quick") {
      state.presetLookup = {
        pickup: !state.pickupLatLng && !!pickup,
        dropoff: !state.dropoffLatLng && !!destination,
      };
    }

    if (preset === "quick" && chipType === "dropoff") {
      var date = params.get("date") || "";
      var time = params.get("time") || "";
      var dateInput = document.getElementById("fScheduledDate");
      var timeInput = document.getElementById("fScheduledTime");
      if (dateInput && /^\d{4}-\d{2}-\d{2}$/.test(date)) dateInput.value = date;
      if (timeInput && /^\d{2}:\d{2}$/.test(time)) timeInput.value = time;
    }

    var chip = document.querySelector('.booking-type-chip[data-type="' + chipType + '"]');
    if (chip) chip.click();
    if (fromHeroStore) {
      try { sessionStorage.removeItem("arrivo_hero_quote"); } catch (e) { /* ignore */ }
    }
  }

  // Pending card payment: written just before Paystack opens, cleared once
  // the ride is confirmed. If the rider pays and then reloads or closes the
  // tab, the next visit to /book finishes the booking from this record. The
  // POST /api/rides retry is safe: the backend hands the same rider back the
  // ride a spent reference already paid for instead of creating a second one.
  var PENDING_KEY = "arrivo_pending_card_payment";
  var PENDING_MAX_AGE_MS = 24 * 60 * 60 * 1000;
  function savePendingPayment(reference, payload) {
    try {
      localStorage.setItem(PENDING_KEY, JSON.stringify({ reference: reference, payload: payload, savedAt: Date.now() }));
    } catch (e) { /* storage unavailable: recovery just won't be offered */ }
  }
  function clearPendingPayment() {
    try { localStorage.removeItem(PENDING_KEY); } catch (e) { /* ignore */ }
  }
  function readPendingPayment() {
    try {
      var rec = JSON.parse(localStorage.getItem(PENDING_KEY) || "null");
      if (!rec || typeof rec.reference !== "string" || !rec.payload || typeof rec.savedAt !== "number") return null;
      if (Date.now() - rec.savedAt > PENDING_MAX_AGE_MS) { clearPendingPayment(); return null; }
      return rec;
    } catch (e) { return null; }
  }
  function newPaymentReference() {
    var bytes = "";
    try {
      var a = new Uint8Array(9);
      crypto.getRandomValues(a);
      bytes = Array.prototype.map.call(a, function (b) { return ("0" + b.toString(16)).slice(-2); }).join("");
    } catch (e) { bytes = String(Math.random()).slice(2, 14); }
    return "arrivo_" + Date.now().toString(36) + "_" + bytes;
  }

  // skipVerify is for recovery, which has just asked Paystack itself.
  function handlePaymentSuccess(reference, storedPayload, skipVerify) {
    var payError = document.getElementById("payError");
    payError.hidden = true;
    var createdRide = null;

    var verifyStep = skipVerify
      ? Promise.resolve({ ok: true, data: { success: true } })
      : api("/api/payments/verify/" + encodeURIComponent(reference), { headers: authHeader() });
    return verifyStep
      .then(function (verifyResult) {
        if (!verifyResult.ok || !verifyResult.data.success) {
          throw new Error(t("booking.paymentFailed") + " (" + reference + ")");
        }
        var payload = storedPayload || buildRidePayload({ paymentMethod: "card", paymentReference: reference });

        return api("/api/rides", {
          method: "POST",
          headers: authHeader(),
          body: JSON.stringify(payload),
        });
      })
      .then(function (rideResult) {
        if (!rideResult.ok) {
          // The card may already have been charged. Say what the server said
          // and always show the reference, so the rider does not pay twice and
          // support can find the payment.
          if (handleWindowBlock(rideResult.data, reference)) {
            throw new Error(t("booking.paymentFailed") + " (" + reference + ")");
          }
          var serverReason = rideResult.data && rideResult.data.error ? rideResult.data.error + " " : "";
          // A definite refusal will not change on retry, so stop re-offering
          // recovery on every page load (the message below carries the
          // reference for support). A 5xx or network failure keeps the record.
          // 401 (session ended while the card popup was open), 403, 408 and 429
          // can all succeed on a later visit, so they keep the record.
          if ([400, 404, 409, 410, 422].indexOf(rideResult.status) !== -1) clearPendingPayment();
          throw new Error(serverReason + t("booking.paymentFailed") + " (" + reference + ")");
        }
        createdRide = rideResult.data.ride;
        clearPendingPayment();
        // The ride exists and the rider was charged, so this attempt is over
        // whatever happens to the payment-sync call below. Clear the key now,
        // not after that call, or a failed sync would leave it in
        // sessionStorage for the next booking in this tab.
        clearBookingIdempotencyKey();
        var rideId = createdRide.id;
        return api("/api/rides/" + rideId + "/payment", {
          method: "PATCH",
          headers: authHeader(),
          body: JSON.stringify({ paymentStatus: "paid", paymentReference: reference }),
        });
      })
      .then(function (paymentSyncResult) {
        // The ride was already created successfully at this point -- this
        // PATCH just re-verifies the Paystack reference and marks it paid
        // server-side. If THIS step fails (Paystack re-verify hiccup,
        // amount mismatch), the rider was actually charged and a ride DOES
        // exist, so don't show a false "not confirmed" error either -- just
        // don't claim it's fully confirmed, and point them to support with
        // the reference so nothing gets lost.
        if (!paymentSyncResult.ok) {
          throw new Error(
            "Your payment went through and your ride was created, but we couldn't finish confirming it automatically. " +
            "Please contact support with reference " + reference + " (Ride #" + (createdRide ? createdRide.id : "N/A") + ")."
          );
        }
        document.getElementById("confirmRef").textContent = reference;
        if (createdRide && createdRide.fare_naira != null) {
          document.getElementById("confirmFare").textContent = formatRideFare(createdRide.fare_naira, createdRide.quoted_usd_amount);
          document.getElementById("confirmFareBox").hidden = false;
        }
        var barcodeEl = document.getElementById("confirmBarcode");
        var barcodeBox = document.getElementById("confirmBarcodeBox");
        if (barcodeEl && barcodeBox && createdRide && createdRide.barcode) {
          barcodeEl.textContent = createdRide.barcode;
          barcodeBox.hidden = false;
        }
        if ((storedPayload ? storedPayload.bookingType : state.bookingType) === "one_way" && createdRide) showReturnDropoffPrompt(createdRide.id);
        goToStep(4);
      })
      .catch(function (err) {
        payError.hidden = false;
        payError.textContent = err.message || t("booking.paymentFailed");
      });
  }

  function initStep5() {
    document.getElementById("backToRide").addEventListener("click", function () { goToStep(2); });

    // Policy popups use delegated clicks on document: applyLanguage() swaps
    // translated innerHTML, which discards the original <a> nodes and any
    // listener bound directly to them.
    document.addEventListener("click", function (e) {
      var priv = e.target.closest && e.target.closest("#openPrivacyModalBooking");
      if (priv) {
        e.preventDefault();
        document.getElementById("privacyModal").style.display = "flex";
        return;
      }
      var canc = e.target.closest && e.target.closest("#openCancellationModal");
      if (canc) {
        e.preventDefault();
        document.getElementById("cancellationModal").style.display = "flex";
      }
    });
    document.addEventListener("keydown", function (e) {
      if (e.key !== "Escape") return;
      ["privacyModal", "cancellationModal"].forEach(function (id) {
        var m = document.getElementById(id);
        if (m && m.style.display !== "none") m.style.display = "none";
      });
    });
    document.getElementById("closePrivacyModal").addEventListener("click", function () {
      document.getElementById("privacyModal").style.display = "none";
    });
    document.getElementById("agreeInModalBtn").addEventListener("click", function () {
      document.getElementById("fAgree").checked = true;
      document.getElementById("privacyModal").style.display = "none";
    });

    // Cancellation & Refund Policy popup (step 5, before payment)
    document.getElementById("closeCancellationModal").addEventListener("click", function () {
      document.getElementById("cancellationModal").style.display = "none";
    });
    document.getElementById("agreeCancellationModalBtn").addEventListener("click", function () {
      document.getElementById("fAgreeCancellation").checked = true;
      document.getElementById("cancellationModal").style.display = "none";
    });

    document.querySelectorAll("#paymentMethodToggle .for-who-opt").forEach(function (btn) {
      btn.addEventListener("click", function () {
        if (btn.disabled) return;
        state.paymentMethod = btn.getAttribute("data-method");
        state.paymentChosen = true;
        document.querySelectorAll("#paymentMethodToggle .for-who-opt").forEach(function (b) { b.classList.toggle("is-active", b === btn); });
        document.getElementById("walletInsufficientNote").hidden = true;
        checkWalletMinimum(); // re-evaluate the informational note for the newly-selected method
      });
    });

    document.getElementById("payBtn").addEventListener("click", function () {
      var payError = document.getElementById("payError");
      payError.hidden = true;

      if (!document.getElementById("fAgreeCancellation").checked) {
        payError.hidden = false;
        payError.textContent = "Please agree to the Cancellation & Refund Policy before paying.";
        return;
      }

      if (!state.liveQuote) {
        payError.hidden = false;
        payError.textContent = "We couldn't confirm your fare. Please go back to the review step and try again.";
        return;
      }

      if (state.paymentMethod === "wallet" || state.paymentMethod === "membership") {
        handleDirectPayment();
        return;
      }

      // This is the primary revenue path -- card payment for a real booking --
      // so it gets the same guard account.html/track.html already have for
      // their card flows: checks PAYSTACK_PUBLIC_KEY is actually defined
      // (not just PaystackPop) and isn't still the "replace_me" placeholder,
      // rather than letting `key: PAYSTACK_PUBLIC_KEY` below throw an
      // uncaught ReferenceError or silently open Paystack with a bad key.
      if (typeof PaystackPop === "undefined" || typeof PAYSTACK_PUBLIC_KEY === "undefined" || PAYSTACK_PUBLIC_KEY.indexOf("replace_me") !== -1) {
        payError.hidden = false;
        payError.textContent = "Payment isn't configured right now. Please try again shortly or contact RideArrivo support.";
        return;
      }
      // Never charge a card for a booking the backend would then refuse.
      // POST /api/rides with validateOnly runs every real booking rule and
      // the real fare formula without saving anything; only if it passes do
      // we open Paystack, and we charge exactly the fare it returned. This
      // used to charge first and validate after, which took riders' money
      // for drop-offs inside the 12-hour window and then created no ride.
      var payBtn = document.getElementById("payBtn");
      payBtn.disabled = true;
      api("/api/rides", {
        method: "POST",
        headers: authHeader(),
        body: JSON.stringify(buildRidePayload({ paymentMethod: "card", validateOnly: true })),
      }).then(function (check) {
        // Stay disabled past this point -- only re-enable on an error
        // branch below, or in Paystack's onClose once the iframe has
        // actually opened. Re-enabling right here (as soon as this
        // response lands) left a window for a fast second click to open a
        // second Paystack popup before openIframe() below ever ran.
        if (!check.ok || !check.data || !check.data.ok || !(check.data.fareNaira > 0)) {
          payBtn.disabled = false;
          payError.hidden = false;
          if (handleWindowBlock(check.data, null)) { payError.hidden = true; return; }
          if (handlePhoneProblem(check.data)) { payError.hidden = true; return; }
          payError.textContent = bookingErrorText(check.data) || t("booking.paymentFailed");
          return;
        }
        state.chargedFareNaira = check.data.fareNaira;
        if (check.data.fareNaira !== state.liveQuote.fareNaira) {
          // Price moved since the review screen loaded (e.g. the 8pm night
          // rate started). Show the new number and let them press Pay again
          // rather than silently charging something different.
          payBtn.disabled = false;
          state.liveQuote.fareNaira = check.data.fareNaira;
          renderReviewContent();
          payError.hidden = false;
          payError.textContent = "Your fare has been updated to NGN " + check.data.fareNaira.toLocaleString() + ". Please review and press Pay again.";
          return;
        }
        if (!state.email) {
          // The profile lookup failed earlier. Paystack rejects an empty email.
          payBtn.disabled = false;
          payError.hidden = false;
          payError.textContent = t("booking.checkoutOpenFailed");
          return;
        }
        try {
          var payReference = newPaymentReference();
          savePendingPayment(payReference, buildRidePayload({ paymentMethod: "card", paymentReference: payReference }));
          var handler = PaystackPop.setup({
            key: PAYSTACK_PUBLIC_KEY,
            email: state.email,
            ref: payReference,
            amount: Math.round(check.data.fareNaira * 100),
            currency: "NGN",
            metadata: { name: state.name, phone: state.phone },
            callback: function (response) { handlePaymentSuccess(response.reference || payReference); },
            // The rider closed the popup without paying -- let them press Pay
            // again rather than leaving payBtn stuck disabled forever.
            onClose: function () { payBtn.disabled = false; },
          });
          handler.openIframe();
        } catch (err) {
          // Checkout failed to open before any charge: safe to retry.
          console.error("[arrivo booking] checkout failed to open:", err);
          clearPendingPayment();
          payBtn.disabled = false;
          payError.hidden = false;
          payError.textContent = t("booking.checkoutOpenFailed");
        }
      });
    });
  }

  // ───────────────────────── Init ─────────────────────────
  document.addEventListener("DOMContentLoaded", function () {
    function safeRun(fn, label) {
      try { fn(); } catch (err) { console.error("[arrivo booking] " + label + " failed:", err); }
    }

    safeRun(initLanguage, "initLanguage");
    safeRun(initServicesDropdown, "initServicesDropdown");

    // Registration is mandatory before booking. A rider may be signed in by a
    // saved token (this site) OR by the shared cookie set on another
    // *.ridearrivo.com site, so ask the API before showing the sign-up gate.
    function showGate() {
      document.getElementById("authGate").hidden = false;
      document.getElementById("bookingCard").hidden = true;
    }
    function startBooking() {
      document.getElementById("authGate").hidden = true;
      document.getElementById("bookingCard").hidden = false;

      safeRun(loadFxRate, "loadFxRate");
      safeRun(initStep1, "initStep1");
      safeRun(initStep2, "initStep2");
      safeRun(initStep3, "initStep3");
      safeRun(initStep4, "initStep4");
      // The Pickup/route section used to only become visible after a step
      // transition, which is when this used to run (from inside the removed
      // flightContinue handler). "Trip" (Step 1) is now the first thing the
      // rider sees, so the map needs its real dimensions from page load
      // instead. Function name predates the reorder.
      safeRun(setupPlacesForStep4, "setupPlacesForStep4");
      safeRun(initLocationPermission, "initLocationPermission");
      safeRun(initStep5, "initStep5");
      // Must run after initStep2 (it simulates a click on the "dropoff" chip,
      // which only has its listener bound once initStep2 has run).
      safeRun(initReturnDropoffPreset, "initReturnDropoffPreset");
    }

    // Finish a booking whose card payment completed but whose page was lost
    // before confirmation. Runs after startBooking so step 4 and its fields
    // exist. A payment Paystack does not report as successful is dropped.
    function recoverPendingPayment() {
      var rec = readPendingPayment();
      if (!rec) return;
      var payError = document.getElementById("payError");
      api("/api/payments/verify/" + encodeURIComponent(rec.reference), { headers: authHeader() }).then(function (v) {
        if (v.ok && v.data && v.data.success) {
          // Step 3 holds #payError. There is no step 5 (goToStep(5) hid every
          // step and left a blank card). handlePaymentSuccess hides the error
          // line as it starts, so show the "recovering" note after calling it.
          goToStep(3);
          var recovering = handlePaymentSuccess(rec.reference, rec.payload, true);
          payError.hidden = false;
          payError.textContent = t("booking.recovering");
          return recovering;
        }
        // Definite answer from Paystack that nothing was charged: forget it.
        // Network or server trouble keeps the record for the next visit.
        var st = v.ok && v.data ? String(v.data.status || "") : "";
        var dead = st === "abandoned" || st === "failed" || st === "reversed";
        // "abandoned" is also what a payment looks like before the card is
        // entered, so give a just-opened checkout a couple of hours first.
        var old = Date.now() - rec.savedAt > 2 * 60 * 60 * 1000;
        if (v.status === 400 || (dead && old)) clearPendingPayment();
      });
    }

    var savedToken = localStorage.getItem("arrivo_rider_token");
    if (savedToken) {
      state.token = savedToken;
      startBooking();
      recoverPendingPayment();
      return;
    }
    // No saved token. Only a definite 401/403 means "not signed in"; an
    // outage or timeout also shows the gate, but never discards anything.
    api("/api/auth/me").then(function (result) {
      if (result.ok && result.data && result.data.user) {
        state.token = null; // cookie session; authHeader() sends nothing
        startBooking();
        recoverPendingPayment();
      } else {
        showGate();
      }
    });
  });

  // Exposed for automated testing only.
  window.__arrivoBookingTestHooks = { state: state, PENDING_KEY: PENDING_KEY, handlePaymentSuccess: handlePaymentSuccess, goToStep: goToStep, renderReview: renderReview };
})();
