from __future__ import annotations

import csv
import io
import sqlite3
import uuid
from dataclasses import dataclass
from pathlib import Path

import pandas as pd


@dataclass
class PipelineResult:
    observations: pd.DataFrame
    metadata: dict[str, str]
    metrics: dict[str, int]
    run_id: str
    location: str


def parse_open_meteo_csv(text: str) -> tuple[pd.DataFrame, dict[str, str]]:
    rows = [
        [cell.strip() for cell in row]
        for row in csv.reader(io.StringIO(text.lstrip("\ufeff")))
        if any(cell.strip() for cell in row)
    ]
    if not rows:
        raise ValueError("The CSV is empty.")

    metadata: dict[str, str] = {}
    header_index = next(
        (
            index
            for index, row in enumerate(rows)
            if "time" in {cell.casefold() for cell in row}
            and any("temperature" in cell.casefold() for cell in row)
        ),
        None,
    )
    if header_index is None:
        raise ValueError("CSV must include a time column and a temperature_2m column.")

    if header_index > 0 and len(rows[0]) == len(rows[1]):
        metadata = dict(zip(rows[0], rows[1]))

    raw_headers = rows[header_index]
    normalized_headers = {
        "timestamp": next(
            (header for header in raw_headers if header.casefold() in {"time", "timestamp"}),
            None,
        ),
        "temperature_c": next(
            (
                header
                for header in raw_headers
                if "temperature" in header.casefold()
                and ("2m" in header.casefold() or "c" in header.casefold())
            ),
            None,
        ),
    }
    if not all(normalized_headers.values()):
        raise ValueError("CSV must include a time column and a temperature_2m column.")

    values = []
    for row in rows[header_index + 1 :]:
        if len(row) != len(raw_headers):
            values.append({"timestamp": None, "temperature_c": None})
            continue
        row_values = dict(zip(raw_headers, row))
        values.append(
            {
                "timestamp": row_values[normalized_headers["timestamp"]],
                "temperature_c": row_values[normalized_headers["temperature_c"]],
            }
        )

    observations = pd.DataFrame(values, columns=["timestamp", "temperature_c"])
    observations["timestamp"] = pd.to_datetime(
        observations["timestamp"], utc=True, errors="coerce"
    )
    observations["temperature_c"] = pd.to_numeric(
        observations["temperature_c"], errors="coerce"
    )
    return observations, metadata


def clean_observations(
    observations: pd.DataFrame,
) -> tuple[pd.DataFrame, dict[str, int]]:
    required = {"timestamp", "temperature_c"}
    if not required.issubset(observations.columns):
        raise ValueError("Observations must include timestamp and temperature_c columns.")

    rows_received = len(observations)
    cleaned = observations.loc[:, ["timestamp", "temperature_c"]].copy()
    cleaned["timestamp"] = pd.to_datetime(
        cleaned["timestamp"], utc=True, errors="coerce"
    )
    cleaned["temperature_c"] = pd.to_numeric(
        cleaned["temperature_c"], errors="coerce"
    )
    valid_rows = (
        cleaned["timestamp"].notna()
        & cleaned["temperature_c"].notna()
        & cleaned["temperature_c"].between(-90, 60)
    )
    invalid_rows = int((~valid_rows).sum())
    cleaned = cleaned.loc[valid_rows].copy()
    if cleaned.empty:
        raise ValueError("No valid temperature observations were found in the CSV.")

    cleaned["timestamp"] = cleaned["timestamp"].dt.floor("h")
    duplicate_mask = cleaned["timestamp"].duplicated(keep="last")
    duplicate_rows = int(duplicate_mask.sum())
    cleaned = cleaned.loc[~duplicate_mask]
    cleaned = cleaned.set_index("timestamp").sort_index()

    hourly_index = pd.date_range(
        cleaned.index.min(), cleaned.index.max(), freq="h", tz="UTC"
    )
    missing_hour_rows = len(hourly_index) - len(cleaned)
    hourly = cleaned.reindex(hourly_index)
    missing_temperature_rows = int(hourly["temperature_c"].isna().sum())
    hourly["temperature_c"] = hourly["temperature_c"].interpolate(
        method="time", limit=3, limit_area="inside"
    )
    filled_missing_rows = missing_temperature_rows - int(
        hourly["temperature_c"].isna().sum()
    )
    unresolved_missing_rows = int(hourly["temperature_c"].isna().sum())
    if unresolved_missing_rows:
        raise ValueError(
            f"{unresolved_missing_rows} hourly gaps remain after filling gaps of up to "
            "3 consecutive hours. Check the source CSV before forecasting."
        )
    if len(hourly) < 48:
        raise ValueError("At least 48 valid hourly observations are needed for a forecast.")

    hourly.index.name = "timestamp"
    metrics = {
        "rows_received": rows_received,
        "rows_saved": len(hourly),
        "invalid_rows": invalid_rows,
        "duplicate_rows": duplicate_rows,
        "missing_hour_rows": missing_hour_rows,
        "filled_missing_rows": filled_missing_rows,
        "unresolved_missing_rows": unresolved_missing_rows,
    }
    return hourly, metrics


