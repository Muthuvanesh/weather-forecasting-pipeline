import {
    backtestTemperature,
    cleanObservations,
    forecastTemperature,
    locationFromMetadata,
    parseOpenMeteoCsv,
    parseOpenMeteoResponse,
} from "./weather-core.js";

const API_URL = "https://api.open-meteo.com/v1/forecast";
const GEOCODING_URL = "https://geocoding-api.open-meteo.com/v1/search";
const CACHE_MS = 15 * 60 * 1000;
const DB_NAME = "weather-forecast-browser";
const DB_VERSION = 1;
const HOUR_MS = 60 * 60 * 1000;

const byId = (id) => document.getElementById(id);
const elements = {
    liveChart: byId("live-chart"),
    modelChart: byId("model-chart"),
    liveInsights: byId("live-insights"),
    modelInsights: byId("model-insights"),
    notice: byId("notice"),
    errorNotice: byId("error-notice"),
    tooltip: byId("chart-tooltip"),
    connectionStatus: byId("connection-status"),
};

const state = {
    observations: [],
    liveData: null,
    runInfo: null,
    runs: [],
    cache: new Map(),
    chartViews: {},
    database: null,
    selectedSource: "live",
    locationName: "Berlin, Germany",
};

const svgNamespace = "http://www.w3.org/2000/svg";

function openDatabase() {
    if (state.database) {
        return Promise.resolve(state.database);
    }

    return new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, DB_VERSION);
        request.onupgradeneeded = () => {
            const database = request.result;
            if (!database.objectStoreNames.contains("runs")) {
                const store = database.createObjectStore("runs", {
                    keyPath: "runId",
                });
                store.createIndex("processedAt", "processedAt");
            }
        };
        request.onsuccess = () => {
            state.database = request.result;
            state.database.onversionchange = () => state.database.close();
            resolve(state.database);
        };
        request.onerror = () => {
            reject(request.error || new Error("Could not open browser history storage."));
        };
    });
}

function runTransaction(storeName, mode, operation) {
    return openDatabase().then(
        (database) =>
            new Promise((resolve, reject) => {
                const transaction = database.transaction(storeName, mode);
                const request = operation(transaction.objectStore(storeName));
                let result;
                request.onsuccess = () => {
                    result = request.result;
                };
                request.onerror = () => {
                    reject(request.error || new Error("Browser storage request failed."));
                };
                transaction.oncomplete = () => resolve(result);
                transaction.onerror = () => {
                    reject(
                        transaction.error ||
                            new Error("Could not complete the browser storage transaction."),
                    );
                };
                transaction.onabort = () => {
                    reject(
                        transaction.error ||
                            new Error("Browser storage transaction was cancelled."),
                    );
                };
            }),
    );
}

async function seedExistingHistory() {
    const storedCount = await runTransaction("runs", "readonly", (store) =>
        store.count(),
    );
    if (storedCount > 0) {
        return;
    }

    const response = await fetch("./history-seed.json");
    if (!response.ok) {
        throw new Error(`Could not load migrated run history (HTTP ${response.status}).`);
    }
    const seed = await response.json();
    if (!Array.isArray(seed.runs)) {
        throw new Error("The migrated run history has an invalid format.");
    }

    const database = await openDatabase();
    await new Promise((resolve, reject) => {
        const transaction = database.transaction("runs", "readwrite");
        const store = transaction.objectStore("runs");
        for (const run of seed.runs) {
            store.put(run);
        }
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => {
            reject(
                transaction.error ||
                    new Error("Could not migrate the saved pipeline history."),
            );
        };
        transaction.onabort = () => {
            reject(
                transaction.error ||
                    new Error("History migration was cancelled."),
            );
        };
    });
}

async function loadRuns() {
    const runs = await runTransaction("runs", "readonly", (store) => store.getAll());
    return runs.sort(
        (left, right) =>
            Date.parse(right.processedAt) - Date.parse(left.processedAt),
    );
}

async function saveRun(run) {
    await runTransaction("runs", "readwrite", (store) => store.put(run));
}

