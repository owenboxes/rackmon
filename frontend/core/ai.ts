// The letter an AI is drawn with, the same everywhere. Run and team pages call Claude 'claude', the usage rows 'claude-code'.
const LETTERS: Record<string, string> = {claude: 'C', 'claude-code': 'C', codex: 'X', antigravity: 'A', opencode: 'O', copilot: 'Co'};
export const aiLetter = (id: string, name: string = id) =>
  Object.hasOwn(LETTERS, id) ? LETTERS[id]! : [...name.trim()][0]?.toUpperCase() ?? '';
