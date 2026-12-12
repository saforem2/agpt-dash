// Series colors come from the kitty/ghostty terminal palettes (dark = cyberdream,
// light = Catppuccin-Latte-derived), deepened on white to hold >=4.5:1 contrast.
// They live in CSS custom properties so the charts and DOM cannot drift apart.
// Union of the saforem2/ambivalent cycle (material-bright hues) and the terminal
// ANSI palette this dashboard used; order keeps adjacent series maximally distinct.
const CHART_COLORS_DARK = ["#2196F3","#EF5350","#33d17a","#FFA726","#AE81FF","#26c6da","#ff79c6","#ffeb3b","#5ab0ff","#5adb8f","#ffc65c","#ff8ad6","#009688","#c0c0c0","#f8f8f2","#ff5555"];
const CHART_COLORS_LIGHT = ["#0d47a1","#b71c1c","#0a8746","#8f4100","#5e2ca5","#00696e","#a1105a","#6b5d00","#0f5aa8","#0d6b3a","#8a5a00","#8e2c68","#00645a","#5a5a5a","#3a3a3a","#a11212"];

const CHART_FONT = '"Iosevka25 Semi-Condensed","Iosevka25",ui-monospace,Menlo,monospace';
const chartDark = () => (document.documentElement.dataset.theme || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")) === "dark";
const cssVar = (name, fallback) => { const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim(); return v || fallback; };
const chartColor = index => {
  const palette = chartDark() ? CHART_COLORS_DARK : CHART_COLORS_LIGHT;
  const fromCss = cssVar(`--series-${(index % palette.length) + 1}`, "");
  if (fromCss) return fromCss;
  return palette[index % palette.length];
};
const chartTheme = () => ({
  fg: cssVar("--fg", chartDark() ? "#cccccc" : "#4c4f69"),
  muted: cssVar("--muted", chartDark() ? "#99998f" : "#6c6f85"),
  grid: cssVar("--grid", chartDark() ? "#2e2e2a" : "#e4e1da"),
  tick: cssVar("--tick", chartDark() ? "#3f3f39" : "#c9c6be"),
  panel: cssVar("--panel", chartDark() ? "#232321" : "#f6f5f1"),
  accent: cssVar("--accent", chartDark() ? "#ef7fff" : "#d52f83"),
  accentInk: cssVar("--accent-ink", chartDark() ? "#1c1c1c" : "#ffffff"),
});

// Per-chart legend: native echarts legend, toggled by a card-level button.
// Items carry `key`; the strip below the chart is the control surface so many
// series stay readable. `agptLegend` lets callers swap just the legend block.
const legendOption = (show, theme) => ({
  show,
  type: 'scroll',
  bottom: 24,
  left: 0,
  right: 0,
  icon: 'roundRect',
  itemWidth: 14,
  itemHeight: 3,
  itemGap: 10,
  textStyle: { color: theme.muted, fontSize: 16, fontFamily: CHART_FONT },
  inactiveColor: theme.tick,
  inactiveBorderColor: theme.tick,
  pageIconColor: theme.muted,
  pageIconInactiveColor: theme.tick,
  pageTextStyle: { color: theme.muted, fontSize: 13 },
  tooltip: { show: true },
});

// Cross-chart pointer sync. Charts share a manual x cursor drawn per instance,
// so only the hovered chart shows a tooltip and the others follow silently.
const POINTER_SYNC = new Set();
let syncingPointer = false;

const xExtent = chart => {
  try {
    const extent = chart.getModel().getComponent('xAxis', 0)?.axis?.scale?.getExtent();
    return Array.isArray(extent) && extent.length === 2 && extent.every(Number.isFinite) ? extent : null;
  } catch { return null; }
};

const viewWindow = chart => {
  const dz = (chart.getOption().dataZoom || []).find(d => (Array.isArray(d.xAxisIndex) ? d.xAxisIndex.includes(0) : d.xAxisIndex === 0));
  const extent = xExtent(chart);
  if (!dz || !extent) return extent;
  const span = extent[1] - extent[0];
  const start = Number.isFinite(dz.start) ? dz.start : 0;
  const end = Number.isFinite(dz.end) ? dz.end : 100;
  return [extent[0] + (start / 100) * span, extent[0] + (end / 100) * span];
};

const cursorFor = chart => {
  if (chart.__agptCursor) return chart.__agptCursor;
  try { chart.__agptCursor = chart.getZr().add(new echarts.graphic.Line({ silent: true, z: 100 })); return chart.__agptCursor; }
  catch { return null; }
};
const setPointerCursor = (chart, dataX) => {
  const grid = chart.getModel().getComponent('grid', 0)?.coordinateSystem?.getRect();
  const px = chart.convertToPixel({ xAxisIndex: 0 }, dataX);
  const cursor = cursorFor(chart);
  if (!cursor) return;
  if (!Number.isFinite(px)) { cursor.hide(); return; }
  const top = grid ? grid.y : 0;
  const bottom = grid ? grid.y + grid.height : chart.getHeight();
  cursor.attr({ shape: { x1: px, x2: px, y1: top, y2: bottom }, style: { stroke: cssVar('--muted', '#8a8a8a'), lineWidth: 1, lineDash: [4, 3], opacity: 1 }, silent: true });
  cursor.show();
};

const hidePointerCursor = chart => { try { chart.__agptCursor && chart.__agptCursor.hide(); } catch {} };

function registerPointerSync(chart) {
  if (!chart || POINTER_SYNC.has(chart)) return;
  const onMove = event => {
    if (syncingPointer) return;
    const point = event?.event?.offsetX != null ? event.event : null;
    if (!point) return;
    const vm = chart.convertFromPixel({ gridIndex: 0 }, [point.offsetX, point.offsetY]);
    const value = Array.isArray(vm) ? vm[0] : vm;
    if (!Number.isFinite(value)) return;
    syncingPointer = true;
    try {
      setPointerCursor(chart, value);
      for (const other of POINTER_SYNC) {
        if (other === chart) continue;
        const win = viewWindow(other);
        if (!win || value < win[0] || value > win[1]) { hidePointerCursor(other); continue; }
        setPointerCursor(other, value);
      }
    } finally { syncingPointer = false; }
  };
  const onOut = () => {
    if (syncingPointer) return;
    syncingPointer = true;
    try { for (const other of POINTER_SYNC) hidePointerCursor(other); } finally { syncingPointer = false; }
  };
  chart.getZr().on('mousemove', onMove);
  chart.getZr().on('globalout', onOut);
  POINTER_SYNC.add(chart);
}
function unregisterPointerSync(chart) {
  POINTER_SYNC.delete(chart);
  if (chart.__agptCursor) { try { chart.getZr().remove(chart.__agptCursor); } catch {} chart.__agptCursor = null; }
}

function rollingMedian(points, window=25){
  if(!Array.isArray(points) || points.length <= 3) return points;
  const half = Math.floor(window/2), out = new Array(points.length);
  // two-heap median is overkill; small arrays + sliding window is fine
  for(let i=0;i<points.length;i++){
    const lo = Math.max(0, i-half), hi = Math.min(points.length, i+half+1);
    const vals = [];
    for(let j=lo;j<hi;j++){ const v = points[j][1]; if(Number.isFinite(v)) vals.push(v); }
    vals.sort((a,b)=>a-b);
    out[i] = [points[i][0], vals.length ? vals[vals.length>>1] : null];
  }
  return out;
}

function percentileRange(columns){
  const values = columns.flatMap(column=>column.filter(value=>value != null && Number.isFinite(value))).sort((a,b)=>a-b);
  if(values.length < 20) return null;
  const low = values[Math.floor(values.length*.01)], high = values[Math.floor(values.length*.99)];
  if(!(high > low)) return null;
  const pad = (high-low)*.05;
  return [low-pad, high+pad];
}

function scoreRange(columns){
  const values = columns.flatMap(column=>column.filter(value=>value != null && Number.isFinite(value)));
  if(!values.length) return [0,1];
  const dataLow=Math.min(...values), dataHigh=Math.max(...values);
  const span=Math.max(.05,(dataHigh-dataLow)*1.2), middle=(dataLow+dataHigh)/2;
  let low=middle-span/2, high=middle+span/2;
  if(low<0){high-=low;low=0;} if(high>1){low-=high-1;high=1;}
  return [Math.max(0,low),Math.min(1,high)];
}

// ECharts wrapper. (el, label, items, options) -> chart instance or null.
// items: [{ key, label, color, live, data: [[x, y], ...] }]
// A chart slot owns a persistent ECharts instance and an empty-state overlay.
// update() rebuilds the option in place instead of tearing down DOM/canvas.
const AXIS_POINTER_LABEL = { show: false };

function createSeriesChart(el, label, items, options={}){
  el.innerHTML = "";
  const host = document.createElement("div");
  host.className = "echart-host";
  el.appendChild(host);
  const empty = document.createElement("div");
  empty.className = "empty-state";
  empty.hidden = true;
  el.appendChild(empty);

  let chart = null;
  let ro = null;
  let preparedCache = [];
  let logY = false;
  let appliedXRangeKey = undefined; // JSON of last applied {lo,hi} range; undefined = never applied
  const legendKey = options.legendKey ? `agpt-chart-legend:${options.legendKey}` : null;
  let showLegend = false;
  if (legendKey) { try { showLegend = localStorage.getItem(legendKey) === '1'; } catch {} }
  let legendSelection = null; // seriesName -> bool, mirrored from the chart legend state
  const ensureChart = () => {
    if (chart || typeof echarts === "undefined") return chart;
    chart = echarts.init(host, null, { renderer: "canvas" });
    registerPointerSync(chart);
    ro = new ResizeObserver(() => { try { chart && chart.resize(); } catch {} });
    ro.observe(host);
    return chart;
  };
  // Shift+drag = transient box-zoom (brush select), plain drag stays pan.
  // Only deactivates the mode if we were the ones who activated it.
  let boxZoomOurs = false;
  const setBoxZoom = on => {
    if (on === boxZoomOurs) return;
    boxZoomOurs = on;
    if (chart) { try { chart.dispatchAction({ type: 'takeGlobalCursor', key: 'dataZoomSelect', dataZoomSelectActive: on }); } catch {} }
  };
  const inFormField = ev => { const t = ev.target; return t && t.closest && t.closest('input, select, textarea'); };
  const onKeyDown = ev => { if (ev.key === 'Shift' && !inFormField(ev)) setBoxZoom(true); };
  const onKeyUp = ev => { if (ev.key === 'Shift') setBoxZoom(false); };
  const onBlur = () => setBoxZoom(false);
  // Modifier+wheel zoom, handled before echarts so plain wheel can scroll the page.
  const zoomIndices = axis => { if (!chart) return []; const dz = chart.getOption().dataZoom || []; return dz.map((d, i) => axis === 'x'
    ? ((Array.isArray(d.xAxisIndex) ? d.xAxisIndex.includes(0) : d.xAxisIndex === 0) ? i : -1)
    : ((Array.isArray(d.yAxisIndex) ? d.yAxisIndex.includes(0) : d.yAxisIndex === 0) ? i : -1)).filter(i => i >= 0); };
  const onWheel = ev => {
    const axis = (ev.shiftKey && !ev.altKey) || (ev.ctrlKey && !ev.altKey && !ev.metaKey) ? 'x' : ((ev.altKey || ev.metaKey) && !ev.shiftKey ? 'y' : null);
    if (!axis || !chart) return;
    ev.preventDefault();
    ev.stopImmediatePropagation();
    const idx = zoomIndices(axis);
    if (!idx.length) return;
    const dz = (chart.getOption().dataZoom || []);
    const cur = dz.find(d => (axis === 'x'
      ? (Array.isArray(d.xAxisIndex) ? d.xAxisIndex.includes(0) : d.xAxisIndex === 0)
      : (Array.isArray(d.yAxisIndex) ? d.yAxisIndex.includes(0) : d.yAxisIndex === 0)));
    if (!cur) return;
    const span = ((cur.end ?? 100) - (cur.start ?? 0)) || 100;
    const step = Math.min(1.5, Math.max(1.05, 1 + Math.abs(ev.deltaY) / 200));
    const factor = ev.deltaY > 0 ? step : 1 / step;
    const next = Math.max(1, Math.min(100, span * factor));
    const center = ((cur.start ?? 0) + (cur.end ?? 100)) / 2;
    let start = center - next / 2, end = center + next / 2;
    if (start < 0) { end -= start; start = 0; }
    if (end > 100) { start -= end - 100; end = 100; }
    try { chart.dispatchAction({ type: 'dataZoom', dataZoomIndex: idx, start: Math.max(0, start), end: Math.min(100, end) }); } catch {}
  };
  host.addEventListener('wheel', onWheel, { capture: true, passive: false });
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);
  window.addEventListener('blur', onBlur);
  const dispose = () => {
    host.removeEventListener('wheel', onWheel, { capture: true });
    window.removeEventListener('keydown', onKeyDown);
    window.removeEventListener('keyup', onKeyUp);
    window.removeEventListener('blur', onBlur);
    if (ro) { try { ro.disconnect(); } catch {} ro = null; }
    if (chart) { unregisterPointerSync(chart); try { chart.dispose(); } catch {} chart = null; }
  };
  const optsXRangeRef = { current: null };
  const update = (nextItems, nextOptions) => {
    const opts = nextOptions || options;
    optsXRangeRef.current = "xRange" in opts ? (opts.xRange ?? null) : optsXRangeRef.current;
    const smooth = !!opts.smooth;
    const prepared = (nextItems || [])
      .filter(item => Array.isArray(item.data) && item.data.length > 1)
      .map(item => smooth ? { ...item, data: rollingMedian(item.data) } : item);
    if (!prepared.length) {
      host.style.visibility = "hidden";
      empty.hidden = false;
      const total = (nextItems || []).length;
      empty.innerHTML = `${total ? `${total} run(s) selected, but none have data for this metric.` : "No runs selected."} <button type="button" class="link-button" data-show-all="1">Show all runs</button>`;
      empty.querySelector("[data-show-all]").onclick = () => window.dispatchEvent(new CustomEvent("agpt:show-all-runs"));
      // keep the (hidden) chart in sync so a later update with data is cheap
      if (chart) chart.clear();
      return null;
    }
    empty.hidden = true;
    host.style.visibility = "visible";
    const theme = chartTheme();
    const xLabel = opts.progressAxis ? "run progress (%)" : opts.tokensAxis ? "tokens seen (billions)" : "training step (cumulative)";
    preparedCache = prepared;
    logY = !!opts.logY;
    const clipped = opts.clip ? percentileRange(prepared.map(item => item.data.map(p => p[1]))) : null;
    const fixed = typeof opts.range === "function" ? opts.range(prepared.map(item => item.data.map(p => p[1]))) : opts.range;
    const yMin = fixed?.[0] ?? clipped?.[0];
    const yMax = fixed?.[1] ?? clipped?.[1];
    const series = prepared.map(item => ({
      name: item.label,
      type: "line",
      showSymbol: item.symbol !== "none",
      symbol: item.symbol && item.symbol !== "none" ? item.symbol : (opts.defaultSymbol && opts.defaultSymbol !== "none" ? opts.defaultSymbol : "circle"),
      symbolSize: opts.points ? 8 : 6,
      smooth: false,
      connectNulls: true,
      lineStyle: { width: item.dim ? 2 : 3, color: item.color, opacity: item.dim ? 0.55 : 1, type: item.dash || 'solid' },
      itemStyle: { color: item.color, opacity: item.dim ? 0.55 : 1 },
      emphasis: { focus: 'series', blurScope: 'coordinateSystem', lineStyle: { width: 4, opacity: 1 }, itemStyle: { opacity: 1 } },
      data: item.data.map(([x, y]) => [x, (opts.logY && !(y > 0)) ? null : y]),
      z: item.live ? 5 : (item.dim ? 2 : 3),
    }));
    const option = {
      animation: false,
      grid: { left: 2, right: 6, top: opts.title === false ? 4 : 24, bottom: showLegend ? 78 : 46, containLabel: true },
      title: opts.title === false ? undefined : { text: opts.title || label, left: "center", top: 0, textStyle: { color: theme.fg, fontSize: 17, fontWeight: 600, fontFamily: CHART_FONT } },
      tooltip: {
        trigger: "axis",
        axisPointer: { type: "line", label: AXIS_POINTER_LABEL, lineStyle: { color: theme.tick } },
        backgroundColor: cssVar("--card", theme.panel),
        borderColor: theme.tick,
        textStyle: { color: theme.fg, fontSize: 16, fontFamily: CHART_FONT },
        formatter(params){
          const rows = params.filter(p => p.value && p.value[1] != null);
          if (!rows.length) return "";
          const x = rows[0].value[0];
          const xText = opts.progressAxis ? `${Number(x).toFixed(1)}%` : opts.tokensAxis ? `${Number(x).toFixed(1)}B` : Math.round(x).toLocaleString();
          const head = `<div style="font-weight:600;margin-bottom:4px">${xLabel.split(" (")[0]}: ${xText}</div>`;
          const body = rows.slice().sort((a,b) => (b.value[1] ?? -Infinity) - (a.value[1] ?? -Infinity))
            .map(p => `<div style="display:flex;gap:10px;justify-content:space-between;align-items:baseline"><span><span style="display:inline-block;width:9px;height:9px;border-radius:2px;background:${p.color};margin-right:6px"></span>${p.seriesName}</span><span style="font-variant-numeric:tabular-nums">${opts.scientific ? Number(p.value[1]).toExponential(2) : Number(p.value[1]).toPrecision(5)}</span></div>`)
            .join("");
          return head + body;
        },
      },
      toolbox: {
        right: 2,
        top: -2,
        itemSize: 14,
        itemGap: 6,
        iconStyle: { borderColor: theme.muted, borderWidth: 1.2 },
        emphasis: { iconStyle: { borderColor: theme.accent } },
        feature: {
          // Rectangle zoom: click the icon, drag a box, both axes zoom to it. Click again to exit.
          dataZoom: { yAxisIndex: 'all', title: { zoom: 'Box zoom (drag a rectangle)', back: 'Zoom out' } },
          restore: { title: 'Reset zoom' },
        },
      },
      legend: legendOption(showLegend, theme),
      xAxis: {
        type: "value", name: xLabel, nameLocation: "middle", nameGap: opts.compact ? 26 : 18,
        nameTextStyle: { color: theme.muted, fontSize: opts.compact ? 13 : 16, fontFamily: CHART_FONT },
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: { color: theme.muted, fontSize: 15, margin: 8, fontFamily: CHART_FONT, formatter: v => opts.progressAxis ? `${v}%` : (opts.tokensAxis ? `${v}` : Math.round(v).toLocaleString()) },
        splitLine: { lineStyle: { color: theme.grid, type: "dashed", width: 1 } },
        scale: true,
      },
      yAxis: {
        type: opts.logY ? "log" : "value", name: label, nameLocation: "middle", nameGap: opts.compact ? 30 : 34,
        nameTextStyle: { color: theme.muted, fontSize: opts.compact ? 13 : 17, fontFamily: CHART_FONT },
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: { color: theme.muted, fontSize: 15, margin: 8, fontFamily: CHART_FONT, formatter: v => { const n = Number(v); if (!Number.isFinite(n)) return String(v); if (opts.scientific) return n.toExponential(1); const a = Math.abs(n); if (a !== 0 && (a >= 1e6 || a < 1e-2)) return n.toExponential(1); return String(Number(n.toPrecision(3))); } },
        splitLine: { lineStyle: { color: theme.grid, type: "dashed", width: 1 } },
        min: (yMin != null && yMax != null) ? yMin : null,
        max: (yMin != null && yMax != null) ? yMax : null,
        scale: true,
      },
      dataZoom: [
        // Wheel zoom is handled by a capture-phase listener on the host (see below):
        // zrender's built-in wheel handler calls preventDefault() even when its
        // modifier check fails, which would trap plain wheel over charts.
        { type: "inside", xAxisIndex: 0, throttle: 40, filterMode: "none", zoomOnMouseWheel: false, moveOnMouseMove: true, moveOnMouseWheel: false, zoomLock: false },
        { type: "inside", yAxisIndex: 0, throttle: 40, filterMode: "none", zoomOnMouseWheel: false, moveOnMouseMove: false, moveOnMouseWheel: false, zoomLock: false },
        { type: "slider", xAxisIndex: 0, height: 12, bottom: 2, borderColor: "transparent", backgroundColor: "transparent", fillerColor: "rgba(128,128,128,0.18)", handleStyle: { color: theme.tick, borderColor: theme.muted }, moveHandleSize: 4, dataBackground: { lineStyle: { color: theme.tick }, areaStyle: { color: theme.tick, opacity: 0.15 } }, textStyle: { color: theme.muted, fontSize: 13, fontFamily: CHART_FONT }, brushSelect: true },
      ],
      series,
    };
    const c = ensureChart();
    if (!c) { empty.hidden = false; empty.textContent = "ECharts failed to load."; host.style.visibility = "hidden"; return null; }
    if (!c.__legendBound) {
      c.on('legendselectchanged', ev => {
        legendSelection = Object.assign({}, ev.selected || {});
        try { el.dispatchEvent(new CustomEvent('agpt:legend-changed', { bubbles: true, detail: { selected: legendSelection } })); } catch {}
      });
      c.__legendBound = true;
    }
    // Merge instead of replace so the x/y zoom the user just made survives
    // the 10s background refresh. `notMerge: true` rebuilt the whole option
    // (dataZoom included) on every payload, which silently undid any zoom.
    // `replaceMerge: ["series"]` still swaps the series wholesale (so a run
    // toggling off disappears) while keeping the user's dataZoom window.
    c.setOption(option, { notMerge: false, replaceMerge: ["series"], lazyUpdate: true });
    if (legendSelection) {
      try { c.setOption({ legend: { selected: legendSelection, show: showLegend } }); } catch {}
    }
    syncXRange();
    return c;
  };
  const setLegendVisible = (show) => {
    showLegend = !!show;
    if (legendKey) { try { localStorage.setItem(legendKey, showLegend ? '1' : '0'); } catch {} }
    if (!chart) return;
    // Flip via a full rebuild of the option so `grid.bottom` tracks the legend.
    try { chart.setOption({ legend: { show: showLegend }, grid: { bottom: showLegend ? 78 : 46 } }); } catch {}
    try { chart.resize(); } catch {}
  };
  const resetZoom = () => { if (!chart) return; try { chart.dispatchAction({ type: 'restore' }); } catch {} };
  // Global x-axis limits: applied as the dataZoom window (same state the wheel/slider
  // manipulate), not as a hard axis min/max, so the user can keep zooming afterwards.
  const applyXRange = (range) => {
    if (!chart) return;
    const idx = (chart.getOption().dataZoom || []).map((d, i) => i).filter(i => {
      const d = chart.getOption().dataZoom[i];
      return Array.isArray(d.xAxisIndex) ? d.xAxisIndex.includes(0) : d.xAxisIndex === 0;
    });
    if (!idx.length) return;
    try {
      if (!range) { chart.dispatchAction({ type: 'dataZoom', dataZoomIndex: idx, start: 0, end: 100 }); return; }
      const ext = xExtent(chart) || [0, 1];
      let lo = Number.isFinite(range.lo) ? range.lo : ext[0];
      let hi = Number.isFinite(range.hi) ? range.hi : ext[1];
      lo = Math.max(ext[0], Math.min(lo, ext[1]));
      hi = Math.max(ext[0], Math.min(hi, ext[1]));
      if (!(lo < hi)) return;
      chart.dispatchAction({ type: 'dataZoom', dataZoomIndex: idx, startValue: lo, endValue: hi });
    } catch {}
  };
  const syncXRange = () => {
    const key = JSON.stringify(optsXRangeRef.current ?? null);
    if (key === appliedXRangeKey) return;
    appliedXRangeKey = key;
    applyXRange(optsXRangeRef.current);
  };
  // Zoom the y axis to the data currently inside the x window (with a small pad).
  // Lets the user keep the x position and re-fit magnitude after panning/zooming.
  const fitYZoom = () => {
    if (!chart) return;
    let xMin = null, xMax = null;
    try {
      const dz = (chart.getOption().dataZoom || []).find(d => Array.isArray(d.xAxisIndex) ? d.xAxisIndex.includes(0) : d.xAxisIndex === 0);
      if (dz && Number.isFinite(dz.start) && Number.isFinite(dz.end)) {
        const xAxis = chart.getModel().getComponent('xAxis', 0);
        const extent = xAxis && xAxis.axis && xAxis.axis.scale ? xAxis.axis.scale.getExtent() : null;
        if (extent && Number.isFinite(extent[0]) && Number.isFinite(extent[1])) {
          const span = extent[1] - extent[0];
          if (span > 0) { xMin = extent[0] + (dz.start / 100) * span; xMax = extent[0] + (dz.end / 100) * span; }
        }
      }
    } catch {}
    let lo = Infinity, hi = -Infinity;
    for (const item of preparedCache) {
      for (const p of item.data) {
        const x = p[0], y = p[1];
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        if (xMin != null && (x < xMin || x > xMax)) continue;
        if (logY && !(y > 0)) continue;
        if (y < lo) lo = y;
        if (y > hi) hi = y;
      }
    }
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) return;
    if (lo === hi) { const eps = Math.abs(lo) || 1; lo -= eps * 0.05; hi += eps * 0.05; }
    else { const pad = (hi - lo) * 0.05; lo -= pad; hi += pad; }
    if (logY && lo <= 0) lo = hi / 100;
    const yZoom = (chart.getOption().dataZoom || []).findIndex(d => Array.isArray(d.yAxisIndex) ? d.yAxisIndex.includes(0) : d.yAxisIndex === 0);
    if (yZoom < 0) return;
    try { chart.dispatchAction({ type: 'dataZoom', dataZoomIndex: yZoom, startValue: lo, endValue: hi }); } catch {}
  };
  const controller = {
    update,
    resize: () => { try { chart && chart.resize(); } catch {} },
    resetZoom,
    fitYZoom,
    setLegendVisible,
    isLegendVisible: () => showLegend,
    setXRange: range => { optsXRangeRef.current = range ?? null; appliedXRangeKey = undefined; syncXRange(); },
    dispose,
  };
  update(items, options);
  return controller;
}
