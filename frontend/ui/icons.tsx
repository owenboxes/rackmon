// The line icons of the approved mock (docs/design/app-shell.html). Decoration only: the control next to it has the name.
const PATHS = {
  // The app's mark, the small form of docs/design/icon.svg: a knob with its level arc.
  brand: <><path d="M3.8 12.7a6 6 0 1 1 8.4 0" strokeWidth="2" opacity=".35" /><path d="M3.8 12.7A6 6 0 0 1 11 3.3" strokeWidth="2" stroke="var(--on)" /><circle cx="8" cy="8.5" r="2.9" fill="currentColor" stroke="none" /></>,
  logo: <><circle cx="8" cy="3.6" r="2.1" fill="currentColor" /><path d="M8 5.7V8M3.8 10.2V8h8.4v2.2" /><circle cx="3.8" cy="12" r="1.8" /><circle cx="12.2" cy="12" r="1.8" /></>,
  panel: <><rect x="2" y="3" width="12" height="10" rx="2" /><path d="M6.5 3v10" /></>,
  back: <path d="M9.5 4 5.5 8l4 4" />,
  forward: <path d="m6.5 4 4 4-4 4" />,
  plus: <path d="M8 3.5v9M3.5 8h9" />,
  find: <><circle cx="7" cy="7" r="4" /><path d="m10 10 3 3" /></>,
  folder: <path d="M2 5V4a1 1 0 0 1 1-1h3l1.5 2H13a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1z" />,
  chat: <path d="M3 3h10a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H7l-3 2.5V11H3a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z" />,
  models: <path d="M8 2.2 13.5 5.2v5.6L8 13.8 2.5 10.8V5.2zM2.5 5.2 8 8.2l5.5-3M8 8.2v5.6" />,
  settings: <><path d="M2.5 5h7M12.5 5h1M2.5 11h1M6.5 11h7" /><circle cx="11" cy="5" r="1.5" /><circle cx="5" cy="11" r="1.5" /></>,
};
export const Icon = ({name}: {name: keyof typeof PATHS}) => <svg className="aw-icon" viewBox="0 0 16 16" aria-hidden="true">{PATHS[name]}</svg>;
