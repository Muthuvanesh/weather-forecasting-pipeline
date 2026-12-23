from __future__ import annotations

import numpy as np
import pandas as pd


def forecast_temperature(
    observations: pd.Series, horizon_hours: int
) -> pd.DataFrame:
    if horizon_hours < 1:
        raise ValueError("Forecast horizon must be at least one hour.")
    if len(observations) < 48:
        raise ValueError("At least 48 hourly observations are required.")
    if observations.isna().any():
        raise ValueError("Observations must not contain missing temperatures.")

    history = observations.sort_index().tail(72).astype(float)
    values = history.to_numpy()
    x = np.arange(len(values), dtype=float)
    slope, intercept = np.polyfit(x, values, 1)
    fitted = intercept + slope * x
    residuals = values - fitted

    seasonal_profile = (
        pd.DataFrame(
            {"hour": history.index.hour, "residual": residuals},
            index=history.index,
        )
        .groupby("hour")["residual"]
        .mean()
        .reindex(range(24), fill_value=0.0)
    )
    future_index = pd.date_range(
        history.index[-1] + pd.Timedelta(hours=1),
        periods=horizon_hours,
        freq="h",
    )
    future_x = np.arange(len(values), len(values) + horizon_hours, dtype=float)
    trend = intercept + slope * future_x
    seasonal = seasonal_profile.reindex(future_index.hour).to_numpy()
    return pd.DataFrame(
        {
            "timestamp": future_index,
            "forecast_c": trend + seasonal,
        }
    )


def backtest_temperature(observations: pd.Series) -> dict[str, float]:
    if len(observations) < 72:
        raise ValueError("At least 72 hourly observations are needed for backtesting.")

    history = observations.astype(float)
    training = history.iloc[:-24]
    actual = history.iloc[-24:].to_numpy()
    forecast = forecast_temperature(training, 24)["forecast_c"].to_numpy()
    seasonal_naive = training.iloc[-24:].to_numpy()

    errors = forecast - actual
    return {
        "mae": float(np.mean(np.abs(errors))),
        "rmse": float(np.sqrt(np.mean(np.square(errors)))),
        "seasonal_naive_mae": float(np.mean(np.abs(seasonal_naive - actual))),
    }
