import { useEffect, useState } from "react";

type Usage =
  | {
      available: true;
      usedGb: number;
      limitGb: number;
      remainingGb: number;
      percent: number;
      updatedAt: string;
    }
  | { available: false };

const REFRESH_INTERVAL_MS = 5 * 60 * 1000;

const gbFormat = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 2 });
const percentFormat = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 1 });
const timeFormat = new Intl.DateTimeFormat("pt-BR", {
  hour: "2-digit",
  minute: "2-digit"
});

export default function TurnUsage() {
  const [usage, setUsage] = useState<Usage | null>(null);

  useEffect(() => {
    let cancelled = false;

    async function load() {
      try {
        const serverUrl = String(import.meta.env.VITE_SERVER_URL).replace(/\/+$/, "");
        const response = await fetch(`${serverUrl}/api/turn-usage`, {
          cache: "no-store",
          signal: AbortSignal.timeout(8000)
        });

        if (!response.ok) throw new Error(`HTTP ${response.status}`);

        const data = (await response.json()) as Usage;
        if (!cancelled) setUsage(data);
      } catch (err) {
        console.warn("[USAGE] Não foi possível obter o consumo do TURN:", err);
        // Mantém o último valor conhecido, se houver.
        if (!cancelled) setUsage((old) => old ?? { available: false });
      }
    }

    void load();
    const interval = window.setInterval(() => void load(), REFRESH_INTERVAL_MS);

    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, []);

  return (
    <section className="turn-usage" aria-label="Consumo do Cloudflare TURN">
      <div className="turn-usage__header">
        <span className="eyebrow">Cloudflare TURN · mês atual</span>
        {usage?.available && (
          <span className="turn-usage__percent">
            {percentFormat.format(usage.percent)}%
          </span>
        )}
      </div>

      {usage === null && <p className="turn-usage__note">Carregando consumo…</p>}

      {usage?.available === false && (
        <p className="turn-usage__note">Consumo indisponível no momento.</p>
      )}

      {usage?.available && (
        <>
          <p className="turn-usage__value">
            <strong>{gbFormat.format(usage.usedGb)} GB</strong>
            <span> de {gbFormat.format(usage.limitGb)} GB</span>
          </p>

          <div
            className={`turn-usage__bar${usage.percent >= 90 ? " turn-usage__bar--high" : ""}`}
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={usage.limitGb}
            aria-valuenow={Math.min(usage.usedGb, usage.limitGb)}
            aria-label="Consumo do limite gratuito de TURN"
          >
            <i
              style={{
                width: `${usage.usedGb > 0 ? Math.max(usage.percent, 1) : 0}%`
              }}
            />
          </div>

          <p className="turn-usage__meta">
            <span>Restam {gbFormat.format(usage.remainingGb)} GB</span>
            <span>Atualizado às {timeFormat.format(new Date(usage.updatedAt))}</span>
          </p>
        </>
      )}
    </section>
  );
}