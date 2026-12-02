// Aleph bridge, page side: a Courses page (study map, what's due on Quercus, mistakes due, recent practice, the
// problem library with pictures, lesson notes) with buttons that start a LearnHarness session on the right footing,
// the library problem's picture and answer box in a practice session, and the plugin's settings.
const el = (tag, props = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'className') n.className = v;
    else if (k === 'text') n.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') n.addEventListener(k.slice(2).toLowerCase(), v);
    else if (v !== undefined && v !== null && v !== false) n.setAttribute(k, v === true ? '' : String(v));
  }
  n.append(...kids.filter((k) => k !== null && k !== undefined && k !== false));
  return n;
};

const KINDS = ['test', 'quiz', 'tutorial', 'problem set', 'practice', 'assignment', 'lecture', 'textbook'];

/**
 * Put a session in its course's sidebar folder, with the host's own organization route (the one the sidebar's drag and
 * drop uses): the imported course folder (folder_aleph_<code>) or a folder named for the course, created when there is
 * none. Not part of the plugin API either; the caller treats a failure as "stays unfiled".
 */
async function placeInCourseFolder(chatId, code, name) {
  const api = '/api/graph/sources';
  const call = async (body) => {
    const res = await fetch(api, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`${body.action} ${res.status}`);
    return res.json();
  };
  const read = await fetch(api);
  if (!read.ok) throw new Error(`read ${read.status}`);
  const folders = (await read.json()).organization?.folders ?? [];
  const named = (f) => f.name === code || f.name.startsWith(`${code} `);
  let folderId = (folders.find((f) => f.id === `folder_aleph_${code.toLowerCase()}`) ?? folders.find((f) => named(f) && f.parentId === null) ?? folders.find(named))?.id;
  if (!folderId) folderId = (await call({ action: 'create-folder', name: name ? `${code} ${name}` : code, parentId: null })).createdFolderId;
  if (!folderId) throw new Error('no folder');
  await call({ action: 'move', kind: 'source', id: chatId, parentId: folderId });
}

/**
 * A new session that opens with `text` as its first message. Without a course it uses the host's `ctx.app.startSession`
 * when this LearnHarness has it. With `course` ({code, name}) the session is filed in that course's folder before it
 * opens, which needs its id, and `ctx.app.startSession` does not return one: then (and on a host without
 * `startSession`) it takes the home page's own steps — create the chat, file it, leave the opening text where the chat
 * page picks it up in the same tab, open it. Those steps are not part of the plugin API: if an update changes them, the
 * button reports the failure instead of starting.
 */
async function startSession(ctx, text, kind, course) {
  if (!course?.code && typeof ctx.app.startSession === 'function') return ctx.app.startSession({ text, ...(kind === 'practice' ? { kind: 'practice' } : {}) });
  const res = await fetch('/api/chats', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(kind === 'practice' ? { title: text, kind: 'practice' } : { title: text }),
  });
  if (!res.ok) throw new Error(`Couldn't create the session (${res.status}).`);
  const { id } = await res.json();
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(id)) throw new Error("Couldn't create the session.");
  if (course?.code) await placeInCourseFolder(id, course.code, course.name).catch((err) => console.warn('[aleph-bridge] could not file the session under its course:', err));
  sessionStorage.setItem(`lh.openingPrompt.${id}`, JSON.stringify({ text, attempted: false }));
  ctx.app.openSession(id);
}

