// agpt-dash application shell and production telemetry views.
(function(){
  "use strict";
  const METRICS=[["loss","loss (global avg)"],["grad_norm","grad norm"],["tps","tokens / sec / GPU"],["tflops","TFLOPs"],["mfu","MFU (%)"],["lr","learning rate"]];
  const EVAL_ORDER=["hellaswag","arc_challenge","arc_easy","mmlu","gsm8k","winogrande","piqa"];
  const STALE_STATES=new Set(["stale","Q","H","E"]);
  const chainLabelByKey=key=>data.chains?.[key]?.label||key;
  const focusChartSeriesNames=chart=>{ try{ return (chart.getOption()?.series||[]).map(s=>s.name); }catch{ return []; } };
  let data={}, metric="loss", focusChart=null, focusItems=[], focusLabel="loss", metricCharts=new Map(), evalCharts=new Map(), metricGrid=null, evalGrid=null, metricsBuilt=false;
  let loading=false, renderedRevision=null, resizeTimer=null, urlRuns=null;
  const $id=id=>document.getElementById(id);
  const escapeHtml=value=>String(value??"—").replace(/[&<>'"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;","'":"&#39;",'"':"&quot;"})[c]);
  const finite=value=>Number.isFinite(Number(value))?Number(value):null;
  const relativeAge=seconds=>seconds==null?"never":seconds<5?"just now":seconds<60?`${Math.floor(seconds)}s ago`:seconds<3600?`${Math.floor(seconds/60)}m ago`:seconds<86400?`${Math.floor(seconds/3600)}h ago`:`${Math.floor(seconds/86400)}d ago`;
  const dateTime=timestamp=>timestamp?new Date(timestamp*1000).toLocaleString():"—";
  const cacheAge=()=>{const local=data.cache_age_seconds??(data.cached_at?Math.max(0,Date.now()/1000-data.cached_at):null);return data.stale&&data.built_age!=null?Math.max(local??0,data.built_age):local;};
  const chainStep=chain=>finite(chain?.live_tip?.step??chain?.latest_step??chain?.series?.loss?.at(-1)?.[0]??chain?.curve?.at(-1)?.[0]);
  const chainLoss=chain=>finite(chain?.live_tip?.loss??chain?.latest_loss??chain?.series?.loss?.at(-1)?.[1]??chain?.curve?.at(-1)?.[1]);
  // Cached telemetry keeps ageing after the snapshot was taken, so every age is
  // advanced by the time elapsed locally since the cache was written.
  const sourceElapsed=()=>{const at=finite(data.cached_at);return at==null?0:Math.max(0,Date.now()/1000-at);};
  // finite(null) is 0 because Number(null)===0, so null/undefined must be
  // rejected BEFORE coercion or a chain with no age reads as age zero.
  const agedSeconds=value=>{if(value==null)return null;const base=finite(value);return base==null?null:base+sourceElapsed();};
  const isLive=chain=>{
    if(data.stale||["error","empty","stale"].includes(data.cache_status)) return false;
    if(STALE_STATES.has(chain?.queue_state)) return false;
    const window=finite(data.live_window)??300;
    if(chain?.queue_state==="R"){const tip=agedSeconds(chain.live_tip?.age);return tip==null?sourceElapsed()<=window:tip<=window;}
    if(chain?.queue_state==null) return false;
    const logAge=agedSeconds(chain?.log_age);
    return logAge!=null&&logAge<=window;
  };
  const chainOrder=()=>groupedChains().flatMap(([,keys])=>keys);
  // Fingerprint the chain payload so an unchanged backbone does not trigger a full DOM rebuild.
  const hashString=(str)=>{let h=2166136261>>>0;for(let i=0;i<str.length;i++){h^=str.charCodeAt(i);h=Math.imul(h,16777619)>>>0;}return (h>>>0).toString(16);};
  const payloadFingerprint=payload=>{
    if(!payload||!payload.chains)return "";
    const parts=[];
    for(const key of Object.keys(payload.chains).sort()){
      const c=payload.chains[key]||{};
      const loss=c.series?.loss||c.curve||[];
      const tail=loss.length?loss[loss.length-1]:[null,null];
      const evals=c.evals||{};
      const evalKeys=Object.keys(evals.history||{}).sort().join(",");
      const evalSteps=Object.values(evals.history||{}).map(v=>v.length).join(",");
      // Exclude volatile age fields: the server ticks them every poll, which would defeat the fingerprint.
      // Include the sim step and a quantised loss bucket so real progress still invalidates.
      const liveLoss = c.live_tip?.loss == null ? "" : Number(c.live_tip.loss).toFixed(4);
      parts.push([key,c.live_tip?.step??"",liveLoss,c.queue_state??"",c.latest_step??"",loss.length,tail[0],tail[1]==null?"":Number(tail[1]).toFixed(6),evalKeys,evalSteps,evals.step??""].join(":"));
    }
    return hashString(parts.join("|"));
  };
  // Sort key that matches how we explain the fleet: model family first (numeric
  // by size), then node count desc, then live first, then name. Experiments
  // (kind!=="canonical") sort after canonical chains within the same family.
  const modelRank=model=>{const n=parseFloat(String(model||"").replace(/[^0-9.]/g,""));return Number.isFinite(n)?n:999;};
  const groupKeyFor=chain=>{
    const m=String(chain.model||"unknown").toLowerCase();
    return m;
  };
  const groupLabel=key=>key==="unknown"?"unspecified":`${key} models`;
  const chainCompare=(a,b)=>{
    const A=data.chains[a],B=data.chains[b];
    const ac=A.kind!=="canonical",bc=B.kind!=="canonical"; if(ac!==bc)return ac-bc;
    const mr=modelRank(A.model)-modelRank(B.model); if(mr)return mr;
    if((B.num_nodes||0)!==(A.num_nodes||0))return (B.num_nodes||0)-(A.num_nodes||0);
    const al=isLive(A)?0:1, bl=isLive(B)?0:1; if(al!==bl)return al-bl;
    return String(A.label||a).localeCompare(String(B.label||b));
  };
  const groupedChains=()=>{
    const groups=new Map();
    for(const key of Object.keys(data.chains||{}).sort(chainCompare)){
      const gk=groupKeyFor(data.chains[key]);
      if(!groups.has(gk))groups.set(gk,[]);
      groups.get(gk).push(key);
    }
    return [...groups.entries()].sort((a,b)=>modelRank(a[0])-modelRank(b[0])||a[0].localeCompare(b[0]));
  };
  // Fixed per-chain hues: 16 evenly spaced OKLCH steps assigned by fleet order
  // (2b -> 4b -> 10b -> 20b), so color is stable across reloads and never
  // collides between chains. Fallback hash keeps unknown future chains distinct.
  // Palette index = (fleet position * 5) mod 16. Fleet order is 2b -> 4b -> 10b -> 20b,
  // so a 5-step stride keeps every consecutive chain (and every neighbor inside a family)
  // ~112deg apart on the hue wheel instead of piling up in one hue region.
  // Family = hue (2b blue, 4b green, 10b amber, 20b magenta). Within a family,
  // variants get a distinct dash + symbol so identity never rides on hue alone.
  // Fixed assignment from the Paul Tol qualitative palette (colorblind-safe):
  // 15 distinct hues + neutral grey; slot 5 (alt purple) is reserved for a future chain.
  // One palette slot per chain (16 chains, 16 slots, Tol colorblind-safe set).
  // Assignment order deliberately jumps around the hue wheel so neighbors in the
  // picker never share a hue region; dash/symbol encodes variant-of-same-family.
  // Hue encodes family (2b blue, 4b green, 10b amber, 20b magenta); lightness tier + dash
  // distinguish members within a family. Tol-adjacent hues, contrast-checked per theme.
  const CHAIN_STYLE={
    "2b_v2_512":                {fam:"2b", color:0, dash:"solid",  symbol:"none"},
    "2b_v2_512_constlr_from9200":      {fam:"2b", color:1, dash:"solid",  symbol:"none"},
    "2b_v2_512_constlr_real_fixedpos": {fam:"2b", color:2, dash:"solid",  symbol:"none"},
    "2b_v2_512_lr3.22e-5":      {fam:"2b", color:3, dash:"dotted", symbol:"circle"},
    "2b_v2_512_stage2_dolmino": {fam:"2b", color:4, dash:"dashed", symbol:"none"},
    "2b_v2_256":                {fam:"2b", color:5, dash:"solid",  symbol:"none"},
    "2b_v2_256_stage2_dolmino": {fam:"2b", color:6, dash:"dashed", symbol:"none"},
    "2b_v1_mds":                {fam:"2b", color:7, dash:"dashed", symbol:"diamond"},
    "4b_v2_512":                {fam:"4b", color:8, dash:"solid",  symbol:"none"},
    "4b_sirius_2":              {fam:"4b", color:9, dash:"dashed", symbol:"none"},
    "10b_v2_512":               {fam:"10b", color:10, dash:"solid",  symbol:"none"},
    "10b_sirius_8":             {fam:"10b", color:11, dash:"dashed", symbol:"none"},
    "20b_v2_512":               {fam:"20b", color:12, dash:"solid",  symbol:"none"},
    "20b_v2_256":               {fam:"20b", color:13, dash:"solid",  symbol:"none"},
    "20b_v2_256_gbs12288_from3000": {fam:"20b", color:14, dash:"dashed", symbol:"none"},
    "20b_polaris_128":          {fam:"20b", color:15, dash:"dotted", symbol:"circle"},
  };
  const FALLBACK_STYLE={color:0,dash:"solid",symbol:"none"};
  const chainStyle=key=>{
    if(CHAIN_STYLE[key]) return CHAIN_STYLE[key];
    let h=2166136261>>>0;
    for(let i=0;i<key.length;i++){h^=key.charCodeAt(i);h=Math.imul(h,16777619)>>>0;}
    h^=h>>>16;h=Math.imul(h,2246822507);h^=h>>>13;h=Math.imul(h,3266489909);h^=h>>>16;
    return {fam:"?",color:(h>>>0)%16,dash:"solid",symbol:"none"};
  };
  const COLOR_OVERRIDES_KEY="agpt-series-colors";
  const SYMBOL_OVERRIDES_KEY="agpt-series-symbols";
  let colorOverrides={};try{colorOverrides=JSON.parse(localStorage.getItem(COLOR_OVERRIDES_KEY)||"{}")||{};}catch{colorOverrides={};}
  let symbolOverrides={};try{symbolOverrides=JSON.parse(localStorage.getItem(SYMBOL_OVERRIDES_KEY)||"{}")||{};}catch{symbolOverrides={};}
  const seriesColor=key=>colorOverrides[key]||chartColor(chainStyle(key).color);
  // Default marker is a circle (was: implicit "none" for most runs); "auto" in the
  // picker resolves here, so overriding to "none" per run is the opt-out.
  const MARKER_DEFAULT_KEY="agpt-marker-default";
  let markerDefault="circle"; try{ const v=localStorage.getItem(MARKER_DEFAULT_KEY); if(v) markerDefault=v; }catch{}
  const defaultSymbol=()=>markerDefault;
  const setDefaultSymbol=value=>{markerDefault=value||"circle";try{localStorage.setItem(MARKER_DEFAULT_KEY,markerDefault);}catch{}};
  const seriesSymbol=key=>symbolOverrides[key]||defaultSymbol();
  const seriesSymbolOverride=key=>symbolOverrides[key]||null;

  const setSeriesColor=(key,value)=>{if(value){colorOverrides={...colorOverrides,[key]:value};}else{const next={...colorOverrides};delete next[key];colorOverrides=next;}localStorage.setItem(COLOR_OVERRIDES_KEY,JSON.stringify(colorOverrides));};
  const setSeriesSymbol=(key,value)=>{if(value&&value!=="auto"){symbolOverrides={...symbolOverrides,[key]:value};}else{const next={...symbolOverrides};delete next[key];symbolOverrides=next;}localStorage.setItem(SYMBOL_OVERRIDES_KEY,JSON.stringify(symbolOverrides));};
  const resetSeriesColors=()=>{colorOverrides={};localStorage.removeItem(COLOR_OVERRIDES_KEY);symbolOverrides={};localStorage.removeItem(SYMBOL_OVERRIDES_KEY);};
  const hasColorOverrides=()=>Object.keys(colorOverrides).length>0||Object.keys(symbolOverrides).length>0;
  var hidden;
  // Default: everything visible (explicit, simple). Users hide via the legend; "live only" is the filter button.
  let storedHidden=null;try{storedHidden=JSON.parse(localStorage.getItem("agpt-hidden-runs"));}catch{storedHidden=null;}
  hidden=new Set(Array.isArray(storedHidden)?storedHidden:[]);
  const saveHidden=()=>localStorage.setItem("agpt-hidden-runs",JSON.stringify([...hidden]));
  const params=new URLSearchParams(location.search);
  if(METRICS.some(([key])=>key===params.get("metric")))metric=params.get("metric");
  // An empty `runs=` is almost always a hand-edited/stale URL, not "select nothing".
  const urlRunList=(params.get("runs")||"").split(",").map(s=>s.trim()).filter(Boolean);
  urlRuns=urlRunList.length?new Set(urlRunList):null;

  const prefersDark=matchMedia("(prefers-color-scheme: dark)");
  function currentTheme(){
    const saved=localStorage.getItem("agpt-theme");
    return saved==="light"||saved==="dark"?saved:(prefersDark.matches?"dark":"light");
  }
  function applyTheme(theme){
    document.documentElement.dataset.theme=theme;
    document.body?.classList.toggle("dark",theme==="dark"); // kept for any legacy hooks
  }
  applyTheme(currentTheme());
  prefersDark.addEventListener?.("change",()=>{if(!localStorage.getItem("agpt-theme")){applyTheme(currentTheme());renderCharts();}});
  $id("tokens-axis").checked=params.get("x")==="tokens";
  $id("progress-axis").checked=params.get("x")==="progress";
  $id("log-y").checked=params.get("log")==="1";
  $id("clip-outliers").checked=params.get("clip")==="1";
  $id("smooth-series").checked=params.get("smooth")!=="0";
  function syncOptionControls(){for(const name of ["tokens","progress","log","clip","smooth"]){const source=document.querySelector(`[data-chart-option="${name}"]`);document.querySelectorAll(`[data-chart-option="${name}"]`).forEach(input=>input.checked=source.checked);}}
  syncOptionControls();
  window.toggleTheme=()=>{const next=currentTheme()==="dark"?"light":"dark";localStorage.setItem("agpt-theme",next);applyTheme(next);renderCharts();renderLegend();};
  window.switchView=(name,updateHash=true)=>{if(!$id("view-"+name))name="overview";document.querySelectorAll(".tabs a").forEach(a=>a.classList.toggle("active",a.dataset.view===name));document.querySelectorAll(".view").forEach(section=>section.classList.toggle("active",section.id==="view-"+name));if(updateHash){const url=new URL(location.href);url.hash=name;history.replaceState(null,"",url);}if(name==="metrics"&&data.chains){renderMetrics();requestAnimationFrame(()=>resizeAllCharts());}};

  // View state (metric/axis/hidden runs) persists in localStorage, not the address bar.
  // The URL only carries the top-level view hash, so sharing/ bookmarking stays short.
  function syncUrl(){
    if(!data.chains)return;
    const url=new URL(location.href);
    for(const k of ["metric","x","log","clip","runs","smooth"])url.searchParams.delete(k);
    if(!$id("smooth-series").checked) url.searchParams.set("smooth","0");
    history.replaceState(null,"",url);
  }

  function setStatus(){
    const status=data.cache_status||(data.stale?"stale":"fresh"),pill=$id("status-pill");
    const sourceAge=data.built_age!=null?relativeAge(data.built_age).replace(" ago"," old"):null;
    const labels={fresh:"live",refreshing:"refreshing…",error:"offline · cached",empty:"waiting for data"};
    pill.textContent=status==="stale"&&sourceAge?`cached · ${sourceAge}`:(labels[status]||status);
    pill.classList.toggle("live",status==="fresh"||status==="refreshing");pill.classList.toggle("stale",!["fresh","refreshing"].includes(status));
    pill.title=data.cache_error||data.stale_reason||(status==="stale"&&sourceAge?`Aurora backbone is ${sourceAge}; rebuild requested automatically.`:`Data is ${relativeAge(cacheAge())}`);
    $id("foot-stream").textContent=pill.textContent;
    const banner=$id("stale-banner");banner.hidden=!data.stale;
    if(data.stale)banner.textContent=`Showing cached Aurora backbone data from ${relativeAge(cacheAge())}. Live-state indicators may not be current.${data.stale_reason?` ${data.stale_reason}`:""}`;
  }
  function renderSummary(){const values=Object.values(data.chains||{}),steps=values.map(chainStep).filter(v=>v!=null),nodes=values.map(c=>finite(c.num_nodes)).filter(v=>v!=null).reduce((a,b)=>a+b,0);$id("summary-runs").textContent=values.length.toLocaleString();$id("summary-step").textContent=steps.length?Math.max(...steps).toLocaleString():"—";$id("summary-nodes").textContent=nodes?nodes.toLocaleString():"—";$id("summary-age").textContent=relativeAge(cacheAge());}

  const axisMode=()=>$id("progress-axis").checked?"progress":$id("tokens-axis").checked?"tokens":"step";
  function transformSeries(chain,series){
    const mode=axisMode();if(mode==="step")return series;
    const perStep=(chain.gbs||0)*(chain.seq_len||0);if(!perStep)return null;
    if(mode==="tokens"){const prior=(chain.prior_tokens||0)/1e9;return series.map(point=>[prior+point[0]*perStep/1e9,point[1]]);}
    if(!chain.token_target)return null;return series.map(point=>[point[0]*perStep/chain.token_target*100,point[1]]);
  }
  function seriesFor(key,chain,metricKey=metric){
    let series=((chain.series||{})[metricKey]||[]).slice();const tip=chain.live_tip;
    if(tip&&tip[metricKey]!=null&&tip.step!=null&&(!series.length||tip.step>series.at(-1)[0]))series.push([tip.step,tip[metricKey]]);
    if(!series.length)return null;
    return transformSeries(chain,series);
  }
  function evalSeriesFor(chain,task){const series=chain.evals?.history?.[task];return series?.length?transformSeries(chain,series.slice()):null;}
  function chartItems(getter,itemMetric=focusLabel){const anyLive=chainOrder().some(key=>!hidden.has(key)&&isLive(data.chains[key]));return chainOrder().filter(key=>!hidden.has(key)).map(key=>{const chain=data.chains[key],st=chainStyle(key);return {key,chain,metricLabel:itemMetric,label:chain.label||key,data:getter(key,chain),color:seriesColor(key),dash:st.dash,symbol:seriesSymbol(key),live:isLive(chain),dim:anyLive&&!isLive(chain)};}).filter(item=>item.data?.length);}
  const readXRange=()=>{const minEl=document.querySelector(".js-x-min"),maxEl=document.querySelector(".js-x-max");if(!minEl)return null;const lo=parseFloat(minEl.value),hi=parseFloat(maxEl.value);const hasLo=Number.isFinite(lo),hasHi=Number.isFinite(hi);if(!hasLo&&!hasHi)return null;if(hasLo&&hasHi&&lo>=hi)return {invalid:true};return {lo:hasLo?lo:null,hi:hasHi?hi:null};};
  const xRangeIsReady=r=>!!r && !r.invalid;
  function chartOptions(extra={}){return {axisMode:axisMode(),tokensAxis:$id("tokens-axis").checked,progressAxis:$id("progress-axis").checked,logY:$id("log-y").checked,clip:$id("clip-outliers").checked,smooth:$id("smooth-series").checked,tooltip:tooltipHtml,defaultSymbol:defaultSymbol(),xRange:xRangeIsReady(readXRange())?readXRange():null,...extra};}
  function rawStep(item,x){const chain=item.chain,perStep=(chain.gbs||0)*(chain.seq_len||0),mode=axisMode();if(mode==="step")return Math.round(x);if(!perStep)return null;if(mode==="tokens")return Math.round((x*1e9-(chain.prior_tokens||0))/perStep);return chain.token_target?Math.round(x/100*chain.token_target/perStep):null;}
  function tooltipHtml(item,x,value){const chain=item.chain,step=rawStep(item,x),perStep=(chain.gbs||0)*(chain.seq_len||0),tokens=step==null||!perStep?null:((chain.prior_tokens||0)+step*perStep)/1e9;return `<strong style="color:${item.color}">${escapeHtml(item.label)}</strong><div class="chart-tooltip-row"><span>${axisMode()==="progress"?"progress":axisMode()==="tokens"?"tokens":"step"}</span><b>${axisMode()==="progress"?x.toFixed(1)+"%":axisMode()==="tokens"?x.toFixed(1)+"B":step?.toLocaleString()||"—"}</b></div><div class="chart-tooltip-row"><span>${escapeHtml(item.metricLabel||focusLabel)}</span><b>${Number(value).toPrecision(5)}</b></div><div class="chart-tooltip-row"><span>step</span><b>${step?.toLocaleString()||"—"}</b></div><div class="chart-tooltip-row"><span>tokens</span><b>${tokens==null?"—":tokens.toFixed(1)+"B"}</b></div><div class="chart-tooltip-row"><span>throughput</span><b>${finite(chain.live_tip?.tps??chain.wb_tps)?.toFixed(0)??"—"} tok/s/GPU</b></div><div class="chart-tooltip-row"><span>run updated</span><b>${runAge(chain)}</b></div>`;}
  function renderFocus(){focusLabel=METRICS.find(item=>item[0]===metric)?.[1]||metric;focusItems=chartItems((key,chain)=>seriesFor(key,chain),focusLabel);const opts=chartOptions({height:360,scientific:metric==="lr",title:`${focusLabel} · all chains`});if(!focusChart){focusChart=createSeriesChart($id("focus-chart"),focusLabel,focusItems,{...opts,legendKey:'focus'});}else focusChart.update(focusItems,opts);syncLegendToggle($id("focus-legend-toggle"),()=>focusChart);}
  function renderTabs(){const el=$id("metric-tabs");el.innerHTML="";for(const [key,label] of METRICS){const button=document.createElement("button");button.type="button";button.textContent=label;button.setAttribute("aria-selected",String(key===metric));button.onclick=()=>{metric=key;syncUrl();renderTabs();renderFocus();};el.appendChild(button);}}
  function runAge(chain){const tipAge=agedSeconds(chain.live_tip?.age);if(isLive(chain)&&tipAge!=null)return relativeAge(tipAge);const stamp=finite(chain.updated_ts)??finite(chain.wb_ts);if(stamp)return relativeAge(Math.max(0,Date.now()/1000-stamp));const logAge=agedSeconds(chain.log_age);if(logAge!=null)return relativeAge(logAge);return "reference";}
  function filteredKeys(){const query=($id("run-search")?.value||"").trim().toLowerCase(),model=$id("run-model")?.value||"",nodes=$id("run-nodes")?.value||"",status=$id("run-status")?.value||"";return chainOrder().filter(key=>{const chain=data.chains[key],live=isLive(chain);return (!query||`${key} ${chain.label||""}`.toLowerCase().includes(query))&&(!model||chain.model===model)&&(!nodes||String(chain.num_nodes)===nodes)&&(!status||(status==="live")===live);});}
  const collapsedGroups=new Set(JSON.parse(localStorage.getItem("agpt-collapsed-groups")||"[]"));
  const saveCollapsed=()=>localStorage.setItem("agpt-collapsed-groups",JSON.stringify([...collapsedGroups]));
  function makeRunButton(key){
    const chain=data.chains[key];
    const wrap=document.createElement("div");
    wrap.className="run-item-wrap";
    const button=document.createElement("button");
    button.type="button";button.className="run-item"+(hidden.has(key)?" off":"");
    button.dataset.key=key;
    button.setAttribute("aria-pressed",String(!hidden.has(key)));
    button.title=`${hidden.has(key)?"Show":"Hide"} ${chain.label||key} (alt/⌘-click to solo)`;
    const st=chainStyle(key);const dash=st.dash==="dashed"?"6 3":st.dash==="dotted"?"1.5 3":"none";
    button.innerHTML=`<svg class="swatch" viewBox="0 0 28 10" width="28" height="10" aria-hidden="true"><line x1="0" y1="5" x2="28" y2="5" stroke="${seriesColor(key)}" stroke-width="2.4" stroke-linecap="round" stroke-dasharray="${dash}"/></svg><span class="name">${escapeHtml(chain.label||key)}</span>${isLive(chain)?'<span class="live-mark">live</span>':""}<span class="run-age">${escapeHtml(runAge(chain))}</span>`;
    const toggle=solo=>{if(solo)hidden=new Set(chainOrder().filter(candidate=>candidate!==key));else hidden.has(key)?hidden.delete(key):hidden.add(key);saveHidden();syncUrl();renderLegend();renderCharts();};
    button.onclick=event=>toggle(event.altKey||event.metaKey);
    button.ondblclick=event=>{event.preventDefault();toggle(true);};
    button.addEventListener("mouseenter",()=>{window.dispatchEvent(new CustomEvent("agpt:highlight-run",{detail:{key,on:true}}));});
    button.addEventListener("mouseleave",()=>{window.dispatchEvent(new CustomEvent("agpt:highlight-run",{detail:{key,on:false}}));});
    button.addEventListener("focus",()=>{window.dispatchEvent(new CustomEvent("agpt:highlight-run",{detail:{key,on:true}}));});
    button.addEventListener("blur",()=>{window.dispatchEvent(new CustomEvent("agpt:highlight-run",{detail:{key,on:false}}));});
    wrap.appendChild(button);
    const picker=document.createElement("input");
    picker.type="color";picker.className="run-color";picker.value=seriesColor(key);picker.title=`Color for ${chain.label||key}`;
    picker.setAttribute("aria-label",`Color for ${chain.label||key}`);
    picker.addEventListener("input",event=>{setSeriesColor(key,event.target.value);renderLegend();renderCharts();});
    wrap.appendChild(picker);
    const sym=document.createElement("select");
    sym.className="run-symbol";sym.title=`Marker for ${chain.label||key}`;sym.setAttribute("aria-label",`Marker for ${chain.label||key}`);
    const symbols=[["auto","inherit"],["circle","circle"],["rect","square"],["triangle","triangle"],["diamond","diamond"],["pin","pin"],["arrow","arrow"],["none","none (hide)"]];
    const current=symbolOverrides[key]||"auto";
    sym.innerHTML=symbols.map(([v,label])=>`<option value="${v}"${v===current?" selected":""}>${label}</option>`).join("");
    sym.addEventListener("change",event=>{const v=event.target.value==="auto"?null:event.target.value;setSeriesSymbol(key,v);renderCharts();});
    wrap.appendChild(sym);
    return wrap;
  }
  function updateRunButtonStates(el){
    for(const btn of el.querySelectorAll("button.run-item")){
      const key=btn.dataset.key; if(key==null) continue;
      const off=hidden.has(key);
      btn.classList.toggle("off", off);
      btn.setAttribute("aria-pressed", String(!off));
      const chain=data.chains[key];
      const age=btn.querySelector(".run-age");
      if(age&&chain) age.textContent=runAge(chain);
      const live=btn.querySelector(".live-mark");
      const shouldLive=chain?isLive(chain):false;
      if(shouldLive&&!live){const span=document.createElement("span");span.className="live-mark";span.textContent="live";btn.insertBefore(span,age);} else if(!shouldLive&&live){live.remove();}
    }
    for(const head of el.querySelectorAll(".run-group-head")){
      const group=head.closest(".run-group"); if(!group)continue;
      const gk=group.dataset.group; const collapsed=collapsedGroups.has(gk);
      group.classList.toggle("collapsed",collapsed);
      head.setAttribute("aria-expanded",String(!collapsed));
      const action=head.querySelector(".run-group-action"); if(action)action.textContent=collapsed?"expand":"collapse";
    }
  }
  function renderRunButtons(el){
    if(!el)return;
    // Cheap path: if the desired HTML signature matches current DOM, refresh only pressed/age text.
    // Rebuilding every refresh recreates buttons and breaks focus/hover.
    const signature=JSON.stringify({hidden:[...hidden].sort(),collapsed:[...collapsedGroups].sort(),filter:el.id==="metrics-run-filter"?filteredKeys():null,live:chainOrder().filter(k=>isLive(data.chains[k])),colors:colorOverrides});
    if(el.dataset.sig===signature){updateRunButtonStates(el);return;}
    el.dataset.sig=signature;
    el.innerHTML="";
    const filtering=el.id==="metrics-run-filter";
    const allowed=filtering?new Set(filteredKeys()):null;
    const groups=groupedChains().map(([gk,keys])=>[gk, keys.filter(k=>!allowed||allowed.has(k))]).filter(([,keys])=>keys.length);
    if(!groups.length){
      el.innerHTML='<div class="empty-state">No runs match these filters.</div>';
      if(hidden.size){const btn=document.createElement("button");btn.type="button";btn.className="link-button";btn.textContent="show all runs";btn.onclick=()=>{hidden.clear();saveHidden();syncUrl();renderLegend();renderCharts();};el.firstElementChild.appendChild(btn);}
      return;
    }
    for(const [gk,keys] of groups){
      const group=document.createElement("section");
      group.className="run-group"+(collapsedGroups.has(gk)?" collapsed":"");
      group.dataset.group=gk;
      const visible=keys.filter(k=>!hidden.has(k)).length;
      const live=keys.filter(k=>isLive(data.chains[k])).length;
      const head=document.createElement("button");
      head.type="button";head.className="run-group-head";head.setAttribute("aria-expanded",String(!collapsedGroups.has(gk)));
      head.innerHTML=`<span class="run-group-name">${escapeHtml(groupLabel(gk))}</span><span class="run-group-meta">${visible}/${keys.length} shown${live?` · ${live} live`:""}</span><span class="run-group-action">${collapsedGroups.has(gk)?"expand":"collapse"}</span>`;
      head.onclick=()=>{collapsedGroups.has(gk)?collapsedGroups.delete(gk):collapsedGroups.add(gk);saveCollapsed();renderLegend();};
      const items=document.createElement("div");items.className="run-group-items";
      for(const key of keys)items.appendChild(makeRunButton(key));
      // group-level show/hide: clicking the action chip toggles collapse; double-click toggles visibility of the whole group
      head.ondblclick=event=>{event.preventDefault();const allVisible=keys.every(k=>!hidden.has(k));for(const k of keys){if(allVisible)hidden.add(k);else hidden.delete(k);}saveHidden();syncUrl();renderLegend();renderCharts();};
      head.title="Click to collapse; double-click to show/hide this group";
      group.append(head,items);el.appendChild(group);
    }
  }
  function syncResetColors(){const btns=document.querySelectorAll("[data-reset-colors]");btns.forEach(b=>{b.hidden=!hasColorOverrides();});}
  function renderLegend(){renderRunButtons($id("legend"));renderRunButtons($id("metrics-run-filter"));const count=$id("metrics-run-count"),matching=filteredKeys(),visible=matching.filter(key=>!hidden.has(key)).length;if(count)count.textContent=`${visible} of ${matching.length} matching selected · ${chainOrder().length-hidden.size} total visible`;syncResetColors();}
  function populateFilters(){for(const [id,values,suffix] of [["run-model",[...new Set(chainOrder().map(key=>data.chains[key].model))].sort(),""],["run-nodes",[...new Set(chainOrder().map(key=>data.chains[key].num_nodes))].sort((a,b)=>a-b)," nodes"]]){const select=$id(id),current=select.value;while(select.options.length>1)select.remove(1);for(const value of values){const option=document.createElement("option");option.value=value;option.textContent=`${value}${suffix}`;select.appendChild(option);}select.value=current;}}

  function renderBoard(){const tbody=document.querySelector("#board-table tbody");tbody.innerHTML="";for(const key of chainOrder()){const chain=data.chains[key],step=chainStep(chain),loss=chainLoss(chain),live=isLive(chain),tr=document.createElement("tr"),button=document.createElement("button");button.textContent="details";button.onclick=()=>openModal(key);tr.innerHTML=`<td><a href="#">${escapeHtml(chain.label||key)}</a></td><td>${step==null?"—":step.toLocaleString()}</td><td>${loss==null?"—":loss.toFixed(4)}</td><td>${chain.pct_target==null?"—":Number(chain.pct_target).toFixed(1)+"%"}</td><td>${finite(chain.live_tip?.tps??chain.wb_tps)?.toFixed(0)??"—"}</td><td><span class="pill ${live?"live":"stale"}">${escapeHtml(live?"live":(chain.queue_state||"idle"))}</span></td><td></td>`;tr.querySelector("a").onclick=event=>{event.preventDefault();openModal(key);};tr.lastElementChild.appendChild(button);tbody.appendChild(tr);}}
  function renderEvalTable(){const body=$id("eval-score-table").querySelector("tbody"),scored=chainOrder().map(key=>[key,data.chains[key]]).filter(([,chain])=>Object.keys(chain.evals?.scores||{}).length);if(!scored.length){body.innerHTML='<tr><td class="empty-state">No evaluated checkpoints yet.</td></tr>';return;}const seen=[];scored.forEach(([,chain])=>Object.keys(chain.evals.scores).forEach(task=>{if(!seen.includes(task))seen.push(task);}));const tasks=EVAL_ORDER.filter(t=>seen.includes(t)).concat(seen.filter(t=>!EVAL_ORDER.includes(t)));body.innerHTML=`<tr><th>chain</th><th>step</th>${tasks.map(t=>`<th>${escapeHtml(t)}</th>`).join("")}</tr>`+scored.map(([key,chain])=>`<tr><td>${escapeHtml(chain.label||key)}</td><td>${chain.evals.step?.toLocaleString()||"—"}</td>${tasks.map(t=>`<td>${chain.evals.scores[t]==null?"—":Number(chain.evals.scores[t]).toFixed(3)}</td>`).join("")}</tr>`).join("");}

  const GRID_COLUMNS=12;
  function loadGridLayout(name){try{return JSON.parse(localStorage.getItem("agpt-grid:"+name)||"null");}catch{return null;}}
  function saveGridLayout(name, grid){try{localStorage.setItem("agpt-grid:"+name, JSON.stringify(grid.save(false)));}catch{}}
  function initGrid(container, name){
    if(typeof GridStack==="undefined") return null;
    const grid=GridStack.init({column:GRID_COLUMNS,cellHeight:26,margin:10,float:false,animate:false,resizable:{handles:"se"},draggable:{handle:".chart-drag"}},container);
    const saved=loadGridLayout(name);
    if(Array.isArray(saved)&&saved.length){try{grid.load(saved,false);}catch{}}
    grid.on("change",()=>saveGridLayout(name,grid));
    grid.on("resizestop",()=>resizeAllCharts());
    return grid;
  }
  const chartLegendKey = panelKey => String(panelKey || "").replace(/^[^:]+:/, "");
  const syncLegendToggle = (btn, findChart) => {
    if (!btn) return;
    const c = findChart();
    const on = !!(c && c.isLegendVisible && c.isLegendVisible());
    btn.setAttribute("aria-pressed", String(on));
    btn.classList.toggle("on", on);
  };
  const bindLegendToggle = (id, findChart) => {
    const btn = $id(id);
    if (!btn || btn.dataset.bound === "1") return;
    btn.dataset.bound = "1";
    btn.onclick = () => { const c = findChart(); if (!c || !c.setLegendVisible) return; c.setLegendVisible(!(c.isLegendVisible && c.isLegendVisible())); syncLegendToggle(btn, findChart); };
  };
  const makeLegendToggle = (panelKey, findChart) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "chart-legend-toggle";
    btn.textContent = "legend";
    btn.title = "Toggle legend for this chart";
    btn.setAttribute("aria-pressed", "false");
    btn.dataset.legendToggle = chartLegendKey(panelKey);
    try { if (localStorage.getItem("agpt-chart-legend:" + chartLegendKey(panelKey)) === "1") { btn.setAttribute("aria-pressed", "true"); btn.classList.add("on"); } } catch {}
    const sync = () => { const c = findChart(); const on = !!(c && c.isLegendVisible && c.isLegendVisible()); btn.setAttribute("aria-pressed", String(on)); btn.classList.toggle("on", on); };
    btn.onclick = () => { const c = findChart(); if (!c || !c.setLegendVisible) return; c.setLegendVisible(!(c.isLegendVisible && c.isLegendVisible())); sync(); };
    btn.sync = sync;
    return btn;
  };
  function makeChartCard(container,title,panelKey,gridKey){
    const item=document.createElement("div");
    item.className="grid-stack-item";
    item.setAttribute("gs-id",panelKey);
    item.dataset.gridId=panelKey;
    item.setAttribute("gs-w","4");
    item.setAttribute("gs-h",gridKey==="eval"?"10":"12");
    item.setAttribute("gs-min-w","3");
    item.setAttribute("gs-min-h","8");
    const content=document.createElement("div");
    content.className="grid-stack-item-content metric-card";
    const heading=document.createElement("h4");
    const grip=document.createElement("button");grip.type="button";grip.className="chart-drag";grip.title="drag to rearrange";grip.textContent="\u283f";grip.setAttribute("aria-label","drag to rearrange");
    const name=document.createElement("span");name.textContent=title;
    const button=document.createElement("button");button.className="chart-expand";button.type="button";button.textContent="\u26F6";button.title="Expand chart";button.setAttribute("aria-label",`Expand ${title}`);
    button.onclick=()=>openChartModal(panelKey,title);
    const findChart=()=>metricCharts.get(panelKey.replace(/^metric:/,""))||evalCharts.get(panelKey.replace(/^eval:/,""));
    const reset=document.createElement("button");reset.type="button";reset.className="chart-reset";reset.textContent="\u21BA";reset.title="Reset zoom (y included)";reset.setAttribute("aria-label",`Reset zoom on ${title}`);
    reset.onclick=()=>{const chart=findChart();if(chart)chart.resetZoom();};
    const fitY=document.createElement("button");fitY.type="button";fitY.className="chart-reset chart-fity";fitY.textContent="fit y";fitY.title="Fit y-axis to visible x-range";fitY.setAttribute("aria-label",`Fit y-axis to visible x-range on ${title}`);
    fitY.onclick=()=>{const chart=findChart();if(chart&&chart.fitYZoom)chart.fitYZoom();};
    const legendBtn = makeLegendToggle(panelKey, findChart);
    heading.append(grip,name,legendBtn,fitY,reset,button);
    const plot=document.createElement("div");plot.className="echart-plot";
    content.append(heading,plot);item.appendChild(content);container.appendChild(item);
    return {plot,item};
  }
  function buildMetricsGrids(){
    const grid=$id("metrics-grid"),evalGridEl=$id("eval-grid");
    grid.classList.add("grid-stack");evalGridEl.classList.add("grid-stack");
    for(const [key,label] of METRICS){
      const card=makeChartCard(grid,label,`metric:${key}`,"metrics");
      metricCharts.set(key,createSeriesChart(card.plot,label,[],{...chartOptions({compact:true,scientific:key==="lr",title:false,height:220}),legendKey:'metric:'+key}));
    }
    metricGrid=initGrid(grid,"metrics");
    const tasks=[];for(const chain of Object.values(data.chains||{}))for(const task of Object.keys(chain.evals?.history||{}))if(!tasks.includes(task))tasks.push(task);
    const ordered=EVAL_ORDER.filter(t=>tasks.includes(t)).concat(tasks.filter(t=>!EVAL_ORDER.includes(t)));
    for(const task of ordered){
      const card=makeChartCard(evalGridEl,task,`eval:${task}`,"eval");
      evalCharts.set(task,createSeriesChart(card.plot,task,[],{...chartOptions({compact:true,range:scoreRange,points:true,title:false,height:220,fractionDigits:2}),legendKey:'eval:'+task}));
    }
    evalGrid=initGrid(evalGridEl,"eval");
    metricsBuilt=true;
  }
  function updateMetricsCharts(){
    if(!metricsBuilt)buildMetricsGrids();
    for(const [key,label] of METRICS){
      const chart=metricCharts.get(key);if(!chart)continue;
      chart.update(chartItems((chainKey,chain)=>seriesFor(chainKey,chain,key),label),chartOptions({compact:true,scientific:key==="lr",title:false,height:220}));
    }
    const tasks=[];for(const chain of Object.values(data.chains||{}))for(const task of Object.keys(chain.evals?.history||{}))if(!tasks.includes(task))tasks.push(task);
    const ordered=EVAL_ORDER.filter(t=>tasks.includes(t)).concat(tasks.filter(t=>!EVAL_ORDER.includes(t)));
    // eval task set can grow between refreshes; rebuild only if the set changed
    const have=[...evalCharts.keys()].sort().join(","),want=ordered.slice().sort().join(",");
    if(have!==want){
      for(const chart of evalCharts.values())chart.dispose();
      evalCharts.clear();
      const evalGridEl=$id("eval-grid");
      if(evalGrid){try{evalGrid.destroy(false);}catch{}evalGrid=null;}
      evalGridEl.innerHTML="";
      for(const task of ordered){
        const card=makeChartCard(evalGridEl,task,`eval:${task}`,"eval");
        evalCharts.set(task,createSeriesChart(card.plot,task,[],{...chartOptions({compact:true,range:scoreRange,points:true,title:false,height:220,fractionDigits:2}),legendKey:'eval:'+task}));
      }
      evalGrid=initGrid(evalGridEl,"eval");
    }
    for(const task of ordered){
      const chart=evalCharts.get(task);if(!chart)continue;
      chart.update(chartItems((chainKey,chain)=>evalSeriesFor(chain,task),task),chartOptions({compact:true,range:scoreRange,points:true,title:false,height:220,fractionDigits:2}));
    }
    for(const chart of metricCharts.values())chart.resize();
    for(const chart of evalCharts.values())chart.resize();
  }
  function renderMetrics(){updateMetricsCharts();}
  function resizeAllCharts(){for(const c of metricCharts.values())c.resize();for(const c of evalCharts.values())c.resize();if(focusChart)focusChart.resize();}
  function renderCharts(){renderFocus();if(location.hash==="#metrics")renderMetrics();}
  function renderMeta(){const count=Object.keys(data.chains||{}).length;$id("meta-row").innerHTML=`<span>runs: <strong>${count}</strong></span><span>updated: <strong>${relativeAge(cacheAge())}</strong></span><span>source: <strong>${data.stale?"local cache":"Aurora"}</strong></span>`;$id("upstream-src").textContent=data.cached_from||"—";$id("cache-time").textContent=dateTime(data.cached_at);if($id("attempt-time"))$id("attempt-time").textContent=dateTime(data.last_attempt_at);if($id("refresh-cadence"))$id("refresh-cadence").textContent=data.refresh_interval_seconds?`${data.refresh_interval_seconds}s`:"—";$id("stale-info").textContent=data.stale?`yes${data.stale_reason?` — ${data.stale_reason}`:""}`:"no";$id("live-tip").textContent=Object.values(data.chains||{}).map(chainStep).filter(v=>v!=null).map(v=>v.toLocaleString()).join(", ")||"—";}
  function renderAll(){if(urlRuns){hidden=new Set(chainOrder().filter(key=>!urlRuns.has(key)));urlRuns=null;saveHidden();syncUrl();}renderedFingerprint=payloadFingerprint(data);populateFilters();renderSummary();renderTabs();renderLegend();renderBoard();renderEvalTable();renderCharts();renderMeta();setStatus();}


  addEventListener("agpt:highlight-run",event=>{
    const {key,on}=event.detail||{};
    const apply=(chart)=>{
      if(!chart)return;
      const series=focusChartSeriesNames(chart);
      try{ chart.dispatchAction({type:"downplay",seriesIndex:series.map((_,i)=>i)}); }catch{}
      if(on){
        const idx=series.findIndex(name=>name===chainLabelByKey(key));
        if(idx>=0){ try{ chart.dispatchAction({type:"highlight",seriesIndex:idx}); }catch{} }
      }
    };
    if(focusChart)apply(focusChart);
    for(const c of metricCharts.values())apply(c);
    for(const c of evalCharts.values())apply(c);
  });
  addEventListener('agpt:show-all-runs',()=>{hidden.clear();saveHidden();syncUrl();renderLegend();renderCharts();});
  let chartModalChart=null;
  function chartModalSpec(panelKey){
    if(panelKey.startsWith("metric:")){
      const key=panelKey.slice("metric:".length);
      const label=METRICS.find(m=>m[0]===key)?.[1]||key;
      return {title:label, items:chartItems((chainKey,chain)=>seriesFor(chainKey,chain,key),label), options:chartOptions({compact:false,scientific:key==="lr",title:label,height:undefined})};
    }
    if(panelKey.startsWith("eval:")){
      const task=panelKey.slice("eval:".length);
      return {title:task, items:chartItems((chainKey,chain)=>evalSeriesFor(chain,task),task), options:chartOptions({compact:false,range:scoreRange,points:true,title:task,fractionDigits:2,height:undefined})};
    }
    return null;
  }
  window.openChartModal=panelKey=>{
    const spec=chartModalSpec(panelKey); if(!spec)return;
    $id("chart-modal-title").textContent=spec.title;
    const body=$id("chart-modal-body");body.innerHTML="";
    const holder=document.createElement("div");holder.className="echart-plot";body.appendChild(holder);
    if(chartModalChart){try{chartModalChart.dispose();}catch{}chartModalChart=null;}
    chartModalChart=createSeriesChart(holder,spec.title,spec.items,{...spec.options,legendKey:'modal:'+panelKey});
    syncLegendToggle($id("modal-legend-toggle"), () => chartModalChart);
    $id("chart-modal").classList.add("active");
    requestAnimationFrame(()=>chartModalChart&&chartModalChart.resize());
  };
  window.closeChartModal=()=>{$id("chart-modal").classList.remove("active");if(chartModalChart){try{chartModalChart.dispose();}catch{}chartModalChart=null;}$id("chart-modal-body").innerHTML="";};

  window.openModal=key=>{const chain=data.chains?.[key],title=$id("modal-title"),body=$id("modal-body");if(chain){title.textContent=chain.label||key;body.innerHTML=`<div class="about-dl"><dt>step</dt><dd>${chainStep(chain)?.toLocaleString()||"—"}</dd><dt>loss</dt><dd>${chainLoss(chain)?.toFixed(4)||"—"}</dd><dt>model</dt><dd>${escapeHtml(chain.model)}</dd><dt>nodes</dt><dd>${escapeHtml(chain.num_nodes)}</dd><dt>target</dt><dd>${chain.pct_target==null?"—":Number(chain.pct_target).toFixed(1)+"%"}</dd></div>`;}else if(key==="upstream"){title.textContent="upstream source";body.textContent=data.cached_from||"—";}else{title.textContent="metrics";body.textContent="Training and evaluation series from the latest locally cached Aurora snapshot.";}$id("modal").classList.add("active");};
  window.closeModal=()=>$id("modal").classList.remove("active");
  document.addEventListener("keydown",event=>{if(event.key==="Escape"){ if($id("chart-modal").classList.contains("active"))closeChartModal(); else closeModal(); }});
  document.querySelectorAll("[data-chart-option]").forEach(input=>input.onchange=event=>{const option=event.target.dataset.chartOption;document.querySelectorAll(`[data-chart-option="${option}"]`).forEach(peer=>peer.checked=event.target.checked);if(option==="tokens"&&event.target.checked)document.querySelectorAll('[data-chart-option="progress"]').forEach(peer=>peer.checked=false);if(option==="progress"&&event.target.checked)document.querySelectorAll('[data-chart-option="tokens"]').forEach(peer=>peer.checked=false);if(option==="tokens"||option==="progress"){document.querySelectorAll(".js-x-min,.js-x-max").forEach(el=>{el.value="";el.setCustomValidity("");});}syncUrl();renderCharts();});
  const xRangeInputs=[...document.querySelectorAll(".js-x-min"),...document.querySelectorAll(".js-x-max")];
  const syncXRangeInputs=(source)=>{const group=source.closest(".x-range");if(!group)return;const min=group.querySelector(".js-x-min"),max=group.querySelector(".js-x-max");document.querySelectorAll(".js-x-min").forEach(el=>{if(el!==min)el.value=min.value;});document.querySelectorAll(".js-x-max").forEach(el=>{if(el!==max)el.value=max.value;});};
  const applyXRangeFromUI=()=>{const range=readXRange();document.querySelectorAll(".js-x-min").forEach((el,i)=>{el.setCustomValidity(range&&range.invalid&&i===0?"min must be less than max":"");});const active=range&&!range.invalid?range:null;for(const chart of [focusChart,...metricCharts.values(),...evalCharts.values()]){if(chart&&chart.setXRange)chart.setXRange(active);}if(chartModalChart&&chartModalChart.setXRange)chartModalChart.setXRange(active);};
  for(const el of xRangeInputs){el.addEventListener("input",event=>{syncXRangeInputs(event.target);applyXRangeFromUI();});el.addEventListener("change",()=>{const r=readXRange();if(r&&r.invalid){el.setCustomValidity("min must be less than max");return;}el.setCustomValidity("");renderCharts();});}
  const markerSelects=[...document.querySelectorAll(".js-marker-global")];
  const syncMarkerSelects=(value,source)=>{for(const el of markerSelects){if(el!==source)el.value=value;}};
  for(const el of markerSelects){el.value=markerDefault;el.addEventListener("change",event=>{setDefaultSymbol(event.target.value);syncMarkerSelects(event.target.value,event.target);renderCharts();});}
  for(const btn of document.querySelectorAll(".js-x-clear")){btn.addEventListener("click",()=>{document.querySelectorAll(".js-x-min,.js-x-max").forEach(el=>{el.value=""});applyXRangeFromUI();renderCharts();});}
  bindLegendToggle("focus-legend-toggle", () => focusChart);
  bindLegendToggle("modal-legend-toggle", () => chartModalChart);
  const resetLayoutBtn=$id("reset-layout");
  if(resetLayoutBtn)resetLayoutBtn.onclick=()=>{localStorage.removeItem("agpt-grid:metrics");localStorage.removeItem("agpt-grid:eval");location.reload();};
  for(const el of document.querySelectorAll("[data-reset-colors]"))el.addEventListener("click",()=>{resetSeriesColors();renderLegend();renderCharts();});
  for(const id of ["run-search","run-model","run-nodes","run-status"]){const el=$id(id);el.addEventListener(id==="run-search"?"input":"change",renderLegend);}
  document.querySelectorAll("[data-run-filter]").forEach(button=>button.onclick=()=>{
    const mode=button.dataset.runFilter,keys=filteredKeys();
    if(mode==="all")keys.forEach(key=>hidden.delete(key));
    if(mode==="none")keys.forEach(key=>hidden.add(key));
    if(mode==="live")keys.forEach(key=>isLive(data.chains[key])?hidden.delete(key):hidden.add(key));
    saveHidden();syncUrl();renderLegend();renderCharts();
  });

  function download(blob,name){const url=URL.createObjectURL(blob),link=document.createElement("a");link.href=url;link.download=name;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
  // Upstream labels reach a spreadsheet, so neutralize leading formula triggers.
  const csvCell=value=>{const text=String(value??"");return `"${(/^[=+\-@\t\r]/.test(text)?`'${text}`:text).replaceAll('"','""')}"`;};
  function exportCsv(){const rows=[["run","metric","axis","x","step","tokens_billions","value","run_updated_at"]];for(const item of focusItems){for(const [x,value] of item.data){const step=rawStep(item,x),perStep=(item.chain.gbs||0)*(item.chain.seq_len||0),tokens=step==null||!perStep?"":((item.chain.prior_tokens||0)+step*perStep)/1e9;rows.push([item.label,metric,axisMode(),x,step??"",tokens,value,item.chain.updated_ts||item.chain.wb_ts||""]);}}const text=rows.map(row=>row.map(csvCell).join(",")).join("\n");download(new Blob([text],{type:"text/csv"}),`agpt-${metric}.csv`);}
  function exportPng(){const canvases=[...$id("focus-chart").querySelectorAll("canvas")];if(!canvases.length)return;const rect=$id("focus-chart").getBoundingClientRect(),scale=devicePixelRatio||1,out=document.createElement("canvas");out.width=Math.round(rect.width*scale);out.height=Math.round(rect.height*scale);const context=out.getContext("2d");for(const canvas of canvases){const r=canvas.getBoundingClientRect();context.drawImage(canvas,Math.round((r.left-rect.left)*scale),Math.round((r.top-rect.top)*scale));}out.toBlob(blob=>download(blob,`agpt-${metric}.png`),"image/png");}
  function exportSvg(){if(!focusItems.length)return;const width=1200,height=650,pad=70,xs=focusItems.flatMap(item=>item.data.map(p=>p[0])),ys=focusItems.flatMap(item=>item.data.map(p=>p[1])).filter(v=>v>0||!$id("log-y").checked),xmin=Math.min(...xs),xmax=Math.max(...xs),ymin=Math.min(...ys),ymax=Math.max(...ys),xp=x=>pad+(x-xmin)/(xmax-xmin)*(width-2*pad),yp=y=>height-pad-(($id("log-y").checked?Math.log(y)-Math.log(ymin):y-ymin)/($id("log-y").checked?Math.log(ymax)-Math.log(ymin):ymax-ymin))*(height-2*pad);const paths=focusItems.map(item=>`<path d="${item.data.filter(p=>!$id("log-y").checked||p[1]>0).map((p,i)=>`${i?'L':'M'}${xp(p[0]).toFixed(1)},${yp(p[1]).toFixed(1)}`).join(' ')}" fill="none" stroke="${item.color}" stroke-width="2"/>`).join("");const svg=`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="100%" height="100%" fill="${chartDark()?'#171a1f':'#fff'}"/><text x="${width/2}" y="35" text-anchor="middle" fill="${chartDark()?'#e8e6e3':'#1a1b1f'}" font-family="monospace" font-size="20">${escapeHtml(focusLabel)}</text>${paths}</svg>`;download(new Blob([svg],{type:"image/svg+xml"}),`agpt-${metric}.svg`);}
  document.querySelectorAll("[data-export]").forEach(button=>button.onclick=()=>({csv:exportCsv,png:exportPng,svg:exportSvg}[button.dataset.export])());

  let renderedFingerprint=null;
  async function load(){if(loading)return;loading=true;try{const url=data.chains?"/api/status":"/api/backbone",response=await fetch(url,{cache:"no-store"});if(!response.ok)throw new Error(`HTTP ${response.status}`);const incoming=await response.json();if(!data.chains||incoming.cache_revision!==renderedRevision){const full=data.chains?await fetch("/api/backbone",{cache:"no-store"}):null;if(full&&!full.ok)throw new Error(`HTTP ${full.status}`);
      if(!full&&data.chains){throw new Error("missing backbone payload");}const next=full?await full.json():incoming;const fp=payloadFingerprint(next);renderedRevision=next.cache_revision;const changed=fp!==renderedFingerprint;data=next;if(changed){renderedFingerprint=fp;renderAll();}else{renderSummary();renderMeta();setStatus();renderLegend();}}else{Object.assign(data,incoming);renderSummary();renderMeta();setStatus();renderLegend();}}catch(error){$id("status-pill").textContent="server unavailable";$id("status-pill").className="pill stale";console.error(error);}finally{loading=false;}}
  $id("refresh-button").onclick=async function(){this.disabled=true;this.textContent="↻ refreshing…";try{await fetch("/api/refresh",{method:"POST"});setTimeout(load,700);}finally{setTimeout(()=>{this.disabled=false;this.innerHTML='<span aria-hidden="true">↻</span><span class="refresh-label"> refresh</span>';},1200);}};
  addEventListener("hashchange",()=>switchView(location.hash.slice(1),false));addEventListener("resize",()=>{clearTimeout(resizeTimer);resizeTimer=setTimeout(resizeAllCharts,120);});document.addEventListener("visibilitychange",()=>{if(!document.hidden)load();});switchView(location.hash.slice(1)||"overview",false);const kickoff=()=>{ load(); }; if(document.readyState==="loading") document.addEventListener("DOMContentLoaded",kickoff,{once:true}); else kickoff(); setInterval(()=>{if(!document.hidden)load();},10000);
})();
