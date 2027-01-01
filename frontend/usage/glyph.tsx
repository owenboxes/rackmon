// The usage icon of one AI: ring = 5-hour left, colour of the mark = weekly left, dots below = registered accounts.
// The mark is the AI's letter (core/ai), or its logo when the user's PC has one. Spent from the top down, it turns
// into faint grey. A badge at the top right means stopped by a limit.
// Decoration only: whoever shows it says the same in words.
import {useId} from 'react';
import {aiLetter} from '../core/ai.js';
import {level} from './logic.js';
import {MIDDLE, type Logo} from './logos.js';

const R = 17.5, LENGTH = 2 * Math.PI * R, SPAN = LENGTH * 264 / 360;
// A letter is cut by its capital, which Pretendard draws 0.71 of the font size (usage.css) high.
const CAPITAL = 0.71 * 26.5;
// Grey of the same lightness order, held between black and white so that neither disappears once faint.
const GREY = '.064 .215 .022 0 .35 '.repeat(3) + '0 0 0 1 0';
const DOTS = 5;

/** five, week: percent left, null when unknown. accounts: left out where the icon stands for one login only. */
export function Glyph({id, name, logo, five, week, accounts = [], off, blocked, size}: {id: string; name: string; logo?: Logo | undefined;
  five: number | null; week: number | null; accounts?: readonly {inUse: boolean}[]; off?: boolean; blocked?: boolean; size: number}) {
  const ring = {cx: 20, cy: 20, r: R, fill: 'none', strokeWidth: 2.4};
  const arc = {...ring, strokeLinecap: 'round' as const, transform: 'rotate(-222 20 20)'};
  const own = useId().replace(/[^\w-]/g, ''), grey = 'usage-grey-' + own, cut = 'usage-cut-' + own;
  // Unknown and signed out colour nothing, so that neither looks like a full week.
  const left = off || week === null ? null : Math.max(0, Math.min(100, week));
  const letter = aiLetter(id, name), wide = letter.length > 1, cap = wide ? 0.71 * 17.5 : CAPITAL;
  const top = logo ? logo.top : MIDDLE - cap / 2, height = logo ? logo.height : cap;
  const mark = logo ? (['light', 'dark'] as const).map(theme => <image key={theme} className={'usage-logo-' + theme} href={logo[theme]}
    x={logo.x} y={logo.y} width={logo.size} height={logo.size} />)
    : <text className="usage-letter" data-wide={wide || undefined} x="20" y={MIDDLE + cap / 2} textAnchor="middle">{letter}</text>;
  return <svg className="usage-glyph" viewBox="0 0 40 40" width={size} height={size} aria-hidden="true" focusable="false">
    <filter id={grey} colorInterpolationFilters="sRGB"><feColorMatrix type="matrix" values={GREY} /></filter>
    {left !== null && left > 0 && left < 100 && <clipPath id={cut}>
      <rect x="0" y={top + height * (1 - left / 100)} width="40" height={40 - top - height * (1 - left / 100)} /></clipPath>}
    {/* The same gap at the bottom as a known ring: the dots stand there. */}
    {five === null ? <path className="usage-track usage-unknown" d={UNKNOWN} fill="none" strokeWidth="2.4" strokeDasharray="2.5 4.2" /> : <>
      <circle {...arc} className="usage-track" data-level={five === 0 ? 'bad' : undefined} strokeDasharray={`${SPAN} ${LENGTH}`} />
      {five > 0 && <circle {...arc} className="usage-value" data-level={level(five)} strokeDasharray={`${SPAN * five / 100} ${LENGTH}`} />}
    </>}
    <g className="usage-mark" data-week={left ?? 'unknown'}>
      {left !== 100 && <g className="usage-spent" filter={`url(#${grey})`}>{mark}</g>}
      {left !== null && left > 0 && <g className="usage-colour" clipPath={left < 100 ? `url(#${cut})` : undefined}>{mark}</g>}
    </g>
    {/* A letter is struck through as drawn; a logo is never drawn over, so its slash sits between it and the dots. */}
    {off && <path className="usage-slash" d={logo ? 'M16 32.6 24 29' : 'M11.5 27.5 28.5 10.5'} strokeWidth="1.8" strokeLinecap="round" />}
    {accounts.length > DOTS ? <text className="usage-count" x="20" y="39.4" textAnchor="middle">{accounts.length}</text>
      : accounts.map(({inUse}, i) => <circle key={i} className="usage-dot" data-use={inUse || undefined}
        cx={20 + (i - (accounts.length - 1) / 2) * 4.6} cy="36" r={inUse ? 1.9 : 1.5} />)}
    {/* A shape of its own, not only a colour: a filled disc with the two bars of "paused". */}
    {blocked && !off && <g className="usage-stop">
      <circle cx="32" cy="8" r="7" strokeWidth="1.5" />
      <path d="M29.8 4.9v6.2M34.2 4.9v6.2" strokeWidth="2.2" />
    </g>}
  </svg>;
}
// From 138 to 42 degrees over the top: the ends of the 264 degrees a known ring covers.
const END = (angle: number) => `${(20 + R * Math.cos(angle * Math.PI / 180)).toFixed(2)} ${(20 + R * Math.sin(angle * Math.PI / 180)).toFixed(2)}`;
const UNKNOWN = `M${END(138)}A${R} ${R} 0 1 1 ${END(42)}`;