function newRunId() {
    if (globalThis.crypto?.randomUUID) {
        return globalThis.crypto.randomUUID().replaceAll("-", "");
    }
    return `${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
}

function formatLocalTime(timestamp, includeYear = true) {
    const date = new Date(timestamp);
    if (!Number.isFinite(date.getTime())) {
        return "Unknown time";
    }
    const dateText = new Intl.DateTimeFormat("en-GB", {
        day: "2-digit",
        month: "short",
        ...(includeYear ? { year: "numeric" } : {}),
    }).format(date);
    const timeText = new Intl.DateTimeFormat("en-GB", {
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
        timeZoneName: "short",
    }).format(date);
    return `${dateText}, ${timeText}`;
}

function formatChartTime(timestamp) {
    return new Intl.DateTimeFormat("en-GB", {
        day: "2-digit",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
    }).format(new Date(timestamp));
}

function showNotice(message, isError = false) {
    elements.notice.hidden = isError || !message;
    elements.errorNotice.hidden = !isError || !message;
    if (isError) {
        elements.errorNotice.textContent = message;
    } else {
        elements.notice.textContent = message;
    }
}

function setConnectionStatus(message, ready = false) {
    elements.connectionStatus.textContent = message;
    elements.connectionStatus.previousElementSibling.classList.toggle(
        "is-ready",
        ready,
    );
}

function selectedHorizon() {
    return Number(byId("horizon").value);
}

function validateLocation() {
    const latitude = Number(byId("latitude").value);
    const longitude = Number(byId("longitude").value);
    if (
        !Number.isFinite(latitude) ||
        latitude < -90 ||
        latitude > 90 ||
        !Number.isFinite(longitude) ||
        longitude < -180 ||
        longitude > 180
    ) {
        throw new Error("Enter a latitude from -90 to 90 and longitude from -180 to 180.");
    }
    return { latitude, longitude };
}

function formatGeocodingResult(location) {
    return [
        location.name,
        location.admin1 && location.admin1 !== location.name ? location.admin1 : "",
        location.country,
    ]
        .filter(Boolean)
        .join(", ");
}

async function searchLocations() {
    const query = byId("location-search").value.trim();
    if (query.length < 2) {
        showNotice("Enter at least two characters to search for a place.", true);
        return;
    }

    const button = byId("location-search-button");
    const resultsList = byId("location-results");
    button.disabled = true;
    button.textContent = "Searching…";
    resultsList.replaceChildren();
    resultsList.hidden = true;
    showNotice("");
    try {
        const parameters = new URLSearchParams({
            name: query,
            count: "5",
            language: "en",
            format: "json",
        });
        const response = await fetch(`${GEOCODING_URL}?${parameters.toString()}`);
        if (!response.ok) {
            throw new Error(`Open-Meteo geocoding returned HTTP ${response.status}.`);
        }
        const payload = await response.json();
        if (payload?.error) {
            throw new Error(payload.reason || "Open-Meteo could not search for that place.");
        }
        const matches = Array.isArray(payload?.results)
            ? payload.results.filter(
                  (item) =>
                      typeof item.name === "string" &&
                      Number.isFinite(Number(item.latitude)) &&
                      Number.isFinite(Number(item.longitude)),
              )
            : [];
        if (matches.length === 0) {
            showNotice(`No places found for "${query}". Try another spelling.`, true);
            return;
        }

        for (const match of matches) {
            const item = document.createElement("li");
            const resultButton = document.createElement("button");
            resultButton.type = "button";
            resultButton.className = "location-result";
            resultButton.textContent = `${formatGeocodingResult(match)} · ${Number(match.latitude).toFixed(3)}, ${Number(match.longitude).toFixed(3)}`;
            resultButton.addEventListener("click", async () => {
                state.locationName = formatGeocodingResult(match);
                byId("latitude").value = String(match.latitude);
                byId("longitude").value = String(match.longitude);
                byId("location-search").value = state.locationName;
                resultsList.hidden = true;
                state.chartViews = {};
                await runLiveForecast(true);
            });
            item.append(resultButton);
            resultsList.append(item);
        }
        resultsList.hidden = false;
        showNotice(`Choose a location for "${query}".`);
    } catch (error) {
        showNotice(`Could not search for this location: ${error.message}`, true);
    } finally {
        button.disabled = false;
        button.textContent = "Search";
    }
}

async function fetchLiveForecast(force = false) {
    const { latitude, longitude } = validateLocation();
    const horizonHours = selectedHorizon();
    const cacheKey = `${latitude}:${longitude}:${horizonHours}`;
    const cached = state.cache.get(cacheKey);
    if (!force && cached && Date.now() - cached.cachedAt < CACHE_MS) {
        return cached.forecast;
    }

    const currentUtcHour = new Date().getUTCHours();
    const forecastDays = Math.ceil((horizonHours + currentUtcHour) / 24);
    const parameters = new URLSearchParams({
        latitude: String(latitude),
        longitude: String(longitude),
        hourly: "temperature_2m",
        past_days: "7",
        forecast_days: String(forecastDays),
        timezone: "UTC",
        temperature_unit: "celsius",
    });
    const response = await fetch(`${API_URL}?${parameters.toString()}`);
    if (!response.ok) {
        throw new Error(`Open-Meteo returned HTTP ${response.status}.`);
    }
    let payload;
    try {
        payload = await response.json();
    } catch (error) {
        throw new Error(`Open-Meteo returned invalid JSON: ${error.message}`);
    }

    const forecast = parseOpenMeteoResponse(payload, horizonHours);
    forecast.metadata.displayLocation =
        state.locationName || forecast.metadata.location;
    state.cache.set(cacheKey, { forecast, cachedAt: Date.now() });
    return forecast;
}

function metricsForLiveObservations(observations) {
    return {
        rowsReceived: observations.length,
        rowsSaved: observations.length,
        invalidRows: 0,
        duplicateRows: 0,
        missingHourRows: 0,
        filledMissingRows: 0,
        unresolvedMissingRows: 0,
    };
}

function normalizeStoredObservations(observations) {
    if (!Array.isArray(observations)) {
        throw new Error("Saved run observations have an invalid format.");
    }
    const normalized = observations.map((item) => ({
        timestamp:
            typeof item.timestamp === "number"
                ? item.timestamp
                : Date.parse(item.timestamp),
        temperatureC: Number(item.temperatureC),
    }));
    if (
        normalized.some(
            (item) =>
                !Number.isFinite(item.timestamp) ||
                !Number.isFinite(item.temperatureC),
        )
    ) {
        throw new Error("Saved run contains an invalid timestamp or temperature.");
    }
    return normalized.sort((left, right) => left.timestamp - right.timestamp);
}

async function persistRun({
    source,
    location,
    observations,
    metrics,
    processedAt = new Date().toISOString(),
}) {
    const run = {
        runId: newRunId(),
        source,
        location,
        processedAt,
        metrics,
        observations,
    };
    await saveRun(run);
    state.runs = await loadRuns();
    state.runInfo = run;
    state.observations = observations;
    return run;
}

async function loadLatestSavedRun() {
    state.runs = await loadRuns();
    const run = state.runs.find(
        (item) => Array.isArray(item.observations) && item.observations.length > 0,
    );
    if (!run) {
        throw new Error("No saved observations are available. Load a CSV or sample first.");
    }
    state.runInfo = run;
    state.observations = normalizeStoredObservations(run.observations);
    state.liveData = null;
    state.selectedSource = "saved";
    document.querySelector('input[name="source"][value="saved"]').checked = true;
    updateSourceControls();
    renderDashboard();
    showNotice(`Loaded ${run.observations.length} saved hourly observations.`);
}

async function processCsvText(text, source) {
    const parsed = parseOpenMeteoCsv(text);
    const cleaned = cleanObservations(parsed.records);
    const location = locationFromMetadata(parsed.metadata);
    const run = await persistRun({
        source,
        location,
        observations: cleaned.observations,
        metrics: cleaned.metrics,
    });
    state.liveData = null;
    state.selectedSource = "saved";
    document.querySelector('input[name="source"][value="saved"]').checked = true;
    updateSourceControls();
    renderDashboard();
    showNotice(
        `Pipeline completed for ${run.location}: ${run.metrics.rowsSaved} clean hourly records saved.`,
    );
}

async function loadSampleCsv() {
    const response = await fetch("./sample.csv");
    if (!response.ok) {
        throw new Error(`Could not load the bundled sample (HTTP ${response.status}).`);
    }
    await processCsvText(await response.text(), "Bundled Open-Meteo sample");
}

async function runLiveForecast(force = false) {
    const button = byId("refresh-button");
    button.disabled = true;
    button.textContent = "Fetching live forecast…";
    setConnectionStatus("Connecting to Open-Meteo…");
    showNotice("");
    try {
        const result = await fetchLiveForecast(force);
        state.liveData = result;
        state.selectedSource = "live";
        state.observations = result.observations;
        document.querySelector('input[name="source"][value="live"]').checked = true;
        updateSourceControls();

        const savedFetch = state.runs.some(
            (run) =>
                run.source === "Open-Meteo live API" &&
                run.processedAt === result.fetchedAt,
        );
        if (!savedFetch) {
            try {
                await persistRun({
                    source: "Open-Meteo live API",
                    location: result.metadata.displayLocation,
                    observations: result.observations,
                    metrics: metricsForLiveObservations(result.observations),
                    processedAt: result.fetchedAt,
                });
            } catch (error) {
                showNotice(
                    `Live forecast loaded, but browser history could not be saved: ${error.message}`,
                    true,
                );
            }
        }

        setConnectionStatus("Live API connected", true);
        renderDashboard();
        if (!elements.errorNotice.hidden) {
            return;
        }
        showNotice(
            `Live forecast loaded for ${result.metadata.displayLocation}. Data is current as of ${formatLocalTime(result.fetchedAt)}.`,
        );
    } catch (error) {
        setConnectionStatus("Live API unavailable");
        renderDashboard();
        showNotice(
            `Live API forecast is unavailable: ${error.message}. Saved observations remain available in the Model forecast tab.`,
            true,
        );
    } finally {
        button.disabled = false;
        button.textContent = "Refresh live forecast";
    }
}

function updateSourceControls() {
    const live = state.selectedSource === "live";
    byId("live-controls").hidden = !live;
    byId("csv-controls").hidden = live;
}

function setText(id, value) {
    byId(id).textContent = value;
}

function renderRunStrip() {
    const observations = state.observations;
    const run = state.runInfo;
    if (!run || observations.length === 0) {
        setText("run-location", "—");
        setText("run-count", "—");
        setText("run-last-time", "—");
        setText("run-id", "—");
        return;
    }
    const last = observations[observations.length - 1];
    setText("run-location", run.location);
    setText("run-count", `${observations.length.toLocaleString()} hourly records`);
    setText("run-last-time", formatLocalTime(last.timestamp));
    setText("run-id", run.runId.slice(0, 12));
}

function renderTopMetrics(modelForecast, backtest) {
    const currentForecast = state.liveData
        ? state.liveData.forecast
        : modelForecast;
    const lastObservation = state.observations.at(-1);
    setText(
        "metric-latest",
        lastObservation ? `${lastObservation.temperatureC.toFixed(1)} °C` : "—",
    );
    if (currentForecast.length === 0) {
        setText("metric-average", "—");
        setText("metric-range", "—");
    } else {
        const temperatures = currentForecast.map((item) => item.temperatureC);
        const average =
            temperatures.reduce((sum, value) => sum + value, 0) / temperatures.length;
        setText("metric-average", `${average.toFixed(1)} °C`);
        setText(
            "metric-range",
            `${Math.min(...temperatures).toFixed(1)} / ${Math.max(...temperatures).toFixed(1)} °C`,
        );
    }
    setText("metric-mae", backtest ? `${backtest.mae.toFixed(2)} °C` : "Need 72+ hours");
}

function renderForecastInsights(target, forecast) {
    target.replaceChildren();
    if (!forecast.length) {
        return;
    }
    const low = forecast.reduce(
        (best, item) => (item.temperatureC < best.temperatureC ? item : best),
        forecast[0],
    );
    const high = forecast.reduce(
        (best, item) => (item.temperatureC > best.temperatureC ? item : best),
        forecast[0],
    );
    const first = forecast[0];
    const last = forecast[forecast.length - 1];
    const items = [
        {
            label: "Forecast low",
            value: `${low.temperatureC.toFixed(1)} °C`,
            detail: `Expected ${formatLocalTime(low.timestamp)}`,
        },
        {
            label: "Forecast high",
            value: `${high.temperatureC.toFixed(1)} °C`,
            detail: `Expected ${formatLocalTime(high.timestamp)}`,
        },
        {
            label: "Change, first to last",
            value: `${(last.temperatureC - first.temperatureC >= 0 ? "+" : "")}${(last.temperatureC - first.temperatureC).toFixed(1)} °C`,
            detail: `${formatLocalTime(first.timestamp)} to ${formatLocalTime(last.timestamp)}`,
        },
    ];
    for (const item of items) {
        const card = document.createElement("article");
        card.className = "insight-card";
        const label = document.createElement("span");
        label.textContent = item.label;
        const value = document.createElement("strong");
        value.textContent = item.value;
        const detail = document.createElement("small");
        detail.textContent = item.detail;
        card.append(label, value, detail);
        target.append(card);
    }
}

function renderDailyTemperatureSummary(target, forecast) {
    const section = target.closest(".daily-summary");
    target.replaceChildren();
    section.hidden = forecast.length === 0;
    if (forecast.length === 0) {
        return;
    }

    const days = new Map();
    for (const point of forecast) {
        const date = new Date(point.timestamp);
        const key = `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
        let day = days.get(key);
        if (!day) {
            day = {
                timestamp: point.timestamp,
                count: 0,
                total: 0,
                low: point,
                high: point,
            };
            days.set(key, day);
        }
        day.count += 1;
        day.total += point.temperatureC;
        if (point.temperatureC < day.low.temperatureC) {
            day.low = point;
        }
        if (point.temperatureC > day.high.temperatureC) {
            day.high = point;
        }
    }

    const formatDate = new Intl.DateTimeFormat("en-GB", {
        weekday: "short",
        day: "2-digit",
        month: "short",
        year: "numeric",
    });
    const formatTime = new Intl.DateTimeFormat("en-GB", {
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
    });
    appendTable(
        target,
        ["Date (local)", "Low", "Low at", "Average", "High", "High at", "Range"],
        [...days.values()].map((day) => [
            formatDate.format(new Date(day.timestamp)),
            `${day.low.temperatureC.toFixed(1)} °C`,
            formatTime.format(new Date(day.low.timestamp)),
            `${(day.total / day.count).toFixed(1)} °C`,
            `${day.high.temperatureC.toFixed(1)} °C`,
            formatTime.format(new Date(day.high.timestamp)),
            `${(day.high.temperatureC - day.low.temperatureC).toFixed(1)} °C`,
        ]),
    );
}

