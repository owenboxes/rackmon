// One dictionary per area: dict(korean, english). The English one must have exactly the Korean keys, or typecheck fails.
export type Lang = 'ko' | 'en';
type Word = string | ((...args: never[]) => string);
export type Same<K> = {[P in keyof K]: K[P] extends (...args: infer A) => string ? (...args: A) => string : string};
export const dict = <K extends Record<string, Word>>(ko: K, en: Same<NoInfer<K>>): Record<Lang, Same<K>> => ({ko: ko as unknown as Same<K>, en});
