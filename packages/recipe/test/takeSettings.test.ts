import { describe, expect, it } from "vitest";
import { NEUTRAL_GRADE } from "../src/color";
import { parseRecipe } from "../src/schema";
import { copyTakeSettings, isTakeSettings, pasteTakeSettings } from "../src/takeSettings";

const recipe = () =>
  parseRecipe({
    version: 2,
    projectId: "t",
    createdAt: "2026-12-18T00:00:00Z",
    sources: [
      { id: "a", file: "media/a.mp4", durationInSeconds: 30, width: 1080, height: 1920, fps: 30, color: { exposure: 1.2, contrast: 1.1, saturation: 1, temperature: 0 } },
      { id: "b", file: "media/b.mp4", durationInSeconds: 30, width: 1080, height: 1920, fps: 30 },
    ],
    timeline: {
      segments: [
        { id: "s1", sourceId: "a", sourceStart: 0, sourceEnd: 5, framing: { x: 40, y: 30, zoom: 1.3 }, volume: 0.6 },
        { id: "s2", sourceId: "a", sourceStart: 6, sourceEnd: 10 },
        { id: "s3", sourceId: "b", sourceStart: 0, sourceEnd: 5 },
      ],
    },
    captions: { blocks: [] },
    render: { width: 1080, height: 1920, fps: 30 },
  });

describe("ajustes do take", () => {
  it("copia o que vale no trecho (inclusive a cor herdada do vídeo) e cola só nos escolhidos", () => {
    const r = recipe();
    const data = copyTakeSettings(r, "s1")!;
    expect(data.color?.exposure).toBe(1.2);
    expect(data.framing?.zoom).toBe(1.3);
    const out = pasteTakeSettings(r, ["s3"], data);
    const s3 = out.timeline.segments.find((s) => s.id === "s3")!;
    expect([s3.color?.exposure, s3.framing?.zoom, s3.volume]).toEqual([1.2, 1.3, 0.6]);
    // o outro pedaço do vídeo b e o vídeo bruto não mudam
    expect(out.sources[1].color).toBeNull();
    expect(out.timeline.segments.find((s) => s.id === "s2")).toEqual(r.timeline.segments[1]);
  });

  it("original copiado sobre vídeo ajustado vira neutro explícito no trecho", () => {
    const r = recipe();
    const out = pasteTakeSettings(r, ["s2"], copyTakeSettings(r, "s3")!);
    expect(out.timeline.segments[1].color).toEqual(NEUTRAL_GRADE);
    expect(isTakeSettings(copyTakeSettings(r, "s3"))).toBe(true);
    expect(isTakeSettings({ framing: null })).toBe(false);
  });
});
