/**
 * AquaPulse ESP32 — Aquaculture Water Quality Monitoring Dashboard
 * Static frontend supporting Live ESP32 Web Serial (115200 baud) and Interactive Demo Mode.
 */

"use strict";

/**
 * Dedicated Mathematical Water Quality Estimation Engine.
 * Estimates Dissolved Oxygen (mg/L) and pH from measured Temperature (°C) and TDS (ppm).
 */
const WaterChemistryModel = (() => {
  const clamp = (value, min, max) => Math.min(Math.max(value, min), max);

  /**
   * Compute derived water chemistry values.
   * @param {Object} params
   * @param {number} params.tds - Total Dissolved Solids in ppm
   * @param {number} params.tempC - Water Temperature in °C
   * @param {number} [params.aerationFactor=0.92] - Tank aeration multiplier
   * @returns {Object} Calculated water chemistry outputs and intermediates
   */
  function compute({ tds, tempC, aerationFactor = 0.92 }) {
    const safeTds = Math.max(0, Number.isFinite(tds) ? tds : 0);
    const safeTempC = clamp(Number.isFinite(tempC) ? tempC : 25, -5, 60);
    const safeAeration = clamp(Number.isFinite(aerationFactor) ? aerationFactor : 0.92, 0.1, 1.5);

    // 1. Temperature-compensated Electrical Conductivity (EC25) & Practical Salinity (S)
    const ec25 = safeTds / 0.5; // µS/cm (standard 0.5 NaCl conversion factor)
    const salinityPpt = 0.00064 * ec25; // ppt practical salinity

    // 2. Benson-Krause Oxygen Saturation Equation + Weiss Salinity Correction
    const tempK = safeTempC + 273.15;
    const lnDoFresh =
      -139.34411 +
      1.575701e5 / tempK -
      6.642308e7 / (tempK * tempK) +
      1.2438e10 / (tempK * tempK * tempK) -
      8.621949e11 / (tempK * tempK * tempK * tempK);

    const doFresh = Math.exp(lnDoFresh);

    const salinityExponent =
      salinityPpt * (0.017674 - 10.754 / tempK + 2140.7 / (tempK * tempK));
    const salinityFactor = Math.exp(-salinityExponent);

    const doEstimated = Math.max(0, doFresh * salinityFactor * safeAeration);

    // 3. Carbonate-TDS Equilibrium & Temperature Shift Model for Estimated pH
    const alkalinity = clamp(0.35 * safeTds, 10, 450); // mg/L as CaCO3
    const tempShiftPh = -0.015 * (safeTempC - 25);
    const phRaw = 6.45 + 0.68 * Math.log10(Math.max(safeTds, 10)) + tempShiftPh;
    const phEstimated = clamp(phRaw, 5.5, 9.2);

    return {
      ec25,
      salinityPpt,
      tempK,
      lnDoFresh,
      doFresh,
      salinityFactor,
      aerationFactor: safeAeration,
      doEstimated,
      alkalinity,
      tempShiftPh,
      phEstimated
    };
  }

  return { compute, clamp };
})();

/**
 * Thresholds for Aquaculture Water Quality Alarms
 */
const THRESHOLDS = {
  waterLevelMin: 25,
  tempMin: 18,
  tempMax: 32,
  tdsMax: 1000,
  doMin: 5.0,
  phMin: 6.5,
  phMax: 8.5
};

const MAX_CHART_POINTS = 60;
const MAX_CSV_ROWS = 10000;
const MAX_LOG_LINES = 80;

/**
 * Application State
 */
const state = {
  mode: "demo", // "demo" | "live"
  autoSimulate: true,
  isDraggingSlider: false,
  anchor: {
    waterLevel: 78.0,
    tds: 420,
    temp: 27.5
  },
  current: {
    waterLevel: 78.0,
    tds: 420,
    temp: 27.5,
    aerationFactor: 0.92,
    led: false,
    buzzer: false
  },
  simTick: 0,
  packetCount: 0,
  lastPacketTs: null,
  history: [],
  csvRows: [],
  serial: {
    port: null,
    reader: null,
    readableStreamClosed: null,
    keepReading: false
  },
  audioCtx: null,
  chart: null
};

/**
 * DOM References
 */
