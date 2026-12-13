"use strict";
/* =====================================================================
   YORINEX – WebRTC mesh client (2–4 participants)
   ===================================================================== */

/* ---------- CONFIG: change this ONE line after deploying the backend ---------- */
const SIGNALING_URL = "ws://localhost:8000/ws";   // e.g. "wss://yorinex-signal.onrender.com/ws"

const ICE_SERVERS = [{ urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] }];
const AUDIO_CONSTRAINTS = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
const AUDIO_MAX_BITRATE = 40_000;                  // bps – audio always gets priority
const VIDEO_BITRATE = { 1: 1_500_000, 2: 800_000, 3: 500_000 };   // by number of remote peers
const QUALITY_FACTOR = { good: 1, fair: 0.5, poor: 0.25 };

const $ = (s) => document.querySelector(s);
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2)).slice(0, 8);

/* ---------- App state ---------- */
const S = {
  id: uid(), name: "", room: "", mode: "video",
  ws: null, retry: 0, leaving: false, wasDown: false, pingTimer: null, lastPong: 0,
  audioTrack: null, camTrack: null, screenTrack: null, micOn: true,
  preview: new MediaStream(),
  peers: new Map(),                 // id -> peer object (see createPeer)
  quality: "good", upCount: 0,
  meters: new Map(), ac: null, timers: [], startedAt: 0,
};

/* =====================================================================
   UI helpers
   ===================================================================== */
function toast(msg, type = "", ms = 4000) {
  const el = document.createElement("div");
  el.className = "toast " + type; el.textContent = msg;
  $("#toasts").append(el); setTimeout(() => el.remove(), ms);
}
const show = (id) => { document.querySelectorAll(".screen").forEach((s) => s.classList.add("hidden")); $(id).classList.remove("hidden"); };
const hue = (str) => `hsl(${[...str].reduce((a, c) => a + c.charCodeAt(0) * 7, 0) % 360} 70% 72%)`;
const inviteLink = () => location.origin + location.pathname + "#room=" + encodeURIComponent(S.room);
async function copy(text, okMsg) {
  try { await navigator.clipboard.writeText(text); toast(okMsg, "ok", 2000); }
  catch { prompt("Copy this:", text); }
}
const genRoomId = () => {
  const c = "abcdefghjkmnpqrstuvwxyz23456789", r = (n) => Array.from({ length: n }, () => c[Math.floor(Math.random() * c.length)]).join("");
  return `${r(3)}-${r(4)}-${r(3)}`;
};

/* ---------- Tiles ---------- */
function addTile(id, name, local) {
  const t = document.createElement("div");
  t.className = "tile" + (local ? " local" : "") ;
  t.style.setProperty("--hue", hue(name));
  t.innerHTML = `<video autoplay playsinline ${local ? "muted" : ""}></video>
    <div class="avatar"><span></span></div>
    <div class="label"><svg class="mic-badge" viewBox="0 0 24 24"><path d="M4 4l16 16M9 9v2a3 3 0 0 0 5 2M15 10V5a3 3 0 0 0-6 0"/></svg><span></span></div>`;
  t.querySelector(".avatar span").textContent = (name[0] || "?").toUpperCase();
  t.querySelector(".label span").textContent = name + (local ? " (You)" : "");
  $("#grid").append(t);
  updateGrid();
  return { el: t, video: t.querySelector("video") };
}
function updateGrid() { $("#grid").dataset.count = Math.max(1, $("#grid").children.length); }
function setTileState(tile, { video, muted, sharing }) {
  tile.el.classList.toggle("video-on", !!video);
  tile.el.classList.toggle("muted", !!muted);
  tile.el.classList.toggle("sharing", !!sharing);
}
function renderPanel() {
  const rows = [{ name: S.name + " (You)", mic: S.micOn, cam: !!currentVideo() }, ...[...S.peers.values()].map((p) => ({ name: p.name, mic: p.mic, cam: p.cam }))];
  $("#pCount").textContent = `(${rows.length}/4)`;
  $("#plist").replaceChildren(...rows.map((r) => {
    const li = document.createElement("li"), n = document.createElement("span"), s = document.createElement("small");
    n.textContent = r.name; s.textContent = `${r.mic ? "Mic on" : "Muted"} · ${r.cam ? "Camera on" : "Audio"}`;
    li.append(n, s); return li;
  }));
}

