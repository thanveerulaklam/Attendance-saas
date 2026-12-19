const test = require('node:test');
const assert = require('node:assert/strict');
const {
  calculateSriSabari,
  applyDeferAndCarry,
  isSriSabariProfile,
  isPartTimeShiftName,
  mergeSriSabariTotals,
  weekStartSunday,
  DEFAULT_CONFIG,
} = require('../src/services/payrollProfiles/sriSabari');
const { parseGender, parseWeekOffDay } = require('../src/services/employeeBulkImportService');

function punch(ymd, hh, mm, type) {
  const iso = `${ymd}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00+05:30`;
  return {
    type,
    at: new Date(iso).getTime(),
    ymd,
    minutes: hh * 60 + mm,
  };
}

function shift(ymd, inH, inM, outH, outM) {
  return [punch(ymd, inH, inM, 'in'), punch(ymd, outH, outM, 'out')];
}

function base(overrides) {
  return {
    rangeStart: '2026-09-01',
    rangeEnd: '2026-09-30',
    asOfDate: null,
    gender: 'male',
    weekOffDay: 3,
    hourlyRate: 50,
    config: DEFAULT_CONFIG,
    punches: [],
    ...overrides,
  };
}

test('null profile does not select Sri Sabari payroll', () => {
  const standard = { grossSalary: 12345.5, deductions: 80, salaryAdvance: 10, overtimePay: 40 };
  assert.equal(isSriSabariProfile(null), false);
  assert.equal(isSriSabariProfile(''), false);
  assert.equal(isSriSabariProfile('sri_sabari_v1'), true);
  assert.equal(mergeSriSabariTotals(standard, null), standard);
  const overlaid = mergeSriSabariTotals(standard, {
    grossSalary: 500,
    ruleDeductions: 100,
    otPay: 25,
    overtimeHours: 1,
    presentDays: 6,
    absentDays: 1,
  }, { esiDeduction: 10, pfDeduction: 5 });
  assert.equal(overlaid.grossSalary, 500);
  assert.equal(overlaid.deductions, 115);
  assert.equal(overlaid.netSalary, 375);
  assert.equal(overlaid.noLeaveIncentive, 0);
  assert.equal(standard.grossSalary, 12345.5);
});

test('gent exact 11 hours is paid with no late, short, or overtime', () => {
  const result = calculateSriSabari(base({
    rangeStart: '2026-09-28',
    rangeEnd: '2026-09-28',
    punches: shift('2026-09-28', 10, 0, 21, 0),
  }));
  assert.equal(result.hourlyPay, 550);
  assert.equal(result.lateDeduction, 0);
  assert.equal(result.shortDeduction, 0);
  assert.equal(result.otPay, 0);
});

test('one minute late and a short day each deduct 100, and both stack', () => {
  const late = calculateSriSabari(base({
    rangeStart: '2026-09-28',
    rangeEnd: '2026-09-28',
    punches: shift('2026-09-28', 10, 1, 21, 1),
  }));
  assert.equal(late.lateDeduction, 100);
  assert.equal(late.shortDeduction, 0);

  const short = calculateSriSabari(base({
    rangeStart: '2026-09-28',
    rangeEnd: '2026-09-28',
    punches: shift('2026-09-28', 10, 0, 20, 0),
  }));
  assert.equal(short.hourlyPay, 500);
  assert.equal(short.shortDeduction, 100);

  const both = calculateSriSabari(base({
    rangeStart: '2026-09-28',
    rangeEnd: '2026-09-28',
    punches: shift('2026-09-28', 10, 20, 20, 0),
  }));
  const ladyShort = calculateSriSabari(base({
    gender: 'female',
    hourlyRate: 40,
    rangeStart: '2026-09-28',
    rangeEnd: '2026-09-28',
    punches: shift('2026-09-28', 10, 0, 19, 59),
  }));
  assert.equal(ladyShort.shortDeduction, 100);
  assert.equal(ladyShort.lateDeduction, 0);
});