const dom = {
  modeBadge: document.getElementById("modeBadge"),
  modeLabel: document.getElementById("modeLabel"),
  connectSerialBtn: document.getElementById("connectSerialBtn"),
  connectSerialText: document.getElementById("connectSerialText"),
  downloadCsvBtn: document.getElementById("downloadCsvBtn"),
  clearLogBtn: document.getElementById("clearLogBtn"),
  csvCountBadge: document.getElementById("csvCountBadge"),
  statusBanner: document.getElementById("statusBanner"),

  alarmBanner: document.getElementById("alarmBanner"),
  alarmHeadline: document.getElementById("alarmHeadline"),
  alarmDetails: document.getElementById("alarmDetails"),
  lastUpdateText: document.getElementById("lastUpdateText"),
  packetRateText: document.getElementById("packetRateText"),

  cardWaterLevel: document.getElementById("cardWaterLevel"),
  waterLevelStatus: document.getElementById("waterLevelStatus"),
  tankFill: document.getElementById("tankFill"),
  waterLevelValue: document.getElementById("waterLevelValue"),
  headspaceValue: document.getElementById("headspaceValue"),

  cardTds: document.getElementById("cardTds"),
  tdsStatus: document.getElementById("tdsStatus"),
  tdsValue: document.getElementById("tdsValue"),
  tdsMarker: document.getElementById("tdsMarker"),
  tdsEcPreview: document.getElementById("tdsEcPreview"),
  tdsSalPreview: document.getElementById("tdsSalPreview"),

  cardTemp: document.getElementById("cardTemp"),
  tempStatus: document.getElementById("tempStatus"),
  tempValue: document.getElementById("tempValue"),
  tempFahrenheit: document.getElementById("tempFahrenheit"),
  tempMarker: document.getElementById("tempMarker"),
  tempKelvinPreview: document.getElementById("tempKelvinPreview"),
  tempDeltaPreview: document.getElementById("tempDeltaPreview"),

  cardDo: document.getElementById("cardDo"),
  doStatus: document.getElementById("doStatus"),
  doValue: document.getElementById("doValue"),
  doMarker: document.getElementById("doMarker"),
  doFreshPreview: document.getElementById("doFreshPreview"),
  aerationPreview: document.getElementById("aerationPreview"),

  cardPh: document.getElementById("cardPh"),
  phStatus: document.getElementById("phStatus"),
  phValue: document.getElementById("phValue"),
  phNeedle: document.getElementById("phNeedle"),
  alkPreview: document.getElementById("alkPreview"),
  phShiftPreview: document.getElementById("phShiftPreview"),

  cardActuators: document.getElementById("cardActuators"),
  actuatorSourceLabel: document.getElementById("actuatorSourceLabel"),
  actuatorSummaryPill: document.getElementById("actuatorSummaryPill"),
  ledRow: document.getElementById("ledRow"),
  ledStateText: document.getElementById("ledStateText"),
  buzzerRow: document.getElementById("buzzerRow"),
  buzzerStateText: document.getElementById("buzzerStateText"),
  browserAudioToggle: document.getElementById("browserAudioToggle"),
  breachCountText: document.getElementById("breachCountText"),

  autoSimToggle: document.getElementById("autoSimToggle"),
  sliderWaterLevel: document.getElementById("sliderWaterLevel"),
  sliderWaterLevelVal: document.getElementById("sliderWaterLevelVal"),
  sliderTds: document.getElementById("sliderTds"),
  sliderTdsVal: document.getElementById("sliderTdsVal"),
  sliderTemp: document.getElementById("sliderTemp"),
  sliderTempVal: document.getElementById("sliderTempVal"),
  sliderAeration: document.getElementById("sliderAeration"),
  sliderAerationVal: document.getElementById("sliderAerationVal"),
  presetButtons: document.querySelectorAll(".preset-btn"),

  mathEc25: document.getElementById("mathEc25"),
  mathSalinity: document.getElementById("mathSalinity"),
  mathKelvin: document.getElementById("mathKelvin"),
  mathDoFresh: document.getElementById("mathDoFresh"),
  mathFs: document.getElementById("mathFs"),
  mathAlk: document.getElementById("mathAlk"),
  formulaDoLive: document.getElementById("formulaDoLive"),
  formulaPhLive: document.getElementById("formulaPhLive"),

  trendChartCanvas: document.getElementById("trendChart"),
  serialLog: document.getElementById("serialLog"),
  packetCounter: document.getElementById("packetCounter")
};

/**
 * Show or hide top status banner
 */
function showBanner(message, isError = false) {
  if (!message) {
    dom.statusBanner.classList.add("hidden");
    dom.statusBanner.textContent = "";
    return;
  }
  dom.statusBanner.textContent = message;
  dom.statusBanner.classList.remove("hidden");
  dom.statusBanner.classList.toggle("error", isError);
}

/**
 * Coerce boolean-like values from JSON or CSV ("1", 1, true, "true")
 */
function parseBoolFlag(value) {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    return normalized === "1" || normalized === "true" || normalized === "on" || normalized === "yes";
  }
  return false;
}

/**
 * Parse a single line from ESP32 USB Serial.
 * Supports:
 *   1) JSON: {"waterLevel": 78, "tds": 420, "temp": 27.5, "led": false, "buzzer": false}
 *   2) CSV:  78,420,27.5,0,0
 */
