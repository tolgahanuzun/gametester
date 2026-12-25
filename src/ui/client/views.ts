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
      meta.append(el('dt', '', t('pr.gameGuide')), el('dd', '', t(detail?.gameGuide ? 'pr.guideReady' : 'pr.guideDraft')));
      meta.append(el('dt', '', t('pr.scenarios')), el('dd', 'mono', String(p.scenarioCount)));
      var builds = detail && detail.builds ? detail.builds : [];
      var latest = builds.length ? builds[builds.length - 1] : null;
      meta.append(el('dt', '', t('pr.builds')), el('dd', 'mono', latest ? latest.label + ' (v' + latest.version + ')' : '—'));
      card.appendChild(meta);
      var actions = el('div', 'project-actions');
      actions.appendChild(projectAction(p.projectId, t('paper.new'), 'primary'));
      actions.appendChild(paperButton(t('pr.guideEdit'), function () { goProjectGuide(p.projectId); }, 'btn-sm'));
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
          if (state.project && state.project.projectId === p.projectId) { state.project = null; }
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
          if (state.project && state.project.projectId === p.projectId) { state.project = null; }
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
  var requestedGuideProject = null;
  function goProjectGuide(projectId) {
    if (state.view === 'projects') return openProjectGuide(projectId);
    requestedGuideProject = projectId;
    location.hash = '#projects';
  }
  function openProjectGuide(projectId) {
    var content = openPaperDialog(t('pr.gameGuide'), function (body) {
      body.appendChild(el('p', 'hint', t('paper.loading')));
    });
    var placeholder = content.firstChild;
    var dialog = byId('paper-dialog');
    function loadingHere() { return dialog.open && placeholder.parentNode === content; }
    api('/api/projects/' + encodeURIComponent(projectId)).then(function (project) {
      if (!loadingHere()) return;
      var form = el('form', 'paper-stack');
      var summary = el('textarea');
      summary.name = 'gameGuide';
      summary.rows = 9;
      summary.maxLength = 4000;
      summary.value = project.gameGuide || '';
      summary.placeholder = t('pr.guidePlaceholder');
      var status = el('span', 'hint');
      status.setAttribute('role', 'status');
      var save = el('button', 'primary', t('pr.guideSave'));
      save.type = 'submit';
      var actions = el('div', 'inline-actions');
      var copy = paperButton(t('pr.guideCopy'), function () { copyText(t('pr.guidePrompt'), copy); });
      copy.dataset.resetKey = 'pr.guideCopy';
      actions.append(save, copy);
      form.append(el('p', 'sub', project.name), el('p', 'hint', t('pr.guideHint')),
        field('pr.gameGuide', summary), actions, status);
      form.onsubmit = async function (event) {
        event.preventDefault();
        if (save.disabled) return;
        save.disabled = true;
        status.className = 'hint';
        status.textContent = t('st.saving');
        var submitted = summary.value.trim();
        try {
          var result = await api('/api/projects/' + encodeURIComponent(projectId) + '/game-guide', {
            method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ gameGuide: submitted })
          });
          project.gameGuide = result.gameGuide;
          state.projectDetails[projectId] = project;
          if (state.project?.projectId === projectId) state.project.gameGuide = result.gameGuide;
          renderProjects();
          if (state.view === 'new') renderPlannerSummary();
          if (form.isConnected) {
            if (summary.value.trim() === submitted) summary.value = result.gameGuide || '';
            status.textContent = t(result.gameGuide ? 'pr.guideSaved' : 'pr.guideDraft');
          }
        } catch (err) {
          status.className = 'err'; status.textContent = localizeError(err);
        } finally { save.disabled = false; }
      };
      if ((project.targets || []).some(function (target) { return target.type === 'static-dir'; })) {
        var draftBox = el('div', 'form-block');
        var draft = el('div', 'paper-stack');
        var analyze = paperButton(t('pr.guideAnalyze'), async function () {
          analyze.disabled = true;
          var controller = new AbortController();
          function stopDraft() { controller.abort(); }
          dialog.addEventListener('close', stopDraft, { once: true });
          draft.replaceChildren(el('p', 'hint', t('nw.analyzing')));
          try {
            var analysis = await api('/api/projects/' + encodeURIComponent(projectId) + '/analyze?guide=1', { ...paperJson({}), signal: controller.signal });
            if (!form.isConnected) return;
            if (typeof analysis.gameGuide !== 'string' || !analysis.gameGuide.trim()) throw new Error(t('pr.guideNoDraft'));
            var preview = el('pre', 'guide-draft', analysis.gameGuide);
            var use = paperButton(t('pr.guideUseDraft'), function () {
              summary.value = analysis.gameGuide;
              summary.focus();
              status.textContent = t('pr.guideUnsaved');
            });
            draft.replaceChildren(preview, use);
          } catch (err) { if (!controller.signal.aborted) draft.replaceChildren(el('p', 'err', localizeError(err))); }
          finally {
            dialog.removeEventListener('close', stopDraft);
            analyze.disabled = !state.agentConfig?.helperProfileId;
          }
        });
        analyze.disabled = !state.agentConfig?.helperProfileId;
        draftBox.append(el('p', 'hint', t('pr.guideAnalyzeHint')), analyze);
        if (analyze.disabled) draftBox.appendChild(paperLink(t('pr.guideHelperNeeded'), '#studio', 'text-action'));
        draftBox.appendChild(draft);
        form.appendChild(draftBox);
      }
      content.replaceChildren(form);
    }).catch(function (err) {
      if (loadingHere()) content.replaceChildren(el('p', 'err', localizeError(err)));
    });
  }
  function refreshProjects() {
    var request = ++state.projectRequest;
    var list = byId('project-list');
    if (!state.projects.length) list.replaceChildren(el('p', 'empty', t('pr.loading')));
    return api('/api/projects').then(function (data) {
      if (request !== state.projectRequest) return;
      state.projects = data.projects || [];
      state.projectsLoaded = true;
      return Promise.all(state.projects.map(function (p) { return loadProjectDetail(p.projectId); })).then(function () {
        if (request !== state.projectRequest) return;
        renderProjects();
        renderActive();
        renderRuns();
        renderReports();
        var select = byId('project');
        var selected = requestedProject || select.value || desk.projectId;
        requestedProject = null;
        select.replaceChildren();
        state.projects.forEach(function (p) { select.add(new Option(p.name + ' (' + p.projectId + ')', p.projectId)); });
        if (state.projects.some(function (p) { return p.projectId === selected; })) select.value = selected;
        var has = state.projects.length > 0;
        byId('playtest-layout').hidden = !has;
        byId('no-projects').hidden = has;
        var error = byId('project-error');
        if (has) error.hidden = true;
        if (state.view === 'dashboard') refreshDesk();
        if (state.view === 'new' && has && select.value) {
          if (!state.project || state.project.projectId !== select.value) loadProject(select.value);
        }
      });
    }).catch(function (err) {
      if (request !== state.projectRequest) return;
      if (state.view === 'dashboard') { deskEmpty('err.generic', false); deskNotice(localizeError(err), true); }
      else if (state.view === 'projects') list.replaceChildren(el('p', 'empty err', localizeError(err)));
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
      banner.replaceChildren(el('strong', '', t('pr.added') + result.projectId),
        paperButton(t('pr.guideEdit'), function () { goProjectGuide(result.projectId); }, 'btn-sm'),
        projectAction(result.projectId, t('pr.openNew'), 'btn-sm'));
      banner.hidden = false;
      if (!byId('projects').hidden) {
        banner.scrollIntoView({ block: 'center' });
        refreshProjects();
        loadRuns();
      }
    } catch (err) { addMsg.textContent = localizeError(err); }
    finally { submit.disabled = false; }
  };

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
    loadPlanner(d, preserve);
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
    byId('goal').value = tpl ? tpl.goal : '';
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
    var explore = plan.mode === 'explore';
    var duration = byId('playtime');
    ['', '5'].forEach(function (value) {
      var option = Array.from(duration.options).find(function (item) { return item.value === value; });
      option.disabled = option.hidden = explore;
    });
    if (explore && (!duration.value || duration.value === '5')) duration.value = '15';
    byId('duration-minutes').min = explore ? '15' : '1';
    var label = byId('duration-label');
    label.dataset.i18n = explore ? 'nw.aiMinutes' : 'nw.minutes';
    label.textContent = t(label.dataset.i18n);
    var custom = duration.value === 'custom';
    byId('custom-time').hidden = !custom;
    byId('duration-minutes').disabled = !custom;
    var box = byId('budget-summary');
    if (!box) return;
    box.textContent = '';
    if (!state.project) return;
    var preset = (state.project.presets || []).find(function (p) { return p.id === byId('preset').value; });
    if (!preset) { box.appendChild(el('p', 'hint', '—')); renderPlannerSummary(); return; }
    if (!byId('duration-minutes').checkValidity()) { renderPlannerSummary(); return; }
    preset = scalePreset(preset, selectedMinutes());
    var rows = [['nw.budgetWall', fmtMs(preset.maxWallMs)], ['nw.budgetActions', preset.maxActions], ['nw.budgetModels', preset.maxModelCalls], ['nw.budgetAttempts', preset.maxModelAttempts !== undefined ? preset.maxModelAttempts : preset.maxModelCalls], ['nw.budgetArtifacts', fmtBytes(preset.maxArtifactBytes)]];
    if (preset.maxCostUsd !== undefined) rows.push(['nw.budgetCost', '$' + preset.maxCostUsd]);
    rows.forEach(function (row) {
      var item = el('div', 'budget-item');
      item.append(el('div', 'k', t(row[0])), el('div', 'v', String(row[1])));
      box.appendChild(item);
    });
    renderPlannerSummary();
  }
  var plannerProjectRequest = 0;
  function loadProject(projectId) {
    var request = ++plannerProjectRequest;
    try { sessionStorage.setItem('playtestProject', projectId); } catch (e) {}
    byId('start').disabled = true;
    byId('plans-open').disabled = true;
    byId('save-plan').disabled = true;
    setMsg('');
    state.project = null;
    api('/api/projects/' + encodeURIComponent(projectId)).then(function (d) {
      if (request !== plannerProjectRequest || projectId !== byId('project').value) return;
      state.project = d;
      state.projectDetails[projectId] = d;
      fillProjectSelects(d, false);
      if (!getPaperScenario() && !d.scenarios.length) setMsg(t('nw.addScenario'), true);
    }).catch(function (err) { if (request === plannerProjectRequest) setMsg(localizeError(err), true); });
  }
  function field(labelKey, control) {
    var wrap = el('label');
    wrap.append(el('span', '', t(labelKey)), control);
    return wrap;
  }
  byId('project').addEventListener('change', function (e) { loadProject(e.target.value); });
  byId('scenario').addEventListener('change', function () {
    if (!state.project) return;
    var scenario = (state.project.scenarios || []).find(function (x) { return x.id === byId('scenario').value; });
    delete byId('scenario-picker').dataset.open;
    setPlanScenario(scenario || null);
    if (scenario) byId('scenario-chip').querySelector('button')?.focus();
  });
  byId('preset').addEventListener('change', updateBudget);
  byId('playtime').addEventListener('change', updateBudget);
  byId('duration-minutes').addEventListener('input', updateBudget);
  byId('run-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var body = plannerBody(), saved = plan.saved;
    if (!body) return;
    var matchesSaved = saved && ['scenarioId', 'profileIds', 'presetId', 'goal', 'extraInstruction', 'durationMinutes', 'buildVersion', 'intelligence'].every(function (key) {
      return JSON.stringify(body[key]) === JSON.stringify(saved.config[key]);
    });
    startRun(body, matchesSaved ? saved : null);
  });
  function startRun(body, saved) {
    if (state.starting || !byId('duration-minutes').reportValidity()) return;
    var minutes = selectedMinutes();
    if (minutes !== undefined) body.durationMinutes = minutes;
    state.starting = true;
    renderPlannerSummary();
    setMsg(t('nw.starting'), false);
    var endpoint = saved ? '/api/plans/' + encodeURIComponent(saved.planId) + '/run' : '/api/runs';
    api(endpoint, paperJson(saved ? { idempotencyKey: body.idempotencyKey, version: saved.version } : body)).then(function (data) {
      byId('idem').value = '';
      plan.key = null;
      if (data.runs && data.runs.length > 1) {
        setMsg(t('nw.batchCreated') + data.batchId + ' · ' + data.runs.length + t('nw.batchRuns'), false);
      } else {
        setMsg((data.created ? t('nw.created') : t('nw.existing')) + data.run.runId, false);
      }
      loadRuns();
      location.hash = batchHash(data.batchId);
    }).catch(function (err) {
      setMsg(localizeError(err), true);
    }).finally(function () {
      state.starting = false;
      renderPlannerSummary();
    });
  }

  function selectRun(runId, initialTab) {
    if (state.source) { state.source.close(); state.source = null; }
    state.selected = runId;
    state.lastSeq = -1;
    state.detail = null;
    state.timelineEvents = [];
    state.runFindings = null;
    state.tab = initialTab || 'activity';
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
      if (data.clockMode === 'learning-paused') pills.appendChild(el('span', 'pill', t('paper.clockLearning')));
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
      var host = document.querySelector('dialog[open]') || document.body;
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.className = 'sr-only';
      host.appendChild(ta);
      ta.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      host.removeChild(ta);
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
    if (state.view === 'dashboard') {
      var project = deskProject();
      items = [{ label: t('nav.projects'), href: '#projects' }];
      if (project) items.push({ label: project.name, href: '#projects' });
      items.push({ label: desk.pinnedBatch ? t('paper.batch', { id: shortId(desk.pinnedBatch) }) : t('nav.overview') });
    }
    else if (state.view === 'projects') items.push({ label: t('nav.projects') });
    else if (state.view === 'runs') items.push({ label: t('nav.runs') });
    else if (state.view === 'findings') items.push({ label: t('nav.findings') });
    else if (state.view === 'reports') items.push({ label: t('nav.reports') });
    else if (state.view === 'studio') items.push({ label: t('nav.studio') });
    else if (state.view === 'settings') items.push({ label: t('nav.settings') });
    else if (state.view === 'new') {
      items = [{ label: t('nav.projects'), href: '#projects' }];
      if (state.project) items.push({ label: state.project.name, href: '#projects' });
      items.push({ label: t('paper.new') });
    }
    else if (state.view === 'report') {
      items.push({ label: t('nav.runs'), href: '#runs' });
      items.push({ label: state.selected ? shortId(state.selected) : t('run.loading'), mono: true });
    }
    items.forEach(function (item, index) {
      if (index > 0) box.appendChild(el('span', 'sep', '›'));
      if (item.href && index < items.length - 1) {
        var a = el('a', '', item.label);
        a.href = item.href;
        box.appendChild(a);
      } else box.appendChild(el('span', 'cur' + (item.mono ? ' mono' : ''), item.label));
    });
  }
  function navigate() {
    var dialog = byId('paper-dialog');
    if (dialog.open) dialog.close();
    var hash = location.hash.slice(1);
    var route = hash.split('/');
    var runId = route[0] === 'run' ? decodeURIComponent(route[1] || '') : '';
    var batch = route[0] === 'batch' ? decodeURIComponent(route[1] || '') : null;
    if (desk.pinnedBatch !== batch) { desk.payload = null; desk.request++; }
    desk.pinnedBatch = batch;
    deskNotice('', false);
    var views = ['projects', 'studio', 'new', 'runs', 'findings', 'reports', 'settings'];
    var view = runId ? 'report' : views.indexOf(hash) >= 0 ? hash : 'dashboard';
    state.view = view;
    if (view !== 'projects') byId('project-success').hidden = true;
    document.querySelectorAll('main .view').forEach(function (section) { section.hidden = section.id !== view; });
    document.querySelectorAll('#main-nav a').forEach(function (link) {
      var target = link.getAttribute('href').slice(1);
      if (target === (runId ? 'runs' : view === 'new' ? 'projects' : view)) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    });
    byId('rail').classList.remove('nav-open');
    byId('nav-toggle').setAttribute('aria-expanded', 'false');
    renderCrumbs();
    if (runId) {
      var tab = route[2] === 'findings' ? 'findings' : 'activity';
      if (state.selected !== runId) selectRun(runId, tab);
      else { state.tab = tab; showTab(); }
    } else {
      if (state.source) { state.source.close(); state.source = null; }
      state.selected = null;
      if (view === 'projects' || view === 'new' || view === 'dashboard') refreshProjects();
      if (view === 'projects' && requestedGuideProject) {
        var guideProject = requestedGuideProject;
        requestedGuideProject = null;
        openProjectGuide(guideProject);
      }
      if (view === 'dashboard') { if (desk.payload) renderDesk(); else deskEmpty('paper.loading', false); refreshDesk(); }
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
    setTheme(savedTheme || 'paper');
    setDensity(savedDensity || 'normal');
    setLanguageLocal(savedLang || 'en');
    applyI18n();
    navigate();
    if (state.view !== 'studio') syncAgent();
    loadHealth();
    loadRuns();
    loadQaTemplates();
    setInterval(loadHealth, 3000);
    setInterval(loadRuns, 4000);
  })();
`;
