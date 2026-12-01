import crypto from "node:crypto";
import type { Server, Socket } from "socket.io";
import {
  type Room, type GameState, createRoom, getRoom, deleteRoom, allRooms, verifyPassword,
  publicState, sanitizeSettings, transferHost, pickColor, addChat,
} from "./rooms.js";

interface Session {
  id: string;
  token: string;
  roomCode: string | null;
  socketId: string | null;
  lastSeen: number;
  failedJoins: number;
  lockedUntil: number;
  lastChat: number;
}

const sessions = new Map<string, Session>();
const MIN_PLAYERS = Number(process.env.MIN_PLAYERS ?? 4);
const GRACE_MS = 60_000;

const reply = (ack: unknown, res: object) => {
  if (typeof ack === "function") (ack as (r: object) => void)(res);
};
const fail = (ack: unknown, error: string) => reply(ack, { ok: false, error });

function cleanName(v: unknown): string {
  if (typeof v !== "string") return "";
  return v.replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, 16);
}

export function registerHandlers(io: Server) {
  const broadcast = (room: Room) => {
    for (const p of room.players.values()) if (p.socketId) io.to(p.socketId).emit("room:state", publicState(room, p.id));
  };
  const checkWinner = (room: Room) => {
    const g=room.game; if(!g || g.phase==="ended") return;
    const alive=[...g.players.values()].filter(p=>p.alive);
    const traitors=alive.filter(p=>p.role==="traitor").length;
    const crew=alive.length-traitors;
    if(traitors===0){g.winner="crew";g.phase="ended";g.deadline=null;addChat(room,null,"System","Crew wins! All traitors were found.");}
    else if(traitors>=crew){g.winner="traitors";g.phase="ended";g.deadline=null;addChat(room,null,"System","Traitors win! They control the station.");}
    else if([...g.tasks.values()].every(t=>t.doneBy.size>=[...room.players.values()].filter(p=>g.players.get(p.id)?.role==="crew").length)){g.winner="crew";g.phase="ended";g.deadline=null;addChat(room,null,"System","Crew wins by completing all tasks!");}
  };
  const beginDiscussion = (room:Room, reporter:string|null, body:{x:number;y:number}|null) => {
    const g=room.game!;g.phase="discussion";g.reportBy=reporter;g.bodyAt=body;g.votes.clear();g.deadline=Date.now()+room.settings.discussionSec*1000;
    addChat(room,null,"System",reporter?"A body was reported. Discussion started.":"Emergency meeting called. Discussion started.");broadcast(room);
  };
  const beginVoting = (room:Room) => {const g=room.game;if(!g||g.phase!=="discussion")return;g.phase="voting";g.votes.clear();g.deadline=Date.now()+room.settings.votingSec*1000;addChat(room,null,"System","Voting has started!");broadcast(room);};
  const finishVoting = (room:Room) => {
    const g=room.game;if(!g||g.phase!=="voting")return;
    const tally=new Map<string,number>();for(const [voter,target] of g.votes){if(target)tally.set(target,(tally.get(target)||0)+1);}
    const sorted=[...tally.entries()].sort((a,b)=>b[1]-a[1]);
    if(sorted.length&&(!sorted[1]||sorted[0][1]>sorted[1][1])){const out=g.players.get(sorted[0][0]);if(out){out.alive=false;addChat(room,null,"System",`${room.players.get(sorted[0][0])?.name||"A player"} was ejected.`);}}
    else addChat(room,null,"System","No one was ejected (tie or skip).");
    g.phase="tasks";g.reportBy=null;g.bodyAt=null;g.deadline=null;g.votes.clear();checkWinner(room);broadcast(room);
  };

  const removePlayer = (room: Room, id: string, note?: string) => {
    const p = room.players.get(id);
    if (!p) return;
    room.players.delete(id);
    const s = [...sessions.values()].find((x) => x.id === id);
    if (s) s.roomCode = null;
    if (room.players.size === 0) { deleteRoom(room.code); return; }
    if (room.hostId === id) transferHost(room);
    // Remove disconnected/leaving players from the live match as well as the lobby.
    // This prevents abandoned players from affecting voting and win conditions.
    if (room.game) {
      room.game.players.delete(id);
      room.game.votes.delete(id);
      for (const task of room.game.tasks.values()) task.doneBy.delete(id);
      checkWinner(room);
    }
    if (note) addChat(room, null, "System", `${p.name} ${note}`);
    broadcast(room);
  };

  io.on("connection", (socket: Socket) => {
    // Per-connection rate limit (token bucket: 30 burst, 15 events/sec)
    let tokens = 30, last = Date.now();
    socket.use((_pkt, next) => {
      const now = Date.now();
      tokens = Math.min(30, tokens + ((now - last) / 1000) * 15);
      last = now;
      if (tokens < 1) return next(new Error("rate_limited"));
      tokens -= 1;
      next();
    });

    const supplied = typeof socket.handshake.auth?.token === "string" ? socket.handshake.auth.token : "";
    let s = sessions.get(supplied);
    if (!s) {
      s = {
        id: crypto.randomUUID(), token: crypto.randomBytes(24).toString("hex"),
        roomCode: null, socketId: null, lastSeen: Date.now(),
        failedJoins: 0, lockedUntil: 0, lastChat: 0,
      };
      sessions.set(s.token, s);
    }
    const sess = s;
    sess.socketId = socket.id;
    sess.lastSeen = Date.now();
    socket.emit("session", { token: sess.token, id: sess.id });

    // Reconnection: put the player back in their room
    const existing = sess.roomCode ? getRoom(sess.roomCode) : undefined;
    const me0 = existing?.players.get(sess.id);
    if (existing && me0) {
      if (me0.socketId && me0.socketId !== socket.id) io.sockets.sockets.get(me0.socketId)?.disconnect(true);
      me0.socketId = socket.id;
      me0.connected = true;
      me0.lastSeen = Date.now();
      socket.join(existing.code);
      broadcast(existing);
    } else {
      sess.roomCode = null;
    }

    const ctx = () => {
      const room = sess.roomCode ? getRoom(sess.roomCode) : undefined;
      const me = room?.players.get(sess.id);
      return room && me ? { room, me } : null;
    };

    const enter = (room: Room, name: string) => {
      room.players.set(sess.id, {
        id: sess.id, name, color: pickColor(room), ready: false,
        connected: true, socketId: socket.id, lastSeen: Date.now(),
      });
      sess.roomCode = room.code;
      socket.join(room.code);
      addChat(room, null, "System", `${name} joined`);
      broadcast(room);
    };

    const leaveCurrent = () => {
      const c = ctx();
      if (!c) return;
      socket.leave(c.room.code);
      removePlayer(c.room, sess.id, "left");
    };

    socket.on("room:create", (data: any, ack: unknown) => {
      const name = cleanName(data?.name);
      if (!name) return fail(ack, "Enter a nickname first");
      const password = typeof data?.password === "string" ? data.password.slice(0, 32) : "";
      leaveCurrent();
      const room = createRoom(sess.id, password);
      enter(room, name);
      reply(ack, { ok: true, code: room.code });
    });

    socket.on("room:join", (data: any, ack: unknown) => {
      const name = cleanName(data?.name);
      if (!name) return fail(ack, "Enter a nickname first");
      const code = typeof data?.code === "string" ? data.code.trim().toUpperCase() : "";
      if (!/^[A-Z0-9]{5}$/.test(code)) return fail(ack, "Room codes are 5 characters");
      if (Date.now() < sess.lockedUntil) return fail(ack, "Too many wrong attempts. Wait a few seconds.");
      const room = getRoom(code);
      if (!room) return fail(ack, "Room not found");
      if (room.banned.has(sess.id)) return fail(ack, "You were removed from this room");
      if (room.players.has(sess.id)) {
        sess.roomCode = code;
        socket.join(code);
        broadcast(room);
        return reply(ack, { ok: true, code });
      }
      const password = typeof data?.password === "string" ? data.password : "";
      if (!verifyPassword(room, password)) {
        if (++sess.failedJoins >= 5) { sess.lockedUntil = Date.now() + 30_000; sess.failedJoins = 0; }
        return fail(ack, "Wrong password");
      }
      sess.failedJoins = 0;
      if (room.phase !== "lobby") return fail(ack, "Match already in progress");
      if (room.players.size >= room.settings.maxPlayers) return fail(ack, "Room is full");
      leaveCurrent();
      enter(room, name);
      reply(ack, { ok: true, code });
    });

    socket.on("room:leave", (_d: unknown, ack: unknown) => {
      leaveCurrent();
      reply(ack, { ok: true });
    });

    socket.on("room:ready", (data: any, ack: unknown) => {
      const c = ctx();
      if (!c) return fail(ack, "Not in a room");
      if (c.room.phase !== "lobby") return fail(ack, "Match already started");
      c.me.ready = data?.ready === true;
      broadcast(c.room);
      reply(ack, { ok: true });
    });

    socket.on("room:chat", (data: any, ack: unknown) => {
      const c = ctx();
      if (!c) return fail(ack, "Not in a room");
      const text = typeof data?.text === "string" ? data.text.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 200) : "";
      if (!text) return fail(ack, "Empty message");
      if (Date.now() - sess.lastChat < 700) return fail(ack, "Slow down");
      sess.lastChat = Date.now();
      addChat(c.room, c.me.id, c.me.name, text);
      broadcast(c.room);
      reply(ack, { ok: true });
    });

    socket.on("room:settings", (data: any, ack: unknown) => {
      const c = ctx();
      if (!c) return fail(ack, "Not in a room");
      if (c.room.hostId !== sess.id) return fail(ack, "Only the host can change settings");
      if (c.room.phase !== "lobby") return fail(ack, "Match already started");
      const next = sanitizeSettings(data, c.room.settings);
      if (next.maxPlayers < c.room.players.size) next.maxPlayers = c.room.players.size;
      c.room.settings = next;
      broadcast(c.room);
      reply(ack, { ok: true });
    });

    socket.on("room:kick", (data: any, ack: unknown) => {
      const c = ctx();
      if (!c) return fail(ack, "Not in a room");
      if (c.room.hostId !== sess.id) return fail(ack, "Only the host can kick");
      const targetId = typeof data?.id === "string" ? data.id : "";
      const target = c.room.players.get(targetId);
      if (!target || targetId === sess.id) return fail(ack, "Invalid player");
      c.room.banned.add(targetId);
      if (target.socketId) {
        const ts = io.sockets.sockets.get(target.socketId);
        ts?.emit("kicked");
        ts?.leave(c.room.code);
      }
      removePlayer(c.room, targetId, "was removed by the host");
      reply(ack, { ok: true });
    });

    socket.on("room:start", (_d: unknown, ack: unknown) => {
      const c = ctx();
      if (!c) return fail(ack, "Not in a room");
      if (c.room.hostId !== sess.id) return fail(ack, "Only the host can start");
      if (c.room.phase !== "lobby") return fail(ack, "Already started");
      const players = [...c.room.players.values()];
      if (players.length < MIN_PLAYERS) return fail(ack, `Need at least ${MIN_PLAYERS} players`);
      if (players.length >= 4 && c.room.settings.traitors * 2 >= players.length)
        return fail(ack, "Too many traitors for this player count");
      if (players.some((p) => p.id !== sess.id && (!p.ready || !p.connected)))
        return fail(ack, "Everyone must be connected and ready");
      c.room.phase = "playing";
      const shuffled=[...players].sort(()=>Math.random()-0.5);
      const traitorIds=new Set(shuffled.slice(0,c.room.settings.traitors).map(p=>p.id));
      const gamePlayers=new Map<string,any>();
      players.forEach((p,i)=>gamePlayers.set(p.id,{x:12+(i%4)*3,y:12+Math.floor(i/4)*3,role:traitorIds.has(p.id)?"traitor":"crew",alive:true,tasksDone:0,emergencyLeft:c.room.settings.emergencyMeetings,lastKillAt:0}));
      const taskPositions=[[18,18],[78,18],[18,78],[78,78],[50,15],[50,85],[15,50],[85,50]];
      const tasks=new Map<string,any>();taskPositions.forEach(([x,y],i)=>tasks.set(`task-${i+1}`,{x,y,doneBy:new Set<string>()}));
      c.room.game={players:gamePlayers,phase:"tasks",winner:null,reportBy:null,bodyAt:null,votes:new Map(),deadline:null,tasks,sabotage:null};
      addChat(c.room, null, "System", "Match started. Find your role and complete your mission!");
      broadcast(c.room);
      reply(ack, { ok: true });
    });

    socket.on("game:move", (data:any, ack:unknown) => {
      const c=ctx(),g=c?.room.game,me=g?.players.get(sess.id);if(!c||!g||!me||g.phase!=="tasks"||!me.alive)return fail(ack,"You cannot move now");
      const x=Number(data?.x),y=Number(data?.y);if(!Number.isFinite(x)||!Number.isFinite(y))return fail(ack,"Invalid position");
      const dx=Math.max(-4,Math.min(4,x-me.x)),dy=Math.max(-4,Math.min(4,y-me.y));me.x=Math.max(5,Math.min(95,me.x+dx));me.y=Math.max(5,Math.min(95,me.y+dy));broadcast(c.room);reply(ack,{ok:true});
    });
    socket.on("game:task", (data:any,ack:unknown)=>{
      const c=ctx(),g=c?.room.game,me=g?.players.get(sess.id);if(!c||!g||!me||g.phase!=="tasks"||!me.alive||me.role!=="crew")return fail(ack,"Only living crew can do tasks");
      const task=g.tasks.get(String(data?.id));if(!task)return fail(ack,"Task not found");if(Math.hypot(task.x-me.x,task.y-me.y)>9)return fail(ack,"Move closer to the task");
      if(task.doneBy.has(sess.id))return fail(ack,"Already completed");task.doneBy.add(sess.id);me.tasksDone++;addChat(c.room,sess.id,c.me.name,`completed a task (${me.tasksDone})`);checkWinner(c.room);broadcast(c.room);reply(ack,{ok:true});
    });
    socket.on("game:kill",(data:any,ack:unknown)=>{
      const c=ctx(),g=c?.room.game,me=g?.players.get(sess.id);if(!c||!g||!me||g.phase!=="tasks"||!me.alive||me.role!=="traitor")return fail(ack,"Only living traitors can eliminate");
      if(Date.now()-me.lastKillAt<c.room.settings.killCooldownSec*1000)return fail(ack,"Kill cooldown is active");
      const targetId=String(data?.id||""),target=g.players.get(targetId);if(!target||!target.alive||target.role!=="crew"||Math.hypot(target.x-me.x,target.y-me.y)>8)return fail(ack,"Target is not close enough");
      target.alive=false;me.lastKillAt=Date.now();addChat(c.room,null,"System","A player has been eliminated. Report the body!");g.bodyAt={x:target.x,y:target.y};checkWinner(c.room);broadcast(c.room);reply(ack,{ok:true});
    });
    socket.on("game:report",(_d:unknown,ack:unknown)=>{
      const c=ctx(),g=c?.room.game,me=g?.players.get(sess.id);if(!c||!g||!me||g.phase!=="tasks"||!me.alive)return fail(ack,"Cannot report now");
      if(!g.bodyAt||Math.hypot(g.bodyAt.x-me.x,g.bodyAt.y-me.y)>10)return fail(ack,"No body nearby");beginDiscussion(c.room,sess.id,g.bodyAt);reply(ack,{ok:true});
    });
    socket.on("game:meeting",(_d:unknown,ack:unknown)=>{
      const c=ctx(),g=c?.room.game,me=g?.players.get(sess.id);if(!c||!g||!me||g.phase!=="tasks"||!me.alive)return fail(ack,"Cannot call a meeting now");
      if(me.emergencyLeft<=0)return fail(ack,"No emergency meetings left");me.emergencyLeft--;beginDiscussion(c.room,sess.id,null);reply(ack,{ok:true});
    });
    socket.on("game:vote",(data:any,ack:unknown)=>{
      const c=ctx(),g=c?.room.game,me=g?.players.get(sess.id);if(!c||!g||!me||g.phase!=="voting"||!me.alive)return fail(ack,"Voting is closed");
      const target=data?.id===null?null:String(data?.id||"");if(target!==null&&!g.players.get(target)?.alive)return fail(ack,"Invalid vote");g.votes.set(sess.id,target);
      if([...g.players.entries()].filter(([,p])=>p.alive).every(([id])=>g.votes.has(id)))finishVoting(c.room);else broadcast(c.room);reply(ack,{ok:true});
    });
    socket.on("game:skipDiscussion",(_d:unknown,ack:unknown)=>{const c=ctx();if(!c||!c.room.game||c.room.game.phase!=="discussion")return fail(ack,"Not in discussion");if(c.room.hostId!==sess.id)return fail(ack,"Only host can advance early");beginVoting(c.room);reply(ack,{ok:true});});
    socket.on("room:backToLobby", (_d: unknown, ack: unknown) => {
      const c = ctx();
      if (!c) return fail(ack, "Not in a room");
      if (c.room.hostId !== sess.id) return fail(ack, "Only the host can do that");
      c.room.phase = "lobby"; c.room.game=null;
      for (const p of c.room.players.values()) p.ready = false;
      broadcast(c.room);
      reply(ack, { ok: true });
    });

    socket.on("disconnect", () => {
      sess.lastSeen = Date.now();
      if (sess.socketId === socket.id) sess.socketId = null;
      const c = ctx();
      if (!c || c.me.socketId !== socket.id) return; // replaced by a newer connection
      c.me.connected = false;
      c.me.ready = false;
      c.me.socketId = null;
      c.me.lastSeen = Date.now();
      if (c.room.hostId === sess.id) transferHost(c.room);
      broadcast(c.room);
    });
  });

  // Housekeeping: drop players who never came back, forget idle sessions
  setInterval(() => {
    const now = Date.now();
    for (const room of allRooms()) {
      for (const p of [...room.players.values()]) {
        if (!p.connected && now - p.lastSeen > GRACE_MS) removePlayer(room, p.id, "timed out");
      }
    }
    for (const room of allRooms()) {
      const g=room.game;if(g?.deadline&&now>=g.deadline){if(g.phase==="discussion")beginVoting(room);else if(g.phase==="voting")finishVoting(room);}
    }
    for (const [token, s] of sessions) {
      if (!s.socketId && !s.roomCode && now - s.lastSeen > 3_600_000) sessions.delete(token);
    }
  }, 15_000).unref();
}