/* =====================================================================
   Local media
   ===================================================================== */
const currentVideo = () => S.screenTrack || S.camTrack || null;

/* 720p normally; drop to 480p with 3+ people or on a poor network */
function videoConstraints() {
  const low = S.peers.size >= 2 || S.quality === "poor";
  return { width: { ideal: low ? 640 : 1280 }, height: { ideal: low ? 480 : 720 }, frameRate: { ideal: low ? 20 : 24, max: 30 }, facingMode: "user" };
}

async function acquireAudio() {
  try {
    const s = await navigator.mediaDevices.getUserMedia({ audio: AUDIO_CONSTRAINTS });
    S.audioTrack = s.getAudioTracks()[0];
    addMeter("local", new MediaStream([S.audioTrack]));
  } catch { toast("Microphone unavailable. You can still listen and watch.", "warn", 6000); S.micOn = false; }
}

async function startCamera() {
  try {
    const s = await navigator.mediaDevices.getUserMedia({ video: videoConstraints() });
    S.camTrack = s.getVideoTracks()[0]; S.camTrack.contentHint = "motion";
    return true;
  } catch (e) {
    const why = e.name === "NotFoundError" ? "No camera found." : "Camera blocked or in use.";
    toast(`${why} Continuing in audio-only mode.`, "warn", 6000);
    return false;
  }
}

/* Push the right video track to every peer WITHOUT renegotiation (replaceTrack). */
async function syncOutgoingVideo() {
  const track = currentVideo();
  await Promise.all([...S.peers.values()].map((p) => p.vSender?.replaceTrack(track).catch(() => {})));
  updateLocalTile(); applyBitrates(); broadcastState(); renderPanel(); updateButtons();
}

function updateLocalTile() {
  const v = currentVideo();
  S.preview.getVideoTracks().forEach((t) => S.preview.removeTrack(t));
  if (v) S.preview.addTrack(v);
  S.localTile.video.srcObject = S.preview;
  setTileState(S.localTile, { video: !!v, muted: !S.micOn, sharing: !!S.screenTrack });
}

function updateButtons() {
  const set = (id, cls, label) => { const b = $(id); b.classList.remove("on", "off"); if (cls) b.classList.add(cls); b.setAttribute("aria-label", label); };
  set("#micBtn", S.micOn ? "" : "off", S.micOn ? "Mute microphone" : "Unmute microphone");
  set("#camBtn", S.camTrack ? "" : "off", S.camTrack ? "Turn camera off" : "Turn camera on");
  set("#shareBtn", S.screenTrack ? "on" : "", S.screenTrack ? "Stop sharing" : "Share screen");
}

function toggleMic() {
  if (!S.audioTrack) return toast("No microphone available.", "warn");
  S.micOn = !S.micOn; S.audioTrack.enabled = S.micOn;
  updateLocalTile(); broadcastState(); renderPanel(); updateButtons();
}

/* Switches seamlessly between Audio Call and Video Call mid-call */
async function toggleCamera() {
  if (S.camTrack) { S.camTrack.stop(); S.camTrack = null; }
  else if (!(await startCamera())) return;
  await syncOutgoingVideo();
}

async function toggleShare() {
  if (S.screenTrack) return stopShare();
  if (!navigator.mediaDevices.getDisplayMedia) return toast("Screen sharing isn't supported on this device or browser.", "warn", 5000);
  try {
    const s = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 15, max: 30 } }, audio: false });
    S.screenTrack = s.getVideoTracks()[0]; S.screenTrack.contentHint = "detail";
    S.screenTrack.onended = stopShare;               // browser's own "Stop sharing" button
    await syncOutgoingVideo();
  } catch (e) {
    toast(e.name === "NotAllowedError" ? "Screen share was cancelled or blocked." : "Couldn't start screen sharing.", "warn");
  }
}
async function stopShare() {           // reverts to camera, or audio-only if camera is off
  if (!S.screenTrack) return;
  S.screenTrack.onended = null; S.screenTrack.stop(); S.screenTrack = null;
  await syncOutgoingVideo();
}

