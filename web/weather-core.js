const HOUR_MS = 60 * 60 * 1000;

function parseTimestamp(value) {
    const text = String(value ?? "").trim();
    if (!text) {
        return NaN;
    }

    const hasTimezone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(text);
    return Date.parse(hasTimezone ? text : `${text}Z`);
}

function parseCsvRows(text) {
    const input = text.replace(/^\uFEFF/, "");
    const rows = [];
    let row = [];
    let cell = "";
    let quoted = false;

    for (let index = 0; index < input.length; index += 1) {
        const character = input[index];
        if (character === '"') {
            if (quoted && input[index + 1] === '"') {
                cell += '"';
                index += 1;
            } else {
                quoted = !quoted;
            }
        } else if (character === "," && !quoted) {
            row.push(cell.trim());
            cell = "";
        } else if ((character === "\n" || character === "\r") && !quoted) {
            if (character === "\r" && input[index + 1] === "\n") {
                index += 1;
            }
            row.push(cell.trim());
            if (row.some((value) => value !== "")) {
                rows.push(row);
            }
            row = [];
            cell = "";
        } else {
            cell += character;
        }
    }

    if (quoted) {
        throw new Error("The CSV contains an unclosed quoted field.");
    }
    row.push(cell.trim());
    if (row.some((value) => value !== "")) {
        rows.push(row);
    }
    return rows;
}

export function parseOpenMeteoCsv(text) {
    const rows = parseCsvRows(text);
    if (rows.length === 0) {
        throw new Error("The CSV is empty.");
    }

    const headerIndex = rows.findIndex((row) => {
        const headers = row.map((value) => value.toLowerCase());
        return (
            headers.some((value) => value === "time" || value === "timestamp") &&
            headers.some((value) => value.includes("temperature"))
        );
    });
    if (headerIndex < 0) {
        throw new Error(
            "CSV must include a time column and a temperature_2m column.",
        );
    }

    const headers = rows[headerIndex].map((value) => value.toLowerCase());
    const timeIndex = headers.findIndex(
        (value) => value === "time" || value === "timestamp",
    );
    const temperatureIndex = headers.findIndex(
        (value) =>
            value.includes("temperature") &&
            (value.includes("2m") || value.includes("_c") || value.includes("(°c)")),
    );
    if (timeIndex < 0 || temperatureIndex < 0) {
        throw new Error(
            "CSV must include a time column and a temperature_2m or temperature_c column.",
        );
    }

    const metadata = {};
    if (headerIndex > 0 && rows[0].length === rows[1].length) {
        rows[0].forEach((key, index) => {
            metadata[key] = rows[1][index];
        });
    }

    const records = rows.slice(headerIndex + 1).map((values) => ({
        timestamp: values.length === headers.length ? values[timeIndex] : "",
        temperatureC:
            values.length === headers.length ? values[temperatureIndex] : "",
    }));
    return { records, metadata };
}

export function cleanObservations(records) {
    const byHour = new Map();
    let invalidRows = 0;
    let duplicateRows = 0;

    for (const record of records) {
        const timestamp = parseTimestamp(record.timestamp);
        const rawTemperature = String(record.temperatureC ?? "").trim();
        const temperatureC = rawTemperature === "" ? NaN : Number(rawTemperature);
        if (
            !Number.isFinite(timestamp) ||
            !Number.isFinite(temperatureC) ||
            temperatureC < -90 ||
            temperatureC > 60
        ) {
            invalidRows += 1;
            continue;
        }

        const hour = Math.floor(timestamp / HOUR_MS) * HOUR_MS;
        if (byHour.has(hour)) {
            duplicateRows += 1;
        }
        byHour.set(hour, temperatureC);
    }

    const sorted = [...byHour.entries()].sort((left, right) => left[0] - right[0]);
    if (sorted.length === 0) {
        throw new Error("No valid temperature observations were found in the CSV.");
    }

    const observations = [asObservation(sorted[0][0], sorted[0][1])];
    let missingHourRows = 0;
    let filledMissingRows = 0;
    for (let index = 1; index < sorted.length; index += 1) {
        const [nextTime, nextTemperature] = sorted[index];
        const [previousTime, previousTemperature] = sorted[index - 1];
        const missing = (nextTime - previousTime) / HOUR_MS - 1;
        if (missing > 3) {
            throw new Error(
                `${missing} hourly gaps remain; only gaps up to 3 consecutive hours can be filled.`,
            );
        }
        missingHourRows += missing;
        filledMissingRows += missing;
        for (let step = 1; step <= missing; step += 1) {
            const fraction = step / (missing + 1);
            observations.push(
                asObservation(
                    previousTime + step * HOUR_MS,
                    previousTemperature +
                        (nextTemperature - previousTemperature) * fraction,
                ),
            );
        }
        observations.push(asObservation(nextTime, nextTemperature));
    }

    if (observations.length < 48) {
        throw new Error("At least 48 valid hourly observations are needed for a forecast.");
    }
    return {
        observations,
        metrics: {
            rowsReceived: records.length,
            rowsSaved: observations.length,
            invalidRows,
            duplicateRows,
            missingHourRows,
            filledMissingRows,
            unresolvedMissingRows: 0,
        },
    };
}

function asObservation(timestamp, temperatureC) {
    return { timestamp, temperatureC };
}