function svgElement(name, attributes = {}, text = "") {
    const element = document.createElementNS(svgNamespace, name);
    for (const [key, value] of Object.entries(attributes)) {
        element.setAttribute(key, String(value));
    }
    if (text) {
        element.textContent = text;
    }
    return element;
}

function showChartTooltip(point, seriesLabel, event) {
    const tooltip = elements.tooltip;
    tooltip.replaceChildren();
    const title = document.createElement("strong");
    title.textContent = seriesLabel;
    const time = document.createElement("div");
    time.textContent = formatLocalTime(point.timestamp);
    const value = document.createElement("div");
    value.textContent = `${point.temperatureC.toFixed(2)} °C`;
    tooltip.append(title, time, value);
    tooltip.hidden = false;
    const x = event.clientX || 20;
    const y = event.clientY || 20;
    tooltip.style.left = `${Math.min(x + 14, window.innerWidth - 250)}px`;
    tooltip.style.top = `${Math.min(y + 14, window.innerHeight - 100)}px`;
}

function drawTemperatureChart(container, history, forecast, labels, chartKey) {
    container.replaceChildren();
    if (!history.length || !forecast.length) {
        const message = document.createElement("p");
        message.className = "chart-empty";
        message.textContent = "A history and forecast are needed to draw this chart.";
        container.append(message);
        return;
    }

    const chart = document.createElement("div");
    chart.className = "chart-content";
    const toolbar = document.createElement("div");
    toolbar.className = "chart-toolbar";
    const hint = document.createElement("span");
    hint.textContent = "Hover a point for details · use the wheel or controls to zoom";
    toolbar.append(hint);
    for (const [action, text, label] of [
        ["zoom-in", "＋", "Zoom in"],
        ["zoom-out", "−", "Zoom out"],
        ["reset", "Reset", "Reset chart zoom"],
    ]) {
        const button = document.createElement("button");
        button.type = "button";
        button.dataset.chartAction = action;
        button.dataset.chartKey = chartKey;
        button.textContent = text;
        button.setAttribute("aria-label", label);
        toolbar.append(button);
    }
    chart.append(toolbar);

    const width = 1000;
    const height = 430;
    const margin = { top: 50, right: 34, bottom: 76, left: 76 };
    const plotWidth = width - margin.left - margin.right;
    const plotHeight = height - margin.top - margin.bottom;
    const allPoints = [...history, ...forecast];
    const fullStart = allPoints[0].timestamp;
    const fullEnd = allPoints[allPoints.length - 1].timestamp;
    let view = state.chartViews[chartKey] || { start: fullStart, end: fullEnd };
    if (view.start < fullStart || view.end > fullEnd || view.start >= view.end) {
        view = { start: fullStart, end: fullEnd };
        state.chartViews[chartKey] = view;
    }
    const visiblePoints = allPoints.filter(
        (point) => point.timestamp >= view.start && point.timestamp <= view.end,
    );
    const visibleTemperatures = visiblePoints.map((point) => point.temperatureC);
    const rawMinimum = Math.min(...visibleTemperatures);
    const rawMaximum = Math.max(...visibleTemperatures);
    const padding = Math.max((rawMaximum - rawMinimum) * 0.12, 0.8);
    const minTemperature = rawMinimum - padding;
    const maxTemperature = rawMaximum + padding;
    const xFor = (timestamp) =>
        margin.left + ((timestamp - view.start) / (view.end - view.start)) * plotWidth;
    const yFor = (temperature) =>
        margin.top +
        ((maxTemperature - temperature) / (maxTemperature - minTemperature)) *
            plotHeight;

    const svg = svgElement("svg", {
        class: "weather-chart",
        viewBox: `0 0 ${width} ${height}`,
        role: "img",
        "aria-label": `${labels.history} and ${labels.forecast} hourly temperature chart. Hover over points for date, time, and exact values.`,
        tabindex: "0",
    });
    const clipId = `clip-${chartKey}`;
    const defs = svgElement("defs");
    const clip = svgElement("clipPath", { id: clipId });
    clip.append(
        svgElement("rect", {
            x: margin.left,
            y: margin.top,
            width: plotWidth,
            height: plotHeight,
        }),
    );
    defs.append(clip);
    svg.append(defs);

    for (let index = 0; index <= 5; index += 1) {
        const value =
            minTemperature +
            ((maxTemperature - minTemperature) * index) / 5;
        const y = yFor(value);
        svg.append(
            svgElement("line", {
                class: "chart-grid",
                x1: margin.left,
                x2: width - margin.right,
                y1: y,
                y2: y,
            }),
        );
        svg.append(
            svgElement(
                "text",
                {
                    class: "chart-axis",
                    x: margin.left - 12,
                    y: y + 4,
                    "text-anchor": "end",
                },
                value.toFixed(1),
            ),
        );
    }

    const visibleHours = (view.end - view.start) / HOUR_MS;
    const tickHours =
        visibleHours <= 12
            ? 2
            : visibleHours <= 36
              ? 6
              : visibleHours <= 120
                ? 12
                : 24;
    const tickStep = tickHours * HOUR_MS;
    const firstTick = Math.ceil(view.start / tickStep) * tickStep;
    for (
        let timestamp = firstTick;
        timestamp <= view.end;
        timestamp += tickStep
    ) {
        const x = xFor(timestamp);
        svg.append(
            svgElement("line", {
                class: "chart-grid",
                x1: x,
                x2: x,
                y1: margin.top,
                y2: height - margin.bottom,
            }),
        );
        svg.append(
            svgElement(
                "text",
                {
                    class: "chart-axis",
                    x,
                    y: height - margin.bottom + 23,
                    "text-anchor": "middle",
                },
                formatChartTime(timestamp),
            ),
        );
    }

    svg.append(
        svgElement(
            "text",
            {
                class: "chart-axis-title",
                x: 20,
                y: margin.top + plotHeight / 2,
                transform: `rotate(-90 20 ${margin.top + plotHeight / 2})`,
                "text-anchor": "middle",
            },
            "Temperature (°C)",
        ),
    );
    svg.append(
        svgElement(
            "text",
            {
                class: "chart-axis-title",
                x: margin.left + plotWidth / 2,
                y: height - 19,
                "text-anchor": "middle",
            },
            "Date and time (browser local)",
        ),
    );

    const legend = [
        { label: labels.history, color: "#2563eb", x: margin.left },
        { label: labels.forecast, color: "#0f9f8f", x: margin.left + 210 },
    ];
    for (const item of legend) {
        svg.append(
            svgElement("line", {
                x1: item.x,
                x2: item.x + 24,
                y1: 22,
                y2: 22,
                stroke: item.color,
                "stroke-width": 3,
                "stroke-linecap": "round",
            }),
        );
        svg.append(
            svgElement(
                "text",
                { class: "chart-axis", x: item.x + 32, y: 26 },
                item.label,
            ),
        );
    }
    svg.append(
        svgElement("path", {
            d: `M ${margin.left + 460} 22 l 6 -6 l 6 6 l -6 6 z`,
            class: "extreme-point",
        }),
    );
    svg.append(
        svgElement(
            "text",
            { class: "chart-axis", x: margin.left + 480, y: 26 },
            "Forecast low / high",
        ),
    );

    const plotLayer = svgElement("g", { "clip-path": `url(#${clipId})` });
    const forecastStartX = xFor(forecast[0].timestamp);
    plotLayer.append(
        svgElement("line", {
            class: "forecast-start-line",
            x1: forecastStartX,
            x2: forecastStartX,
            y1: margin.top,
            y2: height - margin.bottom,
        }),
    );
    const forecastLabel = svgElement(
        "text",
        {
            class: "forecast-start-label",
            x: Math.min(forecastStartX + 7, width - margin.right - 90),
            y: margin.top + 13,
        },
        "Forecast starts",
    );
    plotLayer.append(forecastLabel);

    for (const [points, seriesLabel, className] of [
        [history, labels.history, "history"],
        [forecast, labels.forecast, "forecast"],
    ]) {
        const visibleSeries = points.filter(
            (point) => point.timestamp >= view.start && point.timestamp <= view.end,
        );
        if (visibleSeries.length === 0) {
            continue;
        }
        const path = visibleSeries
            .map(
                (point, index) =>
                    `${index === 0 ? "M" : "L"} ${xFor(point.timestamp).toFixed(2)} ${yFor(point.temperatureC).toFixed(2)}`,
            )
            .join(" ");
        plotLayer.append(
            svgElement("path", {
                class: `chart-line chart-line-${className}`,
                d: path,
            }),
        );
        for (const point of visibleSeries) {
            const circle = svgElement("circle", {
                class: `chart-point chart-point-${className}`,
                cx: xFor(point.timestamp),
                cy: yFor(point.temperatureC),
                r: 3.4,
                tabindex: "0",
                "aria-label": `${seriesLabel}, ${formatLocalTime(point.timestamp)}, ${point.temperatureC.toFixed(2)} °C`,
            });
            circle.addEventListener("pointerenter", (event) =>
                showChartTooltip(point, seriesLabel, event),
            );
            circle.addEventListener("pointermove", (event) =>
                showChartTooltip(point, seriesLabel, event),
            );
            circle.addEventListener("pointerleave", () => {
                elements.tooltip.hidden = true;
            });
            circle.addEventListener("focus", (event) =>
                showChartTooltip(point, seriesLabel, event),
            );
            circle.addEventListener("blur", () => {
                elements.tooltip.hidden = true;
            });
            plotLayer.append(circle);
        }
    }

    const low = forecast.reduce(
        (best, item) => (item.temperatureC < best.temperatureC ? item : best),
        forecast[0],
    );
    const high = forecast.reduce(
        (best, item) => (item.temperatureC > best.temperatureC ? item : best),
        forecast[0],
    );
    const extrema =
        low.timestamp === high.timestamp
            ? [{ ...low, label: `Low / high ${low.temperatureC.toFixed(1)} °C` }]
            : [
                  { ...low, label: `Low ${low.temperatureC.toFixed(1)} °C` },
                  { ...high, label: `High ${high.temperatureC.toFixed(1)} °C` },
              ];
    for (const point of extrema) {
        if (point.timestamp < view.start || point.timestamp > view.end) {
            continue;
        }
        const x = xFor(point.timestamp);
        const y = yFor(point.temperatureC);
        plotLayer.append(
            svgElement("path", {
                class: "extreme-point",
                d: `M ${x} ${y - 7} L ${x + 7} ${y} L ${x} ${y + 7} L ${x - 7} ${y} Z`,
            }),
        );
        plotLayer.append(
            svgElement(
                "text",
                {
                    class: "extreme-label",
                    x: x > width * 0.78 ? x - 10 : x + 10,
                    y: y - 10,
                    "text-anchor": x > width * 0.78 ? "end" : "start",
                },
                point.label,
            ),
        );
    }
    svg.append(plotLayer);
    chart.append(svg);
    container.append(chart);

    chart.addEventListener("wheel", (event) => {
        event.preventDefault();
        const svgRect = svg.getBoundingClientRect();
        const horizontalPosition =
            ((event.clientX - svgRect.left) / svgRect.width) * width;
        const relative = Math.min(
            1,
            Math.max(0, (horizontalPosition - margin.left) / plotWidth),
        );
        const anchor = view.start + relative * (view.end - view.start);
        const factor = event.deltaY < 0 ? 0.78 : 1.28;
        const fullSpan = fullEnd - fullStart;
        const span = Math.min(
            fullSpan,
            Math.max(HOUR_MS * 8, (view.end - view.start) * factor),
        );
        let start = anchor - relative * span;
        start = Math.max(fullStart, Math.min(start, fullEnd - span));
        state.chartViews[chartKey] = { start, end: start + span };
        drawTemperatureChart(container, history, forecast, labels, chartKey);
    });
}