export function activate(ctx) {
  // ── Courses page ──────────────────────────────────────────────────────────────────────────────────────────
  ctx.registerView({
    id: 'courses',
    name: 'Courses',
    mount(container, signal) {
      const root = el('div', { className: 'ab-root' });
      container.append(root);
      const widgets = [];
      const md = (parent, text) => {
        const box = el('div', { className: 'ab-md' });
        parent.append(box);
        widgets.push(ctx.ui.mountMarkdown(box, { text: String(text ?? '') }, { signal }));
        return box;
      };
      const button = (parent, label, onClick, variant) => {
        const box = el('span', { className: 'ab-btn' });
        parent.append(box);
        const h = ctx.ui.mountButton(
          box,
          {
            label,
            ...(variant ? { variant } : {}),
            onClick: async () => {
              try {
                await onClick();
              } catch (err) {
                toast(String(err?.message ?? err));
              }
            },
          },
          { signal },
        );
        widgets.push(h);
        return h;
      };
      const status = el('div', { className: 'ab-status', role: 'status' });
      const toast = (msg) => {
        status.textContent = msg;
        setTimeout(() => {
          if (status.textContent === msg) status.textContent = '';
        }, 6000);
      };

      const chips = el('div', { className: 'ab-chips', role: 'tablist', 'aria-label': 'Courses' });
      const body = el('div', { className: 'ab-body' });
      root.append(chips, status, body);

      let current = new URLSearchParams(location.search).get('course') || localStorage.getItem('aleph-bridge.course') || '';
      const names = {};

      async function loadOverview() {
        const o = await ctx.call('overview');
        if (signal.aborted) return;
        for (const c of o.courses) names[c.code] = c.name;
        chips.replaceChildren(
          ...o.courses.map((c) =>
            el(
              'button',
              { className: `ab-chip${c.code === current ? ' ab-on' : ''}`, role: 'tab', 'aria-selected': c.code === current ? 'true' : 'false', title: c.name, onClick: () => show(c.code) },
              el('strong', { text: c.code }),
              c.mistakesDue ? el('span', { className: 'ab-count', text: `${c.mistakesDue} due` }) : null,
            ),
          ),
        );
        if (!o.courses.length) body.replaceChildren(el('p', { text: `No study maps found in ${o.config.vault}/Courses. Set the vault folder in Settings → Community plugins → Aleph bridge.` }));
        else if (!o.courses.some((c) => c.code === current)) show(o.courses[0].code);
        else show(current);
      }

      async function show(code) {
        current = code;
        try {
          localStorage.setItem('aleph-bridge.course', code);
        } catch {
          /* private mode */
        }
        for (const chip of chips.children) {
          const on = chip.querySelector('strong')?.textContent === code;
          chip.classList.toggle('ab-on', on);
          chip.setAttribute('aria-selected', on ? 'true' : 'false');
        }
        for (const w of widgets.splice(0)) w.dispose?.();
        body.replaceChildren(el('p', { className: 'ab-muted', text: 'Loading…' }));
        const c = await ctx.call('course', { code });
        if (signal.aborted || current !== code) return;
        body.replaceChildren();

        const head = el('div', { className: 'ab-head' }, el('h2', { text: `${c.code} ${c.name}` }), c.updated ? el('span', { className: 'ab-muted', text: `study map updated ${c.updated}` }) : null);
        const actions = el('div', { className: 'ab-actions' });
        body.append(head, actions);
        const course = { code: c.code, name: c.name };
        button(actions, 'Practise this course', () => startSession(ctx, `Practise ${c.code} with me. Start with course_context, re-test any mistakes that are due, then give me problems from my library on what's coming up.`, 'practice', course));
        button(actions, "Prepare for what's due", () => startSession(ctx, `What's due soon in ${c.code}? Check course_context and Quercus, then teach me what I need for it (don't solve graded work for me).`, undefined, course), 'outline');
        const ask = el('form', { className: 'ab-ask' }, el('input', { type: 'text', name: 'q', placeholder: `Learn something in ${c.code}…`, 'aria-label': `What to learn in ${c.code}` }));
        ask.addEventListener('submit', (e) => {
          e.preventDefault();
          const q = ask.q.value.trim();
          if (q) startSession(ctx, `${q}\n\n(Course: ${c.code}. Start with course_context.)`, undefined, course).catch((err) => toast(err.message));
        });
        actions.append(ask);

        const grid = el('div', { className: 'ab-grid' });
        body.append(grid);
        const card = (title, extraClass = '') => {
          const box = el('section', { className: `ab-card ${extraClass}` }, el('h3', { text: title }));
          grid.append(box);
          return box;
        };

        const due = card('Due on Quercus', 'ab-wide');
        const dueBody = el('div', { className: 'ab-muted', text: 'Asking Quercus…' });
        due.append(dueBody);
        ctx
          .call('deadlines', { code })
          .then((r) => {
            if (signal.aborted || current !== code) return;
            dueBody.replaceChildren();
            dueBody.className = '';
            md(dueBody, r.text.replace(/^# .*\n/, ''));
          })
          .catch((err) => (dueBody.textContent = String(err?.message ?? err)));

        // "Coming up" is usually a wide table: it gets the full width, right under what Quercus says is due.
        if (c.comingUp) md(card('Coming up (study map)', 'ab-wide'), c.comingUp.text);
        if (c.where) md(card('Where the course is'), c.where.text);

        const mist = card(`Mistakes: ${c.mistakes.dueCount} due, ${c.mistakes.open} open`);
        if (c.mistakes.due.length) {
          mist.append(el('ul', { className: 'ab-list' }, ...c.mistakes.due.slice(0, 8).map((m) => el('li', {}, el('strong', { text: m.topic || m.id }), el('div', { className: 'ab-muted', text: m.problem }), el('div', { text: `Error: ${m.error}` })))));
          const row = el('div', { className: 'ab-actions' });
          mist.append(row);
          button(row, 'Re-test me', () => startSession(ctx, `Re-test my ${c.code} mistakes that are due (mistakes action due), each with a fresh variant, and record the results.`, 'practice', course), 'outline');
        } else mist.append(el('p', { className: 'ab-muted', text: 'Nothing due for re-test.' }));

        const prac = card(`Recent practice (${c.practice.total})`);
        prac.append(
          c.practice.recent.length
            ? el('ul', { className: 'ab-list' }, ...c.practice.recent.map((r) => el('li', {}, el('span', { className: `ab-res ab-${r.result}`, text: r.result }), ' ', el('strong', { text: r.topic || '' }), el('div', { className: 'ab-muted', text: `${String(r.at).slice(0, 10)} · ${String(r.problem ?? '').slice(0, 140)}` }))))
            : el('p', { className: 'ab-muted', text: 'No practice yet.' }),
        );

        if (c.library) libraryCard(card(`Problem library (${c.library.total})`, 'ab-wide'), c);
        if (c.notes.length) {
          const notes = card('Lesson notes');
          notes.append(
            el(
              'ul',
              { className: 'ab-list' },
              ...c.notes.map((n) =>
                el(
                  'li',
                  {},
                  el('button', { className: 'ab-link', onClick: () => openNote(c.code, n.name) }, n.name),
                  n.topic ? el('span', { className: 'ab-muted', text: ` · ${n.topic}` }) : null,
                ),
              ),
            ),
          );
        }
      }

      function libraryCard(box, c) {
        const form = el('form', { className: 'ab-search' });
        const q = el('input', { type: 'search', placeholder: 'Search problems…', 'aria-label': 'Search problems' });
        const topic = el('select', { 'aria-label': 'Topic' }, el('option', { value: '', text: 'All topics' }), ...c.library.topics.map((t) => el('option', { value: t.topic, text: `${t.topic} (${t.count})` })));
        const kinds = c.library.kinds.map((k) => k.kind).filter((k) => KINDS.includes(k));
        const kind = el('select', { 'aria-label': 'Kind' }, el('option', { value: '', text: 'All kinds' }), ...kinds.map((k) => el('option', { value: k, text: k })));
        form.append(q, topic, kind, el('button', { type: 'submit', className: 'ab-go', text: 'Search' }));
        const results = el('div', { className: 'ab-results' });
        const more = el('div', { className: 'ab-actions' });
        box.append(form, results, more);
        let offset = 0;
        async function run(append) {
          if (!append) offset = 0;
          const r = await ctx.call('library-search', { course: c.code, query: q.value, topic: topic.value, kind: kind.value, offset });
          if (signal.aborted) return;
          const rows = r.items.map((it) =>
            el(
              'button',
              { className: 'ab-item', onClick: () => openItem(it.id) },
              el('div', { className: 'ab-item-head' }, el('strong', { text: `${it.source} ${it.label}` }), el('span', { className: 'ab-tag', text: it.kind }), it.withheld ? el('span', { className: 'ab-tag ab-warn', text: 'graded' }) : it.answerKind ? el('span', { className: 'ab-tag', text: it.answerKind }) : null),
              el('div', { className: 'ab-muted', text: it.excerpt }),
            ),
          );
          if (append) results.append(...rows);
          else results.replaceChildren(...(rows.length ? rows : [el('p', { className: 'ab-muted', text: 'Nothing found.' })]));
          offset += r.items.length;
          more.replaceChildren();
          if (offset < r.total) more.append(el('button', { className: 'ab-link', onClick: () => run(true), text: `Show more (${r.total - offset} left)` }));
        }
        form.addEventListener('submit', (e) => {
          e.preventDefault();
          run(false).catch((err) => toast(err.message));
        });
        topic.addEventListener('change', () => run(false).catch((err) => toast(err.message)));
        kind.addEventListener('change', () => run(false).catch((err) => toast(err.message)));
        run(false).catch((err) => toast(err.message));
      }

      async function openItem(id) {
        const it = await ctx.call('library-item', { id });
        const content = el('div', { className: 'ab-dialog' });
        content.append(el('h2', { text: `${it.source} ${it.label}` }), el('div', { className: 'ab-muted', text: [it.course, it.kind, it.year || '', it.topics.join(', ')].filter(Boolean).join(' · ') }));
        if (it.instruction) content.append(el('p', { text: it.instruction }));
        const pic = el('div', { className: 'ab-pic' });
        content.append(pic);
        if (it.hasPicture) loadPicture(pic, id, 'question');
        else md(content, it.text);
        const row = el('div', { className: 'ab-actions' });
        content.append(row);
        let dialog;
        if (it.withheld) row.append(el('p', { className: 'ab-warn-text', text: 'Graded work without a posted solution: the tutor will teach what it needs, not solve it.' }));
        else {
          button(row, 'Practise this', async () => {
            dialog?.dispose?.();
            // The opening text becomes the session's title, so it starts with the problem's name.
            await startSession(ctx, `${it.course} ${it.source} ${it.label}: pose this library problem for me (library_problem, id ${it.id}).`, 'practice', { code: it.course, name: names[it.course] });
          });
          if (it.hasSolutionPicture) {
            const sol = el('div', { className: 'ab-pic' });
            button(row, 'Show solution', () => {
              row.after(sol);
              loadPicture(sol, id, 'solution');
            }, 'outline');
          }
        }
        dialog = ctx.ui.openDialog({ title: `${it.source} ${it.label}`, content }, { signal });
      }

      async function openNote(code, name) {
        const n = await ctx.call('note', { code, name });
        const content = el('div', { className: 'ab-dialog ab-note' }, el('h2', { text: n.name }));
        const box = el('div');
        content.append(box);
        ctx.ui.openDialog({ title: n.name, content }, { signal });
        widgets.push(ctx.ui.mountMarkdown(box, { text: n.text.replace(/^---\n[\s\S]*?\n---\n/, '').replace(/^> \[!(\w+)\][^\n]*$/gm, (_m, k) => `> **${k}**`) }, { signal }));
      }

      function loadPicture(box, id, side) {
        box.replaceChildren(el('span', { className: 'ab-muted', text: 'Loading picture…' }));
        ctx
          .call('figure', { id, side })
          .then((r) => box.replaceChildren(r.dataUrl ? el('img', { src: r.dataUrl, alt: side === 'solution' ? 'Solution' : 'Problem' }) : el('span', { className: 'ab-muted', text: 'No picture.' })))
          .catch((err) => box.replaceChildren(el('span', { className: 'ab-muted', text: String(err?.message ?? err) })));
      }

      loadOverview().catch((err) => body.replaceChildren(el('p', { text: `Couldn't load: ${err.message}` })));
      return () => {
        for (const w of widgets.splice(0)) w.dispose?.();
        container.replaceChildren();
      };
    },
  });
  const CAP = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 10 12 5 2 10l10 5 10-5Z"/><path d="M6 12v5c3 2 9 2 12 0v-5"/></svg>';
  ctx.registerAction({ id: 'open-courses', name: 'Courses', icon: CAP, run: () => ctx.app.openView('courses') });
  ctx.placeAction({ id: 'courses-sidebar', actionId: 'open-courses', location: 'sidebar' });

  // ── settings ──────────────────────────────────────────────────────────────────────────────────────────────
  let cfg = { vault: '', library: '', hubUrl: '', notes: true, prepareNext: true, prepareModel: 'cheap' };
  const rows = () => [
    { key: 'vault', type: 'text', label: 'Obsidian vault', value: cfg.vault, description: 'Folder with Courses/<CODE> <Name>.md study maps and lesson notes. Read, except for the lesson notes written below.', onChange: (v) => save({ vault: v }) },
    { key: 'notes', type: 'toggle', label: 'Write lesson notes to the vault', value: cfg.notes !== false, description: 'After each turn, write the session as a note under Courses/<CODE>/Lessons (or Lessons) in the vault. Notes it wrote are rewritten when the session goes on, so keep your own edits in another file.', onChange: (v) => save({ notes: v }) },
    { key: 'prepareNext', type: 'toggle', label: 'Prepare the next practice problem', value: cfg.prepareNext !== false, description: 'While you work on a library problem, a background model prepares the next one (two candidates per problem). Uses the model.', onChange: (v) => save({ prepareNext: v }) },
    { key: 'prepareModel', type: 'dropdown', label: 'Model that prepares it', value: cfg.prepareModel === 'session' ? 'session' : 'cheap', options: [{ value: 'cheap', label: 'The cheap model slot' }, { value: 'session', label: "The practice session's own model" }], description: 'Nothing is prepared when the chosen model is not configured.', onChange: (v) => save({ prepareModel: v }) },
    { key: 'library', type: 'text', label: 'Problem library', value: cfg.library, description: 'Folder holding index.sqlite (Aleph textbooks/library; read only).', onChange: (v) => save({ library: v }) },
    { key: 'hubUrl', type: 'text', label: 'Quercus hub MCP address', value: cfg.hubUrl, description: 'Streamable HTTP MCP endpoint of the course hub; the LearnHarness server connects to it.', validate: (v) => (!v || /^https?:\/\//.test(v) ? undefined : 'Must start with http:// or https://'), onChange: (v) => save({ hubUrl: v }) },
  ];
  const settings = ctx.registerSettings({ rows: rows() });
  async function save(patch) {
    cfg = await ctx.call('save-config', patch);
    settings.update({ rows: rows() });
  }
  void ctx
    .call('get-config')
    .then((c) => {
      if (ctx.signal.aborted) return;
      cfg = c;
      settings.update({ rows: rows() });
    })
    .catch(() => {});

  // ── library pictures in the chat and in a practice problem ────────────────────────────────────────────────
  ctx.registerToolRenderer({
    toolName: 'library_get',
    mount(container, tool) {
      const d = tool.state === 'output-available' ? tool.output : null;
      const head = el('div', { className: 'ab-tool' }, el('strong', { text: 'Library problem' }), d ? el('span', { className: 'ab-muted', text: ` · ${d.source ?? d.id}` }) : el('span', { className: 'ab-muted', text: ` · ${tool.state}` }));
      container.append(head);
      if (d?.id) {
        const pic = el('div', { className: 'ab-pic ab-pic-small' });
        container.append(pic);
        ctx
          .call('figure', { id: d.id, side: 'question' })
          .then((r) => r.dataUrl && pic.replaceChildren(el('img', { src: r.dataUrl, alt: 'Problem' })))
          .catch(() => {});
      }
      return () => container.replaceChildren();
    },
  });

  ctx.registerProblemRenderer({
    id: 'library',
    supportedContractVersions: [1],
    mountSubmissionEditor(container, context) {
      const pic = el('div', { className: 'ab-pic' });
      const box = el('textarea', { className: 'ab-answer', rows: 3, placeholder: 'Your answer', 'aria-label': 'Your answer' });
      box.value = context.submission.status === 'empty' ? '' : String(context.submission.value ?? '');
      const publish = () => context.onChange(box.value.trim() ? { status: 'ready', value: box.value } : { status: 'empty' });
      box.addEventListener('input', publish);
      container.append(pic, box);
      const id = context.input?.payload?.libraryId;
      if (id)
        ctx
          .call('figure', { id, side: 'question' })
          .then((r) => {
            if (!context.signal?.aborted && r.dataUrl) pic.replaceChildren(el('img', { src: r.dataUrl, alt: 'The problem as printed' }));
          })
          .catch(() => {});
      return {
        update(props) {
          box.readOnly = props?.active === false;
        },
        focus() {
          box.focus();
        },
        dispose() {
          box.removeEventListener('input', publish);
          container.replaceChildren();
        },
      };
    },
    mountSubmitted(container, context) {
      const id = context.input?.payload?.libraryId;
      const pic = el('div', { className: 'ab-pic ab-pic-small' });
      container.append(pic, el('div', { className: 'ab-submitted', text: String(context.submission ?? '') }));
      if (id)
        ctx
          .call('figure', { id, side: 'question' })
          .then((r) => r.dataUrl && pic.replaceChildren(el('img', { src: r.dataUrl, alt: 'The problem as printed' })))
          .catch(() => {});
      return () => container.replaceChildren();
    },
  });
}
