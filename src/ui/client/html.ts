export const UI_HTML = `<!doctype html>
<html lang="en" data-theme="graphite" data-density="normal">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Gameplay QA</title>
<link rel="stylesheet" href="/style.css">
<script defer src="/app.js"></script>
</head>
<body>
<div class="app">
<aside class="rail" id="rail">
<div class="rail-head">
<a class="brand" href="#dashboard"><svg class="logo" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="4" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M9 8.5l7 3.5-7 3.5z" fill="currentColor"/></svg><span>Gameplay QA</span></a>
<button id="nav-toggle" class="nav-toggle" type="button" aria-controls="main-nav" aria-expanded="false" data-i18n="nav.menu">Menu</button>
</div>
<nav id="main-nav" aria-label="Main navigation">
<div class="nav-group">
<span class="nav-label" data-i18n="nav.main">Main</span>
<a href="#dashboard" data-view="dashboard"><svg viewBox="0 0 20 20" aria-hidden="true"><rect x="3" y="3" width="6" height="6"/><rect x="11" y="3" width="6" height="6"/><rect x="3" y="11" width="6" height="6"/><rect x="11" y="11" width="6" height="6"/></svg><span data-i18n="nav.overview">Overview</span></a>
<a href="#projects" data-view="projects"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M2 5h6l2 2h8v9H2z"/></svg><span data-i18n="nav.projects">Projects</span></a>
<a href="#runs" data-view="runs"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 4h14M3 10h14M3 16h9"/></svg><span data-i18n="nav.runs">Runs</span></a>
<a href="#findings" data-view="findings"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 3l7 13H3zM10 8v4M10 14.5v.5"/></svg><span data-i18n="nav.findings">Findings</span></a>
<a href="#reports" data-view="reports"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M5 2h7l3 3v13H5zM12 2v3h3M8 10h4M8 13h4"/></svg><span data-i18n="nav.reports">Reports</span></a>
</div>
<div class="nav-group">
<span class="nav-label" data-i18n="nav.configure">Configure</span>
<a href="#studio" data-view="studio"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 2v3M4 6h12v10H4zM7 10v3M13 10v3"/></svg><span data-i18n="nav.studio">Agents &amp; Models</span></a>
<a href="#settings" data-view="settings"><svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="3"/><path d="M10 2v2M10 16v2M2 10h2M16 10h2M4.5 4.5l1.5 1.5M14 14l1.5 1.5M15.5 4.5L14 6M6 14l-1.5 1.5"/></svg><span data-i18n="nav.settings">Settings</span></a>
</div>
</nav>
<a class="primary rail-cta" href="#new" data-i18n="nav.new">New Playtest</a>
</aside>
<div class="shell">
<header class="topbar">
<nav class="crumbs" id="crumbs" aria-label="Breadcrumb"></nav>
<div class="top-actions">
<label class="sr-only" for="language" data-i18n="top.language">Language</label>
<select id="language" aria-label="Language"><option value="tr">TR</option><option value="en">EN</option></select>
<label class="sr-only" for="theme" data-i18n="top.theme">Theme</label>
<select id="theme" aria-label="Theme"><option value="graphite" data-i18n="theme.graphite">Graphite</option><option value="paper" data-i18n="theme.paper">Paper</option><option value="terminal" data-i18n="theme.terminal">Terminal</option></select>
<span id="worker" class="badge" role="status">Connecting</span>
</div>
</header>
<main id="main">
<section id="dashboard" class="view">
<div class="page-head"><div><h1 data-i18n="ov.title">Overview</h1><p class="sub" data-i18n="ov.sub">Active runs and recent playtests.</p></div><a class="primary" href="#new" data-i18n="nav.new">New Playtest</a></div>
<div class="active-slot js-active-slot"></div>
<div class="panel">
<div class="panel-head"><h2 data-i18n="recent.title">Recent runs</h2><span class="count mono js-run-count">0</span></div>
<div class="toolbar"><input class="js-search" type="search" placeholder="Search runs…" data-i18n-placeholder="search.placeholder" aria-label="Search runs"><select class="js-filter" aria-label="Filter runs by status"><option value="" data-i18n="filter.all">All statuses</option></select></div>
<div class="js-runs run-table"><p class="empty" data-i18n="runs.loading">Loading runs…</p></div>
</div>
</section>
<section id="runs" class="view" hidden>
<div class="page-head"><div><h1 data-i18n="runs.title">Runs</h1><p class="sub" data-i18n="runs.sub">Active run and searchable run history.</p></div><a class="primary" href="#new" data-i18n="nav.new">New Playtest</a></div>
<div class="active-slot js-active-slot"></div>
<div class="panel">
<div class="panel-head"><h2 data-i18n="recent.title">Recent runs</h2><span class="count mono js-run-count">0</span></div>
<div class="toolbar"><input class="js-search" type="search" placeholder="Search runs…" data-i18n-placeholder="search.placeholder" aria-label="Search runs"><select class="js-filter" aria-label="Filter runs by status"><option value="" data-i18n="filter.all">All statuses</option></select></div>
<div class="js-runs run-table"><p class="empty" data-i18n="runs.loading">Loading runs…</p></div>
</div>
</section>
<section id="projects" class="view" hidden>
<div class="page-head"><div><h1 data-i18n="pr.title">Projects</h1><p class="sub" data-i18n="pr.sub">Registered games and import options.</p></div></div>
<div id="project-success" class="banner" role="status" hidden></div>
<div class="section-title"><h2 data-i18n="pr.list">Saved games</h2></div>
<div id="project-list" class="project-grid"><p class="empty" data-i18n="pr.loading">Loading projects…</p></div>
<form class="panel import-panel" id="add-game">
<div class="panel-head"><h2 data-i18n="pr.import">Import game</h2></div>
<div class="panel-body">
<p class="hint" data-i18n="pr.importSub">Choose one of four source types.</p>
<div class="choices">
<button type="button" data-mode="zip" data-i18n="pr.modeZip">Upload ZIP</button>
<button type="button" data-mode="url" data-i18n="pr.modeUrl">Game URL</button>
<button type="button" data-mode="static-dir" data-i18n="pr.modeFolder">Local Folder</button>
<button type="button" data-mode="manifest" data-i18n="pr.modeManifest">Manifest YAML</button>
</div>
<label><span data-i18n="pr.projectName">Project name (optional)</span><input name="projectName" maxlength="256"></label>
<fieldset data-panel="url"><label><span data-i18n="pr.gameUrl">Game URL</span><input type="url" name="url" required placeholder="https://example.com/game"><small data-i18n="pr.urlHint">Use HTTPS or a loopback address such as http://localhost:3000</small></label></fieldset>
<fieldset data-panel="static-dir"><label><span data-i18n="pr.folder">Folder path on the server</span><input name="folder" required></label><label><span data-i18n="pr.entry">Entry file</span><input name="entry" placeholder="index.html"></label></fieldset>
<fieldset data-panel="zip">
<label><span data-i18n="pr.zip">Game ZIP (max 100 MB)</span><input id="zip-file" type="file" accept=".zip" required></label>
<small><a href="/api/sample-game.zip" download data-i18n="pr.sample">Download sample game (.zip)</a></small>
<small id="zip-status" role="status"></small>
<label><span data-i18n="pr.zipEntry">HTML entry point</span><select id="zip-entry" required></select></label>
</fieldset>
<fieldset data-panel="manifest">
<label><span data-i18n="pr.manifestFile">Choose a manifest</span><input type="file" accept=".yaml,.yml" id="manifest-file"></label>
<label><span data-i18n="pr.yaml">Paste or edit YAML</span><textarea name="yaml" rows="8" required></textarea></label>
<small data-i18n="pr.yamlHint">Relative paths resolve from the server's manifests folder.</small>
</fieldset>
</div>
<div class="footer"><span id="add-msg" role="status"></span><button type="button" id="close-add" data-i18n="pr.clear">Clear form</button><button class="primary" data-i18n="pr.add">Add game</button></div>
</form>
</section>
<section id="new" class="view" hidden>
<div class="page-head"><div><h1 data-i18n="nw.title">New Playtest</h1><p class="sub" data-i18n="nw.sub">Select a game, set a goal, and start a run.</p></div></div>
<p id="project-error" class="err" role="alert" hidden></p>
<div id="no-projects" class="panel empty-panel" hidden>
<div class="panel-body"><h2 data-i18n="nw.noProjects">No games yet</h2><p class="sub" data-i18n="nw.noProjectsSub">Register a game to analyze it and start a playtest.</p><a class="primary" href="#projects" data-i18n="nw.addFirst">Add your first game</a></div>
</div>
<div class="playtest-layout" id="playtest-layout" hidden>
<form id="run-form">
<div class="panel">
<div class="panel-body">
<small id="queue-warning" class="warn-note" hidden data-i18n="nw.queueWarning">The worker is offline. Playtests will stay queued until it starts.</small>
<div class="field-head"><label for="project" data-i18n="nw.project">Project</label><a id="open-add" href="#projects" data-i18n="nw.manage">Manage projects</a></div>
<select id="project" required></select>
<small class="hint" data-i18n="nw.workflow">Analyze Game with AI only inspects the game and suggests 3 ideas. Start Playtest uses your QA Template and Goal to launch a real test in Runs.</small>
</div></div>
<section class="panel"><div class="panel-body">
<h2 data-i18n="nw.analysisStep">1. Optional: AI Game Analysis</h2>
<div class="analysis-actions"><button id="analyze" type="button" disabled data-i18n="nw.analyze">Analyze Game with AI</button><button id="analyze-refresh" type="button" disabled data-i18n="nw.refresh">Analyze again (ignore cache)</button></div>
<div id="analysis" aria-live="polite"></div>
</div></section>
<section class="panel"><div class="panel-body">
<h2 data-i18n="nw.playtestStep">2. Start Playtest</h2>
<label><span data-i18n="nw.template">QA Template</span><select id="qa-template"><option value="" data-i18n="nw.templateNone">Custom goal</option></select></label>
<small class="hint" data-i18n="nw.templateHint">Pick a persona template to fill the goal prompt automatically.</small>
<label><span data-i18n="nw.goal">Goal (optional)</span><textarea id="goal" maxlength="16000" rows="8" placeholder="Describe what the tester should verify…" data-i18n-placeholder="nw.goalPlaceholder"></textarea></label>
<div class="pair">
<label><span data-i18n="nw.mode">Mode</span><select id="mode"></select></label>
<label><span data-i18n="nw.device">Device</span><select id="profile"></select></label>
</div>
<div class="pair">
<label><span data-i18n="nw.playtime">Playtime</span><select id="playtime">
<option value="" data-i18n="nw.defaultTime">Default (Preset)</option>
<option value="5" data-i18n="nw.min5">5 min</option>
<option value="15" data-i18n="nw.min15">15 min</option>
<option value="30" data-i18n="nw.min30">30 min</option>
<option value="60" data-i18n="nw.hour1">1 hour</option>
<option value="180" data-i18n="nw.hour3">3 hours</option>
<option value="custom" data-i18n="nw.customTime">Custom</option>
</select></label>
<label id="custom-time" hidden><span data-i18n="nw.minutes">Minutes (1–180)</span>
<input id="duration-minutes" type="number" min="1" max="180" step="1" value="15" required disabled></label>
</div>
<div class="budget-box">
<h3 data-i18n="nw.budget">Budget summary</h3>
<div id="budget-summary" class="budget-grid"></div>
</div>
<details class="advanced">
<summary data-i18n="nw.advanced">Advanced</summary>
<div class="adv-body">
<label><span data-i18n="nw.scenario">Scenario</span><select id="scenario" required></select></label>
<label><span data-i18n="nw.preset">Preset</span><select id="preset"></select></label>
<label><span data-i18n="nw.idem">Idempotency key (optional)</span><input id="idem" maxlength="128" placeholder="Reuse a key to prevent duplicate runs" data-i18n-placeholder="nw.idemPlaceholder"></label>
</div>
</details>
</div>
<div class="footer"><span id="form-msg" role="status"></span><button id="start" class="primary" type="submit" disabled data-i18n="nw.start">Start playtest</button></div>
</section>
</form>
<aside id="analysis-logs" hidden class="panel logs-panel" aria-labelledby="logs-title">
<div class="logs-head"><strong id="logs-title" data-i18n="nw.logs">Analysis Logs</strong><span id="logs-status" role="status"></span></div>
<div id="logs-body" role="log" tabindex="0"><p class="empty" data-i18n="nw.logsEmpty">Analysis logs will stream here.</p></div>
</aside>
</div>
</section>
<section id="studio" class="view" hidden>
<div class="page-head"><div><h1 data-i18n="st.title">Agents &amp; Models</h1><p class="sub" data-i18n="st.sub">Analysis engine, API connection and model pricing.</p></div></div>
<form id="agent" class="panel" method="post">
<fieldset disabled>
<input type="hidden" name="language" id="agent-language" value="tr">
<div class="panel-body form-blocks">
<div class="form-block">
<h2 data-i18n="st.profiles">Connections &amp; Model Profiles</h2>
<p class="hint" data-i18n="st.profilesHint">Reusable connections and model profiles. API keys are stored in a separate local secret store.</p>
<div class="pair">
<label><span data-i18n="st.connectionSelect">Connection</span><select id="connection-select"><option value="" data-i18n="st.none">None</option></select></label>
<label><span data-i18n="st.connectionName">Connection name</span><input id="connection-name" maxlength="128"></label>
</div>
<div class="inline-actions"><button type="button" id="connection-save" data-i18n="st.saveConnection">Save connection</button><button type="button" id="connection-delete" data-i18n="st.delete">Delete</button><span id="connection-status" role="status"></span></div>
<div class="pair">
<label><span data-i18n="st.profileSelect">Model profile</span><select id="profile-select"><option value="" data-i18n="st.none">None</option></select></label>
<label><span data-i18n="st.profileName">Profile name</span><input id="profile-name" maxlength="128"></label>
</div>
<div class="inline-actions"><button type="button" id="profile-save" data-i18n="st.saveProfile">Save profile</button><button type="button" id="profile-delete" data-i18n="st.delete">Delete</button><span id="profile-status" role="status"></span></div>
</div>
<div class="form-block">
<h2 data-i18n="st.engine">Analysis Engine</h2>
<p class="hint" data-i18n="st.engineHint">Choose how AI analysis inspects the game.</p>
<label><span data-i18n="st.engine">Analysis Engine</span><select name="analysisEngine"><option value="api" data-i18n="st.engineApi">Direct API (Vision + Code Summary)</option><option value="pi" data-i18n="st.enginePi">Pi Agent (Deep Codebase Reader)</option><option value="omp" data-i18n="st.engineOmp">OMP Agent (Read-only Code + Screenshot)</option></select></label>
</div>
<div class="form-block">
<h2 data-i18n="st.connection">Connection</h2>
<label><span data-i18n="st.provider">Mode</span><select name="provider"><option value="fake" data-i18n="st.providerFake">Offline</option><option value="openai-compat" data-i18n="st.providerApi">API</option><option value="omp" data-i18n="st.providerOmp">OMP Agent (Decision Pilot)</option></select></label>
<div id="provider-fields" class="form-blocks">
<div class="form-block">
<label><span data-i18n="st.baseUrl">API Base URL</span><input name="baseUrl" type="url" placeholder="https://example.com/v1"></label>
<label><span data-i18n="st.apiKey">API Token/Key</span><input type="password" name="apiKey" autocomplete="new-password"><small data-i18n="st.apiKeyHint">Leave blank to reuse the saved key for this URL. Keys are stored in plaintext.</small></label>
<div class="inline-actions"><button type="button" id="fetch-models" data-i18n="st.fetch">Test &amp; Fetch Models</button><span id="model-status" role="status"></span></div>
</div>
<div class="form-block">
<h2 data-i18n="st.modelBlock">Model &amp; Overrides</h2>
<label id="model-list" hidden><span data-i18n="st.modelSelect">Model</span><select id="models"></select></label>
<label><span data-i18n="st.modelId">Model ID</span><input name="model" maxlength="256" placeholder="Select a model or enter an ID" data-i18n-placeholder="st.modelPlaceholder"></label>
<label><span data-i18n="st.context">Context Size (tokens, optional)</span><input type="number" min="1" name="contextSize"></label>
<div class="triple">
<label><span data-i18n="st.inputPrice">Input Price per 1M tokens (optional)</span><input type="number" min="0" step="any" name="inputPrice"></label>
<label><span data-i18n="st.outputPrice">Output Price per 1M tokens (optional)</span><input type="number" min="0" step="any" name="outputPrice"></label>
<label><span data-i18n="st.cacheReadPrice">Cache Read Price per 1M tokens (optional)</span><input type="number" min="0" step="any" name="cacheReadPrice"></label>
</div>
<label class="toggle"><input type="checkbox" role="switch" name="allowExternalModel"><span data-i18n="st.allowExternal">Allow External Model (sends game observations to this API)</span></label>
</div>
</div>
</div>
</div>
</fieldset>
<div class="footer"><span id="feedback" role="status">Loading settings…</span><button class="primary" disabled data-i18n="st.save">Save</button></div>
</form>
</section>
<section id="settings" class="view" hidden>
<div class="page-head"><div><h1 data-i18n="se.title">Settings</h1><p class="sub" data-i18n="se.sub">Interface language, theme, density and worker status.</p></div></div>
<div class="panel"><div class="panel-body form-blocks">
<div class="form-block"><h2 data-i18n="se.language">Language</h2><select id="settings-language"><option value="tr">Türkçe</option><option value="en">English</option></select></div>
<div class="form-block"><h2 data-i18n="se.theme">Theme</h2><select id="settings-theme"><option value="graphite" data-i18n="theme.graphite">Graphite</option><option value="paper" data-i18n="theme.paper">Paper</option><option value="terminal" data-i18n="theme.terminal">Terminal</option></select></div>
<div class="form-block"><h2 data-i18n="se.density">Density</h2><select id="settings-density"><option value="normal" data-i18n="se.normal">Normal</option><option value="compact" data-i18n="se.compact">Compact</option></select></div>
<div class="form-block"><h2 data-i18n="se.worker">Worker status</h2><div id="settings-worker" class="kv-list"></div></div>
</div></div>
</section>
<section id="findings" class="view" hidden>
<div class="page-head"><div><h1 data-i18n="fd.title">Findings</h1><p class="sub" data-i18n="fd.sub">Run-based verified and candidate findings.</p></div></div>
<div class="panel">
<div class="toolbar">
<label class="inline-label" for="findings-run"><span data-i18n="fd.selectRun">Run</span></label>
<select id="findings-run"></select>
<div class="actions"><button id="findings-copy" type="button" class="btn-sm" data-i18n="run.copyAll">Copy all Markdown</button><a id="findings-zip" class="primary" href="#" download data-i18n="fd.export">Export ZIP</a></div>
</div>
<div class="panel-body"><div id="findings-page-list" class="findings"><p class="empty" data-i18n="fd.selectHint">Choose a run to inspect its findings.</p></div></div>
</div>
</section>
<section id="reports" class="view" hidden>
<div class="page-head"><div><h1 data-i18n="rp.title">Reports</h1><p class="sub" data-i18n="rp.sub">Export run evidence and findings as ZIP archives.</p></div></div>
<div class="panel"><div id="reports-list" class="run-table"><p class="empty" data-i18n="rp.empty">No runs to report yet.</p></div></div>
</section>
<section id="report" class="view" hidden>
<div class="page-head"><div><h1 id="run-title" class="run-id-title">Run</h1><p id="run-sub" class="sub mono"></p></div><div class="actions" id="run-actions"></div></div>
<div id="run-badges" class="pills"></div>
<div id="detail"></div>
</section>
</main>
</div>
</div>
</body></html>`;
