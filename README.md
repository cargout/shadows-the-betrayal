# SHADOWS: THE BETRAYAL — playable MVP

An online social deduction game that works in both landscape and portrait layouts built with Node.js, Express and Socket.IO.

## Included in this build
- Create/join rooms with a 5-character code and optional password
- Lobby player list, ready state, host settings, chat and invite link
- Server-assigned private roles: Crew or Traitor
- Shared station map with synchronized player positions
- Movement using WASD / arrow keys on desktop, on-screen direction pad or swipe on touch screens
- Phone-friendly portrait layout as well as landscape mode
- Crew task stations (8 per player), server-side distance checks and task progress
- Traitor elimination with server-side range checks and kill cooldown
- Body reporting, emergency meetings, timed discussion and timed voting
- Ejection, win conditions and host return-to-lobby control
- Server-side validation for gameplay actions

## Not included yet
Voice chat, sound effects, advanced animated maps, sabotage/repair minigames, cosmetic shop, and polished task minigames are not part of this MVP. Players can use a separate voice app while playing.

## Requirements
- Node.js 20+
- npm

## Run locally
```bash
npm install
npm run dev
```
Open `http://localhost:3000` in multiple browsers/devices. For phones on the same Wi-Fi, use the computer's local network IP and port 3000. Use at least four connected players to start a match.

## Build and start
```bash
npm install
npm run build
npm start
```

## Deploy on Render
1. Push this folder to a GitHub repository.
2. Create a new **Web Service** on Render and connect the repository.
3. Render can use the included `render.yaml` build/start commands.
4. Share the Render URL with players. They join using the room code or invite link.

## Important hosting note
Room state is stored in memory. A server restart or free-instance sleep clears active rooms and matches. This MVP is intended for testing; persistent storage and production scaling are future work.