function parseTelemetryLine(rawLine) {
  const line = rawLine.trim();
  if (!line) return null;

  if (line.startsWith("{") && line.endsWith("}")) {
    try {
      const obj = JSON.parse(line);
      const waterLevel = Number(obj.waterLevel ?? obj.water_level ?? obj.level);
      const tds = Number(obj.tds);
      const temp = Number(obj.temp ?? obj.temperature);

      if (!Number.isFinite(waterLevel) || !Number.isFinite(tds) || !Number.isFinite(temp)) {
        return null;
      }

      return {
        waterLevel: WaterChemistryModel.clamp(waterLevel, 0, 100),
        tds: Math.max(0, tds),
        temp,
        led: parseBoolFlag(obj.led),
        buzzer: parseBoolFlag(obj.buzzer),
        raw: line
      };
    } catch {
      return null;
    }
  }

  // Fallback comma-separated format: waterLevel,tds,temp,led,buzzer
  const parts = line.split(",").map((p) => p.trim());
  if (parts.length >= 3) {
    const waterLevel = Number(parts[0]);
    const tds = Number(parts[1]);
    const temp = Number(parts[2]);

    if (!Number.isFinite(waterLevel) || !Number.isFinite(tds) || !Number.isFinite(temp)) {
      return null;
    }

    return {
      waterLevel: WaterChemistryModel.clamp(waterLevel, 0, 100),
      tds: Math.max(0, tds),
      temp,
      led: parts.length >= 4 ? parseBoolFlag(parts[3]) : false,
      buzzer: parts.length >= 5 ? parseBoolFlag(parts[4]) : false,
      raw: line
    };
  }

  return null;
}

/**
 * Evaluate threshold breaches across measured and estimated parameters.
 */
function evaluateThresholds(reading, chemistry) {
  const breaches = [];

  if (reading.waterLevel < THRESHOLDS.waterLevelMin) {
    breaches.push({
      key: "waterLevel",
      label: `Water Level low (${reading.waterLevel.toFixed(1)}% < ${THRESHOLDS.waterLevelMin}%)`
    });
  }
  if (reading.temp < THRESHOLDS.tempMin || reading.temp > THRESHOLDS.tempMax) {
    breaches.push({
      key: "temp",
      label: `Temperature out of range (${reading.temp.toFixed(1)}°C outside ${THRESHOLDS.tempMin}–${THRESHOLDS.tempMax}°C)`
    });
  }
  if (reading.tds > THRESHOLDS.tdsMax) {
    breaches.push({
      key: "tds",
      label: `TDS high (${Math.round(reading.tds)} ppm > ${THRESHOLDS.tdsMax} ppm)`
    });
  }
  if (chemistry.doEstimated < THRESHOLDS.doMin) {
    breaches.push({
      key: "do",
      label: `Estimated DO critical (${chemistry.doEstimated.toFixed(2)} mg/L < ${THRESHOLDS.doMin.toFixed(1)} mg/L)`
    });
  }
  if (chemistry.phEstimated < THRESHOLDS.phMin || chemistry.phEstimated > THRESHOLDS.phMax) {
    breaches.push({
      key: "ph",
      label: `Estimated pH out of range (${chemistry.phEstimated.toFixed(2)} outside ${THRESHOLDS.phMin}–${THRESHOLDS.phMax})`
    });
  }

  return breaches;
}

/**
 * Optional gentle browser beep when buzzer is active and user opted in
 */
function triggerBrowserBeep() {
  if (!dom.browserAudioToggle.checked) return;
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return;

  try {
    if (!state.audioCtx) {
      state.audioCtx = new AudioCtx();
    }
    if (state.audioCtx.state === "suspended") {
      state.audioCtx.resume();
    }
    const osc = state.audioCtx.createOscillator();
    const gain = state.audioCtx.createGain();
    osc.type = "square";
    osc.frequency.setValueAtTime(2150, state.audioCtx.currentTime);
    gain.gain.setValueAtTime(0.03, state.audioCtx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.0001, state.audioCtx.currentTime + 0.14);
    osc.connect(gain);
    gain.connect(state.audioCtx.destination);
    osc.start();
    osc.stop(state.audioCtx.currentTime + 0.15);
  } catch {
    // Ignore audio context restrictions
  }
}

/**
 * Append a line to the on-screen serial packet monitor
 */
function appendSerialLog(line, isAlert) {
  const timeStr = new Date().toLocaleTimeString([], { hour12: false });
  const row = document.createElement("div");
  row.className = `serial-log-line${isAlert ? " alert-line" : ""}`;

  const timeSpan = document.createElement("span");
  timeSpan.className = "log-time";
  timeSpan.textContent = `[${timeStr}]`;

  const payloadText = document.createTextNode(line);
  row.appendChild(timeSpan);
  row.appendChild(payloadText);

  dom.serialLog.appendChild(row);
  while (dom.serialLog.childElementCount > MAX_LOG_LINES) {
    dom.serialLog.removeChild(dom.serialLog.firstElementChild);
  }
  dom.serialLog.scrollTop = dom.serialLog.scrollHeight;
}

/**
 * Initialize Chart.js or HTML5 Canvas fallback
 */
