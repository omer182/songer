import { useEffect, useRef, useState } from 'react';
import { ANSWER_MS } from '../../../shared/types';
import { useFrame } from '../lib/hooks';
import { sfx } from '../lib/sfx';

/**
 * Countdown for the team that buzzed: a ring that empties over ANSWER_MS, then "Time's up!".
 * It only shows the time; the judge still rules. Starts when this screen first sees the buzz
 * (`id` changes per buzz), so clocks on different devices don't need to agree.
 */
export function BuzzTimer({ id, color, size = 96, sound = false }: { id: string; color: string; size?: number | string; sound?: boolean }) {
  const start = useRef(performance.now());
  const ring = useRef<HTMLDivElement>(null);
  const [left, setLeft] = useState(Math.ceil(ANSWER_MS / 1000));
  const lastShown = useRef(left);

  useEffect(() => {
    start.current = performance.now();
    lastShown.current = Math.ceil(ANSWER_MS / 1000);
    setLeft(lastShown.current);
  }, [id]);

  useFrame(() => {
    const remaining = Math.max(0, ANSWER_MS - (performance.now() - start.current));
    if (ring.current) ring.current.style.setProperty('--left', `${(remaining / ANSWER_MS) * 100}%`);
    const secs = Math.ceil(remaining / 1000);
    if (secs !== lastShown.current) {
      lastShown.current = secs;
      setLeft(secs);
      if (sound) secs === 0 ? sfx.timeUp() : sfx.tick();
    }
  });

  const up = left === 0;
  return (
    <div className={`buzz-timer ${up ? 'up' : ''}`} role="timer" aria-live="off" aria-label={up ? "Time's up" : `${left} seconds left`}>
      <div ref={ring} className="bt-ring" style={{ width: size, height: size, ['--c' as string]: up ? 'var(--red)' : color }}>
        <span>{up ? '0' : left}</span>
      </div>
      {up && <span className="bt-up">Time's up!</span>}
    </div>
  );
}