function renderChartToolbarAction(button) {
    const chartKey = button.dataset.chartKey;
    const chart = chartKey === "live" ? state.liveData : null;
    const history =
        chartKey === "live"
            ? state.observations.slice(-48)
            : state.observations;
    const forecast =
        chartKey === "live"
            ? chart?.forecast || []
            : state.modelForecast || [];
    if (forecast.length === 0 || history.length === 0) {
        return;
    }

    const fullStart = history[0].timestamp;
    const fullEnd = forecast[forecast.length - 1].timestamp;
    const current = state.chartViews[chartKey] || {
        start: fullStart,
        end: fullEnd,
    };
    let start = current.start;
    let end = current.end;
    const span = end - start;
    const center = (start + end) / 2;
    if (button.dataset.chartAction === "reset") {
        start = fullStart;
        end = fullEnd;
    } else {
        const factor = button.dataset.chartAction === "zoom-in" ? 0.72 : 1.4;
        const newSpan = Math.min(
            fullEnd - fullStart,
            Math.max(HOUR_MS * 8, span * factor),
        );
        start = Math.max(fullStart, center - newSpan / 2);
        end = Math.min(fullEnd, start + newSpan);
        start = Math.max(fullStart, end - newSpan);
    }
    state.chartViews[chartKey] = { start, end };
    drawTemperatureChart(
        chartKey === "live" ? elements.liveChart : elements.modelChart,
        history,
        forecast,
        chartKey === "live"
            ? { history: "Recent readings", forecast: "Open-Meteo forecast" }
            : { history: "Observed history", forecast: "Model forecast" },
        chartKey,
    );
}