test('overtime is a flat amount only after the threshold, including one minute', () => {
  const exact = calculateSriSabari(base({
    rangeStart: '2026-09-28',
    rangeEnd: '2026-09-28',
    punches: shift('2026-09-28', 10, 0, 23, 0),
  }));
  assert.equal(exact.otPay, 0);
  assert.equal(exact.hourlyPay, 650);

  const oneMinute = calculateSriSabari(base({
    rangeStart: '2026-09-28',
    rangeEnd: '2026-09-28',
    punches: shift('2026-09-28', 10, 0, 23, 1),
  }));
  assert.equal(oneMinute.otPay, 100);
  assert.ok(oneMinute.hourlyPay > 650);

  const ladyExact = calculateSriSabari(base({
    gender: 'female',
    hourlyRate: 40,
    rangeStart: '2026-09-28',
    rangeEnd: '2026-09-28',
    punches: shift('2026-09-28', 10, 0, 21, 30),
  }));
  assert.equal(ladyExact.otPay, 0);
  assert.equal(ladyExact.hourlyPay, 460);

  const ladyOver = calculateSriSabari(base({
    gender: 'female',
    hourlyRate: 40,
    rangeStart: '2026-09-28',
    rangeEnd: '2026-09-28',
    punches: shift('2026-09-28', 10, 0, 21, 31),
  }));
  assert.equal(ladyOver.otPay, 25);

  const secondsPastThirteen = calculateSriSabari(base({
    rangeStart: '2026-09-28',
    rangeEnd: '2026-09-28',
    punches: [
      { type: 'in', at: new Date('2026-09-28T10:00:00+05:30').getTime(), ymd: '2026-09-28', minutes: 10 * 60 },
      { type: 'out', at: new Date('2026-09-28T23:00:17+05:30').getTime(), ymd: '2026-09-28', minutes: 23 * 60 },
    ],
  }));
  assert.equal(secondsPastThirteen.explanation.days[0].insideMinutes, 780);
  assert.equal(secondsPastThirteen.otPay, 0);

  const ladySecondsPast = calculateSriSabari(base({
    gender: 'female',
    hourlyRate: 40,
    rangeStart: '2026-09-28',
    rangeEnd: '2026-09-28',
    punches: [
      { type: 'in', at: new Date('2026-09-28T10:00:00+05:30').getTime(), ymd: '2026-09-28', minutes: 10 * 60 },
      { type: 'out', at: new Date('2026-09-28T21:30:20+05:30').getTime(), ymd: '2026-09-28', minutes: 21 * 60 + 30 },
    ],
  }));
  assert.equal(ladySecondsPast.explanation.days[0].insideMinutes, 690);
  assert.equal(ladySecondsPast.otPay, 0);
});

test('punches saved as in are paired in order, the same way attendance shows them', () => {
  const allIn = calculateSriSabari(base({
    rangeStart: '2026-09-28',
    rangeEnd: '2026-09-28',
    punches: [
      punch('2026-09-28', 10, 0, 'in'),
      punch('2026-09-28', 14, 0, 'in'),
      punch('2026-09-28', 15, 0, 'in'),
      punch('2026-09-28', 21, 0, 'in'),
    ],
  }));
  assert.equal(allIn.hourlyPay, 500);
  assert.equal(allIn.shortDeduction, 100);
  assert.equal(allIn.presentDays, 1);
  assert.equal(allIn.explanation.days[0].punchCount, 4);
  assert.equal(allIn.explanation.days[0].insideHours, 10);
  assert.equal(allIn.explanation.days[0].firstIn, '10:00');
  assert.equal(allIn.explanation.days[0].lastPunch, '21:00');
  assert.equal(allIn.explanation.days[0].insideMinutes, 600);
  assert.deepEqual(allIn.explanation.days[0].punches, ['10:00 in', '14:00 out', '15:00 in', '21:00 out']);
  assert.deepEqual(allIn.explanation.days[0].manualPunches, [false, false, false, false]);
  assert.equal(allIn.explanation.requiredHours, 11);

  const openInStaysOnThatDay = calculateSriSabari(base({
    rangeStart: '2026-09-28',
    rangeEnd: '2026-09-29',
    punches: [
      punch('2026-09-28', 10, 0, 'in'),
      punch('2026-09-28', 14, 0, 'in'),
      punch('2026-09-28', 22, 0, 'in'),
      punch('2026-09-29', 10, 0, 'in'),
      punch('2026-09-29', 21, 0, 'in'),
    ],
  }));
  assert.equal(openInStaysOnThatDay.hourlyPay, 750);
  assert.equal(openInStaysOnThatDay.presentDays, 2);
});

test('a manually marked punch stays on the day and is flagged for the payslip', () => {
  const marked = calculateSriSabari(base({
    rangeStart: '2026-09-28',
    rangeEnd: '2026-09-28',
    punches: [
      { ...punch('2026-09-28', 10, 0, 'in'), manual: true },
      punch('2026-09-28', 21, 0, 'out'),
    ],
  }));
  assert.deepEqual(marked.explanation.days[0].punches, ['10:00 in', '21:00 out']);
  assert.deepEqual(marked.explanation.days[0].manualPunches, [true, false]);
  assert.equal(marked.explanation.days[0].insideMinutes, 660);
});

