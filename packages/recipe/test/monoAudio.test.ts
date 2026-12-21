import { describe, expect, it } from "vitest";
import { recipeMediaFiles } from "../src/mediaRefs";
import { sourceAudioFile, sourcesWithoutMono } from "../src/monoAudio";
import { parseRecipe } from "../src/schema";

const recipe = (source: Record<string, unknown> = {}) =>
  parseRecipe({
    version: 2,
    projectId: "t",
    createdAt: "2026-12-21T00:00:00Z",
    sources: [{ id: "src_01", file: "media/a.mp4", durationInSeconds: 30, width: 1080, height: 1920, fps: 30, ...source }],
    timeline: { segments: [{ id: "seg_01", sourceId: "src_01", sourceStart: 0, sourceEnd: 5 }] },
    captions: {},
    render: { width: 1080, height: 1920, fps: 30 },
  });
const mono = { file: "media/mono.m4a", enhanced: "media/mono-enhanced.m4a", from: "left" };

describe("som que toca no lugar do som do vídeo", () => {
  const all = recipe({ enhancedAudio: "media/enhanced.m4a", mono }).sources[0];
  it.each([
    [false, false, null],
    [true, false, "media/enhanced.m4a"],
    [false, true, "media/mono.m4a"],
    [true, true, "media/mono-enhanced.m4a"],
  ])("tratado %s, mono %s → %s", (useEnhanced, useMono, file) => {
    expect(sourceAudioFile(all, { useEnhanced, useMono })).toBe(file);
  });

  it("projeto antigo continua com o som do vídeo; vídeo sem som não quebra", () => {
    const old = recipe();
    expect(old.audio.useMono).toBe(false);
    expect(sourceAudioFile(old.sources[0], old.audio)).toBeNull();
    expect(sourcesWithoutMono(old)).toHaveLength(1);
    const silent = recipe({ mono: { file: null, from: "none" } });
    expect(sourceAudioFile(silent.sources[0], { useEnhanced: false, useMono: true })).toBeNull();
    expect(sourcesWithoutMono(silent)).toEqual([]);
  });

  it("o render leva os arquivos do mono", () => {
    expect(recipeMediaFiles(recipe({ mono }))).toEqual(expect.arrayContaining(["media/mono.m4a", "media/mono-enhanced.m4a"]));
  });
});