function initChart() {
  if (typeof window.Chart !== "undefined") {
    state.chart = new window.Chart(dom.trendChartCanvas, {
      type: "line",
      data: {
        labels: [],
        datasets: [
          {
            label: "Temperature (°C)",
            data: [],
            borderColor: "#f59e0b",
            backgroundColor: "rgba(245, 158, 11, 0.12)",
            borderWidth: 2,
            pointRadius: 0,
            tension: 0.28,
            yAxisID: "y"
          },
          {
            label: "Estimated DO (mg/L)",
            data: [],
            borderColor: "#22d3ee",
            backgroundColor: "rgba(34, 211, 238, 0.14)",
            borderWidth: 2.2,
            pointRadius: 0,
            tension: 0.28,
            yAxisID: "y"
          },
          {
            label: "Estimated pH",
            data: [],
            borderColor: "#a78bfa",
            backgroundColor: "rgba(167, 139, 250, 0.12)",
            borderWidth: 2,
            pointRadius: 0,
            tension: 0.28,
            yAxisID: "y"
          },
          {
            label: "TDS (ppm)",
            data: [],
            borderColor: "#10b981",
            backgroundColor: "rgba(16, 185, 129, 0.1)",
            borderWidth: 2,
            borderDash: [4, 3],
            pointRadius: 0,
            tension: 0.28,
            yAxisID: "y1"
          }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        interaction: {
          mode: "index",
          intersect: false
        },
        plugins: {
          legend: {
            labels: {
              color: "#cbd5e1",
              boxWidth: 14,
              font: { size: 12 }
            }
          }
        },
        scales: {
          x: {
            ticks: { color: "#6f8aa6", maxTicksLimit: 8 },
            grid: { color: "rgba(148, 184, 218, 0.08)" }
          },
          y: {
            type: "linear",
            position: "left",
            suggestedMin: 4,
            suggestedMax: 36,
            ticks: { color: "#9bb3cc" },
            grid: { color: "rgba(148, 184, 218, 0.09)" },
            title: {
              display: true,
              text: "°C / mg/L / pH",
              color: "#9bb3cc"
            }
          },
          y1: {
            type: "linear",
            position: "right",
            suggestedMin: 0,
            suggestedMax: 1500,
            ticks: { color: "#34d399" },
            grid: { drawOnChartArea: false },
            title: {
              display: true,
              text: "TDS (ppm)",
              color: "#34d399"
            }
          }
        }
      }
    });
  }
}

/**
 * Fallback Canvas Renderer if Chart.js CDN is unreachable
 */
function renderFallbackCanvasChart() {
  const canvas = dom.trendChartCanvas;
  const rect = canvas.parentElement.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.max(300, Math.floor(rect.width * dpr));
  canvas.height = Math.max(200, Math.floor(rect.height * dpr));

  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);
  const w = rect.width;
  const h = rect.height;

  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = "rgba(5, 12, 22, 0.35)";
  ctx.fillRect(0, 0, w, h);

  const pad = { top: 28, right: 52, bottom: 26, left: 42 };
  const plotW = w - pad.left - pad.right;
  const plotH = h - pad.top - pad.bottom;

  ctx.strokeStyle = "rgba(148, 184, 218, 0.14)";
  ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i++) {
    const y = pad.top + (plotH * i) / 4;
    ctx.beginPath();
    ctx.moveTo(pad.left, y);
    ctx.lineTo(pad.left + plotW, y);
    ctx.stroke();
  }

  const pts = state.history;
  if (pts.length < 2) return;

  const drawSeries = (getter, minVal, maxVal, color) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.beginPath();
    pts.forEach((p, idx) => {
      const x = pad.left + (idx / (pts.length - 1)) * plotW;
      const norm = (getter(p) - minVal) / (maxVal - minVal || 1);
      const y = pad.top + plotH - WaterChemistryModel.clamp(norm, 0, 1) * plotH;
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
  };

  drawSeries((p) => p.temp, 0, 42, "#f59e0b");
  drawSeries((p) => p.doEstimated, 0, 42, "#22d3ee");
  drawSeries((p) => p.phEstimated, 0, 42, "#a78bfa");
  drawSeries((p) => p.tds, 0, 2000, "#10b981");

  ctx.fillStyle = "#cbd5e1";
  ctx.font = "11px monospace";
  ctx.fillText("Temp (°C)", pad.left, 16);
  ctx.fillStyle = "#22d3ee";
  ctx.fillText("Est. DO", pad.left + 80, 16);
  ctx.fillStyle = "#a78bfa";
  ctx.fillText("Est. pH", pad.left + 150, 16);
  ctx.fillStyle = "#10b981";
  ctx.fillText("TDS (ppm)", pad.left + 220, 16);
}

/**
 * Push sample to rolling chart + CSV history and update all UI cards
 */
