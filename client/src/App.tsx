import { useEffect, useRef, useState } from "react";
import type { CSSProperties, FormEvent } from "react";
import TurnUsage from "./TurnUsage";
import StagePlayer from "./StagePlayer";
import QualitySelect from "./QualitySelect";
import {
  applyCaptureConstraints,
  applyManualEncoding,
  perViewerBitrateCeiling,
  setSendingActive,
  startAdaptiveQuality,
  CAPTURE_FRAME_RATE,
  QUALITY_OPTIONS
} from "./quality";
import type { AdaptiveMonitor, Quality } from "./quality";
import { socket } from "./socket";
import "./App.css";

// Cada par de participantes pode ter duas conexões independentes:
// "out" (eu transmito para ele) e "in" (eu assisto à transmissão dele).
// Assim várias pessoas transmitem ao mesmo tempo sem conflito de negociação:
// quem transmite sempre cria a oferta e quem assiste sempre responde.
type Direction = "out" | "in";

// Papel de quem ENVIA a mensagem de sinalização.
type SignalRole = "sharer" | "viewer";

type SignalData = (
  | { type: "offer"; sdp: RTCSessionDescriptionInit }
  | { type: "answer"; sdp: RTCSessionDescriptionInit }
  | { type: "candidate"; candidate: RTCIceCandidateInit }
  // Espectador controla a transmissão que recebe (o vídeo só é enviado sob demanda):
  // "watch" = enviar/retomar, "pause" = parar de enviar mas manter a conexão,
  // "unwatch" = a conexão do espectador acabou (pode descartar).
  | { type: "watch" }
  | { type: "pause" }
  | { type: "unwatch" }
) & { role?: SignalRole };

// Usado até o servidor informar o limite real da sala (variável MAX_PARTICIPANTS).
const DEFAULT_MAX_PARTICIPANTS = 10;

// Se quem transmite não responder ao pedido para assistir, volta ao botão.
const WATCH_TIMEOUT_MS = 20_000;

function peerKey(direction: Direction, userId: string) {
  return `${direction}:${userId}`;
}

// Usado apenas até o backend responder (ou se ele estiver indisponível).
// Os servidores STUN/TURN reais (Cloudflare) vêm de /api/ice-servers.
const FALLBACK_ICE_SERVERS: RTCIceServer[] = [
  { urls: "stun:stun.cloudflare.com:3478" }
];

// As credenciais TURN duram 24h no backend; renovamos bem antes disso.
const ICE_REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;

// Convites usam "/?room=CODIGO". Sem React Router: a URL é ajustada com a History API,
// sem recarregar a página.
function getRoomFromUrl() {
  return new URLSearchParams(window.location.search).get("room")?.trim() ?? "";
}

function setRoomInUrl(roomId: string) {
  const url = new URL(window.location.href);
  if (url.searchParams.get("room") === roomId) return;

  url.search = "";
  url.hash = "";
  url.searchParams.set("room", roomId);
  window.history.replaceState(null, "", url);
}

function clearRoomFromUrl() {
  if (!window.location.search && !window.location.hash) return;
  window.history.replaceState(null, "", window.location.pathname);
}

// Tempo que esperamos uma conexão "failed" se recuperar antes de descartá-la.
const PEER_FAILED_GRACE_MS = 15_000;

async function fetchIceServers(): Promise<RTCIceServer[] | null> {
  try {
    const serverUrl = String(import.meta.env.VITE_SERVER_URL).replace(/\/+$/, "");
    const response = await fetch(`${serverUrl}/api/ice-servers`, {
      cache: "no-store",
      signal: AbortSignal.timeout(6000)
    });

    if (!response.ok) throw new Error(`HTTP ${response.status}`);

    const data = await response.json();

    if (!Array.isArray(data.iceServers) || data.iceServers.length === 0) {
      throw new Error("Resposta sem iceServers");
    }

    console.log(
      data.turn
        ? "[ICE] STUN + TURN (Cloudflare) carregados"
        : "[ICE] Backend sem TURN: usando apenas STUN"
    );

    return data.iceServers as RTCIceServer[];
  } catch (err) {
    console.warn("[ICE] Não foi possível obter servidores ICE:", err);
    return null;
  }
}

// Útil para conferir no console se a conexão está usando "relay" (TURN).
async function logSelectedCandidate(userId: string, pc: RTCPeerConnection) {
  try {
    const stats = await pc.getStats();
    let pair: RTCStats | undefined;

    stats.forEach((report) => {
      if (
        report.type === "transport" &&
        (report as { selectedCandidatePairId?: string }).selectedCandidatePairId
      ) {
        pair = stats.get(
          (report as { selectedCandidatePairId: string }).selectedCandidatePairId
        );
      }
    });

    if (!pair) {
      stats.forEach((report) => {
        if (
          report.type === "candidate-pair" &&
          (report as { state?: string }).state === "succeeded" &&
          (report as { nominated?: boolean }).nominated
        ) {
          pair = report;
        }
      });
    }

    const local = stats.get(
      (pair as { localCandidateId?: string } | undefined)?.localCandidateId ?? ""
    ) as { candidateType?: string; protocol?: string } | undefined;

    console.log(
      `[WebRTC] Conexão com ${userId}: candidato ${local?.candidateType ?? "?"} (${local?.protocol ?? "?"})`
    );
  } catch {
    // As estatísticas aqui são apenas para diagnóstico.
  }
}

