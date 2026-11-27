import { describe, expect, it } from "vitest";
import { motionOutputStart } from "../src/motions";
import { parseRecipe } from "../src/schema";
import {
  deleteTimelineItems,
  mergeSelections,
  moveTimelineItems,
  selectionCount,
  selectionFromKeys,
  selectionHas,
  toggleInSelection,
} from "../src/selection";

const recipe = () =>
  parseRecipe({
    version: 2,
    projectId: "t",
    createdAt: "2026-10-01T00:00:00Z",
    sources: [{ id: "src_01", file: "media/a.mp4", durationInSeconds: 30, width: 1080, height: 1920, fps: 30 }],
    timeline: {
      segments: [
        { id: "seg_01", sourceId: "src_01", sourceStart: 0, sourceEnd: 10 },
        { id: "seg_02", sourceId: "src_01", sourceStart: 12, sourceEnd: 30 },
      ],
    },
    captions: {
      blocks: [
        { id: "cap_01", sourceId: "src_01", words: [{ text: "oi", start: 1, end: 1.4 }] },
        { id: "cap_02", sourceId: "src_01", words: [{ text: "tudo", start: 5, end: 5.4 }] },
      ],
    },
    motions: [
      { id: "m1", kind: "keyword", sourceId: "src_01", sourceTime: 2, params: { text: "OI" } },
      { id: "m2", kind: "emoji", sourceId: "src_01", sourceTime: 6, params: { emoji: "🔥" } },
    ],
    audioClips: [
      { id: "a1", kind: "sfx", file: "media/sfx/x.wav", start: 2, duration: 1 },
      { id: "a2", kind: "music", file: "media/music/y.mp3", start: 0, duration: 20 },
    ],
    render: { width: 1080, height: 1920, fps: 30 },
  });