function appendTable(target, headers, rows) {
    target.replaceChildren();
    const table = document.createElement("table");
    table.className = "data-table";
    const head = document.createElement("thead");
    const headerRow = document.createElement("tr");
    for (const label of headers) {
        const cell = document.createElement("th");
        cell.scope = "col";
        cell.textContent = label;
        headerRow.append(cell);
    }
    head.append(headerRow);
    const body = document.createElement("tbody");
    for (const values of rows) {
        const row = document.createElement("tr");
        for (const value of values) {
            const cell = document.createElement("td");
            cell.textContent = String(value);
            row.append(cell);
        }
        body.append(row);
    }
    table.append(head, body);
    target.append(table);
}

function renderForecastTable(target, forecast, columnLabel) {
    appendTable(
        target,
        ["Date and time (local)", columnLabel],
        forecast.map((item) => [
            formatLocalTime(item.timestamp),
            `${item.temperatureC.toFixed(2)} °C`,
        ]),
    );
}

function renderQuality() {
    const metrics = state.runInfo?.metrics;
    const target = byId("quality-metrics");
    target.replaceChildren();
    if (!metrics) {
        target.textContent = "Run a CSV pipeline or load live data to see quality metrics.";
        return;
    }
    const cards = [
        ["Rows received", metrics.rowsReceived],
        ["Rows saved", metrics.rowsSaved],
        ["Invalid rows", metrics.invalidRows],
        ["Duplicate rows", metrics.duplicateRows],
    ];
    for (const [label, value] of cards) {
        const card = document.createElement("article");
        card.className = "quality-card";
        const title = document.createElement("span");
        title.textContent = label;
        const result = document.createElement("strong");
        result.textContent = Number(value || 0).toLocaleString();
        card.append(title, result);
        target.append(card);
    }
    setText(
        "quality-gaps",
        `Missing hourly records: ${metrics.missingHourRows || 0} · Short gaps filled: ${metrics.filledMissingRows || 0} · Unresolved gaps: ${metrics.unresolvedMissingRows || 0}`,
    );
    appendTable(
        byId("quality-table"),
        ["Date and time (local)", "Temperature"],
        state.observations.slice(-48).map((item) => [
            formatLocalTime(item.timestamp),
            `${item.temperatureC.toFixed(2)} °C`,
        ]),
    );
}

