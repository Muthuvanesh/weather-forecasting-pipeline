from __future__ import annotations

import csv
import io
import os
import sqlite3
from datetime import datetime
from html import escape
from pathlib import Path

import pandas as pd
import streamlit as st

if __package__:
    from .forecasting import (
        backtest_temperature,
        forecast_temperature,
    )
    from .pipeline import (
        initialize_database,
        load_latest_observations,
        load_pipeline_history,
        run_pipeline,
    )
    from .weather_api import LiveForecast, fetch_open_meteo_forecast
    from .weather_charts import build_temperature_chart
else:
    from forecasting import backtest_temperature, forecast_temperature
    from pipeline import (
        initialize_database,
        load_latest_observations,
        load_pipeline_history,
        run_pipeline,
    )
    from weather_api import LiveForecast, fetch_open_meteo_forecast
    from weather_charts import build_temperature_chart


APP_DIR = Path(__file__).resolve().parent
SAMPLE_PATH = APP_DIR / "data" / "open-meteo-52.51N13.42E38m.csv"
DATABASE_PATH = Path(
    os.getenv("WEATHER_FORECAST_DB", str(APP_DIR / "weather_pipeline.sqlite3"))
)
DEFAULT_LATITUDE = 52.512604
DEFAULT_LONGITUDE = 13.419517


@st.cache_data(ttl=900, show_spinner=False)
def _cached_live_forecast(
    latitude: float,
    longitude: float,
    horizon_hours: int,
) -> LiveForecast:
    return fetch_open_meteo_forecast(latitude, longitude, horizon_hours)


def _format_local_timestamp(timestamp: pd.Timestamp | datetime | str) -> str:
    value = pd.Timestamp(timestamp)
    if value.tzinfo is None:
        value = value.tz_localize("UTC")
    return value.to_pydatetime().astimezone().strftime("%d %b %Y, %H:%M %Z")


def _render_forecast_details(forecast: pd.Series) -> None:
    low_time = forecast.idxmin()
    high_time = forecast.idxmax()
    first_time = forecast.index[0]
    last_time = forecast.index[-1]
    columns = st.columns(3)
    columns[0].metric("Forecast low", f"{forecast.loc[low_time]:.1f} °C")
    columns[0].caption(f"Expected {_format_local_timestamp(low_time)}")
    columns[1].metric("Forecast high", f"{forecast.loc[high_time]:.1f} °C")
    columns[1].caption(f"Expected {_format_local_timestamp(high_time)}")
    columns[2].metric(
        "Change, first to last",
        f"{forecast.iloc[-1] - forecast.iloc[0]:+.1f} °C",
    )
    columns[2].caption(
        f"{_format_local_timestamp(first_time)} to "
        f"{_format_local_timestamp(last_time)}"
    )


def _historical_csv_text(live_data: LiveForecast) -> str:
    output = io.StringIO()
    writer = csv.writer(output)
    writer.writerow(["latitude", "longitude", "timezone"])
    writer.writerow(
        [
            live_data.metadata["latitude"],
            live_data.metadata["longitude"],
            live_data.metadata["timezone"],
        ]
    )
    writer.writerow([])
    writer.writerow(["time", "temperature_2m (°C)"])
    for timestamp, row in live_data.observations.iterrows():
        writer.writerow(
            [timestamp.strftime("%Y-%m-%dT%H:%M"), f"{row['temperature_c']:.2f}"]
        )
    return output.getvalue()


st.set_page_config(
    page_title="Weather Forecasting Pipeline",
    page_icon="🌦️",
    layout="wide",
)

