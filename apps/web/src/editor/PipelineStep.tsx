import React, { useEffect, useRef, useState } from "react";
import { Icon } from "./Icon";

/** Aciona uma etapa e indica progresso e conclusão no Assistente IA. */
export const PipelineStep: React.FC<{
  n: number;
  label: string;
  /** Texto enquanto processa ("Transcrevendo") */
  runningLabel: string;
  done: boolean;
  running: boolean;
  disabled: boolean;
  /** Atraso da luz (s): no "Analisar e aplicar" a luz percorre as etapas em sequência */
  lightDelay?: number;
  title: string;
  onClick: () => void;
  /** Controle extra na etapa (ex.: ritmo dos cortes) */
  children?: React.ReactNode;
}> = ({ n, label, runningLabel, done, running, disabled, lightDelay = 0, title, onClick, children }) => {
  const [justDone, setJustDone] = useState(false);
  const wasRunning = useRef(running);
  useEffect(() => {
    // terminou agora e deu certo: anima a conclusão (falhou = sem festa)
    if (wasRunning.current && !running && done) {
      setJustDone(true);
      const t = setTimeout(() => setJustDone(false), 1400);
      wasRunning.current = running;
      return () => clearTimeout(t);
    }
    wasRunning.current = running;
  }, [running, done]);

  const cls = [
    "pipe",
    done ? "done" : "",
    running ? "running" : "",
    justDone ? "just-done" : "",
    disabled && !running ? "disabled" : "",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <div className={cls} style={{ "--light-delay": `${lightDelay}s` } as React.CSSProperties}>
      <button className="pipe-btn" disabled={disabled} onClick={onClick} title={title}>
        <span className="pipe-num">{done && !running ? <Icon name="check" size={10} /> : n}</span>
        <span className="pipe-label">{running ? `${runningLabel}…` : label}</span>
      </button>
      {children}
    </div>
  );
};
