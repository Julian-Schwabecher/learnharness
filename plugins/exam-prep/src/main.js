// Exam prep, page side: the Exams page (exams, study plan, readiness, mock exams), the timed exam runner with autosave and the
// solved-paper upload, and the results with the debrief. The interface follows lukemxlr/learnharness (AGPL-3.0-only): an
// exam with a scope contract and a topic roadmap, readiness on six dimensions instead of one percentage, hints locked and the
// rubric hidden during the exam, grading criterion by criterion, and results that the learner applies to readiness on purpose.
const el = (tag, props = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'className') n.className = v;
    else if (k === 'text') n.textContent = v;
    else if (k === 'value') n.value = v;
    else if (k.startsWith('on') && typeof v === 'function') n.addEventListener(k.slice(2).toLowerCase(), v);
    else if (v !== undefined && v !== null && v !== false) n.setAttribute(k, v === true ? '' : String(v));
  }
  n.append(...kids.flat().filter((k) => k !== null && k !== undefined && k !== false));
  return n;
};

const STATUS = {
  untested: ['Not started', 'ep-s-none'],
  watchpoint: ['Needs practice', 'ep-s-bad'],
  with_hints: ['With hints', 'ep-s-warn'],
  provisional_independent: ['Getting there', 'ep-s-mid'],
  consolidated: ['Confident', 'ep-s-good'],
};
const DUE = { blind_retest_due: 'Check without hints', refresh_due: 'Refresh due' };
const GRADE_STATUS = { full: 'Full', partial: 'Partial', missing: 'Missing', alternative_accepted: 'Other method accepted' };
const CLASS_LABEL = { text: 'Printed or typed', scanned_image: 'Photo or scan', annotated_handwriting: 'Handwriting', empty: 'Looks blank', unreadable: 'Unreadable' };
const ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 4h6a1 1 0 0 1 1 1v1H8V5a1 1 0 0 1 1-1z"/><path d="M8 6H6a1 1 0 0 0-1 1v13a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V7a1 1 0 0 0-1-1h-2"/><path d="m9 14 2 2 4-4"/></svg>';

const fmtDate = (iso) => (iso ? new Date(`${iso}T12:00:00`).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }) : '');
const countdown = (days) => (days === null || days === undefined ? '' : days < 0 ? `${-days} day${days === -1 ? '' : 's'} ago` : days === 0 ? 'today' : days === 1 ? 'tomorrow' : `in ${days} days`);
const pct = (r) => `${Math.round((r ?? 0) * 100)}%`;
const mmss = (s) => `${Math.floor(Math.abs(s) / 60)}:${String(Math.abs(s) % 60).padStart(2, '0')}`;
const pts = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(1));