st.markdown(
    """
    <style>
    :root {
        --ink: #172b4d;
        --muted: #64748b;
        --line: #e2e8f0;
        --surface: #ffffff;
        --accent: #2563eb;
        --canvas: #f4f7fb;
    }

    .stApp,
    [data-testid="stAppViewContainer"] {
        background: var(--canvas);
    }

    .block-container {
        max-width: 1440px;
        padding: 2rem 2rem 3rem;
    }

    .weather-hero {
        position: relative;
        overflow: hidden;
        margin-bottom: 1.5rem;
        padding: 2rem 2.25rem;
        border: 1px solid rgba(255, 255, 255, 0.14);
        border-radius: 18px;
        background: linear-gradient(120deg, #10243e 0%, #173c61 60%, #176b83 100%);
        box-shadow: 0 16px 36px rgba(15, 35, 60, 0.12);
        color: #ffffff;
    }

    .weather-hero::after {
        position: absolute;
        top: -110px;
        right: -40px;
        width: 320px;
        height: 320px;
        border: 1px solid rgba(255, 255, 255, 0.13);
        border-radius: 50%;
        box-shadow: 0 0 0 42px rgba(255, 255, 255, 0.035),
                    0 0 0 84px rgba(255, 255, 255, 0.025);
        content: "";
        pointer-events: none;
    }

    .weather-hero-kicker {
        margin-bottom: 0.65rem;
        color: #a9d8ee;
        font-size: 0.72rem;
        font-weight: 700;
        letter-spacing: 0.14em;
        text-transform: uppercase;
    }

    .weather-hero h1 {
        margin: 0;
        color: #ffffff;
        font-size: clamp(2rem, 3.2vw, 2.75rem);
        font-weight: 700;
        letter-spacing: -0.035em;
        line-height: 1.12;
    }

    .weather-hero p {
        max-width: 660px;
        margin: 0.7rem 0 0;
        color: #d7e5f1;
        font-size: 1rem;
        line-height: 1.6;
    }

    .section-label {
        margin: 0 0 0.75rem;
        color: var(--muted);
        font-size: 0.72rem;
        font-weight: 700;
        letter-spacing: 0.12em;
        text-transform: uppercase;
    }

    .run-strip {
        display: flex;
        flex-wrap: wrap;
        gap: 1.5rem 3rem;
        align-items: center;
        margin-bottom: 1.1rem;
        padding: 0.95rem 1.2rem;
        border: 1px solid var(--line);
        border-radius: 12px;
        background: var(--surface);
    }

    .run-item-label {
        display: block;
        margin-bottom: 0.22rem;
        color: var(--muted);
        font-size: 0.67rem;
        font-weight: 700;
        letter-spacing: 0.1em;
        text-transform: uppercase;
    }

    .run-item-value {
        color: var(--ink);
        font-size: 0.9rem;
        font-weight: 600;
    }

    [data-testid="stMetric"] {
        min-height: 116px;
        padding: 1rem 1.1rem;
        border: 1px solid var(--line);
        border-radius: 13px;
        background: var(--surface);
        box-shadow: 0 3px 12px rgba(15, 35, 60, 0.035);
    }

    [data-testid="stMetricLabel"] p {
        color: var(--muted);
        font-size: 0.79rem;
        font-weight: 600;
    }

    [data-testid="stMetricValue"] {
        color: var(--ink);
        font-size: 1.7rem;
        font-weight: 700;
    }

    [data-testid="stTabs"] {
        margin-top: 1.1rem;
    }

    [data-testid="stTabs"] [role="tablist"] {
        gap: 1.15rem;
        border-bottom: 1px solid var(--line);
    }

    [data-testid="stTabs"] button[role="tab"] {
        color: var(--muted);
        font-weight: 600;
    }

    [data-testid="stTabs"] button[role="tab"][aria-selected="true"] {
        color: var(--accent);
    }

    [data-testid="stLineChart"],
    [data-testid="stDataFrame"] {
        overflow: hidden;
        border: 1px solid var(--line);
        border-radius: 13px;
        background: var(--surface);
    }

    [data-testid="stFileUploader"] section {
        border: 1px dashed #b9c9dc;
        border-radius: 12px;
        background: rgba(255, 255, 255, 0.72);
    }

    div[data-testid="stButton"] > button,
    div[data-testid="stDownloadButton"] > button {
        min-height: 2.7rem;
        border-radius: 9px;
        font-weight: 600;
    }

    [data-testid="stAlert"] {
        border-radius: 10px;
    }

    @media (max-width: 700px) {
        .block-container {
            padding: 1rem 1rem 2rem;
        }

        .weather-hero {
            padding: 1.5rem;
            border-radius: 14px;
        }

        .weather-hero::after {
            right: -210px;
        }

        .run-strip {
            gap: 0.9rem 1.5rem;
            padding: 0.85rem;
        }
    }
    </style>
    """,
    unsafe_allow_html=True,
)

