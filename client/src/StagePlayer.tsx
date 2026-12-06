import { useCallback, useEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";

type StagePlayerProps = {
  // Mantém a lógica original de ligação do stream ao <video> (fica no App).
  attach: (el: HTMLVideoElement | null) => void;
  onToggleFullscreen: (element: HTMLElement | null) => void | Promise<void>;
  muted?: boolean;
  sublabel?: string;
};

const IDLE_TIMEOUT_MS = 3000;
const DEFAULT_RATIO = 16 / 9;

export default function StagePlayer({
  attach,
  onToggleFullscreen,
  muted,
  sublabel
}: StagePlayerProps) {
  const playerRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const idleTimer = useRef<number | undefined>(undefined);
  const keepVisible = useRef(false);

  const [controlsVisible, setControlsVisible] = useState(true);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [ratio, setRatio] = useState(DEFAULT_RATIO);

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

      <div className="player__shade" />

      <button
        type="button"
        className="player__control"
        aria-label={isFullscreen ? "Sair da tela cheia" : "Tela cheia"}
        title={isFullscreen ? "Sair da tela cheia (Esc)" : "Tela cheia"}
        onClick={() => void onToggleFullscreen(playerRef.current)}
        onMouseEnter={() => {
          keepVisible.current = true;
          setControlsVisible(true);
        }}
        onMouseLeave={() => {
          keepVisible.current = false;
          scheduleHide();
        }}
        onFocus={() => {
          keepVisible.current = true;
          setControlsVisible(true);
        }}
        onBlur={() => {
          keepVisible.current = false;
          scheduleHide();
        }}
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
  );
}