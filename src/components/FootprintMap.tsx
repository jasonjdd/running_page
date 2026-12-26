import { memo, useEffect, useMemo, useRef, useState } from 'react';
import * as polyline from '@mapbox/polyline';
import type { Activity } from '../types';
import { useLocale } from '../hooks/useLocale';
import { chinaCities } from '../static/city';

type GeoFeature = {
  properties: { name: string };
  geometry: { type: string; coordinates: number[][][][] };
};

const BOUNDS = { minLng: 73, maxLng: 136, minLat: 15, maxLat: 54 };
const W = 720;
const H = 520;

type Bounds = typeof BOUNDS;
function projectIn(b: Bounds, lng: number, lat: number): [number, number] {
  return [
    ((lng - b.minLng) / (b.maxLng - b.minLng)) * W,
    H - ((lat - b.minLat) / (b.maxLat - b.minLat)) * H,
  ];
}

function featureToPath(f: GeoFeature, b: Bounds = BOUNDS): string {
  const polys =
    f.geometry.type === 'Polygon'
      ? [f.geometry.coordinates as unknown as number[][][]]
      : f.geometry.coordinates;
  return polys
    .flatMap((poly) =>
      poly.map(
        (ring) =>
          ring
            .map(([lng, lat], i) => {
              const [x, y] = projectIn(b, lng, lat);
              return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
            })
            .join(' ') + ' Z'
      )
    )
    .join(' ');
}

const cityNames = chinaCities.map((c) => c.name);
const MUNICIPALITIES = ['北京市', '上海市', '天津市', '重庆市'];

// City is the smallest unit: districts/counties merge into their city.
export function cityForActivity(a: Activity): string | null {
  const loc = a.location_country;
  if (!loc || loc === 'None') return null;
  for (const m of MUNICIPALITIES) if (loc.includes(m)) return m;
  if (loc.includes('浦东新区')) return '上海市';
  // Prefer full names ending in 市, earliest in the address. Bare city
  // names only count in the "广州:广东省" colon format, so road names
  // like 白云山南路 never match 山南市. Provinces never match.
  let best: string | null = null;
  let bestIdx = Infinity;
  for (const name of cityNames) {
    if (!name.endsWith('市')) continue;
    const idx = loc.indexOf(name);
    if (idx >= 0 && idx < bestIdx) {
      best = name;
      bestIdx = idx;
    }
  }
  if (best) return best;
  const head = loc.split(':')[0].trim();
  const bare = cityNames.find((name) => name === `${head}市`);
  return bare ?? null;
}

interface CityStat {
  city: string;
  count: number;
  km: number;
  first: string;
  last: string;
  lat: number;
  lng: number;
  activities: Activity[];
}

function centroid(a: Activity): [number, number] | null {
  if (!a.summary_polyline) return null;
  try {
    const coords = polyline.decode(a.summary_polyline);
    if (!coords.length) return null;
    const lat = coords.reduce((s, c) => s + c[0], 0) / coords.length;
    const lng = coords.reduce((s, c) => s + c[1], 0) / coords.length;
    return [lat, lng];
  } catch {
    return null;
  }
}

