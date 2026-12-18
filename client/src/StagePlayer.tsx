import { useCallback, useEffect, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent } from "react";

type StagePlayerProps = {
  // Mantém a lógica original de ligação do stream ao <video> (fica no App).
  attach: (el: HTMLVideoElement | null) => void;
  onToggleFullscreen: (element: HTMLElement | null) => void | Promise<void>;
  // Prévia da própria tela: sempre sem áudio (evita eco) e sem controle de volume.
  muted?: boolean;
  sublabel?: string;
  // Transmissões recebidas: volume local e Picture-in-Picture.
  audioControls?: boolean;
  pictureInPicture?: boolean;
  // Parar de assistir esta transmissão (continua na sala; quem transmite não é afetado).
  onClose?: () => void;
};

function CloseIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M6 6l12 12M18 6 6 18" />
    </svg>
  );
}

const IDLE_TIMEOUT_MS = 3000;
const DEFAULT_RATIO = 16 / 9;
const DEFAULT_VOLUME = 1;
const VOLUME_STEP = 0.1;

const pipSupported =
  typeof document !== "undefined" &&
  "pictureInPictureEnabled" in document &&
  document.pictureInPictureEnabled;

function VolumeIcon({ level }: { level: "muted" | "low" | "high" }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z" />
      {level === "muted" && <path d="m16 9.5 5 5m0-5-5 5" />}
      {level !== "muted" && <path d="M15.5 9.2a4 4 0 0 1 0 5.6" />}
      {level === "high" && <path d="M18.3 6.6a7.7 7.7 0 0 1 0 10.8" />}
    </svg>
  );
}

