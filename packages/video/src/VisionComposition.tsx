import React, { useMemo } from "react";
import {
  AbsoluteFill,
  Audio,
  interpolate,
  OffthreadVideo,
  Sequence,
  useCurrentFrame,
  useCurrentScale,
  useVideoConfig,
} from "remotion";
import {
  activeSplitAt,
  captionHiddenRanges,
  colorFilterCss,
  segmentColor,
  framingStyle,
  placeMotions,
  segmentFraming,
  sourceAudioFile,
  sharpenFilter,
  temperatureLayer,
  zoomAt,
  type Recipe,
  type Segment,
  type Source,
  type VisualLayer,
} from "@vision/recipe";
import { useElementAnim, withAnim } from "./anim";
import { AudioClips } from "./AudioClips";
import { Captions } from "./Captions";
import { Motions } from "./Motions";
import { Overlays } from "./Overlays";
import { mediaSrc } from "./media";

/** Vídeo de um segmento com o ajuste de cor da fonte (zoom é sempre motion, visível na timeline) */
const SegmentVideo: React.FC<{
  source: Source;
  segment: Segment;
  originalVolume: number;
  /** som que toca no lugar do som do vídeo (tratado e/ou mono); null = o do vídeo */
  audioFile: string | null;
  /** cópia leve do bruto (só no editor) */
  proxyFile?: string;
}> = ({ source, segment, originalVolume, audioFile, proxyFile }) => {
  const { fps, width } = useVideoConfig();
  // trecho mudo (som extraído para a trilha de Efeitos): nem o original nem o tratado/mono
  const muted = segment.muted === true;
  // volume do trecho (linha de volume na timeline) × volume geral do vídeo
  const volume = originalVolume * (segment.volume ?? 1);
  const trim = Math.round(segment.sourceStart * fps);
  // cor do take (trecho ajustado à parte) ou a do vídeo bruto
  const grade = segmentColor(segment, source);
  const temp = temperatureLayer(grade);
  // no Player o quadro aparece encolhido: o raio acompanha (no render a escala é 1)
  const viewScale = useCurrentScale();
  const sharpen = sharpenFilter(grade, { compositionWidth: width, viewScale });
  // id único por trecho: vários trechos ficam montados ao mesmo tempo (premount)
  const sharpenId = `vision-sharpen-${segment.id}`;
  const filter = [colorFilterCss(grade), sharpen ? `url(#${sharpenId})` : undefined].filter(Boolean).join(" ");
  // entrada/saída do trecho (o fundo do quadro aparece por trás: preto)
  const anim = useElementAnim(segment.enter, segment.exit);
  return (
    <>
      {sharpen && (
        // máscara de nitidez: (1 + k)·original − k·desfocado
        <svg width={0} height={0} style={{ position: "absolute" }} aria-hidden>
          <filter id={sharpenId} colorInterpolationFilters="sRGB">
            <feGaussianBlur in="SourceGraphic" stdDeviation={sharpen.radius} result="blur" />
            <feComposite in="SourceGraphic" in2="blur" operator="arithmetic" k1={0} k2={1 + sharpen.amount} k3={-sharpen.amount} k4={0} />
          </filter>
        </svg>
      )}
      {/* isolado: a camada de temperatura só mistura com o vídeo, nunca com legenda/motions */}
      <AbsoluteFill style={withAnim({ isolation: "isolate", overflow: "hidden" }, anim)}>
        <OffthreadVideo
          src={mediaSrc(proxyFile ?? source.file)}
          trimBefore={trim}
          volume={audioFile || muted ? 0 : volume}
          muted={audioFile !== null || muted}
          // Player: volume acima de 100% só toca pelo ganho da Web Audio API
          useWebAudioApi
          pauseWhenBuffering
          style={{
            width: "100%",
            height: "100%",
            objectFit: "cover",
            // enquadramento: o que aparece quando o vídeo é cortado (metade do split, vídeo horizontal);
            // o do trecho vence o da fonte
            ...framingStyle(segmentFraming(segment, source)),
            filter: filter || undefined,
          }}
        />
        {temp && (
          <AbsoluteFill style={{ backgroundColor: temp.color, opacity: temp.opacity, mixBlendMode: "soft-light" }} />
        )}
      </AbsoluteFill>
      {audioFile && !muted ? (
        <Audio
          // a chave remonta o áudio ao ligar/desligar tratado e mono no Player
          key={audioFile}
          src={mediaSrc(audioFile)}
          trimBefore={trim}
          volume={volume}
          useWebAudioApi
        />
      ) : null}
    </>
  );
};