def _location_from_metadata(metadata: dict[str, str]) -> str:
    try:
        latitude = float(metadata["latitude"])
        longitude = float(metadata["longitude"])
    except (KeyError, TypeError, ValueError):
        return metadata.get("timezone", "Unknown location")
    return f"{latitude:.4f}, {longitude:.4f}"


def initialize_database(database_path: str | Path) -> None:
    path = Path(database_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with sqlite3.connect(path) as connection:
        connection.execute("PRAGMA foreign_keys = ON")
        connection.executescript(
            """
            CREATE TABLE IF NOT EXISTS pipeline_runs (
                run_id TEXT PRIMARY KEY,
                source TEXT NOT NULL,
                location TEXT NOT NULL,
                processed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                rows_received INTEGER NOT NULL,
                rows_saved INTEGER NOT NULL,
                invalid_rows INTEGER NOT NULL,
                duplicate_rows INTEGER NOT NULL,
                missing_hour_rows INTEGER NOT NULL,
                filled_missing_rows INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS weather_observations (
                run_id TEXT NOT NULL REFERENCES pipeline_runs(run_id),
                timestamp TEXT NOT NULL,
                temperature_c REAL NOT NULL,
                PRIMARY KEY (run_id, timestamp)
            );
            """
        )


def run_pipeline(
    csv_text: str, database_path: str | Path, source: str
) -> PipelineResult:
    parsed, metadata = parse_open_meteo_csv(csv_text)
    observations, metrics = clean_observations(parsed)
    location = _location_from_metadata(metadata)
    run_id = uuid.uuid4().hex
    initialize_database(database_path)

    with sqlite3.connect(database_path) as connection:
        connection.execute("PRAGMA foreign_keys = ON")
        connection.execute(
            """
            INSERT INTO pipeline_runs (
                run_id, source, location, rows_received, rows_saved, invalid_rows,
                duplicate_rows, missing_hour_rows, filled_missing_rows
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                run_id,
                source,
                location,
                metrics["rows_received"],
                metrics["rows_saved"],
                metrics["invalid_rows"],
                metrics["duplicate_rows"],
                metrics["missing_hour_rows"],
                metrics["filled_missing_rows"],
            ),
        )
        connection.executemany(
            """
            INSERT INTO weather_observations (run_id, timestamp, temperature_c)
            VALUES (?, ?, ?)
            """,
            [
                (run_id, timestamp.isoformat(), float(row.temperature_c))
                for timestamp, row in observations.iterrows()
            ],
        )

    return PipelineResult(observations, metadata, metrics, run_id, location)


def load_latest_observations(
    database_path: str | Path,
) -> tuple[pd.DataFrame, dict[str, object]] | None:
    path = Path(database_path)
    if not path.exists():
        return None

    with sqlite3.connect(path) as connection:
        run = connection.execute(
            """
            SELECT run_id, location, rows_received, rows_saved, invalid_rows,
                   duplicate_rows, missing_hour_rows, filled_missing_rows
            FROM pipeline_runs
            ORDER BY processed_at DESC, rowid DESC
            LIMIT 1
            """
        ).fetchone()
        if run is None:
            return None
        rows = connection.execute(
            """
            SELECT timestamp, temperature_c
            FROM weather_observations
            WHERE run_id = ?
            ORDER BY timestamp
            """,
            (run[0],),
        ).fetchall()

    observations = pd.DataFrame(rows, columns=["timestamp", "temperature_c"])
    observations["timestamp"] = pd.to_datetime(observations["timestamp"], utc=True)
    observations = observations.set_index("timestamp")
    metrics = {
        "rows_received": run[2],
        "rows_saved": run[3],
        "invalid_rows": run[4],
        "duplicate_rows": run[5],
        "missing_hour_rows": run[6],
        "filled_missing_rows": run[7],
        "unresolved_missing_rows": 0,
    }
    return observations, {"location": run[1], "run_id": run[0], "metrics": metrics}


def load_pipeline_history(
    database_path: str | Path, limit: int = 10
) -> pd.DataFrame:
    path = Path(database_path)
    columns = [
        "processed_at",
        "source",
        "location",
        "rows_received",
        "rows_saved",
        "invalid_rows",
        "duplicate_rows",
        "filled_missing_rows",
    ]
    if not path.exists():
        return pd.DataFrame(columns=columns)

    with sqlite3.connect(path) as connection:
        table_exists = connection.execute(
            """
            SELECT 1 FROM sqlite_master
            WHERE type = 'table' AND name = 'pipeline_runs'
            """
        ).fetchone()
        if table_exists is None:
            return pd.DataFrame(columns=columns)
        return pd.read_sql_query(
            """
            SELECT processed_at, source, location, rows_received, rows_saved,
                   invalid_rows, duplicate_rows, filled_missing_rows
            FROM pipeline_runs
            ORDER BY processed_at DESC, rowid DESC
            LIMIT ?
            """,
            connection,
            params=(max(1, int(limit)),),
        )