function renderHistory() {
    const rows = state.runs.map((run) => [
        formatLocalTime(Date.parse(run.processedAt)),
        run.source,
        run.location,
        Number(run.metrics?.rowsReceived || 0).toLocaleString(),
        Number(run.metrics?.rowsSaved || 0).toLocaleString(),
        Number(run.metrics?.invalidRows || 0).toLocaleString(),
        Number(run.metrics?.duplicateRows || 0).toLocaleString(),
    ]);
    appendTable(
        byId("history-table"),
        [
            "Processed at",
            "Source",
            "Location",
            "Rows received",
            "Rows saved",
            "Invalid",
            "Duplicates",
        ],
        rows,
    );
}

function setDownload(buttonId, forecast, filename) {
    const button = byId(buttonId);
    button.disabled = forecast.length === 0;
    button.onclick = () => {
        const csv = [
            "time,temperature_2m (°C)",
            ...forecast.map(
                (item) =>
                    `${new Date(item.timestamp).toISOString()},${item.temperatureC.toFixed(2)}`,
            ),
        ].join("\r\n");
        const link = document.createElement("a");
        const url = URL.createObjectURL(
            new Blob([csv], { type: "text/csv;charset=utf-8" }),
        );
        link.href = url;
        link.download = filename;
        link.click();
        URL.revokeObjectURL(url);
    };
}

