import { emitKeypressEvents, type Key } from 'node:readline';
import { PassThrough, type Readable, type Writable } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';

/** A stable value, a display label, and optional context and initial state. */
export type Choice<T extends string = string> = { value: T; label: string; hint?: string; checked?: boolean };
export type SelectOptions = {
  signal?: AbortSignal;
  /** Describe the noninteractive equivalent for callers without a terminal. */
  answeredBy?: string;
  input?: Readable & { isTTY?: boolean; isRaw?: boolean; setRawMode?(raw: boolean): unknown };
  output?: Writable & { isTTY?: boolean; rows?: number; columns?: number };
};

const clean = (s: string) => stripVTControlCharacters(s).replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ' ');

export class NoTerminalError extends Error {
  constructor(title: string, answeredBy = '') {
    super((clean(title) + ' requires an interactive terminal. ' + clean(answeredBy)).trim());
    this.name = 'NoTerminalError';
  }
}

export class PromptCancelled extends Error {
  constructor() {
    super('Selection cancelled.');
    this.name = 'PromptCancelled';
  }
}

/** Confirm one value, initially the requested default, first checked item, or first item. */
export async function singleSelect<T extends string>(title: string, choices: readonly Choice<T>[],
  options: SelectOptions & { defaultValue?: T } = {}): Promise<T> {
  const index = options.defaultValue === undefined ? Math.max(0, choices.findIndex(c => c.checked))
    : choices.findIndex(c => c.value === options.defaultValue);
  if (index === -1) throw new Error('The default must be one of the choices.');
  return (await select(title, choices, options, false, index))[0];
}

/** Space toggles a choice. Enter returns checked values in display order, including an empty selection. */
export function multiSelect<T extends string>(title: string, choices: readonly Choice<T>[],
  options: SelectOptions = {}): Promise<T[]> {
  return select(title, choices, options, true, 0);
}

async function select<T extends string>(title: string, choices: readonly Choice<T>[],
  options: SelectOptions, multiple: boolean, cursor: number): Promise<T[]> {
  const { input = process.stdin, output = process.stderr, signal } = options;
  if (signal?.aborted) throw new PromptCancelled();
  if (!choices.length || new Set(choices.map(item => item.value)).size !== choices.length) {
    throw new Error('Provide at least one choice and use distinct values.');
  }
  if (!input.isTTY || !output.isTTY || typeof input.setRawMode !== 'function') {
    throw new NoTerminalError(title, options.answeredBy);
  }
  const items = choices.map(c => ({ ...c, label: clean(c.label), hint: clean(c.hint ?? '') }));
  const keys = new PassThrough();
  emitKeypressEvents(keys);
  const raw = Boolean(input.isRaw);
  const flowing = input.readableFlowing;
  const screen = menu(output, clean(title), items, multiple);
  let cleanup = () => {};
  let selected: Choice<T>[] | undefined;
  try {
    input.setRawMode(true);
    screen.draw(cursor);
    selected = await new Promise<Choice<T>[]>((resolve, reject) => {
      function press(_: string, key: Key) {
        if (key.name === 'escape' || key.ctrl && (key.name === 'c' || key.name === 'd')) return cancel();
        if (key.name === 'return' || key.name === 'enter') {
          keys.off('keypress', press);
          return resolve(multiple ? items.filter(c => c.checked) : [items[cursor]]);
        }
        if (key.name === 'up' || key.name === 'k') cursor = (cursor + items.length - 1) % items.length;
        else if (key.name === 'down' || key.name === 'j') cursor = (cursor + 1) % items.length;
        else if (key.name === 'home') cursor = 0;
        else if (key.name === 'end') cursor = items.length - 1;
        else if (multiple && key.name === 'space') items[cursor].checked = !items[cursor].checked;
        else return;
        try { screen.draw(cursor); } catch (error) { reject(error); }
      }
      function cancel() {
        keys.off('keypress', press);
        reject(new PromptCancelled());
      }
      keys.on('keypress', press);
      keys.once('close', cancel);
      input.once('end', cancel).once('close', cancel).once('error', reject);
      signal?.addEventListener('abort', cancel, { once: true });
      cleanup = () => {
        input.off('end', cancel).off('close', cancel).off('error', reject);
        signal?.removeEventListener('abort', cancel);
      };
      if (signal?.aborted || input.readableEnded || input.destroyed) return cancel();
      input.pipe(keys);
    });
    return selected.map(c => c.value);
  } finally {
    cleanup();
    input.unpipe(keys);
    keys.destroy();
    input.setRawMode(raw);
    if (flowing) input.resume();
    else input.pause();
    screen.finish(selected);
  }
}

function menu(output: NonNullable<SelectOptions['output']>, title: string, items: Choice[], multiple: boolean) {
  const ansi = process.env.TERM !== 'dumb';
  const color = (code: number, text: string) => ansi && !process.env.NO_COLOR ? '\x1b[' + code + 'm' + text + '\x1b[0m' : text;
  let rows = 0;
  function clear() {
    if (rows && ansi) output.write('\x1b[' + rows + 'A\r\x1b[J');
  }
  return {
    draw(cursor: number) {
      clear();
      const height = Math.max(1, (output.rows || 24) - 5);
      const start = Math.max(0, Math.min(cursor - Math.floor(height / 2), items.length - height));
      const current = multiple ? items.filter(c => c.checked).length + ' selected' : (cursor + 1) + ' of ' + items.length;
      const lines = [
        color(1, '? ' + title) + '  ' + current,
        '  ↑ ↓ or k/j move  ' + (multiple ? 'Space toggles  ' : '') + 'Enter confirms  Esc cancels',
      ];
      for (const [i, choice] of items.entries()) {
        if (i < start || i >= start + height) continue;
        const mark = multiple ? choice.checked ? '[x] ' : '[ ] ' : '';
        const label = mark + choice.label + (choice.hint ? '  ·  ' + choice.hint : '');
        lines.push(i === cursor ? color(36, '> ' + label) : '  ' + label);
      }
      rows = lines.reduce((n, s) => n + Math.ceil(stripVTControlCharacters(s).length / (output.columns || 80)), 0);
      output.write(lines.join('\n') + '\n');
    },
    finish(selected?: Choice[]) {
      clear();
      output.write((selected ? color(32, '✓ ') + title + '  ·  ' + (selected.map(c => c.label).join(', ') || 'None')
        : 'Cancelled') + '\n');
    },
  };
}
