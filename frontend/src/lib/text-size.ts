// How large the app's text is. Everything on screen is measured from it, so buttons grow too.
export const SIZES = [["normal", "Normal", ""], ["large", "Large", "118.75%"], ["largest", "Largest", "137.5%"]] as const;
export type Size = (typeof SIZES)[number][0];

const SLOT = "meridian-text";

export function savedSize(): Size {
  try {
    const saved = localStorage.getItem(SLOT);
    return SIZES.find(([id]) => id === saved)?.[0] ?? "normal";
  } catch {
    return "normal";
  }
}

export const showSize = (size: Size) => {
  document.documentElement.style.fontSize = SIZES.find(([id]) => id === size)![2];
};

export function saveSize(size: Size): void {
  showSize(size);
  try { localStorage.setItem(SLOT, size); } catch { /* it lasts until the page closes */ }
}
