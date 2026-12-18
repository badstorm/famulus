// Output of the CLI: tables, dates, YAML; JSON with --json.

/** A local date and time to the minute, or "" for none. */
export function when(value: any): string {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** One line of text, cut to `max` characters. */
export function short(value: any, max = 60): string {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Rows as a table with a header; empty = a line saying so. */
export function table(rows: Record<string, any>[], columns: [key: string, title: string][], empty = 'nothing'): string {
  if (!rows.length) return `(${empty})`;
  const cells = rows.map((r) => columns.map(([k]) => String(r[k] ?? '')));
  const widths = columns.map(([, title], i) => Math.max(title.length, ...cells.map((c) => c[i].length)));
  const line = (values: string[]) => values.map((v, i) => (i === values.length - 1 ? v : v.padEnd(widths[i]))).join('  ').trimEnd();
  return [line(columns.map(([, t]) => t.toUpperCase())), ...cells.map(line)].join('\n');
}

export function toYaml(value: any): string {
  return require('js-yaml').dump(value, { lineWidth: 120, noRefs: true });
}

export function print(text: string): void {
  process.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
}

export function printJson(value: any): void {
  print(JSON.stringify(value, null, 2));
}
