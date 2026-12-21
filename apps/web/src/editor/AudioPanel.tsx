import {
  acceptAudioClip,
  createAudioClip,
  defaultMusicWant,
  EASING_LABEL,
  EASINGS,
  outputDuration,
  rankMusic,
  swapMusicClip,
  type Asset,
  type AudioClip,
  type Easing,
  type Recipe,
  MAX_VOLUME,
  MONO_FROM_LABEL,
  sourcesWithoutMono,
} from "@vision/recipe";
import React, { useEffect, useState } from "react";
import {
  enhanceAudioApi,
  listMusic,
  listSfx,
  monoAudioApi,
  type MusicTrack,
} from "../api";
import { Prop, ScrubNumber, Section, Select, Slider, Toggle } from "../ui/controls";
import { Icon } from "./Icon";

const pct = {
  format: (v: number) => String(Math.round(v * 100)),
  parse: (s: string) => Number(s) / 100,
};

interface AudioPanelProps {
  recipe: Recipe;
  playheadSeconds: number;
  onChange: (recipe: Recipe) => void;
  /** Substitui a receita por uma versão vinda do servidor (limpa o dirty) */
  onServerUpdate: (recipe: Recipe) => void;
  /** Aplica um resultado do servidor sobre a receita atual (não perde edição feita enquanto rodava) */
  onServerPatch: (saved: Recipe | null, patch: (r: Recipe) => Recipe) => void;
  /** Grava as edições antes de uma ação do servidor (ele lê a receita gravada) */
  saveIfDirty: () => Promise<Recipe | null>;
  /** Clipe de música/SFX selecionado na timeline */
  selectedClipId: string | null;
  onSelectClip: (id: string | null) => void;
  /** Vários clipes de áudio selecionados na timeline (retângulo / Shift+clique) */
  multiAudioIds: string[];
  /** Músicas da biblioteca (com estilo analisado) para "outra música" */
  musicAssets: Asset[];
}

