import React, { useEffect, useState } from "react";

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
}

export const PwaStatusBar: React.FC = () => {
  const [isOnline, setIsOnline] = useState<boolean>(
    typeof navigator !== "undefined" ? navigator.onLine : true,
  );
  const [installPrompt, setInstallPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [isInstalled, setIsInstalled] = useState<boolean>(false);

  useEffect(() => {
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    const onBeforeInstall = (e: Event) => {
      e.preventDefault();
      setInstallPrompt(e as BeforeInstallPromptEvent);
    };
    const onAppInstalled = () => {
      setInstallPrompt(null);
      setIsInstalled(true);
    };

    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    window.addEventListener("beforeinstallprompt", onBeforeInstall);
    window.addEventListener("appinstalled", onAppInstalled);

    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("beforeinstallprompt", onBeforeInstall);
      window.removeEventListener("appinstalled", onAppInstalled);
    };
  }, []);

  const handleInstall = async () => {
    if (!installPrompt) return;
    await installPrompt.prompt();
    const choice = await installPrompt.userChoice;
    if (choice.outcome === "accepted") {
      setInstallPrompt(null);
    }
  };

  return (
    <div className="no-print flex items-center gap-2">
      <span
        className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
          isOnline
            ? "bg-emerald-100 text-emerald-800"
            : "bg-amber-100 text-amber-900"
        }`}
        title={
          isOnline
            ? "Online — all transposition runs locally in your browser"
            : "Offline Ready — core transposition and playback continue working without internet"
        }
      >
        <span
          className={`h-1.5 w-1.5 rounded-full ${
            isOnline ? "bg-emerald-600" : "bg-amber-600"
          }`}
        />
        {isOnline ? "Offline-Ready PWA" : "Offline Mode"}
      </span>

      {installPrompt && !isInstalled && (
        <button
          type="button"
          onClick={handleInstall}
          className="rounded-full bg-amber-700 px-2.5 py-0.5 text-[11px] font-semibold text-white shadow-2xs transition hover:bg-amber-800"
        >
          Install App
        </button>
      )}
    </div>
  );
};
