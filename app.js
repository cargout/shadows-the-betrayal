"use strict";
const $ = (s) => document.querySelector(s);
const store = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch {} },
};
const socket = io({ auth: { token: store.get("shadows.token") || "" } });
let state = null, myId = null, chatCount = 0, toastTimer = 0;

const show = (id) => document.querySelectorAll(".screen").forEach((s) => s.classList.toggle("active", s.id === id));
const call = (ev, data) => new Promise((res) =>
  socket.timeout(5000).emit(ev, data, (err, r) => res(err ? { ok: false, error: "No response from server" } : r)));

function toast(msg) {
  const t = $("#toast");
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 2500);
}

const nameEl = $("#name");
nameEl.value = store.get("shadows.name") || "";
nameEl.addEventListener("input", () => store.set("shadows.name", nameEl.value));

const params = new URLSearchParams(location.search);
if (params.get("room")) $("#joinCode").value = params.get("room").toUpperCase().slice(0, 5);

socket.on("session", ({ token, id }) => { store.set("shadows.token", token); socket.auth.token = token; myId = id; });
socket.on("connect", () => ($("#banner").hidden = true));
socket.on("disconnect", () => ($("#banner").hidden = false));
socket.on("kicked", () => { state = null; show("menu"); $("#menuErr").textContent = "You were removed from the room."; });
socket.on("room:state", (s) => { state = s; render(); });

async function enterRoom(ev, payload) {
  $("#menuErr").textContent = "";
  const r = await call(ev, payload);
  if (!r.ok) $("#menuErr").textContent = r.error || "Something went wrong";
}
$("#createBtn").onclick = () => enterRoom("room:create", { name: nameEl.value, password: $("#createPw").value });
$("#joinBtn").onclick = () => enterRoom("room:join", { name: nameEl.value, code: $("#joinCode").value, password: $("#joinPw").value });
$("#joinCode").addEventListener("input", (e) => (e.target.value = e.target.value.toUpperCase()));

async function leave() {
  await call("room:leave", {});
  state = null; chatCount = 0; show("menu");
  history.replaceState(null, "", "/");
}
$("#leaveBtn").onclick = leave;
$("#leaveBtn2").onclick = leave;

$("#copyLink").onclick = async () => {
  const link = `${location.origin}/?room=${state.code}`;
  try { await navigator.clipboard.writeText(link); toast("Invite link copied"); }
  catch { prompt("Copy this link:", link); }
};

const me = () => state?.players.find((p) => p.id === myId);
const isHost = () => state?.hostId === myId;

$("#readyBtn").onclick = async () => {
  const r = await call("room:ready", { ready: !me()?.ready });
  if (!r.ok) toast(r.error);
};
$("#startBtn").onclick = async () => { const r = await call("room:start", {}); if (!r.ok) toast(r.error); };
$("#backBtn").onclick = async () => { const r = await call("room:backToLobby", {}); if (!r.ok) toast(r.error); };

async function sendChat() {
  const el = $("#chatInput"); const text = el.value.trim();
  if (!text) return;
  el.value = "";
  const r = await call("room:chat", { text });
  if (!r.ok) toast(r.error);
}
$("#chatSend").onclick = sendChat;
$("#chatInput").addEventListener("keydown", (e) => { if (e.key === "Enter") sendChat(); });

const FIELDS = ["maxPlayers", "traitors", "discussionSec", "votingSec", "killCooldownSec", "emergencyMeetings"];
function pushSettings() {
  const data = { anonymousVotes: $("#s_anonymousVotes").checked };
  for (const f of FIELDS) data[f] = Number($("#s_" + f).value);
  call("room:settings", data).then((r) => { if (!r.ok) toast(r.error); });
}
for (const f of FIELDS) $("#s_" + f).addEventListener("change", pushSettings);
$("#s_anonymousVotes").addEventListener("change", pushSettings);