function processSample(sample, { recordSample = true, rawLine = null } = {}) {
  const now = new Date();
  const chem = WaterChemistryModel.compute({
    tds: sample.tds,
    tempC: sample.temp,
    aerationFactor: state.current.aerationFactor
  });

  const breaches = evaluateThresholds(sample, chem);
  const hasBreach = breaches.length > 0;

  // In Demo Mode, LED & Buzzer follow threshold breaches automatically.
  // In Live ESP32 Mode, display hardware-reported LED/Buzzer state.
  const ledActive = state.mode === "demo" ? hasBreach : Boolean(sample.led);
  const buzzerActive = state.mode === "demo" ? hasBreach : Boolean(sample.buzzer);

  state.current = {
    waterLevel: sample.waterLevel,
    tds: sample.tds,
    temp: sample.temp,
    aerationFactor: state.current.aerationFactor,
    led: ledActive,
    buzzer: buzzerActive
  };

  updateUI(sample, chem, breaches, ledActive, buzzerActive, now);

  if (recordSample) {
    state.packetCount += 1;
    const timeLabel = now.toLocaleTimeString([], { hour12: false });

    // Calculate packet rate
    if (state.lastPacketTs !== null) {
      const dtSec = Math.max(0.05, (now.getTime() - state.lastPacketTs) / 1000);
      dom.packetRateText.textContent = `Rate: ${(1 / dtSec).toFixed(1)} Hz`;
    }
    state.lastPacketTs = now.getTime();

    state.history.push({
      label: timeLabel,
      temp: sample.temp,
      tds: sample.tds,
      doEstimated: chem.doEstimated,
      phEstimated: chem.phEstimated
    });
    if (state.history.length > MAX_CHART_POINTS) {
      state.history.shift();
    }

    if (state.chart) {
      state.chart.data.labels = state.history.map((h) => h.label);
      state.chart.data.datasets[0].data = state.history.map((h) => Number(h.temp.toFixed(2)));
      state.chart.data.datasets[1].data = state.history.map((h) => Number(h.doEstimated.toFixed(3)));
      state.chart.data.datasets[2].data = state.history.map((h) => Number(h.phEstimated.toFixed(3)));
      state.chart.data.datasets[3].data = state.history.map((h) => Math.round(h.tds));
      state.chart.update();
    } else {
      renderFallbackCanvasChart();
    }

    // Record CSV row
    state.csvRows.push({
      timestamp_iso: now.toISOString(),
      mode: state.mode,
      water_level_pct: sample.waterLevel.toFixed(2),
      tds_ppm: sample.tds.toFixed(1),
      temp_c: sample.temp.toFixed(2),
      ec25_uS_cm: chem.ec25.toFixed(1),
      salinity_ppt: chem.salinityPpt.toFixed(4),
      alkalinity_mg_L: chem.alkalinity.toFixed(1),
      do_fresh_mg_L: chem.doFresh.toFixed(3),
      do_salinity_factor: chem.salinityFactor.toFixed(5),
      aeration_factor: chem.aerationFactor.toFixed(2),
      do_est_mg_L: chem.doEstimated.toFixed(3),
      ph_est: chem.phEstimated.toFixed(3),
      warning_led: ledActive ? 1 : 0,
      piezo_buzzer: buzzerActive ? 1 : 0,
      active_alerts: breaches.map((b) => b.key).join("|") || "none"
    });
    if (state.csvRows.length > MAX_CSV_ROWS) {
      state.csvRows.shift();
    }

    dom.csvCountBadge.textContent = String(state.csvRows.length);
    dom.packetCounter.textContent = `Packets: ${state.packetCount}`;

    const logPayload =
      rawLine ||
      JSON.stringify({
        waterLevel: Number(sample.waterLevel.toFixed(1)),
        tds: Math.round(sample.tds),
        temp: Number(sample.temp.toFixed(2)),
        led: ledActive,
        buzzer: buzzerActive
      });
    appendSerialLog(logPayload, hasBreach || ledActive || buzzerActive);

    if (buzzerActive) {
      triggerBrowserBeep();
    }
  }
}

/**
 * Update all DOM cards, gauges, math inspector, and alarm states
 */
