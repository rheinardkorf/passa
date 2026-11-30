// Forms (M8 R180–R182): a ```form block's YAML, checked and turned into the
// definition published with the version. The site API checks every answer
// against the definition, never the page, so everything it relies on is
// decided here.
import { parse as parseYaml } from 'yaml';

export const FORM_MODES = ['once', 'edit', 'many'] as const;
export type FormMode = (typeof FORM_MODES)[number];
export const FIELD_TYPES = ['text', 'textarea', 'number', 'choice', 'choices', 'checkbox', 'date'] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

export type FormField = {
  name: string;
  type: FieldType;
  label: string;
  required: boolean;
  // text, textarea: characters; choices: picks; number, date: the largest value.
  max?: number | string;
  min?: number | string;
  step?: number;
  options?: string[];
};

// What the API needs: the form, and the page whose access decides who may answer.
export type FormDefinition = {
  id: string;
  mode: FormMode;
  page: string; // the page's address, such as /family/lunch/
  source: string | null; // the Markdown file, for messages
  submit: string;
  thanks: string | null; // HTML, rendered from the block's Markdown
  fields: FormField[];
};

// The file in each version that holds its forms' definitions. The edge never
// serves /_passa/ paths it doesn't know, so viewers can't read it.
export const FORMS_FILE = '_passa/forms.json';
export const formsFile = (forms: FormDefinition[]) => `${JSON.stringify({ forms }, null, 1)}\n`;

// Passa's caps: what a form may ask for, whatever its block says.
export const FORM_LIMITS = {
  fields: 30,
  idLength: 64,
  label: 200,
  options: 50,
  option: 200,
  text: { default: 200, max: 1_000 },
  textarea: { default: 2_000, max: 8_000 },
  number: 1e15, // beyond this, numbers stop being exact
  submit: 60,
};

const FORM_ID = new RegExp(`^[a-z0-9](?:[a-z0-9-]{0,${FORM_LIMITS.idLength - 2}}[a-z0-9])?$`);
// A lowercase letter, then letters, digits and _, at most 40 characters.
const FIELD_NAME = /^[a-z][A-Za-z0-9_]{0,39}$/;
// Stored beside the answers, so no field may take them.
const RESERVED = ['email', 'at', 'id'];
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const BLOCK_KEYS = ['id', 'mode', 'fields', 'submit', 'thanks', 'fallback'];
const FIELD_KEYS: Record<FieldType, string[]> = {
  text: ['max'],
  textarea: ['max'],
  number: ['min', 'max', 'step'],
  choice: ['options'],
  choices: ['options', 'max'],
  checkbox: [],
  date: ['min', 'max'],
};
const COMMON_KEYS = ['name', 'type', 'label', 'required'];

export type ParsedForm = {
  form: Omit<FormDefinition, 'page' | 'source' | 'thanks'>;
  thanks: string | null; // Markdown
  fallback: string | null; // Markdown
};

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const firstLine = (err: unknown) => (err instanceof Error ? err.message : String(err)).split('\n')[0];
const isDate = (v: string) => DATE.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);
// YAML may read an unquoted 2026-12-01 as a date.
const dateOf = (v: unknown) => (v instanceof Date && !Number.isNaN(v.getTime()) ? v.toISOString().slice(0, 10) : typeof v === 'string' ? v.trim() : undefined);
const unknownKeys = (data: Record<string, unknown>, allowed: string[]) => Object.keys(data).filter((k) => !allowed.includes(k));

