export const UI_HTML = `<!doctype html>
<html lang="en" data-theme="paper" data-density="normal">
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
<div class="rail-foot"><p class="workspace-state"><span data-i18n="paper.workspace">Local workspace</span><small data-i18n="paper.chromium">Chromium · browser emulation</small></p><a class="primary rail-cta" href="#new"><span aria-hidden="true">＋</span><span data-i18n="paper.new">New test</span></a></div>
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
<section id="dashboard" class="view paper-page">
<div class="page-head">
  <div><p class="eyebrow" data-i18n="paper.release">Release desk</p><div class="desk-title"><h1 id="desk-title" data-i18n="nav.overview">Overview</h1><span id="desk-version" class="paper-tag success" hidden></span></div><p class="sub" data-i18n="paper.releaseSub">Build readiness, device coverage and what needs your attention.</p></div>
  <div class="paper-actions"><button id="desk-change" type="button" data-i18n="paper.changeGame">Change game</button><a class="primary" href="#new"><span aria-hidden="true">＋</span><span data-i18n="paper.new">New test</span></a></div>
</div>
<p id="desk-msg" class="hint" role="status" hidden></p>
<div id="desk-empty" class="panel empty-panel" hidden></div>
<div id="desk-content" hidden>
  <div id="desk-metrics" class="desk-metrics"></div>
  <div class="paper-grid">
    <div class="paper-stack">
      <section id="desk-active" class="panel paper-panel" aria-labelledby="desk-active-title"></section>
      <section id="desk-recent" class="panel paper-panel" aria-labelledby="desk-recent-title"></section>
    </div>
    <aside class="paper-stack">
      <section id="desk-review" class="panel paper-panel" aria-labelledby="desk-review-title"></section>
      <section id="desk-result" class="panel paper-panel" aria-labelledby="desk-result-title"></section>
    </aside>
  </div>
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
<section id="new" class="view paper-page" hidden>
<div class="page-head"><div><p class="eyebrow" data-i18n="paper.planner">Test planner</p><h1 data-i18n="paper.new">New test</h1><p class="sub" data-i18n="paper.newSub">Choose what to verify, then review the devices and budget.</p></div>
<button id="plans-open" type="button" data-i18n="paper.savedPlans" disabled>Saved plans</button></div>
<p id="project-error" class="err" role="alert" hidden></p>
<div id="no-projects" class="panel empty-panel" hidden>
<div class="panel-body"><h2 data-i18n="nw.noProjects">No games yet</h2><p class="sub" data-i18n="nw.noProjectsSub">Register a game to analyze it and start a playtest.</p><a class="primary" href="#projects" data-i18n="nw.addFirst">Add your first game</a></div>
</div>
<div id="playtest-layout" hidden>
<ol class="planner-steps" aria-label="Test setup steps" data-i18n-aria="paper.steps"><li><span id="step-build" class="step-mark" aria-hidden="true">1</span><span data-i18n="paper.gameBuild">Game &amp; build</span></li><li aria-current="step"><span class="step-mark" aria-hidden="true">2</span><span data-i18n="paper.scope">Test scope</span></li><li><span class="step-mark" aria-hidden="true">3</span><span data-i18n="paper.startStep">Start</span></li></ol>
<div class="paper-grid">
<form id="run-form" class="paper-stack">
<div class="panel build-card">
<div class="build-game"><div class="build-thumb" id="build-thumb" aria-hidden="true"></div><div><div class="build-name"><strong id="build-name">—</strong><span id="build-source" class="paper-tag"></span></div><small id="build-meta"></small></div></div>
<label for="build-select"><span data-i18n="paper.build">Selected build</span><select id="build-select"></select></label>
<button id="open-add" type="button" data-i18n="paper.change">Change</button>
<select id="project" hidden></select>
</div>
<section class="panel paper-panel" aria-labelledby="mode-title">
<div class="panel-head"><h2 id="mode-title"><span class="step-number" aria-hidden="true">01</span><span data-i18n="paper.modeTitle">How should we test?</span></h2><button id="compare-modes" class="text-action" type="button" data-i18n="paper.modeCompare">Compare modes</button></div>
<div id="mode-panel" class="panel-body">
<div id="mode-cards" class="mode-grid" role="radiogroup" aria-labelledby="mode-title"></div>
<p id="mode-msg" class="hint"></p>
<select id="mode" hidden></select>
</div>
</section>
<section class="panel paper-panel" aria-labelledby="scope-title">
<div class="panel-head"><h2 id="scope-title"><span class="step-number" aria-hidden="true">02</span><span data-i18n="paper.scopeTitle">Scope and devices</span></h2><span id="scope-tag" class="paper-tag success"></span></div>
<div class="panel-body scope-body">
<div class="scope-bar"><span data-i18n="paper.scenarioScope">Scenario scope</span><span id="scope-count" class="muted"></span></div>
<div id="scenario-chip" class="chip-row"></div>
<label id="scenario-picker" for="scenario" hidden><span data-i18n="nw.scenario">Scenario</span><select id="scenario"></select></label>
<div role="group" id="profile-cards" class="profile-grid" aria-label="Browser profiles" data-i18n-aria="paper.browserProfiles"></div>
<details id="extra-profiles" class="extra-profiles" hidden><summary data-i18n="paper.moreProfiles">More browser profiles</summary><div id="extra-profile-cards" class="profile-grid"></div></details>
<div class="guide-warning"><small id="scope-error" class="err" role="alert" hidden></small><button id="planner-edit-guide" class="text-action" type="button" hidden data-i18n="pr.guideEdit">Edit game guide</button></div>
<select id="profile" hidden></select>
<details class="advanced" id="planner-advanced" open>
<summary data-i18n="paper.advanced">Advanced settings, scenario and QA template</summary>
<div class="adv-body">
<div class="pair"><label><span data-i18n="nw.preset">Preset</span><select id="preset"></select></label><label><span data-i18n="nw.idem">Idempotency key (optional)</span><input id="idem" maxlength="128" placeholder="Reuse a key to prevent duplicate runs" data-i18n-placeholder="nw.idemPlaceholder"></label></div>
<label><span data-i18n="nw.template">QA Template</span><select id="qa-template"><option value="" data-i18n="nw.templateNone">Custom goal</option></select></label>
<small class="hint" data-i18n="nw.templateHint">Pick a persona template to fill the goal prompt automatically.</small>
<input type="hidden" id="goal">
<label id="extra-field"><span data-i18n="nw.extra">Additional test instructions (optional)</span><textarea id="extra-instruction" maxlength="4000" rows="3" data-i18n-placeholder="nw.extraPlaceholder"></textarea></label>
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
<label id="custom-time" hidden><span id="duration-label" data-i18n="nw.minutes">Minutes (1–180)</span>
<input id="duration-minutes" type="number" min="1" max="180" step="1" value="15" required disabled></label>
</div>
<details id="learning-engine-field" hidden>
<summary data-i18n="le.title">Learning Engine</summary>
<small class="hint" data-i18n="le.hint">Use a private game map for the selected game and build. Normal exploration remains available.</small>
<div class="pair">
<label><span data-i18n="le.mode">Map usage</span><select id="learning-mode">
<option value="" data-i18n="le.off">Off</option>
<option value="assist" data-i18n="le.assist">Recommend moves to the model</option>
<option value="auto" data-i18n="le.auto">Play guarded mapped moves</option>
</select></label>
<label><span data-i18n="le.branches">Isolated branches</span><select id="learning-branches"><option value="1">1</option><option value="2">2</option><option value="3">3</option></select></label>
</div>
<label><span data-i18n="le.checkpoint">Verified checkpoint run ID (optional)</span><input id="learning-checkpoint" maxlength="22" autocomplete="off"></label>
<label class="inline"><input id="learning-source-map" type="checkbox"><span data-i18n="le.sourceMap">Use the supplied source-assisted map for this run</span></label>
<small class="hint" data-i18n="le.sourceMapHint">Allows guidance from the imported map. Does not read game source or reveal hidden probes.</small>
<label class="inline"><input id="learning-level-race" type="checkbox"><span data-i18n="le.levelRace">Finish the current mapped level</span></label>
<label class="inline"><input id="learning-record" type="checkbox" checked><span data-i18n="le.record">Learn from completed sessions</span></label>
<div class="pair">
<label><span data-i18n="le.file">Private map JSON</span><input id="learning-map-file" type="file" accept=".json,application/json"></label>
<div><button id="learning-map-import" class="text-action" type="button" data-i18n="le.import">Import</button> <button id="learning-map-status" class="text-action" type="button" data-i18n="le.status">Check active map</button></div>
</div>
<small id="learning-map-result" class="hint" role="status"></small>
</details>
<div class="budget-box">
<h3 data-i18n="nw.budget">Budget summary</h3>
<div id="budget-summary" class="budget-grid"></div>
</div>


</div>
</details>
</div>
</section>

</form>
<aside class="paper-stack planner-aside">
<section class="panel paper-panel" aria-labelledby="summary-title">
<div class="panel-head"><h2 id="summary-title" data-i18n="paper.summary">Test summary</h2><span id="planner-status" class="paper-tag"></span></div>
<div class="panel-body planner-summary">
<div class="summary-count"><small data-i18n="paper.willRun">To run</small><p><strong id="summary-count">0</strong> <span data-i18n="paper.browserTests">browser tests</span></p><span id="summary-scope"></span></div>
<dl id="summary-limits" class="summary-limits"></dl>
<div id="summary-sharing" class="summary-sharing"></div>
<small id="queue-warning" class="warn-note" hidden data-i18n="nw.queueWarning">The worker is offline. Playtests will stay queued until it starts.</small>
<div class="summary-buttons"><button id="start" form="run-form" class="primary" type="submit" disabled data-i18n="nw.start">Start playtest</button><button id="save-plan" type="button" disabled data-i18n="paper.savePlan">Save as plan</button></div>
<span id="form-msg" role="status"></span>
</div></section>
<section class="panel paper-panel verification">
<div class="panel-body">
<h3 data-i18n="paper.checklist">Verification checklist</h3>
<ul><li data-i18n="paper.checkInput">Real browser mouse / touch input</li><li data-i18n="paper.checkGoal">Goal outcome reported separately</li><li data-i18n="paper.checkEvidence">Screenshots and replayable logs</li></ul>
<small data-i18n="paper.disclaimer">Physical devices and live ads are not covered by this plan.</small>
</div></section>
</aside></div></div>
</section>
<dialog id="paper-dialog" class="paper-dialog" aria-labelledby="paper-dialog-title">
<div class="panel-head"><h2 id="paper-dialog-title"></h2><button type="button" id="paper-dialog-close" data-i18n="paper.close">Close</button></div>
<div id="paper-dialog-body" class="panel-body"></div>
</dialog>
<section id="studio" class="view" hidden>
<div class="page-head"><div><h1 data-i18n="st.title">Agents &amp; Models</h1><p class="sub" data-i18n="st.sub">Save connections, build model profiles and assign their roles.</p></div></div>
<p id="feedback" class="hint" role="status"></p>
<form id="agent-roles" class="panel studio-roles" method="post">
<div class="panel-head"><h2 data-i18n="st.roles">Active model roles</h2></div>
<fieldset disabled class="panel-body">
<p id="studio-legacy" class="hint" hidden></p>
<div class="pair">
<label><span data-i18n="st.primary">Standard model</span><select name="primary"></select></label>
<label><span data-i18n="st.helper">Helper model</span><select name="helper"></select></label>
</div>
<p class="hint" data-i18n="st.roleHint">The standard model plays. The optional helper reviews difficult situations or drafts a game guide on request.</p>
<div class="inline-actions"><button class="primary" type="submit" data-i18n="st.saveRoles">Save roles</button><span id="role-status" role="status"></span></div>
</fieldset>
</form>
<div class="studio-grid">
<section class="panel" aria-labelledby="connection-title">
<div class="panel-head"><h2 id="connection-title" data-i18n="st.connections">Provider connections</h2><button id="connection-new" type="button" class="btn-sm" data-i18n="st.newConnection">New connection</button></div>
<div class="panel-body form-blocks">
<div id="connection-cards" class="studio-cards"></div>
<form id="agent-connection" method="post">
<fieldset disabled class="form-block">
<label><span data-i18n="st.connectionName">Connection name</span><input name="connectionName" maxlength="128"></label>
<label><span data-i18n="st.baseUrl">API Base URL</span><input name="baseUrl" type="url" required placeholder="https://example.com/v1"></label>
<label><span data-i18n="st.apiKey">API Token/Key</span><input type="password" name="apiKey" autocomplete="new-password"><small data-i18n="st.apiKeyHint">Leave blank to keep the key for the same URL. Keys are kept in the local secret store.</small></label>
<label class="toggle"><input type="checkbox" role="switch" name="allowExternalModel"><span data-i18n="st.allowExternal">Allow External Model (sends game observations to this API)</span></label>
<div class="inline-actions"><button class="primary" type="submit" data-i18n="st.saveConnection">Save connection</button><button type="button" id="connection-delete" class="btn-danger" disabled data-i18n="st.delete">Delete</button><span id="connection-status" role="status"></span></div>
</fieldset>
</form>
</div>
</section>
<section class="panel" aria-labelledby="model-title">
<div class="panel-head"><h2 id="model-title" data-i18n="st.modelProfiles">Model profiles</h2><button id="profile-new" type="button" class="btn-sm" data-i18n="st.newProfile">New profile</button></div>
<div class="panel-body form-blocks">
<div id="studio-profile-cards" class="studio-cards"></div>
<form id="agent-profile" method="post">
<fieldset disabled class="form-block">
<div class="pair">
<label><span data-i18n="st.profileName">Profile name (optional)</span><input name="profileName" maxlength="128"></label>
<label><span data-i18n="st.provider">Mode</span><select name="provider"><option value="openai-compat" data-i18n="st.providerApi">API</option><option value="omp" data-i18n="st.providerOmp">OMP Agent</option><option value="fake" data-i18n="st.providerFake">Offline</option></select></label>
</div>
<div id="model-connection" class="form-block">
<label><span data-i18n="st.connectionSelect">Connection</span><select name="connectionId"></select></label>
<div class="inline-actions"><button type="button" id="fetch-models" data-i18n="st.fetch">Test &amp; Fetch Models</button><span id="model-status" role="status"></span></div>
<label id="model-list" hidden><span data-i18n="st.modelSelect">Model</span><select id="models"></select></label>
</div>
<label id="model-id-field"><span data-i18n="st.modelId">Model ID</span><input name="model" maxlength="256" placeholder="Select a model or enter an ID" data-i18n-placeholder="st.modelPlaceholder"></label>
<div class="pair">
<label><span data-i18n="st.thinking">Thinking level</span><select name="thinkingLevel"></select><small id="thinking-hint"></small></label>
<label><span data-i18n="st.engine">Analysis engine</span><select name="analysisEngine"><option value="api" data-i18n="st.engineApi">Direct API</option><option value="pi" data-i18n="st.enginePi">Pi Agent</option><option value="omp" data-i18n="st.engineOmp">OMP Agent</option></select></label>
</div>
<p id="model-capabilities" class="hint" hidden></p>
<details class="advanced" id="model-metadata">
<summary data-i18n="st.modelMetadata">Context &amp; pricing</summary>
<div class="adv-body">
<label><span data-i18n="st.context">Context Size (tokens, optional)</span><input type="number" min="1" name="contextSize"></label>
<div class="triple">
<label><span data-i18n="st.inputPrice">Input Price per 1M tokens (optional)</span><input type="number" min="0" step="any" name="inputPrice"></label>
<label><span data-i18n="st.outputPrice">Output Price per 1M tokens (optional)</span><input type="number" min="0" step="any" name="outputPrice"></label>
<label><span data-i18n="st.cacheReadPrice">Cache Read Price per 1M tokens (optional)</span><input type="number" min="0" step="any" name="cacheReadPrice"></label>
</div></div>
</details>
<div class="inline-actions"><button class="primary" type="submit" data-i18n="st.saveProfile">Save profile</button><button type="button" id="profile-delete" class="btn-danger" disabled data-i18n="st.delete">Delete</button><span id="profile-status" role="status"></span></div>
</fieldset>
</form>
</div>
</section>
</div>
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