function updateUI(sample, chem, breaches, ledActive, buzzerActive, now) {
  const breachKeys = new Set(breaches.map((b) => b.key));
  const hasBreach = breaches.length > 0;

  // Alarm Banner
  dom.alarmBanner.classList.toggle("alert", hasBreach);
  dom.alarmBanner.classList.toggle("optimal", !hasBreach);
  dom.alarmHeadline.textContent = hasBreach
    ? `${breaches.length} Water Quality Threshold${breaches.length > 1 ? "s" : ""} Breached`
    : "All Water Quality Parameters Optimal";
  dom.alarmDetails.textContent = hasBreach
    ? breaches.map((b) => b.label).join(" • ")
    : "Tank telemetry and estimated chemistry are within safe aquaculture thresholds.";
  dom.lastUpdateText.textContent = `Last sample: ${now.toLocaleTimeString([], { hour12: false })}`;

  // Water Level
  const wl = WaterChemistryModel.clamp(sample.waterLevel, 0, 100);
  const wlBad = breachKeys.has("waterLevel");
  dom.waterLevelValue.textContent = wl.toFixed(1);
  dom.headspaceValue.textContent = `${(100 - wl).toFixed(1)}%`;
  dom.tankFill.style.height = `${wl}%`;
  dom.tankFill.classList.toggle("low", wlBad);
  dom.cardWaterLevel.classList.toggle("breached", wlBad);
  dom.waterLevelStatus.textContent = wlBad ? "LOW" : "OK";
  dom.waterLevelStatus.className = `state-pill ${wlBad ? "state-alert" : "state-ok"}`;

  // TDS
  const tdsBad = breachKeys.has("tds");
  dom.tdsValue.textContent = Math.round(sample.tds);
  dom.tdsMarker.style.left = `${WaterChemistryModel.clamp((sample.tds / 2000) * 100, 0, 100)}%`;
  dom.tdsEcPreview.textContent = `${chem.ec25.toFixed(0)} µS/cm`;
  dom.tdsSalPreview.textContent = `${chem.salinityPpt.toFixed(2)} ppt`;
  dom.cardTds.classList.toggle("breached", tdsBad);
  dom.tdsStatus.textContent = tdsBad ? "HIGH" : "OK";
  dom.tdsStatus.className = `state-pill ${tdsBad ? "state-alert" : "state-ok"}`;

  // Temperature
  const tempBad = breachKeys.has("temp");
  const tempF = (sample.temp * 9) / 5 + 32;
  const deltaT = sample.temp - 25;
  dom.tempValue.textContent = sample.temp.toFixed(1);
  dom.tempFahrenheit.textContent = `${tempF.toFixed(1)}°F`;
  dom.tempMarker.style.left = `${WaterChemistryModel.clamp(((sample.temp - 10) / 30) * 100, 0, 100)}%`;
  dom.tempKelvinPreview.textContent = `${chem.tempK.toFixed(2)} K`;
  dom.tempDeltaPreview.textContent = `${deltaT >= 0 ? "+" : ""}${deltaT.toFixed(1)} °C`;
  dom.cardTemp.classList.toggle("breached", tempBad);
  dom.tempStatus.textContent = tempBad ? "ALERT" : "OK";
  dom.tempStatus.className = `state-pill ${tempBad ? "state-alert" : "state-ok"}`;

  // Estimated DO
  const doBad = breachKeys.has("do");
  dom.doValue.textContent = chem.doEstimated.toFixed(2);
  dom.doMarker.style.left = `${WaterChemistryModel.clamp((chem.doEstimated / 12) * 100, 0, 100)}%`;
  dom.doFreshPreview.textContent = `${chem.doFresh.toFixed(2)} mg/L`;
  dom.aerationPreview.textContent = `${Math.round(chem.aerationFactor * 100)}%`;
  dom.cardDo.classList.toggle("breached", doBad);
  dom.doStatus.textContent = doBad ? "HYPOXIC" : "OK";
  dom.doStatus.className = `state-pill ${doBad ? "state-alert" : "state-ok"}`;

  // Estimated pH
  const phBad = breachKeys.has("ph");
  dom.phValue.textContent = chem.phEstimated.toFixed(2);
  dom.phNeedle.style.left = `${WaterChemistryModel.clamp((chem.phEstimated / 14) * 100, 0, 100)}%`;
  dom.alkPreview.textContent = `${chem.alkalinity.toFixed(0)} mg/L`;
  dom.phShiftPreview.textContent = `${chem.tempShiftPh >= 0 ? "+" : ""}${chem.tempShiftPh.toFixed(3)}`;
  dom.cardPh.classList.toggle("breached", phBad);
  dom.phStatus.textContent = phBad ? "ALERT" : "OK";
  dom.phStatus.className = `state-pill ${phBad ? "state-alert" : "state-ok"}`;

  // Actuators
  const anyActuator = ledActive || buzzerActive;
  dom.actuatorSourceLabel.textContent =
    state.mode === "live" ? "Hardware State (ESP32)" : "Auto-Triggered (Demo)";
  dom.actuatorSummaryPill.textContent = anyActuator ? "ACTIVE" : "STANDBY";
  dom.actuatorSummaryPill.className = `state-pill ${anyActuator ? "state-alert" : "state-ok"}`;
  dom.cardActuators.classList.toggle("breached", anyActuator);

  dom.ledRow.dataset.active = String(ledActive);
  dom.ledStateText.textContent = ledActive ? "ON — Threshold Warning" : "OFF — Nominal";

  dom.buzzerRow.dataset.active = String(buzzerActive);
  dom.buzzerStateText.textContent = buzzerActive ? "SOUNDING — Alert Tone" : "MUTED — Standby";

  dom.breachCountText.textContent = `${breaches.length} breach${breaches.length === 1 ? "" : "es"}`;

  // Math Inspector Card
  dom.mathEc25.textContent = `${chem.ec25.toFixed(1)} µS/cm`;
  dom.mathSalinity.textContent = `${chem.salinityPpt.toFixed(3)} ppt`;
  dom.mathKelvin.textContent = `${chem.tempK.toFixed(2)} K`;
  dom.mathDoFresh.textContent = `${chem.doFresh.toFixed(3)} mg/L`;
  dom.mathFs.textContent = chem.salinityFactor.toFixed(4);
  dom.mathAlk.textContent = `${chem.alkalinity.toFixed(1)} mg/L`;

  dom.formulaDoLive.textContent =
    `ln(DO_fresh) = ${chem.lnDoFresh.toFixed(4)}  →  DO_fresh(${sample.temp.toFixed(1)}°C) = ${chem.doFresh.toFixed(3)} mg/L\n` +
    `DO_est = ${chem.doFresh.toFixed(3)} × ${chem.salinityFactor.toFixed(4)} × ${chem.aerationFactor.toFixed(2)} = ${chem.doEstimated.toFixed(3)} mg/L`;

  dom.formulaPhLive.textContent =
    `pH_est = clamp(6.45 + 0.68 × log10(max(${sample.tds.toFixed(0)}, 10)) ${chem.tempShiftPh >= 0 ? "+" : "-"} ${Math.abs(chem.tempShiftPh).toFixed(3)}, 5.5, 9.2) = ${chem.phEstimated.toFixed(3)}`;

  // Sync sliders smoothly when not dragging
  if (!state.isDraggingSlider) {
    dom.sliderWaterLevel.value = wl.toFixed(1);
    dom.sliderWaterLevelVal.textContent = `${wl.toFixed(1)}%`;

    dom.sliderTds.value = Math.round(sample.tds);
    dom.sliderTdsVal.textContent = `${Math.round(sample.tds)} ppm`;

    dom.sliderTemp.value = sample.temp.toFixed(1);
    dom.sliderTempVal.textContent = `${sample.temp.toFixed(1)} °C`;
  }
}