/* =====================================================================
   Signaling (WebSocket with auto-reconnect)
   ===================================================================== */
function send(msg) {
  if (S.ws && S.ws.readyState === WebSocket.OPEN) { S.ws.send(JSON.stringify(msg)); return true; }
  return false;
}

function connectWS() {
  const cold = setTimeout(() => toast("Waking up the server… this can take ~30s on the free tier.", "", 8000), 3000);
  const ws = (S.ws = new WebSocket(SIGNALING_URL));
  ws.onopen = () => {
    clearTimeout(cold); S.retry = 0; S.lastPong = Date.now();
    send({ type: "join", room: S.room, id: S.id, name: S.name });
    clearInterval(S.pingTimer);
    S.pingTimer = setInterval(() => {                 // heartbeat doubles as keep-alive
      if (Date.now() - S.lastPong > 45000) return ws.close();
      send({ type: "ping" });
    }, 15000);
    if (S.wasDown) { toast("Reconnected.", "ok", 2500); S.wasDown = false; }
  };
  ws.onmessage = (e) => onSignal(JSON.parse(e.data));
  ws.onerror = () => ws.close();
  ws.onclose = () => {
    clearTimeout(cold); clearInterval(S.pingTimer);
    if (S.leaving) return;
    if (!S.wasDown) toast("Connection lost. Reconnecting…", "warn");
    S.wasDown = true;
    setTimeout(connectWS, Math.min(1000 * 2 ** S.retry++, 10000));   // 1s,2s,4s… max 10s
  };
}

async function onSignal(m) {
  switch (m.type) {
    case "pong": S.lastPong = Date.now(); break;
    case "full": toast("This room is full (max 4 people).", "err", 6000); leave(true); break;
    case "joined":
      if (!m.resumed) closeAllPeers();                          // fresh session → rebuild everything
      for (const id of [...S.peers.keys()]) if (!m.peers.some((p) => p.id === id)) removePeer(id);
      for (const info of m.peers) if (!S.peers.has(info.id)) {  // we are the offerer for peers we find
        const p = createPeer(info.id, info.name, true); await sendOffer(p, false);
      }
      break;
    case "peer-joined": toast(`${m.name} joined`, "", 2500); break;   // they will send us an offer
    case "peer-left": { const p = S.peers.get(m.id); if (p) toast(`${p.name} left`, "", 2500); removePeer(m.id); break; }
    case "offer": await handleOffer(m); break;
    case "answer": {
      const p = S.peers.get(m.from); if (!p) break;
      await p.pc.setRemoteDescription(m.sdp).catch(() => {}); flushPending(p); break;
    }
    case "candidate": {
      const p = S.peers.get(m.from); if (!p) break;
      if (p.pc.remoteDescription) p.pc.addIceCandidate(m.candidate).catch(() => {}); else p.pending.push(m.candidate);
      break;
    }
    case "need-restart": { const p = S.peers.get(m.from); if (p?.offerer) sendOffer(p, true); break; }
    case "state": {
      const p = S.peers.get(m.from); if (!p) break;
      Object.assign(p, { mic: m.mic, cam: m.cam, sharing: m.sharing });
      setTileState(p.tile, { video: m.cam, muted: !m.mic, sharing: m.sharing }); renderPanel(); break;
    }
  }
}

const myState = () => ({ type: "state", mic: S.micOn, cam: !!currentVideo(), sharing: !!S.screenTrack });
function broadcastState() { S.peers.forEach((p) => send({ ...myState(), to: p.id })); }

/* =====================================================================
   WebRTC peers
   ===================================================================== */