function renderDashboard() {
    renderRunStrip();
    const horizon = selectedHorizon();
    setText("live-title", `Open-Meteo forecast · next ${horizon} hours`);
    setText("model-title", `Trend and seasonality model · next ${horizon} hours`);

    let modelForecast = [];
    let backtest = null;
    if (state.observations.length >= 48) {
        modelForecast = forecastTemperature(state.observations, horizon);
        state.modelForecast = modelForecast;
        if (state.observations.length >= 72) {
            backtest = backtestTemperature(state.observations);
        }
    } else {
        state.modelForecast = [];
    }
    renderTopMetrics(modelForecast, backtest);

    if (state.liveData) {
        const history = state.liveData.observations.slice(-48);
        drawTemperatureChart(
            elements.liveChart,
            history,
            state.liveData.forecast,
            { history: "Recent readings", forecast: "Open-Meteo forecast" },
            "live",
        );
        renderForecastInsights(elements.liveInsights, state.liveData.forecast);
        renderDailyTemperatureSummary(
            byId("live-daily-table"),
            state.liveData.forecast,
        );
        setText(
            "live-caption",
            `Live hourly forecast from Open-Meteo for ${state.liveData.metadata.displayLocation}. Fetched ${formatLocalTime(state.liveData.fetchedAt)}. Chart times use your browser's local timezone.`,
        );
        renderForecastTable(
            byId("live-table"),
            state.liveData.forecast,
            "Open-Meteo forecast",
        );
        setDownload("download-live", state.liveData.forecast, "open_meteo_live_forecast.csv");
    } else {
        elements.liveChart.replaceChildren();
        elements.liveInsights.replaceChildren();
        renderDailyTemperatureSummary(byId("live-daily-table"), []);
        setText(
            "live-caption",
            "Choose Live Open-Meteo API and refresh to load a live forecast. Your saved observations remain available in the Model forecast tab.",
        );
        setDownload("download-live", [], "open_meteo_live_forecast.csv");
    }

    if (modelForecast.length) {
        drawTemperatureChart(
            elements.modelChart,
            state.observations,
            modelForecast,
            { history: "Observed history", forecast: "Model forecast" },
            "model",
        );
        renderForecastInsights(elements.modelInsights, modelForecast);
        renderDailyTemperatureSummary(byId("model-daily-table"), modelForecast);
        renderForecastTable(
            byId("model-table"),
            modelForecast,
            "Model forecast",
        );
        setDownload("download-model", modelForecast, "temperature_model_forecast.csv");
    } else {
        elements.modelChart.replaceChildren();
        elements.modelInsights.replaceChildren();
        renderDailyTemperatureSummary(byId("model-daily-table"), []);
        setDownload("download-model", [], "temperature_model_forecast.csv");
    }

    setText(
        "backtest-caption",
        backtest
            ? `Holdout backtest (last 24 hours): MAE ${backtest.mae.toFixed(2)} °C, RMSE ${backtest.rmse.toFixed(2)} °C; seasonal-naive MAE ${backtest.seasonalNaiveMae.toFixed(2)} °C.`
            : "At least 72 hourly readings are needed for a model backtest.",
    );
    renderQuality();
    renderHistory();
}

