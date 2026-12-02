'use strict';
// The plugin's own records, under its data directory:
//   exams.json            exams (scope contract, roadmap, materials, applied evidence)
//   sims/<id>.json        one mock exam each (paper with its hidden rubric, answers, grading)
//   sims/<id>/pages/...   solved-paper page images; sims/<id>/figures/...  task figures; sims/<id>/uploads/...  raw files
//   settings.json         model slot choice
// Every change goes through one serial queue, so two requests never interleave a read-modify-write.
const fs = require('node:fs');
const path = require('node:path');
const { readJson, writeJson, createQueue, safeId, nowIso } = require('./util.cjs');

const DEFAULT_SETTINGS = Object.freeze({ modelSlot: 'strong', modelOverride: null, timerVisible: true });

function openStore(dir) {
  const examsFile = path.join(dir, 'exams.json');
  const settingsFile = path.join(dir, 'settings.json');
  const simsDir = path.join(dir, 'sims');
  const queue = createQueue();

  const readExams = () => {
    const data = readJson(examsFile, { version: 1, exams: {} });
    if (data.version !== 1 || typeof data.exams !== 'object' || !data.exams) throw new Error('exams.json has an unsupported format. Nothing was changed.');
    return data;
  };
  const simFile = (id) => path.join(simsDir, `${safeId(id, 'exam paper id')}.json`);

  return {
    dir,
    simsDir,
    simDir: (id) => path.join(simsDir, safeId(id, 'exam paper id')),
    settings: () => ({ ...DEFAULT_SETTINGS, ...readJson(settingsFile, {}) }),
    saveSettings: (patch) => queue(() => {
      const next = { ...DEFAULT_SETTINGS, ...readJson(settingsFile, {}), ...patch };
      writeJson(settingsFile, next);
      return next;
    }),

    listExams: () => Object.values(readExams().exams).sort((a, b) => String(a.examDate || '9999') < String(b.examDate || '9999') ? -1 : 1),
    getExam: (id) => readExams().exams[safeId(id, 'exam id')] ?? null,
    /** Read-modify-write one exam; `fn` gets the stored record (or throws) and returns the replacement (or undefined to keep). */
    updateExam: (id, fn) => queue(() => {
      const data = readExams();
      const cur = data.exams[safeId(id, 'exam id')];
      if (!cur) throw new Error('No such exam.');
      const next = fn(structuredClone(cur));
      if (next === undefined) return cur;
      next.updatedAt = nowIso();
      data.exams[id] = next;
      writeJson(examsFile, data);
      return next;
    }),
    putExam: (exam) => queue(() => {
      const data = readExams();
      data.exams[safeId(exam.id, 'exam id')] = exam;
      writeJson(examsFile, data);
      return exam;
    }),
    deleteExam: (id) => queue(() => {
      const data = readExams();
      delete data.exams[safeId(id, 'exam id')];
      writeJson(examsFile, data);
    }),

    getSim: (id) => readJson(simFile(id), null),
    listSims: () => {
      let names = [];
      try {
        names = fs.readdirSync(simsDir).filter((n) => n.endsWith('.json'));
      } catch {
        return [];
      }
      return names.map((n) => readJson(path.join(simsDir, n), null)).filter(Boolean);
    },
    putSim: (sim) => queue(() => {
      writeJson(simFile(sim.id), sim);
      return sim;
    }),
    updateSim: (id, fn) => queue(() => {
      const cur = readJson(simFile(id), null);
      if (!cur) throw new Error('No such exam paper.');
      const next = fn(structuredClone(cur));
      if (next === undefined) return cur;
      next.updatedAt = nowIso();
      writeJson(simFile(id), next);
      return next;
    }),
    deleteSim: (id) => queue(() => {
      fs.rmSync(simFile(id), { force: true });
      fs.rmSync(path.join(simsDir, safeId(id, 'exam paper id')), { recursive: true, force: true });
    }),
  };
}

module.exports = { openStore, DEFAULT_SETTINGS };