function createPeer(id, name, offerer) {
  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  const p = { id, name, pc, offerer, pending: [], stream: new MediaStream(), mic: true, cam: false, sharing: false,
              aSender: null, vSender: null, tile: addTile(id, name, false), timer: null, lastLost: 0, lastRecv: 0 };
  p.tile.video.srcObject = p.stream;
  S.peers.set(id, p);

  if (offerer) {   // fixed audio+video transceivers → camera/screen changes never need renegotiation
    p.aSender = pc.addTransceiver("audio", { direction: "sendrecv" }).sender;
    p.vSender = pc.addTransceiver("video", { direction: "sendrecv" }).sender;
    p.aSender.replaceTrack(S.audioTrack); p.vSender.replaceTrack(currentVideo());
  }
  pc.onicecandidate = (e) => e.candidate && send({ type: "candidate", to: id, candidate: e.candidate });
  pc.ontrack = (e) => {
    p.stream.addTrack(e.track);
    if (e.track.kind === "audio") addMeter(id, new MediaStream([e.track]));
    p.tile.video.play().catch(() => {});
  };
  pc.oniceconnectionstatechange = () => {
    const s = pc.iceConnectionState;
    if (s === "connected" || s === "completed") { clearTimeout(p.timer); send({ ...myState(), to: id }); applyBitrates(); }
    else if (s === "disconnected") { clearTimeout(p.timer); p.timer = setTimeout(() => restartIce(p), 2500); }
    else if (s === "failed") restartIce(p);
  };
  renderPanel(); applyBitrates();
  return p;
}

/* Auto ICE-restart; keeps retrying every 8s until the link is back */
function restartIce(p) {
  clearTimeout(p.timer);
  if (!S.peers.has(p.id) || !["disconnected", "failed"].includes(p.pc.iceConnectionState)) return;
  toast(`Reconnecting to ${p.name}…`, "warn", 3000);
  if (p.offerer) sendOffer(p, true); else send({ type: "need-restart", to: p.id });
  p.timer = setTimeout(() => restartIce(p), 8000);
}

async function sendOffer(p, iceRestart) {
  try {
    const offer = await p.pc.createOffer({ iceRestart });
    await p.pc.setLocalDescription(offer);
    send({ type: "offer", to: p.id, name: S.name, sdp: p.pc.localDescription });
  } catch (e) { console.warn("offer failed", e); }
}

async function handleOffer(m) {
  const p = S.peers.get(m.from) || createPeer(m.from, m.name || "Guest", false);
  const pc = p.pc;
  if (pc.signalingState === "have-local-offer") return;        // rare glare: ignore
  await pc.setRemoteDescription(m.sdp); flushPending(p);
  for (const t of pc.getTransceivers()) {
    t.direction = "sendrecv";
    if (t.receiver.track.kind === "audio") p.aSender = t.sender; else p.vSender = t.sender;
  }
  await p.aSender?.replaceTrack(S.audioTrack); await p.vSender?.replaceTrack(currentVideo());
  const answer = await pc.createAnswer(); await pc.setLocalDescription(answer);
  send({ type: "answer", to: m.from, sdp: pc.localDescription });
  applyBitrates();
}
const flushPending = (p) => { p.pending.splice(0).forEach((c) => p.pc.addIceCandidate(c).catch(() => {})); };

function removePeer(id) {
  const p = S.peers.get(id); if (!p) return;
  clearTimeout(p.timer); p.pc.close(); p.tile.el.remove(); S.meters.delete(id);
  S.peers.delete(id); updateGrid(); renderPanel(); applyBitrates();
}
const closeAllPeers = () => [...S.peers.keys()].forEach(removePeer);

/* =====================================================================
   Low-bandwidth optimisation + network quality
   ===================================================================== */
