# End-to-End Automated Data Pipeline & Forecasting App

A dependency-free JavaScript dashboard for live Open-Meteo forecasts and hourly temperature data pipelines. The browser app validates and cleans CSV data, fills short gaps, forecasts temperature with a trend-plus-hourly-seasonality baseline, and stores run history in browser storage.

## Features

- Fetch live hourly observations and forecasts from Open-Meteo without an API key.
- Search for a city or town by name with Open-Meteo geocoding, or enter latitude/longitude manually, and refresh live data on demand.
- Save, rename, and switch between favorite locations in the browser without searching again.
- Review hourly weather conditions, precipitation probability, wind speed, and relative humidity alongside temperature, with persistent `°C`/`°F` and `km/h`/`mph` unit preferences.
- Highlight unusually hot/cold periods and likely heavy rain based on forecast thresholds.
- Validate timestamps and temperatures, remove duplicates, and interpolate gaps of up to three consecutive hours.
- Compare the live Open-Meteo forecast side by side with the local statistical model and explain differences, plus review a 24-hour holdout backtest.
- Install as a Progressive Web App (PWA) and view cached forecasts offline via the service worker and browser storage.
- Inspect accessible keyboard-navigable charts, screen-reader summaries, and day-by-day outlooks.
- Review data-quality metrics and pipeline-run history.
- Export live, model, and comparison forecasts as CSV.

The local model is a statistical baseline for demonstration and decision support. Live API forecasts are provided by [Open-Meteo](https://open-meteo.com/) and can change as new weather data becomes available. The bundled CSV is a static sample for offline data processing.

## Run locally

From the app folder in PowerShell:

```powershell
python -m http.server 8504 --bind 127.0.0.1 --directory web
```

Open [http://127.0.0.1:8504](http://127.0.0.1:8504). Python is used only to serve the static files; the dashboard, data processing, and forecast logic run in JavaScript in your browser. Node.js, npm, and package installation are not required.

The browser stores run history in IndexedDB and favorite locations, unit preferences, and cached live forecasts in local storage. All browser storage is local to your browser profile and is not synchronized across devices. On first launch, the dashboard imports the available historical run summaries from `web/history-seed.json`.

## JavaScript tests

Run the unit tests with Node.js (v18+):

```powershell
node tests/weather-core.test.mjs
```

Or serve the repository root and open `/tests/test-runner.html` in a browser to run the same suite directly in Chromium/browser JS.

## CSV format

Open-Meteo downloads with a metadata header are supported, as are CSVs with `time`/`timestamp` and `temperature_2m`/`temperature_c` columns. Timestamps are treated as UTC. At least 48 complete hourly observations are required, and gaps longer than three hours are rejected rather than silently compressed.

The dashboard displays times in your browser's local timezone; timestamps saved to CSV remain UTC. Charts include labeled axes, a legend, point tooltips with exact hourly values, a forecast-start marker, labeled low/high points, and summaries of when the minimum and maximum are expected. Use the chart controls or mouse wheel to zoom, and expand the hourly details below a chart to inspect its values.

## Legacy Python implementation

The original Streamlit implementation remains in `app.py` with its processing modules and tests, but it is not required to run the JavaScript dashboard.

Run its tests from the app folder with:

```powershell
python -m pytest tests -q
```
