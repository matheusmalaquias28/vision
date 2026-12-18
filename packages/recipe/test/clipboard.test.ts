import { describe, expect, it } from "vitest";
import { copyItems, pasteItems, splitItemAt } from "../src/clipboard";
import { placeMotions } from "../src/motions";
import { parseRecipe } from "../src/schema";
import { outputDuration } from "../src/time";
import { overlayMediaStartForTrim } from "../src/placement";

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
    captions: { blocks: [] },
    motions: [
      { id: "m1", kind: "keyword", sourceId: "src_01", sourceTime: 2, durationSeconds: 2, status: "pending", origin: "ai", group: "impact-hook:1", params: { text: "OI" } },
      { id: "m2", kind: "zoom", sourceId: "src_01", sourceTime: 2.5, durationSeconds: 1, status: "accepted", group: "impact-hook:1", params: {} },
    ],
    overlays: [{ id: "o1", kind: "title", text: "A", start: 1, end: 3 }],
    audioClips: [{ id: "a1", kind: "sfx", file: "media/sfx/x.wav", start: 2, duration: 1, motionId: "m1" }],
    render: { width: 1080, height: 1920, fps: 30 },
  });

describe("clipboard", () => {
  it("copia com início relativo e cola o grupo no instante pedido", () => {
    const r = recipe();
    const data = copyItems(r, ["motion:m1", "motion:m2", "overlay:o1", "caption:x"])!;
    expect(data.items.map((i) => [i.kind, i.offset])).toEqual([
      ["overlay", 0],
      ["motion", 1],
      ["motion", 1.5],
    ]);
    const { recipe: out, keys } = pasteItems(r, data, 20);
    expect(keys).toHaveLength(3);
    const placed = placeMotions(out, true).filter((p) => keys.includes(`motion:${p.motion.id}`));
    expect(placed.map((p) => p.outputStart)).toEqual([21, 21.5]);
    // colado vira seu (aceito) e é um combo novo, separado do original
    expect(placed.every((p) => p.motion.status === "accepted" && p.motion.group !== "impact-hook:1")).toBe(true);
    expect(new Set(placed.map((p) => p.motion.group)).size).toBe(1);
    expect(out.overlays.find((o) => keys.includes(`overlay:${o.id}`))).toMatchObject({ start: 20, end: 22 });
  });

  it("som colado não fica preso ao motion original", () => {
    const r = recipe();
    const { recipe: out, keys } = pasteItems(r, copyItems(r, ["audio:a1"])!, 5);
    const clip = out.audioClips.find((c) => keys.includes(`audio:${c.id}`))!;
    expect(clip).toMatchObject({ start: 5, motionId: null });
  });

  it("trecho de vídeo colado entra na emenda mais perto", () => {
    const r = recipe();
    const { recipe: out } = pasteItems(r, copyItems(r, ["segment:seg_01"])!, 9);
    expect(out.timeline.segments.map((s) => s.sourceStart)).toEqual([0, 0, 12]);
    expect(outputDuration(out.timeline.segments)).toBe(38);
    expect(new Set(out.timeline.segments.map((s) => s.id)).size).toBe(3);
  });

  it("divide trecho, áudio e overlay no instante; fora do item não muda", () => {
    const r = recipe();
    expect(splitItemAt(r, "segment:seg_02", 15).timeline.segments).toHaveLength(3);
    expect(splitItemAt(r, "segment:seg_02", 5)).toBe(r);
    expect(splitItemAt(r, "audio:a1", 2.5).audioClips).toHaveLength(2);
    const ov = splitItemAt(r, "overlay:o1", 2).overlays;
    expect(ov.map((o) => [o.start, o.end])).toEqual([
      [1, 2],
      [2, 3],
    ]);
  });

  it("lâmina em motion: dois pedaços, o segundo ancorado no corte", () => {
    const r = recipe();
    const out = splitItemAt(r, "motion:m1", 3);
    const parts = placeMotions(out, true).filter((p) => p.motion.kind === "keyword");
    expect(parts.map((p) => [p.outputStart, p.motion.durationSeconds])).toEqual([
      [2, 1],
      [3, 1],
    ]);
    expect(parts[1].motion).toMatchObject({ group: "impact-hook:1", params: { text: "OI" } });
    // pedaço menor que o mínimo: não divide
    expect(splitItemAt(r, "motion:m1", 2.05)).toBe(r);
  });

  it("lâmina na legenda: palavras vão para o lado do meio delas", () => {
    const base = recipe();
    const r = parseRecipe({
      ...base,
      captions: {
        blocks: [
          {
            id: "b1",
            sourceId: "src_01",
            words: [
              { text: "um", start: 13, end: 13.4 },
              { text: "dois", start: 13.5, end: 14 },
              { text: "três", start: 14.2, end: 14.8 },
            ],
          },
        ],
      },
    });
    // 13.9 s da fonte = 11.9 s do vídeo final (o 1º trecho tem 10 s, o 2º começa em 12)
    const blocks = splitItemAt(r, "caption:b1", 11.9).captions.blocks;
    expect(blocks.map((b) => b.words.map((w) => w.text))).toEqual([["um", "dois"], ["três"]]);
    expect(splitItemAt(r, "caption:b1", 10.5)).toBe(r);

    // duração ajustada à mão: o início fica no 1º pedaço, o fim no 2º
    const manual = {
      ...r,
      captions: { ...r.captions, blocks: r.captions.blocks.map((b) => ({ ...b, start: 12.5, end: 15.5 })) },
    };
    const parts = splitItemAt(manual, "caption:b1", 11.9).captions.blocks;
    expect(parts.map((b) => [b.start, b.end])).toEqual([
      [12.5, null],
      [null, 15.5],
    ]);
  });

  it("dividir mantém a entrada no 1º pedaço e a saída no 2º", () => {
    const base = recipe();
    const fade = { effect: "fade" as const, duration: 0.5, easing: "ease-out" as const };
    const r = {
      ...base,
      overlays: base.overlays.map((o) => ({ ...o, enter: fade, exit: fade })),
      timeline: {
        ...base.timeline,
        segments: base.timeline.segments.map((s) => ({ ...s, enter: fade, exit: fade })),
      },
    };
    const ov = splitItemAt(r, "overlay:o1", 2).overlays;
    expect(ov.map((o) => [o.enter?.effect ?? null, o.exit?.effect ?? null])).toEqual([
      ["fade", null],
      [null, "fade"],
    ]);
    const segs = splitItemAt(r, "segment:seg_02", 15).timeline.segments.slice(1);
    expect(segs.map((s) => [s.enter?.effect ?? null, s.exit?.effect ?? null])).toEqual([
      ["fade", null],
      [null, "fade"],
    ]);
  });
});

