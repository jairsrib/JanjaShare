import "dotenv/config";
import express from "express";
import { createServer } from "node:http";
import { Server } from "socket.io";
import cors from "cors";
import { randomUUID } from "node:crypto";
const app = express();
// Necessário no Render (atrás de proxy) para que req.ip seja o IP real do cliente.
app.set("trust proxy", 1);
const allowedOrigins = [
    "http://localhost:5173",
    "http://localhost:5174",
    "https://janja-share.vercel.app",
];
app.use(cors({
    origin: allowedOrigins
}));
const httpServer = createServer(app);
const io = new Server(httpServer, {
    cors: {
        origin: allowedOrigins,
        methods: ["GET", "POST"]
    }
});
const rooms = new Map();
io.on("connection", (socket) => {
    socket.on("room:join", (roomId, callback) => {
        if (typeof roomId !== "string" ||
            !/^[a-zA-Z0-9_-]{1,50}$/.test(roomId)) {
            callback({ error: "Código de sala inválido." });
            return;
        }
        let room = rooms.get(roomId);
        if (room && room.participants.size >= 5) {
            callback({ error: "Sala cheia." });
            return;
        }
        if (!room) {
            room = {
                hostId: socket.id,
                participants: new Set()
            };
            rooms.set(roomId, room);
        }
        room.participants.add(socket.id);
        socket.join(roomId);
        callback({
            roomId,
            hostId: room.hostId,
            selfId: socket.id,
            participants: [...room.participants]
        });
        socket.to(roomId).emit("room:user-joined", {
            userId: socket.id
        });
    });
    socket.on("signal", ({ roomId, to, data }) => {
        const room = rooms.get(roomId);
        if (!room ||
            !room.participants.has(socket.id) ||
            !room.participants.has(to)) {
            return;
        }
        io.to(to).emit("signal", {
            from: socket.id,
            data
        });
    });
    socket.on("share:stopped", (roomId) => {
        const room = rooms.get(roomId);
        if (room &&
            room.hostId === socket.id &&
            room.participants.has(socket.id)) {
            io.to(roomId).emit("share:stopped");
        }
    });
    socket.on("share:stopped", (roomId) => {
        const room = rooms.get(roomId);
        if (room &&
            room.hostId === socket.id &&
            room.participants.has(socket.id)) {
            io.to(roomId).emit("share:stopped");
        }
    });
    socket.on("disconnect", () => {
        for (const [roomId, room] of rooms) {
            if (!room.participants.has(socket.id))
                continue;
            room.participants.delete(socket.id);
            socket.to(roomId).emit("room:user-left", {
                userId: socket.id
            });
            if (room.hostId === socket.id) {
                io.to(roomId).emit("room:closed");
                rooms.delete(roomId);
            }
            else if (room.participants.size === 0) {
                rooms.delete(roomId);
            }
        }
    });
});
// ---------------------------------------------------------------------------
// Cloudflare Realtime TURN
// Docs: https://developers.cloudflare.com/realtime/turn/generate-credentials/
//
// TURN_KEY_ID e TURN_KEY_API_TOKEN vêm do painel da Cloudflare
// (Realtime > TURN > Create TURN key). O token NUNCA vai para o frontend:
// o servidor só repassa as credenciais temporárias geradas por ele.
// ---------------------------------------------------------------------------
const TURN_KEY_ID = process.env.TURN_KEY_ID;
const TURN_KEY_API_TOKEN = process.env.TURN_KEY_API_TOKEN;
const TURN_CREDENTIAL_TTL_SECONDS = 24 * 60 * 60; // 24h
// STUN usado quando o TURN não está configurado ou a Cloudflare está indisponível.
const FALLBACK_ICE_SERVERS = [
    { urls: "stun:stun.cloudflare.com:3478" }
];
// Navegadores bloqueiam a porta 53; manter essa URL só atrasa o ICE (timeout).
function isBrowserSafeIceUrl(url) {
    return !/^(stun|turns?):[^/?]*:53(\?|$)/.test(url);
}
async function fetchCloudflareIceServers() {
    const response = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${TURN_KEY_ID}/credentials/generate-ice-servers`, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${TURN_KEY_API_TOKEN}`,
            "Content-Type": "application/json"
        },
        body: JSON.stringify({ ttl: TURN_CREDENTIAL_TTL_SECONDS }),
        signal: AbortSignal.timeout(5000)
    });
    if (!response.ok) {
        throw new Error(`Cloudflare respondeu HTTP ${response.status}`);
    }
    const payload = (await response.json());
    const list = Array.isArray(payload.iceServers)
        ? payload.iceServers
        : payload.iceServers
            ? [payload.iceServers]
            : [];
    const servers = list
        .map((server) => {
        const urls = (Array.isArray(server.urls) ? server.urls : [server.urls])
            .filter(isBrowserSafeIceUrl);
        return { ...server, urls };
    })
        .filter((server) => server.urls.length > 0);
    if (servers.length === 0) {
        throw new Error("Resposta da Cloudflare sem iceServers");
    }
    return servers;
}
// Rate limit simples em memória (por IP) para a rota pública de credenciais.
const ICE_RATE_LIMIT = 30; // requisições
const ICE_RATE_WINDOW_MS = 60_000;
const iceHits = new Map();
setInterval(() => {
    const now = Date.now();
    for (const [ip, hit] of iceHits) {
        if (hit.resetAt <= now)
            iceHits.delete(ip);
    }
}, ICE_RATE_WINDOW_MS).unref();
function allowIceRequest(ip) {
    const now = Date.now();
    const hit = iceHits.get(ip);
    if (!hit || hit.resetAt <= now) {
        iceHits.set(ip, { count: 1, resetAt: now + ICE_RATE_WINDOW_MS });
        return true;
    }
    hit.count += 1;
    return hit.count <= ICE_RATE_LIMIT;
}
if (!TURN_KEY_ID || !TURN_KEY_API_TOKEN) {
    console.warn("[ICE] TURN_KEY_ID/TURN_KEY_API_TOKEN não configurados: usando apenas STUN.");
}
app.get("/api/ice-servers", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (!allowIceRequest(req.ip ?? "unknown")) {
        res.status(429).json({ error: "Muitas requisições." });
        return;
    }
    if (!TURN_KEY_ID || !TURN_KEY_API_TOKEN) {
        res.json({ iceServers: FALLBACK_ICE_SERVERS, turn: false });
        return;
    }
    try {
        const iceServers = await fetchCloudflareIceServers();
        res.json({ iceServers, turn: true, ttl: TURN_CREDENTIAL_TTL_SECONDS });
    }
    catch (err) {
        console.error("[ICE] Falha ao obter credenciais TURN:", err);
        // Degrada para STUN em vez de quebrar o compartilhamento.
        res.json({ iceServers: FALLBACK_ICE_SERVERS, turn: false });
    }
});
app.get("/health", (_req, res) => {
    res.json({ status: "ok" });
});
app.get("/api/rooms/new", (_req, res) => {
    res.json({
        roomId: randomUUID().slice(0, 8)
    });
});
const PORT = process.env.PORT || 3001;
httpServer.listen(Number(PORT), "0.0.0.0", () => {
    console.log(`Servidor rodando na porta ${PORT}`);
});
//# sourceMappingURL=index.js.map