import { describe, expect, it } from "vitest";
import { CAPTION_HOLD_SECONDS, captionAt, captionBlockLimit, captionBlockAt, markSentenceEnds, captionBlockOutputRange, captionBlockSpan, captionHasManualTiming, groupWordsIntoBlocks, keptCaptionWords, regroupBlocks, spreadCollapsedWords } from "../src/captions";
import type { CaptionBlock, Segment, Word } from "../src/schema";

const word = (text: string, start: number, end: number): Word => ({
  text,
  start,
  end,
});

describe("groupWordsIntoBlocks", () => {
  it("quebra quando o bloco enche", () => {
    const words = [
      word("a", 0, 0.2),
      word("b", 0.2, 0.4),
      word("c", 0.4, 0.6),
    ];
    const blocks = groupWordsIntoBlocks(words, 2);
    expect(blocks.map((b) => b.words.length)).toEqual([2, 1]);
  });

  it("quebra em pausas longas mesmo com bloco vazio", () => {
    const words = [word("a", 0, 0.2), word("b", 2.0, 2.2)];
    const blocks = groupWordsIntoBlocks(words, 4);
    expect(blocks).toHaveLength(2);
  });

  it("gera ids sequenciais", () => {
    const words = [word("a", 0, 0.2), word("b", 2.0, 2.2)];
    const blocks = groupWordsIntoBlocks(words, 1);
    expect(blocks.map((b) => b.id)).toEqual(["cap_01", "cap_02"]);
  });
});

describe("regroupBlocks", () => {
  it("preserva todas as palavras e ordena por start", () => {
    const blocks = [
      { id: "x", sourceId: null, words: [word("depois", 5, 5.5)] },
      { id: "y", sourceId: null, words: [word("antes", 0, 0.5)] },
    ];
    const regrouped = regroupBlocks(blocks, 4);
    const texts = regrouped.flatMap((b) => b.words.map((w) => w.text));
    expect(texts).toEqual(["antes", "depois"]);
  });
});

describe("spreadCollapsedWords", () => {
  it("divide o trecho da palavra anterior com a palavra sem duração", () => {
    const out = spreadCollapsedWords([word("um", 5.42, 5.82), word("pouquinho", 5.82, 5.82), word("sobre", 5.82, 6.06)]);
    expect(out[0].start).toBe(5.42);
    expect(out[1].end).toBe(5.82);
    expect(out[0].end).toBe(out[1].start);
    expect(out[1].end - out[1].start).toBeGreaterThan(out[0].end - out[0].start);
    expect(out[2]).toEqual(word("sobre", 5.82, 6.06));
  });

  it("grupo todo sem duração avança sobre a pausa anterior, sem invadir a palavra", () => {
    const out = spreadCollapsedWords([word("pessoal", 1.56, 1.98), word("boa", 2.4, 2.4), word("tarde", 2.4, 2.4)]);
    expect(out[0]).toEqual(word("pessoal", 1.56, 1.98));
    expect(out[1].start).toBeGreaterThanOrEqual(1.98);
    expect(out[1].end).toBeGreaterThan(out[1].start);
    expect(out[2].end).toBe(2.4);
  });

  it("não mexe em palavras com timing normal", () => {
    const ws = [word("a", 0, 0.2), word("b", 0.2, 0.4)];
    expect(spreadCollapsedWords(ws)).toEqual(ws);
  });
});

