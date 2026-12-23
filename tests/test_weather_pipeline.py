import json
from unittest.mock import MagicMock, patch
from urllib.parse import parse_qs, urlparse
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

try:
    from weather_forecast_app.forecasting import (
        backtest_temperature,
        forecast_temperature,
    )
    from weather_forecast_app.pipeline import (
        clean_observations,
        load_latest_observations,
        run_pipeline,
    )
    from weather_forecast_app import weather_api
    from weather_forecast_app.weather_api import (
        fetch_open_meteo_forecast,
        parse_open_meteo_response,
    )
    from weather_forecast_app.weather_charts import build_temperature_chart
except ModuleNotFoundError as error:
    if error.name != "weather_forecast_app":
        raise
    from forecasting import backtest_temperature, forecast_temperature
    from pipeline import clean_observations, load_latest_observations, run_pipeline
    import weather_api
    from weather_api import fetch_open_meteo_forecast, parse_open_meteo_response
    from weather_charts import build_temperature_chart


APP_DIR = Path(__file__).resolve().parents[1]
SAMPLE_PATH = APP_DIR / "data" / "open-meteo-52.51N13.42E38m.csv"


def _api_payload(now: pd.Timestamp) -> dict[str, object]:
    current_hour = now.floor("h")
    start = current_hour.floor("D") - pd.Timedelta(days=7)
    end = current_hour + pd.Timedelta(hours=72)
    timestamps = pd.date_range(start, end, freq="h")
    return {
        "latitude": 52.512604,
        "longitude": 13.419517,
        "timezone": "GMT",
        "hourly": {
            "time": timestamps.strftime("%Y-%m-%dT%H:%M").tolist(),
            "temperature_2m": [float(hour % 24) for hour in range(len(timestamps))],
        },
    }


def test_sample_pipeline_saves_clean_observations(tmp_path):
    result = run_pipeline(
        SAMPLE_PATH.read_text(encoding="utf-8-sig"),
        tmp_path / "weather.db",
        "sample.csv",
    )

    assert len(result.observations) == 168
    assert result.metrics["rows_received"] == 168
    assert result.metrics["invalid_rows"] == 0
    assert result.location == "52.5126, 13.4195"
    stored = load_latest_observations(tmp_path / "weather.db")
    assert stored is not None
    assert stored[0].equals(result.observations)


def test_cleaning_deduplicates_and_fills_short_hourly_gaps():
    observations = pd.DataFrame(
        {
            "timestamp": pd.to_datetime(
                (
                    "2026-01-01T00:00Z",
                    "2026-01-01T00:00Z",
                    "2026-01-01T02:00Z",
                ),
                utc=True,
            ),
            "temperature_c": (2.0, 3.0, 5.0),
        }
    )
    observations = pd.concat(
        [
            observations,
            pd.DataFrame(
                {
                    "timestamp": pd.to_datetime(
                        ["2026-01-01T03:00Z"], utc=True
                    ),
                    "temperature_c": [6.0],
                }
            ),
        ],
        ignore_index=True,
    )
    observations = pd.concat(
        [
            observations,
            pd.DataFrame(
                {
                    "timestamp": pd.date_range(
                        "2026-01-01T04:00Z", periods=48, freq="h"
                    ),
                    "temperature_c": range(7, 55),
                }
            ),
        ],
        ignore_index=True,
    )

    cleaned, metrics = clean_observations(observations)
    assert cleaned.index.is_monotonic_increasing
    assert cleaned.index.is_unique
    assert metrics["duplicate_rows"] == 1
    assert metrics["filled_missing_rows"] == 1
    assert cleaned.loc[pd.Timestamp("2026-01-01T01:00Z"), "temperature_c"] == 4.0


def test_cleaning_rejects_long_gaps_instead_of_compressing_time():
    index = pd.date_range("2026-01-01", periods=96, freq="h", tz="UTC")
    observations = pd.DataFrame(
        {"timestamp": index, "temperature_c": np.arange(96, dtype=float)}
    ).drop(index=range(10, 15))

    with pytest.raises(ValueError, match="hourly gaps remain"):
        clean_observations(observations)


def test_forecast_and_backtest_return_finite_scores():
    index = pd.date_range("2026-01-01", periods=96, freq="h", tz="UTC")
    values = [8 + 0.02 * hour + 0.1 * (hour % 24) for hour in range(96)]
    observations = pd.Series(values, index=index)

    forecast = forecast_temperature(observations, 24)
    scores = backtest_temperature(observations)

    assert len(forecast) == 24
    assert forecast["timestamp"].iloc[0] == observations.index[-1] + pd.Timedelta(hours=1)
    assert all(np.isfinite(value) for value in scores.values())


