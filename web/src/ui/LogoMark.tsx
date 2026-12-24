import type { CSSProperties } from 'react';

/*
 * The walled plot: a piece of land with a boundary wall, seen from above and held up by one corner
 * post, which together make the letter P. Drawn in isometric projection (all slopes are 30 degrees)
 * as one flat shape per face. The wall faces are shades of the brand red.
 */
export const MARK_WIDTH = 381.05;
export const MARK_HEIGHT = 465;

const FACES = {
  /** Painted first, under the joins, so no background shows between neighbouring faces. */
  underlay: 'M190.53 116L375.86 116L381.05 180L190.53 290L121.24 250L121.24 430L60.62 465L0 430L0 116Z',
  left: 'M0 110L190.53 220L190.53 290L60.62 215L60.62 465L0 430Z',
  right: 'M381.05 110L190.53 220L190.53 290L381.05 180ZM60.62 215L121.24 250L121.24 430L60.62 465Z',
  top: 'M190.53 0L381.05 110L190.53 220L0 110Z',
  insideLeft: 'M190.53 40L311.77 110L190.53 180L69.28 110Z',
  insideRight: 'M190.53 40L311.77 110L287.52 124L190.53 68Z',
  ground: 'M190.53 68L287.52 124L190.53 180L93.53 124Z'
};

/** One colour: the same faces, separated by gaps. */
const OUTLINE = [
  'M5.5 119.53L185.03 223.18L185.03 280.47L55.12 205.47L55.12 455.47L5.5 426.82ZM375.55 119.53L196.03 223.18L196.03 280.47L375.55 176.82ZM66.12 224.53L115.74 253.18L115.74 426.82L66.12 455.47Z',
  'M190.53 6.35L370.05 110L190.53 213.65L11 110ZM67.08 110L190.53 181.27L313.97 110L190.53 38.73Z'
];

const SHADE = { top: '#c24e43', dark: '#782320', insideRight: '#96322d' };

/** The mark's shapes, for use inside an svg of MARK_WIDTH by MARK_HEIGHT. */
export function MarkShapes({ pulse = false }: { pulse?: boolean }) {
  return (
    <>
      <path fill={SHADE.dark} d={FACES.underlay} />
      <path fill="var(--color-accent)" stroke="var(--color-accent)" strokeWidth="0.8" d={FACES.left} />
      <path fill={SHADE.dark} d={FACES.right} />
      <path fill={SHADE.top} d={FACES.top} />
      <path fill={SHADE.dark} d={FACES.insideLeft} />
      <path fill={SHADE.insideRight} d={FACES.insideRight} />
      <path fill="var(--color-marigold)" d={FACES.ground} />
      {pulse && <path className="watch-ring" fill="var(--color-surface)" opacity="0" d={FACES.ground} />}
    </>
  );
}

export interface LogoMarkProps {
  /** Draw the mark in this one colour, for backgrounds and single-colour uses. */
  color?: string;
  className?: string;
  style?: CSSProperties;
  /** Accessible name. Leave out when the mark sits next to the word "paridhi". */
  title?: string;
  /** Pulse light out across the ground, inside the walls. */
  pulse?: boolean;
}

export function LogoMark({ color, className = '', style, title, pulse = false }: LogoMarkProps) {
  return (
    <svg
      viewBox={`0 0 ${MARK_WIDTH} ${MARK_HEIGHT}`}
      className={className}
      style={style}
      role={title ? 'img' : undefined}
      aria-hidden={title ? undefined : true}
      aria-label={title}
    >
      {color ? (
        <g fill={color}>
          <path d={OUTLINE[0]} />
          <path fillRule="evenodd" d={OUTLINE[1]} />
        </g>
      ) : (
        <MarkShapes pulse={pulse} />
      )}
    </svg>
  );
}
