export interface Activity {
  run_id: number;
  name: string;
  distance: number; // meters
  moving_time: string; // "H:MM:SS"
  type: 'Run' | string;
  subtype?: string;
  start_date: string;
  start_date_local: string;
  location_country: string | null;
  summary_polyline: string | null;
  // Present in activities-lite.json: true when a substantial GPS track
  // exists in a tracks-YYYY.json (polyline itself is lazy-loaded on demand).
  has_track?: boolean;
  average_heartrate: number | null;
  average_speed: number; // m/s
  elevation_gain: number | null;
  workout_name?: string;
  source: string;
  streak: number;
}

export type SportFilter = 'all' | 'Run';
