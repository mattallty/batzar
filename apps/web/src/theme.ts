/**
 * The theme of the Owner pages: light or dark as the system prefers, unless the Owner chose one,
 * which this browser keeps. The public pages are always dark and never read it.
 */

/** Where this browser keeps the Owner's choice. */
export const themeKey = "batzar-theme";

/** What the Owner can choose: one theme, or whatever the system prefers. */
export type ThemeChoice = "light" | "dark" | "system";

/** The choice kept in this browser, or `system` when there is none or storage is refused. */
export function storedChoice(): ThemeChoice {
  try {
    const stored = localStorage.getItem(themeKey);
    return stored === "light" || stored === "dark" ? stored : "system";
  } catch {
    return "system";
  }
}

/** Applies `choice` to the page at once and keeps it for the next visits. */
export function chooseTheme(choice: ThemeChoice): void {
  try {
    if (choice === "system") {
      localStorage.removeItem(themeKey);
    } else {
      localStorage.setItem(themeKey, choice);
    }
  } catch {
    // Storage refused: the choice holds for this page only.
  }
  const dark =
    choice === "dark" ||
    (choice === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.classList.toggle("dark", dark);
}

/**
 * The script that the app layout runs in `<head>`, before the first paint, so that the page never
 * shows the other theme. It also follows the system while the Owner has chosen nothing. Written
 * out because it runs inline, before any bundle loads; `chooseTheme` keeps the same rules.
 */
export const themeScript = `(() => {
  const key = ${JSON.stringify(themeKey)};
  const query = matchMedia("(prefers-color-scheme: dark)");
  const apply = () => {
    let stored = null;
    try { stored = localStorage.getItem(key); } catch {}
    const dark = stored === "dark" || (stored !== "light" && query.matches);
    document.documentElement.classList.toggle("dark", dark);
  };
  apply();
  query.addEventListener("change", apply);
})();`;
