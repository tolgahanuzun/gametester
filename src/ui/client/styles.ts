export const UI_CSS = `
*{box-sizing:border-box}
:root{
  color-scheme:dark;
  --sans:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;
  --mono:ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace;
  --bg:#13171B;--surface:#1B2026;--surface2:#161B20;--border:#303841;--text:#EDF0F2;--muted:#9AA6B2;--accent:#A6CDFF;--accent-fg:#0E1620;--ok:#7FD1A8;--warn:#E5C07B;--danger:#F08A8A;--radius:7px;
  --pad:16px;--gap:14px;--row-pad:10px 16px;
}
:root[data-theme=paper]{
  color-scheme:light;
  --bg:#F6F5F0;--surface:#FFFEFA;--surface2:#F1F0EA;--border:#D9DDD4;--text:#1F2925;--muted:#5F6E66;--accent:#285E46;--accent-fg:#FFFFFF;--ok:#285E46;--warn:#8A6A1F;--danger:#B2453A;--radius:5px;
}
:root[data-theme=terminal]{
  color-scheme:dark;
  --bg:#111513;--surface:#171F1A;--surface2:#131A16;--border:#344339;--text:#EBF0E9;--muted:#93A698;--accent:#C8E993;--accent-fg:#0E1511;--ok:#C8E993;--warn:#E3C77A;--danger:#FF8F8F;--radius:2px;
}
:root[data-density=compact]{--pad:11px;--gap:10px;--row-pad:7px 12px}
[hidden]{display:none!important}
html,body{margin:0;padding:0;min-height:100%}
body{background:var(--bg);color:var(--text);font:14px/1.5 var(--sans);-webkit-font-smoothing:antialiased;overflow-wrap:anywhere}
a{color:var(--accent);text-decoration:none}
a:hover{text-decoration:underline}
h1{font-size:26px;line-height:1.2;margin:0;letter-spacing:-.02em}
h2{font-size:15px;line-height:1.3;margin:0;font-weight:650}
h3{font-size:13px;margin:0;font-weight:650}
p{margin:4px 0 0}
small{font-size:12px;font-weight:400}
button,input,select,textarea{font:inherit;color:var(--text);background:var(--surface2);border:1px solid var(--border);border-radius:var(--radius);padding:7px 9px;min-width:0;max-width:100%}
option{background:var(--surface);color:var(--text)}
textarea{width:100%;resize:vertical}
input[type=checkbox]{padding:0}
button{cursor:pointer}
button:hover{border-color:var(--accent)}
button:disabled{opacity:.55;cursor:default}
button:disabled:hover{border-color:var(--border)}
.primary{display:inline-flex;align-items:center;justify-content:center;gap:6px;background:var(--accent);color:var(--accent-fg);border:1px solid var(--accent);border-radius:var(--radius);padding:8px 14px;font-weight:600;font-size:13px;white-space:nowrap}
.primary:hover{filter:brightness(1.06);text-decoration:none;color:var(--accent-fg)}
.btn-danger{color:var(--danger);border-color:var(--danger)}
.btn-sm{display:inline-flex;align-items:center;gap:4px;font-size:12px;padding:4px 8px;border:1px solid var(--border);border-radius:var(--radius);background:var(--surface2);color:var(--text);white-space:nowrap}
.btn-sm:hover{border-color:var(--accent);text-decoration:none;color:var(--text)}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.muted{color:var(--muted)}
.mono{font-family:var(--mono);font-size:12px}
.hint{color:var(--muted);font-size:12px;font-weight:400;margin:0}
.sub{color:var(--muted);font-size:13px;max-width:72ch}
.err{color:var(--danger)}
.warn-note{color:var(--warn);font-size:12px}
.app{display:grid;grid-template-columns:232px minmax(0,1fr);min-height:100vh;align-content:start}
.rail{position:sticky;top:0;height:100vh;overflow-y:auto;display:flex;flex-direction:column;gap:16px;padding:16px 12px;background:var(--surface);border-right:1px solid var(--border);min-width:0}
.rail-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.brand{display:flex;align-items:center;gap:8px;color:var(--text);font-weight:700;font-size:15px;letter-spacing:-.01em;padding:2px 4px}
.brand:hover{text-decoration:none;color:var(--text)}
.logo{width:22px;height:22px;color:var(--accent);flex:none}
.nav-toggle{display:none;font-size:12px;padding:5px 9px}
#main-nav{display:flex;flex-direction:column;gap:16px;min-width:0}
.nav-group{display:flex;flex-direction:column;gap:2px;min-width:0}
.nav-label{font-size:12px;color:var(--muted);padding:0 8px 4px}
#main-nav a{display:flex;align-items:center;gap:8px;padding:7px 8px;border-radius:var(--radius);color:var(--muted);font-weight:500;font-size:13px;min-width:0}
#main-nav a svg{width:16px;height:16px;flex:none;fill:none;stroke:currentColor;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round}
#main-nav a:hover{background:var(--surface2);color:var(--text);text-decoration:none}
#main-nav a[aria-current=page]{background:var(--surface2);color:var(--text);font-weight:600;box-shadow:inset 2px 0 0 var(--accent)}
.rail-cta{margin-top:auto;width:100%}
.shell{min-width:0;display:flex;flex-direction:column}
.topbar{position:sticky;top:0;z-index:20;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:10px 24px;background:var(--bg);border-bottom:1px solid var(--border);min-width:0}
.crumbs{display:flex;align-items:center;gap:6px;font-size:12px;color:var(--muted);min-width:0;flex-wrap:wrap}
.crumbs a{color:var(--muted)}
.crumbs a:hover{color:var(--text)}
.crumbs .sep{color:var(--border)}
.crumbs .cur{color:var(--text);font-weight:600;overflow-wrap:anywhere}
.top-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.top-actions select{width:auto;padding:5px 8px;font-size:12px}
main{min-width:0;padding:24px;width:100%;max-width:1480px}
.view{min-width:0}
.page-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:16px;min-width:0}
.section-title{margin:16px 0 10px}
.panel{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);min-width:0;overflow:hidden}
.panel + .panel{margin-top:16px}
.panel-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:12px 16px;border-bottom:1px solid var(--border);min-width:0}
.panel-body{padding:var(--pad);display:grid;gap:var(--gap);min-width:0}
.toolbar{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:12px 16px;border-bottom:1px solid var(--border);min-width:0}
.toolbar input[type=search]{flex:1 1 180px;min-width:0}
.toolbar select{width:auto}
.toolbar .actions{margin-left:auto;display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.inline-label{display:flex;align-items:center;gap:6px;font-size:12px;color:var(--muted);font-weight:600}
.count{color:var(--muted)}
.active-slot{margin-bottom:16px;min-width:0}
.active-card .panel-head{align-items:flex-start}
.active-card .pills{margin-top:4px}
.active-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px}
.stat{background:var(--surface2);border:1px solid var(--border);border-radius:var(--radius);padding:9px 11px;min-width:0}
.stat .k{font-size:12px;color:var(--muted);font-weight:500}
.stat .v{font-size:16px;font-weight:650;margin-top:2px;overflow-wrap:anywhere}
.stat .v.mono{font-size:13px}
.pill,.badge{display:inline-flex;align-items:center;gap:6px;font-size:12px;padding:2px 8px;border-radius:var(--radius);background:var(--surface2);border:1px solid var(--border);color:var(--muted);font-weight:500;white-space:nowrap;max-width:100%;overflow-wrap:anywhere}
.badge{white-space:nowrap}
.badge:before{content:'';width:6px;height:6px;border-radius:50%;background:currentColor;flex:none}
.badge.online{color:var(--ok);border-color:var(--ok)}
.badge.offline{color:var(--warn);border-color:var(--warn)}
.badge.error{color:var(--danger);border-color:var(--danger)}
.pill.st-running,.pill.st-preparing,.pill.st-collecting{color:var(--accent);border-color:var(--accent)}
.pill.st-completed,.pill.vd-passed{color:var(--ok);border-color:var(--ok)}
.pill.st-queued,.pill.st-blocked,.pill.st-cancelled,.pill.st-interrupted,.pill.vd-partial,.pill.vd-inconclusive{color:var(--warn);border-color:var(--warn)}
.pill.st-failed,.pill.vd-failed{color:var(--danger);border-color:var(--danger)}
.pill.sev-P0{color:var(--danger);border-color:var(--danger)}
.pill.sev-P1{color:var(--warn);border-color:var(--warn)}
.pill.sev-P2{color:var(--accent);border-color:var(--accent)}
.pills{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}
.run-table{min-width:0}
.run-row{display:grid;grid-template-columns:minmax(0,1.15fr) minmax(0,1.35fr) minmax(0,1fr) minmax(0,1fr) minmax(0,.8fr) minmax(0,.85fr) minmax(0,.7fr) minmax(0,.55fr);gap:10px;align-items:center;width:100%;padding:var(--row-pad);border:0;border-bottom:1px solid var(--border);background:transparent;border-radius:0;text-align:left;font-size:13px;color:var(--text);min-width:0}
.run-row:last-child{border-bottom:0}
.run-row.head{cursor:default;color:var(--muted);font-size:12px;font-weight:600;background:var(--surface2)}
.run-row:not(.head):not(div){cursor:pointer}
.run-row:not(.head):not(.reports):hover{background:var(--surface2)}
.run-row > *{min-width:0;overflow-wrap:anywhere}
.run-row.reports{grid-template-columns:minmax(0,1.3fr) minmax(0,1.3fr) minmax(0,.8fr) minmax(0,.8fr) minmax(0,.55fr) minmax(0,1.1fr);cursor:default}
.cell-sub{display:block;font-size:12px;color:var(--muted);font-family:var(--mono)}
.cell-k{display:none}
.row-actions{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.project-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:12px;min-width:0;margin-bottom:16px}
.project-card{display:flex;flex-direction:column;gap:10px;padding:14px;background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);min-width:0}
.project-card h3{font-size:14px;overflow-wrap:anywhere}
.project-meta{display:grid;grid-template-columns:auto minmax(0,1fr);gap:4px 10px;font-size:12px;margin:0}
.project-meta dt{color:var(--muted)}
.project-meta dd{margin:0;overflow-wrap:anywhere}
.project-actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:auto;align-items:center}
.banner{padding:10px 12px;border:1px solid var(--ok);border-radius:var(--radius);color:var(--ok);display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:12px;font-size:13px}
.empty{padding:20px;text-align:center;color:var(--muted);font-size:13px;margin:0}
.empty-panel .panel-body{place-items:start;justify-items:start}
form .panel-body,.panel-body.form-blocks{display:grid;gap:var(--gap)}
.form-blocks{display:grid;gap:var(--gap);min-width:0}
.form-block{display:grid;gap:10px;min-width:0;background:var(--surface2);border:1px solid var(--border);border-radius:var(--radius);padding:12px}
.form-block .form-block{background:transparent;border:0;padding:0}
label{display:grid;gap:4px;font-size:12px;font-weight:600;color:var(--muted);min-width:0}
label input,label select,label textarea{color:var(--text);font-weight:400;font-size:13px}
.field-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.field-head label{color:var(--muted)}
#open-add{font-size:12px}
.choices{display:flex;gap:6px;flex-wrap:wrap}
.choices button[aria-pressed=true]{border-color:var(--accent);color:var(--accent)}
fieldset{border:0;padding:0;margin:0;display:grid;gap:12px;min-width:0}
.pair{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
.triple{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}
.toggle{display:flex;align-items:center;gap:8px;font-size:12px;font-weight:500;color:var(--text);cursor:pointer}
.toggle input{appearance:none;width:34px;height:18px;padding:2px;margin:0;border-radius:999px;background:var(--surface2);border:1px solid var(--border);position:relative;flex:none;cursor:pointer}
.toggle input:before{content:'';display:block;width:12px;height:12px;border-radius:50%;background:var(--muted)}
.toggle input:checked{background:var(--accent);border-color:var(--accent)}
.toggle input:checked:before{background:var(--accent-fg);transform:translateX(16px)}
.inline-actions{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
details.advanced{border:1px solid var(--border);border-radius:var(--radius);padding:10px 12px;background:var(--surface2);min-width:0}
details.advanced summary{cursor:pointer;font-size:12px;font-weight:600;color:var(--muted)}
details.advanced .adv-body{display:grid;gap:12px;margin-top:10px;min-width:0}
.footer{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:12px 16px;border-top:1px solid var(--border);font-size:12px;color:var(--muted);min-width:0}
.footer .primary{margin-left:auto}
.playtest-layout{display:grid;grid-template-columns:minmax(0,1fr) minmax(300px,400px);gap:16px;align-items:start;min-width:0}
.playtest-layout:has(.logs-panel[hidden]){grid-template-columns:minmax(0,1fr)}
.playtest-layout > *{min-width:0}
.logs-panel{position:sticky;top:64px;display:flex;flex-direction:column;max-height:calc(100vh - 88px)}
.logs-head{display:flex;align-items:center;gap:8px;padding:10px 14px;border-bottom:1px solid var(--border)}
.logs-head strong{font-size:13px}
#logs-status{margin-left:auto;font-size:11px;padding:2px 8px;border-radius:var(--radius);border:1px solid var(--border);color:var(--muted)}
#logs-status:empty{display:none}
#logs-status[data-state=Live]{color:var(--accent);border-color:var(--accent)}
#logs-status[data-state=Done]{color:var(--ok);border-color:var(--ok)}
#logs-status[data-state=Error]{color:var(--danger);border-color:var(--danger)}
#logs-body{flex:1;min-height:160px;max-height:520px;overflow:auto;padding:8px 14px;font-family:var(--mono);font-size:12px;line-height:1.55;white-space:pre-wrap;overflow-wrap:anywhere}
#logs-body div{padding:6px 0;border-bottom:1px solid var(--border)}
#logs-body time{color:var(--muted);margin-right:8px}
#logs-body .empty{border:0}
#analyze{width:100%}
.analysis-actions{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
#analysis{display:grid;gap:12px;min-width:0}
#analysis .block{background:var(--surface2);border:1px solid var(--border);border-radius:var(--radius);padding:12px;display:grid;gap:8px;min-width:0}
#analysis img{width:100%;max-width:260px;border-radius:var(--radius);border:1px solid var(--border);display:block}
.proposal-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.proposal-card label{font-size:11px}
.budget-box{background:var(--surface2);border:1px solid var(--border);border-radius:var(--radius);padding:12px;display:grid;gap:8px;min-width:0}
.budget-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(110px,1fr));gap:8px;min-width:0}
.budget-item .k{font-size:11px;color:var(--muted)}
.budget-item .v{font-family:var(--mono);font-size:12px;font-weight:600}
.run-id-title{font-family:var(--mono);font-size:20px;letter-spacing:0;overflow-wrap:anywhere}
#report .page-head{align-items:flex-end}
#run-actions{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
#run-badges{margin-bottom:12px}
.run-layout{display:grid;grid-template-columns:minmax(0,1.15fr) minmax(0,1fr);gap:16px;align-items:start;min-width:0}
.run-layout > *{min-width:0}
.stage-panel{overflow:hidden}
.stage-tools{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.segmented{display:inline-flex;border:1px solid var(--border);border-radius:var(--radius);overflow:hidden}
.segmented button{border:0;border-radius:0;padding:4px 8px;font-size:12px;background:var(--surface2);color:var(--muted)}
.segmented button.active{background:var(--accent);color:var(--accent-fg)}
.stage-body{background:var(--bg);display:flex;align-items:center;justify-content:center;min-height:220px;padding:12px;overflow:auto;min-width:0}
.stage-body img{max-width:100%;max-height:520px;display:block;border:1px solid var(--border);border-radius:var(--radius)}
.stage-body.zoom{justify-content:flex-start;align-items:flex-start}
.stage-body.zoom img{max-width:none;max-height:none}
.no-frame{display:grid;gap:4px;place-items:center;text-align:center;color:var(--muted);padding:36px 12px;font-size:12px;width:100%}
.no-frame strong{color:var(--text);font-size:14px}
.strip{display:flex;gap:8px;overflow-x:auto;padding:10px 12px;border-top:1px solid var(--border);min-width:0}
.strip:empty{display:none}
.strip button{padding:0;border:2px solid transparent;border-radius:var(--radius);background:transparent;flex:none;overflow:hidden}
.strip button.active{border-color:var(--accent)}
.strip img{width:72px;height:44px;object-fit:cover;display:block}
.inspector{min-width:0}
.tabs{display:flex;gap:2px;border-bottom:1px solid var(--border);padding:6px 8px 0;flex-wrap:wrap}
.tabs button{border:1px solid transparent;border-bottom:0;border-radius:var(--radius) var(--radius) 0 0;background:transparent;padding:7px 10px;font-size:12px;color:var(--muted);font-weight:600}
.tabs button[aria-selected=true]{color:var(--text);background:var(--surface2);border-color:var(--border)}
.tab-panel{padding:12px 14px;min-width:0;display:grid;gap:10px}
.tab-panel .stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:10px}
.tab-actions{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.timeline{list-style:none;margin:0;padding:0;display:grid;gap:6px;min-width:0;font-family:var(--mono);font-size:12px;max-height:480px;overflow:auto}
.timeline li{padding:7px 8px;border:1px solid var(--border);border-radius:var(--radius);background:var(--surface2);overflow-wrap:anywhere;word-break:break-word}
.timeline li.empty{font-family:var(--sans);font-size:13px}
.seq{color:var(--accent);margin-right:8px}
.findings{display:grid;gap:8px;min-width:0}
.finding-item{border:1px solid var(--border);border-radius:var(--radius);padding:10px;display:grid;gap:8px;min-width:0;background:var(--surface2)}
.f-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}
.f-title{font-weight:600;font-size:13px;overflow-wrap:anywhere}
.f-desc{margin:0;font-size:13px;overflow-wrap:anywhere}
.f-extra{font-size:12px;color:var(--muted);margin:0;white-space:pre-wrap;overflow-wrap:anywhere}
.f-evidence{display:flex;gap:6px;flex-wrap:wrap;align-items:center;min-width:0}
.f-evidence img{width:96px;height:60px;object-fit:cover;border:1px solid var(--border);border-radius:var(--radius);display:block}
.chip{font-family:var(--mono);font-size:11px;color:var(--muted);border:1px solid var(--border);border-radius:var(--radius);padding:2px 6px;overflow-wrap:anywhere}
.f-actions{display:flex;gap:8px;flex-wrap:wrap}
.artifacts-panel{margin-top:16px}
.artifacts-pager{display:flex;align-items:center;gap:8px;font-size:12px;color:var(--muted)}
.artifacts{list-style:none;margin:0;padding:0;display:grid;gap:8px;min-width:0}
.artifacts-grid{grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:10px}
.artifacts li{border:1px solid var(--border);border-radius:var(--radius);padding:8px;display:grid;gap:6px;background:var(--surface2);min-width:0}
.artifacts li.empty{border:0;background:transparent;padding:12px}
.artifacts img{max-width:100%;border-radius:var(--radius);display:block}
.art-cap{font-size:11px;color:var(--muted);font-family:var(--mono);overflow-wrap:anywhere}
.kv-list{display:grid;gap:6px;font-size:13px}
.kv{display:flex;justify-content:space-between;gap:12px;border-bottom:1px solid var(--border);padding-bottom:4px;flex-wrap:wrap}
.kv span:first-child{color:var(--muted)}
@media(max-width:1100px){
.run-layout,.playtest-layout{grid-template-columns:minmax(0,1fr)}
.logs-panel{position:static;max-height:none}
#logs-body{max-height:320px}
}
@media(max-width:1023px){
.app{grid-template-columns:minmax(0,1fr)}
.rail{position:static;height:auto;flex-direction:row;flex-wrap:wrap;align-items:center;gap:8px;padding:10px 16px;border-right:0;border-bottom:1px solid var(--border)}
.rail-head{flex:none}
#main-nav{flex-direction:row;flex-wrap:wrap;gap:8px;align-items:center}
.nav-group{flex-direction:row;flex-wrap:wrap;gap:4px;align-items:center}
.nav-label{display:none}
.rail-cta{margin-top:0;width:auto}
.topbar{padding:10px 16px}
main{padding:16px}
}
@media(max-width:900px){
.run-row{grid-template-columns:repeat(2,minmax(0,1fr));gap:6px 12px;padding:12px}
.run-row.head{display:none}
.cell-k{display:block;font-size:11px;color:var(--muted);font-weight:500}
.run-row .cell-run{grid-column:1/-1}
.run-row.reports{grid-template-columns:repeat(2,minmax(0,1fr))}
}
@media(max-width:640px){
.rail{display:grid;grid-template-columns:minmax(0,1fr);gap:8px;align-content:start;align-items:stretch}
.rail-head{width:100%}
.rail-cta{margin-top:0}
.nav-toggle{display:inline-flex}
#main-nav{display:none;width:100%;flex-direction:column;align-items:stretch;gap:10px}
.rail.nav-open #main-nav{display:flex}
.nav-group{flex-direction:column;align-items:stretch}
.rail-cta{width:100%}
.topbar{align-items:flex-start}
.top-actions{width:100%;justify-content:space-between}
.pair,.triple{grid-template-columns:minmax(0,1fr)}
h1{font-size:24px}
.page-head .primary{display:none}
.panel-head,.toolbar{padding:10px 12px}
.panel-body{padding:12px}
.footer{padding:10px 12px}
.stage-body img{max-height:340px}
.project-grid{grid-template-columns:minmax(0,1fr)}
}
@media(prefers-reduced-motion:reduce){*{transition:none!important;animation:none!important}}
`;
