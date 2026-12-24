import {
    backtestTemperature,
    buildComparisonSummary,
    cleanObservations,
    compareForecasts,
    convertTemperature,
    convertTemperatureDelta,
    convertWindSpeed,
    detectForecastAlerts,
    forecastTemperature,
    locationFromMetadata,
    parseOpenMeteoCsv,
    parseOpenMeteoResponse,
} from "../web/weather-core.js";

const HOUR_MS = 60 * 60 * 1000;

function assertEqual(actual, expected, message = "") {
    if (!Object.is(actual, expected)) {
        throw new Error(
            `${message ? `${message}: ` : ""}Expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
        );
    }
}

function assertClose(actual, expected, tolerance = 1e-6, message = "") {
    if (
        typeof actual !== "number" ||
        !Number.isFinite(actual) ||
        Math.abs(actual - expected) > tolerance
    ) {
        throw new Error(
            `${message ? `${message}: ` : ""}Expected ${expected} ± ${tolerance}, got ${actual}`,
        );
    }
}

function assertOk(condition, message = "Assertion failed") {
    if (!condition) {
        throw new Error(message);
    }
}

function assertThrows(fn, expectedSubstring, message = "") {
    let threw = false;
    try {
        fn();
    } catch (error) {
        threw = true;
        if (
            expectedSubstring &&
            !String(error.message).includes(expectedSubstring)
        ) {
            throw new Error(
                `${message ? `${message}: ` : ""}Expected error containing "${expectedSubstring}", got "${error.message}"`,
            );
        }
    }
    if (!threw) {
        throw new Error(
            `${message ? `${message}: ` : ""}Expected function to throw`,
        );
    }
}

function makeHourlyRecords(count, valueFn, startIso = "2026-01-01T00:00:00Z") {
    const startMs = Date.parse(startIso);
    return Array.from({ length: count }, (_, index) => ({
        timestamp: new Date(startMs + index * HOUR_MS).toISOString(),
        temperatureC: valueFn(index),
    }));
}

function makeHourlyObservations(count, valueFn, startIso = "2026-01-01T00:00:00Z") {
    const startMs = Date.parse(startIso);
    return Array.from({ length: count }, (_, index) => ({
        timestamp: startMs + index * HOUR_MS,
        temperatureC: valueFn(index),
    }));
}

const tests = [
    {
        name: "CSV parsing supports Open-Meteo metadata header, BOM, and temperature_2m (°C)",
        run() {
            const csv = [
                "\uFEFFlatitude,longitude,elevation,timezone",
                "52.5126,13.4195,38,GMT",
                "",
                "time,temperature_2m (°C)",
                "2026-12-22T00:00,4.9",
                "2026-12-22T01:00,4.5",
            ].join("\r\n");

            const parsed = parseOpenMeteoCsv(csv);
            assertEqual(parsed.metadata.latitude, "52.5126");
            assertEqual(parsed.metadata.longitude, "13.4195");
            assertEqual(locationFromMetadata(parsed.metadata), "52.5126, 13.4195");
            assertEqual(parsed.records.length, 2);
            assertEqual(parsed.records[0].timestamp, "2026-12-22T00:00");
            assertEqual(parsed.records[0].temperatureC, "4.9");
            assertEqual(parsed.records[1].temperatureC, "4.5");
        },
    },
    {
        name: "CSV parsing supports timestamp/temperature_c columns and quoted fields",
        run() {
            const csv = [
                'note,timestamp,temperature_c',
                '"Berlin, DE",2026-01-01T00:00Z,"12.3"',
                '"Berlin, DE",2026-01-01T01:00Z,"13.1"',
            ].join("\n");

            const parsed = parseOpenMeteoCsv(csv);
            assertEqual(parsed.records.length, 2);
            assertEqual(parsed.records[0].timestamp, "2026-01-01T00:00Z");
            assertEqual(parsed.records[0].temperatureC, "12.3");
        },
    },
    {
        name: "CSV parsing rejects empty CSV, missing required columns, and unclosed quotes",
        run() {
            assertThrows(() => parseOpenMeteoCsv("   \n  "), "empty");
            assertThrows(
                () => parseOpenMeteoCsv("time,humidity\n2026-01-01T00:00,80"),
                "temperature_2m",
            );
            assertThrows(
                () => parseOpenMeteoCsv('time,temperature_c\n"2026-01-01T00:00,4.0'),
                "unclosed quoted field",
            );
        },
    },
    {
        name: "cleanObservations removes invalid rows and deduplicates same-hour entries (last wins)",
        run() {
            const baseRecords = makeHourlyRecords(50, (i) => 10 + (i % 5));
            const records = [
                { timestamp: "not-a-date", temperatureC: "12.0" },
                { timestamp: "2026-01-01T00:00:00Z", temperatureC: "" },
                { timestamp: "2026-01-01T00:00:00Z", temperatureC: "NaN" },
                { timestamp: "2026-01-01T00:00:00Z", temperatureC: "-95" },
                { timestamp: "2026-01-01T00:00:00Z", temperatureC: "65" },
                baseRecords[0],
                { timestamp: "2026-01-01T00:30:00Z", temperatureC: "18.5" },
                ...baseRecords.slice(1),
            ];

            const cleaned = cleanObservations(records);
            assertEqual(cleaned.metrics.rowsReceived, records.length);
            assertEqual(cleaned.metrics.invalidRows, 5);
            assertEqual(cleaned.metrics.duplicateRows, 1);
            assertEqual(cleaned.metrics.rowsSaved, 50);
            assertClose(cleaned.observations[0].temperatureC, 18.5, 1e-6);
        },
    },
    {
        name: "cleanObservations rejects datasets with fewer than 48 valid hourly rows",
        run() {
            const records = makeHourlyRecords(47, (i) => 5 + i * 0.1);
            assertThrows(
                () => cleanObservations(records),
                "At least 48 valid hourly observations",
            );
        },
    },
    {
        name: "cleanObservations linearly fills gaps up to 3 consecutive missing hours",
        run() {
            // Build 52 hours (10..35.5 °C), drop 1 hour (index 5) and 3 consecutive hours (indices 20, 21, 22).
            const all = makeHourlyRecords(52, (i) => 10 + i * 0.5);
            const dropped = new Set([5, 20, 21, 22]);
            const records = all.filter((_, index) => !dropped.has(index));

            const cleaned = cleanObservations(records);
            assertEqual(cleaned.metrics.missingHourRows, 4);
            assertEqual(cleaned.metrics.filledMissingRows, 4);
            assertEqual(cleaned.metrics.unresolvedMissingRows, 0);
            assertEqual(cleaned.metrics.rowsSaved, 52);
            assertClose(cleaned.observations[5].temperatureC, 12.5, 1e-6);
            assertClose(cleaned.observations[20].temperatureC, 20.0, 1e-6);
            assertClose(cleaned.observations[21].temperatureC, 20.5, 1e-6);
            assertClose(cleaned.observations[22].temperatureC, 21.0, 1e-6);
        },
    },
    {
        name: "cleanObservations rejects gaps longer than 3 consecutive missing hours",
        run() {
            const all = makeHourlyRecords(60, (i) => 10 + i * 0.1);
            const dropped = new Set([10, 11, 12, 13]);
            const records = all.filter((_, index) => !dropped.has(index));

            assertThrows(
                () => cleanObservations(records),
                "only gaps up to 3 consecutive hours can be filled",
            );
        },
    },
    {
        name: "forecastTemperature recovers linear trend plus 24-hour seasonality",
        run() {
            const seasonalOffset = (hour) =>
                Math.cos(((hour - 11.5) / 24) * 2 * Math.PI) * 4;
            const observations = makeHourlyObservations(
                72,
                (index) => 12 + 0.1 * index + seasonalOffset(index % 24),
            );

            const forecast = forecastTemperature(observations, 24);
            assertEqual(forecast.length, 24);
            for (let step = 0; step < 24; step += 1) {
                const index = 72 + step;
                const expected = 12 + 0.1 * index + seasonalOffset(index % 24);
                assertClose(
                    forecast[step].temperatureC,
                    expected,
                    1e-6,
                    `Hour ${step}`,
                );
                assertEqual(
                    forecast[step].timestamp,
                    observations[71].timestamp + (step + 1) * HOUR_MS,
                );
            }
        },
    },
    {
        name: "forecastTemperature validates horizon and observation count",
        run() {
            const validObs = makeHourlyObservations(48, (i) => 10 + i * 0.1);
            assertThrows(() => forecastTemperature(validObs, 0), "between 1 and 72");
            assertThrows(() => forecastTemperature(validObs, 73), "between 1 and 72");
            assertThrows(
                () => forecastTemperature(validObs.slice(0, 47), 24),
                "At least 48 hourly observations",
            );
            const withNaN = validObs.slice();
            withNaN[5] = { ...withNaN[5], temperatureC: NaN };
            assertThrows(
                () => forecastTemperature(withNaN, 24),
                "missing temperatures",
            );
        },
    },
    {
        name: "backtestTemperature computes MAE, RMSE, and seasonal-naive MAE on 24h holdout",
        run() {
            assertThrows(
                () => backtestTemperature(makeHourlyObservations(71, () => 15)),
                "At least 72 hourly observations",
            );

            // Constant 20°C for 72h, then 22°C for last 24h -> model predicts 20°C, error = -2°C.
            const observations = makeHourlyObservations(96, (i) =>
                i < 72 ? 20 : 22,
            );
            const result = backtestTemperature(observations);
            assertClose(result.mae, 2.0, 1e-6, "MAE");
            assertClose(result.rmse, 2.0, 1e-6, "RMSE");
            assertClose(result.seasonalNaiveMae, 2.0, 1e-6, "Seasonal naive MAE");
        },
    },
    {
        name: "parseOpenMeteoResponse splits observations/forecast and extracts weather details",
        run() {
            const now = Date.parse("2026-06-01T12:00:00Z");
            const totalHours = 72;
            const start = now - 47 * HOUR_MS;
            const times = Array.from({ length: totalHours }, (_, i) =>
                new Date(start + i * HOUR_MS).toISOString().slice(0, 16),
            );
            const payload = {
                latitude: 13.0827,
                longitude: 80.2707,
                timezone: "UTC",
                hourly: {
                    time: times,
                    temperature_2m: times.map((_, i) => 28 + (i % 6)),
                    relative_humidity_2m: times.map(() => 75),
                    precipitation_probability: times.map((_, i) => (i >= 48 ? 80 : 10)),
                    wind_speed_10m: times.map(() => 18.5),
                    weather_code: times.map((_, i) => (i >= 48 ? 63 : 1)),
                },
            };

            const parsed = parseOpenMeteoResponse(payload, 24, now);
            assertEqual(parsed.observations.length, 48);
            assertEqual(parsed.forecast.length, 24);
            assertEqual(parsed.forecast[0].relativeHumidity, 75);
            assertEqual(parsed.forecast[0].precipitationProbability, 80);
            assertEqual(parsed.forecast[0].windSpeedKmh, 18.5);
            assertEqual(parsed.forecast[0].weatherCode, 63);
            assertEqual(parsed.metadata.location, "13.0827, 80.2707");
        },
    },
    {
        name: "Unit conversions handle °C/°F, deltas, and km/h to mph",
        run() {
            assertClose(convertTemperature(0, "F"), 32, 1e-6);
            assertClose(convertTemperature(25, "F"), 77, 1e-6);
            assertClose(convertTemperatureDelta(2, "F"), 3.6, 1e-6);
            assertClose(convertWindSpeed(100, "mph"), 62.1371, 1e-4);
            assertClose(convertWindSpeed(50, "kmh"), 50, 1e-6);
        },
    },
    {
        name: "detectForecastAlerts groups contiguous hot, cold, and heavy rain periods",
        run() {
            const start = Date.parse("2026-07-10T00:00:00Z");
            const forecast = [
                { timestamp: start, temperatureC: 31, precipitationProbability: 10, weatherCode: 0 },
                { timestamp: start + HOUR_MS, temperatureC: 36, precipitationProbability: 20, weatherCode: 1 },
                { timestamp: start + 2 * HOUR_MS, temperatureC: 24, precipitationProbability: 75, weatherCode: 63 },
                { timestamp: start + 3 * HOUR_MS, temperatureC: 22, precipitationProbability: 90, weatherCode: 95 },
                { timestamp: start + 4 * HOUR_MS, temperatureC: -1, precipitationProbability: 15, weatherCode: 71 },
            ];

            const alerts = detectForecastAlerts(forecast);
            assertEqual(alerts.length, 3);
            assertEqual(alerts[0].type, "hot");
            assertEqual(alerts[0].severity, "high");
            assertEqual(alerts[0].hourCount, 2);
            assertEqual(alerts[0].peakTemperatureC, 36);

            assertEqual(alerts[1].type, "rain");
            assertEqual(alerts[1].severity, "high");
            assertEqual(alerts[1].hourCount, 2);
            assertEqual(alerts[1].peakRainProbability, 90);

            assertEqual(alerts[2].type, "cold");
            assertEqual(alerts[2].severity, "warning");
            assertEqual(alerts[2].hourCount, 1);
            assertEqual(alerts[2].peakTemperatureC, -1);
        },
    },
    {
        name: "compareForecasts and buildComparisonSummary explain bias and divergence",
        run() {
            const start = Date.parse("2026-08-01T00:00:00Z");
            const live = [
                { timestamp: start, temperatureC: 20, precipitationProbability: 10, weatherCode: 1 },
                { timestamp: start + HOUR_MS, temperatureC: 19, precipitationProbability: 80, weatherCode: 65 },
            ];
            const model = [
                { timestamp: start, temperatureC: 21 },
                { timestamp: start + HOUR_MS, temperatureC: 23 },
            ];

            const comparison = compareForecasts(live, model);
            assertEqual(comparison.count, 2);
            assertClose(comparison.meanDifferenceC, 2.5, 1e-6);
            assertClose(comparison.meanAbsoluteDifferenceC, 2.5, 1e-6);
            assertClose(comparison.maxAbsDifference.absDifferenceC, 4.0, 1e-6);
            assertEqual(comparison.withinThresholdCount, 1);

            const summary = buildComparisonSummary(comparison, "C");
            assertOk(summary.length === 3, "Expected 3 summary paragraphs");
            assertOk(summary[0].includes("warmer"), "Expected bias explanation");
            assertOk(summary[1].includes("80% rain chance"), "Expected rain driver explanation");
        },
    },
];

export function runTests() {
    const results = [];
    for (const testCase of tests) {
        try {
            testCase.run();
            results.push({ name: testCase.name, passed: true, error: null });
        } catch (error) {
            results.push({
                name: testCase.name,
                passed: false,
                error: error?.message || String(error),
            });
        }
    }
    return {
        total: results.length,
        passed: results.filter((item) => item.passed).length,
        failed: results.filter((item) => !item.passed).length,
        results,
    };
}

const isNodeMain =
    typeof process !== "undefined" &&
    Array.isArray(process.argv) &&
    process.argv[1] &&
    import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/"));

if (isNodeMain) {
    const report = runTests();
    for (const item of report.results) {
        if (item.passed) {
            console.log(`PASS: ${item.name}`);
        } else {
            console.error(`FAIL: ${item.name} -> ${item.error}`);
        }
    }
    console.log(`\n${report.passed}/${report.total} JavaScript tests passed.`);
    if (report.failed > 0) {
        process.exitCode = 1;
    }
}