let moveTimer=0, lastMove=0;
const gameCall=(ev,data={})=>call(ev,data).then(r=>{if(!r.ok)toast(r.error);return r;});
function renderGame(){
  const g=state.game;if(!g)return;const own=g.me;const mePlayer=state.players.find(p=>p.id===myId);if(!own||!mePlayer)return;
  $("#playRoom").textContent=state.code;$("#roleLabel").textContent=`Your role: ${own.role.toUpperCase()}${mePlayer.game?.alive===false?" · GHOST":""}`;
  $("#roleLabel").style.color=own.role==="traitor"?"#ff6978":"#4de0c0";
  $("#gameStatus").textContent=g.phase==="ended"?(g.winner==="crew"?"CREW VICTORY":"TRAITORS VICTORY"):g.phase==="discussion"?"Discussion in progress":g.phase==="voting"?"Vote to eject a player":"Explore the station and complete objectives";
  const map=$("#gameMap");map.classList.toggle("ended",g.phase==="ended");
  const pins=$("#playerPins");pins.replaceChildren();
  for(const p of state.players){if(!p.game)continue;const pin=document.createElement("div");pin.className="player-pin"+(p.game.alive?"":" dead")+(p.id===myId?" mine":"");pin.style.left=p.game.x+"%";pin.style.top=p.game.y+"%";pin.style.setProperty("--player-color",p.color);pin.title=p.name+(p.id===myId?" (you)":"");const dot=document.createElement("span");dot.className="pin-dot";const nm=document.createElement("small");nm.textContent=p.name;pin.append(dot,nm);pins.append(pin);}
  const taskPins=$("#taskPins");taskPins.replaceChildren();for(const t of g.tasks||[]){if(own.tasks?.some(x=>x.id===t.id)){const el=document.createElement("button");el.className="task-pin";el.style.left=t.x+"%";el.style.top=t.y+"%";el.textContent="✚";el.title="Task station";el.onclick=()=>gameCall("game:task",{id:t.id});taskPins.append(el);}}
  const list=$("#gamePlayers");list.replaceChildren();for(const p of state.players){const li=document.createElement("li");li.textContent=`${p.name}${p.game?.alive===false?" · eliminated":""}${p.id===myId?" (you)":""}`;li.style.opacity=p.game?.alive===false?".5":"1";list.append(li);}
  $("#myTasks").textContent=own.role==="crew"?`Tasks remaining: ${own.tasks?.length||0} · Completed: ${own.tasksDone}`:"Traitor objective: eliminate the crew and avoid being discovered.";
  const alive=mePlayer.game?.alive!==false;$("#taskBtn").hidden=own.role!=="crew"||!alive||g.phase!=="tasks";$("#killBtn").hidden=own.role!=="traitor"||!alive||g.phase!=="tasks";$("#reportBtn").hidden=!alive||g.phase!=="tasks";$("#meetingBtn").hidden=!alive||g.phase!=="tasks";$("#backBtn").hidden=!isHost();
  const panel=$("#meetingPanel");panel.hidden=!(["discussion","voting","ended"].includes(g.phase));
  if(!panel.hidden){$("#meetingTitle").textContent=g.phase==="discussion"?"Emergency discussion":g.phase==="voting"?"Vote to eject":"Match finished";$("#meetingTimer").textContent=g.deadline?`Time left: ${Math.max(0,Math.ceil((g.deadline-Date.now())/1000))}s`:g.winner?`${g.winner.toUpperCase()} WIN`:"";
    const opts=$("#voteOptions");opts.replaceChildren();if(g.phase==="voting"){for(const p of state.players.filter(p=>p.game?.alive)){const b=document.createElement("button");b.textContent=`Vote: ${p.name}`;b.onclick=()=>gameCall("game:vote",{id:p.id});opts.append(b);}const skip=document.createElement("button");skip.textContent="Skip vote";skip.onclick=()=>gameCall("game:vote",{id:null});opts.append(skip);}
  }
  $("#advanceMeeting").hidden=!(g.phase==="discussion"&&isHost());
}
$("#taskBtn").onclick=()=>{const own=state?.game?.me;const t=own?.tasks?.find(t=>Math.hypot(t.x-(state.players.find(p=>p.id===myId)?.game?.x||0),t.y-(state.players.find(p=>p.id===myId)?.game?.y||0))<11);if(t)gameCall("game:task",{id:t.id});else toast("Move close to a glowing task marker");};
$("#killBtn").onclick=()=>{const mep=state?.players.find(p=>p.id===myId)?.game;const target=state?.players.find(p=>p.id!==myId&&p.game?.alive&&Math.hypot(p.game.x-mep.x,p.game.y-mep.y)<=8);if(target)gameCall("game:kill",{id:target.id});else toast("No crew member close enough");};
$("#reportBtn").onclick=()=>gameCall("game:report");$("#meetingBtn").onclick=()=>gameCall("game:meeting");$("#advanceMeeting").onclick=()=>gameCall("game:skipDiscussion");
function moveMe(dx,dy){
  const now=Date.now();
  if(now-lastMove<85)return;
  lastMove=now;
  const p=state?.players.find(p=>p.id===myId)?.game;
  if(!p||!p.alive||state.game?.phase!=="tasks")return;
  gameCall("game:move",{x:p.x+dx,y:p.y+dy});
}
window.addEventListener("keydown",e=>{if(["ArrowUp","ArrowDown","ArrowLeft","ArrowRight","w","a","s","d"].includes(e.key)){e.preventDefault();if(e.key==="ArrowUp"||e.key==="w")moveMe(0,-3);if(e.key==="ArrowDown"||e.key==="s")moveMe(0,3);if(e.key==="ArrowLeft"||e.key==="a")moveMe(-3,0);if(e.key==="ArrowRight"||e.key==="d")moveMe(3,0);}});
document.querySelectorAll("[data-move]").forEach(b=>b.onclick=()=>{const [x,y]=b.dataset.move.split(",").map(Number);moveMe(x,y);});
let touchStart=null;$("#gameMap").addEventListener("touchstart",e=>{const t=e.touches[0];touchStart={x:t.clientX,y:t.clientY};},{passive:true});$("#gameMap").addEventListener("touchend",e=>{if(!touchStart)return;const t=e.changedTouches[0],dx=t.clientX-touchStart.x,dy=t.clientY-touchStart.y;touchStart=null;if(Math.hypot(dx,dy)>12){const scale=3/Math.max(1,Math.max($("#gameMap").clientWidth,$("#gameMap").clientHeight));moveMe(Math.round(dx*scale),Math.round(dy*scale));}},{passive:true});
setInterval(()=>{if(state?.phase==="playing"&&state.game?.deadline)renderGame();},1000);
function render() {
  if (!state) return;
  history.replaceState(null, "", `/?room=${state.code}`);
  if (state.phase === "playing") { show("playing"); renderGame(); return; }
  show("lobby");
  $("#roomCode").textContent = state.code;
  $("#lock").textContent = state.hasPassword ? "🔒" : "";
  $("#count").textContent = `${state.players.length}/${state.settings.maxPlayers}`;

  const ul = $("#players"); ul.replaceChildren();
  for (const p of state.players) {
    const li = document.createElement("li");
    const dot = document.createElement("span"); dot.className = "dot" + (p.connected ? " on" : "");
    const sw = document.createElement("span"); sw.className = "sw"; sw.style.background = p.color;
    const nm = document.createElement("span"); nm.textContent = p.name + (p.id === myId ? " (you)" : "") + (p.id === state.hostId ? " ★" : "");
    const tag = document.createElement("span");
    tag.className = "tag" + (p.ready ? " ready" : "");
    tag.textContent = !p.connected ? "offline" : p.ready ? "ready" : "not ready";
    li.append(dot, sw, nm, tag);
    if (isHost() && p.id !== myId) {
      const k = document.createElement("button"); k.textContent = "Kick";
      k.onclick = async () => { const r = await call("room:kick", { id: p.id }); if (!r.ok) toast(r.error); };
      li.append(k);
    }
    ul.append(li);
  }

  if (state.chat.length !== chatCount || state.chat.length === 50) {
    const log = $("#chatLog"); log.replaceChildren();
    for (const m of state.chat) {
      const d = document.createElement("div");
      if (m.playerId === null) { d.className = "sys"; d.textContent = m.text; }
      else d.textContent = `${m.name}: ${m.text}`;
      log.append(d);
    }
    log.scrollTop = log.scrollHeight;
    chatCount = state.chat.length;
  }

  const host = isHost();
  $("#hostNote").textContent = host ? "(you are the host)" : "(host only)";
  for (const f of FIELDS) {
    const el = $("#s_" + f);
    el.disabled = !host;
    if (document.activeElement !== el) el.value = state.settings[f];
  }
  const cb = $("#s_anonymousVotes"); cb.disabled = !host; cb.checked = state.settings.anonymousVotes;
  $("#readyBtn").textContent = me()?.ready ? "Unready" : "Ready";
  $("#startBtn").hidden = !host;
}
