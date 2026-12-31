// Shape A of docs/design/usage-glyph.html: ring = 5-hour left, four dots = weekly left, the AI's letter (core/ai) in the
// middle (its logo once LOGOS has one). A badge at the top right means stopped by a limit.
// Decoration only: whoever shows it says the same in words.
import {aiLetter} from '../core/ai.js';
import {level} from './logic.js';
import {LOGOS} from './logos.js';

const R = 16.5, LENGTH = 2 * Math.PI * R, SPAN = LENGTH * 264 / 360;

/** five, week: percent left, null when unknown. */
export function Glyph({id, name, five, week, off, blocked, size}:
  {id: string; name: string; five: number | null; week: number | null; off?: boolean; blocked?: boolean; size: number}) {
  const logo = Object.hasOwn(LOGOS, id) ? LOGOS[id] : undefined;
  const ring = {cx: 20, cy: 20, r: R, fill: 'none', strokeWidth: 3};
  const arc = {...ring, strokeLinecap: 'round' as const, transform: 'rotate(-222 20 20)'};
  return <svg className="usage-glyph" viewBox="0 0 40 40" width={size} height={size} aria-hidden="true" focusable="false">
    {five === null ? <circle {...ring} className="usage-track usage-unknown" strokeDasharray="2.5 4.2" /> : <>
      <circle {...arc} className="usage-track" data-level={five === 0 ? 'bad' : undefined} strokeDasharray={`${SPAN} ${LENGTH}`} />
      {five > 0 && <circle {...arc} className="usage-value" data-level={level(five)} strokeDasharray={`${SPAN * five / 100} ${LENGTH}`} />}
    </>}
    {logo ? (['light', 'dark'] as const).map(theme => <image key={theme} className={'usage-logo-' + theme} href={logo[theme]}
      x={20 - logo.size / 2} y={20 - logo.size / 2} width={logo.size} height={logo.size} />)
      : <text className="usage-letter" data-off={off || undefined} x="20" y="25" textAnchor="middle">{aiLetter(id, name)}</text>}
    {/* A letter is struck through as drawn; a logo is never drawn over, so its slash sits below. */}
    {off && <path className="usage-slash" d={logo ? 'M16.5 38.5 23.5 32.5' : 'M12.5 27.5 27.5 12.5'} strokeWidth="1.8" strokeLinecap="round" />}
    {!off && week !== null && [0, 1, 2, 3].map(i => <circle key={i} className="usage-pip" cx={12.8 + i * 4.8} cy="35.4" r="1.55"
      data-level={week === 0 ? 'none' : week > i * 25 ? level(week) : undefined} />)}
    {/* A shape of its own, not only a colour: a filled disc with the two bars of "paused". */}
    {blocked && !off && <g className="usage-stop">
      <circle cx="31.5" cy="8.5" r="7.5" strokeWidth="1.5" />
      <path d="M29.2 5.2v6.6M33.8 5.2v6.6" strokeWidth="2.2" />
    </g>}
  </svg>;
}
