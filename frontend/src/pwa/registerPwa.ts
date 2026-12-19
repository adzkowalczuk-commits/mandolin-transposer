import { registerSW } from "virtual:pwa-register";

export function registerPwa(): void {
  if (typeof window === "undefined" || !("serviceWorker" in navigator)) {
    return;
  }
  registerSW({
    immediate: true,
    onOfflineReady() {
      // App shell, Bravura fonts, and Sonivox soundfont are cached for offline use.
    },
  });
}