describe("captionBlockOutputRange", () => {
  const seg = (id: string, sourceId: string, sourceStart: number, sourceEnd: number): Segment => ({ id, sourceId, sourceStart, sourceEnd });
  // "Então quando existe essa" com a muleta "Então" (0,92–1,40) cortada
  const block: CaptionBlock = {
    id: "cap_05",
    sourceId: "src_02",
    words: [word("Então", 0.92, 1.4), word("quando", 1.75, 2.0), word("existe", 2.0, 2.35), word("essa", 2.35, 2.7)],
  };
  const segments = [seg("a", "src_01", 0, 5), seg("b", "src_02", 1.71, 3.18)];

  it("muleta cortada no começo não esconde o resto do bloco", () => {
    expect(keptCaptionWords(segments, block).map((w) => w.text)).toEqual(["quando", "existe", "essa"]);
    const r = captionBlockOutputRange(segments, block)!;
    expect(r.start).toBeCloseTo(5 + (1.75 - 1.71), 6);
    expect(r.end).toBeCloseTo(5 + (2.7 - 1.71), 6);
  });

  it("última palavra cortada: o bloco termina na última mantida", () => {
    const cut = [seg("a", "src_02", 0.9, 2.36)];
    const r = captionBlockOutputRange(cut, block)!;
    expect(keptCaptionWords(cut, block).map((w) => w.text)).toEqual(["Então", "quando", "existe"]);
    expect(r.start).toBeCloseTo(0.02, 6);
    expect(r.end).toBeCloseTo(2.35 - 0.9, 6);
  });

  it("bloco todo cortado some; narração usa o tempo final", () => {
    expect(captionBlockOutputRange([seg("a", "src_02", 5, 9)], block)).toBeNull();
    const narration: CaptionBlock = { ...block, sourceId: null };
    expect(captionBlockOutputRange([], narration)).toEqual({ start: 0.92, end: 2.7 });
  });
});

describe("duração da legenda ajustada à mão", () => {
  const seg = (id: string, sourceId: string, sourceStart: number, sourceEnd: number): Segment => ({ id, sourceId, sourceStart, sourceEnd });
  const block: CaptionBlock = { id: "cap_01", sourceId: "s1", words: [word("oi", 1, 1.4), word("gente", 1.4, 2)] };

  it("sem ajuste: da 1ª palavra até a folga depois da última", () => {
    const span = captionBlockSpan(block);
    expect(span.start).toBe(1);
    expect(span.end).toBeCloseTo(2 + CAPTION_HOLD_SECONDS, 6);
    expect(captionHasManualTiming(block)).toBe(false);
  });

  it("início e fim manuais valem no lugar das palavras", () => {
    const manual = { ...block, start: 0.5, end: 3.5 };
    expect(captionBlockSpan(manual)).toEqual({ start: 0.5, end: 3.5 });
    expect(captionHasManualTiming(manual)).toBe(true);
    // fim antes do início não deixa o bloco com duração negativa
    expect(captionBlockSpan({ ...block, start: 2, end: 1 }).end).toBeCloseTo(2.1, 6);
  });

  it("na timeline, as bordas manuais aparecem no vídeo final", () => {
    const segments = [seg("a", "s1", 0, 5)];
    expect(captionBlockOutputRange(segments, { ...block, start: 0.5, end: 3.5 })).toEqual({ start: 0.5, end: 3.5 });
  });

  it("borda num trecho cortado gruda no trecho mantido mais perto", () => {
    // 0–0,8 cortado: o bloco puxado para 0,5 começa onde o vídeo volta (0,8)
    const segments = [seg("a", "s1", 0.8, 5)];
    const r = captionBlockOutputRange(segments, { ...block, start: 0.5 })!;
    expect(r.start).toBeCloseTo(0, 6);
    expect(r.end).toBeCloseTo(2 - 0.8, 6);
  });

  it("narração (tempo final) usa as bordas direto", () => {
    const narr: CaptionBlock = { id: "n", sourceId: null, words: [word("a", 4, 5)], end: 6 };
    expect(captionBlockOutputRange([seg("a", "s1", 0, 10)], narr)).toEqual({ start: 4, end: 6 });
  });
});

