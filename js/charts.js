// Series colors come from the kitty/ghostty terminal palettes (dark = cyberdream,
// light = Catppuccin-Latte-derived), deepened on white to hold >=4.5:1 contrast.
// They live in CSS custom properties so the charts and DOM cannot drift apart.
const CHART_COLORS_DARK = ["#00b3e3","#ffff00","#fc1a70","#36ce5e","#f2ab47","#b388ff","#84d6eb","#ff5252","#b1ff59","#ef7fff","#38d9a9","#ff00ff"];
const CHART_COLORS_LIGHT = ["#1e66f5","#d52f83","#0a8746","#a6671f","#8260cc","#00838f","#d73e33","#098195","#5b5bd6","#b34700","#e01a80","#6b7c1e"];

const chartDark = () => (document.documentElement.dataset.theme || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")) === "dark";
const cssVar = (name, fallback) => { const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim(); return v || fallback; };
const chartColor = index => {
  const fromCss = cssVar(`--series-${(index % 12) + 1}`, "");
  if (fromCss) return fromCss;
  return (chartDark() ? CHART_COLORS_DARK : CHART_COLORS_LIGHT)[index % CHART_COLORS_LIGHT.length];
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

// ECharts wrapper. Keeps the call shape used by app.js as close as possible to the
// old uPlot wrapper: (el, label, items, options) -> chart instance or null.
// items: [{ key, label, color, live, data: [[x, y], ...] }]
function multiSeriesChart(el, label, items, options={}){
  const prepared=(items||[]).filter(item=>Array.isArray(item.data)&&item.data.length>1);
  el.innerHTML="";
  if(!prepared.length){
    const msg=(items||[]).length
      ? `${items.length} run(s) selected, but none have data for this metric.`
      : "No runs selected.";
    el.innerHTML=`<div class="empty-state">${msg} <button type="button" class="link-button" data-show-all="1">Show all runs</button></div>`;
    el.querySelector("[data-show-all]").onclick=()=>{window.dispatchEvent(new CustomEvent("agpt:show-all-runs"));};
    return null;
  }
  if(typeof echarts === "undefined"){
    el.innerHTML='<div class="empty-state">ECharts failed to load.</div>';
    return null;
  }
  const theme = chartTheme();
  const xLabel = options.progressAxis ? "run progress (%)" : options.tokensAxis ? "tokens seen (billions)" : "training step (cumulative)";
  const allY = prepared.flatMap(item=>item.data.map(p=>p[1])).filter(v => v != null && (!options.logY || v > 0));
  const clipped = options.clip ? percentileRange(prepared.map(item=>item.data.map(p=>p[1]))) : null;
  const fixed = typeof options.range === "function" ? options.range(prepared.map(item=>item.data.map(p=>p[1]))) : options.range;
  const yMin = fixed?.[0] ?? clipped?.[0];
  const yMax = fixed?.[1] ?? clipped?.[1];

  const chartEl = document.createElement("div");
  chartEl.className = "echart-host";
  chartEl.style.width = "100%";
  chartEl.style.height = (options.height || 320) + "px";
  el.appendChild(chartEl);
  const chart = echarts.init(chartEl, null, {renderer: "canvas"});

  const series = prepared.map(item => ({
    name: item.label,
    type: "line",
    // Sparse series (eval history can be a handful of checkpoints) get visible symbols so the
    // line doesn't read as continuous interpolation between measurements.
    showSymbol: options.points ?? item.data.length <= 20,
    symbolSize: options.points ? 6 : 5,
    smooth: false,
    connectNulls: true,
    lineStyle: { width: item.live ? 2.4 : 1.6, color: item.color, opacity: item.live ? 1 : 0.75 },
    itemStyle: { color: item.color },
    emphasis: { focus: "series" },
    data: item.data.map(([x, y]) => [x, (options.logY && !(y > 0)) ? null : y]),
    z: item.live ? 5 : 3,
  }));

  chart.setOption({
    animation: false,
    grid: { left: 44, right: 12, top: options.title === false ? 8 : 28, bottom: 28, containLabel: true },
    title: options.title === false ? undefined : { text: options.title || label, left: "center", top: 0, textStyle: { color: theme.fg, fontSize: 12, fontWeight: 600 } },
    tooltip: {
      trigger: "axis",
      axisPointer: { type: "cross", lineStyle: { color: theme.tick } },
      backgroundColor: cssVar("--card", theme.panel),
      borderColor: theme.tick,
      textStyle: { color: theme.fg, fontSize: 11, fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace" },
      formatter(params){
        const rows = params.filter(p => p.value && p.value[1] != null);
        if(!rows.length) return "";
        const x = rows[0].value[0];
        const xText = options.progressAxis ? `${Number(x).toFixed(1)}%` : options.tokensAxis ? `${Number(x).toFixed(1)}B` : Math.round(x).toLocaleString();
        const head = `<div style="font-weight:600;margin-bottom:4px">${xLabel.split(" (")[0]}: ${xText}</div>`;
        const body = rows
          .slice()
          .sort((a,b) => (b.value[1] ?? -Infinity) - (a.value[1] ?? -Infinity))
          .map(p => `<div style="display:flex;gap:10px;justify-content:space-between;align-items:baseline"><span><span style="display:inline-block;width:9px;height:9px;border-radius:2px;background:${p.color};margin-right:6px"></span>${p.seriesName}</span><span style="font-variant-numeric:tabular-nums">${options.scientific ? Number(p.value[1]).toExponential(2) : Number(p.value[1]).toPrecision(5)}</span></div>`)
          .join("");
        return head + body;
      },
    },
    legend: { show: false },
    xAxis: {
      type: "value", name: options.compact ? "" : xLabel, nameLocation: "middle", nameGap: 26,
      nameTextStyle: { color: theme.muted, fontSize: 11 },
      axisLine: { lineStyle: { color: theme.tick } },
      axisTick: { lineStyle: { color: theme.tick } },
      axisLabel: { color: theme.muted, fontSize: 10, formatter: v => options.progressAxis ? `${v}%` : (options.tokensAxis ? `${v}` : Math.round(v).toLocaleString()) },
      splitLine: { lineStyle: { color: theme.grid, type: "dashed" } },
      scale: true,
    },
    yAxis: {
      type: options.logY ? "log" : "value", name: options.compact ? "" : label, nameLocation: "middle", nameGap: 34,
      nameTextStyle: { color: theme.muted, fontSize: 11 },
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: { color: theme.muted, fontSize: 10, formatter: options.scientific ? (v => Number(v).toExponential(1)) : undefined },
      splitLine: { lineStyle: { color: theme.grid, type: "dashed" } },
      ...(yMin != null && yMax != null ? { min: yMin, max: yMax } : {}),
      scale: true,
    },
    series,
  }, { notMerge: true, lazyUpdate: true });

  const resize = () => chart.resize();
  const ro = new ResizeObserver(() => chart.resize());
  ro.observe(chartEl);
  chart.__agptResize = resize;
  chart.__agptObserver = ro;
  return chart;
}