export default function App() {
  const [roomId, setRoomId] = useState("");
  const [inputRoom, setInputRoom] = useState("");
  const [joined, setJoined] = useState(false);
  const [hostId, setHostId] = useState("");
  const [selfId, setSelfId] = useState("");
  const [participants, setParticipants] = useState<string[]>([]);
  // Transmissões recebidas, por id de quem transmite.
  const [streams, setStreams] =
    useState<Record<string, MediaStream>>({});
  // Quem está transmitindo na sala (inclusive antes do vídeo chegar).
  const [sharers, setSharers] = useState<string[]>([]);
  const [sharing, setSharing] = useState(false);
  const [error, setError] = useState("");
  const [quality, setQuality] = useState<Quality>("auto");
  // Degrau atual da qualidade automática para cada espectador.
  const [autoLevels, setAutoLevels] = useState<Record<string, string>>({});
  const [watching, setWatching] = useState<Record<string, boolean>>({});
  const [maxParticipants, setMaxParticipants] = useState(DEFAULT_MAX_PARTICIPANTS);


  const screenRef = useRef<MediaStream | null>(null);
  // Chave: "out:<id>" ou "in:<id>" (ver peerKey).
  const peers = useRef(new Map<string, RTCPeerConnection>());
  const roomRef = useRef("");
  const hostRef = useRef("");
  const selfRef = useRef("");
  const sharingRef = useRef(false);
  const qualityRef = useRef<Quality>("auto");
  const makingOffer = useRef<Map<string, boolean>>(new Map());
  const pendingCandidates =
    useRef(new Map<string, RTCIceCandidateInit[]>());
  const iceServersRef = useRef<RTCIceServer[]>(FALLBACK_ICE_SERVERS);
  const iceRestartTried = useRef(new Set<string>());
  const failedTimers = useRef(new Map<string, number>());
  const adaptiveMonitors = useRef(new Map<string, AdaptiveMonitor>());
  const watchTimers = useRef(new Map<string, number>());
  // Incrementa a cada entrada/saída; respostas de uma sessão antiga são ignoradas.
  const sessionRef = useRef(0);
  // Quem transmite: espectadores que fecharam a transmissão (conexão mantida, envio pausado).
  const pausedViewers = useRef(new Set<string>());

  function clearWatchTimer(userId: string) {
    const timer = watchTimers.current.get(userId);

    if (timer !== undefined) {
      window.clearTimeout(timer);
      watchTimers.current.delete(userId);
    }
  }

  // Quantos espectadores recebem a minha transmissão agora (pausados não contam).
  function outgoingViewers() {
    let count = 0;
    for (const key of peers.current.keys()) {
      if (key.startsWith("out:") && !pausedViewers.current.has(key.slice(4))) count += 1;
    }
    return count;
  }

  // Bitrate máximo por espectador: o orçamento de upload dividido entre eles.
  function viewerCeiling() {
    return perViewerBitrateCeiling(outgoingViewers());
  }

  // Na qualidade manual reaplica o teto quando o número de espectadores muda.
  // (Na automática o monitor de cada conexão já relê o teto a cada amostra.)
  function rebalanceOutgoing() {
    const selected = qualityRef.current;
    if (selected === "auto") return;

    const ceiling = viewerCeiling();

    for (const [key, pc] of peers.current) {
      if (
        key.startsWith("out:") &&
        !pausedViewers.current.has(key.slice(4)) &&
        pc.connectionState === "connected"
      ) {
        void applyManualEncoding(pc, selected, ceiling);
      }
    }
  }

  function sendSignal(to: string, direction: Direction, data: SignalData) {
    // Desconectado, o socket.io guardaria a mensagem para a próxima sessão.
    if (!socket.connected || !roomRef.current) return;

    socket.emit("signal", {
      roomId: roomRef.current,
      to,
      data: { ...data, role: direction === "out" ? "sharer" : "viewer" }
    });
  }

  function clearFailedTimer(key: string) {
    const timer = failedTimers.current.get(key);

    if (timer !== undefined) {
      window.clearTimeout(timer);
      failedTimers.current.delete(key);
    }
  }

  function stopAdaptive(userId: string) {
    adaptiveMonitors.current.get(userId)?.stop();
    adaptiveMonitors.current.delete(userId);

    setAutoLevels((old) => {
      if (!(userId in old)) return old;
      const next = { ...old };
      delete next[userId];
      return next;
    });
  }

  // Aplica a qualidade escolhida à conexão de envio para um espectador.
  function applyQualityToPeer(userId: string) {
    const pc = peers.current.get(peerKey("out", userId));
    stopAdaptive(userId);

    if (!pc || pc.connectionState !== "connected") return;

    // Espectador fechou a transmissão: nada é enviado, nada a ajustar.
    if (pausedViewers.current.has(userId)) {
      void setSendingActive(pc, false);
      return;
    }

    const selected = qualityRef.current;

    if (selected === "auto") {
      const monitor = startAdaptiveQuality(
        pc,
        () => screenRef.current?.getVideoTracks()[0]?.getSettings().height ?? 0,
        viewerCeiling,
        (label) => setAutoLevels((old) => old[userId] === label ? old : { ...old, [userId]: label })
      );

      adaptiveMonitors.current.set(userId, monitor);
    } else {
      void applyManualEncoding(pc, selected, viewerCeiling());
    }
  }

  // Quem transmite: reinicia o ICE (nova oferta com iceRestart) quando a conexão falha.
  async function restartIceTo(userId: string) {
    const key = peerKey("out", userId);
    const pc = peers.current.get(key);

    if (
      !pc ||
      makingOffer.current.get(key) ||
      pc.signalingState !== "stable"
    ) {
      return;
    }

    makingOffer.current.set(key, true);

    try {
      pc.restartIce();

      const offer = await pc.createOffer({ iceRestart: true });
      await pc.setLocalDescription(offer);

      sendSignal(userId, "out", {
        type: "offer",
        sdp: pc.localDescription!,
      });
    } catch (err) {
      console.error("Erro ao reiniciar ICE:", err);
    } finally {
      makingOffer.current.set(key, false);
    }
  }

  function closePeer(userId: string, direction: Direction) {
    const key = peerKey(direction, userId);
    const existed = peers.current.has(key);

    peers.current.get(key)?.close();
    peers.current.delete(key);
    makingOffer.current.delete(key);
    pendingCandidates.current.delete(key);
    iceRestartTried.current.delete(key);
    clearFailedTimer(key);

    if (direction === "out") {
      stopAdaptive(userId);
      pausedViewers.current.delete(userId);
      // Um espectador a menos: sobra orçamento de upload para os outros.
      rebalanceOutgoing();
      return;
    }

    clearWatchTimer(userId);

    // Avisa quem transmite para liberar o upload na hora (sem esperar o ICE expirar).
    if (existed && socket.connected && roomRef.current) {
      sendSignal(userId, "in", { type: "unwatch" });
    }

    setWatching((old) => {
      if (!(userId in old)) return old;
      const next = { ...old };
      delete next[userId];
      return next;
    });

    setStreams((old) => {
      if (!(userId in old)) return old;
      const next = { ...old };
      delete next[userId];
      return next;
    });
  }

  // Espectador: pede a transmissão de `userId` (o vídeo só é enviado a partir daqui).
  // Se a conexão já existe (a pessoa tinha fechado a transmissão), só pede para retomar.
  function watchSharer(userId: string) {
    const existing = peers.current.get(peerKey("in", userId));

    // Conexão de recebimento que caiu é descartada antes de pedir de novo.
    if (existing && existing.connectionState !== "connected") closePeer(userId, "in");

    setWatching((old) => ({ ...old, [userId]: true }));
    console.log("[WebRTC] Pedindo a transmissão de:", userId);
    sendSignal(userId, "in", { type: "watch" });

    clearWatchTimer(userId);
    watchTimers.current.set(userId, window.setTimeout(() => {
      watchTimers.current.delete(userId);

      const pc = peers.current.get(peerKey("in", userId));
      if (pc?.connectionState === "connected") return;

      // Sem conexão ainda, o closePeer não avisaria quem transmite.
      if (!pc) sendSignal(userId, "in", { type: "unwatch" });
      // Também limpa o estado "assistindo" e volta ao botão.
      closePeer(userId, "in");
      setError("A transmissão não respondeu. Tente assistir novamente.");
    }, WATCH_TIMEOUT_MS));
  }

  // Espectador: fecha a transmissão de `userId` só para mim. Continuo na sala, a
  // conexão e o stream são mantidos (reabrir é instantâneo) e quem transmite apenas
  // pausa o envio para mim; os outros espectadores não são afetados.
  function stopWatching(userId: string) {
    clearWatchTimer(userId);

    setWatching((old) => {
      if (!(userId in old)) return old;
      const next = { ...old };
      delete next[userId];
      return next;
    });

    console.log("[WebRTC] Parando de assistir:", userId);
    sendSignal(userId, "in", { type: "pause" });
  }

  function removeParticipant(userId: string) {
    closePeer(userId, "out");
    closePeer(userId, "in");

    setParticipants((old) =>
      old.filter((id) => id !== userId)
    );
    setSharers((old) => old.filter((id) => id !== userId));
    setWatching((old) => {
      if (!(userId in old)) return old;
      const next = { ...old };
      delete next[userId];
      return next;
    });
  }

  function createPeer(userId: string, direction: Direction) {
    const key = peerKey(direction, userId);
    const existing = peers.current.get(key);
    if (existing) return existing;

    const pc = new RTCPeerConnection({
      iceServers: iceServersRef.current
    });
    peers.current.set(key, pc);

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        sendSignal(userId, direction, {
          type: "candidate",
          candidate: event.candidate.toJSON()
        });
      }
    };

    if (direction === "in") {
      pc.ontrack = (event) => {
        const stream = event.streams[0];

        if (!stream) {
          console.warn(
            "[WebRTC] Nenhum stream recebido de:",
            userId
          );
          return;
        }

        console.log(
          "[WebRTC] Stream recebido de:",
          userId,
          stream.getTracks().map((track) => ({
            kind: track.kind,
            readyState: track.readyState,
          }))
        );

        setStreams((old) => ({
          ...old,
          [userId]: stream,
        }));
        setSharers((old) => old.includes(userId) ? old : [...old, userId]);
      };
    }

    pc.onconnectionstatechange = () => {
      if (peers.current.get(key) !== pc) return;

      if (pc.connectionState === "connected") {
        clearFailedTimer(key);
        iceRestartTried.current.delete(key);
        void logSelectedCandidate(userId, pc);

        if (direction === "out") {
          applyQualityToPeer(userId);
          rebalanceOutgoing();
        } else {
          clearWatchTimer(userId);
        }
        return;
      }

      if (pc.connectionState === "closed") {
        closePeer(userId, direction);
        return;
      }

      if (pc.connectionState === "failed") {
        // Uma tentativa de reiniciar o ICE antes de desistir (só quem transmite oferta).
        if (direction === "out" && sharingRef.current && !iceRestartTried.current.has(key)) {
          iceRestartTried.current.add(key);
          void restartIceTo(userId);
        }

        if (!failedTimers.current.has(key)) {
          const timer = window.setTimeout(() => {
            failedTimers.current.delete(key);

            if (
              peers.current.get(key) === pc &&
              pc.connectionState !== "connected"
            ) {
              closePeer(userId, direction);
            }
          }, PEER_FAILED_GRACE_MS);

          failedTimers.current.set(key, timer);
        }
      }
    };

    return pc;
  }

  async function flushCandidates(
    key: string,
    pc: RTCPeerConnection
  ) {
    const candidates =
      pendingCandidates.current.get(key) ?? [];

    pendingCandidates.current.delete(key);

    for (const candidate of candidates) {
      await pc.addIceCandidate(candidate);
    }
  }

  async function offerTo(userId: string) {
    if (!screenRef.current || userId === selfRef.current) return;

    const key = peerKey("out", userId);
    const pc = createPeer(userId, "out");

    // Evita iniciar outra negociação simultaneamente.
    if (
      makingOffer.current.get(key) ||
      pc.signalingState !== "stable"
    ) {
      return;
    }

    makingOffer.current.set(key, true);

    try {
      const senders = pc.getSenders();

      for (const track of screenRef.current.getTracks()) {
        const alreadyAdded = senders.some(
          (sender) => sender.track?.id === track.id
        );

        if (!alreadyAdded) {
          pc.addTrack(track, screenRef.current);
        }
      }

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);

      sendSignal(userId, "out", {
        type: "offer",
        sdp: pc.localDescription!,
      });
    } catch (err) {
      console.error("Erro ao criar oferta:", err);
    } finally {
      makingOffer.current.set(key, false);
    }
  }

  // Descobre a qual conexão local a mensagem pertence.
  function directionFor(from: string, data: SignalData): Direction {
    const role =
      data.role ??
      (data.type === "offer"
        ? "sharer"
        : data.type === "answer"
          ? "viewer"
          : peers.current.has(peerKey("in", from)) ? "sharer" : "viewer");

    return role === "sharer" ? "in" : "out";
  }

  async function handleSignal(
    from: string,
    data: SignalData
  ) {
    const session = sessionRef.current;

    // Pedidos de espectadores (só fazem sentido para quem está transmitindo).
    if (data.type === "watch") {
      console.log("[WebRTC] Pedido para assistir recebido de:", from, sharingRef.current ? "" : "(ignorado: não estou transmitindo)");
      if (!sharingRef.current) return;

      const key = peerKey("out", from);
      const existing = peers.current.get(key);
      pausedViewers.current.delete(from);

      // Espectador que tinha fechado a transmissão: só retoma o envio (sem renegociar).
      if (existing && existing.connectionState === "connected") {
        await setSendingActive(existing, true);
        applyQualityToPeer(from);
        rebalanceOutgoing();
        return;
      }

      // Ainda conectando: o pedido já está sendo atendido (desfaz uma pausa recente).
      if (existing && (existing.connectionState === "new" || existing.connectionState === "connecting")) {
        await setSendingActive(existing, true);
        return;
      }

      // Conexão antiga que falhou é descartada.
      closePeer(from, "out");
      await offerTo(from);
      return;
    }

    if (data.type === "pause") {
      const pc = peers.current.get(peerKey("out", from));
      if (!pc) return;

      // Mantém a conexão; só para de codificar e enviar para este espectador.
      pausedViewers.current.add(from);
      stopAdaptive(from);
      await setSendingActive(pc, false);
      rebalanceOutgoing();
      return;
    }

    if (data.type === "unwatch") {
      closePeer(from, "out");
      return;
    }

    const direction = directionFor(from, data);
    const key = peerKey(direction, from);

    try {
      if (data.type === "offer") {
        const pc = createPeer(from, "in");

        if (pc.signalingState !== "stable") {
          console.warn(
            "Oferta recebida durante outra negociação:",
            pc.signalingState
          );
          return;
        }

        await pc.setRemoteDescription(data.sdp);
        await flushCandidates(key, pc);

        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);

        sendSignal(from, "in", {
          type: "answer",
          sdp: pc.localDescription!,
        });
      } else if (data.type === "answer") {
        const pc = peers.current.get(key);

        if (!pc || pc.signalingState !== "have-local-offer") {
          console.warn(
            "Resposta recebida fora de ordem:",
            pc?.signalingState
          );
          return;
        }

        await pc.setRemoteDescription(data.sdp);
        await flushCandidates(key, pc);
      } else if (data.type === "candidate") {
        const pc = peers.current.get(key);

        if (pc?.remoteDescription) {
          await pc.addIceCandidate(data.candidate);
        } else {
          const list =
            pendingCandidates.current.get(key) ?? [];

          list.push(data.candidate);
          pendingCandidates.current.set(key, list);
        }
      }
    } catch (err) {
      console.error("Erro na conexão WebRTC:", err);
      // Uma negociação interrompida pela saída da sala não é erro para o usuário.
      if (session === sessionRef.current && roomRef.current) {
        setError("Não foi possível estabelecer a conexão.");
      }
    }
  }

  useEffect(() => {
    function onSignal(message: {
      from: string;
      data: SignalData;
    }) {
      void handleSignal(message.from, message.data);
    }

    function onUserJoined(message: { userId: string }) {
      setParticipants((old) =>
        old.includes(message.userId)
          ? old
          : [...old, message.userId]
      );
      // A transmissão só é enviada quando a pessoa clicar em "Assistir".
    }

    function onShareStarted(message: { userId: string }) {
      setSharers((old) =>
        old.includes(message.userId) ? old : [...old, message.userId]
      );
    }

    function onShareStopped(message?: { userId?: string }) {
      const userId = message?.userId;

      // Servidor antigo (sem id): encerra todas as transmissões recebidas.
      const stopped = userId
        ? [userId]
        : [...peers.current.keys()]
          .filter((key) => key.startsWith("in:"))
          .map((key) => key.slice(3));

      for (const id of stopped) {
        closePeer(id, "in");
      }

      setSharers((old) => old.filter((id) => !stopped.includes(id)));
      setWatching((old) => {
        const next = { ...old };
        for (const id of stopped) delete next[id];
        return next;
      });
    }

    function onUserLeft(message: { userId: string }) {
      removeParticipant(message.userId);
    }

    function onRoomClosed(message?: { roomId?: string }) {
      // Ignora avisos de uma sala que não é mais a atual (ou se já saí).
      if (!roomRef.current) return;
      if (message?.roomId && message.roomId !== roomRef.current) return;

      leaveRoom("O anfitrião encerrou a sala.");
    }

    function onDisconnect(reason: string) {
      // "io client disconnect" = saída intencional (leaveRoom).
      if (reason === "io client disconnect" || !roomRef.current) return;

      leaveRoom("A conexão com o servidor caiu. Entre na sala novamente.");
    }

    socket.on("share:started", onShareStarted);
    socket.on("share:stopped", onShareStopped);
    socket.on("signal", onSignal);
    socket.on("room:user-joined", onUserJoined);
    socket.on("room:user-left", onUserLeft);
    socket.on("room:closed", onRoomClosed);
    socket.on("disconnect", onDisconnect);

    return () => {
      socket.off("share:started", onShareStarted);
      socket.off("share:stopped", onShareStopped);
      socket.off("signal", onSignal);
      socket.off("room:user-joined", onUserJoined);
      socket.off("room:user-left", onUserLeft);
      socket.off("room:closed", onRoomClosed);
      socket.off("disconnect", onDisconnect);
    };
  });


  async function captureScreen(selected: Quality) {
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio: true,
    });

    const videoTrack = stream.getVideoTracks()[0];

    await applyCaptureConstraints(videoTrack, selected);

    console.log("Qualidade selecionada:", selected);
    console.log("Configurações reais da captura:", videoTrack.getSettings());

    screenRef.current = stream;
    return stream;
  }

  // Troca a qualidade a qualquer momento, inclusive durante a transmissão,
  // sem renegociar as conexões.
  function changeQuality(next: Quality) {
    setQuality(next);
    qualityRef.current = next;

    const track = screenRef.current?.getVideoTracks()[0];
    if (!sharingRef.current || !track) return;

    void applyCaptureConstraints(track, next).then(() => {
      for (const key of peers.current.keys()) {
        if (key.startsWith("out:")) applyQualityToPeer(key.slice(4));
      }
    });
  }


  async function toggleFullscreen(element: HTMLElement | null) {
    if (!element) return;

    try {
      if (document.fullscreenElement === element) {
        await document.exitFullscreen();
      } else {
        await element.requestFullscreen();
      }
    } catch (err) {
      console.warn("Tela cheia indisponível:", err);
    }
  }

  async function joinRoom(id: string) {
    // Cada tentativa de entrar é uma "sessão". Se o usuário sair (ou outra entrada
    // começar) enquanto esta ainda espera a rede, ela é abandonada.
    const session = ++sessionRef.current;
    setError("");

    if (!socket.connected) {
      socket.connect();
    }

    if (!socket.connected) {
      try {
        await new Promise<void>((resolve, reject) => {
          socket.once("connect", () => resolve());
          socket.once("connect_error", () =>
            reject(new Error("Não foi possível conectar ao servidor."))
          );
        });
      } catch (err) {
        if (session === sessionRef.current) {
          console.error(err);
          setError("Não foi possível conectar ao servidor.");
        }
        return;
      }
    }

    // Precisa estar pronto antes de qualquer RTCPeerConnection ser criado.
    const iceServers = await fetchIceServers();
    if (iceServers) iceServersRef.current = iceServers;

    // Não envia o pedido se a sessão foi abandonada ou o socket caiu: o socket.io
    // guardaria a mensagem e a enviaria na próxima conexão, colocando o usuário
    // de volta na sala antiga sem ele saber.
    if (session !== sessionRef.current || !socket.connected) return;

    socket.emit("room:join", id, (result: {
      error?: string;
      roomId: string;
      hostId: string;
      selfId: string;
      participants: string[];
      sharers?: string[];
      maxParticipants?: number;
    }) => {
      if (session !== sessionRef.current) return;

      if (result.error) {
        setError(result.error);
        return;
      }

      // A URL passa a refletir a sala atual (recarregar a página volta para ela).
      setRoomInUrl(result.roomId);

      roomRef.current = result.roomId;
      hostRef.current = result.hostId;
      selfRef.current = result.selfId;

      setRoomId(result.roomId);
      setHostId(result.hostId);
      setSelfId(result.selfId);
      setParticipants(result.participants);
      setSharers(result.sharers ?? []);
      if (result.maxParticipants) setMaxParticipants(result.maxParticipants);
      setJoined(true);
    });
  }


  async function createRoom() {
    try {
      const serverUrl = import.meta.env.VITE_SERVER_URL.replace(/\/+$/, "");
      const response = await fetch(`${serverUrl}/api/rooms/new`);

      if (!response.ok) {
        throw new Error("Erro ao criar sala");
      }

      const data = await response.json();

      if (!data.roomId) {
        throw new Error("ID da sala não recebido");
      }

      await joinRoom(data.roomId);
    } catch (error) {
      console.error("Erro ao criar sala:", error);
      setError("Não foi possível criar a sala.");
    }
  }

  function submitJoin(event: FormEvent) {
    event.preventDefault();
    void joinRoom(inputRoom.trim());
  }


  async function startSharing() {
    if (sharingRef.current) return;

    try {
      const stream = await captureScreen(qualityRef.current);

      console.log("Faixas de vídeo:", stream.getVideoTracks().length);
      console.log("Faixas de áudio:", stream.getAudioTracks().length);

      if (stream.getAudioTracks().length === 0) {
        console.warn(
          "Nenhuma faixa de áudio foi capturada. Confira as opções de compartilhamento."
        );
      }

      screenRef.current = stream;

      sharingRef.current = true;
      setSharing(true);
      setError("");

      stream.getVideoTracks()[0].onended = stopSharing;

      // Ninguém recebe vídeo ainda: cada espectador pede ao clicar em "Assistir".
      socket.emit("share:started", roomRef.current);
    } catch (err) {
      console.error(err);
      setError("Compartilhamento cancelado ou indisponível.");
    }
  }

  // Para apenas a MINHA transmissão; as transmissões dos outros continuam.
  function stopSharing() {
    if (roomRef.current && sharingRef.current) {
      socket.emit("share:stopped", roomRef.current);
    }

    screenRef.current?.getTracks().forEach((track) => {
      track.stop();
    });

    screenRef.current = null;
    sharingRef.current = false;
    setSharing(false);

    for (const key of [...peers.current.keys()]) {
      if (key.startsWith("out:")) closePeer(key.slice(4), "out");
    }
  }

  // Sai da sala (pelo botão, porque o anfitrião encerrou ou porque a conexão caiu) e
  // volta a página inicial ao estado original. `notice` só é usado quando a saída não
  // foi escolhida pelo usuário, para explicar o motivo; some na próxima ação.
  function leaveRoom(notice = "") {
    // Invalida entradas em andamento e respostas atrasadas da sessão anterior.
    sessionRef.current += 1;

    stopSharing();
    peers.current.forEach((pc) => pc.close());
    peers.current.clear();
    makingOffer.current.clear();
    pendingCandidates.current.clear();
    iceRestartTried.current.clear();
    failedTimers.current.forEach((timer) => window.clearTimeout(timer));
    failedTimers.current.clear();
    adaptiveMonitors.current.forEach((monitor) => monitor.stop());
    adaptiveMonitors.current.clear();
    watchTimers.current.forEach((timer) => window.clearTimeout(timer));
    watchTimers.current.clear();
    pausedViewers.current.clear();

    socket.disconnect();
    // O socket.io não descarta o que estava na fila ao desconectar: sem isso, uma
    // mensagem da sala antiga (ex.: "room:join") seria enviada na próxima conexão.
    socket.sendBuffer = [];
    socket.receiveBuffer = [];

    roomRef.current = "";
    hostRef.current = "";
    selfRef.current = "";
    qualityRef.current = "auto";

    setJoined(false);
    setParticipants([]);
    setStreams({});
    setSharers([]);
    setWatching({});
    setAutoLevels({});
    setRoomId("");
    setHostId("");
    setSelfId("");
    setQuality("auto");

    // Página inicial limpa: "/" sem ?room=, campo vazio e só o aviso desta saída.
    clearRoomFromUrl();
    setInputRoom("");
    setError(notice);
  }


  // Renova as credenciais TURN antes de expirarem e aplica nas conexões abertas.
  useEffect(() => {
    if (!joined) return;

    const interval = window.setInterval(async () => {
      const iceServers = await fetchIceServers();
      if (!iceServers) return;

      iceServersRef.current = iceServers;

      peers.current.forEach((pc) => {
        try {
          pc.setConfiguration({ ...pc.getConfiguration(), iceServers });
        } catch (err) {
          console.warn("[ICE] Falha ao atualizar configuração:", err);
        }
      });
    }, ICE_REFRESH_INTERVAL_MS);

    return () => window.clearInterval(interval);
  }, [joined]);

  // Link de convite (/?room=CODIGO): entra direto na sala.
  useEffect(() => {
    const room = getRoomFromUrl();

    if (room) {
      setInputRoom(room);
      void joinRoom(room);
    }
  },
  []);


  if (!joined) {
    return (
      <div className="app-shell home-shell">
        <header className="topbar">
          <div className="brand"><div className="brand__mark"><span /><span /></div><span className="brand__name">JanjaShare</span></div>
          <span className="home-tag">Compartilhamento em tempo real</span>
        </header>
        <main className="home-main">
          <section className="home-card">
            <div className="home-icon"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8M12 17v4"/></svg></div>
            <p className="eyebrow">SIMPLES. RÁPIDO. AO VIVO.</p>
            <h1>Compartilhe sua tela<br /><span>com quem importa.</span></h1>
            <p className="home-description">Crie uma sala e convide outras pessoas para assistir à sua tela em tempo real.</p>
            <button className="button button--primary home-create" onClick={() => void createRoom()}>＋ Criar nova sala</button>
            <div className="home-divider"><span />ou entre em uma sala<span /></div>
            <form className="join-form" onSubmit={submitJoin}>
              <input placeholder="Digite o código da sala" value={inputRoom} onChange={(e) => setInputRoom(e.target.value)} required />
              <button className="button button--secondary" type="submit">Entrar</button>
            </form>
            {error && <p className="error">{error}</p>}
            <p className="home-footnote">Até {maxParticipants} participantes por sala · Sem instalação</p>
          </section>
        </main>
      </div>
    );
  }

  function participantName(id: string) {
    return id === selfId ? "Você" : `Participante ${id.slice(0, 4)}`;
  }

  // Uma "tile" por transmissão: a minha (prévia) e a de cada participante que transmite.
  const remoteSharers = participants.filter(
    (id) => id !== selfId && (sharers.includes(id) || !!streams[id])
  );
  for (const id of Object.keys(streams)) {
    if (!remoteSharers.includes(id)) remoteSharers.push(id);
  }

  const isSharingScreen = sharing && !!screenRef.current;
  const tileCount = remoteSharers.length + (isSharingScreen ? 1 : 0);
  const gridColumns = tileCount <= 1 ? 1 : tileCount <= 4 ? 2 : tileCount <= 9 ? 3 : 4;
  const gridRows = Math.max(1, Math.ceil(tileCount / gridColumns));
  const compactTiles = tileCount > 1;

  const qualityLabel =
    QUALITY_OPTIONS.find((option) => option.value === quality)?.label ?? quality;

  // Na qualidade automática, mostra o(s) degrau(s) em uso pelos espectadores.
  const autoHeights = [...new Set(Object.values(autoLevels))]
    .sort((a, b) => parseInt(a) - parseInt(b));
  const autoDetail =
    quality === "auto" && sharing && autoHeights.length > 0
      ? autoHeights.length === 1
        ? autoHeights[0]
        : `${autoHeights[0]}–${autoHeights[autoHeights.length - 1]}`
      : undefined;

  const shareButton = (
    <button className={`button ${sharing ? "button--secondary" : "button--primary"}`} onClick={() => sharing ? stopSharing() : void startSharing()}>{sharing ? "■ Parar compartilhamento" : "▣ Compartilhar tela"}</button>
  );

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand"><div className="brand__mark"><span /><span /></div><span className="brand__name">JanjaShare</span></div>
        <div className="room-meta"><span className="room-meta__label">Sala</span><strong>{roomId}</strong></div>
        <div className="topbar__actions">
          <div className={`connection ${socket.connected ? "is-online" : "is-offline"}`}><span className="connection__dot" /><span>{socket.connected ? "Conectado" : "Desconectado"}</span></div>
          <button className="button button--ghost" onClick={() => void navigator.clipboard.writeText(`${window.location.origin}/?room=${roomId}`)} title="Copiar link">⌁ <span className="copy-label">Copiar link</span></button>
        </div>
      </header>

      <main className="main">
        <section className="workspace">
          <div className="toolbar">
            <QualitySelect value={quality} onChange={changeQuality} detail={autoDetail} />
            <div className="toolbar__actions">
              {shareButton}
              <button className="button button--danger" onClick={() => leaveRoom()}>↪ <span className="leave-label">Sair da sala</span></button>
            </div>
          </div>

          <div className={`stage${tileCount > 0 ? " stage--playing stage--grid" : ""}`}>
            {tileCount > 0 ? (
              <div
                className={`stage-grid${compactTiles ? " stage-grid--multi" : ""}`}
                data-count={tileCount}
                style={{ "--cols": gridColumns, "--rows": gridRows } as CSSProperties}
              >
                {isSharingScreen && (
                  <div className="stage-tile" key="local">
                    <StagePlayer muted sublabel="Sua tela" onToggleFullscreen={toggleFullscreen} attach={(el) => { if (el && screenRef.current && el.srcObject !== screenRef.current) el.srcObject = screenRef.current; }} />
                  </div>
                )}

                {remoteSharers.map((id) => {
                  const stream = streams[id];
                  const name = participantName(id);
                  const sublabel = id === hostId ? `${name} · Anfitrião` : name;

                  return (
                    <div className="stage-tile" key={id}>
                      {!watching[id] ? (
                        <div className={`empty-state transmission-state${compactTiles ? " empty-state--compact" : ""}`}>
                          <div className="empty-state__icon empty-state__icon--live"><svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8M12 17v4"/></svg><span className="live-dot" /></div>
                          <div><h1>Transmissão disponível</h1><p><strong>{name}</strong> está compartilhando a tela.</p></div>
                          <button className="button button--primary" onClick={() => watchSharer(id)}>{stream ? "▶ Voltar a assistir" : "▶ Assistir transmissão"}</button>
                          <small>{stream ? "Você fechou esta transmissão. Ela continua ao vivo para os demais." : "O áudio e o vídeo começam após o seu clique"}</small>
                        </div>
                      ) : !stream ? (
                        <div className={`empty-state transmission-state${compactTiles ? " empty-state--compact" : ""}`}>
                          <button type="button" className="player__control tile-close" aria-label="Cancelar e não assistir esta transmissão" title="Não assistir (você continua na sala)" onClick={() => stopWatching(id)}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" /></svg></button>
                          <div className="empty-state__icon"><span className="spinner" aria-hidden="true" /></div>
                          <div><h1>Conectando à transmissão</h1><p>{name} está compartilhando a tela.</p></div>
                        </div>
                      ) : (
                        <StagePlayer audioControls pictureInPicture sublabel={sublabel} onClose={() => stopWatching(id)} onToggleFullscreen={toggleFullscreen} attach={(el) => { if (el) { if (el.srcObject !== stream) { el.srcObject = stream; void el.play().catch((err) => console.error("Erro ao iniciar vídeo remoto:", err)); } } }} />
                      )}
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="empty-state">
                <div className="empty-state__icon"><svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8M12 17v4"/></svg></div>
                <div><h1>Ninguém está compartilhando a tela</h1><p>Quando alguém iniciar uma transmissão, ela aparecerá aqui. Várias pessoas podem transmitir ao mesmo tempo.</p></div>
                {shareButton}
              </div>
            )}
          </div>
          <footer className="stage-footer"><span>Protegido por conexão ponto a ponto{tileCount > 1 ? ` · ${tileCount} transmissões` : ""}</span><span className="stage-footer__quality">{sharing ? `Sua transmissão: ${qualityLabel}${autoDetail ? ` (${autoDetail})` : ""} · ${CAPTURE_FRAME_RATE} FPS` : `${qualityLabel} · ${CAPTURE_FRAME_RATE} FPS`}</span></footer>
          {error && <p className="error">{error}</p>}
        </section>

        <div className="side-column">
        <aside className="participants-panel">
          <div className="participants-panel__header"><div><span className="eyebrow">NESTA SALA</span><h2>Participantes</h2></div><span className="participant-count">{participants.length}/{maxParticipants}</span></div>
          <div className="participant-list">
            {participants.map((id) => {
              const participantIsHost = id === hostId;
              const participantIsSelf = id === selfId;
              const participantIsSharing = participantIsSelf ? sharing : sharers.includes(id) || !!streams[id];
              const label = participantName(id);
              return <div className="participant" key={id}><div className="avatar"><span>{participantIsSelf ? "V" : "P"}</span><i /></div><div className="participant__identity"><strong>{label}</strong><span className={participantIsSharing ? "participant__status--live" : undefined}>{participantIsSharing ? "Transmitindo" : participantIsSelf ? "Sua conexão" : "Na sala"}</span></div>{participantIsHost && <span className="host-badge">Anfitrião</span>}</div>;
            })}
            {participants.length === 0 && <p className="participant-empty">Nenhum participante conectado.</p>}
          </div>
          <div className="participants-panel__tip"><span className="tip-icon">ⓘ</span><p>Compartilhe o link para convidar pessoas. <strong>Até {maxParticipants} participantes.</strong></p></div>
        </aside>
        <TurnUsage />
        </div>
      </main>
    </div>
  );
}