st.markdown(
    """
    <section class="weather-hero">
        <div class="weather-hero-kicker">Weather intelligence · Operations</div>
        <h1>Forecast overview</h1>
        <p>Transform hourly observations into a reliable, transparent view of
        expected temperature and data quality.</p>
    </section>
    """,
    unsafe_allow_html=True,
)

initialize_database(DATABASE_PATH)

with st.sidebar:
    st.header("Forecast source")
    data_source = st.radio(
        "Choose a data source",
        ["Live Open-Meteo API", "CSV / saved data"],
        label_visibility="collapsed",
    )
    horizon_hours = st.select_slider(
        "Forecast horizon",
        options=[12, 24, 36, 48, 72],
        value=24,
        format_func=lambda value: f"{value} hours",
    )
    uploaded_file = None
    run_clicked = False
    refresh_live_forecast = False
    latitude = DEFAULT_LATITUDE
    longitude = DEFAULT_LONGITUDE

    if data_source == "Live Open-Meteo API":
        latitude = st.number_input(
            "Latitude",
            min_value=-90.0,
            max_value=90.0,
            value=DEFAULT_LATITUDE,
            step=0.1,
            format="%.4f",
        )
        longitude = st.number_input(
            "Longitude",
            min_value=-180.0,
            max_value=180.0,
            value=DEFAULT_LONGITUDE,
            step=0.1,
            format="%.4f",
        )
        refresh_live_forecast = st.button(
            "Refresh live API forecast",
            type="primary",
            width="stretch",
        )
        st.caption("Live hourly data from Open-Meteo · refresh cached for 15 minutes.")
    else:
        uploaded_file = st.file_uploader(
            "Upload an Open-Meteo CSV",
            type=["csv"],
            help=(
                "The CSV must include a time column and a temperature_2m column. "
                "Open-Meteo downloads with location metadata are supported."
            ),
        )
        run_clicked = st.button(
            "Run data pipeline",
            type="primary",
            width="stretch",
        )
        if uploaded_file is None:
            st.caption("The bundled sample is used until a CSV is uploaded.")

if run_clicked:
    try:
        if uploaded_file is not None:
            csv_text = uploaded_file.getvalue().decode("utf-8-sig")
            source_name = uploaded_file.name
        else:
            csv_text = SAMPLE_PATH.read_text(encoding="utf-8-sig")
            source_name = "Bundled Open-Meteo sample"

        result = run_pipeline(csv_text, DATABASE_PATH, source_name)
        st.success(f"Pipeline completed for {result.location}.")
    except (UnicodeDecodeError, ValueError) as error:
        st.error(f"Could not process this dataset: {error}")
    except OSError as error:
        st.error(f"Could not read the selected dataset: {error}")
    except sqlite3.Error as error:
        st.error(f"Pipeline failed: {error}")

live_data = None
live_api_error = None
if data_source == "Live Open-Meteo API":
    if refresh_live_forecast:
        _cached_live_forecast.clear()
    try:
        with st.spinner("Fetching the latest forecast from Open-Meteo..."):
            live_data = _cached_live_forecast(
                latitude, longitude, horizon_hours
            )
        if st.session_state.get("saved_live_fetch_at") != live_data.fetched_at:
            try:
                saved_live_run = run_pipeline(
                    _historical_csv_text(live_data),
                    DATABASE_PATH,
                    "Open-Meteo live API",
                )
                st.session_state["saved_live_fetch_at"] = live_data.fetched_at
                st.session_state["saved_live_metrics"] = saved_live_run.metrics
                st.session_state["saved_live_run_id"] = saved_live_run.run_id
            except (OSError, sqlite3.Error, ValueError) as error:
                st.error(f"Live forecast received, but history could not be saved: {error}")
    except ValueError as error:
        live_api_error = str(error)
        st.warning(f"Live API forecast is unavailable: {live_api_error}")

