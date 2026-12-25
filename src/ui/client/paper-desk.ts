/** Build-scoped release desk and batch details. Rendering never treats completion as verification. */
export const JS_PAPER_DESK = String.raw`
  var desk = { projectId: null, build: null, pinnedBatch: null, request: 0, payload: null, busy: false, previews: {} };
  try { desk.projectId = sessionStorage.getItem('playtestProject'); } catch (e) {}
  function paperStatus(stateName) {
    var text = t('paper.state.' + stateName);
    return text === 'paper.state.' + stateName ? stateName : text;
  }
  function deskTag(label, category) { return el('span', 'paper-tag ' + (category || ''), label); }
  function deskLifecycle(status) {
    var category = status === 'running' ? 'live' : status === 'completed' || status === 'passed' ? 'success'
      : status === 'failed' || status === 'blocked' ? 'danger' : status === 'queued' || status === 'partial' ? 'warning' : '';
    return deskTag(paperStatus(status), category);
  }
  function deskProject() {
    return state.projectDetails[desk.projectId] || state.projects[0] && state.projectDetails[state.projects[0].projectId];
  }
  function setDeskProject(id) {
    desk.projectId = id; desk.build = null; desk.pinnedBatch = null; desk.payload = null;
    try { sessionStorage.setItem('playtestProject', id); } catch (e) {}
    if (location.hash.indexOf('#batch/') === 0) location.hash = '#dashboard';
    refreshDesk();
  }
  function deskProfile(project, run) {
    return (project.profiles || []).find(function (p) { return p.id === run.profileId; }) || { id: run.profileId };
  }
  function batchPath(id) { return '/api/batches/' + encodeURIComponent(id); }
  function batchHash(id) { return '#batch/' + encodeURIComponent(id); }
  function runHash(id, findings) { return '#run/' + encodeURIComponent(id) + (findings ? '/findings' : ''); }
  function deskNotice(message, error) {
    var node = byId('desk-msg');
    node.hidden = !message;
    node.textContent = message || '';
    node.className = error ? 'err' : 'hint';
  }
  function deskEmpty(key, more) {
    var box = byId('desk-empty');
    box.replaceChildren(el('p', 'empty', t(key)));
    if (more) box.appendChild(paperLink(t('paper.manage'), '#projects', 'paper-button'));
    box.hidden = false;
    byId('desk-content').hidden = true;
  }
  function summaryRunInfo(run) {
    var base = '/api/runs/' + encodeURIComponent(run.runId);
    return Promise.all([
      run.findingsCount === 0 ? { findings: [] } : api(base + '/findings?limit=50').catch(function () { return null; }),
      api(base).catch(function () { return null; })
    ]).then(async function (items) {
      var artifacts = items[1]?.artifacts || [], findings = items[0]?.findings || [];
      var metrics = artifacts.find(function (a) { return a.relPath === 'metrics.json'; });
      var usage = isTerminal(run.state) && metrics ? await api(artifactUrl(run.runId, metrics.artifactId)).catch(function () { return null; }) : null;
      return { run: run, artifacts: artifacts, findings: findings, usage: usage?.modelTokens || null,
        incompleteFindings: !items[0] || !!items[0].nextCursor };
    });
  }
  function newestImage(info) {
    return info?.artifacts.filter(function (a) { return a.mime && a.mime.indexOf('image/') === 0; }).at(-1);
  }
  async function refreshDesk() {
    if (state.view !== 'dashboard') return;
    var request = ++desk.request, pin = desk.pinnedBatch;
    var project = deskProject(), batch = null;
    if (!project && !pin) {
      renderCrumbs();
      deskEmpty(state.projects.length || !state.projectsLoaded ? 'paper.loading' : 'pr.empty', state.projectsLoaded && !state.projects.length);
      return;
    }
    if (pin) {
      try { batch = await api(batchPath(pin)); }
      catch (err) { if (request === desk.request) { deskEmpty('paper.batchMissing', false); deskNotice(localizeError(err), true); } return; }
      if (request !== desk.request || state.view !== 'dashboard') return;
      var first = batch.runs[0];
      project = state.projectDetails[first.projectId] || await loadProjectDetail(first.projectId);
      if (request !== desk.request || state.view !== 'dashboard') return;
      if (project) { desk.projectId = project.projectId; desk.build = first.buildVersion; }
      else project = { projectId: first.projectId, name: projectName(first.projectId), profiles: [], builds: [] };
    }
    if (!project) return;
    if (!pin && desk.projectId !== project.projectId) { desk.projectId = project.projectId; desk.build = null; }
    var builds = matchingBuilds(project);
    if (!pin && !builds.some(function (b) { return b.version === desk.build; })) desk.build = builds.at(-1)?.version ?? null;
    var selectedBuild = builds.find(function (b) { return b.version === desk.build; });
    var digest = pin ? batch.runs[0].buildDigest : selectedBuild?.digest;
    var matches = state.runs.filter(function (r) {
      return r.projectId === project.projectId && (digest ? r.buildDigest === digest && (desk.build === null || r.buildVersion === desk.build) : r.buildVersion == null);
    });
    var batchId = pin || matches.find(function (r) { return !isTerminal(r.state); })?.batchId || matches[0]?.batchId;
    if (!pin && batchId) {
      try { batch = await api(batchPath(batchId)); }
      catch (err) { if (request === desk.request) { deskNotice(localizeError(err), true); } }
    }
    if (request !== desk.request || state.view !== 'dashboard') return;
    var coveragePromise = digest ? api('/api/projects/' + encodeURIComponent(project.projectId) +
      '/coverage?buildDigest=' + encodeURIComponent(digest)).catch(function () { return null; }) : null;
    var enriched = (batch?.runs || []).map(function (r) { return state.runs.find(function (other) { return other.runId === r.runId; }) || r; });
    var result = await Promise.all([coveragePromise, Promise.all(enriched.map(summaryRunInfo))]);
    if (request !== desk.request || state.view !== 'dashboard') return;
    var recent = matches.slice(0, 4);
    if (pin && !recent.length) recent = enriched.slice(0, 4);
    desk.payload = { project: project, build: selectedBuild || (pin && batch.runs[0].buildVersion
      ? { version: batch.runs[0].buildVersion, label: batch.runs[0].buildLabel || 'v' + batch.runs[0].buildVersion } : null),
      batch: batch, coverage: result[0], runs: result[1], recent: recent };
    var preview = result[1].find(function (item) { return newestImage(item); });
    if (preview) desk.previews[project.projectId + ':' + String(desk.build ?? '')] = artifactUrl(preview.run.runId, newestImage(preview).artifactId);
    renderDesk();
  }
  function deskMetric(key, icon, number, caption, footnote, kind) {
    var card = el('div', 'desk-metric panel');
    var top = el('div', 'desk-metric-top');
    top.append(el('span', '', t(key)), paperIcon(icon));
    var value = el('div', 'desk-metric-value');
    value.append(el('strong', '', number), el('span', kind || '', caption || ''));
    card.append(top, value, el('small', 'hint', footnote || ''));
    return card;
  }
  function deskHeading(panel, id, title, detail, right) {
    var head = el('div', 'panel-head');
    var copy = el('div');
    var heading = el('h2', '', title);
    heading.id = id;
    copy.appendChild(heading);
    if (detail) copy.appendChild(el('small', 'hint', detail));
    head.appendChild(copy);
    if (right) head.appendChild(right);
    panel.replaceChildren(head);
  }
  function outcomeFor(run) {
    if (!isTerminal(run.state) || run.state === 'cancelled' || run.state === 'interrupted' || !run.verdict) return deskLifecycle(run.state);
    if (run.goalVerification === 'verified_pass' && run.verdict === 'passed') return deskTag(t('paper.verified'), 'success');
    if (run.goalVerification === 'verified_fail' || run.verdict === 'failed') return deskLifecycle('failed');
    if (run.verdict === 'partial') return deskLifecycle('partial');
    if (run.verdict === 'passed') return deskTag(t('paper.notVerified'), 'warning');
    return deskLifecycle(run.verdict);
  }
  function progressMeter(value, max, label) {
    var bar = el('progress', 'desk-progress');
    bar.max = Math.max(1, max);
    bar.value = value;
    bar.setAttribute('aria-label', label);
    return bar;
  }
  function renderDesk() {
    var data = desk.payload;
    if (!data || state.view !== 'dashboard') return;
    byId('desk-empty').hidden = true;
    byId('desk-content').hidden = false;
    var project = data.project, build = data.build, batch = data.batch, runs = data.runs;
    byId('desk-title').textContent = project.name;
    byId('desk-version').hidden = !build;
    byId('desk-version').textContent = build ? 'v' + build.version : '';
    renderCrumbs();
    var records = data.coverage?.records || [];
    var verified = new Set(), planned = new Set();
    (batch?.runs || []).forEach(function (r) {
      var key = r.scenarioId + ':' + r.profileId;
      planned.add(key);
      if (r.verdict === 'passed' && r.goalVerification === 'verified_pass') verified.add(key);
    });
    // Coverage rows can be recorded without a verifier; the goal check is
    // independently corroborated against the actual run before counting.
    records.forEach(function (record) {
      var r = state.runs.find(function (row) { return row.runId === record.runId; });
      var key = record.scenarioId + ':' + record.deviceProfile;
      planned.add(key);
      if (r && r.verdict === 'passed' && r.goalVerification === 'verified_pass') verified.add(key);
    });
    var inProgress = (batch?.runs || []).filter(function (r) { return !isTerminal(r.state) && r.state !== 'queued'; });
    var findings = [];
    runs.forEach(function (item) { item.findings.forEach(function (f) { findings.push({ item: item, finding: f }); }); });
    var candidates = findings.filter(function (f) { return ['observed_once', 'hypothesis', 'UX_review'].includes(f.finding.class); });
    var confirmed = findings.filter(function (f) { return f.finding.class === 'confirmed'; });
    var incomplete = runs.some(function (r) { return r.incompleteFindings; });
    var calls = runs.reduce(function (n, item) { return n + (item.run.modelCallsCount || 0); }, 0);
    var knownCost = 0, known = !!batch, estimates = false;
    runs.forEach(function (item) {
      if (!item.run.modelCallsCount || item.usage?.costKind === 'zero') return;
      if (!isTerminal(item.run.state) || item.usage?.unknownCost || typeof item.usage?.costUsd !== 'number' ||
          item.usage.reservedCostUsd || item.usage.unresolvedCostUsd) { known = false; return; }
      knownCost += item.usage.costUsd;
      estimates = estimates || item.usage.costKind !== 'actual';
    });
    var cost = !batch || !known ? t('paper.costUnknown') : !calls ? t('paper.zeroCost')
      : t(estimates ? 'paper.costEstimated' : 'paper.costReported', { value: '$' + knownCost.toPrecision(3) });
    byId('desk-metrics').replaceChildren(
      deskMetric('paper.coverage', 'check', planned.size ? verified.size : '—', planned.size ? '/ ' + planned.size : '', t('paper.coverageCaption')),
      deskMetric('paper.runningTests', 'list', batch ? inProgress.length : '—', batch ? t('paper.profilesCount', { count: inProgress.length }) : '',
        inProgress.length ? inProgress.map(function (r) { return paperProfile(deskProfile(project, r)) + ' · ' + fmtMs(r.elapsedWallMs); }).join(', ')
          : batch?.queued ? t('paper.queuedCount', { count: batch.queued }) : t('paper.noActive')),
      deskMetric('paper.findings', 'warning', batch && !incomplete ? candidates.length : '—', batch && !incomplete ? t('paper.candidateCount', { count: candidates.length }).replace(/^[0-9]+ /, '') : '',
        batch && !incomplete ? t('paper.confirmedCount', { count: confirmed.length }) : '—', 'warn-note'),
      deskMetric('paper.modelUsage', 'smoke', batch ? calls : '—', batch ? t('paper.calls', { count: calls }).replace(/^[0-9]+ /, '') : '', cost)
    );
    renderDeskActive(data);
    renderDeskRecent(data);
    renderDeskReview(data, confirmed.concat(candidates).sort(function (a, b) { return a.finding.severity.localeCompare(b.finding.severity); }), incomplete);
    renderDeskResult(data);
  }
  function renderDeskActive(data) {
    var panel = byId('desk-active'), batch = data.batch, project = data.project;
    var running = batch && (batch.running > 0 || batch.queued > 0);
    var first = batch?.runs[0];
    deskHeading(panel, 'desk-active-title', t(batch && !running ? 'paper.latestPlan' : 'paper.activePlan'),
      first ? (first.testPlan?.name || first.scenarioId) + ' · ' + t('paper.batch', { id: shortId(batch.batchId) }) : null,
      batch ? deskLifecycle(batch.verdict) : null);
    if (!batch) { panel.appendChild(el('p', 'empty', t('paper.noActive'))); return; }
    var total = batch.total, finished = batch.runs.filter(function (r) { return isTerminal(r.state); }).length;
    var body = el('div', 'panel-body');
    var aggregate = el('div', 'desk-progress-group');
    var countKey = t('paper.completedRuns', { done: finished, total: total });
    aggregate.append(el('small', 'hint', countKey), progressMeter(finished, total, countKey));
    body.appendChild(aggregate);
    batch.runs.forEach(function (r) {
      var profile = deskProfile(project, r), done = isTerminal(r.state);
      var row = el('div', 'desk-device-row'), wrap = el('div', 'desk-device-copy'), caption = el('div', 'desk-device-caption');
      caption.append(el('strong', '', paperProfile(profile)), el('small', 'hint', profileDescription(profile)));
      if (r.learningEngine) {
        var branch=batch.learningBatch?.branches.find(function(item){return item.runId===r.runId;});
        var won=batch.learningBatch?.winner?.runId===r.runId;
        caption.appendChild(el('small','hint',t('le.branchLabel',{strategy:t('le.strategy.'+r.learningEngine.strategy),revision:r.learningEngine.revision})));
        if (won) caption.appendChild(deskTag(t('le.verifiedWinner'),'success'));
        if (branch?.nextCheckpointAvailable) {
          caption.appendChild(paperButton(t('le.copyCheckpoint'),function(){
            navigator.clipboard.writeText(r.runId).then(function(){deskNotice(t('le.checkpointCopied'),false);})
              .catch(function(){deskNotice(r.runId,false);});
          },'text-action'));
        }
      }
      if (r.clockMode === 'learning-paused') caption.appendChild(el('small', 'hint', t('paper.clockLearning')));
      wrap.append(caption, progressMeter(done ? 1 : 0, 1, paperProfile(profile) + ': ' + paperStatus(r.state)));
      var icon = el('span', 'mode-icon');
      icon.appendChild(paperIcon(profile.hasTouch ? 'mobile' : 'desktop'));
      row.append(icon, wrap, outcomeFor(r));
      body.appendChild(row);
    });
    var footer = el('div', 'desk-panel-footer'), actions = el('div', 'paper-actions');
    var open = batch.runs.find(function (r) { return !isTerminal(r.state); }) || first;
    if (running) {
      var stop = paperButton(t(desk.busy ? 'paper.stopping' : 'paper.stop'), function () { cancelDeskBatch(data); }, 'btn-danger');
      stop.disabled = desk.busy;
      actions.appendChild(stop);
    }
    if (open) actions.appendChild(paperLink(t(running ? 'paper.openLive' : 'paper.openRun') + ' →', runHash(open.runId), 'primary'));
    footer.append(el('p', 'hint', t('paper.disclaimer')), actions);
    body.appendChild(footer); panel.appendChild(body);
  }
  async function cancelDeskBatch(data) {
    if (desk.busy || !confirm(t('paper.stopConfirm'))) return;
    desk.busy = true; renderDeskActive(data); deskNotice(t('paper.stopping'), false);
    try {
      await Promise.all(data.batch.runs.filter(function (r) { return !isTerminal(r.state); }).map(function (r) {
        return api('/api/runs/' + encodeURIComponent(r.runId) + '/cancel', paperJson({}));
      }));
      deskNotice('', false);
    } catch (err) { deskNotice(localizeError(err), true); }
    finally { desk.busy = false; loadRuns(); refreshDesk(); }
  }
  function renderDeskRecent(data) {
    var panel = byId('desk-recent');
    deskHeading(panel, 'desk-recent-title', t('paper.recent'), null, paperLink(t('paper.filter'), '#runs', 'paper-button small'));
    var recent = data.recent;
    if (recent.length) {
      var scroller = el('div', 'desk-table-scroll');
      var table = el('table', 'desk-table'), head = el('thead'), tr = el('tr'), body = el('tbody');
      ['paper.planBuild', 'col.device', 'paper.outcome', 'col.duration'].forEach(function (key) {
        var th = el('th', '', t(key)); th.scope = 'col'; tr.appendChild(th);
      });
      head.appendChild(tr);
      recent.forEach(function (run) {
        var line = el('tr'), name = el('td'), status = el('td');
        name.append(paperLink(run.testPlan?.name || run.scenarioId, runHash(run.runId), 'desk-row-link'),
          el('small', 'hint', (run.buildVersion ? ((run.buildLabel || 'v' + run.buildVersion)) : t('paper.unknownBuild')) + ' · ' + shortId(run.batchId)));
        status.appendChild(outcomeFor(run));
        line.append(name, el('td', '', paperProfile(deskProfile(data.project, run))), status, el('td', 'mono', fmtMs(run.elapsedWallMs)));
        body.appendChild(line);
      });
      table.append(head, body); scroller.appendChild(table); panel.appendChild(scroller);
    } else panel.appendChild(el('p', 'empty', t('runs.empty')));
    var foot = el('div', 'desk-table-footer');
    foot.append(paperLink(t('paper.history') + ' →', '#runs', 'desk-row-link'), el('small', 'hint', t('paper.narrowHistory')));
    panel.appendChild(foot);
  }
  function renderDeskReview(data, findings, incomplete) {
    var panel = byId('desk-review');
    deskHeading(panel, 'desk-review-title', t('paper.reviewQueue'), null,
      findings.length ? deskTag(String(findings.length), 'warning') : null);
    if (!findings.length) {
      panel.appendChild(el('p', 'empty', t(!data.batch ? 'paper.noBatch' : incomplete ? 'err.generic' : 'paper.reviewEmpty')));
      return;
    }
    var body = el('div', 'panel-body review-items');
    findings.slice(0, 3).forEach(function (entry) {
      var f = entry.finding, item = entry.item, run = item.run, confirmed = f.class === 'confirmed';
      var card = el('article', 'review-card');
      var copy = el('div', 'review-copy');
      copy.append(deskTag(f.severity + ' · ' + t(confirmed ? 'paper.confirmed' : 'paper.candidate'), confirmed ? 'danger' : 'warning'),
        el('h3', '', f.title), el('p', 'hint', paperProfile(deskProfile(data.project, run)) + ' · ' + run.scenarioId),
        el('p', 'review-description', f.description), paperLink(t('paper.evidence') + ' →', runHash(run.runId, true), 'desk-row-link'));
      card.appendChild(copy);
      var image = item.artifacts.find(function (a) {
        return a.mime && a.mime.indexOf('image/') === 0 && f.evidenceIds.some(function (id) { return a.artifactId === id || a.relPath.indexOf(id) >= 0; });
      });
      if (image) {
        var link = paperLink('', runHash(run.runId, true), 'review-image');
        link.setAttribute('aria-label', t('paper.evidence') + ': ' + f.title);
        var img = el('img'); img.loading = 'lazy'; img.alt = ''; img.src = artifactUrl(run.runId, image.artifactId);
        link.appendChild(img); card.appendChild(link);
      }
      body.appendChild(card);
      if (!confirmed && isTerminal(run.state) && run.mode !== 'explore' && run.buildVersion) {
        var verify = paperButton(t('paper.reverify'), function () { reverifyDeskFinding(run, verify); });
        body.appendChild(verify);
      } else if (!confirmed) body.appendChild(el('small', 'hint', t('paper.reverifyUnavailable')));
    });
    panel.appendChild(body);
  }
  async function reverifyDeskFinding(run, button) {
    if (button.disabled || !confirm(t('paper.reverifyConfirm'))) return;
    button.disabled = true;
    try {
      var data = await api('/api/runs', paperJson({
        projectId: run.projectId, scenarioId: run.scenarioId, profileId: run.profileId,
        presetId: run.presetId, buildVersion: run.buildVersion
      }));
      location.hash = batchHash(data.batchId);
    } catch (err) { deskNotice(localizeError(err), true); }
    finally { button.disabled = false; }
  }
  function renderDeskResult(data) {
    var panel = byId('desk-result'), batch = data.batch;
    deskHeading(panel, 'desk-result-title', t('paper.result'), null,
      batch ? deskTag(t('paper.profilesCount', { count: new Set(batch.runs.map(function (r) { return r.profileId; })).size })) : null);
    var body = el('div', 'panel-body');
    if (!batch) { body.appendChild(el('p', 'hint', t('paper.noBatch'))); panel.appendChild(body); return; }
    body.appendChild(el('p', 'hint', t('paper.resultSub')));
    var finished = !batch.running && !batch.queued, base = batchPath(batch.batchId);
    if (finished) {
      var zip = paperLink(t('paper.zip'), base + '/archive');
      zip.download = batch.batchId + '.zip';
      body.appendChild(zip);
      var markdown = paperButton(t('paper.markdown'), function () {
        withBatchMarkdown(base, markdown, function (data) {
          var url = URL.createObjectURL(new Blob([data.markdown], { type: 'text/markdown;charset=utf-8' }));
          var a = el('a'); a.href = url; a.download = batch.batchId + '.md'; a.click();
          setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
        });
      });
      body.appendChild(markdown);
    } else {
      var pending = el('button', '', t('paper.zipPending')); pending.disabled = true;
      body.appendChild(pending);
    }
    var copy = paperButton(t('paper.copySummary'), function () {
      withBatchMarkdown(base, copy, function (data) { copyText(data.markdown, copy); });
    });
    copy.dataset.resetKey = 'paper.copySummary';
    body.appendChild(copy);
    if (finished && batch.passed < batch.total) {
      var rerun = paperButton(t('paper.rerunFailed'), async function () {
        if (rerun.disabled) return;
        rerun.disabled = true;
        try {
          var data = await api(base + '/rerun-failed', paperJson({}));
          if (data.rerunCount) location.hash = batchHash(data.newBatchId);
        } catch (err) { deskNotice(localizeError(err), true); }
        finally { rerun.disabled = false; }
      });
      body.appendChild(rerun);
    }
    panel.appendChild(body);
  }
  async function withBatchMarkdown(base, button, fn) {
    if (button.disabled) return;
    button.disabled = true;
    try { fn(await api(base + '/report')); }
    catch (err) { deskNotice(localizeError(err), true); }
    finally { button.disabled = false; }
  }
  byId('desk-change').onclick = function () { choosePaperProject(true); };
`;
