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

type Room = {
  hostId: string;
  participants: Set<string>;
  // Participantes que estão transmitindo a tela no momento (várias ao mesmo tempo).
  sharers: Set<string>;
};

const rooms = new Map<string, Room>();

// Limite de pessoas por sala (configurável pela variável MAX_PARTICIPANTS).
// A mídia é P2P em malha: quem transmite envia uma cópia para cada espectador,
// então valores bem acima de ~10 pedem uma arquitetura com SFU.
const DEFAULT_MAX_PARTICIPANTS = 10;
const MAX_PARTICIPANTS = (() => {
  const value = Number(process.env.MAX_PARTICIPANTS);
  return Number.isInteger(value) && value >= 2 ? value : DEFAULT_MAX_PARTICIPANTS;
})();

io.on("connection", (socket) => {
  socket.on("room:join", (roomId: string, callback) => {
    if (
      typeof roomId !== "string" ||
      !/^[a-zA-Z0-9_-]{1,50}$/.test(roomId)
    ) {
      callback({ error: "Código de sala inválido." });
      return;
    }

    let room = rooms.get(roomId);

    if (room && room.participants.size >= MAX_PARTICIPANTS) {
      callback({ error: "Sala cheia." });
      return;
    }

    if (!room) {
      room = {
        hostId: socket.id,
        participants: new Set(),
        sharers: new Set()
      };
      rooms.set(roomId, room);
    }

    room.participants.add(socket.id);
    socket.join(roomId);

    callback({
      roomId,
      hostId: room.hostId,
      selfId: socket.id,
      maxParticipants: MAX_PARTICIPANTS,
      participants: [...room.participants],
      sharers: [...room.sharers]
    });

    socket.to(roomId).emit("room:user-joined", {
      userId: socket.id
    });
  });

  socket.on("signal", ({ roomId, to, data }) => {
    const room = rooms.get(roomId);

    if (
      !room ||
      !room.participants.has(socket.id) ||
      !room.participants.has(to)
    ) {
      return;
    }

    io.to(to).emit("signal", {
      from: socket.id,
      data
    });
  });

  // Qualquer participante pode transmitir; o servidor só mantém a lista
  // de quem está transmitindo e avisa a sala. A mídia continua ponto a ponto.
  socket.on("share:started", (roomId: string) => {
    const room = rooms.get(roomId);

    if (!room || !room.participants.has(socket.id)) return;

    room.sharers.add(socket.id);
    socket.to(roomId).emit("share:started", { userId: socket.id });
  });

  socket.on("share:stopped", (roomId: string) => {
    const room = rooms.get(roomId);

    if (!room || !room.participants.has(socket.id)) return;

    room.sharers.delete(socket.id);
    socket.to(roomId).emit("share:stopped", { userId: socket.id });
  });

  socket.on("disconnect", () => {
    for (const [roomId, room] of rooms) {
      if (!room.participants.has(socket.id)) continue;

      room.participants.delete(socket.id);

      if (room.sharers.delete(socket.id)) {
        socket.to(roomId).emit("share:stopped", { userId: socket.id });
      }

      socket.to(roomId).emit("room:user-left", {
        userId: socket.id
      });

      if (room.hostId === socket.id) {
        io.to(roomId).emit("room:closed", { roomId });
        rooms.delete(roomId);
      } else if (room.participants.size === 0) {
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

type IceServer = {
  urls: string | string[];
  username?: string;
  credential?: string;
};

// STUN usado quando o TURN não está configurado ou a Cloudflare está indisponível.
const FALLBACK_ICE_SERVERS: IceServer[] = [
  { urls: "stun:stun.cloudflare.com:3478" }
];

// Navegadores bloqueiam a porta 53; manter essa URL só atrasa o ICE (timeout).
function isBrowserSafeIceUrl(url: string) {
  return !/^(stun|turns?):[^/?]*:53(\?|$)/.test(url);
}

async function fetchCloudflareIceServers(): Promise<IceServer[]> {
  const response = await fetch(
    `https://rtc.live.cloudflare.com/v1/turn/keys/${TURN_KEY_ID}/credentials/generate-ice-servers`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TURN_KEY_API_TOKEN}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ ttl: TURN_CREDENTIAL_TTL_SECONDS }),
      signal: AbortSignal.timeout(5000)
    }
  );

  if (!response.ok) {
    throw new Error(`Cloudflare respondeu HTTP ${response.status}`);
  }

  const payload = (await response.json()) as { iceServers?: IceServer | IceServer[] };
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
const iceHits = new Map<string, { count: number; resetAt: number }>();

setInterval(() => {
  const now = Date.now();
  for (const [ip, hit] of iceHits) {
    if (hit.resetAt <= now) iceHits.delete(ip);
  }
}, ICE_RATE_WINDOW_MS).unref();

function allowIceRequest(ip: string) {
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
  console.warn(
    "[ICE] TURN_KEY_ID/TURN_KEY_API_TOKEN não configurados: usando apenas STUN."
  );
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
  } catch (err) {
    console.error("[ICE] Falha ao obter credenciais TURN:", err);
    // Degrada para STUN em vez de quebrar o compartilhamento.
    res.json({ iceServers: FALLBACK_ICE_SERVERS, turn: false });
  }
});
// ---------------------------------------------------------------------------
// Consumo mensal do Cloudflare TURN (indicador na interface)
// Docs: https://developers.cloudflare.com/realtime/turn/analytics/
//
// Usa a API GraphQL de analytics, que exige um token DIFERENTE do da TURN key:
// um API token com a permissão "Account Analytics: Read".
// ---------------------------------------------------------------------------
const CLOUDFLARE_ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID;
const CLOUDFLARE_ANALYTICS_TOKEN = process.env.CLOUDFLARE_ANALYTICS_TOKEN;
const TURN_FREE_TIER_GB = 1000;
const TURN_USAGE_CACHE_MS = 5 * 60 * 1000;

type TurnUsage =
  | {
      available: true;
      usedGb: number;
      limitGb: number;
      remainingGb: number;
      percent: number;
      updatedAt: string;
    }
  | { available: false };

let turnUsageCache: { value: Extract<TurnUsage, { available: true }>; fetchedAt: number } | null = null;
let turnUsageInFlight: Promise<Extract<TurnUsage, { available: true }>> | null = null;

async function fetchTurnUsage(): Promise<Extract<TurnUsage, { available: true }>> {
  const now = new Date();
  // Mês corrente (UTC) até hoje, que é o período da franquia gratuita.
  const dateFrom = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
    .toISOString()
    .slice(0, 10);
  const dateTo = now.toISOString().slice(0, 10);

  const query = `
    query TurnUsage($accountTag: String!, $dateFrom: Date!, $dateTo: Date!) {
      viewer {
        accounts(filter: { accountTag: $accountTag }) {
          callsTurnUsageAdaptiveGroups(
            filter: { date_geq: $dateFrom, date_leq: $dateTo }
            limit: 1
          ) {
            sum {
              egressBytes
            }
          }
        }
      }
    }
  `;

  const response = await fetch("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${CLOUDFLARE_ANALYTICS_TOKEN}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      query,
      variables: { accountTag: CLOUDFLARE_ACCOUNT_ID, dateFrom, dateTo }
    }),
    signal: AbortSignal.timeout(8000)
  });

  if (!response.ok) {
    throw new Error(`Cloudflare GraphQL respondeu HTTP ${response.status}`);
  }

  const payload = (await response.json()) as {
    errors?: { message: string }[] | null;
    data?: {
      viewer?: {
        accounts?: {
          callsTurnUsageAdaptiveGroups?: { sum?: { egressBytes?: number } }[];
        }[];
      };
    };
  };

  if (payload.errors?.length) {
    throw new Error(`Cloudflare GraphQL: ${payload.errors[0].message}`);
  }

  const groups = payload.data?.viewer?.accounts?.[0]?.callsTurnUsageAdaptiveGroups ?? [];
  const egressBytes = groups.reduce(
    (total, group) => total + (group.sum?.egressBytes ?? 0),
    0
  );

  const usedGb = egressBytes / 1e9;
  const remainingGb = Math.max(TURN_FREE_TIER_GB - usedGb, 0);

  return {
    available: true,
    usedGb: Number(usedGb.toFixed(3)),
    limitGb: TURN_FREE_TIER_GB,
    remainingGb: Number(remainingGb.toFixed(3)),
    percent: Math.min((usedGb / TURN_FREE_TIER_GB) * 100, 100),
    updatedAt: new Date().toISOString()
  };
}