async function applyBitrates() {
  const n = Math.min(Math.max(S.peers.size, 1), 3);
  const factor = QUALITY_FACTOR[S.quality] * (S.screenTrack ? 1.3 : 1);
  for (const p of S.peers.values()) {
    try {
      if (p.aSender) {                                          // audio: small + high priority
        const a = p.aSender.getParameters(); a.encodings = a.encodings?.length ? a.encodings : [{}];
        a.encodings[0].maxBitrate = AUDIO_MAX_BITRATE; a.encodings[0].priority = "high"; a.encodings[0].networkPriority = "high";
        await p.aSender.setParameters(a);
      }
      if (p.vSender && currentVideo()) {                        // video: capped so audio stays clear
        const v = p.vSender.getParameters(); v.encodings = v.encodings?.length ? v.encodings : [{}];
        v.encodings[0].maxBitrate = Math.round(VIDEO_BITRATE[n] * factor);
        v.encodings[0].scaleResolutionDownBy = S.quality === "poor" && !S.screenTrack ? 2 : 1;
        v.degradationPreference = S.screenTrack ? "maintain-resolution" : "maintain-framerate";
        await p.vSender.setParameters(v);
      }
    } catch { /* some browsers reject optional fields – safe to ignore */ }
  }
  if (S.camTrack) S.camTrack.applyConstraints(videoConstraints()).catch(() => {});   // 720p ↔ 480p
}

async function pollStats() {
  let rank = 0, connected = 0;       // 0 good, 1 fair, 2 poor
  for (const p of S.peers.values()) {
    if (p.pc.connectionState === "closed") continue;
    if (p.pc.connectionState !== "connected") { rank = 2; continue; }
    connected++;
    let rtt = 0, lost = 0, recv = 0;
    (await p.pc.getStats()).forEach((r) => {
      if (r.type === "candidate-pair" && r.nominated && r.state === "succeeded" && r.currentRoundTripTime != null) rtt = r.currentRoundTripTime * 1000;
      if (r.type === "inbound-rtp") { lost += r.packetsLost || 0; recv += r.packetsReceived || 0; }
    });
    const dl = Math.max(lost - p.lastLost, 0), dr = recv - p.lastRecv; p.lastLost = lost; p.lastRecv = recv;
    const loss = dl + dr > 0 ? (dl / (dl + dr)) * 100 : 0;
    rank = Math.max(rank, rtt > 350 || loss > 8 ? 2 : rtt > 150 || loss > 3 ? 1 : 0);
  }
  if (S.wasDown) rank = 2;
  const next = ["good", "fair", "poor"][rank];
  if (next !== S.quality) {                       // degrade fast, recover only after 2 clean polls
    if (rank > ["good", "fair", "poor"].indexOf(S.quality) || ++S.upCount >= 2) { S.quality = next; S.upCount = 0; applyBitrates(); }
  } else S.upCount = 0;
  const el = $("#net"); el.className = "chip plain net " + S.quality; el.querySelector("span").textContent = S.quality[0].toUpperCase() + S.quality.slice(1);
}

/* =====================================================================
   Active speaker detection
   ===================================================================== */
function addMeter(key, stream) {
  try {
    S.ac = S.ac || new (window.AudioContext || window.webkitAudioContext)();
    const an = S.ac.createAnalyser(); an.fftSize = 512;
    S.ac.createMediaStreamSource(stream).connect(an);
    S.meters.set(key, { an, buf: new Uint8Array(an.fftSize) });
  } catch { /* speaker highlight is optional */ }
}
function detectSpeaker() {
  let best = null, bestLvl = 0.04;
  S.meters.forEach((m, key) => {
    if (key === "local" ? !S.micOn : S.peers.get(key)?.mic === false) return;
    m.an.getByteTimeDomainData(m.buf);
    const rms = Math.sqrt(m.buf.reduce((a, v) => a + ((v - 128) / 128) ** 2, 0) / m.buf.length);
    if (rms > bestLvl) { bestLvl = rms; best = key; }
  });
  S.localTile.el.classList.toggle("speaking", best === "local");
  S.peers.forEach((p, id) => p.tile.el.classList.toggle("speaking", best === id));
}