// A form block's YAML, checked; or why it's refused, naming the form when it can.
export function parseForm(content: string): ParsedForm | { problem: string } {
  let data: Record<string, unknown>;
  try {
    const parsed: unknown = parseYaml(content) ?? {};
    if (!isRecord(parsed)) return { problem: 'a form block holds id, mode and fields, as YAML' };
    data = parsed;
  } catch (err) {
    return { problem: `a form block isn't valid YAML (${firstLine(err)})` };
  }
  const id = typeof data.id === 'string' || typeof data.id === 'number' ? String(data.id) : '';
  if (!id) return { problem: 'a form block needs an id, such as id: lunch' };
  if (!FORM_ID.test(id)) return { problem: `form ${id}: an id is lowercase letters, digits and -, at most ${FORM_LIMITS.idLength} characters` };
  const refuse = (why: string) => ({ problem: `form ${id}: ${why}` });
  const extra = unknownKeys(data, BLOCK_KEYS);
  if (extra.length) return refuse(`${extra.join(', ')} ${extra.length > 1 ? 'aren\'t settings' : 'isn\'t a setting'} a form has (${BLOCK_KEYS.join(', ')})`);
  const mode = data.mode === undefined ? 'once' : String(data.mode);
  if (!(FORM_MODES as readonly string[]).includes(mode)) return refuse(`its mode is ${FORM_MODES.join(', ')}, not ${mode}`);
  const submit = data.submit === undefined ? 'Send' : String(data.submit).trim();
  if (!submit || submit.length > FORM_LIMITS.submit) return refuse(`its submit text is 1 to ${FORM_LIMITS.submit} characters`);
  for (const key of ['thanks', 'fallback'] as const) {
    if (data[key] !== undefined && typeof data[key] !== 'string') return refuse(`its ${key} is Markdown text`);
  }
  if (!Array.isArray(data.fields) || !data.fields.length) return refuse('it needs fields, a list of at least one');
  if (data.fields.length > FORM_LIMITS.fields) return refuse(`it has ${data.fields.length} fields; a form has at most ${FORM_LIMITS.fields}`);

  const fields: FormField[] = [];
  for (const [i, raw] of data.fields.entries()) {
    const at = `field ${i + 1}`;
    if (!isRecord(raw)) return refuse(`${at} isn't a map of name, type, label and its limits`);
    const name = typeof raw.name === 'string' ? raw.name : '';
    const which = name ? `field ${name}` : at;
    if (!FIELD_NAME.test(name)) return refuse(`${which}: a name starts with a lowercase letter, then letters, digits and _, at most 40 characters`);
    if (RESERVED.includes(name)) return refuse(`${which}: ${RESERVED.join(', ')} are kept for Passa`);
    if (fields.some((f) => f.name === name)) return refuse(`two fields are named ${name}`);
    const type = String(raw.type ?? '');
    if (!(FIELD_TYPES as readonly string[]).includes(type)) return refuse(`${which}: its type is ${FIELD_TYPES.join(', ')}, not ${type || 'missing'}`);
    const t = type as FieldType;
    const bad = unknownKeys(raw, [...COMMON_KEYS, ...FIELD_KEYS[t]]);
    if (bad.length) return refuse(`${which}: a ${t} field doesn't take ${bad.join(', ')} (it takes ${[...COMMON_KEYS, ...FIELD_KEYS[t]].join(', ')})`);
    const label = raw.label === undefined ? name : String(raw.label).trim();
    if (!label || label.length > FORM_LIMITS.label) return refuse(`${which}: its label is 1 to ${FORM_LIMITS.label} characters`);
    if (raw.required !== undefined && typeof raw.required !== 'boolean') return refuse(`${which}: required is true or false`);
    const field: FormField = { name, type: t, label, required: raw.required === true };

    if (t === 'text' || t === 'textarea') {
      const cap = FORM_LIMITS[t];
      const max = raw.max ?? cap.default;
      if (!Number.isInteger(max) || (max as number) < 1 || (max as number) > cap.max) return refuse(`${which}: max is a whole number of characters, 1 to ${cap.max}`);
      field.max = max as number;
    } else if (t === 'number') {
      for (const key of ['min', 'max'] as const) {
        const v = raw[key];
        if (v === undefined) continue;
        if (typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > FORM_LIMITS.number) return refuse(`${which}: ${key} is a number`);
        field[key] = v;
      }
      if (typeof field.min === 'number' && typeof field.max === 'number' && field.min > field.max) return refuse(`${which}: min is more than max`);
      const step = raw.step ?? 1;
      if (typeof step !== 'number' || !Number.isFinite(step) || step <= 0) return refuse(`${which}: step is a number above 0`);
      field.step = step;
    } else if (t === 'choice' || t === 'choices') {
      if (!Array.isArray(raw.options) || !raw.options.length) return refuse(`${which}: a ${t} field needs options, a list`);
      if (raw.options.length > FORM_LIMITS.options) return refuse(`${which}: at most ${FORM_LIMITS.options} options`);
      // YAML reads yes and no as words, but numbers and true/false as values: all become text.
      const options = raw.options.map((o) => (o === null || typeof o === 'object' ? '' : String(o).trim()));
      if (options.some((o) => !o || o.length > FORM_LIMITS.option)) return refuse(`${which}: each option is text, 1 to ${FORM_LIMITS.option} characters`);
      if (new Set(options).size !== options.length) return refuse(`${which}: options are listed twice`);
      field.options = options;
      if (t === 'choices' && raw.max !== undefined) {
        if (!Number.isInteger(raw.max) || (raw.max as number) < 1 || (raw.max as number) > options.length) return refuse(`${which}: max is how many options may be picked, 1 to ${options.length}`);
        field.max = raw.max as number;
      }
    } else if (t === 'date') {
      for (const key of ['min', 'max'] as const) {
        if (raw[key] === undefined) continue;
        const v = dateOf(raw[key]);
        if (!v || !isDate(v)) return refuse(`${which}: ${key} is a date, such as 2026-12-24`);
        field[key] = v;
      }
      if (typeof field.min === 'string' && typeof field.max === 'string' && field.min > field.max) return refuse(`${which}: min is after max`);
    }
    fields.push(field);
  }
  return {
    form: { id, mode: mode as FormMode, submit, fields },
    thanks: typeof data.thanks === 'string' ? data.thanks : null,
    fallback: typeof data.fallback === 'string' ? data.fallback : null,
  };
}
