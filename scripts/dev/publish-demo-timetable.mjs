#!/usr/bin/env node
// publish-demo-timetable.mjs — generates and publishes the demo school's timetable.
//
// The "Kabul Timetable Demo School" is seeded without courses or lessons so the planning flow can be
// shown by hand. This does that flow through the API, as the school's own admin: preview a draft for
// the active school year, then publish it. It runs before seed-student-demo.mjs, which needs the
// courses this creates. Safe to run again: with nothing left to place it publishes nothing.
//
//   node scripts/dev/publish-demo-timetable.mjs
//   API_URL=https://<api host>/api DEMO_PASSWORD=<password> node scripts/dev/publish-demo-timetable.mjs
//   DRY_RUN=1 … shows what would be published and stops.

const API = (process.env.API_URL ?? 'http://localhost:5000/api').replace(/\/$/, '');
const PASSWORD = process.env.DEMO_PASSWORD ?? 'Demo@1234';
const ADMIN = 'admin@afghan-timetable.demo.local';

async function call(token, method, path, body) {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'Accept-Language': 'en-US', ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(method !== 'GET' ? { 'Idempotency-Key': crypto.randomUUID() } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text.slice(0, 400)}`);
  return text ? JSON.parse(text) : null;
}

const session = await call(null, 'POST', '/Auth', { email: ADMIN, password: PASSWORD });
const token = session.token;
const years = await call(token, 'GET', '/afghanistan/academic-years');
const year = years.find((y) => y.isActive) ?? years[0];
if (!year) throw new Error('The demo school has no school year');
console.log(`School year ${year.solarHijriYear} (${year.id}) at ${API}`);

// Timetables need the year's school level. Demo schools seeded before levels existed have none:
// choose the narrowest level that covers the classes' grades (Afghanistan: grades 7–9 → SECONDARY),
// keeping the saved curriculum edition and teaching days.
const setup = await call(token, 'GET', '/school-setup');
if (setup.levelRequired && !setup.schoolLevelCode) {
  // setup.grades lists every grade the country has; the level must cover the grades the school teaches.
  const names = ['FIRST', 'SECOND', 'THIRD', 'FOURTH', 'FIFTH', 'SIXTH', 'SEVENTH', 'EIGHT', 'NINTH', 'TENTH', 'ELEVENTH', 'TWELVETH', 'THIRTEENTH', 'FOURTEENTH'];
  const classes = await call(token, 'GET', '/School/classes?pageSize=50');
  const taught = [...new Set(classes.map((c) => typeof c.className === 'number' ? c.className + 1 : names.indexOf(c.className) + 1).filter((g) => g > 0))];
  const grades = taught.length ? taught.sort((a, b) => a - b) : [7, 8, 9];
  const level = setup.levels
    .filter((l) => grades.every((g) => g >= l.gradeFrom && g <= l.gradeTo))
    .sort((a, b) => (a.gradeTo - a.gradeFrom) - (b.gradeTo - b.gradeFrom))[0];
  if (!level) throw new Error(`No school level covers grades ${grades.join(', ')}`);
  if (process.env.DRY_RUN === '1') console.log(`Dry run: would set the school level to ${level.code}.`);
  else {
    await call(token, 'PUT', '/school-setup/year', { version: setup.settingsVersion, schoolLevelCode: level.code,
      curriculumEditionId: setup.curriculumEditionId, teachingWeekdays: setup.teachingWeekdays });
    console.log(`School level set to ${level.code} (grades ${level.gradeFrom}–${level.gradeTo}).`);
  }
}

let preview = await call(token, 'POST', `/afghanistan/academic-years/${year.id}/timetable/preview`);

// Afghanistan requires every bell period to be taught. Demo schools seeded with six periods a day for a
// 30-period week can never fill the grid: keep the first periods of each day so the bells match the
// curriculum, then preview again. Only done when every class reports the same, evenly divisible total.
const totals = (preview.draft?.issues ?? []);
if (preview.draft?.outcome === 'INFEASIBLE' && totals.length > 0 && totals.every((i) => i.code === 'CLASS_WEEKLY_TOTAL'
    && i.required === totals[0].required && i.available === totals[0].available && i.required < i.available)) {
  const status = await call(token, 'GET', '/school-setup');
  const days = status.teachingWeekdays.length;
  const perDay = totals[0].required / days;
  if (!Number.isInteger(perDay)) throw new Error(`${totals[0].required} weekly periods do not divide over ${days} teaching days`);
  const shifts = [...new Set(status.bells.map((b) => b.shift))];
  const trimmed = shifts.map((shift) => ({
    shift,
    periods: status.bells.find((b) => b.shift === shift).periods.slice().sort((a, b) => a.startMinute - b.startMinute).slice(0, perDay),
  }));
  if (process.env.DRY_RUN === '1') console.log(`Dry run: would keep ${perDay} bell periods a day (${totals[0].required} a week) and preview again.`);
  else {
    await call(token, 'POST', '/school-setup/bells', { version: status.settingsVersion, days: trimmed });
    console.log(`Bells set to ${perDay} periods a day to match ${totals[0].required} weekly lessons.`);
    preview = await call(token, 'POST', `/afghanistan/academic-years/${year.id}/timetable/preview`);
  }
}
const placements = preview.draft?.placements ?? [];
console.log(`Draft: ${preview.draft?.outcome}; ${placements.length} lessons to place; ${preview.courses?.length ?? 0} courses in the plan`);
if (preview.draft?.outcome !== 'COMPLETE' && placements.length === 0) {
  // Say why the generator could not place the lessons (for example a class needing more periods
  // than its bell schedule has, or a teacher with more lessons than free periods).
  const issues = preview.draft?.issues ?? [];
  for (const issue of issues.slice(0, 30))
    console.log(`  ${issue.code}: required ${issue.required}, available ${issue.available}`
      + `${issue.classId ? ` class ${issue.classId}` : ''}${issue.teacherId ? ` teacher ${issue.teacherId}` : ''}${issue.courseId ? ` course ${issue.courseId}` : ''}`);
  if (issues.length > 30) console.log(`  … and ${issues.length - 30} more`);
  if (issues.length === 0) console.log(JSON.stringify(preview, null, 2).slice(0, 4000));
  throw new Error('The timetable could not be generated; fix the issues above and run again.');
}
if (placements.length === 0) { console.log('Nothing to publish.'); process.exit(0); }
if (process.env.DRY_RUN === '1') { console.log('Dry run: nothing published.'); process.exit(0); }

const published = await call(token, 'POST', `/afghanistan/academic-years/${year.id}/timetable/publish`,
  { version: preview.draft.version, placements });
console.log(`Published: ${published.draft?.outcome ?? 'done'}; ${published.courses?.length ?? 0} courses.`);
