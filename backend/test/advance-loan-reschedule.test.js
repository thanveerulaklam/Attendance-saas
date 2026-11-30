const test = require('node:test');
const assert = require('node:assert/strict');
const {
  addCalendarMonths,
  isBeforeMonth,
  isAfterMonth,
  isFlexibleLoan,
  flexibleInstallmentWasDraggedBackward,
} = require('../src/services/advanceLoanService');

test('addCalendarMonths rolls into the next year', () => {
  assert.deepEqual(addCalendarMonths(2026, 12, 1), { year: 2027, month: 1 });
});

test('addCalendarMonths handles multiple month steps', () => {
  assert.deepEqual(addCalendarMonths(2026, 10, 4), { year: 2027, month: 2 });
});

test('isBeforeMonth and isAfterMonth compare calendar months', () => {
  assert.equal(isBeforeMonth(2026, 5, 2026, 6), true);
  assert.equal(isAfterMonth(2026, 7, 2026, 6), true);
  assert.equal(isBeforeMonth(2026, 6, 2026, 6), false);
  assert.equal(isAfterMonth(2026, 6, 2026, 6), false);
});

test('isFlexibleLoan treats single-installment loans as flexible', () => {
  assert.equal(isFlexibleLoan({ total_installments: 1 }), true);
  assert.equal(isFlexibleLoan({ total_installments: 3 }), false);
});

test('a loan given this month was dragged backward when an older unpaid payroll was opened', () => {
  const row = {
    notes: 'Auto-scheduled from outstanding balance\nMoved to 10/2026 for payroll',
  };
  const loan = { created_at: '2026-11-14T05:41:00.355Z' };
  assert.equal(
    flexibleInstallmentWasDraggedBackward(row, 2026, 10, loan, 'Asia/Kolkata'),
    true
  );
  assert.equal(
    flexibleInstallmentWasDraggedBackward(row, 2026, 11, loan, 'Asia/Kolkata'),
    false
  );
  assert.equal(
    flexibleInstallmentWasDraggedBackward(
      row,
      2026,
      10,
      { created_at: '2026-10-20T05:41:00.355Z' },
      'Asia/Kolkata'
    ),
    false
  );
});