export function parseOpenMeteoResponse(payload, horizonHours, now = Date.now()) {
    if (!Number.isInteger(horizonHours) || horizonHours < 1 || horizonHours > 72) {
        throw new Error("Forecast horizon must be between 1 and 72 hours.");
    }
    if (payload?.error) {
        throw new Error(payload.reason || "Open-Meteo rejected the request.");
    }

    const times = payload?.hourly?.time;
    const temperatures = payload?.hourly?.temperature_2m;
    if (
        !Array.isArray(times) ||
        !Array.isArray(temperatures) ||
        times.length !== temperatures.length
    ) {
        throw new Error("Open-Meteo returned incomplete hourly forecast data.");
    }

    const values = times
        .map((time, index) => ({
            timestamp: parseTimestamp(time),
            temperatureC: Number(temperatures[index]),
        }))
        .filter(
            (item) =>
                Number.isFinite(item.timestamp) &&
                Number.isFinite(item.temperatureC) &&
                item.temperatureC >= -90 &&
                item.temperatureC <= 60,
        )
        .sort((left, right) => left.timestamp - right.timestamp);
    const currentHour = Math.floor(now / HOUR_MS) * HOUR_MS;
    const observations = values.filter((item) => item.timestamp <= currentHour);
    const forecast = values
        .filter((item) => item.timestamp > currentHour)
        .slice(0, horizonHours);

    if (observations.length < 48) {
        throw new Error("The API returned fewer than 48 recent hourly observations.");
    }
    if (forecast.length < horizonHours) {
        throw new Error(
            `The API returned ${forecast.length} of ${horizonHours} requested forecast hours.`,
        );
    }

    const latitude = Number(payload.latitude);
    const longitude = Number(payload.longitude);
    if (
        !Number.isFinite(latitude) ||
        !Number.isFinite(longitude) ||
        latitude < -90 ||
        latitude > 90 ||
        longitude < -180 ||
        longitude > 180
    ) {
        throw new Error("Open-Meteo returned invalid coordinates.");
    }

    return {
        observations,
        forecast,
        metadata: {
            latitude,
            longitude,
            timezone: String(payload.timezone || "UTC"),
            location: `${latitude.toFixed(4)}, ${longitude.toFixed(4)}`,
        },
        fetchedAt: new Date(now).toISOString(),
    };
}

export function forecastTemperature(observations, horizonHours) {
    if (!Number.isInteger(horizonHours) || horizonHours < 1 || horizonHours > 72) {
        throw new Error("Forecast horizon must be between 1 and 72 hours.");
    }
    if (observations.length < 48) {
        throw new Error("At least 48 hourly observations are required.");
    }
    if (observations.some((item) => !Number.isFinite(item.temperatureC))) {
        throw new Error("Observations must not contain missing temperatures.");
    }

    const history = observations
        .slice()
        .sort((left, right) => left.timestamp - right.timestamp)
        .slice(-72);
    const values = history.map((item) => item.temperatureC);
    const count = values.length;
    const meanX = (count - 1) / 2;
    const meanY = values.reduce((sum, value) => sum + value, 0) / count;
    let numerator = 0;
    let denominator = 0;
    for (let index = 0; index < count; index += 1) {
        numerator += (index - meanX) * (values[index] - meanY);
        denominator += (index - meanX) ** 2;
    }
    const slope = denominator === 0 ? 0 : numerator / denominator;
    const intercept = meanY - slope * meanX;
    const seasonalSums = Array(24).fill(0);
    const seasonalCounts = Array(24).fill(0);
    for (let index = 0; index < count; index += 1) {
        const fitted = intercept + slope * index;
        const hour = new Date(history[index].timestamp).getUTCHours();
        seasonalSums[hour] += values[index] - fitted;
        seasonalCounts[hour] += 1;
    }

    const lastTimestamp = history[history.length - 1].timestamp;
    return Array.from({ length: horizonHours }, (_, index) => {
        const timestamp = lastTimestamp + (index + 1) * HOUR_MS;
        const hour = new Date(timestamp).getUTCHours();
        const seasonal =
            seasonalCounts[hour] === 0
                ? 0
                : seasonalSums[hour] / seasonalCounts[hour];
        return {
            timestamp,
            temperatureC: intercept + slope * (count + index) + seasonal,
        };
    });
}

export function backtestTemperature(observations) {
    if (observations.length < 72) {
        throw new Error("At least 72 hourly observations are needed for backtesting.");
    }

    const sorted = observations
        .slice()
        .sort((left, right) => left.timestamp - right.timestamp);
    const training = sorted.slice(0, -24);
    const actual = sorted.slice(-24).map((item) => item.temperatureC);
    const predicted = forecastTemperature(training, 24).map(
        (item) => item.temperatureC,
    );
    const baseline = training.slice(-24).map((item) => item.temperatureC);
    const errors = predicted.map((value, index) => value - actual[index]);
    const mae = errors.reduce((sum, value) => sum + Math.abs(value), 0) / errors.length;
    const rmse = Math.sqrt(
        errors.reduce((sum, value) => sum + value ** 2, 0) / errors.length,
    );
    const seasonalNaiveMae =
        baseline.reduce(
            (sum, value, index) => sum + Math.abs(value - actual[index]),
            0,
        ) / baseline.length;
    return { mae, rmse, seasonalNaiveMae };
}

export function locationFromMetadata(metadata) {
    const latitude = Number(metadata.latitude);
    const longitude = Number(metadata.longitude);
    if (
        !Number.isFinite(latitude) ||
        !Number.isFinite(longitude) ||
        latitude < -90 ||
        latitude > 90 ||
        longitude < -180 ||
        longitude > 180
    ) {
        return metadata.timezone || "Unknown location";
    }
    return `${latitude.toFixed(4)}, ${longitude.toFixed(4)}`;
}