latest = load_latest_observations(DATABASE_PATH)
if latest is None:
    if not SAMPLE_PATH.exists():
        st.error("No dataset is available. Upload an Open-Meteo CSV to begin.")
        st.stop()
    try:
        sample_text = SAMPLE_PATH.read_text(encoding="utf-8-sig")
        sample_result = run_pipeline(
            sample_text, DATABASE_PATH, "Bundled Open-Meteo sample"
        )
        latest = (
            sample_result.observations,
            {
                "location": sample_result.location,
                "run_id": sample_result.run_id,
                "metrics": sample_result.metrics,
            },
        )
        st.info("Loaded the bundled Open-Meteo sample to initialize the dashboard.")
    except (OSError, UnicodeDecodeError, ValueError) as error:
        st.error(f"Could not load the bundled sample: {error}")
        st.stop()

observations, run_info = latest
if live_data is not None:
    observations = live_data.observations
    run_info = {
        "location": live_data.metadata["location"],
        "run_id": st.session_state.get(
            "saved_live_run_id", f"live-{live_data.fetched_at}"
        ),
        "metrics": st.session_state.get("saved_live_metrics"),
    }

temperatures = observations["temperature_c"]
try:
    forecast = forecast_temperature(temperatures, horizon_hours)
except ValueError as error:
    st.error(f"Forecast unavailable: {error}")
    st.stop()

try:
    scores = backtest_temperature(temperatures)
except ValueError:
    scores = None

st.markdown(
    f"""
    <div class="section-label">Latest pipeline run</div>
    <div class="run-strip">
        <div><span class="run-item-label">Location</span>
            <span class="run-item-value">{escape(str(run_info["location"]))}</span></div>
        <div><span class="run-item-label">Observations</span>
            <span class="run-item-value">{len(observations):,} hourly records</span></div>
        <div><span class="run-item-label">Last observation (local)</span>
            <span class="run-item-value">{_format_local_timestamp(temperatures.index[-1])}</span></div>
        <div><span class="run-item-label">Run ID</span>
            <span class="run-item-value">{escape(str(run_info["run_id"][:12]))}</span></div>
    </div>
    """,
    unsafe_allow_html=True,
)

summary_columns = st.columns(4)
summary_columns[0].metric("Latest hourly temperature", f"{temperatures.iloc[-1]:.1f} °C")
summary_columns[1].metric(
    "Open-Meteo average" if live_data is not None else "Model forecast average",
    (
        f"{live_data.forecast['temperature_c'].mean():.1f} °C"
        if live_data is not None
        else f"{forecast['forecast_c'].mean():.1f} °C"
    ),
)
summary_columns[2].metric(
    "Forecast low / high",
    (
        f"{live_data.forecast['temperature_c'].min():.1f} / "
        f"{live_data.forecast['temperature_c'].max():.1f} °C"
        if live_data is not None
        else f"{forecast['forecast_c'].min():.1f} / "
        f"{forecast['forecast_c'].max():.1f} °C"
    ),
)
summary_columns[3].metric(
    "Model backtest MAE",
    f"{scores['mae']:.2f} °C" if scores else "Need 72+ hours",
)

tabs = st.tabs(
    ["Live API forecast", "Model forecast", "Data quality", "Pipeline history"]
)
with tabs[0]:
    st.subheader(f"Open-Meteo forecast · next {horizon_hours} hours")
    if live_data is not None:
        history_chart = temperatures.tail(48).rename("Recent hourly temperature °C")
        forecast_chart = live_data.forecast["temperature_c"].rename(
            "Open-Meteo forecast °C"
        )
        st.altair_chart(
            build_temperature_chart(
                history_chart,
                forecast_chart,
                "Recent readings",
                "Open-Meteo forecast",
            ),
            width="stretch",
        )
        _render_forecast_details(live_data.forecast["temperature_c"])
        st.caption(
            "Hover over a point for its exact date, time, series, and temperature. "
            "Diamond callouts mark the forecast low and high; the dashed line marks "
            "forecast start. Drag or scroll to zoom the time axis."
        )
        st.caption(
            f"Live hourly forecast from Open-Meteo for {live_data.metadata['location']}. "
            f"Fetched {_format_local_timestamp(live_data.fetched_at)}. "
            "Chart times follow your browser's local timezone. "
            "Forecasts are estimates and may change with each API update."
        )
        with st.expander("View hourly live forecast values"):
            forecast_details = live_data.forecast[["temperature_c"]].copy()
            forecast_details.index = forecast_details.index.map(
                _format_local_timestamp
            )
            forecast_details.index.name = "Date and time (local)"
            forecast_details = forecast_details.rename(
                columns={"temperature_c": "Open-Meteo forecast (°C)"}
            )
            forecast_details["Open-Meteo forecast (°C)"] = forecast_details[
                "Open-Meteo forecast (°C)"
            ].round(2)
            st.dataframe(
                forecast_details,
                hide_index=False,
                width="stretch",
                height=300,
            )
        forecast_download = (
            live_data.forecast.rename(columns={"temperature_c": "forecast_c"})
            .reset_index()
            .rename(columns={"timestamp": "timestamp"})
        )
        forecast_download["forecast_c"] = forecast_download["forecast_c"].round(2)
        st.download_button(
            "Download live forecast CSV",
            forecast_download.to_csv(index=False).encode("utf-8"),
            file_name="open_meteo_live_forecast.csv",
            mime="text/csv",
        )
    else:
        st.info(
            "Choose Live Open-Meteo API in the sidebar and refresh to load a live "
            "forecast. The current model forecast is available in the Model forecast tab."
        )