/**
 * Sync mode badge and enable/disable simulator-only sliders
 */
function setOperatingMode(mode) {
  state.mode = mode;
  const isLive = mode === "live";

  dom.modeBadge.dataset.mode = mode;
  dom.modeLabel.textContent = isLive ? "LIVE ESP32 USB" : "DEMO SIMULATOR";

  dom.connectSerialBtn.classList.toggle("connected", isLive);
  dom.connectSerialText.textContent = isLive ? "Disconnect ESP32" : "Connect ESP32 (USB)";

  dom.sliderWaterLevel.disabled = isLive;
  dom.sliderTds.disabled = isLive;
  dom.sliderTemp.disabled = isLive;
  dom.autoSimToggle.disabled = isLive;
  dom.presetButtons.forEach((btn) => {
    btn.disabled = isLive;
  });
}

/**
 * Web Serial API Connection & Reader Loop
 */
async function toggleSerialConnection() {
  if (state.mode === "live") {
    await disconnectSerial();
    return;
  }

  if (!("serial" in navigator)) {
    showBanner(
      "Web Serial API is not available in this browser. Open via Chrome/Edge/Opera on HTTPS or localhost to connect an ESP32. Demo Simulator remains active.",
      true
    );
    return;
  }

  try {
    showBanner("");
    const port = await navigator.serial.requestPort();
    await port.open({ baudRate: 115200 });

    state.serial.port = port;
    state.serial.keepReading = true;
    setOperatingMode("live");
    appendSerialLog("USB Serial connected @ 115200 baud. Awaiting ESP32 lines...", false);

    readSerialLoop(port);
  } catch (err) {
    if (err && err.name === "NotFoundError") {
      // User dismissed port picker
      return;
    }
    showBanner(`Could not open ESP32 serial port: ${err.message || err}`, true);
    await disconnectSerial();
  }
}

async function readSerialLoop(port) {
  const decoder = new TextDecoderStream();
  state.serial.readableStreamClosed = port.readable.pipeTo(decoder.writable);
  const reader = decoder.readable.getReader();
  state.serial.reader = reader;

  let buffer = "";

  try {
    while (state.serial.keepReading) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;

      buffer += value;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        const parsed = parseTelemetryLine(line);
        if (parsed) {
          processSample(parsed, { recordSample: true, rawLine: parsed.raw });
        } else if (line.trim()) {
          appendSerialLog(`[Unparsed] ${line.trim()}`, false);
        }
      }
    }
  } catch (err) {
    if (state.serial.keepReading) {
      showBanner(`ESP32 serial stream interrupted: ${err.message || err}. Reverted to Demo Mode.`, true);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
    await disconnectSerial(false);
  }
}

async function disconnectSerial(clearBanner = true) {
  state.serial.keepReading = false;

  if (state.serial.reader) {
    try {
      await state.serial.reader.cancel();
    } catch {
      // ignore
    }
    state.serial.reader = null;
  }

  if (state.serial.readableStreamClosed) {
    try {
      await state.serial.readableStreamClosed;
    } catch {
      // ignore
    }
    state.serial.readableStreamClosed = null;
  }

  if (state.serial.port) {
    try {
      await state.serial.port.close();
    } catch {
      // ignore
    }
    state.serial.port = null;
  }

  if (clearBanner) {
    showBanner("");
  }
  if (state.mode !== "demo") {
    setOperatingMode("demo");
    appendSerialLog("Switched back to Interactive Demo Simulator.", false);
  }
}

/**
 * Demo Mode 1 Hz Simulation Tick
 */
function runDemoTick() {
  if (state.mode !== "demo" || state.isDraggingSlider) return;

  state.simTick += 1;

  let waterLevel = state.anchor.waterLevel;
  let tds = state.anchor.tds;
  let temp = state.anchor.temp;

  if (state.autoSimulate) {
    const t = state.simTick * 0.25;
    waterLevel = WaterChemistryModel.clamp(
      state.anchor.waterLevel + Math.sin(t * 0.7) * 0.6 + (Math.random() - 0.5) * 0.25,
      0,
      100
    );
    tds = Math.max(
      0,
      state.anchor.tds + Math.sin(t * 0.5) * 6 + (Math.random() - 0.5) * 4
    );
    temp = WaterChemistryModel.clamp(
      state.anchor.temp + Math.sin(t * 0.4) * 0.18 + (Math.random() - 0.5) * 0.08,
      10,
      40
    );
  }

  processSample(
    {
      waterLevel,
      tds,
      temp,
      led: false,
      buzzer: false
    },
    { recordSample: true }
  );
}

