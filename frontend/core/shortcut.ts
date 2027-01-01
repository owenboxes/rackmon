// How a shortcut is written for the keyboard in front of the user. The keys themselves already take Ctrl or ⌘ (app.tsx).
export const isApple = (platform: string = typeof navigator === 'undefined' ? '' : navigator.platform) => /^(Mac|iPhone|iPad|iPod)/.test(platform);
export const keys = (key: string, apple: boolean = isApple()) => apple ? '⌘' + key : 'Ctrl+' + key;
