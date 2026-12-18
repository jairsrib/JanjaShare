// Qualidade da transmissão: presets manuais e qualidade automática (adaptive bitrate).
//
// A qualidade automática roda em quem transmite: cada espectador tem a sua própria
// RTCPeerConnection, então o bitrate e a resolução são ajustados por conexão, sem
// renegociar (RTCRtpSender.setParameters) e sem interromper a transmissão.

export type ManualQuality = "480p" | "720p" | "1080p";
export type Quality = "auto" | ManualQuality;

export type QualityOption = {
  value: Quality;
  label: string;
  hint: string;
};

export const QUALITY_OPTIONS: QualityOption[] = [
  { value: "auto", label: "Automática", hint: "Ajusta à conexão" },
  { value: "480p", label: "480p", hint: "Menor consumo" },
  { value: "720p", label: "720p", hint: "HD" },
  { value: "1080p", label: "1080p", hint: "Full HD" }
];

type Preset = { width: number; height: number; maxBitrate: number };

export const MANUAL_PRESETS: Record<ManualQuality, Preset> = {
  "480p": { width: 854, height: 480, maxBitrate: 1_200_000 },
  "720p": { width: 1280, height: 720, maxBitrate: 2_500_000 },
  "1080p": { width: 1920, height: 1080, maxBitrate: 4_500_000 }
};

// No modo automático capturamos na maior resolução e reduzimos no envio.
export const AUTO_CAPTURE: Preset = MANUAL_PRESETS["1080p"];

export const CAPTURE_FRAME_RATE = 30;

type AutoLevel = { label: string; height: number; maxBitrate: number };

// Degraus da qualidade automática, do melhor para o pior.
const AUTO_LEVELS: AutoLevel[] = [
  { label: "1080p", height: 1080, maxBitrate: 4_500_000 },
  { label: "720p", height: 720, maxBitrate: 2_500_000 },
  { label: "480p", height: 480, maxBitrate: 1_200_000 },
  { label: "360p", height: 360, maxBitrate: 600_000 }
];

const AUTO_START_LEVEL = 1; // começa em 720p e sobe se a conexão permitir

const SAMPLE_INTERVAL_MS = 2000;
const BAD_SAMPLES_TO_DOWNGRADE = 2; // ~4 s de conexão ruim
const GOOD_SAMPLES_TO_UPGRADE = 5; // ~10 s de conexão boa
const MIN_MS_BETWEEN_DOWNGRADES = 4000;
// Tempo para a estimativa de banda do navegador estabilizar após conectar.
const WARMUP_MS = 10_000;
const BASE_UPGRADE_HOLD_MS = 15_000;
const MAX_UPGRADE_HOLD_MS = 120_000;
// Se uma subida for desfeita logo em seguida, esperamos mais antes de tentar de novo.
const UPGRADE_REVERT_WINDOW_MS = 20_000;

const LOSS_BAD = 0.08;
const LOSS_GOOD = 0.02;
const RTT_BAD_S = 0.45;
const RTT_GOOD_S = 0.25;

function videoSender(pc: RTCPeerConnection) {
  return pc.getSenders().find((sender) => sender.track?.kind === "video");
}

export async function setVideoEncoding(
  pc: RTCPeerConnection,
  maxBitrate: number,
  scaleResolutionDownBy: number
) {
  const sender = videoSender(pc);
  if (!sender) return;

  const params = sender.getParameters();

  // Antes da negociação terminar alguns navegadores ainda não têm encodings.
  if (!params.encodings || params.encodings.length === 0) return;

  const encoding = params.encodings[0];

  if (
    encoding.maxBitrate === maxBitrate &&
    (encoding.scaleResolutionDownBy ?? 1) === scaleResolutionDownBy
  ) {
    return;
  }

  encoding.maxBitrate = maxBitrate;
  encoding.scaleResolutionDownBy = scaleResolutionDownBy;

  try {
    await sender.setParameters(params);
  } catch (err) {
    console.warn("[Qualidade] Não foi possível ajustar o envio:", err);
  }
}

