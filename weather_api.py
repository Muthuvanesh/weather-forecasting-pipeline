from __future__ import annotations

import json
import math
from dataclasses import dataclass
from datetime import datetime, timezone
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

import pandas as pd


OPEN_METEO_URL = "https://api.open-meteo.com/v1/forecast"
MAX_FORECAST_HOURS = 72


@dataclass
class LiveForecast:
    observations: pd.DataFrame
    forecast: pd.DataFrame
    metadata: dict[str, str]
    fetched_at: str


def parse_open_meteo_response(
    payload: dict[str, object],
    horizon_hours: int,
    now: pd.Timestamp | None = None,
) -> LiveForecast:
    if not 1 <= horizon_hours <= MAX_FORECAST_HOURS:
        raise ValueError("Forecast horizon must be between 1 and 72 hours.")
    if payload.get("error"):
        reason = payload.get("reason", "The API rejected the request.")
        raise ValueError(f"Open-Meteo API error: {reason}")

    hourly = payload.get("hourly")
    if not isinstance(hourly, dict):
        raise ValueError("Open-Meteo response is missing hourly forecast data.")

    times = hourly.get("time")
    temperatures = hourly.get("temperature_2m")
    if (
        not isinstance(times, list)
        or not isinstance(temperatures, list)
        or len(times) != len(temperatures)
    ):
        raise ValueError("Open-Meteo returned incomplete hourly forecast data.")

    frame = pd.DataFrame({"timestamp": times, "temperature_c": temperatures})
    frame["timestamp"] = pd.to_datetime(
        frame["timestamp"], utc=True, errors="coerce"
    )
    frame["temperature_c"] = pd.to_numeric(
        frame["temperature_c"], errors="coerce"
    )
    frame = frame.dropna(subset=["timestamp", "temperature_c"])
    frame = frame.loc[frame["temperature_c"].between(-90, 60)]
    frame = frame.drop_duplicates("timestamp", keep="last")
    frame = frame.sort_values("timestamp").set_index("timestamp")
    if frame.empty:
        raise ValueError("Open-Meteo returned no valid temperature values.")

    current_time = now if now is not None else pd.Timestamp.now(tz="UTC")
    current_time = pd.Timestamp(current_time)
    if current_time.tzinfo is None:
        current_time = current_time.tz_localize("UTC")
    else:
        current_time = current_time.tz_convert("UTC")
    current_hour = current_time.floor("h")

    observations = frame.loc[frame.index <= current_hour].copy()
    forecast = frame.loc[frame.index > current_hour].head(horizon_hours).copy()
    if len(observations) < 48:
        raise ValueError(
            "The API returned fewer than 48 recent hourly observations."
        )
    if len(forecast) < horizon_hours:
        raise ValueError(
            f"The API returned {len(forecast)} of {horizon_hours} requested "
            "forecast hours. Try again shortly."
        )

    latitude = payload.get("latitude")
    longitude = payload.get("longitude")
    try:
        location = f"{float(latitude):.4f}, {float(longitude):.4f}"
    except (TypeError, ValueError):
        raise ValueError("Open-Meteo response is missing valid coordinates.") from None

    metadata = {
        "latitude": str(latitude),
        "longitude": str(longitude),
        "timezone": str(payload.get("timezone", "UTC")),
        "location": location,
    }
    return LiveForecast(
        observations=observations,
        forecast=forecast,
        metadata=metadata,
        fetched_at=datetime.now(timezone.utc).isoformat(),
    )


def fetch_open_meteo_forecast(
    latitude: float,
    longitude: float,
    horizon_hours: int,
) -> LiveForecast:
    if not -90 <= latitude <= 90:
        raise ValueError("Latitude must be between -90 and 90.")
    if not -180 <= longitude <= 180:
        raise ValueError("Longitude must be between -180 and 180.")
    if not 1 <= horizon_hours <= MAX_FORECAST_HOURS:
        raise ValueError("Forecast horizon must be between 1 and 72 hours.")

    current_hour = pd.Timestamp.now(tz="UTC").hour
    forecast_days = math.ceil((horizon_hours + current_hour) / 24)
    query = urlencode(
        {
            "latitude": latitude,
            "longitude": longitude,
            "hourly": "temperature_2m",
            "past_days": 7,
            "forecast_days": forecast_days,
            "timezone": "UTC",
            "temperature_unit": "celsius",
        }
    )
    request = Request(
        f"{OPEN_METEO_URL}?{query}",
        headers={"User-Agent": "WeatherForecastingPipeline/1.0"},
    )
    try:
        with urlopen(request, timeout=15) as response:
            payload = json.loads(response.read().decode("utf-8"))
    except HTTPError as error:
        raise ValueError(
            f"Open-Meteo API returned HTTP {error.code}."
        ) from error
    except (URLError, TimeoutError, OSError) as error:
        raise ValueError(
            "Could not reach the Open-Meteo API. Check the internet connection "
            "and try again."
        ) from error
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ValueError("Open-Meteo returned an invalid response.") from error

    if not isinstance(payload, dict):
        raise ValueError("Open-Meteo returned an invalid response.")
    return parse_open_meteo_response(payload, horizon_hours)
