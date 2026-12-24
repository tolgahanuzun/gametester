import { scalePreset } from "../../contracts/playtime.js";

export const JS_VIEWS = `  var scalePreset = ${scalePreset.toString()};
  function renderReports() {
    var container = byId('reports-list');
    if (!container) return;
    container.textContent = '';
    if (!state.runs.length) { container.appendChild(el('p', 'empty', t('rp.empty'))); return; }
    var head = el('div', 'run-row reports head');
    [['col.run', 'cell-run'], ['col.project', ''], ['col.state', ''], ['col.verdict', ''], ['col.findings', ''], ['', '']].forEach(function (pair) {
      head.appendChild(el('span', pair[1], pair[0] ? t(pair[0]) : ''));
    });
    container.appendChild(head);
    state.runs.forEach(function (run) {
      var row = el('div', 'run-row reports');
      var runCell = cell('col.run', shortId(run.runId), fmtDate(run.createdAt), true);
      runCell.className = 'cell-run';
      row.appendChild(runCell);
      row.appendChild(cell('col.project', projectName(run.projectId), run.projectId));
      row.appendChild(pillCell('col.state', lifecyclePill(run.state)));
      row.appendChild(pillCell('col.verdict', run.verdict ? verdictPill(run.verdict) : el('span', 'muted', '—')));
      row.appendChild(cell('col.findings', run.findingsCount, '', true));
      var actions = el('div', 'row-actions');
      actions.appendChild(el('span', 'cell-k', ''));
      var open = el('a', 'btn-sm', t('rp.open'));
      open.href = '#run/' + encodeURIComponent(run.runId);
      actions.appendChild(open);
      if (isTerminal(run.state)) {
        var zip = el('a', 'btn-sm', t('rp.zip'));
        zip.href = '/api/runs/' + encodeURIComponent(run.runId) + '/archive';
        zip.setAttribute('download', '');
        actions.appendChild(zip);
      } else {
        actions.appendChild(el('span', 'hint', t('rp.pending')));
      }
      var copy = el('button', 'btn-sm', t('rp.copyMd'));
      copy.type = 'button';
      copy.dataset.resetKey = 'rp.copyMd';
      copy.onclick = function () { copyRunMarkdown(run.runId, copy); };
      actions.appendChild(copy);
      row.appendChild(actions);
      container.appendChild(row);
    });
  }
  function copyRunMarkdown(runId, button) {
    api('/api/runs/' + encodeURIComponent(runId) + '/findings?limit=50').then(function (data) {
      var findings = data.findings || [];
      if (!findings.length) { alert(t('fd.none')); return; }
      copyText(findings.map(findingMarkdown).join('\\n\\n---\\n\\n'), button);
    }).catch(function (err) { alert(localizeError(err)); });
  }

  function renderProjects() {
    var list = byId('project-list');
    if (!list) return;
    list.textContent = '';
    if (!state.projects.length) { list.appendChild(el('p', 'empty', t('pr.empty'))); return; }
    state.projects.forEach(function (p) {
      var detail = state.projectDetails[p.projectId];
      var target = detail && detail.targets && detail.targets.length ? detail.targets[0] : null;
      var lastRun = state.runs.find(function (r) { return r.projectId === p.projectId; });
      var card = el('article', 'project-card');
      card.appendChild(el('h3', '', p.name));
      var meta = el('dl', 'project-meta');
      meta.append(el('dt', '', t('pr.id')), el('dd', 'mono', p.projectId));
      meta.append(el('dt', '', t('pr.source')), el('dd', '', target ? sourceLabel(target.type) : '—'));
      var statusDd = el('dd');
      if (lastRun) {
        statusDd.appendChild(lifecyclePill(lastRun.state));
        if (lastRun.verdict) { statusDd.appendChild(document.createTextNode(' ')); statusDd.appendChild(verdictPill(lastRun.verdict)); }
      } else statusDd.appendChild(el('span', 'muted', t('pr.noRuns')));
      meta.append(el('dt', '', t('pr.status')), statusDd);
      meta.append(el('dt', '', t('pr.scenarios')), el('dd', 'mono', String(p.scenarioCount)));
      var builds = detail && detail.builds ? detail.builds : [];
      var latest = builds.length ? builds[builds.length - 1] : null;
      meta.append(el('dt', '', t('pr.builds')), el('dd', 'mono', latest ? latest.label + ' (v' + latest.version + ')' : '—'));
      card.appendChild(meta);
      var actions = el('div', 'project-actions');
      actions.appendChild(projectAction(p.projectId, t('pr.analyze'), 'primary'));
      var buildInput = document.createElement('input');
      buildInput.type = 'file';
      buildInput.accept = '.zip';
      buildInput.hidden = true;
      var addBuild = el('button', 'btn-sm', t('pr.addBuild'));
      addBuild.type = 'button';
      addBuild.title = t('pr.addBuildHint');
      addBuild.onclick = function () { buildInput.click(); };
      buildInput.onchange = async function () {
        var file = buildInput.files && buildInput.files[0];
        if (!file) return;
        addBuild.disabled = true;
        try {
          var up = await api('/api/projects/upload-zip', {
            method: 'POST', headers: { 'Content-Type': 'application/zip' }, body: file
          });
          var entry = up.htmlFiles && up.htmlFiles[0];
          if (!entry) throw new Error(t('pr.zipNoHtml'));
          var res = await api('/api/projects/' + encodeURIComponent(p.projectId) + '/builds', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ dir: up.dir, entry: entry, label: file.name.replace(/\.zip$/i, '').slice(0, 64) })
          });
          delete state.projectDetails[p.projectId];
          var banner = byId('project-success');
          banner.textContent = t('pr.buildAdded') + res.build.label;
          banner.hidden = false;
          refreshProjects();
          loadRuns();
        } catch (err) {
          alert(t('pr.buildFailed') + localizeError(err));
        } finally {
          addBuild.disabled = false;
          buildInput.value = '';
        }
      };
      actions.appendChild(addBuild);
      actions.appendChild(buildInput);
      var archive = el('button', 'btn-sm', t('pr.archive'));
      archive.type = 'button';
      archive.onclick = function () {
        if (!confirm(t('pr.archiveConfirm', { name: p.name }))) return;
        archive.disabled = true;
        api('/api/projects/' + encodeURIComponent(p.projectId), { method: 'DELETE' }).then(function () {
          if (state.project && state.project.projectId === p.projectId) { state.project = null; resetAnalysis(); }
          delete state.projectDetails[p.projectId];
          refreshProjects();
          loadRuns();
        }).catch(function (err) {
          archive.disabled = false;
          alert(localizeError(err));
        });
      };
      actions.appendChild(archive);
      var del = el('button', 'btn-danger', t('pr.delete'));
      del.type = 'button';
      del.onclick = function () {
        if (!confirm(t('pr.deleteConfirm', { name: p.name }))) return;
        del.disabled = true;
        api('/api/projects/' + encodeURIComponent(p.projectId) + '?mode=delete&confirm=' + encodeURIComponent(p.projectId), { method: 'DELETE' }).then(function () {
          if (state.project && state.project.projectId === p.projectId) { state.project = null; resetAnalysis(); }
          delete state.projectDetails[p.projectId];
          refreshProjects();
          loadRuns();
        }).catch(function (err) {
          del.disabled = false;
          alert(t('pr.deleteFailed') + localizeError(err));
        });
      };
      actions.appendChild(del);
      card.appendChild(actions);
      list.appendChild(card);
    });
  }

  var requestedProject;
  try { requestedProject = sessionStorage.getItem('playtestProject'); } catch (e) {}
  function projectAction(id, label, cls) {
    var button = el('button', cls || 'btn-sm', label);
    button.type = 'button';
    button.onclick = function () {
      requestedProject = id;
      if (location.hash === '#new') { refreshProjects(); }
      else location.hash = '#new';
    };
    return button;
  }
  function refreshProjects() {
    var request = ++state.projectRequest;
    var list = byId('project-list');
    if (!state.projects.length) list.replaceChildren(el('p', 'empty', t('pr.loading')));
    return api('/api/projects').then(function (data) {
      if (request !== state.projectRequest) return;
      state.projects = data.projects || [];
      return Promise.all(state.projects.map(function (p) { return loadProjectDetail(p.projectId); })).then(function () {
        if (request !== state.projectRequest) return;
        renderProjects();
        renderActive();
        renderRuns();
        renderReports();
        var select = byId('project');
        var selected = requestedProject || select.value;
        requestedProject = null;
        select.replaceChildren();
        state.projects.forEach(function (p) { select.add(new Option(p.name + ' (' + p.projectId + ')', p.projectId)); });
        if (state.projects.some(function (p) { return p.projectId === selected; })) select.value = selected;
        var has = state.projects.length > 0;
        byId('playtest-layout').hidden = !has;
        byId('no-projects').hidden = has;
        var error = byId('project-error');
        if (has) error.hidden = true;
        if (state.view === 'new' && has && select.value) {
          if (!state.project || state.project.projectId !== select.value || !state.analysisLoaded) loadProject(select.value);
        }
      });
    }).catch(function (err) {
      if (request !== state.projectRequest) return;
      if (state.view === 'projects') list.replaceChildren(el('p', 'empty err', localizeError(err)));
      else {
        var error = byId('project-error');
        error.textContent = localizeError(err);
        error.hidden = false;
      }
    });
  }

  var addGame = byId('add-game');
  var addFields = addGame.elements;
  var addMsg = byId('add-msg');
  var zipFile = byId('zip-file');
  var zipEntry = byId('zip-entry');
  var zipStatus = byId('zip-status');
  var uploadResult;
  function clearUpload() {
    uploadResult = null;
    zipEntry.replaceChildren();
    zipStatus.textContent = '';
  }
  zipFile.onchange = async function () {
    clearUpload();
    addMsg.textContent = '';
    var file = zipFile.files[0];
    if (!file) return;
    if (file.size > 100 * 1024 * 1024) {
      zipStatus.textContent = t('pr.zipTooBig');
      return;
    }
    zipStatus.textContent = t('pr.zipUploading');
    try {
      var result = await api('/api/projects/upload-zip', {
        method: 'POST', headers: { 'Content-Type': 'application/zip' }, body: file
      });
      if (zipFile.files[0] !== file) return;
      uploadResult = result;
      for (var i = 0; i < result.htmlFiles.length; i++) zipEntry.add(new Option(result.htmlFiles[i], result.htmlFiles[i]));
      zipStatus.textContent = result.htmlFiles.length ? t('pr.zipExtracted') : t('pr.zipNoHtml');
    } catch (err) {
      if (zipFile.files[0] === file) zipStatus.textContent = localizeError(err);
    }
  };
  byId('close-add').onclick = function () {
    addGame.reset();
    clearUpload();
    addMsg.textContent = '';
  };
  function chooseMode(mode) {
    addGame.dataset.mode = mode;
    addMsg.textContent = '';
    addGame.querySelectorAll('[data-mode]').forEach(function (button) {
      button.setAttribute('aria-pressed', String(button.dataset.mode === mode));
    });
    addGame.querySelectorAll('fieldset').forEach(function (panel) {
      panel.hidden = panel.disabled = panel.dataset.panel !== mode;
    });
  }
  addGame.querySelectorAll('[data-mode]').forEach(function (button) {
    button.onclick = function () { chooseMode(button.dataset.mode); };
  });
  chooseMode('zip');
  byId('manifest-file').onchange = async function (event) {
    var file = event.target.files[0];
    if (!file) return;
    try { addFields.yaml.value = await file.text(); }
    catch (e) { addMsg.textContent = t('pr.manifestReadErr'); }
  };
  addGame.onsubmit = async function (event) {
    event.preventDefault();
    if (addGame.dataset.mode === 'zip' && (!uploadResult || !zipEntry.value)) return;
    var submit = addGame.querySelector('.primary');
    submit.disabled = true;
    var mode = addGame.dataset.mode;
    var body = { mode: mode, name: addFields.projectName.value };
    if (mode === 'url') body.url = addFields.url.value;
    else if (mode === 'static-dir') {
      body.dir = addFields.folder.value;
      body.entry = addFields.entry.value;
    } else if (mode === 'zip') {
      body.mode = 'static-dir';
      body.dir = uploadResult.dir;
      body.entry = zipEntry.value;
      body.name = body.name.trim() || zipFile.files[0].name.replace(/\\.zip$/i, '');
    } else body.yaml = addFields.yaml.value;
    try {
      var result = await api('/api/projects', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      });
      addGame.reset();
      clearUpload();
      addMsg.textContent = '';
      var banner = byId('project-success');
      banner.replaceChildren(el('strong', '', t('pr.added') + result.projectId), projectAction(result.projectId, t('pr.openNew'), 'btn-sm'));
      banner.hidden = false;
      if (!byId('projects').hidden) {
        banner.scrollIntoView({ block: 'center' });
        refreshProjects();
        loadRuns();
      }
    } catch (err) { addMsg.textContent = localizeError(err); }
    finally { submit.disabled = false; }
  };

  var analyze = byId('analyze');
  var analyzeRefresh = byId('analyze-refresh');
  var results = byId('analysis');
  var logs = byId('logs-body');
  var logBadge = byId('logs-status');
  function logStatus(status) {
    logBadge.textContent = status ? t('nw.logs' + status) : '';
    logBadge.dataset.state = status || '';
  }
  function appendLog(time, message) {
    if (logs.firstChild && logs.firstChild.classList && logs.firstChild.classList.contains('empty')) logs.textContent = '';
    var line = el('div');
    line.append(el('time', '', fmtTime(time)), document.createTextNode(String(message)));
    logs.append(line);
    logs.scrollTop = logs.scrollHeight;
  }
  async function streamAnalysis(projectId, signal, saved, forceRefresh) {
    var replay = saved ? saved.logs.length : 0;
    var resume = saved ? '&resume=' + encodeURIComponent(saved.startedAt) : '';
    var refresh = forceRefresh ? '&refresh=1' : '';
    var response = await fetch('/api/projects/' + encodeURIComponent(projectId) + '/analyze?stream=1' + resume + refresh, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: signal
    });
    if (saved && response.status === 409) {
      var latest = await api('/api/projects/' + encodeURIComponent(projectId) + '/analysis', { signal: signal });
      if (latest.found && latest.savedAt !== saved.savedAt) return latest;
      throw new Error(t('err.streamClosed'));
    }
    if (!response.ok) {
      var error = await response.json().catch(function () { return {}; });
      var err = new Error(error.message || t('err.http', { status: response.status }));
      err.code = error.error || '';
      throw err;
    }
    var reader = response.body.getReader();
    var decoder = new TextDecoder();
    var buffer = '';
    while (true) {
      var chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) throw new Error(t('err.streamClosed'));
      buffer += decoder.decode(chunk.value, { stream: true });
      var frames = buffer.split(/\\r?\\n\\r?\\n/);
      buffer = frames.pop();
      for (var i = 0; i < frames.length; i++) {
        var lines = frames[i].split(/\\r?\\n/);
        var eventLine = lines.find(function (line) { return line.indexOf('event:') === 0; });
        if (!eventLine) continue;
        var data = JSON.parse(lines.filter(function (line) { return line.indexOf('data:') === 0; }).map(function (line) { return line.slice(5); }).join('\\n'));
        var name = eventLine.slice(6).trim();
        if (name === 'log') {
          if (replay > 0) replay--;
          else appendLog(data.time, data.message);
        }
        else if (name === 'error') { var e2 = new Error(data.message); e2.code = ''; throw e2; }
        else if (name === 'result') return data;
      }
    }
  }
  function resetAnalysis() {
    if (state.analysisRequest) { try { state.analysisRequest.abort(); } catch (e) {} }
    state.analysisRequest = null;
    state.analysisData = null;
    state.analysisSaved = false;
    state.analysisLoaded = false;
    if (results) results.replaceChildren();
    byId('analysis-logs').hidden = true;
    if (logs) logs.replaceChildren(el('p', 'empty', t('nw.logsEmpty')));
    logStatus('');
    if (analyze) { analyze.disabled = !state.project; analyze.textContent = t('nw.analyze'); }
    if (analyzeRefresh) { analyzeRefresh.disabled = !state.project; }
  }
  function setMsg(text, isError) {
    var node = byId('form-msg');
    node.textContent = text || '';
    node.className = isError ? 'err' : '';
  }
  function fillProjectSelects(d, preserve) {
    var sc = byId('scenario'), md = byId('mode'), pf = byId('profile'), ps = byId('preset');
    var prev = { scenario: sc.value, mode: md.value, profile: pf.value, preset: ps.value };
    sc.textContent = ''; md.textContent = ''; pf.textContent = ''; ps.textContent = '';
    var scenarios = d.scenarios || [];
    var modes = [];
    scenarios.forEach(function (s) { if (modes.indexOf(s.mode) < 0) modes.push(s.mode); });
    modes.forEach(function (m) { md.add(new Option(modeLabel(m), m)); });
    scenarios.forEach(function (s) { sc.add(new Option(s.id + ' · ' + modeLabel(s.mode), s.id)); });
    (d.profiles || []).forEach(function (p) { pf.add(new Option(profileLabel(p), p.id)); });
    if ((d.profiles || []).some(function (p) { return p.id === 'desktop'; }) &&
        (d.profiles || []).some(function (p) { return p.id === 'mobile-portrait'; })) {
      pf.add(new Option(t('nw.deviceBoth'), 'both'));
    }
    (d.presets || []).forEach(function (p) { ps.add(new Option(p.id, p.id)); });
    var current = scenarios.find(function (s) { return s.id === prev.scenario; }) || scenarios[0];
    if (current) {
      sc.value = current.id;
      md.value = current.mode;
      if (preserve && prev.profile && (d.profiles || []).some(function (p) { return p.id === prev.profile; })) pf.value = prev.profile;
      else if (current.profile && (d.profiles || []).some(function (p) { return p.id === current.profile; })) pf.value = current.profile;
      if (preserve && prev.preset && (d.presets || []).some(function (p) { return p.id === prev.preset; })) ps.value = prev.preset;
      else if (current.preset && (d.presets || []).some(function (p) { return p.id === current.preset; })) ps.value = current.preset;
      if (preserve && prev.mode && modes.indexOf(prev.mode) >= 0) md.value = prev.mode;
    }
    updateBudget();
    byId('start').disabled = !sc.value || state.starting;
  }
  function loadQaTemplates() {
    var sel = byId('qa-template');
    if (!sel) return;
    api('/api/qa-templates').then(function (data) {
      var current = sel.value;
      state.templates = data.templates || [];
      sel.replaceChildren(new Option(t('nw.templateNone'), ''));
      state.templates.forEach(function (tpl) { sel.add(new Option(tpl.title, tpl.id)); });
      if (state.templates.some(function (tpl) { return tpl.id === current; })) {
        sel.value = current;
      } else if (!byId('goal').value.trim() && state.templates.length > 0) {
        var def = state.templates.find(function (tpl) { return tpl.id === '00-autonomous-full-playtest'; }) || state.templates[0];
        sel.value = def.id;
        byId('goal').value = def.goal;
      }
    }).catch(function () {});
  }
  byId('qa-template').addEventListener('change', function (e) {
    var tpl = state.templates.find(function (x) { return x.id === e.target.value; });
    if (tpl) byId('goal').value = tpl.goal;
  });
  function applyScenarioDefaults(scenario) {
    if (!scenario) return;
    var pf = byId('profile'), ps = byId('preset');
    if (scenario.profile && Array.prototype.some.call(pf.options, function (o) { return o.value === scenario.profile; })) pf.value = scenario.profile;
    if (scenario.preset && Array.prototype.some.call(ps.options, function (o) { return o.value === scenario.preset; })) ps.value = scenario.preset;
    updateBudget();
  }
  function selectedMinutes() {
    var value = byId('playtime').value;
    if (value === 'custom') return byId('duration-minutes').valueAsNumber;
    return value ? Number(value) : undefined;
  }
  function updateBudget() {
    var custom = byId('playtime').value === 'custom';
    byId('custom-time').hidden = !custom;
    byId('duration-minutes').disabled = !custom;
    var box = byId('budget-summary');
    if (!box) return;
    box.textContent = '';
    if (!state.project) return;
    var preset = (state.project.presets || []).find(function (p) { return p.id === byId('preset').value; });
    if (!preset) { box.appendChild(el('p', 'hint', '—')); return; }
    if (!byId('duration-minutes').checkValidity()) return;
    preset = scalePreset(preset, selectedMinutes());
    var rows = [['nw.budgetWall', fmtMs(preset.maxWallMs)], ['nw.budgetActions', preset.maxActions], ['nw.budgetModels', preset.maxModelCalls], ['nw.budgetAttempts', preset.maxModelAttempts !== undefined ? preset.maxModelAttempts : preset.maxModelCalls], ['nw.budgetArtifacts', fmtBytes(preset.maxArtifactBytes)]];
    if (preset.maxCostUsd !== undefined) rows.push(['nw.budgetCost', '$' + preset.maxCostUsd]);
    rows.forEach(function (row) {
      var item = el('div', 'budget-item');
      item.append(el('div', 'k', t(row[0])), el('div', 'v', String(row[1])));
      box.appendChild(item);
    });
  }
  function loadProject(projectId) {
    try { sessionStorage.setItem('playtestProject', projectId); } catch (e) {}
    byId('start').disabled = true;
    setMsg('');
    state.project = null;
    resetAnalysis();
    api('/api/projects/' + encodeURIComponent(projectId)).then(function (d) {
      if (projectId !== byId('project').value) return;
      state.project = d;
      resetAnalysis();
      fillProjectSelects(d, false);
      var restore = state.analysisRequest = new AbortController();
      api('/api/projects/' + encodeURIComponent(projectId) + '/analysis?meta=1', { signal: restore.signal }).then(function (saved) {
        if (restore.signal.aborted || state.project !== d) return;
        state.analysisLoaded = true;
        if (saved.running) showAnalysisStream(saved);
        else if (saved.found) renderAnalysis(d, saved, true);
      }).catch(function (err) {
        if (restore.signal.aborted || state.project !== d) return;
        state.analysisLoaded = true;
        setMsg(t('nw.savedLoadErr') + localizeError(err), true);
      });
      if (byId('start').disabled) setMsg(t('nw.addScenario'), true);
    }).catch(function (err) { setMsg(localizeError(err), true); });
  }
  function field(labelKey, control) {
    var wrap = el('label');
    wrap.append(el('span', '', t(labelKey)), control);
    return wrap;
  }
  function renderAnalysis(project, data, saved) {
    state.analysisData = data;
    state.analysisSaved = !!saved;
    results.replaceChildren();
    if (saved) {
      var cacheTag = (data.cached || data.cacheState === 'hit') ? ' · ' + t('nw.cacheHit') : (data.cacheState && data.cacheState !== 'missing' ? ' · ' + t('nw.cacheStale') + ' (' + data.cacheState + ')' : '');
      results.append(el('small', 'hint', t('nw.savedAnalysis') + ' · ' + data.engine + ' · ' + fmtDate(data.savedAt) + cacheTag));
    } else if (data.cached) {
      results.append(el('small', 'hint', t('nw.cacheHit')));
    }
    var analysis = data.analysis;
    var overview = el('article', 'block');
    var image = document.createElement('img');
    image.src = data.screenshotDataUrl;
    image.alt = project.name;
    overview.append(image, el('span', 'pill', analysis.genre), el('p', '', analysis.summary),
      el('small', 'hint', t('nw.controls') + ': ' + ((analysis.controls || []).join(' · ') || t('nw.unknown'))));
    results.append(el('h2', '', t('nw.overview')), overview, el('h2', '', t('nw.proposals')));
    var scenarios = (project.scenarios || []).filter(function (s) { return s.targetId === project.targets[0].id; });
    var scenario = scenarios.find(function (s) { return s.mode === 'explore'; }) || scenarios[0];
    if (!scenario) results.append(el('p', 'err', t('nw.noScenario')));
    else if (scenario.mode !== 'explore') results.append(el('p', 'hint', t('nw.noExplore')));
    (analysis.proposals || []).forEach(function (proposal, index) {
      var card = el('article', 'block proposal-card');
      var head = el('div', 'proposal-head');
      head.append(el('span', 'pill', '#' + (index + 1)), el('span', 'pill', proposal.focus || ''));
      var title = document.createElement('input');
      title.type = 'text';
      title.value = proposal.title || '';
      title.maxLength = 200;
      var focus = document.createElement('input');
      focus.type = 'text';
      focus.value = proposal.focus || '';
      focus.maxLength = 120;
      var desc = document.createElement('textarea');
      desc.rows = 2;
      desc.value = proposal.description || '';
      var goal = document.createElement('textarea');
      goal.rows = 3;
      goal.maxLength = 16000;
      goal.value = proposal.goal || '';
      var prof = document.createElement('select');
      prof.add(new Option(t('nw.deviceDesktop'), 'desktop'));
      prof.add(new Option(t('nw.deviceMobile'), 'mobile-portrait'));
      prof.value = proposal.profile === 'mobile-portrait' ? 'mobile-portrait' : 'desktop';
      card.append(head, field('nw.proposalTitle', title), field('nw.proposalDesc', desc),
        field('nw.proposalGoal', goal), field('nw.proposalFocus', focus), field('nw.device', prof));
      var run = el('button', 'primary', t('nw.runThis'));
      run.type = 'button';
      run.disabled = !scenario;
      run.onclick = function () {
        if (!scenario) return;
        var body = { projectId: project.projectId, scenarioId: scenario.id, profileId: prof.value };
        var g = goal.value.trim() ? goal.value : proposal.goal;
        if (g) body.goal = g;
        startRun(body);
      };
      card.appendChild(run);
      results.append(card);
    });
  }
  analyze.onclick = function () { showAnalysisStream(null, false); };
  if (analyzeRefresh) analyzeRefresh.onclick = function () { showAnalysisStream(null, true); };
  async function showAnalysisStream(saved, forceRefresh) {
    if (!state.project) return;
    if (state.analysisRequest) { try { state.analysisRequest.abort(); } catch (e) {} }
    var request = state.analysisRequest = new AbortController();
    byId('analysis-logs').hidden = false;
    logs.replaceChildren();
    if (saved) saved.logs.forEach(function (line) { appendLog(line.time, line.message); });
    logStatus('Live');
    var project = state.project;
    var language = state.lang;
    analyze.disabled = true;
    if (analyzeRefresh) analyzeRefresh.disabled = true;
    analyze.textContent = t('nw.analyzing');
    results.replaceChildren();
    state.analysisData = null;
    try {
      var data = await streamAnalysis(project.projectId, request.signal, saved, forceRefresh === true);
      if (request.signal.aborted) return;
      logStatus('Done');
      if (project !== state.project || language !== state.lang) return;
      state.analysisLoaded = true;
      renderAnalysis(project, data, false);
    } catch (err) {
      if (request.signal.aborted) return;
      logStatus('Error');
      appendLog(Date.now(), localizeError(err));
      if (project === state.project) results.replaceChildren(el('p', 'err', localizeError(err)));
    } finally {
      if (!request.signal.aborted && project === state.project) {
        analyze.disabled = false;
        if (analyzeRefresh) analyzeRefresh.disabled = false;
        analyze.textContent = t('nw.analyze');
      }
    }
  }
  byId('project').addEventListener('change', function (e) { loadProject(e.target.value); });
  byId('mode').addEventListener('change', function () {
    if (!state.project) return;
    var s = (state.project.scenarios || []).find(function (x) { return x.mode === byId('mode').value; });
    if (!s) return;
    byId('scenario').value = s.id;
    applyScenarioDefaults(s);
  });
  byId('scenario').addEventListener('change', function () {
    if (!state.project) return;
    var s = (state.project.scenarios || []).find(function (x) { return x.id === byId('scenario').value; });
    if (!s) return;
    byId('mode').value = s.mode;
    applyScenarioDefaults(s);
  });
  byId('preset').addEventListener('change', updateBudget);
  byId('playtime').addEventListener('change', updateBudget);
  byId('duration-minutes').addEventListener('input', updateBudget);
  byId('run-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var body = { projectId: byId('project').value, scenarioId: byId('scenario').value };
    if (byId('profile').value === 'both') body.profileIds = ['desktop', 'mobile-portrait'];
    else if (byId('profile').value) body.profileId = byId('profile').value;
    if (byId('preset').value) body.presetId = byId('preset').value;
    var goal = byId('goal').value;
    if (goal.trim()) body.goal = goal;
    var idem = byId('idem').value.trim();
    if (idem) body.idempotencyKey = idem;
    startRun(body);
  });
  function startRun(body) {
    if (state.starting || !byId('duration-minutes').reportValidity()) return;
    var minutes = selectedMinutes();
    if (minutes !== undefined) body.durationMinutes = minutes;
    state.starting = true;
    byId('start').disabled = true;
    setMsg(t('nw.starting'), false);
    api('/api/runs', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    }).then(function (data) {
      byId('idem').value = '';
      if (data.runs && data.runs.length > 1) {
        setMsg(t('nw.batchCreated') + data.batchId + ' · ' + data.runs.length + t('nw.batchRuns'), false);
      } else {
        setMsg((data.created ? t('nw.created') : t('nw.existing')) + data.run.runId, false);
      }
      loadRuns();
      location.hash = '#run/' + encodeURIComponent(data.run.runId);
    }).catch(function (err) {
      setMsg(localizeError(err), true);
    }).finally(function () {
      state.starting = false;
      byId('start').disabled = !byId('scenario').value;
    });
  }

  function selectRun(runId) {
    if (state.source) { state.source.close(); state.source = null; }
    state.selected = runId;
    state.lastSeq = -1;
    state.detail = null;
    state.timelineEvents = [];
    state.runFindings = null;
    state.tab = 'activity';
    state.zoom100 = false;
    state.selectedFrameId = null;
    var detail = byId('detail');
    detail.textContent = '';
    detail.appendChild(el('p', 'empty', t('run.loading')));
    loadDetail(runId, true).then(function () {
      if (state.selected !== runId || !state.detail) return;
      loadFindings(runId);
      connectEvents(runId);
    });
  }
  function loadDetail(runId, reset) {
    return api('/api/runs/' + encodeURIComponent(runId)).then(function (data) {
      if (state.selected !== runId) return;
      state.detail = data;
      if (reset) renderDetail(data);
      else { updateHeader(data); renderArtifacts(data); }
    }).catch(function (err) {
      if (state.selected !== runId) return;
      var detail = byId('detail');
      detail.textContent = '';
      detail.appendChild(el('p', 'empty err', localizeError(err)));
    });
  }
  function renderDetail(data) {
    var run = data.run;
    var detail = byId('detail');
    detail.textContent = '';
    var layout = el('div', 'run-layout');
    var stage = el('section', 'panel stage-panel');
    var sHead = el('div', 'panel-head');
    var sRight = el('div', 'stage-tools');
    var seg = el('div', 'segmented');
    var fit = el('button', '', t('run.zoomFit'));
    fit.id = 'zoom-fit';
    fit.type = 'button';
    var full = el('button', '', t('run.zoom100'));
    full.id = 'zoom-100';
    full.type = 'button';
    fit.onclick = function () { state.zoom100 = false; renderStage(state.detail); updateZoomButtons(); };
    full.onclick = function () { state.zoom100 = true; renderStage(state.detail); updateZoomButtons(); };
    seg.append(fit, full);
    var time = el('span', 'mono muted', '');
    time.id = 'frame-time';
    sRight.append(seg, time);
    sHead.append(el('h2', '', t('run.frame')), sRight);
    var body = el('div', 'stage-body');
    body.id = 'stage-body';
    var strip = el('div', 'strip');
    strip.id = 'evidence-strip';
    stage.append(sHead, body, strip);

    var inspector = el('section', 'panel inspector');
    var tabs = el('div', 'tabs');
    tabs.setAttribute('role', 'tablist');
    inspector.appendChild(tabs);
    var names = [['activity', 'run.tabActivity'], ['findings', 'run.tabFindings'], ['timeline', 'run.tabTimeline']];
    var panels = {};
    names.forEach(function (pair) {
      var b = el('button', '', t(pair[1]));
      b.type = 'button';
      b.setAttribute('role', 'tab');
      b.dataset.tab = pair[0];
      b.onclick = function () { state.tab = pair[0]; showTab(); };
      tabs.appendChild(b);
      var p = el('div', 'tab-panel');
      p.id = 'tab-' + pair[0];
      p.setAttribute('role', 'tabpanel');
      panels[pair[0]] = p;
    });
    var stats = el('div', 'stats');
    stats.id = 'run-stats';
    panels.activity.appendChild(stats);
    var fActions = el('div', 'tab-actions');
    var copyAll = el('button', 'btn-sm', t('run.copyAll'));
    copyAll.id = 'run-copy-all';
    copyAll.type = 'button';
    copyAll.dataset.resetKey = 'run.copyAll';
    copyAll.onclick = copyRunFindings;
    fActions.appendChild(copyAll);
    var flist = el('div', 'findings');
    flist.id = 'run-findings';
    flist.appendChild(el('p', 'empty', t('run.findingsLoading')));
    panels.findings.append(fActions, flist);
    var tlist = el('ul', 'timeline');
    tlist.id = 'timeline';
    panels.timeline.appendChild(tlist);
    names.forEach(function (pair) { inspector.appendChild(panels[pair[0]]); });
    layout.append(stage, inspector);

    var artPanel = el('section', 'panel artifacts-panel');
    var artHead = el('div', 'panel-head');
    var artPager = el('div', 'artifacts-pager');
    artPager.id = 'artifacts-pager';
    artHead.append(el('h2', '', t('run.tabArtifacts')), artPager);
    var artBody = el('div', 'panel-body');
    var alist = el('ul', 'artifacts artifacts-grid');
    alist.id = 'artifacts';
    artBody.appendChild(alist);
    artPanel.append(artHead, artBody);

    detail.append(layout, artPanel);
    updateHeader(data);
    renderArtifacts(data);
    renderTimelineList(false);
    if (state.runFindings && state.runFindings.runId === run.runId) renderRunFindings();
    updateZoomButtons();
    showTab();
  }
  function showTab() {
    var detail = byId('detail');
    if (!detail) return;
    detail.querySelectorAll('.tabs button').forEach(function (b) {
      b.setAttribute('aria-selected', String(b.dataset.tab === state.tab));
    });
    detail.querySelectorAll('.tab-panel').forEach(function (p) {
      p.hidden = p.id !== 'tab-' + state.tab;
    });
  }
  function updateZoomButtons() {
    var fit = byId('zoom-fit');
    var full = byId('zoom-100');
    if (fit) fit.className = state.zoom100 ? '' : 'active';
    if (full) full.className = state.zoom100 ? 'active' : '';
  }
  function updateHeader(data) {
    var run = data.run;
    var title = byId('run-title');
    var sub = byId('run-sub');
    if (title) title.textContent = run.runId;
    if (sub) sub.textContent = run.projectId + ' / ' + run.scenarioId + ' · ' + run.profileId + ' · ' + run.mode;
    renderCrumbs();
    var pills = byId('run-badges');
    if (pills) {
      pills.textContent = '';
      pills.appendChild(el('span', 'pill st-' + run.state, t('run.lifecycle') + ': ' + run.state));
      pills.appendChild(el('span', 'pill vd-' + (run.verdict || 'none'), t('run.verdict') + ': ' + (run.verdict || '—')));
      if (run.stopReason) pills.appendChild(el('span', 'pill', t('run.stopReason') + ': ' + run.stopReason));
      if (run.goalVerification) pills.appendChild(el('span', 'pill', t('run.goalVerification') + ': ' + run.goalVerification));
      if (run.errorMessage) pills.appendChild(el('span', 'pill st-failed', t('run.error') + ': ' + run.errorMessage));
      if (Array.isArray(data.history) && data.history.length > 1) {
        pills.appendChild(el('span', 'pill', t('run.history') + ':'));
        data.history.forEach(function (h) {
          var isCur = h.runId === run.runId;
          var label = '#' + h.attempt + ' ' + h.state + (h.actionsCount ? ' (' + h.actionsCount + ')' : '');
          var link = el('a', isCur ? 'pill st-running' : 'pill', label);
          link.href = '#run/' + encodeURIComponent(h.runId);
          link.title = h.runId + ' · ' + h.mode;
          pills.appendChild(link);
        });
      }
    }
    var actions = byId('run-actions');
    if (actions) {
      actions.textContent = '';
      if (!isTerminal(run.state)) {
        var cancel = el('button', 'btn-danger', t('run.cancel'));
        cancel.type = 'button';
        cancel.onclick = function () {
          if (!confirm(t('run.cancelConfirm'))) return;
          cancel.disabled = true;
          api('/api/runs/' + encodeURIComponent(run.runId) + '/cancel', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
          }).then(function () { loadDetail(run.runId, false); loadRuns(); })
            .catch(function (err) { cancel.disabled = false; alert(localizeError(err)); });
        };
        actions.appendChild(cancel);
      }
      if (isTerminal(run.state)) {
        if (run.state === 'failed' || run.state === 'blocked' || run.state === 'cancelled' || run.verdict !== 'pass') {
          var resumeBtn = el('button', 'primary', t('run.resume'));
          resumeBtn.type = 'button';
          resumeBtn.onclick = function () {
            resumeBtn.disabled = true;
            api('/api/runs/' + encodeURIComponent(run.runId) + '/retry', {
              method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode: 'resume' })
            }).then(function (res) { loadRuns(); location.hash = '#run/' + encodeURIComponent(res.run.runId); })
              .catch(function (err) { resumeBtn.disabled = false; alert(localizeError(err)); });
          };
          var restartBtn = el('button', '', t('run.restart'));
          restartBtn.type = 'button';
          restartBtn.onclick = function () {
            restartBtn.disabled = true;
            api('/api/runs/' + encodeURIComponent(run.runId) + '/retry', {
              method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode: 'restart' })
            }).then(function (res) { loadRuns(); location.hash = '#run/' + encodeURIComponent(res.run.runId); })
              .catch(function (err) { restartBtn.disabled = false; alert(localizeError(err)); });
          };
          actions.append(resumeBtn, restartBtn);
        }
        var archive = el('a', 'primary', t('run.downloadZip'));
        archive.href = '/api/runs/' + encodeURIComponent(run.runId) + '/archive';
        archive.setAttribute('download', '');
        actions.appendChild(archive);
      } else {
        var pending = el('button', '', t('run.downloadZip'));
        pending.type = 'button';
        pending.disabled = true;
        pending.title = t('rp.pending');
        actions.appendChild(pending);
      }
    }
    var stats = byId('run-stats');
    if (stats) {
      stats.textContent = '';
      stats.appendChild(statBox(t('run.duration'), fmtMs(run.elapsedWallMs), true));
      stats.appendChild(statBox(t('run.actions'), run.actionsCount, true));
      stats.appendChild(statBox(t('run.modelCalls'), run.modelCallsCount, true));
      stats.appendChild(statBox(t('run.artifactBytes'), fmtBytes(run.artifactBytes), true));
      stats.appendChild(statBox(t('run.findings'), data.findingsCount, true));
      stats.appendChild(statBox(t('run.stopReason'), run.stopReason || '—', true));
      stats.appendChild(statBox(t('run.goalVerification'), run.goalVerification || '—', true));
      stats.appendChild(statBox(t('run.started'), fmtDate(run.startedAt), true));
      stats.appendChild(statBox(t('run.finished'), fmtDate(run.finishedAt), true));
      stats.appendChild(statBox(t('run.project'), run.projectId));
      stats.appendChild(statBox(t('run.scenario'), run.scenarioId));
      stats.appendChild(statBox(t('run.device'), run.profileId));
      stats.appendChild(statBox(t('run.mode'), run.mode));
    }
  }
  function renderStage(data) {
    var body = byId('stage-body');
    var strip = byId('evidence-strip');
    var meta = byId('frame-time');
    if (!body || !strip) return;
    var images = (data.artifacts || []).filter(function (a) { return (a.mime || '').indexOf('image/') === 0; });
    if (state.stageRunId !== data.run.runId) {
      state.stageRunId = data.run.runId;
      state.selectedFrameId = null;
      state.userPinnedFrame = false;
    }
    if (state.selectedFrameId && !images.some(function (a) { return a.artifactId === state.selectedFrameId; })) {
      state.selectedFrameId = null;
      state.userPinnedFrame = false;
    }
    if ((!state.selectedFrameId || !state.userPinnedFrame) && images.length) {
      state.selectedFrameId = images[images.length - 1].artifactId;
    }
    body.textContent = '';
    strip.textContent = '';
    if (!images.length) {
      body.className = 'stage-body';
      var empty = el('div', 'no-frame');
      empty.append(el('strong', '', t('run.noFrame')), el('span', '', t('run.noFrameSub')));
      body.appendChild(empty);
      if (meta) meta.textContent = '';
      return;
    }
    var current = images.find(function (a) { return a.artifactId === state.selectedFrameId; }) || images[images.length - 1];
    var img = document.createElement('img');
    img.src = artifactUrl(data.run.runId, current.artifactId);
    img.alt = current.kind + ' ' + current.relPath;
    img.loading = 'lazy';
    body.className = 'stage-body' + (state.zoom100 ? ' zoom' : '');
    body.appendChild(img);
    if (meta) meta.textContent = fmtDate(current.createdAt);
    images.forEach(function (a) {
      var b = el('button', a.artifactId === current.artifactId ? 'active' : '');
      b.type = 'button';
      b.title = fmtDate(a.createdAt);
      var thumb = document.createElement('img');
      thumb.src = artifactUrl(data.run.runId, a.artifactId);
      thumb.alt = a.kind;
      thumb.loading = 'lazy';
      b.appendChild(thumb);
      b.onclick = function () {
        state.selectedFrameId = a.artifactId;
        state.userPinnedFrame = a.artifactId !== images[images.length - 1].artifactId;
        renderStage(state.detail);
      };
      strip.appendChild(b);
    });
  }
  function renderArtifacts(data) {
    renderStage(data);
    var list = byId('artifacts');
    var pager = byId('artifacts-pager');
    if (!list) return;
    list.textContent = '';
    if (pager) pager.textContent = '';
    var artifacts = data.artifacts || [];
    if (!artifacts.length) { list.appendChild(el('li', 'empty', t('run.artifactsEmpty'))); return; }
    var pageSize = 12;
    var totalPages = Math.max(1, Math.ceil(artifacts.length / pageSize));
    if (state.artifactRunId !== data.run.runId) {
      state.artifactRunId = data.run.runId;
      state.artifactPage = 1;
    }
    var page = Math.min(totalPages, Math.max(1, state.artifactPage || 1));
    state.artifactPage = page;
    var start = (page - 1) * pageSize;
    var slice = artifacts.slice(start, start + pageSize);
    if (pager) {
      if (totalPages > 1) {
        var prev = el('button', 'btn-sm', '←');
        prev.type = 'button';
        prev.disabled = page <= 1;
        prev.onclick = function () { state.artifactPage = page - 1; renderArtifacts(data); };
        var next = el('button', 'btn-sm', '→');
        next.type = 'button';
        next.disabled = page >= totalPages;
        next.onclick = function () { state.artifactPage = page + 1; renderArtifacts(data); };
        pager.append(prev, el('span', 'mono', page + ' / ' + totalPages + ' (' + artifacts.length + ')'), next);
      } else {
        pager.append(el('span', 'mono', String(artifacts.length)));
      }
    }
    slice.forEach(function (a) {
      var li = el('li');
      var url = artifactUrl(data.run.runId, a.artifactId);
      if ((a.mime || '').indexOf('image/') === 0) {
        var img = document.createElement('img');
        img.src = url;
        img.alt = a.kind + ' ' + a.relPath;
        img.loading = 'lazy';
        li.appendChild(img);
      } else {
        var link = el('a', '', a.kind + ' · ' + a.relPath);
        link.href = url;
        li.appendChild(link);
      }
      li.appendChild(el('div', 'art-cap', a.kind + ' · ' + fmtBytes(a.bytes) + ' · ' + fmtDate(a.createdAt)));
      list.appendChild(li);
    });
  }
  function findingMarkdown(f) {
    var lines = ['## [' + f.severity + '] ' + f.title, '', '- Finding: ' + f.findingId, '- Class: ' + f.class,
      '- Confidence: ' + f.confidence, '- Category: ' + f.category, '', f.description || ''];
    if (f.reproduction) lines.push('', 'Reproduction:', f.reproduction);
    if (f.validationNote) lines.push('', 'Validation: ' + f.validationNote);
    if (f.evidenceIds && f.evidenceIds.length) lines.push('', 'Evidence: ' + f.evidenceIds.join(', '));
    return lines.join('\\n');
  }
  function copyText(text, button) {
    var done = function () {
      if (!button) return;
      var key = button.dataset.resetKey || 'run.copyMd';
      button.textContent = t('run.copied');
      setTimeout(function () { if (button.isConnected) button.textContent = t(key); }, 1500);
    };
    var fail = function () {
      if (!button) return;
      var key = button.dataset.resetKey || 'run.copyMd';
      button.textContent = t('run.copyFail');
      setTimeout(function () { if (button.isConnected) button.textContent = t(key); }, 1500);
    };
    var fallback = function () {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.className = 'sr-only';
      document.body.appendChild(ta);
      ta.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      document.body.removeChild(ta);
      if (ok) done(); else fail();
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(fallback);
    } else fallback();
  }
  function renderFindingList(container, findings, artifacts, runId, emptyKey) {
    if (!container) return;
    container.textContent = '';
    if (!findings || !findings.length) { container.appendChild(el('p', 'empty', t(emptyKey))); return; }
    var map = {};
    var images = [];
    (artifacts || []).forEach(function (a) {
      map[a.artifactId] = a;
      if ((a.mime || '').indexOf('image/') === 0) images.push(a);
    });
    findings.forEach(function (f) {
      var item = el('article', 'finding-item');
      var head = el('div', 'f-head');
      head.append(el('span', 'pill sev-' + f.severity, f.severity), el('span', 'pill', f.class),
        el('span', 'pill', f.confidence), el('span', 'f-title', f.title));
      item.appendChild(head);
      item.appendChild(el('p', 'f-desc', f.description || ''));
      if (f.reproduction) item.appendChild(el('p', 'f-extra', t('run.repro') + ': ' + f.reproduction));
      if (f.validationNote) item.appendChild(el('p', 'f-extra', t('run.validation') + ': ' + f.validationNote));
      if (f.evidenceIds && f.evidenceIds.length) {
        var ev = el('div', 'f-evidence');
        f.evidenceIds.forEach(function (id) {
          var a = map[id];
          if (!a || (a.mime || '').indexOf('image/') !== 0) {
            a = images.find(function (item) { return (item.relPath || '').indexOf(id) >= 0; }) || a;
          }
          if (a && (a.mime || '').indexOf('image/') === 0) {
            var img = document.createElement('img');
            img.src = artifactUrl(runId, a.artifactId);
            img.alt = id;
            img.loading = 'lazy';
            ev.appendChild(img);
          } else ev.appendChild(el('span', 'chip', id));
        });
        item.appendChild(ev);
      }
      var actions = el('div', 'f-actions');
      var copy = el('button', 'btn-sm', t('run.copyMd'));
      copy.type = 'button';
      copy.dataset.resetKey = 'run.copyMd';
      copy.onclick = function () { copyText(findingMarkdown(f), copy); };
      actions.appendChild(copy);
      item.appendChild(actions);
      container.appendChild(item);
    });
  }
  function renderRunFindings() {
    if (!state.runFindings) return;
    renderFindingList(byId('run-findings'), state.runFindings.findings, state.runFindings.artifacts, state.runFindings.runId, 'run.findingsEmpty');
  }
  function copyRunFindings() {
    if (!state.runFindings || !state.runFindings.findings.length) return;
    copyText(state.runFindings.findings.map(findingMarkdown).join('\\n\\n---\\n\\n'), byId('run-copy-all'));
  }
  function loadFindings(runId) {
    api('/api/runs/' + encodeURIComponent(runId) + '/findings?limit=50').then(function (data) {
      if (state.selected !== runId) return;
      state.runFindings = {
        runId: runId, findings: data.findings || [],
        artifacts: state.detail ? (state.detail.artifacts || []) : []
      };
      renderRunFindings();
    }).catch(function () {});
  }
  function appendTimeline(events) {
    (events || []).forEach(function (ev) {
      if (typeof ev.seq === 'number') {
        if (ev.seq <= state.lastSeq) return;
        state.lastSeq = ev.seq;
      }
      state.timelineEvents.push(ev);
    });
    while (state.timelineEvents.length > 400) state.timelineEvents.shift();
    renderTimelineList(true);
  }
  function renderTimelineList(scroll) {
    var list = byId('timeline');
    if (!list) return;
    list.textContent = '';
    var total = state.timelineEvents.length;
    if (!total) { list.appendChild(el('li', 'empty', t('run.timelineEmpty'))); return; }
    var visible = total > 50 ? state.timelineEvents.slice(-50) : state.timelineEvents;
    if (total > 50) {
      list.appendChild(el('li', 'empty', visible.length + ' / ' + total));
    }
    visible.forEach(function (ev) {
      var li = el('li');
      li.appendChild(el('span', 'seq', '#' + ev.seq));
      li.appendChild(document.createTextNode(JSON.stringify(ev)));
      list.appendChild(li);
    });
    if (scroll) list.scrollTop = list.scrollHeight;
  }
  function loadTimeline(runId) {
    api('/api/runs/' + encodeURIComponent(runId) + '/timeline').then(function (data) {
      if (state.selected !== runId) return;
      appendTimeline(data.events || []);
    }).catch(function () {});
  }
  function connectEvents(runId) {
    if (typeof EventSource === 'undefined') { loadTimeline(runId); return; }
    var eventsUrl = '/api/runs/' + encodeURIComponent(runId) + '/events' + (state.lastSeq >= 0 ? '?afterSeq=' + state.lastSeq : '');
    var src = new EventSource(eventsUrl);
    state.source = src;
    src.addEventListener('run', function (ev) {
      if (state.selected !== runId) return;
      var run = JSON.parse(ev.data);
      if (!state.detail) { loadDetail(runId, true); return; }
      state.detail.run = run;
      updateHeader(state.detail);
      loadDetail(runId, false);
      if (isTerminal(run.state)) { loadFindings(runId); }
      loadRuns();
    });
    src.addEventListener('timeline', function (ev) {
      if (state.selected !== runId) return;
      appendTimeline(JSON.parse(ev.data));
    });
    src.addEventListener('end', function () {
      src.close();
      if (state.source === src) state.source = null;
      if (state.selected === runId) {
        loadDetail(runId, false);
        loadFindings(runId);
        loadTimeline(runId);
        loadRuns();
      }
    });
  }

  function refreshFindingsRuns() {
    var sel = byId('findings-run');
    if (!sel) return;
    var current = state.findingsPageRunId || sel.value;
    sel.textContent = '';
    if (!state.runs.length) {
      sel.add(new Option(t('run.noSelection'), ''));
      sel.disabled = true;
      var list = byId('findings-page-list');
      if (list) list.replaceChildren(el('p', 'empty', t('fd.selectHint')));
      updateFindingsPageActions(null, []);
      return;
    }
    sel.disabled = false;
    state.runs.forEach(function (r) {
      sel.add(new Option(shortId(r.runId) + ' · ' + r.projectId + ' · ' + r.state, r.runId));
    });
    if (current && state.runs.some(function (r) { return r.runId === current; })) sel.value = current;
    else {
      var preferred = state.runs.find(function (r) { return r.findingsCount > 0; }) ||
        state.runs.find(function (r) { return isTerminal(r.state); }) || state.runs[0];
      sel.value = preferred.runId;
    }
    if (sel.value && state.findingsPageRunId !== sel.value) loadFindingsPage(sel.value);
  }
  function updateFindingsPageActions(runId, findings) {
    var zip = byId('findings-zip');
    var copy = byId('findings-copy');
    var run = runId ? state.runs.find(function (r) { return r.runId === runId; }) : null;
    if (zip) {
      if (run && isTerminal(run.state)) {
        zip.hidden = false;
        zip.href = '/api/runs/' + encodeURIComponent(runId) + '/archive';
        zip.setAttribute('download', '');
      } else zip.hidden = true;
    }
    if (copy) copy.disabled = !findings || !findings.length;
  }
  function loadFindingsPage(runId) {
    if (!runId) return;
    state.findingsPageRunId = runId;
    var list = byId('findings-page-list');
    list.replaceChildren(el('p', 'empty', t('fd.loading')));
    Promise.all([
      api('/api/runs/' + encodeURIComponent(runId) + '/findings?limit=50'),
      api('/api/runs/' + encodeURIComponent(runId))
    ]).then(function (results) {
      if (state.findingsPageRunId !== runId) return;
      state.pageFindings = {
        runId: runId,
        findings: results[0].findings || [],
        artifacts: results[1].artifacts || []
      };
      renderPageFindings();
      updateFindingsPageActions(runId, state.pageFindings.findings);
    }).catch(function (err) {
      if (state.findingsPageRunId !== runId) return;
      list.replaceChildren(el('p', 'empty err', localizeError(err)));
      updateFindingsPageActions(runId, []);
    });
  }
  function renderPageFindings() {
    if (!state.pageFindings) return;
    renderFindingList(byId('findings-page-list'), state.pageFindings.findings, state.pageFindings.artifacts, state.pageFindings.runId, 'fd.none');
  }
  byId('findings-run').addEventListener('change', function (e) { loadFindingsPage(e.target.value); });
  byId('findings-copy').onclick = function () {
    if (!state.pageFindings || !state.pageFindings.findings.length) return;
    copyText(state.pageFindings.findings.map(findingMarkdown).join('\\n\\n---\\n\\n'), byId('findings-copy'));
  };

  var agent = byId('agent');
  var fields = agent.elements;
  var feedback = byId('feedback');
  function providerChanged() {
    var offline = fields.provider.value === 'fake' || fields.provider.value === 'omp';
    byId('provider-fields').hidden = offline;
    var needsApi = !offline && fields.analysisEngine.value !== 'omp';
    fields.baseUrl.required = fields.model.required = needsApi;
    byId('provider-fields').querySelectorAll('input, select').forEach(function (input) { input.disabled = offline; });
  }
  function slugId(value, prefix) {
    var base = String(value || '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
    return base || prefix + '-' + Date.now().toString(36);
  }
  function renderAgentSelectors(config) {
    var connSel = byId('connection-select'), profSel = byId('profile-select');
    if (!connSel || !profSel) return;
    var conns = config.connections || [], profiles = config.modelProfiles || [];
    connSel.replaceChildren(new Option(t('st.none'), ''));
    conns.forEach(function (c) { connSel.add(new Option((c.name || c.id) + ' · ' + (c.baseUrl || ''), c.id)); });
    if (config.activeConnectionId) connSel.value = config.activeConnectionId;
    profSel.replaceChildren(new Option(t('st.none'), ''));
    profiles.forEach(function (p) { profSel.add(new Option((p.name || p.id) + ' · ' + (p.model || p.provider), p.id)); });
    if (config.activeProfileId) profSel.value = config.activeProfileId;
  }
  function agentBody(extra) {
    var cfg = state.agentConfig || {};
    var body = {
      language: state.lang, provider: fields.provider.value, baseUrl: fields.baseUrl.value, model: fields.model.value,
      apiKey: fields.apiKey.value, allowExternalModel: fields.allowExternalModel.checked,
      timeoutMs: runtimeSettings.timeoutMs, maxRetries: runtimeSettings.maxRetries,
      contextSize: fields.contextSize.value === '' ? null : fields.contextSize.valueAsNumber,
      inputPrice: fields.inputPrice.value === '' ? null : fields.inputPrice.valueAsNumber,
      outputPrice: fields.outputPrice.value === '' ? null : fields.outputPrice.valueAsNumber,
      cacheReadPrice: fields.cacheReadPrice.value === '' ? null : fields.cacheReadPrice.valueAsNumber,
      analysisEngine: fields.analysisEngine.value || 'api'
    };
    if (cfg.connections) body.connections = cfg.connections;
    if (cfg.modelProfiles) body.modelProfiles = cfg.modelProfiles;
    if (cfg.activeConnectionId) body.activeConnectionId = cfg.activeConnectionId;
    if (cfg.activeProfileId) body.activeProfileId = cfg.activeProfileId;
    if (extra) Object.keys(extra).forEach(function (key) { body[key] = extra[key]; });
    return body;
  }
  byId('connection-select').onchange = function (e) {
    var c = ((state.agentConfig && state.agentConfig.connections) || []).find(function (x) { return x.id === e.target.value; });
    if (!c) return;
    fields.baseUrl.value = c.baseUrl || '';
    fields.allowExternalModel.checked = !!c.allowExternalModel;
    byId('connection-name').value = c.name || '';
  };
  byId('profile-select').onchange = function (e) {
    var p = ((state.agentConfig && state.agentConfig.modelProfiles) || []).find(function (x) { return x.id === e.target.value; });
    if (!p) return;
    byId('profile-name').value = p.name || '';
    fields.provider.value = p.provider || 'openai-compat';
    fields.model.value = p.model || '';
    fields.analysisEngine.value = p.analysisEngine || 'api';
    fields.contextSize.value = p.contextSize ?? '';
    fields.inputPrice.value = p.inputPrice ?? '';
    fields.outputPrice.value = p.outputPrice ?? '';
    fields.cacheReadPrice.value = p.cacheReadPrice ?? '';
    byId('connection-select').value = p.connectionId || '';
    providerChanged();
  };
  byId('connection-save').onclick = async function () {
    if (!fields.baseUrl.reportValidity()) return;
    var cfg = state.agentConfig || {};
    var id = byId('connection-select').value || slugId(byId('connection-name').value || fields.baseUrl.value, 'conn');
    var conn = { id: id, name: byId('connection-name').value.trim() || id, baseUrl: fields.baseUrl.value,
      allowExternalModel: fields.allowExternalModel.checked };
    if (fields.apiKey.value.trim()) conn.apiKey = fields.apiKey.value;
    var conns = (cfg.connections || []).filter(function (c) { return c.id !== id; }).concat([conn]);
    try {
      var res = await api('/api/agent-config', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(agentBody({ connections: conns, activeConnectionId: id })) });
      state.agentConfig = res;
      fields.apiKey.value = '';
      fields.apiKey.placeholder = res.hasApiKey ? res.apiKeyMasked : t('st.optional');
      renderAgentSelectors(res);
      byId('connection-status').textContent = t('st.savedConnection');
    } catch (err) { byId('connection-status').textContent = localizeError(err); }
  };
  byId('connection-delete').onclick = async function () {
    var id = byId('connection-select').value;
    if (!id) return;
    var cfg = state.agentConfig || {};
    var conns = (cfg.connections || []).filter(function (c) { return c.id !== id; });
    try {
      var res = await api('/api/agent-config', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(agentBody({ connections: conns, activeConnectionId: cfg.activeConnectionId === id ? null : cfg.activeConnectionId })) });
      state.agentConfig = res;
      renderAgentSelectors(res);
      byId('connection-name').value = '';
    } catch (err) { byId('connection-status').textContent = localizeError(err); }
  };
  byId('profile-save').onclick = async function () {
    var cfg = state.agentConfig || {};
    var name = byId('profile-name').value.trim() || fields.model.value.trim() || fields.provider.value;
    var id = byId('profile-select').value || slugId(name, 'profile');
    var profile = {
      id: id, name: name, provider: fields.provider.value, model: fields.model.value.trim(),
      analysisEngine: fields.analysisEngine.value || 'api',
      contextSize: fields.contextSize.value === '' ? null : fields.contextSize.valueAsNumber,
      inputPrice: fields.inputPrice.value === '' ? null : fields.inputPrice.valueAsNumber,
      outputPrice: fields.outputPrice.value === '' ? null : fields.outputPrice.valueAsNumber,
      cacheReadPrice: fields.cacheReadPrice.value === '' ? null : fields.cacheReadPrice.valueAsNumber
    };
    profile.connectionId = byId('connection-select').value || null;
    var profiles = (cfg.modelProfiles || []).filter(function (p) { return p.id !== id; }).concat([profile]);
    try {
      var res = await api('/api/agent-config', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(agentBody({ modelProfiles: profiles, activeProfileId: id })) });
      state.agentConfig = res;
      renderAgentSelectors(res);
      byId('profile-status').textContent = t('st.savedProfile');
    } catch (err) { byId('profile-status').textContent = localizeError(err); }
  };
  byId('profile-delete').onclick = async function () {
    var id = byId('profile-select').value;
    if (!id) return;
    var cfg = state.agentConfig || {};
    var profiles = (cfg.modelProfiles || []).filter(function (p) { return p.id !== id; });
    try {
      var res = await api('/api/agent-config', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(agentBody({ modelProfiles: profiles, activeProfileId: cfg.activeProfileId === id ? null : cfg.activeProfileId })) });
      state.agentConfig = res;
      renderAgentSelectors(res);
      byId('profile-name').value = '';
    } catch (err) { byId('profile-status').textContent = localizeError(err); }
  };
  var runtimeSettings = {};
  var fetchModels = byId('fetch-models');
  var modelStatus = byId('model-status');
  var selector = byId('models');
  function resetModels() {
    modelStatus.textContent = '';
    selector.replaceChildren(new Option(t('st.enterManual'), ''));
    byId('model-list').hidden = true;
  }
  fields.baseUrl.oninput = function () {
    fields.allowExternalModel.checked = /^https:/i.test(fields.baseUrl.value);
    fields.apiKey.placeholder = t('st.optional');
    resetModels();
  };
  fields.apiKey.oninput = fields.allowExternalModel.onchange = resetModels;
  fields.model.oninput = function () { selector.value = ''; };
  fetchModels.onclick = async function () {
    if (!fields.baseUrl.reportValidity()) return;
    resetModels();
    var group = agent.querySelector('fieldset');
    var save = agent.querySelector('.primary');
    group.disabled = save.disabled = true;
    modelStatus.className = '';
    modelStatus.textContent = t('st.connecting');
    try {
      var data = await api('/api/agent-config/models', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ baseUrl: fields.baseUrl.value, apiKey: fields.apiKey.value,
          allowExternalModel: fields.allowExternalModel.checked })
      });
      var models = data.models || [];
      for (var i = 0; i < models.length; i++) selector.add(new Option(models[i].id, models[i].id));
      byId('model-list').hidden = !models.length;
      modelStatus.textContent = t('st.connected') + models.length + (models.length === 1 ? t('st.modelOne') : t('st.models'));
      selector.onchange = function () {
        var model = models[selector.selectedIndex - 1];
        if (!model) return fields.model.focus();
        fields.model.value = model.id;
        fields.contextSize.value = model.contextLength ?? '';
        fields.inputPrice.value = model.inputPrice ?? '';
        fields.outputPrice.value = model.outputPrice ?? '';
        fields.cacheReadPrice.value = model.cacheReadPrice ?? '';
      };
    } catch (err) {
      modelStatus.className = 'err';
      modelStatus.textContent = localizeError(err);
    } finally {
      group.disabled = save.disabled = false;
    }
  };
  fields.provider.onchange = providerChanged;
  fields.analysisEngine.onchange = providerChanged;
  agent.oninput = function () { feedback.textContent = ''; };
  async function syncAgent(body) {
    var group = agent.querySelector('fieldset');
    var save = agent.querySelector('.primary');
    group.disabled = save.disabled = true;
    feedback.className = '';
    feedback.textContent = body ? t('st.saving') : t('st.loading');
    try {
      var config = await api('/api/agent-config', body ? {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      } : undefined);
      if (state.lang !== config.language) {
        setLanguageLocal(config.language);
        try { localStorage.setItem('gqa.lang', config.language); } catch (e) {}
        applyI18n();
      }
      runtimeSettings = { timeoutMs: config.timeoutMs, maxRetries: config.maxRetries };
      ['provider', 'analysisEngine', 'baseUrl', 'model', 'contextSize', 'inputPrice', 'outputPrice', 'cacheReadPrice'].forEach(function (key) {
        fields[key].value = config[key] ?? '';
      });
      fields.allowExternalModel.checked = !!config.allowExternalModel;
      fields.apiKey.value = '';
      fields.apiKey.placeholder = config.hasApiKey ? config.apiKeyMasked : t('st.optional');
      state.agentConfig = config;
      renderAgentSelectors(config);
      providerChanged();
      feedback.textContent = body ? t('st.saved') : '';
      group.disabled = save.disabled = false;
    } catch (err) {
      feedback.className = 'err';
      feedback.textContent = localizeError(err);
      group.disabled = save.disabled = false;
    }
  }
  agent.onsubmit = function (event) {
    event.preventDefault();
    syncAgent(agentBody());
  };

  async function saveLanguage(value) {
    var previous = state.lang;
    if (value === previous) return;
    setLanguageLocal(value);
    applyI18n();
    try {
      await api('/api/agent-config', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ language: value })
      });
      try { localStorage.setItem('gqa.lang', value); } catch (e) {}
      resetAnalysis();
      applyI18n();
    } catch (err) {
      setLanguageLocal(previous);
      applyI18n();
      alert(t('err.langSave') + ' ' + localizeError(err));
    }
  }
  byId('language').onchange = function (e) { saveLanguage(e.target.value); };
  byId('settings-language').onchange = function (e) { saveLanguage(e.target.value); };
  byId('theme').onchange = function (e) { setTheme(e.target.value); };
  byId('settings-theme').onchange = function (e) { setTheme(e.target.value); };
  byId('settings-density').onchange = function (e) { setDensity(e.target.value); };
  byId('nav-toggle').onclick = function () {
    var rail = byId('rail');
    var open = rail.classList.toggle('nav-open');
    byId('nav-toggle').setAttribute('aria-expanded', String(open));
  };

  function renderCrumbs() {
    var box = byId('crumbs');
    if (!box) return;
    box.textContent = '';
    var items = [{ label: t('nav.overview'), href: '#dashboard' }];
    if (state.view === 'dashboard') items = [{ label: t('nav.overview') }];
    else if (state.view === 'projects') items.push({ label: t('nav.projects') });
    else if (state.view === 'runs') items.push({ label: t('nav.runs') });
    else if (state.view === 'findings') items.push({ label: t('nav.findings') });
    else if (state.view === 'reports') items.push({ label: t('nav.reports') });
    else if (state.view === 'studio') items.push({ label: t('nav.studio') });
    else if (state.view === 'settings') items.push({ label: t('nav.settings') });
    else if (state.view === 'new') items.push({ label: t('nav.new') });
    else if (state.view === 'report') {
      items.push({ label: t('nav.runs'), href: '#runs' });
      items.push({ label: state.selected ? shortId(state.selected) : t('run.loading'), mono: true });
    }
    items.forEach(function (item, index) {
      if (index > 0) box.appendChild(el('span', 'sep', '/'));
      if (item.href && index < items.length - 1) {
        var a = el('a', '', item.label);
        a.href = item.href;
        box.appendChild(a);
      } else box.appendChild(el('span', 'cur' + (item.mono ? ' mono' : ''), item.label));
    });
  }
  function navigate() {
    var hash = location.hash.slice(1);
    var runId = hash.indexOf('run/') === 0 ? decodeURIComponent(hash.slice(4)) : '';
    var views = ['projects', 'studio', 'new', 'runs', 'findings', 'reports', 'settings'];
    var view = runId ? 'report' : views.indexOf(hash) >= 0 ? hash : 'dashboard';
    state.view = view;
    if (view !== 'projects') byId('project-success').hidden = true;
    document.querySelectorAll('main .view').forEach(function (section) { section.hidden = section.id !== view; });
    document.querySelectorAll('#main-nav a').forEach(function (link) {
      var target = link.getAttribute('href').slice(1);
      if (target === (runId ? 'runs' : view)) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    });
    byId('rail').classList.remove('nav-open');
    byId('nav-toggle').setAttribute('aria-expanded', 'false');
    renderCrumbs();
    if (runId) {
      if (state.selected !== runId) selectRun(runId);
    } else {
      if (state.source) { state.source.close(); state.source = null; }
      state.selected = null;
      if (view === 'projects' || view === 'new') refreshProjects();
      if (view === 'new') loadQaTemplates();
      if (view === 'studio') syncAgent();
      if (view === 'findings') { refreshFindingsRuns(); renderPageFindings(); }
      if (view === 'reports') renderReports();
      if (view === 'runs' || view === 'dashboard') { renderRuns(); renderActive(); }
    }
    window.scrollTo(0, 0);
  }
  document.querySelectorAll('.js-search').forEach(function (input) {
    input.addEventListener('input', function () {
      state.search = input.value;
      document.querySelectorAll('.js-search').forEach(function (other) { if (other !== input && other.value !== state.search) other.value = state.search; });
      renderRuns();
    });
  });
  document.querySelectorAll('.js-filter').forEach(function (select) {
    select.addEventListener('change', function () {
      state.filter = select.value;
      renderRuns();
    });
  });
  window.addEventListener('hashchange', navigate);

  (function init() {
    var savedTheme = null, savedDensity = null, savedLang = null;
    try {
      savedTheme = localStorage.getItem('gqa.theme');
      savedDensity = localStorage.getItem('gqa.density');
      savedLang = localStorage.getItem('gqa.lang');
    } catch (e) {}
    setTheme(savedTheme || 'graphite');
    setDensity(savedDensity || 'normal');
    setLanguageLocal(savedLang || 'en');
    applyI18n();
    navigate();
    syncAgent();
    loadHealth();
    loadRuns();
    loadQaTemplates();
    setInterval(loadHealth, 3000);
    setInterval(loadRuns, 4000);
  })();
`;
