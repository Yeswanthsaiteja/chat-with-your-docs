/**
 * The Appearance setting. Stored in a plain cookie (a display preference, nothing
 * secret) so the server can put data-theme on <html> before the first paint: no
 * flash of the wrong theme, and no inline script, which the CSP would block.
 */
export const THEME_COOKIE = "docchat_theme";
export const THEMES = ["system", "light", "dark"] as const;
export type Theme = (typeof THEMES)[number];

export function parseTheme(value: string | undefined): Theme {
  return value === "light" || value === "dark" ? value : "system";
}

/** Browser only: apply a theme now and remember it for a year. */
export function applyTheme(theme: Theme) {
  const root = document.documentElement;
  const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (!still) {
    root.classList.add("theme-transition");
    window.setTimeout(() => root.classList.remove("theme-transition"), 400);
  }
  if (theme === "system") delete root.dataset.theme;
  else root.dataset.theme = theme;
  const secure = window.location.protocol === "https:" ? "; Secure" : "";
  document.cookie =
    theme === "system"
      ? `${THEME_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax${secure}`
      : `${THEME_COOKIE}=${theme}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`;
}

export function currentTheme(): Theme {
  return parseTheme(document.documentElement.dataset.theme);
}
