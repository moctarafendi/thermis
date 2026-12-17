"use client";

import { useId, useMemo, useState } from "react";

export interface Series {
  key: string;
  label: string;
  /** CSS color expression, e.g. var(--series-1) */
  color: string;
}

interface Props {
  title: string;
  data: ({ bucket: string } & Record<string, number | string>)[];
  series: Series[];
  height?: number;
}

const hourLabel = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });

/**
 * Hourly stacked bar chart (last 24h). Thin bars with 2px gaps between stacked
 * segments, rounded data-ends, recessive grid, per-bar hover tooltip, legend for
 * multiple series, and a table view for screen readers.
 */
export function HourlyBars({ title, data, series, height = 160 }: Props) {
  const id = useId();
  const [hover, setHover] = useState<number | null>(null);
  const totals = data.map((d) => series.reduce((a, s) => a + Number(d[s.key] ?? 0), 0));
  const max = Math.max(1, ...totals);
  const niceMax = useMemo(() => {
    const pow = 10 ** Math.floor(Math.log10(max));
    return Math.ceil(max / pow) * pow;
  }, [max]);
  const W = 720;
  const H = height;
  const padL = 32;
  const padB = 22;
  const plotW = W - padL;
  const plotH = H - padB - 6;
  const step = plotW / Math.max(1, data.length);
  const barW = Math.max(4, Math.min(18, step * 0.55));
  const y = (v: number) => (v / niceMax) * plotH;
  const ticks = [0, niceMax / 2, niceMax];

  return (
    <figure className="m-0" aria-labelledby={`${id}-title`}>
      <figcaption id={`${id}-title`} className="sr-only">
        {title}
      </figcaption>
      {series.length > 1 && (
        <div className="mb-3 flex flex-wrap gap-4 text-xs text-muted-foreground" aria-hidden>
          {series.map((s) => (
            <span key={s.key} className="inline-flex items-center gap-1.5">
              <span className="size-2.5 rounded-sm" style={{ background: s.color }} />
              {s.label}
            </span>
          ))}
        </div>
      )}
      <div className="relative">
        <svg viewBox={`0 0 ${W} ${H}`} className="block h-auto w-full" role="img" aria-hidden onMouseLeave={() => setHover(null)}>
          {ticks.map((t) => (
            <g key={t}>
              <line
                x1={padL}
                x2={W}
                y1={6 + plotH - y(t)}
                y2={6 + plotH - y(t)}
                className="stroke-border"
                strokeWidth={1}
                strokeDasharray={t === 0 ? undefined : "2 4"}
              />
              <text x={padL - 6} y={6 + plotH - y(t) + 3} textAnchor="end" className="fill-muted-foreground text-[10px]">
                {Number.isInteger(t) ? t : t.toFixed(1)}
              </text>
            </g>
          ))}
          {data.map((d, i) => {
            const cx = padL + step * i + step / 2;
            let acc = 0;
            const segs = series.map((s) => ({ s, v: Number(d[s.key] ?? 0) })).filter((x) => x.v > 0);
            return (
              <g key={d.bucket} onMouseEnter={() => setHover(i)}>
                {/* hit target larger than the mark */}
                <rect x={cx - step / 2} y={0} width={step} height={H - padB} fill="transparent" />
                {segs.map(({ s, v }, j) => {
                  const h = y(v);
                  const top = 6 + plotH - acc - h;
                  acc += h;
                  const gap = j < segs.length - 1 ? 2 : 0; // 2px surface gap between stacked segments
                  const isTop = j === segs.length - 1;
                  const r = isTop ? Math.min(4, barW / 2, h) : 0;
                  const hh = Math.max(0, h - gap);
                  return (
                    <path
                      key={s.key}
                      d={`M${cx - barW / 2},${top + hh + gap} V${top + r + gap} Q${cx - barW / 2},${top + gap} ${cx - barW / 2 + r},${top + gap} H${cx + barW / 2 - r} Q${cx + barW / 2},${top + gap} ${cx + barW / 2},${top + r + gap} V${top + hh + gap} Z`}
                      style={{ fill: s.color, opacity: hover === null || hover === i ? 1 : 0.45 }}
                    />
                  );
                })}
                {i % 4 === 0 && (
                  <text x={cx} y={H - 6} textAnchor="middle" className="fill-muted-foreground text-[10px]">
                    {hourLabel(d.bucket)}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
        {hover !== null && data[hover] && (
          <div
            className="pointer-events-none absolute top-0 z-10 min-w-36 -translate-x-1/2 rounded-md border bg-popover px-3 py-2 text-xs shadow-md"
            style={{ left: `${((padL + step * hover + step / 2) / W) * 100}%` }}
            role="status"
          >
            <div className="mb-1 font-medium">{hourLabel(data[hover].bucket)}</div>
            {series.map((s) => (
              <div key={s.key} className="flex items-center justify-between gap-4">
                <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                  <span className="size-2 rounded-sm" style={{ background: s.color }} />
                  {s.label}
                </span>
                <span className="font-medium tabular-nums">{Number(data[hover][s.key] ?? 0)}</span>
              </div>
            ))}
          </div>
        )}
      </div>
      <table className="sr-only">
        <caption>{title}</caption>
        <thead>
          <tr>
            <th>Hour</th>
            {series.map((s) => (
              <th key={s.key}>{s.label}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {data.map((d) => (
            <tr key={d.bucket}>
              <td>{hourLabel(d.bucket)}</td>
              {series.map((s) => (
                <td key={s.key}>{Number(d[s.key] ?? 0)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}