describe("B-roll dividido continua de onde parou", () => {
  const broll = (o: Record<string, unknown>) => {
    const r = recipe();
    return parseRecipe({ ...r, overlays: [{ id: "b1", kind: "video", file: "media/b.mp4", start: 2, end: 8, layout: "fullscreen", ...o }] });
  };

  it("o 2º pedaço começa no ponto do arquivo onde o 1º parou", () => {
    const out = splitItemAt(broll({ mediaDurationSeconds: 20 }), "overlay:b1", 5);
    expect(out.overlays.map((o) => [o.start, o.end, o.mediaStart])).toEqual([
      [2, 5, 0],
      [5, 8, 3],
    ]);
  });

  it("soma o trecho escolhido e dá a volta quando o vídeo repete", () => {
    const a = splitItemAt(broll({ mediaDurationSeconds: 20, mediaStart: 4 }), "overlay:b1", 5);
    expect(a.overlays[1].mediaStart).toBe(7);
    // arquivo de 2 s em loop: 3 s no ar = 1 volta e meia
    const b = splitItemAt(broll({ mediaDurationSeconds: 2 }), "overlay:b1", 5);
    expect(b.overlays[1].mediaStart).toBe(1);
  });

  it("imagem e projeto antigo continuam do início", () => {
    expect(recipe().overlays[0].mediaStart).toBe(0);
  });

  it("aparar a borda esquerda anda o ponto do vídeo junto", () => {
    const o = broll({ mediaDurationSeconds: 20, mediaStart: 2 }).overlays[0];
    expect(overlayMediaStartForTrim(o, 1.5)).toBe(3.5);
    expect(overlayMediaStartForTrim(o, -5)).toBe(0);
  });
});