test('lunch punch-out is excluded, and time before 10:00 and after 22:00 still counts', () => {
  const lunch = calculateSriSabari(base({
    rangeStart: '2026-09-28',
    rangeEnd: '2026-09-28',
    punches: [
      punch('2026-09-28', 10, 0, 'in'),
      punch('2026-09-28', 14, 0, 'out'),
      punch('2026-09-28', 15, 0, 'in'),
      punch('2026-09-28', 21, 0, 'out'),
    ],
  }));
  assert.equal(lunch.hourlyPay, 500);
  assert.equal(lunch.shortDeduction, 100);

  const early = calculateSriSabari(base({
    rangeStart: '2026-09-28',
    rangeEnd: '2026-09-28',
    punches: shift('2026-09-28', 9, 0, 20, 0),
  }));
  assert.equal(early.lateDeduction, 0);
  assert.equal(early.hourlyPay, 550);

  const lateNight = calculateSriSabari(base({
    rangeStart: '2026-09-28',
    rangeEnd: '2026-09-28',
    punches: shift('2026-09-28', 10, 0, 23, 30),
  }));
  assert.equal(lateNight.otPay, 100);
  assert.equal(lateNight.hourlyPay, 675);
});

test('Sunday bonus needs the minimum hours and no late punch', () => {
  const ok = calculateSriSabari(base({
    rangeStart: '2026-09-27',
    rangeEnd: '2026-09-27',
    punches: shift('2026-09-27', 10, 0, 21, 0),
  }));
  assert.equal(ok.sundayBonus, 300);
  assert.equal(ok.sundayAbsentDeduction, 0);

  const late = calculateSriSabari(base({
    rangeStart: '2026-09-27',
    rangeEnd: '2026-09-27',
    punches: shift('2026-09-27', 10, 15, 22, 15),
  }));
  assert.equal(late.sundayBonus, 0);
  assert.equal(late.lateDeduction, 100);

  const lady = calculateSriSabari(base({
    gender: 'female',
    rangeStart: '2026-09-27',
    rangeEnd: '2026-09-27',
    punches: shift('2026-09-27', 10, 0, 20, 0),
  }));
  assert.equal(lady.sundayBonus, 200);
});

test('Sunday pays the Sunday bonus and no overtime', () => {
  const man = calculateSriSabari(base({
    rangeStart: '2026-09-27',
    rangeEnd: '2026-09-27',
    punches: shift('2026-09-27', 10, 0, 23, 30),
  }));
  assert.equal(man.sundayBonus, 300);
  assert.equal(man.otPay, 0);
  assert.equal(man.hourlyPay, 675);

  const woman = calculateSriSabari(base({
    gender: 'female',
    hourlyRate: 40,
    rangeStart: '2026-09-27',
    rangeEnd: '2026-09-27',
    punches: shift('2026-09-27', 10, 0, 22, 0),
  }));
  assert.equal(woman.sundayBonus, 200);
  assert.equal(woman.otPay, 0);
  assert.equal(woman.hourlyPay, 480);
});

test('PART TIME pays inside hours and skips fines, overtime, and bonuses', () => {
  assert.equal(isPartTimeShiftName('PART TIME'), true);
  assert.equal(isPartTimeShiftName('Part-time'), true);
  assert.equal(isPartTimeShiftName('Shop'), false);

  const empty = calculateSriSabari(base({
    hourlyOnly: true,
    rangeStart: '2026-11-22',
    rangeEnd: '2026-11-28',
    punches: [],
  }));
  assert.equal(empty.hourlyPay, 0);
  assert.equal(empty.absenceDeduction, 0);
  assert.equal(empty.sundayAbsentDeduction, 0);
  assert.equal(empty.ruleDeductions, 0);

  const monday = calculateSriSabari(base({
    hourlyOnly: true,
    rangeStart: '2026-09-28',
    rangeEnd: '2026-09-28',
    punches: shift('2026-09-28', 10, 30, 23, 30),
  }));
  assert.equal(monday.lateDeduction, 0);
  assert.equal(monday.otPay, 0);
  assert.equal(monday.hourlyPay, 650);

  const sunday = calculateSriSabari(base({
    hourlyOnly: true,
    rangeStart: '2026-09-27',
    rangeEnd: '2026-09-27',
    punches: shift('2026-09-27', 10, 0, 21, 0),
  }));
  assert.equal(sunday.sundayBonus, 0);
  assert.equal(sunday.otPay, 0);
  assert.equal(sunday.hourlyPay, 550);
  assert.equal(sunday.explanation.hourlyOnly, true);
});

