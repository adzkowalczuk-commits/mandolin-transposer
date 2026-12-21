import React, { useEffect, useRef, useState } from "react";
import * as alphaTab from "@coderline/alphatab";

interface AlphaTabViewerProps {
  musicxml: string | null;
}

export const AlphaTabViewer: React.FC<AlphaTabViewerProps> = ({ musicxml }) => {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const apiRef = useRef<alphaTab.AlphaTabApi | null>(null);
  const lastWidthRef = useRef<number>(0);

  const [isReady, setIsReady] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isLooping, setIsLooping] = useState(false);
  const [metronomeOn, setMetronomeOn] = useState(false);
  const [playbackSpeed, setPlaybackSpeed] = useState(1.0);

  useEffect(() => {
    const el = containerRef.current;
    const scrollEl = scrollContainerRef.current;
    if (!el || !scrollEl) return;

    const baseUrl = import.meta.env.BASE_URL || "/";
    const settings = new alphaTab.Settings();
    settings.core.fontDirectory = `${baseUrl}font/`;
    settings.player.enablePlayer = true;
    settings.player.soundFont = `${baseUrl}soundfont/sonivox.sf2`;
    settings.player.enableCursor = true;
    settings.player.scrollElement = scrollEl;
    settings.player.scrollMode = alphaTab.ScrollMode.Continuous;
    settings.player.scrollOffsetY = -24;
    settings.player.nativeBrowserSmoothScroll = true;
    settings.display.layoutMode = alphaTab.LayoutMode.Page;

    const api = new alphaTab.AlphaTabApi(el, settings);
    apiRef.current = api;

    api.playerReady.on(() => setIsReady(true));
    api.playerStateChanged.on((args) => {
      setIsPlaying(args.state === alphaTab.synth.PlayerState.Playing);
    });

    // Debounced ResizeObserver to keep staves fitted to 100% of container width
    let resizeTimer: number | null = null;
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver((entries) => {
        const entry = entries[0];
        if (!entry) return;
        const width = entry.contentRect.width;
        if (width <= 0) return;
        if (Math.abs(width - lastWidthRef.current) < 2) return;
        lastWidthRef.current = width;

        if (resizeTimer !== null) {
          window.clearTimeout(resizeTimer);
        }
        resizeTimer = window.setTimeout(() => {
          resizeTimer = null;
          try {
            if (apiRef.current && apiRef.current.score) {
              apiRef.current.render();
            }
          } catch {
            // Ignore transient render errors during layout transitions
          }
        }, 120);
      });
      observer.observe(scrollEl);
    }

    return () => {
      if (resizeTimer !== null) {
        window.clearTimeout(resizeTimer);
      }
      observer?.disconnect();
      api.destroy();
      apiRef.current = null;
      lastWidthRef.current = 0;
      setIsReady(false);
      setIsPlaying(false);
    };
  }, []);

  useEffect(() => {
    const api = apiRef.current;
    if (!api || !musicxml) return;

    // Compute measure-level lyric density so words on adjacent beats never collide
    const measureMatches = Array.from(
      musicxml.matchAll(/<measure\b[^>]*>([\s\S]*?)<\/measure>/g),
    );
    let totalLyricTags = 0;
    let maxCharsPerMeasure = 0;
    let maxLyricsPerMeasure = 0;

    for (const mm of measureMatches) {
      const lyricMatches = Array.from(
        mm[1].matchAll(/<lyric[^>]*>\s*<text>([^<]*)<\/text>\s*<\/lyric>/g),
      );
      if (lyricMatches.length === 0) continue;
      totalLyricTags += lyricMatches.length;
      maxLyricsPerMeasure = Math.max(maxLyricsPerMeasure, lyricMatches.length);
      const measureChars = lyricMatches.reduce(
        (sum, lm) => sum + lm[1].replace(/&(?:amp|lt|gt|quot|apos);/g, "x").trim().length,
        0,
      );
      maxCharsPerMeasure = Math.max(maxCharsPerMeasure, measureChars);
    }

    if (totalLyricTags > 0) {
      if (maxCharsPerMeasure > 28 || maxLyricsPerMeasure >= 3) {
        api.settings.display.barsPerRow = 2;
        api.settings.display.stretchForce = 1.35;
      } else if (maxCharsPerMeasure > 16 || maxLyricsPerMeasure === 2) {
        api.settings.display.barsPerRow = 3;
        api.settings.display.stretchForce = 1.25;
      } else {
        api.settings.display.barsPerRow = 4;
        api.settings.display.stretchForce = 1.2;
      }
      const compactLyricFont = alphaTab.model.Font.fromJson("italic 11px Georgia, serif");
      if (compactLyricFont) {
        api.settings.display.resources.elementFonts.set(
          alphaTab.NotationElement.EffectLyrics,
          compactLyricFont,
        );
      }
    } else {
      api.settings.display.barsPerRow = -1;
      api.settings.display.stretchForce = 1.0;
      api.settings.display.resources.elementFonts.delete(
        alphaTab.NotationElement.EffectLyrics,
      );
    }

    api.updateSettings();
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0;
      lastWidthRef.current = scrollContainerRef.current.clientWidth;
    }
    const bytes = new TextEncoder().encode(musicxml);
    api.load(bytes);
  }, [musicxml]);

  const togglePlay = () => {
    apiRef.current?.playPause();
  };

  const handleStop = () => {
    apiRef.current?.stop();
  };

  const handleJumpToPlayhead = () => {
    try {
      apiRef.current?.scrollToCursor();
    } catch {
      // Ignore if cursor is not active yet
    }
  };

  const toggleLoop = () => {
    const next = !isLooping;
    setIsLooping(next);
    if (apiRef.current) {
      apiRef.current.isLooping = next;
    }
  };

  const toggleMetronome = () => {
    const next = !metronomeOn;
    setMetronomeOn(next);
    if (apiRef.current) {
      apiRef.current.metronomeVolume = next ? 1 : 0;
    }
  };

  const handleSpeedChange = (speed: number) => {
    setPlaybackSpeed(speed);
    if (apiRef.current) {
      apiRef.current.playbackSpeed = speed;
    }
  };

  return (
    <section className="rounded-xl border border-stone-200 bg-white p-5 shadow-sm">
      <div className="no-print mb-4 flex flex-wrap items-center justify-between gap-3 border-b border-stone-200 pb-3">
        <div>
          <h2 className="text-sm font-semibold uppercase tracking-wide text-stone-800">
            Interactive Mandolin Notation &amp; TAB
          </h2>
          <p className="text-xs text-stone-500">
            Dual-staff treble + 4-course G-D-A-E tablature rendered via alphaTab
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={!musicxml || !isReady}
            onClick={togglePlay}
            className="rounded-lg bg-amber-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-800 disabled:opacity-40"
          >
            {isPlaying ? "Pause" : "Play"}
          </button>
          <button
            type="button"
            disabled={!musicxml || !isReady}
            onClick={handleStop}
            className="rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs font-medium text-stone-700 hover:bg-stone-100 disabled:opacity-40"
          >
            Stop
          </button>
          <button
            type="button"
            disabled={!musicxml || !isReady}
            onClick={toggleLoop}
            className={`rounded-lg border px-2.5 py-1.5 text-xs font-medium transition disabled:opacity-40 ${
              isLooping
                ? "border-amber-700 bg-amber-50 text-amber-900"
                : "border-stone-300 bg-white text-stone-700 hover:bg-stone-100"
            }`}
          >
            Loop
          </button>
          <button
            type="button"
            disabled={!musicxml || !isReady}
            onClick={toggleMetronome}
            className={`rounded-lg border px-2.5 py-1.5 text-xs font-medium transition disabled:opacity-40 ${
              metronomeOn
                ? "border-amber-700 bg-amber-50 text-amber-900"
                : "border-stone-300 bg-white text-stone-700 hover:bg-stone-100"
            }`}
          >
            Click
          </button>
          <label className="flex items-center gap-1.5 text-xs text-stone-600">
            <span>Speed:</span>
            <select
              value={playbackSpeed}
              onChange={(e) => handleSpeedChange(Number(e.target.value))}
              className="rounded border border-stone-300 bg-white px-2 py-1 text-xs text-stone-800"
            >
              <option value={0.5}>50%</option>
              <option value={0.75}>75%</option>
              <option value={1.0}>100%</option>
              <option value={1.25}>125%</option>
            </select>
          </label>
          <button
            type="button"
            disabled={!musicxml || !isReady}
            onClick={handleJumpToPlayhead}
            title="Scroll score viewport back to the active playback cursor"
            className="rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs font-medium text-stone-700 transition hover:bg-stone-100 disabled:opacity-40"
          >
            Jump to Playhead
          </button>
        </div>
      </div>

      {!musicxml && (
        <div className="flex h-48 items-center justify-center rounded-lg border border-dashed border-stone-200 bg-stone-50 text-sm text-stone-500">
          Transpose a guitar TAB, file, or sheet-music scan to render playable mandolin notation.
        </div>
      )}

      <div
        ref={scrollContainerRef}
        className={`relative w-full overflow-y-auto overflow-x-hidden overscroll-contain rounded-lg border border-stone-100 bg-white ${
          musicxml ? "max-h-[68vh] min-h-[340px]" : "hidden"
        }`}
      >
        <div ref={containerRef} className="w-full" />
      </div>
    </section>
  );
};
