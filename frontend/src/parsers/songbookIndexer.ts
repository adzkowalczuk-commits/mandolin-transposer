import {
  indexPdfWithGeminiToc,
  type GeminiModelId,
} from "../services/geminiVisionClient";
import type { DetectedMusicFormat, SongEntry } from "../types/transposer";
import { isAsciiTabLine } from "./asciiTab";
import { extractChordsFromLine } from "./chordSheetParser";
import { isChordGridLine, segmentTextIntoBlocks } from "./unifiedTextParser";

const NEW_SONG_DIRECTIVE_RE = /^\s*\{(?:new_song|ns)\}\s*$/i;
const EQUALS_DIVIDER_RE = /^\s*={3,}\s*$/;
const TITLE_DIRECTIVE_RE = /^\s*(?:title\s*:\s*|\{(?:title|t)\s*:\s*)(.+?)\}?\s*$/i;
const ARTIST_DIRECTIVE_RE = /^\s*(?:artist\s*:\s*|\{(?:artist|subtitle|st|a)\s*:\s*)(.+?)\}?\s*$/i;
const VERSE1_OR_INTRO_RE =
  /^\s*(?:\[\s*(?:verse\s*1|intro)\s*\]|(?:verse\s*1|intro)\s*:?)\s*$/i;
const STANDALONE_SECTION_RE =
  /^\s*(?:\[[^\]]+\]|(?:intro|verse|pre-?chorus|chorus|bridge|outro|solo|interlude|refrain|coda|instrumental|tag|ending)(?:\s+\d+)?(?:\s*\([^)]*\))?\s*:?)\s*$/i;