function setActiveTab(tabId) {
    for (const button of document.querySelectorAll(".tab-button")) {
        const active = button.id === tabId;
        button.classList.toggle("is-active", active);
        button.setAttribute("aria-selected", String(active));
        byId(button.getAttribute("aria-controls")).hidden = !active;
    }
}

function updateHorizonLabel() {
    setText("horizon-output", `${selectedHorizon()} hours`);
}

function bindEvents() {
    byId("location-search-button").addEventListener("click", searchLocations);
    byId("location-search").addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
            event.preventDefault();
            searchLocations();
        }
    });
    byId("location-search").addEventListener("input", () => {
        if (byId("location-search").value.trim() !== state.locationName) {
            state.locationName = "";
        }
    });
    for (const id of ["latitude", "longitude"]) {
        byId(id).addEventListener("input", () => {
            state.locationName = "";
            byId("location-search").value = "";
        });
    }

    document.querySelectorAll('input[name="source"]').forEach((input) => {
        input.addEventListener("change", async () => {
            state.selectedSource = input.value;
            state.chartViews = {};
            updateSourceControls();
            if (input.value === "live") {
                await runLiveForecast(false);
            } else {
                state.liveData = null;
                try {
                    await loadLatestSavedRun();
                } catch (error) {
                    showNotice(error.message, true);
                }
            }
        });
    });

    byId("horizon").addEventListener("input", async () => {
        updateHorizonLabel();
        state.chartViews = {};
        if (state.selectedSource === "live") {
            await runLiveForecast(false);
        } else {
            renderDashboard();
        }
    });

    byId("refresh-button").addEventListener("click", async () => {
        await runLiveForecast(true);
    });

    byId("run-csv-button").addEventListener("click", async () => {
        const file = byId("csv-file").files[0];
        if (!file) {
            showNotice("Choose a CSV file first, or load the bundled sample.", true);
            return;
        }
        if (file.size > 5 * 1024 * 1024) {
            showNotice("CSV files must be smaller than 5 MB.", true);
            return;
        }
        try {
            await processCsvText(await file.text(), file.name);
            byId("csv-file").value = "";
        } catch (error) {
            showNotice(`Could not process this CSV: ${error.message}`, true);
        }
    });

    byId("sample-button").addEventListener("click", async () => {
        try {
            await loadSampleCsv();
        } catch (error) {
            showNotice(`Could not load the sample CSV: ${error.message}`, true);
        }
    });

    byId("saved-button").addEventListener("click", async () => {
        try {
            await loadLatestSavedRun();
        } catch (error) {
            showNotice(error.message, true);
        }
    });

    for (const button of document.querySelectorAll(".tab-button")) {
        button.addEventListener("click", () => setActiveTab(button.id));
    }

    document.addEventListener("click", (event) => {
        const button = event.target.closest("[data-chart-action]");
        if (button) {
            renderChartToolbarAction(button);
        }
    });

    document.addEventListener("pointerdown", (event) => {
        if (!event.target.closest(".chart-card")) {
            elements.tooltip.hidden = true;
        }
    });
}

async function initialize() {
    bindEvents();
    updateHorizonLabel();
    updateSourceControls();
    setConnectionStatus("Loading saved history…");
    try {
        await seedExistingHistory();
        state.runs = await loadRuns();
        const latest = state.runs.find(
            (run) => Array.isArray(run.observations) && run.observations.length > 0,
        );
        if (latest) {
            state.runInfo = latest;
            state.observations = normalizeStoredObservations(latest.observations);
        } else {
            await loadSampleCsv();
        }
    } catch (error) {
        setConnectionStatus("Local history unavailable");
        showNotice(`Could not initialize browser history: ${error.message}`, true);
    }

    if (state.observations.length) {
        renderDashboard();
    }
    await runLiveForecast(false);
}

initialize().catch((error) => {
    setConnectionStatus("Dashboard failed to start");
    showNotice(`Dashboard could not start: ${error.message}`, true);
});
