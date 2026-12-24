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

    const hourly = payload.hourly;
    const humidity = optionalHourlyValues(
        hourly,
        "relative_humidity_2m",
        times.length,
        (value) => value >= 0 && value <= 100,
    );
    const precipitationProbability = optionalHourlyValues(
        hourly,
        "precipitation_probability",
        times.length,
        (value) => value >= 0 && value <= 100,
    );
    const windSpeed = optionalHourlyValues(
        hourly,
        "wind_speed_10m",
        times.length,
        (value) => value >= 0,
    );
    const weatherCode = optionalHourlyValues(
        hourly,
        "weather_code",
        times.length,
        (value) => Number.isInteger(value) && value >= 0,
    );
    const values = times
        .map((time, index) => {
            const value = {
                timestamp: parseTimestamp(time),
                temperatureC: Number(temperatures[index]),
            };
            if (humidity) {
                value.relativeHumidity = humidity[index];
            }
            if (precipitationProbability) {
                value.precipitationProbability = precipitationProbability[index];
            }
            if (windSpeed) {
                value.windSpeedKmh = windSpeed[index];
            }
            if (weatherCode) {
                value.weatherCode = weatherCode[index];
            }
            return value;
        })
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

function optionalHourlyValues(hourly, fieldName, expectedLength, isValid) {
    const values = hourly[fieldName];
    if (values === undefined) {
        return null;
    }
    if (!Array.isArray(values) || values.length !== expectedLength) {
        throw new Error(`Open-Meteo returned incomplete ${fieldName} data.`);
    }
    return values.map((value) => {
        if (value === null || value === undefined || value === "") {
            return null;
        }
        const number = Number(value);
        return Number.isFinite(number) && isValid(number) ? number : null;
    });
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

const WEATHER_CONDITIONS = {
    0: "Clear",
    1: "Mostly clear",
    2: "Partly cloudy",
    3: "Overcast",
    45: "Fog",
    48: "Rime fog",
    51: "Light drizzle",
    53: "Drizzle",
    55: "Heavy drizzle",
    56: "Freezing drizzle",
    57: "Heavy freezing drizzle",
    61: "Light rain",
    63: "Rain",
    65: "Heavy rain",
    66: "Freezing rain",
    67: "Heavy freezing rain",
    71: "Light snow",
    73: "Snow",
    75: "Heavy snow",
    77: "Snow grains",
    80: "Light rain showers",
    81: "Rain showers",
    82: "Heavy rain showers",
    85: "Light snow showers",
    86: "Heavy snow showers",
    95: "Thunderstorm",
    96: "Thunderstorm with hail",
    99: "Heavy thunderstorm with hail",
};

const HEAVY_RAIN_CODES = new Set([63, 65, 67, 81, 82, 95, 96, 99]);
const SEVERE_RAIN_CODES = new Set([65, 67, 82, 95, 96, 99]);

export const DEFAULT_ALERT_THRESHOLDS = Object.freeze({
    hotC: 30,
    severeHotC: 35,
    coldC: 0,
    severeColdC: -10,
    rainProbability: 70,
    severeRainProbability: 85,
});

export function weatherConditionLabel(code) {
    return Number.isInteger(code)
        ? WEATHER_CONDITIONS[code] || "Conditions unavailable"
        : "Unavailable";
}

export function normalizeTemperatureUnit(unit) {
    return unit === "F" ? "F" : "C";
}

export function normalizeWindUnit(unit) {
    return unit === "mph" ? "mph" : "kmh";
}

export function temperatureUnitSymbol(unit = "C") {
    return normalizeTemperatureUnit(unit) === "F" ? "°F" : "°C";
}

export function windUnitLabel(unit = "kmh") {
    return normalizeWindUnit(unit) === "mph" ? "mph" : "km/h";
}

export function convertTemperature(celsius, unit = "C") {
    if (!Number.isFinite(celsius)) {
        return NaN;
    }
    return normalizeTemperatureUnit(unit) === "F"
        ? (celsius * 9) / 5 + 32
        : celsius;
}

export function convertTemperatureDelta(deltaC, unit = "C") {
    if (!Number.isFinite(deltaC)) {
        return NaN;
    }
    return normalizeTemperatureUnit(unit) === "F" ? (deltaC * 9) / 5 : deltaC;
}

export function convertWindSpeed(kmh, unit = "kmh") {
    if (!Number.isFinite(kmh)) {
        return NaN;
    }
    return normalizeWindUnit(unit) === "mph" ? kmh * 0.621371 : kmh;
}

export function formatTemperature(celsius, unit = "C", decimals = 1) {
    const value = convertTemperature(celsius, unit);
    if (!Number.isFinite(value)) {
        return "—";
    }
    return `${value.toFixed(decimals)} ${temperatureUnitSymbol(unit)}`;
}

export function formatTemperatureDelta(
    deltaC,
    unit = "C",
    decimals = 1,
    includeSign = true,
) {
    const value = convertTemperatureDelta(deltaC, unit);
    if (!Number.isFinite(value)) {
        return "—";
    }
    const prefix = includeSign && value > 0 ? "+" : "";
    return `${prefix}${value.toFixed(decimals)} ${temperatureUnitSymbol(unit)}`;
}

export function formatWindSpeed(kmh, unit = "kmh", decimals = 0) {
    const value = convertWindSpeed(kmh, unit);
    if (!Number.isFinite(value)) {
        return "Unavailable";
    }
    return `${value.toFixed(decimals)} ${windUnitLabel(unit)}`;
}

function groupAlertPeriods(matches, type) {
    if (matches.length === 0) {
        return [];
    }
    const sorted = matches
        .slice()
        .sort((left, right) => left.timestamp - right.timestamp);
    const periods = [];
    let current = null;

    for (const match of sorted) {
        if (!current || match.timestamp - current.endTimestamp > HOUR_MS * 1.5) {
            if (current) {
                periods.push(current);
            }
            current = {
                type,
                severity: match.severity,
                startTimestamp: match.timestamp,
                endTimestamp: match.timestamp,
                hourCount: 1,
                peakTemperatureC: match.temperatureC,
                peakTimestamp: match.timestamp,
                peakRainProbability: match.precipitationProbability ?? null,
                peakWeatherCode: match.weatherCode ?? null,
            };
            continue;
        }
        current.endTimestamp = match.timestamp;
        current.hourCount += 1;
        if (match.severity === "high") {
            current.severity = "high";
        }
        if (
            (type === "hot" && match.temperatureC > current.peakTemperatureC) ||
            (type === "cold" && match.temperatureC < current.peakTemperatureC)
        ) {
            current.peakTemperatureC = match.temperatureC;
            current.peakTimestamp = match.timestamp;
        } else if (type === "rain") {
            const matchProb = match.precipitationProbability ?? -1;
            const currentProb = current.peakRainProbability ?? -1;
            if (matchProb > currentProb) {
                current.peakRainProbability = match.precipitationProbability;
                current.peakTimestamp = match.timestamp;
                current.peakTemperatureC = match.temperatureC;
            }
            if (
                Number.isInteger(match.weatherCode) &&
                (!Number.isInteger(current.peakWeatherCode) ||
                    match.weatherCode > current.peakWeatherCode)
            ) {
                current.peakWeatherCode = match.weatherCode;
            }
        }
    }
    if (current) {
        periods.push(current);
    }
    return periods;
}

export function detectForecastAlerts(forecast, thresholds = DEFAULT_ALERT_THRESHOLDS) {
    if (!Array.isArray(forecast) || forecast.length === 0) {
        return [];
    }
    const config = { ...DEFAULT_ALERT_THRESHOLDS, ...thresholds };
    const hotMatches = [];
    const coldMatches = [];
    const rainMatches = [];

    for (const item of forecast) {
        if (!item || !Number.isFinite(item.timestamp)) {
            continue;
        }
        if (Number.isFinite(item.temperatureC)) {
            if (item.temperatureC >= config.hotC) {
                hotMatches.push({
                    ...item,
                    severity:
                        item.temperatureC >= config.severeHotC ? "high" : "warning",
                });
            }
            if (item.temperatureC <= config.coldC) {
                coldMatches.push({
                    ...item,
                    severity:
                        item.temperatureC <= config.severeColdC ? "high" : "warning",
                });
            }
        }
        const hasHighRainChance =
            Number.isFinite(item.precipitationProbability) &&
            item.precipitationProbability >= config.rainProbability;
        const hasHeavyRainCode =
            Number.isInteger(item.weatherCode) &&
            HEAVY_RAIN_CODES.has(item.weatherCode);
        if (hasHighRainChance || hasHeavyRainCode) {
            const isSevere =
                (Number.isFinite(item.precipitationProbability) &&
                    item.precipitationProbability >= config.severeRainProbability) ||
                (Number.isInteger(item.weatherCode) &&
                    SEVERE_RAIN_CODES.has(item.weatherCode));
            rainMatches.push({
                ...item,
                severity: isSevere ? "high" : "warning",
            });
        }
    }

    return [
        ...groupAlertPeriods(hotMatches, "hot"),
        ...groupAlertPeriods(coldMatches, "cold"),
        ...groupAlertPeriods(rainMatches, "rain"),
    ].sort((left, right) => left.startTimestamp - right.startTimestamp);
}

export function compareForecasts(liveForecast, modelForecast) {
    if (!Array.isArray(liveForecast) || !Array.isArray(modelForecast)) {
        return {
            count: 0,
            points: [],
            meanDifferenceC: null,
            meanAbsoluteDifferenceC: null,
            maxAbsDifference: null,
            withinThresholdCount: 0,
            agreementPercent: 0,
            liveTrendC: null,
            modelTrendC: null,
        };
    }

    const modelByTimestamp = new Map();
    for (const item of modelForecast) {
        if (item && Number.isFinite(item.timestamp) && Number.isFinite(item.temperatureC)) {
            modelByTimestamp.set(item.timestamp, item);
        }
    }

    const points = [];
    for (const live of liveForecast) {
        if (!live || !Number.isFinite(live.timestamp) || !Number.isFinite(live.temperatureC)) {
            continue;
        }
        const model = modelByTimestamp.get(live.timestamp);
        if (!model) {
            continue;
        }
        const differenceC = model.temperatureC - live.temperatureC;
        points.push({
            timestamp: live.timestamp,
            liveC: live.temperatureC,
            modelC: model.temperatureC,
            differenceC,
            absDifferenceC: Math.abs(differenceC),
            precipitationProbability: live.precipitationProbability ?? null,
            weatherCode: live.weatherCode ?? null,
            windSpeedKmh: live.windSpeedKmh ?? null,
            relativeHumidity: live.relativeHumidity ?? null,
        });
    }

    points.sort((left, right) => left.timestamp - right.timestamp);
    if (points.length === 0) {
        return {
            count: 0,
            points: [],
            meanDifferenceC: null,
            meanAbsoluteDifferenceC: null,
            maxAbsDifference: null,
            withinThresholdCount: 0,
            agreementPercent: 0,
            liveTrendC: null,
            modelTrendC: null,
        };
    }

    const sumDiff = points.reduce((sum, point) => sum + point.differenceC, 0);
    const sumAbs = points.reduce((sum, point) => sum + point.absDifferenceC, 0);
    const maxAbsDifference = points.reduce(
        (best, point) =>
            point.absDifferenceC > best.absDifferenceC ? point : best,
        points[0],
    );
    const withinThresholdCount = points.filter(
        (point) => point.absDifferenceC <= 1.5,
    ).length;

    return {
        count: points.length,
        points,
        meanDifferenceC: sumDiff / points.length,
        meanAbsoluteDifferenceC: sumAbs / points.length,
        maxAbsDifference,
        withinThresholdCount,
        agreementPercent: (withinThresholdCount / points.length) * 100,
        liveTrendC: points[points.length - 1].liveC - points[0].liveC,
        modelTrendC: points[points.length - 1].modelC - points[0].modelC,
    };
}

export function buildComparisonSummary(comparison, tempUnit = "C", formatTime = null) {
    if (!comparison || comparison.count === 0) {
        return [
            "Load a live Open-Meteo forecast with at least 48 recent hourly observations to compare it against the local baseline.",
        ];
    }

    const bias = comparison.meanDifferenceC;
    const mad = comparison.meanAbsoluteDifferenceC;
    const max = comparison.maxAbsDifference;
    const timeLabel = formatTime
        ? formatTime(max.timestamp)
        : new Date(max.timestamp).toISOString();

    let biasSentence;
    if (Math.abs(bias) < 0.3) {
        biasSentence = `Across ${comparison.count} matching hours, the local model tracks Open-Meteo closely with minimal average bias (${formatTemperatureDelta(bias, tempUnit, 2, true)}) and a mean absolute difference of ${formatTemperatureDelta(mad, tempUnit, 2, false)}.`;
    } else if (bias > 0) {
        biasSentence = `Across ${comparison.count} matching hours, the local model runs ${formatTemperatureDelta(bias, tempUnit, 2, false)} warmer on average than Open-Meteo (mean absolute difference ${formatTemperatureDelta(mad, tempUnit, 2, false)}).`;
    } else {
        biasSentence = `Across ${comparison.count} matching hours, the local model runs ${formatTemperatureDelta(Math.abs(bias), tempUnit, 2, false)} cooler on average than Open-Meteo (mean absolute difference ${formatTemperatureDelta(mad, tempUnit, 2, false)}).`;
    }

    const peakDirection = max.differenceC >= 0 ? "higher" : "lower";
    let driverHint = "";
    if (
        Number.isFinite(max.precipitationProbability) &&
        max.precipitationProbability >= 50
    ) {
        driverHint = ` That gap coincides with a ${Math.round(max.precipitationProbability)}% rain chance (${weatherConditionLabel(max.weatherCode).toLowerCase()}), which atmospheric models account for via cloud cover and fronts.`;
    } else if (
        Math.abs(comparison.liveTrendC - comparison.modelTrendC) >= 2
    ) {
        driverHint = ` Over the window, Open-Meteo shifts by ${formatTemperatureDelta(comparison.liveTrendC, tempUnit, 1, true)} while the local trend shifts by ${formatTemperatureDelta(comparison.modelTrendC, tempUnit, 1, true)}.`;
    }

    const peakSentence = `The largest gap is ${formatTemperatureDelta(max.absDifferenceC, tempUnit, 2, false)} at ${timeLabel}, where the local model predicts ${formatTemperature(max.modelC, tempUnit, 1)} (${peakDirection}) vs. ${formatTemperature(max.liveC, tempUnit, 1)} from Open-Meteo.${driverHint}`;

    const methodSentence =
        "Why they differ: Open-Meteo blends numerical weather prediction (atmospheric pressure, fronts, wind advection, and cloud cover), whereas the local model fits a 72-hour linear trend plus hour-of-day temperature seasonality from past observations alone.";

    return [biasSentence, peakSentence, methodSentence];
}
