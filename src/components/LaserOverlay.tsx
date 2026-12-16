import React, { useEffect, useRef, useState } from 'react';
import { realtime } from '../realtime';

interface LaserPoint {
  x: number;
  y: number;
  t: number;
}

interface LaserOverlayProps {
  boardId: string;
  mapNormToScreen?: (nx: number, ny: number) => { x: number; y: number } | null;
}

export function LaserOverlay({ boardId, mapNormToScreen }: LaserOverlayProps) {
  const [dot, setDot] = useState<{ x: number; y: number; mode: string } | null>(null);
  const [trail, setTrail] = useState<LaserPoint[]>([]);
  const rafRef = useRef<number | null>(null);

  useEffect(() => {
    const unsub = realtime.subscribe((msg) => {
      if (msg.type !== 'laser' || msg.boardId !== boardId) return;
      if (!msg.active) {
        setDot(null);
        return;
      }
      let pt: { x: number; y: number } | null = null;
      if (mapNormToScreen && typeof msg.nx === 'number' && typeof msg.ny === 'number') {
        pt = mapNormToScreen(msg.nx, msg.ny);
      }
      if (!pt && typeof msg.rx === 'number' && typeof msg.ry === 'number') {
        pt = { x: msg.rx * window.innerWidth, y: msg.ry * window.innerHeight };
      }
      if (!pt) return;

      const now = performance.now();
      setDot({ x: pt.x, y: pt.y, mode: msg.mode || 'laser' });
      if (msg.mode === 'laser') {
        setTrail((prev) => [...prev.slice(-28), { x: pt!.x, y: pt!.y, t: now }]);
      }
    });

    const prune = () => {
      const now = performance.now();
      setTrail((prev) => (prev.length ? prev.filter((p) => now - p.t < 650) : prev));
      rafRef.current = requestAnimationFrame(prune);
    };
    rafRef.current = requestAnimationFrame(prune);

    return () => {
      unsub();
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
    };
  }, [boardId, mapNormToScreen]);

  if (!dot && trail.length === 0) return null;

  const polyline = trail.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');

  return (
    <svg className="laser-overlay" aria-hidden="true">
      {trail.length > 1 && (
        <polyline
          points={polyline}
          fill="none"
          stroke="#EF4444"
          strokeWidth="4.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeOpacity="0.78"
        />
      )}
      {dot && (
        <g transform={`translate(${dot.x}, ${dot.y})`}>
          <circle
            r={dot.mode === 'laser' ? 13 : 7}
            fill={dot.mode === 'laser' ? 'rgba(239, 68, 68, 0.24)' : 'rgba(37, 99, 235, 0.20)'}
          />
          <circle
            r={dot.mode === 'laser' ? 6 : 3.5}
            fill={dot.mode === 'laser' ? '#EF4444' : '#2563EB'}
          />
        </g>
      )}
    </svg>
  );
}
