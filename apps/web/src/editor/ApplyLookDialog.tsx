import { LOOK_PART_LABEL, LOOK_PARTS, type LookPart } from "@vision/recipe";
import React, { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { applyLookApi, getSiblingsApi, type SiblingVideo } from "../api";
import { Icon } from "./Icon";

/**
 * Leva o visual deste vídeo (legenda, camadas, música, volumes, cor dos
 * motions) para os outros vídeos da mesma demanda. Salva antes: o servidor lê
 * a receita gravada. Cortes, motions e legendas em si (dependem da fala) não vão.
 */
export const ApplyLookDialog: React.FC<{
  projectId: string;
  saveIfDirty: () => Promise<unknown>;
  onClose: () => void;
}> = ({ projectId, saveIfDirty, onClose }) => {
  const [videos, setVideos] = useState<SiblingVideo[] | null>(null);
  const [targets, setTargets] = useState<Set<string>>(new Set());
  const [parts, setParts] = useState<Set<LookPart>>(new Set(LOOK_PARTS));
  const [state, setState] = useState<{ kind: "idle" | "busy" } | { kind: "done"; message: string } | { kind: "error"; message: string }>({
    kind: "idle",
  });

  useEffect(() => {
    getSiblingsApi(projectId)
      .then((r) => {
        setVideos(r.videos);
        setTargets(new Set(r.videos.filter((v) => !v.busy).map((v) => v.projectId)));
      })
      .catch((e) => setState({ kind: "error", message: e instanceof Error ? e.message : String(e) }));
  }, [projectId]);

  const toggle = <T,>(set: Set<T>, v: T) => {
    const next = new Set(set);
    if (next.has(v)) next.delete(v);
    else next.add(v);
    return next;
  };

  const apply = async () => {
    setState({ kind: "busy" });
    try {
      await saveIfDirty();
      const { results } = await applyLookApi(projectId, [...targets], [...parts]);
      const ok = results.filter((r) => r.ok).length;
      const failed = results.filter((r) => !r.ok);
      const name = (id: string) => {
        const v = videos?.find((x) => x.projectId === id);
        return v ? `vídeo ${String(v.index).padStart(2, "0")}` : id;
      };
      setState({
        kind: failed.length ? "error" : "done",
        message:
          `Aplicado em ${ok} vídeo${ok === 1 ? "" : "s"}.` +
          (failed.length ? ` Não aplicado: ${failed.map((f) => `${name(f.projectId)} (${f.error})`).join("; ")}.` : ""),
      });
    } catch (e) {
      setState({ kind: "error", message: e instanceof Error ? e.message : String(e) });
    }
  };

  const busy = state.kind === "busy";
  return createPortal(
    <div className="modal-scrim confirm-scrim" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div className="confirm-modal apply-look" role="dialog" aria-modal="true" aria-labelledby="apply-look-title">
        <span className="confirm-modal-icon neutral">
          <Icon name="copy" size={18} />
        </span>
        <h3 id="apply-look-title">Aplicar nos outros vídeos da demanda</h3>
        <p>
          Leva o visual gravado deste vídeo para os outros. Cortes, motions e o texto das legendas de cada vídeo não
          mudam.
        </p>

        <div className="apply-look-group">
          <span className="apply-look-label">O que aplicar</span>
          {LOOK_PARTS.map((p) => (
            <label key={p} className="apply-look-check">
              <input type="checkbox" checked={parts.has(p)} disabled={busy} onChange={() => setParts(toggle(parts, p))} />
              {LOOK_PART_LABEL[p]}
            </label>
          ))}
        </div>

        <div className="apply-look-group">
          <span className="apply-look-label">Em quais vídeos</span>
          {videos === null && state.kind !== "error" && <span className="dd-hint">Carregando…</span>}
          {videos?.length === 0 && <span className="dd-hint">Nenhum outro vídeo desta demanda tem edição começada.</span>}
          {videos?.map((v) => (
            <label key={v.projectId} className="apply-look-check" title={v.busy ? "A análise da IA ainda está rodando" : v.projectId}>
              <input
                type="checkbox"
                checked={targets.has(v.projectId)}
                disabled={busy || v.busy}
                onChange={() => setTargets(toggle(targets, v.projectId))}
              />
              Vídeo {String(v.index).padStart(2, "0")}
              {v.title ? ` · ${v.title}` : ""}
              {v.codigo ? <span className="menu-meta">{v.codigo}</span> : null}
              {v.busy ? <span className="menu-meta">analisando…</span> : null}
            </label>
          ))}
        </div>

        {(state.kind === "done" || state.kind === "error") && (
          <p className={state.kind === "error" ? "confirm-modal-note" : "dd-hint"}>{state.message}</p>
        )}
        <div className="confirm-modal-actions">
          <button className="sm ghost" disabled={busy} onClick={onClose}>
            {state.kind === "done" ? "Fechar" : "Cancelar"}
          </button>
          {state.kind !== "done" && (
            <button className="sm primary" disabled={busy || targets.size === 0 || parts.size === 0} onClick={apply}>
              <Icon name="check" size={13} />
              {busy ? "Aplicando…" : `Aplicar em ${targets.size} vídeo${targets.size === 1 ? "" : "s"}`}
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
};