function cleanTitle(raw: string): string {
  let cleaned = raw.trim();
  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'")) ||
    (cleaned.startsWith("\u201c") && cleaned.endsWith("\u201d"))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  const dqCount = (cleaned.match(/"/g) ?? []).length;
  if (dqCount % 2 === 1) {
    cleaned = cleaned.replace(/"/g, "");
  }
  return cleaned.replace(/\s+/g, " ").trim();
}

function lineHasMusicalContent(line: string): boolean {
  if (isAsciiTabLine(line)) return true;
  if (isChordGridLine(line)) return true;
  if (extractChordsFromLine(line) !== null) return true;
  return false;
}

function detectFormatFromText(slice: string): DetectedMusicFormat {
  const lines = slice.split(/\r?\n/);
  const blocks = segmentTextIntoBlocks(lines);
  const kinds = new Set(blocks.map((b) => b.kind));
  if (kinds.size > 1) return "hybrid";
  if (kinds.has("TAB_BLOCK")) return "ascii_tab";
  if (kinds.has("CHORD_GRID_BLOCK")) return "chord_grid";
  if (kinds.has("CHORDPRO_BLOCK")) return "chordpro";
  return "chords_lyrics";
}

function extractTitleAndArtistFromSlice(
  slice: string,
  fallbackTitle: string,
): { title: string; artist: string | null } {
  const lines = slice.split(/\r?\n/);
  let title: string | null = null;
  let artist: string | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const mt = TITLE_DIRECTIVE_RE.exec(trimmed);
    if (mt && !title) title = cleanTitle(mt[1]);
    const ma = ARTIST_DIRECTIVE_RE.exec(trimmed);
    if (ma && !artist) artist = ma[1].trim();
  }

  if (!title) {
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (
        isAsciiTabLine(line) ||
        isChordGridLine(line) ||
        STANDALONE_SECTION_RE.test(trimmed) ||
        TITLE_DIRECTIVE_RE.test(trimmed) ||
        ARTIST_DIRECTIVE_RE.test(trimmed) ||
        /^\s*(?:capo|tempo|bpm|time|tuning)\b/i.test(trimmed) ||
        extractChordsFromLine(line) !== null
      ) {
        break;
      }
      title = cleanTitle(trimmed);
      break;
    }
  }

  return { title: title || fallbackTitle, artist };
}

/**
 * Split a multi-song .txt / .cho text dump into individual SongEntry records.
 * Splits on `{new_song}` / `{ns}`, `===` dividers, new `Title:` directives,
 * or a new plain-text title followed by `Verse 1:` / `[Verse 1]` / `Intro:` restarts.
 * Returns a single-element array when only one song is present.
 */
export function indexTextSongbook(rawText: string, fallbackTitle = "Untitled Song"): SongEntry[] {
  const normalized = rawText.replace(/\r\n/g, "\n");
  if (!normalized.trim()) return [];

  const lines = normalized.split("\n");
  const rawSlices: string[][] = [];
  let current: string[] = [];
  let currentHasMusic = false;

  const flushCurrent = () => {
    const joined = current.join("\n").trim();
    if (joined.length > 0) {
      rawSlices.push(current);
    }
    current = [];
    currentHasMusic = false;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    // 1. Explicit {new_song} / {ns} directive or === divider
    if (NEW_SONG_DIRECTIVE_RE.test(trimmed) || EQUALS_DIVIDER_RE.test(trimmed)) {
      if (current.some((l) => l.trim().length > 0)) {
        flushCurrent();
      }
      continue;
    }

    // 2. New Title: / {title:} restart after musical content has already appeared
    if (currentHasMusic && TITLE_DIRECTIVE_RE.test(trimmed)) {
      flushCurrent();
      current.push(line);
      continue;
    }

    // 3. New plain-text title line followed within 2 lines by `Verse 1:` / `[Verse 1]` / `Intro:`
    if (
      currentHasMusic &&
      trimmed.length > 0 &&
      i > 0 &&
      lines[i - 1].trim() === "" &&
      !STANDALONE_SECTION_RE.test(trimmed) &&
      !lineHasMusicalContent(line) &&
      !/^\s*(?:capo|tempo|bpm|time|tuning|artist)\b/i.test(trimmed)
    ) {
      // Look ahead 1..3 non-empty lines for Verse 1: / [Verse 1] / Intro:
      let foundRestart = false;
      for (let look = i + 1; look <= Math.min(lines.length - 1, i + 3); look++) {
        const lt = lines[look].trim();
        if (!lt) continue;
        if (VERSE1_OR_INTRO_RE.test(lt)) {
          foundRestart = true;
          break;
        }
        // Allow an Artist / Capo / Tempo line between title and Verse 1
        if (
          ARTIST_DIRECTIVE_RE.test(lt) ||
          /^\s*(?:by\s+|capo|tempo|bpm|tuning)\b/i.test(lt)
        ) {
          continue;
        }
        break;
      }
      if (foundRestart) {
        flushCurrent();
        current.push(line);
        continue;
      }
    }

    current.push(line);
    if (!currentHasMusic && lineHasMusicalContent(line)) {
      currentHasMusic = true;
    }
  }
  flushCurrent();

  // Keep only slices with musical content if multiple slices were produced
  const musicalSlices =
    rawSlices.length > 1
      ? rawSlices.filter((s) => s.some((l) => lineHasMusicalContent(l)))
      : rawSlices;
  const finalSlices = musicalSlices.length > 0 ? musicalSlices : rawSlices;

  return finalSlices.map((sliceLines, idx): SongEntry => {
    const rawTextSlice = sliceLines.join("\n").trim();
    const { title, artist } = extractTitleAndArtistFromSlice(
      rawTextSlice,
      finalSlices.length > 1 ? `Song ${idx + 1}` : fallbackTitle,
    );
    return {
      id: `text-song-${idx + 1}`,
      index: idx,
      title,
      artist,
      startPage: 1,
      endPage: 1,
      rawTextSlice,
      detectedFormat: detectFormatFromText(rawTextSlice),
    };
  });
}

function detectPdfPageFormat(pageText: string): DetectedMusicFormat {
  const lower = pageText.toLowerCase();
  const hasTabCue =
    /\btab\b/i.test(pageText) ||
    pageText.split(/\r?\n/).filter((l) => isAsciiTabLine(l)).length >= 6;
  const hasChordSymbols =
    pageText.split(/\r?\n/).some((l) => extractChordsFromLine(l) !== null);
  const hasGrid = pageText.split(/\r?\n/).some((l) => isChordGridLine(l));

  if (hasGrid) return "chord_grid";
  if (hasTabCue && hasChordSymbols) return "hybrid";
  if (hasTabCue) return "dual_staff_tab";
  if (/\b(?:piano|pvg|vocal|words\s+and\s+music)\b/.test(lower)) return "pvg_grand_staff";
  if (hasChordSymbols) return "chords_lyrics";
  return "single_staff";
}

const PRINT_TIMESTAMP_RE =
  /^\d{1,2}\/\d{1,2}\/\d{2,4},?\s+\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?\b/i;
const PRINT_UG_HEADER_RE = /@\s*ultimate-?guitar\.com\b/i;
const PRINT_URL_RE = /^https?:\/\/\S+$/i;
const PRINT_PAGE_COUNTER_RE = /^(?:page\s*)?\d+\s*(?:\/|of)\s*\d+$/i;

/**
 * Strip repeated browser print-to-PDF running headers and footers
 * (timestamps, Ultimate-Guitar.Com headers, URLs, and 1/5 / 2/5 page counters)
 * before running song boundary detection.
 */
export function stripPrintRunningHeaders(pageLines: string[]): string[] {
  return pageLines
    .map((l) => l.trim())
    .filter((line) => {
      if (!line) return false;
      if (PRINT_TIMESTAMP_RE.test(line)) return false;
      if (PRINT_UG_HEADER_RE.test(line)) return false;
      if (PRINT_URL_RE.test(line)) return false;
      if (PRINT_PAGE_COUNTER_RE.test(line)) return false;
      return true;
    });
}

function looksLikePdfSongStartPage(
  pageLines: string[],
  prevTitle: string,
): { title: string; artist: string | null } | null {
  const nonEmpty = stripPrintRunningHeaders(pageLines);
  if (nonEmpty.length === 0) return null;

  const topLines = nonEmpty.slice(0, 6);
  const joinedTop = topLines.join("\n");
  const hasSongHeaderCue =
    /\b(?:words\s+and\s+music|music\s+and\s+lyrics|words\s+by|music\s+by|arranged\s+by|recorded\s+by|verse\s*1|intro\s*:|moderately|slowly|capo\s+\d)\b/i.test(
      joinedTop,
    );
  if (!hasSongHeaderCue) return null;

  // Find the first candidate title line (skip pure page numbers and repeated running headers)
  let titleCandidate: string | null = null;
  let artistCandidate: string | null = null;

  for (const line of topLines) {
    if (/^(?:page\s*)?\d+$/i.test(line)) continue;
    if (/^\d+\s*[-–—]\s*\d+$/.test(line)) continue;
    if (prevTitle && line.toLowerCase().includes(prevTitle.toLowerCase())) continue;

    const byMatch = /^(?:words\s+and\s+music|music\s+and\s+lyrics|words|music|by)\s*(?:by)?\s*:?\s*(.+)$/i.exec(
      line,
    );
    if (byMatch) {
      if (!artistCandidate) artistCandidate = byMatch[1].trim();
      continue;
    }

    if (!titleCandidate && line.length >= 2 && line.length <= 80 && !STANDALONE_SECTION_RE.test(line)) {
      titleCandidate = cleanTitle(line);
    }
  }

  if (!titleCandidate) return null;
  return { title: titleCandidate, artist: artistCandidate };
}

/**
 * Pure helper that classifies an array of extracted PDF page texts into 1 or more SongEntry
 * records after stripping browser print-to-PDF running headers and footers.
 */
export function indexPdfPagesText(pageTexts: string[], defaultTitle: string): SongEntry[] {
  const numPages = Math.max(1, pageTexts.length);
  const cleanedPages = pageTexts.map((t) => stripPrintRunningHeaders(t.split(/\r?\n/)));
  const totalExtractedChars = cleanedPages.reduce(
    (sum, lines) => sum + lines.join("\n").trim().length,
    0,
  );

  if (numPages >= 2 && totalExtractedChars >= 40) {
    const starts: { startPage: number; title: string; artist: string | null }[] = [];
    for (let p = 0; p < numPages; p++) {
      const prevTitle = starts.length > 0 ? starts[starts.length - 1].title : "";
      const detected = looksLikePdfSongStartPage(cleanedPages[p], prevTitle);
      if (detected) {
        // Never treat a page repeating the same song title as a brand-new song
        if (
          starts.length > 0 &&
          detected.title.toLowerCase() === starts[starts.length - 1].title.toLowerCase()
        ) {
          continue;
        }
        starts.push({ startPage: p + 1, title: detected.title, artist: detected.artist });
      }
    }
    if (starts.length >= 2) {
      return starts.map((s, idx): SongEntry => {
        const endPage = idx + 1 < starts.length ? starts[idx + 1].startPage - 1 : numPages;
        const sliceText = cleanedPages
          .slice(s.startPage - 1, endPage)
          .map((l) => l.join("\n"))
          .join("\n");
        return {
          id: `pdf-song-${idx + 1}`,
          index: idx,
          title: s.title,
          artist: s.artist,
          startPage: s.startPage,
          endPage: Math.max(s.startPage, endPage),
          rawTextSlice: null,
          detectedFormat: detectPdfPageFormat(sliceText),
        };
      });
    }
  }

  const fullText = cleanedPages.map((l) => l.join("\n")).join("\n");
  return [
    {
      id: "pdf-song-1",
      index: 0,
      title: defaultTitle,
      artist: null,
      startPage: 1,
      endPage: numPages,
      rawTextSlice: null,
      detectedFormat: detectPdfPageFormat(fullText),
    },
  ];
}

export interface IndexPdfSongbookOptions {
  apiKey?: string;
  model?: GeminiModelId;
  signal?: AbortSignal;
}

/**
 * Inspect a PDF file using pdfjs-dist per-page text extraction (and PDF bookmarks
 * if present) to detect multi-song songbook/album boundaries.
 * Falls back to a lightweight Gemini Vision TOC index when embedded text is empty
 * on a multi-page scanned PDF and an API key is provided.
 */
export async function indexPdfSongbook(
  pdfFile: File,
  optionsOrApiKey: IndexPdfSongbookOptions | string = {},
): Promise<SongEntry[]> {
  const options: IndexPdfSongbookOptions =
    typeof optionsOrApiKey === "string" ? { apiKey: optionsOrApiKey } : optionsOrApiKey;
  const defaultTitle = pdfFile.name.replace(/\.[^.]+$/, "") || "Scanned Guitar Score";

  let numPages = 1;
  const pageTexts: string[] = [];
  let outlineSongs: SongEntry[] = [];

  try {
    const pdfjs = await import("pdfjs-dist");
    if (typeof window !== "undefined" && !pdfjs.GlobalWorkerOptions.workerSrc) {
      pdfjs.GlobalWorkerOptions.workerSrc = new URL(
        "pdfjs-dist/build/pdf.worker.min.mjs",
        import.meta.url,
      ).toString();
    }

    const data = new Uint8Array(await pdfFile.arrayBuffer());
    const loadingTask = pdfjs.getDocument({ data });
    const pdf = await loadingTask.promise;
    numPages = pdf.numPages;

    for (let p = 1; p <= numPages; p++) {
      const page = await pdf.getPage(p);
      const content = await page.getTextContent();
      const lines: string[] = [];
      let currentLine = "";
      for (const item of content.items) {
        if ("str" in item) {
          currentLine += item.str;
          if ("hasEOL" in item && item.hasEOL) {
            lines.push(currentLine);
            currentLine = "";
          } else {
            currentLine += " ";
          }
        }
      }
      if (currentLine.trim()) lines.push(currentLine);
      pageTexts.push(lines.join("\n"));
    }

    // 1. Check PDF bookmarks / outline if present
    const outline = await pdf.getOutline();
    if (Array.isArray(outline) && outline.length >= 2) {
      const resolved: { title: string; startPage: number }[] = [];
      for (const entry of outline) {
        if (!entry?.title) continue;
        let pageIdx = -1;
        if (typeof entry.dest === "string") {
          const destArr = await pdf.getDestination(entry.dest);
          if (Array.isArray(destArr) && destArr[0]) {
            pageIdx = await pdf.getPageIndex(destArr[0]);
          }
        } else if (Array.isArray(entry.dest) && entry.dest[0]) {
          pageIdx = await pdf.getPageIndex(entry.dest[0]);
        }
        if (pageIdx >= 0 && pageIdx < numPages) {
          resolved.push({ title: cleanTitle(entry.title), startPage: pageIdx + 1 });
        }
      }
      if (resolved.length >= 2) {
        resolved.sort((a, b) => a.startPage - b.startPage);
        outlineSongs = resolved.map((item, idx): SongEntry => {
          const endPage =
            idx + 1 < resolved.length
              ? Math.max(item.startPage, resolved[idx + 1].startPage - 1)
              : numPages;
          const combinedSlice = pageTexts.slice(item.startPage - 1, endPage).join("\n");
          return {
            id: `pdf-song-${idx + 1}`,
            index: idx,
            title: item.title,
            artist: null,
            startPage: item.startPage,
            endPage,
            rawTextSlice: null,
            detectedFormat: detectPdfPageFormat(combinedSlice),
          };
        });
      }
    }

    await pdf.destroy();
  } catch {
    // Fallback cleanly to single-song entry if pdfjs cannot parse in this environment
    return [
      {
        id: "pdf-song-1",
        index: 0,
        title: defaultTitle,
        artist: null,
        startPage: 1,
        endPage: 1,
        rawTextSlice: null,
        detectedFormat: "single_staff",
      },
    ];
  }

  if (outlineSongs.length >= 2) {
    return outlineSongs;
  }

  const totalExtractedChars = pageTexts.reduce((s, t) => s + t.trim().length, 0);

  // 2. Image-only / scanned PDF fallback: lightweight Gemini Vision TOC index when embedded text is near-empty
  if (totalExtractedChars < 40 && options.apiKey?.trim()) {
    const geminiToc = await indexPdfWithGeminiToc({
      file: pdfFile,
      apiKey: options.apiKey,
      model: options.model ?? "gemini-helium",
      totalPages: numPages,
      signal: options.signal,
    });
    if (geminiToc.length >= 1) {
      return geminiToc;
    }
  }

  // 3. Heuristic page-by-page song boundary detection from embedded PDF text
  return indexPdfPagesText(pageTexts, defaultTitle);
}