app.get("/api/turn-usage", async (_req, res) => {
  res.setHeader("Cache-Control", "no-store");

  if (!CLOUDFLARE_ACCOUNT_ID || !CLOUDFLARE_ANALYTICS_TOKEN) {
    res.json({ available: false } satisfies TurnUsage);
    return;
  }

  // Responde do cache para não consultar a Cloudflare a cada visita.
  if (turnUsageCache && Date.now() - turnUsageCache.fetchedAt < TURN_USAGE_CACHE_MS) {
    res.json(turnUsageCache.value);
    return;
  }

  try {
    // Evita várias consultas simultâneas quando o cache expira.
    turnUsageInFlight ??= fetchTurnUsage().finally(() => {
      turnUsageInFlight = null;
    });

    const value = await turnUsageInFlight;
    turnUsageCache = { value, fetchedAt: Date.now() };
    res.json(value);
  } catch (err) {
    console.error("[USAGE] Falha ao obter consumo do TURN:", err);

    // Prefere o último valor conhecido (com o horário real dele) a esconder o indicador.
    res.json(turnUsageCache?.value ?? ({ available: false } satisfies TurnUsage));
  }
});

app.get("/health", (_req, res) => {
  res.json({ status: "ok", maxParticipants: MAX_PARTICIPANTS });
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