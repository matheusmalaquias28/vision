import { describe, expect, it } from "vitest";
import { enhanceFilter, voiceEqGains, VOICE_TARGET } from "../src/pipeline/enhance";

describe("tratamento de áudio: equilíbrio de graves e agudos", () => {
  it("voz no equilíbrio de referência não ganha equalização", () => {
    const g = voiceEqGains({ low: -30 + VOICE_TARGET.lowVsMid, mid: -30, high: -30 + VOICE_TARGET.highVsMid });
    expect(g).toEqual({ low: 0, high: 0 });
    expect(enhanceFilter(g)).not.toContain("equalizer");
  });

  it("grave embolado é cortado e voz abafada ganha presença (com limite)", () => {
    expect(voiceEqGains({ low: -27, mid: -30, high: -46 })).toEqual({ low: -5, high: 0 });
    expect(voiceEqGains({ low: -33, mid: -30, high: -60 })).toEqual({ low: 0, high: 5 });
  });

  it("medida que falhou não mexe na voz; sempre normaliza para -14 LUFS", () => {
    expect(voiceEqGains({ low: NaN, mid: -30, high: -40 })).toEqual({ low: 0, high: 0 });
    expect(enhanceFilter({ low: 0, high: 0 })).toContain("loudnorm=I=-14");
  });
});
