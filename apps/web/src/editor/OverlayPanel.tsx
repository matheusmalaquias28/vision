import { DEFAULT_TITLE_STYLE, isSplitLayout, outputDuration, outputToSource, type Framing, type Overlay, type Recipe } from "@vision/recipe";
import React, { useEffect, useState } from "react";
import { listAssets, uploadAsset, type MusicTrack } from "../api";
import { inspectMediaFile } from "./mediaFiles";
import { Prop, ScrubNumber, Section, Segmented, Select, Slider, Toggle } from "../ui/controls";
import { AnimFields } from "./AnimFields";
import { FramingFields, MirrorField } from "./FramingFields";
import { Icon } from "./Icon";

/** Campos novos do overlay com valor neutro (uploads avulsos) */
const DEFAULTS = {
  blend: "normal" as const,
  opacity: 1,
  scale: 0.4,
  assetId: null,
  mediaDurationSeconds: null,
  mediaStart: 0,
  placement: null,
  framing: null,
  titleStyle: DEFAULT_TITLE_STYLE,
  enter: null,
  exit: null,
};

function newId(overlays: Overlay[]): string {
  return `ov_${String(overlays.length + 1).padStart(2, "0")}_${Date.now().toString(36)}`;
}

function fmtTime(s: number): string {
  const m = Math.floor(s / 60);
  return `${m}:${(s - m * 60).toFixed(1).padStart(4, "0")}`;
}

interface OverlayPanelProps {
  recipe: Recipe;
  selectedId: string | null;
  playheadSeconds: number;
  onChange: (recipe: Recipe) => void;
  onSelect: (id: string | null) => void;
}

