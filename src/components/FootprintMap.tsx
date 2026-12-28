import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import mapboxgl from 'mapbox-gl';
import 'mapbox-gl/dist/mapbox-gl.css';
import * as polyline from '@mapbox/polyline';
import type { Activity } from '../types';
import { useLocale } from '../hooks/useLocale';
import { useTracksMerged } from '../hooks/useActivities';
import { useTheme } from '../hooks/useTheme';
import cityCenters from '../static/city-centers.json';
import {
  MAPBOX_TOKEN,
  MAP_TILE_ACCESS_TOKEN,
  MAP_TILE_STYLE_DARK,
  MAP_TILE_STYLE_LIGHT,
  MAP_TILE_VENDOR,
} from '../themes/classic/utils/const';
import { getMapStyle } from '../themes/classic/utils/geoUtils';
import { projectTour } from './footprintTourLayout';
import styles from './FootprintTour.module.css';

// City is the smallest unit: districts/counties merge into their city.
// Classification is by actual GPS coordinates only — the activity name /
// location label never decides the city (Garmin once labelled a Beijing
// run as 广州, which put a 广州 circle on Beijing). The track centroid is
// matched to the nearest prefecture-level city centre; validated against
// point-in-polygon city boundaries for all 1151 tracked activities
// (1151/1151 agree, 2026-12-28 full scan). Activities without a track
// return null and fall back to neighbour inheritance in the caller.
const CENTERS = cityCenters.cities as [string, number, number][];

export function cityForCoordinates(lat: number, lng: number): string {
  const cosLat = Math.cos((lat * Math.PI) / 180);
  let best = CENTERS[0][0];
  let bestDist = Infinity;
  for (const [name, clng, clat] of CENTERS) {
    const dx = (lng - clng) * cosLat;
    const dy = lat - clat;
    const d = dx * dx + dy * dy;
    if (d < bestDist) {
      bestDist = d;
      best = name;
    }
  }
  return best;
}

