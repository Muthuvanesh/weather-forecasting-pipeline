from __future__ import annotations

import altair as alt
import pandas as pd


def build_temperature_chart(
    history: pd.Series,
    forecast: pd.Series,
    history_label: str,
    forecast_label: str,
) -> alt.LayerChart:
    wide_data = pd.concat(
        [history.rename(history_label), forecast.rename(forecast_label)], axis=1
    ).rename_axis("timestamp")
    chart_data = (
        wide_data.reset_index()
        .melt(
            id_vars="timestamp",
            var_name="series",
            value_name="temperature_c",
        )
        .dropna(subset=["temperature_c"])
    )
    forecast_start = forecast.first_valid_index()
    if forecast_start is None:
        raise ValueError("A forecast is required to mark the forecast start.")

    low_time = forecast.idxmin()
    high_time = forecast.idxmax()
    low_value = float(forecast.loc[low_time])
    high_value = float(forecast.loc[high_time])
    if low_time == high_time:
        extrema = [
            {
                "timestamp": low_time,
                "temperature_c": low_value,
                "label": f"Low / high {low_value:.1f} °C",
                "extreme": "Forecast low and high",
            }
        ]
    else:
        extrema = [
            {
                "timestamp": low_time,
                "temperature_c": low_value,
                "label": f"Low {low_value:.1f} °C",
                "extreme": "Forecast low",
            },
            {
                "timestamp": high_time,
                "temperature_c": high_value,
                "label": f"High {high_value:.1f} °C",
                "extreme": "Forecast high",
            },
        ]
    extrema_data = pd.DataFrame(extrema)

    line = (
        alt.Chart(chart_data)
        .mark_line(
            point=alt.OverlayMarkDef(filled=True, size=52),
            strokeWidth=2.5,
        )
        .encode(
            x=alt.X(
                "timestamp:T",
                title="Date and time (browser local)",
                axis=alt.Axis(
                    format="%d %b, %H:%M",
                    labelAngle=-35,
                    tickCount=8,
                ),
            ),
            y=alt.Y(
                "temperature_c:Q",
                title="Temperature (°C)",
                scale=alt.Scale(zero=False),
            ),
            color=alt.Color(
                "series:N",
                title="Series",
                scale=alt.Scale(
                    domain=[history_label, forecast_label],
                    range=["#2563eb", "#0f9f8f"],
                ),
                legend=alt.Legend(orient="top", direction="horizontal"),
            ),
            tooltip=[
                alt.Tooltip(
                    "timestamp:T",
                    title="Date and time",
                    format="%d %b %Y, %H:%M",
                ),
                alt.Tooltip("series:N", title="Series"),
                alt.Tooltip(
                    "temperature_c:Q",
                    title="Temperature",
                    format=".2f",
                ),
            ],
        )
    )
    forecast_marker = (
        alt.Chart(pd.DataFrame({"timestamp": [forecast_start]}))
        .mark_rule(color="#64748b", strokeDash=[6, 4], strokeWidth=1.5)
        .encode(x="timestamp:T")
    )
    extrema_points = (
        alt.Chart(extrema_data)
        .mark_point(
            filled=True,
            shape="diamond",
            size=140,
            color="#db2777",
            stroke="#ffffff",
            strokeWidth=1.5,
        )
        .encode(
            x="timestamp:T",
            y="temperature_c:Q",
            tooltip=[
                alt.Tooltip("timestamp:T", title="Date and time", format="%d %b %Y, %H:%M"),
                alt.Tooltip("extreme:N", title="Forecast point"),
                alt.Tooltip("temperature_c:Q", title="Temperature", format=".2f"),
            ],
        )
    )
    extrema_labels = (
        alt.Chart(extrema_data)
        .mark_text(
            align="left",
            dx=9,
            dy=-10,
            color="#9d174d",
            fontSize=11,
            fontWeight="bold",
        )
        .encode(
            x="timestamp:T",
            y="temperature_c:Q",
            text="label:N",
        )
    )
    return (
        alt.layer(line, forecast_marker, extrema_points, extrema_labels)
        .properties(
            height=420,
            description=(
                "Hourly temperature history and forecast. Hover for date, time, "
                "series, and temperature. The dashed rule marks forecast start; "
                "diamond markers identify the forecast low and high."
            ),
        )
        .add_params(alt.selection_interval(bind="scales", encodings=["x"]))
        .configure_view(stroke=None)
        .configure_axis(
            gridColor="#e2e8f0",
            labelColor="#475569",
            titleColor="#334155",
        )
        .configure_legend(labelColor="#475569", titleColor="#334155")
    )