export const OverlayPanel: React.FC<OverlayPanelProps> = ({
  recipe,
  selectedId,
  playheadSeconds,
  onChange,
  onSelect,
}) => {
  const [assets, setAssets] = useState<MusicTrack[]>([]);
  const [error, setError] = useState<string | null>(null);
  // textos livres (kind title) têm painel próprio: aqui só imagem e vídeo
  const media = recipe.overlays.filter((o) => o.kind !== "title");
  const overlay = media.find((o) => o.id === selectedId);
  const duration = outputDuration(recipe.timeline.segments);

  const refreshAssets = () => {
    listAssets(recipe.projectId).then(setAssets).catch(() => setAssets([]));
  };
  useEffect(refreshAssets, [recipe.projectId]);

  const setOverlays = (overlays: Overlay[]) => onChange({ ...recipe, overlays });
  // vídeo que fica na outra metade do split (o que toca no início do clipe)
  const mainAt = overlay ? outputToSource(recipe.timeline.segments, overlay.start) : null;
  const mainSource = mainAt ? (recipe.sources.find((s) => s.id === mainAt.sourceId) ?? null) : null;
  const setSourceFraming = (sourceId: string, framing: Framing | null) =>
    onChange({ ...recipe, sources: recipe.sources.map((s) => (s.id === sourceId ? { ...s, framing } : s)) });

  const patch = (p: Partial<Overlay>) => {
    if (!overlay) return;
    setOverlays(recipe.overlays.map((o) => (o.id === overlay.id ? ({ ...o, ...p } as Overlay) : o)));
  };

  const addMedia = async (file: File) => {
    setError(null);
    const info = await inspectMediaFile(file);
    if ("error" in info || info.kind === "audio") {
      setError("error" in info ? info.error : `${file.name}: áudio vai na trilha de áudio (Música/Efeitos), não em Overlays`);
      return;
    }
    try {
      const uploaded = await uploadAsset(recipe.projectId, file);
      refreshAssets();
      const kind = file.type.startsWith("video") ? ("video" as const) : ("image" as const);
      const o: Overlay = {
        id: newId(recipe.overlays),
        kind,
        track: 0,
        text: "",
        file: uploaded.file,
        start: Math.round(playheadSeconds * 100) / 100,
        end: Math.min(Math.round((playheadSeconds + 4) * 100) / 100, duration),
        position: "top",
        layout: "pip",
        ...DEFAULTS,
      };
      setOverlays([...recipe.overlays, o]);
      onSelect(o.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const sorted = [...media].sort((a, b) => a.start - b.start);

  return (
    <>
      <Section
        title={`Overlays (${media.length})`}
        actions={
          <>
            <label className="file-btn sm" title="Imagem ou vídeo sobre o vídeo principal">
              <Icon name="plus" size={13} /> Mídia
              <input
                type="file"
                accept="image/*,video/*"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) addMedia(f);
                  e.target.value = "";
                }}
              />
            </label>
          </>
        }
      >
        {sorted.length === 0 ? (
          <p className="empty-hint">
            Sem overlays. Uma <strong>mídia</strong> (print, b-roll, logo) entra no playhead. Textos e
            headlines ficam na aba <strong>Texto</strong>.
          </p>
        ) : (
          <div className="list">
            {sorted.map((o) => (
              <div
                key={o.id}
                className={`list-row ${o.id === selectedId ? "selected" : ""}`}
                onClick={() => onSelect(o.id === selectedId ? null : o.id)}
              >
                <span className="lr-time">{fmtTime(o.start)}</span>
                <Icon name={o.kind === "video" ? "film" : "layers"} size={13} />
                <span className="lr-main">{o.text || o.file?.split("/").pop()}</span>
                {o.layout === "fullscreen" && <span className="pill">tela cheia</span>}
                {o.layout === "sticker" && <span className="pill">sticker</span>}
              </div>
            ))}
          </div>
        )}
        {error && <p className="note error">{error}</p>}
      </Section>

      {overlay && (
        <Section key={overlay.id} title="Overlay · propriedades">
          {overlay.assetId ? (
            <Prop label="Da biblioteca">
              <span className="timing">{overlay.text}</span>
            </Prop>
          ) : (
            <Prop label="Arquivo">
              <Select value={overlay.file ?? ""} onChange={(e) => patch({ file: e.target.value })}>
                {assets.map((a) => (
                  <option key={a.file} value={a.file}>
                    {a.name}
                  </option>
                ))}
              </Select>
            </Prop>
          )}
          <Prop label="Início">
            <ScrubNumber
              value={overlay.start}
              min={0}
              max={duration}
              step={0.1}
              unit="s"
              onChange={(v) => patch({ start: v })}
            />
          </Prop>
          <Prop label="Até o fim do vídeo">
            <Toggle
              checked={overlay.end === null}
              onChange={(v) =>
                patch({ end: v ? null : Math.min(Math.round((overlay.start + 4) * 10) / 10, duration) })
              }
              label="Até o fim do vídeo"
            />
            {overlay.end !== null && (
              <ScrubNumber
                value={overlay.end}
                min={overlay.start + 0.1}
                max={duration}
                step={0.1}
                unit="s"
                onChange={(v) => patch({ end: v })}
              />
            )}
          </Prop>
          {overlay.kind === "video" && (
            <Prop
              label="Trecho do vídeo"
              hint="De que ponto do arquivo o B-roll começa a tocar. Dividir com a lâmina continua de onde o pedaço anterior parou"
            >
              <ScrubNumber
                value={overlay.mediaStart ?? 0}
                min={0}
                max={Math.max(0, (overlay.mediaDurationSeconds ?? 600) - 0.1)}
                step={0.1}
                unit="s"
                onChange={(v) => patch({ mediaStart: Math.round(v * 100) / 100 })}
              />
            </Prop>
          )}
          <Prop label="Layout">
            <Select
              value={overlay.layout}
              onChange={(e) => patch({ layout: e.target.value as Overlay["layout"] })}
            >
              <option value="fullscreen">Tela cheia</option>
              <option value="sticker">Sticker (solto)</option>
              <option value="pip">PiP (janela no canto)</option>
              <option value="split-bottom">Split (metade de baixo)</option>
              <option value="split-top">Split (metade de cima)</option>
              <option value="overlay">Destaque central</option>
            </Select>
          </Prop>
          {overlay.layout === "sticker" && (
            <Prop label="Tamanho">
              <Slider
                value={overlay.scale}
                min={0.05}
                max={1}
                step={0.01}
                unit="%"
                format={(v) => String(Math.round(v * 100))}
                parse={(s) => Number(s) / 100}
                onChange={(v) => patch({ scale: v })}
              />
            </Prop>
          )}
            <>
              <Prop label="Mescla" hint="Screen some o preto (luz); Multiply some o branco (moldura/textura)">
                <Segmented
                  value={overlay.blend}
                  options={[
                    { value: "normal", label: "Normal" },
                    { value: "screen", label: "Screen" },
                    { value: "multiply", label: "Multiply" },
                  ]}
                  onChange={(v) => patch({ blend: v })}
                />
              </Prop>
              <Prop label="Opacidade">
                <Slider
                  value={overlay.opacity}
                  min={0}
                  max={1}
                  step={0.01}
                  unit="%"
                  format={(v) => String(Math.round(v * 100))}
                  parse={(s) => Number(s) / 100}
                  onChange={(v) => patch({ opacity: v })}
                />
              </Prop>
            </>
          {isSplitLayout(overlay.layout) ? (
            <Prop label="Metade" hint="O vídeo principal vai para a outra metade">
              <Segmented
                value={overlay.layout}
                options={[
                  { value: "split-top", label: "Cima" },
                  { value: "split-bottom", label: "Baixo" },
                ]}
                onChange={(v) => patch({ layout: v })}
              />
            </Prop>
          ) : overlay.layout !== "fullscreen" ? (
            <Prop label="Posição">
              <Segmented
                value={overlay.position}
                options={[
                  { value: "top", label: "Topo" },
                  { value: "center", label: "Centro" },
                  { value: "bottom", label: "Base" },
                ]}
                onChange={(v) => patch({ position: v })}
              />
            </Prop>
          ) : null}
          {overlay.layout !== "sticker" ? (
            <>
              <p className="prop-group">Enquadramento do clipe</p>
              <FramingFields value={overlay.framing} onChange={(framing) => patch({ framing })} />
            </>
          ) : (
            <MirrorField value={overlay.framing} onChange={(framing) => patch({ framing })} />
          )}
          {isSplitLayout(overlay.layout) && mainSource && (
            <>
              <p className="prop-group" title="Vale para todos os trechos desse vídeo">
                Vídeo principal (outra metade)
              </p>
              <FramingFields value={mainSource.framing} onChange={(f) => setSourceFraming(mainSource.id, f)} />
            </>
          )}
          <div className="row row-end">
            <button
              className="sm danger"
              onClick={() => {
                setOverlays(recipe.overlays.filter((o) => o.id !== overlay.id));
                onSelect(null);
              }}
            >
              <Icon name="trash" size={13} /> Remover overlay
            </button>
          </div>
        </Section>
      )}
      {overlay && (
        <Section key={`${overlay.id}-anim`} title="Overlay · entrada e saída">
          <AnimFields
            enter={overlay.enter}
            exit={overlay.exit}
            noneLabel={overlay.layout === "sticker" ? "Padrão (pop / fade)" : "Nenhum (corte seco)"}
            onChange={patch}
          />
        </Section>
      )}
    </>
  );
};
