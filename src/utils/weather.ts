// Weather recorded at each activity's start, backfilled from Open-Meteo
// by run_page/weather_sync.py and keyed by run_id.
import weatherData from '@/static/weather.json';

export interface ActivityWeather {
  weather_code: number;
  description: string;
  temperature: number;
  apparent_temperature: number;
  wind_speed: number;
  wind_direction: number;
  wind_direction_text: string;
  humidity: number;
  source?: 'track' | 'city' | 'nearest';
}

const weatherByRunId = weatherData as Record<string, ActivityWeather>;

export function weatherForRun(runId: number): ActivityWeather | undefined {
  return weatherByRunId[String(runId)];
}

export function weatherIcon(code: number): string {
  if (code === 0) return '☀️';
  if (code === 1 || code === 2) return '⛅';
  if (code === 3) return '☁️';
  if (code === 45 || code === 48) return '🌫️';
  if (code >= 51 && code <= 57) return '🌦️';
  if (code >= 61 && code <= 67) return '🌧️';
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return '❄️';
  if (code >= 80 && code <= 82) return '🌧️';
  if (code >= 95) return '⛈️';
  return '🌡️';
}
