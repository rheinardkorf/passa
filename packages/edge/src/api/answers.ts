// What a viewer sent, checked against the form's definition (M8 R189), never
// the page: no field the definition doesn't have, required ones present, and
// every type and limit kept. Values shown again come from here too.
import type { FormDefinition, FormField } from '@passa/render';
import type { Answers } from '@passa/shared';

// The form as sent: each field's values, as text, for showing it again.
export type Sent = Map<string, string[]>;
// Problems by field name; '' for the form as a whole.
export type Problems = Map<string, string>;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const chars = (s: string) => [...s].length;
const isDate = (v: string) => DATE.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);

export function parseSent(body: string): Sent {
  const sent: Sent = new Map();
  for (const [name, value] of new URLSearchParams(body)) sent.set(name, [...(sent.get(name) ?? []), value]);
  return sent;
}

// A stored answer as the form's inputs show it.
export function sentOf(answers: Answers): Sent {
  const sent: Sent = new Map();
  for (const [name, value] of Object.entries(answers)) {
    if (Array.isArray(value)) sent.set(name, value);
    else if (typeof value === 'boolean') sent.set(name, value ? ['true'] : []);
    else sent.set(name, [String(value)]);
  }
  return sent;
}

function check(field: FormField, values: string[]): { value?: Answers[string]; problem?: string } {
  const one = values.length > 1 ? undefined : (values[0] ?? '');
  if (one === undefined && field.type !== 'choices') return { problem: 'Send one answer here.' };
  const text = (one ?? '').replace(/\r\n?/g, '\n').trim();
  const empty = field.type === 'choices' ? values.length === 0 : field.type === 'checkbox' ? text === '' : text === '';
  if (empty) {
    if (field.required) return { problem: field.type === 'checkbox' ? 'Tick this to send the form.' : field.type === 'choice' || field.type === 'choices' ? 'Choose an answer.' : 'Fill this in.' };
    return field.type === 'checkbox' ? { value: false } : {};
  }
  switch (field.type) {
    case 'text':
    case 'textarea': {
      if (field.type === 'text' && text.includes('\n')) return { problem: 'Keep this to one line.' };
      const max = Number(field.max);
      return chars(text) > max ? { problem: `Keep this to ${max} characters.` } : { value: text };
    }
    case 'number': {
      const n = /^-?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(text) ? Number(text) : Number.NaN;
      if (!Number.isFinite(n)) return { problem: 'Enter a number.' };
      if (typeof field.min === 'number' && n < field.min) return { problem: `Enter ${field.min} or more.` };
      if (typeof field.max === 'number' && n > field.max) return { problem: `Enter ${field.max} or less.` };
      const step = field.step ?? 1;
      const steps = (n - (typeof field.min === 'number' ? field.min : 0)) / step;
      if (Math.abs(steps - Math.round(steps)) > 1e-9) return { problem: step === 1 ? 'Enter a whole number.' : `Enter a number in steps of ${step}.` };
      return { value: n };
    }
    case 'choice':
      return field.options?.includes(text) ? { value: text } : { problem: 'Choose one of the answers.' };
    case 'choices': {
      const picked = [...new Set(values.map((v) => v.trim()))];
      if (picked.some((v) => !field.options?.includes(v))) return { problem: 'Choose from the answers given.' };
      if (typeof field.max === 'number' && picked.length > field.max) return { problem: `Choose at most ${field.max}.` };
      // In the options' order, whatever order they were sent in.
      return { value: (field.options ?? []).filter((o) => picked.includes(o)) };
    }
    case 'checkbox':
      return text === 'true' || text === 'on' ? { value: true } : { problem: 'Tick the box, or leave it.' };
    case 'date': {
      if (!isDate(text)) return { problem: 'Enter a date, such as 2026-12-24.' };
      if (typeof field.min === 'string' && text < field.min) return { problem: `Enter ${field.min} or later.` };
      if (typeof field.max === 'string' && text > field.max) return { problem: `Enter ${field.max} or earlier.` };
      return { value: text };
    }
  }
}

export function checkAnswers(form: FormDefinition, sent: Sent): { answers: Answers; problems: Problems } {
  const answers: Answers = {};
  const problems: Problems = new Map();
  const unknown = [...sent.keys()].filter((name) => !form.fields.some((f) => f.name === name));
  // Only a changed page sends these: the form never has them.
  if (unknown.length) problems.set('', 'This form changed since the page loaded. Reload the page and try again.');
  for (const field of form.fields) {
    const result = check(field, sent.get(field.name) ?? []);
    if (result.problem) problems.set(field.name, result.problem);
    else if (result.value !== undefined) answers[field.name] = result.value;
  }
  return { answers, problems };
}