export function applyManualEncoding(pc: RTCPeerConnection, quality: ManualQuality) {
  return setVideoEncoding(pc, MANUAL_PRESETS[quality].maxBitrate, 1);
}

// Ajusta a captura (resolução real da faixa), compartilhada por todas as conexões.
export async function applyCaptureConstraints(track: MediaStreamTrack, quality: Quality) {
  const preset = quality === "auto" ? AUTO_CAPTURE : MANUAL_PRESETS[quality];

  try {
    await track.applyConstraints({
      width: { ideal: preset.width },
      height: { ideal: preset.height },
      frameRate: { ideal: CAPTURE_FRAME_RATE, max: CAPTURE_FRAME_RATE }
    });
  } catch (err) {
    console.warn("[Qualidade] Não foi possível aplicar todas as configurações:", err);
  }
}

type Sample = {
  timestamp: number;
  bytesSent: number;
  packetsSent: number;
  packetsLost: number;
};

type ConnectionReport = {
  sample: Sample | null;
  fps?: number;
  limitation?: string;
  rtt?: number;
  availableBitrate?: number;
};

async function readReport(pc: RTCPeerConnection): Promise<ConnectionReport> {
  const stats = await pc.getStats();
  const report: ConnectionReport = { sample: null };
  let packetsLost = 0;
  let selectedPairId: string | undefined;

  stats.forEach((entry) => {
    if (entry.type === "outbound-rtp" && entry.kind === "video") {
      const out = entry as RTCOutboundRtpStreamStats & {
        qualityLimitationReason?: string;
      };

      report.sample = {
        timestamp: out.timestamp,
        bytesSent: out.bytesSent ?? 0,
        packetsSent: out.packetsSent ?? 0,
        packetsLost: 0
      };
      report.fps = out.framesPerSecond;
      report.limitation = out.qualityLimitationReason;
    } else if (entry.type === "remote-inbound-rtp" && entry.kind === "video") {
      const remote = entry as RTCStats & {
        packetsLost?: number;
        roundTripTime?: number;
      };

      packetsLost = remote.packetsLost ?? 0;
      if (remote.roundTripTime !== undefined) report.rtt = remote.roundTripTime;
    } else if (entry.type === "transport") {
      selectedPairId = (entry as RTCTransportStats).selectedCandidatePairId;
    }
  });

  let pair = selectedPairId
    ? (stats.get(selectedPairId) as RTCIceCandidatePairStats | undefined)
    : undefined;

  if (!pair) {
    stats.forEach((entry) => {
      const candidate = entry as RTCIceCandidatePairStats;
      if (entry.type === "candidate-pair" && candidate.state === "succeeded" && candidate.nominated) {
        pair = candidate;
      }
    });
  }

  if (pair) {
    report.availableBitrate = pair.availableOutgoingBitrate;
    report.rtt ??= pair.currentRoundTripTime;
  }

  if (report.sample) report.sample.packetsLost = packetsLost;

  return report;
}

export type AdaptiveMonitor = { stop: () => void };