// type (não interface): o Composition do Remotion exige props indexáveis
export type VisionCompositionProps = {
  recipe: Recipe;
  /** Editor: mostra motions sugeridos (pendentes) como prévia. Render: false. */
  previewPending?: boolean;
  /**
   * Editor: bruto → cópia leve (720p) para o Player não travar baixando o
   * bruto pesado. Render: nunca (lê sempre `source.file`).
   */
  mediaProxies?: Record<string, string>;
};

export const VisionComposition: React.FC<VisionCompositionProps> = ({
  recipe,
  previewPending = false,
  mediaProxies,
}) => {
  const { fps } = useVideoConfig();
  const frame = useCurrentFrame();
  const placed = useMemo(
    () => placeMotions(recipe, previewPending),
    [recipe, previewPending]
  );
  // um único compositor de câmera: escala e foco do zoom dominante
  const camera = zoomAt(placed, frame / fps);
  const sourcesById = new Map(recipe.sources.map((s) => [s.id, s]));

  let cursor = 0;
  const sequences = recipe.timeline.segments.map((seg) => {
    const source = sourcesById.get(seg.sourceId);
    const durationInFrames = Math.max(
      1,
      Math.round((seg.sourceEnd - seg.sourceStart) * fps)
    );
    const from = cursor;
    cursor += durationInFrames;
    if (!source) return null;
    return (
      // premountFor monta o <video> do próximo segmento com antecedência —
      // sem isso o preview trava em cada corte
      <Sequence
        key={seg.id}
        from={from}
        durationInFrames={durationInFrames}
        premountFor={Math.round(fps * 3)}
      >
        <SegmentVideo
          source={source}
          segment={seg}
          originalVolume={recipe.audio.originalVolume}
          audioFile={sourceAudioFile(source, recipe.audio)}
          proxyFile={mediaProxies?.[source.file]}
        />
      </Sequence>
    );
  });

  // split ativo: o vídeo principal ocupa só a outra metade (não fica escondido atrás do clipe)
  const split = activeSplitAt(recipe, frame / fps);
  // (AbsoluteFill fixa height 100%: a metade precisa de height explícito)
  const videoArea: React.CSSProperties = !split
    ? {}
    : { height: "50%", top: split.mainHalf === "top" ? 0 : "50%", overflow: "hidden" };

  const layers: Record<VisualLayer, React.ReactNode> = {
    video: (
      <AbsoluteFill style={videoArea}>
        {/* foco padrão um pouco acima do centro: enquadra rosto em vídeo vertical */}
        <AbsoluteFill
          style={{ transform: `scale(${camera.scale})`, transformOrigin: `${camera.focusX}% ${camera.focusY}%` }}
        >
          {sequences}
        </AbsoluteFill>
      </AbsoluteFill>
    ),
    overlays: <Overlays recipe={recipe} />,
    motions: (
      <Motions placed={placed} style={recipe.captions.style} defaultAccent={recipe.motionStyle?.accentColor ?? null} />
    ),
    // tela cheia com texto: a legenda sai enquanto ela está no ar (opção do motion)
    captions: <Captions recipe={recipe} hiddenRanges={captionHiddenRanges(placed)} />,
  };

  return (
    <AbsoluteFill style={{ backgroundColor: "black" }}>
      {/* do fundo para a frente: layerOrder lista da frente para o fundo */}
      {[...recipe.layerOrder].reverse().map((layer) => (
        <React.Fragment key={layer}>{layers[layer]}</React.Fragment>
      ))}
      {recipe.audio.narration ? (
        <Sequence from={Math.round(recipe.audio.narration.offsetSeconds * fps)}>
          <Audio
            src={mediaSrc(recipe.audio.narration.file)}
            volume={recipe.audio.narration.volume}
          />
        </Sequence>
      ) : null}
      {/* trilha sugerida pela IA (pendente) só toca no preview, nunca no MP4 */}
      <AudioClips clips={recipe.audioClips.filter((c) => c.status !== "pending" || previewPending)} />
    </AbsoluteFill>
  );
};