export function activate(ctx) {
  ctx.registerAction({ id: 'open-exams', name: 'Exams', icon: ICON, run: () => ctx.app.openView('exams') });
  ctx.placeAction({ id: 'exams-sidebar', actionId: 'open-exams', location: 'sidebar' });

  /**
   * A new session that opens with `text` as its first message. Uses the host's startSession when it exists; otherwise the
   * same two steps the home page takes (create the chat, leave the opening text where the chat page picks it up).
   */
  async function startSession(text, kind) {
    if (typeof ctx.app.startSession === 'function') return ctx.app.startSession({ text, ...(kind === 'practice' ? { kind: 'practice' } : {}) });
    const title = text.replace(/\s+/g, ' ').slice(0, 80);
    const res = await fetch('/api/chats', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(kind === 'practice' ? { title, kind: 'practice' } : { title }) });
    if (!res.ok) throw new Error(`Couldn't create the session (${res.status}).`);
    const { id } = await res.json();
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(id)) throw new Error("Couldn't create the session.");
    sessionStorage.setItem(`lh.openingPrompt.${id}`, JSON.stringify({ text, attempted: false }));
    ctx.app.openSession(id);
    return undefined;
  }

  ctx.registerView({
    id: 'exams',
    name: 'Exams',
    mount(container, signal) {
      const root = el('div', { className: 'ep-root' });
      container.append(root);
      let screenAbort = new AbortController();
      let sig = screenAbort.signal;
      let timers = [];
      let cleanupScreen = () => {};
      const status = el('div', { className: 'ep-status', role: 'status', 'aria-live': 'polite' });
      const body = el('div', { className: 'ep-body' });
      root.append(status, body);

      const toast = (msg, bad = false) => {
        status.textContent = msg;
        status.className = `ep-status${bad ? ' ep-bad' : ''}`;
        setTimeout(() => { if (status.textContent === msg) status.textContent = ''; }, 7000);
      };
      const fail = (err) => toast(String(err?.message ?? err), true);
      const call = (op, input) => ctx.call(op, input);

      // ── small widgets ───────────────────────────────────────────────────────────────────────────────────────
      const button = (parent, label, onClick, variant, extra = {}) => {
        const box = el('span', { className: 'ep-btn' });
        parent.append(box);
        let busy = false;
        const h = ctx.ui.mountButton(box, { label, ...(variant ? { variant } : {}), ...extra, onClick: async () => {
          if (busy) return;
          busy = true;
          try { await onClick(); } catch (err) { fail(err); } finally { busy = false; }
        } }, { signal: sig });
        box.handle = h;
        return box;
      };
      const md = (parent, text) => {
        const box = el('div', { className: 'ep-md' });
        parent.append(box);
        const h = ctx.ui.mountMarkdown(box, { text: String(text ?? '') }, { signal: sig });
        box.handle = h;
        return box;
      };
      const badge = (text, cls = '') => el('span', { className: `ep-badge ${cls}`, text });
      const statusPill = (s) => badge(STATUS[s]?.[0] ?? s, STATUS[s]?.[1] ?? '');
      const field = (label, input, hint) => el('label', { className: 'ep-field' }, el('span', { className: 'ep-label', text: label }), input, hint ? el('span', { className: 'ep-muted', text: hint }) : null);
      const card = (title, ...kids) => el('section', { className: 'ep-card' }, title ? el('h3', { text: title }) : null, ...kids);

      function poll(fn, ms = 2500) {
        const t = setInterval(() => { if (!document.hidden) fn().catch(() => {}); }, ms);
        timers.push(t);
      }
      signal.addEventListener('abort', () => screenAbort.abort(), { once: true });
      function show(render) {
        screenAbort.abort();
        for (const t of timers) clearInterval(t);
        timers = [];
        cleanupScreen();
        cleanupScreen = () => {};
        screenAbort = new AbortController();
        sig = screenAbort.signal;
        body.replaceChildren();
        status.textContent = '';
        return Promise.resolve(render()).catch(fail);
      }
      const remember = (s) => { try { sessionStorage.setItem('exam-prep.screen', JSON.stringify(s)); } catch { /* private mode */ } };
      const recall = () => { try { return JSON.parse(sessionStorage.getItem('exam-prep.screen') ?? 'null'); } catch { return null; } };

      const go = {
        home: () => { remember({ name: 'home' }); return show(home); },
        exam: (id, tab = 'plan') => { remember({ name: 'exam', id, tab }); return show(() => examScreen(id, tab)); },
        run: (id) => { remember({ name: 'run', id }); return show(() => runScreen(id)); },
        results: (id) => { remember({ name: 'results', id }); return show(() => resultsScreen(id)); },
      };

      // ── home ────────────────────────────────────────────────────────────────────────────────────────────────
      async function home() {
        body.append(el('p', { className: 'ep-muted', text: 'Loading…' }));
        const state = await call('state');
        if (signal.aborted) return;
        body.replaceChildren();
        const head = el('div', { className: 'ep-head' });
        const actions = el('div', { className: 'ep-actions' });
        head.append(actions);
        button(actions, 'New exam', () => formToggle(true));
        body.append(head);

        for (const s of state.openSims) {
          const note = el('div', { className: 'ep-banner' }, el('strong', { text: s.status === 'draft' ? 'A mock exam is ready: ' : 'A mock exam is in progress: ' }), `${s.title} `);
          button(note, s.status === 'draft' ? 'Open' : 'Resume', () => go.run(s.id), 'primary');
          body.append(note);
        }

        const formCard = el('section', { className: 'ep-card ep-form', hidden: true });
        const formToggle = (open) => { formCard.hidden = !open; if (open) formCard.querySelector('input')?.focus(); };
        body.append(newExamForm(state, formCard, formToggle));

        if (!state.exams.length) {
          body.append(card(null, el('p', { text: 'No exams yet.' }), el('p', { className: 'ep-muted', text: 'Add an exam with its date and what it covers. You get a study plan, a readiness picture, and timed mock exams that are graded against a hidden rubric.' })));
          formToggle(true);
        }
        const grid = el('div', { className: 'ep-grid' });
        body.append(grid);
        for (const e of state.exams) grid.append(examCard(e));
        if (state.providers.length) body.append(el('p', { className: 'ep-muted', text: `Using: ${state.providers.map((p) => p.label).join(', ')}.` }));
        if (!state.pdf) body.append(el('p', { className: 'ep-muted', text: 'PDF page rendering (poppler) is not installed here: attach photos of your pages instead of a PDF.' }));
      }

      function examCard(e) {
        const d = e.readiness.dimensions;
        const c = el('section', { className: 'ep-card ep-exam-card' });
        const title = el('button', { className: 'ep-link ep-title', onClick: () => go.exam(e.id) }, e.title);
        c.append(el('div', { className: 'ep-row' }, title, e.course ? badge(e.course) : null));
        c.append(el('div', { className: 'ep-muted', text: e.examDate ? `${fmtDate(e.examDate)} · ${countdown(e.readiness.daysRemaining)}` : e.kind === 'exam' ? 'No date yet' : 'Self-paced goal' }));
        if (!e.nodes.length) {
          c.append(el('p', { text: e.job && !e.job.error ? 'Building the study plan…' : 'No study plan yet.' }));
        } else {
          c.append(el('div', { className: 'ep-meter', role: 'img', 'aria-label': `${d.scopeCoverage.tested} of ${d.scopeCoverage.total} topics checked` }, ...['consolidated', 'provisional', 'withHints', 'watchpoint', 'untested'].map((k) => el('span', { className: `ep-seg ep-seg-${k}`, style: `flex:${d.independentMastery[k]}`, title: `${k}: ${d.independentMastery[k]}` }))));
          c.append(el('div', { className: 'ep-muted', text: `${d.scopeCoverage.tested}/${d.scopeCoverage.total} topics checked · evidence ${d.evidenceConfidence.level}${d.examSimulationProof.latestScoreRatio !== null ? ` · last mock ${pct(d.examSimulationProof.latestScoreRatio)}` : ''}` }));
          c.append(el('div', { className: 'ep-next', text: e.readiness.nextRecommendedReason }));
        }
        const row = el('div', { className: 'ep-actions' });
        c.append(row);
        button(row, 'Open', () => go.exam(e.id), 'primary');
        button(row, 'Mock exam', () => go.exam(e.id, 'mocks'), 'outline');
        return c;
      }

      function newExamForm(state, formCard, formToggle) {
        const title = el('input', { type: 'text', placeholder: 'e.g. ESC194 midterm', maxlength: 160 });
        const course = el('input', { type: 'text', placeholder: 'Course code (optional)', maxlength: 24, list: 'ep-courses' });
        const courses = el('datalist', { id: 'ep-courses' });
        const date = el('input', { type: 'date' });
        const dateHint = el('div', { className: 'ep-chips', 'aria-label': 'Dates found on the course site' });
        const scope = el('textarea', { rows: 4, placeholder: 'What does it cover? Chapters, topics, what is excluded, what you may bring. Paste a syllabus if you have one.' });
        const materials = [];
        const matList = el('div', { className: 'ep-muted' });
        const file = el('input', { type: 'file', multiple: true, accept: '.pdf,.txt,.md,.markdown,.csv,.tex,text/plain,application/pdf' });
        const kind = el('select', {}, el('option', { value: 'exam', text: 'An exam or test' }), el('option', { value: 'learning_goal', text: 'A learning goal (no date)' }));
        file.addEventListener('change', async () => {
          for (const f of file.files) {
            try {
              const r = await ctx.documents.toMarkdown(f);
              materials.push({ name: r.name, text: r.markdown });
              if (r.notices?.length) toast(`${r.name}: ${r.notices[0]}`);
            } catch (err) { fail(err); }
          }
          file.value = '';
          matList.textContent = materials.length ? `Added: ${materials.map((m) => m.name).join(', ')}` : '';
        });
        if (state.providers.length) call('courses').then((r) => courses.replaceChildren(...r.courses.map((c) => el('option', { value: c.code, label: c.name })))).catch(() => {});
        course.addEventListener('change', async () => {
          dateHint.replaceChildren();
          if (!course.value.trim() || !state.providers.length) return;
          try {
            const info = await call('course-info', { course: course.value });
            if (!title.value && info.name) { title.dataset.suggest = `${info.code} ${info.name} exam`; title.placeholder = title.dataset.suggest; }
            for (const dd of info.dates) dateHint.append(el('button', { type: 'button', className: 'ep-chip', onClick: () => { date.value = dd.date; if (!title.value) title.value = `${info.code} ${dd.title}`; } }, `${dd.title}, ${fmtDate(dd.date)}`));
            if (info.problems) dateHint.append(el('span', { className: 'ep-muted', text: `Past papers and exercises found for ${info.code}.` }));
          } catch { /* the course site may be unreachable */ }
        });
        const actions = el('div', { className: 'ep-actions' });
        const create = async (build) => {
          if (!title.value.trim() && title.dataset.suggest) title.value = title.dataset.suggest;
          if (!title.value.trim()) throw new Error('Give the exam a title.');
          const v = await call('create-exam', { title: title.value.trim(), course: course.value.trim(), examDate: kind.value === 'exam' ? date.value : '', kind: kind.value, scopeText: scope.value, materials });
          if (build) await call('build-plan', { id: v.exam.id }).catch((err) => toast(`The exam was created, but the plan did not start: ${err.message}`, true));
          go.exam(v.exam.id);
        };
        formCard.append(
          el('h3', { text: 'New exam' }),
          el('div', { className: 'ep-two' }, field('Title', title), field('Course', course)),
          courses,
          el('div', { className: 'ep-two' }, field('Type', kind), field('Date', date)),
          dateHint,
          field('What it covers', scope),
          field('Material (notes, a syllabus, a past paper)', file, 'PDF or text. Used for the study plan and the mock exams.'),
          matList,
          actions,
        );
        button(actions, 'Create and build the study plan', () => create(true), 'primary');
        button(actions, 'Create', () => create(false), 'outline');
        button(actions, 'Cancel', () => formToggle(false), 'ghost');
        return formCard;
      }

      // ── one exam ────────────────────────────────────────────────────────────────────────────────────────────
      async function examScreen(id, tab) {
        let data = await call('get-exam', { id });
        if (signal.aborted) return;
        const head = el('div', { className: 'ep-head' });
        const tabs = el('div', { className: 'ep-tabs', role: 'tablist' });
        const panel = el('div', { className: 'ep-panel' });
        body.append(head, tabs, panel);
        const rerender = () => { renderHead(); renderTabs(); renderPanel(); };
        const refresh = async () => { data = await call('get-exam', { id }); if (!signal.aborted) rerender(); };
        const renderHead = () => {
          const e = data.exam;
          head.replaceChildren(
            el('button', { className: 'ep-link', onClick: () => go.home() }, '← All exams'),
            el('h2', { text: e.title }),
            el('div', { className: 'ep-muted', text: [e.course, e.examDate ? `${fmtDate(e.examDate)} (${countdown(data.readiness.daysRemaining)})` : 'no date'].filter(Boolean).join(' · ') }),
          );
          const actions = el('div', { className: 'ep-actions' });
          head.append(actions);
          button(actions, 'Details', () => editDialog(data.exam, refresh), 'outline');
        };
        const renderTabs = () => {
          tabs.replaceChildren(...[['plan', 'Study plan'], ['readiness', 'Readiness'], ['mocks', `Mock exams (${data.sims.length})`]].map(([k, label]) => el('button', { className: `ep-tab${k === tab ? ' ep-on' : ''}`, role: 'tab', 'aria-selected': String(k === tab), onClick: () => { tab = k; remember({ name: 'exam', id, tab }); rerender(); } }, label)));
        };
        const renderPanel = () => {
          panel.replaceChildren();
          if (tab === 'plan') planPanel(panel, data, refresh);
          else if (tab === 'readiness') readinessPanel(panel, data, refresh);
          else mocksPanel(panel, data, refresh);
        };
        rerender();
        const anyJob = () => data.job || data.sims.some((s) => s.job && !s.job.error);
        poll(async () => { if (anyJob() || !data.exam.nodes.length) { const next = await call('get-exam', { id }); const changed = JSON.stringify([next.job, next.sims.map((s) => [s.id, s.status, s.job])]) !== JSON.stringify([data.job, data.sims.map((s) => [s.id, s.status, s.job])]); data = next; if (changed && !signal.aborted && !panel.querySelector('textarea:focus, input:focus')) rerender(); } });
      }

      function editDialog(exam, done) {
        const content = el('div', { className: 'ep-dialog', 'data-plugin-initial-focus': '' });
        const title = el('input', { type: 'text', value: exam.title, maxlength: 160 });
        const course = el('input', { type: 'text', value: exam.course ?? '', maxlength: 24 });
        const date = el('input', { type: 'date', value: exam.examDate ?? '' });
        let dlg;
        const actions = el('div', { className: 'ep-actions' });
        content.append(el('h3', { text: 'Exam details' }), field('Title', title), el('div', { className: 'ep-two' }, field('Course', course), field('Date', date)), actions);
        const bsig = sig;
        const mk = (label, fn, v) => { const box = el('span', { className: 'ep-btn' }); actions.append(box); ctx.ui.mountButton(box, { label, ...(v ? { variant: v } : {}), onClick: async () => { try { await fn(); } catch (err) { fail(err); } } }, { signal: bsig }); };
        mk('Save', async () => { await call('update-exam', { id: exam.id, patch: { title: title.value, course: course.value, examDate: date.value } }); dlg.dispose(); await done(); }, 'primary');
        mk(exam.status === 'archived' ? 'Unarchive' : 'Archive', async () => { await call('update-exam', { id: exam.id, patch: { status: exam.status === 'archived' ? 'active' : 'archived' } }); dlg.dispose(); go.home(); }, 'outline');
        mk('Delete exam and its papers', async () => { if (!confirm(`Delete "${exam.title}", its mock exams and its readiness evidence? This cannot be undone.`)) return; await call('delete-exam', { id: exam.id }); dlg.dispose(); go.home(); }, 'outline');
        dlg = ctx.ui.openDialog({ title: 'Exam details', content }, { signal: sig });
      }

      // study plan
      function planPanel(panel, data, refresh) {
        const e = data.exam;
        const building = data.job && !data.job.error;
        const top = card('Study plan');
        panel.append(top);
        if (building) top.append(el('p', { className: 'ep-working', text: `Building the study plan${data.job.activity ? `: ${data.job.activity}` : '…'} This takes a minute or two.` }));
        if (data.job?.error) { top.append(el('p', { className: 'ep-bad', text: `The plan could not be built: ${data.job.error}` })); button(top, 'Dismiss', async () => { await call('dismiss-job', { id: e.id }); await refresh(); }, 'outline'); }
        const scope = el('textarea', { rows: 4, value: e.scopeText ?? '', placeholder: 'What does the exam cover? Chapters, topics, exclusions, permitted aids.', 'aria-label': 'What the exam covers' });
        top.append(field('What the exam covers', scope));
        const row = el('div', { className: 'ep-actions' });
        top.append(row);
        button(row, e.nodes.length ? 'Rebuild the study plan' : 'Build the study plan', async () => { await call('build-plan', { id: e.id, scopeText: scope.value }); await refresh(); }, 'primary', { disabled: Boolean(building) });
        if (e.nodes.length) top.append(el('p', { className: 'ep-muted', text: 'Rebuilding replaces the topics below (the evidence you already applied stays with the exam).' }));

        const mats = card('Material');
        panel.append(mats);
        const list = el('ul', { className: 'ep-list' });
        for (const m of e.materials) {
          const li = el('li', {}, el('span', { text: `${m.name} · ${Math.round(m.chars / 1000)}k characters ` }));
          button(li, 'Remove', async () => { await call('remove-material', { examId: e.id, materialId: m.id }); await refresh(); }, 'ghost');
          list.append(li);
        }
        mats.append(e.materials.length ? list : el('p', { className: 'ep-muted', text: 'No material added. Notes, a syllabus or a past paper make the plan and the mock exams better.' }));
        const file = el('input', { type: 'file', multiple: true, accept: '.pdf,.txt,.md,.markdown,.csv,.tex,text/plain,application/pdf', 'aria-label': 'Add material' });
        file.addEventListener('change', async () => {
          for (const f of file.files) {
            try {
              const r = await ctx.documents.toMarkdown(f);
              await call('add-material', { examId: e.id, name: r.name, text: r.markdown });
              if (r.notices?.length) toast(`${r.name}: ${r.notices[0]}`);
            } catch (err) { fail(err); }
          }
          file.value = '';
          await refresh();
        });
        mats.append(field('Add material', file));

        if (!e.nodes.length) return;
        const sc = e.scopeContract;
        const contract = card('Scope contract');
        panel.append(contract);
        const listField = (label, key, value) => { const ta = el('textarea', { rows: 3, value: value.join('\n'), 'aria-label': label }); ta.dataset.key = key; return { node: field(label, ta, 'One per line'), ta }; };
        const incl = listField('Included topics', 'includedTopics', sc.includedTopics);
        const excl = listField('Excluded topics', 'excludedTopics', sc.excludedTopics);
        const aids = listField('Permitted aids', 'permittedAids', sc.permittedAids);
        const summary = el('textarea', { rows: 2, value: sc.summary ?? '', 'aria-label': 'Summary' });
        contract.append(field('Summary', summary), el('div', { className: 'ep-three' }, incl.node, excl.node, aids.node));
        const lines = (ta) => ta.value.split('\n').map((s) => s.trim()).filter(Boolean);
        const crow = el('div', { className: 'ep-actions' });
        contract.append(crow);
        button(crow, 'Save the scope', async () => { await call('update-exam', { id: e.id, patch: { scopeContract: { summary: summary.value, includedTopics: lines(incl.ta), excludedTopics: lines(excl.ta), permittedAids: lines(aids.ta), examFormat: sc.examFormat } } }); toast('Scope saved. New mock exams respect it.'); await refresh(); }, 'outline');
        if (sc.examFormat) contract.append(el('p', { className: 'ep-muted', text: `Format: ${sc.examFormat}` }));

        const stateById = new Map(data.readiness.topics.map((t) => [t.nodeId, t]));
        const roadmap = card('Topics');
        panel.append(roadmap);
        for (const m of [...e.modules].sort((a, b) => a.order - b.order)) {
          const nodes = e.nodes.filter((n) => n.moduleId === m.id);
          if (!nodes.length) continue;
          roadmap.append(el('h4', { text: m.title }));
          const ul = el('ul', { className: 'ep-topics' });
          for (const n of nodes) ul.append(topicRow(n, stateById.get(n.id), e, refresh));
          roadmap.append(ul);
        }
        const add = el('div', { className: 'ep-actions' });
        const addInput = el('input', { type: 'text', placeholder: 'Add a topic', maxlength: 160, 'aria-label': 'Add a topic' });
        add.append(addInput);
        button(add, 'Add', async () => { if (!addInput.value.trim()) return; await call('update-exam', { id: e.id, patch: { nodes: [...e.nodes, { title: addInput.value.trim(), moduleId: e.modules[0]?.id }] } }); await refresh(); }, 'outline');
        roadmap.append(add);
      }

      function topicRow(n, st, exam, refresh) {
        const li = el('li', { className: 'ep-topic' });
        const head = el('div', { className: 'ep-row' }, el('strong', { text: n.title }), n.optional ? badge('optional') : null, n.integrativeCheckpoint ? badge('capstone') : null, st ? statusPill(st.status) : null, st && DUE[st.dueState] ? badge(DUE[st.dueState], 'ep-s-warn') : null);
        li.append(head);
        if (n.description) li.append(el('div', { className: 'ep-muted', text: n.description }));
        if (st?.explanation && st.status !== 'untested') li.append(el('div', { className: 'ep-muted', text: st.explanation }));
        if (n.libraryTopics?.length) li.append(el('div', { className: 'ep-muted', text: `Course topics: ${n.libraryTopics.join(', ')}` }));
        const row = el('div', { className: 'ep-actions' });
        li.append(row);
        const ctxLine = `(${exam.title}${exam.course ? `, course ${exam.course}` : ''}.)`;
        button(row, 'Learn', () => startSession(`Teach me "${n.title}" for my exam. ${n.description || ''} ${ctxLine} Call exam_status first and use my course material if you have it.`), 'outline');
        button(row, 'Practise', () => startSession(`Give me practice problems on "${n.title}" for my exam, one at a time, without hints first. ${ctxLine} Use real past problems of my course if you have a library of them.`, 'practice'), 'outline');
        button(row, n.optional ? 'Make core' : 'Make optional', async () => { await call('update-exam', { id: exam.id, patch: { nodes: exam.nodes.map((x) => (x.id === n.id ? { ...x, optional: !x.optional } : x)) } }); await refresh(); }, 'ghost');
        button(row, 'Remove', async () => { await call('update-exam', { id: exam.id, patch: { nodes: exam.nodes.filter((x) => x.id !== n.id) } }); await refresh(); }, 'ghost');
        return li;
      }

      // readiness
      function readinessPanel(panel, data, refresh) {
        const r = data.readiness;
        const d = r.dimensions;
        if (!data.exam.nodes.length) { panel.append(card('Readiness', el('p', { text: 'Build the study plan first: readiness is measured per topic.' }))); return; }
        const next = card('What to do next');
        next.append(el('p', { className: 'ep-next', text: r.nextRecommendedReason }));
        const nextNode = data.exam.nodes.find((n) => n.id === r.nextRecommendedNodeId);
        const row = el('div', { className: 'ep-actions' });
        next.append(row);
        if (nextNode) {
          const ctxLine = `(${data.exam.title}${data.exam.course ? `, course ${data.exam.course}` : ''}.)`;
          if (r.nextRecommendedMode === 'teach') button(row, `Learn "${nextNode.title}"`, () => startSession(`Teach me "${nextNode.title}" for my exam. ${nextNode.description || ''} ${ctxLine}`), 'primary');
          else button(row, `Check "${nextNode.title}" without hints`, () => startSession(`Check whether I can solve "${nextNode.title}" on my own: one fresh problem, no hints first. ${ctxLine} Use a real past problem of my course if you have a library.`, 'practice'), 'primary');
        }
        button(row, 'Take a mock exam', () => { go.exam(data.exam.id, 'mocks'); }, 'outline');
        panel.append(next);

        const dims = el('div', { className: 'ep-grid' });
        const dim = (title, big, small, extra) => dims.append(card(title, el('div', { className: 'ep-big', text: big }), el('div', { className: 'ep-muted', text: small }), extra ?? null));
        dim('Scope coverage', `${d.scopeCoverage.tested} / ${d.scopeCoverage.total}`, d.scopeCoverage.untestedTitles.length ? `Not started: ${d.scopeCoverage.untestedTitles.join(', ')}` : 'Every core topic has been checked.');
        dim('Independent mastery', `${d.independentMastery.consolidated} confident`, `${d.independentMastery.provisional} getting there · ${d.independentMastery.withHints} with hints · ${d.independentMastery.watchpoint} need practice · ${d.independentMastery.untested} not started`);
        dim('Weak spots', String(d.activeWatchpoints.count), d.activeWatchpoints.criticalTitles.length ? d.activeWatchpoints.criticalTitles.join(' · ') : 'None open.');
        dim('Retention', `${d.retentionHealth.upToDate} up to date`, `${d.retentionHealth.dueBlindRetests} to check without hints · ${d.retentionHealth.dueRefreshChecks} due for a refresh`);
        dim('Mock exams', d.examSimulationProof.latestScoreRatio === null ? 'none yet' : pct(d.examSimulationProof.latestScoreRatio), d.examSimulationProof.completedCount ? `${d.examSimulationProof.completedCount} graded${d.examSimulationProof.latestNeedsReviewCount ? ` · ${d.examSimulationProof.latestNeedsReviewCount} task(s) still to check` : ''}` : 'Take one under exam conditions to see where you stand.');
        dim('Evidence', d.evidenceConfidence.level, d.evidenceConfidence.reason);
        panel.append(dims);
        panel.append(el('p', { className: 'ep-muted', text: 'There is deliberately no single score: it would hide how little has been checked.' }));

        const topics = card('Topics');
        const ul = el('ul', { className: 'ep-topics' });
        for (const n of data.exam.nodes) ul.append(topicRow(n, r.topics.find((t) => t.nodeId === n.id), data.exam, refresh));
        topics.append(ul);
        panel.append(topics);
      }

      // mock exams
      function mocksPanel(panel, data, refresh) {
        const e = data.exam;
        const create = card('New mock exam');
        panel.append(create);
        const dur = el('input', { type: 'number', min: 10, max: 360, step: 5, value: String(e.scopeContract.durationMinutes || 60), 'aria-label': 'Minutes' });
        const untimed = el('input', { type: 'checkbox', id: 'ep-untimed' });
        const count = el('input', { type: 'number', min: 1, max: 12, value: '4', 'aria-label': 'Tasks' });
        const focus = el('select', { multiple: true, size: Math.min(6, Math.max(2, e.nodes.length)), 'aria-label': 'Focus topics' }, ...e.nodes.filter((n) => !n.optional).map((n) => el('option', { value: n.id, text: n.title })));
        const notes = el('textarea', { rows: 2, placeholder: 'Anything to focus on or avoid (optional)', 'aria-label': 'Instructions' });
        const lib = el('input', { type: 'checkbox', id: 'ep-lib', checked: true });
        const hasProvider = e.course && data.libraryAvailable !== false;
        create.append(el('div', { className: 'ep-three' }, field('Minutes', dur), field('Tasks', count), el('label', { className: 'ep-field' }, el('span', { className: 'ep-label', text: 'Timing' }), el('span', {}, untimed, ' untimed'))));
        if (e.nodes.length) create.append(field('Focus topics (none selected: weakest first)', focus));
        create.append(field('Instructions', notes));
        if (hasProvider) create.append(el('label', { className: 'ep-check' }, lib, ' Build it from real past papers and exercises of the course when available'));
        create.append(el('p', { className: 'ep-muted', text: 'Closed book, AI hints locked, no rubric shown. The paper is yours to take on screen or on paper (print it, solve it in GoodNotes, upload the PDF).' }));
        const row = el('div', { className: 'ep-actions' });
        create.append(row);
        const make = async (templateOnly) => {
          const r = await call('create-sim', { examId: e.id, durationMinutes: untimed.checked ? null : Number(dur.value), taskCount: Number(count.value) || undefined, focusNodeIds: [...focus.selectedOptions].map((o) => o.value), sourcePrompt: notes.value, useLibrary: lib.checked, templateOnly });
          toast(templateOnly ? 'Template paper ready.' : 'Writing the paper. This takes a minute or two.');
          await refresh();
          return r;
        };
        button(row, 'Write a mock exam', () => make(false), 'primary');
        button(row, 'Quick template (no model)', () => make(true), 'ghost');

        const list = card(`Papers (${data.sims.length})`);
        panel.append(list);
        if (!data.sims.length) list.append(el('p', { className: 'ep-muted', text: 'None yet.' }));
        for (const s of data.sims) {
          const li = el('div', { className: 'ep-sim' });
          const label = s.job && !s.job.error ? (s.job.kind === 'generate' ? 'Writing…' : s.job.kind === 'grade' ? 'Grading…' : 'Re-checking…') : s.job?.error ? 'Failed' : s.status === 'graded' ? `Graded ${pct(s.scoreRatio)}${s.needsReviewCount ? ` · ${s.needsReviewCount} to check` : ''}` : s.status === 'in_progress' ? 'In progress' : s.taskCount ? 'Ready' : 'Empty';
          li.append(el('div', { className: 'ep-row' }, el('strong', { text: s.title }), badge(label, s.job?.error ? 'ep-s-bad' : s.status === 'graded' ? 'ep-s-good' : s.status === 'in_progress' ? 'ep-s-mid' : ''), s.applied ? badge('applied to readiness') : null));
          li.append(el('div', { className: 'ep-muted', text: `${s.taskCount} tasks · ${pts(s.totalPoints)} points · ${s.durationMinutes ? `${s.durationMinutes} min` : 'untimed'} · ${new Date(s.createdAt).toLocaleString()}` }));
          if (s.job?.error) li.append(el('p', { className: 'ep-bad', text: s.job.error }));
          const a = el('div', { className: 'ep-actions' });
          li.append(a);
          if (s.status === 'graded') button(a, 'Results', () => go.results(s.id), 'primary');
          else if (s.job && !s.job.error) li.append(el('span', { className: 'ep-working', text: s.job.activity || 'Working…' }));
          else if (s.taskCount && !s.job) button(a, s.status === 'in_progress' ? 'Resume' : 'Start', () => go.run(s.id), 'primary');
          else if (s.job?.error && s.status === 'in_progress') button(a, 'Open (retry grading)', () => go.run(s.id), 'primary');
          if (!(s.job && !s.job.error)) button(a, 'Delete', async () => { if (!confirm(`Delete "${s.title}"${s.applied ? ' and the readiness evidence it produced' : ''}?`)) return; await call('delete-sim', { id: s.id }); await refresh(); }, 'ghost');
          list.append(li);
        }
      }

      // ── the exam runner ─────────────────────────────────────────────────────────────────────────────────────
      async function runScreen(simId) {
        let { sim, exam } = await call('get-sim', { id: simId });
        if (signal.aborted) return;
        if (sim.status === 'graded') return go.results(simId);
        if (sim.job && !sim.job.error && sim.job.kind === 'generate') {
          body.append(card(sim.title, el('p', { className: 'ep-working', text: 'Writing the paper…' })));
          poll(async () => { const r = await call('get-sim', { id: simId }); if (!r.sim.job) go.run(simId); else if (r.sim.job.error) { go.run(simId); } });
          return;
        }
        if (sim.job?.error && sim.job.kind === 'generate') {
          const c = card(sim.title, el('p', { className: 'ep-bad', text: `The paper could not be written: ${sim.job.error}` }));
          button(c, 'Back', () => (exam ? go.exam(exam.id, 'mocks') : go.home()), 'outline');
          body.append(c);
          return;
        }
        const back = () => (exam ? go.exam(exam.id, 'mocks') : go.home());
        if (sim.status === 'draft') {
          const c = card(sim.title);
          c.append(el('p', { text: `${sim.tasks.length} tasks · ${pts(sim.tasks.reduce((a, t) => a + t.maxPoints, 0))} points · ${sim.durationMinutes ? `${sim.durationMinutes} minutes` : 'untimed'}.` }));
          c.append(el('p', { text: sim.instructions }));
          if (sim.permittedAids.length) c.append(el('p', { className: 'ep-muted', text: `Permitted: ${sim.permittedAids.join(', ')}` }));
          c.append(el('p', { className: 'ep-muted', text: 'Once you start, the clock runs while this page is open. AI hints are locked and nothing about the rubric is shown. You can leave and resume; your answers are saved as you type.' }));
          const row = el('div', { className: 'ep-actions' });
          c.append(row);
          button(row, 'Start the exam', async () => { await call('start-sim', { id: simId }); go.run(simId); }, 'primary');
          button(row, 'Print the paper', () => printPaper(sim), 'outline');
          button(row, 'Back', back, 'ghost');
          body.append(c);
          return;
        }

        // in progress (or grading)
        const local = loadLocal(simId);
        const answers = {};
        for (const t of sim.tasks) answers[t.id] = { ...sim.answers[t.id] };
        for (const [tid, a] of Object.entries(local.answers ?? {})) if (answers[tid] && Date.parse(a.updatedAt) > Date.parse(answers[tid].updatedAt)) answers[tid] = { ...answers[tid], ...a };
        let elapsed = Math.max(sim.elapsedSeconds || 0, local.elapsed || 0);
        const duration = sim.durationMinutes ? sim.durationMinutes * 60 : null;
        let timerVisible = (await call('get-settings')).timerVisible !== false;
        let current = Number(sessionStorage.getItem(`exam-prep.task.${simId}`)) || 0;
        let dirty = new Set(Object.keys(local.answers ?? {}));
        let saving = false;
        let submitted = Boolean(sim.submittedAt);
        let paperOpen = false;

        const header = el('div', { className: 'ep-run-head' });
        const nav = el('div', { className: 'ep-tasknav', role: 'tablist', 'aria-label': 'Tasks' });
        const taskBox = el('div', { className: 'ep-task' });
        const paperBox = el('section', { className: 'ep-card ep-paper', hidden: true });
        const banner = el('div', { className: 'ep-banner', hidden: true, role: 'status' });
        body.append(header, banner, nav, taskBox, paperBox);

        const timerEl = el('span', { className: 'ep-timer', 'aria-live': 'off' });
        const saveEl = el('span', { className: 'ep-muted', text: 'Saved' });
        const paintTimer = () => {
          if (!duration) timerEl.textContent = timerVisible ? `${mmss(elapsed)} elapsed` : '';
          else { const left = duration - elapsed; timerEl.textContent = timerVisible ? (left >= 0 ? `${mmss(left)} left` : `Time is up (+${mmss(-left)})`) : ''; if (left < 0) { banner.hidden = false; banner.textContent = 'The time is up. You can still finish and submit; note what you completed after the limit.'; } }
        };
        const paintHeader = () => {
          header.replaceChildren(el('strong', { text: sim.title }), badge('AI hints locked', 'ep-s-mid'), timerEl, saveEl);
          button(header, timerVisible ? 'Hide timer' : 'Show timer', () => { timerVisible = !timerVisible; paintTimer(); paintHeader(); }, 'ghost');
          button(header, 'Print paper', () => printPaper(sim), 'ghost');
          button(header, 'Solved paper', () => { paperOpen = !paperOpen; paperBox.hidden = !paperOpen; if (paperOpen) paintPaper(); }, 'outline');
          button(header, 'Submit', submit, 'primary', { disabled: submitted });
        };
        const tick = setInterval(() => {
          if (document.hidden || submitted) return;
          elapsed += 1;
          paintTimer();
          if (elapsed % 20 === 0) void save();
        }, 1000);
        timers.push(tick);

        const answered = (t) => Boolean(answers[t.id]?.text?.trim()) || (sim.solved?.pages ?? []).some((p) => p.taskIds.includes(t.id));
        const paintNav = () => nav.replaceChildren(...sim.tasks.map((t, i) => el('button', { className: `ep-pill${i === current ? ' ep-on' : ''}${answered(t) ? ' ep-done' : ''}${answers[t.id]?.flagged ? ' ep-flag' : ''}`, role: 'tab', 'aria-selected': String(i === current), title: `${t.title}${answers[t.id]?.flagged ? ' (flagged)' : ''}`, onClick: () => { current = i; sessionStorage.setItem(`exam-prep.task.${simId}`, String(i)); paintTask(); paintNav(); } }, String(t.number))));

        let previewHandle = null;
        const paintTask = () => {
          const t = sim.tasks[current];
          taskBox.replaceChildren();
          const a = answers[t.id];
          taskBox.append(el('div', { className: 'ep-row' }, el('h3', { text: `Task ${t.number}: ${t.title}` }), badge(`${pts(t.maxPoints)} pts`), badge(`about ${t.estimatedMinutes} min`)));
          md(taskBox, t.prompt);
          if (t.hasFigure) { const fig = el('div', { className: 'ep-figure' }); taskBox.append(fig); call('figure', { simId, taskId: t.id }).then((r) => r.dataUrl && fig.replaceChildren(el('img', { src: r.dataUrl, alt: `Figure for task ${t.number}` }))).catch(() => {}); }
          const ta = el('textarea', { className: 'ep-answer', rows: 12, placeholder: 'Your answer. Markdown and LaTeX ($x^2$, $$...$$) work. You can also solve on paper and upload it under "Solved paper".', 'aria-label': `Answer to task ${t.number}`, spellcheck: 'false', value: a.text ?? '' });
          const preview = el('div', { className: 'ep-preview', hidden: true });
          let showPreview = false;
          const toggle = el('div', { className: 'ep-actions' });
          button(toggle, 'Preview', () => { showPreview = !showPreview; preview.hidden = !showPreview; if (showPreview) { preview.replaceChildren(); previewHandle = md(preview, ta.value || '*(nothing yet)*'); } }, 'ghost');
          const flagBox = el('label', { className: 'ep-check' });
          const flag = el('input', { type: 'checkbox', checked: Boolean(a.flagged) });
          flagBox.append(flag, ' Flag for review');
          toggle.append(flagBox);
          ta.addEventListener('input', () => { a.text = ta.value; a.updatedAt = new Date().toISOString(); mark(t.id); if (showPreview) previewHandle?.handle?.update?.({ text: ta.value || '*(nothing yet)*' }); paintNav(); });
          flag.addEventListener('change', () => { a.flagged = flag.checked; a.updatedAt = new Date().toISOString(); mark(t.id); paintNav(); });
          taskBox.append(ta, toggle, preview);
          const pager = el('div', { className: 'ep-actions' });
          if (current > 0) button(pager, '← Previous', () => { current--; paintTask(); paintNav(); }, 'outline');
          if (current < sim.tasks.length - 1) button(pager, 'Next →', () => { current++; paintTask(); paintNav(); }, 'outline');
          taskBox.append(pager);
        };

        // autosave: a local draft at once, the server shortly after; an older save never overwrites a newer one
        function mark(taskId) { dirty.add(taskId); saveEl.textContent = 'Saving…'; storeLocal(simId, answers, elapsed, dirty); clearTimeout(mark.t); mark.t = setTimeout(() => void save(), 900); }
        async function save() {
          if (saving || submitted) return;
          saving = true;
          const ids = [...dirty];
          try {
            const payload = Object.fromEntries(ids.map((id) => [id, { text: answers[id].text, flagged: answers[id].flagged, updatedAt: answers[id].updatedAt }]));
            const r = await call('save-draft', { id: simId, answers: payload, elapsedSeconds: elapsed });
            for (const id of ids) if (JSON.stringify(payload[id]) === JSON.stringify({ text: answers[id].text, flagged: answers[id].flagged, updatedAt: answers[id].updatedAt })) dirty.delete(id);
            elapsed = Math.max(elapsed, r.elapsedSeconds || 0);
            storeLocal(simId, answers, elapsed, dirty);
            saveEl.textContent = dirty.size ? 'Saving…' : 'Saved';
          } catch (err) { saveEl.textContent = 'Not saved yet (kept on this device)'; if (!/submitted/.test(String(err.message))) { /* retried on the next change */ } } finally { saving = false; }
        }
        const onHide = () => { if (document.hidden) void save(); };
        document.addEventListener('visibilitychange', onHide);
        window.addEventListener('pagehide', onHide);
        cleanupScreen = () => { document.removeEventListener('visibilitychange', onHide); window.removeEventListener('pagehide', onHide); clearTimeout(mark.t); void save(); };

        // the solved paper
        function paintPaper() {
          paperBox.replaceChildren(el('h3', { text: 'Solved paper (optional)' }), el('p', { className: 'ep-muted', text: 'Print the paper, solve it in GoodNotes or on paper, then upload the PDF export or photos of the pages. Each page is linked to a task; blank pages are only graded if you say they hold work. The grader reads your handwriting and says when it is unsure instead of guessing.' }));
          const pages = sim.solved?.pages ?? [];
          const row = el('div', { className: 'ep-actions' });
          paperBox.append(row);
          const file = el('input', { type: 'file', multiple: true, accept: 'application/pdf,image/png,image/jpeg,image/webp', 'aria-label': 'Upload the solved paper' });
          file.addEventListener('change', async () => {
            for (const f of file.files) {
              try { saveEl.textContent = `Uploading ${f.name}…`; sim = (await uploadFile(simId, f)) ?? sim; toast(`${f.name} added.`); } catch (err) { fail(err); }
            }
            file.value = '';
            saveEl.textContent = 'Saved';
            paintPaper();
            paintNav();
          });
          row.append(file);
          if (pages.length) {
            const lim = sim.pageLimit;
            const eligible = pages.filter((p) => p.taskIds.length && (p.classification !== 'empty' && p.classification !== 'unreadable' || p.userConfirmedContent)).length;
            paperBox.append(el('p', { className: 'ep-muted', text: `${pages.length} page${pages.length === 1 ? '' : 's'} · ${eligible} will be graded${eligible > lim ? ` (the first ${lim})` : ''}.` }));
            for (const f of sim.solved.files) {
              const fr = el('div', { className: 'ep-row' }, el('strong', { text: f.name }), el('span', { className: 'ep-muted', text: `${f.pages.length} page${f.pages.length === 1 ? '' : 's'}` }));
              button(fr, 'Remove', async () => { sim = (await call('remove-upload', { simId, fileId: f.id })).sim; paintPaper(); paintNav(); }, 'ghost');
              for (const w of f.warnings ?? []) fr.append(el('span', { className: 'ep-muted', text: w }));
              paperBox.append(fr);
            }
            const grid = el('div', { className: 'ep-pages' });
            for (const p of pages) grid.append(pageCard(sim, p, simId, async (patch) => { sim = (await call('set-page', { simId, page: p.page, ...patch })).sim; paintPaper(); paintNav(); }));
            paperBox.append(grid);
          }
        }

        async function submit() {
          if (submitted) return;
          const open = sim.tasks.filter((t) => !answered(t)).length;
          if (!confirm(open ? `${open} task${open === 1 ? ' has' : 's have'} no answer yet. Submit anyway? Once submitted the exam cannot be changed.` : 'Submit the exam for grading? It cannot be changed afterwards.')) return;
          submitted = true;
          await save().catch(() => {});
          const payload = Object.fromEntries(sim.tasks.map((t) => [t.id, { text: answers[t.id].text, flagged: answers[t.id].flagged, updatedAt: answers[t.id].updatedAt }]));
          try { await call('submit-sim', { id: simId, answers: payload, elapsedSeconds: elapsed }); } catch (err) { submitted = false; throw err; }
          clearLocal(simId);
          go.run(simId);
        }

        if (submitted) {
          // grading, or a grading that failed and can be retried
          const c = card(sim.title);
          body.replaceChildren(c);
          const grading = sim.job && !sim.job.error;
          if (grading) {
            c.append(el('p', { className: 'ep-working', text: `Grading against the rubric${sim.job.activity ? `: ${sim.job.activity}` : '…'}` }), el('p', { className: 'ep-muted', text: 'Handwritten pages are read one by one, so this can take a few minutes. You can leave this page; grading continues.' }));
            poll(async () => { const r = await call('get-sim', { id: simId }); if (r.sim.status === 'graded' || (r.sim.job && r.sim.job.error) || !r.sim.job) go.run(simId); });
          } else {
            c.append(el('p', { className: sim.job?.error ? 'ep-bad' : '', text: sim.job?.error ? `Grading failed: ${sim.job.error}` : 'Submitted.' }), el('p', { className: 'ep-muted', text: 'Your answers are safe. Nothing about the rubric was shown.' }));
            const row = el('div', { className: 'ep-actions' });
            c.append(row);
            button(row, 'Try grading again', async () => { await call('submit-sim', { id: simId }); go.run(simId); }, 'primary');
            button(row, 'Back', back, 'ghost');
          }
          return;
        }
        paintHeader();
        paintTimer();
        paintNav();
        paintTask();
        if (sim.job?.error) { banner.hidden = false; banner.textContent = sim.job.error; }
        if (Object.keys(local.answers ?? {}).length) void save();
      }

      // ── results and debrief ─────────────────────────────────────────────────────────────────────────────────
      async function resultsScreen(simId) {
        let { sim, exam } = await call('get-sim', { id: simId });
        if (signal.aborted) return;
        if (sim.status !== 'graded') return go.run(simId);
        const wrap = el('div', { className: 'ep-results' });
        body.append(wrap);
        const render = () => {
          wrap.replaceChildren();
          const g2 = sim.grading;
          const pending = g2.needsReviewCount;
          const hero = card(null);
          hero.append(
            el('div', { className: 'ep-row' }, el('button', { className: 'ep-link', onClick: () => (exam ? go.exam(exam.id, 'mocks') : go.home()) }, '← Back'), el('h2', { text: sim.title })),
            el('div', { className: 'ep-score', role: 'img', 'aria-label': `${pending ? 'Provisional score' : 'Score'}: ${pts(g2.totalAwardedPoints)} of ${pts(g2.totalMaxPoints)} points` }, el('span', { className: 'ep-big', text: `${pts(g2.totalAwardedPoints)} / ${pts(g2.totalMaxPoints)}` }), el('span', { text: ` ${pct(g2.provisionalRatio)}${pending ? ' (provisional)' : ''}` })),
          );
          md(hero, g2.overallFeedback);
          if (pending) hero.append(el('p', { className: 'ep-note', text: `${pending} task${pending === 1 ? ' needs' : 's need'} a quick check from you (unclear handwriting, a blank page or an uncertain grade). Clarify or adjust them below; they stay out of your readiness until then.` }));
          hero.append(el('p', { className: 'ep-muted', text: `Graded by ${g2.model || 'the model'} · ${new Date(g2.gradedAt).toLocaleString()}` }));
          wrap.append(hero);
          wrap.append(debriefCard());
          for (const t of sim.tasks) wrap.append(taskResult(t));
        };

        const debriefCard = () => {
          const d = sim.debrief;
          const c = card('What to do next');
          if (!d.gaps.length && !d.pending) c.append(el('p', { text: 'You solved everything checked. Take another mock exam later to see if it holds.' }));
          for (const x of d.gaps) c.append(el('div', { className: 'ep-gap' }, el('strong', { text: `${x.title}: ${pts(x.points)}/${pts(x.maxPoints)}` }), el('div', { className: 'ep-muted', text: `${x.taskTitle !== x.title ? `${x.taskTitle}. ` : ''}${x.advice}` })));
          if (d.pending) c.append(el('p', { className: 'ep-note', text: `${d.pending} task${d.pending === 1 ? ' waits' : 's wait'} for your check below. ${d.pending === 1 ? 'It does' : 'They do'} not count towards these steps or your readiness until then.` }));
          if (d.strengths.length) c.append(el('p', { className: 'ep-muted', text: `Solid: ${d.strengths.map((s) => s.title).join(', ')}.` }));
          const row = el('div', { className: 'ep-actions' });
          c.append(row);
          if (d.openingPrompt) button(row, 'Practise the topics I lost points on', () => startSession(d.openingPrompt, 'practice'), 'primary');
          if (d.canApply) button(row, d.applied ? 'Update my readiness' : 'Apply the results to my readiness', async () => { const r = await call('apply-sim', { simId }); sim = r.sim; toast(`${r.applied} topic${r.applied === 1 ? '' : 's'} updated${r.held ? `; ${r.held} held back until checked` : ''}.`); render(); }, d.applied ? 'outline' : 'outline');
          if (d.canApply) c.append(el('p', { className: 'ep-muted', text: d.applied ? 'Applied. Clarifying or adjusting a task later updates your readiness again.' : 'Results do not change your readiness until you apply them. Tasks still waiting for your check are left out.' }));
          return c;
        };

        const taskResult = (t) => {
          const r = sim.grading.taskResults.find((x) => x.taskId === t.id);
          const c = el('section', { className: 'ep-card ep-result' });
          const eff = typeof r.overridePoints === 'number' ? r.overridePoints : r.awardedPoints;
          c.append(el('div', { className: 'ep-row' }, el('h3', { text: `Task ${t.number}: ${t.title}` }), badge(`${pts(eff)} / ${pts(t.maxPoints)}`, eff >= t.maxPoints * 0.85 ? 'ep-s-good' : eff >= t.maxPoints * 0.4 ? 'ep-s-mid' : 'ep-s-bad'), r.needsReview ? badge('needs your check', 'ep-s-warn') : null, typeof r.overridePoints === 'number' ? badge('adjusted by you') : null));
          if (r.needsReview && r.uncertaintyReason) c.append(el('p', { className: 'ep-note', text: r.uncertaintyReason }));
          md(c, r.summaryFeedback);
          if (r.recognizedWork) c.append(el('details', {}, el('summary', { text: 'What the grader read from your handwriting' }), el('pre', { className: 'ep-pre', text: r.recognizedWork })));
          const table = el('table', { className: 'ep-table' }, el('thead', {}, el('tr', {}, el('th', { text: 'Criterion' }), el('th', { text: 'Points' }), el('th', { text: 'Feedback' }))));
          const tb = el('tbody');
          for (const cr of r.criteria) tb.append(el('tr', {}, el('td', { text: cr.description }), el('td', { text: `${pts(cr.awardedPoints)} / ${pts(cr.maxPoints)} (${GRADE_STATUS[cr.status] ?? cr.status})` }), el('td', { text: cr.feedback })));
          table.append(tb);
          c.append(table);
          const split = r.errorSplit;
          const lost = Object.entries(split).filter(([, v]) => v > 0).map(([k, v]) => `${k} ${pts(v)}`);
          if (lost.length) c.append(el('p', { className: 'ep-muted', text: `Points lost: ${lost.join(', ')}.` }));
          const det = el('details', {}, el('summary', { text: 'Task, your answer and the model solution' }));
          md(det, `**Task**\n\n${t.prompt}`);
          md(det, `**Your answer**\n\n${sim.answers[t.id]?.text?.trim() || '*(no typed answer)*'}`);
          if (t.modelSolution) md(det, `**Model solution**\n\n${t.modelSolution}`);
          c.append(det);
          for (const cl of r.clarifications ?? []) c.append(el('p', { className: 'ep-muted', text: `${cl.actor === 'learner_override' ? 'You adjusted' : 'Re-checked'}: ${pts(cl.previousPoints)} → ${pts(cl.newPoints)}. ${cl.learnerNote}` }));
          // blank or missing pages that held this task back
          const st = sim.grading.gradedTaskPageStates?.[t.id] ?? {};
          for (const [pg, s] of Object.entries(st)) {
            if (s === 'excluded_blank') {
              const row = el('div', { className: 'ep-actions' }, el('span', { className: 'ep-muted', text: `Page ${pg} looked blank, so it was not graded.` }));
              button(row, 'It is intentionally blank', async () => { sim = (await call('confirm-blank', { simId, taskId: t.id, page: Number(pg) })).sim; render(); }, 'outline');
              c.append(row);
            } else if (s === 'excluded_limit') c.append(el('p', { className: 'ep-note', text: `Page ${pg} was beyond the ${sim.pageLimit}-page limit and was not graded.` }));
            else if (s === 'missing_file') c.append(el('p', { className: 'ep-note', text: `Page ${pg} could not be found.` }));
          }
          // clarify and adjust
          const ta = el('textarea', { rows: 2, placeholder: 'Clarify for the grader: what a hard-to-read step says, or what you meant. It is checked against the rubric, not taken as an instruction.', 'aria-label': `Clarification for task ${t.number}` });
          const row = el('div', { className: 'ep-actions' });
          button(row, 'Clarify and re-check', async () => { if (!ta.value.trim()) throw new Error('Write what the grader should know.'); await call('clarify-task', { simId, taskId: t.id, note: ta.value }); toast('Re-checking…'); await waitJob(); }, 'outline');
          const pointsInput = el('input', { type: 'number', min: 0, max: t.maxPoints, step: 0.5, value: String(eff), 'aria-label': `Points for task ${t.number}`, className: 'ep-points' });
          button(row, 'Adjust the score', async () => { sim = (await call('override-task', { simId, taskId: t.id, points: Number(pointsInput.value), note: ta.value })).sim; render(); }, 'ghost');
          row.prepend(pointsInput);
          c.append(ta, row);
          return c;
        };

        async function waitJob() {
          for (let i = 0; i < 400 && !signal.aborted; i++) {
            await new Promise((r) => setTimeout(r, 2000));
            const r = await call('get-sim', { id: simId });
            sim = r.sim;
            if (!sim.job || sim.job.error) break;
          }
          if (sim.job?.error) { const e2 = sim.job.error; await call('dismiss-job', { simId }); toast(`The re-check failed: ${e2}`, true); }
          const fresh = await call('get-sim', { id: simId });
          sim = fresh.sim;
          render();
        }
        render();
        if (sim.job && !sim.job.error) void waitJob();
      }

      // ── printable paper: the exam as A4 pages with an answer box per task, for GoodNotes or paper ────────────
      async function printPaper(sim) {
        const win = window.open('', '_blank');
        if (!win) throw new Error('The browser blocked the print window. Allow pop-ups for this page and try again.');
        win.document.title = sim.title;
        const holder = el('div', { className: 'ep-print-root' });
        const stage = el('div', { style: 'position:fixed;left:-99999px;top:0;width:700px' });
        document.body.append(stage);
        const ac = new AbortController();
        try {
          holder.append(el('h1', { text: sim.title }), el('p', { text: `${sim.subject} · ${sim.durationMinutes ? `${sim.durationMinutes} minutes` : 'untimed'} · ${pts(sim.tasks.reduce((a, t) => a + t.maxPoints, 0))} points${sim.permittedAids.length ? ` · permitted: ${sim.permittedAids.join(', ')}` : ''}` }), el('p', { text: sim.instructions }));
          stage.append(holder);
          for (const t of sim.tasks) {
            const sec = el('section', { className: 'ep-print-task' }, el('h2', { text: `Task ${t.number}: ${t.title} (${pts(t.maxPoints)} pts)` }));
            const m = el('div');
            sec.append(m);
            ctx.ui.mountMarkdown(m, { text: t.prompt }, { signal: ac.signal });
            if (t.hasFigure) { const r = await call('figure', { simId: sim.id, taskId: t.id }); if (r.dataUrl) sec.append(el('img', { src: r.dataUrl, alt: '', className: 'ep-print-fig' })); }
            sec.append(el('div', { className: 'ep-print-box', text: `Work and answer, task ${t.number}` }));
            holder.append(sec);
          }
          await new Promise((r) => setTimeout(r, 400));
          const css = [...document.querySelectorAll('link[rel="stylesheet"]')].map((l) => `<link rel="stylesheet" href="${l.href}">`).join('') + [...document.querySelectorAll('style')].map((st) => st.outerHTML).join('');
          win.document.open();
          win.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>${sim.title.replace(/[<>&]/g, '')}</title>${css}<style>@page{size:A4;margin:14mm}body{font-family:system-ui,sans-serif;color:#111;background:#fff;margin:0;padding:16px}.ep-print-task{break-inside:avoid;margin:0 0 14px}.ep-print-box{border:1px solid #999;min-height:90mm;padding:4px 8px;color:#888;font-size:11px;background-image:linear-gradient(#0000 0,#0000 4.4mm,#bbb4 4.4mm,#bbb4 5mm);background-size:100% 5mm}.ep-print-fig{max-width:100%;max-height:70mm}@media print{.no-print{display:none}}</style></head><body><div class="no-print" style="margin-bottom:12px;color:#555">Print (Ctrl+P / Cmd+P) and choose Save as PDF to import it into GoodNotes.</div>${holder.innerHTML}</body></html>`);
          win.document.close();
        } finally {
          ac.abort();
          stage.remove();
        }
      }

      // ── upload and local drafts ─────────────────────────────────────────────────────────────────────────────
      async function uploadFile(simId, file) {
        let blob = file;
        if (/^image\//.test(file.type)) blob = await shrinkImage(file);
        const buf = new Uint8Array(await blob.arrayBuffer());
        const size = 1_200_000;
        const total = Math.max(1, Math.ceil(buf.length / size));
        const uploadId = `u${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
        let last;
        for (let i = 0; i < total; i++) {
          const part = buf.subarray(i * size, (i + 1) * size);
          let bin = '';
          for (let k = 0; k < part.length; k += 0x8000) bin += String.fromCharCode(...part.subarray(k, k + 0x8000));
          last = await call('upload-chunk', { simId, uploadId, index: i, total, name: file.name, data: btoa(bin) });
        }
        return last?.sim;
      }
      async function shrinkImage(file) {
        try {
          const bmp = await createImageBitmap(file);
          const scale = Math.min(1, 2000 / Math.max(bmp.width, bmp.height));
          if (scale === 1 && file.size < 1_500_000) return file;
          const canvas = document.createElement('canvas');
          canvas.width = Math.round(bmp.width * scale);
          canvas.height = Math.round(bmp.height * scale);
          canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
          return (await new Promise((res) => canvas.toBlob(res, 'image/jpeg', 0.85))) ?? file;
        } catch { return file; }
      }
      const localKey = (id) => `exam-prep.draft.${id}`;
      function loadLocal(id) { try { return JSON.parse(localStorage.getItem(localKey(id)) ?? '{}'); } catch { return {}; } }
      function storeLocal(id, answers, elapsed, dirty) {
        try { localStorage.setItem(localKey(id), JSON.stringify({ elapsed, answers: Object.fromEntries([...dirty].map((t) => [t, { text: answers[t].text, flagged: answers[t].flagged, updatedAt: answers[t].updatedAt }])) })); } catch { /* storage full or blocked: the server copy still exists */ }
      }
      function clearLocal(id) { try { localStorage.removeItem(localKey(id)); } catch { /* ignore */ } }

      function pageCard(sim, p, simId, change) {
        const c = el('div', { className: 'ep-page' });
        const img = el('div', { className: 'ep-thumb' });
        call('page-image', { simId, page: p.page }).then((r) => img.replaceChildren(el('img', { src: r.dataUrl, alt: `Page ${p.page}` }))).catch(() => {});
        c.append(img, el('div', { className: 'ep-row' }, el('strong', { text: `Page ${p.page}` }), badge(CLASS_LABEL[p.classification] ?? p.classification, p.classification === 'empty' ? 'ep-s-warn' : '')));
        const sel = el('select', { multiple: true, size: Math.min(4, sim.tasks.length), 'aria-label': `Tasks answered on page ${p.page}` }, ...sim.tasks.map((t) => el('option', { value: t.id, text: `Task ${t.number}`, selected: p.taskIds.includes(t.id) })));
        sel.addEventListener('change', () => change({ taskIds: [...sel.selectedOptions].map((o) => o.value) }));
        c.append(el('label', { className: 'ep-field' }, el('span', { className: 'ep-label', text: p.matchSource === 'text_match' ? 'Task (matched by its text)' : p.matchSource === 'auto_order' ? 'Task (guessed by order)' : 'Task' }), sel));
        if (p.classification === 'empty' || p.classification === 'unreadable') {
          const row = el('div', { className: 'ep-actions' });
          button(row, 'It has work on it', () => change({ userConfirmedContent: true }), p.userConfirmedContent ? 'primary' : 'outline');
          c.append(row);
          if (p.userConfirmedContent) c.append(el('span', { className: 'ep-muted', text: 'Will be graded.' }));
        }
        return c;
      }

      // ── start ───────────────────────────────────────────────────────────────────────────────────────────────
      const last = recall();
      const start = async () => {
        try {
          if (last?.name === 'exam') return await go.exam(last.id, last.tab);
          if (last?.name === 'run') return await go.run(last.id);
          if (last?.name === 'results') return await go.results(last.id);
        } catch { /* fall back to the list */ }
        return go.home();
      };
      void start().catch(fail);
      return () => {
        screenAbort.abort();
        for (const t of timers) clearInterval(t);
        cleanupScreen();
        container.replaceChildren();
      };
    },
  });

  // ── settings ─────────────────────────────────────────────────────────────────────────────────────────────────
  let settings = { modelSlot: 'strong', timerVisible: true };
  const rows = () => [
    { type: 'dropdown', key: 'modelSlot', label: 'Model for writing and grading exams', description: 'Which configured model slot the study plan, the mock exams and the grading use. Reading handwritten pages needs a model that accepts images (the vision slot is used when the chosen one does not).', value: settings.modelSlot, options: [{ value: 'strong', label: 'Strong slot (recommended)' }, { value: 'cheap', label: 'Cheap slot' }, { value: 'vision', label: 'Vision slot' }], onChange: async (v) => { settings = await ctx.call('save-settings', { modelSlot: v }); handle.update({ rows: rows() }); } },
    { type: 'toggle', key: 'timerVisible', label: 'Show the countdown during an exam', value: settings.timerVisible, onChange: async (v) => { settings = await ctx.call('save-settings', { timerVisible: v }); handle.update({ rows: rows() }); } },
  ];
  const handle = ctx.registerSettings({ rows: rows() });
  ctx.call('get-settings').then((s) => { settings = s; handle.update({ rows: rows() }); }).catch(() => {});
}
