/* Basic Jam — synced listening for a few friends (YouTube links + your own audio files).
 *
 * How sync works:
 *  - One row in Supabase (jam_state, id=1) holds the room: queue, current index,
 *    playing flag, and "position at refTime" (refTime = server clock in ms).
 *  - Expected position now = position + (serverNow - refTime) / 1000 while playing.
 *  - Every change is written with an optimistic version check, then pushed live
 *    to every phone via Supabase Realtime. Each phone corrects drift on its own.
 *  - Queue items are either { type: 'youtube', videoId } or { type: 'file', url, path }.
 *    YouTube items play in the YouTube embed, files in an <audio> element.
 */
(() => {
  'use strict';

  const CFG = window.JAM_CONFIG || {};
  const BUCKET = 'songs';
  const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
  const DRIFT_TOLERANCE = 0.6;   // seconds before we re-seek to stay in sync
  const SEEK_GRACE_MS = 2000;    // ignore drift right after a seek / load
  const EMPTY_STATE = { queue: [], currentIndex: -1, playing: false, position: 0, refTime: 0 };

  const $ = (sel) => document.querySelector(sel);

  // ---------- small helpers ----------
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* private mode */ } },
  };
  const rid = () => (window.crypto && crypto.randomUUID)
    ? crypto.randomUUID()
    : Math.random().toString(36).slice(2) + Date.now().toString(36);
  const clone = (o) => JSON.parse(JSON.stringify(o));
  const fmt = (s) => {
    s = Math.max(0, Math.floor(s || 0));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    const mm = h ? String(m).padStart(2, '0') : String(m);
    return (h ? h + ':' : '') + mm + ':' + String(sec).padStart(2, '0');
  };
  const decodeEntities = (str) =>
    new DOMParser().parseFromString(str || '', 'text/html').documentElement.textContent;
  const titleFromName = (name) =>
    name.replace(/\.[a-z0-9]{2,5}$/i, '').replace(/[_]+/g, ' ').trim() || name;
  const titleFromPath = (path) => titleFromName(path.replace(/^\d+-[a-z0-9]{4}-/i, ''));

  let toastTimer;
  function toast(msg, ms = 4000) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), ms);
  }

  function el(tag, props = {}, children = []) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === 'class') e.className = v;
      else if (k === 'text') e.textContent = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v);
    }
    for (const c of children) if (c) e.appendChild(c);
    return e;
  }

  // ---------- app state ----------
  let clientId = store.get('bj_client');
  if (!clientId) { clientId = rid(); store.set('bj_client', clientId); }
  let nickname = store.get('bj_name') || '';

  let sb = null, channel = null;
  let state = clone(EMPTY_STATE);
  let version = -1;
  let clockOffset = 0;            // serverMs - localMs
  let loadedItemId = null;
  let lastSeekAt = 0;
  let playAttemptAt = 0;
  let userSeeking = false;
  let joined = false;
  let advancing = false;
  let localHold = false;          // this phone was paused locally (e.g. AirPods taken out)
  let ignoreLocalPauseUntil = 0;  // pauses we caused ourselves shouldn't count as local holds

  const serverNow = () => Date.now() + clockOffset;
  const ourAction = () => { ignoreLocalPauseUntil = Date.now() + 1500; };

  function expectedPos(s = state) {
    if (!s || s.currentIndex < 0) return 0;
    if (!s.playing) return s.position || 0;
    return (s.position || 0) + Math.max(0, serverNow() - (s.refTime || 0)) / 1000;
  }

  function normalize(s) {
    const n = Object.assign(clone(EMPTY_STATE), s || {});
    if (!Array.isArray(n.queue)) n.queue = [];
    n.queue.forEach((q) => { if (!q.type) q.type = 'youtube'; });
    if (n.currentIndex >= n.queue.length) n.currentIndex = n.queue.length ? 0 : -1;
    return n;
  }

  const currentItem = () => state.queue[state.currentIndex] || null;

  // ---------- players ----------
  // Both players expose the same small interface so the sync logic doesn't care which one is used.

  const yt = {
    p: null,
    ready: false,
    canSeekWhilePaused: false, // seeking a cued YouTube video starts playback
    load(item, t, play) {
      if (play) this.p.loadVideoById({ videoId: item.videoId, startSeconds: t });
      else this.p.cueVideoById({ videoId: item.videoId, startSeconds: t });
    },
    play() { this.p.playVideo(); },
    pause() { this.p.pauseVideo(); },
    stop() { if (this.ready) this.p.stopVideo(); },
    seek(t) { this.p.seekTo(t, true); },
    time() { return this.p.getCurrentTime() || 0; },
    duration() { return (this.ready && this.p.getDuration()) || 0; },
    status() {
      const PS = YT.PlayerState;
      switch (this.p.getPlayerState()) {
        case PS.PLAYING: return 'playing';
        case PS.BUFFERING: return 'buffering';
        case PS.PAUSED: return 'paused';
        case PS.ENDED: return 'ended';
        case PS.CUED: return 'cued';
        default: return 'unstarted';
      }
    },
  };

  // 0.1 s of silence, used to "unlock" audio on iPhone during the join tap.
  const SILENT_WAV = (() => {
    const n = 800, buf = new ArrayBuffer(44 + n), v = new DataView(buf);
    const w = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
    w(0, 'RIFF'); v.setUint32(4, 36 + n, true); w(8, 'WAVE'); w(12, 'fmt ');
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, 8000, true); v.setUint32(28, 8000, true); v.setUint16(32, 1, true);
    v.setUint16(34, 8, true); w(36, 'data'); v.setUint32(40, n, true);
    for (let i = 0; i < n; i++) v.setUint8(44 + i, 128);
    return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
  })();

  const au = {
    el: new Audio(),
    ready: true,
    canSeekWhilePaused: true,
    hasMedia: false,
    pendingSeek: null,
    init() {
      const a = this.el;
      a.preload = 'auto';
      a.setAttribute('playsinline', '');
      a.addEventListener('loadedmetadata', () => {
        if (this.pendingSeek != null) { a.currentTime = this.pendingSeek; this.pendingSeek = null; }
      });
      a.addEventListener('playing', () => { $('#tap-banner').hidden = true; renderPlayButton(); });
      a.addEventListener('pause', () => {
        renderPlayButton();
        if (!this.hasMedia || a.ended || Date.now() < ignoreLocalPauseUntil) return;
        const item = currentItem();
        if (state.playing && item && item.type === 'file') localHold = true; // paused by OS / headphones / lock screen
      });
      a.addEventListener('ended', () => {
        if (state.playing && loadedItemId) actions.advanceFrom(loadedItemId);
      });
      a.addEventListener('error', () => {
        if (!this.hasMedia) return;
        const item = currentItem();
        toast('Fichier illisible, on passe au suivant');
        if (item && item.type === 'file') setTimeout(() => actions.advanceFrom(item.id), 1200);
      });
    },
    unlock() {
      const a = this.el;
      if (this.hasMedia) return;
      a.src = SILENT_WAV;
      a.play().then(() => { if (!this.hasMedia) a.pause(); }).catch(() => {});
    },
    load(item, t, play) {
      ourAction();
      this.hasMedia = true;
      this.pendingSeek = t > 0.5 ? t : null;
      this.el.src = item.url;
      this.el.load();
      if (play) this.play();
    },
    play() {
      const pr = this.el.play();
      if (pr && pr.catch) pr.catch((e) => { if (e && e.name === 'NotAllowedError') showTapBanner(); });
    },
    pause() { ourAction(); this.el.pause(); },
    stop() {
      if (!this.hasMedia) return;
      ourAction();
      this.el.pause();
      this.hasMedia = false;
      this.el.removeAttribute('src');
      this.el.load();
    },
    seek(t) {
      if (this.el.readyState < 1) { this.pendingSeek = t; return; }
      this.el.currentTime = t;
    },
    time() { return this.pendingSeek != null ? this.pendingSeek : (this.el.currentTime || 0); },
    duration() { return (this.hasMedia && isFinite(this.el.duration)) ? this.el.duration : 0; },
    status() {
      const a = this.el;
      if (!this.hasMedia) return 'unstarted';
      if (a.ended) return 'ended';
      if (a.paused) return 'paused';
      if (a.readyState < 3 || a.seeking) return 'buffering';
      return 'playing';
    },
  };
  au.init();

  const playerFor = (item) => (item && item.type === 'file' ? au : yt);
  const activePlayer = () => playerFor(currentItem());
  const localDuration = () => {
    const item = currentItem();
    const p = playerFor(item);
    return (item && p.ready && loadedItemId === item.id) ? p.duration() : 0;
  };

  // ---------- Supabase ----------
  async function syncClock() {
    let best = null;
    for (let i = 0; i < 4; i++) {
      const t0 = Date.now();
      const { data, error } = await sb.rpc('server_now_ms');
      const t1 = Date.now();
      if (error) { console.warn('clock', error); continue; }
      const rtt = t1 - t0;
      const off = Number(data) - (t0 + rtt / 2);
      if (!best || rtt < best.rtt) best = { rtt, off };
    }
    if (best) clockOffset = best.off;
  }

  async function fetchState() {
    const { data, error } = await sb.from('jam_state').select('version,state').eq('id', 1).single();
    if (error) { console.error(error); toast('Impossible de charger la salle : ' + (error.message || error.code), 8000); return; }
    receive(data.version, data.state, true);
  }

  function receive(v, s, forceAccept = false) {
    if (forceAccept ? v < version : v <= version) return; // ignore stale updates
    version = v;
    state = normalize(s);
    render();
    reconcile();
  }

  // Apply a change to the room. fn edits a draft; return false to cancel.
  async function mutate(fn) {
    for (let attempt = 0; attempt < 6; attempt++) {
      const draft = clone(state);
      if (fn(draft) === false) return false;
      const { data, error } = await sb.from('jam_state')
        .update({ state: draft, version: version + 1, updated_at: new Date().toISOString() })
        .eq('id', 1).eq('version', version)
        .select('version,state');
      if (error) { console.error(error); toast('Erreur : ' + (error.message || error.code || 'réseau'), 8000); return false; }
      if (data && data.length) { receive(data[0].version, data[0].state); return true; }
      await fetchState(); // someone else changed it first: retry on fresh state
    }
    toast('Trop de changements simultanés, réessaie');
    return false;
  }

  function setPos(d, pos, playing = d.playing) {
    const dur = localDuration(); // duration of the song loaded on this phone
    if (dur && pos > dur - 0.5) pos = Math.max(0, dur - 0.5);
    d.position = Math.max(0, pos);
    d.refTime = serverNow();
    d.playing = playing;
  }

  // ---------- room actions ----------
  const actions = {
    add(item) {
      return mutate((d) => {
        d.queue.push(item);
        if (d.currentIndex < 0) { d.currentIndex = d.queue.length - 1; setPos(d, 0, true); }
      });
    },
    togglePlay() {
      return mutate((d) => {
        if (d.currentIndex < 0) return false;
        setPos(d, expectedPos(d), !d.playing);
      });
    },
    seekTo(t) {
      return mutate((d) => { if (d.currentIndex < 0) return false; setPos(d, t); });
    },
    seekBy(dt) {
      return mutate((d) => { if (d.currentIndex < 0) return false; setPos(d, expectedPos(d) + dt); });
    },
    next() {
      return mutate((d) => {
        if (!d.queue.length) return false;
        d.currentIndex = (d.currentIndex + 1) % d.queue.length;
        setPos(d, 0, true);
      });
    },
    prev() {
      return mutate((d) => {
        if (!d.queue.length) return false;
        if (expectedPos(d) > 3) { setPos(d, 0); return; } // restart current song first
        d.currentIndex = (d.currentIndex - 1 + d.queue.length) % d.queue.length;
        setPos(d, 0, true);
      });
    },
    playAt(id) {
      return mutate((d) => {
        const i = d.queue.findIndex((q) => q.id === id);
        if (i < 0) return false;
        d.currentIndex = i;
        setPos(d, 0, true);
      });
    },
    remove(id) {
      return mutate((d) => {
        const i = d.queue.findIndex((q) => q.id === id);
        if (i < 0) return false;
        d.queue.splice(i, 1);
        if (!d.queue.length) { d.currentIndex = -1; d.playing = false; d.position = 0; d.refTime = serverNow(); return; }
        if (i < d.currentIndex) d.currentIndex--;
        else if (i === d.currentIndex) {
          d.currentIndex = d.currentIndex % d.queue.length;
          d.position = 0; d.refTime = serverNow();
        }
      });
    },
    move(id, dir) {
      return mutate((d) => {
        const i = d.queue.findIndex((q) => q.id === id);
        const j = i + dir;
        if (i < 0 || j < 0 || j >= d.queue.length) return false;
        [d.queue[i], d.queue[j]] = [d.queue[j], d.queue[i]];
        if (d.currentIndex === i) d.currentIndex = j;
        else if (d.currentIndex === j) d.currentIndex = i;
      });
    },
    // Called when a song ends; only advances if nobody else already did.
    advanceFrom(itemId) {
      if (advancing) return;
      advancing = true;
      mutate((d) => {
        const cur = d.queue[d.currentIndex];
        if (!cur || cur.id !== itemId) return false;
        d.currentIndex = (d.currentIndex + 1) % d.queue.length; // loops the queue
        d.position = 0; d.refTime = serverNow(); d.playing = true;
      }).finally(() => { advancing = false; });
    },
  };

  // ---------- YouTube embed ----------
  function loadYouTubeApi() {
    const s = document.createElement('script');
    s.src = 'https://www.youtube.com/iframe_api';
    document.head.appendChild(s);
  }

  function markReadyToJoin() {
    const btn = $('#join-btn');
    btn.disabled = false;
    btn.textContent = 'Rejoindre la session';
  }

  window.onYouTubeIframeAPIReady = () => {
    yt.p = new YT.Player('player', {
      width: '100%',
      height: '100%',
      playerVars: {
        playsinline: 1, controls: 0, disablekb: 1, rel: 0, modestbranding: 1, fs: 0,
        origin: location.origin,
      },
      events: {
        onReady: () => { yt.ready = true; markReadyToJoin(); reconcile(); },
        onStateChange: onYtState,
        onError: onYtError,
      },
    });
  };

  function onYtState(e) {
    const PS = YT.PlayerState;
    const item = currentItem();
    const isYt = item && item.type === 'youtube';
    if (e.data === PS.PLAYING) $('#tap-banner').hidden = true;
    if (e.data === PS.PAUSED && isYt && state.playing && document.visibilityState === 'visible' &&
        Date.now() > ignoreLocalPauseUntil && Date.now() - lastSeekAt > SEEK_GRACE_MS) {
      localHold = true; // e.g. AirPods taken out: don't blast music through the speaker
    }
    if (e.data === PS.ENDED && isYt && state.playing && loadedItemId) actions.advanceFrom(loadedItemId);
    renderPlayButton();
  }

  function onYtError(e) {
    const item = currentItem();
    if (!item || item.type !== 'youtube') return;
    toast((e.data === 101 || e.data === 150)
      ? 'Cette vidéo ne peut pas être lue ici, on passe à la suivante'
      : 'Vidéo indisponible, on passe à la suivante');
    setTimeout(() => actions.advanceFrom(item.id), 1200);
  }

  // ---------- sync loop ----------
  function showTapBanner(text) {
    const b = $('#tap-banner');
    b.textContent = text || '▶ Touche ici pour lancer le son';
    b.hidden = false;
  }

  // Bring the local player in line with the shared room state.
  function reconcile() {
    if (!joined) return;
    const item = currentItem();

    if (!item) {
      yt.stop(); au.stop();
      loadedItemId = null;
      $('#tap-banner').hidden = true;
      document.body.classList.remove('file-mode');
      return;
    }

    const p = playerFor(item);
    if (!p.ready) return;
    const exp = expectedPos();

    if (item.id !== loadedItemId) {
      (p === au ? yt : au).stop();
      document.body.classList.toggle('file-mode', item.type === 'file');
      loadedItemId = item.id;
      lastSeekAt = Date.now();
      ourAction();
      if (state.playing && !localHold) playAttemptAt = Date.now();
      p.load(item, exp, state.playing && !localHold);
      updateMediaSession();
      return;
    }

    const st = p.status();
    const cur = p.time();
    const inGrace = Date.now() - lastSeekAt < SEEK_GRACE_MS;

    if (state.playing) {
      if (st === 'ended') return;
      const dur = p.duration();
      if (dur && exp > dur + 2) { actions.advanceFrom(item.id); return; }

      if (localHold) {
        showTapBanner('▶ En pause sur ce téléphone — touche pour reprendre');
        return;
      }

      if (st !== 'playing' && st !== 'buffering') {
        if (!playAttemptAt) playAttemptAt = Date.now();
        if (Date.now() - playAttemptAt > 2500) showTapBanner(); // autoplay blocked (common on iPhone)
        if (Math.abs(cur - exp) > DRIFT_TOLERANCE) { p.seek(exp); lastSeekAt = Date.now(); }
        ourAction();
        p.play();
        return;
      }
      playAttemptAt = 0;
      if (st === 'playing' && !inGrace && Math.abs(cur - exp) > DRIFT_TOLERANCE) {
        p.seek(exp);
        lastSeekAt = Date.now();
      }
    } else {
      playAttemptAt = 0;
      localHold = false;
      $('#tap-banner').hidden = true;
      if (st === 'playing' || st === 'buffering') { ourAction(); p.pause(); }
      const seekable = p.canSeekWhilePaused || st === 'paused';
      if (seekable && Math.abs(cur - exp) > 0.5) { p.seek(exp); lastSeekAt = Date.now(); }
    }
  }

  // Local tap: resume this phone after a local hold or a blocked autoplay.
  function resumeHere() {
    localHold = false;
    const item = currentItem();
    if (!item) return;
    const p = playerFor(item);
    if (!p.ready) return;
    $('#tap-banner').hidden = true;
    if (loadedItemId !== item.id) { reconcile(); return; }
    ourAction();
    p.seek(expectedPos());
    p.play();
    lastSeekAt = Date.now();
  }

  // ---------- lock screen / headphone controls (audio files) ----------
  function updateMediaSession() {
    if (!('mediaSession' in navigator)) return;
    const item = currentItem();
    try {
      navigator.mediaSession.metadata = item
        ? new MediaMetadata({ title: item.title, artist: 'Basic Jam · ' + (item.addedBy || '') })
        : null;
    } catch (e) { /* unsupported */ }
  }

  function setupMediaSession() {
    if (!('mediaSession' in navigator)) return;
    const h = (name, fn) => { try { navigator.mediaSession.setActionHandler(name, fn); } catch (e) { /* unsupported */ } };
    // Play/pause from the lock screen or headphones only affects THIS phone,
    // so taking AirPods out doesn't pause everyone.
    h('play', () => resumeHere());
    h('pause', () => { localHold = true; ourAction(); activePlayer().pause(); });
    h('nexttrack', () => actions.next());
    h('previoustrack', () => actions.prev());
    h('seekbackward', () => actions.seekBy(-10));
    h('seekforward', () => actions.seekBy(10));
    h('seekto', (d) => { if (d && d.seekTime != null) actions.seekTo(d.seekTime); });
  }

  // ---------- rendering ----------
  function renderPlayButton() {
    $('#btn-play').textContent = state.playing && state.currentIndex >= 0 ? '⏸' : '▶';
  }

  function render() {
    const item = currentItem();
    $('#now-title').textContent = item ? item.title : 'Rien en cours';
    $('#now-by').textContent = item
      ? (item.type === 'file' ? '🎵 Fichier · ' : '▶ YouTube · ') + 'ajouté par ' + (item.addedBy || '?')
      : '';
    $('#player-empty').classList.toggle('hidden', !!item);
    $('#file-art-title').textContent = item && item.type === 'file' ? item.title : '';
    renderPlayButton();
    renderQueue();
    updateMediaSession();
  }

  function renderQueue() {
    const ul = $('#queue');
    ul.replaceChildren();
    if (!state.queue.length) {
      ul.appendChild(el('li', { class: 'empty', text: 'La file est vide.' }));
      return;
    }
    state.queue.forEach((q, i) => {
      const isCur = i === state.currentIndex;
      ul.appendChild(el('li', { class: isCur ? 'current' : '' }, [
        el('span', { class: 'idx', text: isCur ? '♪' : String(i + 1) }),
        el('div', { class: 'meta', onclick: () => actions.playAt(q.id) }, [
          el('div', { class: 'title', text: q.title }),
          el('div', { class: 'sub', text: (q.type === 'file' ? '🎵 ' : '▶ ') + (q.addedBy || '') }),
        ]),
        el('div', { class: 'actions' }, [
          el('button', { text: '↑', 'aria-label': 'Monter', onclick: () => actions.move(q.id, -1) }),
          el('button', { text: '↓', 'aria-label': 'Descendre', onclick: () => actions.move(q.id, 1) }),
          el('button', { class: 'del', text: '✕', 'aria-label': 'Retirer', onclick: () => actions.remove(q.id) }),
        ]),
      ]));
    });
  }

  function renderPeople() {
    const box = $('#people');
    box.replaceChildren();
    const ps = channel ? channel.presenceState() : {};
    const people = Object.entries(ps).map(([key, metas]) => ({ key, name: (metas[0] && metas[0].name) || '?' }));
    people.sort((a, b) => a.name.localeCompare(b.name));
    $('#people-count').textContent = people.length ? '(' + people.length + ')' : '';
    if (!people.length) { box.appendChild(el('span', { class: 'empty', text: 'Personne pour l’instant.' })); return; }
    for (const p of people) {
      box.appendChild(el('span', { class: 'person' + (p.key === clientId ? ' me' : ''), text: p.name }));
    }
  }

  function tick() {
    const item = currentItem();
    const dur = item ? localDuration() : 0;
    const pos = item ? expectedPos() : 0;
    const seek = $('#seek');
    seek.max = String(dur || 0);
    if (!userSeeking) {
      seek.value = String(Math.min(pos, dur || pos));
      $('#t-cur').textContent = fmt(pos);
    }
    $('#t-dur').textContent = fmt(dur);
    if (item && item.type === 'file' && dur && 'mediaSession' in navigator && navigator.mediaSession.setPositionState) {
      try { navigator.mediaSession.setPositionState({ duration: dur, position: Math.min(pos, dur), playbackRate: 1 }); } catch (e) { /* ignore */ }
    }
  }

  // ---------- adding YouTube songs ----------
  function parseVideoId(text) {
    const s = text.trim();
    if (/^[\w-]{11}$/.test(s)) return s;
    let url;
    try { url = new URL(s.startsWith('http') ? s : 'https://' + s); } catch (e) { return null; }
    const host = url.hostname.replace(/^www\.|^m\.|^music\./, '');
    if (host === 'youtu.be') return url.pathname.slice(1, 12) || null;
    if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
      if (url.searchParams.get('v')) return url.searchParams.get('v').slice(0, 11);
      const m = url.pathname.match(/^\/(?:shorts|embed|live|v)\/([\w-]{11})/);
      if (m) return m[1];
    }
    return null;
  }

  async function fetchTitle(videoId) {
    try {
      if (CFG.YOUTUBE_API_KEY) {
        const r = await fetch('https://www.googleapis.com/youtube/v3/videos?part=snippet&id=' +
          encodeURIComponent(videoId) + '&key=' + encodeURIComponent(CFG.YOUTUBE_API_KEY));
        const j = await r.json();
        if (j.items && j.items[0]) return decodeEntities(j.items[0].snippet.title);
      }
      const r = await fetch('https://noembed.com/embed?url=' +
        encodeURIComponent('https://www.youtube.com/watch?v=' + videoId));
      const j = await r.json();
      if (j.title) return j.title;
    } catch (e) { console.warn('title', e); }
    return 'Vidéo ' + videoId;
  }

  async function addVideo(videoId, title) {
    const ok = await actions.add({
      id: rid(),
      type: 'youtube',
      videoId,
      title: title || await fetchTitle(videoId),
      addedBy: nickname || '?',
    });
    if (ok) toast('Ajouté à la file');
  }

  async function search(q) {
    const ul = $('#results');
    ul.replaceChildren(el('li', { class: 'empty', text: 'Recherche…' }));
    try {
      const r = await fetch('https://www.googleapis.com/youtube/v3/search?part=snippet&type=video' +
        '&videoEmbeddable=true&maxResults=8&q=' + encodeURIComponent(q) +
        '&key=' + encodeURIComponent(CFG.YOUTUBE_API_KEY));
      const j = await r.json();
      if (j.error) throw new Error(j.error.message);
      ul.replaceChildren();
      if (!j.items || !j.items.length) { ul.appendChild(el('li', { class: 'empty', text: 'Aucun résultat.' })); return; }
      for (const it of j.items) {
        const vid = it.id.videoId;
        const title = decodeEntities(it.snippet.title);
        const thumb = it.snippet.thumbnails && (it.snippet.thumbnails.default || it.snippet.thumbnails.medium);
        const add = async () => { ul.replaceChildren(); $('#add-input').value = ''; await addVideo(vid, title); };
        ul.appendChild(el('li', {}, [
          thumb ? el('img', { class: 'thumb', src: thumb.url, alt: '' }) : null,
          el('div', { class: 'meta', onclick: add }, [
            el('div', { class: 'title', text: title }),
            el('div', { class: 'sub', text: decodeEntities(it.snippet.channelTitle) }),
          ]),
          el('button', { class: 'add-btn', text: '+', 'aria-label': 'Ajouter', onclick: add }),
        ]));
      }
    } catch (e) {
      console.error(e);
      ul.replaceChildren(el('li', { class: 'empty', text: 'Recherche indisponible (quota ou clé API).' }));
    }
  }

  async function onAddSubmit(ev) {
    ev.preventDefault();
    const input = $('#add-input');
    const text = input.value.trim();
    if (!text) return;
    const vid = parseVideoId(text);
    if (vid) {
      input.value = '';
      $('#results').replaceChildren();
      await addVideo(vid);
    } else if (CFG.YOUTUBE_API_KEY) {
      input.blur();
      search(text);
    } else {
      toast('Colle un lien YouTube (recherche non configurée)');
    }
  }

  // ---------- audio files: upload + shared library ----------
  const publicUrl = (path) => sb.storage.from(BUCKET).getPublicUrl(path).data.publicUrl;

  function addFileToQueue(path, title) {
    return actions.add({ id: rid(), type: 'file', path, url: publicUrl(path), title, addedBy: nickname || '?' });
  }

  async function uploadFiles(fileList) {
    const files = [...fileList];
    let done = 0;
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      if (f.size > MAX_UPLOAD_BYTES) { toast(f.name + ' : trop gros (max 25 Mo)'); continue; }
      toast('Envoi ' + (i + 1) + '/' + files.length + ' : ' + f.name, 60000);
      const clean = f.name.normalize('NFD').replace(/[̀-ͯ]/g, '')
        .replace(/[^\w.\-]+/g, '_').slice(-80);
      const path = Date.now() + '-' + Math.random().toString(36).slice(2, 6) + '-' + clean;
      const { error } = await sb.storage.from(BUCKET).upload(path, f, {
        contentType: f.type || 'audio/mpeg',
        cacheControl: '31536000', // phones keep the file in cache: replays don't use data
        upsert: false,
      });
      if (error) { console.error(error); toast('Échec de l’envoi : ' + error.message, 8000); continue; }
      await addFileToQueue(path, titleFromName(f.name));
      done++;
    }
    if (done) toast(done + (done > 1 ? ' fichiers ajoutés' : ' fichier ajouté'));
    loadLibrary();
  }

  async function loadLibrary() {
    const ul = $('#library');
    const { data, error } = await sb.storage.from(BUCKET).list('', {
      limit: 500, sortBy: { column: 'created_at', order: 'desc' },
    });
    ul.replaceChildren();
    if (error) { ul.appendChild(el('li', { class: 'empty', text: 'Bibliothèque indisponible : ' + error.message })); return; }
    const files = (data || []).filter((f) => f.name && !f.name.startsWith('.') && f.id);
    $('#library-count').textContent = files.length ? '(' + files.length + ')' : '';
    if (!files.length) { ul.appendChild(el('li', { class: 'empty', text: 'Aucun fichier importé.' })); return; }
    for (const f of files) {
      const title = titleFromPath(f.name);
      const add = async () => { if (await addFileToQueue(f.name, title)) toast('Ajouté à la file'); };
      ul.appendChild(el('li', {}, [
        el('span', { class: 'idx', text: '🎵' }),
        el('div', { class: 'meta', onclick: add }, [el('div', { class: 'title', text: title })]),
        el('div', { class: 'actions' }, [
          el('button', { class: 'add-btn', text: '+', 'aria-label': 'Ajouter à la file', onclick: add }),
          el('button', {
            class: 'del', text: '🗑', 'aria-label': 'Supprimer le fichier',
            onclick: async () => {
              if (!confirm('Supprimer « ' + title + ' » pour tout le monde ?')) return;
              const { error: e } = await sb.storage.from(BUCKET).remove([f.name]);
              if (e) toast('Suppression impossible : ' + e.message); else loadLibrary();
            },
          }),
        ]),
      ]));
    }
  }

  // ---------- presence, wake lock, join ----------
  async function keepAwake() {
    try {
      if ('wakeLock' in navigator && document.visibilityState === 'visible') {
        await navigator.wakeLock.request('screen');
      }
    } catch (e) { /* not supported or refused */ }
  }

  function updateMeChip() {
    $('#me-chip').textContent = nickname ? '👤 ' + nickname : '👤';
  }

  function join() {
    const name = $('#join-name').value.trim().slice(0, 20);
    if (!name) { $('#join-name').focus(); toast('Entre ton prénom'); return; }
    nickname = name;
    store.set('bj_name', name);
    updateMeChip();
    joined = true;
    $('#join').classList.add('hidden');
    if (channel) channel.track({ name: nickname });
    au.unlock();   // lets iPhone play audio files later without another tap
    keepAwake();
    reconcile();   // runs inside the tap, which lets the browser start audio
  }

  function wireUi() {
    $('#join-name').value = nickname;
    $('#join-btn').addEventListener('click', join);
    $('#join-name').addEventListener('keydown', (e) => { if (e.key === 'Enter') join(); });

    $('#btn-play').addEventListener('click', () => {
      // Unlock audio on this tap too, then update everyone.
      localHold = false;
      const item = currentItem();
      if (item && !state.playing && loadedItemId === item.id && playerFor(item).ready) { ourAction(); playerFor(item).play(); }
      actions.togglePlay();
    });
    $('#btn-next').addEventListener('click', () => { localHold = false; actions.next(); });
    $('#btn-prev').addEventListener('click', () => { localHold = false; actions.prev(); });
    $('#btn-back10').addEventListener('click', () => actions.seekBy(-10));
    $('#btn-fwd10').addEventListener('click', () => actions.seekBy(10));
    $('#tap-banner').addEventListener('click', resumeHere);

    const seek = $('#seek');
    seek.addEventListener('input', () => { userSeeking = true; $('#t-cur').textContent = fmt(Number(seek.value)); });
    seek.addEventListener('change', () => { userSeeking = false; actions.seekTo(Number(seek.value)); });

    $('#add-form').addEventListener('submit', onAddSubmit);
    if (!CFG.YOUTUBE_API_KEY) $('#add-input').placeholder = 'Colle un lien YouTube';

    $('#upload-btn').addEventListener('click', () => $('#file-input').click());
    $('#file-input').addEventListener('change', (e) => {
      if (e.target.files && e.target.files.length) uploadFiles(e.target.files);
      e.target.value = '';
    });
    $('#library-refresh').addEventListener('click', loadLibrary);

    $('#me-chip').addEventListener('click', () => {
      const n = (prompt('Ton prénom', nickname) || '').trim().slice(0, 20);
      if (!n) return;
      nickname = n;
      store.set('bj_name', n);
      updateMeChip();
      if (channel && joined) channel.track({ name: nickname });
    });

    const audioBtn = $('#audio-toggle');
    const setAudio = (on) => {
      document.body.classList.toggle('audio-mode', on);
      audioBtn.classList.toggle('on', on);
      store.set('bj_audio', on ? '1' : '0');
    };
    setAudio(store.get('bj_audio') === '1');
    audioBtn.addEventListener('click', () => setAudio(!document.body.classList.contains('audio-mode')));

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && joined) {
        keepAwake();
        if (sb) fetchState(); // catch up after the phone was asleep
      }
    });
    setupMediaSession();
    updateMeChip();
  }

  // ---------- start ----------
  async function start() {
    wireUi();
    renderQueue();
    renderPeople();

    if (!CFG.SUPABASE_URL || !CFG.SUPABASE_ANON_KEY || !window.supabase) {
      $('#setup-missing').hidden = false;
      $('#join').classList.add('hidden');
      return;
    }

    sb = window.supabase.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY);
    loadYouTubeApi();
    // If YouTube's script is blocked or slow, still allow joining (audio files work without it).
    setTimeout(() => { if (!yt.ready) markReadyToJoin(); }, 8000);
    await syncClock();
    await fetchState();
    loadLibrary();

    channel = sb.channel('basic-jam', { config: { presence: { key: clientId } } });
    channel
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'jam_state', filter: 'id=eq.1' },
        (p) => p.new && receive(p.new.version, p.new.state))
      .on('presence', { event: 'sync' }, renderPeople)
      .subscribe((status) => {
        const on = status === 'SUBSCRIBED';
        $('#conn').classList.toggle('on', on);
        if (on) {
          if (joined) channel.track({ name: nickname });
          fetchState();
        }
      });

    setInterval(tick, 250);
    setInterval(reconcile, 1500);
    setInterval(syncClock, 60000);
  }

  start().catch((e) => { console.error(e); toast('Erreur au démarrage : ' + (e.message || e)); });
})();