export const FootprintMap = memo(function FootprintMap({
  activities,
}: {
  activities: Activity[];
}) {
  const { locale } = useLocale();
  const zh = locale === 'zh';
  const [features, setFeatures] = useState<GeoFeature[]>([]);
  const [year, setYear] = useState<string>(String(new Date().getFullYear()));
  const [selected, setSelected] = useState<number | null>(null);
  const [view, setView] = useState({ x: 0, y: 0, w: W, h: H });
  const sectionRef = useRef<HTMLElement>(null);
  const dragRef = useRef<{ px: number; py: number; view: typeof view } | null>(
    null
  );
  const zoomBy = (
    factor: number,
    cx = view.x + view.w / 2,
    cy = view.y + view.h / 2
  ) => {
    setView((v) => {
      const w = Math.min(W, Math.max(60, v.w * factor));
      const h = (w / W) * H;
      return {
        w,
        h,
        x: Math.min(W - w, Math.max(0, cx - ((cx - v.x) / v.w) * w)),
        y: Math.min(H - h, Math.max(0, cy - ((cy - v.y) / v.h) * h)),
      };
    });
  };

  useEffect(() => {
    import('../assets/china-provinces.json').then((mod) => {
      setFeatures(
        (mod.default as { features: GeoFeature[] }).features.filter((f) =>
          f.properties.name?.trim()
        )
      );
    });
  }, []);

  const runs = useMemo(
    () => activities.filter((a) => a.type === 'Run'),
    [activities]
  );
  const years = useMemo(
    () =>
      [...new Set(runs.map((a) => a.start_date_local.slice(0, 4)))]
        .sort()
        .reverse(),
    [runs]
  );

  const cities = useMemo<CityStat[]>(() => {
    // Segment by city changes only: consecutive runs in the same city are
    // one stay, however long the gap; returning after another city starts
    // a new segment.
    const sorted = runs
      .filter((a) => year === 'all' || a.start_date_local.startsWith(year))
      .slice()
      .sort((a, b) => a.start_date_local.localeCompare(b.start_date_local));
    type Seg = CityStat & { latSum: number; lngSum: number; n: number };
    const segs: Seg[] = [];
    for (let idx = 0; idx < sorted.length; idx++) {
      const a = sorted[idx];
      let city = cityForActivity(a);
      if (!city) {
        // Blank address: inherit when neighbours agree on one city
        // (covers treadmill runs and missing-address GPS runs at home).
        const prev = segs[segs.length - 1]?.city;
        let next: string | null = null;
        for (let j = idx + 1; j < sorted.length; j++) {
          next = cityForActivity(sorted[j]);
          if (next) break;
        }
        if (prev && prev === next) city = prev;
        else continue;
      }
      const date = a.start_date_local.slice(0, 10);
      let s = segs[segs.length - 1];
      if (!s || s.city !== city) {
        s = {
          city,
          count: 0,
          km: 0,
          first: date,
          last: date,
          lat: 0,
          lng: 0,
          latSum: 0,
          lngSum: 0,
          n: 0,
          activities: [],
        };
        segs.push(s);
      }
      s.count += 1;
      s.km += a.distance / 1000;
      s.last = date;
      s.activities.push(a);
      const c = centroid(a);
      if (c) {
        s.latSum += c[0];
        s.lngSum += c[1];
        s.n += 1;
      }
    }
    return segs
      .filter((s) => s.n > 0)
      .map((s) => ({ ...s, lat: s.latSum / s.n, lng: s.lngSum / s.n }));
  }, [runs, year]);

  const selectedCity = selected === null ? null : (cities[selected] ?? null);
  const fit: Bounds = useMemo(() => {
    if (!cities.length) return BOUNDS;
    let minLng = Infinity,
      maxLng = -Infinity,
      minLat = Infinity,
      maxLat = -Infinity;
    for (const c of cities) {
      minLng = Math.min(minLng, c.lng);
      maxLng = Math.max(maxLng, c.lng);
      minLat = Math.min(minLat, c.lat);
      maxLat = Math.max(maxLat, c.lat);
    }
    const padLng = Math.max(2, (maxLng - minLng) * 0.18);
    const padLat = Math.max(1.5, (maxLat - minLat) * 0.18);
    return {
      minLng: minLng - padLng,
      maxLng: maxLng + padLng,
      minLat: minLat - padLat,
      maxLat: maxLat + padLat,
    };
  }, [cities]);

  const trackPaths = useMemo(() => {
    if (!selectedCity) return [];
    const all: [number, number][][] = [];
    for (const a of selectedCity.activities) {
      if (!a.summary_polyline) continue;
      try {
        const coords = polyline.decode(a.summary_polyline);
        if (coords.length > 1) all.push(coords as [number, number][]);
      } catch {
        /* skip */
      }
    }
    let minLat = Infinity,
      maxLat = -Infinity,
      minLng = Infinity,
      maxLng = -Infinity;
    for (const coords of all) {
      for (const [lat, lng] of coords) {
        if (lat < minLat) minLat = lat;
        if (lat > maxLat) maxLat = lat;
        if (lng < minLng) minLng = lng;
        if (lng > maxLng) maxLng = lng;
      }
    }
    if (!Number.isFinite(minLat)) return [];
    const pad = 0.02;
    const latR = maxLat - minLat + pad * 2 || 0.01;
    const lngR = maxLng - minLng + pad * 2 || 0.01;
    const scale = Math.min(W / lngR, 360 / latR);
    const ox = (W - lngR * scale) / 2;
    const oy = (360 - latR * scale) / 2;
    return all.map((coords) =>
      coords
        .filter(
          (_, i) =>
            i % Math.ceil(coords.length / 300) === 0 || i === coords.length - 1
        )
        .map(([lat, lng], i) => {
          const x = (lng - minLng + pad) * scale + ox;
          const y = 360 - ((lat - minLat + pad) * scale + oy);
          return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
        })
        .join(' ')
    );
  }, [selectedCity]);

  return (
    <section
      ref={sectionRef}
      aria-label={zh ? '足迹地图' : 'Footprint map'}
      className="rounded-xl border border-[var(--color-border)] bg-[var(--color-card)] p-5"
    >
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-base font-semibold">
          {zh ? '足迹地图' : 'Footprint Map'}
          <span className="ml-2 text-xs font-normal text-[var(--color-muted)]">
            {cities.length} {zh ? '个城市' : 'cities'} ·{' '}
            {cities.reduce((s, c) => s + c.km, 0).toFixed(0)} km
          </span>
        </h2>
        <label className="text-xs text-[var(--color-muted)]">
          {zh ? '年份' : 'Year'}
          <select
            aria-label={zh ? '足迹年份' : 'Footprint year'}
            className="ml-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-card)] px-2 py-1 text-sm text-[var(--color-text)]"
            value={year}
            onChange={(e) => {
              setYear(e.target.value);
              setSelected(null);
            }}
          >
            <option value="all">{zh ? '全部' : 'All'}</option>
            {years.map((y) => (
              <option key={y} value={y}>
                {y}
              </option>
            ))}
          </select>
        </label>
      </div>

      <style>{`
        .fp-leg { stroke-dasharray: 1; stroke-dashoffset: 1; animation: fp-draw 700ms ease forwards; }
        .fp-stop { opacity: 0; animation: fp-pop 300ms ease forwards; }
        @keyframes fp-draw { to { stroke-dashoffset: 0; } }
        @keyframes fp-pop { from { opacity: 0; } to { opacity: 1; } }
        @media (prefers-reduced-motion: reduce) {
          .fp-leg, .fp-stop { animation: none; stroke-dashoffset: 0; opacity: 1; }
        }
      `}</style>
      {selectedCity ? (
        <div>
          <div className="mb-2 flex items-center justify-between">
            <p className="text-sm font-medium">
              {selectedCity.city} · {selectedCity.count}
              {zh ? '次' : ' runs'} · {selectedCity.km.toFixed(0)} km
            </p>
            <button
              className="rounded-lg border border-[var(--color-border)] px-3 py-1 text-sm"
              onClick={() => setSelected(null)}
            >
              {zh ? '返回全国' : 'Back'}
            </button>
          </div>
          <svg
            viewBox={`0 0 ${W} 360`}
            className="w-full"
            role="img"
            aria-label={`${selectedCity.city} ${zh ? '全部轨迹' : 'all tracks'}`}
          >
            {trackPaths.map((d, i) => (
              <path
                key={i}
                d={d}
                fill="none"
                stroke="#f97316"
                strokeOpacity="0.45"
                strokeWidth="1.2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            ))}
          </svg>
        </div>
      ) : (
        <div className="relative">
          <div className="absolute top-2 right-2 z-10 flex gap-1">
            {[
              { label: '+', fn: () => zoomBy(0.7) },
              { label: '−', fn: () => zoomBy(1.4) },
              {
                label: zh ? '复位' : 'Reset',
                fn: () => setView({ x: 0, y: 0, w: W, h: H }),
              },
              {
                label: zh ? '全屏' : 'Full',
                fn: () => {
                  if (document.fullscreenElement)
                    void document.exitFullscreen();
                  else void sectionRef.current?.requestFullscreen();
                },
              },
            ].map((b) => (
              <button
                key={b.label}
                onClick={b.fn}
                className="rounded-md border border-[var(--color-border)] bg-[var(--color-card)] px-2 py-1 text-xs"
              >
                {b.label}
              </button>
            ))}
          </div>
          <svg
            viewBox={`${view.x} ${view.y} ${view.w} ${view.h}`}
            className="cursor-grab touch-none active:cursor-grabbing"
            onWheel={(e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              const cx =
                view.x + ((e.clientX - rect.left) / rect.width) * view.w;
              const cy =
                view.y + ((e.clientY - rect.top) / rect.height) * view.h;
              zoomBy(e.deltaY < 0 ? 0.85 : 1.18, cx, cy);
            }}
            onPointerDown={(e) => {
              dragRef.current = { px: e.clientX, py: e.clientY, view };
              e.currentTarget.setPointerCapture(e.pointerId);
            }}
            onPointerMove={(e) => {
              const d = dragRef.current;
              if (!d) return;
              const rect = e.currentTarget.getBoundingClientRect();
              const dx = ((e.clientX - d.px) / rect.width) * d.view.w;
              const dy = ((e.clientY - d.py) / rect.height) * d.view.h;
              setView({
                ...d.view,
                x: Math.min(W - d.view.w, Math.max(0, d.view.x - dx)),
                y: Math.min(H - d.view.h, Math.max(0, d.view.y - dy)),
              });
            }}
            onPointerUp={() => {
              dragRef.current = null;
            }}

            className="w-full"
            role="img"
            aria-label={zh ? '城市足迹连线图' : 'City footprint map'}
          >
            <defs>
              <marker
                id="fp-arrow"
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="5"
                markerHeight="5"
                orient="auto-start-reverse"
              >
                <path d="M0,0 L10,5 L0,10 z" fill="var(--color-accent)" />
              </marker>
            </defs>
            {features.map((f) => (
              <path
                key={f.properties.name}
                d={featureToPath(f, fit)}
                fill="var(--color-bg)"
                stroke="var(--color-border)"
                strokeWidth="0.6"
              />
            ))}
            {cities.slice(1).map((c, i) => {
              const [x1, y1] = projectIn(fit, cities[i].lng, cities[i].lat);
              const [x2, y2] = projectIn(fit, c.lng, c.lat);
              const mx = (x1 + x2) / 2;
              const my = (y1 + y2) / 2 - Math.hypot(x2 - x1, y2 - y1) * 0.18;
              const d = `M${x1},${y1} Q${mx},${my} ${x2},${y2}`;
              return (
                <path
                  key={`leg-${c.city}-${c.first}-${year}`}
                  d={d}
                  fill="none"
                  stroke="#14506e"
                  strokeOpacity="0.8"
                  strokeWidth="1.6"
                  pathLength={1}
                  className="fp-leg"
                  style={{ animationDelay: `${i * 700}ms` }}
                />
              );
            })}
            {cities.map((c, i) => {
              const [x, y] = projectIn(fit, c.lng, c.lat);
              return (
                <g
                  key={`${c.city}-${c.first}-${year}`}
                  className="fp-stop cursor-pointer"
                  style={{ animationDelay: `${i * 700}ms` }}
                  onClick={() => setSelected(i)}
                >
                  <circle
                    cx={x}
                    cy={y}
                    r={11}
                    fill="#14506e"
                    stroke="#fff"
                    strokeWidth="1.5"
                  />
                  <text
                    x={x}
                    y={y + 4}
                    textAnchor="middle"
                    fontSize="11"
                    fontWeight="600"
                    fill="#fff"
                  >
                    {i + 1}
                  </text>
                  <g>
                    <rect
                      x={x + 14}
                      y={y - 11}
                      rx={9}
                      height={20}
                      width={c.city.length * 13 + 58}
                      fill="var(--color-card)"
                      stroke="var(--color-border)"
                    />
                    <text
                      x={x + 22}
                      y={y + 3}
                      fontSize="12"
                      fill="var(--color-text)"
                    >
                      {c.city.replace(/市$/, '')}
                      <tspan fill="var(--color-muted)">
                        {' '}
                        {c.km >= 100 ? Math.round(c.km) : c.km.toFixed(1)} km
                      </tspan>
                    </text>
                  </g>
                </g>
              );
            })}
          </svg>
        </div>
      )}

      <div className="mt-3 flex items-center gap-2 overflow-x-auto pb-1">
        <button
          aria-pressed={selected === null}
          onClick={() => setSelected(null)}
          className={`shrink-0 rounded-lg px-3 py-1.5 text-sm font-medium ${selected === null ? 'bg-[#14506e] text-white' : 'border border-[var(--color-border)]'}`}
        >
          {zh ? '全部' : 'All'} ({cities.length})
        </button>
        {cities.map((c, i) => (
          <button
            key={`${c.city}-${c.first}`}
            aria-pressed={selected === i}
            onClick={() => setSelected(selected === i ? null : i)}
            className={`flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-sm hover:bg-[var(--color-bg)] ${selected === i ? 'bg-[var(--color-bg)] font-medium' : ''}`}
          >
            <span className="flex h-4 w-4 items-center justify-center rounded-full bg-[#14506e] text-[10px] font-semibold text-white">
              {i + 1}
            </span>
            {c.city.replace(/市$/, '')}
            <span className="text-[var(--color-muted)]">
              {c.km >= 100 ? Math.round(c.km) : c.km.toFixed(1)} km
            </span>
          </button>
        ))}
      </div>
    </section>
  );
});