/**
 * Export recorded telemetry + estimated chemistry to CSV
 */
function downloadCsvLog() {
  if (state.csvRows.length === 0) {
    showBanner("No telemetry samples recorded yet.", false);
    return;
  }

  const headers = Object.keys(state.csvRows[0]);
  const escapeCsv = (val) => {
    const str = String(val ?? "");
    if (str.includes(",") || str.includes('"') || str.includes("\n")) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  };

  const lines = [
    headers.join(","),
    ...state.csvRows.map((row) => headers.map((h) => escapeCsv(row[h])).join(","))
  ];

  const blob = new Blob([lines.join("\r\n")], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);

  const link = document.createElement("a");
  link.href = url;
  link.download = `aquapulse-esp32-log-${stamp}.csv`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

/**
 * Clear recorded history & chart
 */
function clearLogs() {
  state.csvRows = [];
  state.history = [];
  state.packetCount = 0;
  dom.csvCountBadge.textContent = "0";
  dom.packetCounter.textContent = "Packets: 0";
  dom.serialLog.innerHTML = "";

  if (state.chart) {
    state.chart.data.labels = [];
    state.chart.data.datasets.forEach((ds) => {
      ds.data = [];
    });
    state.chart.update();
  } else {
    renderFallbackCanvasChart();
  }
}

/**
 * Wire UI Events
 */
function bindEvents() {
  dom.connectSerialBtn.addEventListener("click", toggleSerialConnection);
  dom.downloadCsvBtn.addEventListener("click", downloadCsvLog);
  dom.clearLogBtn.addEventListener("click", clearLogs);

  if ("serial" in navigator) {
    navigator.serial.addEventListener("disconnect", (event) => {
      if (state.serial.port && event.target === state.serial.port) {
        showBanner("ESP32 USB device disconnected. Resuming Demo Simulator.", true);
        disconnectSerial(false);
      }
    });
  }

  dom.autoSimToggle.addEventListener("change", () => {
    state.autoSimulate = dom.autoSimToggle.checked;
  });

  const bindSlider = (sliderEl, readoutEl, key, formatFn) => {
    const startDrag = () => {
      state.isDraggingSlider = true;
    };
    const endDrag = () => {
      state.isDraggingSlider = false;
    };

    sliderEl.addEventListener("pointerdown", startDrag);
    sliderEl.addEventListener("pointerup", endDrag);
    sliderEl.addEventListener("change", endDrag);

    sliderEl.addEventListener("input", () => {
      const val = Number(sliderEl.value);
      readoutEl.textContent = formatFn(val);

      if (key === "aerationFactor") {
        state.current.aerationFactor = val;
      } else {
        state.anchor[key] = val;
        state.current[key] = val;
      }

      processSample(
        {
          waterLevel: state.current.waterLevel,
          tds: state.current.tds,
          temp: state.current.temp,
          led: state.current.led,
          buzzer: state.current.buzzer
        },
        { recordSample: false }
      );
    });
  };

  bindSlider(dom.sliderWaterLevel, dom.sliderWaterLevelVal, "waterLevel", (v) => `${v.toFixed(1)}%`);
  bindSlider(dom.sliderTds, dom.sliderTdsVal, "tds", (v) => `${Math.round(v)} ppm`);
  bindSlider(dom.sliderTemp, dom.sliderTempVal, "temp", (v) => `${v.toFixed(1)} °C`);
  bindSlider(dom.sliderAeration, dom.sliderAerationVal, "aerationFactor", (v) => v.toFixed(2));

  const presets = {
    optimal: { waterLevel: 78, tds: 420, temp: 27.5, aeration: 0.92 },
    "low-water": { waterLevel: 18, tds: 440, temp: 26.8, aeration: 0.92 },
    "heat-stress": { waterLevel: 65, tds: 950, temp: 34.5, aeration: 0.72 },
    "high-tds": { waterLevel: 72, tds: 1380, temp: 28.0, aeration: 0.90 }
  };

  dom.presetButtons.forEach((btn) => {
    btn.addEventListener("click", () => {
      const p = presets[btn.dataset.preset];
      if (!p || state.mode !== "demo") return;

      state.anchor.waterLevel = p.waterLevel;
      state.anchor.tds = p.tds;
      state.anchor.temp = p.temp;
      state.current.aerationFactor = p.aeration;

      dom.sliderAeration.value = p.aeration.toFixed(2);
      dom.sliderAerationVal.textContent = p.aeration.toFixed(2);

      processSample(
        {
          waterLevel: p.waterLevel,
          tds: p.tds,
          temp: p.temp,
          led: false,
          buzzer: false
        },
        { recordSample: true }
      );
    });
  });
}

/**
 * Bootstrap Dashboard
 */
document.addEventListener("DOMContentLoaded", () => {
  initChart();
  bindEvents();
  setOperatingMode("demo");

  // Seed initial sample immediately
  processSample(
    {
      waterLevel: state.anchor.waterLevel,
      tds: state.anchor.tds,
      temp: state.anchor.temp,
      led: false,
      buzzer: false
    },
    { recordSample: true }
  );

  // Run 1 Hz real-time simulation loop
  window.setInterval(runDemoTick, 1000);
});
