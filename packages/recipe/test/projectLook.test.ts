import { describe, expect, it } from "vitest";
import { parseRecipe, type Recipe } from "../src/schema";
import { applyProjectLook, foreignProjectFiles, LOOK_PARTS, replaceFilePaths, takeProjectLook } from "../src/projectLook";

const w = (text: string, start: number, sentenceEnd = false) => ({ text, start, end: start + 0.3, ...(sentenceEnd ? { sentenceEnd: true } : {}) });

const make = (id: string, seconds: number, extra: Record<string, unknown> = {}): Recipe =>
  parseRecipe({
    version: 2,
    projectId: id,
    createdAt: "2026-12-18T00:00:00Z",
    sources: [{ id: "a", file: `media/projects/${id}/a.mp4`, durationInSeconds: seconds, width: 1080, height: 1920, fps: 30 }],
    timeline: { segments: [{ id: "s1", sourceId: "a", sourceStart: 0, sourceEnd: seconds }] },
    captions: {
      blocks: [{ id: "cap_01", sourceId: "a", words: [w("um", 0), w("dois", 0.3), w("três", 0.6), w("quatro", 0.9, true), w("cinco", 1.2), w("seis", 1.5, true)] }],
    },
    render: { width: 1080, height: 1920, fps: 30 },
    ...extra,
  });

describe("aplicar o visual nos outros vídeos da demanda", () => {
  const source = make("p1", 60, {
    layerOrder: ["motions", "captions", "overlays", "video"],
    audio: { originalVolume: 1.3 },
    audioClips: [
      { id: "m1", kind: "music", file: "media/projects/p1/assets/trilha.mp3", start: 0, duration: 60, volume: 0.15, fadeOutSeconds: 2, loop: true },
      { id: "x1", kind: "sfx", file: "media/sfx/a.mp3", start: 3, duration: 1, volume: 0.4 },
      { id: "x2", kind: "sfx", file: "media/sfx/b.mp3", start: 9, duration: 1, volume: 0.4 },
    ],
  });
  const look = takeProjectLook({
    ...source,
    captions: { ...source.captions, style: { ...source.captions.style, fontFamily: "Montserrat", blockBy: "sentence", placement: { x: 50, y: 70 } } },
  });

  it("leva legenda, camadas, música e volumes; música cabe na duração do outro", () => {
    const target = make("p2", 30, {
      audioClips: [
        { id: "old", kind: "music", file: "media/music/x.mp3", start: 0, duration: 30, volume: 0.3 },
        { id: "fx", kind: "sfx", file: "media/sfx/c.mp3", start: 5, duration: 1, volume: 0.9 },
      ],
    });
    const out = applyProjectLook(target, look, LOOK_PARTS);
    expect(out.captions.style.fontFamily).toBe("Montserrat");
    expect(out.captions.style.placement).toEqual({ x: 50, y: 70 });
    // por frase: os blocos do outro vídeo são refeitos (2 frases)
    expect(out.captions.blocks.map((b) => b.words.length)).toEqual([4, 2]);
    expect(out.layerOrder[0]).toBe("motions");
    const music = out.audioClips.filter((c) => c.kind === "music");
    expect(music).toHaveLength(1);
    expect(music[0]).toMatchObject({ file: "media/projects/p1/assets/trilha.mp3", duration: 30, volume: 0.15 });
    expect(out.audio.originalVolume).toBe(1.3);
    expect(out.audioClips.find((c) => c.id === "fx")?.volume).toBe(0.4);
    // o que depende da fala não muda
    expect(out.timeline).toEqual(target.timeline);
  });

  it("só as partes escolhidas", () => {
    const target = make("p2", 30);
    const out = applyProjectLook(target, look, ["layers"]);
    expect(out.layerOrder[0]).toBe("motions");
    expect(out.captions).toEqual(target.captions);
    expect(out.audioClips).toEqual(target.audioClips);
  });

  it("acha os arquivos de outro projeto e troca o caminho", () => {
    const out = applyProjectLook(make("p2", 30), look, ["music"]);
    const files = foreignProjectFiles(out.audioClips, "p2");
    expect(files).toEqual(["media/projects/p1/assets/trilha.mp3"]);
    const fixed = replaceFilePaths(out.audioClips, { [files[0]]: "media/projects/p2/assets/trilha.mp3" });
    expect(fixed[0].file).toBe("media/projects/p2/assets/trilha.mp3");
    expect(foreignProjectFiles(fixed, "p2")).toEqual([]);
  });
});
