import {
    backtestTemperature,
    buildComparisonSummary,
    cleanObservations,
    compareForecasts,
    convertTemperature,
    convertTemperatureDelta,
    DEFAULT_ALERT_THRESHOLDS,
    detectForecastAlerts,
    forecastTemperature,
    formatTemperature,
    formatTemperatureDelta,
    formatWindSpeed,
    locationFromMetadata,
    normalizeTemperatureUnit,
    normalizeWindUnit,
    parseOpenMeteoCsv,
    parseOpenMeteoResponse,
    temperatureUnitSymbol,
    weatherConditionLabel,
    windUnitLabel,
} from "./weather-core.js";

const API_URL = "https://api.open-meteo.com/v1/forecast";
const GEOCODING_URL = "https://geocoding-api.open-meteo.com/v1/search";
const CACHE_MS = 15 * 60 * 1000;
const FAVORITES_KEY = "weather-forecast-favorite-locations";
const UNITS_KEY = "weather-forecast-unit-preferences";
const LIVE_CACHE_KEY = "weather-forecast-live-cache";
const MAX_PERSISTED_FORECASTS = 6;
const DB_NAME = "weather-forecast-browser";
const DB_VERSION = 1;
const HOUR_MS = 60 * 60 * 1000;

const byId = (id) => document.getElementById(id);
const elements = {
    liveChart: byId("live-chart"),
    modelChart: byId("model-chart"),
    compareChart: byId("compare-chart"),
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
    modelForecast: [],
    runInfo: null,
    runs: [],
    cache: new Map(),
    chartViews: {},
    chartActiveIndex: {},
    database: null,
    selectedSource: "live",
    locationName: "Berlin, Germany",
    favorites: [],
    units: {
        temperature: "C",
        wind: "kmh",
    },
    deferredInstallPrompt: null,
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

function setConnectionStatus(message, mode = "default") {
    elements.connectionStatus.textContent = message;
    const dot = elements.connectionStatus.previousElementSibling;
    dot.classList.toggle("is-ready", mode === "ready");
    dot.classList.toggle("is-offline", mode === "offline");
}

function selectedHorizon() {
    return Number(byId("horizon").value);
}

function readUnitPreferences() {
    try {
        const raw = localStorage.getItem(UNITS_KEY);
        if (!raw) {
            return { temperature: "C", wind: "kmh" };
        }
        const parsed = JSON.parse(raw);
        return {
            temperature: normalizeTemperatureUnit(parsed?.temperature),
            wind: normalizeWindUnit(parsed?.wind),
        };
    } catch {
        return { temperature: "C", wind: "kmh" };
    }
}

function saveUnitPreferences(units) {
    try {
        localStorage.setItem(UNITS_KEY, JSON.stringify(units));
    } catch {
        // Ignore storage quota issues for small preferences.
    }
}

function syncUnitControls() {
    const tempInput = document.querySelector(
        `input[name="temp-unit"][value="${state.units.temperature}"]`,
    );
    if (tempInput) {
        tempInput.checked = true;
    }
    const windInput = document.querySelector(
        `input[name="wind-unit"][value="${state.units.wind}"]`,
    );
    if (windInput) {
        windInput.checked = true;
    }
    setText(
        "metric-wind-unit-label",
        `Next forecast hour · ${windUnitLabel(state.units.wind)}`,
    );
    setText(
        "footer-units",
        `Display units: ${temperatureUnitSymbol(state.units.temperature)} · ${windUnitLabel(state.units.wind)}`,
    );
}

function readPersistedLiveCache() {
    try {
        const raw = localStorage.getItem(LIVE_CACHE_KEY);
        if (!raw) {
            return { latestKey: null, entries: {} };
        }
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || typeof parsed.entries !== "object") {
            return { latestKey: null, entries: {} };
        }
        return {
            latestKey: typeof parsed.latestKey === "string" ? parsed.latestKey : null,
            entries: parsed.entries,
        };
    } catch {
        return { latestKey: null, entries: {} };
    }
}

function hydrateMemoryCache() {
    const persisted = readPersistedLiveCache();
    for (const [key, entry] of Object.entries(persisted.entries)) {
        if (
            entry &&
            entry.forecast &&
            Array.isArray(entry.forecast.observations) &&
            Array.isArray(entry.forecast.forecast) &&
            Number.isFinite(entry.cachedAt)
        ) {
            state.cache.set(key, {
                forecast: entry.forecast,
                cachedAt: entry.cachedAt,
            });
        }
    }
}

function persistLiveForecastCache(cacheKey, forecast, cachedAt) {
    try {
        const persisted = readPersistedLiveCache();
        const entries = { ...persisted.entries, [cacheKey]: { forecast, cachedAt } };
        const trimmed = Object.entries(entries)
            .sort((left, right) => (right[1]?.cachedAt || 0) - (left[1]?.cachedAt || 0))
            .slice(0, MAX_PERSISTED_FORECASTS);
        localStorage.setItem(
            LIVE_CACHE_KEY,
            JSON.stringify({
                latestKey: cacheKey,
                entries: Object.fromEntries(trimmed),
            }),
        );
    } catch {
        // Ignore storage quota errors cleanly.
    }
}

