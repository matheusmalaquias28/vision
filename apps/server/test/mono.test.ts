import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ffmpegPath, runOrThrow } from "../src/pipeline/ffbin";
import { measureSides, monoFilter, pickMonoSide } from "../src/pipeline/mono";

describe("áudio mono: de onde sai a fala", () => {
  it("som de um lado só usa esse lado; dos dois lados usa a média", () => {
    expect(pickMonoSide({ left: -20, right: -Infinity, mid: -26 })).toBe("left");
    expect(pickMonoSide({ left: -60, right: -20, mid: -26 })).toBe("right");
    expect(pickMonoSide({ left: -20, right: -20, mid: -20 })).toBe("both");
    expect(pickMonoSide({ left: -20, right: -22, mid: -23.5 })).toBe("both");
  });

  it("lados em fase invertida não somem na média; silêncio não quebra", () => {
    expect(pickMonoSide({ left: -20, right: -20.5, mid: -48 })).toBe("left");
    expect(pickMonoSide({ left: -Infinity, right: -Infinity, mid: -Infinity })).toBe("both");
  });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vision-mono-"));
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  // [caso, filtro que monta o som, lado esperado]
  const cases = [
    ["esquerda", "pan=stereo|c0=c0|c1=0*c0", "left"],
    ["direita", "pan=stereo|c0=0*c0|c1=c0", "right"],
    ["normal", "pan=stereo|c0=c0|c1=c0", "both"],
    ["fase-invertida", "pan=stereo|c0=c0|c1=-1*c0", "left"],
    ["mono", "pan=mono|c0=c0", "both"],
  ] as const;
  it.each(cases)("%s: sai igual nos dois lados, no volume da fala original", async (name, pan, side) => {
    const src = path.join(dir, `${name}.wav`);
    const out = path.join(dir, `${name}.m4a`);
    await runOrThrow(ffmpegPath, ["-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-af", pan, src]);
    const before = await measureSides(src);
    expect(pickMonoSide(before)).toBe(side);
    await runOrThrow(ffmpegPath, ["-y", "-i", src, "-af", monoFilter(pickMonoSide(before)), "-c:a", "aac", "-b:a", "192k", out]);
    const after = await measureSides(out);
    expect(Math.abs(after.left - after.right)).toBeLessThan(0.1);
    expect(Math.abs(after.left - Math.max(before.left, before.right))).toBeLessThan(0.5);
  });
});