describe("pontuação: fim de frase fecha a legenda", () => {
  const ws = (s: string) => s.split(" ").map((t, i) => word(t, i * 0.3, i * 0.3 + 0.25));
  const ends = (words: Word[]) => words.filter((w) => w.sentenceEnd).map((w) => w.text);

  it("casa o texto pontuado do Whisper com as palavras sem pontuação", () => {
    const words = ws("A pensão alimentícia atrasou Saiba que o não pagamento pode gerar consequências");
    const marked = markSentenceEnds(words, "A pensão alimentícia atrasou? Saiba que o não pagamento pode gerar consequências.");
    expect(ends(marked)).toEqual(["atrasou", "consequências"]);
    // as palavras em si não mudam (texto e tempos)
    expect(marked.map((w) => [w.text, w.start])).toEqual(words.map((w) => [w.text, w.start]));
  });

  it("abreviação não fecha frase; reticências e exclamação fecham", () => {
    expect(ends(markSentenceEnds(ws("o Dr Fábio disse que sim"), "O Dr. Fábio disse que sim."))).toEqual(["sim"]);
    expect(ends(markSentenceEnds(ws("então tá vamos lá"), "Então... tá! Vamos lá"))).toEqual(["então", "tá"]);
    expect(ends(markSentenceEnds(ws("ele ficou no carro"), "Ele ficou no carro."))).toEqual(["carro"]);
  });

  it("se ressincroniza quando texto e palavras não batem 1 a 1", () => {
    // texto junta/separa palavras e tem um trecho a mais
    const words = ws("pra que serve isso é o INSS");
    const marked = markSentenceEnds(words, "Pra-que serve isso, hein? É o INSS.");
    expect(ends(marked)).toEqual(["INSS"]);
    const marked2 = markSentenceEnds(ws("bom dia gente hoje vou falar"), "Bom dia, gente. Hoje eu vou falar");
    expect(ends(marked2)).toEqual(["gente"]);
    expect(ends(markSentenceEnds(ws("sem texto"), ""))).toEqual([]);
  });

  it("agrupar nunca junta o fim de uma frase com o começo da outra", () => {
    const words = markSentenceEnds(ws("Podemos voltar lá tá Não peraí vamos fazer"), "Podemos voltar lá, tá? Não, peraí, vamos fazer.");
    const blocks = groupWordsIntoBlocks(words, 4);
    expect(blocks.map((b) => b.words.map((w) => w.text).join(" "))).toEqual(["Podemos voltar lá tá", "Não peraí vamos fazer"]);
    const two = groupWordsIntoBlocks(markSentenceEnds(ws("é isso Agora o próximo"), "É isso. Agora o próximo"), 4);
    expect(two.map((b) => b.words.length)).toEqual([2, 3]);
  });

  it("reagrupar depois dos cortes também respeita o fim de frase", () => {
    const words = markSentenceEnds(ws("é isso Agora o próximo ponto"), "É isso. Agora o próximo ponto.");
    const blocks = regroupBlocks([{ id: "x", sourceId: "s", words }], 4, undefined, {
      segments: [{ id: "a", sourceId: "s", sourceStart: 0, sourceEnd: 10 }],
      suggestedCuts: [],
    });
    expect(blocks.map((b) => b.words.map((w) => w.text).join(" "))).toEqual(["é isso", "Agora o próximo ponto"]);
  });
});

