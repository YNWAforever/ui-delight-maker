const isoDate = /^\d{4}-\d{2}-\d{2}$/;

function parseIsoDate(value: string) {
  if (!isoDate.test(value)) throw new Error("Invalid date");
  const date = new Date(value + "T00:00:00Z");
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value)
    throw new Error("Invalid date");
  return date;
}

export function businessDayAfter(localDate: string, days: number) {
  if (!Number.isSafeInteger(days) || days < 1) throw new Error("Invalid business day count");
  const date = parseIsoDate(localDate);
  for (let remaining = days; remaining > 0; ) {
    date.setUTCDate(date.getUTCDate() + 1);
    if (date.getUTCDay() !== 0 && date.getUTCDay() !== 6) remaining--;
  }
  return date.toISOString().slice(0, 10);
}

export function capFollowUpDate(followUpDate: string, validUntil: string) {
  parseIsoDate(followUpDate);
  parseIsoDate(validUntil);
  return followUpDate > validUntil ? validUntil : followUpDate;
}
