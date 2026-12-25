/** Paper planner, built on the public project, plan and run APIs. */
export const JS_PAPER_PLANNER = String.raw`
  var plan = { projectId: null, build: null, mode: null, profiles: [], scenarioId: null, pending: false, saved: null, key: null };
  var modeTypes = ['smoke', 'replay', 'explore'];
  var modeNames = { smoke: 'quick_check', replay: 'regression', explore: 'ai_explore' };
  var iconPaths = {
    game: '<rect x="3" y="4" width="14" height="12" rx="2"/><path d="m8 7 5 3-5 3z"/>',
    smoke: '<path d="m11 2-7 9h5l-1 7 8-10h-5z"/>',
    replay: '<path d="M4 8a6 6 0 1 1 0 5M4 4v4h4"/>',
    explore: '<path d="M2 10s3-5 8-5 8 5 8 5-3 5-8 5-8-5-8-5z"/><circle cx="10" cy="10" r="2"/>',
    desktop: '<rect x="2" y="4" width="16" height="10" rx="2"/><path d="M10 14v3m-4 0h8"/>',
    mobile: '<rect x="6" y="2" width="8" height="16" rx="2"/><path d="M9 15h2"/>',
    check: '<path d="m4 10 4 4 8-8"/>',
    list: '<path d="M6 4h11M6 10h11M6 16h11M3 4h.1M3 10h.1M3 16h.1"/>',
    warning: '<path d="m10 3 8 14H2zM10 8v4m0 2v.2"/>',
    file: '<path d="M5 2h7l4 4v12H5zM12 2v5h4M8 10h5m-5 4h5"/>'
  };
  function paperIcon(name) {
    var ns = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 20 20');
    svg.setAttribute('class', 'paper-icon');
    svg.setAttribute('aria-hidden', 'true');
    // Only static, in-bundle SVG literals, never an API response.
    svg.innerHTML = iconPaths[name] || iconPaths.game;
    return svg;
  }
  function paperLink(label, href, cls) {
    var a = el('a', cls || 'paper-button', label);
    a.href = href;
    return a;
  }
  function paperButton(label, action, cls) {
    var b = el('button', cls || '', label);
    b.type = 'button';
    b.onclick = action;
    return b;
  }
  function paperProfile(p) {
    return p && p.id === 'desktop' ? t('paper.desktopLabel')
      : p && p.id === 'mobile-portrait' ? t('paper.mobileLabel')
      : p ? p.id : '—';
  }
  function profileDescription(p) {
    return p && p.viewport ? p.viewport.width + ' × ' + p.viewport.height + ' · ' +
      t(p.hasTouch ? 'paper.deviceTouch' : 'paper.deviceMouse') : '';
  }
  function paperJson(body) {
    return { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  }
  function buildLabel(build, latest) {
    if (!build) return t('paper.currentBuild');
    var label = build.label === 'v' + build.version ? build.label : build.label + ' · v' + build.version;
    return latest ? label + ' · ' + t('paper.latest') : label;
  }
  function matchingBuilds(project, scenario) {
    var target = project && project.targets && project.targets[0];
    return target && target.type === 'static-dir' && (!scenario || scenario.targetId === target.id)
      ? project.builds || [] : [];
  }
  function getPaperScenario() {
    return state.project && (state.project.scenarios || []).find(function (s) { return s.id === plan.scenarioId; });
  }
  function plannerModeAllowed(mode, s) {
    return s.mode === mode && (mode !== 'replay' || s.routeConfigured !== false);
  }
  function loadPlanner(project, preserve) {
    var changed = project.projectId !== plan.projectId;
    if (changed || !preserve) {
      var scenario = (project.scenarios || []).find(function (s) { return s.mode === 'smoke'; }) || (project.scenarios || []).find(function (s) { return s.id === byId('scenario').value; });
      plan.projectId = project.projectId;
      plan.saved = null;
      plan.mode = scenario ? scenario.mode : 'smoke';
      byId('playtime').value = plan.mode === 'explore' ? '15' : '';
      byId('duration-minutes').value = '15';
      byId('extra-instruction').value = '';
      byId('learning-source-map').checked=false;
      byId('learning-checkpoint').value='';
      plan.scenarioId = scenario ? scenario.id : null;
      plan.profiles = scenario ? [scenario.profile] : [];
      plan.build = desk.projectId === project.projectId ? desk.build : null;
      plan.key = null;
      if (scenario && scenario.mode === 'replay' && scenario.routeConfigured === false) plan.scenarioId = null;
    }
    byId('plans-open').disabled = !state.project;
    renderPlanner();
  }
  function setPlanScenario(s, keepPreset) {
    var changed = !s || plan.scenarioId !== s.id;
    var previousMode = plan.mode;
    if (changed) {
      byId('learning-source-map').checked=false;
      byId('learning-checkpoint').value='';
    }
    plan.scenarioId = s ? s.id : null;
    if (s) {
      plan.mode = s.mode;
      if (previousMode !== s.mode) byId('playtime').value = s.mode === 'explore' ? '15' : '';
      byId('mode').value = s.mode;
      if (!keepPreset) byId('preset').value = s.preset;
      if (plan.profiles.length === 0 && changed) plan.profiles = [s.profile];
    }
    plan.key = null;
    renderPlanner();
  }
  function focusKey(root) {
    return root.contains(document.activeElement) ? document.activeElement.dataset.focusKey : null;
  }
  function restoreFocus(root, key) {
    if (!key) return;
    Array.from(root.querySelectorAll('[data-focus-key]')).find(function (x) {
      return x.dataset.focusKey === key;
    })?.focus({ preventScroll: true });
  }
  function renderPlanner() {
    var project = state.project;
    if (!project || project.projectId !== plan.projectId) return;
    var s = getPaperScenario();
    byId('step-build').textContent = '✓';
    byId('step-build').classList.add('done');
    byId('build-name').textContent = project.name;
    var target = (project.targets || []).find(function (x) { return s && x.id === s.targetId; }) || (project.targets || [])[0];
    var source = byId('build-source');
    source.textContent = t(target && target.type === 'https-url' ? 'paper.live' : 'paper.local');
    source.className = 'paper-tag ' + (target && target.type === 'https-url' ? '' : 'success');
    var builds = matchingBuilds(project, s);
    if (builds.length && plan.build === null) plan.build = builds[builds.length - 1].version;
    var currentBuild = builds.find(function (b) { return b.version === plan.build; });
    var select = byId('build-select');
    select.replaceChildren();
    if (builds.length) {
      if (!currentBuild) select.add(new Option(t('paper.buildMissing'), ''));
      builds.slice().reverse().forEach(function (b, i) { select.add(new Option(buildLabel(b, i === 0), b.version)); });
      select.value = currentBuild ? String(currentBuild.version) : '';
    } else {
      select.add(new Option(t(target && target.type !== 'static-dir' ? 'paper.liveBuild' : 'paper.currentBuild'), ''));
    }
    select.disabled = !builds.length || plan.pending;
    byId('build-meta').textContent = (target ? sourceLabel(target.type) + ' · Chromium' : '—') +
      (currentBuild && currentBuild.digest ? ' · ' + currentBuild.digest.slice(0, 12) : '');
    var thumb = byId('build-thumb');
    thumb.replaceChildren(paperIcon('game'));
    var thumbnail = desk.previews[project.projectId + ':' + String(currentBuild ? currentBuild.version : '')];
    if (thumbnail) {
      var img = el('img');
      img.alt = '';
      img.src = thumbnail;
      thumb.replaceChildren(img);
    }
    var modes = byId('mode-cards'), modeFocus = focusKey(modes);
    modes.replaceChildren();
    modeTypes.forEach(function (mode) {
      var label = el('label', 'mode-card' + (plan.mode === mode ? ' selected' : ''));
      var radio = el('input');
      radio.type = 'radio';
      radio.name = 'paper-mode';
      radio.value = mode;
      radio.checked = plan.mode === mode;
      radio.disabled = plan.pending;
      radio.dataset.focusKey = mode;
      radio.onchange = function () {
        var next = (project.scenarios || []).find(function (sc) { return plannerModeAllowed(mode, sc); });
        if (!next) plan.mode = mode;
        setPlanScenario(next);
      };
      var badge = mode === 'explore' ?
        (plannerModel()?.provider === 'fake' ? 'paper.fakeBadge' : 'paper.modelBadge') : 'paper.noModel';
      label.append(radio, el('span', 'mode-icon'), el('strong', '', t('paper.' + mode)),
        el('span', 'mode-description', t('paper.' + mode + 'Desc')),
        el('small', 'paper-tag ' + (mode !== 'explore' ? 'success' : ''), t(badge)));
      label.querySelector('.mode-icon').appendChild(paperIcon(mode));
      modes.appendChild(label);
    });
    restoreFocus(modes, modeFocus);
    byId('mode-msg').textContent = t(s && plan.mode === 'replay' && !s.terminalCheckConfigured
      ? 'paper.noTerminal' : plan.mode === 'explore' ? 'paper.exploreGuideHint' : 'paper.noAiShare');
    byId('extra-field').hidden = plan.mode !== 'explore';
    var scenario = byId('scenario');
    var choices = (project.scenarios || []).filter(function (sc) { return plannerModeAllowed(plan.mode, sc); });
    scenario.replaceChildren(new Option(t('paper.selectScenario'), ''));
    choices.forEach(function (sc) { scenario.add(new Option(sc.id, sc.id)); });
    scenario.value = s ? s.id : '';
    scenario.disabled = choices.length === 0 || plan.pending;
    byId('scenario-picker').hidden = !!s && !byId('scenario-picker').dataset.open;
    byId('scope-count').textContent = t('paper.scenarioCount', { count: s ? 1 : 0 });
    byId('scope-tag').textContent = t('paper.' + (plan.mode || 'smoke'));
    var chips = byId('scenario-chip');
    chips.replaceChildren();
    if (s) {
      var remove = paperButton(s.id + ' ×', function () { setPlanScenario(null); scenario.focus(); }, 'paper-tag success');
      remove.setAttribute('aria-label', t('paper.removeScope') + ': ' + s.id);
      remove.disabled = plan.pending;
      chips.appendChild(remove);
    }
    var choose = paperButton((s ? '＋ ' : '') + t(s ? 'paper.scopeChange' : 'paper.scopeAdd'), function () {
      byId('scenario-picker').hidden = false;
      byId('scenario-picker').dataset.open = '1';
      scenario.focus();
    }, 'paper-tag');
    choose.disabled = !choices.length || plan.pending;
    chips.appendChild(choose);
    var cards = byId('profile-cards'), extra = byId('extra-profile-cards');
    var deviceFocus = focusKey(cards) || focusKey(extra);
    cards.replaceChildren(); extra.replaceChildren();
    (project.profiles || []).forEach(function (p) {
      var checked = plan.profiles.indexOf(p.id) >= 0;
      var label = el('label', 'device-card' + (checked ? ' selected' : ''));
      var box = el('input');
      box.type = 'checkbox'; box.value = p.id; box.checked = checked; box.disabled = plan.pending;
      box.dataset.focusKey = p.id;
      box.onchange = function () {
        if (box.checked) plan.profiles.push(p.id);
        else plan.profiles = plan.profiles.filter(function (id) { return id !== p.id; });
        plan.key = null;
        renderPlanner();
      };
      var copy = el('span');
      copy.append(el('strong', '', paperProfile(p)), el('small', '', profileDescription(p)));
      label.append(box, paperIcon(p.hasTouch ? 'mobile' : 'desktop'), copy);
      var primary = p.id === 'desktop' || p.id === 'mobile-portrait' || checked;
      (primary ? cards : extra).appendChild(label);
    });
    byId('extra-profiles').hidden = !extra.childElementCount;
    restoreFocus(cards, deviceFocus);
    restoreFocus(extra, deviceFocus);
    updateBudget();
    renderCrumbs();
  }
  function plannerPreset() {
    if (!state.project) return null;
    var p = (state.project.presets || []).find(function (item) { return item.id === byId('preset').value; });
    return p && byId('duration-minutes').checkValidity() ? scalePreset(p, selectedMinutes()) : null;
  }
  function plannerModel() {
    return state.project && (state.project.model || modelByRole('primary'));
  }
  function plannerIssue(s, preset) {
    if (!s) {
      var available = (state.project.scenarios || []).some(function (sc) { return plannerModeAllowed(plan.mode, sc); });
      return available ? 'paper.selectScenario' : plan.mode === 'replay' ? 'paper.routeRequired' : 'paper.noScenarioForMode';
    }
    if (!plan.profiles.length) return 'paper.selectDevice';
    if (plan.profiles.length > 4) return 'paper.tooManyDevices';
    if (s.mode==='explore' && byId('learning-mode').value &&
        (Number(byId('learning-branches').value)>1||byId('learning-checkpoint').value.trim()) && plan.profiles.length!==1) return 'le.oneProfile';
    if (matchingBuilds(state.project, s).length && !byId('build-select').value) return 'paper.buildMissing';
    if (s.mode === 'explore' && !state.project.gameGuide?.trim()) return 'pr.guideRequired';
    if (!preset || (s.mode === 'explore' && preset.maxModelCalls < 1)) return 'err.code.invalid_input';
    if (preset.pauseGameClockDuringDecision &&
        (s.mode !== 'explore' || (state.project.targets || []).some(function (target) { return target.id === s.targetId && target.type === 'https-url'; }))) return 'paper.learningLocalOnly';
    return null;
  }
  function renderPlannerSummary() {
    if (!state.project || state.project.projectId !== plan.projectId) return;
    var s = getPaperScenario(), preset = plannerPreset();
    var issue = plannerIssue(s, preset), valid = !issue;
    var learningField=byId('learning-engine-field');
    var currentMapPath=mapPath();
    if (currentMapPath!==mapStatusPath) {
      mapStatusPath=currentMapPath;
      var mapResult=byId('learning-map-result');
      delete mapResult.dataset.mapStatus;
      delete mapResult.dataset.requiresSourceMap;
      mapResult.textContent='';
    }
    learningField.hidden=s?.mode!=='explore';
    var count = s ? plan.profiles.length : 0;
    if (!learningField.hidden && byId('learning-mode').value) count *= Number(byId('learning-branches').value)||1;
    byId('summary-count').textContent = count;
    byId('summary-scope').textContent = t('paper.scopeSummary', { scenarios: s ? 1 : 0, profiles: plan.profiles.length });
    var badge = byId('planner-status');
    badge.textContent = t(valid ? 'paper.ready' : 'paper.notReady');
    badge.className = 'paper-tag ' + (valid ? 'success' : 'warning');
    var err = byId('scope-error');
    err.hidden = valid; err.textContent = issue ? t(issue) : '';
    byId('planner-edit-guide').hidden = issue !== 'pr.guideRequired';
    var deterministic = s && s.mode !== 'explore';
    var rows = [
      ['paper.modelLimit', deterministic ? '0' : preset && s ? t('paper.perProfile', { value: '≤ ' + preset.maxModelCalls }) : '—'],
      ['paper.aiCost', deterministic ? '$0' : preset && preset.maxCostUsd !== undefined ? t('paper.capOnly', { value: '$' + preset.maxCostUsd }) : t('paper.unknown')],
      ['paper.estimatedDuration', t('paper.unmeasured')],
      ['paper.clockMode', preset ? t(preset.pauseGameClockDuringDecision ? 'paper.clockLearning' : 'paper.clockRealtime') : '—'],
      ['paper.timeLimit', preset ? t('paper.perProfile', { value: fmtMs(preset.maxWallMs) }) : '—'],
      ['paper.evidenceLimit', preset ? t('paper.perProfile', { value: fmtBytes(preset.maxArtifactBytes) }) : '—']
    ];
    var dl = byId('summary-limits');
    dl.replaceChildren();
    rows.forEach(function (r) {
      var row = el('div');
      row.append(el('dt', '', t(r[0])), el('dd', '', r[1]));
      dl.appendChild(row);
    });
    var model = plannerModel(), helper = modelByRole('helper');
    var share = byId('summary-sharing');
    var notice = deterministic ? 'paper.noAiShare' : !s ? 'paper.unknownAiShare'
      : model && (model.allowExternalModel || helper?.allowExternalModel) ? 'paper.externalAiShare'
        : model ? 'paper.localAiShare' : 'paper.unknownAiShare';
    share.replaceChildren(document.createTextNode(t(notice)));
    if (s && !deterministic) {
      var modelLines = el('dl', 'run-models');
      [['st.primary', model], ['st.helper', helper]].forEach(function (row) {
        var line = el('div');
        line.append(el('dt', '', t(row[0])), el('dd', '', modelRoleLabel(row[1])));
        modelLines.appendChild(line);
      });
      share.append(modelLines, paperLink(t('nav.studio'), '#studio', 'text-action'));
    }
    var start = byId('start');
    start.disabled = !valid || state.starting || plan.pending;
    start.textContent = state.starting ? t('nw.starting') : t(count === 1 ? 'paper.queueOne' : 'paper.queue', { count: count });
    byId('save-plan').disabled = !valid || state.starting || plan.pending;
    byId('save-plan').textContent = t(plan.saved ? 'paper.saveVersion' : 'paper.savePlan');
  }
  function plannerBody() {
    if (!state.project || plannerIssue(getPaperScenario(), plannerPreset())) return null;
    var body = { projectId: state.project.projectId, scenarioId: plan.scenarioId, profileIds: plan.profiles.slice(), presetId: byId('preset').value };
    var version = Number(byId('build-select').value);
    if (version > 0) body.buildVersion = version;
    var goal = byId('goal').value.trim();
    if (goal) body.goal = goal;
    var extraInstruction = byId('extra-instruction').value.trim();
    if (getPaperScenario()?.mode === 'explore' && extraInstruction) body.extraInstruction = extraInstruction;
    var minutes = selectedMinutes();
    if (minutes !== undefined) body.durationMinutes = minutes;
    var mode=byId('learning-mode').value;
    if (getPaperScenario()?.mode==='explore' && mode) {
      var checkpointRunId=byId('learning-checkpoint').value.trim();
      body.intelligence={mode:mode,branches:Number(byId('learning-branches').value),learn:byId('learning-record').checked,levelGoal:byId('learning-level-race').checked,allowSourceMap:byId('learning-source-map').checked};
      if (checkpointRunId) body.intelligence.checkpointRunId=checkpointRunId;
    }
    var id = byId('idem').value.trim();
    if (!id) {
      var signature = JSON.stringify(body);
      if (!plan.key || plan.key.signature !== signature) {
        // Keep the same key across a transient network failure or double click.
        plan.key = { signature: signature, value: 'paper-' + Array.from(crypto.getRandomValues(new Uint8Array(16)), function (x) { return x.toString(16).padStart(2, '0'); }).join('') };
      }
      id = plan.key.value;
    }
    body.idempotencyKey = id;
    return body;
  }
  function openPaperDialog(title, initialize) {
    var dialog = byId('paper-dialog'), body = byId('paper-dialog-body');
    byId('paper-dialog-title').textContent = title;
    body.replaceChildren();
    initialize(body);
    if (!dialog.open) dialog.showModal();
    return body;
  }
  byId('paper-dialog-close').onclick = function () { byId('paper-dialog').close(); };
  function choosePaperProject(forDesk) {
    openPaperDialog(t('paper.selectProject'), function (body) {
      state.projects.forEach(function (p) {
        var b = paperButton(p.name, function () {
          if (forDesk) setDeskProject(p.projectId);
          else {
            byId('project').value = p.projectId;
            delete byId('scenario-picker').dataset.open;
            loadProject(p.projectId);
          }
          byId('paper-dialog').close();
        });
        body.appendChild(b);
      });
      if (forDesk && desk.projectId) {
        var project = state.projectDetails[desk.projectId], builds = matchingBuilds(project);
        if (builds.length) {
          var select = el('select');
          builds.slice().reverse().forEach(function (b, i) { select.add(new Option(buildLabel(b, i === 0), b.version)); });
          select.value = String(desk.build);
          select.onchange = function () {
            desk.build = Number(select.value); desk.batchId = null;
            refreshDesk();
            byId('paper-dialog').close();
          };
          body.appendChild(field('paper.build', select));
        }
      }
      var manage = paperLink(t('paper.manage'), '#projects');
      manage.onclick = function () { byId('paper-dialog').close(); };
      body.appendChild(manage);
    });
  }
  byId('planner-edit-guide').onclick = function () { if (state.project) goProjectGuide(state.project.projectId); };
  byId('open-add').onclick = function () { choosePaperProject(false); };
  byId('build-select').onchange = function (e) { plan.build = Number(e.target.value) || null; byId('learning-source-map').checked=false; byId('learning-checkpoint').value=''; plan.key = null; renderPlanner(); };
  byId('compare-modes').onclick = function () {
    openPaperDialog(t('paper.modeCompare'), function (body) {
      modeTypes.forEach(function (mode) {
        var item = el('div', 'mode-definition');
        item.append(paperIcon(mode), el('strong', '', t('paper.' + mode)), el('p', 'sub', t('paper.' + mode + 'Desc')));
        body.appendChild(item);
      });
      body.appendChild(el('p', 'hint', t('paper.scopeRule')));
    });
  };
  byId('plans-open').onclick = function () {
    if (!state.project) return;
    var projectId = state.project.projectId;
    var body = openPaperDialog(t('paper.savedPlans'), function (box) { box.appendChild(el('p', 'hint', t('paper.loading'))); });
    api('/api/projects/' + encodeURIComponent(projectId) + '/plans').then(function (data) {
      if (!body.isConnected || state.project?.projectId !== projectId || !byId('paper-dialog').open || byId('paper-dialog-title').textContent !== t('paper.savedPlans')) return;
      body.replaceChildren();
      if (!data.plans.length) body.appendChild(el('p', 'hint', t('paper.noPlans')));
      data.plans.forEach(function (saved) {
        var row = el('div', 'saved-plan-row');
        var copy = el('div');
        copy.append(el('strong', '', saved.name), el('small', 'hint', 'v' + saved.version + ' · ' + (saved.config.scenarioId || '—')));
        row.append(copy, paperButton(t('paper.applyPlan'), function () { applySavedPlan(saved); }));
        body.appendChild(row);
      });
    }).catch(function (err) { body.replaceChildren(el('p', 'err', localizeError(err))); });
  };
  function applySavedPlan(saved) {
    var cfg = saved.config;
    plan.saved = saved;
    plan.mode = modeTypes.find(function (m) { return modeNames[m] === saved.workflow; }) || 'smoke';
    var s = (state.project.scenarios || []).find(function (sc) { return sc.id === cfg.scenarioId && plannerModeAllowed(plan.mode, sc); });
    plan.build = Number(cfg.buildVersion) || null;
    plan.profiles = (Array.isArray(cfg.profileIds) ? cfg.profileIds : s ? [s.profile] : []).filter(function (id) {
      return (state.project.profiles || []).some(function (p) { return p.id === id; });
    });
    plan.scenarioId = s ? s.id : null;
    byId('preset').value = cfg.presetId || s?.preset || '';
    byId('goal').value = cfg.goal || '';
    byId('extra-instruction').value = cfg.extraInstruction || '';
    byId('learning-mode').value=cfg.intelligence?.mode||'';
    byId('learning-branches').value=String(cfg.intelligence?.branches||1);
    byId('learning-record').checked=cfg.intelligence?.learn!==false;
    byId('learning-level-race').checked=cfg.intelligence?.levelGoal===true;
    byId('learning-source-map').checked=cfg.intelligence?.allowSourceMap===true;
    byId('learning-checkpoint').value=cfg.intelligence?.checkpointRunId||'';
    byId('qa-template').value = '';
    var duration = cfg.durationMinutes;
    if (plan.mode === 'explore' && duration && duration < 15) duration = 15;
    byId('playtime').value = duration ? 'custom' : plan.mode === 'explore' ? '15' : '';
    byId('duration-minutes').value = duration || 15;
    plan.key = null;
    renderPlanner();
    setMsg(t(s && (!cfg.buildVersion || byId('build-select').value) ? 'paper.planLoaded' : 'paper.buildMissing'), !s);
    byId('paper-dialog').close();
  }
  var mapRequest=0;
  var mapStatusPath=null;
  function mapPath() {
    var s=getPaperScenario();
    if (!state.project || s?.mode!=='explore') return null;
    var v=Number(byId('build-select').value);
    return '/api/projects/'+encodeURIComponent(state.project.projectId)+'/mapping/'+encodeURIComponent(s.id)+(v>0?'?buildVersion='+v:'');
  }
  async function mapStatus(importing) {
    var endpoint=mapPath(), output=byId('learning-map-result'), request=++mapRequest;
    if (!endpoint) return;
    try {
      if (importing) {
        var file=byId('learning-map-file').files[0];
        if (!file) { output.textContent=t('le.needFile');return; }
        var parsed=JSON.parse(await file.text());
        if (request!==mapRequest || endpoint!==mapPath()) return;
        await api(endpoint,paperJson(parsed));
      }
      var data=await api(endpoint);
      if (request!==mapRequest || endpoint!==mapPath()) return;
      var status=data.map ? t('le.active',{version:data.map.mapVersion.slice(0,12),levels:data.map.levels,revision:data.map.revision}) : t('le.noMap');
      output.dataset.requiresSourceMap = data.map?.requiresSourceMapOptIn?'1':'';
      output.dataset.mapStatus=status;
      renderMapStatus();
      if (importing && !byId('learning-mode').value) {
        byId('learning-mode').value='assist';plan.key=null;renderPlannerSummary();
      }
    } catch(err) {
      if (request===mapRequest && endpoint===mapPath()) output.textContent=localizeError(err);
    }
  }
  function renderMapStatus() {
    var output=byId('learning-map-result');
    if (output.dataset.mapStatus)
      output.textContent=output.dataset.mapStatus+(output.dataset.requiresSourceMap==='1'&&!byId('learning-source-map').checked?' · '+t('le.sourceMapRequired'):'');
  }
  byId('learning-map-import').onclick=function(){void mapStatus(true);};
  byId('learning-map-status').onclick=function(){void mapStatus(false);};
  ['learning-mode','learning-branches','learning-record','learning-checkpoint','learning-level-race','learning-source-map'].forEach(function(id){
    byId(id).addEventListener('change',function(){plan.key=null;renderMapStatus();renderPlannerSummary();});
  });
  byId('save-plan').onclick = function () {
    var config = plannerBody();
    if (!config) return;
    delete config.idempotencyKey;
    delete config.projectId;
    var projectId = state.project.projectId;
    openPaperDialog(t(plan.saved ? 'paper.saveVersion' : 'paper.savePlan'), function (body) {
      var form = el('form', 'paper-stack');
      var name = el('input');
      name.required = true; name.maxLength = 128;
      name.value = plan.saved?.name || plan.scenarioId;
      var submit = el('button', 'primary', t(plan.saved ? 'paper.saveVersion' : 'paper.savePlan'));
      var msg = el('p', 'hint');
      msg.setAttribute('role', 'status');
      form.append(field('paper.planName', name), submit, msg);
      form.onsubmit = async function (e) {
        e.preventDefault();
        if (plan.pending || !name.value.trim()) return;
        plan.pending = true; submit.disabled = true; renderPlannerSummary();
        try {
          var res = await api('/api/projects/' + encodeURIComponent(projectId) + '/plans', paperJson({
            ...(plan.saved ? { planId: plan.saved.planId } : {}),
            name: name.value.trim(), workflow: modeNames[plan.mode], config: config
          }));
          plan.saved = res.plan;
          setMsg(t('paper.planSaved', res.plan), false);
          byId('paper-dialog').close();
        } catch (err) { msg.textContent = localizeError(err); msg.className = 'err'; }
        finally { plan.pending = false; submit.disabled = false; renderPlannerSummary(); }
      };
      body.appendChild(form);
    });
  };
`;
