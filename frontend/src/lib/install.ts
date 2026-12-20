// How this phone can put the app on its Home Screen.

/** Only Chrome and similar browsers send this. Safari has no such event, so there the person uses the Share menu. */
interface InstallPrompt extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

let saved: InstallPrompt | null = null;
const listeners = new Set<() => void>();
const change = (next: InstallPrompt | null) => {
  saved = next;
  listeners.forEach((listener) => listener());
};

if (typeof window !== "undefined") {
  // The browser sends this once, maybe before the card is on screen, so it is kept here.
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    change(event as InstallPrompt);
  });
  window.addEventListener("appinstalled", () => change(null));
}

export const installPrompt = () => saved;
export function onInstallChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export async function install(): Promise<void> {
  const prompt = saved;
  change(null); // each one works once
  await prompt?.prompt();
}

export const isInstalled = () =>
  window.matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true;

/** An iPhone or iPad. An iPad calls itself a Mac, but a Mac has no touch screen. */
export const isApplePhone = (agent: string, touchPoints: number) =>
  /iPhone|iPad|iPod/.test(agent) || (/Macintosh/.test(agent) && touchPoints > 1);