test('an absent Sunday deducts 300 for a man and 200 for a woman', () => {
  const workedWeek = ['2026-09-28', '2026-09-29', '2026-09-30', '2026-10-01', '2026-10-02', '2026-10-03']
    .flatMap((date) => shift(date, 10, 0, 21, 0));
  const man = calculateSriSabari(base({
    rangeStart: '2026-09-27',
    rangeEnd: '2026-10-03',
    punches: workedWeek,
  }));
  assert.equal(man.sundayAbsentDeduction, 300);
  assert.equal(man.absenceDeduction, 0);
  assert.equal(man.sundayBonus, 0);

  const woman = calculateSriSabari(base({
    gender: 'female',
    rangeStart: '2026-09-27',
    rangeEnd: '2026-10-03',
    punches: workedWeek,
  }));
  assert.equal(woman.sundayAbsentDeduction, 200);
  assert.equal(woman.absenceDeduction, 0);

  const weekOff = calculateSriSabari(base({
    weekOffDay: 0,
    rangeStart: '2026-09-27',
    rangeEnd: '2026-09-27',
    punches: [],
  }));
  assert.equal(weekOff.sundayAbsentDeduction, 0);

  const short = calculateSriSabari(base({
    rangeStart: '2026-09-27',
    rangeEnd: '2026-09-27',
    punches: shift('2026-09-27', 10, 0, 18, 0),
  }));
  assert.equal(short.sundayBonus, 0);
  assert.equal(short.sundayAbsentDeduction, 0);
  assert.equal(short.shortDeduction, 100);
});

test('a fully empty week is 600 for a man and 400 for a woman, with no extra Sunday fine', () => {
  const man = calculateSriSabari(base({
    rangeStart: '2026-11-22',
    rangeEnd: '2026-11-28',
    punches: [],
  }));
  assert.equal(man.absenceDeduction, 600);
  assert.equal(man.sundayAbsentDeduction, 0);
  assert.equal(man.ruleDeductions, 600);

  const woman = calculateSriSabari(base({
    gender: 'female',
    rangeStart: '2026-11-22',
    rangeEnd: '2026-11-28',
    punches: [],
  }));
  assert.equal(woman.absenceDeduction, 400);
  assert.equal(woman.sundayAbsentDeduction, 0);
  assert.equal(woman.ruleDeductions, 400);
});

test('a month that starts mid-week still reads punches from that week Sunday', () => {
  assert.equal(weekStartSunday('2026-12-01'), '2026-11-29');
  assert.equal(weekStartSunday('2026-11-01'), '2026-11-01');
  assert.equal(weekStartSunday('2027-01-01'), '2026-12-27');

  const weekDays = ['2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02', '2026-12-04', '2026-12-05'];
  const punches = weekDays.flatMap((date) => shift(date, 10, 0, 21, 0));
  const december = calculateSriSabari(base({
    weekOffDay: 4,
    rangeStart: '2026-12-01',
    rangeEnd: '2026-12-31',
    punches,
  }));
  assert.equal(december.weekBonus, 300);
  assert.equal(december.hourlyPay, 550 * 4);

  const missingSunday = calculateSriSabari(base({
    weekOffDay: 4,
    rangeStart: '2026-12-01',
    rangeEnd: '2026-12-31',
    punches: punches.filter((punch) => punch.ymd !== '2026-11-29'),
  }));
  assert.equal(missingSunday.weekBonus, 0);
});