export function cityForActivity(a: Activity): string | null {
  const c = centroid(a);
  if (!c) return null;
  return cityForCoordinates(c[0], c[1]);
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
  activities: liteActivities,
}: {
  activities: Activity[];
}) {
  const { locale } = useLocale();
  const { dark } = useTheme();
  const zh = locale === 'zh';
  const [year, setYear] = useState<string>(String(new Date().getFullYear()));
  // Only fetch the selected year's tracks file ('all' loads every year).
  const trackYears = useMemo(
    () => (year === 'all' ? undefined : [year]),
    [year]
  );
  const activities = useTracksMerged(liteActivities, trackYears);
  const [selected, setSelected] = useState<number | null>(null);
  const [selectedMerged, setSelectedMerged] = useState<string | null>(null);
  const [currentSeg, setCurrentSeg] = useState(-1);
  const [hovered, setHovered] = useState<number | null>(null);
  const dockRef = useRef<HTMLDivElement>(null);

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

  const merged = useMemo<CityStat[]>(() => {
    const map = new Map<string, CityStat>();
    for (const seg of cities) {
      const m = map.get(seg.city);
      if (!m) {
        map.set(seg.city, { ...seg, activities: [...seg.activities] });
      } else {
        m.lat = (m.lat * m.count + seg.lat * seg.count) / (m.count + seg.count);
        m.lng = (m.lng * m.count + seg.lng * seg.count) / (m.count + seg.count);
        m.count += seg.count;
        m.km += seg.km;
        m.last = seg.last;
        m.activities.push(...seg.activities);
      }
    }
    return [...map.values()];
  }, [cities]);
  const selectedCity =
    selectedMerged !== null
      ? (merged.find((c) => c.city === selectedMerged) ?? null)
      : selected === null
        ? null
        : (cities[selected] ?? null);
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<mapboxgl.Map | null>(null);
  // Segments array whose tour already finished: returning from a city
  // view restores the completed route directly, no replay.
  const finishedForRef = useRef<CityStat[] | null>(null);
  const overviewZoomRef = useRef<number | null>(null);
  const selectedRef = useRef(false);
  selectedRef.current = selectedCity !== null;
  const [mapReady, setMapReady] = useState(0);
  // Tour overlay frame, ported from upstream CityTour: the map stays on
  // a static overview camera that fits every stop; the arcs, numbered
  // stops and pill labels are an SVG/HTML overlay projected from the
  // map, animated by CSS. No camera follow — the overview padding
  // guarantees every target city is inside the window.
  const [frame, setFrame] = useState<{
    cities: CityStat[];
    points: ReturnType<typeof projectTour>;
    play: boolean;
  } | null>(null);

  // Same-city revisits merge into one circle: each segment still
  // arrives in sequence (segment order lives in the dock strip), but
  // the circle shows the cumulative activity count for that city, its
  // radius grows with sqrt(count) (area ∝ count, clamped so Beijing's
  // 1000+ runs don't cover the map), and the pill label shows the
  // cumulative kilometres. Nearby cities never merge.
  const tourCities = useMemo(() => {
    const cum = new Map<string, { count: number; km: number }>();
    const fmt = (km: number) =>
      km >= 100 ? Math.round(km).toLocaleString('en-US') : km.toFixed(1);
    return cities.map((c) => {
      const prev = cum.get(c.city) ?? { count: 0, km: 0 };
      const count = prev.count + c.count;
      const km = prev.km + c.km;
      cum.set(c.city, { count, km });
      const radius = Math.min(26, Math.max(10, 6 + 0.65 * Math.sqrt(count)));
      return {
        city: c.city.replace(/市$/, ''),
        distance: fmt(km),
        segmentDistance: fmt(c.km),
        count,
        diameter: radius * 2,
        radius,
        fontSize: count >= 1000 ? 12 : count >= 100 ? 11 : 13,
      };
    });
  }, [cities]);

  // Create the real tile map once; style follows the app theme.
  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;
    const style = getMapStyle(
      MAP_TILE_VENDOR,
      dark ? MAP_TILE_STYLE_DARK : MAP_TILE_STYLE_LIGHT,
      MAP_TILE_ACCESS_TOKEN
    );
    mapboxgl.accessToken = MAPBOX_TOKEN;
    const map = new mapboxgl.Map({
      container: containerRef.current,
      style,
      center: [104, 35],
      zoom: 3,
      attributionControl: false,
    });
    map.addControl(new mapboxgl.AttributionControl({ compact: true }));
    map.addControl(new mapboxgl.NavigationControl(), 'top-right');
    map.addControl(new mapboxgl.FullscreenControl(), 'top-right');
    mapRef.current = map;
    map.on('load', () => setMapReady((n) => n + 1));
    // Manually zooming back out to the overview panorama exits the city
    // track view, so the route lines come back instead of staying gone.
    map.on('zoomend', () => {
      const oz = overviewZoomRef.current;
      if (selectedRef.current && oz !== null && map.getZoom() <= oz + 0.75) {
        setSelected(null);
        setSelectedMerged(null);
      }
    });
    return () => {
      map.remove();
      mapRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Theme change: swap basemap style, then re-run the draw effect.
  const darkRef = useRef(dark);
  useEffect(() => {
    const map = mapRef.current;
    if (!map || darkRef.current === dark) return;
    darkRef.current = dark;
    map.setStyle(
      getMapStyle(
        MAP_TILE_VENDOR,
        dark ? MAP_TILE_STYLE_DARK : MAP_TILE_STYLE_LIGHT,
        MAP_TILE_ACCESS_TOKEN
      )
    );
    map.once('style.load', () => setMapReady((n) => n + 1));
  }, [dark]);

  // Selected city: draw its tracks as map layers and fit to them.
  // Overview: run the upstream tour overlay on a static camera.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (selectedCity && !map.isStyleLoaded()) {
      const onStyle = () => setMapReady((n) => n + 1);
      map.once('style.load', onStyle);
      return () => {
        map.off('style.load', onStyle);
      };
    }
    const LAYERS = ['fp-label', 'fp-count', 'fp-circles', 'fp-tracks'];
    for (const id of LAYERS) {
      if (map.getLayer(id)) map.removeLayer(id);
    }
    for (const id of ['fp-anim', 'fp-tracks']) {
      if (map.getSource(id)) map.removeSource(id);
    }
    if (!cities.length) {
      setFrame(null);
      return;
    }
    const reduced = window.matchMedia(
      '(prefers-reduced-motion: reduce)'
    ).matches;
    const accent = dark ? '#7fb3d5' : '#14506e';

    if (selectedCity) {
      setFrame(null);
      finishedForRef.current = cities;
      const ob = new mapboxgl.LngLatBounds();
      merged.forEach((c) => ob.extend([c.lng, c.lat]));
      if (!ob.isEmpty()) {
        const cam = map.cameraForBounds(ob, {
          padding: { top: 60, bottom: 60, left: 50, right: 130 },
          maxZoom: 10,
        });
        if (cam?.zoom != null) overviewZoomRef.current = cam.zoom;
      }
      const lines: [number, number][][] = [];
      const bounds = new mapboxgl.LngLatBounds();
      for (const a of selectedCity.activities) {
        if (!a.summary_polyline) continue;
        try {
          const coords = polyline.decode(a.summary_polyline);
          const step = Math.max(1, Math.ceil(coords.length / 300));
          const line: [number, number][] = [];
          coords.forEach(([lat, lng], i) => {
            bounds.extend([lng, lat]);
            if (i % step === 0 || i === coords.length - 1) {
              line.push([lng, lat]);
            }
          });
          if (line.length > 1) lines.push(line);
        } catch {
          /* skip */
        }
      }
      map.addSource('fp-tracks', {
        type: 'geojson',
        data: {
          type: 'Feature',
          properties: {},
          geometry: { type: 'MultiLineString', coordinates: lines },
        },
      });
      map.addLayer({
        id: 'fp-tracks',
        type: 'line',
        source: 'fp-tracks',
        paint: {
          'line-color': accent,
          'line-opacity': 0.55,
          'line-width': 1.8,
        },
        layout: { 'line-cap': 'round', 'line-join': 'round' },
      });
      const radiusFor = (count: number) =>
        Math.min(19, Math.max(10, 9.5 + Math.sqrt(count) * 0.6));
      map.addSource('fp-anim', {
        type: 'geojson',
        data: {
          type: 'FeatureCollection',
          features: merged.map((c) => ({
            type: 'Feature' as const,
            properties: {
              city: c.city,
              count: c.count,
              radius: radiusFor(c.count),
              label: `${c.city.replace(/市$/, '')} ${c.km >= 100 ? Math.round(c.km) : c.km.toFixed(1)} km`,
            },
            geometry: {
              type: 'Point' as const,
              coordinates: [c.lng, c.lat],
            },
          })),
        },
      });
      map.addLayer({
        id: 'fp-circles',
        type: 'circle',
        source: 'fp-anim',
        paint: {
          'circle-radius': ['get', 'radius'],
          'circle-color': accent,
          'circle-opacity': 0.95,
          'circle-stroke-color': '#ffffff',
          'circle-stroke-width': 1.6,
        },
      });
      map.addLayer({
        id: 'fp-count',
        type: 'symbol',
        source: 'fp-anim',
        layout: {
          'text-field': ['to-string', ['get', 'count']],
          'text-font': ['Open Sans Bold'],
          'text-size': 11,
          'text-allow-overlap': true,
          'text-ignore-placement': true,
        },
        paint: { 'text-color': '#ffffff' },
      });
      map.addLayer({
        id: 'fp-label',
        type: 'symbol',
        source: 'fp-anim',
        layout: {
          'text-field': ['get', 'label'],
          'text-font': ['Noto Sans CJK JP Regular'],
          'text-size': 11.5,
          'text-anchor': 'left',
          'text-offset': [1.35, 0],
          'text-allow-overlap': true,
          'text-ignore-placement': true,
        },
        paint: {
          'text-color': dark ? '#e8e8e8' : '#17384d',
          'text-halo-color': dark
            ? 'rgba(0,0,0,0.7)'
            : 'rgba(255,255,255,0.85)',
          'text-halo-width': 1.2,
        },
      });
      const onCityClick = (e: mapboxgl.MapMouseEvent) => {
        const feats = map.queryRenderedFeatures(e.point, {
          layers: ['fp-circles', 'fp-count', 'fp-label'].filter((id) =>
            map.getLayer(id)
          ),
        });
        const city = feats[0]?.properties?.city as string | undefined;
        if (city) {
          setSelected(null);
          setSelectedMerged(city);
        }
      };
      map.on('click', onCityClick);
      if (!bounds.isEmpty()) {
        map.resize();
        const padding = { top: 48, bottom: 48, left: 48, right: 64 };
        const cam = map.cameraForBounds(bounds, { padding, maxZoom: 14 });
        if (cam?.zoom != null) {
          map.easeTo({
            center: bounds.getCenter(),
            zoom: cam.zoom,
            padding: { top: 0, bottom: 0, left: 0, right: 0 },
            duration: reduced ? 0 : 800,
          });
        } else {
          map.fitBounds(bounds, { padding, duration: reduced ? 0 : 800 });
        }
      }
      return () => {
        map.off('click', onCityClick);
      };
    }

    // Overview tour, upstream CityTour behaviour: ease/fly once to the
    // overview camera that fits every stop with padding, then the map
    // stays still while CSS animates the overlay. User drag/zoom/wheel
    // interrupts playback and shows everything at once.
    // Anchor every segment at its merged city centre so revisit stops
    // coincide on the real city coordinate (segment centroids differ
    // slightly and would scatter the badges).
    const centre = new Map(merged.map((c) => [c.city, c]));
    const stops = cities.map((c) => {
      const m = centre.get(c.city) ?? c;
      return { center: [m.lng, m.lat] as [number, number] };
    });
    const tour = { stops, isTotal: year === 'all' };
    const bounds = new mapboxgl.LngLatBounds();
    stops.forEach((s) => bounds.extend(s.center));
    const compact = map.getContainer().clientWidth < 540;
    const target = map.cameraForBounds(bounds, {
      padding: compact
        ? { left: 40, right: 60, top: 78, bottom: 86 }
        : { left: 75, right: 90, top: 95, bottom: 106 },
      maxZoom: 10.5,
    });
    if (target?.zoom == null) return;
    overviewZoomRef.current = target.zoom;
    let play =
      !reduced && finishedForRef.current !== cities && cities.length > 1;
    if (!play) finishedForRef.current = cities;
    let raf = 0;
    const project = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        setFrame({ cities, points: projectTour(map, tour, tourCities), play });
      });
    };
    const interrupt = (e: { originalEvent?: unknown }) => {
      if (!e.originalEvent && e !== RESIZE) return;
      if (!play) {
        project();
        return;
      }
      play = false;
      finishedForRef.current = cities;
      setCurrentSeg(cities.length - 1);
      project();
    };
    const RESIZE = { originalEvent: true };
    const onResize = () => interrupt(RESIZE);
    const ready = () => {
      map.off('moveend', ready);
      raf = requestAnimationFrame(() => {
        raf = 0;
        setFrame({ cities, points: projectTour(map, tour, tourCities), play });
        map.on('move', project);
        map.on('dragstart', interrupt as never);
        map.on('zoomstart', interrupt as never);
        map.on('wheel', interrupt as never);
        map.on('dblclick', interrupt as never);
        map.on('resize', onResize);
      });
    };
    map.stop();
    map.on('moveend', ready);
    const zoomDiff = Math.abs(map.getZoom() - target.zoom);
    const camera = { ...target, bearing: 0, pitch: 0 };
    const sameCamera =
      target.center &&
      zoomDiff < 0.001 &&
      map.project(target.center).dist(map.project(map.getCenter())) < 1;
    if (reduced || sameCamera) map.jumpTo(camera);
    else if (zoomDiff > 2) map.flyTo({ ...camera, duration: 960 });
    else map.easeTo({ ...camera, duration: 580 });
    // jumpTo may not emit moveend when already there.
    if (sameCamera) ready();
    return () => {
      cancelAnimationFrame(raf);
      map.off('moveend', ready);
      map.off('move', project);
      map.off('dragstart', interrupt as never);
      map.off('zoomstart', interrupt as never);
      map.off('wheel', interrupt as never);
      map.off('dblclick', interrupt as never);
      map.off('resize', onResize);
      map.stop();
    };
  }, [cities, merged, selectedCity, mapReady, dark, tourCities, year]);

  const highlight = (i: number) => {
    setCurrentSeg(i);
    const strip = dockRef.current;
    const item = strip?.children[i] as HTMLElement | undefined;
    if (
      strip &&
      item &&
      (item.offsetLeft < strip.scrollLeft ||
        item.offsetLeft + item.offsetWidth >
          strip.scrollLeft + strip.clientWidth)
    ) {
      strip.scrollTo({
        left: item.offsetLeft - (strip.clientWidth - item.offsetWidth) / 2,
        behavior: 'smooth',
      });
    }
  };

  const selectStop = (i: number) => {
    const strip = dockRef.current;
    const item = strip?.children[i] as HTMLElement | undefined;
    if (strip && item)
      strip.scrollLeft =
        item.offsetLeft - (strip.clientWidth - item.offsetWidth) / 2;
    setHovered(null);
    setSelectedMerged(null);
    setSelected(i);
  };

  // Nested dashes taper the moving highlight along the curve (upstream).
  const tailLengths = [0.145, 0.108, 0.076, 0.049, 0.027];
  const showFrame = !selectedCity && frame?.cities === cities ? frame : null;
  // One pill position per city: revisit layers stack exactly on the
  // previous layer (later, wider pill covers the earlier one), so the
  // label updates in place instead of scattering duplicate pills.
  const cityLabels = new Map<
    string,
    { x: number; y: number; leader: boolean }
  >();
  showFrame?.points.forEach((p, i) => {
    if (p.label) cityLabels.set(cities[i].city, p.label);
  });

  return (
    <section
      aria-label={zh ? '足迹地图' : 'Footprint map'}
      className="rounded-xl border border-[var(--color-border)] bg-[var(--color-card)] p-5"
    >
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-base font-semibold">
          {zh ? '足迹地图' : 'Footprint Map'}
          <span className="ml-2 text-xs font-normal text-[var(--color-muted)]">
            {cities.length} {zh ? '段' : 'stays'} ·{' '}
            {cities.reduce((s, c) => s + c.km, 0).toFixed(0)} km
          </span>
        </h2>
        <div className="flex items-center gap-2">
          {selectedCity && (
            <button
              className="rounded-lg border border-[var(--color-border)] px-3 py-1 text-sm"
              onClick={() => {
                setSelected(null);
                setSelectedMerged(null);
              }}
            >
              {zh ? '返回全国' : 'Back'}
            </button>
          )}
          <label className="text-xs text-[var(--color-muted)]">
            {zh ? '年份' : 'Year'}
            <select
              aria-label={zh ? '足迹年份' : 'Footprint year'}
              className="ml-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-card)] px-2 py-1 text-sm text-[var(--color-text)]"
              value={year}
              onChange={(e) => {
                setYear(e.target.value);
                setSelected(null);
                setSelectedMerged(null);
                setCurrentSeg(-1);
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
      </div>
      {selectedCity && (
        <p className="mb-2 text-sm font-medium">
          {selectedCity.city} · {selectedCity.count}
          {zh ? '次' : ' runs'} · {selectedCity.km.toFixed(0)} km
        </p>
      )}
      <div className="relative w-full overflow-hidden rounded-lg">
        <div
          ref={containerRef}
          className="w-full"
          style={{ height: 480 }}
          role="img"
          aria-label={zh ? '城市足迹地图' : 'City footprint map'}
        />
        {showFrame && (
          <div
            className={styles.tour}
            data-play={showFrame.play}
            data-dense={cities.length > 10}
            style={
              dark ? ({ '--accent': '#7fb3d5' } as CSSProperties) : undefined
            }
            onPointerDown={(e) => e.stopPropagation()}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
          >
            <svg
              className={styles.paths}
              width="100%"
              height="100%"
              aria-hidden="true"
            >
              {showFrame.points.map(
                ({ leg }, i) =>
                  leg && (
                    <g
                      key={`${cities[i].city}-${cities[i].first}`}
                      style={
                        {
                          '--start': `${leg.departure}ms`,
                          '--duration': `${leg.duration}ms`,
                        } as CSSProperties
                      }
                    >
                      <path
                        className={styles.track}
                        pathLength="1"
                        d={leg.path}
                      />
                      <path
                        className={styles.line}
                        pathLength="1"
                        d={leg.path}
                      />
                      {showFrame.play && (
                        <g className={styles.comet}>
                          {tailLengths.map((length) => (
                            <path
                              key={length}
                              className={styles.tail}
                              style={
                                {
                                  '--from': length,
                                  '--to': length - 1,
                                } as CSSProperties
                              }
                              pathLength="1"
                              d={leg.path}
                            />
                          ))}
                          <path
                            className={styles.head}
                            pathLength="1"
                            d={leg.path}
                          />
                        </g>
                      )}
                    </g>
                  )
              )}
            </svg>
            {showFrame.points.map(({ x, y, arrival }, i) => {
              const label = cityLabels.get(cities[i].city);
              const t = tourCities[i];
              return (
                <button
                  key={`${cities[i].city}-${cities[i].first}`}
                  type="button"
                  aria-label={`${i + 1} · ${t.city} · ${t.distance} km · ${t.count}${zh ? '次' : ' runs'}`}
                  onMouseEnter={() => setHovered(i)}
                  onMouseLeave={() => setHovered(null)}
                  onFocus={() => setHovered(i)}
                  onBlur={() => setHovered(null)}
                  onClick={() => selectStop(i)}
                  className={styles.stop}
                  style={
                    {
                      left: x,
                      top: y,
                      zIndex: i + 1,
                      width: Math.max(34, t.diameter),
                      height: Math.max(34, t.diameter),
                      '--arrival': `${arrival}ms`,
                      '--circle-size': `${t.diameter}px`,
                    } as CSSProperties
                  }
                  data-highlight={
                    hovered === i || (hovered === null && currentSeg === i)
                  }
                  data-muted={hovered !== null && hovered !== i}
                  onAnimationStart={(e) => {
                    if (e.target === e.currentTarget) highlight(i);
                  }}
                >
                  {label?.leader && (
                    <span
                      className={styles.leader}
                      style={{
                        width: Math.hypot(label.x, label.y),
                        transform: `rotate(${Math.atan2(label.y, label.x)}rad)`,
                      }}
                    />
                  )}
                  <span
                    className={styles.number}
                    style={{
                      width: t.diameter,
                      height: t.diameter,
                      fontSize: t.fontSize,
                    }}
                  >
                    {t.count}
                  </span>
                  {(label || hovered === i || currentSeg === i) && (
                    <span
                      className={styles.label}
                      style={
                        label
                          ? {
                              left: `calc(50% + ${label.x}px)`,
                              top: `calc(50% + ${label.y}px)`,
                            }
                          : { top: -16, pointerEvents: 'none' }
                      }
                    >
                      {t.city}
                      <span className={styles.distance}>{t.distance} km</span>
                    </span>
                  )}
                </button>
              );
            })}
            {cities.length > 1 && (
              <div className={styles.dock}>
                {showFrame.play && (
                  <span
                    className={styles.progress}
                    style={{
                      animationDuration: `${showFrame.points[showFrame.points.length - 1].arrival + 680}ms`,
                    }}
                    onAnimationEnd={() => {
                      finishedForRef.current = cities;
                      setCurrentSeg(-1);
                      if (hovered === null)
                        dockRef.current?.scrollTo({
                          left: 0,
                          behavior: 'smooth',
                        });
                    }}
                  />
                )}
                <button
                  type="button"
                  className={styles.all}
                  aria-pressed={selected === null}
                  onClick={() => {
                    setHovered(null);
                    setSelected(null);
                    setSelectedMerged(null);
                  }}
                >
                  {zh ? '全部' : 'All'} ({cities.length})
                </button>
                <div className={styles.strip} ref={dockRef}>
                  {tourCities.map(({ city, segmentDistance }, i) => (
                    <button
                      type="button"
                      key={`${cities[i].city}-${cities[i].first}`}
                      aria-pressed={selected === i}
                      data-highlight={hovered === i || currentSeg === i}
                      className={styles.item}
                      onMouseEnter={() => setHovered(i)}
                      onMouseLeave={() => setHovered(null)}
                      onClick={() => selectStop(i)}
                    >
                      <span className={styles.index}>{i + 1}</span>
                      <span className={styles.details}>
                        {city}{' '}
                        <span className={styles.km}>{segmentDistance} km</span>
                        {year === 'all' && (
                          <time dateTime={cities[i].first}>
                            {cities[i].first}
                          </time>
                        )}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
});