function findOfflineCachedForecast(cacheKey, latitude, longitude) {
    const exact = state.cache.get(cacheKey);
    if (exact) {
        return exact;
    }

    const coordPrefix = `${latitude}:${longitude}:`;
    let bestForLocation = null;
    for (const [key, entry] of state.cache.entries()) {
        if (key.startsWith(coordPrefix)) {
            if (!bestForLocation || entry.cachedAt > bestForLocation.cachedAt) {
                bestForLocation = entry;
            }
        }
    }
    if (bestForLocation) {
        return bestForLocation;
    }

    const persisted = readPersistedLiveCache();
    if (persisted.latestKey && state.cache.has(persisted.latestKey)) {
        return state.cache.get(persisted.latestKey);
    }
    const allEntries = [...state.cache.values()].sort(
        (left, right) => right.cachedAt - left.cachedAt,
    );
    return allEntries[0] || null;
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

function favoriteLocationId(latitude, longitude) {
    return `${latitude}:${longitude}`;
}

function readFavoriteLocations() {
    const stored = localStorage.getItem(FAVORITES_KEY);
    if (stored === null) {
        return [];
    }

    let favorites;
    try {
        favorites = JSON.parse(stored);
    } catch (error) {
        throw new Error(`Saved favorites could not be read: ${error.message}`);
    }
    if (!Array.isArray(favorites)) {
        throw new Error("Saved favorites have an invalid format.");
    }
    return favorites.map((favorite) => {
        const latitude = Number(favorite.latitude);
        const longitude = Number(favorite.longitude);
        if (
            typeof favorite.name !== "string" ||
            !favorite.name.trim() ||
            !Number.isFinite(latitude) ||
            latitude < -90 ||
            latitude > 90 ||
            !Number.isFinite(longitude) ||
            longitude < -180 ||
            longitude > 180
        ) {
            throw new Error("A saved favorite has an invalid name or coordinates.");
        }
        return {
            id: favoriteLocationId(latitude, longitude),
            name: favorite.name.trim(),
            latitude,
            longitude,
        };
    });
}

function writeFavoriteLocations(favorites) {
    localStorage.setItem(FAVORITES_KEY, JSON.stringify(favorites));
    state.favorites = favorites;
}

function renderFavoriteLocations() {
    const select = byId("favorite-locations");
    const chipsContainer = byId("favorite-chips");
    const selectedId = (() => {
        try {
            const { latitude, longitude } = validateLocation();
            return favoriteLocationId(latitude, longitude);
        } catch {
            return "";
        }
    })();

    select.replaceChildren();
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = state.favorites.length
        ? "Choose a saved city"
        : "No favorites saved";
    select.append(placeholder);

    chipsContainer.replaceChildren();
    for (const favorite of state.favorites) {
        const option = document.createElement("option");
        option.value = favorite.id;
        option.textContent = favorite.name;
        select.append(option);

        const chip = document.createElement("button");
        chip.type = "button";
        const isActive = favorite.id === selectedId;
        chip.className = `favorite-chip${isActive ? " is-active" : ""}`;
        chip.textContent = favorite.name;
        chip.setAttribute("aria-pressed", String(isActive));
        chip.addEventListener("click", async () => {
            byId("favorite-locations").value = favorite.id;
            await selectFavoriteLocation();
        });
        chipsContainer.append(chip);
    }

    chipsContainer.hidden = state.favorites.length === 0;
    const hasMatch = state.favorites.some((favorite) => favorite.id === selectedId);
    select.value = hasMatch ? selectedId : "";
    byId("remove-favorite-button").disabled = !select.value;
    byId("rename-favorite-button").disabled = !select.value;
    byId("save-favorite-button").disabled = Boolean(hasMatch);
    if (!select.value) {
        byId("rename-favorite-form").hidden = true;
    }
}

function saveFavoriteLocation() {
    const { latitude, longitude } = validateLocation();
    const id = favoriteLocationId(latitude, longitude);
    if (state.favorites.some((favorite) => favorite.id === id)) {
        byId("favorite-status").textContent = "This location is already saved.";
        return;
    }

    const searchValue = byId("location-search").value.trim();
    const favorite = {
        id,
        latitude,
        longitude,
        name:
            state.locationName ||
            searchValue ||
            `${latitude.toFixed(4)}, ${longitude.toFixed(4)}`,
    };
    writeFavoriteLocations([...state.favorites, favorite]);
    renderFavoriteLocations();
    byId("favorite-status").textContent = `Saved ${favorite.name} to favorites.`;
}

function openRenameFavoriteForm() {
    const id = byId("favorite-locations").value;
    const favorite = state.favorites.find((item) => item.id === id);
    if (!favorite) {
        return;
    }
    const form = byId("rename-favorite-form");
    const input = byId("rename-favorite-input");
    input.value = favorite.name;
    form.hidden = false;
    input.focus();
    input.select();
}

function closeRenameFavoriteForm(restoreFocus = false) {
    byId("rename-favorite-form").hidden = true;
    if (restoreFocus) {
        byId("rename-favorite-button").focus();
    }
}

function confirmRenameFavorite(event) {
    event.preventDefault();
    const id = byId("favorite-locations").value;
    const favorite = state.favorites.find((item) => item.id === id);
    if (!favorite) {
        closeRenameFavoriteForm(false);
        return;
    }
    const nextName = byId("rename-favorite-input").value.trim();
    if (!nextName) {
        byId("favorite-status").textContent = "Enter a non-empty city name.";
        byId("rename-favorite-input").focus();
        return;
    }

    const updated = state.favorites.map((item) =>
        item.id === id ? { ...item, name: nextName } : item,
    );
    writeFavoriteLocations(updated);
    state.locationName = nextName;
    byId("location-search").value = nextName;
    if (state.liveData) {
        state.liveData.metadata.displayLocation = nextName;
    }
    if (state.runInfo) {
        state.runInfo.location = nextName;
    }
    closeRenameFavoriteForm(true);
    renderFavoriteLocations();
    renderDashboard();
    byId("favorite-status").textContent = `Renamed favorite to ${nextName}.`;
}

function removeFavoriteLocation() {
    const id = byId("favorite-locations").value;
    const favorite = state.favorites.find((item) => item.id === id);
    if (!favorite) {
        return;
    }
    const favorites = state.favorites.filter((item) => item.id !== id);
    writeFavoriteLocations(favorites);
    closeRenameFavoriteForm(false);
    renderFavoriteLocations();
    byId("favorite-status").textContent = `Removed ${favorite.name} from favorites.`;
}

async function selectFavoriteLocation() {
    const favorite = state.favorites.find(
        (item) => item.id === byId("favorite-locations").value,
    );
    if (!favorite) {
        renderFavoriteLocations();
        return;
    }

    closeRenameFavoriteForm(false);
    state.locationName = favorite.name;
    byId("latitude").value = String(favorite.latitude);
    byId("longitude").value = String(favorite.longitude);
    byId("location-search").value = favorite.name;
    document.querySelector('input[name="source"][value="live"]').checked = true;
    state.selectedSource = "live";
    state.chartViews = {};
    state.chartActiveIndex = {};
    updateSourceControls();
    renderFavoriteLocations();
    await runLiveForecast(false);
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
                state.chartActiveIndex = {};
                renderFavoriteLocations();
                await runLiveForecast(true);
            });
            item.append(resultButton);
            resultsList.append(item);
        }
        resultsList.hidden = false;
        const firstResult = resultsList.querySelector("button");
        if (firstResult) {
            firstResult.focus();
        }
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
        return {
            ...cached.forecast,
            fromOfflineCache: !navigator.onLine,
            cachedAt: cached.cachedAt,
        };
    }

    try {
        if (typeof navigator !== "undefined" && navigator.onLine === false) {
            throw new Error("Browser is offline.");
        }
        const currentUtcHour = new Date().getUTCHours();
        const forecastDays = Math.ceil((horizonHours + currentUtcHour) / 24);
        const parameters = new URLSearchParams({
            latitude: String(latitude),
            longitude: String(longitude),
            hourly: [
                "temperature_2m",
                "relative_humidity_2m",
                "precipitation_probability",
                "wind_speed_10m",
                "weather_code",
            ].join(","),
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
        const cachedAt = Date.now();
        state.cache.set(cacheKey, { forecast, cachedAt });
        persistLiveForecastCache(cacheKey, forecast, cachedAt);
        return { ...forecast, fromOfflineCache: false, cachedAt };
    } catch (networkError) {
        const offlineEntry = findOfflineCachedForecast(cacheKey, latitude, longitude);
        if (offlineEntry) {
            return {
                ...offlineEntry.forecast,
                fromOfflineCache: true,
                cachedAt: offlineEntry.cachedAt,
                offlineReason: networkError.message,
            };
        }
        throw networkError;
    }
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
        if (result.metadata?.displayLocation) {
            state.locationName = result.metadata.displayLocation;
        }
        document.querySelector('input[name="source"][value="live"]').checked = true;
        updateSourceControls();

        if (!result.fromOfflineCache) {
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
            setConnectionStatus("Live API connected", "ready");
        } else {
            setConnectionStatus("Offline · cached forecast", "offline");
        }

        renderDashboard();
        if (!elements.errorNotice.hidden) {
            return;
        }
        if (result.fromOfflineCache) {
            showNotice(
                `Offline mode: showing cached forecast for ${result.metadata.displayLocation} from ${formatLocalTime(result.fetchedAt)}.`,
            );
        } else {
            showNotice(
                `Live forecast loaded for ${result.metadata.displayLocation}. Data is current as of ${formatLocalTime(result.fetchedAt)}.`,
            );
        }
    } catch (error) {
        setConnectionStatus(
            navigator.onLine ? "Live API unavailable" : "Offline · no cached forecast",
            "offline",
        );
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
    setText(
        "run-location",
        state.liveData?.metadata?.displayLocation || run.location,
    );
    setText("run-count", `${observations.length.toLocaleString()} hourly records`);
    setText("run-last-time", formatLocalTime(last.timestamp));
    setText("run-id", run.runId.slice(0, 12));
}

function renderTopMetrics(modelForecast, backtest) {
    const tempUnit = state.units.temperature;
    const windUnit = state.units.wind;
    const currentForecast = state.liveData
        ? state.liveData.forecast
        : modelForecast;
    const lastObservation = state.observations.at(-1);
    setText(
        "metric-latest",
        lastObservation
            ? formatTemperature(lastObservation.temperatureC, tempUnit, 1)
            : "—",
    );
    if (currentForecast.length === 0) {
        setText("metric-average", "—");
        setText("metric-range", "—");
    } else {
        const temperatures = currentForecast.map((item) => item.temperatureC);
        const average =
            temperatures.reduce((sum, value) => sum + value, 0) / temperatures.length;
        const minC = Math.min(...temperatures);
        const maxC = Math.max(...temperatures);
        setText("metric-average", formatTemperature(average, tempUnit, 1));
        setText(
            "metric-range",
            `${convertTemperature(minC, tempUnit).toFixed(1)} / ${formatTemperature(maxC, tempUnit, 1)}`,
        );
    }
    setText(
        "metric-mae",
        backtest
            ? formatTemperatureDelta(backtest.mae, tempUnit, 2, false)
            : "Need 72+ hours",
    );

    const nextHour = state.liveData?.forecast[0];
    setText(
        "metric-condition",
        nextHour ? weatherConditionLabel(nextHour.weatherCode) : "—",
    );
    const rainValueEl = byId("metric-rain");
    const rainCard = rainValueEl.closest(".metric-card");
    const isHighRain =
        Number.isFinite(nextHour?.precipitationProbability) &&
        nextHour.precipitationProbability >= DEFAULT_ALERT_THRESHOLDS.rainProbability;
    rainCard.classList.toggle("metric-card-high-chance", isHighRain);
    setText(
        "metric-rain",
        nextHour ? formatWeatherPercent(nextHour.precipitationProbability) : "—",
    );
    setText(
        "metric-wind",
        nextHour ? formatWindSpeed(nextHour.windSpeedKmh, windUnit, 0) : "—",
    );
    setText(
        "metric-humidity",
        nextHour ? formatWeatherPercent(nextHour.relativeHumidity) : "—",
    );
}

function formatWeatherPercent(value) {
    return Number.isFinite(value) ? `${Math.round(value)}%` : "Unavailable";
}

function createRainChanceCell(value) {
    if (!Number.isFinite(value)) {
        return "Unavailable";
    }
    const rounded = Math.round(value);
    if (rounded >= DEFAULT_ALERT_THRESHOLDS.rainProbability) {
        const pill = document.createElement("span");
        pill.className = "chance-pill chance-pill-high";
        pill.textContent = `${rounded}%`;
        return pill;
    }
    return `${rounded}%`;
}

function renderAlerts(modelForecast) {
    const tempUnit = state.units.temperature;
    const forecast = state.liveData ? state.liveData.forecast : modelForecast;
    const list = byId("alerts-list");
    list.replaceChildren();

    if (!forecast || forecast.length === 0) {
        setText("alerts-summary", "Load a forecast to evaluate thresholds");
        return;
    }

    const alerts = detectForecastAlerts(forecast, DEFAULT_ALERT_THRESHOLDS);
    if (alerts.length === 0) {
        setText(
            "alerts-summary",
            `All clear · thresholds: ≥ ${formatTemperature(DEFAULT_ALERT_THRESHOLDS.hotC, tempUnit, 0)}, ≤ ${formatTemperature(DEFAULT_ALERT_THRESHOLDS.coldC, tempUnit, 0)}, rain ≥ ${DEFAULT_ALERT_THRESHOLDS.rainProbability}%`,
        );
        const calm = document.createElement("div");
        calm.className = "alert-card alert-card-calm";
        calm.textContent =
            "No unusually hot periods, freezing periods, or heavy rain events are expected in the selected forecast window.";
        list.append(calm);
        return;
    }

    setText(
        "alerts-summary",
        `${alerts.length} active alert ${alerts.length === 1 ? "period" : "periods"}`,
    );

    for (const alert of alerts) {
        const card = document.createElement("article");
        card.className = `alert-card alert-card-${alert.type}${alert.severity === "high" ? " alert-card-high" : ""}`;

        const top = document.createElement("div");
        top.className = "alert-top";
        const title = document.createElement("strong");
        const badge = document.createElement("span");
        badge.className = "alert-badge";
        badge.textContent = alert.severity === "high" ? "High alert" : "Advisory";

        const details = document.createElement("p");
        const timing = document.createElement("small");
        const windowLabel =
            alert.hourCount === 1
                ? formatLocalTime(alert.startTimestamp, false)
                : `${formatLocalTime(alert.startTimestamp, false)} – ${formatLocalTime(alert.endTimestamp, false)} (${alert.hourCount} hrs)`;

        if (alert.type === "hot") {
            title.textContent = "Unusually hot period";
            const thresholdText = formatTemperature(
                alert.severity === "high"
                    ? DEFAULT_ALERT_THRESHOLDS.severeHotC
                    : DEFAULT_ALERT_THRESHOLDS.hotC,
                tempUnit,
                0,
            );
            details.textContent = `Peak temperature ${formatTemperature(alert.peakTemperatureC, tempUnit, 1)} (threshold ≥ ${thresholdText}).`;
        } else if (alert.type === "cold") {
            title.textContent = "Unusually cold period";
            const thresholdText = formatTemperature(
                alert.severity === "high"
                    ? DEFAULT_ALERT_THRESHOLDS.severeColdC
                    : DEFAULT_ALERT_THRESHOLDS.coldC,
                tempUnit,
                0,
            );
            details.textContent = `Lowest temperature ${formatTemperature(alert.peakTemperatureC, tempUnit, 1)} (threshold ≤ ${thresholdText}).`;
        } else {
            title.textContent = "Likely heavy rain";
            const probPart = Number.isFinite(alert.peakRainProbability)
                ? `Peak rain chance ${Math.round(alert.peakRainProbability)}%`
                : "Heavy precipitation code";
            const condPart = Number.isInteger(alert.peakWeatherCode)
                ? ` · ${weatherConditionLabel(alert.peakWeatherCode)}`
                : "";
            details.textContent = `${probPart}${condPart} (threshold ≥ ${DEFAULT_ALERT_THRESHOLDS.rainProbability}% or heavy rain).`;
        }

        timing.textContent = windowLabel;
        top.append(title, badge);
        card.append(top, details, timing);
        list.append(card);
    }
}

function renderForecastInsights(target, forecast) {
    target.replaceChildren();
    if (!forecast.length) {
        return;
    }
    const tempUnit = state.units.temperature;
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
            value: formatTemperature(low.temperatureC, tempUnit, 1),
            detail: `Expected ${formatLocalTime(low.timestamp)}`,
        },
        {
            label: "Forecast high",
            value: formatTemperature(high.temperatureC, tempUnit, 1),
            detail: `Expected ${formatLocalTime(high.timestamp)}`,
        },
        {
            label: "Change, first to last",
            value: formatTemperatureDelta(
                last.temperatureC - first.temperatureC,
                tempUnit,
                1,
                true,
            ),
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

function renderDailyTemperatureSummary(target, forecast, includeWeatherDetails = false) {
    const section = target.closest(".daily-summary");
    target.replaceChildren();
    section.hidden = forecast.length === 0;
    if (forecast.length === 0) {
        return;
    }

    const tempUnit = state.units.temperature;
    const windUnit = state.units.wind;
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
                maxRain: null,
                maxWind: null,
                conditionCounts: new Map(),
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
        if (
            Number.isFinite(point.precipitationProbability) &&
            (day.maxRain === null || point.precipitationProbability > day.maxRain)
        ) {
            day.maxRain = point.precipitationProbability;
        }
        if (
            Number.isFinite(point.windSpeedKmh) &&
            (day.maxWind === null || point.windSpeedKmh > day.maxWind)
        ) {
            day.maxWind = point.windSpeedKmh;
        }
        if (Number.isInteger(point.weatherCode)) {
            const label = weatherConditionLabel(point.weatherCode);
            day.conditionCounts.set(label, (day.conditionCounts.get(label) || 0) + 1);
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
    const headers = includeWeatherDetails
        ? [
              "Date (local)",
              "Low",
              "Low at",
              "Average",
              "High",
              "High at",
              "Range",
              "Conditions",
              "Peak rain",
              "Max wind",
          ]
        : ["Date (local)", "Low", "Low at", "Average", "High", "High at", "Range"];

    appendTable(
        target,
        headers,
        [...days.values()].map((day) => {
            const base = [
                formatDate.format(new Date(day.timestamp)),
                formatTemperature(day.low.temperatureC, tempUnit, 1),
                formatTime.format(new Date(day.low.timestamp)),
                formatTemperature(day.total / day.count, tempUnit, 1),
                formatTemperature(day.high.temperatureC, tempUnit, 1),
                formatTime.format(new Date(day.high.timestamp)),
                formatTemperatureDelta(
                    day.high.temperatureC - day.low.temperatureC,
                    tempUnit,
                    1,
                    false,
                ),
            ];
            if (!includeWeatherDetails) {
                return base;
            }
            const topCondition = [...day.conditionCounts.entries()].sort(
                (left, right) => right[1] - left[1],
            )[0]?.[0] || "Unavailable";
            return [
                ...base,
                topCondition,
                createRainChanceCell(day.maxRain),
                formatWindSpeed(day.maxWind, windUnit, 0),
            ];
        }),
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

function buildPointDetailsLines(point, seriesMeta) {
    const tempUnit = state.units.temperature;
    const windUnit = state.units.wind;
    const lines = [];
    if (seriesMeta.isComparison && Number.isFinite(point.modelC) && Number.isFinite(point.liveC)) {
        lines.push(`Open-Meteo: ${formatTemperature(point.liveC, tempUnit, 2)}`);
        lines.push(`Local model: ${formatTemperature(point.modelC, tempUnit, 2)}`);
        lines.push(
            `Difference (model − live): ${formatTemperatureDelta(point.modelC - point.liveC, tempUnit, 2, true)}`,
        );
    } else {
        lines.push(`Temperature: ${formatTemperature(point.temperatureC, tempUnit, 2)}`);
    }
    if (Number.isInteger(point.weatherCode)) {
        lines.push(`Conditions: ${weatherConditionLabel(point.weatherCode)}`);
    }
    if (Number.isFinite(point.precipitationProbability)) {
        lines.push(`Rain chance: ${Math.round(point.precipitationProbability)}%`);
    }
    if (Number.isFinite(point.windSpeedKmh)) {
        lines.push(`Wind: ${formatWindSpeed(point.windSpeedKmh, windUnit, 0)}`);
    }
    if (Number.isFinite(point.relativeHumidity)) {
        lines.push(`Humidity: ${Math.round(point.relativeHumidity)}%`);
    }
    return lines;
}

function showChartTooltip(point, seriesLabel, event, isComparison = false) {
    const tooltip = elements.tooltip;
    tooltip.replaceChildren();
    const title = document.createElement("strong");
    title.textContent = seriesLabel;
    const time = document.createElement("div");
    time.textContent = formatLocalTime(point.timestamp);
    tooltip.append(title, time);
    for (const lineText of buildPointDetailsLines(point, { isComparison })) {
        const line = document.createElement("div");
        line.textContent = lineText;
        tooltip.append(line);
    }
    tooltip.hidden = false;
    const x = event.clientX || 20;
    const y = event.clientY || 20;
    tooltip.style.left = `${Math.min(x + 14, window.innerWidth - 270)}px`;
    tooltip.style.top = `${Math.min(y + 14, window.innerHeight - 140)}px`;
}

function buildChartSummaryDescription(seriesList, forecastPoints, chartTitle) {
    const tempUnit = state.units.temperature;
    const allPoints = seriesList.flatMap((series) => series.points);
    if (allPoints.length === 0) {
        return `${chartTitle}: no points available.`;
    }
    const startLabel = formatLocalTime(allPoints[0].timestamp, false);
    const endLabel = formatLocalTime(allPoints[allPoints.length - 1].timestamp, false);
    const parts = [
        `${chartTitle} covering ${startLabel} to ${endLabel}.`,
    ];
    if (forecastPoints.length > 0) {
        const low = forecastPoints.reduce(
            (best, item) => (item.temperatureC < best.temperatureC ? item : best),
            forecastPoints[0],
        );
        const high = forecastPoints.reduce(
            (best, item) => (item.temperatureC > best.temperatureC ? item : best),
            forecastPoints[0],
        );
        parts.push(
            `Forecast starts ${formatLocalTime(forecastPoints[0].timestamp, false)}, with a low of ${formatTemperature(low.temperatureC, tempUnit, 1)} at ${formatLocalTime(low.timestamp, false)} and a high of ${formatTemperature(high.temperatureC, tempUnit, 1)} at ${formatLocalTime(high.timestamp, false)}.`,
        );
    }
    parts.push(
        "Focus the chart and use Left or Right arrow keys to inspect individual hours, or Plus and Minus to zoom.",
    );
    return parts.join(" ");
}

function drawTemperatureChart(container, seriesList, options) {
    container.replaceChildren();
    const {
        chartKey,
        chartTitle,
        forecastStartTimestamp,
        primaryForecastPoints = [],
        showExtrema = true,
        isComparison = false,
    } = options;

    const nonEmptySeries = seriesList.filter((series) => series.points.length > 0);
    if (nonEmptySeries.length === 0) {
        const message = document.createElement("p");
        message.className = "chart-empty";
        message.textContent = "A history and forecast are needed to draw this chart.";
        container.append(message);
        return;
    }

    const tempUnit = state.units.temperature;
    const allPoints = nonEmptySeries.flatMap((series) => series.points);
    const timestamps = [...new Set(allPoints.map((point) => point.timestamp))].sort(
        (left, right) => left - right,
    );
    const fullStart = timestamps[0];
    const fullEnd = timestamps[timestamps.length - 1];
    let view = state.chartViews[chartKey] || { start: fullStart, end: fullEnd };
    if (view.start < fullStart || view.end > fullEnd || view.start >= view.end) {
        view = { start: fullStart, end: fullEnd };
        state.chartViews[chartKey] = view;
    }

    const visiblePoints = allPoints.filter(
        (point) => point.timestamp >= view.start && point.timestamp <= view.end,
    );
    const visibleValues = visiblePoints.map((point) =>
        convertTemperature(point.temperatureC, tempUnit),
    );
    const rawMinimum = Math.min(...visibleValues);
    const rawMaximum = Math.max(...visibleValues);
    const padding = Math.max((rawMaximum - rawMinimum) * 0.12, tempUnit === "F" ? 1.4 : 0.8);
    const minValue = rawMinimum - padding;
    const maxValue = rawMaximum + padding;

    const width = 1000;
    const height = 430;
    const margin = { top: 50, right: 34, bottom: 76, left: 76 };
    const plotWidth = width - margin.left - margin.right;
    const plotHeight = height - margin.top - margin.bottom;
    const xFor = (timestamp) =>
        margin.left + ((timestamp - view.start) / (view.end - view.start)) * plotWidth;
    const yFor = (celsius) => {
        const displayValue = convertTemperature(celsius, tempUnit);
        return (
            margin.top +
            ((maxValue - displayValue) / (maxValue - minValue)) * plotHeight
        );
    };

    const chart = document.createElement("div");
    chart.className = "chart-content";

    const toolbar = document.createElement("div");
    toolbar.className = "chart-toolbar";
    const hint = document.createElement("span");
    hint.textContent = "Hover or use Left/Right arrows to inspect · wheel or +/− to zoom";
    toolbar.append(hint);
    for (const [action, text, label] of [
        ["zoom-in", "＋", `Zoom in ${chartTitle}`],
        ["zoom-out", "−", `Zoom out ${chartTitle}`],
        ["reset", "Reset", `Reset zoom on ${chartTitle}`],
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

    const srSummaryId = `${chartKey}-chart-sr-summary`;
    const srSummaryText = buildChartSummaryDescription(
        nonEmptySeries,
        primaryForecastPoints,
        chartTitle,
    );
    const srSummary = document.createElement("p");
    srSummary.id = srSummaryId;
    srSummary.className = "sr-only";
    srSummary.textContent = srSummaryText;
    chart.append(srSummary);

    const titleId = `${chartKey}-chart-title`;
    const descId = `${chartKey}-chart-desc`;
    const svg = svgElement("svg", {
        class: "weather-chart",
        viewBox: `0 0 ${width} ${height}`,
        role: "img",
        "aria-labelledby": titleId,
        "aria-describedby": `${descId} ${srSummaryId}`,
        tabindex: "0",
    });
    svg.append(svgElement("title", { id: titleId }, chartTitle));
    svg.append(svgElement("desc", { id: descId }, srSummaryText));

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
        const value = minValue + ((maxValue - minValue) * index) / 5;
        const y =
            margin.top +
            ((maxValue - value) / (maxValue - minValue)) * plotHeight;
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
    for (let timestamp = firstTick; timestamp <= view.end; timestamp += tickStep) {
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
            `Temperature (${temperatureUnitSymbol(tempUnit)})`,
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

    let legendX = margin.left;
    for (const series of nonEmptySeries) {
        svg.append(
            svgElement("line", {
                x1: legendX,
                x2: legendX + 24,
                y1: 22,
                y2: 22,
                stroke: series.color,
                "stroke-width": 3,
                "stroke-linecap": "round",
                ...(series.dashed ? { "stroke-dasharray": "6 4" } : {}),
            }),
        );
        svg.append(
            svgElement(
                "text",
                { class: "chart-axis", x: legendX + 31, y: 26 },
                series.label,
            ),
        );
        legendX += Math.max(175, series.label.length * 7.6 + 52);
    }
    if (showExtrema) {
        svg.append(
            svgElement("path", {
                d: `M ${legendX} 22 l 6 -6 l 6 6 l -6 6 z`,
                class: "extreme-point",
            }),
        );
        svg.append(
            svgElement(
                "text",
                { class: "chart-axis", x: legendX + 18, y: 26 },
                "Forecast low / high",
            ),
        );
    }

    const plotLayer = svgElement("g", { "clip-path": `url(#${clipId})` });
    if (Number.isFinite(forecastStartTimestamp)) {
        const forecastStartX = xFor(forecastStartTimestamp);
        plotLayer.append(
            svgElement("line", {
                class: "forecast-start-line",
                x1: forecastStartX,
                x2: forecastStartX,
                y1: margin.top,
                y2: height - margin.bottom,
            }),
        );
        plotLayer.append(
            svgElement(
                "text",
                {
                    class: "forecast-start-label",
                    x: Math.min(forecastStartX + 7, width - margin.right - 90),
                    y: margin.top + 13,
                },
                "Forecast starts",
            ),
        );
    }

    const inspectEntries = [];
    const comparisonLookup = new Map();
    if (isComparison) {
        const liveSeries = nonEmptySeries.find((item) => item.key === "live");
        const modelSeries = nonEmptySeries.find((item) => item.key === "model");
        if (liveSeries && modelSeries) {
            for (const point of liveSeries.points) {
                comparisonLookup.set(point.timestamp, { ...point, liveC: point.temperatureC });
            }
            for (const point of modelSeries.points) {
                const existing = comparisonLookup.get(point.timestamp) || {
                    timestamp: point.timestamp,
                    temperatureC: point.temperatureC,
                };
                existing.modelC = point.temperatureC;
                comparisonLookup.set(point.timestamp, existing);
            }
        }
    }

    const circlesByTimestamp = new Map();
    for (const series of nonEmptySeries) {
        const linePoints = series.bridgePoint
            ? [series.bridgePoint, ...series.points]
            : series.points;
        const visibleLinePoints = linePoints.filter(
            (point) => point.timestamp >= view.start && point.timestamp <= view.end,
        );
        const visibleSeries = series.points.filter(
            (point) => point.timestamp >= view.start && point.timestamp <= view.end,
        );
        if (visibleSeries.length === 0) {
            continue;
        }
        const path = visibleLinePoints
            .map(
                (point, index) =>
                    `${index === 0 ? "M" : "L"} ${xFor(point.timestamp).toFixed(2)} ${yFor(point.temperatureC).toFixed(2)}`,
            )
            .join(" ");
        plotLayer.append(
            svgElement("path", {
                class: `chart-line chart-line-${series.className}`,
                d: path,
            }),
        );
        for (const point of visibleSeries) {
            const tooltipPoint = isComparison && comparisonLookup.has(point.timestamp)
                ? comparisonLookup.get(point.timestamp)
                : point;
            const circle = svgElement("circle", {
                class: `chart-point chart-point-${series.className}`,
                cx: xFor(point.timestamp),
                cy: yFor(point.temperatureC),
                r: 3.4,
            });
            circle.addEventListener("pointerenter", (event) =>
                showChartTooltip(tooltipPoint, series.label, event, isComparison),
            );
            circle.addEventListener("pointermove", (event) =>
                showChartTooltip(tooltipPoint, series.label, event, isComparison),
            );
            circle.addEventListener("pointerleave", () => {
                elements.tooltip.hidden = true;
            });
            plotLayer.append(circle);

            if (!circlesByTimestamp.has(point.timestamp)) {
                circlesByTimestamp.set(point.timestamp, []);
            }
            circlesByTimestamp.get(point.timestamp).push(circle);
            inspectEntries.push({
                timestamp: point.timestamp,
                seriesLabel: series.label,
                point: tooltipPoint,
            });
        }
    }

    if (showExtrema && primaryForecastPoints.length > 0) {
        const low = primaryForecastPoints.reduce(
            (best, item) => (item.temperatureC < best.temperatureC ? item : best),
            primaryForecastPoints[0],
        );
        const high = primaryForecastPoints.reduce(
            (best, item) => (item.temperatureC > best.temperatureC ? item : best),
            primaryForecastPoints[0],
        );
        const extrema =
            low.timestamp === high.timestamp
                ? [{ ...low, label: `Low / high ${formatTemperature(low.temperatureC, tempUnit, 1)}` }]
                : [
                      { ...low, label: `Low ${formatTemperature(low.temperatureC, tempUnit, 1)}` },
                      { ...high, label: `High ${formatTemperature(high.temperatureC, tempUnit, 1)}` },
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
                        x: x > width * 0.76 ? x - 10 : x + 10,
                        y: y - 10,
                        "text-anchor": x > width * 0.76 ? "end" : "start",
                    },
                    point.label,
                ),
            );
        }
    }

    svg.append(plotLayer);
    chart.append(svg);

    const readout = document.createElement("div");
    readout.className = "chart-readout";
    readout.setAttribute("aria-live", "polite");
    readout.textContent = "Focus chart and press Left/Right arrow keys to read hourly values.";
    chart.append(readout);

    const uniqueInspect = [...new Map(
        inspectEntries
            .sort((left, right) => left.timestamp - right.timestamp)
            .map((entry) => [entry.timestamp, entry]),
    ).values()];

    const highlightPoint = (index) => {
        if (uniqueInspect.length === 0) {
            return;
        }
        const bounded = Math.max(0, Math.min(index, uniqueInspect.length - 1));
        state.chartActiveIndex[chartKey] = bounded;
        for (const circle of plotLayer.querySelectorAll(".chart-point-active")) {
            circle.classList.remove("chart-point-active");
            circle.setAttribute("r", "3.4");
        }
        const entry = uniqueInspect[bounded];
        const activeCircles = circlesByTimestamp.get(entry.timestamp) || [];
        for (const circle of activeCircles) {
            circle.classList.add("chart-point-active");
            circle.setAttribute("r", "5.5");
        }
        const details = buildPointDetailsLines(entry.point, { isComparison }).join(" · ");
        readout.textContent = `${entry.seriesLabel} · ${formatLocalTime(entry.timestamp, false)} · ${details}`;
    };

    svg.addEventListener("focus", () => {
        const current = state.chartActiveIndex[chartKey] ?? Math.max(0, uniqueInspect.length - 1);
        highlightPoint(current);
    });

    svg.addEventListener("keydown", (event) => {
        if (uniqueInspect.length === 0) {
            return;
        }
        const current = state.chartActiveIndex[chartKey] ?? 0;
        if (event.key === "ArrowRight") {
            event.preventDefault();
            highlightPoint(current + 1);
        } else if (event.key === "ArrowLeft") {
            event.preventDefault();
            highlightPoint(current - 1);
        } else if (event.key === "Home") {
            event.preventDefault();
            highlightPoint(0);
        } else if (event.key === "End") {
            event.preventDefault();
            highlightPoint(uniqueInspect.length - 1);
        } else if (event.key === "+" || event.key === "=") {
            event.preventDefault();
            applyChartZoom(chartKey, "zoom-in");
        } else if (event.key === "-") {
            event.preventDefault();
            applyChartZoom(chartKey, "zoom-out");
        } else if (event.key === "0") {
            event.preventDefault();
            applyChartZoom(chartKey, "reset");
        }
    });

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
        drawTemperatureChart(container, seriesList, options);
    });

    container.append(chart);
}

function getChartRenderConfig(chartKey) {
    if (chartKey === "live") {
        const history = state.liveData?.observations.slice(-48) || [];
        const forecast = state.liveData?.forecast || [];
        return {
            container: elements.liveChart,
            seriesList: [
                {
                    key: "history",
                    label: "Recent readings",
                    className: "history",
                    color: "#2563eb",
                    points: history,
                },
                {
                    key: "forecast",
                    label: "Open-Meteo forecast",
                    className: "forecast",
                    color: "#0f9f8f",
                    points: forecast,
                    bridgePoint: history[history.length - 1],
                },
            ],
            options: {
                chartKey: "live",
                chartTitle: "Live Open-Meteo temperature chart",
                forecastStartTimestamp: forecast[0]?.timestamp,
                primaryForecastPoints: forecast,
                showExtrema: true,
                isComparison: false,
            },
        };
    }

    if (chartKey === "compare") {
        const history = state.observations.slice(-48);
        const liveForecast = state.liveData?.forecast || [];
        const modelForecast = state.modelForecast || [];
        return {
            container: elements.compareChart,
            seriesList: [
                {
                    key: "history",
                    label: "Recent readings",
                    className: "history",
                    color: "#2563eb",
                    points: history,
                },
                {
                    key: "live",
                    label: "Open-Meteo live",
                    className: "forecast",
                    color: "#0f9f8f",
                    points: liveForecast,
                    bridgePoint: history[history.length - 1],
                },
                {
                    key: "model",
                    label: "Local model",
                    className: "model",
                    color: "#6366f1",
                    dashed: true,
                    points: modelForecast,
                    bridgePoint: history[history.length - 1],
                },
            ],
            options: {
                chartKey: "compare",
                chartTitle: "Live Open-Meteo vs. local model comparison chart",
                forecastStartTimestamp: liveForecast[0]?.timestamp ?? modelForecast[0]?.timestamp,
                primaryForecastPoints: liveForecast,
                showExtrema: false,
                isComparison: true,
            },
        };
    }

    const history = state.observations;
    const forecast = state.modelForecast || [];
    return {
        container: elements.modelChart,
        seriesList: [
            {
                key: "history",
                label: "Observed history",
                className: "history",
                color: "#2563eb",
                points: history,
            },
            {
                key: "forecast",
                label: "Model forecast",
                className: "forecast",
                color: "#0f9f8f",
                points: forecast,
                bridgePoint: history[history.length - 1],
            },
        ],
        options: {
            chartKey: "model",
            chartTitle: "Local model temperature chart",
            forecastStartTimestamp: forecast[0]?.timestamp,
            primaryForecastPoints: forecast,
            showExtrema: true,
            isComparison: false,
        },
    };
}

function applyChartZoom(chartKey, action) {
    const config = getChartRenderConfig(chartKey);
    const points = config.seriesList.flatMap((series) => series.points);
    if (points.length < 2) {
        return;
    }
    const timestamps = points.map((item) => item.timestamp);
    const fullStart = Math.min(...timestamps);
    const fullEnd = Math.max(...timestamps);
    const current = state.chartViews[chartKey] || {
        start: fullStart,
        end: fullEnd,
    };
    let start = current.start;
    let end = current.end;
    const span = end - start;
    const center = (start + end) / 2;
    if (action === "reset") {
        start = fullStart;
        end = fullEnd;
    } else {
        const factor = action === "zoom-in" ? 0.72 : 1.4;
        const newSpan = Math.min(
            fullEnd - fullStart,
            Math.max(HOUR_MS * 8, span * factor),
        );
        start = Math.max(fullStart, center - newSpan / 2);
        end = Math.min(fullEnd, start + newSpan);
        start = Math.max(fullStart, end - newSpan);
    }
    state.chartViews[chartKey] = { start, end };
    drawTemperatureChart(config.container, config.seriesList, config.options);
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
            if (value instanceof Node) {
                cell.append(value);
            } else {
                cell.textContent = String(value);
            }
            row.append(cell);
        }
        body.append(row);
    }
    table.append(head, body);
    target.append(table);
}

function renderForecastTable(target, forecast, columnLabel, includeWeatherDetails = false) {
    const tempUnit = state.units.temperature;
    const windUnit = state.units.wind;
    const tempSym = temperatureUnitSymbol(tempUnit);
    appendTable(
        target,
        includeWeatherDetails
            ? [
                  "Date and time (local)",
                  `${columnLabel} (${tempSym})`,
                  "Conditions",
                  "Rain chance",
                  `Wind speed (${windUnitLabel(windUnit)})`,
                  "Humidity",
              ]
            : ["Date and time (local)", `${columnLabel} (${tempSym})`],
        forecast.map((item) => [
            formatLocalTime(item.timestamp),
            formatTemperature(item.temperatureC, tempUnit, 2),
            ...(includeWeatherDetails
                ? [
                      weatherConditionLabel(item.weatherCode),
                      createRainChanceCell(item.precipitationProbability),
                      formatWindSpeed(item.windSpeedKmh, windUnit, 0),
                      formatWeatherPercent(item.relativeHumidity),
                  ]
                : []),
        ]),
    );
}

function renderComparisonView(modelForecast) {
    const tempUnit = state.units.temperature;
    const tempSym = temperatureUnitSymbol(tempUnit);
    const metricsContainer = byId("compare-metrics");
    const explanationBody = byId("compare-explanation-body");
    const tableContainer = byId("compare-table");
    const downloadButton = byId("download-compare");

    metricsContainer.replaceChildren();
    explanationBody.replaceChildren();
    tableContainer.replaceChildren();

    if (!state.liveData || modelForecast.length === 0) {
        elements.compareChart.replaceChildren();
        const empty = document.createElement("p");
        empty.className = "chart-empty";
        empty.textContent =
            "Load a live Open-Meteo forecast to compare it side by side with your local statistical model.";
        elements.compareChart.append(empty);
        const explanation = document.createElement("p");
        explanation.textContent =
            "A live Open-Meteo forecast and at least 48 observed hours are needed to compare both forecasts.";
        explanationBody.append(explanation);
        setText(
            "compare-caption",
            "Switch to Live Open-Meteo API and refresh to enable live vs. model comparison.",
        );
        downloadButton.disabled = true;
        return;
    }

    const comparison = compareForecasts(state.liveData.forecast, modelForecast);
    const config = getChartRenderConfig("compare");
    drawTemperatureChart(config.container, config.seriesList, config.options);

    const cards = [
        {
            label: "Average bias (model − live)",
            value:
                comparison.count > 0
                    ? formatTemperatureDelta(comparison.meanDifferenceC, tempUnit, 2, true)
                    : "—",
            detail: "Positive means local model runs warmer",
        },
        {
            label: "Mean abs difference",
            value:
                comparison.count > 0
                    ? formatTemperatureDelta(comparison.meanAbsoluteDifferenceC, tempUnit, 2, false)
                    : "—",
            detail: `Across ${comparison.count} matching hours`,
        },
        {
            label: "Largest hourly gap",
            value: comparison.maxAbsDifference
                ? formatTemperatureDelta(
                      comparison.maxAbsDifference.absDifferenceC,
                      tempUnit,
                      2,
                      false,
                  )
                : "—",
            detail: comparison.maxAbsDifference
                ? `At ${formatLocalTime(comparison.maxAbsDifference.timestamp, false)}`
                : "No overlap",
        },
        {
            label: `Within ±${formatTemperatureDelta(1.5, tempUnit, 1, false)}`,
            value:
                comparison.count > 0
                    ? `${Math.round(comparison.agreementPercent)}%`
                    : "—",
            detail: `${comparison.withinThresholdCount} of ${comparison.count} hours`,
        },
    ];

    for (const cardData of cards) {
        const card = document.createElement("article");
        card.className = "insight-card";
        const label = document.createElement("span");
        label.textContent = cardData.label;
        const value = document.createElement("strong");
        value.textContent = cardData.value;
        const detail = document.createElement("small");
        detail.textContent = cardData.detail;
        card.append(label, value, detail);
        metricsContainer.append(card);
    }

    for (const paragraphText of buildComparisonSummary(
        comparison,
        tempUnit,
        (timestamp) => formatLocalTime(timestamp, false),
    )) {
        const paragraph = document.createElement("p");
        paragraph.textContent = paragraphText;
        explanationBody.append(paragraph);
    }

    setText(
        "compare-caption",
        `Comparing Open-Meteo live weather physics against the local 72-hour trend + seasonality baseline for ${state.liveData.metadata.displayLocation}.`,
    );

    appendTable(
        tableContainer,
        [
            "Date and time (local)",
            `Open-Meteo (${tempSym})`,
            `Local model (${tempSym})`,
            `Difference (${tempSym})`,
            "Conditions",
            "Rain chance",
        ],
        comparison.points.map((point) => [
            formatLocalTime(point.timestamp),
            formatTemperature(point.liveC, tempUnit, 2),
            formatTemperature(point.modelC, tempUnit, 2),
            formatTemperatureDelta(point.differenceC, tempUnit, 2, true),
            weatherConditionLabel(point.weatherCode),
            createRainChanceCell(point.precipitationProbability),
        ]),
    );

    downloadButton.disabled = comparison.points.length === 0;
    downloadButton.onclick = () => {
        const csv = [
            `time,open_meteo (${tempSym}),local_model (${tempSym}),difference_model_minus_live (${tempSym}),weather_code,precipitation_probability (%)`,
            ...comparison.points.map((point) =>
                [
                    new Date(point.timestamp).toISOString(),
                    convertTemperature(point.liveC, tempUnit).toFixed(2),
                    convertTemperature(point.modelC, tempUnit).toFixed(2),
                    convertTemperatureDelta(point.differenceC, tempUnit).toFixed(2),
                    point.weatherCode ?? "",
                    point.precipitationProbability ?? "",
                ].join(","),
            ),
        ].join("\r\n");
        triggerCsvDownload(csv, "live_vs_model_comparison.csv");
    };
}

function renderQuality() {
    const metrics = state.runInfo?.metrics;
    const tempUnit = state.units.temperature;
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
        ["Date and time (local)", `Temperature (${temperatureUnitSymbol(tempUnit)})`],
        state.observations.slice(-48).map((item) => [
            formatLocalTime(item.timestamp),
            formatTemperature(item.temperatureC, tempUnit, 2),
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

function triggerCsvDownload(csv, filename) {
    const link = document.createElement("a");
    const url = URL.createObjectURL(
        new Blob([csv], { type: "text/csv;charset=utf-8" }),
    );
    link.href = url;
    link.download = filename;
    link.click();
    URL.revokeObjectURL(url);
}

function setDownload(buttonId, forecast, filename, includeWeatherDetails = false) {
    const button = byId(buttonId);
    button.disabled = forecast.length === 0;
    button.onclick = () => {
        const tempUnit = state.units.temperature;
        const windUnit = state.units.wind;
        const tempSym = temperatureUnitSymbol(tempUnit);
        const windSym = windUnitLabel(windUnit);
        const csv = [
            includeWeatherDetails
                ? `time,temperature_2m (${tempSym}),weather_code,precipitation_probability (%),wind_speed_10m (${windSym}),relative_humidity_2m (%)`
                : `time,temperature_2m (${tempSym})`,
            ...forecast.map((item) => {
                const tempValue = convertTemperature(item.temperatureC, tempUnit).toFixed(2);
                const row = [new Date(item.timestamp).toISOString(), tempValue];
                if (includeWeatherDetails) {
                    const windValue = Number.isFinite(item.windSpeedKmh)
                        ? (windUnit === "mph"
                              ? item.windSpeedKmh * 0.621371
                              : item.windSpeedKmh
                          ).toFixed(1)
                        : "";
                    row.push(
                        item.weatherCode ?? "",
                        item.precipitationProbability ?? "",
                        windValue,
                        item.relativeHumidity ?? "",
                    );
                }
                return row.join(",");
            }),
        ].join("\r\n");
        triggerCsvDownload(csv, filename);
    };
}

function renderDashboard() {
    syncUnitControls();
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
    renderAlerts(modelForecast);

    if (state.liveData) {
        const liveConfig = getChartRenderConfig("live");
        drawTemperatureChart(
            liveConfig.container,
            liveConfig.seriesList,
            liveConfig.options,
        );
        renderForecastInsights(elements.liveInsights, state.liveData.forecast);
        renderDailyTemperatureSummary(
            byId("live-daily-table"),
            state.liveData.forecast,
            true,
        );
        setText(
            "live-caption",
            `Live hourly forecast from Open-Meteo for ${state.liveData.metadata.displayLocation}. Fetched ${formatLocalTime(state.liveData.fetchedAt)}${state.liveData.fromOfflineCache ? " (cached offline)" : ""}. Chart times use your browser's local timezone.`,
        );
        renderForecastTable(
            byId("live-table"),
            state.liveData.forecast,
            "Open-Meteo forecast",
            true,
        );
        setDownload(
            "download-live",
            state.liveData.forecast,
            "open_meteo_live_forecast.csv",
            true,
        );
    } else {
        elements.liveChart.replaceChildren();
        const empty = document.createElement("p");
        empty.className = "chart-empty";
        empty.textContent =
            "Choose Live Open-Meteo API and refresh to load a live forecast.";
        elements.liveChart.append(empty);
        elements.liveInsights.replaceChildren();
        renderDailyTemperatureSummary(byId("live-daily-table"), []);
        setText(
            "live-caption",
            "Choose Live Open-Meteo API and refresh to load a live forecast. Your saved observations remain available in the Model forecast tab.",
        );
        setDownload("download-live", [], "open_meteo_live_forecast.csv");
    }

    if (modelForecast.length) {
        const modelConfig = getChartRenderConfig("model");
        drawTemperatureChart(
            modelConfig.container,
            modelConfig.seriesList,
            modelConfig.options,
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

    const tempUnit = state.units.temperature;
    setText(
        "backtest-caption",
        backtest
            ? `Holdout backtest (last 24 hours): MAE ${formatTemperatureDelta(backtest.mae, tempUnit, 2, false)}, RMSE ${formatTemperatureDelta(backtest.rmse, tempUnit, 2, false)}; seasonal-naive MAE ${formatTemperatureDelta(backtest.seasonalNaiveMae, tempUnit, 2, false)}.`
            : "At least 72 hourly readings are needed for a model backtest.",
    );
    renderComparisonView(modelForecast);
    renderQuality();
    renderHistory();
}

function setActiveTab(tabId, focusTab = false) {
    for (const button of document.querySelectorAll(".tab-button")) {
        const active = button.id === tabId;
        button.classList.toggle("is-active", active);
        button.setAttribute("aria-selected", String(active));
        button.setAttribute("tabindex", active ? "0" : "-1");
        byId(button.getAttribute("aria-controls")).hidden = !active;
        if (active && focusTab) {
            button.focus();
        }
    }
}

function updateHorizonLabel() {
    const horizon = selectedHorizon();
    setText("horizon-output", `${horizon} hours`);
    byId("horizon").setAttribute("aria-valuenow", String(horizon));
}

function registerServiceWorker() {
    if (
        !("serviceWorker" in navigator) ||
        window.location.protocol === "file:"
    ) {
        return;
    }
    navigator.serviceWorker.register("./sw.js").catch(() => {
        // Service worker registration is optional in unsupported contexts.
    });
}

function bindEvents() {
    const mobileToggle = byId("mobile-controls-toggle");
    const sidebar = document.querySelector(".sidebar");
    mobileToggle.addEventListener("click", () => {
        const open = sidebar.classList.toggle("is-open");
        mobileToggle.setAttribute("aria-expanded", String(open));
    });

    const installButton = byId("install-app-button");
    window.addEventListener("beforeinstallprompt", (event) => {
        event.preventDefault();
        state.deferredInstallPrompt = event;
        installButton.hidden = false;
    });
    window.addEventListener("appinstalled", () => {
        state.deferredInstallPrompt = null;
        installButton.hidden = true;
        showNotice("Weather intelligence app installed for offline access.");
    });
    installButton.addEventListener("click", async () => {
        if (!state.deferredInstallPrompt) {
            return;
        }
        state.deferredInstallPrompt.prompt();
        await state.deferredInstallPrompt.userChoice;
        state.deferredInstallPrompt = null;
        installButton.hidden = true;
    });

    window.addEventListener("online", () => {
        setConnectionStatus("Back online · ready to refresh", "ready");
    });
    window.addEventListener("offline", () => {
        setConnectionStatus("Offline · using cached data", "offline");
    });

    for (const input of document.querySelectorAll('input[name="temp-unit"]')) {
        input.addEventListener("change", () => {
            state.units.temperature = normalizeTemperatureUnit(input.value);
            saveUnitPreferences(state.units);
            renderDashboard();
        });
    }
    for (const input of document.querySelectorAll('input[name="wind-unit"]')) {
        input.addEventListener("change", () => {
            state.units.wind = normalizeWindUnit(input.value);
            saveUnitPreferences(state.units);
            renderDashboard();
        });
    }

    byId("save-favorite-button").addEventListener("click", () => {
        try {
            saveFavoriteLocation();
        } catch (error) {
            byId("favorite-status").textContent = `Could not save favorite: ${error.message}`;
        }
    });
    byId("rename-favorite-button").addEventListener("click", openRenameFavoriteForm);
    byId("cancel-rename-button").addEventListener("click", () =>
        closeRenameFavoriteForm(true),
    );
    byId("rename-favorite-form").addEventListener("submit", confirmRenameFavorite);
    byId("rename-favorite-input").addEventListener("keydown", (event) => {
        if (event.key === "Escape") {
            event.preventDefault();
            closeRenameFavoriteForm(true);
        }
    });
    byId("remove-favorite-button").addEventListener("click", () => {
        try {
            removeFavoriteLocation();
        } catch (error) {
            byId("favorite-status").textContent = `Could not remove favorite: ${error.message}`;
        }
    });
    byId("favorite-locations").addEventListener("change", async () => {
        try {
            await selectFavoriteLocation();
        } catch (error) {
            byId("favorite-status").textContent = `Could not load favorite: ${error.message}`;
        }
    });
    byId("location-search-button").addEventListener("click", searchLocations);
    byId("location-search").addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
            event.preventDefault();
            searchLocations();
        }
    });
    byId("location-results").addEventListener("keydown", (event) => {
        const items = [...event.currentTarget.querySelectorAll("button")];
        const currentIndex = items.indexOf(document.activeElement);
        if (event.key === "ArrowDown" && items.length > 0) {
            event.preventDefault();
            items[(currentIndex + 1) % items.length].focus();
        } else if (event.key === "ArrowUp" && items.length > 0) {
            event.preventDefault();
            items[(currentIndex - 1 + items.length) % items.length].focus();
        } else if (event.key === "Escape") {
            event.preventDefault();
            event.currentTarget.hidden = true;
            byId("location-search").focus();
        }
    });
    byId("location-search").addEventListener("input", () => {
        if (byId("location-search").value.trim() !== state.locationName) {
            state.locationName = "";
        }
        renderFavoriteLocations();
    });
    for (const id of ["latitude", "longitude"]) {
        byId(id).addEventListener("input", () => {
            state.locationName = "";
            byId("location-search").value = "";
            renderFavoriteLocations();
        });
    }

    document.querySelectorAll('input[name="source"]').forEach((input) => {
        input.addEventListener("change", async () => {
            state.selectedSource = input.value;
            state.chartViews = {};
            state.chartActiveIndex = {};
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
        state.chartActiveIndex = {};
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

    const tabButtons = [...document.querySelectorAll(".tab-button")];
    for (const button of tabButtons) {
        button.addEventListener("click", () => setActiveTab(button.id));
        button.addEventListener("keydown", (event) => {
            const currentIndex = tabButtons.indexOf(button);
            let nextIndex = null;
            if (event.key === "ArrowRight") {
                nextIndex = (currentIndex + 1) % tabButtons.length;
            } else if (event.key === "ArrowLeft") {
                nextIndex = (currentIndex - 1 + tabButtons.length) % tabButtons.length;
            } else if (event.key === "Home") {
                nextIndex = 0;
            } else if (event.key === "End") {
                nextIndex = tabButtons.length - 1;
            }
            if (nextIndex !== null) {
                event.preventDefault();
                setActiveTab(tabButtons[nextIndex].id, true);
            }
        });
    }

    document.addEventListener("click", (event) => {
        const button = event.target.closest("[data-chart-action]");
        if (button) {
            applyChartZoom(button.dataset.chartKey, button.dataset.chartAction);
        }
        const resultsList = byId("location-results");
        if (
            !resultsList.hidden &&
            !event.target.closest("#location-results") &&
            !event.target.closest("#location-search-button")
        ) {
            resultsList.hidden = true;
        }
    });

    document.addEventListener("pointerdown", (event) => {
        if (!event.target.closest(".chart-card")) {
            elements.tooltip.hidden = true;
        }
    });
}

async function initialize() {
    state.units = readUnitPreferences();
    hydrateMemoryCache();
    bindEvents();
    syncUnitControls();
    updateHorizonLabel();
    updateSourceControls();
    registerServiceWorker();
    try {
        state.favorites = readFavoriteLocations();
    } catch (error) {
        state.favorites = [];
        byId("favorite-status").textContent = error.message;
    }
    renderFavoriteLocations();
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
