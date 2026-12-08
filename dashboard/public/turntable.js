// Turntable: Winston's Spotify player. This page is itself a Spotify device
// (Spotify's Web Playback SDK), so Spotify pushes every track change, pause
// and seek to it the moment it happens, and the record and tonearm are driven
// by a local clock between those events. Nothing here goes through the hub:
// sign-in is Spotify's PKCE flow in the browser and the tokens stay in this
// browser's localStorage. Needs Spotify Premium and a browser with Widevine
// (Chrome or Edge).
(function () {
  "use strict";

  var $ = function (id) { return document.getElementById(id); };
  var REDIRECT = location.origin + "/turntable";
  var SCOPES = "streaming user-read-email user-read-private user-read-playback-state " +
    "user-modify-playback-state playlist-read-private playlist-read-collaborative";
  var K = { id: "winston.turntable.clientId", tokens: "winston.turntable.tokens",
            verifier: "winston.turntable.verifier", state: "winston.turntable.state", volume: "winston.turntable.volume" };

  // ---- small helpers --------------------------------------------------------

  function show(id, on) { $(id).hidden = !on; }
  function say(text) { $("msg").textContent = text || ""; $("msg").hidden = !text; }
  function clock(ms) { var s = Math.floor(Math.max(ms, 0) / 1000); return Math.floor(s / 60) + ":" + ("0" + (s % 60)).slice(-2); }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function random(n) {
    var chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789", out = "";
    crypto.getRandomValues(new Uint8Array(n)).forEach(function (b) { out += chars[b % chars.length]; });
    return out;
  }
  async function challenge(verifier) {
    var digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    return btoa(String.fromCharCode.apply(null, new Uint8Array(digest))).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
  }

  // ---- sign-in (PKCE, no secret) ---------------------------------------------

  function AuthRequired(msg) { this.message = msg || "Sign in to Spotify again."; }
  function clientId() { return localStorage.getItem(K.id) || ""; }
  function loadTokens() { try { return JSON.parse(localStorage.getItem(K.tokens)); } catch (e) { return null; } }

  async function exchange(body) {
    var res;
    try {
      res = await fetch("https://accounts.spotify.com/api/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(Object.assign({ client_id: clientId() }, body)),
        signal: AbortSignal.timeout(10000)
      });
    } catch (e) { throw new Error("Cannot reach Spotify."); }
    if (res.status === 400 || res.status === 401) throw new AuthRequired();
    if (!res.ok) throw new Error("Spotify token request failed (" + res.status + ").");
    var json = await res.json(), old = loadTokens();
    var tokens = {
      accessToken: json.access_token,
      refreshToken: json.refresh_token || (old && old.refreshToken) || "",
      expiresAt: Date.now() + (json.expires_in - 60) * 1000
    };
    localStorage.setItem(K.tokens, JSON.stringify(tokens));
    return tokens;
  }

  // One refresh at a time: the SDK and our own calls can ask in the same moment,
  // and a refresh token can only be spent once.
  var refreshing = null;
  async function token(force) {
    var t = loadTokens();
    if (!t) throw new AuthRequired();
    if (!force && Date.now() < t.expiresAt) return t.accessToken;
    if (!refreshing) refreshing = exchange({ grant_type: "refresh_token", refresh_token: t.refreshToken }).finally(function () { refreshing = null; });
    try { return (await refreshing).accessToken; }
    catch (e) { if (e instanceof AuthRequired) localStorage.removeItem(K.tokens); throw e; }
  }

  async function login() {
    var verifier = random(64), state = random(16);
    localStorage.setItem(K.verifier, verifier);
    localStorage.setItem(K.state, state);
    location.href = "https://accounts.spotify.com/authorize?" + new URLSearchParams({
      client_id: clientId(), response_type: "code", redirect_uri: REDIRECT, scope: SCOPES,
      code_challenge_method: "S256", code_challenge: await challenge(verifier), state: state
    });
  }

  // Spotify sent us back with ?code=... Swap it for tokens, then tidy the address.
  async function finishLogin() {
    var p = new URLSearchParams(location.search);
    var verifier = localStorage.getItem(K.verifier), expected = localStorage.getItem(K.state);
    localStorage.removeItem(K.verifier); localStorage.removeItem(K.state);
    history.replaceState({}, "", "/turntable");
    if (p.get("error")) throw new Error(p.get("error") === "access_denied" ? "Sign-in was cancelled." : "Spotify said: " + p.get("error"));
    if (!p.get("code") || !verifier || p.get("state") !== expected) throw new Error("That sign-in did not match. Try again.");
    await exchange({ grant_type: "authorization_code", code: p.get("code"), redirect_uri: REDIRECT, code_verifier: verifier });
  }

  // ---- Web API ---------------------------------------------------------------

  async function api(method, path, body, retried) {
    var res = await fetch("https://api.spotify.com/v1" + path, {
      method: method,
      headers: { Authorization: "Bearer " + await token(retried === "refreshed"), "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined
    });
    if (res.status === 401 && retried !== "refreshed") return api(method, path, body, "refreshed");
    if (res.status === 429 && !retried) { await sleep(Math.min(+res.headers.get("Retry-After") || 2, 10) * 1000); return api(method, path, body, "waited"); }
    var json = null;
    try { json = await res.json(); } catch (e) { /* 204 has no body */ }
    return { status: res.status, json: json };
  }

  // ---- the player ------------------------------------------------------------

  var player = null, deviceId = null;
  // What Spotify last told us. position was true at `at`; the clock does the rest.
  var st = { track: null, paused: true, position: 0, at: Date.now(), context: null };

  function waitForSdk() {
    return new Promise(function (resolve, reject) {
      if (window.Spotify) return resolve();
      var timer = setTimeout(function () { reject(new Error("Spotify's player script did not load. Check your connection and reload.")); }, 15000);
      window.onSpotifyWebPlaybackSDKReady = function () { clearTimeout(timer); resolve(); };
      var s = document.createElement("script");
      s.src = "https://sdk.scdn.co/spotify-player.js";
      document.head.appendChild(s);
    });
  }

  function savedVolume() { var v = parseFloat(localStorage.getItem(K.volume)); return v >= 0 && v <= 1 ? v : 0.8; }

  async function startPlayer() {
    await waitForSdk();
    var stopped = false, attempt = 0, timer = 0;

    player = new Spotify.Player({
      name: "Winston Turntable",
      volume: savedVolume(),
      getOAuthToken: async function (cb) {
        try { cb(await token()); }
        catch (e) { stopped = e instanceof AuthRequired; say(stopped ? e.message : "Cannot reach Spotify to refresh the sign-in."); if (stopped) showLogin(); }
      }
    });

    // If the device drops, connect again, waiting 1s, 2s, 4s ... up to 30s.
    function reconnect() {
      if (stopped || timer) return;
      var delay = Math.min(1000 * Math.pow(2, attempt++), 30000);
      timer = setTimeout(async function () { timer = 0; player.disconnect(); if (!(await player.connect())) reconnect(); }, delay);
    }

    player.addListener("ready", function (d) {
      deviceId = d.device_id; attempt = 0; clearTimeout(timer); timer = 0;
      say("");
      $("status").textContent = "Ready. Pick a playlist, or choose “Winston Turntable” in Spotify on another device.";
      show("crate", true);
      loadPlaylists();
    });
    player.addListener("not_ready", function () { $("status").textContent = "Reconnecting to Spotify…"; reconnect(); });
    player.addListener("player_state_changed", function (s) {
      if (!s) { st.track = null; st.paused = true; render(); return; }
      var t = s.track_window.current_track;
      st = {
        track: t ? { name: t.name, artists: t.artists.map(function (a) { return a.name; }).join(", "), album: t.album.name,
                     art: t.album.images[0] && t.album.images[0].url, duration: t.duration_ms } : null,
        paused: s.paused, position: s.position, at: Date.now(), context: s.context && s.context.uri || null
      };
      render();
    });
    player.addListener("initialization_error", function (e) { stopped = true; say("This browser cannot play Spotify (it needs Widevine; use Chrome or Edge): " + e.message); });
    player.addListener("authentication_error", function () { stopped = true; say("Spotify rejected the sign-in. Sign out and connect again."); });
    player.addListener("account_error", function () { stopped = true; say("Playing in the browser needs Spotify Premium."); });
    player.addListener("playback_error", function (e) { say("Playback problem: " + e.message); });

    if (!(await player.connect())) say("Could not connect the player. Reload to try again.");
  }

  // ---- drawing ---------------------------------------------------------------

  function render() {
    var t = st.track, playing = t && !st.paused;
    $("title").textContent = t ? t.name : "Nothing playing here";
    $("artist").textContent = t ? t.artists : "";
    $("album").textContent = t ? t.album : "";
    $("state").textContent = t ? (st.paused ? "Paused" : "Now playing") : "Idle";
    var img = $("art");
    if (t && t.art && /^https:\/\//.test(t.art)) { if (img.getAttribute("src") !== t.art) img.src = t.art; img.hidden = false; } else { img.hidden = true; }
    $("vinyl").classList.toggle("playing", !!playing);
    $("arm").classList.toggle("down", !!t);
    $("dur").textContent = clock(t ? t.duration : 0);
    $("play").textContent = playing ? "⏸" : "▶";
    $("play").setAttribute("aria-label", playing ? "Pause" : "Play");
    ["prev", "play", "next"].forEach(function (id) { $(id).disabled = !deviceId; });
    document.title = t ? t.name + " · " + t.artists : "Turntable";
    markPlaying();
    tick();
  }

  // The local clock: where the track is now, from what Spotify last said.
  function position() {
    var t = st.track; if (!t) return 0;
    return Math.min(st.position + (st.paused ? 0 : Date.now() - st.at), t.duration);
  }
  function tick() {
    var t = st.track, pos = position(), frac = t && t.duration ? pos / t.duration : 0;
    $("bar").style.width = (frac * 100).toFixed(2) + "%";
    $("now").textContent = clock(pos);
    // the arm creeps inwards as the track plays
    $("arm").style.transform = t ? "rotate(" + (12 + 14 * frac).toFixed(2) + "deg)" : "";
  }
  (function loop() { tick(); requestAnimationFrame(loop); })();

  // ---- controls --------------------------------------------------------------

  function wire() {
    $("prev").onclick = function () { player.previousTrack(); };
    $("next").onclick = function () { player.nextTrack(); };
    $("play").onclick = function () { player.togglePlay(); };
    $("seek").onclick = function (e) {
      var t = st.track; if (!t) return;
      var r = $("seek").getBoundingClientRect();
      player.seek(Math.round(Math.min(Math.max((e.clientX - r.left) / r.width, 0), 1) * t.duration));
    };
    $("vol").value = Math.round(savedVolume() * 100);
    $("vol").oninput = function () {
      var v = $("vol").value / 100;
      localStorage.setItem(K.volume, v);
      if (player) player.setVolume(v);
    };
    $("signout").onclick = function () { if (player) player.disconnect(); localStorage.removeItem(K.tokens); location.reload(); };
    // Browsers only let a page make sound after a click on it.
    document.addEventListener("pointerdown", function () { if (player && player.activateElement) player.activateElement(); }, { once: true });
    document.addEventListener("keydown", function (e) {
      if (/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || !player) return;
      if (e.code === "Space") { e.preventDefault(); player.togglePlay(); }
      else if (e.code === "ArrowRight") player.nextTrack();
      else if (e.code === "ArrowLeft") player.previousTrack();
    });
  }

  // ---- playlists -------------------------------------------------------------

  var lists = [];
  async function loadPlaylists() {
    var r = await api("GET", "/me/playlists?limit=50");
    var box = $("lists");
    if (r.status === 401 || r.status === 403) { box.textContent = "Spotify did not allow reading your playlists. Sign out and connect again."; return; }
    lists = ((r.json && r.json.items) || []).filter(function (p) { return p && /^[A-Za-z0-9]+$/.test(p.id || ""); });
    box.textContent = "";
    if (!lists.length) { box.textContent = "No playlists found."; return; }
    lists.forEach(function (p) {
      var b = document.createElement("button");
      b.className = "pick"; b.dataset.uri = p.uri;
      var n = document.createElement("strong"); n.textContent = p.name || "Untitled";
      var d = document.createElement("span"); d.className = "muted";
      var count = (p.items || p.tracks || {}).total;
      d.textContent = (count != null ? count + " tracks" : "") + (p.owner && p.owner.display_name ? " · " + p.owner.display_name : "");
      b.append(n, d);
      b.onclick = function () { playContext(p.uri); };
      box.appendChild(b);
    });
    markPlaying();
  }
  function markPlaying() {
    document.querySelectorAll("#lists .pick").forEach(function (b) { b.classList.toggle("on", !!st.context && b.dataset.uri === st.context); });
  }

  // Playing something here means making this the active device first. A device
  // that has only just appeared can answer 404 for a moment, so try a few times.
  async function playContext(uri) {
    if (!deviceId) return;
    say("");
    var r;
    for (var i = 0; i < 6; i++) {
      r = await api("PUT", "/me/player", { device_ids: [deviceId], play: false });
      if (r.status !== 404) break;
      await sleep(600);
    }
    r = await api("PUT", "/me/player/play?device_id=" + encodeURIComponent(deviceId), { context_uri: uri });
    if (r.status >= 300) say(r.status === 403 ? "Spotify only allows this on Premium accounts." : "Spotify said no (" + r.status + ").");
  }

  // ---- start-up --------------------------------------------------------------

  function showSetup() {
    show("setup", true); show("login", false); show("app", false);
    $("redirect").textContent = REDIRECT;
    $("clientid").value = clientId();
  }
  function showLogin() { show("setup", false); show("login", true); show("app", false); }
  function showApp() { show("setup", false); show("login", false); show("app", true); }

  async function main() {
    $("saveid").onclick = function () {
      var id = $("clientid").value.trim();
      if (!/^[0-9a-f]{32}$/i.test(id)) return say("A Client ID is 32 letters and numbers. Copy it again from the Spotify developer dashboard.");
      localStorage.setItem(K.id, id); localStorage.removeItem(K.tokens); say(""); showLogin();
    };
    $("connect").onclick = function () { login().catch(function (e) { say(e.message); }); };
    $("changeid").onclick = showSetup;

    if (location.hostname === "localhost") { say("Open this page as http://127.0.0.1:" + location.port + "/turntable. Spotify does not accept “localhost”."); }
    if (!clientId()) return showSetup();
    if (new URLSearchParams(location.search).has("state")) {
      try { await finishLogin(); } catch (e) { say(e.message); return showLogin(); }
    }
    if (!loadTokens()) return showLogin();

    showApp(); wire(); render();
    try { await startPlayer(); } catch (e) { say(e.message); }
  }
  main();
})();