with tabs[1]:
    st.subheader(f"Trend and seasonality model · next {horizon_hours} hours")
    history_chart = temperatures.rename("Observed °C")
    forecast_chart = forecast.set_index("timestamp")["forecast_c"].rename(
        "Forecast °C"
    )
    st.altair_chart(
        build_temperature_chart(
            history_chart,
            forecast_chart,
            "Observed history",
            "Model forecast",
        ),
        width="stretch",
    )
    _render_forecast_details(forecast_chart)
    st.caption(
        "Hover over a point for its exact date, time, series, and temperature. "
        "Diamond callouts mark the forecast low and high; the dashed line marks "
        "forecast start. Drag or scroll to zoom the time axis."
    )
    if scores:
        st.caption(
            f"Holdout backtest (last 24 hours): MAE {scores['mae']:.2f} °C, "
            f"RMSE {scores['rmse']:.2f} °C; seasonal-naive MAE "
            f"{scores['seasonal_naive_mae']:.2f} °C."
        )
    with st.expander("View hourly model forecast values"):
        forecast_details = forecast.set_index("timestamp")[["forecast_c"]].copy()
        forecast_details.index = forecast_details.index.map(_format_local_timestamp)
        forecast_details.index.name = "Date and time (local)"
        forecast_details = forecast_details.rename(
            columns={"forecast_c": "Model forecast (°C)"}
        )
        forecast_details["Model forecast (°C)"] = forecast_details[
            "Model forecast (°C)"
        ].round(2)
        st.dataframe(
            forecast_details,
            hide_index=False,
            width="stretch",
            height=300,
        )
    forecast_download = forecast.copy()
    forecast_download["forecast_c"] = forecast_download["forecast_c"].round(2)
    st.download_button(
        "Download forecast CSV",
        forecast_download.to_csv(index=False).encode("utf-8"),
        file_name="temperature_model_forecast.csv",
        mime="text/csv",
    )

with tabs[2]:
    st.subheader("Data quality summary")
    quality = run_info.get("metrics")
    if quality:
        quality_columns = st.columns(4)
        quality_columns[0].metric("Rows received", quality["rows_received"])
        quality_columns[1].metric("Rows saved", quality["rows_saved"])
        quality_columns[2].metric("Invalid rows", quality["invalid_rows"])
        quality_columns[3].metric("Duplicate rows", quality["duplicate_rows"])
        st.caption(
            f"Missing hourly records: {quality['missing_hour_rows']} · "
            f"Short gaps filled: {quality['filled_missing_rows']} · "
            f"Unresolved gaps: {quality['unresolved_missing_rows']}"
        )
    else:
        st.info("Run the pipeline to see the current dataset's quality metrics.")
    st.dataframe(
        observations.tail(48).reset_index(),
        width="stretch",
        hide_index=True,
    )

with tabs[3]:
    st.subheader("Recent pipeline runs")
    history = load_pipeline_history(DATABASE_PATH)
    if history.empty:
        st.info("No pipeline runs have been recorded.")
    else:
        st.dataframe(history, width="stretch", hide_index=True)