def test_sample_backtest_improves_on_seasonal_naive_baseline(tmp_path):
    result = run_pipeline(
        SAMPLE_PATH.read_text(encoding="utf-8-sig"),
        tmp_path / "weather.db",
        "sample.csv",
    )
    scores = backtest_temperature(result.observations["temperature_c"])

    assert scores["mae"] < scores["seasonal_naive_mae"]


def test_open_meteo_response_separates_recent_hours_from_requested_forecast():
    now = pd.Timestamp("2026-01-08T12:30:00Z")
    result = parse_open_meteo_response(_api_payload(now), 24, now=now)

    assert len(result.observations) > 48
    assert len(result.forecast) == 24
    assert result.observations.index[-1] == pd.Timestamp("2026-01-08T12:00Z")
    assert result.forecast.index[0] == pd.Timestamp("2026-01-08T13:00Z")
    assert result.metadata["location"] == "52.5126, 13.4195"


def test_open_meteo_response_rejects_mismatched_hourly_arrays():
    payload = _api_payload(pd.Timestamp("2026-01-08T12:30:00Z"))
    hourly = payload["hourly"]
    assert isinstance(hourly, dict)
    hourly["temperature_2m"] = []

    with pytest.raises(ValueError, match="incomplete hourly"):
        parse_open_meteo_response(payload, 24)


def test_fetch_open_meteo_forecast_builds_request_and_parses_api_data():
    now = pd.Timestamp.now(tz="UTC")
    payload = _api_payload(now)
    mocked_response = MagicMock()
    mocked_response.__enter__.return_value.read.return_value = (
        json.dumps(payload).encode("utf-8")
    )
    with patch.object(weather_api, "urlopen", return_value=mocked_response) as opener:
        result = fetch_open_meteo_forecast(52.5126, 13.4195, 12)

    request = opener.call_args.args[0]
    query = parse_qs(urlparse(request.full_url).query)
    assert query["hourly"] == ["temperature_2m"]
    assert query["past_days"] == ["7"]
    assert len(result.forecast) == 12


def test_temperature_chart_has_detailed_axes_tooltips_and_forecast_marker():
    history_index = pd.date_range("2026-01-01", periods=3, freq="h", tz="UTC")
    forecast_index = pd.date_range(
        history_index[-1] + pd.Timedelta(hours=1),
        periods=2,
        freq="h",
    )
    chart = build_temperature_chart(
        pd.Series([2.0, 3.0, 4.0], index=history_index),
        pd.Series([5.0, 6.0], index=forecast_index),
        "Observed",
        "Forecast",
    )

    specification = chart.to_dict()
    line_encoding = specification["layer"][0]["encoding"]
    assert line_encoding["x"]["title"] == "Date and time (browser local)"
    assert line_encoding["y"]["title"] == "Temperature (°C)"
    assert [item["field"] for item in line_encoding["tooltip"]] == [
        "timestamp",
        "series",
        "temperature_c",
    ]
    assert len(specification["layer"]) == 4
    assert specification["layer"][2]["mark"]["shape"] == "diamond"
    assert specification["layer"][3]["encoding"]["text"]["field"] == "label"
    assert specification["params"][0]["select"]["encodings"] == ["x"]
    extrema_labels = {
        row["label"]
        for rows in specification["datasets"].values()
        for row in rows
        if "label" in row
    }
    assert extrema_labels == {"Low 5.0 °C", "High 6.0 °C"}


def test_temperature_chart_combines_low_and_high_when_forecast_is_flat():
    history_index = pd.date_range("2026-01-01", periods=2, freq="h", tz="UTC")
    forecast_index = pd.date_range(
        history_index[-1] + pd.Timedelta(hours=1),
        periods=2,
        freq="h",
    )
    chart = build_temperature_chart(
        pd.Series([2.0, 3.0], index=history_index),
        pd.Series([5.0, 5.0], index=forecast_index),
        "Observed",
        "Forecast",
    )

    specification = chart.to_dict()
    extrema_labels = {
        row["label"]
        for rows in specification["datasets"].values()
        for row in rows
        if "label" in row
    }
    assert extrema_labels == {"Low / high 5.0 °C"}