export default function StagePlayer({
  attach,
  onToggleFullscreen,
  muted,
  sublabel,
  audioControls,
  pictureInPicture,
  onClose
}: StagePlayerProps) {
  const playerRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const volumeRef = useRef<HTMLDivElement | null>(null);
  const idleTimer = useRef<number | undefined>(undefined);
  const keepVisible = useRef(false);

  const [controlsVisible, setControlsVisible] = useState(true);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [ratio, setRatio] = useState(DEFAULT_RATIO);

  // Volume local de cada transmissão: não altera o áudio enviado por quem transmite.
  const [volume, setVolume] = useState(DEFAULT_VOLUME);
  const [volumeMuted, setVolumeMuted] = useState(false);
  const [volumeOpen, setVolumeOpen] = useState(false);
  const [inPip, setInPip] = useState(false);

  const silent = !!muted || volumeMuted || volume === 0;
  const volumeLevel = silent ? "muted" : volume < 0.5 ? "low" : "high";

  const scheduleHide = useCallback(() => {
    window.clearTimeout(idleTimer.current);
    idleTimer.current = window.setTimeout(() => {
      if (!keepVisible.current) setControlsVisible(false);
    }, IDLE_TIMEOUT_MS);
  }, []);

  const showControls = useCallback(() => {
    setControlsVisible(true);
    scheduleHide();
  }, [scheduleHide]);

  const holdControls = useCallback((hold: boolean) => {
    keepVisible.current = hold;
    if (hold) {
      setControlsVisible(true);
    } else {
      scheduleHide();
    }
  }, [scheduleHide]);

  // Os controles aparecem por alguns segundos ao abrir o player.
  useEffect(() => {
    scheduleHide();
    return () => window.clearTimeout(idleTimer.current);
  }, [scheduleHide]);

  // Acompanha a tela cheia (inclusive quando o usuário sai com ESC).
  useEffect(() => {
    const onChange = () => {
      setIsFullscreen(document.fullscreenElement === playerRef.current);
      showControls();
    };

    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, [showControls]);

  // Ajusta o player à proporção real da transmissão (evita barras pretas).
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    const update = () => {
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        const next = video.videoWidth / video.videoHeight;
        setRatio((old) => (Math.abs(old - next) > 0.001 ? next : old));
      }
    };

    video.addEventListener("loadedmetadata", update);
    video.addEventListener("loadeddata", update);
    video.addEventListener("resize", update);

    return () => {
      video.removeEventListener("loadedmetadata", update);
      video.removeEventListener("loadeddata", update);
      video.removeEventListener("resize", update);
    };
  }, []);

  // Aplica volume e mudo somente neste <video>.
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    video.volume = volume;
    video.muted = silent;
  }, [volume, silent]);

  // Picture-in-Picture: acompanha a entrada/saída (inclusive pelo botão da janela)
  // e fecha a janela se a transmissão terminar enquanto estiver aberta.
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !pictureInPicture) return;

    const onEnter = () => setInPip(true);
    const onLeave = () => {
      setInPip(false);
      // Ao voltar para a página o vídeo pode ter sido pausado pelo navegador.
      if (video.paused) void video.play().catch(() => undefined);
    };

    video.addEventListener("enterpictureinpicture", onEnter);
    video.addEventListener("leavepictureinpicture", onLeave);

    return () => {
      video.removeEventListener("enterpictureinpicture", onEnter);
      video.removeEventListener("leavepictureinpicture", onLeave);

      if (document.pictureInPictureElement === video) {
        void document.exitPictureInPicture().catch(() => undefined);
      }
    };
  }, [pictureInPicture]);

  // Fecha o controle de volume ao clicar fora dele.
  useEffect(() => {
    if (!volumeOpen) return;

    const onPointerDown = (event: PointerEvent) => {
      if (!volumeRef.current?.contains(event.target as Node)) {
        setVolumeOpen(false);
        holdControls(false);
      }
    };

    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [volumeOpen, holdControls]);

  function toggleVolumePanel(open: boolean) {
    setVolumeOpen(open);
    holdControls(open);
  }

  function changeVolume(next: number) {
    const value = Math.min(1, Math.max(0, Math.round(next * 100) / 100));
    setVolume(value);
    setVolumeMuted(value === 0);
  }

  function toggleMute() {
    if (volumeMuted || volume === 0) {
      setVolumeMuted(false);
      if (volume === 0) setVolume(0.5);
    } else {
      setVolumeMuted(true);
    }
  }

  function onVolumeKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      toggleVolumePanel(false);
    } else if (event.key === "m" || event.key === "M") {
      toggleMute();
    }
  }

  async function togglePictureInPicture() {
    const video = videoRef.current;
    if (!video || !pipSupported) return;

    try {
      if (document.pictureInPictureElement === video) {
        await document.exitPictureInPicture();
      } else {
        if (video.readyState < HTMLMediaElement.HAVE_METADATA) {
          await new Promise<void>((resolve) =>
            video.addEventListener("loadedmetadata", () => resolve(), { once: true })
          );
        }
        await video.requestPictureInPicture();
      }
    } catch (err) {
      console.warn("[PiP] Não foi possível alternar o Picture-in-Picture:", err);
    }
  }

  const volumePercent = Math.round((volumeMuted ? 0 : volume) * 100);
  const pipLabel = !pipSupported
    ? "Picture-in-Picture não é suportado neste navegador"
    : inPip
      ? "Sair do Picture-in-Picture"
      : "Picture-in-Picture";

  return (
    <div
      className={`player${controlsVisible ? "" : " is-idle"}`}
      ref={playerRef}
      style={{ "--ratio": ratio } as CSSProperties}
      onMouseMove={showControls}
      onPointerDown={showControls}
      onMouseLeave={() => {
        if (!keepVisible.current) setControlsVisible(false);
      }}
    >
      <video
        autoPlay
        className="player__video"
        muted={muted}
        playsInline
        ref={(el) => {
          videoRef.current = el;
          attach(el);
        }}
        onDoubleClick={() => void onToggleFullscreen(playerRef.current)}
      />

      <div className="player__live" role="status">
        <span className="player__live-dot" />
        <span>AO VIVO</span>
        {sublabel && <span className="player__live-sub">{sublabel}</span>}
      </div>

      {audioControls && silent && (
        <div className="player__badge" title="Áudio silenciado neste dispositivo">
          <VolumeIcon level="muted" />
          <span>Silenciado</span>
        </div>
      )}

      {inPip && (
        <div className="player__pip-state">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <rect x="3" y="5" width="18" height="14" rx="2" />
            <rect x="12" y="12" width="7" height="5" rx="1" />
          </svg>
          <span>Reproduzindo em Picture-in-Picture</span>
          <button type="button" className="button button--secondary" onClick={() => void togglePictureInPicture()}>
            Voltar para a página
          </button>
        </div>
      )}

      <div className="player__shade" />

      {onClose && (
        <button
          type="button"
          className="player__control player__close"
          aria-label="Parar de assistir esta transmissão"
          title="Parar de assistir (você continua na sala)"
          onMouseEnter={() => holdControls(true)}
          onMouseLeave={() => holdControls(volumeOpen)}
          onClick={async () => {
            // Sai da tela cheia antes de remover o player.
            if (document.fullscreenElement === playerRef.current) {
              await document.exitFullscreen().catch(() => undefined);
            }
            onClose();
          }}
        >
          <CloseIcon />
        </button>
      )}

      <div
        className="player__controls"
        onMouseEnter={() => holdControls(true)}
        onMouseLeave={() => holdControls(volumeOpen)}
        onFocus={() => holdControls(true)}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
            holdControls(volumeOpen);
          }
        }}
      >
        {audioControls && (
          <div
            className={`player__volume${volumeOpen ? " is-open" : ""}`}
            ref={volumeRef}
            onKeyDown={onVolumeKeyDown}
          >
            {volumeOpen && (
              <div className="player__volume-panel">
                <button
                  type="button"
                  className="player__volume-mute"
                  aria-label={silent ? "Ativar som" : "Silenciar"}
                  title={silent ? "Ativar som (M)" : "Silenciar (M)"}
                  aria-pressed={silent}
                  onClick={toggleMute}
                >
                  <VolumeIcon level={volumeLevel} />
                </button>
                <input
                  type="range"
                  className="player__volume-slider"
                  min={0}
                  max={1}
                  step={VOLUME_STEP / 2}
                  value={volumeMuted ? 0 : volume}
                  aria-label="Volume desta transmissão"
                  aria-valuetext={`${volumePercent}%`}
                  style={{ "--value": `${volumePercent}%` } as CSSProperties}
                  onChange={(event) => changeVolume(Number(event.target.value))}
                />
                <span className="player__volume-value">{volumePercent}%</span>
              </div>
            )}

            <button
              type="button"
              className={`player__control${silent ? " is-muted" : ""}`}
              aria-label={`Volume: ${silent ? "silenciado" : `${volumePercent}%`}`}
              aria-expanded={volumeOpen}
              title="Volume"
              onClick={() => toggleVolumePanel(!volumeOpen)}
            >
              <VolumeIcon level={volumeLevel} />
            </button>
          </div>
        )}

        {pictureInPicture && (
          <button
            type="button"
            className={`player__control${inPip ? " is-active" : ""}`}
            aria-label={pipLabel}
            aria-pressed={inPip}
            title={pipLabel}
            disabled={!pipSupported}
            onClick={() => void togglePictureInPicture()}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <rect x="3" y="5" width="18" height="14" rx="2" />
              <rect x="12" y="12" width="7" height="5" rx="1" className="player__icon-fill" />
            </svg>
          </button>
        )}

        <button
          type="button"
          className="player__control"
          aria-label={isFullscreen ? "Sair da tela cheia" : "Tela cheia"}
          title={isFullscreen ? "Sair da tela cheia (Esc)" : "Tela cheia"}
          onClick={() => void onToggleFullscreen(playerRef.current)}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            {isFullscreen ? (
              <path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" />
            ) : (
              <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
            )}
          </svg>
        </button>
      </div>
    </div>
  );
}
