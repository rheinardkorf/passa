// A form's markup (M8 R184, R185): fixed, with w-form classes for themes to
// style. Everything that came from a viewer is escaped; labels, options and
// the button's text come from the definition and are escaped too. Only the
// thanks, rendered from the publisher's Markdown, is HTML.
import type { FormDefinition, FormField } from '@passa/render';
import type { Answers } from '@passa/shared';
import type { Problems, Sent } from './answers.ts';

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const attr = (name: string, value: string | number | undefined) => (value === undefined ? '' : ` ${name}="${escapeHtml(String(value))}"`);
const flag = (name: string, on: boolean) => (on ? ` ${name}` : '');

const fieldId = (form: FormDefinition, field: FormField) => `w-form-${form.id}-${field.name}`;

function fieldHtml(form: FormDefinition, field: FormField, values: string[], problem: string | undefined): string {
  const id = fieldId(form, field);
  const problemHtml = problem ? `<p class="w-form-problem" id="${id}-problem">${escapeHtml(problem)}</p>` : '';
  const invalid = problem ? ` aria-invalid="true" aria-describedby="${id}-problem"` : '';
  const required = flag('required', field.required);
  const value = values[0] ?? '';
  const shownValue = value === '' ? '' : attr('value', value);
  const wrap = (inner: string) => `<div class="w-form-field w-form-${field.type}">${inner}${problemHtml}</div>`;
  const label = `<label for="${id}">${escapeHtml(field.label)}</label>`;
  switch (field.type) {
    case 'text':
      return wrap(`${label}<input type="text" id="${id}" name="${field.name}"${attr('maxlength', field.max)}${shownValue}${required}${invalid}>`);
    case 'textarea':
      return wrap(`${label}<textarea id="${id}" name="${field.name}" rows="4"${attr('maxlength', field.max)}${required}${invalid}>${escapeHtml(value)}</textarea>`);
    case 'number':
      return wrap(`${label}<input type="number" id="${id}" name="${field.name}"${attr('min', field.min)}${attr('max', field.max)}${attr('step', field.step)}${shownValue}${required}${invalid}>`);
    case 'date':
      return wrap(`${label}<input type="date" id="${id}" name="${field.name}"${attr('min', field.min)}${attr('max', field.max)}${shownValue}${required}${invalid}>`);
    case 'checkbox':
      return wrap(`<label for="${id}"><input type="checkbox" id="${id}" name="${field.name}" value="true"${flag('checked', value === 'true')}${required}${invalid}> ${escapeHtml(field.label)}</label>`);
    case 'choice':
    case 'choices': {
      const type = field.type === 'choice' ? 'radio' : 'checkbox';
      const options = (field.options ?? []).map((o, i) => `<label for="${id}-${i}"><input type="${type}" id="${id}-${i}" name="${field.name}"${attr('value', o)}${flag('checked', values.includes(o))}${field.type === 'choice' ? required : ''}> ${escapeHtml(o)}</label>`).join('');
      return `<fieldset class="w-form-field w-form-${field.type}"${invalid}><legend>${escapeHtml(field.label)}</legend>${options}${problemHtml}</fieldset>`;
    }
  }
}

// The form, empty, filled with an answer, or sent back with its problems.
export function formHtml(form: FormDefinition, sent: Sent = new Map(), problems: Problems = new Map()): string {
  const general = problems.get('');
  return `<form class="w-form-form" hx-post="/_passa/api/forms/${form.id}" hx-target="closest .w-form" hx-swap="innerHTML">`
    + (general ? `<p class="w-form-problem" role="alert">${escapeHtml(general)}</p>` : '')
    + form.fields.map((f) => fieldHtml(form, f, sent.get(f.name) ?? [], problems.get(f.name))).join('')
    + `<button type="submit" class="w-form-submit">${escapeHtml(form.submit)}</button></form>`;
}

export const thanksHtml = (form: FormDefinition) => `<div class="w-form-thanks">${form.thanks ?? '<p>Thanks, your answer was sent.</p>\n'}</div>`;

const shown = (field: FormField, value: Answers[string] | undefined) => {
  if (value === undefined) return '';
  if (Array.isArray(value)) return value.join(', ');
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  return String(value);
};

// A once form someone has answered: their answer, with the definition's labels.
export const answeredHtml = (form: FormDefinition, answers: Answers) => '<div class="w-form-answered"><p>You\'ve answered this.</p><dl class="w-form-answers">'
  + form.fields.filter((f) => answers[f.name] !== undefined).map((f) => `<dt>${escapeHtml(f.label)}</dt><dd>${escapeHtml(shown(f, answers[f.name]))}</dd>`).join('')
  + '</dl></div>';