/* =====================================================================
   Join / leave
   ===================================================================== */
async function joinRoom(room) {
  S.name = $("#nameInput").value.trim();
  if (!S.name) { toast("Enter your name first.", "warn"); $("#nameInput").focus(); return; }
  localStorage.setItem("yorinex-name", S.name);
  S.room = room; S.leaving = false; S.quality = "good"; S.micOn = true;
  S.id = uid();
  show("#room");
  $("#roomLabel").textContent = room; $("#inviteInput").value = inviteLink();
  $("#grid").replaceChildren(); S.localTile = addTile("local", S.name, true);
  history.replaceState(null, "", "#room=" + encodeURIComponent(room));

  if (!navigator.mediaDevices?.getUserMedia) toast("This browser can't access media devices. Use HTTPS and a modern browser.", "err", 8000);
  else { await acquireAudio(); if (S.mode === "video") await startCamera(); }
  if (S.audioTrack) S.audioTrack.enabled = S.micOn;
  updateLocalTile(); updateButtons(); renderPanel();

  S.startedAt = Date.now();
  S.timers = [
    setInterval(() => { const s = Math.floor((Date.now() - S.startedAt) / 1000), f = (n) => String(n).padStart(2, "0");
      $("#timer").textContent = (s >= 3600 ? f(Math.floor(s / 3600)) + ":" : "") + f(Math.floor(s / 60) % 60) + ":" + f(s % 60); }, 1000),
    setInterval(pollStats, 3000), setInterval(detectSpeaker, 150),
  ];
  connectWS();
}

function leave(silent) {
  S.leaving = true; send({ type: "leave" });
  S.timers.forEach(clearInterval); clearInterval(S.pingTimer);
  S.ws?.close(); closeAllPeers();
  [S.audioTrack, S.camTrack, S.screenTrack].forEach((t) => t?.stop());
  S.audioTrack = S.camTrack = S.screenTrack = null; S.meters.clear(); S.ac?.close(); S.ac = null;
  $("#panel").classList.add("hidden"); $("#timer").textContent = "00:00";
  history.replaceState(null, "", location.pathname); show("#lobby");
  if (!silent) toast("You left the meeting.", "", 2500);
}

/* =====================================================================
   Wire up UI
   ===================================================================== */
document.querySelectorAll(".seg button").forEach((b) => b.addEventListener("click", () => {
  S.mode = b.dataset.mode;
  document.querySelectorAll(".seg button").forEach((x) => { x.classList.toggle("on", x === b); x.setAttribute("aria-checked", x === b); });
}));
$("#startBtn").onclick = () => joinRoom(genRoomId());
$("#joinBtn").onclick = () => {
  let id = $("#roomInput").value.trim();
  const m = id.match(/room=([^&\s]+)/); if (m) id = decodeURIComponent(m[1]);   // allow pasting a full invite link
  id ? joinRoom(id) : toast("Enter a Room ID to join.", "warn");
};
$("#roomInput").addEventListener("keydown", (e) => e.key === "Enter" && $("#joinBtn").click());
$("#micBtn").onclick = toggleMic;
$("#camBtn").onclick = toggleCamera;
$("#shareBtn").onclick = toggleShare;
$("#infoBtn").onclick = () => $("#panel").classList.toggle("hidden");
$("#leaveBtn").onclick = () => leave(false);
$("#copyBtn").onclick = () => copy(inviteLink(), "Invite link copied");
$("#copyInvite").onclick = () => copy(inviteLink(), "Invite link copied");
window.addEventListener("beforeunload", () => send({ type: "leave" }));
document.addEventListener("visibilitychange", () => S.ac?.state === "suspended" && S.ac.resume());

// Prefill from saved name and #room=… invite links
$("#nameInput").value = localStorage.getItem("yorinex-name") || "";
const hashRoom = new URLSearchParams(location.hash.slice(1)).get("room");
if (hashRoom) { $("#roomInput").value = hashRoom; toast("Invite detected. Enter your name and press Join.", "", 5000); }