export const AudioPanel: React.FC<AudioPanelProps> = ({
  recipe,
  playheadSeconds,
  onChange,
  onServerUpdate,
  onServerPatch,
  saveIfDirty,
  selectedClipId,
  onSelectClip,
  multiAudioIds,
  musicAssets,
}) => {
  /** Faixas já oferecidas nesta sessão: "outra música" não repete */
  const [tried, setTried] = useState<string[]>([]);
  const [tracks, setTracks] = useState<MusicTrack[]>([]);
  const [sfxFiles, setSfxFiles] = useState<MusicTrack[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const selected = recipe.audioClips.find((c) => c.id === selectedClipId) ?? null;
  const musicCount = recipe.audioClips.filter((c) => c.kind === "music").length;
  const sfxClips = recipe.audioClips.filter((c) => c.kind === "sfx");
  const sfxCount = sfxClips.length;
  /** Volume que aparece no "de todos": o mais comum entre os clipes (vira o de todos ao mexer) */
  const commonVolume = (clips: AudioClip[]) => {
    const count = new Map<number, number>();
    for (const c of clips) count.set(c.volume, (count.get(c.volume) ?? 0) + 1);
    return [...count.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0.5;
  };
  const sfxVolume = commonVolume(sfxClips);
  const multiClips = recipe.audioClips.filter((c) => multiAudioIds.includes(c.id));
  const setVolumes = (ids: Set<string>, v: number) =>
    onChange({ ...recipe, audioClips: recipe.audioClips.map((c) => (ids.has(c.id) ? { ...c, volume: v } : c)) });
  const noEnhanced = recipe.sources.every((s) => s.enhancedAudio === null);

  useEffect(() => {
    listMusic().then(setTracks).catch(() => setTracks([]));
    listSfx().then(setSfxFiles).catch(() => setSfxFiles([]));
  }, []);

  /** Tratar: o servidor só gera os arquivos; o resto da edição (inclusive o feito enquanto trata) fica */
  const enhance = async () => {
    setBusy("enhance");
    setError(null);
    try {
      const saved = await saveIfDirty();
      const done = await enhanceAudioApi(recipe.projectId);
      const files = new Map(done.sources.map((s) => [s.id, s]));
      onServerPatch(saved, (cur) => ({
        ...cur,
        sources: cur.sources.map((s) => {
          const d = files.get(s.id);
          return d ? { ...s, enhancedAudio: d.enhancedAudio ?? s.enhancedAudio, mono: d.mono ?? s.mono } : s;
        }),
        audio: { ...cur.audio, useEnhanced: done.audio.useEnhanced },
      }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  /** Áudio mono: a primeira vez gera os arquivos no servidor; depois liga e desliga na hora */
  const makeMono = async () => {
    setBusy("mono");
    setError(null);
    try {
      const saved = await saveIfDirty();
      const done = await monoAudioApi(recipe.projectId);
      const files = new Map(done.sources.map((s) => [s.id, s.mono]));
      onServerPatch(saved, (cur) => ({
        ...cur,
        sources: cur.sources.map((s) => ({ ...s, mono: files.get(s.id) ?? s.mono })),
        audio: { ...cur.audio, useMono: true },
      }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };
  const monoMissing = sourcesWithoutMono(recipe).length;
  const monoFrom = [...new Set(recipe.sources.flatMap((s) => (s.mono ? [s.mono.from] : [])))];

  const setAudio = (patch: Partial<Recipe["audio"]>) =>
    onChange({ ...recipe, audio: { ...recipe.audio, ...patch } });

  const setClip = (patch: Partial<AudioClip>) => {
    if (!selected) return;
    onChange({
      ...recipe,
      audioClips: recipe.audioClips.map((c) => (c.id === selected.id ? { ...c, ...patch } : c)),
    });
  };

  const addClip = (kind: AudioClip["kind"], file: string) => {
    const clip = createAudioClip({
      id: `aud_${Date.now().toString(36)}`,
      kind,
      file,
      start: playheadSeconds,
      videoDuration: outputDuration(recipe.timeline.segments),
    });
    onChange({ ...recipe, audioClips: [...recipe.audioClips, clip] });
    onSelectClip(clip.id);
  };

  return (
    <>
      <Section title="Fala">
        <Prop label="Volume">
          <Slider
            value={recipe.audio.originalVolume}
            min={0}
            max={MAX_VOLUME}
            step={0.01}
            unit="%"
            {...pct}
            onChange={(v) => setAudio({ originalVolume: v })}
          />
        </Prop>
        <Prop label="Áudio tratado" hint="Redução de ruído, graves e agudos equilibrados pela medida da voz e volume normalizado (−14 LUFS)">
          <Toggle
            checked={recipe.audio.useEnhanced}
            disabled={noEnhanced}
            onChange={(v) => setAudio({ useEnhanced: v })}
            label="Usar áudio tratado"
          />
          <button
            className="sm"
            disabled={busy !== null}
            onClick={enhance}
          >
            <Icon name="wand" size={13} />
            {busy === "enhance" ? "Tratando…" : noEnhanced ? "Tratar" : "Tratar de novo"}
          </button>
        </Prop>
        <Prop label="Áudio mono" hint="Para vídeo com o som saindo de um lado só: a mesma fala nos dois lados, no preview e no MP4. Vale para todos os vídeos do projeto">
          <Toggle
            checked={recipe.audio.useMono}
            disabled={busy !== null}
            onChange={(v) => (v && monoMissing > 0 ? void makeMono() : setAudio({ useMono: v }))}
            label="Áudio mono"
          />
          {busy === "mono" ? (
            <span className="cr-muted">Preparando…</span>
          ) : (
            recipe.audio.useMono &&
            monoMissing > 0 && (
              <button className="sm" disabled={busy !== null} title="Vídeo inserido depois de ligar o mono" onClick={makeMono}>
                Aplicar nos vídeos novos ({monoMissing})
              </button>
            )
          )}
        </Prop>
        {recipe.audio.useMono && monoFrom.length > 0 && (
          <p className="prop-hint">
            {recipe.sources.length === 1 || monoFrom.length === 1
              ? `Neste projeto: ${MONO_FROM_LABEL[monoFrom[0]]}.`
              : recipe.sources
                  .filter((s) => s.mono)
                  .map((s) => `${s.name || s.file.split("/").pop()}: ${MONO_FROM_LABEL[s.mono!.from]}`)
                  .join(" · ")}
          </p>
        )}
      </Section>

      {multiClips.length > 1 && (
        <Section title={`${multiClips.length} áudios selecionados`}>
          <Prop label="Volume" hint="Todos os clipes selecionados na timeline ficam com este volume">
            <Slider
              value={commonVolume(multiClips)}
              min={0}
              max={MAX_VOLUME}
              step={0.01}
              unit="%"
              {...pct}
              onChange={(v) => setVolumes(new Set(multiClips.map((c) => c.id)), v)}
            />
          </Prop>
        </Section>
      )}

      {selected && (
        <Section
          title={selected.kind === "music" ? "Música selecionada" : selected.kind === "voice" ? "Narração selecionada" : "Efeito selecionado"}
          actions={selected.status === "pending" ? <span className="pill pending">sugestão</span> : null}
        >
          {selected.kind === "music" && (
            <MusicChoice
              clip={selected}
              recipe={recipe}
              musicAssets={musicAssets}
              tried={tried}
              onTried={(id) => setTried((t) => [...t, id])}
              onChange={onChange}
              onReject={() => {
                onChange({ ...recipe, audioClips: recipe.audioClips.filter((c) => c.id !== selected.id) });
                onSelectClip(null);
              }}
            />
          )}
          <p className="note clip-file" title={selected.file}>
            {selected.file.split("/").pop()} · {selected.start.toFixed(2)}s, {selected.duration.toFixed(2)}s
          </p>
          <Prop label="Volume">
            <Slider
              value={selected.volume}
              min={0}
              max={MAX_VOLUME}
              step={0.01}
              unit="%"
              {...pct}
              onChange={(v) => setClip({ volume: v })}
            />
          </Prop>
          <Prop label="Fade in / out">
            <ScrubNumber
              value={selected.fadeInSeconds}
              min={0}
              max={Math.min(10, selected.duration)}
              step={0.5}
              unit="s"
              pxPerStep={10}
              onChange={(v) => setClip({ fadeInSeconds: v })}
            />
            <ScrubNumber
              value={selected.fadeOutSeconds}
              min={0}
              max={Math.min(10, selected.duration)}
              step={0.5}
              unit="s"
              pxPerStep={10}
              onChange={(v) => setClip({ fadeOutSeconds: v })}
            />
          </Prop>
          {(selected.fadeInSeconds > 0 || selected.fadeOutSeconds > 0) && (
            <Prop label="Curva in / out" hint="Ease in: começa devagar · Ease out: termina devagar · Linear: constante">
              <Select
                value={selected.fadeInCurve}
                disabled={selected.fadeInSeconds <= 0}
                onChange={(e) => setClip({ fadeInCurve: e.target.value as Easing })}
              >
                {EASINGS.map((c) => (
                  <option key={c} value={c}>
                    {EASING_LABEL[c]}
                  </option>
                ))}
              </Select>
              <Select
                value={selected.fadeOutCurve}
                disabled={selected.fadeOutSeconds <= 0}
                onChange={(e) => setClip({ fadeOutCurve: e.target.value as Easing })}
              >
                {EASINGS.map((c) => (
                  <option key={c} value={c}>
                    {EASING_LABEL[c]}
                  </option>
                ))}
              </Select>
            </Prop>
          )}
          <Prop label="Começar o arquivo em" hint="Pula o início do arquivo (o mesmo que aparar a borda esquerda)">
            <ScrubNumber
              value={selected.offset}
              min={0}
              step={0.5}
              unit="s"
              onChange={(v) => setClip({ offset: v })}
            />
          </Prop>
          <Prop label="Repetir" hint="Recomeça o arquivo se o clipe for mais longo que ele">
            <Toggle checked={selected.loop} onChange={(v) => setClip({ loop: v })} label="Repetir em loop" />
          </Prop>
          <div className="row">
            <span className="note">Arraste na timeline para mover ou aparar · C corta · Ctrl+D duplica</span>
            <span className="spacer" />
            <button
              className="sm danger"
              onClick={() => {
                onChange({ ...recipe, audioClips: recipe.audioClips.filter((c) => c.id !== selected.id) });
                onSelectClip(null);
              }}
            >
              <Icon name="trash" size={13} />
              Remover
            </button>
          </div>
        </Section>
      )}

      <Section title="Música de fundo" defaultOpen={!selected}>
        {tracks.length > 0 ? (
          <Prop label="No playhead">
            <Select
              value=""
              onChange={(e) => {
                if (e.target.value) addClip("music", e.target.value);
              }}
            >
              <option value="">+ Adicionar em {playheadSeconds.toFixed(1)}s</option>
              {tracks.map((t) => (
                <option key={t.file} value={t.file}>
                  {t.name}
                </option>
              ))}
            </Select>
          </Prop>
        ) : (
          <p className="note">Coloque arquivos de áudio em media/music para aparecerem aqui.</p>
        )}
        <p className="note">
          {musicCount > 0 ? `${musicCount} na timeline · ` : ""}Ou arraste uma música da Biblioteca direto
          para a trilha.
        </p>
      </Section>

      <Section title="Efeitos sonoros" defaultOpen={sfxCount > 0 && !selected}>
        {sfxFiles.length > 0 ? (
          <Prop label="No playhead">
            <Select
              value=""
              onChange={(e) => {
                if (e.target.value) addClip("sfx", e.target.value);
              }}
            >
              <option value="">+ Adicionar em {playheadSeconds.toFixed(1)}s</option>
              {sfxFiles.map((s) => (
                <option key={s.file} value={s.file}>
                  {s.name}
                </option>
              ))}
            </Select>
          </Prop>
        ) : (
          <p className="note">Coloque arquivos de áudio em media/sfx para aparecerem aqui.</p>
        )}
        {sfxCount > 0 && (
          <Prop
            label="Volume de todos"
            hint="Põe todos os efeitos sonoros (inclusive os sons dos motions e das transições) no mesmo volume de uma vez"
          >
            <Slider
              value={sfxVolume}
              min={0}
              max={MAX_VOLUME}
              step={0.01}
              unit="%"
              {...pct}
              onChange={(v) =>
                onChange({ ...recipe, audioClips: recipe.audioClips.map((c) => (c.kind === "sfx" ? { ...c, volume: v } : c)) })
              }
            />
          </Prop>
        )}
        {sfxCount > 0 && (
          <div className="row">
            <span className="note">{sfxCount} na timeline</span>
            <span className="spacer" />
            <button
              className="sm danger"
              onClick={() =>
                onChange({ ...recipe, audioClips: recipe.audioClips.filter((c) => c.kind !== "sfx") })
              }
            >
              Limpar todos
            </button>
          </div>
        )}
      </Section>

      {recipe.audio.narration && (
        <Section title="Narração antiga">
          <p className="note">
            Narração gerada pelo fluxo antigo (fora da timeline). As novas ficam na aba Narração, como clipe na trilha
            Narração.
          </p>
          <div className="row">
            <span className="spacer" />
            <button
              className="sm danger"
              onClick={() =>
                onChange({
                  ...recipe,
                  audio: { ...recipe.audio, narration: null },
                  captions: {
                    ...recipe.captions,
                    blocks: recipe.captions.blocks.filter((b) => b.sourceId !== null),
                  },
                })
              }
            >
              Remover narração antiga
            </button>
          </div>
        </Section>
      )}
      {error && <p className="note error" style={{ padding: "8px 12px" }}>{error}</p>}
    </>
  );
};

/**
 * Trilha sugerida pela IA (pendente: toca no preview, não vai para o MP4) ou
 * qualquer música: aceitar, pedir outra (próxima faixa que combina com o que
 * o vídeo pede, pelo estilo analisado da biblioteca) ou recusar.
 */
const MusicChoice: React.FC<{
  clip: AudioClip;
  recipe: Recipe;
  musicAssets: Asset[];
  tried: string[];
  onTried: (assetId: string) => void;
  onChange: (recipe: Recipe) => void;
  onReject: () => void;
}> = ({ clip, recipe, musicAssets, tried, onTried, onChange, onReject }) => {
  const asset = musicAssets.find((a) => a.id === clip.assetId);
  const pending = clip.status === "pending";
  const nextPick = () => {
    const ranked = rankMusic(musicAssets, recipe.musicWant ?? defaultMusicWant(), {
      exclude: [...tried, ...(clip.assetId ? [clip.assetId] : [])],
    });
    return ranked[0] ?? null;
  };
  const analyzed = musicAssets.some((a) => a.music);
  return (
    <div className="music-choice">
      <div className="music-choice-name">
        <Icon name="music" size={13} />
        <strong>{asset?.name ?? clip.file.split("/").pop()}</strong>
      </div>
      {(clip.note || asset?.music) && (
        <p className="prop-hint">
          {clip.note || ""}
          {asset?.music?.description ? `${clip.note ? " — " : ""}${asset.music.description}` : ""}
        </p>
      )}
      {pending && (
        <p className="prop-hint">Sugestão da IA: toca no preview, mas só entra no vídeo final se você aceitar.</p>
      )}
      <div className="row">
        {pending && (
          <button className="sm accept" onClick={() => onChange(acceptAudioClip(recipe, clip.id))}>
            <Icon name="check" size={13} /> Aceitar
          </button>
        )}
        <button
          className="sm"
          disabled={!analyzed}
          title={analyzed ? "Próxima faixa da biblioteca que combina com o vídeo" : "Músicas da biblioteca ainda não analisadas (npm run cli -- library music)"}
          onClick={() => {
            const pick = nextPick();
            if (!pick) return;
            if (clip.assetId) onTried(clip.assetId);
            onChange(swapMusicClip(recipe, clip.id, pick));
          }}
        >
          <Icon name="refresh" size={13} /> Outra música
        </button>
        {pending && (
          <button className="sm reject" onClick={onReject}>
            Recusar
          </button>
        )}
      </div>
    </div>
  );
};
