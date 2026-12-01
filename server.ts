import express from "express";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "socket.io";
import { registerHandlers } from "./handlers.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  next();
});

app.get("/health", (_req, res) => res.json({ ok: true, uptime: process.uptime() }));
app.use(express.static(path.join(__dirname, "..", "public")));

const server = http.createServer(app);
// Same-origin only: the page and the socket are served from the same URL.
const io = new Server(server, { maxHttpBufferSize: 10_000, pingInterval: 10_000, pingTimeout: 15_000 });
registerHandlers(io);

const port = Number(process.env.PORT ?? 3000);
server.listen(port, () => console.log(`Shadows server listening on :${port}`));