describe("seleção de vários itens na timeline", () => {
  it("chaves do retângulo viram seleção por tipo, sem repetir o trecho das duas trilhas", () => {
    const s = selectionFromKeys(["motion:m1", "audio:a1", "segment:seg_01", "segment:seg_01", "caption:cap_02", "lixo"]);
    expect(s).toEqual({ captions: ["cap_02"], motions: ["m1"], overlays: [], segments: ["seg_01"], audio: ["a1"] });
    expect(selectionCount(s)).toBe(4);
    expect(selectionHas(s, "motion:m1")).toBe(true);
    expect(selectionHas(s, "motion:m2")).toBe(false);
  });

  it("Shift+clique põe e tira; Shift+retângulo soma", () => {
    let s = toggleInSelection(null, "motion:m1");
    s = toggleInSelection(s, "audio:a2");
    expect(selectionCount(s)).toBe(2);
    s = toggleInSelection(s, "motion:m1");
    expect(s.motions).toEqual([]);
    expect(mergeSelections(s, selectionFromKeys(["motion:m2", "audio:a2"]))).toMatchObject({ motions: ["m2"], audio: ["a2"] });
  });

  it("apaga tudo de uma vez", () => {
    const { recipe: out, keptAllSegments } = deleteTimelineItems(
      recipe(),
      selectionFromKeys(["motion:m1", "audio:a1", "caption:cap_01", "segment:seg_02"])
    );
    expect(keptAllSegments).toBe(false);
    expect(out.motions.map((m) => m.id)).toEqual(["m2"]);
    expect(out.audioClips.map((c) => c.id)).toEqual(["a2"]);
    expect(out.captions.blocks.map((b) => b.id)).toEqual(["cap_02"]);
    expect(out.timeline.segments.map((s) => s.id)).toEqual(["seg_01"]);
  });

  it("o vídeo nunca fica sem trecho: com todos selecionados, os trechos ficam e o resto sai", () => {
    const { recipe: out, keptAllSegments } = deleteTimelineItems(
      recipe(),
      selectionFromKeys(["segment:seg_01", "segment:seg_02", "motion:m2"])
    );
    expect(keptAllSegments).toBe(true);
    expect(out.timeline.segments).toHaveLength(2);
    expect(out.motions.map((m) => m.id)).toEqual(["m1"]);
  });

  it("arrasto em grupo sem trecho: motions, overlays e áudio andam juntos; legenda fica", () => {
    const base = recipe();
    const r = { ...base, overlays: [{ ...ov("o1", 4, 6) }] };
    const out = moveTimelineItems(r, selectionFromKeys(["motion:m1", "audio:a1", "overlay:o1", "caption:cap_01"]), 1.5);
    expect(motionOutputStart(out.timeline.segments, out.motions[0])).toBeCloseTo(3.5);
    expect(out.motions[1]).toBe(r.motions[1]); // fora da seleção
    expect(out.audioClips.find((c) => c.id === "a1")!.start).toBe(3.5);
    expect(out.audioClips.find((c) => c.id === "a2")!.start).toBe(0);
    expect(out.overlays[0]).toMatchObject({ start: 5.5, end: 7.5 });
    expect(out.timeline.segments).toBe(r.timeline.segments);
    expect(out.captions).toBe(r.captions);
  });

  it("o motion que cruza um corte passa a ancorar no outro trecho do bruto", () => {
    // seg_01 = bruto 0–10 (saída 0–10); seg_02 = bruto 12–30 (saída 10–28)
    const out = moveTimelineItems(recipe(), selectionFromKeys(["motion:m1", "motion:m2"]), 9);
    expect(out.motions[0]).toMatchObject({ sourceTime: 13 }); // saída 11 → bruto 13
    expect(motionOutputStart(out.timeline.segments, out.motions[1])).toBeCloseTo(15);
  });

  it("o grupo para inteiro na borda (as distâncias entre os itens não mudam)", () => {
    const r = recipe();
    const back = moveTimelineItems(r, selectionFromKeys(["motion:m2", "audio:a1"]), -10);
    // a1 começa em 2: o grupo só pode voltar 2 s
    expect(back.audioClips.find((c) => c.id === "a1")!.start).toBe(0);
    expect(motionOutputStart(back.timeline.segments, back.motions[1])).toBeCloseTo(4);
    const fwd2 = moveTimelineItems({ ...r, overlays: [ov("o1", 20, 26)] }, selectionFromKeys(["overlay:o1", "audio:a1"]), 100);
    expect(fwd2.overlays[0]).toMatchObject({ start: 22, end: 28 }); // vídeo tem 28 s
    expect(fwd2.audioClips.find((c) => c.id === "a1")!.start).toBe(4);
  });

  it("legenda sozinha não anda (é presa à fala do trecho)", () => {
    const r = recipe();
    expect(moveTimelineItems(r, selectionFromKeys(["caption:cap_01"]), 3)).toBe(r);
  });

  it("com trecho na seleção: o trecho muda de lugar e tudo vai junto", () => {
    // seg_01 = saída 0–10, seg_02 = saída 10–28; arrastar seg_01 para depois de seg_02
    const r = { ...recipe(), overlays: [ov("o1", 4, 6)] };
    const sel = selectionFromKeys(["segment:seg_01", "caption:cap_01", "motion:m1", "audio:a1", "overlay:o1"]);
    const out = moveTimelineItems(r, sel, 15);
    expect(out.timeline.segments.map((x) => x.id)).toEqual(["seg_02", "seg_01"]);
    // o bloco andou 18 s (a duração do vizinho): o resto anda o mesmo
    expect(out.overlays[0]).toMatchObject({ start: 22, end: 24 });
    expect(out.audioClips.find((c) => c.id === "a1")!.start).toBe(20);
    // legenda e motion grudados no trecho: mesma âncora no bruto, novo lugar no final
    expect(out.captions).toBe(r.captions);
    expect(out.motions[0]).toBe(r.motions[0]);
    expect(motionOutputStart(out.timeline.segments, out.motions[0])).toBeCloseTo(20);
  });

  it("arrasto curto demais para trocar de lugar não muda nada", () => {
    const r = recipe();
    expect(moveTimelineItems(r, selectionFromKeys(["segment:seg_01", "audio:a1"]), 3)).toBe(r);
  });

  it("motion selecionado de um trecho que ficou anda a mesma distância do bloco", () => {
    const base = recipe();
    const r = { ...base, motions: [...base.motions, { ...base.motions[0], id: "m3", sourceTime: 20 }] }; // saída 18
    const out = moveTimelineItems(r, selectionFromKeys(["segment:seg_02", "motion:m3"]), -15);
    expect(out.timeline.segments.map((x) => x.id)).toEqual(["seg_02", "seg_01"]);
    // seg_02 foi para o começo (andou −10): m3 andou junto com ele, sem retime
    expect(motionOutputStart(out.timeline.segments, out.motions[2])).toBeCloseTo(8);
    // m1 (no seg_01, fora da seleção) segue o próprio trecho, que foi para depois
    expect(motionOutputStart(out.timeline.segments, out.motions[0])).toBeCloseTo(20);
  });

  it("todos os trechos selecionados: o vídeo não tem para onde ir", () => {
    const r = recipe();
    expect(moveTimelineItems(r, selectionFromKeys(["segment:seg_01", "segment:seg_02", "audio:a1"]), 5)).toBe(r);
  });
});

function ov(id: string, start: number, end: number) {
  return parseRecipe({
    version: 2,
    projectId: "t",
    createdAt: "2026-10-01T00:00:00Z",
    sources: [{ id: "src_01", file: "media/a.mp4", durationInSeconds: 30, width: 1080, height: 1920, fps: 30 }],
    timeline: { segments: [{ id: "seg_01", sourceId: "src_01", sourceStart: 0, sourceEnd: 30 }] },
    captions: { blocks: [] },
    overlays: [{ id, kind: "image", file: "media/x.png", start, end }],
    render: { width: 1080, height: 1920, fps: 30 },
  }).overlays[0];
}
