// The user's own choices. A browser that refuses storage only forgets them.
import type {Lang} from '../i18n/dict.js';

export type Theme = 'system' | 'dark' | 'light';
export type TeamView = 'rack' | 'graph';
export function startTeamView(): TeamView {return readPref('team-view') === 'graph' ? 'graph' : 'rack';}
export function readPref(name: string): string | null {
  try {return localStorage.getItem('agent-world.' + name);} catch {return null;}
}
export function writePref(name: string, value: string) {
  try {localStorage.setItem('agent-world.' + name, value);} catch {}
}
export function startLang(): Lang {
  const saved = readPref('lang');
  return saved === 'ko' || saved === 'en' ? saved : navigator.language.startsWith('ko') ? 'ko' : 'en';
}
export function startTheme(): Theme {
  const saved = readPref('theme');
  return saved === 'dark' || saved === 'light' ? saved : 'system';
}
export function applyLook(lang: Lang, theme: Theme) {
  const root = document.documentElement;
  root.lang = lang;
  if (theme === 'system') delete root.dataset.theme; else root.dataset.theme = theme;
}
