import { inflateSync } from "node:zlib";
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, PDFRef } from "pdf-lib";

function inflateStream(stream: PDFRawStream): string {
  const filter = stream.dict.lookup(PDFName.of("Filter"));
  const bytes =
    filter === PDFName.of("FlateDecode") ? inflateSync(stream.contents) : stream.contents;
  return new TextDecoder("latin1").decode(bytes);
}

/** Decodes every `Tj` text run (all pages) using the embedded font's ToUnicode CMap. */
export async function pdfTextRuns(pdfBytes: Uint8Array): Promise<string[]> {
  const pdf = await PDFDocument.load(pdfBytes, { updateMetadata: false });
  const runs: string[] = [];
  for (const page of pdf.getPages()) {
    const resources = page.node.lookup(PDFName.of("Resources"), PDFDict);
    const fonts = resources.lookup(PDFName.of("Font"), PDFDict);
    const glyphToChar = new Map<number, string>();

    for (const [, ref] of fonts.entries()) {
      const fontDict = pdf.context.lookup(ref, PDFDict);
      const toUnicode = fontDict.lookup(PDFName.of("ToUnicode"));
      if (!(toUnicode instanceof PDFRawStream)) continue;
      const cmap = inflateStream(toUnicode);
      for (const block of cmap.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
        for (const m of block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
          const cps: number[] = [];
          for (let i = 0; i < m[2].length; i += 4) {
            cps.push(Number.parseInt(m[2].slice(i, i + 4), 16));
          }
          glyphToChar.set(Number.parseInt(m[1], 16), String.fromCodePoint(...cps));
        }
      }
      for (const block of cmap.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
        for (const m of block[1].matchAll(
          /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g,
        )) {
          const start = Number.parseInt(m[1], 16);
          const end = Number.parseInt(m[2], 16);
          let target = Number.parseInt(m[3], 16);
          for (let g = start; g <= end; g++, target++) {
            glyphToChar.set(g, String.fromCodePoint(target));
          }
        }
      }
    }

    const contentsEntry = page.node.get(PDFName.of("Contents"));
    const streams: PDFRawStream[] = [];
    if (contentsEntry instanceof PDFRef) {
      const looked = pdf.context.lookup(contentsEntry);
      if (looked instanceof PDFRawStream) streams.push(looked);
      else if (looked instanceof PDFArray) {
        for (let i = 0; i < looked.size(); i++) {
          const s = looked.lookup(i);
          if (s instanceof PDFRawStream) streams.push(s);
        }
      }
    } else if (contentsEntry instanceof PDFArray) {
      for (let i = 0; i < contentsEntry.size(); i++) {
        const s = contentsEntry.lookup(i);
        if (s instanceof PDFRawStream) streams.push(s);
      }
    }

    const content = streams.map(inflateStream).join("\n");
    for (const m of content.matchAll(/<([0-9A-Fa-f]+)>\s*Tj/g)) {
      const hex = m[1];
      let decoded = "";
      for (let i = 0; i < hex.length; i += 4) {
        const gid = Number.parseInt(hex.slice(i, i + 4), 16);
        decoded += glyphToChar.get(gid) ?? "";
      }
      runs.push(decoded);
    }
  }
  return runs;
}