// Observa uma conexão com getStats() e sobe/desce um degrau de cada vez,
// com histerese para evitar trocas constantes de qualidade.
export function startAdaptiveQuality(
  pc: RTCPeerConnection,
  getSourceHeight: () => number,
  onLevelChange: (label: string) => void
): AdaptiveMonitor {
  let level = AUTO_START_LEVEL;
  let previous: Sample | null = null;
  let badCount = 0;
  let goodCount = 0;
  let lastChange = 0;
  let lastUpgrade = 0;
  let upgradeHold = BASE_UPGRADE_HOLD_MS;
  let stopped = false;
  let busy = false;
  const startedAt = Date.now();

  async function apply() {
    const target = AUTO_LEVELS[level];
    const sourceHeight = getSourceHeight() || target.height;
    const scale = Math.max(1, sourceHeight / target.height);

    const label = sourceHeight < target.height ? `${sourceHeight}p` : target.label;

    await setVideoEncoding(pc, target.maxBitrate, Number(scale.toFixed(3)));
    console.log(`[Qualidade] Automática: ${label} (até ${target.maxBitrate / 1e6} Mbps)`);
    onLevelChange(label);
  }

  async function tick() {
    if (stopped || busy || pc.connectionState !== "connected") return;
    busy = true;

    try {
      const report = await readReport(pc);
      const sample = report.sample;
      if (!sample || stopped) return;

      const prev = previous;
      previous = sample;
      if (!prev || sample.timestamp <= prev.timestamp) return;

      const sent = sample.packetsSent - prev.packetsSent;
      const lost = Math.max(0, sample.packetsLost - prev.packetsLost);
      const lossRate = sent + lost > 0 ? lost / (sent + lost) : 0;
      const current = AUTO_LEVELS[level];
      const lower = AUTO_LEVELS[level + 1];
      const higher = AUTO_LEVELS[level - 1];
      const available = report.availableBitrate;

      const now = Date.now();
      const warmingUp = now - startedAt < WARMUP_MS;

      // A estimativa de banda só conta quando o codificador está de fato limitado
      // por ela (em telas paradas o navegador envia pouco e a estimativa fica baixa).
      const bandwidthLimited =
        report.limitation === "bandwidth" &&
        available !== undefined &&
        available < current.maxBitrate * 0.7;

      const congested =
        lossRate > LOSS_BAD ||
        (report.rtt !== undefined && report.rtt > RTT_BAD_S) ||
        // No início a estimativa de banda ainda está subindo: não reage a ela.
        (!warmingUp && bandwidthLimited) ||
        // Codificador sobrecarregado e quadros caindo: menos pixels ajudam.
        (report.limitation === "cpu" && (report.fps ?? CAPTURE_FRAME_RATE) < 15);

      const healthy =
        !congested &&
        lossRate < LOSS_GOOD &&
        (report.rtt === undefined || report.rtt < RTT_GOOD_S) &&
        report.limitation !== "cpu" &&
        report.limitation !== "bandwidth" &&
        (higher === undefined ||
          available === undefined ||
          report.limitation === "none" ||
          available > higher.maxBitrate * 1.2);

      badCount = congested ? badCount + 1 : 0;
      goodCount = healthy ? goodCount + 1 : 0;

      if (lower && badCount >= BAD_SAMPLES_TO_DOWNGRADE && now - lastChange > MIN_MS_BETWEEN_DOWNGRADES) {
        if (now - lastUpgrade < UPGRADE_REVERT_WINDOW_MS) {
          upgradeHold = Math.min(upgradeHold * 2, MAX_UPGRADE_HOLD_MS);
        }

        level += 1;
        lastChange = now;
        badCount = 0;
        goodCount = 0;
        await apply();
      } else if (higher && goodCount >= GOOD_SAMPLES_TO_UPGRADE && now - lastChange > upgradeHold) {
        // Não sobe acima da resolução capturada.
        const sourceHeight = getSourceHeight();
        if (sourceHeight && sourceHeight < higher.height && sourceHeight <= current.height) return;

        level -= 1;
        lastChange = now;
        lastUpgrade = now;
        goodCount = 0;
        await apply();
      } else if (goodCount >= GOOD_SAMPLES_TO_UPGRADE * 4) {
        // Conexão estável há bastante tempo: volta a reagir rápido.
        upgradeHold = BASE_UPGRADE_HOLD_MS;
      }
    } catch (err) {
      console.warn("[Qualidade] Falha ao ler estatísticas:", err);
    } finally {
      busy = false;
    }
  }

  void apply();
  const interval = window.setInterval(() => void tick(), SAMPLE_INTERVAL_MS);

  return {
    stop() {
      stopped = true;
      window.clearInterval(interval);
    }
  };
}