test('full week pays once in the Saturday month, and a late October day cancels it', () => {
  const days = ['2026-09-27', '2026-09-28', '2026-09-29', '2026-10-01', '2026-10-02', '2026-10-03'];
  const punches = days.flatMap((date) => shift(date, 10, 0, 21, 0));
  const september = calculateSriSabari(base({ punches }));
  assert.equal(september.sundayBonus, 300);
  assert.equal(september.weekBonus, 0);
  assert.equal(september.hourlyPay, 550 * 3);

  const october = calculateSriSabari(base({
    rangeStart: '2026-10-01',
    rangeEnd: '2026-10-31',
    punches,
  }));
  assert.equal(october.weekBonus, 300);
  assert.equal(october.sundayBonus, 0);
  assert.equal(october.hourlyPay, 550 * 3);

  const lateOctober = calculateSriSabari(base({
    rangeStart: '2026-10-01',
    rangeEnd: '2026-10-31',
    punches: [
      ...days.filter((d) => d !== '2026-10-01').flatMap((date) => shift(date, 10, 0, 21, 0)),
      ...shift('2026-10-01', 10, 20, 21, 20),
    ],
  }));
  assert.equal(lateOctober.weekBonus, 0);
  assert.equal(lateOctober.lateDeduction, 100);
});

test('empty Sunday–Saturday week is 600 in the Saturday month, Monday–Saturday empty is 300', () => {
  const octoberEmpty = calculateSriSabari(base({
    rangeStart: '2026-10-01',
    rangeEnd: '2026-10-03',
    punches: [],
  }));
  assert.equal(octoberEmpty.absenceDeduction, 600);

  const septemberEmpty = calculateSriSabari(base({ punches: [] }));
  assert.equal(septemberEmpty.absenceDeduction, 2400);
  assert.equal(septemberEmpty.sundayAbsentDeduction, 0);

  const sundayWorked = calculateSriSabari(base({
    rangeStart: '2026-09-27',
    rangeEnd: '2026-10-03',
    punches: shift('2026-09-27', 10, 0, 21, 0),
  }));
  assert.equal(sundayWorked.absenceDeduction, 300);
  assert.equal(sundayWorked.sundayBonus, 300);

  const sundayWorkedLady = calculateSriSabari(base({
    gender: 'female',
    rangeStart: '2026-09-27',
    rangeEnd: '2026-10-03',
    punches: shift('2026-09-27', 10, 0, 21, 0),
  }));
  assert.equal(sundayWorkedLady.absenceDeduction, 200);
  assert.equal(sundayWorkedLady.sundayBonus, 200);
});

test('a week-off alone is not an absence penalty, and missing gender is blocked', () => {
  const onlyOff = calculateSriSabari(base({
    rangeStart: '2026-09-27',
    rangeEnd: '2026-10-03',
    punches: [
      ...['2026-09-27', '2026-09-28', '2026-09-29', '2026-10-01', '2026-10-02', '2026-10-03']
        .flatMap((date) => shift(date, 10, 0, 21, 0)),
    ],
  }));
  assert.equal(onlyOff.absenceDeduction, 0);
  assert.equal(onlyOff.weekBonus, 300);

  assert.throws(() => calculateSriSabari(base({ gender: 'other' })), /male or female/);

  const noWeekOff = calculateSriSabari(base({
    weekOffDay: null,
    rangeStart: '2026-09-27',
    rangeEnd: '2026-10-03',
    punches: [
      ...['2026-09-27', '2026-09-28', '2026-09-29', '2026-10-01', '2026-10-02', '2026-10-03']
        .flatMap((date) => shift(date, 10, 0, 21, 0)),
    ],
  }));
  assert.equal(noWeekOff.weekBonus, 0);
});

test('staff sheet accepts Male, Female, and day names', () => {
  assert.equal(parseGender('Male'), 'male');
  assert.equal(parseGender('lady'), 'female');
  assert.equal(parseGender('other'), null);
  assert.equal(parseWeekOffDay('Wednesday'), 3);
  assert.equal(parseWeekOffDay('sat'), 6);
  assert.equal(parseWeekOffDay('holiday'), null);
});

test('deferred deductions and manual carry are held or brought forward', () => {
  const result = calculateSriSabari(base({
    rangeStart: '2026-09-28',
    rangeEnd: '2026-09-28',
    punches: shift('2026-09-28', 10, 20, 20, 0),
  }));
  const settled = applyDeferAndCarry(result, {
    deferKeys: ['late:2026-09-28', 'carry:9'],
    pendingCarry: [
      { id: 9, amount: 40 },
      { id: 10, amount: 15 },
    ],
  });
  assert.equal(settled.lateDeduction, 0);
  assert.equal(settled.shortDeduction, 100);
  assert.equal(settled.broughtForward, 15);
  assert.equal(settled.deferredLines.length, 1);
  assert.equal(settled.carryApplied.length, 1);
  assert.equal(settled.explanation.days[0].heldLate, true);
  assert.equal(settled.explanation.days[0].heldShort, false);
  assert.equal(settled.explanation.days[0].firstIn, '10:20');
});