describe("captionAt (ponte entre frases)", () => {
  const FPS = 30;
  const seg = (id: string, a: number, b: number): Segment => ({ id, sourceId: "src", sourceStart: a, sourceEnd: b });
  const blk = (id: string, words: Word[]): CaptionBlock => ({ id, sourceId: "src", words });
  // pausa 2,0–3,0 cortada; a frase A termina em 1,6 (+0,3 de folga = 1,9) e a B começa em 3,06
  const segments = [seg("s1", 0, 2.0), seg("s2", 3.0, 5)];
  const A = blk("a", [word("frase", 1.0, 1.3), word("antes", 1.3, 1.6)]);
  const B = blk("b", [word("frase", 3.06, 3.4), word("depois", 3.4, 3.8)]);
  const blocks = [A, B];
  const shown = (f: number) => captionAt(segments, blocks, f, FPS)?.index ?? null;

  it("sem ponte havia quadros sem legenda entre as frases", () => {
    // q57 = 1,9 s (fim da A); q60 = 2,0 s no final = 3,0 s no bruto (B só em 3,06)
    expect(captionBlockAt(segments, blocks, 57, FPS)?.index).toBe(0);
    expect(captionBlockAt(segments, blocks, 60, FPS)).toBeNull();
    expect(captionBlockAt(segments, blocks, 61, FPS)).toBeNull();
    expect(captionBlockAt(segments, blocks, 62, FPS)?.index).toBe(1);
  });

  it("buraco curto: a frase anterior fica, parada no último quadro dela", () => {
    const seq = [55, 56, 57, 58, 59, 60, 61, 62, 63].map(shown);
    expect(seq).toEqual([0, 0, 0, 0, 0, 0, 0, 1, 1]);
    const held = captionAt(segments, blocks, 61, FPS)!;
    expect(held.frame).toBe(57);
    expect(held.sourceTime).toBeCloseTo(1.9);
  });

  it("pausa longa (sem próxima frase perto) continua sem legenda", () => {
    const far = [A, blk("c", [word("longe", 4.0, 4.4)])];
    expect(captionAt(segments, far, 61, FPS)).toBeNull();
    expect(captionAt(segments, far, 75, FPS)).toBeNull();
  });

  it("fim do vídeo não segura a última frase", () => {
    expect(captionAt([seg("s1", 0, 3.0)], [A], 57, FPS)?.index).toBe(0);
    expect(captionAt([seg("s1", 0, 3.0)], [A], 60, FPS)).toBeNull();
  });

  it("trecho escondido (tela cheia) não vira ponte", () => {
    const hidden = (t: number) => t >= 1.95 && t < 2.5;
    expect(captionAt(segments, blocks, 61, FPS, hidden)).toBeNull();
    expect(captionAt(segments, blocks, 56, FPS, hidden)?.index).toBe(0);
  });
});

describe("corte na timeline não some com a palavra que ainda se ouve", () => {
  const seg = (id: string, a: number, b: number): Segment => ({ id, sourceId: "src", sourceStart: a, sourceEnd: b });
  const block: CaptionBlock = { id: "b", sourceId: "src", words: [word("olá", 1.0, 1.4), word("mundo", 1.4, 2.0)] };

  it("corte que pega só a ponta da palavra (meio dela cortado) mantém a palavra", () => {
    // corte em 1,6–3,0: "mundo" perde 0,4 dos 0,6 s (o meio dela caiu no corte)
    const segs = [seg("s1", 0, 1.6), seg("s2", 3.0, 5)];
    expect(keptCaptionWords(segs, block).map((w) => w.text)).toEqual(["olá", "mundo"]);
  });

  it("palavra cortada inteira (texto ou corte automático) some", () => {
    const segs = [seg("s1", 0, 1.4), seg("s2", 2.0, 5)];
    expect(keptCaptionWords(segs, block).map((w) => w.text)).toEqual(["olá"]);
  });

  it("sobra de poucos milissegundos não segura a palavra", () => {
    const segs = [seg("s1", 0, 1.43), seg("s2", 2.0, 5)];
    expect(keptCaptionWords(segs, block).map((w) => w.text)).toEqual(["olá"]);
  });
});

describe("legenda por frase", () => {
  const w = (text: string, start: number, end = start + 0.3, sentenceEnd = false): Word => ({ text, start, end, ...(sentenceEnd ? { sentenceEnd: true } : {}) });
  const words = [
    w("hoje", 0), w("eu", 0.3), w("vou", 0.6), w("falar", 0.9), w("sobre", 1.2), w("aposentadoria", 1.5, 2.1, true),
    w("fica", 2.2), w("até", 2.5), w("o", 2.8), w("fim", 3.1, 3.4, true),
  ];

  it("por frase: uma frase inteira por bloco", () => {
    const limit = captionBlockLimit({ blockBy: "sentence", maxWordsPerBlock: 3 });
    expect(groupWordsIntoBlocks(words, limit).map((b) => b.words.length)).toEqual([6, 4]);
  });

  it("por palavras: o limite vale (e o fim da frase continua fechando o bloco)", () => {
    const limit = captionBlockLimit({ blockBy: "words", maxWordsPerBlock: 3 });
    expect(groupWordsIntoBlocks(words, limit).map((b) => b.words.length)).toEqual([3, 3, 3, 1]);
  });
});
