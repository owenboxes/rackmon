// The marks that may stand in the middle of a usage icon, by provider id. Empty on purpose: no owner's logo may
// enter this repository until the user has decided about them. An AI without an entry shows its first letter.
/** light and dark are image addresses (a data: URI needs no image loader), size is in the icon's 40 units. */
export type Logo = {size: number; light: string; dark: string};
export const LOGOS: Partial<Record<string, Logo>> = {};
